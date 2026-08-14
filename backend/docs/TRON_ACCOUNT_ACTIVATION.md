# TRON 账户激活机制与费用说明

> 调研日期：2026-08-14
> 适用网络：TRON Mainnet
> 相关代码：`src/services/tron-energy.service.ts`（`ensureBandwidthTrx` / `ensureEnergyForCollection`）

## 1. 结论

TRON 账户激活的**费用由发送方（sponsor）支付**，接收方不消耗 TRX。

- **接收方**：收到任意金额 TRX 即激活，收到的 TRX 完整留在账户里（不消耗）。
- **发送方（sponsor）**：支付 **1.1 TRX 激活费**（1 TRX 账户创建费 + 0.1 TRX 带宽费）。
- **激活是永久的**：账户一旦激活，即使余额变为 0，账户仍然存在且激活，不会重新未激活。

## 2. 激活机制（TRON 官方文档）

TRON 官方文档（developers.tron.network/docs/account）说明：

> **Standard activation** — Send any amount of TRX or a TRC-10 token from an existing
> account to the new address, or call `wallet/createaccount` from an existing account.
> The sending account pays an account creation fee of **1 TRX**
> (`getCreateNewAccountFeeInSystemContract`). If the sender does not hold enough
> Bandwidth, an additional **0.1 TRX** (`getCreateAccountFee`) is burned to cover the
> Bandwidth shortfall.

关键点：

1. **激活 = 账户在链上被创建**。激活后账户永久存在于链上。
2. **激活状态不依赖余额**：未激活地址 `getaccount` 返回空对象 `{}`；已激活但余额为 0 的账户返回账户对象（balance=0）。
3. **激活费由发送方支付**：1 TRX 账户创建费 + 0.1 TRX 带宽费（如果带宽不足）。

## 3. 链上实测证据（2026-08-14）

以出金 1068 的收款地址 `TPQiY78KXLdHx79NrN12ZW6MjCS4ETRsia` 激活为例：

**激活交易**（hash `592b1ae58e84861a11ce11f217227e80dc3cfbe492cc5bfb2b0565ef36d94bd0`）：

| 项目 | 值 |
|------|-----|
| 合约类型 | TransferContract（普通 TRX 转账） |
| 发送方（owner） | `TP9SehFbc5Mdxg7qaVzZ1bjvps5obHYxbA`（Privy-Tron Gas Wallet） |
| 接收方（to） | `TPQiY78KXLdHx79NrN12ZW6MjCS4ETRsia` |
| 转账金额 | 2 TRX |
| 交易费用（fee） | **1.1 TRX**（1 TRX 激活费 + 0.1 TRX 带宽费） |

**费用支付方确认**：

| 项目 | 谁支付 | 金额 |
|------|--------|------|
| 转账给接收方 | 发送方（Privy Gas Wallet） | 2 TRX |
| 账户创建费 | 发送方（Privy Gas Wallet） | 1 TRX |
| 带宽费 | 发送方（Privy Gas Wallet） | 0.1 TRX |
| **发送方总支出** | 发送方 | **3.1 TRX** |
| **接收方收到** | 接收方 | 2 TRX（留在账户） |

**接收方余额验证**：激活后 `TPQiY78` 余额 = 2.000002 TRX（2 TRX 完整保留，未被消耗）。

## 4. 接收方留 TRX 余额的作用

接收方留的 TRX 余额，用于支付**接收方自己发起交易**时的带宽/能量费用：

1. **免费带宽**：激活后获得每日免费带宽 600，够一次 TRC-20 转账（268）。第一次转账不需要烧 TRX。
2. **免费带宽用完**：一天内多次转账时免费带宽可能用完，需要烧 TRX 付带宽费（~0.35 TRX/次）。
3. **能量无免费配额**：TRC-20 转账需要能量（65,000 或 150,000），能量不足时烧 TRX 补。

> ⚠️ 注意：在"纯收款"场景（接收方只收不转），接收方留的 TRX 余额实际用不到（接收方不发起交易，费用由发送方支付）。保留余额是保守设计，为了接收方后续可能自己发起交易（转出 USDT）时能付手续费。

## 5. 代码实现

`src/services/tron-energy.service.ts` 的 `ensureBandwidthTrx`：

```typescript
export async function ensureBandwidthTrx(
  userAddress: string,
  env: Env,
  trxSun: number = 100_000, // 0.1 TRX：账户激活（有 TRX 余额即激活，不消耗；激活费 1.1 TRX 由发送方 sponsor 支付）
): Promise<{ sent: boolean; txHash?: string }> {
```

- 默认激活金额：**0.1 TRX**（接收方留 0.1 TRX 保持激活）
- 发送方（sponsor）实际支出：0.1（转账）+ 1.1（激活费）= **1.2 TRX**
- 调用点：`src/cron/wallet-sweep.ts`（归集路径，`ensureBandwidthTrx(w.address, env)`）

### 激活金额调整历史

| 日期 | 金额 | 说明 |
|------|------|------|
| 2026-08-14 前 | 2 TRX | 原默认值（激活 + 带宽 + 余量） |
| 2026-08-14 | 1.1 TRX | 调整为覆盖发送方激活成本（1 + 0.1 TRX） |
| 2026-08-14 | 0.1 TRX | 最终：接收方只需留少量余额保持激活，激活费由发送方支付 |

## 6. 相关机制

### 能量租赁（出金/归集）

- 出金路径（`src/routes/privy-routes.ts`）：`ensureEnergyForCollection(hotWalletAddress, env, energyNeeded)`
  - 收款地址**已激活** → 租 **65,000** 能量（`TRC20_TRANSFER_ENERGY`）
  - 收款地址**未激活** → 租 **150,000** 能量（`TRC20_TRANSFER_ENERGY_NEW_RECIPIENT`，首笔转入需创建 token 存储）
- 归集路径（`src/cron/wallet-sweep.ts`）：先 `ensureBandwidthTrx` 激活，再 `ensureEnergyForCollection` 租能量

### 能量租赁供应商

- CatFee（主用）：`src/services/catfee-energy-rental.ts`
- TronSave（备用）：`src/services/tron-energy-rental.ts`
- 统一入口：`src/services/energy-rental.ts`（`rentEnergyWithFallback`）

### 能量价格（CatFee，2026-08-14 实测）

| 能量量 | 价格 |
|--------|------|
| 65,000 | 1.495 TRX |
| 131,000 | 3.013 TRX |
