import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { prettyJSON } from 'hono/pretty-json';
import { timing } from 'hono/timing';
// DISABLED: DEX routes cause startup timeout
// import { createDexRoutes } from './dex/routes';
import { D1Agent } from './mcp/routes';
import { createDBRoutes } from './database/routes';
// Lazy load heavy services to reduce Worker startup time
// import { getUserPositionsCollector } from './services/userPositionsCollector';
// import { neon } from '@neondatabase/serverless';

import { createIndexerRoutes } from './containers';
// DISABLED: Mars routes may cause startup timeout
// import { createMarsRoutes } from './mars/routes';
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
import { checkFaucetWalletBalances, resetWalletMonitorDedup } from './cron/wallet-balance-monitor';
import swapWithdrawalRoutes, { processSwapOrders, processDepositAutoSwaps } from './routes/swap-withdrawal';
import fundFlowRoutes from './routes/fund-flow';
import verifyRoutes from './routes/verify-routes';
import tradePaymentRoutes from './routes/trade-payment';
import depositAddressRoutes from './routes/deposit-address';
import withdrawConfigRoutes from './routes/withdraw-config';
import musdRoutes from './routes/musd-routes';
import * as coboDatabaseSchema from './database/privy-schema';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import kmsRoutes from './routes/kms-routes';
import vaultMlpRoutes from './routes/vault-mlp';
import { responseWrapper } from './utils/response';

export interface Env {
	D1_DATABASE?: D1Database;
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
	SOLANA_RPC_URL?: string;  // optional override; code builds from HELIUS_API_KEY by default
	HELIUS_API_KEY?: string;
	SOLANA_CLUSTER?: string;
	// Neon Database direct connection (fallback)
	NEON_DATABASE_URL?: string;
	// Privy Configuration (for TRON Tier 2 support)
	PRIVY_APP_ID?: string;
	PRIVY_CLIENT_ID?: string;
	PRIVY_APP_SECRET?: string; // Set via: wrangler secret put PRIVY_APP_SECRET
	// Session Signer for server-side wallet access
	SESSION_SIGNER_ID?: string; // Key Quorum ID from Privy Dashboard
	SESSION_SIGNER_PRIVATE_KEY?: string; // P-256 private key (PEM format)
	// TRON Network Configuration
	TRONGRID_API_KEY?: string;
	ANKR_API_KEY?: string;
	// TRON Transaction Sponsorship
	TRON_SPONSOR_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_SPONSOR_PRIVATE_KEY (TRON energy/bandwidth sponsorship)
	TRON_OKX_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_OKX_FAUCET_PRIVATE_KEY
	TRON_INITIAL_FUNDING?: string; // Initial TRX amount for new wallets	TRON_BRIDGE_FEE_LIMIT?: string; // Fee limit for TRON bridge transactions (in TRX)	MAX_SPONSORED_TX_PER_DAY?: string; // Rate limit for sponsored transactions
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
	LB_LD_WALLET_ADDRESS?: string; // LB/LD pool wallet address
	LB_LD_AUTH_ID?: string; // LB/LD authorization ID
	LB_LD_PRIVATE_KEY?: string; // Set via: wrangler secret put LB_LD_PRIVATE_KEY
	// GOV Privy Wallet Configuration (Governance)
	GOV_WALLET_ADDRESS?: string; // GOV wallet address
	GOV_AUTH_ID?: string; // GOV authorization ID
	GOV_PRIVATE_KEY?: string; // Set via: wrangler secret put GOV_PRIVATE_KEY
	// Cobo WaaS 2.0 Configuration
	COBO_API_KEY?: string; // Set via: wrangler secret put COBO_API_KEY
	COBO_API_SECRET?: string; // Set via: wrangler secret put COBO_API_SECRET
	COBO_WEBHOOK_PUBKEY?: string; // Cobo Portal 公钥，用于验证 Webhook 签名
	COBO_ENV?: string; // production or development
	D1_COBO_DATABASE?: D1Database; // Separate D1 database for Cobo charging/withdrawal system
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
    // MUSD 铸币权限私钥（MINT_AUTHORITY = 4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w）
    MUSD_AUTHORITY_SECRET_KEY?: string; // JSON byte数组格式，运行: wrangler secret put MUSD_AUTHORITY_SECRET_KEY
}

// Export Durable Objects for wrangler
export { D1Agent } from './mcp/routes';
export { SubstreamsIndexerContainer } from './containers';
export { WebSocketDO } from './websocket';

// Create main Hono app
const app = new Hono<{ Bindings: Env }>();

// Global middleware
app.use('*', logger());
app.use('*', timing());
app.use('*', prettyJSON());
app.use('*', cors({
	origin: '*',
	allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
	allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
}));
// 统一响应格式包装：所有 JSON 响应自动转为 { success, code, msg, data }
app.use('*', responseWrapper);

// Root endpoint
app.get('/', (c) => {
	return c.json({
		message: 'Mullet Finance Backend API - Powered by Hono',
		status: 'ok',
		timestamp: new Date().toISOString(),
		version: '2.0.0',
		framework: 'hono',
		architecture: 'cloudflare-workers'
	});
});

// Health check endpoint  
app.get('/health', (c) => {
	return c.json({
		status: 'ok',
		timestamp: new Date().toISOString(),
		services: ['d1', 'kv', 'cobo', 'privy'],
		architecture: 'cloudflare-workers',
		framework: 'hono',
		cache: {
			kvAvailable: !!c.env.KV,
			strategies: ['STATIC', 'POOLS', 'PRICE', 'USER', 'ANALYTICS', 'HEALTH', 'METADATA']
		}
	});
});

// 获取 Cloudflare Workers 出站 IP（用于配置 Cobo 白名单）
app.get('/api/my-ip', async (c) => {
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

// 🔥 临时补录端点：修复 Solana 提现记录查询问题
app.get('/api/admin/backfill-solana-withdrawal', async (c) => {
	try {
		const { backfillSpecificTransaction } = await import('../scripts/backfill-solana-withdrawals');
		await backfillSpecificTransaction(c.env);
		return c.json({ 
			success: true, 
			message: 'Solana 提现记录补录成功',
			txHash: '62FMR5Kyh68ck5J2t8hTdp91NxYuZJ4nAD1iBwbUqz3uvXtkVKCX76VY2CX2vc41QfUYUFAXvhByNPjs23J16ndj'
		});
	} catch (error: any) {
		console.error('[Backfill API] Error:', error);
		return c.json({ 
			success: false, 
			error: '补录失败', 
			message: error.message 
		}, 500);
	}
});

// 修复孤儿补录记录（已有 ledger event 但缺 withdrawals 行）
app.get('/api/admin/repair-orphan-backfills', async (c) => {
	try {
		const { repairOrphanBackfills } = await import('../scripts/backfill-solana-withdrawals');
		const result = await repairOrphanBackfills(c.env);
		return c.json({ success: true, message: '孤儿补录记录修复完成', ...result });
	} catch (error: any) {
		console.error('[RepairBackfill API] Error:', error);
		return c.json({ success: false, error: '修复失败', message: error.message }, 500);
	}
});

// 🔥 修复时间戳：使用交易真实时间更新补录记录
app.get('/api/admin/fix-backfill-timestamp', async (c) => {
	try {
		const { fixBackfillTimestamp } = await import('../scripts/backfill-solana-withdrawals');
		const result = await fixBackfillTimestamp(c.env);
		return c.json({ 
			success: true, 
			message: '时间戳修复成功',
			...result
		});
	} catch (error: any) {
		console.error('[Fix Timestamp API] Error:', error);
		return c.json({ 
			success: false, 
			error: '时间戳修复失败', 
			message: error.message 
		}, 500);
	}
});

// Mount sub-routes
// DISABLED: DEX routes cause startup timeout due to GraphQL client initialization
// app.route('/dex', createDexRoutes());
app.route('/mcp', createDBRoutes());
// DISABLED: Mars routes may also cause startup timeout
// app.route('/mars', createMarsRoutes());
// app.route('/v1/api/mars', createMarsRoutes()); // V1 API compatibility
app.route('/api/neon', createNeonCommissionRoutes());
app.route('/api/tron-wallet', tronWalletRoutes); // TRON wallet creation (Privy Tier 2)
app.route('/api/tron-transaction', tronTransactionRoutes); // TRON transaction signing (Privy Tier 2)
app.route('/api/solana-wallet', solanaWalletRoutes); // Solana wallet - server-side custodial with social login
app.route('/api/solana-wallet-bridge', solanaWalletBridgeRoutes); // Solana wallet cross-chain bridge (Privy Server Wallet)
app.route('/api/server-wallet', serverWalletRoutes); // Generic server wallet for EVM chains (ethereum, arbitrum, bsc, etc.)
app.route('/webhooks', privyWebhooksRoutes); // Privy webhooks handler (event logging)
app.route('/api/wallet-sponsor', walletSponsorRoutes); // On-demand wallet sponsorship (gas funding)

// 清除余额监控告警去重 KV keys，让下次 cron 立即重发 Lark 通知
app.post('/api/wallet-monitor/reset-dedup', async (c) => {
  const result = await resetWalletMonitorDedup(c.env);
  return c.json({ success: true, ...result });
});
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
app.route('/api/deposit', depositAddressRoutes); // 存款地址 & 支持链/币种配置
app.route('/api/withdraw', withdrawConfigRoutes); // 出金链 & 币种配置（独立于入金）
app.route('/api/musd', musdRoutes); // MUSD 铸造/销毁 & 紧急暂停管理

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

app.post('/api/sync/trigger', async (c) => {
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
app.get("/debug", async (c) => {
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
	fetch: app.fetch,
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
		
		console.log(`🕐 Cron job triggered: ${controller.cron} at ${cronTimestamp}`);

		try {
			// Lightweight tasks for pure GraphQL architecture
			switch (controller.cron) {
			case "*/1 * * * *": // Every 1 minute - Auto bridge processing
				// 🔥 扫描所有钱包的充值
				console.log("🔍 Scanning wallet deposits...");
				try {
					const depositScanResult = await scanAllWalletDeposits(env);
					console.log(`✅ Deposit scan: scanned ${depositScanResult.scanned} wallets, found ${depositScanResult.deposits.length} deposits in ${depositScanResult.duration}ms`);
				} catch (error) {
					console.error("❌ Deposit scan failed:", error);
				}

				// 🔥 自动桥接处理
				console.log("🌉 Processing auto bridges...");
				try {
					const bridgeResult = await processPendingBridges(env);
					console.log(`✅ Auto bridge: processed ${bridgeResult.processed}, success ${bridgeResult.success}, failed ${bridgeResult.failed}, skipped ${bridgeResult.skipped}`);
				} catch (error) {
					console.error("❌ Auto bridge processing failed:", error);
				}

				// 🔥 检查桥接订单状态
				console.log("Checking bridge order status...");
				try {
					const orderResult = await checkBridgeOrderStatus(env);
					console.log(`✅ Bridge orders: checked ${orderResult.checked}, completed ${orderResult.completed}, pending ${orderResult.stillPending}, failed ${orderResult.failed}`);
				} catch (error) {
					console.error("❌ Bridge order check failed:", error);
				}

				// 🔥 Solana 非 USDC 入金 → 自动 Jupiter Swap 为 USDC
				console.log("💱 Auto-swapping Solana non-USDC deposits...");
				try {
					const depositSwapResult = await processDepositAutoSwaps(drizzleD1(env.D1_COBO_DATABASE!, { schema: coboDatabaseSchema }), env);
					console.log(`✅ Deposit auto-swap: scanned ${depositSwapResult.scanned}, submitted ${depositSwapResult.submitted}, skipped ${depositSwapResult.skipped}, failed ${depositSwapResult.failed}`);
				} catch (error) {
					console.error("❌ Deposit auto-swap failed:", error);
				}

				// 🔥 Swap 订单状态跟踪（确认已提交的 swap）
				console.log("🔄 Processing pending swap orders...");
				try {
					const swapResult = await processSwapOrders(drizzleD1(env.D1_COBO_DATABASE!, { schema: coboDatabaseSchema }), env);
					console.log(`✅ Swap orders: processed ${swapResult.processed}, completed ${swapResult.completed}, failed ${swapResult.failed}`);
				} catch (error) {
					console.error("❌ Swap order processing failed:", error);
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
		}
	},
} satisfies ExportedHandler<Env>;

