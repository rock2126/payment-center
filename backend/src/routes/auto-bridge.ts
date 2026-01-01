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

const app = new Hono<{ Bindings: Env }>();

// deBridge API
const DEBRIDGE_API_BASE_URL = 'https://api.dln.trade/v1.0';

// 支持的链配置
const CHAIN_CONFIG: Record<string, {
  chainId: number;
  name: string;
}> = {
  ethereum: { chainId: 1, name: 'Ethereum' },
  bsc: { chainId: 56, name: 'BSC' },
  arbitrum: { chainId: 42161, name: 'Arbitrum One' },
  polygon: { chainId: 137, name: 'Polygon' },
  optimism: { chainId: 10, name: 'Optimism' },
  base: { chainId: 8453, name: 'Base' },
  avalanche: { chainId: 43114, name: 'Avalanche' },
};

// Token 地址
const TOKEN_CONFIG: Record<string, Record<string, { address: string; decimals: number }>> = {
  arbitrum: {
    USDT: { address: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', decimals: 6 },
    USDC: { address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6 },
  },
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
  const ankrKey = env.ANKR_API_KEY || '0935b8711b527426dac2e2431d0b1ed85200be5d7034988fda8c718e3caa4374';
  const rpcs: Record<string, string> = {
    ethereum: `https://rpc.ankr.com/eth/${ankrKey}`,
    bsc: `https://rpc.ankr.com/bsc/${ankrKey}`,
    arbitrum: `https://rpc.ankr.com/arbitrum/${ankrKey}`,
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
async function getTronNativeBalance(address: string): Promise<bigint> {
  try {
    const response = await fetch(`https://api.trongrid.io/v1/accounts/${address}`);
    const data = await response.json();
    if (data.data && data.data.length > 0) {
      return BigInt(data.data[0].balance || 0);
    }
    return BigInt(0);
  } catch (error) {
    console.error(`[AutoBridge] TRON native balance check error:`, error);
    return BigInt(0);
  }
}

/**
 * 自动充值 TRX 到钱包
 */
async function autoSponsorTronWallet(
  address: string,
  tradeAccountId: string,
  env: Env
): Promise<{
  success: boolean;
  txHash?: string;
  amount?: string;
  message?: string;
}> {
  console.log(`[AutoSponsor:TRON] Starting auto-sponsor for wallet: ${address}`);
  
  // 检查是否已经充值过（24小时内）
  const sponsoredKey = `tron:sponsored:${address}:${tradeAccountId}`;
  const alreadySponsored = await env.KV?.get(sponsoredKey);
  if (alreadySponsored) {
    console.log(`[AutoSponsor:TRON] Wallet already sponsored within 24h`);
    return {
      success: false,
      message: 'Wallet already sponsored within 24 hours',
    };
  }
  
  const faucetPrivateKey = env.TRON_OKX_FAUCET_PRIVATE_KEY;
  const fundingAmount = env.TRON_INITIAL_FUNDING || '18'; // 从环境变量读取，默认18 TRX
  
  if (!faucetPrivateKey) {
    console.error(`[AutoSponsor:TRON] Faucet private key not configured`);
    return {
      success: false,
      message: 'TRON faucet not configured',
    };
  }
  
  try {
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
    
    console.log(`[AutoSponsor:TRON] Sending ${fundingAmount} TRX from faucet ${faucetAddress} to ${address}`);
    
    const amountSun = parseFloat(fundingAmount) * 1_000_000;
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
    
    // 标记已充值（24小时过期）- 只在交易成功后写入
    await env.KV?.put(sponsoredKey, 'true', { expirationTtl: 86400 });
    
    // 记录到日志
    const logKey = `sponsor:log:tron:${Date.now()}`;
    await env.KV?.put(
      logKey,
      JSON.stringify({
        chain: 'tron',
        address,
        tradeAccountId,
        txHash,
        amount: fundingAmount,
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 30 } // 30天保留
    );
    
    return {
      success: true,
      txHash,
      amount: fundingAmount,
      message: `Sponsored ${fundingAmount} TRX`,
    };
  } catch (error: any) {
    console.error(`[AutoSponsor:TRON] Error:`, error);
    return {
      success: false,
      message: error.message || 'Unknown error during auto-sponsor',
    };
  }
}


async function autoSponsorWallet(
  chain: string,
  address: string,
  tradeAccountId: string,
  env: Env
): Promise<{
  success: boolean;
  txHash?: string;
  amount?: string;
  message?: string;
}> {
  console.log(`[AutoSponsor] Starting auto-sponsor for ${chain} wallet: ${address}`);
  
  // 检查是否已经充值过（24小时内）
  const sponsoredKey = `${chain}:sponsored:${address}:${tradeAccountId}`;
  const alreadySponsored = await env.KV?.get(sponsoredKey);
  if (alreadySponsored) {
    console.log(`[AutoSponsor] Wallet already sponsored within 24h`);
    return {
      success: false,
      message: 'Wallet already sponsored within 24 hours',
    };
  }
  
  // 根据链选择 RPC 和 faucet 配置
  let rpcUrl: string;
  let faucetPrivateKey: string | undefined;
  let fundingAmount: string; // ETH/BNB amount
  let explorerUrl: string;
  
  if (chain === 'arbitrum') {
    rpcUrl = env.ARBITRUM_RPC_URL || `https://rpc.ankr.com/arbitrum/${env.ANKR_API_KEY || ''}`;
    faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY; // 统一使用 ETHEREUM_FAUCET_PRIVATE_KEY
    fundingAmount = '0.001'; // 0.001 ETH (~$3)
    explorerUrl = 'https://arbiscan.io/tx/';
  } else if (chain === 'bsc') {
    rpcUrl = env.BSC_MAINNET_RPC_URL || `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY || ''}`;
    faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY; // 统一使用 ETHEREUM_FAUCET_PRIVATE_KEY
    fundingAmount = '0.005'; // 0.005 BNB (~$3)
    explorerUrl = 'https://bscscan.com/tx/';
  } else if (chain === 'ethereum') {
    rpcUrl = env.ETHEREUM_RPC_URL || `https://rpc.ankr.com/eth/${env.ANKR_API_KEY || ''}`;
    faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY; // 统一使用 ETHEREUM_FAUCET_PRIVATE_KEY
    fundingAmount = '0.001'; // 0.001 ETH (~$3)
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
  
  try {
    const { ethers } = await import('ethers');
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const faucetWallet = new ethers.Wallet(faucetPrivateKey, provider);
    
    console.log(`[AutoSponsor] Sending ${fundingAmount} native from faucet ${faucetWallet.address} to ${address}`);
    
    const tx = await faucetWallet.sendTransaction({
      to: address,
      value: ethers.parseEther(fundingAmount),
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
    
    // 标记已充值（24小时过期）- 只在交易成功后写入
    await env.KV?.put(sponsoredKey, 'true', { expirationTtl: 86400 });
    
    // 记录到日志
    const logKey = `sponsor:log:${chain}:${Date.now()}`;
    await env.KV?.put(
      logKey,
      JSON.stringify({
        chain,
        address,
        tradeAccountId,
        txHash: tx.hash,
        amount: fundingAmount,
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 30 } // 30天保留
    );
    
    return {
      success: true,
      txHash: tx.hash,
      amount: fundingAmount,
      message: `Sponsored ${fundingAmount} native token`,
    };
  } catch (error: any) {
    console.error(`[AutoSponsor] Error:`, error);
    return {
      success: false,
      message: error.message || 'Unknown error during auto-sponsor',
    };
  }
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

const TRON_API_BASE = 'https://rpc.ankr.com/premium-http/tron/0935b8711b527426dac2e2431d0b1ed85200be5d7034988fda8c718e3caa4374';

/**
 * 构建 TRC20 approve 交易
 */
async function buildTronApproveTx(
  tokenAddress: string,
  ownerAddress: string,
  spenderAddress: string,
  amount: string
): Promise<any> {
  // 将 TRON base58 地址转换为 hex（用于参数编码）
  // spenderAddress 可能是 T... 格式或已经是 hex
  let spenderHex: string;
  if (spenderAddress.startsWith('T')) {
    spenderHex = tronBase58ToHex(spenderAddress).slice(2); // 移除 0x 前缀
  } else if (spenderAddress.startsWith('0x')) {
    spenderHex = spenderAddress.slice(2);
  } else {
    spenderHex = spenderAddress;
  }
  
  const amountHex = BigInt(amount).toString(16).padStart(64, '0');
  const parameter = spenderHex.slice(-40).padStart(64, '0') + amountHex;
  
  const response = await fetch(`${TRON_API_BASE}/wallet/triggersmartcontract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      owner_address: ownerAddress,
      contract_address: tokenAddress,
      function_selector: 'approve(address,uint256)',
      parameter,
      fee_limit: 100_000_000, // 100 TRX
      call_value: 0,
      visible: true
    })
  });
  
  const result = await response.json() as any;
  if (result.result?.code) {
    throw new Error(`TRON API error: ${result.result.message}`);
  }
  
  return result.transaction;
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
  
  const ankrApiKey = '0935b8711b527426dac2e2431d0b1ed85200be5d7034988fda8c718e3caa4374';
  const tronWebInstance = new TronWeb({
    fullHost: `https://rpc.ankr.com/premium-http/tron/${ankrApiKey}`,
  });
  
  // 从 deBridge API 响应中获取目标合约地址，并转换为 TRON base58 格式
  const targetContractHex = txData.tx?.to || '0xE6f924E3C42350684aF70F798c3cA2533A4c5Bd0';
  const DLN_SOURCE_ADDRESS = tronWebInstance.address.fromHex(targetContractHex);
  
  console.log(`[AutoBridge:TRON] Target contract (hex): ${targetContractHex}`);
  console.log(`[AutoBridge:TRON] Target contract (base58): ${DLN_SOURCE_ADDRESS}`);
  
  // 1. 使用 fallback() 创建基础交易
  const feeLimitTrx = parseFloat(env.TRON_BRIDGE_FEE_LIMIT || '30');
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
async function broadcastTronTransaction(signedTx: any): Promise<string> {
  const response = await fetch(`${TRON_API_BASE}/wallet/broadcasttransaction`, {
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
      
      const retryResponse = await fetch(`${TRON_API_BASE}/wallet/broadcasttransaction`, {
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
  const walletId = await env.KV?.get(`tron:wallet:trade-account:${userId}`);
  if (walletId) {
    const address = await env.KV?.get(`tron:wallet:address:${walletId}`);
    if (address) return { walletId, address };
  }
  
  const userWalletId = await env.KV?.get(`tron:wallet:user:${userId}`);
  if (userWalletId) {
    const address = await env.KV?.get(`tron:wallet:address:${userWalletId}`);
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
      amount
    );
    
    const signedApproveTx = await signTronTransaction(privyNode, tronWallet.walletId, authContext, approveTx);
    const approveTxId = await broadcastTronTransaction(signedApproveTx);
    console.log(`[AutoBridge:TRON] Approve tx: ${approveTxId}`);
    
    // 等待 approve 确认
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // 执行 TRON bridge 交易 (如果 deBridge 提供了交易数据)
    let tronBridgeTxId = '';
    if (txData.tx && txData.tx.data) {
      console.log(`[AutoBridge:TRON] Executing bridge tx...`);
      const signedBridgeTx = await signTronTransaction(privyNode, tronWallet.walletId, authContext, txData.tx);
      tronBridgeTxId = await broadcastTronTransaction(signedBridgeTx);
      console.log(`[AutoBridge:TRON] Bridge tx: ${tronBridgeTxId}`);
    } else {
      console.log(`[AutoBridge:TRON] deBridge didn't return TRON tx data, approve only`);
    }
    
    // 删除原始待处理记录
    await env.KV?.delete(kvKey);
    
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
    await env.KV?.put(tronToBscOrderKey, JSON.stringify(tronToBscOrder), {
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
    console.error(`[AutoBridge:TRON] ❌ Bridge failed:`, error.message);
    
    const failedKey = `bridge:failed:tron:${address}:${Date.now()}`;
    await env.KV?.put(failedKey, JSON.stringify({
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
  rawAmount?: string;
  walletAddress: string;
  walletId: string;
  solanaAddress: string;
  orderId?: string;
  txHash?: string;
  status: 'pending' | 'bridging' | 'completed' | 'failed';
  createdAt: string;
  updatedAt: string;
  error?: string;
  userId?: string;
  tradeAccountId?: string;
  toAddress?: string;
  fromChain?: string;
  stage2TxHash?: string;
  // 费用相关字段
  gasSponsorAmount?: string; // gas 赞助金额（原生代币）
  bridgeFeeUSD?: number; // DeBridge 手续费（USD）
  totalFeeUSD?: number; // 总费用（USD）
  feeChargedTxHash?: string; // 费用扣款交易哈希
  feeChargedAt?: string; // 费用扣款时间
}

/**
 * 从 KV 获取用户的 Solana 地址
 */
async function getUserSolanaAddress(env: Env, userId: string): Promise<string | null> {
  // 尝试从 trade-account 关联获取
  const walletId = await env.KV?.get(`solana:wallet:trade-account:${userId}`);
  if (walletId) {
    const address = await env.KV?.get(`solana:wallet:address:${walletId}`);
    if (address) return address;
  }
  
  // 尝试从 user 关联获取
  const userWalletId = await env.KV?.get(`solana:wallet:user:${userId}`);
  if (userWalletId) {
    const address = await env.KV?.get(`solana:wallet:address:${userWalletId}`);
    if (address) return address;
  }
  
  return null;
}

/**
 * 从 KV 获取用户的 EVM 钱包信息
 */
async function getUserEvmWallet(env: Env, userId: string): Promise<{ walletId: string; address: string } | null> {
  const walletId = await env.KV?.get(`evm:wallet:trade-account:${userId}`);
  if (walletId) {
    const address = await env.KV?.get(`evm:wallet:address:${walletId}`);
    if (address) return { walletId, address };
  }
  
  const userWalletId = await env.KV?.get(`evm:wallet:user:${userId}`);
  if (userWalletId) {
    const address = await env.KV?.get(`evm:wallet:address:${userWalletId}`);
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
    await env.KV?.delete(kvKey);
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
    await env.KV?.delete(kvKey);
    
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
    await env.KV?.put(orderKey, JSON.stringify(order), {
      expirationTtl: 86400 * 30, // 30 天
    });
    
    console.log(`[AutoBridge] ✅ Bridge initiated: ${result.txHash}`);
    return {
      success: true,
      message: 'Bridge initiated',
      orderId: result.orderId,
      txHash: result.txHash,
    };
    
  } catch (error: any) {
    console.error(`[AutoBridge] ❌ Bridge failed:`, error.message);
    
    // 标记为失败但不删除，以便重试
    const failedKey = `bridge:failed:${chain}:${address}:${Date.now()}`;
    await env.KV?.put(failedKey, JSON.stringify({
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
  }
): Promise<{ success: boolean; txHash?: string; orderId?: string; error?: string }> {
  const { chain, walletId, walletAddress, amount, token, solanaAddress } = params;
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
  const orderId = txData.orderId || '';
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
        console.log(`[AutoBridge] ✅ Quote refreshed, new orderId: ${refreshedTxData.orderId}`);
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
  
  return { success: true, txHash: bridgeTxResult.hash, orderId };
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
    
    // 🔥 检查 TRX 余额（用于gas费）
    let trxBalance = await getTronNativeBalance(walletAddress);
    const fundingAmount = env.TRON_INITIAL_FUNDING || '18';
    const requiredTrx = BigInt(parseFloat(fundingAmount) * 1_000_000); // 从环境变量读取，单位：TRX
    
    console.log(`[AutoBridge:TRON] TRX balance: ${trxBalance} sun, required: ${requiredTrx} sun`);
    
    if (trxBalance < requiredTrx) {
      console.log(`[AutoBridge:TRON] 💰 Insufficient TRX, attempting auto-sponsor...`);
      
      // 自动充值 TRX
      try {
        // 从 tron:wallet:owner:{walletId} 获取 tradeAccountId
        const tradeAccountId = await env.KV?.get(`tron:wallet:owner:${walletId}`);
        if (!tradeAccountId) {
          throw new Error('Cannot find tradeAccountId for TRON wallet');
        }
        
        const sponsorResult = await autoSponsorTronWallet(walletAddress, tradeAccountId, env);
        if (sponsorResult.success) {
          console.log(`[AutoBridge:TRON] ✅ Auto-sponsor success! TxHash: ${sponsorResult.txHash}`);
          
          // 等待几秒让交易确认
          await new Promise(resolve => setTimeout(resolve, 5000));
          
          // 重新检查余额
          trxBalance = await getTronNativeBalance(walletAddress);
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
    const orderId = txData.orderId || '';
    const estimatedOutput = txData.estimation?.dstChainTokenOut?.recommendedAmount;
    
    console.log(`[AutoBridge:TRON] deBridge orderId: ${orderId}`);
    console.log(`[AutoBridge:TRON] Estimated BSC output: ${estimatedOutput}`);
    console.log(`[AutoBridge:TRON] txData.tx exists: ${!!txData.tx}`);
    console.log(`[AutoBridge:TRON] txData.tx.to: ${txData.tx?.to}`);
    console.log(`[AutoBridge:TRON] txData.tx.value: ${txData.tx?.value}`);
    console.log(`[AutoBridge:TRON] txData.tx.data exists: ${!!txData.tx?.data}`);
    console.log(`[AutoBridge:TRON] txData.fixFee: ${txData.fixFee}`);
    
    // 2. 构建并签名 approve 交易
    const debridgeTronContract = txData.tx?.allowanceTarget || 'TRg4ZrHPb3tQnHQKYmLpHTaJvdcq1pUU7F';
    
    const approveTx = await buildTronApproveTx(
      tokenConfig.address,
      walletAddress,
      debridgeTronContract,
      amount
    );
    
    const signedApproveTx = await signTronTransaction(privyNode, walletId, authContext, approveTx);
    const approveTxId = await broadcastTronTransaction(signedApproveTx);
    console.log(`[AutoBridge:TRON] ✅ Approve tx: ${approveTxId}`);
    
    // 等待 approve 确认
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // 3. 重新获取桥接交易（approve后需要再次调用API）
    if (!txData.tx || !txData.tx.data) {
      console.log(`[AutoBridge:TRON] No bridge tx in initial response, fetching again after approve...`);
      
      const retryQuoteResponse = await fetch(createTxUrl.toString(), {
        headers: { Accept: 'application/json' },
      });
      
      if (!retryQuoteResponse.ok) {
        console.error(`[AutoBridge:TRON] Failed to get bridge tx after approve`);
        
        // 保存待处理的 BSC → Solana 桥接订单
        const orderKey = `bridge:order:tron-${orderId || Date.now()}`;
        await env.KV?.put(orderKey, JSON.stringify({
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
        // 构建完整的桥接交易
        const bridgeTx = await buildTronBridgeTx(retryTxData, walletAddress, env);
        const signedBridgeTx = await signTronTransaction(privyNode, walletId, authContext, bridgeTx);
        const bridgeTxId = await broadcastTronTransaction(signedBridgeTx);
        console.log(`[AutoBridge:TRON] ✅ Bridge tx: ${bridgeTxId}`);
        
        // 保存桥接订单
        const orderKey = `bridge:order:tron-${orderId || bridgeTxId}`;
        await env.KV?.put(orderKey, JSON.stringify({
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
      await env.KV?.put(orderKey, JSON.stringify({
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
      const bridgeTxId = await broadcastTronTransaction(signedBridgeTx);
      console.log(`[AutoBridge:TRON] ✅ Bridge tx: ${bridgeTxId}`);
      
      // 保存桥接订单
      const orderKey = `bridge:order:tron-${orderId || bridgeTxId}`;
      await env.KV?.put(orderKey, JSON.stringify({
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
    await env.KV?.put(pendingOrderKey, JSON.stringify({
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
    console.error(`[AutoBridge:TRON] Error:`, error.message);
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
  tokenAddress: string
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
    
    const response = await fetch(`${TRON_API_BASE}/wallet/triggersmartcontract`, {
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

// EVM 链列表（所有 EVM 链共享同一个地址）
const EVM_CHAINS = ['ethereum', 'arbitrum', 'bsc', 'base', 'polygon'];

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
  console.log('[AutoBridge] Scanning Privy Server Wallets for auto-bridge...');
  
  let processed = 0;
  let success = 0;
  let failed = 0;
  let skipped = 0;
  
  const tokens = ['USDC', 'USDT'];
  
  if (!env.KV) {
    console.log('[AutoBridge] KV not available');
    return { processed: 0, success: 0, failed: 0, skipped: 0 };
  }
  
  try {
    // 🔥 从 KV 扫描所有 Solana 钱包（以 tradeAccountId 为主键）
    const solanaPrefix = 'solana:wallet:trade-account:';
    const solanaList = await env.KV.list({ prefix: solanaPrefix, limit: 1000 });
    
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
    
    // 🚀 优化：每个 tradeAccount 并行查询，内部查询也并行
    const tradeAccountIds = solanaList.keys.map(key => key.name.replace(solanaPrefix, ''));
    
    const results = await Promise.all(
      tradeAccountIds.map(async (tradeAccountId, i) => {
        // 先获取 solanaWalletId
        const solanaWalletId = await env.KV.get(solanaList.keys[i].name);
        if (!solanaWalletId) return null;
        
        // 并行获取 solana 地址 + EVM walletId + TRON walletId
        const [solanaAddress, evmWalletId, tronWalletId] = await Promise.all([
          env.KV.get(`solana:wallet:address:${solanaWalletId}`),
          env.KV.get(`evm:wallet:trade-account:${tradeAccountId}`),
          env.KV.get(`tron:wallet:trade-account:${tradeAccountId}`)
        ]);
        
        if (!solanaAddress) return null;
        
        // 并行获取 EVM 和 TRON 地址
        const [evmAddress, tronAddress] = await Promise.all([
          evmWalletId ? env.KV.get(`evm:wallet:address:${evmWalletId}`) : Promise.resolve(null),
          tronWalletId ? env.KV.get(`tron:wallet:address:${tronWalletId}`) : Promise.resolve(null)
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
        tradeAccountWallets[tradeAccountIds[i]] = results[i];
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
            
            const balance = await checkEvmBalance(rpcUrl, evmAddress, tokenConfig.address, tokenConfig.decimals);
            
            // 检查最小金额
            const minAmount = tokenConfig.decimals === 18 ? MIN_BRIDGE_AMOUNT_18 : MIN_BRIDGE_AMOUNT;
            
            if (balance >= minAmount) {
              console.log(`[AutoBridge] 🎯 Found ${chain} ${token} balance: ${balance.toString()} for ${evmAddress}`);
              
              // 检查是否已经在处理中
              const processingKey = `bridge:processing:${chain}:${evmAddress}:${token}`;
              const isProcessing = await env.KV?.get(processingKey);
              if (isProcessing) {
                console.log(`[AutoBridge] Already processing ${chain}/${token} for ${evmAddress}`);
                continue;
              }
              
              // 标记为处理中（5 分钟过期）
              await env.KV?.put(processingKey, Date.now().toString(), { expirationTtl: 300 });
              
              processed++;
              
              try {
                // 执行桥接
                const result = await executeBridge(env, {
                  chain,
                  walletId: evmWalletId,
                  walletAddress: evmAddress,
                  amount: balance.toString(),
                  token,
                  solanaAddress,
                });
                
                if (result.success) {
                  console.log(`[AutoBridge] ✅ Bridge initiated: ${chain} ${token} -> Solana, orderId: ${result.orderId}`);
                  
                  // 保存桥接订单到 KV
                  const orderKey = `bridge:order:${result.orderId || result.txHash}`;
                  await env.KV?.put(orderKey, JSON.stringify({
                    id: result.orderId || result.txHash,
                    type: 'evm-to-solana',
                    chain,
                    token,
                    amount: balance.toString(),
                    walletAddress: evmAddress,
                    walletId: evmWalletId,
                    solanaAddress,
                    orderId: result.orderId,
                    txHash: result.txHash,
                    status: 'bridging',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  }), {
                    expirationTtl: 86400 * 30,
                  });
                  
                  success++;
                } else {
                  console.error(`[AutoBridge] ❌ Bridge failed: ${(result as any).error}`);
                  failed++;
                }
              } catch (error: any) {
                // Check if this is a "needs funding" error vs a real failure
                if (error.message?.includes('Insufficient') && error.message?.includes('for bridge protocol fee')) {
                  console.warn(`[AutoBridge] ⏸️ Skipped - ${error.message}`);
                  // Don't count as failed - this wallet just needs native token funding
                  // It will be retried on next cron run after funding
                  skipped++;
                } else {
                  console.error(`[AutoBridge] ❌ Bridge error:`, error.message);
                  failed++;
                }
              } finally {
                // 处理完成后删除处理中标记
                await env.KV?.delete(processingKey);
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
          
          const balance = await checkTronBalance(tronAddress, tokenConfig.address);
          
          if (balance >= MIN_BRIDGE_AMOUNT) {
            console.log(`[AutoBridge] 🎯 Found TRON ${token} balance: ${balance.toString()} for ${tronAddress}`);
            
            // 检查是否已经在处理中
            const processingKey = `bridge:processing:tron:${tronAddress}:${token}`;
            const isProcessing = await env.KV?.get(processingKey);
            if (isProcessing) {
              console.log(`[AutoBridge] Already processing TRON/${token} for ${tronAddress}`);
              continue;
            }
            
            // 标记为处理中（5 分钟过期）
            await env.KV?.put(processingKey, Date.now().toString(), { expirationTtl: 300 });
            
            processed++;
            
            try {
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
                success++;
              } else {
                console.error(`[AutoBridge] ❌ TRON bridge failed: ${result.error}`);
                failed++;
              }
            } catch (error: any) {
              console.error(`[AutoBridge] ❌ TRON bridge error:`, error.message);
              failed++;
            } finally {
              // 处理完成后删除处理中标记
              await env.KV?.delete(processingKey);
            }
          }
        }
      }
    }
  } catch (error: any) {
    console.error('[AutoBridge] Error reading from D1:', error.message);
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
  const list = await env.KV?.list({ prefix, limit: 100 });
  
  if (!list?.keys || list.keys.length === 0) {
    console.log('[AutoBridge] No bridge orders found');
    return { checked: 0, completed: 0, stillPending: 0, failed: 0 };
  }
  
  for (const key of list.keys) {
    const data = await env.KV?.get(key.name);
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
              const bscToSolResult = await executeBridge(env, {
                chain: 'bsc',
                walletId: order.evmWalletId,
                walletAddress: order.evmWalletAddress,
                amount: order.estimatedBscAmount || order.amount,
                token: order.token.toUpperCase(),
                solanaAddress: order.solanaAddress,
              });
              
              // 更新订单状态为 BSC → Solana 进行中
              order.status = 'bridging-to-solana';
              order.bscToSolanaOrderId = bscToSolResult.orderId;
              order.bscToSolanaTxHash = bscToSolResult.txHash;
              order.updatedAt = new Date().toISOString();
              await env.KV?.put(key.name, JSON.stringify(order));
              
              console.log(`[AutoBridge:TRON] ✅ BSC → Solana initiated: ${bscToSolResult.txHash}`);
              stillPending++;
              
            } catch (bscError: any) {
              console.error(`[AutoBridge:TRON] ❌ BSC → Solana failed:`, bscError.message);
              order.status = 'failed';
              order.error = `BSC→Solana failed: ${bscError.message}`;
              order.updatedAt = new Date().toISOString();
              await env.KV?.put(key.name, JSON.stringify(order));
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
              await env.KV?.put(key.name, JSON.stringify(order));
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
            await env.KV?.put(key.name, JSON.stringify(order));
            completed++;
            console.log(`[AutoBridge:TRON] ✅✅ TRON → BSC → Solana completed!`);
            
            // 🔥 扣除费用到 GOV 钱包
            try {
              await chargeBridgeFees(env, order);
            } catch (feeError: any) {
              console.error('[AutoBridge:TRON] ❌ Fee charging failed:', feeError.message);
            }
            
            // 🔥 写入 D1 数据库充值记录
            try {
              const { drizzle } = await import('drizzle-orm/d1');
              const coboSchema = await import('../database/cobo-schema');
              const db = drizzle(env.D1_COBO_DATABASE!, { schema: coboSchema });
              
              const depositId = `DEP-${Date.now()}-${order.toAddress.slice(0, 8)}`;
              const now = new Date();
              
              await db.insert(coboSchema.deposits).values({
                depositId,
                transactionId: order.bscToSolanaOrderId || null,
                userId: order.userId || 'unknown',
                walletId: 'auto-bridge-tron',
                chainId: 'SOL',
                tokenId: 'SOL_USDC',
                fromAddress: 'TRON→BSC→SOL',
                toAddress: order.toAddress,
                amount: order.rawAmount || order.amount,
                txHash: null,
                status: 'completed',
                confirmations: 1,
                requiredConfirmations: 1,
                createdAt: now,
                updatedAt: now,
                completedAt: now,
              });
              
              console.log(`[AutoBridge:TRON] ✅ Saved TRON bridge deposit to D1: ${depositId}, amount=${order.amount}`);
            } catch (dbError: any) {
              console.error('[AutoBridge:TRON] ❌ Failed to save TRON bridge deposit to D1:', dbError.message);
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
              await env.KV?.put(key.name, JSON.stringify(order));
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
          await env.KV?.put(key.name, JSON.stringify(order));
          completed++;
          console.log(`[AutoBridge] ✅ Order completed: ${order.orderId}`);
          
          // 🔥 扣除费用到 GOV 钱包
          try {
            await chargeBridgeFees(env, order);
          } catch (feeError: any) {
            console.error('[AutoBridge] ❌ Fee charging failed:', feeError.message);
          }
          
          // 🔥 写入 D1 数据库充值记录
          try {
            const { drizzle } = await import('drizzle-orm/d1');
            const coboSchema = await import('../database/cobo-schema');
            const db = drizzle(env.D1_COBO_DATABASE!, { schema: coboSchema });
            
            const depositId = `DEP-${Date.now()}-${order.toAddress.slice(0, 8)}`;
            const now = new Date();
            
            await db.insert(coboSchema.deposits).values({
              depositId,
              transactionId: order.orderId || null,
              userId: order.userId || 'unknown',
              walletId: 'auto-bridge',
              chainId: 'SOL',
              tokenId: 'SOL_USDC',
              fromAddress: order.fromChain || 'bridge',
              toAddress: order.toAddress,
              amount: order.rawAmount || order.amount,
              txHash: order.stage2TxHash || order.txHash || null,
              status: 'completed',
              confirmations: 1,
              requiredConfirmations: 1,
              createdAt: now,
              updatedAt: now,
              completedAt: now,
            });
            
            console.log(`[AutoBridge] ✅ Saved bridge deposit to D1: ${depositId}, amount=${order.amount}`);
          } catch (dbError: any) {
            console.error('[AutoBridge] ❌ Failed to save bridge deposit to D1:', dbError.message);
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
            await env.KV?.put(key.name, JSON.stringify(order));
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
          await env.KV?.put(key.name, JSON.stringify(order));
          failed++;
        } else {
          stillPending++;
        }
      }
      
    } catch (error: any) {
      console.error(`[AutoBridge] Error checking order ${key.name}:`, error.message);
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
    const pendingList = await env.KV?.list({ prefix: pendingPrefix, limit: 100 });
    const pendingCount = pendingList?.keys?.length || 0;
    
    // 统计进行中订单
    const orderPrefix = 'bridge:order:';
    const orderList = await env.KV?.list({ prefix: orderPrefix, limit: 100 });
    
    let bridging = 0;
    let completed = 0;
    let failed = 0;
    
    if (orderList?.keys) {
      for (const key of orderList.keys) {
        const data = await env.KV?.get(key.name);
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
    const list = await env.KV?.list({ prefix, limit: 100 });
    
    if (list?.keys) {
      for (const key of list.keys) {
        const data = await env.KV?.get(key.name);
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

/**
 * GET /api/auto-bridge/debug-kv
 * 调试端点：列出 KV 中所有钱包相关的键
 */
app.get('/debug-kv', async (c) => {
  const env = c.env;
  
  try {
    const result: Record<string, any[]> = {
      evmWalletTradeAccount: [],
      evmWalletOwner: [],
      evmWalletUser: [],
      evmWalletAddress: [],
      solanaWalletTradeAccount: [],
      solanaWalletAddress: [],
      tronWalletTradeAccount: [],
      tronWalletUser: [],
      tronWalletAddress: [],
      serverWalletCreated: [],
    };
    
    // 扫描各种前缀
    const prefixes = [
      { key: 'evmWalletTradeAccount', prefix: 'evm:wallet:trade-account:' },
      { key: 'evmWalletOwner', prefix: 'evm:wallet:owner:' },
      { key: 'evmWalletUser', prefix: 'evm:wallet:user:' },
      { key: 'evmWalletAddress', prefix: 'evm:wallet:address:' },
      { key: 'solanaWalletTradeAccount', prefix: 'solana:wallet:trade-account:' },
      { key: 'solanaWalletAddress', prefix: 'solana:wallet:address:' },
      { key: 'tronWalletTradeAccount', prefix: 'tron:wallet:trade-account:' },
      { key: 'tronWalletUser', prefix: 'tron:wallet:user:' },
      { key: 'tronWalletAddress', prefix: 'tron:wallet:address:' },
      { key: 'serverWalletCreated', prefix: 'server-wallet:created:' },
    ];
    
    for (const { key, prefix } of prefixes) {
      const list = await env.KV?.list({ prefix, limit: 50 });
      if (list?.keys) {
        for (const kv of list.keys) {
          const value = await env.KV?.get(kv.name);
          result[key].push({ key: kv.name, value: value?.slice(0, 200) });
        }
      }
    }
    
    return c.json({ success: true, kv: result });
    
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

/**
 * 在桥接成功后，从用户 Solana USDC 扣除费用到 GOV 钱包
 */
async function chargeBridgeFees(env: Env, order: any): Promise<void> {
  console.log(`[FeeCharge] Starting fee charge for order: ${order.orderId || order.id}`);
  
  // 1. 获取 gas 赞助记录
  let gasFeeUSD = 0;
  const chain = order.chain || order.fromChain || 'unknown';
  
  try {
    // 查找该地址的赞助记录
    const sponsorKey = `sponsor:log:${chain}:*`;
    console.log(`[FeeCharge] Looking for sponsor logs with pattern: ${sponsorKey}`);
    
    // 由于 KV 不支持通配符搜索，我们需要扫描所有赞助日志
    const logPrefix = `sponsor:log:${chain}:`;
    const sponsorLogs = await env.KV?.list({ prefix: logPrefix, limit: 100 });
    
    let sponsorAmount = '0';
    if (sponsorLogs?.keys && sponsorLogs.keys.length > 0) {
      // 查找与订单相关的赞助记录（根据地址和时间匹配）
      for (const logKey of sponsorLogs.keys) {
        const logData = await env.KV?.get(logKey.name);
        if (logData) {
          const log = JSON.parse(logData);
          const orderTime = new Date(order.createdAt).getTime();
          const logTime = new Date(log.timestamp).getTime();
          const timeDiff = Math.abs(orderTime - logTime);
          
          // 如果时间相差在 10 分钟内且地址匹配，认为是相关的赞助
          if (timeDiff < 10 * 60 * 1000 && 
              (log.address?.toLowerCase() === order.walletAddress?.toLowerCase() ||
               log.address?.toLowerCase() === order.tronWalletAddress?.toLowerCase() ||
               log.address?.toLowerCase() === order.evmWalletAddress?.toLowerCase())) {
            sponsorAmount = log.amount || '0';
            console.log(`[FeeCharge] Found sponsor log: ${sponsorAmount} ${chain} native token`);
            break;
          }
        }
      }
    }
    
    // 计算 gas 费用（USD）
    if (parseFloat(sponsorAmount) > 0) {
      const { calculateGasFeeUSD } = await import('../services/feeChargeService');
      gasFeeUSD = await calculateGasFeeUSD(
        {
          chain,
          nativeAmount: sponsorAmount,
        },
        env
      );
    }
  } catch (error: any) {
    console.error(`[FeeCharge] Error calculating gas fee:`, error.message);
  }
  
  // 2. 计算 DeBridge 手续费（从订单保存的数据或重新查询）
  let bridgeFeeUSD = order.bridgeFeeUSD || 0;
  
  if (!bridgeFeeUSD) {
    // 如果订单没有保存手续费，估算为 0.1% ~ 0.5%
    const amountFloat = parseFloat(order.amount || order.rawAmount || '0');
    bridgeFeeUSD = amountFloat * 0.001; // 0.1%
    console.log(`[FeeCharge] Estimated bridge fee: $${bridgeFeeUSD.toFixed(6)} (0.1% of ${amountFloat})`);
  }
  
  // 3. 计算总费用
  const totalFeeUSD = gasFeeUSD + bridgeFeeUSD;
  
  if (totalFeeUSD <= 0) {
    console.log(`[FeeCharge] No fees to charge`);
    return;
  }
  
  console.log(`[FeeCharge] Total fees: $${totalFeeUSD.toFixed(6)} (gas: $${gasFeeUSD.toFixed(6)}, bridge: $${bridgeFeeUSD.toFixed(6)})`);
  
  // 4. 获取用户信息
  const userId = order.userId || order.privyUserId;
  if (!userId) {
    console.error(`[FeeCharge] No user ID found in order`);
    return;
  }
  
  // 获取用户的 Solana 钱包
  const userSolanaWalletId = await env.KV?.get(`solana:wallet:user:${userId}`);
  if (!userSolanaWalletId) {
    console.error(`[FeeCharge] No Solana wallet found for user: ${userId}`);
    return;
  }
  
  const userSolanaAddress = await env.KV?.get(`solana:wallet:address:${userSolanaWalletId}`) || order.solanaAddress;
  if (!userSolanaAddress) {
    console.error(`[FeeCharge] No Solana address found for wallet: ${userSolanaWalletId}`);
    return;
  }
  
  // 5. 执行费用扣款
  try {
    const { chargeFeeToGov } = await import('../services/feeChargeService');
    const privyNode = getPrivyNodeClient(env);
    const authContext = getAuthorizationContext(env);
    const solanaRpcUrl = env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
    
    const result = await chargeFeeToGov(
      privyNode,
      authContext,
      solanaRpcUrl,
      {
        userId,
        userWalletId: userSolanaWalletId,
        userSolanaAddress,
        gasFeeUSD,
        bridgeFeeUSD,
        chain,
        orderId: order.orderId || order.id,
      }
    );
    
    if (result.success) {
      console.log(`[FeeCharge] ✅ Fee charged successfully: ${result.txHash}`);
      console.log(`[FeeCharge] Total: $${result.totalFeeUSD?.toFixed(6)} (${result.totalFeeUSDC} USDC base units)`);
      
      // 保存费用记录到订单
      order.totalFeeUSD = result.totalFeeUSD;
      order.feeChargedTxHash = result.txHash;
      order.feeChargedAt = new Date().toISOString();
      
      // 保存费用记录到 KV（独立记录用于审计）
      const feeLogKey = `fee:charged:${order.orderId || order.id}`;
      await env.KV?.put(
        feeLogKey,
        JSON.stringify({
          orderId: order.orderId || order.id,
          userId,
          userSolanaAddress,
          chain,
          gasFeeUSD,
          bridgeFeeUSD,
          totalFeeUSD: result.totalFeeUSD,
          totalFeeUSDC: result.totalFeeUSDC,
          txHash: result.txHash,
          govWallet: env.GOV_WALLET_ADDRESS || 'Esz5CToY5X3AVHKUHd3BuMyNgnJDrB1c9KtX44zeVXEf',
          timestamp: new Date().toISOString(),
        }),
        { expirationTtl: 86400 * 90 } // 90天保留
      );
      
    } else {
      console.error(`[FeeCharge] ❌ Fee charging failed: ${result.error}`);
    }
  } catch (error: any) {
    console.error(`[FeeCharge] ❌ Exception during fee charge:`, error.message);
  }
}

export default app;

