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

// Standalone context
import { initStandaloneContext, cleanupStandaloneContext } from './standalone/context'
import { standaloneMiddleware } from './standalone/middleware'
import { loadEnv } from './adapters/env'

// Routes
import { createDBRoutes } from './database/routes'
import { createCacheRoutes } from './cache/routes'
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

// Load environment
const serverEnv = loadEnv()
console.log('🔧 Environment loaded:', {
  NODE_ENV: serverEnv.NODE_ENV,
  PORT: serverEnv.PORT,
  DATABASE: serverEnv.DATABASE_URL ? '✅' : '❌',
  PRIVY_DATABASE: serverEnv.PRIVY_DATABASE_URL ? '✅' : '❌',
  REDIS: serverEnv.REDIS_URL,
})

// Initialize standalone context (PostgreSQL + Redis + KV)
console.log('🔌 Initializing standalone context...')
await initStandaloneContext()
console.log('✅ Context initialized')

// Create Hono app
const app = new Hono()

// Global middleware
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
}))
app.use('*', logger())
app.use('*', prettyJSON())
app.use('*', timing())

// Inject standalone services (PostgreSQL, Redis, KV)
app.use('*', standaloneMiddleware)

// Health check
app.get('/health', (c) => {
  return c.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: '2.0.0-standalone',
    runtime: 'bun',
    services: {
      postgresql: 'connected',
      redis: 'connected',
      kv: 'hybrid',
    },
  })
})

// Root route
app.get('/', (c) => {
  return c.json({
    message: 'Mars Backend - Standalone Server',
    version: '2.0.0',
    runtime: 'bun',
    docs: '/api/docs',
  })
})

// Register routes
console.log('📍 Registering routes...')

app.route('/v1/api/db', createDBRoutes())
app.route('/v1/api/cache', createCacheRoutes())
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

// ==================== Cron Jobs (DISABLED FOR NOW) ====================
// TODO: Enable after KV migration is complete

// console.log('⏰ Setting up cron jobs...')

// Cron 1: Every 1 minute - Auto bridge processing & deposit monitoring
// new CronJob('*/1 * * * *', async () => {
//   console.log('🌉 [CRON] Processing auto bridges...')
//   
//   try {
//     const bridgeResult = await processPendingBridges(env)
//     console.log(`✅ Auto bridge: processed ${bridgeResult.processed}`)
//   } catch (error) {
//     console.error('❌ Auto bridge processing failed:', error)
//   }
// }, null, true, 'UTC')

// Cron 2: Every 2 minutes - Tron two-hop bridge processing  
// new CronJob('*/2 * * * *', async () => {
//   console.log('🔄 [CRON] Processing Tron bridge tasks...')
//   
//   try {
//     await processTronBridgeTasks(env)
//     console.log('✅ Tron bridge tasks processed')
//   } catch (error) {
//     console.error('❌ Tron bridge processing failed:', error)
//   }
// }, null, true, 'UTC')

// console.log('✅ Cron jobs started')

// ==================== Start Server ====================

const server = Bun.serve({
  port: serverEnv.PORT,
  fetch: app.fetch,
})

console.log(`
🚀 Mars Backend Server is running!
📍 URL: http://localhost:${server.port}
🏥 Health: http://localhost:${server.port}/health
📚 Environment: ${serverEnv.NODE_ENV}
⚡️ Runtime: Bun ${Bun.version}
🗄️  PostgreSQL: mars_backend + mars_privy
🔴 Redis: ${serverEnv.REDIS_URL}
🔑 KV: Hybrid (Redis + PostgreSQL)
`)

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('⏹️  Shutting down gracefully...')
  
  await cleanupStandaloneContext()
  
  console.log('👋 Server stopped')
  process.exit(0)
})

