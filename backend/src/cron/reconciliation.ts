/**
 * Three-Way Reconciliation Cron — 三方自动对账（需求文档 V2.0 §7.6）
 *
 * 对账三方：
 *   1) 业务账本   — D1 chain_task_log 中 confirmed 任务
 *   2) Privy 链上 — 用户子地址签名的任务（sign_provider=privy），以 chain_task_log 记录为准
 *   3) Safeheron  — listTransactions(COMPLETED) 平台钱包转出
 * 以 tx_hash 为主键逐笔比对：账本有而链上无 = 缺失；金额不一致 = 差额。
 * 结果写入 reconciliation_batches，有差异则 Lark 高亮告警。
 *
 * 调度：每 30 分钟（窗口 1 小时，重叠避免边界漏单）+ 每日 03:00 全量。
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, gte, lt, eq } from 'drizzle-orm';
import { chainTaskLog, reconciliationBatches } from '../database/privy-schema';
import { TaskStatus, sendTaskAlert } from '../services/taskLog';
import { createTransactionService } from '../services/safeheron/transaction.service';
import type { Env } from '../index';

interface Diff {
  taskNo: string;
  txHash: string | null;
  signProvider: string;
  expected: string;
  actual: string;
  reason: 'missing_onchain' | 'amount_mismatch';
}

function genBatchNo(now: number): string {
  const d = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `REC${d}${rand}`;
}

/**
 * 批量核验 Solana 交易签名是否已链上确认（Privy 侧真·链上验证，§7.6）。
 * 用 getSignatureStatuses（单次最多 256 个），返回已确认/最终化的签名集合。
 */
async function verifySolanaSignatures(env: Env, signatures: string[]): Promise<Set<string>> {
  const confirmed = new Set<string>();
  if (signatures.length === 0) return confirmed;
  const rpcUrl = (env as any).SOLANA_RPC_URL
    || `https://mainnet.helius-rpc.com/?api-key=${(env as any).HELIUS_API_KEY ?? ''}`;
  // 分批 256
  for (let i = 0; i < signatures.length; i += 256) {
    const batch = signatures.slice(i, i + 256);
    try {
      const resp = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'getSignatureStatuses',
          params: [batch, { searchTransactionHistory: true }],
        }),
      });
      const data = await resp.json() as { result?: { value?: Array<{ confirmationStatus?: string; err?: unknown } | null> } };
      const values = data.result?.value ?? [];
      batch.forEach((sig, idx) => {
        const v = values[idx];
        if (v && !v.err && (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized')) {
          confirmed.add(sig);
        }
      });
    } catch (e) {
      console.error('[Reconciliation] getSignatureStatuses failed:', e);
    }
  }
  return confirmed;
}

/** 拉取 Safeheron 窗口内 COMPLETED 交易，按 txHash 聚合金额（最小单位） */
async function collectSafeheron(env: Env, from: number, to: number): Promise<Map<string, bigint>> {
  const svc = createTransactionService(env);
  const byHash = new Map<string, bigint>();
  let pageIndex = 0;
  for (let i = 0; i < 50; i++) { // 最多翻 50 页防失控
    const page = await svc.listTransactions({
      transactionStatusList: ['COMPLETED'],
      startTime: from,
      endTime: to,
      pageSize: 50,
      pageIndex,
    });
    for (const t of page.transactions) {
      if (!t.txHash || !t.txAmount) continue;
      const micro = BigInt(Math.round(parseFloat(t.txAmount) * 1_000_000));
      byHash.set(t.txHash, (byHash.get(t.txHash) ?? 0n) + micro);
    }
    if (!page.hasMore) break;
    pageIndex = page.pageIndex;
  }
  return byHash;
}

export async function runThreeWayReconciliation(
  env: Env,
  windowMs = 3_600_000,
): Promise<{ batchNo: string; difference: string; differenceCount: number; status: string }> {
  if (!env.D1_SAFEHERON_DATABASE) return { batchNo: '', difference: '0', differenceCount: 0, status: 'skipped' };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const now = Date.now();
  const from = now - windowMs;
  const batchNo = genBatchNo(now);

  await db.insert(reconciliationBatches).values({
    batchNo, type: 'reconcile', status: 'comparing', executedAt: now, createdAt: now, updatedAt: now,
  }).onConflictDoNothing();

  // 1) 业务账本：窗口内 confirmed 任务
  const ledgerRows = await db.select().from(chainTaskLog).where(and(
    gte(chainTaskLog.confirmedAt, from),
    lt(chainTaskLog.confirmedAt, now + 1),
    eq(chainTaskLog.status, TaskStatus.CONFIRMED),
  ));

  // 2) Safeheron 链上聚合
  let safeheronByHash = new Map<string, bigint>();
  try {
    safeheronByHash = await collectSafeheron(env, from, now);
  } catch (err: any) {
    console.error('[Reconciliation] Safeheron listTransactions failed:', err.message);
  }

  // 2.5) Privy 侧真·链上核验：收集 privy 任务的 txHash，批量查 Solana 确认状态
  const privySigs = ledgerRows
    .filter(r => r.signProvider === 'privy' && r.txHash)
    .map(r => r.txHash as string);
  const privyConfirmedOnchain = await verifySolanaSignatures(env, privySigs);

  // 3) 逐笔比对
  const diffs: Diff[] = [];
  let batchTotal = 0n, onchainTotal = 0n, diffTotal = 0n;
  for (const row of ledgerRows) {
    const expected = BigInt(row.amount || '0');
    batchTotal += expected;

    // Safeheron 类按链上聚合核对；Privy 类以账本记录的 txHash 是否存在为准（链上即用户子地址转账）
    if (row.signProvider === 'safeheron') {
      const actual = row.txHash ? safeheronByHash.get(row.txHash) : undefined;
      if (actual == null) {
        diffs.push({ taskNo: row.taskNo, txHash: row.txHash, signProvider: row.signProvider, expected: expected.toString(), actual: 'MISSING', reason: 'missing_onchain' });
        diffTotal += expected;
        continue;
      }
      onchainTotal += actual;
      if (actual !== expected) {
        diffs.push({ taskNo: row.taskNo, txHash: row.txHash, signProvider: row.signProvider, expected: expected.toString(), actual: actual.toString(), reason: 'amount_mismatch' });
        diffTotal += (expected > actual ? expected - actual : actual - expected);
      }
    } else {
      // Privy 类：真·链上核验——账本标记 confirmed 的任务，其 txHash 必须在 Solana 链上确认
      if (!row.txHash) {
        diffs.push({ taskNo: row.taskNo, txHash: null, signProvider: row.signProvider, expected: expected.toString(), actual: 'NO_TXHASH', reason: 'missing_onchain' });
        diffTotal += expected;
      } else if (!privyConfirmedOnchain.has(row.txHash)) {
        // 账本说成功，但链上查不到该签名 → 真实差异（账实不符）
        diffs.push({ taskNo: row.taskNo, txHash: row.txHash, signProvider: row.signProvider, expected: expected.toString(), actual: 'NOT_ON_CHAIN', reason: 'missing_onchain' });
        diffTotal += expected;
      } else {
        onchainTotal += expected;
      }
    }
  }

  const status = diffs.length === 0 ? 'closed' : 'difference_pending';
  await db.update(reconciliationBatches).set({
    batchTxTotal: batchTotal.toString(),
    onchainTxTotal: onchainTotal.toString(),
    difference: diffTotal.toString(),
    differenceCount: diffs.length,
    details: diffs.length ? JSON.stringify(diffs.slice(0, 200)) : null,
    status,
    closedAt: status === 'closed' ? now : null,
    updatedAt: now,
  }).where(eq(reconciliationBatches.batchNo, batchNo));

  if (diffs.length > 0) {
    const head = diffs.slice(0, 15).map(d => `· ${d.taskNo} ${d.reason} 期望=${d.expected} 实际=${d.actual}`).join('\n');
    await sendTaskAlert(`⚠️ 三方对账差异\n批次: ${batchNo}\n差额(微单位): ${diffTotal}\n差异笔数: ${diffs.length}\n${head}`);
  }

  console.log(`[Reconciliation] batch=${batchNo} ledgerRows=${ledgerRows.length} diff=${diffTotal} count=${diffs.length} status=${status}`);
  return { batchNo, difference: diffTotal.toString(), differenceCount: diffs.length, status };
}
