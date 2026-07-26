/**
 * KMS Signing Routes
 * 
 * AWS KMS 签名 API 端点
 * 支持 Solana 和 TRON (secp256k1) 签名
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import { createKMSSigner, KMSSigner } from '../services/kms-signer';
import { createMultiSignerManager, MultiSignerManager } from '../services/multi-signer';
import { PrivyClient as PrivyServerClient } from '@privy-io/server-auth';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';
import { assertOwnsWalletId } from '../utils/wallet-ownership';

/**
 * 本文件的 Env 扩展：
 *   KMS_RAW_SIGN_ENABLED — 裸 hash 签名端点（POST /sign、POST /raw-sign）的总开关。
 *   缺省即关闭；只有显式设成字符串 'true' 才放行。
 *
 * TODO(index.ts): 把 `KMS_RAW_SIGN_ENABLED?: string;` 加到 Env interface
 *   （index.ts 由另一位 agent 负责，这里先用本地 Bindings 类型兜住类型检查）。
 */
type Bindings = Env & { KMS_RAW_SIGN_ENABLED?: string };

const app = new Hono<{ Bindings: Bindings }>();

/**
 * 裸 hash 签名端点的 kill-switch。
 *
 * 为什么需要：这两个端点接受任意 32 字节 hash 并直接签名（KMS DIGEST / Privy rawSign），
 * 服务端没有任何 raw_data 可以核对 —— 天生就是签名预言机。仓库 src/ 与前端都查不到调用方，
 * 但 backend/docs/PRIVATE_KEY_SECURITY.md 把它们写进了人工签名流程，所以不直接删除，
 * 改成默认关闭的显式开关：不需要时保持关闭，需要人工调试时再临时打开。
 */
function rawSignDisabled(env: Bindings): boolean {
  return env.KMS_RAW_SIGN_ENABLED !== 'true';
}

// ================================================================
// 鉴权中间件：所有 KMS 接口均需要 ADMIN_API_KEY
// ================================================================
app.use('*', async (c, next) => {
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
  return next();
});

// 缓存 KMS Signer 实例
let cachedKMSSigner: KMSSigner | null = null;
let cachedMultiSigner: MultiSignerManager | null = null;

function getKMSSigner(env: Env): KMSSigner | null {
  if (cachedKMSSigner) return cachedKMSSigner;
  
  if (!env.AWS_KMS_REGION || !env.AWS_KMS_KEY_ID || 
      !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    return null;
  }
  
  cachedKMSSigner = createKMSSigner({
    region: env.AWS_KMS_REGION,
    keyId: env.AWS_KMS_KEY_ID,
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
  });
  
  return cachedKMSSigner;
}

function getMultiSigner(env: Env): MultiSignerManager {
  if (cachedMultiSigner) return cachedMultiSigner;
  cachedMultiSigner = createMultiSignerManager(env);
  return cachedMultiSigner;
}

/**
 * GET /api/kms/status
 * 获取 KMS 签名器状态
 */
app.get('/status', async (c) => {
  const kmsSigner = getKMSSigner(c.env);
  const multiSigner = getMultiSigner(c.env);
  
  return c.json({
    kms: {
      enabled: !!kmsSigner,
      region: c.env.AWS_KMS_REGION || null,
      keyId: c.env.AWS_KMS_KEY_ID ? '***' + c.env.AWS_KMS_KEY_ID.slice(-8) : null,
    },
    multiSigner: {
      config: multiSigner.getConfig(),
      availableSigners: multiSigner.getAvailableSigners(),
    },
  });
});

/**
 * GET /api/kms/public-key
 * 获取 KMS 公钥
 */
app.get('/public-key', async (c) => {
  const kmsSigner = getKMSSigner(c.env);
  
  if (!kmsSigner) {
    return c.json({ error: 'KMS not configured' }, 503);
  }
  
  try {
    const publicKey = await kmsSigner.getPublicKey();
    const publicKeyHex = Array.from(publicKey).map(b => b.toString(16).padStart(2, '0')).join('');
    
    // 计算压缩公钥
    const x = publicKey.slice(1, 33);
    const y = publicKey.slice(33, 65);
    const prefix = (y[31]! & 1) === 0 ? '02' : '03';
    const compressedKeyHex = prefix + Array.from(x).map(b => b.toString(16).padStart(2, '0')).join('');
    
    return c.json({
      uncompressed: publicKeyHex,
      compressed: compressedKeyHex,
      format: 'secp256k1',
      keyId: c.env.AWS_KMS_KEY_ID ? '***' + c.env.AWS_KMS_KEY_ID.slice(-8) : null,
    });
  } catch (error) {
    console.error('[KMS] Failed to get public key:', error);
    return c.json({ 
      error: 'Failed to get public key',
      message: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

/**
 * POST /api/kms/sign
 * 使用 KMS 签名消息哈希（裸 hash，MessageType=DIGEST）
 *
 * 🔒 默认关闭：需要 KMS_RAW_SIGN_ENABLED='true' 才可用（见 rawSignDisabled）。
 *    仅供人工调试；仓库 src/ 与前端均无调用方。
 *
 * Body: {
 *   hash: string,  // Hex 格式的 32 字节消息哈希
 * }
 */
app.post('/sign', async (c) => {
  // 裸 hash 签名预言机：默认关闭，且对外表现为"不存在"，不暴露能力
  if (rawSignDisabled(c.env)) {
    return c.json({ error: 'Not found' }, 404);
  }

  // 验证用户身份（Privy Bearer token）
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401);
  }
  const userAccessToken = authHeader.substring(7);
  try {
    const privyServer = new PrivyServerClient(
      c.env.PRIVY_APP_ID || '',
      c.env.PRIVY_APP_SECRET || ''
    );
    const claims = await privyServer.verifyAuthToken(userAccessToken);
    console.log('[KMS Sign] User verified:', claims.userId);
  } catch {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const kmsSigner = getKMSSigner(c.env);

  if (!kmsSigner) {
    return c.json({ error: 'KMS not configured' }, 503);
  }

  try {
    const { hash } = await c.req.json() as { hash: string };
    
    if (!hash) {
      return c.json({ error: 'Missing hash parameter' }, 400);
    }
    
    // 解析 hex 哈希
    const cleanHash = hash.startsWith('0x') ? hash.slice(2) : hash;
    if (cleanHash.length !== 64) {
      return c.json({ error: 'Hash must be 32 bytes (64 hex chars)' }, 400);
    }
    
    const hashBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      hashBytes[i] = parseInt(cleanHash.slice(i * 2, i * 2 + 2), 16);
    }
    
    console.log('[KMS] Signing hash:', cleanHash.slice(0, 16) + '...');
    
    const result = await kmsSigner.signHash(hashBytes);
    
    const signatureHex = Array.from(result.signature).map(b => b.toString(16).padStart(2, '0')).join('');
    
    console.log('[KMS] ✅ Signature created');
    
    return c.json({
      signature: '0x' + signatureHex,
      r: '0x' + signatureHex.slice(0, 64),
      s: '0x' + signatureHex.slice(64, 128),
      success: true,
    });
  } catch (error) {
    console.error('[KMS] Signing error:', error);
    return c.json({
      error: 'Signing failed',
      message: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

/**
 * POST /api/kms/multi-sign
 * 多签名 API：同时使用 Privy 和 KMS 签名
 * 
 * Body: {
 *   walletId: string,           // Privy 钱包 ID
 *   hash: string,               // Hex 格式的消息哈希
 *   privyTransaction?: string,  // Base64 编码的 Privy 交易（可选）
 *   sponsor?: boolean,          // 是否使用 gas sponsorship
 * }
 */
app.post('/multi-sign', async (c) => {
  // 🔒 与 /sign、/raw-sign 同一开关：这同样是「调用方给一个 32 字节摘要就出签」的端点，
  //    对任意摘要出签等于一台签名机，默认关闭并返回 404（不对外暴露该能力的存在）。
  if (rawSignDisabled(c.env)) {
    return c.json({ error: 'Not found' }, 404);
  }

  const multiSigner = getMultiSigner(c.env);

  // 验证用户身份
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401);
  }

  const userAccessToken = authHeader.substring(7);

  try {
    // 验证 Privy token
    const privyServer = new PrivyServerClient(
      c.env.PRIVY_APP_ID || '',
      c.env.PRIVY_APP_SECRET || ''
    );
    const claims = await privyServer.verifyAuthToken(userAccessToken);
    console.log('[KMS Multi-Sign] User verified:', claims.userId);

    const { walletId, hash, privyTransaction, sponsor } = await c.req.json() as {
      walletId: string;
      hash: string;
      privyTransaction?: string;
      sponsor?: boolean;
    };

    if (!walletId || !hash) {
      return c.json({ error: 'Missing required parameters: walletId, hash' }, 400);
    }

    // 🔒 walletId 必须属于已登录用户。
    //    multiSign 既走 Privy 交易签名（Solana 语义的 sponsor）又走 KMS 摘要签名
    //    （secp256k1，EVM/TRON 语义），链不唯一 —— 所以三条链都试，只要有一条能证明
    //    这个 walletId 属于调用者就放行；全不通过则拒绝（fail-closed）。
    let ownership = await assertOwnsWalletId(c.env, claims.userId, walletId, 'solana');
    if (!ownership.ok) {
      for (const prefix of ['evm', 'tron'] as const) {
        const attempt = await assertOwnsWalletId(c.env, claims.userId, walletId, prefix);
        if (attempt.ok) {
          ownership = attempt;
          break;
        }
      }
    }
    if (!ownership.ok) {
      return c.json({ error: ownership.msg }, ownership.status);
    }

    // 解析哈希
    const cleanHash = hash.startsWith('0x') ? hash.slice(2) : hash;
    if (cleanHash.length !== 64) {
      return c.json({ error: 'Hash must be 32 bytes (64 hex chars)' }, 400);
    }
    
    const hashBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      hashBytes[i] = parseInt(cleanHash.slice(i * 2, i * 2 + 2), 16);
    }
    
    console.log('[KMS Multi-Sign] Starting multi-sign for wallet:', walletId);
    
    // 执行多签名
    const result = await multiSigner.multiSign(walletId, hashBytes, {
      privyTransaction,
      sponsor: sponsor ?? true,
    });
    
    // 格式化签名结果
    const signatures = result.signatures.map(sig => ({
      signer: sig.signer,
      success: sig.success,
      signature: sig.signature.length > 0 
        ? '0x' + Array.from(sig.signature).map(b => b.toString(16).padStart(2, '0')).join('')
        : null,
      txHash: sig.txHash || null,
      error: sig.error || null,
    }));
    
    return c.json({
      success: result.success,
      signatures,
      totalWeight: result.totalWeight,
      requiredWeight: result.requiredWeight,
      finalTxHash: result.finalTxHash,
    });
    
  } catch (error) {
    console.error('[KMS Multi-Sign] Error:', error);
    return c.json({
      error: 'Multi-sign failed',
      message: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

/**
 * POST /api/kms/raw-sign
 * 原始签名 API（用于 TRON 等链）
 * 同时使用 Privy rawSign 和 KMS
 *
 * 🔒 默认关闭：需要 KMS_RAW_SIGN_ENABLED='true' 才可用（见 rawSignDisabled）。
 * 🔒 walletId 必须属于 Bearer token 对应的用户（原来 claims.userId 只进了日志）。
 *
 * Body: {
 *   walletId: string,  // Privy 钱包 ID（必须是调用者名下的 TRON 钱包）
 *   hash: string,      // Hex 格式的交易哈希
 *   useBoth?: boolean, // 是否同时使用 Privy 和 KMS
 * }
 */
app.post('/raw-sign', async (c) => {
  // 裸 hash 签名预言机：默认关闭，且对外表现为"不存在"，不暴露能力
  if (rawSignDisabled(c.env)) {
    return c.json({ error: 'Not found' }, 404);
  }

  const multiSigner = getMultiSigner(c.env);

  // 验证用户身份
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401);
  }

  const userAccessToken = authHeader.substring(7);

  try {
    // 验证 Privy token
    const privyServer = new PrivyServerClient(
      c.env.PRIVY_APP_ID || '',
      c.env.PRIVY_APP_SECRET || ''
    );
    const claims = await privyServer.verifyAuthToken(userAccessToken);
    console.log('[KMS Raw-Sign] User verified:', claims.userId);

    const { walletId, hash, useBoth } = await c.req.json() as {
      walletId: string;
      hash: string;
      useBoth?: boolean;
    };

    if (!walletId || !hash) {
      return c.json({ error: 'Missing required parameters: walletId, hash' }, 400);
    }

    // 🔒 walletId 绑定到已认证用户，否则这就是"用别人钱包签任意 hash"
    const owns = await assertOwnsWalletId(c.env, claims.userId, walletId, 'tron');
    if (!owns.ok) {
      console.error(`[KMS Raw-Sign] ❌ wallet ownership denied: user=${claims.userId} walletId=${walletId}: ${owns.msg}`);
      const status = owns.status ?? 403;
      return c.json({ error: owns.msg ?? 'Wallet does not belong to the authenticated user' }, status);
    }

    console.log('[KMS Raw-Sign] Starting raw-sign for wallet:', walletId);

    const results: any[] = [];
    
    // Privy rawSign
    if (multiSigner.isSignerAvailable('privy')) {
      const privyResult = await multiSigner.rawSignWithPrivy(walletId, hash);
      results.push({
        signer: 'privy',
        success: privyResult.success,
        signature: privyResult.signature.length > 0
          ? '0x' + Array.from(privyResult.signature).map(b => b.toString(16).padStart(2, '0')).join('')
          : null,
        error: privyResult.error,
      });
    }
    
    // KMS sign (if useBoth or configured)
    if (useBoth && multiSigner.isSignerAvailable('kms')) {
      const cleanHash = hash.startsWith('0x') ? hash.slice(2) : hash;
      const hashBytes = new Uint8Array(32);
      for (let i = 0; i < 32; i++) {
        hashBytes[i] = parseInt(cleanHash.slice(i * 2, i * 2 + 2), 16);
      }
      
      const kmsResult = await multiSigner.signWithKMS(hashBytes);
      results.push({
        signer: 'kms',
        success: kmsResult.success,
        signature: kmsResult.signature.length > 0
          ? '0x' + Array.from(kmsResult.signature).map(b => b.toString(16).padStart(2, '0')).join('')
          : null,
        error: kmsResult.error,
      });
    }
    
    const success = results.some(r => r.success);
    
    return c.json({
      success,
      signatures: results,
    });
    
  } catch (error) {
    console.error('[KMS Raw-Sign] Error:', error);
    return c.json({
      error: 'Raw-sign failed',
      message: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

// ============================================
// secp256k1 纯 JavaScript 验证实现
// ============================================

// secp256k1 曲线参数
const SECP256K1 = {
  p: BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F'),
  n: BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141'),
  Gx: BigInt('0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798'),
  Gy: BigInt('0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8'),
};

function mod(a: bigint, m: bigint): bigint {
  const result = a % m;
  return result >= 0n ? result : result + m;
}

function modInverse(a: bigint, m: bigint): bigint | null {
  if (a === 0n) return null;
  a = mod(a, m);
  if (a === 0n) return null;
  
  let [old_r, r] = [a, m];
  let [old_s, s] = [1n, 0n];
  
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  
  if (old_r !== 1n) return null;
  return mod(old_s, m);
}

type Point = { x: bigint; y: bigint } | null;

function pointAdd(p1: Point, p2: Point): Point {
  if (p1 === null) return p2;
  if (p2 === null) return p1;
  
  const { p } = SECP256K1;
  
  if (p1.x === p2.x && p1.y === p2.y) {
    // Point doubling
    const denom = modInverse(mod(2n * p1.y, p), p);
    if (denom === null) return null;
    const s = mod(mod(3n * p1.x * p1.x, p) * denom, p);
    const x3 = mod(s * s - 2n * p1.x, p);
    const y3 = mod(s * (p1.x - x3) - p1.y, p);
    return { x: x3, y: y3 };
  }
  
  if (p1.x === p2.x) {
    return null; // Point at infinity
  }
  
  // Point addition
  const denom = modInverse(mod(p2.x - p1.x, p), p);
  if (denom === null) return null;
  const s = mod(mod(p2.y - p1.y, p) * denom, p);
  const x3 = mod(s * s - p1.x - p2.x, p);
  const y3 = mod(s * (p1.x - x3) - p1.y, p);
  return { x: x3, y: y3 };
}

function scalarMult(k: bigint, point: Point): Point {
  let result: Point = null;
  let addend: Point = point;
  
  while (k > 0n) {
    if (k & 1n) {
      result = pointAdd(result, addend);
    }
    addend = pointAdd(addend, addend);
    k >>= 1n;
  }
  
  return result;
}

function verifySecp256k1Signature(
  messageHash: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array
): boolean {
  try {
    // 解析签名
    const r = BigInt('0x' + Array.from(signature.slice(0, 32)).map(b => b.toString(16).padStart(2, '0')).join(''));
    const s = BigInt('0x' + Array.from(signature.slice(32, 64)).map(b => b.toString(16).padStart(2, '0')).join(''));
    
    // 验证 r, s 范围
    if (r <= 0n || r >= SECP256K1.n || s <= 0n || s >= SECP256K1.n) {
      return false;
    }
    
    // 解析公钥
    let pubX: bigint, pubY: bigint;
    if (publicKey[0] === 0x04 && publicKey.length === 65) {
      pubX = BigInt('0x' + Array.from(publicKey.slice(1, 33)).map(b => b.toString(16).padStart(2, '0')).join(''));
      pubY = BigInt('0x' + Array.from(publicKey.slice(33, 65)).map(b => b.toString(16).padStart(2, '0')).join(''));
    } else {
      return false; // 只支持未压缩公钥
    }
    
    // 解析消息哈希
    const z = BigInt('0x' + Array.from(messageHash).map(b => b.toString(16).padStart(2, '0')).join(''));
    
    // ECDSA 验证
    const sInv = modInverse(s, SECP256K1.n);
    if (sInv === null) return false;
    
    const u1 = mod(z * sInv, SECP256K1.n);
    const u2 = mod(r * sInv, SECP256K1.n);
    
    const G: Point = { x: SECP256K1.Gx, y: SECP256K1.Gy };
    const Q: Point = { x: pubX, y: pubY };
    
    const p1 = scalarMult(u1, G);
    const p2 = scalarMult(u2, Q);
    const R = pointAdd(p1, p2);
    
    if (R === null) return false;
    
    return mod(R.x, SECP256K1.n) === r;
  } catch {
    return false;
  }
}

/**
 * POST /api/kms/verify
 * 验证 secp256k1 签名
 * 
 * Body: {
 *   messageHash: string,  // Hex 格式的消息哈希
 *   signature: string,    // Hex 格式的签名 (64 字节 r+s)
 *   publicKey: string,    // Hex 格式的公钥 (65 字节未压缩)
 * }
 */
app.post('/verify', async (c) => {
  try {
    const { messageHash, signature, publicKey } = await c.req.json() as {
      messageHash: string;
      signature: string;
      publicKey: string;
    };
    
    if (!messageHash || !signature || !publicKey) {
      return c.json({ 
        success: false,
        error: 'Missing required parameters: messageHash, signature, publicKey' 
      }, 400);
    }
    
    // 解析 messageHash
    const cleanHash = messageHash.startsWith('0x') ? messageHash.slice(2) : messageHash;
    if (cleanHash.length !== 64) {
      return c.json({ 
        success: false,
        error: 'messageHash must be 32 bytes (64 hex chars)' 
      }, 400);
    }
    const hashBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      hashBytes[i] = parseInt(cleanHash.slice(i * 2, i * 2 + 2), 16);
    }
    
    // 解析 signature
    const cleanSig = signature.startsWith('0x') ? signature.slice(2) : signature;
    if (cleanSig.length !== 128) {
      return c.json({ 
        success: false,
        error: 'signature must be 64 bytes (128 hex chars)' 
      }, 400);
    }
    const sigBytes = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      sigBytes[i] = parseInt(cleanSig.slice(i * 2, i * 2 + 2), 16);
    }
    
    // 解析 publicKey
    const cleanPubKey = publicKey.startsWith('0x') ? publicKey.slice(2) : publicKey;
    if (cleanPubKey.length !== 130) {
      return c.json({ 
        success: false,
        error: 'publicKey must be 65 bytes uncompressed (130 hex chars starting with 04)' 
      }, 400);
    }
    const pubKeyBytes = new Uint8Array(65);
    for (let i = 0; i < 65; i++) {
      pubKeyBytes[i] = parseInt(cleanPubKey.slice(i * 2, i * 2 + 2), 16);
    }
    
    // 验证签名
    const valid = verifySecp256k1Signature(hashBytes, sigBytes, pubKeyBytes);
    
    return c.json({
      success: true,
      valid,
      details: {
        messageHashLength: hashBytes.length,
        signatureLength: sigBytes.length,
        publicKeyFormat: pubKeyBytes[0] === 0x04 ? 'uncompressed' : 'unknown',
      }
    });
    
  } catch (error) {
    console.error('[KMS Verify] Error:', error);
    return c.json({
      success: false,
      error: 'Verification failed',
      message: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

export default app;
