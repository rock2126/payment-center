-- Safeheron D1 Database - Initial Migration
-- Creates all tables for the Safeheron enterprise wallet system

-- ==================== Safeheron 交易记录 ====================
CREATE TABLE IF NOT EXISTS safeheron_transactions (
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
CREATE INDEX IF NOT EXISTS idx_sf_tx_key   ON safeheron_transactions(tx_key);
CREATE INDEX IF NOT EXISTS idx_sf_wallet   ON safeheron_transactions(wallet_id);
CREATE INDEX IF NOT EXISTS idx_sf_status   ON safeheron_transactions(status);
CREATE INDEX IF NOT EXISTS idx_sf_chain    ON safeheron_transactions(chain_type);

-- ==================== MUSD 发放记录 ====================
CREATE TABLE IF NOT EXISTS musd_issuances (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          TEXT NOT NULL,
  deposit_tx_hash  TEXT NOT NULL UNIQUE,
  musd_tx_hash     TEXT,
  amount           TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  created_at       INTEGER NOT NULL,
  confirmed_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_musd_user       ON musd_issuances(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_musd_deposit_tx ON musd_issuances(deposit_tx_hash);
CREATE INDEX IF NOT EXISTS idx_musd_status     ON musd_issuances(status);

-- ==================== 第三方合作伙伴 API Key ====================
CREATE TABLE IF NOT EXISTS partner_api_keys (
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
CREATE INDEX IF NOT EXISTS idx_partner_id       ON partner_api_keys(partner_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_key_hash ON partner_api_keys(key_hash);

-- ==================== Tron Energy 租赁记录 ====================
CREATE TABLE IF NOT EXISTS tron_energy_rentals (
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
CREATE INDEX IF NOT EXISTS idx_rental_address ON tron_energy_rentals(target_address);
CREATE INDEX IF NOT EXISTS idx_rental_status  ON tron_energy_rentals(status);
CREATE INDEX IF NOT EXISTS idx_rental_expires ON tron_energy_rentals(expires_at);

-- ==================== withdrawals 表追加字段（在主 D1 执行）====================
-- NOTE: 以下 ALTER TABLE 需在主 D1（D1_DATABASE / mars-liquid-database）中执行
-- ALTER TABLE withdrawals ADD COLUMN route_type TEXT;
-- ALTER TABLE withdrawals ADD COLUMN musd_reclaim_tx_hash TEXT;
-- ALTER TABLE withdrawals ADD COLUMN chain_out_tx_hash TEXT;
-- ALTER TABLE withdrawals ADD COLUMN musd_reclaim_status TEXT;
-- ALTER TABLE withdrawals ADD COLUMN chain_out_status TEXT;
