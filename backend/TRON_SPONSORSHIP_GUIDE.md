# TRON Transaction Sponsorship Guide

## 概述

TRON 网络上的交易需要两种资源：
- **带宽（Bandwidth）**：所有交易都需要，包括 TRX 转账
- **能量（Energy）**：智能合约调用需要，比如 USDT (TRC-20) 转账

当用户钱包没有足够的 TRX 来获取这些资源时，服务器可以通过**费用委托（Fee Delegation）**机制来资助交易。

## 架构设计

```
┌──────────────┐                  ┌──────────────┐                  ┌──────────────┐
│   Frontend   │                  │   Backend    │                  │     TRON     │
│   (Client)   │                  │   (Server)   │                  │   Network    │
└──────┬───────┘                  └──────┬───────┘                  └──────┬───────┘
       │                                 │                                 │
       │ 1. Build transaction            │                                 │
       │    (TronWeb)                    │                                 │
       │                                 │                                 │
       │ 2. POST /sponsor-and-sign       │                                 │
       │    { walletId, transaction }    │                                 │
       ├────────────────────────────────>│                                 │
       │                                 │                                 │
       │                                 │ 3. Sign with user key (Privy)   │
       │                                 │                                 │
       │                                 │ 4. Add server signature         │
       │                                 │    (multi-sign)                 │
       │                                 │                                 │
       │                                 │ 5. Broadcast to Ankr RPC        │
       │                                 ├────────────────────────────────>│
       │                                 │                                 │
       │                                 │ 6. Transaction confirmed        │
       │                                 │<────────────────────────────────┤
       │                                 │                                 │
       │ 7. { txid, sponsoredBy }        │                                 │
       │<────────────────────────────────┤                                 │
       │                                 │                                 │
```

## 实现方案

### 1. 钱包创建时预充值（可选）

新钱包创建时自动充值初始 TRX，用于最初几笔交易（可通过设置 `TRON_INITIAL_FUNDING = "0"` 禁用）：

**后端实现** (`tron-wallet.ts`):
```typescript
// 创建钱包后自动充值 1 TRX
const faucetPrivateKey = env.TRON_FAUCET_PRIVATE_KEY;
const initialTrxAmount = parseFloat(env.TRON_INITIAL_FUNDING || '1');

if (faucetPrivateKey && initialTrxAmount > 0) {
  const tronWeb = new TronWeb({
    fullHost: ankrRpcUrl,
    privateKey: faucetPrivateKey,
  });
  
  const tx = await tronWeb.trx.sendTransaction(
    newWalletAddress,
    tronWeb.toSun(initialTrxAmount)
  );
  
  console.log('✅ Funded wallet with', initialTrxAmount, 'TRX:', tx.txid);
}
```

**优点**：
- 用户无需等待，立即可以进行交易
- 前几笔交易无需服务器资助
- 提升用户体验

**成本**：
- 每个新钱包 10 TRX ≈ $1.20 (按 TRX = $0.12 计算)
- 可配置金额 (`TRON_INITIAL_FUNDING`)
- 可设置为 `"0"` 完全禁用自动充值，仅依赖交易时赞助

### 2. 服务器费用委托（方案 1）

对于后续交易或余额不足时，使用服务器资助：

**API 端点** (`/api/tron-transaction/sponsor-and-sign`):
```typescript
POST /api/tron-transaction/sponsor-and-sign
Headers:
  Authorization: Bearer <privy-access-token>
Body:
  {
    "walletId": "string",      // Privy wallet ID
    "transaction": {...},       // Unsigned TRON transaction object
    "publicKey": "string"       // User's TRON public key
  }

Response:
  {
    "txid": "string",
    "success": true,
    "sponsoredBy": "TXxx...xxx",  // Server sponsor address
    "message": "Transaction sponsored and broadcasted",
    "explorer": "https://tronscan.org/#/transaction/..."
  }
```

**工作流程**：
1. 用户使用 Privy 私钥签名交易
2. 服务器添加第二个签名（multi-sign）
3. 服务器支付能量和带宽费用
4. 交易被广播到 TRON 网络

**前端使用**:
```typescript
import { sponsorAndSignTransaction } from '@/services/privyTronService';

// Build transaction
const tronWeb = getTronWeb();
const transaction = await tronWeb.transactionBuilder.sendTrx(
  toAddress,
  amount,
  fromAddress
);

// Sponsor and sign
const result = await sponsorAndSignTransaction(
  walletId,
  transaction,
  publicKey,
  accessToken
);

console.log('✅ Transaction completed:', result.txid);
console.log('Sponsored by:', result.sponsoredBy);
```

## 环境配置

### 1. 设置赞助钱包（Sponsor Wallet）

用于支付交易的能量和带宽：

```bash
# 生成新的 TRON 钱包或使用现有钱包
# 确保钱包有足够的 TRX 和冻结的资源

# 在 Cloudflare Workers 设置 secret
wrangler secret put TRON_SPONSOR_PRIVATE_KEY
# 输入钱包私钥（不要包含 0x 前缀）
```

**推荐配置**：
- 冻结 10,000 TRX 获取能量（Energy）
- 冻结 5,000 TRX 获取带宽（Bandwidth）
- 保留 5,000 TRX 用于紧急情况

# 设置水龙头钱包（Faucet Wallet）

用于新钱包的初始资金（可选）：

```bash
# 设置水龙头私钥（如果需要自动充值）
wrangler secret put TRON_FAUCET_PRIVATE_KEY
# 输入钱包私钥

# 配置初始充值金额（在 wrangler.toml）
TRON_INITIAL_FUNDING = "10"  # 每个新钱包 10 TRX（设置为 "0" 可禁用自动充值）
```

### 3. 配置 Ankr API

已在 `wrangler.toml` 中配置：
```toml
ANKR_API_KEY = "6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3"
```

Ankr RPC URL: `https://rpc.ankr.com/premium-http/tron/{ANKR_API_KEY}`

## 成本分析

### 交易费用对比

| 交易类型 | 能量消耗 | 带宽消耗 | 预估成本 (TRX) |
|---------|---------|---------|---------------|
| TRX 转账 | 0 | ~270 bytes | 0.00027 |
| USDT 转账 | ~14,000 | ~350 bytes | 0.014 - 4.2* |
| 合约调用 | ~30,000 | ~350 bytes | 0.03 - 9* |

\* 成本取决于是否冻结 TRX 获取能量，或直接燃烧 TRX

### 资源租赁成本

使用第三方能量租赁服务可降低 80% 成本：

| 方式 | USDT 转账成本 | 节省 |
|-----|-------------|------|
| 直接燃烧 TRX | ~4.2 TRX ($0.50) | 0% |
| 冻结 TRX | ~0 TRX (需冻结资本) | 100% (但占用资本) |
| 租赁能量 | ~0.8 TRX ($0.10) | 80% |

### 月度成本估算

假设每天 1000 笔 USDT 转账：
- 使用冻结 TRX：需冻结约 500,000 TRX ($60,000)
- 使用直接燃烧：1000 × 4.2 × 30 = 126,000 TRX/月 ($15,120/月)
- 使用能量租赁：1000 × 0.8 × 30 = 24,000 TRX/月 ($2,880/月)

## 安全考虑

### 1. 限流和防滥用

在 `sponsor-and-sign` 端点添加限制：

```typescript
// 1. 验证 fee limit 上限 (防止恶意高费用交易)
const MAX_FEE_LIMIT = 50_000_000; // 50 TRX
const feeLimit = transaction.raw_data?.fee_limit || 0;

if (feeLimit > MAX_FEE_LIMIT) {
  return c.json({ 
    error: 'Fee limit exceeds maximum allowed',
    maxAllowed: MAX_FEE_LIMIT / 1_000_000,
    message: `Fee limit must not exceed ${MAX_FEE_LIMIT / 1_000_000} TRX`
  }, 400);
}

// 2. 每日限流检查 (使用 KV)
const MAX_SPONSORED_TX_PER_DAY = parseInt(c.env.MAX_SPONSORED_TX_PER_DAY || '10');
const rateLimitKey = `tron:sponsor:ratelimit:${userId}:${date}`;

const currentCount = await c.env.KV?.get(rateLimitKey);
const count = currentCount ? parseInt(currentCount) : 0;

if (count >= MAX_SPONSORED_TX_PER_DAY) {
  return c.json({ 
    error: 'Daily sponsorship limit exceeded',
    limit: MAX_SPONSORED_TX_PER_DAY,
    message: `You can only sponsor ${MAX_SPONSORED_TX_PER_DAY} transactions per day`
  }, 429);
}

// 递增计数器
await c.env.KV?.put(rateLimitKey, (count + 1).toString(), {
  expirationTtl: 86400, // 24 hours
});

// 3. 验证交易类型 (只允许常见交易)
const ALLOWED_CONTRACT_TYPES = [
  'TransferContract',         // TRX transfer
  'TriggerSmartContract',     // Contract calls (USDT, etc.)
  'TransferAssetContract',    // TRC-10 token transfer
];

const contractType = transaction.raw_data?.contract?.[0]?.type;
if (contractType && !ALLOWED_CONTRACT_TYPES.includes(contractType)) {
  return c.json({ 
    error: 'Unsupported transaction type for sponsorship',
    allowed: ALLOWED_CONTRACT_TYPES
  }, 400);
}
```

**配置限流参数** (`wrangler.toml`):
```toml
MAX_SPONSORED_TX_PER_DAY = "10"  # 每用户每天最多 10 笔
```

### 2. 监控和告警

- 监控赞助钱包余额
- 跟踪每日资助笔数和金额
- 异常交易模式告警

### 3. 钱包安全

- 使用 Cloudflare Workers Secrets 存储私钥
- 定期轮换赞助钱包
- 分离水龙头和赞助钱包职责

## 使用示例

### 完整的 TRX 转账流程

```typescript
import { sponsorAndSignTransaction } from '@/services/privyTronService';
import { useTronWallet } from '@/hooks/useTronWallet';

async function sendTrx(toAddress: string, amount: number) {
  const { walletInfo } = useTronWallet();
  const { getAccessToken } = usePrivy();
  
  if (!walletInfo) {
    throw new Error('TRON wallet not found');
  }
  
  try {
    // 1. Build transaction
    const tronWeb = getTronWeb();
    const amountInSun = tronWeb.toSun(amount);
    
    const transaction = await tronWeb.transactionBuilder.sendTrx(
      toAddress,
      amountInSun,
      walletInfo.address
    );
    
    console.log('Transaction built:', transaction.txID);
    
    // 2. Check user's resources
    const resources = await getAccountResources(walletInfo.address);
    const hasEnoughResources = resources.freeNetLimit > 270; // TRX transfer needs ~270 bytes
    
    // 3. Choose signing method
    let result;
    
    if (hasEnoughResources) {
      // User has resources, use normal signing
      console.log('User has resources, using normal signing');
      result = await normalSignAndBroadcast(transaction);
    } else {
      // User lacks resources, request sponsorship
      console.log('User lacks resources, requesting sponsorship');
      const accessToken = await getAccessToken();
      
      result = await sponsorAndSignTransaction(
        walletInfo.walletId,
        transaction,
        walletInfo.publicKey,
        accessToken
      );
    }
    
    console.log('✅ Transaction completed:', result.txid);
    console.log('Explorer:', result.explorer);
    
    return result;
    
  } catch (error) {
    console.error('❌ Transaction failed:', error);
    throw error;
  }
}
```

### USDT (TRC-20) 转账

```typescript
async function sendUsdt(toAddress: string, amount: number) {
  const { walletInfo } = useTronWallet();
  const { getAccessToken } = usePrivy();
  
  try {
    const tronWeb = getTronWeb();
    const usdtContract = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'; // USDT contract
    
    // Build TRC-20 transfer transaction
    const contract = await tronWeb.contract().at(usdtContract);
    const amountInDecimals = amount * 1_000_000; // USDT has 6 decimals
    
    const transaction = await contract.transfer(toAddress, amountInDecimals).send({
      feeLimit: 100_000_000, // 100 TRX
      callValue: 0,
      shouldPollResponse: false,
      from: walletInfo.address,
    });
    
    // USDT transfer always needs energy, use sponsorship
    const accessToken = await getAccessToken();
    
    const result = await sponsorAndSignTransaction(
      walletInfo.walletId,
      transaction,
      walletInfo.publicKey,
      accessToken
    );
    
    console.log('✅ USDT transfer completed:', result.txid);
    return result;
    
  } catch (error) {
    console.error('❌ USDT transfer failed:', error);
    throw error;
  }
}
```

## 部署清单

### 1. 生成钱包

```bash
# 使用 TronLink 或其他工具生成两个新钱包：
# 1. Sponsor Wallet - 用于资助交易
# 2. Faucet Wallet - 用于新用户充值
```

### 2. 充值和冻结资源

```bash
# Sponsor Wallet 配置
# - 充值至少 20,000 TRX
# - 冻结 10,000 TRX 获取能量（Energy）
# - 冻结 5,000 TRX 获取带宽（Bandwidth）

# Faucet Wallet 配置（如果启用自动充值）
# - 根据预期用户数充值（例如 1000 用户 × 10 TRX = 10,000 TRX）
# - 如果设置 TRON_INITIAL_FUNDING = "0"，则可以跳过此步骤
```

### 3. 设置环境变量

```bash
# 设置 secrets
cd backend
wrangler secret put TRON_SPONSOR_PRIVATE_KEY
# 输入 sponsor wallet 私钥

wrangler secret put TRON_FAUCET_PRIVATE_KEY
# 输入 faucet wallet 私钥

# 配置 wrangler.toml
TRON_INITIAL_FUNDING = "10"  # 或设置为 "0" 禁用自动充值
ANKR_API_KEY = "your-ankr-api-key"
```

### 4. 部署和测试

```bash
# 部署到 Cloudflare Workers
npm run deploy

# 测试端点
curl -X POST https://your-api.workers.dev/api/tron-transaction/sponsor-and-sign \
  -H "Authorization: Bearer YOUR_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "walletId": "wallet-id",
    "transaction": {...},
    "publicKey": "public-key"
  }'
```

## 监控指标

建议监控以下指标：

1. **资助钱包余额**
   - TRX 余额
   - 冻结能量/带宽
   - 每日消耗量

2. **交易统计**
   - 每日资助笔数
   - 平均每笔费用
   - 失败率

3. **用户行为**
   - 新钱包创建数
   - 资助请求频率
   - 异常使用模式

4. **成本分析**
   - 每月 TRX 消耗
   - 每用户成本
   - ROI 分析

## 故障排查

### 问题：交易广播失败

```
Error: Transaction broadcast failed
Code: BANDWIDTH_NOT_ENOUGH
```

**解决方案**：
- 检查赞助钱包的带宽是否充足
- 增加冻结的 TRX 数量
- 或者等待带宽自然恢复（每 24 小时恢复）

### 问题：能量不足

```
Error: Energy not enough
```

**解决方案**：
- 检查赞助钱包的能量余额
- 增加冻结的 TRX 数量
- 考虑使用能量租赁服务

### 问题：签名验证失败

```
Error: Signature verification failed
```

**解决方案**：
- 确认 Privy 签名正确
- 检查 recovery ID 是否正确
- 验证交易 hash 计算是否准确

## 参考资源

- [TRON Resource Model](https://developers.tron.network/docs/resource-model)
- [TRON Multi-signature](https://developers.tron.network/docs/multi-signature)
- [Privy Server SDK](https://docs.privy.io/server/server-actions)
- [Ankr RPC Documentation](https://www.ankr.com/docs/rpc-service/chains/chains-list/#tron)

## 总结

通过结合**钱包创建时预充值**和**服务器费用委托**，我们实现了：

✅ 用户零门槛使用（无需持有 TRX）  
✅ 无缝交易体验（自动资助）  
✅ 成本可控（限流 + 监控）  
✅ 安全可靠（Privy + Cloudflare Workers）  

这套方案特别适合 Web2 用户过渡到 Web3，提供类似中心化应用的流畅体验！
