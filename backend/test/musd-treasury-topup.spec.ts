import { describe, expect, it } from 'vitest';
import {
  buildMusdTopupCustomerRef,
  calculateMusdTopupAmount,
  isMusdTreasuryTargetType,
  isValidSolanaAddress,
  loadMusdTreasuryTopupRules,
  validateMusdTopupRule,
} from '../src/services/musd-treasury-topup';

describe('MUSD Treasury auto top-up rules', () => {
  it('supports exactly the four MUSD business wallets', () => {
    expect(['musd_manager', 'musd_ld', 'musd_agent', 'musd_activity'].every(isMusdTreasuryTargetType)).toBe(true);
    expect(isMusdTreasuryTargetType('musd_treasury')).toBe(false);
    expect(isMusdTreasuryTargetType('external_wallet')).toBe(false);
  });

  it('validates the display address as a canonical Solana public key', () => {
    expect(isValidSolanaAddress('9SkJZ8dDaarerjPEn6WibD6SckSZjV25KzRvvF5DH2uY')).toBe(true);
    expect(isValidSolanaAddress('not-a-solana-address')).toBe(false);
  });

  it('includes the Treasury source in customerRefId derivation', async () => {
    const first = await buildMusdTopupCustomerRef('treasury-a', 'musd_manager', 123);
    const retry = await buildMusdTopupCustomerRef('treasury-a', 'musd_manager', 123);
    const migratedSource = await buildMusdTopupCustomerRef('treasury-b', 'musd_manager', 123);
    expect(retry).toBe(first);
    expect(migratedSource).not.toBe(first);
  });

  it('defaults every target to a disabled 10,000 MUSD rule when D1 is unavailable', async () => {
    const rules = await loadMusdTreasuryTopupRules({} as any);
    expect(rules).toHaveLength(4);
    expect(rules).toEqual(expect.arrayContaining([
      expect.objectContaining({ walletType: 'musd_manager', enabled: false, threshold: '10000', targetBalance: '10000', maxOnce: '10000' }),
      expect.objectContaining({ walletType: 'musd_agent', enabled: false, threshold: '10000', targetBalance: '10000', maxOnce: '10000' }),
    ]));
  });

  it('tops up only after balance falls below the threshold', () => {
    expect(calculateMusdTopupAmount('10000', '10000', '10000', '10000')).toBe('0');
    expect(calculateMusdTopupAmount('9999.25', '10000', '10000', '10000')).toBe('0.75');
  });

  it('tops up to a higher target and applies the per-run cap using decimals', () => {
    expect(calculateMusdTopupAmount('9000', '10000', '15000', '2000')).toBe('2000');
    expect(calculateMusdTopupAmount('9999.999999', '10000', '10000', '10000')).toBe('0.000001');
  });

  it('rejects unsafe or inconsistent rule values', () => {
    expect(() => validateMusdTopupRule({
      walletType: 'musd_ld', enabled: true, threshold: '10000', targetBalance: '9999', maxOnce: '10000',
    })).toThrow('targetBalance');
    expect(() => validateMusdTopupRule({
      walletType: 'musd_agent', enabled: true, threshold: '0', targetBalance: '10000', maxOnce: '10000',
    })).toThrow('threshold');
  });
});
