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
import {
  userBalances,
  deposits,
  withdrawals,
  bridgeOrders,
  swapOrders,
} from '../database/privy-schema';

const fundFlowRoutes = new Hono<{ Bindings: Env }>();

// ----------------------------------------------------------------
// Helpers: UI status & timeline for deposits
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
            depositId: deposits.depositId,
            fromAddress: deposits.fromAddress,
            toAddress: deposits.toAddress,
            transactionId: deposits.transactionId,
            status: deposits.status,
          }).from(deposits).where(inArray(deposits.depositId, depositIds))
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
      .from(deposits)
      .where(eq(deposits.depositId, depositId))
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

// ----------------------------------------------------------------
// GET /api/fund-flow/withdraw-estimate
// 出金手续费预估（直接转账/USDC on Solana）
// Query params: amount (USDC), toAddress, chainId (SOL / ETH / etc.)
// ----------------------------------------------------------------
fundFlowRoutes.get('/withdraw-estimate', async (c) => {
  const amount = c.req.query('amount');
  // 入参大小写不敏感，统一转大写（SOL / ETH / ARB / BASE / TRON / BSC）
  const chainRaw2 = c.req.query('chainId') ?? 'SOL';
  const CHAIN_NORM2: Record<string, string> = { SOLANA: 'SOL', SOL: 'SOL', ETHEREUM: 'ETH', ETH: 'ETH', TRON: 'TRON', TRX: 'TRON' };
  const chainId = CHAIN_NORM2[chainRaw2.toUpperCase()] ?? chainRaw2.toUpperCase();
  // 响应返回给前端的公开链名（小写全称）
  const CHAIN_PUBLIC_ID: Record<string, string> = { SOL: 'solana', ETH: 'ethereum', TRON: 'tron', ARB: 'arbitrum', BASE: 'base', BSC: 'bsc' };
  const chainPublicId = CHAIN_PUBLIC_ID[chainId] ?? chainId.toLowerCase();

  if (!amount) {
    return c.json({ error: 'amount is required' }, 400);
  }

  // Static fee estimates by chain (can be made dynamic later)
  // networkFeeUsdc: approximate USD value of the native gas fee
  const feeTable: Record<string, { networkFee: string; feeToken: string; estimatedTime: string; networkFeeUsdc: string }> = {
    SOL:  { networkFee: '0.000005', feeToken: 'SOL', estimatedTime: '< 10s', networkFeeUsdc: '0.001'  },
    ETH:  { networkFee: '0.002',    feeToken: 'ETH', estimatedTime: '~ 30s', networkFeeUsdc: '5.00'   },
    ARB:  { networkFee: '0.0001',   feeToken: 'ETH', estimatedTime: '< 5s',  networkFeeUsdc: '0.25'   },
    BASE: { networkFee: '0.0001',   feeToken: 'ETH', estimatedTime: '< 5s',  networkFeeUsdc: '0.25'   },
    TRON: { networkFee: '1',        feeToken: 'TRX', estimatedTime: '~ 60s', networkFeeUsdc: '0.10'   },
    BSC:  { networkFee: '0.0005',   feeToken: 'BNB', estimatedTime: '~ 15s', networkFeeUsdc: '0.15'   },
  };

  const fee = feeTable[chainId.toUpperCase()] ?? { networkFee: '0', feeToken: 'UNKNOWN', estimatedTime: 'unknown', networkFeeUsdc: '0' };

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
// 动态预估 Solana 直接入金（USDC/USDT）的网络费
//
// Query params:
//   token       — USDC | USDT (default: USDC)
//   toAddress   — 接收方 Solana 地址（可选；未传时按最坏情况计算，即需要创建 ATA）
//
// 返回：
//   feeLamports       — 总费用（lamports）
//   feeSol            — 总费用（SOL）
//   feeUsdc           — 总费用（USDC 估算）
//   needsAtaCreation  — 是否需要创建 Associated Token Account
//   solPrice          — SOL 实时价格（USDC）
// ----------------------------------------------------------------
fundFlowRoutes.get('/deposit-estimate', async (c) => {
  const env = c.env;
  const token = (c.req.query('token') ?? 'USDC').toUpperCase();
  const toAddress = c.req.query('toAddress') ?? null;

  // Only Solana direct transfers supported for dynamic fee estimation
  if (!['USDC', 'USDT'].includes(token)) {
    return c.json({ success: false, error: 'Only USDC and USDT are supported' }, 400);
  }

  const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
  const mint = token === 'USDT' ? USDT_MINT : USDC_MINT;

  // Solana RPC endpoint
  const rpcUrl = env.SOLANA_RPC_URL ||
    (env.ANKR_API_KEY ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}` : 'https://api.mainnet-beta.solana.com');

  // Helper: Solana JSON-RPC call
  const solanaRpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json() as Promise<any>;
  };

  try {
    // 1. ATA rent exemption（SPL token account = 165 bytes）
    const rentResp = await solanaRpc('getMinimumBalanceForRentExemption', [165]);
    const ataRentLamports: number = rentResp?.result ?? 2_039_280;

    // 2. Check if toAddress already has ATA for this mint (skip rent if exists)
    let needsAtaCreation = true;
    if (toAddress) {
      try {
        // Derive ATA address off-chain via findProgramAddressSync equivalent
        // We use getTokenAccountsByOwner to check existence
        const ataCheckResp = await solanaRpc('getTokenAccountsByOwner', [
          toAddress,
          { mint },
          { encoding: 'jsonParsed' },
        ]);
        const accounts = ataCheckResp?.result?.value ?? [];
        needsAtaCreation = accounts.length === 0;
      } catch {
        // If check fails, assume worst case
        needsAtaCreation = true;
      }
    }

    // 3. Base transaction fee: 5000 lamports per signature (1 sig for simple transfer)
    const baseTxFeeLamports = 5_000;

    // 4. Priority fee estimate (fetch recent prioritization fees for USDC-heavy accounts)
    let priorityFeeLamports = 0;
    try {
      const prioResp = await solanaRpc('getRecentPrioritizationFees', [[]]);
      const fees: { prioritizationFee: number }[] = prioResp?.result ?? [];
      if (fees.length > 0) {
        // Use 75th percentile to get reasonable estimate
        const sorted = fees.map(f => f.prioritizationFee).sort((a, b) => a - b);
        const p75idx = Math.floor(sorted.length * 0.75);
        const microLamportsPerCU = sorted[p75idx] ?? 0;
        // Typical SPL transfer: ~30,000 CU
        priorityFeeLamports = Math.ceil((microLamportsPerCU * 30_000) / 1_000_000);
      }
    } catch {
      // ignore, use 0
    }

    // 5. Total fee
    const ataCost = needsAtaCreation ? ataRentLamports : 0;
    const totalLamports = ataCost + baseTxFeeLamports + priorityFeeLamports;
    const totalSol = totalLamports / 1e9;

    // 6. SOL price (Binance → KV cache fallback)
    let solPrice = 0;
    try {
      const cachedStr = await (env?.KV?.get('sol:price:usd').catch(() => null) ?? null);
      const cached = cachedStr ? parseFloat(cachedStr) : 0;
      const priceResult = await Promise.race([
        fetch('https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDC').then(r => r.json() as Promise<any>),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 3000)),
      ]).catch(() => null);
      const fresh = (priceResult as any)?.price ? parseFloat((priceResult as any).price) : 0;
      if (fresh > 0 && env?.KV) {
        env.KV.put('sol:price:usd', String(fresh), { expirationTtl: 10 }).catch(() => {});
      }
      solPrice = fresh > 0 ? fresh : cached;
    } catch { /* ignore */ }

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
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message ?? 'Failed to estimate fee' }, 500);
  }
});

export default fundFlowRoutes;
