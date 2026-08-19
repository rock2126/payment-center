-- Preserve the business audit memo attached to MUSD platform payouts.
ALTER TABLE musd_transactions ADD COLUMN memo TEXT;