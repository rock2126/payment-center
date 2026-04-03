-- 入金补单表新增 trade_account_address 字段
ALTER TABLE deposit_fill_orders ADD COLUMN trade_account_address TEXT;
