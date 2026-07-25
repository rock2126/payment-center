/**
 * Safeheron API Client
 *
 * 实现 Safeheron 的 RSA-4096 请求签名、AES-256-GCM 参数加密和响应解密验签。
 *
 * 官方文档: https://docs.safeheron.com/api/index.html
 * 请求加密方案：AES/GCM/NoPadding + RSA/ECB/OAEPWithSHA-256AndMGF1Padding
 *
 * 依赖环境变量：
 *   SAFEHERON_API_KEY               — Safeheron Console 生成的 API Key
 *   SAFEHERON_RSA_PRIVATE_KEY          — 后端持有的 RSA 私钥（PEM），用于 API 请求签名
 *   SAFEHERON_WEBHOOK_RSA_PRIVATE_KEY  — Webhook AES 解密私钥（PEM，可选，默认复用 SAFEHERON_RSA_PRIVATE_KEY）
 *   SAFEHERON_PLATFORM_PUBLIC_KEY   — Safeheron 平台公钥（PEM），用于加密 AES 密钥 & 验签 API 响应
 *   SAFEHERON_WEBHOOK_PUBLIC_KEY    — Safeheron Webhook 验签公钥（可选，默认复用 SAFEHERON_PLATFORM_PUBLIC_KEY）
 *   SAFEHERON_COSIGNER_PUBLIC_KEY   — Co-Signer 二进制程序的 RSA 公钥（PEM），用于验证 Co-Signer 回调
 *   SAFEHERON_CALLBACK_PRIVATE_KEY  — 回调服务私钥（PEM），用于签名 Co-Signer 响应（默认使用 SAFEHERON_RSA_PRIVATE_KEY）
 *   SAFEHERON_API_BASE_URL          — 默认 https://api.safeheron.vip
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

/** 导入 RSA 私钥用于 RSASSA-PKCS1-v1_5 签名（API 请求） */
async function importRsaSignKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemToBuffer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

/** 导入 RSA 私钥用于 RSA-OAEP 解密（接收 Safeheron 加密的 AES 密钥） */
async function importRsaDecryptKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemToBuffer(pem),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );
}

/** 导入 RSA 公钥用于 RSA-OAEP 加密（加密 AES 密钥发送给 Safeheron） */
async function importRsaEncryptKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki',
    pemToBuffer(pem),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  );
}

/** 导入 RSA 公钥用于 RSASSA-PKCS1-v1_5 验签（API 响应 + Webhook 验签） */
async function importRsaVerifyKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki',
    pemToBuffer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
}

async function rsaPublicKeyFingerprint(pem: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', pemToBuffer(pem));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

/** 导入 RSA 私钥用于 RSA-PSS 签名（Co-Signer V3 响应签名） */
async function importRsaPssSignKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemToBuffer(pem),
    { name: 'RSA-PSS', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

/** 导入 RSA 公钥用于 RSA-PSS 验签（Co-Signer V3 回调验签） */
async function importRsaPssVerifyKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki',
    pemToBuffer(pem),
    { name: 'RSA-PSS', hash: 'SHA-256' },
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
 * 标准 base64 合法性预检（验签/解码前用）。
 * 公开回调端点会被扫描器/错误调用方打入缺字段或乱码的 sig/bizContent，
 * 直接丢给 atob 会抛 InvalidCharacterError → 触发 console.error 告警刷屏。
 * 先在这里判掉，让上层静默 reject（console.warn 不进告警），正常请求行为不变。
 */
function isValidBase64(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0
    && s.length % 4 === 0
    && /^[A-Za-z0-9+/]*={0,2}$/.test(s);
}

/** 生成 AES-256-GCM 密钥 + 随机 16 字节 IV */
async function generateAesKey(): Promise<{ key: CryptoKey; iv: Uint8Array }> {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  ) as CryptoKey;
  const iv = crypto.getRandomValues(new Uint8Array(16));
  return { key, iv };
}

/** AES-256-GCM 加密 → base64（输出含 16 字节 auth tag） */
async function aesEncrypt(plaintext: string, key: CryptoKey, iv: Uint8Array): Promise<string> {
  const enc = new TextEncoder();
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: 128 },
    key,
    enc.encode(plaintext),
  );
  return toBase64(ct);
}

/** AES-256-GCM 解密 base64 密文 */
async function aesDecrypt(ciphertextB64: string, key: CryptoKey, iv: Uint8Array): Promise<string> {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, tagLength: 128 },
    key,
    fromBase64(ciphertextB64),
  );
  return new TextDecoder().decode(pt);
}

/**
 * 将 AES key（32字节）+ IV（16字节）= 48字节 RSA-OAEP 加密 → base64
 * 官方规范：encrypt(AES_KEY || IV) as `key` field
 */
async function rsaEncryptAesKeyAndIv(aesKey: CryptoKey, iv: Uint8Array, platformPublicKey: CryptoKey): Promise<string> {
  const rawAes = new Uint8Array(await crypto.subtle.exportKey('raw', aesKey) as ArrayBuffer);
  const combined = new Uint8Array(48);
  combined.set(rawAes, 0);  // bytes 0-31: AES-256 key
  combined.set(iv, 32);     // bytes 32-47: IV
  const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, platformPublicKey, combined);
  return toBase64(encrypted);
}

/** 用 RSA 私钥 RSA-OAEP 解密 `key` 字段，返回 AES key + IV */
async function rsaDecryptKeyAndIv(encryptedB64: string, privateKey: CryptoKey): Promise<{ aesKey: CryptoKey; iv: Uint8Array }> {
  const combined = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64(encryptedB64)),
  );
  const aesKeyBytes = combined.slice(0, 32);
  const iv = combined.slice(32, 48);
  const aesKey = await crypto.subtle.importKey('raw', aesKeyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  return { aesKey, iv };
}

/** SHA256WithRSA 签名 → base64 */
async function rsaSign(privateKey: CryptoKey, data: string): Promise<string> {
  const enc = new TextEncoder();
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc.encode(data));
  return toBase64(sig);
}

/** SHA256WithRSA 验签 */
async function rsaVerify(publicKey: CryptoKey, signature: string, data: string): Promise<boolean> {
  const enc = new TextEncoder();
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, fromBase64(signature), enc.encode(data));
}

/** RSA-PSS-SHA256 签名 → base64（Co-Signer V3 响应） */
async function rsaPssSign(privateKey: CryptoKey, data: string): Promise<string> {
  const enc = new TextEncoder();
  const sig = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 32 },
    privateKey,
    enc.encode(data),
  );
  return toBase64(sig);
}

/** RSA-PSS-SHA256 验签（Co-Signer V3 回调） */
async function rsaPssVerify(publicKey: CryptoKey, signature: string, data: string): Promise<boolean> {
  const enc = new TextEncoder();
  return crypto.subtle.verify(
    { name: 'RSA-PSS', saltLength: 32 },
    publicKey,
    fromBase64(signature),
    enc.encode(data),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** Safeheron 加密响应格式 */
export interface SafeheronEncryptedResponse {
  code: number;
  message: string;
  timestamp?: string;
  key?: string;        // RSA-OAEP 加密的 AES key+IV（48字节）
  bizContent?: string; // AES-GCM 加密的响应数据
  sig?: string;
  rsaType?: string;
  aesType?: string;
}

/** Safeheron Webhook 回调格式 */
export interface SafeheronWebhookBody {
  bizContent: string;
  key: string;
  timestamp: string;
  sig: string;
  rsaType?: string;
  aesType?: string;
  [field: string]: string | number | undefined;
}

export function buildSafeheronWebhookVerifyContent(webhookBody: SafeheronWebhookBody): string {
  return `bizContent=${webhookBody.bizContent}&key=${webhookBody.key}&timestamp=${webhookBody.timestamp}`;
}

/** Co-Signer V3 回调请求（来自 Co-Signer 二进制程序） */
export interface CosignerV3Request {
  bizContent: string;  // Base64(JSON({approvalId, type, detail}))，非 AES 加密
  timestamp: string;
  version: string;     // "v3"
  sig: string;         // RSA-PSS-SHA256 签名，用 Co-Signer 私钥签名
}

/** Co-Signer V3 bizContent 解码后的结构 */
export interface CosignerV3BizContent {
  approvalId: string;
  type: 'TRANSACTION' | 'MPC_SIGN' | 'WEB3_SIGN' | 'CALLBACK_TEST';
  detail?: TransactionApprovalDetail | Record<string, unknown>;
}

/** 交易审批详情 */
export interface TransactionApprovalDetail {
  txKey: string;
  txHash?: string;
  coinKey: string;
  txAmount: string;
  sourceAccountKey: string;
  sourceAccountType: string;
  destinationAccountKey?: string;
  destinationAccountType: string;
  destinationAddress?: string;
  transactionStatus: string;
  transactionSubStatus?: string;
  createTime?: number;
  note?: string;
  customerRefId?: string;
  estimateFee?: string;
  feeCoinKey?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// SafeheronClient
// ─────────────────────────────────────────────────────────────────────────────

/** 可选的凭证覆盖，用于构造绑定到另一个 Safeheron API 用户（如权限受限的 Gas Wallet key）的客户端 */
export interface SafeheronClientOverrides {
  apiKey?: string;
  privateKeyPem?: string;
  platformPublicKeyPem?: string;
  baseUrl?: string;
}

export class SafeheronClient {
  private readonly apiKey: string;
  private readonly privateKeyPem: string;
  private readonly webhookDecryptKeyPem: string;
  private readonly platformPublicKeyPem: string;
  private readonly webhookPublicKeyPem: string;
  private readonly cosignerPublicKeyPem: string;
  private readonly callbackPrivateKeyPem: string;
  private readonly baseUrl: string;

  constructor(env: Env, overrides?: SafeheronClientOverrides) {
    this.apiKey = overrides?.apiKey ?? env.SAFEHERON_API_KEY ?? '';
    this.privateKeyPem = overrides?.privateKeyPem ?? env.SAFEHERON_RSA_PRIVATE_KEY ?? '';
    this.webhookDecryptKeyPem = env.SAFEHERON_WEBHOOK_RSA_PRIVATE_KEY ?? this.privateKeyPem;
    this.platformPublicKeyPem = overrides?.platformPublicKeyPem ?? env.SAFEHERON_PLATFORM_PUBLIC_KEY ?? '';
    this.webhookPublicKeyPem = env.SAFEHERON_WEBHOOK_PUBLIC_KEY ?? this.platformPublicKeyPem;
    this.cosignerPublicKeyPem = env.SAFEHERON_COSIGNER_PUBLIC_KEY ?? '';
    this.callbackPrivateKeyPem = env.SAFEHERON_CALLBACK_PRIVATE_KEY ?? this.privateKeyPem;
    this.baseUrl = overrides?.baseUrl ?? env.SAFEHERON_API_BASE_URL ?? 'https://api.safeheron.vip';

    if (!this.apiKey || !this.privateKeyPem || !this.platformPublicKeyPem) {
      console.warn('[Safeheron] Missing API credentials – service will be unavailable');
    }
  }

  /**
   * 发起 AES-256-GCM 加密 POST 请求，自动解密 AES-GCM 加密的响应
   *
   * 请求格式（官方规范）：
   *   - bizContent: AES-GCM 加密的 JSON
   *   - key: RSA-OAEP 加密的 (AES_KEY || IV) 48字节
   *   - sig: SHA256WithRSA 签名，原文为 apiKey=...&bizContent=...&key=...&timestamp=...（字典序升序）
   *   - rsaType: ECB_OAEP
   *   - aesType: GCM_NOPADDING
   */
  async post<T = unknown>(path: string, params: Record<string, unknown>): Promise<T> {
    const signKey = await importRsaSignKey(this.privateKeyPem);
    const platformPublicKey = await importRsaEncryptKey(this.platformPublicKeyPem);
    const decryptKey = await importRsaDecryptKey(this.privateKeyPem);

    const timestamp = Date.now().toString();

    // 1. AES-256-GCM 加密 bizContent
    const bizContentJson = JSON.stringify(params);
    const { key: aesKey, iv } = await generateAesKey();
    const encryptedBizContent = await aesEncrypt(bizContentJson, aesKey, iv);

    // 2. 用平台公钥 RSA-OAEP 加密 AES key + IV（共 48 字节）
    const encryptedKey = await rsaEncryptAesKeyAndIv(aesKey, iv, platformPublicKey);

    // 3. 构造签名原文：按字典序升序排列（排除 rsaType/aesType）
    const signParams: Record<string, string> = {
      apiKey: this.apiKey,
      bizContent: encryptedBizContent,
      key: encryptedKey,
      timestamp,
    };
    const signContent = Object.keys(signParams).sort().map(k => `${k}=${signParams[k]}`).join('&');
    const signature = await rsaSign(signKey, signContent);

    // 4. 构造请求体
    const body = {
      apiKey: this.apiKey,
      timestamp,
      rsaType: 'ECB_OAEP',
      aesType: 'GCM_NOPADDING',
      bizContent: encryptedBizContent,
      key: encryptedKey,
      sig: signature,
    };

    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`[Safeheron] HTTP ${res.status} ${res.statusText} for ${path}: ${text}`);
    }

    const responseBody = await res.json() as SafeheronEncryptedResponse;

    if (responseBody.code !== 200) {
      // 带上 API key 指纹与请求路径，便于区分是哪个 key/哪类调用被策略拒绝（如 9028）
      throw new Error(`[Safeheron] API error ${responseBody.code}: ${responseBody.message} (path=${path}, apiKey=${this.apiKey.slice(0, 8)}…)`);
    }

    // 5. 解密响应：用我方私钥解密 key 字段 → AES key+IV → 解密 bizContent
    if (responseBody.key && responseBody.bizContent) {
      const { aesKey: respAesKey, iv: respIv } = await rsaDecryptKeyAndIv(responseBody.key, decryptKey);
      const plaintext = await aesDecrypt(responseBody.bizContent, respAesKey, respIv);
      return JSON.parse(plaintext) as T;
    }

    return responseBody as unknown as T;
  }

  /**
   * 验证并解密来自 Safeheron 的 Webhook 回调
   *
   * 官方规范：
    *   验签原文：bizContent=...&key=...&timestamp=...
   *   验签算法：SHA256WithRSA，使用 Safeheron Webhook RSA 公钥
   *   解密：用我方 RSA 私钥 RSA-OAEP 解密 key 字段 → AES key+IV → AES-GCM 解密 bizContent
   */
  async verifyAndDecryptWebhook(
    webhookBody: SafeheronWebhookBody,
  ): Promise<{ valid: boolean; payload?: unknown }> {
    let step = 'import-verify-key';
    try {
      // 预检：公开端点常被扫描器/错误调用方打入缺字段或乱码的 sig/key/bizContent，
      // 这些不是合法 base64，直接丢给 atob 会抛 → 触发 console.error 告警刷屏。
      // 静默拒绝（warn 不进告警），正常请求不受影响。
      if (!isValidBase64(webhookBody?.sig) || !isValidBase64(webhookBody?.key) || !isValidBase64(webhookBody?.bizContent)) {
        console.warn('[Safeheron] Webhook payload malformed (sig/key/bizContent not base64), rejecting silently');
        return { valid: false };
      }
      const verifyKey = await importRsaVerifyKey(this.webhookPublicKeyPem);
      step = 'verify-sig';
      const verifyContent = buildSafeheronWebhookVerifyContent(webhookBody);
      let valid = await rsaVerify(verifyKey, webhookBody.sig, verifyContent);
      if (!valid && this.platformPublicKeyPem && this.platformPublicKeyPem !== this.webhookPublicKeyPem) {
        step = 'verify-sig-platform-fallback';
        const platformVerifyKey = await importRsaVerifyKey(this.platformPublicKeyPem);
        valid = await rsaVerify(platformVerifyKey, webhookBody.sig, verifyContent);
        if (valid) {
          console.warn('[Safeheron] Webhook platform public key fallback accepted; update SAFEHERON_WEBHOOK_PUBLIC_KEY');
        }
      }
      if (!valid) {
        const [webhookKeyFingerprint, platformKeyFingerprint] = await Promise.all([
          rsaPublicKeyFingerprint(this.webhookPublicKeyPem),
          rsaPublicKeyFingerprint(this.platformPublicKeyPem),
        ]);
        console.warn('[Safeheron] Webhook sig invalid', {
          step,
          fields: Object.keys(webhookBody).sort(),
          webhookKeyFingerprint,
          platformKeyFingerprint,
        });
        return { valid: false };
      }
      step = 'import-decrypt-key';
      const decryptKey = await importRsaDecryptKey(this.webhookDecryptKeyPem);
      step = 'decrypt-aes-key';
      const { aesKey, iv } = await rsaDecryptKeyAndIv(webhookBody.key, decryptKey);
      step = 'aes-decrypt';
      const plaintext = await aesDecrypt(webhookBody.bizContent, aesKey, iv);
      return { valid: true, payload: JSON.parse(plaintext) };
    } catch (e) {
      console.error(`[Safeheron] Webhook verify/decrypt error at step=${step}:`, e);
      return { valid: false };
    }
  }

  /**
   * 验证 Co-Signer V3 回调签名（RSA-PSS-SHA256）并解码 bizContent
   *
   * 官方规范：
   *   验签原文：bizContent=...&timestamp=...&version=v3（字典序升序）
   *   验签算法：RSA-PSS-SHA256，使用 Co-Signer 公钥
   *   bizContent 是 Base64(JSON({approvalId, type, detail}))，非 AES 加密
   */
  async verifyCosignerCallback(
    request: CosignerV3Request,
  ): Promise<{ valid: boolean; bizContent?: CosignerV3BizContent }> {
    try {
      // fail-closed：这个签名门控真实 MPC 签名放行(APPROVE/REJECT)，未配置公钥时绝不能放行
      if (!this.cosignerPublicKeyPem) {
        console.error('[Safeheron] SAFEHERON_COSIGNER_PUBLIC_KEY not configured – rejecting Co-Signer callback');
        return { valid: false };
      }
      // 预检：扫描器/错误调用方打入的缺字段或乱码 sig/bizContent 不是合法 base64，
      // 直接验签/atob 会抛 → 触发 console.error 告警刷屏。静默拒绝（warn 不进告警）。
      if (!isValidBase64(request?.sig) || !isValidBase64(request?.bizContent)) {
        console.warn('[Safeheron] Co-Signer callback malformed (sig/bizContent not base64), rejecting silently');
        return { valid: false };
      }
      const verifyKey = await importRsaPssVerifyKey(this.cosignerPublicKeyPem);
      const verifyContent = `bizContent=${request.bizContent}&timestamp=${request.timestamp}&version=${request.version}`;
      const valid = await rsaPssVerify(verifyKey, request.sig, verifyContent);
      if (!valid) return { valid: false };

      const decoded = JSON.parse(atob(request.bizContent)) as CosignerV3BizContent;
      return { valid: true, bizContent: decoded };
    } catch (e) {
      console.error('[Safeheron] Co-Signer callback verify error:', e);
      return { valid: false };
    }
  }

  /**
   * 构造并签名 Co-Signer V3 审批响应（RSA-PSS-SHA256）
   *
   * 官方规范：
   *   签名原文：bizContent=...&code=...&message=...&timestamp=...&version=v3（字典序升序）
   *   签名算法：RSA-PSS-SHA256，使用回调服务私钥
   *   bizContent = Base64(JSON({approvalId, action}))
   */
  async buildCosignerResponse(approvalId: string, action: 'APPROVE' | 'REJECT'): Promise<Record<string, string>> {
    const timestamp = Date.now().toString();
    const bizContent = btoa(JSON.stringify({ approvalId, action }));
    const version = 'v3';
    const code = '200';
    const message = 'SUCCESS';

    // Safeheron V3 回调响应：对响应全部字段（bizContent/code/message/timestamp/version）
    // 按 key 字典序升序拼接成 `k=v&k=v`，再用回调私钥 RSA-PSS(salt=32) 签名。
    // 与官方 SDK coSignerConverter.responseV3convert 完全一致；签名私钥须匹配控制台回调公钥。
    const signParams: Record<string, string> = { bizContent, code, message, timestamp, version };
    const signContent = Object.keys(signParams).sort().map((k) => `${k}=${signParams[k]}`).join('&');

    const pssKey = await importRsaPssSignKey(this.callbackPrivateKeyPem);
    const sig = await rsaPssSign(pssKey, signContent);

    return { code, message, timestamp, bizContent, version, sig };
  }

  /**
   * @deprecated 请迁移到 verifyAndDecryptWebhook()
   * 保留供旧代码兼容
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

/**
 * 创建绑定到 Gas Wallet 专用 API Key 的 SafeheronClient 实例。
 *
 * 该 Key 在 Safeheron 控制台单独创建、权限受限（仅读取 + 发起/取消交易），
 * 与主账户的 SAFEHERON_API_KEY / SAFEHERON_RSA_PRIVATE_KEY 完全隔离，
 * 避免最小权限 key 的凭证污染出金/MUSD 主流程。
 *
 * 依赖环境变量：
 *   SAFEHERON_GAS_API_KEY               — Gas Wallet 专用 API Key
 *   SAFEHERON_GAS_RSA_PRIVATE_KEY       — 己方为该 API Key 生成的 RSA 私钥（PEM）
 *   SAFEHERON_GAS_PLATFORM_PUBLIC_KEY   — Safeheron 为该 API Key 下发的平台公钥（PEM）
 */
export function createSafeheronGasClient(env: Env): SafeheronClient {
  return new SafeheronClient(env, {
    apiKey: env.SAFEHERON_GAS_API_KEY,
    privateKeyPem: env.SAFEHERON_GAS_RSA_PRIVATE_KEY,
    platformPublicKeyPem: env.SAFEHERON_GAS_PLATFORM_PUBLIC_KEY,
  });
}
