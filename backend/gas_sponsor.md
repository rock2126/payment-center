# Gas Sponsorship & Faucet 配置说明

用到 5 个 private key，全部通过 `wrangler secret put` 存储：

| 变量名 | 用途 | 实际使用文件 |
|---|---|---|
| `SESSION_SIGNER_PRIVATE_KEY` | **Privy Authorization Key**，替 Server Wallet 签名所有链上交易 | auto-bridge, swap-withdrawal, privy-routes, tron-bridge-processor, session-signer, multi-signer |
| `TRON_SPONSOR_PRIVATE_KEY` | TRON **energy/bandwidth 代付**，替用户付合约调用手续费 | tron-transaction.ts (`/api/tron-transaction/sponsor-and-sign`) |
| `TRON_OKX_FAUCET_PRIVATE_KEY` | TRON **gas faucet**，桥接前给 Server Wallet 补 TRX | auto-bridge.ts (`autoSponsorTronWallet`), wallet-sponsor.ts |
| `ETHEREUM_FAUCET_PRIVATE_KEY` | ETH + BNB **gas faucet**，桥接前给 Server Wallet 补 gas（ETH 和 BSC **两链共用一个 key**） | auto-bridge.ts (`autoSponsorWallet`), wallet-sponsor.ts |
| `SOLANA_FAUCET_PRIVATE_KEY` | **仅余额监控**，不发 SOL；Solana 桥接走 Privy `sponsor:true`，不需要 faucet | wallet-sponsor.ts（balance check only） |

简单说：
- **跨链操作**（deBridge）→ `SESSION_SIGNER_PRIVATE_KEY`（一把主签名钥）
- **gas 补贴**（给用户钱包打小额 gas）→ 三个 faucet key，按链分开
- **TRON 手续费代付**→ `TRON_SPONSOR_PRIVATE_KEY`

流程是这样的：

**不是新钱包就打 gas，而是触发桥接时按需打。**

完整流程：

```
用户充值 USDT → Server Wallet（TRON/ETH）
         ↓
Cron 每分钟扫描余额（deposit-monitor）
         ↓
检测到余额 → 准备执行桥接
         ↓
检查 Server Wallet 的 native gas 余额
         ↓
   ┌── 余额足够 ──→ 直接发桥接交易
   │
   └── 余额不足 ──→ Faucet 钱包打 TRX/ETH/BNB 进去
                     等 5 秒确认
                     重新检查余额
                     ──→ 发桥接交易
```

所以 faucet 的作用是：**给用户的 Privy Server Wallet 补 gas，让它有钱付桥接交易的手续费**，不是给新钱包打钱。

换句话说：
- 用户 Server Wallet 平时是空的（没 gas）
- 有 USDT 充值进来时，faucet 才临时打一点 gas 进去
- 桥接完成后 gas 消耗掉，Server Wallet 又回到近乎空的状态

## Key 格式

- `SESSION_SIGNER_PRIVATE_KEY`: Privy 格式（`wallet-auth:` 前缀 + base64，或 P-256 PEM）
- `TRON_SPONSOR_PRIVATE_KEY`: 64 位 hex（可带 `0x` 前缀）
- `TRON_OKX_FAUCET_PRIVATE_KEY`: 64 位 hex（可带 `0x` 前缀）
- `ETHEREUM_FAUCET_PRIVATE_KEY`: 64 位 hex（`0x` 前缀）
- `SOLANA_FAUCET_PRIVATE_KEY`: base58 编码的 64 字节密钥
