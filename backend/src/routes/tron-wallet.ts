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
import { createServerWalletWithPolicy } from '../utils/wallet-policy';
import { isPrivyAuthError } from '../utils/privy-error';
import { timingSafeEqualStr } from '../utils/admin-auth';
import { assertOwnsWalletId } from '../utils/wallet-ownership';
import { addMonitoredWallet } from './deposit-monitor';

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
    const existingWalletId = await c.env.stateStore?.get(`tron:wallet:trade-account:${tradeAccountId}`);
    if (existingWalletId) {
      // Get existing wallet info
      const walletAddress = await c.env.stateStore?.get(`tron:wallet:address:${existingWalletId}`);
      const walletPublicKey = await c.env.stateStore?.get(`tron:wallet:publicKey:${existingWalletId}`);
      
      console.log('[TRON Wallet] TradeAccount already has a wallet:', existingWalletId);
      // 标记热钱包
      if (walletAddress) {
        await c.env.stateStore?.put(`deposit:hot:tron:${walletAddress}`, '1', { expirationTtl: 14400 });
      }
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
    // owner=Mullet-Owner + additional_signers=[server-sign] + TRON 转账白名单 policy（单一真源 utils/wallet-policy.ts）
    const wallet = await createServerWalletWithPolicy(privyNode, c.env, 'tron');

    console.log('[TRON Wallet] Successfully created server-owned TRON wallet:', wallet.address);
    console.log('[TRON Wallet] Wallet ID:', wallet.id);
    console.log('[TRON Wallet] Owner ID:', wallet.owner_id);

    // 🔥 Store wallet mapping using tradeAccountId as key (like Solana)
    await c.env.stateStore?.put(`tron:wallet:trade-account:${tradeAccountId}`, wallet.id);
    await c.env.stateStore?.put(`tron:wallet:address:${wallet.id}`, wallet.address);
    await c.env.stateStore?.put(`tron:wallet:publicKey:${wallet.id}`, wallet.public_key || '');
    await c.env.stateStore?.put(`tron:wallet:owner:${wallet.id}`, tradeAccountId);
    // Also store reverse lookup by address
    await c.env.stateStore?.put(`tron:wallet:by-address:${wallet.address}`, tradeAccountId);
    await addMonitoredWallet(c.env, 'tron', wallet.address, String(tradeAccountId));

    // 🔥 记录 Server Wallet 创建事件到 KV（模拟 webhook 事件）
    const eventKey = `server-wallet:created:tron:${Date.now()}`;
    await c.env.stateStore?.put(
      eventKey,
      JSON.stringify({
        type: 'server_wallet.created',
        chain: 'tron',
        chainType: 'tron',
        address: wallet.address,
        walletId: wallet.id,
        ownerId: wallet.owner_id,
        privyUserId: privyUserId,
        mode: 'server-owned (Mode 2)',
        funding: null,
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 90 } // 90天保留
    );
    console.log(`[TRON Wallet] ✅ Recorded server wallet creation event: ${eventKey}`);

    // 标记热钱包（新建钱包，说明用户即将充值）
    await c.env.stateStore?.put(`deposit:hot:tron:${wallet.address}`, '1', { expirationTtl: 14400 });

    return c.json({
      address: wallet.address,
      walletId: wallet.id,
      chainType: 'tron',
      publicKey: wallet.public_key,
      ownerId: wallet.owner_id,
      funding: {
        message: 'No initial funding — gas funded on-demand at bridge time'
      }
    });

  } catch (error: any) {
    console.error('[TRON Wallet] Failed to create wallet:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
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
    const walletId = await c.env.stateStore?.get(`tron:wallet:trade-account:${tradeAccountId}`);
    
    if (!walletId) {
      return c.json({ exists: false, tradeAccountId });
    }

    // Get wallet details from KV
    const walletAddress = await c.env.stateStore?.get(`tron:wallet:address:${walletId}`);
    const walletPublicKey = await c.env.stateStore?.get(`tron:wallet:publicKey:${walletId}`);

    // 标记热钱包
    if (walletAddress) {
      await c.env.stateStore?.put(`deposit:hot:tron:${walletAddress}`, '1', { expirationTtl: 14400 });
    }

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
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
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
    const walletId = await c.env.stateStore?.get(`tron:wallet:trade-account:${tradeAccountId}`);
    
    if (!walletId) {
      return c.json({ exists: false, chain: 'tron', tradeAccountId });
    }

    const walletAddress = await c.env.stateStore?.get(`tron:wallet:address:${walletId}`);

    // 标记热钱包
    if (walletAddress) {
      await c.env.stateStore?.put(`deposit:hot:tron:${walletAddress}`, '1', { expirationTtl: 14400 });
    }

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
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to check TRON wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/tron-wallet/by-wallet-id/:walletId
 * Get wallet info by wallet ID (for internal use)
 *
 * ⚠️ BREAKING CHANGE（2026-07，安全修复）：本接口原来完全免鉴权，任何人都能拿
 *    walletId 换出 address + userId —— 这正是攻击 /api/tron-transaction/sign
 *    所需的目标定位输入。现在要求二选一：
 *      - Authorization: Bearer <privy-access-token>，且 walletId 必须属于该用户；或
 *      - X-API-Key: <ADMIN_API_KEY>（内部/运维调用）
 */
app.get('/by-wallet-id/:walletId', async (c) => {
  try {
    const walletId = c.req.param('walletId');

    // 管理侧通道：常量时间比较，绝不用 === 比密钥
    const apiKey = c.req.header('X-API-Key');
    const isAdmin = !!c.env.ADMIN_API_KEY && timingSafeEqualStr(apiKey, c.env.ADMIN_API_KEY);

    if (!isAdmin) {
      const authHeader = c.req.header('Authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return c.json({ error: 'Missing or invalid authorization header' }, 401);
      }
      const privyAuth = getPrivyServerAuthClient(c.env);
      const claims = await privyAuth.verifyAuthToken(authHeader.substring(7));

      // 🔒 只能查自己名下的 walletId；映射缺失一律 fail closed
      const owns = await assertOwnsWalletId(c.env, claims.userId, walletId, 'tron');
      if (!owns.ok) {
        console.error(`[TRON Wallet] ❌ by-wallet-id denied: user=${claims.userId} walletId=${walletId}: ${owns.msg}`);
        const status = owns.status ?? 403;
        return c.json({ error: owns.msg ?? 'Wallet does not belong to the authenticated user' }, status);
      }
    }

    const walletAddress = await c.env.stateStore?.get(`tron:wallet:address:${walletId}`);
    const walletPublicKey = await c.env.stateStore?.get(`tron:wallet:publicKey:${walletId}`);
    const walletOwner = await c.env.stateStore?.get(`tron:wallet:owner:${walletId}`);
    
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
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to get wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

export default app;
