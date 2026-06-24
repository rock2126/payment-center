---
title: backend Worker 业务域概览
module: backend
type: concept
updated: 2026-06-23
sources:
  - backend/src/index.ts
  - backend/src/routes/deposit-monitor.ts
  - backend/src/routes/auto-bridge.ts
  - docs/系统架构设计文档.md
---

## 概述

`backend/` 是 Mullet 的 **Cloudflare Worker 链上执行层**（Hono + Drizzle/D1 + KV）。所有链上检测、MUSD 发放、归集、出金广播、跨链桥、对账在此完成。**不持有 trade-core 业务账本**。

trade-solana 通过 `CfWorkersApiService` HTTP 调用本服务；前端部分接口直连 Worker（充提、钱包）。

## 业务域划分

```mermaid
flowchart TB
    subgraph Deposit["入金域"]
        DM["deposit-monitor<br/>检测 + 发 MUSD"]
        DR["deposit-router<br/>路由策略"]
        DI["deposit-issuance<br/>MUSD + 归集"]
    end
    subgraph Withdraw["出金域"]
        WR["withdrawal-router"]
        SW["swap-withdrawal"]
        WA["withdrawalApproval"]
    end
    subgraph Bridge["跨链域"]
        AB["auto-bridge"]
        DB["debridge-bridge / monitor"]
        LS["lifiSwapService / jupiterSwapService"]
    end
    subgraph Platform["平台域"]
        PW["platform-wallet / platform-payout"]
        ST["settlement / rebate"]
        RC["reconciliation"]
    end
    subgraph API["对外 API"]
        PA["privy-routes / server-wallet"]
        DA["deposit-address"]
        GW["gateway / fund-flow"]
    end
```

## Scheduled Cron（index.ts）

| Cron | 周期 | 任务 |
|------|------|------|
| `*/1 * * * *` | 1min | 入金扫描 `scanAllWalletDeposits` |
| | | 自动桥接 `processPendingBridges` |
| | | 桥订单状态 `checkBridgeOrderStatus` |
| | | Solana 非 USDC 入金 Jupiter Swap |
| | | Swap 订单跟踪 `processSwapOrders` |
| | | 任务 3 阶梯重试 `processTaskRetries` |
| `*/5 * * * *` | 5min | 钱包归集 `runWalletSweep` |
| `*/10 * * * *` | 10min | Faucet/LB/LD/平台钱包/TronSave 余额监控 |
| `*/30 * * * *` | 30min | 三方对账 `runThreeWayReconciliation`（1h 窗口） |
| `0 3 * * *` | 每日 03:00 | 全天对账兜底（24h 窗口） |

## 主要路由模块

| 路径前缀 | 文件 | 职责 |
|---------|------|------|
| `/api/deposit-monitor` | `deposit-monitor.ts` | 入金检测、热钱包标记、前端轮询 |
| `/api/deposit-address` | `deposit-address.ts` | 生成/查询充值地址 |
| `/api/auto-bridge` | `auto-bridge.ts` | EVM/TRON → Solana 桥接 cron 入口 |
| `/api/debridge-*` | `debridge-bridge.ts` 等 | DeBridge 跨链 |
| `/api/privy` | `privy-routes.ts` | Privy 钱包 CRUD、签名 |
| `/api/server-wallet` | `server-wallet.ts` | 服务端钱包桥 |
| `/api/fund-flow` | `fund-flow.ts` | 资金流水查询 |
| `/api/settlement` | `settlement.ts` | 交易结算链上收付 |
| `/api/rebate` | `rebate.ts` | 代理返佣 |
| `/api/v1/deposits/pending` | （CfWorkersApi） | **Java 拉取待上账充值** |
| `/api/musd` | `musd-routes.ts` | MUSD 查询/管理 |
| `/api/platform-wallet-admin` | `platform-wallet-admin.ts` | 平台钱包运维 |

## 给 trade-solana 的关键 API

Java `ICfWorkersApiService` 封装：

| API | Java 调用方 | 用途 |
|-----|------------|------|
| `getPendingDeposits` | `PrivyDepositPollingTask` | 拉充值 |
| `createWallet` / Privy 创建 | `SolanajClientImpl.createWallet` | 建子地址 |
| Memo / Withdraw / Transfer | `TradeSolanaSyncCron` | 上链执行 |
| `getTransactionStatus` | `PrivyStatusPollCron` | 出金确认 |

**必须配置 HTTP 超时**，否则阻塞 Java 单线程调度器。

## D1 存储域（摘要）

| 域 | 表 |
|----|-----|
| 用户地址 | `user_deposit_addresses`、`user_balances` |
| 入金 | `deposits`、`musd_issuances` |
| 出金 | `withdrawals`、`withdrawal_approvals` |
| 桥/Swap | `bridge_orders`、`swap_orders` |
| 账本 | `ledger_events`、`chain_task_log`、`reconciliation_batches` |
| 配置 | `token_configs`、`channel_configs`、`risk_limits` |

KV：余额基线、防重 dedup、分布式锁、热钱包标记、桥接 pending。

## 签名与托管

- **Privy**：用户子地址收款、MUSD 持有、USDC 归集（用户侧转出）
- **Safeheron**：平台热/冷钱包、MUSD 发放、出金源头、结算/返佣

早期代码目录仍含 `cobo/` 命名，**当前实现为 Privy + Safeheron**。

## 命名迁移提示

| 历史命名 | 当前含义 |
|---------|---------|
| `cobo_wallets` | Privy/Safeheron 钱包元数据 |
| `Cobo` in Java 注释 | 泛指链上托管层 |

## 相关链接

- [[system/external-services-overview]] — Jupiter/deBridge/trade-core/Cloudflare 等全景
- [[backend/safeheron-api-reference]] — Safeheron 官方 API + Webhook/Co-Signer 清单
- [[backend/privy-api-reference]] — Privy /api/v1 接口 + Webhook 事件 + Java 映射
- [[backend/chain-rpc-reference]] — Solana / EVM / TRON RPC 方法清单
- [[wallet/deposit-flow]] — 入金 Worker 段
- [[wallet/withdrawal-flow]] — 出金 Worker 段
- [[system/architecture]] — 部署与 D1 分布
- `docs/资金链路完整文档.md` — 完整 Runbook
- `backend/docs/FUND_FLOW_FAILURE_ANALYSIS.md` — 故障分析
