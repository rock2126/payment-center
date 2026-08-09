/**
 * Solana Wallet Creation via Privy Server SDK - Mode 2 (Server-owned Wallets)
 * 
 * This implements server-side wallet creation for platform-managed custodial wallets.
 * Use cases:
 * - Social login users who need seamless onboarding
 * - Automatic gas sponsorship for Web2 users
 * - Bridge functionality with zero friction
 * 
 * Features:
 * - Server-owned wallet creation (Mode 2 - platform custodial)
 * - Wallet is owned by Authorization Key (SESSION_SIGNER_ID)
 * - Server can execute transactions without user involvement
 * - 便捷的入金和出金， 只支持社交媒体登录用户
 * - Bridge integration support
 */

import { Hono } from 'hono';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient } from '@privy-io/node';
import type { Env } from '../index';
import type { TransactionInstruction } from '@solana/web3.js';
import { createServerWalletWithPolicy } from '../utils/wallet-policy';
import { isPrivyAuthError } from '../utils/privy-error';
import { getSolPriceUsd } from '../utils/sol-price';
import { addMonitoredWallet } from './deposit-monitor';
import { assertOwnsTradeAccount, resolveOwnedTradeAccountId, isInternalServiceCall } from '../utils/wallet-ownership';

const app = new Hono<{ Bindings: Env }>();

/**
 * 批量 JSON-RPC，带重试 + 退避。
 *
 * 整批失败（HTTP 错误 / 响应非数组 / 长度不符 / 任一子请求返回 error）会重试；
 * 重试用尽后抛错，由上层返回错误 —— 不再把网关 "Proxy error" 静默降级成「全 0 余额 + HTTP 200」。
 *
 * 注：getBalance 对 0 SOL、getTokenAccountsByOwner 对无 token 账户都返回 success（value 为 0 / 空数组），
 * 不会产生 error，因此「任一子请求 error」可安全判定为整批失败并重试。
 */
/**
 * 可用的 Solana RPC 端点（去重，按可靠性排序）。
 * 顺序：Ankr（主用）→ public(mainnet-beta)（最后兜底）。Helius 已下线，全量迁移到 Ankr。
 * 顺序回退而非并行竞速 —— 正常只打 Ankr，失败/超时才回退 public，不放大负载。
 * 注：Ankr 走 ankrAwareHeaders 注入域名白名单 Referer/Origin（ANKR_WHITELIST_DOMAIN），故主用真实可用，
 * 不再像早期那样对 Worker 出口 IP 返回 403。
 */
/**
 * 构造 JSON-RPC 请求头。Ankr 域名白名单校验 Referer/Origin，而 Worker fetch 默认不带这两个头，
 * 故仅当目标是 rpc.ankr.com 且配置了 ANKR_WHITELIST_DOMAIN 时手动注入（须与 Ankr 后台白名单完全一致）。
 */
function ankrAwareHeaders(url: string, env: Env): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (url.includes('rpc.ankr.com') && env.ANKR_WHITELIST_DOMAIN) {
    headers['Referer'] = env.ANKR_WHITELIST_DOMAIN;
    headers['Origin'] = env.ANKR_WHITELIST_DOMAIN;
  }
  return headers;
}

function solanaRpcEndpoints(env: Env): string[] {
  const urls: string[] = [];
  if (env.ANKR_API_KEY) urls.push(`https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`);
  urls.push('https://api.mainnet-beta.solana.com');
  return [...new Set(urls)];
}

/**
 * 顺序回退 JSON-RPC：依次尝试各端点（每个带超时中断），返回第一个有效成功。
 * 正常仅打 1 个端点（Ankr），失败/超时才回退下一个，不放大负载。全部失败才抛错。
 */
async function rpcSequential(
  rpcUrls: string[],
  requests: any[],
  env: Env,
  timeoutMs = 5000,
): Promise<Map<number, any>> {
  let lastErr: unknown;
  for (const url of rpcUrls) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: ankrAwareHeaders(url, env),
        body: JSON.stringify(requests),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as any[];
      if (!Array.isArray(data) || data.length !== requests.length) throw new Error('malformed response');
      const errored = data.find((d) => d?.error);
      if (errored) throw new Error(errored.error?.message || 'RPC error');
      const map = new Map<number, any>();
      data.forEach((d) => map.set(d.id, d));
      return map;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('all RPC endpoints failed');
}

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
 * POST /api/solana-wallet/create
 * Create a Solana server-owned wallet for the authenticated user (Mode 2)
 * 
 * This creates a platform-managed custodial wallet that:
 * - Is owned by your authorization key (server-side control)
 * - Supports automatic gas sponsorship
 * - Enables offline/background transactions
 * - Perfect for Web2 user onboarding
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Request body (optional):
 *   - enableGasSponsorship: boolean (default: true)
 *   - enableSessionSigner: boolean (default: true)
 * 
 * Response:
 *   - 200: { 
 *       address: string, 
 *       walletId: string, 
 *       chainType: 'solana',
 *       features: { gasSponsorship: boolean, sessionSigner: boolean }
 *     }
 *   - 401: Unauthorized
 *   - 500: Internal server error
 */
app.post('/create', async (c) => {
  try {
    const privyAuth = getPrivyServerAuthClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);

    // Get access token from Authorization header
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);

    // Verify the access token
    const claims = await privyAuth.verifyAuthToken(accessToken);
    const privyUserId = claims.userId;

    // Get tradeAccountId from request body (required)
    const body = await c.req.json().catch(() => ({}));
    const tradeAccountId = body.tradeAccountId;

    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId in request body' }, 400);
    }

    console.log('[Solana Wallet] Creating wallet for tradeAccountId:', tradeAccountId, 'privyUser:', privyUserId);

    // 🔒 一个 Privy 用户只能绑定一个 tradeAccountId：已绑定过就不允许换绑到别人的账户
    //（本接口下面会写 solana:wallet:privy-user:*，是归属关系的建立点，必须防止被用来顶替他人绑定）
    const alreadyBound = await resolveOwnedTradeAccountId(c.env, privyUserId, 'solana');
    if (alreadyBound && alreadyBound !== String(tradeAccountId).trim()) {
      console.error('[Solana Wallet] ❌ 拒绝换绑:', { privyUserId, alreadyBound, requested: tradeAccountId });
      return c.json({ error: 'Forbidden', message: '当前登录用户已绑定其他交易账户，无法为该账户创建钱包' }, 403);
    }

    // 🔥 Use tradeAccountId as the unique key (not privyUserId)
    const existingWalletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
    if (existingWalletId) {
      const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${existingWalletId}`);
      
      console.log('[Solana Wallet] TradeAccount already has a Solana wallet:', existingWalletId);
      // 标记热钱包
      if (walletAddress) {
        await c.env.stateStore?.put(`deposit:hot:solana:${walletAddress}`, '1', { expirationTtl: 14400 });
      }

      // 自愈：首次创建时那次 D1 userDepositAddresses 写入若瞬时失败，靠每次访问这里补插一次
      // （onConflictDoNothing 幂等）。否则地址会一直能收款/能发MUSD，但归集链路查无此人。
      if (walletAddress && c.env.D1_SAFEHERON_DATABASE) {
        try {
          const { drizzle } = await import('drizzle-orm/d1');
          const coboSchema = await import('../database/privy-schema');
          const db = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: coboSchema });
          const now = new Date();
          await db.insert(coboSchema.userDepositAddresses).values({
            userId: String(tradeAccountId),
            chainId: 'SOL',
            address: walletAddress,
            walletId: existingWalletId,
            addressIndex: 0,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          }).onConflictDoNothing();
        } catch (dbError: any) {
          console.error('[Solana Wallet] ⚠️ self-heal D1 write failed:', dbError);
        }
      }

      return c.json({
        address: walletAddress,
        walletId: existingWalletId,
        chainType: 'solana',
        tradeAccountId,
        existing: true,
        message: 'TradeAccount already has a Solana wallet'
      });
    }

    // Get Authorization Key ID from environment
    const authKeyId = c.env.SESSION_SIGNER_ID;
    if (!authKeyId) {
      throw new Error('SESSION_SIGNER_ID not configured - cannot create server-owned wallet');
    }

    console.log('[Solana Wallet] Using Authorization Key:', authKeyId);

    // owner=Mullet-Owner + additional_signers=[server-sign] + Solana 转账白名单 policy（单一真源 utils/wallet-policy.ts）
    const wallet = await createServerWalletWithPolicy(privyNode, c.env, 'solana');

    console.log('[Solana Wallet] Successfully created Solana wallet:', wallet.address);
    console.log('[Solana Wallet] Wallet ID:', wallet.id);
    console.log('[Solana Wallet] Owner ID:', wallet.owner_id);

    // Store wallet mapping in KV using tradeAccountId as key
    await c.env.stateStore?.put(`solana:wallet:trade-account:${tradeAccountId}`, wallet.id);
    await c.env.stateStore?.put(`solana:wallet:address:${wallet.id}`, wallet.address);
    await c.env.stateStore?.put(`solana:wallet:owner:${wallet.id}`, tradeAccountId);
    // Also store reverse lookup by address
    await c.env.stateStore?.put(`solana:wallet:by-address:${wallet.address}`, tradeAccountId);
    // Store privy-user -> tradeAccountId mapping for ownership checks
    await c.env.stateStore?.put(`solana:wallet:privy-user:${privyUserId}`, String(tradeAccountId));
    await addMonitoredWallet(c.env, 'solana', wallet.address, String(tradeAccountId));

    // 🔥 同时写入 D1 数据库的 userDepositAddresses 表，供 Java 轮询充值使用
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (d1) {
      try {
        const { drizzle } = await import('drizzle-orm/d1');
        const coboSchema = await import('../database/privy-schema');
        const db = drizzle(d1, { schema: coboSchema });
        
        const now = new Date();
        await db.insert(coboSchema.userDepositAddresses).values({
          userId: String(tradeAccountId),
          chainId: 'SOL',
          address: wallet.address,
          walletId: wallet.id,
          addressIndex: 0,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        });
        console.log('[Solana Wallet] ✅ Saved address to D1 userDepositAddresses table');
      } catch (dbError: any) {
        // D1 写入失败不影响返回，只记录日志
        console.error('[Solana Wallet] ⚠️ Failed to save to D1:', dbError);
      }
    }

    // 标记热钱包（新建钱包，说明用户即将充值）
    await c.env.stateStore?.put(`deposit:hot:solana:${wallet.address}`, '1', { expirationTtl: 14400 });

    // 🔥 记录 Server Wallet 创建事件到 KV（模拟 webhook 事件）
    const eventKey = `server-wallet:created:solana:${Date.now()}`;
    await c.env.stateStore?.put(
      eventKey,
      JSON.stringify({
        type: 'server_wallet.created',
        chain: 'solana',
        chainType: 'solana',
        address: wallet.address,
        walletId: wallet.id,
        ownerId: wallet.owner_id,
        tradeAccountId: tradeAccountId,
        privyUserId: privyUserId,
        mode: 'server-owned (Mode 2)',
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 90 } // 90天保留
    );
    console.log(`[Solana Wallet] ✅ Recorded server wallet creation event: ${eventKey}`);

    return c.json({
      address: wallet.address,
      walletId: wallet.id,
      chainType: 'solana',
      tradeAccountId,
      ownerId: wallet.owner_id,
    });

  } catch (error: any) {
    console.error('[Solana Wallet] Failed to create wallet:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    if (error.message?.includes('already has') || error.message?.includes('already exists')) {
      return c.json({
        error: 'User already has a Solana wallet',
        message: 'Each user can only have one embedded wallet per chain type.',
      }, 400);
    }
    return c.json({
      error: 'Failed to create Solana wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/solana-wallet
 * Get the user's Solana wallet if it exists
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Response:
 *   - 200: { address: string, walletId: string, chainType: 'solana', features: {...} }
 *   - 404: Wallet not found
 *   - 401: Unauthorized
 */
app.get('/', async (c) => {
  try {
    const privy = getPrivyServerAuthClient(c.env);

    // Get access token
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);

    // Verify and get user
    const claims = await privy.verifyAuthToken(accessToken);
    const user = await privy.getUser(claims.userId);

    // Find Solana wallet
    const solanaWallet = user.linkedAccounts?.find(
      (account: any) => account.type === 'wallet' && account.chainType === 'solana'
    ) as any;

    if (!solanaWallet) {
      return c.json({ error: 'Solana wallet not found' }, 404);
    }

    // 查询钱包信息 = App 活跃信号，标记为热钱包
    await c.env.stateStore?.put(`deposit:hot:solana:${solanaWallet.address}`, '1', { expirationTtl: 14400 });

    return c.json({
      address: solanaWallet.address,
      walletId: solanaWallet.walletId || solanaWallet.id,
      chainType: 'solana',
      publicKey: solanaWallet.publicKey,
      info: {
        walletClientId: solanaWallet.walletClientId,
        recoveryMethod: solanaWallet.recoveryMethod,
      }
    });

  } catch (error: any) {
    console.error('[Solana Wallet] Failed to get wallet:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to get Solana wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/solana-wallet/check
 * Check if tradeAccount has a Solana wallet
 * Query param: tradeAccountId
 */
app.get('/check', async (c) => {
  try {
    const privyAuth = getPrivyServerAuthClient(c.env);

    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    // Just verify token is valid
    const claims = await privyAuth.verifyAuthToken(accessToken);

    // Get tradeAccountId from query param
    const tradeAccountId = c.req.query('tradeAccountId');
    if (!tradeAccountId) {
      return c.json({ error: 'Missing tradeAccountId query param' }, 400);
    }

    // Ownership check: verify the tradeAccountId belongs to this Privy user.
    // The mapping is written at wallet creation time.
    const ownedTradeAccountId = await c.env.stateStore?.get(`solana:wallet:privy-user:${claims.userId}`);
    if (ownedTradeAccountId && ownedTradeAccountId !== String(tradeAccountId)) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    // 🔥 Check KV storage using tradeAccountId
    const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
    
    if (walletId) {
      const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${walletId}`);
      // 标记热钱包
      if (walletAddress) {
        await c.env.stateStore?.put(`deposit:hot:solana:${walletAddress}`, '1', { expirationTtl: 14400 });
      }
      return c.json({
        exists: true,
        address: walletAddress,
        walletId: walletId,
        tradeAccountId,
        chain: 'solana',
        chainType: 'solana',
        mode: 'server-owned'
      });
    }

    return c.json({ exists: false, chain: 'solana', tradeAccountId });

  } catch (error: any) {
    console.error('[Solana Wallet] Failed to check wallet:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to check Solana wallet',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * POST /api/solana-wallet/add-session-signer
 * Add a session signer to enable server-side transactions
 * 
 * This enables:
 * - Offline transactions (user doesn't need to be online)
 * - Limit orders, agentic trading
 * - Subscriptions and recurring payments
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Request body:
 *   - permissions: string[] (e.g., ['send_transaction', 'sign_message'])
 *   - expiresAt: string (ISO date) - when the session signer expires
 * 
 * Response:
 *   - 200: { sessionSignerId: string, walletId: string, permissions: string[], expiresAt: string }
 *   - 401: Unauthorized
 *   - 500: Internal server error
 */
app.post('/add-session-signer', async (c) => {
  try {
    const privy = getPrivyServerAuthClient(c.env);

    // Get access token
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privy.verifyAuthToken(accessToken);
    const userId = claims.userId;

    // Parse request body
    const body = await c.req.json();
    const permissions = body.permissions || ['send_transaction'];
    const expiresAt = body.expiresAt || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days default

    // Get user to find Solana wallet
    const user = await privy.getUser(userId);
    const solanaWallet = user.linkedAccounts?.find(
      (account: any) => account.type === 'wallet' && account.chainType === 'solana'
    ) as any;

    if (!solanaWallet) {
      return c.json({ error: 'Solana wallet not found. Create a wallet first.' }, 404);
    }

    console.log('[Solana Wallet] Adding session signer to wallet:', solanaWallet.address);
    console.log('[Solana Wallet] Permissions:', permissions);
    console.log('[Solana Wallet] Expires at:', expiresAt);

    // Note: The actual session signer creation requires calling Privy's API
    // This is a placeholder for the implementation
    // Refer to: https://docs.privy.io/wallets/using-wallets/session-signers/add-session-signers

    return c.json({
      message: 'Session signer endpoint - implementation pending',
      walletId: solanaWallet.walletId || solanaWallet.id,
      walletAddress: solanaWallet.address,
      requestedPermissions: permissions,
      requestedExpiresAt: expiresAt,
      note: 'This endpoint requires additional Privy API configuration. See docs: https://docs.privy.io/wallets/using-wallets/session-signers/add-session-signers'
    });

  } catch (error: any) {
    console.error('[Solana Wallet] Failed to add session signer:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to add session signer',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * POST /api/solana-wallet/send-transaction
 * Send a transaction on behalf of the user (server-side with gas sponsorship)
 * 
 * This endpoint demonstrates:
 * - Server-side transaction signing
 * - Automatic gas sponsorship
 * - Offline transaction execution
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Request body:
 *   - transaction: string (base64 encoded Solana transaction)
 *   - sponsor: boolean (default: true)
 * 
 * Response:
 *   - 200: { signature: string, status: string }
 *   - 401: Unauthorized
 *   - 500: Internal server error
 */
app.post('/send-transaction', async (c) => {
  try {
    const privy = getPrivyServerAuthClient(c.env);

    // Get access token
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privy.verifyAuthToken(accessToken);

    // Parse request body
    const body = await c.req.json();
    const transaction = body.transaction;
    const sponsor = body.sponsor !== false; // default true

    if (!transaction) {
      return c.json({ error: 'Transaction is required' }, 400);
    }

    console.log('[Solana Wallet] Sending transaction for user:', claims.userId);
    console.log('[Solana Wallet] Gas sponsorship:', sponsor);

    // Note: This requires proper Privy API integration
    // The transaction should be sent using Privy's server-side SDK with gas sponsorship enabled
    // Refer to: https://docs.privy.io/wallets/gas-and-asset-management/gas/setup

    return c.json({
      message: 'Transaction sending endpoint - implementation pending',
      userId: claims.userId,
      sponsor,
      note: 'This endpoint requires Privy REST API or SDK integration. See docs: https://docs.privy.io/wallets/using-wallets/solana/send-a-transaction'
    });

  } catch (error: any) {
    console.error('[Solana Wallet] Failed to send transaction:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to send transaction',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * POST /api/solana-wallet/deposit
 * 入金 (Deposit) - 丝滑充值体验
 * 
 * 支持多种入金方式:
 * 1. 跨链桥接 (Bridge) - 从 ETH/BSC/Polygon 等链转入 Solana
 * 2. 链上转账 (On-chain) - 直接 SOL/USDC 转入钱包地址
 * 3. 信用卡充值 (On-ramp) - 集成 MoonPay/Transak (未来支持)
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Request body:
 *   - method: 'bridge' | 'onchain' | 'onramp'
 *   - fromChain?: string (for bridge, e.g., 'ethereum', 'polygon')
 *   - token: string (e.g., 'USDC', 'SOL')
 *   - amount: string
 * 
 * Response:
 *   - 200: { 
 *       depositAddress: string,
 *       qrCode?: string,
 *       bridgeQuote?: object,
 *       estimatedTime: string
 *     }
 */
app.post('/deposit', async (c) => {
  try {
    const privy = getPrivyServerAuthClient(c.env);

    // Verify user
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privy.verifyAuthToken(accessToken);
    const userId = claims.userId;

    // Get user's Solana wallet
    const user = await privy.getUser(userId);
    const solanaWallet = user.linkedAccounts?.find(
      (account: any) => account.type === 'wallet' && account.chainType === 'solana'
    ) as any;

    if (!solanaWallet) {
      return c.json({ 
        error: 'Solana wallet not found',
        message: 'Please create a Solana wallet first'
      }, 404);
    }

    // Parse request
    const body = await c.req.json();
    const { method, fromChain, token, amount } = body;

    console.log('[Deposit] User:', userId);
    console.log('[Deposit] Method:', method);
    console.log('[Deposit] Wallet:', solanaWallet.address);

    // Handle different deposit methods
    if (method === 'bridge' && fromChain) {
      // 跨链桥接 - 使用 LiFi/deBridge
      // 这里需要调用你的 LiFi service 获取 quote
      return c.json({
        method: 'bridge',
        depositAddress: solanaWallet.address,
        fromChain,
        toChain: 'solana',
        token,
        amount,
        bridgeService: 'LiFi',
        estimatedTime: '2-5 minutes',
        steps: [
          '1. 用户在源链（如 Ethereum）发起转账',
          '2. LiFi 自动桥接到 Solana',
          '3. 资产到达托管钱包',
          '4. Gas 费自动赞助'
        ],
        note: 'Call /mars/deposit/quote for actual bridge quote from LiFi'
      });
    }

    if (method === 'onchain') {
      // 链上直接转账
      return c.json({
        method: 'onchain',
        depositAddress: solanaWallet.address,
        publicKey: solanaWallet.publicKey,
        chain: 'solana',
        token,
        qrCode: `solana:${solanaWallet.address}?amount=${amount}&token=${token}`,
        estimatedTime: 'instant (1-2 seconds)',
        instructions: [
          '1. 用户扫描 QR 码或复制地址',
          '2. 从任何 Solana 钱包转账',
          '3. 资产立即到达托管钱包'
        ]
      });
    }

    if (method === 'onramp') {
      // 信用卡入金 (未来集成 MoonPay/Transak)
      return c.json({
        method: 'onramp',
        depositAddress: solanaWallet.address,
        providers: ['MoonPay', 'Transak', 'Ramp'],
        estimatedTime: '5-15 minutes',
        note: 'On-ramp integration pending. Requires KYC for fiat purchases.',
        status: 'coming_soon'
      });
    }

    return c.json({ error: 'Invalid deposit method' }, 400);

  } catch (error: any) {
    console.error('[Deposit] Failed:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to process deposit',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * POST /api/solana-wallet/withdraw
 * 出金 (Withdraw) - 快速提现体验
 * 
 * 支持多种出金方式:
 * 1. 跨链桥接 (Bridge) - 桥接到 ETH/BSC/Polygon 等链
 * 2. 链上转账 (On-chain) - 转到外部 Solana 钱包
 * 3. 提现到银行 (Off-ramp) - 卖出为法币 (未来支持)
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Request body:
 *   - method: 'bridge' | 'onchain' | 'offramp'
 *   - toChain?: string (for bridge)
 *   - toAddress: string
 *   - token: string
 *   - amount: string
 * 
 * Response:
 *   - 200: { 
 *       txHash: string,
 *       status: 'pending' | 'completed',
 *       estimatedTime: string,
 *       gasSponsored: boolean
 *     }
 */
app.post('/withdraw', async (c) => {
  try {
    const privy = getPrivyServerAuthClient(c.env);

    // Verify user
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }

    const accessToken = authHeader.substring(7);
    const claims = await privy.verifyAuthToken(accessToken);
    const userId = claims.userId;

    // Get user's Solana wallet
    const user = await privy.getUser(userId);
    const solanaWallet = user.linkedAccounts?.find(
      (account: any) => account.type === 'wallet' && account.chainType === 'solana'
    ) as any;

    if (!solanaWallet) {
      return c.json({ 
        error: 'Solana wallet not found',
        message: 'Please create a Solana wallet first'
      }, 404);
    }

    // Parse request
    const body = await c.req.json();
    const { method, toChain, toAddress, token, amount } = body;

    if (!toAddress || !token || !amount) {
      return c.json({ error: 'Missing required fields: toAddress, token, amount' }, 400);
    }

    console.log('[Withdraw] User:', userId);
    console.log('[Withdraw] Method:', method);
    console.log('[Withdraw] From wallet:', solanaWallet.address);
    console.log('[Withdraw] To address:', toAddress);

    // Handle different withdraw methods
    if (method === 'bridge' && toChain) {
      // 跨链桥接出金
      return c.json({
        method: 'bridge',
        fromAddress: solanaWallet.address,
        toAddress,
        fromChain: 'solana',
        toChain,
        token,
        amount,
        bridgeService: 'LiFi',
        gasSponsored: true,
        estimatedTime: '2-5 minutes',
        status: 'pending',
        steps: [
          '1. 服务端发起 Solana 交易（Gas 赞助）',
          '2. LiFi 自动桥接到目标链',
          '3. 资产到达目标地址',
          '4. 用户无需支付任何费用'
        ],
        note: 'Call /mars/withdraw/execute for actual bridge execution'
      });
    }

    if (method === 'onchain') {
      // Solana 链上直接转账
      return c.json({
        method: 'onchain',
        fromAddress: solanaWallet.address,
        toAddress,
        chain: 'solana',
        token,
        amount,
        gasSponsored: true,
        estimatedTime: 'instant (1-2 seconds)',
        status: 'pending',
        steps: [
          '1. 服务端构建 Solana 转账交易',
          '2. 使用 Session Signer 签名',
          '3. Gas 费由平台赞助',
          '4. 交易提交到 Solana 网络'
        ],
        note: 'Use Privy REST API to send sponsored transaction'
      });
    }

    if (method === 'offramp') {
      // 提现到银行账户 (未来支持)
      return c.json({
        method: 'offramp',
        fromAddress: solanaWallet.address,
        token,
        amount,
        providers: ['MoonPay', 'Transak', 'Ramp'],
        estimatedTime: '1-3 business days',
        note: 'Off-ramp integration pending. Requires KYC for fiat withdrawals.',
        status: 'coming_soon'
      });
    }

    return c.json({ error: 'Invalid withdraw method' }, 400);

  } catch (error: any) {
    console.error('[Withdraw] Failed:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to process withdrawal',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/solana-wallet/balance
 * 查询钱包余额
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Query params:
 *   - address: string (optional, defaults to user's wallet)
 * 
 * Response:
 *   - 200: { 
 *       address: string,
 *       balances: { token: string, amount: string, usdValue: number }[]
 *     }
 */
app.get('/balance', async (c) => {
  try {
    // 支持查询指定地址（公开链上数据，无需认证），或者用户自己的钱包（需要认证）
    let walletAddress = c.req.query('address');

    if (!walletAddress) {
      // No explicit address — require Bearer token to look up user's own wallet
      const privy = getPrivyServerAuthClient(c.env);
      const authHeader = c.req.header('Authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return c.json({ error: 'Missing or invalid authorization header' }, 401);
      }

      const accessToken = authHeader.substring(7);
      const claims = await privy.verifyAuthToken(accessToken);

      // Get user's Solana wallet
      const user = await privy.getUser(claims.userId);
      const solanaWallet = user.linkedAccounts?.find(
        (account: any) => account.type === 'wallet' && account.chainType === 'solana'
      ) as any;

      if (!solanaWallet) {
        return c.json({ 
          error: 'Solana wallet not found',
          message: 'Please create a Solana wallet first'
        }, 404);
      }
      walletAddress = solanaWallet.address;
    }

    if (!walletAddress) {
      return c.json({ error: 'Wallet address is required' }, 400);
    }

    // 查余额 = App 活跃信号，标记为热钱包（4 小时内入金扫描 cron 优先扫描）
    await c.env.stateStore?.put(`deposit:hot:solana:${walletAddress}`, '1', { expirationTtl: 14400 });

    // ⚡ 缓存（存 {payload, ts}，TTL 120s）：
    //   - 新鲜命中(<5s)：直接返回，吸收前端高频轮询。
    //   - RPC 失败时：降级返回陈旧值(≤120s)，杜绝 500 级联（失败不缓存会导致持续冷打→雪崩）。
    const cacheKey = `bal:v2:${walletAddress}`;
    let cachedObj: any = null;
    const cachedRaw = await c.env.stateStore?.get(cacheKey).catch(() => null);
    if (cachedRaw) { try { cachedObj = JSON.parse(cachedRaw); } catch { /* 损坏忽略 */ } }
    const nowMs = Date.now();
    if (cachedObj?.ts && nowMs - cachedObj.ts < 12000 && cachedObj.payload) {
      return c.json(cachedObj.payload);
    }

    // RPC 端点（顺序回退，不并行轰炸）
    const rpcUrls = solanaRpcEndpoints(c.env);

    // Mint 地址 (Solana mainnet)
    const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
    const TOKEN_DECIMALS = 6;

    // ⚡ 性能/稳定性：本地推导 USDC/USDT 的 ATA，单次 getMultipleAccounts 一把查
    //（钱包系统账户 → SOL lamports；两个 ATA → token 余额）。
    // 取代旧的 getBalance + 2×getTokenAccountsByOwner —— 后者是重查询，Ankr 上慢且易抖、触发重试再叠延迟。
    const { PublicKey } = await import('@solana/web3.js');
    const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
    const ownerPk = new PublicKey(walletAddress);
    const usdcAta = getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), ownerPk, true).toBase58();
    const usdtAta = getAssociatedTokenAddressSync(new PublicKey(USDT_MINT), ownerPk, true).toBase58();

    const rpcRequests = [
      { jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [[walletAddress, usdcAta, usdtAta], { encoding: 'jsonParsed' }] },
    ];

    // 顺序回退 RPC + SOL 价格（Jupiter，KV 缓存）并发；RPC 全失败则降级返回陈旧缓存
    let rpcResult: [Map<number, any>, number];
    try {
      rpcResult = await Promise.all([
        rpcSequential(rpcUrls, rpcRequests, c.env),
        getSolPriceUsd(c.env),
      ]);
    } catch (rpcErr: any) {
      if (cachedObj?.payload) {
        console.warn(`[Balance] RPC 失败，返回陈旧缓存 ${walletAddress}: ${rpcErr?.message}`);
        return c.json({ ...cachedObj.payload, data: { ...cachedObj.payload.data, stale: true } });
      }
      throw rpcErr;
    }
    const [batchMap, solPrice] = rpcResult;

    const accounts = batchMap.get(1)?.result?.value ?? [];
    const tokenAmount = (acc: any): string => acc?.data?.parsed?.info?.tokenAmount?.amount ?? '0';

    // SOL（钱包系统账户的 lamports）
    const solLamports: number = accounts[0]?.lamports ?? 0;
    const solAmount = solLamports / 1e9;
    const solFormatted = solAmount.toFixed(9);
    const solUsdValue = parseFloat((solAmount * solPrice).toFixed(2));

    // USDC / USDT（ATA 不存在则为 0）
    const usdcAmount = Number(tokenAmount(accounts[1])) / Math.pow(10, TOKEN_DECIMALS);
    const usdcFormatted = usdcAmount.toFixed(TOKEN_DECIMALS);
    const usdtAmount = Number(tokenAmount(accounts[2])) / Math.pow(10, TOKEN_DECIMALS);
    const usdtFormatted = usdtAmount.toFixed(TOKEN_DECIMALS);

    // 总 USD 估值：只计 supportedTokens（USDC + USDT），SOL 为 gas 代币不计入
    const totalUsdValue = parseFloat((usdcAmount + usdtAmount).toFixed(2));

    console.log(`[Balance] Address: ${walletAddress}, SOL: ${solFormatted} ($${solUsdValue}), USDC: ${usdcFormatted}, USDT: ${usdtFormatted}, total: $${totalUsdValue}`);

    const insufficientBalance = totalUsdValue < 10;

    // balances 只返回 supportedTokens（与 GET /api/deposit/supportedTokens SOL 链一致）
    // SOL 为原生 gas 代币，不在入金支持列表内，单独以 gasBalance 字段返回
    const MIN_AMOUNTS: Record<string, string> = {
      USDC: '10',
      USDT: '10',
    };

    const payload = {
      success: true,
      data: {
        address: walletAddress,
        solPrice,
        totalUsdValue,
        insufficientBalance,
        ...(insufficientBalance ? { insufficientBalanceMessage: `当前余额 $${totalUsdValue} 不足最低出金要求 $10` } : {}),
        // gas 代币余额（独立字段，仅供 Gas 不足提示使用）
        gasBalance: { token: 'SOL', amount: solFormatted, usdValue: solUsdValue },
        balances: [
          { symbol: 'USDC', usdValue: parseFloat(usdcAmount.toFixed(2)), amount: usdcFormatted, minAmount: MIN_AMOUNTS.USDC },
          { symbol: 'USDT', usdValue: parseFloat(usdtAmount.toFixed(2)), amount: usdtFormatted, minAmount: MIN_AMOUNTS.USDT },
        ],
      },
    };
    // 写入缓存 {payload, ts}，TTL 120s（best-effort，不阻断响应）。
    // 新鲜窗口 5s 由 ts 控制；保留到 120s 供 RPC 失败时降级兜底。
    c.executionCtx?.waitUntil?.(
      (c.env.stateStore?.put(cacheKey, JSON.stringify({ payload, ts: nowMs }), { expirationTtl: 120 }) ?? Promise.resolve()).catch(() => {})
    );
    return c.json(payload);

  } catch (error: any) {
    console.error('[Balance] Failed:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      error: 'Failed to get balance',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * GET /api/solana-wallet/internal/get
 * Internal API for Java backend to get Solana wallet address by tradeAccountId
 * Uses API key authentication (no Privy token needed)
 * 
 * Query params:
 *   - tradeAccountId: string (required)
 * 
 * Headers:
 *   - X-API-Key: Internal API key
 */
app.get('/internal/get', async (c) => {
  try {
    // Verify internal API key
    const apiKey = c.req.header('X-API-Key');
    const expectedApiKey = c.env.INTERNAL_API_KEY || c.env.TRADE_SERVICE_API_KEY;
    
    if (!apiKey || apiKey !== expectedApiKey) {
      console.error('[Solana Wallet Internal] Invalid API key');
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }

    const tradeAccountId = c.req.query('tradeAccountId');
    if (!tradeAccountId) {
      return c.json({ success: false, error: 'Missing tradeAccountId' }, 400);
    }

    console.log('[Solana Wallet Internal] Getting wallet for tradeAccountId:', tradeAccountId);

    // Check KV storage
    const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
    
    if (walletId) {
      const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${walletId}`);
      console.log('[Solana Wallet Internal] Found wallet:', walletAddress);
      
      return c.json({
        success: true,
        exists: true,
        address: walletAddress,
        walletId: walletId,
        tradeAccountId,
        chainType: 'solana',
      });
    }

    console.log('[Solana Wallet Internal] No wallet found for tradeAccountId:', tradeAccountId);
    return c.json({
      success: true,
      exists: false,
      tradeAccountId,
      message: 'No wallet found for this tradeAccountId. Frontend must create wallet first.'
    });

  } catch (error: any) {
    console.error('[Solana Wallet Internal] Error:', error);
    return c.json({
      success: false,
      error: 'Failed to get wallet',
      message: error.message,
    }, 500);
  }
});

/**
 * POST /api/solana-wallet/transfer
 * Transfer USDC/USDT from server wallet to external address
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Request body:
 *   - tradeAccountId: string (required)
 *   - toAddress: string (required) - destination Solana address
 *   - token: string (required) - 'USDC' or 'USDT'
 *   - amount: string (required) - amount in smallest units (6 decimals)
 * 
 * Response:
 *   - 200: { success: true, txHash: string }
 */
app.post('/transfer', async (c) => {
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
    const { tradeAccountId, toAddress, token, amount, verifyCode, walletSignature, withdrawMessage } = body;

    if (!tradeAccountId || !toAddress || !token || !amount) {
      return c.json({ error: 'Missing required fields: tradeAccountId, toAddress, token, amount' }, 400);
    }

    // 🔒 归属校验：body 里的 tradeAccountId 必须属于当前登录的 Privy 用户。
    // 必须在任何 KV 钱包查找 / 余额冻结 / 签名之前完成，否则任何已登录用户都能花别人的钱。
    const ownership = await assertOwnsTradeAccount(c.env, claims.userId, tradeAccountId, 'solana');
    if (!ownership.ok) {
      console.error('[Solana Transfer] ❌ 归属校验失败:', {
        privyUserId: claims.userId, claimedTradeAccountId: tradeAccountId, status: ownership.status,
      });
      return c.json({ success: false, error: ownership.msg }, ownership.status);
    }

    // 💵 出金最低额校验（SOL 链，稳定币按 1:1 视作 USD）
    const { getMinWithdrawUsd, calcServiceFee } = await import('../config/payment-limits');
    const amountNum = parseFloat(amount);
    if (!(amountNum > 0)) {
      return c.json({ success: false, error: '出金金额无效' }, 400);
    }
    const minWithdrawUsd = getMinWithdrawUsd('SOL');
    if (amountNum < minWithdrawUsd) {
      return c.json({ success: false, error: `出金金额低于最低限额 ${minWithdrawUsd} ${token}` }, 400);
    }

    // 🔒 出金安全验证：必须提供 verifyCode（OTP 令牌），且该令牌必须是为本账户签发的。
    //
    // SECURITY: walletSignature 不再被接受为「唯一」的二次验证。
    // verifySolanaWithdrawSignature(toAddress, ...) 验的是 **目标地址** 的签名 —— 目标地址由攻击者
    // 自选自签，能签出来只证明「我控制我自己填的收款地址」，对「有权动这笔钱」零证明力。
    // 而真正应该签名的源钱包是 Privy Mode 2 服务端托管钱包（私钥由平台 authorization key 持有，
    // 用户拿不到），因此不存在「用户可产出的源钱包签名」，把源地址传进去只会让该路径永远失败。
    // 结论：改为强制 OTP（且下面绑定 userId），walletSignature 仅作为附加审计校验，不计作因子。
    if (!verifyCode) {
      return c.json({ success: false, error: '出金需要安全验证：请提供 verifyCode（OTP 令牌）；walletSignature 已不再作为独立的二次验证手段' }, 401);
    }
    {
      const { drizzle } = await import('drizzle-orm/d1');
      const { validateVerifyCode } = await import('./verify-routes');
      const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
      const tokenCheck = await validateVerifyCode(verifyCode, db);
      // 令牌必须属于本账户，否则攻击者可用自己账号验一次，再冒充他人 tradeAccountId 出金
      if (!tokenCheck.valid || tokenCheck.userId !== String(tradeAccountId)) {
        return c.json({ success: false, error: '安全验证令牌无效或已过期，请重新验证' }, 401);
      }
    }
    if (walletSignature) {
      // 附加校验（非独立因子）：传了 walletSignature 就必须配 withdrawMessage 且能验通，
      // 防止前端传垃圾数据蒙混过关。见上方 SECURITY 说明。
      if (!withdrawMessage) {
        return c.json({ success: false, error: '使用 walletSignature 时必须同时传入 withdrawMessage（从 /api/verify/withdraw-message 获取）' }, 400);
      }
      const { verifySolanaWithdrawSignature } = await import('./verify-routes');
      const sigError = await verifySolanaWithdrawSignature(toAddress, withdrawMessage, walletSignature);
      if (sigError) {
        return c.json({ success: false, error: `钱包签名验证失败：${sigError}` }, 401);
      }
    }

    console.log('[Solana Transfer] Starting transfer:', {
      tradeAccountId,
      toAddress,
      token,
      amount,
      privyUserId: claims.userId,
    });

    // Get wallet ID from KV
    const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
    if (!walletId) {
      return c.json({ error: 'Server wallet not found for this account' }, 404);
    }

    const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${walletId}`);
    console.log('[Solana Transfer] Found wallet:', walletAddress, 'ID:', walletId);

    // Token mint addresses (Solana mainnet)
    const TOKEN_MINTS: Record<string, string> = {
      'USDC': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      'USDT': 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    };
    // SPL token decimal places (USDC and USDT both use 6)
    const TOKEN_DECIMALS_MAP: Record<string, number> = {
      'USDC': 6,
      'USDT': 6,
    };

    const mintAddress = TOKEN_MINTS[token];
    if (!mintAddress) {
      return c.json({ error: `Unsupported token: ${token}` }, 400);
    }

    // Import Solana dependencies
    const { 
      PublicKey, 
      VersionedTransaction, 
      TransactionMessage,
      TransactionInstruction,
    } = await import('@solana/web3.js');
    const {
      getAssociatedTokenAddressSync,
      createTransferInstruction,
      createAssociatedTokenAccountIdempotentInstruction,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    } = await import('@solana/spl-token');

    const walletPubkey = new PublicKey(walletAddress!);
    const destinationPubkey = new PublicKey(toAddress);
    const mintPubkey = new PublicKey(mintAddress);

    // Get associated token accounts
    const sourceATA = getAssociatedTokenAddressSync(mintPubkey, walletPubkey);
    const destinationATA = getAssociatedTokenAddressSync(mintPubkey, destinationPubkey);

    console.log('[Solana Transfer] ATAs:', {
      source: sourceATA.toBase58(),
      destination: destinationATA.toBase58(),
    });

    // Build instructions
    const instructions: TransactionInstruction[] = [];

    // 无条件预置幂等创建指令（源+目标 ATA），不再靠 RPC existence-check 决定要不要创建——
    // 多节点网关下读到的存在性可能跟广播节点看到的状态不一致（TOCTOU 竞态），
    // idempotent 指令已存在时是 no-op。
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        walletPubkey, // payer
        sourceATA,
        walletPubkey,
        mintPubkey,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        walletPubkey,
        destinationATA,
        destinationPubkey,
        mintPubkey,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );

    // Add transfer instruction
    // amount is a human-readable decimal (e.g. "0.5"), must be converted to
    // the token's smallest unit before passing to createTransferInstruction.
    //
    // 💸 服务费 0.01%：从到账额扣除——链上转 (amount − fee) 给收款人，账面扣全额 amount，
    //    差额（fee）留在出金热钱包（即源钱包）。
    const tokenDecimals = TOKEN_DECIMALS_MAP[token] ?? 6;
    const serviceFee = calcServiceFee(amountNum);
    const netAmount = amountNum - serviceFee;
    const amountInSmallestUnit = BigInt(Math.round(amountNum * 10 ** tokenDecimals));      // 用户支出全额（账面）
    const netAmountInSmallestUnit = BigInt(Math.round(netAmount * 10 ** tokenDecimals));   // 链上到账额（扣费后）

    console.log('[Solana Transfer] Service fee:', { amount: amountNum, serviceFee, netAmount });

    instructions.push(
      createTransferInstruction(
        sourceATA,                 // source
        destinationATA,            // destination
        walletPubkey,              // owner
        netAmountInSmallestUnit    // 收款人到账额 = amount − serviceFee
      )
    );

    // Get recent blockhash - use dummy value, Privy will fill it
    const recentBlockhash = '11111111111111111111111111111111';

    // Build transaction
    const message = new TransactionMessage({
      payerKey: walletPubkey,
      instructions,
      recentBlockhash,
    });

    const transaction = new VersionedTransaction(message.compileToV0Message());

    console.log('[Solana Transfer] Sending transaction via Privy...');

    // Get authorization context for server-owned wallet
    const authContext = {
      authorization_private_keys: [
        c.env.SESSION_SIGNER_PRIVATE_KEY?.startsWith('wallet-auth:')
          ? c.env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
          : c.env.SESSION_SIGNER_PRIVATE_KEY || '',
      ],
    };

    // Send transaction via Privy with gas sponsorship
    const result = await privyNode.wallets().solana().signAndSendTransaction(
      walletId,
      {
        caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', // Mainnet
        transaction: Buffer.from(transaction.serialize()).toString('base64'),
        authorization_context: authContext,
        sponsor: true, // 🔥 Enable gas sponsorship
      }
    );

    console.log('[Solana Transfer] ✅ Transaction sent:', result.hash);

    // 🔥 补充：记录 withdrawal_completed 事件到 ledger，并插入 withdrawals 表
    try {
      const { drizzle } = await import('drizzle-orm/d1');
      const { deductFrozenBalance } = await import('../services/ledger');
      const { withdrawals: withdrawalsTable } = await import('../database/privy-schema');
      const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

      // 生成 withdrawalId（与前端记录保持一致）
      const withdrawalId = `sol_direct_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      // amountInSmallestUnit is already calculated above (BigInt)
      const amountMinUnits = amountInSmallestUnit.toString();

      await deductFrozenBalance({
        userId: String(tradeAccountId),
        tokenId: `SOL_${token}`, // e.g. 'SOL_USDC', 'SOL_USDT'
        amount: amountMinUnits,
        chainId: 'SOL',
        withdrawalId,
        txHash: result.hash,
        db,
      });

      // 插入 withdrawals 表，保证 fund-flow history join 能查到出金地址和状态
      await db.insert(withdrawalsTable).values({
        withdrawId: withdrawalId,
        userId: String(tradeAccountId),
        walletId: walletId!,
        chainId: 'SOL',
        tokenId: `SOL_${token}`,
        fromAddress: walletAddress!,
        toAddress,
        amount: amountMinUnits,
        txHash: result.hash,
        status: 'completed',
        tradeAccountId: String(tradeAccountId),
        createdAt: new Date(),
        updatedAt: new Date(),
        completedAt: new Date(),
      });

      console.log('[Solana Transfer] ✅ Ledger + withdrawals recorded:', withdrawalId);
    } catch (ledgerError: any) {
      // 不阻断主流程，仅记录错误
      console.error('[Solana Transfer] ❌ Failed to record ledger/withdrawals:', ledgerError);
    }

    return c.json({
      success: true,
      txHash: result.hash,
      explorerUrl: `https://solscan.io/tx/${result.hash}`,
    });

  } catch (error: any) {
    console.error('[Solana Transfer] ❌ Error:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      success: false,
      error: 'Transfer failed',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

/**
 * POST /api/solana-wallet/memo
 * 发送 Memo 上链交易
 * 
 * Java 侧（mpx-trade）调用此接口将业务数据作为 Memo 上链
 * 使用 Solana Memo Program: MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr
 * 
 * 流程：
 * 1. 通过 tradeAccountId 查找对应的 Privy 钱包
 * 2. 构造 Memo 指令（数据作为指令 data）
 * 3. Privy 签名并发送交易（支持 Gas 赞助）
 * 
 * Request body:
 *   - tradeAccountId: number (用于查找 Privy 钱包)
 *   - memo: string (要上链的业务数据 JSON)
 *   - type?: string (业务类型，用于日志标识)
 *   - correlation?: string (关联信息，用于追踪)
 * 
 * Response:
 *   - 200: { success: true, signature: string, walletAddress: string }
 *   - 404: Wallet not found
 *   - 500: Transaction failed
 */
app.post('/memo', async (c) => {
  try {
    const privyNode = getPrivyNodeClient(c.env);

    // Parse request body
    const body = await c.req.json();
    const { tradeAccountId, memo, type, correlation } = body;

    if (!tradeAccountId || !memo) {
      return c.json({
        success: false,
        error: 'Missing required fields: tradeAccountId, memo'
      }, 400);
    }

    // 🔒 鉴权：此前本接口完全不读 Authorization —— 任何人都能拿任意 tradeAccountId 让托管钱包签名上链。
    // 两条合法调用路径：
    //  1) 内部服务（Java trade-solana，见 mpx-trade/.../CfWorkersApiServiceImpl.java 用
    //     Authorization: Bearer <mullet.backend.api-key> 调本接口）→ 服务密钥放行；
    //  2) 前端用户带 Privy token → 必须通过归属校验，只能给自己的账户上链 memo。
    if (!(await isInternalServiceCall(c))) {
      const authHeader = c.req.header('Authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return c.json({ success: false, error: 'Missing or invalid authorization header' }, 401);
      }
      const privyAuth = getPrivyServerAuthClient(c.env);
      let memoClaims: { userId: string };
      try {
        memoClaims = await privyAuth.verifyAuthToken(authHeader.substring(7));
      } catch {
        return c.json({ success: false, error: 'Invalid or expired token' }, 401);
      }
      const ownership = await assertOwnsTradeAccount(c.env, memoClaims.userId, tradeAccountId, 'solana');
      if (!ownership.ok) {
        console.error('[Solana Memo] ❌ 归属校验失败:', {
          privyUserId: memoClaims.userId, claimedTradeAccountId: tradeAccountId, status: ownership.status,
        });
        return c.json({ success: false, error: ownership.msg }, ownership.status);
      }
    }

    console.log('[Solana Memo] Starting memo upload:', {
      tradeAccountId,
      type: type || 'unknown',
      memoLength: memo.length,
    });

    // Get wallet ID from KV by tradeAccountId
    const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
    if (!walletId) {
      console.error('[Solana Memo] Wallet not found for tradeAccountId:', tradeAccountId);
      return c.json({
        success: false,
        error: `Server wallet not found for tradeAccountId: ${tradeAccountId}`
      }, 404);
    }

    const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${walletId}`);
    if (!walletAddress) {
      console.error('[Solana Memo] Wallet address not found for walletId:', walletId);
      return c.json({
        success: false,
        error: 'Wallet address not found'
      }, 404);
    }

    console.log('[Solana Memo] Found wallet:', walletAddress, 'ID:', walletId);

    // Import Solana dependencies
    const { 
      PublicKey, 
      VersionedTransaction, 
      TransactionMessage,
      TransactionInstruction,
    } = await import('@solana/web3.js');

    // Solana Memo Program ID
    const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    const walletPubkey = new PublicKey(walletAddress);

    // Build Memo instruction
    // Memo program accepts UTF-8 encoded data as instruction data
    const memoInstruction = new TransactionInstruction({
      keys: [
        {
          pubkey: walletPubkey,
          isSigner: true,
          isWritable: false,
        }
      ],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(memo, 'utf-8'),
    });

    console.log('[Solana Memo] Memo instruction created, data length:', memoInstruction.data.length);

    // Check memo size (Solana memo has 566 byte limit)
    if (memoInstruction.data.length > 566) {
      console.error('[Solana Memo] Memo too large:', memoInstruction.data.length, 'bytes');
      return c.json({
        success: false,
        error: `Memo too large: ${memoInstruction.data.length} bytes (max 566 bytes)`
      }, 400);
    }

    // Get recent blockhash - use dummy value, Privy will fill it
    const recentBlockhash = '11111111111111111111111111111111';

    // Build transaction message
    const message = new TransactionMessage({
      payerKey: walletPubkey,
      instructions: [memoInstruction],
      recentBlockhash,
    });

    const transaction = new VersionedTransaction(message.compileToV0Message());

    console.log('[Solana Memo] Transaction built, sending via Privy...');

    // Get authorization context for server-owned wallet
    const authContext = {
      authorization_private_keys: [
        c.env.SESSION_SIGNER_PRIVATE_KEY?.startsWith('wallet-auth:')
          ? c.env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
          : c.env.SESSION_SIGNER_PRIVATE_KEY || '',
      ],
    };

    // Send transaction via Privy with gas sponsorship
    const result = await privyNode.wallets().solana().signAndSendTransaction(
      walletId,
      {
        caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', // Solana Mainnet
        transaction: Buffer.from(transaction.serialize()).toString('base64'),
        authorization_context: authContext,
        sponsor: true, // 🔥 Enable gas sponsorship
      }
    );

    console.log('[Solana Memo] ✅ Memo transaction sent:', result.hash);

    return c.json({
      success: true,
      signature: result.hash,
      walletAddress: walletAddress,
      explorerUrl: `https://solscan.io/tx/${result.hash}`,
    });

  } catch (error: any) {
    console.error('[Solana Memo] ❌ Error:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({
      success: false,
      error: 'Memo transaction failed',
      message: error.message || 'Unknown error',
    }, 500);
  }
});

export default app;
