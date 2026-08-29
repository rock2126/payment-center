# MUSD 四大平台钱包 —— 职能、签名权责与资金流

> 适用范围：Mullet 双托管支付 V2.0。MUSD 为平台稳定币（SPL Token，mint `MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd`，6 位精度）。
> 本文给出四个 MUSD 平台钱包的职能、签名红线、各业务资金流向，以及与其它金库地址的区分。
> **2026-07-01 起：四个 MUSD 钱包已 provision 各自独立的 Safeheron 托管账户，未配置直接抛错。**

---

## 一、四大 MUSD 平台钱包（均已独立 Safeheron 托管）

存于 `platform_wallets`（D1），`coin_key = MUSD_SPLTOKEN_SOLANA_MAINNET`（Safeheron 对自定义 MUSD 币的 coinKey），`safeheron_wallet_id` 均已落库 → 转出由 Safeheron 分账签名。

| 钱包 | type | 职能 | SOL 地址 | Safeheron accountKey | 初始备付金 |
|------|------|------|---------|---------------------|-----------|
| **MUSD 管理钱包** | `musd_manager` | 入金 1:1 发放 MUSD、出金回收 MUSD | `SAaD16fti2HyNj4M7rAkzWyw2jJmCLKxyUsgRo6Tkck` | `accountsotpi3b8vgsvvvp4q7e0c8283bd69002` (MUSD Management) | 1000 |
| **LD 交易结算钱包** | `musd_ld` | 成交盈亏 / 手续费 / 库存费结算 | `52qD88kH84yqGtWeZcn4bSVZKfJVinevwpPXpE3uCM9i` | `accountsitio3b8qtlylhz7h7e0e779f62af001` (MUSD Settlement) | 1000 |
| **代理商返佣钱包** | `musd_agent` | 全网代理佣金专项发放 | `9SkJZ8dDaarerjPEn6WibD6SckSZjV25KzRvvF5DH2uY` | `accountsivpn3b8qqjjqjv6m7e0e71a42aaf003` (MUSD Agent) | 500 |
| **活动支出钱包** | `musd_activity` | 平台运营活动奖励 / 赠金专项发放 | `GyZgpqGGvudXnqsctbHz58UgWFT5c7Z8oMCjtvQC9Wzr` | `accountszrnh3b8rlmroom5y7e0c8f83d169001` (MUSD Activities) | 500 |

> 逻辑与物理均独立托管。查账户/地址：`GET /api/v1/safeheron/accounts`（X-Api-Key = ADMIN）。
> 备付金由`8UbHf****` 是MUSD USB 国库硬件钱包 划入（不铸造，总量不变）。

---

## 二、签名权责红线（§2.3，代码层强制）

| 转出方 | 必须签名方 | 代码断言 |
|--------|-----------|---------|
| 平台钱包（4 个 MUSD + 归集/出金热钱包）转出 | **Safeheron** | `assertPlatformWalletSigner(type,'safeheron')` |
| 用户 Solana 子地址转出 | **Privy** | `assertUserAddressSigner('privy', …)` |

> 平台钱包若未配 `safeheron_wallet_id`+`address`，发放/回收/结算直接抛错。

---

## 三、各业务资金流

### 1. 入金发放 MUSD（§4.2）

```
用户充值 USDC/USDT 到账
  ├─ MUSD 管理钱包(musd_manager, Safeheron 签名) ── 1:1 发放 MUSD ──▶ 用户【MUSD 交易钱包】
  └─ 用户子地址 USDC + USDT(Privy 签) ── 归集 ──▶ Safeheron SOL 归集钱包(FtH8Zw)
```

- 发放来源 = `musd_manager`(SAaD16, Safeheron)；目标 = 用户 **MUSD 交易钱包**（双钱包拆分；存量用户回退原收款钱包）。
- 归集币种 = **USDC 与 USDT 均归集**（`consolidateUsdc` / `consolidateUsdt`）。
- 归集目的地 = **Safeheron SOL 归集钱包** `FtH8Zw…D9NPh`（Safeheron account `accountsvquu3b8ugowzlp3l7d821ff5deb9002`；platform_wallets `type=sol_collect`），未配时回落 `LB_LD_SOL_ADDRESS`。
  > 注：该行 `type` 由历史名 `usdc_cold` 改为 **`sol_collect`**（枚举 `PlatformWalletType.SOL_COLLECT`），实质是 Safeheron SOL 归集钱包、同时承接 USDC 与 USDT；env 键沿用 `SAFEHERON_USDC_COLD_WALLET_ID`。

### 2. 出金（§4.3）

```
出金请求
  ├─ Step1 回收用户 MUSD：用户【MUSD 钱包】(Privy 签) ──▶ MUSD 管理钱包(musd_manager, SAaD16)
  │        （回收失败则 block 出金，防双花）
  └─ Step2 付币到外部地址：所有链(SOL/ETH/BSC/TRON) 统一从 Safeheron 出金热钱包 L1/L2 付出
```

- **所有链含 SOL 都走 Safeheron 出金热钱包**（`withdraw_hot`，按金额阈值选 L1/L2）；**协议金库不再用于出金**。
- SOL L1 热钱包地址 = `GfCQnKkCcQMJtGzLzpDahC8bro6ewq1FLicgMXgsiyEF`（需独立充 USDC）。

### 3. 成交结算（§4.4）→ **LD 结算钱包**

```
亏损 / 手续费 (changeType=3)：用户【MUSD 钱包】(Privy 签) ──▶ LD 结算钱包(musd_ld, 52qD)
盈利            (changeType=4)：LD 结算钱包(musd_ld, 52qD, Safeheron 签) ──▶ 用户【MUSD 钱包】
```

- 消费(3)：backend 强制目标 = `getPlatformWallet(MUSD_LD).address`(52qD)，忽略 Java 传入地址；Memo 合并上链。
- 盈利(4)：backend `/transfer` 专用块走 `payoutMusdFromPlatform(MUSD_LD)`（Safeheron 从 52qD 发放），**不依赖 Java 传的 fromAddress**（避免地址迁移期崩单）。
- 收/付方一律 = `musd_ld`(52qD)，不再经协议金库。

### 4. 代理返佣（changeType=6, bizType=commission）→ **代理商返佣钱包**

```
返佣发放：代理商返佣钱包(musd_agent, 9SkJ, Safeheron 签) ──▶ 用户【MUSD 钱包】
```

### 5. 活动奖励 / 赠金（changeType=6, bizType=gift）→ **活动支出钱包**

```
赠金发放：活动支出钱包(musd_activity, GyZg, Safeheron 签) ──▶ 用户【MUSD 钱包】
```

### 6. 资金调账（TradeSyncType=90, bizType=adjustment）→ **MUSD 管理钱包**

调账用于修正出入金差错，金额符号决定资金方向：

```
amount > 0：MUSD 管理钱包(musd_manager, Safeheron 签) ──▶ 用户【MUSD 钱包】
amount < 0：用户【MUSD 钱包】(Privy 签) ──▶ MUSD 管理钱包(musd_manager)
amount = 0：拒绝上链
```

- Java `TradeSolanaSyncCron` 将正数映射为 `changeType=6`，负数映射为 `changeType=3`，统一传 `bizType=adjustment`。
- backend 按 `bizType=adjustment` 强制解析 `MUSD_MANAGER`，不采信 Java 传入的管理钱包地址。
- 正向调账沿用 Safeheron 结算轮询，拿到真实 `txHash` 后才回调 trade-core；负向调账由用户 Privy 钱包签名，提交后回调。

### 7. Treasury 自动补备付金

```
MUSD Directory（Safeheron Vault，Treasury 角色）
  └─ 目标余额 < 独立阈值时，VAULT_ACCOUNT 内部调拨 ──▶
     musd_manager / musd_ld / musd_agent / musd_activity
```

- 四个钱包分别配置：开启状态、触发阈值、补至目标值、单次上限；初始值均为 `10000 MUSD`，规则默认关闭。
- 每 10 分钟巡检。提交前先落 `musd_treasury_topup_records` 与 `safeheron_transactions`，同目标存在在途调拨时不重复发起。
- 只接受 D1 `platform_wallets` 中四个固定 Safeheron Vault accountKey，不接受调用方传入外部地址。
- `SAFEHERON_MUSD_TREASURY_WALLET_ID` 必须通过 Worker secret 注入，生产指向 MUSD Directory；`MUSD_TREASURY_AUTO_TOPUP_ENABLED=true` 是总闸。
- Safeheron Policy 必须把 Source 限定为 Treasury、Destination 限定为四个内部 Vault，并保留 catch-all block；上线前先做小额攻击场景演练。

---

## 四、changeType ↔ 钱包 ↔ 签名 速查

| changeType | 业务 | 资金流 | 关联钱包 | 签名 |
|:---:|------|--------|---------|------|
| 3 | 成交亏损/手续费 | 用户 → LD | `musd_ld` (52qD) | 用户 Privy |
| 4 | 成交盈利 | LD → 用户 | `musd_ld` (52qD) | 平台 Safeheron |
| 5 | 划转 | 用户↔用户(MUSD) + 源侧 转出 MUSD | 收款钱包 + MUSD 钱包 | 用户 Privy |
| 6 (commission) | 代理返佣 | 平台 → 用户 | `musd_agent` (9SkJ) | 平台 Safeheron |
| 6 (gift) | 活动赠金 | 平台 → 用户 | `musd_activity` (GyZg) | 平台 Safeheron |
| 6 (fiat_deposit) | 法币入金发放 | 平台 → 用户 | `musd_manager` (SAaD16) | 平台 Safeheron |
| 3 (fiat_withdrawal) | 法币出金回收 | 用户 → 平台 | `musd_manager` (SAaD16) | 用户 Privy |
| 6 (adjustment, amount>0) | 资金调账补发 | 平台 → 用户 | `musd_manager` (SAaD16) | 平台 Safeheron |
| 3 (adjustment, amount<0) | 资金调账扣回 | 用户 → 平台 | `musd_manager` (SAaD16) | 用户 Privy |

---

## 五、易混金库地址区分（重要）

| 地址 | 角色 | 用途 | 状态 |
|------|------|------|------|
| `SAaD16…Tkck` | `musd_manager`(MUSD Management, Safeheron) | 入金发放 / 出金回收 MUSD | 现行 |
| `52qD88…uCM9i` | `musd_ld`(MUSD Settlement, Safeheron) | 成交消费/盈利结算 MUSD | 现行 |
| `9SkJZ8…H2uY` | `musd_agent`(Safeheron) | 代理返佣 MUSD | 现行 |
| `GyZg…C9Wzr` | `musd_activity`(Safeheron) | 活动/赠金 MUSD | 现行 |
| `FtH8Zw…D9NPh` | **Safeheron SOL 归集钱包**（account `accountsvquu…`；`type=sol_collect`，=`LB_LD_SOL_ADDRESS`） | 用户 **USDC + USDT** 归集目的地 | 现行（**不用于出金**）|
| `GfCQnKkC…iyEF` / `A2tscU…Ss7i5o` | Safeheron SOL 出金热钱包 L1 / L2（`withdraw_hot`）| SOL 出金付款来源 | 现行（L1 需持续充 USDC）|
| `5dti98o…UiyS` | 旧 `usdc_hot` | —— | **已删除**（链上空，废弃）|

> **冷热分离需调度**：归集 USDC 进 `FtH8Zw`(归集)，出金从 Safeheron 热钱包(`GfCQnKkC` 等)付出 → 需把归集钱包 USDC 定期划到出金热钱包（backend `/admin/platform-wallets/cold-to-hot`）。
> **MUSD 备付金调度**：仅允许 Safeheron MUSD Directory（Treasury 角色）通过 `services/musd-treasury-topup.ts` 自动调拨至四个固定平台 Vault。

---

## 六、代码落点

**Backend（Cloudflare Worker）**

- `services/platform-wallet.ts`：`PlatformWalletType` 枚举（`sol_collect` / `withdraw_hot` / `musd_manager` / `musd_ld` / `musd_agent` / `musd_activity`）+ `getPlatformWallet` + 签名断言。
- `services/deposit-issuance.ts`：`issueMusdToUser`(发放) / `recoverMusdFromUser`(回收) → `musd_manager`（Safeheron，未配置抛错）。
- `services/platform-payout.ts`：`payoutMusdFromPlatform`(发放) / `chargeMusdToPlatform`(扣收) → 按 walletType（Safeheron，**未配置抛错**）。
- `routes/privy-routes.ts` `/transfer`：消费(3) 强制 dest=`musd_ld`；法币出金/负向调账(3) 强制 dest=`musd_manager`；**盈利(4) 专用块走 `payoutMusdFromPlatform(MUSD_LD)`**；changeType=6 按 bizType 走 `MUSD_AGENT/ACTIVITY/MANAGER`。`/withdraw`：`isSafeheronHotWallet` 分支 Step1 回收 MUSD + Step2 Safeheron 付币。
- `services/musd-treasury-topup.ts`：Treasury → 四钱包的阈值计算、DB-first 幂等、在途去重和 Safeheron 内部调拨。
- `routes/trade-payment.ts`：`GET/POST /assets/musd/auto-topup` 管理自动调拨规则与审计记录。

**Java（trade-solana）**

- `config/CfWorkersApiConfig`：`musdLdAddress`=52qD（结算，backend 现按 D1 解析、此值仅记录真实）+ `withdrawal.l1-/l2-`(出金热钱包)。
- `listener/TradeSolanaSyncCron`：TRADE_RECORD 按 amount 正负定 changeType 3/4；ADJUSTMENT(90) 按 amount 正负定管理钱包发放(6)/回收(3)；出金统一 `withdrawal.resolveFromAddress(chain)`。
- `listener/FundsChangeQueueHandler` / `feign/SolanajClientImpl`：消费/退款结算 → `musd_ld`。
- 配置项：`application-{prod/dev/test}.yml` 的 `cobo.backend.musd-ld-address` + `withdrawal.*`（Nacos 仅下发 DB 数据源）。
