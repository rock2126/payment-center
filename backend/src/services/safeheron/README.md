# Safeheron 服务层

封装 Safeheron MPC 托管钱包平台的全部 API 调用，运行于 Cloudflare Workers（Web Crypto API，不依赖 Node.js SDK）。

## 文件说明

| 文件 | 职责 |
|------|------|
| `client.ts` | 底层 HTTP 客户端，负责 RSA-4096 签名 + AES-256-GCM 加解密（Auth 流程） |
| `wallet.service.ts` | 钱包账户管理（创建/查询/余额/地址/区块高度/维护状态） |
| `transaction.service.ts` | 交易全生命周期（创建/查询/归集/出金/加速/取消/手续费估算/列表轮询） |
| `webhook.handler.ts` | Webhook 事件处理（入账充值检测 + 出账状态同步 + Co-Signer 审批） |
| `whitelist.service.ts` | 白名单地址 CRUD |
| `aml.service.ts` | AML 地址预检 + Gas 余额查询 |
| `cosigner.ts` | Co-Signer 自动审批策略引擎 |

---

## Auth 流程（client.ts）

```
请求方：
  1. bizContent → AES/GCM 加密 → base64
  2. AES Key+IV → Safeheron RSA 公钥加密 → base64
  3. 所有字段按 key 字母序拼接 → SHA256WithRSA 签名

响应方：
  1. 验证 sig（用 Safeheron RSA 公钥）
  2. 用己方 RSA 私钥解密 key → 得到 AES Key+IV
  3. AES/GCM 解密 bizContent
```

---

## 钱包类型

| 类型 | accountTag | 用途 |
|------|-----------|------|
| `hot` | `NONE` | 出金热钱包，Co-Signer 自动审批 |
| `warm` | `NONE` | 大额归集 / MUSD 预存 |
| `gas_station` | `NONE` | 链上 Gas 补充 |
| `user` | `DEPOSIT` | 1用户1钱包，充值专用，`hiddenOnUI: true` |

---

## 交易状态映射

| Safeheron 状态 | 内部状态 |
|---------------|---------|
| SUBMITTED / SIGNING | `pending` |
| BROADCASTING / CONFIRMING | `broadcasting` |
| COMPLETED | `success` |
| CANCELLED / FAILED | `failed` |
| REJECTED | `rejected` |

**规则：状态只能向前推进，不可回滚。**

---

## 关键安全规则

- `customerRefId` **必须在调用 API 之前写入 DB**（防孤儿交易）
- 提现前必须调用 AML 预检（`aml.service.ts`）
- `failOnAml: true` 默认开启
- Webhook 所有分支（包括错误情况）均返回 `{"code":"200","message":"SUCCESS"}`，防止 Safeheron 重试风暴
- RSA 私钥 / API Key 通过 Cloudflare Workers Secrets 注入，不写代码

---

## 环境变量（wrangler secrets）

| 变量名 | 说明 |
|--------|------|
| `SAFEHERON_API_KEY` | 平台 API Key |
| `SAFEHERON_RSA_PRIVATE_KEY` | 己方 RSA-4096 私钥（PEM） |
| `SAFEHERON_PLATFORM_RSA_PUBLIC_KEY` | Safeheron 平台 RSA 公钥（PEM） |
| `SAFEHERON_API_BASE_URL` | 默认 `https://safeheron.mulletfinance.xyz`（nginx 反代） |
| `SAFEHERON_HOT_WALLET_ID` | 热钱包 accountKey |
| `SAFEHERON_WARM_WALLET_ID` | 温钱包 accountKey |

---

## Webhook 入站 IP 白名单

Safeheron 推送来源 IP（需在防火墙放行）：
```
18.162.105.64
18.167.22.59
18.167.21.182
```
