import { Hono } from 'hono';
import { PrivyClient as PrivyServerClient } from '@privy-io/server-auth';
import { PrivyClient, type AuthorizationContext } from '@privy-io/node';
import type { Env } from '../index';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';
import { isPrivyAuthError } from '../utils/privy-error';
import { assertOwnsWalletId } from '../utils/wallet-ownership';

const app = new Hono<{ Bindings: Env }>();

// ================================================================
// 签名前置校验的公共常量 / 工具
//
// 🔒 这里的铁律：rawSign 用平台 Session Signer 私钥签任意 32 字节 hash，
//    所以 (a) walletId 必须绑定到调用者，(b) 被签的 hash 必须由服务端从
//    raw_data 重算，调用方给的 txID/transactionHash 只能当"待核对的声明"。
// ================================================================

const MAX_FEE_LIMIT = 50_000_000; // 50 TRX（SUN）

// 可签名的合约类型白名单。特别注意：AccountPermissionUpdateContract 之类
// "交出账户控制权" 的类型一旦被签，用户 TRON 账户会被永久接管，绝不能放进来。
const ALLOWED_CONTRACT_TYPES = [
  'TransferContract',         // TRX transfer
  'TriggerSmartContract',     // Contract calls (USDT, etc.)
  'TransferAssetContract',    // TRC-10 token transfer
];

/** 统一 hash 形态：去掉 0x、转小写，便于比对 */
function normalizeHash(hash: string): string {
  return String(hash).replace(/^0x/i, '').toLowerCase();
}

/**
 * 服务端从 raw_data 重算 txID：txID = sha256(protobuf 序列化后的 raw_data)。
 * 用 tronweb v6 的 utils.transaction.txJsonToPb + txPbToTxID（已验证该版本存在，
 * 且 trx.ecRecover 内部同样走这条 protobuf 路径，Workers 运行时可用）。
 */
async function recomputeTransaction(transaction: any): Promise<{ txID: string; rawDataHex: string } | null> {
  try {
    const { utils: tronUtils } = await import('tronweb');
    const pb = tronUtils.transaction.txJsonToPb(transaction);
    return {
      txID: normalizeHash(tronUtils.transaction.txPbToTxID(pb)),
      rawDataHex: normalizeHash(tronUtils.transaction.txPbToRawDataHex(pb)),
    };
  } catch (err) {
    // raw_data 结构不合法 → 算不出 hash → 一律拒签（返回 null，调用方回 400）
    console.error('[TronTransaction] failed to recompute txID from raw_data:', err);
    return null;
  }
}

/** 交易内容体检：合约类型白名单 + fee_limit 上限。返回 null 表示通过。 */
function checkContractAndFee(transaction: any): { msg: string; detail?: Record<string, unknown> } | null {
  const rawData = transaction?.raw_data;
  if (!rawData || !Array.isArray(rawData.contract) || !rawData.contract[0]) {
    return { msg: 'Transaction missing raw_data.contract' };
  }
  const contractType = rawData.contract[0].type;
  if (!contractType || !ALLOWED_CONTRACT_TYPES.includes(contractType)) {
    return {
      msg: 'Unsupported transaction type',
      detail: { type: contractType ?? null, allowed: ALLOWED_CONTRACT_TYPES },
    };
  }
  const feeLimit = Number(rawData.fee_limit || 0);
  if (feeLimit > MAX_FEE_LIMIT) {
    return {
      msg: `Fee limit must not exceed ${MAX_FEE_LIMIT / 1_000_000} TRX`,
      detail: { requested: feeLimit / 1_000_000, maxAllowed: MAX_FEE_LIMIT / 1_000_000 },
    };
  }
  return null;
}

/**
 * 交易的 owner_address 必须就是这个 walletId 对应的地址。
 * 光有 walletId 归属还不够：否则调用者能拿自己的钱包去签一笔 owner 是别人的交易。
 * KV 里查不到地址一律 fail closed。返回 null 表示通过。
 */
async function checkOwnerAddressMatchesWallet(env: Env, walletId: string, transaction: any): Promise<string | null> {
  const walletAddress = await env.stateStore?.get(`tron:wallet:address:${walletId}`);
  if (!walletAddress) {
    return 'Wallet address is not registered for this walletId';
  }
  const ownerRaw = transaction?.raw_data?.contract?.[0]?.parameter?.value?.owner_address;
  if (!ownerRaw || typeof ownerRaw !== 'string') {
    return 'Transaction missing owner_address';
  }
  let ownerBase58: string;
  try {
    // visible=true 的交易里 owner_address 已经是 base58（T 开头，34 字符）
    if (ownerRaw.startsWith('T') && ownerRaw.length === 34) {
      ownerBase58 = ownerRaw;
    } else {
      const { TronWeb } = await import('tronweb');
      ownerBase58 = TronWeb.address.fromHex(ownerRaw);
    }
  } catch {
    return 'Invalid owner_address in transaction';
  }
  if (ownerBase58 !== walletAddress) {
    return `owner_address ${ownerBase58} does not match the wallet address of walletId`;
  }
  return null;
}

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
 *
 * ⚠️ BREAKING CHANGE（2026-07，安全修复）：请求契约已变更。
 *    旧契约 `{ walletId, transactionHash, publicKey }` 只传一个裸 hash，等于给任何
 *    登录用户开了一台"用别人钱包签任意 32 字节"的签名预言机 —— 裸 hash 端点无法做安全，
 *    因为服务端没有 raw_data 可核对。现在必须提交完整未签名交易，服务端自己重算 hash。
 *
 * Request headers:
 *   - Authorization: Bearer <privy-access-token>   ← 必填，walletId 必须属于该用户
 *
 * Request body（新契约）:
 *   - walletId: string          必填，必须是调用者名下的 TRON 钱包
 *   - transaction: object       必填，TronWeb 产出的完整未签名交易对象
 *                               （含 txID + raw_data[+ raw_data_hex]）
 *   - transactionHash?: string  选填，旧字段，仅作交叉校验；与服务端重算值不一致 → 400
 *   - publicKey?: string        选填，Privy rawSign 不使用
 *
 * 服务端在签名前强制校验：
 *   1. walletId 归属调用者（assertOwnsWalletId）
 *   2. raw_data.contract[0].type 在白名单内、fee_limit ≤ 50 TRX
 *   3. raw_data.contract[0].parameter.value.owner_address == walletId 对应地址
 *   4. sha256(protobuf(raw_data)) == transaction.txID（不一致 → 400，绝不签调用方给的 hash）
 *
 * Response:
 *   - 200: { signature: '0x...', txID: string, success: true }
 *   - 400/401/403: 校验失败
 */
app.post('/sign', async (c) => {
  try {
    const privyServer = getPrivyServerClient(c.env);
    const privyNode = getPrivyNodeClient(c.env);
    const { walletId, transaction, transactionHash, publicKey } = await c.req.json();

    // Validate inputs (publicKey is optional, not used by Privy rawSign)
    if (!walletId || !transaction) {
      return c.json({
        error: 'Missing required fields: walletId, transaction',
        message: 'transaction must be the full unsigned TRON transaction object (txID + raw_data). A bare transactionHash is no longer accepted.',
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

    console.log('[TronTransaction] Sign request:', {
      walletId,
      claimedTxID: transaction?.txID ? String(transaction.txID).substring(0, 20) + '...' : 'missing',
      contractType: transaction?.raw_data?.contract?.[0]?.type,
      publicKey: publicKey ? publicKey.substring(0, 20) + '...' : 'not provided',
      hasAccessToken: !!userAccessToken
    });

    // Verify user's access token first
    const claims = await privyServer.verifyAuthToken(userAccessToken);
    console.log('[TronTransaction] User verified:', claims.userId);

    // 🔒 1. walletId 必须属于这个已认证用户，否则就是"用别人钱包签名"
    const owns = await assertOwnsWalletId(c.env, claims.userId, walletId, 'tron');
    if (!owns.ok) {
      console.error(`[TronTransaction] ❌ wallet ownership denied: user=${claims.userId} walletId=${walletId}: ${owns.msg}`);
      const status = owns.status ?? 403;
      return c.json({ error: owns.msg ?? 'Wallet does not belong to the authenticated user' }, status);
    }

    // 🔒 2. 交易内容体检（合约类型白名单 + fee_limit 上限）
    const shapeError = checkContractAndFee(transaction);
    if (shapeError) {
      console.warn('[TronTransaction] ⚠️  transaction rejected:', shapeError.msg, shapeError.detail);
      return c.json({ error: shapeError.msg, ...(shapeError.detail ?? {}) }, 400);
    }

    // 🔒 3. owner_address 必须就是该 walletId 的地址
    const ownerError = await checkOwnerAddressMatchesWallet(c.env, walletId, transaction);
    if (ownerError) {
      console.error(`[TronTransaction] ❌ owner_address check failed: ${ownerError}`);
      return c.json({ error: 'Transaction owner does not match wallet', message: ownerError }, 403);
    }

    // 🔒 4. 服务端重算 txID，只签自己算出来的 hash
    const recomputed = await recomputeTransaction(transaction);
    if (!recomputed) {
      return c.json({
        error: 'Malformed transaction',
        message: 'raw_data could not be serialized, so the transaction hash cannot be verified. Refusing to sign.',
      }, 400);
    }
    const claimedTxID = normalizeHash(transaction.txID ?? '');
    if (!claimedTxID || claimedTxID !== recomputed.txID) {
      console.error(`[TronTransaction] ❌ txID mismatch: claimed=${claimedTxID || 'missing'} recomputed=${recomputed.txID}`);
      return c.json({
        error: 'Transaction hash mismatch',
        message: 'txID does not match sha256(raw_data). Refusing to sign.',
      }, 400);
    }
    if (transactionHash && normalizeHash(transactionHash) !== recomputed.txID) {
      console.error(`[TronTransaction] ❌ transactionHash mismatch: supplied=${normalizeHash(transactionHash)} recomputed=${recomputed.txID}`);
      return c.json({
        error: 'Transaction hash mismatch',
        message: 'transactionHash does not match sha256(raw_data). Refusing to sign.',
      }, 400);
    }
    if (transaction.raw_data_hex && normalizeHash(transaction.raw_data_hex) !== recomputed.rawDataHex) {
      console.error('[TronTransaction] ❌ raw_data_hex does not match raw_data');
      return c.json({
        error: 'Transaction hash mismatch',
        message: 'raw_data_hex does not match raw_data. Refusing to sign.',
      }, 400);
    }

    // Get authorization context for Session Signer
    const authContext = getAuthorizationContext(c.env);

    // 只签服务端重算出来的 hash
    const rawTxHex = `0x${recomputed.txID}`;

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
      txID: recomputed.txID,
      success: true
    });

  } catch (error) {
    console.error('[TronTransaction] Sign error:', error);
    // 令牌无效/过期不应该报 500，否则客户端分不清"我没登录"和"服务端挂了"
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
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
 *   - walletId: string - User's Privy wallet ID（必须属于已认证用户）
 *   - transaction: object - Unsigned TRON transaction object from TronWeb（txID + raw_data）
 *   - publicKey: string - User's TRON public key（选填）
 *
 * 🔒 签名前置校验（修掉签名混淆漏洞：原来校验 raw_data、却把调用方给的 txID 拿去签）：
 *   1. walletId 归属调用者
 *   2. 合约类型白名单 + fee_limit ≤ 50 TRX
 *   3. owner_address == walletId 对应地址
 *   4. 被签的 hash 由服务端从最终 raw_data 重算；调用方给的 txID 必须对得上
 *      （若服务端补了默认 fee_limit，raw_data 变了就按新 raw_data 重算并回写 txID/raw_data_hex，
 *        保证"签的 == 广播的"）
 *
 * Response:
 *   - 200: { txid: string, success: true, sponsoredBy: string }
 *   - 400: Invalid request
 *   - 401: Unauthorized
 *   - 403: walletId / owner_address 不属于调用者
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

    // 🔒 walletId 必须属于这个已认证用户（原来 claims.userId 只进了日志）
    const owns = await assertOwnsWalletId(c.env, claims.userId, walletId, 'tron');
    if (!owns.ok) {
      console.error(`[TronSponsor] ❌ wallet ownership denied: user=${claims.userId} walletId=${walletId}: ${owns.msg}`);
      const status = owns.status ?? 403;
      return c.json({ error: owns.msg ?? 'Wallet does not belong to the authenticated user' }, status);
    }

    // 🔒 owner_address 必须就是该 walletId 的地址
    const ownerError = await checkOwnerAddressMatchesWallet(c.env, walletId, transaction);
    if (ownerError) {
      console.error(`[TronSponsor] ❌ owner_address check failed: ${ownerError}`);
      return c.json({ error: 'Transaction owner does not match wallet', message: ownerError }, 403);
    }

    // ====== 防滥用检查 ======

    // 1. 合约类型白名单 + fee limit 上限（防止恶意高费用交易 / 权限变更类交易）
    const shapeError = checkContractAndFee(transaction);
    if (shapeError) {
      console.warn('[TronSponsor] ⚠️  transaction rejected:', shapeError.msg, shapeError.detail);
      return c.json({ error: shapeError.msg, ...(shapeError.detail ?? {}) }, 400);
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
      const currentCount = await c.env.stateStore?.get(rateLimitKey);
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
      await c.env.stateStore?.put(rateLimitKey, (count + 1).toString(), {
        expirationTtl: 86400, // 24 hours
      });

      console.log('[TronSponsor] Rate limit check passed:', count + 1, '/', MAX_SPONSORED_TX_PER_DAY);
      
    } catch (kvError) {
      // KV 不可用时记录警告但允许交易继续 (优雅降级)
      console.warn('[TronSponsor] ⚠️  KV unavailable, rate limiting disabled:', kvError);
    }

    // 3. 交易合理性（合约类型白名单 + fee_limit 上限）已在上面 checkContractAndFee 里统一校验
    const contractType = transaction.raw_data?.contract?.[0]?.type;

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

    // 🔒 先按调用方提交的原始 raw_data 核对 txID —— 这一步必须在任何改动之前做，
    //    否则调用方就能靠"raw_data 写一套、txID 写另一套"骗到一个我们校验不到的签名。
    const suppliedTxID = normalizeHash(transaction.txID ?? '');
    if (!suppliedTxID) {
      return c.json({ error: 'Transaction missing txID' }, 400);
    }
    const originalRecomputed = await recomputeTransaction(transaction);
    if (!originalRecomputed) {
      return c.json({
        error: 'Malformed transaction',
        message: 'raw_data could not be serialized, so the transaction hash cannot be verified. Refusing to sign.',
      }, 400);
    }
    if (suppliedTxID !== originalRecomputed.txID) {
      console.error(`[TronSponsor] ❌ txID mismatch: claimed=${suppliedTxID} recomputed=${originalRecomputed.txID}`);
      return c.json({
        error: 'Transaction hash mismatch',
        message: 'txID does not match sha256(raw_data). Refusing to sign.',
      }, 400);
    }
    if (transaction.raw_data_hex && normalizeHash(transaction.raw_data_hex) !== originalRecomputed.rawDataHex) {
      console.error('[TronSponsor] ❌ raw_data_hex does not match raw_data');
      return c.json({
        error: 'Transaction hash mismatch',
        message: 'raw_data_hex does not match raw_data. Refusing to sign.',
      }, 400);
    }

    // Set fee limit if not present (default: 50 TRX max for sponsored transactions)
    const txObject = { ...transaction };
    let feeLimitInjected = false;
    if (!txObject.raw_data.fee_limit) {
      txObject.raw_data.fee_limit = MAX_FEE_LIMIT; // 50 TRX in SUN
      feeLimitInjected = true;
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

    // 补了 fee_limit 就等于改了 raw_data → 必须按新 raw_data 重算 txID / raw_data_hex，
    // 否则「签的 hash」和「广播的交易」对不上（旧代码就是这个隐性 bug）。
    const finalRecomputed = feeLimitInjected ? await recomputeTransaction(txObject) : originalRecomputed;
    if (!finalRecomputed) {
      return c.json({
        error: 'Malformed transaction',
        message: 'raw_data could not be serialized after applying the default fee limit. Refusing to sign.',
      }, 400);
    }
    const txID = finalRecomputed.txID;
    txObject.txID = txID;
    txObject.raw_data_hex = finalRecomputed.rawDataHex;

    console.log('[TronSponsor] Transaction ID (server-recomputed):', txID);

    // Step 1: Get user's signature via Privy
    const authContext = getAuthorizationContext(c.env);
    // 只签服务端重算出来的 hash，绝不签调用方给的值
    const rawTxHex = `0x${txID}`;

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
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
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
    await env.stateStore?.put(logKey, JSON.stringify(event), {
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
    const kvKeys = await c.env.stateStore?.list({ prefix: `tron:sponsor:ratelimit:` });
    let totalToday = 0;
    const userStats: Record<string, number> = {};
    
    if (kvKeys) {
      for (const key of kvKeys.keys) {
        if (key.name.includes(today)) {
          const count = await c.env.stateStore?.get(key.name);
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
