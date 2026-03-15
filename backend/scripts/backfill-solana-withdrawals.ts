/**
 * 补录脚本：Solana 直接提现的 ledger 记录
 * 
 * 问题：之前的 Solana 直接提现只执行了区块链转账，但没有记录 withdrawal_completed 事件
 * 导致通过 /api/fund-flow/history 查询不到提现记录
 * 
 * 使用方法：
 * 1. 在 wrangler.toml 中添加此脚本作为定时任务（或手动触发）
 * 2. 或者通过 scheduled handler 调用此函数
 */

import { drizzle } from 'drizzle-orm/d1';
import { recordLedgerEvent } from '../src/services/ledger';

interface SolanaWithdrawalRecord {
  userId: string;
  token: string;
  amount: string;
  toAddress: string;
  txHash: string;
  timestamp: number;
}

/**
 * 从已知的交易哈希补录 ledger 记录
 * 
 * @param txHash - Solana 交易哈希
 * @param userId - 用户ID (tradeAccountId)
 * @param token - 代币类型 (USDC/USDT)
 * @param amount - 转账金额（最小单位）
 * @param env - Worker 环境变量
 */
export async function backfillSolanaWithdrawal(
  txHash: string,
  userId: string,
  token: string,
  amount: string,
  env: any
): Promise<void> {
  console.log(`[Backfill] Processing Solana withdrawal: ${txHash}`);
  
  const db = drizzle(env.D1_COBO_DATABASE);
  
  // 生成 withdrawalId 
  const withdrawalId = `sol_backfill_${Date.now()}_${txHash.slice(-8)}`;
  
  try {
    await recordLedgerEvent({
      userId,
      eventType: 'withdrawal_completed',
      withdrawalId,
      chain: 'SOL',
      token: `SOL_${token}`,
      amount,
      txHash,
      metadata: {
        source: 'backfill',
        backfillDate: new Date().toISOString(),
        note: 'Retroactively added for Solana direct withdrawal',
      },
      db,
    });
    
    console.log(`[Backfill] ✅ Successfully recorded: ${withdrawalId}`);
  } catch (error: any) {
    console.error(`[Backfill] ❌ Failed to record ${txHash}:`, error.message);
    throw error;
  }
}

/**
 * 批量补录多个交易哈希
 * 
 * 示例用法：
 * await batchBackfillSolanaWithdrawals([
 *   {
 *     userId: "544459612",
 *     token: "USDC", 
 *     amount: "100000", // 0.1 USDC in micro units
 *     txHash: "62FMR5Kyh68ck5J2t8hTdp91NxYuZJ4nAD1iBwbUqz3uvXtkVKCX76VY2CX2vc41QfUYUFAXvhByNPjs23J16ndj",
 *     timestamp: 1673550000000 // 可选，用于时间戳校验
 *   }
 * ], env);
 */
export async function batchBackfillSolanaWithdrawals(
  records: SolanaWithdrawalRecord[],
  env: any
): Promise<{ success: number; failed: number }> {
  let success = 0;
  let failed = 0;
  
  for (const record of records) {
    try {
      await backfillSolanaWithdrawal(
        record.txHash,
        record.userId,
        record.token,
        record.amount,
        env
      );
      success++;
    } catch (error) {
      failed++;
    }
  }
  
  console.log(`[Backfill] Batch completed: ${success} success, ${failed} failed`);
  return { success, failed };
}

/**
 * 针对问题中的具体交易进行补录
 */
export async function backfillSpecificTransaction(env: any): Promise<void> {
  const problemTransaction = {
    userId: "544459612",
    token: "USDC",
    amount: "100000", // 0.1 USDC = 100,000 microUSDC (6位小数)
    txHash: "62FMR5Kyh68ck5J2t8hTdp91NxYuZJ4nAD1iBwbUqz3uvXtkVKCX76VY2CX2vc41QfUYUFAXvhByNPjs23J16ndj",
    timestamp: new Date().getTime()
  };
  
  await backfillSolanaWithdrawal(
    problemTransaction.txHash,
    problemTransaction.userId,
    problemTransaction.token,
    problemTransaction.amount,
    env
  );
}