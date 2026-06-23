---
title: Worker 入金检测 · 分支 · MUSD 发放 · USDC 归集
module: wallet
type: concept
updated: 2026-06-23
tags:
  - worker
  - deposit-monitor
  - musd
  - consolidate
  - privy
  - safeheron
sources:
  - backend/src/routes/deposit-monitor.ts
  - backend/src/services/deposit-issuance.ts
  - backend/src/services/musd.ts
  - backend/src/services/deposit-router.ts
  - backend/src/routes/auto-bridge.ts
  - backend/src/cron/wallet-sweep.ts
  - backend/src/cron/task-retry.ts
  - backend/wrangler.toml
---

## 概述

本文档专门梳理 **backend Worker** 在入金场景下的四步核心逻辑：

1. **检测余额增量** — RPC 查 Token 余额，对比 KV 基线 `current > previous`
2. **按链/币种分支** — Solana USDC 直处理 / Swap / DeBridge / Direct 温钱包
3. **发放等额 MUSD** — `issueMusdToUser`（Safeheron `musd_manager` 或温钱包 SPL Transfer）
4. **归集 USDC** — `consolidateUsdc`（Privy 签，子地址 USDC → 冷钱包/池子）；策略详见下文 [[#钱包归集策略（总览）]]

> 完整端到端（含 Java 轮询、`wallet-recharge`）见 [[wallet/deposit-flow]]。

---

## 入口与调度

| 入口 | 文件 | 触发 | 说明 |
|------|------|------|------|
| **Cron 主通道** | `backend/src/index.ts` | `*/1 * * * *` | 调用 `scanAllWalletDeposits` |
| **扫描实现** | `deposit-monitor.ts` → `scanAllWalletDeposits` | 上者 | 只扫 KV `deposit:hot:*` 热钱包 |
| **单钱包检测** | `deposit-monitor.ts` → `checkWalletDeposits` | 扫描/API/sweep 共用 | **核心函数** |
| **前端/API 轮询** | `deposit-monitor.ts` Hono routes | HTTP | 用户打开充值页时可主动触发 |
| **兜底 sweep** | `cron/wallet-sweep.ts` | `*/5 * * * *` | 有余额地址直接调 `checkWalletDeposits`（绕过 hot 门） |
| **任务重试** | `cron/task-retry.ts` | cron | 失败时重试 `issueMusdToUser` / `consolidateUsdc` |
| **手动补单** | `routes/musd-routes.ts` | 运营 API | 复用 `issueMusdToUser` |

```
index.ts cron */1
    └── scanAllWalletDeposits()
            └── checkWalletDeposits(env, chain, address, userId)   ← 一切链上处理的中心

wallet-sweep cron */5
    └── checkWalletDeposits(env, 'solana', address, userId)      ← 绕过 hot，防漏单
```

---

## 核心函数：`checkWalletDeposits`

**文件**：`backend/src/routes/deposit-monitor.ts`（约 L409–916）

### 流程总览

```
checkWalletDeposits(chain, walletAddress, privyUserId)
│
├── 遍历 TOKEN_CONFIG[chain] 各 symbol (USDT/USDC)
│
├── RPC 查当前余额
│   ├── tron  → checkTronTokenBalance
│   ├── solana → checkSolanaTokenBalance
│   └── evm   → checkEvmTokenBalance
│
├── KV 读基线 deposit:balance:{chain}:{symbol}:{address}
│
├── if current > previous  ──► 检测到充值 diff
│   ├── getSolanaDepositTransaction (仅 Solana，解析 txHash)
│   ├── KV 更新基线 + 写 deposit:event
│   ├── saveDepositToD1()          ← 写 deposits / ledger
│   ├── [分支 A] EVM/TRON + Direct → issueMusdToUser
│   ├── [分支 B] Solana USDC       → issueMusdToUser + consolidateUsdc
│   └── [分支 C] Solana 非 USDC    → auto-swap → USDC（中间态）
│
└── else（无增量）
    ├── 更新 KV 基线
    ├── 存量非 USDC → auto-swap
    └── Solana USDC 残留 > 0 → 兜底 consolidateUsdc（只归集，不发 MUSD）
```

### 余额检测

| 项 | 值 |
|----|-----|
| Token 配置 | `TOKEN_CONFIG`（L32–49）：tron/ethereum/bsc/solana 的 USDT/USDC mint + decimals |
| KV 基线 key | `deposit:balance:{chain}:{symbol}:{walletAddress}` |
| 判定 | `BigInt(current) > BigInt(previous)` → `diff = current - previous` |
| Solana 签名 | `getSolanaDepositTransaction`（L215+）：查 Token Account 的 `getSignaturesForAddress` |
| 防重复检测 | 检测到增量后**立即** `KV.put(balanceKey, currentBalance)`（L493） |

### 热钱包门控

`scanAllWalletDeposits`（L2028+）仅扫描带 `deposit:hot:{chain}:{address}` 的钱包。  
用户打开充值页时前端写入该 KV（TTL ~30min）。**wallet-sweep 不受此限制**。

---

## 分支矩阵（链 × 币种 × 开关）

环境变量（`wrangler.toml` / `Env`）：

| 变量 | 默认 | 作用 |
|------|------|------|
| `DEPOSIT_DIRECT_ENABLED` | `true` | Solana USDC 到账是否发 MUSD |
| `DEPOSIT_SWAP_ENABLED` | `true` | Solana 非 USDC 是否 Jupiter/LiFi swap |
| `DEPOSIT_DEBRIDGE_ENABLED` | `true` | 非 Solana 是否走 DeBridge（false = Direct 温钱包直发 MUSD） |

| 链 | 币种 | 条件 | 行为 | 写 deposits? | 代码位置 |
|----|------|------|------|-------------|---------|
| **Solana** | USDC | `DEPOSIT_DIRECT_ENABLED != false` | `issueMusdToUser` → `consolidateUsdc` | ✅ 最终态 | L583–767 |
| **Solana** | USDT 等 | `DEPOSIT_SWAP_ENABLED != false` | swap-withdrawal / LiFi → USDC | ❌ 中间态 | L769–838 |
| **ETH/BSC/TRON** | USDT/USDC | `DEPOSIT_DEBRIDGE_ENABLED != true` | Direct：`issueMusdToUser`（温钱包/Safeheron） | ✅ remap 为 SOL 地址 | L525–580 |
| **ETH/BSC/TRON** | USDT/USDC | `DEPOSIT_DEBRIDGE_ENABLED == true` | auto-bridge DeBridge → Solana USDC | ❌ 中间态 | `auto-bridge.ts` |
| **任意** | — | 无增量但 SOL USDC>0 | 残留兜底 `consolidateUsdc` | ❌ 不重复记账 | L879–907 |

**中间态不写 deposits**（L1071–1073）：

```typescript
const isConversionIntermediate =
  (chainId === 'SOL' && deposit.token !== 'USDC') ||
  (chainId !== 'SOL' && env.DEPOSIT_DEBRIDGE_ENABLED === 'true');
```

最终以 **SOL_USDC 到账**时统一写表 + 发 MUSD + 通知 Java。

### 分支流程图

```
                    ┌─────────────────┐
                    │ 余额 delta 检测  │
                    └────────┬────────┘
                             │
         ┌───────────────────┼───────────────────┐
         ▼                   ▼                   ▼
   Solana USDC         Solana 非 USDC      ETH/TRON/BSC
         │                   │                   │
         │              Jupiter/LiFi         DeBridge 开?
         │              swap→USDC                │
         │              (不写 D1)         ┌──────┴──────┐
         │                   │            ▼             ▼
         │                   │        跨链桥        Direct
         │                   │       (不写D1)    issueMusd
         │                   │            │       remap→SOL
         └─────────┬─────────┴────────────┘
                   ▼
         issueMusdToUser (等额 MUSD)
                   │
                   ▼
         consolidateUsdc (USDC→冷/池)
                   │
                   ▼
         saveDepositToD1 (若最终态)
```

---

## MUSD 发放：`issueMusdToUser`

**文件**：`backend/src/services/deposit-issuance.ts`（L54–91）

### 调用方

| 调用方 | 场景 |
|--------|------|
| `deposit-monitor.ts` L553, L652, L1209 | Solana USDC / Direct EVM/TRON / saveDepositToD1 路径 |
| `debridge-bridge.ts` | DeBridge 完成后补发 |
| `musd-routes.ts` | 手动补单 |
| `task-retry.ts` | 失败重试 |

### 实现路径

```
issueMusdToUser(env, amount: bigint, tradeAccountId)
│
├── getPlatformWallet(MUSD_MANAGER)
├── getUserSolanaWallet(tradeAccountId)  → Privy 子地址
│
├── [优先] Safeheron musd_manager
│   └── createTransaction(SOL_MUSD, from manager → user ATA)
│       返回 { txHash, signer: 'safeheron' }
│
└── [回落] transferMusdFromWarmVault
    └── musd.ts L850：温钱包 Keypair SPL Transfer → 用户 MUSD ATA
        返回 { txHash, signer: 'warm_vault_fallback' }
```

**链上本质**：均为 **SPL Token Transfer**（非 mint 新币），从平台 MUSD 备付金转到用户 Privy 子地址 ATA。

温钱包回落实现：`backend/src/services/musd.ts` → `transferMusdFromWarmVault`（L850–885）

- 温钱包签名 + 付 rent（创建用户 ATA 若不存在）
- `buildSplTransferIx(warmVaultAta → userAta)`

### Solana USDC 双路径协调

MUSD 可能在两处被触发，靠 **`musd:mint:dedup:{txHash}`** 防双发：

1. **`checkWalletDeposits`**（L583–767）：delta 检测后立即写 dedup → `issueMusdToUser` → `consolidateUsdc`
2. **`saveDepositToD1`**（L1181–1209）：写 deposits / `completeDeposit` 后再次 `issueMusdToUser`

典型顺序：`saveDepositToD1` 先执行（L503），先写 dedup；随后 `checkWalletDeposits` 块见 dedup 已存在 → **仅补做归集**（L591–606）。

### 桥接补偿金额

跨链到账 USDC 可能少于源链入金。auto-bridge 写入 KV：

- Key：`bridge:origin:sol:{solanaAddress}`
- Value：`{ amount, chain, token }`（原始 6 位精度 micro units）

`checkWalletDeposits` / `saveDepositToD1` 读取后：`mintAmount = max(origin.amount, arrived)`，差额记入 `depositCompensations`。

---

## 钱包归集策略（总览）

用户充值后，平台要把 **Privy 子地址上的 Solana USDC** 收到平台金库（Safeheron 冷钱包或 LB/LD 池子）。归集不是单独 cron「盲扫转账」，而是嵌在入金管线里、与 **MUSD 发放** 协调执行。

### 归集什么、归到哪里

| 维度 | 策略 |
|------|------|
| **资产** | 仅 **Solana USDC**（SPL）。Solana USDT 必须先 swap 成 USDC，**禁止**直接 sweep USDT |
| **来源** | 用户 **Privy Solana 子地址** USDC ATA |
| **目标（优先）** | `PlatformWalletType.USDC_COLD`（Safeheron USDC 冷钱包） |
| **目标（回落）** | `LB_LD_WALLET_ADDRESS`（协议金库，6 钱包未就绪时的现网行为） |
| **签名** | **Privy** 签 transfer authority（用户子地址转出）；**faucet**（`SOLANA_FAUCET_PRIVATE_KEY`）付 gas / 创建目标 ATA rent |
| **链上动作** | SPL Token Transfer（`sweepUsdcToAddress`，`musd.ts` L964–1027） |

非 Solana 链（ETH / BSC / TRON）**不做**用户子地址 → 金库的链上归集；资金经 **DeBridge 跨链** 或 **Direct 温钱包直发 MUSD**，最终在 Solana USDC 到账后走同一套 `consolidateUsdc`（需求文档 V2.0 §4.2「无中间归集」）。

### 何时触发（四条路径）

```
                    ┌──────────────────────────────────────┐
                    │     用户子地址 Solana USDC 有余额      │
                    └───────────────────┬──────────────────┘
                                        │
     ┌──────────────────────────────────┼──────────────────────────────────┐
     ▼                                  ▼                                  ▼
 [路径 1] 主路径                   [路径 2] dedup 补归集              [路径 3] 残留兜底
 cron */1 热钱包 / delta           MUSD 已发、归集未完成              无新 delta 但链上 USDC>0
 checkWalletDeposits              alreadyMinted 分支                  else 分支 L879–907
     │                                  │                                  │
     └──────────────────┬───────────────┴───────────────┬──────────────────┘
                        ▼                               ▼
              issueMusdToUser → consolidateUsdc   仅 consolidateUsdc（不发 MUSD）
                        │
     [路径 4] wallet-sweep cron */5 ──► 全量扫 D1 活跃 SOL 地址
              有余额且 userId 已知 ──► checkWalletDeposits（绕过 hot 门，走路径 1/2/3）
```

| 路径 | 触发 | 文件 | 归集金额 | 是否发 MUSD |
|------|------|------|----------|-------------|
| **1 主路径** | `current > previous`（Solana USDC delta） | `deposit-monitor.ts` L583–767 | 本笔 `diff` | ✅ 先发 MUSD，成功后再归集 |
| **2 dedup 补归集** | `musd:mint:dedup` 已存在但 `consol:done` 未写 | 同上 L591–606 | 本笔 `diff` | ❌ 只补归集 |
| **3 残留兜底** | 无 delta，链上 USDC > 0（KV 高水位卡单） | 同上 L879–907 | **链上全额** `currentBigInt` | ❌ 只归集，不写 deposits |
| **4 cron 兜底** | `*/5 * * * *`，D1 全量活跃 SOL 地址 | `cron/wallet-sweep.ts` | 由 `checkWalletDeposits` 决定 | 走路径 1–3，**不盲转** |

**路径 4 的设计变更（重要）**：旧版 sweep 直接 `sendSolanaTokenTransfer` 把 USDC 扫进金库，会与 `deposit-monitor`（只扫 `deposit:hot` TTL ~30min）竞态，导致「币已进池、MUSD 未发、业务未上账」。现改为对有余额地址调用 **`checkWalletDeposits`**，保证 **先入账管线（发 MUSD + 写 D1）再归集**。

### 执行顺序与失败策略

**实际顺序（用户优先）**：`issueMusdToUser` 成功 → `consolidateUsdc`（`deposit-monitor.ts` L716–738）。

| 步骤结果 | 行为 |
|----------|------|
| MUSD 失败 | 删 `musd:mint:dedup`，下轮重试；USDC 留子地址 |
| MUSD 成功、归集失败 | MUSD 已给用户；KV 基线回退 `previousBalance`，下轮重试归集；USDC 留子地址（安全） |
| 归集成功 | 写 `consol:done:{txHash}`（7d）；基线回退 post-归集值 |

这与需求文档 V2.0 注释块（L646「先归集再发 MUSD」）**不一致**——以 L716–738 实现为准。

### `wallet-sweep` Cron 策略

**文件**：`backend/src/cron/wallet-sweep.ts` → `runWalletSweep`（`index.ts` cron `*/5 * * * *`）

| 项 | 值 |
|----|-----|
| **当前启用范围** | **仅 Solana USDC**（EVM native / ERC-20 / TRON 归集函数保留但 **未调用**，避免与 DeBridge 重复搬运） |
| **地址来源** | D1 `userDepositAddresses`（`chainId=SOL`, `status=active`，上限 10k） |
| **余额扫描** | 本地推导各地址 USDC ATA → `getMultipleAccounts` 批量查（每批 100） |
| **最小阈值** | `MIN_SOL_TOKEN = 0.01` USDC（低于跳过，避免 gas 超过转出额） |
| **并行度** | `CONCURRENCY = 5` |
| **无 userId** | 跳过（`userId === 'unknown'` 时不入账，防未上账扫走） |
| **归集目标** | 与 `consolidateUsdc` 相同：`usdc_cold` → `LB_LD_WALLET_ADDRESS` |

文件头注释仍提到 `sweep:done:{walletId}` 24h 防重与 `SWEEP_BATCH` 批次游标——**Solana 主路径已不再使用**（改为全量扫描 + 走入账管线）；EVM/TRON sweep 函数内仍保留旧逻辑。

### 幂等 Key

| Key | 用途 |
|-----|------|
| `consol:done:{txHash}` | 本笔充值归集已完成，防重复广播 |
| `consol:residual:solana:USDC:{addr}` | 残留兜底 180s 短锁，防与主路径异步竞态 |
| `musd:mint:dedup:{txHash}` | MUSD 已发；路径 2 在此命中后补归集 |

失败重试：`cron/task-retry.ts` 可重试 `consolidateUsdc`（与 `issueMusdToUser` 并列）。

---

## USDC 归集：`consolidateUsdc`

**文件**：`backend/src/services/deposit-issuance.ts`（L100–129）

### 调用方

| 调用方 | 场景 |
|--------|------|
| `deposit-monitor.ts` L597, L727, L899 | Solana USDC 主路径 / dedup 后补归集 / 残留兜底 |
| `wallet-sweep.ts` | 间接经 `checkWalletDeposits` |
| `task-retry.ts` | 失败重试 |

### 实现路径

```
consolidateUsdc(env, amount: bigint, tradeAccountId)
│
├── assertUserAddressSigner('privy')   ← 必须由用户子地址 Privy 签
├── getPlatformWallet(USDC_COLD)
│
├── [优先] usdc_cold 冷钱包地址
│   └── sweepUsdcToAddress(env, amount, userId, coldAddress)
│
└── [回落] LB_LD_WALLET_ADDRESS
    └── sweepUsdcToLbLd → sweepUsdcToAddress
```

**链上实现**：`backend/src/services/musd.ts` → `sweepUsdcToAddress`（L964–1027）

```
用户 Privy 子地址 USDC ATA
    │ SPL Transfer (用户 Privy sign-only)
    ▼
目标地址 USDC ATA（usdc_cold 或 LB/LD 池子）
    fee payer: SOLANA_FAUCET_PRIVATE_KEY
```

### 执行顺序（Solana USDC 主路径）

代码注释与实现（L716–738）：

> **先发 MUSD 给用户，成功后再归集 USDC。**

```
issueMusdToUser()  ──成功──►  consolidateUsdc()
       │                           │
       │ 失败                      │ 失败：MUSD 已发，USDC 留子地址
       └── 删 dedup，下轮重试      └── KV 基线回退 previousBalance，下轮重试归集
```

归集完成标记：`consol:done:{txHash}`（TTL 7 天）。

### 残留兜底（L879–907）

当 KV 基线卡在高位、delta 门进不去，但链上仍有 USDC：

- 条件：`currentBigInt > 0` 且无新 delta
- **只** `consolidateUsdc`，**不**发 MUSD（铸币由 delta + dedup 负责）
- **不**写 deposits（避免重复上账）

---

## 写库：`saveDepositToD1`

**文件**：`deposit-monitor.ts`（L921+）

| 职责 | 说明 |
|------|------|
| 解析 `tradeAccountId` | `userDepositAddresses` → KV `solana:wallet:by-address:*` → KV 扫描 |
| Direct remap | 非 Solana + Direct：deposits 的 `toAddress` 改写为用户 **Solana** 地址（Java/trade-core 只认 SOL） |
| 中间态跳过 | swap/bridge 进行中不 INSERT deposits |
| Ledger | `recordLedgerEvent(deposit_detected)`；Solana USDC 调 `completeDeposit` |
| 关联表 | `musd_issuances`（pending→confirmed）、`depositCompensations`（桥接损耗补偿） |

---

## KV 防重与状态 Key

| Key | TTL | 用途 |
|-----|-----|------|
| `deposit:balance:{chain}:{sym}:{addr}` | 长期 | 余额基线 |
| `deposit:hot:{chain}:{addr}` | ~30min | 热钱包 cron 扫描 |
| `deposit:event:{chain}:{addr}:{ts}` | 30d | 前端可读最近事件 |
| `musd:mint:dedup:{txHash}` | 7d | 防重复发 MUSD |
| `consol:done:{txHash}` | 7d | 防重复归集 |
| `consol:residual:solana:USDC:{addr}` | 180s | 残留归集短锁 |
| `bridge:origin:sol:{addr}` | 2h | 跨链原始入金金额（补偿用） |

---

## 相关服务（非 deposit-monitor 本体）

| 文件 | 职责 |
|------|------|
| `services/deposit-router.ts` | 入金路径选型抽象（direct / swap / debridge）；询价 API |
| `routes/auto-bridge.ts` | DeBridge 跨链 cron；写 `bridge:origin:sol:*` |
| `routes/debridge-bridge.ts` | DeBridge 订单完成 → `issueMusdToUser` |
| `services/lifiSwapService.ts` | LiFi swap 回落 |
| `routes/swap-withdrawal.ts` | Jupiter swap 主路径（deposit 场景） |
| `services/platform-wallet.ts` | 解析 `MUSD_MANAGER` / `USDC_COLD` 平台钱包 |
| `services/ledger.ts` | `completeDeposit`、`recordLedgerEvent` |

---

## 各方交互（Worker 链上段）

```
  用户                RPC              Worker                 Safeheron           Privy
   │                  │                  │                       │                  │
   │── USDC 转账 ────►│                  │                       │                  │
   │                  │◄── 查余额 ───────│ checkWalletDeposits   │                  │
   │                  │                  │                       │                  │
   │                  │                  │── issueMusdToUser ───►│ SPL MUSD Transfer│
   │                  │◄── 广播 MUSD ────┼───────────────────────│                  │
   │                  │                  │                       │                  │
   │                  │                  │── consolidateUsdc ──────┼─────────────────►│ USDC 签
   │                  │◄── USDC→冷钱包 ──┼───────────────────────┼──────────────────│
   │                  │                  │                       │                  │
   │                  │                  │── saveDepositToD1 ──► D1 deposits        │
```

---

## 源码索引（按职责）

| 职责 | 路径 | 关键符号 / 行号 |
|------|------|----------------|
| 余额检测入口 | `routes/deposit-monitor.ts` | `checkWalletDeposits` ~L409 |
| Token/RPC 配置 | 同上 | `TOKEN_CONFIG` L32, `getRpcUrl` L64 |
| Solana 余额 | 同上 | `checkSolanaTokenBalance` L163 |
| EVM 余额 | 同上 | `checkEvmTokenBalance` L92 |
| TRON 余额 | 同上 | `checkTronTokenBalance` L128 |
| tx 签名解析 | 同上 | `getSolanaDepositTransaction` L215 |
| Solana USDC 主分支 | 同上 | L583–767 |
| Direct EVM/TRON | 同上 | L525–580 |
| Solana swap | 同上 | L769–838 |
| 残留归集 | 同上 | L879–907 |
| 写 D1 | 同上 | `saveDepositToD1` L921 |
| Cron 扫描 | 同上 | `scanAllWalletDeposits` L2028 |
| MUSD 发放封装 | `services/deposit-issuance.ts` | `issueMusdToUser` L54 |
| USDC 归集封装 | 同上 | `consolidateUsdc` L100 |
| 温钱包 SPL MUSD | `services/musd.ts` | `transferMusdFromWarmVault` L850 |
| Privy USDC sweep | 同上 | `sweepUsdcToAddress` L964 |
| 兜底 sweep | `cron/wallet-sweep.ts` | `sweepSolanaUsdc` ~L287 |
| 环境开关 | `wrangler.toml` | L103–105 |

---

## 排查要点

| 现象 | 查什么 |
|------|--------|
| 链上 USDC 到了，没 MUSD | `DEPOSIT_DIRECT_ENABLED`；`musd:mint:dedup` 是否误占；Safeheron/温钱包日志 `[Issuance]` |
| MUSD 有了，USDC 还在子地址 | `consol:done`；归集错误日志；`consolidateUsdc` 目标钱包是否配置 |
| 非 Solana 一直不上账 | 是否在 DeBridge 中间态；查 `auto-bridge` / `bridge:origin:sol:*` |
| cron 不扫 | 地址是否有 `deposit:hot`；或等 wallet-sweep `*/5` |
| 重复 MUSD | 查 `musd:mint:dedup` + `musd_issuances.depositTxHash` UNIQUE |

---

## 相关链接

- [[wallet/deposit-flow]] — 含 Java 轮询与 `wallet-recharge` 全链路
- [[backend/worker-overview]] — Worker Cron 一览
- [[wallet/wallet-creation-flow]] — Privy 子地址与 `userDepositAddresses`
- [[system/architecture]] — 六钱包模型与 Safeheron/Privy 权责
