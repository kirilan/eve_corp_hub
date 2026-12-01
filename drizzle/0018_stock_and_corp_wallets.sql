CREATE TABLE "character_stock" (
	"character_id" bigint NOT NULL,
	"type_id" bigint NOT NULL,
	"quantity" bigint NOT NULL,
	CONSTRAINT "character_stock_character_id_type_id_pk" PRIMARY KEY("character_id","type_id")
);
--> statement-breakpoint
CREATE TABLE "corp_wallet_access" (
	"character_id" bigint PRIMARY KEY NOT NULL,
	"corporation_id" bigint NOT NULL,
	"allowed" boolean NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "corp_wallet_entries" (
	"corporation_id" bigint NOT NULL,
	"division" smallint NOT NULL,
	"journal_id" bigint NOT NULL,
	"date" timestamp with time zone NOT NULL,
	"ref_type" text NOT NULL,
	"amount" numeric(20, 2) NOT NULL,
	"tax" numeric(20, 2) DEFAULT 0 NOT NULL,
	"solar_system_id" bigint,
	"transaction_id" bigint,
	CONSTRAINT "corp_wallet_entries_corporation_id_division_journal_id_pk" PRIMARY KEY("corporation_id","division","journal_id")
);
--> statement-breakpoint
CREATE TABLE "corp_wallet_syncs" (
	"corporation_id" bigint PRIMARY KEY NOT NULL,
	"history_from" timestamp with time zone,
	"synced_at" timestamp with time zone,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" uuid,
	"lease_expires_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "corp_wallet_transactions" (
	"corporation_id" bigint NOT NULL,
	"division" smallint NOT NULL,
	"transaction_id" bigint NOT NULL,
	"date" timestamp with time zone NOT NULL,
	"type_id" bigint NOT NULL,
	"quantity" integer NOT NULL,
	"unit_price" numeric(20, 2) NOT NULL,
	"is_buy" boolean NOT NULL,
	"location_id" bigint NOT NULL,
	"client_id" bigint NOT NULL,
	"journal_ref_id" bigint NOT NULL,
	CONSTRAINT "corp_wallet_transactions_corporation_id_division_transaction_id_pk" PRIMARY KEY("corporation_id","division","transaction_id")
);
--> statement-breakpoint
ALTER TABLE "wallet_syncs" ADD COLUMN "stock_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "character_stock" ADD CONSTRAINT "character_stock_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "corp_wallet_access" ADD CONSTRAINT "corp_wallet_access_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "corp_wallet_access_corporation_idx" ON "corp_wallet_access" USING btree ("corporation_id");--> statement-breakpoint
CREATE INDEX "corp_wallet_entries_corporation_date_idx" ON "corp_wallet_entries" USING btree ("corporation_id","date");--> statement-breakpoint
CREATE INDEX "corp_wallet_transactions_corporation_date_idx" ON "corp_wallet_transactions" USING btree ("corporation_id","date");