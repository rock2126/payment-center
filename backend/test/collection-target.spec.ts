import { describe, expect, it } from 'vitest';
import type { Env } from '../src/index';
import { resolveCollectionTarget } from '../src/utils/collection-target';

const env: Env = {
  LB_LD_SOL_ADDRESS: 'sol-env-target',
  LB_LD_EVM_ADDRESS: 'evm-target',
  LB_LD_TRON_ADDRESS: 'tron-target',
};

describe('collection target contract', () => {
  it('uses the same SOL platform-wallet override as the collection executor', () => {
    expect(resolveCollectionTarget(env, 'SOL', 'sol-platform-target')).toEqual({
      name: 'Safeheron 归集钱包（Solana）',
      address: 'sol-platform-target',
      mutable: false,
      source: 'platform_wallets',
    });
  });

  it('falls back to trusted environment targets and normalizes chain aliases', () => {
    expect(resolveCollectionTarget(env, 'SOLANA')).toMatchObject({ address: 'sol-env-target', source: 'environment' });
    expect(resolveCollectionTarget(env, 'BSC_BNB')).toMatchObject({ address: 'evm-target', source: 'environment' });
    expect(resolveCollectionTarget(env, 'TRON')).toMatchObject({ address: 'tron-target', source: 'environment' });
  });

  it('returns a visible null target instead of inventing an address', () => {
    expect(resolveCollectionTarget({} as Env, 'ETH')).toMatchObject({
      address: null,
      mutable: false,
      source: 'environment',
    });
  });
});
