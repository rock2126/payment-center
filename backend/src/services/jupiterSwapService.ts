/**
 * Jupiter V6 Swap Service
 *
 * 封装 Jupiter Quote API + Swap API，适用于：
 *   - 入金归集：任意 Solana Token → USDC
 *   - 出金：USDC → 目标代币（SOL / 其他 SPL）
 *   - MUSD ↔ USDC 兑换
 *
 * API Base: https://lite-api.jup.ag/swap/v1
 */

import { Connection } from '@solana/web3.js';
import { PrivyClient } from '@privy-io/node';
import type { AuthorizationContext } from '@privy-io/node';
import type { Env } from '../index';
import { recordJupiterRateLimit } from '../utils/api-usage-tracker';
import { parseDecimalAmount, formatBaseUnits } from '../utils/amount';
import { isPrivySponsorEnabled, isSafeToFallback } from './privy-sponsor';

const JUPITER_API_URL = 'https://lite-api.jup.ag/swap/v1';

// 常用 Solana Token Mints
export const SOL_TOKEN_MINTS: Record<string, { mint: string; decimals: number }> = {
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  USDT: { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  SOL:  { mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  MUSD: { mint: 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd', decimals: 6 },
};

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: unknown[];
  contextSlot?: number;
  timeTaken?: number;
}

export interface SwapResult {
  txHash: string;
  inputAmount: string;
  outputAmount: string;
  inputToken: string;
  outputToken: string;
  priceImpactPct: string;
}

export class JupiterSwapService {
  constructor(private readonly env: Env) {}

  private getConnection(): Connection {
    const rpc = `https://rpc.ankr.com/solana/${this.env.ANKR_API_KEY}`;
    return new Connection(rpc, 'confirmed');
  }

  private getPrivyClient(): PrivyClient {
    return new PrivyClient({
      appId: this.env.PRIVY_APP_ID ?? '',
      appSecret: this.env.PRIVY_APP_SECRET ?? '',
    });
  }

  private getAuthContext(): AuthorizationContext {
    const key = this.env.SESSION_SIGNER_PRIVATE_KEY ?? '';
    const privateKey = key.startsWith('wallet-auth:') ? key.slice('wallet-auth:'.length) : key;
    return { authorization_private_keys: [privateKey] };
  }

  /**
   * 获取最优报价
   * @param inputMint  输入代币 mint 地址
   * @param outputMint 输出代币 mint 地址
   * @param amount     输入数量（最小单位，整数字符串）
   * @param slippageBps 滑点 bps，默认 50（0.5%）
   */
  async getQuote(
    inputMint: string,
    outputMint: string,
    amount: string,
    slippageBps = 50,
  ): Promise<JupiterQuote> {
    const url = new URL(`${JUPITER_API_URL}/quote`);
    url.searchParams.set('inputMint', inputMint);
    url.searchParams.set('outputMint', outputMint);
    url.searchParams.set('amount', amount);
    url.searchParams.set('slippageBps', slippageBps.toString());

    const res = await fetch(url.toString());
    recordJupiterRateLimit(this.env.D1_SAFEHERON_DATABASE, res).catch(() => {});
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Jupiter quote failed: ${res.status} ${text}`);
    }
    return res.json() as Promise<JupiterQuote>;
  }

  /**
   * 获取报价（通过人类可读 token symbol）
   */
  async getQuoteBySymbol(
    fromSymbol: string,
    toSymbol: string,
    humanAmount: string,
    slippageBps = 50,
  ): Promise<{ quote: JupiterQuote; estimatedOut: string; estimatedFeeUsd: string }> {
    const inToken = SOL_TOKEN_MINTS[fromSymbol.toUpperCase()];
    const outToken = SOL_TOKEN_MINTS[toSymbol.toUpperCase()];
    if (!inToken || !outToken) throw new Error(`Unknown token: ${fromSymbol} or ${toSymbol}`);

    // 转换为最小单位。
    // SECURITY: 原来是 BigInt(Math.round(parseFloat(x) * 10**decimals))：`"NaN"`/`""` 会抛、
    // `"0x…"` 被读成 0、超过 2^53 的值先经 float 已丢精度。改为精确字符串→bigint。
    const amountRaw = parseDecimalAmount(humanAmount, inToken.decimals, { field: 'humanAmount' }).toString();
    const quote = await this.getQuote(inToken.mint, outToken.mint, amountRaw, slippageBps);

    const outHuman = (BigInt(quote.outAmount) / BigInt(10 ** outToken.decimals)).toString();
    // priceImpactPct 来自 Jupiter，是比率不是金额，仅用于展示；但要防它把展示值变成 "NaN"。
    const rawImpact = Number(quote.priceImpactPct ?? '0');
    const priceImpact = Number.isFinite(rawImpact) ? rawImpact : 0;
    const humanForFee = Number(formatBaseUnits(parseDecimalAmount(humanAmount, inToken.decimals, { field: 'humanAmount' }), inToken.decimals));
    const estimatedFeeUsd = (humanForFee * priceImpact / 100).toFixed(4);

    return { quote, estimatedOut: outHuman, estimatedFeeUsd };
  }

  /**
   * 执行 Swap（Privy 服务端钱包签名）
   *
   * @param walletId   Privy 钱包 ID（服务端钱包）
   * @param quote      来自 getQuote 的报价对象
   */
  async executeSwap(walletId: string, quote: JupiterQuote): Promise<SwapResult> {
    const privy = this.getPrivyClient();
    const _connection = this.getConnection(); // reserved for future confirmTransaction

    // 1. 向 Jupiter 请求序列化交易
    const swapRes = await fetch(`${JUPITER_API_URL}/swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: await this.getWalletAddress(walletId),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: 'auto',
      }),
    });

    recordJupiterRateLimit(this.env.D1_SAFEHERON_DATABASE, swapRes).catch(() => {});
    if (!swapRes.ok) {
      const text = await swapRes.text();
      throw new Error(`Jupiter swap API failed: ${swapRes.status} ${text}`);
    }

    const { swapTransaction } = await swapRes.json() as { swapTransaction: string };

    // 2. Privy 服务端钱包签名并广播（默认 Privy sponsor 代付 gas；被明确 4xx 拒绝才回落钱包自付）
    let result: { hash?: string | null } | null = null;
    if (isPrivySponsorEnabled(this.env)) {
      try {
        result = await privy.wallets().solana().signAndSendTransaction(
          walletId,
          {
            caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
            transaction: swapTransaction,
            sponsor: true,
          },
        );
      } catch (e: any) {
        if (!isSafeToFallback(e)) throw e;
        console.warn(`[JupiterSwap] sponsor 被拒（${e.status}），回落钱包自付 gas: ${e.message}`);
      }
    }
    if (!result) {
      result = await privy.wallets().solana().signAndSendTransaction(
        walletId,
        {
          caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          transaction: swapTransaction,
        },
      );
    }
    const txHash = result.hash;
    if (!txHash) throw new Error('Privy did not return tx hash for Jupiter swap');

    const inToken = Object.values(SOL_TOKEN_MINTS).find(t => t.mint === quote.inputMint);
    const outToken = Object.values(SOL_TOKEN_MINTS).find(t => t.mint === quote.outputMint);

    return {
      txHash,
      inputAmount: quote.inAmount,
      outputAmount: quote.outAmount,
      inputToken: inToken ? Object.keys(SOL_TOKEN_MINTS).find(k => SOL_TOKEN_MINTS[k]?.mint === quote.inputMint) ?? quote.inputMint : quote.inputMint,
      outputToken: outToken ? Object.keys(SOL_TOKEN_MINTS).find(k => SOL_TOKEN_MINTS[k]?.mint === quote.outputMint) ?? quote.outputMint : quote.outputMint,
      priceImpactPct: quote.priceImpactPct,
    };
  }

  /**
   * 一键 Swap（quote + execute）
   */
  async swap(params: {
    walletId: string;
    fromSymbol: string;
    toSymbol: string;
    humanAmount: string;
    slippageBps?: number;
  }): Promise<SwapResult> {
    const { quote } = await this.getQuoteBySymbol(
      params.fromSymbol,
      params.toSymbol,
      params.humanAmount,
      params.slippageBps ?? 50,
    );
    return this.executeSwap(params.walletId, quote);
  }

  private async getWalletAddress(walletId: string): Promise<string> {
    const cached = await this.env.stateStore?.get(`solana:wallet:address:${walletId}`);
    if (cached) return cached;

    const privy = this.getPrivyClient();
    const wallet = await privy.wallets().get(walletId);
    return (wallet as any).address ?? '';
  }
}

export function createJupiterSwapService(env: Env): JupiterSwapService {
  return new JupiterSwapService(env);
}
