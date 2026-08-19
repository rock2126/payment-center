# Mullet 资产管理后台 API 接口文档

> **模块**：V4.4 资产统计 · 归集管理 · Gas 监控/消耗 · 热钱包监控 · 入金补单 · 待上账明细 · MUSD 管理
> **运行时**：Cloudflare Workers · Hono · Drizzle ORM · TypeScript
> **数据库**：Cloudflare D1 `d1-safeheron-database`（绑定 `D1_SAFEHERON_DATABASE`）
> **生产 Base URL**：`https://manager.mullet.top`
> **测试 Base URL**：`https://manager-test.mullet.top`
> **接口前缀**：`/api/trade-payment/paymentApi`
> **鉴权**：Worker 侧要求 `X-API-Key: <ADMIN_API_KEY>`；经 `manager.mullet.top` 或 `manager-test.mullet.top` 网关调用时**网关自动注入该头，调用方无需携带**（直连 Worker 源地址时仍需自带）。人工 Gas 补水在此基础上还要求 `X-Operator-Token: <operatorId>:<operatorKey>` 和 `X-Idempotency-Key`；网关不会自动注入操作员 token。
> **Admin API Key**：`<ADMIN_API_KEY>`（由 `ADMIN_API_KEY` 环境变量控制，可通过 `wrangler secret put ADMIN_API_KEY` 更换；来源：`mpx-trade` Java 服务 `application-dev.yml` → `mullet.backend.api-key`）
> **文档版本**：v1.4（V4.4 资产工作台后端接口）
> **参考**：本文档样式与字段口径对齐 `API_DOC_FRONTEND.md`

**curl 示例（推荐：经管理后台网关，nginx 自动注入 X-API-Key）**：

```bash
# 生产环境
curl "https://manager.mullet.top/api/trade-payment/paymentApi/hotWalletMonitor/list"

# 测试环境
curl "https://manager-test.mullet.top/api/trade-payment/paymentApi/hotWalletMonitor/list"
```

**之前的调用方式（直连 Worker 自定义域，需自带 key）**：

```bash
curl -H "X-API-Key: <ADMIN_API_KEY>" \
     -H "User-Agent: Mozilla/5.0" \
     "https://api.mulletfinance.xyz/api/trade-payment/paymentApi/hotWalletMonitor/list"
```

> ℹ️ **网关说明**：生产网关 `manager.mullet.top` 把 `/api/trade-payment/paymentApi/*` 同源代理到 `api.mulletfinance.xyz`；测试网关 `manager-test.mullet.top` 把同一路径代理到 `api-test.mulletfinance.xyz`。两套 nginx 均在服务端注入各环境对应的 `X-API-Key` 与 `User-Agent`，浏览器/脚本无需携带任何头。直连 Worker 自定义域时：域名开启了 Cloudflare 浏览器完整性校验，**无 `User-Agent` 的脚本请求会被 403（error 1010）拦截**，务必带上常规 `User-Agent` 头；直连源 Worker 地址同样需自带对应环境的 `X-API-Key`。

---

## 目录

0. [V4.4 资产工作台 API](#零v44-资产工作台-api)

1. [归集管理 API](#一归集管理-api)
   - [待归集列表](#11-get-collectionpendinglist)
   - [手动归集（批量）](#12-post-collectionmanualcollect)
   - [归集任务列表](#13-get-collectiontasklist)
   - [归集任务明细](#14-get-collectiontaskdetail)
   - [归集策略列表](#15-get-collectionstrategylist)
   - [新增归集策略](#16-post-collectionstrategysave)
   - [编辑归集策略](#17-post-collectionstrategyupdate)
   - [启用/禁用归集策略](#18-post-collectionstrategytoggle)
   - [用户活跃上报（标热收款地址）](#19-post-walletreportactive)
2. [热钱包监控 API](#二热钱包监控-api)
   - [监听列表](#21-get-hotwalletmonitorlist)
   - [添加监听币种](#22-post-hotwalletmonitoraddtoken)
   - [设置预警阈值](#23-post-hotwalletmonitorsetalert)
   - [移除监听币种](#24-post-hotwalletmonitorremovetoken)
   - [迁移历史监控项](#25-post-hotwalletmonitormigratelegacy)
3. [入金补单 API](#三入金补单-api)
   - [补单列表](#31-get-depositfillorderlist)
   - [补单详情](#32-get-depositfillorderdetail)
   - [TxHash 校验](#33-get-depositfillordervalidatetxhash)
   - [新增补单（发币+上账）](#34-post-depositfillordersave)
4. [待上账明细 API](#四待上账明细-api)
   - [汇总卡片](#41-get-pendingcreditsummary)
   - [分组列表](#42-get-pendingcreditlist)
   - [关联链上订单明细](#43-get-pendingcreditdetail)
   - [手动上账](#44-post-musdmanual-credit)
5. [MUSD 管理 API](#五musd-管理-api)
   - [监控概览](#51-get-assetsmusd)
   - [交易记录](#52-get-assetsmusdtransactions)
   - [持有列表](#53-get-assetsmusdholders)
   - [发放/回收任务明细](#54-get-musdtasklist)
   - [数据链路说明](#55-数据链路cron-同步)
6. [业务说明与状态机](#六业务说明与状态机)
7. [错误码](#七错误码)

> **本次实现范围**：资产统计、待上账、归集管理、MUSD 管理、Gas 监控/消耗。
> V4.4 原型中的代理商补偿和四类对账页面按需求排除，不在本接口文档和本次实现中。

### 原型对照与已知边界（严格核对结论）

逐页对照 V4.4 原型（`mullet.vercel.app/manager-v4.4.0/...`）后，所有页面要求的接口均已实现并可在测试环境跑通。以下为**刻意保留的边界**（非遗漏，均有明确原因）：

| 原型元素 | 现状 | 原因 |
|----------|------|------|
| 资产统计「渠道后台存储 U」（Trading365/QuickPay/YunPay） | `assets/stat` 返回 `dataSources.channelBackend.available=false`，不填充渠道 Mock 数字 | 当前没有渠道后台余额的 D1 表或渠道适配器；接入渠道 API/爬虫后补 `platform_wallets` 对应行即可自动出现 |
| MUSD 统计「MUSD 发行总量 / 金库 / 发放回收钱包」 | `assets/musd` 的 `wallets` 只含 `musd_manager/musd_ld/musd_agent/musd_activity`（+生产 `musd_treasury`）；**没有独立的「MUSD 金库 MUSD_VAULT」和「发放回收钱包 MUSD_ISSUE_RECYCLE」两个钱包** | 实际架构里 `musd_manager` 同时承担「发放回收」职责，`musd_treasury` 承担「总储存库/金库」职责；原型把金库与发放回收拆成两个钱包，本系统合并为 `musd_manager`（发放回收）+ `musd_treasury`（金库）。测试环境未配置 `MUSD_TREASURY_WALLET_ADDRESS`，故测试返回 4 个钱包；生产配置后返回 5 个 |
| 待上账明细「用户ID」「交易账户ID」两个搜索框 | `pendingCredit/list` 的 `userId` 与 `tradeAccountId` 参数按**同一列**（`musd_deposit.trade_account_id`）过滤 | `musd_deposit` 只落 `trade_account_id` 一个字段，本系统没有独立的 Privy userId 概念（`user_deposit_addresses.user_id` 实际存的也是 tradeAccountId）。两个框在数据上等价 |
| 待上账明细「待上账额（USD）」总卡 | `pendingCredit/summary` 新增 `data.total` 聚合块 | 已实现 |
| MUSD 钱包明细「占 Safeheron 存储」列 | `assets/musd` 的 `wallets[].sharePercent` | 已实现 |
| 待上账明细「用户ID」列 | 列表行只返回 `tradeAccountId`，未单独返回 `userId` | 同上：本系统无独立 userId，`tradeAccountId` 即用户标识 |

---

## 零、V4.4 资产工作台 API

> 管理端新增页面路由：`/:lng/asset-v44/workbench`。
> 页面通过以下只读接口读取真实数据，不把 Vercel 静态原型中的 Mock 金额当作线上数据。

### 0.1 GET /assets/stat

**资产统计总账**：返回 Safeheron 真实 U 储备、用户充值地址的链上待归集余额、MUSD 用户负债和储备覆盖率。

**真实数据源**：

- `platform_wallets` 中 `sol_collect` / `withdraw_hot` 对应的 Safeheron Vault Account，通过 `/v1/account/coin/list` 实时查询 USDC/USDT；
- `user_deposit_addresses` 活跃地址，通过 Solana/EVM/TRON 链上余额批量查询；
- MUSD Solana mint 的链上持有人枚举，排除创世未发行地址和平台内部地址。

**重要边界**：当前没有渠道后台余额的 D1 表或渠道适配器，`data.dataSources.channelBackend.available=false`，不会填充原型中的渠道 Mock 数字。14 日趋势来自 `asset_daily_snapshots`；首次部署后按日快照逐步积累，历史不足 14 日时只返回已有天数。

**返回结构（节选）**：

```json
{
  "success": true,
  "data": {
    "summary": {
      "realUReserve": "2526000.0000",
      "userMusdLiability": "3180000.0000",
      "pendingCollection": "106040.0000",
      "reserveCoverageRate": "79.43%",
      "assetTotal": "6360040.0000"
    },
    "wallets": [
      {
        "group": "collection",
        "walletId": "...",
        "walletName": "Safeheron 归集钱包",
        "custody": "Safeheron MPC",
        "address": "...",
        "balances": [{ "chainId": "TRON", "token": "USDT", "balance": 1842000, "source": "safeheron" }],
        "totalUsd": 2526000,
        "error": null
      }
    ],
    "pendingCollection": {
      "total": "106040.0000",
      "addressCount": 182,
      "assets": [{ "chainId": "TRON", "token": "USDT", "amount": "51540.0000", "addressCount": 120 }]
    },
    "musd": { "userLiability": "3180000.0000", "holderCount": 48, "unattributedHolderCount": 0 },
    "dataSources": {
      "safeheron": { "available": true, "walletCount": 2 },
      "userDepositOnchain": { "available": true, "addressCount": 182 },
      "musdOnchain": { "available": true },
      "channelBackend": { "available": false, "reason": "No channel balance adapter is configured" }
    }
  }
}
```

### 0.1.1 GET /assets/stat/export

导出 `asset_daily_snapshots` 中的资产趋势 CSV。响应为 `text/csv` 附件，字段为
`date,realUReserve,pendingCollection,userMusdLiability,reserveCoverageRate`。该接口只读，不触发链上操作。

### 0.2 GET /gas/monitor

**Gas 实时监控**：读取 Safeheron Gas Wallet、Safeheron Activation Gas Wallet、Safeheron Gas Service、CatFee、Privy Gas Sponsorship 和 TronSave 的账户状态。Activation Gas Wallet 通过 `SAFEHERON_TRON_ACTIVATE_WALLET_ID` 查询余额；TronSave 当前只有定时告警适配器，没有余额读取适配器，因此保留账户行并返回原因。

`rules.records`、`alerts.records`、`topups.records` 分别来自 `gas_monitor_rules`、`gas_monitor_alerts`、`gas_topup_records`。此 GET 接口不会触发补水或任何链上写操作。

`data.autoTopup` 字段（原型「自动补水设置」按钮对应的当前状态）：

```json
{
  "autoTopup": {
    "global": true,
    "accounts": [
      { "accountKey": "catfee", "coinKey": "TRX", "override": true, "topupAmount": "10" }
    ]
  }
}
```

| 字段 | 说明 |
|------|------|
| `global` | env `GAS_WALLET_AUTO_TOPUP_ENABLED` 的当前值（默认 `true`） |
| `accounts[].accountKey` | 服务方级别键，当前仅 `catfee` 会被 cron 巡检实际消费 |
| `accounts[].override` | 管理端显式设置的开关；`null`/缺失 = 未设置过，跟随 `global` |
| `accounts[].topupAmount` | 管理端设置的单次补水目标值（仅作展示，暂未接入执行器的资助额度） |

⚠️ **Activation Gas Wallet 没有自动补水巡检逻辑**——`checkAndTopUpGasWallet` 的资助目标列表当前只有 CatFee 一项；Activation 只能通过 [0.2.3 人工补水](#023-post-gasmonitortopup) 操作，`accounts` 里不会出现 `accountKey=activation` 的行。

### 0.2.1 POST /gas/monitor/rule/save

保存 P1/P2 监控规则，不触发资金操作。

```json
{
  "accountKey": "safeheron-gas-wallet",
  "accountName": "Safeheron Gas Wallet",
  "provider": "Safeheron",
  "coinKey": "TRX",
  "p1Threshold": "800",
  "p1Operator": "lte",
  "p1IntervalMinutes": 15,
  "p2Threshold": "1500",
  "p2Operator": "lte",
  "p2IntervalMinutes": 60,
  "responsible": "dev.liu@mullet",
  "enabled": true
}
```

`p1Operator`/`p2Operator` 当前保存 `lte` 和 `gte_percent`；监控执行器目前只对 `lte` 余额规则执行告警，`gte_percent` 规则需要对应服务方的额度百分比指标适配器后才会生效。

### 0.2.2 POST /gas/monitor/auto-topup/save

**自动补水设置**（原型 Gas 监控表格「自动补水设置」按钮）。仅保存偏好，不触发资金操作，也不会立即执行补水——生效时机是下一轮 cron 巡检（`checkAndTopUpGasWallet`）。

**请求体**：

```json
{ "accountKey": "catfee", "coinKey": "TRX", "autoTopupEnabled": true, "topupAmount": "10" }
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `accountKey` | string | 是 | **只接受 `'catfee'`**；其他值一律 400（无自动巡检逻辑可消费，防止误配置） |
| `coinKey` | string | 是 | 当前仅 `TRX` |
| `autoTopupEnabled` | boolean | 是 | 该账户是否开启自动补水；`false` 时该账户永远不自动补水，无论全局开关状态 |
| `topupAmount` | string | 否 | 单次补水目标值（TRX），暂仅作展示 |

**返回**：`{ "success": true, "data": { "accountKey", "coinKey", "autoTopupEnabled", "topupAmount" } }`

**生效逻辑**（`gas_monitor_rules.auto_topup_override`）：

- 从未调用过本接口 → `override=NULL` → 跟随 env `GAS_WALLET_AUTO_TOPUP_ENABLED` 全局开关（默认 `true`）
- 调用过 → `override=true/false` → 覆盖全局开关，仅对该账户生效
- 这个可空覆盖位是刻意设计：早期迁移曾给该字段设 `NOT NULL DEFAULT false`，会让所有既有账户在迁移执行的瞬间被静默改成"关闭自动补水"，即使生产 env 是 `true`。现在只有管理员真正点过这个按钮，才会覆盖全局默认行为。

### 0.2.3 POST /gas/monitor/topup

人工 Gas 补水。除共享管理鉴权外，必须提供按人分发的操作员 token；body 中不得传 `operator` 作为身份来源。

**请求头**：

| Header | 必填 | 说明 |
|--------|------|------|
| `X-API-Key` | 网关直连时是 | 共享后台管理 key；管理网关通常自动注入 |
| `X-Operator-Token` | 是 | `operatorId:operatorKey`，由 `ADMIN_OPERATOR_KEYS` 注册表校验 |
| `X-Idempotency-Key` | 是 | 本次人工动作唯一号，最大 120 字符；重试不会重复创建 Safeheron 交易或审计记录 |

`ADMIN_OPERATOR_KEYS` 的配置格式为 `alice:key1,bob:key2`。接口只把 token 中经过注册表校验的 `operatorId` 写入 `gas_topup_records.operator`，不记录 token 原文。

**请求体**：

```json
{
  "target": "activation",
  "coinKey": "TRX",
  "amount": "50",
  "note": "activation wallet replenishment"
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `target` | string | 是 | `activation`：Safeheron Vault → Activation Gas Wallet；`catfee`：Safeheron Gas Wallet → CatFee 固定充值地址 |
| `coinKey` | string | 是 | 当前仅支持 `TRX` |
| `amount` | string | 是 | 正十进制 TRX 数量；服务端读取源钱包余额并拒绝余额不足 |
| `note` | string | 否 | 审计备注，不用于身份识别 |

Activation 目标使用服务端配置的 `SAFEHERON_TRON_ACTIVATE_WALLET_ID/ADDRESS`，CatFee 目标使用服务端配置的 `CATFEE_RECHARGE_ADDRESS` 和 `CATFEE_RECHARGE_WHITELIST_KEY`；调用方不能自定义收款地址或 whitelist。成功响应包含 `operator`、`txKey`、目标和审计方式 `manual-vault`/`manual-whitelist`。

### 0.3 GET /gas/spend

**Gas 消耗汇总**：

- `ownWallet`：来自 `gas_transactions` 的 confirmed 自有钱包链上交易，支持按链和按日统计；
- `serviceProvider`：Privy Gas Sponsorship、CatFee、TronSave 的自建/服务方每日累计，`detailAvailable=false`，不伪造逐笔明细；结果同步写入 `gas_provider_daily_spend`，按 provider + 日期幂等覆盖。

查询参数：`days`，默认 30，最大 90。

**返回结构**：

```json
{
  "success": true,
  "data": {
    "range": { "days": 30, "since": 1767065900000, "until": 1767065966000 },
    "ownWallet": {
      "total": "0.00123450",
      "transactionCount": 12,
      "byChain": [{ "chainId": "SOL", "gasCurrency": "SOL", "amount": "0.00080000", "txCount": 8 }],
      "byDay": [{ "date": "2026-07-26", "amount": "0.00050000", "txCount": 3 }],
      "detailAvailable": true
    },
    "serviceProvider": {
      "todayUsd": "12.3400",
      "today": { "privyGasSponsorshipUsd": "5.0000", "catfeeUsd": "4.0000", "tronsaveUsd": "3.3400" },
      "detailAvailable": false,
      "note": "服务方仅提供每日累计或自建计账，无法提供逐笔链上明细"
    },
    "updatedAt": 1767065966000
  }
}
```

### 0.4 GET /gas/transactionList

**Gas 费交易明细分页列表**。

**查询参数**（均可选）：

| 参数 | 类型 | 说明 |
|------|------|------|
| `txHash` | string | 按 TxHash 模糊搜索 |
| `walletAddress` | string | 按来源/目标地址模糊搜索 |
| `chainId` | string | 按链网络精确筛选 |
| `txType` | string | 按交易类型筛选 |
| `status` | string | 按状态筛选 |
| `current` / `pageSize` | number | 分页（默认 1/20，最大 100） |

**返回字段（每条 records）**：`txId`、`txHash`、`fromAddress`、`toWallet`、`chainId`、`gasCurrency`、`amount`、`status`、`tradedAt` 等（具体以响应为准）。

---

## 零、通用约定

- **金额单位**：链上数量以 **6 位微单位字符串** 入库（如 `"100500000"` = 100.5）。列表/明细接口返回时已折算为人类可读的小数字符串（如 `"100.5000"`）。
- **时间戳**：均为毫秒 `number`。
- **分页**：`current`（默认 1）、`pageSize`（默认 20，最大 100）；返回 `{ records, total, current, pageSize, pages }`。
- **链网络 chainId**：`SOL` / `ETH` / `BSC_BNB` / `TRON`（部分接口接受 `Solana`/`Ethereum`/`Tron` 别名）。
- **统一返回**：成功 `{ "success": true, "data": ... }`；失败 `{ "success": false, "code": <int>, "msg": <string> }`。

---

## 一、归集管理 API

> 资产归集：将用户子钱包的 USDC/USDT 归集到平台金库（USDC 冷钱包 / LB-LD）。
> 执行引擎为 **策略驱动**（cron `2-59/5 * * * *`）：按策略的 *间隔 / 触发额 / 单次最大钱包数 / Gas 闸门* 自动建任务并执行；明细落 `collection_transactions`。
> **手动归集** 走同一执行器，针对勾选地址立即建任务执行。

---

### 1.1 GET /collection/pendingList

**待归集列表（Tab：待归集）** — **链上实查口径**：候选池取自全量活跃存款地址（`user_deposit_addresses`，
SOL/ETH/TRON）× 该链支持的币种组合（ETH 地址额外叠加 BSC，同地址不同网络），逐一实查链上余额
（SOL 合并 `getMultipleAccounts` / EVM Multicall3 / TRON 分块 `eth_call`），**仅返回链上余额 > 0 的行**，
过滤后内存分页。
> ⚠️ **2026-07-06 起不再用 `user_balances` 选候选**：那张账本只有 SOL_USDC 一条入金路径会写
> （`deposit-monitor.ts` 的 `isSolanaUsdc` 分支），ETH/BSC/TRON/SOL_USDT 全部走"direct 模式"只发
> MUSD 不上账本——按账本选候选会导致这些链的存款永远不出现在待归集列表里，哪怕链上明明有余额、
> 归集执行器（本就不依赖账本）照常能收走。改为跟归集执行器同源，直接扫活跃地址。
> **快照缓存**：实查结果按筛选条件缓存 60s（KV），刷新/翻页复用不重复扫链；`?refresh=1` 强制重扫；
> 响应 `data.scannedAt` 为快照时间戳。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `userId` | string | 否 | 按用户ID模糊搜索 |
| `tradeAccountId` | string | 否 | 按交易账户ID模糊搜索 |
| `address` | string | 否 | 按钱包地址模糊搜索 |
| `chainId` | string | 否 | 按链网络精确筛选（`SOL`/`ETH`/`BSC`/`TRON`；`BSC_BNB` 当兼容别名接受） |
| `token` | string | 否 | 按币种筛选。后端**自动兼容**：传纯符号 `USDC`/`USDT` 即可（自动后缀匹配底层 `SOL_USDC`/`SOL_USDT`），传完整值 `SOL_USDC` 也能精确命中。 |
| `current` / `pageSize` | number | 否 | 分页 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `userId` | 用户ID |
| `tradeAccountId` | 交易账户ID |
| `address` | 用户钱包地址 |
| `chainId` | 链网络 |
| `token` | 币种 |
| `pendingAmount` | 待归集数量 = **链上实查余额**（人类可读，4 位小数） |
| `source` | 恒为 `onchain`（查询失败的行直接不返回，下一轮/`?refresh=1` 重新全量扫，不再有可能虚高的账本回退值） |

**返回示例**：

```json
{
  "success": true,
  "data": {
    "records": [
      { "userId": "用户ID1", "tradeAccountId": "交易账户ID-001", "address": "2ux2...z8A1", "chainId": "SOL", "token": "USDC", "pendingAmount": "24.0000" }
    ],
    "total": 197, "current": 1, "pageSize": 20, "pages": 10
  }
}
```

---

### 1.2 POST /collection/manualCollect

**手动归集（批量）** — 待归集页勾选行后触发，按 `(chainId, token)` 分组，每组建一个归集任务，任务行**同步立即创建**（`status=running`），实际广播+归集在后台异步执行（不受策略阈值限制，`minAmount=0`）。`token` 传裸符号（`USDT`）或带链前缀（`ETH_USDT`，即待归集列表原样回传）均可，后端自动剥前缀。

> ⚠️ **2026-07-07 起改为异步执行，响应不再带最终结果**：此前是同步 `await` 完整链路（发MUSD+Privy签名+RPC广播+D1写库，耗时可达数秒~十几秒）才返回响应——若调用方网络超时/断开，Workers 会取消尚未受 `waitUntil` 保护的执行，可能正卡在"链上广播已成功、账本还没来得及写"那一刻，造成真实成交但归集台账空白。现改为 `taskId` 同步预生成 + 任务行立即落库（这一步足够快，不受断连影响），真正的 sweep 丢进 `ctx.waitUntil` 后台跑。**响应里的 `tasks` 只是任务 ID 占位，不含 `successCount`/`totalAmount`——前端需轮询 [1.4 归集任务明细](#14-get-collectiontaskdetail) 获取最终结果**（通常几秒到几十秒内跑完，多地址会更久）。

**请求体（批量，推荐）**：

```json
{ "rows": [ { "address": "2ux2...z8A1", "chainId": "SOL", "token": "USDC" } ] }
```

**请求体（兼容单个）**：

```json
{ "userId": "用户ID1", "chainId": "SOL", "token": "USDC" }
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `rows[].address` | string | 是（批量） | 用户钱包地址 |
| `rows[].chainId` | string | 是（批量） | 链网络 |
| `rows[].token` | string | 否 | 币种，默认 `USDC` |
| `userId` | string | 是（单个） | 用户ID；自动解析其在该链的存款地址 |
| `chainId` | string | 是（单个） | 链网络 |

**返回示例**：

```json
{
  "success": true,
  "data": {
    "tasks": [
      { "taskId": "DCRJ202606291230_0042", "chainId": "SOL", "token": "USDC" }
    ],
    "message": "已创建 1 个归集任务，正在后台执行——请稍后查看归集明细获取最终结果"
  }
}
```

---

### 1.3 GET /collection/taskList

**归集任务列表（Tab：归集任务）**

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `taskId` | string | 否 | 任务ID模糊搜索 |
| `chainId` | string | 否 | 按链网络精确筛选 |
| `token` | string | 否 | 按币种精确筛选 |
| `current` / `pageSize` | number | 否 | 分页 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `taskId` | 归集任务ID（如 `DCRJ2026...`） |
| `totalWallets` | 归集账户数 |
| `chainId` | 链网络 |
| `token` | 币种 |
| `totalAmount` | 尝试归集的总数量（4 位小数）——成功 + 失败都计入同一字段，避免 `failCount>0` 时显示 0 被误读成"啥也没干"；具体成功/失败各多少看 `successCount`/`failCount`，失败明细去归集明细接口按 `status=confirmation_failed` 查 |
| `plannedAmount` | 本批计划/尝试归集金额（4 位小数） |
| `actualAmount` | 已确认实际归集金额（4 位小数） |
| `gasAmount` / `gasCurrency` | 已确认 Gas 合计及币种 |
| `successCount` | 归集成功笔数 |
| `failCount` | 失败笔数 |
| `status` | `pending` / `running` / `completed` / `failed` |
| `createdAt` | 任务生成时间（ms） |
| `updatedAt` | 最后更新时间（ms） |

---

### 1.4 GET /collection/taskDetail

**归集任务明细（KPI + 明细列表）** — 点击「查看明细」进入。**明细已严格按 `taskId` 限定到本任务**。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `taskId` | string | **是** | 归集任务ID |
| `txHash` | string | 否 | 按 TxHash 模糊搜索 |
| `walletAddress` | string | 否 | 按用户钱包/到账地址模糊搜索 |
| `status` | string | 否 | 按明细状态筛选 |
| `current` / `pageSize` | number | 否 | 分页 |

**返回结构**：

```json
{
  "success": true,
  "data": {
    "task": {
      "taskId": "DCRJ202602280001345",
      "chainId": "TRON",
      "token": "USDT",
      "createdAt": 1767065966000,
      "updatedAt": 1767065966000,
      "status": "completed"
    },
    "kpi": {
      "totalWallets":   131,
      "successWallets": 56,
      "failWallets":    75,
      "totalAmount":    "971.5321",
      "successAmount":  "971.5321",
      "failAmount":     "0.0000"
    },
    "transactions": {
      "records": [
        {
          "txId": "ct_xxx",
          "txHash": "3DFGSA33...4142SFG",
          "fromAddress": "0x12345...345678",
          "toWallet": "0x12345...345678",
          "amount": "41.0000",
          "gasFee": "0.00041",
          "status": "confirmed",
          "uiStatus": "确认完成",
          "collectedAt": 1767065966000
        }
      ],
      "total": 131, "current": 1, "pageSize": 20, "pages": 7
    }
  }
}
```

> `gasFee`：按链换算成人类可读单位（8 位小数）——ETH/BSC 取链上回执 `gasUsed × effectiveGasPrice`（ETH/BNB）；SOL 取 `getTransaction` 的 `meta.fee`（SOL）；TRON 取原生 `wallet/gettransactioninfobyid` 的 `fee` 字段（TRX，非 tron_jsonrpc 的 EVM 兼容层，量纲明确）。查询失败或广播未成功时为 `null`，前端应显示 `--` 而非 0。

**明细状态枚举（`status` → `uiStatus`）**：

| status | uiStatus |
|--------|----------|
| `pending_packing` | 待打包 |
| `packing_failed` | 打包失败 |
| `packing_success` | 打包成功待确认 |
| `on_chain_confirming` | 链上确认中 |
| `confirmed` | 确认完成 |
| `confirmation_failed` | 确认失败 |

---

### 1.5 GET /collection/strategy/list

**归集策略列表**（无需参数）

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `strategyId` | 策略ID |
| `name` | 策略名称 |
| `chainId` | 链网络 |
| `chainName` | 链中文名（Solana/Ethereum/Tron/BNB Chain） |
| `token` | 币种 |
| `triggerAmount` | 触发归集余额（4 位小数） |
| `maxStorageAmount` | 单地址最高存储值；超过此值立即归集（4 位小数，可空） |
| `collectionMode` | `single`（单笔）/ `multi`（多笔） |
| `maxWalletsPerTask` | 单次归集最大钱包数 |
| `intervalMinutes` | 归集任务间隔（分钟） |
| `strategy` | 策略显示（如 `每3min`） |
| `maxGasFee` | Gas 费最大可接受值 |
| `status` | `active` / `disabled` |
| `uiStatus` | 启用 / 禁用 |
| `enabled` | boolean，`status === 'active'`（前端状态列兼容字段） |
| `createdAt` / `updatedAt` | 时间（ms） |

---

### 1.6 POST /collection/strategy/save

**新增归集策略**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | string | **是** | 策略名称 |
| `chainId` | string | **是** | `SOL`/`ETH`/`BSC_BNB`/`TRON` |
| `token` | string | **是** | `USDC`/`USDT`... |
| `triggerAmount` | number | 否 | 余额触发阈值（如 `5`） |
| `collectionMode` | string | 否 | `single`（默认）/ `multi`（当前与 single 同路径执行，见 §4） |
| `maxWalletsPerTask` | number | 否 | 单次最大钱包数，默认 20 |
| `intervalMinutes` | number | 否 | 归集间隔（分钟），默认 3 |
| `maxGasFee` | number | 否 | Gas 闸门：打包成本高于此值时本轮暂停（EVM 生效，单位为 native，如 ETH） |
| `maxStorageAmount` | number | 否 | 单地址最高存储值；超过后立即归集 |
| `enabled` | boolean | 否 | 是否启用，默认 `true` |

**返回**：`{ "success": true, "data": { "strategyId": "CS_xxx" } }`

---

### 1.7 POST /collection/strategy/update

**编辑归集策略**：`strategyId`（必填）+ 任意可更新字段（同 save，均可选）。

**返回**：`data: { strategyId, status, uiStatus }`（更新后的状态）；`strategyId` 不存在时返回 404。

---

### 1.8 POST /collection/strategy/toggle

**启用/禁用归集策略**

| 字段 | 类型 | 说明 |
|------|------|------|
| `strategyId` | string | 策略ID |
| `action` | string | `enable` / `disable` |

**返回**：`data: { strategyId, status, uiStatus }`（更新后的状态，前端可直接用，无需再拉 list）；`strategyId` 不存在时返回 404。

> 禁用后该 `(chainId, token)` 策略不再触发自动归集。**若某条链一条 active 策略都没有，执行器回退到全量兜底 sweep**（防止资金停止归集）。

---

### 1.9 POST /wallet/reportActive

**用户活跃上报（标热收款地址）** — 前端在**用户登录 / 打开 App** 时调用一次，后端把该用户名下所有链的收款地址（SOL、ETH——同地址自动含 BSC、TRON 共三个地址）标记为"热钱包"，**4 小时**内被入金检测（每 ~10s 一轮）优先扫描。

> **为什么需要**：入金检测只扫"热"地址（控制 RPC 成本）。此前热标记只在用户打开充值页时写入——用户**从交易所直接提现到入金地址、不打开充值页**时地址不热，入金长时间检测不到（实测 TRON 一笔 5.123 USDT 因此滞留半天）。登录即上报后，这个洞被堵上：用户只要打开过 App，4 小时内到账的入金都会被秒级检测。

**请求体**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `tradeAccountId` | string | **是** | 交易账户ID |

**返回示例**：

```json
{ "success": true, "data": { "tradeAccountId": "113135599", "marked": 5, "ttlSeconds": 14400 } }
```

| 字段 | 说明 |
|------|------|
| `marked` | 本次标热的 (链, 地址) 数量（ETH 地址会同时标 ethereum/bsc 两条链，故通常 ≥ 地址数） |
| `ttlSeconds` | 热标记有效期（秒），到期后需再次上报（用户重新打开 App 自然触发） |

> 幂等，可重复调用（重复调用相当于续期 4 小时）。频率建议：登录/回到前台时各一次即可，无需轮询。

---

## 二、热钱包监控 API

> 对应 D1 `hot_wallet_watch` 表（每行的唯一键是 **`(chainId, walletAddress, token)`**，不是单纯
> `(chainId, token)`）。供「热钱包监控」后台面板使用：**同一条链上常有多个不同用途的钱包**（如 SOL 上的
> MUSD 管理钱包 / 出金热钱包(L1) / LB-LD 归集金库，地址各不相同），每个钱包各自成卡片、独立监控，互不覆盖。
> `label` 是给某一行起的人话名字（如「出金热钱包(L1)」「MUSD 结算钱包（成交结算）」），纯展示用，不参与
> 唯一性判断。
>
> ⚠️ **`/list` 的卡片分组键是 `(chainId, walletAddress)`，不含 `label`**：如果同一个地址被 `addToken`
> 用了两个不同的 `label`（例如同一地址既是「Gas 水龙头」的 SOL 原生 gas 来源、又被当作「LB/LD 归集金库
> （温钱包 MUSD）」监控 MUSD 余额），`/list` 只会显示其中一行的 `label`（取决于 D1 返回顺序，通常是先
> 插入的那行），另一个 `label` 不会丢监控数据、但不会单独显示——这是已验证的实际行为，加 `addToken` 时
> 同一地址尽量只用一个 `label`，避免这种"卡片标题对不上其中一个币种用途"的观感问题。
>
> 余额为**实时链上查询**（不落库缓存），阈值判断与状态徽标全部由后端计算返回，前端直接展示即可。
> **告警渠道**：暂时复用现有 Lark webhook（`env.LARK_WEBHOOK_URL`），由后台 cron（`*/10 * * * *`）巡检，
> 状态发生变化（如 正常→超低、超低→正常）时才推送一次，避免同一异常每轮刷屏；查询失败的行本轮跳过、
> 保留上次状态，下一轮重试。
> **与 `cron/wallet-monitor.ts` 的关系**：那边是运维写死在代码里的固定巡检（faucet/LB-LD/出金
> 热钱包/MUSD 四钱包，各自独立 Lark webhook），本模块是同数据来源的**管理后台可自助配置**版本，统一存
> 同一张 `hot_wallet_watch` 表。新增监控项**不需要改代码**，调 `addToken` 即可。`wallet-monitor.ts`
> 里原有的写死监控项已通过 `migrateLegacy`（见 §2.5）**一次性迁移完成**（已验证 16 组卡片、地址与阈值均
> 与旧巡检一致），之后按需直接在本表上增删即可，`migrateLegacy` 无需再调用。

---

### 2.1 GET /hotWalletMonitor/list

**监听列表（后台面板主视图）** — 按钱包（chainId+walletAddress）分组，每组含该钱包下所有监听币种的实时余额与状态（无需参数）。已实测验证：当前返回 16 组卡片，地址/阈值与旧版 `wallet-monitor.ts` 逐一核对一致。

**排序**：底层查询按 `lastAlertedAt` 降序（最近一次状态变化告警的行排最前；从未触发过告警的行 `lastAlertedAt=null`，排最后）。分组卡片的先后顺序、以及前端展平成「实时预警」明细表时的行顺序，均随之呈现"最新触发在上面"，不再是裸的建表插入顺序。

**返回结构**：

```json
{
  "success": true,
  "data": [
    {
      "label": "出金热钱包(L1)",
      "chainId": "SOL",
      "address": "GfCQnKkCcQMJtGzLzpDahC8bro6ewq1FLicgMXgsiyEF",
      "totalBalance": 49.08,
      "tokens": [
        { "token": "USDC", "balance": 33.064803, "status": "low", "lowThreshold": "200", "highThreshold": null, "lastAlertedAt": 1783670400000 },
        { "token": "USDT", "balance": 16, "status": "low", "lowThreshold": "200", "highThreshold": null, "lastAlertedAt": 1783670400000 },
        { "token": "SOL", "balance": 0.0199, "status": "low", "lowThreshold": "0.05", "highThreshold": null, "lastAlertedAt": null }
      ]
    }
  ]
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `label` | string | 钱包人话标识（展示用，如「MUSD 结算钱包（成交结算）」），未设置时为空字符串 |
| `chainId` | string | 链网络：`ETH` / `BSC` / `SOL` / `TRON` |
| `address` | string | 该卡片对应的具体钱包地址（同一链上不同钱包各自独立成卡片） |
| `totalBalance` | number | 该钱包下所有监听币种余额之和（稳定币/原生币混合汇总，仅供卡片顶部粗略展示） |
| `tokens[].token` | string | 币种：稳定币 `USDT`/`USDC`/`MUSD`，或链的原生 gas 符号 `SOL`/`ETH`/`BNB`/`TRX` |
| `tokens[].balance` | number | 实时链上余额 |
| `tokens[].status` | string | `normal`（正常）/ `low`（超低）/ `high`（超高） |
| `tokens[].lowThreshold` | string\|null | 超低阈值，`null` = 未监控超低方向 |
| `tokens[].highThreshold` | string\|null | 超高阈值，`null` = 未监控超高方向 |
| `tokens[].lastAlertedAt` | number\|null | 最近一次状态变化（如 正常→超低）的时间戳（毫秒），由后台 cron 巡检时写入；从未变化过 = `null` |

---

### 2.2 POST /hotWalletMonitor/addToken

**添加监听币种**（对应表单「添加监听币种」按钮）— 幂等：`(chainId, walletAddress, token)` 已存在则更新 `label` 与阈值，不会产生重复行。可反复调用为同一条链添加多个不同地址的钱包。

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `label` | string | 否 | 钱包人话标识，展示用（如「出金热钱包(L1)」） |
| `chainId` | string | **是** | `ETH` / `BSC` / `SOL` / `TRON` |
| `token` | string | **是** | 稳定币 `USDT`/`USDC`/`MUSD`（MUSD 仅 SOL），或原生 gas `SOL`/`ETH`/`BNB`/`TRX`（TRON 稳定币目前仅支持 USDT） |
| `walletAddress` | string | **是** | 被监控的钱包地址 |
| `lowThreshold` | number\|string | 否 | 超低阈值，不传 = 不监控超低方向 |
| `highThreshold` | number\|string | 否 | 超高阈值，不传 = 不监控超高方向 |

**返回**：`{ "success": true }`

---

### 2.3 POST /hotWalletMonitor/setAlert

**设置预警阈值**（对应表单「设置预警」按钮）— 仅更新阈值，钱包须已通过 `addToken` 添加。按 `(chainId, walletAddress, token)` 精确定位——同链多个钱包时必须带上 `walletAddress` 才能改到正确的那一个。

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `chainId` | string | **是** | 链网络 |
| `walletAddress` | string | **是** | 钱包地址（区分同链多个钱包） |
| `token` | string | **是** | 币种 |
| `lowThreshold` | number\|string\|null | 否 | 超低阈值；传 `null` 取消超低方向监控；不传则保留原值 |
| `highThreshold` | number\|string\|null | 否 | 超高阈值；传 `null` 取消超高方向监控；不传则保留原值 |

**返回**：`{ "success": true }`；该 `(chainId, walletAddress, token)` 未监听（未 `addToken`）→ `404`。

---

### 2.4 POST /hotWalletMonitor/removeToken

**移除监听币种**（按 `(chainId, walletAddress, token)` 精确定位）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `chainId` | string | **是** | 链网络 |
| `walletAddress` | string | **是** | 钱包地址 |
| `token` | string | **是** | 币种 |

**返回**：`{ "success": true }`；不存在 → `404`。

---

### 2.5 POST /hotWalletMonitor/migrateLegacy

**一次性迁移** `cron/wallet-monitor.ts` 里写死的监控项到本表——Gas 水龙头（ETH/BSC/TRON/SOL 原生 gas）、
LB/LD 归集金库（各链稳定币+gas+MUSD 温钱包）、出金热钱包(L1)（各链稳定币+gas）、MUSD 四钱包（管理/结算/代理返佣/活动），
统一起友好 `label` 后灌入 `hot_wallet_watch`。**幂等**（底层按 `addToken` 同一套 upsert 逻辑），重复调用安全，不会重复插入。
地址读取与 `wallet-monitor.ts` 完全相同的一批 env secrets；某条链未配置对应地址则自动跳过（不报错）。

**请求**：无参数（`POST` 空 body 即可）

**返回**：

```json
{
  "success": true,
  "data": {
    "migrated": [ "Gas 水龙头 / ETH ETH", "LB/LD 归集金库 / SOL USDC", "MUSD 结算钱包（成交结算） / SOL MUSD", "..." ],
    "skipped": [ "LB/LD TRON（LB_LD_TRON_ADDRESS 未配置）" ]
  }
}
```

| 字段 | 说明 |
|------|------|
| `data.migrated` | 本次成功写入/更新的项，格式 `"{label} / {chainId} {token}"` |
| `data.skipped` | 因对应 env 地址未配置而跳过的分组（附原因），不算错误 |

> ⚠️ 迁移后阈值与 `wallet-monitor.ts` 里原有阈值完全一致（如实反映当前真实资金状况）；
> 如果这些钱包本来就余额偏低，迁移当轮 cron（`*/10 * * * *`）会把大量 `normal→low` 的状态变化当作
> 首次告警一次性推给 Lark，属预期行为，不是重复刷屏。

---

## 三、入金补单 API

> 管理员对「链上已到账、但业务漏上账」的用户一次性补录：填交易账户ID + 链网络 + TxHash → 校验归属与是否已上账 → **校验通过即发放 MUSD + 通知交易系统上账**。
> 补单状态：`WAIT_CALLBACK`（待回调/未上账）→ `RECEIPT`（已到账）。
> 底层复用统一发币上账闭环（`services/manual-credit.ts`，与 `POST /api/musd/manual-credit` 同一路径，幂等防双发）。

---

### 3.1 GET /depositFillOrder/list

**补单分页列表**

**查询参数**：`account` / `tradeAccountId`、`fillOrderNo`、`status`（`WAIT_CALLBACK`\|`RECEIPT`）、`startTime`/`endTime`（ms）、`current`/`pageSize`。

**返回字段（每条 records）**（节选）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | number | 记录ID |
| `fillOrderNo` | string | 补单号（`DFO_时间戳_随机`） |
| `tradeAccountId` | string\|null | 交易账户ID |
| `tradeAccountAddress` | string\|null | 交易账户入金地址 |
| `actualAmount` | number\|null | 实际入金金额（USDC） |
| `receiptAmount` | number\|null | 到账金额（上账成功后回填） |
| `symbol` / `baseCurrency` | string | `USDC` / `USD` |
| `txHash` | string\|null | 链上 TxHash |
| `channelOrderNo` | string\|null | 复用为 MUSD 发放 txHash（补单上账成功后回填） |
| `isCollected` | boolean | 是否已归集 |
| `remark` | string\|null | 备注 |
| `status` | string | `WAIT_CALLBACK` \| `RECEIPT` |
| `createTime` / `updateTime` | number\|null | 时间（ms） |

---

### 3.2 GET /depositFillOrder/detail

**补单详情** — 查询参数 `id`（必填）；返回单条记录结构。错误：`{"success":false,"code":404,"msg":"Fill order not found"}`。

---

### 3.3 GET /depositFillOrder/validateTxHash

**校验 TxHash 是否属于指定交易账户、且未上账**（补单表单实时校验）。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `txHash` | string | **是** | 链上交易 Hash |
| `tradeAccountId` | string | **是** | 交易账户 ID |

**返回结果矩阵**：

| 场景 | `data.valid` | `data.reason` | 说明 |
|------|-------------|--------------|------|
| TxHash 属于该账户且未上账 | `true` | — | 校验通过，可补单，返回入金详情 |
| **不在系统内的 Hash，链上取证通过** | `true` | `ONCHAIN_VERIFIED` | **补单核心场景（检测服务漏抓）**：链上确认转入本账户收款地址的 USDC/USDT 且未上账；返回 `toAddress`/`amount`（应回填表单）/`chainId`/`tokenId` |
| TxHash 属于其他账户 | `false` | `WRONG_ACCOUNT` | 链上/库内接收地址与该账户收款地址不一致 |
| **TxHash 已上账/已发币** | `false` | `ALREADY_CREDITED` | **已执行入金流程，不可重复补单（防双发）** |
| 检测服务已抓到、自动处理中 | `false` | `IN_PIPELINE` | 勿补单，防与自动上账赛跑双发；卡死可走原始 manual-credit 强推 |
| 链上无此交易 / 签名格式无效 | `false` | `NOT_FOUND_ONCHAIN` | Hash 编造/输错/链选错 |
| 交易不含 USDC/USDT 转账 | `false` | `NO_STABLE_TRANSFER` | 如误填了 MUSD 发放等其他交易 |
| 交易在链上执行失败（reverted） | `false` | `TX_FAILED` | 无实际到账 |
| RPC 故障 | `false` | `RPC_ERROR` | 稍后重试；save 侧 fail-closed 拒绝发币 |
| 无法识别的 Hash 格式 | `false` | `UNSUPPORTED_HASH` | 非 SOL 签名/0x EVM 哈希/TRON 交易ID |
| 账户无入金地址 | `false` | — | 404 |

> **链上取证（SOL / ETH / BSC / TRON）**：按 Hash 形态路由——base58 → Solana
> `getTransaction`（Ankr 优先，历史缺失自动回退官方公共 RPC——Ankr 节点不保留几天前的交易），
> 解析 pre/post token balances 入账增量；`0x`+64hex → EVM（先 ETH 后 BSC 找 receipt）、
> 裸 64hex → TRON（Ankr `tron_jsonrpc`），解析 Transfer 事件日志。均比对用户
> `user_deposit_addresses` 登记地址（SOL 另含 Privy 收款钱包），金额统一归一 6 位微单位
> （BSC 稳定币 18 位精度自动换算）。实现见 `services/deposit-tx-verify.ts`。

**校验通过示例**：

```json
{
  "success": true,
  "data": {
    "valid": true,
    "depositId": "dep_abc123",
    "toAddress": "4AiFD3...c17w",
    "amount": "100.000000",
    "chainId": "SOL",
    "tokenId": "SOL_USDC",
    "status": "confirming"
  }
}
```

**已上账拦截示例**：

```json
{
  "success": true,
  "data": {
    "valid": false,
    "reason": "ALREADY_CREDITED",
    "msg": "该TxHash已执行入金流程（已上账/已发放MUSD），不可重复补单",
    "depositId": "DEP-MANUAL-6mP7BK8Uoz",
    "status": "completed",
    "musdTxHash": "5xZ...abc"
  }
}
```

---

### 3.4 POST /depositFillOrder/save

**新增补单（校验通过即发币+上账）**

> ⚠️ **发币前强制链上取证（fail-closed）**：带 `txHash`（Solana 签名）的新版表单，服务端会
> 重跑 3.3 的链上校验——接收地址不属于该账户 / 已上账 / 自动处理中 / 链上查不到 / RPC 故障，
> **一律 400 拒绝发币**（`msg` 含具体 reason）；且 `actualAmount` 必须与链上实际到账完全一致，
> 不一致返回 `AMOUNT_MISMATCH` 并在 `data.onChainAmount` 给出链上金额。前端校验只是体验优化，
> 安全闸门在服务端。特殊场景需绕过校验强推时走原始 `POST /api/musd/manual-credit`（仅
> refTxHash 幂等，无链上校验，慎用）。

**Content-Type**：`application/json`

**请求体（新版表单）**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `tradeAccountId` | string | **是** | 交易账户 ID |
| `tradeAccountAddress` | string | 否 | 交易账户入金地址 |
| `actualAmount` | number | **是** | 实际入金金额（USDC，人类可读） |
| `txHash` | string | 否 | 链上交易 Hash（**带 txHash 才触发发币上账**） |
| `isCollected` | boolean | 否 | 是否已归集，默认 `false` |
| `remark` | string | 否 | 备注（≤500 字符） |

**请求体（旧版兼容）**：`userOrderNo`（必填）、`voucherPicture`。旧版无 txHash，仅落库不发币。

**行为**：

1. 落 `deposit_fill_orders` 记录（`WAIT_CALLBACK`）。
2. 若带 `txHash` + `tradeAccountId`：调用统一发币上账闭环（幂等键 = `txHash`）——
   发放 MUSD → 建 `deposits` 行（Java `getPendingDeposits` 轮询上账背书）→ `completeDeposit` 上账（`user_balances` + ledger 事件）。
3. 成功 → 补单置 `RECEIPT`，回填 `receiptAmount`、`channelOrderNo`(=musdTxHash)。

**成功返回（已发币上账）**：

```json
{
  "success": true,
  "data": {
    "fillOrderNo": "DFO_1743600000000_a1b2c3",
    "status": "RECEIPT",
    "musdTxHash": "5xZ...abc",
    "depositId": "DEP-MANUAL-6mP7BK8Uoz",
    "alreadyDone": false
  }
}
```

**仅落库返回（旧版 / 无 txHash）**：

```json
{ "success": true, "data": { "fillOrderNo": "DFO_...", "status": "WAIT_CALLBACK" } }
```

**发币/上账失败返回**（补单保留 `WAIT_CALLBACK`，转人工，绝不重复发币）：

```json
{
  "success": false,
  "code": 409,
  "msg": "MUSD already issued but crediting incomplete; needs manual review (do NOT re-run to avoid double-issue)",
  "data": { "fillOrderNo": "DFO_...", "status": "WAIT_CALLBACK", "musdTxHash": "5xZ...abc", "hint": "..." }
}
```

> 等价底层接口：`POST /api/musd/manual-credit`（`{ tradeAccountId, amount(微单位), refTxHash, tokenId?, chainId?, note? }`），可用于运维直接补发。

---

## 四、待上账明细 API

> **模块位置**：资产管理 → 待上账明细
> **数据来源**：`musd_deposit` 表（MUSD 已发放到用户 MUSD 交易钱包地址，等待 Java `trade-core` 轮询
> `GET /musd-deposits/pending` 回调确认后记入用户交易账户余额，见 `privy-routes.ts`）。
> **「待上账」定义**：`notified_at IS NULL`（Java 尚未回调确认上账）且 `status != 'failed'`（排除终态失败，需走
> 入金补单人工处理，非本模块范畴）。包含三种展示状态（明细行以 `musdIssued` + `status` 区分）：
>
> - **累计中（未达最低入金额）**：`musd_issued=0`——入金 < 最低额被累计闸门扣住，**MUSD 尚未发放**
>   （无发起方、无发放交易），待同 (账户,链+币种) 累计 ≥ 最低额后随触发笔自动合并发放。
>   不会自愈（要等用户再入金），是最需要人工干预的状态。
> - `pending` / **待确认上链**：MUSD 发放交易已提交，等待 Safeheron 确认上链（分钟级自愈）。
> - `confirmed` / **待通知上账**：MUSD 已上链确认，等待 Java 轮询通知（秒级自愈）；**长期滞留
>   只有一种原因**——该 (账户,币种) 累计未达最低额被暂缓放行（放行时合并成单回调，见 §六）。
>
> **「手动上账」按钮语义**（前端应两种可干预状态都放开可点，按行状态分派动作）：
>
> | 行状态 | 自愈性 | 点击动作 |
> |--------|--------|---------|
> | 累计中（`musdIssued=0`） | ❌ 不自愈 | **按钮禁用**；不得调用 manual-credit，等待同账户同链币种累计达标后自动合并发放 |
> | 已发放且待通知上账（`musdIssued=1`） | ✅/需观察 | 调用本页 4.4 的 manual-credit 别名，仍以 `depositTxHash` 幂等，发放中/已确认的行由服务端返回 409/`alreadyDone` |
> | 待确认上链 / 待通知上账（正常） | ✅ 分钟/秒级自愈 | 无需操作 |
> **分组维度**：收款地址（`musdAddress`，即用户 MUSD 交易钱包地址）+ 链网络（`chainNetwork`，已是
> `Solana`/`Ethereum`/`Tron` 人话值，无需再做 chainId 映射）+ 币种（`coinKey` 去掉链前缀，如
> `SOL_USDC` → `USDC`）。「关联链上订单数」= 该分组下 `musd_deposit` 行数（每行对应一笔独立的入金
> → MUSD 发放）。
> ⚠️ 与「归集管理」的「待归集列表」（§1.1）是完全不同的概念：待归集是**已上账**（`user_balances`
> 已入账）但尚未从用户子钱包归集到平台金库的余额；待上账明细是**尚未上账**（还没进 `user_balances`）
> 的在途 MUSD。
> **顶部卡片集合**（§4.1）另有一个数据源：`token_configs` 表 `deposit_enabled=true` 的链+币种组合，
> 决定「哪些卡片会出现」；`musd_deposit` 只决定「每张卡片里的金额」。

---

### 4.1 GET /pendingCredit/summary

**顶部汇总卡片** — 按链网络+币种聚合待上账数额（无需参数）。

> ⚠️ **卡片集合固定，不是按有数据的分组动态出现**：返回的 records 固定对应 `token_configs` 表中
> `deposit_enabled=true` 的全部链+币种组合，即使某组合当前没有任何待上账记录也会展示一张
> `pendingAmount=0` 的卡片（而不是缺卡）。当前生产环境 `deposit_enabled=true` 的组合共 5 个：
> `ETH_USDC`、`ETH_USDT`、`SOL_USDC`、`SOL_USDT`、`TRON_USDT`（`ARB_*`、`BSC_*`、`TRON_USDC`
> 均为 `deposit_enabled=false`，不出现在卡片里）。新增/下线某条链的入金支持只需在「出入金币种配置」
> （§`/tokenConfig/updateStatus`）里改 `deposit_enabled`，本接口自动同步，无需改代码。

**返回示例**（对齐当前生产 5 个启用组合，`Solana-USDC` 有 2 笔待上账，其余为 0）：

```json
{
  "success": true,
  "data": {
    "total": { "pendingAmount": "0.5660", "addressCount": 1, "pendingCount": 2 },
    "records": [
      { "chainNetwork": "Ethereum", "chainId": "ETH", "token": "USDC", "label": "Ethereum-USDC",
        "pendingAmount": "0.0000", "pendingCount": 0, "addressCount": 0 },
      { "chainNetwork": "Ethereum", "chainId": "ETH", "token": "USDT", "label": "Ethereum-USDT",
        "pendingAmount": "0.0000", "pendingCount": 0, "addressCount": 0 },
      { "chainNetwork": "Solana", "chainId": "SOL", "token": "USDC", "label": "Solana-USDC",
        "pendingAmount": "0.5660", "pendingCount": 2, "addressCount": 1 },
      { "chainNetwork": "Solana", "chainId": "SOL", "token": "USDT", "label": "Solana-USDT",
        "pendingAmount": "0.0000", "pendingCount": 0, "addressCount": 0 },
      { "chainNetwork": "Tron", "chainId": "TRON", "token": "USDT", "label": "Tron-USDT",
        "pendingAmount": "0.0000", "pendingCount": 0, "addressCount": 0 }
    ]
  }
}
```

**`data.total`（原型顶部第一张「待上账额（USD）」总卡）**：

| 字段 | 说明 |
|------|------|
| `pendingAmount` | 全部链+币种待上账总额（records 求和，4 位小数） |
| `addressCount` | 全部收款地址数（records 求和；与原型「111 个收款地址」口径一致，不去重跨链重复地址） |
| `pendingCount` | 全部关联链上订单数（records 求和） |

**`data.records[]` 字段**：

| 字段 | 说明 |
|------|------|
| `chainNetwork` | 链网络（`Solana`/`Ethereum`/`Tron`） |
| `chainId` | 链短代码（`SOL`/`ETH`/`TRON`，来自 `token_configs.chain_id`） |
| `token` | 币种符号（`USDC`/`USDT`） |
| `label` | 卡片标题，`{链网络}-{币种}` |
| `pendingAmount` | 该链+币种下待上账总额（人类可读，4 位小数；无数据时为 `"0.0000"`） |
| `pendingCount` | 待上账笔数（关联链上订单数之和；无数据时为 `0`） |
| `addressCount` | 涉及的收款地址数（无数据时为 `0`） |

---

### 4.2 GET /pendingCredit/list

**分组列表** — 按收款地址+链网络+币种分组的分页表格（对应原型图主表格）。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `address` | string | 否 | 按收款钱包地址模糊搜索 |
| `tradeAccountId` | string | 否 | 按交易账户 ID 模糊搜索（原型「交易账户ID」搜索框） |
| `userId` | string | 否 | 原型「用户ID」搜索框；本系统 `musd_deposit` 只落 `trade_account_id` 一个字段（无独立 Privy userId），故与 `tradeAccountId` 按同一列过滤，二者等价 |
| `chainNetwork` | string | 否 | 按链网络精确筛选（`Solana`/`Ethereum`/`Tron`） |
| `token` | string | 否 | 按币种筛选（`USDC`/`USDT`，大小写不敏感） |
| `current` / `pageSize` | number | 否 | 分页 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `tradeAccountId` | 该收款地址关联的交易账户 ID；未能匹配到账户时为 `null` |
| `address` | 收款地址 |
| `chainNetwork` | 链网络 |
| `token` | 币种 |
| `pendingAmount` | 该分组待上账数额（人类可读，4 位小数） |
| `minThreshold` | 该链+币种的最低上账额（`token_configs.min_deposit_amount`），未配置为 `0` |
| `progressPercent` | `min(100, round(pendingAmount / minThreshold * 100))`；`minThreshold=0` 时无意义，前端应展示 `--` |
| `differenceToMin` | `max(0, minThreshold - pendingAmount)`，4 位小数字符串，对应原型「差 7.50」展示 |
| `orderCount` | 关联链上订单数 |
| `lastUpdated` | 最后更新时间（ms，取 `confirmedAt ?? createdAt` 最大值） |

**返回示例**：

```json
{
  "success": true,
  "data": {
    "records": [
      { "tradeAccountId": "TA-10086", "address": "0x4f21...3dgew1", "chainNetwork": "Ethereum", "token": "USDT",
        "pendingAmount": "0.7100", "minThreshold": 5, "progressPercent": 14, "differenceToMin": "4.2900",
        "orderCount": 4, "lastUpdated": 1767065966000 }
    ],
    "total": 43, "current": 1, "pageSize": 20, "pages": 3
  }
}
```

---

### 4.2a GET /pendingCredit/export

**导出 CSV**（原型主表格「导出」按钮）。查询参数与 [4.2](#42-get-pendingcreditlist) 相同（`address`/`chainNetwork`/`token`），但不分页，一次性导出全部匹配分组。

**返回**：`text/csv` 附件，`Content-Disposition: attachment; filename="pending-credit-{date}.csv"`，列为：

```
tradeAccountId,address,chainNetwork,token,pendingAmount,minThreshold,progressPercent,differenceToMin,orderCount,lastUpdated
```

该接口只读，不触发链上或数据库写操作。

---

### 4.3 GET /pendingCredit/detail

**关联链上订单明细** — 点击表格「详情」展开某一分组下的逐笔记录。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `address` | string | **是** | 收款地址（与列表行一致） |
| `chainNetwork` | string | **是** | 链网络（`Solana`/`Ethereum`/`Tron`） |
| `token` | string | **是** | 币种（`USDC`/`USDT`） |
| `current` / `pageSize` | number | 否 | 分页 |

**返回字段（每条 records）**：

| 字段 | 说明 |
|------|------|
| `id` | `musd_deposit` 主键 |
| `depositTxHash` | 关联入金 tx（原始链上交易，唯一防重键） |
| `musdTxHash` | MUSD 发放交易签名（`pending` 阶段可能为 `null`，确认后回填） |
| `tradeAccountId` | 用户交易账户 ID（回调 trade-core 用） |
| `fromAddress` | 发起地址 = 真实链上付款方（按 `depositTxHash` 关联 `chain_deposits.from_address`；关联不到才回退 MUSD 管理钱包） |
| `toAddress` | 接收地址 = 用户在该链的真实充值地址（`user_deposit_addresses` 解析；解析不到回退 `chain_deposits.to_address`/MUSD 钱包） |
| `amount` | 数量（人类可读，4 位小数） |
| `coinKey` | 原始入金 coinKey（如 `SOL_USDC`） |
| `status` | `pending` \| `confirmed` |
| `musdIssued` | `1`=已发放；`0`=**累计中**（未达最低入金额，MUSD 未发放，前端应禁用「手动上账」；`fromAddress` 仍返回管理钱包地址） |
| `uiStatus` | `累计中（未达最低入金额）` \| `待确认上链` \| `待通知上账` |
| `createdAt` | MUSD 发放发起时间（ms） |
| `confirmedAt` | MUSD 上链确认时间（ms，`pending` 阶段为 `null`） |

> **merged 行不出现在待上账**：小额累计并入触发笔发放的终态行（`status='merged'`）金额已由
> 触发行（累计总额）代表并上账，汇总/列表/明细均排除——否则数额虚高且「手动上账」会双计。

**分组同步字段（2026-07-09 新增）**：

| 字段 | 说明 |
|------|------|
| `summary.pendingAmount` | 该分组**本次请求时点**的待上账总额（与 `records` 同一条 SQL 快照） |
| `summary.orderCount` | 该分组本次请求时点的待上账笔数（= `total`） |
| `recentlyCredited[]` | 最近 **10 分钟**内刚完成上账（`notified_at` 落值）的行，字段同 `records`，另带 `notifiedAt`(ms)、`uiStatus="已上账"`。**单独一组，不混入 `records`**，不参与分页 |

> **为什么需要**：外层列表和展开明细是两次请求、两个快照。待上账队列消化很快（实测一笔从入库到上账仅 31s），
> 两次请求间 Java 回调把某笔上账后，会出现"列表总额 5.121、明细只剩 3.0"的瞬时错位（2026-07-09 实测）。
> 前端展开详情时应以 `summary` 同步外层行的总额/笔数，并可将 `recentlyCredited` 渲染为"刚上账"区块解释差额。

**返回示例**：

```json
{
  "success": true,
  "data": {
    "records": [
      { "id": 1024, "depositTxHash": "abc123...", "musdTxHash": "5xZ...def", "amount": "0.1800",
        "tradeAccountId": "10086", "coinKey": "TRON_USDT", "status": "confirmed", "uiStatus": "待通知上账",
        "createdAt": 1767065900000, "confirmedAt": 1767065966000 }
    ],
    "total": 4, "current": 1, "pageSize": 20, "pages": 1,
    "summary": { "pendingAmount": "0.1800", "orderCount": 4 },
    "recentlyCredited": [
      { "id": 1023, "depositTxHash": "def456...", "amount": "2.1210", "uiStatus": "已上账",
        "notifiedAt": 1767065990000, "createdAt": 1767065900000, "confirmedAt": 1767065966000 }
    ]
  }
}
```

### 4.4 POST /musd/manual-credit

**待上账明细「手动上账」按钮** — `POST /api/musd/manual-credit` 的 `paymentApi` 别名，底层复用统一发币上账闭环（`services/manual-credit.ts`），与「入金补单」共享同一幂等口径。

**请求体**：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `tradeAccountId` | string | **是** | 用户交易账户 ID |
| `amount` | string | **是** | 6 位微单位整数（如 `"21400000"` = 21.4 USDC） |
| `refTxHash` | string | **是** | 关联入金 TxHash（唯一幂等键，防双发） |
| `tokenId` | string | 否 | 默认 `SOL_USDC` |
| `chainId` | string | 否 | 默认 `SOL` |
| `note` | string | 否 | 审计备注，默认 `manual-credit remediation` |

**成功返回**：

```json
{
  "success": true,
  "alreadyDone": false,
  "data": {
    "tradeAccountId": "10086", "amount": "21400000", "tokenId": "SOL_USDC", "chainId": "SOL",
    "musdTxHash": "5xZ...def", "signer": "safeheron", "depositId": "DEP-MANUAL-abc123", "refTxHash": "abc123..."
  }
}
```

**幂等语义**（以 `musd_deposit.deposit_tx_hash` 为唯一键）：

| 场景 | HTTP | 返回 |
|------|------|------|
| 已 confirmed | 200 | `alreadyDone=true`，返回已有 `musdTxHash`，不重复发 |
| 已发币未确认 | 409 | `msg` 提示转人工，**绝不自动重发（防双铸）** |
| 累计中（`musd_issued=0`） | 409 | 禁止单独补发（防双计），累计达标后自动合并发放 |
| 进行中 | 429 | 120s 并发锁，稍后重试 |

---

## 五、MUSD 管理 API

> 「MUSD 监控」页面（概览 KPI + Tab1 交易记录 + Tab2 持有列表）与「发放/回收任务明细」页面。
> 数据源：`musd_transactions`（链上交易流水）与 `musd_tasks`（发放/回收任务），均由
> 每 5 分钟 cron（`fast-tasks` → `musd-tx-log.ts`）自动写入与推进，详见 [5.5 数据链路](#55-数据链路cron-同步)。

### 5.1 GET /assets/musd

**MUSD 监控概览**（页面顶部 KPI）。无参数。


| 字段 | 说明 |
|------|------|
| `walletAddress` | MUSD 代币 mint 地址 |
| `circulation` | 链上真实流通总量 = 全部持有者链上余额之和（不含 999,990,000 从未发行的创世储备地址，也不含 mint 授权账户本身） |
| `totalMinted` | 累计发放（`musd_tasks` confirmed mint 合计，历史流水，非当前余额） |
| `totalBurned` | 累计回收（`musd_tasks` confirmed burn 合计，历史流水，非当前余额） |
| `pendingBurn` | 待回收（burn 任务处于 pending/confirming 的合计） |
| `holderCount` | 链上真实持有人数（不含平台四个备付金钱包，`balance>0` 的地址数） |
| `agentRebate` | 代理商返佣支出累计（`musd_transactions` confirmed 且 `type=agent_rebate` 合计，历史流水） |
| `activityIssued` | 活动发放累计（`musd_transactions` confirmed 且 `type=activity` 合计，历史流水） |
| `userWalletBalance` | 用户钱包余额 = `circulation` − 平台四个备付金钱包（musd_manager/musd_ld/musd_agent/musd_activity）当前链上余额之和 |
| `wallets` | 平台备付金钱包明细数组（musd_manager/musd_ld/musd_agent/musd_activity + musd_treasury），见下表 |
| `typeBreakdown` | 按交易类型汇总（入金/出金/交易结算/代理商返佣提现/活动/其他），过滤掉金额和笔数都为 0 的类型 |
| `successRate` | 链上交易成功率（%），字符串，1 位小数；`confirmed / (confirmed + confirmation_failed)`；分母为 0（尚无终态交易）时为 `null` |
| `onchainStats` | `{ confirmedCount, failedCount, pendingCount }`，按 `musd_transactions.status` 汇总的链上确认统计 |
| `updatedAt` | 更新时间（ms） |

`wallets[]` 每项字段：

| 字段 | 说明 |
|------|------|
| `type` | `musd_manager` / `musd_ld` / `musd_agent` / `musd_activity` / `musd_treasury` |
| `walletName` / `address` | 钱包名称 / 地址；未配置为 `null` |
| `balance` | 当前链上 MUSD 余额；查询失败为 `null`，见 `error` |
| `outflow7d` | 近 7 日出账（该地址作为 `from_address` 的 confirmed 流水合计，4 位小数字符串），无出账为 `"0.0000"` |
| `sharePercent` | 占 Safeheron 存储比例（`balance / safeheronStorage * 100`，1 位小数字符串，对应原型「占 Safeheron 存储」列）；余额查询失败（`balance=null`）或存储合计为 0 时为 `null` |

```json
{ "success": true, "data": { "walletAddress": "MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd",
  "circulation": "9989.8000", "totalMinted": "3239.3010", "totalBurned": "463.8704",
  "pendingBurn": "0.0000", "holderCount": 17, "agentRebate": "0.4700",
  "activityIssued": "184.6800", "userWalletBalance": "1478.2730",
  "wallets": [ { "type": "musd_manager", "walletName": "MUSD 管理钱包", "address": "MUeK...",
    "balance": 1200.5, "error": null, "outflow7d": "45.2000", "sharePercent": "60.2" } ],
  "typeBreakdown": [ { "type": "issue", "label": "入金", "amount": 320.5, "count": 12 } ],
  "successRate": "98.5",
  "onchainStats": { "confirmedCount": 132, "failedCount": 2, "pendingCount": 3 },
  "updatedAt": 1783440302207 } }
```

### 5.2 GET /assets/musd/transactions

**MUSD 交易记录分页列表（Tab1）**。

**查询参数**（均可选）：

| 参数 | 类型 | 说明 |
|------|------|------|
| `signature` | string | 按签名模糊搜索 |
| `txHash` | string | 按 TxHash 模糊搜索 |
| `fromAddress` | string | 按发起地址模糊搜索 |
| `toAddress` | string | 按接收地址模糊搜索 |
| `type` | string | `issue`(发放) / `recycle`(回收) / `agent_rebate`(代理商返佣提现) / `activity`(活动支出) / `other`(其他) |
| `status` | string | `pending_packing` / `packing_failed` / `packing_success` / `on_chain_confirming` / `confirmed` / `confirmation_failed` |
| `current` / `pageSize` | number | 分页 |

**返回字段（每条记录）**：

| 字段 | 说明 |
|------|------|
| `signature` / `txHash` | Solana 交易签名（两字段同值） |
| `fromAddress` | 发起地址（铸造 mint 为 `null`） |
| `toAddress` | 接收地址（销毁 burn 为 `null`） |
| `amount` | 交易数量（MUSD，已折算小数） |
| `gasFee` | Gas 费（SOL，链上确认后回填；Safeheron 代付的流水为 `null`） |
| `type` / `uiType` | 类型（英文 / 中文：发放、回收、交易结算、代理商返佣提现、活动支出、其他） |
| `status` / `uiStatus` | 状态（英文 / 中文：待打包…确认完成/确认失败） |
| `memo` | 业务审计 Memo；交易结算流水可包含 `pnl/carry/fee/net` |
| `tradedAt` | 交易时间（ms，链上 blockTime 优先） |

### 5.3 GET /assets/musd/holders

**MUSD 持有列表（Tab2）**。Solana `getProgramAccounts` 直接枚举 MUSD mint 的全部链上持有者
（不再按 `musd_tasks` 账本推算，原因见 5.1 顶部说明），排除平台四个备付金钱包
（musd_manager/musd_ld/musd_agent/musd_activity/musd_treasury，它们的余额展示在 5.1 概览里，不算"用户
持有"）和创世未发行储备地址，仅返回 `balance > 0` 的地址，按持有量倒序。无法反查到用户的真实链上持有者保留为 `userId=null`，不从列表中删除。

**查询参数**：`userId`（子串匹配）、`walletAddress`（子串匹配）、`current`、`pageSize`。

| 字段 | 说明 |
|------|------|
| `userId` / `tradeAccountId` | 用户ID（两字段同值，与本后台其它列表字段命名对齐）；反查自 `musd_tasks.userAddress`，查不到归属用户时为 `null`（地址链上真实持有 MUSD，只是账本没留下是谁——常见于通过 `activity`/`issue` 直接转账到账、从未有过 mint 记录的地址，不能因为查不到用户就假装它不存在） |
| `walletAddress` | 链上持有该余额的钱包地址 |
| `createdAt` | 该用户首次发放 MUSD 的时间（ms，近似"成为持有人"的时间，取自 `musd_tasks` 最早一条 confirmed mint 的 `executedAt`）；查不到归属用户时为 `null` |
| `holdingAmount` | 当前持有量（MUSD，链上真实余额） |
| `holdingPercent` | 持有量占本次返回的全部持有人总量的百分比（两位小数，如 `"15.36"` 表示 15.36%） |
| `totalMinted` / `totalBurned` | 该用户历史累计发放 / 累计回收（MUSD，`musd_tasks` 流水口径，仅供参考——跟 `holdingAmount` 这个链上真实余额不是同一套口径，两者之差正是本条记录未被账本记录到的部分） |

### 5.4 GET /musd/taskList

**发放/回收任务明细分页列表**。**仅出入金口径**：`mint` = 入金发放；`burn` 只含出金回收
（回收进 musd_manager 管理钱包，地址实时解析自 `platform_wallets`，金库迁移自动生效）。
成交结算扣收（→musd_ld）、划转销毁等非出入金回收不在此列表（完整流水见 5.2 交易记录）。

**查询参数**：`relatedOrderId`（模糊）、`userId`（交易账户ID，模糊）、`userAddress`（模糊）、`type`（`mint` 发放 / `burn` 回收）、`status`（同 5.2）、`current`、`pageSize`。

| 字段 | 说明 |
|------|------|
| `taskId` | 任务ID（mint: `mint:{入金TxHash}`；burn: `burn:{签名}`） |
| `ledgerFlowId` | 关联流水单ID（暂为 null） |
| `relatedOrderId` | 关联业务单号：mint = 入金 TxHash；burn = 出金单号（Safeheron 出金 hash 回填后升级为出金链上 hash）或成交结算/划转的 Java 结算单号（requestId）。广播点直接落单号，漏落时 cron 从 `kv_store` 幂等键（`musdreclaim:`/`usertransfer:`）按 txHash 反查补愈；键 30 天过期，更早的历史回收无处可查保持为空 |
| `userId` / `userAddress` | 用户ID / 用户 MUSD 钱包地址 |
| `type` / `uiType` | `mint` 发放 / `burn` 回收 |
| `txHash` | 链上 TxHash |
| `executedAt` | 执行时间（ms，链上确认时间） |
| `amount` | 执行数量（MUSD） |
| `status` / `uiStatus` | 状态机同 5.2（中文「确认成功/确认失败」） |

### 5.5 数据链路（cron 同步）

每 5 分钟 cron 按序执行（`fast-tasks.ts` → `services/musd-tx-log.ts`），全部幂等增量：

1. **广播即落**：Worker 内所有 MUSD 上链函数（铸造/销毁/回收/温钱包调拨，`musd.ts`；
   结算扣费/划转，`privy-routes.ts handleUserPrivyTransfer`）广播后立即写
   `musd_transactions(on_chain_confirming)`；回收类同时落 `musd_tasks(burn)`。
2. **Safeheron 流水回填**：平台钱包转出（入金发放/结算盈利/代理返佣/活动支出）走 Safeheron
   不经过 Worker 直发，由 cron 从 `safeheron_transactions(coin=MUSD)` 增量搬入。
3. **状态推进**：`getSignatureStatuses` 批量把 confirming 推到 `confirmed`（回填 `gasFee`、
   链上时间）或 `confirmation_failed`（链上报错，或广播 30 分钟无踪迹）。
4. **类型分类**：按四个 MUSD 平台钱包地址给 `type IS NULL` 的交易分类：

| 平台钱包 | 地址 | 分类规则 |
|----------|------|----------|
| `musd_manager`（入金发放/出金回收） | `SAaD16fti2HyNj4M7rAkzWyw2jJmCLKxyUsgRo6Tkck` | from → `issue`；to → `recycle` |
| `musd_ld`（成交结算） | `52qD88kH84yqGtWeZcn4bSVZKfJVinevwpPXpE3uCM9i` | from → `issue`；to → `recycle` |
| `musd_agent`（代理返佣） | `9SkJZ8dDaarerjPEn6WibD6SckSZjV25KzRvvF5DH2uY` | from → `agent_rebate` |
| `musd_activity`（活动/赠金） | `GyZgpqGGvudXnqsctbHz58UgWFT5c7Z8oMCjtvQC9Wzr` | from → `activity` |

   另：链上 mint（from 空）→ `issue`；链上 burn（to 空）→ `recycle`；其余（用户间划转、
   温钱包调拨）→ `other`。**地址取自 `platform_wallets` 表实时解析**，金库迁移后自动生效。
5. **mint 任务同步**：`musd_tasks(mint)` 唯一来源是 `musd_deposit`（所有发放路径先写该表），
   cron `INSERT...SELECT NOT EXISTS` 增量同步并推进状态（防调用点重复落任务双计）。

> **历史数据边界**：历史入金发放（101 笔）与 Safeheron 平台钱包流水已全量回填；
> 历史出金 MUSD 回收无任何表记录过（`withdrawals.musd_reclaim_tx_hash` 全空），
> **累计回收从本功能上线（2026-07-05）起累计**。

---

## 六、业务说明与状态机

### 归集执行器（cron `*/5 * * * *`）

1. 读 `status=active` 策略；**无 active 策略 → 回退全量兜底 sweep**。
2. 逐策略检查 **间隔**（`last_run_at + intervalMinutes`）→ **Gas 闸门**（EVM 估算打包费 > `maxGasFee` 则本轮暂停）。
3. 选 `余额 > triggerAmount` 且 `≤ maxWalletsPerTask` 的子钱包 → 建 `collection_task(running)` → 逐钱包归集 → 写 `collection_transaction(task_id)` → 回填任务计数 + 策略 `last_run_at`。
4. **单笔/多笔**（`collection_mode`）：每钱包始终是一笔独立交易——Privy 逐钱包签名模型下无法把多个钱包合并成一笔广播，`多笔` 不是"合并成一笔"的意思。`single`/`multi` 目前都按 `maxWalletsPerTask` 批量处理，行为一致，暂不区分每轮钱包数量。
5. EVM 策略：`sweepEvmTokens`/`sweepEvmNative` 现在按策略要跑的那条子链（ETH 或 BSC_BNB）精确限定，不会顺手扫另一条链。

### 最低入金累计发放（musd_deposit.musd_issued）

- 检测到入金 < `deposit_withdraw_config` 该链币的 `min_deposit_amount`（当前 2.5）时**不发 MUSD**：
  写 `musd_deposit` 行并置 `musd_issued=0`（累计行，无 safeheron_tx_key，Java/webhook/对账均不可见），
  「待上账明细」照常显示（pending）。归集不受影响照常执行。
- 某笔入金使 **(交易账户, 链+币种) 累计**（本笔 + 全部累计行）≥ 最低额：一笔 Safeheron 交易发放
  累计总额；累计行被**原子认领**转入终态 `status='merged'`（key 记 `merged:{txKey}` 溯源，
  不进 Java 轮询/webhook/对账），**触发行金额 = 累计总额** → Java 单回调、单签名上账总额。
  ⚠️ 不能让多行共用同一发放签名分别回调——trade-core 上账按签名幂等，会静默吞掉后续行
  （实测教训：2.0+1.0 合并发放 3.0，两行同签名回调只上账了 2.0）。
- 防护：累计中的 hash 补单校验返回 `IN_PIPELINE`、manual-credit 返回 409（防双计）；
  MUSD 监控的 mint 任务同步排除累计行。无配置的链币（min=0）保持来一笔发一笔。
- 实现：`services/musd-min-gate.ts`，接入 deposit-monitor 全部 4 个发放点；闸门异常时放行发币
  （fail-open，绝不因闸门故障卡死正常入金）。

### 补单上账幂等

- 幂等键 = `txHash`（`musd_issuances.deposit_tx_hash` 唯一）。
- `confirmed` → 直接返回 `alreadyDone`；`有 musdTxHash 但未 confirmed` → 409 转人工；`无行/pending` → 安全重试。

---

## 七、错误码

| code | 含义 |
|------|------|
| 400 | 参数缺失/非法（如缺 `actualAmount`、`taskId`、`rows`） |
| 401 | 缺少或错误的 `X-API-Key` |
| 404 | 记录不存在（补单/任务/热钱包监听币种） |
| 409 | 补单已发币但上账未完成，需人工核查（防双发） |
| 429 | 同一 `refTxHash` 补单进行中（120s 并发锁），稍后重试 |
| 500 | 服务端错误 |
| 503 | D1 未配置 |

## 八、V4.4 数据库迁移

资产工作台使用 Safeheron D1 的以下增量迁移；生产、测试、开发环境都必须按顺序执行：

| 迁移 | 内容 |
|------|------|
| `0006_collection_strategy_max_storage.sql` | 归集策略单地址最高存储值 |
| `0007_musd_transaction_memo.sql` | MUSD 流水业务 Memo |
| `0008_collection_task_audit_amounts.sql` | 归集任务计划/实际/Gas 审计金额 |
| `0009_v44_gas_monitor.sql` | Gas 规则、告警、补水审计、服务方每日消耗和默认规则 |
| `0010_asset_daily_snapshots.sql` | 资产 14 日趋势快照 |
| `0011_gas_topup_idempotency.sql` | 人工补水审计幂等键唯一索引 |
| `0012_gas_rule_auto_topup.sql` | ⚠️ **已废弃，不要依赖**：新增 `auto_topup_enabled INTEGER NOT NULL DEFAULT 0`。该默认值会让迁移执行瞬间把所有既有规则行的自动补水静默改为「关闭」，与当时生产 env 的 `true` 行为不符。代码已不读写此列，仅为兼容历史 schema 保留，见 0013。 |
| `0013_gas_rule_auto_topup_override.sql` | **当前生效**：新增可空覆盖列 `auto_topup_override INTEGER`（无默认值）。`NULL` = 跟随全局 env `GAS_WALLET_AUTO_TOPUP_ENABLED`；`true`/`false` = 管理员通过 [`POST /gas/monitor/auto-topup/save`](#022-post-gasmonitorauto-topupsave) 显式覆盖。**部署本文档描述的代码前必须先在生产/测试/开发三套 D1 都执行本迁移**，否则读写 `autoTopupOverride` 会因列不存在而报错。 |

迁移只增加 V4.4 所需的表/字段/索引和默认规则，不执行人工补水、MUSD 发放、归集或其他资金操作。
