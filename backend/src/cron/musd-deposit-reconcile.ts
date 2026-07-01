/**
 * MUSD 到账确认兜底轮询（webhook 漏单补偿）
 *
 * 扫描 musd_deposit 中 status=pending 的记录，按 safeheron_tx_key 关联 safeheron_transactions
 *（该表由 webhook 与 safeheron-tx-poller 每分钟直查 Safeheron 保持最新）：
 *   - safeheron_transactions.status=success → musd_deposit 翻 confirmed + 回填真实 musd_tx_hash + confirmed_at
 *   - failed/rejected → musd_deposit 翻 failed
 * 之后 Java 轮询 /musd-deposits/pending 回调 trade-core。
 *
 * 主确认路径是 webhook（/webhook/safeheron/transaction 内已直接翻 musd_deposit）；
 * 本轮询兜底 webhook 未到/丢失、但 safeheron_transactions 已确认的情况。
 */

import type { Env } from '../index';

export async function reconcileMusdDeposits(
  env: Env,
  maxAgeMs = 6 * 3_600_000, // 只处理近 6 小时内的 pending，避免无休止重扫历史卡单
): Promise<{ scanned: number; confirmed: number; failed: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, confirmed: 0, failed: 0 };

  const { drizzle } = await import('drizzle-orm/d1');
  const { eq, and, isNotNull, inArray } = await import('drizzle-orm');
  const sch = await import('../database/safeheron-schema');
  const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema: sch });

  const rows = await db.select().from(sch.musdDeposits)
    .where(and(eq(sch.musdDeposits.status, 'pending'), isNotNull(sch.musdDeposits.safeheronTxKey)))
    .limit(200);

  const cutoff = Date.now() - maxAgeMs;
  const pending = rows.filter((r) => {
    const t = r.createdAt instanceof Date ? r.createdAt.getTime() : Number(r.createdAt);
    return t >= cutoff;
  });
  if (pending.length === 0) return { scanned: 0, confirmed: 0, failed: 0 };

  // 关联 safeheron_transactions（webhook + safeheron-tx-poller 已保持其状态最新）
  const keys = Array.from(new Set(pending.map((p) => p.safeheronTxKey!).filter(Boolean)));
  const sfRows = keys.length
    ? await db.select({
        txKey: sch.safeheronTransactions.txKey,
        status: sch.safeheronTransactions.status,
        txHash: sch.safeheronTransactions.txHash,
      }).from(sch.safeheronTransactions).where(inArray(sch.safeheronTransactions.txKey, keys))
    : [];
  const byKey = new Map(sfRows.map((r) => [r.txKey, r]));

  let confirmed = 0;
  let failed = 0;
  for (const md of pending) {
    const sf = byKey.get(md.safeheronTxKey!);
    if (!sf) continue;
    try {
      if (sf.status === 'success' && sf.txHash) {
        await db.update(sch.musdDeposits)
          .set({ status: 'confirmed', musdTxHash: sf.txHash, confirmedAt: new Date() })
          .where(eq(sch.musdDeposits.id, md.id));
        confirmed++;
        console.log(`[MusdReconcile] confirmed id=${md.id} txKey=${md.safeheronTxKey} txHash=${sf.txHash}`);
      } else if (sf.status === 'failed' || sf.status === 'rejected') {
        await db.update(sch.musdDeposits)
          .set({ status: 'failed' })
          .where(eq(sch.musdDeposits.id, md.id));
        failed++;
        console.warn(`[MusdReconcile] failed id=${md.id} txKey=${md.safeheronTxKey} status=${sf.status}`);
      }
    } catch (e: any) {
      console.error(`[MusdReconcile] update failed for id=${md.id}: ${e.message}`, e);
    }
  }
  return { scanned: pending.length, confirmed, failed };
}
