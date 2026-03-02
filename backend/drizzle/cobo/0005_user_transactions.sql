-- Migration: 0005_user_transactions
-- 用户资产-交易明细表

CREATE TABLE IF NOT EXISTS user_transactions (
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

CREATE INDEX IF NOT EXISTS idx_user_tx_order_id     ON user_transactions(order_id);
CREATE INDEX IF NOT EXISTS idx_user_tx_user_id      ON user_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_tx_account      ON user_transactions(trade_account_id);
CREATE INDEX IF NOT EXISTS idx_user_tx_type         ON user_transactions(type);
CREATE INDEX IF NOT EXISTS idx_user_tx_status       ON user_transactions(status);
CREATE INDEX IF NOT EXISTS idx_user_tx_traded_at    ON user_transactions(traded_at);

-- Seed data matching UI screenshots (User ID234, 12 rows shown on page 8/8)
DELETE FROM user_transactions;

INSERT INTO user_transactions
  (order_id, tx_hash, user_id, trade_account_id, wallet_address, type, from_address, to_address, amount, status, traded_at, created_at, updated_at)
VALUES
  ('ORDER001','TxHash1', 'ID234','ACC-ID234','0x12345...345678','open_position',  '0x12345...345678','0x4f21...3dgew1', '-413.2341',   'pending_packing',                1730440500000, 1730440500000, 1730440500000),
  ('ORDER002','TxHash2', 'ID234','ACC-ID234','0x12345...345678','close_position', '0x12345...345678','0x4f21...3dgew1', '-3313.2341',  'packing_success',                1734997560000, 1734997560000, 1734997560000),
  ('ORDER003','TxHash3', 'ID234','ACC-ID234','0x12345...345678','deposit',        '0x12345...345678','0x4f21...3dgew1', '+3000.113',   'on_chain_confirming',            1735784520000, 1735784520000, 1735784520000),
  ('ORDER004','TxHash4', 'ID234','ACC-ID234','0x12345...345678','transfer',       '0x12345...345678','0x4f21...3dgew1', '-3141.3413',  'confirmed',                      1746516840000, 1746516840000, 1746516840000),
  ('ORDER005','TxHash5', 'ID234','ACC-ID234','0x12345...345678','withdrawal',     '0x12345...345678','0x4f21...3dgew1', '-1500.4121',  'confirmed',                      1752018660000, 1752018660000, 1752018660000),
  ('ORDER006','TxHash6', 'ID234','ACC-ID234','0x12345...345678','open_position',  '0x12345...345678','0x4f21...3dgew1', '-23021.2341', 'packing_success',                1734169740000, 1734169740000, 1734169740000),
  ('ORDER007','TxHash7', 'ID234','ACC-ID234','0x12345...345678','close_position', '0x12345...345678','0x4f21...3dgew1', '+23451.2341', 'confirmed',                      1739409000000, 1739409000000, 1739409000000),
  ('ORDER008','TxHash8', 'ID234','ACC-ID234','0x12345...345678','deposit',        '0x12345...345678','0x4f21...3dgew1', '+2000.00',    'confirmed',                      1750789200000, 1750789200000, 1750789200000),
  ('ORDER009','TxHash9', 'ID234','ACC-ID234','0x12345...345678','transfer',       '0x12345...345678','0x4f21...3dgew1', '+1800.20',    'confirmed',                      1749736500000, 1749736500000, 1749736500000),
  ('ORDER010','TxHash10','ID234','ACC-ID234','0x12345...345678','withdrawal',     '0x12345...345678','0x4f21...3dgew1', '-234.00',     'confirmed',                      1728302160000, 1728302160000, 1728302160000),
  ('ORDER011','TxHash11','ID234','ACC-ID234','0x12345...345678','open_position',  '0x12345...345678','0x4f21...3dgew1', '-1452.31',    'confirmed',                      1758610620000, 1758610620000, 1758610620000),
  ('ORDER012','TxHash12','ID234','ACC-ID234','0x12345...345678','close_position', '0x12345...345678','0x4f21...3dgew1', '+2451.1245',  'confirmed',                      1756041780000, 1756041780000, 1756041780000);
