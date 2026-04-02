CREATE TABLE `deposit_compensations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`compensation_id` text NOT NULL,
	`user_id` text NOT NULL,
	`deposit_id` text,
	`bridge_order_id` text,
	`swap_order_id` text,
	`source_chain` text NOT NULL,
	`source_token` text NOT NULL,
	`original_tx_hash` text,
	`original_amount` text NOT NULL,
	`actual_received_amount` text NOT NULL,
	`compensation_amount` text NOT NULL,
	`mint_tx_signature` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`error_message` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_dc_compensation_id` ON `deposit_compensations` (`compensation_id`);
--> statement-breakpoint
CREATE INDEX `idx_dc_user_id` ON `deposit_compensations` (`user_id`);
--> statement-breakpoint
CREATE INDEX `idx_dc_deposit_id` ON `deposit_compensations` (`deposit_id`);
--> statement-breakpoint
CREATE INDEX `idx_dc_bridge_order_id` ON `deposit_compensations` (`bridge_order_id`);
--> statement-breakpoint
CREATE INDEX `idx_dc_swap_order_id` ON `deposit_compensations` (`swap_order_id`);
--> statement-breakpoint
CREATE INDEX `idx_dc_status` ON `deposit_compensations` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_dc_created_at` ON `deposit_compensations` (`created_at`);
