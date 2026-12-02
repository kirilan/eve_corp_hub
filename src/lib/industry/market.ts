import "server-only";
import { deadlineSignal, OPERATION_TIMEOUT_MS } from "@/lib/eve/deadline";
import { and, arrayContains, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { type BookOrder, type BookOrders, characters, marketPrices, marketSnapshots, type PriceLevel } from "@/db/schema";
import { characterAccessToken, ConsentMissingError } from "@/lib/auth/tokens";
import { EsiError, esiPagesCached } from "@/lib/eve/esi";
import { FEATURE_SCOPES } from "@/lib/eve/sso";
import { HUBS, type Hub } from "./hubs";
import type { Book } from "./reprocess";

/**
 * Order books at the trade hubs, cached in `market_prices`. Jita's come from the public regional feed,
 * one type at a time, as the calculator asks for them. A player structure's market is not in that
 * feed: it is read whole with the token of a character that can dock there and allows market reading.
 * Anyone's such character will do, since market data is the same for everyone.
 */

// ESI caches order books for 5 minutes; a reprocessing decision does not need them fresher than this.
export const PRICE_MAX_AGE_MS = 15 * 60 * 1000;
// A structure read in progress, or one that just failed, holds off other requests for this long.
const LEASE_MS = 2 * 60 * 1000;
// Price levels kept per side of a book.
export const BOOK_LEVELS = 50;
const LEVELS = BOOK_LEVELS;
const FETCH_CONCURRENCY = 10;
// Stop asking once this many types fail: ESI is down, and its error limit is shared by the whole site.
const MAX_FAILURES = 5;
// 1000 orders a page; a busy structure market runs to tens of thousands.
const STRUCTURE_MAX_PAGES = 200;
const READER_TRIES = 3;
// How long ESI caches an order book (regional feed and structure markets alike), for a book read
// before its expiry was kept, or one whose response did not say.
const BOOK_CACHE_MS = 5 * 60 * 1000;

export type EsiOrder = { order_id: number; type_id: number; location_id: number; is_buy_order: boolean; price: number; volume_remain: number };

export type HubPrices = {
  books: Map<number, Book>;
  // The orders behind each book, by id, where the cache has them (books cached before it kept ids do not).
  orders: Map<number, BookSnapshot>;
  // Oldest price used; null when there were none.
  asOf: Date | null;
  // When EVE has rebuilt every book used here (the latest cache expiry among them), so that a read then
  // finds them all new. Each item's book has its own 5-minute cycle, so the soonest is always moments
  // away and says little. Null when there were none.
  nextUpdate: Date | null;
  // False when the hub's market could not be read at all (no prices, not just no orders).
  available: boolean;
  warnings: string[];
};

const EMPTY: Book = { buy: [], sell: [] };

/** Each type's order book at one location: units summed per price, the best LEVELS prices per side. */
export function booksFrom(orders: EsiOrder[], locationId: number): Map<number, Book> {
  return new Map([...marketFrom(orders, locationId)].map(([typeId, { book }]) => [typeId, book]));
}

/** Each type's book at one location, as `booksFrom`, with the orders behind its kept levels by id. */
export function marketFrom(orders: EsiOrder[], locationId: number): Map<number, { book: Book; orders: BookOrders }> {
  const sides = new Map<number, { buy: EsiOrder[]; sell: EsiOrder[] }>();
  for (const order of orders) {
    if (order.location_id !== locationId || order.volume_remain <= 0) continue;
    let type = sides.get(order.type_id);
    if (!type) sides.set(order.type_id, (type = { buy: [], sell: [] }));
    (order.is_buy_order ? type.buy : type.sell).push(order);
  }
  const side = (all: EsiOrder[], direction: 1 | -1) => {
    const units = new Map<number, number>();
    for (const order of all) units.set(order.price, (units.get(order.price) ?? 0) + order.volume_remain);
    const levels: PriceLevel[] = [...units].sort((a, b) => direction * (a[0] - b[0])).slice(0, LEVELS);
    const kept = new Set(levels.map(([price]) => price));
    const behind: BookOrder[] = all
      .filter((order) => kept.has(order.price))
      .sort((a, b) => direction * (a.price - b.price) || a.order_id - b.order_id)
      .map((order) => [order.order_id, order.price, order.volume_remain]);
    return { levels, behind };
  };
  return new Map(
    [...sides].map(([typeId, type]) => {
      const buy = side(type.buy, -1);
      const sell = side(type.sell, 1);
      return [typeId, { book: { buy: buy.levels, sell: sell.levels }, orders: { buy: buy.behind, sell: sell.behind } }];
    }),
  );
}

/**
 * A book's orders by id, and when EVE built the snapshot they come from: ESI's expiry less its cache
 * time, or for a book cached without an expiry, the read time less that (it is at most that old).
 */
export type BookSnapshot = BookOrders & { builtAt: Date };

function builtAt(cached: { fetchedAt: Date; expiresAt: Date | null }): Date {
  return new Date((cached.expiresAt ?? cached.fetchedAt).getTime() - BOOK_CACHE_MS);
}

/** The orders by id of the cached rows that have them; `snapshot` is the structure read they all come from. */
function ordersOf(
  rows: { typeId: number; orders: BookOrders | null; fetchedAt: Date; expiresAt: Date | null }[],
  snapshot?: { fetchedAt: Date; expiresAt: Date | null },
): Map<number, BookSnapshot> {
  return new Map(rows.filter((row) => row.orders !== null).map((row) => [row.typeId, { ...row.orders!, builtAt: builtAt(snapshot ?? row) }]));
}

const NO_ORDERS: BookOrders = { buy: [], sell: [] };

async function inBatches<T, R>(values: T[], size: number, run: (value: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < values.length; i += size) out.push(...(await Promise.all(values.slice(i, i + size).map(run))));
  return out;
}

function oldest(dates: Date[]): Date | null {
  return dates.length === 0 ? null : new Date(Math.min(...dates.map((date) => date.getTime())));
}

function latest(dates: Date[]): Date | null {
  return dates.length === 0 ? null : new Date(Math.max(...dates.map((date) => date.getTime())));
}

/** ESI's expiry for a read made at `readAt`, kept only when it is still ahead (an edge cache can send one already past). */
function expiryAfter(expires: Date | null, readAt: Date): Date | null {
  return expires && expires.getTime() > readAt.getTime() ? expires : null;
}

/** When EVE builds a cached book again: its recorded expiry, or else ESI's cache time after the read. */
function rebuiltBy(cached: { fetchedAt: Date; expiresAt: Date | null }): Date {
  return cached.expiresAt ?? new Date(cached.fetchedAt.getTime() + BOOK_CACHE_MS);
}

/**
 * Whether a cached book needs reading again. With `untilExpiry`, a book whose expiry is known is read
 * again exactly once EVE has rebuilt it (reading sooner only returns the same snapshot); `maxAge`
 * covers the rest.
 */
function isStale(cached: { fetchedAt: Date; expiresAt: Date | null } | undefined, maxAge: number, untilExpiry: boolean, now: number): boolean {
  if (!cached) return true;
  if (untilExpiry && cached.expiresAt) return cached.expiresAt.getTime() <= now;
  return cached.fetchedAt.getTime() < now - maxAge;
}

const eveTime = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} EVE`;

/** Order books for these types at a hub, reading the market where the cache is stale. */
export async function hubPrices(hub: Hub, typeIds: number[], viewerId: string, parentSignal?: AbortSignal): Promise<HubPrices> {
  const { locationId, regionId, label, structure } = HUBS[hub];
  return locationPrices({ locationId, regionId, label, structure }, typeIds, viewerId, { signal: parentSignal });
}

/** A market to price at: an NPC station, read from its region's public feed, or a player structure. */
export type MarketLocation = { locationId: number; regionId: number; label: string; structure: boolean; ownReadersOnly?: boolean };

/**
 * Order books for these types at any station or structure, reading the market where the cache is older
 * than `maxAgeMs`. With `untilExpiry` (an on-demand sync), a book is read again as soon as EVE has
 * rebuilt it and not before, when its expiry is known.
 */
export async function locationPrices(
  location: MarketLocation,
  typeIds: number[],
  viewerId: string,
  options: { signal?: AbortSignal; maxAgeMs?: number; untilExpiry?: boolean } = {},
): Promise<HubPrices> {
  const signal = deadlineSignal(OPERATION_TIMEOUT_MS, options.signal);
  const wanted = [...new Set(typeIds)];
  const freshness = { maxAge: options.maxAgeMs ?? PRICE_MAX_AGE_MS, untilExpiry: options.untilExpiry ?? false };
  return location.structure ? structurePrices(location, wanted, viewerId, signal, freshness) : regionPrices(location, wanted, signal, freshness);
}

type Freshness = { maxAge: number; untilExpiry: boolean };

async function cachedRows(locationId: number, typeIds: number[]) {
  if (typeIds.length === 0) return [];
  return db
    .select()
    .from(marketPrices)
    .where(and(eq(marketPrices.locationId, locationId), inArray(marketPrices.typeId, typeIds)));
}

async function regionPrices(location: MarketLocation, typeIds: number[], signal: AbortSignal, { maxAge, untilExpiry }: Freshness): Promise<HubPrices> {
  const { locationId, regionId, label } = location;
  const known = new Map((await cachedRows(locationId, typeIds)).map((row) => [row.typeId, row]));
  const now = Date.now();
  const stale = typeIds.filter((typeId) => isStale(known.get(typeId), maxAge, untilExpiry, now));

  let failures = 0;
  const fetched = await inBatches(stale, FETCH_CONCURRENCY, async (typeId) => {
    if (failures >= MAX_FAILURES || signal.aborted) return null;
    try {
      const { data: orders, expires } = await esiPagesCached<EsiOrder>(`/markets/${regionId}/orders?order_type=all&type_id=${typeId}`, { signal });
      const fetchedAt = new Date();
      // Only orders in the hub station itself: region-wide buy orders elsewhere rarely pay better.
      const read = marketFrom(orders, locationId).get(typeId);
      return { locationId, typeId, ...(read?.book ?? EMPTY), orders: read?.orders ?? NO_ORDERS, fetchedAt, expiresAt: expiryAfter(expires, fetchedAt) };
    } catch (error) {
      failures++;
      console.warn(`market read failed for type ${typeId} at ${label}`, error);
      return null;
    }
  });
  const fresh = fetched.filter((row) => row !== null);
  if (fresh.length > 0) {
    await db
      .insert(marketPrices)
      .values(fresh)
      .onConflictDoUpdate({
        target: [marketPrices.locationId, marketPrices.typeId],
        set: { buy: sql`excluded.buy`, sell: sql`excluded.sell`, orders: sql`excluded.orders`, fetchedAt: sql`excluded.fetched_at`, expiresAt: sql`excluded.expires_at` },
      });
    for (const row of fresh) known.set(row.typeId, row);
  }

  const warnings: string[] = [];
  const missed = stale.length - fresh.length;
  if (missed > 0) {
    const older = stale.filter((typeId) => known.has(typeId) && !fresh.some((row) => row.typeId === typeId)).length;
    warnings.push(
      `EVE's market did not answer for ${missed} item${missed === 1 ? "" : "s"}` +
        (older > 0 ? `; ${older} of them use older prices` : "") +
        (missed > older ? `; ${missed - older} have no price` : "") +
        ". Try again in a moment.",
    );
  }
  const rows = [...known.values()];
  return {
    books: new Map(rows.map((row) => [row.typeId, { buy: row.buy, sell: row.sell }])),
    orders: ordersOf(rows),
    asOf: oldest(rows.map((row) => row.fetchedAt)),
    nextUpdate: latest(rows.map(rebuiltBy)),
    available: rows.length > 0 || typeIds.length === 0,
    warnings,
  };
}

async function structurePrices(
  location: MarketLocation,
  typeIds: number[],
  viewerId: string,
  signal: AbortSignal,
  { maxAge, untilExpiry }: Freshness,
): Promise<HubPrices> {
  const { locationId, label } = location;
  const snapshot = async () => (await db.select().from(marketSnapshots).where(eq(marketSnapshots.locationId, locationId)))[0];
  let current = await snapshot();
  let outcome: ReadOutcome | null = null;
  const cached = current?.fetchedAt ? { fetchedAt: current.fetchedAt, expiresAt: current.expiresAt } : undefined;
  if (isStale(cached, maxAge, untilExpiry, Date.now())) {
    outcome = await readStructure(location, viewerId, signal);
    current = await snapshot();
  }

  if (!current?.fetchedAt) {
    // Busy means another request holds the lease: reading right now, or a read that failed moments ago.
    const why =
      outcome?.status === "failed"
        ? `No ${label} prices yet: ${outcome.error}.`
        : current?.error
          ? `No ${label} prices yet: ${current.error}. The market is tried again at most every two minutes.`
          : `${label}'s market is being read right now; try again in a minute.`;
    return { books: new Map(), orders: new Map(), asOf: null, nextUpdate: null, available: false, warnings: [why] };
  }

  const warnings: string[] = [];
  if (outcome?.status === "failed") warnings.push(`Could not read ${label}'s market now (${outcome.error}); prices are from ${eveTime(current.fetchedAt)}.`);
  const rows = new Map((await cachedRows(locationId, typeIds)).map((row) => [row.typeId, row]));
  // The structure's whole market was read, so a type with no row has no orders there.
  const books = new Map(typeIds.map((typeId) => [typeId, rows.has(typeId) ? { buy: rows.get(typeId)!.buy, sell: rows.get(typeId)!.sell } : EMPTY]));
  const snapshotTimes = { fetchedAt: current.fetchedAt, expiresAt: current.expiresAt };
  return { books, orders: ordersOf([...rows.values()], snapshotTimes), asOf: current.fetchedAt, nextUpdate: rebuiltBy({ fetchedAt: current.fetchedAt, expiresAt: current.expiresAt }), available: true, warnings };
}

type Reader = { id: number; userId: string; name: string };

/**
 * Characters that allow market reading: the last one that worked, then the viewer's own, then
 * anyone's. With `ownOnly`, only the viewer's: for a structure no one else is known to dock at.
 */
async function marketReaders(viewerId: string, lastReader: number | null, ownOnly = false): Promise<Reader[]> {
  return db
    .select({ id: characters.id, userId: characters.userId, name: characters.name })
    .from(characters)
    .where(and(arrayContains(characters.scopes, [...FEATURE_SCOPES.markets]), ownOnly ? eq(characters.userId, viewerId) : undefined))
    .orderBy(sql`${characters.id} = ${lastReader ?? 0} desc`, sql`${characters.userId} = ${viewerId} desc`, asc(characters.id))
    .limit(READER_TRIES);
}

export type ReadOutcome = { status: "read"; orders: number } | { status: "busy" } | { status: "failed"; error: string };

/** A player structure whose market can be read: a hub, or wherever an open order sits. */
export type MarketStructure = { locationId: number; label: string; ownReadersOnly?: boolean };

function readError(error: unknown, reader: Reader, label: string): string {
  if (error instanceof ConsentMissingError) return `${reader.name} no longer allows market reading`;
  if (error instanceof EsiError && error.status === 403) return `${reader.name} may not use the ${label} market (no docking access?)`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads a structure's whole market and replaces its cached prices. Concurrent requests read it once:
 * the first takes a short lease on the snapshot row, the others keep using the prices already there.
 */
export async function readStructureMarket(hub: Hub, viewerId: string, parentSignal?: AbortSignal): Promise<ReadOutcome> {
  return readStructure({ locationId: HUBS[hub].locationId, label: HUBS[hub].label }, viewerId, parentSignal);
}

export async function readStructure(structure: MarketStructure, viewerId: string, parentSignal?: AbortSignal): Promise<ReadOutcome> {
  const signal = deadlineSignal(OPERATION_TIMEOUT_MS, parentSignal);
  const { locationId, label } = structure;
  const now = new Date();
  await db.insert(marketSnapshots).values({ locationId, attemptedAt: new Date(0) }).onConflictDoNothing();
  const [claimed] = await db
    .update(marketSnapshots)
    .set({ attemptedAt: now })
    .where(and(eq(marketSnapshots.locationId, locationId), lt(marketSnapshots.attemptedAt, new Date(now.getTime() - LEASE_MS))))
    .returning();
  if (!claimed) return { status: "busy" };

  const readers = await marketReaders(viewerId, claimed.readerCharacterId, structure.ownReadersOnly);
  let error = "no character allows market reading; one that can dock there must allow it on the Characters page";
  for (const reader of readers) {
    try {
      signal.throwIfAborted();
      const token = await characterAccessToken(reader.userId, reader.id, "markets", signal);
      const { data: orders, expires } = await esiPagesCached<EsiOrder>(`/markets/structures/${locationId}`, { token, maxPages: STRUCTURE_MAX_PAGES, signal });
      const rows = [...marketFrom(orders, locationId)].map(([typeId, read]) => ({ locationId, typeId, ...read.book, orders: read.orders, fetchedAt: now }));
      signal.throwIfAborted();
      await db.transaction(async (tx) => {
        await tx.delete(marketPrices).where(eq(marketPrices.locationId, locationId));
        for (let i = 0; i < rows.length; i += 1000) await tx.insert(marketPrices).values(rows.slice(i, i + 1000));
        await tx
          .update(marketSnapshots)
          .set({ fetchedAt: now, expiresAt: expiryAfter(expires, now), readerCharacterId: reader.id, orders: orders.length, error: null })
          .where(eq(marketSnapshots.locationId, locationId));
      });
      return { status: "read", orders: orders.length };
    } catch (failure) {
      error = readError(failure, reader, label);
      if (!(failure instanceof ConsentMissingError || failure instanceof EsiError)) console.warn(`market read of ${label} failed`, failure);
    }
  }
  await db.update(marketSnapshots).set({ error }).where(eq(marketSnapshots.locationId, locationId));
  return { status: "failed", error };
}

export type StructureMarketStatus = {
  readAt: Date | null;
  error: string | null;
  // Characters on the site that allow market reading, and how many of them are the viewer's.
  readers: number;
  ownReaders: number;
};

/** For the calculator page: when the structure's market was last read, and who could read it. */
export async function structureMarketStatus(hub: Hub, viewerId: string): Promise<StructureMarketStatus> {
  const [snapshot] = await db.select().from(marketSnapshots).where(eq(marketSnapshots.locationId, HUBS[hub].locationId));
  const [counts] = await db
    .select({
      readers: sql<number>`count(*)::int`,
      ownReaders: sql<number>`(count(*) FILTER (WHERE ${characters.userId} = ${viewerId}))::int`,
    })
    .from(characters)
    .where(arrayContains(characters.scopes, [...FEATURE_SCOPES.markets]));
  return { readAt: snapshot?.fetchedAt ?? null, error: snapshot?.error ?? null, readers: counts.readers, ownReaders: counts.ownReaders };
}
