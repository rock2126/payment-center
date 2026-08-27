import { describe, expect, it } from 'vitest';

import worker from '../../src/index';

const adminEnv = () => ({ NODE_ENV: 'test', ADMIN_API_KEY: 'admin-key' }) as any;
const ctx = () => ({ waitUntil: () => {}, passThroughOnException: () => {} }) as any;

const v44Routes: Array<[string, string]> = [
  ['GET', '/api/trade-payment/paymentApi/assets/stat'],
  ['GET', '/api/trade-payment/paymentApi/assets/stat/walletDetail'],
  ['GET', '/api/trade-payment/paymentApi/assets/stat/export'],
  ['GET', '/api/trade-payment/paymentApi/channel/assets'],
  ['GET', '/api/trade-payment/paymentApi/gas/monitor'],
  ['GET', '/api/trade-payment/paymentApi/gas/monitor/alerts'],
  ['GET', '/api/trade-payment/paymentApi/gas/monitor/alerts/export'],
  ['GET', '/api/trade-payment/paymentApi/gas/monitor/topups'],
  ['GET', '/api/trade-payment/paymentApi/gas/monitor/topups/export'],
  ['POST', '/api/trade-payment/paymentApi/gas/monitor/rule/save'],
  ['POST', '/api/trade-payment/paymentApi/gas/monitor/topup'],
  ['GET', '/api/trade-payment/paymentApi/gas/spend'],
  ['GET', '/api/trade-payment/paymentApi/gas/spend/byAccount/export'],
  ['GET', '/api/trade-payment/paymentApi/gas/spend/byDay/export'],
  ['GET', '/api/trade-payment/paymentApi/gas/sponsorship/quota'],
  ['POST', '/api/trade-payment/paymentApi/gas/sponsorship/quota'],
  ['GET', '/api/trade-payment/paymentApi/gas/service/transaction'],
  ['GET', '/api/trade-payment/paymentApi/gas/reconciliation'],
  ['GET', '/api/trade-payment/paymentApi/gas/transactionList'],
  ['GET', '/api/trade-payment/paymentApi/gas/transactionList/export'],
  ['GET', '/api/trade-payment/paymentApi/collection/pendingList'],
  ['GET', '/api/trade-payment/paymentApi/collection/pendingList/export'],
  ['GET', '/api/trade-payment/paymentApi/collection/confirmedSummary'],
  ['POST', '/api/trade-payment/paymentApi/collection/manualCollect'],
  ['GET', '/api/trade-payment/paymentApi/collection/taskList'],
  ['GET', '/api/trade-payment/paymentApi/collection/taskList/export'],
  ['POST', '/api/trade-payment/paymentApi/collection/task/run'],
  ['GET', '/api/trade-payment/paymentApi/collection/taskDetail'],
  ['GET', '/api/trade-payment/paymentApi/collection/strategy/list'],
  ['POST', '/api/trade-payment/paymentApi/collection/strategy/save'],
  ['POST', '/api/trade-payment/paymentApi/collection/strategy/update'],
  ['POST', '/api/trade-payment/paymentApi/collection/strategy/toggle'],
  ['POST', '/api/trade-payment/paymentApi/collection/strategy/run'],
  ['GET', '/api/trade-payment/paymentApi/pendingCredit/summary'],
  ['GET', '/api/trade-payment/paymentApi/pendingCredit/list'],
  ['GET', '/api/trade-payment/paymentApi/pendingCredit/export'],
  ['GET', '/api/trade-payment/paymentApi/pendingCredit/detail'],
  ['POST', '/api/trade-payment/paymentApi/gas/monitor/auto-topup/save'],
  ['POST', '/api/trade-payment/paymentApi/musd/manual-credit'],
  ['GET', '/api/trade-payment/paymentApi/assets/musd'],
  ['GET', '/api/trade-payment/paymentApi/assets/musd/transactions'],
  ['GET', '/api/trade-payment/paymentApi/assets/musd/transactions/export'],
  ['GET', '/api/trade-payment/paymentApi/assets/musd/holders'],
  ['GET', '/api/trade-payment/paymentApi/musd/taskList'],
];

describe('V4.4 paymentApi route contract', () => {
  it.each(v44Routes)('%s %s rejects a missing admin credential at the Worker gate', async (method, path) => {
    const response = await worker.fetch(new Request(`https://api.example.test${path}`, { method }), { NODE_ENV: 'test' } as any, ctx());
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('Authentication required');
  });

  it.each(v44Routes)('%s %s reaches its route-level admin gate with a supplied credential', async (method, path) => {
    const response = await worker.fetch(
      new Request(`https://api.example.test${path}`, { method, headers: { 'X-API-Key': 'wrong-key' } }),
      adminEnv(),
      ctx(),
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('invalid API key');
  });

  it('requires an operator token and idempotency key for manual top-up', async () => {
    const response = await worker.fetch(
      new Request('https://api.example.test/api/trade-payment/paymentApi/gas/monitor/topup', {
        method: 'POST',
        headers: { 'X-API-Key': 'admin-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'activation', coinKey: 'TRX', amount: '1' }),
      }),
      { ...adminEnv(), ADMIN_OPERATOR_KEYS: 'alice:alice-secret' } as any,
      ctx(),
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('操作员 token');
  });

  it('requires an operator token before a pending collection task can be claimed', async () => {
    const response = await worker.fetch(
      new Request('https://api.example.test/api/trade-payment/paymentApi/collection/task/run', {
        method: 'POST',
        headers: { 'X-API-Key': 'admin-key', 'Content-Type': 'application/json', 'X-Idempotency-Key': 'task-run-1' },
        body: JSON.stringify({ taskId: 'DCRJ-test' }),
      }),
      { ...adminEnv(), ADMIN_OPERATOR_KEYS: 'alice:alice-secret' } as any,
      ctx(),
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('操作员 token');
  });

  it('reserves the Privy USD rule for the dedicated quota endpoint', async () => {
    const response = await worker.fetch(
      new Request('https://api.example.test/api/trade-payment/paymentApi/gas/monitor/rule/save', {
        method: 'POST',
        headers: { 'X-API-Key': 'admin-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountKey: 'privy-gas-sponsorship', accountName: 'Privy Gas Sponsorship',
          provider: 'Privy', coinKey: 'USD', p1Threshold: '90', p2Threshold: '75',
        }),
      }),
      adminEnv(),
      ctx(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errCode: 'PRIVY_RULE_MANAGED_BY_QUOTA' });
  });

  it('returns a stable error contract when Gas Service txKey is missing', async () => {
    const response = await worker.fetch(
      new Request('https://api.example.test/api/trade-payment/paymentApi/gas/service/transaction', {
        headers: { 'X-API-Key': 'admin-key' },
      }),
      adminEnv(),
      ctx(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      success: false, errCode: 'INVALID_TX_KEY', retryable: false,
    });
  });

  it('documents and enforces the Gas alert status enum', async () => {
    const response = await worker.fetch(
      new Request('https://api.example.test/api/trade-payment/paymentApi/gas/monitor/alerts?status=ongoing', {
        headers: { 'X-API-Key': 'admin-key' },
      }),
      adminEnv(),
      ctx(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      errCode: 'INVALID_ALERT_STATUS',
      data: { allowedValues: ['active', 'recovered'] },
    });
  });

  it('documents and enforces the six-state Gas transaction enum', async () => {
    const response = await worker.fetch(
      new Request('https://api.example.test/api/trade-payment/paymentApi/gas/transactionList?status=success', {
        headers: { 'X-API-Key': 'admin-key' },
      }),
      adminEnv(),
      ctx(),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      errCode: 'INVALID_GAS_TRANSACTION_STATUS',
      data: { allowedValues: [
        'pending_packing', 'packing_failed', 'packing_success',
        'on_chain_confirming', 'confirmed', 'confirmation_failed',
      ] },
    });
  });

  it('rejects auto-topup settings for accountKey other than catfee or tronsave', async () => {
    const response = await worker.fetch(
      new Request('https://api.example.test/api/trade-payment/paymentApi/gas/monitor/auto-topup/save', {
        method: 'POST',
        headers: { 'X-API-Key': 'admin-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountKey: 'activation', coinKey: 'TRX', autoTopupEnabled: true }),
      }),
      adminEnv(),
      ctx(),
    );
    const body = await response.json() as { success: boolean; msg: string };
    expect(body.success).toBe(false);
    expect(body.msg).toContain("accountKey must be 'catfee' or 'tronsave'");
  });
});
