# MT4 Manager API

Python gRPC 服务端，封装 MT4 Manager DLL（`mtmanapi.dll` / `mtmanapi64.dll`）,  
架构与 [mt5-manager-api](../mt5-manager-api) 相同。

---

## 目录结构

```
mt4-manager-api/
├── proto/                   # Protobuf 定义
│   ├── common.proto         # 共享消息类型
│   ├── trade.proto          # 交易服务
│   ├── query.proto          # 查询/推送服务
│   ├── admin.proto          # 管理员服务
│   └── dealer.proto         # 经纪商服务
├── server/                  # Python 服务端
│   ├── server.py            # gRPC 入口
│   ├── mt4_types.py         # ctypes C 结构体定义
│   ├── mt4_manager.py       # CManagerInterface vtable 封装
│   ├── connection_pool.py   # MT4 连接池
│   ├── pumping.py           # Extended Pumping 实时推送
│   ├── mt4_utils.py         # 工具函数
│   ├── auth.py              # gRPC 认证拦截器
│   ├── cache.py             # Redis 缓存层
│   ├── pb2/                 # 生成的 protobuf 桩 (运行 gen.sh 生成)
│   └── services/
│       ├── base_service.py
│       ├── trade_service.py
│       ├── query_service.py
│       ├── admin_service.py
│       └── dealer_service.py
├── gen.sh                   # Proto 代码生成脚本
├── Makefile
├── pyproject.toml
├── requirements.txt
└── Dockerfile
```

---

## 前提条件

### MT4 Manager DLL

MT4 Manager API 的核心是 `mtmanapi.dll`（32-bit）或 `mtmanapi64.dll`（64-bit），仅支持 **Windows 平台**。

获取方式：在 MT4 服务端安装目录下找到，或向 MetaQuotes 申请。

> **重要**: 该 DLL 不可在 macOS/Linux 原生运行。  
> 生产部署请使用 **Windows Server Docker 容器** 或 Wine（开发用途）。

### Python 要求

- Python 3.9+ (Windows)
- 依赖: `grpcio`, `grpcio-tools`, `grpcio-health-checking`, `grpcio-reflection`, `PyJWT`, `redis` (可选), `prometheus-client` (可选)

---

## 快速开始

### 1. 安装依赖

```bash
pip install -r requirements.txt
```

### 2. 生成 gRPC 桩代码

```bash
# 方式一
make proto

# 方式二
bash gen.sh
```

### 3. 配置环境变量

```bash
export MT4_ACCESS_SERVER=your-mt4-server.com
export MT4_PORT=443
export MANAGER_LOGIN=1000
export MANAGER_PASSWORD=your_password
export MT4_DLL_PATH=C:\MT4\api\mtmanapi64.dll   # Windows 路径
export MT4_SERVICE_MODE=all                      # all|trade|query|admin|dealer
export MT4_PUMPING_ENABLED=false                 # 是否启用实时推送
export GRPC_PORT=9001
```

### 4. 启动服务

```bash
cd server
python server.py
```

---

## 环境变量参考

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `MT4_DLL_PATH` | *(自动查找)* | MT4 Manager DLL 文件路径 |
| `MT4_ACCESS_SERVER` | `localhost` | MT4 服务器地址 |
| `MT4_PORT` | `443` | MT4 服务器端口 |
| `MANAGER_LOGIN` | `1000` | Manager 账户 ID |
| `MANAGER_PASSWORD` | — | Manager 密码 |
| `MT4_POOL_MIN` | `1` | 连接池最小连接数 |
| `MT4_POOL_MAX` | `5` | 连接池最大连接数 |
| `MT4_SERVICE_MODE` | `all` | 服务模式: all/trade/query/admin/dealer |
| `MT4_PUMPING_ENABLED` | `false` | 是否启用 Extended Pumping |
| `GRPC_PORT` | `9001` | gRPC 监听端口 |
| `GRPC_WORKERS` | `10` | gRPC 线程池大小 |
| `AUTH_ENABLED` | `false` | 是否启用 gRPC 认证 |
| `AUTH_MODE` | `all` | 认证模式: apikey/jwt/internal/all |
| `AUTH_SECRET_KEY` | — | JWT 签名密钥 |
| `AUTH_INTERNAL_TOKEN` | — | 内部服务认证令牌 |
| `AUTH_API_KEYS` | — | ApiKey 列表 (格式: `ak:sk:login,...`) |
| `REDIS_CACHE_ENABLED` | `false` | 是否启用 Redis 缓存 |
| `REDIS_URL` | `redis://localhost:6379/0` | Redis 连接 URL |
| `TLS_CERT_FILE` | — | TLS 证书文件路径 |
| `TLS_KEY_FILE` | — | TLS 私钥文件路径 |

---

## gRPC 服务

### TradeService

| RPC | 说明 |
|-----|------|
| `PlaceOrder` | 开仓/挂单 |
| `CloseOrder` | 平仓 |
| `ModifyOrder` | 修改止损/止盈/价格 |
| `DeleteOrder` | 删除挂单 |
| `Deposit` | 入金 |
| `Withdraw` | 出金 |
| `CreditIn` | 信用入 |
| `CreditOut` | 信用出 |
| `TradeTransaction` | 原始交易事务 |

### QueryService

| RPC | 说明 |
|-----|------|
| `GetUser` | 获取单个用户 |
| `GetUsers` | 批量获取用户 |
| `GetUsersOnline` | 在线用户列表 |
| `GetOpenOrders` | 获取持仓订单 |
| `GetOrdersByLogin` | 获取指定账户的订单 |
| `GetHistory` | 获取历史订单 |
| `GetSymbol` | 获取品种信息 |
| `GetAllSymbols` | 获取全部品种 (带缓存) |
| `GetGroups` | 获取组列表 |
| `GetMarginLevel` | 获取账户保证金水平 |
| `GetAllMarginLevels` | 获取全部账户保证金 |
| `StreamEvents` | 订阅实时事件流 (需 Pumping) |

### AdminService

| RPC | 说明 |
|-----|------|
| `CreateUser` | 创建用户账户 |
| `UpdateUser` | 更新用户信息 |
| `DeleteUser` | 禁用账户 (MT4 不支持删除) |
| `SetPassword` | 修改账户密码 |
| `AdmDeleteOrder` | 管理员删除订单 |
| `AdmModifyOrder` | 管理员修改订单 |
| `CheckBalance` | 查询账户余额 |
| `FixBalance` | 余额修正 (入金/出金) |

### DealerService

| RPC | 说明 |
|-----|------|
| `GetPendingRequest` | 获取待处理请求 |
| `ConfirmRequest` | 确认成交 |
| `RejectRequest` | 拒绝请求 |
| `ResetRequest` | 重置请求状态 |
| `StreamRequests` | 实时经纪商请求流 (需 Pumping) |

---

## MT4 DLL 架构说明

MT4 Manager API 通过纯虚 C++ 接口 `CManagerInterface` 访问：

```
mtmanapi64.dll
    └── MtManCreate(version) → CManagerInterface*
            └── vtable[N] → 方法指针
```

Python 通过 `ctypes` 直接调用 vtable（**无 Python 包封装**）：

```python
# 加载 DLL
dll = ctypes.WinDLL("mtmanapi64.dll")

# 创建接口实例
MtManCreate = dll.MtManCreate
MtManCreate.restype = ctypes.c_void_p
iface = MtManCreate(MT4_MANAPI_VERSION)

# vtable 调用
vtable_ptr = ctypes.cast(iface, ctypes.POINTER(ctypes.c_void_p))[0]
func_addr = ctypes.cast(vtable_ptr, ctypes.POINTER(ctypes.c_void_p))[VTABLE_INDEX]
```

> vtable 索引基于 `MT4ManagerAPI.h` Build 1270（最新版本）。  
> 如果使用不同版本的 DLL，需要根据实际头文件调整 `mt4_manager.py` 中的常量。

---

## Extended Pumping

启用 `MT4_PUMPING_ENABLED=true` 后，服务器通过 `PumpingSwitchEx` 订阅实时事件：

- `USER_ADD/UPDATE/DELETE` — 用户账户变化
- `TRADE_ADD/UPDATE/DELETE` — 订单状态变化
- `QUOTE` — 报价更新  
- `MARGIN_CALL/STOP_OUT` — 爆仓告警
- `DEALER_REQUEST` — 经纪商请求

客户端通过 `QueryService.StreamEvents` 或 `DealerService.StreamRequests` 订阅。

---

## Docker 部署

```bash
# 构建镜像
make docker-build

# 运行
docker run -d \
  -e MT4_ACCESS_SERVER=your-server.com \
  -e MANAGER_LOGIN=1000 \
  -e MANAGER_PASSWORD=secret \
  -p 9001:9001 \
  mt4-manager-api:latest
```

> **Windows 容器**: MT4 DLL 仅支持 Windows。推荐使用  
> `mcr.microsoft.com/windows/servercore:ltsc2022` 作为基础镜像。  
> 修改 `Dockerfile` 中的 `FROM` 行并在 Windows Docker 主机上构建。
