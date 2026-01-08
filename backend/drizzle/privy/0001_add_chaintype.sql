-- Add chainType and publicKey fields to privy_wallets table
ALTER TABLE privy_wallets 
ADD COLUMN privy_wallet_id TEXT,
ADD COLUMN chain_type TEXT,
ADD COLUMN public_key TEXT;

-- Create index on chain_type for faster queries
CREATE INDEX IF NOT EXISTS idx_chain_type ON privy_wallets(chain_type);
