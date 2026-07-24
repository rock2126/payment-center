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
import { getAvailableBalance, updateUserBalance } from '../services/ledger';

const app = new Hono<{ Bindings: Env }>();

const MUSD_TOKEN_ID = 'SOL_MUSD';

/** 金额归一化为微单位(6 位精度)字符串 */
function toMicro(amount: string): string {
  return amount.includes('.')
    ? BigInt(Math.round(parseFloat(amount) * 1_000_000)).toString()
    : BigInt(amount).toString();
}

app.use('*', async (c, next) => {
  if (!(await verifyServiceKey(c))) return c.json({ success: false, msg: 'Unauthorized' }, 401);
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
    const micro = toMicro(String(amount));

    // §4.4：校验用户 MUSD 账本余额充足（业务账本前置校验，避免链上失败）
    const available = await getAvailableBalance({ userId: tradeAccountId, tokenId: MUSD_TOKEN_ID, db });
    if (BigInt(available) < BigInt(micro)) {
      return c.json({ success: false, msg: `MUSD 余额不足：可用 ${available}，需 ${micro}` }, 400);
    }

    const taskNo = await createTask(db, {
      taskType: 'settle', signProvider: 'privy', userId: tradeAccountId,
      amount: micro, currency: 'MUSD', chainId: 'SOL',
      refTable: 'settlement', refId: settlementId,
      metadata: { direction: 'charge', tradeAccountId, amount, type },
    });

    try {
      const result = await chargeMusdToPlatform(c.env, PlatformWalletType.MUSD_LD, tradeAccountId, amount, settlementId);
      await markConfirmed(db, taskNo, result.txHash); // Privy SPL 广播即确认
      // §4.4：扣费成功后更新业务账本（扣减用户 MUSD）
      await updateUserBalance({
        userId: tradeAccountId, tokenId: MUSD_TOKEN_ID, chainId: 'SOL',
        delta: `-${micro}`, txHash: result.txHash, db,
        meta: { source: 'settlement_charge', type, settlementId },
      });
      return c.json({ success: true, data: { ...result, taskNo, type, settlementId: settlementId ?? null } });
    } catch (err: any) {
      await markFailed(db, taskNo, err.message, c.env);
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
    const micro = toMicro(String(amount));
    const taskNo = await createTask(db, {
      taskType: 'settle', signProvider: 'safeheron', userId: tradeAccountId,
      amount: micro, currency: 'MUSD', chainId: 'SOL',
      refTable: 'settlement', refId: settlementId,
      metadata: { direction: 'payout', tradeAccountId, amount },
    });

    try {
      const result = await payoutMusdFromPlatform(
        c.env, PlatformWalletType.MUSD_LD, tradeAccountId, amount, `Trade profit settlement ${settlementId ?? ''}`,
      );
      await markProcessing(db, taskNo, result.txHash); // Safeheron：等回调翻 confirmed
      // §4.4：盈利发放后更新业务账本（增加用户 MUSD）
      await updateUserBalance({
        userId: tradeAccountId, tokenId: MUSD_TOKEN_ID, chainId: 'SOL',
        delta: micro, txHash: result.txHash, db,
        meta: { source: 'settlement_payout', settlementId },
      });
      return c.json({ success: true, data: { ...result, taskNo, settlementId: settlementId ?? null } });
    } catch (err: any) {
      await markFailed(db, taskNo, err.message, c.env);
      return c.json({ success: false, msg: err.message, data: { taskNo } }, 500);
    }
  } catch (error: any) {
    console.error('[Settlement] payout error:', error);
    return c.json({ success: false, msg: error.message }, 500);
  }
});

export default app;
