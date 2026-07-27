-- MPC Sign 发放槽位游标（platform-payout.ts payoutMusdWithMemoMpcSign）
--
-- 应用方式（本项目 D1 迁移一直是手工执行，无 d1 migrate 脚本）：
--   npx wrangler d1 execute d1-safeheron-database      --remote --env=''    --file=./drizzle/safeheron/0003_mpc_payout_slot_cursor.sql
--   npx wrangler d1 execute d1-safeheron-database-test --remote --env=test  --file=./drizzle/safeheron/0003_mpc_payout_slot_cursor.sql
-- IF NOT EXISTS，可重复执行；代码侧另有 "no such table" 就地补建兜底。
--
-- next_slot：下一个值得尝试的槽位，只越过审批拒绝等终态槽（从未产生签名）。
-- rejected_streak：连续被审批拒绝的熔断计数（上限见代码 REJECT_STREAK_CAP）；
--   修复审批策略后 UPDATE ... SET rejected_streak = 0 WHERE tx_key = '<txKey>' 恢复。
-- 发放成功落地后整行删除。
CREATE TABLE IF NOT EXISTS mpc_payout_slot_cursor (
  tx_key TEXT PRIMARY KEY,
  next_slot INTEGER NOT NULL DEFAULT 1,
  rejected_streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
