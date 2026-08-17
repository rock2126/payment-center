import { describe, expect, it, vi } from 'vitest';

const post = vi.fn();

vi.mock('../src/services/safeheron/client', () => ({
  createSafeheronClient: () => ({ post }),
}));

import { SafeheronAmlService } from '../src/services/safeheron/aml.service';

describe('SafeheronAmlService gas balance', () => {
  it('uses the Gas Service status endpoint for mainnet', async () => {
    post.mockResolvedValueOnce({
      gasBalance: [{ symbol: 'USDT', amount: '50' }],
    });

    const service = new SafeheronAmlService({} as any);

    await expect(service.getGasBalance()).resolves.toEqual([
      { symbol: 'USDT', amount: '50' },
    ]);
    expect(post).toHaveBeenCalledWith('/v1/gas/status', { networkMode: 'MAINNET' });
  });
});