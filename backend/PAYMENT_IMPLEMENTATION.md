# 出入金系统实现文档

> 数据库：Cloudflare D1 `d1-cobo-database`（id: `92a1d8b6-70d2-4a1b-a0fb-c130295c7498`）  
> 运行时：Cloudflare Workers · Hono · Drizzle ORM · TypeScript  
> 最后更新：2026-03-02

---

## 一、功能实现状态

### 已实现

| 模块 | 功能 | 实现文件 |
|------|------|----------|
| 入金监控 | 多链 RPC 监听自动到账 | `src/routes/deposit-monitor.ts` |
| 入金 Bridge | 非 Solana 链 → Solana USDC（deBridge） | `src/routes/debridge-bridge.ts` + `auto-bridge.ts` |
| 入金 Swap | Solana 非 USDC → USDC（Jupiter） | `src/routes/swap-withdrawal.ts` `/deposit` |
| 出金 Bridge | Solana USDC → 其它链 | `src/routes/debridge-bridge.ts` `/withdraw` |
| 出金 Swap | Solana USDC → 其它 Solana 资产 | `src/routes/swap-withdrawal.ts` `/withdraw` |
| 出金安全验证 | OTP 验证码 + 钱包签名 | `src/routes/verify-routes.ts` |
| 大额审批工作流 | ≥10,000 USDC 二人审批 | `src/services/withdrawalApproval.ts` |
| 统一资金流水 API | 历史/汇总/详情/手续费预估 | `src/routes/fund-flow.ts` |
| 管理后台出入金 API | 10 个接口 | `src/routes/trade-payment.ts` |
| Ledger 事件记录 | 14 种资金变动事件原子日志 | `src/services/ledger.ts` |
| 风控限额 | 每日 Bridge/Swap/出金次数+金额上限 | `src/services/riskControl.ts` |
| Bridge 订单状态追踪 | 链上确认 + 状态轮询 | `src/routes/debridge-bridge.ts` |
| tradeAccount 多账户 | 同一用户多交易账户余额隔离 | `deposits` / `withdrawals` / `user_balances` 新增 `trade_account_id` |
| 数据库 17 张表 | 已迁移到远程 D1 | `drizzle/migrations/` |

---

## 二、API 接口清单

### 2.1 统一资金流水（前端/App 调用）

基础路径：`/api/fund-flow`

| 方法 | 路径 | 说明 | 关键参数 |
|------|------|------|----------|
| GET | `/history` | 资金流水列表（分页） | `userId`, `limit`, `offset`, `eventType`(逗号分隔), `token`, `chain`, `startTime`, `endTime` |
| GET | `/summary` | 余额汇总（available + frozen） | `userId`, `tradeAccountId`(可选) |
| GET | `/deposit/:depositId` | 入金订单详情 | — |
| GET | `/withdrawal/:withdrawId` | 出金订单详情 | — |
| GET | `/withdraw-estimate` | 出金手续费预估 | `amount`, `chainId` |

**`/withdraw-estimate` 响应示例：**
```json
{
  "success": true,
  "data": {
    "inputAmount": "500",
    "chainId": "SOL",
    "networkFee": "0.000005",
    "feeToken": "SOL",
    "estimatedTime": "< 10s",
    "requiresApproval": false,
    "approvalThreshold": "10000"
  }
}
```

---

### 2.2 出金安全验证

基础路径：`/api/verify`

| 方法 | 路径 | 说明 | 请求体 |
|------|------|------|--------|
| POST | `/send-otp` | 发送 6 位验证码（TTL 10 分钟） | `{ userId, purpose?, email? }` |
| POST | `/confirm-otp` | 核验验证码，返回 `verifyToken`（TTL 30 分钟） | `{ otpId, code }` |
| POST | `/wallet-sign` | 钱包签名所有权验证 | `{ userId, address, message, signature, chain }` |
| GET  | `/check-token` | 检查 verifyToken 是否有效 | `?verifyToken=...` |

**出金路由集成逻辑（`debridge-bridge /withdraw` 和 `swap-withdrawal /withdraw`）：**
```
请求携带 verifyToken
  → 无效 → 401 拒绝
  → 有效 → 检查金额
      ≥ 10,000 USDC → 创建审批单 → 202 返回 approvalId（挂起，不执行）
      < 10,000 USDC → 正常风控 → 执行出金
```

---

### 2.3 管理后台出入金 API

基础路径：`/api/trade-payment/paymentApi`

#### 入金管理

| 方法 | 路径 | 说明 | 关键参数 |
|------|------|------|----------|
| GET | `/deposit/depositOrderListPage` | 入金分页列表 | `account`, `orderNo`, `status`(WAIT/SUCCESS/FAIL), `tradeAccountId`, `startTime`, `endTime`, `current`, `pageSize` |
| GET | `/deposit/getDepositOrderByOrderNo` | 按订单号查入金详情 | `orderNo` |

#### 出金管理

| 方法 | 路径 | 说明 | 关键参数 |
|------|------|------|----------|
| GET | `/withdrawl/withdrawalOrderPageList` | 出金全部列表（分页） | `account`, `orderNo`, `status`(WAIT/SUCCESS/REJECT/RECEIPT/FAIL), `tradeAccountId`, `startTime`, `endTime`, `current`, `pageSize` |
| GET | `/withdrawl/withdrawalOrderApprovalList` | 待审批出金列表 | `status`, `current`, `pageSize` |
| POST | `/withdrawl/approval` | 审批通过 / 拒绝 | `{ orderNo, action: 'approve'|'reject', reason?, approver? }` |

#### 渠道配置

| 方法 | 路径 | 说明 | 关键参数 |
|------|------|------|----------|
| GET | `/channelConfig/list` | 渠道列表 | `channelType`, `isActive` |
| GET | `/channelConfig/detail` | 渠道详情 | `channelId` |
| POST | `/channelConfig/save` | 新增渠道 | `{ channelType, channelName, feeRate, minAmount, maxAmount, configJson }` |
| POST | `/channelConfig/update` | 更新渠道配置 | `{ channelId, ...fields }` |
| POST | `/channelConfig/updateStatus` | 开关渠道 | `{ channelId, isActive: boolean }` |

---

### 2.4 大额审批工作流

门槛：出金金额 **≥ 10,000 USDC**

**审批流程：**
```
用户发起出金（≥10,000 USDC）
  → 系统创建 withdrawal_approvals 记录（status=WAIT）
  → 返回 { requiresApproval: true, approvalId }
  
管理员1 POST /withdrawl/approval { action: 'approve' }
  → approver_1 填写，status 仍为 WAIT

管理员2 POST /withdrawl/approval { action: 'approve' }
  → approver_2 填写，status 变为 APPROVE
  → withdrawals.status 重置为 pending，允许执行

任一管理员 POST /withdrawl/approval { action: 'reject' }
  → status 变为 REJECT，流程终止
```

---

## 三、数据库表结构

> 数据库：Cloudflare D1 SQLite  
> 时间戳字段：INTEGER（毫秒时间戳）  
> 金额字段：TEXT（字符串存储，避免浮点精度问题）

---

### 表1：`cobo_wallets` — Cobo 钱包信息

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | ✅ | autoincrement | |
| `wallet_id` | TEXT UNIQUE | ✅ | | Cobo 钱包 ID |
| `user_id` | TEXT | | | Privy 用户 ID |
| `vault_id` | TEXT | ✅ | | Vault ID |
| `wallet_name` | TEXT | ✅ | | 钱包名称 |
| `wallet_type` | TEXT | | `'MPC'` | |
| `wallet_subtype` | TEXT | | `'Org-Controlled'` | |
| `status` | TEXT | | `'active'` | active / inactive |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |

索引：`idx_wallet_id`, `idx_user_id`

---

### 表2：`cobo_addresses` — Cobo 地址

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | ✅ | autoincrement | |
| `wallet_id` | TEXT | ✅ | | 关联 cobo_wallets |
| `chain_id` | TEXT | ✅ | | ETH / SOL / TRON / ARB 等 |
| `address` | TEXT | ✅ | | 链上地址 |
| `address_encoding` | TEXT | | | |
| `address_type` | TEXT | | `'deposit'` | deposit / withdrawal |
| `is_default` | INTEGER | | `false` | |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |

索引：`idx_wallet_chain(wallet_id, chain_id)`, `idx_address`

---

### 表3：`user_deposit_addresses` — 用户充值地址映射

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | ✅ | autoincrement | |
| `user_id` | TEXT | ✅ | | Privy 用户 ID |
| `chain_id` | TEXT | ✅ | | |
| `address` | TEXT | ✅ | | 用户专属充值地址 |
| `wallet_id` | TEXT | ✅ | | 关联 cobo_wallets |
| `address_index` | INTEGER | | | HD 钱包派生索引 |
| `status` | TEXT | | `'active'` | |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |

索引：`idx_user_chain`, `idx_deposit_address`, `idx_wallet_addresses`

---

### 表4：`user_balances` — 用户余额

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | ✅ | autoincrement | |
| `user_id` | TEXT | ✅ | | Privy 用户 ID |
| `token_id` | TEXT | ✅ | | ETH_USDC / SOL_USDC 等 |
| `chain_id` | TEXT | ✅ | | |
| `balance` | TEXT | ✅ | `'0'` | 可用余额 |
| `frozen_balance` | TEXT | ✅ | `'0'` | 冻结余额（待出金） |
| `trade_account_id` | TEXT | | | 交易账户区分（空=默认账户）|
| `last_updated` | INTEGER | ✅ | | |

索引：`idx_user_balances`, `idx_token_balances`

---

### 表5：`deposits` — 充值记录

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | ✅ | autoincrement | |
| `deposit_id` | TEXT UNIQUE | ✅ | | 内部订单 ID |
| `transaction_id` | TEXT UNIQUE | | | Cobo 交易 ID |
| `user_id` | TEXT | ✅ | | |
| `wallet_id` | TEXT | ✅ | | |
| `chain_id` | TEXT | ✅ | | |
| `token_id` | TEXT | ✅ | | |
| `from_address` | TEXT | ✅ | | 来源地址 |
| `to_address` | TEXT | ✅ | | 用户专属充值地址 |
| `amount` | TEXT | ✅ | | |
| `tx_hash` | TEXT | | | 链上 Hash |
| `status` | TEXT | ✅ | `'pending'` | pending / confirming / completed / failed |
| `confirmations` | INTEGER | | `0` | |
| `required_confirmations` | INTEGER | | | |
| `trade_account_id` | TEXT | | | 多交易账户区分 |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |
| `completed_at` | INTEGER | | | |

索引：`idx_deposit_user`, `idx_deposit_to_addr`, `idx_deposit_tx`, `idx_deposit_status`, `idx_deposit_created`

---

### 表6：`withdrawals` — 提现记录

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | ✅ | autoincrement | |
| `withdraw_id` | TEXT UNIQUE | ✅ | | 内部出金 ID |
| `transaction_id` | TEXT UNIQUE | | | Cobo 交易 ID |
| `user_id` | TEXT | ✅ | | |
| `wallet_id` | TEXT | ✅ | | |
| `chain_id` | TEXT | ✅ | | |
| `token_id` | TEXT | ✅ | | |
| `from_address` | TEXT | ✅ | | |
| `to_address` | TEXT | ✅ | | 目标地址 |
| `amount` | TEXT | ✅ | | |
| `fee` | TEXT | | | 手续费 |
| `tx_hash` | TEXT | | | |
| `memo` | TEXT | | | |
| `status` | TEXT | ✅ | `'pending'` | pending / submitted / processing / completed / failed |
| `risk_status` | TEXT | | | approved / rejected / manual_review |
| `submitted_at` | INTEGER | | | 提交到 Cobo 时间 |
| `completed_at` | INTEGER | | | |
| `approved_by` | TEXT | | | 审批人 |
| `approved_at` | INTEGER | | | |
| `rejection_reason` | TEXT | | | |
| `trade_account_id` | TEXT | | | 多交易账户区分 |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |

索引：`idx_withdrawal_user`, `idx_withdrawal_tx`, `idx_withdrawal_status`, `idx_withdrawal_created`

---

### 表7：`transaction_logs` — 交易日志（Webhook 原始事件）

| 列名 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | INTEGER PK | ✅ | |
| `transaction_id` | TEXT UNIQUE | ✅ | Cobo 交易 ID |
| `event_type` | TEXT | ✅ | Webhook 事件类型 |
| `event_id` | TEXT | | Cobo 事件 ID |
| `payload` | TEXT | ✅ | JSON 原始 Payload |
| `processed` | INTEGER | | `false` |
| `created_at` | INTEGER | ✅ | |

---

### 表8：`bridge_orders` — deBridge 跨链订单

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | ✅ | | |
| `order_id` | TEXT UNIQUE | ✅ | | deBridge 订单 ID |
| `user_id` | TEXT | ✅ | | |
| `source_chain` | TEXT | ✅ | | ETH / TRON / BSC 等 |
| `source_token` | TEXT | ✅ | | USDT / USDC |
| `source_amount` | TEXT | ✅ | | 最小单位 |
| `source_address` | TEXT | | | |
| `destination_chain` | TEXT | ✅ | | |
| `destination_token` | TEXT | ✅ | | |
| `destination_address` | TEXT | ✅ | | |
| `expected_amount` | TEXT | | | 预期到账 |
| `actual_amount` | TEXT | | | 实际到账 |
| `type` | TEXT | ✅ | | consolidation / withdrawal |
| `status` | TEXT | ✅ | `'pending'` | pending / fulfilled / failed |
| `tx_hash` | TEXT | | | 源链 Hash |
| `fulfill_tx_hash` | TEXT | | | 目标链 Hash |
| `retry_count` | INTEGER | | `0` | |
| `last_error` | TEXT | | | |
| `cobo_deposit_id` | TEXT | | | |
| `cobo_transaction_id` | TEXT | | | |
| `cobo_withdrawal_id` | TEXT | | | |
| `is_two_hop` | INTEGER | | `false` | TRON→ETH→SOL 两跳 |
| `first_hop_order_id` | TEXT | | | |
| `second_hop_order_id` | TEXT | | | |
| `current_hop` | INTEGER | | `1` | |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |
| `completed_at` | INTEGER | | | |

索引：`idx_bridge_order_id`, `idx_bridge_user`, `idx_bridge_status`, `idx_bridge_type`, `idx_bridge_created`, `idx_bridge_cobo_deposit`

---

### 表9：`swap_orders` — Jupiter Swap 订单

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `order_id` | TEXT UNIQUE | ✅ | | 内部 Swap 订单 ID |
| `user_id` | TEXT | ✅ | | |
| `type` | TEXT | ✅ | | deposit / withdrawal |
| `source_chain` | TEXT | ✅ | | |
| `source_token` | TEXT | ✅ | | |
| `source_amount` | TEXT | ✅ | | |
| `source_address` | TEXT | | | |
| `source_tx_hash` | TEXT | | | |
| `destination_chain` | TEXT | ✅ | | |
| `destination_token` | TEXT | ✅ | | |
| `destination_address` | TEXT | ✅ | | |
| `expected_amount` | TEXT | | | |
| `actual_amount` | TEXT | | | |
| `protocol_fee` | TEXT | | | 协议费 |
| `gas_fee` | TEXT | | | Gas 费 |
| `slippage` | TEXT | | | 滑点（%） |
| `swap_tool` | TEXT | | | jupiter / lifi / raydium |
| `quote_id` | TEXT | | | 报价 ID |
| `status` | TEXT | ✅ | `'pending_signature'` | pending_signature / signed / submitted / completed / failed |
| `tx_hash` | TEXT | | | |
| `retry_count` | INTEGER | | `0` | |
| `last_error` | TEXT | | | |
| `deposit_id` | TEXT | | | 关联入金 |
| `withdrawal_id` | TEXT | | | 关联出金 |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |
| `completed_at` | INTEGER | | | |

索引：`idx_swap_order_id`, `idx_swap_user`, `idx_swap_type`, `idx_swap_status`, `idx_swap_created`

---

### 表10：`ledger_events` — 资金变动原子日志

| 列名 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | INTEGER PK | | |
| `event_id` | TEXT UNIQUE | ✅ | UUID |
| `user_id` | TEXT | ✅ | |
| `event_type` | TEXT | ✅ | 见下方事件类型列表 |
| `deposit_id` | TEXT | | 关联入金 |
| `withdrawal_id` | TEXT | | 关联出金 |
| `bridge_order_id` | TEXT | | 关联 Bridge |
| `swap_order_id` | TEXT | | 关联 Swap |
| `chain` | TEXT | | |
| `token` | TEXT | | |
| `amount` | TEXT | | |
| `balance_before` | TEXT | | 操作前余额快照 |
| `balance_after` | TEXT | | 操作后余额快照 |
| `tx_hash` | TEXT | | |
| `metadata` | TEXT | | JSON 额外信息 |
| `created_at` | INTEGER | ✅ | |

**事件类型（event_type）：**
`deposit_detected` · `deposit_bridge_started` · `deposit_swap_started` · `deposit_completed` · `withdrawal_initiated` · `withdrawal_bridge_started` · `withdrawal_swap_started` · `withdrawal_completed` · `balance_updated` · `trading_enabled` · `trading_disabled` · `anomaly_detected`

索引：`idx_ledger_event_id`, `idx_ledger_user`, `idx_ledger_type`, `idx_ledger_deposit`, `idx_ledger_withdrawal`, `idx_ledger_created`

---

### 表11：`pending_bridge_summary` — 待 Bridge 汇总

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `user_id` | TEXT | ✅ | | |
| `chain` | TEXT | ✅ | | ETH / TRON / BSC 等 |
| `token` | TEXT | ✅ | | |
| `address` | TEXT | ✅ | | 用户专属充值地址 |
| `pending_amount` | TEXT | ✅ | `'0'` | 待执行数量 |
| `pending_count` | INTEGER | | `0` | 待处理笔数 |
| `last_deposit_tx_hash` | TEXT | | | |
| `last_updated` | INTEGER | ✅ | | |

---

### 表12：`pending_swap_summary` — 待 Swap 汇总

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `user_id` | TEXT | ✅ | | |
| `chain` | TEXT | ✅ | `'SOL'` | |
| `token` | TEXT | ✅ | | USDT / SOL 等 |
| `address` | TEXT | ✅ | | Solana 钱包地址 |
| `pending_amount` | TEXT | ✅ | `'0'` | |
| `pending_count` | INTEGER | | `0` | |
| `last_deposit_tx_hash` | TEXT | | | |
| `last_updated` | INTEGER | ✅ | | |

---

### 表13：`channel_exceptions` — 通道异常记录

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `exception_id` | TEXT UNIQUE | ✅ | | |
| `deposit_id` | TEXT | | | |
| `withdrawal_id` | TEXT | | | |
| `bridge_order_id` | TEXT | | | |
| `swap_order_id` | TEXT | | | |
| `user_id` | TEXT | ✅ | | |
| `io_type` | TEXT | ✅ | | deposit / withdrawal |
| `channel_type` | TEXT | ✅ | | direct / bridge / swap |
| `chain` | TEXT | ✅ | | |
| `token` | TEXT | ✅ | | |
| `amount` | TEXT | ✅ | | |
| `address` | TEXT | | | |
| `reason` | TEXT | ✅ | | bridge_not_arrived / swap_not_arrived / amount_mismatch / timeout / signature_failed / other |
| `detail` | TEXT | | | 详细描述 |
| `status` | TEXT | ✅ | `'open'` | open / resolved / ignored |
| `resolved_at` | INTEGER | | | |
| `resolved_by` | TEXT | | | |
| `resolve_note` | TEXT | | | |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |

---

### 表14：`risk_limits` — 风控限额（每日用量）

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `user_id` | TEXT | ✅ | | |
| `date_key` | TEXT | ✅ | | YYYY-MM-DD |
| `bridge_count_today` | INTEGER | | `0` | |
| `bridge_amount_today` | TEXT | | `'0'` | USD，6 位精度 |
| `swap_count_today` | INTEGER | | `0` | |
| `swap_amount_today` | TEXT | | `'0'` | |
| `withdraw_count_today` | INTEGER | | `0` | |
| `withdraw_amount_today` | TEXT | | `'0'` | |
| `is_blocked` | INTEGER | | `0` | 是否封禁 |
| `block_reason` | TEXT | | | |
| `updated_at` | INTEGER | ✅ | | |

索引：`idx_risk_user_date(user_id, date_key)`, `idx_risk_blocked`

---

### 表15：`withdrawal_approvals` — 大额出金审批工作流 🆕

触发条件：出金金额 ≥ **10,000 USDC**

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `approval_id` | TEXT UNIQUE | ✅ | | 审批单 ID |
| `withdraw_id` | TEXT | ✅ | | 关联 withdrawals |
| `user_id` | TEXT | ✅ | | |
| `amount` | TEXT | ✅ | | USDC 金额 |
| `token_id` | TEXT | ✅ | | |
| `chain_id` | TEXT | ✅ | | |
| `to_address` | TEXT | ✅ | | 目标地址 |
| `status` | TEXT | ✅ | `'WAIT'` | **WAIT** / **APPROVE** / **REJECT** |
| `approver_1` | TEXT | | | 第一位审批人 ID |
| `approver_1_at` | INTEGER | | | |
| `approver_1_action` | TEXT | | | approve / reject |
| `approver_2` | TEXT | | | 第二位审批人 ID |
| `approver_2_at` | INTEGER | | | |
| `approver_2_action` | TEXT | | | approve / reject |
| `reason` | TEXT | | | 拒绝原因 |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |

索引：`idx_wa_approval_id`, `idx_wa_withdraw_id`, `idx_wa_user_id`, `idx_wa_status`

---

### 表16：`otp_verifications` — 出金 OTP 验证 🆕

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `otp_id` | TEXT UNIQUE | ✅ | | |
| `user_id` | TEXT | ✅ | | |
| `purpose` | TEXT | ✅ | `'withdrawal'` | withdrawal / wallet_sign |
| `code` | TEXT | ✅ | | 6 位数字验证码 |
| `expires_at` | INTEGER | ✅ | | OTP 10 分钟 / Token 30 分钟 |
| `verified_at` | INTEGER | | | 核验时间 |
| `verify_token` | TEXT | | | 核验成功后颁发的一次性令牌 |
| `created_at` | INTEGER | ✅ | | |

索引：`idx_otp_id`, `idx_otp_user`, `idx_otp_token`

---

### 表17：`channel_configs` — 渠道配置（管理后台维护）🆕

初始数据：5 条（direct×1, bridge×3, swap×1）

| 列名 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `id` | INTEGER PK | | | |
| `channel_id` | TEXT UNIQUE | ✅ | | 渠道唯一 ID |
| `channel_type` | TEXT | ✅ | | **bridge** / **swap** / **direct** |
| `channel_name` | TEXT | ✅ | | 展示名称 |
| `is_active` | INTEGER | ✅ | `1` | 0=关闭，1=启用 |
| `fee_rate` | TEXT | | `'0'` | 手续费率（% 字符串） |
| `min_amount` | TEXT | | `'0'` | 最小出金额（USDC） |
| `max_amount` | TEXT | | `'0'` | 最大出金额（0=不限） |
| `config_json` | TEXT | | | 扩展配置 JSON |
| `created_at` | INTEGER | ✅ | | |
| `updated_at` | INTEGER | ✅ | | |

索引：`idx_cc_channel_id`, `idx_cc_type`, `idx_cc_active`

---

## 四、数据流图

```
入金流程
─────────────────────────────────────────────────────────
用户充值到专属地址
  → deposit-monitor 监听到账
  → 写 deposits（status=confirming）
  → 写 ledger_events（deposit_detected）

  ┌─ 非 Solana 链 ────────────────────────────────────────
  │   → debridge-bridge /consolidate
  │   → 写 bridge_orders + pending_bridge_summary
  │   → auto-bridge cron 执行 deBridge
  │   → 链上确认后写 ledger_events（deposit_bridge_started）
  │   → 到达 Solana 后写 deposits（completed）+ user_balances
  └───────────────────────────────────────────────────────

  ┌─ Solana 非 USDC ──────────────────────────────────────
  │   → swap-withdrawal /deposit
  │   → 写 swap_orders + pending_swap_summary
  │   → Jupiter Swap 执行
  │   → 完成后写 deposits（completed）+ user_balances
  └───────────────────────────────────────────────────────

  ┌─ Solana USDC 直接入金 ────────────────────────────────
  │   → deposit-monitor 监听
  │   → 直接写 deposits（completed）+ user_balances
  └───────────────────────────────────────────────────────

出金流程
─────────────────────────────────────────────────────────
用户发起出金请求（携带 verifyToken）
  ↓
verify-routes /check-token → 无效 → 401

  ↓ 有效
检查金额
  ├─ ≥ 10,000 USDC → 创建 withdrawal_approvals（WAIT）→ 202
  │                   管理员审批（两人）→ APPROVE → 恢复执行
  └─ < 10,000 USDC → 继续

  ↓ 风控检查 riskControl
  ├─ 超限 → 429

  ├─ 目标链 ≠ Solana → debridge-bridge /withdraw
  │   → freezeBalance → 写 bridge_orders
  │   → 执行 deBridge → 更新 withdrawals + ledger_events
  │
  └─ 目标为 Solana 其它资产 → swap-withdrawal /withdraw
      → freezeBalance → 写 swap_orders
      → Jupiter Swap → 更新 withdrawals + ledger_events
```

---

## 五、数据库迁移记录

| 迁移文件 | 说明 | 状态 |
|----------|------|------|
| `drizzle/migrations/0001_initial.sql` | 表1-14 初始建表 | ✅ 已执行 |
| `drizzle/migrations/0002_trade_payment.sql` | 表15-17 + ALTER 3 张表 + 初始化渠道数据 | ✅ 已执行 |

**0002 迁移内容：**
- 新建 `withdrawal_approvals`（18 列，4 个索引）
- 新建 `otp_verifications`（9 列，3 个索引）
- 新建 `channel_configs`（11 列，3 个索引）
- `ALTER TABLE deposits ADD COLUMN trade_account_id TEXT`
- `ALTER TABLE withdrawals ADD COLUMN trade_account_id TEXT`
- `ALTER TABLE user_balances ADD COLUMN trade_account_id TEXT`
- 插入 5 条默认渠道数据
