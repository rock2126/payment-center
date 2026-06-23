---
title: 前端与运营后台职责
module: frontend
type: concept
updated: 2026-06-23
sources:
  - docs/系统架构设计文档.md
  - mullet-frontend/src/
  - mullet-manager/src/
---

## 概述

本仓库包含两个 React/UmiJS 客户端，共用 trade-core / blade-auth / trade-crm 后端，充提部分直连 **backend Worker**。

| 项目 | 用户 | 技术 |
|------|------|------|
| `mullet-frontend/` | 交易员 | React 18 + UmiJS Max v4 + Privy + MobX |
| `mullet-manager/` | 运营/风控 | React 18 + UmiJS + Ant Design Pro |

## mullet-frontend 业务模块

```mermaid
flowchart LR
    subgraph FE["mullet-frontend"]
        A["登录 Privy"] --> B["交易/行情"]
        B --> C["资产/充提"]
        C --> D["金库/LP"]
    end
```

| 模块 | 关键能力 | 后端依赖 |
|------|---------|---------|
| 登录 | Privy 社交/钱包登录 → blade-auth JWT | `blade-auth` grant_type=privy_token |
| 交易 | TradingView 图表、下单、持仓 | `trade-core` REST + WebSocket 行情 |
| 资产 | 余额、流水、MUSD 展示 | `trade-core` |
| 充值 | 展示多链地址、轮询到账 | Worker `deposit-address`、`deposit-monitor` |
| 提现 | 提交出金、OTP、状态跟踪 | `trade-core` + Worker |
| 金库/LP | MXLP 申购赎回 | `trade-core` + `ISolanajClient.lpRedeemExecute` |
| Web3 | `@solana/web3.js`、Anchor、ethers/viem、tronweb | 链上只读 / Privy 签 |

### 关键 Hooks / Services

| 文件 | 用途 |
|------|------|
| `hooks/useServerWallet.ts` | 服务端钱包状态 |
| `services/serverWalletService.ts` | Worker 钱包 API |
| `hooks/web3-query/use-lp-manage.tsx` | LP 管理 |
| `components/dialog/transaction-status-tracking-dialog.tsx` | 交易状态跟踪 |

## mullet-manager 业务模块

| 模块 | 职责 | 后端 |
|------|------|------|
| 用户/KYC | 用户列表、认证 | `trade-crm` |
| 出金审核 | 审核队列、通过/拒绝 | `trade-core` → 触发 sync 表写入 |
| 充值管理 | 异常充值、补单 | Worker + trade-core |
| 代理/返佣 | 团队、层级、佣金 | `trade-agent` |
| 活动 | 赠金、竞猜 | `trade-activity` |
| 平台钱包 | 热冷钱包余额、对账 | Worker admin API |
| 系统用户 | 管理员、权限 | `blade-system` |

多品牌支持：Mullet / Lynfoo / MrGold（`config/` 品牌切换）。

## API 边界（前端视角）

| 类型 | 基路径 | 用途 |
|------|--------|------|
| 业务 REST | `/api/trade-core`、`/api/trade-crm` | 交易、账户 |
| 鉴权 | `/api/blade-auth` | 登录、Token 刷新 |
| 支付/链 | Worker `/api/*` 或网关 `/api/payment` | 充提、地址 |
| 代理 | `/api/agent` | 邀请、返佣 |
| 行情 WS | trade-core WebSocket | 实时报价 |

## 与链上仓库其他模块的关系

- 用户**不直接**调用 `trade-solana` Feign（内网微服务）
- 充值页打开 → Worker 标记热钱包 → 加速 [[wallet/deposit-flow]] 检测
- 出金提交 → trade-core 记账 → manager 审核 → [[wallet/withdrawal-flow]] 上链

## 相关链接

- [[system/overview]] — 五条业务线
- [[wallet/deposit-flow]] / [[wallet/withdrawal-flow]] — 用户可见资金流
- [[backend/worker-overview]] — 前端直连 Worker API
- `backend/API_DOC_FRONTEND.md` — 前端 API 明细
