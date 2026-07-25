# Safeheron Webhook / Callback URL 规范

> 域名:`https://api.mulletfinance.xyz`(Cloudflare Worker `backend`)
> 实现:[src/services/safeheron/webhook.handler.ts](../src/services/safeheron/webhook.handler.ts),挂载于 [src/index.ts:321](../src/index.ts#L321) → `app.route('/webhook/safeheron', …)`
> ⚠️ 路径前缀是 **`/webhook`(单数)**,不是 `/webhooks`(后者是 Privy 专用)。

---

## 配置到 Safeheron 的三个 URL

| 用途 | URL | 在哪配置 |
|---|---|---|
| 交易状态回调 | `https://api.mulletfinance.xyz/webhook/safeheron/transaction` | Safeheron 控制台 → API 用户 → Webhook |
| 充值入账回调 | `https://api.mulletfinance.xyz/webhook/safeheron/deposit` | Safeheron 控制台 → Webhook(INFLOW 事件) |
| Co-Signer 审批回调 | `https://api.mulletfinance.xyz/webhook/safeheron/cosigner` | **Co-Signer 程序配置文件**(非控制台) |

所有端点均为 `POST`,`Content-Type: application/json`。

---

### 1️⃣ `/webhook/safeheron/transaction` — 交易状态回调

- **方向**:Safeheron → 我方
- **加密**:`bizContent` / `key` 字段 AES-256-GCM 加密;验签原文固定为 `bizContent=…&key=…&timestamp=…`,算法 `SHA256WithRSA`,用 Safeheron Console 的 **Webhook RSA Public Key** 验签。
- **处理**:解密后按 `transactionStatus` 映射内部状态(`COMPLETED→success`、`FAILED/CANCELLED→failed`、`REJECTED→rejected` …),更新 `safeheron_transactions`,并联动 `chain_task_log` 翻 confirmed/failed;失败态推 Lark 告警。
- **响应**:合法回调返回 `200 {"code":"200","message":"SUCCESS"}`。验签或解密失败返回 HTTP 400,让 Safeheron 重试并在日志中暴露密钥/载荷配置问题。需**幂等**(按 `txKey`/`customerRefId`)。

### 2️⃣ `/webhook/safeheron/deposit` — 充值入账检测

- **方向**:Safeheron → 我方(同样 AES-256-GCM + Webhook RSA Public Key 验签)
- **触发**:仅当 `transactionDirection === 'INFLOW'` 且 `transactionStatus === 'COMPLETED'` 才处理,否则直接 200。
- **风控**:金额 < `MIN_DEPOSIT_AMOUNT`(默认 0.01)→ 反尘埃忽略;低于按链最低额(`getMinDepositUsd`)→ 不上账不归集。
- **业务**:幂等写入 `safeheron_transactions`(永不回滚到非终态),再用 `executionCtx.waitUntil` 异步触发 `handleDeposit`(用户 Vault → 平台热钱包归集),不阻塞响应。
- **响应**:合法回调返回 200;验签或解密失败返回 HTTP 400,让 Safeheron 重试。

### 3️⃣ `/webhook/safeheron/cosigner` — Co-Signer V3 审批回调

- **方向**:Co-Signer 程序 → 我方审批服务(**同步**,Co-Signer 等待 HTTP 响应体)
- **加密**:`bizContent = Base64(JSON({approvalId, type, detail}))`,**非 AES 加密**;验签算法 `RSA-PSS-SHA256`,用 **Co-Signer 公钥**(`SAFEHERON_COSIGNER_PUBLIC_KEY`)验。
- **处理**:`evaluateCosignerRequest()` 策略引擎裁决 APPROVE/REJECT;大额延迟场景在 Worker 内 `await`(上限 25s,Co-Signer V3 不支持异步回调)。
- **响应**:审批决定通过 **HTTP 响应体**直接返回(`buildCosignerResponse`,用回调私钥 `RSA-PSS-SHA256` 签名)。验签失败也必须返回 `REJECT` 响应体(**不能返回 4xx**,否则 Co-Signer 重试)。

---

## RSA 密钥归属

代码实际读取的 env(见 [client.ts](../src/services/safeheron/client.ts) 头注释 L11-14):

| env 变量 | 含义 | 来源 / 对应文件 |
|---|---|---|
| `SAFEHERON_API_KEY` | Safeheron Console 生成的 API Key | Safeheron 控制台 |
| `SAFEHERON_RSA_PRIVATE_KEY` | 我方私钥:API 请求签名 + Webhook 解密(缺省时的兜底) | **第 1 套** `safeheron_private_new.pem`(公钥上传控制台) |
| `SAFEHERON_PLATFORM_PUBLIC_KEY` | Safeheron 平台公钥:加密 AES 密钥 + 验 API 签名(缺省时的兜底) | Safeheron 提供 |
| `SAFEHERON_WEBHOOK_RSA_PRIVATE_KEY` | Webhook AES 解密专用私钥(可选,缺省复用 `SAFEHERON_RSA_PRIVATE_KEY`) | 可与 API 签名密钥分离 |
| `SAFEHERON_WEBHOOK_PUBLIC_KEY` | Safeheron Webhook 验签公钥 | Safeheron Console → Settings → API → Webhook RSA Public Key |
| `SAFEHERON_COSIGNER_PUBLIC_KEY` | Co-Signer 程序公钥:验 Co-Signer 回调签名 | Co-Signer 程序提供 |
| `SAFEHERON_CALLBACK_PRIVATE_KEY` | 回调响应签名私钥(缺省回退到 `SAFEHERON_RSA_PRIVATE_KEY`) | **第 2 套** `safeheron_private_2.pem`(公钥配到 Co-Signer) |

### 设置 secrets

```bash
cd backend
wrangler secret put SAFEHERON_API_KEY               # Safeheron 控制台生成
wrangler secret put SAFEHERON_RSA_PRIVATE_KEY       # < safeheron_private_new.pem (PKCS#8)
wrangler secret put SAFEHERON_PLATFORM_PUBLIC_KEY   # Safeheron 控制台下发
wrangler secret put SAFEHERON_COSIGNER_PUBLIC_KEY   # Co-Signer 程序公钥
wrangler secret put SAFEHERON_CALLBACK_PRIVATE_KEY  # < safeheron_private_2.pem (可选,缺省复用上面的)
# 以下两个可选,仅当 Webhook 密钥需要与 API 签名密钥分离时才单独设置：
wrangler secret put SAFEHERON_WEBHOOK_RSA_PRIVATE_KEY
wrangler secret put SAFEHERON_WEBHOOK_PUBLIC_KEY
```
