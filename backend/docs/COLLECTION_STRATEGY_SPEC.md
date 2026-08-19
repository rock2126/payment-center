# 归集策略（Collection Strategy）完整规格

> 覆盖范围：用户存款地址 → 平台归集金库（LB/LD）的自动化资金归集系统。
> 不包含：入金检测/上账（`deposit-monitor.ts`）、MUSD 发行（`musd-min-gate.ts`）——归集只处理"钱已经上账完，把链上余额划回金库"这一步。

---

## 一、需求描述（原始需求）

链上扫描用户收款地址单币种到账金额 > 归集触发值，放入下一个归集定时任务，以**单链单币种**为批次执行；执行归集后统计单批次归集数量、成功地址、失败地址，若失败则重新回到待归集列表，等待下一次定时归集任务执行；归集任务执行前置判断条件：链上单笔 Gas 费 < 最大可接受 Gas 费值时才执行。

---

## 二、整体流程

```text
                        ┌─────────────────────────┐
   每 5 分钟原生 cron ──▶│  runStrategyDrivenCollection │◀──── trade-solana 每 ~10s 打
   (*/5 * * * *)         │  (collection-executor.ts)   │      /api/admin/fast-tasks/run
                        └─────────────┬────────────┘
                                      │ 读 collection_strategies (status=active)
                                      ▼
                     对每条策略 (chainId, token) 独立判断：
                     1) 是否到执行间隔？(now - lastRunAt >= intervalMinutes)
                     2) Gas 闸门通过？(gasGateOk)
                     3) 原子占位 lastRunAt（防并发重复执行）
                                      │ 全部通过
                                      ▼
                           executeCollection(chainId, token, ...)
                                      │
                     ┌────────────────┼────────────────┐
                     ▼                                  ▼
          查熔断名单（自动路径专用）           建/复用 collection_tasks 行
       loadExcludedAddresses(链,币种)
                     │
                     ▼
          sweepForChain 按 (链, 币种) 路由到具体 sweep 函数：
          ┌──────────┬──────────┬──────────┬──────────┐
          │sweepSolanaUsdc│sweepEvmTokens│sweepTronUsdt│sweepEvmNative│sweepTronNative│
          └──────────┴──────────┴──────────┴──────────┴──────────┘
                     │  每个 sweep 函数内部：
                     │  1. 全量扫活跃地址链上余额（Multicall3 / getMultipleAccounts 批量）
                     │  2. 过滤 excludeAddresses（熔断名单）
                     │  3. balance >= triggerAmount 的才算「funded」
                     │  4. maxWallets 限制单批处理数（按余额降序，优先大额）
                     │  5. 逐个转账，广播后轮询链上回执，得到真实 confirmed/confirmation_failed
                     │  6. 通过 sink() 回调把每笔结果吐给 executeCollection
                     ▼
          写 collection_transactions（逐笔明细）
          回填 collection_tasks（totalWallets/successCount/failCount/totalAmount）
                     │
                     ▼
          applyFailStreakUpdates：成功清零熔断计数；失败自增，达阈值告警
```

**兜底**：若 `collection_strategies` 里一条 active 策略都没有，直接回退到 `runWalletSweep`（老的无条件全量 sweep），避免因策略被误删/误禁用导致资金"悄无声息地停止归集"。

---

## 三、需求 vs 实现对照

| 需求点 | 实现方案 | 状态 |
| --- | --- | --- |
| 链上扫描单币种到账 > 触发值 | `sweepEvmTokens`/`sweepSolanaUsdc`/`sweepTronUsdt`/`sweepEvmNative`/`sweepTronNative` 全量扫活跃地址余额（EVM 用 Multicall3、SOL 用 `getMultipleAccounts` 批量查），`balance >= triggerAmount` 才进 `funded` 列表 | ✅ |
| 按单链单币种批次执行 | `collection_strategies` 表按 `(chainId, token)` 一行一策略，各自独立 `intervalMinutes`（执行间隔）/`maxWalletsPerTask`（单批钱包数上限），`executeCollection` 每次只处理一个策略 | ✅ |
| 统计数量/成功/失败 | `collection_tasks` 落 `totalWallets`/`successCount`/`failCount`/`totalAmount`；`collection_transactions` 逐笔记录谁成功谁失败、txHash、金额、Gas 费 | ✅ |
| 失败地址回到待归集列表，等下次任务 | 每轮策略执行都是全量重扫活跃地址余额；失败地址链上余额没被划走，下一轮自然重新被扫到、重新尝试——效果等价于"重新入队"，非显式队列 | ✅（隐式） |
| 执行前置判断：单笔 Gas 费 < 最大可接受值 | `gasGateOk()` 在建任务前实时查当前链 Gas 成本，与策略配置的 `maxGasFee` 比较，超过则本轮整批暂停不执行 | ✅（四链全覆盖） |

---

## 四、数据模型

### 4.1 `collection_strategies`（归集策略配置）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `strategy_id` | text，唯一 | 策略 ID |
| `name` | text | 策略名称（人话展示用） |
| `chain_id` | text | `SOL` / `ETH` / `BSC` / `TRON` |
| `token` | text | `USDC` / `USDT` / 原生币 `ETH`/`BNB`/`TRX` |
| `trigger_amount` | text | 归集触发阈值（微单位存储）；未超过最高存储值时按此门槛判断 |
| `max_storage_amount` | text\|null | 单地址最高存储值（微单位）；余额超过此值时立即归集，null=不启用立即归集 |
| `collection_mode` | text | `single`（单笔）/ `multi`（多笔），目前都按 `max_wallets_per_task` 批量处理，行为一致 |
| `max_wallets_per_task` | integer | 单次任务最多处理的钱包数 |
| `interval_minutes` | integer | 执行间隔（分钟） |
| `max_gas_fee` | text\|null | 单笔 Gas 费上限（原生单位，如 ETH/SOL/TRX），null=不设闸门 |
| `last_run_at` | integer\|null | 上次执行时间 ms（间隔判断游标，原子占位防并发） |
| `status` | text | `active` / `disabled`；禁用后停止该策略，全部策略禁用时才走全局兜底 |

### 4.2 `collection_tasks`（归集任务）

| 字段 | 说明 |
| --- | --- |
| `task_id` | 任务 ID，格式 `DCRJ` + `yyyymmddHHMM` + 4 位随机 |
| `chain_id` / `token` | 本任务归集的链/币种 |
| `total_wallets` | 本批实际尝试的钱包数（= funded 数，不含被阈值/熔断名单过滤掉的） |
| `total_amount` | 成功归集的总金额（微单位） |
| `success_count` / `fail_count` | 成功/失败笔数 |
| `status` | `pending` / `running` / `completed` |

策略巡检产生的**空轮（0 笔归集）不落任务记录**，避免任务列表被刷屏；手动归集即使 0 笔也保留任务，给管理员反馈。

### 4.3 `collection_transactions`（归集明细）

| 字段 | 说明 |
| --- | --- |
| `tx_id` | 内部交易 ID |
| `task_id` | 所属任务（FK） |
| `trade_account_id` | 用户交易账户 ID |
| `tx_hash` | 链上交易哈希；失败时为 `null` |
| `from_address` / `to_wallet` | 发起地址 / 归集到账金库地址 |
| `amount` | 归集数量（统一按 6 位精度微单位记账，18 位代币/原生币会折算） |
| `gas_fee` | 实付 Gas 费（目前仅原生币 sweep 填充，稳定币 sweep 为 null） |
| `status` | `confirmed`（链上回执确认成功）/ `confirmation_failed`（广播失败或链上 revert） |

**真实性保证（两段式，2026-07-06 起）**：sweep 广播后**立刻**落一条 `on_chain_confirming` 明细（写穿式，不在线等回执），后台对账器（`cron/collection-receipt-reconciler.ts`，挂 fast tick）按链上真实回执把它推进成 `confirmed`/`confirmation_failed` 并回填实付手续费（EVM 取回执 `gasUsed×effectiveGasPrice`、SOL 取 `meta.fee`、TRON 取原生 `gettransactioninfobyid.fee`）。超时无回执（SOL 10min / 其他 30min）保守判失败。所有 `confirmed` 均来自真实回执，不存在"广播成功就记确认"的假成功；同时广播成功的记录**先于任何等待持久化**，执行被截断也不丢账——此前 sweep 内嵌 6~36s 回执轮询，trade-solana 触发的 HTTP tick 被客户端超时断开时 Workers 取消执行，实测连丢两笔 ETH USDT 归集台账（钱到了金库、账查无此单），已修。

### 4.4 `collection_fail_streaks`（失败熔断计数，新增）

| 字段 | 说明 |
| --- | --- |
| `chain_id` / `token` / `address` | 唯一键 |
| `streak` | 连续失败次数，成功一次清零（删行） |
| `last_failed_at` | 最近一次失败时间 |
| `alerted_at` | 达阈值告警的时间（防止每轮重复推送），null=未告警过或已过冷却期 |

---

## 五、分链参数与差异

| 链 | 稳定币函数 | 原生币函数 | 归集目标地址 | 特殊处理 |
| --- | --- | --- | --- | --- |
| SOL | `sweepSolanaUsdc`（USDC/USDT） | 无（faucet 已承担用户侧 SOL gas，通常无需归集用户 SOL 余额） | `LB_LD_SOL_ADDRESS` 或 `sol_collect` 冷钱包 | faucet 作为 fee payer 代付手续费；先走入账管线（`checkWalletDeposits`）避免抢在上账检测之前把币扫走 |
| ETH | `sweepEvmTokens`（USDT/USDC） | `sweepEvmNative`（ETH） | `LB_LD_EVM_ADDRESS` | native gas 不足会先从 faucet 自动补（`fundEvmGas`） |
| BSC | `sweepEvmTokens`（USDT/USDC，chainId 内部标 `BSC_BNB`） | `sweepEvmNative`（BNB） | `LB_LD_EVM_ADDRESS`（与 ETH 共用同一 EVM 地址） | 同 ETH |
| TRON | `sweepTronUsdt`（仅 USDT） | `sweepTronNative`（TRX） | `LB_LD_TRON_ADDRESS`（应用层白名单校验，防配置注入） | 需要先激活账户 + 租 Energy（`tron-energy.service`），成本最高最复杂 |

**竞态保护**：所有稳定币 sweep 在划转前都会先调用 `checkWalletDeposits`（入账检测管线），确保"先发 MUSD 给用户，再归集资金"，避免归集抢跑导致用户资金已被划走但还没拿到对应 MUSD 的静默吞单问题。

---

## 六、Gas 闸门实现细节

| 链 | 估算方式 |
| --- | --- |
| ETH / BSC | 查 `eth_gasPrice`，按 ERC-20 transfer 固定 gas limit（80,000）估算一笔转账的 native 成本 |
| SOL | 查 `getRecentPrioritizationFees` 取中位数优先费，加上 2 签名的 base fee（10,000 lamports），按 SPL transfer ~20,000 CU 估算总成本 |
| TRON | 查链参数 `getEnergyFee`（sun/energy），按无委托能量场景下 TRC-20 transfer 常见能耗上限（130,000 energy）估算最坏成本 |

**闸门粒度**：任务级（批次级）前置检查，不是每笔转账都重新查一次——即批次开始时通过闸门，批次执行期间 Gas 突然飙升不会中途中断已在处理的转账。这是有意的粗粒度设计（避免闸门 RPC 开销拖慢归集吞吐），与需求"执行前置判断"的字面表述一致。

**Fail-open 原则**：任何链的 Gas 查询失败都放行执行，仅打日志警告——闸门是节流优化手段，查询失败不应该阻塞归集主流程导致资金堆积。

---

## 七、失败熔断机制

- **触发条件**：同一 `(chainId, token, address)` 组合连续失败达 3 次
- **熔断效果**：自动路径（策略巡检）在扫描阶段直接过滤掉该地址，不再耗 RPC/Gas 尝试；同时推送一次 Lark 告警
- **冷却恢复**：熔断后 24 小时自动解除，允许再给一次重试机会（问题可能已被人工修复，避免永久拉黑）
- **成功清零**：只要有一次成功归集，该地址的失败计数立即清零（删除熔断记录）
- **手动归集不受限**：管理后台的"手动归集"（管理员点名地址执行）视为明确的重试意图，不查询/不受熔断名单约束，方便管理员在修复问题后立即验证

---

## 八、已知限制（未在本次修复范围内，供后续参考）

1. **BSC 18 位精度代币的 `triggerAmount` 配置目前不生效**：`sweepEvmTokens` 里 `minUnits` 判断逻辑是 `opts.minAmountMicro 存在且 token.decimals===6 时才采用，否则回落硬编码默认值`——BSC 上的 USDT/USDC 是 18 位精度，策略表里配置的 `trigger_amount` 目前被静默忽略，实际生效的是代码里硬编码的 1 个代币。当前生产配置的数值（1000000 微单位 = 1 个代币）恰好与硬编码默认值一致，暂无可见症状，但如果以后要调整 BSC 的触发阈值，改配置表不会生效，需要同时改代码。
2. **Gas 闸门是批次级前置检查，非每笔转账实时检查**：详见第六节，批次内 Gas 突然飙升不会中断已在执行的转账。
3. **SOL 原生币归集未实现**：因 faucet 代付用户侧 SOL gas，用户地址通常不会积累值得归集的 SOL 余额，未纳入本次改造范围。
4. **熔断名单粒度是 (链,币种,地址)**：不区分具体失败原因（签名失败 / 余额不足 gas / RPC 超时等），持续性问题和偶发性问题一视同仁计数。

---

## 九、关键文件索引

| 文件 | 作用 |
| --- | --- |
| `backend/src/cron/collection-executor.ts` | 策略驱动归集主入口：读策略配置、Gas 闸门、失败熔断、建任务/写明细 |
| `backend/src/cron/wallet-sweep.ts` | 各链具体的扫描 + 转账实现（SOL/ETH/BSC/TRON，稳定币 + 原生币） |
| `backend/src/database/privy-schema.ts` | `collectionStrategies`/`collectionTasks`/`collectionTransactions`/`collectionFailStreaks` 表定义 |
| `backend/src/cron/fast-tasks.ts` | 外部 ~5s 触发入口（trade-solana 调用），调用 `runStrategyDrivenCollection` |
| `backend/docs/API_DOC_ASSET_ADMIN.md` §一 | 归集管理相关管理后台 API（待归集列表、手动归集等） |

---

## 十、当前生产策略配置（2026-07-06 快照）

| strategy_id | 链/币种 | 触发阈值 | 单批上限 | 间隔 | Gas 上限 |
| --- | --- | --- | --- | --- | --- |
| CS_ETH_USDC_auto | ETH/USDC | 5 USDC | 100 | 5min | 0.01 ETH |
| CS_ETH_USDT_auto | ETH/USDT | 5 USDT | 100 | 5min | 0.01 ETH |
| CS_BSC_USDC_auto | BSC/USDC | 1 USDC | 30 | 5min | 0.005 BNB |
| CS_BSC_USDT_auto | BSC/USDT | 1 USDT | 30 | 5min | 0.005 BNB |
| CS_1777470814440_dcaca63797ee | SOL/USDC | 5 USDC | 30 | 5min | 0.01 SOL |
| CS_SOL_USDT_auto | SOL/USDT | 5 USDT | 30 | 5min | 0.01 SOL |
| CS_TRON_USDT_auto | TRON/USDT | 5 USDT | 30 | 5min | 5 TRX |

暂无 ETH/BNB/TRX 原生币归集策略行——原生币归集能力已实现并接入调度器，但需要管理员主动新增对应策略行（`chain_id`=ETH/BSC/TRON，`token`=ETH/BNB/TRX）才会开始自动执行。
