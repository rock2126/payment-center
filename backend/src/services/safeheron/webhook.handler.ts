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
 *   - 时效 + 重放：client.verifyAndDecryptWebhook 校验 timestamp 容差（默认 ±5min），
 *     本文件再按 sig 摘要做「处理前原子占位、失败释放」的重放拦截 —— 仅靠 txKey 幂等不够：
 *     D1 交易行是幂等的，但 handleDeposit()（金库→热钱包归集）会被重放二次触发。
 *
 * Co-Signer V3 回调：
 *   - bizContent = Base64(JSON({approvalId, type, detail}))，非 AES 加密
 *   - 审批决定通过 HTTP 响应体直接返回（不调用单独 API），且响应时间戳须在 Co-Signer 系统时间 ±5s 内
 *   - 同一 approvalId 会被反复回调（Co-Signer 重试）→ 决定按 approvalId 落库复用，不重复评估/不重复占额度
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, inArray } from 'drizzle-orm';
import { createSafeheronClient, SafeheronClient, type SafeheronWebhookBody, type CosignerV3Request } from './client';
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
  BROADCASTING: 'broadcasting',   // 已广播、0 确认（还在内存池）
  CONFIRMING: 'confirming',       // 已上链、≥1 确认，等更多确认
  COMPLETED: 'success',
  CANCELLED: 'failed',
  FAILED: 'failed',
  REJECTED: 'rejected',
};

// ─────────────────────────────────────────────────────────────────────────────
// 重放占位（safeheron_callback_seen，见 client.ts）
//
// claim → 处理 → mark(processed)；处理抛错则 release，让 Safeheron 的重试
// （排期 30s→1m→5m→1h→12h→24h）还能重新进业务，不会把一笔入金永久丢掉。
// ─────────────────────────────────────────────────────────────────────────────

/** 处理完成标记（release 只删 decision IS NULL 的占位行，不会误删已完成的） */
const PROCESSED = 'processed';
/** 占位接管窗口：上一次占位后进程崩溃未释放，超过该时长允许后续重试接手 */
const CLAIM_TAKEOVER_MS = 120_000;

type ClaimOutcome =
  | { proceed: true }
  | { proceed: false; duplicate: boolean; detail: string };

async function claimWebhookDelivery(
  client: SafeheronClient,
  sigDigest: string | undefined,
  kind: string,
  ref?: string | null,
): Promise<ClaimOutcome> {
  if (!sigDigest) {
    return { proceed: false, duplicate: false, detail: 'missing sig digest' };
  }
  try {
    const { claimed, existing } = await client.claimCallbackSig(sigDigest, kind, ref ?? null);
    if (claimed) return { proceed: true };
    if (existing?.decision === PROCESSED) {
      return { proceed: false, duplicate: true, detail: 'already processed' };
    }
    // decision 为空 = 有人正在处理（或上次处理崩了）。超过接管窗口才允许重试接手。
    if (existing && Date.now() - existing.seenAt > CLAIM_TAKEOVER_MS) {
      console.warn(`[Safeheron] 回调占位已陈旧(${Date.now() - existing.seenAt}ms)，本次重试接手处理 kind=${kind}`);
      return { proceed: true };
    }
    return { proceed: false, duplicate: true, detail: 'in-flight duplicate' };
  } catch (e: any) {
    // D1 不可用 → fail-closed：不处理、要求重试，绝不"当作没重放"直接进业务
    return { proceed: false, duplicate: false, detail: `replay store unavailable: ${e?.message ?? e}` };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/transaction  — 交易状态回调（AES-256-GCM 加密）
// ─────────────────────────────────────────────────────────────────────────────
app.post('/transaction', async (c) => {
  const env = c.env;
  const body = await c.req.json<SafeheronWebhookBody>();

  // 1. 验签 + 解密 webhook body（含 timestamp 时效校验）
  const client = createSafeheronClient(env);
  const { valid, payload, sigDigest, reason } = await client.verifyAndDecryptWebhook(body);
  if (!valid || !payload) {
    console.error(`[Safeheron] Transaction webhook verification/decryption failed (${reason ?? 'unknown'}); requesting retry`);
    return c.json({ code: '400', message: 'INVALID_SIGNATURE' }, 400);
  }

  // 1.5 重放拦截：同一份签名体只允许进业务一次
  const claim = await claimWebhookDelivery(client, sigDigest, 'webhook:transaction');
  if (!claim.proceed) {
    if (claim.duplicate) {
      // 已处理/正在处理 → 返回 200，避免 Safeheron 反复重试；业务侧不再重复执行
      console.warn(`[Safeheron] Transaction webhook replay ignored (${claim.detail})`);
      return c.json({ code: '200', message: 'SUCCESS' });
    }
    console.error(`[Safeheron] Transaction webhook 重放校验不可用，要求重试: ${claim.detail}`);
    return c.json({ code: '500', message: 'REPLAY_GUARD_UNAVAILABLE' }, 500);
  }

  try {
    const response = await processTransactionEvent(c, env, payload);
    await client.markCallbackSeen(sigDigest!, 'webhook:transaction', null, PROCESSED);
    return response;
  } catch (e: any) {
    await client.releaseCallbackSig(sigDigest!);
    console.error('[Safeheron] Transaction webhook 处理失败，已释放重放占位，等待 Safeheron 重试:', e);
    return c.json({ code: '500', message: 'PROCESSING_FAILED' }, 500);
  }
});

async function processTransactionEvent(c: any, env: Env, payload: unknown): Promise<Response> {
  // 2. 解析解密后的 bizContent
  type EventDetail = {
    txKey?: string;
    txHash?: string;
    transactionStatus?: string;
    /** 失败原因原文，如「交易失败，请先配置交易策略」。Safeheron 一直在回调里给，
     *  我们直到 2026-07-26 才开始接——在那之前库里只有一个光秃秃的 status='failed'，
     *  排查得去控制台一笔笔点开看。 */
    transactionSubStatus?: string;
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
  const subStatus = detail.transactionSubStatus?.trim() || undefined;
  let internalStatus = STATUS_MAP[safeheronStatus] ?? 'processing';

  // ⚡ MUSD 发放加速：交易一旦【上链】(CONFIRMING，≥1 确认) 且拿到 txHash，就按 success 处理。
  // 提现 withdraw:* 不参与：CONFIRMING 不是 Safeheron 终态，用户余额扣减与 Java confirmed
  // 回调必须等待 COMPLETED；否则后续 FAILED 会遇到终态保护而无法回滚已扣余额。
  // CONFIRMING 走的是我们本来就在收的 TRANSACTION_STATUS_CHANGED，无需控制台任何配置。
  // TRANSACTION_CUSTOMIZED_CONFIRMING（控制台自定义确认数，如 6）如配置了会更早/并存，一并接受。
  // 仅 MUSD 发放（musdissue_ 前缀）+ 已带 txHash 生效，不影响其他场景。
  // 之后真正 COMPLETED 被终态保护 no-op（见下方 TERMINAL_STATUSES 判断）。
  const accelerable = txKey.startsWith('musdissue_') && !!txHash;

  if (accelerable
      && (safeheronStatus === 'CONFIRMING' || event.eventType === 'TRANSACTION_CUSTOMIZED_CONFIRMING')) {
    console.log(`[Safeheron] 交易已上链提前终态: txKey=${txKey} txHash=${txHash} (safeheronStatus=${safeheronStatus} eventType=${event.eventType})`);
    internalStatus = 'success';
  } else if (accelerable && safeheronStatus === 'BROADCASTING') {
    // ⚡⚡ 再往前抢一步：BROADCASTING 这条回调里已经带了 txHash，别把它当中间态丢掉——
    // 直接拿 hash 问链，落块了就当场上账。**链上说了算**，比等 Safeheron 自己改口可靠。
    //
    // 2026-07-26 生产实测（一笔 5.2 USDT 入金，MUSD 发放 tx=3gbGdtd5V6…）：
    //   14:28.0  交易进 Solana 区块（blockTime 实测值）
    //   14:29.3  Safeheron 推 BROADCASTING —— 落块后仅 1.3s，本分支在这里就能确认
    //   14:35.8  fast-tasks 轮询查 Safeheron API 才看到 success（晚 6.5s）
    //   14:50.4  Safeheron 才推 CONFIRMING（晚 21s，比它自己的 API 还慢）
    // 即 Safeheron 的 webhook 流滞后于它自己的 API，而链上事实比两者都早。
    // 用 isSolanaSignatureConfirmed 而不是 checkSol：
    //   1. getSignatureStatuses 比 getTransaction 轻（Ankr credits 更少）；
    //   2. 它显式判 confirmationStatus ∈ {confirmed, finalized}，**不依赖 RPC 默认 commitment**。
    //      这点是关键：getTransaction 默认 finalized（~32 slot / ~13s），若走那条，14:29 这一刻
    //      根本查不到、要等到 ~14:41，比轮询的 14:35 还晚 —— 优化会变负优化；
    //   3. 内建 3s 超时 + 全程 try/catch，任何异常都返回 false，绝不会把 webhook 拖挂。
    // 返回 false 的三种情况（尚未确认 / 链上执行失败 / RPC 不可用）在这里的处置完全一致：
    // 什么都不做，维持 broadcasting，交给原有的 fast-tasks 轮询与 CONFIRMING 回调兜底。
    // 尤其是「链上执行失败」不在这里翻 failed —— 出金失败会触发 MUSD 自动退回等资金动作，
    // 不能靠一次 RPC 读就启动退款链路。
    const isSolana = String(detail.coinKey ?? '').includes('SOLANA');
    if (!isSolana) {
      // EVM/TRON 回执口径不同（见 collection-receipt-reconciler 的 checkEvm/checkTron），暂不覆盖。
      // 打一行日志，免得这个优化哪天悄悄失效了没人发现。
      console.log(`[Safeheron] BROADCASTING 跳过链上探测（非 Solana）: txKey=${txKey} coinKey=${detail.coinKey ?? 'n/a'}`);
    } else {
      const { isSolanaSignatureConfirmed } = await import('./transaction.service');
      if (await isSolanaSignatureConfirmed(env, txHash!)) {
        console.log(`[Safeheron] BROADCASTING 链上已确认，提前上账: txKey=${txKey} txHash=${txHash}`);
        internalStatus = 'success';
      }
    }
  }

  if (!txKey) {
    // 安全事件（NO_MATCHING_TRANSACTION_POLICY / ILLEGAL_IP_REQUEST / GAS_BALANCE_WARNING / AML_KYT_ALERT）无 txKey
    const eventType = event.eventType ?? '';
    const SECURITY_EVENTS = new Set(['NO_MATCHING_TRANSACTION_POLICY', 'ILLEGAL_IP_REQUEST', 'GAS_BALANCE_WARNING', 'AML_KYT_ALERT']);
    if (SECURITY_EVENTS.has(eventType)) {
      // ⚠️ 只输出非敏感标识：payload 是【已解密的托管回调明文】（含地址/金额/内部 accountKey 等），
      // 而 utils/lark-error-alert.ts 会把 console.error 的全部参数转发给第三方 Lark 机器人，
      // 直接 JSON.stringify(payload) 等于把托管明细外发到聊天工具。
      const eventKeys = Object.keys((event.eventDetail ?? {}) as object).sort().join(',');
      console.error(`[Safeheron] Security event received: ${eventType} (status=${detail.transactionStatus ?? 'n/a'}, fields=${eventKeys || 'none'})`);
      const webhookUrl = (env as any).LARK_WEBHOOK_URL;
      if (webhookUrl) {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msg_type: 'text',
            content: { text: `🚨 [Safeheron] ${eventType} (txKey=n/a, status=${detail.transactionStatus ?? 'n/a'}) — 详情见 Worker 日志/Safeheron 控制台，敏感明文不外发` },
          }),
        }).catch(() => {});
      }
    } else {
      // 同上：不打整包明文，只打字段名帮助定位口径变化
      console.warn(`[Safeheron] Webhook missing txKey (eventType=${eventType || 'none'}, fields=${Object.keys(payload as object).sort().join(',')})`);
    }
    return c.json({ code: '200', message: 'SUCCESS' });
  }

  // MUSD 到账是延迟敏感路径：先翻 confirmed，让 Java 轮询立即可见；
  // 后续 safeheron_transactions / chain_task_log 同步都是独立的通用记账。
  if (internalStatus === 'success' && txHash && txKey.startsWith('musdissue_') && env.D1_SAFEHERON_DATABASE) {
    try {
      const mdb = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
      await mdb
        .update(schema.musdDeposits)
        .set({ status: 'confirmed', musdTxHash: txHash, confirmedAt: new Date() })
        .where(eq(schema.musdDeposits.safeheronTxKey, txKey));
      console.log(`[Safeheron] musd_deposit confirmed: txKey=${txKey} txHash=${txHash}`);
    } catch (e) {
      console.error('[Safeheron] musd_deposit confirm failed:', e);
    }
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
        .set({
          status: internalStatus,
          txHash: txHash ?? null,
          // 失败原因落库。只在有值时覆盖：Safeheron 并非每个状态都回子状态，
          // 无条件写 null 会把先前那条回调带来的原因擦掉。
          ...(subStatus ? { subStatus } : {}),
          updatedAt: new Date(),
        })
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
            await markFailed(tdb, row.taskNo, `Safeheron ${safeheronStatus}`, env);
          }
        }
      }
    } catch (e) {
      console.error('[Safeheron] chain_task_log sync failed:', e);
    }
  }

  // Safeheron 热钱包出金由 Java 调 /api/v1/withdraw 发起；该路径的用户余额与提现表
  // 不能只靠 Java 自己记。先在本地按 withdraw:{requestId} 原子完成扣款/解冻，再回调 Java。
  // 这里抛错会让外层释放 webhook replay claim，Safeheron 重试时继续补账。
  if (txKey.startsWith('withdraw:')) {
    const { reconcileSafeheronWithdrawalAccounting } = await import('../safeheron-withdrawal-accounting');
    const accountingResult = await reconcileSafeheronWithdrawalAccounting(
      env,
      txKey,
      internalStatus,
      txHash,
      subStatus ?? `Safeheron ${safeheronStatus}`,
    );
    console.log(`[Safeheron] withdrawal accounting ${txKey}: ${accountingResult}`);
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
          // 带上子状态：只报 failed 不报原因的话，收到告警的人还得去控制台一笔笔点开
          // （2026-07-26 CatFee 那次就是这么绕的）。子状态是 Safeheron 侧的枚举文案，
          // 不含地址/金额等托管明细，外发到 Lark 是安全的。
          content: { text: `🚨 [Safeheron] Transaction ${txKey} ${internalStatus} (Safeheron: ${safeheronStatus}${subStatus ? ` / ${subStatus}` : ''})` },
        }),
      }).catch(() => {});
    }
  }

  return c.json({ code: '200', message: 'SUCCESS' });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/deposit  — 充值入账检测（INFLOW 交易）
//
// 触发条件：transactionDirection === 'INFLOW' && transactionStatus === 'COMPLETED'
// 规则：
//   - 幂等处理：同一 txKey 只处理一次；同一份签名体（sig）只允许进业务一次
//   - 永不回滚状态（已 COMPLETED 不再处理 CONFIRMING）
//   - 反尘埃攻击：金额 < 最小充值阈值时忽略
// ─────────────────────────────────────────────────────────────────────────────
app.post('/deposit', async (c) => {
  const env = c.env;
  const body = await c.req.json<SafeheronWebhookBody>();

  const client = createSafeheronClient(env);
  const { valid, payload, sigDigest, reason } = await client.verifyAndDecryptWebhook(body);
  if (!valid || !payload) {
    console.warn(`[Safeheron] Deposit webhook verification/decryption failed (${reason ?? 'unknown'}); requesting retry`);
    return c.json({ code: '400', message: 'INVALID_SIGNATURE' }, 400);
  }

  // 重放拦截：入金回调重放会二次触发 handleDeposit（金库→热钱包归集），txKey 幂等拦不住
  const claim = await claimWebhookDelivery(client, sigDigest, 'webhook:deposit');
  if (!claim.proceed) {
    if (claim.duplicate) {
      console.warn(`[Safeheron] Deposit webhook replay ignored (${claim.detail})`);
      return c.json({ code: '200', message: 'SUCCESS' });
    }
    console.error(`[Safeheron] Deposit webhook 重放校验不可用，要求重试: ${claim.detail}`);
    return c.json({ code: '500', message: 'REPLAY_GUARD_UNAVAILABLE' }, 500);
  }

  try {
    const response = await processDepositEvent(c, env, payload);
    await client.markCallbackSeen(sigDigest!, 'webhook:deposit', null, PROCESSED);
    return response;
  } catch (e: any) {
    await client.releaseCallbackSig(sigDigest!);
    console.error('[Safeheron] Deposit webhook 处理失败，已释放重放占位，等待 Safeheron 重试:', e);
    return c.json({ code: '500', message: 'PROCESSING_FAILED' }, 500);
  }
});

async function processDepositEvent(c: any, env: Env, payload: unknown): Promise<Response> {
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
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhook/safeheron/cosigner — API Co-Signer V3 审批回调
//
// 官方规范：审批决定必须通过 HTTP 响应体直接返回，不调用单独 API
// ─────────────────────────────────────────────────────────────────────────────
app.post('/cosigner', async (c) => {
  const env = c.env;
  const request = await c.req.json<CosignerV3Request>();

  // 1. 验签（RSA-PSS-SHA256）+ timestamp 时效校验 + 解码 bizContent（Base64(JSON)，非 AES 加密）
  const client = createSafeheronClient(env);
  const { valid, bizContent } = await client.verifyCosignerCallback(request);
  if (!valid || !bizContent) {
    // 即使验签失败也必须返回拒绝响应，不能返回 4xx（否则 Co-Signer 会重试）
    // 安全取 approvalId：bizContent 可能是乱码（扫描器/错误调用方），解码失败按 unknown 处理，
    // 绝不能在这里再抛（否则又变成 console.error 刷屏 + 500）。
    let approvalId = 'unknown';
    try {
      if (request.bizContent) {
        approvalId = (JSON.parse(atob(request.bizContent)) as { approvalId?: string }).approvalId ?? 'unknown';
      }
    } catch { /* 乱码 bizContent，保持 unknown */ }
    const rejectResponse = await client.buildCosignerResponse(approvalId, 'REJECT');
    return c.json(rejectResponse);
  }

  const { approvalId } = bizContent;
  const seenKey = SafeheronClient.cosignerSeenKey(approvalId);

  // 2. 幂等/重放：同一 approvalId 已有决定就原样复用。
  //    Co-Signer 会对同一 approvalId 反复回调（超时重试、交易被取消后仍在轮询），
  //    重放一份被抓到的合法回调体也落在这里 —— 复用旧决定既不会重复占用小时额度，
  //    也不会把正常重试误判成非法请求（REJECT 是终态，误拒代价很高）。
  let cached: { decision: string | null } | null = null;
  try {
    cached = await client.lookupCallbackSig(seenKey);
  } catch (e: any) {
    // 决定缓存读不出来是**内部故障**，不是策略判定。给出终态 REJECT 会把一次 D1 抖动
    // 变成永久拒绝（Safeheron 侧 REJECT 是终态），所以这里返回 5xx 让 Co-Signer 重试。
    console.error(`[Safeheron] Co-Signer 决定缓存不可读，返回 5xx 让对方重试 approvalId=${approvalId}: ${e?.message ?? e}`);
    return c.json({ error: 'cosigner decision cache unavailable, please retry' }, 503);
  }
  if (cached?.decision === 'APPROVE' || cached?.decision === 'REJECT') {
    console.log(`[Safeheron] Co-Signer 复用已记录决定 approvalId=${approvalId} decision=${cached.decision}`);
    return c.json(await client.buildCosignerResponse(approvalId, cached.decision));
  }

  // 3. 策略评估
  const result = await evaluateCosignerRequest(bizContent, env);

  // 3.5 内部故障导致的 REJECT 不落库、不回终态 —— 让 Co-Signer 5s 后重试再评估一次。
  //     否则一次 D1/取价抖动就会被缓存 48h，之后所有重试都复用这个拒绝。
  if (result.transient) {
    console.error(
      `[Safeheron] Co-Signer 评估遇内部故障，不缓存决定、返回 5xx 让对方重试 ` +
      `approvalId=${approvalId} reason=${result.reason}`,
    );
    return c.json({ error: 'cosigner evaluation transiently failed, please retry' }, 503);
  }

  // 4. 决定落库；记不下来就不放行（否则重放/重试不可控）
  try {
    await client.markCallbackSeen(seenKey, 'cosigner', bizContent.type, result.decision);
  } catch (e: any) {
    console.error(`[Safeheron] Co-Signer 决定落库失败（fail-closed REJECT）approvalId=${approvalId}: ${e?.message ?? e}`);
    return c.json(await client.buildCosignerResponse(approvalId, 'REJECT'));
  }

  // 5. 大额延迟：Co-Signer V3 是同步回调，且要求响应时间戳在其系统时间 ±5s 内
  //    （references/FAQ.md "Timestamp out of range"），因此文档里的 5/10 分钟延迟在本协议下
  //    根本无法实现——睡满就必然超时、审批悬空。这里只保留一个远小于 5s 的观察窗口，
  //    真正的风控靠上面的额度闸门 + cosigner.ts 里的大额告警。
  const delayCap = parseInt(String((env as any).COSIGNER_LARGE_AMOUNT_DELAY_CAP_MS ?? ''), 10);
  const cap = Number.isFinite(delayCap) && delayCap >= 0 ? delayCap : 2_000;
  const requestedDelayMs = result.delayMs ?? 0;
  if (requestedDelayMs > 0 && cap > 0) {
    await new Promise((r) => setTimeout(r, Math.min(requestedDelayMs, cap)));
  }

  // 6. 构建并返回签名响应（RSA-PSS-SHA256）
  const response = await client.buildCosignerResponse(approvalId, result.decision);
  return c.json(response);
});

export default app;
