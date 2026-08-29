# Safeheron MPC Sign 方案：changeType=4 结算明细上链（Solana Memo）

> 调研日期：2026-07-05
> 结论：**可行，官方文档明确支持，需联系 Safeheron 申请开通 MPC Sign**

## 1. 背景：changeType=3 有 memo，changeType=4 没有

成交结算回调（Java → Worker）有两条链上路径：

| | changeType=3（亏损/手续费） | changeType=4（盈利/退款） |
| --- | --- | --- |
| 资金方向 | 用户 MUSD 钱包 → LD 结算钱包 | LD 结算钱包 → 用户 MUSD 钱包 |
| 签名方 | Privy（用户子地址） | Safeheron（平台金库） |
| 代码路径 | `handleUserPrivyTransfer`（自拼原始交易） | `payoutMusdFromPlatform` → Safeheron 托管转账 |
| 链上 memo | ✅ 完整结算明细（订单号/品种/方向/开平仓价/盈亏/手续费） | ❌ 无 |

changeType=4 丢 memo 的根因：Safeheron 托管转账 API（`/v3/transactions/create`）的
`memo` 字段**只支持 TON/XRP/Stellar** 这类需要目标标签的链，Solana 不适用；`note`
字段虽支持所有链，但只存于 Safeheron 后台系统，**不会写上链**。所以哪怕 Java 传了
memo，走托管转账路径就必然丢在链下。

## 2. 决定性证据：MPC Sign Ed25519 支持不定长 data

**密码学前提**：Solana 的 Ed25519 签名是对**完整序列化 message** 签的——Ed25519
算法内部自带 SHA-512，不能预哈希。如果 Safeheron MPC Sign 只收 32 字节哈希，这条路
就是死的。

核实官方 API 文档（docs.safeheron.com/api/en.html，`/v1/transactions/mpcsign/create`
字段定义原文）：

> For secp256k1 algorithm: The length of the data to be signed is fixed and is equal
> to a 32-byte length hexadecimal string obtained through a hash function after
> serializing the transaction.
>
> **For Ed25519 algorithm: The length of the data to be signed is not fixed** and can
> be either a hexadecimal string generated from the serialized transaction, or a
> 32-byte hexadecimal string obtained through a hash function after serializing the
> transaction. The specific format of the data to be signed is determined by the
> signing characteristics of the chain.

即 Ed25519 的 `data` **允许直接传序列化后的完整交易 message**，且文档示例请求本身
就是 `"signAlg": "ed25519"`。密码学上完全走得通。

补充：Web3 API 的 `signTransaction` 只支持 EVM，Solana 场景下 MPC Sign 是唯一选项。

## 3. 怎么联系开通（官方流程）

MPC Sign 需要 Safeheron Support 开通专门 policy（未开通调用报 **error 9028** =
policy not configured）。官方渠道与模板：

- **邮箱**：<support@safeheron.com>（管理员变更类请求需 CC 全部其他 admin，
  MPC Sign policy 申请建议同样 CC，按团队决策模式 M/N 需相应数量 admin 回复确认）
- **官方模板页**：
  [MPC Sign Policy — Safeheron Help Center](https://support.safeheron.com/help-center/product-and-solution/dive-into-safeheron/mpc-sign-policy)

### 3.1 申请邮件需要提供的内容

| 项 | 我们的值 |
| --- | --- |
| **Team ID** | Safeheron 控制台 → Settings → 点团队名可见 |
| **业务描述** | Solana SPL Token（MUSD）结算/返佣/赠金发放，需在转账交易中附加 Memo Program 指令把明细写上链；Safeheron 托管转账不支持 Solana memo，故需 MPC Sign（ed25519）对自拼交易签名 |
| **Policy 配置** | Initiator：我们的 API Key；Source：**四个 MUSD vault account 都要包含**——musd_manager（法币入金/正向调账）+ musd_ld（changeType=4 结算）+ musd_agent（返佣）+ musd_activity（赠金），policy 按账户生效；Priority：数字优先级；Approval node：API Co-Signer（自动审批，见 §5.1 时效原因） |

参考邮件骨架：

```text
Subject: MPC Sign Policy Request

Team ID: <team id>
Description of Business Setting:
  We settle trading PnL on Solana via SPL token (MUSD) transfers and need to
  attach a Memo Program instruction (settlement details) to each transfer.
  Custodial transfers do not support memo on Solana, so we build the raw
  transaction ourselves and need MPC Sign (ed25519) for the vault signature.
Policies requested:
  - Initiator: API Key <apiKey>
  - Source: Vault accounts <musd_ld accountKey>, <musd_agent accountKey>,
            <musd_activity accountKey>   (settlement / commission / gift payouts)
  - Approval node: API Co-Signer <cosigner id> (auto-approval via callback)
  - Priority: 1
```

### 3.1.1 直接找 Safeheron 对接人开通（可代替正式邮件）

三个源金库的 vault accountKey（2026-07-06 从 D1 platform_wallets 核实）：

| 金库 | Solana 地址 | Safeheron accountKey |
| --- | --- | --- |
| musd_ld（结算，changeType=4） | 52qD88kH…uCM9i | `accountsitio3b8qtlylhz7h7e0e779f62af001` |
| musd_agent（返佣，changeType=6） | 9SkJZ8dD…DH2uY | `accountsivpn3b8qqjjqjv6m7e0e71a42aaf003` |
| musd_activity（赠金，changeType=6） | GyZgpqGG…QC9Wzr | `accountszrnh3b8rlmroom5y7e0c8f83d169001` |

可直接发给对接人的话术：

```text
你好，我们想开通 MPC Sign（签名算法 ed25519，Solana 链）。

用途：我们的 MUSD（Solana SPL Token）结算/返佣/赠金发放需要在转账交易里
附加 Memo Program 指令，把业务明细写上链。托管转账接口在 Solana 上带不了
memo，所以需要用 MPC Sign 对我们自己构造的交易做签名。

Policy 配置：
- Initiator：我们 API 对接用的 API Key
- Source（三个 vault account 都要）：
  accountsitio3b8qtlylhz7h7e0e779f62af001（LD 交易结算钱包）
  accountsivpn3b8qqjjqjv6m7e0e71a42aaf003（代理商返佣钱包）
  accountszrnh3b8rlmroom5y7e0c8f83d169001（活动支出钱包）
- Approval node：我们已配对运行的 API Co-Signer（自动审批）
- Team ID：<控制台 Settings 里查>

风控我们知悉：MPC Sign 属于盲签，交易内容风控由我们 Co-Signer 回调
和业务系统自行承担。
```

注意：Safeheron 侧改 policy 通常需要团队 admin 按决策模式（M/N）确认，
对接人会走内部流程，让在群里的 admin 配合点确认即可。

### 3.2 Safeheron 侧审核

支持团队会核查 policy 配置是否合理安全后才开通。预期他们会提示"能用托管转账/
Web3 Sign 就别用 MPC Sign"（MPC Sign 是盲签，Safeheron 无法解析内容做风控）——
需说明 Solana 下别无选择，并确认自担风控责任。

### 3.3 端到端开通流程

```text
1. 收紧 co-signer 对 MPC_SIGN 的审批逻辑（§5.2，先于开通完成）
2. 发申请邮件（§3.1）→ 团队 admin 按决策模式回复确认
3. Safeheron 审核通过，policy 生效
4. 用测试小额验证：mpcsign/create(ed25519) → co-signer 回调收到 MPC_SIGN
   类型审批 → 拿 sig → 广播成功、链上可见 memo
5. 打开 feature flag，changeType=4 切新路径；旧托管转账路径保留作回退
```

## 4. 落地方案

拼交易的代码已有现成模板：`backend/src/routes/privy-routes.ts` 的
`handlePrivyTransfer`（~L2130）——ATA 幂等创建 + SPL transfer + Memo 指令（≤566
字节）+ faucet 本地签作 fee payer + Ankr 广播。changeType=4 只需把中间「Privy
sign-only」一步换成 Safeheron MPC Sign：

```text
1. 拼 VersionedTransaction
     - fee payer  = faucet（本地密钥，付 gas + ATA 租金）
     - authority  = LD 金库地址（Safeheron MPC 托管，只作 token authority）
     - 指令：createATA(idempotent) ×2 + splTransfer + memoInstruction
2. message.serialize() → hex（不带 0x）
3. POST /v1/transactions/mpcsign/create
     { signAlg: "ed25519",
       sourceAccountKey: <musd_ld 的 safeheronWalletId>,   ← 与 v3 托管转账同一个 key
       customerRefId: <幂等键，先落 D1>,
       dataList: [{ data: <messageHex>, note: <审计备注> }] }
4. 轮询 /v1/transactions/mpcsign/one（或 webhook MPC_SIGN 事件）
     → COMPLETED/CONFIRMED 时拿 dataList[0].sig（Ed25519 = 64 字节 R+S）
5. 把 sig 填回 transaction.signatures 对应位置 + faucet 本地补签
6. Ankr sendRawTransaction 广播，落库 txHash
```

`sourceAccountKey` 直接用现在 D1 存的 `safeheronWalletId` ——
`backend/src/services/safeheron/transaction.service.ts` 的 v3 create 传
`sourceAccountKey` 用的就是同一个值，无需新增配置。

改造后 `payoutMusdFromPlatform` 从「托管转账」变为「自拼交易 + MPC 托管签名」，
Java 传的 memo 原样上链，与 changeType=3 对齐。

### 4.1 初版代码（2026-07-06，历史）

- `services/safeheron/mpcsign.service.ts` — MPC Sign API 封装
  （create ed25519 / one / 轮询；9001 复用、9028 识别）
- `services/platform-payout.ts` — `payoutMusdWithMemoMpcSign`
  （拼交易 + MPC 签名 + Ankr 广播 + blockhash 过期重签），并接入
  `payoutMusdFromPlatform`：**changeType=4 和 6（返佣/赠金/法币入金/正向调账）共用此入口**，
  三个金库（musd_ld / musd_agent / musd_activity）自动生效
- 开关：`MPC_SIGN_PAYOUT_ENABLED=true`（Worker 环境变量）。
  未开 flag 或 Safeheron 返回 9028（policy 未开通）→ 自动回落托管转账（无 memo），
  发放不中断；**签名请求一旦创建成功则不再回落**（防双发），抛错交上游同 txKey 重试
- 初版幂等依赖 customerRefId + 9001 复用 + 链上签名查重；后续安全加固见下节。
- 已验证：tsc 0 报错；web3.js 层 message hex 往返 / addSignature 部分签名 /
  Ed25519 确定性 / 序列化广播格式 5 项 node 实测通过

### 4.2 API Co-Signer 1/1 迁移（2026-08-24）

Safeheron MPC Sign 审批节点已确认改为 **API Co-Signer 1/1 自动审批**。原先为人工
2/4 引入的“每个 txKey 新建一个 durable nonce 账户”不再适合：每单永久锁定约
0.00145 SOL，历史实现又没有终态关户，最终会持续抽干共享 faucet。

当前实现：

- **新 txKey**：使用普通 recent blockhash，不创建 nonce 账户；
- **历史在途 txKey**：先探测按旧规则确定性派生的 nonce 账户；账户存在则继续生成
  nonceAdvance message，且对 Safeheron 9001 取回的旧 message 按其实际首指令识别，
  不会把仍可落链的旧 nonce 签名误当过期后再签第二笔；
- **业务 intent 先落库**：复用现有 `kv_store`，key 为
  `mpc:payout:intent:{customerRefId}`。每个 customerRefId 的 source、destination、mint、
  微单位金额、精确 message bytes 在调用 `/mpcsign/create` 前原子写入；并发请求统一使用
  首个落库的 canonical message，不新增专用业务表；
- **Co-Signer 精确绑定**：MPC_SIGN 只有在 customerRefId 存在 pending/submitted intent，
  且 message hash、金库、收款人、mint、金额全部一致时才 APPROVE；未知 intent 默认 REJECT；
  intent 默认 24 小时过期（可用 `MPC_PAYOUT_INTENT_MAX_AGE_MS` 收紧）；
- **广播防双发**：发送前通过 D1 短租约串行化。同一签名可安全重投；HTTP 响应丢失时
  保持 broadcasting 并停止换槽，只有“从未广播且 blockhash 已确定失效”才创建 `_rN`；
- **9028 回落闭环**：MPC policy 未覆盖某个平台钱包时，将其 KV intent 标记为
  `cancelled / MPC_POLICY_9028_CUSTODIAL_FALLBACK`，再走 Safeheron 托管路径，不留下假 pending；
- 这次迁移只停止新 nonce 租金继续增长。历史 nonce 账户必须在对应业务和所有签名槽
  完全终态后再分批关户回收，不能在仍有待签/已签交易时直接关闭。

发布顺序：

1. 部署 Worker（所有环境已有 `kv_store`，无需新增 schema）；
2. 用小额 MUSD 发放确认日志为 `messageMode=recent (API Co-Signer 1/1)`；
3. 验证 Co-Signer callback APPROVE、Safeheron COMPLETED、Ankr 广播和 Java 最终回调；
4. 若日志出现 `messageMode=durable legacyNonce=...`，说明该 txKey 属于旧在途单，保持兼容处理。

## 5. 时效与审批安全

### 5.1 Blockhash 时效 vs 自动审批延迟

Solana blockhash 有效期约 60–90 秒，而每笔 MPC Sign 都过 Safeheron 审批流。

- 好消息：API Co-Signer 已在生产运行（2026-07-05 核实）：
  - 部署位置：Java 服务器 `95.40.93.57`，`/home/ubuntu/docker-compose/cosigner/`
  - 容器：`safeheron-api-cosigner`（官方镜像 2.1.3）+ MySQL 8 + AWS KMS，已配对
  - 审批回调指向 Worker 路由 `/webhook/safeheron/cosigner`
    （webhook.handler.ts:352），日志可见 TRANSACTION 类型审批实时走通
    （Initiate Approval Callback → Worker 返回签名 APPROVE → Received the
    approval result，单次 ~0.5s）
  - 即 MPC Sign 的审批基础设施已就绪，开通 policy 时 Approval node 直接指定
    这个 Co-Signer；自动审批下签名一般 10–30 秒返回
- 仍需**过期兜底**：签名返回后先查链上 signature，再用 isBlockhashValid 判断；仅当
  旧签名从未广播且已确定过期，才用新 customerRefId 重建 message；
- 广播请求结果未知时禁止自动重签，否则旧交易晚到会造成双发；
- durable nonce 只保留给迁移前已存在 nonce 账户的历史 txKey，不再为新业务创建。

### 5.2 Co-Signer MPC_SIGN 审批（已加固）

`backend/src/services/safeheron/cosigner.ts` 已改为 fail-closed：反序列化 Solana v0
message，校验允许的 program、金库、MUSD mint、收款地址和金额，并与
`kv_store` 中 customerRefId 对应的精确业务意图绑定；任一项不一致即 REJECT。

- `customerRefId` 必须在 Safeheron create 前落库；
- 金额使用 bigint 微单位比较，不经过浮点；
- 目标必须同时是 intent 指定地址和已登记用户/平台地址；
- 不允许未知 program 或 Approve/SetAuthority/Burn/CloseAccount 等额外 Token 指令；
- 额度闸门与 callback 决定缓存继续生效。
- 注意：MPC Sign 在 Safeheron 后台只是「签名记录」不是交易记录，**绕过其
  AML/额度策略/余额展示**——这些风控要自己在回调里补

## 6. 其他注意事项

- **幂等**：`customerRefId` 先落 D1 再调 API；超时用同 refId 重试；error 9001 =
  已存在，查单而非重建（与现有 `createTransaction` 占位行模式一致）
- **轮询终态**：FAILED / REJECTED / CANCELLED 都要 abort 并告警
- **金额**：全链路 string / bigint，禁止 float
- **Webhook**：可订阅 MPC_SIGN 状态事件替代轮询（webhook.handler.ts 已有事件分发
  框架），轮询作兜底

## 参考

- [Safeheron API Documents](https://docs.safeheron.com/api/en.html)（MPC Sign 章节）
- [Create an MPC Sign — Safeheron Developer Documentation](https://developer.safeheron.com/quickstart_tutorials/create-a-mpcsign)
- 本仓库 skill：`.claude/skills/safeheron-api/references/js/MPC_SIGN_API.md`
