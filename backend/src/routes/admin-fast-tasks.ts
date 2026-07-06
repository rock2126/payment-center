/**
 * POST /api/admin/fast-tasks/run
 *
 * 把原本挂在每分钟 cron 上的任务集合（入金检测/任务重试/Safeheron 出金轮询/
 * MUSD 到账确认/策略驱动归集）暴露成一个内部管理接口，供外部系统（trade-solana）
 * 按更高频率（如每 10 秒）主动触发，不受 Cloudflare Cron Triggers 1 分钟下限约束。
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
  await logAdminAudit({ method: req.method, path: req.path }, provided, ok ? 'allow' : 'deny');
  return ok;
}

adminFastTasksRoutes.post('/run', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }

  const startedAt = Date.now();
  try {
    // Hono 的 executionCtx 类型和 Cloudflare Workers 原生 ExecutionContext 类型不完全一致
    // （缺 tracing 字段），但 runStrategyDrivenCollection 等下游函数从不实际使用 ctx 的任何
    // 方法，只是按惯例透传，直接 cast 过去即可。
    const result = await runFastCronTasks(c.env, c.executionCtx as unknown as ExecutionContext);
    return c.json({
      success: true,
      durationMs: Date.now() - startedAt,
      result,
    });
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
