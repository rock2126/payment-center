# 钱包赞助服务配置指南

## 概述

新的钱包赞助系统采用**按需充值**机制，相比之前的自动充值有以下优势：

1. **成本控制**：只在用户实际使用某条链时才充值，避免浪费
2. **VIP 等级**：不同等级用户获得不同的初始金额
3. **余额监控**：faucet 余额低于阈值时自动告警

## 架构变更

### 旧架构（已废弃）
```
Privy Webhook → 钱包创建事件 → 自动充值所有链
```

### 新架构
```
Privy Webhook → 记录钱包创建事件到 KV
                      ↓
用户使用某条链 → 前端调用 /api/wallet-sponsor/sponsor
                      ↓
检查 VIP 等级 → 检查余额 → 执行充值
```

## API 端点

### 1. POST /api/wallet-sponsor/sponsor

触发钱包充值（用户实际使用某条链时调用）。

**Request:**
```json
{
  "chain": "ethereum" | "tron" | "solana",
  "address": "0x..." | "T..." | "base58...",
  "privyUserId": "did:privy:..."
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "success": true,
    "txHash": "0x...",
    "amount": "0.001",
    "explorerUrl": "https://etherscan.io/tx/..."
  }
}
```

**前端集成示例:**
```typescript
// 在用户尝试发送交易前调用
async function ensureWalletFunded(chain: 'ethereum' | 'tron' | 'solana', address: string, privyUserId: string) {
  try {
    const response = await fetch('/api/wallet-sponsor/sponsor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chain, address, privyUserId }),
    });
    
    const result = await response.json();
    
    if (result.success) {
      console.log(`✅ Wallet funded: ${result.data.amount} ${chain.toUpperCase()}`);
      return result.data;
    } else {
      console.log(`ℹ️ ${result.message}`); // 可能是 "Wallet already sponsored"
    }
  } catch (error) {
    console.error('Failed to sponsor wallet:', error);
  }
}

// 使用示例
const { user } = usePrivy();
const walletAddress = user?.wallet?.address;

// 在发送 Ethereum 交易前
await ensureWalletFunded('ethereum', walletAddress, user.id);
```

### 2. GET /api/wallet-sponsor/balance/:chain

检查 faucet 余额。

**Response:**
```json
{
  "success": true,
  "data": {
    "balance": "1.234",
    "belowThreshold": false,
    "threshold": "0.1"
  }
}
```

### 3. GET /api/wallet-sponsor/status/:chain/:address

检查钱包是否已被充值。

**Response (已充值):**
```json
{
  "success": true,
  "data": {
    "sponsored": true,
    "txHash": "0x...",
    "amount": "0.001",
    "vipTier": "free",
    "privyUserId": "did:privy:...",
    "timestamp": "2025-12-12T10:30:00.000Z"
  }
}
```

**Response (未充值):**
```json
{
  "success": true,
  "data": {
    "sponsored": false
  }
}
```

### 4. POST /api/wallet-sponsor/set-vip

设置用户 VIP 等级。

**Request:**
```json
{
  "privyUserId": "did:privy:...",
  "tier": "free" | "basic" | "pro" | "enterprise"
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "privyUserId": "did:privy:...",
    "tier": "pro"
  }
}
```

### 5. GET /api/wallet-sponsor/alerts

获取最近的 faucet 告警记录。

**Response:**
```json
{
  "success": true,
  "data": [
    {
      "chain": "ethereum",
      "balance": "0.05",
      "threshold": "0.1",
      "timestamp": "2025-12-12T10:00:00.000Z"
    }
  ]
}
```

## VIP 等级配置

默认充值金额配置（可在 `wallet-sponsor.ts` 中修改）：

| VIP 等级 | Ethereum | TRON | Solana |
|---------|----------|------|--------|
| free | 0.001 ETH (~$3.5) | 10 TRX (~$2) | 0.01 SOL (~$0.2) |
| basic | 0.002 ETH (~$7) | 20 TRX (~$4) | 0.02 SOL (~$0.4) |
| pro | 0.005 ETH (~$17) | 50 TRX (~$10) | 0.05 SOL (~$1) |
| enterprise | 0.01 ETH (~$35) | 100 TRX (~$20) | 0.1 SOL (~$2) |

### 设置用户等级示例

```bash
# 设置用户为 Pro 级别
curl -X POST https://your-api.workers.dev/api/wallet-sponsor/set-vip \
  -H "Content-Type: application/json" \
  -d '{
    "privyUserId": "did:privy:abc123",
    "tier": "pro"
  }'
```

## Faucet 余额监控

### 告警阈值

当 faucet 余额低于以下阈值时，系统会自动发送告警：

- **Ethereum**: 0.1 ETH
- **TRON**: 1000 TRX
- **Solana**: 1 SOL

### 告警机制

1. 每次充值前检查 faucet 余额
2. 如果低于阈值，记录告警到 KV
3. 每天最多发送一次告警（避免重复）
4. 告警日志保留 30 天

### 查看告警

```bash
# 查看最近的告警
curl https://your-api.workers.dev/api/wallet-sponsor/alerts
```

### 集成第三方告警服务

在 `wallet-sponsor.ts` 的 `sendFaucetAlert()` 函数中添加集成代码：

```typescript
async function sendFaucetAlert(chain: string, balance: string, threshold: string, env: Env) {
  // ... 现有代码 ...

  // TODO: 集成 Slack 告警
  // await fetch(env.SLACK_WEBHOOK_URL, {
  //   method: 'POST',
  //   body: JSON.stringify({
  //     text: `🚨 ${chain.toUpperCase()} Faucet balance LOW: ${balance} (threshold: ${threshold})`
  //   })
  // });

  // TODO: 集成邮件告警
  // await sendEmail({
  //   to: env.ADMIN_EMAIL,
  //   subject: `Faucet Alert: ${chain}`,
  //   body: `Balance: ${balance}, Threshold: ${threshold}`
  // });
}
```

## 环境变量配置

### 必需的环境变量

```bash
# Faucet 私钥（危险！请使用 wrangler secret put）
ETHEREUM_FAUCET_PRIVATE_KEY=0x...
TRON_FAUCET_PRIVATE_KEY=...
SOLANA_FAUCET_PRIVATE_KEY=...

# RPC 端点
ETHEREUM_RPC_URL=https://rpc.ankr.com/eth
TRON_RPC_URL=https://rpc.ankr.com/premium-http/tron/YOUR_API_KEY
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
```

### 设置生产环境 Secrets

```bash
cd backend

# 设置 Ethereum faucet 私钥
wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY

# 设置 TRON faucet 私钥
wrangler secret put TRON_FAUCET_PRIVATE_KEY

# 设置 Solana faucet 私钥
wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
```

## 前端集成建议

### 1. 在交易前自动充值

```typescript
// hooks/useWalletSponsor.ts
import { usePrivy } from '@privy-io/react-auth';
import { useState } from 'react';

export function useWalletSponsor() {
  const { user } = usePrivy();
  const [sponsoring, setSponsoring] = useState(false);

  const ensureFunded = async (chain: 'ethereum' | 'tron' | 'solana', address: string) => {
    if (!user?.id) {
      throw new Error('User not authenticated');
    }

    setSponsoring(true);

    try {
      const response = await fetch('/api/wallet-sponsor/sponsor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chain, address, privyUserId: user.id }),
      });

      const result = await response.json();
      return result;
    } finally {
      setSponsoring(false);
    }
  };

  return { ensureFunded, sponsoring };
}
```

### 2. 在交易组件中使用

```typescript
// components/SendTransaction.tsx
import { useWalletSponsor } from '@/hooks/useWalletSponsor';

export function SendTransaction() {
  const { ensureFunded, sponsoring } = useWalletSponsor();
  const { user } = usePrivy();

  const handleSendTransaction = async () => {
    try {
      // 1. 确保钱包有 gas
      await ensureFunded('ethereum', user.wallet.address);

      // 2. 发送交易
      const tx = await sendEthereumTransaction(...);
      
      console.log('Transaction sent:', tx);
    } catch (error) {
      console.error('Transaction failed:', error);
    }
  };

  return (
    <button onClick={handleSendTransaction} disabled={sponsoring}>
      {sponsoring ? 'Preparing wallet...' : 'Send Transaction'}
    </button>
  );
}
```

### 3. 检查充值状态

```typescript
// 在页面加载时检查是否需要充值
useEffect(() => {
  async function checkWalletStatus() {
    const response = await fetch(`/api/wallet-sponsor/status/ethereum/${walletAddress}`);
    const result = await response.json();
    
    if (!result.data.sponsored) {
      // 显示提示：首次使用需要初始化钱包
      setShowWalletInitBanner(true);
    }
  }
  
  checkWalletStatus();
}, [walletAddress]);
```

## 监控和运维

### 1. 检查 Faucet 余额

```bash
# Ethereum
curl https://your-api.workers.dev/api/wallet-sponsor/balance/ethereum

# TRON
curl https://your-api.workers.dev/api/wallet-sponsor/balance/tron

# Solana
curl https://your-api.workers.dev/api/wallet-sponsor/balance/solana
```

### 2. 查看告警历史

```bash
curl https://your-api.workers.dev/api/wallet-sponsor/alerts
```

### 3. 检查特定钱包充值状态

```bash
curl https://your-api.workers.dev/api/wallet-sponsor/status/ethereum/0xYourAddress
```

### 4. KV 数据结构

```
# 充值记录
ethereum:sponsored:0x1234... → { txHash, amount, vipTier, timestamp }
tron:sponsored:T1234... → { txid, amount, vipTier, timestamp }
solana:sponsored:abc123... → { signature, amount, vipTier, timestamp }

# 用户 VIP 等级
user:vip:did:privy:abc123 → { tier: "pro", updatedAt: "..." }

# 告警记录
faucet:alert:ethereum:2025-12-12 → { balance, threshold, timestamp }

# 充值日志
ethereum:sponsor:log:1702371234567 → { chain, address, txHash, amount, ... }

# 错误日志
ethereum:sponsor:error:1702371234567 → { chain, address, error, ... }

# 钱包创建记录
wallet:created:ethereum:1702371234567 → { address, privyUserId, timestamp }
```

## 成本估算

假设每天新增 100 个用户，每个用户使用 2 条链：

| 场景 | 旧模式（自动充值） | 新模式（按需充值） | 节省 |
|------|------------------|------------------|------|
| 用户创建钱包但不使用 | 充值所有链 | 不充值 | 100% |
| 用户只使用 1 条链 | 充值 3 条链 | 充值 1 条链 | 66% |
| 用户使用 2 条链 | 充值 3 条链 | 充值 2 条链 | 33% |

**预计每月节省成本**: 30-50%

## 安全建议

1. **Faucet 私钥安全**
   - 使用专用钱包，不要存放大额资金
   - 定期轮换私钥
   - 使用 `wrangler secret put` 而非环境变量

2. **余额监控**
   - 设置合理的告警阈值
   - 定期检查告警日志
   - 集成 Slack/Email 告警

3. **防重复充值**
   - KV 记录已充值钱包
   - 1年过期时间足够长

4. **VIP 等级管理**
   - 只允许管理员设置等级
   - 记录等级变更历史

## 迁移指南

从旧的自动充值系统迁移到新系统：

1. **部署新代码**
   ```bash
   cd backend
   npm run deploy
   ```

2. **设置环境变量**
   ```bash
   wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY
   wrangler secret put TRON_FAUCET_PRIVATE_KEY
   wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
   ```

3. **前端集成**
   - 在交易前调用 `/api/wallet-sponsor/sponsor`
   - 处理充值等待状态（显示加载指示器）

4. **测试**
   - 创建测试用户
   - 尝试发送交易
   - 验证充值流程

5. **监控**
   - 检查 faucet 余额
   - 查看告警日志
   - 分析充值成功率

## FAQ

### Q: 如果 faucet 余额不足怎么办？

A: 系统会发送告警，但仍会尝试充值。充值失败时前端会收到错误，需要手动充值 faucet 钱包。

### Q: 如何批量设置 VIP 等级？

A: 可以编写脚本调用 `/api/wallet-sponsor/set-vip` API。

### Q: 充值失败如何重试？

A: 前端可以重新调用 `/api/wallet-sponsor/sponsor`，系统会检查是否已充值。

### Q: 如何查看充值历史？

A: 通过 KV 查看日志：
```bash
wrangler kv:key list --namespace-id=YOUR_KV_ID --prefix="ethereum:sponsor:log:"
```

### Q: 可以自定义充值金额吗？

A: 可以，修改 `wallet-sponsor.ts` 中的 `VIP_TIERS` 配置。

## 相关文档

- [Privy Webhooks 文档](https://docs.privy.io/user-management/users/webhooks/handling-events)
- [Cloudflare Workers KV](https://developers.cloudflare.com/workers/runtime-apis/kv/)
- [Wrangler Secrets](https://developers.cloudflare.com/workers/wrangler/commands/#secret)
