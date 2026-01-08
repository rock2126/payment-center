/**
 * Standalone Server Context
 * Initialize PostgreSQL, Redis, and KV services for standalone deployment
 */

import { Pool } from 'pg';
import Redis from 'ioredis';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createKVService, KVService } from '../services/kv';
import { WalletMappingService } from '../services/wallet-mapping';
import * as schema from '../database/postgres-schema';
import * as privySchema from '../database/privy-schema';
import { startCronJobs, stopCronJobs } from './cron';
import type { Env } from '../index';

/**
 * Standalone server context (injected into Hono context)
 */
export interface StandaloneContext {
  db: ReturnType<typeof drizzle<typeof schema>>;
  privyDb: ReturnType<typeof drizzle<typeof privySchema>>;
  redis: Redis;
  kv: KVService;
  walletService: WalletMappingService;
  pgPool: Pool;
  privyPool: Pool;
}

let _context: StandaloneContext | null = null;

/**
 * Initialize standalone context (called once at startup)
 */
export async function initStandaloneContext(): Promise<StandaloneContext> {
  if (_context) {
    return _context;
  }

  console.log('[Standalone] Initializing server context...');

  // Initialize PostgreSQL pools
  const pgPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });

  const privyPool = new Pool({
    connectionString: process.env.PRIVY_DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });

  // Initialize Drizzle ORM
  const db = drizzle(pgPool, { schema });
  const privyDb = drizzle(privyPool, { schema: privySchema });

  // Initialize Redis
  const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
    maxRetriesPerRequest: 3,
    retryStrategy: (times) => {
      if (times > 3) return null;
      return Math.min(times * 100, 2000);
    },
  });

  // Initialize KV service (hybrid: Redis + PostgreSQL)
  const kv = createKVService({
    type: 'hybrid',
    redis,
    pool: pgPool,
  });

  // Initialize WalletMappingService
  const walletService = new WalletMappingService(privyDb);

  _context = {
    db,
    privyDb,
    redis,
    kv,
    walletService,
    pgPool,
    privyPool,
  };

  console.log('[Standalone] ✅ Context initialized successfully');

  // 启动 cron 任务
  const env: Env = {
    DB: db as any,
    PRIVY_DB: privyDb as any,
    REDIS: redis,
    KV: kv as any,
    walletService: walletService as any,
    PRIVY_APP_ID: process.env.PRIVY_APP_ID || '',
    PRIVY_APP_SECRET: process.env.PRIVY_APP_SECRET || '',
    PRIVY_EMBEDDED_WALLET_SECRET: process.env.PRIVY_EMBEDDED_WALLET_SECRET || '',
    JWT_SECRET: process.env.JWT_SECRET || '',
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  };

  startCronJobs(env);
  console.log('[Standalone] ✅ Cron jobs started');

  return _context;
}

/**
 * Get standalone context (throws if not initialized)
 */
export function getStandaloneContext(): StandaloneContext {
  if (!_context) {
    throw new Error('Standalone context not initialized. Call initStandaloneContext() first.');
  }
  return _context;
}

/**
 * Cleanup function (for graceful shutdown)
 */
export async function cleanupStandaloneContext(): Promise<void> {
  if (!_context) return;

  console.log('[Standalone] Cleaning up context...');

  // 停止 cron 任务
  stopCronJobs();

  await _context.redis.quit();
  await _context.pgPool.end();
  await _context.privyPool.end();

  _context = null;

  console.log('[Standalone] ✅ Context cleaned up');
}
