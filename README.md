# Web3 出入金管理平台

一个面向 Web3 交易业务的多链出入金管理平台，负责用户钱包、链上入金识别、资金入账、出金审批与执行、跨链与换币、资金流水、对账和资产监控。

平台以 `backend/` 为核心资金服务，配套 Solana 链上合约。它可以独立提供钱包与资金接口，也可以通过 HTTP、Webhook 和 WebSocket 接入交易系统。

## 主要能力

### 入金管理

- 为用户创建和管理 Solana、EVM、TRON 多链收款钱包和收款地址。
- 监控链上 USDC、USDT 等资产的到账情况，按链上确认数推进订单状态。
- 支持 Solana 直接入金，以及按配置启用的 Swap、跨链桥接入金路径。
- 入金检测结果写入资金流水和订单表，并通过 WebSocket 推送状态变化。
- 入金完成后可触发 MUSD 发放、归集和交易服务回调。

### 出金管理

- 提供出金手续费预估、地址校验、OTP/钱包签名验证和出金申请。
- 按金额和风控策略执行自动审批、人工审批或多方签名审批。
- 通过 Privy、Safeheron MPC 等签名和托管能力执行多链出金。
- 跟踪打包、链上确认、失败、退款和回调状态，支持失败重试。
- 支持 Solana 到 EVM、TRON 等网络的跨链出金，以及出金前的 Swap。

### 资金与运营管理

- 统一查询入金、出金、Swap、Bridge 和结算流水。
- 管理币种、链网络、渠道、费率、限额、入金/出金开关和自动审批规则。
- 提供出入金订单、渠道订单、待跨链交易、待上账资产、用户资产和资金统计。
- 提供对账批次、差异金额、补单、人工入账和出金退款处理。
- 监控热钱包、冷钱包、归集钱包、MUSD 钱包和 Gas 余额，并支持告警。

## 系统架构

```mermaid
flowchart TB
    Partner[交易服务 / 合作方] --> API[backend\nCloudflare Workers + Hono]
    API --> Ledger[资金流水与出入金订单\nD1 + Drizzle ORM]
    API --> Wallet[Privy / Safeheron / Cobo\n钱包、托管与签名]
    API --> Chain[Solana / Ethereum / BSC / TRON\n链上 RPC 与区块浏览器]
    API --> Route[Swap / Bridge\nJupiter / LI.FI / deBridge]
    API --> Contract[Solana 合约\nMUSD / 资金结算]
```

一次典型的入金链路如下：

1. 用户获取平台为其分配的链上收款地址。
2. `backend` 通过定时任务或查询接口扫描链上交易。
3. 服务校验收款地址、币种、金额、交易哈希和确认数，并进行幂等写入。
4. 根据通道配置执行直接入账、Swap 或 Bridge。
5. 更新资金流水和订单状态，通过 WebSocket 或回调通知业务系统。

一次典型的出金链路如下：

1. 用户提交目标地址、链、币种和金额，系统返回费用预估并校验限额。
2. 服务执行地址、余额、风控和制裁筛查。
3. 小额请求自动审批；达到策略阈值的请求进入运营或 MPC 审批。
4. 使用配置的签名/托管服务广播交易，持续轮询链上状态。
5. 成功完成账务扣款；失败则按策略重试或执行 MUSD/余额退款。

## 仓库结构

| 目录 | 作用 | 主要技术 |
| --- | --- | --- |
| [`backend/`](./backend/) | 核心出入金 API、链上监控、资金流水、定时任务和 Webhook | TypeScript、Cloudflare Workers、Hono、Drizzle、D1 |
| [`mullet-contracts/`](./mullet-contracts/) | Solana 链上合约和合约工具 | Rust、Anchor、Solana |

## 后端 API 分层

所有接口的完整定义以 [`backend/src/index.ts`](./backend/src/index.ts) 和 [`backend/dev_openapi.yaml`](./backend/dev_openapi.yaml) 为准。

| 路径 | 职责 | 典型调用方 |
| --- | --- | --- |
| `/api/fund-flow` | 用户资金汇总、流水、订单详情和费用预估 | 交易服务、合作方 |
| `/api/deposit` | 收款地址、支持链和支持币种 | 交易服务、合作方 |
| `/api/withdraw` | 出金支持链、币种和配置 | 交易服务、合作方 |
| `/api/deposit-monitor` | 链上入金扫描、历史和待跨链任务 | 内部服务、Cron |
| `/api/v1` | 钱包、充值、提现、转账和交易状态 | 业务系统、合作方 |
| `/api/swap` | Swap 报价、构建交易和订单状态 | 交易服务、内部任务 |
| `/api/debridge-bridge` | 跨链报价、执行和状态查询 | 交易服务、内部任务 |
| `/api/trade-payment/paymentApi` | 出入金、渠道、对账、报表和资产 API | 运营系统、内部服务 |
| `/api/wallet-sponsor` | Solana Gas、TRON Energy 等钱包赞助 | 内部服务、后台任务 |
| `/api/settlement` | 交易结算和资金变更回调 | 业务系统 |
| `/webhook/safeheron`、`/webhooks` | Safeheron、Privy 等外部回调 | 托管服务 |
| `/ws` | 入金和交易状态实时推送 | 集成方、运营系统 |

管理接口使用 `X-API-Key` 或配置的内部服务凭证；用户资金接口使用 Privy 用户凭证；Webhook 使用各服务的签名校验。具体鉴权要求以接口实现和环境配置为准。

## 数据与状态

出入金服务使用 D1 保存核心资金数据，Drizzle schema 位于 [`backend/src/database/`](./backend/src/database/)，迁移位于 [`backend/drizzle/`](./backend/drizzle/)。主要数据包括：

- `user_deposit_addresses`：用户多链收款地址和钱包绑定。
- `chain_deposits`：链上入金检测、确认数和订单状态。
- `withdrawals`：出金申请、审批、链上执行和失败退款。
- `ledger_events`、`user_balances`、`user_transactions`：资金流水、余额和用户交易记录。
- `swap_orders`、`bridge_orders`：Swap 与跨链订单。
- `channel_configs`、`channel_token_configs`、`token_configs`：渠道、链、币种和费率配置。
- `reconciliation_batches`：对账批次和差异处理。
- `platform_wallets`、`collection_tasks`、`gas_transactions`：平台钱包、归集任务和 Gas 资金。
- `musd_deposit`、`musd_tasks`、`safeheron_transactions`：MUSD 发放、托管交易和回调状态。

## 多链与外部服务

当前代码主要覆盖以下网络和资产，实际可用范围由数据库配置和环境开关共同决定：

- Solana：USDC、USDT，以及 MUSD 相关结算。
- Ethereum：USDC、USDT。
- BSC：USDC、USDT。
- TRON：USDT；TRON USDC 当前不作为入金资产使用。

系统集成的外部能力包括 Privy 用户/托管钱包、Safeheron MPC、Cobo WaaS（兼容旧链路）、AWS KMS、Jupiter、LI.FI、deBridge、Ankr、TronGrid，以及 CatFee/TronSave 等 Gas 或 Energy 服务。密钥、私钥、Webhook 地址和数据库凭证必须通过 Cloudflare Secrets 或部署环境注入，不能写入源码和 README。

## 定时任务与监控

Cloudflare Worker 的 Cron 负责入金扫描、确认推进、任务重试、跨链状态更新、资金归集、钱包余额检查、Gas 监控、策略审计和定期对账。生产环境的 Cron 配置以 [`backend/wrangler.toml`](./backend/wrangler.toml) 为准。

重点监控对象包括：

- 入金待确认、重复交易和链上回执异常。
- 出金热钱包、归集钱包、MUSD 钱包和 Gas 钱包余额。
- Safeheron 回调、Co-Signer 审批和交易状态。
- Swap/Bridge 订单超时、失败重试和跨链资金滞留。
- 三方账务、链上资产和内部流水之间的对账差异。

## 本地开发

### 后端 Worker

环境要求：Node.js 20+、npm 和 Cloudflare Wrangler。不要把真实密钥写入仓库；本地配置使用模板文件和本地 secret。

```bash
cd backend
npm ci
npm run dev
```

常用检查：

```bash
npm run test:unit
npm run test:workers
npm run verify
```

数据库迁移和 Worker 部署前，先确认使用的环境（development、test 或 production）以及对应 D1 数据库。生产部署需要明确的发布权限和独立的密钥配置。

### Solana 合约

合约目录包含 `mullet-trade-dapp` 和 `mxlp-swap` 两个 Anchor 项目。需要 Rust、Solana CLI 和 Anchor：

```bash
cd mullet-contracts/mullet-trade-dapp
anchor build
anchor test

cd ../mxlp-swap
anchor build
anchor test
```

## 关键文档

- [后端服务说明](./backend/README.md)
- [后端 OpenAPI 定义](./backend/dev_openapi.yaml)
- [Safeheron Webhook 规范](./backend/docs/SAFEHERON_WEBHOOK_SPEC.md)
- [Safeheron MPC 签名方案](./backend/docs/SAFEHERON_MPC_SIGN_SOLANA_MEMO.md)
- [入金端到端验收记录](./backend/docs/SOLANA_DEPOSIT_E2E_ACCEPTANCE_2026-08-01.md)
- [跨链出金实现说明](./backend/docs/CROSS_CHAIN_WITHDRAWAL_IMPLEMENTATION.md)
- [Transfer API 指南](./backend/docs/TRANSFER_API_GUIDE.md)
- [钱包 Gas 赞助指南](./backend/docs/WALLET_SPONSORSHIP_GUIDE.md)
- [MUSD 合约说明](./mullet-contracts/mullet-trade-dapp/MUSD_CONTRACT.md)

## 变更与发布注意事项

- 资金、钱包和签名相关代码的变更需要同时检查后端调用方和数据库迁移。
- 新增链或币种时，需要同步链上监控、币种/渠道配置、费用计算、出金策略和归集策略。
- 生产环境的 API Key、MPC/RSA 私钥、RPC Key、Webhook URL 和数据库访问凭证只能通过 Secret 管理。
- 涉及真实资金、链上广播、数据库写入或生产部署的操作，应先在测试环境完成端到端验收。

## 许可证

各子项目的许可证以对应目录中的 `LICENSE` 文件和第三方依赖许可证为准。
