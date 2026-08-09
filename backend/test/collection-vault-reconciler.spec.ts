import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getNewSolanaTokenTransfers, checkSol, sendLarkAlert } = vi.hoisted(() => ({
  getNewSolanaTokenTransfers: vi.fn(),
  checkSol: vi.fn(),
  sendLarkAlert: vi.fn(),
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

vi.mock('../src/cron/collection-receipt-reconciler', () => ({
  checkEvm: vi.fn(),
  checkSol,
  checkTron: vi.fn(),
}));

vi.mock('../src/services/hot-wallet-monitor', () => ({ sendLarkAlert }));

import { backfillMissingCollection, scanSolVaultInflows } from '../src/cron/collection-vault-reconciler';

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
      stateStore: kv,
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
      stateStore: kv,
    } as any, vaultAddress);

    expect(result.cursorUpdates).toEqual([]);
    expect(kv.put).not.toHaveBeenCalled();
  });
});

describe('collection vault reconciliation ledger atomicity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    checkSol.mockResolvedValue({ gasFee: '10000', blockTimeMs: 1_786_090_226_000 });
    sendLarkAlert.mockResolvedValue(undefined);
  });

  function createDb(batch: ReturnType<typeof vi.fn>) {
    const selectQuery: any = {
      from: vi.fn(() => selectQuery),
      where: vi.fn(() => selectQuery),
      limit: vi.fn(() => selectQuery),
      all: vi.fn().mockResolvedValue([]),
    };
    return {
      select: vi.fn(() => selectQuery),
      insert: vi.fn((table) => ({
        values: vi.fn((values) => ({
          onConflictDoNothing: vi.fn(() => ({ table, values })),
        })),
      })),
      batch,
    };
  }

  it('writes task, collection, and gas rows in one D1 batch', async () => {
    const batch = vi.fn().mockResolvedValue([]);
    const db = createDb(batch);

    await backfillMissingCollection({} as any, db as any, {
      chainId: 'SOL',
      token: 'USDT',
      txHash: 'new-collection-signature',
      fromAddress: '36c9ApEjAZpX8VmQgM9edKGuV17213zMmqkFiUW15NZz',
      amountMicro: 5_600_000n,
      toWallet: 'FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh',
    });

    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toHaveLength(3);
    expect(sendLarkAlert).toHaveBeenCalledTimes(1);
  });

  it('propagates an atomic batch failure and does not announce a successful repair', async () => {
    const batch = vi.fn().mockRejectedValue(new Error('D1 batch failed'));
    const db = createDb(batch);

    await expect(backfillMissingCollection({} as any, db as any, {
      chainId: 'SOL',
      token: 'USDT',
      txHash: 'failed-collection-signature',
      fromAddress: '36c9ApEjAZpX8VmQgM9edKGuV17213zMmqkFiUW15NZz',
      amountMicro: 5_600_000n,
      toWallet: 'FtH8Zw5Jzpg9inMrMoff9GAeP58TVUPDMe2S3HoD9NPh',
    })).rejects.toThrow('D1 batch failed');

    expect(sendLarkAlert).not.toHaveBeenCalled();
  });
});
