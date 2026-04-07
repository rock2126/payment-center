# MT4 Manager API — 部署指南

本文档说明如何获取 MT4 Manager API DLL、配置 Windows 环境，以及运行或容器化 `mt4-manager-api` gRPC 服务。

---

## 目录

1. [前提条件](#前提条件)
2. [获取 DLL](#获取-dll)
3. [Windows 测试服务器](#windows-测试服务器)
4. [将 DLL 复制到 Linux/Docker 宿主机](#将-dll-复制到-linuxdocker-宿主机)
5. [环境变量](#环境变量)
6. [本地 Python 运行](#本地-python-运行)
7. [Docker 部署](#docker-部署)
8. [基于 Wine 的 Linux 部署](#基于-wine-的-linux-部署)
9. [已知限制](#已知限制)

---

## 前提条件

| 要求 | 说明 |
|-------------|--------|
| MT4 管理员终端 | 必须在 Windows 机器上安装并授权 |
| Manager 账户 | 在 MT4 服务器上配置好的管理员登录名/密码 |
| MT4 服务器访问 | MT4 交易服务器的 IP:端口（默认端口 443） |
| Python 3.11+ | 用于运行 gRPC 服务 |
| Docker | 用于容器化部署 |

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
| **主机名** | `ec2-13-215-220-114.ap-southeast-1.compute.amazonaws.com` |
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

## 环境变量

运行前配置 `.env` 文件或设置以下环境变量：

| 变量 | 必填 | 示例 | 说明 |
|----------|----------|---------|-------------|
| `MT4_SERVER` | ✅ | `192.168.1.1:443` | MT4 交易服务器地址和端口 |
| `MT4_MANAGER_LOGIN` | ✅ | `1000` | 管理员账户登录号 |
| `MT4_MANAGER_PASSWORD` | ✅ | `secretpassword` | 管理员账户密码 |
| `GRPC_PORT` | ❌ | `50051` | gRPC 服务端口（默认：50051） |
| `API_KEY` | ❌ | `my-api-key` | gRPC 认证静态 API Key（启用后生效） |
| `POOL_SIZE` | ❌ | `5` | 连接池中管理员接口连接数 |
| `LOG_LEVEL` | ❌ | `INFO` | Python 日志级别 |
| `MT4_DLL_PATH` | ❌ | `./api/mtmanapi.dll` | 覆盖默认 DLL 路径 |

`.env` 示例：
```env
MT4_SERVER=ec2-13-215-220-114.ap-southeast-1.compute.amazonaws.com:443
MT4_MANAGER_LOGIN=100
MT4_MANAGER_PASSWORD=YourManagerPassword
GRPC_PORT=50051
POOL_SIZE=3
```

---

## 本地 Python 运行

**要求：** Windows 或 Wine（参见 [Wine 部分](#基于-wine-的-linux-部署)）、Python 3.11+、`uv`。

```bash
cd mt4-manager-api/

# 安装依赖
uv sync

# 生成 protobuf 存根（如果尚未生成）
bash gen.sh

# 启动 gRPC 服务器
uv run python server/server.py
```

服务器默认监听 `0.0.0.0:50051`。

**测试连接：**
```bash
# 使用 grpcurl
grpcurl -plaintext -H "x-api-key: your-key" \
  -d '{}' localhost:50051 mt4.MT4Service/GetServerTime
```

---

## Docker 部署

构建并运行容器：

```bash
# 构建
docker build -t mt4-manager-api:latest .

# 运行
docker run -d \
  --name mt4-manager-api \
  -p 50051:50051 \
  -e MT4_SERVER="your-server:443" \
  -e MT4_MANAGER_LOGIN="100" \
  -e MT4_MANAGER_PASSWORD="password" \
  -v $(pwd)/api:/app/api \
  mt4-manager-api:latest
```

> **重要：** 需将包含 `mtmanapi.dll` 的 `api/` 目录挂载到容器的 `/app/api/` 路径。

**使用 Docker Compose：**

在 `docker-compose/docker-compose.yml` 中添加：
```yaml
services:
  mt4-manager-api:
    build: ../mt-api/mt4-manager-api
    ports:
      - "50051:50051"
    environment:
      MT4_SERVER: "your-server:443"
      MT4_MANAGER_LOGIN: "100"
      MT4_MANAGER_PASSWORD: "password"
    volumes:
      - ./api/mtmanapi.dll:/app/api/mtmanapi.dll:ro
    restart: unless-stopped
```

---

## 基于 Wine 的 Linux 部署

`mtmanapi.dll` 是 Windows DLL，在 Linux 上需要 Wine：

```bash
# 安装 Wine（Ubuntu/Debian）
sudo apt-get install wine32 wine64

# Python ctypes 加载器会在配置好的情况下自动使用 Wine。
# 如需设置 WINEPREFIX：
export WINEPREFIX=$HOME/.wine_mt4
wine wineboot --init
```

本项目的 `Dockerfile` 已包含 Linux 部署所需的 Wine 配置。DLL 通过 Python `ctypes` 经 Wine 桥接层加载。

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
