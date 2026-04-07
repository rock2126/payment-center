# MT5 Manager gRPC 测试文档

## 远程服务地址

**开发环境 (develop 分支)**:

- **外部访问** (通过 AWS ELB):
  - Host: `mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com`
  - Port: `9001`
  - 用途: grpcurl 测试、外部系统调用

- **内部服务调用** (K8s 集群内):
  - Host: `mt-manager-api.metatrader-api.svc.cluster.local`
  - Port: `9001`
  - 用途: 其他微服务内部调用

- 协议: gRPC (plaintext, 不使用 TLS)
- 连接的 MT5 服务器: 开发用 MT5 测试服务器

## grpcurl 测试命令

### 1. 列出所有可用服务

```bash
grpcurl -plaintext mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 list
```

**输出**:

```
grpc.reflection.v1alpha.ServerReflection
mt5.MT5Manager
```

### 2. 列出 MT5Manager 的所有方法

```bash
grpcurl -plaintext mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 list mt5.MT5Manager
```

**输出**:

```
mt5.MT5Manager.AddUser
mt5.MT5Manager.ClosePosition
mt5.MT5Manager.CreateOrUpdateSymbol
mt5.MT5Manager.CreditDeposit
mt5.MT5Manager.CreditWithdraw
mt5.MT5Manager.DeleteOrder
mt5.MT5Manager.DeleteSymbol
mt5.MT5Manager.Deposit
mt5.MT5Manager.GetAccount
mt5.MT5Manager.GetAllAccounts
mt5.MT5Manager.GetAllOrders
mt5.MT5Manager.GetAllRequests
mt5.MT5Manager.GetAllSymbols
mt5.MT5Manager.GetDeals
mt5.MT5Manager.GetOrder
mt5.MT5Manager.GetPositions
mt5.MT5Manager.GetRequest
mt5.MT5Manager.GetSymbol
mt5.MT5Manager.GetTicks
mt5.MT5Manager.GetUser
mt5.MT5Manager.GetUsersFromGroup
mt5.MT5Manager.GetUsersTotal
mt5.MT5Manager.RequestConfirm
mt5.MT5Manager.RequestFirst
mt5.MT5Manager.RequestLock
mt5.MT5Manager.RequestSend
mt5.MT5Manager.SendOrder
mt5.MT5Manager.StreamEvents
mt5.MT5Manager.TotalRequest
mt5.MT5Manager.UpdateOrder
mt5.MT5Manager.UpdateUser
mt5.MT5Manager.Withdraw
```

### 3. 查看消息定义

```bash
# 查看请求消息
grpcurl -plaintext mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 describe mt5.GetDealsRequest

# 查看响应消息
grpcurl -plaintext mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 describe mt5.GetDealsResponse

# 查看 MTDeal 结构
grpcurl -plaintext mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 describe mt5.MTDeal
```

**MTDeal 消息结构**:

```protobuf
message MTDeal {
  int64 deal = 1;
  int64 order = 2;
  int64 login = 3;
  string symbol = 4;
  int64 time = 5;
  int64 time_msc = 6;
  string action = 7;
  string entry = 8;
  double volume = 9;
  double price = 10;
  double profit = 11;
  double storage = 12;
  double commission = 13;
  double fee = 14;
  int32 digits = 15;
  int32 digits_currency = 16;
  double contract_size = 17;
  double rate_profit = 18;
  double rate_margin = 19;
  int64 expert_id = 20;
  int64 position_id = 21;
  string comment = 22;
  string external_id = 23;
  double price_position = 24;
  double volume_closed = 25;
  double tick_value = 26;
  double tick_size = 27;
  int64 flags = 28;
  int64 reason = 29;
  string gateway = 30;
  double price_gateway = 31;
  int64 dealer = 32;
  double price_sl = 33;
  double price_tp = 34;
  double volume_ext = 35;
  double volume_closed_ext = 36;
  double value = 37;
  double market_bid = 38;
  double market_ask = 39;
  double market_last = 40;
  double profit_raw = 41;
  string print = 42;
}
```

## 测试示例

### GetAccount - 获取账户信息

```bash
grpcurl -plaintext -d '{"login": 1000, "force_request": false}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetAccount
```

**参数说明**:

- `login`: 账户登录号
- `force_request`: 是否强制从 MT5 服务器请求（false=使用缓存，true=实时请求）

**响应示例**:

```json
{
  "retCode": "0",
  "retMsg": "success",
  "timeNow": "1769086000",
  "result": {
    "login": "1000",
    "group": "demo\\demo",
    "balance": 10000.00,
    "credit": 0.00,
    "equity": 10000.00,
    "margin": 0.00,
    "marginFree": 10000.00,
    "marginLevel": 0.00
  }
}
```

### GetUser - 获取用户信息

```bash
grpcurl -plaintext -d '{"login": 1000}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetUser
```

**响应示例**:

```json
{
  "ret_msg": "获取成功",
  "time_now": "1768653427",
  "result": {
    "login": "1000",
    "group": "managers\\administrators",
    "balance": 15500,
    "name": "First Admin",
    "first_name": "First Admin",
    "leverage": 1,
    "rights": "2403",
    "comment": "automatically generated on startup",
    "registration": "1762489091",
    "credit": 4100
  }
}
```

### GetDeals - 获取成交记录

```bash
grpcurl -plaintext -d '{"login": 100000, "from": 0, "to": 9999999999}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetDeals
```

**响应示例**:

```json
{
  "ret_msg": "获取成功",
  "time_now": "1768653434",
  "result": {}
}
```

### GetPositions - 获取持仓

```bash
grpcurl -plaintext -d '{"login": 100000}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetPositions
```

### GetAccount - 获取账户信息

```bash
grpcurl -plaintext -d '{"login": 100000}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetAccount
```

### StreamEvents - 实时事件流 (流式 RPC)

```bash
grpcurl -plaintext -d '{}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/StreamEvents
```

## Admin API 测试示例

Admin API 用于管理用户、资金和品种。以下测试命令已验证通过。

### Deposit - 充值/入金

```bash
grpcurl -plaintext -d '{"login": 90273327, "amount": 0.01, "comment": "test deposit from grpcurl"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/Deposit
```

**响应示例**:

```json
{
  "ret_msg": "deposit success",
  "time_now": "1768817341",
  "result": {
    "login": "90273327"
  }
}
```

### Withdraw - 提现/出金

```bash
grpcurl -plaintext -d '{"login": 90273327, "amount": 0.01, "comment": "test withdraw from grpcurl"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/Withdraw
```

**响应示例**:

```json
{
  "ret_msg": "withdraw success",
  "time_now": "1768817352",
  "result": {
    "login": "90273327"
  }
}
```

### CreditDeposit - 信用入金

```bash
grpcurl -plaintext -d '{"login": 90273327, "amount": 100, "comment": "test credit deposit"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/CreditDeposit
```

**响应示例**:

```json
{
  "ret_msg": "credit deposit success",
  "time_now": "1768817359",
  "result": {
    "login": "90273327"
  }
}
```

### CreditWithdraw - 信用出金

```bash
grpcurl -plaintext -d '{"login": 90273327, "amount": 50, "comment": "test credit withdraw"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/CreditWithdraw
```

**响应示例**:

```json
{
  "ret_msg": "credit withdraw success",
  "time_now": "1768817368",
  "result": {
    "login": "90273327"
  }
}
```

### UpdateUser - 更新用户信息

```bash
grpcurl -plaintext -d '{"login": 90273327, "comment": "updated by grpcurl test"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/UpdateUser
```

**响应示例**:

```json
{
  "ret_msg": "更新成功",
  "time_now": "1768817426",
  "result": {
    "login": "90273327",
    "group": "managers\\administrators",
    "name": "Test User Test User",
    "first_name": "Test User",
    "last_name": "Test User",
    "leverage": 100,
    "rights": "355",
    "comment": "updated by grpcurl test",
    "registration": "1767976928",
    "credit": 50
  }
}
```

### CreateOrUpdateSymbol - 创建或更新品种 (AdminAPI)

> ⚠️ 此方法使用 MT5 AdminAPI，需要有 Admin 权限的账户。

```bash
grpcurl -plaintext -d '{
  "symbol": {
    "symbol": "TESTBTC",
    "description": "Test Bitcoin",
    "currency_base": "BTC",
    "currency_profit": "USD",
    "currency_margin": "USD",
    "digits": 2,
    "point": 0.01,
    "contract_size": 1,
    "volume_min": 0.01,
    "volume_max": 100,
    "volume_step": 0.01
  }
}' mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/CreateOrUpdateSymbol
```

**响应示例**:

```json
{
  "ret_msg": "更新成功",
  "time_now": "1768817479",
  "result": {
    "symbol": "TESTBTC",
    "description": "Test Bitcoin",
    "currency_base": "BTC",
    "currency_profit": "USD",
    "currency_margin": "USD",
    "digits": 2,
    "point": 0.01,
    "contract_size": 1,
    "volume_min": 0.01,
    "volume_max": 100,
    "volume_step": 0.01
  }
}
```

### DeleteSymbol - 删除品种 (AdminAPI)

> ⚠️ 此方法使用 MT5 AdminAPI，需要有 Admin 权限的账户。

```bash
grpcurl -plaintext -d '{"symbol": "TESTBTC"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/DeleteSymbol
```

**响应示例**:

```json
{
  "ret_msg": "删除成功",
  "time_now": "1768817486"
}
```

### Admin API 测试状态汇总

| 方法 | 状态 | 说明 |
|------|------|------|
| Deposit | ✅ 成功 | 入金 0.01 |
| Withdraw | ✅ 成功 | 出金 0.01 |
| CreditDeposit | ✅ 成功 | 信用入金 100 |
| CreditWithdraw | ✅ 成功 | 信用出金 50 |
| UpdateUser | ✅ 成功 | 更新用户评论 |
| CreateOrUpdateSymbol | ✅ 成功 | 创建 TESTBTC 品种（AdminAPI）|
| DeleteSymbol | ✅ 成功 | 删除 TESTBTC 品种（AdminAPI）|

## 使用本地 Proto 定义测试

如果远程服务不支持 gRPC reflection，可以使用本地 proto 文件：

```bash
cd /Users/jong-un/bifu-projects/mt5_manager

grpcurl -plaintext \
  -import-path ./proto \
  -proto mt5_manager.proto \
  -d '{"login": 1000}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetUser
```

## 常用账户信息

- **Manager Login**: 1000 (管理员账户)
- **测试用户**: 100000+ (根据实际创建的账户)

## 故障排查

### 连接失败

```bash
# 检查端口是否可达
telnet mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com 9001

# 或使用 nc
nc -zv mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com 9001
```

### 查看服务日志

通过 Grafana Loki 查看日志:

- URL: <https://grafana.dev.decodebackoffice.com/explore>
- Datasource: VictoriaLogs
- Label: `{service="mt5-manager-api"}`

### 检查 Prometheus 指标

```bash
curl http://mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9090/metrics
```

## 相关文档

- Proto 定义: `../../proto/mt5_manager.proto`
- Python 测试: `test_e2e_grpc.py`
- 服务实现: `../services/query_service.py`, `../services/trade_service.py`

---

## 🧪 测试套件使用指南

本项目使用 **uv** 进行 Python 环境和依赖管理，测试套件包含单元测试、集成测试、E2E 测试、模糊测试和压力测试。

### 前置要求

1. **安装 uv** (如果尚未安装):

   ```bash
   curl -LsSf https://astral.sh/uv/install.sh | sh
   ```

2. **创建虚拟环境** (Python 3.13):

   ```bash
   cd tests
   uv venv .venv --python 3.13
   source .venv/bin/activate  # macOS/Linux
   # 或 .venv\Scripts\activate  # Windows
   ```

3. **安装测试依赖**:

   ```bash
   uv pip install -r requirements-test.txt
   ```

4. **生成 Protobuf 代码** (首次运行或 proto 更新后):

   ```bash
   cd ..  # 回到 mt5_manager 根目录
   python generate_grpc.py
   ```

### 快速开始

#### 运行所有单元测试

```bash
cd tests
source .venv/bin/activate
python -m pytest unit/ -v
```

#### 运行带覆盖率的测试

```bash
python -m pytest unit/ --cov=../server --cov-report=html
# 覆盖率报告: reports/coverage/index.html
```

#### 运行集成测试 (需要 Redis)

```bash
# 确保 Redis 运行在 localhost:6379
RUN_INTEGRATION=true python -m pytest integration/ -v
```

#### 运行 E2E 测试 (连接远程 MT5 服务)

```bash
# 使用默认远程服务器
python -m pytest e2e/ -v

# 指定自定义服务器
MT5_HOST=localhost MT5_PORT=9001 python -m pytest e2e/ -v
```

#### 运行模糊测试

```bash
python -m pytest fuzz/ -v --hypothesis-show-statistics
```

#### 运行压力测试

```bash
# pytest 压力测试
python -m pytest stress/ -v -s

# Locust 负载测试 (Web UI)
cd stress
locust -f locustfile.py --host=mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001
# 打开浏览器访问: http://localhost:8089

# Locust 无 UI 模式
locust -f locustfile.py \
  --host=mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  --headless \
  --users 100 \
  --spawn-rate 10 \
  --run-time 60s \
  --csv=../reports/locust/results \
  --html=../reports/locust/report.html
```

### 测试目录结构

```
tests/
├── unit/               # 单元测试 (Mock 依赖)
│   ├── test_cache.py
│   ├── test_auth.py
│   ├── test_connection_pool.py
│   └── services/       # 各服务单元测试
├── integration/        # 集成测试 (真实依赖: Redis/MQ)
│   ├── test_redis_integration.py
│   ├── test_mq_integration.py
│   └── test_websocket_client.py
├── e2e/               # 端到端测试 (完整流程)
│   ├── test_e2e_grpc.py
│   ├── test_monitoring_quotes.py
│   └── test_config_reports.py
├── fuzz/              # 模糊测试 (边界条件)
│   └── test_fuzz_grpc_inputs.py
└── stress/            # 压力测试 (性能基准)
    ├── test_load_grpc.py
    └── locustfile.py
```

### 常用命令速查

| 命令 | 说明 |
|------|------|
| `pytest unit/ -v` | 运行单元测试 |
| `pytest unit/test_cache.py -v` | 运行单个测试文件 |
| `pytest -k test_get_user` | 运行匹配关键字的测试 |
| `pytest -m e2e` | 运行带 `@pytest.mark.e2e` 标记的测试 |
| `pytest -x` | 第一个失败就停止 |
| `pytest --tb=short` | 简短的 traceback |
| `pytest --lf` | 只运行上次失败的测试 |
| `pytest --maxfail=2` | 失败 2 次后停止 |
| `pytest -n auto` | 并行运行 (需安装 pytest-xdist) |

### 环境变量配置

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `MT5_HOST` | `mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com` | MT5 gRPC 服务器地址 (外部访问) |
| `MT5_PORT` | `9001` | MT5 gRPC 端口 |
| `REDIS_HOST` | `localhost` | Redis 服务器地址 |
| `REDIS_PORT` | `6379` | Redis 端口 |
| `RUN_INTEGRATION` | `false` | 是否运行集成测试 |
| `MT5_AVAILABLE` | `false` | 是否有可用的 MT5 服务器 |

### CI/CD 集成

测试套件已集成到 GitHub Actions:

- **Workflow**: [`.github/workflows/test.yml`](../.github/workflows/test.yml)
- **触发条件**: push/PR 到 `server/`, `tests/`, `proto/` 目录
- **自动任务**:
  - ✅ 单元测试 + 覆盖率上传 (Codecov)
  - ✅ 集成测试 (启动 Redis service)
  - ✅ E2E 测试 (main/develop 分支)
  - 🔧 模糊测试 (手动触发)
  - 🔢 压力测试 (手动触发)

**手动触发测试**:

- 在 GitHub Actions 页面选择 "Test Suite" workflow
- 点击 "Run workflow"
- 选择测试类型: `all`, `unit`, `integration`, `e2e`, `stress`

### 故障排查

#### 依赖安装失败

```bash
# 清理缓存重新安装
rm -rf .venv
uv venv .venv --python 3.13
source .venv/bin/activate
uv pip install --upgrade pip
uv pip install -r requirements-test.txt
```

#### Protobuf 导入错误

```bash
# 重新生成 pb2 文件
cd /Users/jong-un/bifu-projects/mt5_manager
python generate_grpc.py
```

#### 连接远程服务失败

```bash
# 测试网络连接
nc -zv mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com 9001

# 使用 grpcurl 测试
grpcurl -plaintext \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  list
```

#### Redis 连接失败

```bash
# 启动本地 Redis (Docker)
docker run -d -p 6379:6379 redis:7-alpine

# 或使用 brew (macOS)
brew install redis
redis-server
```

### 更多信息

- 🆕 **新服务测试**: 见下方"新服务测试指南"章节
- 🔧 **pytest 配置**: [`pytest.ini`](pytest.ini)
- 🧩 **fixtures**: [`conftest.py`](conftest.py)

---

## 新服务测试指南

### AsyncTradeService（异步交易服务）

#### BatchClosePositions - 批量平仓

```bash
# 批量平仓多个持仓
grpcurl -d '{
  "user_id": 110001,
  "positions": [12345, 12346, 12347]
}' -plaintext mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5_manager.MT5Manager/BatchClosePositions
```

**响应示例**:

```json
{
  "ret_code": 0,
  "ret_msg": "批量平仓完成: 成功2, 失败1",
  "time_now": 1705567890123,
  "results": [
    {
      "position_id": 12345,
      "success": true,
      "ret_code": 0,
      "ret_msg": "平仓请求已发送"
    },
    {
      "position_id": 12346,
      "success": true,
      "ret_code": 0,
      "ret_msg": "平仓请求已发送"
    },
    {
      "position_id": 12347,
      "success": false,
      "ret_code": 10004,
      "ret_msg": "Position not found"
    }
  ],
  "summary": {
    "total": 3,
    "success": 2,
    "failed": 1
  }
}
```

#### CopyTrade - 跟随开平仓（跟单）

```bash
# 跟随主账户的交易
grpcurl -d '{
  "master_account": 110001,
  "follower_accounts": [110002, 110003, 110004],
  "symbol": "EURUSD",
  "action": 2,
  "order_type": 0,
  "volume": 1.0,
  "ratio": 0.5,
  "price": 1.0850
}' -plaintext mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5_manager.MT5Manager/CopyTrade
```

**响应示例**:

```json
{
  "ret_code": 0,
  "ret_msg": "跟单完成: 成功3, 失败0",
  "time_now": 1705567890123,
  "results": [
    {
      "follower_account": 110002,
      "success": true,
      "ret_code": 0,
      "ret_msg": "跟单请求已发送"
    },
    {
      "follower_account": 110003,
      "success": true,
      "ret_code": 0,
      "ret_msg": "跟单请求已发送"
    },
    {
      "follower_account": 110004,
      "success": true,
      "ret_code": 0,
      "ret_msg": "跟单请求已发送"
    }
  ],
  "summary": {
    "total": 3,
    "success": 3,
    "failed": 0
  }
}
```

---

### NotificationService（通知服务）

#### SubscribeOrderNotifications - 订阅订单通知

```bash
# 订阅实时订单通知（流式响应）
grpcurl -plaintext -d '{"login": 0}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/SubscribeOrderNotifications
```

**流式响应**:

```json
// 第一条：订阅确认
{
  "notification_type": "SUBSCRIBED",
  "timestamp": 1705567890123,
  "message": "订阅成功"
}

// 后续：实时订单事件
{
  "notification_type": "ORDER_CREATED",
  "timestamp": 1705567891234,
  "order_id": 12345,
  "user_id": 110001,
  "symbol": "EURUSD",
  "message": "订单已创建"
}

{
  "notification_type": "ORDER_FILLED",
  "timestamp": 1705567892345,
  "order_id": 12345,
  "user_id": 110001,
  "symbol": "EURUSD",
  "message": "订单已成交"
}
```

#### SubscribeConfigNotifications - 订阅配置通知

```bash
# 订阅账户、组、产品配置变更通知
grpcurl -plaintext -d '{"config_types": ["symbol", "group"]}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/SubscribeConfigNotifications
```

#### SubscribeQuotes - 订阅行情通知

```bash
# 订阅多个交易品种的实时报价（流式响应）
grpcurl -plaintext -d '{"symbols": ["EURUSD", "GBPUSD", "USDJPY"]}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/SubscribeQuotes
```

**流式响应示例**:

```json
{
  "timestamp": "1768980400",
  "quotes": [
    {
      "symbol": "EURUSD",
      "bid": 1.0850,
      "ask": 1.0852,
      "time": "1768980400"
    }
  ]
}
```

---

### QuotesService（行情服务）

#### GetKlines - 获取 K 线数据

```bash
# 获取 1 分钟 K 线（最近 100 条）
grpcurl -plaintext -d '{"symbol": "EURUSD", "interval": "1m", "limit": 100}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetKlines

# 获取日 K 线（最近 1 条）
grpcurl -plaintext -d '{"symbol": "EURUSD", "interval": "1d", "limit": 1}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetKlines
```

**支持的时间周期**:

- `M1`: 1 分钟
- `M5`: 5 分钟
- `M15`: 15 分钟
- `H1`: 1 小时
- `D1`: 1 天

**响应示例**:

```json
{
  "ret_code": 0,
  "ret_msg": "获取成功: 100 条 K 线",
  "time_now": 1705567890123,
  "klines": [
    {
      "timestamp": 1705567800,
      "open": 1.0850,
      "high": 1.0855,
      "low": 1.0848,
      "close": 1.0852,
      "volume": 1500,
      "tick_count": 245
    },
    {
      "timestamp": 1705567860,
      "open": 1.0852,
      "high": 1.0858,
      "low": 1.0851,
      "close": 1.0856,
      "volume": 1800,
      "tick_count": 289
    }
  ]
}
```

#### GetLatestQuote - 获取最新报价

```bash
# 获取最新买卖价
grpcurl -plaintext -d '{"symbol": "EURUSD"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetLatestQuote
```

**响应示例**:

```json
{
  "ret_code": 0,
  "ret_msg": "获取成功",
  "time_now": 1705567890123,
  "quote": {
    "symbol": "EURUSD",
    "bid": 1.0850,
    "ask": 1.0852,
    "timestamp": 1705567890
  }
}
```

#### GetTicks - 获取 Tick 数据

```bash
# 获取最近 5 条 Tick 数据
grpcurl -plaintext -d '{"symbol": "EURUSD", "limit": 5}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetTicks
```

**响应示例**:

```json
{
  "ret_msg": "获取成功: 5 条 Tick",
  "time_now": "1768980329",
  "result": {
    "ticks": [
      {
        "time": 1768980320,
        "bid": 1.0850,
        "ask": 1.0852,
        "last": 0,
        "volume": 0
      }
    ]
  }
}
```

> ⚠️ **注意**: Tick 数据需要 Pumping 模式启动并订阅 symbols 后才有数据。如果返回 0 条 Tick，请确认服务已启动 Pumping。

#### GetAllSymbols - 获取所有交易品种

```bash
# 获取所有可交易品种
grpcurl -plaintext \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetAllSymbols
```

**响应示例**:

```json
{
  "ret_msg": "获取成功",
  "time_now": "1768980398",
  "result": {
    "data": [
      {
        "symbol": "EURUSD",
        "description": "Euro vs US Dollar",
        "currency_base": "EUR",
        "currency_profit": "USD",
        "currency_margin": "EUR",
        "digits": 5,
        "point": 1e-05,
        "contract_size": 100000,
        "volume_min": 0.01,
        "volume_max": 100,
        "volume_step": 0.01,
        "margin_initial": 100000,
        "trade_mode": true
      }
    ],
    "total": 312
  }
}
```

**品种分类统计 (312 个)**:

| 类别 | 品种示例 | 数量约 |
|------|----------|--------|
| **外汇主流** | EURUSD, GBPUSD, USDJPY, AUDUSD | ~80 |
| **外汇变体** | .PRO (专业), .a (标准), .c (美分) | ~120 |
| **加密货币** | BTCUSD, ETHUSD, ADAUSD, BNBUSD, XRPUSD | ~20 |
| **美股** | AAPL.NAS, TSLA.NAS, NVDA.NAS, AMZN.NAS, GOOG.NAS | ~20 |
| **指数** | NAS100, SPX500, DAX40, FTSE100, JP225, HK50 | ~20 |
| **贵金属** | XAUUSD, XAGUSD, XPTUSD, XPDUSD | ~15 |
| **原油** | USOIL, UKOIL | ~6 |

<details>
<summary>点击展开完整品种列表</summary>

```
AAPL.NAS, ADAUSD, ADAUSD.c, AMZN.NAS, AUDCAD, AUDCAD.PRO, AUDCAD.a, AUDCAD.c,
AUDCHF, AUDCHF.PRO, AUDCHF.a, AUDCHF.c, AUDJPY, AUDJPY.PRO, AUDJPY.a, AUDJPY.c,
AUDNZD, AUDNZD.PRO, AUDNZD.a, AUDNZD.c, AUDSGD, AUDSGD.PRO, AUDSGD.a, AUDSGD.c,
AUDUSD, AUDUSD.PRO, AUDUSD.a, AUDUSD.c, AUS200, AUS200.a, AUS200.c, AVGO.NAS,
BCHUSD, BCHUSD.c, BNBUSD, BNBUSD.c, BRKB.NYS, BTCUSD, BTCUSD.c, CADCHF,
CADCHF.PRO, CADCHF.a, CADCHF.c, CADJPY, CADJPY.PRO, CADJPY.a, CADJPY.c,
CADSGD, CADSGD.PRO, CADSGD.a, CADSGD.c, CHFJPY, CHFJPY.PRO, CHFJPY.a, CHFJPY.c,
CHFSGD, CHFSGD.PRO, CHFSGD.a, CHFSGD.c, CNA50, COST.NAS, DAX40, DAX40.a, DAX40.c,
DOGEUSD, DOGEUSD.c, DOTUSD, DOTUSD.c, DOWJ30, DOWJ30.a, DOWJ30.c, DXY, ES35,
ETHUSD, ETHUSD.c, EURAUD, EURAUD.PRO, EURAUD.a, EURAUD.c, EURCAD, EURCAD.PRO,
EURCAD.a, EURCAD.c, EURCHF, EURCHF.PRO, EURCHF.a, EURCHF.c, EURGBP, EURGBP.PRO,
EURGBP.a, EURGBP.c, EURHUF, EURHUF.PRO, EURJPY, EURJPY.PRO, EURJPY.a, EURJPY.c,
EURNOK, EURNOK.PRO, EURNOK.a, EURNOK.c, EURNZD, EURNZD.PRO, EURNZD.a, EURNZD.c,
EURPLN, EURPLN.PRO, EURSEK, EURSEK.PRO, EURSEK.a, EURSEK.c, EURSGD, EURSGD.PRO,
EURSGD.a, EURSGD.c, EURTRY, EURTRY.PRO, EURTRY.a, EURUSD, EURUSD.PRO, EURUSD.a,
EURUSD.c, EURUSD.ne, EURZAR, EURZAR.PRO, EUSTX50, EUSTX50.a, FR40, FTSE100,
FTSE100.a, FTSE100.c, GAUCNH, GAUCNH.PRO, GAUUSD, GAUUSD.PRO, GBPAUD, GBPAUD.PRO,
GBPAUD.a, GBPAUD.c, GBPCAD, GBPCAD.PRO, GBPCAD.a, GBPCAD.c, GBPCHF, GBPCHF.PRO,
GBPCHF.a, GBPCHF.c, GBPJPY, GBPJPY.PRO, GBPJPY.a, GBPJPY.c, GBPNOK, GBPNOK.PRO,
GBPNOK.a, GBPNOK.c, GBPNZD, GBPNZD.PRO, GBPNZD.a, GBPNZD.c, GBPSGD, GBPSGD.PRO,
GBPSGD.a, GBPSGD.c, GBPUSD, GBPUSD.PRO, GBPUSD.a, GBPUSD.c, GOOG.NAS, HK50, HK50.a,
IDX.HK.50, IDX.US.100, IDX.US.30, JNJ.NYS, JP225, JP225.a, JPM.NYS, LLY.NYS,
LNKUSD, LNKUSD.c, LTCUSD, LTCUSD.c, MA.NYS, META.NAS, MSFT.NAS, NAS100, NAS100.a,
NAS100.c, NFLX.NAS, NVDA.NAS, NZDCAD, NZDCAD.PRO, NZDCAD.a, NZDCAD.c, NZDCHF,
NZDCHF.PRO, NZDCHF.a, NZDCHF.c, NZDJPY, NZDJPY.PRO, NZDJPY.a, NZDJPY.c, NZDSGD,
NZDSGD.PRO, NZDSGD.a, NZDSGD.c, NZDUSD, NZDUSD.PRO, NZDUSD.a, NZDUSD.c, ORCL.NYS,
PG.NYS, SGDJPY, SGDJPY.PRO, SGDJPY.a, SGDJPY.c, SPX500, SPX500.a, SPX500.c,
TSLA.NAS, UKOIL, UKOIL.a, UKOIL.c, UNIUSD, UNIUSD.c, USDCAD, USDCAD.PRO, USDCAD.a,
USDCAD.c, USDCHF, USDCHF.PRO, USDCHF.a, USDCHF.c, USDCNH, USDCNH.PRO, USDCNH.a,
USDCNH.c, USDCZK, USDCZK.PRO, USDDCC, USDDKK, USDDKK.PRO, USDHKD, USDHKD.PRO,
USDHKD.a, USDHKD.c, USDHUF, USDHUF.PRO, USDJPY, USDJPY.PRO, USDJPY.a, USDJPY.c,
USDMXN, USDMXN.PRO, USDMXN.a, USDMXN.c, USDNOK, USDNOK.PRO, USDNOK.a, USDNOK.c,
USDPLN, USDPLN.PRO, USDRUB, USDRUB.PRO, USDSEK, USDSEK.PRO, USDSEK.a, USDSEK.c,
USDSGD, USDSGD.PRO, USDSGD.a, USDSGD.c, USDTHB, USDTHB.PRO, USDTRY, USDTRY.PRO,
USDTRY.a, USDUSC, USDZAR, USDZAR.PRO, USOIL, USOIL.a, USOIL.c, V.NYS, VIX,
WMT.NYS, XAGUSD, XAGUSD.PRO, XAGUSD.a, XAGUSD.c, XAUCNH, XAUCNH.PRO, XAUEUR,
XAUEUR.PRO, XAUEUR.a, XAUEUR.c, XAUUSD, XAUUSD.PRO, XAUUSD.a, XAUUSD.c, XAUUSD.ne,
XLMUSD, XLMUSD.c, XOM.NYS, XPDUSD, XPDUSD.PRO, XPTUSD, XPTUSD.PRO, XRPUSD,
XRPUSD.c, XTZUSD, XTZUSD.c
```

</details>

#### GetSymbol - 获取单个品种信息

```bash
# 获取单个品种详细信息
grpcurl -plaintext -d '{"name": "EURUSD"}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetSymbol
```

**响应示例**:

```json
{
  "ret_msg": "获取成功",
  "time_now": "1768978899",
  "result": {
    "symbol": "EURUSD",
    "description": "Euro vs US Dollar",
    "currency_base": "EUR",
    "currency_profit": "USD",
    "currency_margin": "EUR",
    "digits": 5,
    "point": 1e-05,
    "contract_size": 100000,
    "volume_min": 0.01,
    "volume_max": 100,
    "volume_step": 0.01,
    "margin_initial": 100000,
    "trade_mode": true
  }
}
```

#### GetConnectionPoolStats - 获取连接池状态

```bash
# 检查 MT5 连接池状态
grpcurl -plaintext \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetConnectionPoolStats
```

**响应示例**:

```json
{
  "ret_msg": "连接池统计",
  "time_now": "1768980335",
  "result": {
    "pool_size": "20",
    "idle": "10"
  }
}
```

### 行情服务测试状态汇总

| 方法 | 状态 | 说明 |
|------|------|------|
| GetKlines (M1) | ⚠️ 依赖 Pumping | 需要 Pumping 运行后积累数据 |
| GetKlines (D1) | ⚠️ 依赖 Pumping | 从 M1 聚合计算，需要当日 M1 数据 |
| GetLatestQuote | ⚠️ 依赖 Pumping | 需要 Pumping 订阅 symbols |
| GetTicks | ⚠️ 依赖 Pumping | 需要 Pumping 运行后有数据 |
| GetAllSymbols | ✅ 成功 | 直接从 MT5 服务器获取 |
| GetSymbol | ✅ 成功 | 直接从 MT5 服务器获取 |
| GetConnectionPoolStats | ✅ 成功 | 内部状态查询 |
| SubscribeQuotes | ✅ 成功 | 流式行情推送 |

> **关于 Pumping 模式**:
>
> - K 线和 Tick 数据是从实时行情聚合的，需要 Pumping 模式启动后才有数据
> - 日线 (D1) 会自动从 M1 K 线聚合计算
> - 首次启动后需要等待一段时间积累数据

---

## 🔧 部署不同服务模式

### 1. 查询服务 - Cache API（Pumping 模式）

```yaml
# cache-api.yaml
nameOverride: mt5-cache-api
MT5_SERVICE_MODE: "query"
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "orders"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
REDIS_CACHE_ENABLED: "true"
replicaCount: 2
```

**特点**: 基于 Pumping 实时数据 + Redis 缓存，适用于高频查询

---

### 2. 查询服务 - Common API（直连模式）

```yaml
# common-api.yaml
nameOverride: mt5-common-api
MT5_SERVICE_MODE: "query"
MT5_PUMPING_ENABLED: "false"
MT5_POOL_MIN_CONNECTIONS: "10"
MT5_POOL_MAX_CONNECTIONS: "20"
REDIS_CACHE_ENABLED: "false"
replicaCount: 2
```

**特点**: 直连 MT5 查询，适用于历史数据、报表统计

---

### 3. 异步交易服务（批量平仓、跟单）

```yaml
# async.yaml
MT5_SERVICE_MODE: "async"
MT5_POOL_MIN_CONNECTIONS: "5"
MT5_POOL_MAX_CONNECTIONS: "10"
replicaCount: 2
```

---

### 4. 通知服务（Pumping 模式）

```yaml
# notification.yaml
MT5_SERVICE_MODE: "notification"
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "all"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

---

### 5. 行情服务（Pumping 模式）

```yaml
# quotes.yaml
MT5_SERVICE_MODE: "quotes"
MT5_PUMPING_ENABLED: "true"
MT5_PUMPING_MODE: "all"
MT5_POOL_MIN_CONNECTIONS: "1"
MT5_POOL_MAX_CONNECTIONS: "1"
replicaCount: 2
```

---

## 账户交易权限问题排查指南 (Error 10017)

### 问题描述

**错误**: `MT5 Error 10017: Trade is disabled`

当跟单服务或交易 API 尝试为某个账户下单时，收到此错误表示该账户被禁止交易。

### 权限位分析

MT5 账户权限通过位标志（bit flags）控制，关键权限位说明：

| Bit | 标志名 | 说明 | 检查方法 |
|-----|--------|------|----------|
| 0 | USER_RIGHT_ENABLED | 账户启用 | `rights & 1` 应为 1 |
| 1 | USER_RIGHT_PASSWORD | 允许修改密码 | `rights & 2` |
| **2** | **USER_RIGHT_TRADE_DISABLED** | **禁用交易** | **`rights & 4` 应为 0** |
| 4 | USER_RIGHT_CONFIRMED | 邮箱已确认 | `rights & 16` |
| 5 | USER_RIGHT_TRAILING | 允许追踪止损 | `rights & 32` |
| 6 | USER_RIGHT_EXPERT | 允许 EA 交易 | `rights & 64` |
| 8 | USER_RIGHT_REPORTS | 允许生成报表 | `rights & 256` |
| 11 | USER_RIGHT_OTP | 需要一次性密码 | `rights & 2048` |

**示例对比**：

| 项目 | 账户 110003 (无法交易) | 账户 9527 (可交易) |
|------|----------------------|-------------------|
| Login | 110003 | 9527 |
| Group | `demo\TEST\COPY\DEV\USD` | `managers\administrators` |
| Rights | 355 (0b101100011) | 2403 (0b100101100011) |
| Bit 0 (ENABLED) | ✅ ON | ✅ ON |
| Bit 2 (TRADE_DISABLED) | ✅ OFF | ✅ OFF |
| 账户级权限 | ✅ 允许交易 | ✅ 允许交易 |
| **实际交易能力** | **❌ Error 10017** | **✅ 成功** |

**结论**: 账户级权限正常，问题出在 **GROUP 级限制**。

---

### 诊断步骤

#### 1. 检查账户信息

```bash
grpcurl -plaintext -d '{"login": 110003}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetUser
```

**输出示例**:
```json
{
  "login": "110003",
  "group": "real\\real",
  "rights": "355",
  "balance": 236981.39
}
```

**检查**:

- `rights & 1` = 1 (账户启用) ✅
- `rights & 4` = 0 (交易未禁用) ✅
- 如果两项都正常，问题在组设置

#### 2. 测试下单功能

```bash
grpcurl -plaintext -d '{
  "login": 110003,
  "symbol": "EURUSD",
  "volume": 0.01,
  "type": "BUY",
  "price": 0,
  "comment": "Test trading ability"
}' mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/SendOrder
```

**成功输出**:
```json
{
  "ret_msg": "send order success",
  "time_now": "1769085965",
  "result": {
    "order_id": "1062134"
  }
}
```

**失败输出**:
```json
{
  "ret_code": "2",
  "ret_msg": "MT5 Error 10017: Trade is disabled"
}
```

#### 3. 对比可交易账户

```bash
# 检查可交易账户（如 9527）
grpcurl -plaintext -d '{"login": 9527}' \
  mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/GetUser
```

对比两个账户的 `group` 字段，找出差异。

---

### 修复方案

#### 方案 1: 修改组的 Symbols 交易权限（推荐）

**问题根源**: `demo\TEST\COPY\DEV\USD` 组的 Symbols 标签页中，交易权限设置为 `Default` 而非 `Full access`。

**修复步骤**:

1. 使用 **MT5 Administrator** 登录服务器
2. 导航到 **Tools → Groups** 或侧边栏 **Groups**
3. 双击打开 `demo\TEST\COPY\DEV\USD` 组
4. 点击 **Symbols** 标签页
5. 检查品种列表：

   | Symbol | Spread | Trade |
   |--------|--------|-------|
   | * | Default | **Default** ← 问题所在 |

6. **双击** 该行或点击 **Edit** 按钮
7. 将 **Trade** 模式从 `Default` 改为 `Full access` 或 `Full`
8. 点击 **OK** 保存
9. 点击组配置窗口的 **Apply** 按钮使配置生效

**修改后**:

   | Symbol | Spread | Trade |
   |--------|--------|-------|
   | * | Default | **Full access** ✅ |

---

### 验证修复

修改组配置后，立即测试：

```bash
grpcurl -plaintext -d '{
  "login": 110003,
  "symbol": "EURUSD",
  "volume": 0.01,
  "type": "BUY",
  "price": 0,
  "comment": "Test after config change"
}' mt5-manager-d5e5476a1f919184.elb.ap-southeast-1.amazonaws.com:9001 \
  mt5.MT5Manager/SendOrder
```

**预期结果**:

- ❌ **修改前**: `MT5 Error 10017: Trade is disabled`
- ✅ **修改后**: `send order success`，返回订单 ID

---

```
Rights: 355 (0b0000000101100011)
  Bit 0 (ENABLED):        True ✅
  Bit 2 (TRADE_DISABLED): False ✅
  账户级交易能力: True ✅

Rights: 2403 (0b0000100101100011)
  Bit 0 (ENABLED):        True ✅
  Bit 2 (TRADE_DISABLED): False ✅
  账户级交易能力: True ✅
```

---

### 常见错误码参考

| 错误码 | 说明 | 解决方案 |
|--------|------|----------|
| 10017 | Trade is disabled | 检查组 Symbols 交易权限 |
| 10018 | Market is closed | 检查交易时间和节假日设置 |
| 10019 | Not enough money | 检查账户余额 |
| 10038 | Close volume exceeds position volume | 检查平仓量 |
| 10042 | Only long positions allowed | 检查组的多空限制 |
| 10043 | Only short positions allowed | 检查组的多空限制 |
| 10044 | Only position closing allowed | 组设置为仅允许平仓 |

---

### 相关文档

- [MT5 Manager API Python 实现](../docs/MT5-Manager-API-Python.md)
- [MT5 返回码完整参考](../docs/MT5-Manager-API-Python.md#返回码参考)
- [用户权限枚举说明](../docs/MT5-Manager-API-Python.md#基本使用示例)

---

**更新时间**: 2026-01-22  
**问题**: 账户 110003 无法交易 (Error 10017)  
**解决**: 修改 `demo\TEST\COPY\DEV\USD` 组 Symbols 交易权限为 `Full access` ✅

---
