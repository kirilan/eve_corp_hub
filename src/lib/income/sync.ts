import "server-only";
import { and, arrayContains, asc, eq, lt, max, or, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { lockOwnedCharacter, refreshCharacterAffiliations } from "@/lib/auth/accounts";
import { deadlineSignal, OPERATION_TIMEOUT_MS } from "@/lib/eve/deadline";
import {
  characterBlueprints,
  characters,
  characterStock,
  corpWalletAccess,
  industryJobs,
  walletEntries,
  walletSyncs,
  walletTransactions,
} from "@/db/schema";
import { characterAccessToken, ConsentMissingError } from "@/lib/auth/tokens";
import { esi, esiPages } from "@/lib/eve/esi";
import { FEATURE_SCOPES, hasFeature } from "@/lib/eve/sso";
import { canReadCorpWallet } from "@/lib/permissions";
import { type EsiAsset, type EsiOrder, stockCounts } from "@/lib/trade/stock";
import { pruneCorpWallets, syncCorpWallet } from "./corp";
import { expenseOf, sourceOf } from "./sources";

// ESI caches the journal for an hour: syncing more often only re-reads the same pages.
const SYNC_INTERVAL_MS = 60 * 60 * 1000;
const JOURNAL_DAYS = 30;
// The transactions endpoint is not paged: each read returns the newest transactions before `from_id`,
// up to a few thousand. A trader busy enough to need more reads than this has a gap, not an error.
const TRANSACTION_READS = 10;
const TRANSACTION_PAGE = 1000;
// A hoarder's assets run to many pages of 1000 items.
const ASSET_PAGES = 200;

export type JournalEntry = {
  id: number;
  date: string;
  ref_type: string;
  amount?: number;
  tax?: number;
  context_id?: number;
  context_id_type?: string;
};

export type EsiTransaction = {
  transaction_id: number;
  date: string;
  type_id: number;
  quantity: number;
  unit_price: number;
  is_buy: boolean;
  location_id: number;
  client_id: number;
  journal_ref_id: number;
};

export type EsiJob = {
  job_id: number;
  activity_id: number;
  blueprint_id: number;
  blueprint_type_id: number;
  product_type_id?: number;
  runs: number;
  licensed_runs?: number;
  successful_runs?: number;
  cost?: number;
  status: string;
  facility_id: number;
  start_date: string;
  end_date: string;
  completed_date?: string;
};

export type EsiBlueprint = { item_id: number; type_id: number; material_efficiency: number; time_efficiency: number; runs: number; quantity: number };

export function jobRows(characterId: number, jobs: EsiJob[]): (typeof industryJobs.$inferInsert)[] {
  return jobs.map((job) => ({
    characterId,
    jobId: job.job_id,
    activityId: job.activity_id,
    blueprintId: job.blueprint_id,
    blueprintTypeId: job.blueprint_type_id,
    productTypeId: job.product_type_id ?? null,
    runs: job.runs,
    licensedRuns: job.licensed_runs ?? null,
    successfulRuns: job.successful_runs ?? null,
    cost: job.cost ?? null,
    status: job.status,
    facilityId: job.facility_id,
    startDate: new Date(job.start_date),
    endDate: new Date(job.end_date),
    completedDate: job.completed_date ? new Date(job.completed_date) : null,
  }));
}

type IndustryRead = { jobs: EsiJob[]; blueprints: EsiBlueprint[] } | { error: string };

/** A character's jobs of the last 90 days and its blueprints. A failure here is reported, never fatal to the wallet sync. */
async function readIndustry(characterId: number, token: string, signal: AbortSignal): Promise<IndustryRead> {
  try {
    const [jobs, blueprints] = await Promise.all([
      esi<EsiJob[]>(`/characters/${characterId}/industry/jobs?include_completed=true`, { token, signal }),
      esiPages<EsiBlueprint>(`/characters/${characterId}/blueprints`, { token, signal }),
    ]);
    if (!Array.isArray(jobs)) throw new Error("industry jobs are not a list");
    return { jobs, blueprints };
  } catch (error) {
    console.warn(`industry read failed for character ${characterId}`, error);
    return { error: `Industry jobs could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

type StockRead = { counts: Map<number, number> } | { error: string };

/** What a character owns of every item type, for capping unsold stock. A failure keeps the last count. */
async function readStock(characterId: number, token: string, signal: AbortSignal): Promise<StockRead> {
  try {
    const [assets, orders] = await Promise.all([
      esiPages<EsiAsset>(`/characters/${characterId}/assets`, { token, signal, maxPages: ASSET_PAGES }),
      esi<EsiOrder[]>(`/characters/${characterId}/orders`, { token, signal }),
    ]);
    if (!Array.isArray(orders)) throw new Error("market orders are not a list");
    return { counts: stockCounts(assets, orders) };
  } catch (error) {
    console.warn(`asset read failed for character ${characterId}`, error);
    return { error: `Assets could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

type RolesRead = { roles: string[] } | { error: string };

/** The character's corporation roles, to know whether it reads the corporation's wallets. */
async function readRoles(characterId: number, token: string, signal: AbortSignal): Promise<RolesRead> {
  try {
    const roles = await esi<{ roles?: string[] }>(`/characters/${characterId}/roles`, { token, signal });
    return { roles: Array.isArray(roles?.roles) ? roles.roles : [] };
  } catch (error) {
    console.warn(`roles read failed for character ${characterId}`, error);
    return { error: `Corporation roles could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Whether the tracker keeps a journal line: ISK coming in from income, or going out on charges against it. */
function kept(entry: JournalEntry): boolean {
  const amount = entry.amount ?? 0;
  return (sourceOf(entry.ref_type) !== null && amount > 0) || (expenseOf(entry.ref_type) !== null && amount < 0);
}

/** The income and charge lines of a wallet journal, as rows to store. Everything else in the wallet is dropped here. */
export function walletRows(characterId: number, journal: JournalEntry[]): (typeof walletEntries.$inferInsert)[] {
  return journal
    .filter(kept)
    .map((entry) => ({
      characterId,
      journalId: entry.id,
      date: new Date(entry.date),
      refType: entry.ref_type,
      amount: entry.amount ?? 0,
      tax: entry.tax ?? 0,
      solarSystemId: entry.context_id_type === "system_id" ? (entry.context_id ?? null) : null,
      // Sales tax names the sale it was charged on.
      transactionId: entry.context_id_type === "market_transaction_id" ? (entry.context_id ?? null) : null,
    }));
}

export function transactionRows(characterId: number, transactions: EsiTransaction[]): (typeof walletTransactions.$inferInsert)[] {
  return transactions
    .filter((t) => t.quantity > 0)
    .map((t) => ({
      characterId,
      transactionId: t.transaction_id,
      date: new Date(t.date),
      typeId: t.type_id,
      quantity: t.quantity,
      unitPrice: t.unit_price,
      isBuy: Boolean(t.is_buy),
      locationId: t.location_id,
      clientId: t.client_id,
      journalRefId: t.journal_ref_id,
    }));
}

/**
 * A wallet's market transactions newer than `knownUpTo` (the newest already stored), walking back
 * with `from_id` until it reaches stored ones or the end of ESI's 30 days. Some overlap is harmless.
 * `path` is a character's or a corporation division's transactions.
 */
export async function readTransactions(path: string, token: string, knownUpTo: number | null, signal: AbortSignal): Promise<EsiTransaction[]> {
  const out = new Map<number, EsiTransaction>();
  let fromId: number | null = null;
  for (let read = 0; read < TRANSACTION_READS; read++) {
    const query: string = fromId === null ? "" : `?from_id=${fromId}`;
    const page = await esi<EsiTransaction[]>(`${path}${query}`, { token, signal });
    if (!Array.isArray(page)) throw new Error("wallet transactions are not a list");
    let added = 0;
    for (const t of page) {
      if (out.has(t.transaction_id)) continue;
      out.set(t.transaction_id, t);
      added++;
    }
    if (added === 0 || page.length < TRANSACTION_PAGE) break;
    const oldest = Math.min(...page.map((t) => t.transaction_id));
    if (knownUpTo !== null && oldest <= knownUpTo) break;
    fromId = oldest - 1;
  }
  return [...out.values()];
}

/**
 * Claims one due character before fetching. The random lease also identifies this exact ownership
 * and attempt: transfer/unlink deletes it, and revoke/delete-history invalidates it. Recheck it
 * under the character lock before any writes, including error status.
 */
export async function syncCharacterIncome(userId: string, characterId: number, parentSignal?: AbortSignal): Promise<void> {
  const signal = deadlineSignal(OPERATION_TIMEOUT_MS, parentSignal);
  const now = new Date();
  const leaseId = randomUUID();
  const claim = await db.transaction(async (tx) => {
    const character = await lockOwnedCharacter(tx, userId, characterId);
    if (!character || !hasFeature(character.scopes, "wallet") || signal.aborted) return null;
    const [claimed] = await tx.insert(walletSyncs).values({
      characterId, attemptedAt: now, leaseId, leaseExpiresAt: new Date(now.getTime() + OPERATION_TIMEOUT_MS + 15_000),
    }).onConflictDoUpdate({
      target: walletSyncs.characterId,
      set: { attemptedAt: now, leaseId, leaseExpiresAt: new Date(now.getTime() + OPERATION_TIMEOUT_MS + 15_000) },
      setWhere: due(new Date(now.getTime() - SYNC_INTERVAL_MS)),
    }).returning();
    return claimed
      ? {
          ownerHash: character.ownerHash,
          industry: hasFeature(character.scopes, "industry"),
          assets: hasFeature(character.scopes, "assets"),
          corpWallet: hasFeature(character.scopes, "corpWallet"),
        }
      : null;
  });
  if (!claim) return;
  const ownsLease = and(eq(walletSyncs.characterId, characterId), eq(walletSyncs.leaseId, leaseId));
  try {
    const token = await characterAccessToken(userId, characterId, "wallet", signal);
    signal.throwIfAborted();
    // Roles are the current corporation's: read them against the corporation the character is in now.
    let corporationId: number | null = null;
    if (claim.corpWallet) {
      await refreshCharacterAffiliations([characterId]);
      const [row] = await db.select({ corporationId: characters.corporationId }).from(characters).where(eq(characters.id, characterId));
      corporationId = row?.corporationId ?? null;
    }
    const [{ newest }] = await db
      .select({ newest: max(walletTransactions.transactionId) })
      .from(walletTransactions)
      .where(eq(walletTransactions.characterId, characterId));
    const [journal, transactions, industry, stock, roles] = await Promise.all([
      esiPages<JournalEntry>(`/characters/${characterId}/wallet/journal`, { token, signal }),
      readTransactions(`/characters/${characterId}/wallet/transactions`, token, newest ?? null, signal),
      claim.industry ? readIndustry(characterId, token, signal) : null,
      claim.assets ? readStock(characterId, token, signal) : null,
      claim.corpWallet && corporationId !== null ? readRoles(characterId, token, signal) : null,
    ]);
    const rows = walletRows(characterId, journal);
    const trades = transactionRows(characterId, transactions);
    const corpAccess = await db.transaction(async (tx) => {
      const character = await lockOwnedCharacter(tx, userId, characterId);
      if (!character || character.ownerHash !== claim.ownerHash || !hasFeature(character.scopes, "wallet")) return null;
      const [lease] = await tx.select().from(walletSyncs).where(ownsLease);
      if (!lease || !lease.leaseExpiresAt || lease.leaseExpiresAt <= new Date()) return null;
      signal.throwIfAborted();
      for (let i = 0; i < rows.length; i += 1000) {
        signal.throwIfAborted();
        // Lines stored before sales tax kept its transaction get it on the next read.
        await tx
          .insert(walletEntries)
          .values(rows.slice(i, i + 1000))
          .onConflictDoUpdate({
            target: [walletEntries.characterId, walletEntries.journalId],
            set: { transactionId: sql`excluded.transaction_id` },
            setWhere: sql`${walletEntries.transactionId} IS NULL AND excluded.transaction_id IS NOT NULL`,
          });
      }
      for (let i = 0; i < trades.length; i += 1000) {
        signal.throwIfAborted();
        await tx.insert(walletTransactions).values(trades.slice(i, i + 1000)).onConflictDoNothing();
      }
      if (industry && "jobs" in industry) {
        // A job's row changes as it runs: status, outcome and completion are taken from the newest read.
        const jobs = jobRows(characterId, industry.jobs);
        for (let i = 0; i < jobs.length; i += 1000) {
          await tx
            .insert(industryJobs)
            .values(jobs.slice(i, i + 1000))
            .onConflictDoUpdate({
              target: [industryJobs.characterId, industryJobs.jobId],
              set: {
                status: sql`excluded.status`,
                successfulRuns: sql`excluded.successful_runs`,
                completedDate: sql`excluded.completed_date`,
                endDate: sql`excluded.end_date`,
                cost: sql`coalesce(excluded.cost, ${industryJobs.cost})`,
              },
            });
        }
        // Blueprints are kept once seen: a used-up copy still says what ME its jobs ran at.
        const prints = industry.blueprints.map((b) => ({
          characterId,
          itemId: b.item_id,
          typeId: b.type_id,
          materialEfficiency: b.material_efficiency,
          timeEfficiency: b.time_efficiency,
          runs: b.runs,
          quantity: b.quantity,
          firstSeen: now,
          lastSeen: now,
        }));
        for (let i = 0; i < prints.length; i += 1000) {
          await tx
            .insert(characterBlueprints)
            .values(prints.slice(i, i + 1000))
            .onConflictDoUpdate({
              target: [characterBlueprints.characterId, characterBlueprints.itemId],
              set: {
                materialEfficiency: sql`excluded.material_efficiency`,
                timeEfficiency: sql`excluded.time_efficiency`,
                runs: sql`excluded.runs`,
                quantity: sql`excluded.quantity`,
                lastSeen: sql`excluded.last_seen`,
              },
            });
        }
      }
      let stockAt: Date | undefined;
      if (stock && "counts" in stock && hasFeature(character.scopes, "assets")) {
        // Only types the profile bought or built: the rest of the hangar is none of the tracker's business.
        const tracked = new Set(
          (
            await tx
              .selectDistinct({ typeId: walletTransactions.typeId })
              .from(walletTransactions)
              .innerJoin(characters, eq(characters.id, walletTransactions.characterId))
              .where(and(eq(characters.userId, userId), eq(walletTransactions.isBuy, true)))
          )
            .map((row) => row.typeId)
            .concat(
              (
                await tx
                  .selectDistinct({ typeId: industryJobs.productTypeId })
                  .from(industryJobs)
                  .innerJoin(characters, eq(characters.id, industryJobs.characterId))
                  .where(eq(characters.userId, userId))
              ).flatMap((row) => (row.typeId === null ? [] : [row.typeId])),
            ),
        );
        const held = [...stock.counts]
          .filter(([typeId]) => tracked.has(typeId))
          .map(([typeId, quantity]) => ({ characterId, typeId, quantity }));
        await tx.delete(characterStock).where(eq(characterStock.characterId, characterId));
        for (let i = 0; i < held.length; i += 1000) await tx.insert(characterStock).values(held.slice(i, i + 1000));
        stockAt = now;
      }
      let corpAccess: { corporationId: number; allowed: boolean } | null = null;
      if (roles && "roles" in roles && corporationId !== null && hasFeature(character.scopes, "corpWallet") && character.corporationId === corporationId) {
        corpAccess = { corporationId, allowed: canReadCorpWallet(corporationId, roles.roles) };
        await tx
          .insert(corpWalletAccess)
          .values({ characterId, ...corpAccess, checkedAt: now })
          .onConflictDoUpdate({ target: corpWalletAccess.characterId, set: { ...corpAccess, checkedAt: now } });
      }
      const errors = [industry, stock, roles].flatMap((read) => (read && "error" in read ? [read.error] : []));
      const historyFrom = new Date(now.getTime() - JOURNAL_DAYS * 24 * 60 * 60 * 1000);
      await tx.update(walletSyncs).set({
        historyFrom: sql`coalesce(${walletSyncs.historyFrom}, ${historyFrom})`,
        syncedAt: now, error: errors.length > 0 ? errors.join(" ") : null, leaseId: null, leaseExpiresAt: null,
        ...(stockAt && { stockAt }),
      }).where(ownsLease);
      return corpAccess;
    });
    // The corporation's wallets are synced on their own claim: several characters, on several
    // profiles, may read the same corporation, and one read an hour serves them all.
    if (corpAccess?.allowed) await syncCorpWallet(userId, characterId, corpAccess.corporationId, token, signal);
    else if (corpAccess) await pruneCorpWallets();
  } catch (error) {
    const message = error instanceof ConsentMissingError
      ? "Wallet access was revoked in EVE; grant it again to keep tracking"
      : error instanceof Error ? error.message : String(error);
    if (!(error instanceof ConsentMissingError)) console.warn(`wallet sync failed for character ${characterId}`, error);
    await db.transaction(async (tx) => {
      const character = await lockOwnedCharacter(tx, userId, characterId);
      if (!character || character.ownerHash !== claim.ownerHash) return;
      await tx.update(walletSyncs).set({ error: message, leaseId: null, leaseExpiresAt: null }).where(ownsLease);
    });
  }
}

const tracking = arrayContains(characters.scopes, [...FEATURE_SCOPES.wallet]);

function due(before: Date) {
  return or(
    // A killed worker is retried after its lease, rather than held off for the full hour.
    lt(walletSyncs.leaseExpiresAt, new Date()),
    and(isNull(walletSyncs.leaseId), or(isNull(walletSyncs.attemptedAt), lt(walletSyncs.attemptedAt, before))),
  );
}

/** Syncs a profile's tracked characters not synced within the hour; called when the owner opens the tracker. */
export async function syncStaleIncome(userId: string): Promise<void> {
  const stale = await db
    .select({ id: characters.id })
    .from(characters)
    .leftJoin(walletSyncs, eq(walletSyncs.characterId, characters.id))
    .where(and(eq(characters.userId, userId), tracking, due(new Date(Date.now() - SYNC_INTERVAL_MS))));
  const signal = deadlineSignal(OPERATION_TIMEOUT_MS);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, stale.length) }, async () => {
    while (next < stale.length && !signal.aborted) await syncCharacterIncome(userId, stale[next++].id, signal);
  }));
}

/**
 * Syncs every tracked character across all profiles, least recently attempted first, until the
 * time budget runs out. Run daily by cron so history has no gaps even for owners who rarely look:
 * the journal only reaches 30 days back.
 */
export async function syncAllIncome(budgetMs: number, concurrency = 4): Promise<{ synced: number; remaining: number }> {
  const deadline = Date.now() + budgetMs;
  const signal = deadlineSignal(Math.max(1, budgetMs));
  // Corporation wallets nobody can read any more are not kept.
  await pruneCorpWallets();
  const queue = await db
    .select({ id: characters.id, userId: characters.userId })
    .from(characters)
    .leftJoin(walletSyncs, eq(walletSyncs.characterId, characters.id))
    .where(and(tracking, due(new Date(Date.now() - SYNC_INTERVAL_MS))))
    .orderBy(sql`${walletSyncs.attemptedAt} asc nulls first`, asc(characters.id));
  let next = 0;
  let synced = 0;
  async function worker() {
    while (next < queue.length && Date.now() < deadline) {
      const character = queue[next++];
      await syncCharacterIncome(character.userId, character.id, signal);
      synced++;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { synced, remaining: queue.length - synced };
}

/** Forgets a character's stored income history. If it still allows wallet tracking, the next sync starts over from 30 days back. */
export async function deleteIncomeHistory(userId: string, characterId: number): Promise<void> {
  await db.transaction(async (tx) => {
    if (!await lockOwnedCharacter(tx, userId, characterId)) throw new Error("that character is not linked to your profile");
    await tx.delete(walletEntries).where(eq(walletEntries.characterId, characterId));
    await tx.delete(walletTransactions).where(eq(walletTransactions.characterId, characterId));
    await tx.delete(industryJobs).where(eq(industryJobs.characterId, characterId));
    await tx.delete(characterBlueprints).where(eq(characterBlueprints.characterId, characterId));
    await tx.delete(characterStock).where(eq(characterStock.characterId, characterId));
    await tx.delete(walletSyncs).where(eq(walletSyncs.characterId, characterId));
  });
}
