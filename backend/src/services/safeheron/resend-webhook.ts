import type { Env } from '../../index';
import { createSafeheronClient } from './client';

const SAFEHERON_WEBHOOK_CATEGORIES = new Set(['TRANSACTION', 'MPC_SIGN', 'WEB3_SIGN']);

export async function resendSafeheronWebhook(
  env: Env,
  input: {
    txKey?: unknown;
    category?: unknown;
    startTime?: unknown;
    endTime?: unknown;
  },
): Promise<unknown> {
  const hasTimeWindow = input.startTime !== undefined || input.endTime !== undefined;
  if (hasTimeWindow) {
    if (!Number.isInteger(input.startTime) || !Number.isInteger(input.endTime)) {
      throw new TypeError('startTime and endTime must be integer millisecond timestamps');
    }
    const startTime = input.startTime as number;
    const endTime = input.endTime as number;
    if (endTime < startTime || endTime - startTime > 60 * 60 * 1000) {
      throw new TypeError('time window must be ordered and no longer than one hour');
    }

    return createSafeheronClient(env).post('/v1/webhook/resend/failed', { startTime, endTime });
  }

  const txKey = typeof input.txKey === 'string' ? input.txKey.trim() : '';
  const category = input.category === undefined ? 'TRANSACTION' : input.category;
  if (!txKey) throw new TypeError('txKey is required');
  if (typeof category !== 'string' || !SAFEHERON_WEBHOOK_CATEGORIES.has(category)) {
    throw new TypeError('category must be TRANSACTION, MPC_SIGN, or WEB3_SIGN');
  }

  return createSafeheronClient(env).post('/v1/webhook/resend', { category, txKey });
}