/**
 * Gateway Routes  —  /api/v1/gateway/
 *
 * 对外 API，供第三方合作伙伴集成出入金能力。
 *
 * 端点：
 *   GET  /deposit/quote          — 入金询价
 *   POST /deposit/address        — 获取充值地址
 *   GET  /withdraw/quote         — 出金询价
 *   POST /withdraw               — 发起出金
 *   GET  /withdraw/status/:id    — 查询出金状态
 *   POST /webhook/register       — 注册 Webhook 回调
 *
 * 鉴权：partnerAuth 中间件（Bearer API Key）
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import { partnerAuth } from '../middleware/partner-auth';
import { createStablecoinGateway } from '../services/stablecoin-gateway';
import * as safeheronSchema from '../database/safeheron-schema';
import * as privySchema from '../database/privy-schema';
import type { Env } from '../index';

const gateway = new Hono<{ Bindings: Env }>();

// 所有端点需要 partner 鉴权
gateway.use('*', partnerAuth);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v1/gateway/deposit/quote
// ─────────────────────────────────────────────────────────────────────────────
gateway.get('/deposit/quote', async (c) => {
  const { fromChain, fromToken, amount } = c.req.query();
  if (!fromChain || !fromToken || !amount) {
    return c.json({ code: 400, message: 'fromChain, fromToken, amount are required' }, 400);
  }

  const gw = createStablecoinGateway(c.env);
  const routes = await gw.quoteDeposit({ fromChain, fromToken, amount });
  const best = routes[0];

  return c.json({
    code: 200,
    data: {
      route: best?.type ?? 'debridge',
      estimatedReceived: best?.estimatedReceived ?? amount,
      estimatedFee: best?.estimatedFee ?? { amount: '1', token: fromToken },
      estimatedTime: best?.estimatedTime ?? '5-15 min',
      musdToIssue: best?.musdToIssue ?? amount,
      allRoutes: routes,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/v1/gateway/deposit/address
// ─────────────────────────────────────────────────────────────────────────────
gateway.post('/deposit/address', async (c) => {
  const body = await c.req.json<{ userId: string; chains: string[] }>();
  if (!body.userId || !Array.isArray(body.chains)) {
    return c.json({ code: 400, message: 'userId and chains[] are required' }, 400);
  }

  if (!c.env.D1_SAFEHERON_DATABASE) {
    return c.json({ code: 503, message: 'Database unavailable' }, 503);
  }

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: privySchema });

  // 查询用户在各链的充值地址
  const addresses: Record<string, string> = {};
  for (const chain of body.chains) {
    const chainId = chain.toUpperCase();
    const rows = await (db as any)
      .select()
      .from(privySchema.userDepositAddresses)
      .where(
        eq(privySchema.userDepositAddresses.userId, body.userId),
      )
      .limit(10);

    const found = rows.find((r: any) => r.chainId === chainId || r.chainId === chain);
    if (found) addresses[chain] = found.address;
  }

  return c.json({
    code: 200,
    data: {
      addresses,
      musdChain: 'solana',
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v1/gateway/withdraw/quote
// ─────────────────────────────────────────────────────────────────────────────
gateway.get('/withdraw/quote', async (c) => {
  const { fromToken, toChain, toToken, amount } = c.req.query();
  if (!toChain || !toToken || !amount) {
    return c.json({ code: 400, message: 'toChain, toToken, amount are required' }, 400);
  }

  const gw = createStablecoinGateway(c.env);
  const routes = await gw.quoteWithdrawal({
    fromToken: fromToken ?? 'MUSD',
    toChain,
    toToken,
    amount,
  });

  return c.json({ code: 200, data: { routes } });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/v1/gateway/withdraw
// ─────────────────────────────────────────────────────────────────────────────
gateway.post('/withdraw', async (c) => {
  const body = await c.req.json<{
    userId: string;
    amount: string;
    fromToken: 'MUSD' | 'USDT' | 'USDC';
    toToken: string;
    toChain: string;
    toAddress: string;
    routeType?: string;
  }>();

  if (!body.userId || !body.amount || !body.toChain || !body.toToken || !body.toAddress) {
    return c.json({ code: 400, message: 'userId, amount, toChain, toToken, toAddress are required' }, 400);
  }

  const withdrawalId = `gw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  // 查询用户 Solana 地址（MUSD 回收需要）
  const userSolanaAddress = await c.env.KV?.get(`user:solana:address:${body.userId}`);

  // 预先写入 withdrawals 记录（main D1），用于跟踪 MUSD 回收和出金状态
  let mainDb: ReturnType<typeof drizzle> | null = null;
  if (c.env.D1_SAFEHERON_DATABASE) {
    try {
      mainDb = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: privySchema });
      await (mainDb as any).insert(privySchema.withdrawals).values({
        withdrawId: withdrawalId,
        userId: body.userId,
        walletId: null,
        chainId: body.toChain.toUpperCase(),
        tokenId: (body.fromToken ?? 'MUSD').toUpperCase(),
        fromAddress: userSolanaAddress ?? null,
        toAddress: body.toAddress,
        amount: body.amount,
        status: 'pending',
        routeType: body.routeType ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).onConflictDoNothing();
    } catch (dbErr: any) {
      console.warn('[Gateway] Failed to pre-create withdrawal record:', dbErr.message);
    }
  }

  const gw = createStablecoinGateway(c.env);
  const result = await gw.withdraw({
    userId: body.userId,
    withdrawalId,
    fromToken: body.fromToken ?? 'MUSD',
    toToken: body.toToken,
    toChain: body.toChain as any,
    toAddress: body.toAddress,
    amount: body.amount,
    routeType: body.routeType as any,
    userSolanaAddress: userSolanaAddress ?? undefined,
  });

  // 更新 withdrawals 记录：写入 MUSD 回收 + 出金 hash 和状态
  if (mainDb) {
    try {
      await (mainDb as any)
        .update(privySchema.withdrawals)
        .set({
          status: result.status === 'success' ? 'completed' : result.status === 'failed' ? 'failed' : 'submitted',
          routeType: result.route ?? body.routeType ?? null,
          musdReclaimTxHash: result.musdReclaimTxHash ?? null,
          chainOutTxHash: result.chainOutTxHash ?? null,
          musdReclaimStatus: result.musdReclaimTxHash ? 'success' : null,
          chainOutStatus: result.chainOutTxHash ? 'pending' : null,
          txHash: result.chainOutTxHash ?? null,
          submittedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq((privySchema.withdrawals as any).withdrawId, withdrawalId));
    } catch (dbErr: any) {
      console.warn('[Gateway] Failed to update withdrawal record:', dbErr.message);
    }
  }

  return c.json({
    code: 200,
    data: {
      withdrawalId,
      status: result.status,
      route: result.route,
      musdReclaimTxHash: result.musdReclaimTxHash,
      chainOutTxHash: result.chainOutTxHash,
      estimatedCompletion: new Date(Date.now() + 15 * 60_000).toISOString(),
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v1/gateway/withdraw/status/:withdrawalId
// ─────────────────────────────────────────────────────────────────────────────
gateway.get('/withdraw/status/:withdrawalId', async (c) => {
  const withdrawalId = c.req.param('withdrawalId');

  if (!c.env.D1_SAFEHERON_DATABASE) {
    return c.json({ code: 503, message: 'Database unavailable' }, 503);
  }

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: safeheronSchema });

  // 查询 Safeheron 交易记录
  const rows = await db
    .select()
    .from(safeheronSchema.safeheronTransactions)
    .where(eq(safeheronSchema.safeheronTransactions.txKey, `withdraw:${withdrawalId}`))
    .limit(1);

  if (rows.length === 0) {
    // 也尝试查 KV（DeBridge pending）
    const kvData = await c.env.KV?.get(`bridge:pending:withdrawal:${withdrawalId}`);
    if (kvData) {
      return c.json({ code: 200, data: { withdrawalId, status: 'pending', route: 'debridge' } });
    }
    return c.json({ code: 404, message: 'Withdrawal not found' }, 404);
  }

  const tx = rows[0]!;
  return c.json({
    code: 200,
    data: {
      withdrawalId,
      status: tx.status === 'success' ? 'completed' : tx.status,
      chainOutTx: tx.txHash,
      completedAt: tx.updatedAt,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/v1/gateway/webhook/register
// ─────────────────────────────────────────────────────────────────────────────
gateway.post('/webhook/register', async (c) => {
  const body = await c.req.json<{
    url: string;
    events: string[];
    secret: string;
  }>();

  if (!body.url || !Array.isArray(body.events)) {
    return c.json({ code: 400, message: 'url and events[] are required' }, 400);
  }

  const partnerId = (c as any).get('partnerId') as string;
  if (!c.env.D1_SAFEHERON_DATABASE) {
    return c.json({ code: 503, message: 'Database unavailable' }, 503);
  }

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: safeheronSchema });

  // 找到并更新该 partner 的 webhook 配置
  await db
    .update(safeheronSchema.partnerApiKeys)
    .set({
      webhookUrl: body.url,
      webhookSecret: body.secret,
      webhookEvents: JSON.stringify(body.events),
    })
    .where(eq(safeheronSchema.partnerApiKeys.partnerId, partnerId));

  return c.json({ code: 200, data: { registered: true, url: body.url, events: body.events } });
});

export default gateway;
