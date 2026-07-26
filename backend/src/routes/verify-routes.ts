/**
 * 出金安全验证 API
 *
 * GET  /api/verify/withdraw-message — 获取标准出金签名消息（前端直接签名）  [公开]
 * POST /api/verify/send-otp         — 发送邮件验证码                      [需 Privy Bearer token]
 * POST /api/verify/confirm-otp      — 核验验证码，返回一次性令牌            [需 Privy Bearer token]
 * POST /api/verify/wallet-sign      — 验证钱包签名所有权（EVM/Solana）      [需 Privy Bearer token]
 * GET  /api/verify/check-token      — 检查令牌是否有效（出金前调用）        [公开：只回 valid，不泄露令牌]
 *
 * 🔒 身份口径（勿改）：
 *   - 唯一身份来源是 Authorization: Bearer <privy-access-token>，请求体里的 userId 只允许用于一致性校验。
 *   - otp_verifications.user_id 存的是「平台 tradeAccountId」而非 Privy DID —— 出金侧
 *     （debridge-bridge.ts 的 tokenCheck.userId !== userId）按 tradeAccountId 比对，改成 DID 会打断出金。
 *     因此这里先把 Privy DID 解析成 tradeAccountId 再落库。
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, gte } from 'drizzle-orm';
import { randomBytes, createHash } from 'crypto';
import { Resend } from 'resend';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import type { Env } from '../index';
import { isPrivyAuthError } from '../utils/privy-error';
import { assertOwnsTradeAccount, resolveOwnedTradeAccountId } from '../utils/wallet-ownership';
import {
  otpVerifications,
  type NewOtpVerification,
} from '../database/privy-schema';

const verifyRoutes = new Hono<{ Bindings: Env }>();

// OTP 有效期：10 分钟
const OTP_TTL_MS = 10 * 60 * 1000;
// 令牌有效期：30 分钟（完成入金操作的窗口期）
const TOKEN_TTL_MS = 30 * 60 * 1000;
// OTP 发送频率限制：每用户每小时最多 5 次
const OTP_RATE_LIMIT = 5;
const OTP_RATE_WINDOW_S = 3600;

/** 生成 UUID-like ID */
function genId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

/** Hash OTP code with SHA-256 before storage */
function hashOtp(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/** Constant-time string comparison to prevent timing attacks */
function safeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** 生成 6 位数字 OTP（密码学安全随机数） */
function genOtp(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100000 + (buf[0]! % 900000));
}

/** 生成验证成功令牌 */
function genVerifyCode(): string {
  return randomBytes(32).toString('hex');
}

// Privy server-auth client（与 routes/solana-wallet.ts 完全一致的构造方式）
function getPrivyServerAuthClient(env: Env) {
  return new PrivyServerAuthClient(
    env.PRIVY_APP_ID || '',
    env.PRIVY_APP_SECRET || ''
  );
}

/** KV 反查前缀：平台钱包按链前缀登记（solana / evm / tron） */
type ChainPrefix = 'solana' | 'evm' | 'tron';

interface AuthedUser {
  /** 验证过的 Privy access token 里的 DID */
  privyUserId: string;
  /** 由 DID 解析出的平台交易账户 ID（落库口径） */
  tradeAccountId: string;
  /** 复用同一个 client，避免同一请求里重复构造 */
  privy: PrivyServerAuthClient;
}

type AuthResult = { ok: true; user: AuthedUser } | { ok: false; res: Response };

/**
 * 认证闸门：只信 Authorization: Bearer <privy-access-token>。
 *
 * - userId 一律从令牌推导，请求体里的 userId 绝不用于落库；
 * - 请求体若带了对不上的 userId，直接 403（而不是静默覆盖），让有 bug 的客户端响亮地失败。
 */
async function authenticateUser(
  c: Context<{ Bindings: Env }>,
  bodyUserId?: unknown,
): Promise<AuthResult> {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return { ok: false, res: c.json({ error: 'Missing or invalid authorization header' }, 401) };
  }
  const accessToken = authHeader.substring(7);

  const privy = getPrivyServerAuthClient(c.env);
  let privyUserId: string;
  try {
    const claims = await privy.verifyAuthToken(accessToken);
    privyUserId = claims.userId;
  } catch (err: any) {
    if (isPrivyAuthError(err)) {
      return { ok: false, res: c.json({ error: 'Invalid or expired token' }, 401) };
    }
    console.error('[verify] token verification failed:', err);
    return { ok: false, res: c.json({ error: 'Unauthorized' }, 401) };
  }

  // Privy DID → 平台 tradeAccountId（helper 内部已按 solana → evm → tron 回退查找）
  const resolved = await resolveOwnedTradeAccountId(c.env, privyUserId, 'solana');
  const tradeAccountId = resolved ? String(resolved) : null;
  // 解析不出账户就 fail closed —— 宁可拒发令牌，也不发一个出金侧对不上号的令牌
  if (!tradeAccountId) {
    console.error(`[verify] no trade account mapped for privyUser=${privyUserId}`);
    return {
      ok: false,
      res: c.json({ error: 'No trade account linked to this login. Create your wallet first.' }, 403),
    };
  }

  if (bodyUserId !== undefined && bodyUserId !== null && String(bodyUserId).trim() !== '') {
    const claimed = String(bodyUserId).trim();
    if (claimed !== tradeAccountId && claimed !== privyUserId) {
      console.error(
        `[verify] ❌ userId mismatch: body=${claimed} token=${privyUserId} resolved=${tradeAccountId}`
      );
      return {
        ok: false,
        res: c.json({ error: 'userId in request body does not match the authenticated user' }, 403),
      };
    }
  }

  return { ok: true, user: { privyUserId, tradeAccountId, privy } };
}

/**
 * 从 Privy 用户档案里取投递邮箱（服务端唯一真源，绝不用请求体里的 email）。
 * Privy 的 email linked account 在 link 时已过 OTP 校验，可视为已验证邮箱；
 * 其次接受 Google OAuth 绑定邮箱。
 */
function findVerifiedEmail(user: any): string | null {
  const direct = user?.email?.address;
  if (typeof direct === 'string' && direct.includes('@')) return direct;

  const linked: any[] = Array.isArray(user?.linkedAccounts) ? user.linkedAccounts : [];
  const emailAccount = linked.find((a) => a?.type === 'email' && typeof a?.address === 'string');
  if (emailAccount) return emailAccount.address;

  const googleEmail = user?.google?.email;
  if (typeof googleEmail === 'string' && googleEmail.includes('@')) return googleEmail;

  const googleAccount = linked.find((a) => a?.type === 'google_oauth' && typeof a?.email === 'string');
  if (googleAccount) return googleAccount.email;

  return null;
}

// ----------------------------------------------------------------
// POST /api/verify/send-otp
// 发送邮件验证码
//
// Headers: Authorization: Bearer <privy-access-token>   ← 必填
// Body: { purpose?: string }
//   - userId：可选，只做一致性校验；真正落库的 userId 由令牌推导（对不上直接 403）
//   - email：❌ 已移除，请求体里的收件地址一律忽略；投递地址从 Privy 用户档案服务端查得
// ----------------------------------------------------------------
verifyRoutes.post('/send-otp', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json().catch(() => ({} as any));
  const { purpose = 'withdrawal' } = body;

  const auth = await authenticateUser(c, body.userId);
  if (!auth.ok) return auth.res;
  const userId = auth.user.tradeAccountId;

  // 🔒 投递地址只认服务端登记：请求体里的 email 永远不用，否则攻击者可以把别人的验证码发到自己邮箱
  let destEmail: string | null = null;
  try {
    const privyUser = await auth.user.privy.getUser(auth.user.privyUserId);
    destEmail = findVerifiedEmail(privyUser);
  } catch (err: any) {
    console.error('[verify/send-otp] failed to load Privy user profile:', err);
    return c.json({ error: 'Failed to resolve the destination email for this account' }, 502);
  }
  if (!destEmail) {
    return c.json({
      error: 'No verified email on file for this account. Link an email to your login before requesting a verification code.',
    }, 400);
  }

  // Rate limiting: max OTP_RATE_LIMIT sends per user per hour (via KV)
  if (c.env.KV) {
    const rateLimitKey = `otp:rate:${userId}`;
    const current = await c.env.KV!.get(rateLimitKey);
    const count = current ? parseInt(current) : 0;
    if (count >= OTP_RATE_LIMIT) {
      return c.json({ error: 'Too many OTP requests. Please try again later.' }, 429);
    }
    await c.env.KV!.put(rateLimitKey, String(count + 1), { expirationTtl: OTP_RATE_WINDOW_S });
  }

  const code = genOtp();
  const now = Date.now();
  const otpId = genId('otp');

  const newOtp: NewOtpVerification = {
    otpId,
    userId,
    purpose,
    code: hashOtp(code), // store hash, not plaintext
    expiresAt: new Date(now + OTP_TTL_MS),
    createdAt: new Date(now),
  };

  await db.insert(otpVerifications).values(newOtp);

  // 发送邮件验证码（Resend）——收件地址是服务端查出来的 destEmail
  if (!c.env.RESEND_API_KEY) {
    console.warn('[verify/send-otp] RESEND_API_KEY not configured, email not sent');
    // 开发环境响应里带明文 code，可继续联调；生产环境验证码无法投递，直接报错而不是假装成功
    if (c.env.NODE_ENV !== 'development') {
      return c.json({ error: 'Email delivery is not configured. Please contact support.' }, 503);
    }
  } else {
    const resend = new Resend(c.env.RESEND_API_KEY);
    const from = c.env.RESEND_FROM_EMAIL ?? 'noreply@mulletfinance.xyz';
    const purposeLabel = purpose === 'withdrawal' ? '提现' : '验证';
    try {
      await resend.emails.send({
        from,
        to: destEmail,
        subject: `【Mullet】您的${purposeLabel}验证码`,
        html: [
          `<div style="font-family:sans-serif;max-width:480px;margin:0 auto">`,
          `<h2 style="color:#1a1a1a">验证码</h2>`,
          `<p>您正在进行 <strong>${purposeLabel}</strong> 操作，验证码为：</p>`,
          `<div style="font-size:32px;font-weight:bold;letter-spacing:8px;color:#0070f3;padding:16px 0">${code}</div>`,
          `<p style="color:#666;font-size:13px">验证码 10 分钟内有效，请勿泄露给他人。</p>`,
          `<p style="color:#aaa;font-size:12px">如非本人操作，请忽略此邮件。</p>`,
          `</div>`,
        ].join(''),
      });
    } catch (emailErr) {
      // 投递失败就别报 success：用户永远等不到这封验证码
      console.error('[verify/send-otp] Resend email failed:', emailErr);
      return c.json({ error: 'Failed to deliver the verification code. Please try again later.' }, 502);
    }
  }
  // 注意：日志中不记录 OTP 明文、也不记录收件邮箱，防止日志泄露
  console.log(`[verify/send-otp] OTP issued for userId=${userId} (code not logged)`);

  return c.json({
    success: true,
    data: {
      otpId,
      // 仅开发环境在响应中返回明文 code，便于调试
      ...(c.env.NODE_ENV === 'development' ? { code } : {}),
      expiresIn: OTP_TTL_MS / 1000,
      message: 'Verification code sent',
    },
  });
});

// ----------------------------------------------------------------
// POST /api/verify/confirm-otp
// 核验 OTP，返回一次性 verifyCode
//
// Headers: Authorization: Bearer <privy-access-token>   ← 必填
// Body: { otpId: string, code: string }
// ----------------------------------------------------------------
verifyRoutes.post('/confirm-otp', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json().catch(() => ({} as any));
  const { otpId, code } = body;

  const auth = await authenticateUser(c, body.userId);
  if (!auth.ok) return auth.res;

  if (!otpId || !code) {
    return c.json({ error: 'otpId and code are required' }, 400);
  }

  const now = new Date();

  // Find the OTP record
  const rows = await db
    .select()
    .from(otpVerifications)
    .where(
      and(
        eq(otpVerifications.otpId, otpId),
        gte(otpVerifications.expiresAt, now)
      )
    )
    .limit(1);

  if (!rows.length) {
    return c.json({ error: 'OTP not found or expired' }, 400);
  }

  const otp = rows[0]!;

  // 🔒 otpId 只能由它所属的账户来核验（otpId 可枚举，别人拿到也不能换令牌）
  if (otp.userId !== auth.user.tradeAccountId) {
    console.error(
      `[verify/confirm-otp] ❌ OTP owner mismatch: otp=${otp.userId} caller=${auth.user.tradeAccountId}`
    );
    return c.json({ error: 'OTP does not belong to the authenticated user' }, 403);
  }

  if (otp.verifiedAt) {
    return c.json({ error: 'OTP already used' }, 400);
  }

  // 常量时间比较防止时序攻击；比对 SHA-256 哈希值
  if (!safeCompare(otp.code, hashOtp(code))) {
    return c.json({ error: 'Invalid verification code' }, 400);
  }

  // Mark as verified and issue a token
  const verifyCode = genVerifyCode();
  const tokenExpiresAt = new Date(Date.now() + TOKEN_TTL_MS);

  await db
    .update(otpVerifications)
    .set({
      verifiedAt: now,
      verifyCode,
      expiresAt: tokenExpiresAt, // extend expiry to token TTL
    })
    .where(eq(otpVerifications.otpId, otpId));

  return c.json({
    success: true,
    data: {
      verifyCode,
      expiresIn: TOKEN_TTL_MS / 1000,
      message: 'Verification successful',
    },
  });
});

// ----------------------------------------------------------------
// GET /api/verify/withdraw-message
// 返回标准出金签名消息（前端拿到后直接签名，无需自行拼装）
// Query: address (required) — 提现目标地址
// ----------------------------------------------------------------
verifyRoutes.get('/withdraw-message', (c) => {
  const address = c.req.query('address');
  if (!address || address.trim() === '') {
    return c.json({ error: 'address is required' }, 400);
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const message = buildWithdrawMessage(address.trim(), timestamp);
  return c.json({
    success: true,
    data: {
      message,
      address: address.trim(),
      timestamp,
      expiresIn: 300, // 签名有效期 5 分钟
    },
  });
});

// ----------------------------------------------------------------
// 消息模板常量（前端必须严格按此格式构造 message）
// ----------------------------------------------------------------
/**
 * 标准出金签名消息模板。
 * 前端用法（Solana）：
 *   const message = buildWithdrawMessage(address)
 *   const signature = await wallet.signMessage(new TextEncoder().encode(message))
 *   // signature 为 Uint8Array，需 base58 编码后传给后端
 *
 * 前端用法（EVM）：
 *   const message = buildWithdrawMessage(address)
 *   const signature = await signer.signMessage(message)  // EIP-191，hex 0x...
 */
export function buildWithdrawMessage(address: string, timestamp?: number): string {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  return [
    'Mullet Finance',
    'Action: withdrawal',
    `Address: ${address}`,
    `Timestamp: ${ts}`,
  ].join('\n');
}

/** 校验消息格式，返回解析出的 address 和 timestamp（秒） */
function parseWithdrawMessage(message: string): { address: string; timestamp: number } | null {
  const lines = message.split('\n');
  if (lines.length !== 4) return null;
  if (lines[0] !== 'Mullet Finance') return null;
  if (lines[1] !== 'Action: withdrawal') return null;
  const addrMatch = lines[2]?.match(/^Address: (.+)$/);
  const tsMatch   = lines[3]?.match(/^Timestamp: (\d+)$/);
  if (!addrMatch || !tsMatch) return null;
  return { address: addrMatch[1]!, timestamp: parseInt(tsMatch[1]!, 10) };
}

// ----------------------------------------------------------------
// POST /api/verify/wallet-sign
// 验证钱包签名所有权（出金前可选）
//
// Headers: Authorization: Bearer <privy-access-token>   ← 必填
// Body: { address, message, signature, chain? }
//   - userId：可选，只做一致性校验；落库的 userId 由令牌推导
//   - address 必须是本账户名下已登记的平台钱包地址（KV 反查），否则 403
// ----------------------------------------------------------------
verifyRoutes.post('/wallet-sign', async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  const { address, message, signature, chain = 'SOL' } = body;

  const auth = await authenticateUser(c, body.userId);
  if (!auth.ok) return auth.res;
  const userId = auth.user.tradeAccountId;

  if (!address || !message || !signature) {
    return c.json({ error: 'address, message, signature are required' }, 400);
  }

  // ── 1. 消息格式校验 ─────────────────────────────────────────
  const parsed = parseWithdrawMessage(message);
  if (!parsed) {
    return c.json({ error: 'Invalid message format. Use buildWithdrawMessage() template.' }, 400);
  }

  // ── 2. 地址一致性校验 ────────────────────────────────────────
  const normalizeAddr = (a: string) => a.toLowerCase().trim();
  if (normalizeAddr(parsed.address) !== normalizeAddr(address)) {
    return c.json({ error: 'Address in message does not match address field.' }, 400);
  }

  // ── 3. 时间窗口校验（±5 分钟，防重放） ──────────────────────
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - parsed.timestamp) > 300) {
    return c.json({ error: 'Message timestamp expired. Please re-sign within 5 minutes.' }, 400);
  }

  // ── 4. 链上签名验证 ──────────────────────────────────────────
  const chainUpper = chain.toUpperCase();
  try {
    if (chainUpper === 'SOL' || chainUpper === 'SOLANA') {
      // Solana: nacl ed25519 验证
      // signature 为 base58 编码的 Uint8Array(64)
      // address   为 base58 编码的 PublicKey(32)
      const { PublicKey } = await import('@solana/web3.js');
      const nacl = await import('tweetnacl');

      // base58 → Uint8Array（借助 @solana/web3.js 内置的 bs58）
      const bs58 = await import('bs58');
      const msgBytes  = new TextEncoder().encode(message);
      const sigBytes  = bs58.default.decode(signature);
      const pubkeyBytes = new PublicKey(address).toBytes();

      const valid = nacl.default.sign.detached.verify(msgBytes, sigBytes, pubkeyBytes);
      if (!valid) {
        return c.json({ error: 'Solana signature verification failed.' }, 401);
      }
    } else if (['EVM', 'ETH', 'BSC', 'ARB', 'BASE', 'POLYGON'].includes(chainUpper)) {
      // EVM: EIP-191 personal_sign 验证（viem）
      const { verifyMessage } = await import('viem');
      const valid = await verifyMessage({
        address: address as `0x${string}`,
        message,
        signature: signature as `0x${string}`,
      });
      if (!valid) {
        return c.json({ error: 'EVM signature verification failed.' }, 401);
      }
    } else {
      return c.json({ error: `Unsupported chain: ${chain}. Supported: SOL, EVM/ETH/BSC/ARB/BASE` }, 400);
    }
  } catch (err: any) {
    console.error(`[verify/wallet-sign] Signature error:`, err);
    return c.json({ error: `Signature verification error: ${err.message}` }, 400);
  }

  // ── 5. 地址归属校验（签名只证明"我有这个地址的私钥"，不证明"这个地址是我的账户的"） ──
  //     没有这一步，攻击者用自己钱包签个名就能拿到绑定在他自己账户上的令牌 —— 而令牌本身
  //     是出金闸门，必须确保 address 落在本账户名下。映射缺失一律 fail closed。
  const kvPrefix: ChainPrefix = chainUpper === 'SOL' || chainUpper === 'SOLANA' ? 'solana' : 'evm';
  // 反查键由 server-wallet.ts / solana-wallet.ts / deposit-address.ts 写入。
  // EVM 地址大小写只是 EIP-55 校验和，KV 键却是大小写敏感的 —— 依次试原样 / 校验和 / 全小写，
  // 避免"地址其实是自己的、只是大小写不同"被误判成非法。Solana/TRON 是 base58，只能精确匹配。
  const addrCandidates: string[] = [address];
  if (kvPrefix === 'evm') {
    try {
      const { getAddress } = await import('viem');
      addrCandidates.push(getAddress(address));
    } catch {
      // 地址格式非法时前面的签名验证已经拦下了，这里静默跳过
    }
    addrCandidates.push(String(address).toLowerCase());
  }
  let ownerTradeAccountId: string | null | undefined;
  for (const candidate of addrCandidates) {
    ownerTradeAccountId = await c.env.KV?.get(`${kvPrefix}:wallet:by-address:${candidate}`);
    if (ownerTradeAccountId) break;
  }
  if (!ownerTradeAccountId) {
    console.error(`[verify/wallet-sign] ❌ address not registered: ${kvPrefix} ${address}`);
    return c.json({
      error: 'Address is not a registered wallet of this account. Only your own platform wallet can be used for verification.',
    }, 403);
  }
  if (String(ownerTradeAccountId) !== userId) {
    console.error(
      `[verify/wallet-sign] ❌ address owner mismatch: address=${address} owner=${ownerTradeAccountId} caller=${userId}`
    );
    return c.json({ error: 'Address does not belong to the authenticated user' }, 403);
  }
  const owns = await assertOwnsTradeAccount(c.env, auth.user.privyUserId, String(ownerTradeAccountId), kvPrefix);
  if (!owns.ok) {
    console.error(
      `[verify/wallet-sign] ❌ ownership assert failed: privyUser=${auth.user.privyUserId} tradeAccount=${ownerTradeAccountId}: ${owns.msg}`
    );
    const status = owns.status ?? 403;
    return c.json({ error: owns.msg ?? 'Address does not belong to the authenticated user' }, status);
  }

  console.log(`[verify/wallet-sign] ✅ Verified userId=${userId} address=${address} chain=${chain}`);

  const verifyCode = genVerifyCode();
  const now = Date.now();
  const otpId = genId('wsign');

  // Store as a verified OTP entry (purpose=wallet_sign)
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  await db.insert(otpVerifications).values({
    otpId,
    userId,
    purpose: 'wallet_sign',
    code: signature.slice(0, 20), // partial storage for audit
    expiresAt: new Date(now + TOKEN_TTL_MS),
    verifiedAt: new Date(now),
    verifyCode,
    createdAt: new Date(now),
  });

  return c.json({
    success: true,
    data: {
      verifyCode,
      expiresIn: TOKEN_TTL_MS / 1000,
      message: 'Wallet ownership verified',
    },
  });
});

// ----------------------------------------------------------------
// GET /api/verify/check-token
// 出金前检查令牌有效性
// Query: verifyCode
// ----------------------------------------------------------------
verifyRoutes.get('/check-token', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const verifyCode = c.req.query('verifyCode');

  if (!verifyCode) {
    return c.json({ error: 'verifyCode is required' }, 400);
  }

  const now = new Date();
  const rows = await db
    .select()
    .from(otpVerifications)
    .where(
      and(
        eq(otpVerifications.verifyCode, verifyCode),
        gte(otpVerifications.expiresAt, now)
      )
    )
    .limit(1);

  if (!rows.length) {
    return c.json({ success: true, data: { valid: false, reason: 'Token not found or expired' } });
  }

  return c.json({
    success: true,
    data: {
      valid: true,
      userId: rows[0]!.userId,
      purpose: rows[0]!.purpose,
      verifiedAt: rows[0]!.verifiedAt,
    },
  });
});

export default verifyRoutes;

/**
 * 供其他路由调用：Solana 出金签名内联验证
 * - 解析消息格式，检查 address === toAddress，验证 timestamp 在 5 分钟内
 * - 用 nacl ed25519 验证 walletSignature 确实来自 toAddress 对应的私钥
 * 返回 null 表示验证通过，返回错误字符串表示失败原因
 */
export async function verifySolanaWithdrawSignature(
  toAddress: string,
  message: string,
  walletSignature: string,
): Promise<string | null> {
  // 1. 解析消息格式
  const lines = message.split('\n');
  if (
    lines.length !== 4 ||
    lines[0] !== 'Mullet Finance' ||
    lines[1] !== 'Action: withdrawal'
  ) {
    return 'Invalid message format';
  }
  const addrMatch = lines[2]?.match(/^Address: (.+)$/);
  const tsMatch   = lines[3]?.match(/^Timestamp: (\d+)$/);
  if (!addrMatch || !tsMatch) return 'Invalid message format';

  // 2. 消息里的地址必须与 toAddress 一致
  if (addrMatch[1]!.trim().toLowerCase() !== toAddress.trim().toLowerCase()) {
    return 'Address in message does not match toAddress';
  }

  // 3. 时间窗口校验（±5 分钟防重放）
  const ts = parseInt(tsMatch[1]!, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > 300) {
    return 'Message timestamp expired, please re-sign';
  }

  // 4. nacl ed25519 签名验证
  try {
    const { PublicKey } = await import('@solana/web3.js');
    const nacl = await import('tweetnacl');
    const bs58 = await import('bs58');
    const msgBytes    = new TextEncoder().encode(message);
    const sigBytes    = bs58.default.decode(walletSignature);
    const pubkeyBytes = new PublicKey(toAddress).toBytes();
    const valid = nacl.default.sign.detached.verify(msgBytes, sigBytes, pubkeyBytes);
    if (!valid) return 'Solana signature verification failed';
  } catch (err: any) {
    return `Signature error: ${err.message}`;
  }

  return null; // 验证通过
}

/**
 * 供其他路由调用：验证 verifyCode 有效性并返回 userId
 * 返回 null 表示无效
 */
export async function validateVerifyCode(
  verifyCode: string,
  db: ReturnType<typeof drizzle>
): Promise<{ valid: boolean; userId?: string; purpose?: string }> {
  if (!verifyCode) return { valid: false };
  const now = new Date();
  const rows = await db
    .select()
    .from(otpVerifications)
    .where(
      and(
        eq(otpVerifications.verifyCode, verifyCode),
        gte(otpVerifications.expiresAt, now)
      )
    )
    .limit(1);

  if (!rows.length) return { valid: false };
  return { valid: true, userId: rows[0]!.userId, purpose: rows[0]!.purpose ?? undefined };
}
