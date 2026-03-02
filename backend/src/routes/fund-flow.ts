/**
 * 统一资金流水 API
 *
 * 提供用户维度的入金/出金/Swap/Bridge 历史查询接口
 * GET /api/fund-flow/history     — 分页流水列表（支持 eventType / token / chain / time 过滤）
 * GET /api/fund-flow/summary     — 余额汇总（available + frozen）
 * GET /api/fund-flow/deposit/:depositId   — 入金订单详情
 * GET /api/fund-flow/withdrawal/:withdrawId — 出金订单详情
 * GET /api/fund-flow/withdraw-estimate    — 出金手续费预估
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, sql } from 'drizzle-orm';
import type { Env } from '../index';
import { getLedgerHistory, getAvailableBalance } from '../services/ledger';
import {
  userBalances,
  deposits,
  withdrawals,
} from '../database/privy-schema';

const fundFlowRoutes = new Hono<{ Bindings: Env }>();

// ----------------------------------------------------------------
// GET /api/fund-flow/history
// 查询资金流水（统一出入金记录）
// Query params:
//   userId    required
//   limit     default 50
//   offset    default 0
//   eventType comma-separated, e.g. deposit_completed,withdrawal_completed
//   token     e.g. USDC
//   chain     e.g. SOL, ETH
//   startTime ms timestamp
//   endTime   ms timestamp
// ----------------------------------------------------------------
fundFlowRoutes.get('/history', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);

  const userId = c.req.query('userId');
  if (!userId) {
    return c.json({ error: 'userId is required' }, 400);
  }

  const limit = Math.min(parseInt(c.req.query('limit') ?? '50'), 200);
  const offset = parseInt(c.req.query('offset') ?? '0');
  const eventTypeRaw = c.req.query('eventType');
  const eventTypes = eventTypeRaw ? eventTypeRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const token = c.req.query('token') || undefined;
  const chain = c.req.query('chain') || undefined;
  const startTime = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime = c.req.query('endTime') ? parseInt(c.req.query('endTime')!) : undefined;

  try {
    const { records, total } = await getLedgerHistory({
      userId, limit, offset, eventTypes, token, chain, startTime, endTime, db,
    });

    return c.json({
      success: true,
      data: records,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + limit < total,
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
// 入金订单详情
// ----------------------------------------------------------------
fundFlowRoutes.get('/deposit/:depositId', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const { depositId } = c.req.param();

  try {
    const rows = await db
      .select()
      .from(deposits)
      .where(eq(deposits.depositId, depositId))
      .limit(1);

    if (!rows.length) {
      return c.json({ error: 'Deposit not found' }, 404);
    }
    return c.json({ success: true, data: rows[0] });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /api/fund-flow/withdrawal/:withdrawId
// 出金订单详情
// ----------------------------------------------------------------
fundFlowRoutes.get('/withdrawal/:withdrawId', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const { withdrawId } = c.req.param();

  try {
    const rows = await db
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.withdrawId, withdrawId))
      .limit(1);

    if (!rows.length) {
      return c.json({ error: 'Withdrawal not found' }, 404);
    }
    return c.json({ success: true, data: rows[0] });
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
  const chainId = c.req.query('chainId') ?? 'SOL';

  if (!amount) {
    return c.json({ error: 'amount is required' }, 400);
  }

  // Static fee estimates by chain (can be made dynamic later)
  const feeTable: Record<string, { networkFee: string; feeToken: string; estimatedTime: string }> = {
    SOL:  { networkFee: '0.000005', feeToken: 'SOL',  estimatedTime: '< 10s' },
    ETH:  { networkFee: '0.002',    feeToken: 'ETH',  estimatedTime: '~ 30s' },
    ARB:  { networkFee: '0.0001',   feeToken: 'ETH',  estimatedTime: '< 5s'  },
    BASE: { networkFee: '0.0001',   feeToken: 'ETH',  estimatedTime: '< 5s'  },
    TRON: { networkFee: '1',        feeToken: 'TRX',  estimatedTime: '~ 60s' },
    BSC:  { networkFee: '0.0005',   feeToken: 'BNB',  estimatedTime: '~ 15s' },
  };

  const fee = feeTable[chainId.toUpperCase()] ?? { networkFee: '0', feeToken: 'UNKNOWN', estimatedTime: 'unknown' };

  const amountNum = parseFloat(amount);
  const LARGE_WITHDRAWAL_THRESHOLD = 10000; // USDC

  return c.json({
    success: true,
    data: {
      inputAmount: amount,
      chainId,
      ...fee,
      requiresApproval: amountNum >= LARGE_WITHDRAWAL_THRESHOLD,
      approvalThreshold: LARGE_WITHDRAWAL_THRESHOLD.toString(),
    },
  });
});

export default fundFlowRoutes;
