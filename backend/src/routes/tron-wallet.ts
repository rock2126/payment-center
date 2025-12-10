/**
 * TRON Wallet Creation via Privy Server SDK
 * 
 * Privy's Tier 2 chain support (TRON) requires using the server-side SDK
 * to create embedded wallets, as the client SDK only supports Tier 3 chains
 * (Ethereum and Solana).
 */

import { Hono } from 'hono';
import { PrivyClient } from '@privy-io/server-auth';
import type { Env } from '../index';

const app = new Hono<{ Bindings: Env }>();

// Initialize Privy server client
// Note: This will be initialized per-request with env variables
function getPrivyClient(env: Env) {
  return new PrivyClient(
    env.PRIVY_APP_ID || '',
    env.PRIVY_APP_SECRET || ''
  );
}

/**
 * POST /api/tron-wallet/create
 * Create a TRON embedded wallet for the authenticated user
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
    // Initialize Privy client with environment variables
    const privy = getPrivyClient(c.env);

    // Get access token from Authorization header
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);

    // Verify the access token and get user ID
    const claims = await privy.verifyAuthToken(accessToken);
    const userId = claims.userId;

    console.log('[TRON Wallet] Creating TRON wallet for user:', userId);

    // Create TRON embedded wallet using server SDK
    // By default, when created via createWallets with userId, the user becomes the owner
    const updatedUser = await privy.createWallets({
      userId,
      wallets: [{
        chainType: 'tron',
        policyIds: [], // No policies initially
      }],
    });

    // Find the newly created TRON wallet
    const tronWallet = updatedUser.linkedAccounts?.find(
      (account: any) => account.type === 'wallet' && account.chainType === 'tron'
    ) as any;

    if (!tronWallet) {
      throw new Error('TRON wallet was not created');
    }

    console.log('[TRON Wallet] Successfully created TRON wallet:', tronWallet.address);
    console.log('[TRON Wallet] Full wallet object:', JSON.stringify(tronWallet, null, 2));
    console.log('[TRON Wallet] Wallet owner info:', {
      walletClientId: tronWallet.walletClientId,
      walletIndex: tronWallet.walletIndex,
      recoveryMethod: tronWallet.recoveryMethod,
      // Check if there's any owner or authorization info
      hasOwner: !!tronWallet.owner,
      hasOwnerId: !!tronWallet.ownerId,
    });

    // Fund the new wallet with initial TRX (for first transactions)
    let fundingTxid: string | undefined;
    let fundingAmount = 0;
    
    try {
      // 检查用户今天的转账次数限制（每天最多3次）
      const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
      const fundingKey = `tron:funding:${userId}:${today}`;
      const fundingCount = await c.env.KV.get(fundingKey);
      const currentCount = fundingCount ? parseInt(fundingCount) : 0;
      
      if (currentCount >= 3) {
        console.log('[TRON Wallet] User has reached daily funding limit:', currentCount);
        // 继续创建钱包，但不资助
        return c.json({
          address: tronWallet.address,
          walletId: tronWallet.walletId || tronWallet.id,
          chainType: 'tron',
          publicKey: tronWallet.publicKey,
          funding: {
            message: 'Daily funding limit reached (3 times per day)',
            limitReached: true
          },
          debug: {
            walletClientId: tronWallet.walletClientId,
            hasOwner: !!tronWallet.owner,
            hasOwnerId: !!tronWallet.ownerId,
          }
        });
      }
      
      let faucetPrivateKey = c.env.TRON_FAUCET_PRIVATE_KEY;
      const initialTrxAmount = parseFloat(c.env.TRON_INITIAL_FUNDING || '1'); // Default 1 TRX
      
      // 兼容 0x 前缀
      if (faucetPrivateKey?.startsWith('0x')) {
        faucetPrivateKey = faucetPrivateKey.substring(2);
      }
      
      // 日志输出 faucet private key
      console.log('[TRON Wallet] Faucet private key configured:', !!faucetPrivateKey);
      if (faucetPrivateKey) {
        const keyPreview = faucetPrivateKey.substring(0, 8) + '...' + faucetPrivateKey.substring(faucetPrivateKey.length - 8);
        console.log('[TRON Wallet] Faucet private key:', keyPreview);
        console.log('[TRON Wallet] Faucet key length:', faucetPrivateKey.length);
      }
      console.log('[TRON Wallet] Initial funding amount:', initialTrxAmount, 'TRX');
      
      if (faucetPrivateKey && initialTrxAmount > 0) {
        console.log('[TRON Wallet] Funding new wallet with', initialTrxAmount, 'TRX...');
        
        const { TronWeb } = await import('tronweb');
        
        // 使用 Ankr Premium RPC (已付费)
        const ankrRpcUrl = `https://rpc.ankr.com/premium-http/tron/${c.env.ANKR_API_KEY || '6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3'}`;
        const tronWeb = new TronWeb({
          fullHost: ankrRpcUrl,
          privateKey: faucetPrivateKey,
        });
        
        // Convert TRX to SUN (1 TRX = 1,000,000 SUN)
        const amountInSun = tronWeb.toSun(initialTrxAmount);
        
        // Create and send transaction
        const tx = await tronWeb.trx.sendTransaction(
          tronWallet.address,
          amountInSun
        );
        
        if (tx.result) {
          fundingTxid = tx.txid || tx.transaction?.txID;
          fundingAmount = initialTrxAmount;
          console.log('[TRON Wallet] ✅ Funded wallet successfully:', fundingTxid);
          
          // 更新转账次数计数器（24小时后自动过期）
          await c.env.KV.put(fundingKey, (currentCount + 1).toString(), {
            expirationTtl: 86400 // 24 hours
          });
          console.log('[TRON Wallet] Updated funding count:', currentCount + 1, '/3 for today');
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

    return c.json({
      address: tronWallet.address,
      walletId: tronWallet.walletId || tronWallet.id,
      chainType: 'tron',
      publicKey: tronWallet.publicKey,
      funding: fundingTxid ? {
        txid: fundingTxid,
        amount: fundingAmount,
        explorer: `https://tronscan.org/#/transaction/${fundingTxid}`,
        message: `Initial ${fundingAmount} TRX funded for gas fees`
      } : {
        message: 'No initial funding (faucet not configured)'
      },
      // Include debug info
      debug: {
        walletClientId: tronWallet.walletClientId,
        hasOwner: !!tronWallet.owner,
        hasOwnerId: !!tronWallet.ownerId,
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
    const privy = getPrivyClient(c.env);

    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privy.verifyAuthToken(accessToken);
    const userId = claims.userId;

    // Get user and check for TRON wallet
    const user = await privy.getUser(userId);
    const tronWallet = user.linkedAccounts?.find(
      (account: any) => account.type === 'wallet' && account.chainType === 'tron'
    ) as any;

    if (!tronWallet) {
      return c.json({ exists: false });
    }

    return c.json({
      exists: true,
      address: tronWallet.address,
      walletId: tronWallet.walletId || tronWallet.id,
      chainType: 'tron',
      publicKey: tronWallet.publicKey,
    });

  } catch (error: any) {
    console.error('[TRON Wallet] Failed to get wallet:', error);
    return c.json({
      error: 'Failed to get TRON wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

export default app;
