-- V4.4 Gas monitoring rules, alert history, top-up audit and provider daily spend.
CREATE TABLE gas_monitor_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  account_key TEXT NOT NULL,
  account_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  coin_key TEXT NOT NULL,
  p1_threshold TEXT,
  p1_operator TEXT NOT NULL DEFAULT 'lte',
  p1_interval_minutes INTEGER NOT NULL DEFAULT 30,
  p2_threshold TEXT,
  p2_operator TEXT NOT NULL DEFAULT 'lte',
  p2_interval_minutes INTEGER NOT NULL DEFAULT 120,
  responsible TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gmr_account_coin ON gas_monitor_rules(account_key, coin_key);
CREATE INDEX idx_gmr_provider ON gas_monitor_rules(provider);

CREATE TABLE gas_monitor_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  account_key TEXT NOT NULL,
  account_name TEXT NOT NULL,
  coin_key TEXT NOT NULL,
  level TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  recovered_at INTEGER,
  duration_seconds INTEGER,
  condition TEXT NOT NULL,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  lark_notified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_gma_account_coin_status ON gas_monitor_alerts(account_key, coin_key, status);
CREATE INDEX idx_gma_triggered_at ON gas_monitor_alerts(triggered_at);

CREATE TABLE gas_topup_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  account_key TEXT NOT NULL,
  account_name TEXT NOT NULL,
  coin_key TEXT NOT NULL,
  amount TEXT NOT NULL,
  operator TEXT NOT NULL,
  method TEXT NOT NULL,
  note TEXT,
  tx_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_gtr_created_at ON gas_topup_records(created_at);
CREATE INDEX idx_gtr_account_coin ON gas_topup_records(account_key, coin_key);

CREATE TABLE gas_provider_daily_spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  provider TEXT NOT NULL,
  spend_date TEXT NOT NULL,
  amount_usd TEXT NOT NULL DEFAULT '0',
  source TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gpds_provider_date ON gas_provider_daily_spend(provider, spend_date);
CREATE INDEX idx_gpds_date ON gas_provider_daily_spend(spend_date);

-- Default V4.4 operational rules from the prototype. These rows are only
-- thresholds; the existing monitor still owns whether a transfer is allowed.
INSERT OR IGNORE INTO gas_monitor_rules
  (account_key, account_name, provider, coin_key, p1_threshold, p1_operator, p1_interval_minutes, p2_threshold, p2_operator, p2_interval_minutes, responsible, enabled, last_updated_at)
VALUES
  ('privy-gas-sponsorship', 'Privy Gas Sponsorship', 'Privy', 'USD', '90', 'gte_percent', 30, '75', 'gte_percent', 120, 'ops.chen@mullet', 1, strftime('%s','now') * 1000),
  ('safeheron-gas-service', 'Safeheron Gas Service', 'Safeheron', 'USDT', '100', 'lte', 30, '200', 'lte', 180, 'finance.wu@mullet,ops.chen@mullet', 1, strftime('%s','now') * 1000),
  ('safeheron-gas-wallet', 'Safeheron Gas Wallet', 'Safeheron', 'TRX', '800', 'lte', 15, '1500', 'lte', 60, 'dev.liu@mullet', 1, strftime('%s','now') * 1000),
  ('safeheron-activation-gas-wallet', 'Safeheron Activation Gas Wallet', 'Safeheron', 'TRX', '300', 'lte', 15, '600', 'lte', 60, 'dev.liu@mullet', 1, strftime('%s','now') * 1000),
  ('catfee', 'Catfee', 'CatFee', 'TRX', '650', 'lte', 20, '1300', 'lte', 60, 'ops.chen@mullet', 1, strftime('%s','now') * 1000);