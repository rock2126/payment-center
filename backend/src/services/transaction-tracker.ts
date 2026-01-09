/**
 * Transaction Tracker Service
 * 
 * 追踪所有链上交易的状态，使用 Redis 存储（替代 KV）
 * 由于我们使用自定义交易发送方式（不是 Privy Transaction API），
 * Privy 不会发送 transaction webhooks，所以我们需要自己追踪
 * 
 * 支持的状态:
 * - pending: 交易待处理
 * - broadcasted: 交易已广播到网络
 * - confirmed: 交易已确认
 * - failed: 交易失败
 * - reverted: 交易执行回滚
 */

import type { Env } from '../index';
import type { Redis } from 'ioredis';
import { getStandaloneContext } from '../standalone/context';

// Helper: Get Redis from context or env
function getRedis(env: Env): Redis | null {
  // 🔥 Use standalone context for Redis (Docker/Bun mode)
  const { redis } = getStandaloneContext();
  return redis || null;
}

export type TransactionStatus = 
  | 'pending'
  | 'broadcasted'
  | 'confirmed'
  | 'failed'
  | 'reverted'
  | 'replaced';

export type ChainType = 
  | 'ethereum'
  | 'arbitrum'
  | 'bsc'
  | 'base'
  | 'polygon'
  | 'tron'
  | 'solana';

export interface TransactionEvent {
  type: `transaction.${TransactionStatus}`;
  chain: ChainType;
  txHash: string;
  walletId?: string;
  walletAddress?: string;
  privyUserId?: string;
  fromAddress?: string;
  toAddress?: string;
  value?: string;
  status: TransactionStatus;
  blockNumber?: number;
  gasUsed?: string;
  errorMessage?: string;
  replacedByHash?: string;
  metadata?: Record<string, any>;
  timestamp: string;
}

/**
 * 记录交易事件到 KV
 */
export async function recordTransactionEvent(
  env: Env,
  event: Omit<TransactionEvent, 'timestamp'>
): Promise<string> {
  const timestamp = new Date().toISOString();
  const eventKey = `tx:event:${event.chain}:${event.txHash}:${event.status}:${Date.now()}`;
  
  const fullEvent: TransactionEvent = {
    ...event,
    timestamp,
  };

  // 保存事件到 Redis
  const redis = getRedis(env);
  if (redis) {
    await redis.setex(eventKey, 86400 * 90, JSON.stringify(fullEvent)); // 90天保留
  }

  // 更新交易最新状态到 Redis
  if (redis) {
    await redis.setex(
      `tx:status:${event.chain}:${event.txHash}`,
      86400 * 365, // 1年保留
      JSON.stringify({
        status: event.status,
        lastUpdate: timestamp,
        blockNumber: event.blockNumber,
        gasUsed: event.gasUsed,
        errorMessage: event.errorMessage,
      })
    );
  }

  console.log(`[TransactionTracker] 📝 Recorded ${event.status} event for ${event.chain} tx: ${event.txHash.substring(0, 20)}...`);
  
  return eventKey;
}

/**
 * 记录交易广播
 */
export async function trackTransactionBroadcasted(
  env: Env,
  params: {
    chain: ChainType;
    txHash: string;
    walletId?: string;
    walletAddress?: string;
    privyUserId?: string;
    fromAddress?: string;
    toAddress?: string;
    value?: string;
    metadata?: Record<string, any>;
  }
): Promise<string> {
  return recordTransactionEvent(env, {
    type: 'transaction.broadcasted',
    status: 'broadcasted',
    ...params,
  });
}

/**
 * 记录交易确认
 */
export async function trackTransactionConfirmed(
  env: Env,
  params: {
    chain: ChainType;
    txHash: string;
    blockNumber?: number;
    gasUsed?: string;
    metadata?: Record<string, any>;
  }
): Promise<string> {
  return recordTransactionEvent(env, {
    type: 'transaction.confirmed',
    status: 'confirmed',
    ...params,
  });
}

/**
 * 记录交易失败
 */
export async function trackTransactionFailed(
  env: Env,
  params: {
    chain: ChainType;
    txHash: string;
    errorMessage?: string;
    metadata?: Record<string, any>;
  }
): Promise<string> {
  return recordTransactionEvent(env, {
    type: 'transaction.failed',
    status: 'failed',
    ...params,
  });
}

/**
 * 记录交易回滚
 */
export async function trackTransactionReverted(
  env: Env,
  params: {
    chain: ChainType;
    txHash: string;
    errorMessage?: string;
    blockNumber?: number;
    gasUsed?: string;
    metadata?: Record<string, any>;
  }
): Promise<string> {
  return recordTransactionEvent(env, {
    type: 'transaction.reverted',
    status: 'reverted',
    ...params,
  });
}

/**
 * 获取交易状态
 */
export async function getTransactionStatus(
  env: Env,
  chain: ChainType,
  txHash: string
): Promise<{
  status: TransactionStatus;
  lastUpdate: string;
  blockNumber?: number;
  gasUsed?: string;
  errorMessage?: string;
} | null> {
  const redis = getRedis(env);
  if (!redis) return null;
  
  const data = await redis.get(`tx:status:${chain}:${txHash}`);
  return data ? JSON.parse(data) : null;
}

/**
 * 获取用户的所有交易事件
 */
export async function getUserTransactions(
  env: Env,
  privyUserId: string,
  chain?: ChainType,
  limit: number = 50
): Promise<TransactionEvent[]> {
  // 使用 list 来搜索用户的交易
  // 注意：这需要在记录时添加用户索引
  const prefix = chain 
    ? `tx:user:${privyUserId}:${chain}:`
    : `tx:user:${privyUserId}:`;
  
  const redis = getRedis(env);
  if (!redis) return [];

  // Use Redis SCAN to find keys
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [nextCursor, foundKeys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', limit);
    keys.push(...foundKeys);
    cursor = nextCursor;
    if (keys.length >= limit) break;
  } while (cursor !== '0');

  // Get values for all keys
  const events: TransactionEvent[] = [];
  for (const key of keys.slice(0, limit)) {
    const data = await redis.get(key);
    if (data) {
      events.push(JSON.parse(data));
    }
  }

  return events.sort((a, b) => 
    new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
}

/**
 * 记录交易时同时创建用户索引
 */
export async function recordTransactionWithUserIndex(
  env: Env,
  event: Omit<TransactionEvent, 'timestamp'>
): Promise<string> {
  const eventKey = await recordTransactionEvent(env, event);
  
  // 如果有用户 ID，创建用户索引到 Redis
  if (event.privyUserId) {
    const redis = getRedis(env);
    if (redis) {
      const userIndexKey = `tx:user:${event.privyUserId}:${event.chain}:${event.txHash}`;
      await redis.setex(
        userIndexKey,
        86400 * 365, // 1年保留
        JSON.stringify({
          ...event,
          timestamp: new Date().toISOString(),
        })
      );
    }
  }

  return eventKey;
}
