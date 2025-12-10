# Privy Solana 社交登录 + 托管钱包设置指南

## 概述

这个实现提供了完整的 Web2 用户体验：
- ✅ **社交媒体登录** - Google, Twitter, Discord, Apple, GitHub 等
- ✅ **自动托管钱包** - 用户登录后自动创建 Solana 钱包
- ✅ **零 Gas 费** - 平台自动赞助所有交易费用
- ✅ **丝滑入金** - 支持跨链桥接、链上转账、信用卡充值
- ✅ **快速出金** - 支持跨链桥接、链上转账、银行提现

## 架构设计

```
用户流程:
1. 社交媒体登录 (Google/Twitter/etc)
   └─> Privy 验证身份
2. 自动创建托管钱包
   └─> Server-side 调用 createWallets() API
3. 入金 (充值)
   ├─> 跨链桥接 (LiFi/deBridge)
   ├─> 链上转账 (扫码/复制地址)
   └─> 信用卡充值 (MoonPay/Transak)
4. 交易 (零 Gas 费)
   └─> Session Signer + Gas Sponsorship
5. 出金 (提现)
   ├─> 跨链桥接到其他链
   ├─> 转账到外部钱包
   └─> 提现到银行账户
```

## Privy Dashboard 配置

### 1. 启用社交登录

访问 [Privy Dashboard](https://dashboard.privy.io) → Settings → Login methods

启用以下登录方式：
- ✅ Google
- ✅ Twitter
- ✅ Discord
- ✅ Apple
- ✅ Email
- ✅ Phone (SMS)

### 2. 启用 Solana 支持

Settings → Wallets → Supported chains:
- ✅ Solana (Tier 3 - Full support)
- ✅ Solana Devnet (for testing)
- ✅ Solana Testnet (for testing)

配置 Solana RPC:
```
Mainnet: https://api.mainnet-beta.solana.com
Devnet: https://api.devnet.solana.com
```

### 3. 启用 Gas Sponsorship

Settings → Gas Sponsorship:
1. Enable gas sponsorship ✅
2. Select chains: **Solana** ✅
3. Set spending limits:
   - Daily limit: $100
   - Per-transaction limit: $1
   - Per-user daily limit: $10

4. Configure rate limiting:
   ```json
   {
     "maxTransactionsPerUser": 10,
     "timeWindowMinutes": 60,
     "maxSpendPerUser": "10.00"
   }
   ```

### 4. 创建 Authorization Key (Session Signer)

Settings → Authorization Keys → Create New Key:

1. Key type: **Session Signer**
2. Permissions:
   - ✅ Send transactions
   - ✅ Sign messages
   - ✅ Transfer tokens
3. Policies:
   - Max transaction value: $100
   - Allowed contracts: (留空 = 允许所有)
4. Expiration: 30 days (可自定义)

生成后保存：
- `signerId` (Key Quorum ID)
- Private Key (PEM format)

## 环境变量配置

在 `wrangler.toml` 或环境变量中设置：

```toml
[vars]
PRIVY_APP_ID = "your-app-id-from-dashboard"
NODE_ENV = "production"

# Solana RPC (可选，使用 Privy 默认 RPC 或自定义)
SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com"
SOLANA_CLUSTER = "mainnet-beta"
```

设置 secrets（敏感信息）：

```bash
# Privy App Secret
wrangler secret put PRIVY_APP_SECRET
# 输入: your-app-secret-from-dashboard

# Session Signer Private Key (for offline transactions)
wrangler secret put SESSION_SIGNER_PRIVATE_KEY
# 输入: -----BEGIN EC PRIVATE KEY-----...

# Session Signer ID
wrangler secret put SESSION_SIGNER_ID
# 输入: your-key-quorum-id

# TRON Grid API Key (if using TRON)
wrangler secret put TRONGRID_API_KEY
# 输入: your-trongrid-api-key
```

## API 端点使用

### 1. 创建 Solana 钱包 (自动托管)

```bash
POST /api/solana-wallet/create
Headers:
  Authorization: Bearer <privy-access-token>
Body:
  {
    "enableGasSponsorship": true,
    "enableSessionSigner": true
  }

Response:
  {
    "address": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    "walletId": "wallet_abc123",
    "chainType": "solana",
    "publicKey": "0x...",
    "features": {
      "gasSponsorship": true,
      "sessionSigner": true
    }
  }
```

### 2. 查询钱包信息

```bash
GET /api/solana-wallet
Headers:
  Authorization: Bearer <privy-access-token>

Response:
  {
    "address": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    "walletId": "wallet_abc123",
    "chainType": "solana",
    "publicKey": "0x..."
  }
```

### 3. 入金 (Deposit)

#### 3.1 跨链桥接入金

```bash
POST /api/solana-wallet/deposit
Headers:
  Authorization: Bearer <privy-access-token>
Body:
  {
    "method": "bridge",
    "fromChain": "ethereum",
    "token": "USDC",
    "amount": "100"
  }

Response:
  {
    "method": "bridge",
    "depositAddress": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    "fromChain": "ethereum",
    "toChain": "solana",
    "bridgeService": "LiFi",
    "estimatedTime": "2-5 minutes"
  }
```

#### 3.2 链上直接转账

```bash
POST /api/solana-wallet/deposit
Headers:
  Authorization: Bearer <privy-access-token>
Body:
  {
    "method": "onchain",
    "token": "USDC",
    "amount": "100"
  }

Response:
  {
    "method": "onchain",
    "depositAddress": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    "qrCode": "solana:9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin?amount=100&token=USDC",
    "estimatedTime": "instant"
  }
```

#### 3.3 信用卡充值 (即将支持)

```bash
POST /api/solana-wallet/deposit
Headers:
  Authorization: Bearer <privy-access-token>
Body:
  {
    "method": "onramp",
    "token": "USDC",
    "amount": "100"
  }

Response:
  {
    "method": "onramp",
    "providers": ["MoonPay", "Transak", "Ramp"],
    "status": "coming_soon"
  }
```

### 4. 出金 (Withdraw)

#### 4.1 跨链桥接出金

```bash
POST /api/solana-wallet/withdraw
Headers:
  Authorization: Bearer <privy-access-token>
Body:
  {
    "method": "bridge",
    "toChain": "ethereum",
    "toAddress": "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
    "token": "USDC",
    "amount": "100"
  }

Response:
  {
    "method": "bridge",
    "txHash": "...",
    "status": "pending",
    "gasSponsored": true,
    "estimatedTime": "2-5 minutes"
  }
```

#### 4.2 链上转账出金

```bash
POST /api/solana-wallet/withdraw
Headers:
  Authorization: Bearer <privy-access-token>
Body:
  {
    "method": "onchain",
    "toAddress": "AnotherSolanaAddress...",
    "token": "USDC",
    "amount": "100"
  }

Response:
  {
    "method": "onchain",
    "txHash": "...",
    "status": "pending",
    "gasSponsored": true,
    "estimatedTime": "instant"
  }
```

### 5. 查询余额

```bash
GET /api/solana-wallet/balance
Headers:
  Authorization: Bearer <privy-access-token>

Response:
  {
    "address": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    "balances": [
      {
        "token": "SOL",
        "amount": "1.5",
        "usdValue": 150.00,
        "decimals": 9
      },
      {
        "token": "USDC",
        "amount": "100.0",
        "usdValue": 100.00,
        "decimals": 6
      }
    ]
  }
```

## 前端集成 (React)

### 1. 安装 Privy SDK

```bash
npm install @privy-io/react-auth @privy-io/react-auth/solana
```

### 2. 配置 PrivyProvider

```tsx
// app/layout.tsx or _app.tsx
import { PrivyProvider } from '@privy-io/react-auth';
import { solana } from '@privy-io/react-auth/solana';

export default function RootLayout({ children }) {
  return (
    <PrivyProvider
      appId={process.env.NEXT_PUBLIC_PRIVY_APP_ID!}
      config={{
        loginMethods: ['google', 'twitter', 'discord', 'email'],
        appearance: {
          theme: 'light',
          accentColor: '#676FFF',
        },
        embeddedWallets: {
          createOnLogin: 'off', // 我们在后端创建
          requireUserPasswordOnCreate: false,
        },
        supportedChains: [solana],
      }}
    >
      {children}
    </PrivyProvider>
  );
}
```

### 3. 社交登录组件

```tsx
'use client';
import { usePrivy } from '@privy-io/react-auth';
import { useState } from 'react';

export function SocialLogin() {
  const { login, authenticated, user, getAccessToken } = usePrivy();
  const [wallet, setWallet] = useState<any>(null);
  const [loading, setLoading] = useState(false);

  const handleLogin = async () => {
    setLoading(true);
    try {
      await login();
    } catch (error) {
      console.error('Login failed:', error);
    } finally {
      setLoading(false);
    }
  };

  const createWallet = async () => {
    setLoading(true);
    try {
      const accessToken = await getAccessToken();
      
      const response = await fetch('/api/solana-wallet/create', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          enableGasSponsorship: true,
          enableSessionSigner: true,
        }),
      });

      const data = await response.json();
      setWallet(data);
      console.log('Wallet created:', data);
    } catch (error) {
      console.error('Failed to create wallet:', error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-6 max-w-md mx-auto">
      <h1 className="text-2xl font-bold mb-4">社交登录 + Solana 钱包</h1>
      
      {!authenticated ? (
        <button
          onClick={handleLogin}
          disabled={loading}
          className="w-full bg-blue-500 text-white px-4 py-2 rounded hover:bg-blue-600"
        >
          {loading ? '登录中...' : '社交媒体登录'}
        </button>
      ) : (
        <div className="space-y-4">
          <div className="bg-green-100 p-4 rounded">
            <p className="font-semibold">✅ 已登录</p>
            <p className="text-sm">{user?.email?.address || user?.twitter?.username}</p>
          </div>

          {!wallet ? (
            <button
              onClick={createWallet}
              disabled={loading}
              className="w-full bg-purple-500 text-white px-4 py-2 rounded hover:bg-purple-600"
            >
              {loading ? '创建中...' : '创建 Solana 钱包'}
            </button>
          ) : (
            <div className="bg-blue-100 p-4 rounded">
              <p className="font-semibold">🎉 钱包已创建</p>
              <p className="text-xs break-all">{wallet.address}</p>
              <div className="mt-2 space-x-2">
                <span className="text-xs bg-green-200 px-2 py-1 rounded">
                  ✅ Gas 赞助
                </span>
                <span className="text-xs bg-blue-200 px-2 py-1 rounded">
                  ✅ 离线交易
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
```

### 4. 入金/出金组件

```tsx
'use client';
import { usePrivy } from '@privy-io/react-auth';
import { useState } from 'react';

export function DepositWithdraw() {
  const { getAccessToken } = usePrivy();
  const [method, setMethod] = useState<'bridge' | 'onchain'>('onchain');
  const [amount, setAmount] = useState('');
  const [loading, setLoading] = useState(false);

  const handleDeposit = async () => {
    setLoading(true);
    try {
      const accessToken = await getAccessToken();
      
      const response = await fetch('/api/solana-wallet/deposit', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          method,
          fromChain: method === 'bridge' ? 'ethereum' : undefined,
          token: 'USDC',
          amount,
        }),
      });

      const data = await response.json();
      console.log('Deposit info:', data);
      
      if (method === 'onchain') {
        alert(`请转账到地址: ${data.depositAddress}`);
      }
    } catch (error) {
      console.error('Deposit failed:', error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-6 max-w-md mx-auto">
      <h2 className="text-xl font-bold mb-4">入金 / 出金</h2>
      
      <div className="space-y-4">
        <div>
          <label className="block text-sm font-medium mb-2">充值方式</label>
          <select
            value={method}
            onChange={(e) => setMethod(e.target.value as any)}
            className="w-full border rounded px-3 py-2"
          >
            <option value="onchain">链上转账 (扫码/复制地址)</option>
            <option value="bridge">跨链桥接 (从 ETH/BSC)</option>
          </select>
        </div>

        <div>
          <label className="block text-sm font-medium mb-2">金额 (USDC)</label>
          <input
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="100"
            className="w-full border rounded px-3 py-2"
          />
        </div>

        <button
          onClick={handleDeposit}
          disabled={loading || !amount}
          className="w-full bg-green-500 text-white px-4 py-2 rounded hover:bg-green-600"
        >
          {loading ? '处理中...' : '充值'}
        </button>

        <div className="text-xs text-gray-600">
          💡 提示：所有交易 Gas 费由平台赞助，用户零费用
        </div>
      </div>
    </div>
  );
}
```

## 安全建议

### 1. 限制 Gas 赞助

在 Privy Dashboard 设置：
- 每日总限额: $100-1000 (根据用户量)
- 每笔交易限额: $1-10
- 每用户每日限额: $10-50

### 2. 实施速率限制

```typescript
// 在服务端添加速率限制
const RATE_LIMITS = {
  createWallet: { max: 1, window: '1h' },
  deposit: { max: 10, window: '1h' },
  withdraw: { max: 5, window: '1h' },
  sendTransaction: { max: 20, window: '1h' },
};
```

### 3. 监控异常活动

- 追踪单用户高频交易
- 监控大额转账
- 设置异常告警阈值
- 实施自动熔断机制

### 4. KYC/AML 合规 (可选)

对于高价值交易，可以要求：
- 邮箱验证
- 手机号验证
- 身份证验证 (通过第三方 KYC 服务)

## 成本估算

### Gas 赞助成本

Solana 交易费用极低：
- 简单转账: ~0.000005 SOL (~$0.0005)
- Token 转账: ~0.00001 SOL (~$0.001)
- DEX 交易: ~0.00002 SOL (~$0.002)

假设每用户每天 10 笔交易：
- 每用户每天成本: ~$0.01-0.02
- 1000 用户: ~$10-20/天
- 月成本: ~$300-600

### 推荐配置

小型应用 (< 1000 用户):
- Gas 预算: $100-300/月
- 每用户限额: $5/天

中型应用 (1000-10000 用户):
- Gas 预算: $300-1000/月
- 每用户限额: $10/天

## 部署

```bash
# 1. 配置环境变量
wrangler secret put PRIVY_APP_SECRET
wrangler secret put SESSION_SIGNER_PRIVATE_KEY
wrangler secret put SESSION_SIGNER_ID

# 2. 部署到 Cloudflare Workers
wrangler deploy

# 3. 测试端点
curl https://your-worker.workers.dev/api/solana-wallet \
  -H "Authorization: Bearer <token>"
```

## 参考文档

- [Privy Docs - Embedded Wallets](https://docs.privy.io/wallets/wallets/create)
- [Privy Docs - Gas Sponsorship](https://docs.privy.io/wallets/gas-and-asset-management/gas/setup)
- [Privy Docs - Session Signers](https://docs.privy.io/wallets/using-wallets/session-signers/overview)
- [Privy Docs - Server-side Access](https://docs.privy.io/wallets/wallets/server-side-access)
- [Solana Web3.js](https://solana-labs.github.io/solana-web3.js/)
- [LiFi SDK](https://docs.li.fi/)

## 故障排查

### 问题 1: Gas 赞助不工作

检查：
- Privy Dashboard 是否启用 Gas Sponsorship
- Solana 是否在支持的链列表中
- 是否超出每日/每笔限额

### 问题 2: Session Signer 创建失败

检查：
- Authorization Key 是否正确配置
- Private Key 格式是否正确 (PEM)
- `SESSION_SIGNER_ID` 环境变量是否设置

### 问题 3: 钱包创建失败

检查：
- PRIVY_APP_ID 和 PRIVY_APP_SECRET 是否正确
- 用户是否已经有 Solana 钱包 (每用户只能有一个)
- Privy Dashboard 是否启用 Solana 支持

## 下一步

1. ✅ 集成 LiFi SDK 实现真实跨链桥接
2. ✅ 集成 Solana RPC 查询真实余额
3. ✅ 实现真实交易发送（使用 Privy REST API）
4. ⏳ 集成 MoonPay/Transak 实现信用卡充值
5. ⏳ 添加交易历史记录
6. ⏳ 实现推送通知（入金/出金提醒）
