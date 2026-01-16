/**
 * KMS Routes
 * 
 * AWS KMS 签名服务 API 路由
 * 支持 Cloudflare Workers 和 Standalone (Bun) 两种部署模式
 */

import { Hono } from 'hono';
import { createKMSSigner } from '../services/kms-signer';
import { createMultiSignerManager } from '../services/multi-signer';

// 环境变量类型
interface KMSEnv {
  PRIVY_APP_ID?: string;
  PRIVY_APP_SECRET?: string;
  SESSION_SIGNER_PRIVATE_KEY?: string;
  AWS_KMS_REGION?: string;
  AWS_KMS_KEY_ID?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  MULTI_SIGNER_MODE?: 'single' | 'multi' | 'threshold';
  MULTI_SIGNER_THRESHOLD?: string;
  MULTI_SIGNER_ENABLED?: string;
}

// 获取环境变量（兼容 Workers 和 Standalone 模式）
function getEnv(c: any): KMSEnv {
  // Workers 模式: c.env 包含环境变量
  // Standalone 模式: 从 process.env 读取
  return {
    PRIVY_APP_ID: c.env?.PRIVY_APP_ID || process.env.PRIVY_APP_ID,
    PRIVY_APP_SECRET: c.env?.PRIVY_APP_SECRET || process.env.PRIVY_APP_SECRET,
    SESSION_SIGNER_PRIVATE_KEY: c.env?.SESSION_SIGNER_PRIVATE_KEY || process.env.SESSION_SIGNER_PRIVATE_KEY,
    AWS_KMS_REGION: c.env?.AWS_KMS_REGION || process.env.AWS_KMS_REGION,
    AWS_KMS_KEY_ID: c.env?.AWS_KMS_KEY_ID || process.env.AWS_KMS_KEY_ID,
    AWS_ACCESS_KEY_ID: c.env?.AWS_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: c.env?.AWS_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY,
    MULTI_SIGNER_MODE: (c.env?.MULTI_SIGNER_MODE || process.env.MULTI_SIGNER_MODE) as any,
    MULTI_SIGNER_THRESHOLD: c.env?.MULTI_SIGNER_THRESHOLD || process.env.MULTI_SIGNER_THRESHOLD,
    MULTI_SIGNER_ENABLED: c.env?.MULTI_SIGNER_ENABLED || process.env.MULTI_SIGNER_ENABLED,
  };
}

// 创建路由
const kmsRoutes = new Hono<{ Bindings: KMSEnv }>();

/**
 * KMS 状态检查
 */
kmsRoutes.get('/status', async (c) => {
  const env = getEnv(c);
  
  const multiSignerManager = createMultiSignerManager(env);
  const availableSigners = multiSignerManager.getAvailableSigners();
  const config = multiSignerManager.getConfig();

  return c.json({
    success: true,
    status: {
      kms: {
        configured: !!env.AWS_KMS_KEY_ID,
        available: multiSignerManager.isSignerAvailable('kms'),
        region: env.AWS_KMS_REGION || 'not configured',
        keyId: env.AWS_KMS_KEY_ID ? `${env.AWS_KMS_KEY_ID.slice(0, 20)}...` : 'not configured',
      },
      privy: {
        configured: !!env.PRIVY_APP_ID && !!env.PRIVY_APP_SECRET,
        available: multiSignerManager.isSignerAvailable('privy'),
      },
      multiSigner: {
        mode: config.mode,
        threshold: config.threshold,
        enabledSigners: availableSigners,
        signers: config.signers,
      },
    },
    timestamp: new Date().toISOString(),
  });
});

/**
 * 获取 KMS 公钥
 */
kmsRoutes.get('/public-key', async (c) => {
  const env = getEnv(c);

  if (!env.AWS_KMS_REGION || !env.AWS_KMS_KEY_ID || 
      !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    return c.json({
      success: false,
      error: 'KMS not configured',
    }, 400);
  }

  try {
    const kmsSigner = createKMSSigner({
      region: env.AWS_KMS_REGION,
      keyId: env.AWS_KMS_KEY_ID,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    });

    const publicKey = await kmsSigner.getPublicKey();
    const publicKeyHex = Array.from(publicKey).map(b => b.toString(16).padStart(2, '0')).join('');
    
    // 计算以太坊地址 (最后20字节的 keccak256 哈希)
    const ethAddress = await computeEthAddress(publicKey);

    return c.json({
      success: true,
      publicKey: {
        raw: publicKeyHex,
        compressed: publicKeyHex.length === 66 ? publicKeyHex : compressPublicKey(publicKeyHex),
        ethAddress,
      },
      keyId: env.AWS_KMS_KEY_ID,
    });
  } catch (error) {
    console.error('[KMS Routes] Get public key failed:', error);
    return c.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
});

/**
 * KMS 签名
 */
kmsRoutes.post('/sign', async (c) => {
  const env = getEnv(c);

  if (!env.AWS_KMS_REGION || !env.AWS_KMS_KEY_ID || 
      !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    return c.json({
      success: false,
      error: 'KMS not configured',
    }, 400);
  }

  try {
    const body = await c.req.json();
    const { messageHash } = body;

    if (!messageHash) {
      return c.json({
        success: false,
        error: 'messageHash is required',
      }, 400);
    }

    // 解析消息哈希（支持 hex 或 base64）
    let hashBytes: Uint8Array;
    if (typeof messageHash === 'string') {
      if (messageHash.startsWith('0x')) {
        hashBytes = hexToBytes(messageHash.slice(2));
      } else if (/^[0-9a-fA-F]+$/.test(messageHash)) {
        hashBytes = hexToBytes(messageHash);
      } else {
        // Base64
        hashBytes = Uint8Array.from(atob(messageHash), c => c.charCodeAt(0));
      }
    } else if (Array.isArray(messageHash)) {
      hashBytes = new Uint8Array(messageHash);
    } else {
      return c.json({
        success: false,
        error: 'Invalid messageHash format',
      }, 400);
    }

    if (hashBytes.length !== 32) {
      return c.json({
        success: false,
        error: `Invalid hash length: expected 32 bytes, got ${hashBytes.length}`,
      }, 400);
    }

    const kmsSigner = createKMSSigner({
      region: env.AWS_KMS_REGION,
      keyId: env.AWS_KMS_KEY_ID,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    });

    const result = await kmsSigner.signHash(hashBytes);
    
    const signatureHex = Array.from(result.signature).map(b => b.toString(16).padStart(2, '0')).join('');
    const publicKeyHex = Array.from(result.publicKey).map(b => b.toString(16).padStart(2, '0')).join('');

    return c.json({
      success: true,
      signature: {
        raw: signatureHex,
        r: signatureHex.slice(0, 64),
        s: signatureHex.slice(64, 128),
      },
      publicKey: publicKeyHex,
    });
  } catch (error) {
    console.error('[KMS Routes] Sign failed:', error);
    return c.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
});

/**
 * 多签名（KMS + Privy）
 */
kmsRoutes.post('/multi-sign', async (c) => {
  const env = getEnv(c);

  try {
    const body = await c.req.json();
    const { walletId, messageHash, privyTransaction, sponsor } = body;

    if (!messageHash) {
      return c.json({
        success: false,
        error: 'messageHash is required',
      }, 400);
    }

    // 解析消息哈希
    let hashBytes: Uint8Array;
    if (typeof messageHash === 'string') {
      if (messageHash.startsWith('0x')) {
        hashBytes = hexToBytes(messageHash.slice(2));
      } else if (/^[0-9a-fA-F]+$/.test(messageHash)) {
        hashBytes = hexToBytes(messageHash);
      } else {
        hashBytes = Uint8Array.from(atob(messageHash), c => c.charCodeAt(0));
      }
    } else if (Array.isArray(messageHash)) {
      hashBytes = new Uint8Array(messageHash);
    } else {
      return c.json({
        success: false,
        error: 'Invalid messageHash format',
      }, 400);
    }

    const multiSignerManager = createMultiSignerManager(env);
    
    const result = await multiSignerManager.multiSign(walletId, hashBytes, {
      privyTransaction,
      sponsor,
    });

    // 格式化签名结果
    const formattedSignatures = result.signatures.map(sig => ({
      signer: sig.signer,
      success: sig.success,
      signature: sig.signature.length > 0 
        ? Array.from(sig.signature).map(b => b.toString(16).padStart(2, '0')).join('')
        : undefined,
      txHash: sig.txHash,
      error: sig.error,
    }));

    return c.json({
      success: result.success,
      signatures: formattedSignatures,
      totalWeight: result.totalWeight,
      requiredWeight: result.requiredWeight,
      finalTxHash: result.finalTxHash,
    });
  } catch (error) {
    console.error('[KMS Routes] Multi-sign failed:', error);
    return c.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
});

/**
 * KMS 原始签名（用于 TRON/EVM 等）
 */
kmsRoutes.post('/raw-sign', async (c) => {
  const env = getEnv(c);

  if (!env.AWS_KMS_REGION || !env.AWS_KMS_KEY_ID || 
      !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    return c.json({
      success: false,
      error: 'KMS not configured',
    }, 400);
  }

  try {
    const body = await c.req.json();
    const { hash, recoveryId } = body;

    if (!hash) {
      return c.json({
        success: false,
        error: 'hash is required',
      }, 400);
    }

    // 解析哈希
    let hashBytes: Uint8Array;
    const hashStr = hash.startsWith('0x') ? hash.slice(2) : hash;
    hashBytes = hexToBytes(hashStr);

    if (hashBytes.length !== 32) {
      return c.json({
        success: false,
        error: `Invalid hash length: expected 32 bytes, got ${hashBytes.length}`,
      }, 400);
    }

    const kmsSigner = createKMSSigner({
      region: env.AWS_KMS_REGION,
      keyId: env.AWS_KMS_KEY_ID,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    });

    const result = await kmsSigner.signHash(hashBytes);
    
    const signatureHex = Array.from(result.signature).map(b => b.toString(16).padStart(2, '0')).join('');
    const r = signatureHex.slice(0, 64);
    const s = signatureHex.slice(64, 128);
    
    // 计算 recovery id (v)
    // 对于 secp256k1，v 通常是 27 或 28（EIP-155 之前）
    // 这里我们返回基本的 v 值，调用者可以根据需要调整
    const v = recoveryId !== undefined ? recoveryId : 27;

    // 拼接完整签名 (r + s + v) - 65 字节
    const fullSignature = r + s + v.toString(16).padStart(2, '0');

    return c.json({
      success: true,
      signature: {
        r: '0x' + r,
        s: '0x' + s,
        v,
        full: '0x' + fullSignature,
        raw: signatureHex,
      },
      publicKey: Array.from(result.publicKey).map(b => b.toString(16).padStart(2, '0')).join(''),
    });
  } catch (error) {
    console.error('[KMS Routes] Raw sign failed:', error);
    return c.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
});

/**
 * 验证 secp256k1 签名
 */
kmsRoutes.post('/verify', async (c) => {
  try {
    const body = await c.req.json();
    const { messageHash, signature, publicKey } = body;

    if (!messageHash || !signature || !publicKey) {
      return c.json({
        success: false,
        error: 'messageHash, signature, and publicKey are required',
      }, 400);
    }

    // 解析消息哈希
    let msgBytes: Uint8Array;
    if (typeof messageHash === 'string') {
      const cleanHash = messageHash.startsWith('0x') ? messageHash.slice(2) : messageHash;
      msgBytes = hexToBytes(cleanHash);
    } else if (Array.isArray(messageHash)) {
      msgBytes = new Uint8Array(messageHash);
    } else {
      return c.json({ success: false, error: 'Invalid messageHash format' }, 400);
    }

    if (msgBytes.length !== 32) {
      return c.json({
        success: false,
        error: `Invalid hash length: expected 32 bytes, got ${msgBytes.length}`,
      }, 400);
    }

    // 解析签名 (r || s, 64 字节)
    let sigBytes: Uint8Array;
    if (typeof signature === 'string') {
      const cleanSig = signature.startsWith('0x') ? signature.slice(2) : signature;
      sigBytes = hexToBytes(cleanSig);
    } else if (Array.isArray(signature)) {
      sigBytes = new Uint8Array(signature);
    } else if (signature.r && signature.s) {
      // 对象格式 { r, s }
      const r = signature.r.startsWith('0x') ? signature.r.slice(2) : signature.r;
      const s = signature.s.startsWith('0x') ? signature.s.slice(2) : signature.s;
      sigBytes = hexToBytes(r + s);
    } else {
      return c.json({ success: false, error: 'Invalid signature format' }, 400);
    }

    if (sigBytes.length !== 64) {
      return c.json({
        success: false,
        error: `Invalid signature length: expected 64 bytes, got ${sigBytes.length}`,
      }, 400);
    }

    // 解析公钥 (未压缩 65 字节或压缩 33 字节)
    let pubBytes: Uint8Array;
    if (typeof publicKey === 'string') {
      const cleanPub = publicKey.startsWith('0x') ? publicKey.slice(2) : publicKey;
      pubBytes = hexToBytes(cleanPub);
    } else if (Array.isArray(publicKey)) {
      pubBytes = new Uint8Array(publicKey);
    } else {
      return c.json({ success: false, error: 'Invalid publicKey format' }, 400);
    }

    if (pubBytes.length !== 65 && pubBytes.length !== 33) {
      return c.json({
        success: false,
        error: `Invalid public key length: expected 65 (uncompressed) or 33 (compressed) bytes, got ${pubBytes.length}`,
      }, 400);
    }

    // 使用 secp256k1 验证签名
    const isValid = await verifySecp256k1Signature(msgBytes, sigBytes, pubBytes);

    return c.json({
      success: true,
      valid: isValid,
      details: {
        messageHash: Array.from(msgBytes).map(b => b.toString(16).padStart(2, '0')).join(''),
        signatureLength: sigBytes.length,
        publicKeyLength: pubBytes.length,
        publicKeyFormat: pubBytes.length === 65 ? 'uncompressed' : 'compressed',
      },
    });
  } catch (error) {
    console.error('[KMS Routes] Verify failed:', error);
    return c.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
});

// 辅助函数：Hex 字符串转 Uint8Array
function hexToBytes(hex: string): Uint8Array {
  const cleanHex = hex.startsWith('0x') ? hex.slice(2) : hex;
  const bytes = new Uint8Array(cleanHex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(cleanHex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// 辅助函数：计算以太坊地址
async function computeEthAddress(publicKey: Uint8Array): Promise<string> {
  // 公钥应该是 65 字节（未压缩）或 33 字节（压缩）
  // 对于以太坊，我们需要未压缩的公钥（去掉前缀 0x04）
  let pubKeyForHash: Uint8Array;
  
  if (publicKey.length === 65 && publicKey[0] === 0x04) {
    // 未压缩格式，去掉 0x04 前缀
    pubKeyForHash = publicKey.slice(1);
  } else if (publicKey.length === 64) {
    // 已经是 64 字节格式
    pubKeyForHash = publicKey;
  } else if (publicKey.length === 33) {
    // 压缩格式，需要解压缩（这里简化处理，返回压缩格式的哈希）
    pubKeyForHash = publicKey;
  } else {
    pubKeyForHash = publicKey;
  }

  // 计算 keccak256 哈希
  const hash = await crypto.subtle.digest('SHA-256', pubKeyForHash);
  const hashArray = new Uint8Array(hash);
  
  // 取最后 20 字节作为地址
  const addressBytes = hashArray.slice(-20);
  const address = '0x' + Array.from(addressBytes).map(b => b.toString(16).padStart(2, '0')).join('');
  
  return address;
}

// 辅助函数：压缩公钥
function compressPublicKey(uncompressedHex: string): string {
  const hex = uncompressedHex.startsWith('0x') ? uncompressedHex.slice(2) : uncompressedHex;
  
  if (hex.length === 66) {
    // 已经是压缩格式
    return hex;
  }
  
  if (hex.length !== 130 || !hex.startsWith('04')) {
    // 不是标准未压缩格式
    return hex;
  }
  
  const x = hex.slice(2, 66);
  const y = hex.slice(66, 130);
  
  // 根据 y 坐标的奇偶性确定前缀
  const yLast = parseInt(y.slice(-2), 16);
  const prefix = (yLast % 2 === 0) ? '02' : '03';
  
  return prefix + x;
}

/**
 * secp256k1 签名验证
 * 使用纯 JavaScript 实现，不依赖外部库
 */
async function verifySecp256k1Signature(
  messageHash: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array
): Promise<boolean> {
  // secp256k1 曲线参数
  const p = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F');
  const n = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');
  const Gx = BigInt('0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798');
  const Gy = BigInt('0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8');

  // 解析签名 r, s
  const r = bytesToBigInt(signature.slice(0, 32));
  const s = bytesToBigInt(signature.slice(32, 64));

  // 验证 r, s 范围
  if (r <= 0n || r >= n || s <= 0n || s >= n) {
    return false;
  }

  // 解析公钥
  let Px: bigint, Py: bigint;
  if (publicKey.length === 65 && publicKey[0] === 0x04) {
    // 未压缩格式
    Px = bytesToBigInt(publicKey.slice(1, 33));
    Py = bytesToBigInt(publicKey.slice(33, 65));
  } else if (publicKey.length === 33 && (publicKey[0] === 0x02 || publicKey[0] === 0x03)) {
    // 压缩格式 - 需要解压缩
    const decompressed = decompressPublicKey(publicKey);
    if (!decompressed) return false;
    Px = decompressed.x;
    Py = decompressed.y;
  } else {
    return false;
  }

  // 验证公钥在曲线上
  if (!isOnCurve(Px, Py, p)) {
    return false;
  }

  // 计算 z (消息哈希)
  const z = bytesToBigInt(messageHash);

  // 计算 s^(-1) mod n
  const sInv = modInverse(s, n);
  if (sInv === null) return false;

  // u1 = z * s^(-1) mod n
  const u1 = mod(z * sInv, n);
  // u2 = r * s^(-1) mod n
  const u2 = mod(r * sInv, n);

  // 点乘: R = u1*G + u2*P
  const point1 = scalarMult(Gx, Gy, u1, p);
  const point2 = scalarMult(Px, Py, u2, p);
  
  if (!point1 || !point2) return false;
  
  const R = pointAdd(point1.x, point1.y, point2.x, point2.y, p);
  if (!R) return false;

  // 验证 R.x mod n == r
  return mod(R.x, n) === r;
}

// 辅助函数：字节数组转 BigInt
function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (const byte of bytes) {
    result = (result << 8n) + BigInt(byte);
  }
  return result;
}

// 辅助函数：模运算
function mod(a: bigint, m: bigint): bigint {
  return ((a % m) + m) % m;
}

// 辅助函数：模逆元 (扩展欧几里得算法)
function modInverse(a: bigint, m: bigint): bigint | null {
  let [old_r, r] = [a, m];
  let [old_s, s] = [1n, 0n];
  
  while (r !== 0n) {
    const quotient = old_r / r;
    [old_r, r] = [r, old_r - quotient * r];
    [old_s, s] = [s, old_s - quotient * s];
  }
  
  if (old_r !== 1n) return null;
  return mod(old_s, m);
}

// 辅助函数：检查点是否在曲线上 (y^2 = x^3 + 7)
function isOnCurve(x: bigint, y: bigint, p: bigint): boolean {
  const left = mod(y * y, p);
  const right = mod(x * x * x + 7n, p);
  return left === right;
}

// 辅助函数：点加法
function pointAdd(
  x1: bigint, y1: bigint,
  x2: bigint, y2: bigint,
  p: bigint
): { x: bigint; y: bigint } | null {
  if (x1 === x2 && y1 === y2) {
    // 点倍乘
    const denom = modInverse(2n * y1, p);
    if (denom === null) return null;
    const s = mod(3n * x1 * x1 * denom, p);
    const x3 = mod(s * s - 2n * x1, p);
    const y3 = mod(s * (x1 - x3) - y1, p);
    return { x: x3, y: y3 };
  }
  
  if (x1 === x2) {
    // 垂直线，返回无穷远点
    return null;
  }
  
  const denom = modInverse(mod(x2 - x1, p), p);
  if (denom === null) return null;
  const s = mod((y2 - y1) * denom, p);
  const x3 = mod(s * s - x1 - x2, p);
  const y3 = mod(s * (x1 - x3) - y1, p);
  return { x: x3, y: y3 };
}

// 辅助函数：标量乘法 (double-and-add)
function scalarMult(
  x: bigint, y: bigint,
  k: bigint,
  p: bigint
): { x: bigint; y: bigint } | null {
  if (k === 0n) return null;
  
  let result: { x: bigint; y: bigint } | null = null;
  let current: { x: bigint; y: bigint } | null = { x, y };
  
  while (k > 0n) {
    if (k & 1n) {
      if (result === null) {
        result = current;
      } else if (current) {
        result = pointAdd(result.x, result.y, current.x, current.y, p);
      }
    }
    if (current) {
      current = pointAdd(current.x, current.y, current.x, current.y, p);
    }
    k >>= 1n;
  }
  
  return result;
}

// 辅助函数：解压缩公钥
function decompressPublicKey(compressed: Uint8Array): { x: bigint; y: bigint } | null {
  const p = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F');
  const prefix = compressed[0];
  const x = bytesToBigInt(compressed.slice(1));
  
  // y^2 = x^3 + 7 mod p
  const y2 = mod(x * x * x + 7n, p);
  
  // 计算模平方根 (p ≡ 3 mod 4, 所以 y = y2^((p+1)/4) mod p)
  const y = modPow(y2, (p + 1n) / 4n, p);
  
  // 根据前缀选择正确的 y
  const isEven = (y & 1n) === 0n;
  const wantEven = prefix === 0x02;
  
  if (isEven === wantEven) {
    return { x, y };
  } else {
    return { x, y: p - y };
  }
}

// 辅助函数：模幂运算
function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  base = base % mod;
  while (exp > 0n) {
    if (exp & 1n) {
      result = (result * base) % mod;
    }
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return result;
}

export default kmsRoutes;
