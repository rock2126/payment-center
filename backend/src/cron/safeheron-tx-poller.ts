/**
 * Safeheron 交易状态轮询
 *
 * Webhook 是主路径；本 cron 作为降级补偿：
 *   - 扫描 D1 中 status NOT IN (success, failed, rejected) 且 24h 内的记录
 *   - 调用 Safeheron /v1/transactions/one 拉取最新状态
 *   - 终态保护：不降级已成功/失败的记录
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, notInArray, gt, isNotNull, sql } from 'drizzle-orm';
import * as schema from '../database/safeheron-schema';
import { createTransactionService } from '../services/safeheron/transaction.service';
import type { Env } from '../index';

const TERMINAL = ['success', 'failed', 'rejected'];
const BATCH_SIZE = 20;
const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h

export interface PollResult {
  scanned: number;
  updated: number;
  errors: number;
}

export async function pollPendingSafeheronTxs(env: Env): Promise<PollResult> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, updated: 0, errors: 0 };

  const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
  const cutoff = new Date(Date.now() - MAX_AGE_MS);

  // 只拉有 safeheronTxId 的行（无 txId 说明创建 API 调用本身失败，无法查询）
  const rows = await db
    .select({
      txKey: schema.safeheronTransactions.txKey,
      status: schema.safeheronTransactions.status,
    })
    .from(schema.safeheronTransactions)
    .where(
      and(
        notInArray(schema.safeheronTransactions.status, TERMINAL),
        gt(schema.safeheronTransactions.createdAt, cutoff),
        isNotNull(schema.safeheronTransactions.safeheronTxId),
      ),
    )
    .limit(BATCH_SIZE);

  if (rows.length === 0) return { scanned: 0, updated: 0, errors: 0 };

  const txService = createTransactionService(env);
  let updated = 0;
  let errors = 0;

  for (const row of rows) {
    try {
      const prevStatus = row.status;
      const newStatus = await txService.syncTransactionStatus(row.txKey);
      if (row.txKey.startsWith('withdraw:')) {
        const refreshed = await db
          .select({
            txHash: schema.safeheronTransactions.txHash,
            subStatus: schema.safeheronTransactions.subStatus,
          })
          .from(schema.safeheronTransactions)
          .where(sql`${schema.safeheronTransactions.txKey} = ${row.txKey}`)
          .limit(1);
        const { reconcileSafeheronWithdrawalAccounting } = await import('../services/safeheron-withdrawal-accounting');
        await reconcileSafeheronWithdrawalAccounting(
          env,
          row.txKey,
          newStatus,
          refreshed[0]?.txHash,
          refreshed[0]?.subStatus ?? undefined,
        );
      }
      if (newStatus !== prevStatus) {
        console.info(`[Safeheron Poller] ${row.txKey}: ${prevStatus} → ${newStatus}`);
        updated++;
      }
    } catch (e: any) {
      console.error(`[Safeheron Poller] Failed to sync ${row.txKey}: ${e.message}`, e);
      errors++;
    }
  }

  return { scanned: rows.length, updated, errors };
}
