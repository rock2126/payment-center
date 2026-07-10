import { Hono } from 'hono';
import { PrivyClient as PrivyServerClient } from '@privy-io/server-auth';
import { PrivyClient, type AuthorizationContext } from '@privy-io/node';
import type { Env } from '../index';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';

const app = new Hono<{ Bindings: Env }>();

// Helper functions for base64 conversion
function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

// Initialize Privy server clients
function getPrivyServerClient(env: Env) {
  return new PrivyServerClient(
    env.PRIVY_APP_ID || '',
    env.PRIVY_APP_SECRET || ''
  );
}

function getPrivyNodeClient(env: Env) {
  // Initialize Privy Node SDK client
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

function getAuthorizationContext(env: Env): AuthorizationContext {
  // Get authorization context for Session Signer
  if (!env.SESSION_SIGNER_PRIVATE_KEY) {
    throw new Error('SESSION_SIGNER_PRIVATE_KEY not configured');
  }
  
  console.log('[PrivyClient] Creating authorization context with Session Signer key');
  console.log('[PrivyClient] Key format check:', {
    hasWalletAuthPrefix: env.SESSION_SIGNER_PRIVATE_KEY.startsWith('wallet-auth:'),
    keyLength: env.SESSION_SIGNER_PRIVATE_KEY.length,
  });
  
  // Remove 'wallet-auth:' prefix if present, as the SDK expects just the base64 key
  const privateKey = env.SESSION_SIGNER_PRIVATE_KEY.startsWith('wallet-auth:')
    ? env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
    : env.SESSION_SIGNER_PRIVATE_KEY;
  
  return {
    authorization_private_keys: [privateKey],
  };
}

/**
 * Sign a TRON transaction on behalf of the user
 * 
 * This endpoint is required because TRON is a Tier 2 chain in Privy,
 * which means raw_sign must be called from the server-side with the app secret.
 * 
 * POST /api/tron-transaction/sign
 * Body: {
 *   walletId: string,
 *   transactionHash: string,  // The transaction ID to sign
 *   publicKey: string
 * }
 */
app.post('/sign', async (c) => {
  try {
    const privyServer = getPrivyServerClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);
    const { walletId, transactionHash, publicKey } = await c.req.json();

    // Validate inputs (publicKey is optional, not used by Privy rawSign)
    if (!walletId || !transactionHash) {
      return c.json({ 
        error: 'Missing required fields: walletId, transactionHash' 
      }, 400);
    }

    // Get user's access token from Authorization header
    const authHeader = c.req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return c.json({ 
        error: 'Missing or invalid Authorization header' 
      }, 401);
    }
    const userAccessToken = authHeader.substring(7); // Remove 'Bearer ' prefix

    console.log('[TronTransaction] Signing transaction:', {
      walletId,
      transactionHash: transactionHash.substring(0, 20) + '...',
      publicKey: publicKey ? publicKey.substring(0, 20) + '...' : 'not provided',
      hasAccessToken: !!userAccessToken
    });

    // Verify user's access token first
    const claims = await privyServer.verifyAuthToken(userAccessToken);
    console.log('[TronTransaction] User verified:', claims.userId);
    
    // Get authorization context for Session Signer
    const authContext = getAuthorizationContext(c.env);
    
    // Prepare the transaction hash in the format Privy expects
    const rawTxHex = transactionHash.startsWith('0x') ? transactionHash : `0x${transactionHash}`;
    
    console.log('[TronTransaction] Signing with Privy Node SDK (Session Signer)...');
    
    // Use Privy Node SDK with Session Signer
    // Pass authorization_context to rawSign method
    const signResponse = await privyNode.wallets().rawSign(
      walletId,
      {
        authorization_context: authContext,
        params: {
          hash: rawTxHex,
        },
      }
    );

    const signature = signResponse.signature; // '0x...' 64-byte ECDSA signature
    
    console.log('[TronTransaction] Transaction signed successfully:', signature.substring(0, 20) + '...');
    
    // Note: Frontend will test recovery IDs (1b/1c) to find the correct one
    // We return the raw 64-byte signature without recovery ID

    return c.json({
      signature,
      success: true
    });

  } catch (error) {
    console.error('[TronTransaction] Sign error:', error);
    return c.json({ 
      error: 'Internal server error', 
      message: error instanceof Error ? error.message : String(error)
    }, 500);
  }
});

/**
 * Broadcast a signed TRON transaction
 * 
 * POST /api/tron-transaction/broadcast
 * Body: {
 *   signedTransaction: string  // The signed transaction JSON
 * }
 */
app.post('/broadcast', async (c) => {
  // Require ADMIN_API_KEY to prevent unauthenticated transaction relay
  const requiredKey = c.env.ADMIN_API_KEY;
  if (!requiredKey) {
    return c.json({ error: 'Service unavailable (ADMIN_API_KEY not configured)' }, 503);
  }
  const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const ok = timingSafeEqualStr(provided, requiredKey);
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
    provided, ok ? 'allow' : 'deny',
  );
  if (!ok) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  try {
    const { signedTransaction } = await c.req.json();

    if (!signedTransaction) {
      return c.json({ error: 'Missing signedTransaction' }, 400);
    }

    // Forward to Ankr Premium RPC
    const broadcastResponse = await fetch(
      `https://rpc.ankr.com/premium-http/tron/${c.env.ANKR_API_KEY}/wallet/broadcasttransaction`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(JSON.parse(signedTransaction))
      }
    );

    const result = await broadcastResponse.json() as { 
      result: boolean; 
      txid?: string;
      code?: string;
      message?: string;
    };

    if (!result.result) {
      console.error('[TronTransaction] Broadcast failed:', result);
      return c.json({ 
        error: 'Transaction broadcast failed', 
        details: result 
      }, 500);
    }

    console.log('[TronTransaction] Transaction broadcasted:', result.txid);

    return c.json({
      txid: result.txid,
      success: true,
      result: result.result
    });

  } catch (error) {
    console.error('[TronTransaction] Broadcast error:', error);
    return c.json({ 
      error: 'Internal server error', 
      message: error instanceof Error ? error.message : String(error)
    }, 500);
  }
});

/**
 * Sponsor and sign a TRON transaction (Energy/Bandwidth sponsorship)
 * 
 * This endpoint provides server-side sponsorship for TRON transactions when users
 * don't have enough TRX for energy/bandwidth. The server will:
 * 1. Verify the user's transaction
 * 2. Add fee limit if not present
 * 3. Sign the transaction with user's key (via Privy)
 * 4. Add server's signature as fee payer (multi-sign)
 * 5. Broadcast the transaction
 * 
 * POST /api/tron-transaction/sponsor-and-sign
 * 
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>
 * 
 * Request body:
 *   - walletId: string - User's Privy wallet ID
 *   - transaction: object - Unsigned TRON transaction object from TronWeb
 *   - publicKey: string - User's TRON public key
 * 
 * Response:
 *   - 200: { txid: string, success: true, sponsoredBy: string }
 *   - 400: Invalid request
 *   - 401: Unauthorized
 *   - 500: Server error
 */
app.post('/sponsor-and-sign', async (c) => {
  try {
    const privyServer = getPrivyServerClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);
    const { walletId, transaction, publicKey } = await c.req.json();

    // Validate inputs (publicKey is optional - Privy Tier 2 wallets don't have it)
    if (!walletId || !transaction) {
      return c.json({ 
        error: 'Missing required fields: walletId, transaction' 
      }, 400);
    }

    // Verify user
    const authHeader = c.req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return c.json({ error: 'Missing Authorization header' }, 401);
    }

    const userAccessToken = authHeader.substring(7);
    const claims = await privyServer.verifyAuthToken(userAccessToken);
    
    console.log('[TronSponsor] Sponsoring transaction for user:', claims.userId);
    console.log('[TronSponsor] Transaction type:', transaction.raw_data?.contract?.[0]?.type);

    // ====== 防滥用检查 ======
    
    // 1. 验证 fee limit 上限 (防止恶意高费用交易)
    const MAX_FEE_LIMIT = 50_000_000; // 50 TRX
    const feeLimit = transaction.raw_data?.fee_limit || 0;
    
    if (feeLimit > MAX_FEE_LIMIT) {
      console.warn('[TronSponsor] ⚠️  Fee limit too high:', feeLimit / 1_000_000, 'TRX');
      return c.json({ 
        error: 'Fee limit exceeds maximum allowed',
        maxAllowed: MAX_FEE_LIMIT / 1_000_000,
        requested: feeLimit / 1_000_000,
        message: `Fee limit must not exceed ${MAX_FEE_LIMIT / 1_000_000} TRX`
      }, 400);
    }

    // 2. 动态每日限流检查 (使用 KV + 用户等级)
    // 基础限额：10次/天
    // VIP 用户（持有 ≥1000 MTLP）：50次/天
    // 鲸鱼用户（持有 ≥10000 MTLP）：无限制
    const BASE_LIMIT = parseInt(c.env.MAX_SPONSORED_TX_PER_DAY || '10');
    let MAX_SPONSORED_TX_PER_DAY = BASE_LIMIT;
    
    // TODO: 从数据库查询用户 MTLP 持仓量来动态调整限额
    // const mtlpBalance = await getUserMtlpBalance(claims.userId);
    // if (mtlpBalance >= 10000) MAX_SPONSORED_TX_PER_DAY = 999999; // 无限制
    // else if (mtlpBalance >= 1000) MAX_SPONSORED_TX_PER_DAY = 50; // VIP
    
    const rateLimitKey = `tron:sponsor:ratelimit:${claims.userId}:${new Date().toISOString().split('T')[0]}`;
    
    try {
      const currentCount = await c.env.KV?.get(rateLimitKey);
      const count = currentCount ? parseInt(currentCount) : 0;

      if (count >= MAX_SPONSORED_TX_PER_DAY) {
        console.warn('[TronSponsor] ⚠️  Rate limit exceeded for user:', claims.userId);
        
        // 记录限流事件用于监控
        await logSponsorEvent(c.env, {
          type: 'RATE_LIMIT_EXCEEDED',
          userId: claims.userId,
          count,
          limit: MAX_SPONSORED_TX_PER_DAY,
          timestamp: new Date().toISOString()
        });
        
        return c.json({ 
          error: 'Daily sponsorship limit exceeded',
          limit: MAX_SPONSORED_TX_PER_DAY,
          current: count,
          message: `You can only sponsor ${MAX_SPONSORED_TX_PER_DAY} transactions per day. Please try again tomorrow or use your own TRX.`,
          resetAt: new Date(new Date().setHours(24, 0, 0, 0)).toISOString(),
          upgradeHint: 'Hold ≥1000 MTLP tokens to unlock 50 free transactions/day!'
        }, 429);
      }

      // 递增计数器
      await c.env.KV?.put(rateLimitKey, (count + 1).toString(), {
        expirationTtl: 86400, // 24 hours
      });

      console.log('[TronSponsor] Rate limit check passed:', count + 1, '/', MAX_SPONSORED_TX_PER_DAY);
      
    } catch (kvError) {
      // KV 不可用时记录警告但允许交易继续 (优雅降级)
      console.warn('[TronSponsor] ⚠️  KV unavailable, rate limiting disabled:', kvError);
    }

    // 3. 验证交易合理性 (检查常见攻击模式)
    const contractType = transaction.raw_data?.contract?.[0]?.type;
    const ALLOWED_CONTRACT_TYPES = [
      'TransferContract',         // TRX transfer
      'TriggerSmartContract',     // Contract calls (USDT, etc.)
      'TransferAssetContract',    // TRC-10 token transfer
    ];

    if (contractType && !ALLOWED_CONTRACT_TYPES.includes(contractType)) {
      console.warn('[TronSponsor] ⚠️  Unsupported contract type:', contractType);
      return c.json({ 
        error: 'Unsupported transaction type for sponsorship',
        type: contractType,
        allowed: ALLOWED_CONTRACT_TYPES,
        message: 'Only TRX transfers, TRC-20 token transfers, and TRC-10 transfers can be sponsored'
      }, 400);
    }

    // ====== 防滥用检查结束 ======

    // Check if sponsor wallet is configured
    const sponsorPrivateKey = c.env.TRON_SPONSOR_PRIVATE_KEY;
    if (!sponsorPrivateKey) {
      return c.json({ 
        error: 'TRON sponsor wallet not configured',
        message: 'Server-side energy/bandwidth sponsorship is not available'
      }, 500);
    }

    // Initialize TronWeb for server operations (using Ankr RPC)
    const { TronWeb } = await import('tronweb');
    const ankrRpcUrl = `https://rpc.ankr.com/premium-http/tron/${c.env.ANKR_API_KEY}`;
    
    const tronWeb = new TronWeb({
      fullHost: ankrRpcUrl,
      privateKey: sponsorPrivateKey,
    });

    // Set fee limit if not present (default: 50 TRX max for sponsored transactions)
    const txObject = { ...transaction };
    if (!txObject.raw_data.fee_limit) {
      txObject.raw_data.fee_limit = 50_000_000; // 50 TRX in SUN
      console.log('[TronSponsor] Setting default fee limit: 50 TRX');
    } else {
      // Double-check fee limit again (defense in depth)
      if (txObject.raw_data.fee_limit > MAX_FEE_LIMIT) {
        return c.json({ 
          error: 'Fee limit validation failed',
          message: 'Fee limit exceeds maximum after processing'
        }, 400);
      }
    }

    console.log('[TronSponsor] Fee limit:', txObject.raw_data.fee_limit / 1_000_000, 'TRX');

    // Get transaction hash for user to sign
    const txID = txObject.txID;
    if (!txID) {
      return c.json({ error: 'Transaction missing txID' }, 400);
    }

    console.log('[TronSponsor] Transaction ID:', txID);

    // Step 1: Get user's signature via Privy
    const authContext = getAuthorizationContext(c.env);
    const rawTxHex = txID.startsWith('0x') ? txID : `0x${txID}`;
    
    console.log('[TronSponsor] Requesting user signature from Privy...');
    
    const userSignResponse = await privyNode.wallets().rawSign(
      walletId,
      {
        authorization_context: authContext,
        params: { hash: rawTxHex },
      }
    );

    let userSignature = userSignResponse.signature.substring(2); // Remove '0x'
    console.log('[TronSponsor] User signature received (length: ' + userSignature.length + '):', userSignature.substring(0, 20) + '...');
    
    // TRON requires 65-byte signature (64 bytes + 1 byte recovery id)
    // Privy returns 64-byte ECDSA signature, we need to test recovery IDs to find the correct one
    if (userSignature.length === 128) { // 64 bytes in hex = 128 chars
      console.log('[TronSponsor] Testing recovery IDs to find correct signature...');
      console.log('[TronSponsor] Transaction contract type:', txObject.raw_data.contract[0].type);
      console.log('[TronSponsor] Transaction parameter value:', JSON.stringify(txObject.raw_data.contract[0].parameter.value));
      
      // Get user's TRON address from transaction (owner_address field)
      const ownerAddressHex = txObject.raw_data.contract[0].parameter.value.owner_address;
      console.log('[TronSponsor] Owner address hex:', ownerAddressHex);
      
      // Convert hex address to base58 for comparison
      const expectedAddress = tronWeb.address.fromHex(ownerAddressHex);
      console.log('[TronSponsor] Expected address (from hex):', expectedAddress);
      
      // Try to use ecRecover directly to get the correct address
      // First, try with '1b'
      txObject.signature = [userSignature + '1b'];
      let recoveredAddress1b: string | null = null;
      try {
        recoveredAddress1b = tronWeb.trx.ecRecover(txObject) as string;
        console.log('[TronSponsor] Got (1b):', recoveredAddress1b);
      } catch (e) {
        console.error('[TronSponsor] Recovery (1b) failed:', e);
      }
      
      // Try with '1c'
      txObject.signature = [userSignature + '1c'];
      let recoveredAddress1c: string | null = null;
      try {
        recoveredAddress1c = tronWeb.trx.ecRecover(txObject) as string;
        console.log('[TronSponsor] Got (1c):', recoveredAddress1c);
      } catch (e) {
        console.error('[TronSponsor] Recovery (1c) failed:', e);
      }
      
      // Verify that recovered address matches the transaction owner
      let finalRecoveryId: string;
      let recoveredAddress: string;
      
      if (recoveredAddress1b === expectedAddress) {
        finalRecoveryId = '1b';
        recoveredAddress = recoveredAddress1b;
        console.log('[TronSponsor] ✅ Recovery ID 1b matches expected address');
      } else if (recoveredAddress1c === expectedAddress) {
        finalRecoveryId = '1c';
        recoveredAddress = recoveredAddress1c;
        console.log('[TronSponsor] ✅ Recovery ID 1c matches expected address');
      } else {
        // Neither recovery ID produces the expected address
        console.error('[TronSponsor] ❌ Signature verification failed - address mismatch');
        console.error('[TronSponsor] Expected:', expectedAddress);
        console.error('[TronSponsor] Got (1b):', recoveredAddress1b);
        console.error('[TronSponsor] Got (1c):', recoveredAddress1c);
        return c.json({ 
          error: 'Signature verification failed',
          message: 'Recovered address does not match transaction owner',
          details: {
            expected: expectedAddress,
            recovered1b: recoveredAddress1b,
            recovered1c: recoveredAddress1c
          }
        }, 400);
      }
      
      // Set the correct signature
      txObject.signature = [userSignature + finalRecoveryId];
      console.log('[TronSponsor] ✅ Using recovery ID:', finalRecoveryId);
      console.log('[TronSponsor] ✅ Recovered address:', recoveredAddress);
    }

    // Step 2: Transaction now has correct signature with recovery ID

    // Step 3: Broadcast transaction (fee is paid by sponsor's energy/bandwidth)
    // NOTE: TRON fee delegation does NOT use multi-signature!
    // The sponsor pays for energy/bandwidth simply by being the one who broadcasts.
    // Only the user signs the transaction content.
    
    const sponsorAddress = tronWeb.address.fromPrivateKey(sponsorPrivateKey);
    console.log('[TronSponsor] Broadcasting with sponsor address:', sponsorAddress);
    console.log('[TronSponsor] User-signed transaction ready (1 signature)');

    // Step 4: Broadcast transaction to Ankr RPC
    console.log('[TronSponsor] Broadcasting sponsored transaction...');
    
    const broadcastResponse = await fetch(
      `${ankrRpcUrl}/wallet/broadcasttransaction`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(txObject)
      }
    );

    const broadcastResult = await broadcastResponse.json() as {
      result: boolean;
      txid?: string;
      code?: string;
      message?: string;
    };

    if (!broadcastResult.result) {
      console.error('[TronSponsor] Broadcast failed:', broadcastResult);
      return c.json({ 
        error: 'Transaction broadcast failed', 
        details: broadcastResult,
        code: broadcastResult.code,
        message: broadcastResult.message
      }, 500);
    }

    const txid = broadcastResult.txid || txID;
    console.log('[TronSponsor] ✅ Transaction broadcasted successfully:', txid);
    console.log('[TronSponsor] Sponsored by:', sponsorAddress);

    // 记录成功事件用于监控和成本分析
    await logSponsorEvent(c.env, {
      type: 'TRANSACTION_SPONSORED',
      userId: claims.userId,
      txid,
      contractType,
      feeLimit: txObject.raw_data.fee_limit,
      sponsorAddress,
      timestamp: new Date().toISOString()
    });

    return c.json({
      txid,
      success: true,
      sponsoredBy: sponsorAddress,
      message: 'Transaction sponsored and broadcasted successfully',
      explorer: `https://tronscan.org/#/transaction/${txid}`
    });

  } catch (error) {
    console.error('[TronSponsor] Error:', error);
    return c.json({ 
      error: 'Transaction sponsorship failed', 
      message: error instanceof Error ? error.message : String(error),
      details: error instanceof Error ? error.stack : undefined
    }, 500);
  }
});

/**
 * 监控辅助函数：记录赞助事件
 * 用于成本分析、告警、用户行为分析
 */
async function logSponsorEvent(env: Env, event: {
  type: string;
  userId: string;
  [key: string]: any;
}) {
  try {
    // 方案1: 存储到 KV (短期日志，7天过期)
    const logKey = `tron:sponsor:log:${event.type}:${Date.now()}:${event.userId}`;
    await env.KV?.put(logKey, JSON.stringify(event), {
      expirationTtl: 604800, // 7 days
    });
    
    // 方案2: 也可以存储到 D1 Database (长期分析)
    // await env.D1_SAFEHERON_DATABASE?.prepare(
    //   'INSERT INTO sponsor_events (type, user_id, data, created_at) VALUES (?, ?, ?, ?)'
    // ).bind(event.type, event.userId, JSON.stringify(event), new Date().toISOString()).run();
    
    console.log('[TronSponsor] Event logged:', event.type, event.userId);
  } catch (error) {
    console.error('[TronSponsor] Failed to log event:', error);
    // 不影响主流程
  }
}

/**
 * 监控端点：获取赞助统计数据
 * GET /api/tron-transaction/sponsor-stats
 * 
 * 用于管理后台监控：
 * - 今日赞助交易数
 * - 今日费用消耗
 * - 赞助钱包余额
 * - 热门用户
 */
app.get('/sponsor-stats', async (c) => {
  try {
    // 需要管理员权限。ADMIN_API_KEY 未配置时一律拒绝
    const apiKey = c.req.header('X-API-Key');
    const ok = !!c.env.ADMIN_API_KEY && timingSafeEqualStr(apiKey, c.env.ADMIN_API_KEY);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      apiKey, ok ? 'allow' : 'deny',
    );
    if (!ok) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const today = new Date().toISOString().split('T')[0]!;
    
    // 统计今日所有用户的赞助次数
    const kvKeys = await c.env.KV?.list({ prefix: `tron:sponsor:ratelimit:` });
    let totalToday = 0;
    const userStats: Record<string, number> = {};
    
    if (kvKeys) {
      for (const key of kvKeys.keys) {
        if (key.name.includes(today)) {
          const count = await c.env.KV?.get(key.name);
          if (count) {
            const userId = key.name.split(':')[3]; // Extract user ID
            if (userId) {
              userStats[userId] = parseInt(count);
              totalToday += parseInt(count);
            }
          }
        }
      }
    }

    // 获取赞助钱包余额
    let sponsorBalance = 'N/A';
    if (c.env.TRON_SPONSOR_PRIVATE_KEY) {
      try {
        const { TronWeb } = await import('tronweb');
        const tronWeb = new TronWeb({
          fullHost: `https://rpc.ankr.com/premium-http/tron/${c.env.ANKR_API_KEY}`,
          privateKey: c.env.TRON_SPONSOR_PRIVATE_KEY,
        });
        const address = tronWeb.address.fromPrivateKey(c.env.TRON_SPONSOR_PRIVATE_KEY);
        const balance = await tronWeb.trx.getBalance(address);
        sponsorBalance = `${(balance / 1_000_000).toFixed(2)} TRX`;
      } catch (error) {
        console.error('[TronSponsor] Failed to get balance:', error);
      }
    }

    return c.json({
      date: today,
      totalSponsored: totalToday,
      sponsorBalance,
      topUsers: Object.entries(userStats)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 10)
        .map(([userId, count]) => ({ userId, count })),
      limit: parseInt(c.env.MAX_SPONSORED_TX_PER_DAY || '10'),
      status: sponsorBalance !== 'N/A' && parseFloat(sponsorBalance) < 1000 ? 'LOW_BALANCE_WARNING' : 'OK'
    });

  } catch (error) {
    console.error('[TronSponsor] Stats error:', error);
    return c.json({ 
      error: 'Internal server error',
      message: error instanceof Error ? error.message : String(error)
    }, 500);
  }
});

export default app;
