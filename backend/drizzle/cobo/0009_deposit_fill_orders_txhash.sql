-- 入金补单表新增 tx_hash 和 is_collected 字段
ALTER TABLE deposit_fill_orders ADD COLUMN tx_hash TEXT;
ALTER TABLE deposit_fill_orders ADD COLUMN is_collected INTEGER DEFAULT 0;
