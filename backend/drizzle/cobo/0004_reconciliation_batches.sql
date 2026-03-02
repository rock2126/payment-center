-- Migration: 0004_reconciliation_batches
-- 对账-出入金对账批次表

CREATE TABLE IF NOT EXISTS reconciliation_batches (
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
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_batch_no   ON reconciliation_batches(batch_no);
CREATE INDEX IF NOT EXISTS idx_reconciliation_status     ON reconciliation_batches(status);
CREATE INDEX IF NOT EXISTS idx_reconciliation_type       ON reconciliation_batches(type);
CREATE INDEX IF NOT EXISTS idx_reconciliation_user       ON reconciliation_batches(user_id);
CREATE INDEX IF NOT EXISTS idx_reconciliation_account    ON reconciliation_batches(trade_account_id);

-- Seed data matching the UI screenshots (page 4/8 shown, batches 20231001-20231012)
DELETE FROM reconciliation_batches;

INSERT INTO reconciliation_batches
  (batch_no, type, executed_at, batch_tx_total, onchain_tx_total, difference, difference_count, status, closed_at, created_at, updated_at)
VALUES
  ('20231001', 'withdrawal', 1740697200000, '1453335000000', '1777459410000', '324124410000', 14, 'comparing',           NULL,            1740697200000, 1740697200000),
  ('20231002', 'deposit',    1740610800000, '432434130000',  '473847740000',  '41413610000',  20, 'difference_pending',  NULL,            1740610800000, 1740610800000),
  ('20231003', 'withdrawal', 1740524400000, '864234140000',  NULL,            '624145200000', 19, 'auto_fixing',         NULL,            1740524400000, 1740524400000),
  ('20231004', 'deposit',    1740438000000, NULL,            NULL,            '0',             0, 'closed',              1740438000000,   1740438000000, 1740438000000),
  ('20231005', 'withdrawal', 1740351600000, NULL,            NULL,            '641445200000', 10, 'difference_pending',  NULL,            1740351600000, 1740351600000),
  ('20231006', 'deposit',    1740265200000, NULL,            NULL,            '52431000000',   2, 'difference_pending',  NULL,            1740265200000, 1740265200000),
  ('20231007', 'withdrawal', 1740178800000, '324123440000',  '324123440000',  '0',             0, 'closed',              1740178800000,   1740178800000, 1740178800000),
  ('20231008', 'deposit',    1740092400000, '324123440000',  '324123440000',  '0',             0, 'closed',              1740092400000,   1740092400000, 1740092400000),
  ('20231009', 'withdrawal', 1740006000000, '324123440000',  '324123440000',  '0',             0, 'closed',              1740006000000,   1740006000000, 1740006000000),
  ('20231010', 'deposit',    1739919600000, '324123440000',  '324123440000',  '0',             0, 'closed',              1739919600000,   1739919600000, 1739919600000),
  ('20231011', 'withdrawal', 1739833200000, '324123440000',  '324123440000',  '0',             0, 'closed',              1739833200000,   1739833200000, 1739833200000),
  ('20231012', 'deposit',    1739746800000, '3248123440000', '3848123440000', '345634500000',  7, 'closed',              1739746800000,   1739746800000, 1739746800000);
