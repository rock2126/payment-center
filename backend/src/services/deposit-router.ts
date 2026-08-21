/**
 * Deposit Router
 *
 * 入金路径统一路由：
 *   1. direct   — 平台在该链有企业钱包，直接 Safeheron 归集
 *   2. swap     — Solana 链，非 USDC/USDT → Jupiter Swap → USDC
 *   3. debridge — 跨链，调用 auto-bridge.ts 中的 DeBridge 逻辑
 *
 * 路径选择优先级：direct > swap > debridge
 *
 * 归集完成后统一触发 MUSD 发放（通过 musd-issuance.service.ts）
 */

import type { Env } from '../index';
import { createJupiterSwapService, SOL_TOKEN_MINTS } from './jupiterSwapService';
import { buildSafeheronCustomerRef, createTransactionService } from './safeheron/transaction.service';
import { parseDecimalAmount, parseMicroAmount, formatBaseUnitsFixed, USDC_DECIMALS } from '../utils/amount';

export type DepositRouteType = 'direct' | 'swap' | 'debridge';

export interface DepositRoute {
  type: DepositRouteType;
  estimatedFee: { amount: string; token: string };
  estimatedTime: string;
  estimatedReceived: string;
  musdToIssue: string;
  recommended: boolean;
}

export interface DepositEvent {
  userId: string;
  fromChain: 'solana' | 'ethereum' | 'tron' | 'bsc' | 'arbitrum';
  fromToken: string;   // USDT | USDC | other SPL
  amount: string;      // human-readable
  txHash: string;
  fromAddress?: string;
  toAddress?: string;  // 用户在该链的平台地址
  preferredRoute?: DepositRouteType;
}

export interface DepositResult {
  route: DepositRouteType;
  consolidationTxHash?: string;
  normalizedAmount: string;  // 到账稳定币数量（6位精度）
  musdIssuanceTxHash?: string;
  status: 'success' | 'pending' | 'failed';
  error?: string;
}

// 平台支持直接归集的链
const DIRECT_SUPPORTED_CHAINS = new Set(['solana', 'tron', 'ethereum']);

// Safeheron 链类型映射
const CHAIN_TO_SAFEHERON: Record<string, { chainType: string; coin: (token: string) => string }> = {
  solana: {
    chainType: 'SOL',
    coin: (token) => `${token.toUpperCase()}_SPLTOKEN_SOLANA_MAINNET`,
  },
  tron: {
    chainType: 'TRON',
    coin: (token) => `${token.toUpperCase()}_TRC20`,
  },
  ethereum: {
    chainType: 'ETH',
    coin: (token) => `${token.toUpperCase()}_ERC20`,
  },
  bsc: {
    chainType: 'BSC',
    coin: (token) => `${token.toUpperCase()}_BEP20`,
  },
};

/**
 * 选择最优入金路径
 */
export function selectDepositRoute(
  fromChain: string,
  fromToken: string,
  amount: string,
  preferred?: DepositRouteType,
): DepositRouteType {
  if (preferred) return preferred;

  // 路径 A：直接路径
  const isStablecoin = ['USDT', 'USDC'].includes(fromToken.toUpperCase());
  if (DIRECT_SUPPORTED_CHAINS.has(fromChain) && isStablecoin) {
    return 'direct';
  }

  // 路径 B：Swap 路径（Solana 同链换币）
  if (fromChain === 'solana' && SOL_TOKEN_MINTS[fromToken.toUpperCase()]) {
    return 'swap';
  }

  // 路径 C：DeBridge 跨链
  return 'debridge';
}

/**
 * 询价：返回所有可用路径及费用估算
 */
export async function quoteDeposit(
  env: Env,
  params: {
    fromChain: string;
    fromToken: string;
    amount: string;
  },
): Promise<DepositRoute[]> {
  const routes: DepositRoute[] = [];
  const { fromChain, fromToken, amount } = params;
  const isStablecoin = ['USDT', 'USDC'].includes(fromToken.toUpperCase());

  // 直接路径
  if (DIRECT_SUPPORTED_CHAINS.has(fromChain) && isStablecoin) {
    routes.push({
      type: 'direct',
      estimatedFee: { amount: '0', token: fromToken },
      estimatedTime: '< 1 min',
      estimatedReceived: amount,
      musdToIssue: amount,
      recommended: true,
    });
  }

  // Swap 路径
  if (fromChain === 'solana' && !isStablecoin) {
    try {
      const jupiter = createJupiterSwapService(env);
      const { estimatedOut, estimatedFeeUsd } = await jupiter.getQuoteBySymbol(
        fromToken,
        'USDC',
        amount,
      );
      routes.push({
        type: 'swap',
        estimatedFee: { amount: estimatedFeeUsd, token: 'USDC' },
        estimatedTime: '< 30 sec',
        estimatedReceived: estimatedOut,
        musdToIssue: estimatedOut,
        recommended: !isStablecoin,
      });
    } catch (e) {
      // Jupiter 估价失败时跳过 swap 路径
    }
  }

  // DeBridge 路径（兜底）
  if (routes.length === 0 || !isStablecoin) {
    const DEBRIDGE_FEE_MICRO = 1_000_000n;   // 固定 1.00 USDC
    let debridgeNetUsdc = '0';
    try {
      const grossMicro = parseDecimalAmount(amount, USDC_DECIMALS, { field: 'amount' });
      debridgeNetUsdc = grossMicro > DEBRIDGE_FEE_MICRO
        ? formatBaseUnitsFixed(grossMicro - DEBRIDGE_FEE_MICRO, USDC_DECIMALS)
        : '0';
    } catch {
      console.warn(`[DepositRouter] amount 格式非法，DeBridge 估算按 0 返回: ${String(amount).slice(0, 32)}`);
    }
    routes.push({
      type: 'debridge',
      estimatedFee: { amount: '1.00', token: 'USDC' },
      estimatedTime: '2-15 min',
      // SECURITY: 原来是 (parseFloat(amount) - 1).toFixed(6)，`"NaN"`/`"abc"` 会让
      // musdToIssue 变成字符串 "NaN" 并一路传下去。改为精确 bigint 减法；
      // 金额非法或不足手续费时给 '0'，由调用方按 0 处理而不是拿到 NaN。
      estimatedReceived: debridgeNetUsdc,
      musdToIssue: debridgeNetUsdc,
      recommended: routes.length === 0,
    });
  }

  return routes;
}

/**
 * 处理入金事件，执行归集
 */
export async function handleDeposit(env: Env, event: DepositEvent): Promise<DepositResult> {
  const route = selectDepositRoute(event.fromChain, event.fromToken, event.amount, event.preferredRoute);

  try {
    let normalizedAmount = event.amount;
    let consolidationTxHash: string | undefined;

    if (route === 'direct') {
      // 直接路径：用用户的 Safeheron Vault Account 签名，归集到平台热钱包
      const txService = createTransactionService(env);
      const chainConfig = CHAIN_TO_SAFEHERON[event.fromChain];
      const hotWalletAddress = (env as any).SAFEHERON_HOT_WALLET_ADDRESS;

      // 从 KV 查出用户的 Safeheron Vault Account Key（由 deposit-address.ts 创建时写入）
      const kvPrefix = event.fromChain === 'solana' ? 'solana'
        : event.fromChain === 'tron' ? 'tron' : 'evm';
      const userAccountKey =
        (await env.stateStore?.get(`safeheron:${kvPrefix}:wallet:trade-account:${event.userId}`))
        ?? (await env.stateStore?.get(`${kvPrefix}:wallet:trade-account:${event.userId}`));

      if (chainConfig && userAccountKey && hotWalletAddress && event.toAddress) {
        const tx = await txService.consolidate({
          fromAddress: event.toAddress,
          coin: chainConfig.coin(event.fromToken),
          chainType: chainConfig.chainType,
          amount: event.amount,
          hotWalletId: userAccountKey,   // 用户自己的 Vault Account 签名出金
          hotWalletAddress,
          idempotencyKey: await buildSafeheronCustomerRef('depcon', event.txHash),
          note: `Deposit consolidation for user ${event.userId}`,
        });
        consolidationTxHash = tx.txHash;
      } else {
        console.warn(`[DepositRouter] direct consolidation skipped: userAccountKey=${userAccountKey}, toAddress=${event.toAddress}`);
      }

    } else if (route === 'swap') {
      // Swap 路径：Jupiter Swap → USDC
      const jupiter = createJupiterSwapService(env);
      const userSolanaWalletId = await env.stateStore?.get(`solana:wallet:id:${event.userId}`);

      if (userSolanaWalletId) {
        const result = await jupiter.swap({
          walletId: userSolanaWalletId,
          fromSymbol: event.fromToken,
          toSymbol: 'USDC',
          humanAmount: event.amount,
        });
        consolidationTxHash = result.txHash;
        // SECURITY: outputAmount 是 Jupiter 返回的**最小单位**整数串。原来用
        // parseInt(...)/1e6：超过 2^53 微单位就丢精度，非法值会变 NaN 并作为上账金额传下去。
        normalizedAmount = formatBaseUnitsFixed(parseMicroAmount(result.outputAmount, { field: 'outputAmount' }), USDC_DECIMALS);
      }

    } else {
      // DeBridge 路径：由 auto-bridge cron 处理，此处仅记录意图
      // 实际执行在 processPendingBridges() 中
      if (env.stateStore) {
        const bridgeKey = `bridge:pending:deposit:${event.txHash}`;
        await env.stateStore!.put(bridgeKey, JSON.stringify({
          userId: event.userId,
          fromChain: event.fromChain,
          fromToken: event.fromToken,
          amount: event.amount,
          txHash: event.txHash,
          createdAt: new Date().toISOString(),
        }), { expirationTtl: 86400 });
      }
      return { route, status: 'pending', normalizedAmount };
    }

    return {
      route,
      consolidationTxHash,
      normalizedAmount,
      status: 'success',
    };
  } catch (e: any) {
    console.error('[DepositRouter] handleDeposit error:', e);
    return { route, status: 'failed', normalizedAmount: '0', error: e.message };
  }
}
