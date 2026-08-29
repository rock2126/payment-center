# Mullet 资产后台 v4.4 —「后端仍未给齐清单（0827 汇总）」Backend 回复

> 回复方：`backend` · 2026-08-28
> 对照文档：`后端仍未给齐清单（0827汇总）.md`
> 代码分支：`test`
> 范围：仅资产后端 `/api/trade-payment/paymentApi`；`trade-node`（A7~A13、B6、C2）不在本回复范围；菜单登记 C1 按当前排除项不处理。

## 一、结论

资产后端范围内的 A1~A6、B1~B5、B7~B10 已全部对照：

- A1~A6 所列字段、全量汇总与 8 个 CSV 导出在接口实现中已经存在，本次将真实键名、类型、null 规则和导出列补回 `backend/docs/API_DOC_ASSET_ADMIN.md`。
- B1~B5、B7、B10 的现有实现符合前端期望，本次将口径写成明确契约。
- B8 原来与额度接口使用同一数据源，但 `/gas/monitor` 的 Privy 行没有显式时区；本次已补 `timeZone="UTC"`。
- B9 原来确为源码硬编码；本次已改为 Worker 运维变量 `PENDING_COLLECTION_ALERT_THRESHOLD_USD`，默认 `40000.0000`，并返回配置来源。

因此，本文档中归属 `backend` 的 15 项可全部关闭。测试结果：TypeScript 通过，相关单元测试 11/11，通过 Worker v4.4 契约测试 95/95。

## 二、逐条回复

### A1 — 已关闭：`GET /assets/musd` settlement 完整键名

`settlement` 为扁平结构，完整字段如下：

| 字段 | 类型 | 口径 |
|------|------|------|
| `total` / `amount` / `grossAmount` | string | 全生命周期已确认结算总额，三者同值 |
| `last7d` / `amount7d` | string | 查询时刻向前滚动 168 小时内总额，二者同值 |
| `count` | number | 全生命周期已确认笔数 |
| `last7dCount` | number | 滚动 168 小时内笔数 |
| `avgAmount` | string | 后端计算 `total/count`；无记录为 `"0.0000"` |
| `toUserAmount` / `toUserCount` | string / number | LD → 用户金额 / 笔数 |
| `toLdAmount` / `toLdCount` | string / number | 用户 → LD 金额 / 笔数 |
| `netAmount` | string | `toUserAmount-toLdAmount` |
| `source` | string | 固定 `musd_transactions` |
| `window` | string | 固定 `rolling_168h`，只描述近 7 日字段 |

前端猜测的 5 个键名中，确认使用：`amount7d`、`count`、`avgAmount`、`toUserCount`、`toLdCount`；另提供 `last7d`、`last7dCount` 兼容字段。

### A2 — 已关闭：`GET /gas/monitor/alerts` summary

```json
{
  "activeCount": 2,
  "p1Count": 3,
  "p2Count": 5,
  "totalDurationMinutes": 840,
  "ongoingIncluded": true
}
```

以上均为筛选后全集，不是当前页。

### A3 — 已关闭：`GET /gas/monitor/topups` summary

```json
{
  "totalByCoin": [
    { "coinKey": "TRX", "amount": "120.00000000", "amountUsd": "38.4000" }
  ],
  "autoCount": 8,
  "manualCount": 2
}
```

`amountUsd` 取价失败返回 `null`。

### A4 — 已关闭：`GET /gas/transactionList` summary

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

`totalNative` 按币种分组；任一非零币种取价失败时 `totalUsd=null`。

### A5 — 已关闭：`GET /gas/spend?accountKey=` account

稳定字段为：`accountKey`、`accountName`、`balance`、`coinKey`、`balanceUsd`、`balances[]`、`level`、`lastCheckedAt`。其中 `balances[]` 元素为 `{coinKey,balance,balanceUsd}`。未传 `accountKey` 时顶层 `account=null`。

前端当前直接使用的 7 个字段均与后端一致。

### A6 — 已关闭：8 个 CSV 列契约

完整列顺序已写入 `API_DOC_ASSET_ADMIN.md` 9.3。两项重点确认：

1. `/gas/spend/byDay/export` 服务方列按 `serviceProvider.sources[].key` 动态生成，未写死供应商。
2. `/gas/spend/byAccount/export` 明确包含 `来源性质(category)` 列；`funding` 为补水本金，不参与消耗合计。

### B1 — 已确认

`total/amount/grossAmount` 是全生命周期累计；`last7d/amount7d/last7dCount` 才受 `rolling_168h` 约束。`window` 不约束累计字段。

### B2 — 已确认

1. `grandTotalUsd` 与 `byAccount[].sharePercent` 使用同一分母：自有钱包已定价消耗 + 服务方 `category="consumption"`，排除 `funding`。
2. 任一非零原生币取价失败时 `grandTotalUsd=null`，所有 consumption 行 `sharePercent=null`，不会返回部分币种偏小合计。

### B3 — 已确认

`avgAmount` 由后端按与 `total/count` 相同的全生命周期口径计算。`settlement` 金额字段均为人类可读小数字符串，笔数字段为 number。

### B4 — 已确认

`gasFeeUsd` 使用查询时刻 SOL/USD 现货价，即 `pricing.method="query_time_spot"`，不是 `tradedAt` 历史价。前端应标注“按查询时刻汇率折算”。

### B5 — 已确认

未恢复告警计入 `totalDurationMinutes`，按 `当前时刻-triggeredAt` 累计；响应显式返回 `ongoingIncluded=true`。

### B7 — 已确认

`nativeSharePercent` 不含 `%`，保留 1 位小数。`grandTotalPriced=false` 时 `grandTotalUsd=null`，不会返回部分币种合计。

### B8 — 已关闭

`/gas/monitor` Privy 行的 `spendToday` 与 `/gas/sponsorship/quota` 调用同一个统计函数、读取同一 D1 数据源，均按 UTC 自然日。Privy 行现已显式返回 `timeZone="UTC"`。

### B9 — 已关闭

`pendingCollectionAlertThreshold` 已从源码常量改为 Worker 运维变量 `PENDING_COLLECTION_ALERT_THRESHOLD_USD`：

- 默认：`40000.0000`
- 返回：固定 4 位小数字符串
- 配置来源：`summary.pendingCollectionAlertThresholdSource = environment | default`
- 非法值：安全回退 `40000.0000`

调整阈值只需修改环境变量，不需要修改业务代码。

### B10 — 已确认

summary 内依赖报价的 USD 字段统一遵循：非零金额存在未取价币种时返回 `null`；不返回部分合计，也不以 `"0"` 冒充。零金额在完整语义下允许返回格式化的零值。

## 三、不属于本次 Backend 范围

- A7~A13、B6、C2：属于 `trade-node` 对账服务，本次不修改。
- C1：菜单 code 登记，按当前约定排除，不处理，也不补回旧的 3 个一级菜单 code。
- 0824 批“对账模块 19 个接口”：按汇总文档撤回，不排期。

## 四、代码与文档变更

- `backend/src/routes/trade-payment.ts`：Privy 行补 `timeZone`；资产统计读取可配置待归集阈值并返回来源。
- `backend/src/utils/asset-admin-config.ts`：新增阈值解析、格式化和非法值回退。
- `backend/src/index.ts`、`backend/wrangler.toml`：登记 `PENDING_COLLECTION_ALERT_THRESHOLD_USD`。
- `backend/docs/API_DOC_ASSET_ADMIN.md`：补齐字段表、示例、口径与 8 个 CSV 列清单。
- `backend/test/asset-admin-config.spec.ts`：覆盖默认值、运维配置和非法值回退。
