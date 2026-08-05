# Solana USDC 入金与 Safeheron MUSD 发放 ATA 创建方案

> 调研日期：2026-08-05  
> 适用网络：Solana Mainnet  
> USDC Mint：`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`  
> MUSD Mint：`MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd`

## 1. 结论

用户入金后通过 Safeheron 发放 MUSD 时，**不需要单独调用代币账户激活接口**。

现有流程调用 Safeheron `/v3/transactions/create`，将用户的 Solana MUSD 交易钱包主地址作为
`destinationAddress`。如果该钱包还没有 MUSD Associated Token Account（ATA），Safeheron 会在
同一笔 Solana 交易中：

1. 创建用户的 MUSD ATA；
2. 将 MUSD 转入新创建的 ATA。

ATA 创建所需的账户租金和本次交易手续费由 Safeheron 发放钱包承担。

因此，入金发放场景应继续使用现有 Safeheron 代币转账接口，不需要在发放前增加独立激活步骤。

Solana USDC 入金使用另一套付款关系：创建 Privy Solana 收款钱包时不会预创建 USDC ATA；
首次从外部钱包转入 USDC 时，由**外部转出方**在同一笔交易中创建收款地址的 USDC ATA，
并支付 ATA rent reserve 和交易费。Privy 收款地址不需要预存 SOL，也不需要签名。

## 2. 当前代码路径

入金 MUSD 发放入口：

- [`src/services/deposit-issuance.ts`](../src/services/deposit-issuance.ts)
- 方法：`issueMusdToUser`

该方法先解析用户的独立 MUSD 交易钱包，然后调用
[`src/services/safeheron/transaction.service.ts`](../src/services/safeheron/transaction.service.ts)
中的 `createTransaction`：

```typescript
const tx = await txService.createTransaction({
  walletId: managerWalletId,
  fromAddress: managerAddress,
  toAddress: userWallet.address,
  amount: toHumanAmount(amount),
  coin: 'MUSD_SPLTOKEN_SOLANA_MAINNET',
  chainType: 'SOL',
  note: `Deposit MUSD issuance for ${tradeAccountId}`,
});
```

最终提交给 Safeheron 的关键参数为：

```json
{
  "sourceAccountType": "VAULT_ACCOUNT",
  "sourceAccountKey": "<MUSD 管理钱包 Safeheron accountKey>",
  "destinationAccountType": "ONE_TIME_ADDRESS",
  "destinationAddress": "<用户 MUSD 交易钱包主地址>",
  "coinKey": "MUSD_SPLTOKEN_SOLANA_MAINNET",
  "txAmount": "<MUSD 人类可读数量>",
  "customerRefId": "<预先落库的幂等键>",
  "txFeeLevel": "MIDDLE",
  "failOnAml": true
}
```

`destinationAddress` 应传用户钱包主地址，不应由业务代码改传 ATA 地址。Safeheron 会派生目标
ATA，并在目标 ATA 不存在时创建它。

## 3. 主网链上实证

2026-08-01 的 Solana 入金端到端验收记录了一笔真实 Safeheron MUSD 发放交易：

```text
PMTfEkLgYtZ3yzymkM7umP3W8vLsTGZr5UxunfbY8qdeZetuz2Fnicsz99BdrYamhE2dE4JnUKFnR2mmppFU3a9
```

该交易已在 Solana Mainnet finalized，`meta.err=null`。交易中依次包含以下关键指令。

### 3.1 创建 MUSD ATA

```text
Program: spl-associated-token-account
Type: create

Wallet owner: 42ADzTsiANqyor46S4beXYDTgiqvGHZtCKsyXKqKLBya
MUSD ATA:     FTwQKZa6GdV3fKMS3qVf4eq8sLes8LfShHtbwpAwVczQ
MUSD Mint:    MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd
Payer:        SAaD16fti2HyNj4M7rAkzWyw2jJmCLKxyUsgRo6Tkck
```

### 3.2 转入 MUSD

```text
Program: spl-token
Type: transferChecked

Source ATA:      9s2DLgnPZTe9pLXK4mhXTN1a9TQ8PmMG1sYXHFiQJMgr
Destination ATA: FTwQKZa6GdV3fKMS3qVf4eq8sLes8LfShHtbwpAwVczQ
Authority:       SAaD16fti2HyNj4M7rAkzWyw2jJmCLKxyUsgRo6Tkck
Amount:          6.000000 MUSD
Raw amount:      6000000
Decimals:        6
```

同一笔 Safeheron 发放交易先创建目标 ATA，再执行 `transferChecked`，证明 Safeheron 普通 SPL
Token 转账已经覆盖首次收款账户激活。

### 3.3 复核命令

```bash
curl -sS -X POST https://api.mainnet-beta.solana.com \
  -H 'Content-Type: application/json' \
  --data '{
    "jsonrpc":"2.0",
    "id":1,
    "method":"getTransaction",
    "params":[
      "PMTfEkLgYtZ3yzymkM7umP3W8vLsTGZr5UxunfbY8qdeZetuz2Fnicsz99BdrYamhE2dE4JnUKFnR2mmppFU3a9",
      {
        "encoding":"jsonParsed",
        "commitment":"finalized",
        "maxSupportedTransactionVersion":0
      }
    ]
  }' | jq '{
    error,
    slot: .result.slot,
    metaErr: .result.meta.err,
    instructions: [
      .result.transaction.message.instructions[] |
      {program, programId, parsed}
    ]
  }'
```

## 4. Solana USDC 入金 ATA

### 4.1 钱包创建阶段

Privy Solana 钱包创建流程只生成并登记 Solana 主地址，没有调用
`createAssociatedTokenAccount` 预创建 USDC ATA：

- [`src/routes/privy-routes.ts`](../src/routes/privy-routes.ts)：创建收款钱包并写入 KV/D1；
- [`src/routes/solana-wallet.ts`](../src/routes/solana-wallet.ts)：创建和查询 Privy Solana 钱包；
- 余额查询在本地派生 USDC ATA，ATA 不存在时按余额 `0` 处理。

所以，新用户拿到充值地址时，该地址通常只有 Solana 主地址，USDC ATA 要到首次 USDC 入金时才创建。

### 4.2 首次入金的创建和付款关系

标准首次入金流程为：

```text
外部转出钱包发起 USDC 转账
  -> 检测目标钱包的 USDC ATA 不存在
  -> 在同一笔交易中创建目标 USDC ATA
  -> 外部转出钱包支付 ATA rent reserve 和交易费
  -> 将 USDC 转入新 ATA
```

ATA 创建指令中的 `source` 是 rent payer；Solana 交易的第一个可写签名账户是 fee payer。
正常情况下二者都是外部转出钱包，而不是 Privy 收款钱包。

### 4.3 主网链上实证

2026-08-01 的真实 Solana USDC 入金交易：

```text
5ARUTgPg1XsKkNL2MMiT15usiE7zt5DuKYWTHrf1zyHX5vpath7gPXtkb5jrEHqEKkSQXfu8CizUksgcr8DvHmAx
```

交易已 finalized，`meta.err=null`。关键账户和指令如下：

```text
Privy 收款主地址： 55zYyNbym1GckJxTGHxNJuWMdyqQJA131w1sGjqJEUN8
创建的 USDC ATA： 9yVUMWvgoZ5uP7wpm73zwAgDjNKn2834DKBFL3MUgh1f
USDC Mint：        EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
Fee/Rent payer：   4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w
```

第一条相关指令创建 ATA：

```text
Program: spl-associated-token-account
Type: create
Source: 4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w
Wallet: 55zYyNbym1GckJxTGHxNJuWMdyqQJA131w1sGjqJEUN8
Account: 9yVUMWvgoZ5uP7wpm73zwAgDjNKn2834DKBFL3MUgh1f
```

随后执行 `transferChecked`，向该 ATA 转入 `6.000000 USDC`。

付款方的 SOL 余额变化为：

```text
ATA rent reserve： 2,039,280 lamports
交易费：              79,997 lamports
合计扣除：         2,119,277 lamports
```

链上 `preBalances` 和 `postBalances` 的差额正好等于上述合计，证明 ATA rent reserve 和交易费
均由外部转出方支付，Privy 收款地址没有支付 SOL。

这里的 `2,039,280 lamports` 是 ATA 保持 rent-exempt 的账户储备，不是持续收取的周期租金。
ATA 余额清空并由账户 owner 关闭后，这笔 SOL 可以回收；当前业务不会在正常入金流程中关闭 ATA。

### 4.4 边界条件

- 外部转出钱包或上游转账服务必须支持在目标 ATA 不存在时添加 ATA 创建指令；
- 如果只对尚不存在的目标 ATA 执行裸 `transfer`，交易会失败；
- 充值页面展示用户的 Solana 主地址，不需要改为展示 ATA 地址；
- 平台当前不需要为每个新 Privy 收款地址预存 SOL 或预创建 USDC ATA；
- 若未来平台主动预创建 USDC ATA，则应由平台 faucet 作为 payer，并单独承担约
  `2,039,280 lamports` 的 rent reserve 及交易费。

### 4.5 复核命令

```bash
curl -sS -X POST https://api.mainnet-beta.solana.com \
  -H 'Content-Type: application/json' \
  --data '{
    "jsonrpc":"2.0",
    "id":1,
    "method":"getTransaction",
    "params":[
      "5ARUTgPg1XsKkNL2MMiT15usiE7zt5DuKYWTHrf1zyHX5vpath7gPXtkb5jrEHqEKkSQXfu8CizUksgcr8DvHmAx",
      {
        "encoding":"jsonParsed",
        "commitment":"finalized",
        "maxSupportedTransactionVersion":0
      }
    ]
  }' | jq '{
    error,
    slot: .result.slot,
    metaErr: .result.meta.err,
    fee: .result.meta.fee,
    preBalances: .result.meta.preBalances,
    postBalances: .result.meta.postBalances,
    accountKeys: [
      .result.transaction.message.accountKeys[] |
      {pubkey, signer, writable}
    ],
    instructions: [
      .result.transaction.message.instructions[] |
      {program, programId, parsed}
    ]
  }'
```

## 5. MUSD 业务场景

### 5.1 入金时发放 MUSD

推荐继续使用当前方案：

```text
检测用户入金
  -> 解析用户 MUSD 交易钱包主地址
  -> Safeheron /v3/transactions/create
  -> ATA 不存在时自动创建
  -> 转入等额 MUSD
  -> webhook + REST 轮询确认终态
```

这一方案只产生一笔 Solana 交易，避免额外的激活任务、状态机和幂等记录。

### 5.2 只预激活 ATA，不发放 MUSD

当前已接入的 Safeheron API 中没有独立的 Solana ATA 激活接口。`/v3/transactions/create`
是资产转账接口，不适合用零金额转账模拟激活。

如果业务必须在首次入金前预创建 MUSD ATA，可使用以下方案：

1. 平台构造 `createAssociatedTokenAccountIdempotent` 指令；
2. 由平台 SOL faucet 作为 fee payer，承担 ATA 租金和交易手续费；
3. 如果交易需要 Safeheron 金库签名，调用 Safeheron MPC Sign：
   `/v1/transactions/mpcsign/create`，`signAlg=ed25519`；
4. 取得签名后由平台通过 Solana RPC 广播；
5. 使用确定性的 `customerRefId` 做幂等，并通过 RPC 确认交易结果。

仓库中已有相同技术路径可复用：

- [`src/services/platform-payout.ts`](../src/services/platform-payout.ts)：构造幂等 ATA 指令并通过 MPC Sign 签名；
- [`src/services/safeheron/cosigner.ts`](../src/services/safeheron/cosigner.ts)：校验 ATA 创建与 SPL Token 转账指令；
- [`docs/SAFEHERON_MPC_SIGN_SOLANA_MEMO.md`](SAFEHERON_MPC_SIGN_SOLANA_MEMO.md)：Safeheron Ed25519 MPC Sign 方案说明。

该方案需要 Safeheron 为相关 Vault Account 开通 MPC Sign Policy。未开通时会返回错误 `9028`。

## 6. 实施建议

入金 MUSD 发放无需改造，保持以下约束：

- `destinationAddress` 传用户 MUSD 交易钱包主地址；
- `coinKey` 固定为 `MUSD_SPLTOKEN_SOLANA_MAINNET`；
- 金额使用字符串和整数微单位换算，禁止浮点参与账务计算；
- `customerRefId` 在调用 Safeheron 前持久化；
- 重试复用相同 `customerRefId`，错误 `9001` 时查询原交易，不创建新交易；
- 只在 Safeheron/链上交易确认成功后将 MUSD 发放记录置为 confirmed；
- webhook 作为主确认路径，`/v1/transactions/one` 轮询作为兜底；
- 不额外创建“ATA 激活成功”业务状态，ATA 创建结果由同一笔 MUSD 发放交易原子保证。

只有明确要求“用户尚未收到 MUSD，但 ATA 必须提前存在”时，才需要增加独立预激活流程。

## 7. 最终判断

| 场景 | ATA 创建方 | Rent/交易费付款方 | 推荐方式 |
| --- | --- | --- | --- |
| 首次向 Privy 收款地址转入 USDC | 外部转出钱包 | 外部转出钱包 | 在 USDC 转账中创建 ATA，现网已验证 |
| Privy 地址已有 USDC ATA | 不需要创建 | 外部转出钱包只付交易费 | 直接转入 USDC |
| 首次入金后发放 MUSD | Safeheron | Safeheron MUSD 管理钱包 | `/v3/transactions/create` 自动创建 ATA 并转账 |
| 用户已有 MUSD ATA，再次发放 | 不需要创建 | Safeheron MUSD 管理钱包只付交易费 | `/v3/transactions/create` 直接转账 |
| 只激活 MUSD ATA，不发 MUSD | 平台自行构造 | 平台 faucet | 构造 ATA 指令，必要时使用 Safeheron MPC Sign |

综上，首次 Solana USDC 入金和首次 MUSD 发放都会在各自转账中创建目标 ATA：USDC ATA 的
rent 和交易费由外部入金转出方承担，MUSD ATA 的 rent 和交易费由 Safeheron 发放钱包承担。
平台当前不需要增加独立 ATA 激活接口或前置步骤。
