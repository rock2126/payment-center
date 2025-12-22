CREATE TABLE `bridge_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` text NOT NULL,
	`user_id` text NOT NULL,
	`source_chain` text NOT NULL,
	`source_token` text NOT NULL,
	`source_amount` text NOT NULL,
	`source_address` text,
	`destination_chain` text NOT NULL,
	`destination_token` text NOT NULL,
	`destination_address` text NOT NULL,
	`expected_amount` text,
	`actual_amount` text,
	`type` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`tx_hash` text,
	`fulfill_tx_hash` text,
	`retry_count` integer DEFAULT 0,
	`last_error` text,
	`cobo_deposit_id` text,
	`cobo_transaction_id` text,
	`cobo_withdrawal_id` text,
	`is_two_hop` integer DEFAULT false,
	`first_hop_order_id` text,
	`second_hop_order_id` text,
	`current_hop` integer DEFAULT 1,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bridge_orders_order_id_unique` ON `bridge_orders` (`order_id`);--> statement-breakpoint
CREATE INDEX `idx_bridge_order_id` ON `bridge_orders` (`order_id`);--> statement-breakpoint
CREATE INDEX `idx_bridge_user` ON `bridge_orders` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bridge_status` ON `bridge_orders` (`status`);--> statement-breakpoint
CREATE INDEX `idx_bridge_type` ON `bridge_orders` (`type`);--> statement-breakpoint
CREATE INDEX `idx_bridge_created` ON `bridge_orders` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_bridge_cobo_deposit` ON `bridge_orders` (`cobo_deposit_id`);--> statement-breakpoint
ALTER TABLE `cobo_wallets` ADD `user_id` text;--> statement-breakpoint
CREATE INDEX `idx_user_id` ON `cobo_wallets` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `transaction_logs_transaction_id_unique` ON `transaction_logs` (`transaction_id`);