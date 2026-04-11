# MT Manager

MetaTrader Manager API 服务，包含 MT4 和 MT5 的 gRPC 封装。

## 子模块

| 目录 | 说明 |
|------|------|
| `mt4-manager-api/` | MT4 Manager DLL 的 Python gRPC 封装 |
| `mt5-manager-api/` | MT5 Manager API 的 Python gRPC 封装 |

## 功能

- **用户管理** - 创建/更新用户、密码管理
- **资金操作** - 充值、提现、信用操作
- **交易功能** - 开仓、平仓、修改订单
- **查询服务** - 用户、账户、持仓、订单、行情
- **品种管理** - 创建/更新/删除交易品种

## 技术栈

- Python + gRPC
- 连接池 + Redis 缓存
- Prometheus 监控 + OpenTelemetry 链路追踪
- 多种认证模式 (JWT / ApiKey+HMAC / 内部令牌)
- Wine 容器运行 (用于 Windows DLL 调用)
