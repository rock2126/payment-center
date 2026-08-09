/**
 * Auto Bridge Service
 * 
 * 自动桥接服务 - 检测到充值后自动执行桥接
 * 
 * 功能:
 * 1. 检测待处理的充值（从 KV 读取 bridge:pending:* 键）
 * 2. 自动调用 server-wallet-bridge API 执行桥接
 * 3. 监控 deBridge 订单状态
 * 
 * 由 Cloudflare Cron (每分钟) 触发
 */

import { Hono } from 'hono';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient, type AuthorizationContext } from '@privy-io/node';
import type { Env } from '../index';
import { recordTronGridError } from '../utils/api-usage-tracker';
import { getMinDepositUsd } from '../config/payment-limits';
import { verifyServiceKey } from '../middleware/service-auth';

const app = new Hono<{ Bindings: Env }>();

// ── 🔒 路由级鉴权（必须在所有 route handler 之前声明）─────────────────────────────
//
// Hono 会忽略在 route 之后注册的中间件，所以这段 app.use('*') 必须留在文件顶部
// （所有 app.get/app.post 之前），不能挪到下面的「API 端点」区块里。
//
// 这个 router 之前完全匿名可达（index.ts 挂载处也没有中间件），意味着任何人都能：
//   POST /api/auto-bridge/process      → 直接跑 processPendingBridges，真实发起用户资金跨链
//   POST /api/auto-bridge/check-orders → 直接跑 checkBridgeOrderStatus，触发上账副作用
//   GET  /api/auto-bridge/orders       → 拉取全体用户的桥接订单
//   GET  /api/auto-bridge/status       → 泄漏平台待处理/在途资金规模
// 全部是内部运维/cron 语义的接口，一律要求服务间 key（TRADE_SERVICE_API_KEY）或
// ADMIN_API_KEY，比较走 timingSafeEqualStr 并落审计日志（见 middleware/service-auth）。
//
// cron 不受影响：cron 直接 import processPendingBridges / checkBridgeOrderStatus 函数调用，
// 不经过 HTTP，导出签名也未改动。
app.use('*', async (c, next) => {
  if (!(await verifyServiceKey(c))) {
    return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
  }
  return next();
});

// deBridge API
const DEBRIDGE_API_BASE_URL = 'https://api.dln.trade/v1.0';

// 支持的链配置
const CHAIN_CONFIG: Record<string, {
  chainId: number;
  name: string;
}> = {
  ethereum: { chainId: 1, name: 'Ethereum' },
  bsc: { chainId: 56, name: 'BSC' },
  polygon: { chainId: 137, name: 'Polygon' },
  optimism: { chainId: 10, name: 'Optimism' },
  base: { chainId: 8453, name: 'Base' },
  avalanche: { chainId: 43114, name: 'Avalanche' },
};

// Token 地址
const TOKEN_CONFIG: Record<string, Record<string, { address: string; decimals: number }>> = {
  bsc: {
    USDT: { address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18 },
    USDC: { address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18 },
  },
  ethereum: {
    USDT: { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
    USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
  },
  solana: {
    USDC: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    USDT: { address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  },
  tron: {
    USDT: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
    USDC: { address: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8', decimals: 6 },
  },
};

// Privy 客户端
function getPrivyServerAuthClient(env: Env) {
  return new PrivyServerAuthClient(
    env.PRIVY_APP_ID || '',
    env.PRIVY_APP_SECRET || ''
  );
}

function getPrivyNodeClient(env: Env) {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

function getAuthorizationContext(env: Env): AuthorizationContext {
  if (!env.SESSION_SIGNER_PRIVATE_KEY) {
    throw new Error('SESSION_SIGNER_PRIVATE_KEY not configured');
  }
  
  const privateKey = env.SESSION_SIGNER_PRIVATE_KEY.startsWith('wallet-auth:')
    ? env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
    : env.SESSION_SIGNER_PRIVATE_KEY;
  
  return {
    authorization_private_keys: [privateKey],
  };
}

// 获取 RPC URL
function getRpcUrl(chain: string, env: Env): string {
  const ankrKey = env.ANKR_API_KEY;
  const rpcs: Record<string, string> = {
    ethereum: `https://rpc.ankr.com/eth/${ankrKey}`,
    bsc: `https://rpc.ankr.com/bsc/${ankrKey}`,
    polygon: `https://rpc.ankr.com/polygon/${ankrKey}`,
    optimism: `https://rpc.ankr.com/optimism/${ankrKey}`,
    base: `https://rpc.ankr.com/base/${ankrKey}`,
    avalanche: `https://rpc.ankr.com/avalanche/${ankrKey}`,
  };
  return rpcs[chain] || '';
}

// ERC20 函数签名
const ERC20_APPROVE_SELECTOR = '0x095ea7b3';
const ERC20_ALLOWANCE_SELECTOR = '0xdd62ed3e';

function encodeApprove(spender: string, amount: string): string {
  const spenderPadded = spender.slice(2).toLowerCase().padStart(64, '0');
  const amountHex = BigInt(amount).toString(16).padStart(64, '0');
  return ERC20_APPROVE_SELECTOR + spenderPadded + amountHex;
}

function encodeAllowance(owner: string, spender: string): string {
  const ownerPadded = owner.slice(2).toLowerCase().padStart(64, '0');
  const spenderPadded = spender.slice(2).toLowerCase().padStart(64, '0');
  return ERC20_ALLOWANCE_SELECTOR + ownerPadded + spenderPadded;
}

async function getAllowance(rpcUrl: string, tokenAddress: string, owner: string, spender: string): Promise<bigint> {
  const data = encodeAllowance(owner, spender);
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
  return BigInt(result.result || '0');
}

async function getNativeBalance(rpcUrl: string, address: string): Promise<bigint> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_getBalance',
      params: [address, 'latest'],
      id: 1,
    }),
  });
  const result = await response.json() as any;
  return BigInt(result.result || '0');
}

async function getNonce(rpcUrl: string, address: string): Promise<number> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_getTransactionCount',
      params: [address, 'pending'],
      id: 1,
    }),
  });
  const result = await response.json() as any;
  return parseInt(result.result, 16);
}

async function getGasPrice(rpcUrl: string): Promise<bigint> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
      params: [],
      id: 1,
    }),
  });
  const result = await response.json() as any;
  return BigInt(result.result);
}

async function estimateGas(rpcUrl: string, from: string, to: string, data: string, value: string = '0x0'): Promise<bigint> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_estimateGas',
      params: [{ from, to, data, value }],
      id: 1,
    }),
  });
  const result = await response.json() as any;
  if (result.error) {
    return BigInt(150000);
  }
  return BigInt(result.result);
}

/**
 * 获取 TRON 原生余额 (TRX in sun, 1 TRX = 1,000,000 sun)
 */
async function getTronNativeBalance(address: string, env?: Env): Promise<bigint> {
  try {
    // 必须带 TRON-PRO-API-KEY：Workers 出口 IP 是共享的，裸调公共限流几乎必然被 429/403
    //（2026-07-05 日报 TronGrid 错误 57 次的主要来源就是这里漏了 key）。
    const headers: Record<string, string> = {};
    if (env?.TRONGRID_API_KEY) headers['TRON-PRO-API-KEY'] = env.TRONGRID_API_KEY;
    const response = await fetch(`https://api.trongrid.io/v1/accounts/${address}`, { headers });
    if (!response.ok) {
      console.error(`[AutoBridge] TronGrid balance query failed for ${address}: HTTP ${response.status}`);
      if (env?.D1_SAFEHERON_DATABASE) recordTronGridError(env.D1_SAFEHERON_DATABASE).catch(() => {});
    }
    const data = await response.json() as { data?: Array<{ balance?: number }> };
    if (data.data && data.data.length > 0) {
      return BigInt(data.data[0]?.balance || 0);
    }
    return BigInt(0);
  } catch (error) {
    console.error(`[AutoBridge] TRON native balance check error:`, error);
    if (env?.D1_SAFEHERON_DATABASE) recordTronGridError(env.D1_SAFEHERON_DATABASE).catch(() => {});
    return BigInt(0);
  }
}

/**
 * 自动充值 TRX 到钱包
 */
async function autoSponsorTronWallet(
  address: string,
  tradeAccountId: string,
  env: Env,
  targetTrxOverride?: number, // 指定目标余额(TRX)；不传则用 TRON_INITIAL_FUNDING(默认40)
): Promise<{
  success: boolean;
  txHash?: string;
  amount?: string;
  message?: string;
}> {
  console.log(`[AutoSponsor:TRON] Starting auto-sponsor for wallet: ${address}`);

  // 🔒 分布式锁：防止并发 cron job 重复赞助同一地址
  const lockKey = `sponsor:lock:tron:${address}`;
  const existing = await env.stateStore?.get(lockKey);
  if (existing) {
    console.log(`[AutoSponsor:TRON] Lock held for ${address}, skipping duplicate sponsor`);
    return { success: false, message: 'Sponsor already in progress for this address' };
  }
  // 🔒 Optimistic lock: 写入唯一 lockId 后回读验签，防止 KV 并发竞态
  const sponsorLockId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await env.stateStore?.put(lockKey, sponsorLockId, { expirationTtl: 120 });
  await new Promise(r => setTimeout(r, 80)); // 等 KV 同步
  const sponsorLockCheck = await env.stateStore?.get(lockKey);
  if (sponsorLockCheck !== sponsorLockId) {
    console.log(`[AutoSponsor:TRON] Lock race lost for ${address}, skipping duplicate sponsor`);
    return { success: false, message: 'Sponsor already in progress for this address (race lost)' };
  }

  try {
    const faucetPrivateKey = env.TRON_OKX_FAUCET_PRIVATE_KEY;
    // 目标余额：调用方可覆盖（租到能量时只需少量带宽费），否则回落 TRON_INITIAL_FUNDING(默认40)
    const targetAmount = targetTrxOverride ?? parseFloat(env.TRON_INITIAL_FUNDING || '40');

    if (!faucetPrivateKey) {
      console.error(`[AutoSponsor:TRON] Faucet private key not configured`);
      return {
        success: false,
        message: 'TRON faucet not configured',
      };
    }

    // 先检查当前余额，计算需要补多少
    const currentBalanceSun = await getTronNativeBalance(address, env);
    const targetSun = BigInt(Math.floor(targetAmount * 1_000_000));

    if (currentBalanceSun >= targetSun) {
      console.log(`[AutoSponsor:TRON] Balance already sufficient: ${Number(currentBalanceSun) / 1e6} TRX >= ${targetAmount} TRX`);
      return { success: true, amount: '0', message: 'Balance already sufficient' };
    }

    // 计算补差值（顶到 targetAmount TRX）
    const topUpSun = targetSun - currentBalanceSun;
    const topUpTrx = (Number(topUpSun) / 1_000_000).toFixed(6);

    const { TronWeb } = await import('tronweb');
    let privateKey = faucetPrivateKey;

    // 兼容 0x 前缀（TronWeb 不需要 0x 前缀）
    if (privateKey.startsWith('0x')) {
      privateKey = privateKey.substring(2);
    }

    const ankrRpcUrl = env.ANKR_API_KEY
      ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
      : 'https://api.trongrid.io';

    const tronWeb = new TronWeb({ fullHost: ankrRpcUrl, privateKey });
    const faucetAddress = tronWeb.address.fromPrivateKey(privateKey);
    if (!faucetAddress) {
      throw new Error('[AutoSponsor:TRON] Invalid TRON_FAUCET_PRIVATE_KEY: fromPrivateKey() returned false');
    }

    console.log(`[AutoSponsor:TRON] Topping up ${topUpTrx} TRX (current: ${Number(currentBalanceSun)/1e6} TRX → target: ${targetAmount} TRX) from faucet ${faucetAddress} to ${address}`);

    const amountSun = Number(topUpSun);
    const transaction = await tronWeb.transactionBuilder.sendTrx(address, amountSun, faucetAddress);
    const signedTx = await tronWeb.trx.sign(transaction, privateKey);
    const broadcast = await tronWeb.trx.sendRawTransaction(signedTx);

    if (!broadcast.result) {
      console.error(`[AutoSponsor:TRON] ❌ Transaction failed:`, broadcast);
      return {
        success: false,
        message: `Transaction broadcast failed: ${broadcast.code || 'Unknown error'}`,
      };
    }

    const txHash = broadcast.txid || broadcast.transaction?.txID;
    console.log(`[AutoSponsor:TRON] ✅ Transaction sent: ${txHash}`);

    // 记录到日志
    const logKey = `sponsor:log:tron:${Date.now()}`;
    await env.stateStore?.put(
      logKey,
      JSON.stringify({
        chain: 'tron',
        address,
        tradeAccountId,
        txHash,
        amount: topUpTrx,
        targetAmount,
        previousBalance: Number(currentBalanceSun) / 1e6,
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 30 } // 30天保留
    );

    return {
      success: true,
      txHash,
      amount: topUpTrx,
      message: `Topped up ${topUpTrx} TRX to reach ${targetAmount} TRX`,
    };
  } catch (error: any) {
    console.error(`[AutoSponsor:TRON] Error:`, error);
    // 🔒 失败时释放锁，允许下次 cron 重试
    await env.stateStore?.delete(lockKey);
    return {
      success: false,
      message: error.message || 'Unknown error during auto-sponsor',
    };
  }
  // 注意：成功时不释放锁，让 120s TTL 自然过期，防止交易未确认期间重复赞助
}


async function autoSponsorWallet(
  chain: string,
  address: string,
  tradeAccountId: string | undefined,
  env: Env
): Promise<{
  success: boolean;
  txHash?: string;
  amount?: string;
  message?: string;
}> {
  console.log(`[AutoSponsor] Starting auto-sponsor for ${chain} wallet: ${address}`);
  
  // 根据链选择 RPC 和 faucet 配置
  let rpcUrl: string;
  let faucetPrivateKey: string | undefined;
  let targetAmount: string; // 目标余额
  let explorerUrl: string;
  
  if (chain === 'bsc') {
    rpcUrl = env.BSC_MAINNET_RPC_URL || `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY || ''}`;
    faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY;
    targetAmount = '0.005'; // 目标余额：0.005 BNB
    explorerUrl = 'https://bscscan.com/tx/';
  } else if (chain === 'ethereum') {
    rpcUrl = env.ETHEREUM_RPC_URL || `https://rpc.ankr.com/eth/${env.ANKR_API_KEY || ''}`;
    faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY;
    targetAmount = '0.001'; // 目标余额：0.001 ETH
    explorerUrl = 'https://etherscan.io/tx/';
  } else {
    return {
      success: false,
      message: `Unsupported chain for auto-sponsor: ${chain}`,
    };
  }
  
  if (!faucetPrivateKey) {
    console.error(`[AutoSponsor] Faucet private key not configured for ${chain}`);
    return {
      success: false,
      message: `Faucet not configured for ${chain}`,
    };
  }

  // 🔒 Optimistic lock：防止并发 cron job 重复赞助同一地址
  const evmLockKey = `sponsor:lock:${chain}:${address}`;
  const existingLock = await env.stateStore?.get(evmLockKey);
  if (existingLock) {
    console.log(`[AutoSponsor] Lock held for ${chain}:${address}, skipping duplicate sponsor`);
    return { success: false, message: 'Sponsor already in progress for this address' };
  }
  const evmSponsorLockId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await env.stateStore?.put(evmLockKey, evmSponsorLockId, { expirationTtl: 120 });
  await new Promise(r => setTimeout(r, 80)); // 等 KV 同步
  const evmSponsorLockCheck = await env.stateStore?.get(evmLockKey);
  if (evmSponsorLockCheck !== evmSponsorLockId) {
    console.log(`[AutoSponsor] Lock race lost for ${chain}:${address}, skipping`);
    return { success: false, message: 'Sponsor already in progress for this address (race lost)' };
  }

  try {
    const { ethers } = await import('ethers');
    const provider = new ethers.JsonRpcProvider(rpcUrl);

    // 检查当前余额，算补差值
    const currentBalanceWei = await provider.getBalance(address);
    const targetWei = ethers.parseEther(targetAmount);

    if (currentBalanceWei >= targetWei) {
      console.log(`[AutoSponsor] ${chain} balance already sufficient: ${ethers.formatEther(currentBalanceWei)} >= ${targetAmount}`);
      return { success: true, amount: '0', message: 'Balance already sufficient' };
    }

    const topUpWei = targetWei - currentBalanceWei;
    const topUpAmount = ethers.formatEther(topUpWei);

    const faucetWallet = new ethers.Wallet(faucetPrivateKey, provider);
    
    console.log(`[AutoSponsor] Topping up ${topUpAmount} (current: ${ethers.formatEther(currentBalanceWei)} → target: ${targetAmount}) from faucet ${faucetWallet.address} to ${address}`);
    
    const tx = await faucetWallet.sendTransaction({
      to: address,
      value: topUpWei,
    });
    
    console.log(`[AutoSponsor] Transaction sent: ${tx.hash}`);
    
    // 等待确认
    const receipt = await tx.wait();
    
    if (receipt?.status !== 1) {
      console.error(`[AutoSponsor] ❌ Transaction failed:`, receipt);
      return {
        success: false,
        message: 'Transaction failed on-chain',
      };
    }
    
    console.log(`[AutoSponsor] ✅ Transaction confirmed in block ${receipt.blockNumber}`);
    
    // 记录到日志
    const logKey = `sponsor:log:${chain}:${Date.now()}`;
    await env.stateStore?.put(
      logKey,
      JSON.stringify({
        chain,
        address,
        tradeAccountId,
        txHash: tx.hash,
        amount: topUpAmount,
        targetAmount,
        previousBalance: ethers.formatEther(currentBalanceWei),
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 30 } // 30天保留
    );
    
    return {
      success: true,
      txHash: tx.hash,
      amount: topUpAmount,
      message: `Topped up ${topUpAmount} to reach ${targetAmount}`,
    };
  } catch (error: any) {
    console.error(`[AutoSponsor] Error:`, error);
    // 🔒 失败时释放锁，允许下次重试
    await env.stateStore?.delete(evmLockKey);
    return {
      success: false,
      message: error.message || 'Unknown error during auto-sponsor',
    };
  }
  // 注意：成功时不释放锁，让 120s TTL 自然过期，防止交易未确认期间重复赞助
}

async function sendRawTransaction(rpcUrl: string, signedTx: string): Promise<string> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_sendRawTransaction',
      params: [signedTx],
      id: 1,
    }),
  });
  const result = await response.json() as any;
  if (result.error) {
    throw new Error(`Send transaction error: ${result.error.message}`);
  }
  return result.result;
}

// ========== TRON 相关辅助函数 ==========

/**
 * 构建 TRC20 approve 交易
 */
async function buildTronApproveTx(
  tokenAddress: string,
  ownerAddress: string,
  spenderAddress: string, // base58 格式
  amount: string,
  env: Env
): Promise<any> {
  const { TronWeb } = await import('tronweb');
  const tronWeb = new TronWeb({
    fullHost: `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`,
  });

  const parameter = [
    { type: 'address', value: spenderAddress },
    { type: 'uint256', value: amount },
  ];

  const result = await tronWeb.transactionBuilder.triggerSmartContract(
    tokenAddress,
    'approve(address,uint256)',
    { feeLimit: 50_000_000, callValue: 0 }, // 50 TRX
    parameter,
    ownerAddress
  );

  if (!result.result?.result) {
    throw new Error(`Failed to build approve transaction: ${JSON.stringify(result.result)}`);
  }

  return result.transaction;
}

/**
 * 查询 TRC20 allowance
 */
async function getTronAllowance(
  tokenAddress: string,
  ownerAddress: string,
  spenderHex: string, // EVM hex 格式 0x...
  env: Env
): Promise<bigint> {
  try {
    const ownerHex = ownerAddress.startsWith('T')
      ? tronBase58ToHex(ownerAddress).slice(2)
      : ownerAddress.replace('0x', '');
    const spenderClean = spenderHex.replace('0x', '').slice(-40).padStart(64, '0');
    const ownerPadded = ownerHex.slice(-40).padStart(64, '0');
    const parameter = ownerPadded + spenderClean;

    const response = await fetch(`https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}/wallet/triggerconstantcontract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        owner_address: ownerAddress,
        contract_address: tokenAddress,
        function_selector: 'allowance(address,address)',
        parameter,
        visible: true,
      }),
    });
    const result = await response.json() as any;
    if (result.constant_result?.[0]) {
      return BigInt('0x' + result.constant_result[0]);
    }
  } catch (e) {
    // ignore
  }
  return BigInt(0);
}

/**
 * 签名 TRON 交易 (使用 Privy Server Wallet)
 */
async function signTronTransaction(
  privyNode: PrivyClient,
  walletId: string,
  authContext: AuthorizationContext,
  transaction: any
): Promise<any> {
  const txId = transaction.txID;
  const rawTxHex = txId.startsWith('0x') ? txId : `0x${txId}`;
  
  console.log('[AutoBridge:TRON] Signing transaction:', txId.slice(0, 16) + '...');
  
  const signResponse = await privyNode.wallets().rawSign(
    walletId,
    {
      authorization_context: authContext,
      params: {
        hash: rawTxHex,
      },
    }
  );
  
  const signature = signResponse.signature;
  const sigHex = signature.slice(2); // 去掉 '0x'
  
  // 默认使用 recovery ID 1b
  const signedTx = {
    ...transaction,
    signature: [sigHex + '1b'],
  };
  
  return signedTx;
}

/**
 * 构建 TRON 桥接交易（从deBridge API响应构建完整交易）
 */
async function buildTronBridgeTx(
  txData: any,
  fromAddress: string,
  env: Env
): Promise<any> {
  if (!txData.tx?.data) {
    throw new Error('Missing tx.data in deBridge response');
  }
  
  // 提取 calldata（去掉 0x 前缀）
  let fullCallData = txData.tx.data.startsWith('0x') ? txData.tx.data.slice(2) : txData.tx.data;
  const callValue = parseInt(txData.tx.value || '0');
  
  console.log(`[AutoBridge:TRON] Building tx with calldata length: ${fullCallData.length}`);
  console.log(`[AutoBridge:TRON] Call value: ${callValue} sun`);
  
  // 使用 TronWeb 构建交易（与前端相同的方法）
  const { TronWeb } = await import('tronweb');
  
  const tronWebInstance = new TronWeb({
    fullHost: `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`,
  });
  
  // 从 deBridge API 响应中获取目标合约地址（使用 allowanceTarget，不是 tx.to）
  // allowanceTarget 是 hex 格式（0x...），需 fromHex 转为 TRON base58
  const targetContractHex = txData.tx?.allowanceTarget || txData.tx?.to || '0xE6f924E3C42350684aF70F798c3cA2533A4c5Bd0';
  const DLN_SOURCE_ADDRESS = tronWebInstance.address.fromHex(targetContractHex);
  
  console.log(`[AutoBridge:TRON] Target contract (hex): ${targetContractHex}`);
  console.log(`[AutoBridge:TRON] Target contract (base58): ${DLN_SOURCE_ADDRESS}`);
  
  // 1. 使用 fallback() 创建基础交易
  const feeLimitTrx = parseFloat(env.TRON_BRIDGE_FEE_LIMIT || '50');
  const baseTransaction = await tronWebInstance.transactionBuilder.triggerSmartContract(
    DLN_SOURCE_ADDRESS,
    'fallback()',
    {
      feeLimit: feeLimitTrx * 1_000_000, // 从环境变量读取，默认30 TRX
      callValue: callValue,
    },
    [],
    fromAddress
  );
  
  if (!baseTransaction.result?.result) {
    throw new Error('Failed to create base transaction');
  }
  
  const txObject = baseTransaction.transaction;
  
  // 2. 注入真实的 calldata
  if (txObject.raw_data?.contract?.[0]?.parameter?.value) {
    txObject.raw_data.contract[0].parameter.value.data = fullCallData;
  }
  
  // 3. 重新计算 txID
  const txPb = tronWebInstance.utils.transaction.txJsonToPb(txObject);
  const rawDataBytes = txPb.getRawData().serializeBinary();
  const newRawDataHex = tronWebInstance.utils.code.byteArray2hexStr(rawDataBytes);
  txObject.raw_data_hex = newRawDataHex;
  
  const txHash = tronWebInstance.utils.crypto.SHA256(rawDataBytes);
  const newTxID = tronWebInstance.utils.code.byteArray2hexStr(txHash);
  txObject.txID = newTxID;
  
  console.log(`[AutoBridge:TRON] Transaction built successfully, txID: ${newTxID}`);
  
  return txObject;
}

/**
 * 广播 TRON 交易
 */
async function broadcastTronTransaction(signedTx: any, env: Env): Promise<string> {
  const response = await fetch(`https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}/wallet/broadcasttransaction`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(signedTx)
  });
  
  const result = await response.json() as any;
  
  if (!result.result) {
    // 如果 1b 失败，尝试 1c
    if (result.code === 'SIGERROR') {
      console.log('[AutoBridge:TRON] Trying recovery ID 1c...');
      const sigWithOtherId = signedTx.signature[0].slice(0, -2) + '1c';
      const retryTx = { ...signedTx, signature: [sigWithOtherId] };
      
      const retryResponse = await fetch(`https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}/wallet/broadcasttransaction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(retryTx)
      });
      
      const retryResult = await retryResponse.json() as any;
      if (!retryResult.result) {
        throw new Error(`TRON broadcast failed: ${retryResult.code} - ${retryResult.message}`);
      }
      return retryResult.txid;
    }
    throw new Error(`TRON broadcast failed: ${result.code} - ${result.message}`);
  }
  
  return result.txid;
}

/**
 * 获取用户的 TRON 钱包信息
 */
async function getUserTronWallet(env: Env, userId: string): Promise<{ walletId: string; address: string } | null> {
  const walletId = await env.stateStore?.get(`tron:wallet:trade-account:${userId}`);
  if (walletId) {
    const address = await env.stateStore?.get(`tron:wallet:address:${walletId}`);
    if (address) return { walletId, address };
  }
  
  const userWalletId = await env.stateStore?.get(`tron:wallet:user:${userId}`);
  if (userWalletId) {
    const address = await env.stateStore?.get(`tron:wallet:address:${userWalletId}`);
    if (address) return { walletId: userWalletId, address };
  }
  
  return null;
}

/**
 * 处理 TRON 充值 - TRON → BSC → Solana 两步桥接
 */
async function processTronDeposit(
  env: Env,
  deposit: PendingDeposit,
  kvKey: string
): Promise<{ success: boolean; message: string; orderId?: string; txHash?: string }> {
  const { token, address, amount, privyUserId } = deposit;
  
  if (!privyUserId) {
    console.log(`[AutoBridge:TRON] Missing user ID for deposit`);
    return { success: false, message: 'Missing user ID' };
  }
  
  // 获取用户的 Solana 地址
  const solanaAddress = await getUserSolanaAddress(env, privyUserId);
  if (!solanaAddress) {
    console.log(`[AutoBridge:TRON] No Solana address found for user: ${privyUserId}`);
    return { success: false, message: 'No Solana address found' };
  }
  
  // 获取用户的 TRON 钱包
  const tronWallet = await getUserTronWallet(env, privyUserId);
  if (!tronWallet) {
    console.log(`[AutoBridge:TRON] No TRON wallet found for user: ${privyUserId}`);
    return { success: false, message: 'No TRON wallet found' };
  }
  
  // 获取用户的 EVM 钱包 (BSC 接收地址)
  const evmWallet = await getUserEvmWallet(env, privyUserId);
  if (!evmWallet) {
    console.log(`[AutoBridge:TRON] No EVM wallet found for user: ${privyUserId}`);
    return { success: false, message: 'No EVM wallet found for BSC' };
  }
  
  // 验证 TRON 地址匹配
  if (tronWallet.address.toLowerCase() !== address.toLowerCase()) {
    console.log(`[AutoBridge:TRON] Wallet address mismatch: ${tronWallet.address} vs ${address}`);
    return { success: false, message: 'TRON wallet address mismatch' };
  }
  
  const privyNode = getPrivyNodeClient(env);
  const authContext = getAuthorizationContext(env);
  const tokenConfig = TOKEN_CONFIG.tron?.[token.toUpperCase()];
  const bscTokenConfig = TOKEN_CONFIG.bsc?.[token.toUpperCase()];
  
  if (!tokenConfig || !bscTokenConfig) {
    return { success: false, message: `Unsupported token: ${token}` };
  }
  
  try {
    // ========== Step 1: TRON → BSC ==========
    console.log(`[AutoBridge:TRON] Step 1: TRON → BSC bridge`);
    
    // 获取 deBridge 报价 (TRON → BSC)
    const tronChainId = '100000026'; // TRON DLN chainId in deBridge (not native 728126428)
    const bscChainId = '56';
    
    const createTxUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/create-tx`);
    createTxUrl.searchParams.append('srcChainId', tronChainId);
    createTxUrl.searchParams.append('srcChainTokenIn', tokenConfig.address);
    createTxUrl.searchParams.append('srcChainTokenInAmount', amount);
    createTxUrl.searchParams.append('dstChainId', bscChainId);
    createTxUrl.searchParams.append('dstChainTokenOut', bscTokenConfig.address);
    createTxUrl.searchParams.append('dstChainTokenOutRecipient', evmWallet.address);
    createTxUrl.searchParams.append('srcChainOrderAuthorityAddress', tronWallet.address);
    createTxUrl.searchParams.append('prependOperatingExpenses', 'false');
    
    // 添加滑点容忍度（默认 5%）
    const slippage = env.DEBRIDGE_SLIPPAGE || '5';
    createTxUrl.searchParams.append('slippage', slippage);
    
    const quoteResponse = await fetch(createTxUrl.toString(), {
      headers: { Accept: 'application/json' },
    });
    
    if (!quoteResponse.ok) {
      const errorText = await quoteResponse.text();
      throw new Error(`deBridge TRON quote error: ${errorText}`);
    }
    
    const txData = await quoteResponse.json() as any;
    const tronOrderId = txData.orderId || '';
    const estimatedBscAmount = txData.estimation?.dstChainTokenOut?.recommendedAmount || amount;
    
    console.log(`[AutoBridge:TRON] deBridge quote received, orderId: ${tronOrderId}`);
    
    // 执行 TRON approve
    const debridgeTronContract = txData.tx?.allowanceTarget || 'TRg4ZrHPb3tQnHQKYmLpHTaJvdcq1pUU7F';
    
    console.log(`[AutoBridge:TRON] Building approve tx...`);
    const approveTx = await buildTronApproveTx(
      tokenConfig.address,
      tronWallet.address,
      debridgeTronContract,
      amount,
      env
    );
    
    const signedApproveTx = await signTronTransaction(privyNode, tronWallet.walletId, authContext, approveTx);
    const approveTxId = await broadcastTronTransaction(signedApproveTx, env);
    console.log(`[AutoBridge:TRON] Approve tx: ${approveTxId}`);
    
    // 等待 approve 确认
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // 执行 TRON bridge 交易 (如果 deBridge 提供了交易数据)
    let tronBridgeTxId = '';
    if (txData.tx && txData.tx.data) {
      console.log(`[AutoBridge:TRON] Executing bridge tx...`);
      const signedBridgeTx = await signTronTransaction(privyNode, tronWallet.walletId, authContext, txData.tx);
      tronBridgeTxId = await broadcastTronTransaction(signedBridgeTx, env);
      console.log(`[AutoBridge:TRON] Bridge tx: ${tronBridgeTxId}`);
    } else {
      console.log(`[AutoBridge:TRON] deBridge didn't return TRON tx data, approve only`);
    }
    
    // 删除原始待处理记录
    await env.stateStore?.delete(kvKey);
    
    // 保存两步桥接的中间状态
    const tronToBscOrderKey = `bridge:order:tron-bsc:${tronOrderId || Date.now()}`;
    const tronToBscOrder = {
      id: tronOrderId || `tron-bsc-${Date.now()}`,
      type: 'tron-to-bsc',
      chain: 'tron',
      token,
      amount,
      tronWalletAddress: tronWallet.address,
      tronWalletId: tronWallet.walletId,
      evmWalletAddress: evmWallet.address,
      evmWalletId: evmWallet.walletId,
      solanaAddress,
      orderId: tronOrderId,
      txHash: tronBridgeTxId || approveTxId,
      estimatedBscAmount,
      status: 'bridging-to-bsc',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await env.stateStore?.put(tronToBscOrderKey, JSON.stringify(tronToBscOrder), {
      expirationTtl: 86400 * 30,
    });
    
    console.log(`[AutoBridge:TRON] ✅ TRON → BSC initiated, waiting for completion`);
    return {
      success: true,
      message: 'TRON → BSC bridge initiated',
      orderId: tronOrderId,
      txHash: tronBridgeTxId || approveTxId,
    };
    
  } catch (error: any) {
    console.error(`[AutoBridge:TRON] ❌ Bridge failed:`, error);

    const failedKey = `bridge:failed:tron:${address}:${Date.now()}`;
    await env.stateStore?.put(failedKey, JSON.stringify({
      ...deposit,
      error: error.message,
      failedAt: new Date().toISOString(),
    }), {
      expirationTtl: 86400 * 7,
    });
    
    return { success: false, message: error.message };
  }
}

interface PendingDeposit {
  chain: string;
  token: string;
  address: string;
  amount: string;
  rawAmount: string;
  previousBalance: string;
  newBalance: string;
  timestamp: string;
  privyUserId?: string;
}

interface BridgeOrder {
  id: string;
  chain: string;
  token: string;
  amount: string;
  walletAddress: string;
  walletId: string;
  solanaAddress: string;
  orderId?: string;
  txHash?: string;
  status: 'pending' | 'bridging' | 'completed' | 'failed';
  createdAt: string;
  updatedAt: string;
  error?: string;
}

/**
 * 从 KV 获取用户的 Solana 地址
 */
async function getUserSolanaAddress(env: Env, userId: string): Promise<string | null> {
  // 尝试从 trade-account 关联获取
  const walletId = await env.stateStore?.get(`solana:wallet:trade-account:${userId}`);
  if (walletId) {
    const address = await env.stateStore?.get(`solana:wallet:address:${walletId}`);
    if (address) return address;
  }
  
  // 尝试从 user 关联获取
  const userWalletId = await env.stateStore?.get(`solana:wallet:user:${userId}`);
  if (userWalletId) {
    const address = await env.stateStore?.get(`solana:wallet:address:${userWalletId}`);
    if (address) return address;
  }
  
  return null;
}

/**
 * 从 KV 获取用户的 EVM 钱包信息
 */
async function getUserEvmWallet(env: Env, userId: string): Promise<{ walletId: string; address: string } | null> {
  const walletId = await env.stateStore?.get(`evm:wallet:trade-account:${userId}`);
  if (walletId) {
    const address = await env.stateStore?.get(`evm:wallet:address:${walletId}`);
    if (address) return { walletId, address };
  }
  
  const userWalletId = await env.stateStore?.get(`evm:wallet:user:${userId}`);
  if (userWalletId) {
    const address = await env.stateStore?.get(`evm:wallet:address:${userWalletId}`);
    if (address) return { walletId: userWalletId, address };
  }
  
  return null;
}

/**
 * 处理单个待处理的充值
 */
async function processPendingDeposit(
  env: Env,
  deposit: PendingDeposit,
  kvKey: string
): Promise<{ success: boolean; message: string; orderId?: string; txHash?: string }> {
  const { chain, token, address, amount, privyUserId } = deposit;
  
  console.log(`[AutoBridge] Processing deposit: ${chain}/${token}/${address}, amount=${amount}`);
  
  // 跳过 Solana 链（不需要桥接）
  if (chain === 'solana') {
    console.log(`[AutoBridge] Skipping Solana deposit (no bridge needed)`);
    await env.stateStore?.delete(kvKey);
    return { success: true, message: 'Solana deposit - no bridge needed' };
  }
  
  // 处理 TRON → BSC → Solana 两步桥接
  if (chain === 'tron') {
    console.log(`[AutoBridge] Processing TRON deposit: ${address}, amount=${amount}`);
    return await processTronDeposit(env, deposit, kvKey);
  }
  
  // 检查是否是支持的 EVM 链
  if (!CHAIN_CONFIG[chain]) {
    console.log(`[AutoBridge] Unsupported chain: ${chain}`);
    return { success: false, message: `Unsupported chain: ${chain}` };
  }
  
  // 获取用户的 Solana 地址
  if (!privyUserId) {
    console.log(`[AutoBridge] Missing user ID for deposit`);
    return { success: false, message: 'Missing user ID' };
  }
  
  const solanaAddress = await getUserSolanaAddress(env, privyUserId);
  if (!solanaAddress) {
    console.log(`[AutoBridge] No Solana address found for user: ${privyUserId}`);
    return { success: false, message: 'No Solana address found' };
  }
  
  // 获取用户的 EVM 钱包 ID
  const evmWallet = await getUserEvmWallet(env, privyUserId);
  if (!evmWallet) {
    console.log(`[AutoBridge] No EVM wallet found for user: ${privyUserId}`);
    return { success: false, message: 'No EVM wallet found' };
  }
  
  const { walletId, address: walletAddress } = evmWallet;
  
  // 验证钱包地址匹配
  if (walletAddress.toLowerCase() !== address.toLowerCase()) {
    console.log(`[AutoBridge] Wallet address mismatch: ${walletAddress} vs ${address}`);
    return { success: false, message: 'Wallet address mismatch' };
  }
  
  try {
    // 执行桥接
    const result = await executeBridge(env, {
      chain,
      walletId,
      walletAddress,
      amount,
      token: token.toUpperCase(),
      solanaAddress,
    });
    
    // 桥接成功，删除待处理记录
    await env.stateStore?.delete(kvKey);
    
    // 保存桥接订单到 KV
    const orderKey = `bridge:order:${result.orderId || result.txHash}`;
    const order: BridgeOrder = {
      id: result.orderId || result.txHash || `${chain}-${Date.now()}`,
      chain,
      token,
      amount,
      walletAddress,
      walletId,
      solanaAddress,
      orderId: result.orderId,
      txHash: result.txHash,
      status: 'bridging',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await env.stateStore?.put(orderKey, JSON.stringify(order), {
      expirationTtl: 86400 * 30, // 30 天
    });
    
    // 📝 Ledger：入金 Bridge 已启动
    if (privyUserId && env.D1_SAFEHERON_DATABASE) {
      try {
        const { drizzle } = await import('drizzle-orm/d1');
        const coboSchema = await import('../database/privy-schema');
        const ledger = await import('../services/ledger');
        const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema: coboSchema });
        await ledger.recordLedgerEvent({
          userId: privyUserId,
          eventType: 'deposit_bridge_started',
          bridgeOrderId: result.orderId || result.txHash || '',
          chain,
          token: token.toUpperCase(),
          amount,
          metadata: { solanaAddress, walletAddress },
          db,
        });
      } catch (ledgerErr: any) {
        console.warn('[AutoBridge] Ledger deposit_bridge_started failed:', ledgerErr);
      }
    }
    
    console.log(`[AutoBridge] ✅ Bridge initiated: ${result.txHash}`);
    return {
      success: true,
      message: 'Bridge initiated',
      orderId: result.orderId,
      txHash: result.txHash,
    };
    
  } catch (error: any) {
    console.error(`[AutoBridge] ❌ Bridge failed:`, error);
    
    // 标记为失败但不删除，以便重试
    const failedKey = `bridge:failed:${chain}:${address}:${Date.now()}`;
    await env.stateStore?.put(failedKey, JSON.stringify({
      ...deposit,
      error: error.message,
      failedAt: new Date().toISOString(),
    }), {
      expirationTtl: 86400 * 7,
    });
    
    return { success: false, message: error.message };
  }
}

/**
 * 执行实际的桥接操作
 */
async function executeBridge(
  env: Env,
  params: {
    chain: string;
    walletId: string;
    walletAddress: string;
    amount: string;
    token: string;
    solanaAddress: string;
    tradeAccountId?: string;
  }
): Promise<{ success: boolean; txHash?: string; orderId?: string; dstAmount?: string; error?: string }> {
  const { chain, walletId, walletAddress, amount, token, solanaAddress, tradeAccountId } = params;
  const privyNode = getPrivyNodeClient(env);
  const authContext = getAuthorizationContext(env);
  
  const chainConfig = CHAIN_CONFIG[chain];
  const tokenConfig = TOKEN_CONFIG[chain]?.[token];
  const solanaTokenConfig = TOKEN_CONFIG.solana?.USDC;
  
  if (!chainConfig || !tokenConfig || !solanaTokenConfig) {
    throw new Error(`Invalid chain or token config: ${chain}/${token}`);
  }
  
  const rpcUrl = getRpcUrl(chain, env);
  
  console.log(`[AutoBridge] Getting deBridge quote for ${chain} → Solana...`);
  
  // 1. 获取 deBridge 报价
  const createTxUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/create-tx`);
  createTxUrl.searchParams.append('srcChainId', chainConfig.chainId.toString());
  createTxUrl.searchParams.append('srcChainTokenIn', tokenConfig.address);
  createTxUrl.searchParams.append('srcChainTokenInAmount', amount);
  createTxUrl.searchParams.append('dstChainId', '7565164'); // Solana
  createTxUrl.searchParams.append('dstChainTokenOut', solanaTokenConfig.address);
  createTxUrl.searchParams.append('dstChainTokenOutRecipient', solanaAddress);
  createTxUrl.searchParams.append('srcChainOrderAuthorityAddress', walletAddress);
  createTxUrl.searchParams.append('dstChainOrderAuthorityAddress', solanaAddress);
  createTxUrl.searchParams.append('prependOperatingExpenses', 'false');
  
  // 添加滑点容忍度（默认 5%）
  const slippage = env.DEBRIDGE_SLIPPAGE || '5';
  createTxUrl.searchParams.append('slippage', slippage);
  
  const quoteResponse = await fetch(createTxUrl.toString(), {
    headers: { Accept: 'application/json' },
  });
  
  if (!quoteResponse.ok) {
    const errorText = await quoteResponse.text();
    throw new Error(`deBridge API error: ${errorText}`);
  }
  
  const txData = await quoteResponse.json() as any;
  let orderId = txData.orderId || '';
  // Solana USDC destination amount (6 decimals) — used for MUSD minting
  let dstAmount: string = txData.estimation?.dstChainTokenOut?.recommendedAmount || '';
  const allowanceTarget = txData.tx?.allowanceTarget || txData.tx?.to;
  const allowanceValue = txData.tx?.allowanceValue || amount;
  
  console.log(`[AutoBridge] deBridge quote received, orderId: ${orderId}`);
  console.log(`[AutoBridge] allowanceTarget: ${allowanceTarget}, bridgeTo: ${txData.tx?.to}`);
  
  // 如果没有 allowanceTarget，可能不需要 approve（原生代币或特殊情况）
  if (!allowanceTarget) {
    console.log(`[AutoBridge] ⚠️ No allowanceTarget, skipping approve step`);
  } else {
    // 2. 检查并执行 approve（如果需要）
    const currentAllowance = await getAllowance(rpcUrl, tokenConfig.address, walletAddress, allowanceTarget);
  
    if (currentAllowance < BigInt(amount)) {
      console.log(`[AutoBridge] Insufficient allowance, approving...`);
      console.log(`[AutoBridge] Current allowance: ${currentAllowance}, needed: ${amount}`);
      
      const approveData = encodeApprove(allowanceTarget, allowanceValue);
      
      const approveTx = {
        to: tokenConfig.address,
        data: approveData,
        value: '0x0',
        chain_id: chainConfig.chainId,
      };
      
      console.log(`[AutoBridge] Sending approve transaction...`);
      console.log(`[AutoBridge] Approve tx details:`, JSON.stringify(approveTx, null, 2));
      
      const approveTxResult = await privyNode.wallets().ethereum().sendTransaction(
        walletId,
        {
          authorization_context: authContext,
          caip2: `eip155:${chainConfig.chainId}`,
          params: { transaction: approveTx },
          sponsor: true, // Enable gas sponsorship
        }
      );
      
      console.log(`[AutoBridge] Approve tx sent: ${approveTxResult.hash}`);
      
      // 短暂等待 approve 确认
      await new Promise(resolve => setTimeout(resolve, 10000));
      
      // 🔄 重新获取报价，避免价格过期
      console.log(`[AutoBridge] Refreshing quote after approve...`);
      const refreshQuoteResponse = await fetch(createTxUrl.toString(), {
        headers: { Accept: 'application/json' },
      });
      
      if (refreshQuoteResponse.ok) {
        const refreshedTxData = await refreshQuoteResponse.json() as any;
        // 更新 txData 为最新报价
        Object.assign(txData, refreshedTxData);
        // 同步更新 orderId 和 dstAmount 为最新报价的值
        orderId = refreshedTxData.orderId || orderId;
        dstAmount = refreshedTxData.estimation?.dstChainTokenOut?.recommendedAmount || dstAmount;
        console.log(`[AutoBridge] ✅ Quote refreshed, new orderId: ${refreshedTxData.orderId}, dstAmount: ${dstAmount}`);
      } else {
        console.log(`[AutoBridge] ⚠️ Failed to refresh quote, using original quote`);
      }
    }
  }
  
  // 3. 执行桥接交易
  console.log(`[AutoBridge] Sending bridge transaction...`);
  
  // deBridge API returns value as decimal string, need to convert to hex for transaction
  let valueRaw = txData.tx.value || '0';
  // If it's already hex, use it directly; otherwise convert decimal to hex
  let value: string;
  if (valueRaw.startsWith('0x')) {
    value = valueRaw;
  } else {
    // Decimal string -> BigInt -> hex
    value = '0x' + BigInt(valueRaw).toString(16);
  }
  
  // Check if wallet has enough native token for the protocol fee (value field)
  const requiredNativeAmount = BigInt(valueRaw.startsWith('0x') ? valueRaw : valueRaw);
  if (requiredNativeAmount > 0n) {
    let nativeBalance = await getNativeBalance(rpcUrl, walletAddress);
    const nativeSymbol = chain === 'bsc' ? 'BNB' : chain === 'ethereum' ? 'ETH' : 'ETH';
    
    console.log(`[AutoBridge] Native balance: ${nativeBalance} wei, required: ${requiredNativeAmount} wei (${nativeSymbol})`);
    
    if (nativeBalance < requiredNativeAmount) {
      const requiredFormatted = Number(requiredNativeAmount) / 1e18;
      const balanceFormatted = Number(nativeBalance) / 1e18;
      
      console.log(`[AutoBridge] 💰 Insufficient ${nativeSymbol}, attempting auto-sponsor...`);
      
      // 🔥 Auto-sponsor: 自动充值 native token
      try {
        const sponsorResult = await autoSponsorWallet(chain, walletAddress, tradeAccountId, env);
        if (sponsorResult.success) {
          console.log(`[AutoBridge] ✅ Auto-sponsor success! TxHash: ${sponsorResult.txHash}`);
          
          // 等待几秒让交易确认
          await new Promise(resolve => setTimeout(resolve, 5000));
          
          // 重新检查余额
          nativeBalance = await getNativeBalance(rpcUrl, walletAddress);
          console.log(`[AutoBridge] Native balance after sponsor: ${nativeBalance} wei`);
          
          if (nativeBalance < requiredNativeAmount) {
            throw new Error(
              `Auto-sponsor completed but still insufficient ${nativeSymbol}. ` +
              `Required: ${requiredFormatted.toFixed(6)} ${nativeSymbol}, ` +
              `Available: ${(Number(nativeBalance) / 1e18).toFixed(6)} ${nativeSymbol}.`
            );
          }
        } else {
          throw new Error(sponsorResult.message || 'Auto-sponsor failed');
        }
      } catch (sponsorError: any) {
        console.error(`[AutoBridge] ❌ Auto-sponsor failed:`, sponsorError);
        throw new Error(
          `Insufficient ${nativeSymbol} for bridge protocol fee. ` +
          `Required: ${requiredFormatted.toFixed(6)} ${nativeSymbol}, ` +
          `Available: ${balanceFormatted.toFixed(6)} ${nativeSymbol}. ` +
          `Auto-sponsor attempt failed: ${sponsorError.message}`
        );
      }
    }
  }
  
  const bridgeTx = {
    to: txData.tx.to,
    data: txData.tx.data,
    value: value,
    chain_id: chainConfig.chainId,
  };
  
  console.log(`[AutoBridge] Bridge tx details:`, JSON.stringify(bridgeTx, null, 2));
  console.log(`[AutoBridge] Wallet address: ${walletAddress}, native balance check passed`);
  
  const bridgeTxResult = await privyNode.wallets().ethereum().sendTransaction(
    walletId,
    {
      authorization_context: authContext,
      caip2: `eip155:${chainConfig.chainId}`,
      params: { transaction: bridgeTx },
      sponsor: true, // Enable gas sponsorship
    }
  );
  
  console.log(`[AutoBridge] ✅ Bridge tx sent: ${bridgeTxResult.hash}`);
  
  return { success: true, txHash: bridgeTxResult.hash, orderId, dstAmount };
}

/**
 * TRON 地址从 Base58 转换为 Hex 格式
 */
function tronBase58ToHex(base58Address: string): string {
  // Base58 字符表
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  
  let num = BigInt(0);
  for (const char of base58Address) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error('Invalid Base58 character');
    num = num * BigInt(58) + BigInt(index);
  }
  
  let hex = num.toString(16);
  // 确保长度正确（21 bytes = 42 hex chars）
  while (hex.length < 50) {
    hex = '0' + hex;
  }
  // 移除最后 8 个字符（checksum）
  hex = hex.slice(0, 42);
  return '0x' + hex;
}

/**
 * 执行 TRON → BSC 桥接
 */
async function executeTronBridge(
  env: Env,
  params: {
    walletId: string;
    walletAddress: string;
    amount: string;
    token: string;
    evmWalletId: string;
    evmWalletAddress: string;
    solanaAddress: string;
    tradeAccountId?: string;
  }
): Promise<{ success: boolean; txHash?: string; orderId?: string; error?: string }> {
  const { walletId, walletAddress, amount, token, evmWalletId, evmWalletAddress, solanaAddress, tradeAccountId } = params;
  
  try {
    const privyNode = getPrivyNodeClient(env);
    const authContext = getAuthorizationContext(env);
    
    const tokenConfig = TOKEN_CONFIG.tron?.[token.toUpperCase()];
    const bscTokenConfig = TOKEN_CONFIG.bsc?.[token.toUpperCase()];
    
    if (!tokenConfig || !bscTokenConfig) {
      return { success: false, error: `Unsupported token ${token} for TRON bridge` };
    }
    
    console.log(`[AutoBridge:TRON] Starting TRON → BSC bridge...`);
    console.log(`[AutoBridge:TRON] TRON wallet: ${walletAddress}`);
    console.log(`[AutoBridge:TRON] BSC recipient: ${evmWalletAddress}`);
    
    // ⚡ 桥接前租能量：covers approve + deBridge 下单两笔合约调用，大幅降低 TRX 燃烧。
    //    只有过了 $20 桥接闸门、确定要桥的入金才走到这里 → 不浪费。
    let energyReady = false;
    try {
      const { ensureEnergyForCollection } = await import('../services/tron-energy.service');
      const bridgeEnergy = parseInt(env.TRON_BRIDGE_ENERGY ?? '', 10) || 330000; // 实测 approve(~100k)+下单(~209k)≈309k，+7% 余量
      const er = await ensureEnergyForCollection(walletAddress, env, bridgeEnergy);
      energyReady = er.energyReady;
      console.log(`[AutoBridge:TRON] ⚡ energy: ${er.action} ready=${energyReady} (target ${bridgeEnergy}, orderId=${er.txHash ?? 'none'})`);
    } catch (e: any) {
      console.warn(`[AutoBridge:TRON] ⚡ energy ensure failed (will rely on TRX burn): ${e.message}`, e);
    }

    // 🔥 检查 TRX 余额（带宽 + gas）。
    //    租到能量 → 只需少量 TRX 覆盖带宽（TRON_BRIDGE_MIN_TRX，默认 15）；
    //    租赁失败 → 回落全额 TRX 燃烧（TRON_INITIAL_FUNDING，默认 40）。
    let trxBalance = await getTronNativeBalance(walletAddress, env);
    const fundingAmount = energyReady
      ? (env.TRON_BRIDGE_MIN_TRX || '15')
      : (env.TRON_INITIAL_FUNDING || '40');
    const requiredTrx = BigInt(Math.round(parseFloat(fundingAmount) * 1_000_000)); // 单位：TRX → SUN

    console.log(`[AutoBridge:TRON] TRX balance: ${trxBalance} sun, required: ${requiredTrx} sun (energyReady=${energyReady})`);
    
    if (trxBalance < requiredTrx) {
      console.log(`[AutoBridge:TRON] 💰 Insufficient TRX, attempting auto-sponsor...`);
      
      // 自动充值 TRX
      try {
        // 从 tron:wallet:owner:{walletId} 获取 tradeAccountId
        const tradeAccountId = await env.stateStore?.get(`tron:wallet:owner:${walletId}`);
        if (!tradeAccountId) {
          throw new Error('Cannot find tradeAccountId for TRON wallet');
        }
        
        // 传入目标余额：租到能量时只补到少量(15)，否则 40
        const sponsorResult = await autoSponsorTronWallet(walletAddress, tradeAccountId, env, parseFloat(fundingAmount));
        if (sponsorResult.success) {
          console.log(`[AutoBridge:TRON] ✅ Auto-sponsor success! TxHash: ${sponsorResult.txHash}`);
          
          // 等待几秒让交易确认
          await new Promise(resolve => setTimeout(resolve, 10000));
          
          // 重新检查余额
          trxBalance = await getTronNativeBalance(walletAddress, env);
          console.log(`[AutoBridge:TRON] TRX balance after sponsor: ${trxBalance} sun`);
          
          if (trxBalance < requiredTrx) {
            return {
              success: false,
              error: `Auto-sponsor completed but still insufficient TRX. Required: ${Number(requiredTrx) / 1e6} TRX, Available: ${Number(trxBalance) / 1e6} TRX.`
            };
          }
        } else {
          throw new Error(sponsorResult.message || 'Auto-sponsor failed');
        }
      } catch (sponsorError: any) {
        console.error(`[AutoBridge:TRON] ❌ Auto-sponsor failed:`, sponsorError);
        return {
          success: false,
          error: `Insufficient TRX for bridge transaction. Required: ${Number(requiredTrx) / 1e6} TRX, Available: ${Number(trxBalance) / 1e6} TRX. Auto-sponsor attempt failed: ${sponsorError.message}`
        };
      }
    }
    
    // 1. 获取 deBridge 报价
    const tronChainId = '100000026'; // TRON DLN chainId
    const bscChainId = '56';
    
    const createTxUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/create-tx`);
    createTxUrl.searchParams.append('srcChainId', tronChainId);
    createTxUrl.searchParams.append('srcChainTokenIn', tokenConfig.address);
    createTxUrl.searchParams.append('srcChainTokenInAmount', amount);
    createTxUrl.searchParams.append('dstChainId', bscChainId);
    createTxUrl.searchParams.append('dstChainTokenOut', bscTokenConfig.address);
    createTxUrl.searchParams.append('dstChainTokenOutRecipient', evmWalletAddress);
    createTxUrl.searchParams.append('srcChainOrderAuthorityAddress', walletAddress);
    createTxUrl.searchParams.append('dstChainOrderAuthorityAddress', evmWalletAddress);
    createTxUrl.searchParams.append('prependOperatingExpenses', 'false');
    
    // 添加滑点容忍度（默认 5%）
    const slippage = env.DEBRIDGE_SLIPPAGE || '5';
    createTxUrl.searchParams.append('slippage', slippage);
    
    const quoteResponse = await fetch(createTxUrl.toString(), {
      headers: { Accept: 'application/json' },
    });
    
    if (!quoteResponse.ok) {
      const errorText = await quoteResponse.text();
      return { success: false, error: `deBridge API error: ${errorText}` };
    }
    
    const txData = await quoteResponse.json() as any;
    let orderId = txData.orderId || '';
    const estimatedOutput = txData.estimation?.dstChainTokenOut?.recommendedAmount;
    
    console.log(`[AutoBridge:TRON] deBridge orderId: ${orderId}`);
    console.log(`[AutoBridge:TRON] Estimated BSC output: ${estimatedOutput}`);
    console.log(`[AutoBridge:TRON] txData.tx exists: ${!!txData.tx}`);
    console.log(`[AutoBridge:TRON] txData.tx.to: ${txData.tx?.to}`);
    console.log(`[AutoBridge:TRON] txData.tx.value: ${txData.tx?.value}`);
    console.log(`[AutoBridge:TRON] txData.tx.data exists: ${!!txData.tx?.data}`);
    console.log(`[AutoBridge:TRON] txData.fixFee: ${txData.fixFee}`);
    
    // 2. 构建并签名 approve 交易（用 MAX uint256，永不过期）
    // allowanceTarget 是 hex 格式（0x...），需要用 fromHex 转成 base58，与前端逻辑一致
    // fallback: 若 allowanceTarget 不存在，用 tx.to（同一合约）
    const allowanceTargetHex = txData.tx?.allowanceTarget || txData.tx?.to || '0xE6f924E3C42350684aF70F798c3cA2533A4c5Bd0';
    const { TronWeb: TronWebForAddr } = await import('tronweb');
    const _twAddr = new TronWebForAddr({ fullHost: `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` });
    // allowanceTarget 是 hex → 转 base58
    const debridgeTronContract = allowanceTargetHex.startsWith('0x') || allowanceTargetHex.startsWith('41')
      ? _twAddr.address.fromHex(allowanceTargetHex)
      : allowanceTargetHex; // 已经是 base58
    const debridgeTronContractHex = allowanceTargetHex.startsWith('0x')
      ? allowanceTargetHex
      : tronBase58ToHex(debridgeTronContract);
    console.log(`[AutoBridge:TRON] allowanceTarget raw: ${allowanceTargetHex}`);
    console.log(`[AutoBridge:TRON] approve spender (base58): ${debridgeTronContract}`);

    // 先检查当前 allowance，避免不必要的 approve
    const currentAllowance = await getTronAllowance(tokenConfig.address, walletAddress, debridgeTronContractHex, env);
    const requiredAmount = BigInt(amount);
    console.log(`[AutoBridge:TRON] Current allowance: ${currentAllowance}, required: ${requiredAmount}`);

    let approveTxId = '';
    if (currentAllowance < requiredAmount) {
      // approve 精确 amount
      const approveTx = await buildTronApproveTx(
        tokenConfig.address,
        walletAddress,
        debridgeTronContract,
        amount,
        env
      );

      const signedApproveTx = await signTronTransaction(privyNode, walletId, authContext, approveTx);
      approveTxId = await broadcastTronTransaction(signedApproveTx, env);
      console.log(`[AutoBridge:TRON] ✅ Approve tx: ${approveTxId}`);

      // 轮询 allowance 确认（最多等 30 秒，每 4 秒一次）
      console.log(`[AutoBridge:TRON] Waiting for approve to confirm on-chain...`);
      let approved = false;
      for (let i = 0; i < 8; i++) {
        await new Promise(resolve => setTimeout(resolve, 4000));
        const newAllowance = await getTronAllowance(tokenConfig.address, walletAddress, debridgeTronContractHex, env);
        console.log(`[AutoBridge:TRON] Allowance check ${i + 1}/8: ${newAllowance}`);
        if (newAllowance >= requiredAmount) {
          console.log(`[AutoBridge:TRON] ✅ Approve confirmed on-chain`);
          approved = true;
          break;
        }
      }
      if (!approved) {
        console.warn(`[AutoBridge:TRON] ⚠️ Approve not confirmed in 32s, will retry next cron`);
        return { success: false, error: 'Approve tx not confirmed in time, will retry' };
      }
    } else {
      console.log(`[AutoBridge:TRON] ✅ Allowance already sufficient, skipping approve`);
    }

    // 3. 重新获取桥接交易（approve后重新拉 API，确保 txData 最新）
    if (approveTxId || !txData.tx || !txData.tx.data) {
      console.log(`[AutoBridge:TRON] Fetching fresh deBridge tx after approve...`);
      
      const retryQuoteResponse = await fetch(createTxUrl.toString(), {
        headers: { Accept: 'application/json' },
      });
      
      if (!retryQuoteResponse.ok) {
        console.error(`[AutoBridge:TRON] Failed to get bridge tx after approve`);
        
        // 保存待处理的 BSC → Solana 桥接订单
        const orderKey = `bridge:order:tron-${orderId || Date.now()}`;
        await env.stateStore?.put(orderKey, JSON.stringify({
          id: orderId || `tron-${Date.now()}`,
          type: 'tron-to-bsc',
          chain: 'tron',
          token,
          amount,
          rawAmount: amount,
          walletAddress,
          walletId,
          evmWalletId,
          evmWalletAddress,
          solanaAddress,
          orderId,
          estimatedBscAmount: estimatedOutput,
          status: 'bridging-to-bsc',
          approveTxHash: approveTxId,
          userId: tradeAccountId || 'unknown',
          toAddress: solanaAddress,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }), {
          expirationTtl: 86400 * 30,
        });
        
        return { success: true, txHash: approveTxId, orderId };
      }
      
      const retryTxData = await retryQuoteResponse.json() as any;
      if (retryTxData.tx && retryTxData.tx.data) {
        console.log(`[AutoBridge:TRON] ✅ Got bridge tx after approve`);
        // 同步更新 orderId 为最新报价的 orderId
        orderId = retryTxData.orderId || orderId;
        // 构建完整的桥接交易
        const bridgeTx = await buildTronBridgeTx(retryTxData, walletAddress, env);
        const signedBridgeTx = await signTronTransaction(privyNode, walletId, authContext, bridgeTx);
        const bridgeTxId = await broadcastTronTransaction(signedBridgeTx, env);
        console.log(`[AutoBridge:TRON] ✅ Bridge tx: ${bridgeTxId}`);
        
        // 保存桥接订单
        const orderKey = `bridge:order:tron-${orderId || bridgeTxId}`;
        await env.stateStore?.put(orderKey, JSON.stringify({
          id: orderId || bridgeTxId,
          type: 'tron-to-bsc',
          chain: 'tron',
          token,
          amount,
          rawAmount: amount,
          walletAddress,
          walletId,
          evmWalletId,
          evmWalletAddress,
          solanaAddress,
          orderId,
          estimatedBscAmount: estimatedOutput,
          status: 'bridging-to-bsc',
          approveTxHash: approveTxId,
          bridgeTxHash: bridgeTxId,
          userId: tradeAccountId || 'unknown',
          toAddress: solanaAddress,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }), {
          expirationTtl: 86400 * 30,
        });
        
        return { success: true, txHash: bridgeTxId, orderId };
      } else {
        console.log(`[AutoBridge:TRON] Still no bridge tx, manual bridge needed`);
      }
    }
    
    // 4. 如果第一次就有桥接交易，直接执行
    if (!txData.tx || !txData.tx.data) {
      // 需要手动构建桥接交易
      console.log(`[AutoBridge:TRON] Approve completed, manual bridge needed`);
      
      // 保存待处理的 BSC → Solana 桥接订单
      const orderKey = `bridge:order:tron-${orderId || Date.now()}`;
      await env.stateStore?.put(orderKey, JSON.stringify({
        id: orderId || `tron-${Date.now()}`,
        type: 'tron-to-bsc',
        chain: 'tron',
        token,
        amount,
        rawAmount: amount,
        walletAddress,
        walletId,
        evmWalletId,
        evmWalletAddress,
        solanaAddress,
        orderId,
        estimatedBscAmount: estimatedOutput,
        status: 'bridging-to-bsc',
        approveTxHash: approveTxId,
        userId: tradeAccountId || 'unknown',
        toAddress: solanaAddress,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }), {
        expirationTtl: 86400 * 30,
      });
      
      return { success: true, txHash: approveTxId, orderId };
    }
    
    // 4. 如果第一次就有桥接交易，直接执行
    if (txData.tx && txData.tx.data) {
      console.log(`[AutoBridge:TRON] Bridge tx available in initial response`);
      // 构建完整的桥接交易
      const bridgeTx = await buildTronBridgeTx(txData, walletAddress, env);
      const signedBridgeTx = await signTronTransaction(privyNode, walletId, authContext, bridgeTx);
      const bridgeTxId = await broadcastTronTransaction(signedBridgeTx, env);
      console.log(`[AutoBridge:TRON] ✅ Bridge tx: ${bridgeTxId}`);
      
      // 保存桥接订单
      const orderKey = `bridge:order:tron-${orderId || bridgeTxId}`;
      await env.stateStore?.put(orderKey, JSON.stringify({
        id: orderId || bridgeTxId,
        type: 'tron-to-bsc',
        chain: 'tron',
        token,
        amount,
        walletAddress,
        walletId,
        evmWalletId,
        evmWalletAddress,
        solanaAddress,
        toAddress: solanaAddress,
        userId: tradeAccountId || 'unknown',
        orderId,
        estimatedBscAmount: estimatedOutput,
        status: 'bridging-to-bsc',
        approveTxHash: approveTxId,
        bridgeTxHash: bridgeTxId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }), {
        expirationTtl: 86400 * 30,
      });
      
      return { success: true, txHash: bridgeTxId, orderId };
    }
    
    // 5. 如果两次都没有桥接交易，保存为待处理
    console.log(`[AutoBridge:TRON] No bridge tx available, saving as pending order`);
    const pendingOrderKey = `bridge:order:tron-${orderId || Date.now()}`;
    await env.stateStore?.put(pendingOrderKey, JSON.stringify({
      id: orderId || `tron-${Date.now()}`,
      type: 'tron-to-bsc',
      chain: 'tron',
      token,
      amount,
      walletAddress,
      walletId,
      evmWalletId,
      evmWalletAddress,
      solanaAddress,
      toAddress: solanaAddress,
      userId: tradeAccountId || 'unknown',
      orderId,
      estimatedBscAmount: estimatedOutput,
      status: 'pending-bridge-tx',
      approveTxHash: approveTxId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }), {
      expirationTtl: 86400 * 30,
    });
    
    return { success: true, txHash: approveTxId, orderId };
    
  } catch (error: any) {
    console.error(`[AutoBridge:TRON] Error:`, error);
    return { success: false, error: error.message };
  }
}

/**
 * 检查 deBridge 订单状态
 */
async function checkOrderStatus(orderId: string): Promise<{
  status: string;
  fulfilled?: boolean;
  error?: string;
}> {
  try {
    const response = await fetch(`${DEBRIDGE_API_BASE_URL}/dln/order/${orderId}`, {
      headers: { Accept: 'application/json' },
    });
    
    if (!response.ok) {
      return { status: 'unknown', error: 'Order not found' };
    }
    
    const data = await response.json() as any;
    const state = data.state || data.status;
    
    return {
      status: state,
      fulfilled: state === 'Fulfilled' || state === 'ClaimedUnlock',
    };
  } catch (error: any) {
    return { status: 'error', error: error.message };
  }
}

/**
 * 检查 EVM 链上的 ERC20 余额
 */
async function checkEvmBalance(
  rpcUrl: string,
  walletAddress: string,
  tokenAddress: string,
  decimals: number
): Promise<bigint> {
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
    console.error(`[AutoBridge] RPC error:`, result.error);
    return BigInt(0);
  }
  
  return BigInt(result.result || '0');
}

/**
 * 检查 TRON TRC20 余额 (使用 Ankr API)
 */
async function checkTronBalance(
  walletAddress: string,
  tokenAddress: string,
  env: Env
): Promise<bigint> {
  try {
    // 将钱包地址转换为 hex 格式作为参数（去掉 41 前缀只保留 40 字符）
    let addressHex: string;
    if (walletAddress.startsWith('T')) {
      addressHex = tronBase58ToHex(walletAddress).slice(2); // 去掉 0x
    } else {
      addressHex = walletAddress.startsWith('0x') ? walletAddress.slice(2) : walletAddress;
    }
    // 确保地址是 40 字符（去掉 41 前缀）
    if (addressHex.length > 40) {
      addressHex = addressHex.slice(-40);
    }
    const parameter = addressHex.padStart(64, '0');
    
    const response = await fetch(`https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}/wallet/triggersmartcontract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        owner_address: walletAddress,
        contract_address: tokenAddress,
        function_selector: 'balanceOf(address)',
        parameter,
        visible: true
      })
    });
    
    const data = await response.json() as any;
    
    if (data.result?.result && data.constant_result && data.constant_result.length > 0) {
      const balanceHex = data.constant_result[0];
      return BigInt('0x' + balanceHex);
    }
    
    console.log(`[AutoBridge] TRON balance check response:`, JSON.stringify(data).slice(0, 200));
    return BigInt(0);
  } catch (error) {
    console.error(`[AutoBridge] TRON balance check error:`, error);
    return BigInt(0);
  }
}

// 最小桥接金额（1 USDC/USDT，按最小精度）
const MIN_BRIDGE_AMOUNT = BigInt(1_000_000); // 1 USDC (6 decimals)
const MIN_BRIDGE_AMOUNT_18 = BigInt('1000000000000000000'); // 1 USDC (18 decimals for BSC)
// TRON 入金最低额闸门：低于此值不桥接，资金留在用户充值地址（TRON USDT/USDC 均 6 位精度）
const TRON_MIN_BRIDGE_AMOUNT = BigInt(Math.round(getMinDepositUsd('TRON') * 1_000_000)); // $20

// EVM 链列表（所有 EVM 链共享同一个地址）
const EVM_CHAINS = ['ethereum', 'bsc', 'base', 'polygon'];

/**
 * Cron 调用：扫描所有 Privy Server Wallet 余额，有余额就自动桥接
 * 🔥 从 KV 获取 Privy Server Wallet 地址
 * 
 * KV 存储结构（全部使用 tradeAccountId）：
 * - solana:wallet:trade-account:{tradeAccountId} → walletId
 * - solana:wallet:address:{walletId} → address
 * - evm:wallet:trade-account:{tradeAccountId} → walletId
 * - evm:wallet:address:{walletId} → address
 * - tron:wallet:trade-account:{tradeAccountId} → walletId
 * - tron:wallet:address:{walletId} → address
 */
export async function processPendingBridges(env: Env): Promise<{
  processed: number;
  success: number;
  failed: number;
  skipped: number;
}> {
  if (env.DEPOSIT_DEBRIDGE_ENABLED === 'false') {
    console.log('[AutoBridge] ⏸️ DEPOSIT_DEBRIDGE_ENABLED=false, skipping');
    return { processed: 0, success: 0, failed: 0, skipped: 0 };
  }
  console.log('[AutoBridge] Scanning Privy Server Wallets for auto-bridge...');
  
  let processed = 0;
  let success = 0;
  let failed = 0;
  let skipped = 0;
  
  const tokens = ['USDC', 'USDT'];
  
  if (!env.stateStore) {
    console.log('[AutoBridge] KV not available');
    return { processed: 0, success: 0, failed: 0, skipped: 0 };
  }
  
  try {
    // 🔥 从 KV 扫描所有 Solana 钱包（以 tradeAccountId 为主键）
    const solanaPrefix = 'solana:wallet:trade-account:';
    const solanaList = await env.stateStore!.list({ prefix: solanaPrefix, limit: 1000 });
    
    console.log(`[AutoBridge] Found ${solanaList.keys.length} Solana wallets in KV`);
    
    // 收集所有 tradeAccount 的钱包信息
    const tradeAccountWallets: Record<string, {
      solanaWalletId?: string;
      solanaAddress?: string;
      evmWalletId?: string;
      evmAddress?: string;
      tronWalletId?: string;
      tronAddress?: string;
    }> = {};
    
    // 优化：每个 tradeAccount 并行查询，内部查询也并行
    const tradeAccountIds = solanaList.keys.map(key => key.name.replace(solanaPrefix, ''));
    
    const results = await Promise.all(
      tradeAccountIds.map(async (tradeAccountId, i) => {
        // 先获取 solanaWalletId
        const solanaWalletId = await env.stateStore!.get(solanaList.keys[i]!.name);
        if (!solanaWalletId) return null;
        
        // 并行获取 solana 地址 + EVM walletId + TRON walletId
        const [solanaAddress, evmWalletId, tronWalletId] = await Promise.all([
          env.stateStore!.get(`solana:wallet:address:${solanaWalletId}`),
          env.stateStore!.get(`evm:wallet:trade-account:${tradeAccountId}`),
          env.stateStore!.get(`tron:wallet:trade-account:${tradeAccountId}`)
        ]);
        
        if (!solanaAddress) return null;
        
        // 并行获取 EVM 和 TRON 地址
        const [evmAddress, tronAddress] = await Promise.all([
          evmWalletId ? env.stateStore!.get(`evm:wallet:address:${evmWalletId}`) : Promise.resolve(null),
          tronWalletId ? env.stateStore!.get(`tron:wallet:address:${tronWalletId}`) : Promise.resolve(null)
        ]);
        
        // 组装结果
        const result: any = {
          solanaWalletId,
          solanaAddress
        };
        
        if (evmWalletId && evmAddress) {
          result.evmWalletId = evmWalletId;
          result.evmAddress = evmAddress;
        }
        if (tronWalletId && tronAddress) {
          result.tronWalletId = tronWalletId;
          result.tronAddress = tronAddress;
        }
        
        return result;
      })
    );
    
    // 组装数据
    for (let i = 0; i < tradeAccountIds.length; i++) {
      if (results[i]) {
        tradeAccountWallets[tradeAccountIds[i]!] = results[i];
      }
    }
    
    console.log(`[AutoBridge] Found ${Object.keys(tradeAccountWallets).length} tradeAccounts with wallets`);
    
    // 遍历每个 tradeAccount
    for (const [tradeAccountId, wallets] of Object.entries(tradeAccountWallets)) {
      // 必须有 Solana 地址才能桥接
      if (!wallets.solanaAddress) {
        console.log(`[AutoBridge] TradeAccount ${tradeAccountId} has no Solana address, skipping`);
        continue;
      }
      
      const { solanaAddress, evmWalletId, evmAddress, tronWalletId, tronAddress } = wallets;
      
      // 🔥 检查 EVM 钱包余额（所有 EVM 链共享同一个地址）
      if (evmAddress && evmWalletId) {
        for (const chain of EVM_CHAINS) {
          for (const token of tokens) {
            const tokenConfig = TOKEN_CONFIG[chain]?.[token];
            if (!tokenConfig) continue;
            
            const rpcUrl = getRpcUrl(chain, env);
            if (!rpcUrl) continue;
            
            // � 热钱包（用户打开了充值页）：跳过零余额冷却，每次 cron 都扫
            // 冷钱包：24 小时零余额冷却，节省 Ankr RPC 消耗
            const zeroKey = `scan:zero:${chain}:${evmAddress}:${token}`;
            const isHot = !!(await env.stateStore?.get(`deposit:hot:${chain}:${evmAddress}`));
            if (!isHot && await env.stateStore?.get(zeroKey)) {
              skipped++;
              continue;
            }
            
            const balance = await checkEvmBalance(rpcUrl, evmAddress, tokenConfig.address, tokenConfig.decimals);
            
            // 检查最小金额
            const minAmount = tokenConfig.decimals === 18 ? MIN_BRIDGE_AMOUNT_18 : MIN_BRIDGE_AMOUNT;
            
            if (balance < minAmount) {
              // 余额不足：写入冷却 key，24 小时内不再查（节省 Ankr RPC）
              await env.stateStore?.put(zeroKey, '1', { expirationTtl: 86400 });
              skipped++;
              continue;
            }

            // 💵 EVM 入金最低额闸门：有余额但低于阈值（ETH/BSC = $10）→ 不桥接，资金留在用户充值地址。
            // 不设零余额冷却，下次 cron 继续扫；用户充够后即可桥接。ETH 6 位 / BSC 18 位精度分别换算。
            const evmMinUsd = getMinDepositUsd(chain);
            const evmMinBridge = tokenConfig.decimals === 18
              ? BigInt(evmMinUsd) * (10n ** 18n)
              : BigInt(Math.round(evmMinUsd * 1_000_000));
            if (balance < evmMinBridge) {
              console.log(`[AutoBridge] ⏸️ ${chain} ${token} balance ${balance.toString()} below $${evmMinUsd} min, skip bridging — funds stay in deposit address ${evmAddress}`);
              skipped++;
              continue;
            }

            if (balance >= minAmount) {
              console.log(`[AutoBridge] 🎯 Found ${chain} ${token} balance: ${balance.toString()} for ${evmAddress}`);
              
              // 检查是否已经在处理中
              const processingKey = `bridge:processing:${chain}:${evmAddress}:${token}`;
              const isProcessing = await env.stateStore?.get(processingKey);
              if (isProcessing) {
                console.log(`[AutoBridge] Already processing ${chain}/${token} for ${evmAddress}`);
                continue;
              }
              
              // 🔒 Optimistic lock: 写入唯一 lockId 后回读验签，防止 KV 并发竞态
              const evmLockId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
              await env.stateStore?.put(processingKey, evmLockId, { expirationTtl: 300 });
              await new Promise(r => setTimeout(r, 80)); // 等 KV 同步
              const evmLockCheck = await env.stateStore?.get(processingKey);
              if (evmLockCheck !== evmLockId) {
                console.log(`[AutoBridge] Lock race lost for ${chain}/${token}/${evmAddress}, skipping`);
                continue;
              }
              
              processed++;
              
              try {
                // 🔥 保存原始入金金额（统一为 6 位精度）供 deposit-monitor 铸造等额 MUSD 使用
                // BSC USDT/USDC 为 18 位精度，需除以 1e12 换算成 6 位
                const origAmount6dec = tokenConfig.decimals === 18
                  ? (balance / BigInt(1_000_000_000_000)).toString()
                  : balance.toString();
                // 🛡️ 只在没有更大原始金额时才写入（防止 TRON→BSC 第二跳覆盖 TRON 原始金额）
                const existingOriginRaw = await env.stateStore?.get(`bridge:origin:sol:${solanaAddress}`);
                const existingOriginAmt = existingOriginRaw
                  ? (() => { try { return BigInt(JSON.parse(existingOriginRaw).amount); } catch { return BigInt(0); } })()
                  : BigInt(0);
                if (BigInt(origAmount6dec) >= existingOriginAmt) {
                  await env.stateStore?.put(`bridge:origin:sol:${solanaAddress}`, JSON.stringify({ amount: origAmount6dec, chain, token }), { expirationTtl: 7200 });
                } else {
                  console.log(`[AutoBridge] 🛡️ Keeping existing bridge:origin=${existingOriginAmt} (larger than current ${origAmount6dec}), skipping overwrite`);
                }

                // 执行桥接
                const result = await executeBridge(env, {
                  chain,
                  walletId: evmWalletId,
                  walletAddress: evmAddress,
                  amount: balance.toString(),
                  token,
                  solanaAddress,
                  tradeAccountId,
                });
                
                if (result.success) {
                  console.log(`[AutoBridge] ✅ Bridge initiated: ${chain} ${token} -> Solana, orderId: ${result.orderId}`);
                  
                  // 保存桥接订单到 KV
                  const orderKey = `bridge:order:${result.orderId || result.txHash}`;
                  await env.stateStore?.put(orderKey, JSON.stringify({
                    id: result.orderId || result.txHash,
                    type: 'evm-to-solana',
                    chain,
                    token,
                    amount: balance.toString(),
                    walletAddress: evmAddress,
                    walletId: evmWalletId,
                    solanaAddress,
                    toAddress: solanaAddress,
                    fromChain: chain,
                    tradeAccountId,
                    orderId: result.orderId,
                    txHash: result.txHash,
                    dstAmount: result.dstAmount || '',
                    status: 'bridging',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  }), {
                    expirationTtl: 86400 * 30,
                  });
                  
                  // 🔥 标记 Solana 地址为热钱包，让 deposit-monitor 扫描
                  await env.stateStore?.put(`deposit:hot:solana:${solanaAddress}`, '1', { expirationTtl: 3600 });
                  
                  success++;
                } else {
                  console.error(`[AutoBridge] ❌ Bridge failed: ${(result as any).error}`);
                  failed++;
                }
              } catch (error: any) {
                // Check if this is a "needs funding" error vs a real failure
                if (error.message?.includes('Insufficient') && error.message?.includes('for bridge protocol fee')) {
                  console.warn(`[AutoBridge] ⏸️ Skipped - ${error.message}`, error);
                  // Don't count as failed - this wallet just needs native token funding
                  // It will be retried on next cron run after funding
                  skipped++;
                } else {
                  console.error(`[AutoBridge] ❌ Bridge error:`, error);
                  failed++;
                }
              } finally {
                // 处理完成后删除处理中标记
                await env.stateStore?.delete(processingKey);
              }
            }
          }
        }
      }
      
      // 🔥 检查 TRON 钱包余额
      if (tronAddress && tronWalletId && evmWalletId && evmAddress) {
        for (const token of tokens) {
          const tokenConfig = TOKEN_CONFIG.tron?.[token];
          if (!tokenConfig) continue;
          
          // � 热钱包（用户打开了充值页）：跳过零余额冷却，每次 cron 都扫
          // 冷钱包：24 小时零余额冷却，节省 Ankr RPC 消耗
          const tronZeroKey = `scan:zero:tron:${tronAddress}:${token}`;
          const isTronHot = !!(await env.stateStore?.get(`deposit:hot:tron:${tronAddress}`));
          if (!isTronHot && await env.stateStore?.get(tronZeroKey)) {
            skipped++;
            continue;
          }
          
          const balance = await checkTronBalance(tronAddress, tokenConfig.address, env);
          
          if (balance < MIN_BRIDGE_AMOUNT) {
            await env.stateStore?.put(tronZeroKey, '1', { expirationTtl: 86400 });
            skipped++;
            continue;
          }

          // 💵 TRON 入金最低额闸门（$20）：有余额但低于阈值 → 不桥接，资金留在用户充值地址。
          // 不设零余额冷却，下次 cron 继续扫；用户充够 $20 后即可桥接。
          if (balance < TRON_MIN_BRIDGE_AMOUNT) {
            console.log(`[AutoBridge] ⏸️ TRON ${token} balance ${balance.toString()} below $${getMinDepositUsd('TRON')} min, skip bridging — funds stay in deposit address ${tronAddress}`);
            skipped++;
            continue;
          }

          if (balance >= MIN_BRIDGE_AMOUNT) {
            console.log(`[AutoBridge] 🎯 Found TRON ${token} balance: ${balance.toString()} for ${tronAddress}`);
            
            // 检查是否已经在处理中
            const processingKey = `bridge:processing:tron:${tronAddress}:${token}`;
            const isProcessing = await env.stateStore?.get(processingKey);
            if (isProcessing) {
              console.log(`[AutoBridge] Already processing TRON/${token} for ${tronAddress}`);
              continue;
            }
            
            // 🔒 Optimistic lock: 写入唯一 lockId 后回读验签，防止 KV 并发竞态
            const tronLockId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
            await env.stateStore?.put(processingKey, tronLockId, { expirationTtl: 300 });
            await new Promise(r => setTimeout(r, 80)); // 等 KV 同步
            const tronLockCheck = await env.stateStore?.get(processingKey);
            if (tronLockCheck !== tronLockId) {
              console.log(`[AutoBridge] Lock race lost for TRON/${token}/${tronAddress}, skipping`);
              continue;
            }
            
            processed++;
            
            try {
              // 🔥 保存 TRON 原始入金金额（TRON USDT 本身为 6 位精度）
              await env.stateStore?.put(`bridge:origin:sol:${solanaAddress}`, JSON.stringify({ amount: balance.toString(), chain: 'tron', token }), { expirationTtl: 7200 });

              // 执行 TRON → BSC 桥接
              const result = await executeTronBridge(env, {
                walletId: tronWalletId,
                walletAddress: tronAddress,
                amount: balance.toString(),
                token,
                evmWalletId,
                evmWalletAddress: evmAddress,
                solanaAddress,
                tradeAccountId,
              });
              
              if (result.success) {
                console.log(`[AutoBridge] ✅ TRON bridge initiated: TRON ${token} -> BSC, orderId: ${result.orderId}`);
                // 🔥 TRON→BSC→SOL 整个流程耗时 30-60 分钟，提前标热 Solana 钱包（1 小时）
                // 确保 deposit-monitor 在最终 USDC 到账时能及时扫描到
                await env.stateStore?.put(`deposit:hot:solana:${solanaAddress}`, '1', { expirationTtl: 3600 });
                success++;
              } else {
                console.error(`[AutoBridge] ❌ TRON bridge failed: ${result.error}`);
                failed++;
              }
            } catch (error: any) {
              console.error(`[AutoBridge] ❌ TRON bridge error:`, error);
              failed++;
            } finally {
              // 处理完成后删除处理中标记
              await env.stateStore?.delete(processingKey);
            }
          }
        }
      }
    }
  } catch (error: any) {
    console.error('[AutoBridge] Error reading from D1:', error);
  }
  
  console.log(`[AutoBridge] Scan complete: processed ${processed}, success ${success}, failed ${failed}, skipped ${skipped}`);
  return { processed, success, failed, skipped };
}

/**
 * Cron 调用：检查正在进行的桥接订单状态
 */
export async function checkBridgeOrderStatus(env: Env): Promise<{
  checked: number;
  completed: number;
  stillPending: number;
  failed: number;
}> {
  console.log('[AutoBridge] Checking bridge order status...');
  
  let checked = 0;
  let completed = 0;
  let stillPending = 0;
  let failed = 0;
  
  // 获取所有进行中的订单
  const prefix = 'bridge:order:';
  const list = await env.stateStore?.list({ prefix, limit: 100 });
  
  if (!list?.keys || list.keys.length === 0) {
    console.log('[AutoBridge] No bridge orders found');
    return { checked: 0, completed: 0, stillPending: 0, failed: 0 };
  }
  
  for (const key of list.keys) {
    const data = await env.stateStore?.get(key.name);
    if (!data) continue;
    
    try {
      const order = JSON.parse(data) as any; // 使用 any 以支持扩展属性
      
      // 跳过已完成或失败的订单
      if (order.status === 'completed' || order.status === 'failed') {
        continue;
      }
      
      checked++;
      
      // 🔥 处理 TRON → BSC → Solana 两步桥接
      if (order.type === 'tron-to-bsc' && order.status === 'bridging-to-bsc') {
        console.log(`[AutoBridge:TRON] Checking TRON → BSC order: ${order.orderId}`);
        
        if (order.orderId) {
          const status = await checkOrderStatus(order.orderId);
          
          if (status.fulfilled) {
            console.log(`[AutoBridge:TRON] ✅ TRON → BSC completed, starting BSC → Solana`);
            
            // TRON → BSC 完成，启动 BSC → Solana
            try {
              // 🛡️ 设置 BSC 处理锁，防止 processPendingBridges EVM 扫描重复处理这笔 BSC 余额
              const bscToken = order.token.toUpperCase();
              const bscProcessingKey = `bridge:processing:bsc:${order.evmWalletAddress}:${bscToken}`;
              await env.stateStore?.put(bscProcessingKey, Date.now().toString(), { expirationTtl: 3600 });

              // 🔥 读取 BSC 实际余额（而非估算值），避免因滑点导致 transfer amount exceeds balance
              const bscRpcUrl = getRpcUrl('bsc', env);
              const bscTokenConfig = TOKEN_CONFIG['bsc']?.[bscToken];
              let actualBscAmount = order.estimatedBscAmount || order.amount;
              if (bscRpcUrl && bscTokenConfig) {
                const actualBalance = await checkEvmBalance(bscRpcUrl, order.evmWalletAddress, bscTokenConfig.address, bscTokenConfig.decimals);
                if (actualBalance > BigInt(0)) {
                  actualBscAmount = actualBalance.toString();
                  console.log(`[AutoBridge:TRON] Using actual BSC balance: ${actualBscAmount} (estimated: ${order.estimatedBscAmount})`);
                }
              }

              const bscToSolResult = await executeBridge(env, {
                chain: 'bsc',
                walletId: order.evmWalletId,
                walletAddress: order.evmWalletAddress,
                amount: actualBscAmount,
                token: bscToken,
                solanaAddress: order.solanaAddress,
              });
              
              // 更新订单状态为 BSC → Solana 进行中
              order.status = 'bridging-to-solana';
              order.bscToSolanaOrderId = bscToSolResult.orderId;
              order.bscToSolanaTxHash = bscToSolResult.txHash;
              order.bscToSolanaDstAmount = bscToSolResult.dstAmount || '';
              order.updatedAt = new Date().toISOString();
              await env.stateStore?.put(key.name, JSON.stringify(order));
              
              // 🔥 标记 Solana 地址为热钱包，让 deposit-monitor 扫描
              if (order.solanaAddress) {
                await env.stateStore?.put(`deposit:hot:solana:${order.solanaAddress}`, '1', { expirationTtl: 3600 });
              }
              
              console.log(`[AutoBridge:TRON] ✅ BSC → Solana initiated: ${bscToSolResult.txHash}`);
              stillPending++;
              
            } catch (bscError: any) {
              console.error(`[AutoBridge:TRON] ❌ BSC → Solana failed:`, bscError);
              // 🛡️ 失败时释放 BSC 处理锁，让 EVM 扫描能重试
              const bscToken = order.token.toUpperCase();
              const bscProcessingKey = `bridge:processing:bsc:${order.evmWalletAddress}:${bscToken}`;
              await env.stateStore?.delete(bscProcessingKey);
              order.status = 'failed';
              order.error = `BSC→Solana failed: ${bscError.message}`;
              order.updatedAt = new Date().toISOString();
              await env.stateStore?.put(key.name, JSON.stringify(order));
              failed++;
            }
          } else if (status.error) {
            // 检查订单创建时间，给新订单一个 grace period
            const createdAt = new Date(order.createdAt).getTime();
            const now = Date.now();
            const minutesPassed = (now - createdAt) / (1000 * 60);
            
            // 如果是 "Order not found" 错误且订单创建不到 5 分钟，继续等待
            if (status.error === 'Order not found' && minutesPassed < 5) {
              console.log(`[AutoBridge:TRON] Order not found yet (created ${minutesPassed.toFixed(1)}m ago), waiting: ${order.orderId}`);
              stillPending++;
            } else {
              order.status = 'failed';
              order.error = `TRON→BSC failed: ${status.error}`;
              order.updatedAt = new Date().toISOString();
              await env.stateStore?.put(key.name, JSON.stringify(order));
              failed++;
            }
          } else {
            stillPending++;
          }
        } else {
          stillPending++;
        }
        continue;
      }
      
      // 🔥 检查 BSC → Solana 阶段
      if (order.type === 'tron-to-bsc' && order.status === 'bridging-to-solana') {
        console.log(`[AutoBridge:TRON] Checking BSC → Solana order: ${order.bscToSolanaOrderId}`);
        
        if (order.bscToSolanaOrderId) {
          const status = await checkOrderStatus(order.bscToSolanaOrderId);
          
          if (status.fulfilled) {
            order.status = 'completed';
            order.updatedAt = new Date().toISOString();
            await env.stateStore?.put(key.name, JSON.stringify(order));
            completed++;
            console.log(`[AutoBridge:TRON] ✅✅ TRON → BSC → Solana completed!`);
            
            // 🔥 写入 D1 数据库充值记录
            try {
              const { drizzle } = await import('drizzle-orm/d1');
              const coboSchema = await import('../database/privy-schema');
              const db = drizzle(env.D1_SAFEHERON_DATABASE!, { schema: coboSchema });
              
              const depositId = `DEP-${Date.now()}-${order.toAddress.slice(0, 8)}`;
              const now = new Date();
              
              await db.insert(coboSchema.chainDeposits).values({
                depositId,
                transactionId: order.bscToSolanaOrderId || null,
                userId: order.userId || 'unknown',
                walletId: 'auto-bridge-tron',
                chainId: 'SOL',
                tokenId: 'SOL_USDC',
                fromAddress: (order as any).walletAddress || 'TRON→BSC→SOL',
                toAddress: order.toAddress,
                amount: order.bscToSolanaDstAmount || order.rawAmount || order.amount,
                txHash: null,
                status: 'pending',
                confirmations: 1,
                requiredConfirmations: 1,
                createdAt: now,
                updatedAt: now,
                completedAt: null,
              });
              
              // 📝 Ledger: 完成入金
              if (order.userId && order.userId !== 'unknown') {
                const ledger = await import('../services/ledger');
                const tronBridgeAmount = order.bscToSolanaDstAmount || order.rawAmount || order.amount;
                await ledger.completeDeposit({
                  userId: order.userId,
                  depositId,
                  tokenId: 'SOL_USDC',
                  chainId: 'SOL',
                  amount: tronBridgeAmount,
                  txHash: order.bscToSolanaOrderId || '',
                  bridgeOrderId: order.bscToSolanaOrderId || '',
                  env,
                  db,
                }).catch((e: any) => console.warn('[AutoBridge:TRON] Ledger completeDeposit failed:', e));
                // MUSD 铸造由 deposit-monitor 在监听到 Solana USDC 到账时用真实间上金额处理
              }
              
              console.log(`[AutoBridge:TRON] ✅ Saved TRON bridge deposit to D1: ${depositId}, amount=${order.amount}`);
            } catch (dbError: any) {
              console.error('[AutoBridge:TRON] ❌ Failed to save TRON bridge deposit to D1:', dbError);
            }
          } else if (status.error) {
            // 检查第二阶段订单的创建时间（使用 updatedAt 作为第二阶段开始时间）
            const secondStageStarted = new Date(order.updatedAt).getTime();
            const now = Date.now();
            const minutesPassed = (now - secondStageStarted) / (1000 * 60);
            
            // 如果是 "Order not found" 错误且第二阶段开始不到 5 分钟，继续等待
            if (status.error === 'Order not found' && minutesPassed < 5) {
              console.log(`[AutoBridge:TRON] BSC→Solana order not found yet (started ${minutesPassed.toFixed(1)}m ago), waiting: ${order.bscToSolanaOrderId}`);
              stillPending++;
            } else {
              order.status = 'failed';
              order.error = `BSC→Solana failed: ${status.error}`;
              order.updatedAt = new Date().toISOString();
              await env.stateStore?.put(key.name, JSON.stringify(order));
              failed++;
            }
          } else {
            stillPending++;
          }
        } else {
          stillPending++;
        }
        continue;
      }
      
      // 🔥 处理普通 EVM → Solana 订单
      if (order.orderId) {
        const status = await checkOrderStatus(order.orderId);
        
        if (status.fulfilled) {
          order.status = 'completed';
          order.updatedAt = new Date().toISOString();
          await env.stateStore?.put(key.name, JSON.stringify(order));
          completed++;
          console.log(`[AutoBridge] ✅ Order completed: ${order.orderId}`);
          
          // 🔥 写入 D1 数据库充值记录
          try {
            const { drizzle } = await import('drizzle-orm/d1');
            const coboSchema = await import('../database/privy-schema');
            const db = drizzle(env.D1_SAFEHERON_DATABASE!, { schema: coboSchema });
            
            const depositId = `DEP-${Date.now()}-${order.toAddress.slice(0, 8)}`;
            const now = new Date();
            
            await db.insert(coboSchema.chainDeposits).values({
              depositId,
              transactionId: order.orderId || null,
              userId: order.userId || 'unknown',
              walletId: 'auto-bridge',
              chainId: 'SOL',
              tokenId: 'SOL_USDC',
              fromAddress: order.walletAddress || (order as any).fromChain || 'bridge',
              toAddress: order.toAddress,
              amount: order.dstAmount || order.rawAmount || order.amount,
              txHash: order.stage2TxHash || order.txHash || null,
              status: 'pending',
              confirmations: 1,
              requiredConfirmations: 1,
              createdAt: now,
              updatedAt: now,
              completedAt: null,
            });
            
            // 📝 Ledger: 完成入金
            if (order.userId && order.userId !== 'unknown') {
              const ledger = await import('../services/ledger');
              const autoBridgeAmount = order.dstAmount || order.rawAmount || order.amount;
              await ledger.completeDeposit({
                userId: order.userId,
                depositId,
                tokenId: 'SOL_USDC',
                chainId: 'SOL',
                amount: autoBridgeAmount,
                txHash: order.stage2TxHash || order.txHash || '',
                bridgeOrderId: order.orderId || '',
                env,
                db,
              }).catch((e: any) => console.warn('[AutoBridge] Ledger completeDeposit failed:', e));
              // MUSD 铸造由 deposit-monitor 在监听到 Solana USDC 到账时用真实间上金额处理
            }
            
            console.log(`[AutoBridge] ✅ Saved bridge deposit to D1: ${depositId}, amount=${order.amount}`);
          } catch (dbError: any) {
            console.error('[AutoBridge] ❌ Failed to save bridge deposit to D1:', dbError);
          }
        } else if (status.error) {
          // 检查订单创建时间，给新订单一个 grace period
          const createdAt = new Date(order.createdAt).getTime();
          const now = Date.now();
          const minutesPassed = (now - createdAt) / (1000 * 60);
          
          // 如果是 "Order not found" 错误且订单创建不到 5 分钟，继续等待
          if (status.error === 'Order not found' && minutesPassed < 5) {
            console.log(`[AutoBridge] Order not found yet (created ${minutesPassed.toFixed(1)}m ago), waiting: ${order.orderId}`);
            stillPending++;
          } else {
            // 超过 grace period 或其他错误，标记为失败
            order.status = 'failed';
            order.error = status.error;
            order.updatedAt = new Date().toISOString();
            await env.stateStore?.put(key.name, JSON.stringify(order));
            failed++;
            console.log(`[AutoBridge] ❌ Order failed: ${order.orderId} - ${status.error}`);
          }
        } else {
          stillPending++;
        }
      } else {
        // 没有 orderId 的订单，检查是否超时
        const createdAt = new Date(order.createdAt).getTime();
        const now = Date.now();
        const hoursPassed = (now - createdAt) / (1000 * 60 * 60);
        
        if (hoursPassed > 24) {
          order.status = 'failed';
          order.error = 'Order timeout (24 hours)';
          order.updatedAt = new Date().toISOString();
          await env.stateStore?.put(key.name, JSON.stringify(order));
          failed++;
        } else {
          stillPending++;
        }
      }
      
    } catch (error: any) {
      console.error(`[AutoBridge] Error checking order ${key.name}:`, error);
      failed++;
    }
  }
  
  return { checked, completed, stillPending, failed };
}

// ==================== API 端点 ====================

/**
 * GET /api/auto-bridge/status
 * 获取自动桥接状态
 */
app.get('/status', async (c) => {
  const env = c.env;
  
  try {
    // 统计待处理充值
    const pendingPrefix = 'bridge:pending:';
    const pendingList = await env.stateStore?.list({ prefix: pendingPrefix, limit: 100 });
    const pendingCount = pendingList?.keys?.length || 0;
    
    // 统计进行中订单
    const orderPrefix = 'bridge:order:';
    const orderList = await env.stateStore?.list({ prefix: orderPrefix, limit: 100 });
    
    let bridging = 0;
    let completed = 0;
    let failed = 0;
    
    if (orderList?.keys) {
      for (const key of orderList.keys) {
        const data = await env.stateStore?.get(key.name);
        if (data) {
          const order = JSON.parse(data) as BridgeOrder;
          if (order.status === 'bridging') bridging++;
          else if (order.status === 'completed') completed++;
          else if (order.status === 'failed') failed++;
        }
      }
    }
    
    return c.json({
      success: true,
      pendingDeposits: pendingCount,
      bridgingOrders: bridging,
      completedOrders: completed,
      failedOrders: failed,
    });
    
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

/**
 * POST /api/auto-bridge/process
 * 手动触发处理待处理桥接
 */
app.post('/process', async (c) => {
  const result = await processPendingBridges(c.env);
  return c.json({ ok: true, ...result });
});

/**
 * POST /api/auto-bridge/check-orders
 * 手动触发检查订单状态
 */
app.post('/check-orders', async (c) => {
  const result = await checkBridgeOrderStatus(c.env);
  return c.json({ success: true, ...result });
});

/**
 * GET /api/auto-bridge/orders
 * 获取所有桥接订单
 */
app.get('/orders', async (c) => {
  const env = c.env;
  
  try {
    const orders: BridgeOrder[] = [];
    const prefix = 'bridge:order:';
    const list = await env.stateStore?.list({ prefix, limit: 100 });
    
    if (list?.keys) {
      for (const key of list.keys) {
        const data = await env.stateStore?.get(key.name);
        if (data) {
          orders.push(JSON.parse(data));
        }
      }
    }
    
    // 按时间排序
    orders.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    
    return c.json({ success: true, orders, count: orders.length });
    
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// 🔒 已删除 GET /api/auto-bridge/debug-kv（原本匿名可达，一次请求就能把 KV 里全部
// evm/solana/tron 钱包映射（trade-account → walletId → 地址、owner）整表 dump 出来，
// 等于把全体用户的托管地址簿公开。生产托管服务不该有「调试用 KV dump」端点，直接删除，
// 需要排查时用 wrangler kv key list / wrangler tail，不要重新加回 HTTP 端点。

export default app;
