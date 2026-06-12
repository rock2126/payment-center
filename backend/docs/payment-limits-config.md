# 支付限额与费率配置总览（测试用）

> 本文档汇总 backend 中入金 / 出金 / 归集 / 费率 / 风控等全部配置项，含精确取值、源码位置与**测试期望**。
> 取值截至 commit `1790455`（2026-06-11）。修改源码后请同步更新本文档。
>
> **单一事实来源**：入金/出金最低额、出金服务费率统一定义在
> [src/config/payment-limits.ts](../src/config/payment-limits.ts)，业务代码 import 使用，勿再写魔法数字。
> 标注 ✅ 的项为**已在服务端强制执行**（非仅前端展示）。
>
> ⚠️ 行号锚点会随代码改动漂移；若点击跳转不准，以**常量名 / 函数名**为准搜索。稳定币（USDC/USDT）一律按 1:1 视作 USD。

---

## 〇、测试速查表

> 先看这张表跑边界用例，细节见后续各节。**金额单位均为 USD**。

### 入金（充值）

| 用例 | 输入 | 期望结果 | 实际报错 / 现象 |
|---|---|---|---|
| 正常入金 | SOL ≥ 1，ETH ≥ 10，TRON ≥ 20 | 上账，非 Solana 资金随后自动桥接 | 余额增加 |
| 低于链最低额 | TRON 充 19.99 USDT | **不上账、不归集、不桥接** | 资金停在用户充值地址，日志 `Deposit below minimum, not credited` |
| 低于链最低额 | SOL 充 0.99 USDC | 同上 | 资金停在充值地址 |
| 尘埃攻击 | 任意链充 < 0.01 | **直接忽略**（连记录都不写） | 日志 `Dust deposit ignored` |

### 出金

| 用例 | 输入 | 期望结果 | 实际报错 |
|---|---|---|---|
| 正常出金 | SOL/USDC ≥ 10 | 链上转「净额」给收款人 | 收款人到账 = amount − 0.01% |
| 低于最低额 | SOL/USDC 9.99 | **400 拒绝** | `出金金额低于最低限额 10 USDC` |
| 服务费扣减 | 出 100 USDC | 收款人到账 **99.99**，账面扣 100 | 差额 0.01 留在出金热钱包 |
| 大额审批 | ≥ 10000 USDC | **需两人审批后才执行** | 创建 `withdrawal_approvals` 记录，status=WAIT |
| 非 Solana 链出金 | ETH/TRON | **不支持**（仅开放 Solana/USDC） | 链不在 `supportedChains` |

### 时序（测试等待时长，**关键**）

| 动作 | 触发方式 | 等待时长 |
|---|---|---|
| 入金上账 | Safeheron webhook | 近实时 |
| **自动桥接**（非 Solana 入金 → 主通道） | cron `*/1 * * * *` | **≤ 1 分钟** |
| Solana USDC 归集 | cron `*/5 * * * *` | ≤ 5 分钟 |
| 出金 | API 调用即时执行 | 同步返回（大额走审批） |

> 💡 **热钱包 vs 冷钱包**：用户打开充值页会写 `deposit:hot:` 标记 → 每次 cron 都扫，无冷却。
> 冷钱包查到零余额后写 24h 冷却 key（省 RPC），期间不再扫。**测试时自己盯着充值页 = 热钱包路径，每分钟都会扫。**

---

## 一、入金最低额（按链 / 币种）

来源：`MIN_DEPOSIT_USD` —— [payment-limits.ts:16-24](../src/config/payment-limits.ts#L16-L24)；
链配置 `CHAIN_CONFIGS` —— [deposit-address.ts:80-183](../src/routes/deposit-address.ts#L80-L183)

| 链 | USDC 最低 | USDT 最低 | 链级 minDeposit |
|---|---|---|---|
| Solana | **1** | **1** | 1 |
| Ethereum | 10 | 10 | 10 |
| TRON | **20** | **20** | 20 |

- 单位均为 USD；链级 `minDeposit` 与各币种 `minDeposit` 一致。默认值 `DEFAULT_MIN_DEPOSIT_USD = 10`。
- ✅ **已强制执行**：入金 webhook 在反尘埃过滤后按链校验最低额，低于阈值**不上账、不归集**（链上资金保留在用户充值地址）—— [webhook.handler.ts:191-199](../src/services/safeheron/webhook.handler.ts#L191-L199)，取值来自 `getMinDepositUsd()`（按 `coinKey` 前缀解析链名）。
- **反尘埃阈值**：`MIN_DEPOSIT_AMOUNT`，默认 `0.01`，低于此值的入金直接忽略（不写记录）—— [webhook.handler.ts:185-189](../src/services/safeheron/webhook.handler.ts#L185-L189)

---

## 二、出金最低额

来源：`MIN_WITHDRAW_USD` —— [payment-limits.ts:35-42](../src/config/payment-limits.ts#L35-L42)；
链配置 `WITHDRAWAL_CHAIN_CONFIGS` —— [withdraw-config.ts:60-85](../src/routes/withdraw-config.ts#L60-L85)

| 链 | 币种 | 最低出金 |
|---|---|---|
| Solana | USDC | 10 |

- 目前出金配置**只开放 Solana / USDC**，最低 10 USD。默认值 `DEFAULT_MIN_WITHDRAW_USD = 10`。
- ✅ **已强制执行**：两条出金路径均在执行前校验最低额（取值来自 `getMinWithdrawUsd('SOL')`），低于则返回 400 `出金金额低于最低限额 10 USDC`：
  - 直接出金 `POST /api/solana-wallet/transfer` —— [solana-wallet.ts:1085-1087](../src/routes/solana-wallet.ts#L1085-L1087)
  - Swap 出金 `POST /api/swap/withdraw` —— [swap-withdrawal.ts:982-984](../src/routes/swap-withdrawal.ts#L982-L984)
- 余额展示校验（非拦截）：总额 `< 10 USD` 设展示标志 `insufficientBalance` —— [solana-wallet.ts:933](../src/routes/solana-wallet.ts#L933)
- 风控默认 `minWithdrawAmount: '0'`（不额外限制）—— [riskControl.ts:53](../src/services/riskControl.ts#L53)
- **DB 覆盖**：`token_configs.minWithdrawalAmount` / `maxWithdrawalAmount`（默认 `"0"`，0 = 不限）—— [privy-schema.ts:476-477](../src/database/privy-schema.ts#L476-L477)

---

## 三、出金服务费 & 网络费

来源：[fund-flow.ts:463-500](../src/routes/fund-flow.ts#L463-L500)（报价口径），费率常量见 [payment-limits.ts:48-57](../src/config/payment-limits.ts#L48-L57)

### 平台服务费
- `SERVICE_FEE_RATE = 0.0001` → **0.01%**，从出金 USDC 金额中扣除（Gas 由原生代币支付，不从 USDC 扣）。
- `serviceFee = amount × 0.0001`（`calcServiceFee()` 截断到 6 位）；`到账金额 = amount − serviceFee`。
- ✅ **已强制执行**：链上转 `amount − fee` 给收款人，账面扣用户**全额** `amount`，差额（fee）留在出金热钱包：
  - 直接出金：净额转账 `netAmount = amount − serviceFee` —— [solana-wallet.ts:1219-1231](../src/routes/solana-wallet.ts#L1219-L1231)
  - Swap 出金：按净额 swap `swapInputMicro = usdcMicro − feeMicro`（`feeDivisor = 10000`）—— [swap-withdrawal.ts:987-989](../src/routes/swap-withdrawal.ts#L987-L989)
  - 报价接口口径一致 —— [fund-flow.ts:482-486](../src/routes/fund-flow.ts#L482-L486)
- **DB 覆盖**：`token_configs.withdrawalFeeRate`（默认 `"0"`，如 `"0.2"` 表示 0.2%）—— [privy-schema.ts:478](../src/database/privy-schema.ts#L478)

> 📐 测试样例：出 100 USDC → serviceFee = 0.01，收款人到账 99.99，账面扣 100。出 1 USDC（理论值，实际被最低额拦）→ fee = 0.0001。

### 网络费（静态估算表 `feeTable`）

来源：[fund-flow.ts:465-472](../src/routes/fund-flow.ts#L465-L472)（仅用于报价展示，非实际链上 Gas）

| 链 | networkFee | 计费币 | ≈USDC | 预计时间 |
|---|---|---|---|---|
| SOL | 0.000005 | SOL | 0.001 | < 10s |
| ETH | 0.002 | ETH | 5.00 | ~ 30s |
| ARB | 0.0001 | ETH | 0.25 | < 5s |
| BASE | 0.0001 | ETH | 0.25 | < 5s |
| TRON | 1 | TRX | 0.10 | ~ 60s |
| BSC | 0.0005 | BNB | 0.15 | ~ 15s |

### 大额出金审批阈值
- 默认 **10000 USDC**：`LARGE_WITHDRAWAL_THRESHOLD_USDC = 10_000`，`amount ≥ 10000` 需两人审批 —— [withdrawalApproval.ts:22](../src/services/withdrawalApproval.ts#L22)
- fund-flow 报价经 `resolveLargeThreshold(env)` 解析，`env.LARGE_WITHDRAWAL_THRESHOLD_USDC` 可覆盖 —— [withdrawalApproval.ts:25-29](../src/services/withdrawalApproval.ts#L25-L29) · 调用点 [fund-flow.ts:479](../src/routes/fund-flow.ts#L479)

---

## 四、归集触发阈值（按链 / 币种）

来源：[wallet-sweep.ts](../src/cron/wallet-sweep.ts) —— 每 5 分钟 cron（`*/5 * * * *`）

> ⚠️ **当前策略：归集只收 Solana USDC。** orchestrator `runWalletSweep`
> （[wallet-sweep.ts:758](../src/cron/wallet-sweep.ts#L758)）现在**只调用 `sweepSolanaUsdc`**
> （[wallet-sweep.ts:199](../src/cron/wallet-sweep.ts#L199)），
> EVM native / EVM tokens / TRON native / TRON USDT 四个归集已屏蔽（函数保留未删）。
> 非 Solana 链的入金资金改由 **auto-bridge（debridge）路径**搬运，不再走 sweep，避免与桥接重复/吞币。

| 链 | 币种 | 状态 | 触发阈值 / 常量 |
|---|---|---|---|
| Solana | USDC | ✅ 归集中 | 0.01 USDC（`MIN_SOL_TOKEN = 0.01`，[wallet-sweep.ts:30](../src/cron/wallet-sweep.ts#L30)） |
| Solana | USDT | ❌ 不归集 | 须先 swap 成 USDC |
| Ethereum/BSC | 原生币 + USDT/USDC | ⛔ 已屏蔽 | 由 auto-bridge 处理（见第五节） |
| TRON | TRX + USDT | ⛔ 已屏蔽 | 由 auto-bridge 处理（见第五节） |

### 归集目标地址（仅 Solana USDC 生效）
来源：[wrangler.toml:90-97](../wrangler.toml#L90-L97)

| 链 | 目标地址 | 说明 |
|---|---|---|
| Solana (USDC) | `5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS` | 若配置了 USDC 冷钱包则优先冷钱包，否则回落 `LB_LD_WALLET_ADDRESS`（[wallet-sweep.ts:199-209](../src/cron/wallet-sweep.ts#L199-L209)） |
| ~~EVM (ETH/BSC)~~ | `0x1871eaaa7c53194bde15d2948867e86143c8c820` | 已屏蔽（常量保留） |
| ~~TRON~~ | `TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj` | 已屏蔽（常量保留） |

### 批量控制
- `SWEEP_BATCH = 30`（每次 cron 最多处理钱包数，[wallet-sweep.ts:23](../src/cron/wallet-sweep.ts#L23)），并发 `CONCURRENCY = 5`（仅 Solana，[wallet-sweep.ts:294](../src/cron/wallet-sweep.ts#L294)）。

---

## 五、跨链桥接最低额 / 入金桥接闸门

### 入金 → 自动桥接闸门（auto-bridge，主入金通道）

> ⏱️ **调度：cron `*/1 * * * *`（每 1 分钟）** —— 这是主入金/桥接通道，测试非 Solana 入金等待 ≤ 1 分钟。

非 Solana 链的入金由 `processPendingBridges` 扫钱包余额后发起 debridge。✅ **已按入金最低额设闸门**：低于阈值**不桥接，资金留在用户充值地址**（不设零余额冷却，用户充够后下次 cron 即桥）。

| 链 | 桥接闸门 | 精度换算 | 位置 |
|---|---|---|---|
| Ethereum/BSC/Base/Polygon | **$10** | ETH 6 位 / BSC 18 位 | EVM 闸门 [auto-bridge.ts:1992-2002](../src/routes/auto-bridge.ts#L1992-L2002)，取自 `getMinDepositUsd(chain)` |
| TRON | **$20** | 6 位 | TRON 闸门 [auto-bridge.ts:2133-2139](../src/routes/auto-bridge.ts#L2133-L2139)，`TRON_MIN_BRIDGE_AMOUNT` 定义于 [auto-bridge.ts:1841](../src/routes/auto-bridge.ts#L1841)，取自 `getMinDepositUsd('TRON')` |
| （≥1 USDC 但 < 闸门） | 不桥接、**不设冷却** | — | 钱留充值地址，下次 cron 继续扫 |
| （< 1 USDC dust） | 不桥接、**设 24h 冷却**（仅冷钱包） | — | `MIN_BRIDGE_AMOUNT = 1 USDC`（[auto-bridge.ts:1838](../src/routes/auto-bridge.ts#L1838)），热钱包不冷却 |

> 历史问题：此前 EVM/TRON 桥接只认 `MIN_BRIDGE_AMOUNT = 1 USDC` 扁平阈值，导致 <$20 的 TRON、<$10 的 ETH 入金也会触发 debridge（展示用最低额从未被执行）。现已按 `getMinDepositUsd` 设闸门修复。

### 其他桥接路径最低额

| 场景 | 阈值 | 位置 |
|---|---|---|
| DeBridge 桥接最低 | 10 USD | [debridgeService.ts:118](../src/services/debridgeService.ts#L118) `MIN_BRIDGE_AMOUNT = 10_000_000` |
| Solana → 其他链 自动桥接 | 10 USD | [solana-wallet-bridge.ts:229-230](../src/routes/solana-wallet-bridge.ts#L229-L230) |
| Solana → **Tron** 桥接 | **20 USD** | 同上（Tron 目标特判，需两次桥接） |
| Solana 自动归集起桥 | 10 USD | [privy.api.ts:1187](../src/api/privy.api.ts#L1187) `MIN_BRIDGE_AMOUNT_USD = 10` |

---

## 六、风控限额

来源：`DEFAULT_RISK_CONFIG` —— [riskControl.ts:42-59](../src/services/riskControl.ts#L42-L59)

| 项 | 值 |
|---|---|
| 单日桥接次数 | 20 |
| 单日桥接金额 | 100,000 USDC |
| 单日桥接最低额 | 10 USDC（`minBridgeAmount`） |
| 单日出金次数 | 10 |
| 单日出金金额 | 50,000 USDC |
| 单日 swap 次数 | 50 |
| 单日 swap 金额 | 100,000 USDC |
| 最大滑点 | 5.0% |
| 告警：swap / 小时 | 10 |
| 告警：bridge / 小时 | 5 |

---

## 附：相关 Cron 调度

来源：[wrangler.toml:34-41](../wrangler.toml#L34-L41)

| Cron | 周期 | 用途 |
|---|---|---|
| `*/1 * * * *` | 每 1 分钟 | **入金扫描 + auto-bridge（主入金通道）+ swap 订单 + 任务重试** |
| `*/5 * * * *` | 每 5 分钟 | 钱包归集扫描（仅 Solana USDC，全量并行） |
| `*/10 * * * *` | 每 10 分钟 | Faucet gas 钱包余额监控 + Lark 告警 |
| `*/30 * * * *` | 每 30 分钟 | 三方对账 |
| `0 2 * * 7` | 每周日 02:00 | 每周清理 |
| `0 3 * * *` | 每天 03:00 | 全天对账兜底 |
