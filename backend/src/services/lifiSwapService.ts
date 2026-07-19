/**
 * LiFi Swap Service
 * 
 * 使用 LiFi SDK 将 Solana 上的非 USDC 代币自动 swap 成 USDC
 * 
 * 流程:
 * 1. 检测到 Solana 上的非 USDC 充值 (如 USDT, SOL)
 * 2. 调用 LiFi getQuote API 获取报价
 * 3. 获取交易数据
 * 4. 使用 Privy Server Wallet 签名
 * 5. 发送交易到链上
 * 
 * LiFi 支持 Solana 同链 swap (通过 Jupiter 等 DEX 聚合)
 */

import type { Env } from '../index';
import { PrivyClient } from '@privy-io/node';

// LiFi API Base URL
const LIFI_API_URL = 'https://li.quest/v1';

// LiFi Solana Chain ID (different from standard chain IDs)
const LIFI_SOLANA_CHAIN_ID = 1151111081099710;

// Solana Token Mints
const SOLANA_TOKENS = {
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  SOL: 'So11111111111111111111111111111111111111112',
};

// LiFi Integrator Config (rotate to avoid rate limits)
// 与前端 lifiConfig.ts 保持同步
const LIFI_INTEGRATORS = [
  { name: 'm1', apiKey: '0c0399a9-61bb-401b-9ccd-88de4b22e9c0.fd2cc714-1e85-438e-98d6-91e7a044b226' },
  { name: 'm2', apiKey: 'c3aef4e7-967b-42d8-b773-9395dbf0ac11.b2b1e2c0-1d97-471c-9278-b91040dc8de0' },
  { name: 'm3', apiKey: '4d465dea-3554-4f85-9a3e-4442388ab3bf.b45ef6e7-f8c2-472a-b058-602e7ed57567' },
  { name: 'm4', apiKey: '15d1648e-cc90-4426-b723-b17fbacfbf82.48e55d69-f8b0-4607-af61-1593ebd71bd8' },
  { name: 'm5', apiKey: 'f33beff2-ae5d-4b11-8680-4566e30b0584.bf2c6fa7-ac5f-4e5f-8e60-263793c02c45' },
  { name: 'm6', apiKey: '45a577f4-117f-4f6d-805b-c3a49de5fbe1.6d724b10-c870-49f5-99df-0531a871413a' },
  { name: 'm7', apiKey: '40a80666-eff9-4828-ab32-27fa5e22ac9f.e1a6bd9b-8363-4649-8ca6-08f4405ac708' },
  { name: 'm8', apiKey: '39c55617-f1b9-4251-bc51-8e011aa10276.b0c267e1-eb26-43e1-890a-2b87ce06fc64' },
  { name: 'm9', apiKey: 'e52b6e9d-f12a-42b3-8104-b2ae9a3a35bb.0c7750c4-c24e-4de6-85db-708c4d373b1e' },
  { name: 'm10', apiKey: 'e2db5dfe-2693-4c91-9375-ef691bd8c79f.38fe301e-9ef5-489a-8dd2-6e5a15e528cd' },
];

interface SwapResult {
  success: boolean;
  inputToken: string;
  inputAmount: string;
  outputToken: string;
  outputAmount: string;
  txHash?: string;
  error?: string;
}

interface LiFiQuoteResponse {
  id: string;
  type: string;
  tool: string;
  action: {
    fromChainId: number;
    toChainId: number;
    fromToken: any;
    toToken: any;
    fromAmount: string;
    slippage: number;
    fromAddress: string;
    toAddress: string;
  };
  estimate: {
    fromAmount: string;
    toAmount: string;
    toAmountMin: string;
    executionDuration: number;
    feeCosts: any[];
    gasCosts: any[];
  };
  transactionRequest?: {
    data: string;
    to: string;
    value: string;
    from: string;
    chainId: number;
  };
  includedSteps?: any[];
  integrator: string;
}

/**
 * LiFi Swap Service for Solana
 */
export class LiFiSwapService {
  private env: Env;

  constructor(env: Env) {
    this.env = env;
  }

  /**
   * 获取当前使用的 integrator (轮换以避免速率限制)
   */
  private getIntegrator() {
    const index = Math.floor(Date.now() / 60000) % LIFI_INTEGRATORS.length;
    return LIFI_INTEGRATORS[index]!; // index 由 % length 保证落在数组范围内
  }

  /**
   * 将非 USDC 代币 swap 成 USDC
   * @param inputMint - 输入代币的 mint 地址
   * @param amount - 输入金额（原始单位，如 1000000 = 1 USDT）
   * @param walletAddress - 用户的 Solana 钱包地址
   * @param walletId - Privy Server Wallet ID（用于签名）
   */
  async swapToUsdc(
    inputMint: string,
    amount: string,
    walletAddress: string,
    walletId: string
  ): Promise<SwapResult> {
    console.log(`[LiFiSwap] Starting swap to USDC:`, {
      inputMint: inputMint.slice(0, 10) + '...',
      amount,
      wallet: walletAddress.slice(0, 10) + '...',
    });

    // 如果已经是 USDC，不需要 swap
    if (inputMint === SOLANA_TOKENS.USDC) {
      console.log(`[LiFiSwap] Already USDC, no swap needed`);
      return {
        success: true,
        inputToken: 'USDC',
        inputAmount: amount,
        outputToken: 'USDC',
        outputAmount: amount,
      };
    }

    try {
      // Step 1: 获取 LiFi 报价和交易数据
      const quote = await this.getQuote(inputMint, amount, walletAddress);

      if (!quote) {
        return {
          success: false,
          inputToken: this.getTokenSymbol(inputMint),
          inputAmount: amount,
          outputToken: 'USDC',
          outputAmount: '0',
          error: 'Failed to get quote from LiFi',
        };
      }

      console.log(`[LiFiSwap] Got quote:`, {
        tool: quote.tool,
        fromAmount: quote.estimate.fromAmount,
        toAmount: quote.estimate.toAmount,
        toAmountMin: quote.estimate.toAmountMin,
      });

      // Step 2: 获取交易数据
      if (!quote.transactionRequest) {
        // 有些情况需要单独获取交易数据
        const stepTx = await this.getStepTransaction(quote.id);
        if (!stepTx) {
          return {
            success: false,
            inputToken: this.getTokenSymbol(inputMint),
            inputAmount: amount,
            outputToken: 'USDC',
            outputAmount: '0',
            error: 'No transaction data returned from LiFi',
          };
        }
        quote.transactionRequest = stepTx;
      }

      console.log(`[LiFiSwap] Got transaction data, signing with Privy...`);

      // Step 3: 使用 Privy Server Wallet 签名并发送
      const txHash = await this.signAndSendWithPrivy(
        quote.transactionRequest!.data,
        walletId
      );

      if (!txHash) {
        return {
          success: false,
          inputToken: this.getTokenSymbol(inputMint),
          inputAmount: amount,
          outputToken: 'USDC',
          outputAmount: '0',
          error: 'Failed to sign and send transaction',
        };
      }

      console.log(`[LiFiSwap] ✅ Swap successful:`, {
        txHash,
        outputAmount: quote.estimate.toAmount,
      });

      return {
        success: true,
        inputToken: this.getTokenSymbol(inputMint),
        inputAmount: amount,
        outputToken: 'USDC',
        outputAmount: quote.estimate.toAmount,
        txHash,
      };
    } catch (error: any) {
      console.error(`[LiFiSwap] Error:`, error);
      return {
        success: false,
        inputToken: this.getTokenSymbol(inputMint),
        inputAmount: amount,
        outputToken: 'USDC',
        outputAmount: '0',
        error: error.message,
      };
    }
  }

  /**
   * 获取 LiFi 报价
   */
  private async getQuote(
    inputMint: string,
    amount: string,
    walletAddress: string
  ): Promise<LiFiQuoteResponse | null> {
    const integrator = this.getIntegrator();

    const params = new URLSearchParams({
      fromChain: LIFI_SOLANA_CHAIN_ID.toString(),
      toChain: LIFI_SOLANA_CHAIN_ID.toString(),
      fromToken: inputMint,
      toToken: SOLANA_TOKENS.USDC,
      fromAmount: amount,
      fromAddress: walletAddress,
      toAddress: walletAddress,
      slippage: '0.03', // 3% slippage
      integrator: integrator.name,
      order: 'FASTEST', // 或 CHEAPEST
    });

    const url = `${LIFI_API_URL}/quote?${params.toString()}`;
    console.log(`[LiFiSwap] Fetching quote with integrator: ${integrator.name}`);

    try {
      const response = await fetch(url, {
        headers: {
          'Content-Type': 'application/json',
          'x-lifi-api-key': integrator.apiKey,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[LiFiSwap] Quote error: ${response.status} - ${errorText}`);
        return null;
      }

      return await response.json() as LiFiQuoteResponse;
    } catch (error: any) {
      console.error(`[LiFiSwap] Quote fetch error:`, error);
      return null;
    }
  }

  /**
   * 获取步骤的交易数据（当 quote 没有包含交易数据时使用）
   */
  private async getStepTransaction(stepId: string): Promise<any | null> {
    const integrator = this.getIntegrator();

    const url = `${LIFI_API_URL}/step/${stepId}/transaction`;
    
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-lifi-api-key': integrator.apiKey,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[LiFiSwap] Step transaction error: ${response.status} - ${errorText}`);
        return null;
      }

      const result = await response.json() as any;
      return result.transactionRequest;
    } catch (error: any) {
      console.error(`[LiFiSwap] Step transaction fetch error:`, error);
      return null;
    }
  }

  /**
   * 使用 Privy Server Wallet 签名并发送 Solana 交易
   */
  private async signAndSendWithPrivy(
    transactionData: string,
    walletId: string
  ): Promise<string | null> {
    try {
      const privyAppId = this.env.PRIVY_APP_ID;
      const privyAppSecret = this.env.PRIVY_APP_SECRET;

      if (!privyAppId || !privyAppSecret) {
        console.error(`[LiFiSwap] Missing Privy credentials`);
        return null;
      }
      
      if (!transactionData) {
        console.error(`[LiFiSwap] No transaction data to sign`);
        return null;
      }

      // 使用 Privy Node SDK 签名 Solana 交易
      // PrivyClient 构造函数吃单个 config 对象，不是两个位置参数（之前这样传参一直是错的，
      // 参照 jupiterSwapService.ts 的 getPrivyClient() 用法修正）
      const privyNode = new PrivyClient({ appId: privyAppId, appSecret: privyAppSecret });

      // 准备 authorization context（使用 session signer）
      const authContext = {
        authorization_private_keys: [
          this.env.SESSION_SIGNER_PRIVATE_KEY?.startsWith('wallet-auth:')
            ? this.env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
            : this.env.SESSION_SIGNER_PRIVATE_KEY || '',
        ],
      };

      console.log(`[LiFiSwap] Signing with Privy SDK, walletId: ${walletId.slice(0, 10)}...`);

      // 调用 Privy Solana signAndSendTransaction
      const result = await privyNode.wallets().solana().signAndSendTransaction(
        walletId,
        {
          caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', // Mainnet
          transaction: transactionData, // base64 encoded transaction
          authorization_context: authContext,
          sponsor: true, // 启用 gas sponsorship
        }
      );

      console.log(`[LiFiSwap] Transaction sent successfully, hash: ${result.hash}`);
      return result.hash;
    } catch (error: any) {
      console.error(`[LiFiSwap] Privy sign error:`, error);
      return null;
    }
  }

  /**
   * 根据 mint 地址获取代币符号
   */
  private getTokenSymbol(mint: string): string {
    if (mint === SOLANA_TOKENS.USDC) return 'USDC';
    if (mint === SOLANA_TOKENS.USDT) return 'USDT';
    if (mint === SOLANA_TOKENS.SOL) return 'SOL';
    return mint.slice(0, 8);
  }

  /**
   * 检查是否需要 swap（非 USDC 代币）
   */
  static needsSwap(tokenSymbol: string): boolean {
    return tokenSymbol !== 'USDC';
  }

  /**
   * 获取代币的 mint 地址
   */
  static getTokenMint(tokenSymbol: string): string | null {
    const mints: Record<string, string> = {
      USDC: SOLANA_TOKENS.USDC,
      USDT: SOLANA_TOKENS.USDT,
      SOL: SOLANA_TOKENS.SOL,
    };
    return mints[tokenSymbol] || null;
  }
}

export default LiFiSwapService;
