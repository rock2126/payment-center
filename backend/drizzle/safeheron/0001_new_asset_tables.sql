-- Migration: Add musd_tasks, musd_transactions, platform_wallets,
--             collection_transactions, gas_transactions, collection_tasks, collection_strategies
-- Generated: 2026-04-29

CREATE TABLE IF NOT EXISTS `musd_tasks` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `task_id` text NOT NULL UNIQUE,
  `ledger_flow_id` text,
  `related_order_id` text,
  `user_id` text,
  `user_address` text,
  `type` text NOT NULL,
  `tx_hash` text,
  `amount` text NOT NULL DEFAULT '0',
  `status` text NOT NULL DEFAULT 'pending_packing',
  `executed_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_musd_task_id` ON `musd_tasks` (`task_id`);
CREATE INDEX IF NOT EXISTS `idx_musd_task_user` ON `musd_tasks` (`user_id`);
CREATE INDEX IF NOT EXISTS `idx_musd_task_type` ON `musd_tasks` (`type`);
CREATE INDEX IF NOT EXISTS `idx_musd_task_status` ON `musd_tasks` (`status`);
CREATE INDEX IF NOT EXISTS `idx_musd_task_created_at` ON `musd_tasks` (`created_at`);

CREATE TABLE IF NOT EXISTS `musd_transactions` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `signature` text NOT NULL UNIQUE,
  `tx_hash` text,
  `from_address` text,
  `to_address` text,
  `amount` text NOT NULL DEFAULT '0',
  `gas_fee` text,
  `status` text NOT NULL DEFAULT 'pending_packing',
  `traded_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_musd_tx_signature` ON `musd_transactions` (`signature`);
CREATE INDEX IF NOT EXISTS `idx_musd_tx_status` ON `musd_transactions` (`status`);
CREATE INDEX IF NOT EXISTS `idx_musd_tx_traded_at` ON `musd_transactions` (`traded_at`);

CREATE TABLE IF NOT EXISTS `platform_wallets` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `wallet_id` text NOT NULL UNIQUE,
  `wallet_name` text,
  `avatar_url` text,
  `type` text NOT NULL,
  `chain_id` text,
  `address` text NOT NULL,
  `balance` text NOT NULL DEFAULT '0',
  `max_capacity` text,
  `health_capacity` text,
  `weight_order` integer DEFAULT 1,
  `status` text NOT NULL DEFAULT 'active',
  `last_sync_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_pw_wallet_id` ON `platform_wallets` (`wallet_id`);
CREATE INDEX IF NOT EXISTS `idx_pw_type` ON `platform_wallets` (`type`);
CREATE INDEX IF NOT EXISTS `idx_pw_chain` ON `platform_wallets` (`chain_id`);
CREATE INDEX IF NOT EXISTS `idx_pw_status` ON `platform_wallets` (`status`);

CREATE TABLE IF NOT EXISTS `collection_transactions` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `tx_id` text NOT NULL UNIQUE,
  `trade_account_id` text,
  `signature` text,
  `tx_hash` text,
  `from_address` text,
  `to_wallet` text,
  `amount` text NOT NULL DEFAULT '0',
  `gas_fee` text,
  `status` text NOT NULL DEFAULT 'pending_packing',
  `collected_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_ct_tx_id` ON `collection_transactions` (`tx_id`);
CREATE INDEX IF NOT EXISTS `idx_ct_signature` ON `collection_transactions` (`signature`);
CREATE INDEX IF NOT EXISTS `idx_ct_tx_hash` ON `collection_transactions` (`tx_hash`);
CREATE INDEX IF NOT EXISTS `idx_ct_status` ON `collection_transactions` (`status`);
CREATE INDEX IF NOT EXISTS `idx_ct_collected_at` ON `collection_transactions` (`collected_at`);

CREATE TABLE IF NOT EXISTS `gas_transactions` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `tx_id` text NOT NULL UNIQUE,
  `tx_hash` text,
  `chain_id` text NOT NULL,
  `tx_type` text NOT NULL,
  `token` text,
  `gas_currency` text,
  `gas_amount` text,
  `from_address` text,
  `to_wallet` text,
  `status` text NOT NULL DEFAULT 'pending_packing',
  `traded_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_gt_tx_id` ON `gas_transactions` (`tx_id`);
CREATE INDEX IF NOT EXISTS `idx_gt_chain` ON `gas_transactions` (`chain_id`);
CREATE INDEX IF NOT EXISTS `idx_gt_type` ON `gas_transactions` (`tx_type`);
CREATE INDEX IF NOT EXISTS `idx_gt_status` ON `gas_transactions` (`status`);
CREATE INDEX IF NOT EXISTS `idx_gt_traded_at` ON `gas_transactions` (`traded_at`);

CREATE TABLE IF NOT EXISTS `collection_tasks` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `task_id` text NOT NULL UNIQUE,
  `chain_id` text NOT NULL,
  `token` text NOT NULL,
  `total_wallets` integer NOT NULL DEFAULT 0,
  `total_amount` text NOT NULL DEFAULT '0',
  `success_count` integer NOT NULL DEFAULT 0,
  `fail_count` integer NOT NULL DEFAULT 0,
  `status` text NOT NULL DEFAULT 'pending',
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_ctask_task_id` ON `collection_tasks` (`task_id`);
CREATE INDEX IF NOT EXISTS `idx_ctask_chain` ON `collection_tasks` (`chain_id`);
CREATE INDEX IF NOT EXISTS `idx_ctask_status` ON `collection_tasks` (`status`);

CREATE TABLE IF NOT EXISTS `collection_strategies` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `strategy_id` text NOT NULL UNIQUE,
  `name` text NOT NULL,
  `chain_id` text NOT NULL,
  `token` text NOT NULL,
  `trigger_amount` text NOT NULL,
  `collection_mode` text NOT NULL DEFAULT 'single',
  `max_wallets_per_task` integer NOT NULL DEFAULT 20,
  `interval_minutes` integer NOT NULL DEFAULT 3,
  `max_gas_fee` text,
  `status` text NOT NULL DEFAULT 'active',
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_cs_strategy_id` ON `collection_strategies` (`strategy_id`);
CREATE INDEX IF NOT EXISTS `idx_cs_chain` ON `collection_strategies` (`chain_id`);
CREATE INDEX IF NOT EXISTS `idx_cs_status` ON `collection_strategies` (`status`);
