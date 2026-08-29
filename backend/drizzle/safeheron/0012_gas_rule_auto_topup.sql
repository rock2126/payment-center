-- V4.4 per-account automatic top-up settings.
ALTER TABLE gas_monitor_rules ADD COLUMN auto_topup_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_monitor_rules ADD COLUMN topup_amount TEXT;