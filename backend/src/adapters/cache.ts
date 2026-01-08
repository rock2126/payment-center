/**
 * Cache Adapter
 * 
 * 封装 Redis 连接，提供与 Cloudflare KV 兼容的接口
 */

import Redis from 'ioredis'

export interface CacheAdapter {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
  list(options?: { prefix?: string }): Promise<{ keys: Array<{ name: string }> }>
}

/**
 * 创建缓存适配器（兼容 Cloudflare KV 接口）
 * @param redisUrl Redis 连接字符串
 * @returns CacheAdapter 实例
 */
export function createCacheAdapter(redisUrl: string): CacheAdapter {
  const redis = new Redis(redisUrl, {
    retryStrategy: (times) => {
      const delay = Math.min(times * 50, 2000)
      return delay
    },
    maxRetriesPerRequest: 3,
  })

  redis.on('error', (err) => {
    console.error('Redis connection error:', err)
  })

  redis.on('connect', () => {
    console.log('✅ Redis connected successfully')
  })

  return {
    async get(key: string): Promise<string | null> {
      try {
        return await redis.get(key)
      } catch (error) {
        console.error(`Cache get error for key ${key}:`, error)
        return null
      }
    },

    async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
      try {
        if (options?.expirationTtl) {
          await redis.setex(key, options.expirationTtl, value)
        } else {
          await redis.set(key, value)
        }
      } catch (error) {
        console.error(`Cache put error for key ${key}:`, error)
        throw error
      }
    },

    async delete(key: string): Promise<void> {
      try {
        await redis.del(key)
      } catch (error) {
        console.error(`Cache delete error for key ${key}:`, error)
        throw error
      }
    },

    async list(options?: { prefix?: string }): Promise<{ keys: Array<{ name: string }> }> {
      try {
        const pattern = options?.prefix ? `${options.prefix}*` : '*'
        const keys = await redis.keys(pattern)
        return {
          keys: keys.map(name => ({ name }))
        }
      } catch (error) {
        console.error('Cache list error:', error)
        return { keys: [] }
      }
    }
  }
}

/**
 * 关闭 Redis 连接
 */
export async function closeCacheAdapter(adapter: CacheAdapter): Promise<void> {
  // Redis 客户端需要显式关闭
  const redis = (adapter as any).redis
  if (redis && typeof redis.quit === 'function') {
    await redis.quit()
  }
}
