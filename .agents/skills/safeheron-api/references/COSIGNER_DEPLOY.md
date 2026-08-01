# Safeheron API Co-Signer v2.x 部署完整指南

> 基于 Mullet 项目实战踩坑整理，v2.1.3，ubuntu@95.40.93.57

---

## 概述

API Co-Signer 是 Safeheron 的自动签名服务，替代人工审批。v2.x 相比 v1.x 只需 **1 个 RSA 密钥对**，由 Co-Signer 程序自己生成并用 KMS 加密存储。

**关键端口：**

- `9999`：外部 HTTP（`/check` status endpoint）
- `8888`：内部 HTTP（`export-public-key`、`callback-sync` 等 CLI 调用）

---

## 一、前置准备

### 1. Safeheron Console 配置

在 [Safeheron Console](https://console.safeheron.com) → API Key 管理页面，对目标 API Key 完成以下配置：

| 配置项 | 说明 |
|--------|------|
| IP 白名单 | 添加 Co-Signer 服务器的公网 IP |
| Callback URL | Co-Signer 回调服务地址（测试环境可留空） |
| 公钥（biz_pubkey） | 你生成的 callback RSA 公钥（见下方） |
| 签名机状态 | 初始为"待部署"，激活后变为"运行中" |

### 2. 服务器环境

- Ubuntu 20.04+
- Docker + Docker Compose v2
- 出站网络能到达：
  - `https://api.safeheron.vip:443`
  - `wss://gm-gateway.safeheron.vip:443`
  - `registry.gitlab.com:443`（pull 镜像）
  - `https://*.amazonaws.com:443`（AWS KMS）

---

## 二、目录结构

```
~/docker-compose/cosigner/
├── .env                        # Co-Signer 主配置（KMS、API Key、pairing token）
├── cosigner-cli.sh             # Safeheron 官方 CLI（从 Console 下载）
├── callback_private.pem        # Callback 回调签名私钥（你生成，自己保管）
├── callback_public.pem         # Callback 回调签名公钥（上传到 Console 作为 biz_pubkey）
├── docker-compose-cosigner.yml # Docker Compose 配置
└── database/                   # MySQL 数据卷
```

---

## 三、生成 Callback RSA 密钥对

Co-Signer 回调时会用 biz_pubkey 验证你的回调服务签名响应：

```bash
# 生成 4096-bit RSA 私钥
openssl genrsa -out callback_private.pem 4096

# 导出公钥
openssl rsa -in callback_private.pem -pubout -out callback_public.pem

# 查看单行格式（上传到 Console 用）
cat callback_public.pem
```

将 `callback_public.pem` 内容上传到 Safeheron Console → API Key → 公钥。

---

## 四、配置 .env 文件

```bash
CONFIG_MODE="LOCAL_FILE"
API_KEY="<你的 Safeheron API Key>"
CALLBACK_VERSION="v3"
KMS_TYPE="AWSKMS"
AWS_ACCESS_KEY_ID="<AWS Access Key ID>"
AWS_SECRET_KEY="<AWS Secret Access Key>"
AWS_KMS_ARN="arn:aws:kms:<region>:<account>:key/<key-id>"

# ⚠️ 关键：Pairing Token（从 Console 获取，有效期约 1 小时）
PAIRING_TOKEN="<从 Console 获取的 Pairing Token>"
```

**`PAIRING_TOKEN` 是部署成功的关键。** 不能依赖 `createParty` 自动写入 DB，必须手动从 Console 获取后写入 `.env`。详见下方踩坑记录。

### AWS KMS 权限要求

AWS 账号需要能对 KMS key 执行 `Encrypt` / `Decrypt`。建议复用现有 Worker 用的 KMS key，避免多账号混乱。

---

## 五、docker-compose-cosigner.yml
 
```yaml
services:
  mysql:
    image: mysql:8.0.33
    container_name: safeheron-api-cosigner-db
    environment:
      - MYSQL_ROOT_PASSWORD=<strong-password>
      - MYSQL_DATABASE=safeheron_gm_mpc_client_api
    healthcheck:
      test: mysqladmin ping -h 127.0.0.1 -u root --password=<strong-password>
      start_period: 5s
      interval: 5s
      timeout: 5s
      retries: 55
    command:
      --character-set-server=utf8mb4
      --collation-server=utf8mb4_general_ci
      --explicit_defaults_for_timestamp=true
      --lower_case_table_names=1
      --max_allowed_packet=128M
      --sql-mode=STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO
    volumes:
      - ./database/lib:/var/lib/mysql
    networks:
      - safeheron
    restart: always

  api_cosigner:
    image: registry.gitlab.com/safeheron-cosigner/api-cosigner/safeheron-apicosigner:2.1.3
    container_name: safeheron-api-cosigner
    depends_on:
      mysql:
        condition: service_healthy
    env_file:
      - ./.env
    environment:
      - MYSQL_URL=jdbc:mysql://safeheron-api-cosigner-db:3306/safeheron_gm_mpc_client_api?useUnicode=true&characterEncoding=utf-8&useSSL=false&allowPublicKeyRetrieval=true
      - MYSQL_USER=root
      - MYSQL_PASSWORD=<strong-password>
    volumes:
      - ./logs:/opt/logs
    networks:
      - safeheron
    ports:
      - "9999:9999"
    restart: always

networks:
  safeheron:
    driver: bridge
```

---

## 六、部署步骤

### 1. Docker 登录并 pull 镜像

```bash
# 用 Console 下载的 cosigner-cli.sh 登录（需要 root）
sudo bash cosigner-cli.sh setup
```

或手动登录（用 Console 页面提供的 gitlab token）：

```bash
docker login registry.gitlab.com -u safeheron-cli -p <token>
docker pull registry.gitlab.com/safeheron-cosigner/api-cosigner/safeheron-apicosigner:2.1.3
```

### 2. 从 Console 获取 Pairing Token

1. 打开 Safeheron Console → API Key 详情页
2. 点击"获取 Pairing Token"按钮
3. 复制 Token（格式类似 `F112FB4E-44FE-4961-817E-19B0ABD28D9C`）
4. **有效期约 1 小时**，过期可在 Console 重新生成

### 3. 写入 .env 并启动

```bash
# 确保 PAIRING_TOKEN 已写入 .env
echo 'PAIRING_TOKEN="<token>"' >> .env

# 启动（-d 参数启用内置 MySQL）
docker compose -f docker-compose-cosigner.yml up -d
```

### 4. 等待初始化完成

```bash
# 观察日志，等待以下关键日志出现（约 10-15 秒）
docker logs -f safeheron-api-cosigner
```

正常启动日志序列：

```
Skip data migration process.
Client cluster configuration created.
Initiate REST request to OpenAPI-[configByPairingToken].
Initiate REST request to OpenAPI-[getConfig].
API Co-Signer waiting for initialization...
Initiate REST request to OpenAPI-[buildPartyInfo].
Security credentials have been generated.
API Co-Signer initialization completed
WebSocket connection created successfully.
Registration to Safeheron succeeded.
Initialized API Co-Signer successfully!
Please activate API Co-Signer first!    ← 等待管理员扫码激活
```

### 5. 管理员扫码激活

```bash
# 获取激活码和 QR code
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh view-activation-code
```

管理员打开 **Safeheron App** → 扫描 QR code → 确认激活。

激活后日志变为：

```
Processing heartbeat task.
Processing pending approval tasks.
Initiate REST request to OpenAPI-[getAuditRecordList].
```

状态查询：

```bash
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh status
# 输出：Status: UP
```

### 6. 导出 Co-Signer 公钥并更新 Worker

```bash
# 导出 Co-Signer RSA 身份公钥
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh export-public-key
```

复制输出的 PEM 公钥，更新到 Cloudflare Worker：

```bash
cd /path/to/backend
cat cosigner_public.pem | npx wrangler secret put SAFEHERON_COSIGNER_PUBLIC_KEY
```

**此公钥用途：** Worker 中的 Approval Callback Service 用它验证 Co-Signer 发来的回调签名。

---

## 七、Co-Signer 重启后无需重新激活

Co-Signer 激活后，密钥分片和配置持久化在 MySQL 中。重启只需：

```bash
docker compose -f docker-compose-cosigner.yml restart api_cosigner
# 或
docker restart safeheron-api-cosigner
```

**注意：** 重启后 `.env` 中的 `PAIRING_TOKEN` 不再被使用（Co-Signer 已从 DB 读取到完整配置）。但保留无害。

如果更新了 `.env` 中的其他配置，需要 `force-recreate` 让容器重新读取：

```bash
docker compose -f docker-compose-cosigner.yml up -d --force-recreate api_cosigner
```

---

## 八、踩坑记录

### 问题 1：`createParty` 返回 `workspaceId=null`

**现象：** Co-Signer 第一次启动时调用 `createParty` API，Safeheron 返回 `workspaceId=null`，`mpc_client_co_signer_config` 表始终为空，后续启动不断报 "Pairing token not found"。

**根因：** `createParty` 是旧版注册接口，v2.1.3 的正确流程是通过 **Pairing Token** 完成初始化，不依赖 `createParty` 写入 DB。

**解法：** 在 `.env` 中添加 `PAIRING_TOKEN=<从 Console 获取的 token>`，`force-recreate` 容器。Co-Signer 启动时读取该环境变量（对应 Spring Boot 属性 `safeheron.default.pairing_token`），直接调用 `configByPairingToken` API 完成配置，跳过 `createParty`。

### 问题 2：AWS KMS 账号错误

**现象：** Co-Signer 日志出现 `Failed to encrypt communication private key using KMS`。

**根因：** `.env` 中的 AWS 凭证对应的账号（`423623858235`）没有目标 KMS Key 的访问权限，KMS Key 属于另一个账号（`211125653013`）。

**解法：** 换成有权限的 AWS 账号凭证（`AKIATCKARZYKVHCQ4MVI`），或给 Co-Signer 账号授权访问 KMS Key。

### 问题 3：`cosigner-cli.sh stop/start` 需要 root

**现象：** 直接运行 `bash cosigner-cli.sh stop` 报 "It must be run as root"。

**解法：** 改用 `docker compose` 直接操作：

```bash
# 停止
docker compose -f docker-compose-cosigner.yml stop api_cosigner

# 重建并启动（重新读取 .env）
docker compose -f docker-compose-cosigner.yml up -d --force-recreate api_cosigner
```

### 问题 4：`export-public-key` 需要容器正在运行且已初始化

`export-public-key` 调用容器内 `127.0.0.1:8888/export_auth_public_key`。若 Co-Signer 因 "Pairing token not found" 在启动时直接退出，端口 8888 不会起来，导出失败。必须先让 Co-Signer 完整初始化（至少到 "API Co-Signer waiting for initialization..."）才能导出。

---

## 九、关键数据库表说明

| 表名 | 用途 |
|------|------|
| `mpc_client_cluster` | Co-Signer 的 MPC EC 密钥对（KMS 加密） |
| `mpc_client_co_signer_config` | 初始 Safeheron workspace 配置（pairing token、websocket URL 等） |
| `mpc_client_tenant_config` | 激活后的完整租户配置（AES+KMS 双层加密） |
| `mpc_client_instance` | MPC 实例信息（auth key、激活状态） |
| `mpc_client_final_keyshards` | MPC 私钥分片（激活后拉取） |

---

## 十、Key Pair 关系速查

| 密钥 | 归属 | 用途 |
|------|------|------|
| Co-Signer Identity Private Key | Co-Signer 程序内部（KMS 加密存 DB） | 签署发给 Callback 服务的请求 |
| Co-Signer Identity Public Key | `export-public-key` 导出 → 写入 Worker Secret | Callback 服务验证 Co-Signer 请求签名 |
| Callback Private Key | 你生成，`callback_private.pem` | Callback 服务签署响应 |
| Callback Public Key (biz_pubkey) | 你生成，`callback_public.pem` → 上传 Console | Co-Signer 验证 Callback 服务响应签名 |
| Safeheron Platform Public Key | Safeheron 提供（`platform_pub_key`） | 验证 Safeheron API 响应签名 |

---

## 十一、常用命令速查

```bash
# 查看状态
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh status

# 查看激活码
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh view-activation-code

# 导出 Co-Signer 公钥
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh export-public-key

# 同步 Callback 配置（Console 更新 Callback URL 后生效，无需重启）
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh callback-sync

# 查看 Callback 当前配置
docker exec safeheron-api-cosigner bash /opt/project/co_signer.sh callback-view

# 实时日志
docker logs -f safeheron-api-cosigner

# 重建容器（更新 .env 后必须用这个，docker restart 不会重读 .env）
docker compose -f docker-compose-cosigner.yml up -d --force-recreate api_cosigner

# 查询 MySQL（调试用）
docker exec safeheron-api-cosigner-db mysql -u root -p<password> safeheron_gm_mpc_client_api -e "SELECT * FROM mpc_client_co_signer_config\G"
```
