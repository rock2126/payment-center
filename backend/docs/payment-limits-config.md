# 支付限额与费率配置总览

> 本文档汇总 backend 中入金 / 出金 / 归集 / 费率 / 风控等全部配置项，含精确取值与源码位置。
> 取值截至 commit `407499e`（2026-06-10）。修改源码后请同步更新本文档。
>
> **单一事实来源**：入金/出金最低额、出金服务费率统一定义在
> [src/config/payment-limits.ts](../src/config/payment-limits.ts)，业务代码 import 使用，勿再写魔法数字。
> 标注 ✅ 的项为**已在服务端强制执行**（非仅前端展示）。

---

## 一、入金最低额（按链 / 币种）

来源：`CHAIN_CONFIGS` —— [deposit-address.ts:80-183](../src/routes/deposit-address.ts#L80-L183)

| 链 | USDC 最低 | USDT 最低 | 链级 minDeposit |
|---|---|---|---|
| Solana | 10 | 10 | 10 |
| Ethereum | 10 | 10 | 10 |
| TRON | **20** | **20** | 20 |

- 单位均为 USD；链级 `minDeposit` 与各币种 `minDeposit` 一致。
- ✅ **已强制执行**：入金 webhook 在反尘埃过滤后按链校验最低额，低于阈值**不上账、不归集**（链上资金保留在用户充值地址）—— [webhook.handler.ts:191-198](../src/services/safeheron/webhook.handler.ts#L191-L198)，取值来自 `getMinDepositUsd()`。
- **反尘埃阈值**：`MIN_DEPOSIT_AMOUNT`，默认 `0.01`，低于此值的入金直接忽略 —— [webhook.handler.ts:185](../src/services/safeheron/webhook.handler.ts#L185)
- **DB 覆盖**：可按币种覆盖 `token_configs.minDepositAmount`（默认 `"0"`）—— [privy-schema.ts:475](../src/database/privy-schema.ts#L475)

---

## 二、出金最低额

来源：`WITHDRAWAL_CHAIN_CONFIGS` —— [withdraw-config.ts:60-85](../src/routes/withdraw-config.ts#L60-L85)

| 链 | 币种 | 最低出金 |
|---|---|---|
| Solana | USDC | 10 |

- 目前出金配置**只开放 Solana / USDC**，最低 10 USD。
- ✅ **已强制执行**：两条出金路径均在执行前校验最低额（取值来自 `getMinWithdrawUsd('SOL')`）：
  - 直接出金 `POST /api/solana-wallet/transfer` —— [solana-wallet.ts](../src/routes/solana-wallet.ts#L1023)
  - Swap 出金 `POST /api/swap/withdraw` —— [swap-withdrawal.ts](../src/routes/swap-withdrawal.ts#L990)
- 余额展示校验（非拦截）：总额 `< 10 USD` 设展示标志 —— [solana-wallet.ts:883](../src/routes/solana-wallet.ts#L883)
- 风控默认 `minWithdrawAmount: '0'`（不额外限制）—— [riskControl.ts:53](../src/services/riskControl.ts#L53)
- **DB 覆盖**：`token_configs.minWithdrawalAmount` / `maxWithdrawalAmount`（默认 `"0"`，0 = 不限）—— [privy-schema.ts:476-477](../src/database/privy-schema.ts#L476-L477)

---

## 三、出金服务费 & 网络费

来源：[fund-flow.ts:463-497](../src/routes/fund-flow.ts#L463-L497)

### 平台服务费
- `SERVICE_FEE_RATE = 0.0001` → **0.01%**，从出金 USDC 金额中扣除（Gas 由原生代币支付，不从 USDC 扣）。
- `serviceFee = amount × 0.0001`；`到账金额 = amount − serviceFee`。
- ✅ **已强制执行**：链上转 `amount − fee` 给收款人，账面扣用户**全额** `amount`，差额（fee）留在出金热钱包：
  - 直接出金：净额转账 —— [solana-wallet.ts](../src/routes/solana-wallet.ts#L1151)
  - Swap 出金：按净额 swap —— [swap-withdrawal.ts](../src/routes/swap-withdrawal.ts#L1061)
  - 报价接口口径一致 —— [fund-flow.ts](../src/routes/fund-flow.ts#L479)
- **DB 覆盖**：`token_configs.withdrawalFeeRate`（默认 `"0"`，如 `"0.2"` 表示 0.2%）—— [privy-schema.ts:478](../src/database/privy-schema.ts#L478)

### 网络费（静态估算表 `feeTable`）

| 链 | networkFee | 计费币 | ≈USDC | 预计时间 |
|---|---|---|---|---|
| SOL | 0.000005 | SOL | 0.001 | < 10s |
| ETH | 0.002 | ETH | 5.00 | ~ 30s |
| ARB | 0.0001 | ETH | 0.25 | < 5s |
| BASE | 0.0001 | ETH | 0.25 | < 5s |
| TRON | 1 | TRX | 0.10 | ~ 60s |
| BSC | 0.0005 | BNB | 0.15 | ~ 15s |

### 大额出金审批阈值
- `LARGE_WITHDRAWAL_THRESHOLD = 10000` USDC，`amount ≥ 10000` 需审批 —— [fund-flow.ts:477](../src/routes/fund-flow.ts#L477)
- 可由 `env.LARGE_WITHDRAWAL_THRESHOLD_USDC` 覆盖 —— [withdrawalApproval.ts:22](../src/services/withdrawalApproval.ts#L22)

---

## 四、归集触发阈值（按链 / 币种）

来源：[wallet-sweep.ts](../src/cron/wallet-sweep.ts) —— 每 5 分钟 cron（`*/5 * * * *`）

> ⚠️ **当前策略：归集只收 Solana USDC。** orchestrator `runWalletSweep`
> （[wallet-sweep.ts:743](../src/cron/wallet-sweep.ts#L743)）现在**只调用 `sweepSolanaUsdc`**，
> EVM native / EVM tokens / TRON native / TRON USDT 四个归集已屏蔽（函数保留未删）。
> 非 Solana 链的入金资金改由 **auto-bridge（debridge）路径**搬运，不再走 sweep，避免与桥接重复/吞币。

| 链 | 币种 | 状态 | 触发阈值 / 常量 |
|---|---|---|---|
| Solana | USDC | ✅ 归集中 | 0.01 USDC（`MIN_SOL_TOKEN = 0.01`） |
| Solana | USDT | ❌ 不归集 | 须先 swap 成 USDC |
| Ethereum/BSC | 原生币 + USDT/USDC | ⛔ 已屏蔽 | 由 auto-bridge 处理（见第五节） |
| TRON | TRX + USDT | ⛔ 已屏蔽 | 由 auto-bridge 处理（见第五节） |

### 归集目标地址（仅 Solana USDC 生效）
来源：[wrangler.toml:91-97](../wrangler.toml#L91-L97)

| 链 | 目标地址 | 说明 |
|---|---|---|
| Solana (USDC) | `5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS` | 若配置了 USDC 冷钱包则优先冷钱包（[wallet-sweep.ts:199-209](../src/cron/wallet-sweep.ts#L199-L209)） |
| ~~EVM (ETH/BSC)~~ | `0x1871eaaa7c53194bde15d2948867e86143c8c820` | 已屏蔽（常量保留） |
| ~~TRON~~ | `TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj` | 已屏蔽（常量保留） |

### 批量控制
- `SWEEP_BATCH = 30`（每次 cron 最多处理钱包数），并发 `CONCURRENCY = 5`（仅 Solana）。

---

## 五、跨链桥接最低额 / 入金桥接闸门

### 入金 → 自动桥接闸门（auto-bridge，主入金通道）

非 Solana 链的入金由 `processPendingBridges` 扫钱包余额后发起 debridge。✅ **已按入金最低额设闸门**：低于阈值**不桥接，资金留在用户充值地址**（不设零余额冷却，用户充够后下次 cron 即桥）。

| 链 | 桥接闸门 | 精度 | 位置 |
|---|---|---|---|
| Ethereum/BSC/Base/Polygon | **$10** | ETH 6 位 / BSC 18 位 | [auto-bridge.ts:1975](../src/routes/auto-bridge.ts#L1975)，取自 `getMinDepositUsd(chain)` |
| TRON | **$20** | 6 位 | [auto-bridge.ts:2101](../src/routes/auto-bridge.ts#L2101)，`TRON_MIN_BRIDGE_AMOUNT` 取自 `getMinDepositUsd('TRON')` |
| （<闸门但 ≥1 USDC） | 不桥接、不设冷却 | — | 钱留充值地址 |
| （<1 USDC dust） | 不桥接、设 24h 冷却 | — | `MIN_BRIDGE_AMOUNT = 1 USDC` |

> 历史问题：此前 EVM/TRON 桥接只认 `MIN_BRIDGE_AMOUNT = 1 USDC` 扁平阈值，导致 <$20 的 TRON、<$10 的 ETH 入金也会触发 debridge（展示用最低额从未被执行）。现已修复。

### 其他桥接路径最低额

| 场景 | 阈值 | 位置 |
|---|---|---|
| DeBridge 桥接最低 | 10 USD | [debridgeService.ts:118](../src/services/debridgeService.ts#L118) `MIN_BRIDGE_AMOUNT = 10_000_000` |
| Solana → 其他链 自动桥接 | 10 USD | [solana-wallet-bridge.ts:230](../src/routes/solana-wallet-bridge.ts#L230) |
| Solana → **Tron** 桥接 | **20 USD** | 同上（Tron 目标特判） |
| Solana 自动归集起桥 | 10 USD | [privy.api.ts:1187](../src/api/privy.api.ts#L1187) `MIN_BRIDGE_AMOUNT_USD = 10` |

---

## 六、风控限额

来源：`DEFAULT_RISK_CONFIG` —— [riskControl.ts:42-59](../src/services/riskControl.ts#L42-L59)

| 项 | 值 |
|---|---|
| 单日桥接次数 | 20 |
| 单日桥接金额 | 100,000 USDC |
| 单日出金次数 | 10 |
| 单日出金金额 | 50,000 USDC |
| 单日 swap 次数 | 50 |
| 最大滑点 | 5.0% |
| 告警：swap / 小时 | 10 |
| 告警：bridge / 小时 | 5 |

---

## 附：相关 Cron 调度

来源：[wrangler.toml:34-41](../wrangler.toml#L34-L41)

| Cron | 周期 | 用途 |
|---|---|---|
| `*/1 * * * *` | 每 1 分钟 | — |
| `*/5 * * * *` | 每 5 分钟 | 钱包归集扫描（全量并行） |
| `*/10 * * * *` | 每 10 分钟 | Faucet gas 余额 + LB/LD 池余额监控告警 |
| `*/30 * * * *` | 每 30 分钟 | — |
| `0 2 * * 7` | 每周日 02:00 | — |
| `0 3 * * *` | 每天 03:00 | — |
