# mullet_wallet 项目知识库

本目录由 Cursor Agent 维护，记录 **mullet_wallet**（链上执行仓库）的业务线、架构与对接协议，供 LLM Wiki 摄入构建结构化知识图谱。

> 业务账本侧（trade-core）知识见外部仓库 `mullet_bladex_4.8.0/doc/knowledge/trade/solana-integration.md`。  
> 本仓库文档从 **trade-solana + backend Worker** 视角描述同一套协议的对端实现。

## 目录结构

```
doc/knowledge/
├── system/
│   ├── overview.md              # 业务线总览与仓库模块地图
│   └── architecture.md          # 四层架构、部署、存储分布
├── trade/
│   ├── trade-core-integration.md  # 与 trade-core 双向 Feign 协议（本仓库视角）
│   └── trade-solana-sync.md       # trade_solana_sync 队列消费与上链 Cron
├── wallet/
│   ├── wallet-creation-flow.md  # 创建钱包完整流程（SOL/ETH/TRON 三路径）
│   ├── privy-active-wallets-cache-bug.md  # 充值轮询 Redis 缓存漏扫 Bug
│   ├── deposit-flow.md          # 入金端到端（Worker → Java → trade-core）
│   └── withdrawal-flow.md       # 出金端到端
├── backend/
│   └── worker-overview.md       # Cloudflare Worker 业务域与 Cron
└── frontend/
    └── client-overview.md       # mullet-frontend / mullet-manager 职责
```

## 如何接入 LLM Wiki

1. 打开 LLM Wiki 桌面应用，进入目标项目
2. 设置 → Source Watch → 添加监听路径：`<本仓库根目录>/doc/knowledge/`
3. （可选）同时监听 `docs/` 下的架构长文档作为 raw sources
4. Agent 写入新文档后，LLM Wiki 自动触发摄入；也可手动 `POST /api/v1/projects/{id}/sources/rescan`

## 与 trade-core 知识库的对应关系

| 主题 | trade-core 侧（bladex） | 本仓库侧 |
|------|------------------------|---------|
| Feign 协议 | [[trade/solana-integration]]（外部） | [[trade/trade-core-integration]] |
| 上链队列 | 写入 `trade_solana_sync` | [[trade/trade-solana-sync]] 消费 |
| 充值回调 | 接收 `walletRecharge` | [[wallet/deposit-flow]] 发起回调 |
| 创建钱包 | 开户 Feign createWallet（SOL） | [[wallet/wallet-creation-flow]] |
| 出金 | 审核通过后写 sync 表 | [[wallet/withdrawal-flow]] 执行链上 |
| 已知 Bug | — | [[wallet/privy-active-wallets-cache-bug]] |

## 内容来源

- 现有长文档：`docs/系统架构设计文档.md`、`docs/资金链路完整文档.md`
- 对接文档：`mpx-trade/交易上链对接文档.md`
- 源码：`mpx-trade/trade-service/trade-solana/`、`backend/src/`
