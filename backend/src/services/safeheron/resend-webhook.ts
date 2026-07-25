import type { Env } from '../../index';
import { createSafeheronClient } from './client';

const SAFEHERON_WEBHOOK_CATEGORIES = new Set(['TRANSACTION', 'MPC_SIGN', 'WEB3_SIGN']);

export async function resendSafeheronWebhook(
  env: Env,
  input: { txKey?: unknown; category?: unknown },
): Promise<unknown> {
  const txKey = typeof input.txKey === 'string' ? input.txKey.trim() : '';
  const category = input.category === undefined ? 'TRANSACTION' : input.category;
  if (!txKey) throw new TypeError('txKey is required');
  if (typeof category !== 'string' || !SAFEHERON_WEBHOOK_CATEGORIES.has(category)) {
    throw new TypeError('category must be TRANSACTION, MPC_SIGN, or WEB3_SIGN');
  }

  return createSafeheronClient(env).post('/v1/webhook/resend', { category, txKey });
}