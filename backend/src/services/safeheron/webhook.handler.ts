/**
 * Safeheron Webhook Handler
 *
 * 处理来自 Safeheron 的交易状态回调：
 *   - 交易成功 → 更新 D1 记录 + 触发后续业务（MUSD 发放 / 出金完成通知）
 *   - 交易失败 → 更新状态 + 触发告警
 *   - Co-Signer 审批回调 → 调用 cosigner.ts 策略引擎，HTTP 响应直接返回审批决定
 *
 * Webhook 加密方案（官方规范）：
 *   - bizContent / key 字段 AES-256-GCM 加密
 *   - 验签原文：bizContent=...&key=...&timestamp=...（字典序）
 *   - 验签算法：SHA256WithRSA，使用 Safeheron Webhook 平台公钥
 *
 * Co-Signer V3 回调：
 *   - bizContent = Base64(JSON({approvalId, type, detail}))，非 AES 加密
 *   - 审批决定通过 HTTP 响应体直接返回（不调用单独 API）
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import { createSafeheronClient, type SafeheronWebhookBody, type CosignerV3Request } from './client';
import { evaluateCosignerRequest } from './cosigner';
import * as schema from '../../database/safeheron-schema';
import type { Env } from '../../index';

const app = new Hono<{ Bindings: Env }>();

/** Safeheron 交易状态 → 内部状态 映射 */
const STATUS_MAP: Record<string, string> = {
  SUBMITTED: 'pending',
  SIGNING: 'processing',
  BROADCASTING: 'broadcasting',
  CONFIRMING: 'broadcasting',
  COMPLETED: 'success',
  CANCELLED: 'failed',
  FAILED: 'failed',
  REJECTED: 'rejected',
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/transaction  — 交易状态回调（AES-256-GCM 加密）
// ─────────────────────────────────────────────────────────────────────────────
app.post('/transaction', async (c) => {
  const env = c.env;
  const body = await c.req.json<SafeheronWebhookBody>();

  // 1. 验签 + 解密 webhook body
  const client = createSafeheronClient(env);
  const { valid, payload } = await client.verifyAndDecryptWebhook(body);
  if (!valid || !payload) {
    return c.json({ code: 401, message: 'Invalid signature or decryption failed' }, 401);
  }

  // 2. 解析解密后的 bizContent
  type EventDetail = {
    txKey?: string;
    txHash?: string;
    transactionStatus?: string;
    sourceAccountKey?: string;
    destinationAddress?: string;
    txAmount?: string;
    coinKey?: string;
    customerRefId?: string;
  };
  const event = payload as {
    eventType?: string;
    eventDetail?: EventDetail;
  };
  const detail: EventDetail = event.eventDetail ?? (payload as EventDetail);
  const txKey = detail.customerRefId ?? detail.txKey ?? '';
  const txHash = detail.txHash;
  const safeheronStatus = detail.transactionStatus ?? '';
  const internalStatus = STATUS_MAP[safeheronStatus] ?? 'processing';

  if (!txKey) {
    return c.json({ code: 400, message: 'Missing txKey' }, 400);
  }

  // 3. 更新 D1
  if (env.D1_SAFEHERON_DATABASE) {
    const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    await db
      .update(schema.safeheronTransactions)
      .set({ status: internalStatus, txHash: txHash ?? null, updatedAt: new Date() })
      .where(eq(schema.safeheronTransactions.txKey, txKey));
  }

  // 4. 告警（失败场景）
  if (internalStatus === 'failed' || internalStatus === 'rejected') {
    const webhookUrl = (env as any).LARK_WEBHOOK_URL;
    if (webhookUrl) {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `🚨 [Safeheron] Transaction ${txKey} ${internalStatus} (Safeheron: ${safeheronStatus})` },
        }),
      }).catch(() => {});
    }
  }

  return c.json({ code: 200, message: 'ok' });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/cosigner  — Co-Signer V3 审批回调
//
// 官方规范：审批决定必须通过 HTTP 响应体直接返回，不调用单独 API
// ─────────────────────────────────────────────────────────────────────────────
app.post('/cosigner', async (c) => {
  const env = c.env;
  const request = await c.req.json<CosignerV3Request>();

  // 1. 验签（RSA-PSS-SHA256）+ 解码 bizContent（Base64(JSON)，非 AES 加密）
  const client = createSafeheronClient(env);
  const { valid, bizContent } = await client.verifyCosignerCallback(request);
  if (!valid || !bizContent) {
    // 即使验签失败也必须返回拒绝响应，不能返回 4xx（否则 Co-Signer 会重试）
    const rejectResponse = await client.buildCosignerResponse(
      request.bizContent ? (JSON.parse(atob(request.bizContent)) as { approvalId?: string }).approvalId ?? 'unknown' : 'unknown',
      'REJECT',
    );
    return c.json(rejectResponse);
  }

  const { approvalId } = bizContent;

  // 2. 策略评估
  const result = await evaluateCosignerRequest(bizContent, env);

  // 3. 如需大额延迟，用 waitUntil 异步处理（HTTP 响应仍需立即返回）
  //    注意：Co-Signer 等待 HTTP 响应，所以大额延迟场景仍需同步等待
  if (result.delayMs && result.delayMs > 0) {
    // 先给 Co-Signer 一个"处理中"的窗口，然后再构建签名响应
    // Co-Signer V3 不支持异步回调，因此在 Worker 内直接 await
    await new Promise(r => setTimeout(r, Math.min(result.delayMs!, 25_000)));
  }

  // 4. 构建并返回签名响应（RSA-PSS-SHA256）
  const response = await client.buildCosignerResponse(approvalId, result.decision);
  return c.json(response);
});

export default app;
