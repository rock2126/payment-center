# MT4 Manager API — 部署指南

本文档说明如何获取 MT4 Manager API DLL、配置 Wine 环境，以及运行或容器化 `mt4-manager-api` gRPC 服务。

---

## 目录

1. [前提条件](#前提条件)
2. [获取 DLL](#获取-dll)
3. [Windows 测试服务器](#windows-测试服务器)
4. [将 DLL 复制到 Linux/Docker 宿主机](#将-dll-复制到-linuxdocker-宿主机)
5. [生产环境部署架构](#生产环境部署架构)
6. [环境变量](#环境变量)
7. [本地 Python 运行](#本地-python-运行)
8. [Docker 部署](#docker-部署)
9. [已知限制](#已知限制)

---

## 前提条件

| 要求 | 说明 |
|-------------|--------|
| MT4 管理员终端 | 必须在 Windows 机器上安装并授权（用于获取 DLL） |
| Manager 账户 | 在 MT4 服务器上配置好的管理员登录名/密码 |
| MT4 服务器访问 | MT4 交易服务器的 IP:端口（默认端口 443） |
| Docker | 用于容器化部署（基于 `tobix/pywine`，无需 Windows 宿主机） |

---

## 获取 DLL

> **DLL 无法从 MetaQuotes 官方单独下载。**

`mtmanapi.dll`（32 位）和 `mtmanapi64.dll`（64 位）**只随 MT4 管理员终端一起分发**，并通过服务器的 LiveUpdate 机制自动更新。

**获取 DLL 的步骤：**

1. 在 Windows 服务器上安装 MT4 管理员终端（参见下方 [Windows 测试服务器](#windows-测试服务器)）。
2. 安装并登录后，DLL 文件将出现在：
   ```
   C:\Program Files (x86)\MetaTrader 4 Administrator\api\mtmanapi.dll
   C:\Program Files (x86)\MetaTrader 4 Administrator\api\mtmanapi64.dll
   C:\Program Files (x86)\MetaTrader 4 Administrator\api\MT4ManagerAPI.h
   ```
3. 将 `mtmanapi.dll`（或 `mtmanapi64.dll`）复制到运行 gRPC 服务的机器上。

**选择哪个版本：**
- 使用 `mtmanapi.dll`（32 位）—— **推荐**，包含完整 API（含邮件/新闻功能）。
- 仅在宿主机为纯 64 位时才使用 `mtmanapi64.dll`；注意以下函数**缺失**：`MailsRequest`、`MailSend`、`NewsSend`、`NewsGet`、`NewsTopicGet`、`NewsBodyGet`。

---

## Windows 测试服务器

项目已预配置好一台 Windows 测试服务器：

| 项目 | 值 |
|------|-------|
| **主机名** | `ec2-xx-xx-220-114.ap-southeast-1.compute.amazonaws.com` |
| **用户名** | `Administrator` |
| **RDP 文件** | `docs/mt4-test-server.rdp` |
| **平台** | AWS EC2，ap-southeast-1（新加坡） |

**通过 RDP 连接（macOS）：**
```bash
open docs/mt4-test-server.rdp
# 或使用 Mac App Store 中的 Microsoft Remote Desktop
```

连接到 Windows 服务器后，可在 MT4 管理员安装目录中找到 DLL 文件。

---

## 将 DLL 复制到 Linux/Docker 宿主机

从 Windows 服务器取得 `mtmanapi.dll` 后：

```bash
# 示例：通过跳板或直接路径从 Windows 复制
# （可通过 RDP 剪贴板手动复制，或使用 S3 存储桶/共享磁盘）

# 将 DLL 放在本项目的 api/ 目录下
cp mtmanapi.dll /path/to/mt4-manager-api/api/
```

`Dockerfile` 和服务器代码期望 DLL 位于：
```
mt4-manager-api/api/mtmanapi.dll
```

---

## 生产环境部署架构

生产环境采用**微服务分离**部署方式，按功能将 MT4 Manager API 拆分为 7 个独立服务实例，各服务使用独立 Manager 账号和连接池。

### 服务列表

| 生产环境名称 | 服务模式 | 节点数 | 连接数 | 描述 |
|---|---|---|---|---|
| `mullet.mt4.trade.api` | 直连 | 2 | 5-10 | 交易服务（开仓/平仓/改单） |
| `mullet.mt4.common.api` | 直连 | 2 | 5-10 | 查询服务（历史/报表/账户） |
| `mullet.mt4.cache.api` | Pumping | 1 | 1 | 查询服务 Pumping 缓存模式 |
| `mullet.mt4.notice` | Pumping | 1 | 1 | 订单成交/修改/平仓实时通知 |
| `mullet.mt4.notice.config` | Pumping | 1 | 1 | 账户、账户组、产品配置变更通知 |
| `mullet.mt4.quotes.kline` | Pumping | 1 | 1 | 行情 K 线服务 |
| `mullet.mt4.trade.async` | 直连 | 1 | 5-10 | 批量平仓（异步交易） |

### 生产环境建议

**1. 多 Manager 账号：** 为不同服务创建独立的 Manager 账号

- `manager_trade_api` — 交易服务专用（`trade.api` + `trade.async`）
- `manager_cache_api` — 查询/缓存服务专用（`common.api` + `cache.api`）
- `manager_notification` — 通知服务专用（`notice` + `notice.config`）
- `manager_quotes` — 行情服务专用（`quotes.kline`）

**2. 连接池配置：** 根据 MT4 License 限制调整

```yaml
# 直连服务（trade.api / common.api / trade.async）
MT4_POOL_MIN: "5"
MT4_POOL_MAX: "10"

# Pumping 服务（cache.api / notice / notice.config / quotes.kline）
MT4_POOL_MIN: "1"
MT4_POOL_MAX: "1"
```

> MT4 服务器对 Manager API 连接有以下限制：
> - **单 Manager 账号最大连接数**：由 MT4 License 决定
> - **Pumping 连接**：每个 Pumping 连接占用独立 Manager 会话，不能同时发出直接请求
> - **网络超时**：默认 30 秒无活动会断开，需定期调用 `Ping()`

**3. 健康检查：** 连接池自动重连机制
- 初始化重试：3 次，指数退避
- 健康检查间隔：30 秒
- 连续失败阈值：3 次后停止重试

---

## 环境变量

运行前配置各服务的环境变量：

| 变量 | 必填 | 示例 | 说明 |
|----------|----------|---------|-------------|
| `MT4_ACCESS_SERVER` | ✅ | `192.168.1.1:443` | MT4 交易服务器地址和端口 |
| `MANAGER_LOGIN` | ✅ | `1000` | 管理员账户登录号 |
| `MANAGER_PASSWORD` | ✅ | `secretpassword` | 管理员账户密码 |
| `GRPC_PORT` | ❌ | `9001` | gRPC 服务端口（默认：9001） |
| `MT4_POOL_MIN` | ❌ | `1` | 连接池最小连接数 |
| `MT4_POOL_MAX` | ❌ | `5` | 连接池最大连接数 |
| `MT4_SERVICE_MODE` | ❌ | `all` | 服务模式（`all` / `trade` / `query` / `pumping`） |
| `MT4_PUMPING_ENABLED` | ❌ | `false` | 是否启用 Pumping 模式 |
| `AUTH_ENABLED` | ❌ | `false` | 是否启用 API Key 认证 |
| `REDIS_CACHE_ENABLED` | ❌ | `false` | 是否启用 Redis 缓存 |
| `REDIS_HOST` | ❌ | `localhost` | Redis 主机 |
| `REDIS_PORT` | ❌ | `6379` | Redis 端口 |

---

## 本地 Python 运行

**要求：** Wine + Python 3.11+，或直接在 Windows 上运行。

```bash
cd mt4-manager-api/

# 安装依赖
uv sync

# 生成 protobuf 存根（如果尚未生成）
bash gen.sh

# 启动 gRPC 服务器（Wine 环境）
wine python server/server.py

# 或直接在 Windows 上
uv run python server/server.py
```

服务器默认监听 `0.0.0.0:9001`。

**测试连接：**
```bash
# 使用 grpcurl
grpcurl -plaintext -H "x-api-key: your-key" \
  -d '{}' localhost:9001 mt4.MT4Service/GetServerTime
```

---

## Docker 部署

镜像基于 [`tobix/pywine`](https://github.com/webcomics/pywine)，内置 Wine，在 Linux 容器中直接运行 Windows DLL，**无需 Windows 宿主机**。`mtmanapi.dll` 通过 volume mount 挂载至容器。

**构建镜像：**
```bash
docker build -t mt4-manager-api:latest .
```

**运行单个服务（以交易服务为例）：**
```bash
docker run -d \
  --name mt4-trade-api \
  -p 9001:9001 \
  -e MT4_ACCESS_SERVER="your-server:443" \
  -e MANAGER_LOGIN="1001" \
  -e MANAGER_PASSWORD="password" \
  -e MT4_SERVICE_MODE="trade" \
  -e MT4_POOL_MIN="5" \
  -e MT4_POOL_MAX="10" \
  -v $(pwd)/api/mtmanapi.dll:/app/api/mtmanapi.dll:ro \
  mt4-manager-api:latest
```

> **重要：** `mtmanapi.dll` 必须通过 volume 挂载到 `/app/api/mtmanapi.dll`。

**使用 Docker Compose（多服务）：**

```yaml
services:
  mt4-trade-api:
    build: ../mt-api/mt4-manager-api
    ports:
      - "9001:9001"
    environment:
      MT4_ACCESS_SERVER: "your-server:443"
      MANAGER_LOGIN: "1001"
      MANAGER_PASSWORD: "password"
      MT4_SERVICE_MODE: "trade"
      MT4_POOL_MIN: "5"
      MT4_POOL_MAX: "10"
    volumes:
      - ./api/mtmanapi.dll:/app/api/mtmanapi.dll:ro
    restart: unless-stopped

  mt4-cache-api:
    build: ../mt-api/mt4-manager-api
    ports:
      - "9002:9001"
    environment:
      MT4_ACCESS_SERVER: "your-server:443"
      MANAGER_LOGIN: "1002"
      MANAGER_PASSWORD: "password"
      MT4_SERVICE_MODE: "query"
      MT4_PUMPING_ENABLED: "true"
      MT4_POOL_MIN: "1"
      MT4_POOL_MAX: "1"
    volumes:
      - ./api/mtmanapi.dll:/app/api/mtmanapi.dll:ro
    restart: unless-stopped

  mt4-notice:
    build: ../mt-api/mt4-manager-api
    ports:
      - "9003:9001"
    environment:
      MT4_ACCESS_SERVER: "your-server:443"
      MANAGER_LOGIN: "1003"
      MANAGER_PASSWORD: "password"
      MT4_SERVICE_MODE: "pumping"
      MT4_PUMPING_ENABLED: "true"
      MT4_POOL_MIN: "1"
      MT4_POOL_MAX: "1"
    volumes:
      - ./api/mtmanapi.dll:/app/api/mtmanapi.dll:ro
    restart: unless-stopped
```

---

## 已知限制

| 限制 | 说明 |
|------------|--------|
| **仅限 Windows DLL** | `mtmanapi.dll` 是原生 Win32 DLL，需要 Wine 或 Windows 宿主机 |
| **64 位 DLL 缺少邮件功能** | `mtmanapi64.dll` 缺失：`MailsRequest`、`MailSend`、`NewsSend`、`NewsGet`、`NewsTopicGet`、`NewsBodyGet` |
| **单线程 DLL** | Manager API 非线程安全，使用连接池（`connection_pool.py`）管理并发访问 |
| **连接数限制** | 每个 `CManagerInterface` 实例占用一个 TCP 连接，连接池大小应 ≤ MT4 服务器上配置的管理员会话数限制 |
| **Pumping 阻塞** | 处于 Pumping 或 Dealing 模式的连接无法发出直接数据库请求，各模式需使用独立的连接池连接 |
| **需要定期 Ping** | 每隔约 30 秒调用 `Ping()` 保持连接，并在 `IsConnected() == false` 时实现重连逻辑 |
| **端口 443** | MT4 服务器默认端口为 443（非 HTTPS），大多数防火墙允许出站访问 |
| **LiveUpdate** | MT4 服务器通过 LiveUpdate 升级后，服务器上的 DLL 版本可能变更，需同步更新本地副本 |
