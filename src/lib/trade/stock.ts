import type { Lot } from "./fifo";

/**
 * Unsold stock checked against what the characters still own. Pure.
 *
 * Trades and industry jobs are all Drydock sees, so stock that was fitted, burned as ammunition,
 * reprocessed, sold or handed over by contract, moved to a corp hangar or lost would wait as
 * unsold forever. A character that allows asset reading has its units of each item type counted
 * at every sync (hangars, containers, cargo and open sell orders; not modules fitted to a ship),
 * and its unsold lots of that type are capped at the count: what is missing is used or gone, taken
 * from the oldest lots first, as sales are.
 */

export type EsiAsset = {
  item_id: number;
  type_id: number;
  quantity: number;
  location_flag: string;
  is_blueprint_copy?: boolean;
};

export type EsiOrder = { type_id: number; volume_remain: number; is_buy_order?: boolean };

// In use rather than held: fitted modules (with the charges loaded in them), fighters in tubes,
// plugged-in implants, active boosters, injected skills.
const IN_USE = /^(HiSlot|MedSlot|LoSlot|RigSlot|SubSystemSlot|ServiceSlot|FighterTube)\d+$|^(Implant|Booster|Skill|SkillInTraining|HiddenModifiers)$/;

/** Units of each item type a character holds or has up for sale. */
export function stockCounts(assets: EsiAsset[], orders: EsiOrder[]): Map<number, number> {
  const counts = new Map<number, number>();
  const add = (typeId: number, quantity: number) => counts.set(typeId, (counts.get(typeId) ?? 0) + quantity);
  for (const asset of assets) {
    // A blueprint copy is never what the market sold: bought blueprints are originals.
    if (IN_USE.test(asset.location_flag) || asset.is_blueprint_copy) continue;
    add(asset.type_id, Math.max(1, asset.quantity));
  }
  // Items on a sell order leave the hangar until the order fills or is cancelled.
  for (const order of orders) if (!order.is_buy_order && order.volume_remain > 0) add(order.type_id, order.volume_remain);
  return counts;
}

/** One character's count: when it was taken, and its units per item type. */
export type StockCount = { at: Date; counts: Map<number, number> };

// ESI caches assets for up to an hour: a count may be that much older than its read, so lots from
// then on may be missing from it without having gone anywhere.
export const STOCK_GRACE_MS = 60 * 60 * 1000;

/**
 * Caps the unsold lots of characters with a count at what they own, oldest lots first. Owned units
 * are pooled across those characters, as sales are, so stock moved between them stays. Lots of
 * characters with no count, and lots newer than their character's count, are left alone. Returns
 * the lots left and the part of each lot taken off, both in the order the lots came in.
 */
export function reconcileStock(lots: Lot[], stock: Map<number, StockCount>, graceMs = STOCK_GRACE_MS): { lots: Lot[]; gone: Lot[] } {
  const counted = (lot: Lot) => {
    const count = stock.get(lot.characterId);
    return count !== undefined && lot.date.getTime() <= count.at.getTime() - graceMs;
  };
  const owned = new Map<number, number>();
  for (const count of stock.values()) for (const [typeId, quantity] of count.counts) owned.set(typeId, (owned.get(typeId) ?? 0) + quantity);

  // Held per type in counted lots, so the excess is known before walking them oldest first.
  const held = new Map<number, number>();
  for (const lot of lots) if (lot.quantity > 0 && counted(lot)) held.set(lot.typeId, (held.get(lot.typeId) ?? 0) + lot.quantity);
  const excess = new Map<number, number>();
  for (const [typeId, units] of held) {
    const over = units - (owned.get(typeId) ?? 0);
    if (over > 0) excess.set(typeId, over);
  }

  const ordered = lots.map((lot, i) => ({ lot, i })).sort((a, b) => a.lot.date.getTime() - b.lot.date.getTime() || a.i - b.i);
  const left = new Map<number, Lot>();
  const taken = new Map<number, Lot>();
  for (const { lot, i } of ordered) {
    const over = excess.get(lot.typeId) ?? 0;
    if (over <= 0 || lot.quantity <= 0 || !counted(lot)) {
      left.set(i, lot);
      continue;
    }
    const units = Math.min(over, lot.quantity);
    excess.set(lot.typeId, over - units);
    taken.set(i, { ...lot, quantity: units });
    if (units < lot.quantity) left.set(i, { ...lot, quantity: lot.quantity - units });
  }
  // Back in the order they came in, so nothing downstream sees a different order than without a count.
  const inOrder = (parts: Map<number, Lot>) => lots.flatMap((_, i) => parts.get(i) ?? []);
  return { lots: inOrder(left), gone: inOrder(taken) };
}
