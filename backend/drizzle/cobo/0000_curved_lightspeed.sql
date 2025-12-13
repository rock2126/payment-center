CREATE TABLE `cobo_addresses` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`wallet_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`address` text NOT NULL,
	`address_encoding` text,
	`address_type` text DEFAULT 'deposit',
	`is_default` integer DEFAULT false,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_wallet_chain` ON `cobo_addresses` (`wallet_id`,`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_address` ON `cobo_addresses` (`address`);--> statement-breakpoint
CREATE TABLE `cobo_wallets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`wallet_id` text NOT NULL,
	`vault_id` text NOT NULL,
	`wallet_name` text NOT NULL,
	`wallet_type` text DEFAULT 'MPC',
	`wallet_subtype` text DEFAULT 'Org-Controlled',
	`status` text DEFAULT 'active',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cobo_wallets_wallet_id_unique` ON `cobo_wallets` (`wallet_id`);--> statement-breakpoint
CREATE INDEX `idx_wallet_id` ON `cobo_wallets` (`wallet_id`);--> statement-breakpoint
CREATE TABLE `deposits` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`deposit_id` text NOT NULL,
	`transaction_id` text,
	`user_id` text NOT NULL,
	`wallet_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`token_id` text NOT NULL,
	`from_address` text NOT NULL,
	`to_address` text NOT NULL,
	`amount` text NOT NULL,
	`tx_hash` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`confirmations` integer DEFAULT 0,
	`required_confirmations` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deposits_deposit_id_unique` ON `deposits` (`deposit_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `deposits_transaction_id_unique` ON `deposits` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_user` ON `deposits` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_to_addr` ON `deposits` (`to_address`);--> statement-breakpoint
CREATE INDEX `idx_deposit_tx` ON `deposits` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_status` ON `deposits` (`status`);--> statement-breakpoint
CREATE INDEX `idx_deposit_created` ON `deposits` (`created_at`);--> statement-breakpoint
CREATE TABLE `transaction_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_id` text NOT NULL,
	`event_type` text NOT NULL,
	`event_id` text,
	`payload` text NOT NULL,
	`processed` integer DEFAULT false,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_tx_logs` ON `transaction_logs` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_event_type` ON `transaction_logs` (`event_type`);--> statement-breakpoint
CREATE TABLE `user_balances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`token_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`balance` text DEFAULT '0' NOT NULL,
	`frozen_balance` text DEFAULT '0' NOT NULL,
	`last_updated` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_user_balances` ON `user_balances` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_token_balances` ON `user_balances` (`token_id`);--> statement-breakpoint
CREATE TABLE `user_deposit_addresses` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`address` text NOT NULL,
	`wallet_id` text NOT NULL,
	`address_index` integer,
	`status` text DEFAULT 'active',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_user_chain` ON `user_deposit_addresses` (`user_id`,`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_address` ON `user_deposit_addresses` (`address`);--> statement-breakpoint
CREATE INDEX `idx_wallet_addresses` ON `user_deposit_addresses` (`wallet_id`);--> statement-breakpoint
CREATE TABLE `withdrawals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`withdraw_id` text NOT NULL,
	`transaction_id` text,
	`user_id` text NOT NULL,
	`wallet_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`token_id` text NOT NULL,
	`from_address` text NOT NULL,
	`to_address` text NOT NULL,
	`amount` text NOT NULL,
	`fee` text,
	`tx_hash` text,
	`memo` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`risk_status` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`submitted_at` integer,
	`completed_at` integer,
	`approved_by` text,
	`approved_at` integer,
	`rejection_reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `withdrawals_withdraw_id_unique` ON `withdrawals` (`withdraw_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `withdrawals_transaction_id_unique` ON `withdrawals` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_user` ON `withdrawals` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_tx` ON `withdrawals` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_status` ON `withdrawals` (`status`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_created` ON `withdrawals` (`created_at`);