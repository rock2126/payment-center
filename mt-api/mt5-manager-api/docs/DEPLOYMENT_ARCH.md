# 生产环境部署架构

参考生产环境 MT5 服务负载配置，采用**分离架构**，每个服务单独部署。

## 服务列表

### 1. 查询服务（Pumping 模式）

**对应生产**: `mt5-cache.api`

```yaml
MT5_SERVICE_MODE: "query"
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "orders"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

**功能**: GetUser, GetAllAccounts, GetAllOrders 等查询接口
**连接方式**: Pumping 被动接收 MT5 推送数据
**资源**: 2 副本，1 连接

---

### 2. 交易服务（直连模式）

**对应生产**: `mt5-trade.api`

```yaml
MT5_SERVICE_MODE: "trade"
MT5_PUMPING_ENABLED: "false"
MT5_POOL_MIN_CONNECTIONS: "10"
MT5_POOL_MAX_CONNECTIONS: "20"
replicaCount: 2
```

**功能**: CreateOrder, ClosePosition, ModifyOrder 等交易接口
**连接方式**: 直连 MT5 主动发起请求
**资源**: 2 副本，10-20 连接

---

### 3. 公共查询服务（直连模式）

**对应生产**: `mt5-common.api`

```yaml
MT5_SERVICE_MODE: "query"
MT5_PUMPING_ENABLED: "false"
MT5_POOL_MIN_CONNECTIONS: "10"
MT5_POOL_MAX_CONNECTIONS: "20"
replicaCount: 2
```

**功能**: 历史数据查询、报表统计等
**连接方式**: 直连 MT5（不使用 pumping）
**资源**: 2 副本，10-20 连接

---

### 4. 订单通知服务（Pumping 模式）

**对应生产**: `mt5-notice`

```yaml
MT5_SERVICE_MODE: "admin"  # 或自定义模式
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "orders"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

**功能**: 订单成交、修改、关闭实时通知
**连接方式**: Pumping 接收订单事件推送
**资源**: 2 副本，1 连接

---

### 5. 配置通知服务（Pumping 模式）

**对应生产**: `mt5-notice.config`

```yaml
MT5_SERVICE_MODE: "admin"  # 或自定义模式
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "all"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

**功能**: 账户、账户组、产品配置变更通知
**连接方式**: Pumping 接收配置事件推送
**资源**: 2 副本，1 连接

---

### 6. 行情 K 线服务（Pumping 模式）

**对应生产**: `mt5-quotes.kline`

```yaml
MT5_SERVICE_MODE: "admin"  # 或自定义模式
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "all"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

**功能**: 实时行情数据、K 线推送
**连接方式**: Pumping 接收行情推送
**资源**: 2 副本，1 连接

---

### 7. 异步交易服务（直连模式）

**对应生产**: `mt5-trade.async`

```yaml
MT5_SERVICE_MODE: "trade"  # 或扩展模式
MT5_PUMPING_ENABLED: "false"
MT5_POOL_MIN_CONNECTIONS: "5"
MT5_POOL_MAX_CONNECTIONS: "10"
replicaCount: 2
```

**功能**:

- **批量平仓**（Batch Close Positions）
- **跟随开平仓**（Copy Trading）

**连接方式**: 直连 MT5
**资源**: 2 副本，5-10 连接

---

## 当前实现状态

| 服务 | 生产环境 | 当前实现 | 状态 |
|------|----------|----------|------|
| 查询服务（pumping） | ✅ cache.api | ✅ QueryService | ✅ 已实现 |
| 交易服务（直连） | ✅ trade.api | ✅ TradeService | ✅ 已实现 |
| 公共查询（直连） | ✅ common.api | ✅ QueryService | ✅ 已实现 |
| 订单通知 | ✅ notice | ✅ NotificationService | ✅ 已实现 |
| 配置通知 | ✅ notice.config | ✅ NotificationService | ✅ 已实现 |
| 行情 K 线 | ✅ quotes.kline | ✅ QuotesService | ✅ 已实现 |
| 批量平仓 | ✅ trade.async | ✅ AsyncTradeService | ✅ 已实现 |
| 跟随开平仓 | ✅ trade.async | ✅ AsyncTradeService | ✅ 已实现 |

---

## 服务实现详情

### AsyncTradeService（异步交易服务）
**文件**: `server/services/async_trade_service.py`

**包含方法**:
- `BatchClosePositions`: 批量平仓（风控强平）
- `CopyTrade`: 跟随开平仓（跟单交易）
- `BatchSendOrders`: 批量下单
- `BatchDeleteOrders`: 批量删除挂单

**特性**:
- 使用 ThreadPoolExecutor 并发处理
- 支持批量操作返回详细结果
- 适用于风控、跟单等场景

### NotificationService（通知服务）
**文件**: `server/services/notification_service.py`

**包含方法**:
- `SubscribeOrderNotifications`: 订阅订单通知（流式）
- `SubscribeConfigNotifications`: 订阅配置通知（流式）
- `SubscribeQuotes`: 订阅行情通知（流式）

**特性**:
- 使用 Pumping 被动接收事件
- gRPC 流式响应实时推送
- 可扩展通知渠道（WebSocket、MQ）

### QuotesService（行情服务）
**文件**: `server/services/quotes_service.py`

**包含方法**:
- `GetKlines`: 获取 K 线数据（1m/5m/15m/1h/1d）
- `GetTicks`: 获取 Tick 数据
- `GetLatestQuote`: 获取最新报价

**特性**:
- 内存中聚合 K 线（多周期）
- 支持历史 K 线查询
- 最新报价缓存（零延迟）

---

## 部署建议

### Feature 环境（当前）

使用 **query 模式** 测试查询功能：

```yaml
MT5_SERVICE_MODE: "query"
MT5_PUMPING_ENABLED: "true"
replicaCount: 2
```

### 生产环境

创建多个 Helm values 文件，分离部署：

#### 1. values-cache-api.yaml（查询服务 - Pumping 模式）

```yaml
# 对应生产: mt5-cache.api
nameOverride: mt5-cache-api
MT5_SERVICE_MODE: "query"
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "orders"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
REDIS_CACHE_ENABLED: "true"
replicaCount: 2
```

**用途**: 基于 Pumping 缓存的查询服务，Redis 缓存加速

---

#### 2. values-common-api.yaml（公共查询服务 - 直连模式）

```yaml
# 对应生产: mt5-common.api
nameOverride: mt5-common-api
MT5_SERVICE_MODE: "query"
MT5_PUMPING_ENABLED: "false"
MT5_POOL_MIN_CONNECTIONS: "10"
MT5_POOL_MAX_CONNECTIONS: "20"
REDIS_CACHE_ENABLED: "false"
replicaCount: 2
```

**用途**: 直连 MT5 的查询服务，用于历史数据、报表等

---

#### 3. values-trade-api.yaml（交易服务）

```yaml
# 对应生产: mt5-trade.api
nameOverride: mt5-trade-api
MT5_SERVICE_MODE: "trade"
MT5_PUMPING_ENABLED: "false"
MT5_POOL_MIN_CONNECTIONS: "10"
MT5_POOL_MAX_CONNECTIONS: "20"
replicaCount: 2
```

---

#### 4. values-notification.yaml（通知服务）

```yaml
# 对应生产: mt5-notice + notice.config
nameOverride: mt5-notification
MT5_SERVICE_MODE: "notification"
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "all"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

---

#### 5. values-quotes.yaml（行情服务）

```yaml
# 对应生产: mt5-quotes.kline
nameOverride: mt5-quotes
MT5_SERVICE_MODE: "quotes"
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "all"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

---

#### 6. values-async.yaml（异步交易服务）

```yaml
# 对应生产: mt5-trade.async
nameOverride: mt5-async
MT5_SERVICE_MODE: "async"
MT5_PUMPING_ENABLED: "false"
MT5_POOL_MIN_CONNECTIONS: "5"
MT5_POOL_MAX_CONNECTIONS: "10"
replicaCount: 2
```

---

## 服务模式说明

### QueryService 的两种部署模式

| 配置项 | cache.api (Pumping) | common.api (Direct) |
|--------|---------------------|---------------------|
| **服务模式** | `query` | `query` |
| **Pumping** | `true` | `false` |
| **连接数** | 1 | 10-20 |
| **Redis 缓存** | `true` | `false` |
| **数据来源** | Pumping 被动接收 | 直连主动查询 |
| **适用场景** | 实时查询（账户、订单） | 历史数据、报表 |

### 支持的服务模式

| 模式 | 说明 | 包含服务 | 连接池配置 |
|------|------|----------|------------|
| `query` | 查询服务 | QueryService | **1 或 10-20** |
| `trade` | 交易服务 | TradeService | 10-20 |
| `admin` | 管理服务 | AdminService | 10-20 |
| `async` | 异步交易 | AsyncTradeService | 5-10 |
| `notification` | 通知服务 | NotificationService | 1 |
| `quotes` | 行情服务 | QuotesService | 1 |
| `monitoring` | 监控服务 | MonitoringService | 5-10 |
| `config` | 配置服务 | ConfigService | 5-10 |
| `reports` | 报表服务 | ReportsService | 5-10 |
| `all` | 所有服务 (推荐) | 全部 | 5-20 |

**注意**: `query` 模式根据 `MT5_PUMPING_ENABLED` 自动切换连接池大小

### 环境变量配置

```bash
# 服务模式
MT5_SERVICE_MODE=query|trade|admin|async|notification|quotes|monitoring|config|reports|all

# 连接池配置
MT5_POOL_MIN_CONNECTIONS=1
MT5_POOL_MAX_CONNECTIONS=20

# Pumping 配置
MT5_PUMPING_ENABLED=true|false
MT5_PUMPING_MODE=orders|all|none

# Redis 缓存
REDIS_CACHE_ENABLED=true|false
```

---

## 待完善功能

### NotificationService
- [ ] 与 PumpingManager 集成，接收实时事件
- [ ] 支持 WebSocket 推送
- [ ] 支持消息队列（Kafka/RocketMQ）

### QuotesService
- [ ] 与 PumpingManager 集成，接收实时行情
- [ ] 完善 GetTicks 方法（MT5 Tick API）
- [ ] K 线数据持久化（Redis/Database）

### AsyncTradeService
- [ ] 添加重试机制
- [ ] 支持事务回滚
- [ ] 性能优化（批量 API）

---

## 注意事项

1. **不要使用 all 模式部署生产环境**
   - all 模式仅用于开发测试
   - 生产环境必须分离部署，便于独立扩缩容

2. **Pumping 连接数必须为 1**
   - MT5 Pumping API 设计为单连接
   - 多连接会导致数据重复

3. **直连服务需要连接池**
   - 交易服务: 10-20 连接
   - 查询服务: 10-20 连接  
   - 异步服务: 5-10 连接

4. **资源隔离**
   - 不同服务独立的 CPU/内存配额
   - 独立的服务发现和负载均衡
---

## MT5 Access Server 配置

### 允许的连接类型

在 MT5 Administrator 中，`Access Server → Permissions` 标签页配置了允许的连接类型：

| 连接类型 | 状态 | 说明 |
|----------|------|------|
| **Client Terminals** | ✅ 启用 | MetaTrader 5 客户端终端连接 |
| **Manager Terminals** | ✅ 启用 | MetaTrader 5 Manager 管理终端连接 |
| **Manager API** | ✅ 启用 | Manager API 程序化连接（本服务使用） |
| **Web API** | ✅ 启用 | Web API 连接 |

### Manager API 连接限制

MT5 服务器对 Manager API 连接有以下限制：

- **单 Manager 账号最大连接数**: 由 MT5 License 决定
- **Access Server 负载限制**: 每个 Access Server 有并发连接上限
- **网络超时**: 默认 30 秒无活动会断开

### 生产环境建议

1. **多 Manager 账号**: 为不同服务创建独立的 Manager 账号
   - `manager_cache_api` - 查询服务专用（Pumping + 直连查询）
   - `manager_trade_api` - 交易服务专用（交易 + 异步交易）
   - `manager_notification` - 通知服务专用（订单/配置通知、行情K线）
   - `manager_monitoring` - 监控/报表服务专用
   - `admin` - 管理服务专用（用户创建、组管理、系统配置）


2. **连接池配置**: 根据 License 限制调整

   ```yaml
   # 保守配置（推荐）
   MT5_POOL_MIN_CONNECTIONS: "5"
   MT5_POOL_MAX_CONNECTIONS: "10"
   
   # 高负载配置
   MT5_POOL_MIN_CONNECTIONS: "10"
   MT5_POOL_MAX_CONNECTIONS: "20"
   ```

3. **健康检查**: 连接池自动重连机制
   - 初始化重试: 3 次，指数退避
   - 健康检查间隔: 30 秒
   - 连续失败阈值: 3 次后停止重试