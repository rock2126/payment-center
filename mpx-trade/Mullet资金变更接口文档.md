### 文档修订记录
版本 | 日期 | 作者 | 描述
--- | --- | --- | ---
1.0 | 2025-12-15 | wynn | 初始版本
1.1 | 2025-12-16 | jong-un | 架构调整：从 Solana 智能合约改为 Cobo 第三方钱包托管

### 一、概述
本文档描述了钱包创建、资金变更记录异步处理及充值回调的完整接口规范。系统采用异步消息机制，确保资金变更状态的最终一致性。

#### 系统架构：

```
                                     ┌─────────────────┐
                                     │  Solana 智能合约 │
                                     │ (mars-trade-dapp)│
                                     └────────▲────────┘
                                              │ 成交/保证金/跟单上链
                                              │
┌─────────────────┐     MQ 消息      ┌────────┴────────┐     HTTP API      ┌─────────────────┐
│   上游业务系统    │ ──────────────▶ │   mpx-trade     │ ────────────────▶ │    backend      │
│                 │                  │  (Java 微服务)   │                   │  (Cobo 钱包服务) │
│  • 交易/订单     │◀──── MQ 回执 ───│                 │◀── 轮询查询状态 ──│                 │
│  • 资金管理      │                  │  • 接收MQ消息    │                   │  • Cobo API对接  │
│  • 跟单管理      │                  │  • 调用backend  │                   │  • Webhook处理   │
└─────────────────┘                  │  • 调用Solana   │                   │  • 地址管理      │
                                     │  • 轮询状态     │                   └─────────────────┘
                                     │  • 返回MQ回执    │                            │
                                     └─────────────────┘                            ▼
                                                                           ┌─────────────────┐
                                                                           │   Cobo 第三方    │
                                                                           │   钱包服务       │
                                                                           └─────────────────┘
```

#### 功能划分：

| changeType | 类型 | 路径 | 说明 |
|------------|------|------|------|
| 0 | 创建钱包 | Cobo | mpx-trade 调用 backend API，创建 MPC 钱包和充值地址 |
| 1 | 充值 | Cobo | mpx-trade 轮询 backend API 获取新充值（轮询模式） |
| 2 | 提现 | Cobo | mpx-trade 调用 backend API，backend 调用 Cobo |
| 3 | 消费 | Cobo | mpx-trade 调用 backend API，backend 调用 Cobo 转账 |
| 4 | 退款 | Cobo | mpx-trade 调用 backend API，backend 调用 Cobo 转账 |

#### 核心流程：

**Cobo 路径（钱包创建、充值、提现、消费、退款）：**

1. 上游业务系统通过 MQ 发送创建钱包请求，**mpx-trade** 调用 **backend** 的创建钱包接口，返回 Solana 钱包地址与交易账户绑定

2. 发生资金变更时，上游业务系统将记录通过 MQ 发送给 mpx-trade：
   - **充值（changeType=1）**：MQ 消息被跳过，由 mpx-trade 定时轮询 backend API 获取新充值
   - **提现（changeType=2）**：mpx-trade 调用 backend API 执行提现
   - **消费（changeType=3）**：mpx-trade 调用 backend API 执行转账
   - **退款（changeType=4）**：mpx-trade 调用 backend API 执行转账

3. mpx-trade 通过定时任务轮询 backend API：
   - **充值轮询**（每 30 秒）：`GET /api/v1/deposits/pending` 获取新充值
   - **交易状态轮询**（每 60 秒）：`GET /api/v1/transactions/{id}` 查询交易状态
   - **失败重试**（每 5 分钟）：重试状态为 RETRY 的交易

4. mpx-trade 处理完成后，将处理状态通过 MQ 返回给上游业务系统

**Solana 合约路径（仅跟单）：**

1. 跟单相关操作，上游业务系统将记录通过 MQ 发送给 mpx-trade

2. mpx-trade 直接调用 Solana 智能合约执行上链操作

3. mpx-trade 轮询确认交易状态后，将处理状态通过 MQ 返回给上游业务系统


### 二、接口详情

#### 1. 创建钱包接口（mpx-trade 调用 backend）

- **描述**：为指定的交易账户ID生成一个唯一的 Solana 钱包地址。mpx-trade 收到上游 MQ 消息后，调用此接口。

- **调用方**: mpx-trade

- **提供方**: backend

- **Endpoint**: POST /api/v1/wallet/create

- **Content-Type**: application/json

##### 请求参数 (Body)：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
userId | String | 是 | 用户ID（Java端传 tradeAccountId） | "171274779"
walletName | String | 否 | 钱包名称 | "wallet_171274779"
chainId | String | 否 | 链ID，默认 SOL | "SOL"

请求示例：

```json
{
    "userId": "171274779",
    "walletName": "wallet_171274779"
}
```

##### 成功响应 (HTTP 200/201)：

字段名 | 类型 | 描述 | 示例值
--- | --- | --- | --- 
code | Integer | 业务状态码，200表示成功 | 200
msg | String | 提示信息 | 操作成功
data | Object | 返回信息 | -
data.walletAddress | String | Solana钱包地址（充值地址） | 36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd
data.tradeAccountId | String | 交易账户ID | "171274779"
data.walletId | String | Cobo 钱包ID | "4a1f9834-27e0-4613-9e5f-e7a444ab5a0f"
data.walletName | String | 钱包名称 | "wallet_171274779"
data.walletType | String | 钱包类型 | "Custodial"
data.isNew | Boolean | 是否新创建 | true
success | Boolean | 请求是否成功 | true

响应示例：

```json
{
    "code": 200,
    "msg": "操作成功",
    "data": {
        "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
        "tradeAccountId": "171274779",
        "walletId": "4a1f9834-27e0-4613-9e5f-e7a444ab5a0f",
        "walletName": "wallet_171274779",
        "walletType": "Custodial",
        "isNew": true
    },
    "success": true
}
```

#### 2. 充值轮询接口（mpx-trade 调用 backend）

- **描述**：mpx-trade 定时轮询此接口获取新的充值记录。采用轮询模式而非回调模式。

- **调用方**: mpx-trade（定时任务，每 30 秒）

- **提供方**: backend

- **Endpoint**: GET /api/v1/deposits/pending

##### 请求参数 (Query)：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
addresses | String | 是 | 钱包地址列表（逗号分隔） | "addr1,addr2,addr3"
since | Long | 否 | 起始时间戳（毫秒），只返回此时间之后的充值 | 1702800000000

请求示例：

```
GET /api/v1/deposits/pending?addresses=addr1,addr2&since=1702800000000
```

##### 成功响应 (HTTP 200)：

字段名 | 类型 | 描述 | 示例值
--- | --- | --- | --- 
success | Boolean | 请求是否成功 | true
deposits | Array | 充值记录列表 | -
deposits[].coboTransactionId | String | Cobo 交易ID | "COBO-TX-001"
deposits[].address | String | 收款钱包地址 | "addr1"
deposits[].fromAddress | String | 付款方地址 | "external-addr"
deposits[].amount | String | 充值金额 | "100.00"
deposits[].token | String | 币种 | "USDC"
deposits[].txHash | String | 区块链交易哈希 | "0xabcd..."
deposits[].confirmations | Integer | 确认数 | 12
deposits[].createdAt | Long | 创建时间戳 | 1702800000000

响应示例：

```json
{
    "success": true,
    "deposits": [
        {
            "coboTransactionId": "COBO-TX-001",
            "address": "addr1",
            "fromAddress": "external-addr",
            "amount": "100.00",
            "token": "USDC",
            "txHash": "0xabcd1234567890abcdef...",
            "confirmations": 12,
            "createdAt": 1702800000000
        }
    ]
}
```

#### 3. 交易状态查询接口（mpx-trade 调用 backend）

- **描述**：查询单笔交易的状态，用于轮询提现/转账的执行结果。

- **调用方**: mpx-trade（定时任务，每 60 秒）

- **提供方**: backend

- **Endpoint**: GET /api/v1/transactions/{requestId}

##### 路径参数：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
requestId | String | 是 | 交易请求ID | "REQ-001"

##### 成功响应 (HTTP 200)：

字段名 | 类型 | 描述 | 示例值
--- | --- | --- | --- 
success | Boolean | 请求是否成功 | true
status | String | 交易状态：PENDING/SUBMITTED/CONFIRMING/SUCCESS/FAILED | "SUCCESS"
txHash | String | 区块链交易哈希 | "0xabcd..."
confirmations | Integer | 确认数 | 12
failReason | String | 失败原因（仅 FAILED 时返回） | "Insufficient balance"

响应示例：

```json
{
    "success": true,
    "status": "SUCCESS",
    "txHash": "0xabcd1234567890abcdef...",
    "confirmations": 12
}
```

#### 4. MQ消息规范：资金变更记录（上游业务系统 -> mpx-trade）

- **描述**：当账户余额发生变动时，上游业务系统（生产者）向消息队列发送此消息，触发 mpx-trade（消费者）调用 backend API（Cobo）进行后续处理。

- **生产者**: 上游业务系统

- **消费者**: mpx-trade

- **Exchange**: `fundsChangeExchange`

- **Queue**: `queue.funds.change.record`

- **Routing Key**: `funds.change.record`

##### 消息格式 (JSON)：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
syncId | Long | 是 | 资金变更同步的ID | 123
walletAddress | String | 是 | 发生变动的钱包地址 | “0x742d35Cc…”
changeType | Integer | 是 | 变更类型：0-创建钱包，1-充值(Cobo)，2-提现(Cobo)，3-消费(Cobo)，4-退款(Cobo) | 1
tradeAccountId | Long | 是* | 交易账户ID（创建钱包时必填） | 171274779
amount | String | 是 | 变动金额（正数表示增加，负数表示减少） | “100.50”
currency | String | 是 | 币种 | “USDT”
businessId | String | 否 | 关联业务单号（如订单号） | “ORD123456”
timestamp | Long | 是 | 事件发生时间戳（毫秒） | 1698393600000
remark | String | 否 | 备注 | “用户充值”

消息示例（创建钱包）：

```json
{
  "syncId": 123,
  "tradeAccountId": 171274779,
  "changeType": 0,
  "amount": "0",
  "currency": "USDC",
  "timestamp": 1698393600000,
  "remark": "创建钱包"
}
```

消息示例（充值/提现/消费/退款）：

```json
{
  "syncId": 123,
  "tradeAccountId": 171274779,
  "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "changeType": 2,
  "amount": "100.50",
  "currency": "USDC",
  "businessId": "WITHDRAW_001",
  "timestamp": 1698393600000,
  "toAddress": "TargetWallet123456789",
  "remark": "用户提现"
}
```

#### 5. MQ消息规范：处理状态回执（mpx-trade -> 上游业务系统）

- **描述**：mpx-trade 调用 backend API 处理完资金变更记录后（通过轮询确认交易状态），将处理状态通过 MQ 发回给上游业务系统，上游据此更新本地资金记录的状态。

- **生产者**: mpx-trade

- **消费者**: 上游业务系统

- **Exchange**: `fundsStatusExchange`

- **Queue**: `queue.funds.status.receipt`

- **Routing Key**: `funds.status.receipt`

##### 消息格式 (JSON)：

**钱包创建成功通知（type=WALLET_CREATED）：**

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
type | String | 是 | 消息类型 | "WALLET_CREATED"
tradeAccountId | Long | 是 | 交易账户ID | 171274779
address | String | 是 | 钱包地址（充值地址） | "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd"
timestamp | Long | 是 | 时间戳 | 1702800000000

**充值成功通知（type=DEPOSIT_SUCCESS）：**

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
type | String | 是 | 消息类型 | "DEPOSIT_SUCCESS"
tradeAccountId | Long | 是 | 交易账户ID | 100
address | String | 是 | 收款钱包地址 | "addr1"
amount | BigDecimal | 是 | 金额 | 100.00
token | String | 是 | 币种 | "USDC"
txHash | String | 是 | 区块链交易哈希 | "0xabcd..."
coboTransactionId | String | 是 | Cobo 交易ID | "COBO-TX-001"
timestamp | Long | 是 | 时间戳 | 1702800000000

**交易成功通知（type=TRANSACTION_SUCCESS）：**

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
type | String | 是 | 消息类型 | "TRANSACTION_SUCCESS"
transactionType | String | 是 | 交易类型 | "WITHDRAW"
changeType | Integer | 是 | 变更类型：2-提现，3-消费，4-退款 | 2
tradeAccountId | Long | 是 | 交易账户ID | 100
requestId | String | 是 | 请求ID | "REQ-001"
amount | BigDecimal | 是 | 金额 | 100.00
txHash | String | 是 | 区块链交易哈希 | "0xabcd..."
fee | BigDecimal | 否 | 手续费 | 0.01
timestamp | Long | 是 | 时间戳 | 1702800000000

**交易失败通知（type=TRANSACTION_FAILED）：**

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
type | String | 是 | 消息类型 | "TRANSACTION_FAILED"
transactionType | String | 是 | 交易类型 | "WITHDRAW"
changeType | Integer | 是 | 变更类型：2-提现，3-消费，4-退款 | 2
tradeAccountId | Long | 是 | 交易账户ID | 100
requestId | String | 是 | 请求ID | "REQ-001"
amount | BigDecimal | 是 | 金额 | 100.00
failReason | String | 是 | 失败原因 | "Insufficient balance"
timestamp | Long | 是 | 时间戳 | 1702800000000

消息示例（钱包创建成功）：

```json
{
  "type": "WALLET_CREATED",
  "tradeAccountId": 171274779,
  "address": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "timestamp": 1702800000000
}
```

消息示例（充值成功）：

```json
{
  "type": "DEPOSIT_SUCCESS",
  "tradeAccountId": 100,
  "address": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "amount": 100.00,
  "token": "USDC",
  "txHash": "0xabcd1234567890abcdef...",
  "coboTransactionId": "COBO-TX-001",
  "timestamp": 1702800000000
}
```

消息示例（交易成功）：

```json
{
  "type": "TRANSACTION_SUCCESS",
  "transactionType": "WITHDRAW",
  "changeType": 2,
  "tradeAccountId": 100,
  "requestId": "REQ-001",
  "amount": 50.00,
  "txHash": "0xabcd1234567890abcdef...",
  "fee": 0.01,
  "timestamp": 1702800000000
}
```

消息示例（交易失败）：

```json
{
  "type": "TRANSACTION_FAILED",
  "transactionType": "WITHDRAW",
  "changeType": 2,
  "tradeAccountId": 100,
  "requestId": "REQ-001",
  "amount": 50.00,
  "failReason": "Insufficient balance",
  "timestamp": 1702800000000
}
```
