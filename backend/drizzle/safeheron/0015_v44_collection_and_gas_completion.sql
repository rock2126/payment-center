-- V4.4 归集/Gas 完整实现增量字段。
-- 最高存储值巡检必须与常规归集间隔使用独立游标，否则每分钟巡检会不断推进
-- last_run_at，导致常规归集永远不到期，或错误地每分钟归集全部超过 trigger 的地址。
ALTER TABLE collection_strategies ADD COLUMN last_immediate_scan_at INTEGER;

-- V4.4 将旧版 3 分钟默认策略统一迁移为一天一次；管理端后续仍可显式调整间隔。
UPDATE collection_strategies SET interval_minutes = 1440 WHERE interval_minutes = 3;

-- 百分比阈值必须有明确额度分母；不在代码里伪造供应商额度。
ALTER TABLE gas_monitor_rules ADD COLUMN quota_amount TEXT;

-- TronSave 是 CatFee 的备用能量供应商，同样纳入 P1/P2 和自动补水配置。
INSERT OR IGNORE INTO gas_monitor_rules
  (account_key, account_name, provider, coin_key, p1_threshold, p1_operator, p1_interval_minutes,
   p2_threshold, p2_operator, p2_interval_minutes, responsible, enabled, last_updated_at)
VALUES
  ('tronsave', 'TronSave', 'TronSave', 'TRX', '50', 'lte', 20,
   '100', 'lte', 60, 'ops.chen@mullet', 1, strftime('%s','now') * 1000);

ALTER TABLE gas_transactions ADD COLUMN provider TEXT NOT NULL DEFAULT 'unknown';
CREATE INDEX IF NOT EXISTS idx_gt_provider ON gas_transactions(provider);

CREATE TABLE gas_reconciliation_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  recon_date TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_tx_key TEXT NOT NULL,
  tx_hash TEXT,
  chain_id TEXT,
  gas_currency TEXT,
  bill_amount TEXT NOT NULL DEFAULT '0',
  onchain_amount TEXT,
  fx_rate_usd TEXT,
  bill_value_usd TEXT,
  onchain_value_usd TEXT,
  difference_usd TEXT,
  status TEXT NOT NULL,
  details TEXT,
  reconciled_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_grr_provider_tx ON gas_reconciliation_records(provider, provider_tx_key);
CREATE INDEX idx_grr_date_provider ON gas_reconciliation_records(recon_date, provider);
CREATE INDEX idx_grr_status ON gas_reconciliation_records(status);

CREATE TABLE gas_reconciliation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  recon_date TEXT NOT NULL,
  provider TEXT NOT NULL,
  record_count INTEGER NOT NULL DEFAULT 0,
  matched_count INTEGER NOT NULL DEFAULT 0,
  mismatch_count INTEGER NOT NULL DEFAULT 0,
  bill_value_usd TEXT NOT NULL DEFAULT '0',
  onchain_value_usd TEXT NOT NULL DEFAULT '0',
  difference_usd TEXT NOT NULL DEFAULT '0',
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_grrun_date_provider ON gas_reconciliation_runs(recon_date, provider);
CREATE INDEX idx_grrun_status ON gas_reconciliation_runs(status);
