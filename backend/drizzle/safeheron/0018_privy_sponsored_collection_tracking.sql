-- Privy sponsored EVM transactions return an empty chain hash at broadcast time.
-- Persist Privy's transaction identifiers so the receipt reconciler can recover the final hash later.
ALTER TABLE collection_transactions ADD COLUMN provider_tx_id TEXT;
ALTER TABLE collection_transactions ADD COLUMN user_operation_hash TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ct_provider_tx_id
  ON collection_transactions(provider_tx_id)
  WHERE provider_tx_id IS NOT NULL AND provider_tx_id <> '';
