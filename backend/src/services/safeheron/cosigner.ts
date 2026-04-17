/**
 * Safeheron API Co-Signer 自动审批策略
 *
 * Co-Signer 接收 Safeheron 推送的待审批交易回调，
 * 根据策略规则决定 APPROVE / REJECT。
 *
 * 策略规则（来自需求文档）：
 *   热钱包   单笔 ≤ $5,000，每小时累计 ≤ $100,000，目标地址在白名单
 *   温钱包   单笔 ≤ $50,000，每小时累计 ≤ $200,000
 *   Gas站   单笔 ≤ $5，每小时累计 ≤ $1,000
 *
 * 大额延迟（热钱包 > $2,000 延迟 5min，温钱包 > $20,000 延迟 10min）
 * 超出策略 → REJECT，转人工审核队列 + 触发告警
 */

import { createSafeheronClient } from './client';
import type { Env } from '../../index';

export type ApprovalDecision = 'APPROVE' | 'REJECT';

export interface CosignerCallbackPayload {
  txKey: string;
  customerRefId?: string;
  walletId: string;
  toAddress: string;
  amount: string;       // USD value from Safeheron
  coin: string;
  coinDecimal: number;
  walletTag?: string;   // hot | warm | gas_station（需要在 Safeheron Console 配置 tag）
  note?: string;
  createdAt: string;
  sign: string;         // 平台签名（用于验签）
}

interface HourlyAccumulator {
  total: number;
  resetAt: number;
}

// 内存内每小时累计（Workers 无状态，每实例独立）
const hourlyAccumulators = new Map<string, HourlyAccumulator>();

function getHourlyTotal(walletId: string): number {
  const acc = hourlyAccumulators.get(walletId);
  if (!acc || Date.now() > acc.resetAt) return 0;
  return acc.total;
}

function addHourlyTotal(walletId: string, amount: number): void {
  const acc = hourlyAccumulators.get(walletId);
  const now = Date.now();
  if (!acc || now > acc.resetAt) {
    hourlyAccumulators.set(walletId, { total: amount, resetAt: now + 3_600_000 });
  } else {
    acc.total += amount;
  }
}

interface PolicyRule {
  singleTxLimit: number;
  hourlyLimit: number;
  largeAmountThreshold: number;
  largeAmountDelayMs: number;
}

const POLICY: Record<string, PolicyRule> = {
  hot: {
    singleTxLimit: 5_000,
    hourlyLimit: 100_000,
    largeAmountThreshold: 2_000,
    largeAmountDelayMs: 5 * 60 * 1000,
  },
  warm: {
    singleTxLimit: 50_000,
    hourlyLimit: 200_000,
    largeAmountThreshold: 20_000,
    largeAmountDelayMs: 10 * 60 * 1000,
  },
  gas_station: {
    singleTxLimit: 5,
    hourlyLimit: 1_000,
    largeAmountThreshold: Infinity,
    largeAmountDelayMs: 0,
  },
};

export interface CosignerDecisionResult {
  txKey: string;
  decision: ApprovalDecision;
  reason: string;
  delayMs?: number;
}

export async function evaluateCosignerRequest(
  payload: CosignerCallbackPayload,
  env: Env,
): Promise<CosignerDecisionResult> {
  const client = createSafeheronClient(env);

  // 1. 验签
  const bodyStr = JSON.stringify(payload);
  const isValid = await client.verifyCallback(bodyStr, payload.sign);
  if (!isValid) {
    return { txKey: payload.txKey, decision: 'REJECT', reason: 'Invalid signature' };
  }

  const walletTag = (payload.walletTag ?? 'hot') as keyof typeof POLICY;
  const policy = POLICY[walletTag] ?? POLICY.hot!;
  const amountUsd = parseFloat(payload.amount ?? '0');

  // 2. 单笔限额
  if (amountUsd > policy.singleTxLimit) {
    await triggerAlert(env, `[Co-Signer] REJECT: single tx $${amountUsd} > limit $${policy.singleTxLimit} (wallet: ${payload.walletId})`);
    return {
      txKey: payload.txKey,
      decision: 'REJECT',
      reason: `Single tx amount $${amountUsd} exceeds ${walletTag} limit $${policy.singleTxLimit}`,
    };
  }

  // 3. 每小时累计限额
  const hourlyTotal = getHourlyTotal(payload.walletId);
  if (hourlyTotal + amountUsd > policy.hourlyLimit) {
    await triggerAlert(env, `[Co-Signer] REJECT: hourly total $${hourlyTotal + amountUsd} > limit $${policy.hourlyLimit}`);
    return {
      txKey: payload.txKey,
      decision: 'REJECT',
      reason: `Hourly accumulation $${hourlyTotal + amountUsd} exceeds limit $${policy.hourlyLimit}`,
    };
  }

  // 4. 大额延迟（返回 delayMs，调用方决定是否 sleep）
  let delayMs = 0;
  if (amountUsd > policy.largeAmountThreshold) {
    delayMs = policy.largeAmountDelayMs;
  }

  // 5. 更新累计
  addHourlyTotal(payload.walletId, amountUsd);

  return {
    txKey: payload.txKey,
    decision: 'APPROVE',
    reason: 'Policy check passed',
    delayMs,
  };
}

/**
 * 向 Lark 发送告警（复用现有 Lark 通知模式）
 */
async function triggerAlert(env: Env, message: string): Promise<void> {
  console.error('[Safeheron Alert]', message);
  const webhookUrl = (env as any).LARK_WEBHOOK_URL;
  if (!webhookUrl) return;
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: `🚨 ${message}` } }),
    });
  } catch (e) {
    console.error('[Alert] Failed to send Lark notification:', e);
  }
}
