# mullet-backend-serverless-prod 密钥与配置清单

> 生成时间：2026-07-29（同日完成一轮清理：删除零引用 secret `GOV_PRIVATE_KEY`，
> 从三个环境块删除 10 个代码从不读取的 vars——`LOG_LEVEL`/`ENABLE_*_LOGS`/`SUBGRAPH_*`/
> `JUPITER_*_BASE_URL`/`SOLANA_CLUSTER`/`PRIVY_CLIENT_ID`，本文已按清理后状态登记）
> 数据来源：`npx wrangler secret list`（线上实拉，59 个 secret）+ `wrangler.toml` 顶层 `[vars]`。
> ⚠️ Cloudflare secret 值是 write-only，控制台/wrangler 都读不回明文；本文只登记名称与用途。
> 真实值以设置时的来源为准（Safeheron/Privy 控制台、密钥托管处）。

## 一、Secrets（59 个，`wrangler secret put <NAME>` 设置）

### 1. 管理 / 内部服务认证

| Secret | 用途 |
|---|---|
| `ADMIN_API_KEY` | 管理端 API 鉴权（`/api/admin/*`） |
| `TRADE_SERVICE_API_KEY` | Java trade 服务 ↔ Worker 内部调用鉴权 |
| `VAULT_ADMIN_KEY` | 金库管理操作鉴权 |
| `CLOUDFLARE_API_TOKEN` | api-usage-monitor cron 查本 Worker 月请求量（Account Analytics:Read） |

### 2. 第三方 API

| Secret | 用途 |
|---|---|
| `ANKR_API_KEY` | 多链 RPC 主力节点 |
| `TRONGRID_API_KEY` | TRON RPC |
| `TRONSAVE_API_KEY` | TRON 能量租赁（备用通道） |
| `CATFEE_API_KEY` | TRON 能量租赁（主用通道） |
| `CATFEE_API_SECRET` | 同上，签名用 |
| `CMC_API_KEY` | CoinMarketCap 行情 |
| `LIFI_API_KEYS` | LI.FI 跨链聚合 |
| `HIGH_RISK_ADDRESSES` | 风控高危地址名单 |

### 3. Privy

| Secret | 用途 |
|---|---|
| `PRIVY_APP_SECRET` | Privy 服务端 API |
| `PRIVY_WEBHOOK_SIGNING_KEY` | Privy webhook 验签 |
| `SESSION_SIGNER_PRIVATE_KEY` | server-sign（gs9ozd6…）额外签名者授权私钥 |

### 4. Safeheron — 主账户 API

| Secret | 用途 |
|---|---|
| `SAFEHERON_API_KEY` | 主 API Key |
| `SAFEHERON_RSA_PRIVATE_KEY` | 我方 RSA 私钥：API 签名 + Webhook 解密 |
| `SAFEHERON_PLATFORM_PUBLIC_KEY` | 平台公钥：验 API/Webhook 签名 |
| `SAFEHERON_COSIGNER_PUBLIC_KEY` | Co-Signer 程序公钥：验回调签名 |
| `SAFEHERON_CALLBACK_PRIVATE_KEY` | Co-Signer 回调响应签名私钥（缺省回退 `SAFEHERON_RSA_PRIVATE_KEY`） |
| `SAFEHERON_WEBHOOK_PUBLIC_KEY` | Webhook 专用平台公钥 |
| `SAFEHERON_WEBHOOK_RSA_PRIVATE_KEY` | Webhook 专用我方 RSA 私钥 |

### 5. Safeheron — Gas Wallet 专用（与主账户隔离的 API Key）

| Secret | 用途 |
|---|---|
| `SAFEHERON_GAS_API_KEY` | Gas Wallet 专用 API Key |
| `SAFEHERON_GAS_RSA_PRIVATE_KEY` | 该 Key 的我方 RSA 私钥（PEM） |
| `SAFEHERON_GAS_PLATFORM_PUBLIC_KEY` | 该 Key 的平台公钥（PEM） |
| `PROD_SAFEHERON_GAS_ACCOUNT_KEY` | 生产中央 Gas Wallet 的 Vault accountKey；test/dev 使用各自的 `SAFEHERON_GAS_ACCOUNT_KEY` |

### 6. Safeheron — 出金热钱包（L1 小额自动 / L2 大额人工审批）

每链一对 accountId + 地址，共 16 个：

| 链 | L1 accountId / 地址 | L2 accountId / 地址 |
|---|---|---|
| SOL | `SAFEHERON_HOT_WALLET_ID` / `SAFEHERON_HOT_WALLET_ADDRESS`（9cc1KTds…） | `SAFEHERON_HOT_WALLET_ID_SOL_L2` / `SAFEHERON_HOT_WALLET_ADDRESS_SOL_L2`（GKEfX5Hs…） |
| ETH | `SAFEHERON_HOT_WALLET_ID_ETH` / `SAFEHERON_HOT_WALLET_ADDRESS_ETH`（0xa21EF259…） | `SAFEHERON_HOT_WALLET_ID_ETH_L2` / `SAFEHERON_HOT_WALLET_ADDRESS_ETH_L2`（0x27680fD2…） |
| TRON | `SAFEHERON_HOT_WALLET_ID_TRON` / `SAFEHERON_HOT_WALLET_ADDRESS_TRON`（TQkRYM8j…） | `SAFEHERON_HOT_WALLET_ID_TRON_L2` / `SAFEHERON_HOT_WALLET_ADDRESS_TRON_L2`（TDZa1t6C…） |
| BSC | `SAFEHERON_HOT_WALLET_ID_BSC` / `SAFEHERON_HOT_WALLET_ADDRESS_BSC`（0xa21EF259…，与 ETH 同地址） | `SAFEHERON_HOT_WALLET_ID_BSC_L2` / `SAFEHERON_HOT_WALLET_ADDRESS_BSC_L2`（0x27680fD2…，与 ETH 同地址） |

L1 = Mullet Withdrawal L1（accountsvksn3e0kjmoiyn4p7ec70e9f2c03002），单笔 < 100 USD 自动放行；
L2 = Mullet withdrawal L2（accountsppkr3e0nylhuzv5h7ec70fb53803002），大额走人工审批。

### 7. 链上私钥 / 金库

| Secret | 用途 |
|---|---|
| `MUSD_AUTHORITY_SECRET_KEY` | MUSD mint authority |
| `LB_LD_PRIVATE_KEY` | LB/LD 协议金库签名私钥 |
| `LB_LD_AUTH_ID` | LB/LD 金库授权 ID |
| `SOLANA_FAUCET_PRIVATE_KEY` | Solana gas 水龙头 |
| `ETHEREUM_FAUCET_PRIVATE_KEY` | ETH gas 水龙头 |
| `TRON_SPONSOR_PRIVATE_KEY` | TRON gas 赞助（注意：不能带 0x 前缀） |
| `TRON_OKX_FAUCET_PRIVATE_KEY` | TRON OKX 水龙头 |

### 8. AWS KMS（多签）

| Secret | 用途 |
|---|---|
| `AWS_ACCESS_KEY_ID` | KMS 访问凭证 |
| `AWS_SECRET_ACCESS_KEY` | KMS 访问凭证 |
| `AWS_KMS_KEY_ID` | KMS key（region 走 var `AWS_KMS_REGION=ap-east-1`） |

### 9. Cobo（遗留通道）

| Secret | 用途 |
|---|---|
| `COBO_API_KEY` | Cobo WaaS 2.0 API |
| `COBO_API_SECRET` | 同上 |
| `COBO_WEBHOOK_PUBKEY` | Cobo webhook 验签 |

### 10. 邮件 / 其他

| Secret | 用途 |
|---|---|
| `RESEND_API_KEY` | Resend 发信（Cloudflare Email binding 失败时回退通道） |
| `RESEND_FROM_EMAIL` | Resend 发件人 |
| `WITHDRAWAL_PROVIDER` | 出金通道选择开关 |

## 二、明文 Vars（`wrangler.toml` 顶层 `[vars]`，真实值）

### 基础

| Var | 值 |
|---|---|
| `NODE_ENV` | `production` |

### Privy 标识与 Policy

| Var | 值 | 备注 |
|---|---|---|
| `PRIVY_APP_ID` | `cmbzwhjss024vl80oyqt6ege9` | |
| `SESSION_SIGNER_ID` | `gs9ozd6yembocb9av1h4d3kt` | server-sign-20260319 |
| `WALLET_OWNER_QUORUM_ID` | `jo5r9cjerp19p7qh9f95buu7` | Mullet-Owner |
| `PRIVY_LEGACY_OWNER_QUORUM_IDS` | `fdfl30hvw9b8uybjukk3nawh` | 存量 2400+ 旧钱包 owner |
| `PRIVY_POLICY_ID_TRON` | `an0oj2imfb6bcxdhk9gi3vn9` | mullet-pro-tron-v2 |
| `PRIVY_POLICY_ID_SOLANA` | `icoyyketweqnlpsad1uu1yqj` | mullet-pro-sol-collect-v3 |
| `PRIVY_POLICY_ID_EVM` | `vi0qo6xxzmzbdsy48og2eoy7` | mullet-pro-evm-v2 |
| `PRIVY_POLICY_ID_SOLANA_MUSD` | `tkxpwv569ey5kgr2jbrjcdjb` | mullet-pro-musd-v4 |

### 金库地址

| Var | 值 |
|---|---|
| `LB_LD_SOL_ADDRESS` | `2hUzuY8T1hqFQNHTNysEgRocQMYYA9RzndgFZhSou6p3` |
| `LB_LD_EVM_ADDRESS` | `0x4162940Cf83258C541d1E5f7E736a028B66E0216` |
| `LB_LD_TRON_ADDRESS` | `TFvw1sQhCMHvEsj5SvRijsTLj52xM1GgQ9` |
| `MUSD_WALLET_ADDRESS` | `G3ivnfyvkddJVpEamwBx1BPsZnCyCGCRSgfZoJaQ3oKX`（MUSD Directory） |
| `MUSD_TREASURY_WALLET_ADDRESS` | `G3ivnfyvkddJVpEamwBx1BPsZnCyCGCRSgfZoJaQ3oKX`（MUSD Directory） |
| `SAFEHERON_MUSD_TREASURY_WALLET_ID` | **Secret，禁止入库**；MUSD Directory 的 Safeheron Vault accountKey |
| `MUSD_TREASURY_AUTO_TOPUP_ENABLED` | `false`（迁移、Policy 与小额演练完成后才改 `true`） |

### Gas Wallet（中央储备自动资助）

| Var | 值 |
|---|---|
| `GAS_WALLET_ETH_TARGET_ADDRESS` | `0x1871eaaa7c53194bde15d2948867e86143c8c820` |
| `GAS_WALLET_SOL_TARGET_ADDRESS` | `9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y` |
| `GAS_WALLET_TRX_TARGET_ADDRESS` | `TPLXZfrakRZh6VdqZ2zCcSA4okZGyPmYWj`（TronSave 预存款地址） |
| `GAS_WALLET_ETH_MIN` / `TOPUP` / `TARGET_MIN` | `0.01` / `0.001` / `0.001` |
| `GAS_WALLET_SOL_MIN` / `TOPUP` / `TARGET_MIN` | `0.1` / `0.01` / `0.01` |
| `GAS_WALLET_TRX_MIN` / `TOPUP` / `TARGET_MIN` | `100` / `10` / `10` |
| `GAS_WALLET_AUTO_TOPUP_ENABLED` | `true` |

### 业务开关

| Var | 值 | 含义 |
|---|---|---|
| `DEPOSIT_DIRECT_ENABLED` | `true` | MUSD 铸造总闸，必须开 |
| `DEPOSIT_SWAP_ENABLED` | `false` | Jupiter swap 入金关闭 |
| `DEPOSIT_DEBRIDGE_ENABLED` | `false` | DeBridge 跨链关闭（EVM/TRON 直接到账监控） |
| `MPC_SIGN_PAYOUT_ENABLED` | `true` | 平台发放走自拼交易 + MPC Sign（memo 上链） |
| `MUSD_TREASURY_AUTO_TOPUP_ENABLED` | `false` → 验收后 `true` | Treasury 自动调拨总闸；四个目标还需在管理后台逐一开启 |
| `WITHDRAW_L1_SINGLE_LIMIT_USD` | `100` | 出金分级审批阈值（与 Java withdrawal.threshold 联动） |
| `MULTI_SIGNER_MODE` | `single` | |
| `MULTI_SIGNER_ENABLED` | `privy,kms` | |
| `MAX_SPONSORED_TX_PER_DAY` | `999999` | |
| `TRON_INITIAL_FUNDING` | `40` | 桥接时初始 TRX gas |
| `CATFEE_MIN_TRX` / `CATFEE_TOPUP_TRX` | `10` / `10` | |
| `CATFEE_RECHARGE_ADDRESS` | `TGJwxxTFPeveuAdzduWY7M8LGJjNocuNMr` | CatFee API 实际返回的充值地址（2026-08-13 更新） |

### 端点

| Var | 值 |
|---|---|
| `SAFEHERON_API_BASE_URL` | `https://safeheron-prod.mulletfinance.xyz`（生产机 95.41.55.195 代理出网） |
| `ANKR_WHITELIST_DOMAIN` | `https://api.mulletfinance.xyz`（须与 Ankr 后台 Allowed domains 一致） |
| `COBO_DEFAULT_VAULT_ID` | `2136f674-39ed-4e03-82b1-e6f5ac1b1769`（vault_user） |
| `AWS_KMS_REGION` | `ap-east-1` |

## 三、⚠️ 注释里要求设置、但线上缺失的 Secret（2026-07-29 核对）

| 缺失 Secret | 影响 |
|---|---|
| `LARK_ERROR_WEBHOOK_URL` | **生产错误告警静默不发**（代码未配置时跳过发送，只打 warning） |
| `LARK_POLICY_AUDIT_WEBHOOK_URL` | Privy policy 巡检告警不发（回退错误群，但错误群 URL 也缺失） |
| `CATFEE_RECHARGE_WHITELIST_KEY` | CatFee TRX 自动充值需 Safeheron 白名单 key |
| `SUBGRAPH_AUTH_TOKEN` | Subgraph 鉴权（如仍在用 BSC subgraph） |

## 附：常用命令

```bash
# 线上 secret 名称清单（值读不回）
npx wrangler secret list                       # 生产（顶层）
npx wrangler secret list --env test            # 测试
npx wrangler secret list --env development     # 开发

# 设置/更新
npx wrangler secret put <NAME>                 # 生产
npx wrangler secret put <NAME> --env test      # 测试（secrets 按环境隔离，不继承）
```
