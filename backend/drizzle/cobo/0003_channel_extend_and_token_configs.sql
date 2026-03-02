-- ================================================================
-- Migration: add remaining channel_configs fields +
--            create channel_token_configs table
-- Target: d1-cobo-database
-- ================================================================

-- 1. Extend channel_configs with 费率/其它 tab fields
ALTER TABLE channel_configs ADD COLUMN api_key                  TEXT    DEFAULT '';      -- API Key（密文）
ALTER TABLE channel_configs ADD COLUMN slippage_mode            TEXT    DEFAULT 'auto';  -- auto | fixed
ALTER TABLE channel_configs ADD COLUMN slippage_value           TEXT    DEFAULT '0';     -- fixed slippage %
ALTER TABLE channel_configs ADD COLUMN supports_atomic          INTEGER NOT NULL DEFAULT 1; -- 是否支持原子交易
ALTER TABLE channel_configs ADD COLUMN supports_auto_refund     INTEGER NOT NULL DEFAULT 1; -- 是否支持自动回退
ALTER TABLE channel_configs ADD COLUMN supports_manual_recovery INTEGER NOT NULL DEFAULT 1; -- 是否支持人工捞回
ALTER TABLE channel_configs ADD COLUMN order_validity_seconds   INTEGER DEFAULT NULL;    -- 订单有效时长(s)
ALTER TABLE channel_configs ADD COLUMN timeout_cancel_seconds   INTEGER DEFAULT NULL;    -- 超时未完成取消(s)

-- 2. Create channel_token_configs (链和币种 tab)
CREATE TABLE IF NOT EXISTS channel_token_configs (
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

CREATE INDEX IF NOT EXISTS idx_ctc_channel    ON channel_token_configs(channel_id);
CREATE INDEX IF NOT EXISTS idx_ctc_chain      ON channel_token_configs(channel_id, chain_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ctc_uniq ON channel_token_configs(channel_id, chain_id, token_symbol);
