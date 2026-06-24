---
title: 第三方与内部服务全景
module: system
type: reference
updated: 2026-06-24
tags:
  - architecture
  - services
  - integration
  - third-party
sources:
  - doc/knowledge/system/service-topology.md
  - doc/knowledge/system/overview.md
  - backend/wrangler.toml
  - backend/src/index.ts
  - docs/系统架构设计文档.md
---

## 概述

本文档列出 Mullet **除 Privy / 链 RPC / Safeheron 之外**的所有重要服务与组件，按层级分类，并说明职责、调用方与相关文档。

> 签名托管三件套对照：[[backend/privy-api-reference]] · [[backend/safeheron-api-reference]] · [[backend/chain-rpc-reference]]

---

## 全景图（ASCII）

```
                         ┌─────────────────────────────────────┐
                         │  用户 / 运营（浏览器）               │
                         └──────────────┬──────────────────────┘
                                        │
              ┌─────────────────────────┼─────────────────────────┐
              ▼                         ▼                         ▼
     mullet-frontend           mullet-manager              第三方 Partner
     (TradingView/Privy UI)    (审核/对账/配置)            (/api/v1/gateway)
              │                         │
              └────────────┬────────────┘
                           ▼
              ┌────────────────────────────┐
              │  内网 BladeX 微服务         │
              │  blade-auth · trade-core   │
              │  trade-crm · Nacos/MySQL   │
              │  Redis · RabbitMQ          │
              └────────────┬───────────────┘
                           │ Feign + HTTP CfWorkersApi
                           ▼
              ┌────────────────────────────┐
              │  trade-solana (Java JVM)   │
              │  轮询充值 · 消费 sync 表    │
              └────────────┬───────────────┘
                           │
                           ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  backend Cloudflare Worker (+ Cron)                                      │
│  D1 · KV · Durable Objects · Hyperdrive→Neon                             │
├──────────────────────────────────────────────────────────────────────────┤
│  托管签名    Privy ◄──用户子地址    Safeheron ◄──平台六钱包 + Co-Signer   │
│  链读写      RPC (Ankr/Helius/TronGrid)                                  │
│  Swap/桥     Jupiter · LiFi · deBridge                                     │
│  TRON 辅助   TronSave (能量租赁) · TronWeb                                 │
│  告警        Lark Webhook                                                │
│  备选签名    AWS KMS (TRON/EVM 多签)                                       │
└──────────────────────────────────────────────────────────────────────────┘
                           │
                           ▼
              Solana / EVM / TRON 链 + mullet-contracts 程序
```

---

## 一、跨链 / Swap 聚合（Worker HTTP 集成）

| 服务 | Base URL | 职责 | 典型场景 | 代码入口 |
|------|----------|------|----------|----------|
| **Jupiter** | `lite-api.jup.ag` / `api.jup.ag` | Solana 同链 Swap 报价 + 构建交易 | 入金 USDT→USDC；Swap 出金 | `swap-withdrawal.ts`、`jupiterSwapService.ts` |
| **LiFi** | `li.quest/v1` | 跨链/同链 DEX 聚合 | Swap 询价备选、入金换 USDC | `swap-withdrawal.ts`、`lifiSwapService.ts` |
| **deBridge** | `api.dln.trade/v1.0` | 跨链桥订单创建与状态查询 | EVM/TRON→Solana 入金；跨链出金 | `auto-bridge.ts`、`debridgeService.ts`、`debridge-monitor.ts` |

**环境变量**：`JUPITER_*`、`LIFI_API_KEYS`、`DEPOSIT_DEBRIDGE_ENABLED`

---

## 二、链基础设施（RPC 之外的链侧服务）

| 服务 | 职责 | 说明 |
|------|------|------|
| **Ankr** | 多链 RPC 主提供商 | Solana / ETH / BSC / TRON premium-http |
| **Helius** | Solana RPC 备选 | 部分广播与查询 |
| **TronGrid** | TRON 账户/Token 索引 REST | 入金 TRC20 余额检测（非 Ankr JSON-RPC） |
| **TronSave** | TRON 能量租赁 API | 桥接/归集前租 Energy，失败降级发 TRX |
| **TronWeb** | TRON SDK | 本地构建/签名/广播 TRX 与 TRC20 交易 |

详见 [[backend/chain-rpc-reference]]。

---

## 三、Cloudflare 平台（backend 运行时与存储）

| 组件 | 绑定/路由 | 职责 |
|------|-----------|------|
| **Workers** | `wrangler deploy` | Hono HTTP + `scheduled()` Cron |
| **D1** | `D1_SAFEHERON_DATABASE` | 充提、桥订单、ledger、Safeheron 交易、平台钱包配置 |
| **KV** | `env.KV` / D1KVAdapter | 钱包映射、余额基线、`deposit:hot:*`、防重 dedup |
| **Durable Objects** | `/ws`、`/mcp` | WebSocket 推送、MCP D1 Agent |
| **Hyperdrive → Neon** | `/api/neon` | PostgreSQL 佣金等（连接池加速） |

**Cron 摘要**（同一 Worker 进程）：

| Cron | 任务 |
|------|------|
| `*/1 * * * *` | 入金扫描、auto-bridge、Swap 跟踪、任务重试 |
| `*/5 * * * *` | wallet-sweep 兜底归集 |
| `*/10 * * * *` | Faucet/平台钱包余额监控 + Lark |
| `*/30 * * * *` | 三方对账 |
| `0 3 * * *` | 全天对账兜底 |

详见 [[backend/worker-overview]]。

---

## 四、内网 BladeX 微服务（外部仓库 Docker）

| 服务 | 职责 | 与本仓库交互 |
|------|------|--------------|
| **trade-core** | 业务账本真相：余额、订单、持仓、审核、sync 写入 | Feign ← trade-solana；接收 `walletRecharge` / `recordStatusReturn` |
| **trade-solana** | Java 上链网关 | HTTP → Worker `/api/v1/*`；SolanaJ → 链上合约 |
| **blade-auth** | OAuth2 / JWT / Privy token | 前端登录换票 |
| **trade-crm** | 用户/KYC/运营 | 前端、manager |
| **trade-agent / trade-activity / blade-system** | 返佣、活动、权限 | trade-core 编排 |
| **Nacos** | 配置 + 服务发现 | 所有 Spring 服务 |
| **MySQL** | 业务库 | `trade_solana_sync`、`privy_transaction` 等 |
| **Redis** | 缓存/游标 | `PRIVY_DEPOSIT_POLL_TIME`、活跃地址 |
| **RabbitMQ** | 消息队列 | 历史 MQ 上链（多数已 Cron 化） |

详见 [[system/service-topology]] · [[trade/trade-core-integration]]。

---

## 五、前端与对外 API

| 组件 | 形态 | 职责 |
|------|------|------|
| **mullet-frontend** | React/UmiJS 静态 | 交易 UI、Privy 登录、充提、LP |
| **mullet-manager** | 运营后台静态 | 出金审核、对账、平台钱包、风控配置 |
| **TradingView** | 前端嵌入 | K 线图表 |
| **Gateway Partner API** | `POST/GET /api/v1/gateway/*` | 第三方合作伙伴出入金（Bearer Partner Key） |

详见 [[frontend/client-overview]]。

---

## 六、运维、告警与安全增强

| 服务 | 职责 | 配置 |
|------|------|------|
| **Lark（飞书）** | 热钱包低余额、Safeheron 失败、运营告警 | `LARK_WEBHOOK_URL` secret |
| **AWS KMS** | TRON/EVM secp256k1 签名备选 | `/api/kms`，`MULTI_SIGNER_ENABLED=privy,kms` |
| **Safeheron Co-Signer** | MPC 交易自动/人工审批 | 独立 Linux 进程 + `/webhook/safeheron/cosigner` |
| **AWS Nitro Enclave** | Phase N 自管密钥（规划中） | `backend/nitro-enclave/`，见 `PRIVATE_KEY_SECURITY.md` |

---

## 七、历史 / 可选 / 索引类

| 服务 | 状态 | 说明 |
|------|------|------|
| **Cobo WaaS** | 遗留 | 路由/表名仍含 `cobo`，主路径已 Privy+Safeheron |
| **Substreams Indexer** | 可选 | Solana vault 事件 → PostgreSQL；`/indexer` 路由 |
| **The Graph Subgraph** | 配置存在 | BSC subgraph URL（`wrangler.toml`），非充提主路径 |
| **Safeheron API 反代** | 运维 | VPS 固定出口 IP 白名单访问 Safeheron |

---

## 八、链上程序（非 HTTP，架构内组件）

| 程序 | 仓库 | 谁调用 | 职责 |
|------|------|--------|------|
| **mullet-trade-dapp** | `mullet-contracts/` | trade-solana SolanaJ | 杠杆、保证金、跟单 Memo 上链 |
| **mxlp-swap** | `mullet-contracts/` | Worker `vault-mlp` | MLP AMM 流动性 |
| **MUSD SPL** | 链上 Mint | Safeheron/Privy SPL 转账 | 平台记账代币（预存储备模式） |

---

## 九、按业务线看「用到哪些服务」

| 业务线 | 除 Privy/RPC/Safeheron 外还涉及 |
|--------|--------------------------------|
| **Solana USDC 入金** | Jupiter（非 USDC）、deBridge（跨链）、TronGrid、TronSave、D1/KV Cron、Java+trade-core |
| **出金** | deBridge/Jupiter（Swap 出金）、trade-core 审核、Java sync、Lark |
| **交易上链** | trade-core sync 表、Java SolanaJ、Solana RPC、链上程序 |
| **返佣/活动/结算** | trade-core、Java、Safeheron 温/返佣/活动钱包、Worker settlement/rebate 路由 |
| **MLP 金库** | Worker vault-mlp、Solana RPC、mxlp-swap 程序 |
| **第三方出入金** | Gateway Partner API、Stablecoin Gateway、同上充提栈 |

时序对照：[[wallet/deposit-withdrawal-sequence]]。

---

## 十、快速对照表（签名 / 读链 / 换币 / 账本）

| 需求 | 用谁 |
|------|------|
| 用户子地址签名 | **Privy** |
| 平台钱包签名出金/发 MUSD | **Safeheron** |
| 读余额、广播 Privy 已签 tx | **RPC** |
| Solana 换 USDC | **Jupiter** / **LiFi** |
| 跨链到 Solana | **deBridge** |
| TRON 能量 | **TronSave** |
| 业务余额增减 | **trade-core**（MySQL） |
| 链上执行编排 | **backend Worker** |
| 充值通知 trade-core | **trade-solana** 轮询 Worker |

---

## 相关链接

- [[system/overview]] — 业务线总览
- [[system/service-topology]] — 进程拓扑与交互图
- [[system/architecture]] — 部署与存储分布
- [[backend/privy-api-reference]]
- [[backend/safeheron-api-reference]]
- [[backend/chain-rpc-reference]]
- [[wallet/deposit-withdrawal-sequence]]
- [[trade/trade-core-integration]]
- [[frontend/client-overview]]
