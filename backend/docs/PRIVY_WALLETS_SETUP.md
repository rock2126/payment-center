# Privy Wallets 配置说明

## 概述

本文档说明如何配置 LB/LD (协议金库) 和 GOV (治理) 的 Privy 钱包信息到 Cloudflare Workers 环境变量中。

---

## 钱包信息

### LB/LD Privy Wallet (协议金库/流动性池)

| 字段 | 值 |
|------|-----|
| **钱包地址** | `FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh` |
| **Authorization ID** | `kgf15yfo8rh4le3le1gxc3q6` |
| **Private Key** | 见 Cloudflare secret `LB_LD_PRIVATE_KEY`（不要在文档里写明文） |

**用途**: 
- 协议金库地址
- 用于 mpx-trade 的消费(changeType=3)和退款(changeType=4)转账
- LD 池管理

### GOV Privy Wallet (治理钱包)

| 字段 | 值 |
|------|-----|
| **钱包地址** | `Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf` |
| **Authorization ID** | `jystbmfhivzcr2cxwxapkipl` |
| **Private Key** | 见 Cloudflare secret `GOV_PRIVATE_KEY`（不要在文档里写明文；另外这个 GOV 钱包目前在 `src/` 代码里未见任何实际调用，功能疑似未落地） |

**用途**: 
- 治理相关操作
- DAO 投票和提案执行

---

## 配置步骤

### 方法 1: 使用自动化脚本 (推荐)

```bash
cd backend
./setup-privy-wallets.sh
```

这个脚本会自动设置所有必需的 Cloudflare Secrets。

### 方法 2: 手动设置

#### 1. 设置 LB/LD Wallet Private Key

```bash
cd backend
npx wrangler secret put LB_LD_PRIVATE_KEY
# 交互式提示会要求粘贴 wallet-auth:... 格式的私钥，不要写进脚本或文档里
```

#### 2. 设置 GOV Wallet Private Key

```bash
npx wrangler secret put GOV_PRIVATE_KEY
```

---

## 环境变量说明

### 在 wrangler.toml 中配置 (非敏感信息)

以下变量已添加到 `wrangler.toml` 的 `[vars]` 部分:

```toml
# LB/LD Privy Wallet Configuration (Protocol Vault)
LB_LD_WALLET_ADDRESS = "FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh"
LB_LD_AUTH_ID = "kgf15yfo8rh4le3le1gxc3q6"

# GOV Privy Wallet Configuration (Governance)
GOV_WALLET_ADDRESS = "Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf"
GOV_AUTH_ID = "jystbmfhivzcr2cxwxapkipl"
```

### 通过 Secrets 配置 (敏感信息)

以下变量必须通过 `wrangler secret put` 命令设置:

- `LB_LD_PRIVATE_KEY` - LB/LD 钱包私钥
- `GOV_PRIVATE_KEY` - GOV 钱包私钥

---

## 在代码中使用

### TypeScript 类型定义

已在 `src/index.ts` 的 `Env` 接口中添加:

```typescript
export interface Env {
  // ... 其他环境变量
  
  // LB/LD Privy Wallet Configuration (Protocol Vault)
  LB_LD_WALLET_ADDRESS?: string;
  LB_LD_AUTH_ID?: string;
  LB_LD_PRIVATE_KEY?: string;
  
  // GOV Privy Wallet Configuration (Governance)
  GOV_WALLET_ADDRESS?: string;
  GOV_AUTH_ID?: string;
  GOV_PRIVATE_KEY?: string;
}
```

### 代码示例

```typescript
// 使用 LB/LD 钱包
const lbLdAddress = c.env.LB_LD_WALLET_ADDRESS;
const lbLdAuthId = c.env.LB_LD_AUTH_ID;
const lbLdPrivateKey = c.env.LB_LD_PRIVATE_KEY;

// 使用 GOV 钱包
const govAddress = c.env.GOV_WALLET_ADDRESS;
const govAuthId = c.env.GOV_AUTH_ID;
const govPrivateKey = c.env.GOV_PRIVATE_KEY;
```

---

## 验证配置

### 1. 检查 wrangler.toml

```bash
cat wrangler.toml | grep -A 2 "LB_LD\|GOV"
```

应该看到:
```toml
LB_LD_WALLET_ADDRESS = "FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh"
LB_LD_AUTH_ID = "kgf15yfo8rh4le3le1gxc3q6"
GOV_WALLET_ADDRESS = "Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf"
GOV_AUTH_ID = "jystbmfhivzcr2cxwxapkipl"
```

### 2. 检查 Secrets

```bash
npx wrangler secret list
```

应该包含:
- `LB_LD_PRIVATE_KEY`
- `GOV_PRIVATE_KEY`

---

## 部署

配置完成后，部署到 Cloudflare:

```bash
npm run deploy
```

或者部署到开发环境:

```bash
npm run development
```

---

## 安全注意事项

⚠️ **重要**: 
1. ❌ 不要将私钥提交到 Git 仓库
2. ✅ 私钥必须通过 `wrangler secret put` 设置
3. ✅ 钱包地址和 Auth ID 可以在 `wrangler.toml` 中明文配置
4. ✅ 定期轮换私钥
5. ✅ 限制钱包权限，仅授予必要的操作权限

---

## 故障排查

### Secrets 未设置

**症状**: 代码运行时 `c.env.LB_LD_PRIVATE_KEY` 为 `undefined`

**解决**: 运行 `./setup-privy-wallets.sh` 或手动设置 secrets

### 钱包地址不匹配

**症状**: 交易发送到错误的地址

**解决**: 检查 `wrangler.toml` 中的地址配置

### 权限错误

**症状**: 签名失败或交易被拒绝

**解决**: 验证私钥是否正确，Auth ID 是否匹配

---

## 相关文档

- [Privy 文档](https://docs.privy.io/)
- [Cloudflare Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Wrangler 配置](https://developers.cloudflare.com/workers/wrangler/configuration/)

---

**最后更新**: 2026-01-01
**维护者**: Backend Team
