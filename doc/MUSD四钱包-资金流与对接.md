# MUSD 四大平台钱包 —— 职能、签名权责与资金流

> 适用范围：Mullet 双托管支付 V2.0。MUSD 为平台稳定币（SPL Token，mint `MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd`，6 位精度）。
> 本文给出四个 MUSD 平台钱包的职能、签名红线、各业务资金流向，以及与其它金库地址的区分。

---

## 一、四大 MUSD 平台钱包

存于 `platform_wallets`（D1），`coin_key = SOL_MUSD`。当前四个均配同一地址、未配独立 Safeheron 托管（`safeheron_wallet_id = NULL`），统一回落「温钱包」直签。

| 钱包 | type | 职能 | 当前地址 | Safeheron 托管 |
|------|------|------|---------|---------------|
| **MUSD 管理钱包** | `musd_manager` | 入金 1:1 发放 MUSD、出金回收 MUSD | `9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y` | 未配（回落温钱包）|
| **LD 交易结算钱包** | `musd_ld` | 成交盈亏 / 手续费 / 库存费结算 | `9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y` | 未配（回落温钱包）|
| **代理商返佣钱包** | `musd_agent` | 全网代理佣金专项发放 | `9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y` | 未配（回落温钱包）|
| **活动支出钱包** | `musd_activity` | 平台运营活动奖励 / 赠金专项发放 | `9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y` | 未配（回落温钱包）|

> **逻辑独立、物理暂合一**：四者在代码里是独立角色（按 `type` 解析、各自资金流），当前为简化运维都指向 `9GCW`（=温钱包）。待任一钱包 provision 独立 Safeheron 托管后，只需更新该行 `address` + `safeheron_wallet_id`，**业务代码无需改动**即自动切换到 Safeheron 分账签名路径。

---

## 二、签名权责红线（§2.3，代码层强制）

| 转出方 | 必须签名方 | 代码断言 |
|--------|-----------|---------|
| 平台钱包（4 个 MUSD + 金库）转出 | **Safeheron**（未配则回落温钱包私钥直签）| `assertPlatformWalletSigner(type,'safeheron')` |
| 用户 Solana 子地址转出 | **Privy** | `assertUserAddressSigner('privy', …)` |

> 「回落温钱包」：当平台钱包未配 `safeheron_wallet_id` 时，平台钱包转出由后端温钱包私钥直接签名发出（地址即 `9GCW`），保证现网可用；不可用内部 walletId 冒充 Safeheron key。

---

## 三、各业务资金流

### 1. 入金发放 MUSD（§4.2）
```
用户充值 USDC/USDT 到账
  ├─ MUSD 管理钱包(musd_manager, Safeheron/温钱包) ── 1:1 发放 MUSD ──▶ 用户【MUSD 交易钱包】
  └─ 用户子地址 USDC + USDT(Privy 签) ── 归集 ──▶ Safeheron SOL 归集钱包(FtH8Zw)
```
- 发放目标 = 用户**MUSD 交易钱包**（双钱包拆分；存量用户回退原收款钱包）。
- 归集币种 = **USDC 与 USDT 均归集**（`consolidateUsdc` / `consolidateUsdt`）。
- 归集目的地 = **Safeheron 托管的 SOL 归集钱包** `FtH8Zw…D9NPh`（Safeheron account `accountsvquu3b8ugowzlp3l7d821ff5deb9002`；platform_wallets 里 `type=sol_collect`、`coin_key=SOL_USDC`），未配时回落 `LB_LD_SOL_ADDRESS`。
  > 注：该平台钱包 `type` 已由历史名 `usdc_cold` 改为 **`sol_collect`**（backend 枚举 `PlatformWalletType.SOL_COLLECT`），实质是 Safeheron SOL 归集钱包、同时承接 USDC 与 USDT。env 键名沿用 `SAFEHERON_USDC_COLD_WALLET_ID`（未改 secret）。

### 2. 出金（§4.3）
```
出金请求
  ├─ Step1 回收用户 MUSD：用户【MUSD 钱包】(Privy 签) ──▶ MUSD 管理钱包(musd_manager)
  │        （回收失败则 block 出金，防双花）
  └─ Step2 付币到外部地址：所有链(SOL/ETH/BSC/TRON) 统一从 Safeheron 出金热钱包 L1/L2 付出
```
- **所有链含 SOL 都走 Safeheron 出金热钱包**（按金额阈值选 L1/L2）；**协议金库不再用于出金**。
- SOL L1 热钱包地址 = `GfCQnKkCcQMJtGzLzpDahC8bro6ewq1FLicgMXgsiyEF`（需独立充 USDC）。

### 3. 成交结算（§4.4）→ **LD 结算钱包**
```
亏损 / 手续费 (changeType=3)：用户【MUSD 钱包】(Privy 签) ──▶ LD 结算钱包(musd_ld)
盈利            (changeType=4)：LD 结算钱包(musd_ld, 温钱包签) ──▶ 用户【MUSD 钱包】
```
- 成交记录上链同时合并 **Memo**（保留成交明细）。
- 结算收/付方一律 = `musd_ld`（不再经协议金库 5dti98o/FtH8Zw）。

### 4. 代理返佣（changeType=6, bizType=commission）→ **代理商返佣钱包**
```
返佣发放：代理商返佣钱包(musd_agent, Safeheron/温钱包) ──▶ 用户【MUSD 钱包】
```

### 5. 活动奖励 / 赠金（changeType=6, bizType=gift）→ **活动支出钱包**
```
赠金发放：活动支出钱包(musd_activity, Safeheron/温钱包) ──▶ 用户【MUSD 钱包】
```

---

## 四、changeType ↔ 钱包 ↔ 签名 速查

| changeType | 业务 | 资金流 | 关联钱包 | 签名 |
|:---:|------|--------|---------|------|
| 3 | 成交亏损/手续费 | 用户 → LD | `musd_ld` | 用户 Privy |
| 4 | 成交盈利 | LD → 用户 | `musd_ld` | 平台(温钱包) |
| 5 | 划转 | 用户↔用户(USDC) + 源侧 burn MUSD | 收款钱包 + MUSD 钱包 | 用户 Privy |
| 6 (commission) | 代理返佣 | 平台 → 用户 | `musd_agent` | 平台(Safeheron/温钱包) |
| 6 (gift) | 活动赠金 | 平台 → 用户 | `musd_activity` | 平台(Safeheron/温钱包) |
| —（入金）| 1:1 发放 MUSD | 平台 → 用户 | `musd_manager` | 平台(Safeheron/温钱包) |
| —（出金）| 回收 MUSD | 用户 → 平台 | `musd_manager` | 用户 Privy |

---

## 五、易混金库地址区分（重要）

| 地址 | 角色 | 用途 | 状态 |
|------|------|------|------|
| `9GCW…eSz3Y` | 4 个 MUSD 平台钱包 + 温钱包 | 入金发放 / 结算 / 返佣 / 活动 的 MUSD 收付 | 现行 |
| `FtH8Zw…D9NPh` | **Safeheron SOL 归集钱包**（Safeheron account `accountsvquu3b8…`；platform_wallets `type=sol_collect`，=`LB_LD_SOL_ADDRESS`） | 用户 **USDC + USDT** 归集目的地 | 现行（**已不用于出金**） |
| `GfCQnKkC…iyEF` | Safeheron SOL 出金热钱包 L1 | SOL USDC 出金付款来源 | 现行（**需持续充 USDC**）|
| `A2tscU…Ss7i5o` | Safeheron SOL 出金热钱包 L2 | SOL 大额出金（≥阈值）| 现行 |
| `5dti98o…UiyS` | 旧 `usdc_hot` | —— | **已删除**（链上空，废弃）|

> **冷热分离需调度**：归集后的 USDC 进 `FtH8Zw`(冷)，出金从 Safeheron 热钱包(`GfCQnKkC` 等)付出 → 需把冷钱包 USDC 定期划到出金热钱包（backend `/admin/platform-wallets` 冷→热补给接口）。

---

## 六、代码落点

**Backend（Cloudflare Worker）**
- `services/platform-wallet.ts`：`PlatformWalletType` 枚举（musd_manager/ld/agent/activity）+ `getPlatformWallet` + 签名断言。
- `services/deposit-issuance.ts`：`issueMusdToUser`(发放) / `recoverMusdFromUser`(回收) → `musd_manager`。
- `services/platform-payout.ts`：`payoutMusdFromPlatform`(发放) / `chargeMusdToPlatform`(扣收) → 按 walletType。
- `routes/privy-routes.ts` `/transfer`：token=MUSD 消费(3) 强制 dest=`musd_ld`；盈利(4) 经 `isLbLdWallet`→温钱包(=`musd_ld` 地址)发出。`/withdraw`：`isSafeheronHotWallet` 分支 Step1 回收 MUSD + Step2 Safeheron 付币。

**Java（trade-solana）**
- `config/CfWorkersApiConfig`：`musdLdAddress`(结算) + `withdrawal.l1-/l2-`(出金热钱包)。
- `listener/TradeSolanaSyncCron`：TRADE_RECORD 按 amount 正负定 changeType 3/4 → `executeTransferWithMemo`(收/付方=`musd_ld`)；出金统一 `withdrawal.resolveFromAddress(chain)`。
- `listener/FundsChangeQueueHandler` / `feign/SolanajClientImpl`：消费/退款结算 → `musd_ld`。
- 配置项：`application-{prod/dev/test}.yml` 的 `cobo.backend.musd-ld-address` + `withdrawal.*`（Nacos 仅下发 DB 数据源，privy 走本地 yml）。
