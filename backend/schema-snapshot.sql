PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE d1_migrations(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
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
, user_id TEXT);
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
, trade_account_id TEXT, `source_chain_network` text, `source_contract_address` text);
CREATE TABLE `transaction_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_id` text NOT NULL,
	`event_type` text NOT NULL,
	`event_id` text,
	`payload` text NOT NULL,
	`processed` integer DEFAULT false,
	`created_at` integer NOT NULL
);
CREATE TABLE `user_balances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`token_id` text NOT NULL,
	`chain_id` text NOT NULL,
	`balance` text DEFAULT '0' NOT NULL,
	`frozen_balance` text DEFAULT '0' NOT NULL,
	`last_updated` integer NOT NULL
, trade_account_id TEXT);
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
, sign_provider TEXT NOT NULL DEFAULT 'privy');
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
, trade_account_id TEXT, route_type TEXT, musd_reclaim_tx_hash TEXT, chain_out_tx_hash TEXT, musd_reclaim_status TEXT, chain_out_status TEXT);
CREATE TABLE bridge_orders (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  order_id text NOT NULL UNIQUE,
  user_id text NOT NULL,
  source_chain text NOT NULL,
  source_token text NOT NULL,
  source_amount text NOT NULL,
  source_address text,
  destination_chain text NOT NULL,
  destination_token text NOT NULL,
  destination_address text NOT NULL,
  expected_amount text,
  actual_amount text,
  type text NOT NULL,
  status text DEFAULT 'pending' NOT NULL,
  tx_hash text,
  fulfill_tx_hash text,
  retry_count integer DEFAULT 0,
  last_error text,
  cobo_deposit_id text,
  privy_transaction_id text,
  cobo_withdrawal_id text,
  is_two_hop integer DEFAULT false,
  first_hop_order_id text,
  second_hop_order_id text,
  current_hop integer DEFAULT 1,
  created_at integer NOT NULL,
  updated_at integer NOT NULL,
  completed_at integer
);
CREATE TABLE IF NOT EXISTS "swap_orders" (
  "id"                   INTEGER PRIMARY KEY AUTOINCREMENT,
  "order_id"             TEXT    NOT NULL UNIQUE,
  "user_id"              TEXT    NOT NULL,
  "type"                 TEXT    NOT NULL,               -- deposit | withdrawal
  -- 来源
  "source_chain"         TEXT    NOT NULL,
  "source_token"         TEXT    NOT NULL,
  "source_amount"        TEXT    NOT NULL,
  "source_address"       TEXT,
  "source_tx_hash"       TEXT,
  -- 目标
  "destination_chain"    TEXT    NOT NULL,
  "destination_token"    TEXT    NOT NULL,
  "destination_address"  TEXT    NOT NULL,
  "expected_amount"      TEXT,
  "actual_amount"        TEXT,
  -- 费用
  "protocol_fee"         TEXT,
  "gas_fee"              TEXT,
  "slippage"             TEXT,
  -- 工具
  "swap_tool"            TEXT,                           -- jupiter | lifi | raydium
  "quote_id"             TEXT,
  -- 状态
  "status"               TEXT    NOT NULL DEFAULT 'pending_signature',
                                                          -- pending_signature | signed | submitted | completed | failed
  "tx_hash"              TEXT,
  "retry_count"          INTEGER DEFAULT 0,
  "last_error"           TEXT,
  -- 关联
  "deposit_id"           TEXT,
  "withdrawal_id"        TEXT,
  "created_at"           INTEGER NOT NULL,
  "updated_at"           INTEGER NOT NULL,
  "completed_at"         INTEGER
);
CREATE TABLE IF NOT EXISTS "ledger_events" (
  "id"               INTEGER PRIMARY KEY AUTOINCREMENT,
  "event_id"         TEXT    NOT NULL UNIQUE,
  "user_id"          TEXT    NOT NULL,
  -- 事件类型: deposit_detected | deposit_bridge_started | deposit_swap_started |
  --           deposit_completed | deposit_failed |
  --           withdrawal_initiated | withdrawal_bridge_started | withdrawal_swap_started |
  --           withdrawal_completed | withdrawal_failed |
  --           balance_updated | trading_enabled | trading_disabled | anomaly_detected
  "event_type"       TEXT    NOT NULL,
  -- 关联对象
  "deposit_id"       TEXT,
  "withdrawal_id"    TEXT,
  "bridge_order_id"  TEXT,
  "swap_order_id"    TEXT,
  -- 金额快照
  "chain"            TEXT,
  "token"            TEXT,
  "amount"           TEXT,
  "balance_before"   TEXT,
  "balance_after"    TEXT,
  -- 元数据
  "tx_hash"          TEXT,
  "metadata"         TEXT,                               -- JSON 额外信息
  "created_at"       INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS "pending_bridge_summary" (
  "id"                    INTEGER PRIMARY KEY AUTOINCREMENT,
  "user_id"               TEXT    NOT NULL,
  "chain"                 TEXT    NOT NULL,              -- ETH, TRON, BSC, ARB 等
  "token"                 TEXT    NOT NULL,              -- USDT, USDC
  "address"               TEXT    NOT NULL,              -- 用户专属充值地址
  "pending_amount"        TEXT    NOT NULL DEFAULT '0',  -- 待执行数量（原始单位）
  "pending_count"         INTEGER DEFAULT 0,             -- 待处理笔数
  "last_deposit_tx_hash"  TEXT,
  "last_updated"          INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS "pending_swap_summary" (
  "id"                    INTEGER PRIMARY KEY AUTOINCREMENT,
  "user_id"               TEXT    NOT NULL,
  "chain"                 TEXT    NOT NULL DEFAULT 'SOL',
  "token"                 TEXT    NOT NULL,              -- USDT, SOL 等
  "address"               TEXT    NOT NULL,              -- Solana 钱包地址
  "pending_amount"        TEXT    NOT NULL DEFAULT '0',
  "pending_count"         INTEGER DEFAULT 0,
  "last_deposit_tx_hash"  TEXT,
  "last_updated"          INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS "channel_exceptions" (
  "id"              INTEGER PRIMARY KEY AUTOINCREMENT,
  "exception_id"    TEXT    NOT NULL UNIQUE,
  "deposit_id"      TEXT,
  "withdrawal_id"   TEXT,
  "bridge_order_id" TEXT,
  "swap_order_id"   TEXT,
  "user_id"         TEXT    NOT NULL,
  "io_type"         TEXT    NOT NULL,                    -- deposit | withdrawal
  "channel_type"    TEXT    NOT NULL,                    -- direct | bridge | swap
  "chain"           TEXT    NOT NULL,
  "token"           TEXT    NOT NULL,
  "amount"          TEXT    NOT NULL,
  "address"         TEXT,
  -- bridge_not_arrived | swap_not_arrived | amount_mismatch | timeout | signature_failed | other
  "reason"          TEXT    NOT NULL,
  "detail"          TEXT,
  "status"          TEXT    NOT NULL DEFAULT 'open',     -- open | resolved | ignored
  "resolved_at"     INTEGER,
  "resolved_by"     TEXT,
  "resolve_note"    TEXT,
  "created_at"      INTEGER NOT NULL,
  "updated_at"      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS "risk_limits" (
  "id"                    INTEGER PRIMARY KEY AUTOINCREMENT,
  "user_id"               TEXT    NOT NULL,
  "date_key"              TEXT    NOT NULL,              -- YYYY-MM-DD
  "bridge_count_today"    INTEGER DEFAULT 0,
  "bridge_amount_today"   TEXT    DEFAULT '0',           -- USD，6位精度  
  "swap_count_today"      INTEGER DEFAULT 0,
  "swap_amount_today"     TEXT    DEFAULT '0',
  "withdraw_count_today"  INTEGER DEFAULT 0,
  "withdraw_amount_today" TEXT    DEFAULT '0',
  "is_blocked"            INTEGER DEFAULT 0,             -- 0=false, 1=true
  "block_reason"          TEXT,
  "updated_at"            INTEGER NOT NULL
);
CREATE TABLE withdrawal_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_id TEXT NOT NULL UNIQUE,
  withdraw_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  amount TEXT NOT NULL,
  token_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  to_address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'WAIT',         -- WAIT | APPROVE | REJECT
  approver_1 TEXT,
  approver_1_at INTEGER,
  approver_1_action TEXT,                      -- approve | reject
  approver_2 TEXT,
  approver_2_at INTEGER,
  approver_2_action TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, approver_1_ip TEXT, approver_2_ip TEXT);
CREATE TABLE otp_verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  otp_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'withdrawal',
  code TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  verified_at INTEGER,
  verify_token TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE channel_configs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL UNIQUE,
  channel_type TEXT NOT NULL,                  -- bridge | swap | direct
  channel_name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  fee_rate TEXT DEFAULT '0',
  min_amount TEXT DEFAULT '0',
  max_amount TEXT DEFAULT '0',
  config_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, sort_order       INTEGER NOT NULL DEFAULT 0, integration_mode TEXT    NOT NULL DEFAULT 'API', official_url     TEXT             DEFAULT '', fee_type         TEXT    NOT NULL DEFAULT 'percentage', markup_enabled   INTEGER NOT NULL DEFAULT 0, markup_type      TEXT             DEFAULT NULL, markup_value     TEXT             DEFAULT '0', api_key                  TEXT    DEFAULT '', slippage_mode            TEXT    DEFAULT 'auto', slippage_value           TEXT    DEFAULT '0', supports_atomic          INTEGER NOT NULL DEFAULT 1, supports_auto_refund     INTEGER NOT NULL DEFAULT 1, supports_manual_recovery INTEGER NOT NULL DEFAULT 1, order_validity_seconds   INTEGER DEFAULT NULL, timeout_cancel_seconds   INTEGER DEFAULT NULL);
CREATE TABLE channel_token_configs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id          TEXT    NOT NULL,           -- 关联 channel_configs.channel_id
  chain_id            TEXT    NOT NULL,           -- ETH | SOL | TRON | BSC | ARB | BASE | OP
  token_symbol        TEXT    NOT NULL,           -- ETH | USDT | USDC | BNB | ARB ...
  contract_address    TEXT    DEFAULT '',         -- 合约地址
  contract_decimals   INTEGER NOT NULL DEFAULT 18,-- 合约小数位
  min_deposit_amount  TEXT    NOT NULL DEFAULT '0', -- 最低入金交易数量
  sell_enabled        INTEGER NOT NULL DEFAULT 1, -- 出售状态
  buy_enabled         INTEGER NOT NULL DEFAULT 1, -- 购买状态
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE TABLE reconciliation_batches (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no         TEXT    NOT NULL UNIQUE,           -- 对账批次号，如 20231001
  user_id          TEXT,                              -- 用户 ID（可按用户筛选）
  trade_account_id TEXT,                              -- 交易账户 ID
  wallet_address   TEXT,                              -- 钱包地址
  type             TEXT    NOT NULL DEFAULT 'deposit', -- deposit（入金）/ withdrawal（出金）
  executed_at      INTEGER,                           -- 对账执行时间（ms）
  batch_tx_total   TEXT,                              -- 批次交易总额（USDC，最小单位字符串，比对中时可为空）
  onchain_tx_total TEXT,                              -- 链上交易总额（USDC，最小单位字符串，比对中时可为空）
  difference       TEXT    NOT NULL DEFAULT '0',      -- 差额（USDC）
  difference_count INTEGER NOT NULL DEFAULT 0,         -- 差额笔数
  -- status: comparing(帐目比对中) / difference_pending(存在差异，等待处理)
  --         auto_fixing(自动修复中) / closed(已关闭)
  status           TEXT    NOT NULL DEFAULT 'comparing',
  closed_at        INTEGER,                           -- 关闭时间（ms）
  created_at       INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at       INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
, details TEXT);
CREATE TABLE user_transactions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id           TEXT    NOT NULL UNIQUE,           -- 内部交易订单ID，如 ORDER001
  tx_hash            TEXT,                              -- 链上 TxHash
  user_id            TEXT    NOT NULL,                  -- 用户 ID
  trade_account_id   TEXT,                              -- 交易账户 ID
  wallet_address     TEXT,                              -- 账户地址（链上地址）
  -- type: deposit(充值) | withdrawal(出金) | open_position(开仓) | close_position(平仓) | transfer(划转)
  type               TEXT    NOT NULL DEFAULT 'deposit',
  from_address       TEXT,                              -- 发起地址
  to_address         TEXT,                              -- 接收地址
  amount             TEXT    NOT NULL DEFAULT '0',      -- 交易数量（USDC，带符号字符串，正数入账、负数出账）
  -- status: pending_packing(待打包) | packing_failed(打包失败)
  --         packing_success(打包成功待确认) | on_chain_confirming(链上确认中)
  --         confirmed(确认完成) | confirmation_failed(确认失败)
  status             TEXT    NOT NULL DEFAULT 'pending_packing',
  traded_at          INTEGER,                           -- 交易时间（ms）
  created_at         INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at         INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);
CREATE TABLE token_configs (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id              TEXT    NOT NULL,                        -- ETH | SOL | TRON | BSC | ARB | BASE | OP
  token_symbol          TEXT    NOT NULL,                        -- USDT | USDC | ETH | BNB ...
  contract_address      TEXT    DEFAULT '',                      -- 合约地址（原生币可为空）
  contract_decimals     INTEGER NOT NULL DEFAULT 18,             -- 合约小数位
  display_decimals      INTEGER NOT NULL DEFAULT 4,              -- UI 展示小数位
  min_deposit_amount    TEXT    NOT NULL DEFAULT '0',            -- 最低入金数量
  min_withdrawal_amount TEXT    NOT NULL DEFAULT '0',            -- 最低出金数量
  max_withdrawal_amount TEXT    NOT NULL DEFAULT '0',            -- 单笔最高出金（0=不限）
  withdrawal_fee_rate   TEXT    NOT NULL DEFAULT '0',            -- 出金手续费率（"0.2" = 0.2%）
  withdrawal_enabled    INTEGER NOT NULL DEFAULT 1,              -- 出金开关
  deposit_enabled       INTEGER NOT NULL DEFAULT 1,              -- 入金开关
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
, logo_url TEXT NOT NULL DEFAULT '', `withdrawal_service_fee_rate` text NOT NULL DEFAULT '0');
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
CREATE TABLE `deposit_fill_orders` (
  `id`                  integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `fill_order_no`       text NOT NULL,
  `user_order_no`       text,
  `trade_account_id`    text,
  `channel_order_no`    text,
  `channel_name`        text,
  `channel_type`        text,
  `order_amount`        text,
  `base_order_amount`   text,
  `actual_amount`       text,
  `receipt_amount`      text,
  `base_receipt_amount` text,
  `exchange_rate`       text,
  `symbol`              text,
  `base_currency`       text,
  `remark`              text,
  `voucher_picture`     text,
  `status`              text NOT NULL DEFAULT 'WAIT_CALLBACK',
  `created_at`          integer NOT NULL,
  `updated_at`          integer NOT NULL
, tx_hash TEXT, is_collected INTEGER DEFAULT 0, trade_account_address TEXT);
CREATE TABLE safeheron_transactions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_key          TEXT NOT NULL UNIQUE,
  safeheron_tx_id TEXT UNIQUE,
  wallet_id       TEXT NOT NULL,
  wallet_type     TEXT NOT NULL,
  from_address    TEXT NOT NULL,
  to_address      TEXT NOT NULL,
  amount          TEXT NOT NULL,
  coin            TEXT NOT NULL,
  chain_type      TEXT NOT NULL,
  tx_hash         TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  note            TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE TABLE partner_api_keys (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_id      TEXT NOT NULL,
  key_hash        TEXT NOT NULL UNIQUE,
  permissions     TEXT NOT NULL DEFAULT '[]',
  rate_limit      INTEGER NOT NULL DEFAULT 100,
  webhook_url     TEXT,
  webhook_secret  TEXT,
  webhook_events  TEXT,
  is_active       INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL
);
CREATE TABLE tron_energy_rentals (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  target_address  TEXT NOT NULL,
  energy_amount   INTEGER NOT NULL,
  duration_hours  INTEGER NOT NULL,
  cost_trx        TEXT,
  provider        TEXT,
  rental_tx_hash  TEXT,
  expires_at      INTEGER,
  status          TEXT NOT NULL DEFAULT 'pending',
  created_at      INTEGER NOT NULL
);
CREATE TABLE `musd_tasks` (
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
CREATE TABLE `musd_transactions` (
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
CREATE TABLE `platform_wallets` (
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
, safeheron_wallet_id TEXT, coin_key TEXT, wallet_purpose TEXT);
CREATE TABLE `collection_transactions` (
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
, `task_id` text);
CREATE TABLE `gas_transactions` (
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
CREATE TABLE `collection_tasks` (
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
CREATE TABLE `collection_strategies` (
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
, `last_run_at` integer);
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
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE `permissions` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`category` text NOT NULL,
	`tier` text NOT NULL,
	`is_active` integer DEFAULT true,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE mlp_vault_transactions (
  id TEXT PRIMARY KEY NOT NULL,
  wallet_address TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  usdc_amount TEXT,
  mlp_amount TEXT,
  mlp_price REAL,
  settlement_type TEXT,
  points_consumed INTEGER DEFAULT 0,
  fee REAL,
  slippage_bps INTEGER,
  signature TEXT,
  error_message TEXT,
  created_at INTEGER DEFAULT CURRENT_TIMESTAMP,
  updated_at INTEGER DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE mlp_points (
  id TEXT PRIMARY KEY NOT NULL,
  wallet_address TEXT NOT NULL UNIQUE,
  balance INTEGER NOT NULL DEFAULT 0,
  total_earned INTEGER NOT NULL DEFAULT 0,
  total_spent INTEGER NOT NULL DEFAULT 0,
  expire_at INTEGER,
  last_collected_at INTEGER,
  created_at INTEGER DEFAULT CURRENT_TIMESTAMP,
  updated_at INTEGER DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE mlp_points_records (
  id TEXT PRIMARY KEY NOT NULL,
  wallet_address TEXT NOT NULL,
  type TEXT NOT NULL,
  amount INTEGER NOT NULL,
  source TEXT,
  related_tx_id TEXT,
  description TEXT,
  expire_at INTEGER,
  created_at INTEGER DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE kv_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER -- NULL means no expiry
);
CREATE TABLE chain_task_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_no       TEXT NOT NULL UNIQUE,
  user_id       TEXT,
  task_type     TEXT NOT NULL,
  sign_provider TEXT NOT NULL,
  from_addr     TEXT,
  to_addr       TEXT,
  amount        TEXT NOT NULL DEFAULT '0',
  currency      TEXT NOT NULL,
  tx_hash       TEXT,
  status        INTEGER NOT NULL DEFAULT 0,
  retry_count   INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  last_error    TEXT,
  abnormal      INTEGER NOT NULL DEFAULT 0,
  rolled_back   INTEGER NOT NULL DEFAULT 0,
  ref_table     TEXT,
  ref_id        TEXT,
  token_id      TEXT,
  chain_id      TEXT,
  metadata      TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  confirmed_at  INTEGER
);
CREATE TABLE `deposit_withdraw_config` (
  `id`                        integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `config_id`                 text,
  `chain_network`             text NOT NULL,
  `currency`                  text NOT NULL,
  `icon`                      text,
  `contract_address`          text NOT NULL,
  `contract_decimals`         integer NOT NULL DEFAULT 6,
  `display_decimals`          integer NOT NULL DEFAULT 4,
  `min_deposit_amount`        text NOT NULL DEFAULT '0',
  `min_withdraw_amount`       text NOT NULL DEFAULT '0',
  `max_withdraw_amount`       text NOT NULL DEFAULT '0',
  `withdraw_service_fee_rate` text NOT NULL DEFAULT '0',
  `withdraw_status`           integer NOT NULL DEFAULT 0,
  `deposit_status`            integer NOT NULL DEFAULT 0,
  `updated_at`                integer NOT NULL
);
CREATE TABLE musd_deposit (id INTEGER PRIMARY KEY AUTOINCREMENT, trade_account_id TEXT NOT NULL, musd_address TEXT NOT NULL, musd_tx_hash TEXT, amount TEXT NOT NULL, coin_key TEXT NOT NULL DEFAULT 'SOL_USDC', deposit_tx_hash TEXT NOT NULL UNIQUE, safeheron_tx_key TEXT, chain_network TEXT, contract_address TEXT, status TEXT NOT NULL DEFAULT 'pending', notified_at INTEGER, created_at INTEGER NOT NULL, confirmed_at INTEGER);
CREATE TABLE applications (
	id text PRIMARY KEY NOT NULL,
	user_id text NOT NULL,
	type text NOT NULL,
	requested_tier text,
	requested_permissions text,
	reason text NOT NULL,
	use_case text,
	expected_volume text,
	status text DEFAULT 'pending',
	reviewed_by text,
	review_comment text,
	submitted_at integer DEFAULT CURRENT_TIMESTAMP,
	reviewed_at integer,
	FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (reviewed_by) REFERENCES users(id) ON UPDATE no action ON DELETE no action
);
CREATE TABLE mlp_tvl_data (
  id text PRIMARY KEY NOT NULL,
  protocol text NOT NULL,
  asset text NOT NULL,
  tvl text NOT NULL,
  tvl_usd real NOT NULL,
  timestamp integer NOT NULL,
  created_at integer DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE mlp_apy_data (
  id text PRIMARY KEY NOT NULL,
  protocol text NOT NULL,
  asset text NOT NULL,
  raw_apy real NOT NULL,
  platform_fee real NOT NULL,
  net_apy real NOT NULL,
  timestamp integer NOT NULL,
  created_at integer DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE api_usage (
	id text PRIMARY KEY NOT NULL,
	api_key_id text NOT NULL,
	user_id text NOT NULL,
	endpoint text NOT NULL,
	method text NOT NULL,
	status_code integer NOT NULL,
	response_time integer,
	request_size integer,
	response_size integer,
	user_agent text,
	ip_address text,
	chain text,
	error_message text,
	timestamp integer NOT NULL,
	date text NOT NULL,
	FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE no action ON DELETE cascade
);
DELETE FROM sqlite_sequence;
CREATE INDEX `idx_wallet_chain` ON `cobo_addresses` (`wallet_id`,`chain_id`);
CREATE INDEX `idx_address` ON `cobo_addresses` (`address`);
CREATE UNIQUE INDEX `cobo_wallets_wallet_id_unique` ON `cobo_wallets` (`wallet_id`);
CREATE INDEX `idx_wallet_id` ON `cobo_wallets` (`wallet_id`);
CREATE UNIQUE INDEX `deposits_deposit_id_unique` ON `deposits` (`deposit_id`);
CREATE UNIQUE INDEX `deposits_transaction_id_unique` ON `deposits` (`transaction_id`);
CREATE INDEX `idx_deposit_user` ON `deposits` (`user_id`);
CREATE INDEX `idx_deposit_to_addr` ON `deposits` (`to_address`);
CREATE INDEX `idx_deposit_tx` ON `deposits` (`transaction_id`);
CREATE INDEX `idx_deposit_status` ON `deposits` (`status`);
CREATE INDEX `idx_deposit_created` ON `deposits` (`created_at`);
CREATE INDEX `idx_tx_logs` ON `transaction_logs` (`transaction_id`);
CREATE INDEX `idx_event_type` ON `transaction_logs` (`event_type`);
CREATE INDEX `idx_user_balances` ON `user_balances` (`user_id`);
CREATE INDEX `idx_token_balances` ON `user_balances` (`token_id`);
CREATE INDEX `idx_user_chain` ON `user_deposit_addresses` (`user_id`,`chain_id`);
CREATE INDEX `idx_deposit_address` ON `user_deposit_addresses` (`address`);
CREATE INDEX `idx_wallet_addresses` ON `user_deposit_addresses` (`wallet_id`);
CREATE UNIQUE INDEX `withdrawals_withdraw_id_unique` ON `withdrawals` (`withdraw_id`);
CREATE UNIQUE INDEX `withdrawals_transaction_id_unique` ON `withdrawals` (`transaction_id`);
CREATE INDEX `idx_withdrawal_user` ON `withdrawals` (`user_id`);
CREATE INDEX `idx_withdrawal_tx` ON `withdrawals` (`transaction_id`);
CREATE INDEX `idx_withdrawal_status` ON `withdrawals` (`status`);
CREATE INDEX `idx_withdrawal_created` ON `withdrawals` (`created_at`);
CREATE INDEX idx_user_id ON cobo_wallets(user_id);
CREATE INDEX bridge_orders_user_id_idx ON bridge_orders(user_id);
CREATE INDEX bridge_orders_status_idx ON bridge_orders(status);
CREATE INDEX bridge_orders_type_idx ON bridge_orders(type);
CREATE INDEX bridge_orders_created_at_idx ON bridge_orders(created_at);
CREATE INDEX "idx_swap_order_id"  ON "swap_orders" ("order_id");
CREATE INDEX "idx_swap_user"       ON "swap_orders" ("user_id");
CREATE INDEX "idx_swap_type"       ON "swap_orders" ("type");
CREATE INDEX "idx_swap_status"     ON "swap_orders" ("status");
CREATE INDEX "idx_swap_created"    ON "swap_orders" ("created_at");
CREATE INDEX "idx_ledger_event_id"    ON "ledger_events" ("event_id");
CREATE INDEX "idx_ledger_user"        ON "ledger_events" ("user_id");
CREATE INDEX "idx_ledger_type"        ON "ledger_events" ("event_type");
CREATE INDEX "idx_ledger_deposit"     ON "ledger_events" ("deposit_id");
CREATE INDEX "idx_ledger_withdrawal"  ON "ledger_events" ("withdrawal_id");
CREATE INDEX "idx_ledger_created"     ON "ledger_events" ("created_at");
CREATE INDEX "idx_pending_bridge_user"  ON "pending_bridge_summary" ("user_id");
CREATE INDEX "idx_pending_bridge_chain" ON "pending_bridge_summary" ("chain");
CREATE INDEX "idx_pending_bridge_addr"  ON "pending_bridge_summary" ("address");
CREATE INDEX "idx_pending_swap_user" ON "pending_swap_summary" ("user_id");
CREATE INDEX "idx_pending_swap_addr" ON "pending_swap_summary" ("address");
CREATE INDEX "idx_exception_id"      ON "channel_exceptions" ("exception_id");
CREATE INDEX "idx_exception_user"    ON "channel_exceptions" ("user_id");
CREATE INDEX "idx_exception_status"  ON "channel_exceptions" ("status");
CREATE INDEX "idx_exception_type"    ON "channel_exceptions" ("io_type");
CREATE INDEX "idx_exception_created" ON "channel_exceptions" ("created_at");
CREATE INDEX "idx_risk_user_date" ON "risk_limits" ("user_id", "date_key");
CREATE INDEX "idx_risk_blocked"   ON "risk_limits" ("is_blocked");
CREATE INDEX idx_wa_approval_id ON withdrawal_approvals(approval_id);
CREATE INDEX idx_wa_withdraw_id ON withdrawal_approvals(withdraw_id);
CREATE INDEX idx_wa_user_id     ON withdrawal_approvals(user_id);
CREATE INDEX idx_wa_status      ON withdrawal_approvals(status);
CREATE INDEX idx_otp_id    ON otp_verifications(otp_id);
CREATE INDEX idx_otp_user  ON otp_verifications(user_id);
CREATE INDEX idx_otp_token ON otp_verifications(verify_token);
CREATE INDEX idx_cc_channel_id ON channel_configs(channel_id);
CREATE INDEX idx_cc_type       ON channel_configs(channel_type);
CREATE INDEX idx_cc_active     ON channel_configs(is_active);
CREATE INDEX idx_ctc_channel    ON channel_token_configs(channel_id);
CREATE INDEX idx_ctc_chain      ON channel_token_configs(channel_id, chain_id);
CREATE UNIQUE INDEX idx_ctc_uniq ON channel_token_configs(channel_id, chain_id, token_symbol);
CREATE INDEX idx_reconciliation_batch_no   ON reconciliation_batches(batch_no);
CREATE INDEX idx_reconciliation_status     ON reconciliation_batches(status);
CREATE INDEX idx_reconciliation_type       ON reconciliation_batches(type);
CREATE INDEX idx_reconciliation_user       ON reconciliation_batches(user_id);
CREATE INDEX idx_reconciliation_account    ON reconciliation_batches(trade_account_id);
CREATE INDEX idx_user_tx_order_id     ON user_transactions(order_id);
CREATE INDEX idx_user_tx_user_id      ON user_transactions(user_id);
CREATE INDEX idx_user_tx_account      ON user_transactions(trade_account_id);
CREATE INDEX idx_user_tx_type         ON user_transactions(type);
CREATE INDEX idx_user_tx_status       ON user_transactions(status);
CREATE INDEX idx_user_tx_traded_at    ON user_transactions(traded_at);
CREATE INDEX idx_tc_chain       ON token_configs(chain_id);
CREATE INDEX idx_tc_chain_token ON token_configs(chain_id, token_symbol);
CREATE UNIQUE INDEX `idx_dc_compensation_id` ON `deposit_compensations` (`compensation_id`);
CREATE INDEX `idx_dc_user_id` ON `deposit_compensations` (`user_id`);
CREATE INDEX `idx_dc_deposit_id` ON `deposit_compensations` (`deposit_id`);
CREATE INDEX `idx_dc_bridge_order_id` ON `deposit_compensations` (`bridge_order_id`);
CREATE INDEX `idx_dc_swap_order_id` ON `deposit_compensations` (`swap_order_id`);
CREATE INDEX `idx_dc_status` ON `deposit_compensations` (`status`);
CREATE INDEX `idx_dc_created_at` ON `deposit_compensations` (`created_at`);
CREATE UNIQUE INDEX `idx_dfo_fill_order_no` ON `deposit_fill_orders` (`fill_order_no`);
CREATE INDEX `idx_dfo_user_order_no` ON `deposit_fill_orders` (`user_order_no`);
CREATE INDEX `idx_dfo_trade_account_id` ON `deposit_fill_orders` (`trade_account_id`);
CREATE INDEX `idx_dfo_status` ON `deposit_fill_orders` (`status`);
CREATE INDEX `idx_dfo_created_at` ON `deposit_fill_orders` (`created_at`);
CREATE INDEX idx_sf_tx_key   ON safeheron_transactions(tx_key);
CREATE INDEX idx_sf_wallet   ON safeheron_transactions(wallet_id);
CREATE INDEX idx_sf_status   ON safeheron_transactions(status);
CREATE INDEX idx_sf_chain    ON safeheron_transactions(chain_type);
CREATE INDEX idx_partner_id       ON partner_api_keys(partner_id);
CREATE UNIQUE INDEX idx_partner_key_hash ON partner_api_keys(key_hash);
CREATE INDEX idx_rental_address ON tron_energy_rentals(target_address);
CREATE INDEX idx_rental_status  ON tron_energy_rentals(status);
CREATE INDEX idx_rental_expires ON tron_energy_rentals(expires_at);
CREATE INDEX `idx_musd_task_id` ON `musd_tasks` (`task_id`);
CREATE INDEX `idx_musd_task_user` ON `musd_tasks` (`user_id`);
CREATE INDEX `idx_musd_task_type` ON `musd_tasks` (`type`);
CREATE INDEX `idx_musd_task_status` ON `musd_tasks` (`status`);
CREATE INDEX `idx_musd_task_created_at` ON `musd_tasks` (`created_at`);
CREATE INDEX `idx_musd_tx_signature` ON `musd_transactions` (`signature`);
CREATE INDEX `idx_musd_tx_status` ON `musd_transactions` (`status`);
CREATE INDEX `idx_musd_tx_traded_at` ON `musd_transactions` (`traded_at`);
CREATE INDEX `idx_pw_wallet_id` ON `platform_wallets` (`wallet_id`);
CREATE INDEX `idx_pw_type` ON `platform_wallets` (`type`);
CREATE INDEX `idx_pw_chain` ON `platform_wallets` (`chain_id`);
CREATE INDEX `idx_pw_status` ON `platform_wallets` (`status`);
CREATE INDEX `idx_ct_tx_id` ON `collection_transactions` (`tx_id`);
CREATE INDEX `idx_ct_signature` ON `collection_transactions` (`signature`);
CREATE INDEX `idx_ct_tx_hash` ON `collection_transactions` (`tx_hash`);
CREATE INDEX `idx_ct_status` ON `collection_transactions` (`status`);
CREATE INDEX `idx_ct_collected_at` ON `collection_transactions` (`collected_at`);
CREATE INDEX `idx_gt_tx_id` ON `gas_transactions` (`tx_id`);
CREATE INDEX `idx_gt_chain` ON `gas_transactions` (`chain_id`);
CREATE INDEX `idx_gt_type` ON `gas_transactions` (`tx_type`);
CREATE INDEX `idx_gt_status` ON `gas_transactions` (`status`);
CREATE INDEX `idx_gt_traded_at` ON `gas_transactions` (`traded_at`);
CREATE INDEX `idx_ctask_task_id` ON `collection_tasks` (`task_id`);
CREATE INDEX `idx_ctask_chain` ON `collection_tasks` (`chain_id`);
CREATE INDEX `idx_ctask_status` ON `collection_tasks` (`status`);
CREATE INDEX `idx_cs_strategy_id` ON `collection_strategies` (`strategy_id`);
CREATE INDEX `idx_cs_chain` ON `collection_strategies` (`chain_id`);
CREATE INDEX `idx_cs_status` ON `collection_strategies` (`status`);
CREATE UNIQUE INDEX `api_keys_key_hash_unique` ON `api_keys` (`key_hash`);
CREATE INDEX `api_keys_user_idx` ON `api_keys` (`user_id`);
CREATE INDEX `api_keys_hash_idx` ON `api_keys` (`key_hash`);
CREATE INDEX `api_keys_status_idx` ON `api_keys` (`status`);
CREATE INDEX `api_keys_tier_idx` ON `api_keys` (`tier`);
CREATE INDEX `api_keys_expires_idx` ON `api_keys` (`expires_at`);
CREATE UNIQUE INDEX `permissions_name_unique` ON `permissions` (`name`);
CREATE INDEX `permissions_name_idx` ON `permissions` (`name`);
CREATE INDEX `permissions_category_idx` ON `permissions` (`category`);
CREATE INDEX `permissions_tier_idx` ON `permissions` (`tier`);
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);
CREATE INDEX `users_email_idx` ON `users` (`email`);
CREATE INDEX `users_username_idx` ON `users` (`username`);
CREATE INDEX `users_wallet_idx` ON `users` (`wallet_address`);
CREATE INDEX `users_status_idx` ON `users` (`status`);
CREATE INDEX mlp_vault_tx_wallet_idx ON mlp_vault_transactions (wallet_address);
CREATE INDEX mlp_vault_tx_type_idx ON mlp_vault_transactions (tx_type);
CREATE INDEX mlp_vault_tx_status_idx ON mlp_vault_transactions (status);
CREATE INDEX mlp_vault_tx_created_idx ON mlp_vault_transactions (created_at);
CREATE INDEX mlp_vault_tx_sig_idx ON mlp_vault_transactions (signature);
CREATE INDEX mlp_points_wallet_idx ON mlp_points (wallet_address);
CREATE INDEX mlp_pts_rec_wallet_idx ON mlp_points_records (wallet_address);
CREATE INDEX mlp_pts_rec_type_idx ON mlp_points_records (type);
CREATE INDEX mlp_pts_rec_created_idx ON mlp_points_records (created_at);
CREATE INDEX idx_kv_store_expires_at ON kv_store (expires_at)
  WHERE expires_at IS NOT NULL;
CREATE INDEX idx_ctl_task_no  ON chain_task_log (task_no);
CREATE INDEX idx_ctl_user     ON chain_task_log (user_id);
CREATE INDEX idx_ctl_type     ON chain_task_log (task_type);
CREATE INDEX idx_ctl_status   ON chain_task_log (status);
CREATE INDEX idx_ctl_provider ON chain_task_log (sign_provider);
CREATE INDEX idx_ctl_tx_hash  ON chain_task_log (tx_hash);
CREATE INDEX idx_ctl_retry    ON chain_task_log (status, retry_count, next_retry_at);
CREATE INDEX idx_ctl_ref      ON chain_task_log (ref_table, ref_id);
CREATE INDEX `idx_ct_task_id` ON `collection_transactions` (`task_id`);
CREATE UNIQUE INDEX `idx_dwc_chain_contract` ON `deposit_withdraw_config` (`chain_network`, `contract_address`);
CREATE INDEX `idx_dwc_chain` ON `deposit_withdraw_config` (`chain_network`);
CREATE INDEX idx_musddep_trade_acc ON musd_deposit(trade_account_id);
CREATE UNIQUE INDEX idx_musddep_deposit_tx ON musd_deposit(deposit_tx_hash);
CREATE INDEX idx_musddep_status_notified ON musd_deposit(status, notified_at);
CREATE INDEX idx_musddep_sf_txkey ON musd_deposit(safeheron_tx_key);
CREATE INDEX applications_user_idx ON applications (user_id);
CREATE INDEX applications_status_idx ON applications (status);
CREATE INDEX applications_type_idx ON applications (type);
CREATE INDEX applications_submitted_idx ON applications (submitted_at);
CREATE INDEX mlp_tvl_protocol_idx ON mlp_tvl_data (protocol);
CREATE INDEX mlp_tvl_asset_idx ON mlp_tvl_data (asset);
CREATE INDEX mlp_tvl_timestamp_idx ON mlp_tvl_data (timestamp);
CREATE INDEX mlp_tvl_composite_idx ON mlp_tvl_data (protocol, asset, timestamp);
CREATE INDEX mlp_apy_protocol_idx ON mlp_apy_data (protocol);
CREATE INDEX mlp_apy_asset_idx ON mlp_apy_data (asset);
CREATE INDEX mlp_apy_timestamp_idx ON mlp_apy_data (timestamp);
CREATE INDEX mlp_apy_composite_idx ON mlp_apy_data (protocol, asset, timestamp);
CREATE INDEX api_usage_api_key_idx ON api_usage (api_key_id);
CREATE INDEX api_usage_user_idx ON api_usage (user_id);
CREATE INDEX api_usage_timestamp_idx ON api_usage (timestamp);
CREATE INDEX api_usage_date_idx ON api_usage (date);
CREATE INDEX api_usage_endpoint_idx ON api_usage (endpoint);
CREATE INDEX api_usage_status_idx ON api_usage (status_code);
