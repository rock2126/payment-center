/**
 * Agent Rebate Routes — 代理商返佣结算（需求文档 V2.0 §4.6）
 *
 * 由结算系统按周期调用（鉴权：TRADE_SERVICE_API_KEY / ADMIN_API_KEY）。
 *
 * POST /api/rebate/batch — 批量向代理商 Solana 子地址发放返佣 MUSD
 *                          来源：代理商返佣钱包(musd_agent)，Safeheron 签名（§2.3）
 *
 * 幂等：每条明细用 batchId+tradeAccountId 去重由调用方保证；本接口逐条发放并返回结果。
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../index';
import { verifyServiceKey } from '../middleware/service-auth';
import { PlatformWalletType } from '../services/platform-wallet';
import { payoutMusdFromPlatform } from '../services/platform-payout';
import { createTask, markProcessing, markFailed } from '../services/taskLog';

const app = new Hono<{ Bindings: Env }>();

app.use('*', async (c, next) => {
  if (!(await verifyServiceKey(c))) return c.json({ success: false, msg: 'Unauthorized' }, 401);
  return next();
});

interface RebateItem { tradeAccountId: string; amount: string; }

/**
 * 批量返佣发放。
 * body: { batchId, items: [{ tradeAccountId, amount }] }
 */
app.post('/batch', async (c) => {
  try {
    const body = await c.req.json<{ batchId?: string; items?: RebateItem[] }>();
    const { batchId, items } = body;
    if (!Array.isArray(items) || items.length === 0) {
      return c.json({ success: false, msg: 'items 不能为空' }, 400);
    }

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const results: Array<Record<string, unknown>> = [];
    for (const item of items) {
      if (!item.tradeAccountId || !item.amount) {
        results.push({ tradeAccountId: item.tradeAccountId ?? null, ok: false, error: 'tradeAccountId/amount 缺失' });
        continue;
      }
      const taskNo = await createTask(db, {
        taskType: 'rebate', signProvider: 'safeheron', userId: item.tradeAccountId,
        amount: String(item.amount), currency: 'MUSD', chainId: 'SOL',
        refTable: 'rebate', refId: batchId,
        metadata: { tradeAccountId: item.tradeAccountId, amount: item.amount, batchId },
      });
      try {
        const r = await payoutMusdFromPlatform(
          c.env, PlatformWalletType.MUSD_AGENT, item.tradeAccountId, item.amount, `Agent rebate batch ${batchId ?? ''}`,
        );
        await markProcessing(db, taskNo, r.txHash); // Safeheron：等回调翻 confirmed
        results.push({ tradeAccountId: item.tradeAccountId, amount: item.amount, txHash: r.txHash, taskNo, ok: true });
      } catch (err: any) {
        await markFailed(db, taskNo, err.message, c.env);
        results.push({ tradeAccountId: item.tradeAccountId, amount: item.amount, taskNo, ok: false, error: err.message });
      }
    }

    const successCount = results.filter(r => r.ok).length;
    return c.json({
      success: successCount === results.length,
      data: { batchId: batchId ?? null, total: results.length, success: successCount, results },
    }, successCount === results.length ? 200 : 207);
  } catch (error: any) {
    console.error('[Rebate] batch error:', error);
    return c.json({ success: false, msg: error.message }, 500);
  }
});

export default app;
