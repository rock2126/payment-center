# Mullet 三链入金端到端验证报告（Test 环境）

> 验证日期：2026-08-01 ~ 2026-08-10
> 环境：Test（`api-test.mulletfinance.xyz`）
> 用户：`137619966`（主验收账户）

## 1. 验证范围

本报告记录 Mullet 平台在 Test 环境下的真实主网入金端到端验证结果，覆盖三条链、两种稳定币，以及出金回充闭环。

| 验证项 | 说明 |
|--------|------|
| 三链真实入金 | Solana / Ethereum / TRON 主网真实转账 |
| 确认策略 | Solana `finalized`（32/32）、Ethereum `32/32`、TRON `19/19` |
| 状态流转 | `chain_deposits`：`pending → confirming → completed` |
| 账务闭环 | Ledger 事件、用户余额、MUSD 发放、Java trade-core 通知 |
| 幂等性 | 重复扫描/轮询不产生重复资金副作用 |
| 出金回充 | 出金付款到自身充值地址被识别为入金 |
| 鉴权保护 | 资金流水接口匿名访问返回 401 |

## 2. 环境与安全约束

- Worker：`mullet-backend-serverless-test`
- API：`https://api-test.mulletfinance.xyz`
- D1：`d1-safeheron-database-test`
- 仅 test 分支 / test 环境执行，不推送 main，不部署生产
- 密钥（`TRADE_SERVICE_API_KEY` / `ADMIN_API_KEY` / Privy token）不落盘、不打印

## 3. 三链确认策略

| 链 | 完成规则 | 检测→完成耗时 |
|----|---------|--------------|
| Solana | RPC `finalized`（协议展示 `32/32`）| ~15 秒 |
| Ethereum | 32 个区块确认（`32/32`）| ~6-7 分钟 |
| TRON | 19 个区块确认（`19/19`）| ~1-2 分钟 |

## 4. 真实入金验收结果

### 4.1 Solana USDC 入金（2026-08-01）

| 字段 | 值 |
|------|-----|
| 网络 | Solana Mainnet |
| 币种 | USDC |
| 入金数量 | `6.000000` USDC |
| 用户 ID | `113424476` |
| 充值地址 | `55zYyNbym1GckJxTGHxNJuWMdyqQJA131w1sGjqJEUN8` |
| 入金交易 | `5ARUTgPg1XsKkNL2MMiT15usiE7zt5DuKYWTHrf1zyHX5vpath7gPXtkb5jrEHqEKkSQXfu8CizUksgcr8DvHmAx` |
| Deposit ID | `DEP-1785571983214-55zYyNby` |
| MUSD 发放交易 | `PMTfEkLgYtZ3yzymkM7umP3W8vLsTGZr5UxunfbY8qdeZetuz2Fnicsz99BdrYamhE2dE4JnUKFnR2mmppFU3a9` |

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| 链上交易 finalized，`meta.err=null` | ✅ 通过 |
| 保守确认策略 `completed 32/32` | ✅ 通过 |
| `chain_deposits.status=completed` | ✅ 通过 |
| Ledger 生命周期（detected → balance_updated → completed → trading_enabled）| ✅ 通过 |
| 用户余额 `0 → 6000000` | ✅ 通过 |
| MUSD 发放 `confirmed`，发放交易 finalized | ✅ 通过 |
| Java trade-core 通知 `notified_at` 非空 | ✅ 通过 |
| 幂等性（入金/上账/发放均仅 1 次）| ✅ 通过 |

### 4.2 TRON USDT 入金（2026-08-01）

| 字段 | 值 |
|------|-----|
| 网络 | TRON Mainnet |
| 币种 | TRC20-USDT |
| 入金数量 | `5.000000` USDT |
| 入金交易 | `0xa7b978ddd73c62bfdd3d4d038b39c510fe3bfd9f902e07757dc3d45d6f2daba0` |
| Deposit ID | `DEP-1785572765946-TFJG2Djd` |
| MUSD 发放交易 | `26MHaVYNaWsHxFp9ppLG3yFhffXHFM5ynNuvyzZFWzXgpLciMEGBVJcVvphd72MsHocL6eSdSWbwmeyB8DrGRDso` |

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| TRON 主网转账 Receipt `SUCCESS` | ✅ 通过 |
| 保守确认策略 `completed 19/19` | ✅ 通过 |
| API 唯一性（canonical TxHash 仅 1 次）| ✅ 通过 |
| Ledger 生命周期各 1 条 | ✅ 通过 |
| 用户余额准确增加，`frozen_balance=0` | ✅ 通过 |
| MUSD 发放 `confirmed`、`musd_issued=1` | ✅ 通过 |
| Java trade-core 通知 `notified_at` 非空 | ✅ 通过 |
| 幂等重放（余额与记录数不变）| ✅ 通过 |

### 4.3 TRON USDT 复测（2026-08-01，5.1 USDT）

| 字段 | 值 |
|------|-----|
| 入金数量 | `5.100000` USDT |
| 入金交易 | `0xe4691df731bf2353e40cb548247a71f0108079c9582ee98aa2fcfb03df5a745d` |
| Deposit ID | `DEP-1785574353771-TFJG2Djd` |
| MUSD 发放交易 | `4XFmsZB55fmfbdHMJY2qZ1KdRQVXLC9wb4pa6FfNJ74TfZtCNa31ynG4df8NG29QW7oJLDMBiRKQ7reFtPd9DmJe` |

**验收结果**：全链路通过（链上确认、Ledger、余额 `11000000 → 16100000`、MUSD 发放、Java 通知、幂等重放）。

### 4.4 Ethereum USDT 入金（2026-08-09 复验）

| 字段 | 值 |
|------|-----|
| 网络 | Ethereum Mainnet |
| 币种 | ERC20-USDT |
| 入金数量 | `5.200000` USDT |
| 入金交易 | `0xed5dd25050b31c44d396de5c004c20c2b3aab74a083eb4daa38ce4ab3137489a` |
| Deposit ID | `DEP-1786210959964-0x094f69` |
| 入金区块 | `25711808` |
| MUSD 发放交易 | `5vAewE5bSXGf5qeuRo5RYeR5PSF6jXw6BQ69UZv1Vc3hQHyVr35EemgfeixKZjxJ7UVT1ZYKVz8wxBSFw65n8M7z` |

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| 链上 receipt `status=0x1`，Transfer `removed=false` | ✅ 通过 |
| `<32` 阶段无资金副作用（无 MUSD/余额/完成事件/Java 通知）| ✅ 通过 |
| `=32` 后 `chain_deposits` 唯一 1 行 `completed 32/32` | ✅ 通过 |
| Ledger 五类事件各 1 条 | ✅ 通过 |
| 用户余额 `10100000 → 15300000`（+5200000）| ✅ 通过 |
| MUSD 发放 `confirmed`、`musd_issued=1` | ✅ 通过 |
| MUSD 链上交易 Solana `finalized`、`err=null` | ✅ 通过 |
| Java 通知 `notified_at` 非空 | ✅ 通过 |
| 天然全钱包重扫幂等 | ✅ 通过 |

## 5. 出金回充闭环验收（2026-08-09 ~ 2026-08-10）

出金回充闭环：平台出金付款到用户自身充值地址，同一笔链上付款被入金监控识别为入金。正确净余额仅减少服务费。

### 5.1 TRON USDT：10U 出金与 9.98U 回充

| 字段 | 值 |
|------|-----|
| 提现金额 | `10.000000` USDT |
| 服务费 | `0.020000` |
| 用户实收/回充 | `9.980000` USDT |
| TRON 付款/入金交易 | `0x2847d0c4ce4f9ccb8c6d53d31e254aaba5001a9cd9b895b30d8d2bbc44fae414` |
| Deposit ID | `DEP-1786213590555-TMLzEyBT` |
| MUSD 回收交易 | `2PV9fLAcq9XLbRJynvgev2jhgsq7VFBzMuvwwXiBc3cphf54HxQv1rWpcNLqkcmnWqTVVrQXGe1DxffsznYxe7St` |

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| Withdrawal `completed`，reclaim/out 均 `confirmed` | ✅ 通过 |
| Chain deposit `completed 19/19`，金额 `9980000` | ✅ 通过 |
| Ledger 事件唯一（withdrawal 各 1、deposit 五类各 1）| ✅ 通过 |
| 入金余额 `10300000 → 20280000`（+9980000）| ✅ 通过 |
| 出金扣款 `20280000 → 10280000`（-10000000）| ✅ 通过 |
| 闭环净额 `10300000 → 10280000`（仅减服务费 0.02）| ✅ 通过 |
| MUSD 发放 `TRON_USDT 9.980000` confirmed | ✅ 通过 |
| MUSD 发放交易 Solana `finalized`、`err=null` | ✅ 通过 |

### 5.2 Solana USDT：5U 出金与 4.99U 回充

| 字段 | 值 |
|------|-----|
| 提现金额 | `5.000000` USDT |
| 服务费 | `0.010000` |
| 用户实收/回充 | `4.990000` USDT |
| Solana 付款/入金交易 | `45GikfsyVTpfn2TU9dcQtH2xZqSDZfHccWq5KB8JrPzxR1wPr4jMHPPnTo9Ce7XZ8bZVaRtdgCoWQvuhtgGhRdPX` |
| Deposit ID | `DEP-1786214077175-4KDBHmd6` |
| MUSD 回收交易 | `3pYc86NDENJGUq59sEkfNE9HkSUQ5LpvTsHJiRx4F2hSDeMWrVNVWs2myYwN8LtccGogFFP1DGR8xNeSQeXgTiQK` |

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| Withdrawal `completed`，reclaim/out 均 `confirmed` | ✅ 通过 |
| Chain deposit `completed 32/32`，金额 `4990000` | ✅ 通过 |
| Ledger 事件唯一 | ✅ 通过 |
| 按币种余额：`SOL_USDC 5280000` + `SOL_USDT 4990000` | ✅ 通过 |
| 闭环净额 `10.28 → 10.27`（仅减服务费 0.01）| ✅ 通过 |
| MUSD 发放 `SOL_USDT 4.990000` confirmed | ✅ 通过 |
| MUSD 发放交易 Solana `finalized`、`err=null` | ✅ 通过 |

### 5.3 最终闭环结论

- Safeheron 出金写入 `withdrawals`，首次冻结、`COMPLETED` 后扣款并解冻
- MUSD 回收与链上付款两腿均有真实 hash，状态均 confirmed
- 出金目标为本账户平台充值地址时，同一链上付款可被安全识别为入金，不重复交易
- 每轮 withdrawal 与 deposit Ledger 事件均唯一，最终余额按币种与两笔服务费精确一致
- Java MUSD 通知均完成，无重复发放或重复扣款

## 6. 2026-08-10 三链出金回充闭环复验

### 6.1 Solana USDT：5U 出金与 4.99U 回充

| 字段 | 值 |
|------|-----|
| 提现金额 | `5.000000` USDT |
| 服务费 | `0.010000` |
| 用户实收/回充 | `4.990000` USDT |
| 入金交易 | `49FHGU4xCVquvbbpTiwbMm158LmgrPEESEzbYwp8FtFWkDYqhreraaHnU7KbYAvRiWqUXSvDJTdk3TPiQqVYMjv8` |
| Deposit ID | `DEP-1786377339030-4KDBHmd6` |
| MUSD 发放交易 | `47uXGaEFmtVWGvvGAW7eYFkmenPE4C9DehFBd3sfVnFzXaTYUuEYzjToiPKMJv9fw1NaSTKubJE8TrikyxehFQrf` |

**WS 状态流**：`detected 0/32 → confirming 32/32 → completed 32/32`（约 15 秒）

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| `chain_deposits` `completed 32/32`，金额 `4990000` | ✅ 通过 |
| Ledger 五类事件各 1 条 | ✅ 通过 |
| 用户余额 `19049610 → 19039610`（净减服务费 0.01）| ✅ 通过 |
| MUSD 发放 `SOL_USDT 4.990000` confirmed | ✅ 通过 |
| MUSD 发放交易 Solana `finalized`、`err=null` | ✅ 通过 |
| Java 通知 `notified_at` 非空 | ✅ 通过 |
| 幂等（deposit 1 行、completed 1 条、Ledger 5 条、发放 1 行）| ✅ 通过 |

### 6.2 TRON USDT：10U 出金与 9.98U 回充

| 字段 | 值 |
|------|-----|
| 提现金额 | `10.000000` USDT |
| 服务费 | `0.020000` |
| 用户实收/回充 | `9.980000` USDT |
| 入金交易 | `0x1635ea1bed0558ff910255cda99daf9bd2ed61acdddab7f59001f9bc2a4ffcfe` |
| Deposit ID | `DEP-1786377810584-TMLzEyBT` |
| MUSD 发放交易 | `25w41siRo4YAWVqo4SzwdNmycn9mPpNmXWEnet1JqYbzjxsP4ak9JYgeN6B3fJNDhTz12pjoygsVchoF9QeagPgD` |

**WS 状态流**：`detected 0/19 → confirming 7/19 → confirming 19/19 → completed 19/19`（约 82 秒）

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| `chain_deposits` `completed 19/19`，金额 `9980000` | ✅ 通过 |
| Ledger 五类事件各 1 条 | ✅ 通过 |
| 用户余额 `19039610 → 19019610`（净减服务费 0.02）| ✅ 通过 |
| MUSD 发放 `TRON_USDT 9.980000` confirmed | ✅ 通过 |
| Java 通知 `notified_at` 非空 | ✅ 通过 |
| 幂等 | ✅ 通过 |

### 6.3 Ethereum USDC 入金（2026-08-10）

| 字段 | 值 |
|------|-----|
| 网络 | Ethereum Mainnet |
| 币种 | ERC20-USDC |
| 入金数量 | `6.187600` USDC |
| 入金交易 | `0x4a375e7aa290b752876db3eb5bb1a4b91ad5aab7c6de459f7c893839e259056d` |
| Deposit ID | `DEP-1786378083400-0x094f69` |
| MUSD 发放交易 | `RoPpkaXz5LKXWyotywhzBStvQB1eV7YBd2PHRLvqoQLvYfkbdGsoDCjBt13FV6Yp5V6XDEjgYaMEWn3C2M2VLHD` |

**WS 状态流**：`detected 0/32 → confirming 4/32 → 9/32 → 14/32 → 19/32 → 24/32 → 29/32 → completed 32/32`（约 6 分 48 秒）

**验收结果**：

| 验收项 | 结果 |
|--------|------|
| 链上 receipt `status=0x1` | ✅ 通过 |
| `<32` 阶段无资金副作用 | ✅ 通过 |
| `chain_deposits` `completed 32/32`，金额 `6187600` | ✅ 通过 |
| Ledger 五类事件各 1 条 | ✅ 通过 |
| 用户余额 `12819610 → 19007210`（+6187600）| ✅ 通过 |
| MUSD 发放 `ETH_USDC 6.187600` confirmed | ✅ 通过 |
| Java 通知 `notified_at` 非空 | ✅ 通过 |
| 幂等 | ✅ 通过 |

## 7. 状态语义

`chain_deposits.status` 状态机：

| 状态 | 含义 |
|------|------|
| `pending` | 已检测到入金，链上确认数为 0（无资金副作用）|
| `confirming` | 确认数 ≥1 且 < 门槛（确认中，worker 单调推进）|
| `completed` | 确认数达门槛，完成管线已执行（MUSD/余额/事件/通知）|
| `failed` | 失败/冲正（历史事故记录）|

状态只能前进：`pending → confirming → completed`；`completed` 后不可回退。

## 8. 鉴权保护

| 接口 | 匿名访问 |
|------|---------|
| `GET /api/fund-flow/history` | 401 ✅ |
| `GET /api/fund-flow/summary` | 401 ✅ |
| `GET /api/deposit-monitor/check/:chain/:address` | 401 ✅ |
| `GET /api/deposit-monitor/history/:address` | 401 ✅ |

资金流水接口已恢复鉴权：用户通道（Privy token 推导账户）、服务通道（服务密钥 + 审计日志）。匿名请求返回 401，不泄露资金流水。

## 9. 验证结论

Mullet 平台三链入金端到端验证全部通过：

1. **三链真实入金**：Solana `finalized`（32/32）、Ethereum `32/32`、TRON `19/19` 确认策略均正确执行。
2. **状态流转**：`chain_deposits` 严格按 `pending → confirming → completed` 前进，`<门槛` 阶段无任何资金副作用。
3. **账务闭环**：Ledger 五类事件各 1 条、用户余额准确、MUSD 发放 confirmed、Java trade-core 通知完成。
4. **幂等性**：重复扫描/轮询不产生重复资金副作用。
5. **出金回充**：出金付款到自身充值地址被安全识别为入金，净余额仅减少服务费。
6. **鉴权保护**：资金流水接口匿名访问返回 401。

三条链的保守确认策略（Solana finalized / Ethereum 32 / TRON 19）均已通过真实主网交易端到端验证。
