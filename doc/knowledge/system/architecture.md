---
title: mullet_wallet 系统架构
module: system
type: concept
updated: 2026-06-23
sources:
  - docs/系统架构设计文档.md
  - backend/src/index.ts
  - mpx-trade/trade-service/trade-solana/
---

## 四层架构

资金与上链系统按职责分为四层，**链上真转移**在最底层，**业务记账**在 trade-core（外部）：

```
┌─────────────────────────────────────────────────────────────┐
│ ④ trade-core（外部）— 业务账本：余额 / 订单 / 结算 / 返佣      │
└───────────────────────────┬─────────────────────────────────┘
                            │ Feign 双向
┌───────────────────────────▼─────────────────────────────────┐
│ ③ trade-solana（Java）— 搬运工：拉入金、消费 sync 表、回调    │
│    MySQL: trade_solana_sync, trade_privy_transaction          │
└───────────────────────────┬─────────────────────────────────┘
                            │ HTTP CfWorkersApi
┌───────────────────────────▼─────────────────────────────────┐
│ ② backend（Worker）— 链上脏活：检测、发 MUSD、归集、桥、广播   │
│    D1 + KV + Hyperdrive(Neon PG)                              │
└───────────────────────────┬─────────────────────────────────┘
                            │ Privy / Safeheron 签名
┌───────────────────────────▼─────────────────────────────────┐
│ ① 链 + 托管 — Solana / TRON / EVM；MUSD = SPL Transfer       │
└─────────────────────────────────────────────────────────────┘
```

## 部署拓扑

| 组件 | 运行环境 | 说明 |
|------|---------|------|
| `backend` Worker | Cloudflare 边缘 | `wrangler deploy`；D1/KV/DO |
| `trade-solana` | VPS Docker（如 95.40.93.57） | Spring Boot JAR；Safeheron 代理出口 |
| trade-core 等 | 内网 Docker Compose | MySQL / Redis / RabbitMQ / Nacos |
| 前端 | CDN / 静态托管 | frontend + manager |

`trade-solana` 通过 Nacos 注册为 `trade-solana`，trade-core 通过 Feign 调用 `ISolanajClient`（本仓库 `SolanajClientImpl` 实现）。

## 数据存储分布

```mermaid
flowchart LR
    subgraph Worker["backend"]
        D1["D1 SQLite<br/>deposits / withdrawals / ledger"]
        KV["KV<br/>余额基线 / 防重 / 锁"]
        NEON["Neon PG<br/>佣金"]
    end
    subgraph Java["trade-solana"]
        MYSQL["MySQL<br/>trade_solana_sync<br/>trade_privy_transaction"]
        REDIS["Redis<br/>PRIVY_DEPOSIT_POLL_TIME"]
    end
    subgraph External["trade-core MySQL"]
        TA["trade_account.pda_token_address"]
        TMT["trade_money_transfer"]
    end
    Java --> MYSQL & REDIS
    Java -.读 sync 表.-> External
    Worker --> D1 & KV & NEON
```

### Java 侧核心表

| 表 | 用途 |
|----|------|
| `trade_solana_sync` | 上链队列（trade-core 写，trade-solana 读+更新 status） |
| `trade_privy_transaction` | 充值/出金/转账本地跟踪与幂等 |
| `sync_solana`（旧） | 历史 LP/合约上链，逐步迁移 |

### Worker D1 核心域

| 域 | 代表表 |
|----|--------|
| 入金 | `deposits`、`musd_issuances` |
| 出金 | `withdrawals`、`withdrawal_approvals` |
| 桥/Swap | `bridge_orders`、`swap_orders` |
| 账本 | `ledger_events`、`chain_task_log`、`reconciliation_batches` |

## 鉴权与 API 边界

| 调用方 | 被调方 | 协议 |
|--------|--------|------|
| trade-core | trade-solana | Feign → `ISolanajClient`（内网 + Blade-Requested-With） |
| trade-solana | trade-core | Feign → `ITradeCoreClient` |
| trade-solana | backend | HTTP `CfWorkersApi`（Service Token） |
| frontend | trade-core / Worker | REST + JWT；充提部分直连 Worker `/api/*` |
| manager | trade-core | REST 运营接口 |

## 六钱包模型（V2 双托管）

| 角色 | 签名方 | 用途 |
|------|--------|------|
| 用户子地址 | Privy | 收款、持 MUSD、归集源头 |
| usdc_hot / usdc_cold | Safeheron | 出金源头 / USDC 归集目的地 |
| musd_manager / musd_ld / musd_agent | Safeheron | 发 MUSD / 结算 / 返佣 |

**签名红线**：用户子地址转出 = Privy；平台钱包转出 = Safeheron（`backend/src/services/platform-wallet.ts`）。

## 相关链接

- [[system/overview]] — 业务线地图
- [[backend/worker-overview]] — Worker Cron 明细
- [[trade/trade-solana-sync]] — sync 表消费
- [[wallet/deposit-flow]] — 入金时序
