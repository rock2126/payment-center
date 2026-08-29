import { describe, expect, it } from 'vitest';
import { isPrivySponsorshipRule, validateGasMonitorRuleConfig } from '../src/utils/gas-monitor-rule';

describe('Gas monitor rule validation', () => {
  it('reserves the Privy USD rule for the sponsorship quota endpoint', () => {
    expect(isPrivySponsorshipRule('privy-gas-sponsorship', 'usd')).toBe(true);
    expect(isPrivySponsorshipRule('catfee', 'TRX')).toBe(false);
  });

  it('accepts ordered balance thresholds', () => {
    expect(validateGasMonitorRuleConfig({
      p1Threshold: '800', p1Operator: 'lte', p1IntervalMinutes: 15,
      p2Threshold: '1500', p2Operator: 'lte', p2IntervalMinutes: 60,
      quotaAmount: null,
    })).toBeNull();
  });

  it('rejects unknown or mixed operators instead of silently treating them as lte', () => {
    expect(validateGasMonitorRuleConfig({
      p1Threshold: '800', p1Operator: 'invalid', p1IntervalMinutes: 15,
      p2Threshold: '1500', p2Operator: 'lte', p2IntervalMinutes: 60,
      quotaAmount: null,
    })).toContain('must be lte or gte_percent');
    expect(validateGasMonitorRuleConfig({
      p1Threshold: '80', p1Operator: 'gte_percent', p1IntervalMinutes: 15,
      p2Threshold: '100', p2Operator: 'lte', p2IntervalMinutes: 60,
      quotaAmount: '200',
    })).toContain('same metric operator');
  });

  it('requires a quota and P1 greater than P2 for percentage rules', () => {
    expect(validateGasMonitorRuleConfig({
      p1Threshold: '90', p1Operator: 'gte_percent', p1IntervalMinutes: 15,
      p2Threshold: '75', p2Operator: 'gte_percent', p2IntervalMinutes: 60,
      quotaAmount: null,
    })).toContain('quotaAmount must be positive');
    expect(validateGasMonitorRuleConfig({
      p1Threshold: '75', p1Operator: 'gte_percent', p1IntervalMinutes: 15,
      p2Threshold: '90', p2Operator: 'gte_percent', p2IntervalMinutes: 60,
      quotaAmount: '200',
    })).toContain('P1 > P2');
  });

  it('rejects non-positive reminder intervals', () => {
    expect(validateGasMonitorRuleConfig({
      p1Threshold: '1', p1Operator: 'lte', p1IntervalMinutes: 0,
      p2Threshold: '2', p2Operator: 'lte', p2IntervalMinutes: 60,
      quotaAmount: null,
    })).toContain('positive integers');
  });
});
