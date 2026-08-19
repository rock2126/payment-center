# V4.4 资产工作台 — 内部实现笔记

> 本文件是 `API_DOC_ASSET_ADMIN.md`（对外标准对接文档）之外的**内部**内容：原型对照结论、数据库迁移、
> 设计取舍与运维注意。对接方不需要读这份。

## 一、数据库迁移（部署前置）

资产工作台使用 Safeheron D1 的以下增量迁移；生产、测试、开发三套环境都必须按顺序执行：

| 迁移 | 内容 | 状态 |
|------|------|------|
| `0006_collection_strategy_max_storage.sql` | 归集策略单地址最高存储值 | 三库已执行 |
| `0007_musd_transaction_memo.sql` | MUSD 流水业务 Memo | 三库已执行 |
| `0008_collection_task_audit_amounts.sql` | 归集任务计划/实际/Gas 审计金额 | 三库已执行 |
| `0009_v44_gas_monitor.sql` | Gas 规则、告警、补水审计、服务方每日消耗和默认规则 | 三库已执行 |
| `0010_asset_daily_snapshots.sql` | 资产 14 日趋势快照 | 三库已执行 |
| `0011_gas_topup_idempotency.sql` | 人工补水审计幂等键唯一索引 | 三库已执行 |
| `0012_gas_rule_auto_topup.sql` | ⚠️ 已废弃：`NOT NULL DEFAULT false` 会把既有规则行静默改为"关闭自动补水"；代码已不读写此列，仅为兼容保留 | 三库已执行 |
| `0013_gas_rule_auto_topup_override.sql` | 可空覆盖列 `auto_topup_override`（NULL=跟随全局 env 开关） | 三库已执行 |
| `0014_gas_rule_auto_topup_params.sql` | 自动补水四参数列（threshold/target/max_once/max_day，均可空=沿用 env 默认） | **2026-08-20 三库已执行** |

迁移只增加表/字段/索引和默认规则，不执行任何资金操作。

## 二、原型对照结论（V4.4，2026-08-20 完整实现批次后）

逐页对照 V4.4 原型（`mullet.vercel.app/manager-v4.4.0/...`），范围内 9 个页面（资产统计、待上账明细、
归集×3、MUSD×2、Gas×2）要求的接口**全部实现**；代理商补偿 4 页与对账管理 4 页按需求排除。

剩余口径差异 / 数据边界（不是接口缺口）：

| 项 | 现状 | 原因 |
|----|------|------|
| 资产统计「渠道后台存储 U」（Trading365/QuickPay/YunPay） | `assets/stat` 的 `dataSources.channelBackend.available=false` | **这三个法币渠道在整个代码库中不存在**（Worker/Java/两套 DB 均无代码、无表、无 API 对接，2026-08-20 全库排查确认），是原型的 Mock。系统真实存在的"渠道"只有加密桥/换汇渠道（deBridge/Rango/LiFi/RocketX/Jupiter，D1 `channel_configs`）；法币出入金走 trade-core 回调直连 musd_manager，没有渠道后台余额的数据源。将来接入法币渠道 API/爬虫后填 `platform_wallets` 对应行即可自动出现 |
| MUSD 钱包拆分 | 原型把「金库」与「发放回收」拆两个钱包；本系统为 `musd_manager`（发放回收）+ `musd_treasury`（金库）。测试环境未配置 `MUSD_TREASURY_WALLET_ADDRESS`，返回 4 个钱包；生产 5 个 |
| 待上账/待归集的「用户ID」「交易账户ID」 | 两参数按同一列过滤 | 本系统无独立 Privy userId 概念，`tradeAccountId` 即用户标识 |
| MUSD 交易「用户ID」筛选口径 | 按地址解析过滤（musd_deposit.musd_address ∪ musd_tasks.user_address → from/to 命中） | `musd_transactions` 是链上流水表，无 userId 列 |
| MUSD「重发交易」支持范围 | 仅 `type=issue` 失败终态行 | 回收/结算/划转各有幂等补救通道（musd-refund/Java 重放/用户重发起），盲目重广播有双发风险 |
| Gas 服务方按日历史数据起点 | `gas_provider_daily_spend` 2026-08 上线，此前日期无行可查 |
| 原型三个详情页 | `pendingCreditPage`/`batchDetailPage`/`walletDetailPage` 在原型 HTML 中**只有调用没有定义**（点击即报错）；后端的 detail 接口覆盖度超出原型 |
| 归集「单笔/多笔」 | `collectionMode` 两值行为一致：Privy 逐钱包签名模型下无法合并广播 |

## 三、关键设计（别改坏）

- **MUSD 重发**（`/assets/musd/transactions/retry`）防双铸三重闸门：
  ①链上 `getSignatureStatuses` 复核，实际已确认→只治愈记录不重发；
  ②仅 issue 类型 + 原 Safeheron 交易 failed/rejected 终态（非终态 409）；累计中（musd_issued=0）409 防双计；
  ③确定性重试 key `{base}_rN` + **先换绑 `musd_deposit.safeheron_tx_key` 再发放** + 120s 并发锁
  （成功后故意不释放锁，掩护 `safeheron_transactions` 同步滞后窗口）。
  前缀回查用 `substr()` 而非 LIKE——**D1 对 LIKE 模式有约 50 字符上限**（"LIKE or GLOB pattern too
  complex"），60 字符 txKey 的前缀模式必炸；全文模糊搜索统一走 `likeOrExact()`（≥40 字符转精确匹配）。
- **策略立即执行**（`/collection/strategy/run`）先原子推进 `last_run_at`（与 cron 同一把条件更新锁），
  防止与自动执行器建出成对任务；`source=strategy:{id}:manual` 区分手动触发。
- **待归集列表增强字段**的成本分层：预估 Gas（每链一次报价）与 TRON 激活状态随 60s KV 快照缓存；
  判定/激活/失败回流/余额区间等筛选是内存过滤，不进快照键（不同筛选组合复用同一份链上快照）。
- **自动补水四参数**在 `checkAndTopUpGasWallet` 消费：threshold 覆盖 `CATFEE_MIN_TRX`、target 模式补
  差额（优先于固定量）、maxOnce 封顶、maxDay 按 `gas_topup_records` `method=auto` 当日 UTC 累计判断。
  `topupAmount` 自本批起真实生效（此前仅展示）。
- **手动归集/立即执行**均为「任务行同步预建 + sweep 丢 `ctx.waitUntil`」——防调用方断连时 Workers
  取消执行造成"链上已成交、台账空白"。
- **taskDetail 失败任务**返回 `success:false, code:200, msg=note` 且 data 带全量，前端通用错误分支即可覆盖。

## 四、验证记录（2026-08-20，测试环境）

- 迁移 0014：prod/test/dev 三库执行完毕。
- 测试环境部署并逐接口实测通过：pendingList 全增强字段/summary、taskList 四组筛选、strategy/run 实弹
  （任务落地 `strategy:CS_SOL_USDT_auto:manual`）、auto-topup 四参数 保存/回显/非法值拦截/null 清除、
  gas/spend 区间+服务方 byDay、export?type=wallets、MUSD userId/时间筛选。
- MUSD 重发实弹：test 一笔真实失败发放（5 MUSD）重发成功→约 1 分钟内 webhook 确认回填新签名→Java
  回调上账（notified_at 落值）→连点第二次正确返回 `alreadyDone`。
