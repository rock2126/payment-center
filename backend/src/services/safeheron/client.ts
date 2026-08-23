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
 *   SAFEHERON_CALLBACK_MAX_SKEW_MS  — 回调时间戳容差（默认 90000000 ≈ 25h，覆盖 Safeheron 完整重试阶梯）
 *   SAFEHERON_SKIP_RESPONSE_SIG_VERIFY — 仅应急："true" 时跳过 API 响应验签（每次调用都会告警，勿常开）
 */

import type { Env } from '../../index';
import { SafeheronProviderError } from './errors';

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

/** SHA-256 十六进制摘要（回调 sig 落库去重用，避免整段签名进 D1） */
async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * 回调 timestamp 归一化为毫秒。
 * Safeheron 文档示例是 13 位毫秒（"1623038312088"），但为防对端改口径成秒级
 * 导致时效校验把 1970 年的时间当"过期"全量拒收，这里按位数兼容秒/毫秒两种。
 */
function parseCallbackTimestampMs(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e11 ? n * 1000 : n; // < 1e11 只能是秒级（1e11 秒 ≈ 公元 5138 年）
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

/**
 * 构造 API 响应验签原文（官方规范 references/AUTH.md "Response Verification & Decryption"）：
 *   按 key 字典序升序拼 `k=v&k=v`，排除 sig / rsaType / aesType，
 *   全字段齐全时即 `bizContent=...&code=...&key=...&message=...&timestamp=...`。
 * 与请求签名（post() 内 signParams）同一套约定：字典序、排除加密算法声明字段。
 * 只拼实际存在的字段（部分接口不返回 key/bizContent），值一律 String() 化（code 是数字）。
 */
export function buildSafeheronResponseVerifyContent(responseBody: SafeheronEncryptedResponse): string {
  const EXCLUDED = new Set(['sig', 'rsaType', 'aesType']);
  const src = responseBody as unknown as Record<string, unknown>;
  return Object.keys(src)
    .filter((k) => !EXCLUDED.has(k) && src[k] !== undefined && src[k] !== null)
    .sort()
    .map((k) => `${k}=${String(src[k])}`)
    .join('&');
}

/**
 * 验签原文候选：
 *   1) 响应里实际出现的全部字段（排除 sig/rsaType/aesType）——AUTH.md 字面口径；
 *   2) 官方文档逐字列出的固定五字段子集 `bizContent&code&key&message&timestamp`。
 * 两者在字段集一致时完全相同；只有对端多返回了未参与签名的字段（如 traceId）时才分叉。
 * 两个候选都必须由 Safeheron 私钥签出才可能通过，多试一个不降低安全性，
 * 但能避免"对端多加一个字段 → 我方所有托管调用全炸"的可用性事故。
 */
function safeheronResponseVerifyCandidates(responseBody: SafeheronEncryptedResponse): string[] {
  const all = buildSafeheronResponseVerifyContent(responseBody);
  const src = responseBody as unknown as Record<string, unknown>;
  const canonical = ['bizContent', 'code', 'key', 'message', 'timestamp']
    .filter((k) => src[k] !== undefined && src[k] !== null)
    .map((k) => `${k}=${String(src[k])}`)
    .join('&');
  return canonical && canonical !== all ? [all, canonical] : [all];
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
  detail?: TransactionApprovalDetail | MpcSignApprovalDetail | Record<string, unknown>;
  /** 官方文档里这层叫 customerContent（SDK 口径），实测 Co-Signer V3 走的是 detail；两者都兜住 */
  customerContent?: TransactionApprovalDetail | MpcSignApprovalDetail | Record<string, unknown>;
}

/**
 * MPC_SIGN 审批详情（references/js/COSIGNER.md「MPC_SIGN_APPROVAL Payload」）。
 * 关键点：dataList[].data 是【被签原始数据】——Ed25519 场景下就是序列化后的
 * Solana message hex（platform-payout.ts 送签的正是它），因此 Co-Signer 完全有能力
 * 反序列化出 源/目标/mint/金额 做实质校验，而不是只能盲批一个哈希。
 */
export interface MpcSignApprovalDetail {
  txKey?: string;
  customerRefId?: string;
  transactionStatus?: string;
  sourceAccountKey?: string;
  createTime?: number;
  signAlg?: string;                                      // Secp256k1 | Ed25519
  dataList?: Array<{ note?: string; data: string }>;      // 原始待签数据（hex）
  hashs?: Array<{ note?: string; hash: string }>;         // 仅哈希（无法还原语义 → 一律拒）
  customerExt1?: string;
  customerExt2?: string;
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

/** 回调重放缓存的一条记录（safeheron_callback_seen） */
export interface CallbackSeenRecord {
  kind: string;
  ref: string | null;
  decision: string | null;
  seenAt: number;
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
  /** 回调重放缓存所在库（与业务表同库，见 ensureCallbackSeenTable） */
  private readonly db?: D1Database;
  /** 回调时间戳容差（ms），超出即拒 */
  private readonly callbackMaxSkewMs: number;
  /** 应急开关：跳过 API 响应验签（默认 false，开启会持续告警） */
  private readonly skipResponseSigVerify: boolean;

  constructor(env: Env, overrides?: SafeheronClientOverrides) {
    this.db = env.D1_SAFEHERON_DATABASE;
    const skew = parseInt(String((env as any).SAFEHERON_CALLBACK_MAX_SKEW_MS ?? ''), 10);
    // 默认 25 小时，而不是 5 分钟。
    //
    // Safeheron 的失败重试阶梯是 30s→1m→5m→1h→12h→24h。文档没有说明重试是否重新签名、
    // 换新 timestamp；若沿用原始报文，5 分钟的窗口会把 1h 之后的 4 次重试全部判为过期丢弃
    // —— 那是漏账，代价远高于重放。而防重放这件事已经由 safeheron_callback_seen 的
    // sig 去重表兜住了，时间窗只是第二道，放宽它几乎不损失安全性。
    // 同步回调（Co-Signer）另有 ±5s 的响应时限约束，不受这个值影响。
    this.callbackMaxSkewMs = Number.isFinite(skew) && skew > 0 ? skew : 90_000_000;
    this.skipResponseSigVerify = String((env as any).SAFEHERON_SKIP_RESPONSE_SIG_VERIFY ?? '') === 'true';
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
  async post<T = unknown>(
    path: string,
    params: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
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
      signal: options.signal,
    });

    if (!res.ok) {
      // 对端错误正文可能回显请求标识或策略细节；异常只保留状态与端点，避免进入集中日志。
      await res.body?.cancel().catch(() => {});
      throw new SafeheronProviderError(
        'http',
        path,
        `[Safeheron] HTTP ${res.status} ${res.statusText} for ${path}`,
        undefined,
        res.status,
        res.status === 429 || res.status >= 500,
      );
    }

    const responseBody = await res.json() as SafeheronEncryptedResponse;

    // 4.5 响应验签（必须在解密前）——响应的 AES key 是用【我方公钥】加密的，
    // 任何能应答这个 HTTPS 请求的一方（自建代理 SAFEHERON_API_BASE_URL / 中间人 / DNS 劫持）
    // 都能伪造一个格式完全合法的加密响应；伪造的 /v1/transactions/mpcsign/one 结果会被
    // platform-payout.ts 直接拿去 addSignature + 广播。因此 sig 验不过一律抛错，不解密。
    if (responseBody.sig !== undefined) {
      await this.assertResponseSignature(responseBody, path);
    } else if (responseBody.key || responseBody.bizContent) {
      // 带密文载荷却没有 sig → 无法确认来源，fail-closed（这类响应才可能影响资金）
      throw new Error(`[Safeheron] Response missing sig for encrypted payload (path=${path}) – refusing to decrypt`);
    }

    if (responseBody.code !== 200) {
      // 注：错误响应若不带 sig 不会被上面拦下（无密文载荷、无资金影响），
      // 保证 9028/9001 这类业务码仍能按原样抛给调用方做回落/幂等判断。
      throw new SafeheronProviderError(
        'api',
        path,
        `[Safeheron] API error ${responseBody.code}: ${responseBody.message} (path=${path})`,
        responseBody.code,
        undefined,
        false,
      );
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
   * 校验 API 响应签名（SHA256WithRSA，Safeheron 平台公钥）——验不过直接抛。
   *
   * 原文口径见 buildSafeheronResponseVerifyContent（字典序、排除 sig/rsaType/aesType），
   * 与 post() 内请求签名同一套约定。
   *
   * SAFEHERON_SKIP_RESPONSE_SIG_VERIFY='true' 是应急逃生门（对端口径变更导致全量调用炸掉时
   * 先恢复业务），开启期间每次调用都 console.error 告警，绝不允许常态开启。
   */
  private async assertResponseSignature(responseBody: SafeheronEncryptedResponse, path: string): Promise<void> {
    if (this.skipResponseSigVerify) {
      console.error(`[Safeheron] ⚠️ SAFEHERON_SKIP_RESPONSE_SIG_VERIFY=true — API 响应验签已被跳过 (path=${path})，托管响应真实性此刻仅依赖 TLS，请尽快关闭`);
      return;
    }
    if (!this.platformPublicKeyPem) {
      throw new Error(`[Safeheron] SAFEHERON_PLATFORM_PUBLIC_KEY not configured – cannot verify response signature (path=${path})`);
    }
    const sig = responseBody.sig;
    if (!isValidBase64(sig)) {
      throw new Error(`[Safeheron] Response sig malformed (not base64) for ${path}`);
    }
    const candidates = safeheronResponseVerifyCandidates(responseBody);
    let valid = false;
    try {
      const verifyKey = await importRsaVerifyKey(this.platformPublicKeyPem);
      for (let i = 0; i < candidates.length && !valid; i++) {
        valid = await rsaVerify(verifyKey, sig, candidates[i]!);
        if (valid && i > 0) {
          console.warn(`[Safeheron] 响应验签用备用原文口径通过（候选#${i}，对端可能多返回了未签名字段）path=${path}`);
        }
      }
    } catch (e: any) {
      throw new Error(`[Safeheron] Response signature verify error for ${path}: ${e?.message ?? e}`);
    }
    if (!valid) {
      const fingerprint = await rsaPublicKeyFingerprint(this.platformPublicKeyPem).catch(() => 'unknown');
      throw new Error(
        `[Safeheron] Response signature INVALID for ${path} (platformKeyFingerprint=${fingerprint}, ` +
        `signedFields=${candidates[0]!.split('&').map((kv) => kv.split('=')[0]).join(',')}) – 拒绝解密响应`,
      );
    }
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
  ): Promise<{ valid: boolean; payload?: unknown; sigDigest?: string; reason?: string }> {
    let step = 'import-verify-key';
    try {
      // 预检：公开端点常被扫描器/错误调用方打入缺字段或乱码的 sig/key/bizContent，
      // 这些不是合法 base64，直接丢给 atob 会抛 → 触发 console.error 告警刷屏。
      // 静默拒绝（warn 不进告警），正常请求不受影响。
      if (!isValidBase64(webhookBody?.sig) || !isValidBase64(webhookBody?.key) || !isValidBase64(webhookBody?.bizContent)) {
        console.warn('[Safeheron] Webhook payload malformed (sig/key/bizContent not base64), rejecting silently');
        return { valid: false, reason: 'malformed' };
      }
      // 时效校验：timestamp 本来就在验签原文里（buildSafeheronWebhookVerifyContent），
      // 但此前无人比对当前时间 ⇒ 一份被抓到的合法签名体可以无限期重放。
      // 超出容差直接拒（默认 ±5min，与 privy-webhooks.ts 的 svix 时效校验同一套做法）。
      step = 'check-timestamp';
      const tsMs = parseCallbackTimestampMs(webhookBody?.timestamp);
      if (tsMs === null || Math.abs(Date.now() - tsMs) > this.callbackMaxSkewMs) {
        // 用 error 级别：Safeheron 失败重试排期为 30s→1m→5m→1h→12h→24h，若对端重试沿用
        // 原 timestamp，则 1h 之后的重试会被这里判过期丢弃（漏账）。必须能立刻看见，
        // 需要放宽时调 SAFEHERON_CALLBACK_MAX_SKEW_MS。
        console.error(`[Safeheron] Webhook timestamp out of range (ts=${webhookBody?.timestamp}, skewMs=${tsMs === null ? 'NaN' : Date.now() - tsMs}, allowed=±${this.callbackMaxSkewMs}) – rejected as replay/stale`);
        return { valid: false, reason: 'stale-timestamp' };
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
          // 保留这条回退（两把公钥都由 Safeheron 下发，不构成绕过；历史上 test/prod 环境
          // 曾出现只配了 SAFEHERON_PLATFORM_PUBLIC_KEY 的情况，去掉会直接漏账），
          // 但它确实扩大了可接受签名者集合 ⇒ 提到 error 级别，让告警群持续可见直到配置修正。
          console.error('[Safeheron] ⚠️ Webhook 验签走了 SAFEHERON_PLATFORM_PUBLIC_KEY 回退（本应用 SAFEHERON_WEBHOOK_PUBLIC_KEY）——可接受签名者集合被放大，请尽快把 Console 上的 Webhook 验签公钥配到 SAFEHERON_WEBHOOK_PUBLIC_KEY');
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
        return { valid: false, reason: 'bad-signature' };
      }
      step = 'import-decrypt-key';
      const decryptKey = await importRsaDecryptKey(this.webhookDecryptKeyPem);
      step = 'decrypt-aes-key';
      const { aesKey, iv } = await rsaDecryptKeyAndIv(webhookBody.key, decryptKey);
      step = 'aes-decrypt';
      const plaintext = await aesDecrypt(webhookBody.bizContent, aesKey, iv);
      step = 'digest-sig';
      const sigDigest = await sha256Hex(webhookBody.sig);
      return { valid: true, payload: JSON.parse(plaintext), sigDigest };
    } catch (e) {
      console.error(`[Safeheron] Webhook verify/decrypt error at step=${step}:`, e);
      return { valid: false, reason: `error:${step}` };
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 回调重放缓存（safeheron_callback_seen）
  //
  // 时效校验只把重放窗口压到 ±5min，窗口【内】的重放还得靠这张表拦：
  // 一份被抓到的合法入金回调重放进来，D1 交易行按 txKey 幂等不会重复写，
  // 但 handleDeposit()（金库→热钱包归集）没有自己的去重，会被再次触发。
  //
  // 语义分工：
  //   webhook 路径  — 处理【前】原子占位（claim），处理失败再释放（release）⇒ 并发重放只有一份能进业务；
  //   cosigner 路径 — 按 approvalId 记决定（记录后同 approvalId 的重复回调直接复用同一决定），
  //                   既拦重放又不会把 Co-Signer 的正常重试判成非法（REJECT 是终态，误拒代价高）。
  // 任何 D1 读写异常一律 fail-closed（抛给调用方 → 拒绝/要求重试），绝不"当作没重放"放行。
  // ───────────────────────────────────────────────────────────────────────────

  private static readonly CALLBACK_SEEN_DDL = `CREATE TABLE IF NOT EXISTS safeheron_callback_seen (
    sig_digest TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    ref TEXT,
    decision TEXT,
    seen_at INTEGER NOT NULL
  )`;

  private static readonly CALLBACK_SEEN_INDEX_DDL =
    `CREATE INDEX IF NOT EXISTS idx_sf_callback_seen_at ON safeheron_callback_seen (seen_at)`;

  private requireDb(): D1Database {
    if (!this.db) {
      throw new Error('[Safeheron] D1_SAFEHERON_DATABASE 未绑定 – 无法做回调重放校验（fail-closed）');
    }
    return this.db;
  }

  /**
   * 建表兜底：迁移（drizzle/safeheron/0001_cosigner_security_guards.sql）未执行时
   * 首次命中 "no such table" 就地补建，避免"忘跑迁移 → 所有回调 fail-closed 全拒"的线上事故。
   */
  private async withCallbackSeenTable<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e: any) {
      if (!/no such table/i.test(String(e?.message ?? e))) throw e;
      const db = this.requireDb();
      console.warn('[Safeheron] safeheron_callback_seen 不存在，就地补建（请补跑 0001 迁移）');
      await db.prepare(SafeheronClient.CALLBACK_SEEN_DDL).run();
      await db.prepare(SafeheronClient.CALLBACK_SEEN_INDEX_DDL).run();
      return await run();
    }
  }

  /**
   * 原子占位一条回调 sig（webhook 路径用）。
   * @returns claimed=true 表示首见、可以进业务；false 表示重放/重复投递，附已有记录。
   */
  async claimCallbackSig(sigDigest: string, kind: string, ref?: string | null): Promise<{ claimed: boolean; existing?: CallbackSeenRecord }> {
    const db = this.requireDb();
    return this.withCallbackSeenTable(async () => {
      const inserted = await db.prepare(
        `INSERT INTO safeheron_callback_seen (sig_digest, kind, ref, decision, seen_at)
         VALUES (?, ?, ?, NULL, ?) ON CONFLICT(sig_digest) DO NOTHING RETURNING sig_digest`,
      ).bind(sigDigest, kind, ref ?? null, Date.now()).first<{ sig_digest: string }>();
      if (inserted) return { claimed: true };
      const existing = await this.lookupCallbackSig(sigDigest);
      return { claimed: false, ...(existing ? { existing } : {}) };
    });
  }

  /** 释放占位（webhook 处理失败时调用，让 Safeheron 的重试还能进业务） */
  async releaseCallbackSig(sigDigest: string): Promise<void> {
    if (!this.db) return;
    try {
      await this.db.prepare('DELETE FROM safeheron_callback_seen WHERE sig_digest = ? AND decision IS NULL')
        .bind(sigDigest).run();
    } catch (e: any) {
      console.error(`[Safeheron] 释放回调占位失败 digest=${sigDigest.slice(0, 12)}…: ${e?.message ?? e}`);
    }
  }

  /** 查已记录的回调（sigDigest 或 `cosigner:{approvalId}` 这类逻辑键） */
  async lookupCallbackSig(sigDigest: string): Promise<CallbackSeenRecord | null> {
    const db = this.requireDb();
    return this.withCallbackSeenTable(async () => {
      const row = await db.prepare(
        'SELECT kind, ref, decision, seen_at AS seenAt FROM safeheron_callback_seen WHERE sig_digest = ? LIMIT 1',
      ).bind(sigDigest).first<{ kind: string; ref: string | null; decision: string | null; seenAt: number }>();
      return row ?? null;
    });
  }

  /** 记录/更新一条回调（含 Co-Signer 决定），供重放时复用同一结论 */
  async markCallbackSeen(sigDigest: string, kind: string, ref?: string | null, decision?: string | null): Promise<void> {
    const db = this.requireDb();
    await this.withCallbackSeenTable(async () => {
      await db.prepare(
        `INSERT INTO safeheron_callback_seen (sig_digest, kind, ref, decision, seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sig_digest) DO UPDATE SET
           decision = COALESCE(excluded.decision, safeheron_callback_seen.decision),
           ref = COALESCE(excluded.ref, safeheron_callback_seen.ref)`,
      ).bind(sigDigest, kind, ref ?? null, decision ?? null, Date.now()).run();
    });
    // 清理：只保留 48h（远大于 ±5min 时效窗口 + Safeheron 24h 重试排期），抽样触发省写入
    if (Math.random() < 0.05) {
      try {
        await db.prepare('DELETE FROM safeheron_callback_seen WHERE seen_at < ?')
          .bind(Date.now() - 48 * 3_600_000).run();
      } catch { /* 清理失败无害 */ }
    }
  }

  /** 供 Co-Signer 路径按 approvalId 做幂等的逻辑键 */
  static cosignerSeenKey(approvalId: string): string {
    return `cosigner:${approvalId}`;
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
  ): Promise<{ valid: boolean; bizContent?: CosignerV3BizContent; sigDigest?: string; reason?: string }> {
    try {
      // fail-closed：这个签名门控真实 MPC 签名放行(APPROVE/REJECT)，未配置公钥时绝不能放行
      if (!this.cosignerPublicKeyPem) {
        console.error('[Safeheron] SAFEHERON_COSIGNER_PUBLIC_KEY not configured – rejecting Co-Signer callback');
        return { valid: false, reason: 'no-cosigner-public-key' };
      }
      // 预检：扫描器/错误调用方打入的缺字段或乱码 sig/bizContent 不是合法 base64，
      // 直接验签/atob 会抛 → 触发 console.error 告警刷屏。静默拒绝（warn 不进告警）。
      if (!isValidBase64(request?.sig) || !isValidBase64(request?.bizContent)) {
        console.warn('[Safeheron] Co-Signer callback malformed (sig/bizContent not base64), rejecting silently');
        return { valid: false, reason: 'malformed' };
      }
      // 时效校验：timestamp 在验签原文里，但此前无人比对当前时间 ⇒ 抓到一份合法回调即可
      // 无限期重放（重放一次 = 再放行一次金库签名）。Co-Signer 本身还要求我方响应在其
      // 系统时间 ±5s 内，所以正常流量的时间戳永远是新的，容差 ±5min 足够宽松。
      const tsMs = parseCallbackTimestampMs(request?.timestamp);
      if (tsMs === null || Math.abs(Date.now() - tsMs) > this.callbackMaxSkewMs) {
        console.error(`[Safeheron] Co-Signer callback timestamp out of range (ts=${request?.timestamp}, allowed=±${this.callbackMaxSkewMs}) – rejected as replay/stale`);
        return { valid: false, reason: 'stale-timestamp' };
      }
      const verifyKey = await importRsaPssVerifyKey(this.cosignerPublicKeyPem);
      const verifyContent = `bizContent=${request.bizContent}&timestamp=${request.timestamp}&version=${request.version}`;
      const valid = await rsaPssVerify(verifyKey, request.sig, verifyContent);
      if (!valid) return { valid: false, reason: 'bad-signature' };

      const decoded = JSON.parse(atob(request.bizContent)) as CosignerV3BizContent;
      const sigDigest = await sha256Hex(request.sig);
      return { valid: true, bizContent: decoded, sigDigest };
    } catch (e) {
      console.error('[Safeheron] Co-Signer callback verify error:', e);
      return { valid: false, reason: 'error' };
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
