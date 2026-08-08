-- Persist the original source-chain recipient for lightweight confirmation tracking.
-- Apply before deploying code that selects chain_deposits.source_to_address.
ALTER TABLE chain_deposits ADD COLUMN source_to_address TEXT;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS deposit_confirmation_leases (
	lock_id TEXT PRIMARY KEY,
	token TEXT NOT NULL,
	expires_at INTEGER NOT NULL
);