# Privy Wallets 配置说明

## 概述

本文档说明如何配置 LB/LD (协议金库) 的 Privy 钱包信息到 Cloudflare Workers 环境变量中。

---

## 钱包信息

### LB/LD Privy Wallet (协议金库/流动性池)

| 字段 | 值 |
|------|-----|
| **钱包地址** | `FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh` |
| **Authorization ID** | `kgf15yfo8rh4le3le1gxc3q6` |
| **Private Key** | 见 Cloudflare secret `LB_LD_PRIVATE_KEY`（不要在文档里写明文） |

**用途**：目前仅用于把资金从这个旧 LB/LD Privy 钱包转出的迁移工具函数（见 `src/routes/privy-routes.ts`）。成交结算（消费/退款）已经改走 Safeheron 签名的 `payoutMusdFromPlatform`，不再依赖这把私钥。

---

## 配置步骤

### 使用自动化脚本

```bash
cd backend
./setup-privy-wallets.sh
```

### 手动设置

```bash
cd backend
npx wrangler secret put LB_LD_PRIVATE_KEY
# 交互式提示会要求粘贴 wallet-auth:... 格式的私钥，不要写进脚本或文档里
```

---

## 环境变量说明

### 在 wrangler.toml 中配置 (非敏感信息)

```toml
LB_LD_SOL_ADDRESS = "FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh"
```

`LB_LD_AUTH_ID` 目前没有写进 `wrangler.toml`，代码里通过 `c.env.LB_LD_AUTH_ID` 读取，需要的话按 secret 方式配置（不属于强敏感信息但也没有明文写进配置文件）。

### 通过 Secrets 配置 (敏感信息)

- `LB_LD_PRIVATE_KEY` - LB/LD 钱包私钥

---

## 在代码中使用

### TypeScript 类型定义

见 `src/index.ts` 的 `Env` 接口：

```typescript
export interface Env {
  // ...
  LB_LD_SOL_ADDRESS?: string;
  LB_LD_AUTH_ID?: string;
  LB_LD_PRIVATE_KEY?: string;
}
```

### 代码示例

```typescript
const lbLdAuthId = c.env.LB_LD_AUTH_ID;
const lbLdPrivateKey = c.env.LB_LD_PRIVATE_KEY;
```

---

## 部署

```bash
npm run deploy
```

或者部署到开发环境：

```bash
npm run development
```

---

## 安全注意事项

⚠️ **重要**：
1. ❌ 不要将私钥提交到 Git 仓库
2. ✅ 私钥必须通过 `wrangler secret put` 设置
3. ✅ 钱包地址可以在 `wrangler.toml` 中明文配置，私钥不行
4. ✅ 定期轮换私钥
5. ✅ 限制钱包权限，仅授予必要的操作权限

---

## 故障排查

### Secrets 未设置

**症状**：代码运行时 `c.env.LB_LD_PRIVATE_KEY` 为 `undefined`

**解决**：运行 `./setup-privy-wallets.sh` 或手动设置 secrets

### 钱包地址不匹配

**症状**：交易发送到错误的地址

**解决**：检查 `wrangler.toml` 中的 `LB_LD_SOL_ADDRESS` 配置

### 权限错误

**症状**：签名失败或交易被拒绝

**解决**：验证私钥是否正确，Auth ID 是否匹配

---

## 相关文档

- [Privy 文档](https://docs.privy.io/)
- [Cloudflare Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Wrangler 配置](https://developers.cloudflare.com/workers/wrangler/configuration/)
