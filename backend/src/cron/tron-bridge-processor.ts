/**
 * Tron Bridge Processor - Cron Job Handler
 * 
 * 定期检查并处理待执行的 Tron 两步桥接任务：
 * 1. 从 Redis 读取待处理任务列表
 * 2. 检查第一步（Solana → BSC）是否完成
 * 3. 如果完成，执行第二步（BSC → Tron）
 * 4. 更新任务状态
 */

import { PrivyClient } from '@privy-io/node';
import type { Redis } from 'ioredis';
import { getRedis as getRedisAdapter } from '../adapters/redis';

// Helper: Get Redis from context or env
async function getRedisAsync(env: any): Promise<Redis | null> {
  try {
    return await getRedisAdapter(env);
  } catch (e) {
    console.error('[Tron Bridge] Error getting Redis:', e);
    return null;
  }
}

// deBridge API 配置
const DEBRIDGE_API_BASE_URL = 'https://api.dln.trade/v1.0';

// Token 地址配置
const DEBRIDGE_TOKENS: Record<string, Record<string, string>> = {
  BSC: {
    USDC: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', // BSC USDC
    USDT: '0x55d398326f99059fF775485246999027B3197955', // BSC USDT
  },
  Tron: {
    USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', // TRON USDT (TRC20)
  },
};

const DEBRIDGE_CHAIN_IDS: Record<string, number | undefined> = {
  BSC: 56,
  TRON: 195, // deBridge Tron chain ID
};

/**
 * Cron Job 入口函数
 * 在 wrangler.toml 中配置为每 2 分钟执行一次
 */
export async function processTronBridgeTasks(env: any) {
  console.log('[Tron Bridge Cron] Starting task processing...');

  try {
    // 从 Redis 获取待处理任务列表
    const redis = await getRedisAsync(env);
    if (!redis) {
      console.log('[Tron Bridge Cron] Redis not available');
      return;
    }

    const pendingTasksJson = await redis.get('bridge-tasks:pending');
    if (!pendingTasksJson) {
      console.log('[Tron Bridge Cron] No pending tasks');
      return;
    }

    const taskIds: string[] = JSON.parse(pendingTasksJson);
    console.log(`[Tron Bridge Cron] Found ${taskIds.length} pending tasks`);

    const stillPending: string[] = [];
    
    // Initialize Privy Node Client
    const privyNode = new PrivyClient({
      appId: process.env.PRIVY_APP_ID || '',
      appSecret: process.env.PRIVY_APP_SECRET || '',
    });

    // 处理每个任务
    for (const taskId of taskIds) {
      try {
        const processed = await processTask(taskId, env, privyNode);
        if (!processed) {
          stillPending.push(taskId); // 任务未完成，继续等待
        }
      } catch (error: any) {
        console.error(`[Tron Bridge Cron] Error processing task ${taskId}:`, error.message);
        stillPending.push(taskId); // 出错的任务继续重试
      }
    }

    // 更新待处理列表到 Redis
    await redis.set('bridge-tasks:pending', JSON.stringify(stillPending));
    console.log(`[Tron Bridge Cron] Completed. ${stillPending.length} tasks still pending.`);

  } catch (error: any) {
    console.error('[Tron Bridge Cron] ❌ Fatal error:', error);
  }
}

/**
 * 处理单个任务
 * @returns true 如果任务已完成，false 如果仍在等待
 */
async function processTask(taskId: string, env: any, privyNode: any): Promise<boolean> {
  // 从 Redis 读取任务数据
  const redis = await getRedisAsync(env);
  if (!redis) return false;

  const taskDataJson = await redis.get(`bridge-task:${taskId}`);
  if (!taskDataJson) {
    console.warn(`[Tron Bridge Cron] Task ${taskId} not found in KV`);
    return true; // 数据不存在，视为已完成（避免无限循环）
  }

  const taskData = JSON.parse(taskDataJson);
  console.log(`[Tron Bridge Cron] Processing task ${taskId}, step2 status: ${taskData.step2.status}`);

  // 如果第二步已经完成或失败，跳过
  if (taskData.step2.status === 'completed' || taskData.step2.status === 'failed') {
    console.log(`[Tron Bridge Cron] Task ${taskId} already ${taskData.step2.status}`);
    return true; // 任务已结束
  }

  // 检查任务是否过期（24小时）
  const age = Date.now() - taskData.createdAt;
  if (age > 24 * 60 * 60 * 1000) {
    console.warn(`[Tron Bridge Cron] Task ${taskId} expired after 24 hours`);
    taskData.step2.status = 'failed';
    taskData.step2.error = 'Task expired';
    await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL
    return true;
  }

  // 检查重试次数
  if (taskData.step2.retryCount > 100) { // 最多重试 100 次（约 3 小时）
    console.warn(`[Tron Bridge Cron] Task ${taskId} exceeded max retries`);
    taskData.step2.status = 'failed';
    taskData.step2.error = 'Max retries exceeded';
    await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL
    return true;
  }

  // ===== 检查第一步是否完成 =====
  try {
    const orderStatusUrl = `${DEBRIDGE_API_BASE_URL}/dln/order/${taskData.step1.orderId}`;
    const statusResponse = await fetch(orderStatusUrl);
    
    if (!statusResponse.ok) {
      console.warn(`[Tron Bridge Cron] Failed to check order status for ${taskId}`);
      taskData.step2.retryCount++;
      await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL
      return false; // 继续等待下次重试
    }

    const orderStatus = await statusResponse.json() as any;
    console.log(`[Tron Bridge Cron] Task ${taskId} order status: ${orderStatus.status}`);

    // 如果订单被取消
    if (orderStatus.status === 'ClaimedCancel') {
      taskData.step2.status = 'failed';
      taskData.step2.error = 'Step 1 order was cancelled';
      await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL
      return true;
    }

    // 如果订单尚未完成，继续等待
    if (orderStatus.status !== 'Fulfilled' && orderStatus.status !== 'SentOrderCancel') {
      console.log(`[Tron Bridge Cron] Task ${taskId} still waiting for step 1 completion`);
      taskData.step2.retryCount++;
      await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL
      return false;
    }

    console.log(`[Tron Bridge Cron] ✅ Task ${taskId} step 1 fulfilled! Proceeding to step 2...`);

  } catch (error: any) {
    console.error(`[Tron Bridge Cron] Error checking order status for ${taskId}:`, error.message);
    taskData.step2.retryCount++;
    await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL
    return false;
  }

  // ===== 执行第二步：BSC → Tron =====
  try {
    taskData.step2.status = 'processing';
    taskData.updatedAt = Date.now();
    await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL

    const { destinationAddress, targetToken, amount, bscWalletId, bscWalletAddress } = taskData.step2;

    // Token 地址
    const bscTokenAddress = targetToken === 'USDT' 
      ? DEBRIDGE_TOKENS.BSC?.USDT 
      : DEBRIDGE_TOKENS.BSC?.USDC;
    
    const tronTokenAddress = DEBRIDGE_TOKENS.Tron?.USDT;

    if (!bscTokenAddress || !tronTokenAddress) {
      throw new Error('Token configuration error');
    }

    // 调用 deBridge API - BSC → Tron
    const step2TxUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/create-tx`);
    step2TxUrl.searchParams.append('srcChainId', String(DEBRIDGE_CHAIN_IDS.BSC!));
    step2TxUrl.searchParams.append('srcChainTokenIn', bscTokenAddress);
    step2TxUrl.searchParams.append('srcChainTokenInAmount', amount);
    step2TxUrl.searchParams.append('dstChainId', String(DEBRIDGE_CHAIN_IDS.TRON!));
    step2TxUrl.searchParams.append('dstChainTokenOut', tronTokenAddress);
    step2TxUrl.searchParams.append('dstChainTokenOutRecipient', destinationAddress);
    step2TxUrl.searchParams.append('srcChainOrderAuthorityAddress', bscWalletAddress);
    step2TxUrl.searchParams.append('dstChainOrderAuthorityAddress', destinationAddress);
    step2TxUrl.searchParams.append('prependOperatingExpenses', 'false');

    const step2Response = await fetch(step2TxUrl.toString(), {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
    });

    if (!step2Response.ok) {
      const errorText = await step2Response.text();
      throw new Error(`deBridge API error: ${errorText}`);
    }

    const step2TxData = await step2Response.json() as any;
    const step2OrderId = step2TxData.orderId || '';

    console.log(`[Tron Bridge Cron] Task ${taskId} step 2 order created: ${step2OrderId}`);

    if (!step2TxData.tx || !step2TxData.tx.to || !step2TxData.tx.data) {
      throw new Error('Invalid transaction data from deBridge');
    }

    // 准备授权上下文
    const authContext = {
      authorization_private_keys: [
        process.env.SESSION_SIGNER_PRIVATE_KEY?.startsWith('wallet-auth:')
          ? process.env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
          : process.env.SESSION_SIGNER_PRIVATE_KEY || '',
      ],
    };

    // 签名并发送第二步交易（BSC EVM 交易）
    const step2Result = await privyNode.wallets().evm().signAndSendTransaction(
      bscWalletId,
      {
        caip2: 'eip155:56', // BSC Mainnet
        transaction: {
          to: step2TxData.tx.to,
          data: step2TxData.tx.data,
          value: step2TxData.tx.value || '0x0',
          chainId: 56,
        },
        authorization_context: authContext,
        sponsor: true, // 🔥 Enable gas sponsorship
      }
    );

    console.log(`[Tron Bridge Cron] ✅ Task ${taskId} step 2 completed: ${step2Result.hash}`);

    // 更新任务状态为已完成
    taskData.step2.status = 'completed';
    taskData.step2.txHash = step2Result.hash;
    taskData.step2.orderId = step2OrderId;
    taskData.step2.completedAt = Date.now();
    taskData.updatedAt = Date.now();
    await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL

    return true; // 任务完成

  } catch (error: any) {
    console.error(`[Tron Bridge Cron] ❌ Task ${taskId} step 2 failed:`, error.message);

    // 更新失败状态
    taskData.step2.status = 'failed';
    taskData.step2.error = error.message;
    taskData.step2.failedAt = Date.now();
    taskData.updatedAt = Date.now();
    await redis.setex(`bridge-task:${taskId}`, 86400 * 7, JSON.stringify(taskData)); // 7天 TTL

    return true; // 任务结束（失败）
  }
}
