# 生产 D1 测试数据清理(2026-07-10)

上线前对生产库 `d1-safeheron-database` 做的一次性清理记录。可复用脚本见
[`scripts/cleanup-prod-test-data.sh`](../scripts/cleanup-prod-test-data.sh) +
[`scripts/cleanup-prod-test-data.sql`](../scripts/cleanup-prod-test-data.sql)。

## 背景

在 [`4a95c2a5`](../wrangler.toml) 把 dev/test 环境独立建库之前,三套环境一直共用生产库
`d1-safeheron-database` 做手工测试。同期 swap 通道(`DEPOSIT_SWAP_ENABLED`)长期签名失败,
被某个重试循环反复打,留下大量垃圾行。上线前需要清空这些数据,但不能动真实系统配置表。

## 排查方式

只读查询(`wrangler d1 execute --remote --command`)过一遍全部 53 张表的行数、schema、抽样数据,
关键判断依据:

- `users` 表唯一一行 `id=test-user-001, email=test@marsliquid.com`(2025-10-02 建库 seed),
  `api_keys` 表唯一一行 `id=test-api-key-id, name="Test Key"` —— 明确的种子测试数据。
  这两张表在当前代码里基本是死表:`users` 只被一个 MCP 后台诊断路由查询过,真实用户走
  Privy(`did:privy:...`)/纯数字 user_id,不落 `users` 表。
- `swap_orders` 82,014 行里 82,003 行 `status=failed`(reason 主要是 `signature_failed`);
  `channel_exceptions` 82,414 行全部 `status=open` 未 resolve;`ledger_events` 158万行里
  `withdrawal_failed`(81.2万)+ `withdrawal_initiated`(60.4万)+ `deposit_swap_started`(8.2万)
  三项加起来占了九成以上,跟实际 `withdrawals` 表只有 53 行完全不对应 —— 是重试循环产生的日志噪音,
  不是真实业务量。
- `user_deposit_addresses`(714)、`user_balances`(59)、`musd_transactions`(295) 等表里有几百个
  格式正常的 user_id(Telegram 数字ID / `did:privy:...`),经与团队确认**全部是内部测试产生**,
  不是已上线的真实用户资金。
- `channel_configs` 里混了一条 `channel_id='test-channel-auto', is_active=0` 的假通道配置。
- `partner_api_keys` 只有一条 `trade-solana`(Java trade-core 网关对接key),团队确认是正式在用的
  基础设施凭证,**不是测试数据,保留**。

## 处理结果

**清空(37 张表,共约 177 万行,内部测试 + bug 重试噪音):**

```text
users, api_keys, otp_verifications
user_deposit_addresses, user_balances, user_transactions
cobo_wallets, cobo_addresses
musd_deposit, musd_tasks, musd_transactions
safeheron_transactions, withdrawals, withdrawal_approvals
chain_deposits, chain_task_log, bridge_orders, swap_orders
channel_exceptions, transaction_logs, ledger_events
reconciliation_batches, monitored_wallets
collection_tasks, collection_transactions, collection_fail_streaks
deposit_compensations, deposit_fill_orders, gas_transactions
tron_energy_rentals, hot_wallet_watch
pending_bridge_summary, pending_swap_summary
kv_store, risk_limits, api_usage, applications
```

**删 1 条脏配置,表本身保留:**

```sql
DELETE FROM channel_configs WHERE channel_id = 'test-channel-auto';
```

**完全不动(真实系统配置):**

```text
platform_wallets            -- LB/LD/MUSD 协议金库地址
token_configs                -- 链/币种上下架配置
channel_configs (除上面那 1 条)
channel_token_configs
deposit_withdraw_config
collection_strategies        -- 自动归集策略
partner_api_keys             -- trade-solana 正式对接key
permissions, d1_migrations, sqlite_sequence  -- 系统表
```

## 安全措施

- 执行前用 `wrangler d1 export --remote` 导出了完整备份(约 966MB),存放在
  `.d1-backups/2026-07-10/prod-full-backup-before-test-data-cleanup.sql`
  (已在 `.gitignore` 里排除,不会进 git)。回滚方式:
  `wrangler d1 execute d1-safeheron-database --remote --file <备份文件>`。
- 全程只用 `DELETE FROM`,没有 `DROP TABLE` / `ALTER TABLE`,schema 完全没变。
- 清理后库大小从 757MB 降到 1.22MB。

## 已知遗留问题(未自动处理)

`cobo_wallets` / `cobo_addresses` 里那批测试用户对应的钱包是通过 Cobo API 在 Cobo 平台
**真实创建**出来的托管钱包。清空 D1 记录只是本地不再追踪,Cobo 后台那批孤儿测试钱包本体还在,
不影响上线,但建议后续去 Cobo 后台手动核对清理。

## 坑:清空 kv_store 会让 vault 对账 cron 自动"补账"

清理执行后几分钟,`collection_tasks` / `collection_transactions` / `gas_transactions`
各自多出了 11 条 `source='vaultrecon'` / `tx_id` 前缀 `ct_vaultrecon_` 的记录,时间戳横跨~47小时。

根因:`kv_store` 表就是 `D1KVAdapter`(见 wrangler.toml 顶部注释),不是真的 Cloudflare KV。
清空它连带清掉了 [`src/cron/collection-vault-reconciler.ts`](../src/cron/collection-vault-reconciler.ts)
每分钟跑一次的对账任务用的扫描游标(`reconcile:vault:*`,第88/95-96/162-164/180-184行)。
游标一丢,下一次运行就退回默认回看窗口(EVM 48h / BSC 24h / TRON-SOL 靠签名游标),
在金库地址(`LB_LD_EVM_ADDRESS`/`LB_LD_TRON_ADDRESS`/`LB_LD_SOL_ADDRESS`)链上历史里
重新扫到"确实收到过转账、但 `collection_transactions` 查无记录"的旧交易,判定为漏账,
自动补录回三张表(第255-321行 `backfillMissingCollection`)。**这补的是真实已发生的链上转入,
不是模拟数据,也不会触发新的转账**——纯粹是记账层面的自我修复。

**处理方式**:确认这11条只是历史真实转入的补账记录后,直接 `DELETE FROM` 这三张表即可,
**不要**去清 `kv_store` 里的 `reconcile:vault:*` 游标——游标已经在这次运行里自动推进到
最新区块/签名了,留着不动,后续扫描只会往前走,不会再翻出这批历史记录;反而如果把游标也清了,
下一分钟对账任务会立刻重新触发同样的回看扫描,把这11条原样再插回来,越清越回来。

**如果以后要重跑 `cleanup-prod-test-data.sh`**:它也会清空 `kv_store`,同样会触发这个自动补账。
跑完之后隔几分钟再检查一次 `collection_tasks`/`collection_transactions`/`gas_transactions`,
如果又多了 `vaultrecon` 记录,直接再 `DELETE FROM` 这三张表一次(不用动 KV 游标)就行,
不需要每次都手动排查。

## 复用

以后如果还需要在其它环境(比如不小心又把测试数据写进了某个库)重跑同样的清理:

```bash
npm run db:cleanup-test-data                 # 默认清 d1-safeheron-database,交互确认
./scripts/cleanup-prod-test-data.sh --yes    # 跳过确认(小心用)
./scripts/cleanup-prod-test-data.sh --db d1-safeheron-database-test  # 指定其它库
```

脚本会自动先导出备份到 `.d1-backups/<日期>/`,再执行
[`cleanup-prod-test-data.sql`](../scripts/cleanup-prod-test-data.sql),最后抽查几张表核对结果。
