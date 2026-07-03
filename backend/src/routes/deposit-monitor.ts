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
 * - BSC/Base: ERC20 tokens
 * 
 * 使用方式:
 * 1. 通过 Cloudflare Cron 定时触发 (每分钟)
 * 2. 前端调用 API 轮询检查
 * 3. 检测到充值后通过 WebSocket 推送通知
 * 4. 🔥 将充值记录写入 D1 数据库，供 Java 服务轮询
 */

import { Hono } from 'hono';
import { eq, and } from 'drizzle-orm';
import type { Env } from '../index';
import type { D1KVAdapter } from '../services/d1-kv-adapter';
import { LiFiSwapService } from '../services/lifiSwapService';
import { recordLedgerEvent, completeDeposit, reportChannelException } from '../services/ledger';
import { checkAndIncrementBridgeLimit } from '../services/riskControl';
import { issueMusdToUser, consolidateUsdc, consolidateUsdt } from '../services/deposit-issuance';
import { createTask, markConfirmed, markFailedFinal } from '../services/taskLog';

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
  bsc: {
    USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
    USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
  },
  solana: {
    USDC: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    USDT: { address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  },
};

// 区块确认数标准（PRD §6.1）
// Solana: 12 区块 · EVM: 15 区块 · Tron: 20 区块
const REQUIRED_CONFIRMATIONS: Record<string, number> = {
  solana: 12,
  ethereum: 15,
  bsc: 15,
  base: 15,
  polygon: 15,
  arbitrum: 15,
  tron: 20,
};

// 原始入金链网络（与 mullet_deposit_withdraw_config.chain_network 对齐：Ethereum/Tron/Solana）
const SOURCE_CHAIN_NETWORK: Record<string, string> = {
  ETH: 'Ethereum', ETHEREUM: 'Ethereum',
  TRON: 'Tron',
  SOL: 'Solana', SOLANA: 'Solana',
  BSC: 'BSC', BASE: 'Base', MATIC: 'Polygon',
};

// 原始链上各币种合约地址（key: `${chainId}_${token}`）
const SOURCE_CONTRACT_ADDRESS: Record<string, string> = {
  ETH_USDC:  '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  ETH_USDT:  '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  TRON_USDC: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',
  TRON_USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  SOL_USDC:  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  SOL_USDT:  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  BSC_USDT:  '0x55d398326f99059fF775485246999027B3197955',
  BSC_USDC:  '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
};

// musd_deposit 写入失败时的诊断留痕：写入 chain_task_log（持久化，不受 wrangler tail 时序限制），
// 供事后用 D1 直接查询失败原因（console.error 只在实时 tail 窗口内可见，容易错过）。
export async function logMusdDepositInsertFailure(
  env: { D1_SAFEHERON_DATABASE?: D1Database },
  params: { tradeAccountId: string; toAddr: string; amount: string; depositTxHash: string; error: unknown },
): Promise<void> {
  try {
    if (!env.D1_SAFEHERON_DATABASE) return;
    const { drizzle: drzlLog } = await import('drizzle-orm/d1');
    const { chainTaskLog } = await import('../database/privy-schema');
    const logDb = drzlLog(env.D1_SAFEHERON_DATABASE);
    const now = Date.now();
    const errAny = params.error as any;
    await logDb.insert(chainTaskLog).values({
      taskNo: `MDERR-${params.depositTxHash}`.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 60),
      userId: params.tradeAccountId,
      taskType: 'issue',
      signProvider: 'safeheron',
      toAddr: params.toAddr,
      amount: params.amount,
      currency: 'MUSD',
      txHash: params.depositTxHash,
      status: 3, // FAILED
      retryCount: 0,
      lastError: String(errAny?.message ?? errAny).slice(0, 500),
      refTable: 'musd_deposit',
      refId: params.depositTxHash,
      chainId: 'SOL',
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();
  } catch (e) {
    console.error('[MUSD Deposit] Failed to log insert failure to chain_task_log:', e);
  }
}

// direct 模式（chain 为小写如 'ethereum'/'bsc'/'tron'/'solana'）→ 原始链网络名 + 合约地址 + coinKey，写 musd_deposit 审计用
export function resolveSourceChainInfo(chain: string, symbol: string): { chainNetwork: string; contractAddress: string | null; coinKey: string } {
  const shortMap: Record<string, string> = { ethereum: 'ETH', bsc: 'BSC', tron: 'TRON', solana: 'SOL' };
  const short = shortMap[chain] ?? chain.toUpperCase();
  return {
    chainNetwork: SOURCE_CHAIN_NETWORK[chain.toUpperCase()] ?? chain,
    contractAddress: SOURCE_CONTRACT_ADDRESS[`${short}_${symbol}`] ?? null,
    coinKey: `${short}_${symbol}`,
  };
}

// RPC 配置
const getRpcUrl = (chain: string, env: Env) => {
  const ankrKey = env.ANKR_API_KEY;
  const withAnkr = (base: string) => ankrKey ? `${base}/${ankrKey}` : base;
  const rpcs: Record<string, string> = {
    tron: withAnkr('https://rpc.ankr.com/premium-http/tron'),
    ethereum: env.ETHEREUM_RPC_URL || withAnkr('https://rpc.ankr.com/eth'),
    bsc: env.BSC_MAINNET_RPC_URL || withAnkr('https://rpc.ankr.com/bsc'),
    solana: `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`,
  };
  return rpcs[chain] || '';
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
  // balanceOf(address) selector
  const data = `0x70a08231000000000000000000000000${walletAddress.slice(2).toLowerCase()}`;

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
    throw new Error(`RPC error: ${result.error.message ?? JSON.stringify(result.error)}`);
  }

  const balance = result.result || '0x0';
  const balanceBigInt = BigInt(balance);
  const formatted = (Number(balanceBigInt) / Math.pow(10, decimals)).toFixed(decimals);

  return { balance, formatted };
}

/**
 * Tron base58check → 20-byte hex（ABI 参数用）
 * Tron 地址 = version(0x41) + 20 bytes + 4 bytes checksum，base58check 编码
 */
function tronAddressToAbiParam(base58Address: string): string {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let num = BigInt(0);
  for (const char of base58Address) {
    const idx = ALPHABET.indexOf(char);
    if (idx < 0) throw new Error(`Invalid base58 char: ${char}`);
    num = num * BigInt(58) + BigInt(idx);
  }
  // 25 bytes = 50 hex chars; skip version byte (41 = 2 chars) + checksum (4 bytes = 8 chars)
  const hex50 = num.toString(16).padStart(50, '0');
  const addr20 = hex50.slice(2, 42); // 20 bytes
  return '000000000000000000000000' + addr20; // left-pad to 32 bytes for ABI
}

/**
 * 检查 TRON TRC20 余额 —— 使用 triggerConstantContract 实时调合约
 * 主：TronGrid（TRON-PRO-API-KEY）；备：Ankr RPC（rpcUrl = https://rpc.ankr.com/premium-http/tron/{key}）
 * TronGrid REST /tokens 接口对新账户有索引延迟；balanceOf call 无此问题。
 */
async function checkTronTokenBalance(
  rpcUrl: string,
  walletAddress: string,
  tokenAddress: string,
  decimals: number,
  tronGridApiKey: string
): Promise<{ balance: string; formatted: string }> {
  const abiParam = tronAddressToAbiParam(walletAddress);
  const payload = JSON.stringify({
    owner_address: walletAddress,
    contract_address: tokenAddress,
    function_selector: 'balanceOf(address)',
    parameter: abiParam,
    visible: true,
  });

  const parseResult = (data: any): { balance: string; formatted: string } | null => {
    const hexResult = data?.constant_result?.[0];
    if (hexResult && hexResult.length === 64) {
      const balance = BigInt('0x' + hexResult).toString();
      const formatted = (Number(balance) / Math.pow(10, decimals)).toFixed(decimals);
      return { balance, formatted };
    }
    return null;
  };

  // 主：TronGrid
  try {
    const resp = await fetch('https://api.trongrid.io/wallet/triggerconstantcontract', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(tronGridApiKey ? { 'TRON-PRO-API-KEY': tronGridApiKey } : {}),
      },
      body: payload,
    });
    if (resp.ok) {
      const parsed = parseResult(await resp.json());
      if (parsed) return parsed;
    }
  } catch (e) {
    console.warn('[checkTronTokenBalance] TronGrid failed, falling back to Ankr:', e);
  }

  // 备：Ankr RPC（rpcUrl 已含 API key）
  try {
    const resp = await fetch(`${rpcUrl}/wallet/triggerconstantcontract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    if (resp.ok) {
      const parsed = parseResult(await resp.json());
      if (parsed) return parsed;
    }
  } catch (e) {
    console.warn('[checkTronTokenBalance] Ankr fallback also failed:', e);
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
  console.log(`[checkSolanaTokenBalance] RPC URL: ${rpcUrl.slice(0, 50)}...`);
  console.log(`[checkSolanaTokenBalance] Wallet: ${walletAddress}, Mint: ${mintAddress}`);
  
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
      'Origin': 'https://api.mulletfinance.xyz',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTokenAccountsByOwner',
      params: [
        walletAddress,
        { mint: mintAddress },
        { encoding: 'jsonParsed', commitment: 'finalized' },
      ],
    }),
  });

  const result = await response.json() as any;
  console.log(`[checkSolanaTokenBalance] Response:`, JSON.stringify(result).slice(0, 200));
  
  if (result.error) {
    console.error(`[checkSolanaTokenBalance] RPC Error:`, result.error);
    throw new Error(result.error.message || 'RPC Error');
  }
  
  if (result.result?.value?.length > 0) {
    const tokenAccount = result.result.value[0];
    const balance = tokenAccount.account.data.parsed.info.tokenAmount.amount;
    const formatted = (Number(balance) / Math.pow(10, decimals)).toFixed(decimals);
    console.log(`[checkSolanaTokenBalance] Found balance: ${balance} (${formatted})`);
    return { balance, formatted };
  }

  console.log(`[checkSolanaTokenBalance] No token account found, returning 0`);
  return { balance: '0', formatted: '0.000000' };
}

type TokenBalanceMap = Record<string, { balance: string; formatted: string }>;

/**
 * 批量获取一个钱包所有 SPL token 余额 —— 一次 getMultipleAccounts 读完所有 ATA。
 * 取代「每币种一次 getTokenAccountsByOwner」（重查询，Ankr 上 500 credits/次），把 N 次合并成 1 次。
 * 入金都打到标准 ATA，故按 ATA 推导读取与原 getTokenAccountsByOwner 等价。
 */
async function batchSolanaTokenBalances(
  rpcUrl: string,
  walletAddress: string,
  tokens: Record<string, { address: string; decimals: number }>,
): Promise<TokenBalanceMap> {
  const { PublicKey } = await import('@solana/web3.js');
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
  const owner = new PublicKey(walletAddress);
  const entries = Object.entries(tokens);
  const atas = entries.map(([, cfg]) =>
    getAssociatedTokenAddressSync(new PublicKey(cfg.address), owner, true).toBase58(),
  );

  const resp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Origin': 'https://api.mulletfinance.xyz' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getMultipleAccounts',
      params: [atas, { encoding: 'jsonParsed', commitment: 'finalized' }],
    }),
  });
  const result = (await resp.json()) as any;
  if (result.error) throw new Error(result.error.message || 'getMultipleAccounts error');

  const accounts = result.result?.value ?? [];
  const map: TokenBalanceMap = {};
  entries.forEach(([symbol, cfg], i) => {
    const amount = accounts[i]?.data?.parsed?.info?.tokenAmount?.amount ?? '0';
    const formatted = (Number(amount) / Math.pow(10, cfg.decimals)).toFixed(cfg.decimals);
    map[symbol] = { balance: String(amount), formatted };
  });
  return map;
}

// Multicall3：以太/BSC 等绝大多数 EVM 链同一地址
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';

/**
 * 批量获取一个钱包所有 ERC20 余额 —— 一次 Multicall3.aggregate3 读完所有 token。
 * 取代「每币种一次 eth_call balanceOf」，把 N 次合并成 1 次（EVM eth_call 是当前 Ankr 第三大开销）。
 * 返回的 balance 与 checkEvmTokenBalance 一致（ABI 编码的 uint256 hex），保证 KV 余额比对格式不变。
 */
async function batchEvmTokenBalances(
  rpcUrl: string,
  walletAddress: string,
  tokens: Record<string, { address: string; decimals: number }>,
): Promise<TokenBalanceMap> {
  const { ethers } = await import('ethers');
  const erc20 = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
  const multicall = new ethers.Interface([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
  ]);
  const entries = Object.entries(tokens);
  const calls = entries.map(([, cfg]) => ({
    target: cfg.address,
    allowFailure: true,
    callData: erc20.encodeFunctionData('balanceOf', [walletAddress]),
  }));
  const data = multicall.encodeFunctionData('aggregate3', [calls]);

  const resp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: MULTICALL3_ADDRESS, data }, 'latest'],
    }),
  });
  const result = (await resp.json()) as any;
  if (result.error) throw new Error(`multicall eth_call error: ${result.error.message ?? JSON.stringify(result.error)}`);

  const [decoded] = multicall.decodeFunctionResult('aggregate3', result.result);
  const map: TokenBalanceMap = {};
  entries.forEach(([symbol, cfg], i) => {
    const item = decoded[i];
    const balanceHex = item && item.success && item.returnData && item.returnData !== '0x' ? item.returnData : '0x0';
    const balanceBigInt = BigInt(balanceHex);
    const formatted = (Number(balanceBigInt) / Math.pow(10, cfg.decimals)).toFixed(cfg.decimals);
    map[symbol] = { balance: balanceHex, formatted };
  });
  return map;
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
        'Origin': 'https://api.mulletfinance.xyz',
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
 * 枚举最近 5 分钟内导致该 Token Account 余额增长的**所有**交易（而不是像
 * getSolanaDepositTransaction 那样命中第一笔就返回）。
 *
 * 背景（真实事故）：轮询间隔内如果同一地址收到两笔独立转账（如 4.9U + 1.3U），
 * getSolanaDepositTransaction 按新到旧遍历、找到第一笔"有余额增长"的交易就立即
 * return——命中的是最新那笔（1.3U），更早的一笔（4.9U）的真实 hash 从此丢失且无法
 * 找回；而 MUSD 却是按两笔加总的余额差值（6.2）铸造的，导致"铸了 6.2 MUSD，但只记录
 * 了一笔 1.3U 的 hash"，回查该 hash 得到的金额与实际入账金额对不上。
 *
 * 本函数改为遍历全部候选交易、把每一笔都记下来；调用方按返回的多笔明细逐笔独立建
 * 入金记录、逐笔铸造 MUSD，使每笔 MUSD 发放都能对应回它真实的入金 hash。
 *
 * @param expectedTotal 该轮检测算出的总余额差值，用于校验找齐了没有（仅用于日志提醒，不影响返回）
 */
async function getSolanaDepositTransactions(
  rpcUrl: string,
  walletAddress: string,
  tokenMint: string,
  expectedTotal: bigint,
): Promise<Array<{ signature: string; amount: bigint }>> {
  try {
    let tokenAccountAddress: string | null = null;
    try {
      const tokenAccountsResponse = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner',
          params: [walletAddress, { mint: tokenMint }, { encoding: 'jsonParsed' }],
        }),
      });
      const tokenAccountsResult = await tokenAccountsResponse.json() as any;
      if (tokenAccountsResult.result?.value?.length > 0) {
        tokenAccountAddress = tokenAccountsResult.result.value[0].pubkey;
      } else {
        return [];
      }
    } catch (err) {
      console.error('[getSolanaDepositTransactions] ❌ Failed to get Token Account:', err);
      return [];
    }

    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': 'https://api.mulletfinance.xyz' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress',
        params: [tokenAccountAddress, { limit: 10 }],
      }),
    });
    const result = await response.json() as any;
    if (!result.result || result.result.length === 0) return [];

    const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
    const found: Array<{ signature: string; amount: bigint }> = [];

    for (const sig of result.result) {
      if (!sig.blockTime || sig.blockTime < fiveMinutesAgo) continue;
      try {
        const txResponse = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'getTransaction',
            params: [sig.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }],
          }),
        });
        const txResult = await txResponse.json() as any;
        if (!txResult.result || txResult.result.meta?.err) continue;

        const tx = txResult.result;
        const postBalances = tx.meta?.postTokenBalances || [];
        const preBalances = tx.meta?.preTokenBalances || [];

        for (const postBalance of postBalances) {
          if (postBalance.mint !== tokenMint) continue;
          const preBalance = preBalances.find((pre: any) => pre.accountIndex === postBalance.accountIndex);
          const preAmount = BigInt(preBalance?.uiTokenAmount?.amount || '0');
          const postAmount = BigInt(postBalance.uiTokenAmount?.amount || '0');
          if (postAmount > preAmount) {
            found.push({ signature: sig.signature, amount: postAmount - preAmount });
          }
        }
      } catch (txError) {
        console.error(`[getSolanaDepositTransactions] Error parsing tx ${sig.signature.slice(0, 12)}:`, txError);
      }
    }

    const sum = found.reduce((s, f) => s + f.amount, 0n);
    if (found.length > 1) {
      console.log(`[getSolanaDepositTransactions] 📋 Found ${found.length} contributing txs summing to ${sum} (expected ${expectedTotal})`);
    }
    if (sum !== expectedTotal) {
      console.warn(`[getSolanaDepositTransactions] ⚠️ Sum mismatch: found=${sum} expected=${expectedTotal} — 可能有交易落在 5 分钟窗口外，按已找到的处理`);
    }
    return found;
  } catch (error) {
    console.error('[getSolanaDepositTransactions] ❌ Critical error:', error);
    return [];
  }
}

/**
 * 查询 TronGrid 获取最近一笔匹配金额的 TRC20 入账交易哈希（10 分钟内）
 */
async function getTronDepositTransaction(
  walletAddress: string,
  contractAddress: string,
  expectedAmount: bigint,
  ankrApiKey: string,
): Promise<string | null> {
  // 用 Ankr TRON JSON-RPC（tron_jsonrpc 端点支持 eth_getLogs）扫 TRC20 Transfer 日志，
  // 按合约 + to=充值地址过滤，命中导致余额增加的那笔，返回真实链上 txid。
  // 说明：Ankr Premium TRON 不支持 TronGrid 的 /v1/accounts 索引端点（404），但支持 eth_getLogs（与 EVM 同路）；
  //       Referer/Origin 由全局 ankr-fetch-patch 自动注入（命中 rpc.ankr.com）。
  if (!ankrApiKey) {
    console.warn('[getTronDepositTx] ANKR_API_KEY 未配置，无法查询 Tron 充值 txHash');
    return null;
  }
  const url = `https://rpc.ankr.com/tron_jsonrpc/${ankrApiKey}`;
  const rpc = async (method: string, params: any[]): Promise<any> => {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!resp.ok) throw new Error(`tron_jsonrpc ${method} HTTP ${resp.status}`);
    return resp.json();
  };

  try {
    const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    // tronAddressToAbiParam 返回 32-byte 左补零 hex：to topic 直接用；合约地址取末 40 hex（20 bytes）
    const toTopic = '0x' + tronAddressToAbiParam(walletAddress);
    const contractHex = '0x' + tronAddressToAbiParam(contractAddress).slice(24);

    const bnData = await rpc('eth_blockNumber', []);
    const latestBlock = parseInt(bnData?.result, 16);
    if (!latestBlock) {
      console.warn('[getTronDepositTx] eth_blockNumber 返回空');
      return null;
    }
    // TRON ~3s/块；扫近 1000 块（≈50min，覆盖检测延迟）。已按 to-topic 过滤，结果集很小。
    const fromBlock = '0x' + Math.max(0, latestBlock - 1000).toString(16);
    const toBlock = '0x' + latestBlock.toString(16);

    const logsData = await rpc('eth_getLogs', [{
      fromBlock, toBlock, address: contractHex, topics: [TRANSFER_TOPIC, null, toTopic],
    }]);
    const logs = logsData?.result;
    if (!Array.isArray(logs)) {
      console.warn(`[getTronDepositTx] eth_getLogs 异常: ${JSON.stringify(logsData).slice(0, 200)}`);
      return null;
    }
    // 优先精确匹配金额（取最近一笔），否则退回最近一笔到本地址的 Transfer
    for (const log of logs.slice().reverse()) {
      if (BigInt(log.data ?? '0x0') === expectedAmount) {
        return normalizeTronTxId(log.transactionHash);
      }
    }
    if (logs.length > 0) {
      return normalizeTronTxId(logs[logs.length - 1].transactionHash);
    }
    console.warn(`[getTronDepositTx] 近 1000 块未找到到 ${walletAddress.slice(0, 10)}... 的 TRC20 Transfer`);
    return null;
  } catch (e: any) {
    console.error(`[getTronDepositTx] error:`, e);
    return null;
  }
}

/**
 * 枚举窗口内导致该地址 TRC20 余额增长的**所有** Transfer 日志（而不是像 getTronDepositTransaction
 * 那样精确匹配失败就退化成"只给最近一笔"）。同一批次窗口内收到多笔转账时用这个拆分，
 * 原理与 getSolanaDepositTransactions 一致，见其顶部注释里的真实事故复盘。
 */
async function getTronDepositTransactions(
  walletAddress: string,
  contractAddress: string,
  expectedTotal: bigint,
  ankrApiKey: string,
): Promise<Array<{ signature: string; amount: bigint }>> {
  if (!ankrApiKey) return [];
  const url = `https://rpc.ankr.com/tron_jsonrpc/${ankrApiKey}`;
  const rpc = async (method: string, params: any[]): Promise<any> => {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!resp.ok) throw new Error(`tron_jsonrpc ${method} HTTP ${resp.status}`);
    return resp.json();
  };

  try {
    const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const toTopic = '0x' + tronAddressToAbiParam(walletAddress);
    const contractHex = '0x' + tronAddressToAbiParam(contractAddress).slice(24);

    const bnData = await rpc('eth_blockNumber', []);
    const latestBlock = parseInt(bnData?.result, 16);
    if (!latestBlock) return [];
    const fromBlock = '0x' + Math.max(0, latestBlock - 1000).toString(16);
    const toBlock = '0x' + latestBlock.toString(16);

    const logsData = await rpc('eth_getLogs', [{
      fromBlock, toBlock, address: contractHex, topics: [TRANSFER_TOPIC, null, toTopic],
    }]);
    const logs = logsData?.result;
    if (!Array.isArray(logs)) return [];

    const found = logs
      .map((log: any) => ({ signature: normalizeTronTxId(log.transactionHash), amount: BigInt(log.data ?? '0x0') }))
      .filter((f: any): f is { signature: string; amount: bigint } => !!f.signature && f.amount > 0n);

    const sum = found.reduce((s: bigint, f: { amount: bigint }) => s + f.amount, 0n);
    if (found.length > 1) {
      console.log(`[getTronDepositTransactions] 📋 Found ${found.length} contributing txs summing to ${sum} (expected ${expectedTotal})`);
    }
    if (sum !== expectedTotal) {
      console.warn(`[getTronDepositTransactions] ⚠️ Sum mismatch: found=${sum} expected=${expectedTotal} — 可能有交易落在扫描窗口外，按已找到的处理`);
    }
    return found;
  } catch (e: any) {
    console.error('[getTronDepositTransactions] error:', e);
    return [];
  }
}

/** TRON 真实 txid 为 64-hex（无 0x，与区块浏览器/TronGrid 一致）；eth_getLogs 返回带 0x，去掉前缀 */
function normalizeTronTxId(hash: string | undefined): string | null {
  if (!hash) return null;
  return hash.startsWith('0x') ? hash.slice(2) : hash;
}

/**
 * 查询 ERC20 Transfer 事件获取最近一笔匹配金额的入账交易哈希（近 300 个区块）
 */
async function getEvmDepositTransaction(
  rpcUrl: string,
  walletAddress: string,
  contractAddress: string,
  expectedAmount: bigint,
  ankrFallbackUrl?: string,
): Promise<string | null> {
  async function queryEvmLogs(url: string): Promise<string | null> {
    try {
      const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
      const toTopic = '0x' + walletAddress.replace(/^0x/, '').toLowerCase().padStart(64, '0');

      const blockNumResp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      });
      const blockNumData = await blockNumResp.json() as any;
      const latestBlock: number = parseInt(blockNumData.result, 16);
      if (!latestBlock) return null;

      const fromBlock = '0x' + Math.max(0, latestBlock - 300).toString(16);
      const toBlock = '0x' + latestBlock.toString(16);

      const logsResp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'eth_getLogs',
          params: [{ fromBlock, toBlock, address: contractAddress, topics: [TRANSFER_TOPIC, null, toTopic] }],
        }),
      });
      const logsData = await logsResp.json() as any;
      if (!Array.isArray(logsData?.result)) return null;

      for (const log of logsData.result.slice().reverse()) {
        if (BigInt(log.data ?? '0x0') === expectedAmount) {
          return log.transactionHash as string;
        }
      }
      return logsData.result.length > 0 ? logsData.result[logsData.result.length - 1].transactionHash : null;
    } catch (e: any) {
      console.warn(`[getEvmDepositTx] ${url.slice(0, 40)} error: ${e.message}`, e);
      return null;
    }
  }

  // 主：config rpcUrl（通常已是 Ankr）
  const primary = await queryEvmLogs(rpcUrl);
  if (primary) return primary;

  // 备：Ankr fallback（当 rpcUrl 为第三方时）
  if (ankrFallbackUrl && ankrFallbackUrl !== rpcUrl) {
    console.log(`[getEvmDepositTx] primary miss，改用 Ankr 备用...`);
    return queryEvmLogs(ankrFallbackUrl);
  }

  return null;
}

/**
 * 枚举窗口内导致该地址 ERC20 余额增长的**所有** Transfer 日志（而不是像 getEvmDepositTransaction
 * 那样精确匹配失败就退化成"只给最近一笔"）。同一批次窗口内收到多笔转账时用这个拆分，
 * 原理与 getSolanaDepositTransactions 一致，见其顶部注释里的真实事故复盘。
 */
async function getEvmDepositTransactions(
  rpcUrl: string,
  walletAddress: string,
  contractAddress: string,
  expectedTotal: bigint,
  ankrFallbackUrl?: string,
): Promise<Array<{ signature: string; amount: bigint }>> {
  async function queryLogs(url: string): Promise<Array<{ signature: string; amount: bigint }>> {
    try {
      const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
      const toTopic = '0x' + walletAddress.replace(/^0x/, '').toLowerCase().padStart(64, '0');

      const blockNumResp = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      });
      const blockNumData = await blockNumResp.json() as any;
      const latestBlock: number = parseInt(blockNumData.result, 16);
      if (!latestBlock) return [];

      const fromBlock = '0x' + Math.max(0, latestBlock - 300).toString(16);
      const toBlock = '0x' + latestBlock.toString(16);

      const logsResp = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'eth_getLogs',
          params: [{ fromBlock, toBlock, address: contractAddress, topics: [TRANSFER_TOPIC, null, toTopic] }],
        }),
      });
      const logsData = await logsResp.json() as any;
      if (!Array.isArray(logsData?.result)) return [];

      return logsData.result
        .map((log: any) => ({ signature: log.transactionHash as string, amount: BigInt(log.data ?? '0x0') }))
        .filter((f: any) => f.amount > 0n);
    } catch (e: any) {
      console.warn(`[getEvmDepositTransactions] ${url.slice(0, 40)} error: ${e.message}`, e);
      return [];
    }
  }

  let found = await queryLogs(rpcUrl);
  if (found.length === 0 && ankrFallbackUrl && ankrFallbackUrl !== rpcUrl) {
    found = await queryLogs(ankrFallbackUrl);
  }

  const sum = found.reduce((s, f) => s + f.amount, 0n);
  if (found.length > 1) {
    console.log(`[getEvmDepositTransactions] 📋 Found ${found.length} contributing txs summing to ${sum} (expected ${expectedTotal})`);
  }
  if (sum !== expectedTotal) {
    console.warn(`[getEvmDepositTransactions] ⚠️ Sum mismatch: found=${sum} expected=${expectedTotal} — 可能有交易落在扫描窗口外，按已找到的处理`);
  }
  return found;
}

/**
 * 🔥 根据 Solana 钱包地址获取 Privy Wallet ID
 * 用于自动 swap 时签名交易
 */
async function getPrivyWalletIdByAddress(env: Env, walletAddress: string): Promise<string | null> {
  try {
    // 遍历所有 walletId 查找对应的地址
    const walletPrefix = 'solana:wallet:address:';
    const list = await env.KV?.list({ prefix: walletPrefix, limit: 1000 });
    
    if (list?.keys) {
      for (const key of list.keys) {
        const address = await env.KV?.get(key.name);
        if (address === walletAddress) {
          // 从 key 中提取 walletId
          const walletId = key.name.replace(walletPrefix, '');
          console.log(`[getPrivyWalletIdByAddress] Found walletId: ${walletId.slice(0, 10)}... for address: ${walletAddress.slice(0, 10)}...`);
          return walletId;
        }
      }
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
export async function checkWalletDeposits(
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

  // ⚡ 批量预取：把同一钱包的多币种余额合并成一次 RPC（Solana→getMultipleAccounts，EVM→Multicall3），
  // 取代逐币种调用，显著降低 Ankr credits。失败则置 null，逐币种回退保证检测不丢。
  let batchBalances: TokenBalanceMap | null = null;
  try {
    if (chain === 'solana') {
      batchBalances = await batchSolanaTokenBalances(rpcUrl, walletAddress, tokens as any);
    } else if (chain === 'ethereum' || chain === 'bsc') {
      batchBalances = await batchEvmTokenBalances(rpcUrl, walletAddress, tokens as any);
    }
  } catch (e) {
    console.warn(`[DepositMonitor] 批量取余额失败，回退逐币种 (${chain} ${walletAddress.slice(0, 10)}): ${e instanceof Error ? e.message : e}`);
    batchBalances = null;
  }

  for (const [symbol, config] of Object.entries(tokens)) {
    try {
      let balanceResult: { balance: string; formatted: string };

      console.log(`[DepositMonitor] Checking ${chain} ${symbol} for ${walletAddress.slice(0, 10)}...`);

      // 优先用批量结果；缺失则按链类型逐币种查询（回退）
      if (batchBalances && batchBalances[symbol]) {
        balanceResult = batchBalances[symbol];
      } else if (chain === 'tron') {
        balanceResult = await checkTronTokenBalance(rpcUrl, walletAddress, config.address, config.decimals, env.TRONGRID_API_KEY ?? '');
      } else if (chain === 'solana') {
        balanceResult = await checkSolanaTokenBalance(rpcUrl, walletAddress, config.address, config.decimals);
      } else {
        // EVM chains
        balanceResult = await checkEvmTokenBalance(rpcUrl, walletAddress, config.address, config.decimals);
      }

      console.log(`[DepositMonitor] ${chain} ${symbol} balance:`, balanceResult);

      // 从 KV 获取之前的余额
      const balanceKey = `deposit:balance:${chain}:${symbol}:${walletAddress}`;
      const previousBalance = await env.KV?.get(balanceKey) || '0';

      console.log(`[DepositMonitor] Previous balance for ${balanceKey}:`, previousBalance);

      const currentBalance = balanceResult.balance;
      const previousBigInt = BigInt(previousBalance);
      const currentBigInt = BigInt(currentBalance);

      console.log(`[DepositMonitor] Comparing: prev=${previousBigInt}, curr=${currentBigInt}`);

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
        // 三条链都优先按"枚举全部候选交易、核对总额"拆成多笔（同一轮询窗口内收到多笔转账时，
        // 每笔各自独立建档+铸币，避免只记住最后一笔、弄丢其余真实 hash——见
        // getSolanaDepositTransactions 顶部注释里的真实事故复盘，TRON/EVM 是同一类问题）。
        // 找不齐/只有一笔时回退到原来的单笔查找逻辑，行为与改动前完全一致。
        let txHash: string | null = null;
        let multiSubTransfers: Array<{ signature: string; amount: bigint }> | null = null;
        if (chain === 'solana') {
          const multi = await getSolanaDepositTransactions(rpcUrl, walletAddress, config.address, diff);
          const sum = multi.reduce((s, f) => s + f.amount, 0n);
          if (multi.length > 1 && sum === diff) {
            multiSubTransfers = multi;
          } else {
            txHash = await getSolanaDepositTransaction(rpcUrl, walletAddress, config.address);
            if (!txHash) {
              console.error(`[DepositMonitor] ❌ CRITICAL: 余额增加但无法找到交易签名！wallet=${walletAddress.slice(0, 12)}...`);
            }
          }
        } else if (chain === 'tron') {
          const multi = await getTronDepositTransactions(walletAddress, config.address, diff, env.ANKR_API_KEY ?? '');
          const sum = multi.reduce((s, f) => s + f.amount, 0n);
          if (multi.length > 1 && sum === diff) {
            multiSubTransfers = multi;
          } else {
            txHash = await getTronDepositTransaction(walletAddress, config.address, diff, env.ANKR_API_KEY ?? '');
            if (txHash) {
              console.log(`[DepositMonitor] ✅ TRON tx: ${txHash.slice(0, 12)}...`);
            } else {
              console.warn(`[DepositMonitor] ⚠️ TRON: 10min 内未找到匹配 tx，wallet=${walletAddress.slice(0, 12)}`);
            }
          }
        } else if (['ethereum', 'bsc'].includes(chain)) {
          // Ankr fallback URL（当 rpcUrl 被 env 变量覆盖为第三方时）
          const ankrEvmUrl = env.ANKR_API_KEY
            ? `https://rpc.ankr.com/${chain === 'ethereum' ? 'eth' : 'bsc'}/${env.ANKR_API_KEY}`
            : undefined;
          const multi = await getEvmDepositTransactions(rpcUrl, walletAddress, config.address, diff, ankrEvmUrl);
          const sum = multi.reduce((s, f) => s + f.amount, 0n);
          if (multi.length > 1 && sum === diff) {
            multiSubTransfers = multi;
          } else {
            txHash = await getEvmDepositTransaction(rpcUrl, walletAddress, config.address, diff, ankrEvmUrl);
            if (txHash) {
              console.log(`[DepositMonitor] ✅ EVM tx: ${txHash.slice(0, 12)}...`);
            } else {
              console.warn(`[DepositMonitor] ⚠️ EVM: 近 300 个区块未找到匹配 tx，wallet=${walletAddress.slice(0, 12)}`);
            }
          }
        }

        // 正常情况（单笔）：1 条记录；命中多笔拆分时：N 条各自独立的记录，
        // 每条都有自己真实的 amount + txHash，各自独立走下面的建档+铸币流程。
        const depositRecordsThisDetection: DepositDetection[] = multiSubTransfers
          ? multiSubTransfers.map((t) => ({
              chain,
              token: symbol,
              address: walletAddress,
              amount: (Number(t.amount) / Math.pow(10, config.decimals)).toFixed(config.decimals),
              rawAmount: t.amount.toString(),
              txHash: t.signature,
              previousBalance,
              newBalance: currentBalance,
              timestamp: new Date().toISOString(),
              privyUserId,
            }))
          : [{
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
            }];

        if (multiSubTransfers) {
          console.log(`[DepositMonitor] 🔀 ${chain} 拆分为 ${depositRecordsThisDetection.length} 笔独立入金记录: ${depositRecordsThisDetection.map(r => `${r.amount}(${r.txHash?.slice(0, 8)}...)`).join(', ')}`);
        }

        // 🔥 先更新余额，防止重复检测同一笔充值（无论拆成几条记录，最终余额只需写一次）
        // ⚠️ 即使 D1 保存失败，也要更新余额，否则会无限循环
        await env.KV?.put(balanceKey, currentBalance);

        for (const splitRecord of depositRecordsThisDetection) {
          deposits.push(splitRecord);

          // 记录充值事件到 KV（key 带 txHash 区分同一毫秒内拆出的多条记录）
          const eventKey = `deposit:event:${chain}:${walletAddress}:${Date.now()}:${splitRecord.txHash ?? Math.random().toString(36).slice(2)}`;
          await env.KV?.put(eventKey, JSON.stringify(splitRecord), {
            expirationTtl: 86400 * 30, // 30 天
          });

          // 🔥 写入 D1 数据库，供 Java 服务轮询
          try {
            await saveDepositToD1(env, splitRecord);
          } catch (error: any) {
            console.error(`[DepositMonitor] ❌ D1 save failed (balance already updated):`, {
              error: error.message,
              depositId: splitRecord.address.slice(0, 10),
              amount: splitRecord.amount,
              chain: splitRecord.chain,
            });
            // ⚠️ D1 失败不影响余额更新，避免无限重复检测
          }

          // 🔥 Direct mode: EVM/TRON 入金 → 从 musd ld 转出等额 MUSD
          // 按拆分后的每条记录（各自真实 rawAmount + txHash）独立铸造，而不是用外层合并
          // 后的 diff——否则窗口内多笔转账只会铸一次合并金额、且只挂最后一笔的 hash
          // （见 getSolanaDepositTransactions 顶部注释的真实事故复盘，TRON/EVM 同理）。
          // 非拆分场景（multiSubTransfers 为 null）时 depositRecordsThisDetection 恒为单条，
          // splitRecord.rawAmount === diff，行为与改动前完全一致。
          if (['ethereum', 'bsc', 'tron'].includes(chain) && env.DEPOSIT_DEBRIDGE_ENABLED !== 'true') {
            try {
              // 无 txHash 时用 prevBalance+本条 rawAmount 区分同额多次入金，避免碰撞
              const dedupKey = splitRecord.txHash
                ? `musd:mint:dedup:${splitRecord.txHash}`
                : `musd:mint:dedup:${walletAddress}:${previousBalance}:${splitRecord.rawAmount}`;
              const alreadyMinted = await env.KV?.get(dedupKey);
              if (alreadyMinted) {
                console.log(`[DepositMonitor] ⏭️ MUSD already transferred for direct deposit, skipping: ${dedupKey}`);
              } else if (privyUserId && privyUserId !== 'unknown') {
                await env.KV?.put(dedupKey, '1', { expirationTtl: 86400 * 7 });
                const mintAmount = BigInt(splitRecord.rawAmount);
                console.log(`[DepositMonitor] 🪙 Direct mode: transferring ${mintAmount.toString()} MUSD from warm vault for userId=${privyUserId} (${chain} ${symbol})...`);
                const issuanceTxKey = splitRecord.txHash || `kv:${dedupKey}`;
                const musdIssueTxKeyD = `musdissue_${issuanceTxKey.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
                // ⚠️ 必须 await（而非 fire-and-forget .then()）：Cloudflare Workers 的 cron 调用在
                //    scheduled() 返回后可能回收执行上下文，未 await 的嵌套 Promise 链可能在网络往返
                //    完成前被终止，导致 musd_deposit 写入（含本文件的诊断日志）静默永不执行。
                try {
                  const { txHash: sig, signer, musdAddress: issuedMusdAddrD } = await issueMusdToUser(env, mintAmount, privyUserId, musdIssueTxKeyD);
                  console.log(`[DepositMonitor] ✅ MUSD issued (direct, ${signer}): userId=${privyUserId} amount=${mintAmount.toString()} sig=${sig}`);
                  // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）；
                  //    webhook/兜底轮询按 safeheronTxKey 翻 confirmed。
                  if (env.D1_SAFEHERON_DATABASE && issuedMusdAddrD) {
                    try {
                      const { drizzle: drzlMdD } = await import('drizzle-orm/d1');
                      const mdSchemaD = await import('../database/safeheron-schema');
                      const mdDbD = drzlMdD(env.D1_SAFEHERON_DATABASE, { schema: mdSchemaD });
                      const { chainNetwork: cnD, contractAddress: caD, coinKey: ckD } = resolveSourceChainInfo(chain, symbol);
                      const insD = await mdDbD.insert(mdSchemaD.musdDeposits).values({
                        tradeAccountId: privyUserId,
                        musdAddress: issuedMusdAddrD,
                        musdTxHash: null,
                        amount: (Number(mintAmount) / 1_000_000).toFixed(6),
                        coinKey: ckD,
                        depositTxHash: issuanceTxKey,
                        safeheronTxKey: musdIssueTxKeyD,
                        chainNetwork: cnD,
                        contractAddress: caD,
                        status: 'pending',
                      }).onConflictDoNothing().returning({ id: mdSchemaD.musdDeposits.id });
                      console.log(`[MUSD Deposit] insert (direct) result: ${JSON.stringify(insD)} depositTxHash=${issuanceTxKey}`);
                    } catch (mdErrD: any) {
                      console.error('[MUSD Deposit] Failed to insert pending musd_deposit (direct):', mdErrD.message, mdErrD.stack, mdErrD.cause);
                      await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrD, amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey, error: mdErrD });
                    }
                  } else {
                    console.error(`[MUSD Deposit] skipped insert (direct): hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrD=${issuedMusdAddrD} depositTxHash=${issuanceTxKey}`);
                    await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrD ?? '', amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrD=${issuedMusdAddrD}` });
                  }
                } catch (issueErrD: any) {
                  console.error(`[DepositMonitor] ❌ MUSD transfer FAILED (direct): userId=${privyUserId} amount=${mintAmount.toString()} error=${issueErrD.message}`, issueErrD);
                  await env.KV?.delete(dedupKey);
                }
              } else {
                console.warn(`[DepositMonitor] ⚠️ MUSD transfer skipped (direct): unknown userId for ${walletAddress.slice(0, 12)}`);
              }
            } catch (mintErrD: any) {
              console.error(`[DepositMonitor] ❌ MUSD direct transfer error:`, mintErrD);
            }
          }

          // 🔥 Solana USDT 直接到账（swap 关闭时）→ 从 warm vault 发等额 MUSD，不做 swap。
          // 按拆分后的每条记录（各自真实 rawAmount + txHash）独立铸造——同一个坑之前只在
          // TRON/EVM 修过，这里之前仍用循环外的合并 depositRecord（拆分数组最后一条），
          // 窗口内多笔转账只会铸一次合并金额、且只挂最后一笔的 hash，见本文件顶部
          // getSolanaDepositTransactions 注释里的事故复盘。归集（consolidateUsdt）不按笔
          // 拆分，扫的是 token account 当前总余额，放到循环外统一做一次即可，见下方。
          if (chain === 'solana' && symbol === 'USDT' && env.DEPOSIT_SWAP_ENABLED === 'false' && env.DEPOSIT_DIRECT_ENABLED !== 'false') {
            try {
              const dedupKeyUsdt = splitRecord.txHash
                ? `musd:mint:dedup:${splitRecord.txHash}`
                : `musd:mint:dedup:${walletAddress}:${previousBalance}:${splitRecord.rawAmount}`;
              const alreadyMintedUsdt = await env.KV?.get(dedupKeyUsdt);
              if (alreadyMintedUsdt) {
                console.log(`[DepositMonitor] ⏭️ MUSD already issued for Solana USDT, skipping: ${dedupKeyUsdt}`);
              } else if (privyUserId && privyUserId !== 'unknown') {
                await env.KV?.put(dedupKeyUsdt, '1', { expirationTtl: 86400 * 7 });
                const mintAmountUsdt = BigInt(splitRecord.rawAmount);
                console.log(`[DepositMonitor] 🪙 Solana USDT direct: issuing ${mintAmountUsdt.toString()} MUSD for userId=${privyUserId}...`);
                const issuanceTxKeyUsdt = splitRecord.txHash || `kv:${dedupKeyUsdt}`;
                const musdIssueTxKeyUsdt = `musdissue_${issuanceTxKeyUsdt.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
                try {
                  const { txHash: sig, signer, musdAddress: issuedMusdAddrUsdt } = await issueMusdToUser(env, mintAmountUsdt, privyUserId, musdIssueTxKeyUsdt);
                  console.log(`[DepositMonitor] ✅ MUSD issued (Solana USDT direct, ${signer}): userId=${privyUserId} amount=${mintAmountUsdt.toString()} sig=${sig}`);
                  // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）；
                  //    webhook/兜底轮询按 safeheronTxKey 翻 confirmed。
                  if (env.D1_SAFEHERON_DATABASE && issuedMusdAddrUsdt) {
                    try {
                      const { drizzle: drzlMdUsdt } = await import('drizzle-orm/d1');
                      const mdSchemaUsdt = await import('../database/safeheron-schema');
                      const mdDbUsdt = drzlMdUsdt(env.D1_SAFEHERON_DATABASE, { schema: mdSchemaUsdt });
                      const { chainNetwork: cnUsdt, contractAddress: caUsdt, coinKey: ckUsdt } = resolveSourceChainInfo(chain, symbol);
                      const insUsdt = await mdDbUsdt.insert(mdSchemaUsdt.musdDeposits).values({
                        tradeAccountId: privyUserId,
                        musdAddress: issuedMusdAddrUsdt,
                        musdTxHash: null,
                        amount: (Number(mintAmountUsdt) / 1_000_000).toFixed(6),
                        coinKey: ckUsdt,
                        depositTxHash: issuanceTxKeyUsdt,
                        safeheronTxKey: musdIssueTxKeyUsdt,
                        chainNetwork: cnUsdt,
                        contractAddress: caUsdt,
                        status: 'pending',
                      }).onConflictDoNothing().returning({ id: mdSchemaUsdt.musdDeposits.id });
                      console.log(`[MUSD Deposit] insert (Solana USDT) result: ${JSON.stringify(insUsdt)} depositTxHash=${issuanceTxKeyUsdt}`);
                    } catch (mdErrUsdt: any) {
                      console.error('[MUSD Deposit] Failed to insert pending musd_deposit (Solana USDT):', mdErrUsdt.message, mdErrUsdt.stack, mdErrUsdt.cause);
                      await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrUsdt, amount: (Number(mintAmountUsdt) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKeyUsdt, error: mdErrUsdt });
                    }
                  } else {
                    console.error(`[MUSD Deposit] skipped insert (Solana USDT): hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrUsdt=${issuedMusdAddrUsdt} depositTxHash=${issuanceTxKeyUsdt}`);
                    await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrUsdt ?? '', amount: (Number(mintAmountUsdt) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKeyUsdt, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrUsdt=${issuedMusdAddrUsdt}` });
                  }
                } catch (issueErrUsdt: any) {
                  console.error(`[DepositMonitor] ❌ MUSD issue FAILED (Solana USDT): userId=${privyUserId} error=${issueErrUsdt.message}`, issueErrUsdt);
                  await env.KV?.delete(dedupKeyUsdt);
                }
              } else {
                console.warn(`[DepositMonitor] ⚠️ MUSD issue skipped (Solana USDT): unknown userId for ${walletAddress.slice(0, 12)}`);
              }
            } catch (usdtMintErr: any) {
              console.error(`[DepositMonitor] ❌ Solana USDT direct mint error:`, usdtMintErr);
            }
          }
        }

        // 🔥 Solana USDT：MUSD 已按每笔真实 transfer 独立发放（见上方循环内逻辑），这里只对
        // 本轮检测到的总余额做一次性归集——归集清空的是 token account 当前全部余额，与拆成
        // 几笔无关，不需要也不应该按 split 逐笔归集。
        // ⚠️ 必须 await + 归集后把基线（balanceKey）回退到 previousBalance（对齐 USDC 路径的
        // 写法）：否则基线会卡在"归集前"的高水位，下一笔新入金到账时，diff = 新余额 - 卡住的
        // 旧高水位，会被少算成"新余额 - 已被归集走的钱"，少掉的部分永远卡在用户地址、MUSD
        // 也少发——真实事故：0.21+4.9 两笔入金，第二笔因基线未回退被少算成 4.69，且"找到的
        // 入金 hash"其实是上一笔的归集转出交易（此时误把余额下降前的最新一笔 tx 当成入金）。
        if (chain === 'solana' && symbol === 'USDT' && env.DEPOSIT_SWAP_ENABLED === 'false' && env.DEPOSIT_DIRECT_ENABLED !== 'false' && privyUserId && privyUserId !== 'unknown') {
          try {
            const res = await consolidateUsdt(env, diff, privyUserId);
            if (res) console.log(`[DepositMonitor] ✅ USDT consolidated → ${res.destType}(${res.destAddress.slice(0,12)}…) txHash=${res.txHash}`);
          } catch (e: any) {
            console.warn(`[DepositMonitor] ⚠️ USDT consolidation failed (will retry on next sweep): ${e.message}`, e);
          } finally {
            // 成功→链上已降回 previousBalance；失败→USDT 留用户子地址，下轮 current>previousBalance 自动重试归集。
            await env.KV?.put(balanceKey, previousBalance);
          }
        }

        // 后续逻辑（零余额冷却清除 / 下方 Solana USDC 直发等）只对非拆分场景/特定链生效；
        // depositRecordsThisDetection 在非 solana-多笔拆分场景下恒为单条，取它代表本轮
        // 检测记录，与改动前变量名/语义保持一致。
        const depositRecord = depositRecordsThisDetection[depositRecordsThisDetection.length - 1]!;

        // 🔥 EVM 入金检测到余额增加 → 立即清除零余额冷却 key，让 auto-bridge cron 下次立即扫描
        if (['bsc', 'ethereum', 'polygon', 'base', 'avalanche', 'optimism'].includes(chain)) {
          const zeroKey = `scan:zero:${chain}:${walletAddress}:${symbol}`;
          await env.KV?.delete(zeroKey);
          console.log(`[DepositMonitor] 🧹 Cleared zero-balance cooldown: ${zeroKey}`);
        }

        // ⚠️ TRON 能量租赁已移至 auto-bridge 的 executeTronBridge（桥接转账前才租），
        //    避免在检测时对未达 $20 桥接闸门、不会桥接的入金浪费能量租赁费。

        // 🔥 Solana USDC 到账 → 铸造等额 MUSD（包含跨链桥到账场景）
        if (chain === 'solana' && symbol === 'USDC' && env.DEPOSIT_DIRECT_ENABLED !== 'false') {
          try {
            // 防重: 以 txHash 为 key，7 天内不重复铸造；无 txHash 时用 prevBalance+diff 避免同额碰撞
            const dedupKey = depositRecord.txHash
              ? `musd:mint:dedup:${depositRecord.txHash}`
              : `musd:mint:dedup:${walletAddress}:${previousBalance}:${diff.toString()}`;
            // 防重命中：swap 流程在广播时已写入 musd:mint:dedup:<txHash>，拦截 swap 产出 USDC 的重复铸造
            const alreadyMinted = await env.KV?.get(dedupKey);
            if (alreadyMinted) {
              // MUSD 已发放；但仍需确认 USDC 是否归集——否则残留 USDC 会永远卡在用户子地址。
              // （历史 bug：deBridge 完成回调铸了 MUSD 但不归集，此分支又跳过归集 → USDC 孤儿）
              const consolDoneKeyR = `consol:done:${depositRecord.txHash || `kv:${dedupKey}`}`;
              if (privyUserId && privyUserId !== 'unknown' && !(await env.KV?.get(consolDoneKeyR))) {
                try {
                  const cres = await consolidateUsdc(env, diff, privyUserId);
                  if (cres) {
                    await env.KV?.put(consolDoneKeyR, '1', { expirationTtl: 86400 * 7 });
                    console.log(`[DepositMonitor] ✅ 残留 USDC 已归集 → ${cres.destType}(${cres.destAddress}): userId=${privyUserId} amount=${diff.toString()} txHash=${cres.txHash}`);
                  }
                  await env.KV?.put(balanceKey, previousBalance); // 成功→链上已降回；未动→下轮重试
                } catch (cre: any) {
                  await env.KV?.put(balanceKey, previousBalance); // 归集失败，下轮重试
                  console.error(`[DepositMonitor] ❌ 残留 USDC 归集失败，下轮重试: ${cre.message}`, cre);
                }
              } else {
                console.log(`[DepositMonitor] ⏭️ MUSD 已发放且已归集，skip: ${dedupKey}`);
              }
            } else if (privyUserId && privyUserId !== 'unknown') {
              // 写防重 key（先写防重，再铸造，避免 Worker 超时导致重复入队）
              await env.KV?.put(dedupKey, '1', { expirationTtl: 86400 * 7 });
              // 🔥 若有跨链桥原始入金记录，铸造原始金额（补偿桥接手续费损耗）
              // 只有 EVM/TRON 作为源头时才会存在此 key
              const originKey = `bridge:origin:sol:${walletAddress}`;
              const originRaw = await env.KV?.get(originKey);
              let originInfo: { amount: string; chain: string; token: string } | null = null;
              if (originRaw) {
                try { originInfo = JSON.parse(originRaw); } catch { originInfo = { amount: originRaw, chain: 'evm', token: 'USDT' }; }
              }
              const mintAmount = originInfo && BigInt(originInfo.amount) > diff
                ? BigInt(originInfo.amount)
                : diff;
              if (originInfo) {
                console.log(`[DepositMonitor] 🪙 Bridge origin: chain=${originInfo.chain} token=${originInfo.token} amount=${originInfo.amount}, arrived: ${diff.toString()}, minting: ${mintAmount.toString()}`);
                await env.KV?.delete(originKey);
              }
              console.log(`[DepositMonitor] 🪙 Transferring ${mintAmount.toString()} MUSD from warm vault for userId=${privyUserId}...`);
              const issuanceTxKey1 = depositRecord.txHash || `kv:${dedupKey}`;
              const musdIssueTxKey1 = `musdissue_${issuanceTxKey1.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
              // §4.2 顺序：先归集 USDC 至冷钱包，确认成功后再发放 MUSD（§5.3 归集失败不发 MUSD）。
              // 用 consolDoneKey 标记归集完成，保证重试时不重复归集、也不丢失用户资产。
              const consolDoneKey = `consol:done:${issuanceTxKey1}`;

              // 发放 MUSD（归集成功后调用）
              const doIssueMusd = async () => {
                const { txHash: sig, signer, musdAddress: issuedMusdAddr1 } = await issueMusdToUser(env, mintAmount, privyUserId, musdIssueTxKey1);
                console.log(`[DepositMonitor] ✅ MUSD issued (${signer}): userId=${privyUserId} amount=${mintAmount.toString()} sig=${sig}`);
                // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）；
                //    webhook/兜底轮询按 safeheronTxKey 翻 confirmed。
                if (env.D1_SAFEHERON_DATABASE && issuedMusdAddr1) {
                  try {
                    const { drizzle: drzlMd1 } = await import('drizzle-orm/d1');
                    const mdSchema1 = await import('../database/safeheron-schema');
                    const mdDb1 = drzlMd1(env.D1_SAFEHERON_DATABASE, { schema: mdSchema1 });
                    const { chainNetwork: cn1, contractAddress: ca1, coinKey: ck1 } = resolveSourceChainInfo(chain, symbol);
                    const ins1 = await mdDb1.insert(mdSchema1.musdDeposits).values({
                      tradeAccountId: privyUserId,
                      musdAddress: issuedMusdAddr1,
                      musdTxHash: null,
                      amount: (Number(mintAmount) / 1_000_000).toFixed(6),
                      coinKey: ck1,
                      depositTxHash: issuanceTxKey1,
                      safeheronTxKey: musdIssueTxKey1,
                      chainNetwork: cn1,
                      contractAddress: ca1,
                      status: 'pending',
                    }).onConflictDoNothing().returning({ id: mdSchema1.musdDeposits.id });
                    console.log(`[MUSD Deposit] insert result: ${JSON.stringify(ins1)} depositTxHash=${issuanceTxKey1}`);
                  } catch (mdErr1: any) {
                    console.error('[MUSD Deposit] Failed to insert pending musd_deposit:', mdErr1.message, mdErr1.stack, mdErr1.cause);
                    await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddr1, amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey1, error: mdErr1 });
                  }
                } else {
                  console.error(`[MUSD Deposit] skipped insert: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr1=${issuedMusdAddr1} depositTxHash=${issuanceTxKey1}`);
                  await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddr1 ?? '', amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey1, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr1=${issuedMusdAddr1}` });
                }
                // 有补偿金额时写入 depositCompensations
                const compensationAmt = mintAmount - diff;
                if (compensationAmt > 0n && env.D1_SAFEHERON_DATABASE) {
                  try {
                    const { drizzle: drzl } = await import('drizzle-orm/d1');
                    const sch = await import('../database/privy-schema');
                    const compDb = drzl(env.D1_SAFEHERON_DATABASE, { schema: sch });
                    await compDb.insert(sch.depositCompensations).values({
                      compensationId:       `dc_autobr_${depositRecord.txHash || Date.now()}_${walletAddress.slice(0, 8)}`,
                      userId:               privyUserId,
                      depositId:            null,
                      bridgeOrderId:        null,
                      swapOrderId:          null,
                      sourceChain:          originInfo?.chain || 'evm',
                      sourceToken:          originInfo?.token || 'USDT',
                      originalTxHash:       depositRecord.txHash || null,
                      originalAmount:       mintAmount.toString(),
                      actualReceivedAmount: diff.toString(),
                      compensationAmount:   compensationAmt.toString(),
                      mintTxSignature:      sig,
                      status:               'completed',
                      createdAt:            new Date(),
                      updatedAt:            new Date(),
                    }).onConflictDoNothing();
                    console.log(`[DepositMonitor] 📝 Compensation recorded: ${compensationAmt.toString()} for userId=${privyUserId}`);
                  } catch (compErr: any) {
                    console.error(`[DepositMonitor] ❌ Failed to record compensation:`, compErr);
                  }
                }
              };

              // §5.1/§7.7：入金归集+发币写统一任务日志（审计溯源；失败用 no-retry，
              // 因入金 cron 每分钟重扫 + KV 去重已有自身重试机制）
              let depositTaskNo: string | null = null;
              if (env.D1_SAFEHERON_DATABASE) {
                try {
                  const { drizzle: drzlT } = await import('drizzle-orm/d1');
                  const tdb = drzlT(env.D1_SAFEHERON_DATABASE);
                  depositTaskNo = await createTask(tdb, {
                    taskType: 'issue', signProvider: 'safeheron', userId: privyUserId,
                    amount: mintAmount.toString(), currency: 'MUSD', chainId: 'SOL',
                    toAddr: walletAddress, refTable: 'musd_deposit', refId: issuanceTxKey1,
                    txHash: issuanceTxKey1,
                    metadata: { kind: 'deposit_issue', tradeAccountId: privyUserId, amount: mintAmount.toString(), consolidateAmount: diff.toString() },
                  });
                } catch { /* 任务日志失败不阻断入金 */ }
              }

              const alreadyConsolidated = await env.KV?.get(consolDoneKey);
              // 顺序（用户优先）：先发 MUSD 给用户，成功后再归集 USDC。
              // 归集失败不影响用户已得 MUSD —— USDC 留在平台托管的用户子地址（安全），
              // 回退基线让下轮 cron 重新检测并重试归集（musd:mint:dedup 防 MUSD 双发）。
              const issuePipeline = doIssueMusd().then(async () => {
                if (alreadyConsolidated) {
                  // 之前已归集（仅 MUSD 重试到此）→ 链上 USDC 已转走，基线回退到 post-归集值
                  await env.KV?.put(balanceKey, previousBalance);
                  return;
                }
                try {
                  const res = await consolidateUsdc(env, diff, privyUserId);
                  if (res) {
                    await env.KV?.put(consolDoneKey, '1', { expirationTtl: 86400 * 7 });
                    console.log(`[DepositMonitor] ✅ USDC consolidated → ${res.destType}(${res.destAddress}): userId=${privyUserId} amount=${diff.toString()} txHash=${res.txHash}`);
                  }
                  // 🔧 回退基线到 post-归集值（=previousBalance），避免 KV 高水位漏检：
                  // 成功→链上已降回 previousBalance；未执行/失败→保留 USDC，下轮重新检测重试归集。
                  await env.KV?.put(balanceKey, previousBalance);
                } catch (consolErr: any) {
                  await env.KV?.put(balanceKey, previousBalance); // 归集失败，回退基线下轮重试
                  console.error(`[DepositMonitor] ❌ 归集失败(MUSD 已发放)，USDC 留用户子地址下轮重试: ${consolErr.message}`, consolErr);
                }
              });

              issuePipeline
                .then(async () => {
                  if (depositTaskNo && env.D1_SAFEHERON_DATABASE) {
                    try {
                      const { drizzle: drzlT2 } = await import('drizzle-orm/d1');
                      await markConfirmed(drzlT2(env.D1_SAFEHERON_DATABASE), depositTaskNo, issuanceTxKey1);
                    } catch { /* ignore */ }
                  }
                })
                .catch(async (err: any) => {
                  console.error(`[DepositMonitor] ❌ 入金归集/发币失败: userId=${privyUserId} amount=${mintAmount.toString()} error=${err.message}`, err);
                  if (depositTaskNo && env.D1_SAFEHERON_DATABASE) {
                    try {
                      const { drizzle: drzlT3 } = await import('drizzle-orm/d1');
                      await markFailedFinal(drzlT3(env.D1_SAFEHERON_DATABASE), depositTaskNo, err.message);
                    } catch { /* ignore */ }
                  }
                  // 失败删除防重 key，允许下次重试（consolDoneKey 保证不重复归集）
                  env.KV?.delete(dedupKey).catch(() => {});
                });
            } else {
              console.warn(`[DepositMonitor] ⚠️ MUSD mint skipped: unknown userId for ${walletAddress.slice(0, 12)}`);
            }
          } catch (mintErr: any) {
            console.error(`[DepositMonitor] ❌ MUSD mint error:`, mintErr);
          }
        }

        // 🔥 Solana 非 USDC 自动 swap 成 USDC（调用 swap-withdrawal 路由）
        if (chain === 'solana' && symbol !== 'USDC' && LiFiSwapService.needsSwap(symbol) && env.DEPOSIT_SWAP_ENABLED !== 'false') {
          try {
            console.log(`[DepositMonitor] 🔄 Solana ${symbol} deposit detected, triggering auto-swap to USDC...`);
            
            const walletId = await getPrivyWalletIdByAddress(env, walletAddress);
            
            if (walletId) {
              // 查找关联的 depositId
              let linkedDepositId: string | undefined;
              if (env.D1_SAFEHERON_DATABASE) {
                try {
                  const { drizzle: drizzleImport } = await import('drizzle-orm/d1');
                  const coboSch = await import('../database/privy-schema');
                  const dbInner = drizzleImport(env.D1_SAFEHERON_DATABASE, { schema: coboSch });
                  const found = await dbInner
                    .select({ depositId: coboSch.deposits.depositId })
                    .from(coboSch.deposits)
                    .where(eq(coboSch.deposits.toAddress, walletAddress))
                    .orderBy(coboSch.deposits.createdAt)
                    .limit(1);
                  if (found.length > 0) linkedDepositId = found[0]!.depositId;
                } catch (lookupErr) {
                  console.warn('[DepositMonitor] linkedDepositId lookup failed:', lookupErr);
                }
              }

              // 优先使用新的 swap-withdrawal service（带 Ledger + 风控）
              try {
                const { default: swapRoute } = await import('./swap-withdrawal');
                const swapResp = await swapRoute.fetch(
                  new Request('https://internal/deposit', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'X-API-Key': env.TRADE_SERVICE_API_KEY || env.ADMIN_API_KEY || '',
                    },
                    body: JSON.stringify({
                      userId: privyUserId,
                      walletId,
                      walletAddress,
                      fromToken: symbol,
                      fromAmount: diff.toString(),
                      depositId: linkedDepositId,
                      slippageBps: 50,
                    }),
                  }),
                  env as any
                );
                const swapResult = await swapResp.json() as any;
                if (swapResult.success) {
                  console.log(`[DepositMonitor] ✅ Auto-swap via SwapRoute submitted: orderId=${swapResult.data?.orderId}`);
                } else {
                  throw new Error(swapResult.msg || 'SwapRoute failed');
                }
              } catch (swapRouteErr: any) {
                // Fallback：使用旧的 LiFiSwapService
                console.warn(`[DepositMonitor] ⚠️ SwapRoute failed, fallback to LiFiSwapService: ${swapRouteErr.message}`, swapRouteErr);
                const swapService = new LiFiSwapService(env);
                const swapResult = await swapService.swapToUsdc(config.address, diff.toString(), walletAddress, walletId);
                if (swapResult.success) {
                  console.log(`[DepositMonitor] ✅ Fallback auto-swap successful: txHash=${swapResult.txHash}`);
                } else {
                  console.error(`[DepositMonitor] ❌ Fallback auto-swap failed:`, swapResult.error);
                }
              }
            } else {
              console.warn(`[DepositMonitor] ⚠️ Cannot auto-swap: walletId not found for ${walletAddress.slice(0, 10)}...`);
            }
          } catch (swapError: any) {
            console.error(`[DepositMonitor] ❌ Auto-swap error:`, swapError);
          }
        }
      } else {
        // 没有新充值，但检查是否有非 USDC 余额需要 swap
        await env.KV?.put(balanceKey, currentBalance);
        
        // 🔥 如果 Solana 上有非 USDC 余额，自动 swap 成 USDC（swap 开关关闭时跳过）
        if (chain === 'solana' && symbol !== 'USDC' && currentBigInt > 0n && env.DEPOSIT_SWAP_ENABLED !== 'false') {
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
                await env.KV?.put(balanceKey, '0');
              } else {
                console.error(`[DepositMonitor] ❌ Auto-swap failed:`, swapResult.error);
              }
            } else {
              console.warn(`[DepositMonitor] ⚠️ Cannot auto-swap: walletId not found for ${walletAddress.slice(0, 10)}...`);
            }
          } catch (swapError: any) {
            console.error(`[DepositMonitor] ❌ Auto-swap error:`, swapError);
          }
        }

        // 🔥 Solana USDC 残留兜底归集（解耦于 delta 检测）：
        // 用户子地址的 USDC 应在入金处理后归零；若上一轮「铸了 MUSD 但没归集」
        //（旧代码 alreadyMinted 分支跳过 / 归集失败 / 进程中断），KV 基线会卡在高水位，
        // delta 门 (current>previous) 永远进不去 → USDC 永久孤儿。这里以「链上余额>0」为准
        // 把残留全额扫到金库，自愈这类卡单、也兜底未来任何归集缺口。
        // 安全性：①不铸 MUSD（铸币由 delta 路径 + musd:mint:dedup 负责，此处只搬 USDC）；
        //        ②不写 deposits/ledger（避免重复记账）；③进入 else 分支意味着该余额在更早一轮
        //          已被 delta 门检测并入账过（已铸 MUSD），不会出现「未上账先扫走」的竞态吞单；
        //        ④不改 balanceKey，以链上余额为唯一真相（成功→下轮 current=0 自动跳过；失败→保留重试）。
        if (chain === 'solana' && symbol === 'USDC' && currentBigInt > 0n
            && privyUserId && privyUserId !== 'unknown'
            && env.DEPOSIT_DIRECT_ENABLED !== 'false') {
          // 短锁防与 delta 路径的后台异步归集竞态（避免同一笔残留被重复广播）
          const residualLockKey = `consol:residual:solana:USDC:${walletAddress}`;
          if (await env.KV?.get(residualLockKey)) {
            console.log(`[DepositMonitor] ⏭️ 残留 USDC 归集冷却中，skip: ${walletAddress.slice(0, 12)}…`);
          } else {
            await env.KV?.put(residualLockKey, '1', { expirationTtl: 180 });
            try {
              console.log(`[DepositMonitor] 🧹 检测到未归集残留 USDC ${balanceResult.formatted}，兜底归集 userId=${privyUserId}...`);
              const res = await consolidateUsdc(env, currentBigInt, privyUserId);
              if (res) {
                console.log(`[DepositMonitor] ✅ 残留 USDC 兜底归集 → ${res.destType}(${res.destAddress}): userId=${privyUserId} amount=${currentBigInt} txHash=${res.txHash}`);
              }
            } catch (residualErr: any) {
              console.error(`[DepositMonitor] ❌ 残留 USDC 兜底归集失败，下轮重试: ${residualErr.message}`, residualErr);
            }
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
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) {
    console.warn('[DepositMonitor] D1_SAFEHERON_DATABASE not configured, skipping D1 save');
    return;
  }

  try {
    const { drizzle } = await import('drizzle-orm/d1');
    const coboSchema = await import('../database/privy-schema');
    const db = drizzle(d1, { schema: coboSchema });

    let depositId = `DEP-${Date.now()}-${deposit.address.slice(0, 8)}`;
    const now = new Date();

    // 🔥 查询 tradeAccountId 和 walletId（从 userDepositAddresses 表）
    // 注意：'unknown' 视为空值，优先从 DB/KV 反查真实 userId
    let tradeAccountId = (deposit.privyUserId && deposit.privyUserId !== 'unknown') ? deposit.privyUserId : '';
    let walletId = 'unknown';
    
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
        // 🔥 如果传入的 privyUserId 为空，使用数据库中的 userId
        if (!tradeAccountId && addressInfo[0]?.userId) {
          tradeAccountId = addressInfo[0].userId;
          console.log(`[DepositMonitor] 🔧 Retrieved tradeAccountId from DB: ${tradeAccountId}`);
        }
      }
    } catch (e) {
      console.warn('[DepositMonitor] Failed to lookup wallet info:', e);
    }
    
    // 🔥 如果还是没有找到 tradeAccountId，从 KV 查询
    if (!tradeAccountId) {
      try {
        // 🔥 方法1: 优先使用反向映射 solana:wallet:by-address:{address} -> tradeAccountId
        const byAddressKey = `solana:wallet:by-address:${deposit.address}`;
        const directTradeAccountId = await env.KV?.get(byAddressKey);
        if (directTradeAccountId) {
          tradeAccountId = directTradeAccountId;
          console.log(`[DepositMonitor] 🔧 Retrieved tradeAccountId from by-address mapping: ${tradeAccountId}`);
        }
      } catch (kvError) {
        console.warn('[DepositMonitor] Failed to lookup tradeAccountId from by-address:', kvError);
      }
    }
    
    // 🔥 方法2: 如果反向映射没找到，遍历所有钱包查找
    if (!tradeAccountId) {
      try {
        // 通过地址查找对应的 tradeAccountId (从 solana:wallet:trade-account:* 映射)
        const privyPrefix = 'solana:wallet:trade-account:';
        const privyList = await env.KV?.list({ prefix: privyPrefix, limit: 1000 });
        
        if (privyList?.keys) {
          for (const key of privyList.keys) {
            const kvTradeAccountId = key.name.replace(privyPrefix, '');
            const kvWalletId = await env.KV?.get(key.name);
            
            if (kvWalletId) {
              const addressKey = `solana:wallet:address:${kvWalletId}`;
              const kvAddress = await env.KV?.get(addressKey);
              
              if (kvAddress === deposit.address) {
                tradeAccountId = kvTradeAccountId;
                console.log(`[DepositMonitor] 🔧 Retrieved tradeAccountId from KV scan: ${tradeAccountId}`);
                break;
              }
            }
          }
        }
      } catch (kvError) {
        console.warn('[DepositMonitor] Failed to lookup tradeAccountId from KV scan:', kvError);
      }
    }
    
    // 🔥 如果实在找不到，记录错误并抛出异常，避免写入 'unknown'
    if (!tradeAccountId) {
      const errorMsg = `Cannot find tradeAccountId for address ${deposit.address}`;
      console.error(`[DepositMonitor] ❌ ${errorMsg}`);
      throw new Error(errorMsg);
    }

    // 将链名转换为 chainId 格式
    const chainIdMap: Record<string, string> = {
      solana: 'SOL',
      ethereum: 'ETH',
      tron: 'TRON',
      bsc: 'BSC',
      base: 'BASE',
      polygon: 'MATIC',
    };
    const chainId = chainIdMap[deposit.chain] || deposit.chain.toUpperCase();

    // 🔥 Direct 模式：ETH/TRON 充值映射成 Solana 地址写入，供 Java Solana 扫描器发现并回调 trade-core
    // trade-core 只认识用户的 Solana 地址，传 ETH/TRON 地址会报"地址不对应"
    let effectiveChainId = chainId;
    let effectiveToAddress = deposit.address;
    let effectiveWalletId = walletId;
    let effectiveTokenId = `${chainId}_${deposit.token}`;

    const isNonSolanaChain = ['ETH', 'TRON', 'BSC', 'BASE', 'MATIC'].includes(chainId);
    const isDirectMode = env.DEPOSIT_DEBRIDGE_ENABLED !== 'true';

    if (isNonSolanaChain && isDirectMode) {
      try {
        const solanaRow = await db
          .select({
            address: coboSchema.userDepositAddresses.address,
            walletId: coboSchema.userDepositAddresses.walletId,
          })
          .from(coboSchema.userDepositAddresses)
          .where(and(
            eq(coboSchema.userDepositAddresses.userId, tradeAccountId),
            eq(coboSchema.userDepositAddresses.chainId, 'SOL'),
            eq(coboSchema.userDepositAddresses.status, 'active')
          ))
          .limit(1);

        if (solanaRow.length > 0 && solanaRow[0]?.address) {
          effectiveChainId = 'SOL';
          effectiveToAddress = solanaRow[0].address;
          effectiveWalletId = solanaRow[0].walletId || walletId;
          effectiveTokenId = 'SOL_USDC'; // direct 模式：TRON/EVM USDT 统一映射为 SOL_USDC，Java 以 coinKey=SOL_USDC 回调 trade-core
          console.log(`[DepositMonitor] 🔄 Direct mode remap: ${deposit.chain} ${deposit.token} ${deposit.address.slice(0, 10)} → SOL ${solanaRow[0].address.slice(0, 10)} userId=${tradeAccountId}`);
        } else {
          console.warn(`[DepositMonitor] ⚠️ Direct mode: no active Solana address for userId=${tradeAccountId}, keeping original chain=${chainId}`);
        }
      } catch (remapErr: any) {
        console.warn('[DepositMonitor] Failed to lookup Solana address for remap:', remapErr);
      }
    }

    // 🔥 中间态入金不写 deposits 表，避免「源链入金」与「USDC 到账」两次通知
    // （通知由 Java 后端轮询 deposits 表触发）。两类中间态最终都以 SOL_USDC 到账时统一写表+发币+通知：
    //   1) Solana 非 USDC（USDT/SOL 等）→ swap 换成 USDC（swap 模式时）
    //   2) 非 Solana 链（ETH/TRON 等）且 DeBridge 开启 → 跨链桥到 Solana USDC
    // 审计仍记 Ledger 事件。注：DeBridge 关闭时(direct 模式)ETH/TRON 为最终入账，仍需写表。
    // Direct 模式下 Solana USDT 也是最终入账（直接发 MUSD），不是中间态。
    const isSolanaUsdtDirect = chainId === 'SOL' && deposit.token === 'USDT' &&
      env.DEPOSIT_SWAP_ENABLED === 'false' && env.DEPOSIT_DIRECT_ENABLED !== 'false';
    if (isSolanaUsdtDirect) {
      effectiveTokenId = 'SOL_USDC'; // Solana USDT direct 模式：Java 以 coinKey=SOL_USDC 回调 trade-core
    }
    const isConversionIntermediate =
      (chainId === 'SOL' && deposit.token !== 'USDC' && !isSolanaUsdtDirect) ||
      (chainId !== 'SOL' && env.DEPOSIT_DEBRIDGE_ENABLED === 'true');

    // 🔥 用 onConflictDoUpdate 防止 transactionId UNIQUE 冲突（同一笔 txHash 重复检测时更新 userId）
    // TRON/EVM direct 模式没有真实 on-chain txHash，用 depositId 占位，确保 trade-core 每笔唯一（防 dedup 吞单）
    const effectiveTxHash = deposit.txHash || (isNonSolanaChain && isDirectMode ? depositId : null);
    if (!isConversionIntermediate) {
    // 原始入金链 + 合约（即使 direct 模式 effectiveChainId/effectiveTokenId 映射成 SOL_USDC，也保留用户实际充值的链/合约）
    const sourceChainNetwork   = SOURCE_CHAIN_NETWORK[chainId] ?? chainId;
    const sourceContractAddress = SOURCE_CONTRACT_ADDRESS[`${chainId}_${deposit.token}`] ?? null;

    await db.insert(coboSchema.deposits).values({
      depositId,
      transactionId: effectiveTxHash,
      userId: tradeAccountId,
      walletId: effectiveWalletId,
      chainId: effectiveChainId,
      tokenId: effectiveTokenId,
      fromAddress: 'external', // 外部充值
      toAddress: effectiveToAddress,
      amount: deposit.rawAmount, // 原始金额（最小单位）
      txHash: effectiveTxHash,
      status: 'completed',
      confirmations: REQUIRED_CONFIRMATIONS[deposit.chain] ?? 1,
      requiredConfirmations: REQUIRED_CONFIRMATIONS[deposit.chain] ?? 1,
      sourceChainNetwork,
      sourceContractAddress,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    }).onConflictDoUpdate({
      target: coboSchema.deposits.transactionId,
      set: {
        userId: tradeAccountId,
        walletId,
        status: 'completed',
        sourceChainNetwork,
        sourceContractAddress,
        updatedAt: now,
        completedAt: now,
      },
    });

    console.log(`[DepositMonitor] ✅ Saved deposit to D1: ${depositId}, userId=${tradeAccountId}, amount=${deposit.amount} ${deposit.token}`);

    // upsert 可能因 transactionId UNIQUE 冲突而保留了旧 depositId，
    // 查一次实际入库的 depositId，确保 ledger 事件与 deposits 表一致
    if (deposit.txHash) {
      const actualDeposit = await db
        .select({ depositId: coboSchema.deposits.depositId })
        .from(coboSchema.deposits)
        .where(eq(coboSchema.deposits.transactionId, deposit.txHash))
        .limit(1);
      if (actualDeposit[0]?.depositId && actualDeposit[0].depositId !== depositId) {
        console.log(`[DepositMonitor] depositId corrected: ${depositId} → ${actualDeposit[0].depositId}`);
        depositId = actualDeposit[0].depositId;
      }
    }
    } else {
      console.log(`[DepositMonitor] ⏭️ ${chainId} ${deposit.token} 为转换中间态(swap/bridge)，跳过写入 deposits 表（最终以 SOL_USDC 到账时统一记账+通知+发币）`);
    }

    // ==================== Ledger 集成 ====================
    const isSolanaUsdc = chainId === 'SOL' && deposit.token === 'USDC';
    const isSolanaNonUsdc = chainId === 'SOL' && deposit.token !== 'USDC';
    const isNonSolana = chainId !== 'SOL';

    // 1. 记录「检测到充值」Ledger 事件
    await recordLedgerEvent({
      userId: tradeAccountId,
      eventType: 'deposit_detected',
      depositId,
      chain: chainId,
      token: deposit.token,
      amount: deposit.rawAmount,
      txHash: deposit.txHash || undefined,
      metadata: { address: deposit.address, isSolanaUsdc, isSolanaNonUsdc, isNonSolana },
      db,
    });

    // 2. Solana USDC 直通：立即完成入金，更新余额 + 开放交易权限
    if (isSolanaUsdc) {
      try {
        // 🔥 先读 bridge:origin key（仅 EVM/TRON 桥接来源时存在），决定铸造/通知金额
        // 必须在 completeDeposit 之前读取，以便通知金额正确
        const solOriginKey = `bridge:origin:sol:${deposit.address}`;
        const solOriginRaw = await env.KV?.get(solOriginKey);
        let solOriginInfo: { amount: string; chain: string; token: string } | null = null;
        if (solOriginRaw) {
          try { solOriginInfo = JSON.parse(solOriginRaw); } catch { solOriginInfo = { amount: solOriginRaw, chain: 'evm', token: 'USDT' }; }
        }
        const rawAmountBigInt = BigInt(deposit.rawAmount);
        const mintAmountForD1 = solOriginInfo && BigInt(solOriginInfo.amount) > rawAmountBigInt
          ? BigInt(solOriginInfo.amount)
          : rawAmountBigInt;
        if (solOriginInfo) {
          console.log(`[MUSD Mint] 🪙 Bridge origin: chain=${solOriginInfo.chain} token=${solOriginInfo.token} amount=${solOriginInfo.amount}, arrived: ${deposit.rawAmount}, minting: ${mintAmountForD1.toString()}`);
          await env.KV?.delete(solOriginKey);
          // 🔥 同步更新 D1 deposits.amount 为原始金额，Java 后端通知金额正确
          try {
            await db.update(coboSchema.deposits)
              .set({ amount: mintAmountForD1.toString(), updatedAt: new Date() })
              .where(eq(coboSchema.deposits.depositId, depositId));
          } catch (updErr: any) {
            console.warn(`[MUSD Mint] Failed to update deposits.amount:`, updErr);
          }
        }

        // 🔥 发币成功才上账：先发 MUSD，成功后再 completeDeposit；失败则不上账、报异常转 manual-credit 待办
        //（避免"账本有余额、链上没 MUSD"的半失败态）
        const doCompleteDeposit = async () => {
          await completeDeposit({
            userId: tradeAccountId,
            depositId,
            tokenId: 'SOL_USDC',
            chainId: 'SOL',
            amount: mintAmountForD1.toString(),
            txHash: deposit.txHash || undefined,
            db,
          });
        };

        // ── MUSD 发放：充值完成后从 musd_manager(Safeheron) 转出等额 MUSD 至用户 MUSD 钱包 ──
        // 防重：以 txHash 或 depositId 为 key，7 天内不重复发放（防止余额检测路径同时触发）
        const mintDedupKey = deposit.txHash
          ? `musd:mint:dedup:${deposit.txHash}`
          : `musd:mint:dedup:deposit:${depositId}`;
        const alreadyMintedByOtherPath = await env.KV?.get(mintDedupKey);
        const issuanceTxKey2 = deposit.txHash || `deposit:${depositId}`;

        if (alreadyMintedByOtherPath) {
          // MUSD 已由其它路径发放 → 直接上账
          console.log(`[MUSD Mint] ⏭️ Already minted for deposit=${depositId}, completing deposit`);
          await doCompleteDeposit();
        } else {
          await env.KV?.put(mintDedupKey, '1', { expirationTtl: 86400 * 7 });
          // Safeheron 发放 txKey（customerRefId，供 webhook 确认时按此匹配 musd_deposit；≤60 字符）
          const musdIssueTxKey = `musdissue_${depositId.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
          try {
            // ── 发币（await：成功才上账）──
            const { txHash: mintSig, signer, musdAddress: issuedMusdAddr } = await issueMusdToUser(env, mintAmountForD1, tradeAccountId, musdIssueTxKey);
            console.log(
              `[MUSD Mint] (${signer}) deposit=${depositId} tradeAccountId=${tradeAccountId}`,
              `amount=${mintAmountForD1.toString()} sig=${mintSig} musdWallet=${issuedMusdAddr}`,
            );
            // 🔥 写 musd_deposit(pending)：MUSD 到账表，供 Java 轮询回调 trade-core（用 MUSD 钱包地址+MUSD tx）。
            //   status=pending → 待 Safeheron 确认 MUSD tx 上链成功后由 webhook/轮询翻 confirmed。
            if (env.D1_SAFEHERON_DATABASE && issuedMusdAddr) {
              try {
                const { drizzle: drzlMd } = await import('drizzle-orm/d1');
                const mdSchema = await import('../database/safeheron-schema');
                const mdDb = drzlMd(env.D1_SAFEHERON_DATABASE, { schema: mdSchema });
                const { chainNetwork: cn4, contractAddress: ca4, coinKey: ck4 } = resolveSourceChainInfo(deposit.chain, deposit.token);
                const ins = await mdDb.insert(mdSchema.musdDeposits).values({
                  tradeAccountId,
                  musdAddress: issuedMusdAddr,
                  musdTxHash: null,                 // 确认后由 webhook 回填真实链上 tx
                  amount: (Number(mintAmountForD1) / 1_000_000).toFixed(6),
                  coinKey: ck4,
                  depositTxHash: issuanceTxKey2,
                  safeheronTxKey: musdIssueTxKey,
                  chainNetwork: cn4,
                  contractAddress: ca4,
                  status: 'pending',
                }).onConflictDoNothing().returning({ id: mdSchema.musdDeposits.id });
                console.log(`[MUSD Deposit] insert result: ${JSON.stringify(ins)} depositTxHash=${issuanceTxKey2}`);
              } catch (mdErr: any) {
                console.error('[MUSD Deposit] Failed to insert pending musd_deposit:', mdErr.message, mdErr.stack, mdErr.cause);
                await logMusdDepositInsertFailure(env, { tradeAccountId, toAddr: issuedMusdAddr, amount: (Number(mintAmountForD1) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey2, error: mdErr });
              }
            } else {
              console.error(`[MUSD Deposit] skipped insert: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr=${issuedMusdAddr} depositTxHash=${issuanceTxKey2}`);
              await logMusdDepositInsertFailure(env, { tradeAccountId, toAddr: issuedMusdAddr ?? '', amount: (Number(mintAmountForD1) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey2, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr=${issuedMusdAddr}` });
            }
            // 🔥 发币成功 → 上账（user_balances + deposit_completed + trading_enabled）
            await doCompleteDeposit();
            // 🔥 有补偿金额时写入 depositCompensations
            const rawAmountBn2 = BigInt(deposit.rawAmount);
            const compensationAmt2 = mintAmountForD1 - rawAmountBn2;
            if (compensationAmt2 > 0n && env.D1_SAFEHERON_DATABASE) {
              try {
                const { drizzle: drzl2 } = await import('drizzle-orm/d1');
                const sch2 = await import('../database/privy-schema');
                const compDb2 = drzl2(env.D1_SAFEHERON_DATABASE, { schema: sch2 });
                await compDb2.insert(sch2.depositCompensations).values({
                  compensationId:       `dc_autobr_${deposit.txHash || depositId}_${tradeAccountId.slice(0, 8)}`,
                  userId:               tradeAccountId,
                  depositId:            depositId,
                  bridgeOrderId:        null,
                  swapOrderId:          null,
                  sourceChain:          solOriginInfo?.chain || 'evm',
                  sourceToken:          solOriginInfo?.token || deposit.token,
                  originalTxHash:       deposit.txHash || null,
                  originalAmount:       mintAmountForD1.toString(),
                  actualReceivedAmount: deposit.rawAmount,
                  compensationAmount:   compensationAmt2.toString(),
                  mintTxSignature:      mintSig,
                  status:               'completed',
                  createdAt:            new Date(),
                  updatedAt:            new Date(),
                }).onConflictDoNothing();
                console.log(`[MUSD Mint] 📝 Compensation recorded: ${compensationAmt2.toString()} for tradeAccountId=${tradeAccountId}`);
              } catch (compErr: any) {
                console.error(`[MUSD Mint] ❌ Failed to record compensation:`, compErr);
              }
            }
          } catch (mintErr: any) {
            // 🔥 发币失败 → 不上账（不 completeDeposit），删除防重 key 允许重试，
            //    报渠道异常转 manual-credit 待办（未发币成功，musd_deposit 无行）。
            console.error(
              `[MUSD Mint] FAILED for deposit=${depositId} tradeAccountId=${tradeAccountId}: ${mintErr.message} — 入金未上账，待 manual-credit`,
            );
            env.KV?.delete(mintDedupKey).catch(() => {});
            // 发币失败：把 deposit 置回非终态，避免 Java 轮询把它当"已完成"回调 trade-core 上账
            try {
              await db.update(coboSchema.deposits)
                .set({ status: 'confirming', updatedAt: new Date() })
                .where(eq(coboSchema.deposits.depositId, depositId));
            } catch (stErr: any) {
              console.warn('[MUSD Mint] 置 deposit=confirming 失败:', stErr);
            }
            try {
              await reportChannelException({
                userId: tradeAccountId,
                depositId,
                ioType: 'deposit',
                channelType: 'direct',
                chain: 'SOL',
                token: 'USDC',
                amount: mintAmountForD1.toString(),
                address: deposit.address,
                reason: 'signature_failed',
                detail: `MUSD 发放失败，入金未上账，待 manual-credit（refTxHash=${issuanceTxKey2}）: ${mintErr.message}`,
                db,
              });
            } catch (excErr: any) {
              console.error('[MUSD Mint] reportChannelException failed:', excErr);
            }
          }
        }
      } catch (ledgerErr: any) {
        console.error(`[DepositMonitor] Ledger completeDeposit failed for ${depositId}:`, ledgerErr);
      }
    }

    // 3. Solana 非 USDC：记录待 Swap 汇总
    if (isSolanaNonUsdc) {
      try {
        const existingSummary = await db
          .select()
          .from(coboSchema.pendingSwapSummary)
          .where(
            and(
              eq(coboSchema.pendingSwapSummary.userId, tradeAccountId),
              eq(coboSchema.pendingSwapSummary.token, deposit.token),
              eq(coboSchema.pendingSwapSummary.address, deposit.address)
            )
          )
          .limit(1);

        const newPendingAmount = (BigInt(existingSummary[0]?.pendingAmount ?? '0') + BigInt(deposit.rawAmount)).toString();
        const newCount = (existingSummary[0]?.pendingCount ?? 0) + 1;

        if (existingSummary.length === 0) {
          await db.insert(coboSchema.pendingSwapSummary).values({
            userId: tradeAccountId,
            chain: 'SOL',
            token: deposit.token,
            address: deposit.address,
            pendingAmount: deposit.rawAmount,
            pendingCount: 1,
            lastDepositTxHash: deposit.txHash || null,
            lastUpdated: now,
          }).onConflictDoNothing();
        } else {
          await db.update(coboSchema.pendingSwapSummary)
            .set({ pendingAmount: newPendingAmount, pendingCount: newCount, lastDepositTxHash: deposit.txHash || null, lastUpdated: now })
            .where(
              and(
                eq(coboSchema.pendingSwapSummary.userId, tradeAccountId),
                eq(coboSchema.pendingSwapSummary.token, deposit.token),
                eq(coboSchema.pendingSwapSummary.address, deposit.address)
              )
            );
        }
        console.log(`[DepositMonitor] 📋 PendingSwap updated: user=${tradeAccountId.slice(0, 8)}... ${deposit.token}=${newPendingAmount}`);
      } catch (summaryErr: any) {
        console.error(`[DepositMonitor] PendingSwap update failed:`, summaryErr);
      }
    }

    // 4. 非 Solana 链：风控检查 + 记录待 Bridge 汇总
    if (isNonSolana) {
      // 风控：检查 Bridge 日限额
      // ⚠️ 限额配置为 6 位精度（USDC），但 deposit.rawAmount 是代币原生精度
      //（EVM USDT/USDC 为 18 位），直接传会让 1.9e19 > 1e11 恒成立 → 误判"金额已达上限"。
      // 用人类可读 deposit.amount 归一到 6 位微单位再传。
      const bridgeAmount6 = BigInt(Math.round(Number(deposit.amount) * 1_000_000)).toString();
      try {
        const riskCheck = await checkAndIncrementBridgeLimit({
          userId: tradeAccountId,
          amount: bridgeAmount6,
          db,
        });
        if (!riskCheck.allowed) {
          console.warn(`[DepositMonitor] ⚠️ Bridge risk limit hit for ${tradeAccountId.slice(0, 8)}...: ${riskCheck.reason}`);
          await reportChannelException({
            userId: tradeAccountId,
            depositId,
            ioType: 'deposit',
            channelType: 'bridge',
            chain: chainId,
            token: deposit.token,
            amount: deposit.rawAmount,
            address: deposit.address,
            reason: 'other',
            detail: `Risk limit: ${riskCheck.reason}`,
            db,
          });
          // 即使风控拦截，仍记录汇总（后续人工处理）
        }
      } catch (riskErr: any) {
        console.error(`[DepositMonitor] Risk check error:`, riskErr);
      }

      // 更新待 Bridge 汇总
      try {
        const existingBridgeSummary = await db
          .select()
          .from(coboSchema.pendingBridgeSummary)
          .where(
            and(
              eq(coboSchema.pendingBridgeSummary.userId, tradeAccountId),
              eq(coboSchema.pendingBridgeSummary.chain, chainId),
              eq(coboSchema.pendingBridgeSummary.token, deposit.token),
              eq(coboSchema.pendingBridgeSummary.address, deposit.address)
            )
          )
          .limit(1);

        const newPendingAmount = (BigInt(existingBridgeSummary[0]?.pendingAmount ?? '0') + BigInt(deposit.rawAmount)).toString();
        const newCount = (existingBridgeSummary[0]?.pendingCount ?? 0) + 1;

        if (existingBridgeSummary.length === 0) {
          await db.insert(coboSchema.pendingBridgeSummary).values({
            userId: tradeAccountId,
            chain: chainId,
            token: deposit.token,
            address: deposit.address,
            pendingAmount: deposit.rawAmount,
            pendingCount: 1,
            lastDepositTxHash: deposit.txHash || null,
            lastUpdated: now,
          }).onConflictDoNothing();
        } else {
          await db.update(coboSchema.pendingBridgeSummary)
            .set({ pendingAmount: newPendingAmount, pendingCount: newCount, lastDepositTxHash: deposit.txHash || null, lastUpdated: now })
            .where(
              and(
                eq(coboSchema.pendingBridgeSummary.userId, tradeAccountId),
                eq(coboSchema.pendingBridgeSummary.chain, chainId),
                eq(coboSchema.pendingBridgeSummary.token, deposit.token),
                eq(coboSchema.pendingBridgeSummary.address, deposit.address)
              )
            );
        }
        console.log(`[DepositMonitor] 📋 PendingBridge updated: user=${tradeAccountId.slice(0, 8)}... ${chainId}/${deposit.token}=${newPendingAmount}`);
      } catch (summaryErr: any) {
        console.error(`[DepositMonitor] PendingBridge update failed:`, summaryErr);
      }
    }
    // ==================== Ledger 集成结束 ====================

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
 * 🔥 支持 Privy 钱包（使用 solana:wallet:trade-account:* 键）
 */
// D1-backed KV is a real DB round trip per key — batch reads via IN (...)
// instead of firing one D1 connection per key through Promise.all.
async function kvGetMany(env: Env, keys: string[]): Promise<Map<string, string>> {
  const kv = env.KV as unknown as D1KVAdapter | undefined;
  if (!kv || keys.length === 0) return new Map();
  return kv.getMany(keys);
}

async function getMonitoredWallets(env: Env): Promise<Array<{ chain: string; address: string; userId: string }>> {
  const wallets: Array<{ chain: string; address: string; userId: string }> = [];

  // 🔥 1. 首先从 KV 获取 Privy Server Wallet（使用 trade-account 作为 key）
  const privyPrefix = 'solana:wallet:trade-account:';
  const privyList = await env.KV?.list({ prefix: privyPrefix, limit: 1000 });

  if (privyList?.keys && privyList.keys.length > 0) {
    const tradeAccountIds = privyList.keys.map((key) => key.name.replace(privyPrefix, ''));
    console.log(`[DepositMonitor] Found ${tradeAccountIds.length} Privy wallets in KV`);

    // Round 1: batch-fetch solana/evm/tron walletIds for every trade account
    const walletIdKeys: string[] = [];
    for (const id of tradeAccountIds) {
      walletIdKeys.push(
        `solana:wallet:trade-account:${id}`,
        `evm:wallet:trade-account:${id}`,
        `tron:wallet:trade-account:${id}`
      );
    }
    const walletIds = await kvGetMany(env, walletIdKeys);

    // Round 2: batch-fetch addresses for whatever walletIds resolved above
    const addressKeys: string[] = [];
    for (const id of tradeAccountIds) {
      const solWalletId = walletIds.get(`solana:wallet:trade-account:${id}`);
      const evmWalletId = walletIds.get(`evm:wallet:trade-account:${id}`);
      const tronWalletId = walletIds.get(`tron:wallet:trade-account:${id}`);
      if (solWalletId) addressKeys.push(`solana:wallet:address:${solWalletId}`);
      if (evmWalletId) addressKeys.push(`evm:wallet:address:${evmWalletId}`);
      if (tronWalletId) addressKeys.push(`tron:wallet:address:${tronWalletId}`);
    }
    const addresses = await kvGetMany(env, addressKeys);

    for (const tradeAccountId of tradeAccountIds) {
      const solWalletId = walletIds.get(`solana:wallet:trade-account:${tradeAccountId}`);
      const evmWalletId = walletIds.get(`evm:wallet:trade-account:${tradeAccountId}`);
      const tronWalletId = walletIds.get(`tron:wallet:trade-account:${tradeAccountId}`);

      if (solWalletId) {
        const address = addresses.get(`solana:wallet:address:${solWalletId}`);
        if (address) {
          console.log(`[DepositMonitor] 📍 Wallet: ${address.slice(0, 12)}... -> tradeAccountId: ${tradeAccountId}`);
          wallets.push({ chain: 'solana', address, userId: tradeAccountId });
        } else {
          console.warn(`[DepositMonitor] ⚠️ No address found for walletId: ${solWalletId}, tradeAccountId: ${tradeAccountId}`);
        }

        // 🔥 同时获取该 tradeAccount 的 EVM 和 TRON 地址（用于入金监控）
        if (evmWalletId) {
          const evmAddress = addresses.get(`evm:wallet:address:${evmWalletId}`);
          if (evmAddress && !wallets.some(w => w.address === evmAddress && w.chain === 'ethereum')) {
            wallets.push({ chain: 'ethereum', address: evmAddress, userId: tradeAccountId });
            wallets.push({ chain: 'bsc', address: evmAddress, userId: tradeAccountId });
          }
        }

        if (tronWalletId) {
          const tronAddress = addresses.get(`tron:wallet:address:${tronWalletId}`);
          if (tronAddress && !wallets.some(w => w.address === tronAddress && w.chain === 'tron')) {
            wallets.push({ chain: 'tron', address: tronAddress, userId: tradeAccountId });
          }
        }
      } else {
        console.warn(`[DepositMonitor] ⚠️ No walletId found for tradeAccount: ${tradeAccountId}`);
      }
    }
  }

  // 🔥 2. 也从 D1 数据库获取（userDepositAddresses 表）
  const d1 = env.D1_SAFEHERON_DATABASE;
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
            BSC: 'bsc',
            BASE: 'base',
            MATIC: 'polygon',
          };
          const chain = chainMap[addr.chainId] || addr.chainId.toLowerCase();
          // 只监控 TOKEN_CONFIG 支持的链，过滤掉 arbitrum 等不需要监控的链
          if (!TOKEN_CONFIG[chain as keyof typeof TOKEN_CONFIG]) {
            console.log(`[DepositMonitor] Skipping unsupported chain: ${chain} (chainId: ${addr.chainId})`);
            continue;
          }
          wallets.push({ chain, address: addr.address, userId: addr.userId });
        }
      }
    } catch (dbError) {
      console.error('[DepositMonitor] Error reading from D1:', dbError);
    }
  }

  // 3. 传统的 KV 钱包映射（保持向后兼容）
  const chains = ['tron', 'solana', 'evm'];
  
  for (const chain of chains) {
    const prefix = `${chain}:wallet:user:`;
    const list = await env.KV?.list({ prefix, limit: 1000 });

    if (list?.keys && list.keys.length > 0) {
      const walletIds = await kvGetMany(env, list.keys.map((key) => key.name));

      const addressKeys: string[] = [];
      for (const key of list.keys) {
        const walletId = walletIds.get(key.name);
        if (walletId) addressKeys.push(`${chain}:wallet:address:${walletId}`);
      }
      const addressesByWalletId = await kvGetMany(env, addressKeys);

      for (const key of list.keys) {
        const userId = key.name.replace(prefix, '');
        const walletId = walletIds.get(key.name);
        if (!walletId) continue;

        const address = addressesByWalletId.get(`${chain}:wallet:address:${walletId}`);
        if (!address) continue;

        // 避免重复
        const exists = wallets.some(w => w.address === address);
        if (!exists) {
          // EVM 钱包需要展开到所有 EVM 链
          if (chain === 'evm') {
            wallets.push({ chain: 'ethereum', address, userId });
            wallets.push({ chain: 'bsc', address, userId });
          } else {
            wallets.push({ chain, address, userId });
          }
        }
      }
    }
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

    // 🔥 热钱包过滤：只扫描 30 分钟内打开过充值页面的钱包
    const hotFlags = await kvGetMany(env, wallets.map(wallet => `deposit:hot:${wallet.chain}:${wallet.address}`));
    const hotWallets = wallets.filter(wallet => hotFlags.has(`deposit:hot:${wallet.chain}:${wallet.address}`));
    const skipped = wallets.length - hotWallets.length;
    console.log(`[DepositMonitor] Hot wallets: ${hotWallets.length}, skipped cold: ${skipped}`);

    // 🔥 并发扫描所有钱包，显著提升速度
    const depositPromises = hotWallets.map(wallet => 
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
      
      // 记录待处理的桥接任务
      for (const deposit of allDeposits) {
        const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
        await env.KV?.put(bridgeKey, JSON.stringify(deposit), {
          expirationTtl: 86400 * 7, // 7 天
        });
      }
    }

    return {
      success: true,
      scanned: hotWallets.length,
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
          balanceResult = await checkTronTokenBalance(rpcUrl, address, config.address, config.decimals, c.env.TRONGRID_API_KEY ?? '');
        } else {
          balanceResult = await checkEvmTokenBalance(rpcUrl, address, config.address, config.decimals);
        }
      } catch (err: any) {
        balanceResult = { balance: 'ERROR', formatted: err.message };
      }

      const balanceKey = `deposit:balance:${chain}:${symbol}:${address}`;
      const previousBalance = await env.KV?.get(balanceKey);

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

  // 不支持的链直接返回，不浪费 RPC 调用
  const SUPPORTED_CHAINS = Object.keys(TOKEN_CONFIG);
  if (!SUPPORTED_CHAINS.includes(chain)) {
    return c.json({ success: false, chain, address, deposits: [], message: `Chain '${chain}' is not monitored` }, 400);
  }

  try {
    // 用户正在前端主动轮询，标记为热钱包（30 分钟内 cron 优先扫描）
    await env.KV?.put(`deposit:hot:${chain}:${address}`, '1', { expirationTtl: 1800 });

    // 🔥 解析真实 userId：优先级 KV反向映射 > DB > Privy token > Header > 'unknown'
    let userId = c.req.header('X-Privy-User-Id') || '';

    // 1. 从 KV 反向映射查找（solana 链）
    if ((!userId || userId === 'unknown') && chain === 'solana') {
      const kvUserId = await env.KV?.get(`solana:wallet:by-address:${address}`);
      if (kvUserId) userId = kvUserId;
    }

    // 2. 从 D1 userDepositAddresses 表查找（所有链）
    if (!userId || userId === 'unknown') {
      if (env.D1_SAFEHERON_DATABASE) {
        try {
          const { drizzle: drizzleD1 } = await import('drizzle-orm/d1');
          const coboSch = await import('../database/privy-schema');
          const dbLookup = drizzleD1(env.D1_SAFEHERON_DATABASE, { schema: coboSch });
          const found = await dbLookup
            .select({ userId: coboSch.userDepositAddresses.userId })
            .from(coboSch.userDepositAddresses)
            .where(eq(coboSch.userDepositAddresses.address, address))
            .limit(1);
          if (found[0]?.userId) userId = found[0].userId;
        } catch (lookupErr) {
          console.warn('[DepositMonitor] userId D1 lookup failed:', lookupErr);
        }
      }
    }

    // 3. 从 Authorization Bearer 解析 Privy token
    if (!userId || userId === 'unknown') {
      const authHeader = c.req.header('Authorization');
      if (authHeader?.startsWith('Bearer ')) {
        const accessToken = authHeader.substring(7);
        try {
          const { PrivyClient } = await import('@privy-io/server-auth');
          const privy = new PrivyClient(env.PRIVY_APP_ID || '', env.PRIVY_APP_SECRET || '');
          const claims = await privy.verifyAuthToken(accessToken);
          if (claims.userId) userId = claims.userId;
        } catch (verifyErr) {
          console.warn('[DepositMonitor] Privy token verify failed:', verifyErr);
        }
      }
    }

    if (!userId) userId = 'unknown';

    // 🔥 优先查询最近 5 分钟内 cron 已检测到的 KV 事件
    // 解决竞态：cron 先消费余额变化，前端余额比较看不到变化，但 KV 事件还存着
    const recentDeposits: DepositDetection[] = [];
    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
    const eventPrefix = `deposit:event:${chain}:${address}:`;
    const eventList = await env.KV?.list({ prefix: eventPrefix, limit: 20 });
    if (eventList?.keys) {
      for (const key of eventList.keys) {
        // key name: deposit:event:${chain}:${address}:${timestamp}
        const tsStr = key.name.slice(eventPrefix.length);
        const ts = parseInt(tsStr, 10);
        if (!isNaN(ts) && ts >= fiveMinutesAgo) {
          const data = await env.KV?.get(key.name);
          if (data) {
            recentDeposits.push(JSON.parse(data));
          }
        }
      }
    }

    if (recentDeposits.length > 0) {
      recentDeposits.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

      // 🔥 如果 KV 事件里 privyUserId 是 'unknown'，用已解析的 userId 补全，且补写 D1
      if (userId && userId !== 'unknown') {
        for (const dep of recentDeposits) {
          if (!dep.privyUserId || dep.privyUserId === 'unknown') {
            dep.privyUserId = userId;
            // 更新 KV 事件
            const eventPrefix = `deposit:event:${chain}:${address}:`;
            const keys = await env.KV?.list({ prefix: eventPrefix, limit: 20 });
            if (keys?.keys) {
              for (const k of keys.keys) {
                const raw = await env.KV?.get(k.name);
                if (raw) {
                  const stored = JSON.parse(raw) as DepositDetection;
                  if (stored.txHash === dep.txHash) {
                    stored.privyUserId = userId;
                    await env.KV?.put(k.name, JSON.stringify(stored), { expirationTtl: 86400 * 30 });
                    // 补写 D1
                    try {
                      await saveDepositToD1(env, stored);
                    } catch (e: any) {
                      console.warn(`[DepositMonitor] D1 补写失败（可能已存在）:`, e);
                    }
                  }
                }
              }
            }
          }
        }
      }

      console.log(`[DepositMonitor] ✅ Found ${recentDeposits.length} recent KV events for ${chain}/${address} (cron already processed)`);
      return c.json({
        success: true,
        chain,
        address,
        deposits: recentDeposits,
        timestamp: new Date().toISOString(),
        source: 'kv-events',
      });
    }

    // 🔥 KV 缓存：60 秒内同一 (chain, address) 不重复查询 Ankr，节省 RPC 调用次数
    const cacheKey = `deposit:check-cache:${chain}:${address}`;
    const cached = await env.KV?.get(cacheKey);
    if (cached) {
      console.log(`[DepositMonitor] Cache hit for ${chain}/${address}`);
      return c.json(JSON.parse(cached));
    }

    console.log(`[DepositMonitor] Checking ${chain}/${address}`);
    const deposits = await checkWalletDeposits(env, chain, address, userId);
    console.log(`[DepositMonitor] Found ${deposits.length} deposits`);

    const responseBody = {
      success: true,
      chain,
      address,
      deposits,
      timestamp: new Date().toISOString(),
    };

    // 缓存 60 秒（KV 最低 TTL 为 60 秒；只缓存无充值的响应，有充值时不缓存）
    if (deposits.length === 0) {
      await env.KV?.put(cacheKey, JSON.stringify(responseBody), { expirationTtl: 60 });
    }

    return c.json(responseBody);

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
    const chains = ['tron', 'ethereum', 'bsc', 'solana'];

    for (const chain of chains) {
      const prefix = `deposit:event:${chain}:${address}:`;
      const list = await env.KV?.list({ prefix, limit: 100 });

      if (list?.keys) {
        for (const key of list.keys) {
          const data = await env.KV?.get(key.name);
          if (data) {
            events.push(JSON.parse(data));
          }
        }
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
    const prefix = 'bridge:pending:';
    const list = await env.KV?.list({ prefix, limit: 100 });

    if (list?.keys) {
      for (const key of list.keys) {
        const data = await env.KV?.get(key.name);
        if (data) {
          pending.push(JSON.parse(data));
        }
      }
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

  // 🔥 热钱包过滤：只扫描 30 分钟内打开过充值页面的钱包
  const hotFlags = await Promise.all(
    wallets.map(wallet => env.KV?.get(`deposit:hot:${wallet.chain}:${wallet.address}`))
  );
  const hotWallets = wallets.filter((_, i) => !!hotFlags[i]);
  const skipped = wallets.length - hotWallets.length;
  console.log(`[DepositMonitor] Hot wallets: ${hotWallets.length}, skipped cold: ${skipped}`);

  const allDeposits: DepositDetection[] = [];

  const depositResults = await Promise.all(
    hotWallets.map(wallet =>
      checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId)
        .catch(error => {
          console.error(`[DepositMonitor] Error scanning ${wallet.chain}:${wallet.address.slice(0, 10)}:`, error);
          return [] as DepositDetection[];
        })
    )
  );
  allDeposits.push(...depositResults.flat());

  const duration = Date.now() - startTime;

  if (allDeposits.length > 0) {
    console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
    
    for (const deposit of allDeposits) {
      const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
      await env.KV?.put(bridgeKey, JSON.stringify(deposit), {
        expirationTtl: 86400 * 7,
      });
    }
  }

  return {
    scanned: hotWallets.length,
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
    for (const symbol of Object.keys(tokens)) {
      const balanceKey = `deposit:balance:${chain}:${symbol}:${address}`;
      await env.KV?.delete(balanceKey);
      deletedKeys.push(balanceKey);
    }

    // 同时清除 60s check-cache，避免重置后立即 check 返回缓存的旧结果
    const cacheKey = `deposit:check-cache:${chain}:${address}`;
    await env.KV?.delete(cacheKey);
    deletedKeys.push(cacheKey);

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
  let skipped = 0;

  // 批量获取所有热钱包标记，再并发扫描热钱包
  const hotFlags = await kvGetMany(env, wallets.map(wallet => `deposit:hot:${wallet.chain}:${wallet.address}`));
  const hotWallets = wallets.filter(wallet => hotFlags.has(`deposit:hot:${wallet.chain}:${wallet.address}`));
  skipped = wallets.length - hotWallets.length;

  const depositResults = await Promise.all(
    hotWallets.map(wallet =>
      checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId)
        .catch(error => {
          console.error(`[DepositMonitor] Error scanning ${wallet.chain}:${wallet.address.slice(0, 10)}:`, error);
          return [] as DepositDetection[];
        })
    )
  );
  allDeposits.push(...depositResults.flat());

  const duration = Date.now() - startTime;
  console.log(`[DepositMonitor] Scanned ${wallets.length - skipped} hot wallets, skipped ${skipped} cold wallets`);

  if (allDeposits.length > 0) {
    console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
    
    for (const deposit of allDeposits) {
      const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
      await env.KV?.put(bridgeKey, JSON.stringify(deposit), {
        expirationTtl: 86400 * 7,
      });
    }
  }

  return {
    scanned: wallets.length - skipped,
    deposits: allDeposits,
    duration,
  };
}

export default app;
