import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import { characters, characterStock, corpWalletAccess, corpWalletEntries, corpWalletSyncs, corpWalletTransactions, eveTypes, walletSyncs } from "@/db/schema";
import { completeSignIn, revokeCharacterScopes } from "@/lib/auth/accounts";
import { FEATURE_SCOPES } from "@/lib/eve/sso";
import { readableCorpWallets } from "@/lib/income/corp";
import { incomeReport, parseFilters } from "@/lib/income/report";
import { type EsiTransaction, type JournalEntry, syncAllIncome, syncCharacterIncome } from "@/lib/income/sync";
import { canReadCorpWallet } from "@/lib/permissions";
import type { Lot } from "@/lib/trade/fifo";
import { tradeReport } from "@/lib/trade/report";
import { reconcileStock, stockCounts } from "@/lib/trade/stock";

vi.mock("@/lib/auth/tokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/tokens")>()),
  characterAccessToken: vi.fn(async () => "token"),
}));
const esiPages = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown[]>>(async () => []));
const esi = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>(async () => []));
vi.mock("@/lib/eve/esi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/eve/esi")>()),
  esiPages,
  esi,
  affiliations: vi.fn(async () => []),
}));
vi.mock("@/lib/eve/categories", () => ({ categoryNames: vi.fn(async (ids: number[]) => Object.fromEntries(ids.map((id) => [id, `Cat ${id}`]))) }));
vi.mock("@/lib/eve/prices", () => ({ averagePrices: vi.fn(async () => ({ 34: 6 })) }));

const at = (day: string) => new Date(`${day}T12:00:00Z`);
const lot = (l: Partial<Lot> & Pick<Lot, "quantity" | "date">): Lot => ({ characterId: 1, typeId: 34, unitCost: 10, unitEstimated: 0, built: false, ...l });

describe("stockCounts", () => {
  it("counts hangars, cargo and sell orders, not fitted modules, loaded charges, implants or copies", () => {
    const counts = stockCounts(
      [
        { item_id: 1, type_id: 34, quantity: 100, location_flag: "Hangar" },
        { item_id: 2, type_id: 34, quantity: 50, location_flag: "Cargo" },
        { item_id: 3, type_id: 2048, quantity: 1, location_flag: "HiSlot0" },
        { item_id: 4, type_id: 2048, quantity: 1, location_flag: "Hangar" },
        { item_id: 5, type_id: 222, quantity: 40, location_flag: "MedSlot3" },
        { item_id: 6, type_id: 9899, quantity: 1, location_flag: "Implant" },
        { item_id: 7, type_id: 1102, quantity: -2, location_flag: "Hangar", is_blueprint_copy: true },
        // A singleton reports quantity 1.
        { item_id: 8, type_id: 587, quantity: 1, location_flag: "Hangar" },
      ],
      [
        { type_id: 34, volume_remain: 25 },
        { type_id: 34, volume_remain: 999, is_buy_order: true },
      ],
    );
    expect(Object.fromEntries(counts)).toEqual({ 34: 175, 2048: 1, 587: 1 });
  });
});

describe("reconcileStock", () => {
  const counted = (counts: Record<number, number>, day = "2026-11-01") => ({ at: at(day), counts: new Map(Object.entries(counts).map(([k, v]) => [Number(k), v])) });

  it("takes what is no longer owned off the oldest lots, pooled across counted characters", () => {
    const lots = [
      lot({ quantity: 10, date: at("2026-10-01"), unitCost: 5 }),
      lot({ quantity: 10, date: at("2026-10-02"), unitCost: 7, characterId: 2 }),
      lot({ quantity: 3, date: at("2026-10-03"), typeId: 587 }),
    ];
    // 12 Tritanium owned between them, the alt holding what the main bought; no Rifter left.
    const { lots: left, gone } = reconcileStock(lots, new Map([[1, counted({ 34: 0 })], [2, counted({ 34: 12 })]]), 0);
    expect(left).toEqual([expect.objectContaining({ characterId: 1, quantity: 2, unitCost: 5 }), expect.objectContaining({ characterId: 2, quantity: 10 })]);
    expect(gone).toEqual([expect.objectContaining({ typeId: 34, quantity: 8, unitCost: 5 }), expect.objectContaining({ typeId: 587, quantity: 3 })]);
  });

  it("leaves lots alone without a count, and those newer than the count's hour", () => {
    const lots = [
      lot({ quantity: 10, date: at("2026-10-01"), characterId: 3 }),
      lot({ quantity: 10, date: new Date(at("2026-11-01").getTime() - 30 * 60 * 1000) }),
    ];
    const { lots: left, gone } = reconcileStock(lots, new Map([[1, counted({})]]));
    expect(left).toEqual(lots);
    expect(gone).toEqual([]);
  });
});

describe("canReadCorpWallet", () => {
  it("takes a wallet role in a player corporation", () => {
    expect(canReadCorpWallet(98000001, ["Junior_Accountant"])).toBe(true);
    expect(canReadCorpWallet(98000001, ["Director"])).toBe(true);
    expect(canReadCorpWallet(98000001, ["Trader", "Factory_Manager"])).toBe(false);
    expect(canReadCorpWallet(1000125, ["Accountant"])).toBe(false);
    expect(canReadCorpWallet(null, ["Accountant"])).toBe(false);
  });
});

const CORP = 98000001;
const tx = (t: Partial<EsiTransaction> & Pick<EsiTransaction, "transaction_id" | "is_buy" | "quantity" | "unit_price">): EsiTransaction => ({
  date: "2026-10-10T12:00:00Z",
  type_id: 34,
  location_id: 60003760,
  client_id: 9000,
  journal_ref_id: t.transaction_id + 100,
  ...t,
});

async function profile(ids: number[], scopes: string[], ownerHash = "h"): Promise<string> {
  const tokens = { access_token: "a", refresh_token: "r", expires_in: 1199 };
  let userId: string | null = null;
  for (const id of ids) {
    const verified = { characterId: id, name: `Pilot ${id}`, ownerHash: `${ownerHash}${id}`, scopes, expiresAt: new Date() };
    userId = (await completeSignIn({ intent: userId ? "link" : "login", currentUserId: userId, verified, tokens, affiliation: null })).userId;
  }
  return userId!;
}
const scope = { from: "2026-10-01", to: "2026-10-31", grouping: "week" as const, characterIds: [], at: null };

beforeEach(async () => {
  await db.execute(
    sql`TRUNCATE users, characters, wallet_entries, wallet_syncs, wallet_transactions, eve_types, trade_exclusions, industry_jobs, character_blueprints, character_stock, corp_wallet_access, corp_wallet_entries, corp_wallet_transactions, corp_wallet_syncs CASCADE`,
  );
  esiPages.mockReset();
  esiPages.mockImplementation(async () => []);
  esi.mockReset();
  esi.mockImplementation(async () => []);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await db.insert(eveTypes).values([
    { id: 34, name: "Tritanium", groupId: 18, categoryId: 4 },
    { id: 587, name: "Rifter", groupId: 25, categoryId: 6 },
  ]);
});

// Item names are shared with other files, which expect none of these.
afterAll(async () => {
  await db.execute(sql`TRUNCATE eve_types CASCADE`);
});

describe("stock check", () => {
  it("keeps counts of bought items only, and caps unsold stock at them", async () => {
    const userId = await profile([1, 2], [...FEATURE_SCOPES.wallet, ...FEATURE_SCOPES.assets]);
    // The alt tracks income but does not allow asset reading.
    await db.update(characters).set({ scopes: [...FEATURE_SCOPES.wallet] }).where(eq(characters.id, 2));
    esiPages.mockImplementation(async (path) =>
      path === "/characters/1/assets"
        ? [
            { item_id: 1, type_id: 34, quantity: 30, location_flag: "Hangar" },
            // Never bought: not kept.
            { item_id: 2, type_id: 11399, quantity: 5000, location_flag: "Hangar" },
            // Bought and flown since: fitted modules do not count, the hull does.
            { item_id: 3, type_id: 587, quantity: 1, location_flag: "Hangar" },
          ]
        : [],
    );
    esi.mockImplementation(async (path) => {
      if (path.startsWith("/characters/1/wallet/transactions")) {
        return [
          tx({ transaction_id: 1, is_buy: true, quantity: 100, unit_price: 10, date: "2026-10-01T12:00:00Z" }),
          tx({ transaction_id: 2, is_buy: true, quantity: 50, unit_price: 20, date: "2026-10-05T12:00:00Z" }),
          tx({ transaction_id: 3, is_buy: true, quantity: 2, unit_price: 500000, type_id: 587, date: "2026-10-05T12:00:00Z" }),
        ];
      }
      if (path === "/characters/1/orders") return [{ type_id: 34, volume_remain: 20, is_buy_order: false }];
      return [];
    });
    await syncCharacterIncome(userId, 1);
    const stored = await db.select({ typeId: characterStock.typeId, quantity: characterStock.quantity }).from(characterStock);
    expect(stored.sort((a, b) => a.typeId - b.typeId)).toEqual([{ typeId: 34, quantity: 50 }, { typeId: 587, quantity: 1 }]);
    expect((await db.select().from(walletSyncs).where(eq(walletSyncs.characterId, 1)))[0].stockAt).toBeInstanceOf(Date);

    const report = await tradeReport(userId, scope);
    // 150 Tritanium bought, 50 owned: the oldest 100 (at 10) are gone, the 50 at 20 wait. One Rifter of two is left.
    expect(report.holdings.map((h) => [h.name, h.quantity, h.cost])).toEqual([["Rifter", 1, 500000], ["Tritanium", 50, 1000]]);
    expect(report.gone.map((h) => [h.name, h.quantity, h.cost])).toEqual([["Rifter", 1, 500000], ["Tritanium", 100, 1000]]);
    expect(report.unchecked).toEqual([{ id: 2, name: "Pilot 2" }]);

    // Revoking forgets the count, and nothing is capped any more.
    await revokeCharacterScopes(userId, 1);
    expect(await db.$count(characterStock)).toBe(0);
    expect((await tradeReport(userId, scope)).gone).toEqual([]);
  });

  it("keeps the last count when assets cannot be read", async () => {
    const userId = await profile([1], [...FEATURE_SCOPES.wallet, ...FEATURE_SCOPES.assets]);
    await db.insert(characterStock).values({ characterId: 1, typeId: 34, quantity: 7 });
    esiPages.mockImplementation(async (path) => {
      if (path.includes("/assets")) throw new Error("ESI down");
      return [];
    });
    await syncCharacterIncome(userId, 1);
    expect(await db.select({ quantity: characterStock.quantity }).from(characterStock)).toEqual([{ quantity: 7 }]);
    expect((await db.select().from(walletSyncs))[0]).toMatchObject({ stockAt: null, error: expect.stringMatching(/Assets could not be read/) });
  });
});

describe("corporation wallets", () => {
  const corpJournal: JournalEntry[] = [
    { id: 11, date: "2026-10-12T12:00:00Z", ref_type: "market_transaction", amount: 3000, context_id: 21, context_id_type: "market_transaction_id" },
    { id: 12, date: "2026-10-12T12:00:00Z", ref_type: "transaction_tax", amount: -100, context_id: 21, context_id_type: "market_transaction_id" },
    { id: 13, date: "2026-10-12T12:00:00Z", ref_type: "brokers_fee", amount: -40 },
    // Moving ISK between divisions is not income.
    { id: 14, date: "2026-10-12T12:00:00Z", ref_type: "corporation_account_withdrawal", amount: 1e9 },
  ];

  function corpEsi(roles: string[]) {
    esiPages.mockImplementation(async (path) => (path === `/corporations/${CORP}/wallets/1/journal` ? corpJournal : []));
    esi.mockImplementation(async (path) => {
      if (path === "/characters/1/roles") return { roles };
      if (path.startsWith("/characters/1/wallet/transactions")) {
        // The character's own Tritanium, cheaper than the corporation's: never matched to the corporation's sale.
        return [tx({ transaction_id: 1, is_buy: true, quantity: 100, unit_price: 1, date: "2026-10-01T12:00:00Z" })];
      }
      if (path.startsWith(`/corporations/${CORP}/wallets/1/transactions`)) {
        return [
          tx({ transaction_id: 20, is_buy: true, quantity: 100, unit_price: 20, date: "2026-10-02T12:00:00Z" }),
          tx({ transaction_id: 21, is_buy: false, quantity: 100, unit_price: 30, date: "2026-10-12T12:00:00Z" }),
        ];
      }
      return [];
    });
  }

  it("reads the wallets of a corporation its character has a wallet role in, and keeps them apart", async () => {
    const userId = await profile([1], [...FEATURE_SCOPES.wallet, ...FEATURE_SCOPES.corpWallet]);
    await db.update(characters).set({ corporationId: CORP, affiliationCheckedAt: new Date() });
    corpEsi(["Accountant"]);
    await syncCharacterIncome(userId, 1);
    expect(await db.select({ allowed: corpWalletAccess.allowed }).from(corpWalletAccess)).toEqual([{ allowed: true }]);
    expect(await db.$count(corpWalletEntries)).toBe(3);
    expect(await db.$count(corpWalletTransactions)).toBe(2);
    expect(esiPages.mock.calls.filter(([path]) => path.startsWith("/corporations/")).length).toBe(7);
    expect(await readableCorpWallets(userId)).toEqual([expect.objectContaining({ corporationId: CORP, characterIds: [1], error: null })]);

    // The corporation is an owner of its own in the income report.
    const filters = { ...parseFilters({ range: "all" }), sources: ["market" as const] };
    const income = await incomeReport(userId, filters, at("2026-10-20"), [CORP]);
    expect(income.characters).toEqual([expect.objectContaining({ characterId: CORP, amount: 3000 })]);
    expect((await incomeReport(userId, filters, at("2026-10-20"))).characters).toEqual([]);

    // Its sale is matched to its own purchase, at 20, not to the character's at 1; its broker fee counts.
    const report = await tradeReport(userId, { ...scope, corporationIds: [CORP] });
    expect(report.totals).toMatchObject({ sold: 100, revenue: 3000, cost: 2000, tax: 100, profit: 900, brokerFees: 40 });
    expect(report.holdings.map((h) => [h.name, h.quantity, h.cost])).toEqual([["Tritanium", 100, 100]]);
    // Filtered out, it is gone from the report; the character's stock stays.
    const without = await tradeReport(userId, scope);
    expect(without.totals).toMatchObject({ sold: 0, brokerFees: 0 });
    expect(without.holdings).toHaveLength(1);
    // Another profile asking for it sees nothing.
    const stranger = await profile([5], [...FEATURE_SCOPES.wallet], "other");
    expect((await tradeReport(stranger, { ...scope, corporationIds: [CORP] })).totals.sold).toBe(0);
  });

  it("reads once an hour per corporation, whoever's character asks", async () => {
    const first = await profile([1], [...FEATURE_SCOPES.wallet, ...FEATURE_SCOPES.corpWallet]);
    const second = await profile([2], [...FEATURE_SCOPES.wallet, ...FEATURE_SCOPES.corpWallet], "other");
    await db.update(characters).set({ corporationId: CORP, affiliationCheckedAt: new Date() });
    esi.mockImplementation(async (path) => (path.endsWith("/roles") ? { roles: ["Director"] } : []));
    await syncCharacterIncome(first, 1);
    await syncCharacterIncome(second, 2);
    expect(esiPages.mock.calls.filter(([path]) => path.startsWith("/corporations/")).length).toBe(7);
    expect(await readableCorpWallets(second)).toEqual([expect.objectContaining({ corporationId: CORP, characterIds: [2] })]);
  });

  it("stops showing and deletes a corporation wallet once no character can read it", async () => {
    const userId = await profile([1], [...FEATURE_SCOPES.wallet, ...FEATURE_SCOPES.corpWallet]);
    await db.update(characters).set({ corporationId: CORP, affiliationCheckedAt: new Date() });
    corpEsi(["Accountant"]);
    await syncCharacterIncome(userId, 1);
    expect(await db.$count(corpWalletEntries)).toBe(3);

    // The role was taken away in game.
    await db.update(walletSyncs).set({ attemptedAt: new Date(0) });
    corpEsi(["Trader"]);
    await syncCharacterIncome(userId, 1);
    expect(await readableCorpWallets(userId)).toEqual([]);
    expect(await db.$count(corpWalletEntries)).toBe(0);
    expect(await db.$count(corpWalletTransactions)).toBe(0);
    expect(await db.$count(corpWalletSyncs)).toBe(0);
  });

  it("hides the wallet when the character leaves the corporation or revokes, and the daily run deletes it", async () => {
    const userId = await profile([1], [...FEATURE_SCOPES.wallet, ...FEATURE_SCOPES.corpWallet]);
    await db.update(characters).set({ corporationId: CORP, affiliationCheckedAt: new Date() });
    corpEsi(["Accountant"]);
    await syncCharacterIncome(userId, 1);
    await db.update(characters).set({ corporationId: 98000002 });
    expect(await readableCorpWallets(userId)).toEqual([]);
    await db.update(characters).set({ corporationId: CORP });
    expect(await readableCorpWallets(userId)).toHaveLength(1);

    await revokeCharacterScopes(userId, 1);
    expect(await readableCorpWallets(userId)).toEqual([]);
    expect(await db.$count(corpWalletEntries)).toBe(3);
    await syncAllIncome(10_000);
    expect(await db.$count(corpWalletEntries)).toBe(0);
  });
});
