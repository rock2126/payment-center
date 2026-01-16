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
import { WalletMappingService } from '../services/wallet-mapping';
import { getStandaloneContext } from '../standalone/context';

const app = new Hono<{ Bindings: Env }>();

// Initialize Privy server-auth client (for token verification)
function getPrivyServerAuthClient(env: Env) {
  return new PrivyServerAuthClient(
    process.env.PRIVY_APP_ID || env.PRIVY_APP_ID || '',
    process.env.PRIVY_APP_SECRET || env.PRIVY_APP_SECRET || ''
  );
}

// Initialize Privy Node client (for wallets().create())
function getPrivyNodeClient(env: Env) {
  return new PrivyClient(
    process.env.PRIVY_APP_ID || env.PRIVY_APP_ID || '',
    process.env.PRIVY_APP_SECRET || env.PRIVY_APP_SECRET || ''
  );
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

    // Get wallet mapping service
    const { privyDb } = getStandaloneContext();
    const walletService = new WalletMappingService(privyDb);

    // Check if tradeAccount already has a TRON wallet
    const existingWallet = await walletService.getWalletByTradeAccount(tradeAccountId, 'tron');
    if (existingWallet) {
      console.log('[TRON Wallet] TradeAccount already has a wallet:', existingWallet.walletId);
      return c.json({
        address: existingWallet.address,
        walletId: existingWallet.walletId,
        chainType: 'tron',
        publicKey: existingWallet.publicKey,
        tradeAccountId,
        existing: true,
        message: 'TradeAccount already has a TRON wallet'
      });
    }

    // Get Authorization Key ID from environment
    const authKeyId = process.env.SESSION_SIGNER_ID || '';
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

    // Store wallet mapping in database
    await walletService.saveWallet({
      tradeAccountId,
      walletId: wallet.id,
      address: wallet.address,
      publicKey: wallet.public_key || undefined,
      chain: 'tron',
    });

    // 🔥 同时写入 userDepositAddresses 表（供 deposit-monitor 查询）
    try {
      const { privyDb } = getStandaloneContext();
      if (privyDb) {
        const privySchema = await import('../database/privy-schema');
        await privyDb.insert(privySchema.userDepositAddresses).values({
          userId: tradeAccountId,
          chainId: 'TRON',
          address: wallet.address,
          walletId: wallet.id,
          status: 'active',
        });
        console.log(`[TRON Wallet] ✅ Saved wallet to userDepositAddresses: tradeAccountId=${tradeAccountId}, address=${wallet.address.slice(0, 12)}...`);
      }
    } catch (d1Error: any) {
      // 如果是重复键错误，忽略
      if (!d1Error.message?.includes('UNIQUE') && !d1Error.message?.includes('duplicate')) {
        console.warn('[TRON Wallet] Failed to save to userDepositAddresses:', d1Error.message);
      }
    }

    // Fund the new wallet with initial TRX (for first transactions)
    let fundingTxid: string | undefined;
    let fundingAmount = 0;
    
    try {
      // Get Redis for funding rate limit
      const { redis } = getStandaloneContext();
      
      // Check daily funding limit (1 time per day)
      const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
      const fundingKey = `tron:funding:${tradeAccountId}:${today}`;
      const fundingCountStr = await redis.get(fundingKey);
      const currentCount = fundingCountStr ? parseInt(fundingCountStr) : 0;
      
      if (currentCount >= 1) {
        console.log('[TRON Wallet] TradeAccount has reached daily funding limit:', currentCount);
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
      
      let faucetPrivateKey = process.env.TRON_OKX_FAUCET_PRIVATE_KEY || '';
      const initialTrxAmount = parseFloat(process.env.TRON_INITIAL_FUNDING || '1'); // Default 1 TRX
      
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
        const ankrRpcUrl = `https://rpc.ankr.com/premium-http/tron/${process.env.ANKR_API_KEY || 'ac6e9c5a2f23e042f1f63c8235e84b8bec0cdae478e82e2e7519f0693fbadb93'}`;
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
          
          // Update funding counter (expires after 24 hours)
          await redis.setex(fundingKey, 86400, (currentCount + 1).toString());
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

    // Log server wallet creation event
    console.log(`[TRON Wallet] ✅ Created server-owned wallet - Address: ${wallet.address}, WalletID: ${wallet.id}`);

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

    // Get tradeAccountId from query params
    const tradeAccountId = c.req.query('tradeAccountId');
    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId query parameter' }, 400);
    }

    // Get wallet mapping service
    const { privyDb } = getStandaloneContext();
    const walletService = new WalletMappingService(privyDb);

    // Look up wallet from database
    const wallet = await walletService.getWalletByTradeAccount(tradeAccountId, 'tron');
    
    if (!wallet) {
      return c.json({ exists: false, tradeAccountId });
    }

    return c.json({
      exists: true,
      address: wallet.address,
      walletId: wallet.walletId,
      chainType: 'tron',
      publicKey: wallet.publicKey,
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
    console.log('[TRON Wallet] Check - Auth header present:', !!authHeader);
    console.log('[TRON Wallet] Check - Auth header starts with Bearer:', authHeader?.startsWith('Bearer '));
    
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    console.log('[TRON Wallet] Check - Token length:', accessToken.length);
    console.log('[TRON Wallet] Check - Token preview:', accessToken.substring(0, 50) + '...');
    console.log('[TRON Wallet] Check - Token parts:', accessToken.split('.').length);
    
    const claims = await privyAuth.verifyAuthToken(accessToken);

    // Get tradeAccountId from query params
    const tradeAccountId = c.req.query('tradeAccountId');
    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId query parameter' }, 400);
    }

    // Get wallet mapping service
    const { privyDb } = getStandaloneContext();
    const walletService = new WalletMappingService(privyDb);

    // Check if tradeAccount has a wallet
    const wallet = await walletService.getWalletByTradeAccount(tradeAccountId, 'tron');
    
    if (!wallet) {
      return c.json({ exists: false, chain: 'tron', tradeAccountId });
    }

    return c.json({
      exists: true,
      address: wallet.address,
      walletId: wallet.walletId,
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
    
    // Get wallet mapping service
    const { privyDb } = getStandaloneContext();
    const walletService = new WalletMappingService(privyDb);
    
    const wallet = await walletService.getWalletById(walletId);
    
    if (!wallet) {
      return c.json({ exists: false });
    }
    
    return c.json({
      exists: true,
      walletId,
      address: wallet.address,
      publicKey: wallet.publicKey,
      userId: wallet.owner,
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
