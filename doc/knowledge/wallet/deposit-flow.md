---
title: 入金（充值）完整链路
module: wallet
type: concept
updated: 2026-06-23
sources:
  - docs/资金链路完整文档.md
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/task/PrivyDepositPollingTask.java
  - backend/src/routes/deposit-monitor.ts
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/service/impl/TradeCoreCallbackServiceImpl.java
---

## 概述

入金链路跨越 **链 → Worker → trade-solana → trade-core** 四层。用户向 Privy 子地址转入 USDT/USDC（多链），平台统一兑换/桥接为 Solana USDC，发放等额 **MUSD**，最后回调 trade-core 增加业务余额。

**重要**：链上充值**不经过** `trade_solana_sync`，由 `walletRecharge` Feign 直接上账。

## 端到端时序

```mermaid
sequenceDiagram
    participant User as 用户
    participant Chain as 链 TRON/EVM/Solana
    participant WK as backend Worker
    participant Java as trade-solana
    participant TC as trade-core

    User->>Chain: 转入子地址 USDT/USDC
    WK->>Chain: cron */1 扫描余额 delta
    WK->>WK: 发 MUSD + 归集 USDC + 写 deposits
    Java->>WK: GET deposits/pending (30s)
    Java->>Java: privy_transaction 幂等
    Java->>TC: walletRecharge Feign
    TC->>TC: 余额 + DEPOSIT 流水
```

## T0–T7 阶段说明

| 阶段 | 组件 | 动作 |
|------|------|------|
| T0 | 用户 | 向 Privy 子地址转账 |
| T1 | Worker | `scanAllWalletDeposits`（cron `*/1`）KV 基线 `current > previous` |
| T2 | Worker | 分支：Solana USDC 直发 MUSD / 非 USDC Jupiter Swap / 非 Solana DeBridge 或温钱包直发 |
| T3 | Worker | `deposits.status=completed`，记 ledger |
| T4 | Java | `PrivyDepositPollingTask.pollDeposits` 30s |
| T5 | Java | 幂等 → 写 `trade_privy_transaction` → `callbackWalletRecharge` |
| T6 | trade-core | 业务余额 +amount |
| T7 | Worker | `wallet-sweep` cron `*/5` 兜底归集残留 USDC |

## Worker 侧关键逻辑

**检测判定**（`deposit-monitor.ts`）：

- KV 存储上一余额；`current > previous` 即新充值
- Solana 用 Token Account 找余额增加的 tx signature

**发 MUSD**：

- `issueMusdToUser`：Safeheron `musd_manager` 或温钱包 SPL Transfer
- 防重：`musd:mint:dedup:<txHash>`

**归集**：

- 先发 MUSD 给用户，成功后 `consolidateUsdc`（Privy 签）扫 USDC 到冷钱包

**中间态**：

- Swap/Bridge 进行中**不写** deposits 表，避免重复通知 Java
- 最终以 Solana USDC 到账统一写表

## Java 侧关键逻辑

**PrivyDepositPollingTask**：

| 项 | 值 |
|----|-----|
| 周期 | `@Scheduled(fixedDelay = 30000)` |
| API | `CfWorkersApiService.getPendingDeposits(addresses, since, limit)` |
| 游标 | Redis `PRIVY_DEPOSIT_POLL_TIME`；**仅 `totalProcessed > 0` 推进** |
| 幂等 | `isDepositProcessed(privyTransactionId)` |
| 上账 | `TradeCoreCallbackServiceImpl.callbackWalletRecharge` |

充值记录本地直接标 **SUCCESS**（假设 Worker 返回已链上确认），不经 `PrivyStatusPollCron` 二次轮询。

## 三道幂等防线

1. **Worker**：`musd:mint:dedup:<txHash>` + `deposits.transactionId` UNIQUE
2. **Java**：`trade_privy_transaction.privy_transaction_id` UNIQUE
3. **trade-core**：`trade_money_transfer.signature` UNIQUE

## 与 trade-core 对接字段

`WalletRechargeDTO`：

| 字段 | 说明 |
|------|------|
| tradeAccountId | 目标交易账户 |
| address | 须与 `trade_account.pda_token_address` 一致 |
| amount | > 0 |
| signature | Solana tx 签名，幂等键 |
| fee / slot | 可选 |
| coinKey | 可选，多币种扩展 |

trade-core 已存在同 signature 的 `trade_money_transfer` 则直接返回 true。

## 前端配合

- 用户打开充值页 → Worker 标记**热钱包**（30min 优先 cron 扫描）
- 前端可轮询 Worker `deposit-monitor` 最近 KV 事件，解决与 cron 竞态

## 相关链接

- [[wallet/wallet-creation-flow]] — 各链钱包何时创建、写 D1/Redis
- [[wallet/privy-active-wallets-cache-bug]] — 地址列表 Redis 缓存导致漏扫
- [[trade/trade-core-integration]] — walletRecharge 协议
- [[backend/worker-overview]] — deposit cron
- [[wallet/withdrawal-flow]] — 对称出金链路
- [[system/architecture]] — 六钱包模型
