/**
 * Safeheron Webhook Handler
 *
 * 处理来自 Safeheron 的交易状态回调：
 *   - 交易成功 → 更新 D1 记录 + 触发后续业务（MUSD 发放 / 出金完成通知）
 *   - 交易失败 → 更新状态 + 触发告警
 *   - Co-Signer 审批回调 → 调用 cosigner.ts 策略引擎
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import { createSafeheronClient } from './client';
import { evaluateCosignerRequest, type CosignerCallbackPayload } from './cosigner';
import * as schema from '../../database/safeheron-schema';
import type { Env } from '../../index';

const app = new Hono<{ Bindings: Env }>();

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/transaction  — 交易状态回调
// ─────────────────────────────────────────────────────────────────────────────
app.post('/transaction', async (c) => {
  const env = c.env;
  const body = await c.req.json<{
    txKey: string;
    txHash?: string;
    status: string;
    walletId?: string;
    sign: string;
  }>();

  // 验签
  const client = createSafeheronClient(env);
  const rawBody = JSON.stringify(body);
  const isValid = await client.verifyCallback(rawBody, body.sign);
  if (!isValid) {
    return c.json({ code: 401, message: 'Invalid signature' }, 401);
  }

  const { txKey, txHash, status } = body;

  // 更新 D1
  if (env.D1_SAFEHERON_DATABASE) {
    const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    await db
      .update(schema.safeheronTransactions)
      .set({ status, txHash: txHash ?? null, updatedAt: new Date() })
      .where(eq(schema.safeheronTransactions.txKey, txKey));
  }

  // 通知告警（失败场景）
  if (status === 'failed' || status === 'rejected') {
    const webhookUrl = (env as any).LARK_WEBHOOK_URL;
    if (webhookUrl) {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `🚨 [Safeheron] Transaction ${txKey} ${status}` },
        }),
      }).catch(() => {});
    }
  }

  return c.json({ code: 200, message: 'ok' });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/cosigner  — Co-Signer 审批回调
// ─────────────────────────────────────────────────────────────────────────────
app.post('/cosigner', async (c) => {
  const env = c.env;
  const payload = await c.req.json<CosignerCallbackPayload>();

  const result = await evaluateCosignerRequest(payload, env);

  // 大额延迟（使用 setTimeout 不阻塞）
  const respond = async () => {
    if (result.delayMs && result.delayMs > 0) {
      await new Promise(r => setTimeout(r, result.delayMs));
    }

    // 回调 Safeheron 审批结果
    const client = createSafeheronClient(env);
    await client.post('/v2/transactions/cosign', {
      txKey: result.txKey,
      action: result.decision,
      rejectReason: result.decision === 'REJECT' ? result.reason : undefined,
    }).catch(e => console.error('[Cosigner] Failed to submit decision:', e));
  };

  c.executionCtx?.waitUntil(respond());

  return c.json({ code: 200, message: 'received' });
});

export default app;
