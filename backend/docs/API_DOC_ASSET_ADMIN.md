# Mullet 资产管理后台 API 对接文档

> **模块**：资产统计 · 渠道配置/订单 · 归集管理 · Gas 监控/消耗/对账 · 热钱包监控 · 入金补单 · 待上账明细 · MUSD 管理
> **生产 Base URL**：`https://manager.mullet.top`
> **测试 Base URL**：`https://manager-test.mullet.top`
> **接口前缀**：`/api/trade-payment/paymentApi`
> **文档版本**：v4.4.1（2026-08-24 回归补充）

---

## 一、接入说明

### 1.1 鉴权

| 调用方式 | 鉴权要求 |
|----------|----------|
| 经管理网关（推荐）：`manager.mullet.top` / `manager-test.mullet.top` | 网关自动注入 `X-API-Key` 与 `User-Agent`，调用方无需携带任何头 |
| 直连 Worker 域：`api.mulletfinance.xyz` / `api-test.mulletfinance.xyz` | 必须自带 `X-API-Key: <ADMIN_API_KEY>` 和常规 `User-Agent`（无 UA 的脚本请求会被 403 拦截） |

人工 Gas 补水（[3.4](#34-post-gasmonitortopup)）在此基础上额外要求 `X-Operator-Token` 与 `X-Idempotency-Key`，网关不会自动注入。

**curl 示例**：

```bash
# 经网关（推荐）
curl "https://manager-test.mullet.top/api/trade-payment/paymentApi/hotWalletMonitor/list"

# 直连 Worker
curl -H "X-API-Key: <ADMIN_API_KEY>" -H "User-Agent: Mozilla/5.0" \
     "https://api-test.mulletfinance.xyz/api/trade-payment/paymentApi/hotWalletMonitor/list"
```

### 1.2 通用约定

- **金额**：资金统计、流水和导出接口返回人类可读小数字符串（多数 4 位小数），避免大额 `number` 精度损失；仅存量 [5.1 热钱包实时监控](#51-get-hotwalletmonitorlist) 的 `totalBalance/tokens[].balance` 保留 `number` 兼容旧前端。仅 [7.5 manual-credit](#75-post-musdmanual-credit) 的入参 `amount` 为 6 位微单位整数字符串（`"21400000"` = 21.4）。
- **时间戳**：毫秒 `number`。
- **分页**：`current`（默认 1）、`pageSize`（默认 20，最大 100）；列表接口也接受 `size` 作为 `pageSize` 兼容别名；返回 `{ records, total, current, pageSize, pages }`。
- **链网络 `chainId`**：`SOL` / `ETH` / `BSC` / `TRON`（部分接口兼容 `BSC_BNB`、`Solana`/`Ethereum`/`Tron` 别名，见各接口说明）。
- **统计日切**：v4.4 接口中的 `today`、`byDay`、按日额度/上限和日期聚合统一使用 UTC 自然日，覆盖 `/gas/spend`、`/gas/sponsorship/quota`、`/gas/monitor` 自动补水上限、`/collection/confirmedSummary` 以及 `/assets/stat` 每日快照/趋势；Gas 响应显式返回 `timeZone="UTC"`。如需北京时间自然日，调用支持区间参数的接口时传入明确的 `startTime/endTime`；修改顶层 `today` 语义属于新契约变更。
- **统一返回**：成功 `{ "success": true, "data": ... }`；失败 `{ "success": false, "code": <int>, "msg": <string> }`。

### 1.3 错误码

| code | 含义 |
|------|------|
| 400 | 参数缺失/非法 |
| 401 | 缺少或错误的 `X-API-Key` / 操作员 token |
| 404 | 记录不存在 |
| 409 | 冲突：已发币未完成、累计中不可单独补发、原交易非失败终态等（防重复资金操作，见各接口） |
| 429 | 同一对象的资金操作进行中（并发锁），稍后重试 |
| 500 | 服务端错误 |
| 503 | 依赖服务未配置 |

---

## 渠道配置与订单 API

> 以下接口是管理端渠道配置、渠道币种配置、渠道资产和渠道订单页面使用的接口。
> 渠道余额/订单数据来自 D1；不会触发链上转账、兑换或补水。

### GET /channelConfig/list

**请求参数**（均可选）：`channelId`、`channelName`（模糊）、`channelType`、`isActive`（`1`/`0` 或 `true`/`false）。

**返回**：`data` 为渠道配置数组。每项包含 `id`、`channelId`、`channelName`、`channelType`、`sortOrder`、
`integrationMode`、`officialUrl`、`feeType`、`feeRate`、`markupEnabled`、`markupType`、`markupValue`、
`slippageMode`、`slippageValue`、`supportsAtomic`、`supportsAutoRefund`、`supportsManualRecovery`、
`orderValiditySeconds`、`timeoutCancelSeconds`、`minAmount`、`maxAmount`、`isActive`、`configJson`、`createdAt`、`updatedAt`。
敏感的 `apiKey` 由后端按当前数据库字段返回时应由前端脱敏展示，不得写入日志。

```json
{ "success": true, "data": [
  { "id": 1, "channelId": "jupiter", "channelName": "Jupiter",
    "channelType": "swap", "sortOrder": 1, "integrationMode": "api",
    "feeType": "rate", "feeRate": "0.003", "markupEnabled": false,
    "markupType": null, "markupValue": "0", "isActive": true,
    "minAmount": "0", "maxAmount": "0", "createdAt": 1767065966000,
    "updatedAt": 1767065966000 }
] }
```

### GET /channelConfig/detail

**请求参数**：`channelId`（必填）。

**返回**：`data` 为单个渠道配置对象，字段同 `/channelConfig/list`；缺少参数返回 400，渠道不存在返回 404。

### GET /channelTokenConfig/list

**请求参数**：`channelId`（必填）、`chainId`（可选，精确筛选）。

**返回**：`data` 为币种配置数组：

```json
{ "success": true, "data": [
  { "id": 11, "channelId": "jupiter", "chainId": "SOL", "tokenSymbol": "USDC",
    "contractAddress": "", "contractDecimals": 6, "minDepositAmount": "5",
    "buyEnabled": true, "sellEnabled": true, "createdAt": 1767065966000,
    "updatedAt": 1767065966000 }
] }
```

### GET /channel/assets

**请求参数**：`channelId`、`channelName`、`channelType`、`isActive`（筛选）；`current`、`pageSize`（分页）。

**返回**：`data.records[]` 为渠道配置对象，并附加 `tokens[]`；`tokens[]` 字段为
`id`、`channelId`、`chainId`、`tokenSymbol`、`contractAddress`、`contractDecimals`、`minDepositAmount`、
`buyEnabled`、`sellEnabled`、`createdAt`、`updatedAt`。

```json
{ "success": true, "data": { "records": [
  { "channelId": "jupiter", "channelName": "Jupiter", "channelType": "swap",
    "isActive": true, "minAmount": "0", "maxAmount": "0",
    "tokens": [ { "chainId": "SOL", "tokenSymbol": "USDC", "minDepositAmount": "5",
      "buyEnabled": true, "sellEnabled": true } ] }
], "total": 1, "current": 1, "pageSize": 20, "pages": 1 } }
```

### GET /channel/orderPageList

**请求参数**（均可选）：`ioOrderId`、`channelOrderId`、`channel`、`type`（`deposit`/`withdrawal`）、
`fromAddress`、`toAddress`、`fromChain`、`fromToken`、`toChain`、`toToken`、`status`（`completed`/`failed`/`exception`）、
`timeField`（`createdAt`/`updatedAt`）、`startTime`、`endTime`（ms）、`current`、`pageSize`。

**返回**：`data.records[]` 为 Swap/Bridge 统一订单结构，包含 `kind`（`swap`/`bridge`）、订单 ID、渠道、
入出金方向、源/目标链币种、金额、状态、txHash、创建/更新时间等原始字段；分页字段为
`total`、`current`、`pageSize`、`pages`、`hasMore`。由于 Swap 与 Bridge 字段不同，前端应以实际返回字段和 `kind` 判断展示列。

### 渠道配置写接口

| 接口 | 请求体必填 | 成功返回 | 资金副作用 |
|------|------------|----------|------------|
| `POST /channelConfig/save` | `channelId`、`channelName`、`channelType` | `{ "data": { "channelId" } }` | 无 |
| `POST /channelConfig/update` | `channelId`，其他字段可选 | `{ "data": { "channelId" } }` | 无 |
| `POST /channelConfig/updateStatus` | `channelId`、`isActive` | `{ "data": { "channelId", "isActive" } }` | 无 |
| `POST /channelTokenConfig/save` | `channelId`、`chainId`、`tokenSymbol` | `{ "data": { "channelId", "chainId", "tokenSymbol" } }` | 无 |
| `POST /channelTokenConfig/update` | `id`，其他字段可选 | `{ "data": { "id" } }` | 无 |
| `POST /channelTokenConfig/delete` | `id` | `{ "data": { "id" } }` | 无 |

`channelConfig/save/update` 的可选字段包括 `sortOrder`、`integrationMode`、`officialUrl`、`apiKey`、
`feeType`、`feeRate`、`markupEnabled`、`markupType`、`markupValue`、`slippageMode`、`slippageValue`、
`supportsAtomic`、`supportsAutoRefund`、`supportsManualRecovery`、`orderValiditySeconds`、
`timeoutCancelSeconds`、`minAmount`、`maxAmount`、`configJson`。

---

## 二、资产统计 API

### 2.1 GET /assets/stat

**资产统计总账**：Safeheron 真实 U 储备、用户充值地址链上待归集余额、MUSD 用户负债与储备覆盖率。无参数。

数据源均为实时真实数据：Safeheron Vault 余额、链上批量余额查询、MUSD mint 链上持有人枚举。`data.dataSources.channelBackend.available` 恒为 `false`（系统当前没有法币渠道后台余额的对接，渠道配置 API 只提供渠道配置/订单数据，不代表渠道余额已经接入）。14 日趋势来自每日快照，历史不足 14 日时只返回已有天数。

**返回结构（节选）**：

```json
{
  "success": true,
  "data": {
    "summary": {
      "realUReserve": "2526000.0000",
      "realUReserveBreakdown": { "collection": "1842000.0000", "withdrawalHot": "684000.0000", "channelBackend": "0.0000" },
      "userMusdLiability": "3180000.0000",
      "pendingCollection": "106040.0000",
      "reserveCoverageRate": "79.43%",
      "assetTotal": "6360040.0000",
      "runningTaskCount": 2,
      "pendingCollectionAlertThreshold": "40000.0000",
      "pendingCollectionAlertThresholdSource": "environment"
    },
    "wallets": [
      {
        "group": "collection", "groupName": "归集钱包",
        "walletId": "...",
        "walletName": "Safeheron 归集钱包",
        "note": "用户充值资产归集",
        "custody": "Safeheron MPC",
        "address": "...",
        "balances": [{ "chainId": "TRON", "token": "USDT", "balance": "1842000.00000000", "source": "safeheron" }],
        "totalUsd": "2526000.0000",
        "error": null
      }
    ],
    "pendingCollection": {
      "total": "106040.0000",
      "addressCount": 182,
      "assets": [{ "chainId": "TRON", "token": "USDT", "amount": "51540.0000", "addressCount": 120 }]
    },
    "musd": { "userLiability": "3180000.0000", "holderCount": 48, "unattributedHolderCount": 0 },
    "distribution": [ { "category": "real_u_reserve", "chainId": "TRON", "token": "USDT", "amountUsd": "1842000.0000", "source": "safeheron" } ],
    "trend": { "available": true, "days": 14, "records": [ { "date": "2026-08-19", "realUReserve": "...", "pendingCollection": "...", "userMusdLiability": "...", "reserveCoverageRate": "..." } ] },
    "dataSources": {
      "safeheron": { "available": true, "walletCount": 2 },
      "userDepositOnchain": { "available": true, "addressCount": 182 },
      "musdOnchain": { "available": true },
      "channelBackend": { "available": false, "reason": "No channel balance adapter is configured" }
    },
    "timeZone": "UTC",
    "updatedAt": 1767065966000
  }
}
```

`wallets[].group` 仅有 `collection`（归集钱包）与 `withdrawal`（出金钱包）；展示统一使用后端返回的 `groupName`，不要在前端重复维护英文映射。

`summary.pendingCollectionAlertThreshold` 为待归集 USD 告警阈值，固定 4 位小数字符串。它由 Worker 运维变量 `PENDING_COLLECTION_ALERT_THRESHOLD_USD` 下发，默认 `40000.0000`；修改变量即可调整，无需修改业务代码。`pendingCollectionAlertThresholdSource` 为 `environment` 或 `default`，非法配置会安全回退默认值。

### 2.2 GET /assets/stat/export

资产统计 CSV 导出（`text/csv` 附件，只读）。`type` 参数二选一：

| type | 内容 | CSV 列 |
|------|------|--------|
| `trend`（默认） | 逐日资产趋势 | `date,realUReserve,pendingCollection,userMusdLiability,reserveCoverageRate` |
| `wallets` | 钱包资产明细（Safeheron 实时余额，逐币种一行，与 2.1 `wallets[]` 同口径） | `group,groupName,walletName,note,custody,address,chainId,token,balance,walletTotalUsd,error` |

### 2.3 GET /assets/stat/walletDetail

钱包实时余额钻取。`walletId` 或 `address` 至少传一个；返回字段与 2.1 `wallets[]` 一致并附 `updatedAt`。不存在返回 404。

---

## 三、Gas API

### 3.1 GET /gas/monitor

**Gas 实时监控**：Safeheron Gas Wallet、Activation Gas Wallet、Safeheron Gas Service、CatFee、Privy Gas Sponsorship、TronSave 的账户余额与状态。无参数，只读（不触发补水）。TronSave 当前 D1 规则为 disabled，未配置生产充值地址/白名单，不参与自动补水。

**返回结构（节选）**：

| 字段 | 说明 |
|------|------|
| `accounts[]` | 各账户实时余额/额度/状态；无余额读取适配器的账户（如 TronSave）保留行并返回原因 |
| `rules.records` | P1/P2 预警规则列表 |
| `alerts.records` | 告警记录（Lark 推送历史） |
| `topups.records` | 补水记录（自动 + 人工） |
| `autoTopup.global` | 全局自动补水开关当前值 |
| `autoTopup.globalMutable` / `globalManagedBy` | 恒为 `false` / `environment`；全局开关是运维环境配置，管理端只读 |
| `autoTopup.accounts[]` | per-account 自动补水配置，字段见下表 |
| `balanceSnapshot` | 外部余额快照元数据：`updatedAt/ageMs/cacheStatus/freshForSeconds` |

`autoTopup.accounts[]` 字段：

| 字段 | 说明 |
|------|------|
| `accountKey` / `coinKey` | 账户键（支持 `catfee`/`tronsave`，当前 `tronsave` 已禁用）/ 币种（当前 `TRX`） |
| `override` | 管理端显式开关；`null` = 未设置过，跟随 `global` |
| `topupAmount` | 单次固定补水量；无「补至目标值」时按此量补 |
| `autoTopupThreshold` | 触发阈值：目标账户余额低于该值才自动补水；`null` = 系统默认 |
| `autoTopupTarget` | 补至目标值：单次补水量 = 目标值 − 目标当前余额（优先级高于 `topupAmount`） |
| `autoTopupMaxOnce` | 单次补水上限；`null` = 不封顶 |
| `autoTopupMaxDay` | 单日自动补水累计上限（UTC 日），超限当轮跳过并告警；`null` = 不限 |

> Activation Gas Wallet 无自动补水巡检，只能通过 [3.4 人工补水](#34-post-gasmonitortopup) 操作；`autoTopup.accounts` 不会出现 `activation` 行。

`accounts[]` 同时返回 `accountKey/accountName/ruleMutable/managedBy/refillable/autoTopupSupported/autoTopupEnabled/targetBalance/refillThreshold/fundFromAccountKey/fundFromAccountName/fundFromBalance/avgDailySpend7d/avgDailySpend7dCurrency/avgDailySpend7dUsd`，前端不得再硬编码规则入口、可补水账户或资金来源。`managedBy="rule"` 表示使用通用规则接口，`managedBy="sponsorship-quota"` 表示使用 Privy 额度接口且 `ruleMutable=false`。近 7 日涉及多种原生币时 `avgDailySpend7d=null`，统一用 USD；任一原生币取价失败时 `avgDailySpend7dUsd=null`。

Privy Gas Sponsorship 行额外返回 `{ quotaAmount, spendToday, quotaRemaining, timeZone:"UTC" }`。`spendToday` 与 [3.7 `/gas/sponsorship/quota`](#37-get-gassponsorshipquota) 调用同一个统计函数、读取同一 D1 数据源，均按 UTC 自然日计算，因此同一时点口径一致。

外部余额读取采用并发查询，单个来源最长等待 1.8 秒；结果使用 30 秒新鲜快照。30 秒后、5 分钟内的旧快照会先返回并在后台刷新（`cacheStatus="stale"`），避免单个供应商延迟拖垮整页。首次无缓存为 `miss`，30 秒内复用为 `fresh`。页面应使用 `balanceSnapshot.updatedAt` 标注余额数据截至时间；账户级错误仍通过对应 `accounts[].error` 和 `dataSources` 返回。

实时接口只内嵌最近 20 条告警/补水记录（含 `limit/hasMore`）。完整历史使用：

- `GET /gas/monitor/alerts`：支持 `accountKey/coinKey/level/status/startTime/endTime/current/pageSize|size`；`status` 仅支持 `active`（告警中、`ongoing=true`）与 `recovered`（已恢复、`ongoing=false`），非法值返回 400 `INVALID_ALERT_STATUS`；响应同时返回 `statusOptions`；
- `GET /gas/monitor/topups`：支持 `accountKey/coinKey/method/operator/startTime/endTime/current/pageSize|size`。

两张历史表均返回筛选后全集汇总，而不是当前页自加：

| 接口 | `data.summary` 字段 | null / 口径规则 |
|------|----------------------|-----------------|
| `/gas/monitor/alerts` | `activeCount`、`p1Count`、`p2Count`、`totalDurationMinutes`、`ongoingIncluded` | `ongoingIncluded=true`；未恢复告警按 `当前时刻-triggeredAt` 计入总时长 |
| `/gas/monitor/topups` | `totalByCoin[]{coinKey,amount,amountUsd}`、`autoCount`、`manualCount` | 金额按币种分别合计；非零币种取价失败时对应 `amountUsd=null`，不返回部分合计或伪装成 0 |

### 3.2 POST /gas/monitor/rule/save

保存 P1/P2 预警规则（不触发资金操作）。

```json
{
  "accountKey": "safeheron-gas-wallet",
  "accountName": "Safeheron Gas Wallet",
  "provider": "Safeheron",
  "coinKey": "TRX",
  "p1Threshold": "800",  "p1Operator": "lte", "p1IntervalMinutes": 15,
  "p2Threshold": "1500", "p2Operator": "lte", "p2IntervalMinutes": 60,
  "responsible": "dev.liu@mullet",
  "enabled": true
}
```

`p1Operator`/`p2Operator` 支持 `lte`（余额 ≤ 阈值触发）与 `gte_percent`（额度使用率 ≥ 阈值触发；仅对提供额度百分比指标的服务方生效）。同一规则的 P1/P2 必须使用相同 operator；`lte` 要求 `P1 < P2`，`gte_percent` 要求有效正额度且 `0 < P2 < P1 <= 100`；提醒间隔必须为正整数。告警通道为 Lark，未恢复时按各自间隔重复提醒。

可选配置字段采用 PATCH 语义：不传保留原值，显式传 `null`/空串清除可空字段。`accountKey=privy-gas-sponsorship + coinKey=USD` 不接受本接口写入，返回 400 `PRIVY_RULE_MANAGED_BY_QUOTA`；Privy 额度和阈值统一使用 [3.8 `/gas/sponsorship/quota`](#38-post-gassponsorshipquota)。

### 3.3 POST /gas/monitor/auto-topup/save

**自动补水设置**。仅保存偏好，不立即执行补水，下一轮巡检生效。

**请求体**：

```json
{
  "accountKey": "catfee", "coinKey": "TRX", "autoTopupEnabled": true,
  "topupAmount": "10",
  "autoTopupThreshold": "50", "autoTopupTarget": "100",
  "autoTopupMaxOnce": "30", "autoTopupMaxDay": "200"
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `accountKey` | string | 是 | 只接受 `catfee` 或 `tronsave`；当前 `tronsave` 规则为 disabled，不应在管理端开启 |
| `coinKey` | string | 是 | 当前仅 `TRX` |
| `autoTopupEnabled` | boolean | 是 | `false` 时该账户永不自动补水，无论全局开关 |
| `topupAmount` | string\|null | 否 | 单次固定补水量 |
| `autoTopupThreshold` | string\|null | 否 | 触发阈值 |
| `autoTopupTarget` | string\|null | 否 | 补至目标值；须 > 触发阈值，否则 400 |
| `autoTopupMaxOnce` | string\|null | 否 | 单次上限 |
| `autoTopupMaxDay` | string\|null | 否 | 单日累计上限 |

可选参数语义：**不传 = 保留原值；传 `null`/空串 = 清除（回退系统默认）**；数值必须为正。

**返回**：`data` 为保存后的完整当前值：

```json
{ "success": true, "data": {
  "accountKey": "catfee", "coinKey": "TRX", "autoTopupEnabled": true,
  "topupAmount": "10", "autoTopupThreshold": "50", "autoTopupTarget": "100",
  "autoTopupMaxOnce": "30", "autoTopupMaxDay": "200"
} }
```

`enabled=false` 的 `gas_monitor_rules` 行会强制关闭自动补水，不会回退到全局 `GAS_WALLET_AUTO_TOPUP_ENABLED`。

### 3.4 POST /gas/monitor/topup

**人工 Gas 补水**。除共享管理鉴权外必须提供操作员 token。

**请求头**：

| Header | 必填 | 说明 |
|--------|------|------|
| `X-API-Key` | 直连时是 | 共享管理 key（网关自动注入） |
| `X-Operator-Token` | 是 | `operatorId:operatorKey`，按人分发 |
| `X-Idempotency-Key` | 是 | 本次操作唯一号（≤120 字符）；重试不会重复转账 |

**请求体**：

```json
{ "target": "activation", "coinKey": "TRX", "amount": "50", "note": "activation wallet replenishment" }
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `target` | 是 | `activation`：Safeheron Vault → Activation Gas Wallet；`catfee`：Gas Wallet → CatFee 充值地址；`tronsave`：Gas Wallet → TronSave 充值地址（当前禁用） |
| `coinKey` | 是 | 当前仅 `TRX` |
| `amount` | 是 | 正十进制 TRX 数量；余额不足拒绝 |
| `note` | 否 | 审计备注 |

收款地址/白名单由服务端配置，调用方不能自定义。成功响应含 `operator`、`txKey`、目标与审计方式。同一 `X-Idempotency-Key` 只允许重试完全相同的来源、目标、币种和金额；参数发生变化返回 409 `IDEMPOTENCY_CONFLICT`，不会复用旧交易。失败响应含稳定的 `errCode`、可展示 `msg` 与 `retryable`；错误码包括 `UNSUPPORTED_COIN`、`INVALID_AMOUNT`、`SOURCE_ACCOUNT_UNAVAILABLE`、`TARGET_NOT_CONFIGURED`、`WHITELIST_NOT_CONFIGURED`、`WHITELIST_NOT_APPROVED`、`TARGET_ADDRESS_REJECTED`、`INSUFFICIENT_BALANCE`、`IDEMPOTENCY_CONFLICT`、`PROVIDER_REQUEST_FAILED`、`AUDIT_WRITE_FAILED`。`INSUFFICIENT_BALANCE` 额外返回 `data={availableBalance,requestedAmount,currency}`。

### 3.5 GET /gas/spend

**Gas 消耗汇总**。范围参数二选一（`from`/`to` 优先）：

| 参数 | 说明 |
|------|------|
| `from` / `to` | 自定义日期区间（`YYYY-MM-DD`，含两端，最长 366 天） |
| `days` | 近 N 天（默认 30，最大 90） |
| `accountKey` | 精确钻取账户；`gas-wallet` 作为旧别名映射到 `safeheron-gas-wallet` |

**返回结构**：

```json
{
  "success": true,
  "data": {
    "range": { "since": 1786320000000, "until": 1787270399999, "from": "2026-08-10", "to": "2026-08-20", "days": 11 },
    "grandTotalUsd": "72.3457",
    "dailyAvgUsd": "6.5769",
    "nativeSharePercent": "17.1",
    "grandTotalPriced": true,
    "account": null,
    "ownWallet": {
      "total": null,
      "totalUsd": "12.34567890",
      "transactionCount": 12,
      "byChain": [{ "chainId": "SOL", "accountKey": "privy-gas-sponsorship", "gasCurrency": "SOL", "amount": "0.00080000", "amountUsd": "0.12000000", "txCount": 8 }],
      "byDay": [{ "date": "2026-08-19", "amountUsd": "0.12000000", "source": "privy-gas-sponsorship", "sources": ["privy-gas-sponsorship"], "nativeAmounts": [{ "currency": "SOL", "amount": "0.00080000" }], "txCount": 3 }],
      "detailAvailable": true
    },
    "byAccount": [{ "accountKey": "catfee", "accountName": "CatFee", "provider": "CatFee", "category": "consumption", "sharePercent": "41.47", "granularity": "daily_bill", "amount": null, "gasCurrency": "USD", "amountUsd": "30.0000", "txCount": null }],
    "serviceProvider": {
      "todayUsd": "11.0000",
      "rangeUsd": "60.0000",
      "fundingFlow": { "todayTrx": "10.0000", "todayUsd": "1.2000", "rangeTrx": "100.0000", "rangeUsd": "12.0000" },
      "today": { "privyGasSponsorshipUsd": "5.0000", "safeheronGasServiceUsd": "2.0000", "catfeeUsd": "4.0000", "tronsaveUsd": "0.0000", "gasWalletTopupTrx": "10.0000", "gasWalletTopupUsd": "1.2000" },
      "byDay": [
        { "date": "2026-08-19", "sources": { "privy-gas-sponsorship": "4.8000", "safeheron-gas-service": "2.0000", "catfee": "3.5000", "tronsave": "2.9000", "safeheron-gas-wallet": "1.2000" }, "privyGasSponsorshipUsd": "4.8000", "safeheronGasServiceUsd": "2.0000", "catfeeUsd": "3.5000", "tronsaveUsd": "2.9000", "gasWalletTopupTrx": "10.0000", "gasWalletUsd": "1.2000", "fundingFlowUsd": "1.2000", "totalUsd": "13.2000" }
      ],
      "detailAvailable": true,
      "note": "Safeheron Gas Service 支持 txKey 逐笔明细；其他服务方按可用能力提供日聚合"
    },
    "updatedAt": 1767065966000
  }
}
```

- `ownWallet`：自有钱包链上 confirmed 交易，逐笔可查（明细见 3.6）。`total` 已废弃并固定为 `null`，禁止把 SOL/ETH/BNB/TRX 原生数量直接相加；统一总计使用 `totalUsd`。
- `serviceProvider`：服务方按日汇总，`byDay` 为逐日历史（自 2026-08 起有数据）；Safeheron Gas Service 另可按 txKey 查 3.9 逐笔明细。
- `byAccount[]`：账户维度汇总，所有行均含 `category=consumption|funding` 与 `sharePercent`。占比分母由后端统一定义为「已完整定价的自有钱包消耗 + 服务方 consumption 消耗」；funding 行不参与且 `sharePercent=null`。任一非零自有钱包币种无法取价时无法保证完整分母，全部 consumption 行的 `sharePercent=null`。其余字段为 `accountKey/accountName/provider/granularity/amount/gasCurrency/amountUsd/txCount`，`granularity` 为 `transaction` 或 `daily_bill`。
- `ownWallet.byChain[]` 增 `accountKey/accountName/amountUsd`；`ownWallet.byDay[]` 为 `amountUsd + source/sources + nativeAmounts[]`，不再返回无单位的跨链 `amount`。混合账户日的 `source="multiple"`。
- `pricing={pricesUsd,updatedAt,method:"query_time_spot"}` 是本次响应统一现货快照，不是历史成交时价；服务商已给 USD 的账单不重复换算。所有日期边界统一 UTC（`timeZone="UTC"`）。
- 若任一非零原生币无法取价，对应 `amountUsd` 及 `ownWallet.totalUsd` 返回 `null`，并在 `ownWallet.unpricedCurrencies` 列出币种；不会把取价失败伪装成 0。

`serviceProvider` 的完整返回结构还包括：

```json
{
  "todayUsd": "11.0000", "rangeUsd": "60.0000",
  "rangeTotals": {
    "privyGasSponsorshipUsd": "20.0000", "safeheronGasServiceUsd": "10.0000",
    "catfeeUsd": "30.0000", "tronsaveUsd": "0.0000",
    "gasWalletTopupTrx": "100.0000", "gasWalletUsd": "12.0000"
  },
  "fundingFlow": {
    "todayTrx": "10.0000", "todayUsd": "1.2000",
    "rangeTrx": "100.0000", "rangeUsd": "12.0000"
  },
  "today": {
    "privyGasSponsorshipUsd": "5.0000", "safeheronGasServiceUsd": "2.0000",
    "catfeeUsd": "4.0000", "tronsaveUsd": "0.0000",
    "gasWalletTopupTrx": "10.0000", "gasWalletTopupUsd": "1.2000"
  },
  "sources": [
    { "key": "safeheron-gas-service", "name": "Safeheron Gas Service", "category": "consumption", "todayUsd": "2.0000", "rangeUsd": "10.0000", "detailAvailable": true },
    { "key": "safeheron-gas-wallet", "name": "Safeheron Gas Wallet", "category": "funding", "todayUsd": "1.2000", "rangeUsd": "12.0000", "quantity": "10.0000", "rangeQuantity": "100.0000", "currency": "TRX", "detailAvailable": true }
  ],
  "byDay": [
    { "date": "2026-08-21", "sources": { "privy-gas-sponsorship": "5.0000", "safeheron-gas-service": "2.0000", "catfee": "4.0000", "tronsave": "0.0000", "safeheron-gas-wallet": "1.2000" }, "privyGasSponsorshipUsd": "5.0000", "safeheronGasServiceUsd": "2.0000", "catfeeUsd": "4.0000", "tronsaveUsd": "0.0000", "gasWalletTopupTrx": "10.0000", "gasWalletUsd": "1.2000", "fundingFlowUsd": "1.2000", "totalUsd": "11.0000" }
  ],
  "detailAvailable": true,
  "note": "Safeheron Gas Service 支持 txKey 逐笔明细；Privy/CatFee/TronSave 按供应商能力提供日聚合；Gas Wallet 历史 USD 使用查询时 TRX 汇率估值。"
}
```

`todayUsd`、`rangeUsd` 与 `byDay[].totalUsd` 只累计实际 Gas 服务消耗。Gas Wallet 向 CatFee/TronSave 等服务账户的补水是资金调拨本金，通过 `fundingFlow`、`gasWalletTopupTrx/gasWalletUsd` 和 `category="funding"` 单列，不再重复计入 Gas 消耗总额。TRX 现货价不可用且补水数量非零时，对应 USD 字段返回 `null`，不会伪装成 0。

`serviceProvider.byDay[].sources` 是动态来源对象，key 与 `serviceProvider.sources[].key` 完全一致；新增服务商时前端直接按 key 取每天金额。现有固定字段名保留一个兼容期，但新代码应优先读取动态 `sources`。

`ownWallet.byChain[]` 字段为 `{ chainId, provider, accountKey, accountName, gasCurrency, amount, amountUsd, txCount }`；`amount` 为链原生单位。

顶层聚合字段契约：

| 字段 | 类型 | 说明 |
|------|------|------|
| `grandTotalUsd` | string\|null | 当前筛选区间的完整消耗总额；分母与 `byAccount[].sharePercent` 完全相同：自有钱包消耗 + 服务方 `category="consumption"`，排除 `funding` |
| `dailyAvgUsd` | string\|null | `grandTotalUsd / range.days`，4 位小数 |
| `nativeSharePercent` | string\|null | 自有钱包消耗占上述总额的百分数值字符串，不含 `%`，1 位小数 |
| `grandTotalPriced` | boolean | `true` 表示非零原生币全部取得价格；`false` 时 `grandTotalUsd/dailyAvgUsd/nativeSharePercent` 均为 `null`，绝不返回部分币种偏小合计 |
| `account` | object\|null | 未传 `accountKey` 为 `null`；钻取时见下表 |

`?accountKey=xxx` 时 `account` 的稳定字段：

| 字段 | 说明 |
|------|------|
| `accountKey` / `accountName` | 账户键 / 展示名 |
| `balance` / `coinKey` | 首选余额 / 对应币种；无法读取为 `null` |
| `balanceUsd` | 查询时点价格折 USD；价格不完整为 `null` |
| `balances[]` | 该账户全部余额 `{coinKey,balance,balanceUsd}` |
| `level` | 当前活动告警最高级别；无活动告警为 `null` |
| `lastCheckedAt` | 外部余额快照时间（ms） |

### 3.6 GET /gas/transactionList

**Gas 费交易明细分页列表**（自有钱包逐笔明细；「当天交易请求消费明细」按日钻取用 `startTime`/`endTime` 传该日 UTC 起止毫秒即可）。

**查询参数**（均可选）：

| 参数 | 说明 |
|------|------|
| `txHash` / `walletAddress` | 模糊搜索（地址同时匹配来源/目标） |
| `chainId` / `txType` / `status` | 精确筛选；`txType`：`open_position`/`close_position`/`transfer`/`deposit`/`withdrawal`/`collection`/`activation` |
| `accountKey` / `provider` | Gas 账户 / 服务商精确筛选 |
| `startTime` / `endTime` | 交易时间范围（ms，闭区间） |
| `current` / `pageSize` / `size` | 标准分页；`size` 是 `pageSize` 兼容别名 |

**返回字段（每条 records）**：`txId`、`txHash`、`fromAddress`、`toWallet`、`chainId`/`uiChain`、`provider`、`accountKey`/`accountName`、`txType`/`uiTxType`、`token`、`gasCurrency`、`gasAmount`（链原生单位）、`amountUsd`、`priceUsd`、`status`/`uiStatus`、`tradedAt`。`pricing` 给出本页统一查询时点价格快照；价格不可用时 USD 字段为 `null`。

`data.summary` 对筛选后全集聚合，结构为：

```json
{
  "totalNative": [
    { "gasCurrency": "SOL", "amount": "0.01000000" },
    { "gasCurrency": "TRX", "amount": "8.00000000" }
  ],
  "totalUsd": "3.4200",
  "failCount": 2
}
```

`totalNative` 必须按币种分组，禁止把不同原生币直接相加；任一非零币种取价失败时 `totalUsd=null`，不会返回部分合计或 `"0"`。`failCount` 统计 `packing_failed` 与 `confirmation_failed`。

### 3.7 GET /gas/sponsorship/quota

读取 Privy Gas Sponsorship 当日额度与使用率，无参数，不触发资金操作。

```json
{ "success": true, "data": {
  "quotaAmount": "200", "spendToday": "12.3400", "remaining": "187.6600",
  "usedPercent": "6.17", "p1Threshold": "90", "p2Threshold": "75",
  "enabled": true, "timeZone": "UTC", "updatedAt": 1767065966000
} }
```

额度未配置时 `quotaAmount`、`remaining`、`usedPercent` 为 `null`。

### 3.8 POST /gas/sponsorship/quota

保存监控用的 Privy 当日额度，不调用 Privy 资金接口。

**请求体**：

```json
{ "quotaAmount": "200", "p1Threshold": "90", "p2Threshold": "75", "enabled": true }
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `quotaAmount` | 是 | 正数十进制字符串 |
| `p1Threshold` | 否 | 使用率 P1 阈值，`0 < P2 < P1 <= 100` |
| `p2Threshold` | 否 | 使用率 P2 阈值，默认 75 |
| `enabled` | 否 | 默认 `true` |

**成功返回**：`{ "success": true, "data": { "quotaAmount", "p1Threshold", "p2Threshold", "enabled" } }`。未传 `p1Threshold`、`p2Threshold` 或 `enabled` 时保留已有值；首次创建分别使用 `90`、`75`、`true`。

### 3.9 GET /gas/service/transaction

查询 Safeheron Gas Service 逐笔扣费明细。

**请求参数**：`txKey`（必填，Safeheron Gas Service 交易的 customerRefId/txKey）。

**成功返回**：`data` 为 Safeheron Gas Service 原始交易明细。

**失败返回**统一为 `{ success:false, code, errCode, msg, retryable }`：缺少 txKey 返回 400 `INVALID_TX_KEY`；明确不存在返回 404 `NOT_FOUND`；Safeheron 拒绝或服务异常返回 502/503 `PROVIDER_REQUEST_FAILED`，是否可重试以 `retryable` 为准；未知内部错误返回 500 `INTERNAL_ERROR`。

### 3.10 GET /gas/reconciliation

读取每日 Gas 对账逐笔记录和运行汇总，只读。

**请求参数**：`date`（`YYYY-MM-DD`）、`provider`、`status`、`current`、`pageSize`（均可选）。

**返回结构**：

```json
{ "success": true, "data": {
  "records": [
    { "id": 1, "reconDate": "2026-08-21", "provider": "Safeheron Gas Service",
      "providerTxKey": "...", "txHash": "...", "chainId": "SOL", "gasCurrency": "SOL",
      "billAmount": "0.01", "onchainAmount": "0.0101", "fxRateUsd": "150",
      "billValueUsd": "1.5000", "onchainValueUsd": "1.5150", "differenceUsd": "0.0150",
      "status": "matched", "details": null, "reconciledAt": 1767065966000 }
  ],
  "runs": [
    { "id": 1, "reconDate": "2026-08-21", "provider": "Safeheron Gas Service",
      "recordCount": 10, "matchedCount": 9, "mismatchCount": 1,
      "billValueUsd": "20.0000", "onchainValueUsd": "20.0100", "differenceUsd": "0.0100",
      "status": "completed", "startedAt": 1767065966000, "completedAt": 1767065967000 }
  ],
  "total": 1, "current": 1, "pageSize": 20, "pages": 1
} }
```

---

## 四、归集管理 API

> 资产归集：将用户子钱包的 USDC/USDT 归集到平台金库。执行引擎为策略驱动（自动周期执行），手动归集/策略立即执行走同一执行器。

### 4.1 GET /collection/pendingList

**待归集列表**：链上实查口径——全量活跃存款地址 × 该链支持币种，逐一实查链上余额，仅返回余额 > 0 的行。实查结果按筛选条件缓存 60 秒（刷新/翻页复用同一快照）；`?refresh=1` 强制重扫；`data.scannedAt` 为快照时间戳。

**查询参数**：

| 参数 | 类型 | 说明 |
|------|------|------|
| `userId` / `tradeAccountId` | string | 按用户/交易账户 ID 模糊搜索 |
| `address` | string | 按钱包地址模糊搜索 |
| `chainId` | string | `SOL`/`ETH`/`BSC`/`TRON`（`BSC_BNB` 兼容） |
| `token` | string | 传纯符号 `USDC`/`USDT` 或完整值 `SOL_USDC` 均可 |
| `judgment` | string | 归集判定：`over`（超最高存储值）/ `reach`（达阈值）/ `wait`（未达阈值）/ `none`（无启用策略） |
| `activated` | string | 地址激活状态：`1`/`0`（仅 TRON 有未激活概念） |
| `failedBack` | string | 失败回流：`1` 上次归集失败 / `0` 正常 |
| `minAmount` / `maxAmount` | number | 余额区间 |
| `firstDepositFrom` / `firstDepositTo` | string | 首次到账日期区间（`YYYY-MM-DD`，UTC） |
| `refresh` | string | `1` = 跳过快照强制重扫链上 |
| `current` / `pageSize` | number | 分页 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `userId` / `tradeAccountId` | 用户 / 交易账户 ID |
| `address` | 用户钱包地址 |
| `chainId` / `token` | 链网络 / 币种（带链前缀，如 `SOL_USDC`） |
| `collectTarget` | 本行实际归集目标 `{name,address,mutable,source}`；确认弹窗必须使用该字段，不得自行硬编码 |
| `pendingAmount` | 待归集数量 = 链上实查余额（4 位小数） |
| `source` | 恒为 `onchain` |
| `lastDepositAt` / `firstDepositAt` | 最近/首次入账时间（ms，可空）；**列表按 `lastDepositAt` 降序** |
| `strategy` | 命中的启用策略 `{ strategyId, name, collectTarget, triggerAmount, maxStorageAmount, intervalMinutes, nextRunAt, maxGasFee, maxGasFeeCurrency }`；无启用策略为 `null` |
| `judgment` | 归集判定（枚举同筛选参数） |
| `gasEst` / `gasEstCurrency` / `gasEstUsd` | 单笔归集预估 Gas（原生量 8 位小数 / 币种 / 折 USD）；报价失败为 `null`，前端显示 `--` |
| `activated` | 地址激活状态（TRON 实查；SOL/EVM 恒 `true`）；未激活地址归集会先激活，Gas 略高 |
| `lastSweepAt` / `lastSweepStatus` | 上次归集尝试时间/状态；从未归集为 `null` |
| `failedBack` | 上次归集尝试为失败终态（余额已自动回到本列表，等下一轮策略重扫） |

**`data.summary`**（对筛选后全集统计，非当前页；供页顶 KPI 与「按链+币种汇总」表）：

| 字段 | 说明 |
|------|------|
| `addressCount` / `rowCount` | 地址数（去重）/ 行数 |
| `totalPending` | 待归集金额合计 |
| `overCount` / `reachCount` / `waitCount` / `noStrategyCount` | 判定四态行数 |
| `notActivatedCount` / `failedBackCount` | 未激活数 / 失败回流数 |
| `gasEstUsdTotal` | 预估 Gas 合计（USD，可空） |
| `groups[]` | 按 (链,币种) 分组：`chainId`/`token`/`collectTarget`/`rowCount`/`totalAmount`/`reachedCount`/`reachedAmount`/`overCount`/`notActivatedCount`/`failedBackCount`/`gasEstUsd`/`strategy`；有策略时 `strategy.collectTarget` 与组级字段相同 |

### 4.2 POST /collection/manualCollect

**手动归集（批量）**：勾选行后触发，按 `(chainId, token)` 分组建任务。任务行同步创建，实际归集**后台异步执行**——响应中的 `tasks` 只是任务 ID，最终结果需轮询 [4.4 taskDetail](#44-get-collectiontaskdetail)（通常几秒到几十秒）。

**请求体（批量，推荐）**：

```json
{ "rows": [ { "address": "2ux2...z8A1", "chainId": "SOL", "token": "USDC" } ] }
```

**请求体（兼容单个）**：`{ "userId": "...", "chainId": "SOL", "token": "USDC" }`（自动解析该用户在该链的存款地址）。

**请求体（分组全选）**：`{ "groups": [{ "chainId": "TRON", "token": "USDT" }], "filters": { "userId": "...", "tradeAccountId": "...", "address": "...", "minAmount": 1, "maxAmount": 1000 }, "note": "运营说明" }`。服务端从有效存款地址表展开筛选后的全量地址，优先复用 4.1 的 60 秒余额快照，未命中时执行同源批量链上实查，只选择余额大于 0 且符合金额区间的地址，不受列表分页限制；`BSC_BNB`/`BNB` 会归一为 `BSC`。`note` 最长保留 500 字符并落任务审计。

`token` 传裸符号（`USDT`）或带链前缀（`ETH_USDT`）均可。

归集目标不接受请求体传入：服务端只从平台钱包表和受信环境配置解析执行器真实目标。目标缺失时在创建任务前返回 503 `COLLECTION_TARGET_NOT_CONFIGURED`，不会创建任务或触发资金动作。

EVM Gas Sponsorship 的广播响应允许暂时没有链上 `txHash`。后端会持久化 Privy `transaction_id/user_operation_hash`，任务保持确认中；回执巡检先按 `transaction_id` 查询最终 `transaction_hash`，写回归集与 Gas 明细后再查询链上回执。只有既无 txHash 又无 Privy 恢复键的异常记录才返回 `MISSING_TX_HASH`，不会再把正常 sponsored 中间态误判失败。

**行为与返回**：

- 前置校验失败的地址（未登记 / TRON 未激活且赞助钱包余额不足）进入 `data.precheckFailed`（含原因），不建任务；
- 正被并发归集占用的地址进入 `data.skipped`（含 `retryAfterSeconds: 90`）；全部被占用时返回 409；
- 其余地址按组建任务并异步执行，返回 `data.tasks: [{ taskId, chainId, token, requestedWallets, collectTarget }]` 与 `message`；`collectTarget` 与 4.1/4.6 完全同构，可用于提交后的结果确认。

### 4.3 GET /collection/taskList

**归集任务列表**。

**查询参数**：

| 参数 | 说明 |
|------|------|
| `taskId` | 任务 ID 模糊搜索 |
| `chainId` / `token` | 精确筛选 |
| `status` | `pending` / `running` / `completed` / `failed` |
| `source` | `manual` / `fallback` / `vaultrecon` 精确匹配；传 `strategy` 匹配全部策略触发 |
| `strategyId` | 按具体策略筛选（含自动触发与手动"立即执行"） |
| `startTime` / `endTime` | 任务生成时间范围（ms，闭区间） |
| `current` / `pageSize` | 分页 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `taskId` | 归集任务 ID |
| `totalWallets` | 归集账户数 |
| `chainId` / `token` | 链 / 币种 |
| `totalAmount` / `plannedAmount` | 本批尝试归集总额（成功+失败都计入） |
| `actualAmount` | 已确认实际归集金额 |
| `gasAmount` / `gasCurrency` / `gasUsd` | 已确认 Gas 合计、币种及查询时点折 USD；价格不可用时 `gasUsd=null` |
| `successCount` / `failCount` | 成功 / 失败笔数 |
| `status` | `pending` / `running` / `completed` / `failed` |
| `source` | 触发来源：`strategy:{id}`（自动）/ `strategy:{id}:manual`（策略立即执行）/ `manual`（手动归集）/ `fallback` / `vaultrecon` |
| `note` | 失败原因（可空） |
| `createdAt` / `updatedAt` | 时间（ms） |

**`data.summary`**（对筛选后全集聚合，非当前页；供页顶 KPI）：

| 字段 | 说明 |
|------|------|
| `taskCount` | 批次总数 |
| `completedCount` / `partialCount` / `failedCount` / `runningCount` | 全部成功 / 部分成功（完成但含失败笔）/ 失败 / 进行中 批次数 |
| `plannedAmount` / `actualAmount` | 计划归集金额 / 实际归集金额合计 |
| `successWallets` / `failWallets` | 成功 / 失败地址数合计 |
| `gasByCurrency[]` | Gas 合计按币种分组 `{ currency, amount, priceUsd, amountUsd }`（链原生单位，跨链不相加） |
| `gasUsdTotal` | 本次筛选任务的 Gas USD 合计（使用响应内 `pricing` 现货快照）；任一非零币种无法取价时为 `null`，不以 0 冒充 |

> 早期历史任务（2026-07 审计字段上线前）没有实际到账金额记录，其 `actualAmount` 为 0，`plannedAmount` 已自动回退为当轮尝试总额。

### 4.4 GET /collection/taskDetail

**归集任务明细（KPI + 明细列表）**。

**查询参数**：`taskId`（**必填**）、`txHash`（模糊）、`walletAddress`（模糊）、`status`、`current`/`pageSize`。

**返回结构**：

```json
{
  "success": true,
  "data": {
    "task": {
      "taskId": "DCRJ202602280001345", "chainId": "TRON", "token": "USDT",
      "source": "strategy:CS_xxx", "plannedAmount": "971.5321", "actualAmount": "971.5321",
      "gasAmount": "0.00000000", "gasCurrency": null,
      "createdAt": 1767065966000, "updatedAt": 1767065966000, "status": "completed", "note": null
    },
    "kpi": {
      "totalWallets": 131, "successWallets": 56, "failWallets": 75,
      "totalAmount": "971.5321", "successAmount": "971.5321", "failAmount": "0.0000"
    },
    "transactions": {
      "records": [
        { "txId": "ct_xxx", "txHash": "3DFG...SFG", "userId": "113135599", "tradeAccountId": "113135599", "fromAddress": "0x1234...5678", "toWallet": "0x1234...5678",
          "amount": "41.0000", "gasFee": "0.00041", "gasCurrency": "TRX", "gasUsd": "0.00012710", "errCode": null, "errMsg": null, "status": "confirmed", "uiStatus": "确认完成", "collectedAt": 1767065966000 }
      ],
      "total": 131, "current": 1, "pageSize": 20, "pages": 7
    }
  }
}
```

- 无论任务业务状态如何，只要查询成功顶层均返回 `success:true`；`taskSucceeded=false` 与 `msg=task.note` 表示任务失败，`data` 始终可消费。
- `gasFee`：按链折人类可读单位（8 位小数）；查询失败或未广播成功为 `null`，前端显示 `--`。
- `errCode/errMsg` 为逐笔机器码/原始原因（如 `DESTINATION_UNAVAILABLE`、`SWEEP_FAILED`、`CHAIN_REVERT`、`MISSING_TX_HASH`、`RECEIPT_TIMEOUT`）。

**明细状态枚举（`status` → `uiStatus`）**：

| status | uiStatus |
|--------|----------|
| `pending_packing` | 待打包 |
| `packing_failed` | 打包失败 |
| `packing_success` | 打包成功待确认 |
| `on_chain_confirming` | 链上确认中 |
| `confirmed` | 确认完成 |
| `confirmation_failed` | 确认失败 |

### 4.5 GET /collection/confirmedSummary

已确认归集统计，只统计 `collection_transactions.status=confirmed`。可按链、币种和时间区间筛选，时间为毫秒时间戳。

**请求参数**（均可选）：`chainId`、`token`、`startTime`、`endTime`。

```json
{ "success": true, "data": {
  "selected": { "amountMicro": "12000000", "amount": "12.0000", "transactionCount": 3, "walletCount": 2 },
  "today": { "amountMicro": "5000000", "amount": "5.0000", "transactionCount": 1, "walletCount": 1 },
  "byAsset": [ { "chainId": "SOL", "token": "USDC", "amountMicro": "12000000", "amount": "12.0000", "transactionCount": 3, "walletCount": 2 } ],
  "filters": { "chainId": null, "token": null, "startTime": null, "endTime": null },
  "timeZone": "UTC",
  "updatedAt": 1767065966000
} }
```

`amountMicro` 为 6 位微单位整数；`amount` 为前端展示用 4 位小数字符串。`selected` 是当前筛选区间，`today` 是 UTC 当日，`byAsset` 按链+币种分组。

### 4.6 GET /collection/strategy/list

**归集策略分页列表**。支持 `search|keyword`（策略 ID、名称、备注）、`chainId`、`token`、`status`（`active`/`disabled`，兼容 `enabled`/`inactive`）、`current`、`pageSize|size`。归集目标固定为 Safeheron 归集钱包，不可配置。待归集列表「归集判定」为 `reach` 的行，其"下次归集时间"= 本接口对应策略的 `nextRunAt`。

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `strategyId` / `name` | 策略 ID / 名称 |
| `chainId` / `chainName` / `token` | 链 / 链中文名 / 币种 |
| `collectTarget` | 实际归集目标 `{name,address,mutable,source}`；`address` 来自当前平台钱包或环境配置，`mutable=false` |
| `triggerAmount` | 触发归集余额（4 位小数） |
| `maxStorageAmount` | 单地址最高存储值，超过立即归集（可空） |
| `collectionMode` | `single` / `multi`（当前行为一致） |
| `maxWalletsPerTask` | 单次归集最大钱包数 |
| `intervalMinutes` / `strategy` | 归集间隔（分钟）/ 展示文本 |
| `maxGasFee` / `maxGasFeeCurrency` | Gas 闸门及对应链原生币种：打包成本高于此值时本轮暂停；报价/RPC 异常时安全暂停，不绕过闸门 |
| `note` / `updatedBy` | 运营备注 / 最近操作人（从可信鉴权身份写入，不接受请求体伪造） |
| `status` / `uiStatus` / `enabled` | `active`/`disabled` · 启用/禁用 · boolean |
| `lastRunAt` | 上次执行时间（ms，可空；含自动与手动触发） |
| `nextRunAt` | 下次执行时间（ms，推算值；从未跑过的启用策略为当前时间；禁用策略为 `null`） |
| `createdAt` / `updatedAt` | 时间（ms） |

### 4.7 POST /collection/strategy/save

**新增归集策略**。

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | **是** | 策略名称 |
| `chainId` | **是** | 规范值 `SOL`/`ETH`/`BSC`/`TRON`；兼容传入 `BSC_BNB`/`BNB`，落库与返回统一为 `BSC` |
| `token` | **是** | `USDC`/`USDT`... |
| `triggerAmount` | 否 | 余额触发阈值 |
| `collectionMode` | 否 | `single`（默认）/ `multi` |
| `maxWalletsPerTask` | 否 | 默认 20 |
| `intervalMinutes` | 否 | 默认 1440（一天一次；需要更高频时显式传入 1~10080 的整数） |
| `maxGasFee` | 否 | Gas 闸门（native 单位） |
| `maxStorageAmount` | 否 | 单地址最高存储值 |
| `enabled` | 否 | 默认 `true` |
| `note` | 否 | 运营备注，最长 500 字符 |

每个规范化 `(chainId, token)` 在全生命周期只能有一条策略，**已禁用策略同样占用该组合**；`BSC`/`BSC_BNB`/`BNB` 视为同一链，token 大小写不敏感。重复保存返回 409 `COLLECTION_STRATEGY_CONFLICT`，`data={chainId,token,existingStrategyId}`。需要恢复或修改配置时更新/启用原策略，不新建重复策略。`triggerAmount ≥ 0`、`maxStorageAmount > triggerAmount`、`intervalMinutes ∈ [1,10080]`、`maxWalletsPerTask ∈ [1,200]`，链币组合、模式和 Gas 闸门均由服务端校验。

**返回**：`{ "success": true, "data": { "strategyId": "CS_xxx" } }`

### 4.8 POST /collection/strategy/update

**编辑归集策略**：`strategyId`（必填）+ 可更新配置字段（同 save，但不含策略身份）。`chainId/token` 是策略身份，创建后不可修改；提交不同值返回 409 `COLLECTION_STRATEGY_IDENTITY_IMMUTABLE`，`data` 给出原 `chainId/token`。其他唯一性冲突返回 409 `COLLECTION_STRATEGY_CONFLICT`。返回更新后的 `{ strategyId, status, uiStatus }`；不存在返回 404。

### 4.9 POST /collection/strategy/toggle

**启用/禁用归集策略**：`{ "strategyId": "...", "action": "enable" | "disable" }`。返回更新后的状态；不存在返回 404。禁用后该 (链,币种) 不再自动归集。

### 4.10 POST /collection/strategy/run

**策略立即执行**：跳过间隔闸门，按该策略的阈值规则立即扫描并建批次执行（等价于"把下一轮自动执行提前到现在"；与 4.2 的区别：4.2 按勾选地址、不受阈值限制）。

**请求体**：`{ "strategyId": "CS_xxx" }`（不存在返回 404；禁用策略也允许手动执行）

任务行同步预建（`source = strategy:{id}:manual`），归集后台异步执行；响应返回 `taskId`，结果轮询 [4.4](#44-get-collectiontaskdetail)。执行后该策略 `lastRunAt` 顺延，自动执行器在下一个间隔内不会重复触发。

```json
{ "success": true, "data": { "taskId": "DCRJ...", "strategyId": "CS_xxx", "chainId": "SOL", "token": "USDC", "message": "..." } }
```

### 4.11 POST /wallet/reportActive

**用户活跃上报（标热收款地址）**：前端在用户登录/回到前台时调用一次，将该用户名下所有链的收款地址标记为"热"，4 小时内被入金检测优先扫描。幂等，重复调用相当于续期。

**请求体**：`{ "tradeAccountId": "113135599" }`（必填）

**返回**：`{ "success": true, "data": { "tradeAccountId": "113135599", "marked": 5, "ttlSeconds": 14400 } }`
（`marked` = 本次标热的 (链,地址) 数量，ETH 地址会同时标 ethereum/bsc 两条链）

---

## 五、热钱包监控 API

> 每个监控项的唯一键是 **`(chainId, walletAddress, token)`**：同一条链上多个不同用途的钱包各自成卡片、独立监控。余额为实时链上查询，阈值判断与状态徽标由后端计算。告警走 Lark，状态变化时推送一次。

### 5.1 GET /hotWalletMonitor/list

**监听列表**：按钱包（chainId+walletAddress）分组，每组含该钱包全部监听币种的实时余额与状态。无参数。排序：最近触发告警的卡片在前。

```json
{
  "success": true,
  "data": [
    {
      "label": "出金热钱包(L1)",
      "chainId": "SOL",
      "address": "GfCQ...iyEF",
      "totalBalance": 49.08,
      "tokens": [
        { "token": "USDC", "balance": 33.06, "status": "low", "lowThreshold": "200", "highThreshold": null, "lastAlertedAt": 1783670400000 }
      ]
    }
  ]
}
```

| 字段 | 说明 |
|------|------|
| `label` | 钱包展示名（未设置为空串） |
| `chainId` / `address` | `ETH`/`BSC`/`SOL`/`TRON` / 钱包地址 |
| `totalBalance` | 该钱包全部监听币种余额之和（粗略展示用） |
| `tokens[].token` | `USDT`/`USDC`/`MUSD` 或原生 gas `SOL`/`ETH`/`BNB`/`TRX` |
| `tokens[].balance` / `status` | 实时余额 / `normal`·`low`·`high` |
| `tokens[].lowThreshold` / `highThreshold` | 阈值，`null` = 未监控该方向 |
| `tokens[].lastAlertedAt` | 最近状态变化时间（ms，可空） |

### 5.2 POST /hotWalletMonitor/addToken

**添加监听币种**。幂等：`(chainId, walletAddress, token)` 已存在则更新 label 与阈值。

| 字段 | 必填 | 说明 |
|------|------|------|
| `label` | 否 | 钱包展示名 |
| `chainId` | **是** | `ETH`/`BSC`/`SOL`/`TRON` |
| `token` | **是** | 稳定币或原生 gas 符号（MUSD 仅 SOL；TRON 稳定币仅 USDT） |
| `walletAddress` | **是** | 被监控地址 |
| `lowThreshold` / `highThreshold` | 否 | 不传 = 不监控该方向 |

### 5.3 POST /hotWalletMonitor/setAlert

**设置预警阈值**（钱包须已 addToken）。按 `(chainId, walletAddress, token)` 定位。`lowThreshold`/`highThreshold`：传 `null` 取消该方向监控，不传保留原值。未监听返回 404。

### 5.4 POST /hotWalletMonitor/removeToken

**移除监听币种**：`{ chainId, walletAddress, token }` 均必填；不存在返回 404。

### 5.5 POST /hotWalletMonitor/migrateLegacy

一次性迁移系统内置监控项到本表（幂等，重复调用安全）。POST 空 body。返回 `data.migrated[]`（成功项）与 `data.skipped[]`（因地址未配置跳过的项）。

---

## 六、入金补单 API

> 管理员对「链上已到账、但业务漏上账」的入金补录：校验 TxHash 归属与是否已上账 → 校验通过即发放 MUSD + 通知交易系统上账。补单状态：`WAIT_CALLBACK`（待上账）→ `RECEIPT`（已到账）。

### 6.1 GET /depositFillOrder/list

**补单分页列表**。查询参数：`account`/`tradeAccountId`、`fillOrderNo`、`status`（`WAIT_CALLBACK`|`RECEIPT`）、`startTime`/`endTime`（ms）、`current`/`pageSize`。

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `id` / `fillOrderNo` | 记录 ID / 补单号 |
| `tradeAccountId` / `tradeAccountAddress` | 交易账户 ID / 入金地址 |
| `actualAmount` / `receiptAmount` | 实际入金金额 / 到账金额（上账成功后回填） |
| `symbol` / `baseCurrency` | `USDC` / `USD` |
| `txHash` | 链上 TxHash |
| `channelOrderNo` | MUSD 发放交易签名（上账成功后回填） |
| `isCollected` / `remark` | 是否已归集 / 备注 |
| `status` | `WAIT_CALLBACK` \| `RECEIPT` |
| `createTime` / `updateTime` | 时间（ms） |

### 6.2 GET /depositFillOrder/detail

**补单详情**：`id`（必填）。不存在返回 404。

### 6.3 GET /depositFillOrder/validateTxHash

**TxHash 实时校验**（补单表单预检）：校验该 Hash 是否属于指定交易账户、且未上账。支持 SOL / ETH / BSC / TRON 链上取证。

**查询参数**：`txHash`（必填）、`tradeAccountId`（必填）。

**结果矩阵**：

| 场景 | `data.valid` | `data.reason` | 说明 |
|------|-------------|--------------|------|
| 属于该账户且未上账 | `true` | — | 可补单，返回入金详情 |
| 系统外 Hash，链上取证通过 | `true` | `ONCHAIN_VERIFIED` | 补单核心场景；返回 `toAddress`/`amount`/`chainId`/`tokenId`（应回填表单） |
| 属于其他账户 | `false` | `WRONG_ACCOUNT` | 接收地址与该账户不符 |
| 已上账/已发币 | `false` | `ALREADY_CREDITED` | 不可重复补单 |
| 检测服务处理中 | `false` | `IN_PIPELINE` | 勿补单，防与自动上账双发 |
| 链上无此交易 | `false` | `NOT_FOUND_ONCHAIN` | Hash 错误或链选错 |
| 不含 USDC/USDT 转账 | `false` | `NO_STABLE_TRANSFER` | 误填其他类型交易 |
| 链上执行失败 | `false` | `TX_FAILED` | 无实际到账 |
| RPC 故障 | `false` | `RPC_ERROR` | 稍后重试 |
| Hash 格式无法识别 | `false` | `UNSUPPORTED_HASH` | 非法格式 |
| 账户无入金地址 | `false` | —（404） | |

### 6.4 POST /depositFillOrder/save

**新增补单（校验通过即发币+上账）**。服务端会重跑 6.3 的链上校验（fail-closed）：任何校验不通过一律 400 拒绝发币；`actualAmount` 必须与链上实际到账一致，否则返回 `AMOUNT_MISMATCH` 且 `data.onChainAmount` 给出链上金额。

**请求体**：

| 字段 | 必填 | 说明 |
|------|------|------|
| `tradeAccountId` | **是** | 交易账户 ID |
| `tradeAccountAddress` | 否 | 入金地址 |
| `actualAmount` | **是** | 实际入金金额（人类可读） |
| `txHash` | 否 | 链上 TxHash（**带 txHash 才触发发币上账**，否则仅落库） |
| `isCollected` | 否 | 默认 `false` |
| `remark` | 否 | ≤500 字符 |

**返回**：

- 成功发币上账：`data: { fillOrderNo, status: "RECEIPT", musdTxHash, depositId, alreadyDone }`
- 仅落库：`data: { fillOrderNo, status: "WAIT_CALLBACK" }`
- 已发币但上账未完成：409，补单保留 `WAIT_CALLBACK` 转人工，**不可重试**（防双发）

幂等键 = `txHash`：已完成直接返回 `alreadyDone=true`；发放中返回 409。

---

## 七、待上账明细 API

> 「待上账」= MUSD 已进入发放流程但 Java 尚未回调上账的入金。三种展示状态（按明细行 `musdIssued` + `status` 区分）：
>
> | 行状态 | 含义 | 自愈性 | 「手动上账」按钮 |
> |--------|------|--------|----------------|
> | 累计中（`musdIssued=0`） | 入金未达最低额，MUSD 未发放，等同账户同链币种累计达标后自动合并发放 | ❌ 不自愈（等用户再入金） | **禁用**（调用会被 409 拒绝，防双计） |
> | `pending`（待确认上链） | 发放交易已提交，等待链上确认 | ✅ 分钟级 | 无需操作 |
> | `confirmed`（待通知上账） | 已上链，等待 Java 轮询通知 | ✅ 秒级 | 长期滞留时可调用 [7.5](#75-post-musdmanual-credit)（幂等） |

### 7.1 GET /pendingCredit/summary

**顶部汇总卡片**（无参数）。卡片集合固定为系统启用入金的全部链+币种组合（当前 5 个：`ETH_USDC`、`ETH_USDT`、`SOL_USDC`、`SOL_USDT`、`TRON_USDT`），无数据的组合返回金额为 0 的卡片。

```json
{
  "success": true,
  "data": {
    "total": { "pendingAmount": "0.5660", "addressCount": 1, "pendingCount": 2 },
    "records": [
      { "chainNetwork": "Solana", "chainId": "SOL", "token": "USDC", "label": "Solana-USDC",
        "pendingAmount": "0.5660", "minThreshold": "10", "pendingCount": 2, "addressCount": 1 }
    ]
  }
}
```

- `data.total`：全部链+币种的 待上账总额 / 收款地址数 / 关联链上订单数（records 求和）。
- `data.records[]`：`chainNetwork`（`Solana`/`Ethereum`/`Tron`）、`chainId`、`token`、`label`、`pendingAmount`、`minThreshold`、`pendingCount`、`addressCount`。

### 7.2 GET /pendingCredit/list

**分组列表**：按收款地址+链网络+币种分组的分页表格。

**查询参数**：

| 参数 | 说明 |
|------|------|
| `address` | 按收款地址模糊搜索 |
| `userId` / `tradeAccountId` | 按用户/交易账户 ID 模糊搜索（两参数等价，按同一字段过滤） |
| `chainNetwork` | `Solana`/`Ethereum`/`Tron`（也接受 `chainId` 短代码） |
| `token` | `USDC`/`USDT`（大小写不敏感） |
| `current` / `pageSize` / `size` | 分页；`size` 为兼容别名 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `userId` / `tradeAccountId` | 关联用户 / 交易账户 ID（当前系统为同一业务标识；未匹配到为 `null`） |
| `address` / `musdAddress` | 用户真实充值地址 / 内部 MUSD 交易钱包地址 |
| `chainNetwork` / `chainId` / `token` / `coinKey` | 链网络 / 规范链代码 / 币种 / 完整币种键 |
| `pendingAmount` | 该分组待上账数额 |
| `minThreshold` | 该链+币种最低上账额（未配置为 0） |
| `progressPercent` | 进度 = `min(100, pendingAmount/minThreshold*100)`；`minThreshold=0` 时前端显示 `--` |
| `differenceToMin` | 距最低额差额 |
| `orderCount` | 关联链上订单数 |
| `lastUpdated` | 最后更新时间（ms） |

### 7.3 GET /pendingCredit/export

**导出 CSV**：参数同 7.2（不分页，导出全部匹配分组）。`text/csv` 附件，列：
`userId,tradeAccountId,address,chainNetwork,chainId,token,tokenId,pendingAmount,minThreshold,progressPercent,differenceToMin,orderCount,lastUpdated`

### 7.4 GET /pendingCredit/detail

**关联链上订单明细**：展开某分组的逐笔记录。

**查询参数**：`address`、`chainNetwork|chainId`、`token`（均必填）、`current`/`pageSize|size`。`address` 同时兼容列表返回的真实充值地址和旧版 MUSD 地址。

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `id` | 记录主键 |
| `depositTxHash` | 关联入金 tx（唯一防重键） |
| `musdTxHash` | MUSD 发放交易签名（`pending` 阶段可能为 `null`） |
| `userId` / `tradeAccountId` | 用户 / 交易账户 ID（当前系统为同一业务标识） |
| `fromAddress` / `toAddress` | 链上付款方 / 用户充值地址 |
| `amount` / `coinKey` / `tokenId` / `token` | 数量 / 原始入金币种键 / 完整币种键 / 币种 |
| `chainNetwork` / `chainId` | 链网络 / 规范链代码 |
| `status` | `pending` \| `confirmed` |
| `musdIssued` | `1`=已发放；`0`=累计中（未达最低额，前端应禁用「手动上账」） |
| `uiStatus` | 累计中（未达最低入金额）\| 待确认上链 \| 待通知上账 |
| `createdAt` / `confirmedAt` | 发起 / 上链确认时间（ms） |

**附加字段**：

| 字段 | 说明 |
|------|------|
| `summary.pendingAmount` / `summary.orderCount` | 该分组本次请求时点的总额/笔数（与 records 同一快照，供前端同步外层行——两次请求间订单可能已被上账消化） |
| `recentlyCredited[]` | 最近 10 分钟刚完成上账的行（`uiStatus="已上账"`，带 `notifiedAt`），单独一组不参与分页，用于解释外层与明细的瞬时差额 |

### 7.5 POST /musd/manual-credit

**手动上账**：统一发币上账闭环，与入金补单共享同一幂等口径。

**请求体**：

| 字段 | 必填 | 说明 |
|------|------|------|
| `tradeAccountId` | **是** | 交易账户 ID |
| `amount` | **是** | **6 位微单位整数字符串**（`"21400000"` = 21.4） |
| `refTxHash` | **是** | 关联入金 TxHash（唯一幂等键） |
| `tokenId` / `chainId` | 否 | 默认 `SOL_USDC` / `SOL` |
| `note` | 否 | 审计备注 |
| `dryRun` | 否 | `true` 时只校验已有状态、目标钱包和链币映射，返回执行预览；不加锁、不发币、不写账 |

**成功返回**：实际执行时 `data: { tradeAccountId, amount, tokenId, chainId, musdTxHash, signer, depositId, refTxHash }` + 顶层 `alreadyDone`；dry-run 时顶层 `dryRun=true`，`data` 返回 `amountMicro/amount/chainNetwork/contractAddress/musdAddress/safeheronCustomerRefId/refTxHash/sourceTransactionVerified/mutations` 预览。

**幂等语义**（以 `refTxHash` 为唯一键）：

| 场景 | HTTP | 行为 |
|------|------|------|
| 已完成 | 200 | `alreadyDone=true`，返回已有签名，不重复发 |
| 已发币未确认 | 409 | 转人工，**不会自动重发**（防双铸） |
| 累计中（未达最低额） | 409 | 禁止单独补发（防双计） |
| 进行中 | 429 | 并发锁（120s），稍后重试 |

---

## 八、MUSD 管理 API

### 8.1 GET /assets/musd

**MUSD 监控概览**（无参数）。

| 字段 | 说明 |
|------|------|
| `walletAddress` | MUSD mint 地址 |
| `circulation` | 链上真实流通总量（不含创世储备与 mint 授权账户） |
| `totalIssued` / `platformBalance` | 链上已发行总量 / 平台钱包持有量 |
| `circulationPercent` / `platformPercent` | 用户及未归属流通占比 / 平台持有占比（百分数值字符串，不含 `%`） |
| `totalMinted` / `totalBurned` | 累计发放 / 累计回收（历史流水口径） |
| `netIssued` | 净发放 = 累计发放 − 累计回收 |
| `realUReserve` / `reserveCoverageRate` | U 本位真实备付金 / 对已归属用户 MUSD 负债的覆盖率（后者带 `%`，报价失败可空） |
| `pendingBurn` | 待回收（burn 进行中合计） |
| `holderCount` | 链上真实持有人数（不含平台备付金钱包） |
| `agentRebate` / `activityIssued` | 代理商返佣支出 / 活动发放累计 |
| `userWalletBalance` / `unattributedBalance` | 可关联到平台用户的钱包余额 / 无法关联用户的外部或测试地址余额；两者分开，避免未知归属混入用户负债 |
| `wallets[]` | 平台备付金钱包明细，见下表 |
| `safeheronStorage` | Safeheron 存储合计 = `wallets[].balance` 之和（`sharePercent` 的分母） |
| `typeBreakdown[]` | 按交易类型汇总 `{ type,label,amount,count,amount7d,count7d }`（总量与近 7 日均为 0 的类型不返回） |
| `settlement` | LD 成交结算扁平汇总，字段与口径见下表 |
| `successRate` | 链上交易成功率（%，1 位小数字符串；无终态交易时为 `null`） |
| `onchainStats` | `{ confirmedCount, failedCount, pendingCount }` |
| `updatedAt` | 更新时间（ms） |

`wallets[]` 字段：

| 字段 | 说明 |
|------|------|
| `type` | `musd_manager`（发放回收）/ `musd_ld`（成交结算）/ `musd_agent` / `musd_activity` / `musd_treasury`（金库） |
| `walletName` / `note` / `address` | 名称 / 用途备注 / 地址（未配置为 `null`） |
| `balance` | 当前链上余额（查询失败为 `null`，见 `error`） |
| `outflow7d` | 近 7 日出账合计 |
| `sharePercent` | 占 Safeheron 存储比例（%，1 位小数；余额查询失败或存储为 0 时为 `null`） |

`settlement` 完整字段（金额均为人类可读小数字符串，笔数为 number）：

| 字段 | 类型 | 口径 |
|------|------|------|
| `total` / `amount` / `grossAmount` | string | 全生命周期 `confirmed + trade_settlement` 流水总额；三个字段同值，`amount` 为原型兼容名 |
| `last7d` / `amount7d` | string | 查询时刻向前滚动 168 小时内的已确认结算总额；两个字段同值 |
| `count` | number | 全生命周期已确认结算笔数 |
| `last7dCount` | number | 滚动 168 小时内已确认结算笔数 |
| `avgAmount` | string | 后端计算的全生命周期单笔均额 `total/count`；无记录为 `"0.0000"` |
| `toUserAmount` / `toUserCount` | string / number | LD 钱包转给用户的已确认结算金额 / 笔数 |
| `toLdAmount` / `toLdCount` | string / number | 用户转入 LD 钱包的已确认结算金额 / 笔数 |
| `netAmount` | string | `toUserAmount - toLdAmount` |
| `source` | string | 固定 `musd_transactions` |
| `window` | string | 固定 `rolling_168h`，只描述 `last7d/amount7d/last7dCount`，不约束累计字段 |

真实响应结构示例：

```json
{
  "settlement": {
    "total": "125030.5000",
    "amount": "125030.5000",
    "grossAmount": "125030.5000",
    "netAmount": "1830.2500",
    "last7d": "21400.0000",
    "amount7d": "21400.0000",
    "count": 286,
    "last7dCount": 47,
    "avgAmount": "437.1696",
    "toUserAmount": "63430.3750",
    "toUserCount": 151,
    "toLdAmount": "61600.1250",
    "toLdCount": 135,
    "source": "musd_transactions",
    "window": "rolling_168h"
  }
}
```

### 8.2 GET /assets/musd/transactions

**MUSD 交易记录分页列表**。

**查询参数**（均可选）：

| 参数 | 说明 |
|------|------|
| `signature` / `txHash` | 按签名模糊搜索（≥40 字符自动转精确匹配） |
| `fromAddress` / `toAddress` | 按地址模糊搜索 |
| `type` | `issue`(发放) / `recycle`(回收) / `treasury_topup`(Treasury 自动补水) / `trade_settlement`(交易结算) / `agent_rebate`(代理商返佣提现) / `activity`(活动支出) / `adjustment`(调账) / `other`(其他) |
| `status` | 状态（枚举同 4.4 明细状态） |
| `userId` / `tradeAccountId` | 按用户筛选（服务端解析该用户的 MUSD 钱包地址后按 from/to 命中；解析不到返回空列表） |
| `startTime` / `endTime` | 交易时间范围（ms，闭区间） |
| `current` / `pageSize` | 分页 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `id` | 记录主键（供 8.3 重发引用） |
| `signature` / `txHash` | Solana 交易签名（两字段同值） |
| `fromAddress` / `toAddress` | 发起 / 接收地址（mint 的 from、burn 的 to 为 `null`；`treasury_topup` 返回 Treasury 与目标平台钱包的真实 Solana 地址，不返回 Safeheron accountKey） |
| `amount` | 交易数量（MUSD） |
| `gasFee` | Gas 费（SOL；Safeheron 代付为 `null`） |
| `gasFeeUsd` | `gasFee` 按本次查询时刻 SOL/USD 现货价折算；`gasFee=null` 或价格不可用时为 `null` |
| `gasPriceUsd` | 本次响应统一使用的 SOL/USD 查询时刻现货价；取价失败为 `null` |
| `type` / `uiType` | 类型（英文 / 中文） |
| `status` / `uiStatus` | 状态（英文 / 中文） |
| `fromWalletName` / `toWalletName` | 平台钱包名称；用户地址显示为“用户 MUSD 钱包”，未知为 `null` |
| `userId` / `tradeAccountId` | 关联用户 / 交易账户 ID（无法关联为 `null`） |
| `relatedOrderId` | 关联业务订单号（无法关联为 `null`） |
| `memo` / `memoDetail` | 原始业务审计 Memo / 解析后的结构化对象；交易结算含 `pnl/carry/fee/net` 构成 |
| `tradedAt` | 交易时间（ms） |

`memo` 保留原文，不承诺单一格式；`memoDetail` 是稳定消费入口：JSON memo 返回 `{ format:"json", ...原字段 }`，`tradeNo=LD123;pnl=12.5;carry=-0.1;fee=0.2;net=12.2` 返回 `{ format:"key_value", tradeNo:"LD123", pnl:"12.5", carry:"-0.1", fee:"0.2", net:"12.2" }`，无法解析时返回 `{ format:"unstructured", raw:"..." }`。

分页体同时返回筛选后全集 `summary`：

```json
{
  "totalAmount": "125030.5000",
  "totalGasFee": "0.04321000",
  "totalGasFeeUsd": "6.4815",
  "confirmedCount": 286
}
```

`totalGasFeeUsd` 与 records 的 `gasFeeUsd` 一样使用响应内 `pricing.method="query_time_spot"` 的查询时刻价，不是 `tradedAt` 历史价；非零 Gas 取价失败时返回 `null`，不返回部分值。

### 8.3 POST /assets/musd/transactions/retry

**MUSD 交易重发**（仅失败终态行可用）。

**请求体**：`{ "id": 1024 }` 或 `{ "signature": "5xZ..." }`（至少一个）

**约束与行为**：

1. 仅接受 `status ∈ { packing_failed, confirmation_failed }` 的行；重发前服务端先做链上复核——若签名实际已确认，仅将记录修正为 `confirmed` 并返回 `healed:true`，**不重发**；
2. 仅支持 `type=issue`（入金发放）；回收/结算/划转类返回 400 及对应处理通道指引；
3. 重发按原路发放（新的幂等 key），确认后自动回填新签名；原失败流水记录保留；120 秒内重复调用返回 429。

**返回**：

| 场景 | 返回 |
|------|------|
| 链上复核发现已确认 | `data: { healed: true, alreadyDone: true, signature, msg }` |
| 重发成功 | `data: { depositTxHash, tradeAccountId, amount, newSafeheronTxKey, signer, message }` |
| 该笔发放已完成 | `data.alreadyDone = true` |
| 不满足约束 | 400 / 404 / 409 + 具体原因 |
| 重发进行中 | 429 |

### 8.4 GET /assets/musd/holders

**MUSD 持有列表**：链上直接枚举全部持有者（排除平台备付金钱包与创世储备地址），仅返回余额 > 0，按持有量倒序。

**查询参数**：`userId`（子串匹配）、`walletAddress`（子串匹配）、`current`/`pageSize`。

| 字段 | 说明 |
|------|------|
| `userId` / `tradeAccountId` | 用户 ID（两字段同值）；链上真实持有但归属未知时为 `null` |
| `walletAddress` | 持有地址 |
| `createdAt` | 首次发放时间（ms，可空） |
| `holdingAmount` | 当前持有量（链上真实余额） |
| `holdingPercent` | 占本次返回全部持有量的百分比（两位小数字符串） |
| `totalMinted` / `totalBurned` | 该用户历史累计发放/回收（流水口径，仅供参考） |

### 8.5 GET /musd/taskList

**发放/回收任务明细**（仅出入金口径：`mint` = 入金发放，`burn` = 出金回收；成交结算等非出入金流水见 8.2）。

**查询参数**：`relatedOrderId`（模糊）、`userId`（模糊）、`userAddress`（模糊）、`type`（`mint`/`burn`）、`status`、`current`/`pageSize`。

| 字段 | 说明 |
|------|------|
| `taskId` | 任务 ID |
| `ledgerFlowId` | 关联流水单 ID（暂为 null） |
| `relatedOrderId` | 关联业务单号：mint = 入金 TxHash；burn = 出金单号或结算单号（历史早期记录可能为空） |
| `userId` / `userAddress` | 用户 ID / 用户 MUSD 钱包地址 |
| `type` / `uiType` | `mint` 发放 / `burn` 回收 |
| `txHash` / `executedAt` / `amount` | 链上 TxHash / 执行时间 / 数量 |
| `status` / `uiStatus` | 状态（枚举同 4.4） |

---

## 9. 0827 新版原型对齐补充

### 9.1 聚合与展示字段

- `GET /assets/musd`：`settlement` 的 15 个稳定键名、类型、累计/168h 窗口口径与示例已落入 [8.1](#81-get-assetsmusd)。
- `GET /assets/musd/transactions`：`gasFeeUsd/gasPriceUsd`、查询时刻取价口径及分页体 `summary` 已落入 [8.2](#82-get-assetsmusdtransactions)。
- `GET /gas/spend`：`grandTotalUsd/dailyAvgUsd/nativeSharePercent/grandTotalPriced`、统一分母/null 规则及 `account` 完整字段已落入 [3.5](#35-get-gasspend)。
- `GET /gas/monitor`：`accounts[].balances[]` 增 `balanceUsd/priceUsd`，账户增 `balanceUsd`；Privy 行增 `quotaAmount/spendToday/quotaRemaining/timeZone` 且与额度接口同源；自动补水账户增 `updatedBy/updatedAt`。
- `GET /gas/monitor/alerts`、`GET /gas/monitor/topups`、`GET /gas/transactionList`：筛选后全量 `summary` 的键名与 null 规则已落入第 3 章；Gas 逐笔同时返回六态 `statusOptions`。
- `GET /assets/stat`：增可运维配置的 `summary.pendingCollectionAlertThreshold`、配置来源 `pendingCollectionAlertThresholdSource` 与 `wallets[].walletCode`，见 [2.1](#21-get-assetsstat)。
- `GET /collection/strategy/list`：增 `summary.enabledCount/total`；`GET /collection/taskList` 增 `strategyName`。

### 9.2 按 taskId 立即执行

`POST /collection/task/run`，请求体 `{ taskId }`，必须同时携带：

- `X-Operator-Token`：可信操作员身份；
- `X-Idempotency-Key`：最长 120 字符，同键不得绑定不同 taskId。

仅 `status=pending` 可执行。非 pending 返回 409 `COLLECTION_TASK_NOT_PENDING`；服务端无法从已持久化地址或策略重建执行范围时返回 409 `COLLECTION_TASK_SCOPE_UNAVAILABLE`。目标地址始终由服务端解析，不接受请求体传入。

### 9.3 CSV 导出

以下接口均复用列表筛选口径，返回 UTF-8 BOM CSV，时间为 UTC，空值留空；同步导出上限 10,000 行，超过返回 409 `EXPORT_ROW_LIMIT_EXCEEDED`，不会静默截断。

| 接口 | CSV 列（从左到右） |
|------|--------------------|
| `GET /gas/monitor/alerts/export` | 账户/钱包、账户键、币种、告警级别、触发时间(UTC)、告警时长(分)、是否告警中、恢复时间(UTC)、触发条件、告警通道、提醒次数 |
| `GET /gas/monitor/topups/export` | 账户/钱包、金额/数量、资产、操作人、时间(UTC)、资金来源、方式、链上交易键、备注 |
| `GET /gas/spend/byAccount/export` | 账户/钱包、服务商、**来源性质(category)**、消耗数量、Gas币种、折USD、交易笔数、占比、数据粒度 |
| `GET /gas/spend/byDay/export` | 日期(UTC)、消耗总额(USD)、链上原生消耗(USD)、原生数量、资产、交易笔数、数据来源、**按 `serviceProvider.sources[]` 动态追加的服务方列** |
| `GET /gas/transactionList/export` | 请求号、时间(UTC)、账户/钱包、业务用途、业务代码、链、链代码、原生消耗、资产、折USD、凭证、状态、状态码 |
| `GET /assets/musd/transactions/export` | TxHash、交易签名、类型、类型代码、交易数量、发起地址、接收地址、发起方钱包名、接收方钱包名、Gas(SOL)、Gas(USD)、交易时间(UTC)、状态、状态码、用户ID、交易账户ID、业务单号、memo |
| `GET /collection/pendingList/export` | 用户ID、交易账户ID、收款地址、链、币种、待归集余额、命中策略、归集阈值、最高存储值、归集判定、地址状态、失败回流、预估Gas(USD)、归集目标、首次到账(UTC)、上次归集(UTC)、上次归集状态 |
| `GET /collection/taskList/export` | 批次号、链、币种、归集策略、触发来源、地址数、成功地址、失败地址、计划金额、实际金额、Gas原生量、Gas币种、Gas成本(USD)、状态、创建时间(UTC)、更新时间(UTC) |

`byDay/export` 的服务方列不写死：列定义来自响应 `serviceProvider.sources[]`，取值来自每天的 `sources[source.key]`；新增服务商会自动增加列。`byAccount/export` 明确保留 `category`，其中 `funding` 为补水本金，不得计入消耗合计。

---

## 附录：状态枚举速查

**链上交易状态**（归集明细 / MUSD 交易 / MUSD 任务通用）：

| status | 中文 |
|--------|------|
| `pending_packing` | 待打包 |
| `packing_failed` | 打包失败 |
| `packing_success` | 打包成功待确认 |
| `on_chain_confirming` | 链上确认中 |
| `confirmed` | 确认完成 |
| `confirmation_failed` | 确认失败 |

**归集任务状态**：`pending` → `running` → `completed` / `failed`

**补单状态**：`WAIT_CALLBACK`（待上账）→ `RECEIPT`（已到账）

**待上账明细行状态**：累计中（`musdIssued=0`）/ 待确认上链（`pending`）/ 待通知上账（`confirmed`）
