# MT5 Manager API — 多服务隔离架构

## 概述

将单体 `MT5Manager` gRPC 服务（70 RPCs）拆分为 10 个独立微服务，每个服务2副本, 通过 **AWS ALB 统一入口**对外暴露。

**核心原则**：Go 客户端只连接统一的 ALB 网关（`mt5-gateway`），**不感知后端服务拆分**，ALB 基于 gRPC path 路由到对应后端。

---

## 生产部署架构

### 服务清单

| 生产环境名称 | 服务模式 | 服务类型 | 节点 | 连接数 | 实现类 | 描述 |
|---|---|---|---|---|---|---|
| **mt-manager-api-cache** | query | 直连 | 2 | 10-20 | QueryService | GetUser/GetAllAccounts 等查询（Redis 缓存） |
| **mt-manager-api-common** | query | 直连 | 2 | 10-20 | QueryService | 历史数据查询、报表统计 |
| **mt-manager-api-trade** | trade | 直连 | 2 | 10-20 | TradeService | CreateOrder/ClosePosition/ModifyOrder 等交易 |
| **mt-manager-api-trade-async** | async | 直连 | 2 | 5-10 | AsyncTradeService | 批量平仓、跟随开平仓 (Copy Trading) |
| **mt-manager-api-notice** | notification | pumping 长连接 | 2 | 1 | NotificationService | 订单成交、修改、关闭实时通知 |
| **mt-manager-api-notice-config** | notification | pumping 长连接 | 2 | 1 | NotificationService | 账户、账户组、产品配置变更通知 |
| **mt-manager-api-quotes-kline** | quotes | pumping 长连接 | 2 | 1 | QuotesService | GetKlines/GetTicks/GetLatestQuote 行情数据 |
| **mt-manager-api-admin** | admin | 直连 | 2 | 10-20 | AdminService | 用户创建、组管理、配置管理 |
| **mt-manager-api-monitoring** | monitoring | 直连 | 2 | 5-10 | MonitoringService | 系统监控、健康检查、性能指标 |
| **mt-manager-api-config** | config | 直连 | 2 | 5-10 | ConfigService | 系统配置、产品配置管理 |
| **mt-manager-api-reports** | reports | 直连 | 2 | 5-10 | ReportsService | 交易报表、统计报表生成 |

### 两类服务对比

| 类型 | 连接方式 | MT5 连接数 | 特点 | 服务 |
|---|---|---|---|---|
| **Pumping 长连接** | 持久 pump 连接 | 1 per pod | 实时推送，不可水平扩展 | notice, notice-config, quotes-kline |
| **直连** | ConnectionPool | 5-20 per pod | 请求-响应，可水平扩展 | cache, common, trade, trade-async, admin, monitoring, config, reports |

### 架构图

```
                          ┌──────────────────────────────────────┐
                          │        AWS ALB (gRPC Gateway)        │
                          │        mt5-gateway:443               │
                          │                                      │
                          │  Go 客户端统一入口                    │
                          │  基于 gRPC path 路由:                 │
                          │  /mt5.MT5Manager/GetUser → query     │
                          │  /mt5.MT5Manager/SendOrder → trade   │
                          │  /mt5.MT5Manager/GetKlines → quotes  │
                          └──────────────────┬───────────────────┘
                                             │
            ┌────────────────────────────────┼────────────────────────────────┐
            │                                │                                │
  ┌─────────▼──────────────────────┐  ┌──────▼───────────────────────┐  ┌─────▼──────────────────────────┐
  │  Pumping 长连接                 │  │  直连服务                     │  │  直连服务 (续)                  │
  │                                │  │                              │  │                                │
  │ mt-manager-api-notice (2)      │  │ mt-manager-api-cache (2)     │  │ mt-manager-api-admin (2)       │
  │  └ NotificationService        │  │  └ QueryService              │  │  └ AdminService                │
  │  └ pump conn ×1 (orders)      │  │  └ pool 10-20               │  │  └ pool 10-20                  │
  │                                │  │                              │  │                                │
  │ mt-manager-api-notice-config(2)│  │ mt-manager-api-common (2)    │  │ mt-manager-api-monitoring (2)  │
  │  └ NotificationService        │  │  └ QueryService              │  │  └ MonitoringService           │
  │  └ pump conn ×1 (users)       │  │  └ pool 10-20               │  │  └ pool 5-10                   │
  │                                │  │                              │  │                                │
  │ mt-manager-api-quotes-kline(2) │  │ mt-manager-api-trade (2)     │  │ mt-manager-api-config (2)      │
  │  └ QuotesService              │  │  └ TradeService              │  │  └ ConfigService               │
  │  └ pump conn ×1 (symbols)     │  │  └ pool 10-20               │  │  └ pool 5-10                   │
  │                                │  │                              │  │                                │
  │                                │  │ mt-manager-api-trade-async(2)│  │ mt-manager-api-reports (2)     │
  │                                │  │  └ AsyncTradeService        │  │  └ ReportsService              │
  │                                │  │  └ pool 5-10               │  │  └ pool 5-10                   │
  └────────────────────────────────┘  └──────────────────────────────┘  └────────────────────────────────┘
```

---

## 各服务 RPC 详细映射

### 1. mt-manager-api-cache — 查询服务 (Redis 缓存)

**SERVICE_MODE**: `query` | **连接方式**: ConnectionPool 10-20 | **副本**: 2

缓存架构: Redis Cache → Pool 直连 (UserRequest/UserAccountRequest/PositionRequest)

优先从 Redis 缓存读取，cache miss 时通过连接池直连 MT5：

| RPC | 说明 | 缓存策略 |
|---|---|---|
| `GetUser` | 查询用户 | Redis TTL 300s |
| `GetAccount` | 查询账户(余额/净值) | Redis TTL 10s |
| `GetAllAccounts` | 所有账户 | Redis TTL 10s |
| `GetPositions` | 持仓列表 | Redis TTL 5s |
| `GetUsersFromGroup` | 查询组内用户 | Redis TTL 300s |
| `GetUsersTotal` | 用户总数 | Redis TTL 300s |
| `GetSymbol` | 单个品种详情 | Redis TTL 3600s |
| `GetAllSymbols` | 所有交易品种 | Redis TTL 3600s |
| `GetAllGroups` | 所有交易组 | Redis TTL 3600s |

**扩展策略**: 无状态，可水平扩展

### 2. mt-manager-api-common — 查询服务 (直连)

**SERVICE_MODE**: `query` | **连接方式**: ConnectionPool 10-20 | **副本**: 2

历史数据查询，每次请求直连 MT5 Server：

| RPC | 说明 |
|---|---|
| `GetAllOrders` | 所有订单(历史) |
| `GetOrder` | 单个订单详情 |
| `GetDeals` | 成交记录 |
| `GetAllRequests` | 所有待处理请求 |
| `GetRequest` | 单个请求详情 |
| `TotalRequest` | 请求总数 |

**扩展策略**: 无状态，可水平扩展

### 3. mt-manager-api-trade — 交易服务

**SERVICE_MODE**: `trade` | **连接方式**: ConnectionPool 10-20 | **副本**: 2

| RPC | 说明 |
|---|---|
| `SendOrder` | 下单(市价/限价) |
| `UpdateOrder` | 修改订单 |
| `DeleteOrder` | 撤销订单 |
| `ClosePosition` | 平仓 |
| `Deposit` | 入金 |
| `Withdraw` | 出金 |
| `CreditDeposit` | 信用入金 |
| `CreditWithdraw` | 信用出金 |
| `RequestFirst` | 获取第一个待处理请求 |
| `RequestLock` | 锁定请求 |
| `RequestConfirm` | 确认请求 |
| `RequestSend` | 发送请求 |

**扩展策略**: 无状态，可水平扩展  
**注意**: AdminAPI 单例锁 30s，Dealer API 操作串行

### 4. mt-manager-api-trade-async — 异步交易服务

**SERVICE_MODE**: `async` | **连接方式**: ConnectionPool 5-10 | **副本**: 2

| RPC | 说明 |
|---|---|
| `BatchClosePositions` | 批量平仓 |
| `BatchSendOrders` | 批量下单 |
| `BatchDeleteOrders` | 批量撤单 |
| `CopyTrade` | 跟单交易(Copy Trading) |

**扩展策略**: 无状态，可水平扩展

### 5. mt-manager-api-notice — 订单通知

**SERVICE_MODE**: `notification` | **连接方式**: Pumping 长连接 ×1 | **副本**: 2

**PUMP_MODE**: `orders` (PUMP_MODE_ORDERS | PUMP_MODE_POSITIONS)

| RPC | 说明 |
|---|---|
| `SubscribeOrderNotifications` | 订单变更推送 (server-streaming) |
| `SubscribeDealNotifications` | 成交推送 (server-streaming) |
| `SubscribePositionNotifications` | 持仓变更推送 (server-streaming) |
| `SubscribeMarginCallNotifications` | 保证金预警推送 (server-streaming) |
| `StreamEvents` | 通用事件流 (server-streaming) |

**扩展限制**: Pumping 有状态，2 副本做主备

### 6. mt-manager-api-notice-config — 配置通知

**SERVICE_MODE**: `notification` | **连接方式**: Pumping 长连接 ×1 | **副本**: 2

**PUMP_MODE**: `users` (PUMP_MODE_USERS — 账户/组/配置变更)

| RPC | 说明 |
|---|---|
| `SubscribeConfigNotifications` | 配置变更推送 (server-streaming) |

**扩展限制**: Pumping 有状态，2 副本做主备

### 7. mt-manager-api-quotes-kline — 行情服务

**SERVICE_MODE**: `quotes` | **连接方式**: Pumping 长连接 ×1 | **副本**: 2

**PUMP_MODE**: `symbols` (PUMP_MODE_SYMBOLS)

| RPC | 说明 |
|---|---|
| `SubscribeQuotes` | 实时报价推送 (server-streaming) |
| `GetTicks` | 获取 tick 历史 |
| `GetKlines` | K 线数据 |
| `GetHistoryKlines` | 历史 K 线 |
| `GetLatestQuote` | 最新报价(单品种) |
| `GetLatestQuotes` | 最新报价(批量) |
| `GetTickStat` | Tick 统计(日K) |

**扩展限制**: Pumping 有状态，2 副本做主备  
**Redis**: K 线数据持久化到 Redis

### 8. mt-manager-api-admin — 管理服务

**SERVICE_MODE**: `admin` | **连接方式**: ConnectionPool 10-20 | **副本**: 2

| RPC | 说明 |
|---|---|
| `AddUser` | 创建用户 |
| `UpdateUser` | 更新用户 |
| `CreateOrUpdateSymbol` | 创建/更新品种 |
| `DeleteSymbol` | 删除品种 |

**扩展策略**: 无状态，可水平扩展  
**注意**: AdminAPI 单例锁保护并发

### 9. mt-manager-api-monitoring — 监控服务

**SERVICE_MODE**: `monitoring` | **连接方式**: ConnectionPool 5-10 | **副本**: 2

| RPC | 说明 |
|---|---|
| `HealthCheck` | 健康检查 |
| `GetServerTime` | 服务器时间 |
| `GetOnlineUsers` | 在线用户数 |
| `GetSystemMetrics` | 系统指标 |
| `GetConnectionPoolStats` | 连接池统计 |
| `GetSubscriberStats` | Pumping 订阅者统计 |

**扩展策略**: 无状态，可水平扩展
**注意**: standalone 模式下跨服务指标 (active_streams 等) 返回默认值

### 10. mt-manager-api-config — 配置服务

**SERVICE_MODE**: `config` | **连接方式**: ConnectionPool 5-10 | **副本**: 2

| RPC | 说明 |
|---|---|
| `GetServerConfig` | 获取服务器配置 |
| `UpdateServerConfig` | 更新服务器配置 |
| `GetHolidays` | 获取假日列表 |
| `AddHoliday` | 添加假日 |
| `DeleteHoliday` | 删除假日 |
| `GetRoutes` | 获取路由 |
| `UpdateRoute` | 更新路由 |
| `GetDataSources` | 获取数据源 |

**扩展策略**: 无状态，可水平扩展

### 11. mt-manager-api-reports — 报表服务

**SERVICE_MODE**: `reports` | **连接方式**: ConnectionPool 5-10 | **副本**: 2

| RPC | 说明 |
|---|---|
| `GetAccountSummary` | 账户汇总 |
| `GetCurrencySummary` | 货币汇总 |
| `GetDailyReport` | 日报 |
| `GenerateReport` | 生成报表 |
| `GetSpreadConfig` | 点差配置 |
| `UpdateSpread` | 更新点差 |
| `GetJournalLogs` | 日志查询 |
| `GetMarketSummary` | 市场汇总 |

**扩展策略**: 无状态，可水平扩展

---

## Go 客户端

**Go 客户端不感知后端拆分**，统一通过 ALB 网关访问 `mt5.MT5Manager` 服务：

```yaml
# Go 客户端环境变量 — 无需改动，统一入口
MT5_GRPC_ADDR: "mt5-gateway.internal:443"    # ALB 入口
```

Go 客户端只需维护一个 `MT5ManagerClient`，所有 RPC 调用路径不变。ALB 根据 gRPC path 自动路由：

| gRPC Path | 路由目标 |
|---|---|
| `/mt5.MT5Manager/GetUser` | → mt-manager-api-cache (query+Redis缓存) |
| `/mt5.MT5Manager/GetAccount` | → mt-manager-api-cache (query+Redis缓存) |
| `/mt5.MT5Manager/GetAllOrders` | → mt-manager-api-common (query+直连) |
| `/mt5.MT5Manager/GetDeals` | → mt-manager-api-common (query+直连) |
| `/mt5.MT5Manager/SendOrder` | → mt-manager-api-trade |
| `/mt5.MT5Manager/ClosePosition` | → mt-manager-api-trade |
| `/mt5.MT5Manager/BatchClosePositions` | → mt-manager-api-trade-async |
| `/mt5.MT5Manager/CopyTrade` | → mt-manager-api-trade-async |
| `/mt5.MT5Manager/SubscribeOrderNotifications` | → mt-manager-api-notice |
| `/mt5.MT5Manager/SubscribeConfigNotifications` | → mt-manager-api-notice-config |
| `/mt5.MT5Manager/GetKlines` | → mt-manager-api-quotes-kline |
| `/mt5.MT5Manager/GetLatestQuotes` | → mt-manager-api-quotes-kline |
| `/mt5.MT5Manager/AddUser` | → mt-manager-api-admin |
| `/mt5.MT5Manager/UpdateUser` | → mt-manager-api-admin |
| `/mt5.MT5Manager/HealthCheck` | → mt-manager-api-monitoring |
| `/mt5.MT5Manager/GetServerTime` | → mt-manager-api-monitoring |
| `/mt5.MT5Manager/GetServerConfig` | → mt-manager-api-config |
| `/mt5.MT5Manager/GetAccountSummary` | → mt-manager-api-reports |

---

## 部署方案

### Python 服务端环境变量

同一镜像，通过 `MT5_SERVICE_MODE` 区分启动模式：

```yaml
# --- mt-manager-api-cache (连接池直连 + Redis 缓存) ---
env:
  MT5_SERVICE_MODE: "query"
  GRPC_PORT: "50051"
  MT5_PUMPING_ENABLED: "false"        # 不使用 pumping (连接池直连)
  REDIS_CACHE_ENABLED: "true"
  MT5_POOL_MIN_CONNECTIONS: "10"
  MT5_POOL_MAX_CONNECTIONS: "20"
  # 方法子集: 只暴露缓存类查询, 非白名单方法返回 UNIMPLEMENTED
  MT5_METHODS_SUBSET: "GetUser,GetAccount,GetAllAccounts,GetPositions,GetUsersFromGroup,GetUsersTotal,GetSymbol,GetAllSymbols,GetAllGroups"

# --- mt-manager-api-common (直连查询) ---
env:
  MT5_SERVICE_MODE: "query"
  GRPC_PORT: "50051"
  MT5_PUMPING_ENABLED: "false"        # 显式禁用 pumping (直连模式)
  REDIS_CACHE_ENABLED: "true"
  MT5_POOL_MIN_CONNECTIONS: "10"
  MT5_POOL_MAX_CONNECTIONS: "20"
  # 方法子集: 只暴露历史/直连查询, 非白名单方法返回 UNIMPLEMENTED
  MT5_METHODS_SUBSET: "GetAllOrders,GetOrder,GetDeals,GetAllRequests,GetRequest,TotalRequest"

# --- mt-manager-api-trade ---
env:
  MT5_SERVICE_MODE: "trade"
  GRPC_PORT: "50051"
  MT5_PUMPING_MODE: "none"
  MT5_POOL_MIN_CONNECTIONS: "10"
  MT5_POOL_MAX_CONNECTIONS: "20"

# --- mt-manager-api-trade-async ---
env:
  MT5_SERVICE_MODE: "async"
  GRPC_PORT: "50051"
  MT5_PUMPING_MODE: "none"
  MT5_POOL_MIN_CONNECTIONS: "5"
  MT5_POOL_MAX_CONNECTIONS: "10"

# --- mt-manager-api-notice (订单通知) ---
env:
  MT5_SERVICE_MODE: "notification"
  GRPC_PORT: "50051"
  MT5_PUMPING_ENABLED: "true"
  MT5_PUMPING_MODE: "orders"         # PUMP_MODE_ORDERS | PUMP_MODE_POSITIONS
  MT5_POOL_MIN_CONNECTIONS: "1"
  MT5_POOL_MAX_CONNECTIONS: "1"
  # 方法子集: 只暴露订单相关通知, 防止配置通知被错误路由到此服务
  MT5_METHODS_SUBSET: "SubscribeOrderNotifications,SubscribeDealNotifications,SubscribePositionNotifications,SubscribeMarginCallNotifications,StreamEvents"

# --- mt-manager-api-notice-config (配置通知) ---
env:
  MT5_SERVICE_MODE: "notification"
  GRPC_PORT: "50051"
  MT5_PUMPING_ENABLED: "true"
  MT5_PUMPING_MODE: "users"          # PUMP_MODE_USERS (账户/组/配置变更)
  MT5_POOL_MIN_CONNECTIONS: "1"
  MT5_POOL_MAX_CONNECTIONS: "1"
  # 方法子集: 只暴露配置通知
  MT5_METHODS_SUBSET: "SubscribeConfigNotifications"

# --- mt-manager-api-quotes-kline ---
env:
  MT5_SERVICE_MODE: "quotes"
  GRPC_PORT: "50051"
  MT5_PUMPING_MODE: "symbols"        # PUMP_MODE_SYMBOLS
  REDIS_CACHE_ENABLED: "true"        # K 线持久化
  MT5_POOL_MIN_CONNECTIONS: "1"
  MT5_POOL_MAX_CONNECTIONS: "1"

# --- mt-manager-api-admin ---
env:
  MT5_SERVICE_MODE: "admin"
  GRPC_PORT: "50051"
  MT5_PUMPING_MODE: "none"
  MT5_POOL_MIN_CONNECTIONS: "10"
  MT5_POOL_MAX_CONNECTIONS: "20"

# --- mt-manager-api-monitoring ---
env:
  MT5_SERVICE_MODE: "monitoring"
  GRPC_PORT: "50051"
  MT5_PUMPING_MODE: "none"
  MT5_POOL_MIN_CONNECTIONS: "5"
  MT5_POOL_MAX_CONNECTIONS: "10"

# --- mt-manager-api-config ---
env:
  MT5_SERVICE_MODE: "config"
  GRPC_PORT: "50051"
  MT5_PUMPING_MODE: "none"
  MT5_POOL_MIN_CONNECTIONS: "5"
  MT5_POOL_MAX_CONNECTIONS: "10"

# --- mt-manager-api-reports ---
env:
  MT5_SERVICE_MODE: "reports"
  GRPC_PORT: "50051"
  MT5_PUMPING_MODE: "none"
  MT5_POOL_MIN_CONNECTIONS: "5"
  MT5_POOL_MAX_CONNECTIONS: "10"
```

### MT5 连接限制与多 Manager 账号

MT5 服务器对 Manager API 连接有以下限制：
- **单 Manager 账号最大连接数**: 由 MT5 License 决定
- **Access Server 负载限制**: 每个 Access Server 有并发连接上限
- **网络超时**: 默认 30 秒无活动会断开

**生产环境建议 — 多 Manager 账号**：

为不同服务创建独立的 Manager 账号，隔离连接配额：

| Manager 账号 | 用途 | 服务 |
|---|---|---|
| `manager_cache_api` | 查询服务专用 | mt-manager-api-cache, mt-manager-api-common |
| `manager_trade_api` | 交易服务专用 | mt-manager-api-trade, mt-manager-api-trade-async |
| `manager_notification` | 通知服务专用 | mt-manager-api-notice, mt-manager-api-notice-config |
| `admin` | 管理服务专用 | mt-manager-api-admin, mt-manager-api-config, mt-manager-api-monitoring, mt-manager-api-reports |

### 连接池健康检查与自动重连

- 初始化重试: 3 次，指数退避
- 健康检查间隔: 30 秒
- 连续失败阈值: 3 次后停止重试

### AWS ALB gRPC 路由配置

ALB 支持 gRPC 协议路由，通过 **path-based routing** 将请求路由到不同 Target Group：

```yaml
# ALB Listener Rule 示例
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: mt5-gateway
  annotations:
    alb.ingress.kubernetes.io/scheme: internal
    alb.ingress.kubernetes.io/target-type: ip
    alb.ingress.kubernetes.io/backend-protocol-version: GRPC
    alb.ingress.kubernetes.io/listen-ports: '[{"HTTPS": 443}]'
    alb.ingress.kubernetes.io/healthcheck-protocol: HTTP
    alb.ingress.kubernetes.io/healthcheck-path: /grpc.health.v1.Health/Check
spec:
  ingressClassName: alb
  rules:
  - host: mt5-gateway.internal
    http:
      paths:
      # --- Query (Redis 缓存) ---
      - path: /mt5.MT5Manager/GetUser
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetAccount
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetAllAccounts
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetPositions
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetUsersFromGroup
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetUsersTotal
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetSymbol
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetAllSymbols
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetAllGroups
        pathType: Exact
        backend: { service: { name: mt-manager-api-cache, port: { number: 50051 } } }

      # --- Query (直连历史) ---
      - path: /mt5.MT5Manager/GetAllOrders
        pathType: Exact
        backend: { service: { name: mt-manager-api-common, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetOrder
        pathType: Exact
        backend: { service: { name: mt-manager-api-common, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetDeals
        pathType: Exact
        backend: { service: { name: mt-manager-api-common, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetAllRequests
        pathType: Exact
        backend: { service: { name: mt-manager-api-common, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetRequest
        pathType: Exact
        backend: { service: { name: mt-manager-api-common, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/TotalRequest
        pathType: Exact
        backend: { service: { name: mt-manager-api-common, port: { number: 50051 } } }

      # --- Trade ---
      - path: /mt5.MT5Manager/SendOrder
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/UpdateOrder
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/DeleteOrder
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/ClosePosition
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/Deposit
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/Withdraw
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/CreditDeposit
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/CreditWithdraw
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/RequestFirst
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/RequestLock
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/RequestConfirm
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/RequestSend
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade, port: { number: 50051 } } }

      # --- Async Trade ---
      - path: /mt5.MT5Manager/BatchClosePositions
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade-async, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/BatchSendOrders
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade-async, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/BatchDeleteOrders
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade-async, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/CopyTrade
        pathType: Exact
        backend: { service: { name: mt-manager-api-trade-async, port: { number: 50051 } } }

      # --- Notification (订单) ---
      - path: /mt5.MT5Manager/SubscribeOrderNotifications
        pathType: Exact
        backend: { service: { name: mt-manager-api-notice, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/SubscribeDealNotifications
        pathType: Exact
        backend: { service: { name: mt-manager-api-notice, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/SubscribePositionNotifications
        pathType: Exact
        backend: { service: { name: mt-manager-api-notice, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/SubscribeMarginCallNotifications
        pathType: Exact
        backend: { service: { name: mt-manager-api-notice, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/StreamEvents
        pathType: Exact
        backend: { service: { name: mt-manager-api-notice, port: { number: 50051 } } }

      # --- Notification (配置) ---
      - path: /mt5.MT5Manager/SubscribeConfigNotifications
        pathType: Exact
        backend: { service: { name: mt-manager-api-notice-config, port: { number: 50051 } } }

      # --- Quotes ---
      - path: /mt5.MT5Manager/SubscribeQuotes
        pathType: Exact
        backend: { service: { name: mt-manager-api-quotes-kline, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetTicks
        pathType: Exact
        backend: { service: { name: mt-manager-api-quotes-kline, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetKlines
        pathType: Exact
        backend: { service: { name: mt-manager-api-quotes-kline, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetHistoryKlines
        pathType: Exact
        backend: { service: { name: mt-manager-api-quotes-kline, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetLatestQuote
        pathType: Exact
        backend: { service: { name: mt-manager-api-quotes-kline, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetLatestQuotes
        pathType: Exact
        backend: { service: { name: mt-manager-api-quotes-kline, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetTickStat
        pathType: Exact
        backend: { service: { name: mt-manager-api-quotes-kline, port: { number: 50051 } } }

      # --- Admin ---
      - path: /mt5.MT5Manager/AddUser
        pathType: Exact
        backend: { service: { name: mt-manager-api-admin, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/UpdateUser
        pathType: Exact
        backend: { service: { name: mt-manager-api-admin, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/CreateOrUpdateSymbol
        pathType: Exact
        backend: { service: { name: mt-manager-api-admin, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/DeleteSymbol
        pathType: Exact
        backend: { service: { name: mt-manager-api-admin, port: { number: 50051 } } }

      # --- Monitoring ---
      - path: /mt5.MT5Manager/HealthCheck
        pathType: Exact
        backend: { service: { name: mt-manager-api-monitoring, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetServerTime
        pathType: Exact
        backend: { service: { name: mt-manager-api-monitoring, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetOnlineUsers
        pathType: Exact
        backend: { service: { name: mt-manager-api-monitoring, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetSystemMetrics
        pathType: Exact
        backend: { service: { name: mt-manager-api-monitoring, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetConnectionPoolStats
        pathType: Exact
        backend: { service: { name: mt-manager-api-monitoring, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetSubscriberStats
        pathType: Exact
        backend: { service: { name: mt-manager-api-monitoring, port: { number: 50051 } } }

      # --- Config ---
      - path: /mt5.MT5Manager/GetServerConfig
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/UpdateServerConfig
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetHolidays
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/AddHoliday
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/DeleteHoliday
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetRoutes
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/UpdateRoute
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetDataSources
        pathType: Exact
        backend: { service: { name: mt-manager-api-config, port: { number: 50051 } } }

      # --- Reports ---
      - path: /mt5.MT5Manager/GetAccountSummary
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetCurrencySummary
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetDailyReport
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GenerateReport
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetSpreadConfig
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/UpdateSpread
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetJournalLogs
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
      - path: /mt5.MT5Manager/GetMarketSummary
        pathType: Exact
        backend: { service: { name: mt-manager-api-reports, port: { number: 50051 } } }
```

### K8s Service（各后端统一端口 50051）

```yaml
# 所有后端服务使用相同端口，通过 ALB path routing 区分
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-cache
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-cache }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-common
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-common }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-trade
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-trade }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-trade-async
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-trade-async }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-notice
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-notice }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-notice-config
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-notice-config }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-quotes-kline
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-quotes-kline }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-admin
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-admin }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-monitoring
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-monitoring }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-config
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-config }
---
apiVersion: v1
kind: Service
metadata:
  name: mt-manager-api-reports
spec:
  type: ClusterIP
  ports: [{ port: 50051, targetPort: 50051, protocol: TCP, name: grpc }]
  selector: { app: mt-manager-api-reports }
```

---

## 实施步骤

### Phase 1: Python 服务端验证

1. 验证 `server.py` 现有 `MT5_SERVICE_MODE` 支持所有 10 种模式
2. 补充 `MT5_PUMPING_MODE` 环境变量控制 pump 类型（full/orders/users/symbols/none）
3. `MT5_POOL_MIN_CONNECTIONS` / `MT5_POOL_MAX_CONNECTIONS` 连接池配置
4. `MT5_PUMPING_ENABLED` 显式控制 pumping 启用/禁用（不再自动覆盖）
5. `MT5_METHODS_SUBSET` 方法级白名单过滤，确保同一 SERVICE_MODE 的不同部署只暴露对应方法
6. 本地测试：单独启动各 SERVICE_MODE 实例，验证只注册对应 RPCs

### Phase 2: K8s 部署 + ALB

1. 创建 11 个 K8s Deployment（使用同一镜像，不同环境变量）
2. 创建 11 个 K8s Service（ClusterIP，端口 50051）
3. 创建 ALB Ingress，配置 gRPC path-based routing（70 条规则）
4. 配置健康检查：`/grpc.health.v1.Health/Check`

### Phase 3: 灰度切换

1. Go 客户端环境变量从 `MT5_GRPC_ADDR: "mt5-manager:49393"` 切换到 `MT5_GRPC_ADDR: "mt5-gateway.internal:443"`
2. 逐服务验证：先验证 query/monitoring，再验证 trade/notification
3. 流量监控：确保 ALB 路由正确，无 404/unimplemented 错误
4. 确认稳定后下线旧单体部署

### Phase 4: 多 Manager 账号

1. 在 MT5 创建独立 Manager 账号（manager_cache_api, manager_trade_api, manager_notification, admin）
2. 各服务配置对应 Manager 账号
3. 验证连接数和权限隔离

---

## 注意事项

1. **Pumping 不能水平扩展** — MT5 pump 连接有状态，2 副本做主备（leader election），非负载均衡
2. **AdminAPI 单例** — MT5 限制 admin 操作只能有一个并发连接，内部用 30s 锁保护
3. **StreamEvents 归属** — `StreamEvents` 在 proto 是 NotificationService 的方法，实际归 mt-manager-api-notice 服务
4. **Redis 缓存** — mt-manager-api-cache 和 mt-manager-api-quotes-kline 都需要 Redis（cache 做读缓存，quotes-kline 做 K 线持久化）
5. **Go 客户端零改动** — 统一 ALB 网关，Go 代码和 proto 定义都不需要修改
6. **ALB gRPC 路由** — AWS ALB 原生支持 gRPC path routing，path = `/package.Service/Method`
7. **同一镜像** — 所有 11 个 deployment 使用同一 Docker 镜像，仅通过环境变量区分行为
8. **MT5 连接配额** — 通过多 Manager 账号隔离连接配额，避免某一服务连接泄漏影响其他服务
9. **Notification 拆为两个** — 订单通知和配置通知需要不同 PUMP_MODE，必须分开部署，通过 `MT5_METHODS_SUBSET` 确保方法级隔离
10. **ALB 限制** — AWS ALB 单 listener 最多 100 条 rules，70 条 RPC path 在限制内
11. **方法级隔离** — `MT5_METHODS_SUBSET` 环境变量支持方法白名单，非白名单方法返回 UNIMPLEMENTED，ALB routing 不再是唯一隔离机制
12. **cache 缓存策略** — mt-manager-api-cache 的 GetUser/GetAccount/GetPositions 使用 Redis Cache → Pool 直连，不使用 Pumping 缓存（方法已通过 `@with_pool_connection` 装饰器获取连接，pumping 读取不节省连接）
13. **MT5_PUMPING_ENABLED** — 显式设置为 `false` 时不会被自动覆盖，mt-manager-api-common 不会意外启用 pumping
