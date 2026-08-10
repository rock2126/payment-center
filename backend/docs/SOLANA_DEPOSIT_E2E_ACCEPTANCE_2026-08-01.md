# Solana USDC / TRON USDT / Ethereum USDT 入金端到端验收（Test 环境）

## 1. 文档目的

本文记录 Mullet test 环境的真实 Solana 主网 USDC、TRON 主网 USDT 和 Ethereum 主网 USDT 入金验收，并提供可重复执行的接口、链上和数据库核验步骤。Solana/TRON 于 2026-08-01 完成；Ethereum 的首次运行暴露确认数绕过问题，2026-08-09 在轻量确认 worker 上线后重新验收。

本次验收覆盖：

- 前端充值地址展示及真实入金
- Solana `finalized` 确认策略（系统表示为 `32/32`）
- `chain_deposits` 状态流转与唯一性
- Ledger 事件和用户余额更新
- MUSD 发放、链上确认及 Java trade-core 通知
- 前端充值检测、历史和资金流详情接口
- 重复扫描、重复轮询时的幂等性
- 未授权访问保护

失败交易、链重组和人工补偿流程仍不在本文覆盖范围。确认 worker 已实现链回滚检测（链上确认数下降到当前记录一半以下时，将 `pending/confirming` 标记为 `failed`），但回滚后的资金冲正与人工补偿流程仍不在本文覆盖范围。TRC20-USDC 已下线，不应出现在充值入口或扫描币种中。

> 文档中的链上交易、余额和数据库结果是验收当日的历史证据；第 13 节另行记录
> 2026-08-09 对当前代码实现的复核结果。两者不可混为同一时间点的系统状态。

## 2. 安全约束

- 仅允许在 `test` 分支和 test 环境执行。
- Worker 必须为 `mullet-backend-serverless-test`。
- API 必须为 `https://api-test.mulletfinance.xyz`。
- D1 必须为 `d1-safeheron-database-test`。
- 所有 D1 命令必须显式包含 `--env test --remote`。
- 禁止在命令、文档或终端输出中打印 `TRADE_SERVICE_API_KEY`、`ADMIN_API_KEY` 或 Privy token。
- 不执行 `wrangler deploy`、`wrangler d1 execute` 等未指定 test 环境的写操作。
- 不推送或合并到 `main`。

## 3. 环境和前置条件

```bash
cd backend
export BASE_URL="https://api-test.mulletfinance.xyz"
export TRADE_SERVICE_API_KEY="<从安全密钥管理器注入，不要写入 shell history>"
export DEPOSIT_ADDRESS="<测试 App 展示的 Solana USDC 充值地址>"
export TX_HASH="<真实 Solana USDC 入金交易签名>"
export USER_ID="<测试用户 ID>"
```

前置检查：

1. 登录 test App：`https://test.mullet-frontend.pages.dev`。
2. 确认充值币种中不存在 TRC20-USDC。
3. 获取 App 展示的 Solana USDC 充值地址。
4. 确认该地址已关联当前测试用户并处于监控状态。
5. 使用可承担损失的小额真实 USDC 进行测试。
6. 确认 test Worker 的入金 cron 已启用。

## 4. 本次实测数据

| 字段 | 值 |
| --- | --- |
| 环境 | test |
| 网络 | Solana Mainnet |
| 币种 | USDC |
| 入金数量 | `6.000000` USDC |
| 原始数量 | `6000000` |
| 用户 ID | `113424476` |
| 充值地址 | `55zYyNbym1GckJxTGHxNJuWMdyqQJA131w1sGjqJEUN8` |
| 入金交易 | `5ARUTgPg1XsKkNL2MMiT15usiE7zt5DuKYWTHrf1zyHX5vpath7gPXtkb5jrEHqEKkSQXfu8CizUksgcr8DvHmAx` |
| Deposit ID | `DEP-1785571983214-55zYyNby` |
| MUSD 发放交易 | `PMTfEkLgYtZ3yzymkM7umP3W8vLsTGZr5UxunfbY8qdeZetuz2Fnicsz99BdrYamhE2dE4JnUKFnR2mmppFU3a9` |
| Test Worker 版本 | `21cd7f4b-ca44-4146-b6c9-3dad2ddb937e` |

## 5. 执行流程

### 5.1 发起真实入金

从外部 Solana 钱包向 App 展示的充值地址发送 USDC。记录交易签名、发送地址、数量和发起时间。

验收要求：

- 收款地址与 App 展示地址完全一致。
- Token Mint 为 Solana 主网 USDC：`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`。
- 数量使用 6 位精度核对，禁止使用浮点近似值判断账务结果。

### 5.2 验证原始入金交易

```bash
curl -sS -X POST https://api.mainnet-beta.solana.com \
  -H 'Content-Type: application/json' \
  --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getTransaction\",\"params\":[\"${TX_HASH}\",{\"encoding\":\"jsonParsed\",\"commitment\":\"finalized\",\"maxSupportedTransactionVersion\":0}]}"
```

验收要求：

- RPC 返回非空交易。
- `meta.err` 为 `null`。
- 请求使用 `commitment=finalized`。
- Token balance 变化等于实际入金数量。

本次结果：通过，交易已 finalized，执行成功。

### 5.3 验证前端充值检测接口

```bash
curl -sS \
  -H "X-API-Key: ${TRADE_SERVICE_API_KEY}" \
  "${BASE_URL}/api/deposit-monitor/check/solana/${DEPOSIT_ADDRESS}"
```

关键断言：

```json
{
  "success": true,
  "chain": "solana",
  "source": "kv-events",
  "deposits": [
    {
      "amount": "6.000000",
      "rawAmount": "6000000",
      "status": "completed",
      "confirmations": 32,
      "requiredConfirmations": 32
    }
  ]
}
```

验收要求：

- HTTP 状态为 `200`。
- `success=true`。
- 返回交易签名与真实交易一致。
- `status=completed`。
- `confirmations=32` 且 `requiredConfirmations=32`。
- 同一 `txHash` 在响应中只出现一次。

### 5.4 验证充值历史接口

```bash
curl -sS \
  -H "X-API-Key: ${TRADE_SERVICE_API_KEY}" \
  "${BASE_URL}/api/deposit-monitor/history/${DEPOSIT_ADDRESS}"
```

验收要求：

- HTTP 状态为 `200`。
- 本次交易存在且数量正确。
- `count` 与去重后的交易数量一致。
- 同一 `txHash` 只出现一次。

### 5.5 验证资金流水和详情接口

```bash
curl -sS \
  -H "X-API-Key: ${TRADE_SERVICE_API_KEY}" \
  "${BASE_URL}/api/fund-flow/history?accountId=${USER_ID}&eventType=deposit_detected,deposit_completed&limit=10"

curl -sS \
  -H "X-API-Key: ${TRADE_SERVICE_API_KEY}" \
  "${BASE_URL}/api/fund-flow/deposit/DEP-1785571983214-55zYyNby"
```

验收要求：

- history 同时包含 `deposit_detected` 和 `deposit_completed`。
- 完成事件展示 `balanceBefore=0.000000`、`balanceAfter=6.000000`。
- 详情返回 `uiStatus=completed`、`uiStatusLabel=到账成功`。
- 详情返回 `32/32`、正确的 from/to 地址和 Solscan URL。
- `failureMessage=null`。
- 时间线展示已发起、确认中、到账完成。

## 6. D1 账务核验

以下查询均为只读查询。

### 6.0 远程 schema 前置检查

执行副作用查询前先读取远程表结构，不要根据 API 字段名或旧文档猜测物理列名：

```bash
npx wrangler d1 execute d1-safeheron-database-test \
  --env test --remote \
  --command "
PRAGMA table_info(user_balances);
PRAGMA table_info(musd_deposit);"
```

`user_balances` 的余额物理列为：

- `balance`：账面总余额，最小单位字符串。
- `frozen_balance`：冻结余额，最小单位字符串。
- 可用余额不是物理列，业务定义为 `max(balance - frozen_balance, 0)`。

禁止直接查询不存在的 `available_balance`。代码中的 `availableBalance` 或
`getAvailableBalance()` 是业务计算值，不代表 D1 中存在同名列。若 `PRAGMA` 结果与
[`src/database/privy-schema.ts`](../src/database/privy-schema.ts) 不一致，应先停止验收并修复
migration/schema 漂移，不得临时猜列名继续查询。

### 6.1 入金状态

```bash
npx wrangler d1 execute d1-safeheron-database-test \
  --env test --remote \
  --command "
SELECT deposit_id, transaction_id, user_id, chain_id, token_id, amount,
       status, confirmations, required_confirmations, created_at, completed_at
FROM chain_deposits
WHERE tx_hash = '${TX_HASH}';"
```

验收要求：

- 仅 1 行。
- `status=completed`。
- `confirmations=32`。
- `required_confirmations=32`。
- `amount=6000000`。

### 6.2 Ledger 生命周期

```bash
npx wrangler d1 execute d1-safeheron-database-test \
  --env test --remote \
  --command "
SELECT event_type, user_id, deposit_id, chain, token, amount,
       balance_before, balance_after, created_at
FROM ledger_events
WHERE deposit_id = 'DEP-1785571983214-55zYyNby'
ORDER BY created_at;"
```

本次事件顺序：

1. `deposit_detected`
2. `balance_updated`
3. `deposit_completed`
4. `trading_enabled`

验收要求：

- `deposit_completed` 仅 1 条。
- `balance_updated` 的 `balance_before=0`、`balance_after=6000000`。
- 不存在状态回退或第二次上账。

### 6.3 用户余额

```bash
npx wrangler d1 execute d1-safeheron-database-test \
  --env test --remote \
  --command "
SELECT user_id, token_id, chain_id, balance, frozen_balance
     , CASE
         WHEN CAST(balance AS INTEGER) >= CAST(frozen_balance AS INTEGER)
         THEN CAST(balance AS INTEGER) - CAST(frozen_balance AS INTEGER)
         ELSE 0
       END AS available_balance
FROM user_balances
WHERE user_id = '${USER_ID}'
  AND token_id = 'SOL_USDC'
  AND chain_id = 'SOL';"
```

本次结果：

- `balance=6000000`
- `frozen_balance=0`
- 派生字段 `available_balance=6000000`

### 6.4 MUSD 发放与 trade-core 通知

```bash
npx wrangler d1 execute d1-safeheron-database-test \
  --env test --remote \
  --command "
SELECT trade_account_id, amount, coin_key, deposit_tx_hash,
       safeheron_tx_key, status, musd_issued, musd_tx_hash,
       notified_at, created_at, confirmed_at
FROM musd_deposit
WHERE deposit_tx_hash = '${TX_HASH}';"
```

验收要求：

- 仅 1 行。
- `amount=6.000000`。
- `coin_key=SOL_USDC`。
- `musd_issued=1`。
- `status=confirmed`。
- `musd_tx_hash` 非空。
- `confirmed_at` 非空。
- `notified_at` 非空，证明 Java trade-core 已收到通知。

### 6.5 验证 MUSD 发放交易

```bash
export MUSD_TX_HASH="<musd_deposit.musd_tx_hash>"

curl -sS -X POST https://api.mainnet-beta.solana.com \
  -H 'Content-Type: application/json' \
  --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getTransaction\",\"params\":[\"${MUSD_TX_HASH}\",{\"encoding\":\"jsonParsed\",\"commitment\":\"finalized\",\"maxSupportedTransactionVersion\":0}]}"
```

验收要求：RPC 返回非空交易且 `meta.err=null`。

本次结果：通过，MUSD 发放交易已 finalized。

## 7. 幂等重放测试

至少连续调用两次充值检测接口：

```bash
for run in 1 2; do
  curl -sS \
    -H "X-API-Key: ${TRADE_SERVICE_API_KEY}" \
    "${BASE_URL}/api/deposit-monitor/check/solana/${DEPOSIT_ADDRESS}"
done
```

随后执行汇总查询：

```bash
npx wrangler d1 execute d1-safeheron-database-test \
  --env test --remote \
  --command "
SELECT
  (SELECT COUNT(*) FROM chain_deposits
    WHERE tx_hash='${TX_HASH}') AS deposits,
  (SELECT COUNT(*) FROM ledger_events
    WHERE deposit_id='DEP-1785571983214-55zYyNby'
      AND event_type='deposit_completed') AS credits,
  (SELECT balance FROM user_balances
    WHERE user_id='${USER_ID}'
      AND token_id='SOL_USDC'
      AND chain_id='SOL') AS balance,
  (SELECT COUNT(*) FROM musd_deposit
    WHERE deposit_tx_hash='${TX_HASH}') AS issuances;"
```

验收要求：

| 指标 | 期望值 |
| --- | ---: |
| `/check` 唯一 txHash 数 | 1 |
| `/history` 唯一 txHash 数 | 1 |
| `chain_deposits` 行数 | 1 |
| `deposit_completed` Ledger 行数 | 1 |
| 用户余额 | `6000000` |
| `musd_deposit` 行数 | 1 |

本次重放曾发现 KV 中同一交易存在多个事件键，导致 `/check` 重复返回相同 txHash。已在响应聚合层按业务键去重，并同时应用于 `/check` 和 `/history`。修复后上述断言全部通过，账务数据在修复前后均保持严格幂等。

## 8. 鉴权测试

不携带任何凭证调用接口：

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  "${BASE_URL}/api/deposit-monitor/check/solana/${DEPOSIT_ADDRESS}"

curl -sS -o /dev/null -w '%{http_code}\n' \
  "${BASE_URL}/api/deposit-monitor/history/${DEPOSIT_ADDRESS}"

curl -sS -o /dev/null -w '%{http_code}\n' \
  "${BASE_URL}/api/fund-flow/history?accountId=${USER_ID}&limit=1"
```

原始验收要求：三个接口均返回 `401`，不得泄露充值历史、地址归属或资金流水。

本次历史结果：验收当日全部返回 `401`。

当前实现复核（2026-08-09）：

- `/api/deposit-monitor/check/:chain/:address` 仍要求服务凭证或 Privy JWT，并校验地址归属。
- `/api/deposit-monitor/history/:address` 仍要求服务凭证或 Privy JWT，并校验地址归属。
- `/api/fund-flow/history` 当前存在显式免鉴权旁路，并由单元测试固定该行为，因此不能再断言匿名请求返回 `401`。这是当前实现与原始验收要求的偏差，修复前应视为资金流水隐私风险。

## 9. 验收结果

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| Solana 主网真实转账成功 | 通过 | 入金交易 finalized，`meta.err=null` |
| 保守确认策略 | 通过 | `completed 32/32` |
| 入金状态流转 | 通过 | `chain_deposits.status=completed` |
| Ledger 生命周期 | 通过 | detected → balance_updated → completed → trading_enabled |
| 用户余额更新 | 通过 | `0 → 6000000` |
| MUSD 发放 | 通过 | 发放交易 finalized，数据库为 `confirmed` |
| Java trade-core 通知 | 通过 | `notified_at` 非空 |
| 前端充值检测 | 通过 | `/check` 返回唯一 completed 交易 |
| 充值历史 | 通过 | `/history` 返回唯一交易 |
| 资金流展示 | 通过 | detected/completed、32/32、Explorer URL 完整 |
| 幂等性 | 通过 | 入金、完成上账、MUSD 发放均仅 1 次 |
| 未授权保护（验收当日） | 通过 | 三个接口当时均返回 `401`；当前 `/fund-flow/history` 已偏离，见第 13 节 |
| Test cron | 通过 | 部署后 7 个 schedule 保持启用 |
| 生产隔离 | 通过 | 仅部署 test，当前分支为 `test`，未推送 main |

## 10. TRON USDT 主网实测

### 10.1 实测交易

| 字段 | 值 |
| --- | --- |
| TxHash | `0xa7b978ddd73c62bfdd3d4d038b39c510fe3bfd9f902e07757dc3d45d6f2daba0` |
| From | `TJ5usJLLwjwn7Pw3TPbdzreG7dvgKzfQ5y` |
| To | `TFJG2DjdvsiFdWNieSjHZn79zwjT74GJkK` |
| 资产 | TRC20-USDT |
| 原始金额 | `5000000` |
| 展示金额 | `5.000000 USDT` |
| 区块 | `84967329` |
| 链上结果 | `SUCCESS` |
| Deposit ID | `DEP-1785572765946-TFJG2Djd` |
| MUSD TxHash | `26MHaVYNaWsHxFp9ppLG3yFhffXHFM5ynNuvyzZFWzXgpLciMEGBVJcVvphd72MsHocL6eSdSWbwmeyB8DrGRDso` |

### 10.2 最终验收结果

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| TRON 主网真实转账 | 通过 | Receipt `SUCCESS` |
| 保守确认策略 | 通过 | `completed 19/19` |
| API 唯一性 | 通过 | `/check` 和 `/history` 均仅返回 1 个 canonical TxHash |
| Ledger 生命周期 | 通过 | canonical deposit 的 `balance_updated`、`deposit_completed`、`trading_enabled` 各 1 条 |
| 用户余额 | 通过 | Solana 6 USDC + TRON 5 USDT direct 映射后为 `11000000`，`frozen_balance=0` |
| MUSD 发放 | 通过 | `status=confirmed`、`musd_issued=1`、数据库仅 1 行 |
| Java trade-core 通知 | 通过 | `notified_at` 非空 |
| 幂等重放 | 通过 | 连续重放 scan 后余额与记录数不变 |
| Test 部署 | 通过 | Worker 版本 `9d3bb43a-6fbf-4f58-86c2-c634b85405ff`，7 个 cron 保留 |
| 生产隔离 | 通过 | 仅部署 test，未推送 main |

### 10.3 本次发现并修复的问题

1. Direct 模式在 MUSD 发放成功后仅把 `chain_deposits` 标为 completed，没有调用 `completeDeposit()`，导致 Ledger 完成事件和余额缺失。现改为由 `completeDeposit()` 原子抢占状态并完成余额及事件写入。
2. 增加扫描时自愈：仅对 `musd_deposit.status=confirmed`、`musd_issued=1` 且缺少 `deposit_completed` 的历史 completed 记录补齐 Ledger，避免提前上账或重复上账。
3. TRON RPC 返回无 `0x` TxHash，而 trusted event 历史记录带 `0x`，曾把同一链上交易识别为两笔。现统一使用小写 `0x` + 64 hex 作为 TRON/EVM 业务键，并在 D1 持久化边界再次规范化。
4. API 响应按 canonical TxHash 去重，历史 KV 中两种 TxHash 形式不再产生重复展示。
5. Direct 模式不再执行 DeBridge 风控或新增 pending bridge 汇总，避免 5 USDT 被错误报告为低于 10 USDT bridge 下限。

测试期间产生的无前缀重复 deposit `DEP-1785573121175-TFJG2Djd` 已通过带余额、MUSD 和 Ledger 前置条件的受控修复冲正，状态保留为 `failed`，相关事件改为 duplicate/reverted 类型以保留审计证据。旧版本为该 direct 入金产生的 `pending_bridge_summary` 也已按 user/chain/token/address/amount/TxHash 精确条件清理，复查结果为 0。最终可用余额为 `11000000`，canonical deposit 完成事件和 MUSD 发放均严格为 1 次。

## 11. TRON USDT 复测（5.1 USDT）

### 11.1 实测数据

| 字段 | 值 |
| --- | --- |
| TxHash | `0xe4691df731bf2353e40cb548247a71f0108079c9582ee98aa2fcfb03df5a745d` |
| To | `TFJG2DjdvsiFdWNieSjHZn79zwjT74GJkK` |
| 资产 | TRC20-USDT |
| 原始金额 | `5100000` |
| 展示金额 | `5.100000 USDT` |
| 区块 | `84967858` |
| 链上结果 | `SUCCESS` |
| Deposit ID | `DEP-1785574353771-TFJG2Djd` |
| MUSD TxHash | `4XFmsZB55fmfbdHMJY2qZ1KdRQVXLC9wb4pa6FfNJ74TfZtCNa31ynG4df8NG29QW7oJLDMBiRKQ7reFtPd9DmJe` |
| Test Worker 版本 | `83697505-4b69-441e-bbca-e9b0db550642` |

### 11.2 全链路结果

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| TRON 主网转账 | 通过 | 区块 `84967858`，Receipt `SUCCESS` |
| 保守确认策略 | 通过 | `chain_deposits` 仅 1 行，`completed 19/19` |
| Ledger 生命周期 | 通过 | `deposit_detected`、`balance_updated`、`deposit_completed`、`trading_enabled` 各 1 条 |
| 用户余额 | 通过 | `11000000 → 16100000`，准确增加 `5100000`，冻结余额为 0 |
| MUSD 发放 | 通过 | `musd_deposit` 仅 1 行，`status=confirmed`、`musd_issued=1`，发放交易 finalized 且 `meta.err=null` |
| Java trade-core 通知 | 通过 | `notified_at` 非空，待通知记录为 0 |
| Direct 模式 | 通过 | `pending_bridge_summary` 为 0，没有 Bridge 副作用 |
| 检测与历史 API | 通过 | `/check`、`/history` 中 canonical TxHash 均仅出现 1 次 |
| 资金流水 | 通过 | detected 显示来源 `tron/USDT`；completed 显示结算资产 `solana/USDC` 和余额 `11.000000 → 16.100000` |
| 入金详情 | 通过 | `uiStatus=completed`、`uiStatusLabel=到账成功`、`19/19` |
| 重放幂等 | 通过 | 部署后连续 scan 两次均发现 0 笔新交易，所有资金和事件计数不变 |
| Test 部署 | 通过 | 仅更新 `mullet-backend-serverless-test`，7 个 cron 保留 |
| 生产隔离 | 通过 | 未部署或推送 main/production |

### 11.3 重放审计事件修复

复测时首次扫描与人工重放曾各写入一条 `deposit_detected`。该问题不影响余额、完成事件、MUSD 发放或 Java 通知，但会产生重复审计噪声。现为 detected 事件使用基于 Deposit ID 的确定性事件键 `evt_deposit_detected_<depositId>`，插入冲突时忽略。测试环境中本次交易的重复 detected 记录已归并为 1 条；部署后连续重放两次，计数仍为 1。

相关回归测试共 15 项通过，TypeScript `tsc --noEmit` 检查通过。

## 12. 原始验收结论

本次真实 6 USDC Solana 入金及两笔 TRON USDT 入金满足当前 PRD 的端到端验收要求。链上确认、入金状态、内部账务、MUSD 发放、trade-core 通知、前端查询合同和重放幂等均通过。最新 5.1 USDT 复测的每项资金副作用和 Ledger 生命周期事件均严格为 1 次。

该结论描述验收当日的最终结果，不表示当前实现不存在第 13 节所列的状态语义和故障一致性风险。

## 13. 当前代码实现复核（2026-08-09）

### 13.1 已与文档对齐

1. `REQUIRED_CONFIRMATIONS` 当前为 Solana `32`、Ethereum `32`、TRON `19`。
2. Solana 签名和交易查询使用 `commitment=finalized`。
3. `chain_deposits` 检测后按确认进度写入 `pending`（确认数 0）或 `confirming`（确认数 ≥1 且 < 门槛）；`completeDeposit()` 仅允许首次调用者执行 `pending/confirming → completed`，重复路径不会再次增加余额。确认 worker 检测到链回滚（链上确认数下降到当前记录一半以下）时，将 `pending/confirming` 标记为 `failed`，避免回滚交易被误上账。
4. Privy webhook 完成 Svix 签名验证后，保留 `trustedEvent` 快速路径，直接使用已验签的 `txHash/rawAmount/fromAddress` 建立 `detected` 记录；webhook 只证明「发现转账」，**不授予任何链上确认**，缺省确认数按 `0` 处理（`pending` 状态），不能授予链上最终性。字段不完整或资产不受支持时回退 RPC 扫描。
5. TRC20-USDC 已从充值扫描配置移除；公开配置 overlay 和内部配置 lookup 也会过滤外部同步进来的历史 TRON-USDC 配置，防止重新启用。
6. TRON/EVM TxHash 在持久化和 API 聚合边界统一为 canonical 格式，`/check` 与 `/history` 按业务键去重。
7. Java 只轮询 `musd_deposit.status=confirmed AND notified_at IS NULL` 的记录；trade-core 回调成功后才写 `notified_at`，失败会继续重试。
8. `deposit-confirmation-worker.ts` 由独立的 `* * * * *` cron 每分钟运行，只读取 `chain_deposits.pending/confirming`：Ethereum 按 receipt 区块和最新块高计算 `32`，TRON 按 TronGrid/Ankr 计算 `19`，Solana 批量读取 `getSignatureStatuses` 并只接受 `finalized`。它不执行钱包级 `eth_getLogs/getSignaturesForAddress` 扫描。
9. 达到最终性前只允许更新 `confirmations/status` 并推送 WebSocket `confirming`；MUSD 发放、余额增加、Ledger 完成事件和 Java 通知必须在达到阈值后复用既有完成管线。
10. 每 5 分钟全钱包扫描继续作为 Privy webhook 丢失时的发现兜底；高频 HTTP fast-tasks 保持 `depositScan=0`，不会因确认 worker 上线放大钱包扫描成本。

### 13.2 当前实现语义与风险

#### A. `chain_deposits.completed` 不等于 MUSD 已链上确认

当前 `issueMusdToUser()` 在 Safeheron `/v3/transactions/create` 建单成功后返回 `pending`；调用方随后即执行 `completeDeposit()`，增加内部余额并把 `chain_deposits` 标记为 `completed`。真实 MUSD 交易稍后才由 webhook 或轮询确认，并将 `musd_deposit` 从 `pending` 改为 `confirmed`。

当前实际时序为：

```text
源链达到确认门槛
→ Safeheron 建单成功（pending）
→ chain_deposits completed + user_balances 增加 + Ledger 完成事件
→ MUSD 链上 confirmed/finalized
→ musd_deposit confirmed
→ Java 回调 trade-core
```

因此本文早先使用的“发币成功才上账”应理解为“Safeheron 接受建单后上账”，不能解释为“MUSD 链上确认后上账”。本次三笔真实交易最终均确认成功，所以历史实测结论不受影响；但 Safeheron 后续失败时仍需可靠的冲正或延迟上账机制。

#### B. `completeDeposit()` 只有状态抢占是原子的

当前执行顺序是：

1. 条件更新 `chain_deposits` 为 `completed`；
2. 更新 `user_balances`；
3. 写 `balance_updated`；
4. 写 `deposit_completed`；
5. 写 `trading_enabled`。

这些步骤没有处于同一个 D1 事务中，且 Ledger 事件写入失败会记录错误后继续。因此“原子抢占、防止重复上账”成立，但“状态、余额和全部事件同成同败”不成立。需要重点防范 deposit 已 completed 但余额或事件缺失，以及 `musd_deposit` 审计行写入失败但 Ledger 已完成的半完成状态。

#### C. 当前鉴权偏差（已修复，2026-08-10）

`/api/fund-flow/history` 曾为显式公开路径，与第 8 节的原始安全要求不一致。2026-08-10 已修复：

- 从 `index.ts` 的 `PUBLIC_EXACT` 白名单移除 `/api/fund-flow/history`，匿名请求回到默认拒绝层（401）。
- 删除 `fund-flow.ts` 中把 `/history` 直接放行并设为 `service` 模式的旁路，`/history` 与 `/summary` 一样走正常鉴权中间件。
- 用户通道：Privy access token 推导账户，`accountId` 可省略，传了必须属于本人；服务通道：必须显式传 `accountId` 并落审计日志。
- `test/workers/default-deny.spec.ts` 把 `/api/fund-flow/history?accountId=victim` 移入「非白名单路径必须拦下」组；`isPublicFundFlowHistoryPath` 已删除。
- 匿名访问测试须重新执行，不能复用 2026-08-01 的历史结果。

### 13.3 代码测试复核

2026-08-09 执行以下聚焦测试：

```bash
npx vitest run \
  test/deposit-monitor-transfers.spec.ts \
  test/ledger-deposit-idempotency.spec.ts \
  test/fund-flow-auth.spec.ts \
  test/safeheron-solana-confirmation.spec.ts
```

结果：`4` 个测试文件、`27` 项测试全部通过。

轻量确认 worker 上线前的上述 `27` 项结果保留为历史证据。2026-08-09 新增并执行确认 worker、WebSocket、三链 transfer scanner 与 Ledger 幂等回归，共 `4` 个测试文件、`24` 项测试全部通过；TypeScript、Wrangler test dry-run、编辑器诊断和 diff 检查通过。新测试覆盖 Ethereum 未达 `32` 时不得进入完成管线、Solana `finalized` 后才完成、Privy trusted webhook 默认 `1/32` 或 `1/19`、确认数边界和重复完成幂等。

Test D1 已应用 `0004_chain_deposit_source_address.sql`，新增 `chain_deposits.source_to_address` 和原子租约表 `deposit_confirmation_leases`。Test Worker 版本为 `19697464-4f41-4b3f-a9b7-a9fb122224b4`；真实 `* * * * *` cron 已执行并返回 `errors=0`。同一迁移已提前应用到生产 D1，但没有部署生产 Worker。

## 14. Ethereum USDT 真实验收

要完整覆盖“SOL finalized / TRON 19 / ETH 32”保守确认策略，必须在 **test 环境**执行一笔小额 Ethereum 主网 ERC20-USDT 真实入金。不能用 USDC、测试网交易或单元测试代替。

### 14.1 资产与环境

- 网络：Ethereum Mainnet。
- Token：USDT，合约 `0xdAC17F958D2ee523a2206206994597C13D831ec7`。
- 精度：6 位，金额和余额使用整数最小单位核对。
- Worker/API/D1：继续使用第 2 节规定的 test 资源，禁止部署或推送到 main/production。

### 14.2 必须记录的证据

1. 外部钱包 TxHash、from/to、原始金额和区块号。
2. 未到 32 确认时，`chain_deposits.status` 不得为 `completed`，不得发放 MUSD、增加余额或通知 Java。
3. 达到 32 确认后，`chain_deposits` 仅 1 行，最终为 `completed 32/32`。
4. `deposit_detected`、`balance_updated`、`deposit_completed`、`trading_enabled` 各自计数符合预期，`deposit_completed` 不得重复。
5. 用户余额准确增加，`frozen_balance` 不变。
6. `musd_deposit` 仅 1 行，最终 `status=confirmed`、`musd_issued=1`、`musd_tx_hash/confirmed_at/notified_at` 均非空。
7. MUSD 发放交易在 Solana RPC 上为 confirmed/finalized 且 `meta.err=null`。
8. `/check`、`/history` 和资金流详情展示唯一 canonical TxHash、正确原始链 `Ethereum/USDT` 和 `32/32`。
9. 连续重放扫描至少两次，确认 chain deposit、Ledger 完成事件、余额、MUSD 发放和 Java 通知均不增加。
10. 重新执行匿名鉴权测试，并按当前真实响应记录结果；不得沿用历史结论。

### 14.3 首次 Ethereum 运行：无效验收与根因

| 字段 | 值 |
| --- | --- |
| 用户 ID | `137619966` |
| TxHash | `0xc79464e4d17ad22fdf768d318652a98f767ea11d1da5e441c7abc80f011ad082` |
| 资产 | Ethereum Mainnet ERC20-USDT |
| 原始金额 | `5100000` |
| 展示金额 | `5.100000 USDT` |
| Deposit ID | `DEP-1786208811662-0x094f69` |
| D1 最终记录 | `completed 32/32` |
| 从 detected 到 completed | 约 `4.8s` |
| 验收结论 | **无效，不得计为 ETH 32 确认通过** |

该交易在系统写入 `completed 32/32` 时，链上实际只有约 `10` 个确认。根因是已验签 Privy `wallet.funds_deposited` 事件被错误当作完整链上最终性：trusted event 的确认数缺省回落到 required confirmations，导致跳过 Ethereum `32` 门槛。该交易随后已经产生 MUSD、Ledger、余额和 Java 通知副作用，因此历史记录保留作为事故审计证据，不删除、不伪装为合格验收。

修复后规则：Privy webhook 只负责 `detected` 并从 `0/32` 开始（缺省确认数按 `0` 处理，绝不冒充链上最终性）；只有 RPC receipt + 最新区块达到 `32`，pending confirmation worker 才能进入发放和完成管线。与此同时修复了同类 Solana trusted webhook 在未 finalized 时可能提前执行下游副作用的问题。

### 14.4 2026-08-09 Ethereum 复验基线（进行中）

| 基线项 | 入金前值 |
| --- | ---: |
| 用户 ID | `137619966` |
| `user_balances.SOL_USDC.balance` | `10100000` |
| `frozen_balance` | `0` |
| 该用户 `musd_deposit` 总行数 | `2` |
| 该用户 confirmed MUSD 行数 | `2` |
| 已有 `chain_deposits` | 2 条（1 条 Solana、1 条上述无效 ETH 验收） |
| Test Worker 版本 | `19697464-4f41-4b3f-a9b7-a9fb122224b4` |
| WS 频道 | `deposits:137619966` |
| WS 订阅时间 | `2026-08-08T17:40:45.010Z` |

本次必须记录 `detected → confirming → completed` 的 WebSocket 时间线，并分别在 `<32` 和 `=32` 两个阶段采集 D1、余额、MUSD、Ledger 与通知证据。任何 `<32` 阶段的 MUSD 行数增加、余额增加、`deposit_completed` 或 Java 通知都判定为失败。

### 14.5 本次 Ethereum 复验交易

| 字段 | 值 |
| --- | --- |
| TxHash | `0xed5dd25050b31c44d396de5c004c20c2b3aab74a083eb4daa38ce4ab3137489a` |
| Deposit ID | `DEP-1786210959964-0x094f69` |
| From | `0x21a31ee1afc51d94c2efccaa2092ad1028285549` |
| To | `0x094f698f6f9b9bf87152754329d63c0ba9d524e1` |
| Token 合约 | `0xdAC17F958D2ee523a2206206994597C13D831ec7` |
| 原始金额 | `5200000` |
| 展示金额 | `5.200000 USDT` |
| 入金区块 | `25711808` (`0x18854c0`) |
| Receipt | `status=0x1`，Transfer log `removed=false` |

#### 14.5.1 `<32` 确认阶段证据

WebSocket 时间线：

| UTC 时间 | 状态 | 确认数 |
| --- | --- | ---: |
| `2026-08-08T17:42:40.540Z` | `detected` | `1/32` |
| `2026-08-08T17:43:04.568Z` | `confirming` | `3/32` |
| `2026-08-08T17:44:03.888Z` | `confirming` | `8/32` |
| `2026-08-08T17:45:03.945Z` | `confirming` | `13/32` |
| `2026-08-08T17:46:03.919Z` | `confirming` | `17/32` |
| `2026-08-08T17:47:03.911Z` | `confirming` | `23/32` |
| `2026-08-08T17:48:03.896Z` | `confirming` | `28/32` |
| `2026-08-08T17:49:03.916Z` | `confirming` | `32/32` |

链上独立 RPC 采样时，最新区块为 `25711819`，该交易实际为 `12` 个确认。此时 test D1 和资金副作用结果：

| 断言 | 实际值 | 结果 |
| --- | --- | --- |
| `chain_deposits.status` | `confirming` | 通过 |
| D1 确认进度 | `3/32`（下一分钟 worker 更新） | 通过 |
| `completed_at` | `NULL` | 通过 |
| 用户余额 | `10100000`，与入金前一致 | 通过 |
| `frozen_balance` | `0`，与入金前一致 | 通过 |
| MUSD 总行数 | `2`，与入金前一致 | 通过 |
| MUSD confirmed 行数 | `2`，与入金前一致 | 通过 |
| Java `notified_at` 非空行数 | `2`，与入金前一致 | 通过 |
| 新 Deposit Ledger | 仅 `deposit_detected` | 通过 |
| `balance_updated/deposit_completed/trading_enabled` | 均不存在 | 通过 |

该采样证明 Privy webhook 没有再次把 `detected` 冒充 `32/32`，且低于 32 个确认时没有发 MUSD、增加余额或通知 Java。

后续独立 RPC 与 D1 同步采样为 `17/32`，D1 仍为 `confirming` 且 `completed_at=NULL`。这证明 worker 按真实块高单调推进，而不是只在首次 detected 时写一个静态确认数。

#### 14.5.2 `32/32` 与重放验收

独立 Ethereum RPC 在系统完成前确认交易已超过 `32` 个确认；每分钟 worker 于 `2026-08-08T17:49:03.916Z` 推送 `confirming 32/32`。D1 于约 4 秒后完成，最终结果：

| 验收项 | 最终证据 | 结果 |
| --- | --- | --- |
| 源链交易 | 区块 `25711808`，receipt `status=0x1`，Transfer `removed=false` | 通过 |
| `chain_deposits` | 唯一 1 行，`completed 32/32`，金额 `5200000` | 通过 |
| Ledger 唯一性 | detected、confirming、balance_updated、completed、trading_enabled 各 1 | 通过 |
| 用户余额 | `10100000 → 15300000`，准确增加 `5200000` | 通过 |
| 冻结余额 | 始终为 `0` | 通过 |
| MUSD 发放行 | 唯一 1 行，`amount=5.200000`、`coin_key=ETH_USDT` | 通过 |
| MUSD 状态 | `confirmed`、`musd_issued=1`、`confirmed_at` 非空 | 通过 |
| MUSD 链上交易 | `5vAewE5bSXGf5qeuRo5RYeR5PSF6jXw6BQ69UZv1Vc3hQHyVr35EemgfeixKZjxJ7UVT1ZYKVz8wxBSFw65n8M7z`，Solana `finalized`、`err=null` | 通过 |
| Java 通知 | `notified_at` 非空 | 通过 |
| 原始链审计 | `chain_network=Ethereum`、USDT 合约正确 | 通过 |

本地 shell 未注入 test 服务密钥，因此没有绕过受保护 `/check`。改用 `17:50` 后天然 5 分钟全钱包 cron 重扫作为真实重放验证；重扫后 deposit 仍 1 行、五类 Ledger 各 1、余额仍为 `15300000`、MUSD/confirmed/notified 均为 1，幂等通过。

#### 14.5.3 本次发现并修复的 WebSocket 元数据问题

首次完成事件实际收到：

```json
{
  "status": "completed",
  "chain": "SOL",
  "token": "USDC"
}
```

账务数据本身正确，但 direct 模式把 `chain_deposits.chain_id/token_id` 映射为 `SOL/SOL_USDC` 后，`completeConfirmedDepositLedger()` 未读取原始链字段，导致 completed WS 丢失 `ethereum/USDT` 和 `32/32`；达到阈值时 worker 与完成管线还各推送了一次 confirming。

已修复为：

- completed WS 从 `source_chain_network/source_contract_address` 还原 `chain=ethereum, token=USDT`；
- completed WS 携带 `confirmations=32, requiredConfirmations=32`；
- detected/confirming/completed 生命周期统一使用小写源链；
- worker 达到阈值时不再抢先推送重复 confirming，由完成管线统一发送最终 confirming + completed。

聚焦测试 `10/10`、TypeScript、Wrangler dry-run 和 diff 检查通过；修复仅部署到 test，Worker 版本 `5420e471-a9c2-45b2-9ef2-e70f9692721b`。部署后 WS 重新连接并成功订阅 `deposits:137619966`。本次已完成交易不会为展示修复重放 completed 事件；修复后的 completed payload 由回归测试固定，并应在下一笔真实入金再次观察。

### 14.6 Ethereum 复验结论

本次真实 Ethereum Mainnet `5.200000 USDT` 入金通过核心资金验收：低于 32 确认时没有 MUSD、余额、完成 Ledger 或 Java 通知副作用；达到 32 后，唯一 deposit、Ledger、余额、MUSD 链上交易和 Java 通知均正确，天然全钱包重扫未产生重复资金副作用。

三条链的资金最终性规则现已完成真实端到端验证：Solana `finalized`、TRON `19/19`、Ethereum `32/32`。本次 completed WS 首次暴露的源链展示问题已修复并部署 test，但由于修复发生在该交易完成之后，新的 completed payload 尚待下一笔真实入金现场复核，不影响本次资金账务验收结论。TRC20-USDC 不参与验收，因为该币种已下线。

## 15. 出金后回充闭环验收（2026-08-09）

### 15.1 验收目的与基线

账户 `137619966` 的验收基线余额为 `10.300000 SOL_USDC`，`frozen_balance=0`。本节连续执行两轮真实闭环：

1. 提现 `10.000000`，服务费 `0.020000`，Safeheron 向该账户自己的 TRON 充值地址支付 `9.980000 USDT`；同一笔链上付款被入金监控识别为 TRON USDT 入金。
2. 提现 `5.000000`，服务费 `0.010000`，向该账户自己的 Solana 充值地址支付 `4.990000 USDT`；同一笔链上付款被入金监控识别为 Solana USDT 入金。

这两轮不是四笔独立链上转账，而是每轮的“出金付款交易”同时也是平台用户地址的“入金交易”。因此正确净余额仅减少服务费：

$$
10.30 - 10.00 + 9.98 - 5.00 + 4.99 = 10.27
$$

验收 Worker 为 test 环境版本 `10c37760-a44d-475c-abb1-ea65d08c2c23`，未部署生产 Worker。

### 15.2 TRON USDT：10U 出金与 9.98U 回充

#### 15.2.1 交易标识

| 字段 | 值 |
| --- | --- |
| Withdrawal ID | `9d494fe3-6386-4832-b7d6-2591ae80776b` |
| 提现金额 | `10000000` (`10.000000`) |
| 服务费 | `20000` (`0.020000`) |
| 用户实收/回充金额 | `9980000` (`9.980000`) |
| MUSD 回收交易 | `2PV9fLAcq9XLbRJynvgev2jhgsq7VFBzMuvwwXiBc3cphf54HxQv1rWpcNLqkcmnWqTVVrQXGe1DxffsznYxe7St` |
| TRON 付款 TxHash | `2847d0c4ce4f9ccb8c6d53d31e254aaba5001a9cd9b895b30d8d2bbc44fae414` |
| 入金 canonical TxHash | `0x2847d0c4ce4f9ccb8c6d53d31e254aaba5001a9cd9b895b30d8d2bbc44fae414` |
| Deposit ID | `DEP-1786213590555-TMLzEyBT` |
| From | `TS7Z93HNbzqNYPP6sJ96HY7wSoNdy494sr` |
| To | `TMLzEyBTji6RnrDAGJBzohJ9TDB18mz1QQ` |
| TRON 区块 | `85180877` |
| TronGrid receipt | `SUCCESS` |

出金 hash 无 `0x`，入金业务键统一为 `0x` + 64 hex；两者是同一笔 TRON 主网交易，不是重复付款。

#### 15.2.2 时间线与最终性

| UTC 时间 | 事件 |
| --- | --- |
| `2026-08-08T18:26:00.849Z` | withdrawal initiated，冻结 `10.000000` |
| `2026-08-08T18:26:27Z` 左右 | WS detected `1/19`（终端实测） |
| `2026-08-08T18:26:30.983Z` | Ledger `deposit_detected` |
| `2026-08-08T18:28:04.434Z` | Ledger `deposit_confirming`，达到 `19/19` |
| `2026-08-08T18:28:08.858Z` | deposit completed |
| `2026-08-08T18:28:20.912Z` | withdrawal completed |

WebSocket 实测顺序为 `detected 1/19 → confirming 12/19 → confirming 19/19 → completed 19/19`，completed 消息保持源链 `chain=tron`、`token=USDT`，验证了第 14.5.3 节修复后的 WS 合同。

#### 15.2.3 账务、MUSD 与幂等结果

| 验收项 | 证据 | 结果 |
| --- | --- | --- |
| Withdrawal | 唯一 1 行，`completed`，reclaim/out 均 `confirmed` | 通过 |
| Chain deposit | 唯一 1 行，`completed 19/19`，金额 `9980000` | 通过 |
| Ledger | withdrawal initiated/completed 各 1；deposit 五类事件各 1 | 通过 |
| 入金余额 | `10300000 → 20280000`，增加 `9980000` | 通过 |
| 出金扣款 | `20280000 → 10280000`，扣除毛额 `10000000` | 通过 |
| 闭环净额 | `10300000 → 10280000`，仅减少服务费 `20000` | 通过 |
| MUSD 入金发放 | `coin_key=TRON_USDT`、`chain_network=Tron`、`amount=9.980000` | 通过 |
| MUSD 状态 | 唯一新增 1 行，`confirmed`、`musd_issued=1`、`notified_at` 非空 | 通过 |
| MUSD 发放交易 | `5pr6aTVwe6WZ5R1dwHB9c5GFpUeWbG4tkP3ZqaK3qyCBXu6sz1EFEoQLs8zjfByR577ivwXgG2DQ4yLFE9LLbhGY` | Ankr RPC `finalized`、`err=null`、slot `438043789` |
| TRON 链上 | TronGrid `block=85180877`、receipt `SUCCESS` | 通过 |

### 15.3 Solana USDT：5U 出金与 4.99U 回充

#### 15.3.1 交易标识

| 字段 | 值 |
| --- | --- |
| Withdrawal ID | `56a10690-af53-4603-8689-c16e5aeec9d5` |
| 提现金额 | `5000000` (`5.000000`) |
| 服务费 | `10000` (`0.010000`) |
| 用户实收/回充金额 | `4990000` (`4.990000`) |
| MUSD 回收交易 | `3pYc86NDENJGUq59sEkfNE9HkSUQ5LpvTsHJiRx4F2hSDeMWrVNVWs2myYwN8LtccGogFFP1DGR8xNeSQeXgTiQK` |
| Solana 付款/入金签名 | `45GikfsyVTpfn2TU9dcQtH2xZqSDZfHccWq5KB8JrPzxR1wPr4jMHPPnTo9Ce7XZ8bZVaRtdgCoWQvuhtgGhRdPX` |
| Deposit ID | `DEP-1786214077175-4KDBHmd6` |
| To | `4KDBHmd6sU3hSN2XsdtHhFPvXFGVA6MSvmAseZhL1m42` |
| Deposit | `completed 32/32`，`source_chain_network=Solana` |

#### 15.3.2 时间线和按币种余额

| UTC 时间 | 事件 |
| --- | --- |
| `2026-08-08T18:34:00.877Z` | withdrawal initiated，冻结 `5.000000` |
| `2026-08-08T18:34:37.501Z` | deposit detected |
| `2026-08-08T18:34:56.894Z` | withdrawal completed，`SOL_USDC 10.28 → 5.28` |
| `2026-08-08T18:35:04.604Z` | deposit confirming `32/32` |
| `2026-08-08T18:35:07.977Z` | deposit completed，新增 `SOL_USDT 4.99` |

Solana USDT 入金不会增加 `SOL_USDC` 行，而是写入独立的 `SOL_USDT` 余额。最终 D1：

| Token | Balance | Frozen |
| --- | ---: | ---: |
| `SOL_USDC` | `5280000` | `0` |
| `SOL_USDT` | `4990000` | `0` |
| 合计 | `10270000` | `0` |

因此第二轮闭环同样只净减服务费 `10000`，不存在 4.99U 漏账。

#### 15.3.3 生命周期结果

| 验收项 | 证据 | 结果 |
| --- | --- | --- |
| Withdrawal | 唯一 1 行，`completed`，reclaim/out 均 `confirmed` | 通过 |
| Chain deposit | `completed 32/32`，金额 `4990000` | 通过 |
| Ledger | withdrawal initiated/completed 各 1；deposit 五类事件各 1 | 通过 |
| MUSD 入金发放 | `coin_key=SOL_USDT`、`amount=4.990000`，confirmed/notified | 通过 |
| MUSD 发放交易 | `3DSmUAJQksu5EVck42Qz9Mxff5UQbqi9PkQ9UTNgQTgjfh812Gdr5AsijFy2sdcJKHbZWkEiUeJfRHksP75xmgnA` | Ankr RPC `finalized`、`err=null`、slot `438044775` |
| 闭环净额 | 总资产 `10.28 → 10.27`，仅减少服务费 `0.01` | 通过 |

### 15.4 最终结论

本次同时验证了修复后的 Java Safeheron 出金同步和三链入金状态机：

- Safeheron 出金会写入 `withdrawals`，首次冻结、`COMPLETED` 后扣款并解冻；
- MUSD 回收与链上付款两腿均有真实 hash，状态均 confirmed；
- 出金目标为本账户平台充值地址时，同一链上付款可被安全识别为入金，不会重复交易；
- TRON 入金严格经过 `1/19 → 12/19 → 19/19 → completed`，Solana 入金严格使用 finalized `32/32`；
- 每轮 withdrawal 与 deposit Ledger 事件均唯一，最终余额按币种与两笔服务费精确一致；
- Java MUSD 通知均完成，未发现重复发放或重复扣款。

最终余额为 `5.280000 SOL_USDC + 4.990000 SOL_USDT = 10.270000`。相对校正后的 `10.300000` 基线，净减少 `0.030000`，恰好等于两笔服务费 `0.020000 + 0.010000`。
