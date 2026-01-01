# Tron 两步桥接实现

## 概述

Tron 跨链出金需要两步桥接，因为 deBridge 不支持 Solana → Tron 的直接路径。

## 架构

```
用户发起 Tron 提现
         ↓
步骤 1: Solana → BSC
  - 源：用户的 Solana Server Wallet
  - 目标：用户的 BSC Server Wallet
  - 时间：2-5 分钟
         ↓
等待第一步完成
  - 轮询 deBridge 订单状态
  - 最多等待 10 分钟
  - 每 10 秒检查一次
         ↓
步骤 2: BSC → Tron
  - 源：用户的 BSC Server Wallet
  - 目标：用户指定的 Tron 地址
  - 时间：5-10 分钟
         ↓
完成！USDT 到达 Tron 地址
```

## 关键代码

### handleTronTwoHopBridge 函数

位置：`backend/src/routes/solana-wallet-bridge.ts`

```typescript
async function handleTronTwoHopBridge(c, params) {
  // 1. 获取用户的 BSC Server Wallet（作为中转）
  const bscWalletId = await c.env.KV?.get(`evm:wallet:trade-account:${tradeAccountId}`);
  const bscWalletAddress = await c.env.KV?.get(`evm:wallet:address:${bscWalletId}`);

  // 2. 第一步：Solana → BSC
  const step1Result = await privyNode.wallets().solana().signAndSendTransaction(...);

  // 3. 等待第一步完成（轮询）
  for (let i = 0; i < 60; i++) {
    await sleep(10000);
    const orderStatus = await checkDeBridgeOrder(step1OrderId);
    if (orderStatus === 'Fulfilled') break;
  }

  // 4. 第二步：BSC → Tron
  const step2Result = await privyNode.wallets().evm().signAndSendTransaction(...);

  return { step1, step2 };
}
```

## 前置条件

### 1. BSC Server Wallet 必须存在

用户必须已经创建了 BSC Server Wallet，可以通过：
- 首次充值到 BSC 时自动创建
- 手动调用 `/api/server-wallet/create?chain=bsc`

**检查方式：**
```bash
# 检查 KV
wrangler kv:key get --binding=KV "evm:wallet:trade-account:{tradeAccountId}"
```

如果不存在，API 会返回：
```json
{
  "error": "BSC wallet not found. Please create BSC wallet first.",
  "hint": "Try depositing to BSC first to create the wallet automatically."
}
```

### 2. 代币限制

- ✅ 只支持 **USDT**（Tron 主要使用 USDT）
- ❌ 不支持 USDC（Tron 链上 USDC 流动性低）

## 费用结构

### 用户视角
- **最小金额**：$20 USD（两次桥接费用）
- **桥接费用**：
  - 第一步（Solana → BSC）：~$2-3
  - 第二步（BSC → Tron）：~$2-3
  - **总计**：~$4-6

### 平台视角
- **Gas Sponsorship**：
  - Solana tx: ~$0.001-0.01 SOL
  - BSC tx: ~$0.1-0.5 (由 Privy 赞助)
- **总成本**：~$0.01-0.5/笔

## 时间估计

| 阶段 | 时间 | 说明 |
|------|------|------|
| 第一步执行 | 30秒-2分钟 | Solana 交易确认 + deBridge 处理 |
| 等待到账 | 2-8分钟 | BSC 链确认 + deBridge 完成 |
| 第二步执行 | 30秒-2分钟 | BSC 交易确认 + deBridge 处理 |
| Tron 到账 | 3-8分钟 | Tron 链确认 |
| **总计** | **10-20分钟** | 正常情况 |

## 错误处理

### 场景 1：BSC Wallet 不存在
```json
{
  "error": "BSC wallet not found",
  "hint": "Please create BSC wallet first"
}
```

**解决方案：**
1. 引导用户先充值到 BSC（会自动创建钱包）
2. 或者前端自动调用创建钱包 API

### 场景 2：第一步失败
```json
{
  "success": false,
  "error": "Step 1 deBridge API error: ...",
  "message": "..."
}
```

**解决方案：**
- 检查 Solana 钱包余额
- 检查 deBridge API 状态
- 重试请求

### 场景 3：第一步成功，第二步失败
```json
{
  "success": true,
  "message": "Step 1 completed. Step 2 encountered an error.",
  "step1TxHash": "...",
  "step1OrderId": "...",
  "error": "Step 2 error: ...",
  "nextStep": "Funds are in your BSC wallet. Contact support."
}
```

**解决方案：**
- 资金在 BSC 钱包中，安全
- 可以手动完成第二步
- 或者联系技术支持

### 场景 4：轮询超时
如果轮询 10 分钟后第一步还未完成：
- 继续尝试第二步（可能已到账但 API 未更新）
- 如果第二步也失败，返回部分成功

## 监控和调试

### 日志关键字
```
[Solana Bridge - Tron] Starting two-hop bridge
[Solana Bridge - Tron] Step 1/2: Solana → BSC
[Solana Bridge - Tron] Step 1 order created
[Solana Bridge - Tron] Step 1 completed
[Solana Bridge - Tron] Waiting for BSC to receive funds
[Solana Bridge - Tron] Order status check
[Solana Bridge - Tron] Step 1 fulfilled
[Solana Bridge - Tron] Step 2/2: BSC → Tron
[Solana Bridge - Tron] Step 2 completed
```

### 查询订单状态
```bash
# 查询 deBridge 订单
curl "https://api.dln.trade/v1.0/dln/order/{orderId}"
```

### 查看交易
```bash
# Solana 交易
https://solscan.io/tx/{step1TxHash}

# BSC 交易
https://bscscan.com/tx/{step2TxHash}

# Tron 交易（最终）
https://tronscan.org/#/transaction/{finalTxHash}
```

## 测试建议

### 最小测试
```bash
# 测试请求
curl -X POST https://api.mulletfinance.xyz/api/solana-wallet-bridge/withdraw \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "tradeAccountId": "...",
    "targetChain": "Tron",
    "targetToken": "USDT",
    "destinationAddress": "TXXx...",
    "amount": "20000000"
  }'
```

### 检查点
- [ ] BSC wallet 存在
- [ ] 第一步交易成功
- [ ] 轮询能正常检测到账
- [ ] 第二步交易成功
- [ ] 最终 Tron 收到 USDT

## 优化方向

### P1 - 提升用户体验
- [ ] 实时进度通知（WebSocket）
- [ ] 显示当前步骤和进度百分比
- [ ] 失败自动重试

### P2 - 性能优化
- [ ] 使用 WebSocket 代替轮询
- [ ] 并行检查余额（不依赖订单状态）
- [ ] 智能预估第二步金额（扣除第一步手续费）

### P3 - 可靠性
- [ ] 将订单信息存储到 D1
- [ ] 支持手动恢复未完成的订单
- [ ] 定时任务扫描未完成订单并自动补全

## 常见问题

### Q1: 为什么需要两步？
A: deBridge 不支持 Solana → Tron 直接桥接，必须通过 EVM 链中转。选择 BSC 是因为费用较低。

### Q2: 如果第一步成功，第二步失败怎么办？
A: 资金在用户的 BSC Server Wallet 中，可以：
1. 手动触发第二步
2. 联系技术支持处理
3. 用户自己从 BSC 提现

### Q3: 最长需要多久？
A: 正常情况 10-20 分钟。如果 deBridge 网络拥堵，可能需要 30-60 分钟。

### Q4: 能否取消正在进行的订单？
A: 不能。一旦第一步发起，必须等待完成。但如果第二步失败，资金在 BSC 是安全的。

### Q5: 为什么最小金额是 $20？
A: 因为需要两次桥接，每次 ~$2-3 手续费，所以总手续费 ~$4-6。$20 确保手续费占比 <30%。

## 参考资料

- [deBridge API](https://docs.debridge.finance/)
- [Privy EVM Wallets](https://docs.privy.io/guide/server/wallets/actions/evm)
- [BSC Gas Sponsorship](https://docs.privy.io/guide/server/gas-sponsorship)
