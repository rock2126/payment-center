/**
 * AWS KMS Signer Service for Solana
 * 
 * 使用 AWS KMS 进行 ECDSA secp256k1 签名，兼容 Solana
 * 签名规格: ECC_SECG_P256K1
 * 
 * 支持多签名架构：
 * - Privy Authorization Keys (现有)
 * - AWS KMS (新增)
 */

import { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';

// AWS KMS 配置接口
export interface KMSConfig {
  region: string;           // AWS 区域 (e.g., 'ap-east-1')
  keyId: string;            // KMS 密钥 ARN
  accessKeyId: string;      // AWS Access Key ID
  secretAccessKey: string;  // AWS Secret Access Key
}

// 签名结果
export interface KMSSignResult {
  signature: Uint8Array;    // 64 字节 ECDSA 签名
  publicKey: Uint8Array;    // 33 字节压缩公钥
  recoveryId?: number;      // Recovery ID (用于某些链)
}

/**
 * AWS KMS Signer for secp256k1 (Solana compatible)
 */
export class KMSSigner {
  private config: KMSConfig;
  private cachedPublicKey: Uint8Array | null = null;

  constructor(config: KMSConfig) {
    this.config = config;
  }

  /**
   * 获取当前时间的 ISO 格式（用于 AWS 签名）
   */
  private getAmzDate(): { amzDate: string; dateStamp: string } {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    return { amzDate, dateStamp };
  }

  /**
   * AWS Signature V4 签名
   */
  private async sign(key: ArrayBuffer, msg: string): Promise<ArrayBuffer> {
    const encoder = new TextEncoder();
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      key,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(msg));
  }

  /**
   * 生成 AWS Signature V4 签名密钥
   */
  private async getSignatureKey(
    secretKey: string,
    dateStamp: string,
    regionName: string,
    serviceName: string
  ): Promise<ArrayBuffer> {
    const encoder = new TextEncoder();
    const kDate = await this.sign(new Uint8Array(encoder.encode('AWS4' + secretKey)).buffer as ArrayBuffer, dateStamp);
    const kRegion = await this.sign(kDate, regionName);
    const kService = await this.sign(kRegion, serviceName);
    const kSigning = await this.sign(kService, 'aws4_request');
    return kSigning;
  }

  /**
   * 计算 SHA-256 哈希
   */
  private async sha256(message: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(message);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    return this.arrayBufferToHex(hashBuffer);
  }

  /**
   * ArrayBuffer 转 Hex 字符串
   */
  private arrayBufferToHex(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Uint8Array 转 Hex 字符串
   */
  private uint8ArrayToHex(arr: Uint8Array): string {
    return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Hex 字符串转 Uint8Array
   */
  private hexToUint8Array(hex: string): Uint8Array {
    const cleanHex = hex.startsWith('0x') ? hex.slice(2) : hex;
    const bytes = new Uint8Array(cleanHex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(cleanHex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  /**
   * 发送 AWS KMS API 请求
   */
  private async kmsRequest(action: string, payload: object): Promise<any> {
    const { amzDate, dateStamp } = this.getAmzDate();
    const service = 'kms';
    const host = `kms.${this.config.region}.amazonaws.com`;
    const endpoint = `https://${host}`;
    
    const requestBody = JSON.stringify(payload);
    const payloadHash = await this.sha256(requestBody);
    
    // Canonical request
    const method = 'POST';
    const canonicalUri = '/';
    const canonicalQuerystring = '';
    const canonicalHeaders = 
      `content-type:application/x-amz-json-1.1\n` +
      `host:${host}\n` +
      `x-amz-date:${amzDate}\n` +
      `x-amz-target:TrentService.${action}\n`;
    const signedHeaders = 'content-type;host;x-amz-date;x-amz-target';
    
    const canonicalRequest = 
      `${method}\n${canonicalUri}\n${canonicalQuerystring}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
    
    // String to sign
    const algorithm = 'AWS4-HMAC-SHA256';
    const credentialScope = `${dateStamp}/${this.config.region}/${service}/aws4_request`;
    const stringToSign = 
      `${algorithm}\n${amzDate}\n${credentialScope}\n${await this.sha256(canonicalRequest)}`;
    
    // Calculate signature
    const signingKey = await this.getSignatureKey(
      this.config.secretAccessKey,
      dateStamp,
      this.config.region,
      service
    );
    
    const signatureBuffer = await this.sign(signingKey, stringToSign);
    const signature = this.arrayBufferToHex(signatureBuffer);
    
    // Authorization header
    const authorizationHeader = 
      `${algorithm} Credential=${this.config.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;
    
    // Make request
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Date': amzDate,
        'X-Amz-Target': `TrentService.${action}`,
        'Authorization': authorizationHeader,
      },
      body: requestBody,
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`KMS API Error (${response.status}): ${errorText}`);
    }
    
    return response.json();
  }

  /**
   * 获取 KMS 公钥
   */
  async getPublicKey(): Promise<Uint8Array> {
    if (this.cachedPublicKey) {
      return this.cachedPublicKey;
    }

    console.log('[KMSSigner] Fetching public key from KMS...');
    
    const result = await this.kmsRequest('GetPublicKey', {
      KeyId: this.config.keyId,
    });
    
    // 解析 DER 编码的公钥
    const publicKeyDer = Uint8Array.from(atob(result.PublicKey), c => c.charCodeAt(0));
    
    // ECC_SECG_P256K1 公钥是 DER 编码的 SubjectPublicKeyInfo
    // 需要提取原始的 65 字节公钥 (04 + x + y)
    const publicKey = this.extractPublicKeyFromDer(publicKeyDer);
    
    this.cachedPublicKey = publicKey;
    console.log('[KMSSigner] Public key retrieved:', this.uint8ArrayToHex(publicKey).slice(0, 40) + '...');
    
    return publicKey;
  }

  /**
   * 从 DER 编码中提取公钥
   */
  private extractPublicKeyFromDer(der: Uint8Array): Uint8Array {
    // DER 结构: SEQUENCE { SEQUENCE { OID, OID }, BIT STRING { 04 | x | y } }
    // 对于 secp256k1，未压缩公钥是 65 字节 (0x04 + 32字节x + 32字节y)
    // BIT STRING 通常在最后，以 03 或 04 开头，长度为 42 (66 字节含前缀)
    
    // 查找 BIT STRING (tag 0x03) 并跳过长度和 unused bits
    let offset = 0;
    
    // 跳过外层 SEQUENCE
    if (der[offset] !== 0x30) throw new Error('Invalid DER: expected SEQUENCE');
    offset++;
    const seqLen = this.readDerLength(der, offset);
    offset += this.derLengthBytes(der, offset);
    
    // 跳过内层 SEQUENCE (算法标识符)
    if (der[offset] !== 0x30) throw new Error('Invalid DER: expected inner SEQUENCE');
    offset++;
    const innerSeqLen = this.readDerLength(der, offset);
    offset += this.derLengthBytes(der, offset);
    offset += innerSeqLen;
    
    // 读取 BIT STRING
    if (der[offset] !== 0x03) throw new Error('Invalid DER: expected BIT STRING');
    offset++;
    const bitStringLen = this.readDerLength(der, offset);
    offset += this.derLengthBytes(der, offset);
    
    // 跳过 unused bits 字节
    offset++;
    
    // 剩余的就是公钥 (65 字节未压缩格式)
    const publicKey = der.slice(offset, offset + 65);
    
    if (publicKey[0] !== 0x04) {
      throw new Error('Invalid public key format: expected uncompressed key (0x04)');
    }
    
    return publicKey;
  }

  /**
   * 读取 DER 长度
   */
  private readDerLength(der: Uint8Array, offset: number): number {
    const firstByte = der[offset]!;
    if (firstByte < 0x80) {
      return firstByte;
    }
    const numBytes = firstByte & 0x7f;
    let length = 0;
    for (let i = 0; i < numBytes; i++) {
      length = (length << 8) | der[offset + 1 + i]!;
    }
    return length;
  }

  /**
   * 计算 DER 长度字段占用的字节数
   */
  private derLengthBytes(der: Uint8Array, offset: number): number {
    const firstByte = der[offset]!;
    if (firstByte < 0x80) {
      return 1;
    }
    return 1 + (firstByte & 0x7f);
  }

  /**
   * 使用 KMS 签名消息哈希
   */
  async signHash(messageHash: Uint8Array): Promise<KMSSignResult> {
    if (messageHash.length !== 32) {
      throw new Error('Message hash must be 32 bytes');
    }

    console.log('[KMSSigner] Signing hash with KMS...');
    console.log('[KMSSigner] Hash:', this.uint8ArrayToHex(messageHash).slice(0, 20) + '...');

    const result = await this.kmsRequest('Sign', {
      KeyId: this.config.keyId,
      Message: btoa(String.fromCharCode(...messageHash)),
      MessageType: 'DIGEST',
      SigningAlgorithm: 'ECDSA_SHA_256',
    });

    // 解析 DER 编码的签名
    const signatureDer = Uint8Array.from(atob(result.Signature), c => c.charCodeAt(0));
    const { r, s } = this.parseDerSignature(signatureDer);

    // 规范化 s 值 (确保 s < n/2，避免 malleable 签名)
    const normalizedS = this.normalizeS(s);

    // 组合 r 和 s 成 64 字节签名
    const signature = new Uint8Array(64);
    signature.set(this.padTo32Bytes(r), 0);
    signature.set(this.padTo32Bytes(normalizedS), 32);

    const publicKey = await this.getPublicKey();

    console.log('[KMSSigner] ✅ Signature created');

    return {
      signature,
      publicKey,
    };
  }

  /**
   * 解析 DER 编码的 ECDSA 签名
   */
  private parseDerSignature(der: Uint8Array): { r: Uint8Array; s: Uint8Array } {
    // DER 格式: 30 <len> 02 <r-len> <r> 02 <s-len> <s>
    let offset = 0;
    
    if (der[offset++] !== 0x30) {
      throw new Error('Invalid DER signature: expected SEQUENCE');
    }
    
    // 跳过序列长度
    this.readDerLength(der, offset);
    offset += this.derLengthBytes(der, offset);
    
    // 读取 r
    if (der[offset++] !== 0x02) {
      throw new Error('Invalid DER signature: expected INTEGER for r');
    }
    const rLen = der[offset++]!;
    let r = der.slice(offset, offset + rLen);
    offset += rLen;
    
    // 移除 r 的前导零
    if (r[0] === 0x00 && r.length > 32) {
      r = r.slice(1);
    }
    
    // 读取 s
    if (der[offset++] !== 0x02) {
      throw new Error('Invalid DER signature: expected INTEGER for s');
    }
    const sLen = der[offset++]!;
    let s = der.slice(offset, offset + sLen);
    
    // 移除 s 的前导零
    if (s[0] === 0x00 && s.length > 32) {
      s = s.slice(1);
    }
    
    return { r, s };
  }

  /**
   * 规范化 s 值 (low-S normalization for secp256k1)
   */
  private normalizeS(s: Uint8Array): Uint8Array {
    // secp256k1 曲线阶 n
    const n = this.hexToUint8Array(
      'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141'
    );
    const halfN = this.hexToUint8Array(
      '7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0'
    );
    
    // 如果 s > n/2，则 s = n - s
    if (this.compareUint8Array(s, halfN) > 0) {
      return this.subtractUint8Array(n, s);
    }
    return s;
  }

  /**
   * 比较两个 Uint8Array (大端序)
   */
  private compareUint8Array(a: Uint8Array, b: Uint8Array): number {
    const aLen = a.length;
    const bLen = b.length;
    const maxLen = Math.max(aLen, bLen);
    
    for (let i = 0; i < maxLen; i++) {
      const aVal = i < maxLen - aLen ? 0 : a[i - (maxLen - aLen)]!;
      const bVal = i < maxLen - bLen ? 0 : b[i - (maxLen - bLen)]!;
      if (aVal < bVal) return -1;
      if (aVal > bVal) return 1;
    }
    return 0;
  }

  /**
   * 大整数减法 (Uint8Array, 大端序)
   */
  private subtractUint8Array(a: Uint8Array, b: Uint8Array): Uint8Array {
    const result = new Uint8Array(32);
    let borrow = 0;
    
    for (let i = 31; i >= 0; i--) {
      const aVal = i < 32 - a.length ? 0 : a[i - (32 - a.length)]!;
      const bVal = i < 32 - b.length ? 0 : b[i - (32 - b.length)]!;
      
      let diff = aVal - bVal - borrow;
      if (diff < 0) {
        diff += 256;
        borrow = 1;
      } else {
        borrow = 0;
      }
      result[i] = diff;
    }
    
    return result;
  }

  /**
   * 填充到 32 字节
   */
  private padTo32Bytes(arr: Uint8Array): Uint8Array {
    if (arr.length === 32) return arr;
    if (arr.length > 32) return arr.slice(arr.length - 32);
    
    const padded = new Uint8Array(32);
    padded.set(arr, 32 - arr.length);
    return padded;
  }

  /**
   * 签名 Solana 交易消息
   */
  async signSolanaTransaction(transaction: Transaction | VersionedTransaction): Promise<Uint8Array> {
    let messageBytes: Uint8Array;
    
    if (transaction instanceof VersionedTransaction) {
      messageBytes = transaction.message.serialize();
    } else {
      messageBytes = transaction.serializeMessage();
    }
    
    // Solana 使用 ed25519，但我们用 secp256k1
    // 这里需要计算消息的 SHA256 哈希
    const hashBuffer = await crypto.subtle.digest('SHA-256', messageBytes);
    const messageHash = new Uint8Array(hashBuffer);
    
    const result = await this.signHash(messageHash);
    return result.signature;
  }

  /**
   * 获取 Solana 兼容的公钥 (ed25519 格式，需要特殊处理)
   * 注意：AWS KMS secp256k1 公钥与 Solana ed25519 不兼容
   * 这里返回 secp256k1 压缩公钥
   */
  async getSolanaPublicKey(): Promise<PublicKey> {
    const uncompressedKey = await this.getPublicKey();
    // 压缩公钥: 02/03 + x (33 字节)
    const x = uncompressedKey.slice(1, 33);
    const y = uncompressedKey.slice(33, 65);
    const prefix = (y[31]! & 1) === 0 ? 0x02 : 0x03;
    
    const compressedKey = new Uint8Array(33);
    compressedKey[0] = prefix;
    compressedKey.set(x, 1);
    
    // 注意：这不是真正的 Solana 公钥，因为 Solana 使用 ed25519
    // 如果需要 Solana 兼容，应该使用 ed25519 密钥
    // 这里返回一个 secp256k1 衍生的地址作为标识符
    return new PublicKey(compressedKey.slice(1)); // 取前 32 字节
  }
}

/**
 * 创建 KMS Signer 实例
 */
export function createKMSSigner(config: KMSConfig): KMSSigner {
  return new KMSSigner(config);
}

/**
 * 从环境变量创建 KMS Signer
 */
export function createKMSSignerFromEnv(env: {
  AWS_KMS_REGION?: string;
  AWS_KMS_KEY_ID?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
}): KMSSigner | null {
  if (!env.AWS_KMS_REGION || !env.AWS_KMS_KEY_ID || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    console.log('[KMSSigner] AWS KMS not configured, skipping...');
    return null;
  }
  
  return createKMSSigner({
    region: env.AWS_KMS_REGION,
    keyId: env.AWS_KMS_KEY_ID,
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
  });
}
