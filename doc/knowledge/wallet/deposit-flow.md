---
title: 入金（充值）完整链路
module: wallet
type: concept
updated: 2026-06-23
tags:
  - deposit
  - wallet-recharge
  - musd
  - privy
  - trade-core
sources:
  - docs/资金链路完整文档.md
  - mpx-trade/交易上链对接文档.md
  - backend/src/routes/deposit-monitor.ts
  - backend/src/api/privy.api.ts
  - backend/src/services/cobo/transaction.service.ts
  - backend/src/index.ts
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/task/PrivyDepositPollingTask.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/service/impl/PrivyTransactionServiceImpl.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/service/impl/TradeCoreCallbackServiceImpl.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/service/impl/CfWorkersApiServiceImpl.java
  - mpx-trade/trade-service-api/trade-solana-api/src/main/java/org/trade/solana/feign/ITradeCoreClient.java
  - mpx-trade/trade-service-api/trade-solana-api/src/main/java/org/trade/solana/vo/callback/WalletRechargeDTO.java
---

## 概述

入金链路跨越 **链 → backend Worker → trade-solana → trade-core** 四层：

1. 用户向 **Privy 子地址**转入 USDT/USDC（Solana / EVM / TRON 多链）
2. Worker 检测余额增量，按链/币种分支处理，发放等额 **MUSD**（SPL Transfer），归集 USDC 到冷/池子钱包
3. 处理完成后写入 D1 **`deposits`** 表（`status=completed`）
4. **trade-solana** 每 30s 轮询 `GET /api/v1/deposits/pending`，幂等写入本地记录后 Feign 回调 trade-core
5. **trade-core** 通过 `POST /feign/client/solana/wallet-recharge` 增加用户**业务余额**

> **与上链队列分离**：链上充值**不经过** `trade_solana_sync`。出金/成交/划转才走 sync 表 + `recordStatusReturn`。充值专用回调为 **`walletRecharge`**。

## 参与方一览

| 参与方 | 角色 | 与本流程的交互 |
|--------|------|----------------|
| **用户** | 外部转账方 | 向 Privy 子地址转入 USDT/USDC |
| **mullet-frontend** | Web 客户端 | 打开充值页 → 标记热钱包；展示业务余额（trade-core） |
| **链 RPC** | TRON / EVM / Solana | Worker 查余额、解析 tx signature |
| **backend Worker** | 链上执行层 | 检测充值、发 MUSD、归集、写 D1 |
| **Privy** | MPC 签名 | 用户子地址；`consolidateUsdc` 归集时 Privy 签 |
| **Safeheron** | MPC 托管 | `musd_manager` 发 MUSD；温钱包回落路径 |
| **Jupiter / DeBridge** | 第三方协议 | 非 USDC / 非 Solana 的 swap、跨链桥（中间态） |
| **D1 + KV** | Worker 存储 | `deposits` 表、余额基线、热钱包、防重 |
| **trade-solana** | Java 搬运工 | 轮询 pending、本地幂等、Feign 回调 |
| **Redis（Java）** | 游标/缓存 | `PRIVY_DEPOSIT_POLL_TIME`、`PRIVY_ACTIVE_WALLETS` |
| **trade-core** | 业务账本（外部） | 接收 `wallet-recharge`，加业务余额 |

## 流程图（各方交互）

> LLM Wiki / 纯 Markdown 阅读器**不渲染 Mermaid**，以下使用 ASCII 时序图与拓扑图，可直接显示。

### 图 1 — 全链路各方交互（Solana USDC 直充）

```
  mullet-frontend          backend Worker           trade-solana              trade-core
        │                        │                       │                        │
  [预备]│                        │                       │                        │
        │── POST 标记热钱包 ──────►│                       │                        │
        │   deposit:hot:*        │── write KV ──►        │                        │
        │                        │                       │                        │
  用户 ─┼── 链上转账 USDC ──► Solana RPC                 │                        │
        │                        │                       │                        │
  [T1]  │                        │◄── cron */1 ──        │                        │
        │                        │── 读 KV deposit:hot   │                        │
        │                        │── RPC 查余额 vs 基线  │                        │
        │                        │── 解析 txHash         │                        │
        │                        │                       │                        │
  [T2]  │                        │── Safeheron ──► 发 MUSD 到用户子地址            │
        │                        │── Privy 签 ──► 归集 USDC 到冷钱包               │
        │                        │                       │                        │
  [T3]  │                        │── INSERT D1.deposits (completed)              │
        │                        │── ledger 事件         │                        │
        │                        │                       │                        │
  [T4]  │                        │◄── GET /deposits/pending ──│ @Scheduled 30s   │
        │                        │── 返回 deposits[] ────►│                       │
        │                        │                       │── Redis 读游标/地址    │
        │                        │                       │                        │
  [T5]  │                        │                       │── MySQL privy_tx 幂等  │
        │                        │                       │── Feign walletRecharge │
        │                        │                       │───────────────────────►│
        │                        │                       │  POST /feign/client/  │
        │                        │                       │  solana/wallet-recharge│
        │                        │                       │                        │── 业务余额 +amount
        │                        │                       │                        │
  [T6]  │── 查余额 API ─────────────────────────────────────────────────────────►│
        │◄── 余额已更新 ──────────────────────────────────────────────────────────│
        │                        │                       │                        │
  [T7]  │                        │◄── cron */5 wallet-sweep 兜底归集残留 USDC      │
```

### 图 2 — Java 轮询与 wallet-recharge（逐步）

```
PrivyDepositPollingTask          PrivyTransactionService        CfWorkersApi          Worker D1          trade-core
        │                                  │                         │                  │                  │
  (1)   │── getActiveWalletAddresses() ───►│                         │                  │                  │
        │                                  │── Redis ACTIVE_WALLETS  │                  │                  │
        │                                  │ (miss) GET addresses/all│─────────────────►│ userDepositAddrs │
        │                                  │                         │                  │                  │
  (2)   │── getLastDepositPollTime() ─────►│── Redis POLL_TIME       │                  │                  │
        │                                  │                         │                  │                  │
  (3)   │── getPendingDeposits() ───────────────────────────────────►│ GET /pending ───►│ SELECT deposits  │
        │◄───────────────────────────────────────────────────────────│◄─────────────────│ createdAt > since│
        │                                  │                         │                  │                  │
  (4)   │── isDepositProcessed(id) ───────►│── MySQL COUNT           │                  │                  │
        │                                  │                         │                  │                  │
  (5)   │── saveDeposit(SUCCESS) ─────────►│── MySQL INSERT          │                  │                  │
        │                                  │                         │                  │                  │
  (6)   │── callbackWalletRecharge() ──────┼─────────────────────────┼──────────────────┼─────────────────►│
        │   WalletRechargeDTO:             │                         │                  │  signature 幂等  │
        │   tradeAccountId, address,       │                         │                  │  + DEPOSIT 流水  │
        │   amount, signature, coinKey     │                         │                  │                  │
        │                                  │                         │                  │                  │
  (7)   │── updateLastDepositPollTime() ──►│── Redis 推进游标        │                  │                  │
```

### 图 3 — Worker 链上处理（Solana USDC，无 Java）

```
index.ts cron */1          deposit-monitor           KV / RPC          Safeheron        Privy           D1
       │                         │                     │                  │              │              │
       │── scanAllWalletDeposits ►│                     │                  │              │              │
       │                         │── 过滤 deposit:hot ─►│                  │              │              │
       │                         │── checkTokenBalance ►│ Solana RPC       │              │              │
       │                         │◄─ current > prev ──│                  │              │              │
       │                         │── getDepositTxHash ─►│                  │              │              │
       │                         │── dedup txHash ────►│ musd:mint:dedup  │              │              │
       │                         │── issueMusdToUser ─────────────────────►│ SPL MUSD    │              │
       │                         │── consolidateUsdc ───────────────────────────────────►│ USDC→冷钱包  │
       │                         │── saveDepositToD1 ─────────────────────────────────────────────────►│
       │                         │── completeDeposit / ledger ─────────────────────────────────────────►│
```

### 图 4 — 非 Solana / 非 USDC（中间态不写 deposits）

```
用户          源链           Worker              Jupiter/DeBridge        Solana         D1          trade-solana
 │             │               │                      │                   │            │               │
 │── 转入 USDT ►│               │                      │                   │            │               │
 │             │◄── 余额 delta ─│                      │                   │            │               │
 │             │               │                      │                   │            │               │
 │    [Solana 非 USDC]          │── swap ─────────────►│                   │            │               │
 │             │               │   (中间态: 不写 D1)  │── USDC 到账 ─────►│            │               │
 │             │               │                      │                   │            │               │
 │    [ETH/TRON 等]             │── DeBridge ─────────►│                   │── USDC ───►│            │               │
 │             │               │   (中间态: 不写 D1)  │                   │            │               │
 │             │               │                      │                   │            │               │
 │    [Direct 模式]             │── 温钱包直发 MUSD ───┼───────────────────┼───────────►│ completed  │               │
 │             │               │                      │                   │            │               │
 │             │               │── 最终 SOL USDC 路径: issueMusd + consolidate ────────►│ completed  │               │
 │             │               │                      │                   │            │── 30s 轮询 ──►│ walletRecharge
```

### 图 5 — 各方通信拓扑

```
                    ┌─────────────────┐
                    │  mullet-frontend │
                    └────────┬────────┘
              HTTP 热钱包/KV   │   HTTP 查余额
                             ▼   ▼
┌──────────┐         ┌───────────────────┐         ┌─────────────────┐
│ 用户钱包  │─链上转账─►│  backend Worker   │◄──HTTP──│  trade-solana   │
└──────────┘         │  /api/v1/*        │         │  (Java)         │
       │             │  deposit-monitor  │         └────────┬────────┘
       ▼             │  cron */1 */5   │                  │ Feign (Nacos)
  Solana/EVM/TRON    └────────┬──────────┘                  ▼
       ▲                      │                    ┌─────────────────┐
       │                      ├──► Privy (归集签)   │   trade-core    │
       │                      ├──► Safeheron (MUSD) │ wallet-recharge │
       │                      ├──► Jupiter (swap)   └─────────────────┘
       │                      ├──► DeBridge (桥)
       │                      └──► D1 + KV
       └──────────────── RPC 查余额/tx
```

### 图 6 — T2 分支（Worker 内部）

```
                    ┌──────────────────┐
                    │ 检测到余额增加    │
                    └────────┬─────────┘
                             │
              ┌──────────────┼──────────────┐
              ▼              ▼              ▼
        Solana USDC    Solana 非 USDC   非 Solana
              │              │              │
              │         Jupiter swap    ┌────┴────┐
              │         (不写 D1)       ▼         ▼
              │              │      DeBridge   Direct
              │              │      (不写D1)  温钱包发MUSD
              │              │         │         │
              └──────┬───────┴────┬────┘         │
                     ▼            ▼              │
              issueMusdToUser  USDC 到账后汇合      │
                     │            │              │
                     ▼            ▼              ▼
              consolidateUsdc ──► saveDepositToD1 (completed)
```

### 图 7 — 数据流与存储

```
  Worker D1                    trade-solana                 trade-core MySQL
 ┌─────────────┐              ┌──────────────────┐         ┌──────────────────┐
 │ deposits    │──pending API►│ trade_privy_     │─Feign──►│ trade_money_     │
 │ userDeposit │──addresses──►│ transaction      │         │ transfer         │
 │ Addresses   │              │                  │         │ (signature 幂等) │
 │ musd_issuances│            │ Redis:           │         │ trade_account    │
 │ ledger      │              │ POLL_TIME        │         │ (余额)           │
 └─────────────┘              │ ACTIVE_WALLETS   │         └──────────────────┘
       ▲                      └──────────────────┘
       │ KV: balance基线 / hot / dedup
  deposit-monitor
```

## 阶段说明（T0–T7）

| 阶段 | 组件 | 入口 | 动作 |
|------|------|------|------|
| T0 | 用户 | — | 向 Privy 派生子地址转账 USDT/USDC |
| T1 | Worker | `backend/src/index.ts` cron `*/1` → `scanAllWalletDeposits` | 扫描**热钱包**列表，调用 `checkWalletDeposits` |
| T2 | Worker | `deposit-monitor.ts` | 按链/币种分支：直发 MUSD / Jupiter Swap / DeBridge 或温钱包直发 |
| T3 | Worker | `saveDepositToD1` | `deposits.status=completed`，`completeDeposit` 更新 ledger |
| T4 | trade-solana | `PrivyDepositPollingTask.pollDeposits` | 拉活跃地址 + 游标，HTTP 调 Worker |
| T5 | trade-solana | `processDeposit` | 幂等 → `trade_privy_transaction` → `callbackWalletRecharge` |
| T6 | trade-core（外部） | `POST /feign/client/solana/wallet-recharge` | 业务余额 +amount，`trade_money_transfer` DEPOSIT |
| T7 | Worker | `cron/wallet-sweep.ts` `*/5` | 兜底：全量扫 D1 活跃 SOL 地址，有余额则 `checkWalletDeposits`（非盲扫）；策略见 [[wallet/worker-deposit-detection-issuance#钱包归集策略（总览）]] |

---

## T1–T3：Worker 检测与链上处理

### Cron 触发

| 项 | 值 |
|----|-----|
| 调度 | Cloudflare Worker `wrangler.toml` → `"*/1 * * * *"` |
| 入口 | `backend/src/index.ts` → `scanAllWalletDeposits(env)` |
| 实现 | `backend/src/routes/deposit-monitor.ts` |

### 热钱包 vs 冷钱包

- 用户打开充值页时 Worker 写入 KV：`deposit:hot:{chain}:{address}`（约 30 分钟 TTL）
- `scanAllWalletDeposits` **只扫描带 hot 标记的钱包**；无标记的冷钱包本轮跳过
- 前端可轮询 deposit-monitor 最近 KV 事件，缓解与 cron 的竞态（cron 先消费余额变化时前端余额比较可能看不到 delta）

### 余额检测（`checkWalletDeposits`）

```
KV key: deposit:balance:{chain}:{symbol}:{walletAddress}
判定: currentBalance > previousBalance → 本笔充值 diff
```

| 链 | 余额查询 | 交易签名 |
|----|---------|---------|
| Solana | `checkSolanaTokenBalance` | `getSolanaDepositTransaction`（Token Account 上找余额增加的 tx） |
| TRON | `checkTronTokenBalance` | 链上/DB 已有 txHash 时直接使用 |
| EVM | `checkEvmTokenBalance` | 同上 |

Solana **必须**解析到 tx signature；找不到则打 CRITICAL 日志，避免无签名写表。

### T2 分支逻辑

见上文 **图 6 — T2 分支（Worker 内部）**。

**中间态原则**：Swap / Bridge 进行中**不写** `deposits` 表，避免 Java 重复上账；最终以 **SOL_USDC 到账**时统一写表 + 发 MUSD + 通知。

### 发 MUSD（`issueMusdToUser`）

| 项 | 说明 |
|----|------|
| 路径 | `backend/src/services/deposit-issuance.ts`（或 musd 相关 service） |
| 签名 | Safeheron `musd_manager` 或温钱包 SPL Transfer |
| 防重 | KV `musd:mint:dedup:{txHash}` |
| 顺序 | **先发 MUSD 给用户**，成功后 `consolidateUsdc` 扫 USDC 到冷钱包 |
| 记录 | `musd_issuances` 表跟踪 pending → confirmed |

### 写 D1（`saveDepositToD1`）

| 字段 | 说明 |
|------|------|
| `depositId` | 如 `DEP-xxx` |
| `userId` | = `tradeAccountId` |
| `transactionId` / `txHash` | UNIQUE，幂等 upsert |
| `tokenId` | 完整 coinKey，如 `SOL_USDC`、`ETH_USDT` |
| `amount` | 原始最小单位字符串 |
| `status` | `completed` |
| `toAddress` | Privy 子地址 |

`userId` 为 `unknown` 时，Java 拉取阶段会从 `userDepositAddresses` 反查 `tradeAccountId`。

---

## T4–T5：trade-solana 轮询与上账触发

### 定时任务

| 项 | 值 |
|----|-----|
| 类 | `PrivyDepositPollingTask` |
| 方法 | `pollDeposits()` |
| 周期 | `@Scheduled(fixedDelay = 30000)` — 每 30 秒 |
| 路径 | `mpx-trade/trade-service/trade-solana/.../PrivyDepositPollingTask.java` |

### 轮询步骤

1. **`getActiveWalletAddresses()`** — 活跃充值地址列表
   - 优先 Redis `PRIVY_ACTIVE_WALLETS`（TTL 5 分钟）
   -  miss 则 `GET /api/v1/addresses/all`（查 `userDepositAddresses`）
   - 再 miss 则本地 `trade_privy_transaction` 去重地址
   - ⚠️ 见 [[wallet/privy-active-wallets-cache-bug]] — 新钱包可能漏进缓存

2. **`getLastDepositPollTime()`** — Redis `PRIVY_DEPOSIT_POLL_TIME`，默认 1 小时前

3. **分页拉取** — `CfWorkersApiServiceImpl.getPendingDeposits(addresses, since, 100)`
   - HTTP：`GET {backend}/api/v1/deposits/pending?addresses=...&since=...&limit=100`
   - 支持 `hasMore` + `nextCursor` 分页；游标只前进（规避 D1 TEXT 时间戳 bug）

4. **推进游标** — 当 `totalSeen > 0` 时更新 `PRIVY_DEPOSIT_POLL_TIME`
   - backend 查询条件：`createdAt > since`（严格大于）
   - 使用 `lastSeenCursor` 与当前时间较大者

### Worker API：`GET /api/v1/deposits/pending`

| 层 | 文件 |
|----|------|
| 路由 | `backend/src/routes/privy-routes.ts` → `/deposits/pending` |
| Handler | `backend/src/api/privy.api.ts` → `getPendingDeposits` |
| 数据 | `backend/src/services/cobo/transaction.service.ts` → `getPendingDeposits` |

**查询逻辑**：

- 从 D1 `deposits` 表按 `toAddress IN (...)` + `createdAt > since` 查
- 地址分批（每批 ≤30，规避 D1 参数上限）
- 金额转为**人类可读** decimal 字符串（Java/MQ 期望格式）
- Solana 无 txHash 时 API 层尝试实时补签名；仍无则用 placeholder（仅 SOL）

**响应字段（单笔 deposit）**：

| 字段 | 用途 |
|------|------|
| `id` | Worker 侧 depositId，Java 幂等键备选 |
| `privyTransactionId` | 优先幂等键 |
| `address` | 充值到账地址 |
| `amount` | 人类可读金额 |
| `txHash` | → Feign `signature` |
| `token` | coinKey，如 `SOL_USDC` |
| `tradeAccountId` | → Feign `tradeAccountId` |
| `fee` / `slot` | 可选，透传 trade-core |
| `createdAt` | 游标分页 |

### 单笔处理（`processDeposit`）

```
uniqueId = privyTransactionId ?? id
if isDepositProcessed(uniqueId) → skip

写入 trade_privy_transaction:
  type=DEPOSIT, status=SUCCESS（直接成功，不经 PrivyStatusPollCron）
  amount=人类可读, token, txHash, fee, slot

notifyDepositSuccess → MQ 已废弃，仅打日志

if tradeAccountId 非空:
  TradeCoreCallbackServiceImpl.callbackWalletRecharge(...)
```

**回调失败**：catch 后只打 error 日志，**不 rollback** 本地 `privy_transaction`。可能出现「Java 已记 SUCCESS 但 trade-core 未上账」，需人工补单或重试 Feign。

---

## T6：`wallet-recharge` Feign 协议（trade-core 上账）

### 调用链

```
PrivyDepositPollingTask.processDeposit
  → TradeCoreCallbackServiceImpl.callbackWalletRecharge
  → ITradeCoreClient.walletRecharge(WalletRechargeDTO)
  → trade-core POST /feign/client/solana/wallet-recharge
```

| 层 | 文件 |
|----|------|
| Feign 接口 | `ITradeCoreClient.java` |
| DTO | `WalletRechargeDTO.java` |
| 实现调用 | `TradeCoreCallbackServiceImpl.java` |
| 熔断降级 | `ITradeCoreClientFallback.java` |

Feign Client 注册名：`AppNameConstant.TRADE_CORE`（Nacos 服务发现）。

### 请求体 `WalletRechargeDTO`

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `tradeAccountId` | Long | ✅ | 目标交易账户 ID |
| `address` | String | ✅ | 充值钱包地址；须与 `trade_account.pda_token_address` 一致 |
| `amount` | BigDecimal | ✅ | 充值金额（人类可读，> 0） |
| `signature` | String | ✅ | Solana 交易签名；**trade-core 幂等键** |
| `fee` | BigDecimal | | Gas 费 |
| `slot` | Long | | 区块高度 |
| `coinKey` | String | | 多链扩展，如 `SOL_USDC`、`ETH_USDT`、`TRON_USDT` |

**请求示例**：

```json
{
  "tradeAccountId": 12312312,
  "address": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "amount": 10.00,
  "fee": 10000,
  "slot": 12345,
  "signature": "2TpwUztpUZXrKDvwzRnL5k5CHm6FuwkwLyRYN2JGGovzjoYbcyV749C7ZxReimAt7a3TqUup2Ax11RNxZBcR6Ut5",
  "coinKey": "SOL_USDC"
}
```

**响应**：标准 `R` 包装，`code=200 && success=true` 表示上账成功。

### trade-core 侧行为（外部仓库，本仓库不实现）

实现位于 **mullet_bladex / trade-core**，对接文档见外部 `solana-integration.md`。预期行为：

1. 校验 `tradeAccountId`、`address` 匹配、`amount > 0`
2. 按 `signature` 查 `trade_money_transfer` — **已存在则幂等返回 true**
3. 增加用户业务余额，写入 DEPOSIT 类型流水

---

## 数据存储与表关系

见上文 **图 7 — 数据流与存储**。

| 存储 | Key / 表 | 用途 |
|------|---------|------|
| KV | `deposit:balance:*` | 余额基线 |
| KV | `deposit:hot:*` | 热钱包标记 |
| KV | `musd:mint:dedup:*` | 防重复发 MUSD |
| D1 | `deposits` | Worker 充值主表；Java 轮询源 |
| D1 | `userDepositAddresses` | 地址 ↔ tradeAccountId |
| MySQL | `trade_privy_transaction` | Java 充值幂等 + 本地审计 |
| Redis | `PRIVY_DEPOSIT_POLL_TIME` | 轮询时间游标 |
| Redis | `PRIVY_ACTIVE_WALLETS` | 活跃地址缓存 |
| MySQL | `trade_money_transfer`（core） | signature 幂等 + 业务流水 |

---

## 三道幂等防线

| 层级 | 机制 | 防什么 |
|------|------|--------|
| **Worker** | `musd:mint:dedup:{txHash}` | 重复发 MUSD |
| **Worker** | `deposits.transactionId` UNIQUE + upsert | 重复写 deposits |
| **trade-solana** | `trade_privy_transaction.privy_transaction_id` UNIQUE | 重复轮询、重复 Feign |
| **trade-core** | `trade_money_transfer.signature` UNIQUE | 重复加业务余额 |

---

## 与出金 / sync 队列的对比

| 维度 | 充值 | 出金 / 成交 / 划转 |
|------|------|-------------------|
| 触发 | Worker 检测链上到账 | trade-core 写 `trade_solana_sync` |
| Java 消费 | `PrivyDepositPollingTask` 拉 deposits | `TradeSolanaSyncCron` 读 sync 表 |
| 回调接口 | `walletRecharge` | `recordStatusReturn` |
| 失败退款 | 无（MUSD 已发，需运营介入） | 出金失败可 `withdrawFailRefund` |
| 链上确认 | Worker 侧假设已 confirmed | Java RPC + PrivyStatusPollCron |

详见 [[wallet/withdrawal-flow]]、[[trade/trade-solana-sync]]。

---

## 前端配合

| 动作 | 位置 | 效果 |
|------|------|------|
| 打开充值页 | `mullet-frontend` | 调 Worker 标记热钱包 |
| 轮询 deposit 状态 | deposit-monitor API | 读 KV 最近事件，避免 cron 竞态 |
| 展示余额 | trade-core API | **业务余额**在 T6 之后才变；MUSD 链上余额 T2 后即有 |

---

## 排查手册

| 症状 | 优先检查 |
|------|---------|
| 链上到账但业务余额未变 | T3：`deposits` 是否有 completed 行；T5：Java 日志 `callbackWalletRecharge` 是否失败；T6：trade-core 是否收到 Feign |
| Java 未拉到 deposit | `createdAt` 是否 > `PRIVY_DEPOSIT_POLL_TIME`；地址是否在 `PRIVY_ACTIVE_WALLETS`；[[wallet/privy-active-wallets-cache-bug]] |
| MUSD 已发但未上账 | `tradeAccountId` 是否为空/`unknown`；Feign 超时（`CfWorkersApiServiceImpl` 须配 HTTP 超时） |
| 重复上账 | 查三层幂等键：txHash / privy_transaction_id / signature |
| 非 Solana 充值长时间无 deposits | 可能在 swap/bridge 中间态；查 `pendingSwapSummary` / DeBridge 订单 |
| USDC 滞留子地址 | T7 `wallet-sweep` cron；或 `consolidateUsdc` 失败日志 |

**关键日志关键字**：

- Worker：`[DepositMonitor]`、`[MUSD Issuance]`
- Java：`🔄 开始轮询充值`、`回调交易系统 - 钱包充值`
- trade-core：`walletRecharge`（外部服务日志）

---

## 手动补单路径

运营/开发可在 Worker 侧通过 **musd-routes** 手动补 deposit（发 MUSD 成功后写 `deposits` 行，`createdAt` 须大于 Java `lastPollTime`），供 Java 下一轮轮询触发 `walletRecharge`。详见 `backend/src/routes/musd-routes.ts` 注释。

---

## 关键源码索引

| 职责 | 路径 |
|------|------|
| Cron 调度 | `backend/src/index.ts` |
| 入金扫描 | `backend/src/routes/deposit-monitor.ts` |
| 待处理充值 API | `backend/src/api/privy.api.ts` |
| deposits 查询 | `backend/src/services/cobo/transaction.service.ts` |
| 充值轮询任务 | `mpx-trade/.../PrivyDepositPollingTask.java` |
| 活跃地址 / 游标 | `mpx-trade/.../PrivyTransactionServiceImpl.java` |
| Worker HTTP 客户端 | `mpx-trade/.../CfWorkersApiServiceImpl.java` |
| Feign 回调 | `mpx-trade/.../TradeCoreCallbackServiceImpl.java` |
| Feign 定义 | `mpx-trade/.../ITradeCoreClient.java` |
| 回调 DTO | `mpx-trade/.../WalletRechargeDTO.java` |
| 兜底归集 | `backend/src/cron/wallet-sweep.ts` |

---

## 相关链接

- [[wallet/deposit-withdrawal-sequence]] — 入金+出金合并时序图
- [[wallet/worker-deposit-detection-issuance]] — Worker 检测余额、分支、MUSD 发放、USDC 归集（源码级）
- [[wallet/wallet-creation-flow]] — Privy 子地址创建与 `userDepositAddresses` 写入
- [[wallet/privy-active-wallets-cache-bug]] — 活跃地址 Redis 缓存导致漏扫
- [[trade/trade-core-integration]] — 双向 Feign 协议总览
- [[trade/trade-solana-sync]] — 出金/上链 sync 队列（与充值分离）
- [[wallet/withdrawal-flow]] — 对称出金链路
- [[backend/worker-overview]] — Worker Cron 一览
- [[system/architecture]] — 四层架构与存储分布
- 外部：trade-core `solana-integration.md` — `walletRecharge` 接收端实现
