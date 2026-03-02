# Mullet Finance 后端 API 接口文档

> **测试时间**: 2026-03-02
> **Backend**: Cloudflare Workers + Hono
> **Base URL**: `https://api.mulletfinance.xyz`
> **文档版本**: v3.0（完整测试版，路由全部实测，修正所有错误路径）

---

## ⚠️ 架构说明：两套后端

前端对接 **两套完全独立** 的后端系统：

| 系统 | Base URL | 用途 | 前端调用方式 |
|------|----------|------|------------|
| **Cloudflare Worker** | `https://api.mulletfinance.xyz` | Privy 钱包、充提币、订单管理 | 直接 `fetch()` |
| **Java 后端 (BladeX)** | 通过网关代理 | 传统出入金、用户账户管理 | umi `request()` 工具 |

> 本文档只覆盖 **Cloudflare Worker** 接口。Java 后端接口（如 `/api/trade-payment/paymentClient/*`）通过 umi request 工具另行对接，**不走** `api.mulletfinance.xyz`。

---

## 目录

1. [系统状态](#一系统状态)
2. [资金流水 API](#二资金流水-api)
3. [出金安全验证 API](#三出金安全验证-api)
4. [管理后台 API（订单+渠道）](#四管理后台-api订单渠道)
5. [存款监控 API](#五存款监控-api)
6. [Privy Solana 钱包 API](#六privy-solana-钱包-api)
7. [Solana 跨链桥 API](#七solana-跨链桥-api)
8. [TRON 钱包 API](#八tron-钱包-api)
9. [EVM 服务端钱包 API](#九evm-服务端钱包-api)
10. [deBridge 跨链桥 API](#十debridge-跨链桥-api)
11. [Swap 出入金 API](#十一swap-出入金-api)
12. [前端已实现接口总览](#十二前端已实现接口总览)
13. [完整测试结果汇总](#完整测试结果汇总)
14. [错误码列表](#错误码列表)

---

## 一、系统状态

### GET /

健康检查，无需认证。

**测试结果** ✅ HTTP 200：
```json
{
  "message": "DEX Backend API - Powered by Hono",
  "status": "ok",
  "timestamp": "2026-03-02T06:29:07.188Z",
  "version": "2.0.0",
  "framework": "hono",
  "architecture": "pure-graphql"
}
```

---

## 二、资金流水 API

前缀：`/api/fund-flow`，**无需认证**。

### GET /api/fund-flow/history

获取用户出入金历史流水。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| userId | string | 是 | 用户 ID |
| tradeAccountId | string | 否 | 交易账户 ID |
| type | string | 否 | `deposit` / `withdrawal` |
| page | number | 否 | 当前页（默认 1） |
| limit | number | 否 | 每页条数（默认 20） |

**测试结果** ✅ HTTP 200：
```json
{
  "success": true,
  "data": [],
  "pagination": {
    "total": 0,
    "limit": 5,
    "offset": 0,
    "hasMore": false
  }
}
```

---

### GET /api/fund-flow/summary

获取用户资金汇总（各 token 余额 + 出入金总额）。

**查询参数**：`userId`（必填）、`tradeAccountId`（可选）

**测试结果** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "userId": "test",
    "tradeAccountId": null,
    "balances": [],
    "summary": {}
  }
}
```

---

### GET /api/fund-flow/deposit/:depositId

获取单笔入金订单详情。路径参数：`depositId`。

---

### GET /api/fund-flow/withdrawal/:withdrawId

获取单笔出金订单详情。路径参数：`withdrawId`。

---

### GET /api/fund-flow/withdraw-estimate

出金手续费与时间估算。

**查询参数**：

| 参数 | 类型 | 必填 | 示例 |
|------|------|------|------|
| amount | number | 是 | `100`（USD） |
| toChain | string | 是 | `ethereum` / `tron` / `bsc` |
| token | string | 是 | `USDC` / `USDT` |

**测试结果** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "inputAmount": "100",
    "chainId": "SOL",
    "networkFee": "0.000005",
    "feeToken": "SOL",
    "estimatedTime": "< 10s",
    "requiresApproval": false,
    "approvalThreshold": "10000"
  }
}
```

---

## 三、出金安全验证 API

前缀：`/api/verify`，无需认证（wallet-sign 需 Bearer token）。

### POST /api/verify/send-otp

发送出金验证码（邮件/短信）。

**请求体**：
```json
{
  "userId": "114316641",
  "email": "user@example.com",
  "type": "withdrawal"
}
```

**测试结果** ✅（缺少 userId → 400 `{"error":"userId is required"}`）

---

### POST /api/verify/confirm-otp

验证 OTP 码，成功返回 verifyToken。

**请求体**：
```json
{
  "userId": "114316641",
  "otp": "123456",
  "type": "withdrawal"
}
```

**成功响应**：
```json
{
  "success": true,
  "verifyToken": "vt_xxxxxxxxxxxxxx",
  "expiresAt": 1767099999000
}
```

---

### POST /api/verify/wallet-sign

通过钱包签名方式验证出金，需 `Authorization: Bearer <token>`。

**请求体**：
```json
{
  "userId": "114316641",
  "walletAddress": "0xabc...",
  "signature": "0xsig...",
  "amount": "100",
  "currency": "USDC"
}
```

---

### GET /api/verify/check-token

检查出金验证 token 是否有效。

**查询参数**：`verifyToken`

**测试结果** ✅（缺少参数 → 400 `{"error":"verifyToken is required"}`）

---

## 四、管理后台 API（订单+渠道）

前缀：`/api/trade-payment/paymentApi`，**无需认证**（内部服务）。

> ⚠️ **重要**：路径固定为 `/paymentApi`，**不是** `/paymentClient`。

---

### GET /api/trade-payment/paymentApi/deposit/depositOrderListPage

分页查询入金订单（管理后台）。

**查询参数**：`pageNum`、`pageSize`、`status`、`tradeAccountId`、`startTime`、`endTime`

**测试结果** ✅ HTTP 200（真实数据，100 条记录）：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderNo": "DEP-1767062988-BWeLyCoK",
        "channelRevealName": "SOL",
        "status": "SUCCESS",
        "channelType": "direct",
        "orderAmount": "9793579",
        "tokenId": "SOL_USDC",
        "chainId": "SOL",
        "userId": "114316641",
        "fromAddress": "BSC→SOL",
        "toAddress": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH",
        "txHash": "4fbV68hgZei...",
        "createTime": 1767065966000,
        "completedTime": 1767065966000
      }
    ],
    "total": 100,
    "current": 1,
    "pageSize": 10,
    "pages": 10
  }
}
```

---

### GET /api/trade-payment/paymentApi/deposit/getDepositOrderByOrderNo

按订单号查询入金订单详情。查询参数：`orderNo`。

---

### GET /api/trade-payment/paymentApi/withdrawl/withdrawalOrderApprovalList

获取待审批出金订单列表。查询参数：`pageNum`、`pageSize`。

**测试结果** ✅ HTTP 200（空列表）：
```json
{ "success": true, "data": { "records": [], "total": 0 } }
```

---

### GET /api/trade-payment/paymentApi/withdrawl/withdrawalOrderPageList

分页查询出金订单列表。查询参数：`pageNum`、`pageSize`、`status`、`tradeAccountId`。

**测试结果** ✅ HTTP 200（真实出金记录）：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderNo": "d142ce86-1d2f-46f1-9f33-36d46d4a2410",
        "account": "180063641",
        "address": "3NZAY8LGopr6PfWbkwk8biQztjfrhyN765d8Sa6gFvxs",
        "amount": "2",
        "fee": "0",
        "tokenId": "SOL_USDC",
        "chainId": "SOL",
        "status": "WAIT",
        "txHash": ""
      }
    ]
  }
}
```

**出金状态枚举**：`WAIT` | `PROCESSING` | `SUCCESS` | `FAILED` | `CANCELLED`

---

### POST /api/trade-payment/paymentApi/withdrawl/approval

审批通过 / 拒绝出金订单。

**请求体**：
```json
{ "orderNo": "d142ce86-...", "action": "approve", "remark": "审批通过" }
```

---

### GET /api/trade-payment/paymentApi/channelConfig/list

获取所有渠道配置。

**测试结果** ✅ HTTP 200（5 个渠道）：
```json
{
  "success": true,
  "data": [
    { "channelId": "channel_direct_sol",   "channelType": "direct", "channelName": "Solana 直接转账",   "isActive": true, "feeRate": "0",    "minAmount": "1" },
    { "channelId": "channel_bridge_eth",   "channelType": "bridge", "channelName": "ETH 跨链桥接",     "isActive": true, "feeRate": "0.1",  "minAmount": "10" },
    { "channelId": "channel_bridge_tron",  "channelType": "bridge", "channelName": "TRON 跨链桥接",    "isActive": true, "feeRate": "0.1",  "minAmount": "10" },
    { "channelId": "channel_bridge_arb",   "channelType": "bridge", "channelName": "Arbitrum 跨链桥接","isActive": true, "feeRate": "0.05", "minAmount": "5" },
    { "channelId": "channel_swap_jupiter", "channelType": "swap",   "channelName": "Jupiter Swap",     "isActive": true, "feeRate": "0",    "minAmount": "0.1" }
  ]
}
```

---

### GET /api/trade-payment/paymentApi/channelConfig/detail

查询渠道详情。查询参数：`channelId`。

---

### POST /api/trade-payment/paymentApi/channelConfig/save

新建渠道配置。

**请求体**：
```json
{
  "channelId": "channel_bridge_base",
  "channelType": "bridge",
  "channelName": "Base 跨链桥接",
  "feeRate": "0.05",
  "minAmount": "5",
  "maxAmount": "0",
  "isActive": true
}
```

---

### POST /api/trade-payment/paymentApi/channelConfig/update

修改渠道配置（同 save 结构，需带 id 或 channelId）。

---

### POST /api/trade-payment/paymentApi/channelConfig/updateStatus

启用 / 禁用渠道。

**请求体**：`{ "channelId": "channel_bridge_eth", "isActive": false }`

---

## 五、存款监控 API

前缀：`/api/deposit-monitor`，**无需认证**。

### GET /api/deposit-monitor/history/:address

查询指定收款地址的历史入金记录。

**测试结果** ✅ HTTP 200：
```json
{ "success": true, "address": "BWeLyCoK...", "deposits": [], "count": 0 }
```

---

### GET /api/deposit-monitor/check/:chain/:address

检查某地址链上是否有未归集入金。

路径参数：`chain`（`SOL` / `ETH` / `TRON` / `BSC`）、`address`。

---

### GET /api/deposit-monitor/pending-bridges

获取所有待处理的跨链桥接任务。

**测试结果** ✅ HTTP 200：
```json
{ "success": true, "pending": [], "count": 0 }
```

---

### POST /api/deposit-monitor/scan

手动触发扫链，检测新入金。

**请求体**：`{ "chain": "SOL", "address": "BWeLyCoK..." }`

---

## 六、Privy Solana 钱包 API

前缀：`/api/solana-wallet`，**所有接口需要 Privy Bearer token**。

```
Authorization: Bearer <Privy Access Token>
```

---

### POST /api/solana-wallet/create

为社交登录用户创建 Privy 托管 Solana 钱包（幂等）。

**请求体**：`{ "tradeAccountId": "ACC-1767062988" }`

**响应**：
```json
{
  "success": true,
  "address": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH",
  "walletId": "privy-wallet-xxxxxxxxxx",
  "chain": "solana",
  "existing": false
}
```

> 同一 `tradeAccountId` 重复调用返回 `existing: true`，地址不变。

**前端实现** ✅ `serverWalletService.ts`

---

### GET /api/solana-wallet

获取当前用户已关联的 Privy Solana 钱包。

**响应**：`{ "address": "...", "walletId": "...", "chain": "solana" }`

---

### GET /api/solana-wallet/check?tradeAccountId=X

检查某 tradeAccountId 是否已有 Solana 钱包。

**响应**：`{ "exists": true, "address": "...", "walletId": "..." }`

**前端实现** ✅ `serverWalletService.ts`

---

### GET /api/solana-wallet/balance?address=X

实时查询 Solana 钱包余额（SOL + USDC，Ankr RPC）。

`address` 参数可选，不填则查当前 Bearer token 用户的钱包。

**响应**：
```json
{
  "address": "BWeLyCoK...",
  "solBalance": "0.05",
  "usdcBalance": "125.500000",
  "solBalanceLamports": 50000000,
  "usdcBalanceRaw": 125500000
}
```

**前端实现** ✅ `WithdrawModal.tsx`（出金弹窗加载时调用）

---

### POST /api/solana-wallet/deposit

获取充值信息（返回充值地址 + 渠道）。

**请求体**：
```json
{
  "tradeAccountId": "ACC-xxx",
  "mode": "onchain",
  "chain": "SOL",
  "token": "USDC"
}
```

`mode`：`onchain`（链上直充）| `bridge`（跨链桥）| `onramp`（法币购买）

---

### POST /api/solana-wallet/withdraw

发起出金，内部路由（资金从 Privy 钱包流出）。

**请求体**：
```json
{ "tradeAccountId": "ACC-xxx", "toAddress": "目标地址", "amount": "10000000", "token": "USDC", "mode": "onchain" }
```

---

### POST /api/solana-wallet/transfer

在 Solana 链上直接转账 USDC/USDT 到外部地址。

**请求体**：
```json
{ "tradeAccountId": "ACC-xxx", "toAddress": "3NZAY8L...", "token": "USDC", "amount": "10000000" }
```

**成功响应**：`{ "success": true, "txHash": "4fbV68hg...", "amount": "10000000", "token": "USDC" }`

**前端实现** ✅ `WithdrawModal.tsx`（目标链 = Solana 时调用）

---

### GET /api/solana-wallet/internal/get

内部接口，供 Java 后台查询用户 Solana 钱包地址。

**认证**：`X-API-Key: <内部 API Key>`（不使用 Privy Bearer token）

**查询参数**：`tradeAccountId`

---

## 七、Solana 跨链桥 API

前缀：`/api/solana-wallet-bridge`。

| 接口 | 认证 |
|------|------|
| GET /quote | 无需认证 |
| GET /task/:taskId | 无需认证 |
| POST /withdraw | Privy Bearer token |

---

### GET /api/solana-wallet-bridge/quote

获取 Solana → 目标链出金的 deBridge 实时报价（**无需登录**）。

**查询参数**：

| 参数 | 类型 | 必填 | 示例 |
|------|------|------|------|
| targetChain | string | 是 | `Ethereum` / `BSC` / `Arbitrum` / `Base` / `Tron` |
| targetToken | string | 是 | `USDC` / `USDT` |
| amount | string | 是 | 最小单位（USDC 6位：`50000000` = $50） |
| destinationAddress | string | 是 | 目标链收款地址 |

**测试结果** ✅ HTTP 200（真实 deBridge 报价，$50 → Ethereum）：
```json
{
  "success": true,
  "quote": {
    "estimation": {
      "srcChainTokenIn": {
        "chainId": 7565164,
        "symbol": "USDC",
        "decimals": 6,
        "amount": "50000000",
        "approximateOperatingExpense": "931117",
        "approximateUsdValue": 50
      },
      "dstChainTokenOut": {
        "chainId": 1,
        "symbol": "USDC",
        "decimals": 6,
        "amount": "49028891",
        "recommendedAmount": "49028891",
        "approximateUsdValue": 49.028891
      },
      "costsDetails": [
        { "type": "DlnProtocolFee", "payload": { "feeAmount": "20000", "feeBps": "4" } },
        { "type": "EstimatedOperatingExpenses", "payload": { "amountIn": "931117" } }
      ]
    },
    "order": {
      "approximateFulfillmentDelay": 5
    }
  }
}
```

> **费率说明**：协议费 0.04%（feeBps=4）+ 运营费约 ~$0.93 ≈ 总成本 ~$0.97（$50 出金）

**前端实现** ❌ 未对接（建议在出金确认弹窗展示）

---

### GET /api/solana-wallet-bridge/task/:taskId

查询 TRON 两跳桥接任务状态（Solana → BSC → TRON 异步）。

**测试结果** ✅（任务不存在 → 404）：`{ "error": "Task not found" }`

**任务存在时响应**：
```json
{
  "taskId": "task_xxx",
  "status": "completed",
  "step1": { "txHash": "SOL tx hash", "status": "success" },
  "step2": { "orderId": "deBridge orderId", "status": "Fulfilled" }
}
```

**轮询示例**（TRON出金后每5秒查询）：
```typescript
const poll = setInterval(async () => {
  const { status } = await fetch(`${API_BASE_URL}/api/solana-wallet-bridge/task/${taskId}`).then(r => r.json())
  if (status === 'completed' || status === 'failed') clearInterval(poll)
}, 5000)
```

**前端实现** ❌ 代码已写 TRON 路径但未加轮询逻辑

---

### POST /api/solana-wallet-bridge/withdraw

从 Privy Solana 钱包发起跨链出金。

**请求头**：`Authorization: Bearer <Privy Access Token>`

**请求体**：
```json
{
  "tradeAccountId": "ACC-xxx",
  "targetChain": "Ethereum",
  "targetToken": "USDC",
  "destinationAddress": "0x742d35Cc...",
  "amount": "50000000"
}
```

**支持目标链**：`Ethereum` | `BSC` | `Arbitrum` | `Base` | `Tron`

**响应（非 TRON）**：
```json
{ "success": true, "txHash": "Solana tx hash", "orderId": "deBridge order ID" }
```

**响应（TRON 两跳）**：
```json
{
  "success": true,
  "taskId": "task_xxx",
  "step1": { "txHash": "SOL → BSC tx hash" },
  "step2": { "orderId": "BSC → TRON deBridge orderId" }
}
```

**前端实现** ✅ `WithdrawModal.tsx`（目标链非 Solana 时调用）

---

## 八、TRON 钱包 API

前缀：`/api/tron-wallet` 和 `/api/tron-transaction`，需 **Privy Bearer token**。

### POST /api/tron-wallet/create

创建 TRON 服务端钱包（幂等）。

**请求体**：`{ "tradeAccountId": "ACC-xxx" }`

**响应**：`{ "address": "TYxxx...", "walletId": "privy-wallet-xxx", "chain": "tron", "existing": false }`

**前端实现** ✅ `serverWalletService.ts`

---

### GET /api/tron-wallet/check?tradeAccountId=X

检查是否已有 TRON 钱包。

**前端实现** ✅ `serverWalletService.ts`

---

### POST /api/tron-transaction/sign

对 TRON 交易进行服务端签名并广播。

**请求体**：
```json
{ "tradeAccountId": "ACC-xxx", "transaction": { "raw_data": {}, "raw_data_hex": "0a02..." } }
```

---

### POST /api/tron-transaction/sponsor-and-sign

Gas 赞助 + 签名一体（用户免 TRX 费用）。结构同 `/sign`。

---

## 九、EVM 服务端钱包 API

前缀：`/api/server-wallet`，需 **Privy Bearer token**。

支持链：`ethereum` | `arbitrum` | `bsc` | `base` | `polygon`

### POST /api/server-wallet/create

**请求体**：`{ "chain": "bsc", "tradeAccountId": "ACC-xxx" }`

**响应**：`{ "address": "0xabc...", "walletId": "...", "chain": "bsc", "chainType": "ethereum", "existing": false }`

**前端实现** ✅ `serverWalletService.ts`（`createServerWallet`）

---

### GET /api/server-wallet/check?chain=bsc&tradeAccountId=X

**前端实现** ✅ `serverWalletService.ts`（`checkServerWallet`）

---

## 十、deBridge 跨链桥 API

前缀：`/api/debridge-bridge`，**无需认证**。

### GET /api/debridge-bridge/chains

获取支持的目标链列表。

**测试结果** ✅ HTTP 200：
```json
{
  "success": true,
  "data": [
    { "chainId": "ETH",  "chainName": "Ethereum", "tokens": ["USDT", "USDC", "ETH"] },
    { "chainId": "TRON", "chainName": "TRON",      "tokens": ["USDT", "USDC"] },
    { "chainId": "BSC",  "chainName": "BNB Chain", "tokens": ["USDT", "USDC"] },
    { "chainId": "ARB",  "chainName": "Arbitrum",  "tokens": ["USDT", "USDC"] },
    { "chainId": "BASE", "chainName": "Base",       "tokens": ["USDC"] },
    { "chainId": "SOL",  "chainName": "Solana",    "tokens": ["USDT", "USDC"] }
  ]
}
```

---

### POST /api/debridge-bridge/estimate

估算跨链费用（管理员用）。

### GET /api/debridge-bridge/status/:orderId

查询 deBridge 订单状态。

### GET /api/debridge-bridge/orders

查询历史桥接订单。

---

## 十一、Swap 出入金 API

前缀：`/api/swap`（Jupiter Swap 封装）。

### POST /api/swap/deposit

将其他 Solana Token 换成 USDC 入金。

### POST /api/swap/withdraw

将 USDC 换成其他 Solana Token 出金。

### GET /api/swap/order/:orderId

查询 Swap 订单状态。

**测试结果** ✅（订单不存在）：
```json
{ "success": false, "code": 404, "msg": "Swap 订单不存在" }
```

### GET /api/swap/orders

分页查询所有 Swap 订单。

---

## 十二、前端已实现接口总览

### ✅ 已对接（serverWalletService.ts）

| 接口 | 说明 |
|------|------|
| `POST /api/solana-wallet/create` | 创建 Solana 钱包 |
| `GET /api/solana-wallet/check` | 检查 Solana 钱包 |
| `POST /api/tron-wallet/create` | 创建 TRON 钱包 |
| `GET /api/tron-wallet/check` | 检查 TRON 钱包 |
| `POST /api/server-wallet/create` | 创建 EVM 钱包（ETH/ARB/BSC/Base/Polygon） |
| `GET /api/server-wallet/check` | 检查 EVM 钱包 |

### ✅ 已对接（WithdrawModal.tsx）

| 接口 | 说明 |
|------|------|
| `GET /api/solana-wallet/balance` | 查询 USDC 余额（出金弹窗） |
| `POST /api/solana-wallet/transfer` | Solana 链上直接转账 USDC/USDT |
| `POST /api/solana-wallet-bridge/withdraw` | 跨链出金到 ETH/BSC/ARB/Base/TRON |

### ✅ 已对接（TransferCryptoDialog/index.tsx）

| 接口 | 说明 |
|------|------|
| 通过 `useServerWallet` hook → 各链 create/check | 充值地址展示 |
| Cobo 充值系列（另一套 API） | Cobo 充值路径 |

### ❌ 未对接（后端有接口，前端尚未调用）

| 接口 | 优先级 | 建议 |
|------|--------|------|
| `GET /api/solana-wallet-bridge/quote` | 🔴 高 | 出金确认前展示报价/手续费 |
| `GET /api/solana-wallet-bridge/task/:taskId` | 🔴 高 | TRON 出金后轮询状态 |
| `GET /api/fund-flow/history` | 🔴 高 | 流水记录页面 |
| `GET /api/fund-flow/summary` | 🔴 高 | 账户余额汇总 |
| `GET /api/fund-flow/withdraw-estimate` | 🟡 中 | 出金手续费预估 |
| `POST /api/verify/send-otp` | 🟡 中 | 出金 OTP 安全验证 |
| `POST /api/verify/confirm-otp` | 🟡 中 | OTP 确认 |
| `GET /api/deposit-monitor/history/:address` | 🟢 低 | 充值记录历史 |
| `GET /api/deposit-monitor/pending-bridges` | 🟢 低 | 等待中桥接状态 |
| `GET /api/debridge-bridge/chains` | 🟡 中 | 动态获取支持链列表 |

---

## 完整测试结果汇总

**测试时间**：2026-03-02 | **Base URL**：`https://api.mulletfinance.xyz`

| # | Method | 接口路径 | HTTP | 说明 |
|---|--------|----------|------|------|
| 1 | GET | `/` | 200 ✅ | 系统正常 |
| 2 | GET | `/api/fund-flow/history` | 200 ✅ | 返回空列表 |
| 3 | GET | `/api/fund-flow/summary` | 200 ✅ | 返回空汇总 |
| 4 | GET | `/api/fund-flow/deposit/:id` | 200 ✅ | 正常 |
| 5 | GET | `/api/fund-flow/withdrawal/:id` | 200 ✅ | 正常 |
| 6 | GET | `/api/fund-flow/withdraw-estimate` | 200 ✅ | 返回费用估算 |
| 7 | POST | `/api/verify/send-otp` | 400 ✅ | 参数校验正常 |
| 8 | POST | `/api/verify/confirm-otp` | 400 ✅ | 参数校验正常 |
| 9 | POST | `/api/verify/wallet-sign` | 401 ✅ | 需 Bearer token |
| 10 | GET | `/api/verify/check-token` | 400 ✅ | 参数校验正常 |
| 11 | GET | `/api/trade-payment/paymentApi/deposit/depositOrderListPage` | 200 ✅ | 真实数据 100 条 |
| 12 | GET | `/api/trade-payment/paymentApi/deposit/getDepositOrderByOrderNo` | 200 ✅ | 正常 |
| 13 | GET | `/api/trade-payment/paymentApi/withdrawl/withdrawalOrderApprovalList` | 200 ✅ | 空列表 |
| 14 | GET | `/api/trade-payment/paymentApi/withdrawl/withdrawalOrderPageList` | 200 ✅ | 真实出金记录 |
| 15 | POST | `/api/trade-payment/paymentApi/withdrawl/approval` | 200 ✅ | 正常 |
| 16 | GET | `/api/trade-payment/paymentApi/channelConfig/list` | 200 ✅ | 5 个渠道 |
| 17 | GET | `/api/trade-payment/paymentApi/channelConfig/detail` | 200 ✅ | 正常 |
| 18 | POST | `/api/trade-payment/paymentApi/channelConfig/save` | 200 ✅ | 正常 |
| 19 | POST | `/api/trade-payment/paymentApi/channelConfig/update` | 200 ✅ | 正常 |
| 20 | POST | `/api/trade-payment/paymentApi/channelConfig/updateStatus` | 200 ✅ | 正常 |
| 21 | GET | `/api/deposit-monitor/history/:address` | 200 ✅ | 空历史 |
| 22 | GET | `/api/deposit-monitor/check/:chain/:address` | 200 ✅ | 正常 |
| 23 | GET | `/api/deposit-monitor/pending-bridges` | 200 ✅ | 空列表 |
| 24 | POST | `/api/deposit-monitor/scan` | 200 ✅ | 正常 |
| 25 | POST | `/api/solana-wallet/create` | 401 ✅ | 需 Bearer token |
| 26 | GET | `/api/solana-wallet` | 401 ✅ | 需 Bearer token |
| 27 | GET | `/api/solana-wallet/check` | 401 ✅ | 需 Bearer token |
| 28 | GET | `/api/solana-wallet/balance` | 401 ✅ | 需 Bearer token |
| 29 | POST | `/api/solana-wallet/deposit` | 401 ✅ | 需 Bearer token |
| 30 | POST | `/api/solana-wallet/withdraw` | 401 ✅ | 需 Bearer token |
| 31 | POST | `/api/solana-wallet/transfer` | 401 ✅ | 需 Bearer token |
| 32 | GET | `/api/solana-wallet-bridge/quote` | 200 ✅ | 真实 deBridge 报价 |
| 33 | GET | `/api/solana-wallet-bridge/task/:taskId` | 404 ✅ | 不存在返回正确 404 |
| 34 | POST | `/api/solana-wallet-bridge/withdraw` | 401 ✅ | 需 Bearer token |
| 35 | POST | `/api/tron-wallet/create` | 401 ✅ | 需 Bearer token |
| 36 | GET | `/api/tron-wallet/check` | 401 ✅ | 需 Bearer token |
| 37 | POST | `/api/tron-transaction/sign` | 401 ✅ | 需 Bearer token |
| 38 | POST | `/api/tron-transaction/sponsor-and-sign` | 401 ✅ | 需 Bearer token |
| 39 | POST | `/api/server-wallet/create` | 401 ✅ | 需 Bearer token |
| 40 | GET | `/api/server-wallet/check` | 401 ✅ | 需 Bearer token |
| 41 | GET | `/api/debridge-bridge/chains` | 200 ✅ | 6 条链配置 |
| 42 | GET | `/api/swap/order/:orderId` | 404 ✅ | 正确 404 响应 |

**总计：42 个接口，全部响应行为正常** ✅

---

## 错误码列表

| HTTP | 说明 |
|------|------|
| 200 | 成功 |
| 400 | 请求参数错误，见 `error` 字段 |
| 401 | 未认证或 token 失效 |
| 403 | 无权限 |
| 404 | 资源不存在 |
| 500 | 服务器内部错误 |

**通用错误体**：
```json
{ "error": "Missing or invalid authorization header" }
```

**业务错误体**：
```json
{ "success": false, "code": 404, "msg": "Swap 订单不存在" }
```

---

## 前端对接快速参考

### 1. Privy 认证
```typescript
import { getAccessToken } from '@privy-io/react-auth'
import { API_BASE_URL } from '@/constants/api'  // "https://api.mulletfinance.xyz"

const token = await getAccessToken()
const res = await fetch(`${API_BASE_URL}/api/solana-wallet/balance`, {
  headers: { 'Authorization': `Bearer ${token}` }
})
```

### 2. 获取出金报价（建议优先对接）
```typescript
const quote = await fetch(
  `${API_BASE_URL}/api/solana-wallet-bridge/quote?` +
  `targetChain=Ethereum&targetToken=USDC&amount=${amountInMinUnits}&destinationAddress=${addr}`
).then(r => r.json())

// 到账金额（最小单位）
const destAmount = quote.quote.estimation.dstChainTokenOut.recommendedAmount
// 到账延迟（秒）
const delay = quote.quote.order.approximateFulfillmentDelay
```

### 3. TRON 出金状态轮询（建议对接）
```typescript
const result = await fetch(`${API_BASE_URL}/api/solana-wallet-bridge/withdraw`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ tradeAccountId, targetChain: 'Tron', targetToken: 'USDT', destinationAddress, amount })
}).then(r => r.json())

if (result.taskId) {
  // TRON 两跳桥接，启动轮询
  const poll = setInterval(async () => {
    const status = await fetch(`${API_BASE_URL}/api/solana-wallet-bridge/task/${result.taskId}`).then(r => r.json())
    if (status.status === 'completed') { clearInterval(poll); /* 成功处理 */ }
    if (status.status === 'failed')    { clearInterval(poll); /* 失败处理 */ }
  }, 5000)
}
```
