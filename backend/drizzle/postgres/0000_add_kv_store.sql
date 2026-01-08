CREATE TABLE "kv_store" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp,
	"metadata" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mars_user_positions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_address" text NOT NULL,
	"vault_address" text NOT NULL,
	"total_shares" numeric(30, 18) NOT NULL,
	"total_deposited" numeric(30, 18) NOT NULL,
	"total_withdrawn" numeric(30, 18) NOT NULL,
	"realized_pnl" numeric(30, 18) NOT NULL,
	"protocol" text NOT NULL,
	"strategy_address" text,
	"strategy_name" text,
	"base_token" text NOT NULL,
	"base_token_mint" text NOT NULL,
	"reward_tokens" text,
	"current_value" numeric(30, 18),
	"unrealized_pnl" numeric(30, 18),
	"interest_earned" numeric(30, 18),
	"daily_interest_usd" numeric(30, 18),
	"apy" numeric(10, 8),
	"lending_apy" numeric(10, 8),
	"incentives_apy" numeric(10, 8),
	"total_apy" numeric(10, 8),
	"pending_rewards" text,
	"total_rewards_claimed" text,
	"last_reward_claim" timestamp,
	"risk_level" text,
	"status" text DEFAULT 'active' NOT NULL,
	"first_deposit_time" timestamp NOT NULL,
	"last_activity_time" timestamp NOT NULL,
	"last_fetch_time" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mars_vault_deposits" (
	"id" text PRIMARY KEY NOT NULL,
	"signature" text NOT NULL,
	"user_address" text NOT NULL,
	"vault_address" text NOT NULL,
	"amount" numeric(20, 0) NOT NULL,
	"shares_received" numeric(20, 0) NOT NULL,
	"protocol_id" integer NOT NULL,
	"timestamp" timestamp NOT NULL,
	"slot" numeric(20, 0) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mars_vault_rebalances" (
	"id" text PRIMARY KEY NOT NULL,
	"signature" text NOT NULL,
	"vault_address" text NOT NULL,
	"protocol_from" integer NOT NULL,
	"protocol_to" integer NOT NULL,
	"amount_in" numeric(20, 0) NOT NULL,
	"amount_out" numeric(20, 0) NOT NULL,
	"executor" text NOT NULL,
	"reason" text,
	"timestamp" timestamp NOT NULL,
	"slot" numeric(20, 0) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mars_vault_states" (
	"vault_address" text PRIMARY KEY NOT NULL,
	"admin" text NOT NULL,
	"base_token_mint" text NOT NULL,
	"shares_mint" text NOT NULL,
	"total_deposits" numeric(20, 0) NOT NULL,
	"total_shares" numeric(20, 0) NOT NULL,
	"current_apy" numeric(10, 4),
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp NOT NULL,
	"last_updated" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mars_vault_swaps" (
	"id" text PRIMARY KEY NOT NULL,
	"signature" text NOT NULL,
	"user_address" text NOT NULL,
	"vault_address" text NOT NULL,
	"from_token" text NOT NULL,
	"to_token" text NOT NULL,
	"amount_in" numeric(20, 0) NOT NULL,
	"amount_out" numeric(20, 0) NOT NULL,
	"shares_received" numeric(20, 0),
	"protocol_id" integer NOT NULL,
	"swap_type" text NOT NULL,
	"slippage_bps" integer,
	"timestamp" timestamp NOT NULL,
	"slot" numeric(20, 0) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mars_vault_withdrawals" (
	"id" text PRIMARY KEY NOT NULL,
	"signature" text NOT NULL,
	"user_address" text NOT NULL,
	"vault_address" text NOT NULL,
	"shares_burned" numeric(20, 0) NOT NULL,
	"amount_received" numeric(20, 0) NOT NULL,
	"protocol_id" integer NOT NULL,
	"timestamp" timestamp NOT NULL,
	"slot" numeric(20, 0) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vault_historical_data" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "vault_historical_data_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"vault_address" text NOT NULL,
	"recorded_at" timestamp DEFAULT now() NOT NULL,
	"lending_apy" numeric(10, 6) NOT NULL,
	"incentives_apy" numeric(10, 6) NOT NULL,
	"total_apy" numeric(10, 6) NOT NULL,
	"total_supplied" numeric(20, 6) NOT NULL,
	"total_supplied_usd" numeric(20, 2) NOT NULL,
	"token_symbol" text NOT NULL,
	"slot_number" numeric(20, 0),
	"metadata" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_kv_prefix" ON "kv_store" USING btree ("key");--> statement-breakpoint
CREATE INDEX "idx_kv_expires" ON "kv_store" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mars_positions_user_idx" ON "mars_user_positions" USING btree ("user_address");--> statement-breakpoint
CREATE INDEX "mars_positions_vault_idx" ON "mars_user_positions" USING btree ("vault_address");--> statement-breakpoint
CREATE INDEX "mars_positions_protocol_idx" ON "mars_user_positions" USING btree ("protocol");--> statement-breakpoint
CREATE INDEX "mars_positions_status_idx" ON "mars_user_positions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "mars_positions_last_fetch_idx" ON "mars_user_positions" USING btree ("last_fetch_time");--> statement-breakpoint
CREATE INDEX "mars_positions_last_activity_idx" ON "mars_user_positions" USING btree ("last_activity_time");--> statement-breakpoint
CREATE UNIQUE INDEX "mars_positions_user_vault_unique" ON "mars_user_positions" USING btree ("user_address","vault_address");--> statement-breakpoint
CREATE INDEX "mars_deposits_user_idx" ON "mars_vault_deposits" USING btree ("user_address");--> statement-breakpoint
CREATE INDEX "mars_deposits_vault_idx" ON "mars_vault_deposits" USING btree ("vault_address");--> statement-breakpoint
CREATE INDEX "mars_deposits_timestamp_idx" ON "mars_vault_deposits" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "mars_deposits_signature_idx" ON "mars_vault_deposits" USING btree ("signature");--> statement-breakpoint
CREATE INDEX "mars_rebalances_vault_idx" ON "mars_vault_rebalances" USING btree ("vault_address");--> statement-breakpoint
CREATE INDEX "mars_rebalances_timestamp_idx" ON "mars_vault_rebalances" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "mars_vault_states_status_idx" ON "mars_vault_states" USING btree ("status");--> statement-breakpoint
CREATE INDEX "mars_vault_states_updated_idx" ON "mars_vault_states" USING btree ("last_updated");--> statement-breakpoint
CREATE INDEX "mars_swaps_user_idx" ON "mars_vault_swaps" USING btree ("user_address");--> statement-breakpoint
CREATE INDEX "mars_swaps_vault_idx" ON "mars_vault_swaps" USING btree ("vault_address");--> statement-breakpoint
CREATE INDEX "mars_swaps_timestamp_idx" ON "mars_vault_swaps" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "mars_swaps_type_idx" ON "mars_vault_swaps" USING btree ("swap_type");--> statement-breakpoint
CREATE INDEX "mars_withdrawals_user_idx" ON "mars_vault_withdrawals" USING btree ("user_address");--> statement-breakpoint
CREATE INDEX "mars_withdrawals_vault_idx" ON "mars_vault_withdrawals" USING btree ("vault_address");--> statement-breakpoint
CREATE INDEX "mars_withdrawals_timestamp_idx" ON "mars_vault_withdrawals" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "mars_withdrawals_signature_idx" ON "mars_vault_withdrawals" USING btree ("signature");--> statement-breakpoint
CREATE INDEX "idx_vault_historical_vault_recorded" ON "vault_historical_data" USING btree ("vault_address","recorded_at");--> statement-breakpoint
CREATE INDEX "idx_vault_historical_recorded" ON "vault_historical_data" USING btree ("recorded_at");--> statement-breakpoint
CREATE INDEX "idx_vault_historical_vault_token" ON "vault_historical_data" USING btree ("vault_address","token_symbol","recorded_at");