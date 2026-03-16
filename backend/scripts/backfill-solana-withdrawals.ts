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
import { eq } from 'drizzle-orm';
import { recordLedgerEvent } from '../src/services/ledger';
import { ledgerEvents, withdrawals } from '../src/database/privy-schema';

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
 * @param toAddress - 提现目标地址（可选，存入 metadata 和 withdrawals 表）
 * @param fromAddress - 发出地址（可选，钱包地址）
 */
export async function backfillSolanaWithdrawal(
  txHash: string,
  userId: string,
  token: string,
  amount: string,
  env: any,
  toAddress?: string,
  fromAddress?: string,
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
        ...(toAddress ? { toAddress } : {}),
        ...(fromAddress ? { fromAddress } : {}),
      },
      db,
    });

    // 插入 withdrawals 表，保证 fund-flow history join 能查到出金地址和状态
    if (toAddress && fromAddress) {
      try {
        await db.insert(withdrawals).values({
          withdrawId: withdrawalId,
          userId,
          walletId: fromAddress, // backfill 场景用 fromAddress 作为 walletId 占位
          chainId: 'SOL',
          tokenId: `SOL_${token}`,
          fromAddress,
          toAddress,
          amount,
          txHash,
          status: 'completed',
          tradeAccountId: userId,
          createdAt: new Date(),
          updatedAt: new Date(),
          completedAt: new Date(),
        });
        console.log(`[Backfill] ✅ Withdrawals row inserted: ${withdrawalId}`);
      } catch (wErr: any) {
        // 重复键等情况不阻断，仅警告
        console.warn(`[Backfill] ⚠️ Could not insert withdrawals row: ${wErr.message}`);
      }
    }
    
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
        env,
        record.toAddress,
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

/**
 * 获取 Solana 交易的真实时间戳
 */
async function getSolanaTransactionTimestamp(txHash: string, env: any): Promise<Date | null> {
  try {
    const rpcUrl = env.SOLANA_RPC_URL || `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`;
    
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: [
          txHash,
          {
            encoding: 'json',
            maxSupportedTransactionVersion: 0,
            commitment: 'finalized'
          }
        ]
      })
    });
    
    const result = await response.json() as any;
    
    if (result.result?.blockTime) {
      // blockTime 是 Unix 秒级时间戳
      return new Date(result.result.blockTime * 1000);
    }
    
    console.warn(`[Timestamp] No blockTime found for transaction ${txHash}`);
    return null;
  } catch (error: any) {
    console.error(`[Timestamp] Failed to fetch transaction ${txHash}:`, error.message);
    return null;
  }
}

/**
 * 修复已补录记录的时间戳为交易真实时间
 */
export async function fixBackfillTimestamp(env: any): Promise<{
  txHash: string;
  oldTimestamp: string;
  newTimestamp: string;
  success: boolean;
}> {
  const txHash = "62FMR5Kyh68ck5J2t8hTdp91NxYuZJ4nAD1iBwbUqz3uvXtkVKCX76VY2CX2vc41QfUYUFAXvhByNPjs23J16ndj";
  console.log(`[Fix Timestamp] Getting real timestamp for ${txHash}`);
  
  const db = drizzle(env.D1_COBO_DATABASE);
  
  // 获取交易真实时间戳
  const realTimestamp = await getSolanaTransactionTimestamp(txHash, env);
  
  if (!realTimestamp) {
    throw new Error('无法获取交易真实时间戳');
  }
  
  // 查找现有的补录记录
  const existingRecords = await db
    .select()
    .from(ledgerEvents)
    .where(eq(ledgerEvents.txHash, txHash))
    .limit(1);
  
  if (existingRecords.length === 0) {
    throw new Error('未找到需要修复的补录记录');
  }
  
  const record = existingRecords[0];
  const oldTimestamp = record!.createdAt;
  
  // 更新记录时间戳
  await db
    .update(ledgerEvents)
    .set({ createdAt: realTimestamp })
    .where(eq(ledgerEvents.id, record!.id));
  
  console.log(`[Fix Timestamp] ✅ Updated timestamp for record ${record!.id}`);
  console.log(`[Fix Timestamp] Old: ${oldTimestamp}, New: ${realTimestamp.toISOString()}`);
  
  return {
    txHash,
    oldTimestamp: oldTimestamp.toISOString(),
    newTimestamp: realTimestamp.toISOString(),
    success: true
  };
}