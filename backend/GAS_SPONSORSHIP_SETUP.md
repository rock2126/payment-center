# TRON Gas 赞助功能 - 部署指南

## 📋 功能概述

后端为用户提供 TRON 交易的 gas 赞助功能，用户无需持有 TRX 即可进行 USDT/USDC 转账和跨链桥接。

### ✨ 核心特性

- ✅ **无需 TRX**: 用户无需持有 TRX，后端代付所有 gas 费用
- ✅ **防滥用机制**: 多层限流 + 费用上限 + 交易类型白名单
- ✅ **动态限额**: 支持基于用户等级的不同限额（VIP、鲸鱼用户）
- ✅ **实时监控**: 完整的监控日志和统计端点
- ✅ **优雅降级**: 赞助失败时自动回退到用户自付模式

## 🔧 部署步骤

### 1. 配置环境变量

```bash
cd backend

# 1. 创建赞助钱包私钥（新钱包）
# 建议：专门创建一个新的 TRON 钱包用于赞助
wrangler secret put TRON_SPONSOR_PRIVATE_KEY
# 输入: 您的 TRON 私钥（不要 0x 前缀）

# 2. 配置每日限额（可选，默认 10）
wrangler secret put MAX_SPONSORED_TX_PER_DAY
# 输入: 20  (或其他数值)

# 3. 确保已配置其他必需变量
wrangler secret put PRIVY_APP_SECRET
wrangler secret put SESSION_SIGNER_PRIVATE_KEY
wrangler secret put ANKR_API_KEY
```

### 2. 配置 KV Namespace

```bash
# 创建 KV namespace（如果还没有）
wrangler kv:namespace create "KV"

# 输出类似：
# { binding = "KV", id = "your-kv-id" }
```

更新 `wrangler.toml`:

```toml
[[kv_namespaces]]
binding = "KV"
id = "your-kv-id"  # 替换为上面输出的 ID
```

### 3. 向赞助钱包充值

```bash
# 1. 获取赞助钱包地址
# 使用 TronWeb 或钱包工具根据私钥生成地址

# 2. 充值建议金额
# 基础用户（10次/天）: 500-1000 TRX
# VIP用户（50次/天）: 2000-3000 TRX
# 生产环境推荐: ≥5000 TRX

# 3. 考虑租赁 Energy 降低成本
# 访问 https://gas.st/ 租赁 Energy
# 可节省约 95% 的 gas 费用（0.5 TRX vs 20 TRX）
```

### 4. 部署后端

```bash
# 构建和部署
npm run deploy

# 或使用 wrangler
wrangler deploy
```

### 5. 验证部署

```bash
# 测试监控端点
curl -H "X-API-Key: your-api-key" \
  https://your-backend.workers.dev/api/tron-transaction/sponsor-stats

# 预期响应：
# {
#   "date": "2025-11-23",
#   "totalSponsored": 0,
#   "sponsorBalance": "5000.00 TRX",
#   "topUsers": [],
#   "limit": 10,
#   "status": "OK"
# }
```

## 📱 前端集成

前端已自动集成赞助功能，会优先尝试使用 gas 赞助：

```typescript
// TransferCryptoDialog.tsx 中的逻辑
try {
  // 优先使用 gas 赞助（无需 TRX）
  result = await createDeBridgeOrderWithSponsorship(...);
  console.log('✅ Gas sponsorship successful!');
} catch (sponsorError) {
  // 赞助失败时回退到自付模式
  if (sponsorError.message.includes('limit exceeded')) {
    showError('Daily free transaction limit reached. Please ensure you have 50 TRX.');
  }
  
  // Fallback: 用户自己支付 gas
  result = await createDeBridgeOrder(...);
}
```

### 用户体验

- ✅ **首次使用**: 自动使用 gas 赞助，无需持有 TRX
- ✅ **达到限额**: 显示提示，要求用户持有 50 TRX
- ✅ **VIP 用户**: 更高限额（50次/天），持有 ≥1000 MTLP
- ✅ **鲸鱼用户**: 无限制，持有 ≥10000 MTLP

## 📊 监控和告警

### 1. 实时监控端点

```bash
GET /api/tron-transaction/sponsor-stats
Headers: X-API-Key: your-api-key

Response:
{
  "date": "2025-11-23",
  "totalSponsored": 125,          // 今日赞助交易数
  "sponsorBalance": "4532.45 TRX", // 钱包余额
  "topUsers": [                    // 热门用户
    { "userId": "user123", "count": 15 },
    { "userId": "user456", "count": 10 }
  ],
  "limit": 10,                     // 基础限额
  "status": "OK"                   // 或 "LOW_BALANCE_WARNING"
}
```

### 2. 告警阈值

| 状态 | 余额 | 操作 |
|------|------|------|
| 🟢 OK | ≥1000 TRX | 正常运行 |
| 🟡 LOW_BALANCE_WARNING | <1000 TRX | 需要充值 |
| 🔴 CRITICAL | <100 TRX | 立即充值 |

### 3. 日志查询

```bash
# KV 中的日志（7天保留）
# 键格式: tron:sponsor:log:{type}:{timestamp}:{userId}

# 事件类型：
# - TRANSACTION_SPONSORED: 成功赞助
# - RATE_LIMIT_EXCEEDED: 超过限额

# 限流计数器：
# 键格式: tron:sponsor:ratelimit:{userId}:{date}
```

## 💰 成本控制

### 防滥用机制

#### 1. 费用上限
```typescript
MAX_FEE_LIMIT = 50 TRX  // 单笔交易最大费用
```

#### 2. 交易类型白名单
```typescript
ALLOWED_CONTRACT_TYPES = [
  'TransferContract',        // TRX 转账
  'TriggerSmartContract',    // USDT/USDC 转账
  'TransferAssetContract',   // TRC-10 代币
]
```

#### 3. 动态限流

| 用户等级 | MTLP 持仓 | 每日限额 |
|---------|----------|---------|
| 基础用户 | < 1000 | 10 次/天 |
| VIP | ≥ 1000 | 50 次/天 |
| 鲸鱼 | ≥ 10000 | 无限制 |

#### 4. 成本优化建议

**方案1: 租赁 Energy（推荐）**
```bash
# 使用 gas.st 租赁 Energy
# 成本对比：
# - 直接消耗 TRX: ~20 TRX/次 = $3/次
# - 租赁 Energy:   ~0.5 TRX/次 = $0.075/次
# - 节省: 95%

# 每日 10 笔交易：
# - 不租赁: 200 TRX/天 ≈ $30/天 ≈ $900/月
# - 租赁后: 5 TRX/天 ≈ $0.75/天 ≈ $22.5/月
```

**方案2: 质押 TRX**
```bash
# 质押 TRX 获取 Energy
# 需要质押: ~32,000 TRX (获取 65000 Energy)
# 适合长期运营
```

**方案3: 混合模式**
```bash
# 质押 10,000 TRX（基础 Energy）
# + 租赁 Energy（高峰期）
# 成本: ~$15/月
```

### 实际成本估算

假设：
- 每笔交易消耗: 65000 Energy
- 使用租赁方案: 0.5 TRX/次

| 每日交易量 | 月成本（TRX） | 月成本（USD） |
|-----------|-------------|-------------|
| 10 | 150 | ~$22.5 |
| 50 | 750 | ~$112.5 |
| 100 | 1500 | ~$225 |
| 500 | 7500 | ~$1,125 |

## 🚀 高级配置

### 1. 根据 MARS 持仓动态调整限额

编辑 `backend/src/routes/tron-transaction.ts`:

```typescript
// Line ~280
const BASE_LIMIT = parseInt(c.env.MAX_SPONSORED_TX_PER_DAY || '10');
let MAX_SPONSORED_TX_PER_DAY = BASE_LIMIT;

// 实现用户等级检查
const mtlpBalance = await getUserMtlpBalance(claims.userId);
if (mtlpBalance >= 10000) {
  MAX_SPONSORED_TX_PER_DAY = 999999; // 无限制
} else if (mtlpBalance >= 1000) {
  MAX_SPONSORED_TX_PER_DAY = 50; // VIP
}
```

### 2. 将日志存储到 D1 Database

创建表：
```sql
CREATE TABLE sponsor_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  user_id TEXT NOT NULL,
  txid TEXT,
  contract_type TEXT,
  fee_limit INTEGER,
  sponsor_address TEXT,
  data TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_user_created ON sponsor_events(user_id, created_at);
CREATE INDEX idx_type_created ON sponsor_events(type, created_at);
```

取消注释 `logSponsorEvent` 中的 D1 代码：
```typescript
await env.D1_DATABASE?.prepare(
  'INSERT INTO sponsor_events (type, user_id, data, created_at) VALUES (?, ?, ?, ?)'
).bind(event.type, event.userId, JSON.stringify(event), new Date().toISOString()).run();
```

### 3. 设置余额告警

使用 Cloudflare Workers Cron Triggers:

```typescript
// wrangler.toml
[triggers]
crons = ["0 */6 * * *"]  // 每6小时检查一次

// index.ts
export default {
  async scheduled(event, env, ctx) {
    // 检查赞助钱包余额
    const balance = await getSponsorBalance(env);
    
    if (balance < 1000) {
      // 发送告警（Slack/Email/Discord）
      await sendAlert({
        level: 'WARNING',
        message: `Sponsor wallet balance low: ${balance} TRX`,
        action: 'Please refill sponsor wallet'
      });
    }
  }
}
```

## 🐛 故障排查

### 问题1: "TRON sponsor wallet not configured"

**原因**: 未设置 `TRON_SPONSOR_PRIVATE_KEY`

**解决**:
```bash
wrangler secret put TRON_SPONSOR_PRIVATE_KEY
```

### 问题2: "Daily sponsorship limit exceeded"

**原因**: 用户达到每日限额

**解决**:
1. 提示用户持有 50 TRX（前端已自动处理）
2. 或增加 `MAX_SPONSORED_TX_PER_DAY`
3. 或引导用户升级到 VIP（持有 MTLP）

### 问题3: "Transaction broadcast failed"

**原因**: 赞助钱包余额不足或 Energy 耗尽

**解决**:
1. 检查余额: `GET /api/tron-transaction/sponsor-stats`
2. 充值 TRX 或租赁 Energy
3. 查看 Cloudflare Workers 日志

### 问题4: "KV unavailable"

**原因**: KV namespace 未配置或故障

**影响**: 限流功能失效，但赞助功能仍可用

**解决**:
1. 检查 `wrangler.toml` 中的 KV 配置
2. 短期影响不大（优雅降级）
3. 长期需要修复以防止滥用

## 📈 性能优化

### 1. 批量交易处理

对于频繁交易的用户，可以考虑批量处理：

```typescript
// 未来优化：支持批量赞助
app.post('/sponsor-batch', async (c) => {
  const { transactions } = await c.req.json();
  
  // 一次性签名多个交易
  // 减少 Privy API 调用
});
```

### 2. 缓存优化

```typescript
// 缓存用户限额状态（减少 KV 读取）
const userLimitCache = new Map();

// 缓存赞助钱包余额（减少 RPC 调用）
let cachedBalance = { value: 0, timestamp: 0 };
```

### 3. 并发控制

```typescript
// 使用 Durable Objects 实现分布式锁
// 防止并发请求导致超额赞助
```

## 📚 相关文档

- [TRON Multi-Sign 机制](https://developers.tron.network/docs/multi-signature)
- [Privy Session Signer](https://docs.privy.io/guide/server/wallets/signing)
- [DeBridge API](https://docs.debridge.finance/)
- [Cloudflare KV](https://developers.cloudflare.com/kv/)
- [Gas.st Energy 租赁](https://gas.st/)

## ✅ 检查清单

部署前请确认：

- [ ] ✅ 已设置 `TRON_SPONSOR_PRIVATE_KEY`
- [ ] ✅ 已设置 `PRIVY_APP_SECRET`
- [ ] ✅ 已设置 `SESSION_SIGNER_PRIVATE_KEY`
- [ ] ✅ 已配置 KV namespace
- [ ] ✅ 赞助钱包已充值（≥5000 TRX）
- [ ] ✅ 已考虑租赁 Energy 降低成本
- [ ] ✅ 已设置监控告警
- [ ] ✅ 已测试 `/sponsor-stats` 端点
- [ ] ✅ 前端已部署最新版本

## 🎯 后续优化方向

1. **用户等级系统**: 根据 MTLP 持仓量动态调整限额
2. **成本优化**: 集成 gas.st API 自动租赁 Energy
3. **风控升级**: 引入机器学习检测异常交易模式
4. **可视化监控**: 开发管理后台仪表盘
5. **多链支持**: 扩展到 Solana、Ethereum 的 gas 赞助

---

**维护负责人**: Backend Team  
**最后更新**: 2025-11-23  
**版本**: 1.0.0
