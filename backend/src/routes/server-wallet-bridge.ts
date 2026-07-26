/**
 * Server Wallet Bridge Service
 * 
 * 后端 Server Wallet 跨链桥接服务
 * 用于从 Server Wallet (BSC, Ethereum 等) 桥接到 Solana
 * 
 * 工作流程:
 * 1. 前端检测到充值后调用此 API
 * 2. 后端使用 Privy Server Wallet 签名交易
 * 3. 执行 approve + bridge 交易
 * 4. 返回交易结果
 */

import { Hono } from 'hono';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient, type AuthorizationContext } from '@privy-io/node';
import type { Env } from '../index';
import { assertOwnsWalletId } from '../utils/wallet-ownership';

const app = new Hono<{ Bindings: Env }>();

// deBridge API
const DEBRIDGE_API_BASE_URL = 'https://api.dln.trade/v1.0';

// 支持的链配置
const CHAIN_CONFIG: Record<string, {
  chainId: number;
  name: string;
  rpcUrl: string;
}> = {
  ethereum: { chainId: 1, name: 'Ethereum', rpcUrl: '' },
  bsc: { chainId: 56, name: 'BSC', rpcUrl: '' },
  polygon: { chainId: 137, name: 'Polygon', rpcUrl: '' },
  optimism: { chainId: 10, name: 'Optimism', rpcUrl: '' },
  base: { chainId: 8453, name: 'Base', rpcUrl: '' },
  avalanche: { chainId: 43114, name: 'Avalanche', rpcUrl: '' },
};

// Token 地址
const TOKEN_CONFIG: Record<string, Record<string, { address: string; decimals: number }>> = {
  ethereum: {
    USDT: { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
    USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
  },
  bsc: {
    USDT: { address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18 },
    USDC: { address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18 },
  },
  polygon: {
    USDT: { address: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', decimals: 6 },
    USDC: { address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', decimals: 6 },
  },
  optimism: {
    USDT: { address: '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58', decimals: 6 },
    USDC: { address: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', decimals: 6 },
  },
  base: {
    USDC: { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 },
  },
  avalanche: {
    USDT: { address: '0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7', decimals: 6 },
    USDC: { address: '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e', decimals: 6 },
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
const ERC20_APPROVE_SELECTOR = '0x095ea7b3'; // approve(address,uint256)
const ERC20_ALLOWANCE_SELECTOR = '0xdd62ed3e'; // allowance(address,address)

/**
 * 编码 approve 函数调用
 */
function encodeApprove(spender: string, amount: string): string {
  const spenderPadded = spender.slice(2).toLowerCase().padStart(64, '0');
  const amountHex = BigInt(amount).toString(16).padStart(64, '0');
  return ERC20_APPROVE_SELECTOR + spenderPadded + amountHex;
}

/**
 * 编码 allowance 函数调用
 */
function encodeAllowance(owner: string, spender: string): string {
  const ownerPadded = owner.slice(2).toLowerCase().padStart(64, '0');
  const spenderPadded = spender.slice(2).toLowerCase().padStart(64, '0');
  return ERC20_ALLOWANCE_SELECTOR + ownerPadded + spenderPadded;
}

/**
 * 查询 allowance
 */
async function getAllowance(
  rpcUrl: string,
  tokenAddress: string,
  owner: string,
  spender: string
): Promise<bigint> {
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
  if (result.error) {
    throw new Error(`RPC error: ${result.error.message}`);
  }
  
  return BigInt(result.result || '0');
}

/**
 * 获取 nonce
 */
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

/**
 * 获取 gas 价格
 */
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

/**
 * 估算 gas
 */
async function estimateGas(
  rpcUrl: string,
  from: string,
  to: string,
  data: string,
  value: string = '0x0'
): Promise<bigint> {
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
    console.error('[Bridge] Gas estimation error:', result.error);
    return BigInt(100000); // 默认 gas limit
  }
  
  return BigInt(result.result);
}

/**
 * 发送原始交易
 */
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
  
  return result.result; // txHash
}

/**
 * 等待交易确认 (减少超时时间以适配 Cloudflare Worker)
 */
async function waitForTransaction(rpcUrl: string, txHash: string, timeout = 20000): Promise<any> {
  const startTime = Date.now();
  
  while (Date.now() - startTime < timeout) {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_getTransactionReceipt',
        params: [txHash],
        id: 1,
      }),
    });
    
    const result = await response.json() as any;
    if (result.result) {
      return result.result;
    }
    
    await new Promise(resolve => setTimeout(resolve, 1500)); // 更快轮询
  }
  
  // 超时后返回 null 而不是抛出错误，让调用者决定如何处理
  return null;
}

/**
 * POST /api/server-wallet-bridge/bridge-to-solana
 * 
 * 使用 Server Wallet 从 EVM 链桥接到 Solana
 * 
 * Body:
 *   - chain: 'bsc' | 'ethereum' | etc.
 *   - walletId: Server Wallet ID
 *   - walletAddress: Server Wallet 地址
 *   - amount: 金额（最小单位）
 *   - token: 'USDC' | 'USDT'
 *   - solanaAddress: Solana 接收地址
 */
app.post('/bridge-to-solana', async (c) => {
  try {
    const privyAuth = getPrivyServerAuthClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);
    
    // 验证用户
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing authorization' }, 401);
    }
    
    const accessToken = authHeader.substring(7);
    const claims = await privyAuth.verifyAuthToken(accessToken);
    console.log('[Bridge] User verified:', claims.userId);
    
    // 获取请求参数
    const body = await c.req.json();
    const { chain, walletId, walletAddress, amount, token, solanaAddress } = body;
    
    console.log('[Bridge] Request:', { chain, walletId, walletAddress: walletAddress?.slice(0, 10), amount, token, solanaAddress: solanaAddress?.slice(0, 10) });
    
    // 验证参数
    if (!chain || !walletId || !walletAddress || !amount || !token || !solanaAddress) {
      return c.json({ error: 'Missing required fields' }, 400);
    }

    // 🔒 归属校验：出资方（walletId / walletAddress）必须属于当前登录的 Privy 用户。
    // 此前只验了 token 有效性，walletId 与 solanaAddress 全部来自请求体 ——
    // 任意已登录用户可用别人的 EVM 钱包出资、把资金桥到自己的 Solana 地址。
    // 必须在 deBridge 建单 / approve / 签名之前完成。
    const ownership = await assertOwnsWalletId(c.env, claims.userId, walletId, 'evm', walletAddress);
    if (!ownership.ok) {
      console.error('[Bridge] ❌ 归属校验失败:', {
        privyUserId: claims.userId, claimedWalletId: walletId, status: ownership.status,
      });
      return c.json({ error: ownership.msg }, ownership.status);
    }

    const chainLower = chain.toLowerCase();
    const chainConfig = CHAIN_CONFIG[chainLower];
    if (!chainConfig) {
      return c.json({ error: `Unsupported chain: ${chain}` }, 400);
    }
    
    const tokenConfig = TOKEN_CONFIG[chainLower]?.[token.toUpperCase()];
    if (!tokenConfig) {
      return c.json({ error: `Unsupported token ${token} on ${chain}` }, 400);
    }
    
    const solanaTokenConfig = TOKEN_CONFIG.solana?.USDC; // 桥接到 Solana 始终用 USDC
    if (!solanaTokenConfig) {
      return c.json({ error: 'Solana USDC not configured' }, 400);
    }
    
    const rpcUrl = getRpcUrl(chainLower, c.env);
    const authContext = getAuthorizationContext(c.env);
    
    console.log('[Bridge] Chain:', chainConfig.name, 'ChainId:', chainConfig.chainId);
    console.log('[Bridge] Token:', tokenConfig.address);
    console.log('[Bridge] RPC:', rpcUrl.slice(0, 50) + '...');
    
    // 1. 获取 deBridge 报价和交易数据
    console.log('[Bridge] Step 1: Getting deBridge quote...');
    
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
    
    const quoteResponse = await fetch(createTxUrl.toString(), {
      headers: { Accept: 'application/json' },
    });
    
    if (!quoteResponse.ok) {
      const errorText = await quoteResponse.text();
      console.error('[Bridge] deBridge API error:', errorText);
      return c.json({ error: 'deBridge API error', details: errorText }, 500);
    }
    
    const txData = await quoteResponse.json() as any;
    console.log('[Bridge] deBridge response received');
    console.log('[Bridge] Order ID:', txData.orderId || 'NOT_AVAILABLE');
    console.log('[Bridge] Allowance target:', txData.tx?.allowanceTarget);
    
    if (!txData.tx || !txData.tx.to || !txData.tx.data) {
      return c.json({ error: 'Invalid deBridge response' }, 500);
    }
    
    const orderId = txData.orderId || '';
    const allowanceTarget = txData.tx.allowanceTarget;
    const allowanceValue = txData.tx.allowanceValue || amount;
    
    // 2. 检查 allowance 并 approve（如果需要）
    console.log('[Bridge] Step 2: Checking allowance...');
    
    const currentAllowance = await getAllowance(rpcUrl, tokenConfig.address, walletAddress, allowanceTarget);
    console.log('[Bridge] Current allowance:', currentAllowance.toString());
    console.log('[Bridge] Required amount:', amount);
    
    if (currentAllowance < BigInt(amount)) {
      console.log('[Bridge] Insufficient allowance, sending approve tx...');
      
      // 构建 approve 交易
      const approveData = encodeApprove(allowanceTarget, allowanceValue);
      const nonce = await getNonce(rpcUrl, walletAddress);
      const gasPrice = await getGasPrice(rpcUrl);
      const gasLimit = await estimateGas(rpcUrl, walletAddress, tokenConfig.address, approveData);
      
      console.log('[Bridge] Approve tx params:', {
        nonce,
        gasPrice: gasPrice.toString(),
        gasLimit: gasLimit.toString(),
      });
      
      // 使用 Privy Server Wallet 签名 approve 交易
      const approveTx = {
        to: tokenConfig.address,
        data: approveData,
        value: '0x0',
        nonce: `0x${nonce.toString(16)}`,
        gasLimit: `0x${(gasLimit * BigInt(12) / BigInt(10)).toString(16)}`, // +20% buffer
        gasPrice: `0x${gasPrice.toString(16)}`,
        chainId: chainConfig.chainId,
      };
      
      console.log('[Bridge] Signing approve tx with Privy...');
      
      const signedApproveTx = await privyNode.wallets().ethereum().signTransaction(
        walletId,
        {
          authorization_context: authContext,
          params: {
            transaction: approveTx,
          },
        }
      );
      
      console.log('[Bridge] Approve tx signed, broadcasting...');
      
      const approveTxHash = await sendRawTransaction(rpcUrl, signedApproveTx.signed_transaction);
      console.log('[Bridge] Approve tx sent:', approveTxHash);
      
      // 等待 approve 确认 (短暂等待)
      const approveReceipt = await waitForTransaction(rpcUrl, approveTxHash, 15000);
      if (approveReceipt && approveReceipt.status !== '0x1') {
        throw new Error('Approve transaction failed');
      }
      if (approveReceipt) {
        console.log('[Bridge] ✅ Approve confirmed');
      } else {
        console.log('[Bridge] ⏳ Approve tx sent, continuing without confirmation:', approveTxHash);
        // 即使没确认也继续，因为 nonce 会保证顺序
      }
    } else {
      console.log('[Bridge] ✅ Sufficient allowance, skipping approve');
    }
    
    // 3. 发送桥接交易
    console.log('[Bridge] Step 3: Sending bridge transaction...');
    
    const bridgeNonce = await getNonce(rpcUrl, walletAddress);
    const bridgeGasPrice = await getGasPrice(rpcUrl);
    const bridgeGasLimit = await estimateGas(
      rpcUrl,
      walletAddress,
      txData.tx.to,
      txData.tx.data,
      txData.tx.value || '0x0'
    );
    
    const bridgeTx = {
      to: txData.tx.to,
      data: txData.tx.data,
      value: txData.tx.value || '0x0',
      nonce: `0x${bridgeNonce.toString(16)}`,
      gasLimit: `0x${(bridgeGasLimit * BigInt(12) / BigInt(10)).toString(16)}`,
      gasPrice: `0x${bridgeGasPrice.toString(16)}`,
      chainId: chainConfig.chainId,
    };
    
    console.log('[Bridge] Signing bridge tx with Privy...');
    
    const signedBridgeTx = await privyNode.wallets().ethereum().signTransaction(
      walletId,
      {
        authorization_context: authContext,
        params: {
          transaction: bridgeTx,
        },
      }
    );
    
    console.log('[Bridge] Bridge tx signed, broadcasting...');
    
    const bridgeTxHash = await sendRawTransaction(rpcUrl, signedBridgeTx.signed_transaction);
    console.log('[Bridge] ✅ Bridge tx sent:', bridgeTxHash);
    
    // 等待桥接交易确认 (短暂等待，超时后也返回成功让前端轮询)
    const bridgeReceipt = await waitForTransaction(rpcUrl, bridgeTxHash, 15000);
    if (bridgeReceipt && bridgeReceipt.status !== '0x1') {
      throw new Error('Bridge transaction failed');
    }
    if (bridgeReceipt) {
      console.log('[Bridge] ✅ Bridge transaction confirmed');
    } else {
      console.log('[Bridge] ⏳ Bridge tx sent, returning without confirmation:', bridgeTxHash);
    }
    
    // 返回结果
    return c.json({
      success: true,
      txHash: bridgeTxHash,
      orderId,
      chain: chainConfig.name,
      amount,
      token,
      solanaAddress,
      estimatedOutput: txData.estimation?.dstChainTokenOut?.recommendedAmount,
    });
    
  } catch (error: any) {
    console.error('[Bridge] Error:', error);
    return c.json({
      error: 'Bridge failed',
      message: error.message || String(error),
    }, 500);
  }
});

/**
 * GET /api/server-wallet-bridge/status/:orderId
 * 
 * 查询 deBridge 订单状态
 */
app.get('/status/:orderId', async (c) => {
  try {
    const orderId = c.req.param('orderId');
    
    const response = await fetch(`${DEBRIDGE_API_BASE_URL}/dln/order/${orderId}`, {
      headers: { Accept: 'application/json' },
    });
    
    if (!response.ok) {
      return c.json({ error: 'Order not found' }, 404);
    }
    
    const status = await response.json();
    return c.json(status);
    
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});


// ========== TRON 相关辅助函数 ==========

const TRON_API_BASE = (ankrKey: string) => `https://rpc.ankr.com/premium-http/tron/${ankrKey}`;

/**
 * TRON 地址转换: Base58 -> Hex
 */
function tronBase58ToHex(base58Address: string): string {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  
  let num = BigInt(0);
  for (const char of base58Address) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error(`Invalid base58 character: ${char}`);
    num = num * BigInt(58) + BigInt(index);
  }
  
  let hex = num.toString(16);
  // 确保 50 个字符 (25 bytes)
  while (hex.length < 50) {
    hex = '0' + hex;
  }
  
  // 去掉最后 8 个字符 (4 bytes checksum)
  return hex.slice(0, 42); // 41 开头的 21 bytes
}

/**
 * 构建 TRC20 approve 交易
 */
async function buildTronApproveTx(
  tokenAddress: string,
  ownerAddress: string,
  spenderAddress: string,
  amount: string,
  ankrKey: string
): Promise<any> {
  const response = await fetch(`${TRON_API_BASE(ankrKey)}/wallet/triggersmartcontract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      owner_address: ownerAddress,
      contract_address: tokenAddress,
      function_selector: 'approve(address,uint256)',
      parameter: `${spenderAddress.slice(2).padStart(64, '0')}${BigInt(amount).toString(16).padStart(64, '0')}`,
      fee_limit: 100_000_000, // 100 TRX
      call_value: 0,
      visible: false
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
  
  console.log('[TRON Bridge] Signing transaction:', txId.slice(0, 16) + '...');
  
  const signResponse = await privyNode.wallets().rawSign(
    walletId,
    {
      authorization_context: authContext,
      params: {
        hash: rawTxHex,
      },
    }
  );
  
  const signature = signResponse.signature; // '0x...'
  
  // TRON 签名需要 65 bytes (64 bytes + recovery ID)
  // Privy 返回 64 bytes，需要尝试 recovery ID
  const sigHex = signature.slice(2); // 去掉 '0x'
  
  // 尝试 recovery IDs: 0x1b (27) 或 0x1c (28)
  // 通常从 1b 开始尝试
  const signedTx = {
    ...transaction,
    signature: [sigHex + '1b'], // 默认用 1b
  };
  
  return signedTx;
}

/**
 * 广播 TRON 交易
 */
async function broadcastTronTransaction(signedTx: any, ankrKey: string): Promise<string> {
  const response = await fetch(`${TRON_API_BASE(ankrKey)}/wallet/broadcasttransaction`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(signedTx)
  });
  
  const result = await response.json() as any;
  
  if (!result.result) {
    // 如果 1b 失败，尝试 1c
    if (result.code === 'SIGERROR') {
      console.log('[TRON Bridge] Trying recovery ID 1c...');
      const sigWithOtherId = signedTx.signature[0].slice(0, -2) + '1c';
      const retryTx = { ...signedTx, signature: [sigWithOtherId] };
      
      const retryResponse = await fetch(`${TRON_API_BASE(ankrKey)}/wallet/broadcasttransaction`, {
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
 * POST /api/server-wallet-bridge/bridge-tron-to-bsc
 * 
 * 使用 Server Wallet 从 TRON 桥接到 BSC
 * 
 * Body:
 *   - walletId: Server Wallet ID (TRON)
 *   - walletAddress: Server Wallet TRON 地址 (T...)
 *   - evmWalletId: EVM Server Wallet ID (BSC/ETH/etc)
 *   - evmWalletAddress: EVM Server Wallet 地址 (0x...)
 *   - amount: 金额（最小单位，6 decimals）
 *   - token: 'USDC' | 'USDT'
 */
app.post('/bridge-tron-to-bsc', async (c) => {
  try {
    if (!c.env.ANKR_API_KEY) {
      return c.json({ error: 'ANKR_API_KEY not configured' }, 500);
    }
    const privyAuth = getPrivyServerAuthClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);
    
    // 验证用户
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing authorization' }, 401);
    }
    
    const accessToken = authHeader.substring(7);
    const claims = await privyAuth.verifyAuthToken(accessToken);
    console.log('[TRON Bridge] User verified:', claims.userId);
    
    // 获取请求参数
    const body = await c.req.json();
    const { walletId, walletAddress, evmWalletId, evmWalletAddress, amount, token } = body;
    
    console.log('[TRON Bridge] Request:', { 
      walletId, 
      walletAddress: walletAddress?.slice(0, 10), 
      evmWalletId,
      evmWalletAddress: evmWalletAddress?.slice(0, 10),
      amount, 
      token 
    });
    
    // 验证参数
    if (!walletId || !walletAddress || !amount || !token) {
      return c.json({ error: 'Missing required fields' }, 400);
    }
    
    // EVM 钱包信息用于接收 BSC 上的资金
    if (!evmWalletId || !evmWalletAddress) {
      return c.json({ error: 'Missing EVM wallet info (evmWalletId, evmWalletAddress)' }, 400);
    }

    // 🔒 归属校验：出资方（TRON walletId / walletAddress）必须属于当前登录的 Privy 用户。
    // 此前只验了 token 有效性，源钱包与目标 EVM 地址全部来自请求体 ——
    // 任意已登录用户可用别人的 TRON 钱包出资、把资金桥到自己的 BSC 地址。
    // 必须在 deBridge 建单 / approve / 签名之前完成。
    const tronOwnership = await assertOwnsWalletId(c.env, claims.userId, walletId, 'tron', walletAddress);
    if (!tronOwnership.ok) {
      console.error('[TRON Bridge] ❌ 归属校验失败:', {
        privyUserId: claims.userId, claimedWalletId: walletId, status: tronOwnership.status,
      });
      return c.json({ error: tronOwnership.msg }, tronOwnership.status);
    }
    // 目标 EVM 钱包同样必须是本人的（资金落到本人 BSC 钱包，避免被引导到他人/攻击者地址）
    const evmOwnership = await assertOwnsWalletId(c.env, claims.userId, evmWalletId, 'evm', evmWalletAddress);
    if (!evmOwnership.ok) {
      console.error('[TRON Bridge] ❌ 目标 EVM 钱包归属校验失败:', {
        privyUserId: claims.userId, claimedEvmWalletId: evmWalletId, status: evmOwnership.status,
      });
      return c.json({ error: evmOwnership.msg }, evmOwnership.status);
    }

    const tokenConfig = TOKEN_CONFIG.tron?.[token.toUpperCase()];
    if (!tokenConfig) {
      return c.json({ error: `Unsupported token ${token} on TRON` }, 400);
    }
    
    const bscTokenConfig = TOKEN_CONFIG.bsc?.[token.toUpperCase()];
    if (!bscTokenConfig) {
      return c.json({ error: `Unsupported token ${token} on BSC` }, 400);
    }
    
    const authContext = getAuthorizationContext(c.env);
    
    // 1. 获取 deBridge 报价和交易数据 (TRON → BSC)
    console.log('[TRON Bridge] Step 1: Getting deBridge quote...');
    
    // TRON chainId 在 deBridge 中是 728126428
    const tronChainId = '728126428';
    const bscChainId = '56';
    
    // 需要将 TRON base58 地址转为 hex 格式给 deBridge
    const tronHexAddress = tronBase58ToHex(walletAddress);
    console.log('[TRON Bridge] TRON address hex:', tronHexAddress);
    console.log('[TRON Bridge] BSC recipient:', evmWalletAddress);
    
    const createTxUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/create-tx`);
    createTxUrl.searchParams.append('srcChainId', tronChainId);
    createTxUrl.searchParams.append('srcChainTokenIn', tokenConfig.address);
    createTxUrl.searchParams.append('srcChainTokenInAmount', amount);
    createTxUrl.searchParams.append('dstChainId', bscChainId);
    createTxUrl.searchParams.append('dstChainTokenOut', bscTokenConfig.address);
    createTxUrl.searchParams.append('dstChainTokenOutRecipient', evmWalletAddress); // 🔥 使用 EVM 地址作为 BSC 接收地址
    createTxUrl.searchParams.append('srcChainOrderAuthorityAddress', walletAddress);
    createTxUrl.searchParams.append('prependOperatingExpenses', 'false');
    
    const quoteResponse = await fetch(createTxUrl.toString(), {
      headers: { Accept: 'application/json' },
    });
    
    if (!quoteResponse.ok) {
      const errorText = await quoteResponse.text();
      console.error('[TRON Bridge] deBridge API error:', errorText);
      return c.json({ error: 'deBridge API error', details: errorText }, 500);
    }
    
    const txData = await quoteResponse.json() as any;
    console.log('[TRON Bridge] deBridge response received');
    console.log('[TRON Bridge] Order ID:', txData.orderId || 'NOT_AVAILABLE');
    
    const orderId = txData.orderId || '';
    const estimatedOutput = txData.estimation?.dstChainTokenOut?.recommendedAmount;
    
    // 2. 构建并签名 approve 交易
    console.log('[TRON Bridge] Step 2: Building approve transaction...');
    
    // deBridge 合约地址（TRON 上）
    const debridgeTronContract = txData.tx?.allowanceTarget || 'TRg4ZrHPb3tQnHQKYmLpHTaJvdcq1pUU7F'; // deBridge TRON 合约
    
    const approveTx = await buildTronApproveTx(
      tokenConfig.address,
      walletAddress,
      debridgeTronContract,
      amount,
      c.env.ANKR_API_KEY!
    );
    
    console.log('[TRON Bridge] Approve tx built:', approveTx.txID?.slice(0, 16) + '...');
    
    // 签名 approve 交易
    const signedApproveTx = await signTronTransaction(privyNode, walletId, authContext, approveTx);
    
    // 广播 approve 交易
    console.log('[TRON Bridge] Broadcasting approve tx...');
    const approveTxId = await broadcastTronTransaction(signedApproveTx, c.env.ANKR_API_KEY!);
    console.log('[TRON Bridge] ✅ Approve tx:', approveTxId);
    
    // 等待 approve 确认（约 3 秒）
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // 3. 构建并签名桥接交易
    console.log('[TRON Bridge] Step 3: Building bridge transaction...');
    
    // 从 deBridge 响应中获取 TRON 交易数据
    // deBridge 对 TRON 返回的是特殊格式
    if (!txData.tx || !txData.tx.data) {
      // 如果 deBridge 没有返回 TRON 格式的交易数据，需要手动构建
      console.log('[TRON Bridge] Manual bridge tx construction needed');
      return c.json({
        success: true,
        step: 'approve_only',
        approveTxHash: approveTxId,
        orderId,
        message: 'Approve completed. Manual bridge needed.',
        dstAmount: estimatedOutput,
      });
    }
    
    // 签名桥接交易
    const bridgeTx = txData.tx;
    const signedBridgeTx = await signTronTransaction(privyNode, walletId, authContext, bridgeTx);
    
    // 广播桥接交易
    console.log('[TRON Bridge] Broadcasting bridge tx...');
    const bridgeTxId = await broadcastTronTransaction(signedBridgeTx, c.env.ANKR_API_KEY!);
    console.log('[TRON Bridge] ✅ Bridge tx:', bridgeTxId);
    
    // 返回结果
    return c.json({
      success: true,
      txHash: bridgeTxId,
      approveTxHash: approveTxId,
      orderId,
      dstAmount: estimatedOutput,
      dstChain: 'BSC',
      // 🔥 返回 EVM 钱包信息，用于第二步 BSC → Solana
      evmWalletId,
      evmWalletAddress,
    });
    
  } catch (error: any) {
    console.error('[TRON Bridge] Error:', error);
    return c.json({
      error: 'TRON bridge failed',
      message: error.message || String(error),
    }, 500);
  }
});

export default app;
