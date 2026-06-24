# Privy 接口与含义参考

> 本文档汇总 **Privy Server Wallet** 相关 Worker HTTP 接口、Webhook 事件、以及 **mpx-trade（Java）** 对接协议。  
> 路由实现：`backend/src/routes/privy-routes.ts`（挂载 `/api/v1`）、`solana-wallet.ts`、`privy-webhooks.ts`  
> Java 客户端：`mpx-trade/.../CfWorkersApiServiceImpl.java`  
> 相关：[[wallet/wallet-creation-flow]] · [[wallet/deposit-flow]] · [[wallet/withdrawal-flow]] · [[trade/trade-core-integration]]

---

## 一、架构角色

| 组件 | 职责 |
|------|------|
| Privy Server Wallet | Solana 用户托管钱包，由 `SESSION_SIGNER_ID` 授权密钥控制 |
| `@privy-io/node` | 创建钱包、发起链上交易签名 |
| `/api/v1/*` | **mpx-trade 主对接面**（原 Cobo 路径命名保留） |
| `/api/solana-wallet/*` | 前端/运营直接调用的 Solana 钱包操作 |
| `/webhooks/privy` | Privy 平台事件推送（交易确认、用户生命周期） |
| LB/LD 金库 | 协议级 Privy 钱包（`LB_LD_WALLET_ADDRESS`），大额 USDC 出金源 |

**鉴权（/api/v1）**：`X-API-Key` / `X-Admin-Key` / `Authorization: Bearer` = `ADMIN_API_KEY`  
**高危 Admin**：`drain-*` 端点额外要求 `VAULT_ADMIN_KEY`

---

## 二、changeType 与接口映射（mpx-trade ↔ backend）

| changeType | 业务含义 | backend 接口 | 说明 |
|------------|---------|-------------|------|
| 0 | 创建钱包 | `POST /api/v1/wallet/create` | 创建 Privy Solana Server Wallet，绑定 tradeAccountId |
| 1 | 充值 | `GET /api/v1/deposits/pending` | Java 每 30s 轮询，非 MQ 推送 |
| 2 | 提现 | `POST /api/v1/withdraw` | 用户钱包 burn MUSD + 转 USDC 到外部地址 |
| 3 | 消费 | `POST /api/v1/transfer` | 用户 → 协议金库（LB/LD） |
| 4 | 退款 | `POST /api/v1/transfer` | 协议金库 → 用户 |
| 6 | 返佣/赠金 | `POST /api/v1/transfer`（`changeType=6`） | Safeheron 温钱包发 MUSD，`bizType=commission\|gift` |

**状态轮询**：Java `PrivyStatusPollCron` 每 60s 调 `GET /api/v1/transactions/{requestId}`

---

## 三、/api/v1/* 接口清单（Java 主对接）

> 基础 URL 示例：`https://api.mulletfinance.xyz` 或 `https://chain.mullet.top`  
> 全部需 `ADMIN_API_KEY` 鉴权

### 3.1 充提核心

| 方法 | 路径 | 调用方 | 含义 |
|------|------|--------|------|
| POST | `/api/v1/wallet/create` | mpx-trade | 为 tradeAccountId 创建/返回 Privy Solana 钱包 |
| GET | `/api/v1/deposits/pending` | mpx-trade 轮询 | 查询待处理充值 |
| GET | `/api/v1/addresses/all` | mpx-trade 轮询 | 获取全部活跃充值地址 |
| POST | `/api/v1/withdraw` | mpx-trade | 发起提现（含 SWAP/跨链分支） |
| POST | `/api/v1/transfer` | mpx-trade | 消费/退款/返佣赠金 |
| GET | `/api/v1/balance` | mpx-trade | 查询用户账本余额 |
| GET | `/api/v1/deposit/history` | 管理/对账 | 充值历史 |
| GET | `/api/v1/withdraw/history` | 管理/对账 | 出金历史 |

#### POST `/api/v1/wallet/create`

**Body**：
```json
{
  "tradeAccountId": "12345",
  "userId": "12345",
  "walletName": "optional",
  "chain": "SOL"
}
```

**行为**：
- 幂等：已存在则返回原地址（`isNew: false`）
- 新建 Privy Server Wallet（`chain_type: solana`，owner = `SESSION_SIGNER_ID`）
- KV 映射：`solana:wallet:trade-account:{id}` → walletId
- 写入 D1 `userDepositAddresses` 供 Java 轮询
- 标记热钱包 KV `deposit:hot:solana:{address}`（30min TTL）

#### GET `/api/v1/deposits/pending`

**Query**：`addresses=addr1,addr2&since=1702800000000&limit=100`

**响应字段**：`deposits[]`（含人类可读 amount）、`hasMore`、`nextCursor`

**含义**：返回指定地址在 `since` 之后的未处理充值；SOL 无 txHash 时会 RPC 补查

#### POST `/api/v1/withdraw`

**Body 关键字段**：

| 字段 | 含义 |
|------|------|
| `tradeAccountId` | 交易账户 ID |
| `fromAddress` | 源钱包地址 |
| `toAddress` | 外部目标地址 |
| `amount` | 小数字符串，如 `"10.5"` |
| `token` | 默认 `USDC` |
| `requestId` | 幂等业务 ID |
| `isSwap` | `1` 时走 Jupiter（SOL 同链）或 DeBridge（跨链） |
| `swapChain` / `swapChainToken` | SWAP 目标链/Token |

**出金路径**：
1. **LB/LD 金库**：先回收用户 MUSD → 再从金库转 USDC
2. **用户 Privy 钱包**：冻结账本 → 原子 burn MUSD + 转 USDC → 扣减冻结
3. **SWAP 出金**：Jupiter / DeBridge + Privy 签名

#### POST `/api/v1/transfer`

**Body 关键字段**：

| 字段 | 含义 |
|------|------|
| `changeType` | `3`=消费、`4`=退款、`6`=平台发 MUSD |
| `tradeAccountId` | 用户账户 |
| `fromAddress` / `toAddress` | 可为空，backend 从 KV 补全 |
| `amount` | 金额 |
| `requestId` | 幂等 ID |
| `memo` | 链上 Memo / 业务备注 |
| `bizType` | changeType=6 时：`commission`（返佣）或 `gift`（赠金） |

**changeType=3/4**：Privy SPL 转账；Memo 可与转账合并为一笔 Solana 交易  
**changeType=6**：走 Safeheron 平台温钱包发 MUSD（非 Privy 签名）

#### GET `/api/v1/balance`

**Query**：`userId=&tokenId=`（如 `SOL_USDC`）

**响应**：`balance`（总额）、`frozenBalance`、`available`

#### GET `/api/v1/transactions/{transactionId}`

**含义**：按 `requestId` / Privy txHash 查交易状态（Java 轮询用）

**状态值**：`pending` / `submitted` / `confirmed` / `failed`

---

### 3.2 钱包管理（Safeheron Vault 遗留 + 查询）

| 方法 | 路径 | 含义 |
|------|------|------|
| POST | `/api/v1/wallets/create` | 创建 Safeheron MPC 组织钱包（历史 Cobo 命名） |
| GET | `/api/v1/wallets/list` | 列出 Vault 钱包 |
| GET | `/api/v1/wallets/:walletId` | 钱包详情 |
| GET | `/api/v1/wallet` | 按 userId 查用户钱包 |
| POST | `/api/v1/addresses/create` | 创建充值地址 |
| GET | `/api/v1/transactions` | 交易列表（多条件过滤） |
| GET | `/api/v1/cobo/chains` | 支持链列表 |
| GET | `/api/v1/cobo/enabled-chains` | 已启用链 |

> 路径含 `cobo` 为历史命名，部分底层已切 Safeheron/Privy。

---

### 3.3 Admin 高危操作

| 方法 | 路径 | 鉴权 | 含义 |
|------|------|------|------|
| POST | `/api/v1/admin/drain-wallet-by-id` | `VAULT_ADMIN_KEY` | 抽指定用户 Privy 钱包 USDC 到目标地址 |
| POST | `/api/v1/admin/drain-lbld-usdc` | `VAULT_ADMIN_KEY` | 抽 LB/LD 金库 USDC |

---

### 3.4 Webhook / 回调（入站，Legacy Cobo 格式）

| 方法 | 路径 | 含义 |
|------|------|------|
| POST | `/api/v1/webhooks/cobo` | Cobo 格式 Webhook（历史兼容） |
| POST | `/api/v1/callbacks/cobo` | Cobo Deposit/Withdrawal 直接回调 |

---

## 四、/api/solana-wallet/* 接口（前端 / 运营）

| 方法 | 路径 | 含义 |
|------|------|------|
| POST | `/api/solana-wallet/create` | 创建 Server Wallet（Mode 2 托管） |
| GET | `/api/solana-wallet/` | 查询钱包信息 |
| GET | `/api/solana-wallet/check` | 检查钱包是否存在 |
| POST | `/api/solana-wallet/add-session-signer` | 添加 Session Signer 授权 |
| POST | `/api/solana-wallet/send-transaction` | 发送已构建交易 |
| POST | `/api/solana-wallet/deposit` | 入金辅助（Gas 赞助等） |
| POST | `/api/solana-wallet/withdraw` | 出金 |
| GET | `/api/solana-wallet/balance` | SOL + SPL Token 余额 |
| POST | `/api/solana-wallet/transfer` | USDC/SPL 转账 |
| POST | `/api/solana-wallet/memo` | 发送带 Memo 的交易（成交上链） |
| GET | `/api/solana-wallet/internal/get` | 内部查询（trade-solana 用） |

**Memo 接口**：被 `TradeSolanaSyncCron` / `SyncSolanaServiceImpl` 调用，用于成交/保证金/跟单上链。

---

## 五、Privy Webhook 事件（/webhooks/privy）

> 路径：`POST /webhooks/privy`（注意 **`/webhooks` 复数**）  
> 验签：`PRIVY_WEBHOOK_SIGNING_KEY`（Svix 格式）

### 5.1 用户生命周期

| 事件 type | 含义 |
|-----------|------|
| `privy.test` | 连通性测试 |
| `user.created` | 新用户注册 |
| `user.authenticated` | 用户登录 |
| `user.linked_account` | 绑定社交/邮箱账户 |
| `user.unlinked_account` | 解绑账户 |
| `user.updated_account` | 账户信息更新 |
| `user.transferred_account` | 账户迁移 |
| `user.deleted` | 用户删除 |
| `user.session_revoked` | 会话撤销 |

### 5.2 钱包事件

| 事件 type | 含义 |
|-----------|------|
| `user.wallet_created` | 用户嵌入式钱包创建 |
| `wallet.recovery_setup` | 恢复设置 |
| `wallet.recovered` | 钱包恢复 |
| `wallet.delegated` | 委托签名权 |
| `wallet.revoked_delegation` | 撤销委托 |
| `private_key.exported` / `wallet.private_key_export` | 私钥导出（安全告警） |

### 5.3 交易事件

| 事件 type | 含义 |
|-----------|------|
| `transaction.broadcasted` | 已广播 |
| `transaction.confirmed` | 已确认（更新 KV/D1 状态） |
| `transaction.execution_reverted` | 链上 revert |
| `transaction.failed` | 失败 |
| `transaction.provider_error` | RPC/Provider 错误 |
| `transaction.replaced` | 被替换（加速） |
| `transaction.still_pending` | 长时间 pending |

### 5.4 安全事件

| 事件 type | 含义 |
|-----------|------|
| `mfa.enabled` / `mfa.disabled` | MFA 开关 |

**测试端点**：`GET /webhooks/privy/test`

---

## 六、Java mpx-trade 对接层

### 6.1 CfWorkersApiService 方法 → HTTP

| Java 方法 | HTTP |
|-----------|------|
| `createWallet()` | `POST /api/v1/wallet/create` |
| `getBalance(address)` | `GET /api/v1/balance?address=` |
| `withdraw()` | `POST /api/v1/withdraw` |
| `transfer()` | `POST /api/v1/transfer` |
| `getTransactionStatus(requestId)` | `GET /api/v1/transactions/{requestId}` |
| `getPendingDeposits()` | `GET /api/v1/deposits/pending` |
| `getAllAddresses()` | `GET /api/v1/addresses/all` |
| `getDepositHistory()` | `GET /api/v1/deposit/history` |
| `sendMemoTransaction()` | `POST /api/solana-wallet/memo` |

### 6.2 Java 定时任务

| 类 | 周期 | 行为 |
|----|------|------|
| `PrivyDepositPollingTask` | 30s | 轮询 pending deposits + 确认充值 |
| `PrivyStatusPollCron` | 60s | 轮询提现/转账交易状态 |
| `FundsChangeQueueHandler` | MQ 消费 | 处理 changeType 0/2/3/4 消息 |
| `TradeSolanaSyncCron` | Cron | 消费 `trade_solana_sync` 上链队列 |

### 6.3 Feign 对内接口（trade-solana 模块）

| 路径 | 含义 |
|------|------|
| `POST /feign/client/sync-solana/createWallet` | 创建钱包 |
| `POST /feign/client/sync-solana/withdraw` | 提现 |
| `POST /feign/client/sync-solana/transfer` | 消费/退款 |
| `POST /feign/client/sync-solana/initTradeAddress` | 初始化资金账户 |
| `POST /feign/client/sync-solana/confirmedTransaction` | 确认链上交易 |

---

## 七、Privy SDK 关键概念

| 概念 | 含义 |
|------|------|
| `PRIVY_APP_ID` / `PRIVY_APP_SECRET` | Privy 应用凭证 |
| `SESSION_SIGNER_ID` | Authorization Key ID，Server Wallet 的 owner |
| `SESSION_SIGNER_PRIVATE_KEY` | 授权私钥，用于 `signAndSendTransaction` |
| `LB_LD_WALLET_ADDRESS` | 协议金库地址 |
| `LB_LD_AUTH_ID` / `LB_LD_PRIVATE_KEY` | 金库 Privy walletId + 授权密钥 |

**KV 映射约定**：

```
solana:wallet:trade-account:{tradeAccountId} → walletId
solana:wallet:address:{walletId} → address
solana:wallet:by-address:{address} → tradeAccountId
deposit:hot:solana:{address} → 热钱包标记（充值监控加速）
```

---

## 八、环境变量

| 变量 | 含义 |
|------|------|
| `PRIVY_APP_ID` | Privy 应用 ID |
| `PRIVY_APP_SECRET` | Privy 应用 Secret |
| `PRIVY_WEBHOOK_SIGNING_KEY` | Webhook 验签密钥 |
| `SESSION_SIGNER_ID` | Server Wallet 授权 Key ID |
| `SESSION_SIGNER_PRIVATE_KEY` | 授权私钥 PEM |
| `LB_LD_WALLET_ADDRESS` | LB/LD 协议金库地址 |
| `LB_LD_AUTH_ID` | 金库 Privy walletId |
| `LB_LD_PRIVATE_KEY` | 金库授权私钥 |
| `ADMIN_API_KEY` | /api/v1 通用鉴权 |
| `VAULT_ADMIN_KEY` | 抽资金 Admin 专用 |

---

## 九、与 Safeheron 的分工

| 场景 | 使用 |
|------|------|
| ETH/TRON/BSC 等多链 Vault 充值 | [[backend/safeheron-api-reference|Safeheron]] |
| Solana 用户 MUSD/USDC 账本钱包 | Privy Server Wallet |
| 用户 Solana 出金（burn + transfer） | Privy 签名 |
| 平台 MUSD 返佣/赠金发放 | Safeheron 温钱包 |
| 充值地址归集到热钱包 | Safeheron sweep |

---

## 相关链接

- [[system/external-services-overview]] — 全平台第三方与内部服务全景
- [[backend/safeheron-api-reference]] · [[backend/chain-rpc-reference]]
- [[wallet/deposit-withdrawal-sequence]]
