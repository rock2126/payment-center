# Mullet 资产管理后台 API 接口文档

> **模块**：归集管理 · 出入金币种配置 · 入金补单
> **运行时**：Cloudflare Workers · Hono · Drizzle ORM · TypeScript
> **数据库**：Cloudflare D1 `d1-safeheron-database`（绑定 `D1_SAFEHERON_DATABASE`）
> **Base URL**：`https://api.mulletfinance.xyz`
> **接口前缀**：`/api/trade-payment/paymentApi`
> **鉴权**：所有接口请求头必须加 `X-API-Key: <ADMIN_API_KEY>`
> **Admin API Key**：`c376f1dc58c9eda30156dd2ffc8ea7929704623a8997907d23a25724c786cce0`（由 `ADMIN_API_KEY` 环境变量控制，可通过 `wrangler secret put ADMIN_API_KEY` 更换；来源：`mpx-trade` Java 服务 `application-dev.yml` → `cobo.backend.api-key`）
> **文档版本**：v1.0（首版，配合归集执行器 / 补单发币上账 / 出金服务费字段落地）
> **参考**：本文档样式与字段口径对齐 `API_DOC_FRONTEND.md`

**curl 示例**：

```bash
curl -H "X-API-Key: c376f1dc58c9eda30156dd2ffc8ea7929704623a8997907d23a25724c786cce0" \
     -H "User-Agent: Mozilla/5.0" \
     "https://api.mulletfinance.xyz/api/trade-payment/paymentApi/tokenConfig/list"
```

> ⚠️ **WAF 提示**：`api.mulletfinance.xyz` 自定义域开启了 Cloudflare 浏览器完整性校验，**无 `User-Agent` 的脚本请求会被 403（error 1010）拦截**。脚本/服务端调用务必带上常规 `User-Agent` 头；或直接访问 Worker 源地址 `https://mullet-backend-serverless.jongun2038.workers.dev`（同前缀路径，绕过自定义域 WAF）。

---

## 目录

1. [归集管理 API](#一归集管理-api)
   - [待归集列表](#11-get-collectionpendinglist)
   - [手动归集（批量）](#12-post-collectionmanualcollect)
   - [归集任务列表](#13-get-collectiontasklist)
   - [归集任务明细](#14-get-collectiontaskdetail)
   - [归集策略列表](#15-get-collectionstrategylist)
   - [新增归集策略](#16-post-collectionstrategysave)
   - [编辑归集策略](#17-post-collectionstrategyupdate)
   - [启用/禁用归集策略](#18-post-collectionstrategytoggle)
2. [出入金币种配置 API](#二出入金币种配置-api)
   - [币种配置列表](#21-get-tokenconfiglist)
   - [币种配置详情](#22-get-tokenconfigdetail)
   - [新增币种配置](#23-post-tokenconfigsave)
   - [更新币种配置](#24-post-tokenconfigupdate)
   - [开关入金/出金状态](#25-post-tokenconfigupdatestatus)
3. [入金补单 API](#三入金补单-api)
   - [补单列表](#31-get-depositfillorderlist)
   - [补单详情](#32-get-depositfillorderdetail)
   - [TxHash 校验](#33-get-depositfillordervalidatetxhash)
   - [新增补单（发币+上账）](#34-post-depositfillordersave)
4. [业务说明与状态机](#四业务说明与状态机)
5. [错误码](#五错误码)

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

**待归集列表（Tab：待归集）** — 查询余额 > 0 的用户账户，即待归集队列。

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `userId` | string | 否 | 按用户ID模糊搜索 |
| `tradeAccountId` | string | 否 | 按交易账户ID模糊搜索 |
| `address` | string | 否 | 按钱包地址模糊搜索 |
| `chainId` | string | 否 | 按链网络精确筛选（`SOL`/`ETH`/`BSC_BNB`/`TRON`） |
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
| `pendingAmount` | 待归集数量（人类可读，4 位小数） |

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

**手动归集（批量）** — 待归集页勾选行后触发，按 `(chainId, token)` 分组，每组建一个归集任务并**立即执行**（不受策略阈值限制，`minAmount=0`）。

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
      { "taskId": "DCRJ202606291230_0042", "totalWallets": 3, "successCount": 3, "failCount": 0, "totalAmount": "120500000" }
    ],
    "message": "已创建 1 个归集任务并执行"
  }
}
```

> ⚠️ `totalAmount` 为微单位字符串（与任务表存储一致）。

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
| `totalAmount` | 归集数量（4 位小数） |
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
| `collectionMode` | `single`（单笔）/ `multi`（多笔） |
| `maxWalletsPerTask` | 单次归集最大钱包数 |
| `intervalMinutes` | 归集任务间隔（分钟） |
| `strategy` | 策略显示（如 `每3min`） |
| `maxGasFee` | Gas 费最大可接受值 |
| `status` | `active` / `disabled` |
| `uiStatus` | 启用 / 禁用 |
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
| `enabled` | boolean | 否 | 是否启用，默认 `true` |

**返回**：`{ "success": true, "data": { "strategyId": "CS_xxx" } }`

---

### 1.7 POST /collection/strategy/update

**编辑归集策略**：`strategyId`（必填）+ 任意可更新字段（同 save，均可选）。

---

### 1.8 POST /collection/strategy/toggle

**启用/禁用归集策略**

| 字段 | 类型 | 说明 |
|------|------|------|
| `strategyId` | string | 策略ID |
| `action` | string | `enable` / `disable` |

> 禁用后该 `(chainId, token)` 策略不再触发自动归集。**若某条链一条 active 策略都没有，执行器回退到全量兜底 sweep**（防止资金停止归集）。

---

## 二、出入金币种配置 API

> 对应 `token_configs` 表（按 链+币种 维护合约/限额/费率/开关）。供「出入金配置」表单使用。

---

### 2.1 GET /tokenConfig/list

**币种配置列表**

**查询参数**：

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `chainId` | string | 否 | 按链精确筛选 |
| `keyword` | string | 否 | 按币种符号 / 合约地址模糊搜索 |

**返回**：`data` 为数组，每项为完整配置行（见下方字段）。

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | number | 主键 |
| `chainId` | string | 链网络 |
| `tokenSymbol` | string | 币种符号 |
| `contractAddress` | string\|null | 合约地址（原生币可空） |
| `contractDecimals` | number | 合约小数位 |
| `displayDecimals` | number | 展示小数位 |
| `minDepositAmount` | string | 最低入金数量（小于则不上账） |
| `minWithdrawalAmount` | string | 最低出金数量 |
| `maxWithdrawalAmount` | string | 单笔最高出金数量（`0` = 不限） |
| `withdrawalFeeRate` | string | 出金手续费率（在 Gas/协议费上增加，如 `"0.2"` = 0.2%） |
| `withdrawalServiceFeeRate` | string | **出金服务费率（用户侧，如 `"0.2"` = 0.2%）** |
| `withdrawalEnabled` | boolean | 出金开关 |
| `depositEnabled` | boolean | 入金开关 |
| `logoUrl` | string | 币种图标 URL |
| `createdAt` / `updatedAt` | number | 时间（ms） |

---

### 2.2 GET /tokenConfig/detail

**单条配置详情（编辑回显）** — 查询参数 `id`（必填）。返回单个对象。错误：`{"error":"record not found"}`（404）。

---

### 2.3 POST /tokenConfig/save

**新增币种配置**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `chainId` | string | **是** | 链网络 |
| `tokenSymbol` | string | **是** | 币种符号 |
| `contractAddress` | string | 否 | 合约地址 |
| `contractDecimals` | number | 否 | 合约小数位，默认 18 |
| `displayDecimals` | number | 否 | 展示小数位，默认 4 |
| `minDepositAmount` | string\|number | 否 | 最低入金数量，默认 `0` |
| `minWithdrawalAmount` | string\|number | 否 | 最低出金数量，默认 `0` |
| `maxWithdrawalAmount` | string\|number | 否 | 单笔最高出金，默认 `0`（不限） |
| `withdrawalFeeRate` | string\|number | 否 | 出金手续费率，默认 `0` |
| `withdrawalServiceFeeRate` | string\|number | 否 | **出金服务费率，默认 `0`** |
| `withdrawalEnabled` | boolean | 否 | 出金开关，默认 `true` |
| `depositEnabled` | boolean | 否 | 入金开关，默认 `true` |

**返回**：`{ "success": true, "data": { ...新建行 } }`

---

### 2.4 POST /tokenConfig/update

**更新币种配置**：`id`（必填）+ 任意可更新字段。可更新白名单：
`contractAddress`、`contractDecimals`、`displayDecimals`、`minDepositAmount`、`minWithdrawalAmount`、`maxWithdrawalAmount`、`withdrawalFeeRate`、`withdrawalServiceFeeRate`、`withdrawalEnabled`、`depositEnabled`。

**返回**：`{ "success": true, "data": { ...更新后行 } }`；不存在返回 404。

---

### 2.5 POST /tokenConfig/updateStatus

**单独开关入金/出金状态**（对应表单两个开关）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | number | **是** | 配置ID |
| `type` | string | **是** | `deposit`（入金）/ `withdrawal`（出金） |
| `enabled` | boolean | **是** | 开/关 |

**返回**：`{ "success": true, "data": { ...更新后行 } }`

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
| TxHash 属于其他账户 | `false` | `WRONG_ACCOUNT` | 该TxHash非交易账户地址所产生 |
| TxHash 不在系统中 | `false` | `NOT_IN_DB` | 系统未检测到该记录，需人工核实 |
| **TxHash 已上账/已发币** | `false` | `ALREADY_CREDITED` | **已执行入金流程，不可重复补单（防双发）** |
| 账户无入金地址 | `false` | — | 404 |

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

## 四、业务说明与状态机

### 归集执行器（cron `2-59/5 * * * *`）
1. 读 `status=active` 策略；**无 active 策略 → 回退全量兜底 sweep**。
2. 逐策略检查 **间隔**（`last_run_at + intervalMinutes`）→ **Gas 闸门**（EVM 估算打包费 > `maxGasFee` 则本轮暂停）。
3. 选 `余额 > triggerAmount` 且 `≤ maxWalletsPerTask` 的子钱包 → 建 `collection_task(running)` → 逐钱包归集 → 写 `collection_transaction(task_id)` → 回填任务计数 + 策略 `last_run_at`。
4. **单笔**：每钱包一笔独立交易（当前实现）。`多笔` 暂与单笔同路径（Privy 逐钱包签名模型下无法真正合并为一笔）。
5. EVM 策略：底层会同时扫 ETH+BSC，执行器按策略链过滤只把本链记录写入该任务。

### 补单上账幂等
- 幂等键 = `txHash`（`musd_issuances.deposit_tx_hash` 唯一）。
- `confirmed` → 直接返回 `alreadyDone`；`有 musdTxHash 但未 confirmed` → 409 转人工；`无行/pending` → 安全重试。

---

## 五、错误码

| code | 含义 |
|------|------|
| 400 | 参数缺失/非法（如缺 `actualAmount`、`taskId`、`rows`） |
| 401 | 缺少或错误的 `X-API-Key` |
| 404 | 记录不存在（补单/任务/币种配置） |
| 409 | 补单已发币但上账未完成，需人工核查（防双发） |
| 429 | 同一 `refTxHash` 补单进行中（120s 并发锁），稍后重试 |
| 500 | 服务端错误 |
| 503 | D1 未配置 |
