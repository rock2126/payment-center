---
title: trade_solana_sync 上链队列消费
module: trade
type: concept
updated: 2026-06-23
sources:
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/listener/TradeSolanaSyncCron.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/service/impl/TradeSolanaSyncServiceImpl.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/entity/TradeSolanaSyncEntity.java
  - mpx-trade/交易上链对接文档.md
---

## 概述

`trade_solana_sync` 是 **trade-core → trade-solana** 的待上链任务队列。trade-core 在业务事务内 INSERT；本仓库 `TradeSolanaSyncCron` 轮询消费，调 backend Worker 发 Memo/出金，再 Feign 回调 `recordStatusReturn`。

**DB 权限**：`solana001` 对 sync 表 **SELECT**；状态 UPDATE 由 trade-solana 使用 `trade001` 或其他写账号（与 trade-core 共用 MySQL）。

## 记录类型 TradeSyncType

| code | 枚举 | 本仓库处理 |
|------|------|-----------|
| 10 | TRADE_RECORD | Solana Memo 上链 |
| 20 | MODIFY_MARGIN | 已注释/未启用 |
| 30 | ACCOUNT_TRANSFER | Memo 或 Privy 转账 |
| 40 | WITHDRAW | Worker 出金 API |
| 50 | COMMISSION | Memo（trade-core 写入） |
| 60 | GIFT | Memo（trade-core 写入） |

## 状态机 TradeSyncStatus

| code | 状态 | 说明 |
|------|------|------|
| 10 | INIT_CREATE | 待本仓库处理 |
| 20 | SOLANA_WAIT | 已广播，待链上确认 |
| 30 | SOLANA_SUCCESS | 成功终态 |
| 40 | WITHDRAW_FAIL_REFUND | 出金失败已退款（trade-core 侧） |

状态流转由 **trade-core 回调** 与 **本仓库 Cron** 共同推进：

```
INIT_CREATE(10)
  → [processPendingRecords] 广播交易
  → callbackMemoSent → trade-core 可能置 SOLANA_WAIT(20)
  → [confirmedTransaction] 链上确认
  → callbackRecordStatusSuccess/Failed → SOLANA_SUCCESS(30) 或退款流程
```

## Cron 任务（TradeSolanaSyncCron）

| 方法 | 周期 | 职责 |
|------|------|------|
| `processPendingRecords` | 10s | 查 `status=10`，串行上链，调 Worker Memo/withdraw |
| `confirmedTransaction` | 5s | 查 `status=20`，RPC 查确认，成功/失败回调 |
| `syncSolanaAbnormalRetry` | 20s | 有 error 且非终态 → 重置为 10 |
| `resetFailedRecords` | 10min | `status=20` 超 30min → 重置为 10 |

### processPendingRecords 核心逻辑

1. `getPendingRecords(100)` 拉取待处理
2. **同账户串行**：每批次每 `trade_account_id` 只处理一条；前一条未完结则 skip
3. **冷却 60s**：`sentCooldown` 防止状态无法更新时重复广播
4. 按 `type` 分支：
   - **WITHDRAW(40)**：`CfWorkersApiService` → `PrivyWithdrawRequest`
   - **其他**：`SolanaMemoRequest` → Worker Memo API
5. 成功后 `callbackMemoSent`，本地更新 `status=20` + `signature`

### confirmedTransaction 核心逻辑

1. 查 `status=20` 记录
2. Solana RPC `getTransaction` 确认
3. 成功 → `callbackRecordStatusSuccess` + 本地 `status=30`
4. 失败且 type=WITHDRAW → `callbackRecordStatusFailed` + 本地 `status=40`
5. 失败且非出金 → **不回调 false 终态**，依赖 abnormalRetry 重试

### Memo 压缩

Memo 超过 **566 字节**（`SOLANA_MEMO_MAX_BYTES`）时自动压缩 JSON，移除非必要字段。

## 顺序上链约束

同一 `trade_account_id` 必须按 `id` 严格递增顺序处理：

- trade-core：`@RedisLock(LOCK_TRADE_ACCOUNT)` + 同事务 INSERT
- 本仓库：批次内 `processedAccounts` / `blockedAccounts` 串行；前一条非终态则阻塞后续

trade-solana 侧**不得**对同账户并行广播两笔 sync 记录。

## correlation 与 memo_param

| 字段 | 用途 |
|------|------|
| `memo_param` | JSON → 链上 Memo（成交方向、盈亏、pre/post/amt 等） |
| `correlation` | 回调成功后 trade-core 回写 `trade_records` / `trade_money_records` / `trade_money_transfer` 的 signature |

correlation 示例：

```json
{
  "tradeRecords": [123, 124],
  "moneyRecords": [456, 457],
  "moneyTransfers": [789]
}
```

## 与 backend Worker 的调用

| sync type | Worker API | 签名方 |
|-----------|-----------|--------|
| TRADE_RECORD 等 Memo | Solana Memo 路由 | Privy 用户地址 |
| WITHDRAW | `/api/.../withdraw` 类接口 | Safeheron 热钱包 + Privy 回收 MUSD |

详见 `ICfWorkersApiService` / `CfWorkersApiServiceImpl`。

## 故障与重试

| 现象 | 机制 |
|------|------|
| 广播后长时间未确认 | `resetFailedRecords` 30min 超时重置 |
| 处理异常写 error | `syncSolanaAbnormalRetry` 清空 error 重入队 |
| 非出金链上失败 | trade-core 不推进；本仓库 abnormalRetry 重试 |
| 出金链上失败 | 回调 false；trade-core `withdrawFailRefund` |

## 相关链接

- [[trade/trade-core-integration]] — Feign 回调语义
- [[wallet/withdrawal-flow]] — 出金 type=40 全链路
- 外部：trade-core 写入入口（`TradeOrderServiceImpl`、`TradeAccountServiceImpl`）
