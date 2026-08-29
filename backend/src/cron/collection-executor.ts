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
 * 安全兜底：仅当策略表尚未初始化（一条策略都没有）时，才按默认
 * (chainId,token) 组合逐个走 executeCollection 全量归集。只要策略表已有数据，
 * 「全部 disabled」就表示运营明确要求停止自动归集，不能再触发兜底资金动作。
 *
 * 复用：executeCollection() 同时被「手动归集」（管理后台批量勾选）调用，立即建任务执行。
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, eq, gte, isNull, lt, or, sql } from 'drizzle-orm';
import type { Env } from '../index';
import { collectionStrategies, collectionTasks, collectionTransactions, collectionFailStreaks, gasTransactions } from '../database/privy-schema';
import { sendLarkAlert } from '../services/hot-wallet-monitor';
import { toGasDisplay } from '../utils/chain-gas-display';
import {
  sweepSolanaTokens, sweepEvmTokens, sweepTronUsdt, sweepEvmNative, sweepTronNative,
  type SweepRecord, type SweepGasRecord, type SweepOpts,
} from './wallet-sweep';

const GAS_ACCOUNT_NAMES: Record<string, string> = {
  'privy-gas-sponsorship': 'Privy Gas Sponsorship',
  catfee: 'CatFee',
  tronsave: 'TronSave',
  'safeheron-gas-service': 'Safeheron Gas Service',
  'safeheron-activation-gas-wallet': 'Safeheron Activation Gas Wallet',
  'gas-wallet': 'Safeheron Gas Wallet',
  unknown: 'Unknown',
};

// 兜底路径覆盖的 (chainId, token) 组合——与生产已配置的 7 条策略保持一致，
// 策略表清空/查询异常时至少能按这个默认组合继续归集，同时走完整审计。
const FALLBACK_STRATEGY_PAIRS: Array<{ chainId: string; token: string }> = [
  { chainId: 'SOL',  token: 'USDC' }, { chainId: 'SOL',  token: 'USDT' },
  { chainId: 'ETH',  token: 'USDC' }, { chainId: 'ETH',  token: 'USDT' },
  { chainId: 'BSC',  token: 'USDC' }, { chainId: 'BSC',  token: 'USDT' },
  { chainId: 'TRON', token: 'USDT' },
];

// 兜底路径统一阈值：不传 minAmountMicro 时，各 sweep 函数各自的默认最小值差异很大
// （SOL 0.01U、ETH/BSC/TRON 也各不相同，都是"扫这笔划不划算"的 gas 经济学下限，不是
// "值不值得触发一次归集"的业务阈值）——策略实际配置在 1U~5U 之间，统一按 5U顶格。
const FALLBACK_MIN_AMOUNT_MICRO = 5_000_000n;

// 连续失败达此次数即熔断：自动路径跳过该地址（不再耗 RPC/gas 重试），并推一次 Lark 告警。
// 24h 内不重复告警；24h 后允许再给一次重试机会（问题可能已被人工修复，避免永久拉黑）。
const FAIL_STREAK_LIMIT = 3;
const FAIL_STREAK_RESET_MS = 24 * 3600_000;

/** 读取某 (链,币种) 下已熔断的地址集合，供自动归集跳过（手动归集允许管理员强制重试，不受此限制）。 */
async function loadExcludedAddresses(env: Env, chainId: string, token: string): Promise<Set<string>> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const rows = await db.select({ address: collectionFailStreaks.address, alertedAt: collectionFailStreaks.alertedAt })
    .from(collectionFailStreaks)
    .where(and(
      eq(collectionFailStreaks.chainId, chainId),
      eq(collectionFailStreaks.token, token),
      gte(collectionFailStreaks.streak, FAIL_STREAK_LIMIT),
    )).all();
  const now = Date.now();
  const excluded = new Set<string>();
  for (const r of rows) {
    if (r.alertedAt && now - r.alertedAt > FAIL_STREAK_RESET_MS) continue; // 冷却期已过，给一次重试机会
    excluded.add(r.address);
  }
  return excluded;
}

/** 按本轮归集结果更新失败熔断计数：成功清零，失败自增；首次达阈值推 Lark 告警（只告警一次）。 */
export async function applyFailStreakUpdates(env: Env, chainId: string, token: string, records: SweepRecord[]): Promise<void> {
  if (!records.length) return;
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const now = Date.now();
  for (const r of records) {
    if (r.status === 'confirmed') {
      await db.delete(collectionFailStreaks).where(and(
        eq(collectionFailStreaks.chainId, chainId), eq(collectionFailStreaks.token, token), eq(collectionFailStreaks.address, r.fromAddress),
      )).catch(() => {});
      continue;
    }
    try {
      const updated = await db.insert(collectionFailStreaks)
        .values({ chainId, token, address: r.fromAddress, streak: 1, lastFailedAt: now, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [collectionFailStreaks.chainId, collectionFailStreaks.token, collectionFailStreaks.address],
          set: { streak: sql`${collectionFailStreaks.streak} + 1`, lastFailedAt: now, updatedAt: now },
        })
        .returning({ streak: collectionFailStreaks.streak });
      const streak = updated[0]?.streak ?? 1;
      if (streak === FAIL_STREAK_LIMIT) {
        await db.update(collectionFailStreaks).set({ alertedAt: now }).where(and(
          eq(collectionFailStreaks.chainId, chainId), eq(collectionFailStreaks.token, token), eq(collectionFailStreaks.address, r.fromAddress),
        ));
        await sendLarkAlert(env,
          `🔴 归集熔断：${chainId} ${token} 地址 ${r.fromAddress}\n连续 ${FAIL_STREAK_LIMIT} 次归集失败，自动归集已暂停对其重试（24h 后恢复尝试）。请人工排查后可在后台手动归集强制重试。`,
        ).catch(() => {});
      }
    } catch (e: any) {
      console.error(`[CollectionExec] fail-streak upsert error: ${e.message}`, e);
    }
  }
}

const ERC20_GAS_LIMIT = 80_000n;

/** 生成归集任务 ID：DCRJ + yyyymmddHHMM + 4 位随机（供 manualCollect 预生成 taskId 使用） */
export function genTaskId(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  const rand = Math.floor(Math.random() * 10000);
  return `DCRJ${stamp}${p(rand, 4)}`;
}

/** 生成内部交易 ID。用 randomUUID 而非 Date.now()+弱随机数——sink() 可能被并发调用
 * （EVM 归集改批量并发广播后），毫秒级时间戳 + 1e6 随机数在并发下有真实碰撞概率，
 * 会导致 collection_transactions 唯一键冲突、整条记录被静默丢弃。 */
function genTxId(): string {
  return `ct_${crypto.randomUUID().replace(/-/g, '')}`;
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

type SweepResult = { swept: number; skipped: number; failed: number; lockSkipped: number; notes?: string[] };

/** 按链+币种分发到对应的 sweep 原语（原生 gas 币种走 native sweep，稳定币走 token sweep）。
 * 把底层 sweep 的 {swept,skipped,failed,lockSkipped} 原样返回——executeCollection 靠
 * lockSkipped 区分"有余额但被并发锁弹开"（应提示重试）和"这地址真的没啥可收"（正常空轮）。 */
async function sweepForChain(env: Env, chainId: string, opts: SweepOpts): Promise<SweepResult | void> {
  const c = chainId.toUpperCase();
  const token = (opts.token || '').toUpperCase();
  if (c === 'SOL' || c === 'SOLANA') { return await sweepSolanaTokens(env, opts); }
  if (c === 'TRON') {
    if (token === 'TRX') { return await sweepTronNative(env, opts); }
    return await sweepTronUsdt(env, opts);
  }
  if (c === 'ETH' || c === 'ETHEREUM' || c === 'BSC' || c === 'BNB' || c === 'BSC_BNB') {
    // 显式限定到调用方本来要的那条 EVM 子链——不传的话 sweepEvmTokens/sweepEvmNative
    // 会把 ETH+BSC 都扫一遍，另一条链广播成功的记录会被 sink() 的 chainId 过滤器丢弃。
    const evmChainId = (c === 'BSC' || c === 'BNB' || c === 'BSC_BNB') ? 'BSC_BNB' : 'ETH';
    const evmOpts = { ...opts, chainId: evmChainId };
    if (token === 'ETH' || token === 'BNB') { return await sweepEvmNative(env, evmOpts); }
    return await sweepEvmTokens(env, evmOpts);
  }
  console.warn(`[CollectionExec] 未知链 ${chainId}，跳过`);
}

async function rpcCall(url: string, method: string, params: any[]): Promise<any> {
  const resp = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await resp.json() as any;
  if (data.error) throw new Error(`RPC ${method} error: ${JSON.stringify(data.error)}`);
  return data.result;
}

// Solana 归集交易固定 2 个签名（用户转账权限 + faucet fee payer），保守按 base fee 估算；
// 拥堵时叠加最近优先费中位数（按 SPL transfer ~20000 CU 估算）。
const SOL_BASE_FEE_LAMPORTS = 10_000n; // 2 签名 × 5000 lamports
const SOL_ESTIMATED_CU = 20_000;
async function solGasFeeSol(env: Env): Promise<number> {
  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  let priorityLamports = 0n;
  try {
    const fees = await rpcCall(rpcUrl, 'getRecentPrioritizationFees', []);
    const vals = (fees ?? []).map((f: any) => Number(f.prioritizationFee || 0)).sort((a: number, b: number) => a - b);
    const median = vals.length ? vals[Math.floor(vals.length / 2)] : 0;
    priorityLamports = BigInt(Math.ceil((median * SOL_ESTIMATED_CU) / 1_000_000));
  } catch { /* 查询失败按 base fee 计（几乎不会超阈值，fail-open 合理） */ }
  return Number(SOL_BASE_FEE_LAMPORTS + priorityLamports) / 1e9;
}

// TRON：按「租能量实际成本」口径估算——与归集真实执行路径一致（sweepTronUsdt →
// ensureEnergyForCollection 走 CatFee(主)/TronSave(备) 租 65000 能量/1h，而非烧 TRX）。
// 此前用「无委托纯烧 TRX」最坏口径（getEnergyFee×130k ≈ 13 TRX），比实付（租赁通常 1~2 TRX）
// 高一个量级，导致闸门长期误拦。
// receiver 用归集金库地址（已激活，只影响报价精度不影响数量级）；报价拿不到时回退
// 烧币口径（此时若真走到兜底发 TRX 自烧，烧币价就是真实成本，回退口径反而正确）。
const TRON_RENT_ENERGY = 65_000;       // 与 tron-energy.service TRC20_TRANSFER_ENERGY 一致
const TRON_RENT_OVERHEAD_TRX = 1;      // 激活/带宽小额 TRX 余量
const TRON_BURN_ENERGY = 130_000n;     // 回退口径：无委托能量纯烧 TRX 的保守上限
async function tronGasFeeTrx(env: Env): Promise<number> {
  try {
    const receiver = (env as any).LB_LD_TRON_ADDRESS as string | undefined;
    if (receiver) {
      const { getBestRentalQuote } = await import('../services/energy-rental');
      const quote = await getBestRentalQuote(env, TRON_RENT_ENERGY, 1, receiver);
      const rentTrx = quote ? parseFloat(quote.costTRX) : 0;
      if (rentTrx > 0) return rentTrx + TRON_RENT_OVERHEAD_TRX;
    }
  } catch (e: any) {
    console.warn(`[CollectionExec] 能量租赁报价失败（CatFee+TronSave），回退烧币口径: ${e.message}`);
  }
  const ankrKey = env.ANKR_API_KEY || '';
  const resp = await fetch(`https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/getchainparameters`, { method: 'POST' });
  const data = await resp.json() as any;
  const param = (data?.chainParameter ?? []).find((p: any) => p.key === 'getEnergyFee');
  const feePerEnergySun = BigInt(param?.value ?? 420); // 查不到时用当前网络常见值兜底
  return Number(feePerEnergySun * TRON_BURN_ENERGY) / 1e6;
}

/**
 * 单笔归集 Gas 预估（best-effort，供待归集列表「预估 Gas」列与分组汇总使用）。
 * 与 gasGateOk 同一套口径：SOL=base+优先费中位数、TRON=能量租赁实价、EVM=gasPrice×80k。
 * 查询失败返回 null（前端展示 --），绝不抛错阻塞列表。
 */
export async function estimateCollectionGasFee(
  env: Env, chainId: string,
): Promise<{ amount: number; currency: string } | null> {
  const c = chainId.toUpperCase();
  try {
    if (c === 'SOL' || c === 'SOLANA') return { amount: await solGasFeeSol(env), currency: 'SOL' };
    if (c === 'TRON')                  return { amount: await tronGasFeeTrx(env), currency: 'TRX' };
    if (c === 'ETH' || c === 'ETHEREUM' || c === 'BSC' || c === 'BNB' || c === 'BSC_BNB') {
      const isBsc = c !== 'ETH' && c !== 'ETHEREUM';
      const rpc = isBsc
        ? `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}`
        : `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}`;
      const gasPriceWei = BigInt(await rpcCall(rpc, 'eth_gasPrice', []));
      return { amount: Number(gasPriceWei * ERC20_GAS_LIMIT) / 1e18, currency: isBsc ? 'BNB' : 'ETH' };
    }
  } catch (e: any) {
    console.warn(`[CollectionExec] gas 预估失败 ${chainId}: ${e.message}`);
  }
  return null;
}

/**
 * Gas 闸门（best-effort）：当前打包成本是否在策略可接受范围内，四条链均生效。
 * - EVM：估算一笔 ERC-20 转账的 native 费用。
 * - SOL：base fee + 最近优先费中位数估算。
 * - TRON：按链参数 getEnergyFee 估算无委托能量时的最坏成本。
 * 策略配置了 maxGasFee 后，查询失败一律 fail-closed（暂停并告警）。否则 RPC 故障时
 * 恰好绕过运营设置的成本上限，可能在费用异常时继续执行资金动作。
 */
async function gasGateOk(env: Env, chainId: string, maxGasFee: string | null): Promise<boolean> {
  if (!maxGasFee) return true;
  const max = parseFloat(maxGasFee);
  if (!isFinite(max) || max <= 0) {
    console.error(`[CollectionExec] gas 闸门配置非法：chain=${chainId} maxGasFee=${maxGasFee}，暂停归集`);
    return false;
  }

  const c = chainId.toUpperCase();

  if (c === 'ETH' || c === 'ETHEREUM' || c === 'BSC' || c === 'BNB' || c === 'BSC_BNB') {
    const rpc = (c === 'ETH' || c === 'ETHEREUM')
      ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}`
      : `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}`;
    try {
      const gasPriceWei = BigInt(await rpcCall(rpc, 'eth_gasPrice', []));
      const feeNative = Number(gasPriceWei * ERC20_GAS_LIMIT) / 1e18;
      if (feeNative > max) {
        console.log(`[CollectionExec] gas 闸门：${chainId} 当前费 ${feeNative} > 上限 ${max}，暂停`);
        return false;
      }
      return true;
    } catch (e: any) {
      console.error(`[CollectionExec] gas 闸门查询失败（暂停）: ${e.message}`, e);
      return false;
    }
  }

  if (c === 'SOL' || c === 'SOLANA') {
    try {
      const feeSol = await solGasFeeSol(env);
      if (feeSol > max) {
        console.log(`[CollectionExec] gas 闸门：SOL 当前费 ${feeSol} > 上限 ${max}，暂停`);
        return false;
      }
      return true;
    } catch (e: any) {
      console.error(`[CollectionExec] SOL gas 闸门查询失败（暂停）: ${e.message}`, e);
      return false;
    }
  }

  if (c === 'TRON') {
    try {
      const feeTrx = await tronGasFeeTrx(env);
      if (feeTrx > max) {
        console.log(`[CollectionExec] gas 闸门：TRON 当前费 ${feeTrx} > 上限 ${max}，暂停`);
        return false;
      }
      return true;
    } catch (e: any) {
      console.error(`[CollectionExec] TRON gas 闸门查询失败（暂停）: ${e.message}`, e);
      return false;
    }
  }

  console.error(`[CollectionExec] gas 闸门不支持链 ${chainId}，已配置 maxGasFee 时暂停归集`);
  return false;
}

export interface ExecuteCollectionParams {
  chainId: string;
  token: string;
  minAmountMicro?: bigint;   // 触发阈值（微单位）；不传用链默认最小值
  immediateStorageAmountMicro?: bigint; // 超过单地址最高存储值时立即归集
  maxWallets?: number;
  addresses?: string[];      // 仅归集这些地址（手动归集勾选行）
  source: string;            // 来源标记：strategy:xxx | manual
  taskId?: string;           // 复用已建任务（手动归集预创建）
  // false 时空轮（0 笔归集）不写 collection_tasks，避免策略巡检把任务列表刷满 0 金额记录；
  // 默认 true（手动归集即使 0 笔也保留任务，给管理员反馈）。传了 taskId 则任务已预建，恒记录。
  recordEmptyTask?: boolean;
}

/**
 * 执行一次归集：建任务 → 调 sweep → 回填任务计数。
 *
 * ⚠️ 记录是"写穿式"（write-through）：资金动作前先建 running 任务占位，sink 在 sweep
 * 广播后**立刻**把该笔明细写进 collection_transactions（状态多为 on_chain_confirming）。
 * 正常空轮结束后再删掉占位，避免刷任务列表；异常中断则保留 running 行供排查。这样即使
 * 执行中途被截断（实测：trade-solana 触发的
 * HTTP tick 在客户端超时断开后被 Workers 取消，2026-07-06 两笔 ETH USDT 归集广播成功
 * 但账全丢），已广播的记录也已持久化，回执由 collection-receipt-reconciler 异步推进。
 * 同时被策略执行器与手动归集调用。
 */
export async function executeCollection(env: Env, params: ExecuteCollectionParams): Promise<{
  taskId: string; totalWallets: number; successCount: number; failCount: number; totalAmount: string;
}> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const taskId = params.taskId ?? genTaskId();
  const recordEmpty = params.recordEmptyTask !== false || !!params.taskId;

  let taskRowCreated = false;
  const upsertTask = async () => {
    if (taskRowCreated) return;
    const now = Date.now();
    await db.insert(collectionTasks).values({
      taskId, chainId: params.chainId, token: params.token, source: params.source,
      totalWallets: 0, totalAmount: '0', plannedAmount: '0', actualAmount: '0',
      gasAmount: '0', gasCurrency: null, successCount: 0, failCount: 0,
      status: 'running', createdAt: now, updatedAt: now,
    }).onConflictDoUpdate({
      target: collectionTasks.taskId,
      // 不覆盖 source：任务行可能已被 manualCollect 预建（source='manual'），
      // 这里只是 sink 首次写明细时补建/续跑，不应该用后到的 source 覆盖先到的。
      set: { status: 'running', updatedAt: now },
    });
    taskRowCreated = true;
  };
  // 所有路径都先落任务占位再触发外部资金动作；不能为了“不展示空轮”把审计写入推迟到广播后。
  await upsertTask();

  const allowChains = chainAliases(params.chainId);
  const records: SweepRecord[] = [];
  let persistenceFailureCount = 0;
  const sink = async (r: SweepRecord) => {
    // 任务内只收本策略链 + 本币种的记录（sweepEvmTokens 会同时扫 ETH/BSC，需过滤保证任务一致）
    if (!(allowChains.has(r.chainId) && (!params.token || r.token === params.token))) return;
    records.push(r);
    const txId = genTxId();
    try {
      await upsertTask(); // 策略路径：首笔明细出现才建任务行（空轮不刷屏）
      await db.insert(collectionTransactions).values({
        txId,
        taskId,
        tradeAccountId: r.userId ?? null,
        txHash:         r.txHash,
        providerTxId:   r.providerTxId ?? null,
        userOperationHash: r.userOperationHash ?? null,
        fromAddress:    r.fromAddress,
        toWallet:       r.toWallet,
        amount:         r.amountMicro,
        gasFee:         r.gasFee,
        errCode:        r.errCode ?? null,
        errMsg:         r.errMsg ?? null,
        status:         r.status,
        collectedAt:    Date.now(),
      });
    } catch (e: any) {
      persistenceFailureCount += 1;
      console.error(`[CollectionExec] write tx failed (task=${taskId}): ${e.message}`, e);
      await db.update(collectionTasks).set({
        status: 'failed',
        note: `归集已产生链上结果但明细持久化失败（tx=${r.txHash ?? 'unknown'}）：${String(e.message ?? e).slice(0, 300)}`,
        updatedAt: Date.now(),
      }).where(eq(collectionTasks.taskId, taskId)).catch(() => {});
      return; // collection_transactions 都没写成功，gas_transactions 用同一个 txId 关联也没有意义
    }
    // 同步写「Gas费钱包管理」页依赖的 gas_transactions；
    // 复用同一个 txId，供 reconciler 拿到最终回执后按 txId 回写 status/gasAmount。
    try {
      const disp = toGasDisplay(r.chainId, r.gasFee);
      const provider = r.gasProvider ?? 'privy-gas-sponsorship';
      await db.insert(gasTransactions).values({
        txId, txHash: r.txHash, chainId: r.chainId, txType: 'collection', token: r.token,
        provider, accountKey: provider, accountName: GAS_ACCOUNT_NAMES[provider] ?? provider,
        gasCurrency: disp.currency, gasAmount: disp.amount,
        fromAddress: r.fromAddress, toWallet: r.toWallet, status: r.status, tradedAt: Date.now(),
      });
    } catch (e: any) {
      console.error(`[CollectionExec] write gas_transactions failed (task=${taskId}): ${e.message}`, e);
    }
  };
  const gasSink = async (r: SweepGasRecord) => {
    // TRON 地址只会激活一次，以目标地址构造稳定主键；上游幂等恢复/任务重试不会重复记一笔。
    const txId = `GACT_${r.toWallet}`;
    try {
      await db.insert(gasTransactions).values({
        txId,
        txHash: r.txHash,
        chainId: r.chainId,
        txType: r.txType,
        token: r.token,
        provider: r.provider,
        accountKey: r.accountKey,
        accountName: r.accountName ?? GAS_ACCOUNT_NAMES[r.accountKey] ?? r.provider,
        gasCurrency: r.gasCurrency,
        gasAmount: r.gasAmount,
        fromAddress: r.fromAddress,
        toWallet: r.toWallet,
        status: r.status,
        tradedAt: Date.now(),
      }).onConflictDoUpdate({
        target: gasTransactions.txId,
        set: {
          txHash: r.txHash,
          provider: r.provider,
          accountKey: r.accountKey,
          accountName: r.accountName,
          status: r.status,
          updatedAt: Date.now(),
        },
      });
    } catch (e: any) {
      // 激活交易已经提交，审计落库失败不能假装无事发生；标记任务失败供运维排查。
      persistenceFailureCount += 1;
      const note = `TRON 地址激活已提交但 Gas 明细持久化失败（address=${r.toWallet}）：${String(e.message ?? e).slice(0, 300)}`;
      console.error(`[CollectionExec] ${note}`, e);
      await db.update(collectionTasks).set({ status: 'failed', note, updatedAt: Date.now() })
        .where(eq(collectionTasks.taskId, taskId)).catch(() => {});
    }
  };

  // 熔断名单只约束自动路径；手动归集（管理员点名地址）视为明确的重试意图，不受限制。
  const isManual = params.source === 'manual';
  let excludeAddresses: Set<string> | undefined;
  try {
    excludeAddresses = isManual ? undefined : await loadExcludedAddresses(env, params.chainId, params.token);
  } catch (e: any) {
    const note = `熔断名单查询失败，自动归集已按安全策略暂停：${String(e.message ?? e).slice(0, 300)}`;
    await db.update(collectionTasks).set({ status: 'failed', note, updatedAt: Date.now() })
      .where(eq(collectionTasks.taskId, taskId)).catch(() => {});
    throw new Error(note);
  }

  let sweepResult: SweepResult | void = undefined;
  let sweepError: string | null = null;
  try {
    sweepResult = await sweepForChain(env, params.chainId, {
      token: params.token,
      minAmountMicro: params.minAmountMicro,
      immediateStorageAmountMicro: params.immediateStorageAmountMicro,
      maxWallets: params.maxWallets,
      addresses: params.addresses,
      excludeAddresses,
      sink,
      gasSink,
    });
  } catch (e: any) {
    sweepError = String(e.message ?? e);
    console.error(`[CollectionExec] task=${taskId} sweep error: ${e.message}`, e);
  }

  if (!records.length && sweepError) {
    await db.update(collectionTasks).set({
      status: 'failed', note: `归集执行异常：${sweepError.slice(0, 400)}`, updatedAt: Date.now(),
    }).where(eq(collectionTasks.taskId, taskId));
    return { taskId, totalWallets: 0, successCount: 0, failCount: 0, totalAmount: '0' };
  }

  // 有余额的地址存在，但全部被并发广播锁弹开（sweep:broadcast:lock 无主动释放机制，
  // 固定 90s TTL，短延时重试基本无效）——这跟"这批地址真的没啥可收"是两回事，
  // 之前两者都落成 status=completed/totalWallets=0，管理员分不清、以为查询有误或地址
  // 本身没余额。这里改成明确的 failed + note，提示"被并发占用，请重试"，不再是
  // 看起来跟真空轮一模一样的沉默成功。
  if (!records.length && sweepResult && sweepResult.lockSkipped > 0) {
    const note = `${sweepResult.lockSkipped} 个钱包地址正在归集中，请 90 秒后重试`;
    await db.update(collectionTasks).set({
      totalWallets: 0, totalAmount: '0', plannedAmount: '0', actualAmount: '0',
      gasAmount: '0', gasCurrency: null, successCount: 0, failCount: 0,
      status: 'failed', note, updatedAt: Date.now(),
    }).where(eq(collectionTasks.taskId, taskId));
    console.warn(`[CollectionExec] task=${taskId} ${params.chainId}/${params.token} src=${params.source} ${note}`);
    return { taskId, totalWallets: 0, successCount: 0, failCount: 0, totalAmount: '0' };
  }

  // 0 归集但 sweep 报告了逐地址跳过原因（未登记/余额0/入账检测未过/能量未就绪…）：
  // 落成 failed + note 让管理员一眼看到原因，而不是与"正常空轮"无法区分的 completed/0。
  if (!records.length && sweepResult?.notes?.length) {
    const note = sweepResult.notes.join('；').slice(0, 500);
    await db.update(collectionTasks).set({
      totalWallets: 0, totalAmount: '0', plannedAmount: '0', actualAmount: '0',
      gasAmount: '0', gasCurrency: null, successCount: 0, failCount: 0,
      status: 'failed', note, updatedAt: Date.now(),
    }).where(eq(collectionTasks.taskId, taskId));
    console.warn(`[CollectionExec] task=${taskId} ${params.chainId}/${params.token} src=${params.source} 0 归集：${note}`);
    return { taskId, totalWallets: 0, successCount: 0, failCount: 0, totalAmount: '0' };
  }

  if (!records.length && !recordEmpty) {
    await db.delete(collectionTasks).where(eq(collectionTasks.taskId, taskId));
    console.log(`[CollectionExec] task=${taskId} ${params.chainId}/${params.token} src=${params.source} 空轮（0 笔归集），已清理执行前占位`);
    return { taskId, totalWallets: 0, successCount: 0, failCount: 0, totalAmount: '0' };
  }

  // totalAmount / plannedAmount 记录本轮实际尝试金额；actualAmount 只统计已确认到账金额。
  // confirming 记录存在时任务保持 running，等回执对账器推进终态。
  let success = 0, fail = 0;
  let totalMicro = 0n;
  let actualMicro = 0n;
  let gasTotal = 0;
  let gasCurrency: string | null = null;
  for (const r of records) {
    try { totalMicro += BigInt(r.amountMicro || '0'); } catch {}
    if (r.status === 'confirmed') { success++; try { actualMicro += BigInt(r.amountMicro || '0'); } catch {} }
    else if (r.status === 'confirmation_failed') fail++;
    const gas = toGasDisplay(r.chainId, r.gasFee);
    if (gas.amount != null) { gasTotal += Number.parseFloat(gas.amount) || 0; gasCurrency = gas.currency; }
  }
  const hasPending = records.some((r) => r.status === 'on_chain_confirming');

  await db.update(collectionTasks).set({
    totalWallets: records.length,
    totalAmount:  totalMicro.toString(),
    plannedAmount: totalMicro.toString(),
    actualAmount: actualMicro.toString(),
    gasAmount: gasTotal.toFixed(8),
    gasCurrency,
    successCount: success,
    failCount:    fail,
    status:       persistenceFailureCount > 0 ? 'failed' : hasPending ? 'running' : (fail > 0 && success === 0 ? 'failed' : 'completed'),
    ...(persistenceFailureCount > 0 ? { note: `${persistenceFailureCount} 笔链上结果未能写入归集明细，请按 Worker 日志和链上交易人工核对` } : {}),
    updatedAt:    Date.now(),
  }).where(eq(collectionTasks.taskId, taskId));

  // 熔断计数只看终态：confirming 的等 reconciler 拿到回执后再计
  const finalRecords = records.filter((r) => r.status !== 'on_chain_confirming');
  await applyFailStreakUpdates(env, params.chainId, params.token, finalRecords).catch((e) =>
    console.error(`[CollectionExec] fail-streak update error: ${e.message}`, e));

  console.log(`[CollectionExec] task=${taskId} ${params.chainId}/${params.token} src=${params.source} wallets=${records.length} ok=${success} fail=${fail} confirming=${records.length - success - fail} total=${(Number(totalMicro) / 1e6).toFixed(4)}`);
  return { taskId, totalWallets: records.length, successCount: success, failCount: fail, totalAmount: totalMicro.toString() };
}

/**
 * Cron 主入口：策略驱动归集。挂在每分钟触发的 cron 上（与入金检测同一个 tick）。
 * 每个策略自己的执行频率由 collection_strategies.interval_minutes 控制，不是每次 tick 都真的归集。
 */
// 间隔闸门不留提前量：last_run_at 在执行前占位时写入（执行耗时不蚕食间隔），
// 且 fast-tasks 外部触发 ~5s 一次，到期后最多晚 5s 命中。历史上曾留 90s 容差
// 抵消「执行后回写 + 1 分钟 tick」的间隔蚕食，副作用是 5min 策略实跑 ~3.5min，已随占位式闸门移除。

export type CollectionRunMode = 'normal' | 'immediate' | null;

/**
 * 纯函数化的策略调度判定，便于验证资金动作的时间语义：
 * - normal：按 intervalMinutes 扫描 balance >= triggerAmount；
 * - immediate：常规间隔未到，但每分钟扫描 balance > maxStorageAmount；
 * - null：本轮不执行。
 */
export function resolveCollectionRunMode(input: {
  now: number;
  intervalMinutes: number | null | undefined;
  lastRunAt: number | null | undefined;
  maxStorageAmount: string | null | undefined;
  lastImmediateScanAt: number | null | undefined;
}): CollectionRunMode {
  const intervalMs = Math.max(1, input.intervalMinutes || 1440) * 60_000;
  if (!input.lastRunAt || input.now - input.lastRunAt >= intervalMs) return 'normal';

  let hasImmediateRule = false;
  try { hasImmediateRule = input.maxStorageAmount != null && BigInt(input.maxStorageAmount) > 0n; } catch {}
  if (!hasImmediateRule) return null;
  return !input.lastImmediateScanAt || input.now - input.lastImmediateScanAt >= 60_000
    ? 'immediate'
    : null;
}

export async function runStrategyDrivenCollection(env: Env, ctx: ExecutionContext): Promise<void> {
  if (!env.D1_SAFEHERON_DATABASE) { console.warn('[CollectionExec] D1 未配置，skip'); return; }
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  // 策略表从未初始化时才走兼容兜底；已有策略但全部 disabled，必须尊重运营停机意图。
  const allStrategies = await db.select().from(collectionStrategies).all();
  const strategies = allStrategies.filter((strategy) => strategy.status === 'active');

  if (!allStrategies.length) {
    // 旧兜底直接裸调 sweepEvmTokens(env) 不传 opts，
    // opts?.sink?.() 恒为 no-op——广播/成交是真的，collection_tasks/collection_transactions
    // 却完全空白，账本零记录。改为逐 (chainId,token) 走
    // executeCollection，复用同一套写穿式落库/熔断/闸门，任何触发路径都有完整审计。
    console.warn('[CollectionExec] 归集策略表为空 → 回退全量兜底 sweep（防止资金停止归集），走完整审计路径');
    for (const p of FALLBACK_STRATEGY_PAIRS) {
      await executeCollection(env, {
        chainId: p.chainId, token: p.token, source: 'fallback', recordEmptyTask: false,
        minAmountMicro: FALLBACK_MIN_AMOUNT_MICRO,
      }).catch(e => console.error(`[CollectionExec] fallback ${p.chainId}/${p.token} failed: ${e.message}`, e));
    }
    return;
  }

  if (!strategies.length) {
    console.warn('[CollectionExec] 归集策略已全部禁用，本轮不执行自动归集');
    return;
  }

  for (const s of strategies) {
    const now = Date.now();
    const mode = resolveCollectionRunMode({
      now,
      intervalMinutes: s.intervalMinutes,
      lastRunAt: s.lastRunAt,
      maxStorageAmount: s.maxStorageAmount,
      lastImmediateScanAt: s.lastImmediateScanAt,
    });
    if (!mode) continue;

    let immediateStorageAmountMicro: bigint | undefined;
    try {
      immediateStorageAmountMicro = s.maxStorageAmount && BigInt(s.maxStorageAmount) > 0n
        ? BigInt(s.maxStorageAmount)
        : undefined;
    } catch {
      console.error(`[CollectionExec] strategy=${s.strategyId} invalid maxStorageAmount=${s.maxStorageAmount}`);
      continue;
    }
    // Gas 闸门（只读、无副作用）放在占位前：占位后才发现 gas 高会白白吃掉一轮间隔
    if (!(await gasGateOk(env, s.chainId, s.maxGasFee))) {
      continue;
    }
    // 原子占位：条件 UPDATE 推进 last_run_at，只有一个并发调用能改到行。
    // 消除旧「读 lastRunAt → sweep → 写回」的 check-then-act 竞态——原生每 5 分钟 cron 与
    // trade-solana 每 ~10s 打 /api/admin/fast-tasks/run 撞车时，曾在同一秒建出成对重复任务。
    const intervalMs = Math.max(1, s.intervalMinutes || 1440) * 60_000;
    const claimed = mode === 'normal'
      ? await db.update(collectionStrategies)
        .set({ lastRunAt: now, lastImmediateScanAt: now, updatedAt: now })
        .where(and(
          eq(collectionStrategies.strategyId, s.strategyId),
          or(isNull(collectionStrategies.lastRunAt), lt(collectionStrategies.lastRunAt, now - intervalMs)),
        ))
        .returning({ strategyId: collectionStrategies.strategyId })
      : await db.update(collectionStrategies)
        .set({ lastImmediateScanAt: now, updatedAt: now })
        .where(and(
          eq(collectionStrategies.strategyId, s.strategyId),
          or(
            isNull(collectionStrategies.lastImmediateScanAt),
            lt(collectionStrategies.lastImmediateScanAt, now - 60_000),
          ),
        ))
        .returning({ strategyId: collectionStrategies.strategyId });
    if (!claimed.length) continue; // 已被并发调用占位，本轮让出

    // collectionMode（single/multi）目前都按 maxWalletsPerTask 批量处理，行为一致，
    // 暂不需要真正区分钱包数量。
    const maxWallets = s.maxWalletsPerTask ?? undefined;

    // 立即巡检只允许 balance > maxStorageAmount 的地址进入广播路径；常规轮次才使用
    // triggerAmount。微单位是整数，因此 max+1 精确表达严格大于，不引入浮点误差。
    const minAmountMicro = mode === 'immediate'
      ? immediateStorageAmountMicro! + 1n
      : (s.triggerAmount ? BigInt(s.triggerAmount) : undefined);

    await executeCollection(env, {
      chainId:        s.chainId,
      token:          s.token,
      minAmountMicro,
      immediateStorageAmountMicro,
      maxWallets,
      source:         `strategy:${s.strategyId}${mode === 'immediate' ? ':max-storage' : ''}`,
      recordEmptyTask: false, // 空轮巡检不落任务，任务列表只留真实归集
    }).catch(e => console.error(`[CollectionExec] strategy=${s.strategyId} failed: ${e.message}`));
  }
}
