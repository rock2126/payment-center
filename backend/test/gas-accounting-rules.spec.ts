import { describe, expect, it } from 'vitest';

import { evaluateThreshold } from '../src/services/gas-monitor';
import { compareGasUsd } from '../src/services/gas-reconciliation';

describe('Gas monitoring threshold semantics', () => {
  it('classifies lower balances into P1/P2-compatible lte thresholds', () => {
    expect(evaluateThreshold('lte', '50', 49.99, null)).toEqual({ hit: true, comparedValue: 49.99 });
    expect(evaluateThreshold('lte', '50', 50.01, null).hit).toBe(false);
  });

  it('uses the configured quota as the percentage denominator', () => {
    expect(evaluateThreshold('gte_percent', '90', 900, '1000')).toEqual({ hit: true, comparedValue: 90 });
    expect(evaluateThreshold('gte_percent', '90', 900, null).hit).toBe(false);
  });
});

describe('Gas reconciliation tolerance', () => {
  it('matches within the larger of $0.10 or 5%', () => {
    expect(compareGasUsd('1.00', '0.91').status).toBe('matched');
    expect(compareGasUsd('100.00', '95.00').status).toBe('matched');
  });

  it('flags differences outside the tolerance and preserves the signed difference', () => {
    expect(compareGasUsd('100.00', '94.99')).toEqual({
      status: 'mismatch',
      differenceUsd: '5.01000000',
      toleranceUsd: '5.00000000',
    });
  });
});
