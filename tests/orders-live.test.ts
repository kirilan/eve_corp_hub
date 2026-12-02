import { describe, expect, it } from "vitest";
import { marketFrom } from "@/lib/industry/market";
import { liveOrder } from "@/lib/orders/live";

const LIST = new Date("2026-12-02T08:00:00Z");
const NEWER = new Date("2026-12-02T08:10:00Z");
const OLDER = new Date("2026-12-02T07:50:00Z");
const mine = { orderId: 9, isBuy: false, price: 100, remain: 10, listBuiltAt: LIST };

describe("liveOrder", () => {
  it("matches by price when the book has no ids", () => {
    expect(liveOrder(mine, null)).toEqual({ price: 100, remain: 10, onBook: null, matched: false, listedPrice: null, gone: false });
  });

  it("takes a newer book's price and units for a re-priced order", () => {
    const live = liveOrder(mine, { orders: [[9, 95, 7]], builtAt: NEWER, reach: null });
    expect(live).toEqual({ price: 95, remain: 7, onBook: { price: 95, remain: 7 }, matched: true, listedPrice: 100, gone: false });
  });

  it("keeps a newer order list's price, taking the order out of the older book where the book has it", () => {
    const live = liveOrder(mine, { orders: [[9, 105, 10]], builtAt: OLDER, reach: null });
    expect(live).toEqual({ price: 100, remain: 10, onBook: { price: 105, remain: 10 }, matched: true, listedPrice: null, gone: false });
  });

  it("calls an order gone only when a newer book that reaches its price lacks it", () => {
    expect(liveOrder(mine, { orders: [], builtAt: NEWER, reach: null }).gone).toBe(true);
    expect(liveOrder(mine, { orders: [], builtAt: OLDER, reach: null }).gone).toBe(false);
    // The book kept sells up to 90 only: an order at 100 may be past what it kept.
    expect(liveOrder(mine, { orders: [], builtAt: NEWER, reach: 90 }).gone).toBe(false);
    expect(liveOrder({ ...mine, isBuy: true }, { orders: [], builtAt: NEWER, reach: 120 }).gone).toBe(false);
  });
});

describe("marketFrom", () => {
  it("keeps the orders behind the kept levels, by id, best first", () => {
    const order = (order_id: number, price: number, volume_remain: number, is_buy_order: boolean, location_id = 60003760) => ({
      order_id,
      type_id: 34,
      location_id,
      is_buy_order,
      price,
      volume_remain,
    });
    const read = marketFrom([order(1, 5, 10, false), order(2, 4, 3, false), order(3, 4, 2, false), order(4, 3, 1, true), order(5, 2, 9, false, 1)], 60003760).get(34)!;
    expect(read.book).toEqual({ buy: [[3, 1]], sell: [[4, 5], [5, 10]] });
    expect(read.orders).toEqual({ buy: [[4, 3, 1]], sell: [[2, 4, 3], [3, 4, 2], [1, 5, 10]] });
  });
});
