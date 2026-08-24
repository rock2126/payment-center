// ⚠️ 必须保持为第一个 import：在 @solana/web3.js 等库加载前装好 Ankr 域名白名单的 fetch 注入
import { setAnkrWhitelistDomain, setAnkrUsageDb } from './ankr-fetch-patch';
import { installErrorAlertHook, flushPendingErrorAlerts, configureErrorAlert } from './utils/lark-error-alert';
import { timingSafeEqualStr, logAdminAudit, trackDenyAndMaybeEscalate } from './utils/admin-auth';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { prettyJSON } from 'hono/pretty-json';
import { timing } from 'hono/timing';
import { D1Agent } from './mcp/routes';
import { createDBRoutes } from './database/routes';
// Lazy load heavy services to reduce Worker startup time
// import { getUserPositionsCollector } from './services/userPositionsCollector';
// import { neon } from '@neondatabase/serverless';

import { createIndexerRoutes } from './containers';
import { createNeonCommissionRoutes } from './neon/commission-routes';
// import { runIncrementalSync, getIndexerHealth } from './services/substreamsIndexer';
// import { collectVaultHistoricalData } from './services/vaultHistoricalCollector';
import tronWalletRoutes from './routes/tron-wallet';
import tronTransactionRoutes from './routes/tron-transaction';
import solanaWalletRoutes from './routes/solana-wallet';
import solanaWalletBridgeRoutes from './routes/solana-wallet-bridge';
import serverWalletRoutes from './routes/server-wallet';
import privyWebhooksRoutes from './routes/privy-webhooks';
import walletSponsorRoutes from './routes/wallet-sponsor';
import debridgeMonitorRoutes from './routes/debridge-monitor';
import debridgeBridgeRoutes from './routes/debridge-bridge';
import { createCoboRoutes } from './routes/privy-routes';
import { createWebSocketRoutes, WebSocketDO } from './websocket';
import depositMonitorRoutes, { reconcileMonitoredWallets } from './routes/deposit-monitor';
import serverWalletBridgeRoutes from './routes/server-wallet-bridge';
import autoBridgeRoutes, { processPendingBridges, checkBridgeOrderStatus } from './routes/auto-bridge';
import { processTronBridgeTasks } from './cron/tron-bridge-processor';
import { checkFaucetWalletBalances, checkLbLdPoolBalances, checkPlatformWalletHealth, checkTronSaveBalance, checkCatFeeBalance, checkWithdrawalHotWalletBalances, checkMusdWalletBalances, checkSafeheronGasServiceBalance } from './cron/wallet-monitor';
import { checkAndTopUpGasWallet } from './services/safeheron/gas-wallet.service';
import { checkHotWalletWatchAlerts } from './services/hot-wallet-monitor';
import { checkThirdPartyApiUsage, checkDailyGasReconciliation } from './cron/api-usage-monitor';
import { flushAnkrCallVolume } from './utils/api-usage-tracker';
import swapWithdrawalRoutes, { processSwapOrders, processDepositAutoSwaps } from './routes/swap-withdrawal';
import fundFlowRoutes from './routes/fund-flow';
import verifyRoutes from './routes/verify-routes';
import tradePaymentRoutes from './routes/trade-payment';
import depositConfigRoutes from './routes/deposit-config-sync';
import depositAddressRoutes from './routes/deposit-address';
import withdrawConfigRoutes from './routes/withdraw-config';
import musdRoutes from './routes/musd-routes';
import adminFastTasksRoutes from './routes/admin-fast-tasks';
import gatewayRoutes from './routes/gateway';
import safeheronWebhookHandler from './services/safeheron/webhook.handler';
import { resendSafeheronWebhook } from './services/safeheron/resend-webhook';
import * as coboDatabaseSchema from './database/privy-schema';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import kmsRoutes from './routes/kms-routes';
import vaultMlpRoutes from './routes/vault-mlp';
import platformWalletAdminRoutes from './routes/platform-wallet-admin';
import taskLogRoutes from './routes/task-log';
import settlementRoutes from './routes/settlement';
import rebateRoutes from './routes/rebate';
import activityRewardRoutes from './routes/activity-reward';
import { responseWrapper } from './utils/response';
import { D1StateStore } from './services/d1-state-store';
import { runThreeWayReconciliation } from './cron/reconciliation';

export interface Env {
	D1_SAFEHERON_DATABASE?: D1Database;
	stateStore?: D1StateStore;
	HYPERDRIVE?: Hyperdrive;
	NODE_ENV?: string;
	WEBSOCKET_DEPOSIT_AUTH_OPTIONAL?: string;
	// 资金流水接口可选鉴权开关（test/dev 联调用；生产配置会放开隐私边界，勿在生产设置）
	//   'true' = 无 Privy token 时放行到路由层（路由要求显式 accountId），等价 WS 端 WEBSOCKET_DEPOSIT_AUTH_OPTIONAL
	//   未配置 / 非 'true' = 默认强制（无 token 一律 401，隐私不放松）
	FUND_FLOW_AUTH_OPTIONAL?: string;
	// Substreams configuration
	SUBSTREAMS_INDEXER_CONTAINER?: any;
	SUBSTREAMS_ENDPOINT?: string;
	SUBSTREAMS_JWT_TOKEN?: string;
	// Privy Configuration (for TRON Tier 2 support)
	PRIVY_APP_ID?: string;
	PRIVY_APP_SECRET?: string; // Set via: wrangler secret put PRIVY_APP_SECRET
	// Session Signer for server-side wallet access
	SESSION_SIGNER_ID?: string; // Key Quorum ID from Privy Dashboard（= server-sign，日常签名者）
	SESSION_SIGNER_PRIVATE_KEY?: string; // P-256 private key — quorum fdfl30hvw9b8uybjukk3nawh
	// 钱包 Owner（根控制权）的 key quorum ID（如 Mullet-Owner）。配置后新建钱包：
	// owner=该 quorum、additional_signers=[SESSION_SIGNER_ID(server-sign)]；不配置则回退旧行为(owner=server-sign)。
	WALLET_OWNER_QUORUM_ID?: string;
	// 按链转账白名单 policy（创建钱包时挂载 + 巡检核对，见 utils/wallet-policy.ts）。
	// 未配置的链不挂 policy 也不巡检报警（test/dev App 尚未建 policy 时留空）。
	PRIVY_POLICY_ID_TRON?: string;
	PRIVY_POLICY_ID_SOLANA?: string;
	PRIVY_POLICY_ID_SOLANA_MUSD?: string;
	PRIVY_POLICY_ID_EVM?: string;
	// 历史平台钱包 owner quorum（逗号分隔）——巡检把这些 owner 的钱包算平台管理并核对 policy
	PRIVY_LEGACY_OWNER_QUORUM_IDS?: string;
	// 环境分群错误告警 webhook（error-alert.ts；policy 巡检未配独立群时的回退）
	LARK_ERROR_WEBHOOK_URL?: string;
	// Faucet gas 余额巡检告警群覆盖（wallet-monitor.ts checkFaucetWalletBalances/checkPlatformWalletHealth/
	// checkTronSaveBalance/checkCatFeeBalance；未设时用生产默认群）。同时也是 hot-wallet-monitor.ts
	// sendLarkAlert() 复用的同名变量（两处刻意共用同一个 env 键，语义都是"通用运维告警群"）
	LARK_WEBHOOK_URL?: string;
	// 第三方 API 用量/账单告警群覆盖（cron/api-usage-monitor.ts；未设时用生产默认群）
	BILLING_LARK_WEBHOOK_URL?: string;
	// 任务异常/三方对账差异告警群覆盖（services/taskLog.ts markFailed 转人工复核 + cron/reconciliation.ts；未设时用生产默认群）
	TASK_ALERT_WEBHOOK_URL?: string;
	// Privy 钱包策略巡检独立告警群（privy-policy-audit.ts）
	LARK_POLICY_AUDIT_WEBHOOK_URL?: string;
	// 出金热钱包(L1/L2)余额巡检告警群覆盖（wallet-monitor.ts checkWithdrawalHotWalletBalances；未设时用生产默认群）
	WITHDRAW_HOT_LARK_WEBHOOK_URL?: string;
	// 归集(LB/LD/Mullet Collection)余额巡检告警群覆盖（wallet-monitor.ts checkLbLdPoolBalances；未设时用生产默认群）
	LBLD_LARK_WEBHOOK_URL?: string;
	// MUSD 五钱包余额巡检告警群覆盖（wallet-monitor.ts checkMusdWalletBalances；未设时用生产默认群）
	MUSD_WALLET_LARK_WEBHOOK_URL?: string;
	// MUSD 平台钱包原生 SOL gas 告警阈值，默认 0.01 SOL
	MUSD_WALLET_SOL_GAS_MIN?: string;
	// TRON Network Configuration
	TRONGRID_API_KEY?: string;
	ANKR_API_KEY?: string;
	// CoinMarketCap：ETH/BNB/TRX 价格的兜底源（Jupiter/Coinbase 失败时用），见 evm-price.ts / trx-price.ts
	CMC_API_KEY?: string;
	// Ankr 域名白名单：与 Ankr 后台 Allowed domains 一致；Worker fetch 默认不带 Referer/Origin，需手动注入
	ANKR_WHITELIST_DOMAIN?: string;
	// TRON Energy Rental (TronSave —— 备用供应商，见 CATFEE_* / services/energy-rental.ts)
	TRONSAVE_API_KEY?: string; // Set via: wrangler secret put TRONSAVE_API_KEY
	// Cloudflare GraphQL Analytics API（查 Worker 自己的请求量/计费额度，见 api-usage-monitor.ts）
	// Token 权限需要 Account Analytics:Read。Set via: wrangler secret put CLOUDFLARE_API_TOKEN
	CLOUDFLARE_API_TOKEN?: string;
	// Workers 付费计划月包含请求数（超出部分按量计费），默认 1000 万（Workers Paid 标准额度）
	CF_WORKERS_MONTHLY_QUOTA?: string;
	TRONSAVE_API_URL?: string; // Optional override, default https://api.tronsave.io (testnet: https://api-dev.tronsave.io)
	TRONSAVE_MIN_TRX?: string; // TronSave 内部余额告警阈值(TRX), 默认 50
	TRONSAVE_TOPUP_TRX?: string; // TronSave 预付余额不足时默认单次补充量(TRX)
	TRONSAVE_RECHARGE_ADDRESS?: string; // TronSave API 返回的专属充值地址（必须显式固定并双向校验）
	TRONSAVE_RECHARGE_WHITELIST_KEY?: string; // 上述地址对应的已审批 Safeheron 白名单 key
	// TRON Energy Rental (CatFee —— 主用供应商，能量租赁优先走这里，失败自动降级 TronSave)
	CATFEE_API_KEY?: string; // Set via: wrangler secret put CATFEE_API_KEY
	CATFEE_API_SECRET?: string; // Set via: wrangler secret put CATFEE_API_SECRET
	CATFEE_API_URL?: string; // Optional override, default https://api.catfee.io (testnet: https://nile.catfee.io)
	CATFEE_MIN_TRX?: string; // CatFee 内部余额告警阈值(TRX), 默认 20
	CATFEE_TOPUP_TRX?: string; // CatFee 预付余额不足时单次补充量(TRX), 默认 20
	CATFEE_RECHARGE_ADDRESS?: string; // CatFee API 返回的专属 TRX 充值地址（必须显式固定并双向校验）
	CATFEE_RECHARGE_WHITELIST_KEY?: string; // 上述充值地址对应的已审批 Safeheron 白名单 key
	// Safeheron Gas Service（USDT 预付，能量租赁备用通道）余额监控阈值（USD），低于告警
	SAFEHERON_GAS_SERVICE_MIN_USD?: string;
	TRON_ENERGY_FALLBACK_TRX?: string; // 租赁失败时降级发给地址的 TRX 数量, 默认 30
	TRON_BRIDGE_ENERGY?: string;  // 桥接前租赁的能量额度(approve+下单), 默认 200000
	TRON_BRIDGE_MIN_TRX?: string; // 租到能量后只补的少量 TRX(覆盖带宽), 默认 15
	TRX_PRICE_USD?: string;    // Optional TRX/USD estimate for rental cost alerts (default 0.12)
	// TRON Transaction Sponsorship
	TRON_SPONSOR_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_SPONSOR_PRIVATE_KEY (TRON energy/bandwidth sponsorship)
	// Privy-Tron Gas Wallet：平台 Privy 托管的 TRON Gas 钱包（激活用户 Tron 收款钱包 / 补带宽）。
	// 走 Privy server sign（privy.wallets().tron().sendTransaction），授权上下文用 SESSION_SIGNER_PRIVATE_KEY。
	// 未配置时回退 TRON_SPONSOR_PRIVATE_KEY（web3 私钥）直发。
	// ⚠️ 2026-08-14 方案二决策（MULLET-DEC-GAS-001）：TRX 全部存放于 Safeheron，激活 sponsor 改用
	//    Safeheron 钱包 B（激活专用，无白名单以金额限额约束）。PRIVY_TRON_GAS_WALLET_* 保留兼容，
	//    新配置 SAFEHERON_TRON_ACTIVATE_WALLET_* 优先。
	PRIVY_TRON_GAS_WALLET_ID?: string;      // Privy walletId（如 r5sgw5uxpnsh8vdtih2eo7zm）
	PRIVY_TRON_GAS_WALLET_ADDRESS?: string; // 对应 TRON 地址（如 TP9SehFbc5Mdxg7qaVzZ1bjvps5obHYxbA）
	// Safeheron 钱包 B（激活专用）：用户 Tron 收款钱包激活 TRX 的 sponsor（方案二）。
	// 无目标白名单，以单笔/日累计金额上限约束（Safeheron 侧配置）。独立 API Co-Signer 凭证。
	SAFEHERON_TRON_ACTIVATE_WALLET_ID?: string;      // Safeheron accountKey（如 accountslsyl3b8pgjvloubu8198b23459f8001）
	SAFEHERON_TRON_ACTIVATE_WALLET_ADDRESS?: string; // 对应 TRON 地址（如 TU9h9tKEwYZCbtWzkfEi6ztH5FF1envZjv）
	TRON_OKX_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_OKX_FAUCET_PRIVATE_KEY
	TRON_INITIAL_FUNDING?: string; // Initial TRX amount for new wallets
	TRON_BRIDGE_FEE_LIMIT?: string; // Fee limit for TRON bridge transactions (in TRX)
	MAX_SPONSORED_TX_PER_DAY?: string; // Rate limit for sponsored transactions
	PRIVY_GAS_SPONSOR?: string; // Privy 原生 gas sponsorship（归集/结算上链）：默认开启，'false' 关闭回落 faucet
	DEBRIDGE_SLIPPAGE?: string; // deBridge slippage tolerance in percentage (e.g., "3" = 3%)
	// Ethereum Faucet (for new wallet funding)
	ETHEREUM_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY
	ETHEREUM_RPC_URL?: string; // Ethereum RPC endpoint
	ETHEREUM_INITIAL_FUNDING?: string; // Initial ETH amount for new wallets (default: 0.001 ETH)
	BSC_MAINNET_RPC_URL?: string; // BSC Mainnet RPC endpoint
	// Solana Faucet (for new wallet funding)
	SOLANA_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
	SOLANA_INITIAL_FUNDING?: string; // Initial SOL amount for new wallets (default: 0.01 SOL)
	// Privy Webhooks
	PRIVY_WEBHOOK_SIGNING_KEY?: string; // Set via: wrangler secret put PRIVY_WEBHOOK_SIGNING_KEY
	// LB/LD Privy Wallet Configuration (Protocol Vault)
	LB_LD_SOL_ADDRESS?: string;    // LB/LD Solana vault address (Safeheron Mullet Collection)
	MUSD_WALLET_ADDRESS?: string; // MUSD warm-wallet 迁移用地址（hot-wallet-monitor.ts 动态巡检专用，语义因环境而异，勿与下面的 Treasury 变量混用）
	MUSD_TREASURY_WALLET_ADDRESS?: string; // MUSD 总储存库地址（cron/wallet-monitor.ts 五钱包巡检专用；不属于 §3 六大平台钱包，不落库 D1，仅生产配置；test/dev 未配置则跳过该行监控）
	LB_LD_EVM_ADDRESS?: string;    // LB/LD EVM (ETH/BSC) sweep destination
	LB_LD_TRON_ADDRESS?: string;   // LB/LD TRON sweep destination
	LB_LD_AUTH_ID?: string; // LB/LD authorization ID
	LB_LD_PRIVATE_KEY?: string; // Set via: wrangler secret put LB_LD_PRIVATE_KEY
	// 入金通道开关（"true" = 开，"false" 或未设 = 关；默认全部开）
	DEPOSIT_DIRECT_ENABLED?: string;
	DEPOSIT_SWAP_ENABLED?: string;
	DEPOSIT_DEBRIDGE_ENABLED?: string;
	// Cobo WaaS 2.0 Configuration (legacy, being replaced by Safeheron)
	COBO_API_KEY?: string;
	COBO_API_SECRET?: string;
	COBO_WEBHOOK_PUBKEY?: string;
	COBO_ENV?: string;
	// Safeheron Configuration
	SAFEHERON_API_KEY?: string;
	SAFEHERON_RSA_PRIVATE_KEY?: string;          // PEM RSA private key for API request signing
	SAFEHERON_WEBHOOK_RSA_PRIVATE_KEY?: string;  // PEM RSA private key for webhook AES decryption (if different from SAFEHERON_RSA_PRIVATE_KEY)
	SAFEHERON_PLATFORM_PUBLIC_KEY?: string;      // Safeheron platform public key (API request encryption + response verification)
	SAFEHERON_WEBHOOK_PUBLIC_KEY?: string;       // Safeheron webhook signing public key (if different from SAFEHERON_PLATFORM_PUBLIC_KEY)
	SAFEHERON_API_BASE_URL?: string;
	MPC_SIGN_PAYOUT_ENABLED?: string;    // 'true' → changeType=4/6 平台发放走自拼交易+MPC Sign(memo 上链)；9028 未开通自动回落托管转账
	MPC_PAYOUT_INTENT_MAX_AGE_MS?: string; // Co-Signer 1/1 自动审批 intent 最长有效期，默认 24h
	WITHDRAWAL_PROVIDER?: string;        // 'privy' (default) | 'safeheron' — controls Step 2 chain-out in /api/v1/withdraw
	SAFEHERON_HOT_WALLET_ID?: string;
	SAFEHERON_HOT_WALLET_ADDRESS?: string;
	SAFEHERON_HOT_WALLET_ID_TRON?: string;
	SAFEHERON_HOT_WALLET_ADDRESS_TRON?: string;
	SAFEHERON_HOT_WALLET_ID_ETH?: string;
	SAFEHERON_HOT_WALLET_ADDRESS_ETH?: string;
	SAFEHERON_HOT_WALLET_ID_BSC?: string;
	SAFEHERON_HOT_WALLET_ADDRESS_BSC?: string;
	WITHDRAW_HOT_WALLET_MIN_USDC?: string;  // 出金热钱包 USDC/USDT 余额告警阈值，默认 200
	SAFEHERON_WARM_WALLET_ID?: string;
	SAFEHERON_WARM_WALLET_SOLANA_ADDRESS?: string;
	// 平台钱包 Safeheron walletId（DB platform_wallets 未落库时的兜底；§3）
	// 注：sol_collect(归集) 沿用 SAFEHERON_USDC_COLD_WALLET_ID；withdraw_hot(多链出金热钱包) 用 SAFEHERON_HOT_WALLET_ID(*_ETH/_TRON)
	SAFEHERON_USDC_COLD_WALLET_ID?: string;
	SAFEHERON_MUSD_MANAGER_WALLET_ID?: string;
	SAFEHERON_MUSD_LD_WALLET_ID?: string;
	SAFEHERON_MUSD_AGENT_WALLET_ID?: string;
	SAFEHERON_MUSD_ACTIVITY_WALLET_ID?: string;
	SAFEHERON_COSIGNER_PUBLIC_KEY?: string;    // Co-Signer 二进制程序的 RSA 公钥（PEM），用于验证 V3 回调签名
	SAFEHERON_CALLBACK_PRIVATE_KEY?: string;   // 回调服务 RSA 私钥（PEM），用于签名 Co-Signer V3 响应（默认使用 SAFEHERON_RSA_PRIVATE_KEY）
	// ── Safeheron Gas Wallet（中央 ETH/SOL/TRX 储备，自动资助 backend gas 钱包）──
	SAFEHERON_GAS_API_KEY?: string;                    // Gas Wallet 专用 API Key（与主账户隔离）
	SAFEHERON_GAS_RSA_PRIVATE_KEY?: string;             // 己方为该 Key 生成的 RSA 私钥（PEM）
	SAFEHERON_GAS_PLATFORM_PUBLIC_KEY?: string;         // Safeheron 为该 Key 下发的平台公钥（PEM）
	SAFEHERON_GAS_ACCOUNT_KEY?: string;                 // 中央 Gas Wallet 的 Vault accountKey（必须显式设置）
	PROD_SAFEHERON_GAS_ACCOUNT_KEY?: string;            // 生产无中断迁移后的专用 secret；test/dev 仍用标准名
	GAS_WALLET_AUTO_TOPUP_ENABLED?: string;             // 缺省 false；仅显式 'true' 才允许自动补水
	GAS_WALLET_ETH_MIN?: string;
	GAS_WALLET_ETH_TOPUP?: string;
	GAS_WALLET_ETH_TARGET_MIN?: string;
	GAS_WALLET_ETH_TARGET_ADDRESS?: string;
	GAS_WALLET_ETH_TARGET_WHITELIST_KEY?: string;
	GAS_WALLET_SOL_MIN?: string;
	GAS_WALLET_SOL_TOPUP?: string;
	GAS_WALLET_SOL_TARGET_MIN?: string;
	GAS_WALLET_SOL_TARGET_ADDRESS?: string;
	GAS_WALLET_SOL_TARGET_WHITELIST_KEY?: string;
	GAS_WALLET_TRX_MIN?: string;
	GAS_WALLET_TRX_TOPUP?: string;
	GAS_WALLET_TRX_TARGET_MIN?: string;
	GAS_WALLET_TRX_TARGET_ADDRESS?: string;
	GAS_WALLET_TRX_TARGET_WHITELIST_KEY?: string;
	GAS_WALLET_LARK_WEBHOOK_URL?: string; // 独立告警 webhook（未设时复用通用 faucet 告警群）
	GAS_WALLET_READ_API_KEY?: string; // 只读查询中央 Gas Wallet 地址和余额
	// WebSocket Durable Object
	WEBSOCKET_DO?: DurableObjectNamespace;
	// AWS KMS Configuration (for multi-signer support)
	AWS_KMS_REGION?: string; // AWS region (e.g., 'ap-east-1')
	AWS_KMS_KEY_ID?: string; // KMS Key ARN
	AWS_ACCESS_KEY_ID?: string; // Set via: wrangler secret put AWS_ACCESS_KEY_ID
	AWS_SECRET_ACCESS_KEY?: string; // Set via: wrangler secret put AWS_SECRET_ACCESS_KEY
	// Multi-Signer Configuration
	MULTI_SIGNER_MODE?: 'single' | 'multi' | 'threshold'; // Signing mode
	MULTI_SIGNER_THRESHOLD?: string; // Threshold for threshold mode
	MULTI_SIGNER_ENABLED?: string; // Enabled signers: 'privy', 'kms', or 'privy,kms'
	// Admin API Key (管理后台接口鉴权)
	ADMIN_API_KEY?: string; // Set via: wrangler secret put ADMIN_API_KEY
	// 专用金库管理 Key（仅 sweep 类抽资金接口，与通用 ADMIN_API_KEY 隔离，不分发给 Java/docker）
	VAULT_ADMIN_KEY?: string; // Set via: wrangler secret put VAULT_ADMIN_KEY
	// 大额出金审批阈值（USDC，默认 10000，§6.2 可配）
	LARGE_WITHDRAWAL_THRESHOLD_USDC?: string;
	// CORS allowed origins (comma-separated)
	ALLOWED_ORIGINS?: string;
	// 挂载层默认拒绝开关（见下方 PUBLIC_PATHS 附近的说明）
	//   'enforce'（默认）= 无凭证且不在白名单的请求直接 401
	//   'monitor'        = 只告警不拦，用于灰度观察；此期间漏洞仍然敞开，必须限时
	WORKER_DEFAULT_DENY?: 'enforce' | 'monitor';
	// 裸哈希签名端点开关（POST /api/kms/sign、/api/kms/raw-sign、/api/kms/multi-sign）。
	// 默认关闭并返回 404：这几个端点只为人工联调存在，能对任意 32 字节摘要出签，
	// 等于一个签名机。docs/PRIVATE_KEY_SECURITY.md 里的人工流程用到它们时才临时打开。
	KMS_RAW_SIGN_ENABLED?: string;
	// ── 出金审批与制裁筛查（services/withdrawalApproval.ts / riskControl.ts）──
	// 大额出金的双人审批凭证，格式 "operatorId:key,operatorId2:key2"（每人一把，key ≥32 位随机）。
	// 未配置 → POST /withdrawl/approval 返回 503。刻意不复用 ADMIN_API_KEY：
	// 同一把 key 既发起又审批的话，"双人审批"只是账面上的两栏，不是独立控制。
	ADMIN_OPERATOR_KEYS?: string;
	// 制裁/高风险地址名单（逗号分隔）。未配置时按 RISK_SCREENING_MODE 处理。
	// 字面量 'none' = 明确声明"名单为空但已配置"，用于确实不需要筛查的环境。
	HIGH_RISK_ADDRESSES?: string;
	// 'enforce'（默认）= 名单未配置时拒绝出金；'warn' = 放行但每次告警。
	// 之前的实现是一个永远为空的 Set，等于筛查函数处处空转 —— 这个开关是为了让
	// "没配名单"这件事必须被显式决策，而不是默默地什么都不拦。
	RISK_SCREENING_MODE?: 'enforce' | 'warn';
	// 'true'（默认）= 出金目标地址不在 Safeheron 白名单时走双人审批，
	// 而不是静默用 ONE_TIME_ADDRESS 直接打出去。
	WITHDRAW_REQUIRE_WHITELIST?: string;
	// 钱包归属校验的逃生阀（utils/wallet-ownership.ts）。默认 'enforce'。
	//   'monitor' 只放宽「查不到归属映射」这一种情况（存量数据缺口：由 /api/v1/wallet/create
	//   预建钱包的账户结构上没有 Privy DID，因而没人给它写过映射），放行并打 console.error
	//   便于量化影响面。「该 DID 明确绑着另一个账户」（真攻击）与 KV 不可用永远拦死。
	//   仅用于部署事故止损，必须限时 —— 此模式下对应请求的 IDOR 防护不生效。
	WALLET_OWNERSHIP_ENFORCE?: 'enforce' | 'monitor';
	// MXLP 金库写操作总闸（subscribe/redeem 的 build-tx 与 confirm/cancel）。
	// 默认关闭：链上程序刚改了账户布局与指令签名，而后端当前指向的 program id
	// （8KYGPUeMKA8…）部署的**不是**这份源码，合约 OWNER 与后端签名钱包也不一致，
	// 且没有任何指令给赎回付款用的 usdc-pool PDA 打钱。三处漂移对齐并重新部署后再开。
	VAULT_MLP_ENABLED?: string;
	// Java trade service auth key (set via: wrangler secret put TRADE_SERVICE_API_KEY)
	TRADE_SERVICE_API_KEY?: string;
	// Java trade-core callback（Safeheron 出金完成后主动推送真实 txHash）
	JAVA_CALLBACK_BASE_URL?: string;  // e.g. https://trade-core.internal
	JAVA_CALLBACK_SECRET?: string;    // X-Api-Key 发送给 Java 的鉴权 secret
	INTERNAL_API_KEY?: string;    // LiFi integrator API keys (comma-separated JSON array of {name,apiKey} objects)
    // Set via: wrangler secret put LIFI_API_KEYS
    LIFI_API_KEYS?: string;
    // ⚠️  MUSD_AUTHORITY_SECRET_KEY — 此 key 对应的地址【不是】链上实际的 mint authority。
    //     链上 mint authority = 8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y（由团队 Ledger/多签持有）。
    //     当前架构不需要此 key：入金/出金均通过温钱包 SPL Transfer 完成，不铸造也不销毁 MUSD。
    //     仅在需要链上新铸 MUSD 时（一次性、紧急补仓）才需要实际 mint authority 私钥，
    //     那种情况应由 Ledger 离线签名，不通过 Worker。
    MUSD_AUTHORITY_SECRET_KEY?: string; // 预留字段，当前流程不使用
    // MUSD 温钱包（持有预铸备付金，用于入金 SPL Transfer / 出金回流）
    // 地址: C51jNvn7Cv2EH924S7fKLcW5ECsTEZn1Kt9F9MtGgLWX
    MUSD_WARM_VAULT_KEY?: string;              // base58 或 JSON byte数组，温钱包 Keypair；未设时回落到 MUSD_AUTHORITY_SECRET_KEY
    MUSD_WARM_VAULT_SOLANA_ADDRESS?: string;   // 温钱包 Solana 地址（可选，未设时从 MUSD_WARM_VAULT_KEY 派生）
    // ── 邮件发送 ──────────────────────────────────────────────────────────
    // Cloudflare Email Sending binding（见 wrangler.toml 的 [[send_email]]）。
    // 用 binding 而不是 REST API：Worker 内不需要持有任何 API token。
    // ⚠️ 发件域名必须先接入（代码侧做不了，需控制台或带 zone 权限的 token）：
    //      npx wrangler email sending enable mulletfinance.xyz
    //    未接入时 send() 抛 E_SENDER_NOT_VERIFIED，services/email.ts 会回退 Resend 并告警。
    EMAIL?: SendEmail;
    // 'cloudflare'（默认）| 'resend' —— 显式指定主链路，便于灰度与回滚
    EMAIL_PROVIDER?: 'cloudflare' | 'resend';
    // 发件人地址；必须与 [[send_email]].allowed_sender_addresses 一致
    OTP_FROM_EMAIL?: string;
    // Resend email service（回退链路；set via: wrangler secret put RESEND_API_KEY）
    RESEND_API_KEY?: string;
    // OTP 发件人地址（默认 noreply@yourdomain.com）
    RESEND_FROM_EMAIL?: string;
}

// Export Durable Objects for wrangler
export { D1Agent } from './mcp/routes';
export { SubstreamsIndexerContainer } from './containers';
export { WebSocketDO } from './websocket';

// 全局 console.error → Lark 告警（patch 一次即可覆盖后面所有 console.error 调用点）
installErrorAlertHook();

// Create main Hono app
const app = new Hono<{ Bindings: Env }>();

// Global middleware
// Attach the D1-backed application state store to every request.
app.use('*', async (c, next) => {
	if (c.env.D1_SAFEHERON_DATABASE) {
		(c.env as any).stateStore = new D1StateStore(c.env.D1_SAFEHERON_DATABASE);
	}
	await next();
});
app.use('*', logger());
app.use('*', timing());
app.use('*', prettyJSON());
app.use('*', cors({
	origin: (origin, c) => {
		const allowedRaw = c.env.ALLOWED_ORIGINS;
		// fail-closed：未配置 ALLOWED_ORIGINS 时拒绝所有跨域请求，只有显式设为 '*' 才放开
		if (!allowedRaw) return null;
		if (allowedRaw === '*') return origin || null;
		const allowed = allowedRaw.split(',').map((o: string) => o.trim());
		return allowed.includes(origin) ? origin : null;
	},
	allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-Operator-Token', 'X-Idempotency-Key'],
	allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
}));
// 安全响应头
 app.use('*', async (c, next) => {
	await next();
	c.header('X-Content-Type-Options', 'nosniff');
	c.header('X-Frame-Options', 'DENY');
	c.header('X-XSS-Protection', '0');
	c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
	c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
});
// 统一响应格式包装：所有 JSON 响应自动转为 { success, code, msg, data }
app.use('*', responseWrapper);

// ────────────────────────────────────────────────────────────────────────────
// 挂载层默认拒绝（2026-07-26 安全审计后新增）
//
// 背景：审计发现 14 个能动钱或触发链上操作的端点完全没有鉴权，根因不是某一处写漏，
// 而是「加不加中间件全凭自觉」——`app.route()` 时忘了套鉴权，端点就直接对公网裸奔
// （典型：/api/fund-flow 返回任意用户余额、/api/auto-bridge/process 匿名触发跨链、
// /api/solana-wallet/memo 用平台密钥代任意钱包签名）。
//
// 这一层把默认值反过来：**没有任何凭证的请求，只能访问显式列在 PUBLIC_PATHS 里的路径**。
// 新增路由默认需要凭证，忘记加中间件不再等于对外开放。
//
// 边界说明（重要，别误解这层的作用）：
//   · 它只判断「有没有带凭证」，不判断凭证对不对 —— 校验仍由各路由自己做。
//   · 它只**增加**一道门，白名单里的路径不会因此绕过路由自身的鉴权。
//     所以白名单可以放宽，代价只是那条路径退回到改造前的状态，不会更差。
//   · Provider webhook 靠签名而不是请求头凭证鉴权，必须放行，否则回调全断。
// ────────────────────────────────────────────────────────────────────────────

// ⚠️ 精确匹配与前缀匹配**必须分成两个数组**，不要再用「以 '/' 结尾就当前缀」这种推断。
//    第一版就是那么写的，而根路径 '/' 也以 '/' 结尾 → path.startsWith('/') 对任何路径都成立
//    → 整层默认拒绝变成空操作，且类型检查和静态审查都看不出来。
//    test/workers/default-deny.spec.ts 用真实请求覆盖了这个行为，别删那个测试。

/** 无凭证也允许访问的路径 —— **全等**匹配。 */
const PUBLIC_EXACT: readonly string[] = [
	// 健康检查 / 根
	'/',
	'/health',
	'/api/sync/status',

	// 公开链上数据：handler 自己就注明「公开接口（链上数据），无需认证」
	// （solana-wallet.ts 的 ?address= 分支），前端 depositService.getSolanaBalance 匿名调用。
	'/api/solana-wallet/balance',

	// 出金验证的两个公开辅助接口（verify-routes.ts 文件头标注为 [公开]）：
	// 前者返回待签名的消息模板，后者查令牌是否仍有效，都不读也不写用户资产。
	'/api/verify/withdraw-message',
	'/api/verify/check-token',

	// Provider 回调：鉴权手段是签名（Privy svix HMAC / Safeheron RSA），不带请求头凭证。
	// 这些 handler 内部都是 fail-closed 的（签名密钥未配置直接 503/拒绝），见审计报告。

	// WebSocket 升级（鉴权在 Durable Object 内部）

	// 出入金链/币种配置：公开配置，前端未登录时也要展示
	'/api/deposit/supportedChains',
	'/api/deposit/supportedTokens',
	'/api/withdraw/supportedChains',
	'/api/withdraw/supportedTokens',

	// 纯计算类报价/费用预估：不读任何用户数据
	'/api/fund-flow/withdraw-estimate',
	'/api/fund-flow/deposit-estimate',
	'/api/swap/quote',
	'/api/swap/build-tx',
	'/api/solana-wallet-bridge/quote',
	'/api/debridge-bridge/chains',
	'/api/musd/config',
	'/api/vault-mlp/info',
	'/api/vault-mlp/historical',
	'/api/vault-mlp/subscribe/quote',
	'/api/vault-mlp/subscribe/build-tx',
	'/api/vault-mlp/redeem/quote',
	'/api/vault-mlp/redeem/build-tx',

	// 按不可枚举订单号查状态（id 由服务端生成，前端轮询用）
];

/**
 * 无凭证也允许访问的**前缀**（必须以 '/' 结尾，且不得是根路径 '/'）。
 * 根路径若出现在这里会匹配所有路径，等于关掉整层门禁 —— 下面有运行时断言兜住。
 */
const PUBLIC_PREFIX: readonly string[] = [
	'/webhooks/',
	'/webhook/safeheron/',
	'/ws/',
	'/api/swap/order/',
	'/api/debridge-bridge/status/',
	'/api/debridge-monitor/status/',
	'/api/server-wallet-bridge/status/',
];

// 启动即校验：前缀表里出现根路径 '/' 会让默认拒绝层失效，宁可启动失败也不要静默放开。
for (const pfx of PUBLIC_PREFIX) {
	if (pfx === '/' || !pfx.endsWith('/')) {
		throw new Error(`[default-deny] PUBLIC_PREFIX 配置非法: ${JSON.stringify(pfx)}（必须以 '/' 结尾且不能是根路径）`);
	}
}

/** 判断请求是否携带了任何一种凭证材料（不校验其正确性）。 */
function hasAnyCredential(c: any): boolean {
	return Boolean(
		c.req.header('Authorization') ||
		c.req.header('X-API-Key') ||
		c.req.header('X-Admin-Key') ||
		c.req.header('X-Vault-Key') ||
		c.req.header('X-Operator-Key') ||
		// 前端 Privy 登录后只带 privy-token 头（无 Authorization）时也属「带了凭证」，
		// 放行到路由层由 PrivyClient.verifyAuthToken 做真正校验，不让默认拒绝层误拦。
		c.req.header('privy-token'),
	);
}

function isPublicPath(path: string): boolean {
	if (PUBLIC_EXACT.includes(path)) return true;
	for (const pfx of PUBLIC_PREFIX) {
		if (path.startsWith(pfx)) return true;
	}
	return false;
}

/**
 * 可选鉴权路径：test/dev 显式开 FUND_FLOW_AUTH_OPTIONAL=true 时，fund-flow 的
 * 用户接口（history/summary/detail）放行到路由层——路由会在无 token 时要求显式
 * accountId 并校验，不会绕过路由自身鉴权。生产不配置该开关 → 与普通路径一样
 * 必须在默认拒绝层带凭证/走白名单，隐私边界不变。
 */
function isFundFlowOptionalPublic(c: any): boolean {
	if (String(c.env.FUND_FLOW_AUTH_OPTIONAL ?? '').trim().toLowerCase() !== 'true') return false;
	if (!c.req.path.startsWith('/api/fund-flow/')) return false;
	// 费用预估本来就是公开的（在 PUBLIC_EXACT 里），不需要走这层兜底
	if (c.req.path.endsWith('/withdraw-estimate') || c.req.path.endsWith('/deposit-estimate')) return false;
	return true;
}

app.use('*', async (c, next) => {
	// CORS 预检不带凭证，必须放行，否则所有跨域请求在预检就挂了
	if (c.req.method === 'OPTIONS') return next();
	if (isPublicPath(c.req.path)) return next();
	if (isFundFlowOptionalPublic(c)) return next();
	if (hasAnyCredential(c)) return next();

	// 'monitor' = 只告警不拦（用于灰度观察真实公开路径集合；此期间漏洞仍然敞开，必须限时）
	const mode = (c.env.WORKER_DEFAULT_DENY ?? 'enforce').trim().toLowerCase();
	const ip = c.req.header('CF-Connecting-IP') ?? '-';
	const line =
		`[default-deny] ${mode === 'monitor' ? 'WOULD BLOCK' : 'BLOCKED'} ` +
		`${c.req.method} ${c.req.path} ip=${ip}`;

	// 单条 default-deny 拦截（爬虫/扫描器探测 favicon、主题等静态路径）是背景噪音，
	// 走 console.error 会让全局 Lark 告警 hook 每条都发一条，且行内含路径+IP 导致 dedup 失效 → 刷屏。
	// 这里降级为 console.warn（只落 tail 日志，不触发 Lark），系统性扫描交由 trackDenyAndMaybeEscalate
	// （同 IP 窗口内命中 ≥5 个不同路径才升级告警一次）兜底，与 admin-auth 的 deny 处理口径一致。
	console.warn(line);
	c.executionCtx?.waitUntil?.(trackDenyAndMaybeEscalate(ip, c.req.path, c.env.D1_SAFEHERON_DATABASE));

	if (mode === 'monitor') {
		return next();
	}
	return c.json(
		{ success: false, code: 401, msg: 'Authentication required' },
		401,
	);
});

/**
 * 错误回显脱敏：生产环境只给一个可对账的 traceId，不回显 provider/DB 的原始报错。
 * 这些管理端点虽然已有 ADMIN_API_KEY 把守，但报错里常带上游 URL、账户 key、表结构，
 * 一旦 key 泄漏（本仓库发生过）这些就是攻击者的第二段情报。堆栈一律不回显。
 */
const safeErr = (c: any, error: any) => {
	const ray = c.req.header('cf-ray') ?? '-';
	console.error(`[api-error ray=${ray}] ${c.req.method} ${c.req.path}:`, error);
	const isProd = (c.env.NODE_ENV ?? 'production') === 'production';
	return isProd
		? { error: 'Internal Server Error', traceId: ray }
		: { error: String(error?.message ?? error), traceId: ray };
};

// Admin 路由鉴权中间件
const requireAdminAuth = async (c: any, next: any) => {
	const requiredKey = c.env.ADMIN_API_KEY;
	if (!requiredKey) {
		return c.json({ error: 'Admin API not available (ADMIN_API_KEY not configured)' }, 503);
	}
	const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
	const ok = timingSafeEqualStr(provided, requiredKey);
	await logAdminAudit(
		{ method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
		provided, ok ? 'allow' : 'deny',
	);
	if (!ok) {
		return c.json({ error: 'Unauthorized' }, 401);
	}
	return next();
};

const requireGasWalletReadAuth = async (c: any, next: any) => {
	const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
	const ok = timingSafeEqualStr(provided, c.env.GAS_WALLET_READ_API_KEY)
		|| timingSafeEqualStr(provided, c.env.ADMIN_API_KEY);
	await logAdminAudit(
		{ method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
		provided, ok ? 'allow' : 'deny',
	);
	if (!ok) return c.json({ error: 'Unauthorized' }, 401);
	return next();
};

// Root endpoint
app.get('/', (c) => {
	return c.json({
		status: 'ok',
		timestamp: new Date().toISOString(),
	});
});

// Health check endpoint  
app.get('/health', (c) => {
	return c.json({
		status: 'ok',
		timestamp: new Date().toISOString(),
	});
});

// 获取 Cloudflare Workers 出站 IP（用于配置 Cobo 白名单）— 需 Admin 鉴权
app.get('/api/my-ip', requireAdminAuth, async (c) => {
	try {
		const response = await fetch('https://api.ipify.org?format=json');
		const data = await response.json() as { ip: string };
		return c.json({
			workerOutboundIp: data.ip,
			message: 'Add this IP to Cobo API whitelist',
			coboPortal: 'https://portal.cobo.com → Developer → API Keys → IP Whitelist'
		});
	} catch (error: any) {
		return c.json(safeErr(c, error), 500);
	}
});


// Mount sub-routes
app.route('/mcp', createDBRoutes());
app.route('/api/neon', createNeonCommissionRoutes());
app.route('/api/tron-wallet', tronWalletRoutes); // TRON wallet creation (Privy Tier 2)
app.route('/api/tron-transaction', tronTransactionRoutes); // TRON transaction signing (Privy Tier 2)
app.route('/api/solana-wallet', solanaWalletRoutes); // Solana wallet - server-side custodial with social login
app.route('/api/solana-wallet-bridge', solanaWalletBridgeRoutes); // Solana wallet cross-chain bridge (Privy Server Wallet)
app.route('/api/server-wallet', serverWalletRoutes); // Generic server wallet for EVM chains (ethereum, arbitrum, bsc, etc.)
app.route('/webhooks', privyWebhooksRoutes); // Privy webhooks handler (event logging)
app.route('/api/wallet-sponsor', walletSponsorRoutes); // On-demand wallet sponsorship (gas funding)

app.route('/api/debridge-monitor', debridgeMonitorRoutes); // DeBridge order monitoring and auto-recharge
app.route('/api/debridge-bridge', debridgeBridgeRoutes); // DeBridge cross-chain bridging (consolidation & withdrawal)
app.route('/api/deposit-monitor', depositMonitorRoutes); // Multi-chain deposit monitoring
app.route('/api/server-wallet-bridge', serverWalletBridgeRoutes); // Server Wallet bridge to Solana
app.route('/api/auto-bridge', autoBridgeRoutes); // Auto bridge service (cron triggered)
app.route('/api/v1', createCoboRoutes()); // Cobo WaaS 2.0 charging/withdrawal system
app.route('/api/kms', kmsRoutes); // AWS KMS signing (multi-signer support)
app.route('/api/swap', swapWithdrawalRoutes); // Swap deposit/withdrawal (Solana non-USDC ↔ USDC)
app.route('/api/fund-flow', fundFlowRoutes); // 统一资金流水 API
app.route('/api/vault-mlp', vaultMlpRoutes); // MLP 金库 API（TVL、价格、申购、赎回、积分）
app.route('/api/verify', verifyRoutes); // 出金安全验证 (OTP / wallet-sign)
app.route('/api/trade-payment/paymentApi', tradePaymentRoutes); // 管理后台出入金 API
app.route('/api/deposit-config', depositConfigRoutes); // 出入金币种配置同步（trade-solana 定时推送）
app.route('/api/deposit', depositAddressRoutes); // 存款地址 & 支持链/币种配置
app.route('/api/withdraw', withdrawConfigRoutes); // 出金链 & 币种配置（独立于入金）
app.route('/api/musd', musdRoutes); // MUSD 铸造/销毁 & 紧急暂停管理
app.route('/api/admin/fast-tasks', adminFastTasksRoutes); // 每 5 分钟 cron 任务集合的高频触发接口（供 trade-solana 按秒级节奏调用）
// 温钱包 MUSD 管理（warm-mint / warm-burn）— 额外加一层 requireAdminAuth 中间件
const adminMusdApp = new Hono<{ Bindings: Env }>();
adminMusdApp.use('*', requireAdminAuth);
adminMusdApp.route('/', musdRoutes);
app.route('/admin/musd', adminMusdApp);
app.route('/api/v1/gateway', gatewayRoutes); // 第三方合作伙伴出入金 API
app.route('/api/settlement', settlementRoutes); // 交易平仓结算（§4.4，Java 交易服务调用）
app.route('/api/rebate', rebateRoutes); // 代理商返佣批量发放（§4.6）
app.route('/api/activity-reward', activityRewardRoutes); // 平台活动奖励发放（§4.7）
// 六大平台钱包初始化与监控（§3 / §7.1）— 加 requireAdminAuth
const platformWalletApp = new Hono<{ Bindings: Env }>();
platformWalletApp.use('*', requireAdminAuth);
platformWalletApp.route('/', platformWalletAdminRoutes);
app.route('/admin/platform-wallets', platformWalletApp);
// 任务日志溯源（§7.7）— Admin 鉴权
const taskLogApp = new Hono<{ Bindings: Env }>();
taskLogApp.use('*', requireAdminAuth);
taskLogApp.route('/', taskLogRoutes);
app.route('/admin/task-log', taskLogApp);
app.route('/webhook/safeheron', safeheronWebhookHandler); // Safeheron 交易回调 & Co-Signer

/**
 * POST /api/admin/email/test — 发信链路诊断（Admin only）
 *
 * 为什么需要它：Cloudflare Email 的「域名已接入」在控制台上看是绿的，但真正会不会
 * 送达取决于两件控制台不告诉你的事 ——（1）send() 是否被接受（E_SENDER_NOT_VERIFIED 等），
 * （2）收件方按 DMARC 校验是否通过。第 (1) 步这个接口能测；第 (2) 步只能靠收信人
 * 看邮件头里的 Authentication-Results，所以响应里会带 messageId 便于对照。
 *
 * ⚠️ 这是发信端点，天然是垃圾邮件载体，所以：
 *   - 必须 Admin 鉴权（挂在 requireAdminAuth 后面）
 *   - 发件人由 wrangler.toml 的 [[send_email]].allowed_sender_addresses 钉死，body 改不了
 *   - 只接受单个收件人，且必须是真实可收信地址（假地址硬退会伤发信信誉）
 */
app.post('/api/admin/email/test', requireAdminAuth, async (c) => {
	try {
		const body = await c.req.json<{ to?: string; subject?: string }>().catch(() => ({} as any));
		const to = String(body.to ?? '').trim();
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) {
			return c.json({ ok: false, error: 'to 必须是一个合法且真实可收信的邮箱地址' }, 400);
		}

		const { sendTransactionalEmail, EmailUnavailableError } = await import('./services/email');
		const stamp = new Date().toISOString();
		try {
			const res = await sendTransactionalEmail(c.env, {
				to,
				subject: body.subject?.trim() || `【Mullet】发信链路诊断 ${stamp}`,
				html:
					'<div style="font-family:sans-serif;max-width:480px">' +
					'<h3>发信链路诊断</h3>' +
					`<p>这是一封由 Mullet backend 发出的诊断邮件（${stamp}）。</p>` +
					'<p>请在邮件客户端里查看「显示原始邮件 / Show original」，' +
					'确认 <code>Authentication-Results</code> 里 spf / dkim / dmarc 三项的结果。</p>' +
					'</div>',
				text:
					`发信链路诊断（${stamp}）\n\n` +
					'请查看原始邮件头的 Authentication-Results，确认 spf / dkim / dmarc 结果。',
			});
			return c.json({
				ok: true,
				data: {
					provider: res.provider,        // cloudflare | resend
					viaFallback: res.viaFallback,  // true = 主链路失败后回退投递的
					messageId: res.messageId ?? null,
					sentAt: stamp,
					note: 'send() 已被接受，不代表已送达。请到收件箱确认，并检查邮件头的 Authentication-Results（DMARC 当前是 p=reject，对齐失败会被直接拒收且你看不到退信）。',
				},
			});
		} catch (e: any) {
			const unavailable = e instanceof EmailUnavailableError;
			return c.json({
				ok: false,
				error: e?.message ?? String(e),
				// Cloudflare binding 的错误码（E_SENDER_NOT_VERIFIED / E_RATE_LIMIT_EXCEEDED …）
				code: e?.code ?? null,
				detail: unavailable ? (e as any).detail ?? null : null,
			}, unavailable ? 503 : 502);
		}
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

// Safeheron API 连通性测试（Admin only）
app.get('/api/safeheron/test', requireAdminAuth, async (c) => {
	try {
		const { createWalletService } = await import('./services/safeheron/wallet.service');
		const walletService = createWalletService(c.env as any);
		const result = await walletService.listWallets();
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

// Safeheron 直连测试端点（Admin only）
app.get('/api/safeheron/ping', requireAdminAuth, async (c) => {
	try {
		const { createSafeheronClient } = await import('./services/safeheron/client');
		const client = createSafeheronClient(c.env as any);
		const result = await client.post('/v1/account/list', { pageNumber: 1, pageSize: 5 }) as any;
		return c.json({ ok: true, endpoint: '/v1/account/list', data: result });
	} catch (error: any) {
		return c.json({ ok: false, endpoint: '/v1/account/list', ...safeErr(c, error) }, 500);
	}
});

app.get('/api/safeheron/wallets', requireAdminAuth, async (c) => {
	try {
		const { createSafeheronClient } = await import('./services/safeheron/client');
		const client = createSafeheronClient(c.env as any);
		const result = await client.post('/v1/account/list', { pageNumber: 1, pageSize: 20 }) as any;
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});
app.post('/api/safeheron/resend-webhook', requireAdminAuth, async (c) => {
	try {
		const input = await c.req.json<{
			txKey?: unknown;
			category?: unknown;
			startTime?: unknown;
			endTime?: unknown;
		}>();
		const result = await resendSafeheronWebhook(c.env, input);
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		const status = error instanceof TypeError ? 400 : 500;
		return c.json({ ok: false, ...safeErr(c, error) }, status as any);
	}
});

app.get('/api/safeheron/transactions', requireAdminAuth, async (c) => {
	try {
		const { createSafeheronClient } = await import('./services/safeheron/client');
		const client = createSafeheronClient(c.env as any);
		const result = await client.post('/v1/transactions/list', { pageNumber: 1, pageSize: 10 }) as any;
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

app.get('/api/safeheron/gas-wallet/whitelists', requireGasWalletReadAuth, async (c) => {
	try {
		const { getGasWalletTargetWhitelists } = await import('./services/safeheron/gas-wallet.service');
		return c.json({ ok: true, data: await getGasWalletTargetWhitelists(c.env as any) });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

// Safeheron Gas Wallet：账户发现 + 余额（专用只读 Key 或 Admin Key）
app.get('/api/safeheron/gas-wallet', requireGasWalletReadAuth, async (c) => {
	try {
		const { discoverGasWalletAccountKey, getGasWalletBalances } = await import('./services/safeheron/gas-wallet.service');
		const accountKey = await discoverGasWalletAccountKey(c.env as any);
		const balances = await getGasWalletBalances(c.env as any, accountKey);
		return c.json({ ok: true, data: { accountKey, balances } });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

// Safeheron Gas Wallet：手动触发一次监控/补水检查（Admin only，用于联调测试）
app.post('/api/safeheron/gas-wallet/check', requireAdminAuth, async (c) => {
	try {
		const { checkAndTopUpGasWallet } = await import('./services/safeheron/gas-wallet.service');
		const result = await checkAndTopUpGasWallet(c.env as any);
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

// ⛔ Debug：用 Privy-Tron Gas Wallet 转 TRX 到指定地址（Admin only，联调用）
// 2026-08-14 方案二（MULLET-DEC-GAS-001）已废弃 Privy-Tron Gas Wallet，此端点注释保留。
// POST /api/safeheron/privy-tron-transfer  body: { toAddress: string, amountTrx?: number, purpose?: string }
// app.post('/api/safeheron/privy-tron-transfer', requireAdminAuth, async (c) => {
// 	try {
// 		const body = await c.req.json<{ toAddress?: string; amountTrx?: number; purpose?: string }>();
// 		const toAddress = body.toAddress?.trim();
// 		if (!toAddress) return c.json({ ok: false, error: 'toAddress is required' }, 400);
// 		const amountTrx = body.amountTrx ?? 1.2; // 默认 1.2 TRX激活
// 		const envAny = c.env as any;
// 		const privyWalletId = envAny.PRIVY_TRON_GAS_WALLET_ID as string | undefined;
// 		const privyWalletAddr = envAny.PRIVY_TRON_GAS_WALLET_ADDRESS as string | undefined;
// 		if (!privyWalletId || !privyWalletAddr) {
// 			return c.json({ ok: false, error: 'PRIVY_TRON_GAS_WALLET_ID/ADDRESS 未配置' }, 400);
// 		}
// 		const { PrivyClient } = await import('@privy-io/node');
// 		const privy = new PrivyClient({
// 			appId: c.env.PRIVY_APP_ID || '',
// 			appSecret: c.env.PRIVY_APP_SECRET || '',
// 		});
// 		const rawAuthKey = c.env.SESSION_SIGNER_PRIVATE_KEY || '';
// 		if (!rawAuthKey) return c.json({ ok: false, error: 'SESSION_SIGNER_PRIVATE_KEY 未配置' }, 400);
// 		const auth = {
// 			authorization_private_keys: [
// 				rawAuthKey.startsWith('wallet-auth:') ? rawAuthKey.substring('wallet-auth:'.length) : rawAuthKey,
// 			],
// 		};
// 		const tronBase58ToHex41 = (addr: string) => {
// 			const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
// 			let n = 0n;
// 			for (const ch of addr) {
// 				const i = ALPHA.indexOf(ch);
// 				if (i < 0) throw new Error(`Invalid TRON base58 char: ${ch}`);
// 				n = n * 58n + BigInt(i);
// 			}
// 			return `41${n.toString(16).padStart(50, '0').slice(2, 42)}`;
// 		};
// 		const resp = await privy.wallets().tron().sendTransaction(privyWalletId, {
// 			caip2: 'tron:mainnet',
// 			params: {
// 				raw_data: {
// 					contract: [{
// 						type: 'TransferContract',
// 						owner_address: tronBase58ToHex41(privyWalletAddr),
// 						to_address: tronBase58ToHex41(toAddress),
// 						amount: Math.round(amountTrx * 1_000_000),
// 					}],
// 				},
// 			},
// 			authorization_context: auth,
// 		});
// 		const txHash = (resp as any)?.hash || '';
// 		console.log(`[Debug:PrivyTronTransfer] ${amountTrx} TRX from ${privyWalletAddr} to ${toAddress} tx=${txHash}`);
// 		return c.json({ ok: true, data: { from: privyWalletAddr, to: toAddress, amountTrx, txHash, raw: resp } });
// 	} catch (error: any) {
// 		console.error('[Debug:PrivyTronTransfer] failed:', error?.message ?? error);
// 		return c.json({ ok: false, ...safeErr(c, error) }, 500);
// 	}
// });

// 手动触发轮询器（Admin only）
app.post('/api/safeheron/poll', requireAdminAuth, async (c) => {
	try {
		const { pollPendingSafeheronTxs } = await import('./cron/safeheron-tx-poller');
		const result = await pollPendingSafeheronTxs(c.env as any);
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

// 查询 Safeheron 支持的所有 coin keys（Admin only）
app.get('/api/safeheron/account-coins', requireAdminAuth, async (c) => {
	try {
		const accountKey = c.req.query('accountKey');
		if (!accountKey) return c.json({ ok: false, error: 'accountKey required' }, 400);
		const { createWalletService } = await import('./services/safeheron/wallet.service');
		const svc = createWalletService(c.env as any);
		const balances = await svc.getBalances(accountKey);
		return c.json({ ok: true, accountKey, data: balances });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

app.get('/api/safeheron/coins', requireAdminAuth, async (c) => {
	try {
		const { createSafeheronClient } = await import('./services/safeheron/client');
		const client = createSafeheronClient(c.env as any);
		const result = await client.post('/v1/coin/list', {}) as any;
		const coins = Array.isArray(result) ? result : (result?.content ?? result);
		const q = c.req.query('q')?.toUpperCase();
		const filtered = (coins ?? []).filter((c: any) => {
			const k = (c.coinKey || '').toUpperCase();
			const n = (c.coinFullName || '').toUpperCase();
			if (q) return k.includes(q) || n.includes(q);
			return true;
		}).slice(0, 200);
		return c.json({ ok: true, total: (coins ?? []).length, returned: filtered.length, data: filtered });
	} catch (error: any) {
		return c.json({ ok: false, ...safeErr(c, error) }, 500);
	}
});

// WebSocket routes
app.route('/ws', createWebSocketRoutes());

// Mount indexer routes (Durable Object container control)
app.route('/indexer', createIndexerRoutes());

// Substreams sync API
app.get('/api/sync/status', async (c) => {
	const { getIndexerHealth } = await import('./services/substreamsIndexer');
	const health = await getIndexerHealth(c.env);
	return c.json(health);
});

app.post('/api/sync/trigger', requireAdminAuth, async (c) => {
	try {
		const { runIncrementalSync } = await import('./services/substreamsIndexer');
		const stats = await runIncrementalSync(c.env);
		return c.json({
			success: true,
			stats
		});
	} catch (error: any) {
		return c.json({
			success: false,
			...safeErr(c, error)
		}, 500);
	}
});

// Debug endpoint to check if D1Agent is working
app.get("/debug", requireAdminAuth, async (c) => {
  return c.json({
    message: 'MCP Agent debug endpoint',
    timestamp: new Date().toISOString(),
    agent: 'D1Agent',
    availableMethods: ['serveSSE', 'serve']
  });
});

// Create routes for database interface (MCP)
app.route('/v1/api/d1', createDBRoutes());

// Substreams Indexer routes
app.route('/v1/api/indexer', createIndexerRoutes());

// 404 handler
app.notFound((c) => {
	return c.json({ 
		success: false,
		code: 404,
		msg: `Route ${c.req.method} ${c.req.path} not found`,
	}, 404);
});

// Error handler
//
// 不把 err.message 回显给调用方：D1 的报错带表名/列名/约束名（"no such column: x"、
// "UNIQUE constraint failed: users.email"），Privy/Cobo/Safeheron/LI.FI 的 SDK 报错带
// 上游请求 URL 和内部标识符。攻击者靠 fuzz 参数读回这些就能把库结构和托管拓扑摸清楚。
// 服务端照旧打全量日志（并经既有 hook 进 Lark），客户端只拿到一个可用于对账的 cf-ray。
app.onError((err, c) => {
	const ray = c.req.header('cf-ray') ?? '-';
	console.error(`Unhandled error [ray=${ray}] ${c.req.method} ${c.req.path}:`, err);
	const isProd = (c.env.NODE_ENV ?? 'production') === 'production';
	return c.json({
		success: false,
		code: 500,
		msg: 'Internal Server Error',
		traceId: ray,
		// 非生产环境保留原始信息，方便本地和 test 排查
		...(isProd ? {} : { debug: err.message }),
	}, 500);
});


export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		configureErrorAlert({ webhookUrl: (env as any).LARK_ERROR_WEBHOOK_URL, envLabel: env.NODE_ENV });
		setAnkrWhitelistDomain(env.ANKR_WHITELIST_DOMAIN);
		setAnkrUsageDb(env.D1_SAFEHERON_DATABASE);
		const res = app.fetch(request, env, ctx);
		// 响应返回后 isolate 可能被提前回收，用 waitUntil 兜底冲刷本次请求里攒下的告警 fetch
		ctx.waitUntil(Promise.resolve(res).then(() => flushPendingErrorAlerts()).catch(() => {}));
		// Ankr 调用量内存计数由承接流量的 isolate 自己落盘（无待落盘计数时零 I/O），
		// 不能指望用量 cron 恰好跑在同一个 isolate 上——见 flushAnkrCallVolume 注释。
		ctx.waitUntil(Promise.resolve(res).then(() => flushAnkrCallVolume(env.D1_SAFEHERON_DATABASE)).catch(() => {}));
		return res;
	},
	/**
	 * Handle Cloudflare Worker Cron triggers
	 * Lightweight task scheduling for pure GraphQL architecture
	 */
	async scheduled(
		controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext
	): Promise<void> {
		const cronTimestamp = new Date(controller.scheduledTime).toISOString();

		configureErrorAlert({ webhookUrl: (env as any).LARK_ERROR_WEBHOOK_URL, envLabel: env.NODE_ENV });

		// Ankr 域名白名单：cron 入口也注入（全局 fetch 拦截器读取此值）
		setAnkrWhitelistDomain(env.ANKR_WHITELIST_DOMAIN);
		setAnkrUsageDb(env.D1_SAFEHERON_DATABASE);

		// Attach the D1-backed application state store for cron execution.
		if (env.D1_SAFEHERON_DATABASE) {
			(env as any).stateStore = new D1StateStore(env.D1_SAFEHERON_DATABASE);
		}

		console.log(`🕐 Cron job triggered: ${controller.cron} at ${cronTimestamp}`);

		try {
			// Lightweight tasks for pure GraphQL architecture
			switch (controller.cron) {
			case "* * * * *": // Every minute - advance deposits + scan max-storage collection rules
				console.log("⏱️ Running pending deposit confirmation worker...");
				try {
					const { processPendingDepositConfirmations } = await import('./cron/deposit-confirmation-worker');
					const result = await processPendingDepositConfirmations(env);
					console.log("✅ Pending deposit confirmation worker completed:", JSON.stringify(result));
				} catch (error) {
					console.error("❌ Pending deposit confirmation worker failed:", error);
				}
				// 最高存储值要求不等 5 分钟常规任务。执行器内部使用 lastImmediateScanAt 与
				// lastRunAt 两套独立游标：这里只会立即处理 balance > maxStorageAmount；
				// triggerAmount~maxStorageAmount 的常规归集仍遵循 intervalMinutes（默认 1440）。
				console.log("⚡ Scanning max-storage collection rules...");
				try {
					const { runStrategyDrivenCollection } = await import('./cron/collection-executor');
					await runStrategyDrivenCollection(env, ctx);
					console.log("✅ Max-storage collection scan completed");
				} catch (error) {
					console.error("❌ Max-storage collection scan failed:", error);
				}
				break;

			case "*/1 * * * *": // 兼容旧调度表达式
			case "*/5 * * * *": // Every 5 minutes (生产/test) - 直充上账 + 资金任务重试 + Safeheron 出金轮询 + 策略驱动归集
				// 任务集合已抽成 runFastCronTasks()，和 POST /api/admin/fast-tasks/run 共用同一份逻辑
				// （后者供 trade-solana 按秒级节奏主动触发）；这个 cron 兜底跑一次，
				// 保证即使外部触发失效，最坏情况下一个周期内还有一次执行。
				console.log("🔁 Running fast cron task set (deposit scan + task retry + Safeheron poll + MUSD reconcile + collection)...");
				try {
					const { runFastCronTasks } = await import('./cron/fast-tasks');
					// source='cron'：策略归集只在这里跑（15 分钟预算不会被截断）；
					// HTTP 触发（trade-solana ~10s）只跑轻量任务，见 runFastCronTasks 注释
					const result = await runFastCronTasks(env, ctx, 'cron');
					console.log("✅ Fast cron task set completed:", JSON.stringify(result));
				} catch (error) {
					console.error("❌ Fast cron task set failed:", error);
				}
				break;
				
			// case "*/2 * * * *": // Every 2 minutes - Tron bridge processing
			// 	// 🔥 Tron 两步桥接处理（Solana → BSC → Tron）
			// 	console.log("🌉 Processing Tron two-hop bridges...");
			// 	try {
			// 		await processTronBridgeTasks(env);
			// 		console.log("✅ Tron bridge processing completed");
			// 	} catch (error) {
			// 		console.error("❌ Tron bridge processing failed:", error);
			// 	}
			// 	break;

			case "*/10 * * * *": // Every 10 minutes - Faucet wallet balance monitoring
				// 💰 Faucet 钱包余额监控
				console.log("💰 Checking faucet wallet balances...");
				try {
					await checkFaucetWalletBalances(env);
					console.log("✅ Faucet wallet balance check completed");
				} catch (error) {
					console.error("❌ Faucet wallet balance check failed:", error);
				}

				// 🏦 LB/LD 协议金库 MUSD & USDC 余额监控
				console.log("🏦 Checking LB/LD pool balances...");
				try {
					await checkLbLdPoolBalances(env);
					console.log("✅ LB/LD pool balance check completed");
				} catch (error) {
					console.error("❌ LB/LD pool balance check failed:", error);
				}

				// 💸 出金热钱包(L1) USDC/USDT 余额监控（抽干会导致 Safeheron 9026 + 无限重试）
				console.log("💸 Checking withdrawal hot wallet balances...");
				try {
					await checkWithdrawalHotWalletBalances(env);
					console.log("✅ Withdrawal hot wallet balance check completed");
				} catch (error) {
					console.error("❌ Withdrawal hot wallet balance check failed:", error);
				}

				// 🏦 平台钱包健康度监控（USDC 热钱包补仓预警 §6.1）
				console.log("🏦 Checking platform wallet health...");
				try {
					await checkPlatformWalletHealth(env);
					console.log("✅ Platform wallet health check completed");
				} catch (error) {
					console.error("❌ Platform wallet health check failed:", error);
				}

				// ⚡ TronSave 能量租赁预付余额监控
				console.log("⚡ Checking TronSave energy balance...");
				try {
					await checkTronSaveBalance(env);
					console.log("✅ TronSave balance check completed");
				} catch (error) {
					console.error("❌ TronSave balance check failed:", error);
				}

				// ⚡ CatFee 能量租赁预付余额监控（主用供应商）
				console.log("⚡ Checking CatFee energy balance...");
				try {
					await checkCatFeeBalance(env);
					console.log("✅ CatFee balance check completed");
				} catch (error) {
					console.error("❌ CatFee balance check failed:", error);
				}

				// 🪙 MUSD 四大平台钱包余额监控（musd_manager/musd_ld/musd_agent/musd_activity）
				console.log("🪙 Checking MUSD wallet balances...");
				try {
					await checkMusdWalletBalances(env);
					console.log("✅ MUSD wallet balance check completed");
				} catch (error) {
					console.error("❌ MUSD wallet balance check failed:", error);
				}

				// ⛽ Safeheron Gas Wallet（ETH/SOL/TRX 原生 gas）余额监控 + 自动补水
				console.log("⛽ Checking Safeheron gas wallet balances...");
				try {
					await checkAndTopUpGasWallet(env);
					console.log("✅ Gas wallet balance check completed");
				} catch (error) {
					console.error("❌ Gas wallet balance check failed:", error);
				}

				// 🧾 Safeheron Gas Service（USDT 预付，能量租赁备用通道）余额监控
				console.log("🧾 Checking Safeheron gas service balance...");
				try {
					await checkSafeheronGasServiceBalance(env);
					console.log("✅ Safeheron gas service balance check completed");
				} catch (error) {
					console.error("❌ Safeheron gas service balance check failed:", error);
				}

				// 五类 Gas 来源统一 P1/P2、额度和恢复审计（每 10 分钟）
				try {
					const { evaluateGasMonitorRules } = await import('./services/gas-monitor');
					const result = await evaluateGasMonitorRules(env);
					console.log(`✅ Gas monitor rules: evaluated=${result.evaluated} alerts=${result.triggered} recovered=${result.recovered}`);
				} catch (error) {
					console.error("❌ Gas monitor rule evaluation failed:", error);
				}

				// 🔔 热钱包监控（管理后台自助配置的监听币种，见 API_DOC_ASSET_ADMIN.md）
				console.log("🔔 Checking hot wallet watch alerts...");
				try {
					await checkHotWalletWatchAlerts(env);
					console.log("✅ Hot wallet watch check completed");
				} catch (error) {
					console.error("❌ Hot wallet watch check failed:", error);
				}

				break;

			case "0 */2 * * *": // Every 2 hours - 第三方 API 用量/账单监控（Ankr/Jupiter/TronSave/CoinMarketCap/TronGrid）
				console.log("💳 Checking third-party API usage...");
				try {
					await checkThirdPartyApiUsage(env);
					console.log("✅ Third-party API usage check completed");
				} catch (error) {
					console.error("❌ Third-party API usage check failed:", error);
				}

				break;

			case "*/15 * * * *": // Every 15 min - Privy 钱包策略巡检（缺白名单 policy / owner 未迁 / 缺签名者）
				console.log("🛡️ Auditing Privy wallet policies...");
				try {
					const { auditPrivyWalletPolicies } = await import('./cron/privy-policy-audit');
					const audit = await auditPrivyWalletPolicies(env);
					console.log(`✅ Privy policy audit: total=${audit.total} violations=${audit.violations.length} alerted=${audit.alerted}`);
				} catch (error) {
					console.error("❌ Privy policy audit failed:", error);
				}
				break;

			case "*/30 * * * *": // Every 30 min - 三方对账（窗口 1 小时，重叠避免漏单 §7.6）+ 监控钱包列表对账
				console.log("🧾 Running three-way reconciliation...");
				try {
					const recon = await runThreeWayReconciliation(env, 3_600_000);
					console.log(`✅ Reconciliation: batch=${recon.batchNo} diff=${recon.difference} count=${recon.differenceCount} status=${recon.status}`);
				} catch (error) {
					console.error("❌ Reconciliation failed:", error);
				}
				try {
					const walletRecon = await reconcileMonitoredWallets(env);
					console.log(`✅ Monitored wallets reconciled: total=${walletRecon.total}`);
				} catch (error) {
					console.error("❌ Monitored wallets reconciliation failed:", error);
				}
				break;

			case "0 3 * * *": // Daily 03:00 - 全天对账兜底
				console.log("🧾 Running daily full reconciliation...");
				try {
					const reconDaily = await runThreeWayReconciliation(env, 86_400_000);
					console.log(`✅ Daily reconciliation: batch=${reconDaily.batchNo} diff=${reconDaily.difference} count=${reconDaily.differenceCount} status=${reconDaily.status}`);
				} catch (error) {
					console.error("❌ Daily reconciliation failed:", error);
				}

				// 💰 每日 Gas 对账（链上真实消耗 vs 服务商账单：Privy / CatFee / TronSave）
				console.log("💰 Running daily gas reconciliation...");
				try {
					await checkDailyGasReconciliation(env);
					console.log("✅ Daily gas reconciliation completed");
				} catch (error) {
					console.error("❌ Daily gas reconciliation failed:", error);
				}
				break;

			case "0 2 * * 0": // log-cleanup - Clean logs every Sunday at 2am
					console.log("🧹 Running log cleanup...");
					break;

				default:
					console.warn(`⚠️ Unknown cron pattern: ${controller.cron}`);
					break;
			}

		} catch (error) {
			console.error(`❌ Cron job failed for pattern ${controller.cron}:`, error);
			throw error;
		} finally {
			// scheduled() 本身就是被平台 await 到底的入口，直接 await 冲刷即可，不需要 waitUntil
			await flushPendingErrorAlerts();
			// cron 任务（入金检测/归集等）是 Ankr 调用的大头，同样在本 isolate 结束时落盘计数
			await flushAnkrCallVolume(env.D1_SAFEHERON_DATABASE).catch(() => {});
		}
	},
} satisfies ExportedHandler<Env>;
