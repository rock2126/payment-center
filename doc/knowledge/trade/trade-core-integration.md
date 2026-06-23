---
title: trade-solana 与 trade-core 对接协议
module: trade
type: concept
updated: 2026-06-23
sources:
  - mpx-trade/trade-service-api/trade-solana-api/src/main/java/org/trade/solana/feign/ISolanajClient.java
  - mpx-trade/trade-service-api/trade-solana-api/src/main/java/org/trade/solana/feign/ITradeCoreClient.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/feign/SolanajClientImpl.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/service/impl/TradeCoreCallbackServiceImpl.java
---

## 概述

本仓库 **trade-solana** 与外部 **trade-core** 通过**双向 Feign** 协作。命名与 trade-core 侧文档一致，但接口定义在本仓库：

| 方向 | trade-core 侧名称 | 本仓库接口 | 实现类 |
|------|------------------|-----------|--------|
| core → solana | `ISyncSolanaClient` | `ISolanajClient` | `SolanajClientImpl` |
| solana → core | `ITradeSolanaClient` | `ITradeCoreClient` | `TradeCoreCallbackServiceImpl` |

> trade-core 完整语义（状态机、退款规则、CAS 幂等）见外部文档 `mullet_bladex/doc/knowledge/trade/solana-integration.md`。

## 整体交互

```mermaid
sequenceDiagram
    participant TC as trade-core
    participant DB as MySQL trade_solana_sync
    participant TS as trade-solana（本仓库）
    participant WK as backend Worker

    Note over TC,TS: ① 创建钱包
    TC->>TS: ISolanajClient.createWallet
    TS->>WK: Privy 创建子地址
    TS-->>TC: PDA 地址

    Note over TC,DB: ② 业务写 sync 队列
    TC->>DB: INSERT status=INIT_CREATE

    Note over TS,DB: ③ 本仓库轮询消费
    TS->>DB: SELECT 待处理（solana001 只读）
    TS->>WK: Memo / 出金 / 转账 API
    WK-->>TS: signature

    alt 链上充值（不经 sync 表）
        WK->>TS: deposits/pending（Java 轮询）
        TS->>TC: ITradeCoreClient.walletRecharge
    else 上链结果
        TS->>TC: ITradeCoreClient.recordStatusReturn
    end
```

## 一、ISolanajClient — trade-core → trade-solana（本仓库提供）

**Nacos 服务名**：`trade-solana`  
**实现**：`SolanajClientImpl`  
**前缀**：`/feign/client/sync-solana`

### createWallet（核心对接）

| 项 | 值 |
|---|---|
| 路径 | `POST /feign/client/sync-solana/createWallet` |
| 入参 | `CreateWalletVO`：`tradeAccountId`（必填）、`currency`（默认 USDC） |
| 出参 | `R<CreateWalletResultVO>`：`success`、`address`、`errorMsg` |

**本仓库行为**：

1. 调 `CfWorkersApiService` 经 Privy 创建用户 Solana 子地址
2. 写入 `trade_privy_transaction` 本地跟踪
3. 返回 PDA/子地址给 trade-core 回填 `trade_account.pda_token_address`

trade-core 在**事务外**调用；失败写占位符 `---`，由 XXL Job `walletAddressRetry` 补偿（trade-core 侧逻辑）。

### 其他 Feign 端点（本仓库扩展）

| 路径 | 用途 |
|------|------|
| `/initTradeAddress` | 初始化用户资金账户（历史/合约） |
| `/initLbPool` | 初始化 LB 池 |
| `/lpRedeemExecute` | LP 赎回链上执行 |
| `/confirmedTransaction` | 查询链上确认 |
| `/fundsChange` / `/withdraw` 等 | 资金变更直连（部分场景，见 `FundsChangeQueueHandler`） |

## 二、ITradeCoreClient — trade-solana → trade-core（本仓库发起）

**Feign 目标**：`trade-core`（`AppNameConstant.TRADE_CORE`）  
**前缀**：`/feign/client/solana`  
**实现调用方**：`TradeCoreCallbackServiceImpl`

### 2.1 walletRecharge — 充值上账

| 项 | 值 |
|---|---|
| 路径 | `POST /feign/client/solana/wallet-recharge` |
| DTO | `WalletRechargeDTO` |

**本仓库触发路径**：

```
Worker 写 deposits 表
  → PrivyDepositPollingTask.pollDeposits (30s)
  → processDeposit 幂等检查
  → TradeCoreCallbackServiceImpl.callbackWalletRecharge
  → ITradeCoreClient.walletRecharge
```

**字段**：`tradeAccountId`、`address`、`amount`、`signature`（幂等键）、`fee`、`slot`、`coinKey`（可选）

trade-core 按 `signature` 查 `trade_money_transfer` 幂等；**充值不经过 `trade_solana_sync`**。

### 2.2 recordStatusReturn — 上链状态回写

| 项 | 值 |
|---|---|
| 路径 | `POST /feign/client/solana/record-status-return` |
| DTO | `RecordStatusReturnDTO` |

**本仓库三种回调场景**（`TradeCoreCallbackServiceImpl`）：

| 方法 | 含义 | fee/slot |
|------|------|----------|
| `callbackMemoSent` | Memo 已广播，待链上确认 | null / null → trade-core 置 `SOLANA_WAIT` |
| `callbackRecordStatusSuccess` | 链上确认成功 | 有值 |
| `callbackRecordStatusFailed` | 链上失败（主要出金） | error 字段 |

**trade-core 处理规则**（对接时必须遵守）：

| 场景 | trade-core 行为 | 本仓库应 |
|------|----------------|---------|
| 出金 WITHDRAWAL 失败 | 退款 + `WITHDRAW_FAIL_REFUND` | 回调 `status=false` |
| 非出金失败 | **不改状态**，返回 false | **持续重试**直至成功 |
| 非出金成功 | `SOLANA_SUCCESS` + 回写 signature | 回调 `status=true` |
| 重复回调 | CAS 失败抛异常 | 避免重复发 |

## 三、与 trade-core 文档的差异说明

| 点 | trade-core 文档 | 本仓库实际 |
|----|----------------|-----------|
| Feign 接口名 | `ISyncSolanaClient` / `ITradeSolanaClient` | `ISolanajClient` / `ITradeCoreClient`（同协议不同模块名） |
| sync 类型枚举 | 含 COMMISSION(50)、GIFT(60) | `TradeSyncType` 本地枚举需与 core 对齐 |
| 充值检测 | trade-solana 监听链上 | 实际：Worker cron 检测 + Java 拉 `deposits/pending` |
| Memo 中间态 | 文档未详述 | 本仓库 `callbackMemoSent` 先回调 WAIT |

## 四、启用条件（trade-core 侧配置）

账户组须满足：`is_simulate = false` 且 `is_solana_sync = true`。不满足则不写 sync 表、不建链上钱包。

## 关键决策

1. **双向 Feign 不可混用**：入站 `ISolanajClient`、出站 `ITradeCoreClient`。
2. **充值与 sync 队列分离**：入金走 `walletRecharge`；成交/划转/出金走 `trade_solana_sync`。
3. **非出金失败必须重试**：trade-core 返回 false 时，`TradeSolanaSyncCron` 异常重试任务会重置记录。
4. **HTTP 必须有超时**：`CfWorkersApiServiceImpl` 注释：无超时 HTTP 会拖垮单线程 `@Scheduled` 调度器。

## 相关链接

- [[wallet/wallet-creation-flow]] — createWallet 全链路（SOL 开户）
- [[wallet/privy-active-wallets-cache-bug]] — addWalletToCache 引发的漏扫
- [[trade/trade-solana-sync]] — sync 表消费细节
- [[wallet/deposit-flow]] — 充值完整链路
- [[wallet/withdrawal-flow]] — 出金完整链路
- 外部：trade-core 侧 solana-integration（`mullet_bladex/doc/knowledge/trade/solana-integration.md`）
