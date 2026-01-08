/**
 * Main Server Entry Point - Standalone Deployment
 * 
 * 使用 Bun runtime，支持独立服务器部署
 * 替代 Cloudflare Workers
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { prettyJSON } from 'hono/pretty-json'
import { timing } from 'hono/timing'
import { CronJob } from 'cron'

// Adapters
import { createDatabaseAdapter, createPrivyDatabaseAdapter } from './adapters/database'
import { createCacheAdapter } from './adapters/cache'
import { loadEnv } from './adapters/env'

// Routes
import { D1Agent } from './mcp/routes'
import { createDBRoutes } from './database/routes'
import { createCacheRoutes } from './cache/routes'
import { createIndexerRoutes } from './containers'
import { createNeonCommissionRoutes } from './neon/commission-routes'
import tronWalletRoutes from './routes/tron-wallet'
import tronTransactionRoutes from './routes/tron-transaction'
import solanaWalletRoutes from './routes/solana-wallet'
import solanaWalletBridgeRoutes from './routes/solana-wallet-bridge'
import serverWalletRoutes from './routes/server-wallet'
import privyWebhooksRoutes from './routes/privy-webhooks'
import walletSponsorRoutes from './routes/wallet-sponsor'
import debridgeMonitorRoutes from './routes/debridge-monitor'
import debridgeBridgeRoutes from './routes/debridge-bridge'
import { createCoboRoutes } from './routes/privy-routes'
import depositMonitorRoutes from './routes/deposit-monitor'
import serverWalletBridgeRoutes from './routes/server-wallet-bridge'
import autoBridgeRoutes, { processPendingBridges, checkBridgeOrderStatus } from './routes/auto-bridge'
import { processTronBridgeTasks } from './cron/tron-bridge-processor'

// 加载环境变量
const serverEnv = loadEnv()
console.log('🔧 Environment loaded:', {
  NODE_ENV: serverEnv.NODE_ENV,
  PORT: serverEnv.PORT,
  DATABASE: serverEnv.DATABASE_URL ? '✅' : '❌',
  REDIS: serverEnv.REDIS_URL,
})

// 初始化适配器
console.log('🔌 Initializing adapters...')
const database = createDatabaseAdapter(serverEnv.DATABASE_URL)
const privyDatabase = createPrivyDatabaseAdapter(serverEnv.PRIVY_DATABASE_URL)
const cache = createCacheAdapter(serverEnv.REDIS_URL)
console.log('✅ Adapters initialized')

// 创建兼容 Cloudflare Workers 的 Env 对象
const createEnv = () => ({
  D1_DATABASE: database.query as any, // Drizzle ORM instance
  D1_PRIVY_DATABASE: privyDatabase.query as any,
  KV: cache as any,
  HYPERDRIVE: undefined, // 不再需要 Hyperdrive，直接用 PostgreSQL
  KEY: serverEnv.KEY,
  NODE_ENV: serverEnv.NODE_ENV,
  SUBGRAPH_URL: serverEnv.SUBGRAPH_URL,
  SUBSTREAMS_INDEXER_CONTAINER: undefined,
  SUBSTREAMS_ENDPOINT: undefined,
  SUBSTREAMS_JWT_TOKEN: undefined,
  SOLANA_RPC_URL: serverEnv.SOLANA_RPC_URL,
  SOLANA_DEVNET_RPC_URL: serverEnv.SOLANA_DEVNET_RPC_URL,
  SOLANA_CLUSTER: serverEnv.SOLANA_CLUSTER,
  BSC_MAINNET_RPC_URL: serverEnv.BSC_MAINNET_RPC_URL,
  BSC_TESTNET_RPC_URL: serverEnv.BSC_TESTNET_RPC_URL,
  ETHEREUM_RPC_URL: serverEnv.ETHEREUM_RPC_URL,
  ARBITRUM_RPC_URL: serverEnv.ARBITRUM_RPC_URL,
  PRIVY_APP_ID: serverEnv.PRIVY_APP_ID,
  PRIVY_APP_SECRET: serverEnv.PRIVY_APP_SECRET,
  PRIVY_CLIENT_ID: serverEnv.PRIVY_CLIENT_ID,
  SESSION_SIGNER_ID: serverEnv.SESSION_SIGNER_ID,
  SESSION_SIGNER_PRIVATE_KEY: serverEnv.SESSION_SIGNER_PRIVATE_KEY,
  PRIVY_WEBHOOK_SIGNING_KEY: serverEnv.PRIVY_WEBHOOK_SIGNING_KEY,
  TRONGRID_API_KEY: serverEnv.TRONGRID_API_KEY,
  ANKR_API_KEY: serverEnv.ANKR_API_KEY,
  TRON_OKX_SPONSOR_PRIVATE_KEY: serverEnv.TRON_OKX_SPONSOR_PRIVATE_KEY,
  TRON_FAUCET_PRIVATE_KEY: serverEnv.TRON_FAUCET_PRIVATE_KEY,
  TRON_INITIAL_FUNDING: serverEnv.TRON_INITIAL_FUNDING,
  TRON_BRIDGE_FEE_LIMIT: serverEnv.TRON_BRIDGE_FEE_LIMIT,
  DEBRIDGE_SLIPPAGE: serverEnv.DEBRIDGE_SLIPPAGE,
  LB_LD_WALLET_ADDRESS: serverEnv.LB_LD_WALLET_ADDRESS,
  LB_LD_WALLET_PRIVATE_KEY: serverEnv.LB_LD_WALLET_PRIVATE_KEY,
  COBO_APP_KEY: serverEnv.COBO_APP_KEY,
  COBO_APP_SECRET: serverEnv.COBO_APP_SECRET,
  COBO_ORG_ID: serverEnv.COBO_ORG_ID,
  COBO_VAULT_ID: serverEnv.COBO_VAULT_ID,
  JUPITER_API_BASE_URL: serverEnv.JUPITER_API_BASE_URL,
  JUPITER_LITE_API_BASE_URL: serverEnv.JUPITER_LITE_API_BASE_URL,
  JUPITER_LEND_API_BASE_URL: serverEnv.JUPITER_LEND_API_BASE_URL,
})

// 创建 Hono 应用
const app = new Hono()

// 全局中间件
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
}))
app.use('*', logger())
app.use('*', prettyJSON())
app.use('*', timing())

// 注入环境变量到上下文
app.use('*', async (c, next) => {
  c.set('env', createEnv())
  await next()
})

// 健康检查
app.get('/health', (c) => {
  return c.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: '2.0.0-standalone',
    runtime: 'bun',
  })
})

// 根路由
app.get('/', (c) => {
  return c.json({
    message: 'Mars Backend - Standalone Server',
    version: '2.0.0',
    runtime: 'bun',
    docs: '/api/docs',
  })
})

// 注册路由
console.log('📍 Registering routes...')

app.route('/mcp', D1Agent)
app.route('/v1/api/db', createDBRoutes())
app.route('/v1/api/cache', createCacheRoutes())
app.route('/api/indexer', createIndexerRoutes())
app.route('/api/neon/commission', createNeonCommissionRoutes())

// Privy & Wallet routes
app.route('/api/tron', tronWalletRoutes)
app.route('/api/tron/transaction', tronTransactionRoutes)
app.route('/api/solana', solanaWalletRoutes)
app.route('/api/solana/bridge', solanaWalletBridgeRoutes)
app.route('/api/server-wallet', serverWalletRoutes)
app.route('/api/webhooks/privy', privyWebhooksRoutes)
app.route('/api/wallet-sponsor', walletSponsorRoutes)

// Bridge & Deposit routes
app.route('/api/debridge/monitor', debridgeMonitorRoutes)
app.route('/api/debridge/bridge', debridgeBridgeRoutes)
app.route('/api/v1', createCoboRoutes())
app.route('/api/deposit-monitor', depositMonitorRoutes)
app.route('/api/server-wallet/bridge', serverWalletBridgeRoutes)
app.route('/api/auto-bridge', autoBridgeRoutes)

console.log('✅ Routes registered')

// ==================== Cron Jobs ====================

console.log('⏰ Setting up cron jobs...')

// Cron 1: 每 1 分钟 - Auto bridge processing & deposit monitoring
new CronJob('*/1 * * * *', async () => {
  const env = createEnv()
  console.log('🌉 [CRON] Processing auto bridges...')
  
  try {
    const bridgeResult = await processPendingBridges(env)
    console.log(`✅ Auto bridge: processed ${bridgeResult.processed}, success ${bridgeResult.success}`)
  } catch (error) {
    console.error('❌ Auto bridge processing failed:', error)
  }

  try {
    const orderResult = await checkBridgeOrderStatus(env)
    console.log(`✅ Bridge orders: checked ${orderResult.checked}, completed ${orderResult.completed}`)
  } catch (error) {
    console.error('❌ Bridge order status check failed:', error)
  }
}, null, true, 'UTC')

// Cron 2: 每 2 分钟 - Tron two-hop bridge processing
new CronJob('*/2 * * * *', async () => {
  const env = createEnv()
  console.log('🔄 [CRON] Processing Tron bridge tasks...')
  
  try {
    await processTronBridgeTasks(env)
    console.log('✅ Tron bridge tasks processed')
  } catch (error) {
    console.error('❌ Tron bridge processing failed:', error)
  }
}, null, true, 'UTC')

console.log('✅ Cron jobs started')

// ==================== 启动服务器 ====================

const server = Bun.serve({
  port: serverEnv.PORT,
  fetch: app.fetch,
  
  // WebSocket 支持（如果需要）
  websocket: {
    open(ws) {
      console.log('WebSocket connected')
    },
    message(ws, message) {
      console.log('WebSocket message:', message)
    },
    close(ws) {
      console.log('WebSocket disconnected')
    },
  },
})

console.log(`
🚀 Mars Backend Server is running!
📍 URL: http://localhost:${server.port}
🏥 Health: http://localhost:${server.port}/health
📚 Environment: ${serverEnv.NODE_ENV}
⚡️ Runtime: Bun ${Bun.version}
`)

// 优雅关闭
process.on('SIGTERM', async () => {
  console.log('⏹️  Shutting down gracefully...')
  
  // 关闭数据库连接
  await database.close()
  await privyDatabase.close()
  
  console.log('👋 Server stopped')
  process.exit(0)
})
