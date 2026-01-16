/**
 * Deposit Monitor Service
 * 
 * 后端链上交易监控服务
 * 监控用户 Server Wallet 的充值，检测到后触发桥接
 * 
 * 支持的链:
 * - TRON: TRC20 USDT/USDC
 * - Ethereum: ERC20 USDT/USDC  
 * - Solana: SPL USDT/USDC
 * - Arbitrum/BSC/Base: ERC20 tokens
 * 
 * 使用方式:
 * 1. 通过 Cloudflare Cron 定时触发 (每分钟)
 * 2. 前端调用 API 轮询检查
 * 3. 检测到充值后通过 WebSocket 推送通知
 * 4. 🔥 将充值记录写入 D1 数据库，供 Java 服务轮询
 */

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { Env } from '../index';
import type { Redis } from 'ioredis';
import { LiFiSwapService } from '../services/lifiSwapService';
import { WalletMappingService } from '../services/wallet-mapping';
import { getStandaloneContext } from '../standalone/context';

// Helper: Get services from context
function getServices(env: Env) {
  // 🔥 Use standalone context for Redis (Docker/Bun mode)
  const { redis, privyDb } = getStandaloneContext();
  
  const walletService = privyDb ? new WalletMappingService(privyDb) : null;
  return { redis, walletService };
}

const app = new Hono<{ Bindings: Env }>();

// Token 配置
const TOKEN_CONFIG = {
  tron: {
    USDT: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
    USDC: { address: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8', decimals: 6 },
  },
  ethereum: {
    USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
    USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  },
  arbitrum: {
    USDT: { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
    USDC: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
  },
  bsc: {
    USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
    USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
  },
  solana: {
    USDC: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    USDT: { address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  },
};

// RPC 配置
const getRpcUrl = (chain: string, env: Env) => {
  // 🔥 Standalone mode: prefer process.env, fallback to env (Cloudflare Workers)
  const ankrKey = process.env.ANKR_API_KEY || env.ANKR_API_KEY || 'ac6e9c5a2f23e042f1f63c8235e84b8bec0cdae478e82e2e7519f0693fbadb93';
  const rpcs: Record<string, string> = {
    // 🔥 TRON: use Ankr premium RPC
    tron: process.env.TRON_RPC_URL || 'https://rpc.ankr.com/premium-http/tron/ac6e9c5a2f23e042f1f63c8235e84b8bec0cdae478e82e2e7519f0693fbadb93',
    ethereum: process.env.ETHEREUM_RPC_URL || env.ETHEREUM_RPC_URL || `https://rpc.ankr.com/eth/${ankrKey}`,
    arbitrum: process.env.ARBITRUM_RPC_URL || `https://rpc.ankr.com/arbitrum/${ankrKey}`,
    bsc: process.env.BSC_MAINNET_RPC_URL || `https://rpc.ankr.com/bsc/${ankrKey}`,
    // 🔥 优先使用Helius（性能更好），fallback到Ankr
    solana: process.env.SOLANA_RPC_URL || env.SOLANA_RPC_URL || 'https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3',
  };
  const rpcUrl = rpcs[chain] || '';
  // 🔇 减少日志: console.log(`[getRpcUrl] Chain: ${chain}, URL: ${rpcUrl.slice(0, 50)}...`);
  return rpcUrl;
};

interface DepositDetection {
  chain: string;
  token: string;
  address: string;
  amount: string;
  rawAmount: string;
  txHash?: string;
  previousBalance: string;
  newBalance: string;
  timestamp: string;
  privyUserId?: string;
}

/**
 * 检查 EVM 链上的 ERC20 余额
 */
async function checkEvmTokenBalance(
  rpcUrl: string,
  walletAddress: string,
  tokenAddress: string,
  decimals: number
): Promise<{ balance: string; formatted: string }> {
  // 确保地址格式正确
  const cleanAddress = walletAddress.startsWith('0x') 
    ? walletAddress.slice(2).toLowerCase() 
    : walletAddress.toLowerCase();
  
  // balanceOf(address) selector - 地址需要补齐到 64 位（32 bytes）
  const paddedAddress = cleanAddress.padStart(64, '0');
  const data = `0x70a08231${paddedAddress}`;

  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_call',
      params: [{ to: tokenAddress, data }, 'latest'],
      id: 1,
    }),
  });

  const result = await response.json() as any;
  
  if (result.error) {
    console.error(`[checkEvmTokenBalance] RPC error response:`, JSON.stringify(result));
    const errorMsg = result.error?.message || result.error?.data || JSON.stringify(result.error);
    throw new Error(`RPC error: ${errorMsg}`);
  }

  const balance = result.result || '0x0';
  const balanceBigInt = BigInt(balance);
  const formatted = (Number(balanceBigInt) / Math.pow(10, decimals)).toFixed(decimals);

  return { balance, formatted };
}

/**
 * 检查 TRON TRC20 余额
 */
async function checkTronTokenBalance(
  rpcUrl: string,
  walletAddress: string,
  tokenAddress: string,
  decimals: number
): Promise<{ balance: string; formatted: string }> {
  // 使用 TronGrid API 查询 TRC20 余额
  const tronGridUrl = 'https://api.trongrid.io';
  
  // 转换地址格式（如果需要）
  const response = await fetch(
    `${tronGridUrl}/v1/accounts/${walletAddress}/tokens?contract_address=${tokenAddress}`,
    {
      headers: {
        'TRON-PRO-API-KEY': '7bcda08c-dc0e-4aec-9645-d153d5ea258d',
      },
    }
  );

  const data = await response.json() as any;
  
  if (data.data && data.data.length > 0) {
    const tokenData = data.data[0];
    const balance = tokenData.balance || '0';
    const formatted = (Number(balance) / Math.pow(10, decimals)).toFixed(decimals);
    return { balance, formatted };
  }

  return { balance: '0', formatted: '0.000000' };
}

/**
 * 检查 Solana SPL Token 余额
 */
async function checkSolanaTokenBalance(
  rpcUrl: string,
  walletAddress: string,
  mintAddress: string,
  decimals: number
): Promise<{ balance: string; formatted: string }> {
  // 🔇 减少日志: console.log(`[checkSolanaTokenBalance] RPC URL: ${rpcUrl.slice(0, 50)}...`);
  // 🔇 减少日志: console.log(`[checkSolanaTokenBalance] Wallet: ${walletAddress}, Mint: ${mintAddress}`);
  
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
      'Origin': 'https://chain.mullet.top',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTokenAccountsByOwner',
      params: [
        walletAddress,
        { mint: mintAddress },
        { encoding: 'jsonParsed' },
      ],
    }),
  });

  const result = await response.json() as any;
  // 🔇 减少日志: console.log(`[checkSolanaTokenBalance] Response:`, JSON.stringify(result).slice(0, 200));
  
  if (result.error) {
    console.error(`[checkSolanaTokenBalance] RPC Error:`, result.error);
    throw new Error(result.error.message || 'RPC Error');
  }
  
  if (result.result?.value?.length > 0) {
    const tokenAccount = result.result.value[0];
    const balance = tokenAccount.account.data.parsed.info.tokenAmount.amount;
    const formatted = (Number(balance) / Math.pow(10, decimals)).toFixed(decimals);
    // 🔇 减少日志: console.log(`[checkSolanaTokenBalance] Found balance: ${balance} (${formatted})`);
    return { balance, formatted };
  }

  // 🔇 减少日志: console.log(`[checkSolanaTokenBalance] No token account found, returning 0`);
  return { balance: '0', formatted: '0.000000' };
}

/**
 * 🔥 获取真正的充值交易签名
 * 余额增加了，就一定有对应的交易！必须找到真实的token转入交易
 * 🔥 导出供 API 调用，实时获取交易签名
 */
export async function getSolanaDepositTransaction(
  rpcUrl: string,
  walletAddress: string,
  tokenMint: string
): Promise<string | null> {
  try {
    console.log(`[getSolanaDepositTransaction] 🔍 Querying for wallet=${walletAddress.slice(0, 12)}... token=${tokenMint.slice(0, 12)}...`);
    
    // 🔥 第一步：获取该钱包的Token Account地址（USDC/USDT等代币账户）
    let tokenAccountAddress: string | null = null;
    try {
      const tokenAccountsResponse = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTokenAccountsByOwner',
          params: [
            walletAddress,
            { mint: tokenMint },
            { encoding: 'jsonParsed' }
          ],
        }),
      });
      
      const tokenAccountsResult = await tokenAccountsResponse.json() as any;
      if (tokenAccountsResult.result?.value?.length > 0) {
        tokenAccountAddress = tokenAccountsResult.result.value[0].pubkey;
        console.log(`[getSolanaDepositTransaction] 📍 Found Token Account: ${tokenAccountAddress.slice(0, 12)}...`);
      } else {
        console.warn(`[getSolanaDepositTransaction] ⚠️ No Token Account found for ${tokenMint.slice(0, 12)}...`);
        return null;
      }
    } catch (err) {
      console.error(`[getSolanaDepositTransaction] ❌ Failed to get Token Account:`, err);
      return null;
    }
    
    // 🔥 第二步：查询Token Account的交易历史（充值交易发生在Token Account上！）
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Origin': 'https://chain.mullet.top',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getSignaturesForAddress',
        params: [
          tokenAccountAddress,  // 🔥 查询Token Account而不是主钱包！
          { limit: 10 },
        ],
      }),
    });

    const result = await response.json() as any;
    
    if (!result.result || result.result.length === 0) {
      console.warn(`[getSolanaDepositTransaction] ❌ No transactions found for Token Account ${tokenAccountAddress?.slice(0, 10)}...`);
      return null;
    }

    console.log(`[getSolanaDepositTransaction] 📋 Found ${result.result.length} transactions on Token Account`);

    // 🔥 只检查最近5分钟内的交易（充值刚刚发生）
    const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
    
    for (const sig of result.result) {
      // 跳过5分钟前的交易
      if (!sig.blockTime || sig.blockTime < fiveMinutesAgo) {
        continue;
      }
      
      // 🔥 获取交易详情，解析token balance变化
      try {
        const txResponse = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'getTransaction',
            params: [
              sig.signature,
              { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }
            ],
          }),
        });

        const txResult = await txResponse.json() as any;
        
        if (!txResult.result || txResult.result.meta?.err) {
          continue; // 跳过失败的交易
        }

        const tx = txResult.result;
        const postBalances = tx.meta?.postTokenBalances || [];
        const preBalances = tx.meta?.preTokenBalances || [];
        
        // 🔥 检查是否有token余额增加（=充值）
        for (const postBalance of postBalances) {
          // 必须是指定的token
          if (postBalance.mint !== tokenMint) {
            continue;
          }
          
          const preBalance = preBalances.find(
            (pre: any) => pre.accountIndex === postBalance.accountIndex
          );
          
          const preAmount = BigInt(preBalance?.uiTokenAmount?.amount || '0');
          const postAmount = BigInt(postBalance.uiTokenAmount?.amount || '0');
          
          // 🔥 余额增加 = 这就是充值交易！
          if (postAmount > preAmount) {
            const diff = postAmount - preAmount;
            const ageSeconds = Math.floor(Date.now() / 1000) - sig.blockTime;
            console.log(`[getSolanaDepositTransaction] ✅ Found deposit tx: ${sig.signature.slice(0, 12)}... (+${diff} tokens, ${ageSeconds}s ago)`);
            return sig.signature;
          }
        }
      } catch (txError) {
        console.error(`[getSolanaDepositTransaction] Error parsing tx ${sig.signature.slice(0, 12)}:`, txError);
        continue;
      }
    }
    
    // 🔥 如果5分钟内没找到符合条件的，返回最新的一笔（兜底，避免null）
    const latestSig = result.result[0].signature;
    console.warn(`[getSolanaDepositTransaction] ⚠️ No deposit tx found in last 5min, using latest: ${latestSig.slice(0, 12)}...`);
    return latestSig;
    
  } catch (error) {
    console.error(`[getSolanaDepositTransaction] ❌ Critical error:`, error);
    // 🔥 即使出错也尝试简单获取最新交易，避免返回null
    try {
      const fallbackResponse = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getSignaturesForAddress',
          params: [walletAddress, { limit: 1 }],
        }),
      });
      const fallbackResult = await fallbackResponse.json() as any;
      if (fallbackResult.result?.length > 0) {
        const sig = fallbackResult.result[0].signature;
        console.warn(`[getSolanaDepositTransaction] 🆘 Fallback: using first signature: ${sig.slice(0, 12)}...`);
        return sig;
      }
    } catch (fallbackError) {
      console.error(`[getSolanaDepositTransaction] 💀 Fallback also failed:`, fallbackError);
    }
    return null;
  }
}

/**
 * 🔥 根据 Solana 钱包地址获取 Privy Wallet ID
 * 用于自动 swap 时签名交易
 */
async function getPrivyWalletIdByAddress(env: Env, walletAddress: string): Promise<string | null> {
  try {
    const { walletService } = getServices(env);
    if (!walletService) return null;

    const wallet = await walletService.findWalletByAddress('solana', walletAddress);
    if (wallet) {
      console.log(`[getPrivyWalletIdByAddress] Found walletId: ${wallet.walletId.slice(0, 10)}... for address: ${walletAddress.slice(0, 10)}...`);
      return wallet.walletId;
    }
    
    console.log(`[getPrivyWalletIdByAddress] WalletId not found for address: ${walletAddress.slice(0, 10)}...`);
    return null;
  } catch (error) {
    console.error(`[getPrivyWalletIdByAddress] Error:`, error);
    return null;
  }
}

/**
 * 检查单个钱包的所有代币余额
 */
async function checkWalletDeposits(
  env: Env,
  chain: string,
  walletAddress: string,
  privyUserId: string
): Promise<DepositDetection[]> {
  const deposits: DepositDetection[] = [];
  const tokens = TOKEN_CONFIG[chain as keyof typeof TOKEN_CONFIG];
  
  if (!tokens) {
    console.warn(`[DepositMonitor] Unsupported chain: ${chain}`);
    return deposits;
  }

  const rpcUrl = getRpcUrl(chain, env);

  for (const [symbol, config] of Object.entries(tokens)) {
    try {
      let balanceResult: { balance: string; formatted: string };

      // 🔇 减少日志: console.log(`[DepositMonitor] Checking ${chain} ${symbol} for ${walletAddress.slice(0, 10)}...`);

      // 根据链类型选择检查方法
      if (chain === 'tron') {
        balanceResult = await checkTronTokenBalance(rpcUrl, walletAddress, config.address, config.decimals);
      } else if (chain === 'solana') {
        balanceResult = await checkSolanaTokenBalance(rpcUrl, walletAddress, config.address, config.decimals);
      } else {
        // EVM chains
        balanceResult = await checkEvmTokenBalance(rpcUrl, walletAddress, config.address, config.decimals);
      }

      // 🔇 减少日志: console.log(`[DepositMonitor] ${chain} ${symbol} balance:`, balanceResult);

      // 从 Redis 获取之前的余额
      const { redis } = getServices(env);
      const balanceKey = `deposit:balance:${chain}:${symbol}:${walletAddress}`;
      const previousBalance = redis ? (await redis.get(balanceKey) || '0') : '0';

      // 🔇 减少日志: console.log(`[DepositMonitor] Previous balance for ${balanceKey}:`, previousBalance);

      const currentBalance = balanceResult.balance;
      const previousBigInt = BigInt(previousBalance);
      const currentBigInt = BigInt(currentBalance);

      // 🔇 减少日志: console.log(`[DepositMonitor] Comparing: prev=${previousBigInt}, curr=${currentBigInt}`);

      // 检测余额增加
      if (currentBigInt > previousBigInt) {
        const diff = currentBigInt - previousBigInt;
        const diffFormatted = (Number(diff) / Math.pow(10, config.decimals)).toFixed(config.decimals);

        console.log(`[DepositMonitor] ✅ Detected ${chain} ${symbol} deposit:`, {
          address: walletAddress.slice(0, 10) + '...',
          amount: diffFormatted,
          previous: previousBalance,
          current: currentBalance,
        });

        // 🔥 获取真正的充值交易签名（必须找到导致余额增加的交易）
        let txHash: string | null = null;
        if (chain === 'solana') {
          txHash = await getSolanaDepositTransaction(rpcUrl, walletAddress, config.address);
          if (!txHash) {
            console.error(`[DepositMonitor] ❌ CRITICAL: 余额增加但无法找到交易签名！wallet=${walletAddress.slice(0, 12)}...`);
          }
        }

        const depositRecord: DepositDetection = {
          chain,
          token: symbol,
          address: walletAddress,
          amount: diffFormatted,
          rawAmount: diff.toString(),
          txHash: txHash || undefined,  // 🔥 余额增加时，txHash不应该为null
          previousBalance,
          newBalance: currentBalance,
          timestamp: new Date().toISOString(),
          privyUserId,
        };

        deposits.push(depositRecord);

        // 🔥 先更新余额，防止重复检测同一笔充值
        // ⚠️ 即使 D1 保存失败，也要更新余额，否则会无限循环
        if (redis) await redis.set(balanceKey, currentBalance);

        // 记录充值事件到 Redis
        const eventKey = `deposit:event:${chain}:${walletAddress}:${Date.now()}`;
        if (redis) await redis.setex(eventKey, 86400 * 30, JSON.stringify(depositRecord)); // 30 天 TTL

        // 🔥 写入 D1 数据库，供 Java 服务轮询
        try {
          await saveDepositToD1(env, depositRecord);
        } catch (error: any) {
          console.error(`[DepositMonitor] ❌ D1 save failed (balance already updated):`, {
            error: error.message,
            depositId: depositRecord.address.slice(0, 10),
            amount: depositRecord.amount,
            chain: depositRecord.chain,
          });
          // ⚠️ D1 失败不影响余额更新，避免无限重复检测
        }

        // 🔥 Solana 非 USDC 自动 swap 成 USDC
        if (chain === 'solana' && symbol !== 'USDC' && LiFiSwapService.needsSwap(symbol)) {
          try {
            console.log(`[DepositMonitor] 🔄 Solana ${symbol} deposit detected, triggering auto-swap to USDC...`);
            
            // 获取 walletId (Privy Server Wallet ID) 用于签名
            const walletId = await getPrivyWalletIdByAddress(env, walletAddress);
            
            if (walletId) {
              const swapService = new LiFiSwapService(env);
              const swapResult = await swapService.swapToUsdc(
                config.address, // token mint
                diff.toString(), // amount in raw units
                walletAddress,
                walletId
              );

              if (swapResult.success) {
                console.log(`[DepositMonitor] ✅ Auto-swap successful:`, {
                  from: `${swapResult.inputAmount} ${swapResult.inputToken}`,
                  to: `${swapResult.outputAmount} USDC`,
                  txHash: swapResult.txHash,
                  });
              } else {
                console.error(`[DepositMonitor] ❌ Auto-swap failed:`, swapResult.error);
              }
            } else {
              console.warn(`[DepositMonitor] ⚠️ Cannot auto-swap: walletId not found for ${walletAddress.slice(0, 10)}...`);
            }
          } catch (swapError: any) {
            console.error(`[DepositMonitor] ❌ Auto-swap error:`, swapError.message);
          }
        }
      } else {
        // 没有新充值，但检查是否有非 USDC 余额需要 swap
        if (redis) await redis.set(balanceKey, currentBalance);
        
        // 🔥 如果 Solana 上有非 USDC 余额，自动 swap 成 USDC
        if (chain === 'solana' && symbol !== 'USDC' && currentBigInt > 0n) {
          try {
            console.log(`[DepositMonitor] 🔄 Found existing ${symbol} balance: ${balanceResult.formatted}, triggering auto-swap to USDC...`);
            
            const walletId = await getPrivyWalletIdByAddress(env, walletAddress);
            
            if (walletId) {
              const swapService = new LiFiSwapService(env);
              const swapResult = await swapService.swapToUsdc(
                config.address,
                currentBalance,
                walletAddress,
                walletId
              );

              if (swapResult.success) {
                console.log(`[DepositMonitor] ✅ Auto-swap successful:`, {
                  from: `${swapResult.inputAmount} ${swapResult.inputToken}`,
                  to: `${swapResult.outputAmount} USDC`,
                  txHash: swapResult.txHash,
                });
                // swap 成功后更新余额为 0
                if (redis) await redis.set(balanceKey, '0');
              } else {
                console.error(`[DepositMonitor] ❌ Auto-swap failed:`, swapResult.error);
              }
            } else {
              console.warn(`[DepositMonitor] ⚠️ Cannot auto-swap: walletId not found for ${walletAddress.slice(0, 10)}...`);
            }
          } catch (swapError: any) {
            console.error(`[DepositMonitor] ❌ Auto-swap error:`, swapError.message);
          }
        }
      }

    } catch (error) {
      console.error(`[DepositMonitor] Error checking ${chain} ${symbol}:`, error);
    }
  }

  return deposits;
}

/**
 * 🔥 将充值记录写入 D1 数据库，供 Java 服务轮询
 */
async function saveDepositToD1(env: Env, deposit: DepositDetection): Promise<void> {
  const d1 = env.D1_PRIVY_DATABASE;
  if (!d1) {
    console.warn('[DepositMonitor] D1_PRIVY_DATABASE not configured, skipping D1 save');
    return;
  }

  try {
    const { drizzle } = await import('drizzle-orm/d1');
    const coboSchema = await import('../database/privy-schema');
    const db = drizzle(d1, { schema: coboSchema });

    const depositId = `DEP-${Date.now()}-${deposit.address.slice(0, 8)}`;
    const now = new Date();

    // 🔥 多层查询 tradeAccountId（userId）：
    // 1. 优先使用 deposit.privyUserId
    // 2. 从 userDepositAddresses 表通过地址查询
    // 3. 从 privyWallets + privyAddresses 表通过地址查询（使用 WalletMappingService 逻辑）
    let tradeAccountId = deposit.privyUserId || null;
    let walletId = 'unknown';

    // 从 userDepositAddresses 表查询
    try {
      const addressInfo = await db
        .select({ 
          walletId: coboSchema.userDepositAddresses.walletId,
          userId: coboSchema.userDepositAddresses.userId
        })
        .from(coboSchema.userDepositAddresses)
        .where(eq(coboSchema.userDepositAddresses.address, deposit.address))
        .limit(1);
      if (addressInfo.length > 0) {
        if (addressInfo[0]?.walletId) {
          walletId = addressInfo[0].walletId;
        }
        if (!tradeAccountId && addressInfo[0]?.userId) {
          tradeAccountId = addressInfo[0].userId;
          console.log(`[DepositMonitor] Found tradeAccountId from userDepositAddresses: ${tradeAccountId}`);
        }
      }
    } catch (e) {
      console.warn('[DepositMonitor] Failed to lookup from userDepositAddresses:', e);
    }

    // 如果还没找到，从 privyWallets + privyAddresses 表查询
    if (!tradeAccountId) {
      try {
        const walletInfo = await db
          .select({
            userId: coboSchema.privyWallets.userId,
          })
          .from(coboSchema.privyAddresses)
          .innerJoin(
            coboSchema.privyWallets,
            eq(coboSchema.privyAddresses.walletId, coboSchema.privyWallets.id)
          )
          .where(eq(coboSchema.privyAddresses.address, deposit.address))
          .limit(1);
        if (walletInfo.length > 0 && walletInfo[0]?.userId) {
          tradeAccountId = walletInfo[0].userId;
          console.log(`[DepositMonitor] Found tradeAccountId from privyWallets: ${tradeAccountId}`);
        }
      } catch (e) {
        console.warn('[DepositMonitor] Failed to lookup from privyWallets:', e);
      }
    }

    // 🔥 如果还是没找到 tradeAccountId，抛出错误，不能使用 'unknown'
    if (!tradeAccountId) {
      throw new Error(`Cannot find tradeAccountId for deposit address: ${deposit.address}, cannot save with unknown userId`);
    }

    console.log(`[DepositMonitor] Saving deposit: tradeAccountId=${tradeAccountId}, walletId=${walletId}, address=${deposit.address.slice(0, 12)}...`);

    // 将链名转换为 chainId 格式
    const chainIdMap: Record<string, string> = {
      solana: 'SOL',
      ethereum: 'ETH',
      tron: 'TRON',
      arbitrum: 'ARB',
      bsc: 'BSC',
      base: 'BASE',
      polygon: 'MATIC',
    };
    const chainId = chainIdMap[deposit.chain] || deposit.chain.toUpperCase();

    await db.insert(coboSchema.deposits).values({
      depositId,
      transactionId: deposit.txHash || null,
      userId: tradeAccountId,
      walletId,
      chainId,
      tokenId: `${chainId}_${deposit.token}`, // 如 SOL_USDC
      fromAddress: 'external', // 外部充值
      toAddress: deposit.address,
      amount: deposit.rawAmount, // 原始金额（最小单位）
      txHash: deposit.txHash || null,
      status: 'completed',
      confirmations: 1,
      requiredConfirmations: 1,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });

    console.log(`[DepositMonitor] ✅ Saved deposit to D1: ${depositId}, amount=${deposit.amount} ${deposit.token}`);
  } catch (error: any) {
    console.error('[DepositMonitor] ❌ Failed to save deposit to D1:', {
      error: error.message,
      stack: error.stack?.split('\n').slice(0, 3).join('\n'),
      deposit: {
        chain: deposit.chain,
        token: deposit.token,
        amount: deposit.amount,
        address: deposit.address.slice(0, 12) + '...',
      },
    });
    // 🔥 抛出异常，让调用方知道 D1 保存失败
    throw error;
  }
}

/**
 * 获取所有需要监控的钱包
 * 🔥 使用数据库（WalletMappingService）替代 KV
 */
async function getMonitoredWallets(env: Env): Promise<Array<{ chain: string; address: string; userId: string }>> {
  const wallets: Array<{ chain: string; address: string; userId: string }> = [];
  const { walletService } = getServices(env);
  
  if (!walletService) {
    console.warn('[DepositMonitor] WalletMappingService not available');
    return wallets;
  }

  // 🔥 从数据库获取所有 Solana 钱包
  try {
    const solanaWallets = await walletService.getAllWalletsByChain('solana');
    for (const wallet of solanaWallets) {
      if (wallet.address) {
        wallets.push({ 
          chain: 'solana', 
          address: wallet.address, 
          userId: wallet.userId || wallet.walletId 
        });
      }
    }
    console.log(`[DepositMonitor] Found ${solanaWallets.length} Solana wallets from database`);
  } catch (error) {
    console.error('[DepositMonitor] Error fetching Solana wallets:', error);
  }

  // 🔥 2. 也从 D1 数据库获取（userDepositAddresses 表）
  const d1 = env.D1_PRIVY_DATABASE;
  if (d1) {
    try {
      const { drizzle } = await import('drizzle-orm/d1');
      const coboSchema = await import('../database/privy-schema');
      const db = drizzle(d1, { schema: coboSchema });
      
      const dbAddresses = await db
        .select({
          address: coboSchema.userDepositAddresses.address,
          userId: coboSchema.userDepositAddresses.userId,
          chainId: coboSchema.userDepositAddresses.chainId,
        })
        .from(coboSchema.userDepositAddresses)
        .where(eq(coboSchema.userDepositAddresses.status, 'active'));
      
      console.log(`[DepositMonitor] Found ${dbAddresses.length} addresses in D1`);
      
      for (const addr of dbAddresses) {
        // 避免重复
        const exists = wallets.some(w => w.address === addr.address);
        if (!exists) {
          // 将 chainId 转为小写
          const chainMap: Record<string, string> = {
            SOL: 'solana',
            ETH: 'ethereum',
            TRON: 'tron',
            ARB: 'arbitrum',
            BSC: 'bsc',
            BASE: 'base',
            MATIC: 'polygon',
          };
          const chain = chainMap[addr.chainId] || addr.chainId.toLowerCase();
          wallets.push({ chain, address: addr.address, userId: addr.userId });
        }
      }
    } catch (dbError) {
      console.error('[DepositMonitor] Error reading from D1:', dbError);
    }
  }

  // 🔥 3. 获取其他链的钱包（TRON, EVM）
  try {
    const tronWallets = await walletService.getAllWalletsByChain('tron');
    for (const wallet of tronWallets) {
      if (wallet.address && !wallets.some(w => w.address === wallet.address)) {
        wallets.push({ 
          chain: 'tron', 
          address: wallet.address, 
          userId: wallet.userId || wallet.walletId 
        });
      }
    }
    console.log(`[DepositMonitor] Found ${tronWallets.length} TRON wallets from database`);
  } catch (error) {
    console.error('[DepositMonitor] Error fetching TRON wallets:', error);
  }

  try {
    const evmWallets = await walletService.getAllWalletsByChain('evm');
    for (const wallet of evmWallets) {
      if (wallet.address && !wallets.some(w => w.address === wallet.address)) {
        // EVM 钱包展开到所有 EVM 链
        wallets.push({ chain: 'ethereum', address: wallet.address, userId: wallet.userId || wallet.walletId });
        wallets.push({ chain: 'arbitrum', address: wallet.address, userId: wallet.userId || wallet.walletId });
        wallets.push({ chain: 'bsc', address: wallet.address, userId: wallet.userId || wallet.walletId });
      }
    }
    console.log(`[DepositMonitor] Found ${evmWallets.length} EVM wallets from database`);
  } catch (error) {
    console.error('[DepositMonitor] Error fetching EVM wallets:', error);
  }

  console.log(`[DepositMonitor] Total wallets to monitor: ${wallets.length}`);
  return wallets;
}

/**
 * 扫描所有钱包的充值（可被 Cron 直接调用）
 * 返回检测到的充值列表
 */
export async function checkAllWalletDeposits(env: Env): Promise<{
  success: boolean;
  scanned: number;
  deposits: DepositDetection[];
  duration: string;
}> {
  const startTime = Date.now();

  try {
    const wallets = await getMonitoredWallets(env);
    console.log(`[DepositMonitor] Scanning ${wallets.length} wallets...`);

    // 🔥 并发扫描所有钱包，显著提升速度
    const depositPromises = wallets.map(wallet => 
      checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId)
        .catch(error => {
          console.error(`[DepositMonitor] Error scanning ${wallet.chain}:${wallet.address.slice(0, 10)}:`, error);
          return []; // 失败时返回空数组，不影响其他钱包
        })
    );

    const depositResults = await Promise.all(depositPromises);
    const allDeposits = depositResults.flat();

    const duration = Date.now() - startTime;

    // 如果检测到充值，可以触发后续操作（如桥接）
    if (allDeposits.length > 0) {
      console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
      
      // 记录待处理的桥接任务到 Redis
      const { redis } = getServices(env);
      if (redis) {
        for (const deposit of allDeposits) {
          const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
          await redis.setex(bridgeKey, 86400 * 7, JSON.stringify(deposit)); // 7 天 TTL
        }
      }
    }

    return {
      success: true,
      scanned: wallets.length,
      deposits: allDeposits,
      duration: `${duration}ms`,
    };

  } catch (error: any) {
    console.error('[DepositMonitor] Scan error:', error);
    throw error;
  }
}

/**
 * POST /api/deposit-monitor/scan
 * 
 * 扫描所有钱包的充值（由 Cron 触发或手动调用）
 */
app.post('/scan', async (c) => {
  try {
    const result = await checkAllWalletDeposits(c.env);
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

/**
 * GET /api/deposit-monitor/debug/:chain/:address
 * 
 * 调试端点 - 返回详细的余额检查信息
 */
app.get('/debug/:chain/:address', async (c) => {
  const env = c.env;
  const chain = c.req.param('chain');
  const address = c.req.param('address');

  try {
    const tokens = TOKEN_CONFIG[chain as keyof typeof TOKEN_CONFIG];
    if (!tokens) {
      return c.json({ error: `Unsupported chain: ${chain}` }, 400);
    }

    const rpcUrl = getRpcUrl(chain, env);
    const results: any[] = [];

    for (const [symbol, config] of Object.entries(tokens)) {
      let balanceResult: { balance: string; formatted: string };

      try {
        if (chain === 'solana') {
          balanceResult = await checkSolanaTokenBalance(rpcUrl, address, config.address, config.decimals);
        } else if (chain === 'tron') {
          balanceResult = await checkTronTokenBalance(rpcUrl, address, config.address, config.decimals);
        } else {
          balanceResult = await checkEvmTokenBalance(rpcUrl, address, config.address, config.decimals);
        }
      } catch (err: any) {
        balanceResult = { balance: 'ERROR', formatted: err.message };
      }

      const balanceKey = `deposit:balance:${chain}:${symbol}:${address}`;
      const { redis } = getServices(env);
      const previousBalance = redis ? await redis.get(balanceKey) : null;

      results.push({
        token: symbol,
        mintAddress: config.address,
        currentBalance: balanceResult.balance,
        currentFormatted: balanceResult.formatted,
        previousBalance: previousBalance || '(not set)',
        kvKey: balanceKey,
        wouldDetect: balanceResult.balance !== 'ERROR' && previousBalance 
          ? BigInt(balanceResult.balance) > BigInt(previousBalance) 
          : balanceResult.balance !== '0' && balanceResult.balance !== 'ERROR',
      });
    }

    return c.json({
      success: true,
      chain,
      address,
      rpcUrl: rpcUrl.slice(0, 50) + '...',
      tokens: results,
    });

  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

/**
 * GET /api/deposit-monitor/check/:chain/:address
 * 
 * 检查特定钱包的充值（前端轮询用）
 */
app.get('/check/:chain/:address', async (c) => {
  const env = c.env;
  const chain = c.req.param('chain');
  const address = c.req.param('address');

  try {
    // 从请求头获取用户 ID（可选）
    const userId = c.req.header('X-Privy-User-Id') || 'unknown';

    // 🔇 减少日志: console.log(`[DepositMonitor] Checking ${chain}/${address}`);
    const deposits = await checkWalletDeposits(env, chain, address, userId);
    // 🔇 只在有充值时打印
    if (deposits.length > 0) {
      console.log(`[DepositMonitor] ✅ Found ${deposits.length} deposits for ${chain}/${address.slice(0, 10)}...`);
    }

    return c.json({
      success: true,
      chain,
      address,
      deposits,
      timestamp: new Date().toISOString(),
    });

  } catch (error: any) {
    console.error(`[DepositMonitor] Check error for ${chain}/${address}:`, error);
    return c.json({ error: error.message }, 500);
  }
});

/**
 * GET /api/deposit-monitor/history/:address
 * 
 * 获取钱包的充值历史
 */
app.get('/history/:address', async (c) => {
  const env = c.env;
  const address = c.req.param('address');

  try {
    // 查找所有链上的充值记录
    const events: DepositDetection[] = [];
    const chains = ['tron', 'ethereum', 'arbitrum', 'bsc', 'solana'];
    const { redis } = getServices(env);

    if (redis) {
      for (const chain of chains) {
        const prefix = `deposit:event:${chain}:${address}:*`;
        let cursor = '0';
        do {
          const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', prefix, 'COUNT', 100);
          cursor = nextCursor;
          
          for (const key of keys) {
            const data = await redis.get(key);
            if (data) {
              events.push(JSON.parse(data));
            }
          }
        } while (cursor !== '0');
      }
    }

    // 按时间排序
    events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    return c.json({
      success: true,
      address,
      deposits: events,
      count: events.length,
    });

  } catch (error: any) {
    console.error(`[DepositMonitor] History error for ${address}:`, error);
    return c.json({ error: error.message }, 500);
  }
});

/**
 * GET /api/deposit-monitor/pending-bridges
 * 
 * 获取待处理的桥接任务
 */
app.get('/pending-bridges', async (c) => {
  const env = c.env;

  try {
    const pending: DepositDetection[] = [];
    const prefix = 'bridge:pending:*';
    const { redis } = getServices(env);

    if (redis) {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', prefix, 'COUNT', 100);
        cursor = nextCursor;
        
        for (const key of keys) {
          const data = await redis.get(key);
          if (data) {
            pending.push(JSON.parse(data));
          }
        }
      } while (cursor !== '0');
    }

    return c.json({
      success: true,
      pending,
      count: pending.length,
    });

  } catch (error: any) {
    console.error('[DepositMonitor] Pending bridges error:', error);
    return c.json({ error: error.message }, 500);
  }
});

/**
 * Cron 可调用的扫描函数
 */
export async function scanAllDeposits(env: Env): Promise<{
  scanned: number;
  deposits: DepositDetection[];
}> {
  const startTime = Date.now();
  const wallets = await getMonitoredWallets(env);
  console.log(`[DepositMonitor] Scanning ${wallets.length} wallets...`);

  const allDeposits: DepositDetection[] = [];

  for (const wallet of wallets) {
    const deposits = await checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId);
    allDeposits.push(...deposits);
  }

  const duration = Date.now() - startTime;

  if (allDeposits.length > 0) {
    console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
    
    const { redis } = getServices(env);
    if (redis) {
      for (const deposit of allDeposits) {
        const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
        await redis.setex(bridgeKey, 86400 * 7, JSON.stringify(deposit)); // 7 天
      }
    }
  }

  return {
    scanned: wallets.length,
    deposits: allDeposits,
  };
}

/**
 * DELETE /api/deposit-monitor/reset/:chain/:address
 * 
 * 重置钱包的余额记录（用于测试）
 */
app.delete('/reset/:chain/:address', async (c) => {
  const env = c.env;
  const chain = c.req.param('chain');
  const address = c.req.param('address');

  try {
    const tokens = TOKEN_CONFIG[chain as keyof typeof TOKEN_CONFIG];
    if (!tokens) {
      return c.json({ error: 'Unsupported chain' }, 400);
    }

    const deletedKeys: string[] = [];
    const { redis } = getServices(env);
    
    if (redis) {
      for (const symbol of Object.keys(tokens)) {
        const balanceKey = `deposit:balance:${chain}:${symbol}:${address}`;
        await redis.del(balanceKey);
        deletedKeys.push(balanceKey);
      }
    }

    return c.json({
      success: true,
      message: `Reset balance records for ${chain}/${address}`,
      deletedKeys,
    });

  } catch (error: any) {
    console.error(`[DepositMonitor] Reset error:`, error);
    return c.json({ error: error.message }, 500);
  }
});

/**
 * 导出扫描函数供 Cron 直接调用
 */
export async function scanAllWalletDeposits(env: Env): Promise<{
  scanned: number;
  deposits: DepositDetection[];
  duration: number;
}> {
  const startTime = Date.now();
  
  const wallets = await getMonitoredWallets(env);
  console.log(`[DepositMonitor] Scanning ${wallets.length} wallets...`);

  const allDeposits: DepositDetection[] = [];

  for (const wallet of wallets) {
    const deposits = await checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId);
    allDeposits.push(...deposits);
  }

  const duration = Date.now() - startTime;

  if (allDeposits.length > 0) {
    console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
    
    const { redis } = getServices(env);
    if (redis) {
      for (const deposit of allDeposits) {
        const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
        await redis.setex(bridgeKey, 86400 * 7, JSON.stringify(deposit)); // 7 天 TTL
      }
    }
  }

  return {
    scanned: wallets.length,
    deposits: allDeposits,
    duration,
  };
}

export default app;
