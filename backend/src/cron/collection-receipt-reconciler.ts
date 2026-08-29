/**
 * Collection Receipt Reconciler — 归集回执对账
 *
 * sweep 广播后只落 on_chain_confirming 明细（不在线等回执——回执轮询 6~36s 曾让
 * trade-solana 触发的 HTTP tick 被客户端超时截断，广播成功但账全丢，2026-07-06
 * 两笔 ETH USDT 连续复现）。本模块挂在 fast tick 上，把 confirming 明细按链上
 * 真实回执推进成 confirmed / confirmation_failed，回填实付手续费（EVM: gasUsed×
 * effectiveGasPrice wei；SOL: getTransaction meta.fee lamports；TRON: 原生
 * wallet/gettransactioninfobyid 的 fee 字段 sun），并同步父任务成功/失败计数与
 * 失败熔断计数。
 *
 * 超时判定：长时间（SOL 10min / 其他 30min）仍无回执 → 保守判失败（EVM pending
 * 池丢弃 / SOL blockhash 过期 / TRON 未打包）。资金若稍后实际上链，链上余额已清零，
 * 下轮扫描自然不再重试；记录可人工核正——保守失败优于假成功。
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import { PrivyClient } from '@privy-io/node';
import type { Env } from '../index';
import { collectionTasks, collectionTransactions, gasTransactions } from '../database/privy-schema';
import { toGasDisplay } from '../utils/chain-gas-display';
import { applyFailStreakUpdates } from './collection-executor';
import type { SweepRecord } from './wallet-sweep';
import { classifyPrivyTrackedTransaction } from '../services/privy-transaction-tracking';

const BATCH = 25;
const STALE_MS_SOL = 10 * 60_000;
const STALE_MS_DEFAULT = 30 * 60_000;

// blockTimeMs：链上真实成交时间（ms）——供 collection-vault-reconciler 补账时使用，
// 常规回执对账流程（reconcileCollectionReceipts）本身不需要这个字段，忽略即可。
export type Verdict = {
  final: 'confirmed' | 'confirmation_failed';
  gasFee: string | null;
  blockTimeMs: number | null;
  errCode?: string | null;
  errMsg?: string | null;
} | null; // null = 回执未到

async function rpcPost(url: string, method: string, params: any[]): Promise<any> {
  const resp = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await resp.json() as any;
  if (data.error) throw new Error(`RPC ${method}: ${JSON.stringify(data.error)}`);
  return data.result;
}

// 导出供 collection-vault-reconciler 复用：同一套回执/手续费判定逻辑。
export async function checkEvm(env: Env, chainId: string, txHash: string): Promise<Verdict> {
  const rpc = chainId === 'ETH'
    ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}`
    : `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}`;
  const rec = await rpcPost(rpc, 'eth_getTransactionReceipt', [txHash]);
  if (!rec) return null;
  const ok = rec.status === '0x1' || rec.status === 1;
  let gasFee: string | null = null;
  try {
    if (rec.gasUsed && rec.effectiveGasPrice) gasFee = (BigInt(rec.gasUsed) * BigInt(rec.effectiveGasPrice)).toString();
  } catch { /* 字段格式异常，费用留空 */ }
  let blockTimeMs: number | null = null;
  try {
    const blk = await rpcPost(rpc, 'eth_getBlockByNumber', [rec.blockNumber, false]);
    if (blk?.timestamp) blockTimeMs = parseInt(blk.timestamp, 16) * 1000;
  } catch { /* 取不到区块时间不阻塞回执判定，留空由调用方兜底 */ }
  return {
    final: ok ? 'confirmed' : 'confirmation_failed', gasFee, blockTimeMs,
    errCode: ok ? null : 'CHAIN_REVERT',
    errMsg: ok ? null : String(rec.revertReason ?? rec.status ?? 'EVM transaction reverted').slice(0, 1000),
  };
}

export async function checkSol(env: Env, signature: string): Promise<Verdict> {
  const rpc = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  const res = await rpcPost(rpc, 'getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
  if (!res) return null;
  const gasFee = res.meta?.fee != null ? String(res.meta.fee) : null;
  const blockTimeMs = res.blockTime != null ? res.blockTime * 1000 : null;
  const ok = res.meta?.err == null;
  return {
    final: ok ? 'confirmed' : 'confirmation_failed', gasFee, blockTimeMs,
    errCode: ok ? null : 'CHAIN_REVERT',
    errMsg: ok ? null : JSON.stringify(res.meta?.err).slice(0, 1000),
  };
}

export async function checkTron(env: Env, txid: string): Promise<Verdict> {
  // 原生 API：fee 直接是实付 sun，receipt.result 是执行结果（TRC20 转账 REVERT/OUT_OF_ENERGY 可见；
  // TRX 原生转账无 receipt.result 字段，进块即成功）；blockTimeStamp 本身就是 ms 时间戳，无需换算。
  const resp = await fetch(`https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}/wallet/gettransactioninfobyid`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: txid }),
  });
  const data = await resp.json() as any;
  if (!data?.id || data.blockNumber == null) return null; // 空对象/未打包
  const result = data.receipt?.result;
  const ok = result == null || result === 'SUCCESS';
  return {
    final: ok ? 'confirmed' : 'confirmation_failed',
    gasFee: data.fee != null ? String(data.fee) : '0', blockTimeMs: data.blockTimeStamp ?? null,
    errCode: ok ? null : 'CHAIN_REVERT',
    errMsg: ok ? null : String(data.resMessage ?? result ?? 'TRON transaction failed').slice(0, 1000),
  };
}

/** 重算父任务成功/失败计数（从明细表按状态聚合，天然幂等）。 */
async function recomputeTaskCounts(db: ReturnType<typeof drizzle>, taskId: string): Promise<void> {
  const rows = await db.select({ status: collectionTransactions.status, amount: collectionTransactions.amount, gasFee: collectionTransactions.gasFee })
    .from(collectionTransactions)
    .where(eq(collectionTransactions.taskId, taskId)).all();
  const success = rows.filter((r) => r.status === 'confirmed').length;
  const fail = rows.filter((r) => r.status === 'confirmation_failed' || r.status === 'packing_failed').length;
  const actualAmount = rows.filter((r) => r.status === 'confirmed').reduce((sum, r) => sum + (BigInt(r.amount || '0')), 0n).toString();
  const totalAmount = rows.reduce((sum, r) => sum + (BigInt(r.amount || '0')), 0n).toString();
  const task = await db.select({ chainId: collectionTasks.chainId }).from(collectionTasks).where(eq(collectionTasks.taskId, taskId)).get();
  const gas = rows.reduce((sum, r) => {
    if (!r.gasFee || !task) return sum;
    return sum + (Number.parseFloat(toGasDisplay(task.chainId, r.gasFee).amount ?? '0') || 0);
  }, 0);
  const pending = rows.some((r) => r.status === 'on_chain_confirming');
  await db.update(collectionTasks)
    .set({
      totalAmount,
      plannedAmount: totalAmount,
      actualAmount,
      gasAmount: gas.toFixed(8),
      gasCurrency: task ? toGasDisplay(task.chainId, rows.find((r) => r.gasFee)?.gasFee ?? null).currency : null,
      successCount: success,
      failCount: fail,
      status: pending ? 'running' : (fail > 0 && success === 0 ? 'failed' : 'completed'),
      updatedAt: Date.now(),
    })
    .where(eq(collectionTasks.taskId, taskId));
}

export async function reconcileCollectionReceipts(env: Env): Promise<{ scanned: number; confirmed: number; failed: number; pending: number }> {
  const out = { scanned: 0, confirmed: 0, failed: 0, pending: 0 };
  if (!env.D1_SAFEHERON_DATABASE || !env.ANKR_API_KEY) return out;
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  const rows = await db.select({
    txId:        collectionTransactions.txId,
    taskId:      collectionTransactions.taskId,
    txHash:      collectionTransactions.txHash,
    providerTxId: collectionTransactions.providerTxId,
    fromAddress: collectionTransactions.fromAddress,
    collectedAt: collectionTransactions.collectedAt,
    gasFee:      collectionTransactions.gasFee,
    chainId:     collectionTasks.chainId,
    token:       collectionTasks.token,
  }).from(collectionTransactions)
    .innerJoin(collectionTasks, eq(collectionTransactions.taskId, collectionTasks.taskId))
    .where(eq(collectionTransactions.status, 'on_chain_confirming'))
    .limit(BATCH).all();

  out.scanned = rows.length;
  if (!rows.length) return out;

  const touchedTasks = new Set<string>();
  const finalizedByGroup = new Map<string, SweepRecord[]>(); // `${chainId}|${token}` → 终态记录（熔断计数用）
  let privyClient: PrivyClient | null = null;
  const getPrivyClient = () => {
    privyClient ??= new PrivyClient({ appId: env.PRIVY_APP_ID || '', appSecret: env.PRIVY_APP_SECRET || '' });
    return privyClient;
  };

  for (const r of rows) {
    const chain = (r.chainId || '').toUpperCase();
    let effectiveTxHash = r.txHash?.trim() || null;
    let verdict: Verdict = null;
    try {
      // Sponsored EVM 广播阶段 hash 按 Privy 契约为空。先用 transaction_id 查询最终 hash，
      // 不能把这种正常中间态误判为 MISSING_TX_HASH。
      if (!effectiveTxHash && r.providerTxId) {
        const tracked = classifyPrivyTrackedTransaction(
          await getPrivyClient().transactions().get(r.providerTxId),
        );
        if (tracked.kind === 'hash') {
          effectiveTxHash = tracked.txHash;
          // hash 一旦拿到立即写穿两张明细表；即使后续链上 receipt 暂未可见，下轮也无需再次查 Privy。
          await db.batch([
            db.update(collectionTransactions)
              .set({ txHash: effectiveTxHash, updatedAt: Date.now() })
              .where(eq(collectionTransactions.txId, r.txId)),
            db.update(gasTransactions)
              .set({ txHash: effectiveTxHash, updatedAt: Date.now() })
              .where(eq(gasTransactions.txId, r.txId)),
          ]);
          console.log(`[ReceiptReconcile] recovered Privy chain hash providerTxId=${r.providerTxId} tx=${effectiveTxHash.slice(0, 16)}…`);
        } else if (tracked.kind === 'failed') {
          verdict = {
            final: 'confirmation_failed', gasFee: null, blockTimeMs: null,
            errCode: tracked.errCode, errMsg: tracked.errMsg,
          };
        }
      }

      if (!verdict && !effectiveTxHash && !r.providerTxId) verdict = {
        final: 'confirmation_failed', gasFee: null, blockTimeMs: null,
        errCode: 'MISSING_TX_HASH', errMsg: '确认中记录缺少交易哈希和 Privy transaction_id',
      }; // legacy/异常数据：既无 hash 又无恢复键才是真缺失
      else if (!verdict && effectiveTxHash && chain === 'SOL') verdict = await checkSol(env, effectiveTxHash);
      else if (!verdict && effectiveTxHash && chain === 'TRON') verdict = await checkTron(env, effectiveTxHash);
      else if (!verdict && effectiveTxHash) verdict = await checkEvm(env, chain, effectiveTxHash); // ETH / BSC / BSC_BNB
    } catch (e: any) {
      console.warn(`[ReceiptReconcile] ${chain} ${effectiveTxHash?.slice(0, 12) ?? r.providerTxId ?? '-'}… 回执/Privy 查询失败（下轮重试）: ${e.message}`);
      out.pending++;
      continue;
    }

    if (!verdict) {
      const staleMs = chain === 'SOL' ? STALE_MS_SOL : STALE_MS_DEFAULT;
      if (r.collectedAt && Date.now() - r.collectedAt > staleMs) {
        verdict = {
          final: 'confirmation_failed', gasFee: null, blockTimeMs: null,
          errCode: 'RECEIPT_TIMEOUT', errMsg: `超过 ${Math.round(staleMs / 60000)} 分钟仍无链上回执`,
        };
        console.warn(`[ReceiptReconcile] ${chain} ${r.txHash?.slice(0, 12)}… 超 ${Math.round(staleMs / 60000)}min 无回执，保守判失败`);
      } else {
        out.pending++;
        continue;
      }
    }

    // TRON：广播时已写入能量租赁成本（链下付给 TronSave，链上查不到），checkTron 拿到的
    // fee 只是带宽/净额烧损部分——两者来源不同，须相加而非覆盖，否则能量成本会被冲掉。
    let gasFeeUpdate: string | null = verdict.gasFee;
    if (chain === 'TRON' && verdict.gasFee != null && r.gasFee) {
      try { gasFeeUpdate = (BigInt(r.gasFee) + BigInt(verdict.gasFee)).toString(); } catch { /* 既有值非数字，退回原始覆盖 */ }
    }

    try {
      await db.update(collectionTransactions)
        .set({
          status: verdict.final,
          ...(effectiveTxHash ? { txHash: effectiveTxHash } : {}),
          ...(gasFeeUpdate != null ? { gasFee: gasFeeUpdate } : {}),
          errCode: verdict.final === 'confirmation_failed' ? (verdict.errCode ?? 'CHAIN_CONFIRMATION_FAILED') : null,
          errMsg: verdict.final === 'confirmation_failed' ? (verdict.errMsg ?? '链上确认失败') : null,
          updatedAt: Date.now(),
        })
        .where(eq(collectionTransactions.txId, r.txId));
    } catch (e: any) {
      console.error(`[ReceiptReconcile] 状态回写失败 txId=${r.txId}: ${e.message}`, e);
      continue;
    }

    // 同步「Gas费钱包管理」的 gas_transactions：txId 与 collection_transactions 共用同一个值。
    // collection_transactions 一旦转终态就永远退出本函数顶部的 on_chain_confirming 查询，
    // 之后不会再有任何代码路径重新访问这一行——写失败必须当场重试几次，否则这条 gas_transactions
    // 记录会永久卡在 on_chain_confirming，没有后续巡检能发现并纠正。
    const disp = gasFeeUpdate != null ? toGasDisplay(chain, gasFeeUpdate) : null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await db.update(gasTransactions)
          .set({ status: verdict.final, ...(effectiveTxHash ? { txHash: effectiveTxHash } : {}), ...(disp ? { gasAmount: disp.amount } : {}), updatedAt: Date.now() })
          .where(eq(gasTransactions.txId, r.txId));
        break;
      } catch (e: any) {
        if (attempt === 3) {
          console.error(`[ReceiptReconcile] gas_transactions 回写失败（已重试 3 次）txId=${r.txId}: ${e.message}`, e);
        } else {
          await new Promise((res) => setTimeout(res, 200 * attempt));
        }
      }
    }

    if (verdict.final === 'confirmed') out.confirmed++; else out.failed++;
    touchedTasks.add(r.taskId!);
    const gk = `${r.chainId}|${r.token}`;
    if (!finalizedByGroup.has(gk)) finalizedByGroup.set(gk, []);
    finalizedByGroup.get(gk)!.push({
      chainId: r.chainId!, token: r.token!, fromAddress: r.fromAddress ?? '',
      toWallet: '', amountMicro: '0', txHash: effectiveTxHash, gasFee: null, status: verdict.final,
    });
    console.log(`[ReceiptReconcile] ${verdict.final === 'confirmed' ? '✅' : '❌'} ${chain}/${r.token} ${effectiveTxHash?.slice(0, 16) ?? r.providerTxId ?? '-'}… → ${verdict.final}`);
  }

  for (const taskId of touchedTasks) {
    await recomputeTaskCounts(db, taskId).catch((e) =>
      console.error(`[ReceiptReconcile] 任务计数重算失败 ${taskId}: ${e.message}`, e));
  }
  for (const [gk, recs] of finalizedByGroup) {
    const [chainId, token] = gk.split('|');
    await applyFailStreakUpdates(env, chainId!, token!, recs).catch((e) =>
      console.error(`[ReceiptReconcile] 熔断计数更新失败 ${gk}: ${e.message}`, e));
  }

  return out;
}
