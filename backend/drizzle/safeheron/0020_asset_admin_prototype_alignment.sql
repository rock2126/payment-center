ALTER TABLE gas_monitor_rules ADD COLUMN updated_by TEXT;
ALTER TABLE gas_topup_records ADD COLUMN tx_key TEXT;
ALTER TABLE gas_topup_records ADD COLUMN from_account_name TEXT;
