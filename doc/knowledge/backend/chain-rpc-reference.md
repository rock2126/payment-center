---
title: 链上 RPC 调用参考（Solana / EVM / TRON）
module: backend
type: reference
updated: 2026-06-24
tags:
  - rpc
  - solana
  - evm
  - tron
  - helius
  - ankr
sources:
  - backend/src/routes/deposit-monitor.ts
  - backend/src/routes/privy-routes.ts
  - backend/src/services/musd.ts
  - backend/src/cron/wallet-sweep.ts
  - backend/src/routes/auto-bridge.ts
  - backend/src/routes/server-wallet-bridge.ts
  - backend/src/routes/tron-transaction.ts
  - backend/src/routes/fund-flow.ts
  - backend/src/routes/vault-mlp.ts
  - backend/src/routes/solana-wallet.ts
  - backend/src/cron/reconciliation.ts
  - backend/src/cron/wallet-balance-monitor.ts
---

## 概述

本文档汇总 **backend Worker** 中直接调用 **链节点 RPC / 链 HTTP API** 的方法及其业务含义。

**不包含**（另有独立文档）：

| 类型 | 说明 |
|------|------|
| Privy API | 远程 MPC 签名，非链 RPC → [[backend/privy-api-reference]] |
| Safeheron API | 托管下单/查询，非链 RPC → [[backend/safeheron-api-reference]] |
| Jupiter / LiFi / deBridge HTTP | 聚合器/桥协议 API，非链 RPC |
| TronGrid REST `/v1/accounts/...` | Tron 索引服务，非 Ankr TRON JSON 节点 |

> **mpx-trade（Java）** 另有 SolanaJ `RpcClient` 直连 Solana 做**智能合约**上链（成交/跟单等），与 Worker 充提 RPC 路径分离；见 [[trade/trade-solana-sync]]。

---

## RPC 端点配置

| 链 | 环境变量 | 默认 / 回退 URL |
|----|----------|-----------------|
| **Solana** | `SOLANA_RPC_URL` | `https://rpc.ankr.com/solana/{ANKR_API_KEY}` → `https://api.mainnet-beta.solana.com` |
| **Solana（部分路径）** | `HELIUS_API_KEY` | `https://mainnet.helius-rpc.com/?api-key=...` |
| **Ethereum** | `ETHEREUM_RPC_URL` | `https://rpc.ankr.com/eth/{ANKR_API_KEY}` |
| **BSC** | `BSC_MAINNET_RPC_URL` | `https://rpc.ankr.com/bsc/{ANKR_API_KEY}` |
| **TRON（节点）** | `ANKR_API_KEY` | `https://rpc.ankr.com/premium-http/tron/{ANKR_API_KEY}` |
| **TRON（余额索引）** | `TRONGRID_API_KEY` | `https://api.trongrid.io/v1/accounts/{addr}/tokens` |

**Solana 多端点顺序回退**（`solana-wallet.ts`）：`SOLANA_RPC_URL` → Ankr → `api.mainnet-beta.solana.com`。

---

## 一、Solana JSON-RPC 方法

标准协议：`POST` + `{"jsonrpc":"2.0","method":"...","params":[...]}`

| RPC 方法 | 含义 | 主要调用位置 |
|----------|------|--------------|
| `getTokenAccountsByOwner` | 查某钱包下指定 mint 的 SPL Token 账户及余额 | `deposit-monitor` 入金检测、`fund-flow` ATA 检查、`getSolanaDepositTransaction` |
| `getSignaturesForAddress` | 查地址近期交易签名列表 | `deposit-monitor` 反查充值 txHash |
| `getTransaction` | 拉单笔交易详情（解析转入金额/来源） | `deposit-monitor`、`swap-withdrawal` 确认 |
| `getLatestBlockhash` | 获取最新 blockhash（构建交易） | `privy-routes`、`wallet-sweep`、`vault-mlp`、`musd.ts`（via Connection） |
| `getAccountInfo` | 读账户是否存在 / 原始数据（ATA、PDA） | `privy-routes`、`wallet-sweep`、`vault-mlp`、`musd.ts`、`solana-wallet` |
| `getMultipleAccounts` | 批量读账户（SOL + USDC/USDT ATA 一次查） | `solana-wallet` 余额、`wallet-sweep` 批量扫描、`vault-mlp` |
| `getTokenAccountBalance` | 读单个 Token Account 余额 | `privy-routes` admin drain 查 USDC |
| `getBalance` | 读 SOL 原生余额（lamports） | `wallet-sponsor`、`wallet-balance-monitor`（via Connection） |
| `sendTransaction` | 广播已签名交易（base64） | `privy-routes` Privy 签后 Worker 广播 |
| `sendRawTransaction` | 同上（web3.js Connection 封装） | `musd.ts` MUSD 转账/归集/销毁 |
| `getSignatureStatuses` | 批量查签名确认状态 | `privy-routes`、`reconciliation.ts` 对账、`musd.ts` |
| `getMinimumBalanceForRentExemption` | 估算 ATA 租金（lamports） | `fund-flow` 出金 Gas 预估 |
| `getRecentPrioritizationFees` | 近期优先费（估算 priority fee） | `fund-flow` 出金 Gas 预估 |
| `getSlot` | 当前 slot 高度 | `substreamsIndexer` 索引健康检查 |
| `getParsedAccountInfo` | 读账户并 JSON 解析（MUSD 余额） | `musd.ts` |

### Solana 典型调用链

**入金检测**（`deposit-monitor.ts`）：
```
getTokenAccountsByOwner → 比对 KV 基线
  → getSignaturesForAddress → getTransaction → 得到 txHash
```

**Privy 签 + Worker 广播**（`privy-routes.ts` / `musd.ts`）：
```
getLatestBlockhash → 本地构建 Transaction → Privy signTransaction
  → sendTransaction / sendRawTransaction → getSignatureStatuses 确认
```

---

## 二、EVM JSON-RPC 方法（Ethereum / BSC）

| RPC 方法 | 含义 | 主要调用位置 |
|----------|------|--------------|
| `eth_call` | 只读合约调用（如 `balanceOf`） | `deposit-monitor`、`wallet-sweep`、`auto-bridge`、`server-wallet-bridge` |
| `eth_getBalance` | 查原生币余额（ETH/BNB wei） | `auto-bridge`、`wallet-sweep`、`wallet-balance-monitor`（ethers Provider） |
| `eth_getTransactionCount` | 查 nonce（发交易前） | `auto-bridge`、`server-wallet-bridge` |
| `eth_gasPrice` | 当前 gas 价格 | `auto-bridge`、`server-wallet-bridge`、`wallet-sweep` |
| `eth_estimateGas` | 估算 gas limit | `auto-bridge`、`server-wallet-bridge` |
| `eth_sendRawTransaction` | 广播已签名 raw tx | `auto-bridge`、`server-wallet-bridge` |
| `eth_getTransactionReceipt` | 查交易回执（是否 success） | `server-wallet-bridge` 轮询确认 |

### EVM 典型调用链

**入金余额检测**（`deposit-monitor`）：
```
eth_call(balanceOf selector 0x70a08231...) → 与 KV 基线比对
```

**EVM 桥接 / 归集**（`auto-bridge.ts`）：
```
eth_getBalance → eth_gasPrice → eth_estimateGas → Privy/本地签名
  → eth_sendRawTransaction → eth_getTransactionReceipt
```

**wallet-sweep EVM 原生币清扫**：
```
eth_getBalance → eth_gasPrice → eth_sendRawTransaction（Privy sendTransaction 或 raw）
```

---

## 三、TRON 节点 HTTP API（Ankr premium-http）

Base：`https://rpc.ankr.com/premium-http/tron/{ANKR_API_KEY}/wallet/...`

| API 路径 / 方法 | 含义 | 主要调用位置 |
|-----------------|------|--------------|
| `POST /wallet/getaccount` | 查 TRX 余额（sun） | `wallet-sweep`、`wallet-balance-monitor` |
| `POST /wallet/triggersmartcontract` | 构建 TRC20 合约调用未签名交易 | `auto-bridge`、`wallet-sweep`、`server-wallet-bridge` |
| `POST /wallet/broadcasttransaction` | 广播已签名 TRON 交易 | `tron-transaction`、`auto-bridge`、`wallet-sweep`、`server-wallet-bridge` |

### TronWeb SDK 封装（同一 RPC 后端）

| TronWeb 方法 | 含义 | 调用位置 |
|--------------|------|----------|
| `tronWeb.trx.getBalance` | TRX 余额 | `wallet-sponsor`、`wallet-balance-monitor`、`tron-transaction` |
| `tronWeb.transactionBuilder.sendTrx` | 构建 TRX 转账 | `wallet-sponsor` Gas 赞助 |
| `tronWeb.transactionBuilder.triggerSmartContract` | 构建 TRC20 approve/transfer | `auto-bridge` |
| `tronWeb.trx.sign` / `sendRawTransaction` | 本地签名并广播 | `wallet-sponsor` |
| `tronWeb.trx.ecRecover` | 从签名恢复地址（验签） | `tron-transaction` 赞助广播 |

---

## 四、TronGrid REST（非 Ankr RPC，索引 API）

| HTTP | 含义 | 调用位置 |
|------|------|----------|
| `GET /v1/accounts/{address}/tokens?contract_address=` | 查 TRC20 余额 | `deposit-monitor.checkTronTokenBalance` |

需 Header：`TRON-PRO-API-KEY: {TRONGRID_API_KEY}`

---

## 五、按业务模块汇总

| 模块 | 链 | 主要 RPC 用途 |
|------|-----|-------------|
| **deposit-monitor** | SOL / EVM / TRON | 入金余额检测、反查 txHash |
| **privy-routes** | SOL | blockhash、ATA 检查、Privy 签后 `sendTransaction`、状态查询 |
| **musd.ts** | SOL | MUSD/USDC 转账、burn、归集；blockhash + sendRawTransaction |
| **wallet-sweep** Cron | SOL / EVM / TRON | 兜底归集、批量余额扫描 |
| **auto-bridge** Cron | EVM / TRON | 跨链桥 approve + bridge 交易构建与广播 |
| **server-wallet-bridge** | EVM / TRON | 用户 Server Wallet 跨链 deBridge |
| **tron-transaction** | TRON | Privy 签 TRON tx + broadcast + 赞助 |
| **wallet-sponsor** | SOL / EVM / TRON | Faucet 查余额、发 Gas |
| **fund-flow** | SOL | 出金 Gas/ATA 费用估算 API |
| **vault-mlp** | SOL | MLP 金库链上读账户 + 申购/赎回广播 |
| **solana-wallet** | SOL | 用户余额 `getMultipleAccounts`、批量 RPC 回退 |
| **swap-withdrawal** | SOL | Swap 后 `getTransaction` 确认 |
| **reconciliation** Cron | SOL | `getSignatureStatuses` 三方对账 |
| **wallet-balance-monitor** Cron | SOL / EVM / TRON | 平台/热钱包余额告警 |
| **substreamsIndexer** | SOL | `getSlot` 索引滞后检测 |

---

## 六、Worker HTTP 端点（间接使用 RPC）

以下 **对外 HTTP 接口** 内部会调 RPC，但不是 RPC 本身：

| Worker 路由 | 含义 |
|-------------|------|
| `GET /api/deposit-monitor/check/:chain/:address` | 手动触发单地址余额检测（内部 RPC） |
| `GET /api/deposit-monitor/debug/:chain/:address` | 调试余额 + KV 基线 |
| `POST /api/deposit-monitor/scan` | 手动全量入金扫描 |
| `GET /api/solana-wallet/balance` | 查 SOL + SPL 余额 |
| `GET /api/fund-flow/...`（Gas 预估） | 读 RPC 估算出金成本 |
| `GET /api/v1/transactions/:id` | 可能 RPC 补查 Solana 交易状态 |
| `POST /api/tron-transaction/broadcast` | 广播已签 TRON tx |
| `POST /api/tron-transaction/sponsor` | 赞助 + 广播 TRON tx |

---

## 七、与 Privy / Safeheron 的分工（再强调）

```
┌─────────────────────────────────────────────────────────────┐
│  需要链上读/写 raw transaction  →  Worker 调 RPC            │
│  需要用户/平台 MPC 签名         →  Privy / Safeheron API   │
│  签名完成后广播（Privy 路径）   →  Worker 调 sendTransaction│
│  签名完成后广播（Safeheron）    →  Safeheron 内部完成，无 RPC │
└─────────────────────────────────────────────────────────────┘
```

---

## 相关链接

- [[system/external-services-overview]] — 全平台第三方与内部服务全景
- [[wallet/deposit-withdrawal-sequence]] — 入金/出金时序（含 RPC 检测节点）
- [[wallet/worker-deposit-detection-issuance]] — deposit-monitor 专项
- [[backend/worker-overview]] — Cron 与模块地图
- [[backend/privy-api-reference]] — Privy 签名 API
- [[backend/safeheron-api-reference]] — Safeheron 托管 API
- `backend/docs/payment-limits-config.md` — 入金最低额与 RPC 扫描策略
