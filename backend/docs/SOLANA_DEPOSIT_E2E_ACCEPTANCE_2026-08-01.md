# Solana USDC / TRON USDT 入金端到端验收（Test 环境）

## 1. 文档目的

本文记录 2026-08-01 在 Mullet test 环境完成的真实 Solana 主网 USDC 和 TRON 主网 USDT 入金验收，并提供可重复执行的接口、链上和数据库核验步骤。

本次验收覆盖：

- 前端充值地址展示及真实入金
- Solana `finalized` 确认策略（系统表示为 `32/32`）
- `chain_deposits` 状态流转与唯一性
- Ledger 事件和用户余额更新
- MUSD 发放、链上确认及 Java trade-core 通知
- 前端充值检测、历史和资金流详情接口
- 重复扫描、重复轮询时的幂等性
- 未授权访问保护

本次不覆盖：

- Ethereum 主网 ERC20-USDT 真实入金 32 个确认的链上等待过程
- 失败交易、链重组和人工补偿流程

ETH `32` 以及保留 `trustedEvent` 快速路径属于配置和代码测试范围，不应以本次 Solana/TRON 实测替代 Ethereum ERC20-USDT 真实入金验收。TRC20-USDC 已下线，不应出现在充值入口或扫描币种中。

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
3. `chain_deposits` 检测后按确认进度写入 `pending` 或 `confirming`；`completeDeposit()` 仅允许首次调用者执行 `pending/confirming → completed`，重复路径不会再次增加余额。
4. Privy webhook 完成 Svix 签名验证后，保留 `trustedEvent` 快速路径，直接使用已验签的 `txHash/rawAmount/fromAddress`；字段不完整或资产不受支持时回退 RPC 扫描。
5. TRC20-USDC 已从充值扫描配置移除；公开配置 overlay 和内部配置 lookup 也会过滤外部同步进来的历史 TRON-USDC 配置，防止重新启用。
6. TRON/EVM TxHash 在持久化和 API 聚合边界统一为 canonical 格式，`/check` 与 `/history` 按业务键去重。
7. Java 只轮询 `musd_deposit.status=confirmed AND notified_at IS NULL` 的记录；trade-core 回调成功后才写 `notified_at`，失败会继续重试。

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

#### C. 当前鉴权偏差

`/api/fund-flow/history` 当前为显式公开路径，与第 8 节的原始安全要求不一致。部署验收时必须重新执行匿名访问测试，不能复用 2026-08-01 的历史结果。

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

当前测试已覆盖 canonical TxHash 去重、Solana `finalized` 查询、重复完成只上账一次和 Safeheron Solana confirmed/finalized 判断；尚未完整覆盖 Ethereum `32`、TRON `19` 边界值、`trustedEvent` 跳过 RPC、TRC20-USDC 配置防回流，以及 Safeheron 最终失败/数据库中途失败的补偿行为。

## 14. 待补 Ethereum USDT 真实验收

要完整覆盖“SOL finalized / TRON 19 / ETH 32”保守确认策略，仍需在 **test 环境**执行一笔小额 Ethereum 主网 ERC20-USDT 真实入金。不能用 USDC、测试网交易或单元测试代替。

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

完成该笔 Ethereum USDT 实测且以上断言全部通过后，才能把三条链的保守确认策略标记为端到端全部验收完成。TRC20-USDC 不参与后续验收，因为该币种已下线。
