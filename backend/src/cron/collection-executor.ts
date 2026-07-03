/**
 * Collection Executor — 策略驱动的归集执行器
 *
 * 取代「每 5min 无条件全量 sweep」：读 collection_strategies，按
 *   - 启用状态（status=active）
 *   - 间隔（last_run_at + interval_minutes）
 *   - Gas 闸门（当前打包 Gas > max_gas_fee 则本轮暂停）
 *   - 触发阈值（余额 > trigger_amount）
 *   - 单次最大钱包数（max_wallets_per_task）
 * 触发归集，并把每笔结果写入 collection_tasks / collection_transactions，供后台「归集任务/归集明细」展示。
 *
 * 安全兜底：若一条 active 策略都没有，回退到旧的全量 runWalletSweep，避免资金「悄无声息地停止归集」。
 *
 * 复用：executeCollection() 同时被「手动归集」（管理后台批量勾选）调用，立即建任务执行。
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import type { Env } from '../index';
import { collectionStrategies, collectionTasks, collectionTransactions } from '../database/privy-schema';
import {
  sweepSolanaTokens, sweepEvmTokens, sweepTronUsdt, runWalletSweep,
  type SweepRecord, type SweepOpts,
} from './wallet-sweep';

const ERC20_GAS_LIMIT = 80_000n;

/** 生成归集任务 ID：DCRJ + yyyymmddHHMM + 4 位随机 */
function genTaskId(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  const rand = Math.floor(Math.random() * 10000);
  return `DCRJ${stamp}${p(rand, 4)}`;
}

/** 生成内部交易 ID */
function genTxId(): string {
  return `ct_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/** chainId 归一化别名集合（策略链 → sweep 记录可能出现的 chainId）。 */
function chainAliases(chainId: string): Set<string> {
  const c = chainId.toUpperCase();
  if (c === 'SOL' || c === 'SOLANA')                 return new Set(['SOL']);
  if (c === 'TRON')                                  return new Set(['TRON']);
  if (c === 'ETH' || c === 'ETHEREUM')               return new Set(['ETH']);
  if (c === 'BSC' || c === 'BNB' || c === 'BSC_BNB') return new Set(['BSC_BNB']);
  return new Set([c]);
}

/** 按链分发到对应的 sweep 原语。 */
async function sweepForChain(env: Env, chainId: string, opts: SweepOpts): Promise<void> {
  const c = chainId.toUpperCase();
  if (c === 'SOL' || c === 'SOLANA') { await sweepSolanaTokens(env, opts); return; }
  if (c === 'TRON')                  { await sweepTronUsdt(env, opts);  return; }
  if (c === 'ETH' || c === 'ETHEREUM' || c === 'BSC' || c === 'BNB' || c === 'BSC_BNB') {
    await sweepEvmTokens(env, opts); return;
  }
  console.warn(`[CollectionExec] 未知链 ${chainId}，跳过`);
}

/**
 * Gas 闸门（best-effort）：当前打包成本是否在策略可接受范围内。
 * - EVM：估算一笔 ERC-20 转账的 native 费用，与 maxGasFee（按 native 单位，如 ETH）比较。
 * - SOL/TRON：费用极低或由 faucet/能量租赁覆盖，不做闸门，返回 true（仅记录）。
 */
async function gasGateOk(env: Env, chainId: string, maxGasFee: string | null): Promise<boolean> {
  if (!maxGasFee) return true;
  const max = parseFloat(maxGasFee);
  if (!isFinite(max) || max <= 0) return true;

  const c = chainId.toUpperCase();
  const rpc =
    c === 'ETH' || c === 'ETHEREUM' ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` :
    c === 'BSC' || c === 'BNB' || c === 'BSC_BNB' ? `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}` :
    null;
  if (!rpc) return true; // SOL/TRON 不设闸门

  try {
    const resp = await fetch(rpc, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_gasPrice', params: [] }),
    });
    const data = await resp.json() as any;
    const gasPriceWei = BigInt(data?.result ?? '0');
    const feeWei = gasPriceWei * ERC20_GAS_LIMIT;
    const feeNative = Number(feeWei) / 1e18;
    if (feeNative > max) {
      console.log(`[CollectionExec] gas 闸门：${chainId} 当前费 ${feeNative} > 上限 ${max}，暂停`);
      return false;
    }
    return true;
  } catch (e: any) {
    console.warn(`[CollectionExec] gas 闸门查询失败（放行）: ${e.message}`, e);
    return true;
  }
}

export interface ExecuteCollectionParams {
  chainId: string;
  token: string;
  minAmountMicro?: bigint;   // 触发阈值（微单位）；不传用链默认最小值
  maxWallets?: number;
  addresses?: string[];      // 仅归集这些地址（手动归集勾选行）
  source: string;            // 来源标记：strategy:xxx | manual
  taskId?: string;           // 复用已建任务（手动归集预创建）
}

/**
 * 执行一次归集：建任务 → 调 sweep（带 sink 回收每笔结果）→ 写 collection_transactions → 回填任务计数。
 * 同时被策略执行器与手动归集调用。
 */
export async function executeCollection(env: Env, params: ExecuteCollectionParams): Promise<{
  taskId: string; totalWallets: number; successCount: number; failCount: number; totalAmount: string;
}> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const taskId = params.taskId ?? genTaskId();
  const now = Date.now();

  await db.insert(collectionTasks).values({
    taskId, chainId: params.chainId, token: params.token,
    totalWallets: 0, totalAmount: '0', successCount: 0, failCount: 0,
    status: 'running', createdAt: now, updatedAt: now,
  }).onConflictDoUpdate({
    target: collectionTasks.taskId,
    set: { status: 'running', updatedAt: now },
  });

  const allowChains = chainAliases(params.chainId);
  const records: SweepRecord[] = [];
  const sink = (r: SweepRecord) => {
    // 任务内只收本策略链 + 本币种的记录（sweepEvmTokens 会同时扫 ETH/BSC，需过滤保证任务一致）
    if (allowChains.has(r.chainId) && (!params.token || r.token === params.token)) records.push(r);
  };

  try {
    await sweepForChain(env, params.chainId, {
      token: params.token,
      minAmountMicro: params.minAmountMicro,
      maxWallets: params.maxWallets,
      addresses: params.addresses,
      sink,
    });
  } catch (e: any) {
    console.error(`[CollectionExec] task=${taskId} sweep error: ${e.message}`, e);
  }

  let success = 0, fail = 0;
  let totalMicro = 0n;
  for (const r of records) {
    try {
      await db.insert(collectionTransactions).values({
        txId:           genTxId(),
        taskId,
        tradeAccountId: r.userId ?? null,
        txHash:         r.txHash,
        fromAddress:    r.fromAddress,
        toWallet:       r.toWallet,
        amount:         r.amountMicro,
        gasFee:         r.gasFee,
        status:         r.status === 'confirmed' ? 'confirmed' : 'confirmation_failed',
        collectedAt:    Date.now(),
      });
    } catch (e: any) {
      console.error(`[CollectionExec] write tx failed: ${e.message}`, e);
    }
    if (r.status === 'confirmed') { success++; try { totalMicro += BigInt(r.amountMicro || '0'); } catch {} }
    else fail++;
  }

  await db.update(collectionTasks).set({
    totalWallets: records.length,
    totalAmount:  totalMicro.toString(),
    successCount: success,
    failCount:    fail,
    status:       'completed',
    updatedAt:    Date.now(),
  }).where(eq(collectionTasks.taskId, taskId));

  console.log(`[CollectionExec] task=${taskId} ${params.chainId}/${params.token} src=${params.source} wallets=${records.length} ok=${success} fail=${fail} total=${(Number(totalMicro) / 1e6).toFixed(4)}`);
  return { taskId, totalWallets: records.length, successCount: success, failCount: fail, totalAmount: totalMicro.toString() };
}

/**
 * Cron 主入口：策略驱动归集。挂在每分钟触发的 cron 上（与入金检测同一个 tick），取代 runWalletSweep。
 * 每个策略自己的执行频率由 collection_strategies.interval_minutes 控制，不是每次 tick 都真的归集。
 */
// 间隔闸门抖动容差：cron 调度抖动 + 上一轮执行耗时会蚕食「整 interval」间隔，
// 使 (now - lastRunAt) 在某个 tick 略小于 interval → 那一轮被跳过。
// 留 90s 容差：只要已过 (interval - 90s) 即放行。tick 间隔固定 1 分钟且远小于容差，
// 门开启后下一个 tick 必然命中，不会因为跳过太多 tick 而拖成两三倍周期。
const GATE_TOLERANCE_MS = 90_000;

export async function runStrategyDrivenCollection(env: Env, ctx: ExecutionContext): Promise<void> {
  if (!env.D1_SAFEHERON_DATABASE) { console.warn('[CollectionExec] D1 未配置，skip'); return; }
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  const strategies = await db.select().from(collectionStrategies)
    .where(eq(collectionStrategies.status, 'active')).all();

  if (!strategies.length) {
    console.warn('[CollectionExec] 无 active 归集策略 → 回退全量兜底 sweep（防止资金停止归集）');
    return runWalletSweep(env, ctx);
  }

  const now = Date.now();
  for (const s of strategies) {
    // 间隔闸门（带抖动容差，防止 5 分钟边界被整轮跳过）
    if (s.lastRunAt && now - s.lastRunAt < (s.intervalMinutes || 3) * 60_000 - GATE_TOLERANCE_MS) {
      continue;
    }
    // Gas 闸门
    if (!(await gasGateOk(env, s.chainId, s.maxGasFee))) {
      continue;
    }

    await executeCollection(env, {
      chainId:        s.chainId,
      token:          s.token,
      minAmountMicro: s.triggerAmount ? BigInt(s.triggerAmount) : undefined,
      maxWallets:     s.maxWalletsPerTask ?? undefined,
      source:         `strategy:${s.strategyId}`,
    }).catch(e => console.error(`[CollectionExec] strategy=${s.strategyId} failed: ${e.message}`));

    await db.update(collectionStrategies)
      .set({ lastRunAt: now, updatedAt: now })
      .where(eq(collectionStrategies.strategyId, s.strategyId));
  }
}
