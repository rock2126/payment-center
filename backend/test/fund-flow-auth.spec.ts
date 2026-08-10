import { describe, expect, it } from 'vitest';
import { resolvePrivyAccessToken } from '../src/routes/fund-flow';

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

  it('returns no token when only an anonymous Authorization header is present', () => {
    expect(resolvePrivyAccessToken(undefined, undefined)).toBeUndefined();
  });
});