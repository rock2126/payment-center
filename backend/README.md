# Mullet Finance Backend - Serverless API

Mullet Finance 后端服务是一个基于 Cloudflare Workers 构建的高性能无服务器 API，为 Mullet 跨链出入金协议提供完整的后端支持。集成了 Privy 社交登录与托管钱包、Cobo 机构托管、跨链桥接、KMS 多签、Gas 赞助和 D1 数据库管理。

## 核心功能

### 🔐 用户认证与钱包

- **Privy 集成**: 社交登录（Google/Twitter/Email）+ Privy 托管钱包
- **多链钱包**: Solana、EVM（Ethereum/BSC/Arbitrum）、Tron 钱包生成与管理
- **Session Signer**: 无 Gas 交易签名代理
- **Webhook 处理**: Privy 事件实时处理（钱包创建、交易回调）

### 💸 出入金系统

- **入金监控**: 实时监控 Solana/EVM/Tron 链上入金，自动写账
- **出金流程**: 大额双签审批、风控检查、链上执行
- **自动换汇**: Jupiter（Solana）、deBridge（跨链）自动兑换 USDC
- **资金流管理**: 全链路资金流水追踪与对账

### 🌉 跨链桥接

- **deBridge 集成**: Solana ↔ EVM 跨链桥接报价与执行
- **LI.FI 集成**: Solana 链内跨代币 Swap（非 USDC 入金自动兑换）
- **Auto-Bridge**: 服务端自动桥接（非 Solana USDC → Solana）
- **Server Wallet Bridge**: 服务端钱包自动汇聚资金

### 🏦 机构托管 (Cobo)

- **出金托管**: Cobo MPC 钱包机构级出金
- **余额管理**: Cobo Vault 余额查询与充值
- **交易状态追踪**: Cobo 出金请求全生命周期管理

### 🔑 KMS 多签

- **AWS KMS 集成**: 多签密钥管理，支持硬件级安全
- **双签审批**: 大额出金（≥10,000 USDC）需要运营 + KMS 双签
- **Privy 服务端签名**: Privy Server Wallet MPC 签名

### ⛽ Gas 赞助

- **Solana Gas 赞助**: 用户 USDC 交易免 SOL 手续费
- **Tron Energy 赞助**: TRX 质押 Energy 赞助 USDT 转账
- **GasZip 集成（EVM）**: EVM 链 Gas 赞助

### 📊 数据基础设施

- **Cloudflare D1**: 核心业务数据（用户钱包、交易记录、对账数据）
- **MCP 协议**: Model Context Protocol D1 数据库代理
- **定时任务**: 资金监控、自动桥接、Tron Gas 补充

## 📁 项目结构

```
backend/
├── src/
│   ├── index.ts                    # 主入口和路由配置
│   ├── routes/                     # 业务路由
│   │   ├── trade-payment.ts       # 出入金管理 API（32 个端点）
│   │   ├── fund-flow.ts           # 资金流监控与入金处理
│   │   ├── deposit-monitor.ts     # 链上入金主动监控
│   │   ├── auto-bridge.ts         # 自动跨链兑换（Jupiter/deBridge）
│   │   ├── debridge-bridge.ts     # deBridge 跨链桥接 API
│   │   ├── debridge-monitor.ts    # deBridge 交易状态监控
│   │   ├── swap-withdrawal.ts     # 出金执行
│   │   ├── server-wallet.ts       # Privy 服务端钱包管理
│   │   ├── server-wallet-bridge.ts# 服务端钱包自动桥接
│   │   ├── solana-wallet.ts       # Solana 用户钱包 API
│   │   ├── solana-wallet-bridge.ts# Solana 自动入金汇聚
│   │   ├── tron-wallet.ts         # Tron 钱包管理
│   │   ├── tron-transaction.ts    # Tron 交易签名与广播
│   │   ├── wallet-sponsor.ts      # Gas/Energy 赞助
│   │   ├── session-signer.ts      # Session 签名代理
│   │   ├── kms-routes.ts          # AWS KMS 多签
│   │   ├── privy-routes.ts        # Privy 用户/钱包管理
│   │   ├── privy-webhooks.ts      # Privy Webhook 处理
│   │   └── verify-routes.ts       # 地址/交易验证
│   ├── database/                   # 数据库层
│   │   ├── routes.ts              # 数据库 API 路由 (MCP)
│   │   ├── schema.ts              # D1 数据库模式
│   │   ├── privy-schema.ts        # Cobo/支付 D1 模式
│   │   └── postgres.ts            # Neon PostgreSQL 连接
│   ├── middleware/                 # 中间件
│   │   └── auth.ts                # API Key 认证
│   ├── mcp/                        # MCP 协议支持
│   │   └── routes.ts              # MCP D1 代理路由
│   ├── containers/                 # Durable Objects
│   │   └── index.ts               # 容器路由
│   ├── services/                   # 核心服务
│   ├── config/                     # 配置
│   ├── api/                        # 外部 API 客户端
│   └── cron/                       # 定时任务处理
│
├── drizzle/                        # 数据库迁移
│   ├── d1/                        # 主 D1 迁移
│   └── cobo/                      # Cobo/支付 D1 迁移（0001-0006）
│
├── scripts/                        # 工具脚本
├── test/                           # 测试套件
├── docs/                           # 文档
├── wrangler.toml                   # Cloudflare Workers 配置
├── drizzle.config.ts               # Drizzle ORM 配置（主 D1）
├── drizzle.config.privy.ts         # Drizzle ORM 配置（Cobo D1）
├── tsconfig.json                   # TypeScript 配置
└── Dockerfile                      # Docker 配置
```

## 🛠️ 快速开始

### 环境要求

- **Node.js 20+** 和 npm
- **Cloudflare Workers 账户**
- **Wrangler CLI**: `npm install -g wrangler`

### 1. 项目初始化

```bash
git clone https://github.com/your-org/mullet-projects.git
cd mullet-projects/backend
npm install
```

### 2. 环境配置

```bash
# 复制配置模板
cp wrangler-example.toml wrangler.toml

# 主要配置项：
# - Cloudflare Account ID
# - D1 数据库 ID（主库 + Cobo库）
# - KV Namespace ID
# - Privy App ID & Secret
# - Cobo API Key
# - AWS KMS 配置
```

### 3. 数据库设置

```bash
# 应用迁移（本地）
npm run migrate:d1:local

# 应用迁移（生产）
npm run migrate:d1:prod

# 打开 D1 管理界面
npm run studio:d1
```

### 4. 设置密钥

```bash
# Privy
wrangler secret put PRIVY_APP_SECRET
wrangler secret put PRIVY_WEBHOOK_SIGNING_KEY

# Cobo
wrangler secret put COBO_API_KEY
wrangler secret put COBO_API_SECRET

# AWS KMS
wrangler secret put AWS_KMS_KEY_ID
wrangler secret put AWS_ACCESS_KEY_ID
wrangler secret put AWS_SECRET_ACCESS_KEY
```

### 5. 本地开发

```bash
npm run dev
# 服务运行在 http://localhost:8787
```

## 🚀 开发与部署

### 常用命令

```bash
# 开发
npm run dev              # 启动本地开发服务器（热重载）

# 数据库
npm run migrate:d1:local   # 本地 D1 迁移
npm run migrate:d1:prod    # 生产 D1 迁移
npm run studio:d1          # D1 Studio 管理界面

# 部署
npm run deploy           # 部署到 Cloudflare Workers 生产环境
npm run development      # 部署到开发环境

# 类型生成
npm run cf-typegen       # 生成 Cloudflare Workers 类型定义
```

### 定时任务 (Cron Jobs)

在 `wrangler.toml` 中配置：

```toml
[triggers]
crons = [
     "*/5 * * * *",    # 每 5 分钟 - 入金监控 & 自动桥接
  "*/10 * * * *",   # 每 10 分钟 - Tron Gas 补充
  "0 */4 * * *",    # 每 4 小时 - 定期对账
  "0 2 * * 7"       # 每周日凌晨 2 点 - 清理任务
]
```

## 📡 API 端点概览

### 健康检查

- `GET /` — 服务信息（`Mullet Finance Backend API`）
- `GET /health` — 服务健康状态

### 出入金管理 (`/api/trade-payment/paymentApi/*`)
> 所有端点需要 `X-API-Key: <ADMIN_API_KEY>` 请求头

- `GET /tokenConfig/list` — 支持的代币配置
- `POST /deposit/notify` — 入金通知
- `GET /deposit/list` — 入金记录查询
- `POST /withdrawl/apply` — 发起出金申请
- `POST /withdrawl/approval` — 大额出金审批（运营/KMS 双签）
- `GET /withdrawl/list` — 出金记录查询
- `GET /reconciliation/summary` — 对账汇总
- `POST /reconciliation/batch` — 批量对账
- `GET /channel/list` — 渠道配置
- ...（共 32 个端点，详见 [API_DOC_FRONTEND.md](./API_DOC_FRONTEND.md)）

### 资金流 (`/api/fund-flow`)

- `GET /deposit-monitor` — 入金监控状态
- `POST /process-deposit` — 处理链上入金

### 用户钱包 (`/api/privy`)

- `GET /user/:userId/wallets` — 获取用户所有链钱包
- `POST /user/create` — 创建用户
- `GET /wallet/:address/balance` — 查询钱包余额

### Solana 钱包 (`/api/solana-wallet`)

- `GET /balance/:address` — SOL/SPL Token 余额
- `POST /transfer` — USDC 转账
- `GET /transactions/:address` — 交易历史

### Tron 钱包 (`/api/tron`)

- `GET /balance/:address` — TRX/TRC20 余额
- `POST /transfer` — USDT 转账（含 Energy 赞助）
- `POST /approve` — TRC20 授权

### 跨链桥接 (`/api/debridge`)

- `GET /quote` — 跨链报价（Solana ↔ EVM）
- `POST /bridge` — 发起跨链转账
- `GET /status/:txHash` — 跨链交易状态

### Gas 赞助 (`/api/sponsor`)

- `POST /solana` — Solana 交易 Gas 赞助
- `POST /tron` — Tron Energy 赞助

### KMS 签名 (`/api/kms`)

- `POST /sign` — KMS 多签签名
- `GET /status` — KMS 服务状态

### 数据库 MCP (`/mcp`, `/v1/api/d1`)

- `ALL /mcp/*` — Model Context Protocol D1 代理

### Webhook (`/api/privy/webhook`)

- `POST /privy/webhook` — Privy 事件回调处理

## 🏗️ 技术架构

```
┌──────────────────────────────────────────────────────────────┐
│                  Cloudflare Worker                           │
│               (Hono + TypeScript)                            │
├──────────────────────────────────────────────────────────────┤
│  ├── Trade Payment Routes (/api/trade-payment/*)            │
│  │   ├── 32 个管理端点（X-API-Key 认证）                    │
│  │   ├── 出金审批工作流（双签）                             │
│  │   └── 对账与报表                                         │
│  ├── Fund Flow Routes (/api/fund-flow/*)                    │
│  │   ├── 入金链上监控                                       │
│  │   └── 自动桥接触发                                       │
│  ├── Wallet Routes (/api/privy, /api/solana-wallet, etc.)   │
│  │   ├── Privy 社交登录钱包                                 │
│  │   ├── Solana 钱包操作                                    │
│  │   └── Tron 钱包操作                                      │
│  ├── Bridge Routes (/api/debridge, /api/auto-bridge)        │
│  │   └── deBridge + Jupiter 跨链                           │
│  ├── KMS Routes (/api/kms)                                  │
│  │   └── AWS KMS 多签                                       │
│  └── Database Routes (/mcp, /v1/api/d1)                     │
│      └── MCP D1 Agent (Durable Object)                      │
└──────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌──────────────────────────────────────────────────────────────┐
│              Cloudflare 服务                                 │
├──────────────────────────────────────────────────────────────┤
│  ├── D1 Database (主库 - 用户/订阅数据)                     │
│  ├── D1 Database (Cobo库 - 出入金/对账数据)                 │
│  ├── KV Namespace (会话/缓存)                               │
│  └── Durable Objects (MCP D1 Agent)                         │
└──────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌──────────────────────────────────────────────────────────────┐
│                 外部服务                                      │
├──────────────────────────────────────────────────────────────┤
│  ├── Privy (社交登录 + MPC 托管钱包)                        │
│  ├── Cobo (机构级 MPC 托管出金)                             │
│  ├── AWS KMS (多签密钥管理)                                  │
│  ├── deBridge (跨链桥接)                                    │
│  ├── Jupiter (Solana DEX 聚合)                              │
│  ├── TronGrid (Tron 节点)                                   │
│  ├── LI.FI Protocol (Solana 链内跨代币 Swap)               │
│  ├── Ankr (EVM RPC)                                         │
│  └── GasZip (EVM Gas 赞助)                                  │
└──────────────────────────────────────────────────────────────┘
```

### 技术栈

| 层次 | 技术 |
|------|------|
| **运行时** | Cloudflare Workers (V8) |
| **框架** | Hono.js |
| **ORM** | Drizzle ORM |
| **数据库** | Cloudflare D1 (SQLite) × 2 |
| **缓存/会话** | Cloudflare KV |
| **状态容器** | Durable Objects |
| **认证/钱包** | Privy |
| **机构托管** | Cobo MPC |
| **签名** | AWS KMS |
| **类型验证** | Zod + TypeScript |

## 🛡️ 安全性

- **API Key 认证**: 管理接口需要 `X-API-Key` 请求头
- **Privy 认证**: 用户接口通过 Privy JWT 验证
- **Webhook 签名**: Privy Webhook HMAC 验签
- **双签审批**: 大额出金（≥10,000 USDC）需要运营 + KMS 双签
- **输入验证**: Zod Schema 严格验证所有入参
- **SQL 注入防护**: Drizzle ORM 类型安全查询
- **HTTPS 强制**: 所有连接强制使用 HTTPS
- **环境隔离**: 开发/生产完全隔离

## 📊 出入金数据流

### 入金三路径

```
用户发起入金
     │
     ├── Solana USDC ──────────────→ 直接入账 D1
     │
     ├── Solana 非USDC ────────────→ LI.FI / Jupiter Swap → USDC → 入账
     │
     └── 非Solana (EVM/Tron) ──────→ deBridge 桥接 → Solana → 入账
```

### 出金审批流程

```
用户申请出金
     │
     ├── 金额 < 10,000 USDC ────→ 自动审批 → 链上执行
     │
     └── 金额 ≥ 10,000 USDC ────→ 运营审批 + KMS 双签 → 链上执行
```

详细业务逻辑请参考 [API_DOC_FRONTEND.md](./API_DOC_FRONTEND.md)

## 📚 相关文档

| 文档 | 说明 |
|------|------|
| [API_DOC_FRONTEND.md](./API_DOC_FRONTEND.md) | 完整前端对接 API 文档（中文，v5.1） |
| [SETUP_GUIDE.md](./SETUP_GUIDE.md) | 详细安装与配置步骤 |
| [DATABASE_SETUP.md](./DATABASE_SETUP.md) | 数据库初始化与迁移 |
| [GAS_SPONSORSHIP_SETUP.md](./GAS_SPONSORSHIP_SETUP.md) | Gas 赞助配置指南 |
| [KMS_MULTI_SIGNER_SETUP.md](./KMS_MULTI_SIGNER_SETUP.md) | KMS 多签配置 |
| [PRIVY_SOLANA_SOCIAL_LOGIN.md](./PRIVY_SOLANA_SOCIAL_LOGIN.md) | Privy 社交登录集成 |
| [PRIVY_WEBHOOKS_SETUP.md](./PRIVY_WEBHOOKS_SETUP.md) | Privy Webhook 配置 |
| [TRON_SPONSORSHIP_GUIDE.md](./TRON_SPONSORSHIP_GUIDE.md) | Tron Energy 赞助指南 |

## 🔧 环境变量

```toml
# wrangler.toml [vars]
NODE_ENV = "production"
ADMIN_API_KEY = "your-admin-key"          # 管理接口认证
PRIVY_APP_ID = "your-privy-app-id"        # Privy 应用 ID
COBO_ENV = "production"                    # Cobo 环境
COBO_DEFAULT_VAULT_ID = "..."             # Cobo 默认 Vault
AWS_KMS_REGION = "ap-east-1"             # AWS 区域
MULTI_SIGNER_MODE = "single"             # 签名模式
TRON_INITIAL_FUNDING = "50"              # Tron 初始 TRX（Energy赞助）
MAX_SPONSORED_TX_PER_DAY = "999999"      # 每日最大赞助次数
```

```bash
# Secrets（通过 wrangler secret put 设置）
PRIVY_APP_SECRET
PRIVY_WEBHOOK_SIGNING_KEY
COBO_API_KEY / COBO_API_SECRET
AWS_KMS_KEY_ID / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY
TRONGRID_API_KEY
ANKR_API_KEY
```

## 🚀 部署

```bash
# 完整部署流程
cd backend

# 1. 应用数据库迁移
npm run migrate:d1:prod

# 2. 部署 Worker
npm run deploy
# → https://mullet-backend-serverless-prod.jongun2038.workers.dev
# → https://api.mulletfinance.xyz（自定义域名）
```

### 部署检查清单

- [ ] 更新 `wrangler.toml` 配置
- [ ] 设置所有 Secrets
- [ ] 运行 D1 迁移（主库 + Cobo库）
- [ ] 验证 Privy 配置
- [ ] 验证 Cobo API 连接
- [ ] 测试 `GET /health`
- [ ] 测试出入金核心端点
- [ ] 检查 Cron 任务日志

---

**项目**: Mullet Finance  
**版本**: 2.0.0  
**运行时**: Cloudflare Workers  
**最后更新**: 2026年3月
