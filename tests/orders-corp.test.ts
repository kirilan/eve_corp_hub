import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import { characters, users } from "@/db/schema";
import { openOrders } from "@/lib/orders/check";

// openOrders end to end, EVE mocked: a sell order undercut at 4-HWWF by a corp member who shares too
// (the case checked in production on 2026-11-22).
const HWWF = 1053970513596;
const AB = 12076;
vi.mock("@/lib/auth/tokens", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/tokens")>()), characterAccessToken: vi.fn(async () => "tok") }));
const characterOrders = (path: string) => {
  if (path === "/characters/1/orders")
    return [{ order_id: 9, type_id: AB, region_id: 10000003, location_id: HWWF, range: "region", price: 152000, volume_total: 5, volume_remain: 5, issued: "2026-11-22T13:00:00Z", duration: 90 }];
  if (path === "/characters/2/orders")
    return [{ order_id: 8, type_id: AB, region_id: 10000003, location_id: HWWF, range: "region", price: 148900, volume_total: 3, volume_remain: 3, issued: "2026-11-22T13:00:00Z", duration: 90 }];
  throw new Error(`unexpected ${path}`);
};
vi.mock("@/lib/eve/esi", async (orig) => ({
  ...(await orig<typeof import("@/lib/eve/esi")>()),
  affiliations: vi.fn(async () => []),
  esi: vi.fn(async (path: string) => characterOrders(path)),
  esiCached: vi.fn(async (path: string) => ({
    data: characterOrders(path),
    lastModified: new Date("2026-11-22T14:45:00Z"),
    expires: new Date("2026-11-22T15:05:00Z"),
  })),
}));
// The book at 4-HWWF; a test may swap in one with the orders behind it by id.
const market = vi.hoisted(() => ({
  sell: [] as [number, number][],
  ids: null as null | { buy: [number, number, number][]; sell: [number, number, number][]; builtAt: Date },
}));
vi.mock("@/lib/industry/market", async (orig) => ({
  ...(await orig<typeof import("@/lib/industry/market")>()),
  locationPrices: vi.fn(async () => ({
    books: new Map([[AB, { buy: [], sell: market.sell }]]),
    orders: new Map(market.ids ? [[AB, market.ids]] : []),
    asOf: new Date(),
    nextUpdate: null,
    available: true,
    warnings: [],
  })),
}));
vi.mock("@/lib/industry/history", () => ({ regionPace: vi.fn(async () => ({ pace: new Map(), warnings: [] })) }));
vi.mock("@/lib/eve/names", async (orig) => ({ ...(await orig<typeof import("@/lib/eve/names")>()), entityNames: vi.fn(async () => ({})) }));
vi.mock("@/lib/eve/types", async (orig) => ({ ...(await orig<typeof import("@/lib/eve/types")>()), typeNames: vi.fn(async () => new Map()) }));

beforeEach(async () => {
  await db.execute(sql`TRUNCATE users, characters CASCADE`);
  market.sell = [[148900, 204], [149000, 646], [152000, 5]];
  market.ids = null;
});

async function pilots(share: [boolean, boolean], corporations: [number, number] = [98819027, 98819027]): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, id] of [1, 2].entries()) {
    const [u] = await db.insert(users).values({}).returning();
    ids.push(u.id);
    await db.insert(characters).values({
      id,
      userId: u.id,
      name: `Pilot ${id}`,
      ownerHash: `owner-${id}`,
      corporationId: corporations[i],
      affiliationCheckedAt: new Date(),
      scopes: ["esi-markets.read_character_orders.v1"],
      refreshTokenEnc: "x",
      shareOrdersWithCorp: share[i],
    });
  }
  return ids;
}

describe("openOrders with corp sharing", () => {
  it("marks an order a sharing corp member undercuts, reading their orders when none are kept", async () => {
    const [me] = await pilots([true, true]);
    const report = await openOrders(me);
    expect(report.orders[0]).toMatchObject({ status: "undercut", bestOther: 148900, corp: { units: 3, holdsBest: true } });
    // ESI's cache headers say how old the order list is, apart from when the page asked.
    expect(report.characters[0]).toMatchObject({ ordersAsOf: "2026-11-22T14:45:00.000Z", ordersNextRefresh: "2026-11-22T15:05:00.000Z" });
  });

  it("marks nothing unless both share and are in the same corporation", async () => {
    for (const [share, corporations] of [
      [[true, false], undefined],
      [[false, true], undefined],
      [[true, true], [98819027, 98000001]],
    ] as const) {
      await db.execute(sql`TRUNCATE users, characters CASCADE`);
      const [me] = await pilots([...share], corporations && [...corporations]);
      expect((await openOrders(me)).orders[0]).toMatchObject({ status: "undercut", corp: null });
    }
  });
});

describe("openOrders with the book's order ids", () => {
  // Pilot 1's order list (built 14:45) has order 9 at 152,000; it has since been re-priced in game.
  const others: [number, number, number][] = [[101, 148900, 204], [102, 149000, 646]];

  it("checks a re-priced order at the newer book's price, not as its own competitor", async () => {
    const [me] = await pilots([false, false]);
    market.sell = [[148800, 5], [148900, 204], [149000, 646]];
    market.ids = { buy: [], sell: [[9, 148800, 5], ...others], builtAt: new Date("2026-11-22T14:55:00Z") };
    expect((await openOrders(me)).orders[0]).toMatchObject({ price: 148800, listedPrice: 152000, status: "cheapest", bestOther: 148900, note: null });
  });

  it("keeps the order list's price when it is newer than the book, still finding the order by id", async () => {
    const [me] = await pilots([false, false]);
    market.sell = [[148800, 5], [148900, 204], [149000, 646]];
    market.ids = { buy: [], sell: [[9, 148800, 5], ...others], builtAt: new Date("2026-11-22T14:40:00Z") };
    // The book's 148,800 is order 9 as it was, so it is not a competitor; the list's 152,000 is newer.
    expect((await openOrders(me)).orders[0]).toMatchObject({ price: 152000, listedPrice: null, status: "undercut", bestOther: 148900 });
  });

  it("says when the newer book no longer has the order", async () => {
    const [me] = await pilots([false, false]);
    market.sell = [[148900, 204], [149000, 646]];
    market.ids = { buy: [], sell: others, builtAt: new Date("2026-11-22T14:55:00Z") };
    expect((await openOrders(me)).orders[0].note).toMatch(/sold out or cancelled/);
  });
});
