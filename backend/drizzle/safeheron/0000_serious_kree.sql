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
	`privy_transaction_id` text,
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
CREATE TABLE `chain_task_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task_no` text NOT NULL,
	`user_id` text,
	`task_type` text NOT NULL,
	`sign_provider` text NOT NULL,
	`from_addr` text,
	`to_addr` text,
	`amount` text DEFAULT '0' NOT NULL,
	`currency` text NOT NULL,
	`tx_hash` text,
	`status` integer DEFAULT 0 NOT NULL,
	`retry_count` integer DEFAULT 0 NOT NULL,
	`next_retry_at` integer,
	`last_error` text,
	`abnormal` integer DEFAULT false NOT NULL,
	`rolled_back` integer DEFAULT false NOT NULL,
	`ref_table` text,
	`ref_id` text,
	`token_id` text,
	`chain_id` text,
	`metadata` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`confirmed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chain_task_log_task_no_unique` ON `chain_task_log` (`task_no`);--> statement-breakpoint
CREATE INDEX `idx_ctl_task_no` ON `chain_task_log` (`task_no`);--> statement-breakpoint
CREATE INDEX `idx_ctl_user` ON `chain_task_log` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_ctl_type` ON `chain_task_log` (`task_type`);--> statement-breakpoint
CREATE INDEX `idx_ctl_status` ON `chain_task_log` (`status`);--> statement-breakpoint
CREATE INDEX `idx_ctl_provider` ON `chain_task_log` (`sign_provider`);--> statement-breakpoint
CREATE INDEX `idx_ctl_tx_hash` ON `chain_task_log` (`tx_hash`);--> statement-breakpoint
CREATE INDEX `idx_ctl_retry` ON `chain_task_log` (`status`,`retry_count`,`next_retry_at`);--> statement-breakpoint
CREATE INDEX `idx_ctl_ref` ON `chain_task_log` (`ref_table`,`ref_id`);--> statement-breakpoint
CREATE TABLE `channel_configs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`channel_id` text NOT NULL,
	`channel_name` text NOT NULL,
	`channel_type` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`integration_mode` text DEFAULT 'API' NOT NULL,
	`official_url` text DEFAULT '',
	`api_key` text DEFAULT '',
	`fee_type` text DEFAULT 'percentage' NOT NULL,
	`fee_rate` text DEFAULT '0',
	`markup_enabled` integer DEFAULT false NOT NULL,
	`markup_type` text,
	`markup_value` text DEFAULT '0',
	`slippage_mode` text DEFAULT 'auto',
	`slippage_value` text DEFAULT '0',
	`supports_atomic` integer DEFAULT true NOT NULL,
	`supports_auto_refund` integer DEFAULT true NOT NULL,
	`supports_manual_recovery` integer DEFAULT true NOT NULL,
	`order_validity_seconds` integer,
	`timeout_cancel_seconds` integer,
	`is_active` integer DEFAULT true NOT NULL,
	`min_amount` text DEFAULT '0',
	`max_amount` text DEFAULT '0',
	`config_json` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_configs_channel_id_unique` ON `channel_configs` (`channel_id`);--> statement-breakpoint
CREATE INDEX `idx_cc_channel_id` ON `channel_configs` (`channel_id`);--> statement-breakpoint
CREATE INDEX `idx_cc_type` ON `channel_configs` (`channel_type`);--> statement-breakpoint
CREATE INDEX `idx_cc_active` ON `channel_configs` (`is_active`);--> statement-breakpoint
CREATE TABLE `channel_exceptions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`exception_id` text NOT NULL,
	`deposit_id` text,
	`withdrawal_id` text,
	`bridge_order_id` text,
	`swap_order_id` text,
	`user_id` text NOT NULL,
	`io_type` text NOT NULL,
	`channel_type` text NOT NULL,
	`chain` text NOT NULL,
	`token` text NOT NULL,
	`amount` text NOT NULL,
	`address` text,
	`reason` text NOT NULL,
	`detail` text,
	`status` text DEFAULT 'open' NOT NULL,
	`resolved_at` integer,
	`resolved_by` text,
	`resolve_note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_exceptions_exception_id_unique` ON `channel_exceptions` (`exception_id`);--> statement-breakpoint
CREATE INDEX `idx_exception_id` ON `channel_exceptions` (`exception_id`);--> statement-breakpoint
CREATE INDEX `idx_exception_user` ON `channel_exceptions` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_exception_status` ON `channel_exceptions` (`status`);--> statement-breakpoint
CREATE INDEX `idx_exception_type` ON `channel_exceptions` (`io_type`);--> statement-breakpoint
CREATE INDEX `idx_exception_created` ON `channel_exceptions` (`created_at`);--> statement-breakpoint
CREATE TABLE `channel_token_configs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`channel_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`token_symbol` text NOT NULL,
	`contract_address` text DEFAULT '',
	`contract_decimals` integer DEFAULT 18 NOT NULL,
	`min_deposit_amount` text DEFAULT '0' NOT NULL,
	`sell_enabled` integer DEFAULT true NOT NULL,
	`buy_enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_ctc_channel` ON `channel_token_configs` (`channel_id`);--> statement-breakpoint
CREATE INDEX `idx_ctc_chain` ON `channel_token_configs` (`channel_id`,`chain_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_ctc_uniq` ON `channel_token_configs` (`channel_id`,`chain_id`,`token_symbol`);--> statement-breakpoint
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
	`user_id` text,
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
CREATE INDEX `idx_user_id` ON `cobo_wallets` (`user_id`);--> statement-breakpoint
CREATE TABLE `collection_strategies` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`strategy_id` text NOT NULL,
	`name` text NOT NULL,
	`chain_id` text NOT NULL,
	`token` text NOT NULL,
	`trigger_amount` text NOT NULL,
	`collection_mode` text DEFAULT 'single' NOT NULL,
	`max_wallets_per_task` integer DEFAULT 20 NOT NULL,
	`interval_minutes` integer DEFAULT 3 NOT NULL,
	`max_gas_fee` text,
	`last_run_at` integer,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collection_strategies_strategy_id_unique` ON `collection_strategies` (`strategy_id`);--> statement-breakpoint
CREATE INDEX `idx_cs_strategy_id` ON `collection_strategies` (`strategy_id`);--> statement-breakpoint
CREATE INDEX `idx_cs_chain` ON `collection_strategies` (`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_cs_status` ON `collection_strategies` (`status`);--> statement-breakpoint
CREATE TABLE `collection_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`token` text NOT NULL,
	`total_wallets` integer DEFAULT 0 NOT NULL,
	`total_amount` text DEFAULT '0' NOT NULL,
	`success_count` integer DEFAULT 0 NOT NULL,
	`fail_count` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collection_tasks_task_id_unique` ON `collection_tasks` (`task_id`);--> statement-breakpoint
CREATE INDEX `idx_ctask_task_id` ON `collection_tasks` (`task_id`);--> statement-breakpoint
CREATE INDEX `idx_ctask_chain` ON `collection_tasks` (`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_ctask_status` ON `collection_tasks` (`status`);--> statement-breakpoint
CREATE TABLE `collection_fail_streaks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chain_id` text NOT NULL,
	`token` text NOT NULL,
	`address` text NOT NULL,
	`streak` integer DEFAULT 0 NOT NULL,
	`last_failed_at` integer,
	`alerted_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_cfs_chain_token_addr` ON `collection_fail_streaks` (`chain_id`,`token`,`address`);--> statement-breakpoint
CREATE INDEX `idx_cfs_streak` ON `collection_fail_streaks` (`streak`);--> statement-breakpoint
CREATE TABLE `collection_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tx_id` text NOT NULL,
	`task_id` text,
	`trade_account_id` text,
	`signature` text,
	`tx_hash` text,
	`from_address` text,
	`to_wallet` text,
	`amount` text DEFAULT '0' NOT NULL,
	`gas_fee` text,
	`status` text DEFAULT 'pending_packing' NOT NULL,
	`collected_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collection_transactions_tx_id_unique` ON `collection_transactions` (`tx_id`);--> statement-breakpoint
CREATE INDEX `idx_ct_tx_id` ON `collection_transactions` (`tx_id`);--> statement-breakpoint
CREATE INDEX `idx_ct_task_id` ON `collection_transactions` (`task_id`);--> statement-breakpoint
CREATE INDEX `idx_ct_signature` ON `collection_transactions` (`signature`);--> statement-breakpoint
CREATE INDEX `idx_ct_tx_hash` ON `collection_transactions` (`tx_hash`);--> statement-breakpoint
CREATE INDEX `idx_ct_status` ON `collection_transactions` (`status`);--> statement-breakpoint
CREATE INDEX `idx_ct_collected_at` ON `collection_transactions` (`collected_at`);--> statement-breakpoint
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
CREATE UNIQUE INDEX `deposit_compensations_compensation_id_unique` ON `deposit_compensations` (`compensation_id`);--> statement-breakpoint
CREATE INDEX `idx_dc_compensation_id` ON `deposit_compensations` (`compensation_id`);--> statement-breakpoint
CREATE INDEX `idx_dc_user_id` ON `deposit_compensations` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_dc_deposit_id` ON `deposit_compensations` (`deposit_id`);--> statement-breakpoint
CREATE INDEX `idx_dc_bridge_order_id` ON `deposit_compensations` (`bridge_order_id`);--> statement-breakpoint
CREATE INDEX `idx_dc_swap_order_id` ON `deposit_compensations` (`swap_order_id`);--> statement-breakpoint
CREATE INDEX `idx_dc_status` ON `deposit_compensations` (`status`);--> statement-breakpoint
CREATE INDEX `idx_dc_created_at` ON `deposit_compensations` (`created_at`);--> statement-breakpoint
CREATE TABLE `deposit_fill_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`fill_order_no` text NOT NULL,
	`user_order_no` text,
	`trade_account_id` text,
	`trade_account_address` text,
	`channel_order_no` text,
	`channel_name` text,
	`channel_type` text,
	`order_amount` text,
	`base_order_amount` text,
	`actual_amount` text,
	`receipt_amount` text,
	`base_receipt_amount` text,
	`exchange_rate` text,
	`symbol` text,
	`base_currency` text,
	`tx_hash` text,
	`is_collected` integer DEFAULT false,
	`remark` text,
	`voucher_picture` text,
	`status` text DEFAULT 'WAIT_CALLBACK' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deposit_fill_orders_fill_order_no_unique` ON `deposit_fill_orders` (`fill_order_no`);--> statement-breakpoint
CREATE INDEX `idx_dfo_fill_order_no` ON `deposit_fill_orders` (`fill_order_no`);--> statement-breakpoint
CREATE INDEX `idx_dfo_user_order_no` ON `deposit_fill_orders` (`user_order_no`);--> statement-breakpoint
CREATE INDEX `idx_dfo_trade_account_id` ON `deposit_fill_orders` (`trade_account_id`);--> statement-breakpoint
CREATE INDEX `idx_dfo_status` ON `deposit_fill_orders` (`status`);--> statement-breakpoint
CREATE INDEX `idx_dfo_created_at` ON `deposit_fill_orders` (`created_at`);--> statement-breakpoint
CREATE TABLE `deposit_withdraw_config` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`config_id` text,
	`chain_network` text NOT NULL,
	`currency` text NOT NULL,
	`icon` text,
	`contract_address` text NOT NULL,
	`contract_decimals` integer DEFAULT 6 NOT NULL,
	`display_decimals` integer DEFAULT 4 NOT NULL,
	`min_deposit_amount` text DEFAULT '0' NOT NULL,
	`min_withdraw_amount` text DEFAULT '0' NOT NULL,
	`max_withdraw_amount` text DEFAULT '0' NOT NULL,
	`withdraw_service_fee_rate` text DEFAULT '0' NOT NULL,
	`withdraw_status` integer DEFAULT 0 NOT NULL,
	`deposit_status` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_dwc_chain_contract` ON `deposit_withdraw_config` (`chain_network`,`contract_address`);--> statement-breakpoint
CREATE INDEX `idx_dwc_chain` ON `deposit_withdraw_config` (`chain_network`);--> statement-breakpoint
CREATE TABLE `chain_deposits` (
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
	`trade_account_id` text,
	`source_chain_network` text,
	`source_contract_address` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deposits_deposit_id_unique` ON `chain_deposits` (`deposit_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `deposits_transaction_id_unique` ON `chain_deposits` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_user` ON `chain_deposits` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_to_addr` ON `chain_deposits` (`to_address`);--> statement-breakpoint
CREATE INDEX `idx_deposit_tx` ON `chain_deposits` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_status` ON `chain_deposits` (`status`);--> statement-breakpoint
CREATE INDEX `idx_deposit_created` ON `chain_deposits` (`created_at`);--> statement-breakpoint
CREATE TABLE `gas_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tx_id` text NOT NULL,
	`tx_hash` text,
	`chain_id` text NOT NULL,
	`tx_type` text NOT NULL,
	`token` text,
	`gas_currency` text,
	`gas_amount` text,
	`from_address` text,
	`to_wallet` text,
	`status` text DEFAULT 'pending_packing' NOT NULL,
	`traded_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gas_transactions_tx_id_unique` ON `gas_transactions` (`tx_id`);--> statement-breakpoint
CREATE INDEX `idx_gt_tx_id` ON `gas_transactions` (`tx_id`);--> statement-breakpoint
CREATE INDEX `idx_gt_chain` ON `gas_transactions` (`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_gt_type` ON `gas_transactions` (`tx_type`);--> statement-breakpoint
CREATE INDEX `idx_gt_status` ON `gas_transactions` (`status`);--> statement-breakpoint
CREATE INDEX `idx_gt_traded_at` ON `gas_transactions` (`traded_at`);--> statement-breakpoint
CREATE TABLE `ledger_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` text NOT NULL,
	`user_id` text NOT NULL,
	`event_type` text NOT NULL,
	`deposit_id` text,
	`withdrawal_id` text,
	`bridge_order_id` text,
	`swap_order_id` text,
	`chain` text,
	`token` text,
	`amount` text,
	`balance_before` text,
	`balance_after` text,
	`tx_hash` text,
	`metadata` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_events_event_id_unique` ON `ledger_events` (`event_id`);--> statement-breakpoint
CREATE INDEX `idx_ledger_event_id` ON `ledger_events` (`event_id`);--> statement-breakpoint
CREATE INDEX `idx_ledger_user` ON `ledger_events` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_ledger_type` ON `ledger_events` (`event_type`);--> statement-breakpoint
CREATE INDEX `idx_ledger_deposit` ON `ledger_events` (`deposit_id`);--> statement-breakpoint
CREATE INDEX `idx_ledger_withdrawal` ON `ledger_events` (`withdrawal_id`);--> statement-breakpoint
CREATE INDEX `idx_ledger_created` ON `ledger_events` (`created_at`);--> statement-breakpoint
CREATE TABLE `musd_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`task_id` text NOT NULL,
	`ledger_flow_id` text,
	`related_order_id` text,
	`user_id` text,
	`user_address` text,
	`type` text NOT NULL,
	`tx_hash` text,
	`amount` text DEFAULT '0' NOT NULL,
	`status` text DEFAULT 'pending_packing' NOT NULL,
	`executed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `musd_tasks_task_id_unique` ON `musd_tasks` (`task_id`);--> statement-breakpoint
CREATE INDEX `idx_musd_task_id` ON `musd_tasks` (`task_id`);--> statement-breakpoint
CREATE INDEX `idx_musd_task_user` ON `musd_tasks` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_musd_task_type` ON `musd_tasks` (`type`);--> statement-breakpoint
CREATE INDEX `idx_musd_task_status` ON `musd_tasks` (`status`);--> statement-breakpoint
CREATE INDEX `idx_musd_task_created_at` ON `musd_tasks` (`created_at`);--> statement-breakpoint
CREATE TABLE `musd_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`signature` text NOT NULL,
	`tx_hash` text,
	`from_address` text,
	`to_address` text,
	`amount` text DEFAULT '0' NOT NULL,
	`gas_fee` text,
	`status` text DEFAULT 'pending_packing' NOT NULL,
	`traded_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `musd_transactions_signature_unique` ON `musd_transactions` (`signature`);--> statement-breakpoint
CREATE INDEX `idx_musd_tx_signature` ON `musd_transactions` (`signature`);--> statement-breakpoint
CREATE INDEX `idx_musd_tx_status` ON `musd_transactions` (`status`);--> statement-breakpoint
CREATE INDEX `idx_musd_tx_traded_at` ON `musd_transactions` (`traded_at`);--> statement-breakpoint
CREATE TABLE `otp_verifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`otp_id` text NOT NULL,
	`user_id` text NOT NULL,
	`purpose` text DEFAULT 'withdrawal' NOT NULL,
	`code` text NOT NULL,
	`expires_at` integer NOT NULL,
	`verified_at` integer,
	`verify_token` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `otp_verifications_otp_id_unique` ON `otp_verifications` (`otp_id`);--> statement-breakpoint
CREATE INDEX `idx_otp_id` ON `otp_verifications` (`otp_id`);--> statement-breakpoint
CREATE INDEX `idx_otp_user` ON `otp_verifications` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_otp_token` ON `otp_verifications` (`verify_token`);--> statement-breakpoint
CREATE TABLE `pending_bridge_summary` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`chain` text NOT NULL,
	`token` text NOT NULL,
	`address` text NOT NULL,
	`pending_amount` text DEFAULT '0' NOT NULL,
	`pending_count` integer DEFAULT 0,
	`last_deposit_tx_hash` text,
	`last_updated` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_pending_bridge_user` ON `pending_bridge_summary` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_pending_bridge_chain` ON `pending_bridge_summary` (`chain`);--> statement-breakpoint
CREATE INDEX `idx_pending_bridge_addr` ON `pending_bridge_summary` (`address`);--> statement-breakpoint
CREATE TABLE `pending_swap_summary` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`chain` text DEFAULT 'SOL' NOT NULL,
	`token` text NOT NULL,
	`address` text NOT NULL,
	`pending_amount` text DEFAULT '0' NOT NULL,
	`pending_count` integer DEFAULT 0,
	`last_deposit_tx_hash` text,
	`last_updated` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_pending_swap_user` ON `pending_swap_summary` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_pending_swap_addr` ON `pending_swap_summary` (`address`);--> statement-breakpoint
CREATE TABLE `platform_wallets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`wallet_id` text NOT NULL,
	`wallet_name` text,
	`avatar_url` text,
	`type` text NOT NULL,
	`safeheron_wallet_id` text,
	`coin_key` text,
	`wallet_purpose` text,
	`chain_id` text,
	`address` text NOT NULL,
	`balance` text DEFAULT '0' NOT NULL,
	`max_capacity` text,
	`health_capacity` text,
	`weight_order` integer DEFAULT 1,
	`status` text DEFAULT 'active' NOT NULL,
	`last_sync_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `platform_wallets_wallet_id_unique` ON `platform_wallets` (`wallet_id`);--> statement-breakpoint
CREATE INDEX `idx_pw_wallet_id` ON `platform_wallets` (`wallet_id`);--> statement-breakpoint
CREATE INDEX `idx_pw_type` ON `platform_wallets` (`type`);--> statement-breakpoint
CREATE INDEX `idx_pw_chain` ON `platform_wallets` (`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_pw_status` ON `platform_wallets` (`status`);--> statement-breakpoint
CREATE TABLE `reconciliation_batches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`batch_no` text NOT NULL,
	`user_id` text,
	`trade_account_id` text,
	`wallet_address` text,
	`type` text DEFAULT 'deposit' NOT NULL,
	`executed_at` integer,
	`batch_tx_total` text,
	`onchain_tx_total` text,
	`difference` text DEFAULT '0' NOT NULL,
	`difference_count` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'comparing' NOT NULL,
	`details` text,
	`closed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reconciliation_batches_batch_no_unique` ON `reconciliation_batches` (`batch_no`);--> statement-breakpoint
CREATE INDEX `idx_reconciliation_batch_no` ON `reconciliation_batches` (`batch_no`);--> statement-breakpoint
CREATE INDEX `idx_reconciliation_status` ON `reconciliation_batches` (`status`);--> statement-breakpoint
CREATE INDEX `idx_reconciliation_type` ON `reconciliation_batches` (`type`);--> statement-breakpoint
CREATE INDEX `idx_reconciliation_user` ON `reconciliation_batches` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_reconciliation_account` ON `reconciliation_batches` (`trade_account_id`);--> statement-breakpoint
CREATE TABLE `risk_limits` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`date_key` text NOT NULL,
	`bridge_count_today` integer DEFAULT 0,
	`bridge_amount_today` text DEFAULT '0',
	`swap_count_today` integer DEFAULT 0,
	`swap_amount_today` text DEFAULT '0',
	`withdraw_count_today` integer DEFAULT 0,
	`withdraw_amount_today` text DEFAULT '0',
	`is_blocked` integer DEFAULT false,
	`block_reason` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_risk_user_date` ON `risk_limits` (`user_id`,`date_key`);--> statement-breakpoint
CREATE INDEX `idx_risk_blocked` ON `risk_limits` (`is_blocked`);--> statement-breakpoint
CREATE TABLE `swap_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` text NOT NULL,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`source_chain` text NOT NULL,
	`source_token` text NOT NULL,
	`source_amount` text NOT NULL,
	`source_address` text,
	`source_tx_hash` text,
	`destination_chain` text NOT NULL,
	`destination_token` text NOT NULL,
	`destination_address` text NOT NULL,
	`expected_amount` text,
	`actual_amount` text,
	`protocol_fee` text,
	`gas_fee` text,
	`slippage` text,
	`swap_tool` text,
	`quote_id` text,
	`status` text DEFAULT 'pending_signature' NOT NULL,
	`tx_hash` text,
	`retry_count` integer DEFAULT 0,
	`last_error` text,
	`deposit_id` text,
	`withdrawal_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `swap_orders_order_id_unique` ON `swap_orders` (`order_id`);--> statement-breakpoint
CREATE INDEX `idx_swap_order_id` ON `swap_orders` (`order_id`);--> statement-breakpoint
CREATE INDEX `idx_swap_user` ON `swap_orders` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_swap_type` ON `swap_orders` (`type`);--> statement-breakpoint
CREATE INDEX `idx_swap_status` ON `swap_orders` (`status`);--> statement-breakpoint
CREATE INDEX `idx_swap_created` ON `swap_orders` (`created_at`);--> statement-breakpoint
CREATE TABLE `token_configs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chain_id` text NOT NULL,
	`token_symbol` text NOT NULL,
	`contract_address` text,
	`contract_decimals` integer DEFAULT 18 NOT NULL,
	`display_decimals` integer DEFAULT 4 NOT NULL,
	`min_deposit_amount` text DEFAULT '0' NOT NULL,
	`min_withdrawal_amount` text DEFAULT '0' NOT NULL,
	`max_withdrawal_amount` text DEFAULT '0' NOT NULL,
	`withdrawal_fee_rate` text DEFAULT '0' NOT NULL,
	`withdrawal_service_fee_rate` text DEFAULT '0' NOT NULL,
	`withdrawal_enabled` integer DEFAULT true NOT NULL,
	`deposit_enabled` integer DEFAULT true NOT NULL,
	`logo_url` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_tc_chain` ON `token_configs` (`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_tc_chain_token` ON `token_configs` (`chain_id`,`token_symbol`);--> statement-breakpoint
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
CREATE UNIQUE INDEX `transaction_logs_event_id_unique` ON `transaction_logs` (`event_id`);--> statement-breakpoint
CREATE INDEX `idx_tx_logs` ON `transaction_logs` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_event_type` ON `transaction_logs` (`event_type`);--> statement-breakpoint
CREATE TABLE `user_balances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`token_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`balance` text DEFAULT '0' NOT NULL,
	`frozen_balance` text DEFAULT '0' NOT NULL,
	`trade_account_id` text,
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
	`sign_provider` text DEFAULT 'privy' NOT NULL,
	`status` text DEFAULT 'active',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_user_chain` ON `user_deposit_addresses` (`user_id`,`chain_id`);--> statement-breakpoint
CREATE INDEX `idx_deposit_address` ON `user_deposit_addresses` (`address`);--> statement-breakpoint
CREATE INDEX `idx_wallet_addresses` ON `user_deposit_addresses` (`wallet_id`);--> statement-breakpoint
CREATE TABLE `user_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` text NOT NULL,
	`tx_hash` text,
	`user_id` text NOT NULL,
	`trade_account_id` text,
	`wallet_address` text,
	`type` text DEFAULT 'deposit' NOT NULL,
	`from_address` text,
	`to_address` text,
	`amount` text DEFAULT '0' NOT NULL,
	`status` text DEFAULT 'pending_packing' NOT NULL,
	`traded_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_transactions_order_id_unique` ON `user_transactions` (`order_id`);--> statement-breakpoint
CREATE INDEX `idx_user_tx_order_id` ON `user_transactions` (`order_id`);--> statement-breakpoint
CREATE INDEX `idx_user_tx_user_id` ON `user_transactions` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_user_tx_account` ON `user_transactions` (`trade_account_id`);--> statement-breakpoint
CREATE INDEX `idx_user_tx_type` ON `user_transactions` (`type`);--> statement-breakpoint
CREATE INDEX `idx_user_tx_status` ON `user_transactions` (`status`);--> statement-breakpoint
CREATE INDEX `idx_user_tx_traded_at` ON `user_transactions` (`traded_at`);--> statement-breakpoint
CREATE TABLE `withdrawal_approvals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`approval_id` text NOT NULL,
	`withdraw_id` text NOT NULL,
	`user_id` text NOT NULL,
	`amount` text NOT NULL,
	`token_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`to_address` text NOT NULL,
	`status` text DEFAULT 'WAIT' NOT NULL,
	`approver_1` text,
	`approver_1_at` integer,
	`approver_1_action` text,
	`approver_1_ip` text,
	`approver_2` text,
	`approver_2_at` integer,
	`approver_2_action` text,
	`approver_2_ip` text,
	`reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `withdrawal_approvals_approval_id_unique` ON `withdrawal_approvals` (`approval_id`);--> statement-breakpoint
CREATE INDEX `idx_wa_approval_id` ON `withdrawal_approvals` (`approval_id`);--> statement-breakpoint
CREATE INDEX `idx_wa_withdraw_id` ON `withdrawal_approvals` (`withdraw_id`);--> statement-breakpoint
CREATE INDEX `idx_wa_user_id` ON `withdrawal_approvals` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_wa_status` ON `withdrawal_approvals` (`status`);--> statement-breakpoint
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
	`rejection_reason` text,
	`trade_account_id` text,
	`route_type` text,
	`musd_reclaim_tx_hash` text,
	`chain_out_tx_hash` text,
	`musd_reclaim_status` text,
	`chain_out_status` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `withdrawals_withdraw_id_unique` ON `withdrawals` (`withdraw_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `withdrawals_transaction_id_unique` ON `withdrawals` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_user` ON `withdrawals` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_tx` ON `withdrawals` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_status` ON `withdrawals` (`status`);--> statement-breakpoint
CREATE INDEX `idx_withdrawal_created` ON `withdrawals` (`created_at`);--> statement-breakpoint
CREATE TABLE `musd_deposit` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`trade_account_id` text NOT NULL,
	`musd_address` text NOT NULL,
	`musd_tx_hash` text,
	`amount` text NOT NULL,
	`coin_key` text DEFAULT 'SOL_USDC' NOT NULL,
	`deposit_tx_hash` text NOT NULL,
	`safeheron_tx_key` text,
	`chain_network` text,
	`contract_address` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`musd_issued` integer DEFAULT 1 NOT NULL,
	`notified_at` integer,
	`created_at` integer NOT NULL,
	`confirmed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `musd_deposit_deposit_tx_hash_unique` ON `musd_deposit` (`deposit_tx_hash`);--> statement-breakpoint
CREATE INDEX `idx_musddep_trade_acc` ON `musd_deposit` (`trade_account_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_musddep_deposit_tx` ON `musd_deposit` (`deposit_tx_hash`);--> statement-breakpoint
CREATE INDEX `idx_musddep_status_notified` ON `musd_deposit` (`status`,`notified_at`);--> statement-breakpoint
CREATE INDEX `idx_musddep_sf_txkey` ON `musd_deposit` (`safeheron_tx_key`);--> statement-breakpoint
CREATE INDEX `idx_musddep_unissued` ON `musd_deposit` (`trade_account_id`,`coin_key`,`musd_issued`);--> statement-breakpoint
CREATE TABLE `partner_api_keys` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`partner_id` text NOT NULL,
	`key_hash` text NOT NULL,
	`permissions` text DEFAULT '[]' NOT NULL,
	`rate_limit` integer DEFAULT 100 NOT NULL,
	`webhook_url` text,
	`webhook_secret` text,
	`webhook_events` text,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `partner_api_keys_key_hash_unique` ON `partner_api_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `idx_partner_id` ON `partner_api_keys` (`partner_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_partner_key_hash` ON `partner_api_keys` (`key_hash`);--> statement-breakpoint
CREATE TABLE `safeheron_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tx_key` text NOT NULL,
	`safeheron_tx_id` text,
	`wallet_id` text NOT NULL,
	`wallet_type` text NOT NULL,
	`from_address` text NOT NULL,
	`to_address` text NOT NULL,
	`amount` text NOT NULL,
	`coin` text NOT NULL,
	`chain_type` text NOT NULL,
	`tx_hash` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`sub_status` text,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `safeheron_transactions_tx_key_unique` ON `safeheron_transactions` (`tx_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `safeheron_transactions_safeheron_tx_id_unique` ON `safeheron_transactions` (`safeheron_tx_id`);--> statement-breakpoint
CREATE INDEX `idx_sf_tx_key` ON `safeheron_transactions` (`tx_key`);--> statement-breakpoint
CREATE INDEX `idx_sf_wallet` ON `safeheron_transactions` (`wallet_id`);--> statement-breakpoint
CREATE INDEX `idx_sf_status` ON `safeheron_transactions` (`status`);--> statement-breakpoint
CREATE INDEX `idx_sf_chain` ON `safeheron_transactions` (`chain_type`);--> statement-breakpoint
CREATE TABLE `tron_energy_rentals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`target_address` text NOT NULL,
	`energy_amount` integer NOT NULL,
	`duration_hours` integer NOT NULL,
	`cost_trx` text,
	`provider` text,
	`rental_tx_hash` text,
	`expires_at` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_rental_address` ON `tron_energy_rentals` (`target_address`);--> statement-breakpoint
CREATE INDEX `idx_rental_status` ON `tron_energy_rentals` (`status`);--> statement-breakpoint
CREATE INDEX `idx_rental_expires` ON `tron_energy_rentals` (`expires_at`);--> statement-breakpoint
CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`key_hash` text NOT NULL,
	`key_prefix` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`tier` text DEFAULT 'free',
	`status` text DEFAULT 'active',
	`permissions` text NOT NULL,
	`rate_limit_per_hour` integer DEFAULT 1000,
	`rate_limit_per_day` integer DEFAULT 10000,
	`allowed_ips` text,
	`allowed_domains` text,
	`expires_at` integer,
	`last_used_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_key_hash_unique` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `api_keys_user_idx` ON `api_keys` (`user_id`);--> statement-breakpoint
CREATE INDEX `api_keys_hash_idx` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `api_keys_status_idx` ON `api_keys` (`status`);--> statement-breakpoint
CREATE INDEX `api_keys_tier_idx` ON `api_keys` (`tier`);--> statement-breakpoint
CREATE INDEX `api_keys_expires_idx` ON `api_keys` (`expires_at`);--> statement-breakpoint
CREATE TABLE `api_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`api_key_id` text NOT NULL,
	`user_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`method` text NOT NULL,
	`status_code` integer NOT NULL,
	`response_time` integer,
	`request_size` integer,
	`response_size` integer,
	`user_agent` text,
	`ip_address` text,
	`chain` text,
	`error_message` text,
	`timestamp` integer NOT NULL,
	`date` text NOT NULL,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `applications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`requested_tier` text,
	`requested_permissions` text,
	`reason` text NOT NULL,
	`use_case` text,
	`expected_volume` text,
	`status` text DEFAULT 'pending',
	`reviewed_by` text,
	`review_comment` text,
	`submitted_at` integer DEFAULT CURRENT_TIMESTAMP,
	`reviewed_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`reviewed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `applications_user_idx` ON `applications` (`user_id`);--> statement-breakpoint
CREATE INDEX `applications_status_idx` ON `applications` (`status`);--> statement-breakpoint
CREATE INDEX `applications_type_idx` ON `applications` (`type`);--> statement-breakpoint
CREATE INDEX `applications_submitted_idx` ON `applications` (`submitted_at`);--> statement-breakpoint
CREATE TABLE `kv_store` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer
);
--> statement-breakpoint
CREATE TABLE `mlp_apy_data` (
	`id` text PRIMARY KEY NOT NULL,
	`protocol` text NOT NULL,
	`asset` text NOT NULL,
	`raw_apy` real NOT NULL,
	`platform_fee` real NOT NULL,
	`net_apy` real NOT NULL,
	`timestamp` integer NOT NULL,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX `mlp_apy_protocol_idx` ON `mlp_apy_data` (`protocol`);--> statement-breakpoint
CREATE INDEX `mlp_apy_asset_idx` ON `mlp_apy_data` (`asset`);--> statement-breakpoint
CREATE INDEX `mlp_apy_timestamp_idx` ON `mlp_apy_data` (`timestamp`);--> statement-breakpoint
CREATE INDEX `mlp_apy_composite_idx` ON `mlp_apy_data` (`protocol`,`asset`,`timestamp`);--> statement-breakpoint
CREATE TABLE `mlp_points` (
	`id` text PRIMARY KEY NOT NULL,
	`wallet_address` text NOT NULL,
	`balance` integer DEFAULT 0 NOT NULL,
	`total_earned` integer DEFAULT 0 NOT NULL,
	`total_spent` integer DEFAULT 0 NOT NULL,
	`expire_at` integer,
	`last_collected_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mlp_points_wallet_address_unique` ON `mlp_points` (`wallet_address`);--> statement-breakpoint
CREATE INDEX `mlp_points_wallet_idx` ON `mlp_points` (`wallet_address`);--> statement-breakpoint
CREATE TABLE `mlp_points_records` (
	`id` text PRIMARY KEY NOT NULL,
	`wallet_address` text NOT NULL,
	`type` text NOT NULL,
	`amount` integer NOT NULL,
	`source` text,
	`related_tx_id` text,
	`description` text,
	`expire_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX `mlp_pts_rec_wallet_idx` ON `mlp_points_records` (`wallet_address`);--> statement-breakpoint
CREATE INDEX `mlp_pts_rec_type_idx` ON `mlp_points_records` (`type`);--> statement-breakpoint
CREATE INDEX `mlp_pts_rec_created_idx` ON `mlp_points_records` (`created_at`);--> statement-breakpoint
CREATE TABLE `mlp_tvl_data` (
	`id` text PRIMARY KEY NOT NULL,
	`protocol` text NOT NULL,
	`asset` text NOT NULL,
	`tvl` text NOT NULL,
	`tvl_usd` real NOT NULL,
	`timestamp` integer NOT NULL,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX `mlp_tvl_protocol_idx` ON `mlp_tvl_data` (`protocol`);--> statement-breakpoint
CREATE INDEX `mlp_tvl_asset_idx` ON `mlp_tvl_data` (`asset`);--> statement-breakpoint
CREATE INDEX `mlp_tvl_timestamp_idx` ON `mlp_tvl_data` (`timestamp`);--> statement-breakpoint
CREATE INDEX `mlp_tvl_composite_idx` ON `mlp_tvl_data` (`protocol`,`asset`,`timestamp`);--> statement-breakpoint
CREATE TABLE `mlp_vault_transactions` (
	`id` text PRIMARY KEY NOT NULL,
	`wallet_address` text NOT NULL,
	`tx_type` text NOT NULL,
	`status` text DEFAULT 'pending',
	`usdc_amount` text,
	`mlp_amount` text,
	`mlp_price` real,
	`settlement_type` text,
	`points_consumed` integer DEFAULT 0,
	`fee` real,
	`slippage_bps` integer,
	`signature` text,
	`error_message` text,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX `mlp_vault_tx_wallet_idx` ON `mlp_vault_transactions` (`wallet_address`);--> statement-breakpoint
CREATE INDEX `mlp_vault_tx_type_idx` ON `mlp_vault_transactions` (`tx_type`);--> statement-breakpoint
CREATE INDEX `mlp_vault_tx_status_idx` ON `mlp_vault_transactions` (`status`);--> statement-breakpoint
CREATE INDEX `mlp_vault_tx_created_idx` ON `mlp_vault_transactions` (`created_at`);--> statement-breakpoint
CREATE INDEX `mlp_vault_tx_sig_idx` ON `mlp_vault_transactions` (`signature`);--> statement-breakpoint
CREATE TABLE `permissions` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`category` text NOT NULL,
	`tier` text NOT NULL,
	`is_active` integer DEFAULT true,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE UNIQUE INDEX `permissions_name_unique` ON `permissions` (`name`);--> statement-breakpoint
CREATE INDEX `permissions_name_idx` ON `permissions` (`name`);--> statement-breakpoint
CREATE INDEX `permissions_category_idx` ON `permissions` (`category`);--> statement-breakpoint
CREATE INDEX `permissions_tier_idx` ON `permissions` (`tier`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`username` text,
	`name` text,
	`avatar` text,
	`company` text,
	`website` text,
	`bio` text,
	`wallet_address` text,
	`status` text DEFAULT 'pending',
	`email_verified` integer DEFAULT false,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	`last_login_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);--> statement-breakpoint
CREATE INDEX `users_email_idx` ON `users` (`email`);--> statement-breakpoint
CREATE INDEX `users_username_idx` ON `users` (`username`);--> statement-breakpoint
CREATE INDEX `users_wallet_idx` ON `users` (`wallet_address`);--> statement-breakpoint
CREATE INDEX `users_status_idx` ON `users` (`status`);
