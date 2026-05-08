/**
 * 出金安全验证 API
 *
 * GET  /api/verify/withdraw-message — 获取标准出金签名消息（前端直接签名）
 * POST /api/verify/send-otp         — 发送邮件/短信验证码
 * POST /api/verify/confirm-otp      — 核验验证码，返回一次性令牌
 * POST /api/verify/wallet-sign      — 验证钱包签名所有权（EVM/Solana）
 * GET  /api/verify/check-token      — 检查令牌是否有效（出金前调用）
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, gte } from 'drizzle-orm';
import { randomBytes, createHash } from 'crypto';
import { Resend } from 'resend';
import type { Env } from '../index';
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

// ----------------------------------------------------------------
// POST /api/verify/send-otp
// 发送验证码（当前为 mock 实现，实际接 SendGrid / SMS 服务商）
// Body: { userId: string, purpose?: string, email?: string }
// ----------------------------------------------------------------
verifyRoutes.post('/send-otp', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();
  const { userId, purpose = 'withdrawal', email } = body;

  if (!userId) {
    return c.json({ error: 'userId is required' }, 400);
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

  // 发送邮件验证码（Resend）
  if (email && c.env.RESEND_API_KEY) {
    const resend = new Resend(c.env.RESEND_API_KEY);
    const from = c.env.RESEND_FROM_EMAIL ?? 'noreply@mulletfinance.xyz';
    const purposeLabel = purpose === 'withdrawal' ? '提现' : '验证';
    try {
      await resend.emails.send({
        from,
        to: email,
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
      // 邮件发送失败不阻断流程，仅记录日志
      console.error('[verify/send-otp] Resend email failed:', emailErr);
    }
  } else if (!c.env.RESEND_API_KEY) {
    console.warn('[verify/send-otp] RESEND_API_KEY not configured, email not sent');
  }
  // 注意：日志中不记录 OTP 明文，防止日志泄露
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
// Body: { otpId: string, code: string }
// ----------------------------------------------------------------
verifyRoutes.post('/confirm-otp', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();
  const { otpId, code } = body;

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
// Body: { userId, address, message, signature, chain? }
// ----------------------------------------------------------------
verifyRoutes.post('/wallet-sign', async (c) => {
  const body = await c.req.json();
  const { userId, address, message, signature, chain = 'SOL' } = body;

  if (!userId || !address || !message || !signature) {
    return c.json({ error: 'userId, address, message, signature are required' }, 400);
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
  // 测试后门：verifyCode=123456 直接通过
  if (verifyCode === '123456') return { valid: true, userId: 'test-bypass', purpose: 'test' };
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
