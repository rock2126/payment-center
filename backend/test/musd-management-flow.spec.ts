import { describe, expect, it } from 'vitest';
import type { Env } from '../src/index';
import { createCoboRoutes } from '../src/routes/privy-routes';
import {
  isMusdManagerPayoutBizType,
  isMusdManagerReclaimBizType,
  normalizeMusdManagerBizType,
} from '../src/utils/musd-management-flow';

describe('MUSD manager adjustment routing', () => {
  it('routes adjustment payout and reclaim through MUSD_MANAGER', () => {
    expect(isMusdManagerPayoutBizType('ADJUSTMENT')).toBe(true);
    expect(isMusdManagerReclaimBizType(' adjustment ')).toBe(true);
  });

  it('preserves fiat manager-wallet directions', () => {
    expect(isMusdManagerPayoutBizType('fiat_deposit')).toBe(true);
    expect(isMusdManagerReclaimBizType('fiat_withdrawal')).toBe(true);
    expect(isMusdManagerPayoutBizType('fiat_withdrawal')).toBe(false);
    expect(isMusdManagerReclaimBizType('fiat_deposit')).toBe(false);
  });

  it('does not route unrelated settlement business to MUSD_MANAGER', () => {
    expect(isMusdManagerPayoutBizType('commission')).toBe(false);
    expect(isMusdManagerReclaimBizType('trade')).toBe(false);
    expect(normalizeMusdManagerBizType(undefined)).toBe('');
  });

  it('rejects a zero positive adjustment before any payout is submitted', async () => {
    const app = createCoboRoutes();
    const response = await app.request('/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-admin' },
      body: JSON.stringify({
        tradeAccountId: '1001',
        amount: '0',
        changeType: 6,
        token: 'MUSD',
        bizType: 'adjustment',
      }),
    }, { ADMIN_API_KEY: 'test-admin' } as Env);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'amount must be a positive decimal value' });
  });

  it('fails closed when a negative adjustment cannot resolve MUSD_MANAGER', async () => {
    const app = createCoboRoutes();
    const response = await app.request('/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-admin' },
      body: JSON.stringify({
        tradeAccountId: '1001',
        fromAddress: 'user-musd-address',
        toAddress: 'untrusted-java-placeholder',
        amount: '1',
        changeType: 3,
        token: 'MUSD',
        bizType: 'adjustment',
      }),
    }, { ADMIN_API_KEY: 'test-admin' } as Env);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('MUSD_MANAGER'),
    });
  });
});
