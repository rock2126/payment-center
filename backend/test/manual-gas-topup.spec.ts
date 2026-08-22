import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gasPost: vi.fn(),
  transferToWhitelist: vi.fn(),
  sweepToHotWallet: vi.fn(),
  insertValues: vi.fn(),
}));

vi.mock('../src/services/safeheron/client', () => ({
  createSafeheronClient: () => ({ post: mocks.gasPost }),
  createSafeheronGasClient: () => ({ post: mocks.gasPost }),
}));

vi.mock('../src/services/safeheron/transaction.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/safeheron/transaction.service')>();
  return {
    ...actual,
    createTransactionService: () => ({ transferToWhitelist: mocks.transferToWhitelist, sweepToHotWallet: mocks.sweepToHotWallet }),
    createGasTransactionService: () => ({ transferToWhitelist: mocks.transferToWhitelist, sweepToHotWallet: mocks.sweepToHotWallet }),
  };
});

vi.mock('drizzle-orm/d1', () => ({
  drizzle: () => ({ insert: () => ({ values: mocks.insertValues }) }),
}));

vi.mock('../src/cron/wallet-monitor', () => ({
  getEvmBalance: vi.fn(),
  getSolBalance: vi.fn(),
  getTrxBalance: vi.fn(),
  resolveTestMonitoringWebhook: vi.fn(),
  sendLarkTable: vi.fn(),
}));

import { GasTopUpError, manuallyTopUpGasWallet } from '../src/services/safeheron/gas-wallet.service';
import { SafeheronIdempotencyConflictError } from '../src/services/safeheron/transaction.service';

const env = {
  NODE_ENV: 'test',
  SAFEHERON_GAS_API_KEY: 'gas-api-key',
  SAFEHERON_GAS_RSA_PRIVATE_KEY: 'rsa-key',
  SAFEHERON_GAS_PLATFORM_PUBLIC_KEY: 'platform-key',
  SAFEHERON_GAS_ACCOUNT_KEY: 'gas-account',
  SAFEHERON_TRON_ACTIVATE_WALLET_ID: 'activation-account',
  SAFEHERON_TRON_ACTIVATE_WALLET_ADDRESS: 'activation-address',
  CATFEE_RECHARGE_ADDRESS: 'catfee-address',
  CATFEE_RECHARGE_WHITELIST_KEY: 'catfee-whitelist',
  D1_SAFEHERON_DATABASE: {} as any,
} as any;

describe('manual Gas top-up audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.gasPost.mockImplementation((path: string) => {
      if (path === '/v1/account/coin/list') return Promise.resolve([{ coinKey: 'TRX', availableBalance: '100' }]);
      if (path === '/v1/whitelist/one') return Promise.resolve({ whitelistStatus: 'APPROVED', address: env.CATFEE_RECHARGE_ADDRESS });
      return Promise.resolve({ addressValid: true, amlValid: true, contract: false });
    });
    mocks.transferToWhitelist.mockResolvedValue({ txKey: 'catfee-tx', txHash: 'catfee-hash' });
    mocks.sweepToHotWallet.mockResolvedValue({ txKey: 'activation-tx', txHash: 'activation-hash' });
    mocks.insertValues.mockResolvedValue(undefined);
  });

  it('stores the token-derived operator for an Activation Vault top-up', async () => {
    const result = await manuallyTopUpGasWallet(env, {
      target: 'activation',
      coinKey: 'TRX',
      amount: '10',
      operator: 'alice',
      idempotencyKey: 'gas-manual:test-1',
    });

    expect(result).toMatchObject({ method: 'manual-vault', txKey: 'activation-tx' });
    expect(mocks.sweepToHotWallet).toHaveBeenCalledWith(expect.objectContaining({
      userAccountKey: 'gas-account',
      hotWalletAccountKey: 'activation-account',
      idempotencyKey: 'gas-manual:test-1',
    }));
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      operator: 'alice',
      method: 'manual-vault',
      idempotencyKey: 'gas-manual:test-1',
    }));
  });

  it('never uses a body-supplied operator in the audit record', async () => {
    const body = { operator: 'mallory' };
    await manuallyTopUpGasWallet(env, {
      target: 'catfee',
      coinKey: 'TRX',
      amount: '5',
      operator: 'alice',
      idempotencyKey: 'gas-manual:test-2',
      note: JSON.stringify(body),
    });

    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({ operator: 'alice' }));
    expect(mocks.insertValues.mock.calls[0][0].operator).not.toBe(body.operator);
  });

  it('returns a stable error code for an invalid amount', async () => {
    await expect(manuallyTopUpGasWallet(env, {
      target: 'activation', coinKey: 'TRX', amount: 'NaN', operator: 'alice', idempotencyKey: 'gas-manual:bad',
    })).rejects.toMatchObject<Partial<GasTopUpError>>({ errCode: 'INVALID_AMOUNT', httpStatus: 400, retryable: false });
    expect(mocks.sweepToHotWallet).not.toHaveBeenCalled();
  });

  it('returns a stable non-retryable error when the source balance is insufficient', async () => {
    mocks.gasPost.mockImplementation((path: string) => path === '/v1/account/coin/list'
      ? Promise.resolve([{ coinKey: 'TRX', availableBalance: '1' }])
      : Promise.resolve({ addressValid: true, amlValid: true, contract: false }));
    await expect(manuallyTopUpGasWallet(env, {
      target: 'activation', coinKey: 'TRX', amount: '2', operator: 'alice', idempotencyKey: 'gas-manual:low',
    })).rejects.toMatchObject<Partial<GasTopUpError>>({
      errCode: 'INSUFFICIENT_BALANCE', httpStatus: 409, retryable: false,
      data: { availableBalance: '1', requestedAmount: '2', currency: 'TRX' },
    });
  });

  it('returns 409 when an idempotency key is reused with different transfer parameters', async () => {
    mocks.sweepToHotWallet.mockRejectedValueOnce(new SafeheronIdempotencyConflictError('gas-manual:reused'));
    await expect(manuallyTopUpGasWallet(env, {
      target: 'activation', coinKey: 'TRX', amount: '2', operator: 'alice', idempotencyKey: 'gas-manual:reused',
    })).rejects.toMatchObject<Partial<GasTopUpError>>({ errCode: 'IDEMPOTENCY_CONFLICT', httpStatus: 409, retryable: false });
  });
});
