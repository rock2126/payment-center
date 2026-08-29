-- MUSD Treasury → 四个业务金库的自动调拨规则与审计。
-- 规则默认关闭；生产必须同时配置 SAFEHERON_MUSD_TREASURY_WALLET_ID，管理员再逐钱包开启。
CREATE TABLE `musd_treasury_topup_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`wallet_type` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`threshold` text DEFAULT '10000' NOT NULL,
	`target_balance` text DEFAULT '10000' NOT NULL,
	`max_once` text DEFAULT '10000' NOT NULL,
	`updated_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
CREATE UNIQUE INDEX `idx_musd_topup_rule_wallet` ON `musd_treasury_topup_rules` (`wallet_type`);
CREATE INDEX `idx_musd_topup_rule_enabled` ON `musd_treasury_topup_rules` (`enabled`);

CREATE TABLE `musd_treasury_topup_records` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`wallet_type` text NOT NULL,
	`customer_ref_id` text NOT NULL,
	`safeheron_tx_key` text,
	`amount` text NOT NULL,
	`balance_before` text NOT NULL,
	`treasury_balance_before` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
CREATE UNIQUE INDEX `idx_musd_topup_record_ref` ON `musd_treasury_topup_records` (`customer_ref_id`);
CREATE INDEX `idx_musd_topup_record_wallet_time` ON `musd_treasury_topup_records` (`wallet_type`,`created_at`);
CREATE INDEX `idx_musd_topup_record_status` ON `musd_treasury_topup_records` (`status`);

INSERT INTO `musd_treasury_topup_rules`
  (`wallet_type`, `enabled`, `threshold`, `target_balance`, `max_once`, `created_at`, `updated_at`)
VALUES
  ('musd_manager',  false, '10000', '10000', '10000', unixepoch() * 1000, unixepoch() * 1000),
  ('musd_ld',       false, '10000', '10000', '10000', unixepoch() * 1000, unixepoch() * 1000),
  ('musd_agent',    false, '10000', '10000', '10000', unixepoch() * 1000, unixepoch() * 1000),
  ('musd_activity', false, '10000', '10000', '10000', unixepoch() * 1000, unixepoch() * 1000);
