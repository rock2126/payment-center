# MT5 Manager gRPC API 文档

> **版本**: v1.0  
> **更新日期**: 2026-01-15  
> **协议**: gRPC / Protocol Buffers  
> **服务名**: `mt5.MT5Manager`

---

## 概述

MT5 Manager 是一个基于 Python 的 gRPC 服务，封装了 MetaTrader 5 Manager API，提供用户管理、账户操作、交易下单、持仓管理、行情查询等功能。

### 连接信息

| 环境 | 地址 | 端口 |
|------|------|------|
| DEV | 通过 Teleport 代理 | 9001 |
| STAGING | - | 50051 |
| PROD | - | 50051 |

### 通用响应格式

所有 API 响应都包含以下字段：

| 字段 | 类型 | 说明 |
|------|------|------|
| `ret_code` | int64 | 返回码，0 表示成功 |
| `ret_msg` | string | 返回消息 |
| `time_now` | int64 | 服务器时间戳 (Unix) |
| `result` | object | 响应数据 |

### 错误码

| 错误码 | 常量 | 说明 |
|--------|------|------|
| 0 | SUCCESS | 成功 |
| 1 | ERROR_NONE | 成功但无数据 |
| 2 | ERROR_GENERIC | 通用错误 |
| 3 | ERROR_INVALID_PARAM | 参数无效 |
| 4 | ERROR_INVALID_DATA | 数据无效 |
| 7 | ERROR_NETWORK | 网络错误 |
| 8 | ERROR_PERMISSIONS | 权限不足 |
| 9 | ERROR_TIMEOUT | 超时 |
| 13 | ERROR_NOT_FOUND | 未找到 |
| 3004 | ERROR_USER_EXISTS | 用户已存在 |
| 10019 | ERROR_INSUFFICIENT_BALANCE | 余额不足 |

---

## 一、用户管理 API

### 1.1 AddUser - 创建用户

创建新的 MT5 交易账户。

**请求参数** `AddUserRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | 否 | 登录 ID（留空则自动分配） |
| group | string | **是** | 交易组名称 |
| name | string | 否 | 用户全名 |
| first_name | string | 否 | 名 |
| last_name | string | 否 | 姓 |
| middle_name | string | 否 | 中间名 |
| email | string | 否 | 邮箱 |
| phone | string | 否 | 电话 |
| company | string | 否 | 公司 |
| city | string | 否 | 城市 |
| leverage | int32 | 否 | 杠杆（默认 100） |
| balance | double | 否 | 初始余额 |
| credit | double | 否 | 初始信用额度 |
| agent | int64 | 否 | 代理账户 |
| rights | string | 否 | 权限标志 |
| master_password | string | 否 | 主密码 |
| investor_password | string | 否 | 投资者密码 |
| comment | string | 否 | 备注 |
| status | string | 否 | 状态 |

**响应** `AddUserResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "login": 108290,
    "group": "real\\USD",
    "name": "Test User",
    "balance": 0,
    "leverage": 100
  }
}
```

---

### 1.2 UpdateUser - 更新用户

更新用户信息。

**请求参数** `UpdateUserRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| group | string | 否 | 交易组 |
| leverage | int64 | 否 | 杠杆 |
| first_name | string | 否 | 名 |
| last_name | string | 否 | 姓 |
| name | string | 否 | 全名 |
| email | string | 否 | 邮箱 |
| phone | string | 否 | 电话 |
| master_password | string | 否 | 主密码 |
| investor_password | string | 否 | 投资者密码 |
| agent | int64 | 否 | 代理账户 |
| status | string | 否 | 状态 |
| comment | string | 否 | 备注 |

---

### 1.3 GetUser - 获取用户

获取单个用户详细信息。

**请求参数** `GetUserRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |

**响应** `GetUserResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "login": 108289,
    "group": "real\\USD",
    "name": "Test User",
    "email": "test@example.com",
    "balance": 10000.00,
    "leverage": 100,
    "rights": "USER_RIGHT_ENABLED",
    "credit": 0
  }
}
```

---

### 1.4 GetUsersFromGroup - 获取组用户

获取指定交易组的所有用户。

**请求参数** `GetUsersFromGroupRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| group | string | **是** | 交易组名称 |

**响应** `GetUsersFromGroupResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "data": [
      {"login": 1000, "group": "managers\\administrators", "balance": 100000},
      {"login": 1001, "group": "managers\\administrators", "balance": 50000}
    ]
  }
}
```

---

### 1.5 GetUsersTotal - 获取用户总数

获取系统中的用户总数。

**请求参数** `GetUsersTotalRequest`: 无

**响应** `GetUsersTotalResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "total": 15234
  }
}
```

---

## 二、账户管理 API

### 2.1 GetAccount - 获取账户信息

获取账户余额、保证金等信息。

**请求参数** `GetAccountRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| force_request | bool | 否 | 是否强制从服务器获取 |

**响应** `GetAccountResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "login": 108289,
    "balance": 10000.00,
    "equity": 10250.50,
    "margin": 500.00,
    "margin_free": 9750.50,
    "margin_level": 2050.10,
    "profit": 250.50,
    "credit": 0
  }
}
```

---

### 2.2 GetAllAccounts - 批量获取账户

获取指定组的所有账户信息。

**请求参数** `GetAllAccountsRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| group | string | 否 | 交易组过滤 |
| filter | string | 否 | 额外过滤条件 |

---

## 三、资金操作 API

### 3.1 Deposit - 入金

向账户存入资金。

**请求参数** `DepositRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| amount | double | **是** | 入金金额（正数） |
| currency | string | 否 | 币种（默认 USD） |
| comment | string | 否 | 备注 |

**响应** `DepositResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "login": 108289,
    "balance": 11000.00,
    "equity": 11000.00
  }
}
```

---

### 3.2 Withdraw - 出金

从账户提取资金。

**请求参数** `WithdrawRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| amount | double | **是** | 出金金额（正数） |
| currency | string | 否 | 币种 |
| comment | string | 否 | 备注 |

> 注意：出金金额不能超过可用余额（free_margin）

---

### 3.3 CreditDeposit - 信用入金（赠金）

向账户添加信用额度。

**请求参数** `CreditDepositRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| amount | double | **是** | 信用金额 |
| comment | string | 否 | 备注 |

---

### 3.4 CreditWithdraw - 信用出金

从账户扣除信用额度。

**请求参数** `CreditWithdrawRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| amount | double | **是** | 信用金额 |
| comment | string | 否 | 备注 |

---

## 四、交易下单 API

### 4.1 SendOrder - 下单 ⭐

发送交易订单（市价单/限价单）。

**请求参数** `SendOrderRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| symbol | string | **是** | 交易品种（如 EURUSD） |
| volume | double | **是** | 交易量（手数，如 0.01） |
| type | string | **是** | 订单类型（见下表） |
| price | double | 否 | 价格（限价单必填） |
| sl | double | 否 | 止损价 |
| tp | double | 否 | 止盈价 |
| comment | string | 否 | 订单备注 |

**订单类型** `type`:

| 值 | 说明 |
|---|------|
| `BUY` | 市价买入 |
| `SELL` | 市价卖出 |
| `buyLimit` | 买入限价单 |
| `sellLimit` | 卖出限价单 |
| `buyStop` | 买入止损单 |
| `sellStop` | 卖出止损单 |
| `buyStopLimit` | 买入止损限价单 |
| `sellStopLimit` | 卖出止损限价单 |

**响应** `SendOrderResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "order_id": 1060066
  }
}
```

**示例**:

```python
# 市价买入 0.01 手 EURUSD
request = SendOrderRequest(
    login=108289,
    symbol="EURUSD",
    volume=0.01,
    type="BUY",
    comment="Test buy order"
)
```

---

### 4.2 GetAllOrders - 获取订单列表 ⭐

获取用户的订单列表（持仓/历史）。

**请求参数** `GetAllOrdersRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| from | int64 | 否 | 起始时间戳 (Unix) |
| to | int64 | 否 | 结束时间戳 (Unix) |
| type | string | 否 | 订单类型: `Opened`/`Closed` |

**响应** `GetAllOrdersResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "data": [
      {
        "order": 1060066,
        "login": 108289,
        "symbol": "EURUSD",
        "type": "BUY",
        "volume_initial_lots": 0.01,
        "volume_current_lots": 0.01,
        "price_order": 1.08500,
        "price_current": 1.08550,
        "state": "Opened",
        "time_setup": 1736899100
      }
    ]
  }
}
```

---

### 4.3 GetOrder - 获取单个订单

**请求参数** `GetOrderRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| order_id | int64 | **是** | 订单 ID |

---

### 4.4 UpdateOrder - 更新订单

修改订单的止损/止盈等参数。

**请求参数** `UpdateOrderRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| order_id | int64 | **是** | 订单 ID |
| order | MTOrder | **是** | 订单数据 |

---

### 4.5 DeleteOrder - 删除订单

删除挂单（仅限未成交的挂单）。

**请求参数** `DeleteOrderRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| order_id | int64 | **是** | 订单 ID |

---

## 五、持仓管理 API

### 5.1 GetPositions - 获取持仓 ⭐

获取用户当前持仓列表。

**请求参数** `GetPositionsRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |

**响应** `GetPositionsResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "data": [
      {
        "position": 1060066,
        "login": 108289,
        "symbol": "EURUSD",
        "action": "POSITION_BUY",
        "volume_lots": 0.01,
        "price_open": 1.08500,
        "price_current": 1.08600,
        "price_sl": 1.08000,
        "price_tp": 1.09000,
        "profit": 10.00,
        "storage": -0.50,
        "time_create": 1736899100
      }
    ]
  }
}
```

---

### 5.2 ClosePosition - 平仓 ⭐

关闭指定持仓。

**请求参数** `ClosePositionRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| position | int64 | **是** | 持仓 ID |
| volume | double | 否 | 平仓数量（0 = 全部平仓） |

**响应** `ClosePositionResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "order_id": 1060067,
    "close_price": 1.08600,
    "close_time": 1736899300,
    "profit": 10.00
  }
}
```

---

## 六、交易历史 API

### 6.1 GetDeals - 获取成交记录 ⭐

获取用户的成交历史记录。

**请求参数** `GetDealsRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| login | int64 | **是** | 登录 ID |
| from | int64 | **是** | 起始时间戳 (Unix) |
| to | int64 | **是** | 结束时间戳 (Unix) |

**响应** `GetDealsResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "data": [
      {
        "deal": 123456,
        "order": 1060066,
        "login": 108289,
        "symbol": "EURUSD",
        "time": 1736899100,
        "action": "BUY",
        "entry": "IN",
        "volume": 0.01,
        "price": 1.08500,
        "profit": 0,
        "commission": -0.07,
        "storage": 0
      },
      {
        "deal": 123457,
        "order": 1060067,
        "login": 108289,
        "symbol": "EURUSD",
        "time": 1736899300,
        "action": "SELL",
        "entry": "OUT",
        "volume": 0.01,
        "price": 1.08600,
        "profit": 10.00,
        "commission": -0.07,
        "storage": -0.50
      }
    ]
  }
}
```

**Entry 类型说明**:

| 值 | 说明 |
|---|------|
| `IN` | 开仓 |
| `OUT` | 平仓 |
| `INOUT` | 反向开仓 |
| `OUT_BY` | 对冲平仓 |

---

## 七、交易品种 API

### 7.1 GetAllSymbols - 获取所有品种

获取所有交易品种配置。

**请求参数** `GetAllSymbolsRequest`: 无

**响应** `GetAllSymbolsResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "data": [
      {
        "symbol": "EURUSD",
        "description": "Euro vs US Dollar",
        "currency_base": "EUR",
        "currency_profit": "USD",
        "digits": 5,
        "contract_size": 100000,
        "volume_min": 0.01,
        "volume_max": 100
      }
    ]
  }
}
```

---

### 7.2 GetSymbol - 获取单个品种

**请求参数** `GetSymbolRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| name | string | **是** | 品种名称 |
| force_request | bool | 否 | 强制从服务器获取 |

---

### 7.3 CreateOrUpdateSymbol - 创建/更新品种

**请求参数** `CreateOrUpdateSymbolRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| symbol | MTConSymbol | **是** | 品种配置 |

---

### 7.4 DeleteSymbol - 删除品种

**请求参数** `DeleteSymbolRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| symbol | string | **是** | 品种名称 |

---

## 八、行情数据 API

### 8.1 GetTicks - 获取行情

获取指定品种的 Tick 数据。

**请求参数** `GetTicksRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| symbol | string | **是** | 品种名称 |
| from | int64 | 否 | 起始时间戳（0 = 最新） |
| to | int64 | 否 | 结束时间戳 |
| raw | bool | 否 | 是否返回原始数据 |

**响应** `GetTicksResponse`:

```json
{
  "ret_code": 0,
  "ret_msg": "success",
  "time_now": 1736899200,
  "result": {
    "data": [
      {
        "time": 1736899199,
        "bid": 1.08550,
        "ask": 1.08560,
        "volume": 100,
        "flags": 0
      }
    ]
  }
}
```

---

## 九、Dealer 请求 API

### 9.1 GetAllRequests - 获取所有请求

获取队列中的所有交易请求。

**请求参数** `GetAllRequestsRequest`: 无

---

### 9.2 GetRequest - 获取单个请求

**请求参数** `GetRequestRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| id | int64 | **是** | 请求 ID |

---

### 9.3 RequestFirst - 获取第一个请求

获取队列中的第一个待处理请求。

---

### 9.4 RequestLock - 锁定请求

锁定指定请求以进行处理。

**请求参数** `RequestLockRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| id | int64 | **是** | 请求 ID |

---

### 9.5 RequestConfirm - 确认请求

响应交易请求。

**请求参数** `RequestConfirmRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| id | int64 | **是** | 请求 ID |
| confirm | MTConfirm | **是** | 确认信息 |

---

### 9.6 RequestSend - 发送请求

发送新的交易请求到服务器。

**请求参数** `RequestSendRequest`:

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| request | DealerRequest | **是** | 请求数据 |

---

### 9.7 TotalRequest - 获取请求总数

获取队列中的请求总数。

---

## 测试用例覆盖

根据 QA 测试计划，以下接口已覆盖测试：

| 接口 | 测试用例 | 覆盖率 |
|------|---------|-------|
| testCreateBuyOrder | SendOrder (BUY) | 11.1% |
| testCreateSellOrder | SendOrder (SELL) | 11.1% |
| testDeleteOrder | DeleteOrder | 11.1% |
| testDeposit | Deposit | 11.1% |
| testGetAllAccounts | GetAllAccounts | 11.1% |
| testGetAllOrders | GetAllOrders | 11.1% |
| testGetAllRequests | GetAllRequests | 11.1% |
| testGetUsersTotal | GetUsersTotal | 11.1% |
| testWithdraw | Withdraw | 11.1% |
| **合计** | 9 个测试 | 100% |

---

## 附录

### A. 数据结构定义

#### MTOrder

```protobuf
message MTOrder {
    int64 order = 1;           // 订单 ID
    int64 login = 2;           // 用户 ID
    string symbol = 3;         // 交易品种
    string type = 4;           // 订单类型
    double volume_initial_lots = 5;  // 初始手数
    double volume_current_lots = 6;  // 当前手数
    double price_order = 7;    // 下单价格
    double price_current = 9;  // 当前价格
    double price_sl = 10;      // 止损价
    double price_tp = 11;      // 止盈价
    int64 time_setup = 12;     // 下单时间
    int64 time_done = 14;      // 完成时间
    string state = 15;         // 状态
    string comment = 16;       // 备注
}
```

#### MTPosition

```protobuf
message MTPosition {
    int64 position = 29;       // 持仓 ID
    int64 login = 2;           // 用户 ID
    string symbol = 3;         // 交易品种
    string action = 4;         // 方向 (POSITION_BUY/POSITION_SELL)
    double volume_lots = 34;   // 手数
    double price_open = 10;    // 开仓价
    double price_current = 11; // 当前价
    double price_sl = 12;      // 止损价
    double price_tp = 13;      // 止盈价
    double profit = 15;        // 盈亏
    double storage = 16;       // 隔夜利息
    int64 time_create = 8;     // 开仓时间
}
```

#### MTDeal

```protobuf
message MTDeal {
    int64 deal = 1;            // 成交 ID
    int64 order = 2;           // 订单 ID
    int64 login = 3;           // 用户 ID
    string symbol = 4;         // 交易品种
    int64 time = 5;            // 成交时间
    string action = 7;         // 动作 (BUY/SELL/BALANCE/CREDIT)
    string entry = 8;          // 类型 (IN/OUT/INOUT)
    double volume = 9;         // 成交量
    double price = 10;         // 成交价
    double profit = 11;        // 盈亏
    double commission = 13;    // 手续费
    double storage = 12;       // 隔夜利息
}
```

---

### B. Go 客户端使用示例

```go
import (
    pb "decodefx-api/api/mt5-manager"
    "google.golang.org/grpc"
)

// 连接
conn, _ := grpc.Dial("127.0.0.1:9001", grpc.WithInsecure())
client := pb.NewMT5ManagerClient(conn)

// 下单
resp, err := client.SendOrder(ctx, &pb.SendOrderRequest{
    Login:   108289,
    Symbol:  "EURUSD",
    Volume:  0.01,
    Type:    "BUY",
    Comment: "API Order",
})

// 查询持仓
positions, _ := client.GetPositions(ctx, &pb.GetPositionsRequest{
    Login: 108289,
})

// 平仓
closeResp, _ := client.ClosePosition(ctx, &pb.ClosePositionRequest{
    Login:    108289,
    Position: 1060066,
    Volume:   0,  // 全部平仓
})
```
