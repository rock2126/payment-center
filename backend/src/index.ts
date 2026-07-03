// ⚠️ 必须保持为第一个 import：在 @solana/web3.js 等库加载前装好 Ankr 域名白名单的 fetch 注入
import { setAnkrWhitelistDomain } from './ankr-fetch-patch';
import { installErrorAlertHook, flushPendingErrorAlerts } from './utils/lark-error-alert';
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
import depositMonitorRoutes, { scanAllWalletDeposits } from './routes/deposit-monitor';
import serverWalletBridgeRoutes from './routes/server-wallet-bridge';
import autoBridgeRoutes, { processPendingBridges, checkBridgeOrderStatus } from './routes/auto-bridge';
import { processTronBridgeTasks } from './cron/tron-bridge-processor';
import { checkFaucetWalletBalances, checkLbLdPoolBalances, checkPlatformWalletHealth, checkTronSaveBalance, checkWithdrawalHotWalletBalances, checkMusdWalletBalances } from './cron/wallet-balance-monitor';
import { checkHotWalletWatchAlerts } from './services/hot-wallet-monitor';
import swapWithdrawalRoutes, { processSwapOrders, processDepositAutoSwaps } from './routes/swap-withdrawal';
import fundFlowRoutes from './routes/fund-flow';
import verifyRoutes from './routes/verify-routes';
import tradePaymentRoutes from './routes/trade-payment';
import depositConfigRoutes from './routes/deposit-config-sync';
import depositAddressRoutes from './routes/deposit-address';
import withdrawConfigRoutes from './routes/withdraw-config';
import musdRoutes from './routes/musd-routes';
import gatewayRoutes from './routes/gateway';
import safeheronWebhookHandler from './services/safeheron/webhook.handler';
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
import { D1KVAdapter } from './services/d1-kv-adapter';
import { runStrategyDrivenCollection } from './cron/collection-executor';
import { processTaskRetries } from './cron/task-retry';
import { runThreeWayReconciliation } from './cron/reconciliation';

export interface Env {
	D1_SAFEHERON_DATABASE?: D1Database;
	KV?: KVNamespace;
	HYPERDRIVE?: Hyperdrive;
	KEY: string;
	NODE_ENV?: string;
	// GraphQL configuration  
	SUBGRAPH_URL?: string;
	// Substreams configuration
	SUBSTREAMS_INDEXER_CONTAINER?: any;
	SUBSTREAMS_ENDPOINT?: string;
	SUBSTREAMS_JWT_TOKEN?: string;
	// Solana RPC
	HELIUS_API_KEY?: string;
	SOLANA_CLUSTER?: string;
	// Neon Database direct connection (fallback)
	NEON_DATABASE_URL?: string;
	// Privy Configuration (for TRON Tier 2 support)
	PRIVY_APP_ID?: string;
	PRIVY_CLIENT_ID?: string;
	PRIVY_APP_SECRET?: string; // Set via: wrangler secret put PRIVY_APP_SECRET
	// Session Signer for server-side wallet access
	SESSION_SIGNER_ID?: string; // Key Quorum ID from Privy Dashboard（= server-sign，日常签名者）
	SESSION_SIGNER_PRIVATE_KEY?: string; // P-256 private key — quorum fdfl30hvw9b8uybjukk3nawh
	// 钱包 Owner（根控制权）的 key quorum ID（如 Mullet-Owner）。配置后新建钱包：
	// owner=该 quorum、additional_signers=[SESSION_SIGNER_ID(server-sign)]；不配置则回退旧行为(owner=server-sign)。
	WALLET_OWNER_QUORUM_ID?: string;
	// TRON Network Configuration
	TRONGRID_API_KEY?: string;
	ANKR_API_KEY?: string;
	// CoinMarketCap：ETH/BNB/TRX 价格的兜底源（Jupiter/Coinbase 失败时用），见 evm-price.ts / trx-price.ts
	CMC_API_KEY?: string;
	// Ankr 域名白名单：与 Ankr 后台 Allowed domains 一致；Worker fetch 默认不带 Referer/Origin，需手动注入
	ANKR_WHITELIST_DOMAIN?: string;
	// TRON Energy Rental (TronSave)
	TRONSAVE_API_KEY?: string; // Set via: wrangler secret put TRONSAVE_API_KEY
	TRONSAVE_API_URL?: string; // Optional override, default https://api.tronsave.io (testnet: https://api-dev.tronsave.io)
	TRONSAVE_MIN_TRX?: string; // TronSave 内部余额告警阈值(TRX), 默认 50
	TRON_ENERGY_FALLBACK_TRX?: string; // 租赁失败时降级发给地址的 TRX 数量, 默认 30
	TRON_BRIDGE_ENERGY?: string;  // 桥接前租赁的能量额度(approve+下单), 默认 200000
	TRON_BRIDGE_MIN_TRX?: string; // 租到能量后只补的少量 TRX(覆盖带宽), 默认 15
	TRX_PRICE_USD?: string;    // Optional TRX/USD estimate for rental cost alerts (default 0.12)
	// TRON Transaction Sponsorship
	TRON_SPONSOR_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_SPONSOR_PRIVATE_KEY (TRON energy/bandwidth sponsorship)
	TRON_OKX_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_OKX_FAUCET_PRIVATE_KEY
	TRON_INITIAL_FUNDING?: string; // Initial TRX amount for new wallets
	TRON_BRIDGE_FEE_LIMIT?: string; // Fee limit for TRON bridge transactions (in TRX)
	MAX_SPONSORED_TX_PER_DAY?: string; // Rate limit for sponsored transactions
	DEBRIDGE_SLIPPAGE?: string; // deBridge slippage tolerance in percentage (e.g., "3" = 3%)
	// Ethereum Faucet (for new wallet funding)
	ETHEREUM_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY
	ETHEREUM_RPC_URL?: string; // Ethereum RPC endpoint
	ETHEREUM_INITIAL_FUNDING?: string; // Initial ETH amount for new wallets (default: 0.001 ETH)
	BSC_MAINNET_RPC_URL?: string; // BSC Mainnet RPC endpoint
	// Wallet balance monitor dedup toggle: set to 'false' to bypass dedup and always send Lark alerts
	WALLET_MONITOR_DEDUP?: string;
	// Solana Faucet (for new wallet funding)
	SOLANA_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
	SOLANA_INITIAL_FUNDING?: string; // Initial SOL amount for new wallets (default: 0.01 SOL)
	// Privy Webhooks
	PRIVY_WEBHOOK_SIGNING_KEY?: string; // Set via: wrangler secret put PRIVY_WEBHOOK_SIGNING_KEY
	// LB/LD Privy Wallet Configuration (Protocol Vault)
	LB_LD_SOL_ADDRESS?: string;    // LB/LD Solana vault address (Safeheron Mullet Collection)
	MUSD_WALLET_ADDRESS?: string; // MUSD treasury wallet address (defaults to 9GCW... in monitor)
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
	// WebSocket Durable Object
	WEBSOCKET_DO?: DurableObjectNamespace;
	// 入金检测高频轮询 Durable Object（30 秒一轮，见 src/cron/deposit-scan-do.ts）
	DEPOSIT_SCAN_DO?: DurableObjectNamespace;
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
	// 专用金库管理 Key（仅 drain 类抽资金接口，与通用 ADMIN_API_KEY 隔离，不分发给 Java/docker）
	VAULT_ADMIN_KEY?: string; // Set via: wrangler secret put VAULT_ADMIN_KEY
	// 大额出金审批阈值（USDC，默认 10000，§6.2 可配）
	LARGE_WITHDRAWAL_THRESHOLD_USDC?: string;
	// CORS allowed origins (comma-separated)
	ALLOWED_ORIGINS?: string;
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
    // 地址: 9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y
    MUSD_WARM_VAULT_KEY?: string;              // base58 或 JSON byte数组，温钱包 Keypair；未设时回落到 MUSD_AUTHORITY_SECRET_KEY
    MUSD_WARM_VAULT_SOLANA_ADDRESS?: string;   // 温钱包 Solana 地址（可选，未设时从 MUSD_WARM_VAULT_KEY 派生）
    // Resend email service (set via: wrangler secret put RESEND_API_KEY)
    RESEND_API_KEY?: string;
    // OTP 发件人地址（默认 noreply@yourdomain.com）
    RESEND_FROM_EMAIL?: string;
}

// Export Durable Objects for wrangler
export { D1Agent } from './mcp/routes';
export { SubstreamsIndexerContainer } from './containers';
export { WebSocketDO } from './websocket';
export { DepositScanAlarmDO } from './cron/deposit-scan-do';

// 全局 console.error → Lark 告警（patch 一次即可覆盖后面所有 console.error 调用点）
installErrorAlertHook();

// Create main Hono app
const app = new Hono<{ Bindings: Env }>();

// Global middleware
// Replace Cloudflare KV with D1-backed adapter (cheaper: ~500x less for reads)
app.use('*', async (c, next) => {
	if (c.env.D1_SAFEHERON_DATABASE) {
		(c.env as any).KV = new D1KVAdapter(c.env.D1_SAFEHERON_DATABASE);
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
	allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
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

// Admin 路由鉴权中间件
const requireAdminAuth = async (c: any, next: any) => {
	const requiredKey = c.env.ADMIN_API_KEY;
	if (!requiredKey) {
		return c.json({ error: 'Admin API not available (ADMIN_API_KEY not configured)' }, 503);
	}
	const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
	if (provided !== requiredKey) {
		return c.json({ error: 'Unauthorized' }, 401);
	}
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
		return c.json({ error: error.message }, 500);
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

// Safeheron API 连通性测试（Admin only）
app.get('/api/safeheron/test', requireAdminAuth, async (c) => {
	try {
		const { createWalletService } = await import('./services/safeheron/wallet.service');
		const walletService = createWalletService(c.env as any);
		const result = await walletService.listWallets();
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, error: error.message, stack: error.stack }, 500);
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
		return c.json({ ok: false, endpoint: '/v1/account/list', error: error.message }, 500);
	}
});

app.get('/api/safeheron/wallets', requireAdminAuth, async (c) => {
	try {
		const { createSafeheronClient } = await import('./services/safeheron/client');
		const client = createSafeheronClient(c.env as any);
		const result = await client.post('/v1/account/list', { pageNumber: 1, pageSize: 20 }) as any;
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, error: error.message }, 500);
	}
});

app.post('/api/safeheron/resend-webhook', requireAdminAuth, async (c) => {
	try {
		const { txKey } = await c.req.json<{ txKey: string }>();
		const { createSafeheronClient } = await import('./services/safeheron/client');
		const client = createSafeheronClient(c.env as any);
		const result = await client.post('/v1/webhook/resend', { category: 'TRANSACTION', txKey }) as any;
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, error: error.message }, 500);
	}
});

app.get('/api/safeheron/transactions', requireAdminAuth, async (c) => {
	try {
		const { createSafeheronClient } = await import('./services/safeheron/client');
		const client = createSafeheronClient(c.env as any);
		const result = await client.post('/v1/transactions/list', { pageNumber: 1, pageSize: 10 }) as any;
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, error: error.message }, 500);
	}
});

// 手动触发轮询器（Admin only）
app.post('/api/safeheron/poll', requireAdminAuth, async (c) => {
	try {
		const { pollPendingSafeheronTxs } = await import('./cron/safeheron-tx-poller');
		const result = await pollPendingSafeheronTxs(c.env as any);
		return c.json({ ok: true, data: result });
	} catch (error: any) {
		return c.json({ ok: false, error: error.message }, 500);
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
		return c.json({ ok: false, error: error.message }, 500);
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
		return c.json({ ok: false, error: error.message }, 500);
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
			error: error.message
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
app.onError((err, c) => {
	console.error('Unhandled error:', err);
	return c.json({
		success: false,
		code: 500,
		msg: err.message || 'Internal Server Error',
	}, 500);
});


export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		setAnkrWhitelistDomain(env.ANKR_WHITELIST_DOMAIN);
		const res = app.fetch(request, env, ctx);
		// 响应返回后 isolate 可能被提前回收，用 waitUntil 兜底冲刷本次请求里攒下的告警 fetch
		ctx.waitUntil(Promise.resolve(res).then(() => flushPendingErrorAlerts()).catch(() => {}));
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

		// Ankr 域名白名单：cron 入口也注入（全局 fetch 拦截器读取此值）
		setAnkrWhitelistDomain(env.ANKR_WHITELIST_DOMAIN);

		// Replace Cloudflare KV with D1-backed adapter
		if (env.D1_SAFEHERON_DATABASE) {
			(env as any).KV = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);
		}

		console.log(`🕐 Cron job triggered: ${controller.cron} at ${cronTimestamp}`);

		try {
			// Lightweight tasks for pure GraphQL architecture
			switch (controller.cron) {
			case "*/1 * * * *": // Every 1 minute - 直充上账 + 资金任务重试 + Safeheron 出金轮询（桥接/swap 已禁用）
				// 🔥 入金检测已经改成挂在 DepositScanAlarmDO 的 alarm() 上，每 30 秒跑一次
				// （cron 硬性下限是 1 分钟，做不到更高频率，Durable Object alarm 不受此限制）。
				// 这里只做兜底：DO 内部按"上次真正跑完的时间"判断循环是否停摆（见
				// deposit-scan-do.ts 的 lastRanAt/STALE_THRESHOLD_MS），不是简单查
				// getAlarm() 是否为空——真实事故里 alarm 被平台取消后 getAlarm() 不一定
				// 会变回 null，那样查等于形同虚设。最坏情况下（停摆时长 75s 容忍窗口 +
				// 最多等 1 分钟下一次 cron）2 分钟多一点会被重新点火，不会永久停摆。
				console.log("🔍 Ensuring deposit scan alarm loop is alive...");
				try {
					if (env.DEPOSIT_SCAN_DO) {
						const doId = env.DEPOSIT_SCAN_DO.idFromName('singleton');
						const doStub = env.DEPOSIT_SCAN_DO.get(doId);
						const resp = await doStub.fetch('https://deposit-scan-do/ensure-alarm');
						const body = await resp.json() as { started: boolean; staleMs: number };
						if (body.started) {
							console.warn(`⚠️ Deposit scan alarm loop was stale (${body.staleMs}ms since last run) — restarted it`);
						}
					} else {
						// 兜底：DO 绑定缺失（如本地 dev 未配置）时退回直接跑一遍，保证功能不丢
						// （和 DepositScanAlarmDO.alarm() 里的三件套保持一致，只是退化成每分钟一次）
						const depositScanResult = await scanAllWalletDeposits(env);
						console.log(`✅ Deposit scan (fallback, no DO binding): scanned ${depositScanResult.scanned} wallets, found ${depositScanResult.deposits.length} deposits in ${depositScanResult.duration}ms`);
						try {
							const { pollPendingSafeheronTxs: pollFallback } = await import('./cron/safeheron-tx-poller');
							await pollFallback(env);
						} catch (e) {
							console.error("❌ Safeheron poll (fallback) failed:", e);
						}
						try {
							const { reconcileMusdDeposits } = await import('./cron/musd-deposit-reconcile');
							await reconcileMusdDeposits(env);
						} catch (e) {
							console.error("❌ MUSD deposit reconcile (fallback) failed:", e);
						}
					}
				} catch (error) {
					console.error("❌ Deposit scan alarm ensure failed:", error);
				}

				// ⏸️ 以下桥接/swap 4 个任务已注释禁用
				// // 🔥 自动桥接处理
				// console.log("🌉 Processing auto bridges...");
				// try {
				// 	const bridgeResult = await processPendingBridges(env);
				// 	console.log(`✅ Auto bridge: processed ${bridgeResult.processed}, success ${bridgeResult.success}, failed ${bridgeResult.failed}, skipped ${bridgeResult.skipped}`);
				// } catch (error) {
				// 	console.error("❌ Auto bridge processing failed:", error);
				// }

				// // 🔥 检查桥接订单状态
				// console.log("Checking bridge order status...");
				// try {
				// 	const orderResult = await checkBridgeOrderStatus(env);
				// 	console.log(`✅ Bridge orders: checked ${orderResult.checked}, completed ${orderResult.completed}, pending ${orderResult.stillPending}, failed ${orderResult.failed}`);
				// } catch (error) {
				// 	console.error("❌ Bridge order check failed:", error);
				// }

				// // 🔥 Solana 非 USDC 入金 → 自动 Jupiter Swap 为 USDC
				// console.log("💱 Auto-swapping Solana non-USDC deposits...");
				// try {
				// 	const depositSwapResult = await processDepositAutoSwaps(drizzleD1(env.D1_SAFEHERON_DATABASE!, { schema: coboDatabaseSchema }), env);
				// 	console.log(`✅ Deposit auto-swap: scanned ${depositSwapResult.scanned}, submitted ${depositSwapResult.submitted}, skipped ${depositSwapResult.skipped}, failed ${depositSwapResult.failed}`);
				// } catch (error) {
				// 	console.error("❌ Deposit auto-swap failed:", error);
				// }

				// // 🔥 Swap 订单状态跟踪（确认已提交的 swap）
				// console.log("🔄 Processing pending swap orders...");
				// try {
				// 	const swapResult = await processSwapOrders(drizzleD1(env.D1_SAFEHERON_DATABASE!, { schema: coboDatabaseSchema }), env);
				// 	console.log(`✅ Swap orders: processed ${swapResult.processed}, completed ${swapResult.completed}, failed ${swapResult.failed}`);
				// } catch (error) {
				// 	console.error("❌ Swap order processing failed:", error);
				// }

				// 🔁 统一任务 3 阶梯重试（§5.2）
				console.log("🔁 Processing task retries...");
				try {
					const retryResult = await processTaskRetries(env);
					console.log(`✅ Task retry: scanned ${retryResult.scanned}, retried ${retryResult.retried}, failed ${retryResult.failed}`);
				} catch (error) {
					console.error("❌ Task retry failed:", error);
				}

				// 📡 Safeheron 出金状态轮询 + 🪙 MUSD 到账确认兜底：已经和入金检测一起挪进
				// DepositScanAlarmDO 的 alarm() 循环，每 30 秒跑一次（见上方 ensure-alarm 调用）。

					// 🏦 策略驱动归集（无 active 策略时回退全量 sweep）——原挂在独立的 */5 分钟 cron，
					// 合并进 */1 分钟触发，内部按 collection_strategies.interval_minutes 逐策略限流，
					// 不会因为 tick 变密就变成每分钟都真正执行一次归集。
					console.log("🏦 Running strategy-driven collection...");
					try {
						await runStrategyDrivenCollection(env, ctx);
						console.log("✅ Strategy-driven collection completed");
					} catch (error) {
						console.error("❌ Strategy-driven collection failed:", error);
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

				// 🪙 MUSD 四大平台钱包余额监控（musd_manager/musd_ld/musd_agent/musd_activity）
				console.log("🪙 Checking MUSD wallet balances...");
				try {
					await checkMusdWalletBalances(env);
					console.log("✅ MUSD wallet balance check completed");
				} catch (error) {
					console.error("❌ MUSD wallet balance check failed:", error);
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

			case "*/30 * * * *": // Every 30 min - 三方对账（窗口 1 小时，重叠避免漏单 §7.6）
				console.log("🧾 Running three-way reconciliation...");
				try {
					const recon = await runThreeWayReconciliation(env, 3_600_000);
					console.log(`✅ Reconciliation: batch=${recon.batchNo} diff=${recon.difference} count=${recon.differenceCount} status=${recon.status}`);
				} catch (error) {
					console.error("❌ Reconciliation failed:", error);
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
		}
	},
} satisfies ExportedHandler<Env>;

