# Transfer API 指南

## 概述

`/api/v1/transfer` 接口用于处理 mpx-trade 的内部转账操作，支持消费(扣款)和退款两种场景。

该接口使用 **Privy Server Wallet** 进行 SPL Token (USDC) 转账，完全基于 Privy SDK 实现，无需 Cobo。

---

## 支持的场景

### 1. 退款 (changeType=4)

从协议金库(LB/LD)转账到用户钱包。

| 字段 | 值 |
|------|-----|
| **fromAddress** | LB/LD 钱包 `5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS` |
| **toAddress** | 用户 Privy 钱包地址 |
| **签名密钥** | `LB_LD_PRIVATE_KEY` |
| **场景** | 用户平仓盈利、订单取消退款等 |

### 2. 消费 (changeType=3)

从用户钱包转账到协议金库(LB/LD)。

| 字段 | 值 |
|------|-----|
| **fromAddress** | 用户 Privy 钱包地址 |
| **toAddress** | LB/LD 钱包或其他目标地址 |
| **签名密钥** | `SESSION_SIGNER_PRIVATE_KEY` |
| **场景** | 用户开仓扣费、手续费扣除等 |

---

## API 接口

### POST /api/v1/transfer

**请求参数:**

```json
{
  "tradeAccountId": "123456789",      // 交易账户ID (用于查找用户钱包)
  "fromAddress": "5dti98oKZLLh...",   // 源地址
  "toAddress": "CHQjCi3xtyaQ...",     // 目标地址
  "amount": "1000000",                // 金额 (最小单位, USDC 6位小数)
  "changeType": 4,                    // 3=消费, 4=退款
  "requestId": "TF-xxx",              // 可选, 幂等ID
  "memo": "退款备注",                  // 可选, 备注
  "token": "USDC",                    // 可选, 默认 USDC
  "chainId": "SOL"                    // 可选, 默认 SOL
}
```

**成功响应:**

```json
{
  "success": true,
  "data": {
    "requestId": "TF-1704538800000-abc123",
    "privyTransactionId": "5Ux7y...",  // Solana 交易签名
    "coboTransactionId": "5Ux7y...",   // 兼容字段，同 privyTransactionId
    "status": "confirmed",
    "message": "Refund transfer submitted",
    "explorerUrl": "https://solscan.io/tx/5Ux7y..."
  }
}
```

**错误响应:**

```json
{
  "success": false,
  "error": "Unknown source address: xxx. Not LB/LD wallet or user wallet."
}
```

---

## 代码流程

```
收到 /api/v1/transfer 请求
    │
    ├─ fromAddress == LB/LD 地址？
    │       │
    │       └─ 是 → handlePrivyTransfer() 
    │              使用 LB_LD_PRIVATE_KEY 签名
    │              (退款场景)
    │
    └─ fromAddress == 用户钱包？
            │ (通过 tradeAccountId 查 KV: solana:wallet:trade-account:{id})
            │
            └─ 是 → handleUserPrivyTransfer()
                   使用 SESSION_SIGNER_PRIVATE_KEY 签名
                   (消费场景)
```

---

## 环境变量配置

### 1. LB/LD 钱包配置 (协议金库)

在 `wrangler.toml` 的 `[vars]` 部分:

```toml
# LB/LD Privy Wallet Configuration (Protocol Vault)
LB_LD_WALLET_ADDRESS = "5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS"
LB_LD_AUTH_ID = "w22gdaade8paon81w3xa1vib"
```

通过 Secrets 设置私钥:

```bash
echo "***REDACTED-LB_LD_PRIVATE_KEY-ROTATED***" | npx wrangler secret put LB_LD_PRIVATE_KEY
```

### 2. 用户钱包签名配置 (Session Signer)

在 `wrangler.toml` 的 `[vars]` 部分:

```toml
SESSION_SIGNER_ID = "your-session-signer-id"
```

通过 Secrets 设置私钥:

```bash
npx wrangler secret put SESSION_SIGNER_PRIVATE_KEY
# 输入 wallet-auth:MIGHAgE... 格式的私钥
```

### 3. 完整配置示例

```toml
[vars]
# Privy App Configuration
PRIVY_APP_ID = "your-privy-app-id"

# LB/LD Privy Wallet (Protocol Vault)
LB_LD_WALLET_ADDRESS = "5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS"
LB_LD_AUTH_ID = "w22gdaade8paon81w3xa1vib"

# Session Signer (for user wallets)
SESSION_SIGNER_ID = "your-session-signer-id"

# Solana RPC
SOLANA_RPC_URL = "https://rpc.ankr.com/solana/your-key"
```

---

## 钱包信息

### LB/LD Privy Wallet

| 字段 | 值 |
|------|-----|
| **钱包地址** | `5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS` |
| **Authorization ID** | `w22gdaade8paon81w3xa1vib` |
| **Private Key** | `***REDACTED-LB_LD_PRIVATE_KEY-ROTATED***` |

**用途**: 协议金库、LD池管理、退款转账源地址

---

## 测试示例

### 测试退款 (LB/LD → 用户)

```bash
curl -X POST https://your-backend.workers.dev/api/v1/transfer \
  -H "Content-Type: application/json" \
  -d '{
    "fromAddress": "5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS",
    "toAddress": "CHQjCi3xtyaQSfu4bSgMugtyWXUTKmYULfX5Q6bAoNCo",
    "amount": "1000000",
    "changeType": 4,
    "token": "USDC"
  }'
```

### 测试消费 (用户 → LB/LD)

```bash
curl -X POST https://your-backend.workers.dev/api/v1/transfer \
  -H "Content-Type: application/json" \
  -d '{
    "tradeAccountId": "139233088",
    "fromAddress": "用户钱包地址",
    "toAddress": "5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS",
    "amount": "1000000",
    "changeType": 3,
    "token": "USDC"
  }'
```

---

## 注意事项

1. **金额单位**: `amount` 使用最小单位，USDC 是 6 位小数，所以 1 USDC = 1000000
2. **Gas 赞助**: 所有转账都启用了 Privy Gas Sponsorship，用户无需持有 SOL
3. **ATA 自动创建**: 如果目标地址没有 USDC ATA，会自动创建
4. **幂等性**: 建议传入 `requestId` 确保幂等

---

## 相关文件

- [privy-routes.ts](../src/routes/privy-routes.ts) - Transfer API 实现
- [PRIVY_WALLETS_SETUP.md](./PRIVY_WALLETS_SETUP.md) - Privy 钱包配置指南
- [solana-wallet.ts](../src/routes/solana-wallet.ts) - Solana 钱包相关接口

---

## 更新日志

| 日期 | 变更 |
|------|-----|
| 2026-01-06 | 新增 Privy LB/LD 钱包支持，移除 Cobo 依赖 |
