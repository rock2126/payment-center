/**
 * Solana USDC 扣款服务
 * 
 * 功能：跨链完成后，从用户 Solana USDC 扣除 gas 费用和手续费到 GOV 钱包
 */

import { Connection, PublicKey, Transaction, SystemProgram, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { getAssociatedTokenAddress, createTransferInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PrivyClient } from '@privy-io/node';
import type { AuthorizationContext } from '@privy-io/node';

// GOV 钱包地址（治理钱包，用于收取费用）
const GOV_WALLET_ADDRESS = 'Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf';

// Solana USDC Token Mint Address
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export interface FeeChargeParams {
  userId: string;
  userWalletId: string;
  userSolanaAddress: string;
  gasFeeUSD: number; // gas 费用（USD）
  bridgeFeeUSD: number; // DeBridge 手续费（USD）
  chain: string; // 源链（用于日志）
  orderId?: string; // DeBridge 订单 ID
}

export interface FeeChargeResult {
  success: boolean;
  txHash?: string;
  totalFeeUSD?: number;
  totalFeeUSDC?: string; // USDC 最小单位
  error?: string;
}

/**
 * 从用户 Solana USDC 扣除费用到 GOV 钱包
 */
export async function chargeFeeToGov(
  privyClient: PrivyClient,
  authContext: AuthorizationContext,
  rpcUrl: string,
  params: FeeChargeParams
): Promise<FeeChargeResult> {
  const {
    userId,
    userWalletId,
    userSolanaAddress,
    gasFeeUSD,
    bridgeFeeUSD,
    chain,
    orderId,
  } = params;

  try {
    // 计算总费用（USD）
    const totalFeeUSD = gasFeeUSD + bridgeFeeUSD;
    
    // 转换为 USDC 最小单位（6 decimals）
    const totalFeeUSDC = Math.ceil(totalFeeUSD * 1_000_000); // 向上取整
    
    if (totalFeeUSDC <= 0) {
      console.log(`[FeeCharge] No fee to charge for user ${userId}`);
      return {
        success: true,
        totalFeeUSD: 0,
        totalFeeUSDC: '0',
      };
    }

    console.log(`[FeeCharge] Charging fee from user ${userId}:`);
    console.log(`  - Gas Fee: $${gasFeeUSD.toFixed(6)}`);
    console.log(`  - Bridge Fee: $${bridgeFeeUSD.toFixed(6)}`);
    console.log(`  - Total: $${totalFeeUSD.toFixed(6)} (${totalFeeUSDC} USDC base units)`);
    console.log(`  - From: ${userSolanaAddress}`);
    console.log(`  - To: ${GOV_WALLET_ADDRESS} (GOV Wallet)`);

    // 创建 Solana 连接
    const connection = new Connection(rpcUrl, 'confirmed');

    // 获取用户和 GOV 的 USDC ATA
    const usdcMint = new PublicKey(USDC_MINT);
    const userPubkey = new PublicKey(userSolanaAddress);
    const govPubkey = new PublicKey(GOV_WALLET_ADDRESS);

    const userUsdcAta = await getAssociatedTokenAddress(
      usdcMint,
      userPubkey
    );

    const govUsdcAta = await getAssociatedTokenAddress(
      usdcMint,
      govPubkey
    );

    console.log(`[FeeCharge] User USDC ATA: ${userUsdcAta.toBase58()}`);
    console.log(`[FeeCharge] GOV USDC ATA: ${govUsdcAta.toBase58()}`);

    // 检查用户 USDC 余额
    const userUsdcBalance = await connection.getTokenAccountBalance(userUsdcAta);
    const userBalanceUSDC = parseInt(userUsdcBalance.value.amount);

    console.log(`[FeeCharge] User USDC balance: ${userBalanceUSDC} (${(userBalanceUSDC / 1_000_000).toFixed(6)} USDC)`);

    if (userBalanceUSDC < totalFeeUSDC) {
      console.error(`[FeeCharge] Insufficient USDC balance: ${userBalanceUSDC} < ${totalFeeUSDC}`);
      return {
        success: false,
        error: `Insufficient USDC balance: has ${(userBalanceUSDC / 1_000_000).toFixed(6)}, needs ${(totalFeeUSDC / 1_000_000).toFixed(6)}`,
        totalFeeUSD,
        totalFeeUSDC: totalFeeUSDC.toString(),
      };
    }

    // 构建转账交易
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('finalized');

    const transaction = new Transaction({
      feePayer: userPubkey,
      blockhash,
      lastValidBlockHeight,
    });

    // 添加 USDC 转账指令
    const transferInstruction = createTransferInstruction(
      userUsdcAta, // source
      govUsdcAta, // destination
      userPubkey, // owner
      BigInt(totalFeeUSDC), // amount
      [], // multiSigners
      TOKEN_PROGRAM_ID
    );

    transaction.add(transferInstruction);

    console.log(`[FeeCharge] Signing transaction with Privy...`);

    // 使用 Privy 签名交易
    const serializedTx = transaction.serialize({
      requireAllSignatures: false,
      verifySignatures: false,
    });

    const signedTxResponse = await privyClient.wallets().solana().signTransaction(
      userWalletId,
      {
        authorization_context: authContext,
        params: {
          transaction: Buffer.from(serializedTx).toString('base64'),
        },
      }
    );

    const signedTxBuffer = Buffer.from(signedTxResponse.signed_transaction, 'base64');

    console.log(`[FeeCharge] Broadcasting transaction...`);

    // 发送交易
    const signature = await connection.sendRawTransaction(signedTxBuffer, {
      skipPreflight: false,
      preflightCommitment: 'confirmed',
    });

    console.log(`[FeeCharge] Transaction sent: ${signature}`);

    // 等待确认
    const confirmation = await connection.confirmTransaction({
      signature,
      blockhash,
      lastValidBlockHeight,
    }, 'confirmed');

    if (confirmation.value.err) {
      console.error(`[FeeCharge] Transaction failed:`, confirmation.value.err);
      return {
        success: false,
        error: `Transaction failed: ${JSON.stringify(confirmation.value.err)}`,
        totalFeeUSD,
        totalFeeUSDC: totalFeeUSDC.toString(),
      };
    }

    console.log(`[FeeCharge] ✅ Fee charged successfully: $${totalFeeUSD.toFixed(6)} (${totalFeeUSDC} USDC)`);
    console.log(`[FeeCharge] Transaction: https://solscan.io/tx/${signature}`);

    return {
      success: true,
      txHash: signature,
      totalFeeUSD,
      totalFeeUSDC: totalFeeUSDC.toString(),
    };

  } catch (error: any) {
    console.error(`[FeeCharge] Error charging fee:`, error);
    return {
      success: false,
      error: error.message || String(error),
      totalFeeUSD: params.gasFeeUSD + params.bridgeFeeUSD,
    };
  }
}

/**
 * 计算 gas 费用（USD）
 * 根据链和实际消耗的 gas 计算
 */
export async function calculateGasFeeUSD(
  params: {
    chain: string;
    nativeAmount: string; // native token 数量（如 ETH, TRX, BNB）
  },
  env?: any
): Promise<number> {
  const { chain, nativeAmount } = params;
  const amountFloat = parseFloat(nativeAmount);
  
  // 获取实时价格
  const nativePriceUSD = await getNativeTokenPriceUSD(chain, env);
  
  const gasFeeUSD = amountFloat * nativePriceUSD;
  console.log(`[FeeCalc] Gas fee: ${nativeAmount} ${chain} × $${nativePriceUSD} = $${gasFeeUSD.toFixed(6)}`);
  
  return gasFeeUSD;
}

/**
 * 从 DeBridge API 响应中提取手续费
 */
export function extractBridgeFeeUSD(debridgeQuote: any): number {
  try {
    // DeBridge 的手续费 = 输入金额 - 输出金额
    const inputAmount = parseFloat(debridgeQuote.estimation?.srcChainTokenIn?.amount || '0');
    const outputAmount = parseFloat(debridgeQuote.estimation?.dstChainTokenOut?.recommendedAmount || '0');
    const inputDecimals = debridgeQuote.estimation?.srcChainTokenIn?.decimals || 6;
    const outputDecimals = debridgeQuote.estimation?.dstChainTokenOut?.decimals || 6;

    // 转换为 USD（假设稳定币 1:1）
    const inputUSD = inputAmount / Math.pow(10, inputDecimals);
    const outputUSD = outputAmount / Math.pow(10, outputDecimals);

    const feeUSD = Math.max(0, inputUSD - outputUSD);

    console.log(`[FeeCalc] Bridge fee: ${inputUSD.toFixed(6)} - ${outputUSD.toFixed(6)} = ${feeUSD.toFixed(6)} USD`);

    return feeUSD;
  } catch (error) {
    console.error(`[FeeCalc] Error extracting bridge fee:`, error);
    return 0;
  }
}

/**
 * CoinGecko API Token ID 映射
 */
const COINGECKO_TOKEN_IDS: Record<string, string> = {
  'ethereum': 'ethereum',
  'arbitrum': 'ethereum', // Arbitrum uses ETH
  'bsc': 'binancecoin',
  'tron': 'tron',
  'polygon': 'matic-network',
  'base': 'ethereum', // Base uses ETH
  'optimism': 'ethereum', // Optimism uses ETH
  'avalanche': 'avalanche-2',
};

/**
 * 价格缓存接口
 */
interface PriceCache {
  price: number;
  timestamp: number;
}

/**
 * 从 CoinGecko API 获取 native token 的实时价格
 * 使用 KV 缓存（5分钟），减少 API 调用
 */
export async function getNativeTokenPriceUSD(
  chain: string,
  env?: any // Env type with KV binding
): Promise<number> {
  const chainLower = chain.toLowerCase();
  const coinGeckoId = COINGECKO_TOKEN_IDS[chainLower];
  
  if (!coinGeckoId) {
    throw new Error(`[PriceAPI] Unsupported chain: ${chain}`);
  }

  // 1. 尝试从 KV 缓存读取（5分钟有效期）
  const cacheKey = `price:cache:${coinGeckoId}`;
  const CACHE_TTL = 5 * 60 * 1000; // 5分钟

  if (env?.KV) {
    try {
      const cachedData = await env.KV.get(cacheKey);
      if (cachedData) {
        const cache: PriceCache = JSON.parse(cachedData);
        const age = Date.now() - cache.timestamp;
        
        if (age < CACHE_TTL) {
          console.log(`[PriceAPI] Using cached price for ${coinGeckoId}: $${cache.price} (age: ${Math.floor(age / 1000)}s)`);
          return cache.price;
        }
      }
    } catch (cacheError: any) {
      console.warn(`[PriceAPI] Cache read error:`, cacheError.message);
    }
  }

  // 2. 调用 CoinGecko API 获取实时价格
  try {
    console.log(`[PriceAPI] Fetching live price for ${coinGeckoId} from CoinGecko...`);
    
    const url = `https://api.coingecko.com/api/v3/simple/price?ids=${coinGeckoId}&vs_currencies=usd`;
    const response = await fetch(url, {
      headers: {
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`CoinGecko API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as Record<string, { usd: number }>;
    const price = data[coinGeckoId]?.usd;

    if (!price || price <= 0) {
      throw new Error(`Invalid price data for ${coinGeckoId}`);
    }

    console.log(`[PriceAPI] ✅ Live price for ${coinGeckoId}: $${price}`);

    // 3. 保存到 KV 缓存
    if (env?.KV) {
      try {
        const cacheData: PriceCache = {
          price,
          timestamp: Date.now(),
        };
        await env.KV.put(cacheKey, JSON.stringify(cacheData), {
          expirationTtl: 600, // 10分钟后自动删除
        });
        console.log(`[PriceAPI] Cached price for ${coinGeckoId}`);
      } catch (cacheError: any) {
        console.warn(`[PriceAPI] Cache write error:`, cacheError.message);
      }
    }

    return price;

  } catch (error: any) {
    console.error(`[PriceAPI] ❌ Failed to fetch price for ${coinGeckoId}:`, error.message);
    
    throw new Error(`Failed to fetch price for ${chain}: ${error.message}`)
}
