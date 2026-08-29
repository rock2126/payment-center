import { describe, expect, it } from 'vitest';
import { selectSafeheronWithdrawalTier } from '../src/routes/privy-routes';

describe('Safeheron withdrawal tier selection', () => {
  const threshold = 100_000_000n;

  it('routes by the actual net payout amount at the fee boundary', () => {
    expect(selectSafeheronWithdrawalTier(99_800_000n, threshold)).toBe('L1');
    expect(selectSafeheronWithdrawalTier(100_000_000n, threshold)).toBe('L2');
    expect(selectSafeheronWithdrawalTier(100_200_000n, threshold)).toBe('L2');
  });
});