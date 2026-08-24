import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('../src/services/safeheron/client', () => ({
  createSafeheronClient: () => ({ post: mocks.post }),
}));

import { createMpcSignEd25519 } from '../src/services/safeheron/mpcsign.service';

describe('Safeheron MPC Sign customerRefId idempotency', () => {
  beforeEach(() => mocks.post.mockReset());

  it('recovers the original txKey on Safeheron 9001 instead of creating another logical payout', async () => {
    mocks.post
      .mockRejectedValueOnce(new Error('[Safeheron] API error 9001: customerRefId already exists'))
      .mockResolvedValueOnce({
        txKey: 'tx-existing-safeheron',
        transactionStatus: 'COMPLETED',
        customerRefId: 'mpc_settle4_request1',
        dataList: [{ data: '01020304', sig: 'ab'.repeat(64) }],
      });

    await expect(createMpcSignEd25519({} as any, {
      customerRefId: 'mpc_settle4_request1',
      sourceAccountKey: 'safeheron-account-1',
      dataHex: '01020304',
      note: 'settlement',
    })).resolves.toEqual({ txKey: 'tx-existing-safeheron', reused: true });
    expect(mocks.post).toHaveBeenNthCalledWith(
      1,
      '/v1/transactions/mpcsign/create',
      expect.objectContaining({ customerRefId: 'mpc_settle4_request1' }),
    );
    expect(mocks.post).toHaveBeenNthCalledWith(
      2,
      '/v1/transactions/mpcsign/one',
      { customerRefId: 'mpc_settle4_request1' },
    );
  });
});
