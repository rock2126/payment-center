/**
 * MUSD 链上交易记录（musd_transactions）统一写入 + 状态推进
 *
 * 供管理后台 GET /assets/musd/transactions 消费。三个入口：
 *   1) recordMusdTx          — musd.ts 各上链函数广播后立即落一条 on_chain_confirming
 *                              （失败静默吞掉，绝不阻断铸造/销毁/转账主流程）
 *   2) confirmPendingMusdTxs — cron：轮询非终态记录，getSignatureStatuses 推进到
 *                              confirmed / confirmation_failed，并回填 gasFee（SOL）
 *   3) backfillMusdIssuanceTxs — cron：Safeheron 入金发放不走 musd.ts（issueMusdToUser），
 *                              从 musd_deposit（status=confirmed 且有 musd_tx_hash）回填
 *
 * 状态机（与表注释对齐）：
 *   on_chain_confirming → confirmed（链上 confirmed/finalized）
 *                       → confirmation_failed（链上返回 err，或超时未见签名——blockhash 已过期）
 */

import { Connection } from '@solana/web3.js';
import { drizzle } from 'drizzle-orm/d1';
import { and, eq, inArray, isNotNull, notExists, sql } from 'drizzle-orm';
import { musdTransactions } from '../database/privy-schema';
import { musdDeposits } from '../database/safeheron-schema';
import { getPlatformWallet, PlatformWalletType } from './platform-wallet';
import type { Env } from '../index';

/** 单轮最多推进的 pending 记录数（getSignatureStatuses 单次上限 256，取保守值） */
const CONFIRM_BATCH_LIMIT = 50;
/** 广播后超过该时长仍查不到签名 → blockhash 必然已过期，判 confirmation_failed */
const CONFIRM_TIMEOUT_MS = 30 * 60 * 1000;
/** 单轮回填条数上限（存量分多轮补齐；D1 单条 insert，不受绑定参数限制） */
const BACKFILL_SCAN_LIMIT = 50;

export interface RecordMusdTxEntry {
  /** Solana 交易签名（唯一键，重复写入幂等忽略） */
  signature: string;
  /** 发起地址；铸造（mint）传 null */
  fromAddress?: string | null;
  /** 接收地址；销毁（burn）传 null */
  toAddress?: string | null;
  /** 交易数量，MUSD 微单位（6 位精度整数） */
  amountMicro: bigint | string;
  status?: 'on_chain_confirming' | 'confirmed' | 'confirmation_failed';
  /** 交易时间 ms，缺省取当前时间 */
  tradedAt?: number;
}

/**
 * 广播后落一条交易记录。任何异常只打日志，不向上抛——
 * 记账失败不能影响链上主流程（签名已广播，资金操作已发生）。
 */
export async function recordMusdTx(env: Env, entry: RecordMusdTxEntry): Promise<void> {
  try {
    if (!env.D1_SAFEHERON_DATABASE) return;
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    await db.insert(musdTransactions).values({
      signature: entry.signature,
      txHash: entry.signature,
      fromAddress: entry.fromAddress ?? null,
      toAddress: entry.toAddress ?? null,
      amount: entry.amountMicro.toString(),
      status: entry.status ?? 'on_chain_confirming',
      tradedAt: entry.tradedAt ?? Date.now(),
    }).onConflictDoNothing();
  } catch (e: any) {
    console.error(`[MusdTxLog] record failed sig=${entry.signature}: ${e.message}`, e);
  }
}

/**
 * 推进非终态记录：链上查签名状态，confirmed/finalized → confirmed（回填 gasFee），
 * err → confirmation_failed；超过 30 分钟仍无踪迹 → confirmation_failed。
 */
export async function confirmPendingMusdTxs(
  env: Env,
): Promise<{ scanned: number; confirmed: number; failed: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, confirmed: 0, failed: 0 };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  const pending = await db.select().from(musdTransactions)
    .where(inArray(musdTransactions.status, ['pending_packing', 'packing_success', 'on_chain_confirming']))
    .limit(CONFIRM_BATCH_LIMIT).all();
  if (pending.length === 0) return { scanned: 0, confirmed: 0, failed: 0 };

  const connection = new Connection(`https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`, 'confirmed');
  const sigs = pending.map((p) => p.signature);
  const statuses = await connection.getSignatureStatuses(sigs, { searchTransactionHistory: true });

  let confirmed = 0;
  let failed = 0;
  for (let i = 0; i < pending.length; i++) {
    const row = pending[i]!;
    const s = statuses.value[i];
    try {
      if (s?.err) {
        await db.update(musdTransactions)
          .set({ status: 'confirmation_failed', updatedAt: Date.now() })
          .where(eq(musdTransactions.id, row.id));
        failed++;
        console.warn(`[MusdTxLog] confirmation_failed sig=${row.signature} err=${JSON.stringify(s.err)}`);
      } else if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') {
        // 回填 gasFee / 链上时间（拿不到也照常翻 confirmed）
        let gasFee: string | null = null;
        let tradedAt = row.tradedAt;
        try {
          const tx = await connection.getTransaction(row.signature, { maxSupportedTransactionVersion: 0 });
          if (tx?.meta?.fee != null) gasFee = (tx.meta.fee / 1e9).toFixed(9);
          if (tx?.blockTime) tradedAt = tx.blockTime * 1000;
        } catch { /* gasFee 缺省 null */ }
        await db.update(musdTransactions)
          .set({ status: 'confirmed', gasFee, tradedAt, updatedAt: Date.now() })
          .where(eq(musdTransactions.id, row.id));
        confirmed++;
      } else if (Date.now() - row.createdAt > CONFIRM_TIMEOUT_MS) {
        await db.update(musdTransactions)
          .set({ status: 'confirmation_failed', updatedAt: Date.now() })
          .where(eq(musdTransactions.id, row.id));
        failed++;
        console.warn(`[MusdTxLog] confirmation timeout sig=${row.signature} (created ${new Date(row.createdAt).toISOString()})`);
      }
      // 其余：仍在确认中，下一轮再看
    } catch (e: any) {
      console.error(`[MusdTxLog] confirm update failed sig=${row.signature}: ${e.message}`, e);
    }
  }
  return { scanned: pending.length, confirmed, failed };
}

/**
 * 回填 Safeheron 入金发放（musd_manager → 用户 MUSD 钱包）：
 * musd_deposit 确认后有真实链上签名（musd_tx_hash），但该链路不经过 musd.ts，
 * 这里增量搬进 musd_transactions（直接 confirmed；gasFee 由 Safeheron 代付，留空）。
 */
export async function backfillMusdIssuanceTxs(env: Env): Promise<{ scanned: number; inserted: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, inserted: 0 };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  // 增量：只取尚未搬入 musd_transactions 的确认发放（关联子查询，天然幂等）
  const deposits = await db.select({
    musdTxHash: musdDeposits.musdTxHash,
    musdAddress: musdDeposits.musdAddress,
    amount: musdDeposits.amount,
    confirmedAt: musdDeposits.confirmedAt,
    createdAt: musdDeposits.createdAt,
  }).from(musdDeposits)
    .where(and(
      eq(musdDeposits.status, 'confirmed'),
      isNotNull(musdDeposits.musdTxHash),
      notExists(
        db.select({ one: sql`1` }).from(musdTransactions)
          .where(eq(musdTransactions.signature, musdDeposits.musdTxHash)),
      ),
    ))
    .orderBy(musdDeposits.id)
    .limit(BACKFILL_SCAN_LIMIT).all();
  if (deposits.length === 0) return { scanned: 0, inserted: 0 };

  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER).catch(() => null);
  const managerAddress = manager?.address ?? null;

  let inserted = 0;
  for (const d of deposits) {
    // musd_deposit.amount 是人类可读单位（如 "10.000000"），转微单位
    const amountMicro = Math.round(Number(d.amount) * 1_000_000).toString();
    const tradedAt = d.confirmedAt instanceof Date ? d.confirmedAt.getTime()
      : d.createdAt instanceof Date ? d.createdAt.getTime() : Date.now();
    await recordMusdTx(env, {
      signature: d.musdTxHash!,
      fromAddress: managerAddress,
      toAddress: d.musdAddress,
      amountMicro,
      status: 'confirmed',
      tradedAt,
    });
    inserted++;
  }
  if (inserted > 0) console.log(`[MusdTxLog] backfilled ${inserted} issuance tx(s) from musd_deposit`);
  return { scanned: deposits.length, inserted };
}
