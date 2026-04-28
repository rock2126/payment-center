/**
 * Safeheron API 测试脚本
 * 使用 Node.js Web Crypto 模拟 Cloudflare Workers 环境
 * 运行: node test-safeheron.mjs
 */
import { webcrypto } from 'crypto';
import fs from 'fs';

const crypto = webcrypto;

// ─── 凭证配置 ────────────────────────────────────────────────────────────────
const API_KEY = '3d00f37f050c4fc39781f110651f7ad6';
const BASE_URL = 'https://api.safeheron.com';

const PRIVATE_KEY_PEM = fs.readFileSync('/Users/jong-un/mullet-projects/safeheron_private.pem', 'utf8');

const PLATFORM_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAkZT6/WJ+VTf484z9mj4y
q0FsBToFiVQtGPQMqvEhkACw2oljS1fBIlzASUjHlLrDMxsuoP3xjCnrczw2jN4Q
Eh4RLE6+O90qPosM/1ZTA7PA8GarhyalK5TWZ+nSzIDZp09hqp1NNHz1s7FGn6m3
2MLlbzSajPq9lEYkHaXFftwRXILFHG1/WKy7fRU0WI1mxm27ObhQxK3cUGaHev3
59Zeks2eP1ZnvC0hQ/EcSBOENRILMe54H39B3IqKC6SxtK0r47/Lby5DQDLdHLVm
sjkkWf92A8hveB/LZ9+3iWhNzPGh6MR10BJ6tKog6mtXIv9p3Gwwat/D33EqLMjm
2affJlCiNOyieN6gT3I7EHeD8q1cZcM8in7MOad84yU7ZUDshn9uCEBCb1Gl7KRV
9XciEMeOe09qmZbCVEwjJNma1N8N0hbjp7PyAp6vzuxHtCw9MQRMVMYgipqqYCoE
lrMFouIyKrB5Z/7M2Kl0EKSo2AxhTwG0dyugLA1NrX1k+plHTf5yNv4G0P96sHnS
VfQuwYH09DmvTaxirtP38CGL9z4DLEgIeRih1IIQNre4HiFn8gh7l2Mfl9GFq64r
1YR9blYMlfUgvAIhF5Mr5445ASO3hFMIeeGml/d7/RMP6hAXKiqDTr4F5TQnJARO
S9Ywsdddy5Kd8rqu0nChUOg0CAwEAAQ==
-----END PUBLIC KEY-----`;

// ─── Crypto Helpers ───────────────────────────────────────────────────────────
function pemToBuffer(pem) {
  const base64 = pem
    .replace(/-----BEGIN[\s\S]*?-----/, '')
    .replace(/-----END[\s\S]*?-----/, '')
    .replace(/\s/g, '');
  const binary = atob(base64);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i);
  return buf.buffer;
}

function toBase64(buf) {
  return Buffer.from(buf).toString('base64');
}

function fromBase64(b64) {
  return Buffer.from(b64, 'base64').buffer;
}

async function generateAesKey() {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  return { key, iv };
}

async function aesEncrypt(plaintext, key, iv) {
  const enc = new TextEncoder();
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, enc.encode(plaintext));
  return toBase64(ct);
}

async function rsaEncryptAesKeyAndIv(aesKey, iv, platformPublicKey) {
  const rawAes = new Uint8Array(await crypto.subtle.exportKey('raw', aesKey));
  const combined = new Uint8Array(48);
  combined.set(rawAes, 0);
  combined.set(iv, 32);
  const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, platformPublicKey, combined);
  return toBase64(encrypted);
}

async function rsaSign(privateKey, data) {
  const enc = new TextEncoder();
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc.encode(data));
  return toBase64(sig);
}

async function rsaDecryptKeyAndIv(encryptedB64, privateKey) {
  const combined = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64(encryptedB64))
  );
  const aesKeyBytes = combined.slice(0, 32);
  const iv = combined.slice(32, 48);
  const aesKey = await crypto.subtle.importKey('raw', aesKeyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  return { aesKey, iv };
}

async function aesDecrypt(ciphertextB64, key, iv) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, fromBase64(ciphertextB64));
  return new TextDecoder().decode(pt);
}

// ─── Safeheron 请求 ───────────────────────────────────────────────────────────
async function safeheronRequest(path, bizContent) {
  // 导入密钥
  const privateKey = await crypto.subtle.importKey(
    'pkcs8', pemToBuffer(PRIVATE_KEY_PEM),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']
  );
  const platformPublicKey = await crypto.subtle.importKey(
    'spki', pemToBuffer(PLATFORM_PUBLIC_KEY_PEM),
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']
  );
  const decryptKey = await crypto.subtle.importKey(
    'pkcs8', pemToBuffer(PRIVATE_KEY_PEM),
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']
  );
  const verifyKey = await crypto.subtle.importKey(
    'spki', pemToBuffer(PLATFORM_PUBLIC_KEY_PEM),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
  );

  const timestamp = Date.now();
  const bizContentStr = JSON.stringify(bizContent);

  // 加密 bizContent
  const { key: aesKey, iv } = await generateAesKey();
  const encryptedBizContent = await aesEncrypt(bizContentStr, aesKey, iv);
  const encryptedKey = await rsaEncryptAesKeyAndIv(aesKey, iv, platformPublicKey);

  // 构造待签名字符串
  const signStr = `${API_KEY}${timestamp}${encryptedBizContent}`;
  const sig = await rsaSign(privateKey, signStr);

  const requestBody = {
    apiKey: API_KEY,
    timestamp,
    sig,
    key: encryptedKey,
    bizContent: encryptedBizContent,
    rsaType: 'ECB_OAEP',
    aesType: 'GCM_NOPADDING',
  };

  console.log(`\n🚀 POST ${BASE_URL}${path}`);
  const resp = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });

  const raw = await resp.json();
  console.log('📥 Raw response code:', raw.code, raw.message);

  if (raw.code !== 200) {
    console.error('❌ API Error:', raw);
    return raw;
  }

  // 解密响应
  const { aesKey: respAesKey, iv: respIv } = await rsaDecryptKeyAndIv(raw.key, decryptKey);
  const decrypted = await aesDecrypt(raw.bizContent, respAesKey, respIv);
  const result = JSON.parse(decrypted);
  console.log('✅ Decrypted bizContent:', JSON.stringify(result, null, 2));
  return result;
}

// ─── 测试用例 ─────────────────────────────────────────────────────────────────
async function main() {
  console.log('='.repeat(60));
  console.log('Safeheron API 连通性测试');
  console.log('='.repeat(60));

  try {
    // 测试1: 获取钱包账户列表
    console.log('\n【测试1】获取钱包账户列表');
    await safeheronRequest('/v1/account/list', {
      pageNumber: 1,
      pageSize: 10,
    });
  } catch (e) {
    console.error('❌ 测试1 失败:', e.message);
  }

  console.log('\n' + '='.repeat(60));
  console.log('测试完成');
}

main().catch(console.error);
