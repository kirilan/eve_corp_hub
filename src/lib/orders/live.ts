import type { BookOrder } from "@/db/schema";

/**
 * Where a profile's own order stands on its station's book, found by order id. EVE rebuilds a
 * character's order list every 20 minutes but the market books every 5, and a re-priced order keeps its
 * id, so the book is often the newer word on an order's price and units.
 */
export type LiveOrder = {
  // The price and units to check the order at: the book's when the book is the newer snapshot, else the order list's.
  price: number;
  remain: number;
  // On the book under its id: what to take out of the book's levels so the order is not its own competitor.
  // Null when it is not on the book, or the book has no ids (then the order is matched by price).
  onBook: { price: number; remain: number } | null;
  // Whether the book had ids to look in at all.
  matched: boolean;
  // The order list's price, when the newer book shows the order at another one.
  listedPrice: number | null;
  // The newer book no longer has it: sold out or cancelled since the order list was built.
  gone: boolean;
};

/**
 * `book.reach` is the worst price the book kept on this side when it may have been cut short (it keeps
 * the best levels only), null when it holds the whole side: an order priced past it may be there unseen.
 */
export function liveOrder(
  order: { orderId: number; isBuy: boolean; price: number; remain: number; listBuiltAt: Date | null },
  book: { orders: BookOrder[]; builtAt: Date; reach: number | null } | null,
): LiveOrder {
  const listed = { price: order.price, remain: order.remain };
  if (!book) return { ...listed, onBook: null, matched: false, listedPrice: null, gone: false };
  const found = book.orders.find(([id]) => id === order.orderId);
  // Unknown list age counts as older: the book's read is recent by construction.
  const bookNewer = order.listBuiltAt === null || book.builtAt.getTime() > order.listBuiltAt.getTime();
  if (!found) {
    const pastReach = book.reach !== null && (order.isBuy ? order.price < book.reach : order.price > book.reach);
    return { ...listed, onBook: null, matched: true, listedPrice: null, gone: bookNewer && !pastReach };
  }
  const [, price, remain] = found;
  const onBook = { price, remain };
  if (!bookNewer) return { ...listed, onBook, matched: true, listedPrice: null, gone: false };
  return { price, remain, onBook, matched: true, listedPrice: price !== order.price ? order.price : null, gone: false };
}
