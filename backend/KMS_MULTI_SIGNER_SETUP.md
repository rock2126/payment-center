# AWS KMS Multi-Signer 设置指南

## 概述

本系统支持多签名架构，结合以下两种签名方式：

1. **Privy Authorization Keys** - 现有的 Privy 服务端钱包签名
2. **AWS KMS** - 使用 AWS Key Management Service 的 secp256k1 签名

## 签名模式

系统支持三种签名模式：

| 模式 | 说明 | 适用场景 |
|------|------|----------|
| `single` | 单签名（默认使用 Privy） | 普通交易 |
| `multi` | 多签名（所有启用的签名者都必须签名） | 高安全性交易 |
| `threshold` | 门限签名（达到指定权重即可） | 灵活的多签方案 |

## AWS KMS 配置

### 1. KMS 密钥要求

- **密钥类型**: ECC_SECG_P256K1 (secp256k1)
- **用途**: SIGN_VERIFY
- **区域**: 建议使用 `ap-east-1` (香港) 以获得最佳延迟

### 2. 环境变量配置

#### wrangler.toml 配置
```toml
[vars]
# AWS KMS 配置
AWS_KMS_REGION = "ap-east-1"

# Multi-Signer 配置
MULTI_SIGNER_MODE = "single"  # 选项: single, multi, threshold
MULTI_SIGNER_ENABLED = "privy,kms"  # 启用的签名者
# MULTI_SIGNER_THRESHOLD = "2"  # 门限模式所需权重
```

#### Secrets 配置（敏感信息）

```bash
# AWS KMS Key ARN
wrangler secret put AWS_KMS_KEY_ID
# 输入: arn:aws:kms:ap-east-1:123456789012:key/your-key-id

# AWS Access Key ID
wrangler secret put AWS_ACCESS_KEY_ID
# 输入: AKIAIOSFODNN7EXAMPLE

# AWS Secret Access Key
wrangler secret put AWS_SECRET_ACCESS_KEY
# 输入: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
```

## API 端点

### 1. 状态检查

```http
GET /api/kms/status
```

返回 KMS 和 Privy 签名者的配置状态。

**响应示例**:
```json
{
  "success": true,
  "status": {
    "kms": {
      "configured": true,
      "available": true,
      "region": "ap-east-1",
      "keyId": "arn:aws:kms:ap-east..."
    },
    "privy": {
      "configured": true,
      "available": true
    },
    "multiSigner": {
      "mode": "single",
      "enabledSigners": ["privy", "kms"]
    }
  }
}
```

### 2. 获取 KMS 公钥

```http
GET /api/kms/public-key
```

获取 KMS 密钥的公钥（用于验证签名或派生地址）。

**响应示例**:
```json
{
  "success": true,
  "publicKey": {
    "raw": "04abc123...",
    "compressed": "03abc123...",
    "ethAddress": "0x742d35Cc6634C0532925a3b844Bc9e7595f..."
  }
}
```

### 3. KMS 签名

```http
POST /api/kms/sign
Content-Type: application/json

{
  "messageHash": "0x1234..." // 32 字节消息哈希（hex 或 base64）
}
```

使用 KMS 对消息哈希进行签名。

**响应示例**:
```json
{
  "success": true,
  "signature": {
    "raw": "abc123...",
    "r": "abc...",
    "s": "123..."
  },
  "publicKey": "03abc123..."
}
```

### 4. 多签名

```http
POST /api/kms/multi-sign
Content-Type: application/json

{
  "walletId": "privy-wallet-id",
  "messageHash": "0x1234...",
  "privyTransaction": "base64-encoded-tx",
  "sponsor": true
}
```

同时使用 KMS 和 Privy 进行签名。

### 5. 原始签名（用于 TRON/EVM）

```http
POST /api/kms/raw-sign
Content-Type: application/json

{
  "hash": "0x1234...",
  "recoveryId": 27
}
```

**响应示例**:
```json
{
  "success": true,
  "signature": {
    "r": "0xabc...",
    "s": "0x123...",
    "v": 27,
    "full": "0xabc...123...1b",
    "raw": "abc123..."
  },
  "publicKey": "03abc123..."
}
```

## 测试验证

### 快速测试

```bash
# 1. 检查状态
curl https://api.mulletfinance.xyz/api/kms/status

# 2. 获取公钥
curl https://api.mulletfinance.xyz/api/kms/public-key

# 3. 测试签名
curl -X POST https://api.mulletfinance.xyz/api/kms/sign \
  -H "Content-Type: application/json" \
  -d '{"messageHash": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"}'
```

## 安全最佳实践

1. **密钥轮换**: 定期轮换 AWS 访问密钥
2. **最小权限**: KMS 用户只需要 `kms:Sign` 和 `kms:GetPublicKey` 权限
3. **监控**: 启用 AWS CloudTrail 监控 KMS 使用情况
4. **备份**: 确保有密钥恢复策略

### IAM 策略示例

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "kms:Sign",
        "kms:GetPublicKey",
        "kms:DescribeKey"
      ],
      "Resource": "arn:aws:kms:ap-east-1:*:key/*"
    }
  ]
}
```

## 故障排除

### 常见错误

| 错误 | 原因 | 解决方案 |
|------|------|----------|
| `KMS not configured` | 缺少必要的环境变量 | 检查 AWS_KMS_* 配置 |
| `Invalid hash length` | 消息哈希不是 32 字节 | 确保传入正确的哈希 |
| `AccessDeniedException` | IAM 权限不足 | 检查 IAM 策略 |
| `InvalidKeyUsageException` | 密钥类型不支持签名 | 使用 ECC_SECG_P256K1 密钥 |

### 日志查看

```bash
# 查看 Workers 日志
wrangler tail --format pretty
```

## 架构图

```
┌─────────────────┐     ┌─────────────────┐
│   Client App    │     │   Frontend      │
└────────┬────────┘     └────────┬────────┘
         │                       │
         ▼                       ▼
┌────────────────────────────────────────┐
│          Cloudflare Workers            │
│  ┌──────────────────────────────────┐  │
│  │        Multi-Signer Manager      │  │
│  └──────────┬───────────┬───────────┘  │
│             │           │              │
│      ┌──────▼──────┐ ┌──▼──────────┐   │
│      │   Privy     │ │   AWS KMS   │   │
│      │   Signer    │ │   Signer    │   │
│      └─────────────┘ └─────────────┘   │
└────────────────────────────────────────┘
         │                       │
         ▼                       ▼
┌─────────────────┐     ┌─────────────────┐
│  Privy Server   │     │   AWS KMS       │
│  Wallet API     │     │   (ap-east-1)   │
└─────────────────┘     └─────────────────┘
```

## 更新日志

- **2025-01-XX**: 初始版本 - 支持 Privy + AWS KMS 多签名
