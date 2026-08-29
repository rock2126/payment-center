-- V4.4 backend contract completion: diagnostic, account drill-down and audit fields.
-- Existing rows remain valid; all columns are nullable for backwards-compatible rollout.
ALTER TABLE collection_transactions ADD COLUMN err_code TEXT;
ALTER TABLE collection_transactions ADD COLUMN err_msg TEXT;

ALTER TABLE gas_transactions ADD COLUMN account_key TEXT;
ALTER TABLE gas_transactions ADD COLUMN account_name TEXT;
CREATE INDEX IF NOT EXISTS idx_gt_account_key ON gas_transactions(account_key);

ALTER TABLE collection_strategies ADD COLUMN note TEXT;
ALTER TABLE collection_strategies ADD COLUMN updated_by TEXT;
-- Deployment preflight (must return no rows):
-- SELECT CASE WHEN UPPER(chain_id) IN ('BSC','BSC_BNB','BNB') THEN 'BSC' ELSE UPPER(chain_id) END AS normalized_chain,
--        UPPER(token) AS normalized_token, COUNT(*) AS duplicate_count
-- FROM collection_strategies GROUP BY normalized_chain, normalized_token HAVING COUNT(*) > 1;
-- The expression index treats historical BSC_BNB/BNB aliases as canonical BSC without rewriting audit history.
-- Only active strategies participate in the invariant: disabled historical strategies
-- may coexist, while at most one enabled strategy can own a chain+token pair.
CREATE UNIQUE INDEX IF NOT EXISTS idx_cs_chain_token_unique ON collection_strategies(
  CASE WHEN UPPER(chain_id) IN ('BSC','BSC_BNB','BNB') THEN 'BSC' ELSE UPPER(chain_id) END,
  UPPER(token)
) WHERE status = 'active';

ALTER TABLE musd_transactions ADD COLUMN trade_account_id TEXT;
ALTER TABLE musd_transactions ADD COLUMN related_order_id TEXT;
CREATE INDEX IF NOT EXISTS idx_musd_tx_trade_account ON musd_transactions(trade_account_id);
