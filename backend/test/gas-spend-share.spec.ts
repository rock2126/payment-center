import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { gasSpendSharePercent } from '../src/utils/gas-spend-share';

describe('Gas spend account share', () => {
  it('calculates consumption share against the backend-owned complete denominator', () => {
    expect(gasSpendSharePercent('25', 'consumption', new Decimal('100'))).toBe('25.00');
  });

  it('excludes funding principal from consumption share', () => {
    expect(gasSpendSharePercent('25', 'funding', new Decimal('100'))).toBeNull();
  });

  it('returns null when pricing is incomplete', () => {
    expect(gasSpendSharePercent('25', 'consumption', null)).toBeNull();
  });
});
