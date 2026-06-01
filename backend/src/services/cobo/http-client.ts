import * as nacl from "tweetnacl";

// TODO(tech-debt): Cobo WaaS 2.0 正在被 Safeheron 替代。
// 目前仍活跃使用：充値/提现（privy-routes.ts）、跨链桥接执行（debridge-bridge.ts）。
// 迁移计划：将这两个场景切换到 Safeheron Transaction API 后删除此目录。

export interface CoboHttpConfig {
  apiKey: string;
  apiSecret: string;
  baseUrl: string;
  webhookPubkey?: string; // Cobo Portal 公钥，用于验证 Webhook 签名
}

/**
 * Cobo HTTP Client - 使用 fetch API 直接调用 Cobo REST API
 * 兼容 Cloudflare Workers 环境
 */
export class CoboHttpClient {
  private config: CoboHttpConfig;
  private derivedPublicKey: string;

  constructor(config: CoboHttpConfig) {
    this.config = config;
    
    // 从 API Secret (seed) 派生公钥
    const seed = new Uint8Array(
      config.apiSecret.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
    );
    const keyPair = nacl.sign.keyPair.fromSeed(seed);
    this.derivedPublicKey = Array.from(keyPair.publicKey)
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
    
    console.log("CoboHttpClient initialized");
    console.log("  Configured API_KEY:", config.apiKey);
    console.log("  Derived public key:", this.derivedPublicKey);
    console.log("  Keys match:", this.derivedPublicKey === config.apiKey);
  }

  /**
   * 生成请求签名（严格按照 Cobo SDK 实现）
   * 
   * SDK 实现参考:
   * 1. strToSign = [method, path, nonce, queryString, body].join('|')
   * 2. hash2 = SHA256(SHA256(strToSign))
   * 3. secretKey = keyPair.secretKey (64 bytes, 由 fromSeed 自动生成)
   * 4. signature = Ed25519.sign(hash2, secretKey)
   */
  private async generateSignature(
    method: string,
    path: string,
    nonce: string,
    queryString: string,
    body?: any
  ): Promise<string> {
    // 1. 构造签名消息 (SDK: [method, path, nonce, queryString, body].join('|'))
    const bodyStr = body ? JSON.stringify(body) : "";
    const strToSign = [method.toUpperCase(), path, nonce, queryString, bodyStr].join('|');
    
    console.log("strToSign:", strToSign);
    
    // 2. 双重 SHA256 哈希 (Web Crypto API)
    const encoder = new TextEncoder();
    const hash1Bytes = await crypto.subtle.digest('SHA-256', encoder.encode(strToSign));
    const hash2Bytes = await crypto.subtle.digest('SHA-256', hash1Bytes);
    const hash2 = new Uint8Array(hash2Bytes);
    
    const hash2Hex = Array.from(hash2).map(b => b.toString(16).padStart(2, '0')).join('');
    console.log("hash2:", hash2Hex);
    
    // 3. 从私钥 seed 派生密钥对
    const seed = new Uint8Array(
      this.config.apiSecret.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
    );
    const keyPair = nacl.sign.keyPair.fromSeed(seed);
    
    // 4. 使用 keyPair.secretKey 进行签名 (64 字节, 包含 seed + public key)
    // 不需要手动拼接！fromSeed() 已经返回了完整的 secretKey
    const signature = nacl.sign.detached(hash2, keyPair.secretKey);
    
    // 5. 转换为 hex 字符串
    return Array.from(signature)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  /**
   * 验证 Webhook 签名
   * Cobo 使用 Ed25519 签名验证 webhook 回调的真实性
   * 
   * 签名验证流程（Cobo 官方文档）:
   * 1. 构造消息: timestamp|rawBody
   * 2. 双重 SHA256 哈希: hash2 = SHA256(SHA256(message))
   * 3. 使用 Cobo Portal 公钥验证签名
   * 
   * @param timestamp - BIZ-TIMESTAMP header
   * @param signature - BIZ-RESP-SIGNATURE header  
   * @param rawBody - 原始请求体（字符串）
   */
  async verifyWebhookSignature(
    timestamp: string,
    signature: string,
    rawBody: string
  ): Promise<boolean> {
    try {
      // 检查 webhookPubkey 是否配置
      if (!this.config.webhookPubkey) {
        console.error("COBO_WEBHOOK_PUBKEY not configured");
        return false;
      }
      
      // 1. 构造待验证消息: rawBody|timestamp（注意顺序！）
      const message = `${rawBody}|${timestamp}`;
      
      console.log("Webhook verification input:", JSON.stringify({
        timestamp,
        bodyLength: rawBody.length,
        bodyPreview: rawBody.substring(0, 100),
        signatureLength: signature.length,
        signaturePreview: signature.substring(0, 32) + "...",
        webhookPubkeyPreview: this.config.webhookPubkey?.substring(0, 32) + "..."
      }));
      
      // 验证签名长度（Ed25519 签名必须是 64 字节 = 128 hex 字符）
      if (signature.length !== 128) {
        console.error(`Invalid signature length: ${signature.length}, expected 128 hex characters`);
        return false;
      }
      
      // 2. 双重 SHA256 哈希（关键！Cobo 要求双重哈希）
      // 参考官方文档: hashlib.sha256(hashlib.sha256(message.encode()).digest()).digest()
      // 第一次哈希 message → bytes，第二次哈希 bytes → bytes
      const encoder = new TextEncoder();
      const hash1Bytes = await crypto.subtle.digest('SHA-256', encoder.encode(message));
      
      // 第二次哈希：对第一次哈希的字节数组进行哈希（不是 hex 字符串！）
      const hash2Bytes = await crypto.subtle.digest('SHA-256', hash1Bytes);
      const hash2 = new Uint8Array(hash2Bytes);
      
      const hash1Hex = Array.from(new Uint8Array(hash1Bytes))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
      const hash2Hex = Array.from(hash2)
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
      
      console.log("Hash details:", JSON.stringify({
        messageLength: message.length,
        messagePreview: message.substring(0, 100),
        hash1: hash1Hex.substring(0, 32) + "...",
        hash2: hash2Hex.substring(0, 32) + "..."
      }));
      
      // 3. 解析签名（hex -> bytes）
      const signatureBytes = new Uint8Array(
        signature.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
      );
      
      // 4. 使用 Cobo Portal 公钥（不是我们的 API Key！）
      const publicKeyBytes = new Uint8Array(
        this.config.webhookPubkey.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
      );
      
      // 5. 验证签名（使用双重哈希的结果）
      const isValid = nacl.sign.detached.verify(hash2, signatureBytes, publicKeyBytes);
      
      console.log("Webhook signature verification result:", isValid);
      
      return isValid;
    } catch (error) {
      console.error("Webhook signature verification failed:", error);
      return false;
    }
  }

  /**
   * 发送 HTTP 请求
   */
  async request<T>(
    method: string,
    path: string,
    params?: any,
    body?: any
  ): Promise<T> {
    const nonce = String(Date.now());
    let queryString = "";
    let url = `${this.config.baseUrl}${path}`;

    // 从 path 中提取已有的查询参数（如果有）
    const pathParts = path.split('?');
    const cleanPath = pathParts[0];
    const existingQueryString = pathParts[1] || '';

    // GET 请求的参数拼接到 URL 和 queryString
    if (method.toUpperCase() === "GET") {
      if (params) {
        const newQueryString = new URLSearchParams(params).toString();
        queryString = existingQueryString 
          ? `${existingQueryString}&${newQueryString}`
          : newQueryString;
      } else {
        queryString = existingQueryString;
      }
      
      url = queryString ? `${this.config.baseUrl}${cleanPath}?${queryString}` : `${this.config.baseUrl}${cleanPath}`;
    }

    // 签名时需要使用完整路径（包含 /v2 前缀）
    // 从 baseUrl 中提取路径前缀（如 /v2）并与 cleanPath 组合
    const baseUrlPath = new URL(this.config.baseUrl).pathname;
    const fullPath = baseUrlPath + cleanPath;
    
    const signature = await this.generateSignature(method, fullPath, nonce, queryString, body);

    const headers: Record<string, string> = {
      "BIZ-API-KEY": this.derivedPublicKey,  // 使用派生的公钥
      "BIZ-API-SIGNATURE": signature,
      "BIZ-API-NONCE": nonce,
      "Content-Type": "application/json",
    };

    const options: RequestInit = {
      method: method.toUpperCase(),
      headers,
    };

    if (body && method.toUpperCase() !== "GET") {
      options.body = JSON.stringify(body);
    }

    console.log("Cobo HTTP request:", {
      url,
      method,
      headers: {
        ...headers,
        "BIZ-API-SIGNATURE": signature.substring(0, 20) + "...",
      },
    });

    const response = await fetch(url, options);
    const responseData = await response.json();

    console.log("Cobo HTTP response:", {
      status: response.status,
      data: responseData,
    });

    if (!response.ok) {
      throw new Error(
        `Cobo API error: ${response.status} - ${JSON.stringify(responseData)}`
      );
    }

    return responseData as T;
  }

  /**
   * GET 请求
   */
  async get<T>(path: string, params?: any): Promise<T> {
    return this.request<T>("GET", path, params);
  }

  /**
   * POST 请求
   */
  async post<T>(path: string, body?: any): Promise<T> {
    return this.request<T>("POST", path, undefined, body);
  }

  /**
   * PUT 请求
   */
  async put<T>(path: string, body?: any): Promise<T> {
    return this.request<T>("PUT", path, undefined, body);
  }

  /**
   * DELETE 请求
   */
  async delete<T>(path: string, params?: any): Promise<T> {
    return this.request<T>("DELETE", path, params);
  }
}
