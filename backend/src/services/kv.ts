/**
 * KV Service - Cloudflare KV migration to PostgreSQL/Redis
 * 
 * Provides a unified KV interface for all routes, replacing env.KV
 */

import { createKVAdapter, type KVAdapter } from '../adapters/kv';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

/**
 * KV Service class - wraps KVAdapter with convenience methods
 */
export class KVService {
  private adapter: KVAdapter;

  constructor(adapter: KVAdapter) {
    this.adapter = adapter;
  }

  /**
   * Get value by key
   */
  async get(key: string): Promise<string | null> {
    return await this.adapter.get(key);
  }

  /**
   * Get and parse JSON value
   */
  async getJSON<T = any>(key: string): Promise<T | null> {
    const value = await this.adapter.get(key);
    if (!value) return null;
    try {
      return JSON.parse(value) as T;
    } catch (error) {
      console.error(`[KV] Failed to parse JSON for key ${key}:`, error);
      return null;
    }
  }

  /**
   * Put value with optional TTL
   */
  async put(
    key: string,
    value: string,
    options?: {
      expirationTtl?: number;
      expiration?: number;
      metadata?: Record<string, any>;
    }
  ): Promise<void> {
    await this.adapter.put(key, value, options);
  }

  /**
   * Put JSON value with optional TTL
   */
  async putJSON<T = any>(
    key: string,
    value: T,
    options?: {
      expirationTtl?: number;
      expiration?: number;
      metadata?: Record<string, any>;
    }
  ): Promise<void> {
    await this.adapter.put(key, JSON.stringify(value), options);
  }

  /**
   * Delete key
   */
  async delete(key: string): Promise<void> {
    await this.adapter.delete(key);
  }

  /**
   * List keys by prefix
   */
  async list(options: { prefix: string; limit?: number; cursor?: string }) {
    return await this.adapter.list(options);
  }

  /**
   * Get all keys with prefix (handles pagination automatically)
   */
  async getAllKeys(prefix: string): Promise<string[]> {
    const allKeys: string[] = [];
    let cursor: string | undefined = undefined;
    
    do {
      const result = await this.adapter.list({ prefix, cursor });
      allKeys.push(...result.keys.map(k => k.name));
      cursor = result.list_complete ? undefined : result.cursor;
    } while (cursor);
    
    return allKeys;
  }

  /**
   * Check if key exists
   */
  async exists(key: string): Promise<boolean> {
    const value = await this.adapter.get(key);
    return value !== null;
  }

  /**
   * Atomic increment (Redis only - for PostgreSQL, use with caution)
   */
  async increment(key: string, delta: number = 1): Promise<number> {
    // This is a simplified version - for production, use Redis INCR
    const current = await this.getJSON<number>(key);
    const newValue = (current || 0) + delta;
    await this.putJSON(key, newValue);
    return newValue;
  }
}

/**
 * Create KV service instance
 */
export function createKVService(options: {
  type: 'redis' | 'postgresql' | 'hybrid';
  redis?: Redis;
  pool?: Pool;
}): KVService {
  const adapter = createKVAdapter(options.type, options);
  return new KVService(adapter);
}
