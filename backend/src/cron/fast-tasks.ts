/**
 * 快速资金 cron 实际执行的任务集合，抽成独立函数供两处复用：
 *   1) index.ts scheduled() 里每 5 分钟触发的 cron case（Cloudflare 原生调度）
 *   2) POST /api/admin/fast-tasks/run（管理接口，供外部系统按更高频率主动触发）
 */

import type { Env } from '../index';
import { scanAllWalletDeposits } from '../routes/deposit-monitor';
import { processTaskRetries } from './task-retry';
import { pollPendingSafeheronTxs } from './safeheron-tx-poller';
import { runStrategyDrivenCollection } from './collection-executor';
import { processPendingDepositConfirmations } from './deposit-confirmation-worker';

export interface FastCronTaskResult {
  depositScan?: { scanned: number; deposits: number; duration: number; error?: string };
  depositConfirmation?: { scanned: number; updated: number; finalized: number; completed: number; errors: number; error?: string };
  taskRetry?: { scanned: number; retried: number; failed: number; error?: string };
  safeheronPoll?: { scanned: number; updated: number; errors: number; error?: string };
  musdReconcile?: { scanned: number; confirmed: number; failed: number; error?: string };
  musdTxLog?: { scanned: number; confirmed: number; failed: number; backfilled: number; gasFeeFilled?: number; tasksSynced?: { mintInserted: number; mintUpdated: number; burnPromoted: number }; error?: string };
  withdrawRefund?: { scanned: number; refunded: number; skipped: number; errors: number; error?: string };
  strategyCollection?: { ok: boolean; error?: string };
  receiptReconcile?: { scanned: number; confirmed: number; failed: number; pending: number; error?: string };
  vaultReconcile?: { scanned: number; missing: number; backfilled: number; error?: string };
}

/**
 * @param source 触发来源。'http'（trade-solana 高频调用的管理接口）跑在 waitUntil 里，
 *   响应返回后只有 ~30s 硬顶预算——**不跑策略归集**（发MUSD+广播+落库的完整链路可能超时
 *   被截断，实测 2026-07-06 一笔 5.26 USDT 归集在 waitUntil 里广播成功但落库前被砍）**也不跑
 *   入金检测扫描**（scanAllWalletDeposits 的 getSignaturesForAddress 逐钱包逐币种调用，
 *   两条链路叠加曾把有效扫描频率拉到 ~45s，是 2026-07-20 Ankr 账单该方法占 58% 花费的根因）。
 *   策略归集/入金检测只在 'cron'（当前每 5 分钟 scheduled，15 分钟预算）上跑；
 *   剩下的轻量任务（重试/对账/回执推进）两个来源都跑。
 */
export async function runFastCronTasks(env: Env, ctx: ExecutionContext, source: 'cron' | 'http' = 'cron'): Promise<FastCronTaskResult> {
  const result: FastCronTaskResult = {};
  const stepMs: Record<string, number> = {};
  const totalStart = Date.now();

  // 入金检测（含 Solana getSignaturesForAddress 逐钱包逐币种扫描，Ankr credits 消耗大户）
  // 只在 source='cron'（当前 */5，即每 5 分钟）跑；HTTP tick 不再重复扫描——
  // 两条链路叠加曾把有效扫描频率拉到 ~45s，是 2026-07-20 账单 getSignaturesForAddress
  // 占比 58% 的直接原因。Webhook/前端单钱包检查负责加速发现，cron 是全量兜底扫描。
  let t = Date.now();
  if (source === 'cron') {
    try {
      const r = await scanAllWalletDeposits(env);
      result.depositScan = { scanned: r.scanned, deposits: r.deposits.length, duration: r.duration };
    } catch (error: any) {
      console.error("❌ Deposit scan failed:", error);
      result.depositScan = { scanned: 0, deposits: 0, duration: 0, error: error.message };
    }
  }
  stepMs.depositScan = Date.now() - t;

  // ⏸️ 以下桥接/swap 4 个任务已注释禁用
  // // 🔥 自动桥接处理
  // console.log("🌉 Processing auto bridges...");
  // try {
  // 	const bridgeResult = await processPendingBridges(env);
  // 	console.log(`✅ Auto bridge: processed ${bridgeResult.processed}, success ${bridgeResult.success}, failed ${bridgeResult.failed}, skipped ${bridgeResult.skipped}`);
  // } catch (error) {
  // 	console.error("❌ Auto bridge processing failed:", error);
  // }

  // // 🔥 检查桥接订单状态
  // console.log("Checking bridge order status...");
  // try {
  // 	const orderResult = await checkBridgeOrderStatus(env);
  // 	console.log(`✅ Bridge orders: checked ${orderResult.checked}, completed ${orderResult.completed}, pending ${orderResult.stillPending}, failed ${orderResult.failed}`);
  // } catch (error) {
  // 	console.error("❌ Bridge order check failed:", error);
  // }

  // // 🔥 Solana 非 USDC 入金 → 自动 Jupiter Swap 为 USDC
  // console.log("💱 Auto-swapping Solana non-USDC deposits...");
  // try {
  // 	const depositSwapResult = await processDepositAutoSwaps(drizzleD1(env.D1_SAFEHERON_DATABASE!, { schema: coboDatabaseSchema }), env);
  // 	console.log(`✅ Deposit auto-swap: scanned ${depositSwapResult.scanned}, submitted ${depositSwapResult.submitted}, skipped ${depositSwapResult.skipped}, failed ${depositSwapResult.failed}`);
  // } catch (error) {
  // 	console.error("❌ Deposit auto-swap failed:", error);
  // }

  // // 🔥 Swap 订单状态跟踪（确认已提交的 swap）
  // console.log("🔄 Processing pending swap orders...");
  // try {
  // 	const swapResult = await processSwapOrders(drizzleD1(env.D1_SAFEHERON_DATABASE!, { schema: coboDatabaseSchema }), env);
  // 	console.log(`✅ Swap orders: processed ${swapResult.processed}, completed ${swapResult.completed}, failed ${swapResult.failed}`);
  // } catch (error) {
  // 	console.error("❌ Swap order processing failed:", error);
  // }

  // 入金确认数推进：只查已检测到的 pending/confirming 入金的链上确认数并推进（不做全量扫描），
  // 轻量任务，两个来源都跑。HTTP tick（trade-solana ~10s）跑它能让 WS completed 跟上 ~10s 节奏，
  // 不再等 * * * * * 每分钟 cron 兜底；cron 来源照常跑（幂等，与 * * * * * 的独立 cron 不冲突）。
  t = Date.now();
  try {
    const r = await processPendingDepositConfirmations(env);
    result.depositConfirmation = { scanned: r.scanned, updated: r.updated, finalized: r.finalized, completed: r.completed, errors: r.errors };
  } catch (error: any) {
    console.error("❌ Deposit confirmation advance failed:", error);
    result.depositConfirmation = { scanned: 0, updated: 0, finalized: 0, completed: 0, errors: 0, error: error.message };
  }
  stepMs.depositConfirmation = Date.now() - t;

  t = Date.now();
  try {
    const r = await processTaskRetries(env);
    result.taskRetry = { scanned: r.scanned, retried: r.retried, failed: r.failed };
  } catch (error: any) {
    console.error("❌ Task retry failed:", error);
    result.taskRetry = { scanned: 0, retried: 0, failed: 0, error: error.message };
  }
  stepMs.taskRetry = Date.now() - t;

  t = Date.now();
  try {
    const r = await pollPendingSafeheronTxs(env);
    result.safeheronPoll = { scanned: r.scanned, updated: r.updated, errors: r.errors };
  } catch (error: any) {
    console.error("❌ Safeheron poll failed:", error);
    result.safeheronPoll = { scanned: 0, updated: 0, errors: 0, error: error.message };
  }
  stepMs.safeheronPoll = Date.now() - t;

  t = Date.now();
  try {
    const { reconcileMusdDeposits } = await import('./musd-deposit-reconcile');
    const r = await reconcileMusdDeposits(env);
    result.musdReconcile = { scanned: r.scanned, confirmed: r.confirmed, failed: r.failed };
  } catch (error: any) {
    console.error("❌ MUSD deposit reconcile failed:", error);
    result.musdReconcile = { scanned: 0, confirmed: 0, failed: 0, error: error.message };
  }
  stepMs.musdReconcile = Date.now() - t;

  // MUSD 交易记录（musd_transactions）状态推进 + Safeheron 发放回填
  // 注意顺序：必须在 musdReconcile 之后，发放确认（musd_deposit 翻 confirmed）当轮即可回填
  t = Date.now();
  try {
    const { confirmPendingMusdTxs, backfillMusdIssuanceTxs, backfillSafeheronMusdTxs, backfillMissingGasFees, classifyMusdTxTypes, syncMusdTasks } = await import('../services/musd-tx-log');
    const c = await confirmPendingMusdTxs(env);
    const b = await backfillMusdIssuanceTxs(env);
    const sf = await backfillSafeheronMusdTxs(env);
    const g = await backfillMissingGasFees(env);
    await classifyMusdTxTypes(env);
    const s = await syncMusdTasks(env);
    result.musdTxLog = { scanned: c.scanned, confirmed: c.confirmed, failed: c.failed, backfilled: b.inserted + sf.inserted, gasFeeFilled: g.filled, tasksSynced: s };
  } catch (error: any) {
    console.error("❌ MUSD tx log maintenance failed:", error);
    result.musdTxLog = { scanned: 0, confirmed: 0, failed: 0, backfilled: 0, error: error.message };
  }
  stepMs.musdTxLog = Date.now() - t;

  // 出金失败 MUSD 自动补退：终态失败且 Step1 已回收但未退回的单子，从管理钱包退回用户
  //（全幂等；Java 失败回调分支主动触发为主，这里兜底漏触发与历史单）
  t = Date.now();
  try {
    const { sweepFailedWithdrawalMusdRefunds } = await import('../services/deposit-issuance');
    result.withdrawRefund = await sweepFailedWithdrawalMusdRefunds(env);
  } catch (error: any) {
    console.error("❌ Failed-withdrawal MUSD refund sweep failed:", error);
    result.withdrawRefund = { scanned: 0, refunded: 0, skipped: 0, errors: 0, error: error.message };
  }
  stepMs.withdrawRefund = Date.now() - t;

  if (source === 'cron') {
    t = Date.now();
    try {
      await runStrategyDrivenCollection(env, ctx);
      result.strategyCollection = { ok: true };
    } catch (error: any) {
      console.error("❌ Strategy-driven collection failed:", error);
      result.strategyCollection = { ok: false, error: error.message };
    }
    stepMs.strategyCollection = Date.now() - t;

    // 归集金库对账巡检：独立扫描金库地址链上真实转入，核对 collection_transactions 有没有
    // 对应记录——不管归集本身走了哪条路径（策略/兜底/手动），这里是最后一道"钱有没有被
    // 记下来"的独立检查网，不依赖任何 sweep 触发路径本身有没有正确接上 sink()。
    t = Date.now();
    try {
      const { reconcileCollectionVaultInflows } = await import('./collection-vault-reconciler');
      result.vaultReconcile = await reconcileCollectionVaultInflows(env);
    } catch (error: any) {
      console.error("❌ Collection vault reconcile failed:", error);
      result.vaultReconcile = { scanned: 0, missing: 0, backfilled: 0, error: error.message };
    }
    stepMs.vaultReconcile = Date.now() - t;
  }

  // 归集回执对账：把 sweep 广播后落的 on_chain_confirming 明细按链上真实回执推进终态
  //（本 tick 刚广播的大概率还没回执，由下一个 ~10s tick 拾起）
  t = Date.now();
  try {
    const { reconcileCollectionReceipts } = await import('./collection-receipt-reconciler');
    result.receiptReconcile = await reconcileCollectionReceipts(env);
  } catch (error: any) {
    console.error("❌ Collection receipt reconcile failed:", error);
    result.receiptReconcile = { scanned: 0, confirmed: 0, failed: 0, pending: 0, error: error.message };
  }
  stepMs.receiptReconcile = Date.now() - t;

  stepMs.total = Date.now() - totalStart;
  console.log(`[FastCronTasks] step timing (ms): ${JSON.stringify(stepMs)}`);

  return result;
}
