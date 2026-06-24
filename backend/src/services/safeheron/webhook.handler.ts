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
import { eq, inArray } from 'drizzle-orm';
import { createSafeheronClient, type SafeheronWebhookBody, type CosignerV3Request } from './client';
import { evaluateCosignerRequest } from './cosigner';
import { handleDeposit } from '../deposit-router';
import * as schema from '../../database/safeheron-schema';
import { chainTaskLog } from '../../database/privy-schema';
import { markConfirmed, markFailed, TaskStatus } from '../taskLog';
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
    // 验签失败时仍返回 200，避免 Safeheron 重试 7 次
    console.warn('[Safeheron] Webhook signature verification failed');
    return c.json({ code: '200', message: 'SUCCESS' });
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
    // 安全事件（NO_MATCHING_TRANSACTION_POLICY / ILLEGAL_IP_REQUEST / GAS_BALANCE_WARNING / AML_KYT_ALERT）无 txKey
    const eventType = event.eventType ?? '';
    const SECURITY_EVENTS = new Set(['NO_MATCHING_TRANSACTION_POLICY', 'ILLEGAL_IP_REQUEST', 'GAS_BALANCE_WARNING', 'AML_KYT_ALERT']);
    if (SECURITY_EVENTS.has(eventType)) {
      console.error(`[Safeheron] Security event received: ${eventType}`, JSON.stringify(payload));
      const webhookUrl = (env as any).LARK_WEBHOOK_URL;
      if (webhookUrl) {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msg_type: 'text',
            content: { text: `🚨 [Safeheron] ${eventType}: ${JSON.stringify(payload).slice(0, 300)}` },
          }),
        }).catch(() => {});
      }
    } else {
      console.warn('[Safeheron] Webhook missing txKey', JSON.stringify(payload));
    }
    return c.json({ code: '200', message: 'SUCCESS' });
  }

  // 3. 更新 D1（safeheron_transactions）— 终态保护：已 success/failed/rejected 不回滚
  const TERMINAL_STATUSES = new Set(['success', 'failed', 'rejected']);
  if (env.D1_SAFEHERON_DATABASE) {
    const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    const existing = await db
      .select({ status: schema.safeheronTransactions.status })
      .from(schema.safeheronTransactions)
      .where(eq(schema.safeheronTransactions.txKey, txKey))
      .limit(1);
    const currentStatus = existing[0]?.status ?? '';
    if (!TERMINAL_STATUSES.has(currentStatus)) {
      await db
        .update(schema.safeheronTransactions)
        .set({ status: internalStatus, txHash: txHash ?? null, updatedAt: new Date() })
        .where(eq(schema.safeheronTransactions.txKey, txKey));
    }
  }

  // 3.5 联动统一任务日志 chain_task_log（§5.1 状态机闭环）
  //     平台钱包(Safeheron)发放任务在创建时以 customerRefId / Safeheron txKey 标识，
  //     chain_task_log.tx_hash 存的即该标识；终态时反查并翻 confirmed / failed。
  if (env.D1_SAFEHERON_DATABASE && (internalStatus === 'success' || internalStatus === 'failed' || internalStatus === 'rejected')) {
    try {
      const tdb = drizzle(env.D1_SAFEHERON_DATABASE);
      const candidates = [detail.txKey, detail.customerRefId, txKey, txHash].filter(Boolean) as string[];
      if (candidates.length > 0) {
        const rows = await tdb.select().from(chainTaskLog).where(inArray(chainTaskLog.txHash, candidates)).limit(5);
        for (const row of rows) {
          if (row.status === TaskStatus.CONFIRMED) continue; // 已确认不回滚
          if (internalStatus === 'success') {
            await markConfirmed(tdb, row.taskNo, txHash ?? row.txHash ?? undefined);
          } else {
            await markFailed(tdb, row.taskNo, `Safeheron ${safeheronStatus}`);
          }
        }
      }
    } catch (e) {
      console.error('[Safeheron] chain_task_log sync failed:', e);
    }
  }

  // 4. 出金完成 → 主动回调 Java trade-core（提供实际 txHash，解除 confirmedTransaction() 轮询卡死）
  // txKey 格式：withdraw:{requestId}（privy-routes.ts 中设置的幂等 key）
  // Java 侧需实现：POST {JAVA_CALLBACK_BASE_URL}/api/privy/withdraw/callback
  //   Body: { requestId, txHash, status }  Header: X-Api-Key: {JAVA_CALLBACK_SECRET}
  if (internalStatus === 'success' && txHash && txKey.startsWith('withdraw:')) {
    const javaCallbackBase = (env as any).JAVA_CALLBACK_BASE_URL as string | undefined;
    const javaSecret = (env as any).JAVA_CALLBACK_SECRET as string | undefined;
    if (javaCallbackBase && javaSecret) {
      const withdrawRequestId = txKey.slice('withdraw:'.length);
      fetch(`${javaCallbackBase}/api/privy/withdraw/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': javaSecret },
        body: JSON.stringify({ requestId: withdrawRequestId, txHash, status: 'confirmed' }),
      })
        .then((r) => console.log(`[Safeheron] Java withdraw callback ${withdrawRequestId}: HTTP ${r.status}`))
        .catch((e) => console.error(`[Safeheron] Java withdraw callback failed for ${withdrawRequestId}: ${e.message}`));
    }
  }

  // 5. 告警（失败场景）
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

  return c.json({ code: '200', message: 'SUCCESS' });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/deposit  — 充值入账检测（INFLOW 交易）
//
// 触发条件：transactionDirection === 'INFLOW' && transactionStatus === 'COMPLETED'
// 规则：
//   - 幂等处理：同一 txKey 只处理一次
//   - 永不回滚状态（已 COMPLETED 不再处理 CONFIRMING）
//   - 反尘埃攻击：金额 < 最小充值阈值时忽略
// ─────────────────────────────────────────────────────────────────────────────
app.post('/deposit', async (c) => {
  const env = c.env;
  const body = await c.req.json<SafeheronWebhookBody>();

  const client = createSafeheronClient(env);
  const { valid, payload } = await client.verifyAndDecryptWebhook(body);
  if (!valid || !payload) {
    console.warn('[Safeheron] Deposit webhook signature verification failed');
    return c.json({ code: '200', message: 'SUCCESS' });
  }

  type DepositEvent = {
    txKey?: string;
    txHash?: string;
    transactionStatus?: string;
    transactionDirection?: string;
    transactionType?: string;
    destinationAccountKey?: string;  // 用户的 accountKey
    destinationAddress?: string;
    txAmount?: string;
    coinKey?: string;
    customerRefId?: string;
    eventType?: string;
  };

  const event = payload as DepositEvent;
  const direction = event.transactionDirection ?? (payload as any).eventDetail?.transactionDirection ?? '';
  const status = event.transactionStatus ?? (payload as any).eventDetail?.transactionStatus ?? '';
  const txKey = event.txKey ?? (payload as any).eventDetail?.txKey ?? '';
  const txHash = event.txHash ?? (payload as any).eventDetail?.txHash;
  const destinationAccountKey = event.destinationAccountKey ?? (payload as any).eventDetail?.destinationAccountKey ?? '';
  const txAmount = event.txAmount ?? (payload as any).eventDetail?.txAmount ?? '0';
  const coinKey = event.coinKey ?? (payload as any).eventDetail?.coinKey ?? '';

  // 只处理完成的入账交易
  if (direction !== 'INFLOW' || status !== 'COMPLETED' || !txKey) {
    return c.json({ code: '200', message: 'SUCCESS' });
  }

  // 反尘埃攻击：金额过小忽略
  const MIN_DEPOSIT = parseFloat((env as any).MIN_DEPOSIT_AMOUNT ?? '0.01');
  if (parseFloat(txAmount) < MIN_DEPOSIT) {
    console.info(`[Safeheron] Dust deposit ignored: ${txAmount} ${coinKey} txKey=${txKey}`);
    return c.json({ code: '200', message: 'SUCCESS' });
  }

  // 入金最低额（按链）：低于阈值不上账、不归集（稳定币按 1:1 视作 USD）
  // coinKey 格式：CHAIN_TOKEN（如 SOL_USDC / TRON_USDT）
  const { getMinDepositUsd } = await import('../../config/payment-limits');
  const depositChain = coinKey.split('_')[0] ?? '';
  const minDepositUsd = getMinDepositUsd(depositChain);
  if (parseFloat(txAmount) < minDepositUsd) {
    console.info(`[Safeheron] Deposit below minimum, not credited: ${txAmount} ${coinKey} < ${minDepositUsd} USD txKey=${txKey}`);
    return c.json({ code: '200', message: 'SUCCESS' });
  }

  // 写入 D1（幂等：已存在则更新状态）
  if (env.D1_SAFEHERON_DATABASE) {
    const db = (await import('drizzle-orm/d1')).drizzle(env.D1_SAFEHERON_DATABASE, {
      schema: await import('../../database/safeheron-schema'),
    });
    const schema = await import('../../database/safeheron-schema');
    const { eq } = await import('drizzle-orm');

    const existing = await db
      .select()
      .from(schema.safeheronTransactions)
      .where(eq(schema.safeheronTransactions.txKey, txKey))
      .limit(1);

    if (existing.length === 0) {
      await db.insert(schema.safeheronTransactions).values({
        txKey,
        safeheronTxId: txKey,
        walletId: destinationAccountKey,
        walletType: 'user',
        fromAddress: '',
        toAddress: event.destinationAddress ?? (payload as any).eventDetail?.destinationAddress ?? '',
        amount: txAmount,
        coin: coinKey,
        chainType: coinKey.split('_')[0] ?? '',
        status: 'success',
        txHash: txHash ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).onConflictDoNothing();
    } else if (existing[0]?.status !== 'success') {
      // 永不回滚：只能从非终态更新到 success
      await db
        .update(schema.safeheronTransactions)
        .set({ status: 'success', txHash: txHash ?? null, updatedAt: new Date() })
        .where(eq(schema.safeheronTransactions.txKey, txKey));
    }
  }

  // 触发自动归集：用户充值 Vault → 平台热钱包
  // coinKey 格式：CHAIN_TOKEN (e.g. TRON_USDT, ETH_USDC, SOL_USDC)
  const [chainRaw, tokenRaw] = coinKey.split('_');
  const chainMap: Record<string, string> = {
    TRON: 'tron', ETH: 'ethereum', SOL: 'solana', BSC: 'bsc', ARBITRUM: 'arbitrum',
  };
  const fromChain = chainMap[chainRaw?.toUpperCase() ?? ''];
  const fromToken = tokenRaw?.toUpperCase() ?? '';
  const destinationAddress = event.destinationAddress ?? (payload as any).eventDetail?.destinationAddress ?? '';

  if (fromChain && fromToken && destinationAccountKey && destinationAddress) {
    // 异步触发，不阻塞 webhook 响应（Safeheron 要求快速响应）
    const sweepPromise = handleDeposit(env, {
      userId: destinationAccountKey,
      fromChain: fromChain as any,
      fromToken,
      amount: txAmount,
      txHash: txHash ?? txKey,
      fromAddress: destinationAddress,
      toAddress: destinationAddress,
      preferredRoute: 'direct',
    }).then((result) => {
      console.info(`[Safeheron] Auto sweep ${result.status}: ${txAmount} ${coinKey} from ${destinationAccountKey}, route=${result.route}`);
    }).catch((err) => {
      console.error(`[Safeheron] Auto sweep failed for txKey=${txKey}:`, err);
    });

    // 在 Cloudflare Workers 中用 waitUntil 保证异步任务完成
    c.executionCtx?.waitUntil(sweepPromise);
  } else {
    console.warn(`[Safeheron] Cannot determine sweep route: coinKey=${coinKey} destinationAccountKey=${destinationAccountKey}`);
  }

  console.info(`[Safeheron] Deposit received: ${txAmount} ${coinKey} to ${destinationAccountKey} txKey=${txKey}`);
  return c.json({ code: '200', message: 'SUCCESS' });
});
//
// 官方规范：审批决定必须通过 HTTP 响应体直接返回，不调用单独 API
// ─────────────────────────────────────────────────────────────────────────────
app.post('/cosigner', async (c) => {
  const env = c.env;
  const request = await c.req.json<CosignerV3Request>();
  console.log('[Cosigner DEBUG] inbound:', JSON.stringify({ bizContent: request.bizContent, timestamp: (request as any).timestamp, version: (request as any).version, sig: (request as any).sig?.slice(0, 24) + '...', keys: Object.keys(request) }));

  // 1. 验签（RSA-PSS-SHA256）+ 解码 bizContent（Base64(JSON)，非 AES 加密）
  const client = createSafeheronClient(env);
  const { valid, bizContent } = await client.verifyCosignerCallback(request);
  console.log('[Cosigner DEBUG] inbound verify valid =', valid);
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
  console.log('[Cosigner DEBUG] response:', JSON.stringify({ ...response, sig: response.sig?.slice(0, 24) + '...' }));
  return c.json(response);
});

// 临时诊断：导出回调签名私钥对应的公钥 SHA256，用于核对与控制台配置是否一致
app.get('/_debug/callback-key', async (c) => {
  const env = c.env as any;
  const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!env.ADMIN_API_KEY || provided !== env.ADMIN_API_KEY) return c.json({ error: 'Unauthorized' }, 401);
  async function pubInfo(pem?: string) {
    if (!pem) return null;
    try {
      const b64 = pem.replace(/-----BEGIN[\s\S]*?-----/, '').replace(/-----END[\s\S]*?-----/, '').replace(/\s+/g, '');
      const der = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const priv = await crypto.subtle.importKey('pkcs8', der.buffer, { name: 'RSA-PSS', hash: 'SHA-256' }, true, ['sign']);
      const jwk = await crypto.subtle.exportKey('jwk', priv) as JsonWebKey;
      const pub = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, { name: 'RSA-PSS', hash: 'SHA-256' }, true, ['verify']);
      const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pub));
      let bin = ''; spki.forEach((b) => (bin += String.fromCharCode(b)));
      const b64spki = btoa(bin);
      const pemOut = `-----BEGIN PUBLIC KEY-----\n${b64spki.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;
      const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
      return { shaPemNl: await sha(pemOut), shaPemNoNl: await sha(pemOut.replace(/\n$/, '')), head: b64spki.slice(0, 40) };
    } catch (e: any) { return { error: e.message }; }
  }
  return c.json({
    callbackKey: await pubInfo(env.SAFEHERON_CALLBACK_PRIVATE_KEY),
    rsaKey: await pubInfo(env.SAFEHERON_RSA_PRIVATE_KEY),
    target: 'e2ea5e3517b3c1041aa4ab39369711c6a3094c09a8ff77385061eaa07ade150f',
  });
});

export default app;
