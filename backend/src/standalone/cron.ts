/**
 * Standalone Cron Scheduler
 * 
 * 在 standalone 模式下替代 Cloudflare Workers 的 scheduled 触发器
 * 使用 node-cron 来调度定时任务
 */

import cron from 'node-cron';
import type { Env } from '../index';
import { processPendingBridges, checkBridgeOrderStatus } from '../routes/auto-bridge';
import { processTronBridgeTasks } from '../cron/tron-bridge-processor';

let cronJobs: cron.ScheduledTask[] = [];

/**
 * 启动所有 cron 任务
 */
export function startCronJobs(env: Env) {
  console.log('🕐 Starting cron jobs...');

  // 清理旧任务（如果有）
  stopCronJobs();

  // 1. 每 1 分钟 - 自动桥接处理
  const autoBridgeJob = cron.schedule('*/1 * * * *', async () => {
    const cronTimestamp = new Date().toISOString();
    console.log(`🕐 [Auto Bridge Cron] Triggered at ${cronTimestamp}`);

    try {
      // 🔥 自动桥接处理
      console.log("🌉 Processing auto bridges...");
      const bridgeResult = await processPendingBridges(env);
      console.log(`✅ Auto bridge: processed ${bridgeResult.processed}, success ${bridgeResult.success}, failed ${bridgeResult.failed}, skipped ${bridgeResult.skipped}`);

      // 🔥 检查桥接订单状态
      console.log("📊 Checking bridge order status...");
      const orderResult = await checkBridgeOrderStatus(env);
      console.log(`✅ Bridge orders: checked ${orderResult.checked}, completed ${orderResult.completed}, pending ${orderResult.stillPending}, failed ${orderResult.failed}`);
    } catch (error) {
      console.error("❌ Auto bridge cron failed:", error);
    }
  });

  // 2. 每 2 分钟 - Tron 两步桥接处理
  const tronBridgeJob = cron.schedule('*/2 * * * *', async () => {
    const cronTimestamp = new Date().toISOString();
    console.log(`🕐 [Tron Bridge Cron] Triggered at ${cronTimestamp}`);

    try {
      console.log("🌉 Processing Tron two-hop bridges...");
      await processTronBridgeTasks(env);
      console.log("✅ Tron bridge processing completed");
    } catch (error) {
      console.error("❌ Tron bridge cron failed:", error);
    }
  });

  // 3. 每周日凌晨 2 点 - 日志清理
  const logCleanupJob = cron.schedule('0 2 * * 0', async () => {
    const cronTimestamp = new Date().toISOString();
    console.log(`🕐 [Log Cleanup Cron] Triggered at ${cronTimestamp}`);

    try {
      console.log("🧹 Running log cleanup...");
      // TODO: 实现日志清理逻辑
      console.log("✅ Log cleanup completed");
    } catch (error) {
      console.error("❌ Log cleanup cron failed:", error);
    }
  });

  cronJobs = [autoBridgeJob, tronBridgeJob, logCleanupJob];
  
  console.log('✅ Cron jobs started:');
  console.log('   - Auto Bridge: every 1 minute');
  console.log('   - Tron Bridge: every 2 minutes');
  console.log('   - Log Cleanup: every Sunday at 2am');
}

/**
 * 停止所有 cron 任务
 */
export function stopCronJobs() {
  if (cronJobs.length > 0) {
    console.log('🛑 Stopping cron jobs...');
    cronJobs.forEach(job => job.stop());
    cronJobs = [];
    console.log('✅ All cron jobs stopped');
  }
}

/**
 * 手动触发特定 cron 任务（用于测试）
 */
export async function triggerCronJob(jobName: 'auto-bridge' | 'tron-bridge' | 'log-cleanup', env: Env) {
  console.log(`🔧 Manually triggering cron job: ${jobName}`);
  
  try {
    switch (jobName) {
      case 'auto-bridge':
        const bridgeResult = await processPendingBridges(env);
        const orderResult = await checkBridgeOrderStatus(env);
        return { bridgeResult, orderResult };
      
      case 'tron-bridge':
        await processTronBridgeTasks(env);
        return { success: true };
      
      case 'log-cleanup':
        // TODO: 实现日志清理
        return { success: true };
      
      default:
        throw new Error(`Unknown cron job: ${jobName}`);
    }
  } catch (error) {
    console.error(`❌ Manual cron trigger failed for ${jobName}:`, error);
    throw error;
  }
}
