import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
}));

vi.mock('../src/services/safeheron/client', () => ({
  createSafeheronClient: () => ({ post: mocks.post }),
}));

import { resendSafeheronWebhook } from '../src/services/safeheron/resend-webhook';

describe('Safeheron webhook resend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resends the latest transaction webhook by default', async () => {
    mocks.post.mockResolvedValue({ result: true });

    await expect(resendSafeheronWebhook({} as any, { txKey: '  tx-123  ' }))
      .resolves.toEqual({ result: true });
    expect(mocks.post).toHaveBeenCalledWith('/v1/webhook/resend', {
      category: 'TRANSACTION',
      txKey: 'tx-123',
    });
  });

  it('forwards supported non-transaction categories', async () => {
    mocks.post.mockResolvedValue({ result: true });

    await resendSafeheronWebhook({} as any, { txKey: 'mpc-123', category: 'MPC_SIGN' });

    expect(mocks.post).toHaveBeenCalledWith('/v1/webhook/resend', {
      category: 'MPC_SIGN',
      txKey: 'mpc-123',
    });
  });

  it('rejects an empty txKey before calling Safeheron', async () => {
    await expect(resendSafeheronWebhook({} as any, { txKey: '   ' }))
      .rejects.toThrow('txKey is required');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('rejects an unsupported category before calling Safeheron', async () => {
    await expect(resendSafeheronWebhook({} as any, {
      txKey: 'tx-123',
      category: 'DEPOSIT',
    })).rejects.toThrow('category must be TRANSACTION, MPC_SIGN, or WEB3_SIGN');
    expect(mocks.post).not.toHaveBeenCalled();
  });
});