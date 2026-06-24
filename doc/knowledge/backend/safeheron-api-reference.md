# Safeheron 接口与含义参考

> 本文档汇总 **Safeheron MPC 托管平台** 官方 REST API、本项目 Worker 入站 Webhook/Co-Signer、以及 Admin 调试端点。  
> 实现代码：`backend/src/services/safeheron/`  
> 相关：[[backend/worker-overview]] · [[wallet/deposit-flow]] · [[wallet/withdrawal-flow]]

---

## 一、架构角色

| 组件 | 职责 |
|------|------|
| Safeheron 平台 | MPC 托管 Vault Account、链上签名、交易广播 |
| `client.ts` | RSA-4096 签名 + AES-256-GCM 加解密 HTTP 客户端 |
| `wallet.service.ts` | 账户/地址/余额管理 |
| `transaction.service.ts` | 创建/查询/归集/出金/取消/手续费估算 |
| `webhook.handler.ts` | 入账检测、交易状态同步 |
| `cosigner.ts` | Co-Signer V3 自动审批策略 |
| `whitelist.service.ts` | 提币白名单 CRUD |
| `aml.service.ts` | AML 地址预检 + Gas Station 余额 |

**API Base URL**：`https://api.safeheron.vip`（生产经 nginx 反代：`SAFEHERON_API_BASE_URL`）

**鉴权**：RSA-4096 请求签名 + AES-256-GCM 载荷加密（详见 `client.ts` 头注释）

---

## 二、官方 REST API（本项目已对接）

### 2.1 账户 / 钱包（Account）

| 方法 | 路径 | 含义 | 封装位置 |
|------|------|------|----------|
| POST | `/v1/account/create` | 创建 Vault Account（用户充值钱包 / 热温钱包） | `wallet.service.ts` |
| POST | `/v1/account/list` | 分页查询账户列表 | `wallet.service.ts` |
| POST | `/v1/account/coin/create` | 为账户添加币种并生成收款地址 | `wallet.service.ts` |
| POST | `/v1/account/coin/list` | 查询账户内已启用币种及地址 | `wallet.service.ts` |
| POST | `/v1/account/address/balance` | 查询指定地址余额 | `wallet.service.ts` |

**钱包类型（accountTag）**：

| 类型 | accountTag | 用途 |
|------|-----------|------|
| `hot` | `NONE` | 出金热钱包，Co-Signer 自动审批 |
| `warm` | `NONE` | 大额归集 / MUSD 预存 |
| `gas_station` | `NONE` | 链上 Gas 补充 |
| `user` | `DEPOSIT` | 1 用户 1 钱包，充值专用，`hiddenOnUI: true` |

### 2.2 币种（Coin）

| 方法 | 路径 | 含义 | 封装位置 |
|------|------|------|----------|
| POST | `/v1/coin/list` | 查询平台支持的全部 coinKey | `index.ts` Admin 端点 |
| POST | `/v1/coin/address/check` | 校验地址格式是否合法 | `wallet.service.ts` |
| POST | `/v1/coin/block-height` | 查询指定币种当前区块高度 | `wallet.service.ts` |
| POST | `/v1/coin/maintain/list` | 查询维护中（暂停服务）的币种 | `wallet.service.ts` |

**coinKey 命名示例**：`SOL_USDC`、`TRON_USDT`、`ETH_USDT`

### 2.3 交易（Transaction）

| 方法 | 路径 | 含义 | 封装位置 |
|------|------|------|----------|
| POST | `/v3/transactions/create` | 创建转账（出金到一次性地址 / 内部归集） | `transaction.service.ts` |
| POST | `/v3/transactions/recreate` | 加速/重建 stuck 交易 | `transaction.service.ts` |
| POST | `/v1/transactions/one` | 按 `customerRefId` 或 `txKey` 查询单笔 | `transaction.service.ts` |
| POST | `/v1/transactions/list` | 游标分页查询交易列表（Webhook 补偿轮询） | `transaction.service.ts` |
| POST | `/v1/transactions/fee-rate-set` | 预估手续费档位 | `transaction.service.ts` |
| POST | `/v1/transactions/cancel` | 取消待处理交易 | `transaction.service.ts` |

**创建交易关键参数**：

| 参数 | 含义 |
|------|------|
| `sourceAccountKey` | 源 Vault Account |
| `sourceAccountType` | 固定 `VAULT_ACCOUNT` |
| `destinationAccountType` | `ONE_TIME_ADDRESS`（外部出金）或 `VAULT_ACCOUNT`（内部归集） |
| `destinationAddress` / `destinationAccountKey` | 目标地址或目标账户 |
| `coinKey` | 如 `SOL_USDC` |
| `txAmount` | 金额字符串（禁止 float） |
| `customerRefId` | **幂等键，必须先写 DB 再调 API** |
| `failOnAml` | 默认 `true`，AML 命中则拒绝 |
| `failOnContract` | 默认 `true`，阻止转到合约地址 |

**内部归集**：用户 Vault → 平台热钱包，使用 `destinationAccountType: VAULT_ACCOUNT`，无需白名单。

### 2.4 白名单（Whitelist）

| 方法 | 路径 | 含义 |
|------|------|------|
| POST | `/v1/whitelist/create` | 创建白名单条目 |
| POST | `/v1/whitelist/one` | 查询单条 |
| POST | `/v1/whitelist/list` | 列表查询 |
| POST | `/v1/whitelist/edit` | 编辑 |
| POST | `/v1/whitelist/delete` | 删除 |

> 正式提币到固定地址须走白名单；`ONE_TIME_ADDRESS` 仅用于真正一次性付款。

### 2.5 合规 / 工具 / Gas

| 方法 | 路径 | 含义 |
|------|------|------|
| POST | `/v1/tools/aml-checker/creates` | 提交地址 AML 风险评估 |
| POST | `/v1/tools/aml-checker/retrieves` | 查询 AML 评估结果 |
| POST | `/v1/gas/balance` | 查询 Gas Station 各链余额 |

---

## 三、交易状态映射

| Safeheron 状态 | 内部状态 | 说明 |
|---------------|---------|------|
| SUBMITTED | `pending` | 已提交 |
| SIGNING | `processing` | MPC 签名中 |
| BROADCASTING / CONFIRMING | `broadcasting` | 广播/确认中 |
| COMPLETED | `success` | 终态成功 |
| CANCELLED / FAILED | `failed` | 终态失败 |
| REJECTED | `rejected` | 策略/人工拒绝 |

**规则**：状态只能向前推进，终态不可回滚（Webhook 幂等处理）。

---

## 四、本项目入站 Webhook / Co-Signer

> 域名：`https://api.mulletfinance.xyz`  
> 挂载：`app.route('/webhook/safeheron', …)`  
> ⚠️ 前缀是 **`/webhook`（单数）**，Privy 用 `/webhooks`（复数）。

| 路径 | 方向 | 配置位置 | 含义 |
|------|------|----------|------|
| `POST /webhook/safeheron/transaction` | Safeheron → 我方 | 控制台 Webhook | 交易状态变更回调，更新 `safeheron_transactions` + `chain_task_log` |
| `POST /webhook/safeheron/deposit` | Safeheron → 我方 | 控制台 INFLOW 事件 | 充值入账检测，触发用户 Vault → 热钱包归集 |
| `POST /webhook/safeheron/cosigner` | Co-Signer → 我方 | Co-Signer 程序配置 | V3 同步审批，HTTP 响应体返回 APPROVE/REJECT |

### 4.1 transaction / deposit 回调

- **加密**：`bizContent` + `key` AES-256-GCM；验签 `SHA256WithRSA`（Safeheron 平台公钥）
- **deposit 触发条件**：`transactionDirection === 'INFLOW'` 且 `transactionStatus === 'COMPLETED'`
- **风控**：低于 `MIN_DEPOSIT_AMOUNT` 或链最低额 → 忽略
- **响应**：始终 `200 {"code":"200","message":"SUCCESS"}`（验签失败也 200，防重试风暴）

### 4.2 Co-Signer 审批策略

| 钱包 | 单笔上限 | 每小时累计 | 大额延迟 |
|------|---------|-----------|---------|
| 热钱包 | ≤ $5,000 | ≤ $100,000 | > $2,000 延迟 5 min |
| 温钱包 | ≤ $50,000 | ≤ $200,000 | > $20,000 延迟 10 min |
| Gas 站 | ≤ $5 | ≤ $1,000 | 无 |

- **加密**：`bizContent = Base64(JSON({approvalId, type, detail}))`，验签 `RSA-PSS-SHA256`（Co-Signer 公钥）
- **响应**：审批决定通过 HTTP 响应体 RSA-PSS 签名返回（不能返回 4xx）

---

## 五、Worker Admin 调试端点

| 方法 | 路径 | 鉴权 | 含义 |
|------|------|------|------|
| GET | `/api/safeheron/test` | Admin | 调用 `listWallets()` 连通性测试 |
| GET | `/api/safeheron/ping` | Admin | 直连 `/v1/account/list` |
| GET | `/api/safeheron/wallets` | Admin | 列出 Vault 账户（pageSize=20） |
| GET | `/api/safeheron/transactions` | Admin | 列出最近交易（pageSize=10） |
| GET | `/api/safeheron/coins` | Admin | 列出 coinKey，`?q=` 过滤 |

---

## 六、环境变量

| 变量 | 含义 |
|------|------|
| `SAFEHERON_API_KEY` | 平台 API Key |
| `SAFEHERON_RSA_PRIVATE_KEY` | 我方 RSA 私钥（API 签名 + Webhook 解密） |
| `SAFEHERON_PLATFORM_PUBLIC_KEY` | Safeheron 平台公钥（加密 + 验签） |
| `SAFEHERON_COSIGNER_PUBLIC_KEY` | Co-Signer 程序公钥（验 Co-Signer 回调） |
| `SAFEHERON_CALLBACK_PRIVATE_KEY` | 回调响应签名私钥（缺省复用 RSA 私钥） |
| `SAFEHERON_API_BASE_URL` | API 基址 |
| `SAFEHERON_HOT_WALLET_ID` | 热钱包 accountKey |
| `SAFEHERON_WARM_WALLET_ID` | 温钱包 accountKey |

**Safeheron 推送 IP 白名单**：`18.162.105.64`、`18.167.22.59`、`18.167.21.182`

---

## 七、关键安全规则

1. `customerRefId` **必须先持久化到 D1** 再调用 Safeheron API
2. 出金前调用 AML 预检（`aml.service.ts`）
3. Webhook 处理器必须幂等（按 `txKey` / `customerRefId`）
4. 终态（COMPLETED/FAILED/CANCELLED/REJECTED）不可被后续中间态覆盖
5. 错误码 `9001` = 重复 `customerRefId`，应查询而非重建

---

## 八、与 Privy 的分工

| 场景 | 使用 |
|------|------|
| 多链 Vault 充值地址（ETH/TRON/SOL 等） | Safeheron 用户 Vault |
| Solana 用户 Server Wallet（MUSD/USDC 账本） | [[backend/privy-api-reference|Privy]] |
| 平台热/温/Gas 钱包链上操作 | Safeheron |
| Solana 用户出金 burn MUSD + 转 USDC | Privy 签名 |

> 全平台服务清单：[[system/external-services-overview]]
