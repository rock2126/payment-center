# mpx-trade 架构改造需求文档

## 一、背景

原架构基于 Solana 智能合约（mars-trade-dapp）实现资金托管，现改为使用 **Cobo 第三方钱包托管**。

Cobo 钱包相关的 API 和功能已在 **backend** 项目中实现，mpx-trade 需要改造为调用 backend API。

---

## 二、新架构

```
                                     ┌─────────────────┐
                                     │  Solana 智能合约 │
                                     │ (mars-trade-dapp)│
                                     └────────▲────────┘
                                              │ 成交记录/保证金调整/跟单上链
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
                                                                                    ▼
                                                                           ┌─────────────────┐
                                                                           │   Cobo 第三方    │
                                                                           │   钱包服务       │
                                                                           └─────────────────┘
```

### 核心调用链路

**Cobo 钱包路径**（钱包创建、充值、提现、消费、退款）：

1. **上游业务系统** → (MQ) → **mpx-trade** → (HTTP) → **backend** → (API) → **Cobo**
2. **mpx-trade** 定时轮询 **backend** 查询交易状态 → (MQ) → **上游业务系统**

**Solana 合约路径**（成交记录、保证金、跟单）：

1. **上游业务系统** → (MQ) → **mpx-trade** → (RPC) → **Solana 智能合约**
2. **mpx-trade** 轮询确认交易状态 → (MQ) → **上游业务系统**

### 功能划分

**重要说明**：资金变更（changeType）和链上记录（SyncSolanaType）是**两个独立的操作**：

- **资金变更**：通过 Cobo 处理实际的资金转账
- **链上记录**：通过 Solana 合约记录交易数据到链上（不涉及资金转账）

#### 资金变更（走 Cobo）

| 功能 | 路径 | changeType | 说明 |
|------|------|------------|------|
| 钱包创建 | Cobo | - | 创建托管钱包地址 |
| 充值 | Cobo | 1 | 用户充值到托管地址 |
| 提现 | Cobo | 2 | 从托管地址提现到用户 |
| 消费 | Cobo | 3 | 成交时扣款（资金转账） |
| 退款 | Cobo | 4 | 保证金退回（资金转账） |

#### 链上记录（走 Solana 合约）

| 功能 | 路径 | SyncSolanaType | 说明 |
|------|------|----------------|------|
| 成交记录上链 | Solana 合约 | TRADE_RECORD | 记录交易详情到链上（订单、盈亏等） |
| 保证金调整上链 | Solana 合约 | ADD_SUB_MARGIN | 记录保证金变更到链上 |
| 跟单池创建 | Solana 合约 | FOLLOW_POOL_INIT | 创建跟单池 PDA |
| 跟单分红 | Solana 合约 | FOLLOW_POOL_DIVVY | 跟单池分红记录 |
| 购买跟单份额 | Solana 合约 | FOLLOW_PURCHASE_SHARES | 购买跟单份额 |
| 赎回跟单份额 | Solana 合约 | FOLLOW_REDEEM_SHARES | 赎回跟单份额 |

---

## 三、架构对比

| 功能 | 原架构 (Solana 智能合约) | 新架构 | 说明 |
|------|------------------------|--------|------|
| **钱包创建** | mpx-trade 调用合约 `init_account` 创建 PDA | mpx-trade 调用 backend API → Cobo 创建地址 | **改为 Cobo** |
| **充值监听** | mpx-trade WebSocket 订阅 PDA 日志 | backend 接收 Cobo Webhook，mpx-trade 轮询backend | **改为 Cobo** |
| **充值确认** | mpx-trade 轮询 `getTransaction` | backend 收到 Cobo `transaction.succeeded` 回调 | **改为 Cobo** |
| **提现** | mpx-trade 调用合约 `withdraw` | mpx-trade 调用 backend API → Cobo 提现 | **改为 Cobo** |
| **消费（资金扣款）** | - | mpx-trade 调用 backend API → Cobo 转账 | **新增 Cobo** |
| **退款（资金退回）** | - | mpx-trade 调用 backend API → Cobo 转账 | **新增 Cobo** |
| **成交记录上链** | mpx-trade 调用合约 `tradeing` | mpx-trade 调用合约 `tradeing` | **保留 Solana** |
| **保证金调整上链** | mpx-trade 调用合约 `add_sub_margin` | mpx-trade 调用合约 `add_sub_margin` | **保留 Solana** |
| **跟单上链** | mpx-trade 调用合约 | mpx-trade 调用合约 | **保留 Solana** |
| **定时确认** | mpx-trade 轮询确认 | mpx-trade 轮询 backend + Solana 轮询（上链） | **统一轮询** |

---

## 四、mpx-trade 改造清单

### 4.1 需要改造的模块（改为调用 Cobo）

| 原模块 | 改造方式 | 说明 |
|--------|----------|------|
| `SolanajTradeServiceImpl.initAccount()` | 改为调用 backend API | `POST /api/v1/wallet/create` |
| `SolanajTradeServiceImpl.withdraw()` | 改为调用 backend API | `POST /api/v1/withdraw`（changeType=2 提现） |
| `SolanajTradeServiceImpl.recharge()` | **删除** | 充值由 mpx-trade 轮询 backend 获取（changeType=1） |
| `SolanajTradeServiceImpl.tradeing()` | **保留** | 成交记录上链（SyncSolanaType=TRADE_RECORD） |
| `SolanajTradeServiceImpl.addSubMargin()` | **保留** | 保证金调整上链（SyncSolanaType=ADD_SUB_MARGIN） |
| `WebSocketRechargeListener` | **删除** | 改由 backend 处理 Cobo Webhook |
| `RechargeScanCron` | **删除** | 不再需要 WebSocket 重连检查 |
| `RechargeNotificationEventListener` | **删除** | 不再监听 WebSocket |
| `SyncSolanaInfoCron.confirmedTransaction()` | **改造** | 保留成交记录和保证金调整以及跟单上链确认，其他走 Cobo 回调 |
| `SyncSolanaInfoCron.syncSolanaAbnormalRetry()` | **改造** | Cobo 相关改为重试调用 backend API |

### 4.2 需要新增的模块

| 新模块 | 功能 | 说明 |
|--------|------|------|
| `CfWorkersApiService` | 调用 backend API | 封装 HTTP 调用 |
| `CfWorkersApiServiceImpl` | 实现类 | 调用 /api/v1/* 端点 |
| `CoboTransactionService` | Cobo 交易服务 | 管理本地交易记录 |
| `CoboDepositPollingTask` | 充值轮询任务 | 每 30 秒轮询 backend 获取新充值 |
| `FundsChangeQueueHandler` | 资金变更 MQ 处理器 | 处理 changeType: 2/3/4 |
| `CoboTransactionEntity` | 交易实体 | 存储 Cobo 交易记录 |
| `trade_cobo_transaction` | 数据库表 | MySQL 表存储交易记录 |

### 4.3 MQ 消息配置

| 资源 | 名称 | 说明 |
|------|------|------|
| Exchange | `fundsChangeExchange` | 资金变更交换机 |
| Queue | `queue.funds.change.record` | 资金变更队列（上游 → mpx-trade） |
| Routing Key | `funds.change.record` | 资金变更路由键 |
| Exchange | `fundsStatusExchange` | 资金状态交换机 |
| Queue | `queue.funds.status.receipt` | 资金状态队列（mpx-trade → 上游） |
| Routing Key | `funds.status.receipt` | 资金状态路由键 |

### 4.4 可弃用的模块

| 模块 | 原因 |
|------|------|
| `WebSocketRechargeListener` | 充值监听改由 backend 处理 Cobo Webhook |
| `RechargeScanCron` | 不再需要 WebSocket 重连检查 |
| `RechargeNotificationEventListener` | 不再监听 WebSocket |
| `SolanajTradeServiceImpl.recharge()` | 充值由 mpx-trade 轮询处理 |

### 4.5 需要保留的模块（跟单上链相关）

| 模块 | 原因 |
|------|------|
| `SolanajUtil` | 跟单上链需要 |
| `SolanajConnectUtil` | Solana RPC 连接（跟单上链需要） |
| `JavaToRustUtil` | Java 到 Rust 类型转换（跟单上链需要） |
| `SolanajFollowServiceImpl` | 跟单上链逻辑保留 |
| `SolanajTradeServiceImpl.tradeing()` | 成交记录上链（TRADE_RECORD）|
| `SolanajTradeServiceImpl.addSubMargin()` | 保证金调整上链（ADD_SUB_MARGIN）|
| `SyncSolanaInfoCron.confirmedTransaction()` | 链上交易确认（轮询） |
| `TradeRecordSolanaQueueHandler` | 处理 TRADE_RECORD/ADD_SUB_MARGIN 等上链消息 |
| MQ Handler 中上链相关处理逻辑 | 继续支持成交记录/保证金/跟单上链操作 |

---

## 五、backend 已提供的 API

mpx-trade 需要调用的 backend 接口：

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/v1/wallet/create` | POST | 创建钱包地址 |
| `/api/v1/withdraw` | POST | 发起提现 |
| `/api/v1/transfer` | POST | 发起转账（消费/退款） |
| `/api/v1/balance` | GET | 查询余额（?address=xxx） |
| `/api/v1/transactions` | GET | 查询交易记录（?address=xxx） |
| `/api/v1/transactions/{requestId}` | GET | 查询单笔交易状态（轮询用） |
| `/api/v1/deposits/pending` | GET | 查询待处理充值记录（轮询用） |
| `/api/v1/deposit/history` | GET | 查询充值历史记录 |
| `/api/v1/addresses/all` | GET | 获取所有钱包地址 |

---

## 六、数据流对比

### 6.1 创建钱包（走 Cobo）

**原流程**:

```
上游 MQ → mpx-trade → 调用 Solana 合约 init_account → 返回 PDA 地址 → MQ 回执
```

**新流程**:

```
上游 MQ → mpx-trade → 调用 backend /api/v1/wallet/create → 返回 Solana 地址 → MQ 回执
```

### 6.2 用户充值（走 Cobo，changeType=1）

**原流程**:

```
用户转账到 PDA → mpx-trade WebSocket 监听 → 解析日志 → 保存充值记录 → 通知上游
```

**新流程**:

```
用户转账到 Cobo 地址 → Cobo Webhook → backend 保存记录
                                              ↓
mpx-trade 定时轮询 backend /api/v1/deposits/pending（每 30 秒）→ 发现新充值 → 保存记录 → MQ 通知上游
```

### 6.3 用户提现（走 Cobo，changeType=2）

**原流程**:

```
上游 MQ → mpx-trade → 调用 Solana 合约 withdraw → 轮询确认状态 → MQ 回执
```

**新流程**:

```
上游 MQ → mpx-trade → 调用 backend /api/v1/withdraw → 返回 requestId
                                                            ↓
mpx-trade 定时轮询 backend /api/v1/transactions/{requestId} → 状态变更 → MQ 回执
```

### 6.4 消费扣款（走 Cobo，changeType=3）

**新流程**:

```
上游 MQ (changeType=3) → mpx-trade → 调用 backend /api/v1/transfer → 返回 requestId
                                                                            ↓
mpx-trade 定时轮询 backend /api/v1/transactions/{requestId} → 状态变更 → MQ 回执
```

### 6.5 退款（走 Cobo，changeType=4）

**新流程**:

```
上游 MQ (changeType=4) → mpx-trade → 调用 backend /api/v1/transfer → 返回 requestId
                                                                            ↓
mpx-trade 定时轮询 backend /api/v1/transactions/{requestId} → 状态变更 → MQ 回执
```

### 6.6 成交记录上链（走 Solana，SyncSolanaType=TRADE_RECORD）

**流程不变**:

```
上游 MQ (TRADE_RECORD) → mpx-trade → 调用 Solana 合约 tradeing → 轮询确认状态 → MQ 回执
```

> 注意：这是记录交易信息到链上，不涉及资金转账

### 6.7 保证金调整上链（走 Solana，SyncSolanaType=ADD_SUB_MARGIN）

**流程不变**:

```
上游 MQ (ADD_SUB_MARGIN) → mpx-trade → 调用 Solana 合约 add_sub_margin → 轮询确认状态 → MQ 回执
```

> 注意：这是记录保证金变更到链上，不涉及资金转账

### 6.8 跟单上链（走 Solana）

**流程不变**:

```
上游 MQ → mpx-trade → 调用 Solana 合约 (init_follow_pool/purchase_shares/redeem_shares) → 轮询确认状态 → MQ 回执
```

---

## 七、时间估算

| 任务 | 预估时间 |
|------|----------|
| 删除/弃用 Solana 相关代码 | 0.5 天 |
| 新增 CfWorkersApiService | 1 天 |
| 新增 CoboStatusPollCron（轮询定时任务） | 1 天 |
| 改造 MQ Handler 逻辑 | 1 天 |
| 联调测试 | 1-2 天 |
| **合计** | **4.5-5.5 天** |

---

## 八、参考文档

- [Mullet 资金变更接口文档](Mullet资金变更接口文档.md)
- [backend Cobo 集成设计文档](../backend/docs/COBO_INTEGRATION_DESIGN.md)
- [上链操作文档](上链操作.md)（旧架构参考
