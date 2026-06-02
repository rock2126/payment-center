/**
 * Settlement Routes — 交易平仓结算（需求文档 V2.0 §4.4）
 *
 * 由 Java 交易系统在平仓清算后调用（鉴权：TRADE_SERVICE_API_KEY / ADMIN_API_KEY）。
 *
 * POST /api/settlement/charge  — 用户亏损/手续费/库存费：用户(Privy) → LD 结算钱包
 * POST /api/settlement/payout  — 用户交易盈利：LD 结算钱包(Safeheron) → 用户
 *
 * 签名权责（§2.3）：扣费 = Privy（用户子地址转出）；发放 = Safeheron（LD 钱包转出）。
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../index';
import { verifyServiceKey } from '../middleware/service-auth';
import { PlatformWalletType } from '../services/platform-wallet';
import { chargeMusdToPlatform, payoutMusdFromPlatform } from '../services/platform-payout';
import { createTask, markProcessing, markConfirmed, markFailed } from '../services/taskLog';

const app = new Hono<{ Bindings: Env }>();

app.use('*', async (c, next) => {
  if (!verifyServiceKey(c)) return c.json({ success: false, msg: 'Unauthorized' }, 401);
  return next();
});

const CHARGE_TYPES = ['loss', 'fee', 'inventory'] as const;
type ChargeType = typeof CHARGE_TYPES[number];

/**
 * 扣费：亏损 / 手续费 / 库存费 → LD 结算钱包（Privy 签名从用户子地址转出）
 * body: { tradeAccountId, amount, type, settlementId? }
 */
app.post('/charge', async (c) => {
  try {
    const body = await c.req.json<{ tradeAccountId?: string; amount?: string; type?: ChargeType; settlementId?: string }>();
    const { tradeAccountId, amount, type, settlementId } = body;
    if (!tradeAccountId || !amount) return c.json({ success: false, msg: 'tradeAccountId 与 amount 必填' }, 400);
    if (!type || !CHARGE_TYPES.includes(type)) {
      return c.json({ success: false, msg: `type 必须为 ${CHARGE_TYPES.join('/')}` }, 400);
    }

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const taskNo = await createTask(db, {
      taskType: 'settle', signProvider: 'privy', userId: tradeAccountId,
      amount: String(amount), currency: 'MUSD', chainId: 'SOL',
      refTable: 'settlement', refId: settlementId,
      metadata: { direction: 'charge', tradeAccountId, amount, type },
    });

    try {
      const result = await chargeMusdToPlatform(c.env, PlatformWalletType.MUSD_LD, tradeAccountId, amount);
      await markConfirmed(db, taskNo, result.txHash); // Privy SPL 广播即确认
      return c.json({ success: true, data: { ...result, taskNo, type, settlementId: settlementId ?? null } });
    } catch (err: any) {
      await markFailed(db, taskNo, err.message);
      return c.json({ success: false, msg: err.message, data: { taskNo } }, 500);
    }
  } catch (error: any) {
    console.error('[Settlement] charge error:', error);
    return c.json({ success: false, msg: error.message }, 500);
  }
});

/**
 * 发放：交易盈利 → 用户（Safeheron 从 LD 结算钱包转出）
 * body: { tradeAccountId, amount, settlementId? }
 */
app.post('/payout', async (c) => {
  try {
    const body = await c.req.json<{ tradeAccountId?: string; amount?: string; settlementId?: string }>();
    const { tradeAccountId, amount, settlementId } = body;
    if (!tradeAccountId || !amount) return c.json({ success: false, msg: 'tradeAccountId 与 amount 必填' }, 400);

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const taskNo = await createTask(db, {
      taskType: 'settle', signProvider: 'safeheron', userId: tradeAccountId,
      amount: String(amount), currency: 'MUSD', chainId: 'SOL',
      refTable: 'settlement', refId: settlementId,
      metadata: { direction: 'payout', tradeAccountId, amount },
    });

    try {
      const result = await payoutMusdFromPlatform(
        c.env, PlatformWalletType.MUSD_LD, tradeAccountId, amount, `Trade profit settlement ${settlementId ?? ''}`,
      );
      await markProcessing(db, taskNo, result.txHash); // Safeheron：等回调翻 confirmed
      return c.json({ success: true, data: { ...result, taskNo, settlementId: settlementId ?? null } });
    } catch (err: any) {
      await markFailed(db, taskNo, err.message);
      return c.json({ success: false, msg: err.message, data: { taskNo } }, 500);
    }
  } catch (error: any) {
    console.error('[Settlement] payout error:', error);
    return c.json({ success: false, msg: error.message }, 500);
  }
});

export default app;
