/**
 * POST /api/admin/fast-tasks/run
 *
 * 复用每 5 分钟 cron 的轻量任务（任务重试/Safeheron 出金轮询/MUSD 到账确认等），
 * 暴露成内部管理接口供外部系统（trade-solana）高频触发，不受 Cloudflare Cron Triggers
 * 1 分钟下限约束。HTTP 来源不会执行入金全量扫描或策略归集；这两项只由 cron 执行。
 *
 * 鉴权：Header 携带 X-API-Key / X-Admin-Key / Authorization: Bearer <ADMIN_API_KEY>。
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import { runFastCronTasks } from '../cron/fast-tasks';
import { reconcileMonitoredWallets } from './deposit-monitor';
import { checkThirdPartyApiUsage } from '../cron/api-usage-monitor';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';

const adminFastTasksRoutes = new Hono<{ Bindings: Env }>();

async function requireAdminKey(env: Env, req: { header: (name: string) => string | undefined; method: string; path: string }): Promise<boolean> {
  if (!env.ADMIN_API_KEY) return false; // 未配置则拒绝所有请求
  const provided = req.header('X-API-Key')
    || req.header('X-Admin-Key')
    || req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const ok = timingSafeEqualStr(provided, env.ADMIN_API_KEY);
  await logAdminAudit(
    { method: req.method, path: req.path, ip: req.header('CF-Connecting-IP'), db: env.D1_SAFEHERON_DATABASE },
    provided, ok ? 'allow' : 'deny',
  );
  return ok;
}

adminFastTasksRoutes.post('/run', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }

  const startedAt = Date.now();
  try {
    // Hono 的 executionCtx 类型和 Cloudflare Workers 原生 ExecutionContext 类型不完全一致
    // （缺 tracing 字段），但下游函数从不实际使用 ctx 的任何方法，直接 cast 过去即可。
    //
    // ⚠️ 必须 waitUntil + 立即响应，不能 await 完再返回：调用方 trade-solana 的 HTTP 客户端
    // 有超时，超时断开后 Workers 会取消整个执行——实测 2026-07-06 归集广播成功后、记账
    // 完成前被截断，两笔 ETH USDT 归集台账全丢。waitUntil 让任务在响应返回/客户端断开后
    // 继续跑完。调用方本来就只当触发器用，不消费 result。
    const ctx = c.executionCtx as unknown as ExecutionContext;
    ctx.waitUntil(
      runFastCronTasks(c.env, ctx, 'http')
        .then((r) => console.log(`✅ Fast cron task set completed (async, ${Date.now() - startedAt}ms):`, JSON.stringify(r)))
        .catch((e) => console.error('[AdminFastTasks] async run failed:', e)),
    );
    return c.json({ success: true, accepted: true });
  } catch (error: any) {
    console.error('[AdminFastTasks] run failed:', error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

adminFastTasksRoutes.post('/reconcile-wallets', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  try {
    const result = await reconcileMonitoredWallets(c.env);
    return c.json({ success: true, ...result });
  } catch (error: any) {
    console.error('[AdminFastTasks] reconcile-wallets failed:', error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

/** 手动触发第三方 API 用量监控（原本挂在每 2 小时一趟的 cron 上），供本地/远程手测用。 */
adminFastTasksRoutes.post('/usage-monitor', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  try {
    await checkThirdPartyApiUsage(c.env);
    return c.json({ success: true });
  } catch (error: any) {
    console.error('[AdminFastTasks] usage-monitor failed:', error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

export default adminFastTasksRoutes;
