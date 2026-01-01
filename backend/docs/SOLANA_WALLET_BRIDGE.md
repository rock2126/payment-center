# Solana Wallet Bridge - 跨链出金功能

## 概述

Privy Server Wallet 跨链出金功能，支持从 Solana 桥接到多个目标链。

## 架构

```
用户钱包 (Privy Server Wallet - Solana USDC)
         ↓
  前端 WithdrawModal (用户选择目标链和地址)
         ↓
  后端 API: /api/solana-wallet-bridge/withdraw
         ↓
  deBridge API (获取桥接交易数据)
         ↓
  Privy Node SDK (签名并发送 Solana 交易)
         ↓
  目标链接收 (Ethereum/BSC/Arbitrum/Base/Polygon)
```

## 支持的链

### 一步桥接（2-10分钟）
- ✅ Ethereum
- ✅ BSC (Binance Smart Chain)
- ✅ Arbitrum
- ✅ Base
- ✅ Polygon

### 两步桥接（10-20分钟，需要更长时间）
- ✅ Tron - 自动两步桥接（Solana → BSC → Tron）
  - 第一步：Solana → BSC（用户的 BSC Server Wallet）
  - 等待到账：轮询 deBridge 订单状态（最多 10 分钟）
  - 第二步：BSC → Tron（自动触发）
  - ⚠️ 最小金额 $20 USD（因为需要两次桥接费用）

## API 文档

### POST /api/solana-wallet-bridge/withdraw

#### 请求头
```
Authorization: Bearer <PRIVY_ACCESS_TOKEN>
Content-Type: application/json
```

#### 请求体
```json
{
  "tradeAccountId": "123e4567-e89b-12d3-a456-426614174000",
  "targetChain": "Ethereum",
  "targetToken": "USDC",
  "destinationAddress": "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
  "amount": "10000000"
}
```

**参数说明：**
- `tradeAccountId` - 交易账户ID（必填）
- `targetChain` - 目标链名称：Ethereum, BSC, Arbitrum, Base, Polygon, Tron
- `targetToken` - 目标代币：USDC, USDT
- `destinationAddress` - 目标链地址（必填，地址格式必须匹配目标链）
- `amount` - 金额（最小单位，6位小数）例如：10000000 = 10 USDC

#### 响应
```json
{
  "success": true,
  "txHash": "3vZ9K...",
  "orderId": "0x12345...",
  "explorerUrl": "https://solscan.io/tx/3vZ9K...",
  "estimatedTime": "2-10 minutes"
}
```

#### 错误响应
```json
{
  "success": false,
  "error": "Amount too small. Minimum: $10 USD"
}
```

## 最小金额限制

- **Ethereum/BSC/Arbitrum/Base/Polygon**: 最低 $10 USD
- **Tron**: 最低 $20 USD（因为需要两次桥接，费用更高）

## 费用说明

- **网络费用**：由平台支付（Privy Gas Sponsorship）
- **桥接费用**：deBridge 固定费用约 $2-3 USD（已包含在预估金额中）
- **总费用**：通常占转账金额的 <5%

## 前端集成

### WithdrawModal 使用示例

```tsx
import WithdrawModal from '@/components/Web/DepositWithdrawModal/WithdrawModal'

// 打开出金弹窗
withdrawModalRef.current?.show(accountItem)

// Modal 会自动处理：
// 1. 链选择（Solana/Ethereum/BSC/etc.）
// 2. 代币选择（USDC/USDT）
// 3. 地址验证（根据目标链）
// 4. 金额验证（最小金额检查）
// 5. 跨链桥接（如果不是 Solana）
```

### 地址验证规则

```typescript
const ADDRESS_VALIDATION: Record<string, RegExp> = {
  Solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  Ethereum: /^0x[a-fA-F0-9]{40}$/,
  Tron: /^T[a-zA-Z0-9]{33}$/,
  Arbitrum: /^0x[a-fA-F0-9]{40}$/,
  Base: /^0x[a-fA-F0-9]{40}$/,
  Polygon: /^0x[a-fA-F0-9]{40}$/,
  BSC: /^0x[a-fA-F0-9]{40}$/,
}
```

## 技术实现

### 后端流程

1. **验证用户权限**
   - 使用 Privy Server Auth 验证 access token
   - 确认用户拥有该 tradeAccountId

2. **获取 Server Wallet**
   - 从 KV 读取 `solana:wallet:trade-account:{tradeAccountId}`
   - 获取钱包地址和 walletId

3. **调用 deBridge API**
   - 获取跨链桥接交易数据（create-tx endpoint）
   - 包含 USDC token 授权和桥接指令

4. **签名并发送**
   - 使用 Privy Node SDK 签名交易
   - 自动启用 Gas Sponsorship
   - 返回交易哈希和订单ID

### 关键代码

```typescript
// 后端签名并发送 Solana 交易
const result = await privyNode.wallets().solana().signAndSendTransaction(
  walletId,
  {
    caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    transaction: txBuffer.toString('base64'),
    authorization_context: {
      authorization_private_keys: [SESSION_SIGNER_PRIVATE_KEY],
    },
    sponsor: true, // 🔥 Gas Sponsorship
  }
);
```

## 监控和调试

### 查看交易状态
- Solana 交易：https://solscan.io/tx/{txHash}
- deBridge 订单：可通过 orderId 查询状态

### 日志关键字
```
[Solana Bridge] Withdraw request
[Solana Bridge] Calling deBridge create-tx API
[Solana Bridge] Transaction sent
```

### 常见错误

1. **Amount too small**
   - 解决：确保金额 ≥ $10 USD (≥ $20 for Tron)

2. **Invalid destination address**
   - 解决：检查地址格式是否匹配目标链

3. **Wallet not found**
   - 解决：确保已创建 Privy Server Wallet

4. **deBridge API error**
   - 解决：检查 token 地址配置，确认 deBridge 支持该桥接路径

## 配置要求

### 环境变量
```
PRIVY_APP_ID=<your-app-id>
PRIVY_APP_SECRET=<your-secret>
SESSION_SIGNER_PRIVATE_KEY=<p-256-private-key>
SOLANA_RPC_URL=<ankr-or-helius-rpc>
```

### KV 存储结构
```
solana:wallet:trade-account:{tradeAccountId} → walletId
solana:wallet:address:{walletId} → address
```

## 测试建议

### 单元测试
- [ ] 最小金额验证
- [ ] 地址格式验证
- [ ] Token 地址映射

### 集成测试
- [ ] Solana → Ethereum ($10 USDC)
- [ ] Solana → BSC ($10 USDC)
- [ ] Solana → Arbitrum ($10 USDC)
- [ ] Solana → Base ($10 USDC)
- [ ] Solana → Polygon ($10 USDC)
- [ ] Solana → Tron ($20 USDT) - 两步桥接（自动）

### 性能测试
- [ ] 并发出金请求
- [ ] Gas Sponsorship 费用统计
- [ ] 桥接成功率监控

## 下一步优化

### P0 - 基础功能完善
- [x] 基础跨链桥接实现
- [x] Gas Sponsorship 集成
- [ ] 订单状态查询 API
- [ ] 失败重试机制

### P1 - 用户体验优化
- [ ] 实时到账通知（WebSocket）
- [ ] 桥接进度显示
- [ ] 预估到账时间动态更新

### P2 - 高级功能
- [ ] Tron 两步桥接自动化
- [ ] 桥接费用优化（动态选路）
- [ ] 批量出金支持

## 参考资料

- [deBridge API 文档](https://docs.debridge.finance/)
- [Privy Node SDK](https://docs.privy.io/guide/server/wallets/actions/solana)
- [Solana Web3.js](https://solana-labs.github.io/solana-web3.js/)
