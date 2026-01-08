/**
 * KV Storage Adapter
 * 
 * 提供统一的 KV 接口，支持多种后端实现：
 * - Redis: 用于临时数据、缓存
 * - PostgreSQL: 用于需要持久化的数据
 */

import type { Redis } from 'ioredis';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

export interface KVListResult {
  keys: Array<{ name: string }>;
  cursor?: string;
  list_complete: boolean;
}

export interface KVPutOptions {
  expirationTtl?: number; // TTL in seconds
  expiration?: number;    // Absolute timestamp
  metadata?: Record<string, any>;
}

/**
 * KV 适配器接口
 */
export interface KVAdapter {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: KVPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<KVListResult>;
}

/**
 * Redis KV 适配器
 * 用于临时数据、会话、缓存等
 */
export class RedisKVAdapter implements KVAdapter {
  constructor(private redis: Redis) {}

  async get(key: string): Promise<string | null> {
    return await this.redis.get(key);
  }

  async put(key: string, value: string, options?: KVPutOptions): Promise<void> {
    if (options?.expirationTtl) {
      await this.redis.setex(key, options.expirationTtl, value);
    } else if (options?.expiration) {
      const ttl = Math.max(1, Math.floor((options.expiration * 1000 - Date.now()) / 1000));
      await this.redis.setex(key, ttl, value);
    } else {
      await this.redis.set(key, value);
    }
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(key);
  }

  async list(options: { prefix: string; limit?: number; cursor?: string }): Promise<KVListResult> {
    const limit = options.limit || 1000;
    const cursor = options.cursor || '0';
    
    // 使用 SCAN 代替 KEYS (更安全，不会阻塞)
    const [nextCursor, keys] = await this.redis.scan(
      cursor,
      'MATCH',
      `${options.prefix}*`,
      'COUNT',
      limit
    );

    return {
      keys: keys.map(name => ({ name })),
      cursor: nextCursor,
      list_complete: nextCursor === '0',
    };
  }
}

/**
 * PostgreSQL KV 适配器
 * 用于需要持久化的键值对数据
 * 
 * 注意：此适配器需要一个 kv_store 表：
 * CREATE TABLE kv_store (
 *   key TEXT PRIMARY KEY,
 *   value TEXT NOT NULL,
 *   expires_at TIMESTAMP,
 *   metadata JSONB,
 *   created_at TIMESTAMP DEFAULT NOW(),
 *   updated_at TIMESTAMP DEFAULT NOW()
 * );
 * CREATE INDEX idx_kv_prefix ON kv_store (key text_pattern_ops);
 * CREATE INDEX idx_kv_expires ON kv_store (expires_at) WHERE expires_at IS NOT NULL;
 */
export class PostgreSQLKVAdapter implements KVAdapter {
  constructor(private pool: Pool) {}

  async get(key: string): Promise<string | null> {
    const result = await this.pool.query(
      `SELECT value FROM kv_store 
       WHERE key = $1 
       AND (expires_at IS NULL OR expires_at > NOW())`,
      [key]
    );
    return result.rows[0]?.value || null;
  }

  async put(key: string, value: string, options?: KVPutOptions): Promise<void> {
    let expiresAt: Date | null = null;
    
    if (options?.expirationTtl) {
      expiresAt = new Date(Date.now() + options.expirationTtl * 1000);
    } else if (options?.expiration) {
      expiresAt = new Date(options.expiration * 1000);
    }

    await this.pool.query(
      `INSERT INTO kv_store (key, value, expires_at, metadata, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (key) 
       DO UPDATE SET 
         value = EXCLUDED.value,
         expires_at = EXCLUDED.expires_at,
         metadata = EXCLUDED.metadata,
         updated_at = NOW()`,
      [key, value, expiresAt, options?.metadata ? JSON.stringify(options.metadata) : null]
    );
  }

  async delete(key: string): Promise<void> {
    await this.pool.query('DELETE FROM kv_store WHERE key = $1', [key]);
  }

  async list(options: { prefix: string; limit?: number }): Promise<KVListResult> {
    const limit = options.limit || 1000;
    
    const result = await this.pool.query(
      `SELECT key FROM kv_store 
       WHERE key LIKE $1
       AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY key
       LIMIT $2`,
      [`${options.prefix}%`, limit]
    );

    return {
      keys: result.rows.map(row => ({ name: row.key })),
      list_complete: result.rows.length < limit,
    };
  }
}

/**
 * 组合 KV 适配器
 * 优先使用 Redis（快速），失败后回退到 PostgreSQL（持久化）
 */
export class HybridKVAdapter implements KVAdapter {
  constructor(
    private redis: RedisKVAdapter,
    private postgres: PostgreSQLKVAdapter
  ) {}

  async get(key: string): Promise<string | null> {
    try {
      return await this.redis.get(key);
    } catch (error) {
      console.warn('[KV] Redis get failed, falling back to PostgreSQL:', error);
      return await this.postgres.get(key);
    }
  }

  async put(key: string, value: string, options?: KVPutOptions): Promise<void> {
    // 写入双份：Redis + PostgreSQL
    await Promise.all([
      this.redis.put(key, value, options).catch(err => 
        console.error('[KV] Redis put failed:', err)
      ),
      this.postgres.put(key, value, options).catch(err =>
        console.error('[KV] PostgreSQL put failed:', err)
      ),
    ]);
  }

  async delete(key: string): Promise<void> {
    await Promise.all([
      this.redis.delete(key),
      this.postgres.delete(key),
    ]);
  }

  async list(options: { prefix: string; limit?: number }): Promise<KVListResult> {
    try {
      return await this.redis.list(options);
    } catch (error) {
      console.warn('[KV] Redis list failed, falling back to PostgreSQL:', error);
      return await this.postgres.list(options);
    }
  }
}

/**
 * 创建 KV 适配器工厂
 */
export function createKVAdapter(type: 'redis' | 'postgresql' | 'hybrid', options: {
  redis?: Redis;
  pool?: Pool;
}): KVAdapter {
  switch (type) {
    case 'redis':
      if (!options.redis) throw new Error('Redis client required for Redis KV adapter');
      return new RedisKVAdapter(options.redis);
    
    case 'postgresql':
      if (!options.pool) throw new Error('PostgreSQL pool required for PostgreSQL KV adapter');
      return new PostgreSQLKVAdapter(options.pool);
    
    case 'hybrid':
      if (!options.redis || !options.pool) {
        throw new Error('Both Redis and PostgreSQL required for Hybrid KV adapter');
      }
      return new HybridKVAdapter(
        new RedisKVAdapter(options.redis),
        new PostgreSQLKVAdapter(options.pool)
      );
    
    default:
      throw new Error(`Unknown KV adapter type: ${type}`);
  }
}
