-- V4.4 回归确认：同一规范化 (chain_id, token) 全生命周期只能有一条策略，
-- disabled 历史策略也占用组合；如需更换配置，应更新/重新启用原策略，不创建重复行。
--
-- 发布前置检查（必须返回 0 行；若有结果先人工合并重复策略）：
-- SELECT CASE WHEN UPPER(chain_id) IN ('BSC','BSC_BNB','BNB') THEN 'BSC' ELSE UPPER(chain_id) END AS normalized_chain,
--        UPPER(token) AS normalized_token, COUNT(*) AS duplicate_count
-- FROM collection_strategies
-- GROUP BY normalized_chain, normalized_token
-- HAVING COUNT(*) > 1;

DROP INDEX IF EXISTS idx_cs_chain_token_unique;
CREATE UNIQUE INDEX idx_cs_chain_token_unique ON collection_strategies(
  CASE WHEN UPPER(chain_id) IN ('BSC','BSC_BNB','BNB') THEN 'BSC' ELSE UPPER(chain_id) END,
  UPPER(token)
);
