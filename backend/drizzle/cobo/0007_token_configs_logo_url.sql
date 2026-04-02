-- Migration 0007: 为 token_configs 增加 logo_url 字段

ALTER TABLE token_configs ADD COLUMN logo_url TEXT NOT NULL DEFAULT '';

-- 填充已知币种图标 URL
-- USDC（所有链）
UPDATE token_configs SET logo_url = 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png'
WHERE token_symbol = 'USDC';

-- USDT（所有链）
UPDATE token_configs SET logo_url = 'https://assets.coingecko.com/coins/images/325/standard/tether.png'
WHERE token_symbol = 'USDT';
