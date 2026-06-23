---
title: 服务进程拓扑与交互
module: system
type: concept
updated: 2026-06-23
sources:
  - docs/系统架构设计文档.md
  - doc/knowledge/system/architecture.md
  - backend/wrangler.toml
  - docker-compose/docker-compose.yml
  - mpx-trade/trade-service/trade-solana/
---

## 概述

Mullet 平台由 **本仓库可部署进程** + **外部 BladeX 微服务集群** + **托管/链上/第三方 API** 组成。  
**运行时长期存活的服务进程**（不含前端静态资源、Solana 链上程序）在生产环境约为 **12～18 个 JVM/容器级进程**，取决于 trade-core 拆分的微服务数量。

本页从「进程/容器」视角描述：**谁启动、干什么、怎么连**。

## 进程清单（按部署层）

### ① Cloudflare 边缘（1 个逻辑服务 + 附属存储）

| 进程 | 类型 | 启动方式 | 职责 |
|------|------|---------|------|
| **backend Worker** | Cloudflare Workers 单实例 | `wrangler deploy` / Cron 触发 | 链上执行层：入金检测、MUSD 发放、USDC 归集、出金广播、DeBridge/Jupiter 跨链、结算/返佣、三方对账、Privy/Safeheron Webhook |
| D1 SQLite ×2 | 托管数据库 | Cloudflare 绑定 | 资金流水、充提、桥订单、对账批次 |
| KV | 托管缓存 | Cloudflare 绑定 | 余额基线、防重 dedup、分布式锁、热钱包标记 |
| Durable Objects | 按需实例 | 路由触发 | `WebSocketDO` 推送、`D1Agent` MCP 代理 |
| Hyperdrive → Neon PG | 连接池 | 绑定 | 佣金等 PostgreSQL 数据 |

Worker **内部 Cron**（同一进程，非独立服务）：

| Cron | 周期 | 任务 |
|------|------|------|
| `*/1 * * * *` | 1min | 入金扫描、自动桥接、Swap 跟踪、任务重试 |
| `*/5 * * * *` | 5min | 钱包归集 sweep |
| `*/10 * * * *` | 10min | Faucet/LB/LD/平台钱包余额监控 |
| `*/30 * * * *` | 30min | 三方对账 |
| `0 3 * * *` | 每日 | 全天对账兜底 |

### ② VPS Docker（本仓库 `docker-compose/` 定义）

| 进程 | 容器名 | 启动方式 | 职责 |
|------|--------|---------|------|
| **trade-solana** | `trade-solana` | `java -jar trade-solana.jar` + Nacos | Java 上链网关：拉 Worker 待上账充值、消费 `trade_solana_sync`、Memo/出金上链、Feign 回调 trade-core |
| Safeheron API 代理 | （同机出口） | 运维配置 | 固定出口 IP 白名单访问 Safeheron API |

**trade-solana 单 JVM 内调度任务**（`@Scheduled`，非独立进程）：

| 类 | 周期 | 职责 |
|----|------|------|
| `PrivyDepositPollingTask` | 30s / 60s / 5min | 拉 Worker `getPendingDeposits` → 回调 `walletRecharge` |
| `TradeSolanaSyncCron.processPendingRecords` | 10s | 消费 sync 表 status=10，调 Worker Memo/withdraw |
| `TradeSolanaSyncCron.confirmedTransaction` | 5s | 链上确认 → `recordStatusReturn` |
| `TradeSolanaSyncCron.syncSolanaAbnormalRetry` | 20s | 异常重试 |
| `PrivyStatusPollCron` | 5s / 30s | 出金交易状态轮询 |

### ③ 内网 BladeX 微服务（外部仓库，Docker Compose）

| 进程 | 典型端口/注册名 | 职责 |
|------|----------------|------|
| **Nacos** | 8848 | 配置中心 + 服务注册发现 |
| **MySQL** | 3306 | 业务账本 + sync 表 + privy_transaction |
| **Redis** | 6379 | 入金轮询游标、缓存 |
| **RabbitMQ** | 5672 | 历史 MQ 上链（多数已改为 Cron 拉模式，Listener 多已注释） |
| **blade-auth** | `blade-auth` | OAuth2 / JWT / Privy token 换票 |
| **trade-core** | `trade-core` | **业务真相**：余额、订单、持仓、结算、返佣、出金审核后写 sync |
| **trade-crm** | `trade-crm` | 用户/KYC/运营 CRM |
| **trade-agent** | `trade-agent` | 代理返佣（manager 用） |
| **trade-activity** | `trade-activity` | 活动赠金 |
| **blade-system** | `blade-system` | 管理员、菜单权限 |

> trade-core 家族微服务数量随部署裁剪；架构文档以 **trade-core + blade-auth + trade-crm** 为最小业务三角。

### ④ 前端（静态资源 / 开发时 dev server）

| 产物 | 运行形态 | 职责 |
|------|---------|------|
| **mullet-frontend** | Nginx/CDN 静态 或 `pnpm dev:mullet:*` | 交易员 UI：Privy 登录、TradingView、充提、LP |
| **mullet-manager** | Nginx/CDN 静态 或 `pnpm dev:mullet:*` | 运营后台：出金审核、对账、平台钱包、权限 |

生产环境通常 **2 个 Nginx 站点**（或 CDN 2 套静态包），不是长期 Java/Node 后端进程。

### ⑤ 可选 / 运维附属进程

| 进程 | 条件 | 职责 |
|------|------|------|
| **Safeheron API Co-Signer** | Linux + `cosigner-cli.sh` | MPC 审批共签服务（`safeheron-api-cosigner` 容器 + MySQL） |
| **Substreams Indexer** | `backend/container_src/` | Solana vault 事件索引 → PostgreSQL（Cloudflare Container 或 Docker） |
| **AWS Nitro Enclave** | `backend/nitro-enclave/` | KMS 解密 Enclave（历史/备选多签方案） |
| **Cobo WaaS** | 代码仍保留 | 早期机构托管，当前主路径为 Privy + Safeheron |

### ⑥ 链上程序（非 OS 进程）

| 程序 | 仓库 | 职责 |
|------|------|------|
| `mullet-trade-dapp` | `mullet-contracts/` | 杠杆交易、保证金、跟单 |
| `mxlp-swap` | `mullet-contracts/` | MXLP AMM 流动性池 |

---

## 总体拓扑图

```mermaid
flowchart TB
    subgraph Users["用户 / 运营"]
        U1["交易员浏览器"]
        U2["运营浏览器"]
    end

    subgraph Static["静态前端"]
        FE["mullet-frontend"]
        MGR["mullet-manager"]
    end

    subgraph Intranet["内网 Docker 172.31.40.199"]
        NACOS["Nacos :8848"]
        MYSQL[("MySQL")]
        REDIS[("Redis")]
        MQ["RabbitMQ"]
        AUTH["blade-auth"]
        CRM["trade-crm"]
        CORE["trade-core"]
        AGENT["trade-agent / activity / blade-system"]
    end

    subgraph VPS["VPS Docker 95.40.93.57"]
        TS["trade-solana<br/>Spring Boot JAR"]
        SAFEPROXY["Safeheron 出口代理"]
    end

    subgraph CF["Cloudflare"]
        WK["backend Worker<br/>+ Cron"]
        D1[("D1")]
        KV[("KV")]
    end

    subgraph Custody["托管签名"]
        PRIVY["Privy"]
        SAFE["Safeheron MPC"]
        COSIGN["Co-Signer 可选"]
    end

    subgraph Chain["区块链 + 外部"]
        SOL["Solana"]
        TRON["TRON"]
        EVM["EVM"]
        EXT["DeBridge / Jupiter / RPC / Lark"]
    end

    U1 --> FE
    U2 --> MGR
    FE --> AUTH & CRM & CORE
    FE -.充提 API.-> WK
    MGR --> AUTH & CRM & CORE
    MGR -.审核后.-> CORE

    CORE <-->|Feign 双向| TS
    TS --> NACOS
    TS --> MYSQL & REDIS
    CORE --> NACOS & MYSQL & REDIS & MQ
    AUTH & CRM & AGENT --> NACOS & MYSQL

    TS -->|HTTP CfWorkersApi| WK
    WK --> D1 & KV
    WK --> PRIVY & SAFE & EXT
    SAFEPROXY --> SAFE
    COSIGN -.审批.-> SAFE
    WK --> SOL & TRON & EVM
    TS --> SOL
    PRIVY --> SOL & TRON & EVM
    SAFE --> SOL
```

---

## 核心交互路径

### 路径 A：入金 → MUSD → 业务上账

```mermaid
sequenceDiagram
    participant User as 用户
    participant FE as mullet-frontend
    participant WK as backend Worker
    participant Chain as 链 RPC
    participant TS as trade-solana
    participant TC as trade-core

    User->>FE: 获取充值地址
    FE->>WK: deposit-address / 标记热钱包
    User->>Chain: 转入 USDC/USDT
    WK->>Chain: Cron 扫描余额变化
    WK->>WK: 发 MUSD (Safeheron) + 写 D1
    TS->>WK: GET pending deposits
    TS->>TC: Feign walletRecharge
    TC->>TC: 用户余额 +MUSD
```

### 路径 B：出金 / 上链同步

```mermaid
sequenceDiagram
    participant MGR as mullet-manager
    participant TC as trade-core
    participant TS as trade-solana
    participant WK as backend Worker
    participant Chain as Solana

    MGR->>TC: 审核通过出金
    TC->>TC: INSERT trade_solana_sync
    TS->>TC: 轮询 sync status=10
    TS->>WK: withdraw / memo API
    WK->>Chain: Privy/Safeheron 签名广播
    TS->>Chain: RPC 确认
    TS->>TC: recordStatusReturn
```

### 路径 C：交易 Memo 镜像

```mermaid
sequenceDiagram
    participant TC as trade-core
    participant TS as trade-solana
    participant WK as backend Worker
    participant Chain as Solana Memo

    TC->>TC: 成交/结算 → INSERT sync (TRADE_RECORD)
    TS->>WK: Solana Memo 请求
    WK->>Chain: Memo 上链
    TS->>TC: recordStatusReturn SUCCESS
```

---

## 鉴权与 API 边界（进程间）

| 调用方 | 被调方 | 协议 | 典型接口 |
|--------|--------|------|---------|
| frontend / manager | blade-auth | HTTPS REST | `/oauth/token` privy_token |
| frontend / manager | trade-core | HTTPS REST + WS | 订单、资产、出金申请 |
| frontend | backend Worker | HTTPS REST | `/api/deposit-*`、`/api/privy` |
| trade-core | trade-solana | Feign | `ISolanajClient` |
| trade-solana | trade-core | Feign | `ITradeCoreClient.walletRecharge` / `recordStatusReturn` |
| trade-solana | backend Worker | HTTP + Service Token | `CfWorkersApi` |
| backend Worker | Privy / Safeheron | HTTPS API | 建钱包、签名、Webhook |
| backend Worker | DeBridge / Jupiter | HTTPS API | 跨链 / Swap |

---

## 本仓库 vs 外部：谁算「几个进程」

| 范围 | 长期运行进程数 | 说明 |
|------|---------------|------|
| **仅 mullet_wallet 仓库** | **3～5** | Worker(1) + trade-solana(1) + 前端静态(2) + 可选 Co-Signer/Substreams |
| **完整生产栈** | **12～18+** | 加上 Nacos、MySQL、Redis、MQ、blade-auth、trade-core、trade-crm 等 |
| **开发本地** | **2～4** | `wrangler dev` + `trade-solana` + `pnpm dev` ×1～2 |

---

## 相关链接

- [[system/overview]] — 五条业务线
- [[system/architecture]] — 四层架构与存储分布
- [[backend/worker-overview]] — Worker Cron 与路由域
- [[trade/trade-solana-sync]] — sync 表消费
- [[wallet/deposit-flow]] / [[wallet/withdrawal-flow]] — 资金端到端
- [[frontend/client-overview]] — 两个前端职责
- 外部：`docs/系统架构设计文档.md` §6 部署架构图
