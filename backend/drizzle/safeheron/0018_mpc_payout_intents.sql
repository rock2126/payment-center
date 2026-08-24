-- Exact business intent for Safeheron MPC Sign payouts.
--
-- The row is written before /v1/transactions/mpcsign/create. The API Co-Signer then requires
-- the callback's customerRefId, message bytes, source vault, destination and base-unit amount to
-- match this immutable record before returning APPROVE.
CREATE TABLE IF NOT EXISTS mpc_payout_intents (
  customer_ref_id TEXT PRIMARY KEY,
  tx_key TEXT NOT NULL,
  source_account_key TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  destination_address TEXT NOT NULL,
  mint_address TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  message_mode TEXT NOT NULL CHECK (message_mode IN ('recent', 'durable')),
  message_data_hex TEXT NOT NULL,
  message_sha256 TEXT NOT NULL,
  recent_blockhash TEXT NOT NULL,
  last_valid_block_height INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'submitted', 'signed', 'broadcasting', 'expired',
    'rejected', 'cancelled', 'failed', 'completed'
  )),
  safeheron_tx_key TEXT,
  tx_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mpc_payout_intents_tx_key
  ON mpc_payout_intents(tx_key);
CREATE INDEX IF NOT EXISTS idx_mpc_payout_intents_status
  ON mpc_payout_intents(status, updated_at);
