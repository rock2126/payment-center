/**
 * TRON Wallet Creation via Privy Server SDK - Mode 2 (Server-owned Wallets)
 * 
 * This implements Authorization Key owned wallets for platform-managed custodial wallets.
 * The application (via Authorization Key) controls the wallet, not the user.
 * 
 * Use cases:
 * - Social login users who need seamless onboarding
 * - Automatic gas sponsorship for Web2 users
 * - Bridge functionality with zero friction
 * - Server-side transaction execution without user involvement
 * 
 * Privy's Tier 2 chain support (TRON) requires using the server-side SDK
 * to create embedded wallets, as the client SDK only supports Tier 3 chains
 * (Ethereum and Solana).
 */

import { Hono } from 'hono';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient } from '@privy-io/node';
import type { Env } from '../index';

const app = new Hono<{ Bindings: Env }>();

// Initialize Privy server-auth client (for token verification)
function getPrivyServerAuthClient(env: Env) {
  return new PrivyServerAuthClient(
    env.PRIVY_APP_ID || '',
    env.PRIVY_APP_SECRET || ''
  );
}

// Initialize Privy Node client (for wallets().create())
function getPrivyNodeClient(env: Env) {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

/**
 * POST /api/tron-wallet/create
 * Create a TRON embedded wallet owned by the application (Authorization Key)
 * 
 * Mode 2: Server-owned wallets
 * - Wallet is owned by SESSION_SIGNER_ID (Authorization Key)
 * - User ID is stored in metadata for lookup
 * - Server can execute transactions without user involvement
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Response:
 *   - 200: { address: string, walletId: string, chainType: 'tron' }
 *   - 401: Unauthorized
 *   - 500: Internal server error
 */
app.post('/create', async (c) => {
  try {
    // Initialize Privy clients with environment variables
    const privyAuth = getPrivyServerAuthClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);

    // Get access token from Authorization header
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);

    // Verify the access token and get user ID
    const claims = await privyAuth.verifyAuthToken(accessToken);
    const privyUserId = claims.userId;

    // 🔥 Get tradeAccountId from request body (required)
    const body = await c.req.json().catch(() => ({}));
    const tradeAccountId = body.tradeAccountId;

    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId in request body' }, 400);
    }

    console.log('[TRON Wallet] Creating server-owned TRON wallet for tradeAccountId:', tradeAccountId, 'privyUser:', privyUserId);

    // 🔥 Check if tradeAccount already has a TRON wallet (stored in KV)
    const existingWalletId = await c.env.KV?.get(`tron:wallet:trade-account:${tradeAccountId}`);
    if (existingWalletId) {
      // Get existing wallet info
      const walletAddress = await c.env.KV?.get(`tron:wallet:address:${existingWalletId}`);
      const walletPublicKey = await c.env.KV?.get(`tron:wallet:publicKey:${existingWalletId}`);
      
      console.log('[TRON Wallet] TradeAccount already has a wallet:', existingWalletId);
      return c.json({
        address: walletAddress,
        walletId: existingWalletId,
        chainType: 'tron',
        publicKey: walletPublicKey,
        tradeAccountId,
        existing: true,
        message: 'TradeAccount already has a TRON wallet'
      });
    }

    // Get Authorization Key ID from environment
    const authKeyId = c.env.SESSION_SIGNER_ID;
    if (!authKeyId) {
      throw new Error('SESSION_SIGNER_ID not configured - cannot create server-owned wallet');
    }

    console.log('[TRON Wallet] Using Authorization Key:', authKeyId);

    // Create TRON wallet owned by Authorization Key (Mode 2)
    // The wallet is controlled by the application, not the user
    const wallet = await privyNode.wallets().create({
      chain_type: 'tron',
      // owner_id sets the Authorization Key as the owner
      // This means the server controls the wallet, not the user
      owner_id: authKeyId,
    });

    console.log('[TRON Wallet] Successfully created server-owned TRON wallet:', wallet.address);
    console.log('[TRON Wallet] Wallet ID:', wallet.id);
    console.log('[TRON Wallet] Owner ID:', wallet.owner_id);

    // 🔥 Store wallet mapping using tradeAccountId as key (like Solana)
    await c.env.KV?.put(`tron:wallet:trade-account:${tradeAccountId}`, wallet.id);
    await c.env.KV?.put(`tron:wallet:address:${wallet.id}`, wallet.address);
    await c.env.KV?.put(`tron:wallet:publicKey:${wallet.id}`, wallet.public_key || '');
    await c.env.KV?.put(`tron:wallet:owner:${wallet.id}`, tradeAccountId);
    // Also store reverse lookup by address
    await c.env.KV?.put(`tron:wallet:by-address:${wallet.address}`, tradeAccountId);

    // Fund the new wallet with initial TRX (for first transactions)
    let fundingTxid: string | undefined;
    let fundingAmount = 0;
    
    try {
      // 检查用户今天的转账次数限制（每天最多1次）
      const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
      const fundingKey = `tron:funding:${tradeAccountId}:${today}`;
      const fundingCount = await c.env.KV?.get(fundingKey);
      const currentCount = fundingCount ? parseInt(fundingCount) : 0;
      
      if (currentCount >= 1) {
        console.log('[TRON Wallet] TradeAccount has reached daily funding limit:', currentCount);
        // 继续创建钱包，但不资助
        return c.json({
          address: wallet.address,
          walletId: wallet.id,
          chainType: 'tron',
          publicKey: wallet.public_key,
          tradeAccountId,
          ownerId: wallet.owner_id,
          funding: {
            message: 'Daily funding limit reached (1 time per day)',
            limitReached: true
          }
        });
      }
      
      let faucetPrivateKey = c.env.TRON_OKX_FAUCET_PRIVATE_KEY;
      const initialTrxAmount = parseFloat(c.env.TRON_INITIAL_FUNDING || '1'); // Default 1 TRX
      
      // 兼容 0x 前缀
      if (faucetPrivateKey?.startsWith('0x')) {
        faucetPrivateKey = faucetPrivateKey.substring(2);
      }
      
      // 日志输出 faucet private key
      console.log('[TRON Wallet] Faucet private key configured:', !!faucetPrivateKey);
      console.log('[TRON Wallet] Initial funding amount:', initialTrxAmount, 'TRX');
      
      if (faucetPrivateKey && initialTrxAmount > 0) {
        console.log('[TRON Wallet] Funding new wallet with', initialTrxAmount, 'TRX...');
        
        const { TronWeb } = await import('tronweb');
        
        // 使用 Ankr Premium RPC
        const ankrRpcUrl = `https://rpc.ankr.com/premium-http/tron/${c.env.ANKR_API_KEY || '61cbfb0ebb47bfe84ab5ffde9ca5029b216c24bf51cf29fe790fef7c7962c865'}`;
        const tronWeb = new TronWeb({
          fullHost: ankrRpcUrl,
          privateKey: faucetPrivateKey,
        });
        
        // Convert TRX to SUN (1 TRX = 1,000,000 SUN)
        const amountInSun = Number(tronWeb.toSun(initialTrxAmount));
        
        // Create and send transaction
        const tx = await tronWeb.trx.sendTransaction(
          wallet.address,
          amountInSun
        );
        
        if (tx.result) {
          fundingTxid = tx.txid || tx.transaction?.txID;
          fundingAmount = initialTrxAmount;
          console.log('[TRON Wallet] ✅ Funded wallet successfully:', fundingTxid);
          
          // 更新转账次数计数器（24小时后自动过期）
          await c.env.KV?.put(fundingKey, (currentCount + 1).toString(), {
            expirationTtl: 86400 // 24 hours
          });
          console.log('[TRON Wallet] Updated funding count:', currentCount + 1, '/1 for today');
        } else {
          console.warn('[TRON Wallet] ⚠️ Funding transaction failed:', tx);
        }
      } else {
        console.log('[TRON Wallet] Skipping funding: faucet not configured or amount is 0');
      }
    } catch (fundingError) {
      // Don't fail wallet creation if funding fails
      console.error('[TRON Wallet] ⚠️ Failed to fund wallet (non-critical):', fundingError);
    }

    // 🔥 记录 Server Wallet 创建事件到 KV（模拟 webhook 事件）
    const eventKey = `server-wallet:created:tron:${Date.now()}`;
    await c.env.KV?.put(
      eventKey,
      JSON.stringify({
        type: 'server_wallet.created',
        chain: 'tron',
        chainType: 'tron',
        address: wallet.address,
        walletId: wallet.id,
        ownerId: wallet.owner_id,
        privyUserId: userId,
        mode: 'server-owned (Mode 2)',
        funding: fundingTxid ? { txid: fundingTxid, amount: fundingAmount } : null,
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 90 } // 90天保留
    );
    console.log(`[TRON Wallet] ✅ Recorded server wallet creation event: ${eventKey}`);

    return c.json({
      address: wallet.address,
      walletId: wallet.id,
      chainType: 'tron',
      publicKey: wallet.public_key,
      ownerId: wallet.owner_id,
      funding: fundingTxid ? {
        txid: fundingTxid,
        amount: fundingAmount,
        explorer: `https://tronscan.org/#/transaction/${fundingTxid}`,
        message: `Initial ${fundingAmount} TRX funded for gas fees`
      } : {
        message: 'No initial funding (faucet not configured)'
      }
    });

  } catch (error: any) {
    console.error('[TRON Wallet] Failed to create wallet:', error);
    
    // Handle specific errors
    if (error.message?.includes('already has') || error.message?.includes('already exists')) {
      return c.json({
        error: 'User already has a TRON wallet',
        message: 'Each user can only have one embedded wallet per chain type.',
      }, 400);
    }

    return c.json({
      error: 'Failed to create TRON wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/tron-wallet
 * Get the user's TRON wallet if it exists
 * 
 * For Mode 2 (server-owned wallets), we look up the wallet from KV storage
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Response:
 *   - 200: { address: string, walletId: string, chainType: 'tron' } | { exists: false }
 *   - 401: Unauthorized
 *   - 500: Internal server error
 */
app.get('/', async (c) => {
  try {
    // Initialize Privy client with environment variables
    const privyAuth = getPrivyServerAuthClient(c.env);

    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privyAuth.verifyAuthToken(accessToken);

    // 🔥 Get tradeAccountId from query params
    const tradeAccountId = c.req.query('tradeAccountId');
    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId query parameter' }, 400);
    }

    // Look up wallet from KV storage using tradeAccountId
    const walletId = await c.env.KV?.get(`tron:wallet:trade-account:${tradeAccountId}`);
    
    if (!walletId) {
      return c.json({ exists: false, tradeAccountId });
    }

    // Get wallet details from KV
    const walletAddress = await c.env.KV?.get(`tron:wallet:address:${walletId}`);
    const walletPublicKey = await c.env.KV?.get(`tron:wallet:publicKey:${walletId}`);

    return c.json({
      exists: true,
      address: walletAddress,
      walletId: walletId,
      chainType: 'tron',
      publicKey: walletPublicKey,
      tradeAccountId,
      mode: 'server-owned'
    });

  } catch (error: any) {
    console.error('[TRON Wallet] Failed to get wallet:', error);
    return c.json({
      error: 'Failed to get TRON wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/tron-wallet/check
 * Check if user has a TRON wallet (alias for GET /)
 */
app.get('/check', async (c) => {
  try {
    const privyAuth = getPrivyServerAuthClient(c.env);

    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privyAuth.verifyAuthToken(accessToken);

    // 🔥 Get tradeAccountId from query params
    const tradeAccountId = c.req.query('tradeAccountId');
    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId query parameter' }, 400);
    }

    // Check if tradeAccount has a wallet in KV
    const walletId = await c.env.KV?.get(`tron:wallet:trade-account:${tradeAccountId}`);
    
    if (!walletId) {
      return c.json({ exists: false, chain: 'tron', tradeAccountId });
    }

    const walletAddress = await c.env.KV?.get(`tron:wallet:address:${walletId}`);

    return c.json({
      exists: true,
      address: walletAddress,
      walletId: walletId,
      chain: 'tron',
      chainType: 'tron',
      tradeAccountId,
    });

  } catch (error: any) {
    console.error('[TRON Wallet] Failed to check wallet:', error);
    return c.json({
      error: 'Failed to check TRON wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/tron-wallet/by-wallet-id/:walletId
 * Get wallet info by wallet ID (for internal use)
 */
app.get('/by-wallet-id/:walletId', async (c) => {
  try {
    const walletId = c.req.param('walletId');
    
    const walletAddress = await c.env.KV?.get(`tron:wallet:address:${walletId}`);
    const walletPublicKey = await c.env.KV?.get(`tron:wallet:publicKey:${walletId}`);
    const walletOwner = await c.env.KV?.get(`tron:wallet:owner:${walletId}`);
    
    if (!walletAddress) {
      return c.json({ exists: false });
    }
    
    return c.json({
      exists: true,
      walletId,
      address: walletAddress,
      publicKey: walletPublicKey,
      userId: walletOwner,
      chainType: 'tron'
    });
  } catch (error: any) {
    console.error('[TRON Wallet] Failed to get wallet by ID:', error);
    return c.json({
      error: 'Failed to get wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

export default app;
