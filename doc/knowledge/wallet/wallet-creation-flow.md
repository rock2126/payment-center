---
title: 创建钱包完整流程（SOL / ETH / TRON）
module: wallet
type: concept
updated: 2026-06-23
sources:
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/feign/SolanajClientImpl.java
  - backend/src/routes/privy-routes.ts
  - backend/src/routes/deposit-address.ts
  - backend/src/routes/tron-wallet.ts
  - backend/src/routes/server-wallet.ts
  - backend/src/routes/solana-wallet.ts
  - mullet-frontend/src/services/depositService.ts
  - mullet-frontend/src/services/serverWalletService.ts
  - mullet-frontend/src/services/tronWalletService.ts
  - mullet_bladex_4.8.0/trade-service/trade-core/src/main/java/org/trade/core/service/impl/TradeAccountServiceImpl.java
---

## 概述

Mullet 用户充值地址由 **Privy Server Wallet（Mode 2）** 托管，按链分三个独立 Privy 钱包、三套 KV 命名空间。  
**开户只建 SOL**；**ETH / TRON 在用户进入充值流程时懒创建**。

| 链 | 何时创建 | 实现层 | 主接口 |
|----|---------|--------|--------|
| **SOL** | trade-core 开户 | Java Feign → Worker | `POST /feign/client/sync-solana/createWallet` |
| **ETH** | 用户打开充值页 | 前端 → Worker | `GET /api/deposit/address`（推荐）或 `POST /api/server-wallet/create` |
| **TRON** | 用户打开充值页 / 登录预加载 | 前端 → Worker | `GET /api/deposit/address`（推荐）或 `POST /api/tron-wallet/create` |

> **不是 Java 的路径**：`/api/tron-wallet/create`、`/api/server-wallet/create`、`/api/solana-wallet/create`、`/api/deposit/address` 均由 **Cloudflare Worker（TypeScript）** 实现，不经过 `trade-solana`。

---

## 参与方说明

| 参与方 | 角色 | 说明 |
|--------|------|------|
| **用户** | 触发方 | 开户由运营/系统触发；ETH/TRON 在用户打开充值页时懒创建 |
| **mullet-frontend** | 前端 | 充值页调 Worker；旧路径直连 `api.mulletfinance.xyz` |
| **trade-core** | 业务账本（外部 bladex） | 开户 `accountCreate`；回填 `trade_account.pda_token_address` |
| **trade-solana** | Java 链上服务 | Feign 对端；SOL 开户后写 Redis 增量缓存 |
| **backend Worker** | Cloudflare Worker（TypeScript） | 钱包创建路由、KV/D1 持久化；**不经过 Java 的 API 均在此** |
| **Privy** | MPC 托管方 | Mode 2 Server Wallet；`wallets().create({ chain_type })` |
| **Worker KV** | 路由映射 | `solana:` / `evm:` / `tron:` 前缀，按 tradeAccountId 索引 |
| **Worker D1** | 充值地址全量表 | `userDepositAddresses`；Java 轮询 `GET /api/v1/addresses/all` |
| **MySQL** | trade-core 库 | SOL canonical 地址 `pda_token_address` |
| **Java Redis** | 增量缓存 | `privy:active:wallets`（5min TTL）；仅 SOL 开户路径写入 |

---

## 总览：三路径与参与方

```mermaid
flowchart LR
    subgraph 触发方
        U[用户]
        TC[trade-core<br/>accountCreate]
    end

    subgraph 中间层
        FE[mullet-frontend]
        JAVA[trade-solana<br/>Feign]
    end

    subgraph 执行层
        WK[backend Worker]
        PRIVY[Privy<br/>Server Wallet]
    end

    subgraph 持久化
        MYSQL[(MySQL<br/>pda_token_address)]
        KV[(Worker KV)]
        D1[(Worker D1<br/>userDepositAddresses)]
        REDIS[(Java Redis<br/>active wallets)]
    end

    TC -->|路径① SOL 开户| JAVA
    JAVA -->|POST /api/v1/wallet/create| WK
    JAVA --> REDIS
    TC --> MYSQL

    U --> FE
    FE -->|路径② 推荐<br/>GET /api/deposit/address| WK
    FE -->|路径③ 旧路径<br/>POST tron/server-wallet/create| WK

    WK --> PRIVY
    WK --> KV
    WK --> D1
```

| 路径 | 触发方 | 中间层 | Worker 入口 | 典型场景 |
|------|--------|--------|-------------|----------|
| **① SOL 开户** | trade-core | trade-solana (Feign) | `POST /api/v1/wallet/create` | 开户同步建 SOL 钱包 |
| **② 充值页懒创建** | 用户 → 前端 | 无 | `GET /api/deposit/address` | ETH/TRON/SOL 并行 ensure |
| **③ 前端旧路径** | 用户 → 前端 | 无 | `POST /api/tron-wallet/create` 等 | 登录预加载 / 旧 UI |

---

## 路径① SOL 开户（Feign 时序）

```mermaid
sequenceDiagram
    autonumber
    participant TC as trade-core<br/>(业务账本)
    participant JAVA as trade-solana<br/>(Java)
    participant WK as backend Worker
    participant PRIVY as Privy
    participant MYSQL as MySQL<br/>(trade_account)
    participant KV as Worker KV
    participant D1 as Worker D1
    participant REDIS as Java Redis

    Note over TC: accountCreate<br/>is_simulate=false<br/>is_solana_sync=true

    TC->>JAVA: Feign ISolanajClient.createWallet
    JAVA->>JAVA: SolanajClientImpl.createWallet
    JAVA->>WK: POST /api/v1/wallet/create<br/>(内网 Feign，无用户 Token)
    WK->>PRIVY: wallets().create({ chain_type: 'solana' })
    PRIVY-->>WK: walletId + address
    WK->>KV: solana:wallet:trade-account:{id}
    WK->>D1: userDepositAddresses (chainId=SOL)
    WK-->>JAVA: 返回地址
    JAVA->>REDIS: addWalletToCache(address)
    JAVA-->>TC: 返回地址
    TC->>MYSQL: 回填 pda_token_address
```

---

## 路径② 充值页懒创建（推荐，时序）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant FE as mullet-frontend
    participant WK as backend Worker
    participant PRIVY as Privy
    participant KV as Worker KV
    participant D1 as Worker D1

    U->>FE: 打开充值弹窗 / 选链
    FE->>WK: GET /api/deposit/address<br/>?tradeAccountId=&chain=ETH|TRON|SOL<br/>Authorization: Privy Bearer

    Note over WK: 对 SOL/ETH/TRON 并行 ensurePrivyChainWallet

    loop 每条启用链
        WK->>KV: 查 solana:/evm:/tron:wallet:*
        alt KV 无记录
            WK->>PRIVY: wallets().create({ chain_type })
            PRIVY-->>WK: walletId + address
            WK->>KV: 写入映射
            WK->>D1: userDepositAddresses
        else KV 已有（如 SOL 开户已建）
            WK->>WK: 复用，不重复创建
        end
    end

    WK-->>FE: 单链地址 或 三链数组
    FE-->>U: 展示充值地址
```

> **注意**：此路径不写 MySQL、不写 Java Redis；SOL 若路径①已建则直接复用 KV。

---

## 路径③ 前端旧路径（时序）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant FE as mullet-frontend
    participant WK as backend Worker
    participant PRIVY as Privy
    participant KV as Worker KV

    Note over FE: serverWalletService /<br/>tronWalletService<br/>登录预加载 / 旧 UI

    alt TRON
        FE->>WK: POST /api/tron-wallet/create<br/>Privy Bearer
        WK->>PRIVY: wallets().create({ chain_type: 'tron' })
        PRIVY-->>WK: address
        WK->>KV: tron:wallet:*
        Note over WK,D1: ⚠️ 不写 D1 userDepositAddresses
    else ETH / EVM
        FE->>WK: POST /api/server-wallet/create<br/>{ chain, tradeAccountId }
        WK->>PRIVY: wallets().create({ chain_type: 'ethereum' })
        PRIVY-->>WK: address
        WK->>KV: evm:wallet:*（多 EVM 链共用）
        Note over WK,D1: ⚠️ 不写 D1
    else SOL（前端旧入口，非开户）
        FE->>WK: POST /api/solana-wallet/create
        Note over WK: 开户应走路径① Feign，非此接口
    end

    WK-->>FE: 地址
    FE-->>U: 展示 / 缓存
```

---

## 持久化写入对比

```mermaid
flowchart TB
    subgraph 路径
        P1[① SOL 开户 Feign]
        P2[② GET /api/deposit/address]
        P3[③ POST tron/server-wallet/create]
    end

    subgraph 存储
        MYSQL[(MySQL<br/>pda_token_address)]
        KV[(Worker KV)]
        D1[(Worker D1)]
        REDIS[(Java Redis)]
        PRIVY[(Privy<br/>链上真相)]
    end

    P1 --> MYSQL
    P1 --> KV
    P1 --> D1
    P1 --> REDIS
    P1 --> PRIVY

    P2 --> KV
    P2 --> D1
    P2 --> PRIVY

    P3 --> KV
    P3 --> PRIVY
```

---

## 一、SOL — 开户 createWallet（Java 路径）

### 触发时机

trade-core `TradeAccountServiceImpl.accountCreate`：账户组 `is_simulate=false` 且 `is_solana_sync=true` 时，在**本地事务外**调 Feign。

### 调用链

```
trade-core.accountCreate
  → ISyncSolanaClient.createWallet          （bladex 侧 Feign 名）
  → ISolanajClient.createWallet              （本仓库 Feign 名）
  → SolanajClientImpl.createWallet           mpx-trade/.../SolanajClientImpl.java:176
  → CfWorkersApiServiceImpl.createWallet       POST /api/v1/wallet/create
  → privy-routes.ts app.post("/wallet/create") backend/.../privy-routes.ts:881
  → privyNode.wallets().create({ chain_type: 'solana' })
  → trade-core 回填 trade_account.pda_token_address
  → SolanajClientImpl: privyTransactionService.addWalletToCache(address)
```

### 代码位置

| 环节 | 文件 | 行号 |
|------|------|------|
| Feign 接口 | `mpx-trade/.../ISolanajClient.java` | 79-80 |
| Feign 实现 | `mpx-trade/.../SolanajClientImpl.java` | 176-210 |
| 调 Worker | `mpx-trade/.../CfWorkersApiServiceImpl.java` | 103-128 |
| Worker 路由挂载 | `backend/src/index.ts` | 293 |
| Worker 实现 | `backend/src/routes/privy-routes.ts` | 881-1002 |
| trade-core 调用 | `mullet_bladex/.../TradeAccountServiceImpl.java` | 144-154 |
| 实体字段 | `TradeAccountEntity.pdaTokenAddress` | — |

### 持久化

| 存储 | 键/表 | 说明 |
|------|------|------|
| trade-core MySQL | `trade_account.pda_token_address` | 业务 canonical 地址 |
| Worker KV | `solana:wallet:trade-account:{id}` | 路由映射 |
| Worker D1 | `userDepositAddresses`（chainId=SOL） | Java 充值轮询全量列表 |
| Privy | Solana Server Wallet | 链上真相 |
| Java Redis | `privy:active:wallets`（5min） | 增量缓存，见 [[wallet/privy-active-wallets-cache-bug]] |

---

## 二、ETH / TRON — 懒创建（充值页，推荐路径）

### 触发时机

用户打开充值弹窗 / 选链展示地址时，前端带 Privy Bearer Token 请求 Worker。

### 主接口

```
GET /api/deposit/address?tradeAccountId={id}&chain=ETH|TRON|SOL
```

| 项 | 值 |
|---|---|
| 挂载 | `backend/src/index.ts:300` → `app.route('/api/deposit', depositAddressRoutes)` |
| 实现 | `backend/src/routes/deposit-address.ts` |
| 前端 | `mullet-frontend/src/services/depositService.ts:123` |
| Hook | `mullet-frontend/src/hooks/useDepositAddress.ts:70` |

### 行为

- **无论是否传 `chain`**，后端对启用链（SOL/ETH/TRON）**并行**执行 `ensurePrivyChainWallet`
- 传 `chain` 只返回单链；不传返回三链数组
- SOL 若开户已建，复用同一 KV `solana:wallet:trade-account:{id}`，不重复创建

### ensurePrivyChainWallet 逻辑

文件：`backend/src/routes/deposit-address.ts:196-304`

| 链 | Privy chain_type | KV 前缀 | D1 chainId |
|----|-----------------|---------|------------|
| SOL | `solana` | `solana:` | `SOL` |
| ETH | `ethereum` | `evm:` | `ETH` |
| TRON | `tron` | `tron:` | `TRON` |

持久化：**KV + D1 `userDepositAddresses`**（Direct 模式或 SOL 始终写 D1；DeBridge 开启时 ETH/TRON 可能暂不写 D1，见 `DEPOSIT_DEBRIDGE_ENABLED`）。

---

## 三、ETH / TRON — 旧路径（前端直连，仍可用）

前端 `serverWalletService.ts` / `tronWalletService.ts` 直连 `api.mulletfinance.xyz`，**不经过 Java**。

### TRON

```
frontend ensureTronWallet / createServerWallet('tron')
  → POST https://api.mulletfinance.xyz/api/tron-wallet/create
  → backend/src/routes/tron-wallet.ts:59
  → privyNode.wallets().create({ chain_type: 'tron' })
  → 写 KV tron:wallet:* 
  → ⚠️ 不写 D1 userDepositAddresses
```

| 文件 | 行号 |
|------|------|
| `mullet-frontend/src/services/tronWalletService.ts` | 41-58 |
| `mullet-frontend/src/services/serverWalletService.ts` | 65-73 |
| `mullet-frontend/src/hooks/useTronWallet.ts` | 99, 168 |
| `backend/src/routes/tron-wallet.ts` | 59-189 |
| `backend/src/index.ts` | 280 |

### ETH（及 BSC/Base 等 EVM）

```
frontend createServerWallet('ethereum')
  → POST /api/server-wallet/create  { chain, tradeAccountId }
  → backend/src/routes/server-wallet.ts:70
  → privyNode.wallets().create({ chain_type: 'ethereum' })
  → 写 KV evm:wallet:*（EVM 多链共用同一地址）
```

| 文件 | 行号 |
|------|------|
| `mullet-frontend/src/services/serverWalletService.ts` | 117-125 |
| `backend/src/routes/server-wallet.ts` | 70+ |

### SOL（前端旧路径，与开户 Feign 不同入口）

```
POST /api/solana-wallet/create
→ backend/src/routes/solana-wallet.ts:99
```

开户应用 **Feign `/api/v1/wallet/create`**，非此接口。

---

## 四、三路径对比

| 维度 | SOL 开户 Feign | GET /api/deposit/address | POST /api/tron-wallet/create 等 |
|------|---------------|--------------------------|--------------------------------|
| 调用方 | trade-core | 前端 | 前端 |
| 中间层 | Java trade-solana | 无 | 无 |
| 鉴权 | 内网 Feign | Privy Bearer | Privy Bearer |
| 创建时机 | 开户 | 充值页 | 登录预加载 / 旧 UI |
| 写 D1 | ✅（privy-routes） | ✅（ensurePrivyChainWallet） | ❌ TRON/EVM 旧路径不写 |
| 写 Java Redis | ✅ addWalletToCache | ❌ | ❌ |
| 写 trade-core MySQL | ✅ pda_token_address | ❌ | ❌ |

---

## 五、充值轮询如何发现地址

Java `PrivyDepositPollingTask.pollDeposits` 依赖 `getActiveWalletAddresses()` 拿地址列表，再调 Worker `getPendingDeposits`。

地址来源优先级见 [[wallet/privy-active-wallets-cache-bug]]；权威全量列表为 Worker D1 `userDepositAddresses`（`GET /api/v1/addresses/all`）。

**影响**：

- 仅走 `/api/tron-wallet/create` 且未走 `deposit/address` 的 TRON 地址可能**不在 D1**，Java 全量回源扫不到
- SOL 开户写 D1 + Redis 增量缓存，存在缓存完整性问题（见 bug 文档）

---

## 六、Privy 钱包模型

- **Mode 2 Server-owned**：`owner_id = SESSION_SIGNER_ID`（平台 Authorization Key）
- 用户子地址转出 = Privy 签；平台热钱包 = Safeheron 签（见 [[system/architecture]]）
- TRON 为 Privy Tier 2，必须服务端 SDK 创建，客户端 SDK 不支持

---

## 相关链接

- [[trade/trade-core-integration]] — Feign createWallet 协议
- [[wallet/deposit-flow]] — 充值检测到上账
- [[wallet/privy-active-wallets-cache-bug]] — Redis 地址缓存漏扫 bug
- [[frontend/client-overview]] — 前端模块
- 外部：trade-core [[trade/solana-integration]]（bladex）
