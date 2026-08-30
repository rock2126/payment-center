# Mullet Finance 后端 API 接口文档

> **测试时间**: 2026-04-29（最新更新）
> **运行时**: Cloudflare Workers · Hono · Drizzle ORM · TypeScript
> **数据库**: Cloudflare D1 `d1-cobo-database`（id: `92a1d8b6-70d2-4a1b-a0fb-c130295c7498`）
> **生产 Worker Base URL**: `https://api.mulletfinance.xyz`
> **测试 Worker Base URL**: `https://api-test.mulletfinance.xyz`
> **生产管理网关**: `https://manager.mullet.top/api/trade-payment/paymentApi`
> **测试管理网关**: `https://manager-test.mullet.top/api/trade-payment/paymentApi`
> **管理接口鉴权**: 经管理网关调用时由 nginx 自动注入各环境对应的 `X-API-Key`；直连 Worker 管理接口时调用方必须自行携带
> **文档版本**: v5.4（更新全量管理后台 API 真实测试数据；补充 Admin API Key）

---

## ⚠️ 架构说明：两套后端

前端对接 **两套完全独立** 的后端系统：

| 系统 | 生产 / 测试 Base URL | 用途 | 前端调用方式 |
| ------ | ---------- | ------ | ------------ |
| **Cloudflare Worker** | `https://api.mulletfinance.xyz` / `https://api-test.mulletfinance.xyz` | Privy 钱包、充提币、订单管理 | 用户端接口直接 `fetch()`；管理接口优先走对应环境的管理网关 |
| **Java 后端 (BladeX)** | 通过网关代理 | 传统出入金、用户账户管理 | umi `request()` 工具 |

> 本文档只覆盖 **Cloudflare Worker** 接口。Java 后端接口（如 `/api/trade-payment/paymentClient/*`）通过 umi request 工具另行对接，**不走** Worker 域名。管理后台的 `/api/trade-payment/paymentApi/*` 在生产环境由 `manager.mullet.top` 代理到生产 Worker，在测试环境由 `manager-test.mullet.top` 代理到测试 Worker，禁止跨环境混用。

---

## 目录

0. [出入金数据流与业务逻辑](#零出入金数据流与业务逻辑)
1. [系统状态](#一系统状态)
2. [资金流水 API](#二资金流水-api)
3. [出金安全验证 API](#三出金安全验证-api)
4. [管理后台 API（订单+渠道+通道配置）](#四管理后台-api订单渠道通道配置)
   - [补入金明细 API（Swap/Bridge 资损补贴）](#补入金明细-apiswapbridge-资损补贴)
   - [入金补单 API（管理后台人工补录）](#入金补单-api管理后台人工补录)
5. [资产管理 API](#五资产管理-api)
6. [存款监控 API](#六存款监控-api)
6.5. [存款地址 & 支持链/币种配置 API（扫码转入）](#六五存款地址--支持链币种配置-api扫码转入)
6.7. [出金链/币种配置 API](#六七出金链币种配置-api)
7. [Privy Solana 钱包 API](#七privy-solana-钱包-api)
8. [Solana 跨链桥 API](#八solana-跨链桥-api)
9. [TRON 钱包 API](#九tron-钱包-api)
10. [EVM 服务端钱包 API](#十evm-服务端钱包-api)
11. [deBridge 跨链桥 API](#十一debridge-跨链桥-api)
12. [Swap 出入金 API](#十二swap-出入金-api)
13. [MLP 金库 API](#十三mlp-金库-api)
14. [前端已实现接口总览](#十四前端已实现接口总览)
15. [完整测试结果汇总](#完整测试结果汇总)
16. [错误码列表](#错误码列表)

---

## 零、出入金数据流与业务逻辑

### 入金流程

```
用户充值到专属地址
  → deposit-monitor 监听到账
  → 写 deposits（status=confirming）
  → 写 ledger_events（deposit_detected）

  ┌─ 非 Solana 链（ETH / TRON / BSC / ARB 等）────────────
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
```

### 出金流程

```
用户发起出金请求（携带 verifyCode）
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

### 大额出金审批工作流

门槛：出金金额 **≥ 10,000 USDC**

```
用户发起出金（≥10,000 USDC）
  → 系统创建 withdrawal_approvals 记录（status=WAIT）
  → 返回 { requiresApproval: true, approvalId }

任意管理员  POST /api/trade-payment/paymentApi/withdrawl/approval { action: 'approve' }
  → approver1 填写，status 变为 APPROVE
  → withdrawals.status 重置为 pending，允许执行出金

任意管理员  POST /api/trade-payment/paymentApi/withdrawl/approval { action: 'reject' }
  → status 变为 REJECT，流程终止

流程结束后其他管理员进入只能查看审批状态，无法再操作
```

**审批状态枚举**：`WAIT`（待审批）→ `APPROVE`（已通过）/ `REJECT`（已拒绝）

---

## 一、系统状态

### GET /

健康检查，无需认证。

**测试结果** ✅ HTTP 200：
```json
{
  "message": "Mullet Finance Backend API - Powered by Hono", // 系统欢迎消息
  "status": "ok",                                            // 服务状态，ok 表示正常
  "timestamp": "2026-03-02T06:29:07.188Z",                  // 服务器当前时间（ISO 8601 格式）
  "version": "2.0.0",                                        // API 版本号
  "framework": "hono",                                       // 后端框架名称
  "architecture": "cloudflare-workers"                       // 运行架构（Cloudflare Workers 边缘计算）
}
```

---

## 二、资金流水 API

前缀：`/api/fund-flow`，**无需认证**。

### GET /api/fund-flow/history

获取用户出入金历史流水。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| accountId | string | 是 | 交易账户 ID（即 5 开头的账户 ID，非用户 ID） |
| limit | number | 否 | 每页条数（默认 50，最大 200） |
| offset | number | 否 | 分页偏移（默认 0） |
| eventType | string | 否 | 逗号分隔的事件类型，见下方枚举 |
| token | string | 否 | 按 token 过滤，如 `USDC`（大小写不敏感） |
| chain | string | 否 | 按链过滤，支持全名或缩写（大小写不敏感）：`solana`/`SOL`、`ethereum`/`ETH`、`tron`/`TRON` |
| startTime | string | 否 | 开始时间，格式 `YYYY-MM-DD HH:MM:SS`（如 `2026-03-01 00:00:00`） |
| endTime | string | 否 | 结束时间，格式 `YYYY-MM-DD HH:MM:SS`（如 `2026-03-07 23:59:59`） |

**eventType 枚举值**：

| 值 | 说明 |
|----|------|
| `deposit_detected` | 检测到入金 |
| `deposit_bridge_started` | 入金跨链开始 |
| `deposit_swap_started` | 入金 Swap 开始 |
| `deposit_completed` | 入金到账完成 |
| `withdrawal_initiated` | 出金发起 |
| `withdrawal_bridge_started` | 出金跨链开始 |
| `withdrawal_swap_started` | 出金 Swap 开始 |
| `withdrawal_completed` | 出金完成 |
| `balance_updated` | 余额更新 |
| `trading_enabled` | 交易功能开启 |
| `trading_disabled` | 交易功能关闭 |
| `anomaly_detected` | 异常事件 |

**data 数组对象字段**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | number | 自增主键 |
| `eventId` | string | 唯一事件 ID（UUID） |
| `userId` | string | 用户 ID |
| `eventType` | string | 事件类型（见上方枚举） |
| `depositId` | string \| null | 关联入金订单 ID |
| `withdrawalId` | string \| null | 关联出金订单 ID |
| `bridgeOrderId` | string \| null | 关联跨链订单 ID |
| `swapOrderId` | string \| null | 关联 Swap 订单 ID |
| `chain` | string \| null | 链全称小写，如 `solana` / `ethereum` / `tron` |
| `token` | string \| null | 代币符号，如 `USDC` / `USDT` |
| `amount` | string \| null | 本次事件涉及金额（最小单位，6位小数）|
| `amountDisplay` | string \| null | 人类可读金额，如 `"0.100000"`（USDC/USDT 自动÷10^6）|
| `balanceBefore` | string \| null | 操作前余额快照（最小单位；历史补录记录可能为 null）|
| `balanceAfter` | string \| null | 操作后余额快照（最小单位；历史补录记录可能为 null）|
| `txHash` | string \| null | 链上交易哈希 |
| `metadata` | string \| null | JSON 字符串，附加信息（如错误原因、跨链详情） |
| `createdAt` | string (ISO 8601) | 事件创建时间 |
| `depositFromAddress` | string \| null | 入金来源地址（转入地址，含 depositId 的事件才有） |
| `depositToAddress` | string \| null | 入金收款地址（用户专属地址） |
| `depositTransactionId` | string \| null | 入金外部单号（Cobo 数字 ID，如 `84456412...`） |
| `depositStatus` | string \| null | 入金状态：`pending` / `confirming` / `completed` / `failed` |
| `withdrawalFromAddress` | string \| null | 出金发出地址（含 withdrawalId 的事件才有） |
| `withdrawalToAddress` | string \| null | 出金目标地址 |
| `withdrawalTransactionId` | string \| null | 出金外部单号 |
| `withdrawalStatus` | string \| null | 出金状态：`pending` / `submitted` / `processing` / `completed` / `failed` |

**响应示例** ✅ HTTP 200：
```json
{
  "success": true,          // 请求是否成功
  "code": 200,              // 业务状态码
  "msg": "ok",             // 状态消息
  "data": {
    "data": [
      {
        "id": 1,                                          // 自增主键
        "eventId": "evt_01J9XXXXXXXXXXXXXX",              // 唯一事件 ID（UUID）
        "userId": "544459612",                            // 用户 ID
        "eventType": "deposit_completed",                 // 事件类型（见枚举表）
        "depositId": "DEP-1773167951073-4Hf3viT1",       // 关联入金订单 ID
        "withdrawalId": null,                             // 关联出金订单 ID（无则 null）
        "bridgeOrderId": null,                            // 关联跨链订单 ID（无则 null）
        "swapOrderId": null,                              // 关联 Swap 订单 ID（无则 null）
        "chain": "solana",                               // 链名称（小写全称）
        "token": "USDC",                                 // 代币符号
        "amount": "100000000",                           // 事件涉及金额（最小单位，6 位精度）
        "amountDisplay": "100.000000",                   // 人类可读金额（已除以 10^6）
        "balanceBefore": "0",                            // 操作前余额快照（最小单位）
        "balanceAfter": "100000000",                     // 操作后余额快照（最小单位）
        "txHash": "5xNy...abc",                          // 链上交易哈希
        "metadata": null,                                // 附加信息（JSON 字符串，如错误原因）
        "createdAt": "2026-03-07T08:00:00.000Z",         // 事件创建时间（ISO 8601）
        "depositFromAddress": "0x862D...B22A",           // 入金来源地址（转入方）
        "depositToAddress": "4Hf3vi...DkAc",             // 入金收款地址（用户专属充值地址）
        "depositTransactionId": "84456412614549845",     // 入金外部单号（Cobo 数字 ID）
        "depositStatus": "completed",                    // 入金状态：pending/confirming/completed/failed
        "withdrawalFromAddress": null,                   // 出金发出地址（非出金事件为 null）
        "withdrawalToAddress": null,                     // 出金目标地址（非出金事件为 null）
        "withdrawalTransactionId": null,                 // 出金外部单号（非出金事件为 null）
        "withdrawalStatus": null                         // 出金状态（非出金事件为 null）
      }
    ],
    "pagination": {
      "total": 1,       // 总记录数
      "limit": 50,      // 每页条数
      "offset": 0,      // 分页偏移量
      "hasMore": false  // 是否还有更多数据
    }
  }
}
```

---

### GET /api/fund-flow/summary

获取用户资金汇总（各 token 余额 + 出入金总额）。

**查询参数**：`userId`（必填）、`tradeAccountId`（可选）

**测试结果** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "userId": "test",         // 用户 ID
    "tradeAccountId": null,   // 交易账户 ID（可选，null 表示未指定）
    "balances": [],           // 各 token 余额列表（空数组表示无余额记录）
    "summary": {}             // 出入金汇总统计（空对象表示无数据）
  }
}
```

---

### GET /api/fund-flow/deposit/:depositId

获取单笔入金订单详情。路径参数：`depositId`。不存在时返回 404 `{"error":"Deposit not found"}`。

**测试结果** ✅ HTTP 404（nonexistent-id）：`{"error":"Deposit not found"}`

**新增字段（2026-03-03）**：`type`、`uiStatus`、`uiStatusLabel`、`timeline`、`networkFee`

**示例响应**：
```json
{
  "success": true,
  "data": {
    "id": "dep_xxx",             // 入金订单 ID
    "type": "deposit",           // 记录类型：deposit（入金）
    "status": "completed",       // 内部状态：pending/confirming/completed/failed
    "uiStatus": "completed",     // 前端展示状态
    "uiStatusLabel": "到账成功",   // 前端展示状态中文标签
    "timeline": [                // 进度时间轴（按步骤顺序）
      { "step": "initiated",  "label": "发起存款",   "completed": true,  "active": false }, // 已完成步骤
      { "step": "confirming", "label": "网络确认中", "completed": true,  "active": false }, // 已完成步骤
      { "step": "completed",  "label": "存款到账",   "completed": false, "active": true }  // 当前激活步骤
    ],
    "networkFee": null,          // 链上 Gas 费（无 Gas 为 null）
    "amount": "10000000",        // 入金金额（最小单位，USDC 6 位精度 = $10）
    "tokenId": "SOL_USDC"        // 币种 ID
  }
}
```

---

### GET /api/fund-flow/withdrawal/:withdrawId

获取单笔出金订单详情。路径参数：`withdrawId`。不存在时返回 404 `{"error":"Withdrawal not found"}`。

**测试结果** ✅ HTTP 404（nonexistent-id）：`{"error":"Withdrawal not found"}`

**新增字段（2026-03-03）**：`uiStatus`、`uiStatusLabel`、`timeline`、`networkFee`、`networkFeeToken`、`bridgeOrder`（关联 Bridge 订单摘要）、`swapOrder`（关联 Swap 订单摘要）

**示例响应**（出金中，正在 Bridge 阶段）：
```json
{
  "success": true,
  "data": {
    "id": "wd_xxx",              // 出金订单 ID
    "uiStatus": "bridging",      // 当前 UI 状态：bridging（跨链桥接中）
    "uiStatusLabel": "跨链桥接中", // 当前状态中文描述
    "timeline": [                // 出金进度时间轴
      { "step": "initiated",  "label": "发起出金",   "completed": true,  "active": false }, // 已完成
      { "step": "swapping",   "label": "Swap 中",    "completed": true,  "active": false }, // 已完成
      { "step": "bridging",   "label": "跨链桥接中", "completed": false, "active": true },  // 当前步骤
      { "step": "confirming", "label": "目标链确认", "completed": false, "active": false }, // 待完成
      { "step": "completed",  "label": "出金成功",   "completed": false, "active": false }  // 待完成
    ],
    "networkFee": "0.5",         // 链上 Gas 费用金额
    "networkFeeToken": "USDC",   // Gas 费用币种
    "bridgeOrder": {             // 关联的跨链桥订单摘要（无 Bridge 则 null）
      "orderId": "bridge_xxx",       // 跨链订单 ID
      "status": "pending",           // 跨链状态
      "sourceChain": "SOL",          // 源链
      "destinationChain": "ETH"       // 目标链
    },
    "swapOrder": null            // 关联的 Swap 订单摘要（无 Swap 则 null）
  }
}
```

---

### GET /api/fund-flow/withdraw-estimate

出金手续费与时间估算。

**查询参数**：

| 参数 | 类型 | 必填 | 示例 |
|------|------|------|------|
| amount | number | 是 | `100`（USDC） |
| chainId | string | 是 | 支持全名或缩写（大小写不敏感）：`solana`/`SOL`、`ethereum`/`ETH`、`tron`/`TRON`、`BSC`、`ARB`、`BASE` |

**响应字段说明**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `inputAmount` | string | 输入的出金金额（USDC） |
| `chainId` | string | 目标链 |
| `networkFee` | string | 链上 Gas 费用（原生代币计价，如 SOL / ETH） |
| `feeToken` | string | Gas 费用代币符号 |
| `networkFeeUsdc` | string | Gas 费用折合 USDC 的近似值（仅供展示用，实际从原生代币钱包扣除） |
| `serviceFeeRate` | string | 平台服务费率（固定 `0.01%`） |
| `serviceFee` | string | 本次出金的服务费金额（USDC，从出金金额中扣除） |
| `estimatedReceiveAmount` | string | 预计到账 USDC 数量（= 出金金额 − 服务费，Gas 另由原生代币支付） |
| `estimatedTime` | string | 预计到账时间 |
| `requiresApproval` | boolean | 是否需要人工审批（≥ 10000 USDC 触发） |
| `approvalThreshold` | string | 人工审批阈值（USDC） |

**响应示例** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "inputAmount": "100",              // 用户输入的出金金额（USDC）
    "chainId": "solana",               // 目标链名称
    "networkFee": "0.000005",          // 链上 Gas 费（原生代币，此处为 SOL）
    "feeToken": "SOL",                 // Gas 费代币符号
    "networkFeeUsdc": "0.001",         // Gas 费折合 USDC（仅供展示，实际从原生代币钱包扣）
    "serviceFeeRate": "0.01%",         // 平台服务费率
    "serviceFee": "0.010000",          // 本次服务费金额（USDC，从出金金额中扣除）
    "estimatedReceiveAmount": "99.99", // 预计到账 USDC 数量（= 出金额 - 服务费）
    "estimatedTime": "< 10s",          // 预计到账时间描述
    "requiresApproval": false,         // 是否需要人工审批（>= 10000 USDC 时为 true）
    "approvalThreshold": "10000"       // 触发人工审批的门槛金额（USDC）
  }
}
```

---

### GET /api/fund-flow/deposit-estimate

**动态**预估 Solana 直接入金（USDC / USDT）的链上网络费。通过 Solana RPC 实时查询 ATA 租金与优先费，比静态表格更准确。

**查询参数**：

| 参数 | 类型 | 必填 | 示例 |
|------|------|------|------|
| `token` | string | 否（默认 `USDC`） | `USDC` / `USDT` |
| `toAddress` | string | 否 | 接收方 Solana 地址；传入后自动检测是否已有 ATA，有则省去租金 |

**响应字段说明**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `token` | string | 入金代币（USDC / USDT） |
| `chain` | string | 固定 `solana` |
| `feeLamports` | number | 总费用（lamports） |
| `feeSol` | string | 总费用（SOL，9位小数） |
| `feeToken` | string | 固定 `SOL` |
| `feeUsdc` | string \| null | 折合 USDC 金额（实时 SOL 价格，获取失败时为 `null`） |
| `solPrice` | number \| null | 本次使用的 SOL/USDC 价格（Binance 实时，KV 缓存 10s） |
| `breakdown.ataRentLamports` | number | ATA 账户租金（需要创建时 ≈ 2,039,280；已有则为 0） |
| `breakdown.baseTxFeeLamports` | number | 基础交易签名费（固定 5,000） |
| `breakdown.priorityFeeLamports` | number | 优先费（从 `getRecentPrioritizationFees` 75th 百分位计算） |
| `needsAtaCreation` | boolean | 是否需要创建 Associated Token Account |
| `estimatedTime` | string | 预计确认时间 |

> ⚠️ `feeUsdc` 可能为 `null`（Binance 价格获取超时）。前端应做 fallback 处理，例如显示 `"< $0.01"`。

**响应示例（新地址，需要创建 ATA）** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "token": "USDC",
    "chain": "solana",
    "feeLamports": 2044280,
    "feeSol": "0.002044280",
    "feeToken": "SOL",
    "feeUsdc": "0.1860",
    "solPrice": 90.99,
    "breakdown": {
      "ataRentLamports": 2039280,
      "baseTxFeeLamports": 5000,
      "priorityFeeLamports": 0
    },
    "needsAtaCreation": true,
    "estimatedTime": "< 30s"
  }
}
```

**响应示例（已有 ATA 的地址）** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "token": "USDC",
    "chain": "solana",
    "feeLamports": 5000,
    "feeSol": "0.000005000",
    "feeToken": "SOL",
    "feeUsdc": "0.0005",
    "solPrice": 90.99,
    "breakdown": {
      "ataRentLamports": 0,
      "baseTxFeeLamports": 5000,
      "priorityFeeLamports": 0
    },
    "needsAtaCreation": false,
    "estimatedTime": "< 30s"
  }
}
```

---

## 三、出金安全验证 API

前缀：`/api/verify`，无需认证（wallet-sign 需 Bearer token）。

### POST /api/verify/send-otp

发送出金验证码（当前为 mock 实现，不真正发送邮件/短信）。**无需认证。**

**请求体**：
```json
{
  "userId": "114316641",  // 用户 ID
  "purpose": "withdrawal" // 验证用途，默认 withdrawal（出金）
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `userId` | ✅ | 用户 ID |
| `purpose` | - | 用途，默认 `withdrawal` |
| `email` | - | 邮箱（可选，用于未来真实发送） |

**测试结果** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "otpId": "otp_1772521170385_ad6ed2f842eb", // OTP 会话 ID，需传入 confirm-otp
    "expiresIn": 600,                           // 验证码有效期（秒，10 分钟）
    "message": "Verification code sent"         // 提示消息
  }
}
```

> ⚠️ 生产环境不返回 code（仅 development 模式才在响应中携带 `code` 字段）。前端需让用户手动输入收到的验证码。

---

### POST /api/verify/confirm-otp

验证 OTP 码，成功返回 verifyCode。**无需认证。**

**请求体**：
```json
{
  "otpId": "otp_1772521170385_ad6ed2f842eb", // 由 /send-otp 返回的 OTP 会话 ID
  "code": "123456"                            // 用户输入的 6 位验证码
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `otpId` | ✅ | 由 `/send-otp` 返回的 otpId |
| `code` | ✅ | 用户输入的 6 位验证码 |

**成功响应**（code 正确）：
```json
{
  "success": true,
  "data": {
    "verifyCode": "vt_xxxxxxxxxxxxxx", // 验证令牌，用于后续出金请求的 verifyCode 字段
    "expiresIn": 1800,                 // 令牌有效期（秒，30 分钟）
    "message": "Verification successful" // 验证成功提示
  }
}
```

**测试结果** ✅ HTTP 400（code 错误）：`{"error":"Invalid verification code"}`

---

### GET /api/verify/withdraw-message

获取标准出金签名消息。前端**直接拿来签名**，无需自行拼装消息格式。**无需认证。**

**查询参数**：

| 参数 | 必填 | 说明 |
|------|------|------|
| `address` | ✅ | 签名钱包地址（Solana base58 / EVM 0x...） |

**请求示例**：
```
GET /api/verify/withdraw-message?address=BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH
```

**成功响应**：
```json
{
  "success": true,
  "data": {
    "message": "Mullet Finance\nAction: withdrawal\nAddress: BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH\nTimestamp: 1773399739",
    // 标准签名消息模板，4 行用 \n 分隔，前端直接用此内容进行签名
    "address": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH", // 签名地址（与请求参数一致）
    "timestamp": 1773399739, // 消息内的 Unix 秒级时间戳
    "expiresIn": 300         // 消息有效期（秒，5 分钟内必须完成签名）
  }
}
```

> ⏱ 消息有效期 **5 分钟**，超时后用此消息生成的签名将被后端拒绝，需重新获取。

---

### POST /api/verify/wallet-sign

通过钱包签名方式验证出金所有权。**无需认证（不需要 Bearer token）。**

成功后返回 `verifyCode`，可直接用于 `POST /api/swap/withdraw` 或 `POST /api/solana-wallet/transfer` 的 `verifyCode` 字段（有效期 30 分钟）。

---

#### ⚠️ 消息模板（推荐从 GET /api/verify/withdraw-message 获取）

```
Mullet Finance
Action: withdrawal
Address: {钱包地址}
Timestamp: {Unix秒级时间戳}
```

**规则**：
- 4 行，`\n` 分隔，无多余空格
- `Address` 必须与请求 body 中的 `address` 字段完全一致（大小写敏感，Solana 地址区分大小写）
- `Timestamp` 为 Unix 秒级整数，后端校验 **±5 分钟内有效**（防重放攻击）
- 消息用 UTF-8 编码后再签名（不要额外 hash）

---

#### 前端代码示例

**Solana（推荐流程：先调消息接口再签名）**：
```typescript
import bs58 from 'bs58'

// Step 1: 从后端获取消息（推荐，避免手动拼装）
const { data } = await fetch(`/api/verify/withdraw-message?address=${toAddress}`).then(r => r.json())

// Step 2: 签名
const msgBytes = new TextEncoder().encode(data.message)
const sigUint8 = await signMessage(msgBytes)   // Privy signMessage 返回 Uint8Array
const signature = bs58.encode(sigUint8)         // base58 编码后传给后端
```

**EVM**：
```typescript
const { data } = await fetch(`/api/verify/withdraw-message?address=${evmAddress}`).then(r => r.json())
const signature = await signMessage({ message: data.message })   // 返回 0x... hex 字符串
```

**EVM（MetaMask / Privy EVM）**：
```typescript
function buildWithdrawMessage(address: string): string {
  const timestamp = Math.floor(Date.now() / 1000)
  return [
    'Mullet Finance',
    'Action: withdrawal',
    `Address: ${address}`,
    `Timestamp: ${timestamp}`,
  ].join('\n')
}

// Privy EVM 或 wagmi
const message = buildWithdrawMessage(evmAddress)
const signature = await signMessage({ message })       // 返回 0x... hex 字符串
```

---

**请求体**：

| 字段 | 必填 | 说明 |
|------|------|------|
| `userId` | ✅ | 用户 ID |
| `address` | ✅ | 钱包地址（Solana base58 / EVM 0x...） |
| `message` | ✅ | 严格按上方模板构造的签名原文字符串 |
| `signature` | ✅ | Solana：base58 编码的签名 Uint8Array；EVM：`0x...` hex 字符串 |
| `chain` | - | `solana`/`SOL`（默认）/ `ethereum`/`ETH` / `BSC` / `ARB` / `BASE`（大小写不敏感） |

```json
{
  "userId": "114316641",                                                                  // 用户 ID
  "address": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH",                           // 验证的钱包地址
  "message": "Mullet Finance\nAction: withdrawal\nAddress: BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH\nTimestamp: 1738000000",
  // 上方模板构造的签名原文
  "signature": "<base58-encoded-sig>", // Solana: base58 编码的签名；EVM: 0x... hex 字符串
  "chain": "SOL"                       // 链类型：SOL / ETH / BSC / ARB / BASE（不区分大小写）
}
```

**成功响应**：
```json
{
  "success": true,
  "data": {
    "verifyCode": "vt_xxxxxxxxxxxxxx", // 验证令牌，可直接传入出金请求的 verifyCode 字段
    "expiresIn": 1800,                 // 令牌有效期（秒，30 分钟）
    "message": "Wallet ownership verified" // 验证成功提示
  }
}
```

**错误响应说明**：

| HTTP | 说明 |
|------|------|
| 400 | 缺少必填字段 / 消息格式不符合模板 / 地址不一致 / 时间戳超出±5分钟 / 不支持的 chain |
| 401 | 签名验证失败（签名与地址不匹配） |

---

### GET /api/verify/check-token

检查出金验证 token 是否有效。

**查询参数**：`verifyCode`

**测试结果** ✅（缺少参数 → 400 `{"error":"verifyCode is required"}`）

---

## 四、管理后台 API（订单+渠道+通道配置）

前缀：`/api/trade-payment/paymentApi`，**需要 API Key 认证**。

> **认证方式**：所有接口请求头必须加 `X-API-Key: <key>`  
> **Admin API Key**：`<ADMIN_API_KEY>`（由 `ADMIN_API_KEY` 环境变量控制，可通过 `wrangler secret put ADMIN_API_KEY` 更换；来源：`mpx-trade` Java 服务 `application-dev.yml` → `cobo.backend.api-key`）

**示例**：`curl -H "X-API-Key: <ADMIN_API_KEY>" https://api.mulletfinance.xyz/api/trade-payment/paymentApi/deposit/depositOrderListPage`

> ⚠️ **重要**：路径固定为 `/paymentApi`，**不是** `/paymentClient`。

---

### GET /api/trade-payment/paymentApi/deposit/depositOrderListPage

分页查询入金订单（管理后台）。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| account | string | 用户 ID（精确） |
| orderNo | string | 入金订单 ID（depositId，精确） |
| status | string | 内部状态过滤：`pending` / `confirming` / `completed` / `failed` |
| tradeAccountId | string | 交易账户 ID（精确） |
| startTime | number | 起始时间（毫秒时间戳） |
| endTime | number | 结束时间（毫秒时间戳） |
| current | number | 当前页（默认 1） |
| pageSize | number | 每页条数（默认 20，最大 200） |

**返回字段**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `orderNo` | 入金订单 ID（depositId） |
| `channelOrderNo` | 通道订单 ID（transactionId） |
| `channelRevealName` | 链名（chainId） |
| `status` | 映射后状态：`SUCCESS` / `FAIL` / `WAIT` |
| `channelType` | 通道类型（固定为 `direct`） |
| `orderAmount` | 入金金额（USDC 最小单位字符串） |
| `tokenId` | 币种 ID |
| `chainId` | 链网络 |
| `tradeAccountId` | 交易账户 ID |
| `userId` | 用户 ID |
| `fromAddress` | 发起地址 |
| `toAddress` | 收款地址 |
| `txHash` | 链上 txHash |
| `createTime` | 创建时间（ms） |
| `completedTime` | 完成时间（ms） |

> **状态映射**：查询参数 `status` 传内部值（`pending`/`confirming`/`completed`/`failed`），响应中的 `status` 是映射后的展示值（`completed→SUCCESS`，`failed→FAIL`，其余→`WAIT`）。

**测试结果** ✅ HTTP 200（真实数据，总计 140 条记录）：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderNo": "DEP-1767062988-BWeLyCoK",   // 入金订单 ID（depositId）
        "channelOrderNo": "",                    // 通道订单 ID（Privy 直充为空）
        "channelRevealName": "SOL",              // 链名称（chainId）
        "status": "SUCCESS",                     // 展示状态：SUCCESS/FAIL/WAIT
        "channelType": "direct",                 // 通道类型（目前固定为 direct）
        "orderAmount": "9793579",                // 入金金额（USDC 最小单位）
        "tokenId": "SOL_USDC",                  // 币种 ID
        "chainId": "SOL",                       // 链网络
        "tradeAccountId": "114316641",           // 交易账户 ID
        "userId": "114316641",                  // 用户 ID
        "fromAddress": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH", // 入金发起地址
        "toAddress": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH",   // 入金收款地址
        "txHash": "4fbV68hgZei...",             // 链上交易哈希
        "createTime": 1767065966000,             // 创建时间（毫秒时间戳）
        "completedTime": 1767065966000           // 完成时间（毫秒时间戳）
      }
    ],
    "total": 140,     // 总记录数
    "current": 1,     // 当前页码
    "pageSize": 20,   // 每页条数
    "pages": 7        // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/deposit/getDepositOrderByOrderNo

按订单号查询入金订单详情。

**查询参数**：`orderNo`（必填，depositId）

**示例响应** ✅ HTTP 200：
```json
{
  "success": true,
  "data": {
    "orderNo": "DEP-1767062988-BWeLyCoK",   // 入金订单 ID
    "channelOrderNo": "",                    // 通道订单 ID
    "channelRevealName": "SOL",              // 链名称
    "status": "SUCCESS",                     // 状态：SUCCESS/FAIL/WAIT
    "channelType": "direct",                 // 通道类型
    "orderAmount": "9793579",                // 入金金额（USDC 最小单位）
    "tokenId": "SOL_USDC",                  // 币种 ID
    "chainId": "SOL",                       // 链网络
    "tradeAccountId": "114316641",           // 交易账户 ID
    "userId": "114316641",                  // 用户 ID
    "fromAddress": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH", // 入金发起地址
    "toAddress": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH",   // 入金收款地址
    "txHash": "4fbV68hgZei...",             // 链上交易哈希
    "confirmations": 1,                      // 链上确认数
    "createTime": 1767065966000,             // 创建时间（毫秒时间戳）
    "completedTime": 1767065980000           // 完成时间（毫秒时间戳）
  }
}
```

`orderNo` 不存在时返回 404：`{ "error": "Deposit order not found" }`

---

### GET /api/trade-payment/paymentApi/withdrawl/withdrawalOrderApprovalList

获取出金审批订单列表（≥ 10,000 USDC 大额出金由此进入审批流程）。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| status | string | 审批状态：`WAIT`（待审批，默认）/ `SUCCESS`（已通过，内部映射 APPROVE）/ `REJECT`（已拒绝）/ `DONE`（已审批，通过 + 拒绝全部，内部映射 APPROVE \| REJECT） |
| current | number | 当前页（默认 1） |
| pageSize | number | 每页条数（默认 20，最大 200） |

**返回字段**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `approvalId` | 审批记录 ID |
| `orderNo` | 出金订单 ID（withdrawId） |
| `userId` | 用户 ID |
| `amount` | 出金金额（USDC 最小单位） |
| `tokenId` | 币种 ID（如 `SOL_USDC`） |
| `chainId` | 链网络 |
| `toAddress` | 用户出金目标地址 |
| `status` | `WAIT` / `SUCCESS` / `REJECT` |
| `approver` | 第一签审批人 |
| `approverTime` | 第一签时间（ms） |
| `approver2` | 第二签审批人 |
| `approver2Time` | 第二签时间（ms） |
| `reason` | 拒绝原因 |
| `createTime` | 审批单创建时间（ms） |

**status 参数映射表**：

| 请求 status | 查 DB 状态 | 含义 |
|-------------|-----------|------|
| `WAIT`（默认） | `WAIT` | 待审批 |
| `SUCCESS` | `APPROVE` | 已通过 |
| `REJECT` | `REJECT` | 已拒绝 |
| `DONE` | `APPROVE` \| `REJECT` | 已审批（通过 + 拒绝） |

**测试结果** ✅ HTTP 200（2026-04-03，已支持 DONE 状态同时返回通过和拒绝记录）：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "approvalId": "approval_1767062988_abc123", // 审批记录 ID
        "orderNo": "wd_1767062988_def456",          // 关联的出金订单 ID
        "userId": "183565528",                      // 用户 ID
        "amount": "100000",                         // 出金金额（USDC 最小单位）
        "tokenId": "SOL_USDC",                      // 币种 ID
        "chainId": "SOL",                           // 链网络
        "toAddress": "3NZAY8LGopr6PfWbkwk8biQztjfrhyN765d8Sa6gFvxs", // 用户出金目标地址
        "tradeAccountId": "",                       // 交易账户 ID
        "status": "WAIT",                           // 审批状态：WAIT/SUCCESS/REJECT
        "approver": "",                             // 第一签审批人
        "approverTime": null,                       // 第一签审批时间（ms）
        "approver2": "",                            // 第二签审批人
        "approver2Time": null,                      // 第二签审批时间（ms）
        "reason": "",                               // 拒绝原因
        "createTime": 1767065966000                 // 审批单创建时间（ms）
      }
    ],
    "total": 5,     // 总记录数
    "current": 1,   // 当前页
    "pageSize": 20, // 每页条数
    "pages": 1      // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/withdrawl/withdrawalOrderPageList

分页查询全部出金订单列表（含普通提现）。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| account | string | 用户 ID（精确） |
| orderNo | string | 出金订单 ID（withdrawId，精确） |
| status | string | 状态过滤：`WAIT`（待处理）/ `RECEIPT`（处理中）/ `SUCCESS`（成功）/ `FAIL`（失败）/ `DONE`（已完结 = SUCCESS+REJECT，映射 `completed`+`failed`） |
| tradeAccountId | string | 交易账户 ID（精确） |
| startTime | number | 起始时间（毫秒时间戳） |
| endTime | number | 结束时间（毫秒时间戳） |
| current | number | 当前页（默认 1） |
| pageSize | number | 每页条数（默认 20，最大 200） |

**返回字段**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `orderNo` | 出金订单 ID（withdrawId） |
| `account` | 用户 ID |
| `address` | 出金目标地址 |
| `amount` | 出金金额（USDC 最小单位字符串） |
| `fee` | 手续费（USDC 最小单位字符串） |
| `tokenId` | 币种 ID |
| `chainId` | 链网络 |
| `tradeAccountId` | 交易账户 ID |
| `status` | `WAIT` / `RECEIPT` / `SUCCESS` / `FAIL` |
| `txHash` | 链上 TxHash |
| `riskStatus` | 风控状态（如有） |
| `approvedBy` | 审批人（大额出金审批通过后填入） |
| `rejectionReason` | 拒绝原因 |
| `createTime` | 创建时间（ms） |
| `completedTime` | 完成时间（ms） |

**测试结果** ✅ HTTP 200（2026-03-30，total=27）：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderNo": "d142ce86-1d2f-46f1-9f33-36d46d4a2410", // 出金订单 ID
        "account": "180063641",                            // 用户 ID
        "address": "3NZAY8LGopr6PfWbkwk8biQztjfrhyN765d8Sa6gFvxs", // 出金目标地址
        "amount": "2",                                     // 出金金额（USDC 最小单位）
        "fee": "0",                                        // 手续费（USDC 最小单位）
        "tokenId": "SOL_USDC",                             // 币种 ID
        "chainId": "SOL",                                  // 目标链网络
        "tradeAccountId": "",                              // 交易账户 ID
        "status": "WAIT",                                  // 状态：WAIT/RECEIPT/SUCCESS/FAIL
        "txHash": "",                                      // 链上交易哈希（待处理时为空）
        "riskStatus": "",                                  // 风控状态
        "approvedBy": "",                                  // 审批人（大额出金审批通过后填入）
        "rejectionReason": "",                             // 拒绝原因
        "createTime": 1767065966000,                       // 创建时间（ms）
        "completedTime": null                              // 完成时间（待处理为 null）
      }
    ],
    "total": 27,   // 总记录数
    "current": 1,  // 当前页
    "pageSize": 20,// 每页条数
    "pages": 2     // 总页数
  }
}
```

**出金状态枚举**：`WAIT`（待处理）| `RECEIPT`（处理中）| `SUCCESS`（出金成功）| `FAIL`（出金失败）

---

### POST /api/trade-payment/paymentApi/withdrawl/approval

审批通过 / 拒绝大额出金订单（≥ 10,000 USDC，**单人审批即生效**）。

> 完整工作流见 [零、大额出金审批工作流](#大额出金审批工作流)

**请求体**：
```json
{
  "orderNo": "approval_1767062988_abc123", // 审批单 ID（approval_xxx）或出金订单 ID
  "action": "approve",                     // 审批操作：approve（通过）/ reject（拒绝）
  "reason": "金额合规，审批通过",           // 审批原因或拒绝理由
  "approver": "admin1"                     // 审批人标识（管理员用户名）
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `orderNo` | string | ✅ | 审批单 ID（`approval_xxx`）或出金订单 ID（`withdrawId`） |
| `action` | string | ✅ | `approve`（通过）/ `reject`（拒绝）|
| `reason` | string | - | 审批原因/拒绝理由 |
| `approver` | string | - | 审批人标识（如管理员用户名，默认 `admin`） |

**响应**（审批通过，出金放行）：
```json
{
  "success": true,
  "data": {
    "approvalId": "approval_1767062988_abc123", // 审批单 ID
    "status": "APPROVE",                        // 审批结果：APPROVE（通过）
    "canExecute": true,                         // 是否允许执行出金
    "message": "审批通过，执行出金"              // 审批结果描述
  }
}
```

**响应**（拒绝）：
```json
{
  "success": true,
  "data": {
    "approvalId": "approval_1767062988_abc123", // 审批单 ID
    "status": "REJECT",                         // 审批结果：REJECT（已拒绝）
    "canExecute": false,                        // 不允许执行出金
    "message": "审批人已拒绝，流程终止"           // 拒绝结果描述
  }
}
```

**错误响应**：

| HTTP | 说明 |
|------|------|
| 400 | `orderNo` 或 `action` 缺失 / `action` 不是 `approve`/`reject` / 审批单不存在 / 审批流程已完结 |
| 500 | MUSD burn 失败（SOL 链出金放行时触发） |

> **前端判断逻辑**：查看审批单 `approver1` 字段，不为 `null` 说明已有人审批，此时按钮置灰并展示 `status`（`APPROVE`/`REJECT`）。|

---

### GET /api/trade-payment/paymentApi/channelConfig/list

搜索/分页查询通道商配置列表，用于「通道商管理」页面。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| channelId | string | 通道商ID（模糊） |
| channelName | string | 通道商名称（模糊） |
| channelType | string | 通道类型：`Bridge` / `Swap` / `Bridge+Swap` |
| isActive | boolean | 状态过滤 |
| current | number | 当前页（默认 1） |
| pageSize | number | 每页条数（默认 20） |

**返回字段**（每条记录）：

| 字段 | 说明 |
|------|------|
| `channelId` | 通道商唯一 ID |
| `channelName` | 通道商名称 |
| `sortOrder` | 权重排序（数字越小越优先） |
| `channelType` | 通道类型：`Bridge` / `Swap` / `Bridge+Swap` |
| `integrationMode` | 集成模式（如 SDK / API / Widget） |
| `officialUrl` | 官网/文档地址 |
| `feeType` | 收费模式：`percent`（百分比）/ `fixed`（固定） |
| `feeRate` | 收费值 |
| `markupEnabled` | 交易加价状态（true/false） |
| `markupType` | 加价模式：`percent` / `fixed` |
| `markupValue` | 加价值 |
| `slippageMode` | 交易滑点：`auto`（自动）/ `fixed`（固定） |
| `slippageValue` | 固定滑点值（slippageMode=fixed 时有效） |
| `apiKey` | API Key（脱敏返回，后 4 位明文） |
| `supportsAtomic` | 是否支持原子交易 |
| `supportsAutoRefund` | 是否支持自动回退 |
| `supportsManualRecovery` | 是否支持人工捞回 |
| `orderValiditySeconds` | 订单有效时长（秒） |
| `timeoutCancelSeconds` | 超时交易取消（秒） |
| `minAmount` | 最小交易金额 |
| `maxAmount` | 最大交易金额（0 表示无上限） |
| `isActive` | 状态（true 启用） |
| `updatedAt` | 最后更新时间（ms） |

**测试结果** ✅ HTTP 200（5 个通道商）：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "channelId": "debridge",            // 通道商唯一 ID
        "channelName": "deBridge",          // 通道商名称
        "sortOrder": 1,                     // 权重排序（数字越小越优先）
        "channelType": "Bridge",            // 通道类型：Bridge/Swap/Bridge+Swap
        "integrationMode": "API",           // 集成模式：SDK/API/Widget
        "officialUrl": "https://debridge.finance", // 官网文档地址
        "feeType": "percent",               // 收费模式：percent（百分比）/fixed（固定）
        "feeRate": "0.1",                   // 收费比率
        "markupEnabled": false,             // 是否开启交易加价
        "markupType": "percent",            // 加价模式：percent/fixed
        "markupValue": "0",                 // 加价值
        "slippageMode": "auto",             // 滑点模式：auto（自动）/fixed（固定）
        "slippageValue": null,              // 固定滑点值（auto 模式下为 null）
        "apiKey": null,                     // API Key（脏敏返回，后 4 位明文）
        "supportsAtomic": true,             // 是否支持原子交易
        "supportsAutoRefund": true,         // 是否支持自动回退
        "supportsManualRecovery": false,    // 是否支持人工捂回
        "orderValiditySeconds": 3600,       // 订单有效时长（秒）
        "timeoutCancelSeconds": 600,        // 超时取消时限（秒）
        "minAmount": "10",                  // 最小交易金额
        "maxAmount": "0",                   // 最大交易金额（0 表示无上限）
        "isActive": true,                   // 是否启用
        "updatedAt": 1767065966000          // 最后更新时间（ms）
      }
    ],
    "total": 5,     // 总记录数
    "current": 1,   // 当前页
    "pageSize": 20, // 每页条数
    "pages": 1      // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/channelConfig/detail

查询单条通道商详情，用于编辑表单四个 Tab 的数据回显。

**查询参数**：`channelId`（必填）

**返回**：完整的单条通道商配置，字段同 list 列表单项。channelId 不存在返回 404。

---

### POST /api/trade-payment/paymentApi/channelConfig/save

新建通道商配置（对应新增通道商四 Tab 表单全量提交）。

**请求体字段**：

| 字段 | 必填 | 说明 |
|------|------|------|
| `channelId` | ✅ | 通道商唯一 ID（英文，不可重复） |
| `channelName` | ✅ | 通道商名称 |
| `channelType` | ✅ | `Bridge` / `Swap` / `Bridge+Swap` |
| `sortOrder` | - | 权重排序（默认 99） |
| `integrationMode` | - | 集成模式 |
| `officialUrl` | - | 官网/文档地址 |
| `apiKey` | - | API Key（常规 Tab） |
| `feeType` | - | `percent` / `fixed`（费率 Tab） |
| `feeRate` | - | 收费值 |
| `markupEnabled` | - | 是否开启交易加价（费率 Tab） |
| `markupType` | - | `percent` / `fixed` |
| `markupValue` | - | 加价值 |
| `slippageMode` | - | `auto` / `fixed`（费率 Tab） |
| `slippageValue` | - | 固定滑点值 |
| `supportsAtomic` | - | 是否支持原子交易（其它 Tab） |
| `supportsAutoRefund` | - | 是否支持自动回退 |
| `supportsManualRecovery` | - | 是否支持人工捞回 |
| `orderValiditySeconds` | - | 订单有效时长（秒） |
| `timeoutCancelSeconds` | - | 超时交易取消（秒） |
| `minAmount` | - | 最小交易金额 |
| `maxAmount` | - | 最大交易金额 |
| `configJson` | - | 扩展 JSON 配置 |

**请求体示例**：
```json
{
  "channelId": "rango",               // 通道商唯一 ID（英文，不可重复）
  "channelName": "Rango Exchange",     // 通道商名称
  "channelType": "Bridge+Swap",        // 通道类型：Bridge/Swap/Bridge+Swap
  "sortOrder": 2,                      // 权重排序（越小越优先）
  "integrationMode": "API",            // 集成模式
  "officialUrl": "https://rango.exchange", // 官网地址
  "apiKey": "rng_api_key_xxx",         // API Key（存入加密，返回时脏敏）
  "feeType": "percent",               // 收费模式：percent（百分比）/fixed（固定金额）
  "feeRate": "0.15",                  // 收费比率
  "markupEnabled": true,              // 是否开启交易加价
  "markupType": "percent",            // 加价模式
  "markupValue": "0.05",              // 加价值
  "slippageMode": "fixed",            // 滑点模式：fixed（固定滑点）
  "slippageValue": "0.5",             // 固定滑点值（0.5%）
  "supportsAtomic": false,            // 是否支持原子交易
  "supportsAutoRefund": true,         // 是否支持自动回退
  "supportsManualRecovery": true,     // 是否支持人工捂回
  "orderValiditySeconds": 7200,       // 订单有效时长（秒）
  "timeoutCancelSeconds": 900,        // 超时取消时限（秒）
  "minAmount": "5",                   // 最小交易金额
  "maxAmount": "0"                    // 最大交易金额（0 表示无上限）
}
```

**成功响应**：`{ "success": true, "data": { ...完整通道商配置 } }`

---

### POST /api/trade-payment/paymentApi/channelConfig/update

更新通道商配置（必须传 `channelId`，其余字段选填，只更新传入的字段）。

请求体字段同 `save`，以 `channelId` 定位记录（channelId 本身不可修改）。

**成功响应**：`{ "success": true, "data": { ...更新后完整配置 } }`

---

### POST /api/trade-payment/paymentApi/channelConfig/updateStatus

启用 / 禁用通道商（管理后台列表页的「状态」开关）。

**请求体**：`{ "channelId": "rango", "isActive": false }`

**成功响应**：`{ "success": true }`

---

### GET /api/trade-payment/paymentApi/channelTokenConfig/list

**通道商链和币种配置—列表（链和币种 Tab）**

查询指定通道商在各条链上支持的币种配置，对应新增通道商「链和币种」Tab 的数据展示。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| channelId | string | 通道商 ID（**必填**） |
| chainId | string | 链网络过滤，支持全名或缩写（大小写不敏感）：`solana`/`SOL`、`ethereum`/`ETH`、`tron`/`TRON`、`BSC`、`ARB`、`OPT`（不传则返回全部链） |

**返回字段**（每条记录）：

| 字段 | 说明 |
|------|------|
| `id` | 主键 ID |
| `channelId` | 通道商 ID |
| `chainId` | 链网络 |
| `tokenSymbol` | 币种名称（如 USDT / USDC） |
| `contractAddress` | 合约地址 |
| `contractDecimals` | 合约小数位 |
| `minDepositAmount` | 最低入金交易数量 |
| `sellEnabled` | 出售状态（true/false） |
| `buyEnabled` | 购买状态（true/false） |
| `createdAt` / `updatedAt` | 时间戳（ms） |

**示例响应**：
```json
{
  "success": true,
  "data": [
    {
      "id": 1,                              // 主键 ID
      "channelId": "debridge",              // 通道商 ID
      "chainId": "ETH",                     // 链网络
      "tokenSymbol": "USDT",                // 币种符号
      "contractAddress": "0xdAC17F958D2ee523a2206206994597C13D831ec7", // 合约地址
      "contractDecimals": 6,                // 合约小数位
      "minDepositAmount": "10",             // 最低入金数量
      "sellEnabled": true,                  // 是否开启出售
      "buyEnabled": true,                   // 是否开启购买
      "createdAt": 1767065966000,           // 创建时间（ms）
      "updatedAt": 1767065966000            // 最后更新时间（ms）
    }
  ]
}
```

---

### POST /api/trade-payment/paymentApi/channelTokenConfig/save

新增通道商链+币种配置（点击「链和币种」Tab 中的添加行）。

**请求体**：

| 字段 | 必填 | 说明 |
|------|------|------|
| `channelId` | ✅ | 通道商 ID |
| `chainId` | ✅ | 链网络，支持全名或缩写（大小写不敏感）：`solana`/`SOL`、`ethereum`/`ETH`、`tron`/`TRON`、`BSC`、`ARB`、`OPT` |
| `tokenSymbol` | ✅ | 币种名（如 USDT） |
| `contractAddress` | - | 合约地址 |
| `contractDecimals` | - | 合约小数位（默认 18） |
| `minDepositAmount` | - | 最低入金数量（默认 "0"） |
| `sellEnabled` | - | 出售状态（默认 true） |
| `buyEnabled` | - | 购买状态（默认 true） |

```json
{
  "channelId": "debridge",          // 通道商 ID
  "chainId": "TRON",                // 链网络（支持全名或缩写）
  "tokenSymbol": "USDT",            // 币种符号
  "contractAddress": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", // 合约地址
  "contractDecimals": 6,            // 合约小数位
  "minDepositAmount": "5",          // 最低入金数量
  "sellEnabled": true,              // 出售状态（true: 开启）
  "buyEnabled": false               // 购买状态（false: 关闭）
}
```

**成功响应**：`{ "success": true, "data": { ...完整记录 } }`

> ⚠️ 同一个 (channelId, chainId, tokenSymbol) 组合已存在时返回 400 错误。

---

### POST /api/trade-payment/paymentApi/channelTokenConfig/update

更新链+币种配置（必须传 `id`）。

**请求体**：

```json
{
  "id": 3,                           // 记录 ID（必填）
  "contractAddress": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", // 合约地址
  "contractDecimals": 6,             // 合约小数位
  "minDepositAmount": "10",          // 最低入金数量
  "sellEnabled": true,               // 出售状态
  "buyEnabled": true                 // 购买状态
}
```

**成功响应**：`{ "success": true, "data": { ...更新后完整记录 } }`

---

### POST /api/trade-payment/paymentApi/channelTokenConfig/delete

删除单条链+币种配置（「链和币种」Tab 中的行删除）。

**请求体**：`{ "id": 3 }`

**成功响应**：`{ "success": true }`

---

### GET /api/trade-payment/paymentApi/channel/orderPageList

**管理后台：Swap + Bridge 通道订单统一分页列表（2026-03-03 新增）**

将 `swapOrders` 和 `bridgeOrders` 两张表合并查询，支持全量过滤，用于管理后台演示标签页的通道订单列表页面。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| ioOrderId | string | 关联出入金订单 ID（入金/出金 ID 精确匹配） |
| channelOrderId | string | 通道订单 ID（`swapOrders.orderId` / `bridgeOrders.orderId`） |
| channel | string | 通道名称：`jupiter` / `lifi` / `orca` / `raydium` / `debridge` / `rango` / `rocketx`（不区分大小写） |
| type | string | `deposit`（入金）/ `withdrawal`（出金） |
| fromAddress | string | 发起地址 |
| toAddress | string | 接收地址 |
| fromChain | string | 发起链，支持全名或缩写（大小写不敏感）：`solana`/`SOL`、`ethereum`/`ETH`、`tron`/`TRON` |
| fromToken | string | 发起币种：`USDT` / `USDC` |
| toChain | string | 接收链 |
| toToken | string | 接收币种 |
| status | string | `completed`（完成）/ `failed`（失败）/ `exception`（交易异常，即 failed + 有 lastError） |
| timeField | string | 排序/过滤时间字段：`createdAt`（默认）/ `updatedAt` |
| startTime | number | 起始时间（毫秒时间戳） |
| endTime | number | 结束时间（毫秒时间戳） |
| current | number | 当前页（默认 1） |
| pageSize | number | 每页条数（默认 20，最大 100） |

> **智能跳表**：`channel` 为纯 Swap 渠道（jupiter / lifi / orca / raydium）时自动跳过 Bridge 表查询；为 Bridge 渠道（debridge / rango / rocketx）时自动跳过 Swap 表查询。

**返回字段说明**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `channelOrderId` | 通道订单 ID |
| `ioOrderId` | 关联入金/出金订单 ID |
| `channel` | 通道名称（swapTool 或 `debridge`） |
| `type` | `deposit` / `withdrawal` |
| `sourceTxHash` | 发起 txHash |
| `fromAddress` | 发起地址 |
| `fromChain` / `fromToken` / `fromAmount` | 发起链/币种/金额 |
| `toAddress` / `toChain` / `toToken` | 接收地址/链/币种 |
| `toAmount` | 实际到账金额（null = 尚未完成） |
| `expectedAmount` | 预期到账金额 |
| `protocolFee` | 协议费（Swap 订单有值，Bridge 订单为 null） |
| `gasFee` | Gas 费（Swap 订单有值，Bridge 订单为 null） |
| `slippage` | 滑点（Swap 订单有值，Bridge 订单为 null） |
| `status` | 原始状态 |
| `uiStatus` | UI 状态：`completed` / `failed` / `exception` / `pending` |
| `createdAt` / `updatedAt` | 毫秒时间戳 |
| `orderKind` | `swap` / `bridge`（标识来源表） |

**示例响应**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "channelOrderId": "swap_xxx",          // 通道订单 ID
        "ioOrderId": "dep_xxx",                // 关联入金/出金订单 ID
        "channel": "jupiter",                  // 通道名称
        "type": "deposit",                     // deposit（入金）/ withdrawal（出金）
        "sourceTxHash": "4fbV68hg...",         // 发起链上 txHash
        "fromAddress": "BWeLyCoK...",          // 发起地址
        "fromChain": "SOL",                    // 发起链
        "fromToken": "SOL_BONK",               // 发起币种
        "fromAmount": "1000000",               // 发起金额
        "toAddress": "BWeLyCoK...",            // 接收地址
        "toChain": "SOL",                      // 接收链
        "toToken": "SOL_USDC",                 // 接收币种
        "toAmount": "12500000",                // 实际到账金额（null = 尚未完成）
        "expectedAmount": "12480000",          // 预期到账金额
        "protocolFee": "5000",                 // 协议费（Swap 订单有値）
        "gasFee": "1000",                      // Gas 费（Swap 订单有値）
        "slippage": "0.5",                     // 滑点（Swap 订单有値）
        "status": "completed",                 // 原始状态
        "uiStatus": "completed",              // UI 状态：completed/failed/exception/pending
        "createdAt": 1767065966000,            // 创建时间（ms）
        "updatedAt": 1767065980000,            // 最后更新时间（ms）
        "orderKind": "swap"                    // swap（Swap 订单）/ bridge（跨链订单）
      }
    ],
    "total": 1,     // 总记录数
    "current": 1,   // 当前页
    "pageSize": 20, // 每页条数
    "pages": 1,     // 总页数
    "hasMore": false // 是否还有更多数据
  }
}
```

---

### GET /api/trade-payment/paymentApi/deposit/depositDetailList

**管理后台：入金明细列表（2026-03-03 新增）**

返回带通道/路由/Gas 费用富化信息的入金明细，用于管理后台「入金明细」页面。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| orderNo | string | 入金订单 ID（精确） |
| channelOrderId | string | 通道订单 ID（精确），可关联 swapOrders/bridgeOrders |
| channel | string | 支付通道（见下方枚举） |
| userId | string | 用户 ID |
| tradeAccountId | string | 交易账户 ID |
| fromAddress | string | 发起地址（精确） |
| fromChain | string | 发起链网络（见下方枚举） |
| fromToken | string | 发起币种（见下方枚举） |
| status | string | 订单状态（见下方枚举） |
| startTime / endTime | number | 毫秒时间戳 |
| current / pageSize | number | 分页（默认 1/20，最大 50） |

**支付通道（`channel`）枚举** — 对应 UI「支付通道」下拉：

| API 值 | UI 显示 | 说明 |
|--------|---------|------|
| `privy` | Privy | Privy 钱包直充（链上直转 USDC） |
| `debridge` | deBridge | deBridge 跨链桥 |
| `jupiter` | Jup | Jupiter Swap（Solana 链上兑换） |
| `rango` | Rango | Rango 跨链聚合器 |
| `lifi` | LiFi | LiFi 跨链聚合器 |
| `rocketx` | RocketX | RocketX 跨链桥 |

**发起链网络（`fromChain`）枚举** — 对应 UI「发起链网络」下拉（传 API 值，不区分大小写）：

| API 值 | UI 显示 |
|--------|---------|
| `SOL` | Solana |
| `ETH` | Ethereum |
| `TRON` | Tron |
| `BSC` | BSC |
| `ARB` | Arbitrum |
| `BASE` | Base |

**发起币种（`fromToken`）枚举** — 对应 UI「发起币种」下拉：

| API 值 | UI 显示 |
|--------|---------|
| `USDC` | USDC |
| `USDT` | USDT |
| `SOL` | SOL |
| `ETH` | ETH |

**订单状态（`status`）枚举** — 对应 UI「订单状态」下拉：

| 查询参数值 | `status` 字段返回值 | `uiStatus` 字段返回值 | 说明 |
|-----------|--------------------|--------------------|------|
| `completed` | `completed` / `confirmed` | `SUCCESS` | 已到账成功 |
| `failed` | `failed` | `FAIL` | 处理失败 |
| `pending` | `pending` / `confirming` | `WAIT` | 待处理或链上确认中 |

**返回字段**（每条 `records` 项）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `orderNo` | string | 入金订单 ID |
| `channelOrderId` | string \| null | 通道订单 ID（Privy 直充为 null） |
| `channel` | string | 通道名：`Privy` / `deBridge` / `jupiter` / `lifi` 等 |
| `route` | string | 路由：`Wallet`（直充）/ `Bridge`（跨链）/ `Swap` |
| `userId` | string | 用户 ID |
| `tradeAccountId` | string \| null | 交易账户 ID |
| `fromAddress` | string | 用户发起地址 |
| `fromChain` | string | 发起链（SOL / ETH / TRON / BSC 等） |
| `fromToken` | string | 发起币种（USDC / USDT / SOL 等） |
| `fromAmount` | string | **用户原始发起金额**（USDC 小数，6位精度，如 `"200.340000"`） |
| `txList` | array | 链上交易列表（Wallet/Swap 通常1条；Bridge 跨链有2条：源链tx + 目标链tx） |
| `arrivedAmountUsdc` | string \| null | **实际到账 USDC**（Swap/Bridge 经滑点后的金额，USDC 小数 6位精度）；Privy 直充与 `fromAmount` 相同 |
| `gasFee` | string \| null | Gas 费（仅 Swap 路由有值，Bridge/Wallet 为 null） |
| `gasFeeToken` | string \| null | Gas 费币种（SOL / ETH 等，Bridge/Wallet 为 null） |
| `status` | string | 原始状态值（`completed` / `confirmed` / `failed` / `pending` / `confirming`） |
| `uiStatus` | string | 前端展示状态：`SUCCESS` / `FAIL` / `WAIT` |
| `createdAt` | number \| null | 创建时间戳（ms） |
| `updatedAt` | number \| null | 最后更新时间戳（ms） |
| `completedAt` | number \| null | 完成时间戳（ms），未完成为 null |

> **`fromAmount` vs `arrivedAmountUsdc` 说明**
> - `fromAmount`：用户钱包实际发出的金额（扣除链上 gas 前），是通知用户"您充值了多少"的依据
> - `arrivedAmountUsdc`：经过 Swap/Bridge 后真正到账的 USDC 金额；Privy 直充两者相同；差值即为滑点/桥接费损耗

> **`txList` 每项字段**
> | 字段 | 说明 |
> |------|------|
> | `txHash` | 链上交易哈希 |
> | `fromAddress` | 发起地址（Bridge 目标链tx该字段为 null） |
> | `toAddress` | 接收地址（Bridge 源链tx该字段为 null） |
> | `network` | 链名称：`Solana` / `Ethereum` / `Tron` / `BSC` / `Arbitrum` / `Base` |

**示例响应（Swap 场景）**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderNo": "DEP-1767xxx",              // 入金订单 ID
        "channelOrderId": "swap_xxx",          // 通道订单 ID（Privy 直充为 null）
        "channel": "jupiter",                  // 通道名称
        "route": "Swap",                        // 路由：Wallet（直充）/Bridge（跨链）/Swap
        "userId": "114316641",                 // 用户 ID
        "tradeAccountId": "ACC-xxx",           // 交易账户 ID
        "fromAddress": "BWeLyCoK...",          // 用户发起地址
        "fromChain": "SOL",                    // 发起链
        "fromToken": "USDT",                   // 发起币种
        "fromAmount": "10.000000",             // 用户原始发起金额（6 位小数）
        "txList": [
          {
            "txHash": "4fbV68hg...",           // 链上交易哈希
            "fromAddress": "BWeLyCoK...",      // 发起地址
            "toAddress": "DestAddr...",        // 接收地址
            "network": "Solana"               // 链名称
          }
        ],
        "arrivedAmountUsdc": "9.980000",       // 实际到账 USDC（滑点后，6 位小数）
        "gasFee": "0.001000",                  // Gas 费（仅 Swap 有値）
        "gasFeeToken": "SOL",                  // Gas 费币种（仅 Swap 有値）
        "status": "completed",                 // 原始状态字符串
        "uiStatus": "SUCCESS",                // 前端展示状态：SUCCESS/FAIL/WAIT
        "createdAt": 1767065966000,            // 创建时间（ms）
        "updatedAt": 1767065980000,            // 最后更新时间（ms）
        "completedAt": 1767065980000           // 完成时间（ms）
      }
    ],
    "total": 1,     // 总记录数
    "current": 1,   // 当前页
    "pageSize": 20, // 每页条数
    "pages": 1      // 总页数
  }
}
```

**示例响应（Bridge 跨链场景）**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderNo": "DCRJ202602290001345",       // 入金订单 ID
        "channelOrderId": "bridge_order_xxx",  // 通道订单 ID
        "channel": "deBridge",                 // 通道名称
        "route": "Bridge",                      // 跨链路由
        "userId": "User ID1233",               // 用户 ID
        "tradeAccountId": "账户ID",           // 交易账户 ID
        "fromAddress": "0x1234...5678",        // 用户发起地址（EVM）
        "fromChain": "ETH",                    // 发起链
        "fromToken": "USDC",                   // 发起币种
        "fromAmount": "200.340000",            // 用户充値金额（6 位小数）
        "txList": [
          {
            "txHash": "0xabc...",             // 源链交易 txHash（ETH）
            "fromAddress": "0x1234...5678",  // 源链发起地址
            "toAddress": null,               // 源链 tx 接收方为 null
            "network": "Ethereum"            // 源链名称
          },
          {
            "txHash": "SolTxHash...",        // 目标链释放 tx（SOL）
            "fromAddress": null,             // 目标链 tx 发起方为 null
            "toAddress": "SolWalletAddr...", // 到账 Solana 地址
            "network": "Solana"             // 目标链名称
          }
        ],
        "arrivedAmountUsdc": "198.900000",    // 实际到账 USDC（跨链滑点后）
        "gasFee": null,                        // Gas 费（Bridge 为 null）
        "gasFeeToken": null,                   // Gas 费币种（Bridge 为 null）
        "status": "completed",                // 原始状态
        "uiStatus": "SUCCESS",               // 前端展示状态
        "createdAt": 1740844872000,           // 创建时间（ms）
        "updatedAt": 1740844900000,           // 最后更新时间（ms）
        "completedAt": 1740844900000          // 完成时间（ms）
      }
    ],
    "total": 1,     // 总记录数
    "current": 1,   // 当前页
    "pageSize": 20, // 每页条数
    "pages": 1      // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/withdrawl/withdrawalDetailList

**管理后台：出金明细列表（2026-03-03 新增）**

返回带通道/路由/Gas 费用富化信息的出金明细，用于管理后台「出金明细」列表页及「出金单明细」详情页。

> **详情页用法**：传 `orderNo=出金订单ID` 即可获取单条订单的完整明细（`total: 1`，取 `records[0]`）。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| orderNo | string | 出金订单 ID（精确） |
| channelOrderId | string | 通道订单 ID（精确） |
| channel | string | 支付通道（见下方枚举） |
| userId | string | 用户 ID |
| tradeAccountId | string | 交易账户 ID |
| toAddress | string | 接收地址（精确） |
| toChain | string | 接收链网络（见下方枚举） |
| toToken | string | 接收币种（见下方枚举） |
| status | string | 订单状态（见下方枚举） |
| startTime / endTime | number | 毫秒时间戳 |
| current / pageSize | number | 分页（默认 1/20，最大 100） |

**支付通道（`channel`）枚举** — 对应 UI「支付通道」下拉：

| API 值 | UI 显示 | 说明 |
|--------|---------|------|
| `privy` | Privy | Privy 钱包直转 |
| `debridge` | deBridge | deBridge 跨链桥 |
| `jupiter` | Jup | Jupiter Swap |
| `rango` | Rango | Rango 跨链聚合器 |
| `lifi` | LiFi | LiFi 跨链聚合器 |
| `rocketx` | RocketX | RocketX 跨链桥 |

**接收链网络（`toChain`）枚举** — 对应 UI「发起链网络」下拉（传 API 值，不区分大小写）：

| API 值 | UI 显示 |
|--------|---------|
| `SOL` | Solana |
| `ETH` | Ethereum |
| `TRON` | Tron |
| `BSC` | BSC |
| `ARB` | Arbitrum |
| `BASE` | Base |

**接收币种（`toToken`）枚举** — 对应 UI「发起币种」下拉：

| API 值 | UI 显示 |
|--------|---------|
| `USDC` | USDC |
| `USDT` | USDT |
| `SOL` | SOL |
| `ETH` | ETH |

**订单状态（`status`）枚举** — 查询参数传此值，返回 `uiStatus` 为对应中文：

| `status` 查询值 | `uiStatus` 展示 | 说明 |
|----------------|----------------|------|
| `completed` | 已完成 | 出金成功 |
| `processing` | 处理中 | 链上处理中 |
| `failed` | 失败 | 出金失败 |
| `submitted` | 已提交 | 已提交待处理 |
| `pending` | 待审批 | 待审批 |

**返回字段**（每条 `records` 项）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `orderNo` | string | 出金订单 ID |
| `channelOrderId` | string\|null | 最新通道订单 ID |
| `channel` | string | 通道名（`Privy` / `deBridge` / `jupiter` / `lifi` 等） |
| `route` | string | 路由：`Wallet` / `Bridge` / `Swap` |
| `userId` | string | 用户 ID |
| `tradeAccountId` | string\|null | 交易账户 ID |
| `toAddress` | string | 接收地址 |
| `toChain` | string | 接收链（`SOL` / `ETH` / `BSC` 等） |
| `toToken` | string\|null | 接收币种（`USDC` / `USDT` 等） |
| `fromAmountUsdc` | string\|null | 用户发起出金 USDC 金额（6 位小数） |
| `arrivedAmount` | string\|null | 实际到账金额（6 位小数） |
| `gasFeeUsdc` | string\|null | Gas 费（USDC，6 位小数） |
| `status` | string | 原始状态（`completed` / `failed` / `processing` 等） |
| `uiStatus` | string | UI 展示状态（`已完成` / `处理中` / `失败` / `已提交` / `待审批`） |
| `riskStatus` | string\|null | 风控状态 |
| `createdAt` / `updatedAt` / `completedAt` | number\|null | 时间戳（ms） |
| `txList` | array | **链上交易列表**（结构见下方，与入金明细结构保持一致） |
| `orders` | array | **通道订单列表**（Bridge / Swap 明细，结构见下方） |

**`txList` 元素结构**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `txHash` | string | 链上交易哈希 |
| `fromAddress` | string\|null | 发起地址（热钱包地址 / 发起地址） |
| `toAddress` | string\|null | 接收地址（接收地址 / 用户目标地址） |
| `network` | string | 链网络名称（`Solana` / `Ethereum` / `BSC` 等） |

> Bridge 类型出金通常有 2 条 tx：第 1 条（热钱包→锁定合约，Solana），第 2 条（目标链释放，Ethereum 等）。Swap / Wallet 类型通常 1 条。

**`orders` 元素结构**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `orderId` | string\|null | 通道订单 ID |
| `type` | string | `Bridge` / `Swap` |
| `channel` | string | 通道名（`deBridge` / `jupiter` / `lifi` 等） |
| `status` | string\|null | 通道订单状态 |
| `fromAmount` | string\|null | 发起金额（USDC，6 位小数） |
| `toAmount` | string\|null | 到达金额（USDC，6 位小数） |
| `fromChain` | string\|null | 发起链 |
| `toChain` | string\|null | 目标链 |
| `gasFee` | string\|null | Gas 费（USDC） |
| `createdAt` | number\|null | 时间戳（ms） |

**返回示例**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderNo": "DCRJ202602280001345",        // 出金订单 ID
        "channelOrderId": "channel_order_id_001",// 最新通道订单 ID
        "channel": "deBridge",                   // 通道名称
        "route": "Bridge",                        // 跨链路由
        "userId": "User ID1233",                 // 用户 ID
        "tradeAccountId": "1001",                // 交易账户 ID
        "toAddress": "0x1234...5678",            // 接收地址
        "toChain": "ETH",                        // 接收链
        "toToken": "USDC",                       // 接收币种
        "fromAmountUsdc": "200.340000",          // 用户发起出金 USDC（6 位小数）
        "arrivedAmount": "199.850000",           // 实际到账金额（6 位小数）
        "gasFeeUsdc": null,                      // Gas 费 USDC（Bridge 为 null）
        "status": "completed",                   // 原始状态
        "uiStatus": "已完成",                  // UI 展示状态（中文）
        "riskStatus": null,                      // 风控状态
        "createdAt": 1740844800000,              // 创建时间（ms）
        "updatedAt": 1740844900000,              // 最后更新时间（ms）
        "completedAt": 1740844900000,            // 完成时间（ms）
        "txList": [
          {
            "txHash": "5xNy...abc",             // 源链 tx（热钱包→锁定合约，Solana）
            "fromAddress": "HotWallet111...sol",// 热钱包地址
            "toAddress": null,                  // 源链接收地址为 null
            "network": "Solana"                // 源链名称
          },
          {
            "txHash": "0xabc...def",            // 目标链释放 tx（Ethereum）
            "fromAddress": null,                // 目标链发起方为 null
            "toAddress": "0x1234...5678",       // 用户目标地址
            "network": "Ethereum"              // 目标链名称
          }
        ],
        "orders": [
          {
            "orderId": "channel_order_id_001",  // 通道订单 ID
            "type": "Bridge",                   // Bridge 或 Swap
            "channel": "deBridge",              // 通道名称
            "status": "fulfilled",              // 通道订单状态
            "fromAmount": "200.340000",         // 发起金额（USDC 6 位）
            "toAmount": "199.850000",           // 到达金额（USDC 6 位）
            "fromChain": "SOL",                 // 发起链
            "toChain": "ETH",                   // 目标链
            "gasFee": null,                     // Gas 费（Bridge 为 null）
            "createdAt": 1740844800000          // 创建时间（ms）
          }
        ]
      }
    ],
    "total": 1,     // 总记录数
    "current": 1,   // 当前页
    "pageSize": 20, // 每页条数
    "pages": 1      // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/config/filterOptions

**管理后台：下拉筛选配置项（2026-04-02 新增）**

动态返回入金明细/出金明细页面所有下拉菜单的配置项，渠道/链/币种均从数据库读取，状态枚举静态返回。

**查询参数**：无

**返回字段**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `channels` | array | 支付通道列表，来自 `channel_configs` 表（仅激活渠道） |
| `chains` | array | 链网络列表，来自 `token_configs` 表去重 |
| `tokens` | array | 币种列表，来自 `token_configs` 表去重 |
| `depositStatuses` | array | 入金订单状态枚举 |
| `withdrawalStatuses` | array | 出金订单状态枚举 |

**`channels` 每项字段**：

| 字段 | 说明 |
|------|------|
| `value` | API 传参值（如 `privy`、`debridge`） |
| `label` | UI 展示名（如 `Privy`、`deBridge`） |

**`chains` 每项字段**：

| 字段 | 说明 |
|------|------|
| `value` | API 传参值（如 `SOL`、`ETH`） |
| `label` | UI 展示名（如 `Solana`、`Ethereum`） |
| `chainLogoUrl` | 链图标 URL |
| `depositEnabled` | 是否支持入金 |
| `withdrawalEnabled` | 是否支持出金 |

**`tokens` 每项字段**：

| 字段 | 说明 |
|------|------|
| `value` | API 传参值（如 `USDC`、`USDT`） |
| `label` | UI 展示名（同 value） |
| `logoUrl` | 币种图标 URL |
| `depositEnabled` | 是否支持入金 |
| `withdrawalEnabled` | 是否支持出金 |

**`depositStatuses` / `withdrawalStatuses` 每项字段**：

| 字段 | 说明 |
|------|------|
| `value` | API 传参值 |
| `label` | UI 展示名（中文） |
| `uiStatus` | 内部 UI 状态码（`SUCCESS` / `FAIL` / `WAIT` / `RECEIPT`） |

**示例响应**：
```json
{
  "success": true,
  "data": {
    "channels": [
      { "value": "privy",    "label": "Privy" },    // 通道商 ID 及展示名
      { "value": "debridge", "label": "deBridge" },
      { "value": "jupiter",  "label": "Jup" },
      { "value": "rango",    "label": "Rango" }
    ],
    "chains": [
      { "value": "SOL",  "label": "Solana",   "chainLogoUrl": "https://...", "depositEnabled": true, "withdrawalEnabled": true },  // 支持入金和出金
      { "value": "ETH",  "label": "Ethereum", "chainLogoUrl": "https://...", "depositEnabled": true, "withdrawalEnabled": true },  // 支持入金和出金
      { "value": "TRON", "label": "Tron",     "chainLogoUrl": "https://...", "depositEnabled": true, "withdrawalEnabled": false } // 仅支持入金
    ],
    "tokens": [
      { "value": "USDC", "label": "USDC", "logoUrl": "https://...", "depositEnabled": true, "withdrawalEnabled": true },  // 支持入金和出金
      { "value": "USDT", "label": "USDT", "logoUrl": "https://...", "depositEnabled": true, "withdrawalEnabled": false } // 仅支持入金
    ],
    "depositStatuses": [
      { "value": "completed",  "label": "完成",    "uiStatus": "SUCCESS" }, // 入金成功
      { "value": "confirming", "label": "交易异常", "uiStatus": "WAIT" },   // 链上确认中
      { "value": "failed",     "label": "失败",    "uiStatus": "FAIL" },   // 入金失败
      { "value": "pending",    "label": "待处理",   "uiStatus": "WAIT" }   // 待处理
    ],
    "withdrawalStatuses": [
      { "value": "completed",  "label": "完成",    "uiStatus": "SUCCESS" }, // 出金成功
      { "value": "processing", "label": "交易异常", "uiStatus": "RECEIPT" },// 链上处理中
      { "value": "failed",     "label": "失败",    "uiStatus": "FAIL" },   // 出金失败
      { "value": "submitted",  "label": "已提交",   "uiStatus": "WAIT" },  // 已提交待处理
      { "value": "pending",    "label": "待审批",   "uiStatus": "WAIT" }   // 待审批
    ]
  }
}
```

**示例**：`curl -H "X-API-Key: ..." https://api.mulletfinance.xyz/api/trade-payment/paymentApi/config/filterOptions`

---

### GET /api/trade-payment/paymentApi/pendingBridge/userList

**演示页：待跨链交易—用户维度列表（2026-03-03 新增）**

返回每个用户在各链/币种上的待跨链（Bridge + Swap）数量，用于演示标签页左侧用户维度列表。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| userId | string | 用户 ID 过滤 |
| tradeAccountId | string | 交易账户 ID 过滤 |
| chain | string | 链网络过滤 |
| token | string | 币种过滤 |
| kind | string | `bridge`（仅跨链）/ `swap`（仅 Swap），不传则返回全部 |
| current / pageSize | number | 分页（默认 1/20） |

**返回字段**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `userId` | 用户 ID |
| `tradeAccountId` | 交易账户 ID（通过关联 deposits 查询得出） |
| `chain` | 链网络 |
| `token` | 币种 |
| `address` | 用户钱包地址 |
| `kind` | `bridge` / `swap` |
| `pendingAmount` | 待处理总金额 |
| `pendingCount` | 待处理笔数 |
| `lastDepositTxHash` | 最近一笔入金 txHash |
| `lastUpdated` | 最后更新时间（ms） |

---

### GET /api/trade-payment/paymentApi/pendingBridge/summary

**演示页：待跨链交易—链+币种汇总（2026-03-03 新增）**

按链和币种聚合所有用户的待跨链数量及关联账户数，用于演示标签页右侧聚合视图。

**查询参数**：`chain`、`token`、`kind`（`bridge`/`swap`）

**示例响应**：
```json
{
  "success": true,
  "data": [
    {
      "chain": "ETH",                       // 链名称
      "token": "USDT",                      // 币种符号
      "kind": "bridge",                     // bridge（跨链）/ swap
      "totalPendingAmount": "12500000000",  // 待处理总金额（USDC 最小单位）
      "totalPendingCount": 42,              // 待处理总笔数
      "accountCount": 15                    // 关联账户数
    }
  ]
}
```

---

### GET /api/trade-payment/paymentApi/stats/overview

**出入金统计总览（2026-04 重构）**

返回当前周期的入金/出金 KPI 卡片数据（含与上一周期的环比对比）、时序图数据、币种分布、通道分布，以及平台实时 KPI，用于「出入金总览」统计页面。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| period | string | 快捷周期：`day`（今日，粒度按小时）/ `month`（本月，粒度按天）/ `year`（今年，粒度按月）。与 `startTime`/`endTime` 互斥，优先于自定义范围。 |
| startTime | number | 自定义起始时间（ms）。`period` 未传时有效，默认今日 00:00:00 |
| endTime | number | 自定义结束时间（ms）。默认当前时刻 |
| granularity | string | 强制指定时序粒度：`hour` / `day` / `month`。不传时自动推断（<3天→hour，<90天→day，否则→month） |

> **上一周期规则**：`period=day` → 昨日同时段；`period=month` → 上月；`period=year` → 上一年；自定义范围 → 与当前时间段等长的前一段。

**返回结构**：

**返回结构示例**：

```json
{
  "success": true,
  "data": {
    "period": {
      "startTime": 1746460800000,      // 当前周期开始时间（ms）
      "endTime": 1746547199000,        // 当前周期结束时间（ms）
      "prevStartTime": 1746374400000, // 上一周期开始时间（ms）
      "prevEndTime": 1746460800000,   // 上一周期结束时间（ms）
      "granularity": "hour"           // 时序图粒度：hour/day/month
    },
    "periodSummary": {
      "deposit": {
        "total": "450000000",                 // 入金总额（最小单位）
        "totalDisplay": "450.000000",         // 入金总额（可读 6 位小数）
        "prevTotal": "380000000",             // 上周期入金总额（最小单位）
        "prevTotalDisplay": "380.000000",     // 上周期入金总额（可读）
        "changePercent": 18.42,               // 环比涨跌百分比（正数涨，负数跌）
        "changeDirection": "up",              // up/down/unchanged
        "count": 56,                          // 当前周期入金笔数
        "prevCount": 49,                      // 上周期入金笔数
        "avgAmount": "8035714",               // 当前周期单笔均値（最小单位）
        "avgAmountDisplay": "8.035714",       // 当前周期单笔均値（可读）
        "prevAvgAmount": "7755102",           // 上周期单笔均値（最小单位）
        "prevAvgAmountDisplay": "7.755102"    // 上周期单笔均値（可读）
      },
      "withdrawal": {
        "total": "320000000",                 // 出金总额（最小单位）
        "totalDisplay": "320.000000",         // 出金总额（可读）
        "prevTotal": "410000000",             // 上周期出金总额（最小单位）
        "prevTotalDisplay": "410.000000",     // 上周期出金总额（可读）
        "changePercent": -21.95,              // 环比涨跌百分比
        "changeDirection": "down",            // 环比方向：down 表示下降
        "count": 31,                          // 当前周期出金笔数
        "prevCount": 38,                      // 上周期出金笔数
        "avgAmount": "10322580",              // 当前周期单笔均値（最小单位）
        "avgAmountDisplay": "10.322580",      // 当前周期单笔均値（可读）
        "prevAvgAmount": "10789473",          // 上周期单笔均値（最小单位）
        "prevAvgAmountDisplay": "10.789473"   // 上周期单笔均値（可读）
      },
      "netDeposit": {
        "total": "130000000",               // 净入金（入金 − 出金，最小单位）
        "totalDisplay": "130.000000",       // 净入金（可读）
        "prevTotal": "-30000000",           // 上周期净入金（最小单位）
        "prevTotalDisplay": "-30.000000",   // 上周期净入金（可读）
        "changePercent": 100,               // 环比变动百分比
        "changeDirection": "up"             // 环比方向
      },
      "subsidy": {
        "total": "5000000",                 // 补贴金额（最小单位）
        "totalDisplay": "5.000000",         // 补贴金额（可读）
        "prevTotal": "3200000",             // 上周期补贴金额（最小单位）
        "prevTotalDisplay": "3.200000",     // 上周期补贴金额（可读）
        "changePercent": 56.25,             // 环比变化百分比
        "changeDirection": "up"             // 环比方向
      },
      "gasByChain": [
        {
          "chain": "SOL",                   // 链网络
          "amount": "1200000",              // 当前周期 Gas 金额（最小单位）
          "amountDisplay": "1.200000",      // 当前周期 Gas 金额（可读）
          "prevAmount": "980000",           // 上周期 Gas 金额（最小单位）
          "prevAmountDisplay": "0.980000",  // 上周期 Gas 金额（可读）
          "changePercent": 22.45,           // 环比变动百分比
          "changeDirection": "up"           // 环比方向
        }
      ]
    },
    "platformKpi": {
      "totalUserAvailableBalance": "25000000000",             // 用户可用余额总量（最小单位）
      "totalUserAvailableBalanceDisplay": "25000.000000"     // 用户可用余额总量（可读）
    },
    "timeSeries": [
      {
        "time": "2026-04-29 00:00",               // 时间标签
        "depositAmount": "45000000",              // 入金金额（最小单位）
        "depositAmountDisplay": "45.000000",      // 入金金额（可读）
        "withdrawalAmount": "32000000",           // 出金金额（最小单位）
        "withdrawalAmountDisplay": "32.000000"    // 出金金额（可读）
      }
    ],
    "tokenBreakdown": {
      "deposit":    [{ "tokenId": "SOL_USDC", "amount": "450000000", "amountDisplay": "450.000000", "logoUrl": "https://...", "chainLogoUrl": "https://..." }],  // 入金币种分布
      "withdrawal": [{ "tokenId": "SOL_USDC", "amount": "320000000", "amountDisplay": "320.000000", "logoUrl": "https://...", "chainLogoUrl": "https://..." }]   // 出金币种分布
    },
    "channelBreakdown": {
      "deposit":    [{ "channel": "direct", "amount": "280000000", "amountDisplay": "280.000000" }],  // 入金渠道分布
      "withdrawal": [{ "channel": "direct", "amount": "320000000", "amountDisplay": "320.000000" }]   // 出金渠道分布
    }
  }
}
```

**返回字段说明**：

| 字段路径 | 类型 | 说明 |
|---------|------|------|
| `period.startTime` / `period.endTime` | number | 当前周期时间范围（ms） |
| `period.prevStartTime` / `period.prevEndTime` | number | 上一周期时间范围（ms） |
| `period.granularity` | string | 时序图粒度：`hour` / `day` / `month` |
| **periodSummary（当前周期数据，含与上一周期环比）** | | |
| `periodSummary.deposit.total` | string | 当前周期入金总额（最小单位） |
| `periodSummary.deposit.totalDisplay` | string | 入金总额可读格式（6 位小数，直接展示） |
| `periodSummary.deposit.prevTotal` | string | 上一周期入金总额（最小单位） |
| `periodSummary.deposit.prevTotalDisplay` | string | 上一周期入金总额可读格式 |
| `periodSummary.deposit.changePercent` | number | 环比涨跌百分比（正数涨，负数跌） |
| `periodSummary.deposit.changeDirection` | `"up"` \| `"down"` \| `"unchanged"` | 环比方向 |
| `periodSummary.deposit.count` / `prevCount` | number | 当前/上一周期入金笔数 |
| `periodSummary.deposit.avgAmount` / `avgAmountDisplay` | string | 当前周期单笔均值（最小单位 / 可读格式） |
| `periodSummary.deposit.prevAvgAmount` / `prevAvgAmountDisplay` | string | 上一周期单笔均值 |
| `periodSummary.withdrawal.*` | — | 同上，出金方向 |
| `periodSummary.netDeposit.total` / `.prevTotal` | string | 当前/上一周期净入金（入金 − 出金，最小单位） |
| `periodSummary.netDeposit.changePercent` / `.changeDirection` | — | 净入金环比 |
| `periodSummary.subsidy.total` / `.prevTotal` | string | 当前/上一周期已发放补贴（depositCompensations completed，最小单位） |
| `periodSummary.subsidy.changePercent` / `.changeDirection` | — | 补贴环比 |
| `periodSummary.gasByChain[]` | array | Gas 费用按链汇总，含 `chain`、`amount`/`amountDisplay`、`prevAmount`/`prevAmountDisplay`、`changePercent`/`changeDirection` |
| **platformKpi（全局快照，不受周期影响）** | | |
| `platformKpi.totalUserAvailableBalance` | string | 所有用户当前可用余额合计（最小单位，= balance − frozenBalance 求和） |
| `platformKpi.totalUserAvailableBalanceDisplay` | string | 可读格式（6 位小数） |
| **timeSeries（折线图数据，仅当前周期）** | | |
| `timeSeries[].time` | string | 时间标签（`YYYY-MM-DD HH:mm` 按小时 / `YYYY-MM-DD` 按天 / `YYYY-MM` 按月） |
| `timeSeries[].depositAmount` / `depositAmountDisplay` | string | 该粒度内入金金额（最小单位 / 可读） |
| `timeSeries[].withdrawalAmount` / `withdrawalAmountDisplay` | string | 该粒度内出金金额 |
| **tokenBreakdown / channelBreakdown** | — | 同原来结构不变，仅含当前周期数据 |

**前端 KPI 卡片取值对照**：

| 页面卡片 | 取值字段 | 涨跌方向 |
|---------|---------|---------|
| 当前周期入金 | `periodSummary.deposit.totalDisplay` | `periodSummary.deposit.changeDirection` |
| 当前周期出金 | `periodSummary.withdrawal.totalDisplay` | `periodSummary.withdrawal.changeDirection` |
| 净入金 | `periodSummary.netDeposit.totalDisplay` | `periodSummary.netDeposit.changeDirection` |
| 单笔平均入金 | `periodSummary.deposit.avgAmountDisplay` | — |
| 单笔平均出金 | `periodSummary.withdrawal.avgAmountDisplay` | — |
| 补贴金额 | `periodSummary.subsidy.totalDisplay` | `periodSummary.subsidy.changeDirection` |
| 用户可用余额（全局） | `platformKpi.totalUserAvailableBalanceDisplay` | — |

---

### GET /api/trade-payment/paymentApi/swapBridge/orderList

**演示页：跨链 + Swap 交易明细统一列表（2026-03-03 新增）**

将 `bridgeOrders` 和 `swapOrders` 统一合并后返回，用于演示标签页「跨链和Swap交易明细」页面。支持按通道(channel)、类型(orderType)、发起/接收地址、链网络、币种、txHash、时间范围过滤。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| linkedOrderId | string | 关联入金/出金订单 ID |
| orderId | string | 通道订单 ID（精确） |
| channel | string | `jupiter` / `lifi` / `raydium` / `debridge` |
| orderType | string | `deposit` / `withdrawal` |
| fromAddress | string | 发起地址 |
| toAddress | string | 接收地址 |
| txHash | string | 发起源 txHash |
| fromChain / toChain | string | 发起/接收链网络 |
| fromToken / toToken | string | 发起/接收币种（前缀模糊） |
| status | string | 原始状态值 |
| startTime / endTime | number | 毫秒时间戳 |
| current / pageSize | number | 分页（默认 1/20，最大 100） |

**返回字段**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `kind` | `swap` / `bridge` |
| `linkedOrderId` | 关联入金/出金订单 ID |
| `orderId` | 通道订单 ID |
| `channel` | 通道名（jupiter / lifi / deBridge 等） |
| `orderType` | `deposit` / `withdrawal` |
| `sourceTxHash` | 发起链 txHash |
| `txHash` | 目标链/执行 txHash |
| `fromAddress` / `fromChain` / `fromToken` / `fromAmount` | 发起信息 |
| `toAddress` / `toChain` / `toToken` / `arrivedAmount` | 接收信息 |
| `protocolFee` / `protocolFeeToken` | 协议费（Bridge 为 null） |
| `gasFee` / `gasFeeToken` | Gas 费（Bridge 为 null） |
| `slippage` | 滑点百分比字符串（Bridge 为 null） |
| `status` / `uiStatus` | 原始状态 / UI 文字状态 |
| `createdAt` / `updatedAt` / `completedAt` | 时间戳（ms） |

**uiStatus 枚举**：
- Swap：`待签名` / `签名完成待交易` / `交易成功` / `交易失败` / `取消交易`
- Bridge：`待处理` / `交易成功` / `交易失败`

**示例响应**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "kind": "swap",                     // swap（Swap 订单）/ bridge（跨链订单）
        "linkedOrderId": "DEP-1767xxx",    // 关联入金/出金订单 ID
        "orderId": "swap_abc",             // 通道订单 ID
        "channel": "jupiter",              // 通道名称
        "orderType": "deposit",            // deposit/withdrawal
        "sourceTxHash": "4fbV68hg...",     // 发起链 txHash
        "txHash": "9xKpQ2mR...",           // 执行/目标链 txHash
        "fromAddress": "BWeLyCoK...",      // 发起地址
        "fromChain": "Solana",             // 发起链
        "fromToken": "USDT",               // 发起币种
        "fromAmount": "10000000",          // 发起金额
        "toAddress": "BWeLyCoK...",        // 接收地址
        "toChain": "Solana",               // 接收链
        "toToken": "USDC",                 // 接收币种
        "arrivedAmount": "9980000",        // 实际到账金额
        "protocolFee": "5000",             // 协议费（Bridge 为 null）
        "protocolFeeToken": "USDT",        // 协议费币种
        "gasFee": "1000",                  // Gas 费（Bridge 为 null）
        "gasFeeToken": "USDT",             // Gas 费币种
        "slippage": "0.5%",               // 滑点百分比（Bridge 为 null）
        "status": "completed",             // 原始状态
        "uiStatus": "交易成功",            // UI 展示状态（中文）
        "createdAt": 1767065966000,        // 创建时间（ms）
        "updatedAt": 1767065980000,        // 最后更新时间（ms）
        "completedAt": 1767065980000       // 完成时间（ms）
      }
    ],
    "total": 41717,  // 总记录数
    "current": 1,    // 当前页
    "pageSize": 20,  // 每页条数
    "pages": 2086    // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/tokenConfig/list

**出入金币种配置—列表（2026-03-03 新增）**

按链查询出入金币种配置，用于演示标签页「出入金币种配置」页面。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| chainId | string | 链网络（`ETH` / `SOL` / `TRON` / `BSC` / `ARB` / `BASE`），不传则返回全部链 |
| keyword | string | 币种名称或合约地址模糊搜索 |

**示例响应**：
```json
{
  "success": true,
  "data": [
    {
      "id": 1,                              // 主键 ID
      "chainId": "ETH",                     // 链网络
      "tokenSymbol": "USDT",                // 币种符号
      "contractAddress": "0x5A98Fc23B...", // 合约地址
      "contractDecimals": 18,               // 合约小数位
      "displayDecimals": 4,                 // 展示小数位
      "minDepositAmount": "10",             // 入金最小金额
      "minWithdrawalAmount": "50",          // 出金最小金额
      "maxWithdrawalAmount": "100000",      // 出金最大金额
      "withdrawalFeeRate": "0.2",           // 出金手续费率
      "withdrawalEnabled": true,            // 是否开启出金
      "depositEnabled": true,               // 是否开启入金
      "createdAt": 1767065966000,           // 创建时间（ms）
      "updatedAt": 1767065966000            // 最后更新时间（ms）
    }
  ]
}
```

---

### GET /api/trade-payment/paymentApi/tokenConfig/detail

单条币种配置详情，用于编辑表单回显。

**查询参数**：`id`（必填）

**返回**：指定 id 的完整 tokenConfig 记录，字段同 `list` 列表单项。id 不存在返回 404。

---

### POST /api/trade-payment/paymentApi/tokenConfig/save

新增出入金币种配置。

**请求体**：
```json
{
  "chainId": "ETH",                                             // 链网络
  "tokenSymbol": "DAI",                                        // 币种符号
  "contractAddress": "0x6B175474E89094C44Da98b954EedeAC495271d0F", // 合约地址
  "contractDecimals": 18,                                       // 合约小数位
  "displayDecimals": 4,                                         // 展示小数位
  "minDepositAmount": "10",                                     // 入金最小金额
  "minWithdrawalAmount": "50",                                  // 出金最小金额
  "maxWithdrawalAmount": "100000",                              // 出金最大金额
  "withdrawalFeeRate": "0.2",                                   // 出金手续费率
  "withdrawalEnabled": true,                                    // 是否开启出金
  "depositEnabled": true                                        // 是否开启入金
}
```

**成功响应**：`{ "success": true, "data": { ...完整记录 } }`

---

### POST /api/trade-payment/paymentApi/tokenConfig/update

更新出入金币种配置（必须传 `id`）。

**请求体**：
```json
{
  "id": 3,                        // 记录 ID（必填）
  "minDepositAmount": "20",       // 入金最小金额
  "withdrawalFeeRate": "0.3"      // 出金手续费率
}
```

---

### POST /api/trade-payment/paymentApi/tokenConfig/updateStatus

开关入金 / 出金状态。

**请求体**：
```json
{ "id": 3, "type": "withdrawal", "enabled": false }
```
// id: 记录 ID；type: deposit（入金开关）/ withdrawal（出金开关）；enabled: true（开启）/false（关闭）

---

### GET /api/trade-payment/paymentApi/reconciliation/summary

**对账-出入金对账 — KPI 概览（2026-03 新增）**

返回对账页面顶部 5 张 KPI 卡片数据，用于「对账-出入金对账」页面的统计展示。

**无需参数**

**返回字段**：

| 字段 | 说明 |
|------|------|
| `currentDifferenceAmount` | 当前差异金额（所有未关闭批次差额之和，USDC 最小单位） |
| `pendingBatchCount` | 未关闭批次数量（status != closed 的批次） |
| `todayDepositTotal` | 今日入金总额（USDC 最小单位） |
| `todayWithdrawalTotal` | 今日出金总额（USDC 最小单位） |
| `todayAdjustmentTotal` | 今日调账总额（今日已关闭批次的差额总和，USDC 最小单位） |
| `updatedAt` | 数据更新时间（ms） |

**示例响应**：
```json
{
  "success": true,
  "data": {
    "currentDifferenceAmount": "4597153210000",  // 当前差异金额（USDC 最小单位）
    "pendingBatchCount": 12,                     // 未关闭批次数量
    "todayDepositTotal": "4597153210000",        // 今日入金总额（USDC 最小单位）
    "todayWithdrawalTotal": "4597153210000",     // 今日出金总额（USDC 最小单位）
    "todayAdjustmentTotal": "4597153210000",     // 今日调账总额
    "updatedAt": 1740697200000                   // 数据更新时间（ms）
  }
}
```

---

### GET /api/trade-payment/paymentApi/reconciliation/batchList

**对账-出入金对账 — 批次分页列表（2026-03 新增）**

返回对账批次列表，支持按用户ID/交易账户ID/钱包地址筛选，对应「对账-出入金对账」页面的表格。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| userId | string | 用户 ID（模糊） |
| tradeAccountId | string | 交易账户 ID（模糊） |
| walletAddress | string | 钱包地址（模糊） |
| type | string | 类型：`deposit`（入金）/ `withdrawal`（出金） |
| status | string | 状态：`comparing` / `difference_pending` / `auto_fixing` / `closed` |
| current | number | 当前页（默认 1） |
| pageSize | number | 每页条数（默认 20，最大 100） |

**返回字段**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `batchNo` | 对账批次号（如 20231001） |
| `type` | `deposit` / `withdrawal` |
| `uiType` | `入金` / `出金`（UI 显示用） |
| `createdAt` | 生成时间（ms） |
| `executedAt` | 对账执行时间（ms，比对中时可为 null） |
| `batchTxTotal` | 批次交易总额（USDC 最小单位字符串，未计算时为 null） |
| `onchainTxTotal` | 链上交易总额（USDC 最小单位字符串，未计算时为 null） |
| `difference` | 差额（USDC 最小单位字符串，如 "324124410000"） |
| `differenceCount` | 差额笔数 |
| `status` | `comparing` / `difference_pending` / `auto_fixing` / `closed` |
| `uiStatus` | UI 显示文本：`帐目比对中` / `存在差异，等待处理` / `自动修复中` / `已关闭` |
| `closedAt` | 关闭时间（ms，status != closed 时为 null） |

**状态说明（UI 颜色）**：
- `comparing` → 帐目比对中（灰色）
- `difference_pending` → 存在差异，等待处理（红色）
- `auto_fixing` → 自动修复中（橙色）
- `closed` → 已关闭（绿色）

**示例响应**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "id": 1,                                // 对账批次 ID
        "batchNo": "20231001",                  // 对账批次号
        "type": "withdrawal",                  // 类型：deposit/withdrawal
        "uiType": "出金",                      // UI 展示类型
        "createdAt": 1740697200000,            // 生成时间（ms）
        "executedAt": 1740697200000,           // 对账执行时间（ms）
        "batchTxTotal": "1453335000000",       // 批次交易总额（USDC 最小单位）
        "onchainTxTotal": "1777459410000",     // 链上交易总额（USDC 最小单位）
        "difference": "324124410000",          // 差额（USDC 最小单位）
        "differenceCount": 14,                 // 差异记录数
        "status": "comparing",                 // 原始状态
        "uiStatus": "帐目比对中",              // UI 展示状态
        "closedAt": null                       // 关闭时间（尚未关闭为 null）
      },
      {
        "id": 2,                                // 对账批次 ID
        "batchNo": "20231002",                  // 对账批次号
        "type": "deposit",                     // 入金类型
        "uiType": "入金",                      // UI 展示类型
        "createdAt": 1740610800000,            // 生成时间（ms）
        "executedAt": 1740610800000,           // 对账执行时间（ms）
        "batchTxTotal": "432434130000",        // 批次入金总额
        "onchainTxTotal": "473847740000",      // 链上入金总额
        "difference": "41413610000",           // 差额
        "differenceCount": 20,                 // 差异条数
        "status": "difference_pending",        // 存在差异待处理
        "uiStatus": "存在差异，等待处理",         // UI 展示状态
        "closedAt": null                       // 关闭时间（尚未关闭为 null）
      }
    ],
    "total": 12,   // 总批次数
    "current": 1,  // 当前页
    "pageSize": 20,// 每页条数
    "pages": 1     // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/user/assetSummary

**用户资产-交易明细 — 用户信息卡片（2026-03 新增）**

返回页面顶部用户信息卡片，包含用户ID、交易账户ID、链上地址、链上余额、持仓保证金、持仓PnL。

**查询参数**：`userId`（必填）

**返回字段**：

| 字段 | 说明 |
|------|------|
| `userId` | 用户 ID |
| `tradeAccountId` | 交易账户 ID |
| `walletAddress` | 账户链上地址 |
| `onchainBalance` | 链上余额（USDC，保留 4 位小数字符串） |
| `positionMargin` | 持仓保证金（USDC） |
| `positionPnl` | 持仓PnL（USDC，正数盈利，负数亏损） |

**示例响应**：
```json
{
  "success": true,
  "data": {
    "userId": "ID234",                     // 用户 ID
    "tradeAccountId": "ACC-ID234",         // 交易账户 ID
    "walletAddress": "0x12345...345678",   // 链上钱包地址
    "onchainBalance": "13431.2345",        // 链上余额（USDC，4 位小数）
    "positionMargin": "331.3413",          // 持仓保证金（USDC）
    "positionPnl": "331.3413"             // 持仓 PnL（正盈负亏）
  }
}
```

---

### GET /api/trade-payment/paymentApi/user/transactionList

**用户资产-交易明细 — 交易记录分页列表（2026-03 新增）**

返回用户的全部交易流水，支持按业务订单ID、TxHash、类型、状态过滤，用于「用户资产-交易明细」页面的表格。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| userId | string | 用户 ID（**必填**） |
| orderId | string | 内部交易订单 ID（模糊） |
| txHash | string | TxHash（模糊） |
| type | string | 类型：`deposit`（充値）/ `withdrawal`（出金）/ `open_position`（开仓）/ `close_position`（平仓）/ `transfer`（划转） |
| status | string | 状态：`pending_packing` / `packing_failed` / `packing_success` / `on_chain_confirming` / `confirmed` / `confirmation_failed` |
| current | number | 当前页（默认 1） |
| pageSize | number | 每页条数（默认 20，最大 100） |

**返回字段**（每条 `records` 项）：

| 字段 | 说明 |
|------|------|
| `orderId` | 内部交易订单 ID |
| `txHash` | 链上 TxHash |
| `type` | 类型原始值 |
| `uiType` | UI 显示：`充値` / `出金` / `开仓` / `平仓` / `划转` |
| `fromAddress` | 发起地址；`treasury_topup` 为 Treasury 真实 Solana 地址 |
| `toAddress` | 接收地址；`treasury_topup` 为目标平台钱包真实 Solana 地址，不是 Safeheron accountKey |
| `amount` | 交易数量（USDC，带符号字符串，入账 `+3000.113`，出账 `-413.2341`） |
| `status` | 状态原始值 |
| `uiStatus` | UI 显示：`待打包` / `打包失败` / `打包成功待确认` / `链上确认中` / `确认完成` / `确认失败` |
| `tradedAt` | 交易时间（ms） |
| `updatedAt` | 更新时间（ms） |

**示例响应**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "orderId": "ORDER001",              // 内部交易订单 ID
        "txHash": "TxHash1",               // 链上 TxHash
        "type": "open_position",           // 类型原始值
        "uiType": "开仓",                  // UI 展示类型
        "fromAddress": "0x12345...345678", // 发起地址
        "toAddress": "0x4f21...3dgew1",   // 接收地址
        "amount": "-413.2341",            // 交易金额（正数入账，负数出账）
        "status": "pending_packing",       // 状态原始值
        "uiStatus": "待打包",              // UI 展示状态
        "tradedAt": 1730440500000,         // 交易时间（ms）
        "updatedAt": 1730440500000         // 更新时间（ms）
      },
      {
        "orderId": "ORDER003",             // 内部交易订单 ID
        "txHash": "TxHash3",              // 链上 TxHash
        "type": "deposit",                 // 充値类型
        "uiType": "充値",                  // UI 展示类型
        "fromAddress": "0x12345...345678", // 发起地址
        "toAddress": "0x4f21...3dgew1",   // 接收地址
        "amount": "+3000.113",            // 入账金额（正数）
        "status": "on_chain_confirming",   // 链上确认中
        "uiStatus": "链上确认中",          // UI 展示状态
        "tradedAt": 1735784520000,         // 交易时间（ms）
        "updatedAt": 1735784520000         // 更新时间（ms）
      }
    ],
    "total": 12,   // 总记录数
    "current": 1,  // 当前页
    "pageSize": 20,// 每页条数
    "pages": 1     // 总页数
  }
}
```

---

## 入金补单 API（管理后台人工补录）

前缀：`/api/trade-payment/paymentApi`，**需要 API Key 认证**（`X-API-Key` header）。

> **业务说明**：管理员手动录入一笔补单（新版表单）：填写用户账户ID、交易账户地址、入金金额、TxHash、是否已归集，系统校验 TxHash 归属后保存记录。补单状态：`WAIT_CALLBACK`（待回调）→ `RECEIPT`（已到账）。

---

### GET /api/trade-payment/paymentApi/depositFillOrder/list

**功能**：入金补单分页列表

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `account` | string | 否 | 交易账户 ID（等同 tradeAccountId） |
| `fillOrderNo` | string | 否 | 补单号（精确） |
| `tradeAccountId` | string | 否 | 交易账户 ID |
| `status` | string | 否 | `WAIT_CALLBACK` \| `RECEIPT` |
| `startTime` / `endTime` | number | 否 | 毫秒时间戳范围 |
| `current` / `pageSize` | number | 否 | 分页（默认 1/20，最大 100） |

**返回字段**（每条 `records` 项）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | number | 记录 ID |
| `fillOrderNo` | string | 补单号（系统生成，格式 `DFO_时间戳_随机` ） |
| `userOrderNo` | string\|null | 关联的客户入金订单号（旧版兼容） |
| `tradeAccountId` | string\|null | 交易账户 ID |
| `tradeAccountAddress` | string\|null | 交易账户入金地址 |
| `channelOrderNo` | string\|null | 渠道订单号 |
| `channelName` | string\|null | 渠道名称 |
| `channelType` | string\|null | 渠道类型 |
| `orderAmount` | number\|null | 订单法币金额 |
| `baseOrderAmount` | number\|null | 基准货币金额（USD） |
| `actualAmount` | number\|null | 实际入金金额（USDC） |
| `receiptAmount` | number\|null | 到账金额 |
| `baseReceiptAmount` | number\|null | 到账金额（USD） |
| `exchangeRate` | number\|null | 汇率 |
| `symbol` | string\|null | 货币单位（`USDC`） |
| `baseCurrency` | string\|null | 基准货币（`USD`） |
| `txHash` | string\|null | 链上 TxHash |
| `isCollected` | boolean | 是否已归集（`true` = 已归集） |
| `remark` | string\|null | 备注 |
| `voucherPicture` | string\|null | 凭证图片 URL（多张逗号分隔） |
| `status` | string | `WAIT_CALLBACK` \| `RECEIPT` |
| `createTime` | number\|null | 创建时间戳（ms） |
| `updateTime` | number\|null | 更新时间戳（ms） |

**返回示例**：
```json
{
  "success": true,
  "data": {
    "records": [
      {
        "id": 1,                                            // 记录 ID
        "fillOrderNo": "DFO_1775193352098_094372cb",       // 补单号（系统生成）
        "userOrderNo": null,                               // 关联入金订单号（旧版兼容）
        "tradeAccountId": "178271288",                    // 交易账户 ID
        "tradeAccountAddress": "2ux2XZivbeFySjuTDx52HVukhvwsThRNkPHcWwzpz8A1", // 交易账户入金地址
        "channelOrderNo": null,                           // 渠道订单号
        "channelName": null,                              // 渠道名称
        "channelType": null,                              // 渠道类型
        "orderAmount": null,                              // 订单法币金额
        "baseOrderAmount": null,                          // 基准货币金额（USD）
        "actualAmount": 100.5,                            // 实际入金金额（USDC）
        "receiptAmount": null,                            // 到账金额
        "baseReceiptAmount": null,                        // 到账金额（USD）
        "exchangeRate": null,                             // 汇率
        "symbol": "USDC",                                // 货币单位
        "baseCurrency": "USD",                           // 基准货币
        "txHash": "6mP7BK8UozMcwQAAgHHQMcEYK22ZavvGHYbi1xqop9U81CMiAH", // 链上 TxHash
        "isCollected": true,                              // 是否已归集
        "remark": "人工补录",                          // 备注
        "voucherPicture": null,                           // 凭证图片 URL
        "status": "WAIT_CALLBACK",                       // WAIT_CALLBACK（待回调）/RECEIPT（已到账）
        "createTime": 1775193352098,                      // 创建时间（ms）
        "updateTime": 1775193352098                       // 更新时间（ms）
      }
    ],
    "total": 1,     // 总记录数
    "current": 1,   // 当前页
    "pageSize": 20, // 每页条数
    "pages": 1      // 总页数
  }
}
```

---

### GET /api/trade-payment/paymentApi/depositFillOrder/detail

**功能**：入金补单详情

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | number | 是 | 补单记录 ID |

**返回字段**：同 list 接口单条记录结构，`data` 直接为单个对象（非数组）。

**错误示例**（id 不存在）：`{"success":false,"code":404,"msg":"Fill order not found"}`

---

### GET /api/trade-payment/paymentApi/depositFillOrder/validateTxHash

**功能**：校验 TxHash 是否属于指定交易账户的入金地址（用于入金补录表单的实时校验）

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `txHash` | string | **是** | 链上交易 Hash |
| `tradeAccountId` | string | **是** | 交易账户 ID |

**返回结果**：

| 场景 | `data.valid` | `data.reason` | 说明 |
|------|-------------|--------------|------|
| TxHash 属于该账户 | `true` | — | 校验通过，同时返回入金详情 |
| TxHash 属于其他账户 | `false` | `WRONG_ACCOUNT` | 显示：该TxHash非交易账户地址所产生 |
| TxHash 不在系统中 | `false` | `NOT_IN_DB` | 系统未检测到该记录，需人工核实 |
| 账户无入金地址 | `false` | — | 404，该账户无注册入金地址 |

**校验通过示例**：
```json
{
  "success": true,
  "data": {
    "valid": true,                              // true: 校验通过
    "depositId": "dep_abc123",                 // 关联入金记录 ID
    "toAddress": "4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w", // 入金目标地址
    "amount": "100.000000",                    // 入金金额（USDC 6 位小数）
    "chainId": "SOL",                          // 链网络
    "tokenId": "SOL_USDC",                     // 币种 ID
    "status": "completed"                      // 入金状态
  }
}
```

**校验失败示例**：
```json
{
  "success": true,
  "data": { "valid": false, "reason": "WRONG_ACCOUNT", "msg": "该TxHash非交易账户地址所产生" }
  // valid: false 表示校验不通过；reason: WRONG_ACCOUNT（账户不匹配）/NOT_IN_DB（系统未检测到）
}
```

---

### POST /api/trade-payment/paymentApi/depositFillOrder/save

**功能**：新增入金补单（管理员人工补录）

**Content-Type**：`application/json`

**请求体（新版表单）**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `tradeAccountId` | string | **是** | 交易账户 ID（`userOrderNo` 和 `tradeAccountId` 至少填一个） |
| `tradeAccountAddress` | string | 否 | 交易账户入金地址 |
| `actualAmount` | number | **是** | 实际入金金额（USDC） |
| `txHash` | string | 否 | 链上交易 Hash |
| `isCollected` | boolean | 否 | 是否已归集（默认 `false`） |
| `remark` | string | 否 | 补单备注（最长 500 字符） |

**请求体（旧版兼容字段）**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `userOrderNo` | string | **是**（旧版） | 关联的客户入金订单号 |
| `voucherPicture` | string | 否 | 凭证图片文件名（多张逗号分隔） |

**返回示例**：
```json
{ "success": true, "data": { "fillOrderNo": "DFO_1743600000000_a1b2c3" } }
// fillOrderNo: 系统生成的补单号
```

**错误示例**：
- 缺少账户信息：`{"success":false,"code":400,"msg":"Missing required field: tradeAccountId or userOrderNo"}`
- 缺少 `actualAmount`：`{"success":false,"code":400,"msg":"Missing required field: actualAmount"}`

---

## 补入金明细 API（Swap/Bridge 资损补贴）

前缀：`/api/trade-payment/paymentApi`，**需要 API Key 认证**（`X-API-Key` header）。

> **业务说明**：用户通过 Bridge 或 Swap 入金时，由于滑点/手续费会产生实际到账金额小于原始入金金额的情况。系统基于**初始交易 TxHash 的原始金额**铸造 MUSD（而非实际到账量），并将补贴差额记录在 `deposit_compensations` 表中，以便管理后台查看和核对。

---

### GET /api/trade-payment/paymentApi/depositCompensation/summary

**功能**：补贴概览 KPI 统计（总笔数、已完成、待处理、失败、原始金额合计、实际到账合计、补贴金额合计等）

**认证**：`X-API-Key` header

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `userId` | string | 按用户 ID 过滤 |
| `tradeAccountId` | string | 按交易账户 ID 过滤 |
| `sourceChain` | string | 来源链（ETH / BSC / TRON / ARB / MATIC / BASE / SOL），自动转大写 |
| `startTime` | number | 开始时间戳（毫秒） |
| `endTime` | number | 结束时间戳（毫秒） |

**成功响应**：

**返回字段说明**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `totalCount` | number | 符合筛选条件的总笔数 |
| `completedCount` | number | 状态为 `completed` 的笔数 |
| `pendingCount` | number | 状态为 `pending` 的笔数 |
| `failedCount` | number | 状态为 `failed` 的笔数 |
| `totalOriginalAmount` | string | 原始入金金额合计（USDC 可读，6 位小数） |
| `totalActualReceivedAmount` | string | 实际到账金额合计（USDC 可读，6 位小数） |
| `totalCompensationAmount` | string | 总补贴差额合计（USDC 可读，6 位小数） |
| `completedCompensationAmount` | string | 已完成笔的补贴差额合计（USDC 可读，6 位小数） |

> **说明**：金额字段均为 USDC 可读格式（6 位小数），基于 6 decimal 微单位累加后转换。

**返回示例**：

```json
{
  "success": true,
  "data": {
    "totalCount": 128,                             // 总记录条数
    "completedCount": 120,                        // 已完成铸造条数
    "pendingCount": 5,                            // 待处理条数
    "failedCount": 3,                             // 失败条数
    "totalOriginalAmount": "125430.000000",       // 原始金额合计（USDC 可读）
    "totalActualReceivedAmount": "124876.123456", // 实际到账合计（USDC 可读）
    "totalCompensationAmount": "553.876544",      // 总补贴差额合计（USDC 可读）
    "completedCompensationAmount": "520.100000"   // 已完成补贴金额（USDC 可读）
  }
}
```

---

### GET /api/trade-payment/paymentApi/depositCompensation/list

**功能**：补贴明细分页列表

**认证**：`X-API-Key` header

**查询参数**：

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `userId` | string | — | 按用户 ID 过滤 |
| `tradeAccountId` | string | — | 按交易账户 ID 过滤 |
| `sourceChain` | string | — | 来源链（自动转大写） |
| `sourceToken` | string | — | 来源代币（USDT / USDC，自动转大写） |
| `bridgeOrderId` | string | — | 关联 Bridge 订单号 |
| `swapOrderId` | string | — | 关联 Swap 订单号 |
| `status` | string | — | `pending` \| `completed` \| `failed` |
| `startTime` | number | — | 开始时间戳（毫秒） |
| `endTime` | number | — | 结束时间戳（毫秒） |
| `current` | number | 1 | 当前页码 |
| `pageSize` | number | 20 | 每页条数（最大 100） |

**成功响应**：

```json
{
  "success": true,
  "data": {
    "records": [
      {
        "compensationId": "dc_bridge_ORDER123_1712345678901", // 补贴记录唯一 ID
        "userId": "123456",                                   // 用户 ID
        "depositId": "DEP-1712345678-abcd1234",              // 关联入金记录 ID
        "bridgeOrderId": "ORDER123",                         // 关联 Bridge 订单号
        "swapOrderId": null,                                  // 关联 Swap 订单号
        "sourceChain": "ETH",                               // 原始来源链
        "sourceToken": "USDT",                              // 原始代币
        "originalTxHash": "0xabc123...",                    // 初始交易链上 TxHash
        "originalAmount": "1000.000000",                    // 原始金额（USDC）
        "actualReceivedAmount": "998.712345",               // 实际到账金额（USDC）
        "compensationAmount": "1.287655",                   // 补贴差额 = 原始 - 到账
        "originalAmountRaw": "1000000000",                  // 原始金额微单位原始值
        "actualReceivedAmountRaw": "998712345",             // 到账金额微单位原始值
        "compensationAmountRaw": "1287655",                 // 补贴差额微单位原始值
        "mintTxSignature": "5Kj7f...",                      // MUSD 铸造交易签名（Solana）
        "status": "completed",                              // 状态：pending/completed/failed
        "errorMessage": null,                               // 失败时的错误信息
        "createdAt": 1712345678000,                         // 创建时间戳（ms）
        "updatedAt": 1712345679000                          // 更新时间戳（ms）
      }
    ],
    "total": 128,       // 总条数
    "current": 1,       // 当前页码
    "pageSize": 20,     // 每页条数
    "pages": 7          // 总页数
  }
}
```

**返回字段说明**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `compensationId` | string | 补贴记录唯一 ID，格式：`dc_bridge_{orderId}_{ts}` 或 `dc_swap_{orderId}_{ts}` |
| `userId` | string \| null | 用户 ID |
| `depositId` | string \| null | 关联入金记录 ID |
| `bridgeOrderId` | string \| null | 关联 Bridge 订单号 |
| `swapOrderId` | string \| null | 关联 Swap 订单号 |
| `sourceChain` | string \| null | 原始来源链（ETH / BSC / TRON / ARB / MATIC / BASE / SOL） |
| `sourceToken` | string \| null | 原始代币（USDT / USDC） |
| `originalTxHash` | string \| null | 初始交易的链上 TxHash |
| `originalAmount` | string \| null | 初始交易原始金额（USDC 可读，6 位小数） |
| `actualReceivedAmount` | string \| null | Bridge/Swap 后实际到账金额（USDC 可读，6 位小数） |
| `compensationAmount` | string \| null | 补贴差额 = originalAmount − actualReceivedAmount（USDC 可读，6 位小数） |
| `originalAmountRaw` | string \| null | `originalAmount` 的 6 decimal 微单位原始值（供精确计算） |
| `actualReceivedAmountRaw` | string \| null | `actualReceivedAmount` 的微单位原始值 |
| `compensationAmountRaw` | string \| null | `compensationAmount` 的微单位原始值 |
| `mintTxSignature` | string \| null | MUSD 铸造交易签名（Solana） |
| `status` | string | `pending`（铸造中）\| `completed`（铸造成功）\| `failed`（铸造失败） |
| `errorMessage` | string \| null | 铸造失败时的错误信息 |
| `createdAt` | number \| null | 创建时间戳（ms） |
| `updatedAt` | number \| null | 更新时间戳（ms） |

---

## 五、资产管理 API

前缀：`/api/trade-payment/paymentApi`，**无需认证**（内部服务，管理后台调用）。

---

### GET /api/trade-payment/paymentApi/assets/healthMonitor

**资产健康监控（2026-03 新增）**

返回平台资产健康状况的全景仪表盘数据，用于「资产健康监控」页面。

**无需参数**

**返回字段**：

| 字段 | 说明 |
|------|------|
| `lpNetAssets` | LP 池净资产 |
| `lpNetAssetsChange24h` | LP 净资产 24h 变动量 |
| `riskExposure` | 当前风险敞口 |
| `riskCoverageRate` | 风险覆盖率（如 `"250.4%"`） |
| `riskStatus` | `safe` / `warning` / `danger` |
| `onchainAssetTotal` | 链上资产总额（USDC） |
| `collectedUsdc` | 已归集 USDC |
| `collectedUsdcChange24h` | 已归集 24h 变动量 |
| `pendingCollectionUsdc` | 待归集 USDC（待跨链 + 待Swap） |
| `pendingCollectionUsdcChange24h` | 待归集 24h 变动量 |
| `hotWalletAssets` | 热钱包资产 |
| `coldWalletAssets` | 冷钱包资产 |
| `hotWalletSafetyRate` | 热钱包安全率（如 `"185.3%"` 或 `"N/A"`） |
| `hotWalletSafetyStatus` | `safe` / `warning` / `danger` |
| `musdCirculation` | MUSD 流通量 |
| `musdTotalMinted` | 累计发放（MUSD） |
| `musdTotalBurned` | 累计回收（MUSD） |
| `musdPendingMint` | 待发放（MUSD） |
| `musdPendingMintUpdatedAt` | 待发放最后更新时间（ms） |
| `musdPendingBurn` | 待回收（MUSD） |
| `musdPendingBurnUpdatedAt` | 待回收最后更新时间（ms） |
| `musdHolderCount` | MUSD 持有用户数 |
| `withdrawal24h` | 24h 已提现金额 |
| `pendingWithdrawalAmount` | 待处理提现数额 |
| `pendingWithdrawalCount` | 待处理提现笔数 |
| `pendingWithdrawalUpdatedAt` | 待处理提现最后更新时间 |
| `deposit24h` | 24h 入金金额 |
| `pendingBridgeAmount` | 待跨链金额 |
| `pendingSwapAmount` | 待 Swap 金额 |
| `updatedAt` | 数据更新时间（ISO 字符串） |

---

### GET /api/trade-payment/paymentApi/assets/lpMonitor

**LP 池监控**

返回 LP 池实时状态数据，用于「LP 池监控」页面卡片区。

**无需参数**

**返回字段**：

| 字段 | 说明 |
|------|------|
| `lpTotalAssets` | LP 池总资产 |
| `lpTotalAssetsChange24h` | LP 总资产 24h 变化量 |
| `lpOnchainBalance` | LP 池链上地址余额 |
| `lpOnchainBalanceChange24h` | 链上余额 24h 变化量 |
| `userMargin` | 当前用户持仓保证金 |
| `userUnrealizedPnl` | 用户未平仓 PnL |
| `marginCoverageRate` | 保证金覆盖率（如 `"250.4%"`） |
| `marginCoverageStatus` | `safe` / `warning` / `danger` |
| `riskRate` | 风险率（如 `"12.5%"`） |
| `riskStatus` | `safe` / `warning` / `danger` |
| `updatedAt` | 数据更新时间（ms） |

---

### GET /api/trade-payment/paymentApi/assets/lpMonitor/timeSeries

**LP 池监控折线图时序数据**

用于「LP 池监控」页面折线图（锁定保证金 + 实现PnL），支持日/月/年粒度。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `period` | string | `day`（按天）/ `month`（按月）/ `year`（按年），默认 `month` |
| `year` | number | 目标年份，默认当前年（`period=day` 时选月内天数，`period=month` 时选年内月份） |
| `month` | number | 目标月份（仅 `period=day` 时有效），默认当前月 |

**返回字段**：

| 字段 | 说明 |
|------|------|
| `period` | 查询的粒度 |
| `year` | 查询的年份 |
| `month` | 查询的月份（仅 day 粒度） |
| `series` | 数组，每项为 `{time, lockedMargin, realizedPnl}` |
| `series[].time` | 时间标签，格式为 `YYYY-MM-DD` / `YYYY-MM` / `YYYY` |
| `series[].lockedMargin` | 该时间桶内锁定保证金总量 |
| `series[].realizedPnl` | 该时间桶内实现PnL总量 |

---

### GET /api/trade-payment/paymentApi/user/assetList

**用户资产明细分页列表（界面3）**

返回全局 KPI 汇总 + 用户资产分页列表，用于「用户资产明细」页面。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `userId` | string | 按用户ID模糊搜索 |
| `tradeAccountId` | string | 按交易账户ID模糊搜索 |
| `walletAddress` | string | 按钱包地址模糊搜索 |
| `current` | number | 页码，默认 1 |
| `pageSize` | number | 每页条数，默认 20，最大 100 |

**返回字段**：

| 字段 | 说明 |
|------|------|
| `summary.totalOnchainBalance` | 链上用户总余额 |
| `summary.totalPositionMargin` | 用户占用保证金 |
| `summary.totalUnrealizedPnl` | 未平仓PnL |
| `summary.totalUserCount` | 用户总数 |
| `records[].userId` | 用户ID |
| `records[].tradeAccountId` | 交易账户ID |
| `records[].walletAddress` | 钱包地址 |
| `records[].availableBalance` | 可用余额 |
| `records[].positionMargin` | 占用保证金 |
| `records[].unrealizedPnl` | 未平仓PnL |
| `records[].status` | 账户状态 |
| `total` | 总记录数 |
| `current` | 当前页 |
| `pageSize` | 每页大小 |
| `pages` | 总页数 |

---

### GET /api/trade-payment/paymentApi/user/assetSummary

**用户资产信息卡（界面4 顶部）**

**查询参数**：`userId`（必填）

**返回字段**：

| 字段 | 说明 |
|------|------|
| `userId` | 用户ID |
| `tradeAccountId` | 交易账户ID |
| `walletAddress` | 钱包地址 |
| `totalDepositAmount` | 累计入金（USDC） |
| `onchainBalance` | 可用余额 |
| `positionMargin` | 持仓保证金 |
| `positionPnl` | 持仓PnL |

---

### GET /api/trade-payment/paymentApi/user/transactionList

**用户链上交易明细分页列表（界面4 列表）**

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `userId` | string | 必填 |
| `orderId` | string | 按内部订单ID模糊搜索 |
| `txHash` | string | 按TxHash模糊搜索 |
| `type` | string | `deposit`（充值）/`withdrawal`（出金）/`open_position`（开仓）/`close_position`（平仓）/`transfer`（划转） |
| `status` | string | `pending_packing`/`packing_failed`/`packing_success`/`on_chain_confirming`/`confirmed`/`confirmation_failed` |
| `current` | number | 页码，默认 1 |
| `pageSize` | number | 每页条数，默认 20 |

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `orderId` | 内部订单ID |
| `txHash` | 链上TxHash |
| `type` | 交易类型（英文） |
| `uiType` | 交易类型（中文展示） |
| `fromAddress` | 发起地址 |
| `toAddress` | 接收地址 |
| `amount` | 交易数量（带符号字符串） |
| `status` | 状态（英文） |
| `uiStatus` | 状态（中文展示） |
| `tradedAt` | 交易时间（ms） |

---

### GET /api/trade-payment/paymentApi/assets/musd

**MUSD 监控概览**

返回 MUSD 合约地址、流通量、累计发放/回收量、待回收量、持有用户数，用于「MUSD监控」页面顶部 KPI。

**无需参数**

**返回字段**：

| 字段 | 说明 |
|------|------|
| `walletAddress` | MUSD 合约/钱包地址 |
| `circulation` | 流通量（MUSD） |
| `totalMinted` | 累计发放量（MUSD） |
| `totalBurned` | 累计回收量（MUSD） |
| `pendingBurn` | 待回收量（MUSD） |
| `holderCount` | 持有用户数 |
| `updatedAt` | 更新时间（ms） |

---

### GET /api/trade-payment/paymentApi/assets/musd/transactions

**MUSD 交易记录分页列表（Tab1: 交易记录）**

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `signature` | string | 按签名模糊搜索 |
| `txHash` | string | 按TxHash模糊搜索 |
| `fromAddress` | string | 按发起地址模糊搜索 |
| `toAddress` | string | 按接收地址模糊搜索 |
| `type` | string | `issue`(发放)/`recycle`(回收)/`treasury_topup`(Treasury 自动补水)/`trade_settlement`(交易结算)/`agent_rebate`(代理商返佣提现)/`activity`(活动支出)/`adjustment`(调账)/`other`(其他) |
| `status` | string | `pending_packing`/`packing_failed`/`packing_success`/`on_chain_confirming`/`confirmed`/`confirmation_failed` |
| `current` | number | 页码，默认 1 |
| `pageSize` | number | 每页条数，默认 20 |

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `signature` | Solana 交易签名（签名列） |
| `txHash` | TxHash |
| `fromAddress` | 发起地址 |
| `toAddress` | 接收地址 |
| `amount` | 交易数量（MUSD） |
| `gasFee` | Gas费（SOL） |
| `type` | 类型（英文）：`issue`/`recycle`/`treasury_topup`/`trade_settlement`/`agent_rebate`/`activity`/`adjustment`/`other` |
| `uiType` | 类型（中文）：发放/回收/Treasury 自动补水/交易结算/代理商返佣提现/活动支出/调账/其他 |
| `status` | 状态（英文） |
| `uiStatus` | 状态（中文）：待打包/打包失败/打包成功待确认/链上确认中/确认完成/确认失败 |
| `tradedAt` | 交易时间（ms） |

---

### GET /api/trade-payment/paymentApi/assets/musd/holders

**MUSD 持有列表（Tab2: 持有列表）**

**查询参数**：`userId`、`walletAddress`、`current`、`pageSize`

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `userId` | 用户ID |
| `walletAddress` | 钱包地址 |
| `holdingAmount` | 当前持有量（MUSD） |
| `totalMinted` | 累计发放（MUSD） |
| `totalBurned` | 累计回收（MUSD） |

---

### GET /api/trade-payment/paymentApi/musd/taskList

**MUSD 发放/回收任务明细分页列表**

用于「发放/回收任务明细」页面。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `userId` | string | 按交易账户 ID 精确搜索，如 `188260501` |
| `relatedOrderId` | string | 按关联出/入金单号模糊搜索 |
| `userAddress` | string | 按用户地址模糊搜索 |
| `type` | string | `mint`（发放）/ `burn`（回收） |
| `status` | string | `pending_packing`/`packing_failed`/`packing_success`/`on_chain_confirming`/`confirmed`/`confirmation_failed` |
| `current` | number | 页码，默认 1 |
| `pageSize` | number | 每页条数，默认 20 |

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `taskId` | 任务ID |
| `ledgerFlowId` | 关联流水单ID |
| `relatedOrderId` | 关联出/入金单 |
| `userId` | 用户ID |
| `userAddress` | 用户地址 |
| `type` | 类型（`mint` / `burn`） |
| `uiType` | 类型中文（发放 / 回收） |
| `txHash` | TxHash |
| `executedAt` | 执行时间（ms） |
| `amount` | 执行数量（MUSD） |
| `status` | 状态（英文） |
| `uiStatus` | 状态中文：待打包/打包失败/打包成功待确认/链上确认中/确认成功/确认失败 |
| `createdAt` | 创建时间（ms） |



前缀：`/api/deposit-monitor`，**无需认证**。

### GET /api/deposit-monitor/history/:address

查询指定收款地址的历史入金记录。

**测试结果** ✅ HTTP 200：
```json
{ "success": true, "address": "BWeLyCoK...", "deposits": [], "count": 0 }
```

---

### GET /api/deposit-monitor/check/:chain/:address

检查某地址链上是否有未归集入金。

路径参数：`chain`（`SOL` / `ETH` / `TRON` / `BSC`）、`address`。

---

### GET /api/deposit-monitor/pending-bridges

获取所有待处理的跨链桥接任务。

**测试结果** ✅ HTTP 200：
```json
{ "success": true, "pending": [], "count": 0 }
```

---

### POST /api/deposit-monitor/scan

手动触发扫链，检测新入金。

**请求体**：`{ "chain": "SOL", "address": "BWeLyCoK..." }`

---

## 五.五、USDC资产 / 冷热钱包 / Gas费钱包 / 资产归集管理 API

前缀：`/api/trade-payment/paymentApi`，需要 `X-API-Key` 认证。

---

### GET /api/trade-payment/paymentApi/assets/usdc

**USDC 资产概览 KPI**

返回链上资产余额（冷/热钱包分项）、累计归集（今日/待归集）、累计出金（待出金），用于「USDC资产」页面顶部 KPI 卡片。

**无需参数**

**返回字段**：

| 字段 | 说明 |
|------|------|
| `onchainBalance` | 链上资产余额（USDC，冷+热） |
| `coldWalletBalance` | 冷钱包存储（USDC） |
| `hotWalletBalance` | 热钱包存储（USDC） |
| `totalCollected` | 累计归集（USDC） |
| `todayCollected` | 今日归集（USDC） |
| `pendingCollection` | 待归集（USDC） |
| `totalWithdrawal` | 累计出金（USDC） |
| `pendingWithdrawal` | 待出金（USDC） |
| `updatedAt` | 更新时间（ms） |

---

### GET /api/trade-payment/paymentApi/assets/usdc/collectionList

**USDC 归集明细分页列表（Tab: 归集明细）**

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `signature` | string | 按签名模糊搜索 |
| `txHash` | string | 按TxHash模糊搜索 |
| `walletAddress` | string | 按钱包地址模糊搜索（发起/到账） |
| `status` | string | `pending_packing`/`packing_failed`/`packing_success`/`on_chain_confirming`/`confirmed`/`confirmation_failed` |
| `current` | number | 页码，默认 1 |
| `pageSize` | number | 每页条数，默认 20 |

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `txId` | 内部交易ID |
| `tradeAccountId` | 交易账户ID |
| `signature` | Solana 签名 |
| `txHash` | TxHash |
| `fromAddress` | 发起地址 |
| `toWallet` | 归集到账钱包 |
| `amount` | 归集数量（USDC） |
| `gasFee` | Gas费（SOL） |
| `status` | 状态（英文） |
| `uiStatus` | 状态中文：待打包/打包失败/打包成功待确认/链上确认中/确认完成/确认失败 |
| `collectedAt` | 归集时间（ms） |

---

### GET /api/trade-payment/paymentApi/assets/usdc/withdrawalList

**USDC 出账明细分页列表（Tab: 出账明细）**

**查询参数**：`txHash`、`walletAddress`、`status`、`current`、`pageSize`

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `withdrawalId` | 出金订单ID |
| `txHash` | TxHash |
| `fromAddress` | 发起地址 |
| `toAddress` | 接收地址 |
| `amount` | 出金金额 |
| `status` | 状态 |
| `createdAt` | 创建时间 |
| `completedAt` | 完成时间 |

---

### GET /api/trade-payment/paymentApi/wallet/list

**冷/热钱包列表**

返回所有已配置的冷钱包和热钱包，用于「冷/热钱包管理」页面。

**无需参数**

**返回结构**：

```json
{
  "success": true,
  "data": {
    "coldWallets": [
      {
        "walletId": "pw_xxx",                   // 钱包 ID
        "walletName": null,                      // 钱包名称
        "avatarUrl": null,                       // 头像图片 URL
        "type": "cold",                          // cold（冷钱包）/ hot（热钱包）
        "chainId": "SOL",                        // 链网络
        "address": "3A4ACtFD...5ZvFvm7r",        // 钱包地址
        "balance": "145414.3445",                // 当前余额（USDC）
        "maxCapacity": "1000000.00",             // 最大存储量（USDC）
        "healthCapacity": null,                  // 健康存储量（USDC，冷钱包无此字段）
        "weightOrder": 1,                        // 权重排序
        "status": "active",                      // active（活跃）/ frozen（冻结）
        "lastSyncAt": 1767065966000              // 余额最后同步时间（ms）
      }
    ],
    "hotWallets": [
      {
        "walletId": "pw_yyy",                   // 钱包 ID
        "walletName": "热钱包1",                 // 钱包名称
        "avatarUrl": "https://...",              // 头像图片 URL
        "type": "hot",                           // 热钱包
        "chainId": "SOL",                        // 链网络
        "address": "3A4ACtFD...5ZvFvm7r",        // 钱包地址
        "balance": "145414.3445",                // 当前余额（USDC）
        "maxCapacity": "1000000.00",             // 最大存储量（USDC）
        "healthCapacity": "500000.00",           // 健康存储量（USDC）
        "weightOrder": 1,                        // 权重排序
        "status": "active",                      // active（活跃）/ frozen（冻结）
        "lastSyncAt": 1767065966000              // 余额最后同步时间（ms）
      }
    ]
  }
}
```

---

### POST /api/trade-payment/paymentApi/wallet/save

**新增热钱包**

**请求体**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `walletName` | string | 否 | 钱包名称 |
| `avatarUrl` | string | 否 | 头像图片URL |
| `chainId` | string | **是** | 链网络：`SOL`/`ETH`/`TRON`/`BNB` |
| `address` | string | **是** | 钱包地址 |
| `maxCapacity` | number | 否 | 最大存储量（USDC，如 `1000000`） |
| `healthCapacity` | number | 否 | 健康存储量（USDC） |
| `weightOrder` | number | 否 | 权重排序，默认 1 |

**返回**：`{ "success": true, "data": { "walletId": "pw_xxx" } }`

---

### POST /api/trade-payment/paymentApi/wallet/update

**更新钱包**

**请求体**：`walletId`（必填）+ 任意可更新字段（`walletName`/`avatarUrl`/`maxCapacity`/`healthCapacity`/`weightOrder`）

---

### POST /api/trade-payment/paymentApi/wallet/freeze

**冻结/解冻钱包**

**请求体**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `walletId` | string | 钱包ID |
| `action` | string | `freeze`（冻结）/ `unfreeze`（解冻） |

---

### GET /api/trade-payment/paymentApi/gas/overview

**Gas费钱包管理概览**

返回各链累计 Gas 支出 + 各链 Gas 钱包地址和余额，用于「Gas费钱包管理」页面顶部区域。

**无需参数**

**返回结构**：

```json
{
  "success": true,
  "data": {
    "gasSpending": [
      { "chainId": "SOL",  "chainName": "Solna链",      "gasCurrency": "SOL", "totalSpent": "71.5321" },   // SOL 链累计 Gas 支出
      { "chainId": "ETH",  "chainName": "Ethereum链",    "gasCurrency": "ETH", "totalSpent": "1.5321" },    // ETH 链累计 Gas 支出
      { "chainId": "TRON", "chainName": "Tron链",        "gasCurrency": "TRX", "totalSpent": "4171.5321" }, // TRON 链累计 Gas 支出
      { "chainId": "BNB",  "chainName": "BNB Chain链",   "gasCurrency": "BNB", "totalSpent": "6232.5321" }  // BNB 链累计 Gas 支出
    ],
    "walletList": [
      { "chainId": "SOL",  "chainName": "Solna链",    "address": "0x4f21...3dgew1", "balance": "31.34521", "currency": "SOL" },   // SOL 链 Gas 钱包
      { "chainId": "ETH",  "chainName": "Ethereum链", "address": "0x4f21...3dgew1", "balance": "31.34521", "currency": "ETH" },   // ETH 链 Gas 钱包
      { "chainId": "TRON", "chainName": "Tron链",     "address": "0x4f21...3dgew1", "balance": "31.34521", "currency": "TRX" },   // TRON 链 Gas 钱包
      { "chainId": "BNB",  "chainName": "BNB Chain链","address": "0x4f21...3dgew1", "balance": "1234.12341","currency": "BNB" }   // BNB 链 Gas 钱包
    ]
  }
}
```

---

### GET /api/trade-payment/paymentApi/gas/transactionList

**Gas费交易明细分页列表**

用于「Gas费钱包管理」页面交易列表。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `txHash` | string | 按TxHash模糊搜索 |
| `walletAddress` | string | 按发起/到账钱包地址模糊搜索 |
| `chainId` | string | 按链筛选：`SOL`/`ETH`/`TRON`/`BNB` |
| `txType` | string | 交易类型：`open_position`/`close_position`/`transfer`/`deposit`/`withdrawal`/`collection` |
| `status` | string | `pending_packing`/`packing_failed`/`packing_success`/`on_chain_confirming`/`confirmed`/`confirmation_failed` |
| `current` | number | 页码，默认 1 |
| `pageSize` | number | 每页条数，默认 20 |

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `txId` | 内部交易ID |
| `chainId` | 链ID |
| `uiChain` | 链名称（Solana/Ethereum/Tron/BNB Chain） |
| `txHash` | TxHash |
| `txType` | 交易类型（英文） |
| `uiTxType` | 交易类型中文：开仓/平仓/划转/入金/出金/归集 |
| `token` | 交易币种（MUSD/USDC/USDT） |
| `gasCurrency` | Gas费币种（SOL/ETH/TRX/BNB） |
| `gasAmount` | Gas费数量 |
| `fromAddress` | 发起地址 |
| `toWallet` | 到账钱包 |
| `status` | 状态（英文） |
| `uiStatus` | 状态中文 |
| `tradedAt` | 交易时间（ms） |

---

## 五.六、资产归集管理 API

前缀：`/api/trade-payment/paymentApi`，需要 `X-API-Key` 认证。

---

### GET /api/trade-payment/paymentApi/collection/pendingList

**待归集列表（Tab: 待归集）**

查询当前账户余额 > 0 的用户钱包，即待归集队列。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `userId` | string | 按用户ID模糊搜索 |
| `tradeAccountId` | string | 按交易账户ID模糊搜索 |
| `address` | string | 按钱包地址模糊搜索 |
| `current` | number | 页码，默认 1 |
| `pageSize` | number | 每页条数，默认 20 |

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `userId` | 用户ID |
| `tradeAccountId` | 交易账户ID |
| `address` | 用户钱包地址 |
| `chainId` | 链网络（SOL/ETH/TRON/BNB） |
| `token` | 币种（USDC/USDT） |
| `pendingAmount` | 待归集数量（USDC） |

---

### POST /api/trade-payment/paymentApi/collection/manualCollect

**手动触发单个用户归集**

**请求体**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `userId` | string | **是** | 用户ID |
| `chainId` | string | **是** | 链网络 |
| `token` | string | 否 | 币种，默认 `USDC` |

**返回**：`{ "success": true, "data": { "taskId": "DCRJ_xxx", "message": "归集任务已创建，等待执行" } }`

---

### GET /api/trade-payment/paymentApi/collection/taskList

**归集任务列表（Tab: 归集任务）**

**查询参数**：`taskId`（模糊）、`current`、`pageSize`

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `taskId` | 归集任务ID（如 `DCRJ2026...`） |
| `totalWallets` | 归集账户数 |
| `chainId` | 链网络 |
| `token` | 币种 |
| `totalAmount` | 归集数量（USDC） |
| `successCount` | 归集成功笔数 |
| `failCount` | 失败笔数 |
| `status` | 任务状态：`pending`/`running`/`completed`/`failed` |
| `createdAt` | 任务生成时间（ms） |
| `updatedAt` | 最后更新时间（ms） |

---

### GET /api/trade-payment/paymentApi/collection/taskDetail

**归集任务明细**（点击「查看明细」进入的详情页）

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `taskId` | string | **是** | 归集任务ID |
| `txHash` | string | 否 | 按TxHash搜索 |
| `walletAddress` | string | 否 | 按用户钱包地址搜索 |
| `status` | string | 否 | 按状态筛选 |
| `current` | number | 否 | 页码 |
| `pageSize` | number | 否 | 每页条数 |

**返回结构**：

```json
{
  "success": true,
  "data": {
    "task": {
      "taskId": "DCRJ202602280001345",    // 归集任务 ID
      "createdAt": 1767065966000,         // 任务创建时间（ms）
      "updatedAt": 1767065966000,         // 最后更新时间（ms）
      "status": "completed"               // 任务状态：pending/running/completed/failed
    },
    "kpi": {
      "totalWallets":   971,              // 归集账户总数
      "successWallets": 970,              // 归集成功账户数
      "failWallets":    1,               // 归集失败账户数
      "totalAmount":    "971.5321",      // 归集总金额（USDC）
      "successAmount":  "971.5321",      // 归集成功金额（USDC）
      "failAmount":     "0.0000"         // 归集失败金额（USDC）
    },
    "transactions": {
      "records": [
        {
          "txId": "ct_xxx",                       // 内部交易 ID
          "txHash": "3DFGSA33...4142SFG",         // 链上 TxHash
          "fromAddress": "0x12345...345678",      // 发起地址（用户钱包）
          "toWallet": "0x12345...345678",         // 归集到账热钱包地址
          "amount": "41.0000",                   // 归集金额（USDC）
          "gasFee": "0.00041",                   // Gas 费
          "status": "confirmed",                 // 状态原始值
          "uiStatus": "确认完成",              // UI 展示状态
          "collectedAt": 1767065966000           // 归集时间（ms）
        }
      ],
      "total": 971,   // 总记录数
      "current": 1,   // 当前页
      "pageSize": 20, // 每页条数
      "pages": 49     // 总页数
    }
  }
}
```

---

### GET /api/trade-payment/paymentApi/collection/strategy/list

**归集策略列表**

**无需参数**

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `strategyId` | 策略ID |
| `name` | 策略名称 |
| `chainId` | 链网络 |
| `chainName` | 链网络中文名（Solana/Ethereum/Tron/BNB Chain） |
| `token` | 币种 |
| `triggerAmount` | 触发归集余额（USDC） |
| `collectionMode` | 归集方式：`single`（单笔）/`multi`（多笔） |
| `maxWalletsPerTask` | 单次归集最大钱包数 |
| `intervalMinutes` | 归集任务间隔（分钟） |
| `strategy` | 策略显示（如 `每3min`） |
| `maxGasFee` | Gas费最大可接受值 |
| `status` | 状态：`active`/`disabled` |
| `uiStatus` | 状态中文：启用/禁用 |
| `createdAt` | 创建时间（ms） |
| `updatedAt` | 最后更新时间（ms） |

---

### POST /api/trade-payment/paymentApi/collection/strategy/save

**新增归集策略**

**请求体**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | string | **是** | 策略名称 |
| `chainId` | string | **是** | 链网络：`SOL`/`ETH`/`TRON`/`BNB` |
| `token` | string | **是** | 币种：`USDC`/`USDT`/`ETH`... |
| `triggerAmount` | number | 否 | 余额触发归集阈值（USDC，如 `5`） |
| `collectionMode` | string | 否 | `single`（单笔）/ `multi`（多笔），默认 `single` |
| `maxWalletsPerTask` | number | 否 | 单次最大钱包数，默认 20 |
| `intervalMinutes` | number | 否 | 归集间隔（分钟），默认 3 |
| `maxGasFee` | number | 否 | Gas费最大可接受值 |
| `enabled` | boolean | 否 | 是否启用，默认 `true` |

**返回**：`{ "success": true, "data": { "strategyId": "CS_xxx" } }`

---

### POST /api/trade-payment/paymentApi/collection/strategy/update

**编辑归集策略**

**请求体**：`strategyId`（必填）+ 任意可更新字段（同 save 接口字段，均为可选）

---

### POST /api/trade-payment/paymentApi/collection/strategy/toggle

**启用/禁用归集策略**

**请求体**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `strategyId` | string | 策略ID |
| `action` | string | `enable`（启用）/ `disable`（禁用） |

---

## 六.五、存款地址 & 支持链/币种配置 API（扫码转入）

前缀：`/api/deposit`，**无需认证（`/address` 接口需要 Privy Bearer token）**。

> 为前端「扫码转入」页面提供链列表、币种列表、用户存款地址三个接口。  
> 当前支持的链：**Solana · Ethereum · TRON**  
> 当前支持的币种：**USDC · USDT**

---

### GET /api/deposit/supportedChains

返回所有启用的充值链配置，用于「选择网络」下拉列表。**无需认证。**

**查询参数（可选）**：

| 参数 | 类型 | 说明 |
|------|------|------|
| token | string | 按币种过滤（`USDC` / `USDT`），不传则返回全部链 |

**响应字段说明**：

| 字段 | 说明 |
|------|------|
| `chainId` | 链 ID（`solana` / `ethereum` / `tron`） |
| `icon` | 图标 slug |
| `iconUrl` | 链图标 URL（CoinGecko CDN） |
| `minDeposit` | 该链最低充值（USD） |
| `supportedTokens[].iconUrl` | 代币图标 URL |
| `supportedTokens[].displayDecimals` | 前端展示保留小数位（如 `2` 表示 $125.50） |
| `supportedTokens[].minDeposit` | 该代币在该链的最低充值 |

**响应示例**：
```json
{
  "success": true,
  "data": [
    {
      "chainId": "solana",               // 链 ID：solana / ethereum / tron
      "displayName": "Solana",           // 链展示名称
      "shortName": "Solana",             // 链简称
      "icon": "solana",                  // 图标 slug
      "iconUrl": "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png", // 链图标 URL
      "nativeToken": "SOL",              // 原生代币
      "minDeposit": "10",                // 该链最小充値（USD）
      "estimatedTime": "< 10s",          // 预计到账时间
      "requiresBridge": false,           // 是否需要跨链桥
      "supportedTokens": [
        {
          "symbol": "USDC",              // 币种符号
          "contractAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // 币种合约地址
          "decimals": 6,                 // 合约小数位
          "displayDecimals": 2,          // 前端展示小数位
          "displayName": "USD Coin",     // 币种展示名称
          "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", // 币种图标 URL
          "minDeposit": "10"             // 该币种在该链最小充値
        },
        {
          "symbol": "USDT",                  // 币种符号
          "contractAddress": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // 币种合约地址
          "decimals": 6,                     // 合约小数位
          "displayDecimals": 2,              // 前端展示小数位
          "displayName": "Tether USD",       // 币种展示名称
          "iconUrl": "https://assets.coingecko.com/coins/images/325/standard/Tether.png", // 币种图标 URL
          "minDeposit": "10"                 // 该币种在该链最小充値
        }
      ]
    },
    {
      "chainId": "ethereum",               // 链 ID
      "displayName": "Ethereum",           // 链展示名称
      "shortName": "ETH",                  // 链简称
      "icon": "ethereum",                  // 图标 slug
      "iconUrl": "https://assets.coingecko.com/coins/images/279/standard/ethereum.png", // 链图标 URL
      "nativeToken": "ETH",                // 原生代币
      "minDeposit": "10",                  // 该链最小充値（USD）
      "estimatedTime": "3-10 分钟",        // 预计到账时间
      "requiresBridge": true,              // ETH 链需要跨链桥
      "supportedTokens": [
        { "symbol": "USDT", "iconUrl": "https://assets.coingecko.com/coins/images/325/standard/Tether.png", "decimals": 6, "displayDecimals": 2, "minDeposit": "10", "contractAddress": "0xdAC17F958D2ee523a2206206994597C13D831ec7", "displayName": "Tether USD" },
        { "symbol": "USDC", "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", "decimals": 6, "displayDecimals": 2, "minDeposit": "10", "contractAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "displayName": "USD Coin" }
      ]
    },
    {
      "chainId": "tron",                   // 链 ID
      "displayName": "TRON",               // 链展示名称
      "shortName": "TRON",                 // 链简称
      "icon": "tron",                      // 图标 slug
      "iconUrl": "https://assets.coingecko.com/coins/images/1094/standard/tron-logo.png", // 链图标 URL
      "nativeToken": "TRX",                // 原生代币
      "minDeposit": "20",                  // TRON 链最小充値 20 USD
      "estimatedTime": "3-5 分钟",         // 预计到账时间
      "requiresBridge": true,              // 是否需要跨链桥
      "supportedTokens": [
        { "symbol": "USDT", "iconUrl": "https://assets.coingecko.com/coins/images/325/standard/Tether.png", "decimals": 6, "displayDecimals": 2, "minDeposit": "20", "contractAddress": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "displayName": "Tether USD" },
        { "symbol": "USDC", "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", "decimals": 6, "displayDecimals": 2, "minDeposit": "20", "contractAddress": "TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8", "displayName": "USD Coin" }
      ]
    }
  ]
}
```

---

### GET /api/deposit/supportedTokens

返回支持的币种列表（「选择币种」下拉）。**无需认证。**

**查询参数（可选）**：

| 参数 | 类型 | 说明 |
|------|------|------|
| chain | string | 按链筛选（`SOL` / `ETH` / `TRON`），不传则返回全部币种并附上每个币种支持的链列表 |

**不传 chain（全部币种 + 各自支持链）响应示例**：
```json
{
  "success": true,
  "data": [
    {
      "symbol": "USDC",              // 币种符号
      "contractAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // 币种合约地址
      "decimals": 6,                 // 合约小数位
      "displayDecimals": 2,          // 前端展示小数位
      "displayName": "USD Coin",     // 币种展示名称
      "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", // 币种图标 URL
      "supportedChains": ["solana", "ethereum", "tron"]  // 支持充値的链列表
    },
    {
      "symbol": "USDT",                  // 币种符号
      "contractAddress": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // 币种合约地址
      "decimals": 6,                     // 合约小数位
      "displayDecimals": 2,              // 前端展示小数位
      "displayName": "Tether USD",       // 币种展示名称
      "iconUrl": "https://assets.coingecko.com/coins/images/325/standard/Tether.png", // 币种图标 URL
      "supportedChains": ["solana", "ethereum", "tron"]  // 支持充値的链列表
    }
  ]
}
```

**传 chain=TRON（该链支持的币种）响应示例**：
```json
{
  "success": true,
  "data": [
    { "symbol": "USDT", "contractAddress": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "decimals": 6, "displayDecimals": 2, "displayName": "Tether USD", "iconUrl": "https://assets.coingecko.com/coins/images/325/standard/Tether.png", "minDeposit": "20" },  // TRON-USDT
    { "symbol": "USDC", "contractAddress": "TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8", "decimals": 6, "displayDecimals": 2, "displayName": "USD Coin", "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", "minDeposit": "20" }   // TRON-USDC
  ]
}
```

---

### GET /api/deposit/address

获取用户在指定链上的充值地址，用于展示二维码和地址文本。**需要 Privy Bearer token。**

```
Authorization: Bearer <Privy Access Token>
```

> **自动 check → create**：接口内部先查 KV 中是否已有钱包，顺山则直接返回地址；**不存在则自动创建并返回**，前端无需手动调用 create 接口。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| chain | string | ✅ | 链 chainId，支持全名或缩写（大小写不敏感）：`solana`/`SOL`、`ethereum`/`ETH`、`tron`/`TRON` |
| tradeAccountId | string | ✅ | 交易账户 ID |

**响应（已有或新建钱包）**：
```json
{
  "success": true,
  "data": {
    "chain": "tron",                 // 链 ID：solana / ethereum / tron
    "displayName": "TRON",          // 链展示名称
    "shortName": "TRON",            // 链简称
    "icon": "tron",                  // 图标 slug
    "iconUrl": "https://assets.coingecko.com/coins/images/1094/standard/tron-logo.png",  // 链图标 URL
    "address": "TYxxx...",           // 用户充值地址
    "walletId": "privy-wallet-xxx",  // Privy 钱包 ID
    "walletCreated": true,           // true: 已有钱包
    "justCreated": false,            // true: 本次新建；false: 使用已有钱包
    "nativeToken": "TRX",            // 原生代币（用于 Gas）
    "supportedTokens": [
      {
        "symbol": "USDT",                            // 币种符号
        "contractAddress": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", // 合约地址
        "decimals": 6,                               // 合约小数位
        "displayDecimals": 2,                        // 前端展示小数位
        "displayName": "Tether USD",                 // 展示名称
        "iconUrl": "https://assets.coingecko.com/coins/images/325/standard/Tether.png", // 币种图标 URL
        "minDeposit": "20"                           // 该币种最小充值（USD）
      },
      {
        "symbol": "USDC",                            // 币种符号
        "contractAddress": "TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8", // 合约地址
        "decimals": 6,                               // 合约小数位
        "displayDecimals": 2,                        // 前端展示小数位
        "displayName": "USD Coin",                   // 展示名称
        "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", // 币种图标 URL
        "minDeposit": "20"                           // 该币种最小充值（USD）
      }
    ],
    "requiresBridge": true,          // 是否需要跨链桥（Solana 直转为 false）
    "minDeposit": "20",              // 该地址最小充值金额（USD）
    "estimatedTime": "3-5 分钟",   // 预计到账时间
    "tips": [
      "Mullet只支持Solana链的USDC，转入非Solana链USDC资产Mullet会进行跨链桥交易/Swap交易",
      "最低充值20 USD，低于20 USD不上账",
      "充值请勿转入不支持的币种，不支持的币种充值到该地址一律销毁处理",
      "跨链桥服务由多个桥服务商提供，Mullet会采用最优报价交易"
    ]  // 充值注意事项列表
  }
}
```

> `justCreated: true` 表示本次请求新建了钱包；`false` 表示使用已有钱包。  
> SOL 新建时额外写入 D1 `userDepositAddresses` 表（供 Java 轮询使用）。

**不同链的 Privy chain_type 映射**：

| chain | Privy chain_type | KV 前缀 |
|-------|-----------------|----------|
| `SOL` | `solana` | `solana:wallet:trade-account:{tradeAccountId}` |
| `TRON` | `tron` | `tron:wallet:trade-account:{tradeAccountId}` |
| `ETH` | `ethereum` | `evm:wallet:trade-account:{tradeAccountId}` |

> ✅ ETH 使用 EVM 服务端钱包，同一地址可用于所有 EVM 兼容链。

---

## 六.七、出金链/币种配置 API

前缀：`/api/withdraw`，**无需认证**。

> 与入金配置完全独立，允许分别控制哪些链、哪些币种可以出金。  
> 当前支持的出金链：**Solana**  
> 当前支持的出金币种：**USDC · USDT**（最低出金：200 USD）

---

### GET /api/withdraw/supportedChains

返回所有启用的出金链配置，用于「选择出金网络」下拉列表。**无需认证。**

**查询参数（可选）**：

| 参数 | 类型 | 说明 |
|------|------|------|
| token | string | 按币种过滤（`USDC` / `USDT`），不传则返回所有链 |

**响应字段说明**：

| 字段 | 说明 |
|------|------|
| `chainId` | 链 ID（`Solana`） |
| `iconUrl` | 链图标 URL |
| `addressRegex` | 地址格式校验正则（字符串，前端用 `new RegExp(value)` 构造） |
| `addressPlaceholder` | 地址输入框 placeholder |
| `requiresBridge` | 是否需要跨链桥（Solana 直转为 `false`） |
| `estimatedTime` | 预计到账时间描述 |
| `minWithdraw` | 该链最低出金（取第一个币种的 minWithdraw） |
| `supportedTokens[].minWithdraw` | 该币种在该链的最低出金 |

**响应示例**：
```json
{
  "success": true,
  "data": [
    {
      "chainId": "Solana",           // 链 ID
      "displayName": "Solana",       // 链展示名称
      "shortName": "SOL",            // 链简称
      "icon": "solana",              // 图标 slug
      "iconUrl": "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png", // 链图标 URL
      "addressRegex": "^[1-9A-HJ-NP-Za-km-z]{32,44}$", // 地址格式校验正则（前端用 new RegExp(value) 构造）
      "addressPlaceholder": "请输入 Solana 地址",        // 地址输入框 placeholder
      "requiresBridge": false,       // 是否需要跨链桥（Solana 直转为 false）
      "estimatedTime": "< 10s",      // 预计到账时间
      "minWithdraw": "200",          // 该链最低出金（USD）
      "supportedTokens": [
        {
          "symbol": "USDC",          // 币种符号
          "contractAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // 合约地址
          "decimals": 6,             // 合约小数位
          "displayDecimals": 2,      // 前端展示小数位
          "displayName": "USD Coin", // 展示名称
          "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", // 币种图标 URL
          "minWithdraw": "200"       // 该币种在该链的最低出金（USD）
        }
      ]
    }
  ]
}
```

---

### GET /api/withdraw/supportedTokens

返回出金支持的币种列表。**无需认证。**

**查询参数（可选）**：

| 参数 | 类型 | 说明 |
|------|------|------|
| chain | string | 按链筛选（`Solana`），不传则返回全局去重 token 列表并附上各币种支持的链 |

**不传 chain（全部币种 + 各自支持链）响应示例**：
```json
{
  "success": true,
  "data": [
    {
      "symbol": "USDC",              // 币种符号
      "displayName": "USD Coin",     // 展示名称
      "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", // 币种图标 URL
      "supportedChains": ["Solana"], // 支持出金的链列表
      "minWithdraw": "200"           // 最小出金金额（USD）
    }
  ]
}
```

**传 chain=Solana（该链支持的币种）响应示例**：
```json
{
  "success": true,
  "data": [
    {
      "symbol": "USDC",              // 币种符号
      "contractAddress": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // 合约地址
      "decimals": 6,                 // 合约小数位
      "displayDecimals": 2,          // 前端展示小数位
      "displayName": "USD Coin",     // 展示名称
      "iconUrl": "https://assets.coingecko.com/coins/images/6319/standard/usdc.png", // 币种图标 URL
      "minWithdraw": "200"           // 该币种最小出金（USD）
    }
  ]
}
```

> **前端调用时机**：在出金弹窗初始化时调用 `GET /api/withdraw/supportedChains` 获取链列表及各链支持的出金币种和最低出金限额。当前前端使用本地静态配置（`WITHDRAWAL_CHAINS`），`depositService.getWithdrawalChains()` 函数已备用。

---

## 七、Privy Solana 钱包 API

前缀：`/api/solana-wallet`，**所有接口需要 Privy Bearer token**。

```
Authorization: Bearer <Privy Access Token>
```

---

### POST /api/solana-wallet/create

为社交登录用户创建 Privy 托管 Solana 钱包（幂等）。

**请求体**：`{ "tradeAccountId": "ACC-1767062988" }`  // 交易账户 ID

**响应**：
```json
{
  "success": true,
  "address": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH", // 创建成功的 Solana 地址
  "walletId": "privy-wallet-xxxxxxxxxx",                  // Privy 钱包 ID
  "chain": "solana",                                      // 链类型
  "existing": false                                       // false: 新建；true: 已存在（幂等）
}
```

> 同一 `tradeAccountId` 重复调用返回 `existing: true`，地址不变。

**前端实现** ✅ `serverWalletService.ts`

---

### GET /api/solana-wallet

获取当前用户已关联的 Privy Solana 钱包。

**响应**：`{ "address": "...", "walletId": "...", "chain": "solana" }`

---

### GET /api/solana-wallet/check?tradeAccountId=X

检查某 tradeAccountId 是否已有 Solana 钱包。

**响应**：`{ "exists": true, "address": "...", "walletId": "..." }`

**前端实现** ✅ `serverWalletService.ts`

---

### GET /api/solana-wallet/balance?address=X

实时查询 Solana 钱包余额（SOL + USDC + USDT，Ankr RPC，SOL 价格来自 Binance）。

`address` 参数可选，不填则查当前 Bearer token 用户的钱包。

**响应**：
```json
{
  "success": true,
  "code": 200,
  "msg": "ok",
  "data": {
    "address": "BWeLyCoK...",            // 查询的钱包地址
    "solPrice": 89.78,                   // SOL 当前 USD 价格（来自 Binance）
    "totalUsdValue": 197.50,             // 可提现 token 总估值（USDC + USDT，不含 SOL）
    "insufficientBalance": false,        // 余额不足标志（总估值 < $10 时为 true）
    "gasBalance": { "token": "SOL", "amount": "0.200000000", "usdValue": 17.96 }, // SOL Gas 余额（独立字段，不在 balances 中）
    "balances": [
      { "symbol": "USDC", "usdValue": 125.50, "amount": "125.500000", "minAmount": "10" }, // USDC 余额
      { "symbol": "USDT", "usdValue": 72.00,  "amount": "72.000000",  "minAmount": "10" }  // USDT 余额
    ]
  }
}
```

**字段说明**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `totalUsdValue` | number | 可提现 token 总估值（USDC + USDT，不含 SOL） |
| `gasBalance` | object | SOL gas 代币余额（独立字段，仅供 Gas 不足提示使用，不在 `balances` 中） |
| `balances` | array | 仅包含 `GET /api/deposit/supportedTokens` SOL 链支持的入金 token（当前为 USDC、USDT） |
| `balances[].symbol` | string | Token 符号，如 `USDC` / `USDT` |
| `balances[].usdValue` | number | 该 token 当前折合 USD 估值 |
| `balances[].amount` | string | 链上实际余额（人类可读小数） |
| `balances[].minAmount` | string | 最低要求数量；前端用 `amount < minAmount` 判断余额不足 |

> `minAmount` 固定值：USDC `"10"`、USDT `"10"`  
> `insufficientBalance: true` 时额外返回 `insufficientBalanceMessage`（总估值 < $10）  
> `solPrice` 来自 Binance `SOLUSDC` 实时报价；USDC/USDT 按 1:1 计

**余额不足示例**（totalUsdValue < $10）：
```json
{
  "totalUsdValue": 3.50,                       // 当前余额折合 USD
  "insufficientBalance": true,                 // 余额不足标志
  "insufficientBalanceMessage": "当前余额 $3.5 不足最低出金要求 $10" // 前端提示文案
}
```

**前端实现** ✅ `WithdrawModal.tsx`（出金弹窗加载时调用）

---

### POST /api/solana-wallet/deposit

获取充值信息（返回充值地址 + 渠道）。

**请求体**：
```json
{
  "tradeAccountId": "ACC-xxx",  // 交易账户 ID
  "mode": "onchain",            // 充值模式：onchain（链上直充）/ bridge（跨链桥）/ onramp（法币购买）
  "chain": "SOL",               // 目标链
  "token": "USDC"               // 充值币种
}
```

`mode`：`onchain`（链上直充）| `bridge`（跨链桥）| `onramp`（法币购买）

---

### POST /api/solana-wallet/withdraw

发起出金，内部路由（资金从 Privy 钱包流出）。

**请求体**：
```json
{ "tradeAccountId": "ACC-xxx", "toAddress": "目标地址", "amount": "10000000", "token": "USDC", "mode": "onchain" }
```

---

### POST /api/solana-wallet/transfer

在 Solana 链上直接转账 USDC/USDT 到外部地址。

> ⚠️ **安全要求**：`verifyCode` 和 `walletSignature` 必须提供**其中之一**，两者均缺失时返回 401。

**请求体**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| tradeAccountId | string | ✅ | 交易账户 ID |
| toAddress | string | ✅ | 目标 Solana 地址 |
| token | string | ✅ | Token 符号：`USDC` / `USDT` |
| amount | string | ✅ | 转账数量（最小单位，USDC 6 位精度：`10000000` = $10） |
| verifyCode | string | ⚠️ 二选一 | OTP 安全令牌（由 `POST /api/verify/confirm-otp` 或 `POST /api/verify/wallet-sign` 返回） |
| walletSignature | string | ⚠️ 二选一 | 钱包对 `withdrawMessage` 内容的签名（Solana：base58 编码） |
| withdrawMessage | string | 使用 walletSignature 时 ✅ | 从 `GET /api/verify/withdraw-message` 获取的原始消息字符串 |

> ⚠️ 使用 `walletSignature` 时，**必须同时传 `withdrawMessage`**，后端会验证：消息格式 → `Address` 字段与 `toAddress` 一致 → Timestamp ±5 分钟 → nacl ed25519 签名有效。

**方式一：verifyCode（OTP 令牌）**：
```json
{
  "tradeAccountId": "ACC-xxx",   // 交易账户 ID
  "toAddress": "3NZAY8L...",     // 目标 Solana 地址
  "token": "USDC",               // 转账币种
  "amount": "10000000",          // 转账数量（最小单位，USC 6位精度）
  "verifyCode": "a3f9bc..."      // OTP 安全令牌
}
```

**方式二：walletSignature（钱包签名）**：
```json
{
  "tradeAccountId": "ACC-xxx",        // 交易账户 ID
  "toAddress": "3NZAY8L...",           // 目标 Solana 地址
  "token": "USDC",                     // 转账币种
  "amount": "10000000",                // 转账数量（最小单位）
  "withdrawMessage": "Mullet Finance\nAction: withdrawal\nAddress: 3NZAY8L...\nTimestamp: 1773399739", // 原始消息（从 /api/verify/withdraw-message 获取）
  "walletSignature": "5J3mBg..."       // 钱包对消息的签名（Solana: base58 编码）
}
```

**成功响应**：
```json
{
  "success": true,
  "txHash": "4fbV68hgZei...",          // Solana 交易哈希
  "explorerUrl": "https://solscan.io/tx/4fbV68hgZei..."  // 区块链浏览器链接
}
```

**错误响应**：

| HTTP | 说明 |
|------|------|
| 400 | 缺少必要参数 / 使用 `walletSignature` 但未传 `withdrawMessage` |
| 401 | `verifyCode` 和 `walletSignature` 均未提供 / `verifyCode` 无效或已过期 / 签名验证失败（地址不匹配 / 时间戳过期 / 签名无效） |
| 404 | 该账户的 Server Wallet 不存在 |
| 500 | Privy 签名或链上广播失败 |

**前端实现** ✅ `WithdrawModal.tsx`（目标链 = Solana 时调用）

---

### GET /api/solana-wallet/internal/get

内部接口，供 Java 后台查询用户 Solana 钱包地址。

**认证**：`X-API-Key: <内部 API Key>`（不使用 Privy Bearer token）

**查询参数**：`tradeAccountId`

---

## 八、Solana 跨链桥 API

前缀：`/api/solana-wallet-bridge`。

| 接口 | 认证 |
|------|------|
| GET /quote | 无需认证 |
| GET /task/:taskId | 无需认证 |
| POST /withdraw | Privy Bearer token |

---

### GET /api/solana-wallet-bridge/quote

获取 Solana → 目标链出金的 deBridge 实时报价（**无需登录**）。

**查询参数**：

| 参数 | 类型 | 必填 | 示例 |
|------|------|------|------|
| targetChain | string | 是 | `Ethereum` / `BSC` / `Arbitrum` / `Base` / `Tron` |
| targetToken | string | 是 | `USDC` / `USDT` |
| amount | string | 是 | 最小单位（USDC 6位：`50000000` = $50） |
| destinationAddress | string | 是 | 目标链收款地址 |

**测试结果** ✅ HTTP 200（真实 deBridge 报价，$50 → Ethereum）：
```json
{
  "success": true,
  "quote": {
    "estimation": {
      "srcChainTokenIn": {
        "chainId": 7565164,                          // 来源链 ID（Solana）
        "symbol": "USDC",                            // 来源代币
        "decimals": 6,                               // 精度
        "amount": "50000000",                        // 来源数量（最小单位）
        "approximateOperatingExpense": "931117",     // 预计运营费（最小单位）
        "approximateUsdValue": 50                    // 来源 USD 价值
      },
      "dstChainTokenOut": {
        "chainId": 1,                                // 目标链 ID（Ethereum）
        "symbol": "USDC",                            // 目标代币
        "decimals": 6,                               // 精度
        "amount": "49028891",                        // 预计到账数量（最小单位）
        "recommendedAmount": "49028891",             // 推荐数量
        "approximateUsdValue": 49.009122             // 目标 USD 价值
      },
      "costsDetails": [
        { "type": "DlnProtocolFee", "payload": { "feeAmount": "20000", "feeBps": "4" } },  // 协议费 0.04%
        { "type": "EstimatedOperatingExpenses", "payload": { "amountIn": "931117" } }       // 运营费
      ]
    },
    "order": {
      "approximateFulfillmentDelay": 21  // 预计完成延迟（秒）
    }
  }
}
```

> **费率说明**：协议费 0.04%（feeBps=4）+ 运营费约 ~$0.95 ≈ 总成本 ~$0.97（$50 出金）  
> **`approximateFulfillmentDelay`**：deBridge 实时计算值（秒），当前约 21s，会随网络状况变化，前端直接展示即可。

**前端实现** ❌ 未对接（建议在出金确认弹窗展示）

---

### GET /api/solana-wallet-bridge/task/:taskId

查询 TRON 两跳桥接任务状态（Solana → BSC → TRON 异步）。

**测试结果** ✅（任务不存在 → 404）：`{ "error": "Task not found" }`

**任务存在时响应**：
```json
{
  "taskId": "task_xxx",                   // 异步任务 ID
  "status": "completed",                  // 任务状态：pending/step1_done/completed/failed
  "step1": { "txHash": "SOL tx hash", "status": "success" },    // 第一跳状态（Solana → BSC）
  "step2": { "orderId": "deBridge orderId", "status": "Fulfilled" }  // 第二跳状态（BSC → TRON）
}
```

**轮询示例**（TRON出金后每5秒查询）：
```typescript
const poll = setInterval(async () => {
  const { status } = await fetch(`${API_BASE_URL}/api/solana-wallet-bridge/task/${taskId}`).then(r => r.json())
  if (status === 'completed' || status === 'failed') clearInterval(poll)
}, 5000)
```

**前端实现** ❌ 代码已写 TRON 路径但未加轮询逻辑

---

### POST /api/solana-wallet-bridge/withdraw

从 Privy Solana 钱包发起跨链出金。

**请求头**：`Authorization: Bearer <Privy Access Token>`

**请求体**：
```json
{
  "tradeAccountId": "ACC-xxx",             // 交易账户 ID
  "targetChain": "Ethereum",              // 目标链：Ethereum / BSC / Arbitrum / Base / Tron
  "targetToken": "USDC",                 // 目标币种
  "destinationAddress": "0x742d35Cc...", // 收款地址
  "amount": "50000000"                   // 出金数量（最小单位，USC 6位精度）
}
```

**支持目标链**：`Ethereum` | `BSC` | `Arbitrum` | `Base` | `Tron`

**响应（非 TRON）**：
```json
{ "success": true, "txHash": "Solana tx hash", "orderId": "deBridge order ID" }  // txHash: Solana 交易哈希，orderId: deBridge 订单 ID
```

**响应（TRON 两跳）**：
```json
{
  "success": true,
  "taskId": "task_xxx",                          // 异步任务 ID（前端轮询用）
  "step1": { "txHash": "SOL → BSC tx hash" },   // 第一跳: Solana → BSC 交易哈希
  "step2": { "orderId": "BSC → TRON deBridge orderId" } // 第二跳: BSC → TRON deBridge 订单 ID
}
```

**前端实现** ✅ `WithdrawModal.tsx`（目标链非 Solana 时调用）

---

## 九、TRON 钱包 API

前缀：`/api/tron-wallet` 和 `/api/tron-transaction`，需 **Privy Bearer token**。

### POST /api/tron-wallet/create

创建 TRON 服务端钱包（幂等）。

**请求体**：`{ "tradeAccountId": "ACC-xxx" }`  // 交易账户 ID

**响应**：`{ "address": "TYxxx...", "walletId": "privy-wallet-xxx", "chain": "tron", "existing": false }`
// address: TRON 钉包地址，existing: false 表示新建

**前端实现** ✅ `serverWalletService.ts`

---

### GET /api/tron-wallet/check?tradeAccountId=X

检查是否已有 TRON 钱包。

**前端实现** ✅ `serverWalletService.ts`

---

### POST /api/tron-transaction/sign

对 TRON 交易进行服务端签名并广播。

**请求体**：
```json
{
  "tradeAccountId": "ACC-xxx",   // 交易账户 ID
  "transaction": {
    "raw_data": {},              // TRON 交易原始数据对象
    "raw_data_hex": "0a02..."    // 十六进制编码的原始数据
  }
}
```

---

### POST /api/tron-transaction/sponsor-and-sign

Gas 赞助 + 签名一体（用户免 TRX 费用）。结构同 `/sign`。

---

## 十、EVM 服务端钱包 API

前缀：`/api/server-wallet`，需 **Privy Bearer token**。

支持链：`ethereum` | `arbitrum` | `bsc` | `base` | `polygon`

### POST /api/server-wallet/create

**请求体**：`{ "chain": "bsc", "tradeAccountId": "ACC-xxx" }`  // chain: EVM 公链名称

**响应**：`{ "address": "0xabc...", "walletId": "...", "chain": "bsc", "chainType": "ethereum", "existing": false }`
// address: EVM 地址，chainType: 底层钉包类型，existing: false 表示新建

**前端实现** ✅ `serverWalletService.ts`（`createServerWallet`）

---

### GET /api/server-wallet/check?chain=bsc&tradeAccountId=X

**前端实现** ✅ `serverWalletService.ts`（`checkServerWallet`）

---

## 十一、deBridge 跨链桥 API

前缀：`/api/debridge-bridge`，**无需认证**。

### GET /api/debridge-bridge/chains

获取支持的目标链列表。

**测试结果** ✅ HTTP 200（返回 6 条链：ETH、TRON、BSC、ARB、BASE、SOL）：
```json
{
  "success": true,
  "data": [
    { "chainId": "ETH",  "chainName": "Ethereum", "tokens": ["USDT", "USDC", "ETH"] },  // 以太坊主网
    { "chainId": "TRON", "chainName": "TRON",      "tokens": ["USDT", "USDC"] },         // TRON 主网
    { "chainId": "BSC",  "chainName": "BNB Chain", "tokens": ["USDT", "USDC"] },         // BNB Chain
    { "chainId": "ARB",  "chainName": "Arbitrum",  "tokens": ["USDT", "USDC"] },         // Arbitrum
    { "chainId": "BASE", "chainName": "Base",       "tokens": ["USDC"] },                // Base
    { "chainId": "SOL",  "chainName": "Solana",    "tokens": ["USDT", "USDC"] }          // Solana
  ]
}
```

---

### POST /api/debridge-bridge/estimate

估算跨链桥接手续费与到账金额。**无需认证。**

**请求体**：
```json
{
  "sourceChain": "ETH",                  // 来源链
  "sourceToken": "USDC",                 // 来源币种
  "sourceAmount": "10000000",            // 来源数量（最小单位）
  "destinationChain": "SOL",             // 目标链
  "destinationToken": "USDC",            // 目标币种
  "destinationAddress": "可选",          // 目标收款地址（可选）
  "sourceAddress": "可选"               // 来源付款地址（可选）
}
```

**测试结果** ✅ HTTP 200（ETH USDC $10 → SOL USDC）：
```json
{
  "success": true,
  "code": 200,  // HTTP 状态码
  "data": {
    "estimatedFee": "7999",           // 手续费（最小单位）
    "estimatedTime": 1,               // 预计过账时间（分钟）
    "estimatedReceiveAmount": "9992001", // 预计到账数量（最小单位）
    "feePercentage": 0.07,            // 手续费百分比
    "estimatedFeeUSD": "0.01",        // 手续费（USD）
    "estimatedReceiveUSD": "9.99",    // 预计到账（USD）
    "estimatedTimeMinutes": 1         // 预计时间（分钟整数）
  }
}
```

---

### GET /api/debridge-bridge/status/:orderId

查询 deBridge 订单状态（本地 + deBridge 上游）。

**测试结果** ✅ HTTP 200（不存在的订单）：`{"success":true,"code":200,"data":{"localStatus":null,"debridgeStatus":null}}`

---

### GET /api/debridge-bridge/orders

查询历史桥接订单。

---

## 十二、Swap 出入金 API

前缀：`/api/swap`

> **2026-03-11 更新**：新增 `provider` 参数，默认切换为 **Jupiter**（直接调用 `lite-api.jup.ag`）；保留 `lifi` 可选。`/build-tx` 支持 `toAddress` 参数（Jupiter `destinationWallet`）。

---

### GET /api/swap/quote

Jupiter / LiFi 询价（**无需认证**）。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| fromToken | string | 是 | 来源 Token 符号（`USDC`、`USDT`、`SOL`、`JUP` 等） |
| toToken | string | 是 | 目标 Token 符号 |
| amount | string | 是 | 发送数量（最小单位，USDC 6 位：`1000000` = $1） |
| fromAddress | string | 否 | 发起地址（LiFi 模式下未提供时 `serializedTx` 为 null） |
| slippageBps | number | 否 | 滑点 BPS（默认 50 = 0.5%） |
| provider | string | 否 | `"jupiter"`（默认）\| `"lifi"` |

---

### POST /api/swap/quote

与 GET 版功能完全相同，参数通过 JSON Body 传入，额外支持 `toAddress`（Jupiter 模式）。

**请求体**：
```json
{
  "fromToken": "USDT",       // 来源 Token 符号
  "toToken": "USDC",         // 目标 Token 符号
  "amount": "1000000",      // 发送数量（最小单位，USC 6 位精度）
  "fromAddress": "4Hf3viT19yqZydUBf9RBC1498N5nmZdxwDnnwRHcDkAc", // 发起地址
  "slippageBps": 50,         // 滑点 BPS（默认 50 = 0.5%）
  "provider": "jupiter"     // jupiter（默认）或 lifi
}
```

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| fromToken | string | ✅ | 来源 Token |
| toToken | string | ✅ | 目标 Token |
| amount | string | ✅ | 数量（最小单位） |
| fromAddress | string | 否（Jupiter 必填） | 发起地址 |
| toAddress | string | 否 | 接收地址（仅 Jupiter 模式生效，默认等于 `fromAddress`） |
| slippageBps | number | 否 | 滑点 BPS（默认 50） |
| provider | string | 否 | `"jupiter"`（默认）\| `"lifi"` |

**成功响应（Jupiter）**：
```json
{
  "success": true,
  "code": 200,
  "data": {
    "fromToken": "USDT",                              // 来源 Token
    "toToken": "USDC",                                // 目标 Token
    "inputAmount": "1000000",                         // 输入数量（最小单位）
    "expectedOutputAmount": "998012",                 // 预期输出数量
    "minOutputAmount": "993022",                      // 最小输出（考虑滑点）
    "priceImpactPct": "0.01",                         // 价格影响（%）
    "slippageBps": 50,                                // 滑点 BPS
    "slippagePercent": 0.5,                           // 滑点百分比
    "tool": "jupiter",                               // 使用的工具
    "estimatedGasUSD": null,                          // 预计 Gas（USD）
    "estimatedFeeUSD": null,                          // 预计手续费（USD）
    "serializedTx": null,                             // 序列化交易（未传 fromAddress 时为 null）
    "jupiterQuote": { "...完整 Jupiter 原始响应..." }  // Jupiter 原始报价数据
  }
}
```

---

### POST /api/swap/build-tx（2026-03-11 更新）

一步完成询价 + 构建未签名 Swap 交易，返回所有询价字段 + `swapTransaction`（base64 `VersionedTransaction`）。

**前端自行签名并广播，后端不持有私钥。**

**请求体**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| fromToken | string | ✅ | 来源 Token（`USDC`、`USDT`、`SOL` 等） |
| toToken | string | ✅ | 目标 Token |
| amount | string | ✅ | 数量（最小单位） |
| fromAddress | string | ✅ | 用户钱包地址（必须是真实地址） |
| toAddress | string | 否 | 输出 Token 接收地址。不传则默认等于 `fromAddress`。**Jupiter 模式下透传为 `destinationWallet`；LiFi 同链 Solana 不支持此参数** |
| slippageBps | number | 否 | 滑点 BPS（默认 `50` = 0.5%） |
| provider | string | 否 | `"jupiter"`（默认）\| `"lifi"` |

```json
{
  "fromToken": "USDT",               // 来源 Token
  "toToken": "USDC",                 // 目标 Token
  "amount": "1000000",              // 数量（最小单位）
  "fromAddress": "4Hf3viT19yqZydUBf9RBC1498N5nmZdxwDnnwRHcDkAc",  // 用户钉包地址
  "toAddress": "目标接收地址（可选）", // 输出 Token 接收地址
  "slippageBps": 50,                // 滑点 BPS
  "provider": "jupiter"            // jupiter（默认）或 lifi
}
```

**成功响应**（HTTP 200）：
```json
{
  "success": true,
  "code": 200,
  "data": {
    "swapTransaction": "AQAAAAAAAAAAAAAAA...", // base64 编码的未签名 Solana 交易
    "fromToken": "USDT",              // 来源 Token
    "toToken": "USDC",                // 目标 Token
    "inputAmount": "1000000",         // 输入数量（最小单位）
    "expectedOutputAmount": "998012", // 预期输出数量
    "minOutputAmount": "993022",      // 最小输出（考虑滑点）
    "priceImpactPct": "0.01",         // 价格影响（%）
    "slippageBps": 50,                // 滑点 BPS
    "slippagePercent": 0.5,           // 滑点百分比
    "tool": "jupiter",               // 使用的工具
    "estimatedGasUSD": null,          // 预计 Gas（USD）
    "estimatedFeeUSD": null,          // 预计手续费（USD）
    "provider": "jupiter",           // 报价提供方
    "jupiterQuote": { "…原始 Jupiter quote…" }   // Jupiter 原始报价数据
  }
}
```

**前端使用方式**：
```typescript
// 1. 调用接口获取未签名交易
const { data } = await POST('/api/swap/build-tx', {
  fromToken: 'USDT',
  toToken: 'USDC',
  amount: '1000000',
  fromAddress: walletPublicKey,
  provider: 'jupiter',
});

// 2. 反序列化
import { VersionedTransaction } from '@solana/web3.js';
const txBytes = Buffer.from(data.swapTransaction, 'base64');
const tx = VersionedTransaction.deserialize(txBytes);

// 3. 签名 + 广播（Phantom / wallet-adapter 等）
const signature = await provider.sendTransaction(tx, connection);
```



---

### POST /api/swap/deposit

将其他 Solana Token（SOL / USDT / JUP 等）通过 Jupiter Swap 换成 USDC 入金。**需要在请求体中传 `walletId`（Privy 服务端钱包 ID）**，后端自动签名并广播交易，前端无需持有私钥。

**请求体**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| userId | string | ✅ | 用户 ID |
| walletId | string | ✅ | Privy 钱包 ID（从 `POST /api/solana-wallet/create` 获得） |
| walletAddress | string | ✅ | Solana 钱包地址（公钥） |
| fromToken | string | ✅ | 来源 Token 符号（不能是 `USDC`，如 `SOL`、`USDT`、`JUP`） |
| fromAmount | string | ✅ | 来源数量（最小单位，SOL 9 位精度：`1000000000` = 1 SOL） |
| depositId | string | 否 | 关联的入金订单 ID（自动 Swap 时由系统传入） |
| slippageBps | number | 否 | 滑点 BPS（默认 `50`，即 0.5%；最大 `500`，即 5%） |

```json
{
  "userId": "user-xxx",             // 用户 ID
  "walletId": "privy-wallet-xxx",   // Privy 钉包 ID
  "walletAddress": "BWeLyCoKgSLtatinXnJSTJhbuRwPJ9DMFF1WkWmPDqrH",  // Solana 钉包地址
  "fromToken": "SOL",               // 来源 Token（不能是 USDC）
  "fromAmount": "1000000000",       // 数量（最小单位，SOL 9 位精度）
  "slippageBps": 50                 // 滑点 BPS（默认 50）
}
```

**成功响应**（HTTP 200）：
```json
{
  "success": true,
  "code": 200,
  "msg": "Swap 入金已提交",
  "data": {
    "orderId": "swap_abc123",          // Swap 订单 ID（可轮询状态）
    "fromToken": "SOL",               // 来源 Token
    "toToken": "USDC",                // 目标 Token
    "inputAmount": "1000000000",      // 输入数量
    "expectedOutputAmount": "89450000", // 预期输出 USDC
    "minOutputAmount": "89003000",    // 最小输出
    "txHash": "4fbV68hg...",          // Solana 交易哈希
    "status": "submitted"             // 订单状态：submitted/completed/failed
  }
}
```

**错误响应**：

| HTTP | 说明 |
|------|------|
| 400 | 缺少必要参数 / `fromToken` 已是 USDC / 不支持的代币 / 滑点超限 |
| 429 | 风控触发（频率/额度超限） |
| 502 | Jupiter 询价失败 |
| 500 | Privy 签名失败 |

> **注意**：交易提交后异步确认（约 5~30 秒），可通过 `GET /api/swap/order/:orderId` 轮询最终状态。

---

### POST /api/swap/withdraw

将平台账户 Solana USDC 通过 Jupiter Swap 换成其他 Solana Token 出金（如 SOL、USDT）。**需要 Privy Bearer token 认证**，后端自动从 KV 查钱包信息。

```
Authorization: Bearer <Privy Access Token>
```

> ⚠️ **安全要求**：`verifyCode` 和 `walletSignature` 必须提供**其中之一**，两者均缺失时返回 401。

**请求体**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| accountId | string | ✅ | 交易账户 ID（tradeAccountId） |
| toToken | string | ✅ | 目标 Token 符号（不能是 `USDC`，如 `SOL`、`USDT`、`JUP`） |
| usdcAmount | string | ✅ | 扣减的 USDC 数量（最小单位，USDC 6 位精度：`10000000` = $10） |
| destinationAddress | string | ✅ | 出金接收地址（接收换出的 Token） |
| verifyCode | string | ⚠️ 二选一 | OTP 安全令牌（由 `POST /api/verify/confirm-otp` 返回） |
| walletSignature | string | ⚠️ 二选一 | 钱包签名（由 `POST /api/verify/wallet-sign` 生成） |
| slippageBps | number | 否 | 滑点 BPS（默认 `50`，即 0.5%） |

> `walletId` / `walletAddress` **无需传入**，后端通过 `accountId` 从 KV 自动查取，防止前端伪造钱包归属。

```json
{
  "accountId": "114316641",             // 交易账户 ID（tradeAccountId）
  "toToken": "SOL",                      // 目标 Token（不能是 USDC）
  "usdcAmount": "10000000",              // 扫减的 USDC 数量（最小单位）
  "destinationAddress": "3NZAY8LWEgnDSZwGn5kRuEmFXBCHV6yoPr...", // 出金接收地址
  "verifyCode": "a3f9bc...（OTP 令牌，二选一）", // OTP 安全令牌（二选一）
  "slippageBps": 50                     // 滑点 BPS（默认 50）
}
```

**成功响应**（HTTP 200）：
```json
{
  "success": true,
  "code": 200,
  "msg": "Swap 出金已提交",
  "data": {
    "orderId": "swap_def456",            // Swap 订单 ID
    "withdrawId": "wd_1k9z3m_abc123",   // 出金订单 ID
    "fromToken": "USDC",               // 来源 Token
    "toToken": "SOL",                  // 目标 Token
    "inputAmount": "10000000",         // 输入 USDC 数量
    "expectedOutputAmount": "111500000000", // 预期输出数量
    "minOutputAmount": "110942500000", // 最小输出
    "txHash": "5gcW79ih...",           // Solana 交易哈希
    "status": "submitted",             // 订单状态
    "estimatedTimeSeconds": 30         // 预计确认时间（秒）
  }
}
```

**大额出金响应**（≥ 10,000 USDC，HTTP 202）：
```json
{
  "success": true,
  "requiresApproval": true,   // 需要人工审批
  "approvalId": "approval_xxx", // 审批单 ID
  "code": 202,
  "msg": "出金金额 10000000000 USDC 超过 10,000 USDC 限额，已提交人工审批"
}
```

**错误响应**：

| HTTP | 说明 |
|------|------|
| 400 | 缺少参数 / `toToken` 已是 USDC / 余额不足 / 不支持的代币 / 滑点超限 |
| 401 | `verifyCode` 与 `walletSignature` 均未提供 / `verifyCode` 无效或已过期 / `walletSignature` 格式无效 |
| 429 | 风控触发（出金/Swap 频率超限） |
| 502 | Jupiter 询价失败 |
| 500 | Privy 签名失败 |

> **注意**：交易提交后异步确认（约 5~30 秒），可通过 `GET /api/swap/order/:orderId` 轮询最终状态。

### GET /api/swap/order/:orderId

查询 Swap 订单状态。

**测试结果** ✅（订单不存在）：
```json
{ "success": false, "code": 404, "msg": "Swap 订单不存在" }
```

### GET /api/swap/orders

分页查询所有 Swap 订单。

---

## 十三、MLP 金库 API

> **路由前缀**：`/api/vault-mlp`  
> **合约**：Program `8KYGPUeMKA8vPfzfzu3qCZYHAqhbY3n31iHPCdHDPgpN`（devnet）  
> **USDC**：`Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr`（devnet）  
> **MXLP decimals**：6 &nbsp; **USDC decimals**：6  
> **认证**：全部接口无需 JWT，携带 `walletAddress` 参数即可

---

### GET /api/vault-mlp/info

**金库公开信息**（TVL、APY、MXLP 流通量、当前 MLP 价格）。  
从链上 `mxlp-manage` PDA 实时读取，KV 缓存 5 分钟。

**响应示例**
```json
{
  "success": true,
  "data": {
    "tvl": 125000.5,           // 总锁仓价值（USDC，human-readable）
    "apy": 0.12,               // 净年化收益率（0.12 = 12%）
    "circulation": 100000,     // MXLP 总流通量（human-readable，6 decimals）
    "mlpPrice": 1.25,          // 当前 MLP 价格（USDC/MXLP）
    "lpVaultUsdc": 95000,      // LP 金库 USDC 余额
    "redeemPoolUsdc": 30000.5  // USDC 赎回池余额
  }
}
```

---

### GET /api/vault-mlp/historical

**历史 TVL / APY 图表数据**。

**Query 参数**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `days` | number | 否 | 查询天数，默认 30，可选 30/60/90 |

**响应示例**
```json
{
  "success": true,
  "data": {
    "tvl": [
      { "timestamp": 1741651200000, "value": 120000 },   // TVL 时间点（ms）及 USD 值
      { "timestamp": 1741737600000, "value": 122500 }
    ],
    "apy": [
      { "timestamp": 1741651200000, "value": 0.11 }   // APY 时间点（ms）及年化收益率
    ],
    "days": 30  // 查询天数范围
  }
}
```

---

### GET /api/vault-mlp/position

**用户持仓信息**（MXLP 余额、成本价、收益、待赎回）。

**Query 参数**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `walletAddress` | string | 是 | 用户 Solana 钱包地址 |

**响应示例**
```json
{
  "success": true,
  "data": {
    "walletAddress": "ABC...xyz",        // 用户钱包地址
    "mlpBalance": 500.5,                 // MXLP 余额（human-readable）
    "mlpBalanceLamports": "500500000",   // MXLP 余额（最小单位）
    "positionValueUsdc": 625.625,        // 当前持仓价值（USDC）
    "costPrice": 1.1,                    // 成本均价（USDC/MXLP）
    "currentPrice": 1.25,               // 当前 MXLP 价格（USDC）
    "earnings": 75.625,                  // 总收益（USDC）
    "totalInvested": 550,                // 总投入（USDC）
    "pendingRedeemMlp": 0,               // 待审核赎回数量
    "hasPendingRedeem": false            // 是否有待处理赎回
  }
}
```

---

### POST /api/vault-mlp/subscribe/quote

**申购预估**（USDC → MXLP）。

**请求体**
```json
{
  "walletAddress": "ABC...xyz",  // 可选，用于查询积分余额
  "usdcAmount": 100,             // USDC 金额（human-readable）
  "slippageBps": 50              // 滑点（基点，默认 50 = 0.5%）
}
```

**响应示例**
```json
{
  "success": true,
  "data": {
    "usdcAmount": 100,              // 购买的 USDC 金额
    "mlpPrice": 1.25,               // 当前 MXLP 价格
    "expectedMlp": 80,              // 预期获得的 MXLP
    "minMlp": 79.6,                 // 考虑滑点后最少获得的 MXLP
    "slippageBps": 50,              // 滑点 BPS
    "pointsBalance": 150,           // 用户当前积分余额
    "estimatedGasUsdc": 0.002       // 预计 Gas 费（USDC）
  }
}
```

---

### POST /api/vault-mlp/subscribe/build-tx

**构建申购未签名交易**。  
返回 base64 编码的 Solana 交易，前端使用钱包签名后直接广播上链。

**请求体**
```json
{
  "walletAddress": "ABC...xyz",  // 用户 Solana 钉包地址
  "usdcAmount": 100,             // 投入 USDC 数量
  "slippageBps": 50              // 滑点 BPS
}
```

**响应示例**
```json
{
  "success": true,
  "data": {
    "transaction": "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQAHDG==...",  // base64 编码的未签名 Solana 交易
    "expectedMlp": 80,            // 预期获得 MXLP
    "minMlp": 79.6,               // 最少获得 MXLP(滑点保护)
    "mlpPrice": 1.25,             // 当前 MXLP 价格
    "usdcAmount": 100,            // 投入 USDC 数量
    "slippageBps": 50             // 滑点 BPS
  }
}
```

> **前端流程**：拿到 `transaction` → 钱包签名并广播 → 获取 `signature` → 调用 `/subscribe/confirm`

---

### POST /api/vault-mlp/subscribe/confirm

**申购成功后回调**，写入 D1 记录 & 扣除积分。

**请求体**
```json
{
  "walletAddress": "ABC...xyz",  // 用户 Solana 钱包地址
  "signature": "5J7k...",      // Solana 交易签名
  "usdcAmount": 100,           // 实际支付 USDC（human-readable）
  "mlpAmount": 80,             // 实际获得 MXLP（human-readable）
  "mlpPrice": 1.25,            // 成交价格（USDC/MXLP）
  "settlementType": "wallet",  // 结算方式：trading_account | wallet
  "pointsConsumed": 0          // 消耗的积分数量
}
  "usdcAmount": 100,           // 实际支付 USDC（human-readable）
  "mlpAmount": 80,             // 实际获得 MXLP（human-readable）
  "mlpPrice": 1.25,            // 成交价格（USDC/MXLP）
  "settlementType": "wallet",  // 结算方式：trading_account | wallet
  "pointsConsumed": 0          // 消耗的积分数量
}
```

**响应示例**
```json
{ "success": true, "data": { "success": true, "txId": "nano_id_..." } }
```

---

### POST /api/vault-mlp/redeem/quote

**赎回预估**（MXLP → USDC），含 0.3% 手续费 & 价格影响。

**请求体**
```json
{
  "walletAddress": "ABC...xyz",  // 用户 Solana 钉包地址
  "mlpAmount": 50                // 赎回 MXLP 数量（human-readable）
}
```

**响应示例**
```json
{
  "success": true,
  "data": {
    "mlpAmount": 50,          // 赎回 MXLP 数量
    "mlpPrice": 1.25,         // 当前 MXLP 价格
    "grossUsdc": 62.5,        // 赎回前总额（USDC）
    "feeUsdc": 0.1875,        // 手续费（0.3%）
    "feeRate": 0.003,         // 手续费率
    "netUsdc": 62.3125,       // 实际到账 USDC
    "priceImpact": 0.05,      // 价格影响（%）
    "estimatedGasUsdc": 0.002 // 预计 Gas 费（USDC）
  }
}
```

---

### POST /api/vault-mlp/redeem/build-tx

**构建赎回未签名交易**。  
用户签名广播后需调用 `/redeem/confirm`，等待服务器审核执行。

**请求体**
```json
{
  "walletAddress": "ABC...xyz",  // 用户 Solana 钉包地址
  "mlpAmount": 50                // 赎回 MXLP 数量（human-readable）
}
```

**响应示例**
```json
{
  "success": true,
  "data": {
    "transaction": "AQAAAAA...",    // base64 编码的未签名 Solana 交易
    "mlpAmount": 50,               // 赎回 MXLP 数量
    "mlpPrice": 1.25,              // 当前 MXLP 价格
    "estimatedUsdc": 62.3125,      // 预计到账 USDC
    "feeUsdc": 0.1875              // 手续费（USDC）
  }
}
```

---

### POST /api/vault-mlp/redeem/confirm

**赎回申请提交后回调**。  
链上 `redeem_mxlp` 交易广播成功后调用，记录状态为 `pending`（等待服务器审核）。

**请求体**
```json
{
  "walletAddress": "ABC...xyz",  // 用户 Solana 钉包地址
  "signature": "3Xk9...",       // Solana 交易签名
  "mlpAmount": 50,              // 赎回 MXLP 数量
  "mlpPrice": 1.25              // 当前 MXLP 价格
}
```

**响应示例**
```json
{ "success": true, "data": { "success": true, "txId": "nano_id_...", "status": "pending" } }
```

---

### POST /api/vault-mlp/redeem/cancel

**取消赎回**。  
服务器使用 Privy 服务端钱包调用合约 `redeem_audit(false)`，将冻结的 MXLP 退回用户账户。

**请求体**
```json
{
  "walletAddress": "ABC...xyz"  // 用户 Solana 钱包地址
}
```

**响应示例**
```json
{
  "success": true,
  "data": {
    "success": true,
    "signature": "7Ab3...",  // Solana 交易签名
    "returnedMlp": 50  // 退回 MXLP 数量
  }
}
```

**错误响应（无待赎回记录）**
```json
{ "success": false, "code": 404, "msg": "No pending redeem record found" }
```

---

### GET /api/vault-mlp/transactions

**用户交易历史**（申购 / 赎回 / 取消赎回）。

**Query 参数**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `walletAddress` | string | 是 | 用户钱包地址 |
| `type` | string | 否 | `subscribe` / `redeem` / `cancel_redeem` |
| `page` | number | 否 | 页码，默认 1 |
| `limit` | number | 否 | 每页条数，默认 20，最大 100 |

**响应示例**
```json
{
  "success": true,
  "data": {
    "list": [
      {
        "id": "abc123",                   // 记录唯一 ID
        "txType": "subscribe",            // 交易类型：subscribe/redeem/cancel_redeem
        "status": "confirmed",            // 状态：pending/confirmed/failed
        "usdcAmount": 100,               // USDC 金额
        "mlpAmount": 80,                 // MXLP 数量
        "mlpPrice": 1.25,                // 成交价格
        "fee": null,                     // 手续费
        "signature": "5J7k...",          // Solana 交易签名
        "settlementType": "wallet",      // 结算方式：wallet / trading_account
        "createdAt": 1741737600000       // 创建时间戳（ms）
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 5, "totalPages": 1 }  // 分页信息
  }
}
```

---

### GET /api/vault-mlp/points

**积分余额 & 待领取积分**。

**Query 参数**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `walletAddress` | string | 是 | 用户钱包地址 |

**响应示例**
```json
{
  "success": true,
  "data": {
    "walletAddress": "ABC...xyz",          // 用户钱包地址
    "balance": 150,                        // 当前可用积分
    "pendingPoints": 12,                   // 可领取的持仓积分
    "totalEarned": 200,                    // 累计获得积分
    "totalSpent": 50,                      // 累计消耗积分
    "expireAt": 1749513600000,             // 积分过期时间（ms），null 表示永不过期
    "lastCollectedAt": 1741737600000       // 上次领取时间（ms）
  }
}
```

> **积分规则**：每持有 1 MXLP 每天积 1 分，积分 90 天后过期，申购时可消耗积分抵扣手续费。

---

### POST /api/vault-mlp/points/collect

**领取持仓积分奖励**。按持仓时间与数量计算待领取积分并写入余额。

**请求体**
```json
{
  "walletAddress": "ABC...xyz"  // 用户 Solana 钉包地址
}
```

**响应示例**
```json
{
  "success": true,
  "data": { "success": true, "collected": 12, "balance": 162 }  // collected: 本次领取积分, balance: 领取后余额
}
```

**无积分可领时**
```json
{ "success": true, "data": { "success": true, "collected": 0, "balance": 150, "message": "No points to collect" } }
```

---

### GET /api/vault-mlp/points/records

**积分明细**（收入 / 支出记录）。

**Query 参数**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `walletAddress` | string | 是 | 用户钱包地址 |
| `type` | string | 否 | `earn`（收入）/ `spend`（支出） |
| `page` | number | 否 | 页码，默认 1 |
| `limit` | number | 否 | 每页条数，默认 20，最大 100 |

**响应示例**
```json
{
  "success": true,
  "data": {
    "list": [
      {
        "id": "xyz...",                          // 记录唯一 ID
        "walletAddress": "ABC...xyz",            // 用户钉包地址
        "type": "earn",                         // 类型：earn（收入）/ spend（支出）
        "amount": 12,                           // 积分数量
        "source": "holding_reward",             // 积分来源
        "relatedTxId": null,                    // 关联交易 ID
        "description": "持仓 500.50 MXLP 领取积分", // 描述
        "expireAt": 1749513600000,              // 积分过期时间（ms）
        "createdAt": 1741737600000              // 创建时间（ms）
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 8, "totalPages": 1 }  // 分页信息
  }
}
```

---

### 前端对接典型流程（申购）

```typescript
const API = 'https://api.mulletfinance.xyz'

// Step 1: 获取金库信息
const info = await fetch(`${API}/api/vault-mlp/info`).then(r => r.json())
// info.data.mlpPrice, info.data.tvl, info.data.apy

// Step 2: 申购预估
const quote = await fetch(`${API}/api/vault-mlp/subscribe/quote`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ walletAddress, usdcAmount: 100, slippageBps: 50 }),
}).then(r => r.json())

// Step 3: 构建交易
const buildRes = await fetch(`${API}/api/vault-mlp/subscribe/build-tx`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ walletAddress, usdcAmount: 100 }),
}).then(r => r.json())

// Step 4: 前端钱包签名并广播
const { signature } = await wallet.signAndSendTransaction(
  Transaction.from(Buffer.from(buildRes.data.transaction, 'base64'))
)

// Step 5: 回调确认
await fetch(`${API}/api/vault-mlp/subscribe/confirm`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    walletAddress, signature,
    usdcAmount: 100, mlpAmount: buildRes.data.expectedMlp,
    mlpPrice: buildRes.data.mlpPrice, settlementType: 'wallet',
  }),
})
```

### 前端对接典型流程（赎回）

```typescript
// Step 1: 赎回预估
const quote = await fetch(`${API}/api/vault-mlp/redeem/quote`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ walletAddress, mlpAmount: 50 }),
}).then(r => r.json())
// quote.data.netUsdc, quote.data.feeUsdc

// Step 2: 构建交易
const buildRes = await fetch(`${API}/api/vault-mlp/redeem/build-tx`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ walletAddress, mlpAmount: 50 }),
}).then(r => r.json())

// Step 3: 前端签名并广播
const { signature } = await wallet.signAndSendTransaction(
  Transaction.from(Buffer.from(buildRes.data.transaction, 'base64'))
)

// Step 4: 回调确认（状态 pending，等服务器审核）
await fetch(`${API}/api/vault-mlp/redeem/confirm`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ walletAddress, signature, mlpAmount: 50, mlpPrice: buildRes.data.mlpPrice }),
})

// 取消赎回（audit=false，退回冻结 MXLP）
await fetch(`${API}/api/vault-mlp/redeem/cancel`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ walletAddress }),
})
```

---

## 十四、前端已实现接口总览

### ✅ 已对接（serverWalletService.ts）

| 接口 | 说明 |
|------|------|
| `POST /api/solana-wallet/create` | 创建 Solana 钱包 |
| `GET /api/solana-wallet/check` | 检查 Solana 钱包 |
| `POST /api/tron-wallet/create` | 创建 TRON 钱包 |
| `GET /api/tron-wallet/check` | 检查 TRON 钱包 |
| `POST /api/server-wallet/create` | 创建 EVM 钱包（ETH/ARB/BSC/Base/Polygon） |
| `GET /api/server-wallet/check` | 检查 EVM 钱包 |

### ✅ 已对接（WithdrawModal.tsx）

| 接口 | 说明 |
|------|------|
| `GET /api/solana-wallet/balance` | 查询 USDC 余额（出金弹窗） |
| `POST /api/solana-wallet/transfer` | Solana 链上直接转账 USDC/USDT |
| `POST /api/solana-wallet-bridge/withdraw` | 跨链出金到 ETH/BSC/ARB/Base/TRON |

### ✅ 已对接（TransferCryptoDialog/index.tsx）

| 接口 | 说明 |
|------|------|
| 通过 `useServerWallet` hook → 各链 create/check | 充值地址展示 |
| Cobo 充值系列（另一套 API） | Cobo 充值路径 |

### ❌ 未对接（后端有接口，前端尚未调用）

| 接口 | 优先级 | 建议 |
|------|--------|------|
| `GET /api/solana-wallet-bridge/quote` | 🔴 高 | 出金确认前展示报价/手续费 |
| `GET /api/solana-wallet-bridge/task/:taskId` | 🔴 高 | TRON 出金后轮询状态 |
| `GET /api/fund-flow/history` | 🔴 高 | 流水记录页面 |
| `GET /api/fund-flow/summary` | 🔴 高 | 账户余额汇总 |
| `POST /api/swap/build-tx` | 🔴 高 | 一次请求拿报价 + 未签名交易，前端签名广播，支持 `provider=jupiter`（默认）/`lifi`，支持 `toAddress` |
| `GET/POST /api/swap/quote` | 🟡 中 | 出金/入金前询价（展示预期到账 + 费用），支持 `provider` 参数 |
| `GET /api/fund-flow/withdraw-estimate` | 🟡 中 | 出金手续费预估 |
| `GET /api/fund-flow/deposit-estimate` | 🟡 中 | 入金网络费动态预估（Solana RPC，含 ATA 检测） |
| `POST /api/verify/send-otp` | 🟡 中 | 出金 OTP 安全验证 |
| `POST /api/verify/confirm-otp` | 🟡 中 | OTP 确认 |
| `GET /api/trade-payment/paymentApi/channel/orderPageList` | 🟡 中 | 管理后台通道订单列表（Swap + Bridge 合并） |
| `GET /api/trade-payment/paymentApi/deposit/depositDetailList` | 🟡 中 | 管理后台入金明细（含路由/通道/Gas） |
| `GET /api/trade-payment/paymentApi/withdrawl/withdrawalDetailList` | 🟡 中 | 管理后台出金明细（含路由/通道/Gas） |
| `GET /api/trade-payment/paymentApi/pendingBridge/userList` | 🟡 中 | 管理后台待跨链交易用户维度列表 |
| `GET /api/trade-payment/paymentApi/pendingBridge/summary` | 🟡 中 | 管理后台待跨链交易链+币种聚合 |
| `GET /api/trade-payment/paymentApi/stats/overview` | 🟡 中 | 管理后台出入金统计总览（KPI+时序+分布） |
| `GET /api/trade-payment/paymentApi/swapBridge/orderList` | 🟡 中 | 管理后台跨链+Swap 交易明细统一列表 |
| `GET /api/trade-payment/paymentApi/tokenConfig/list` | 🟡 中 | 管理后台出入金币种配置列表 |
| `GET /api/trade-payment/paymentApi/tokenConfig/detail` | 🟡 中 | 管理后台币种配置详情（编辑回显） |
| `POST /api/trade-payment/paymentApi/tokenConfig/save` | 🟡 中 | 管理后台新增币种配置 |
| `POST /api/trade-payment/paymentApi/tokenConfig/update` | 🟡 中 | 管理后台更新币种配置 |
| `POST /api/trade-payment/paymentApi/tokenConfig/updateStatus` | 🟡 中 | 管理后台开关入金/出金状态 |
| `GET /api/deposit-monitor/history/:address` | 🟢 低 | 充值记录历史 |
| `GET /api/deposit-monitor/pending-bridges` | 🟢 低 | 等待中桥接状态 |
| `GET /api/debridge-bridge/chains` | 🟡 中 | 动态获取支持链列表 |

---

## 完整测试结果汇总

**测试时间**：2026-03-30 | **Base URL**：`https://api.mulletfinance.xyz` | **Admin API Key**：`<ADMIN_API_KEY>`

| # | Method | 接口路径 | HTTP | 说明 |
|---|--------|----------|------|------|
| 1 | GET | `/` | 200 ✅ | 系统正常 |
| 2 | GET | `/api/fund-flow/history` | 200 ✅ | 返回空列表 |
| 3 | GET | `/api/fund-flow/summary` | 200 ✅ | 返回空汇总 |
| 4 | GET | `/api/fund-flow/deposit/:id` | 404 ✅ | 不存在时正确返回 Deposit not found |
| 5 | GET | `/api/fund-flow/withdrawal/:id` | 404 ✅ | 不存在时正确返回 Withdrawal not found |
| 6 | GET | `/api/fund-flow/withdraw-estimate` | 200 ✅ | 返回费用估算 |
| 6b | GET | `/api/fund-flow/deposit-estimate` | 200 ✅ | 动态返回 Solana 入金网络费（含 ATA 租金检测） |
| 7 | GET | `/api/verify/withdraw-message` | 200 ✅ | 返回出金签名消息模板（含 timestamp，5分钟有效） |
| 8 | POST | `/api/verify/wallet-sign` | 400 ✅ | 缺少参数返回 400（无需 Bearer token） |
| 9 | POST | `/api/verify/send-otp` | 200 ✅ | 正常发起 OTP，返回 otpId+expiresIn |
| 10 | POST | `/api/verify/confirm-otp` | 400 ✅ | 错误 code 返回 Invalid verification code |
| 11 | GET | `/api/verify/check-token` | 400 ✅ | 参数校验正常 |
| 11 | GET | `/api/trade-payment/paymentApi/deposit/depositOrderListPage` | 200 ✅ | 真实数据 total=140 |
| 12 | GET | `/api/trade-payment/paymentApi/deposit/getDepositOrderByOrderNo` | 200 ✅ | 正常（orderNo=DEP-1767062988-BWeLyCoK） |
| 13 | GET | `/api/trade-payment/paymentApi/deposit/depositDetailList` | 200 ✅ | 入金明细（路由+通道+Gas），total=140 |
| 14 | GET | `/api/trade-payment/paymentApi/withdrawl/withdrawalOrderApprovalList` | 200 ✅ | total=5，均为 WAIT 状态（userId=183565528，amount=100000 SOL_USDC） |
| 15 | GET | `/api/trade-payment/paymentApi/withdrawl/withdrawalOrderPageList` | 200 ✅ | 真实出金记录，total=27 |
| 16 | GET | `/api/trade-payment/paymentApi/withdrawl/withdrawalDetailList` | 200 ✅ | 出金明细（路由+通道+Gas），total=27 |
| 17 | POST | `/api/trade-payment/paymentApi/withdrawl/approval` | 400 ✅ | 无效 orderNo 返回 400（符合预期，未传真实待审批单号） |
| 18 | GET | `/api/trade-payment/paymentApi/channelConfig/list` | 200 ✅ | 返回 rango/lifi/jupiter/debridge 等多个通道商 |
| 19 | GET | `/api/trade-payment/paymentApi/channelConfig/detail` | 200 ✅ | lifi 通道详情正常（返回4-tab全字段） |
| 20 | POST | `/api/trade-payment/paymentApi/channelConfig/save` | 200 ✅ | 新建 test-channel-auto 成功（测试后已禁用） |
| 21 | POST | `/api/trade-payment/paymentApi/channelConfig/update` | 200 ✅ | 更新 sortOrder 成功 |
| 22 | POST | `/api/trade-payment/paymentApi/channelConfig/updateStatus` | 200 ✅ | 开关切换正常 |
| 23 | GET | `/api/trade-payment/paymentApi/channel/orderPageList` | 200 ✅ | Swap+Bridge 通道订单统一列表，total=504 |
| 24 | GET | `/api/trade-payment/paymentApi/pendingBridge/userList` | 200 ✅ | 待跨链用户维度列表，total=1 |
| 25 | GET | `/api/trade-payment/paymentApi/pendingBridge/summary` | 200 ✅ | 待跨链链+币种聚合（含 ETH/USDC 数据） |
| 26 | GET | `/api/trade-payment/paymentApi/stats/overview` | 200 ✅ | 出入金统计总览（今日 deposit=0，withdrawal=0） |
| 27 | GET | `/api/trade-payment/paymentApi/swapBridge/orderList` | 200 ✅ | 跨链+Swap 交易明细统一列表，total=41,717 |
| 28 | GET | `/api/trade-payment/paymentApi/tokenConfig/list` | 200 ✅ | 出入金币种配置列表正常 |
| 29 | GET | `/api/trade-payment/paymentApi/tokenConfig/detail` | 200 ✅ | id=1 SOL/USDC 详情正常 |
| 30 | POST | `/api/trade-payment/paymentApi/tokenConfig/save` | 200 ✅ | 新增 SOL/USDC 测试配置（测试后已删除） |
| 31 | POST | `/api/trade-payment/paymentApi/tokenConfig/update` | 200 ✅ | 更新币种配置正常 |
| 32 | POST | `/api/trade-payment/paymentApi/tokenConfig/updateStatus` | 200 ✅ | 开关入金/出金状态正常 |
| 33 | GET | `/api/trade-payment/paymentApi/channelTokenConfig/list` | 200 ✅ | 通道商链+币种配置列表（lifi 通道返回空列表） |
| 34 | POST | `/api/trade-payment/paymentApi/channelTokenConfig/save` | 200 ✅ | 新增 SOL/USDC 配置成功（测试后已删除 id=1） |
| 35 | POST | `/api/trade-payment/paymentApi/channelTokenConfig/update` | 200 ✅ | 更新链+币种配置正常 |
| 36 | POST | `/api/trade-payment/paymentApi/channelTokenConfig/delete` | 200 ✅ | 删除链+币种配置正常 |
| 37 | GET | `/api/trade-payment/paymentApi/assets/healthMonitor` | 200 ✅ | 资产健康监控仪表盘：riskStatus=safe，lpNetAssets≈10.1T USDC，hotWalletAssets=100,319,194 |
| 38 | GET | `/api/trade-payment/paymentApi/assets/lpMonitor` | 200 ✅ | LP 池监控仪表盘，lpTotalAssets≈10.1T USDC |
| 39 | GET | `/api/trade-payment/paymentApi/reconciliation/summary` | 200 ✅ | 对账KPI：currentDifferenceAmount=1,683,559,420,000，pendingBatchCount=12 |
| 40 | GET | `/api/trade-payment/paymentApi/reconciliation/batchList` | 200 ✅ | 对账批次分页列表，total=12 |
| 41 | GET | `/api/trade-payment/paymentApi/user/assetSummary` | 200 ✅ | 用户资产卡片（链上余额/保证金/PnL），userId=114316641 |
| 42 | GET | `/api/trade-payment/paymentApi/user/transactionList` | 200 ✅ | 用户交易明细，total=0（userId=114316641 无交易记录） |
| 43 | GET | `/api/deposit-monitor/history/:address` | 200 ✅ | 空历史 |
| 44 | GET | `/api/deposit-monitor/check/:chain/:address` | 200 ✅ | 正常 |
| 45 | GET | `/api/deposit-monitor/pending-bridges` | 200 ✅ | 空列表 |
| 46 | POST | `/api/deposit-monitor/scan` | 200 ✅ | 正常 |
| 47 | POST | `/api/solana-wallet/create` | 401 ✅ | 需 Bearer token |
| 48 | GET | `/api/solana-wallet` | 401 ✅ | 需 Bearer token |
| 49 | GET | `/api/solana-wallet/check` | 401 ✅ | 需 Bearer token |
| 50 | GET | `/api/solana-wallet/balance?address=` | 200 ✅ | 公开查询链上余额（?address= 无需认证） |
| 50b | GET | `/api/solana-wallet/balance` | 401 ✅ | 无 address 参数时需 Bearer token（查询自己钱包） |
| 51 | POST | `/api/solana-wallet/deposit` | 401 ✅ | 需 Bearer token |
| 52 | POST | `/api/solana-wallet/withdraw` | 401 ✅ | 需 Bearer token |
| 53 | POST | `/api/solana-wallet/transfer` | 401 ✅ | 需 Bearer token |
| 54 | GET | `/api/solana-wallet-bridge/quote` | 200 ✅ | 真实 deBridge 报价 |
| 55 | GET | `/api/solana-wallet-bridge/task/:taskId` | 404 ✅ | 不存在返回正确 404 |
| 56 | POST | `/api/solana-wallet-bridge/withdraw` | 401 ✅ | 需 Bearer token |
| 57 | POST | `/api/tron-wallet/create` | 401 ✅ | 需 Bearer token |
| 58 | GET | `/api/tron-wallet/check` | 401 ✅ | 需 Bearer token |
| 59 | POST | `/api/tron-transaction/sign` | 401 ✅ | 需 Bearer token |
| 60 | POST | `/api/tron-transaction/sponsor-and-sign` | 401 ✅ | 需 Bearer token |
| 61 | POST | `/api/server-wallet/create` | 401 ✅ | 需 Bearer token |
| 62 | GET | `/api/server-wallet/check` | 401 ✅ | 需 Bearer token |
| 63 | GET | `/api/debridge-bridge/chains` | 200 ✅ | 6 条链配置（ETH/TRON/BSC/ARB/BASE/SOL） |
| 63b | POST | `/api/debridge-bridge/estimate` | 200 ✅ | 跨链手续费估算（feePercentage/estimatedReceiveAmount） |
| 63c | GET | `/api/debridge-bridge/status/:orderId` | 200 ✅ | 未知订单返回 {localStatus:null, debridgeStatus:null} |
| 64 | GET | `/api/swap/order/:orderId` | 404 ✅ | 正确 404 响应 |
| 65 | GET | `/api/swap/quote` | 200 ✅ | Swap 询价（支持 `provider=jupiter`/`lifi`） |
| 66 | POST | `/api/swap/quote` | 200 ✅ | Swap 询价 Body 版，额外支持 `toAddress`（Jupiter） |
| 67 | POST | `/api/swap/build-tx` | 200 ✅ | 询价 + 构建未签名交易，默认 Jupiter，支持 `toAddress` |

**总计：70 个接口，全部响应行为正常** ✅

> **更新说明（2026-03-30 重新测试）**：
> - #4/#5 fund-flow 单条记录：404 ✅（非 200，不存在时正确响应）
> - #7 wallet-sign：无需 Bearer token，400 = 缺少必填参数
> - #8 send-otp：200 ✅（OTP 正常入库，非 400）
> - #9 confirm-otp：400 ✅（错误 code 验证失败，符合预期）
> - #50 solana-wallet/balance：`?address=` 公开访问 200 ✅（无需认证，已修复部署）
> - #14 withdrawalOrderApprovalList：已有真实数据 total=5，均为 WAIT 状态（非空列表）
> - #17 approval：使用假 orderNo 测试，400 符合预期（旧文档标注 200 有误）
> - #37 assets/healthMonitor：riskStatus=safe，lpNetAssets≈10.1T USDC
> - #39 reconciliation/summary：currentDifferenceAmount=1,683,559,420,000
> - 新增 #63b deBridge estimate、#63c status 测试结果
> - **Admin API Key** 已更新为生产 key（来源：`mpx-trade` Java 服务 `application-dev.yml` → `cobo.backend.api-key`）

---

## 错误码列表

| HTTP | 说明 |
|------|------|
| 200 | 成功 |
| 400 | 请求参数错误，见 `error` 字段 |
| 401 | 未认证或 token 失效 |
| 403 | 无权限 |
| 404 | 资源不存在 |
| 500 | 服务器内部错误 |

**通用错误体**：
```json
{ "error": "Missing or invalid authorization header" }
```

**业务错误体**：
```json
{ "success": false, "code": 404, "msg": "Swap 订单不存在" }
```

---

## 前端对接快速参考

### 1. Privy 认证
```typescript
import { getAccessToken } from '@privy-io/react-auth'
import { API_BASE_URL } from '@/constants/api'  // "https://api.mulletfinance.xyz"

const token = await getAccessToken()
const res = await fetch(`${API_BASE_URL}/api/solana-wallet/balance`, {
  headers: { 'Authorization': `Bearer ${token}` }
})
```

### 2. 跨链出金费用估算（建议优先对接）

**用途**：用户输入出金金额时，调用此接口展示到账金额、手续费、预计时间，无需认证。

```typescript
// 出金费用预估（SOL → ETH，用户输入 $10 USDC）
const estimate = await fetch(`${API_BASE_URL}/api/debridge-bridge/estimate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    sourceChain: 'SOL',          // 固定：用户的 Solana 钱包
    sourceToken: 'USDC',
    sourceAmount: '10000000',    // 最小单位，USDC 6 位小数
    destinationChain: 'ETH',     // 用户选择的目标链
    destinationToken: 'USDC',    // 用户选择的目标币种
  })
}).then(r => r.json())

// estimate.data 示例：
// {
//   estimatedFee:           "7999",      // 手续费（最小单位）
//   estimatedReceiveAmount: "9992001",   // 到账金额（最小单位）
//   feePercentage:          0.07,        // 费率 %
//   estimatedFeeUSD:        "0.01",      // 手续费 USD 展示
//   estimatedReceiveUSD:    "9.99",      // 到账金额 USD 展示
//   estimatedTimeMinutes:   1            // 预计时间（分钟）
// }

const { estimatedReceiveUSD, estimatedFeeUSD, estimatedTimeMinutes } = estimate.data
// UI 展示：到账 $9.99，手续费 $0.01，约 1 分钟
```

---

### 3. 获取出金报价 deBridge（详细 quote，建议次级对接）
```typescript
const quote = await fetch(
  `${API_BASE_URL}/api/solana-wallet-bridge/quote?` +
  `targetChain=Ethereum&targetToken=USDC&amount=${amountInMinUnits}&destinationAddress=${addr}`
).then(r => r.json())

// 到账金额（最小单位）
const destAmount = quote.quote.estimation.dstChainTokenOut.recommendedAmount
// 到账延迟（秒）
const delay = quote.quote.order.approximateFulfillmentDelay
```

### 4. TRON 出金状态轮询（建议对接）
```typescript
const result = await fetch(`${API_BASE_URL}/api/solana-wallet-bridge/withdraw`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ tradeAccountId, targetChain: 'Tron', targetToken: 'USDT', destinationAddress, amount })
}).then(r => r.json())

if (result.taskId) {
  // TRON 两跳桥接，启动轮询
  const poll = setInterval(async () => {
    const status = await fetch(`${API_BASE_URL}/api/solana-wallet-bridge/task/${result.taskId}`).then(r => r.json())
    if (status.status === 'completed') { clearInterval(poll); /* 成功处理 */ }
    if (status.status === 'failed')    { clearInterval(poll); /* 失败处理 */ }
  }, 5000)
}
```
