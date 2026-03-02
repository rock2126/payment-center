/**
 * 出金安全验证 API
 *
 * POST /api/verify/send-otp      — 发送邮件/短信验证码
 * POST /api/verify/confirm-otp   — 核验验证码，返回一次性令牌
 * POST /api/verify/wallet-sign   — 验证钱包签名所有权（EVM/Solana）
 * GET  /api/verify/check-token   — 检查令牌是否有效（出金前调用）
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, gte } from 'drizzle-orm';
import { randomBytes, createHash } from 'crypto';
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

/** 生成 UUID-like ID */
function genId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

/** 生成 6 位数字 OTP */
function genOtp(): string {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

/** 生成验证成功令牌 */
function genVerifyToken(): string {
  return randomBytes(32).toString('hex');
}

// ----------------------------------------------------------------
// POST /api/verify/send-otp
// 发送验证码（当前为 mock 实现，实际接 SendGrid / SMS 服务商）
// Body: { userId: string, purpose?: string, email?: string }
// ----------------------------------------------------------------
verifyRoutes.post('/send-otp', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const body = await c.req.json();
  const { userId, purpose = 'withdrawal', email } = body;

  if (!userId) {
    return c.json({ error: 'userId is required' }, 400);
  }

  const code = genOtp();
  const now = Date.now();
  const otpId = genId('otp');

  const newOtp: NewOtpVerification = {
    otpId,
    userId,
    purpose,
    code,
    expiresAt: new Date(now + OTP_TTL_MS),
    createdAt: new Date(now),
  };

  await db.insert(otpVerifications).values(newOtp);

  // TODO: 接入真实邮件/短信发送服务
  // await sendEmail({ to: email, subject: 'Your withdrawal code', body: `Your code: ${code}` });
  console.log(`[verify/send-otp] OTP for userId=${userId} code=${code} (mock, not sent)`);

  return c.json({
    success: true,
    data: {
      otpId,
      // In production, NEVER return the code in response
      // For development: return code so devs can test without email
      ...(c.env.NODE_ENV === 'development' ? { code } : {}),
      expiresIn: OTP_TTL_MS / 1000,
      message: 'Verification code sent',
    },
  });
});

// ----------------------------------------------------------------
// POST /api/verify/confirm-otp
// 核验 OTP，返回一次性 verifyToken
// Body: { otpId: string, code: string }
// ----------------------------------------------------------------
verifyRoutes.post('/confirm-otp', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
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

  if (otp.code !== code) {
    return c.json({ error: 'Invalid verification code' }, 400);
  }

  // Mark as verified and issue a token
  const verifyToken = genVerifyToken();
  const tokenExpiresAt = new Date(Date.now() + TOKEN_TTL_MS);

  await db
    .update(otpVerifications)
    .set({
      verifiedAt: now,
      verifyToken,
      expiresAt: tokenExpiresAt, // extend expiry to token TTL
    })
    .where(eq(otpVerifications.otpId, otpId));

  return c.json({
    success: true,
    data: {
      verifyToken,
      expiresIn: TOKEN_TTL_MS / 1000,
      message: 'Verification successful',
    },
  });
});

// ----------------------------------------------------------------
// POST /api/verify/wallet-sign
// 验证钱包签名所有权（出金前可选）
// Body: { userId: string, address: string, message: string, signature: string, chain: string }
// ----------------------------------------------------------------
verifyRoutes.post('/wallet-sign', async (c) => {
  const body = await c.req.json();
  const { userId, address, message, signature, chain = 'SOL' } = body;

  if (!userId || !address || !message || !signature) {
    return c.json({ error: 'userId, address, message, signature are required' }, 400);
  }

  // TODO: 接入真实签名验证逻辑
  // EVM: ethers.verifyMessage(message, signature) === address
  // Solana: nacl.sign.detached.verify(...)
  // For now return mock success if all fields present

  console.log(`[verify/wallet-sign] userId=${userId} address=${address} chain=${chain} (mock verification)`);

  const verifyToken = genVerifyToken();
  const now = Date.now();
  const otpId = genId('wsign');

  // Store as a verified OTP entry (purpose=wallet_sign)
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  await db.insert(otpVerifications).values({
    otpId,
    userId,
    purpose: 'wallet_sign',
    code: signature.slice(0, 20), // partial storage for audit
    expiresAt: new Date(now + TOKEN_TTL_MS),
    verifiedAt: new Date(now),
    verifyToken,
    createdAt: new Date(now),
  });

  return c.json({
    success: true,
    data: {
      verifyToken,
      expiresIn: TOKEN_TTL_MS / 1000,
      message: 'Wallet ownership verified',
    },
  });
});

// ----------------------------------------------------------------
// GET /api/verify/check-token
// 出金前检查令牌有效性
// Query: verifyToken
// ----------------------------------------------------------------
verifyRoutes.get('/check-token', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const verifyToken = c.req.query('verifyToken');

  if (!verifyToken) {
    return c.json({ error: 'verifyToken is required' }, 400);
  }

  const now = new Date();
  const rows = await db
    .select()
    .from(otpVerifications)
    .where(
      and(
        eq(otpVerifications.verifyToken, verifyToken),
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
 * 供其他路由调用：验证 verifyToken 有效性并返回 userId
 * 返回 null 表示无效
 */
export async function validateVerifyToken(
  verifyToken: string,
  db: ReturnType<typeof drizzle>
): Promise<{ valid: boolean; userId?: string; purpose?: string }> {
  if (!verifyToken) return { valid: false };
  const now = new Date();
  const rows = await db
    .select()
    .from(otpVerifications)
    .where(
      and(
        eq(otpVerifications.verifyToken, verifyToken),
        gte(otpVerifications.expiresAt, now)
      )
    )
    .limit(1);

  if (!rows.length) return { valid: false };
  return { valid: true, userId: rows[0]!.userId, purpose: rows[0]!.purpose ?? undefined };
}
