/**
 * Server Wallet Creation via Privy Server SDK - Mode 2 (Server-owned Wallets)
 * 
 * Generic route for creating server-owned wallets on multiple chains:
 * - ethereum
 * - arbitrum
 * - bsc (binance-smart-chain)
 * - base
 * - polygon
 * 
 * For TRON and Solana, use the dedicated routes:
 * - /api/tron-wallet
 * - /api/solana-wallet
 */

import { Hono } from 'hono';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient } from '@privy-io/node';
import type { Env } from '../index';
import { createServerWalletWithPolicy } from '../utils/wallet-policy';
import { isPrivyAuthError } from '../utils/privy-error';
import { addMonitoredWalletForKvPrefix } from './deposit-monitor';
import { assertOwnsTradeAccount, resolveOwnedTradeAccountId } from '../utils/wallet-ownership';

const app = new Hono<{ Bindings: Env }>();

// Supported chains for this generic route
// Note: TRON and Solana have their own dedicated routes
const SUPPORTED_CHAINS = ['ethereum', 'arbitrum', 'bsc', 'base', 'polygon'] as const;
type SupportedChain = typeof SUPPORTED_CHAINS[number];

// Chain type mapping to Privy chain types
const CHAIN_TYPE_MAP: Record<SupportedChain, string> = {
  ethereum: 'ethereum',
  arbitrum: 'ethereum', // Arbitrum uses ethereum chain type
  bsc: 'ethereum', // BSC uses ethereum chain type  
  base: 'ethereum', // Base uses ethereum chain type
  polygon: 'ethereum', // Polygon uses ethereum chain type
};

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
 * POST /api/server-wallet/create
 * Create a server-owned wallet for a specific chain
 * 
 * Request body:
 *   - chain: 'ethereum' | 'arbitrum' | 'bsc' | 'base' | 'polygon'
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Response:
 *   - 200: { address: string, walletId: string, chain: string, chainType: string }
 *   - 400: Invalid chain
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

    // Get chain and tradeAccountId from request body
    const body = await c.req.json();
    const chain = body.chain?.toLowerCase() as SupportedChain;
    const tradeAccountId = body.tradeAccountId;

    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId in request body' }, 400);
    }

    if (!chain || !SUPPORTED_CHAINS.includes(chain)) {
      return c.json({ 
        error: 'Invalid chain', 
        message: `Supported chains: ${SUPPORTED_CHAINS.join(', ')}` 
      }, 400);
    }

    const chainType = CHAIN_TYPE_MAP[chain];
    console.log(`[Server Wallet] Creating ${chain} wallet for tradeAccountId:`, tradeAccountId, 'privyUser:', privyUserId);

    // 🔥 Use tradeAccountId as the unique key (like Solana)
    // For EVM chains, all use the same wallet (since addresses are the same across EVM chains)
    const storageKey = 'evm';

    // 🔒 归属校验：tradeAccountId 来自请求体，必须属于当前登录的 Privy 用户。
    // 已登记过归属（通常是创建 Solana 钱包时写下的 solana:wallet:privy-user:*，tradeAccountId 跨链共用）
    // 就必须一致；一次都没登记过时，本次创建即为绑定事件，下面会补写 evm:wallet:privy-user:*。
    const alreadyBound = await resolveOwnedTradeAccountId(c.env, privyUserId, 'evm');
    if (alreadyBound && alreadyBound !== String(tradeAccountId).trim()) {
      console.error('[Server Wallet] ❌ 归属校验失败:', { privyUserId, alreadyBound, requested: tradeAccountId });
      return c.json({ error: 'Forbidden', message: '当前登录用户已绑定其他交易账户，无法为该账户创建钱包' }, 403);
    }

    // Check if tradeAccount already has a wallet (stored in KV)
    const existingWalletId = await c.env.stateStore?.get(`${storageKey}:wallet:trade-account:${tradeAccountId}`);
    if (existingWalletId) {
      // Get existing wallet info
      const walletAddress = await c.env.stateStore?.get(`${storageKey}:wallet:address:${existingWalletId}`);
      
      console.log(`[Server Wallet] TradeAccount already has an EVM wallet for ${chain}:`, existingWalletId);
      // 标记热钱包（EVM 同一地址覆盖 ethereum + bsc）
      if (walletAddress) {
        await Promise.all([
          c.env.stateStore?.put(`deposit:hot:ethereum:${walletAddress}`, '1', { expirationTtl: 14400 }),
          c.env.stateStore?.put(`deposit:hot:bsc:${walletAddress}`, '1', { expirationTtl: 14400 }),
        ]);
      }
      return c.json({
        address: walletAddress,
        walletId: existingWalletId,
        chain,
        chainType,
        tradeAccountId,
        existing: true,
        message: `TradeAccount already has an EVM wallet (shared across all EVM chains)`
      });
    }

    // Get Authorization Key ID from environment
    const authKeyId = c.env.SESSION_SIGNER_ID;
    if (!authKeyId) {
      throw new Error('SESSION_SIGNER_ID not configured - cannot create server-owned wallet');
    }

    console.log('[Server Wallet] Using Authorization Key:', authKeyId);

    // All EVM chains use 'ethereum' as chain_type
    // owner=Mullet-Owner + additional_signers=[server-sign] + EVM 转账白名单 policy（单一真源 utils/wallet-policy.ts）
    const wallet = await createServerWalletWithPolicy(privyNode, c.env, chainType as any, 'ethereum');

    console.log(`[Server Wallet] Successfully created EVM wallet for ${chain}:`, wallet.address);
    console.log('[Server Wallet] Wallet ID:', wallet.id);
    console.log('[Server Wallet] Owner ID:', wallet.owner_id);

    // 🔥 Store wallet mapping using tradeAccountId as key (like Solana)
    await c.env.stateStore?.put(`${storageKey}:wallet:trade-account:${tradeAccountId}`, wallet.id);
    await c.env.stateStore?.put(`${storageKey}:wallet:address:${wallet.id}`, wallet.address);
    await c.env.stateStore?.put(`${storageKey}:wallet:owner:${wallet.id}`, tradeAccountId);
    // Also store reverse lookup by address
    await c.env.stateStore?.put(`${storageKey}:wallet:by-address:${wallet.address}`, tradeAccountId);
    // 归属真源：privy-user → tradeAccountId（与 solana 侧同构，供 utils/wallet-ownership 校验）
    await c.env.stateStore?.put(`${storageKey}:wallet:privy-user:${privyUserId}`, String(tradeAccountId));
    await addMonitoredWalletForKvPrefix(c.env, 'evm', wallet.address, String(tradeAccountId));

    // 🔥 记录 Server Wallet 创建事件到 KV（模拟 webhook 事件）
    const eventKey = `server-wallet:created:${chain}:${Date.now()}`;
    await c.env.stateStore?.put(
      eventKey,
      JSON.stringify({
        type: 'server_wallet.created',
        chain,
        chainType,
        address: wallet.address,
        walletId: wallet.id,
        ownerId: wallet.owner_id,
        tradeAccountId,
        privyUserId,
        mode: 'server-owned (Mode 2)',
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 90 } // 90天保留
    );
    console.log(`[Server Wallet] ✅ Recorded server wallet creation event: ${eventKey}`);

    // 标记热钱包（新建 EVM 钱包，同时标记 ethereum + bsc）
    await Promise.all([
      c.env.stateStore?.put(`deposit:hot:ethereum:${wallet.address}`, '1', { expirationTtl: 14400 }),
      c.env.stateStore?.put(`deposit:hot:bsc:${wallet.address}`, '1', { expirationTtl: 14400 }),
    ]);

    return c.json({
      address: wallet.address,
      walletId: wallet.id,
      chain,
      chainType,
      tradeAccountId,
      ownerId: wallet.owner_id,
    });

  } catch (error: any) {
    console.error('[Server Wallet] Error creating wallet:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({ 
      error: 'Failed to create wallet', 
      details: error.message 
    }, 500);
  }
});

/**
 * GET /api/server-wallet/check
 * Check if user has a server-owned wallet for a specific chain
 * 
 * Query params:
 *   - chain: 'ethereum' | 'arbitrum' | 'bsc' | 'base' | 'polygon'
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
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

    const chain = c.req.query('chain')?.toLowerCase() as SupportedChain;
    const tradeAccountId = c.req.query('tradeAccountId');
    
    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId query parameter' }, 400);
    }

    if (!chain || !SUPPORTED_CHAINS.includes(chain)) {
      return c.json({ 
        error: 'Invalid chain', 
        message: `Supported chains: ${SUPPORTED_CHAINS.join(', ')}` 
      }, 400);
    }

    const chainType = CHAIN_TYPE_MAP[chain];
    // 🔥 Use tradeAccountId as key
    const storageKey = 'evm';

    // 🔒 归属校验：query 里的 tradeAccountId 必须属于当前登录的 Privy 用户，
    // 否则任意已登录用户可枚举他人 tradeAccountId 拿到其钱包地址与 walletId。
    const ownership = await assertOwnsTradeAccount(c.env, claims.userId, tradeAccountId, 'evm');
    if (!ownership.ok) {
      console.error('[Server Wallet] ❌ 归属校验失败:', {
        privyUserId: claims.userId, claimedTradeAccountId: tradeAccountId, status: ownership.status,
      });
      return c.json({ error: ownership.msg }, ownership.status);
    }

    // Check KV for existing wallet
    const existingWalletId = await c.env.stateStore?.get(`${storageKey}:wallet:trade-account:${tradeAccountId}`);
    
    if (existingWalletId) {
      const walletAddress = await c.env.stateStore?.get(`${storageKey}:wallet:address:${existingWalletId}`);

      // 标记热钱包（EVM 同一地址覆盖 ethereum + bsc）
      if (walletAddress) {
        await Promise.all([
          c.env.stateStore?.put(`deposit:hot:ethereum:${walletAddress}`, '1', { expirationTtl: 14400 }),
          c.env.stateStore?.put(`deposit:hot:bsc:${walletAddress}`, '1', { expirationTtl: 14400 }),
        ]);
      }
      
      return c.json({
        exists: true,
        address: walletAddress,
        walletId: existingWalletId,
        chain,
        chainType,
        tradeAccountId,
      });
    }

    return c.json({
      exists: false,
      chain,
      tradeAccountId,
    });

  } catch (error: any) {
    console.error('[Server Wallet] Error checking wallet:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({ 
      error: 'Failed to check wallet', 
      details: error.message 
    }, 500);
  }
});

/**
 * GET /api/server-wallet/all
 * Get all server-owned wallets for current user
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 */
app.get('/all', async (c) => {
  try {
    const privyAuth = getPrivyServerAuthClient(c.env);

    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privyAuth.verifyAuthToken(accessToken);
    const userId = claims.userId;

    // Check all chains
    const wallets: Array<{
      chain: string;
      address: string | null;
      walletId: string | null;
    }> = [];

    for (const chain of SUPPORTED_CHAINS) {
      const walletId = await c.env.stateStore?.get(`${chain}:wallet:user:${userId}`);
      const address = walletId ? await c.env.stateStore?.get(`${chain}:wallet:address:${walletId}`) : null;
      
      wallets.push({
        chain,
        address: address || null,
        walletId: walletId || null,
      });
    }

    // Also check TRON and Solana (from their dedicated routes)
    const tronWalletId = await c.env.stateStore?.get(`tron:wallet:user:${userId}`);
    const tronAddress = tronWalletId ? await c.env.stateStore?.get(`tron:wallet:address:${tronWalletId}`) : null;
    wallets.push({
      chain: 'tron',
      address: tronAddress || null,
      walletId: tronWalletId || null,
    });

    const solanaWalletId = await c.env.stateStore?.get(`solana:wallet:user:${userId}`);
    const solanaAddress = solanaWalletId ? await c.env.stateStore?.get(`solana:wallet:address:${solanaWalletId}`) : null;
    wallets.push({
      chain: 'solana',
      address: solanaAddress || null,
      walletId: solanaWalletId || null,
    });

    return c.json({
      userId,
      wallets,
    });

  } catch (error: any) {
    console.error('[Server Wallet] Error fetching wallets:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({ 
      error: 'Failed to fetch wallets', 
      details: error.message 
    }, 500);
  }
});

export default app;
