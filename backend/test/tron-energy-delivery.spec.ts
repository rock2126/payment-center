import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { rentEnergyWithFallback } = vi.hoisted(() => ({
  rentEnergyWithFallback: vi.fn(),
}));

vi.mock('../src/services/energy-rental', () => ({ rentEnergyWithFallback }));

import { ensureEnergyForCollection } from '../src/services/tron-energy.service';

const ADDRESS = 'TYyfyTFTnfmokSc6f3H4wpGHGcWxbRXv9c';
const TARGET_ENERGY = 65_000;
const env = { ANKR_API_KEY: 'test-key' } as any;

function resourceResponse(energy: number): Response {
  return new Response(JSON.stringify({
    EnergyLimit: energy,
    EnergyUsed: 0,
    freeNetLimit: 600,
    freeNetUsed: 0,
  }), { status: 200 });
}

describe('ensureEnergyForCollection delivery confirmation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    rentEnergyWithFallback.mockReset();
    rentEnergyWithFallback.mockResolvedValue({
      provider: 'catfee',
      orderId: 'order-1',
      costTRX: '1.69',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits until rented energy is visible on-chain before reporting ready', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(resourceResponse(0))
      .mockResolvedValueOnce(resourceResponse(0))
      .mockResolvedValueOnce(resourceResponse(0))
      .mockResolvedValueOnce(resourceResponse(TARGET_ENERGY));
    vi.stubGlobal('fetch', fetchMock);

    const resultPromise = ensureEnergyForCollection(ADDRESS, env, TARGET_ENERGY);
    await vi.advanceTimersByTimeAsync(6_000);
    const result = await resultPromise;

    expect(result).toMatchObject({
      action: 'rented',
      energyReady: true,
      txHash: 'order-1',
      costTrxSun: '1690000',
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reports not ready when the rental order is accepted but energy never arrives', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(resourceResponse(0)));
    vi.stubGlobal('fetch', fetchMock);

    const resultPromise = ensureEnergyForCollection(ADDRESS, env, TARGET_ENERGY);
    await vi.advanceTimersByTimeAsync(12_000);
    const result = await resultPromise;

    expect(result).toMatchObject({
      action: 'rented',
      energyReady: false,
      txHash: 'order-1',
      costTrxSun: '1690000',
    });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});