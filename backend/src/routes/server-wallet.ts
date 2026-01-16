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
import type { Redis } from 'ioredis';
import { WalletMappingService } from '../services/wallet-mapping';
import { getStandaloneContext } from '../standalone/context';

const app = new Hono<{ Bindings: Env }>();

// Helper to get services
function getServices(env: Env): { redis: Redis | null; walletService: WalletMappingService | null } {
  return {
    redis: (env as any).redis || null,
    walletService: (env as any).walletService || null,
  };
}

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
  const appId = process.env.PRIVY_APP_ID || env.PRIVY_APP_ID || '';
  const appSecret = process.env.PRIVY_APP_SECRET || env.PRIVY_APP_SECRET || '';
  console.log('[Server Wallet] Initializing Privy with:', {
    appIdLength: appId.length,
    appIdPrefix: appId.substring(0, 10),
    appSecretLength: appSecret.length,
    appSecretPrefix: appSecret.substring(0, 20)
  });
  return new PrivyServerAuthClient(
    appId,
    appSecret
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

    // Get services using standalone context
    const { privyDb, redis } = getStandaloneContext();
    const walletService = new WalletMappingService(privyDb);

    // For EVM chains, all use the same wallet (since addresses are the same across EVM chains)
    const existingWallet = await walletService.getWalletByTradeAccount(tradeAccountId, 'evm' as any);
    if (existingWallet) {
      console.log(`[Server Wallet] TradeAccount already has an EVM wallet for ${chain}:`, existingWallet.walletId);
      return c.json({
        address: existingWallet.address,
        walletId: existingWallet.walletId,
        chain,
        chainType,
        tradeAccountId,
        existing: true,
        message: `TradeAccount already has an EVM wallet (shared across all EVM chains)`
      });
    }

    // Get Authorization Key ID from environment
    const authKeyId = process.env.SESSION_SIGNER_ID || '';
    if (!authKeyId) {
      throw new Error('SESSION_SIGNER_ID not configured - cannot create server-owned wallet');
    }

    console.log('[Server Wallet] Using Authorization Key:', authKeyId);

    // Create wallet owned by Authorization Key (Mode 2)
    // All EVM chains use 'ethereum' as chain_type
    const wallet = await privyNode.wallets().create({
      chain_type: chainType as any,
      owner_id: authKeyId,
    });

    console.log(`[Server Wallet] Successfully created EVM wallet for ${chain}:`, wallet.address);
    console.log('[Server Wallet] Wallet ID:', wallet.id);
    console.log('[Server Wallet] Owner ID:', wallet.owner_id);

    // Store wallet in database
    await walletService.saveWallet({
      tradeAccountId,
      walletId: wallet.id,
      address: wallet.address,
      publicKey: wallet.public_key || undefined,
      chain: 'evm' as any,
    });

    // 🔥 同时写入 userDepositAddresses 表（供 deposit-monitor 查询）
    // EVM 钱包需要写入多个链的地址映射
    const { privyDb } = getStandaloneContext();
    if (privyDb) {
      try {
        const privySchema = await import('../database/privy-schema');
        const evmChainIds = ['ETH', 'ARB', 'BSC', 'BASE', 'MATIC'];
        for (const evmChainId of evmChainIds) {
          try {
            await privyDb.insert(privySchema.userDepositAddresses).values({
              userId: tradeAccountId,
              chainId: evmChainId,
              address: wallet.address,
              walletId: wallet.id,
              status: 'active',
            });
          } catch (insertError: any) {
            // 忽略重复键错误
            if (!insertError.message?.includes('UNIQUE') && !insertError.message?.includes('duplicate')) {
              console.warn(`[Server Wallet] Failed to save ${evmChainId} to userDepositAddresses:`, insertError.message);
            }
          }
        }
        console.log(`[Server Wallet] ✅ Saved EVM wallet to userDepositAddresses: tradeAccountId=${tradeAccountId}, address=${wallet.address.slice(0, 12)}...`);
      } catch (d1Error: any) {
        console.warn('[Server Wallet] Failed to save to userDepositAddresses:', d1Error.message);
      }
    }

    // 🔥 记录 Server Wallet 创建事件到 Redis
    if (redis) {
      const eventKey = `server-wallet:created:${chain}:${Date.now()}`;
      await redis.setex(
        eventKey,
        86400 * 90, // 90天保留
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
        })
      );
      console.log(`[Server Wallet] ✅ Recorded server wallet creation event: ${eventKey}`);
    }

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
    
    if (error.message?.includes('Invalid token') || error.message?.includes('jwt')) {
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
    
    // Get wallet service from standalone context
    const { privyDb } = getStandaloneContext();
    const walletService = new WalletMappingService(privyDb);

    // Check database for existing wallet
    const wallet = await walletService.getWalletByTradeAccount(tradeAccountId, 'evm' as any);
    
    if (wallet) {
      return c.json({
        exists: true,
        address: wallet.address,
        walletId: wallet.walletId,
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
    
    if (error.message?.includes('Invalid token') || error.message?.includes('jwt')) {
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

    // Get all wallets from database using standalone context
    const { privyDb } = getStandaloneContext();
    const walletService = new WalletMappingService(privyDb);

    const wallets: Array<{
      chain: string;
      address: string | null;
      walletId: string | null;
    }> = [];

    // Get EVM wallets
    const evmWallet = await walletService.getWalletByTradeAccount(userId, 'evm' as any);
    if (evmWallet) {
      for (const chain of SUPPORTED_CHAINS) {
        wallets.push({
          chain,
          address: evmWallet.address,
          walletId: evmWallet.walletId,
        });
      }
    } else {
      for (const chain of SUPPORTED_CHAINS) {
        wallets.push({ chain, address: null, walletId: null });
      }
    }

    // Get TRON wallet
    const tronWallet = await walletService.getWalletByTradeAccount(userId, 'tron');
    wallets.push({
      chain: 'tron',
      address: tronWallet?.address || null,
      walletId: tronWallet?.walletId || null,
    });

    // Get Solana wallet
    const solanaWallet = await walletService.getWalletByTradeAccount(userId, 'solana');
    wallets.push({
      chain: 'solana',
      address: solanaWallet?.address || null,
      walletId: solanaWallet?.walletId || null,
    });

    return c.json({
      userId,
      wallets,
    });

  } catch (error: any) {
    console.error('[Server Wallet] Error fetching wallets:', error);
    
    if (error.message?.includes('Invalid token') || error.message?.includes('jwt')) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    
    return c.json({ 
      error: 'Failed to fetch wallets', 
      details: error.message 
    }, 500);
  }
});

export default app;
