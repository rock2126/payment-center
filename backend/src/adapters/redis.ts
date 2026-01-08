/**
 * Redis Adapter
 * 
 * 统一的 Redis 获取接口，适用于 standalone 模式
 */

import Redis from 'ioredis';
import type { Env } from '../index';
import { getStandaloneContext } from '../standalone/context';

let _redis: Redis | null = null;

/**
 * 获取 Redis 连接
 * 优先从 standalone context 获取，否则从 env.REDIS 获取
 */
export async function getRedis(env: Env): Promise<Redis> {
  // 尝试从 standalone context 获取
  try {
    const ctx = getStandaloneContext();
    if (ctx?.redis) {
      return ctx.redis;
    }
  } catch (e) {
    // Context 尚未初始化，继续尝试其他方式
  }

  // 尝试从 env 获取
  if ((env as any).REDIS && (env as any).REDIS instanceof Redis) {
    return (env as any).REDIS;
  }

  // 创建新连接（单例）
  if (!_redis) {
    const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
    _redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      retryStrategy: (times) => {
        if (times > 3) return null;
        return Math.min(times * 100, 2000);
      },
    });
  }

  return _redis;
}

/**
 * 同步获取 Redis 连接（用于兼容旧代码）
 * 注意：只在 standalone context 已初始化时可用
 */
export function getRedisSync(env: Env): Redis | null {
  try {
    const ctx = getStandaloneContext();
    if (ctx?.redis) {
      return ctx.redis;
    }
  } catch (e) {
    // Context 尚未初始化
  }

  if ((env as any).REDIS && (env as any).REDIS instanceof Redis) {
    return (env as any).REDIS;
  }

  return _redis;
}
