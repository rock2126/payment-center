import { describe, expect, it } from 'vitest';
import { gasAmountToUsd, type NativeGasPriceSnapshot } from '../src/utils/native-gas-price';

describe('native Gas USD conversion', () => {
  const snapshot: NativeGasPriceSnapshot = {
    pricesUsd: { ETH: '2500.125', TRX: '0.3', USDT: '1', UNKNOWN: null },
    updatedAt: Date.parse('2026-08-21T00:00:00.000Z'),
    method: 'query_time_spot',
  };

  it('uses decimal arithmetic without converting through binary floats', () => {
    expect(gasAmountToUsd('0.00012345', 'ETH', snapshot)).toBe('0.30864043');
    expect(gasAmountToUsd('10', 'TRX', snapshot, 4)).toBe('3.0000');
  });

  it('keeps stablecoin values at the requested precision', () => {
    expect(gasAmountToUsd('12.345678', 'USDT', snapshot, 6)).toBe('12.345678');
  });

  it('returns null for unavailable prices or malformed amounts', () => {
    expect(gasAmountToUsd('1', 'UNKNOWN', snapshot)).toBeNull();
    expect(gasAmountToUsd('not-a-number', 'ETH', snapshot)).toBeNull();
    expect(gasAmountToUsd(null, 'ETH', snapshot)).toBeNull();
  });
});
