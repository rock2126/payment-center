---
title: mullet_wallet 业务线总览
module: system
type: concept
updated: 2026-06-23
sources:
  - docs/系统架构设计文档.md
  - docs/资金链路完整文档.md
  - mpx-trade/交易上链对接文档.md
---

## 概述

**mullet_wallet** 是 Mullet 交易平台的**链上执行仓库**，与外部 **trade-core**（业务账本，位于 `mullet_bladex` 仓库）协作。本仓库不负责订单/持仓/余额的业务逻辑，而是：

1. 检测链上入金、发 MUSD、归集 USDC
2. 执行出金广播与跨链桥
3. 消费 `trade_solana_sync` 上链队列，将业务变更镜像到 Solana Memo
4. 通过 Feign 回调 trade-core 上账或回写状态

## 业务线地图

```mermaid
flowchart TB
    subgraph External["外部（非本仓库）"]
        TC["trade-core<br/>业务账本"]
        CRM["trade-crm / blade-auth"]
    end

    subgraph WalletRepo["mullet_wallet 本仓库"]
        FE["mullet-frontend<br/>交易客户端"]
        MGR["mullet-manager<br/>运营后台"]
        SOL["mpx-trade/trade-solana<br/>Java 上链网关"]
        WK["backend<br/>Cloudflare Worker"]
        CT["mullet-contracts<br/>Solana Anchor 程序"]
    end

    subgraph Custody["托管签名"]
        PRIVY["Privy 用户子地址"]
        SAFE["Safeheron 平台钱包 MPC"]
    end

    FE & MGR --> CRM & TC
    TC <-->|Feign 双向| SOL
    SOL -->|HTTP CfWorkersApi| WK
    WK --> PRIVY & SAFE
    WK --> CT
    SOL --> CT
```

## 五条核心业务线

| # | 业务线 | 主模块 | 一句话职责 |
|---|--------|--------|-----------|
| 1 | **交易上链同步** | `trade-solana` / `TradeSolanaSyncCron` | 轮询 `trade_solana_sync`，Memo 上链，回调 `recordStatusReturn` |
| 2 | **入金 / MUSD 发放** | `backend` deposit-monitor + `PrivyDepositPollingTask` | 检测多链充值 → 发 MUSD → 回调 `walletRecharge` |
| 3 | **出金 / 跨链提现** | `backend` withdrawal + `trade-solana` 出金分支 | 审核后链上转出 / DeBridge 跨链，失败退款 |
| 4 | **平台资金运维** | `backend` 结算/返佣/归集/对账 Cron | 六钱包模型、LB/LD 金库、三方对账 |
| 5 | **用户触达** | `mullet-frontend` / `mullet-manager` | 登录、交易 UI、充提、运营审核 |

## 仓库模块对照

| 目录 | 角色 | 关键入口 |
|------|------|---------|
| `mpx-trade/trade-service/trade-solana/` | Java 上链网关（Nacos: `trade-solana`） | `SolanajClientImpl`、`TradeSolanaSyncCron` |
| `backend/` | Cloudflare Worker 链上执行 | `src/index.ts` scheduled、`deposit-monitor.ts` |
| `mullet-frontend/` | 交易客户端 React/UmiJS | Privy 登录、充提、TradingView |
| `mullet-manager/` | 运营后台 | 出金审核、对账、平台钱包 |
| `mullet-contracts/` | Solana 程序 | `mullet-trade-dapp`、`mxlp-swap` |
| `bladex-framework/` | BladeX 微服务框架（依赖） | 非业务代码 |

## 与 trade-core 的边界

| 维度 | trade-core（外部） | mullet_wallet（本仓库） |
|------|-------------------|------------------------|
| 业务真相 | 用户余额、订单、持仓、返佣 | 不持有业务账本 |
| 链上真相 | 仅镜像（Memo signature 回写） | 检测充值、广播交易、持 Privy/Safeheron 签名 |
| 写入 sync 表 | 业务事务内 INSERT | `solana001` 只读轮询 + 状态更新 |
| 充值 | 接收 `walletRecharge` 上账 | Worker 检测 → Java 轮询 → Feign 回调 |
| 出金 | 审核通过后写 WITHDRAWAL sync | 调 Worker 广播，失败回调退款 |

详见 [[trade/trade-core-integration]]。

## 相关链接

- [[system/external-services-overview]] — **第三方与内部服务全景（Jupiter/deBridge/trade-core/Cloudflare 等）**
- [[system/service-topology]] — **服务进程数量、职责与交互拓扑图**
- [[system/architecture]] — 部署拓扑与存储
- [[trade/trade-core-integration]] — Feign 协议（本仓库视角）
- [[trade/trade-solana-sync]] — 上链队列消费
- [[wallet/deposit-flow]] / [[wallet/withdrawal-flow]] — 资金链路
- [[backend/worker-overview]] — Worker Cron 与 API 域
- 外部：trade-core 侧 [[trade/solana-integration]]（`mullet_bladex/doc/knowledge/trade/solana-integration.md`）
