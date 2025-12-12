# 钱包赞助服务 - 必需私钥和配置清单

## 核心逻辑检查

✅ **实现逻辑完备性**
- 按需充值机制（用户使用时才充值）
- VIP 等级差异化金额
- Faucet 余额监控和告警
- 防重复充值（KV 记录）
- 错误处理和日志记录

## 必需的私钥（危险！请安全管理）

### 1. **Ethereum Faucet 私钥**
```bash
# 生产环境设置（推荐）
wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY
# 输入: 0x_your_64_hex_characters_private_key

# 本地开发（.dev.vars）
ETHEREUM_FAUCET_PRIVATE_KEY=0x_your_hex_private_key
```

**用途**: 从这个地址转 ETH 给新用户钱包  
**格式**: 以 `0x` 开头的 64 位十六进制字符串  
**建议余额**: 保持 1-5 ETH（定期充值）  
**安全建议**: 
- 使用专用钱包，不要存放大额资金
- 定期检查余额，低于 0.1 ETH 时充值
- 私钥永远不要提交到 Git

### 2. **TRON Faucet 私钥**
```bash
# 生产环境设置
wrangler secret put TRON_FAUCET_PRIVATE_KEY
# 输入: your_hex_private_key (不需要 0x 前缀)

# 本地开发（.dev.vars）
TRON_FAUCET_PRIVATE_KEY=your_hex_private_key
```

**用途**: 从这个地址转 TRX 给新用户钱包  
**格式**: 64 位十六进制字符串（无 `0x` 前缀）  
**建议余额**: 保持 5000-10000 TRX  
**安全建议**: 
- 使用专用钱包
- 定期检查余额，低于 1000 TRX 时充值

### 3. **Solana Faucet 私钥**
```bash
# 生产环境设置
wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
# 输入: base58_encoded_private_key 或 JSON array

# 本地开发（.dev.vars）
SOLANA_FAUCET_PRIVATE_KEY=your_base58_private_key
```

**用途**: 从这个地址转 SOL 给新用户钱包  
**格式**: Base58 编码字符串 或 `[1,2,3,...]` JSON 数组  
**建议余额**: 保持 5-10 SOL  
**安全建议**: 
- 使用专用钱包
- 定期检查余额，低于 1 SOL 时充值

## 必需的 RPC 端点

### 1. **Ethereum RPC URL**
```bash
# 生产环境（可选，推荐设置以提高可靠性）
wrangler secret put ETHEREUM_RPC_URL

# 本地开发（.dev.vars）
ETHEREUM_RPC_URL=https://rpc.ankr.com/eth
```

**默认值**: 如果不设置，代码中会使用 `https://rpc.ankr.com/eth`（需要更新代码添加默认值）  
**推荐选项**:
- Ankr: `https://rpc.ankr.com/eth` (免费，但有速率限制)
- Infura: `https://mainnet.infura.io/v3/YOUR_API_KEY`
- Alchemy: `https://eth-mainnet.g.alchemy.com/v2/YOUR_API_KEY`

**⚠️ 当前问题**: wallet-sponsor.ts 中没有默认值，需要补充！

### 2. **TRON RPC (通过 Ankr)**
```bash
# 本地开发（.dev.vars）
ANKR_API_KEY=your_ankr_api_key
```

**格式**: Ankr Premium API Key  
**RPC 端点**: `https://rpc.ankr.com/premium-http/tron/{ANKR_API_KEY}`  
**获取方式**: 访问 https://www.ankr.com/rpc/ 注册

### 3. **Solana RPC URL**
```bash
# 本地开发（.dev.vars）
SOLANA_RPC_URL=https://rpc.ankr.com/solana/6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3
```

**默认值**: `https://rpc.ankr.com/solana/6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3` (Ankr Premium - 已配置)  
**推荐选项**:
- Ankr Premium: `https://rpc.ankr.com/solana/YOUR_API_KEY` (推荐，当前使用)
- 官方: `https://api.mainnet-beta.solana.com` (免费，但速率限制严格)
- Helius: `https://mainnet.helius-rpc.com/?api-key=YOUR_KEY`

## 可选配置

### Privy Webhook Signing Key
```bash
wrangler secret put PRIVY_WEBHOOK_SIGNING_KEY
```
**用途**: 验证 Privy webhook 签名  
**获取方式**: Privy Dashboard → Webhooks → Signing Key  
**⚠️ 安全警告**: 你在对话中暴露的 key 需要重新生成！

### 充值金额配置
```bash
# .dev.vars
ETHEREUM_INITIAL_FUNDING=0.001
TRON_INITIAL_FUNDING=10
SOLANA_INITIAL_FUNDING=0.01
```
这些只影响默认金额，VIP 等级会覆盖这些值。

## 当前缺失的配置

### ❌ 需要立即修复

**1. ETHEREUM_RPC_URL 没有默认值**

当前代码:
```typescript
const provider = new ethers.JsonRpcProvider(env.ETHEREUM_RPC_URL);
```

问题: 如果 `env.ETHEREUM_RPC_URL` 未设置，会传入 `undefined` 导致错误。

修复方案:
```typescript
const provider = new ethers.JsonRpcProvider(
  env.ETHEREUM_RPC_URL || 'https://rpc.ankr.com/eth'
);
```

**2. ANKR_API_KEY 可能未设置**

当前代码:
```typescript
const ankrRpcUrl = `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`;
```

问题: 如果未设置 ANKR_API_KEY，会生成无效 URL。

修复方案: 添加检查或使用公共端点作为 fallback。

## 完整的 .dev.vars 示例

```bash
# ========================================
# Privy Webhooks
# ========================================
PRIVY_WEBHOOK_SIGNING_KEY=whsec_YOUR_NEW_KEY_HERE

# ========================================
# Ethereum 配置
# ========================================
ETHEREUM_FAUCET_PRIVATE_KEY=0x_your_64_character_hex_private_key
ETHEREUM_RPC_URL=https://rpc.ankr.com/eth/6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3
ETHEREUM_INITIAL_FUNDING=0.001

# ========================================
# TRON 配置
# ========================================
TRON_FAUCET_PRIVATE_KEY=your_64_character_hex_private_key_without_0x
ANKR_API_KEY=6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3
TRON_INITIAL_FUNDING=10
# 可选: TRON_SPONSOR_PRIVATE_KEY (用于交易赞助，不同于 faucet)

# ========================================
# Solana 配置
# ========================================
SOLANA_FAUCET_PRIVATE_KEY=your_base58_encoded_private_key
SOLANA_RPC_URL=https://rpc.ankr.com/solana/6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3
SOLANA_INITIAL_FUNDING=0.01

# ========================================
# 其他配置
# ========================================
MAX_SPONSORED_TX_PER_DAY=10
```

## 生产环境部署清单

### 第 1 步: 设置所有私钥
```bash
cd backend

# Ethereum
wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY
wrangler secret put ETHEREUM_RPC_URL

# TRON
wrangler secret put TRON_FAUCET_PRIVATE_KEY
wrangler secret put ANKR_API_KEY

# Solana
wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
wrangler secret put SOLANA_RPC_URL

# Privy (重新生成 key!)
wrangler secret put PRIVY_WEBHOOK_SIGNING_KEY
```

### 第 2 步: 为 Faucet 钱包充值
```bash
# Ethereum: 转入 1-5 ETH
# TRON: 转入 5000-10000 TRX
# Solana: 转入 5-10 SOL
```

### 第 3 步: 部署
```bash
npm run deploy
```

### 第 4 步: 测试
```bash
# 检查 Ethereum faucet 余额
curl https://your-api.workers.dev/api/wallet-sponsor/balance/ethereum

# 检查 TRON faucet 余额
curl https://your-api.workers.dev/api/wallet-sponsor/balance/tron

# 检查 Solana faucet 余额
curl https://your-api.workers.dev/api/wallet-sponsor/balance/solana
```

### 第 5 步: 设置监控
- 定期检查告警: `GET /api/wallet-sponsor/alerts`
- 集成 Slack/Email 告警
- 设置 Cloudflare Workers 日志告警

## 安全最佳实践

### ✅ 做到这些

1. **永远不要提交私钥到 Git**
   - `.dev.vars` 已加入 `.gitignore`
   - 使用 `wrangler secret put` 管理生产环境私钥

2. **使用专用 Faucet 钱包**
   - 不要在 faucet 钱包存放大额资金
   - 定期检查余额并充值

3. **设置余额告警**
   - 当前阈值: ETH 0.1, TRX 1000, SOL 1
   - 集成告警到 Slack/Email

4. **定期轮换私钥**
   - 每 3-6 个月更换一次 faucet 钱包
   - 更新私钥后部署新配置

5. **监控异常活动**
   - 检查充值频率是否异常
   - 监控 faucet 钱包交易历史

### ❌ 避免这些

1. 在聊天记录中分享私钥或 signing key
2. 使用个人主钱包作为 faucet
3. 将私钥硬编码在代码中
4. 在公共 GitHub repo 提交 `.dev.vars`

## 故障排查

### 问题: "ETHEREUM_FAUCET_PRIVATE_KEY not configured"

**原因**: 环境变量未设置  
**解决**: 
```bash
wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY
```

### 问题: "Faucet balance insufficient"

**原因**: Faucet 钱包余额不足  
**解决**: 向 faucet 钱包转账

### 问题: "Invalid Solana faucet private key format"

**原因**: 私钥格式错误  
**解决**: 确保是 base58 编码或 JSON 数组格式

### 问题: RPC 请求超时

**原因**: 免费 RPC 端点速率限制  
**解决**: 使用付费 RPC 服务（Infura, Alchemy, Helius）

## 成本估算

### Faucet 钱包充值成本（假设 100 用户/天，50% 使用率）

| 链 | 每用户成本 (Free) | 每天成本 | 每月成本 |
|----|------------------|---------|---------|
| Ethereum | 0.001 ETH (~$3.5) | $175 | $5,250 |
| TRON | 10 TRX (~$2) | $100 | $3,000 |
| Solana | 0.01 SOL (~$0.2) | $10 | $300 |
| **总计** | | **$285/天** | **$8,550/月** |

### 成本优化建议

1. **按需充值**: 只在用户使用时充值（已实现）
2. **VIP 分级**: 大部分用户使用 Free 级别
3. **余额监控**: 避免过度充值
4. **使用更便宜的链**: 优先引导用户使用 Solana

## 下一步行动

- [ ] 修复 ETHEREUM_RPC_URL 默认值问题
- [ ] 修复 ANKR_API_KEY 未设置时的 fallback
- [ ] 设置所有生产环境 secrets
- [ ] 为 faucet 钱包充值
- [ ] 部署到生产环境
- [ ] 集成 Slack/Email 告警
- [ ] 前端集成 wallet sponsor API
- [ ] 测试完整流程
