CREATE TABLE "bridge_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"user_id" text NOT NULL,
	"source_chain" text NOT NULL,
	"source_token" text NOT NULL,
	"source_amount" text NOT NULL,
	"source_address" text,
	"destination_chain" text NOT NULL,
	"destination_token" text NOT NULL,
	"destination_address" text NOT NULL,
	"expected_amount" text,
	"actual_amount" text,
	"type" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"tx_hash" text,
	"fulfill_tx_hash" text,
	"retry_count" integer DEFAULT 0,
	"last_error" text,
	"privy_deposit_id" text,
	"privy_transaction_id" text,
	"privy_withdrawal_id" text,
	"is_two_hop" boolean DEFAULT false,
	"first_hop_order_id" text,
	"second_hop_order_id" text,
	"current_hop" integer DEFAULT 1,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp,
	CONSTRAINT "bridge_orders_order_id_unique" UNIQUE("order_id")
);
--> statement-breakpoint
CREATE TABLE "deposits" (
	"id" serial PRIMARY KEY NOT NULL,
	"deposit_id" text NOT NULL,
	"transaction_id" text,
	"user_id" text NOT NULL,
	"wallet_id" text NOT NULL,
	"chain_id" text NOT NULL,
	"token_id" text NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"amount" text NOT NULL,
	"tx_hash" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"confirmations" integer DEFAULT 0,
	"required_confirmations" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp,
	CONSTRAINT "deposits_deposit_id_unique" UNIQUE("deposit_id"),
	CONSTRAINT "deposits_transaction_id_unique" UNIQUE("transaction_id")
);
--> statement-breakpoint
CREATE TABLE "privy_addresses" (
	"id" serial PRIMARY KEY NOT NULL,
	"wallet_id" text NOT NULL,
	"chain_id" text NOT NULL,
	"address" text NOT NULL,
	"address_encoding" text,
	"address_type" text DEFAULT 'deposit',
	"is_default" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "privy_wallets" (
	"id" serial PRIMARY KEY NOT NULL,
	"wallet_id" text NOT NULL,
	"user_id" text,
	"vault_id" text NOT NULL,
	"wallet_name" text NOT NULL,
	"wallet_type" text DEFAULT 'MPC',
	"wallet_subtype" text DEFAULT 'Org-Controlled',
	"status" text DEFAULT 'active',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "privy_wallets_wallet_id_unique" UNIQUE("wallet_id")
);
--> statement-breakpoint
CREATE TABLE "transaction_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"transaction_id" text NOT NULL,
	"event_type" text NOT NULL,
	"event_id" text,
	"payload" text NOT NULL,
	"processed" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "transaction_logs_transaction_id_unique" UNIQUE("transaction_id")
);
--> statement-breakpoint
CREATE TABLE "user_balances" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_id" text NOT NULL,
	"chain_id" text NOT NULL,
	"balance" text DEFAULT '0' NOT NULL,
	"frozen_balance" text DEFAULT '0' NOT NULL,
	"last_updated" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_deposit_addresses" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"chain_id" text NOT NULL,
	"address" text NOT NULL,
	"wallet_id" text NOT NULL,
	"address_index" integer,
	"status" text DEFAULT 'active',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "withdrawals" (
	"id" serial PRIMARY KEY NOT NULL,
	"withdraw_id" text NOT NULL,
	"transaction_id" text,
	"user_id" text NOT NULL,
	"wallet_id" text NOT NULL,
	"chain_id" text NOT NULL,
	"token_id" text NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"amount" text NOT NULL,
	"fee" text,
	"tx_hash" text,
	"memo" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"risk_status" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"submitted_at" timestamp,
	"completed_at" timestamp,
	"approved_by" text,
	"approved_at" timestamp,
	"rejection_reason" text,
	CONSTRAINT "withdrawals_withdraw_id_unique" UNIQUE("withdraw_id"),
	CONSTRAINT "withdrawals_transaction_id_unique" UNIQUE("transaction_id")
);
--> statement-breakpoint
CREATE INDEX "idx_bridge_order_id" ON "bridge_orders" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "idx_bridge_user" ON "bridge_orders" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_bridge_status" ON "bridge_orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_bridge_type" ON "bridge_orders" USING btree ("type");--> statement-breakpoint
CREATE INDEX "idx_bridge_created" ON "bridge_orders" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_bridge_privy_deposit" ON "bridge_orders" USING btree ("privy_deposit_id");--> statement-breakpoint
CREATE INDEX "idx_deposit_user" ON "deposits" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_deposit_to_addr" ON "deposits" USING btree ("to_address");--> statement-breakpoint
CREATE INDEX "idx_deposit_tx" ON "deposits" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "idx_deposit_status" ON "deposits" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_deposit_created" ON "deposits" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_wallet_chain" ON "privy_addresses" USING btree ("wallet_id","chain_id");--> statement-breakpoint
CREATE INDEX "idx_address" ON "privy_addresses" USING btree ("address");--> statement-breakpoint
CREATE INDEX "idx_wallet_id" ON "privy_wallets" USING btree ("wallet_id");--> statement-breakpoint
CREATE INDEX "idx_user_id" ON "privy_wallets" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_tx_logs" ON "transaction_logs" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "idx_event_type" ON "transaction_logs" USING btree ("event_type");--> statement-breakpoint
CREATE INDEX "idx_user_balances" ON "user_balances" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_token_balances" ON "user_balances" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "idx_user_chain" ON "user_deposit_addresses" USING btree ("user_id","chain_id");--> statement-breakpoint
CREATE INDEX "idx_deposit_address" ON "user_deposit_addresses" USING btree ("address");--> statement-breakpoint
CREATE INDEX "idx_wallet_addresses" ON "user_deposit_addresses" USING btree ("wallet_id");--> statement-breakpoint
CREATE INDEX "idx_withdrawal_user" ON "withdrawals" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_withdrawal_tx" ON "withdrawals" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "idx_withdrawal_status" ON "withdrawals" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_withdrawal_created" ON "withdrawals" USING btree ("created_at");