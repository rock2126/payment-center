# Privy Webhooks 配置指南

## 概述

Privy Webhooks 允许我们在用户执行特定操作时接收实时通知，例如创建钱包。这对于实现 **Gas Sponsorship**（自动充值）功能至关重要。

## 📋 支持的事件

| 事件类型 | 事件名称 | 描述 | 是否使用 |
|---------|---------|------|---------|
| 用户创建 | `user.created` | 新用户注册 | ✅ 记录日志 |
| 用户登录 | `user.authenticated` | 用户登录成功 | ✅ 记录日志 |
| **钱包创建** | **`user.wallet_created`** | **用户创建新钱包** | **✅ 自动充值** |
| 关联账户 | `user.linked_account` | 用户关联新登录方式 | ✅ 记录日志 |
| 取消关联 | `user.unlinked_account` | 用户取消关联 | ⚪ 忽略 |
| 测试事件 | `privy.test` | Dashboard 测试 | ✅ 测试用 |

## 🔧 配置步骤

### 1. 在 Privy Dashboard 配置 Webhook

1. 访问 [Privy Dashboard](https://dashboard.privy.io/)
2. 进入 **Configuration → Webhooks**
3. 点击 **Add Endpoint**
4. 配置：
   - **Endpoint URL**: `https://your-worker.workers.dev/webhooks/privy`
   - **Events**: 勾选以下事件
     - ✅ `user.created`
     - ✅ `user.authenticated`
     - ✅ `user.wallet_created` ⭐ **最重要**
     - ✅ `user.linked_account`

### 2. 获取 Webhook Signing Key

1. 在 Privy Dashboard 的 Webhooks 页面
2. 复制 **Webhook Signing Key**（用于验证请求签名）
3. 保存到 Cloudflare Workers 环境变量：

```bash
wrangler secret put PRIVY_WEBHOOK_SIGNING_KEY
# 粘贴从 Dashboard 复制的 signing key
```

### 3. 配置 Faucet Private Keys

为了自动充值新钱包，需要配置 faucet 私钥：

#### TRON Faucet

```bash
# 设置 TRON faucet 私钥（用于给新 TRON 钱包充值）
wrangler secret put TRON_FAUCET_PRIVATE_KEY
# 输入私钥（十六进制格式）

# 可选：设置初始充值金额（默认 10 TRX）
wrangler secret put TRON_INITIAL_FUNDING
# 例如：10
```

#### Solana Faucet

```bash
# 设置 Solana faucet 私钥（用于给新 Solana 钱包充值）
wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
# 输入私钥（base58 格式）

# 可选：设置初始充值金额（默认 0.01 SOL）
wrangler secret put SOLANA_INITIAL_FUNDING
# 例如：0.01
```

### 4. 本地测试（使用 ngrok）

在开发环境测试 webhooks：

```bash
# 1. 启动本地 Worker
npm run dev

# 2. 在另一个终端启动 ngrok
ngrok http 8787

# 3. 复制 ngrok URL（例如：https://abc123.ngrok.io）
# 4. 在 Privy Dashboard 添加测试端点：
#    https://abc123.ngrok.io/webhooks/privy

# 5. 在 Dashboard 点击 "Test webhook" 按钮
# 6. 检查终端日志，应该看到：
#    [Privy Webhook] Test event received: Hello, World!
```

## 📡 Webhook Endpoint

### POST `/webhooks/privy`

接收来自 Privy 的 webhook 事件。

**请求头：**
- `privy-webhook-signature`: HMAC-SHA256 签名（用于验证请求）

**请求体示例（`user.wallet_created`）：**

```json
{
  "type": "user.wallet_created",
  "user": {
    "id": "did:privy:clxxx1234567890",
    "created_at": 1702345678,
    "linked_accounts": [
      {
        "type": "wallet",
        "address": "TYASr5UV6HEcXatwdFQfmLVUqQQQMUxHLS",
        "verified_at": 1702345678
      }
    ],
    "has_accepted_terms": true,
    "is_guest": false,
    "mfa_methods": []
  }
}
```

**响应：**

```json
{
  "received": true,
  "type": "user.wallet_created",
  "timestamp": "2024-01-01T00:00:00.000Z"
}
```

### GET `/webhooks/privy/test`

测试端点是否正常工作。

**响应：**

```json
{
  "status": "ok",
  "message": "Privy webhook endpoint is ready",
  "supportedEvents": [
    "user.created",
    "user.authenticated",
    "user.wallet_created",
    "user.linked_account",
    "privy.test"
  ]
}
```

## 🎯 Gas Sponsorship 逻辑

当收到 `user.wallet_created` 事件时：

1. **识别钱包类型：**
   - TRON: 地址以 `T` 开头，长度 34 字符
   - Solana: base58 编码，长度 32-44 字符

2. **自动充值：**
   - **TRON**: 发送 10 TRX（约 $2）用于能量和带宽
   - **Solana**: 发送 0.01 SOL（约 $0.2）用于交易费

3. **防止重复：**
   - 记录到数据库（D1）
   - 检查是否已经充值过
   - 限制每个钱包只充值一次

## 🔒 安全性

### 1. 签名验证

所有 webhook 请求都必须验证签名：

```typescript
const signature = request.headers.get('privy-webhook-signature');
const signingKey = env.PRIVY_WEBHOOK_SIGNING_KEY;

// 使用 HMAC-SHA256 验证
const isValid = await verifyWebhookSignature(request, signingKey);
if (!isValid) {
  return c.json({ error: 'Invalid signature' }, 401);
}
```

### 2. IP 白名单（可选）

Privy webhooks 只会从以下 IP 发送：

```
44.228.126.217
50.112.21.217
52.24.126.164
54.148.139.208
2600:1f24:64:8000::/52
```

可以在 Cloudflare Workers 中添加 IP 检查。

## 🔁 重试机制

如果端点返回非 2xx 状态码，Privy 会按以下时间间隔重试：

- 立即重试
- 5 秒后
- 5 分钟后
- 30 分钟后
- 2 小时后
- 5 小时后
- 10 小时后
- 10 小时后（最后一次）

**注意：** 连续 5 天失败后，端点会被自动禁用。

## 📊 监控和日志

所有 webhook 事件都会记录到 Cloudflare Workers 日志：

```bash
# 查看实时日志
wrangler tail

# 查看特定时间段的日志
wrangler tail --since 1h
```

**日志示例：**

```
[Privy Webhook] Received event: user.wallet_created
[Privy Webhook] Sponsoring TRON wallet: TYASr5UV6HEcXatwdFQfmLVUqQQQMUxHLS
[Privy Webhook] ✅ TRON wallet sponsorship queued
```

## 🧪 测试清单

- [ ] 在 Privy Dashboard 添加 webhook 端点
- [ ] 设置 `PRIVY_WEBHOOK_SIGNING_KEY`
- [ ] 设置 `TRON_FAUCET_PRIVATE_KEY`
- [ ] 设置 `SOLANA_FAUCET_PRIVATE_KEY`（可选）
- [ ] 在 Dashboard 发送测试事件 (`privy.test`)
- [ ] 创建测试用户并生成钱包
- [ ] 验证钱包是否自动收到充值
- [ ] 检查 Workers 日志确认处理成功

## 📚 参考文档

- [Privy Webhooks 概览](https://docs.privy.io/user-management/users/webhooks/overview)
- [处理 Webhook 事件](https://docs.privy.io/user-management/users/webhooks/handling-events)
- [Privy User Object](https://docs.privy.io/user-management/users/the-user-object)
- [Gas Sponsorship 设置指南](./GAS_SPONSORSHIP_SETUP.md)

## ❓ 常见问题

### Q: Webhook 端点一直返回 401 怎么办？

A: 检查以下几点：
1. `PRIVY_WEBHOOK_SIGNING_KEY` 是否正确设置
2. 签名验证逻辑是否正确实现
3. 查看 Workers 日志确认错误详情

### Q: 新钱包没有收到充值怎么办？

A: 检查：
1. Faucet 私钥是否正确设置
2. Faucet 钱包是否有足够余额
3. 查看 Workers 日志确认是否收到 `user.wallet_created` 事件
4. 检查数据库是否已经记录过该钱包（防重复）

### Q: 如何在生产环境禁用某些事件？

A: 在 Privy Dashboard 的 Webhooks 设置中，取消勾选不需要的事件类型。

## 🚀 部署

```bash
# 部署到生产环境
npm run deploy

# 或使用 wrangler
wrangler deploy
```

部署后，在 Privy Dashboard 更新 webhook 端点 URL 为生产环境地址。
