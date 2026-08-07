import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getNewSolanaTokenTransfers } = vi.hoisted(() => ({
  getNewSolanaTokenTransfers: vi.fn(),
}));

vi.mock('../src/routes/deposit-monitor', () => ({
  TOKEN_CONFIG: {
    solana: {
      USDT: { address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
    },
  },
  getNewSolanaTokenTransfers,
  getNewTronTokenTransfersMulti: vi.fn(),
}));

import { scanSolVaultInflows } from '../src/cron/collection-vault-reconciler';

describe('collection vault reconciliation cursor safety', () => {
  const vaultAddress = 'FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh';
  const cursorKey = `reconcile:vault:sol:USDT:${vaultAddress}`;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defers the Solana cursor update until the caller finishes D1 reconciliation', async () => {
    const kv = {
      get: vi.fn().mockResolvedValue('previous-signature'),
      put: vi.fn().mockResolvedValue(undefined),
    };
    getNewSolanaTokenTransfers.mockResolvedValue({
      transfers: [{
        signature: 'new-collection-signature',
        amount: 5_600_000n,
        fromAddress: '36c9ApEjAZpX8VmQgM9edKGuV17213zMmqkFiUW15NZz',
      }],
      newestSignature: 'new-collection-signature',
    });

    const result = await scanSolVaultInflows({
      ANKR_API_KEY: 'test-key',
      KV: kv,
    } as any, vaultAddress);

    expect(result.inflows.USDT).toEqual([{
      txHash: 'new-collection-signature',
      amountMicro: 5_600_000n,
      fromAddress: '36c9ApEjAZpX8VmQgM9edKGuV17213zMmqkFiUW15NZz',
    }]);
    expect(result.cursorUpdates).toEqual([{
      key: cursorKey,
      value: 'new-collection-signature',
    }]);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('does not propose a cursor write when the scan made no progress', async () => {
    const kv = {
      get: vi.fn().mockResolvedValue('current-signature'),
      put: vi.fn().mockResolvedValue(undefined),
    };
    getNewSolanaTokenTransfers.mockResolvedValue({
      transfers: [],
      newestSignature: 'current-signature',
    });

    const result = await scanSolVaultInflows({
      ANKR_API_KEY: 'test-key',
      KV: kv,
    } as any, vaultAddress);

    expect(result.cursorUpdates).toEqual([]);
    expect(kv.put).not.toHaveBeenCalled();
  });
});
