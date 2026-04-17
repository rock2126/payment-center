/**
 * Stablecoin Gateway Service
 *
 * 对外封装：一行调用，内部自动选路径完成稳定币兑换 + 跨链出金。
 * 供 Gateway API 路由（/api/v1/gateway/）和内部业务共用。
 */

import type { Env } from '../index';
import { quoteDeposit, handleDeposit, type DepositRouteType } from './deposit-router';
import { quoteWithdrawal, executeWithdrawal, type WithdrawalRouteType } from './withdrawal-router';

export interface GatewayDepositQuoteParams {
  fromChain: string;
  fromToken: string;
  amount: string;
}

export interface GatewayWithdrawParams {
  userId: string;
  withdrawalId: string;
  fromToken: 'MUSD' | 'USDT' | 'USDC';
  toToken: string;
  toChain: 'solana' | 'ethereum' | 'tron' | 'bsc';
  toAddress: string;
  amount: string;
  routeType?: WithdrawalRouteType;
  userSolanaAddress?: string;
}

export interface SwapAndBridgeParams {
  userId: string;
  fromToken: string;
  fromChain: string;
  toToken: string;
  toChain: string;
  amount: string;
  recipientAddress: string;
  routeType?: DepositRouteType | WithdrawalRouteType;
}

export interface SwapAndBridgeResult {
  route: string;
  txHash?: string;
  estimatedFee: { amount: string; token: string };
  status: 'success' | 'pending' | 'failed';
  error?: string;
}

export class StablecoinGateway {
  constructor(private readonly env: Env) {}

  /**
   * 入金询价
   */
  async quoteDeposit(params: GatewayDepositQuoteParams) {
    return quoteDeposit(this.env, params);
  }

  /**
   * 出金询价
   */
  async quoteWithdrawal(params: { toChain: string; toToken: string; fromToken: string; amount: string }) {
    return quoteWithdrawal(this.env, params);
  }

  /**
   * 执行出金
   */
  async withdraw(params: GatewayWithdrawParams) {
    return executeWithdrawal(this.env, {
      userId: params.userId,
      withdrawalId: params.withdrawalId,
      fromToken: params.fromToken,
      toToken: params.toToken,
      toChain: params.toChain,
      toAddress: params.toAddress,
      amount: params.amount,
      preferredRoute: params.routeType,
      userSolanaAddress: params.userSolanaAddress,
    });
  }

  /**
   * 一行调用：swapAndBridge
   * 支持入金（归集）和出金场景的统一封装
   */
  async swapAndBridge(params: SwapAndBridgeParams): Promise<SwapAndBridgeResult> {
    try {
      if (params.toChain === 'solana' || params.fromChain === params.toChain) {
        // 出金场景
        const result = await executeWithdrawal(this.env, {
          userId: params.userId,
          withdrawalId: `swb_${Date.now()}`,
          fromToken: params.fromToken as any,
          toToken: params.toToken,
          toChain: params.toChain as any,
          toAddress: params.recipientAddress,
          amount: params.amount,
        });
        return {
          route: result.route,
          txHash: result.chainOutTxHash,
          estimatedFee: { amount: '0.5', token: params.toToken },
          status: result.status,
          error: result.error,
        };
      }

      // 入金归集场景
      const depositResult = await handleDeposit(this.env, {
        userId: params.userId,
        fromChain: params.fromChain as any,
        fromToken: params.fromToken,
        amount: params.amount,
        txHash: `swb_${Date.now()}`,
      });

      return {
        route: depositResult.route,
        txHash: depositResult.consolidationTxHash,
        estimatedFee: { amount: '0.5', token: params.fromToken },
        status: depositResult.status,
        error: depositResult.error,
      };
    } catch (e: any) {
      return {
        route: 'unknown',
        estimatedFee: { amount: '0', token: params.toToken },
        status: 'failed',
        error: e.message,
      };
    }
  }
}

export function createStablecoinGateway(env: Env): StablecoinGateway {
  return new StablecoinGateway(env);
}
