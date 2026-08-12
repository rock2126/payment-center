# Mullet钱包服务Gas费支出需求文档

# 前言

由于Mullet当前链上钱包服务结构涉及Privy、Safeheron，链上结算Gas费和结算成本不清晰；且没有任何支撑性文档；故撰写此文档作为依据

本文件是 Mullet 链上服务 Gas 费管理的标准执行依据，研发、财务、产品三方以此为准。任何与本文件不一致的口头约定或历史版本均以本文件为准。

# 一、 版本信息

版本号：V1.1

创建日期：2026年8月4日

更新日期：2026年8月12日

编撰人：Mark、Betta

# 二、 变更日志

|**时间**|**版本号**|**变更人**|**主要变更内容**|
|---|---|---|---|
|2026/8/4|V1.0|Quinn|新建|
|2026/8/12|V1.1|Quinn|新增管理后台模块需求：资产统计（渠道商资产查询db sql）、归集管理调整（待归集统计、已归集统计、归集策略新增最高存储值）、Gas管理（支出统计与监控、对账、自动补水）、MUSD 统计；同步整合既有 Gas 费监控/统计功能说明|
|||||

# 三、 文档说明

## 名词解释

|**术语 / 缩略词**|**说明**|
|---|---|
|Gas|链上交易需要支付的费用，各链计费方式不同|
|Gas Sponsorship|Gas 代付的统称，让交易发起钱包无需持有原生代币也能发起交易|
|Fee Payer|Solana 上的机制，交易结构中的独立字段，允许交易费由另一个钱包支付|
|法币预付|Privy Sponsorship 的计费方式：在后台绑定信用卡储值美元，代付发生后从美元余额扣费，无需持有原生代币|
|Bandwidth|Tron 上的数据存储资源单位，每账户每天免费 600（带宽）|
|Energy|Tron 上智能合约执行的资源单位，无免费额度（能量）|
|地址激活|Tron 地址创建后需要激活才能接收 TRC20 代币，约需 1.1 TRX|
|Safeheron Gas Service|Safeheron 官方服务，用 USDT 支付 Ethereum 与 TRON 的 Gas，不支持 Solana|
|Safeheron Gas Wallet|Mullet 在 Safeheron 平台自建的专用 Gas 金库，存 ETH / SOL / TRX|
|CatFee.io|TRON Energy 租借市场，本方案的主力供应商|
|ATA|Associated Token Account，Solana 上的代币账户，创建需支付 rent（≈0.002 SOL）|
|资产管理|管理后台「资产管理」模块，涵盖资产统计、归集管理、Gas管理、MUSD 统计四个子模块|
|资产统计|以下简称「资统」。资产统计渠道商资产查询：开放数据库查询即可，不做单独接口缓存|
|渠道商|Mullet 平台的入金/出金支付通道（Privy / deBridge / Jupiter / LI.FI / Rango / RocketX），配置在 `channel_configs`，支持的链币在 `channel_token_configs`|
|归集策略|`collection_strategies` 表配置，按 (链,币种) 一行策略：触发值、批次、间隔、Gas 闸门、执行开关；本次新增**最高存储值**|
|最高存储值|归集策略新增字段：收款钱包余额超过该值时**立即启动归集**（不等定时任务）；在安全存储值以内的钱包按定时任务一天执行一次归集|
|待归集统计|管理后台归集管理新增统计口径：当前链上余额 > 0 且尚未归集的用户收款钱包（与归集执行器同源，链上实查）|
|已归集统计|管理后台归集管理新增统计口径：历史已成功归集的数量（`collection_transactions.status=confirmed` 汇总，支持按今日/累计/时间区间筛选）|
|Gas管理|管理后台「Gas管理」子模块：Gas 费支出统计与监控、Gas 费对账、服务商账户余额监控与自动补水、Gas Sponsorship 额度管理|
|五个源|Gas 消耗统计的五个付费来源：Gas Sponsorship、Safeheron Gas Service、CatFee、TronSave、Gas Wallet|
|Gas 对账|每日执行 Gas Sponsorship / Safeheron Gas Service 的账单消耗，与链上每笔交易实际消耗的数量价值比对|
|MUSD 统计|管理后台「MUSD 统计」子模块：MUSD 流通量、累计发放/回收、待回收、持有人数、代理商返佣支出、活动发放、用户钱包余额与未归属余额|
|安全存储值|归集策略既有「触发值」概念：用户钱包余额超过安全存储值时按定时任务归集；低于安全存储值不归集（防止频繁小额归集浪费 Gas）|

# 四、 需求背景

## 4.1产品 / 数据现状

Mullet的链上服务由Privy+Safeheron两方共同承担，分别管理用户收款钱包、交易钱包与业务钱包；理解这两方形态是理解全部 Gas 需求的前提。

### 钱包定义

**Privy侧钱包（收款钱包、交易钱包）**

|**钱包**|**描述**|
|---|---|
|收款钱包|为每个用户在 Solana / Ethereum 主网 / Tron 上创建独立收款钱包，用于监听和识别用户充值稳定币。Ethereum 主网地址同时支持接收 USDT (ERC20) 与 USDC|
|交易钱包|用户站内交易使用的 MUSD 钱包（Solana 上），承载所有平台内结算（交易盈亏、活动奖励等）|

**Safeheron侧钱包（业务钱包）**

|**钱包**|**描述**|
|---|---|
|MUSD金库|存储MUSD发放总量的核心金库|
|MUSD管理钱包|用于管理用户出金时MUSD的发放和回收|
|MUSD活动钱包|Mullet 发起的活动结算统一从该钱包支出|
|MUSD代理商佣金钱包|代理商发起佣金提现后，从该钱包向代理商交易钱包转 MUSD|
|LD钱包|平仓交易盈亏结算：用户盈利时转出 MUSD，用户亏损时接收 MUSD|
|出金热钱包|存储多链稳定币钱包，用于用户通过加密货币提现的结算|
|Gas Wallet|Gas钱包，专用RSA+API Key，API Co-Signer模式；只存储多链原生代币（SOL、TRX...），负责向下层支出钱包分发|

### 链上交易

**Privy侧钱包交易**

|**场景**|**涉及链**|**频率**|
|---|---|---|
|激活钱包|Tron、Solana|新用户创建1次|
|资产归集|Tron、Solana、Ethereum|每次归集策略触发|
|平仓结算（亏损）|Solana|交易平仓结算|
|出金（回收MUSD）|Solana|用户每次提现触发|

**Safeheron侧钱包交易**

|**场景**|**涉及链**|**频率**|
|---|---|---|
|发放MUSD|Solana|每次入金|
|LD钱包结算（用户盈利）|Solana|每次用户盈利平仓结算|
|活动奖励发放|Solana|活动奖励定时发放时|
|代理商佣金提现|Solana|代理商每次提现|
|用户Crypto提现|Solana、Tron、Ethereum|用户每次选择Crypto出金|
|Safeheron站内发起资产调度|Solana、Tron、Ethereum|每次资产调度时|

### 核心问题

基于当前Mullet复杂的链上结算服务结构，在正常线上运营过程中会面临2个核心问题：
**问题1:Gas费从哪出**

- 用户充值稳定币时，收款钱包内没有任何原生代币，无法自行发起归集交易

- TRON 地址未激活时甚至无法接收 USDT-TRC20，用户从交易所提币会直接失败

- 给每个用户地址预存原生代币在规模化后成本不可接受

- Safeheron 业务钱包同样需要 Gas，且不同链的供给渠道能力不同

**问题2:财务无法对险**

- Gas 消耗散布在数百个用户钱包与 7 个业务钱包中

- 三条链的计费机制完全不同（Solana lamport、Ethereum gwei、TRON 双资源模型）

- Privy Sponsorship 与 Safeheron Gas Service 都是第三方先垫付、事后计费的黑盒服务，账单口径与链上真实成本不一定一致

- 缺少统一记账维度，无法回答**『本月入金业务的 Gas 成本是多少』**

## 4.2 调研分析

> 记录方案成型过程中的选型调研。每项给出调研目的、关键发现与结论，供后续复盘与决策追溯。
>
>

### Privy Gas Sponsorship 能力

**调研目的：确认 Privy 的 Gas Sponsorship 能覆盖哪几条链的交易，未覆盖的部分需要何种替代方案。**

|**链**|**支持情况**|**代付机制**|**协议层原理**|
|---|---|---|---|
|Solana|支持|Fee Payer|交易结构中有独立的 feePayer 字段，付费账户与签名账户天然分离，代付方仅需追加签名|
|Ethereum|不支持|Paymaster|经 ERC-4337 EntryPoint 与 Paymaster 合约代付，Paymaster 在 EntryPoint 的押金按 actualGasCost 扣除|
|Tron|不支持|--|Tron 资源模型（Bandwidth 与 Energy）与 EVM / Solana 完全不同，协议层不存在代付机制|

Privy Gas Sponsorship 不要求 Mullet 持有或托管原生代币。计费方式是在 Privy 后台绑定信用卡并储值美元，代付发生后从美元余额中扣费：

|**维度**|**说明**|
|---|---|
|资金形态|美元预付余额，非加密资产。无需采购、托管或补给 SOL 与 ETH|
|充值方式|Privy 后台绑定信用卡，支持手动储值与自动续费|
|扣费时点|代付交易上链后按实际 Gas 消耗折算美元扣除|
|对 Mullet 的影响|取消原计划的两个原生代币资金池；Gas Wallet 不再需要持有 ETH|
|新增风险点|信用卡支付失败或余额耗尽会直接导致代付中断，用户交易失败|
|核对影响|账单为美元金额，与链上原生代币成本之间存在折算汇率，需在核对时单独拆解|

**结论**

- Solana 与 Ethereum 的用户端交易全部交由 Privy Gas Sponsorship 承担，Mullet 不自建用户端代付逻辑

- 用户端代付以美元预付余额结算，Mullet 无需为此持有任何原生代币

- Ethereum 侧 USDT 与 USDC 走同一条路径，无需按币种分流

- Tron 因协议限制无法使用任何代付机制，用户端保持地址激活加能量租赁方案

### Safeheron Gas Service能力

**调研目的：确认能否用 Safeheron 官方服务覆盖全部业务端钱包的 Gas 支付**

|**链**|**支持情况**|**Mullet 采用情况**|
|---|---|---|
|**Ethereum (ERC20)**|支持，USDT 支付 Gas|待确定是否开启|
|**Base / Arbitrum / Polygon**|支持，USDT 支付 Gas|预留：开启对应网络后直接生效|
|**Tron (TRC20)**|支持，USDT 支付 Gas|已启用：业务端 TRON 交易|
|**BNB Chain (BEP20)**|支持，USDT 支付 Gas|预留：按需启用|
|**Solana**|支持，USDT 支付 Gas|待确定是否开启|

**结论**

- Solana、Ethereum、Tron的业务端交易全部交由 Safeheron Gas Service 承担，Mullet 不自建业务端代付逻辑

- 业务端代付以稳定币预付余额结算，无需为此持有任何原生代币

- Safeheron支持接口查询Gas Service账户消费情况，也支持人工导出

- MUSD- ATA代币账户需要Rent激活预计0.002 SOL；Safehron侧也是从Gas Service核算（用户首入MUSD发放时）

### Tron调研

**调研目的：确认Tron交易机制、成本及解决方案**

在TRON网络中，能量（Energy）和带宽（Bandwidth）的底层原理，本质上是**将计算机硬件资源（CPU、存储、网络传输）进行数字化度量的机制**。Tron可以消耗Energy、Bandwidth、TRX作为交易成本；在TRON网络中，发起任何一笔交易都会遵循一套**固定的、自动的扣除顺序**。网络会优先使用免费或低成本的资源，如果这些资源不足，才会最终“燃烧”钱包里的 TRX 代币。

|**优先级**|**消耗类型**|**获取方式**|**优点**|**缺点**|
|---|---|---|---|---|
|1|带宽|每个地址免费带宽（每日600）|完全免费|带宽每日有限，只能执行基础交易|
|2|能量|质押TRX获取|资产无损，能量可自动恢复|资金占用大（单笔转账需质押数千 TRX）|
|3|燃烧TRX|市场购买/兑换、网络参与与收益|无需任何提前操作，直接发起转账|费用高昂|

在Tron网络中，针对 USDT 交易高频需求，自行质押（本地质押）和能量租赁是两种最主流的省钱省手续费方案。

以下是这两种方式在**资金占用**、**成本效率**和**操作便利性**上的全方位对比：

|**维度**|**自行质押**|**能量租赁**|
|---|---|---|
|底层逻辑|把自己的 TRX 锁定在钱包里，换取资源|花少量的 TRX 租金，买别人的资源|
|资金占用|**极大**。需要几千甚至上万枚 TRX|**极小**。只需支付几枚 TRX 的租金|
|本金分析|**零风险**。资产仍在自己钱包，只是被锁定|**零风险**。仅支付租金，无需出让本金|
|资产变现|**有延迟**。解除质押（Unstake）需要等待 14 天|**即时**。本金未被锁定，可随时转账或变现|
|适合平台/阶段|长期持币的大户、超高频交易平台|散户、中小企业、临时/中低频转账服务平台|

**结论：**

- Tron交易优先选择能量租赁服务，相比于直接燃烧 TRX（每笔需要 13 ~ 27 TRX），租赁可以**直接省下 70% 左右的手续费**，且完全不需要囤积几十万枚 TRX。

### Tron Energy租赁供应商

**调研目的：为Tron Energy租赁服务商选择做支撑**

针对要求的“低价格”**与**“能量接收地址自定义（API）”**，找了四家平台（Catfee.io、TronSave.io、Feee.io、Netts.io）在行业内都非常知名，但它们的**产品定位、底层机制和价格策略有明显的代际差异和优缺点。

以下是针对这四家平台的深度横向调研与比对分析：

|维度|Catfee.io|TronSave.io|Feee.io|Netts.io|
|---|---|---|---|---|
|定位|新一代开发者全能工具箱箱 (高性能基础设施)|P2P 撮合与自动订阅平台|老牌去中心化竞价 C2C 市场|全网聚合器 & B端专业 API 平台|
|核心机制|全球节点集群 + 链上点对点委派|智能合约托管与内部余额自动购买|链上自由竞价撮合机制|20+ 多矿池瀑布流路由|
|价格水平|**极低**（直供模式，省去中间商，大户/API费率极优）|**中等**（支持 Fast/Medium 阶梯价，容易受市场供需影响波动）|**中等偏低**（完全取决于散户竞争挂单）|**极具竞争力**（企业用户可拿大客户批发折扣价）|
|自定义接收|**极佳**（支持 API 毫秒级派发，可多次委派至同一地址）|**高**（支持在 Auto Buy 规则中配置任意接收地址）|**高**（支持标准的 API receiver_address 传参）|**极佳**（支持高度定制的多地址、按分钟级委派）|
|抗断供稳定性|**极高**（拥有自建海量资金池与升级过的异地数据中心）|**中等**（高峰期大额订单偶尔会出现部分缺能或延迟到账）|**中等偏低**（极端行情下，因低价单没人接会发生卡单）|**极高**（A矿池没能自动切B矿池，属于冗余容灾型）|

**深度分析**

1. **Catfee.io**

- **核心优势**：
  - **价格极低**：其团队主打“去除中间商抽成”的直供概念，大资金池的规模化效应使其能给 API/B 端用户提供几乎贴近全网底价的费率。
  - **技术架构过硬**：完成过大规模全球数据中心升级（新加坡/洛杉矶），每日处理 API 调用达数亿次，派发延迟极低（通常 6 秒内到账）。
  - **自定义极高**：不仅支持任意指定接收地址，还打破了传统平台“一个地址在单笔租赁未结束前无法重复叠加委派”的限制，支持同一地址多笔叠加、按分钟计算收益
- **劣势**：品牌相比 Feee.io 属于后起之秀，需要技术团队去熟悉其相对较新的 SDK 环境。

2. **Netts.io**

- **核心优势**：
  - **稳定性无敌**：它本身是一个“聚合器”（Aggregator）。它打通了包括自身、Feee、JustLend 在内的 20 多个主流能量池。如果您的自定义接收地址急需能量，而某个池子正好枯竭，Netts 会在底层通过 API 瀑布流路由秒级切换到另一个有能的池子，**彻底杜绝了因断供导致的 Out of Energy 风险**。
  - **大客户折扣**：虽然零售价可能略高，但其对对接 API 的高频交易商提供极大的阶梯量化折扣，量大时价格非常划算。
  - **劣势**：平台作为聚合者，在极个别情况下会带有轻微的通道溢价，对极小额零散购买的用户来说不如去中心化平台便宜。

3. **TronSave.io**

- **核心优势**：
  - **自动化触发（Auto Buy）**：它的 API 和后台允许设置一个“资源购买阈值（Threshold）”。例如：可以通过 API 设定，当某个自定义接收钱包的能量低于 32,000 时，系统自动从充值在 TronSave 内部的余额里扣款并自动补满能量。这种“Set-it-and-Forget-it（设置完即可忘记）”的模式对需要长期静默维护热钱包的企业非常省心。
- **劣势**：**高峰期稳定性受考验**。根据波场社区（TRON DAO Forum）的用户真实反馈，在遇到全网转账高峰时，大额能量订单（如一次性要几百万能量）可能会出现订单拆分、派发延迟或部分缺能的“卡单”现象。

4. **Feee.io**

- **核心优势**：
  - **纯粹的 C2C 竞价**：它是波场生态最早的能量交易所之一。如果想追求极端低价，可以通过 API 挂出一个非常低的买单，等链上持有闲置 TRX 带宽能量的散户（Sellers）来接单。在全网不拥堵时，能薅到极便宜的羊毛。
- **劣势**：
  - **极端行情容易卡单**：因为是撮合机制，一旦遇到行情暴跌大家疯狂出货（或者某些项目打新），全网能量供不应求，你如果坚持低价单，就不会有散户接单，会导致你的系统转账严重卡顿。
  - 接口较为传统，异步 Webhook 的响应和高并发处理能力在面对现代高频网关时稍显吃力

**结论**

| 供应商 | 角色 | 路由策略 |
| --- | --- | --- |
| **CatFee.io** | 主力 | 默认优先使用，覆盖 80% 以上的归集请求 |
| **TronSave.io** | 兜底 | CatFee API 失败率超 5% 或价格异常上涨时自动切换 |

两家供应商各充值账户余额，允许 API 按需扣款。切换逻辑由 Mullet 后端归集服务实现，对上层业务透明。双供应商配置的目的是消除单点故障，而非价格竞价。

## 4.3 结论

**Privy侧交易场景Gas费支出源**

|**场景**|**涉及链**|**频率**|**Gas费支出源**|
|---|---|---|---|
|激活钱包|Tron|新用户创建1次|Gas Wallet|
|资产归集|Tron、Solana、Ethereum|每次归集策略触发|Ethereum、Solana：Gas Sponsorship；Tron：优先宽带+Energy租赁|
|平仓结算（亏损）|Solana|交易平仓结算|Gas Sponsorship|
|出金（回收MUSD）|Solana|用户每次提现触发|Gas Sponsorship|

**Safheron侧交易场景Gas费支出源**

|**场景**|**涉及链**|**频率**|**Gas费支出源**|
|---|---|---|---|
|发放MUSD|Solana|每次入金+首次发放MUSD激活用ATA帐户|Gas Service|
|LD钱包结算（用户盈利）|Solana|每次用户盈利平仓结算|Gas Service|
|活动奖励发放|Solana|活动奖励定时发放时|Gas Service|
|代理商佣金提现|Solana|代理商每次提现|Gas Service|
|用户Crypto提现|Solana、Tron、Ethereum|用户每次选择Crypto出金|Gas Service|
|Safeheron站内发起资产调度|Solana、Tron、Ethereum|每次资产调度时|Gas Service|

# 五、 需求清单

> 管理后台 = `mullet-manager`（运营/管理端），后端能力位于 backend Worker `/api/trade-payment/paymentApi` 系列接口（归集管理/Gas费管理已落地），新增页面路由需在 `mullet-manager/src/pages/admin/*` 下补充。

|**平台/端口**|**模块**|**子模块**|**功能**|**说明**|
|---|---|---|---|---|
|管理后台|资产统计|渠道商资产查询|渠道商资产统计查询|**开放数据库查询即可**，不做接口缓存；渠道配置在 `channel_configs`，币种链在 `channel_token_configs`|
||归集管理|待归集统计|待归集列表 / 统计|链上实查口径（当前余额 > 0 的活跃收款地址），区别于账本累计|
||归集管理|已归集统计|已归集数量 / 金额统计|`collection_transactions.status=confirmed` 汇总，支持今日/累计/时间区间|
||归集管理|归集策略|归集策略配置（调整）|新增**最高存储值**：余额超过最高存储值 → **立即启动归集**（不等定时）；安全存储值以内 → 按定时任务**一天一次**归集|
||归集管理|归集任务与明细|任务列表 / 明细|已有：DCRJ 任务、逐笔明细、失败熔断、手动归集|
||Gas管理|Gas 费支出统计与监控|Gas Wallet + 服务商账户余额监控 + 预警|Gas Sponsorship、Gas Service、CatFee、TronSave、Gas Wallet 五个源监控余额与预警|
||Gas管理|Gas 费对账|每日对账|每日执行 Gas Sponsorship 和 Gas Service 的消耗，与链上每笔交易 Gas 费消耗的数量价值比对|
||Gas管理|Energy 租赁账户自动补水|CatFee / TronSave 自动补水|账户余额 TRX 低于阈值时自动请求 Gas Wallet 补水至最佳值|
||Gas管理|Gas Sponsorship 额度调整|消费额度监控|Gas Sponsorship 通过绑定信用卡扣费，后台设置消费额度进行监控|
||Gas管理|Gas 消耗统计|五个源统计|统计 Gas Sponsorship、Gas Service、CatFee、TronSave、Gas Wallet 各自消费情况|
||MUSD 统计|MUSD 概览|流通量 / 发放 / 回收 / 持有人|MUSD 流通量（链上真实持有者总和）、累计发放、累计回收、待回收、持有人数|
||MUSD 统计|MUSD 明细|交易记录 / 持有列表|链上 MUSD 交易记录（按类型分类）、持有列表（映射到平台用户）|
||MUSD 统计|MUSD 专项支出|返佣 / 活动支出|代理商返佣支出、活动发放合计|

# 六、 需求详细说明

## 6.1 模块总览

管理后台「资产管理」含四个子模块：**资产统计**、**归集管理**、**Gas管理**、**MUSD 统计**。

```mermaid
graph TD
    A[管理后台 · 资产管理] --> B[资产统计]
    A --> C[归集管理]
    A --> D[Gas管理]
    A --> E[MUSD 统计]
    B --> B1[渠道商资产查询<br>开放数据库查询即可]
    C --> C1[待归集统计]
    C --> C2[已归集统计]
    C --> C3[归集策略<br>新增最高存储值]
    C --> C4[归集任务 / 明细 / 手动归集]
    D --> D1[Gas 费支出统计与监控<br>（五个源）]
    D --> D2[Gas 费对账<br>（每日）]
    D --> D3[Energy 租赁账户自动补水]
    D --> D4[Gas Sponsorship 额度调整]
    E --> E1[MUSD 概览 / 交易记录 / 持有列表]
```

> 代码现状速览（backend）：
>
> - **归集管理**：`/collection/pendingList`（待归集，链上实查）、`/collection/manualCollect`（手动归集）、`/collection/taskList`、`/collection/taskDetail`、`/collection/strategy/list|save|update|toggle`（策略管理）——均在 `routes/trade-payment.ts`；执行引擎 `cron/collection-executor.ts`，明细落 `collection_transactions`。
> - **Gas管理**：`/gas/overview`（各链累计支出 + Gas 钱包地址余额）、`/gas/transactionList`（Gas 交易明细分页）；余额监控/补水在 `cron/wallet-monitor.ts` 与 `services/safeheron/gas-wallet.service.ts`。
> - **MUSD 统计**：`/assets/musd`、`/assets/musd/transactions`、`/assets/musd/holders`。
> - **资产统计（渠道商）**：底层数据即 `channel_configs` / `channel_token_configs` / `swap_orders` / `bridge_orders` / 入出金流水，直接开库查询。

## Tron Energy租赁流程图

## 交互原型图

[mullet-admin-payments.html](https://kjpjruy29wxh.jp.larksuite.com/wiki/HiWHwvxO5iC8VxkDzukjZ2rDpve?from=from_copylink)

## 6.2 功能说明

### 资产管理 · 资产统计

|**序号**|**模块**|**子模块**|**功能**|**功能详细说明**|**交互图**|
|---|---|---|---|---|---|
|1|资产统计|渠道商资产查询|渠道商资产 / 渠道配置查询|**开放数据库查询即可**：直接查询 `channel_configs`（渠道名称、类型、费率、加价、开关状态、支持链币）、`channel_token_configs`（渠道 × 链 × 币种、最低入金量、买卖开关）、`swap_orders` / `bridge_orders`（通道订单流水）、入金/出金流水，不做接口缓存、不做聚合预计算。前端页面可直接调用现有 `/channelConfig/list`、`/channelTokenConfig/list`、`/channel/orderPageList` 或数据库直查|—|

### 资产管理 · 归集管理（调整）

归集管理在既有「待归集列表 / 手动归集 / 归集任务 / 归集明细 / 归集策略」基础上，**新增待归集统计、已归集统计、归集策略新增最高存储值**三项能力。

|**序号**|**模块**|**子模块**|**功能**|**功能详细说明**|**交互图**|
|---|---|---|---|---|---|
|2|归集管理|待归集统计|待归集数量 / 金额统计|**待归集 = 链上实查口径**：候选池为全量活跃存款地址（`user_deposit_addresses`，SOL / ETH / TRON）× 该链支持的币种组合，逐一实查链上余额（SOL `getMultipleAccounts`、EVM Multicall3、TRON 分块 `eth_call`），**仅统计链上余额 > 0 的行**。可按用户 / 交易账户 / 地址 / 链 / 币种筛选，聚合出待归集笔数与总金额。快照缓存 60s（KV），`?refresh=1` 强制重扫|—|
|3|归集管理|已归集统计|已归集数量 / 金额统计|**已归集 = `collection_transactions.status=confirmed` 汇总**（真实链上回执确认），支持**今日已归集**（`collectedAt >= 当日 0 点）与**累计已归集**，可按时间区间 / 链 / 币种筛选。已存在 KPI 口径：`/assets/usdc` 返回 `totalCollected`（累计）、`todayCollected`（今日）、`pendingCollection`（待归集 pending/packing）|—|
|4|归集管理|归集策略（调整）|**新增最高存储值**|策略表 `collection_strategies` 新增字段：**最高存储值（max_storage）**。执行逻辑分两级：<br>① 收款钱包余额 **> 最高存储值** → **立即启动归集**（不等定时任务，每次巡检 tick 直接触发）；<br>② 余额在**安全存储值（triggerAmount）~ 最高存储值之间** → 按策略定时任务执行归集（既有 `intervalMinutes` 间隔，需求口径为**一天执行一次**）；<br>③ 余额 ≤ 安全存储值 → 不归集（避免小额频繁归集浪费 Gas）。Gas 闸门（单笔 Gas < `max_gas_fee`）与失败熔断逻辑对两级触发同样生效|—|
|5|归集管理|归集任务 / 明细|任务列表 / 明细 / 手动归集|既有能力，保留：策略驱动自动建任务（`DCRJ` 前缀）、手动批量归集（同步建任务 + 后台异步执行，`minAmount=0` 不受策略阈值限制）、失败地址自动回到待归集（隐式重扫）、失败熔断（连续 3 次熔断 + Lark 告警 + 24h 冷却 + 手动可强试）|—|

> **归集策略字段说明（含新增）**：

| 字段 | 说明 |
| --- | --- |
| `strategy_id` / `name` | 策略 ID / 展示名称 |
| `chain_id` | SOL / ETH / BSC / TRON |
| `token` | USDC / USDT / ETH / BNB / TRX |
| `trigger_amount` | **安全存储值（触发阈值）**：余额超过该值进入定时归集（微单位存储，列表展示 /1e6） |
| `max_storage_amount` | **最高存储值（新增）**：余额超过该值**立即归集** |
| `max_wallets_per_task` | 单批最多钱包数 |
| `interval_minutes` | 定时归集间隔（需求口径默认一天一次） |
| `max_gas_fee` | 单笔 Gas 费上限（原生单位），null=不设闸门 |
| `status` | active / disabled |

### 资产管理 · Gas管理

|**序号**|**模块**|**子模块**|**功能**|**功能详细说明**|**交互图**|
|---|---|---|---|---|---|
|6|Gas管理|支出统计与监控|Gas Wallet + 服务商账户余额监控 + 预警|五个源的余额 / 消费监控与预警：**Gas Sponsorship**（美元预付余额）、**Safeheron Gas Service**（USDT 预付余额）、**CatFee**（TRX 预付余额）、**TronSave**（TRX 预付余额）、**Gas Wallet**（Safeheron 托管原生币 ETH / SOL / TRX 余额）。低于阈值触发 Lark 告警（`wallet-monitor.ts` `checkCatFeeBalance` / `checkTronSaveBalance` / `checkAndTopUpGasWallet` 已落地，`*/10` 分钟巡检）|—|
|7|Gas管理|Energy 租赁账户自动补水|CatFee / TronSave 账户自动补水|CatFee / TronSave 账户余额监控，**TRX 余额低于阈值时自动请求 Gas Wallet 补水至最佳值**。补水来源为 Gas Wallet（Safeheron Vault），经 `sweepToHotWallet` 内部转账完成，`customerRefId` 按 `gas_topup:{accountKey}:{coinKey}:{UTC小时}` 去重。自动补水开关 `GAS_WALLET_AUTO_TOPUP_ENABLED`，缺省 false 仅监控 + 告警|—|
|8|Gas管理|Gas Sponsorship 额度调整|消费额度监控|Gas Sponsorship 通过绑定信用卡扣费，后台可设置/调整**消费额度阈值**，对 Gas Sponsorship 的美元余额进行监控与预警（新增需求，参照六个源监控同套预警能力）|—|
|9|Gas管理|Gas 消耗统计|五个源统计|统计 **Gas Sponsorship、Safeheron Gas Service、CatFee、TronSave、Gas Wallet** 五个源各自消费情况（按日 / 累计 / 时间区间）。链上真实 Gas 消耗汇总：`gas_transactions`（`status=confirmed`，按 chainId + gasCurrency 分组，`/gas/overview` 已落地）；服务商 / 预付余额侧消费：CatFee / TronSave 记账在 `api-usage-tracker.ts`（`recordCatFeeSpend` / `recordTronSaveSpend`），Gas Sponsorship / Gas Service 账单按官方对账导出或接口查询|—|
|10|Gas管理|Gas 费对账|每日对账|**每日执行** Gas Sponsorship 与 Safeheron Gas Service 的账单消耗，与链上每笔交易实际 Gas 消耗做**数量 + 价值比对**：<br>① 链上侧：`gas_transactions` / `collection_transactions.gas_fee`（EVM 取回执 `gasUsed×effectiveGasPrice`、SOL 取 `meta.fee`、TRON 取 `gettransactioninfobyid.fee`）；<br>② 账单侧：Privy Gas Sponsorship 美元账单、Safeheron Gas Service USDT 消费（接口查询 + 人工导出）；<br>③ 差异拆解：美元账单与链上原生代币成本之间存在折算汇率，汇率波动单独列示；差异超阈值告警|—|

### 资产管理 · MUSD 统计

|**序号**|**模块**|**子模块**|**功能**|**功能详细说明**|**交互图**|
|---|---|---|---|---|---|
|11|MUSD 统计|概览|MUSD 概览 KPI|流通量（= 链上真实持有者之和，不含创世未发行储备）、累计发放（mint confirmed）、累计回收（burn confirmed）、待回收（pending burn）、持有人数（可映射到平台用户的地址数）、代理商返佣支出（agent_rebate confirmed）、活动发放（activity confirmed）、用户钱包余额、未归属余额。已落地：`/assets/musd`|—|
|12|MUSD 统计|交易记录|MUSD 链上交易记录|链上 MUSD 交易同步记录（`musd_transactions`），类型分类：issue(发放) / recycle(回收) / agent_rebate(代理商返佣) / activity(活动支出) / other；分页筛选。已落地：`/assets/musd/transactions`|—|
|13|MUSD 统计|持有列表|MUSD 持有列表|链上真实持有者枚举（`getProgramAccounts` 按 mint 过滤），排除五钱包 + 内部地址后映射平台用户；未归属持有单独列示。已落地：`/assets/musd/holders`|—|

# 七、 非功能需求

|**编号**|**类别**|**要求**|
|---|---|---|
|NFR-1|查询性能|待归集统计为链上实查，实查结果快照缓存 60s（KV），避免高频刷新重复扫链；`?refresh=1` 强制重扫|
|NFR-2|查询性能|渠道商资产查询开放数据库直查，不做聚合预计算与接口缓存；前端分页 / 条件筛选由 SQL 承担|
|NFR-3|监控时效|服务商账户余额与 Gas Wallet 余额巡检周期 `*/10 * * * *`（10 分钟）；低于阈值立即 Lark 告警；自动补水按开关控制|
|NFR-4|合规安全|Gas 补水 / 归集等写操作沿用既有鉴权体系（`X-API-Key: ADMIN_API_KEY`，`requireAdminAuth` / `requireGasWalletReadAuth`）；管理后台按钮级权限沿用 code 字段|
|NFR-5|口径唯一|「待归集」统一链上实查口径；「已归集」统一 `confirmed`（真实链上回执）；「流通量」统一链上真实持有者之和——各页面不得混用账本累计口径|
|NFR-6|可追溯|归集 / Gas 补水等写操作全部走 `collection_transactions` / `gas_transactions` / `chain_task_log` 审计落库，支持任务级溯源与对账|

# 八、 埋点

无

# 九、 项目规划

[Meego Title: [需求]Gas费管理+后端监控对账](https://project-jp.larksuite.com/uwg81j/story/detail/24154385)

# 附录

无
