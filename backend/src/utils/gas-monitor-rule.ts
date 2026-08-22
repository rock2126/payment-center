import Decimal from 'decimal.js';

export type GasRuleOperator = 'lte' | 'gte_percent';

export interface GasMonitorRuleConfig {
  p1Threshold: string | null;
  p1Operator: string;
  p1IntervalMinutes: number;
  p2Threshold: string | null;
  p2Operator: string;
  p2IntervalMinutes: number;
  quotaAmount: string | null;
}

export function isPrivySponsorshipRule(accountKey: string, coinKey: string): boolean {
  return accountKey.trim().toLowerCase() === 'privy-gas-sponsorship'
    && coinKey.trim().toUpperCase() === 'USD';
}

function decimalOrNull(value: string | null): Decimal | null {
  if (value == null || value.trim() === '') return null;
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

/** 校验已经合并默认值/历史值后的完整规则，避免无效 operator 被执行器静默当成 lte。 */
export function validateGasMonitorRuleConfig(config: GasMonitorRuleConfig): string | null {
  const allowed = new Set<GasRuleOperator>(['lte', 'gte_percent']);
  if (!allowed.has(config.p1Operator as GasRuleOperator) || !allowed.has(config.p2Operator as GasRuleOperator)) {
    return 'p1Operator and p2Operator must be lte or gte_percent';
  }
  if (config.p1Operator !== config.p2Operator) {
    return 'p1Operator and p2Operator must use the same metric operator';
  }
  if (!Number.isInteger(config.p1IntervalMinutes) || config.p1IntervalMinutes <= 0
    || !Number.isInteger(config.p2IntervalMinutes) || config.p2IntervalMinutes <= 0) {
    return 'p1IntervalMinutes and p2IntervalMinutes must be positive integers';
  }

  const p1 = decimalOrNull(config.p1Threshold);
  const p2 = decimalOrNull(config.p2Threshold);
  if (config.p1Threshold != null && p1 == null) return 'p1Threshold must be a valid decimal string or null';
  if (config.p2Threshold != null && p2 == null) return 'p2Threshold must be a valid decimal string or null';
  if (p1?.isNegative() || p2?.isNegative()) return 'thresholds must not be negative';

  if (config.p1Operator === 'gte_percent') {
    const quota = decimalOrNull(config.quotaAmount);
    if (!quota?.isPositive()) return 'quotaAmount must be positive for gte_percent rules';
    if ((p1 && (!p1.isPositive() || p1.gt(100))) || (p2 && (!p2.isPositive() || p2.gt(100)))) {
      return 'percentage thresholds must satisfy 0 < threshold <= 100';
    }
    if (p1 && p2 && !p1.gt(p2)) return 'percentage thresholds must satisfy P1 > P2';
  } else if (p1 && p2 && !p1.lt(p2)) {
    return 'balance thresholds must satisfy P1 < P2';
  }

  return null;
}
