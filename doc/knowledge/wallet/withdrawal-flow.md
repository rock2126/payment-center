---
title: 出金（提现）完整链路
module: wallet
type: concept
updated: 2026-06-23
sources:
  - docs/资金链路完整文档.md
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/listener/TradeSolanaSyncCron.java
  - backend/src/services/withdrawal-router.ts
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/listener/PrivyStatusPollCron.java
---

## 概述

出金是**唯一允许链上失败并退款**的 sync 类型（`WITHDRAWAL` / code 40）。trade-core 在运营审核通过后写入 `trade_solana_sync`；本仓库消费队列调 Worker 广播；失败时回调 `recordStatusReturn(status=false)` 触发 trade-core `withdrawFailRefund`。

## 端到端时序

```mermaid
sequenceDiagram
    participant User as 用户/运营
    participant TC as trade-core
    participant DB as trade_solana_sync
    participant Java as trade-solana
    participant WK as backend Worker
    participant Chain as 目标链

    User->>TC: 提交出金申请
    TC->>TC: 运营审核通过
    TC->>DB: INSERT type=40 WITHDRAWAL
    Java->>DB: 轮询 status=10
    Java->>WK: PrivyWithdraw / 跨链路由
    WK->>Chain: Safeheron 热钱包转出
    alt 链上成功
        Java->>TC: recordStatusReturn(true)
        TC->>TC: money_transfer SUCCESS + 通知
    else 链上失败
        Java->>TC: recordStatusReturn(false)
        TC->>TC: withdrawFailRefund 退回余额
    end
```

## trade-core 侧前置（外部）

1. 用户提交出金 → 冻结/扣减业务余额（视产品规则）
2. 运营在 **mullet-manager** 审核
3. `withdrawalAuditApproved` → 写 `trade_solana_sync` type=40，`amount` 为负
4. **不在**用户提交时写 sync（审核后才上链）

## 本仓库消费（TradeSolanaSyncCron）

`processPendingRecords` 遇到 type=40：

1. 构造 `PrivyWithdrawRequest`（目标链、地址、金额、syncId）
2. 调 `CfWorkersApiService` → Worker 出金 API
3. 拿到 signature → `callbackMemoSent` → 本地 status=20
4. `confirmedTransaction` RPC 确认后 `callbackRecordStatusSuccess/Failed`

**出金失败特殊规则**：

- 本仓库回调 `status=false`
- trade-core 置 `WITHDRAW_FAIL_REFUND(40)` 并执行退款
- 其他 sync 类型失败时 trade-core **不退款**，本仓库须重试

## Worker 侧路由（withdrawal-router）

| 目标 | 路径 |
|------|------|
| Solana 同链 | Safeheron usdc_hot → 用户地址；回收用户 MUSD（Privy） |
| EVM/TRON 跨链 | DeBridge 或 LiFi；可能写 KV pending 由 auto-bridge cron 接力 |
| Swap 出金 | `swap-withdrawal` 模块 + cron process |

风控：`withdrawalApproval`、`riskControl`、OTP 等（D1 表 `withdrawal_approvals`）。

## PrivyStatusPollCron（出金状态辅助）

充值已移至 `PrivyDepositPollingTask`；`PrivyStatusPollCron` 负责：

| 方法 | 周期 | 职责 |
|------|------|------|
| `pollTransactionStatus` | 5s | 查 PENDING 出金/转账，调 Worker `getTransactionStatus` |
| 失败重试任务 | 30s / 5min | 重试 FAILED/RETRY 交易 |

与 `trade_solana_sync` 出金路径并行存在：部分出金走 `privy_transaction` 直调 Worker，部分走 sync 表，需按 `FundsChangeQueueHandler` 与 Cron 分支区分。

## 幂等与锁

- trade-core：`@RedisLock(LOCK_TRADE_ACCOUNT)` + CAS 状态更新（仅 INIT_CREATE/SOLANA_WAIT 可推进）
- 重复 `recordStatusReturn` → `SOLANA_SYNC_CALLBACK_DUPLICATE` 异常
- Worker：出金订单 id / txHash 去重

## 运营后台（mullet-manager）

- 出金审核队列
- 风控限额配置
- 手动重试 / 标记异常

## 排查要点

| 症状 | 查 |
|------|-----|
| 审核通过未出链 | `trade_solana_sync` status 是否 10；Cron 日志；同账户前序 sync 是否阻塞 |
| 链上成功未上账 | `recordStatusReturn` Feign 是否成功；trade-core CAS |
| 链上失败未退款 | 回调是否 `status=false`；是否 WITHDRAWAL 类型 |
| 长时间 SOLANA_WAIT | `resetFailedRecords` 30min 是否触发 |

## 相关链接

- [[wallet/deposit-withdrawal-sequence]] — 入金+出金合并时序图
- [[trade/trade-solana-sync]] — WITHDRAW 类型 Cron 处理
- [[trade/trade-core-integration]] — recordStatusReturn 语义
- [[backend/worker-overview]] — 出金/桥接 Cron
- [[frontend/client-overview]] — manager 审核入口
