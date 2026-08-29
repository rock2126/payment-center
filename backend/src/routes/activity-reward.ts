/**
 * Activity Reward Routes — 平台活动奖励发放（需求文档 V2.0 §4.7）
 *
 * 由活动系统调用（鉴权：TRADE_SERVICE_API_KEY / ADMIN_API_KEY）。
 *
 * POST /api/activity-reward/grant — 向用户 Solana 子地址发放活动奖励 MUSD
 *                                   来源：活动支出钱包(musd_activity)，Safeheron 签名（§2.3）
 *
 * 支持单发与批量（items）。
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../index';
import { verifyServiceKey } from '../middleware/service-auth';
import { PlatformWalletType } from '../services/platform-wallet';
import { payoutMusdFromPlatform, parseMusdPayoutAmount } from '../services/platform-payout';
import { createTask, markProcessing, markFailed } from '../services/taskLog';
import { isAmountError } from '../utils/amount';
import { buildSafeheronCustomerRef } from '../services/safeheron/transaction.service';

const app = new Hono<{ Bindings: Env }>();

app.use('*', async (c, next) => {
  if (!(await verifyServiceKey(c))) return c.json({ success: false, msg: 'Unauthorized' }, 401);
  return next();
});

interface RewardItem { tradeAccountId: string; amount: string; rewardType?: string; }

/**
 * 发放活动奖励（单发或批量）。
 * body: { activityId, items: [{ tradeAccountId, amount, rewardType? }] }
 */
app.post('/grant', async (c) => {
  try {
    const body = await c.req.json<{ activityId?: string; items?: RewardItem[] }>();
    const { activityId, items } = body;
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
      // SECURITY: 原来的闸门只判真值（!item.amount），`"0x2540BE400"` 能过闸并被
      // BigInt 当十六进制吃下去 → 链上真发 10,000 MUSD，而审计行里记的却是那串字面量。
      // 现在先严格解析成微单位 bigint 再发放：非法金额这一条直接失败、不建任务、不动链。
      let amountMicro: bigint;
      try {
        amountMicro = parseMusdPayoutAmount(item.amount, 'items[].amount');
      } catch (e: any) {
        if (!isAmountError(e)) throw e;
        results.push({ tradeAccountId: item.tradeAccountId, amount: item.amount, ok: false, error: e.message });
        continue;
      }
      const taskNo = await createTask(db, {
        taskType: 'activity', signProvider: 'safeheron', userId: item.tradeAccountId,
        amount: String(item.amount), currency: 'MUSD', chainId: 'SOL',
        refTable: 'activity_reward', refId: activityId,
        metadata: { tradeAccountId: item.tradeAccountId, amount: item.amount, activityId, rewardType: item.rewardType },
      });
      try {
        // 传 bigint 微单位（而非原始字符串）：绕开 platform-payout 的「有无小数点」双约定，
        // 发放金额与上面校验过的金额严格是同一个数。
        const r = await payoutMusdFromPlatform(
          c.env, PlatformWalletType.MUSD_ACTIVITY, item.tradeAccountId, amountMicro,
          `Activity reward ${activityId ?? ''} ${item.rewardType ?? ''}`.trim(),
          await buildSafeheronCustomerRef('activity', taskNo),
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
      data: { activityId: activityId ?? null, total: results.length, success: successCount, results },
    }, successCount === results.length ? 200 : 207);
  } catch (error: any) {
    console.error('[ActivityReward] grant error:', error);
    return c.json({ success: false, msg: error.message }, 500);
  }
});

export default app;
