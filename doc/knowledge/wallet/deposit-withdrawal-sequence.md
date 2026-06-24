---
title: 入金 + 出金合并时序图
module: wallet
type: concept
updated: 2026-06-24
tags:
  - deposit
  - withdrawal
  - privy
  - safeheron
  - sequence
sources:
  - doc/knowledge/wallet/deposit-flow.md
  - doc/knowledge/wallet/withdrawal-flow.md
  - backend/src/routes/deposit-monitor.ts
  - backend/src/routes/privy-routes.ts
  - backend/src/services/deposit-issuance.ts
  - backend/src/services/withdrawal-router.ts
  - backend/src/index.ts
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/task/PrivyDepositPollingTask.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/listener/TradeSolanaSyncCron.java
  - mpx-trade/trade-service/trade-solana/src/main/java/org/trade/solana/listener/PrivyStatusPollCron.java
---

## 概述

本文档将 **入金（充值）** 与 **出金（提现）** 合并为一张对照时序图，突出：

- **Privy**（用户侧签名）与 **Safeheron**（平台侧签名）在两条链路中的分工
- **Worker Cron** 与 **Java 轮询** 的触发频率
- 入金走 `walletRecharge` 回调；出金走 `trade_solana_sync` + `recordStatusReturn`

> LLM Wiki / 纯 Markdown 阅读器不渲染 Mermaid，**主图用 ASCII**；文末附 Mermaid 版供 Obsidian 阅读模式使用。

---

## 参与方图例

```
  用户          前端           链 RPC        Worker         Privy        Safeheron
  User          Frontend       Chain         (CF Worker)    (用户托管)    (平台托管)
  trade-core    trade-solana   D1/KV
  TC            Java           Storage
```

| 符号 | 含义 |
|------|------|
| `──►` | 同步调用 / 链上转账方向 |
| `◄──` | 回调 / 轮询拉取 |
| `[Cron */N]` | Cloudflare Worker 或 Java 定时任务 |
| `(Privy签)` / `(SH签)` | 签名主体 |

---

## 图 1 — 入金 + 出金全景对照（ASCII）

```
═══════════════════════════════════════════════════════════════════════════════════
                              【入 金 · Solana USDC 直充】
═══════════════════════════════════════════════════════════════════════════════════

  User    Frontend    Chain      Worker       Privy       Safeheron    Java       TC
    │         │         │           │            │            │          │         │
    │         │── 打开充值页 ──────►│            │            │          │         │
    │         │         │           │── KV deposit:hot:* (TTL 30min)      │         │
    │         │         │           │            │            │          │         │
    │── 转 USDC ───────►│           │            │            │          │         │
    │         │         │           │            │            │          │         │
    │         │         │           │◄─ [Cron */1] deposit-monitor ──────│         │
    │         │         │◄─ RPC 查余额 ─────────│            │            │          │         │
    │         │         │           │── KV 基线比对 current>previous       │          │         │
    │         │         │           │            │            │          │         │
    │         │         │           │            │◄─ (SH签) ──│          │         │
    │         │         │           │── issueMusdToUser ─────►│ musd_manager ──► User Sol 地址
    │         │         │           │            │            │  发 MUSD   │          │         │
    │         │         │           │            │            │          │         │
    │         │         │◄─ (Privy签) 归集 USDC ────────────│          │         │
    │         │         │           │── consolidateUsdc ────►│ User Sol ──► usdc_cold
    │         │         │           │            │            │          │         │
    │         │         │           │── INSERT D1.deposits (completed)    │          │         │
    │         │         │           │── ledger 事件          │            │          │         │
    │         │         │           │            │            │          │         │
    │         │         │           │◄── GET /api/v1/deposits/pending ────│ [30s]    │         │
    │         │         │           │── deposits[] ──────────────────────►│          │         │
    │         │         │           │            │            │          │── MySQL 幂等
    │         │         │           │            │            │          │── Feign walletRecharge ──►│
    │         │         │           │            │            │          │         │── 业务余额 +amount
    │         │         │           │            │            │          │         │
    │         │◄── 查余额已更新 ────────────────────────────────────────────────────────────────│
    │         │         │           │            │            │          │         │
    │         │         │           │◄─ [Cron */5] wallet-sweep 兜底归集残留 USDC (可选)         │


═══════════════════════════════════════════════════════════════════════════════════
                              【出 金 · MUSD 提现 (Solana 同链)】
═══════════════════════════════════════════════════════════════════════════════════

  User    Frontend    Chain      Worker       Privy       Safeheron    Java       TC
    │         │         │           │            │            │          │         │
    │── 提交出金申请 ───────────────────────────────────────────────────────────────►│
    │         │         │           │            │            │          │         │── 冻结/扣减业务余额
    │         │         │           │            │            │          │         │── 运营审核通过
    │         │         │           │            │            │          │         │
    │         │         │           │            │            │          │◄─ INSERT trade_solana_sync type=40
    │         │         │           │            │            │          │         │
    │         │         │           │◄── POST /api/v1/withdraw ──────────│ [SyncCron / MQ]
    │         │         │           │            │            │          │         │
    │         │         │           │── 风控 checkWithdrawLimit          │          │         │
    │         │         │           │── (可选) 大额 → 人工审批 WAIT       │          │         │
    │         │         │           │            │            │          │         │
    │         │         │           │            │◄─ (Privy签) ──────────│          │         │
    │         │         │           │── recoverMusdFromUser ─►│ User Sol ──► musd_manager
    │         │         │           │   (MUSD 回收，失败则拦截出金)       │          │         │
    │         │         │           │            │            │          │         │
    │         │         │           │            │            │◄─ (SH签) ─│          │         │
    │         │         │           │── Safeheron 热钱包出金 ────────────►│ usdc_hot ──► User 外部地址
    │         │         │◄─ 广播 txHash ───────│            │            │          │         │
    │         │         │           │── 返回 requestId / txHash ────────►│          │         │
    │         │         │           │            │            │          │         │
    │         │         │           │◄── GET /api/v1/transactions/{id} ──│ [5s~60s 轮询]
    │         │         │           │── status confirmed/failed ────────►│          │         │
    │         │         │           │            │            │          │         │
    │  alt 成功         │           │            │            │          │── recordStatusReturn(true) ──►│
    │         │         │           │            │            │          │         │── 出金 SUCCESS
    │  alt 失败         │           │            │            │          │── recordStatusReturn(false) ─►│
    │         │         │           │            │            │          │         │── withdrawFailRefund 退回余额
    │         │◄── 通知出金结果 ────────────────────────────────────────────────────────────────────────│
```

---

## 图 2 — Privy / Safeheron 签名分工（资金方向）

```
                    ┌─────────────────────────────────────────────────┐
                    │              Solana 链上资产流向                  │
                    └─────────────────────────────────────────────────┘

  【入金】
  外部 USDC ──► [Privy 用户 Sol 地址]
                      │
         Safeheron musd_manager ──(SH签)──► [Privy 用户 Sol 地址]  ← 发 MUSD 1:1
                      ▲
  [Privy 用户 Sol 地址] ──(Privy签)──► Safeheron usdc_cold          ← 归集 USDC

  【出金】
  [Privy 用户 Sol 地址] ──(Privy签)──► Safeheron musd_manager      ← 回收 MUSD
                      │
  Safeheron usdc_hot ──(SH签)──► 用户外部地址                       ← 出 USDC
```

---

## 图 3 — 定时任务对照表

| 任务 | 所在 | Cron | 入金相关 | 出金相关 |
|------|------|------|----------|----------|
| `deposit-monitor` → `scanAllWalletDeposits` | Worker | **每 1 分钟** | RPC 检测余额增量、发 MUSD、归集、写 D1 | — |
| `auto-bridge` / `processDepositAutoSwaps` | Worker | 每 1 分钟 | 非 USDC / 跨链桥中间态 | — |
| `wallet-sweep` | Worker | **每 5 分钟** | 兜底归集残留 USDC | — |
| `PrivyDepositPollingTask` | Java | **每 30 秒** | 拉 `deposits/pending` → `walletRecharge` | — |
| `TradeSolanaSyncCron` | Java | Cron | — | 消费 sync type=40 → `POST /withdraw` |
| `PrivyStatusPollCron` | Java | **5s / 60s** | — | 轮询 `getTransactionStatus` |
| `FundsChangeQueueHandler` | Java | MQ 消费 | — | changeType=2 直调 withdraw（并行路径） |

---

## 图 4 — 两条 Java 对接路径（勿混淆）

```
  ┌─────────────────────────────────────────────────────────────────────────┐
  │  入金：不走 trade_solana_sync                                            │
  │  Worker 写 D1.deposits → Java 轮询 pending → Feign walletRecharge       │
  └─────────────────────────────────────────────────────────────────────────┘

  ┌─────────────────────────────────────────────────────────────────────────┐
  │  出金：走 trade_solana_sync (type=40) 或 MQ changeType=2                 │
  │  Java 调 Worker withdraw → 轮询 status → Feign recordStatusReturn       │
  │  ★ 出金是唯一「链上失败可退款」的 sync 类型                               │
  └─────────────────────────────────────────────────────────────────────────┘
```

---

## 图 5 — Mermaid 版（Obsidian 阅读模式）

<details>
<summary>点击展开 Mermaid 序列图</summary>

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant FE as 前端
    participant C as 链 RPC
    participant WK as Worker
    participant P as Privy
    participant SH as Safeheron
    participant J as trade-solana
    participant TC as trade-core

    rect rgb(230, 245, 255)
        Note over U,TC: 入金 — Solana USDC 直充
        FE->>WK: 打开充值页 → deposit:hot:*
        U->>C: 转入 USDC → Privy 用户地址
        loop Cron 每 1 分钟
            WK->>C: RPC 查余额 vs KV 基线
        end
        WK->>SH: issueMusdToUser (SH 签)
        SH->>P: SPL 发 MUSD → 用户 Sol 地址
        WK->>P: consolidateUsdc (Privy 签)
        P->>SH: SPL 归集 USDC → usdc_cold
        WK->>WK: INSERT D1.deposits
        loop Java 每 30 秒
            J->>WK: GET /deposits/pending
        end
        J->>TC: Feign walletRecharge
        TC->>TC: 业务余额 +amount
    end

    rect rgb(255, 240, 230)
        Note over U,TC: 出金 — MUSD 提现
        U->>TC: 提交出金 → 审核通过
        TC->>J: trade_solana_sync type=40
        J->>WK: POST /api/v1/withdraw
        WK->>P: recoverMusd (Privy 签)
        P->>SH: MUSD → musd_manager
        WK->>SH: 热钱包出 USDC (SH 签)
        SH->>C: 广播 → 用户外部地址
        loop Java 5s~60s 轮询
            J->>WK: GET /transactions/{requestId}
        end
        alt 链上成功
            J->>TC: recordStatusReturn(true)
        else 链上失败
            J->>TC: recordStatusReturn(false) → withdrawFailRefund
        end
    end
```

</details>

---

## 典型延迟（经验值）

| 阶段 | 入金 | 出金 |
|------|------|------|
| 用户操作 → 链上确认 | 链本身（Solana ~秒级） | — |
| Worker 检测/执行 | 最多 ~1 min（Cron） | 审核后 SyncCron 消费（秒~分钟级） |
| Java → trade-core | 最多 ~30s（deposit 轮询） | 轮询确认后即时回调 |
| **端到端** | 链确认 + ~1.5 min | 审核 + 链确认 + 轮询 |

---

## 相关链接

- [[wallet/deposit-flow]] — 入金逐步详解
- [[wallet/withdrawal-flow]] — 出金逐步详解
- [[wallet/worker-deposit-detection-issuance]] — deposit-monitor 检测/MUSD/归集专项
- [[backend/privy-api-reference]] — Privy HTTP 接口清单
- [[backend/safeheron-api-reference]] — Safeheron API / Webhook 清单
- [[backend/worker-overview]] — Worker Cron 全表
