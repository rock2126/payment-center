import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { prettyJSON } from 'hono/pretty-json';
import { timing } from 'hono/timing';
// DISABLED: DEX routes cause startup timeout
// import { createDexRoutes } from './dex/routes';
import { D1Agent } from './mcp/routes';
import { createDBRoutes } from './database/routes';
import { createCacheRoutes } from './cache/routes';
// Lazy load heavy services to reduce Worker startup time
// import { runCacheWarming } from './cache/warmer';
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
import serverWalletRoutes from './routes/server-wallet';
import privyWebhooksRoutes from './routes/privy-webhooks';
import walletSponsorRoutes from './routes/wallet-sponsor';
import debridgeMonitorRoutes, { checkPendingOrders } from './routes/debridge-monitor';
import debridgeBridgeRoutes, { checkPendingBridgeOrders } from './routes/debridge-bridge';
import { createCoboRoutes } from './routes/cobo-routes';
import { createWebSocketRoutes, WebSocketDO } from './websocket';
import depositMonitorRoutes from './routes/deposit-monitor';
import serverWalletBridgeRoutes from './routes/server-wallet-bridge';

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
	SOLANA_RPC_URL?: string;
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
	TRON_SPONSOR_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_SPONSOR_PRIVATE_KEY
	TRON_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put TRON_FAUCET_PRIVATE_KEY
	TRON_INITIAL_FUNDING?: string; // Initial TRX amount for new wallets
	MAX_SPONSORED_TX_PER_DAY?: string; // Rate limit for sponsored transactions
	// Ethereum Faucet (for new wallet funding)
	ETHEREUM_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put ETHEREUM_FAUCET_PRIVATE_KEY
	ETHEREUM_RPC_URL?: string; // Ethereum RPC endpoint
	ETHEREUM_INITIAL_FUNDING?: string; // Initial ETH amount for new wallets (default: 0.001 ETH)
	// Solana Faucet (for new wallet funding)
	SOLANA_FAUCET_PRIVATE_KEY?: string; // Set via: wrangler secret put SOLANA_FAUCET_PRIVATE_KEY
	SOLANA_INITIAL_FUNDING?: string; // Initial SOL amount for new wallets (default: 0.01 SOL)
	// Privy Webhooks
	PRIVY_WEBHOOK_SIGNING_KEY?: string; // Set via: wrangler secret put PRIVY_WEBHOOK_SIGNING_KEY
	// Cobo WaaS 2.0 Configuration
	COBO_API_KEY?: string; // Set via: wrangler secret put COBO_API_KEY
	COBO_API_SECRET?: string; // Set via: wrangler secret put COBO_API_SECRET
	COBO_WEBHOOK_PUBKEY?: string; // Cobo Portal 公钥，用于验证 Webhook 签名
	COBO_ENV?: string; // production or development
	D1_COBO_DATABASE?: D1Database; // Separate D1 database for Cobo charging/withdrawal system
	// WebSocket Durable Object
	WEBSOCKET_DO?: DurableObjectNamespace;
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

// Root endpoint
app.get('/', (c) => {
	return c.json({
		message: 'DEX Backend API - Powered by Hono',
		status: 'ok',
		timestamp: new Date().toISOString(),
		version: '2.0.0',
		framework: 'hono',
		architecture: 'pure-graphql'
	});
});

// Health check endpoint  
app.get('/health', (c) => {
	return c.json({
		status: 'ok',
		timestamp: new Date().toISOString(),
		services: ['d1', 'kv', 'dex-graphql', 'mars-lifi'],
		architecture: 'pure-graphql',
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

// Mount sub-routes
// DISABLED: DEX routes cause startup timeout due to GraphQL client initialization
// app.route('/dex', createDexRoutes());
app.route('/mcp', createDBRoutes());
app.route('/cache', createCacheRoutes());
// DISABLED: Mars routes may also cause startup timeout
// app.route('/mars', createMarsRoutes());
// app.route('/v1/api/mars', createMarsRoutes()); // V1 API compatibility
app.route('/api/neon', createNeonCommissionRoutes());
app.route('/api/tron-wallet', tronWalletRoutes); // TRON wallet creation (Privy Tier 2)
app.route('/api/tron-transaction', tronTransactionRoutes); // TRON transaction signing (Privy Tier 2)
app.route('/api/solana-wallet', solanaWalletRoutes); // Solana wallet - server-side custodial with social login
app.route('/api/server-wallet', serverWalletRoutes); // Generic server wallet for EVM chains (ethereum, arbitrum, bsc, etc.)
app.route('/webhooks', privyWebhooksRoutes); // Privy webhooks handler (event logging)
app.route('/api/wallet-sponsor', walletSponsorRoutes); // On-demand wallet sponsorship (gas funding)
app.route('/api/debridge-monitor', debridgeMonitorRoutes); // DeBridge order monitoring and auto-recharge
app.route('/api/debridge-bridge', debridgeBridgeRoutes); // DeBridge cross-chain bridging (consolidation & withdrawal)
app.route('/api/deposit-monitor', depositMonitorRoutes); // Multi-chain deposit monitoring
app.route('/api/server-wallet-bridge', serverWalletBridgeRoutes); // Server Wallet bridge to Solana
app.route('/api/v1', createCoboRoutes()); // Cobo WaaS 2.0 charging/withdrawal system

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

// Create routes for database and cache
// These routes are designed to be used with the Model Context Protocol (MCP)
// and provide a unified interface for database and cache operations.
app.route('/v1/api/d1', createDBRoutes());
app.route('/v1/api/cache', createCacheRoutes());

// Substreams Indexer routes
app.route('/v1/api/indexer', createIndexerRoutes());

// 404 handler
app.notFound((c) => {
	return c.json({ 
		error: 'Not Found',
		message: `Route ${c.req.method} ${c.req.path} not found`,
		timestamp: new Date().toISOString()
	}, 404);
});

// Error handler
app.onError((err, c) => {
	console.error('Unhandled error:', err);
	return c.json({
		error: 'Internal Server Error',
		message: err.message,
		timestamp: new Date().toISOString()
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
			case "*/1 * * * *": // Every 1 minute - Substreams batch indexing & cache warming & user positions sync & DeBridge monitoring
				// Only run Substreams sync if HYPERDRIVE is available
				if (env.HYPERDRIVE) {
					console.log("🔄 Running Substreams incremental sync...");
					try {
						const { runIncrementalSync } = await import('./services/substreamsIndexer');
						const stats = await runIncrementalSync(env);
						console.log(`✅ Synced ${stats.blocksProcessed} blocks, ${stats.eventsIndexed} events in ${stats.duration}ms`);
					} catch (error) {
						console.error("❌ Incremental sync failed:", error);
					}
				} else {
					console.log("⏭️ Skipping Substreams sync (HYPERDRIVE not configured)");
				}
				
				// 🔥 DeBridge 订单监控
				console.log("🔍 Checking DeBridge pending orders...");
				try {
					const result = await checkPendingOrders(env);
					console.log(`✅ DeBridge check: ${result.fulfilled} fulfilled, ${result.failed} failed, ${result.stillPending} still pending`);
				} catch (error) {
					console.error("❌ DeBridge order check failed:", error);
				}

				// 🔥 DeBridge 跨链桥接订单监控
				console.log("🔍 Checking DeBridge bridge orders...");
				try {
					const bridgeResult = await checkPendingBridgeOrders(env);
					console.log(`✅ DeBridge bridge: ${bridgeResult.quotesProcessed} quotes, ${bridgeResult.fulfilled} fulfilled, ${bridgeResult.failed} failed, ${bridgeResult.stillPending} still pending`);
				} catch (error) {
					console.error("❌ DeBridge bridge check failed:", error);
				}

				// 🔥 多链充值监控
				console.log("🔍 Scanning for deposits...");
				try {
					const { scanAllDeposits } = await import('./routes/deposit-monitor');
					const result = await scanAllDeposits(env);
					console.log(`✅ Deposit monitor: scanned ${result.scanned} wallets, detected ${result.deposits.length} deposits`);
				} catch (error) {
					console.error("❌ Deposit monitor scan failed:", error);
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

