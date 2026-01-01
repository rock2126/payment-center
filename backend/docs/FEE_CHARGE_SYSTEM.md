# 跨链 Gas 费用自动扣款功能

## 概述

在跨链桥接成功后，系统会自动从用户的 Solana USDC 余额中扣除以下费用并转账到 GOV 治理钱包：
1. **Gas 赞助费用** - 系统在跨链过程中为用户钱包充值的原生 gas 代币费用
2. **DeBridge 手续费** - 跨链桥接服务的手续费

## 工作流程

### 1. Gas 赞助阶段

当检测到用户在 EVM 链或 TRON 充值后，系统会自动为用户钱包赞助 gas：

- **TRON**: 赞助 18 TRX
- **EVM 链**:
  - Ethereum/Arbitrum/Base: 0.001 ETH
  - BSC: 0.005 BNB
  - 其他链: 0.001 native token

赞助记录保存在 KV:
```
Key: sponsor:log:{chain}:{timestamp}
Value: {
  chain: 'tron' | 'ethereum' | 'bsc' | ...,
  address: '用户钱包地址',
  tradeAccountId: '交易账户ID',
  txHash: '赞助交易哈希',
  amount: '赞助金额',
  timestamp: 'ISO时间'
}
```

### 2. 跨链桥接阶段

执行 DeBridge 跨链桥接:
- TRON: TRON → BSC → Solana (两步)
- EVM: EVM → Solana (一步)

### 3. 桥接完成 → 费用扣款

当 DeBridge 订单状态变为 `fulfilled` 时，自动触发费用扣款:

#### 3.1 计算 Gas 费用
```typescript
// 从 sponsor:log 中查找与订单时间相近（10分钟内）且地址匹配的记录
const gasSponsorAmount = '18' // TRX 或其他
const nativeTokenPrice = 0.15 // TRX 价格 (从 getNativeTokenPriceUSD 获取)
const gasFeeUSD = 18 * 0.15 = $2.70
```

#### 3.2 计算 DeBridge 手续费
```typescript
// 从订单中保存的 bridgeFeeUSD，或估算为 0.1%
const bridgeFeeUSD = inputAmount - outputAmount
// 例如: 100 USDC → 99.9 USDC，手续费 = $0.10
```

#### 3.3 计算总费用
```typescript
const totalFeeUSD = gasFeeUSD + bridgeFeeUSD
// 例如: $2.70 + $0.10 = $2.80
```

#### 3.4 从用户 Solana USDC 扣款
```typescript
// 1. 转换为 USDC 最小单位 (6 decimals)
const totalFeeUSDC = Math.ceil(2.80 * 1_000_000) = 2_800_000

// 2. 构建 Solana SPL Token 转账交易
from: 用户 USDC ATA
to:   GOV USDC ATA (Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf)
amount: 2_800_000 (2.80 USDC)

// 3. 使用 Privy 签名
const signedTx = await privyClient.wallets().solana().signTransaction(
  userWalletId,
  { transaction: serializedTx }
)

// 4. 广播交易
const signature = await connection.sendRawTransaction(signedTx)
```

### 4. 费用记录审计

扣款成功后，保存审计记录到 KV:
```
Key: fee:charged:{orderId}
Value: {
  orderId: 'DeBridge订单ID',
  userId: 'Privy用户ID',
  userSolanaAddress: '用户Solana地址',
  chain: '源链',
  gasFeeUSD: 2.70,
  bridgeFeeUSD: 0.10,
  totalFeeUSD: 2.80,
  totalFeeUSDC: '2800000',
  txHash: 'Solana交易哈希',
  govWallet: 'Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf',
  timestamp: 'ISO时间'
}
TTL: 90天
```

## GOV 钱包配置

**GOV 治理钱包地址**: `Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf`

环境变量 (已配置):
```toml
# wrangler.toml
[vars]
GOV_WALLET_ADDRESS = "Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf"
GOV_AUTH_ID = "jystbmfhivzcr2cxwxapkipl"
```

Cloudflare Secrets:
```bash
npx wrangler secret put GOV_PRIVATE_KEY
# 输入 GOV 钱包的 P-256 私钥
```

## 代码文件

### 核心文件
1. **`src/services/feeChargeService.ts`** - 费用扣款服务
   - `chargeFeeToGov()` - 主函数：从用户 Solana USDC 扣款到 GOV
   - `calculateGasFeeUSD()` - 计算 gas 费用
   - `extractBridgeFeeUSD()` - 从 DeBridge quote 提取手续费
   - `getNativeTokenPriceUSD()` - 获取原生代币价格

2. **`src/routes/auto-bridge.ts`** - 跨链自动化服务
   - `chargeBridgeFees()` - 桥接成功后的费用扣款逻辑
   - `checkBridgeOrderStatus()` - 监控 DeBridge 订单状态，完成时触发扣款

### 数据结构

#### BridgeOrder 接口
```typescript
interface BridgeOrder {
  id: string;
  chain: string;
  token: string;
  amount: string;
  walletAddress: string;
  walletId: string;
  solanaAddress: string;
  orderId?: string;
  txHash?: string;
  status: 'pending' | 'bridging' | 'completed' | 'failed';
  userId?: string;
  
  // 费用相关字段
  gasSponsorAmount?: string;
  bridgeFeeUSD?: number;
  totalFeeUSD?: number;
  feeChargedTxHash?: string;
  feeChargedAt?: string;
}
```

## 价格数据源

使用 **CoinGecko API** 获取实时加密货币价格：

### API 配置

```typescript
const COINGECKO_TOKEN_IDS: Record<string, string> = {
  'ethereum': 'ethereum',
  'arbitrum': 'ethereum',  // Arbitrum uses ETH
  'bsc': 'binancecoin',
  'tron': 'tron',
  'polygon': 'matic-network',
  'base': 'ethereum',      // Base uses ETH
  'optimism': 'ethereum',  // Optimism uses ETH
  'avalanche': 'avalanche-2',
};
```

### 缓存机制

为避免频繁调用 CoinGecko API（有 rate limit），使用 KV 缓存：

- **缓存时间**: 5 分钟
- **缓存键**: `price:cache:{coinGeckoId}`
- **TTL**: 10 分钟后自动删除

```typescript
// 缓存数据结构
interface PriceCache {
  price: number;
  timestamp: number;
}
```

### 错误处理

如果 CoinGecko API 失败，费用扣款流程会失败并记录错误日志。不使用降级价格以确保费用计算的准确性。

### API 调用示例

```bash
# CoinGecko API endpoint
GET https://api.coingecko.com/api/v3/simple/price?ids=tron&vs_currencies=usd

# 响应
{
  "tron": {
    "usd": 0.25
  }
}
```

### 测试价格 API

运行测试脚本验证 API 连接：

```bash
cd backend
npx tsx scripts/test-price-api.ts
```

输出示例：
```
🔍 Testing CoinGecko Price API

📊 Fetching price for ethereum (ethereum)...
✅ ETHEREUM: $3421.50

📊 Fetching price for bsc (binancecoin)...
✅ BSC: $652.30

📊 Fetching price for tron (tron)...
✅ TRON: $0.25

✅ Price API test completed
```

## 示例日志

### 成功案例
```
[AutoBridge] ✅ Order completed: 0x123...abc
[FeeCharge] Starting fee charge for order: 0x123...abc
[FeeCharge] Looking for sponsor logs with pattern: sponsor:log:tron:*
[FeeCharge] Found sponsor log: 18 tron native token
[FeeCharge] Gas fee: 18 tron × $0.15 = $2.700000
[FeeCharge] Estimated bridge fee: $0.100000 (0.1% of 100)
[FeeCharge] Total fees: $2.800000 (gas: $2.700000, bridge: $0.100000)
[FeeCharge] Charging fee from user did:privy:abc123:
  - Gas Fee: $2.700000
  - Bridge Fee: $0.100000
  - Total: $2.800000 (2800000 USDC base units)
  - From: 7xKz...9Abc (User Solana)
  - To: Esz5...VXEf (GOV Wallet)
[FeeCharge] User USDC ATA: 7xKz...9Abc
[FeeCharge] GOV USDC ATA: Esz5...VXEf
[FeeCharge] User USDC balance: 100000000 (100.000000 USDC)
[FeeCharge] Signing transaction with Privy...
[FeeCharge] Broadcasting transaction...
[FeeCharge] Transaction sent: 5Qr...xyz
[FeeCharge] ✅ Fee charged successfully: $2.800000 (2800000 USDC)
[FeeCharge] Transaction: https://solscan.io/tx/5Qr...xyz
```

### 失败案例（余额不足）
```
[FeeCharge] Insufficient USDC balance: 1000000 < 2800000
[FeeCharge] ❌ Fee charging failed: Insufficient USDC balance: has 1.000000, needs 2.800000
```

## 注意事项

### 安全性
1. ✅ 使用 Privy 签名，用户私钥不暴露
2. ✅ 费用计算透明，保存审计记录
3. ✅ 仅在桥接成功后扣款
4. ⚠️ 需要用户授权 Privy 签名权限

### 容错性
1. ✅ 扣款失败不影响桥接完成状态
2. ✅ 记录详细错误日志便于排查
3. ⚠️ 扣款失败时需人工干预（未来可添加重试机制）

### 用户体验
1. ⚠️ 用户需要有足够的 Solana USDC 余额
2. ⚠️ 需要在前端提示用户费用扣款
3. 💡 建议：在桥接前预估并显示总费用

## 监控与排查

### 查看所有费用记录
```bash
# Cloudflare Workers 控制台
# KV Namespace: 查看前缀 fee:charged:
```

### 查看赞助日志
```bash
# KV Namespace: 查看前缀 sponsor:log:{chain}:
```

### 查看失败的费用扣款
```bash
# 搜索日志: "Fee charging failed"
```

## 未来改进

1. ~~**实时价格数据**: 集成 CoinGecko API 替代固定价格~~ ✅ **已完成**
2. **费用预估**: 在桥接前向用户显示预估费用
3. **重试机制**: 扣款失败时自动重试
4. **批量扣款**: 定期批量处理失败的扣款
5. **费用优化**: 动态调整 gas 赞助金额
6. **用户余额检查**: 桥接前检查 Solana USDC 余额是否足够
7. **CoinGecko Pro**: 升级到 CoinGecko Pro API 以获得更高的 rate limit 和更准确的价格

## 相关文档

- [Privy Wallets Setup](./PRIVY_WALLETS_SETUP.md)
- [DeBridge Integration](./DEBRIDGE_SETUP.md)
- [Gas Sponsorship Guide](./GAS_SPONSORSHIP_SETUP.md)
