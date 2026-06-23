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

## 总览图

```mermaid
flowchart TB
    subgraph Core["trade-core（外部，开户）"]
        AC[accountCreate]
    end

    subgraph Java["trade-solana（Java）"]
        SW[SolanajClientImpl.createWallet]
        CWA[CfWorkersApiServiceImpl.createWallet]
    end

    subgraph FE["mullet-frontend"]
        DEP[getDepositAddress / useDepositAddress]
        SWS[serverWalletService / tronWalletService]
    end

    subgraph WK["backend Worker"]
        V1["POST /api/v1/wallet/create"]
        DA["GET /api/deposit/address"]
        TW["POST /api/tron-wallet/create"]
        EW["POST /api/server-wallet/create"]
        PRIVY[Privy SDK wallets.create]
    end

    AC -->|Feign| SW --> CWA --> V1 --> PRIVY
    DEP --> DA --> PRIVY
    SWS --> TW --> PRIVY
    SWS --> EW --> PRIVY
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
