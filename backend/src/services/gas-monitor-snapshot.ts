import type { Env } from '../index';
import { getAccountBalance as getCatFeeAccountBalance } from './catfee-energy-rental';
import { getTronSaveAccountBalance } from './tron-energy-rental';
import { createAmlService } from './safeheron/aml.service';
import { getGasWalletBalances, resolveGasWalletAccountKey } from './safeheron/gas-wallet.service';

const CACHE_KEY = 'gas:monitor:external-balance-snapshot:v1';
export const GAS_MONITOR_SNAPSHOT_FRESH_MS = 30_000;
const GAS_MONITOR_SNAPSHOT_RETENTION_SECONDS = 300;
export const GAS_MONITOR_SOURCE_TIMEOUT_MS = 1_800;

export type GasMonitorSnapshotCacheStatus = 'fresh' | 'stale' | 'miss';

export interface GasMonitorBalanceItem {
  coinKey?: string;
  symbol?: string;
  balance?: string;
  amount?: string;
  frozenBalance?: string;
}

export interface GasMonitorExternalSnapshot {
  gasWallet: {
    accountKey: string | null;
    balances: GasMonitorBalanceItem[];
    error: string | null;
  };
  gasService: {
    balances: GasMonitorBalanceItem[];
    configuration: Array<{ network: string; enabled: boolean }>;
    error: string | null;
  };
  catfee: {
    balanceTrx: number | null;
    rechargeAddress: string | null;
    error: string | null;
  };
  tronSaveAccount: {
    account: 'tronsave';
    provider: 'TronSave';
    balances: GasMonitorBalanceItem[];
    rechargeAddress: string | null;
    error: string | null;
  };
  activationAccount: {
    account: 'safeheron_activation_gas_wallet';
    provider: 'Safeheron';
    balances: GasMonitorBalanceItem[];
    error: string | null;
  };
  dataSources: {
    safeheronGasWallet: { available: boolean; error: string | null };
    safeheronGasService: { available: boolean; error: string | null };
    catfee: { available: boolean; error: string | null };
    tronsave: { available: boolean; error: string | null };
  };
  updatedAt: number;
}

export interface GasMonitorSnapshotResult extends GasMonitorExternalSnapshot {
  cacheStatus: GasMonitorSnapshotCacheStatus;
}

export interface GasMonitorSnapshotFetchers {
  gasWallet(env: Env, accountKey: string | undefined, signal: AbortSignal): ReturnType<typeof getGasWalletBalances>;
  gasService(env: Env, signal: AbortSignal): ReturnType<ReturnType<typeof createAmlService>['getGasStatus']>;
  catfee(env: Env, signal: AbortSignal): ReturnType<typeof getCatFeeAccountBalance>;
  tronsave(env: Env, signal: AbortSignal): ReturnType<typeof getTronSaveAccountBalance>;
}

const defaultFetchers: GasMonitorSnapshotFetchers = {
  gasWallet: (env, accountKey, signal) => getGasWalletBalances(env, accountKey, { signal }),
  gasService: (env, signal) => createAmlService(env).getGasStatus(signal),
  catfee: (env, signal) => getCatFeeAccountBalance(env, signal),
  tronsave: (env, signal) => getTronSaveAccountBalance(env, signal),
};

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return `${fallback}: timed out after ${GAS_MONITOR_SOURCE_TIMEOUT_MS}ms`;
  }
  return error instanceof Error ? error.message : fallback;
}

function sourceSignal(): AbortSignal {
  return AbortSignal.timeout(GAS_MONITOR_SOURCE_TIMEOUT_MS);
}

/**
 * 并发读取所有外部余额源。每个请求有独立超时信号，单个供应商超时只降级自身，
 * 不再把五个外部请求串行累加到管理页主请求上。
 */
export async function fetchGasMonitorExternalSnapshot(
  env: Env,
  fetchers: GasMonitorSnapshotFetchers = defaultFetchers,
): Promise<GasMonitorExternalSnapshot> {
  const gasWalletPromise = (async (): Promise<GasMonitorExternalSnapshot['gasWallet']> => {
    const gasWalletAccountKey = resolveGasWalletAccountKey(env);
    if (!gasWalletAccountKey) {
      return { accountKey: null, balances: [], error: 'SAFEHERON_GAS_ACCOUNT_KEY not configured' };
    }
    try {
      const balances = await fetchers.gasWallet(env, undefined, sourceSignal());
      return {
        accountKey: gasWalletAccountKey,
        balances: balances.map((balance) => ({
          coinKey: balance.coinKey,
          balance: balance.availableBalance ?? balance.coinBalance ?? balance.balance ?? '0',
          frozenBalance: balance.frozenBalance ?? '0',
        })),
        error: null,
      };
    } catch (error) {
      return { accountKey: gasWalletAccountKey, balances: [], error: errorMessage(error, 'Safeheron Gas Wallet query failed') };
    }
  })();

  const gasServicePromise = (async (): Promise<GasMonitorExternalSnapshot['gasService']> => {
    try {
      const status = await fetchers.gasService(env, sourceSignal());
      return {
        balances: status.gasBalance.map((balance) => ({ symbol: balance.symbol, amount: balance.amount })),
        configuration: status.configuration,
        error: null,
      };
    } catch (error) {
      return { balances: [], configuration: [], error: errorMessage(error, 'Safeheron Gas Service query failed') };
    }
  })();

  const catfeePromise = (async (): Promise<GasMonitorExternalSnapshot['catfee']> => {
    try {
      const account = await fetchers.catfee(env, sourceSignal());
      return account
        ? { balanceTrx: account.balanceTrx, rechargeAddress: account.rechargeAddress || null, error: null }
        : { balanceTrx: null, rechargeAddress: null, error: 'CatFee account unavailable' };
    } catch (error) {
      return { balanceTrx: null, rechargeAddress: null, error: errorMessage(error, 'CatFee balance query failed') };
    }
  })();

  const tronSavePromise = (async (): Promise<GasMonitorExternalSnapshot['tronSaveAccount']> => {
    const base = { account: 'tronsave' as const, provider: 'TronSave' as const };
    try {
      const account = await fetchers.tronsave(env, sourceSignal());
      return account
        ? { ...base, balances: [{ coinKey: 'TRX', balance: account.balanceTrx.toFixed(4) }], rechargeAddress: account.depositAddress || null, error: null }
        : { ...base, balances: [], rechargeAddress: null, error: 'TRONSAVE_API_KEY not configured' };
    } catch (error) {
      return { ...base, balances: [], rechargeAddress: null, error: errorMessage(error, 'TronSave balance query failed') };
    }
  })();

  const activationPromise = (async (): Promise<GasMonitorExternalSnapshot['activationAccount']> => {
    const base = { account: 'safeheron_activation_gas_wallet' as const, provider: 'Safeheron' as const };
    if (!env.SAFEHERON_TRON_ACTIVATE_WALLET_ID) {
      return { ...base, balances: [], error: 'SAFEHERON_TRON_ACTIVATE_WALLET_ID not configured' };
    }
    try {
      const balances = await fetchers.gasWallet(env, env.SAFEHERON_TRON_ACTIVATE_WALLET_ID, sourceSignal());
      return {
        ...base,
        balances: balances.map((balance) => ({
          coinKey: balance.coinKey,
          balance: balance.availableBalance ?? balance.coinBalance ?? balance.balance ?? '0',
          frozenBalance: balance.frozenBalance ?? '0',
        })),
        error: null,
      };
    } catch (error) {
      return { ...base, balances: [], error: errorMessage(error, 'Activation Gas Wallet query failed') };
    }
  })();

  const [gasWallet, gasService, catfee, tronSaveAccount, activationAccount] = await Promise.all([
    gasWalletPromise,
    gasServicePromise,
    catfeePromise,
    tronSavePromise,
    activationPromise,
  ]);

  return {
    gasWallet,
    gasService,
    catfee,
    tronSaveAccount,
    activationAccount,
    dataSources: {
      safeheronGasWallet: { available: gasWallet.error == null, error: gasWallet.error },
      safeheronGasService: { available: gasService.error == null && gasService.balances.length > 0, error: gasService.error },
      catfee: { available: catfee.error == null && catfee.balanceTrx != null, error: catfee.error },
      tronsave: { available: tronSaveAccount.error == null, error: tronSaveAccount.error },
    },
    updatedAt: Date.now(),
  };
}

function parseCachedSnapshot(raw: string | null): GasMonitorExternalSnapshot | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<GasMonitorExternalSnapshot>;
    if (!Number.isFinite(value.updatedAt)
      || !value.gasWallet || !value.gasService || !value.catfee
      || !value.tronSaveAccount || !value.activationAccount || !value.dataSources) return null;
    return value as GasMonitorExternalSnapshot;
  } catch {
    return null;
  }
}

async function persistSnapshot(env: Env, snapshot: GasMonitorExternalSnapshot): Promise<void> {
  if (!env.stateStore) return;
  await env.stateStore.put(CACHE_KEY, JSON.stringify(snapshot), {
    expirationTtl: GAS_MONITOR_SNAPSHOT_RETENTION_SECONDS,
  });
}

async function refreshSnapshot(
  env: Env,
  fetchers: GasMonitorSnapshotFetchers,
): Promise<GasMonitorExternalSnapshot> {
  const snapshot = await fetchGasMonitorExternalSnapshot(env, fetchers);
  await persistSnapshot(env, snapshot).catch((error) => {
    console.error('[gas/monitor] balance snapshot cache write failed:', error);
  });
  return snapshot;
}

/**
 * 30 秒新鲜缓存 + 5 分钟 stale-while-revalidate：
 * - fresh：直接返回；
 * - stale：先响应旧快照，并用 waitUntil 后台刷新；
 * - miss：本次并发读取外部来源，独立超时确保主请求有上界。
 */
export async function getGasMonitorExternalSnapshot(
  env: Env,
  background?: Pick<ExecutionContext, 'waitUntil'>,
  fetchers: GasMonitorSnapshotFetchers = defaultFetchers,
): Promise<GasMonitorSnapshotResult> {
  const cached = parseCachedSnapshot(await env.stateStore?.get(CACHE_KEY).catch(() => null) ?? null);
  if (cached) {
    const ageMs = Math.max(0, Date.now() - cached.updatedAt);
    if (ageMs <= GAS_MONITOR_SNAPSHOT_FRESH_MS) return { ...cached, cacheStatus: 'fresh' };

    if (background) {
      background.waitUntil(refreshSnapshot(env, fetchers).then(() => undefined).catch((error) => {
        console.error('[gas/monitor] background balance snapshot refresh failed:', error);
      }));
      return { ...cached, cacheStatus: 'stale' };
    }
  }

  const snapshot = await refreshSnapshot(env, fetchers);
  return { ...snapshot, cacheStatus: 'miss' };
}
