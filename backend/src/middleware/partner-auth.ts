/**
 * Partner API Key Authentication Middleware
 *
 * 验证第三方合作伙伴的 Bearer API Key：
 *   1. 提取 Authorization: Bearer <key>
 *   2. SHA-256 hash 后查询 D1 partner_api_keys 表
 *   3. 检查 is_active、速率限制
 *   4. 注入 c.set('partnerId', ...) 供下游路由使用
 */

import type { MiddlewareHandler } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and } from 'drizzle-orm';
import * as safeheronSchema from '../database/safeheron-schema';
import type { Env } from '../index';

/**
 * SHA-256 hash of raw API key string → hex
 */
async function hashApiKey(key: string): Promise<string> {
  const enc = new TextEncoder();
  const hashBuf = await crypto.subtle.digest('SHA-256', enc.encode(key));
  return Array.from(new Uint8Array(hashBuf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export const partnerAuth: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ code: 401, message: 'Missing or invalid Authorization header' }, 401);
  }

  const rawKey = authHeader.slice('Bearer '.length).trim();
  if (!rawKey) {
    return c.json({ code: 401, message: 'Empty API key' }, 401);
  }

  const keyHash = await hashApiKey(rawKey);

  if (!c.env.D1_SAFEHERON_DATABASE) {
    return c.json({ code: 503, message: 'Database unavailable' }, 503);
  }

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: safeheronSchema });
  const rows = await db
    .select()
    .from(safeheronSchema.partnerApiKeys)
    .where(
      and(
        eq(safeheronSchema.partnerApiKeys.keyHash, keyHash),
        eq(safeheronSchema.partnerApiKeys.isActive, true),
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    return c.json({ code: 401, message: 'Invalid or inactive API key' }, 401);
  }

  const partner = rows[0]!;
  c.set('partnerId' as any, partner.partnerId);
  c.set('partnerRateLimit' as any, partner.rateLimit);

  await next();
};
