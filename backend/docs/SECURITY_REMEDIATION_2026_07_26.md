# 安全整改上线清单（2026-07-26）

本次整改把「鉴权靠自觉」改成「默认拒绝」，并修掉了若干会导致资金错位或被盗的缺陷。
**改动全部留在工作区，未 commit / 未 push。**

⚠️ 有 3 个配置项不设就会**直接打挂出金**（见下方「部署前必做」）。请务必先在 test 环境跑通。

范围：仅 `backend/`（Cloudflare Worker）。

---

## 一、部署前必做（不做就会出故障，按顺序）

### 1. `HIGH_RISK_ADDRESSES` —— 不设会拒绝所有带目的地址的出金

制裁/高风险地址筛查此前是一个**永远为空的 `Set`**（`riskControl.ts` 里注释写着「示例：从合规数据库加载」），
即 `checkHighRiskAddress` 在所有调用点都是空转。现在改成 fail-closed：名单未配置 = 拒绝。

> ✅ **已于 2026-07-26 执行**：production / test / development 三个环境均设为
> `HIGH_RISK_ADDRESSES=none`。**这不是"配好了"，只是解除了 fail-closed 阻塞。**
> 合规侧仍需提供真实名单，见下方 (a)。

三种合法配置：

```bash
# (a) 真实名单（合规侧应尽快改到这里）
npx wrangler secret put HIGH_RISK_ADDRESSES        # 逗号分隔地址
#     或往 D1 表灌数据，无需改代码也无需重新部署：
#     CREATE TABLE high_risk_addresses (address TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 1);
#     env 的 none 与 D1 名单是**并集**，灌了数据就自动生效（5 分钟缓存）
# (b) 明确声明"就是不需要筛查" —— 当前采用
npx wrangler secret put HIGH_RISK_ADDRESSES        # 值填字面量 none
# (c) 放行但每次告警（不推荐，见下）
npx wrangler secret put RISK_SCREENING_MODE        # 值填 warn
```

**为什么选 (b) 而不是 (c)**：`warn` 模式在名单未配置时**每次调用都 `console.error`**，
而 `console.error` 接了全局 Lark 告警 hook —— 等于每笔出金往运维群刷一条，
正好会淹没真实告警（这本身就是审计列出的风险之一）。
`none` 则把 `configured` 置为 true、静默放行，行为与整改前的空名单**完全一致**，
但值本身（字面量 `none`）留下了"这是一个明确决定"的痕迹，而不是像以前那样
看着有筛查、实际是个永远为空的 Set。

也支持 D1 表 `high_risk_addresses(address, active)`（表不存在会被容忍，5 分钟缓存），
方便合规后续自己维护、无需改代码。

### 2. `ADMIN_OPERATOR_KEYS` —— 不设会让审批接口 503

大额出金审批此前有两个问题：注释写「需两人同意」但实现是**第一个人 approve 即执行**；
`approver` 只是 body 里的字符串（默认值 `'admin'`），谁都能自填。

现在是真正的 2-of-2，且审批人身份必须来自按人分发的凭证：

> ⏳ **未配置**（三个环境都没有）。我没有代设 —— 需要先确定**谁是审批人**，
> 而且生成的 key 必须安全地交到本人手上，不能经由对话记录。

```bash
# 1) 生成（把 alice/bob 换成真实审批人标识，至少两个不同的人）
python3 - <<'EOF'
import secrets
ops = ["alice", "bob"]          # ← 改成真实审批人
print(",".join(f"{o}:{secrets.token_urlsafe(32)}" for o in ops))
EOF

# 2) 写入（三个环境各自执行；生产与 test 建议用不同的 key）
npx wrangler secret put ADMIN_OPERATOR_KEYS            # production
npx wrangler secret put ADMIN_OPERATOR_KEYS --env=test
```

未配置时 `POST /withdrawl/approval` 返回 503 —— 影响面仅限**大额出金的人工审批**这一个接口，
不影响低于阈值的正常出金。

调用方改为带 `X-Operator-Id` + `X-Operator-Key`（body 里的 `approver` 会被忽略）。
**刻意不复用 `ADMIN_API_KEY`**：同一把 key 既发起又审批的话，"双人审批"只是账面上的两栏。

### 3. `LIFI_API_KEYS` —— 不设会让 LiFi 跨链不可用

10 把 LI.FI integrator key 此前**硬编码在源码里**（后端 3 个文件各一份，前端还有一份会打进
浏览器包）。`Env` 里早就写了「Set via: wrangler secret put LIFI_API_KEYS」，但代码从没真正只依赖它。
现在 env 是唯一来源，**故意不留硬编码回退** —— 回退的存在会让「换成 secret」失去意义。

> ✅ **production 已有该 secret**（整改前就配过），所以生产不受影响。
> ⚠️ **test / development 未配** → 这两个环境的 LiFi 跨链不可用。
> 我没有代设：现有那 10 把 key 已随源码入库泄露，应先在 LI.FI 后台轮换，
> 不要把泄露的 key 再灌一遍。

```bash
npx wrangler secret put LIFI_API_KEYS --env=test
# 值为 JSON 数组字符串：[{"name":"m1","apiKey":"..."},{"name":"m2","apiKey":"..."}]
```

### 4. 应用 D1 迁移（两张新表）

> ✅ **已于 2026-07-26 执行完毕**（production 与 test 均验证 2 表 + 2 索引到位）。
> 下面命令保留供 dev 或重建环境时使用。

⚠️ 注意各环境的 D1 **库名不同**，不能靠 `--env` 解析（初版文档这里写错了）：

| env | database_name | database_id |
|---|---|---|
| production | `d1-safeheron-database` | `94e21e41-8b30-486c-9ea4-075b9e60fc5d` |
| test | `d1-safeheron-database-test` | `b15f3bc1-943f-4b7d-adc4-a39fdcc04b83` |
| development | `d1-safeheron-database-dev` | `4ca9c089-a47b-4a6a-8d74-d0ac847f7c67` |

```bash
cd backend
npx wrangler d1 execute d1-safeheron-database      --remote --file=./drizzle/safeheron/0001_cosigner_security_guards.sql
npx wrangler d1 execute d1-safeheron-database-test --remote --file=./drizzle/safeheron/0001_cosigner_security_guards.sql
npx wrangler d1 execute d1-safeheron-database-dev  --remote --file=./drizzle/safeheron/0001_cosigner_security_guards.sql

# 验证（应返回 2 表 + 2 索引）
npx wrangler d1 execute d1-safeheron-database --remote \
  --command "SELECT type,name FROM sqlite_master WHERE name IN ('cosigner_spend_ledger','safeheron_callback_seen','idx_cosigner_spend_bucket','idx_sf_callback_seen_at')"
```

- `cosigner_spend_ledger` —— Co-Signer 每小时累计支出明细账
- `safeheron_callback_seen` —— 回调重放拦截 + Co-Signer 决定缓存

全部 `IF NOT EXISTS`，可重复执行。代码侧另有 "no such table" 就地补建兜底，忘跑不会导致
回调全量拒绝，但仍应正式执行一次。两张表已加进 `src/database/safeheron-schema.ts`，
否则将来 `drizzle-kit push` 可能提议把它们删掉。

### 5. 补 Lark 告警 webhook secret（否则告警静默消失）

8 个 Lark webhook URL 原本以 `[vars]` 形式写在 `wrangler.toml` 里（入库），
且源码里还有一份硬编码 fallback —— fallback 的存在让"改成 secret"形同虚设。
现在两处都清了，未配置时**跳过发送并打一条 warning，绝不回退**。

```bash
for k in LARK_ERROR_WEBHOOK_URL LARK_WEBHOOK_URL BILLING_LARK_WEBHOOK_URL \
         TASK_ALERT_WEBHOOK_URL WITHDRAW_HOT_LARK_WEBHOOK_URL LBLD_LARK_WEBHOOK_URL \
         MUSD_WALLET_LARK_WEBHOOK_URL LARK_POLICY_AUDIT_WEBHOOK_URL; do
  echo "== $k"; npx wrangler secret put "$k"
done
```

**这 8 个 hook 已泄露（入库），应先在 Lark 后台重新生成再填。** 持有 URL 即可向运维群发帖：
可刷屏淹没真实告警，也可伪造运维指令做社工。

---

## 二、需要轮换的凭证（我改不了，只能你在各家控制台做）

| 凭证 | 泄露位置 | 备注 |
|---|---|---|
| `PRIVY_APP_SECRET` + `SESSION_SIGNER_PRIVATE_KEY` | `backend/.secrets.json`（曾在 git HEAD） | **最高优先** —— 本地文件与 HEAD 版本逐字节相同，泄露的就是在用的。等于 Privy 全量用户钱包的签名权 |
| `ADMIN_API_KEY`（= `TRADE_SERVICE_API_KEY`） | 2 个 nginx 配置 + 3 份 backend 文档（含可直接跑的 curl） | 解锁 208 个端点，含 `/api/musd/manual-credit`（给任意账户上真账）。文档注明它来自 Java 的 `application-dev.yml` —— dev/prod 共用一把，轮换时按环境分开 |
| Cobo API key + secret | `docs/COBO_INTEGRATION_DESIGN.md` 9 处 | Cobo 代码仍在运行 |
| Ankr key ×3 | `docs/REQUIRED_PRIVATE_KEYS.md`、前端 env-conf | 计费型；prod 那把还会打进浏览器包 |
| LI.FI key ×10 | 源码硬编码（后端 3 文件 + 前端 1 文件） | 前端那份曾随 bundle 公开发布 |
| Neon Postgres 超级用户口令 | `container_src/.env.substreams.example`（`.example` 没被 gitignore） | Neon 端点默认对公网开放 |
| 8 个 Lark bot webhook | `wrangler.toml` + 源码 fallback | 见上 |
| 3 把 faucet 私钥（TRON/SOL/ETH） | 历史提交 `d67bc886:backend/.env.example` | HEAD 已无，一条 `git show` 可取回；faucet 由 cron 自动补水 → 抽干即回填，可循环 |
| 旧 `PRIVY_APP_SECRET`（`4VfRur…`） | 同上历史提交 | 与现用那把不同，需确认已作废而非仅被"轮换过去" |

**顺序必须是：先在控制台吊销/轮换 → 再 `git rm --cached` → 最后 `git filter-repo` 重写历史。**
顺序反了等于给攻击者留窗口。历史重写不能替代轮换（有 Gitee 镜像，任何已存在的 clone/fork/CI 缓存都取不回）。

轮换后建议查：Privy 签名日志（2026-01-09 起，找非 Cloudflare 出口 IP 的签名）、Cobo 审计日志、
Neon 连接日志、Worker 访问日志里非 nginx 源 IP 的 `X-API-Key` 使用。

---

## 三、新增 env 变量全表

**必须显式配置**（见第一节）：`HIGH_RISK_ADDRESSES`（或 `RISK_SCREENING_MODE=warn`）、
`ADMIN_OPERATOR_KEYS`、`LIFI_API_KEYS`、8 个 Lark webhook。

**有安全默认值，一般不用动**：

| 变量 | 默认 | 作用 |
|---|---|---|
| `WORKER_DEFAULT_DENY` | `enforce` | 挂载层默认拒绝。`monitor` = 只告警不拦（灰度观察真实公开路径集合用，漏洞期间敞开，须限时） |
| `WALLET_OWNERSHIP_ENFORCE` | `enforce` | 钱包归属校验逃生阀。`monitor` **只**放宽「查不到归属映射」（数据缺口）；「该 DID 明确绑着另一个账户」（真攻击）和 KV 不可用永远拦死 |
| `KMS_RAW_SIGN_ENABLED` | 关 | `/api/kms/sign`、`/raw-sign`、`/multi-sign` —— 对任意 32 字节摘要出签，等于签名机。只在 `docs/PRIVATE_KEY_SECURITY.md` 的人工流程需要时临时开 |
| `VAULT_MLP_ENABLED` | 关 | MXLP 金库写操作。**保持关闭** —— 见第五节 |
| `WITHDRAW_REQUIRE_WHITELIST` | `true` | 目的地址不在 Safeheron 白名单时走双人审批，而不是静默用 `ONE_TIME_ADDRESS` 打出去 |
| `RISK_SCREENING_MODE` | `enforce` | 见第一节 |
| `SAFEHERON_CALLBACK_MAX_SKEW_MS` | `300000` | 回调时间窗。注意 Safeheron 重试阶梯是 30s→1m→5m→1h→12h→24h，**若其重试复用原始 timestamp/sig，1h 之后的重试会被判为过期丢弃**（漏单）。这类丢弃走 error 级日志，会进 Lark，看到就调大 |
| `SAFEHERON_SKIP_RESPONSE_SIG_VERIFY` | 关 | 应急阀，每次使用都告警。见第四节风险 4 |
| `COSIGNER_MPCSIGN_ALLOWED_MINTS` | MUSD | 形如 `mint:decimals:symbol,…` |
| `COSIGNER_MPCSIGN_DEST_ALLOWLIST` | 空 | 空时回落到 `platform_wallets` / `kv_store` / `musd_deposit` 查目的地 |
| `COSIGNER_HOURLY_LIMIT_USD_{L1,L2,HOT,WARM,GAS_STATION}` | 见 POLICY | 现在**真的会生效**，见第四节风险 1 |
| `COSIGNER_LARGE_AMOUNT_DELAY_CAP_MS` | `2000` | 见第四节风险 6 |

---

## 四、部署后要盯的风险（可能拒掉正常流量）

按可能性从高到低：

1. **Co-Signer 小时累计上限第一次真正生效。** 此前累计放在模块级 `Map`（内存），
   Cloudflare 每个 isolate 各自一份且不断回收，`getHourlyTotal` 几乎总返回 0 ——
   文档写的上限从未生效。现在改成 D1 明细账 + 先占额度再放行。
   `l1` 只有 **$10,000/小时**（全部 L1 出金共享），真实业务量下可能撞到，撞到就是 REJECT（终态）。
   `COSIGNER_HOURLY_LIMIT_USD_L1` 可以不改代码调高。盯 `hourly total $… > limit` 告警。

2. **非稳定币单笔限额开始咬人。** `txAmount` 是**币量**却被当美元跟限额比，
   所以 90 ETH 以前算作 "$90" 自动放行。现在按 `coinKey` 换算真实美元（90 ETH → $168,791 → 拒）。
   Gas 钱包补水约 $2–6，仍在 `hot` 的 $5,000 内。
   注意：**刻意没把 `SAFEHERON_GAS_ACCOUNT_KEY` 映射到 `gas_station` 标签** ——
   那档 $5 的单笔上限会拒掉正常的 10–20 TRX 补水。

3. **MPC_SIGN 结算超过 $5,000 现在会被拒**（`hot` 档）。此前无上限。确认真实结算金额分布。

4. **Safeheron API 响应验签是爆炸半径最大的一处改动。** 此前只解密不验签，
   而响应的 AES key 是用**我方**公钥加密的 —— 真实性完全依赖 TLS，任何能应答该 HTTPS 请求的人
   （`SAFEHERON_API_BASE_URL` 是自有代理域名，正是这个位置）都能伪造一条格式完整的加密响应，
   而伪造的 `mpcsign/one` 结果会被副署并广播。
   现在验签在解密之前。若 Safeheron 实际响应字段集与两种候选都不符，**每一次托管 API 调用都会抛错**。
   务必先在 test 环境验证；`SAFEHERON_SKIP_RESPONSE_SIG_VERIFY=true` 是有告警的应急阀。

5. **Webhook ±5 分钟时间窗** —— 见上表 `SAFEHERON_CALLBACK_MAX_SKEW_MS`。
   `resendWebhook` / `resendFailed` 是服务端重新生成回调，不受影响。

6. **大额延迟在 V3 里本质上做不到。** 响应必须在 Co-Signer 时间 5s 内送达，
   旧代码却 sleep 最多 25s —— 任何超过 $2,000 的热钱包交易都必然超时。
   现在把 sleep 上限压到 2s 并改为发大额告警。文档要求的 5/10 分钟持有需要产品决策
   （例如大额直接走 Safeheron 人工审批而不是 Co-Signer）。

---

## 五、MXLP 金库：保持 `VAULT_MLP_ENABLED` 关闭

链上程序改了账户布局与指令签名（`purchase_mxlp`/`redeem_mxlp` 各多一个 `min_out` 参数，
`MxlpManage` 多一个 `total_assets` 字段），`vault-mlp.ts` 已对齐。但有**三处漂移不是本次改出来的、
需要你决定**，对齐并重新部署前这条链路跑不通：

1. **program id 不一致**：后端指向 `8KYGPUeMKA8…`，合约 `declare_id!` 是 `3K1FyDbY…`
   （前者是合约里被注释掉的旧地址）。而 `8KYG…` 上部署的**不是**这份源码（账户布局是旧的）。
   切换 program id 会改变所有 PDA，属于金库迁移而不是改一行常量。
2. **admin 签名者不一致**：合约 `OWNER` 是 `36LtzERPXcPR…`，后端签名用的 `LB_LD_SOL_ADDRESS`
   是 `FtH8Zw5Jzpg9…`（prod/test）/ `2hUzuY8T1hqF…`（dev），都不匹配 → `redeem_audit` 会 `NotOwner`。
3. **没有任何指令给 `usdc-pool` PDA 打钱**：申购把 USDC 打进外部 `lp_vault`，赎回却从 `usdc-pool`
   PDA 出款，程序里没有搬运指令 → 赎回不可能有钱付。

顺带修掉一个存量 bug：`ASSOC_TOKEN_PROG_ADDR` 常量不是合法 base58，
`new PublicKey()` 会抛 —— 意味着 `vault-mlp.ts` 的**每个端点此前都在 500**。

---

## 六、从「公开」变成「需鉴权」的端点（回归测试清单）

以下端点此前匿名可访问，现在需要凭证。前端/Java/管理后台要按此核对。

| 端点 | 现在要求 |
|---|---|
| `GET /api/fund-flow/history` | Privy Bearer 或 服务密钥；`accountId` 校验归属 |
| `GET /api/fund-flow/summary` | 同上；`userId` **和** `tradeAccountId` 都校验 |
| `GET /api/fund-flow/deposit/:depositId` | 同上 + 按单归属（不匹配返回 404，避免当存在性探测器） |
| `GET /api/fund-flow/withdrawal/:withdrawId` | 同上 |
| `GET /api/fund-flow/{withdraw,deposit}-estimate` | **仍然公开**（纯计算，不读用户数据） |
| `GET|POST /api/auto-bridge/*` | 服务/管理密钥 |
| `POST /api/debridge-bridge/consolidate` | **仅**服务密钥（内部入金管道） |
| `POST /api/debridge-bridge/withdraw` | Privy Bearer + userId 归属 + sourceAddress 归属（+ 原有 verifyCode） |
| `GET /api/debridge-bridge/{chains,status/:id,orders}` | 已认证（status/orders 另加按单归属） |
| `GET /api/debridge-monitor/status/:orderId` | 服务/管理密钥（此前 DeBridge 订单号全局可枚举 → 泄露他人 toAddress/金额/userId） |
| `POST /api/deposit-monitor/scan` | **仅**服务/管理密钥（计费型 Ankr 扫描的杠杆） |
| `GET /api/deposit-monitor/{check/:chain/:address,history/:address}` | Privy Bearer + 地址归属 |
| `GET /api/deposit-monitor/pending-bridges` | 仅服务/管理密钥 |
| `POST /api/solana-wallet/memo` | 此前**完全无鉴权**且用平台密钥代任意钱包签名、平台掏 gas。现在需 Privy Bearer + 归属，或服务密钥 |
| `POST /api/verify/{send-otp,confirm-otp,wallet-sign}` | Privy Bearer，`userId` 从 token 推导（body 里的会被交叉校验，不一致 403）；收件邮箱改为服务端查 |
| `GET /api/tron-wallet/by-wallet-id/:walletId` | Privy Bearer + 归属，或 `ADMIN_API_KEY` |

**已删除的 2 个端点**：`GET /api/auto-bridge/debug-kv`（匿名 dump 全部钱包映射）、
`DELETE /api/deposit-monitor/reset/:chain/:address`（测试用；确认过它**不是**双充原语 ——
检测靠 `deposit:sigcursor:*`，发币有 `musd:mint:dedup:{txHash}` + `musd_deposits.depositTxHash`
唯一约束兜底，所以删掉是清理攻击面而非改动上账逻辑）。

**请求契约变更**（不改调用方会断）：

- `POST /api/tron-transaction/sign`：旧 `{walletId, transactionHash, publicKey}` →
  新 `{walletId, transaction, transactionHash?, publicKey?}`，`transaction` 是完整未签名交易
  （含 `txID` + `raw_data`）。**裸哈希无法做安全** —— 没有任何东西可以用来校验它。
  服务端会用 `raw_data` 重算 sha256 并只签重算结果。前端两处调用点已改
  （`debridgeService.ts` 的 approve 与下单）。
  顺带修出一个存量 bug：旧代码在客户端算完 `txID` 后又往 `raw_data` 注入 `fee_limit`，
  导致签的哈希与广播的交易不一致。
- `POST /withdrawl/approval`：body 的 `approver` 被忽略，改用 `X-Operator-Id` + `X-Operator-Key`；
  一次 approve 不再返回 `canExecute: true`。
- `POST /api/settlement/payout`：`settlementId` 变为**必填**（缺则 400）；重复请求返回
  `duplicate: true`（200 + 原 txHash，或在途时 409）。
- `POST /api/v1/withdraw`：新增可能的返回 **202**（审批中）/ **403**（筛查拒绝）/ **409**（付款在途）/
  **429**（日限额）。**Java 侧不要把 202 当失败，也绝不要在 409 时重播。**
- `POST /api/v1/admin/sweep-{wallet,musd}-by-id`：body 里传 `authPrivateKey` 现在直接 400
  （签名私钥不该走 HTTP body —— 会进 shell 历史、CI 日志、代理日志）；
  `sweep-musd-by-id` 的鉴权从 `ADMIN_API_KEY` 提升到 `VAULT_ADMIN_KEY`（该文件自己的 FIXME 早就写了）。

---

## 七、API key 表需要处理

`hashApiKey` 此前返回 `` `sha256-${key}-hash` `` —— 根本不是哈希，明文 key 原样嵌在里面并
写进 `api_keys.key_hash`；生成用的是 `Math.random()`（V8 xorshift128+，可从少量输出反推）。
现在是真 SHA-256（与 `middleware/auth.ts` 逐字节一致）+ `crypto.getRandomValues` 拒绝采样。

**存量行无法迁移，也不该迁移**：`scripts/init-db.sql` 种的是
`key_hash = 'sha256-admin-demo-key-hash'` 这种格式，不是任何已知明文的哈希；
而 `validateApiKey` 一直是按 64 位 SHA-256 hex 比对 —— 所以**这些行本来就认证不了**。

```sql
UPDATE api_keys SET status='revoked' WHERE key_hash LIKE 'sha256-%-hash';
```

⚠️ 鸡生蛋问题：`createDBRoutes()` 自己被 `createAuthMiddleware()` 把守，
表里没有有效 key 时没人能签发第一把。需要手工种一行真 SHA-256，或另开一条 admin-key 通道。

---

---

## 九、金额解析统一（⚠️ 含两个接口的含义变更，需运维确认）

同一个 `amount` 字段此前常被两套代码用两种方式读：**校验闸门**用 `parseFloat` / `parseInt`，
**实付路径**用 `BigInt` 或原始字符串。两者对同一输入给出不同结果：

| 输入 | `parseFloat` | `BigInt` |
|---|---|---|
| `"0x2540BE400"` | `0` | `10000000000` |
| `"20000000abc"` | `20000000` | 抛异常 |
| `"1e6"` | `1000000` | 抛异常 |
| `"NaN"` / `""` | `NaN` | 抛异常 |

只要闸门和实付看的不是同一个值，闸门就可以被绕过。新增 `src/utils/amount.ts` 作为唯一解析入口
（`parseMicroAmount` / `parseDecimalAmount` / `parseSignedDecimalAmount` / `formatBaseUnits`），
模块内没有任何 `parseFloat` / `parseInt` / `Number()`，非法输入抛带字段名的 `AmountError`（映射 400）。
**12 个文件已全部接入。**

### 🔴 含义变更：只有 `/admin/musd/warm-transfer`

⚠️ **本文初版这张表是错的**，把 `/api/musd/burn` 也列成了「人类单位 → 微单位」。
复核时对比 `main` 的实际代码后确认：`burn` 走的是 `burnMusdDirect` 里的 `BigInt(amount)`，
从来就是微单位。**只有 `/warm-transfer` 一个端点真的变了。**

| 端点 | 改动前 | 改动后 | 变了吗 |
|---|---|---|---|
| `/api/musd/mint`、`/mint-by-address` | 微单位（裸 `BigInt`） | 微单位 | 否，仅校验变严 |
| `/api/musd/burn` | 微单位（`burnMusdDirect` 内 `BigInt`） | 微单位 | **否** |
| `/admin/musd/warm-mint`、`/warm-burn` | 微单位（裸 `BigInt`） | 微单位 | 否，仅校验变严 |
| `/admin/musd/warm-transfer` | **人类单位**（`parseAmountToBigInt`，整数 ×1e6） | **微单位** | **是，1e6** |

`{"amount":"10"}` 在 `/warm-transfer` 上：以前 = 10 MUSD，现在 = 10 微单位 = 0.00001 MUSD。
偏差方向保守（旧调用方会少动 1e6 倍，不会多动），但仍需改。
全仓库扫过：**没有任何代码调用它**，要改的只有文档与人工操作手册 ——
`docs/design/MUSD四钱包-资金流与对接.md:112,116,128`、
`docs/design/交易所钱包系统升级需求文档.md:151`。


### 顺手修掉的真实缺陷

- **`settlement.ts` 的 1,000,000 倍单位错位**：`/charge` 与 `/payout` 把原始 `amount`
  发上链，账本却用 `micro` —— `amount: "12"` 链上只动 **0.000012 MUSD**、账上却记 **12 MUSD**。
- **`serviceFee` 的 `NaN`**：`parseFloat` 后无 NaN 检查，`netWithdrawAmount` 会变成字符串 `"NaN"`。
- **`musd-min-gate.ts` 的静默 fail-open**：三处 `BigInt(Math.round(parseFloat(x) * 1e6))`
  在脏数据上抛异常，而外层 `catch` 是**刻意 fail-open** 的（注释写「绝不因闸门故障卡死正常发币」）
  → **一条脏配置或一行脏 DB 数据就能静默关掉所有入金的最低额闸门**。
  fail-open 是业务取舍，我没改它；改的是「静默」：解析失败不再抛，而是打 `console.error`
  （进 Lark 告警）并取保守值。另外把「先认领再解析」改成「先解析再认领」——
  否则解析失败的行会停在 `musd_issued=1` 且带有效 txKey，却永远不会被发放，资金卡死。
- **`withdrawal-router.ts` 注释与代码矛盾**：注释写 `amount` 是 microunits，代码却 `×1e6`
  按人类单位处理。是注释错、代码对，已修注释。原来 `"0x10"` 会回收 0 MUSD，
  而链上出金腿用的是原始字符串（把 `"0x10"` 原样发给通道）—— 两条腿解释不一致。
- **`platform-wallet-admin.ts` 冷转热**：闸门 `parseFloat("1e6")=1000000` 判通过，
  却把 `"1e6"` 原样发给 Safeheron。现在闸门与实付看同一个值（传归一化后的十进制串）。
- **`solana-wallet-bridge.ts` 桥接最低额**：`parseInt("20000000abc")` 能过闸门，
  未净化原串继续下传给 deBridge。
- **`deposit-router.ts`**：`musdToIssue` 可能是字符串 `"NaN"`；
  `parseInt(outputAmount)/1e6` 在超过 2^53 微单位时丢精度。
- **`jupiterSwapService.ts`**：`BigInt(Math.round(parseFloat(x) * 10**decimals))`
  在大额时先经 float 已丢精度；`priceImpactPct` 可让展示值变 `"NaN"`。

### 推荐今后统一遵守的写法

`src/routes/privy-webhooks.ts:742` 是仓库里原本就写对的样板：
先正则、再 `BigInt`、fail-closed。

```ts
if (!/^\d{1,30}$/.test(raw)) return 400;   // 先校验格式
const micro = BigInt(raw);                  // 再用同一个解析器
```

## 八、验证状态

- `npx tsc --noEmit` → **0 错误**
- `npx vitest run`（排除需要网络的 integration/performance）→ **122 passed / 1 skipped**，14 个测试文件
- `test/security.spec.ts` → 18/18
- 高置信凭证扫描 → 仅剩公开地址、测试夹具、第三方压缩 bundle 变量（无真实凭证）
- 新增 `.gitleaks.toml`（含 Solana 裸私钥数组、base58 私钥、PKCS#8、Ankr/Helius URL key、
  Lark hook、带口令 DSN 等项目特有规则）。建议接进 CI 与 pre-commit：
  `brew install gitleaks && gitleaks git --pre-commit --staged --redact`

**改动全部留在工作区（已 staged），未 commit、未 push。** 当前分支是 `main`，
而 CI 在 push 到 main 时直接部署生产 —— 请确认 test 环境验证通过后再合。

---

## 十、上线前复核发现（2026-07-26 第二轮，已修）

对全部改动做了一轮以「会不会打坏正常功能」为唯一问题的复核（4 个方向并行 + 真实请求验证）。
抓到 6 个真实回归，均已修复；另有若干需要运维决策的项列在下面。

### 已修：会打坏正常功能的

1. **挂载层默认拒绝此前是空操作。** `PUBLIC_PATHS` 里有根路径 `'/'`，而白名单判定用
   「以 `/` 结尾就按前缀匹配」来推断 —— `'/'.endsWith('/')` 为真 ⇒ `startsWith('/')`
   对任何路径都成立 ⇒ 整层门禁失效。类型检查和静态审查都看不出来，是**用真实请求打出来的**。
   现已拆成 `PUBLIC_EXACT` / `PUBLIC_PREFIX` 两个数组并加启动断言（前缀表里出现 `'/'` 直接启动失败）。
   回归测试见 `test/workers/default-deny.spec.ts`（41 例），**别删**。

2. **每一笔 `changeType=4/6` 出款都会 500。** Java 的 `trade_solana_sync.amount` 是
   `decimal(24,8)`，`PrivyTransferRequest` 用 `toPlainString()`（没有 `stripTrailingZeros`），
   所以线上永远收到 8 位小数 `{"amount":"10.00000000"}`；而新解析器小数位超过币种精度时
   刻意抛 `TOO_MANY_DECIMALS` ⇒ 100% 出款 500 后 Java 无限重试。
   `parseMusdPayoutAmount` 已改为超精度按第 7 位四舍五入（与同分支 `/withdraw` 的
   `decimalToMicro` 语义一致），并在真会丢精度时打 warn。已用真实报文实测。

3. **`WITHDRAW_REQUIRE_WHITELIST` 默认值改回 `false`。** 默认 `true` 会把目的地址不在
   Safeheron 白名单的出金全部转去 2-of-2 审批 —— 而用户提现目标就是自己的外部地址、
   几乎从不在白名单里，等于**所有**出金进队列；而队列当前排不掉（`ADMIN_OPERATOR_KEYS`
   三个环境未配 + 管理后台没有发 `X-Operator-*` 的 UI）。等凭证与 UI 就绪后再显式打开。

4. **Co-Signer 的 `type` 现在同时接受带/不带 `_APPROVAL` 后缀。** 厂商文档自相矛盾：
   类型表写 `TRANSACTION`，可执行示例报文与判定代码写 `TRANSACTION_APPROVAL`。
   而整改前的代码是 `if (type !== 'TRANSACTION') return APPROVE` —— 若线上真值带后缀，
   **旧代码是在无条件批准一切**，所以「线上一直好着」不能证明这个字符串是对的。
   猜错的代价是所有托管出金与平台发放被拒（REJECT 在 Safeheron 侧是终态），
   而兜底的代价为零。**真值确认后可以收紧。**

5. **`detail.hashs` 不再无条件拒绝。** 厂商 payload 表里 `hashs` 与 `dataList` 是并列字段
   且没说互斥；若线上两者共存，原判定会拒掉每一笔 MPC_SIGN。改为**仅在 `dataList` 缺失时**
   因裸哈希拒绝 —— 安全性质不变（仍然拒绝无法还原语义的签名）。

6. **瞬时故障产生的 REJECT 不再被缓存。** Co-Signer 的决定会落库防重放，而 REJECT 是终态：
   一次 D1 抖动或取价失败产生的 REJECT 被缓存 48h 后，接下来上万次重试全部复用它，
   修好根因也救不回来（且没有清除该行的管理接口）。现在 `CosignerDecisionResult.transient`
   区分「策略判定」与「内部故障」，后者不落库并返回 503 让对方重试。

7. **回调时间窗默认 5min → 25h。** Safeheron 重试阶梯是 30s→1m→5m→1h→12h→24h，
   文档没说重试是否换新 timestamp；若沿用原报文，5 分钟窗口会丢掉 1h 之后的 4 次重试 ——
   那是漏账。防重放已由 `safeheron_callback_seen` 的 sig 去重表承担，放宽窗口几乎不损失安全性。

8. **补 3 条本该公开的路径**：`/api/solana-wallet/balance`（handler 自己标注「公开链上数据，
   无需认证」，前端 Swap 弹窗匿名调用）、`/api/verify/withdraw-message`、`/api/verify/check-token`。

9. **清掉一个字面 NUL 字节**（`withdrawalApproval.ts:145`）。它让 `git diff` 把整个文件显示成
   `Bin` —— 一个安全关键文件在 PR 里**看不到任何 diff**；也让 `grep`/`rg` 把该文件判为二进制
   并静默跳过，任何基于 grep 的审计（「还有没有 parseFloat」「谁调用了 X」）会永久漏掉它。

### 仍需你决策 / 运维处理的

- **`/api/solana-wallet/transfer` 与 `/api/swap/withdraw` 目前无法使用。** `verifyCode` 变成
  强制（`walletSignature` 不再算第二因子，因为它验的是攻击者自选的目的地址、证明不了任何事），
  但**前端没有任何 OTP 流程** —— 全仓库搜不到 `/api/verify` 的调用。
  注意这在 `main` 上已经是坏的（旧代码要求二者之一，而前端两个都不传），不是本次引入；
  但本次移除了那条不安全的旁路，所以必须真的把 OTP 流程做出来。
- **管理后台审批 UI 要发 `X-Operator-Id` / `X-Operator-Key`**，nginx 只注入 `X-API-Key`
  并且会清掉 `Authorization`。在此之前审批接口 401/503。
- **Java 侧要处理 `/api/v1/withdraw` 新增的 202（审批中）与 409（付款在途）**。
  当前实现把 2xx 一律当成功，会把 202 读成「出金成功但 txHash 为空」；409 绝不能重播。
- **Co-Signer 的 `hot` 档限额第一次真正生效**：单笔 $5,000 / 每小时 $100,000。
  MPC_SIGN 此前是无条件放行，所以结算/返佣/活动发放从来没有上限。
  上线前请查一下真实分布：`SELECT MAX(amount), COUNT(*) FROM musd_transactions WHERE ...`
  按小时分组。若 p99 接近 $5,000，用 `COSIGNER_HOURLY_LIMIT_USD_HOT` 调高，或给
  MUSD 发放单独分档（现在它们落在默认的 `hot`）。
- **`settlement.ts` 的 1e6 修复有一个链上后果**：旧代码上链金额少了 1e6 倍，所以 MUSD_LD 金库
  与用户 MUSD 链上余额可能并不足以支撑现在（正确的）转账额。这些路径首次真实运行时
  预计会遇到余额不足，需要先对账补仓。
- **`/etc/nginx/secrets/mullet-admin-key.conf` 必须在新容器启动前就在宿主机上建好**，
  否则 nginx 拒绝启动、整个管理后台不可用（不只是 Worker 代理那一段）。
- **Cobo 回调（`/api/v1/webhooks/cobo`）实际上从 2026-03-26 起就一直是 401**：
  `/api/v1/*` 的 `ADMIN_API_KEY` 网关早于本次改动，而 Cobo 用 `BIZ-API-*` 头签名。
  这与本文第二节「Cobo 代码仍在运行」的说法不一致，需要确认 Cobo 通道是否还在用。
