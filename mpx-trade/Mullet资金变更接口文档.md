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
│  • 交易/订单     │◀──── MQ 回执 ───│                 │◀── 充值/提现回调 ─│                 │
│  • 资金管理      │                  │  • 接收MQ消息    │                   │  • Cobo API对接  │
│  • 跟单管理      │                  │  • 调用backend  │                   │  • Webhook处理   │
└─────────────────┘                  │  • 调用Solana   │                   │  • 地址管理      │
                                     │  • 返回MQ回执    │                   └─────────────────┘
                                     └─────────────────┘                            │
                                                                                    ▼
                                                                           ┌─────────────────┐
                                                                           │   Cobo 第三方    │
                                                                           │   钱包服务       │
                                                                           └─────────────────┘
```

#### 功能划分：

| changeType | 类型 | 路径 | 说明 |
|------------|------|------|------|
| 1 | 充值 | Cobo | backend 接收 Cobo Webhook 回调 mpx-trade |
| 2 | 提现 | Cobo | mpx-trade 调用 backend API，backend 调用 Cobo |
| 3 | 消费 | Cobo | mpx-trade 调用 backend API，backend 调用 Cobo 转账 |
| 4 | 退款 | Cobo | mpx-trade 调用 backend API，backend 调用 Cobo 转账 |

#### 核心流程：

**Cobo 路径（钱包创建、充值、提现、消费、退款）：**

1. 上游业务系统通过 MQ 发送创建钱包请求，**mpx-trade** 调用 **backend** 的创建钱包接口，返回 Solana 钱包地址与交易账户绑定

2. 发生资金变更时，上游业务系统将记录通过 MQ 发送给 mpx-trade：
   - **充值（changeType=1）**：backend 接收 Cobo Webhook 回调，通知 mpx-trade
   - **提现（changeType=2）**：mpx-trade 调用 backend API 执行提现
   - **消费（changeType=3）**：mpx-trade 调用 backend API 执行转账
   - **退款（changeType=4）**：mpx-trade 调用 backend API 执行转账

3. backend 接收 Cobo Webhook 回调（交易状态变更），通过 **充值回调接口** 通知 mpx-trade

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

- **Endpoint**: POST /api/cobo/wallet/create

- **Content-Type**: application/json

##### 请求参数 (Body)：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
accountId | Long | 是 | 交易账户ID | 171274779

请求示例：

```json
{
    "accountId": 171274779
}
```

##### 成功响应 (HTTP 200)：

字段名 | 类型 | 描述 | 示例值
--- | --- | --- | --- 
code | Integer | 业务状态码，200表示成功 | 200
msg | String | 提示信息 | 操作成功
data | Object | 返回信息 | -
data.walletAddress | String | Solana钱包地址 | 36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd
data.accountId | String | 交易账户ID | 171274779
success | Boolean | 请求是否成功 | true

响应示例：

```json
{
    "code": 200,
    "msg": "操作成功",
    "data": {
        "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
        "accountId": "171274779"
    },
    "success": true
}
```

#### 2. 充值回调接口（backend 回调 mpx-trade）

- **描述**：backend 接收 Cobo Webhook 充值通知后，回调此接口通知 mpx-trade 充值到账。

- **调用方**: backend

- **提供方**: mpx-trade

- **Endpoint**: POST /api/callback/recharge

- **Content-Type**: application/json

> 注意：backend 需实现重试机制，mpx-trade 接口需保证幂等性。

##### 请求参数 (Body)：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
rechargeId | Long | 是 | 充值唯一ID，用于幂等 | “12314123123”
txHash | String | 是 | 交易哈希（区块链） | “0xabcd…”
fromAddress | String | 是 | 付款方地址 | “0x1111…”
toAddress | String | 是 | 收款方地址（即本系统钱包地址） | “0x742d35Cc…”
amount | String | 是 | 充值金额 | “100.00”
currency | String | 是 | 币种 | “USDC”
blockHeight | Integer | 否 | 区块链区块高度 | 19283746
confirmations | Integer | 否 | 确认数 | 12
status | Integer | 是 | 状态：1-等待确认，2-成功，3-失败 | 2

请求示例：

```json
{
    "rechargeId": "NOTIFY001",
    "txHash": "0xabcd1234567890abcdef...",
    "fromAddress": "0x1111aaaa...",
    "toAddress": "0x742d35Cc6634C0532925a3b844Bc9e...",
    "amount": "100.00",
    "currency": "USDC",
    "blockHeight": 19283746,
    "confirmations": 12,
    "status": 2
}
```

##### 成功响应 (HTTP 200)：

字段名 | 类型 | 描述 | 示例值
--- | --- | --- | --- 
code | Integer | 业务状态码，200表示成功 | 200
msg | String | 提示信息 | 操作成功
data | Object | 返回信息 | -
success | Boolean | 请求是否成功 | true

响应示例：

```json
{
    "code": 200,
    "msg": "success",
    "data": null,
    "success": true
}
```

#### 3. MQ消息规范：资金变更记录（上游业务系统 -> mpx-trade）

- **描述**：当账户余额发生变动时，上游业务系统（生产者）向消息队列发送此消息，触发 mpx-trade（消费者）调用 backend API（Cobo）进行后续处理。

- **生产者**: 上游业务系统

- **消费者**: mpx-trade

- **Exchange**: funds.change.exchange

- **Routing Key**: funds.change.record

##### 消息格式 (JSON)：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
syncId | Long | 是 | 资金变更同步的ID | 123
walletAddress | String | 是 | 发生变动的钱包地址 | “0x742d35Cc…”
changeType | Integer | 是 | 变更类型：1-充值(Cobo)，2-提现(Cobo)，3-消费(Cobo)，4-退款(Cobo) | 1
amount | String | 是 | 变动金额（正数表示增加，负数表示减少） | “100.50”
currency | String | 是 | 币种 | “USDT”
businessId | String | 否 | 关联业务单号（如订单号） | “ORD123456”
timestamp | Long | 是 | 事件发生时间戳（毫秒） | 1698393600000
remark | String | 否 | 备注 | “用户充值”

消息示例：

```json
{
  "syncId": 123,
  "accountId": "U1001",
  "walletAddress": "0x742d35Cc6634C0532925a3b844Bc9e...",
  "changeType": 1,
  "amount": "100.50",
  "currency": "USDT",
  "businessId": "DEPOSIT_001",
  "timestamp": 1698393600000,
  "remark": "用户通过支付宝充值"
}
```

#### 4. MQ消息规范：处理状态回执（mpx-trade -> 上游业务系统）

- **描述**：mpx-trade 调用 backend API 处理完资金变更记录后（或收到 backend 回调后），将处理状态通过 MQ 发回给上游业务系统，上游据此更新本地资金记录的状态。

- **生产者**: mpx-trade

- **消费者**: 上游业务系统

- **Exchange**: funds.status.exchange

- **Routing Key**: funds.status.receipt

##### 消息格式 (JSON)：

字段名 | 类型 | 必填 | 描述 | 示例值
--- | --- | --- | --- | ---
syncId | Long | 是 | 资金变更同步的ID | 123
txHash | String | 是 | 交易哈希（区块链） | “0xabcd…”
status | String | 是 | 处理状态：2-处理成功，3-处理失败 | 2
blockHeight | Integer | 否 | 区块链区块高度 | 19283746
confirmations | Integer | 否 | 确认数 | 12
remark | String | 否 | 失败原因或备注 | “已入账”

消息示例（成功）：

```json
{
  "syncId": 123
  "processStatus": 2,
  "processTime": 1698393601000,
  "processor": "accounting-service",
  "remark": "已入账"
}
```
