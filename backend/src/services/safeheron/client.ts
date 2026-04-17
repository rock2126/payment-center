/**
 * Safeheron API Client
 *
 * 实现 Safeheron 的 RSA-2048 请求签名、AES 参数加密和响应验签。
 *
 * 依赖环境变量：
 *   SAFEHERON_API_KEY               — Safeheron Console 生成的 API Key
 *   SAFEHERON_RSA_PRIVATE_KEY       — 后端持有的 RSA 私钥（PEM）
 *   SAFEHERON_PLATFORM_PUBLIC_KEY   — Safeheron 平台公钥（PEM），用于加密 & 验签
 *   SAFEHERON_API_BASE_URL          — 默认 https://api.safeheron.com
 */

import type { Env } from '../../index';

// ─────────────────────────────────────────────────────────────────────────────
// Web Crypto helpers (Cloudflare Workers 原生支持)
// ─────────────────────────────────────────────────────────────────────────────

function pemToBuffer(pem: string): ArrayBuffer {
  const base64 = pem
    .replace(/-----BEGIN[\s\S]*?-----/, '')
    .replace(/-----END[\s\S]*?-----/, '')
    .replace(/\s/g, '');
  const binary = atob(base64);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i);
  return buf.buffer;
}

async function importRsaPrivateKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemToBuffer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function importRsaPublicKey(pem: string): Promise<CryptoKey> {
  // 平台公钥用于 OAEP 加密（AES key 加密）和签名验证
  return crypto.subtle.importKey(
    'spki',
    pemToBuffer(pem),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  );
}

async function importRsaVerifyKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki',
    pemToBuffer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
}

function toBase64(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

function fromBase64(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i);
  return buf.buffer;
}

/**
 * 生成 AES-256-CBC 密钥 + 随机 IV，返回 { key, iv }
 */
async function generateAesKey(): Promise<{ key: CryptoKey; iv: Uint8Array }> {
  const key = await crypto.subtle.generateKey({ name: 'AES-CBC', length: 256 }, true, ['encrypt', 'decrypt']) as CryptoKey;
  const iv = crypto.getRandomValues(new Uint8Array(16));
  return { key, iv };
}

/**
 * AES-256-CBC 加密 plaintext → base64 ciphertext
 */
async function aesEncrypt(plaintext: string, key: CryptoKey, iv: Uint8Array): Promise<string> {
  const enc = new TextEncoder();
  const ct = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, enc.encode(plaintext));
  return toBase64(ct);
}

/**
 * 用平台 RSA 公钥加密 AES key raw bytes → base64 encryptedKey
 */
async function rsaEncryptAesKey(aesKey: CryptoKey, platformPublicKey: CryptoKey): Promise<string> {
  const rawAes = await crypto.subtle.exportKey('raw', aesKey) as ArrayBuffer;
  const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, platformPublicKey, rawAes);
  return toBase64(encrypted);
}

/**
 * RSA-SHA256 签名 → base64
 */
async function rsaSign(privateKey: CryptoKey, data: string): Promise<string> {
  const enc = new TextEncoder();
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc.encode(data));
  return toBase64(sig);
}

/**
 * RSA-SHA256 验签
 */
async function rsaVerify(publicKey: CryptoKey, signature: string, data: string): Promise<boolean> {
  const enc = new TextEncoder();
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, fromBase64(signature), enc.encode(data));
}

// ─────────────────────────────────────────────────────────────────────────────
// SafeheronClient
// ─────────────────────────────────────────────────────────────────────────────

export interface SafeheronResponse<T = unknown> {
  code: number;
  message: string;
  bizContent?: string; // base64 AES-CBC 加密的 JSON（部分接口）
  data?: T;
}

export class SafeheronClient {
  private readonly apiKey: string;
  private readonly privateKeyPem: string;
  private readonly platformPublicKeyPem: string;
  private readonly baseUrl: string;

  constructor(env: Env) {
    this.apiKey = env.SAFEHERON_API_KEY ?? '';
    this.privateKeyPem = env.SAFEHERON_RSA_PRIVATE_KEY ?? '';
    this.platformPublicKeyPem = env.SAFEHERON_PLATFORM_PUBLIC_KEY ?? '';
    this.baseUrl = env.SAFEHERON_API_BASE_URL ?? 'https://api.safeheron.com';

    if (!this.apiKey || !this.privateKeyPem || !this.platformPublicKeyPem) {
      console.warn('[Safeheron] Missing API credentials – service will be unavailable');
    }
  }

  /**
   * 发起签名加密 POST 请求
   */
  async post<T = unknown>(path: string, params: Record<string, unknown>): Promise<T> {
    const privateKey = await importRsaPrivateKey(this.privateKeyPem);
    const platformPublicKey = await importRsaPublicKey(this.platformPublicKeyPem);

    const timestamp = Date.now().toString();
    const nonce = crypto.randomUUID().replace(/-/g, '');

    // 1. 序列化参数
    const bizContentJson = JSON.stringify(params);

    // 2. AES 加密 bizContent
    const { key: aesKey, iv } = await generateAesKey();
    const encryptedBizContent = await aesEncrypt(bizContentJson, aesKey, iv);
    const encryptedAesKey = await rsaEncryptAesKey(aesKey, platformPublicKey);
    const ivBase64 = toBase64(iv.buffer as ArrayBuffer);

    // 3. 构造签名原文: apiKey + timestamp + nonce + bizContent(明文)
    const signContent = `${this.apiKey}${timestamp}${nonce}${bizContentJson}`;
    const signature = await rsaSign(privateKey, signContent);

    const body = {
      apiKey: this.apiKey,
      timestamp,
      nonce,
      bizContent: encryptedBizContent,
      encryptedKey: encryptedAesKey,
      iv: ivBase64,
      sign: signature,
    };

    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`[Safeheron] HTTP ${res.status} ${res.statusText} for ${path}`);
    }

    const json = await res.json() as SafeheronResponse<T>;

    if (json.code !== 200) {
      throw new Error(`[Safeheron] API error ${json.code}: ${json.message}`);
    }

    return (json.data ?? json.bizContent) as T;
  }

  /**
   * 验证来自 Safeheron 的 webhook / Co-Signer 回调签名
   */
  async verifyCallback(body: string, signature: string): Promise<boolean> {
    try {
      const verifyKey = await importRsaVerifyKey(this.platformPublicKeyPem);
      return rsaVerify(verifyKey, signature, body);
    } catch {
      return false;
    }
  }
}

/**
 * 从 Env 创建 SafeheronClient 实例（无状态，可在每次请求中创建）
 */
export function createSafeheronClient(env: Env): SafeheronClient {
  return new SafeheronClient(env);
}
