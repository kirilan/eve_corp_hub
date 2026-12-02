import "server-only";
import { listCharacters } from "@/lib/auth/accounts";
import { characterAccessToken, ConsentMissingError } from "@/lib/auth/tokens";
import { deadlineSignal, OPERATION_TIMEOUT_MS } from "@/lib/eve/deadline";
import { esi, esiCached } from "@/lib/eve/esi";
import { entityNames } from "@/lib/eve/names";
import { hasFeature } from "@/lib/eve/sso";
import { typeNames } from "@/lib/eve/types";
import { characterRates } from "@/lib/industry/character";
import { regionPace } from "@/lib/industry/history";
import { HUBS } from "@/lib/industry/hubs";
import { BOOK_LEVELS, type HubPrices, locationPrices, type MarketLocation } from "@/lib/industry/market";
import { aboveMeta0, type Reprocessing, reprocessing } from "@/lib/industry/materials";
import { type CharacterData, effectiveStanding, npcReprocessingTax, SKILL, salesTax } from "@/lib/industry/rates";
import type { Book } from "@/lib/industry/reprocess";
import { facilityYields, type Floor, NO_SKILLS, orderFloor, type ReprocessSkills } from "./floor";
import { liveOrder } from "./live";
import { corpOrders, saveSharedOrders, toShared } from "./shared";
import { type CorpAhead, corpAhead, competitors, type OwnAhead, ownAhead, type Standing, standing, type Status } from "./standing";

/**
 * Open market orders of a profile's characters and where each stands in its station's book, read
 * live when the owner opens the page: nothing here is stored except the public order books, which
 * are cached like the calculator's. Same idea as eve-skills' `orders --check`.
 */

// ESI caches order books for 5 minutes: fresher than that is not possible, older hides an undercut.
const BOOK_MAX_AGE_MS = 5 * 60 * 1000;
// A structure's market is read whole (tens of thousands of orders): not more often than the calculator does.
const STRUCTURE_MAX_AGE_MS = 15 * 60 * 1000;
// On demand (Sync now) a book is read again once EVE's expiry for it has passed; these cover books
// cached before expiries were kept. ESI's own caches (5 minutes for both) make anything fresher the same data again.
const FRESH_BOOK_MAX_AGE_MS = 60 * 1000;
const FRESH_STRUCTURE_MAX_AGE_MS = 5 * 60 * 1000;
// Player structures have ids above every NPC station's.
const FIRST_STRUCTURE_ID = 1_000_000_000_000;

export type EsiCharacterOrder = {
  order_id: number;
  type_id: number;
  region_id: number;
  location_id: number;
  range: string;
  is_buy_order?: boolean;
  price: number;
  volume_total: number;
  volume_remain: number;
  issued: string;
  duration: number;
  min_volume?: number;
};

export type OrderRow = Omit<Standing, "status"> & {
  orderId: number;
  characterId: number;
  typeId: number;
  typeName: string;
  side: "buy" | "sell";
  locationId: number;
  location: string;
  region: string;
  price: number;
  volumeTotal: number;
  volumeRemain: number;
  issued: string;
  expires: string;
  range: string;
  // Unknown when the book could not be read; `note` says why.
  status: Status | "unknown";
  note: string | null;
  bookAsOf: string | null;
  // EVE's order list price, when the newer market book shows the order re-priced (then `price` is the book's).
  listedPrice: number | null;
  // When EVE has rebuilt every book read at this order's location (ISO); null when there were none.
  bookNextUpdate: string | null;
  // Corp members' orders ahead of this one; null when none are, or this character does not share.
  corp: CorpAhead | null;
  // The profile's other orders (any of its characters) priced ahead of this one; null when none are.
  own: OwnAhead | null;
  // Floor (sell) or ceiling (buy): the higher of Jita buy and, for meta 0 items, reprocessing at the
  // order's station (`floor.ts`); null when neither has buyers.
  floor: OrderFloor | null;
};

export type OrderFloor = Floor & {
  // The rates it was worked out with, as fractions; no reprocessing tax when reprocessing was not considered.
  reprocessingTax: number | null;
  salesTax: number;
  // What had to be assumed for want of data, in words.
  assumed: string[];
};

export type OrderCharacter = {
  id: number;
  name: string;
  allowed: boolean;
  sharing: boolean;
  error: string | null;
  orders: number;
  // ESI's cache headers for the character's order list (ISO); null when not read or not sent.
  ordersAsOf: string | null;
  ordersNextRefresh: string | null;
};

export type OrdersReport = { characters: OrderCharacter[]; orders: OrderRow[]; warnings: string[]; checkedAt: number };

const isStructure = (locationId: number) => locationId >= FIRST_STRUCTURE_ID;

type EsiStation = { owner?: number; reprocessing_efficiency?: number; reprocessing_stations_take?: number };

/** Where an order would be reprocessed: the facility's base yield, its tax before standings, and its owner. */
type Facility = { base: number; take: number; owner: number | null; assumed: string | null };

// A structure's owner sets its tax, which ESI does not publish; with no rigs its base yield is 50%.
const STRUCTURE_FACILITY: Facility = { base: 0.5, take: 0, owner: null, assumed: "the structure's reprocessing tax is not published: 0% assumed" };

/** Reprocessing at each order location: Jita and structures as the calculator has them, other NPC stations as ESI says. */
async function facilities(locationIds: number[], signal: AbortSignal): Promise<Map<number, Facility>> {
  const jita = HUBS.jita;
  const out = new Map<number, Facility>();
  await Promise.all(
    locationIds.map(async (locationId) => {
      if (locationId === jita.locationId) return out.set(locationId, { base: jita.baseYield, take: jita.stationTake, owner: jita.owner.id, assumed: null });
      if (isStructure(locationId)) return out.set(locationId, STRUCTURE_FACILITY);
      try {
        const station = await esi<EsiStation>(`/universe/stations/${locationId}`, { signal });
        out.set(locationId, {
          base: station.reprocessing_efficiency ?? 0.5,
          take: station.reprocessing_stations_take ?? 0.05,
          owner: station.owner ?? null,
          assumed: null,
        });
      } catch (error) {
        console.warn(`station ${locationId} could not be read`, error);
        out.set(locationId, { base: 0.5, take: 0.05, owner: null, assumed: "the station's rates could not be read: 50% yield and 5% tax assumed" });
      }
    }),
  );
  return out;
}

function reprocessSkills(character: CharacterData): ReprocessSkills {
  const level = (skill: number) => character.skills[skill] ?? 0;
  return { scrapmetal: level(SKILL.scrapmetal), reprocessing: level(SKILL.reprocessing), efficiency: level(SKILL.efficiency), ore: character.skills };
}

/** The facility's reprocessing tax for one character, as the calculator estimates it. */
function reprocessingTax(facility: Facility, character: CharacterData | null): number {
  const level = (skill: number) => character?.skills[skill] ?? 0;
  const standing =
    character && facility.owner !== null && facility.owner in character.standings
      ? effectiveStanding(character.standings[facility.owner], level(SKILL.connections), level(SKILL.diplomacy))
      : 0;
  return npcReprocessingTax(facility.take, standing);
}

function expiry(order: EsiCharacterOrder): string {
  return new Date(new Date(order.issued).getTime() + order.duration * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * `fresh` (the Sync now button) re-reads order books once EVE has rebuilt them (or, for books cached
 * without an expiry, when older than a minute, five for structure markets) instead of the usual five
 * and fifteen minutes.
 */
export async function openOrders(userId: string, options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<OrdersReport> {
  const signal = deadlineSignal(OPERATION_TIMEOUT_MS, options.signal);
  const profile = await listCharacters(userId);
  const characters: OrderCharacter[] = profile.map((c) => {
    const allowed = hasFeature(c.scopes, "orders");
    return { id: c.id, name: c.name, allowed, sharing: allowed && c.shareOrdersWithCorp, error: null, orders: 0, ordersAsOf: null, ordersNextRefresh: null };
  });

  const read = await Promise.all(
    characters.map(async (character) => {
      if (!character.allowed) return [];
      try {
        const token = await characterAccessToken(userId, character.id, "orders", signal);
        const { data: orders, lastModified, expires } = await esiCached<EsiCharacterOrder[]>(`/characters/${character.id}/orders`, { token, signal });
        character.ordersAsOf = lastModified?.toISOString() ?? null;
        character.ordersNextRefresh = expires?.toISOString() ?? null;
        if (!Array.isArray(orders)) throw new Error("orders are not a list");
        character.orders = orders.length;
        if (character.sharing) {
          // Best effort: corp members fall back to reading this character themselves when the snapshot is stale.
          await saveSharedOrders(character.id, toShared(orders)).catch((error) => console.warn(`could not keep shared orders of ${character.id}`, error));
        }
        return orders.map((order) => ({ ...order, characterId: character.id }));
      } catch (error) {
        character.allowed = !(error instanceof ConsentMissingError);
        character.error =
          error instanceof ConsentMissingError
            ? "Order access was revoked in EVE; allow it again on Characters"
            : error instanceof Error
              ? error.message
              : String(error);
        if (!(error instanceof ConsentMissingError)) console.warn(`order read failed for character ${character.id}`, error);
        return [];
      }
    }),
  );
  const orders = read.flat();
  if (orders.length === 0) return { characters, orders: [], warnings: [], checkedAt: Date.now() };

  const corporationOf = new Map(profile.map((c) => [c.id, c.corporationId]));
  const sharing = new Set(characters.filter((c) => c.sharing).map((c) => c.id));
  const corp = await corpOrders(
    userId,
    profile.map((c) => ({ id: c.id, userId, corporationId: c.corporationId, shareOrdersWithCorp: sharing.has(c.id), ordersAllowed: sharing.has(c.id) })),
    signal,
  ).catch((error) => {
    console.warn("corp order matching failed", error);
    return [];
  });

  const regionIds = [...new Set(orders.map((o) => o.region_id))];
  const stationIds = [...new Set(orders.map((o) => o.location_id).filter((id) => !isStructure(id)))];
  const [names, types] = await Promise.all([entityNames([...regionIds, ...stationIds]), typeNames([...new Set(orders.map((o) => o.type_id))], signal)]);
  const regionName = (id: number) => names[id] ?? `Region ${id}`;
  const locationName = (order: EsiCharacterOrder) => {
    if (order.location_id === HUBS["4-hwwf"].locationId) return HUBS["4-hwwf"].station;
    if (isStructure(order.location_id)) return `Player structure in ${regionName(order.region_id)}`;
    return names[order.location_id] ?? `Station ${order.location_id}`;
  };

  // One book read per location (and type), one history read per region and type, however many orders share them.
  const byLocation = new Map<number, typeof orders>();
  for (const order of orders) byLocation.set(order.location_id, [...(byLocation.get(order.location_id) ?? []), order]);
  const warnings: string[] = [];
  const books = new Map<number, HubPrices>();
  // Recipes of the items that reprocess, and their materials' books at each station, for the floors.
  const recipes = new Map<number, Reprocessing>();
  for (const typeId of new Set(orders.map((o) => o.type_id))) {
    const recipe = reprocessing(typeId);
    if (recipe) recipes.set(typeId, recipe);
  }
  const materialBooks = new Map<number, Map<number, Book>>();
  // Jita 4-4's books for every item on order, wherever the order is: Jita buy is part of every floor.
  const typeIds = [...new Set(orders.map((o) => o.type_id))];
  const jita = HUBS.jita;
  const jitaLocation: MarketLocation = { locationId: jita.locationId, regionId: jita.regionId, label: jita.label, structure: false };
  let jitaBooks: Map<number, Book> | null = null;
  const reprocessed = [...byLocation].filter(([, here]) => here.some((o) => recipes.has(o.type_id))).map(([locationId]) => locationId);
  // Skills and standings of the characters with orders (the stations' owners known first), alongside the books.
  const rates = (async () => {
    const at = await facilities(reprocessed, signal);
    const owners = [...new Set([...at.values()].map((f) => f.owner).filter((id) => id !== null))];
    const who = new Set(orders.map((o) => o.characterId));
    const read = new Map<number, CharacterData | null>();
    await Promise.all(
      profile
        .filter((c) => who.has(c.id))
        .map(async (c) => {
          if (!hasFeature(c.scopes, "skills")) return read.set(c.id, null);
          try {
            read.set(c.id, await characterRates(userId, c.id, c.name, { owners, signal }));
          } catch (error) {
            if (!(error instanceof ConsentMissingError)) console.warn(`skills read failed for character ${c.id}`, error);
            read.set(c.id, null);
          }
        }),
    );
    return { facilities: at, characters: read };
  })();
  const jitaRead = byLocation.has(jita.locationId)
    ? null
    : locationPrices(jitaLocation, typeIds, userId, { signal }).catch((error: unknown) => {
        console.warn("Jita book read failed", error);
        warnings.push("Could not read Jita's buy orders; floors and ceilings are missing.");
        return null;
      });
  await Promise.all(
    [...byLocation].map(async ([locationId, here]) => {
      const structure = isStructure(locationId);
      const hub = locationId === HUBS["4-hwwf"].locationId;
      const location: MarketLocation = {
        locationId,
        regionId: here[0].region_id,
        label: hub ? HUBS["4-hwwf"].label : locationName(here[0]),
        structure,
        // Anyone's market reader may serve the hub; for any other structure, only the viewer's own characters are known to dock there.
        ownReadersOnly: structure && !hub,
      };
      // Jita's read covers every item on order, for the Jita buy part of the floors.
      const itemIds = locationId === jita.locationId ? typeIds : [...new Set(here.map((o) => o.type_id))];
      const materialIds = [...new Set(itemIds.flatMap((typeId) => recipes.get(typeId)?.materials.map(([m]) => m) ?? []))].filter(
        (typeId) => !itemIds.includes(typeId),
      );
      const maxAgeMs = options.fresh
        ? structure
          ? FRESH_STRUCTURE_MAX_AGE_MS
          : FRESH_BOOK_MAX_AGE_MS
        : structure
          ? STRUCTURE_MAX_AGE_MS
          : BOOK_MAX_AGE_MS;
      // A structure's market is read whole, so one read covers the materials too (two at once would
      // trip over each other's lease). At a station, materials are read per type, and a floor does
      // not need them as fresh as the books orders are checked against.
      const [prices, materials] = await Promise.all([
        locationPrices(location, structure ? [...itemIds, ...materialIds] : itemIds, userId, { signal, maxAgeMs, untilExpiry: options.fresh }).catch((error: unknown) => {
          console.warn(`order book read failed at ${locationId}`, error);
          warnings.push(`Could not read the market at ${location.label}.`);
          return null;
        }),
        structure || materialIds.length === 0
          ? null
          : locationPrices(location, materialIds, userId, { signal }).catch((error: unknown) => {
              console.warn(`material prices read failed at ${locationId}`, error);
              warnings.push(`Could not read material prices at ${location.label}; floors and ceilings there leave reprocessing out.`);
              return null;
            }),
      ]);
      if (prices) {
        books.set(locationId, prices);
        warnings.push(...prices.warnings);
        if (locationId === jita.locationId && prices.available) jitaBooks = prices.books;
      }
      // A material that is also on order here was read with the items.
      if (structure ? prices?.available : materials?.available || (materialIds.length === 0 && prices?.available)) {
        const merged = new Map(prices?.available ? prices.books : []);
        if (materials?.available) for (const [typeId, book] of materials.books) merged.set(typeId, book);
        materialBooks.set(locationId, merged);
        if (materials) warnings.push(...materials.warnings);
      }
    }),
  );
  const pace = new Map<number, Map<number, number>>();
  await Promise.all(
    regionIds.map(async (regionId) => {
      const typeIds = [...new Set(orders.filter((o) => o.region_id === regionId).map((o) => o.type_id))];
      try {
        const { pace: perType } = await regionPace(regionId, regionName(regionId), typeIds, signal);
        pace.set(regionId, new Map([...perType].map(([typeId, p]) => [typeId, p.volume])));
      } catch (error) {
        console.warn(`market history read failed in region ${regionId}`, error);
      }
    }),
  );

  const fromJita = await jitaRead;
  if (fromJita) {
    if (fromJita.available) jitaBooks = fromJita.books;
    warnings.push(...fromJita.warnings);
  }
  const { facilities: facilityAt, characters: ratesOf } = await rates;
  const nameOf = new Map(profile.map((c) => [c.id, c.name]));
  // Each order as the newest snapshot has it (`live.ts`): found on its book by id, at the book's price
  // and units when the book was built after the character's order list.
  const listBuiltAt = new Map(characters.map((c) => [c.id, c.ordersAsOf ? new Date(c.ordersAsOf) : null]));
  const live = new Map(
    orders.map((order) => {
      const isBuy = Boolean(order.is_buy_order);
      const prices = books.get(order.location_id);
      const ids = prices?.orders.get(order.type_id);
      const levels = prices?.books.get(order.type_id)?.[isBuy ? "buy" : "sell"] ?? [];
      const book = ids
        ? { orders: isBuy ? ids.buy : ids.sell, builtAt: ids.builtAt, reach: levels.length >= BOOK_LEVELS ? levels[levels.length - 1][0] : null }
        : null;
      const listed = { orderId: order.order_id, isBuy, price: order.price, remain: order.volume_remain, listBuiltAt: listBuiltAt.get(order.characterId) ?? null };
      return [order.order_id, liveOrder(listed, book)];
    }),
  );
  const current = orders.map((order) => ({ ...order, price: live.get(order.order_id)!.price, volume_remain: live.get(order.order_id)!.remain }));

  const floorOf = (order: (typeof orders)[number]): OrderFloor | null => {
    const recipe = recipes.get(order.type_id);
    const materials = materialBooks.get(order.location_id);
    const facility = facilityAt.get(order.location_id);
    const meta = aboveMeta0(order.type_id);
    const character = ratesOf.get(order.characterId) ?? null;
    const sales = salesTax(character?.skills[SKILL.accounting] ?? 0);
    const reprocess = recipe && materials && facility && !meta ? { recipe, materials, facility, tax: reprocessingTax(facility, character) } : null;
    const floor = orderFloor({
      side: order.is_buy_order ? "buy" : "sell",
      price: order.price,
      units: order.volume_remain,
      salesTax: sales,
      jita: jitaBooks?.get(order.type_id),
      aboveMeta0: meta,
      reprocess: reprocess && {
        recipe: reprocess.recipe,
        books: reprocess.materials,
        yields: facilityYields(reprocess.facility.base, character ? reprocessSkills(character) : NO_SKILLS),
        reprocessingTax: reprocess.tax,
      },
    });
    if (!floor) return null;
    const usesSkills = floor.reprocess !== null || floor.kind === "ceiling";
    const assumed = [
      character || !usesSkills
        ? null
        : `${nameOf.get(order.characterId) ?? "This character"} does not allow reading skills and standings: no skills assumed`,
      floor.reprocess ? reprocess!.facility.assumed : null,
      floor.reprocess && recipe!.oreSkill !== null ? "no implant or structure rigs" : null,
    ].filter((a) => a !== null);
    return { ...floor, reprocessingTax: floor.reprocess ? reprocess!.tax : null, salesTax: sales, assumed };
  };

  const rows: OrderRow[] = current.map((order) => {
    const seen = live.get(order.order_id)!;
    const isBuy = Boolean(order.is_buy_order);
    const prices = books.get(order.location_id);
    const book = prices?.available ? prices.books.get(order.type_id) : undefined;
    const base = {
      orderId: order.order_id,
      characterId: order.characterId,
      typeId: order.type_id,
      typeName: types.get(order.type_id) ?? `Type ${order.type_id}`,
      side: isBuy ? ("buy" as const) : ("sell" as const),
      locationId: order.location_id,
      location: locationName(order),
      region: regionName(order.region_id),
      price: order.price,
      volumeTotal: order.volume_total,
      volumeRemain: order.volume_remain,
      issued: order.issued,
      expires: expiry(order),
      range: order.range,
      bookAsOf: prices?.asOf?.toISOString() ?? null,
      listedPrice: seen.listedPrice,
      bookNextUpdate: prices?.nextUpdate?.toISOString() ?? null,
    };
    // Every open order of the profile on the same side at this station is a sibling, not competition.
    const same = current.filter((o) => o.location_id === order.location_id && o.type_id === order.type_id && Boolean(o.is_buy_order) === isBuy);
    const siblings = same.map((o) => ({ orderId: o.order_id, characterId: o.characterId, price: o.price, remain: o.volume_remain }));
    // What of the book is the profile's own: by id where the book has ids (at the book's price, whatever
    // the order list says), else by price.
    const mine = seen.matched ? same.map((o) => live.get(o.order_id)!.onBook).filter((o) => o !== null) : siblings;
    const gone = seen.gone ? "Not on the market book EVE built after your order list: sold out or cancelled since" : null;
    if (!book) {
      const why = isStructure(order.location_id)
        ? "Structure market not readable: a character of yours that can dock there must allow market reading"
        : "Order book not available right now";
      const own = ownAhead({ orderId: order.order_id, isBuy, price: order.price }, siblings, null);
      return { ...base, status: "unknown", note: why, bestOther: null, unitsAhead: 0, daysAhead: null, suggest: null, corp: null, own, floor: floorOf(order) };
    }
    const others = competitors(isBuy ? book.buy : book.sell, mine);
    const own = ownAhead({ orderId: order.order_id, isBuy, price: order.price }, siblings, others[0]?.[0] ?? null);
    const perDay = pace.get(order.region_id)?.get(order.type_id) ?? null;
    // Only a sharing character is told about corp members, and only about those in its own corporation.
    const corporationId = corporationOf.get(order.characterId);
    const theirs = sharing.has(order.characterId)
      ? corp.filter((o) => o.corporationId === corporationId && o.locationId === order.location_id && o.typeId === order.type_id && o.isBuy === isBuy)
      : [];
    return {
      ...base,
      ...standing(isBuy, order.price, order.volume_remain, others, perDay),
      note: gone,
      corp: theirs.length > 0 ? corpAhead(isBuy, order.price, others, theirs) : null,
      own,
      floor: floorOf(order),
    };
  });
  return { characters, orders: rows, warnings: [...new Set(warnings)], checkedAt: Date.now() };
}
