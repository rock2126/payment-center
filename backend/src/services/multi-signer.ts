/**
 * Multi-Signer Service
 * 
 * 统一的多签名服务，支持：
 * 1. Privy Auth Action Keys (现有实现)
 * 2. AWS KMS (新增)
 * 
 * 可配置单签或多签模式
 */

import type { PrivyClient, AuthorizationContext } from '@privy-io/node';
import { PublicKey, Transaction, VersionedTransaction, TransactionMessage } from '@solana/web3.js';
import { createKMSSigner, KMSSigner, type KMSConfig } from './kms-signer';
import { getPrivyNodeClient } from '../utils/privy-client';

// 签名者类型
export type SignerType = 'privy' | 'kms';

// 签名者配置
export interface SignerConfig {
  type: SignerType;
  enabled: boolean;
  required: boolean; // 是否必须签名（多签模式）
  weight?: number;   // 签名权重（用于门限签名）
}

// 多签配置
export interface MultiSignerConfig {
  mode: 'single' | 'multi' | 'threshold';
  threshold?: number; // 门限签名所需最小权重
  signers: SignerConfig[];
}

// 签名结果
export interface SignatureResult {
  signer: SignerType;
  signature: Uint8Array;
  publicKey?: Uint8Array;
  txHash?: string;
  success: boolean;
  error?: string;
}

// 多签结果
export interface MultiSignatureResult {
  success: boolean;
  signatures: SignatureResult[];
  totalWeight: number;
  requiredWeight: number;
  finalTxHash?: string;
}

// 环境变量接口
export interface MultiSignerEnv {
  // Privy
  PRIVY_APP_ID?: string;
  PRIVY_APP_SECRET?: string;
  SESSION_SIGNER_PRIVATE_KEY?: string;
  PRIVY_API_URL?: string;
  PRIVY_WALLET_API_URL?: string;
  
  // AWS KMS
  AWS_KMS_REGION?: string;
  AWS_KMS_KEY_ID?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  
  // Multi-signer config
  MULTI_SIGNER_MODE?: 'single' | 'multi' | 'threshold';
  MULTI_SIGNER_THRESHOLD?: string;
  MULTI_SIGNER_ENABLED?: string; // 'privy,kms' 或 'privy' 或 'kms'
}

/**
 * Multi-Signer Manager
 */
export class MultiSignerManager {
  private privyClient: PrivyClient | null = null;
  private kmsSigner: KMSSigner | null = null;
  private config: MultiSignerConfig;
  private env: MultiSignerEnv;

  constructor(env: MultiSignerEnv) {
    this.env = env;
    this.config = this.parseConfig(env);
    this.initializeSigners();
  }

  /**
   * 解析配置
   */
  private parseConfig(env: MultiSignerEnv): MultiSignerConfig {
    const enabledSigners = (env.MULTI_SIGNER_ENABLED || 'privy').split(',').map(s => s.trim().toLowerCase());
    const mode = env.MULTI_SIGNER_MODE || 'single';
    const threshold = parseInt(env.MULTI_SIGNER_THRESHOLD || '1', 10);

    const signers: SignerConfig[] = [];

    // Privy signer
    if (enabledSigners.includes('privy') && env.PRIVY_APP_ID && env.PRIVY_APP_SECRET) {
      signers.push({
        type: 'privy',
        enabled: true,
        required: mode === 'multi' || mode === 'single',
        weight: 1,
      });
    }

    // KMS signer
    if (enabledSigners.includes('kms') && env.AWS_KMS_KEY_ID) {
      signers.push({
        type: 'kms',
        enabled: true,
        required: mode === 'multi',
        weight: 1,
      });
    }

    return {
      mode: mode as 'single' | 'multi' | 'threshold',
      threshold,
      signers,
    };
  }

  /**
   * 初始化签名者
   */
  private initializeSigners(): void {
    // Initialize Privy
    if (this.env.PRIVY_APP_ID && this.env.PRIVY_APP_SECRET) {
      // MultiSignerEnv 是 Env 的精简子集（缺 KV/D1 等绑定字段），但调用方（kms-routes.ts）
      // 传入的实际就是完整 Env 对象，这里按运行时真实形状转型以复用共享工厂（含 PRIVY_API_URL 等新字段）。
      this.privyClient = getPrivyNodeClient(this.env);
      console.log('[MultiSigner] ✅ Privy signer initialized');
    }

    // Initialize KMS
    if (this.env.AWS_KMS_REGION && this.env.AWS_KMS_KEY_ID && 
        this.env.AWS_ACCESS_KEY_ID && this.env.AWS_SECRET_ACCESS_KEY) {
      this.kmsSigner = createKMSSigner({
        region: this.env.AWS_KMS_REGION,
        keyId: this.env.AWS_KMS_KEY_ID,
        accessKeyId: this.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: this.env.AWS_SECRET_ACCESS_KEY,
      });
      console.log('[MultiSigner] ✅ KMS signer initialized');
    }
  }

  /**
   * 获取 Privy Authorization Context
   */
  private getPrivyAuthContext(): AuthorizationContext {
    if (!this.env.SESSION_SIGNER_PRIVATE_KEY) {
      throw new Error('SESSION_SIGNER_PRIVATE_KEY not configured');
    }
    
    const privateKey = this.env.SESSION_SIGNER_PRIVATE_KEY.startsWith('wallet-auth:')
      ? this.env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
      : this.env.SESSION_SIGNER_PRIVATE_KEY;
    
    return {
      authorization_private_keys: [privateKey],
    };
  }

  /**
   * 使用 Privy 签名并发送 Solana 交易
   */
  async signWithPrivy(
    walletId: string,
    transaction: string, // Base64 编码的交易
    options?: {
      sponsor?: boolean;
      caip2?: string;
    }
  ): Promise<SignatureResult> {
    if (!this.privyClient) {
      return {
        signer: 'privy',
        signature: new Uint8Array(),
        success: false,
        error: 'Privy client not initialized',
      };
    }

    try {
      const authContext = this.getPrivyAuthContext();
      
      const result = await this.privyClient.wallets().solana().signAndSendTransaction(
        walletId,
        {
          caip2: options?.caip2 || 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          transaction,
          authorization_context: authContext,
          sponsor: options?.sponsor ?? true,
        }
      );

      console.log('[MultiSigner] ✅ Privy signature successful:', result.hash);

      return {
        signer: 'privy',
        signature: new Uint8Array(), // Privy 已发送交易
        txHash: result.hash,
        success: true,
      };
    } catch (error) {
      console.error('[MultiSigner] ❌ Privy signing failed:', error);
      return {
        signer: 'privy',
        signature: new Uint8Array(),
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 使用 KMS 签名消息哈希
   */
  async signWithKMS(messageHash: Uint8Array): Promise<SignatureResult> {
    if (!this.kmsSigner) {
      return {
        signer: 'kms',
        signature: new Uint8Array(),
        success: false,
        error: 'KMS signer not initialized',
      };
    }

    try {
      const result = await this.kmsSigner.signHash(messageHash);
      
      console.log('[MultiSigner] ✅ KMS signature successful');

      return {
        signer: 'kms',
        signature: result.signature,
        publicKey: result.publicKey,
        success: true,
      };
    } catch (error) {
      console.error('[MultiSigner] ❌ KMS signing failed:', error);
      return {
        signer: 'kms',
        signature: new Uint8Array(),
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 使用 Privy 进行原始签名（用于 TRON 等）
   */
  async rawSignWithPrivy(
    walletId: string,
    hash: string // Hex 格式的哈希
  ): Promise<SignatureResult> {
    if (!this.privyClient) {
      return {
        signer: 'privy',
        signature: new Uint8Array(),
        success: false,
        error: 'Privy client not initialized',
      };
    }

    try {
      const authContext = this.getPrivyAuthContext();
      const rawTxHex = hash.startsWith('0x') ? hash : `0x${hash}`;
      
      const signResponse = await this.privyClient.wallets().rawSign(
        walletId,
        {
          authorization_context: authContext,
          params: {
            hash: rawTxHex,
          },
        }
      );

      const signature = signResponse.signature;
      const sigBytes = this.hexToBytes(signature);

      console.log('[MultiSigner] ✅ Privy raw signature successful');

      return {
        signer: 'privy',
        signature: sigBytes,
        success: true,
      };
    } catch (error) {
      console.error('[MultiSigner] ❌ Privy raw signing failed:', error);
      return {
        signer: 'privy',
        signature: new Uint8Array(),
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 多签名模式：同时使用多个签名者
   */
  async multiSign(
    walletId: string,
    messageHash: Uint8Array,
    options?: {
      privyTransaction?: string;
      sponsor?: boolean;
    }
  ): Promise<MultiSignatureResult> {
    const results: SignatureResult[] = [];
    let totalWeight = 0;

    // 并行执行所有签名
    const signPromises: Promise<SignatureResult>[] = [];

    for (const signerConfig of this.config.signers) {
      if (!signerConfig.enabled) continue;

      if (signerConfig.type === 'privy' && options?.privyTransaction) {
        signPromises.push(
          this.signWithPrivy(walletId, options.privyTransaction, { sponsor: options.sponsor })
        );
      } else if (signerConfig.type === 'kms') {
        signPromises.push(this.signWithKMS(messageHash));
      }
    }

    const signResults = await Promise.all(signPromises);
    
    for (const result of signResults) {
      results.push(result);
      if (result.success) {
        const config = this.config.signers.find(s => s.type === result.signer);
        totalWeight += config?.weight || 1;
      }
    }

    const requiredWeight = this.config.mode === 'threshold' 
      ? this.config.threshold || 1 
      : this.config.signers.filter(s => s.required).length;

    const success = totalWeight >= requiredWeight;

    // 获取最终交易哈希（如果有）
    const finalTxHash = results.find(r => r.success && r.txHash)?.txHash;

    console.log('[MultiSigner] Multi-sign result:', {
      mode: this.config.mode,
      totalWeight,
      requiredWeight,
      success,
      signatures: results.map(r => ({ signer: r.signer, success: r.success })),
    });

    return {
      success,
      signatures: results,
      totalWeight,
      requiredWeight,
      finalTxHash,
    };
  }

  /**
   * 获取当前配置
   */
  getConfig(): MultiSignerConfig {
    return { ...this.config };
  }

  /**
   * 获取可用签名者
   */
  getAvailableSigners(): SignerType[] {
    const signers: SignerType[] = [];
    if (this.privyClient) signers.push('privy');
    if (this.kmsSigner) signers.push('kms');
    return signers;
  }

  /**
   * 检查签名者是否可用
   */
  isSignerAvailable(type: SignerType): boolean {
    if (type === 'privy') return !!this.privyClient;
    if (type === 'kms') return !!this.kmsSigner;
    return false;
  }

  /**
   * 获取 KMS 公钥
   */
  async getKMSPublicKey(): Promise<Uint8Array | null> {
    if (!this.kmsSigner) return null;
    return this.kmsSigner.getPublicKey();
  }

  /**
   * Hex 字符串转 Uint8Array
   */
  private hexToBytes(hex: string): Uint8Array {
    const cleanHex = hex.startsWith('0x') ? hex.slice(2) : hex;
    const bytes = new Uint8Array(cleanHex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(cleanHex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }
}

/**
 * 创建 Multi-Signer Manager 实例
 */
export function createMultiSignerManager(env: MultiSignerEnv): MultiSignerManager {
  return new MultiSignerManager(env);
}
