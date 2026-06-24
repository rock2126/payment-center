# mullet_wallet 项目知识库

本目录由 Cursor Agent 维护，记录 **mullet_wallet**（链上执行仓库）的业务线、架构与对接协议，供 LLM Wiki 摄入构建结构化知识图谱。

> 业务账本侧（trade-core）知识见外部仓库 `mullet_bladex_4.8.0/doc/knowledge/trade/solana-integration.md`。  
> 本仓库文档从 **trade-solana + backend Worker** 视角描述同一套协议的对端实现。

## 目录结构

```
doc/knowledge/
├── system/
│   ├── overview.md              # 业务线总览与仓库模块地图
│   ├── architecture.md          # 四层架构、部署、存储分布
│   ├── service-topology.md      # 服务进程清单、拓扑图、进程间交互
│   └── external-services-overview.md  # 第三方+内部服务全景（除 Privy/RPC/Safeheron）
├── trade/
│   ├── trade-core-integration.md  # 与 trade-core 双向 Feign 协议（本仓库视角）
│   └── trade-solana-sync.md       # trade_solana_sync 队列消费与上链 Cron
├── wallet/
│   ├── wallet-creation-flow.md  # 创建钱包完整流程（SOL/ETH/TRON 三路径）
│   ├── privy-active-wallets-cache-bug.md  # 充值轮询 Redis 缓存漏扫 Bug
│   ├── deposit-flow.md          # 入金端到端（Worker → Java → trade-core）
│   ├── deposit-withdrawal-sequence.md  # 入金+出金合并时序图（ASCII + Mermaid）
│   ├── worker-deposit-detection-issuance.md  # Worker 检测/MUSD/归集专项
│   └── withdrawal-flow.md       # 出金端到端（含 ASCII 各方交互图）
├── backend/
│   ├── worker-overview.md       # Cloudflare Worker 业务域与 Cron
│   ├── safeheron-api-reference.md  # Safeheron 官方 API + Webhook/Co-Signer + Admin 端点
│   ├── privy-api-reference.md      # Privy /api/v1 对接 + Webhook 事件 + Java 映射
│   └── chain-rpc-reference.md      # Solana / EVM / TRON 链 RPC 方法清单与调用位置
└── frontend/
    └── client-overview.md       # mullet-frontend / mullet-manager 职责
```

## 如何在 Obsidian 中打开

**Vault 根目录必须是 `doc/knowledge/` 本身**，不要打开其子目录或 `doc/mullet-wallet/`。

1. Obsidian → **打开文件夹作为仓库**（Open folder as vault）
2. 选择路径：`<本仓库根目录>/doc/knowledge/`
3. 从 `README.md` 或左侧文件树进入 `system/`、`wallet/` 等子目录
4. 文内 `[[wallet/deposit-flow]]` 等双链链接以 `doc/knowledge/` 为根解析

> **之前打不开的原因**：`.obsidian` 误建在 `doc/knowledge/mullet-wallet/` 子目录（只有默认欢迎页），实际文档在上一级 `doc/knowledge/`。已修正为在正确位置初始化 vault。

### 常见问题

| 现象 | 原因 | 处理 |
|------|------|------|
| 只能看到「欢迎.md」 | 打开了 `mullet-wallet` 子目录 | 改开 `doc/knowledge/` |
| 双链显示红色/未解析 | vault 根目录不对 | 确认根目录含 `wallet/`、`trade/` 文件夹 |
| Mermaid 图不渲染 | 需阅读模式 | 切换到阅读视图（默认支持 mermaid 代码块） |

---

## 如何接入 LLM Wiki

1. 打开 LLM Wiki 桌面应用，进入目标项目
2. 设置 → Source Watch → 添加监听路径：`<本仓库根目录>/doc/knowledge/`
3. （可选）同时监听 `docs/` 下的架构长文档作为 raw sources
4. Agent 写入新文档后，LLM Wiki 自动触发摄入；也可手动 `POST /api/v1/projects/{id}/sources/rescan`

## 与 trade-core 知识库的对应关系

| 主题 | trade-core 侧（bladex） | 本仓库侧 |
|------|------------------------|---------|
| 服务全景 | — | [[system/external-services-overview]] |
| Feign 协议 | [[trade/solana-integration]]（外部） | [[trade/trade-core-integration]] |
| 上链队列 | 写入 `trade_solana_sync` | [[trade/trade-solana-sync]] 消费 |
| 充值回调 | 接收 `walletRecharge` | [[wallet/deposit-flow]] 发起回调 |
| 入金+出金时序 | — | [[wallet/deposit-withdrawal-sequence]] |
| Worker 检测/发币/归集 | — | [[wallet/worker-deposit-detection-issuance]] |
| 创建钱包 | 开户 Feign createWallet（SOL） | [[wallet/wallet-creation-flow]] |
| 出金 | 写 sync 表 | [[wallet/withdrawal-flow]] 执行 + recordStatusReturn |
| Safeheron API | — | [[backend/safeheron-api-reference]] |
| Privy API | — | [[backend/privy-api-reference]] |
| 链 RPC 方法 | — | [[backend/chain-rpc-reference]] |
| 已知 Bug | — | [[wallet/privy-active-wallets-cache-bug]] |

## 内容来源

- 现有长文档：`docs/系统架构设计文档.md`、`docs/资金链路完整文档.md`
- 对接文档：`mpx-trade/交易上链对接文档.md`
- 源码：`mpx-trade/trade-service/trade-solana/`、`backend/src/`
