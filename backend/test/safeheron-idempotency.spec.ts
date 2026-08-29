import { describe, expect, it, vi } from 'vitest';
import {
  assertSafeheronIdempotencyMatch,
  canRebindRejectedPolicyPlaceholder,
  SafeheronIdempotencyConflictError,
  SafeheronTransactionService,
} from '../src/services/safeheron/transaction.service';

const existing = {
  walletId: 'gas-wallet',
  toAddress: 'catfee-address',
  amount: '10.0',
  coin: 'TRX',
  chainType: 'TRON',
};

describe('Safeheron transaction idempotency identity', () => {
  it('accepts an exact retry with decimal-equivalent amount', () => {
    expect(() => assertSafeheronIdempotencyMatch('same-key', existing, {
      ...existing,
      amount: '10.000',
    })).not.toThrow();
  });

  it.each([
    { amount: '11' },
    { walletId: 'other-wallet' },
    { toAddress: 'other-target' },
    { coin: 'ETH' },
    { chainType: 'ETH' },
  ])('rejects a reused key when immutable fields change: %o', (change) => {
    expect(() => assertSafeheronIdempotencyMatch('same-key', existing, {
      ...existing,
      ...change,
    })).toThrow(SafeheronIdempotencyConflictError);
  });

  it('only permits an empty destination for legacy internal-vault rows', () => {
    const legacy = { ...existing, toAddress: '' };
    expect(() => assertSafeheronIdempotencyMatch('legacy-key', legacy, existing, {
      allowLegacyEmptyDestination: true,
    })).not.toThrow();
    expect(() => assertSafeheronIdempotencyMatch('legacy-key', legacy, existing)).toThrow();
  });

  it('only allows a source-tier rebind after an explicit unmatched-policy rejection', () => {
    const rejectedL2 = {
      ...existing,
      walletId: 'l2-wallet',
      safeheronTxId: null,
      status: 'failed',
      subStatus: 'NO_MATCHING_RULE_FOUND',
    };
    expect(canRebindRejectedPolicyPlaceholder(rejectedL2, {
      ...existing,
      walletId: 'l1-wallet',
    })).toBe(true);
    expect(canRebindRejectedPolicyPlaceholder({ ...rejectedL2, status: 'pending' }, {
      ...existing,
      walletId: 'l1-wallet',
    })).toBe(false);
    expect(canRebindRejectedPolicyPlaceholder({ ...rejectedL2, safeheronTxId: 'created-tx' }, {
      ...existing,
      walletId: 'l1-wallet',
    })).toBe(false);
  });

  it('refuses an internal Vault transfer when customerRefId cannot be persisted first', async () => {
    const post = vi.fn();
    const service = new SafeheronTransactionService({} as any, { post } as any);
    await expect(service.sweepToHotWallet({
      userAccountKey: 'source', hotWalletAccountKey: 'target', coin: 'TRX', amount: '1',
      idempotencyKey: 'sweep-1',
    })).rejects.toThrow('D1_SAFEHERON_DATABASE');
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses a whitelist transfer when customerRefId cannot be persisted first', async () => {
    const post = vi.fn();
    const service = new SafeheronTransactionService({} as any, { post } as any);
    await expect(service.transferToWhitelist({
      sourceAccountKey: 'source', destinationWhitelistKey: 'whitelist', destinationAddress: 'target',
      coin: 'TRX', chainType: 'TRON', amount: '1', note: 'test', idempotencyKey: 'whitelist-1',
    })).rejects.toThrow('D1_SAFEHERON_DATABASE');
    expect(post).not.toHaveBeenCalled();
  });
});
