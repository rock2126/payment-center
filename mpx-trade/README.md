## mpx-trade 项目

### 1. 项目概述

**mpx-trade** 是一个基于 **BladeX** 框架的 Java 微服务项目，主要用于 **Solana 区块链交易系统**的后端服务。项目采用 Java 17，使用 Spring Cloud 微服务架构。

### 2. 项目结构

```
mpx-trade/
├── trade-common/           # 公共模块（常量、工具类、DTO）
├── trade-service/          # 服务模块
│   └── trade-solana/       # Solana 交易服务
└── trade-service-api/      # API 接口定义
    └── trade-solana-api/   # Solana API 接口
```

### 3. 核心功能模块

#### 3.1 交易服务 (SolanajTradeService)

SolanajTradeServiceImpl.java 提供核心交易功能：

| 方法 | 功能 |
|------|------|
| `initLB()` | 初始化 LB/LD (Liquidity Buffer) 交易池 |
| `initAccount()` | 初始化用户资金账户 PDA |
| `initBagOrder()` | 初始化持仓单 |
| `closeBagOrder()` | 关闭持仓单 |
| `recharge()` | 充值操作 |
| `withdraw()` | 出金操作 |
| `tradeing()` | 成交记录上链 |
| `addSubMargin()` | 追加/减少保证金 |

#### 3.2 跟单服务 (SolanajFollowService)

SolanajFollowServiceImpl.java 提供跟单交易功能：

- `initFollowManage()` - 初始化跟单池
- `purchaseShares()` - 申购份额
- `redeemShares()` - 赎回份额
- `followVaultDivvy()` - 跟单金库分发

#### 3.3 LP 池服务 (SolanajLpService)

SolanajLpServiceImpl.java：

- `lpRedeemExecute()` - LP 池赎回链上执行

### 4. 消息队列处理

#### 4.1 RabbitMQ 配置

RabbitListenerConfiguration.java 定义了：

- **Queue**: `TRADE_RECORD_SOLANA_QUEUE` - 交易记录 Solana 链队列
- **Exchange**: `TRADE_SOLANA_EXCHANGE` - 交易 Solana 交换机

#### 4.2 消息处理器

TradeRecordSolanaQueueHandler.java 处理以下类型：

| SyncSolanaType | 处理方法 |
|---------------|---------|
| `TRADE_RECORD` | 成交记录上链 |
| `ADD_SUB_MARGIN` | 追加/减少保证金 |
| `WITHDRAW` | 出金记录上链 |
| `FOLLOW_POOL_INIT` | 跟单池创建 |
| `FOLLOW_POOL_DIVVY` | 跟单池分发 |
| `FOLLOW_PURCHASE_SHARES` | 申购份额 |
| `FOLLOW_REDEEM_SHARES` | 赎回份额 |

### 5. WebSocket 充值监听

WebSocketRechargeListener.java：

- 启动时自动连接 Solana WebSocket
- 订阅所有交易账户的日志信息
- 使用 `ConcurrentHashMap<Long, SubscriptionWebSocketClient>` 管理连接

RechargeScanCron.java：

- 每 20 秒检查 WebSocket 连接状态
- 自动重连断开的连接

### 6. 工具类

#### 6.1 SolanajUtil

SolanajUtil.java：

- `walletPrivateKey()` - 获取主钱包私钥
- `callContract()` - 调用智能合约
- `encodeInitializeData()` - 生成 Anchor 指令标识符

#### 6.2 Solana 连接工具

使用 **solanaj** (版本 1.19.3) 库与 Solana 网络交互。

### 7. 数据实体

#### 7.1 RechargeSolanaEntity

RechargeSolanaEntity.java - 充值记录：

- `tradeAccountId` - 交易账户ID
- `money` - 充值金额
- `signature` - 交易签名
- `status` - 状态枚举

### 8. Feign 接口

ISolanajClient.java 提供微服务间调用：

- `/initTradeAddress` - 初始化用户资金账户
- `/initLbPool` - 初始化 LB 池
- `/lpRedeemExecute` - LP 池赎回执行
- `/confirmedTransaction` - 确认交易

### 9. 技术栈总结

| 组件 | 技术 |
|------|------|
| 框架 | BladeX 4.6.0 + Spring Boot |
| Java | 17 |
| 数据库 | MyBatis Plus |
| 消息队列 | RabbitMQ |
| 缓存 | Redis |
| 区块链 | Solana (solanaj 1.19.3) |
| 微服务 | Spring Cloud + OpenFeign |

### 10. 注意事项

1. **安全风险**: SolanajUtil.java 中私钥硬编码在代码中，生产环境需改用安全的密钥管理方案
2. **TODO 标记**: 代码中存在多处 TODO，如链上账户校验、异常重试逻辑等待完善
3. **WebSocket 重连**: 已实现自动重连机制，但需要关注网络异常情况下的稳定性