/**
 * Safeheron Wallet Service
 *
 * 封装企业钱包账户（Vault Account）的创建、地址查询、余额查询等操作。
 *
 * 官方文档 API 路径（v1）：
 *   POST /v1/account/create          — 创建 Vault Account
 *   POST /v1/account/list            — 查询账户列表
 *   POST /v1/account/coin/create     — 为账户添加代币（获取收款地址）
 *   POST /v1/account/coin/list       — 查询账户内代币列表
 *   POST /v1/account/address/balance — 查询地址余额
 *
 * 支持钱包类型：
 *   hot        — 热钱包（自动出金，Co-Signer 审批）
 *   warm       — 温钱包（MUSD 预存 + 大额归集）
 *   gas_station — Gas 补充钱包
 *
 * 注意：Safeheron 内部使用 accountKey 作为账户唯一标识符，
 *       此服务将其映射为 walletId 供内部使用。
 */

import { createSafeheronClient } from './client';
import type { Env } from '../../index';

export type WalletType = 'hot' | 'warm' | 'gas_station' | 'user';

export interface SafeheronWallet {
  walletId: string;   // 映射自 Safeheron accountKey
  walletName: string;
  walletType: WalletType;
  status: string;
}

export interface SafeheronAddress {
  walletId: string;
  coin: string;           // e.g. "SOL_USDC", "TRON_USDT"
  chainType: string;      // e.g. "SOL", "TRON", "ETH"
  address: string;
}

export interface WalletBalance {
  walletId: string;
  coin: string;
  balance: string;
  frozenBalance: string;
  availableBalance: string;
}

// Safeheron v1 API 响应类型
interface AccountCreateResponse {
  accountKey: string;
  pubKeys?: Array<{ signAlg: string; pubKey: string }>;
  coinAddressList?: Array<{
    coinKey: string;
    addressGroupKey: string;
    addressGroupName?: string;
    addressList: Array<{ address: string; addressType: string; derivePath: string }>;
  }>;
}

interface AccountListResponse {
  accountKey: string;
  accountName?: string;
  accountTag?: string;
  usdBalance?: string;
}

interface CoinInfoResponse {
  coinKey: string;
  coinBalance?: string;
  balance?: string;
  frozenBalance?: string;
  availableBalance?: string;
  addressList?: Array<{ address: string; addressType: string; derivePath: string }>;
}

export class SafeheronWalletService {
  constructor(private readonly env: Env) {}

  private get client() {
    return createSafeheronClient(this.env);
  }

  /**
   * 创建 MPC Vault Account（对应旧接口的"创建钱包"）
   *
   * POST /v1/account/create
   * 参数：accountName, customerRefId, accountTag, coinKeyList
   */
  async createWallet(params: {
    walletName: string;
    walletType: WalletType;
    coinKeyList?: string[];  // 初始代币列表，如 ["TRON_USDT", "SOL_USDC"]
    customerRefId?: string;
  }): Promise<SafeheronWallet> {
    const data = await this.client.post<AccountCreateResponse>('/v1/account/create', {
      accountName: params.walletName,
      customerRefId: params.customerRefId,
      accountTag: 'NONE',  // Safeheron 只接受 DEPOSIT / NONE；业务钱包类型用 accountName 区分
      hiddenOnUI: false,
      autoFuel: false,
      coinKeyList: params.coinKeyList ?? [],
    });
    return {
      walletId: data.accountKey,
      walletName: params.walletName,
      walletType: params.walletType,
      status: 'active',
    };
  }

  /**
   * 为每个业务用户创建独立钱包（1用户:1钱包模式）
   *
   * POST /v1/account/create
   * - accountTag: DEPOSIT（自动归集所需）
   * - hiddenOnUI: true（不在 Console/App 显示）
   * - customerRefId: userId（幂等 key，同一 userId 重复调用返回同一钱包）
   */
  async createUserWallet(params: {
    userId: string;
    coinKeyList?: string[];  // 初始代币，如 ["USDT(ERC20)_ETHEREUM_USDT", "TRON_USDT"]
  }): Promise<SafeheronWallet> {
    const data = await this.client.post<AccountCreateResponse>('/v1/account/create', {
      accountName: `user-${params.userId}`,
      customerRefId: params.userId,
      accountTag: 'DEPOSIT',
      hiddenOnUI: false,
      autoFuel: true,
      coinKeyList: params.coinKeyList ?? [],
    });
    return {
      walletId: data.accountKey,
      walletName: `user-${params.userId}`,
      walletType: 'user',
      status: 'active',
    };
  }

  /**
   * 批量添加代币并获取存款地址（V2，最多 20 个）
   *
   * POST /v2/account/coin/create
   * 添加代币自动添加主网币（如 USDT-ERC20 → 同时添加 ETH）
   */
  async addCoinsAndGetAddresses(params: {
    walletId: string;
    coinKeyList: string[];
  }): Promise<SafeheronAddress[]> {
    const data = await this.client.post<{
      coinAddressList: Array<{
        coinKey: string;
        addressList: Array<{ address: string; addressType: string; derivePath: string }>;
      }>;
    }>('/v2/account/coin/create', {
      accountKey: params.walletId,
      coinKeyList: params.coinKeyList,
    });
    return (data.coinAddressList ?? []).map(c => ({
      walletId: params.walletId,
      coin: c.coinKey,
      chainType: c.coinKey.split('_')[0] ?? '',
      address: c.addressList[0]?.address ?? '',
    }));
  }

  /**
   * 验证链上地址格式是否合法
   *
   * POST /v1/coin/address/check
   */
  async validateAddress(params: { coinKey: string; address: string }): Promise<boolean> {
    const data = await this.client.post<{ addressValid: boolean }>('/v1/coin/address/check', {
      coinKey: params.coinKey,
      address: params.address,
    });
    return data.addressValid === true;
  }

  /**
   * 查询 Vault Account 列表
   *
   * POST /v1/account/list
   */
  async listWallets(walletType?: WalletType): Promise<SafeheronWallet[]> {
    const resp = await this.client.post<{ content?: AccountListResponse[] } | AccountListResponse[]>('/v1/account/list', {
      pageNumber: 1,
      pageSize: 50,
      ...(walletType ? { accountTag: walletType.toUpperCase() } : {}),
    });
    const data: AccountListResponse[] = Array.isArray(resp) ? resp : ((resp as any)?.content ?? []);
    return (data ?? []).map(a => ({
      walletId: a.accountKey,
      walletName: a.accountName ?? a.accountKey,
      walletType: (a.accountTag?.toLowerCase() ?? 'hot') as WalletType,
      status: 'active',
    }));
  }

  /**
   * 为账户添加代币并获取收款地址
   *
   * POST /v1/account/coin/create（V1，每次添加单个 coin）
   * 参数：coinKey, accountKey
   * 响应：[{ address, addressType, derivePath }]
   */
  async getOrCreateAddress(params: {
    walletId: string;   // 实为 accountKey
    chainType: string;  // 此字段在 v1 中不需要，改用 coinKey 即可
    coin: string;       // Safeheron coinKey，如 "TRON_USDT", "SOL_USDC"
  }): Promise<SafeheronAddress> {
    const data = await this.client.post<Array<{ address: string; addressType: string; derivePath: string }>>(
      '/v1/account/coin/create',
      {
        coinKey: params.coin,
        accountKey: params.walletId,
      },
    );
    const address = Array.isArray(data) ? data[0]?.address ?? '' : (data as any).address ?? '';
    return {
      walletId: params.walletId,
      coin: params.coin,
      chainType: params.chainType,
      address,
    };
  }

  /**
   * 查询账户内所有代币余额
   *
   * POST /v1/account/coin/list
   * 参数：accountKey
   */
  async getBalances(walletId: string): Promise<WalletBalance[]> {
    const data = await this.client.post<CoinInfoResponse[]>(
      '/v1/account/coin/list',
      { accountKey: walletId },
    );
    return (data ?? []).map(c => ({
      walletId,
      coin: c.coinKey,
      balance: c.coinBalance ?? c.balance ?? '0',
      frozenBalance: c.frozenBalance ?? '0',
      availableBalance: c.availableBalance ?? c.coinBalance ?? c.balance ?? '0',
    }));
  }

  /**
   * 查询指定代币余额
   */
  async getBalance(walletId: string, coin: string): Promise<WalletBalance | null> {
    const balances = await this.getBalances(walletId);
    return balances.find(b => b.coin === coin) ?? null;
  }

  /**
   * 检查余额是否充足
   */
  async hasSufficientBalance(walletId: string, coin: string, amount: string): Promise<boolean> {
    const balance = await this.getBalance(walletId, coin);
    if (!balance) return false;
    const available = parseFloat(balance.availableBalance ?? '0');
    const required = parseFloat(amount);
    return available >= required;
  }

  /**
   * 获取温钱包 MUSD 余额（Solana SPL）
   */
  async getWarmWalletMusdBalance(): Promise<string> {
    const warmWalletId = this.env.SAFEHERON_WARM_WALLET_ID;
    if (!warmWalletId) return '0';
    const balance = await this.getBalance(warmWalletId, 'SOL_MUSD');
    return balance?.availableBalance ?? '0';
  }

  /**
   * 查询指定币种当前区块高度（POST /v1/coin/block-height）
   * 可用于判断链是否拥堵、交易确认进度
   */
  async getCoinBlockHeight(coinKey: string): Promise<{ coinKey: string; blockHeight: number }> {
    const data = await this.client.post<{ coinKey: string; blockHeight: number }>(
      '/v1/coin/block-height',
      { coinKey },
    );
    return { coinKey: data.coinKey, blockHeight: data.blockHeight };
  }

  /**
   * 查询当前处于维护状态的币种列表（POST /v1/coin/maintain/list）
   * 维护中的币种充提均不可用，提现前应先确认
   */
  async listCoinMaintain(): Promise<
    Array<{ coinKey: string; coinName: string; maintainType: string; estimatedEndTime?: number }>
  > {
    const data = await this.client.post<{
      maintainList?: Array<Record<string, unknown>>;
    }>('/v1/coin/maintain/list', {});

    return ((data.maintainList ?? []) as Array<Record<string, unknown>>).map((item) => ({
      coinKey: item['coinKey'] as string,
      coinName: item['coinName'] as string,
      maintainType: item['maintainType'] as string,
      estimatedEndTime: item['estimatedEndTime'] as number | undefined,
    }));
  }
}

export function createWalletService(env: Env): SafeheronWalletService {
  return new SafeheronWalletService(env);
}
