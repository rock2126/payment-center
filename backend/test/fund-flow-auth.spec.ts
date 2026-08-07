import { describe, expect, it } from 'vitest';
import { isPublicFundFlowHistoryPath, resolvePrivyAccessToken } from '../src/routes/fund-flow';

describe('fund-flow history authentication bypass', () => {
  it('matches only the exact history route', () => {
    expect(isPublicFundFlowHistoryPath('/history')).toBe(true);
    expect(isPublicFundFlowHistoryPath('/api/fund-flow/history')).toBe(true);
    expect(isPublicFundFlowHistoryPath('/api/fund-flow/summary')).toBe(false);
    expect(isPublicFundFlowHistoryPath('/api/fund-flow/deposit/history')).toBe(false);
  });
});

describe('fund-flow Privy token transport', () => {
  it('accepts the frontend privy-token header alongside Basic client auth', () => {
    expect(resolvePrivyAccessToken('Basic client-credentials', 'privy-jwt')).toBe('privy-jwt');
  });

  it('prefers a standard Bearer token when both headers are present', () => {
    expect(resolvePrivyAccessToken('Bearer bearer-jwt', 'legacy-jwt')).toBe('bearer-jwt');
  });

  it('returns no token when neither supported credential is present', () => {
    expect(resolvePrivyAccessToken('Basic client-credentials', undefined)).toBeUndefined();
  });
});