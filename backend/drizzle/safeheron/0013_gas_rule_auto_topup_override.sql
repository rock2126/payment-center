-- V4.4 fix: auto_topup_enabled (0012) is NOT NULL DEFAULT 0, which silently forced
-- every pre-existing rule row (including the 5 seeded accounts) to "auto top-up off"
-- the moment this migration ran — even when the production env var
-- GAS_WALLET_AUTO_TOPUP_ENABLED=true. Replace it with a nullable override column:
-- NULL = no admin override yet, fall back to the global env flag; true/false = admin
-- explicitly set this account's preference via POST /gas/monitor/auto-topup/save.
ALTER TABLE gas_monitor_rules ADD COLUMN auto_topup_override INTEGER;
