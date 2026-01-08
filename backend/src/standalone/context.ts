/**
 * Standalone Server Context
 * Initialize PostgreSQL, Redis, and KV services for standalone deployment
 */

import { Pool } from 'pg';
import Redis from 'ioredis';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createKVService, KVService } from '../services/kv';
import * as schema from '../database/postgres-schema';
import * as privySchema from '../database/privy-schema';

/**
 * Standalone server context (injected into Hono context)
 */
export interface StandaloneContext {
  db: ReturnType<typeof drizzle<typeof schema>>;
  privyDb: ReturnType<typeof drizzle<typeof privySchema>>;
  redis: Redis;
  kv: KVService;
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

  _context = {
    db,
    privyDb,
    redis,
    kv,
    pgPool,
    privyPool,
  };

  console.log('[Standalone] ✅ Context initialized successfully');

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

  await _context.redis.quit();
  await _context.pgPool.end();
  await _context.privyPool.end();

  _context = null;

  console.log('[Standalone] ✅ Context cleaned up');
}
