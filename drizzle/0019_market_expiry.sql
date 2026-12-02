ALTER TABLE "market_prices" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "market_snapshots" ADD COLUMN "expires_at" timestamp with time zone;