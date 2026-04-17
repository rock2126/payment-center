/**
 * Safeheron Wallet Service
 *
 * 封装企业钱包的创建、地址查询、余额查询等操作。
 *
 * 支持钱包类型：
 *   hot        — 热钱包（自动出金，Co-Signer 审批）
 *   warm       — 温钱包（MUSD 预存 + 大额归集）
 *   gas_station — Gas 补充钱包
 */

import { createSafeheronClient } from './client';
import type { Env } from '../../index';

export type WalletType = 'hot' | 'warm' | 'gas_station';

export interface SafeheronWallet {
  walletId: string;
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

export class SafeheronWalletService {
  constructor(private readonly env: Env) {}

  private get client() {
    return createSafeheronClient(this.env);
  }

  /**
   * 创建 MPC 钱包
   */
  async createWallet(params: {
    walletName: string;
    walletType: WalletType;
  }): Promise<SafeheronWallet> {
    const data = await this.client.post<SafeheronWallet>('/v2/wallets/create', {
      walletName: params.walletName,
      walletType: 'mpc-org-controlled',
      tag: params.walletType,
    });
    return data;
  }

  /**
   * 查询钱包列表
   */
  async listWallets(walletType?: WalletType): Promise<SafeheronWallet[]> {
    const data = await this.client.post<{ wallets: SafeheronWallet[] }>('/v2/wallets', {
      pageSize: 50,
      tag: walletType,
    });
    return data.wallets ?? [];
  }

  /**
   * 查询或生成钱包地址
   */
  async getOrCreateAddress(params: {
    walletId: string;
    chainType: string;   // SOL, TRON, ETH, BSC
    coin: string;        // SOL_USDC, TRON_USDT, ETH_USDT …
  }): Promise<SafeheronAddress> {
    const data = await this.client.post<SafeheronAddress>('/v2/wallets/address/create', {
      walletId: params.walletId,
      chainType: params.chainType,
      coin: params.coin,
    });
    return data;
  }

  /**
   * 批量查询钱包余额
   */
  async getBalances(walletId: string): Promise<WalletBalance[]> {
    const data = await this.client.post<{ coinBalances: WalletBalance[] }>(
      '/v2/wallets/coinBalance/list',
      { walletId },
    );
    return data.coinBalances ?? [];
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
}

export function createWalletService(env: Env): SafeheronWalletService {
  return new SafeheronWalletService(env);
}
