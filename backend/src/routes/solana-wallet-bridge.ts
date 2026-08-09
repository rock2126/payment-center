/**
 * Solana Wallet Bridge - Privy Server Wallet 跨链出金
 * 
 * 用于 Privy Server Wallet 的跨链桥接功能
 * Solana → Ethereum/BSC/Arbitrum/Base/Polygon/Tron
 * 
 * 使用 deBridge API 进行跨链桥接
 */

import { Hono } from 'hono';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient } from '@privy-io/node';
import type { Env } from '../index';
import { assertOwnsTradeAccount } from '../utils/wallet-ownership';
import { parseMicroAmount, isAmountError } from '../utils/amount';

const app = new Hono<{ Bindings: Env }>();

// deBridge API
const DEBRIDGE_API_BASE_URL = 'https://api.dln.trade/v1.0';

// deBridge Chain IDs
const DEBRIDGE_CHAIN_IDS: Record<string, number> = {
  ETHEREUM: 1,
  BSC: 56,
  POLYGON: 137,
  ARBITRUM: 42161,
  BASE: 8453,
  SOLANA: 7565164,
  TRON: 100000026, // TRON mainnet (deBridge chain ID)
};

// Token addresses for each chain
const DEBRIDGE_TOKENS: Record<string, Record<string, string>> = {
  Solana: {
    USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  },
  Ethereum: {
    USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  },
  BSC: {
    USDC: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
    USDT: '0x55d398326f99059fF775485246999027B3197955',
  },
  Polygon: {
    USDC: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    USDT: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
  },
  Arbitrum: {
    USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
  },
  Base: {
    USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  },
  Tron: {
    USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', // TRON USDT
  },
};

// EVM Chain configuration
const EVM_CHAIN_CONFIG: Record<string, { chainId: number }> = {
  Ethereum: { chainId: DEBRIDGE_CHAIN_IDS.ETHEREUM! },
  BSC: { chainId: DEBRIDGE_CHAIN_IDS.BSC! },
  Polygon: { chainId: DEBRIDGE_CHAIN_IDS.POLYGON! },
  Arbitrum: { chainId: DEBRIDGE_CHAIN_IDS.ARBITRUM! },
  Base: { chainId: DEBRIDGE_CHAIN_IDS.BASE! },
  Tron: { chainId: DEBRIDGE_CHAIN_IDS.TRON! },
};

// Initialize Privy clients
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

/**
 * GET /api/solana-wallet-bridge/task/:taskId
 * 查询 Tron 两步桥接任务状态
 * 需 Privy Bearer token，且任务必须属于该用户
 */
app.get('/task/:taskId', async (c) => {
  try {
    // Require Privy authentication
    const privyAuth = getPrivyServerAuthClient(c.env);
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }
    const accessToken = authHeader.substring(7);
    const claims = await privyAuth.verifyAuthToken(accessToken);

    const taskId = c.req.param('taskId');
    
    const taskDataJson = await c.env.stateStore?.get(`bridge-task:${taskId}`);
    if (!taskDataJson) {
      return c.json({ error: 'Task not found' }, 404);
    }

    const taskData = JSON.parse(taskDataJson);

    // Ownership check: task must belong to the authenticated user
    if (taskData.privyUserId && taskData.privyUserId !== claims.userId) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    
    return c.json({
      success: true,
      task: taskData,
    });
  } catch (error: any) {
    console.error('[Solana Bridge] Task query error:', error);
    return c.json({
      success: false,
      error: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/solana-wallet-bridge/quote
 * 获取跨链桥接报价
 */
app.get('/quote', async (c) => {
  try {
    const targetChain = c.req.query('targetChain'); // Ethereum, BSC, etc.
    const targetToken = c.req.query('targetToken'); // USDC, USDT
    const amount = c.req.query('amount'); // 最小单位
    const destinationAddress = c.req.query('destinationAddress');

    if (!targetChain || !targetToken || !amount || !destinationAddress) {
      return c.json({ error: 'Missing required parameters' }, 400);
    }

    // 获取源和目标 token 地址
    const srcTokenAddress = DEBRIDGE_TOKENS.Solana?.USDC;
    const targetChainTokens = DEBRIDGE_TOKENS[targetChain];
    const dstTokenAddress = targetChainTokens?.[targetToken] || targetChainTokens?.USDC;

    if (!srcTokenAddress || !dstTokenAddress) {
      return c.json({ error: 'Unsupported chain or token' }, 400);
    }

    const chainConfig = EVM_CHAIN_CONFIG[targetChain];
    if (!chainConfig) {
      return c.json({ error: 'Unsupported target chain' }, 400);
    }

    // 调用 deBridge API 获取报价
    const quoteUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/quote`);
    quoteUrl.searchParams.append('srcChainId', String(DEBRIDGE_CHAIN_IDS.SOLANA!));
    quoteUrl.searchParams.append('srcChainTokenIn', srcTokenAddress);
    quoteUrl.searchParams.append('srcChainTokenInAmount', amount);
    quoteUrl.searchParams.append('dstChainId', chainConfig.chainId.toString());
    quoteUrl.searchParams.append('dstChainTokenOut', dstTokenAddress);
    quoteUrl.searchParams.append('dstChainTokenOutRecipient', destinationAddress);
    quoteUrl.searchParams.append('prependOperatingExpenses', 'false');

    const response = await fetch(quoteUrl.toString());
    const quote = await response.json();

    return c.json({
      success: true,
      quote,
    });
  } catch (error: any) {
    console.error('[Bridge Quote] Error:', error);
    return c.json({ error: error.message || 'Failed to get quote' }, 500);
  }
});

/**
 * POST /api/solana-wallet-bridge/withdraw
 * Privy Server Wallet 跨链出金
 * 
 * Request body:
 *   - tradeAccountId: string (required)
 *   - targetChain: string (required) - Ethereum, BSC, Arbitrum, Base, Polygon, Tron
 *   - targetToken: string (required) - USDC, USDT
 *   - destinationAddress: string (required) - 目标链地址
 *   - amount: string (required) - 金额（最小单位，6位小数）
 */
app.post('/withdraw', async (c) => {
  try {
    const privyAuth = getPrivyServerAuthClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);

    // Verify user token
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privyAuth.verifyAuthToken(accessToken);

    // Parse request body
    const body = await c.req.json();
    const { tradeAccountId, targetToken, destinationAddress, amount } = body;
    // 归一化链名：Tron/tron/TRON → Tron，其余大写
    const rawTargetChain: string = body.targetChain ?? '';
    const targetChain = rawTargetChain.toUpperCase() === 'TRON' ? 'Tron' : rawTargetChain.toUpperCase();

    if (!tradeAccountId || !targetChain || !targetToken || !destinationAddress || !amount) {
      return c.json({
        error: 'Missing required fields',
        required: ['tradeAccountId', 'targetChain', 'targetToken', 'destinationAddress', 'amount']
      }, 400);
    }

    // 🔒 归属校验：body 里的 tradeAccountId 必须属于当前登录的 Privy 用户。
    // 本接口此前既无 OTP 也无签名也无归属校验 —— 只要有任意合法 token 就能把别人的 USDC 桥到自己地址。
    // 必须在 KV 钱包查找 / deBridge 建单 / 签名之前完成。
    const ownership = await assertOwnsTradeAccount(c.env, claims.userId, tradeAccountId, 'solana');
    if (!ownership.ok) {
      console.error('[Solana Bridge] ❌ 归属校验失败:', {
        privyUserId: claims.userId, claimedTradeAccountId: tradeAccountId, status: ownership.status,
      });
      return c.json({ error: ownership.msg }, ownership.status);
    }

    console.log('[Solana Bridge] Withdraw request:', {
      tradeAccountId,
      targetChain,
      targetToken,
      destinationAddress,
      amount,
      privyUserId: claims.userId,
    });

    // 检查最小金额（Tron 需要两次桥接，所以要求更高）。amount 是**微单位**（6 位精度）。
    // SECURITY: 原来用 parseInt 判闸门而把 amount 原始字符串继续往下传给 deBridge ——
    // parseInt("20000000abc")=20000000、parseInt("20000000.9")=20000000 都能过闸门，
    // 但下游拿到的是未净化的原串。改成单一解析器，闸门和实付看到同一个值。
    const MIN_AMOUNT = targetChain === 'Tron' ? 20_000_000n : 10_000_000n;
    let amountMicro: bigint;
    try {
      amountMicro = parseMicroAmount(amount, { field: 'amount' });
    } catch (e: any) {
      return c.json({ error: isAmountError(e) ? e.message : 'amount 格式非法' }, 400);
    }
    if (amountMicro < MIN_AMOUNT) {
      return c.json({ 
        error: `Amount too small. Minimum: $${MIN_AMOUNT / 1_000_000n} USD` 
      }, 400);
    }

    // Get wallet ID from KV
    const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
    if (!walletId) {
      return c.json({ error: 'Server wallet not found for this account' }, 404);
    }

    const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${walletId}`);
    console.log('[Solana Bridge] Found wallet:', walletAddress, 'ID:', walletId);

    // 🔥 Tron 需要两步桥接：Solana → BSC → Tron
    if (targetChain === 'Tron') {
      return await handleTronTwoHopBridge(c, {
        privyAuth,
        privyNode,
        tradeAccountId,
        destinationAddress,
        targetToken,
        amount,
        walletId,
        walletAddress: walletAddress!,
        claims,
      });
    }

    // 获取 token 地址配置
    const srcTokenAddress = DEBRIDGE_TOKENS.Solana?.USDC;
    const targetChainTokens = DEBRIDGE_TOKENS[targetChain];
    const dstTokenAddress = targetChainTokens?.[targetToken] || targetChainTokens?.USDC;

    if (!srcTokenAddress || !dstTokenAddress) {
      return c.json({ error: `Unsupported chain or token: ${targetChain}/${targetToken}` }, 400);
    }

    const chainConfig = EVM_CHAIN_CONFIG[targetChain];
    if (!chainConfig) {
      return c.json({ error: `Unsupported target chain: ${targetChain}` }, 400);
    }

    // 1. 调用 deBridge create-tx API 获取交易数据
    console.log('[Solana Bridge] Calling deBridge create-tx API...');

    const createTxUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/create-tx`);
    createTxUrl.searchParams.append('srcChainId', String(DEBRIDGE_CHAIN_IDS.SOLANA!));
    createTxUrl.searchParams.append('srcChainTokenIn', srcTokenAddress);
    createTxUrl.searchParams.append('srcChainTokenInAmount', amount);
    createTxUrl.searchParams.append('dstChainId', chainConfig.chainId.toString());
    createTxUrl.searchParams.append('dstChainTokenOut', dstTokenAddress);
    createTxUrl.searchParams.append('dstChainTokenOutRecipient', destinationAddress);
    createTxUrl.searchParams.append('srcChainOrderAuthorityAddress', walletAddress!);
    createTxUrl.searchParams.append('dstChainOrderAuthorityAddress', destinationAddress);
    createTxUrl.searchParams.append('prependOperatingExpenses', 'false');

    const createTxResponse = await fetch(createTxUrl.toString(), {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
    });

    if (!createTxResponse.ok) {
      const errorText = await createTxResponse.text();
      throw new Error(`deBridge API error: ${createTxResponse.status} ${errorText}`);
    }

    const txData = await createTxResponse.json() as any;
    console.log('[Solana Bridge] Transaction data received, Order ID:', txData.orderId || 'NOT_AVAILABLE');

    if (!txData.tx || !txData.tx.data) {
      throw new Error('deBridge API did not return valid transaction data');
    }

    const orderId = txData.orderId || '';

    // 2. 准备 Solana 交易
    // deBridge 返回的是 hex 格式的交易数据
    const hexString = txData.tx.data.startsWith('0x') 
      ? txData.tx.data.slice(2) 
      : txData.tx.data;
    const txBuffer = Buffer.from(hexString, 'hex');

    console.log('[Solana Bridge] Transaction buffer length:', txBuffer.length);

    // 3. 使用 Privy Node SDK 签名并发送交易
    console.log('[Solana Bridge] Sending transaction via Privy...');

    const authContext = {
      authorization_private_keys: [
        c.env.SESSION_SIGNER_PRIVATE_KEY?.startsWith('wallet-auth:')
          ? c.env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
          : c.env.SESSION_SIGNER_PRIVATE_KEY || '',
      ],
    };

    const result = await privyNode.wallets().solana().signAndSendTransaction(
      walletId,
      {
        caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', // Mainnet
        transaction: txBuffer.toString('base64'),
        authorization_context: authContext,
        sponsor: true, // 🔥 Enable gas sponsorship
      }
    );

    console.log('[Solana Bridge] ✅ Transaction sent:', result.hash);
    console.log('[Solana Bridge] Order ID:', orderId);

    return c.json({
      success: true,
      txHash: result.hash,
      orderId,
      explorerUrl: `https://solscan.io/tx/${result.hash}`,
      estimatedTime: targetChain === 'Tron' ? '5-15 minutes' : '2-10 minutes',
    });

  } catch (error: any) {
    console.error('[Solana Bridge] ❌ Error:', error);
    return c.json({
      success: false,
      error: 'Bridge withdraw failed',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * 处理 Tron 两步桥接：Solana → BSC → Tron
 * 
 * 策略（基于 Cron Job）：
 * 1. 第一步：创建 Solana → BSC 交易（到用户的 BSC Server Wallet）
 * 2. 将任务信息存储到 KV（包括 orderId、状态、时间戳等）
 * 3. 立即返回响应给用户
 * 4. Cron Job 定期检查待处理任务，执行第二步 BSC → Tron
 */
async function handleTronTwoHopBridge(c: any, params: {
  privyAuth: any;
  privyNode: any;
  tradeAccountId: string;
  destinationAddress: string;
  targetToken: string;
  amount: string;
  walletId: string;
  walletAddress: string;
  claims: any;
}) {
  const {
    privyNode,
    tradeAccountId,
    destinationAddress,
    targetToken,
    amount,
    walletId,
    walletAddress,
    claims,
  } = params;

  console.log('[Solana Bridge - Tron] Starting two-hop bridge (async):', {
    tradeAccountId,
    step1: 'Solana → BSC (now)',
    step2: 'BSC → Tron (cron job)',
    amount,
  });

  try {
    // ===== 第一步：Solana → BSC =====
    console.log('[Solana Bridge - Tron] Step 1/2: Solana → BSC');

    // 获取用户的 BSC Server Wallet（作为中转）
    const bscWalletId = await c.env.stateStore?.get(`evm:wallet:trade-account:${tradeAccountId}`);
    if (!bscWalletId) {
      return c.json({ 
        error: 'BSC wallet not found. Please create BSC wallet first.',
        hint: 'Try depositing to BSC first to create the wallet automatically.'
      }, 404);
    }

    const bscWalletAddress = await c.env.stateStore?.get(`evm:wallet:address:${bscWalletId}`);
    console.log('[Solana Bridge - Tron] BSC intermediate wallet:', bscWalletAddress);

    // 源 token: Solana USDC/USDT
    const solanaTokens = DEBRIDGE_TOKENS.Solana;
    const srcTokenAddress = targetToken === 'USDT' ? solanaTokens?.USDT : solanaTokens?.USDC;

    // 目标 token: BSC USDC/USDT
    const bscTokens = DEBRIDGE_TOKENS.BSC;
    const bscTokenAddress = targetToken === 'USDT' ? bscTokens?.USDT : bscTokens?.USDC;

    if (!srcTokenAddress || !bscTokenAddress) {
      return c.json({ error: 'Token configuration error' }, 500);
    }

    // 调用 deBridge API - Solana → BSC
    const step1TxUrl = new URL(`${DEBRIDGE_API_BASE_URL}/dln/order/create-tx`);
    step1TxUrl.searchParams.append('srcChainId', String(DEBRIDGE_CHAIN_IDS.SOLANA!));
    step1TxUrl.searchParams.append('srcChainTokenIn', srcTokenAddress);
    step1TxUrl.searchParams.append('srcChainTokenInAmount', amount);
    step1TxUrl.searchParams.append('dstChainId', String(DEBRIDGE_CHAIN_IDS.BSC!));
    step1TxUrl.searchParams.append('dstChainTokenOut', bscTokenAddress);
    step1TxUrl.searchParams.append('dstChainTokenOutRecipient', bscWalletAddress!);
    step1TxUrl.searchParams.append('srcChainOrderAuthorityAddress', walletAddress);
    step1TxUrl.searchParams.append('dstChainOrderAuthorityAddress', bscWalletAddress!);
    step1TxUrl.searchParams.append('prependOperatingExpenses', 'false');

    const step1Response = await fetch(step1TxUrl.toString(), {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
    });

    if (!step1Response.ok) {
      const errorText = await step1Response.text();
      throw new Error(`Step 1 deBridge API error: ${step1Response.status} ${errorText}`);
    }

    const step1TxData = await step1Response.json() as any;
    const step1OrderId = step1TxData.orderId || '';

    console.log('[Solana Bridge - Tron] Step 1 order created:', step1OrderId);

    if (!step1TxData.tx || !step1TxData.tx.data) {
      throw new Error('Step 1: Invalid transaction data');
    }

    // 签名并发送第一步交易
    const hexString = step1TxData.tx.data.startsWith('0x') 
      ? step1TxData.tx.data.slice(2) 
      : step1TxData.tx.data;
    const txBuffer = Buffer.from(hexString, 'hex');

    const authContext = {
      authorization_private_keys: [
        c.env.SESSION_SIGNER_PRIVATE_KEY?.startsWith('wallet-auth:')
          ? c.env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
          : c.env.SESSION_SIGNER_PRIVATE_KEY || '',
      ],
    };

    const step1Result = await privyNode.wallets().solana().signAndSendTransaction(
      walletId,
      {
        caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        transaction: txBuffer.toString('base64'),
        authorization_context: authContext,
        sponsor: true,
      }
    );

    console.log('[Solana Bridge - Tron] ✅ Step 1 transaction sent:', step1Result.hash);
    console.log('[Solana Bridge - Tron] Order ID:', step1OrderId);

    // 📝 保存任务到 KV，供 Cron Job 处理第二步
    const taskId = `tron-bridge:${Date.now()}:${tradeAccountId}`;
    const taskData = {
      taskId,
      tradeAccountId,
      privyUserId: claims.userId,
      step1: {
        txHash: step1Result.hash,
        orderId: step1OrderId,
        timestamp: Date.now(),
        route: 'Solana → BSC',
      },
      step2: {
        status: 'pending', // pending, processing, completed, failed
        targetChain: 'Tron',
        destinationAddress,
        targetToken,
        amount,
        bscWalletId,
        bscWalletAddress,
        retryCount: 0,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // 保存任务数据
    await c.env.stateStore?.put(
      `bridge-task:${taskId}`,
      JSON.stringify(taskData),
      { expirationTtl: 86400 } // 24小时过期
    );

    // 添加到待处理队列
    const pendingTasks = await c.env.stateStore?.get('bridge-tasks:pending');
    const taskIds = pendingTasks ? JSON.parse(pendingTasks) : [];
    taskIds.push(taskId);
    await c.env.stateStore?.put('bridge-tasks:pending', JSON.stringify(taskIds));

    console.log('[Solana Bridge - Tron] Task saved:', taskId);

    // 立即返回响应（不等待第二步完成）
    return c.json({
      success: true,
      message: 'Step 1 completed. Step 2 will be processed automatically.',
      taskId,
      step1: {
        txHash: step1Result.hash,
        orderId: step1OrderId,
        route: 'Solana → BSC',
        explorerUrl: `https://solscan.io/tx/${step1Result.hash}`,
      },
      step2: {
        status: 'pending',
        route: 'BSC → Tron',
        estimatedTime: '10-20 minutes',
      },
      estimatedTotalTime: '10-20 minutes',
    });

  } catch (error: any) {
    console.error('[Solana Bridge - Tron] ❌ Error:', error);
    return c.json({
      success: false,
      error: 'Tron bridge step 1 failed',
      message: error.message || 'Unknown error',
    }, 500);
  }
}

export default app;
