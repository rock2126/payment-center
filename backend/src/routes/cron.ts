/**
 * Cron Job Management Routes
 * 
 * 提供手动触发 cron 任务的 API（用于测试和调试）
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import { triggerCronJob } from '../standalone/cron';

const cronRoutes = new Hono<{ Bindings: Env }>();

/**
 * GET /cron/trigger/:jobName
 * 手动触发 cron 任务（仅用于测试）
 */
cronRoutes.get('/trigger/:jobName', async (c) => {
  const jobName = c.req.param('jobName');
  
  // 验证任务名称
  const validJobs = ['auto-bridge', 'tron-bridge', 'log-cleanup'];
  if (!validJobs.includes(jobName)) {
    return c.json({
      error: 'Invalid job name',
      validJobs,
    }, 400);
  }

  try {
    console.log(`🔧 [API] Manually triggering cron job: ${jobName}`);
    
    const result = await triggerCronJob(
      jobName as 'auto-bridge' | 'tron-bridge' | 'log-cleanup',
      c.env
    );

    return c.json({
      success: true,
      job: jobName,
      result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error(`❌ [API] Failed to trigger cron job ${jobName}:`, error);
    return c.json({
      error: 'Failed to trigger cron job',
      details: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

/**
 * GET /cron/status
 * 查看 cron 任务状态
 */
cronRoutes.get('/status', async (c) => {
  return c.json({
    success: true,
    jobs: [
      {
        name: 'auto-bridge',
        schedule: '*/1 * * * *',
        description: 'Auto bridge processing (every 1 minute)',
      },
      {
        name: 'tron-bridge',
        schedule: '*/2 * * * *',
        description: 'Tron two-hop bridge processing (every 2 minutes)',
      },
      {
        name: 'log-cleanup',
        schedule: '0 2 * * 0',
        description: 'Log cleanup (every Sunday at 2am)',
      },
    ],
  });
});

export default cronRoutes;
