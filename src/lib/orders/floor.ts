/**
 * Floor and ceiling of an open order: the least one unit is sure to fetch by other means. Pure.
 *
 * Two values go into it, each for the units left on the order, walking down the buy book:
 * - **Jita buy**: what the item itself fetches sold into Jita 4-4's buy orders, wherever the order is
 *   (hauling left out).
 * - **Reprocess**: what one unit's materials fetch in the order's own station's buy orders, after
 *   reprocessing yield and tax, the same arithmetic as the Industry calculator (`reprocess.ts`). Units
 *   short of a whole portion count as their share of one (EVE reprocesses whole portions only), as the
 *   calculator's pro-rata figure. Only for meta 0 items: anything above meta 0 is worth more as itself
 *   than as its materials, so its floor is Jita buy alone.
 *
 * The higher of the two is the order's value:
 * - A sell order's **floor**: the item and its materials pay the same sales tax as the order, so it
 *   compares with the order's price as it is. Listed under it, the item brings less than selling it to
 *   Jita's buyers or reprocessing it would.
 * - A buy order's **ceiling**: the same less sales tax, since buying the item pays none. Bought above
 *   it, the item is worth less than it cost.
 *
 * Broker fees are left out on both sides: the order already paid its own.
 */

import type { Reprocessing } from "@/lib/industry/materials";
import { type Book, leftoverShare, reprocessStack, saleValue, type Yields } from "@/lib/industry/reprocess";

/** The skill levels the yields use; a missing one is untrained. */
export type ReprocessSkills = {
  scrapmetal: number;
  reprocessing: number;
  efficiency: number;
  // Ore and ice processing skills by type id.
  ore: Record<number, number>;
};

export const NO_SKILLS: ReprocessSkills = { scrapmetal: 0, reprocessing: 0, efficiency: 0, ore: {} };

/**
 * Yields at a facility with base yield `base` (an NPC station's `reprocessing_efficiency`, 50% in a
 * structure without rigs): items on Scrapmetal Processing, ore and ice on the reprocessing skills and
 * their own. No implant: ESI does not say which one is plugged in.
 */
export function facilityYields(base: number, skills: ReprocessSkills): Yields {
  return {
    scrap: base * (1 + 0.02 * skills.scrapmetal),
    ore: (oreSkill) => base * (1 + 0.03 * skills.reprocessing) * (1 + 0.02 * skills.efficiency) * (1 + 0.02 * (skills.ore[oreSkill] ?? 0)),
  };
}

type Books = ReadonlyMap<number, Book> | Record<number, Book>;

/** Reprocessing the item at the order's station. */
export type ReprocessInput = {
  recipe: Reprocessing;
  // Order books at the order's station, by material type id.
  books: Books;
  yields: Yields;
  reprocessingTax: number;
};

export type FloorInput = {
  side: "buy" | "sell";
  // The order's price and units left.
  price: number;
  units: number;
  salesTax: number;
  // The item's order book in Jita 4-4; undefined when it could not be read.
  jita: Book | undefined;
  // Null when the item does not reprocess, or its materials' books at the station could not be read.
  reprocess: ReprocessInput | null;
  // Named, Tech II, faction and the like: reprocessing is not considered.
  aboveMeta0: boolean;
};

/** One of the values, per unit of the item before sales tax. */
export type FloorPart = {
  price: number;
  // Too few buyers for all of it: `price` counts only what sells.
  partial: boolean;
};

export type Floor = {
  kind: "floor" | "ceiling";
  // ISK per unit of the item (see above): the higher of the parts, less sales tax on a ceiling.
  price: number;
  // The order's price over `price`: under 1 a sell order is below its floor, over 1 a buy order above its ceiling.
  ratio: number;
  // Which part set `price`.
  basis: "jita" | "reprocess";
  jita: FloorPart | null;
  // Null above meta 0, for items that do not reprocess, and when no material has a buyer at the station.
  reprocess: (FloorPart & { rate: number }) | null;
  aboveMeta0: boolean;
};

const bookOf = (books: Books, typeId: number): Book | undefined =>
  books instanceof Map ? books.get(typeId) : (books as Record<number, Book>)[typeId];

/** What the units fetch sold into Jita's buy orders, per unit; null without a buyer. */
function jitaValue(book: Book | undefined, quantity: number): FloorPart | null {
  const sale = saleValue(book, quantity, "buy");
  if (sale.sold <= 0 || sale.value <= 0) return null;
  return { price: sale.value / quantity, partial: sale.sold < quantity - 1e-9 };
}

/** What the units' materials fetch in the station's buy orders, per unit; null when none has a buyer. */
export function reprocessValue(input: ReprocessInput, quantity: number): (FloorPart & { rate: number }) | null {
  const { recipe: reprocess, yields, reprocessingTax } = input;
  const item = { typeId: 0, name: "", quantity, reprocess };
  const stack = reprocessStack(item, yields, reprocessingTax);
  const materials = new Map(stack.materials);
  for (const [typeId, share] of leftoverShare(item, stack.leftover, yields, reprocessingTax)) {
    if (share > 0) materials.set(typeId, (materials.get(typeId) ?? 0) + share);
  }
  let value = 0;
  let partial = false;
  let sold = false;
  for (const [typeId, units] of materials) {
    const sale = saleValue(bookOf(input.books, typeId), units, "buy");
    value += sale.value;
    if (sale.sold > 0) sold = true;
    if (sale.sold < units - 1e-9) partial = true;
  }
  if (!sold || value <= 0) return null;
  const rate = (reprocess.oreSkill === null ? yields.scrap : yields.ore(reprocess.oreSkill)) * (1 - reprocessingTax);
  return { price: value / quantity, partial, rate };
}

/** The order's floor (sell) or ceiling (buy); null when neither Jita's buyers nor reprocessing gives a value. */
export function orderFloor(input: FloorInput): Floor | null {
  const quantity = Math.max(1, input.units);
  const jita = jitaValue(input.jita, quantity);
  const reprocess = input.reprocess && !input.aboveMeta0 ? reprocessValue(input.reprocess, quantity) : null;
  if (!jita && !reprocess) return null;
  const basis = reprocess && (!jita || reprocess.price > jita.price) ? "reprocess" : "jita";
  const perUnit = basis === "reprocess" ? reprocess!.price : jita!.price;
  const kind = input.side === "sell" ? "floor" : "ceiling";
  const price = kind === "floor" ? perUnit : perUnit * Math.max(0, 1 - input.salesTax);
  return { kind, price, ratio: input.price / price, basis, jita, reprocess, aboveMeta0: input.aboveMeta0 };
}
