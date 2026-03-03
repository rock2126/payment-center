-- Migration 0006: token_configs 币种配置表
-- 对应 tokenConfig/list|detail|save|update|updateStatus 接口

CREATE TABLE IF NOT EXISTS token_configs (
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
);

CREATE INDEX IF NOT EXISTS idx_tc_chain       ON token_configs(chain_id);
CREATE INDEX IF NOT EXISTS idx_tc_chain_token ON token_configs(chain_id, token_symbol);

-- Seed: 常用币种
INSERT INTO token_configs (chain_id, token_symbol, contract_address, contract_decimals, display_decimals, min_deposit_amount, min_withdrawal_amount, max_withdrawal_amount, withdrawal_fee_rate, withdrawal_enabled, deposit_enabled, created_at, updated_at) VALUES
  ('SOL',  'USDC', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 6,  2, '10',  '10',  '0', '0.1', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('SOL',  'USDT', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 6,  2, '10',  '10',  '0', '0.1', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('ETH',  'USDT', '0xdAC17F958D2ee523a2206206994597C13D831ec7', 6,  2, '20',  '20',  '0', '0.2', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('ETH',  'USDC', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6,  2, '20',  '20',  '0', '0.2', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('TRON', 'USDT', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',          6,  2, '10',  '10',  '0', '0.1', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('TRON', 'USDC', 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',           6,  2, '10',  '10',  '0', '0.1', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('BSC',  'USDT', '0x55d398326f99059fF775485246999027B3197955', 18, 2, '20',  '20',  '0', '0.2', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('BSC',  'USDC', '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 18, 2, '20',  '20',  '0', '0.2', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('ARB',  'USDT', '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6,  2, '20',  '20',  '0', '0.2', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000),
  ('ARB',  'USDC', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6,  2, '20',  '20',  '0', '0.2', 1, 1, unixepoch('now')*1000, unixepoch('now')*1000);
