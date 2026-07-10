/**
 * 服务间鉴权：校验 TRADE_SERVICE_API_KEY 或 ADMIN_API_KEY（常量时间比较）。
 * 用于结算 / 返佣 / 活动等由 Java 交易服务或运营后台调用的内部接口。
 */
import type { Context } from 'hono';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';

export async function verifyServiceKey(c: Context): Promise<boolean> {
  const provided = c.req.header('X-API-Key') ||
    c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const candidates = [c.env.TRADE_SERVICE_API_KEY, c.env.ADMIN_API_KEY].filter(Boolean) as string[];
  const ok = candidates.some((requiredKey) => timingSafeEqualStr(provided, requiredKey));
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: (c.env as any).D1_SAFEHERON_DATABASE },
    provided, ok ? 'allow' : 'deny',
  );
  return ok;
}
