/**
 * 服务间鉴权：校验 TRADE_SERVICE_API_KEY 或 ADMIN_API_KEY（常量时间比较）。
 * 用于结算 / 返佣 / 活动等由 Java 交易服务或运营后台调用的内部接口。
 */
import type { Context } from 'hono';

export function verifyServiceKey(c: Context): boolean {
  const provided = c.req.header('X-API-Key') ||
    c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const candidates = [c.env.TRADE_SERVICE_API_KEY, c.env.ADMIN_API_KEY].filter(Boolean) as string[];
  const enc = (s: string) => new TextEncoder().encode(s);
  for (const requiredKey of candidates) {
    try {
      const a = enc(provided ?? '');
      const b = enc(requiredKey);
      if (a.length === b.length && !!(crypto.subtle.timingSafeEqual(a, b))) return true;
    } catch { /* continue */ }
  }
  return false;
}
