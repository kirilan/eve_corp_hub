import "server-only";
import { and, eq, inArray, isNull, lt, max, notInArray, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db, type Tx } from "@/db";
import { characters, corpWalletAccess, corpWalletEntries, corpWalletSyncs, corpWalletTransactions } from "@/db/schema";
import { lockOwnedCharacter } from "@/lib/auth/accounts";
import { deadlineSignal, OPERATION_TIMEOUT_MS } from "@/lib/eve/deadline";
import { esiPages } from "@/lib/eve/esi";
import { hasFeature } from "@/lib/eve/sso";
import { type JournalEntry, readTransactions, transactionRows, walletRows } from "./sync";

/**
 * Corporation wallets in Personal income. A character that allows corp wallet reading and holds a
 * role that reads its corporation's wallets in game (see `canReadCorpWallet`) brings in the
 * corporation's seven wallet divisions: their income and charges, and their market transactions.
 * The data belongs to the corporation, so it is kept once per corporation, read at most hourly
 * whoever's character reads it, shown only to profiles with such a character in that corporation
 * now (`readableCorpWallets`), and deleted once none is left (`pruneCorpWallets`).
 */

export const CORP_DIVISIONS = [1, 2, 3, 4, 5, 6, 7] as const;

// ESI caches corporation wallets for an hour, as it does a character's.
const SYNC_INTERVAL_MS = 60 * 60 * 1000;
const JOURNAL_DAYS = 30;

function due(before: Date) {
  return or(
    lt(corpWalletSyncs.leaseExpiresAt, new Date()),
    and(isNull(corpWalletSyncs.leaseId), or(isNull(corpWalletSyncs.attemptedAt), lt(corpWalletSyncs.attemptedAt, before))),
  );
}

/** Whether a character is still one through which its profile may read this corporation's wallets. */
async function stillReads(tx: Tx, userId: string, characterId: number, corporationId: number) {
  const character = await lockOwnedCharacter(tx, userId, characterId);
  if (!character || character.corporationId !== corporationId || !hasFeature(character.scopes, "corpWallet")) return false;
  const [access] = await tx.select().from(corpWalletAccess).where(eq(corpWalletAccess.characterId, characterId));
  return access?.allowed === true && access.corporationId === corporationId;
}

/**
 * Reads a corporation's wallet divisions with a character's token, unless another read of the
 * same corporation ran within the hour. The character must still read the corporation's wallets
 * when the results are written; a failure is recorded on the corporation and never fails the
 * character's own sync.
 */
export async function syncCorpWallet(userId: string, characterId: number, corporationId: number, token: string, parentSignal?: AbortSignal): Promise<void> {
  const signal = deadlineSignal(OPERATION_TIMEOUT_MS, parentSignal);
  const now = new Date();
  const leaseId = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + OPERATION_TIMEOUT_MS + 15_000);
  const claimed = await db.transaction(async (tx) => {
    if (!(await stillReads(tx, userId, characterId, corporationId))) return false;
    const [row] = await tx
      .insert(corpWalletSyncs)
      .values({ corporationId, attemptedAt: now, leaseId, leaseExpiresAt })
      .onConflictDoUpdate({
        target: corpWalletSyncs.corporationId,
        set: { attemptedAt: now, leaseId, leaseExpiresAt },
        setWhere: due(new Date(now.getTime() - SYNC_INTERVAL_MS)),
      })
      .returning();
    return row !== undefined;
  });
  if (!claimed) return;
  const ownsLease = and(eq(corpWalletSyncs.corporationId, corporationId), eq(corpWalletSyncs.leaseId, leaseId));
  try {
    const newest = new Map(
      (
        await db
          .select({ division: corpWalletTransactions.division, newest: max(corpWalletTransactions.transactionId) })
          .from(corpWalletTransactions)
          .where(eq(corpWalletTransactions.corporationId, corporationId))
          .groupBy(corpWalletTransactions.division)
      ).map((row) => [row.division, row.newest]),
    );
    const entries: (typeof corpWalletEntries.$inferInsert)[] = [];
    const trades: (typeof corpWalletTransactions.$inferInsert)[] = [];
    // One division at a time: seven divisions at once, each paging in parallel, would be a burst ESI does not need.
    for (const division of CORP_DIVISIONS) {
      const base = `/corporations/${corporationId}/wallets/${division}`;
      const [journal, transactions] = await Promise.all([
        esiPages<JournalEntry>(`${base}/journal`, { token, signal }),
        readTransactions(`${base}/transactions`, token, newest.get(division) ?? null, signal),
      ]);
      // The rows are a character's shape; the corporation and division take the character's place.
      const owned = <T extends { characterId: number }>(row: T) => {
        const { characterId, ...rest } = row;
        void characterId;
        return { ...rest, corporationId, division };
      };
      entries.push(...walletRows(0, journal).map(owned));
      trades.push(...transactionRows(0, transactions).map(owned));
    }
    await db.transaction(async (tx) => {
      if (!(await stillReads(tx, userId, characterId, corporationId))) return;
      const [lease] = await tx.select().from(corpWalletSyncs).where(ownsLease);
      if (!lease?.leaseExpiresAt || lease.leaseExpiresAt <= new Date()) return;
      signal.throwIfAborted();
      for (let i = 0; i < entries.length; i += 1000) {
        await tx
          .insert(corpWalletEntries)
          .values(entries.slice(i, i + 1000))
          .onConflictDoUpdate({
            target: [corpWalletEntries.corporationId, corpWalletEntries.division, corpWalletEntries.journalId],
            set: { transactionId: sql`excluded.transaction_id` },
            setWhere: sql`${corpWalletEntries.transactionId} IS NULL AND excluded.transaction_id IS NOT NULL`,
          });
      }
      for (let i = 0; i < trades.length; i += 1000) {
        await tx.insert(corpWalletTransactions).values(trades.slice(i, i + 1000)).onConflictDoNothing();
      }
      const historyFrom = new Date(now.getTime() - JOURNAL_DAYS * 24 * 60 * 60 * 1000);
      await tx
        .update(corpWalletSyncs)
        .set({ historyFrom: sql`coalesce(${corpWalletSyncs.historyFrom}, ${historyFrom})`, syncedAt: now, error: null, leaseId: null, leaseExpiresAt: null })
        .where(ownsLease);
    });
  } catch (error) {
    console.warn(`corporation wallet sync failed for corporation ${corporationId}`, error);
    const message = error instanceof Error ? error.message : String(error);
    await db.update(corpWalletSyncs).set({ error: message, leaseId: null, leaseExpiresAt: null }).where(ownsLease);
  }
}

/** Deletes what is kept of corporation wallets that no character can read any more. */
export async function pruneCorpWallets(): Promise<void> {
  const readable = db.select({ id: corpWalletAccess.corporationId }).from(corpWalletAccess).where(eq(corpWalletAccess.allowed, true));
  await db.transaction(async (tx) => {
    await tx.delete(corpWalletEntries).where(notInArray(corpWalletEntries.corporationId, readable));
    await tx.delete(corpWalletTransactions).where(notInArray(corpWalletTransactions.corporationId, readable));
    await tx.delete(corpWalletSyncs).where(notInArray(corpWalletSyncs.corporationId, readable));
  });
}

export type CorpWallet = {
  corporationId: number;
  // The profile's characters it is read through.
  characterIds: number[];
  historyFrom: Date | null;
  syncedAt: Date | null;
  error: string | null;
};

/**
 * The corporation wallets a profile may see: those of corporations one of its characters is in now,
 * allows corp wallet reading for, and held a wallet role in at its last sync.
 */
export async function readableCorpWallets(userId: string): Promise<CorpWallet[]> {
  const rows = await db
    .select({ corporationId: corpWalletAccess.corporationId, characterId: characters.id, scopes: characters.scopes })
    .from(corpWalletAccess)
    .innerJoin(characters, and(eq(characters.id, corpWalletAccess.characterId), eq(characters.corporationId, corpWalletAccess.corporationId)))
    .where(and(eq(characters.userId, userId), eq(corpWalletAccess.allowed, true)));
  const through = new Map<number, number[]>();
  for (const row of rows) {
    if (!hasFeature(row.scopes, "corpWallet")) continue;
    through.set(row.corporationId, [...(through.get(row.corporationId) ?? []), row.characterId]);
  }
  if (through.size === 0) return [];
  const syncs = await db.select().from(corpWalletSyncs).where(inArray(corpWalletSyncs.corporationId, [...through.keys()]));
  const syncOf = new Map(syncs.map((row) => [row.corporationId, row]));
  return [...through].map(([corporationId, characterIds]) => {
    const sync = syncOf.get(corporationId);
    return { corporationId, characterIds, historyFrom: sync?.historyFrom ?? null, syncedAt: sync?.syncedAt ?? null, error: sync?.error ?? null };
  });
}

/** Per character that allows corp wallet reading: the corporation it was last checked in and whether its roles read the wallets. */
export async function corpWalletChecks(userId: string): Promise<Map<number, { corporationId: number; allowed: boolean }>> {
  const rows = await db
    .select({ characterId: corpWalletAccess.characterId, corporationId: corpWalletAccess.corporationId, allowed: corpWalletAccess.allowed })
    .from(corpWalletAccess)
    .innerJoin(characters, eq(characters.id, corpWalletAccess.characterId))
    .where(eq(characters.userId, userId));
  return new Map(rows.map(({ characterId, ...row }) => [characterId, row]));
}
