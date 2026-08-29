/**
 * Task Retry Cron — 失败任务 3 阶梯重试调度（需求文档 V2.0 §5.2）
 *
 * 由每 5 分钟 cron 驱动：扫描 status=3(failed) 且 retry_count<3 且 next_retry_at<=now 的任务，
 * 按 task_type + metadata 重新派发链上动作。重试间隔 3/5/10min 已由 markFailed 写入 next_retry_at。
 * 3 次仍失败 → markFailed 内转 status=4 人工复核 + Lark 告警 + 账本回滚。
 *
 * 设计：业务原语保持纯函数（不内建 taskLog），本调度器用 metadata 重放原始参数。
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, eq, lt } from 'drizzle-orm';
import { chainTaskLog, type ChainTask } from '../database/privy-schema';
import { TaskStatus, beginRetry, markProcessing, markConfirmed, markFailed } from '../services/taskLog';
import { PlatformWalletType } from '../services/platform-wallet';
import { chargeMusdToPlatform, payoutMusdFromPlatform } from '../services/platform-payout';
import { issueMusdToUser, recoverMusdFromUser } from '../services/deposit-issuance';
import { resolveSourceChainInfo, logMusdDepositInsertFailure } from '../routes/deposit-monitor';
import { buildSafeheronCustomerRef } from '../services/safeheron/transaction.service';
import type { Env } from '../index';

type DB = ReturnType<typeof drizzle>;

const RETRY_BATCH = 50; // 单次 cron 最多重派 50 条，防止超时

export async function processTaskRetries(env: Env): Promise<{ scanned: number; retried: number; failed: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, retried: 0, failed: 0 };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const now = Date.now();

  const due = await db.select().from(chainTaskLog)
    .where(and(
      eq(chainTaskLog.status, TaskStatus.FAILED),
      lt(chainTaskLog.retryCount, 3),
      lt(chainTaskLog.nextRetryAt, now + 1), // <= now
    ))
    .limit(RETRY_BATCH);

  let retried = 0, failed = 0;
  for (const task of due) {
    try {
      const t = await beginRetry(db, task.taskNo);
      if (!t) continue;
      const txHash = await dispatchByType(env, t);
      await markProcessing(db, task.taskNo, txHash);
      // Safeheron 类由 webhook 翻 confirmed；Privy 类（SPL 直发）广播即视为成功确认
      if (t.signProvider === 'privy') await markConfirmed(db, task.taskNo, txHash);
      retried++;
    } catch (err: any) {
      await markFailed(db, task.taskNo, `retry dispatch failed: ${err.message}`, env);
      failed++;
    }
  }

  return { scanned: due.length, retried, failed };
}

/** 解析 metadata JSON */
function meta(task: ChainTask): Record<string, any> {
  if (!task.metadata) return {};
  try { return JSON.parse(task.metadata); } catch { return {}; }
}

/**
 * 按 task_type 重新派发链上动作，返回 txHash。
 * 用 metadata 重放原始参数；幂等性由各原语/业务表状态保证。
 */
async function dispatchByType(env: Env, task: ChainTask): Promise<string> {
  const m = meta(task);
  const tradeAccountId = task.userId ?? m.tradeAccountId;
  const amount = m.amount ?? task.amount;

  switch (task.taskType as string) {
    case 'settle': {
      if (!tradeAccountId) throw new Error('settle retry: missing tradeAccountId');
      if (m.direction === 'charge') {
        const r = await chargeMusdToPlatform(env, PlatformWalletType.MUSD_LD, tradeAccountId, amount, task.refId);
        return r.txHash;
      }
      const settlementTxKey = String(m.txKey ?? `settle4_${String(task.refId ?? task.taskNo).replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60));
      const r = await payoutMusdFromPlatform(env, PlatformWalletType.MUSD_LD, tradeAccountId, amount, 'retry settle payout', settlementTxKey);
      return r.txHash;
    }
    case 'rebate': {
      if (!tradeAccountId) throw new Error('rebate retry: missing tradeAccountId');
      const r = await payoutMusdFromPlatform(env, PlatformWalletType.MUSD_AGENT, tradeAccountId, amount, 'retry rebate', await buildSafeheronCustomerRef('rebate', task.taskNo));
      return r.txHash;
    }
    case 'activity': {
      if (!tradeAccountId) throw new Error('activity retry: missing tradeAccountId');
      const r = await payoutMusdFromPlatform(env, PlatformWalletType.MUSD_ACTIVITY, tradeAccountId, amount, 'retry activity', await buildSafeheronCustomerRef('activity', task.taskNo));
      return r.txHash;
    }
    case 'issue': {
      if (!tradeAccountId) throw new Error('issue retry: missing tradeAccountId');
      const depositTxHash = task.txHash ?? task.refId ?? task.taskNo;
      const musdIssueTxKeyRetry = `musdissue_${depositTxHash.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
      const r = await issueMusdToUser(env, BigInt(amount), tradeAccountId, musdIssueTxKeyRetry);
      // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）
      if (env.D1_SAFEHERON_DATABASE && r.musdAddress) {
        try {
          const mdSchema = await import('../database/safeheron-schema');
          const mdDb = drizzle(env.D1_SAFEHERON_DATABASE, { schema: mdSchema });
          const { chainNetwork, contractAddress, coinKey } = resolveSourceChainInfo(m.sourceChain ?? 'solana', m.sourceToken ?? 'USDC');
          await mdDb.insert(mdSchema.musdDeposits).values({
            tradeAccountId,
            musdAddress: r.musdAddress,
            musdTxHash: null,
            amount: (Number(amount) / 1_000_000).toFixed(6),
            coinKey,
            depositTxHash,
            safeheronTxKey: musdIssueTxKeyRetry,
            chainNetwork,
            contractAddress,
            status: 'pending',
          }).onConflictDoNothing();
        } catch (mdErr: any) {
          console.error('[MUSD Deposit] Failed to insert pending musd_deposit (retry):', mdErr.message);
          await logMusdDepositInsertFailure(env, { tradeAccountId, toAddr: r.musdAddress, amount: (Number(amount) / 1_000_000).toFixed(6), depositTxHash, error: mdErr });
        }
      }
      return r.txHash;
    }
    case 'recycle': {
      if (!tradeAccountId) throw new Error('recycle retry: missing tradeAccountId');
      const r = await recoverMusdFromUser(env, BigInt(amount), tradeAccountId, task.refId ?? m.withdrawalId);
      return r.txHash;
    }
    default:
      // bridge 等由各自 cron（auto-bridge）负责重试，此处不处理
      throw new Error(`no auto-retry handler for taskType=${task.taskType}`);
  }
}
