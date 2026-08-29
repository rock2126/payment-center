import { describe, expect, it, vi } from 'vitest';

const post = vi.fn();

vi.mock('../src/services/safeheron/client', () => ({
  createSafeheronClient: () => ({ post }),
}));

import { SafeheronAmlService } from '../src/services/safeheron/aml.service';
import { GasServiceLookupError, SafeheronProviderError } from '../src/services/safeheron/errors';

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

  it('returns network configuration from Gas Status', async () => {
    post.mockResolvedValueOnce({
      gasBalance: [{ symbol: 'USDT', amount: '50' }],
      configuration: [{ network: 'Tron', enabled: true }],
    });
    const service = new SafeheronAmlService({} as any);
    await expect(service.getGasStatus()).resolves.toEqual({
      gasBalance: [{ symbol: 'USDT', amount: '50' }],
      configuration: [{ network: 'Tron', enabled: true }],
    });
  });

  it('queries per-transaction Gas Service records by txKey', async () => {
    post.mockResolvedValueOnce({
      txKey: 'tx-1', symbol: 'TRX', totalAmount: '3.5',
      detailList: [{ gasServiceTxKey: 'gas-1', symbol: 'TRX', amount: '3.5', balance: '96.5', status: 'SUCCESS', timestamp: '1' }],
    });
    const service = new SafeheronAmlService({} as any);
    const result = await service.getGasTransactionsByTxKey('tx-1');
    expect(result.totalAmount).toBe('3.5');
    expect(post).toHaveBeenCalledWith('/v1/gas/transactions/getByTxKey', { txKey: 'tx-1' });
  });

  it('maps a missing provider transaction to a stable non-retryable error', async () => {
    post.mockRejectedValueOnce(new SafeheronProviderError(
      'api', '/v1/gas/transactions/getByTxKey',
      '[Safeheron] API error 400: transaction does not exist', 400, undefined, false,
    ));
    const service = new SafeheronAmlService({} as any);
    await expect(service.getGasTransactionsByTxKey('missing')).rejects.toMatchObject<Partial<GasServiceLookupError>>({
      errCode: 'NOT_FOUND', httpStatus: 404, retryable: false,
    });
  });

  it('maps transport failures to a stable retryable error', async () => {
    post.mockRejectedValueOnce(new TypeError('fetch failed'));
    const service = new SafeheronAmlService({} as any);
    await expect(service.getGasTransactionsByTxKey('tx-2')).rejects.toMatchObject<Partial<GasServiceLookupError>>({
      errCode: 'PROVIDER_REQUEST_FAILED', httpStatus: 503, retryable: true,
    });
  });
});
