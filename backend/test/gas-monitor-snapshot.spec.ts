import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/index';
import {
  fetchGasMonitorExternalSnapshot,
  getGasMonitorExternalSnapshot,
  type GasMonitorSnapshotFetchers,
} from '../src/services/gas-monitor-snapshot';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeFetchers(gate: Promise<void> = Promise.resolve()): GasMonitorSnapshotFetchers {
  return {
    gasWallet: vi.fn(async (_env, accountKey) => {
      await gate;
      return accountKey
        ? [{ coinKey: 'TRX', availableBalance: '2' }]
        : [{ coinKey: 'TRX', availableBalance: '10' }];
    }),
    gasService: vi.fn(async () => {
      await gate;
      return { gasBalance: [{ symbol: 'USDT', amount: '50' }], configuration: [] };
    }),
    catfee: vi.fn(async () => {
      await gate;
      return { balanceTrx: 20, rechargeAddress: 'catfee-address' };
    }),
    tronsave: vi.fn(async () => {
      await gate;
      return { balanceSun: '30000000', balanceTrx: 30, depositAddress: 'tronsave-address' };
    }),
  };
}

const baseEnv: Env = {
  SAFEHERON_GAS_ACCOUNT_KEY: 'gas-account',
  SAFEHERON_TRON_ACTIVATE_WALLET_ID: 'activation-account',
};

describe('Gas monitor external balance snapshot', () => {
  it('starts every external source concurrently', async () => {
    const gate = deferred();
    const fetchers = makeFetchers(gate.promise);
    const pending = fetchGasMonitorExternalSnapshot(baseEnv, fetchers);

    await Promise.resolve();
    expect(fetchers.gasWallet).toHaveBeenCalledTimes(2);
    expect(fetchers.gasService).toHaveBeenCalledTimes(1);
    expect(fetchers.catfee).toHaveBeenCalledTimes(1);
    expect(fetchers.tronsave).toHaveBeenCalledTimes(1);

    gate.resolve();
    const snapshot = await pending;
    expect(snapshot.gasWallet.balances[0]?.balance).toBe('10');
    expect(snapshot.activationAccount.balances[0]?.balance).toBe('2');
    expect(snapshot.dataSources.catfee.available).toBe(true);
  });

  it('reuses a fresh D1-backed snapshot without querying providers again', async () => {
    const values = new Map<string, string>();
    const stateStore = {
      get: vi.fn(async (key: string) => values.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    };
    const env: Env = { ...baseEnv, stateStore: stateStore as never };
    const fetchers = makeFetchers();

    const first = await getGasMonitorExternalSnapshot(env, undefined, fetchers);
    expect(first.cacheStatus).toBe('miss');
    expect(fetchers.gasWallet).toHaveBeenCalledTimes(2);

    const second = await getGasMonitorExternalSnapshot(env, undefined, fetchers);
    expect(second.cacheStatus).toBe('fresh');
    expect(second.updatedAt).toBe(first.updatedAt);
    expect(fetchers.gasWallet).toHaveBeenCalledTimes(2);
  });

  it('returns a stale snapshot immediately and tracks background refresh with waitUntil', async () => {
    const values = new Map<string, string>();
    const stateStore = {
      get: vi.fn(async (key: string) => values.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    };
    const env: Env = { ...baseEnv, stateStore: stateStore as never };
    const initialFetchers = makeFetchers();
    await getGasMonitorExternalSnapshot(env, undefined, initialFetchers);

    const [cacheKey, raw] = [...values.entries()][0]!;
    const staleValue = JSON.parse(raw) as { updatedAt: number };
    staleValue.updatedAt = Date.now() - 60_000;
    values.set(cacheKey, JSON.stringify(staleValue));

    const refreshFetchers = makeFetchers();
    const backgroundTasks: Promise<unknown>[] = [];
    const background = { waitUntil: (promise: Promise<unknown>) => { backgroundTasks.push(promise); } };
    const result = await getGasMonitorExternalSnapshot(env, background, refreshFetchers);

    expect(result.cacheStatus).toBe('stale');
    expect(backgroundTasks).toHaveLength(1);
    await Promise.all(backgroundTasks);
    expect(refreshFetchers.gasWallet).toHaveBeenCalledTimes(2);
    const refreshed = JSON.parse(values.get(cacheKey)!) as { updatedAt: number };
    expect(refreshed.updatedAt).toBeGreaterThan(staleValue.updatedAt);
  });
});
