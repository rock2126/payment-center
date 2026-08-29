import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gasPost: vi.fn(),
  transferToWhitelist: vi.fn(),
  getEvmBalance: vi.fn(),
  getSolBalance: vi.fn(),
  getTrxBalance: vi.fn(),
  getCatFeeAccountBalance: vi.fn(),
  sendLarkTable: vi.fn(),
  dbSelectAll: vi.fn(),
  dbInsertValues: vi.fn(),
}));

vi.mock('drizzle-orm/d1', () => ({
  drizzle: () => ({
    select: () => {
      const query: any = {
        from: () => query,
        where: () => query,
        limit: () => query,
        all: mocks.dbSelectAll,
      };
      return query;
    },
    insert: () => ({ values: mocks.dbInsertValues }),
  }),
}));

vi.mock('../src/services/safeheron/client', () => ({
  createSafeheronGasClient: () => ({ post: mocks.gasPost }),
}));

vi.mock('../src/services/safeheron/transaction.service', () => ({
  createGasTransactionService: () => ({ transferToWhitelist: mocks.transferToWhitelist }),
}));

vi.mock('../src/services/catfee-energy-rental', () => ({
  getAccountBalance: mocks.getCatFeeAccountBalance,
}));

vi.mock('../src/cron/wallet-monitor', () => ({
  LARK_WEBHOOK_URL: 'https://example.invalid/lark',
  getEvmBalance: mocks.getEvmBalance,
  getSolBalance: mocks.getSolBalance,
  getTrxBalance: mocks.getTrxBalance,
  resolveTestMonitoringWebhook: (_env: unknown, preferred: string | undefined, fallback: string | undefined) => preferred || fallback,
  sendLarkTable: mocks.sendLarkTable,
}));

import {
  checkAndTopUpGasWallet,
  discoverGasWalletAccountKey,
  getGasWalletTargetWhitelists,
  resolveAccountAutoTopup,
  resolveGasWalletAccountKey,
} from '../src/services/safeheron/gas-wallet.service';

const baseEnv = {
  SAFEHERON_GAS_API_KEY: 'gas-api-key',
  SAFEHERON_GAS_RSA_PRIVATE_KEY: 'private-key',
  SAFEHERON_GAS_PLATFORM_PUBLIC_KEY: 'platform-key',
  SAFEHERON_GAS_ACCOUNT_KEY: 'gas-account',
  GAS_WALLET_AUTO_TOPUP_ENABLED: 'false',
  GAS_WALLET_ETH_TARGET_ADDRESS: '0x1111111111111111111111111111111111111111',
  GAS_WALLET_ETH_TARGET_WHITELIST_KEY: 'eth-whitelist',
  GAS_WALLET_SOL_TARGET_ADDRESS: 'SolanaTargetAddress',
  GAS_WALLET_SOL_TARGET_WHITELIST_KEY: 'sol-whitelist',
  GAS_WALLET_TRX_TARGET_ADDRESS: 'TronTargetAddress',
  GAS_WALLET_TRX_TARGET_WHITELIST_KEY: 'trx-whitelist',
  CATFEE_RECHARGE_ADDRESS: 'CatFeeRechargeAddress',
  CATFEE_RECHARGE_WHITELIST_KEY: 'catfee-whitelist',
  CATFEE_API_KEY: 'catfee-test-key',
  CATFEE_API_SECRET: 'catfee-test-secret',
  D1_SAFEHERON_DATABASE: {} as any,
} as any;

const balances = [
  { coinKey: 'ETH', availableBalance: '0', addressList: [{ address: '0xCentralEth' }] },
  { coinKey: 'SOL_SOLANA_MAINNET', availableBalance: '0', addressList: [{ address: 'CentralSol' }] },
  { coinKey: 'TRX', availableBalance: '0', addressList: [{ address: 'CentralTrx' }] },
];

describe('Safeheron Gas Wallet monitoring', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.gasPost.mockImplementation((path: string, params: any) => {
      if (path === '/v1/account/coin/list') return Promise.resolve(balances);
      if (path === '/v1/whitelist/one') {
        const addresses: Record<string, string> = {
          'eth-whitelist': baseEnv.GAS_WALLET_ETH_TARGET_ADDRESS,
          'sol-whitelist': baseEnv.GAS_WALLET_SOL_TARGET_ADDRESS,
          'trx-whitelist': baseEnv.GAS_WALLET_TRX_TARGET_ADDRESS,
          'catfee-whitelist': baseEnv.CATFEE_RECHARGE_ADDRESS,
        };
        return Promise.resolve({ whitelistStatus: 'APPROVED', address: addresses[params.whitelistKey] });
      }
      if (path === '/v1/coin/address/check') return Promise.resolve({ addressValid: true, amlValid: true, contract: false });
      throw new Error(`Unexpected Safeheron path: ${path}`);
    });
    mocks.transferToWhitelist.mockResolvedValue({ txKey: 'safeheron-tx' });
    mocks.getEvmBalance.mockResolvedValue('0');
    mocks.getSolBalance.mockResolvedValue('0');
    mocks.getTrxBalance.mockResolvedValue('0');
    mocks.getCatFeeAccountBalance.mockResolvedValue({ balanceTrx: 0, rechargeAddress: baseEnv.CATFEE_RECHARGE_ADDRESS });
    mocks.sendLarkTable.mockResolvedValue(undefined);
    mocks.dbSelectAll.mockResolvedValue([]);
    mocks.dbInsertValues.mockResolvedValue(undefined);
  });

  it('fails closed when the Gas Wallet account is not explicitly bound', async () => {
    await expect(discoverGasWalletAccountKey({} as any)).rejects.toThrow(
      'SAFEHERON_GAS_ACCOUNT_KEY',
    );
  });

  it('uses the production migration secret without overriding the standard test/dev binding', () => {
    expect(resolveGasWalletAccountKey({
      SAFEHERON_GAS_ACCOUNT_KEY: 'test-account',
      PROD_SAFEHERON_GAS_ACCOUNT_KEY: 'prod-account',
    } as any)).toBe('test-account');
    expect(resolveGasWalletAccountKey({
      PROD_SAFEHERON_GAS_ACCOUNT_KEY: 'prod-account',
    } as any)).toBe('prod-account');
  });

  it('keeps a disabled database rule from falling back to the global auto-topup switch', () => {
    expect(resolveAccountAutoTopup({ enabled: false, autoTopupOverride: null }, true)).toBe(false);
    expect(resolveAccountAutoTopup({ enabled: true, autoTopupOverride: false }, true)).toBe(false);
    expect(resolveAccountAutoTopup(undefined, true)).toBe(true);
  });

  it('only returns whitelist matches for configured funding targets', async () => {
    mocks.gasPost.mockResolvedValue([
      { whitelistKey: 'trx-whitelist', address: baseEnv.GAS_WALLET_TRX_TARGET_ADDRESS, whitelistStatus: 'APPROVED' },
      { whitelistKey: 'unrelated', address: 'UnrelatedAddress', whitelistStatus: 'APPROVED' },
    ]);

    const targets = await getGasWalletTargetWhitelists(baseEnv);

    // NATIVE_COINS 只剩 CatFee TRX 一条（Privy-Tron Gas TRX 已注释，2026-08-14 方案二）
    // CatFee 走 CatFee API 而非 Safeheron 白名单，因此 whitelistKey/whitelistStatus 为 undefined
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      label: 'CatFee TRX',
      envKey: 'CATFEE_RECHARGE_WHITELIST_KEY',
      whitelistKey: undefined,
      whitelistStatus: undefined,
    });
    expect(targets.some(({ whitelistKey }) => whitelistKey === 'unrelated')).toBe(false);
  });

  it('matches exact Safeheron native coin keys and only alerts when auto top-up is disabled', async () => {
    const results = await checkAndTopUpGasWallet(baseEnv);

    // NATIVE_COINS 只剩 CatFee TRX 一条（Privy-Tron Gas TRX 已注释，2026-08-14 方案二）
    expect(results.map(({ coinKey }) => coinKey)).toEqual(['TRX']);
    expect(results.find(({ label }) => label === 'CatFee TRX')).toMatchObject({
      targetMin: 10,
      topup: 10,
    });
    expect(results.map(({ label, min, topup, targetMin }) => ({ label, min, topup, targetMin }))).toEqual([
      { label: 'CatFee TRX', min: 100, topup: 10, targetMin: 10 },
    ]);
    expect(results.every(({ below, toppedUp }) => below && !toppedUp)).toBe(true);
    expect(mocks.transferToWhitelist).not.toHaveBeenCalled();
    expect(mocks.sendLarkTable).toHaveBeenCalledOnce();
  });

  it('skips the CatFee target when the environment has no CatFee credentials', async () => {
    const { CATFEE_API_KEY: _apiKey, CATFEE_API_SECRET: _apiSecret, ...isolatedEnv } = baseEnv;

    const results = await checkAndTopUpGasWallet(isolatedEnv as any);

    // NATIVE_COINS 只剩 CatFee TRX 一条，但 CatFee 凭证缺失被跳过 → 无结果
    expect(results.map(({ label }) => label)).toEqual([]);
    expect(mocks.getCatFeeAccountBalance).not.toHaveBeenCalled();
  });

  it('alerts when Safeheron does not return central wallet addresses', async () => {
    mocks.gasPost.mockImplementation((path: string) => path === '/v1/account/coin/list'
      ? Promise.resolve([
          { coinKey: 'ETH', availableBalance: '10' },
          { coinKey: 'SOL_SOLANA_MAINNET', availableBalance: '10' },
          { coinKey: 'TRX', availableBalance: '10000' },
        ])
      : Promise.reject(new Error(`Unexpected Safeheron path: ${path}`)));
    mocks.getEvmBalance.mockResolvedValue('10');
    mocks.getSolBalance.mockResolvedValue('10');
    mocks.getTrxBalance.mockResolvedValue('10000');
    mocks.getCatFeeAccountBalance.mockResolvedValue({ balanceTrx: 100, rechargeAddress: baseEnv.CATFEE_RECHARGE_ADDRESS });

    await checkAndTopUpGasWallet(baseEnv);

    const rows = mocks.sendLarkTable.mock.calls[0][2];
    const sourceRows = rows.filter(({ name }: { name: string }) => name.startsWith('Gas Wallet 储备'));
    // NATIVE_COINS 只剩 CatFee TRX 一条（Privy-Tron Gas TRX 已注释），CatFee 也生成一条链上储备行
    expect(sourceRows).toHaveLength(1);
    expect(sourceRows.every(({ ok, errorText }: { ok: boolean; errorText?: string }) =>
      !ok && errorText === 'Safeheron 未返回中央收款地址')).toBe(true);
  });

  it('marks missing and malformed balances as unhealthy', async () => {
    mocks.gasPost.mockImplementation((path: string) => path === '/v1/account/coin/list'
      ? Promise.resolve([
          { coinKey: 'ETH', availableBalance: 'not-a-number' },
          { coinKey: 'TRX', availableBalance: '-1' },
        ])
      : Promise.reject(new Error(`Unexpected Safeheron path: ${path}`)));

    const results = await checkAndTopUpGasWallet(baseEnv);

    // NATIVE_COINS 只剩 CatFee TRX 一条（Privy-Tron Gas TRX 已注释，2026-08-14 方案二）
    expect(results).toHaveLength(1);
    expect(results.every(({ below, error }) => below && Boolean(error))).toBe(true);
    const rows = mocks.sendLarkTable.mock.calls[0][2];
    expect(rows.every(({ ok }: { ok: boolean }) => !ok)).toBe(true);
  });

  it('does not sponsor when the Gas Wallet cannot cover one minimum top-up', async () => {
    const results = await checkAndTopUpGasWallet({
      ...baseEnv,
      GAS_WALLET_AUTO_TOPUP_ENABLED: 'true',
    });

    expect(mocks.transferToWhitelist).not.toHaveBeenCalled();
    expect(results.every(({ error }) => error?.includes('余额不足以完成单笔资助'))).toBe(true);
  });

  it('uses the Gas Wallet as source with deterministic target, coin, and UTC-hour idempotency', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T07:42:00.000Z'));

    mocks.gasPost.mockImplementation((path: string, params: any) => {
      if (path === '/v1/account/coin/list') return Promise.resolve([
        { coinKey: 'ETH', availableBalance: '10' },
        { coinKey: 'SOL_SOLANA_MAINNET', availableBalance: '10' },
        { coinKey: 'TRX', availableBalance: '10000' },
      ]);
      if (path === '/v1/whitelist/one') {
        const addresses: Record<string, string> = {
          'eth-whitelist': baseEnv.GAS_WALLET_ETH_TARGET_ADDRESS,
          'sol-whitelist': baseEnv.GAS_WALLET_SOL_TARGET_ADDRESS,
          'trx-whitelist': baseEnv.GAS_WALLET_TRX_TARGET_ADDRESS,
          'catfee-whitelist': baseEnv.CATFEE_RECHARGE_ADDRESS,
        };
        return Promise.resolve({ whitelistStatus: 'APPROVED', address: addresses[params.whitelistKey] });
      }
      return Promise.resolve({ addressValid: true, amlValid: true, contract: false });
    });

    await checkAndTopUpGasWallet({
      ...baseEnv,
      GAS_WALLET_AUTO_TOPUP_ENABLED: 'true',
    });

    // NATIVE_COINS 只剩 CatFee TRX 一条（Privy-Tron Gas TRX 已注释，2026-08-14 方案二）
    expect(mocks.transferToWhitelist).toHaveBeenCalledTimes(1);
    expect(mocks.transferToWhitelist).toHaveBeenCalledWith(expect.objectContaining({
      sourceAccountKey: 'gas-account',
      destinationWhitelistKey: 'catfee-whitelist',
      coin: 'TRX',
      idempotencyKey: 'gas_topup:catfee:TRX:2026040107',
    }));
    expect(mocks.gasPost).toHaveBeenCalledWith('/v1/whitelist/one', expect.objectContaining({
      whitelistKey: 'catfee-whitelist',
    }));
    expect(mocks.gasPost).toHaveBeenCalledWith('/v1/coin/address/check', expect.objectContaining({
      checkAddressValid: true,
      checkAml: true,
      checkContract: true,
    }));
  });

  it('fails closed when the approved whitelist address does not match the configured target', async () => {
    mocks.gasPost.mockImplementation((path: string) => {
      if (path === '/v1/account/coin/list') return Promise.resolve([
        { coinKey: 'ETH', availableBalance: '10' },
        { coinKey: 'SOL_SOLANA_MAINNET', availableBalance: '10' },
        { coinKey: 'TRX', availableBalance: '10000' },
      ]);
      if (path === '/v1/whitelist/one') return Promise.resolve({ whitelistStatus: 'APPROVED', address: 'wrong-address' });
      return Promise.resolve({ addressValid: true, amlValid: true, contract: false });
    });

    const results = await checkAndTopUpGasWallet({ ...baseEnv, GAS_WALLET_AUTO_TOPUP_ENABLED: 'true' });

    expect(mocks.transferToWhitelist).not.toHaveBeenCalled();
    expect(results.find(({ label }) => label === 'CatFee TRX')?.error).toContain('白名单未审批或地址不匹配');
  });

  it('rejects CatFee when its API recharge address differs from the configured approved target', async () => {
    mocks.gasPost.mockImplementation((path: string, params: any) => {
      if (path === '/v1/account/coin/list') return Promise.resolve([
        { coinKey: 'ETH', availableBalance: '10' },
        { coinKey: 'SOL_SOLANA_MAINNET', availableBalance: '10' },
        { coinKey: 'TRX', availableBalance: '10000' },
      ]);
      if (path === '/v1/whitelist/one') return Promise.resolve({ whitelistStatus: 'APPROVED', address: params.whitelistKey === 'catfee-whitelist' ? baseEnv.CATFEE_RECHARGE_ADDRESS : ({
        'eth-whitelist': baseEnv.GAS_WALLET_ETH_TARGET_ADDRESS,
        'sol-whitelist': baseEnv.GAS_WALLET_SOL_TARGET_ADDRESS,
        'trx-whitelist': baseEnv.GAS_WALLET_TRX_TARGET_ADDRESS,
      } as Record<string, string>)[params.whitelistKey] });
      return Promise.resolve({ addressValid: true, amlValid: true, contract: false });
    });
    mocks.getCatFeeAccountBalance.mockResolvedValue({ balanceTrx: 0, rechargeAddress: 'UnexpectedCatFeeAddress' });

    const results = await checkAndTopUpGasWallet({ ...baseEnv, GAS_WALLET_AUTO_TOPUP_ENABLED: 'true' });
    const catFee = results.find(({ label }) => label === 'CatFee TRX');

    // Safeheron 白名单与 CatFee API 充值地址均须和显式配置的目标一致。
    //    rechargeAddress 与配置是否匹配，不匹配则 CatFee 目标余额查询失败 → 该条不补水。
    //    NATIVE_COINS 只剩 CatFee TRX 一条（Privy-Tron Gas TRX 已注释），因此无补水。
    expect(catFee?.error).toContain('充值地址与配置不匹配');
    expect(mocks.transferToWhitelist).not.toHaveBeenCalled();
  });

  it('allows multiple TRX top-ups when the central balance covers them', async () => {
    mocks.gasPost.mockImplementation((path: string, params: any) => {
      if (path === '/v1/account/coin/list') return Promise.resolve([
        { coinKey: 'ETH', availableBalance: '10' },
        { coinKey: 'SOL_SOLANA_MAINNET', availableBalance: '10' },
        { coinKey: 'TRX', availableBalance: '30' },
      ]);
      if (path === '/v1/whitelist/one') {
        const addresses: Record<string, string> = {
          'eth-whitelist': baseEnv.GAS_WALLET_ETH_TARGET_ADDRESS,
          'sol-whitelist': baseEnv.GAS_WALLET_SOL_TARGET_ADDRESS,
          'trx-whitelist': baseEnv.GAS_WALLET_TRX_TARGET_ADDRESS,
          'catfee-whitelist': baseEnv.CATFEE_RECHARGE_ADDRESS,
        };
        return Promise.resolve({ whitelistStatus: 'APPROVED', address: addresses[params.whitelistKey] });
      }
      return Promise.resolve({ addressValid: true, amlValid: true, contract: false });
    });

    const results = await checkAndTopUpGasWallet({ ...baseEnv, GAS_WALLET_AUTO_TOPUP_ENABLED: 'true' });
    const catFee = results.find(({ label }) => label === 'CatFee TRX');

    // NATIVE_COINS 只剩 CatFee TRX 一条（Privy-Tron Gas TRX 已注释，2026-08-14 方案二）
    expect(mocks.transferToWhitelist).toHaveBeenCalledTimes(1);
    expect(mocks.transferToWhitelist).toHaveBeenCalledWith(expect.objectContaining({
      destinationWhitelistKey: 'catfee-whitelist',
    }));
    expect(catFee?.toppedUp).toBe(true);
  });
});
