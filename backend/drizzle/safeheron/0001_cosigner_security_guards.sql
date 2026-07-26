-- Safeheron Co-Signer 安全闸门补表（2026-07-26 审计整改）
--
-- 应用方式（本项目 D1 迁移一直是手工执行，无 d1 migrate 脚本）：
--   npx wrangler d1 execute d1-safeheron-database --remote --env='' --file=./drizzle/safeheron/0001_cosigner_security_guards.sql
--   npx wrangler d1 execute d1-safeheron-database --remote --env=test --file=./drizzle/safeheron/0001_cosigner_security_guards.sql
-- 全部语句都是 IF NOT EXISTS，可重复执行。
-- 代码侧（cosigner.ts / client.ts）另有 "no such table" 就地补建兜底，
-- 忘跑本迁移不会导致回调全量 fail-closed 拒绝，但仍应正式执行一次。
--
-- 1) cosigner_spend_ledger — Co-Signer 每小时累计支出明细账（USD）
--    以前累计放在模块级 Map（内存），Cloudflare 每个 isolate 各自一份且不断回收，
--    $100k/小时上限从未生效。改为 D1 明细账：
--      · 主键 approval_id ⇒ 同一 approvalId 的重复回调不会二次累加（Co-Signer 会反复回调）
--      · 「先占额度再放行」：同一个 batch（隐式事务）里 INSERT 后立刻 SUM 回读
--      · 按 (account_key, hour_bucket) 聚合，hour_bucket = floor(unix_ms / 3600000)
CREATE TABLE IF NOT EXISTS cosigner_spend_ledger (
  approval_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  hour_bucket INTEGER NOT NULL,
  amount_usd REAL NOT NULL,
  wallet_tag TEXT,
  created_at INTEGER NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_cosigner_spend_bucket ON cosigner_spend_ledger (account_key, hour_bucket);--> statement-breakpoint

-- 2) safeheron_callback_seen — 回调重放拦截 + Co-Signer 决定缓存
--    webhook 路径：sig_digest = SHA-256(sig)，处理前占位（decision IS NULL）、
--                  成功后置 'processed'、失败释放 ⇒ 重放不会二次触发 handleDeposit 归集。
--    cosigner 路径：主键用逻辑键 `cosigner:{approvalId}`，decision 存 APPROVE/REJECT ⇒
--                  同一审批的重复回调复用同一决定（不重复评估、不重复占额度、不误拒重试）。
CREATE TABLE IF NOT EXISTS safeheron_callback_seen (
  sig_digest TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT,
  decision TEXT,
  seen_at INTEGER NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sf_callback_seen_at ON safeheron_callback_seen (seen_at);
