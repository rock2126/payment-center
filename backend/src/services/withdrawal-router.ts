/**
 * Withdrawal Router
 *
 * 出金路径统一路由：
 *   1. direct   — 平台热钱包在目标链有余额，直接 Safeheron 签名出金
 *   2. swap     — Solana 同链换币（Jupiter），再出金
 *   3. debridge — 跨链，调用 auto-bridge.ts 中的 DeBridge 逻辑
 *
 * 出金流程（MUSD 出金）：
 *   1. 风控通过
 *   2. MUSD 回收：用户 Solana 地址 → 温钱包 Vault（SPL Transfer，Privy 签名）
 *   3. 链上出金：热钱包 → 用户外部地址（Safeheron 签名，等步骤2确认后）
 */

import type { Env } from '../index';
import { createJupiterSwapService } from './jupiterSwapService';
import { createTransactionService } from './safeheron/transaction.service';
import { parseDecimalAmount, MUSD_DECIMALS } from '../utils/amount';

export type WithdrawalRouteType = 'direct' | 'swap' | 'debridge';

export interface WithdrawalRoute {
  type: WithdrawalRouteType;
  estimatedFee: { amount: string; token: string };
  estimatedTime: string;
  recommended: boolean;
}

export interface WithdrawalParams {
  userId: string;
  withdrawalId: string;
  fromToken: 'MUSD' | 'USDT' | 'USDC';
  toToken: string;
  toChain: 'solana' | 'ethereum' | 'tron' | 'bsc';
  toAddress: string;
  amount: string;        // human-readable
  userSolanaAddress?: string;
  preferredRoute?: WithdrawalRouteType;
}

export interface WithdrawalResult {
  route: WithdrawalRouteType;
  musdReclaimTxHash?: string;
  chainOutTxHash?: string;
  status: 'success' | 'pending' | 'failed';
  error?: string;
}

// 平台各链热钱包配置（从 Env 读取）
function getHotWalletConfig(env: Env, chain: string): { walletId: string; address: string } | null {
  const e = env as any;
  const walletId = e[`SAFEHERON_HOT_WALLET_ID_${chain.toUpperCase()}`] ?? e.SAFEHERON_HOT_WALLET_ID;
  const address = e[`SAFEHERON_HOT_WALLET_ADDRESS_${chain.toUpperCase()}`] ?? e.SAFEHERON_HOT_WALLET_ADDRESS;
  if (!walletId || !address) return null;
  return { walletId, address };
}

const SAFEHERON_COIN_KEY: Record<'solana' | 'ethereum' | 'tron' | 'bsc', Record<string, string>> = {
  solana: { USDC: 'USDC_SPLTOKEN_SOLANA_MAINNET', USDT: 'USDT_SPLTOKEN_SOLANA_MAINNET' },
  ethereum: { USDC: 'USDC_ERC20', USDT: 'USDT_ERC20', ETH: 'ETH' },
  tron: { USDC: 'USDC_TRC20', USDT: 'USDT_TRC20', TRX: 'TRX' },
  bsc: { USDC: 'USDC_BEP20_BINANCE_SMART_CHAIN_MAINNET', USDT: 'USDT_BEP20', BNB: 'BNB' },
};

const CHAIN_TO_COIN: Record<string, (token: string) => string> = {
  solana: (t) => SAFEHERON_COIN_KEY.solana[t.toUpperCase()] ?? `USDC_SPLTOKEN_SOLANA_MAINNET`,
  tron: (t) => SAFEHERON_COIN_KEY.tron[t.toUpperCase()] ?? `USDT_TRC20`,
  ethereum: (t) => SAFEHERON_COIN_KEY.ethereum[t.toUpperCase()] ?? `USDC_ERC20`,
  bsc: (t) => SAFEHERON_COIN_KEY.bsc[t.toUpperCase()] ?? `USDC_BEP20_BINANCE_SMART_CHAIN_MAINNET`,
};

const CHAIN_TYPE: Record<string, string> = {
  solana: 'SOL',
  tron: 'TRON',
  ethereum: 'ETH',
  bsc: 'BSC',
};

/**
 * 选择最优出金路径
 */
function selectWithdrawalRoute(
  toChain: string,
  fromToken: string,
  toToken: string,
  preferred?: WithdrawalRouteType,
): WithdrawalRouteType {
  if (preferred) return preferred;

  // 路径 A：同链同币，直接出金
  if (toChain === 'solana' && fromToken === toToken) return 'direct';
  if (toChain !== 'solana' && ['USDT', 'USDC'].includes(toToken.toUpperCase())) return 'direct';

  // 路径 B：Solana 同链换币
  if (toChain === 'solana' && fromToken !== toToken) return 'swap';

  // 路径 C：跨链
  return 'debridge';
}

/**
 * 询价：返回所有可用路径
 */
export async function quoteWithdrawal(
  env: Env,
  params: { toChain: string; toToken: string; fromToken: string; amount: string },
): Promise<WithdrawalRoute[]> {
  const routes: WithdrawalRoute[] = [];
  const { toChain, toToken, fromToken, amount } = params;

  const hotWallet = getHotWalletConfig(env, toChain);
  const isSameChain = toChain === 'solana';

  // 直接路径
  if (hotWallet) {
    routes.push({
      type: 'direct',
      estimatedFee: { amount: '0.5', token: toToken },
      estimatedTime: '< 1 min',
      recommended: fromToken === toToken,
    });
  }

  // Swap 路径（仅 Solana）
  if (isSameChain && fromToken !== toToken) {
    try {
      const jupiter = createJupiterSwapService(env);
      const { estimatedFeeUsd } = await jupiter.getQuoteBySymbol(fromToken, toToken, amount);
      routes.push({
        type: 'swap',
        estimatedFee: { amount: estimatedFeeUsd, token: toToken },
        estimatedTime: '< 30 sec',
        recommended: false,
      });
    } catch { /* skip */ }
  }

  // DeBridge 路径
  if (!hotWallet || toChain !== 'solana') {
    routes.push({
      type: 'debridge',
      estimatedFee: { amount: '1.50', token: toToken },
      estimatedTime: '5-15 min',
      recommended: routes.length === 0,
    });
  }

  // 标记第一条为 recommended
  if (routes.length > 0 && !routes.some(r => r.recommended)) {
    routes[0]!.recommended = true;
  }

  return routes;
}

/**
 * 执行出金
 *
 * 步骤（MUSD 出金场景）：
 *   1. MUSD 回收（Privy SPL Transfer：用户 → 温钱包）
 *   2. 等待回收确认
 *   3. Safeheron 链上出金（热钱包 → 用户外部地址）
 */
export async function executeWithdrawal(env: Env, params: WithdrawalParams): Promise<WithdrawalResult> {
  const route = selectWithdrawalRoute(params.toChain, params.fromToken, params.toToken, params.preferredRoute);

  try {
    let musdReclaimTxHash: string | undefined;
    let chainOutTxHash: string | undefined;

    // Step 1: MUSD 回收（仅 MUSD 出金）
    if (params.fromToken === 'MUSD' && params.userSolanaAddress) {
      musdReclaimTxHash = await reclaimMusd(env, {
        userSolanaAddress: params.userSolanaAddress,
        amount: params.amount,
        userId: params.userId,
        withdrawalId: params.withdrawalId,
      });
    }

    // Step 2: 链上出金
    if (route === 'direct') {
      const txService = createTransactionService(env);
      const hotWallet = getHotWalletConfig(env, params.toChain);
      if (!hotWallet) throw new Error(`No hot wallet configured for chain: ${params.toChain}`);

      const coin = CHAIN_TO_COIN[params.toChain]?.(params.toToken) ?? params.toToken;
      const chainType = CHAIN_TYPE[params.toChain] ?? params.toChain.toUpperCase();

      let tx;
      try {
        tx = await txService.withdraw({
          hotWalletId: hotWallet.walletId,
          hotWalletAddress: hotWallet.address,
          toAddress: params.toAddress,
          coin,
          chainType,
          amount: params.amount,
          idempotencyKey: `withdraw:${params.withdrawalId}`,
        });
      } catch (sfErr: any) {
        // 错误富化：出金热钱包（地址+accountKey）、币种、目的地，直接透传给调用方日志
        const ctx = `fromWallet=${hotWallet.address} (accountKey=${hotWallet.walletId}) coin=${coin} to=${params.toAddress} amount=${params.amount}`;
        console.error(`[WithdrawalRouter] Safeheron create failed: ${sfErr?.message} | ${ctx}`);
        throw new Error(`${sfErr?.message ?? sfErr} | ${ctx}`);
      }
      chainOutTxHash = tx.txHash;

    } else if (route === 'swap') {
      // Solana 同链换币后出金
      const jupiter = createJupiterSwapService(env);
      const userSolanaWalletId = await env.stateStore?.get(`solana:wallet:id:${params.userId}`);
      if (!userSolanaWalletId) throw new Error('User Solana wallet not found');

      const swapResult = await jupiter.swap({
        walletId: userSolanaWalletId,
        fromSymbol: params.fromToken === 'MUSD' ? 'USDC' : params.fromToken,
        toSymbol: params.toToken,
        humanAmount: params.amount,
      });
      chainOutTxHash = swapResult.txHash;

    } else {
      // DeBridge：写入 KV pending，由 auto-bridge cron 处理
      if (env.stateStore) {
        await env.stateStore!.put(
          `bridge:pending:withdrawal:${params.withdrawalId}`,
          JSON.stringify({
            userId: params.userId,
            toChain: params.toChain,
            toToken: params.toToken,
            toAddress: params.toAddress,
            amount: params.amount,
            withdrawalId: params.withdrawalId,
            createdAt: new Date().toISOString(),
          }),
          { expirationTtl: 86400 },
        );
      }
      return { route, musdReclaimTxHash, status: 'pending' };
    }

    return { route, musdReclaimTxHash, chainOutTxHash, status: 'success' };
  } catch (e: any) {
    console.error('[WithdrawalRouter] executeWithdrawal error:', e);
    return { route, status: 'failed', error: e.message };
  }
}

/**
 * MUSD 回收：用户 Solana 地址(Privy 签名) → MUSD 管理钱包（§4.5 / §2.3）
 * 目标优先 musd_manager 平台钱包地址，未配置则回落 SAFEHERON_WARM_WALLET_SOLANA_ADDRESS。
 * 用户钱包由 Privy 托管，转出由 Privy 签名（§2.3 出金 MUSD 回收 = Privy）。
 */
async function reclaimMusd(
  env: Env,
  params: { userSolanaAddress: string; amount: string; userId: string; withdrawalId?: string },
): Promise<string> {
  const { transferMusd } = await import('./musd');
  const { getPlatformWallet, PlatformWalletType, assertUserAddressSigner } = await import('./platform-wallet');

  // 红线：用户子地址转出必须 Privy 签名
  assertUserAddressSigner('privy', '出金 MUSD 回收');

  // 目标：MUSD 管理钱包（回落温钱包）
  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER);
  const destAddress = manager?.address ?? (env as any).SAFEHERON_WARM_WALLET_SOLANA_ADDRESS;
  if (!destAddress) {
    throw new Error('MUSD 回收目标未配置：musd_manager 钱包与 SAFEHERON_WARM_WALLET_SOLANA_ADDRESS 均缺失');
  }

  // SECURITY/正确性：params.amount 是**人类可读十进制**（"10" = 10 MUSD），不是 microunits ——
  // 原注释写反了，而代码一直在 ×1e6，是注释错、代码对。
  // 原实现用 parseFloat：`"0x10"` 会被读成 0（回收 0 MUSD），而下面链上出金腿用的是
  // params.amount 原始字符串（把 "0x10" 原样发给通道），两条腿对同一个字段解释不一致。
  // 改为单一解析器 + 格式校验，非法值直接抛（由 executeWithdrawal 的 catch 收成
  // status:'failed'），绝不出现"回收 0 却照付"。
  const amountMicro = parseDecimalAmount(params.amount, MUSD_DECIMALS, { field: 'amount' });

  // §5.1/§7.7：回收写统一任务日志（审计；失败不进共享重试队列，由出金流程自身兜底解冻）
  let taskNo: string | null = null;
  if (env.D1_SAFEHERON_DATABASE) {
    try {
      const { drizzle: drzlR } = await import('drizzle-orm/d1');
      const { createTask } = await import('./taskLog');
      taskNo = await createTask(drzlR(env.D1_SAFEHERON_DATABASE), {
        taskType: 'recycle', signProvider: 'privy', userId: params.userId,
        amount: amountMicro.toString(), currency: 'MUSD', chainId: 'SOL',
        fromAddr: params.userSolanaAddress, toAddr: destAddress,
        refTable: 'withdrawals', refId: params.withdrawalId, tokenId: 'SOL_MUSD',
        metadata: { kind: 'withdrawal_reclaim', tradeAccountId: params.userId, withdrawalId: params.withdrawalId },
      });
    } catch { /* ignore */ }
  }

  try {
    const txHash = await transferMusd(env, amountMicro, params.userId, destAddress, params.withdrawalId);
    if (taskNo && env.D1_SAFEHERON_DATABASE) {
      try {
        const { drizzle: drzlR2 } = await import('drizzle-orm/d1');
        const { markConfirmed } = await import('./taskLog');
        await markConfirmed(drzlR2(env.D1_SAFEHERON_DATABASE), taskNo, txHash);
      } catch { /* ignore */ }
    }
    return txHash;
  } catch (err: any) {
    if (taskNo && env.D1_SAFEHERON_DATABASE) {
      try {
        const { drizzle: drzlR3 } = await import('drizzle-orm/d1');
        const { markFailedFinal } = await import('./taskLog');
        await markFailedFinal(drzlR3(env.D1_SAFEHERON_DATABASE), taskNo, err.message);
      } catch { /* ignore */ }
    }
    throw err;
  }
}
