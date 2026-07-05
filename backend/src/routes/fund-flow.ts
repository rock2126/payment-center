/**
 * 统一资金流水 API
 *
 * 提供用户维度的入金/出金/Swap/Bridge 历史查询接口
 * GET /api/fund-flow/history     — 分页流水列表（支持 eventType / token / chain / time 过滤）
 * GET /api/fund-flow/summary     — 余额汇总（available + frozen）
 * GET /api/fund-flow/deposit/:depositId   — 入金订单详情
 * GET /api/fund-flow/withdrawal/:withdrawId — 出金订单详情
 * GET /api/fund-flow/withdraw-estimate    — 出金手续费预估
 * GET /api/fund-flow/deposit-estimate     — 入金网络费预估（动态，Solana RPC）
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, sql, inArray } from 'drizzle-orm';
import type { Env } from '../index';
import { getLedgerHistory, getAvailableBalance } from '../services/ledger';
import { getSolPriceUsd } from '../utils/sol-price';
import { getEvmNativePriceUsd } from '../utils/evm-price';
import { getTrxPriceUsd } from '../utils/trx-price';
import {
  userBalances,
  chainDeposits,
  withdrawals,
  bridgeOrders,
  swapOrders,
} from '../database/privy-schema';
import { markWalletsHotForUser } from './deposit-monitor';

const fundFlowRoutes = new Hono<{ Bindings: Env }>();

// ----------------------------------------------------------------
// Helpers: UI status & timeline for chainDeposits
// ----------------------------------------------------------------
function computeDepositUiStatus(status: string): { uiStatus: string; uiStatusLabel: string } {
  const map: Record<string, { uiStatus: string; uiStatusLabel: string }> = {
    pending:    { uiStatus: 'pending',    uiStatusLabel: '待处理' },
    confirming: { uiStatus: 'confirming', uiStatusLabel: '确认中' },
    completed:  { uiStatus: 'completed',  uiStatusLabel: '到账成功' },
    failed:     { uiStatus: 'failed',     uiStatusLabel: '存款失败' },
  };
  return map[status] ?? { uiStatus: status, uiStatusLabel: status };
}

function buildDepositTimeline(uiStatus: string) {
  const steps = [
    { step: 'initiated',  label: '发起存款' },
    { step: 'confirming', label: '网络确认中' },
    { step: 'completed',  label: '存款到账' },
  ];
  const order: Record<string, number> = { pending: 1, confirming: 2, completed: 3 };
  const current = order[uiStatus] ?? 1;
  if (uiStatus === 'failed') {
    return [...steps.map(s => ({ ...s, completed: false, active: false })),
            { step: 'failed', label: '存款失败', completed: false, active: true }];
  }
  return steps.map((s, i) => ({
    ...s,
    completed: i + 1 < current,
    active: i + 1 === current,
  }));
}

// ----------------------------------------------------------------
// Helpers: UI status & timeline for withdrawals
// ----------------------------------------------------------------
type BridgeRow = { status: string } | null | undefined;
type SwapRow   = { status: string } | null | undefined;

function computeWithdrawUiStatus(
  status: string,
  bridge: BridgeRow,
  swap: SwapRow,
): { uiStatus: string; uiStatusLabel: string } {
  if (status === 'failed')    return { uiStatus: 'failed',    uiStatusLabel: '取现失败' };
  if (status === 'completed') return { uiStatus: 'completed', uiStatusLabel: '取现到账' };

  if (swap && ['pending_signature', 'signed', 'submitted'].includes(swap.status)) {
    return { uiStatus: 'swapping', uiStatusLabel: 'Swap中' };
  }
  if (bridge && bridge.status !== 'failed' && bridge.status !== 'fulfilled') {
    return { uiStatus: 'bridging', uiStatusLabel: '跨链兑换中' };
  }
  if (status === 'submitted')  return { uiStatus: 'confirming', uiStatusLabel: '待网络确认' };
  if (status === 'processing') return { uiStatus: 'processing', uiStatusLabel: '系统处理中' };
  return { uiStatus: 'pending', uiStatusLabel: '发起取现' };
}

function buildWithdrawTimeline(uiStatus: string, hasBridgeStep: boolean) {
  const base: { step: string; label: string; order: number }[] = [
    { step: 'initiated',  label: '发起取现', order: 1 },
    { step: 'processing', label: '系统处理', order: 2 },
  ];
  let nextOrder = 3;
  if (hasBridgeStep) {
    base.push({ step: 'bridging', label: '跨链兑换', order: nextOrder++ });
  }
  if (uiStatus === 'swapping') {
    base.push({ step: 'swapping', label: 'Swap中', order: nextOrder++ });
  }
  base.push({ step: 'confirming', label: '网络确认中', order: nextOrder++ });
  base.push({ step: 'completed',  label: '取现到账',   order: nextOrder });

  const statusOrder: Record<string, number> = {
    pending: 1, processing: 2, swapping: 3, bridging: 3,
    confirming: nextOrder - 1, completed: nextOrder,
  };
  const current = statusOrder[uiStatus] ?? 1;

  if (uiStatus === 'failed') {
    return [...base.slice(0, -1).map(s => ({ step: s.step, label: s.label, completed: false, active: false })),
            { step: 'failed', label: '取现失败', completed: false, active: true }];
  }
  return base.map(s => ({
    step: s.step,
    label: s.label,
    completed: s.order < current,
    active: s.order === current,
  }));
}

// ----------------------------------------------------------------
// GET /api/fund-flow/history
// 查询资金流水（统一出入金记录）
// Query params:
//   accountId required（交易账户 ID，如 "544459612"）
//   limit     default 50
//   offset    default 0
//   eventType comma-separated, e.g. deposit_completed,withdrawal_completed
//   token     e.g. USDC
//   chain     e.g. SOL, ETH
//   startTime ms timestamp
//   endTime   ms timestamp
// ----------------------------------------------------------------
fundFlowRoutes.get('/history', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const userId = c.req.query('accountId');
  if (!userId) {
    return c.json({ error: 'accountId is required' }, 400);
  }

  const limit = Math.min(parseInt(c.req.query('limit') ?? '50'), 200);
  const offset = parseInt(c.req.query('offset') ?? '0');
  const eventTypeRaw = c.req.query('eventType');
  const eventTypes = eventTypeRaw ? eventTypeRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const token = (c.req.query('token') || undefined)?.toUpperCase();
  const chainRaw = c.req.query('chain') || undefined;
  const CHAIN_NORM: Record<string, string> = { SOLANA: 'SOL', SOL: 'SOL', ETHEREUM: 'ETH', ETH: 'ETH', TRON: 'TRON', TRX: 'TRON' };
  const chain = chainRaw ? (CHAIN_NORM[chainRaw.toUpperCase()] ?? chainRaw.toUpperCase()) : undefined;

  // startTime / endTime 支持两种格式：
  //   1. "YYYY-MM-DD HH:MM:SS" 或 "YYYY-MM-DD"（推荐）
  //   2. 毫秒时间戳（向后兼容）
  function parseTimeParam(raw: string | undefined): number | undefined {
    if (!raw) return undefined;
    // 毫秒时间戳：纯数字且长度 >= 10
    if (/^\d{10,}$/.test(raw)) return parseInt(raw);
    // YYYY-MM-DD HH:MM:SS 或 YYYY-MM-DD → 转为 ISO 格式再解析（避免跨平台问题）
    const iso = raw.replace(' ', 'T');
    const ms = new Date(iso).getTime();
    if (isNaN(ms)) return undefined;
    return ms;
  }

  const startTime = parseTimeParam(c.req.query('startTime') ?? undefined);
  const endTime   = parseTimeParam(c.req.query('endTime')   ?? undefined);

  try {
    const { records, total } = await getLedgerHistory({
      userId, limit, offset, eventTypes, token, chain, startTime, endTime, db,
    });

    // ── 补充关联订单字段（转入/转出地址、外部单号、状态）──
    const depositIds = [...new Set(records.map(r => r.depositId).filter(Boolean) as string[])];
    const withdrawalIds = [...new Set(records.map(r => r.withdrawalId).filter(Boolean) as string[])];

    const [depositRows, withdrawalRows] = await Promise.all([
      depositIds.length > 0
        ? db.select({
            depositId: chainDeposits.depositId,
            fromAddress: chainDeposits.fromAddress,
            toAddress: chainDeposits.toAddress,
            transactionId: chainDeposits.transactionId,
            status: chainDeposits.status,
          }).from(chainDeposits).where(inArray(chainDeposits.depositId, depositIds))
        : Promise.resolve([]),
      withdrawalIds.length > 0
        ? db.select({
            withdrawId: withdrawals.withdrawId,
            fromAddress: withdrawals.fromAddress,
            toAddress: withdrawals.toAddress,
            transactionId: withdrawals.transactionId,
            status: withdrawals.status,
          }).from(withdrawals).where(inArray(withdrawals.withdrawId, withdrawalIds))
        : Promise.resolve([]),
    ]);

    const depositMap = new Map(depositRows.map(d => [d.depositId, d]));
    const withdrawalMap = new Map(withdrawalRows.map(w => [w.withdrawId, w]));

    const enriched = records.map(r => {
      const dep = r.depositId ? depositMap.get(r.depositId) : undefined;
      const wit = r.withdrawalId ? withdrawalMap.get(r.withdrawalId) : undefined;
      // Parse metadata for balance fallback (existing rows pre-fix won't have dedicated columns)
      let meta: Record<string, unknown> = {};
      if (r.metadata && typeof r.metadata === 'string') {
        try { meta = JSON.parse(r.metadata); } catch { /* ignore */ }
      }
      const balanceBefore = (r as any).balanceBefore ?? meta.balanceBefore ?? null;
      const balanceAfter  = (r as any).balanceAfter  ?? meta.balanceAfter  ?? null;
      // Normalize chain to lowercase full name, token to strip chain prefix
      const CHAIN_DISPLAY: Record<string, string> = { SOL: 'solana', ETH: 'ethereum', TRON: 'tron' };
      const chain = r.chain ? (CHAIN_DISPLAY[r.chain.toUpperCase()] ?? r.chain.toLowerCase()) : r.chain;
      const token = r.token ? r.token.replace(/^[A-Z]+_/, '') : r.token;
      // Convert microunits → human-readable (6 decimals for USDC/USDT)
      const STABLECOIN_TOKENS = ['SOL_USDC', 'SOL_USDT', 'ETH_USDC', 'ETH_USDT', 'TRON_USDT', 'TRON_USDC', 'USDC', 'USDT'];
      const decimals = r.token && STABLECOIN_TOKENS.includes(r.token) ? 6 : null;
      const toDisplay = (raw: string | null | undefined): string | null => {
        if (!raw || decimals === null) return null;
        return (Number(raw) / Math.pow(10, decimals)).toFixed(decimals);
      };
      const amountDisplay = toDisplay(r.amount) ?? r.amount;
      return {
        ...r,
        chain,
        token,
        amount:        amountDisplay,
        amountDisplay: amountDisplay,
        balanceBefore: toDisplay(balanceBefore) ?? balanceBefore,
        balanceAfter:  toDisplay(balanceAfter)  ?? balanceAfter,
        // 入金补充字段
        depositFromAddress:    dep?.fromAddress    ?? null,
        depositToAddress:      dep?.toAddress      ?? null,
        depositTransactionId:  dep?.transactionId  ?? null,
        depositStatus:         dep?.status         ?? null,
        // 出金补充字段 — fallback to metadata / txHash for backfill records without a withdrawals row
        withdrawalFromAddress:   wit?.fromAddress   ?? null,
        withdrawalToAddress:     wit?.toAddress     ?? (meta.toAddress as string | undefined) ?? null,
        withdrawalTransactionId: wit?.transactionId ?? (r as any).txHash ?? null,
        withdrawalStatus:        wit?.status        ?? (r.eventType === 'withdrawal_completed' ? 'completed' : null),
      };
    });

    // 查流水 = App 活跃信号，标记为热钱包
    c.executionCtx?.waitUntil(
      markWalletsHotForUser(c.env, userId).catch(err =>
        console.error('[fund-flow/history] markWalletsHotForUser failed:', err))
    );

    return c.json({
      success: true,
      code: 200,
      msg: 'ok',
      data: {
        data: enriched,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + limit < total,
        },
      },
    });
  } catch (err: any) {
    console.error('[fund-flow/history] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /api/fund-flow/summary
// 余额汇总（按 userId，可选 tradeAccountId）
// ----------------------------------------------------------------
fundFlowRoutes.get('/summary', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const userId = c.req.query('userId');
  if (!userId) {
    return c.json({ error: 'userId is required' }, 400);
  }
  const tradeAccountId = c.req.query('tradeAccountId') || undefined;

  try {
    let query = db.select().from(userBalances).where(eq(userBalances.userId, userId));

    // If tradeAccountId is specified, further filter
    const rows = await db
      .select()
      .from(userBalances)
      .where(
        tradeAccountId
          ? and(eq(userBalances.userId, userId), eq(userBalances.tradeAccountId, tradeAccountId))
          : eq(userBalances.userId, userId)
      );

    // Aggregate totals
    const summary: Record<string, { available: string; frozen: string; total: string }> = {};
    for (const row of rows) {
      const key = `${row.tokenId}@${row.chainId}`;
      const avail = parseFloat(row.balance ?? '0');
      const frozen = parseFloat(row.frozenBalance ?? '0');
      if (!summary[key]) {
        summary[key] = { available: '0', frozen: '0', total: '0' };
      }
      summary[key].available = (parseFloat(summary[key].available) + avail).toString();
      summary[key].frozen = (parseFloat(summary[key].frozen) + frozen).toString();
      summary[key].total = (parseFloat(summary[key].available) + parseFloat(summary[key].frozen)).toString();
    }

    // 查余额汇总 = App 活跃信号，标记为热钱包
    c.executionCtx?.waitUntil(
      markWalletsHotForUser(c.env, tradeAccountId || userId).catch(err =>
        console.error('[fund-flow/summary] markWalletsHotForUser failed:', err))
    );

    return c.json({
      success: true,
      data: {
        userId,
        tradeAccountId: tradeAccountId ?? null,
        balances: rows,
        summary,
      },
    });
  } catch (err: any) {
    console.error('[fund-flow/summary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /api/fund-flow/deposit/:depositId
// 入金订单详情（含 uiStatus / timeline / networkFee 说明）
// ----------------------------------------------------------------
fundFlowRoutes.get('/deposit/:depositId', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const { depositId } = c.req.param();

  try {
    const [row] = await db
      .select()
      .from(chainDeposits)
      .where(eq(chainDeposits.depositId, depositId))
      .limit(1);

    if (!row) {
      return c.json({ error: 'Deposit not found' }, 404);
    }

    const { uiStatus, uiStatusLabel } = computeDepositUiStatus(row.status);
    const timeline = buildDepositTimeline(uiStatus);

    return c.json({
      success: true,
      data: {
        ...row,
        type: 'deposit',
        uiStatus,
        uiStatusLabel,
        timeline,
        // 平台无法追踪用户链上 gas，返回 null
        networkFee: null,
        networkFeeToken: null,
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /api/fund-flow/withdrawal/:withdrawId
// 出金订单详情（含 uiStatus / timeline / bridge & swap 关联订单）
// ----------------------------------------------------------------
fundFlowRoutes.get('/withdrawal/:withdrawId', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const { withdrawId } = c.req.param();

  try {
    // 1. Fetch withdrawal row
    const [row] = await db
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.withdrawId, withdrawId))
      .limit(1);

    if (!row) {
      return c.json({ error: 'Withdrawal not found' }, 404);
    }

    // 2. Parallel: look up related bridge order and swap order
    const [bridgeRows, swapRows] = await Promise.all([
      db.select()
        .from(bridgeOrders)
        .where(eq(bridgeOrders.coboWithdrawalId, withdrawId))
        .orderBy(sql`created_at DESC`)
        .limit(1),
      db.select()
        .from(swapOrders)
        .where(eq(swapOrders.withdrawalId, withdrawId))
        .orderBy(sql`created_at DESC`)
        .limit(1),
    ]);

    const bridge = bridgeRows[0] ?? null;
    const swap   = swapRows[0]   ?? null;

    // 3. Compute UI display status
    const { uiStatus, uiStatusLabel } = computeWithdrawUiStatus(row.status, bridge, swap);

    // 4. Build timeline (bridge step only when a bridge order exists)
    const timeline = buildWithdrawTimeline(uiStatus, bridge !== null);

    return c.json({
      success: true,
      data: {
        ...row,
        type: 'withdrawal',
        uiStatus,
        uiStatusLabel,
        timeline,
        // Gas fee alias (DB stores as `fee`, UI expects `networkFee`)
        networkFee: row.fee ?? null,
        networkFeeToken: row.chainId ?? null,
        // Related orders (null when not applicable)
        bridgeOrder: bridge
          ? {
              orderId: bridge.orderId,
              status: bridge.status,
              sourceChain: bridge.sourceChain,
              sourceToken: bridge.sourceToken,
              destinationChain: bridge.destinationChain,
              destinationToken: bridge.destinationToken,
              expectedAmount: bridge.expectedAmount,
              actualAmount: bridge.actualAmount,
              txHash: bridge.txHash,
              fulfillTxHash: bridge.fulfillTxHash,
            }
          : null,
        swapOrder: swap
          ? {
              orderId: swap.orderId,
              status: swap.status,
              sourceToken: swap.sourceToken,
              destinationToken: swap.destinationToken,
              expectedAmount: swap.expectedAmount,
              actualAmount: swap.actualAmount,
              txHash: swap.txHash,
              swapTool: swap.swapTool,
            }
          : null,
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ── EVM 出金网络费：实时查 Ankr RPC gas price + 实时币价，而不是写死的估算值 ──────
// 写死的表在 gas 长期低位/币价波动时会严重失真（曾经 ETH 档写死 $5，实际 <$0.02）。
type EvmChain = 'ETH' | 'BSC' | 'ARB' | 'BASE';
const EVM_ANKR_CHAIN: Record<EvmChain, string> = { ETH: 'eth', BSC: 'bsc', ARB: 'arbitrum', BASE: 'base' };
const EVM_NATIVE_TOKEN: Record<EvmChain, 'ETH' | 'BNB'> = { ETH: 'ETH', ARB: 'ETH', BASE: 'ETH', BSC: 'BNB' };
const EVM_GAS_LIMIT = 80_000; // ERC-20 transfer，与 wallet-sweep.ts 的 ERC20_GAS_LIMIT 对齐
const EVM_ESTIMATED_TIME: Record<EvmChain, string> = { ETH: '~ 30s', BSC: '~ 15s', ARB: '< 5s', BASE: '< 5s' };

// 静态兜底：RPC 或价格接口拿不到数据时用，避免接口报错；仅作最后防线。
// 按 2026-07-02 实测行情校准（非拍脑袋）：ETH baseFee ~0.075-0.1 gwei（区块 52.8% 满，不拥堵）、
// ETH 现价 $1616、BNB gasPrice 0.1 gwei、BNB 现价 $549；下面取 ~3 倍实测值做缓冲，
// 而不是继续用旧表假设的 ETH $2500 + 30 gwei（那套假设已经过时了两三百倍）。
const EVM_FEE_FALLBACK: Record<EvmChain, { networkFee: string; feeToken: string; networkFeeUsdc: string }> = {
  ETH:  { networkFee: '0.00002', feeToken: 'ETH', networkFeeUsdc: '0.03' }, // 80000 gas * 0.3 gwei * $1600
  ARB:  { networkFee: '0.00001', feeToken: 'ETH', networkFeeUsdc: '0.02' }, // L2，通常比 L1 更便宜
  BASE: { networkFee: '0.00001', feeToken: 'ETH', networkFeeUsdc: '0.02' },
  BSC:  { networkFee: '0.00002', feeToken: 'BNB', networkFeeUsdc: '0.01' }, // 80000 gas * 0.3 gwei * $550
};

async function getEvmGasFeeEstimate(
  env: Env,
  chain: EvmChain
): Promise<{ networkFee: string; feeToken: string; estimatedTime: string; networkFeeUsdc: string }> {
  const estimatedTime = EVM_ESTIMATED_TIME[chain];
  const fallback = { ...EVM_FEE_FALLBACK[chain], estimatedTime };

  try {
    if (!env.ANKR_API_KEY) { console.warn('[GasFee] no ANKR_API_KEY, using fallback'); return fallback; }
    const rpcUrl = `https://rpc.ankr.com/${EVM_ANKR_CHAIN[chain]}/${env.ANKR_API_KEY}`;

    const res = await Promise.race([
      fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_gasPrice', params: [] }),
      }).then((r) => r.json() as Promise<any>),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    if (!res?.result) { console.warn('[GasFee] gasPrice RPC failed, using fallback:', JSON.stringify(res)); return fallback; }

    const feeWei = BigInt(res.result) * BigInt(EVM_GAS_LIMIT);
    const feeNative = Number(feeWei) / 1e18;

    const nativeToken = EVM_NATIVE_TOKEN[chain];
    const priceUsd = await getEvmNativePriceUsd(env, nativeToken);
    if (!priceUsd) { console.warn(`[GasFee] ${nativeToken} price fetch failed, using fallback`); return fallback; }

    const feeUsd = feeNative * priceUsd;

    return {
      networkFee: feeNative.toFixed(8),
      feeToken: nativeToken,
      estimatedTime,
      networkFeeUsdc: feeUsd < 0.01 ? feeUsd.toFixed(4) : feeUsd.toFixed(2),
    };
  } catch (err: any) {
    console.error('[GasFee] exception, using fallback:', err?.message ?? err);
    return fallback;
  }
}

// ── TRON 出金网络费：实时查 TronGrid energy 单价 + 实时 TRX 价格 ─────────────────
// TRC-20 transfer 约耗 65,000 energy（与 tron-energy.service.ts 的 TRC20_TRANSFER_ENERGY
// 保持一致——按可能是全新/未初始化地址的保守估计，同类场景那边也是这个值）。
const TRC20_TRANSFER_ENERGY = 65_000;

// 静态兜底：TronGrid 或价格接口拿不到数据时用。按 2026-07-02 实测校准：
// energyFee 100 sun/energy（TronGrid chainparameters）、TRX 现价 $0.316（不是旧表假设的 $0.10）。
const TRON_FEE_FALLBACK = {
  networkFee: '6.5',   // 65000 energy * 100 sun
  feeToken: 'TRX',
  networkFeeUsdc: '2.05', // 6.5 TRX * $0.316
};

async function getTronFeeEstimate(
  env: Env
): Promise<{ networkFee: string; feeToken: string; estimatedTime: string; networkFeeUsdc: string }> {
  const estimatedTime = '~ 60s';
  const fallback = { ...TRON_FEE_FALLBACK, estimatedTime };

  try {
    const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : 'https://api.trongrid.io';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };

    const res = await Promise.race([
      fetch(`${base}/wallet/getchainparameters`, { headers }).then((r) => r.json() as Promise<any>),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    const energyFeeSun = res?.chainParameter?.find((p: any) => p.key === 'getEnergyFee')?.value;
    if (!energyFeeSun) { console.warn('[GasFee] chainparameters failed, using fallback'); return fallback; }

    const feeTrx = (TRC20_TRANSFER_ENERGY * energyFeeSun) / 1_000_000;

    const priceUsd = await getTrxPriceUsd(env);
    if (!priceUsd) { console.warn('[GasFee] TRX price fetch failed, using fallback'); return fallback; }

    const feeUsd = feeTrx * priceUsd;

    return {
      networkFee: feeTrx.toFixed(2),
      feeToken: 'TRX',
      estimatedTime,
      networkFeeUsdc: feeUsd.toFixed(2),
    };
  } catch (err: any) {
    console.error('[GasFee] TRON exception, using fallback:', err?.message ?? err);
    return fallback;
  }
}

// ----------------------------------------------------------------
// GET /api/fund-flow/withdraw-estimate
// 出金手续费预估（直接转账/USDC on Solana）
// Query params: amount (USDC), toAddress, chainId (SOL / ETH / etc.)
// ----------------------------------------------------------------
fundFlowRoutes.get('/withdraw-estimate', async (c) => {
  const amount = c.req.query('amount');
  // 入参大小写不敏感，统一转大写（SOL / ETH / ARB / BASE / TRON / BSC）
  const chainRaw2 = c.req.query('chainId') ?? 'SOL';
  const CHAIN_NORM2: Record<string, string> = {
    SOLANA: 'SOL', SOL: 'SOL', ETHEREUM: 'ETH', ETH: 'ETH', TRON: 'TRON', TRX: 'TRON',
    ARBITRUM: 'ARB', ARB: 'ARB', BASE: 'BASE', BSC: 'BSC', BNB: 'BSC',
  };
  const chainId = CHAIN_NORM2[chainRaw2.toUpperCase()] ?? chainRaw2.toUpperCase();
  // 响应返回给前端的公开链名（小写全称）
  const CHAIN_PUBLIC_ID: Record<string, string> = { SOL: 'solana', ETH: 'ethereum', TRON: 'tron', ARB: 'arbitrum', BASE: 'base', BSC: 'bsc' };
  const chainPublicId = CHAIN_PUBLIC_ID[chainId] ?? chainId.toLowerCase();

  if (!amount) {
    return c.json({ error: 'amount is required' }, 400);
  }

  // SOL 协议费恒定，不需要实时查（0.000005 SOL/签名是网络写死的常量，不受拥堵影响）
  const SOL_FEE = { networkFee: '0.000005', feeToken: 'SOL', estimatedTime: '< 10s', networkFeeUsdc: '0.001' };

  let fee: { networkFee: string; feeToken: string; estimatedTime: string; networkFeeUsdc: string };
  if (chainId in EVM_ANKR_CHAIN) {
    fee = await getEvmGasFeeEstimate(c.env, chainId as EvmChain);
  } else if (chainId === 'TRON') {
    fee = await getTronFeeEstimate(c.env);
  } else if (chainId === 'SOL') {
    fee = SOL_FEE;
  } else {
    fee = { networkFee: '0', feeToken: 'UNKNOWN', estimatedTime: 'unknown', networkFeeUsdc: '0' };
  }

  const amountNum = parseFloat(amount);
  const { SERVICE_FEE_RATE_DISPLAY, calcServiceFee } = await import('../config/payment-limits');
  const { resolveLargeThreshold } = await import('../services/withdrawalApproval');
  const LARGE_WITHDRAWAL_THRESHOLD = resolveLargeThreshold(c.env as any); // USDC，env 可覆盖

  // 平台服务费：0.01%，从出金 USDC 金额中扣除（与实际出金执行口径一致）
  const serviceFee = calcServiceFee(amountNum).toFixed(6);
  const serviceFeeRate = SERVICE_FEE_RATE_DISPLAY;

  // estimatedReceiveAmount: 扣除服务费后的到账金额（Gas 由原生代币支付，不从 USDC 中扣除）
  const estimatedReceiveAmount = (amountNum - parseFloat(serviceFee)).toFixed(2);

  return c.json({
    success: true,
    data: {
      inputAmount: amount,
      chainId: chainPublicId,
      ...fee,
      serviceFeeRate,
      serviceFee,
      estimatedReceiveAmount,
      requiresApproval: amountNum >= LARGE_WITHDRAWAL_THRESHOLD,
      approvalThreshold: LARGE_WITHDRAWAL_THRESHOLD.toString(),
    },
  });
});

// ----------------------------------------------------------------
// GET /deposit-estimate
// 预估直接入金的网络费（Solana 动态查 RPC，ETH/TRON 静态估算）
//
// Query params:
//   chain       — solana | ethereum | tron (default: solana)
//   token       — USDC | USDT (default: USDC)
//   toAddress   — 接收方地址（Solana 可选，用于检测是否需建 ATA）
// ----------------------------------------------------------------
fundFlowRoutes.get('/deposit-estimate', async (c) => {
  const env = c.env;
  const chainRaw = (c.req.query('chain') ?? 'solana').toLowerCase();
  const CHAIN_NORM: Record<string, string> = { solana: 'solana', sol: 'solana', ethereum: 'ethereum', eth: 'ethereum', tron: 'tron', trx: 'tron' };
  const chain = CHAIN_NORM[chainRaw] ?? chainRaw;
  const token = (c.req.query('token') ?? 'USDC').toUpperCase();
  const toAddress = c.req.query('toAddress') ?? null;

  // Validate supported chain+token combos (direct deposit mode)
  const SUPPORTED: Record<string, string[]> = {
    solana:   ['USDC', 'USDT'],
    ethereum: ['USDC', 'USDT'],
    tron:     ['USDT'],
  };
  if (!SUPPORTED[chain]) {
    return c.json({ success: false, error: `Unsupported chain: ${chain}. Supported: solana, ethereum, tron` }, 400);
  }
  if (!SUPPORTED[chain].includes(token)) {
    return c.json({ success: false, error: `${token} not supported on ${chain}. Supported: ${SUPPORTED[chain].join(', ')}` }, 400);
  }

  // ── ETH: 动态查 Ankr RPC gas price + 实时币价；TRON: static fee estimate ──
  if (chain === 'ethereum') {
    const ethFee = await getEvmGasFeeEstimate(env, 'ETH');
    return c.json({
      success: true,
      data: {
        token,
        chain: 'ethereum',
        networkFee: ethFee.networkFee,
        feeToken: ethFee.feeToken,
        feeUsdc: ethFee.networkFeeUsdc,
        estimatedTime: ethFee.estimatedTime,
      },
      code: 200, msg: 'ok',
    });
  }

  if (chain === 'tron') {
    const tronFee = await getTronFeeEstimate(env);
    return c.json({
      success: true,
      data: {
        token,
        chain: 'tron',
        networkFee: tronFee.networkFee,
        feeToken: tronFee.feeToken,
        feeUsdc: tronFee.networkFeeUsdc,
        estimatedTime: tronFee.estimatedTime,
      },
      code: 200, msg: 'ok',
    });
  }

  // ── Solana: dynamic fee from RPC ──────────────────────────────
  const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
  const mint = token === 'USDT' ? USDT_MINT : USDC_MINT;

  const rpcUrl = (env.ANKR_API_KEY ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}` : 'https://api.mainnet-beta.solana.com');

  const solanaRpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json() as Promise<any>;
  };

  try {
    const rentResp = await solanaRpc('getMinimumBalanceForRentExemption', [165]);
    const ataRentLamports: number = rentResp?.result ?? 2_039_280;

    let needsAtaCreation = true;
    if (toAddress) {
      try {
        const ataCheckResp = await solanaRpc('getTokenAccountsByOwner', [
          toAddress,
          { mint },
          { encoding: 'jsonParsed' },
        ]);
        needsAtaCreation = (ataCheckResp?.result?.value ?? []).length === 0;
      } catch {
        needsAtaCreation = true;
      }
    }

    const baseTxFeeLamports = 5_000;
    let priorityFeeLamports = 0;
    try {
      const prioResp = await solanaRpc('getRecentPrioritizationFees', [[]]);
      const fees: { prioritizationFee: number }[] = prioResp?.result ?? [];
      if (fees.length > 0) {
        const sorted = fees.map(f => f.prioritizationFee).sort((a, b) => a - b);
        const microLamportsPerCU = sorted[Math.floor(sorted.length * 0.75)] ?? 0;
        priorityFeeLamports = Math.ceil((microLamportsPerCU * 30_000) / 1_000_000);
      }
    } catch { /* ignore */ }

    const ataCost = needsAtaCreation ? ataRentLamports : 0;
    const totalLamports = ataCost + baseTxFeeLamports + priorityFeeLamports;
    const totalSol = totalLamports / 1e9;

    const solPrice = await getSolPriceUsd(env).catch(() => 0);
    const feeUsdc = solPrice > 0 ? (totalSol * solPrice).toFixed(4) : null;

    return c.json({
      success: true,
      data: {
        token,
        chain: 'solana',
        feeLamports: totalLamports,
        feeSol: totalSol.toFixed(9),
        feeToken: 'SOL',
        feeUsdc,
        solPrice: solPrice > 0 ? solPrice : null,
        breakdown: {
          ataRentLamports: ataCost,
          baseTxFeeLamports,
          priorityFeeLamports,
        },
        needsAtaCreation,
        estimatedTime: '< 30s',
      },
      code: 200, msg: 'ok',
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message ?? 'Failed to estimate fee' }, 500);
  }
});

export default fundFlowRoutes;
