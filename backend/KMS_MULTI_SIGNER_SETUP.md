# AWS KMS 多签名设置指南

## 概述

本指南介绍如何配置 AWS KMS 作为多签名方案的一部分，与 Privy Authorization Keys 并行使用。

## 支持的签名模式

1. **single** - 单签名模式（默认）：只使用一个签名者
2. **multi** - 多签名模式：所有启用的签名者都必须签名
3. **threshold** - 门限签名模式：达到指定权重即可

## AWS KMS 配置

### 你的 KMS 信息

```
AWS 区域: ap-east-1 (亚太地区 - 香港)
KMS 密钥 ARN: arn:aws:kms:ap-east-1:423623858235:key/dcbaaa1e-649c-4320-83f1-f10344444c42
签名规格: ECC_SECG_P256K1 (secp256k1, 兼容 Solana/Ethereum/TRON)
```

### 配置环境变量

#### 1. 在 wrangler.toml 中设置非敏感配置

```toml
[vars]
# AWS KMS Configuration
AWS_KMS_REGION = "ap-east-1"

# Multi-Signer Configuration
MULTI_SIGNER_MODE = "single"      # 或 "multi" / "threshold"
MULTI_SIGNER_ENABLED = "privy,kms" # 启用的签名者
MULTI_SIGNER_THRESHOLD = "2"       # threshold 模式的最小权重
```

#### 2. 设置敏感密钥（使用 wrangler secret）

```bash
# AWS KMS Key ARN
wrangler secret put AWS_KMS_KEY_ID
# 输入: arn:aws:kms:ap-east-1:423623858235:key/dcbaaa1e-649c-4320-83f1-f10344444c42

# AWS Access Key ID
wrangler secret put AWS_ACCESS_KEY_ID
# 输入: AKIAWFIPTDA5YAC73DKX

# AWS Secret Access Key
wrangler secret put AWS_SECRET_ACCESS_KEY
# 输入: p7RsFM5rW3kFYopWFfhPqYkXpyQ3e3CcEsFR3Mdh
```

## API 端点

### 1. 获取 KMS 状态

```bash
GET /api/kms/status
```

响应：

```json
{
  "kms": {
    "enabled": true,
    "region": "ap-east-1",
    "keyId": "***44c42"
  },
  "multiSigner": {
    "config": {
      "mode": "single",
      "signers": [...]
    },
    "availableSigners": ["privy", "kms"]
  }
}
```

### 2. 获取 KMS 公钥

```bash
GET /api/kms/public-key
```

响应：

```json
{
  "uncompressed": "04...",
  "compressed": "02...",
  "format": "secp256k1"
}
```

### 3. 使用 KMS 签名

```bash
POST /api/kms/sign
Content-Type: application/json

{
  "hash": "0x..." // 32 字节 hex 格式的消息哈希
}
```

响应：

```json
{
  "signature": "0x...",
  "r": "0x...",
  "s": "0x...",
  "success": true
}
```

### 4. 多签名 API

```bash
POST /api/kms/multi-sign
Authorization: Bearer <privy_access_token>
Content-Type: application/json

{
  "walletId": "...",
  "hash": "0x...",
  "privyTransaction": "base64...", // 可选
  "sponsor": true
}
```

响应：

```json
{
  "success": true,
  "signatures": [
    { "signer": "privy", "success": true, "txHash": "..." },
    { "signer": "kms", "success": true, "signature": "0x..." }
  ],
  "totalWeight": 2,
  "requiredWeight": 2,
  "finalTxHash": "..."
}
```

### 5. 原始签名 API（用于 TRON）

```bash
POST /api/kms/raw-sign
Authorization: Bearer <privy_access_token>
Content-Type: application/json

{
  "walletId": "...",
  "hash": "0x...",
  "useBoth": true  // 是否同时使用 Privy 和 KMS
}
```

### 6. 签名验证 API

验证 secp256k1 ECDSA 签名是否有效。

```bash
POST /api/kms/verify
Content-Type: application/json

{
  "messageHash": "0x...",  // 32 字节 hex 格式的消息哈希
  "signature": "...",      // 64 字节 hex 格式的签名 (r + s)
  "publicKey": "04..."     // 65 字节未压缩公钥
}
```

响应：

```json
{
  "success": true,
  "valid": true,
  "details": {
    "messageHashLength": 32,
    "signatureLength": 64,
    "publicKeyFormat": "uncompressed"
  }
}
```

## 使用场景

### 场景 1: 单签名（仅 Privy）

```toml
MULTI_SIGNER_MODE = "single"
MULTI_SIGNER_ENABLED = "privy"
```

这是当前的默认配置，仅使用 Privy Authorization Keys 签名。

### 场景 2: 双重签名（Privy + KMS）

```toml
MULTI_SIGNER_MODE = "multi"
MULTI_SIGNER_ENABLED = "privy,kms"
```

每笔交易同时需要 Privy 和 KMS 签名才能执行。

### 场景 3: 门限签名

```toml
MULTI_SIGNER_MODE = "threshold"
MULTI_SIGNER_ENABLED = "privy,kms"
MULTI_SIGNER_THRESHOLD = "1"
```

只需要任意一个签名者签名即可（权重 >= 1）。

## 注意事项

### secp256k1 vs ed25519

- **AWS KMS ECC_SECG_P256K1** 使用 secp256k1 曲线
- **Solana** 使用 ed25519 曲线
- **Ethereum/TRON** 使用 secp256k1 曲线

因此，KMS 签名更适合用于：

- TRON 交易签名
- Ethereum/EVM 交易签名
- 作为 Solana 交易的额外验证层（需要链下验证）

### 签名流程

对于 TRON 交易：

1. 前端构建交易
2. 计算交易哈希
3. 调用 `/api/kms/raw-sign` 获取双重签名
4. 使用 Privy 签名广播交易
5. KMS 签名作为审计证据存储

对于 Solana 交易：

1. 使用 Privy signAndSendTransaction 执行交易
2. KMS 签名作为额外验证（可选）

## 安全建议

1. **永远不要在代码中硬编码 AWS 密钥**
2. **使用 wrangler secret 管理敏感信息**
3. **在 AWS 控制台启用 KMS 密钥轮换**
4. **设置 IAM 策略限制 KMS 密钥使用**
5. **监控 CloudTrail 日志以审计签名操作**

## 测试结果

**API 域名**: <https://api.mulletfinance.xyz>

### 1. KMS 状态测试

**请求**:

```bash
curl -s https://api.mulletfinance.xyz/api/kms/status | jq .
```

**响应**:

```json
{
  "kms": {
    "enabled": true,
    "region": "ap-east-1",
    "keyId": "***44444c42"
  },
  "multiSigner": {
    "config": {
      "mode": "single",
      "threshold": 1,
      "signers": [
        {
          "type": "privy",
          "enabled": true,
          "required": true,
          "weight": 1
        },
        {
          "type": "kms",
          "enabled": true,
          "required": false,
          "weight": 1
        }
      ]
    },
    "availableSigners": [
      "privy",
      "kms"
    ]
  }
}
```

### 2. 公钥获取测试

**请求**:

```bash
curl -s https://api.mulletfinance.xyz/api/kms/public-key | jq .
```

**响应**:

```json
{
  "uncompressed": "04f9517bc6f3ef3dcc8d683c2b695b1499e8d9408efc85ef8af4b803f04cbfffb247042c3f380618fe3ad9bc8156c5ad802ff241dbcd3d858789984f3a97bbd231",
  "compressed": "03f9517bc6f3ef3dcc8d683c2b695b1499e8d9408efc85ef8af4b803f04cbfffb2",
  "format": "secp256k1",
  "keyId": "***44444c42"
}
```

### 3. 签名测试

**请求**:

```bash
curl -s -X POST https://api.mulletfinance.xyz/api/kms/sign \
  -H "Content-Type: application/json" \
  -d '{"hash": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"}' | jq .
```

**请求参数**:

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `hash` | string | ✅ | 32 字节 hex 格式的消息哈希 (带或不带 0x 前缀) |

**响应**:

```json
{
  "signature": "0x90bc138d34c01bce8eb63e87fa27b267001e0bd0bd0e6d0da44bb8a62eac36ca4195d826dc1fbf24d739720119874862907eb134cb3ad2f2af741f3439064c48",
  "r": "0x90bc138d34c01bce8eb63e87fa27b267001e0bd0bd0e6d0da44bb8a62eac36ca",
  "s": "0x4195d826dc1fbf24d739720119874862907eb134cb3ad2f2af741f3439064c48",
  "success": true
}
```

**响应字段**:

| 字段 | 类型 | 说明 |
|------|------|------|
| `signature` | string | 64 字节签名 (r + s 拼接) |
| `r` | string | 签名 r 值 (32 字节) |
| `s` | string | 签名 s 值 (32 字节，已 Low-S 规范化) |
| `success` | boolean | 签名是否成功 |

### 4. 签名验证测试

**请求**:

```bash
curl -s -X POST https://api.mulletfinance.xyz/api/kms/verify \
  -H "Content-Type: application/json" \
  -d '{
    "messageHash": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    "signature": "90bc138d34c01bce8eb63e87fa27b267001e0bd0bd0e6d0da44bb8a62eac36ca4195d826dc1fbf24d739720119874862907eb134cb3ad2f2af741f3439064c48",
    "publicKey": "04f9517bc6f3ef3dcc8d683c2b695b1499e8d9408efc85ef8af4b803f04cbfffb247042c3f380618fe3ad9bc8156c5ad802ff241dbcd3d858789984f3a97bbd231"
  }' | jq .
```

**请求参数**:

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `messageHash` | string | ✅ | 32 字节 hex 格式的消息哈希 |
| `signature` | string | ✅ | 64 字节 hex 格式的签名 (r + s) |
| `publicKey` | string | ✅ | 65 字节未压缩公钥 (以 04 开头) |

**响应 (有效签名)**:

```json
{
  "success": true,
  "valid": true,
  "details": {
    "messageHashLength": 32,
    "signatureLength": 64,
    "publicKeyFormat": "uncompressed"
  }
}
```

**响应 (无效签名)**:

```json
{
  "success": true,
  "valid": false,
  "details": {
    "messageHashLength": 32,
    "signatureLength": 64,
    "publicKeyFormat": "uncompressed"
  }
}
```

**响应字段**:

| 字段 | 类型 | 说明 |
|------|------|------|
| `success` | boolean | API 请求是否成功 |
| `valid` | boolean | 签名是否有效 |
| `details.messageHashLength` | number | 消息哈希长度 (字节) |
| `details.signatureLength` | number | 签名长度 (字节) |
| `details.publicKeyFormat` | string | 公钥格式 |

### 5. 无效签名验证测试

**测试方法**: 将有效签名的最后一个字节从 `48` 改为 `00`

**请求**:

```bash
curl -s -X POST https://api.mulletfinance.xyz/api/kms/verify \
  -H "Content-Type: application/json" \
  -d '{
    "messageHash": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    "signature": "90bc138d34c01bce8eb63e87fa27b267001e0bd0bd0e6d0da44bb8a62eac36ca4195d826dc1fbf24d739720119874862907eb134cb3ad2f2af741f3439064c00",
    "publicKey": "04f9517bc6f3ef3dcc8d683c2b695b1499e8d9408efc85ef8af4b803f04cbfffb247042c3f380618fe3ad9bc8156c5ad802ff241dbcd3d858789984f3a97bbd231"
  }' | jq .
```

**响应**:

```json
{
  "success": true,
  "valid": false,
  "details": {
    "messageHashLength": 32,
    "signatureLength": 64,
    "publicKeyFormat": "uncompressed"
  }
}
```

**验证原理**:

签名验证使用 secp256k1 ECDSA 数学公式：

```
给定: 消息哈希 z, 签名 (r, s), 公钥 Q

1. s_inv = s⁻¹ mod n          // 计算 s 的模逆
2. u1 = z * s_inv mod n
3. u2 = r * s_inv mod n
4. R = u1*G + u2*Q            // 椭圆曲线点运算
5. 验证: R.x mod n == r       // 相等则签名有效
```

任何对签名的修改（即使只改一个字节）都会导致 `R.x mod n != r`，验证失败。

### 测试结果总结

| 端点 | 状态 | 说明 |
|------|------|------|
| `GET /api/kms/status` | ✅ 通过 | KMS 和 Privy 都已启用 |
| `GET /api/kms/public-key` | ✅ 通过 | 成功获取 secp256k1 公钥 (65 字节) |
| `POST /api/kms/sign` | ✅ 通过 | 签名成功，Low-S 已规范化 |
| `POST /api/kms/verify` | ✅ 通过 | 有效签名验证通过 |
| 无效签名验证 | ✅ 通过 | 正确拒绝篡改的签名 |

### 当前生产配置

- **签名模式**: `single` (单签)
- **可用签名者**: `privy` + `kms`
- **KMS 区域**: `ap-east-1` (香港)
- **公钥格式**: secp256k1 (兼容 Ethereum/TRON)

## 文件结构

```
backend/src/
├── services/
│   ├── kms-signer.ts       # AWS KMS 签名器
│   └── multi-signer.ts     # 多签名管理器
├── routes/
│   └── kms-routes.ts       # KMS API 路由
└── index.ts                # 主入口（包含路由挂载）
```
