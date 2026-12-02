import { sql } from "drizzle-orm";
import type { CompKill } from "@/lib/pvp/comps/fights";
import type { CompResults } from "@/lib/pvp/comps/score";
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  bigserial,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// EVE ids (characters, corporations, types) exceed int32, so every one is a bigint read back as a number.
const eveId = (name: string) => bigint(name, { mode: "number" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

/**
 * A profile: one person, any number of EVE accounts. EVE SSO authenticates characters, not
 * accounts, so a profile is the set of characters its owner has signed in with. Exactly one of
 * them is the main, and the main's corporation decides what the profile may see.
 */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Nullable only because the user row exists a moment before its first character; set in the
  // same transaction. Not a foreign key: characters already reference users, and a cycle would
  // need deferred constraints for no gain - the application keeps it pointing at an own character.
  mainCharacterId: eveId("main_character_id"),
  // Trusted profiles: manage their corporation's doctrines, moderate shared fits, grant this flag.
  isSuperUser: boolean("is_super_user").notNull().default(false),
  createdAt: createdAt(),
});

export const characters = pgTable(
  "characters",
  {
    id: eveId("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // CCP changes the owner hash when a character moves to another account; a mismatch on a
    // later login or token refresh means someone else owns it now and it must leave this profile.
    ownerHash: text("owner_hash").notNull(),
    corporationId: eveId("corporation_id"),
    allianceId: eveId("alliance_id"),
    affiliationCheckedAt: timestamp("affiliation_checked_at", { withTimezone: true }),
    // Scopes the stored refresh token was minted with; empty when the character never granted any.
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    refreshTokenEnc: text("refresh_token_enc"),
    accessTokenEnc: text("access_token_enc"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    // Set when SSO rejects the refresh token (revoked in-game, or app access removed).
    tokenError: text("token_error"),
    // Opt-in: this character's open orders are kept (see `sharedOrders`) so corp members who also
    // share can tell when they compete with each other. Needs order tracking too.
    shareOrdersWithCorp: boolean("share_orders_with_corp").notNull().default(false),
    createdAt: createdAt(),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  },
  (t) => [index("characters_user_idx").on(t.userId)],
);

export const sessions = pgTable(
  "sessions",
  {
    // SHA-256 of the cookie value: a leaked table cannot be replayed as cookies.
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const visibility = pgEnum("fitting_visibility", ["private", "corporation", "link", "public"]);

export type FittingItem = { type_id: number; flag: string; quantity: number };

export const fittings = pgTable(
  "fittings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    shipTypeId: eveId("ship_type_id").notNull(),
    // Same shape ESI's POST /characters/{id}/fittings takes, so sending to the game is a passthrough.
    items: jsonb("items").$type<FittingItem[]>().notNull(),
    visibility: visibility("visibility").notNull().default("private"),
    // The corporation a "corporation" fit is shared with: the owner's main corp when it was shared.
    // Pinned rather than read live, so a member switching main never silently re-targets old fits.
    corporationId: eveId("corporation_id"),
    // Unguessable token for "link" fits; kept when visibility changes so a re-shared link still works.
    shareToken: text("share_token"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("fittings_owner_idx").on(t.ownerId),
    index("fittings_corporation_idx").on(t.corporationId),
    index("fittings_ship_idx").on(t.shipTypeId),
    uniqueIndex("fittings_share_token_idx").on(t.shareToken),
    check(
      "fittings_corporation_has_corp",
      sql`${t.visibility} <> 'corporation' OR ${t.corporationId} IS NOT NULL`,
    ),
    check("fittings_link_has_token", sql`${t.visibility} <> 'link' OR ${t.shareToken} IS NOT NULL`),
  ],
);

/**
 * Corp Director roles: a profile may manage one corporation with super user powers limited to it.
 * The role takes effect only while the profile's main character is in that corporation, so leaving
 * the corp (or switching main elsewhere) suspends it without anyone having to revoke it.
 */
export const corporationDirectors = pgTable(
  "corporation_directors",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    corporationId: eveId("corporation_id").notNull(),
    grantedBy: uuid("granted_by").references(() => users.id, { onDelete: "set null" }),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.corporationId] }), index("corporation_directors_corporation_idx").on(t.corporationId)],
);

/**
 * Every saved state of a fit's contents, numbered from 1. Visibility changes are not versions
 * (they are in the audit log); name, description, hull and items are.
 */
export const fittingVersions = pgTable(
  "fitting_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fittingId: uuid("fitting_id")
      .notNull()
      .references(() => fittings.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    shipTypeId: eveId("ship_type_id").notNull(),
    items: jsonb("items").$type<FittingItem[]>().notNull(),
    // How the version came to be: "created", "edited", "imported", "copied", "restored".
    source: text("source").notNull(),
    editorId: uuid("editor_id").references(() => users.id, { onDelete: "set null" }),
    // The editor's main at the time: survives main switches, unlinks and deleted profiles.
    editorName: text("editor_name"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("fitting_versions_fitting_version_idx").on(t.fittingId, t.version)],
);

/**
 * Who changed what, for everything shared: corporation/link/public fits, doctrines, super user
 * grants. Purely private fits are left out on purpose. `corporationId` scopes who may read an
 * entry (that corporation's super users); null means site-wide (every super user).
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    actorName: text("actor_name"),
    action: text("action").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    // Human-readable label of the subject at the time (fit or doctrine name, profile's main name).
    subjectName: text("subject_name").notNull(),
    corporationId: eveId("corporation_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index("audit_log_corporation_at_idx").on(t.corporationId, t.at),
    index("audit_log_subject_idx").on(t.subjectType, t.subjectId),
  ],
);

/** A named set of fits a corporation flies together, maintained by that corporation's super users. */
export const doctrines = pgTable(
  "doctrines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    corporationId: eveId("corporation_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("doctrines_corporation_idx").on(t.corporationId)],
);

export const doctrineFittings = pgTable(
  "doctrine_fittings",
  {
    doctrineId: uuid("doctrine_id")
      .notNull()
      .references(() => doctrines.id, { onDelete: "cascade" }),
    fittingId: uuid("fitting_id")
      .notNull()
      .references(() => fittings.id, { onDelete: "cascade" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.doctrineId, t.fittingId] }), index("doctrine_fittings_fitting_idx").on(t.fittingId)],
);

/** Type names and slot kinds, fetched from ESI on first use and kept: they change only with game patches. */
export const eveTypes = pgTable("eve_types", {
  id: eveId("id").primaryKey(),
  name: text("name").notNull(),
  groupId: integer("group_id").notNull(),
  categoryId: integer("category_id"),
  // hi / med / lo / rig / subsystem / service, from the type's dogma effects; null for anything not fitted to a slot.
  slot: text("slot"),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("eve_types_lower_name_idx").on(sql`lower(${t.name})`)]);

// ISK amounts: two decimals, and a wallet can hold more than a double stores exactly.
const isk = (name: string) => numeric(name, { precision: 20, scale: 2, mode: "number" });

/**
 * Wallet journal lines from characters that allow wallet tracking, for the income tracker: the
 * lines that bring ISK in (bounties, ESS, missions, market and contract sales, rewards) and the
 * taxes and fees charged on them; see `src/lib/income/sources.ts`. Nothing else in the wallet is
 * kept. ESI returns 30 days of journal, so this table is what makes longer history possible.
 * Deleted with the character (unlink, transfer).
 */
export const walletEntries = pgTable(
  "wallet_entries",
  {
    characterId: eveId("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    // ESI's journal reference id: re-syncing the same 30 days inserts nothing twice.
    journalId: eveId("journal_id").notNull(),
    date: timestamp("date", { withTimezone: true }).notNull(),
    // ESI's ref type, e.g. "bounty_prizes", "market_transaction" or "brokers_fee".
    refType: text("ref_type").notNull(),
    // Signed, as in the journal: income is positive and what reached the wallet (after corporation
    // tax), taxes and fees are negative.
    amount: isk("amount").notNull(),
    // Corporation tax withheld from a payout; 0 where none applies.
    tax: isk("tax").notNull().default(0),
    // Set when the journal names a solar system, as it does for bounties.
    solarSystemId: eveId("solar_system_id"),
    // The market transaction a sales tax line was charged on, so trade profit can take it off that sale.
    transactionId: eveId("transaction_id"),
  },
  (t) => [
    primaryKey({ columns: [t.characterId, t.journalId] }),
    index("wallet_entries_character_date_idx").on(t.characterId, t.date),
  ],
);

/**
 * Market transactions of characters that allow wallet tracking, buys and sells, for trade
 * performance: what each item was bought for, so a sale's profit is known. Read with the same
 * wallet consent as the journal; ESI keeps 30 days, so this table is what makes longer history
 * possible. Deleted with the character, and with its income history.
 */
export const walletTransactions = pgTable(
  "wallet_transactions",
  {
    characterId: eveId("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    transactionId: eveId("transaction_id").notNull(),
    date: timestamp("date", { withTimezone: true }).notNull(),
    typeId: eveId("type_id").notNull(),
    quantity: integer("quantity").notNull(),
    unitPrice: isk("unit_price").notNull(),
    isBuy: boolean("is_buy").notNull(),
    locationId: eveId("location_id").notNull(),
    // The other party: a trade between two of the profile's own characters is not a trade.
    clientId: eveId("client_id").notNull(),
    journalRefId: eveId("journal_ref_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.characterId, t.transactionId] }),
    index("wallet_transactions_character_date_idx").on(t.characterId, t.date),
  ],
);

/**
 * Industry jobs of characters that allow industry tracking, for trade performance: what a job made
 * and from which blueprint, so a built item is costed from the materials its recipe consumed. ESI
 * lists a character's jobs of the last 90 days; this keeps them longer. Deleted with the character.
 */
export const industryJobs = pgTable(
  "industry_jobs",
  {
    characterId: eveId("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    jobId: eveId("job_id").notNull(),
    // ESI's activity: 1 manufacturing, 3/4 research, 5 copying, 8 invention, 9/11 reactions.
    activityId: integer("activity_id").notNull(),
    blueprintId: eveId("blueprint_id").notNull(),
    blueprintTypeId: eveId("blueprint_type_id").notNull(),
    productTypeId: eveId("product_type_id"),
    runs: integer("runs").notNull(),
    licensedRuns: integer("licensed_runs"),
    // Invention only, once the job is delivered.
    successfulRuns: integer("successful_runs"),
    // Installation fee and facility tax.
    cost: isk("cost"),
    // active, paused, ready, delivered, cancelled or reverted.
    status: text("status").notNull(),
    facilityId: eveId("facility_id").notNull(),
    startDate: timestamp("start_date", { withTimezone: true }).notNull(),
    endDate: timestamp("end_date", { withTimezone: true }).notNull(),
    completedDate: timestamp("completed_date", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.characterId, t.jobId] })],
);

/**
 * Blueprints a character has been seen holding, kept after they are used up: a job's materials
 * follow its blueprint's material efficiency, and an invented copy's ME and TE tell which decryptor
 * made it. Deleted with the character.
 */
export const characterBlueprints = pgTable(
  "character_blueprints",
  {
    characterId: eveId("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    itemId: eveId("item_id").notNull(),
    typeId: eveId("type_id").notNull(),
    materialEfficiency: integer("material_efficiency").notNull(),
    timeEfficiency: integer("time_efficiency").notNull(),
    // -1 for an original; a copy's runs left.
    runs: integer("runs").notNull(),
    // -1 original, -2 copy, or a stack size of originals.
    quantity: integer("quantity").notNull(),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull().defaultNow(),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.characterId, t.itemId] })],
);

/**
 * Item types a profile keeps out of trade performance: things bought to use (a ship, its fit,
 * ammunition), not to sell, which would otherwise wait forever as unsold stock.
 */
export const tradeExclusions = pgTable(
  "trade_exclusions",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    typeId: eveId("type_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.typeId] })],
);

/**
 * What a character that allows asset reading owns of each item type the profile bought or built:
 * hangars, containers and cargo, plus units on its open sell orders; not modules fitted to a ship.
 * Replaced on every read. Unsold stock is capped at it, so what was used, fitted, reprocessed,
 * contracted or lost stops waiting to be sold. Deleted with the character and when access is revoked.
 */
export const characterStock = pgTable(
  "character_stock",
  {
    characterId: eveId("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    typeId: eveId("type_id").notNull(),
    quantity: bigint("quantity", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.characterId, t.typeId] })],
);

/**
 * Whether a character that allows corp wallet reading holds a role that reads its corporation's
 * wallets, as of the last sync. The corporation's wallet is shown only through such a character,
 * and only while it is still in that corporation. Deleted with the character and on revoke.
 */
export const corpWalletAccess = pgTable(
  "corp_wallet_access",
  {
    characterId: eveId("character_id")
      .primaryKey()
      .references(() => characters.id, { onDelete: "cascade" }),
    corporationId: eveId("corporation_id").notNull(),
    // Accountant, Junior Accountant or Director.
    allowed: boolean("allowed").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("corp_wallet_access_corporation_idx").on(t.corporationId)],
);

/**
 * Income and charge lines of corporation wallet divisions, as `walletEntries` keeps them for a
 * character. Belongs to the corporation, not to a profile: kept while some character can read it
 * (see `corpWalletAccess`) and deleted when none can.
 */
export const corpWalletEntries = pgTable(
  "corp_wallet_entries",
  {
    corporationId: eveId("corporation_id").notNull(),
    division: smallint("division").notNull(),
    journalId: eveId("journal_id").notNull(),
    date: timestamp("date", { withTimezone: true }).notNull(),
    refType: text("ref_type").notNull(),
    amount: isk("amount").notNull(),
    tax: isk("tax").notNull().default(0),
    solarSystemId: eveId("solar_system_id"),
    transactionId: eveId("transaction_id"),
  },
  (t) => [
    primaryKey({ columns: [t.corporationId, t.division, t.journalId] }),
    index("corp_wallet_entries_corporation_date_idx").on(t.corporationId, t.date),
  ],
);

/** Market transactions of corporation wallet divisions, as `walletTransactions` keeps them for a character. */
export const corpWalletTransactions = pgTable(
  "corp_wallet_transactions",
  {
    corporationId: eveId("corporation_id").notNull(),
    division: smallint("division").notNull(),
    transactionId: eveId("transaction_id").notNull(),
    date: timestamp("date", { withTimezone: true }).notNull(),
    typeId: eveId("type_id").notNull(),
    quantity: integer("quantity").notNull(),
    unitPrice: isk("unit_price").notNull(),
    isBuy: boolean("is_buy").notNull(),
    locationId: eveId("location_id").notNull(),
    clientId: eveId("client_id").notNull(),
    journalRefId: eveId("journal_ref_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.corporationId, t.division, t.transactionId] }),
    index("corp_wallet_transactions_corporation_date_idx").on(t.corporationId, t.date),
  ],
);

/** Corporation wallet sync state, one row per corporation, claimed like `walletSyncs`. */
export const corpWalletSyncs = pgTable("corp_wallet_syncs", {
  corporationId: eveId("corporation_id").primaryKey(),
  historyFrom: timestamp("history_from", { withTimezone: true }),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
  leaseId: uuid("lease_id"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  error: text("error"),
});

/** Wallet journal sync state per character, from its first sync attempt on. */
export const walletSyncs = pgTable("wallet_syncs", {
  characterId: eveId("character_id")
    .primaryKey()
    .references(() => characters.id, { onDelete: "cascade" }),
  // The journal reaches 30 days back from the first successful sync: complete history starts there.
  historyFrom: timestamp("history_from", { withTimezone: true }),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
  // A unique claim fences off expired workers and results from an earlier character ownership.
  leaseId: uuid("lease_id"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  // Last failure, cleared by the next success; stored data stays visible meanwhile.
  error: text("error"),
  // When `characterStock` was last read; null until the first read.
  stockAt: timestamp("stock_at", { withTimezone: true }),
});

/**
 * One row per scheduled job run, for the super users' health panel. Written when the run starts and
 * again when it ends: a row that never ends means the function was killed (timeout, crash).
 */
export const cronRuns = pgTable(
  "cron_runs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    // The cron path in vercel.json, e.g. "/api/cron/income".
    job: text("job").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Null until the run ends.
    ok: boolean("ok"),
    // What the job reported, e.g. { synced, remaining }.
    result: jsonb("result").$type<Record<string, unknown>>(),
    error: text("error"),
  },
  (t) => [index("cron_runs_job_started_idx").on(t.job, t.startedAt)],
);

/** One price on one side of an order book and the units on offer at it: `[price, units]`. */
export type PriceLevel = [number, number];

/** One order on a book, as EVE lists it: `[orderId, price, units remaining]`. */
export type BookOrder = [number, number, number];

/** The orders behind a book's kept levels, each side best first, so an order can be found by its id. */
export type BookOrders = { buy: BookOrder[]; sell: BookOrder[] };

/**
 * The best levels of each type's order book at a trade hub, for the reprocessing calculator: buy
 * levels from the highest price down, sell levels from the lowest up. A public hub's types are read one
 * at a time and refreshed when stale, so a row with no levels means no orders. A player structure's
 * market is read whole (see `marketSnapshots`) and replaces its rows, so there a missing row means no
 * orders. Market data is public game data, shared by every profile.
 */
export const marketPrices = pgTable(
  "market_prices",
  {
    locationId: eveId("location_id").notNull(),
    typeId: eveId("type_id").notNull(),
    buy: jsonb("buy").$type<PriceLevel[]>().notNull(),
    sell: jsonb("sell").$type<PriceLevel[]>().notNull(),
    // The orders behind those levels, by id: a profile's own order is then known wherever its owner
    // has moved its price since EVE last built their order list. Null for books cached before.
    orders: jsonb("orders").$type<BookOrders>(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
    // When EVE builds this book again (ESI's `Expires`); null when it did not say. A structure's rows
    // leave it null: its snapshot row holds the one expiry of the whole read.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.locationId, t.typeId] })],
);

/**
 * Whole-market reads of player structures, one row per structure. Reading a structure's market needs
 * a token from a character that can dock there and allows market reading.
 */
export const marketSnapshots = pgTable("market_snapshots", {
  locationId: eveId("location_id").primaryKey(),
  // Last successful read; null until the first one.
  fetchedAt: timestamp("fetched_at", { withTimezone: true }),
  // When EVE builds the market read at `fetchedAt` again (ESI's `Expires`); null when it did not say.
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  // Last read started, successful or not. Doubles as a short lease so concurrent requests read the market once.
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
  // Whose token made the last successful read; tried first next time.
  readerCharacterId: eveId("reader_character_id").references(() => characters.id, { onDelete: "set null" }),
  orders: integer("orders"),
  // Last failure, cleared by the next success; the previous read's prices stay in use meanwhile.
  error: text("error"),
});

/** The part of an open order that corp matching needs: where, what, which side, at what price. */
export type SharedOrder = { locationId: number; typeId: number; isBuy: boolean; price: number; remain: number };

/**
 * Open orders of characters that share them with their corporation, one row per character, replaced
 * on every read. Only kept while the character shares; turning sharing off or revoking access deletes it.
 */
export const sharedOrders = pgTable("shared_orders", {
  characterId: eveId("character_id")
    .primaryKey()
    .references(() => characters.id, { onDelete: "cascade" }),
  orders: jsonb("orders").$type<SharedOrder[]>().notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * How fast each type trades in a region, from ESI's daily market history, for the calculator's time to
 * sell. ESI keeps history per region, not per station, and refreshes it once a day (11:05 UTC); this
 * keeps only the figures the estimate uses. Public game data, shared by every profile.
 */
export const marketHistory = pgTable(
  "market_history",
  {
    regionId: eveId("region_id").notNull(),
    typeId: eveId("type_id").notNull(),
    // Units traded per day over the last 30 days, days without trades counting as none.
    volume: real("volume").notNull(),
    // Volume-weighted average price over the last 7 days (30 if it did not trade in 7); null with no trades.
    average: real("average"),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.regionId, t.typeId] })],
);

/**
 * One weekly crawl of zKillboard's top PvP pilots (its 7-day killers ranking) and the fits they lost,
 * from `src/lib/pvp/crawl.ts`. Every week is kept; a crawl re-run on the same UTC day replaces that
 * day's. Public game data, shown to everyone.
 */
export const pvpCrawls = pgTable(
  "pvp_crawls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    crawledAt: timestamp("crawled_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("pvp_crawls_crawled_at_idx").on(t.crawledAt)],
);

/** The pilots of one crawl, as ranked that week. */
export const pvpPilots = pgTable(
  "pvp_pilots",
  {
    crawlId: bigint("crawl_id", { mode: "number" })
      .notNull()
      .references(() => pvpCrawls.id, { onDelete: "cascade" }),
    characterId: eveId("character_id").notNull(),
    rank: integer("rank").notNull(),
    name: text("name").notNull(),
    // From the pilot's latest loss; null when they lost nothing that week.
    corporationId: eveId("corporation_id"),
    allianceId: eveId("alliance_id"),
    // Every loss in the 7 days, fitted or not (pods, shuttles, empty hulls count here but give no fit).
    losses: integer("losses").notNull(),
  },
  (t) => [primaryKey({ columns: [t.crawlId, t.characterId] })],
);

/**
 * The fits those pilots lost in the crawl's 7 days: one row per distinct loadout per pilot, kept as
 * the most recent loss with it. Items are in the shape `fittings.items` uses, so they copy and send as-is.
 */
export const pvpFits = pgTable(
  "pvp_fits",
  {
    crawlId: bigint("crawl_id", { mode: "number" })
      .notNull()
      .references(() => pvpCrawls.id, { onDelete: "cascade" }),
    killmailId: eveId("killmail_id").notNull(),
    characterId: eveId("character_id").notNull(),
    shipTypeId: eveId("ship_type_id").notNull(),
    // "<ship> (<pilot>)", within EVE's 50 characters.
    name: text("name").notNull(),
    items: jsonb("items").$type<FittingItem[]>().notNull(),
    // How many of the week's losses had this loadout.
    losses: integer("losses").notNull(),
    lostAt: timestamp("lost_at", { withTimezone: true }).notNull(),
    solarSystemId: eveId("solar_system_id").notNull(),
    // zKillboard's estimate of the whole loss (hull, fit and cargo), in ISK.
    value: real("value"),
  },
  (t) => [
    primaryKey({ columns: [t.crawlId, t.killmailId] }),
    index("pvp_fits_killmail_idx").on(t.killmailId),
    foreignKey({ columns: [t.crawlId, t.characterId], foreignColumns: [pvpPilots.crawlId, pvpPilots.characterId] }).onDelete("cascade"),
  ],
);

/**
 * What each of a crawl's pilots killed that week, per hull flown: zKillboard's "Top Ships" for the
 * pilot (killmails they were on, not only final blows), so it covers hulls they never lost too.
 */
export const pvpShipKills = pgTable(
  "pvp_ship_kills",
  {
    crawlId: bigint("crawl_id", { mode: "number" }).notNull(),
    characterId: eveId("character_id").notNull(),
    shipTypeId: eveId("ship_type_id").notNull(),
    kills: integer("kills").notNull(),
    // zKillboard's value of what those kills destroyed, in ISK.
    iskDestroyed: doublePrecision("isk_destroyed").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.crawlId, t.characterId, t.shipTypeId] }),
    foreignKey({ columns: [t.crawlId, t.characterId], foreignColumns: [pvpPilots.crawlId, pvpPilots.characterId] }).onDelete("cascade"),
  ],
);

/**
 * The UTC days of zKillboard's bulk dumps (R2Z2) the fleet comps pipeline has read, one row per day,
 * from `src/lib/pvp/comps/sync.ts`. A day is read again when zKillboard reports a different killmail
 * count for it (late killmails) or when the pipeline's `version` changes. Public game data.
 */
export const pvpCompDays = pgTable("pvp_comp_days", {
  day: date("day", { mode: "string" }).primaryKey(),
  // Killmails in the day's file as read.
  killmails: integer("killmails").notNull(),
  // The day's count in zKillboard's totals.json when it was read (null if it had none). A day is read
  // again when that count changes: it can differ from the file's for good, by a few, so the file's own
  // count cannot be the test.
  reported: integer("reported"),
  // Of those, the ones that can say anything about small-gang PvP (see `comps/filter.ts`).
  kept: integer("kept").notNull(),
  // The pipeline version that read it; a day read by an older one is read again.
  version: integer("version").notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  // Download, parse and processing together.
  durationMs: integer("duration_ms").notNull(),
  // Kills of fights still going at midnight, which the next day's run finishes. Cleared once the day
  // is too old to be read again.
  carry: jsonb("carry").$type<CompKill[]>(),
});

/**
 * One side of one fight, of 3 to 12 pilots, from the fleet comps pipeline (`comps/fights.ts`). Kept
 * 40 days, and never deleted before the month of its fight is saved in `pvpCompMonths`.
 */
export const pvpCompSides = pgTable(
  "pvp_comp_sides",
  {
    // The fight's first killmail.
    fightId: eveId("fight_id").notNull(),
    side: smallint("side").notNull(),
    // The UTC day of the fight's first kill.
    day: date("day", { mode: "string" }).notNull(),
    // The day whose run stored it: a fight going past midnight is stored by the next day's run, and a
    // day read again replaces what its run stored.
    processedDay: date("processed_day", { mode: "string" }).notNull(),
    systemId: eveId("system_id").notNull(),
    pilots: smallint("pilots").notNull(),
    // Pilots of every other side in the fight together.
    enemies: smallint("enemies").notNull(),
    iskKilled: doublePrecision("isk_killed").notNull(),
    iskLost: doublePrecision("isk_lost").notNull(),
    // One hull per pilot whose hull is known: the one they lost, else the one they flew most.
    hulls: integer("hulls").array().notNull(),
  },
  (t) => [primaryKey({ columns: [t.fightId, t.side] }), index("pvp_comp_sides_day_idx").on(t.day), index("pvp_comp_sides_processed_idx").on(t.processedDay)],
);

/**
 * Fits the comps may suggest (under 1B, no officer, deadspace or abyssal module) lost by fair, winning
 * sides of 3 to 7 pilots. Items are in the shape `fittings.items` uses. Kept like `pvpCompSides`.
 */
export const pvpCompFits = pgTable(
  "pvp_comp_fits",
  {
    killmailId: eveId("killmail_id").primaryKey(),
    fightId: eveId("fight_id").notNull(),
    side: smallint("side").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    processedDay: date("processed_day", { mode: "string" }).notNull(),
    characterId: eveId("character_id").notNull(),
    shipTypeId: eveId("ship_type_id").notNull(),
    items: jsonb("items").$type<FittingItem[]>().notNull(),
    // What makes two losses the same fit (`loadoutKey`).
    loadout: text("loadout").notNull(),
    // Hull and fit at ESI average prices, in ISK.
    value: doublePrecision("value").notNull(),
  },
  (t) => [index("pvp_comp_fits_day_idx").on(t.day), index("pvp_comp_fits_processed_idx").on(t.processedDay)],
);

/**
 * Losses per hull per UTC day of the kills the comps pipeline keeps, for the price caps: a hull is
 * affordable at a cap when at least half its losses in the period cost the cap or less. Kept like
 * `pvpCompSides`.
 */
export const pvpCompHullLosses = pgTable(
  "pvp_comp_hull_losses",
  {
    day: date("day", { mode: "string" }).notNull(),
    shipTypeId: eveId("ship_type_id").notNull(),
    losses: integer("losses").notNull(),
    // Of those, the ones that cost 1B or less, hull and fit; then 500M or less, and 200M or less.
    affordable: integer("affordable").notNull(),
    under500m: integer("under_500m").notNull().default(0),
    under200m: integer("under_200m").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.shipTypeId] })],
);

/** The comps of each calendar month at each price cap, saved for good once the month is complete. */
export const pvpCompMonths = pgTable(
  "pvp_comp_months",
  {
    // The month's first day.
    month: date("month", { mode: "string" }).notNull(),
    // The price cap per ship in millions of ISK (`PRICE_CAPS`).
    cap: smallint("cap").notNull().default(1000),
    results: jsonb("results").$type<CompResults>().notNull(),
    savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.month, t.cap] })],
);

export type User = typeof users.$inferSelect;
export type Character = typeof characters.$inferSelect;
export type Fitting = typeof fittings.$inferSelect;
export type FittingVersion = typeof fittingVersions.$inferSelect;
export type AuditEntry = typeof auditLog.$inferSelect;
export type Doctrine = typeof doctrines.$inferSelect;
export type WalletEntry = typeof walletEntries.$inferSelect;
export type WalletTransaction = typeof walletTransactions.$inferSelect;
export type CronRun = typeof cronRuns.$inferSelect;
