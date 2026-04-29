/**
 * Safeheron Transaction Service
 *
 * 负责：
 *   - 发起链上转账（归集 / 出金 / 热温钱包补充）
 *   - 查询交易状态
 *   - 批量归集（Tron / ETH / Solana）
 *   - 写入 D1 数据库 safeheron_transactions 表
 */

import { createSafeheronClient } from './client';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and } from 'drizzle-orm';
import * as schema from '../../database/safeheron-schema';
import type { Env } from '../../index';

export type TransactionStatus =
  | 'pending'
  | 'processing'
  | 'broadcasting'
  | 'success'
  | 'failed'
  | 'rejected';

export interface SafeheronTx {
  txKey: string;        // Safeheron 内部 key（幂等 key）
  txHash?: string;
  status: TransactionStatus;
  fromAddress: string;
  toAddress: string;
  amount: string;
  coin: string;
  chainType: string;
  walletId: string;
  createdAt?: string;
}

export interface CreateTransactionParams {
  walletId: string;
  fromAddress: string;
  toAddress: string;
  amount: string;        // 人类可读，如 "100.5"
  coin: string;          // SOL_USDC, TRON_USDT, ETH_USDT …
  chainType: string;     // SOL, TRON, ETH, BSC
  txKey?: string;        // 幂等 key，不传自动生成
  note?: string;
}

export class SafeheronTransactionService {
  private readonly db!: ReturnType<typeof drizzle>;

  constructor(private readonly env: Env) {
    if (env.D1_SAFEHERON_DATABASE) {
      this.db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    }
  }

  private get client() {
    return createSafeheronClient(this.env);
  }

  /**
   * 发起转账交易
   */
  async createTransaction(params: CreateTransactionParams): Promise<SafeheronTx> {
    const txKey = params.txKey ?? crypto.randomUUID().replace(/-/g, '');

    // 检查幂等：若已存在相同 txKey，直接返回已有记录
    if (this.db) {
      const existing = await this.db
        .select()
        .from(schema.safeheronTransactions)
        .where(eq(schema.safeheronTransactions.txKey, txKey))
        .limit(1);
      if (existing.length > 0) {
        const row = existing[0]!;
        return {
          txKey: row.txKey,
          txHash: row.txHash ?? undefined,
          status: row.status as TransactionStatus,
          fromAddress: row.fromAddress,
          toAddress: row.toAddress,
          amount: row.amount,
          coin: row.coin,
          chainType: row.chainType,
          walletId: row.walletId,
        };
      }
    }

    // 先写入 D1（customerRefId 必须在调用 API 之前持久化，防止孤儿交易）
    if (this.db) {
      await this.db.insert(schema.safeheronTransactions).values({
        txKey,
        safeheronTxId: '',
        walletId: params.walletId,
        walletType: 'hot',
        fromAddress: params.fromAddress,
        toAddress: params.toAddress,
        amount: params.amount,
        coin: params.coin,
        chainType: params.chainType,
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    // v3 endpoint with correct param names per official docs
    const data = await this.client.post<{ txKey: string; transactionStatus?: string }>('/v3/transactions/create', {
      sourceAccountKey: params.walletId,
      sourceAccountType: 'VAULT_ACCOUNT',
      destinationAccountType: 'ONE_TIME_ADDRESS',
      destinationAddress: params.toAddress,
      coinKey: params.coin,
      txAmount: params.amount,
      customerRefId: txKey,
      note: params.note ?? 'Platform transfer',
      failOnContract: false,
      failOnAml: true,
    });

    // 更新 D1：补充 Safeheron 返回的 txKey
    if (this.db) {
      await this.db
        .update(schema.safeheronTransactions)
        .set({ safeheronTxId: data.txKey, updatedAt: new Date() })
        .where(eq(schema.safeheronTransactions.txKey, txKey));
    }

    return {
      txKey: data.txKey,
      status: 'pending',
      fromAddress: params.fromAddress,
      toAddress: params.toAddress,
      amount: params.amount,
      coin: params.coin,
      chainType: params.chainType,
      walletId: params.walletId,
    };
  }

  /**
   * 查询交易状态
   * POST /v1/transactions/one（官方规范路径）
   */
  async getTransactionStatus(txKey: string): Promise<SafeheronTx | null> {
    const data = await this.client.post<{
      txKey: string;
      txHash?: string;
      transactionStatus: string;
      sourceAccountKey?: string;
      destinationAddress?: string;
      txAmount?: string;
      coinKey?: string;
      customerRefId?: string;
    }>('/v1/transactions/one', {
      customerRefId: txKey,
    });
    if (!data) return null;
    // Map Safeheron status to our internal status
    const statusMap: Record<string, string> = {
      SUBMITTED: 'pending',
      SIGNING: 'processing',
      BROADCASTING: 'broadcasting',
      CONFIRMING: 'broadcasting',
      COMPLETED: 'success',
      CANCELLED: 'failed',
      FAILED: 'failed',
      REJECTED: 'rejected',
    };
    return {
      txKey: data.txKey,
      txHash: data.txHash,
      status: (statusMap[data.transactionStatus] ?? 'pending') as TransactionStatus,
      fromAddress: '',
      toAddress: data.destinationAddress ?? '',
      amount: data.txAmount ?? '',
      coin: data.coinKey ?? '',
      chainType: '',
      walletId: data.sourceAccountKey ?? '',
    };
  }

  /**
   * 同步 D1 交易状态
   */
  async syncTransactionStatus(txKey: string): Promise<TransactionStatus> {
    const tx = await this.getTransactionStatus(txKey);
    if (!tx) return 'pending';

    if (this.db) {
      await this.db
        .update(schema.safeheronTransactions)
        .set({
          status: tx.status,
          txHash: tx.txHash ?? null,
          updatedAt: new Date(),
        })
        .where(eq(schema.safeheronTransactions.txKey, txKey));
    }

    return tx.status;
  }

  /**
   * 内部归集：用户充值钱包 → 平台热钱包（VAULT_ACCOUNT → VAULT_ACCOUNT）
   * 使用 VAULT_ACCOUNT 目标类型，无需白名单，手续费更低
   */
  async sweepToHotWallet(params: {
    userAccountKey: string;      // 用户钱包 accountKey（sourceAccountKey）
    hotWalletAccountKey: string; // 平台热钱包 accountKey（destinationAccountKey）
    coin: string;
    amount: string;
    note?: string;
  }): Promise<SafeheronTx> {
    const txKey = crypto.randomUUID().replace(/-/g, '');

    // 先写 DB
    if (this.db) {
      await this.db.insert(schema.safeheronTransactions).values({
        txKey,
        safeheronTxId: '',
        walletId: params.userAccountKey,
        walletType: 'user',
        fromAddress: '',
        toAddress: '',
        amount: params.amount,
        coin: params.coin,
        chainType: params.coin.split('_')[0] ?? '',
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    const data = await this.client.post<{ txKey: string }>('/v3/transactions/create', {
      sourceAccountKey: params.userAccountKey,
      sourceAccountType: 'VAULT_ACCOUNT',
      destinationAccountType: 'VAULT_ACCOUNT',
      destinationAccountKey: params.hotWalletAccountKey,
      coinKey: params.coin,
      txAmount: params.amount,
      customerRefId: txKey,
      txFeeLevel: 'MIDDLE',
      note: params.note ?? 'Auto sweep',
      failOnAml: true,
    });

    if (this.db) {
      await this.db
        .update(schema.safeheronTransactions)
        .set({ safeheronTxId: data.txKey, updatedAt: new Date() })
        .where(eq(schema.safeheronTransactions.txKey, txKey));
    }

    return {
      txKey: data.txKey,
      status: 'pending',
      fromAddress: '',
      toAddress: '',
      amount: params.amount,
      coin: params.coin,
      chainType: params.coin.split('_')[0] ?? '',
      walletId: params.userAccountKey,
    };
  }

  /**
   * 加速卡住的交易（提高 Gas）
   * 支持链：所有 EVM、BTC、BCH 等（TRON / SOL / TON 不支持）
   */
  async accelerateTransaction(params: {
    txKey: string;
    feeLevel?: 'HIGH';
  }): Promise<SafeheronTx> {
    const data = await this.client.post<{ txKey: string }>('/v3/transactions/recreate', {
      txKey: params.txKey,
      txFeeLevel: params.feeLevel ?? 'HIGH',
    });
    return {
      txKey: data.txKey,
      status: 'pending',
      fromAddress: '',
      toAddress: '',
      amount: '',
      coin: '',
      chainType: '',
      walletId: '',
    };
  }

  /**
   * 归集：从用户地址归集到平台热钱包
   * 适用于直接路径归集（TRON / ETH / SOL）
   */
  async consolidate(params: {
    fromAddress: string;
    coin: string;
    chainType: string;
    amount: string;
    hotWalletId: string;
    hotWalletAddress: string;
    note?: string;
  }): Promise<SafeheronTx> {
    return this.createTransaction({
      walletId: params.hotWalletId,
      fromAddress: params.fromAddress,
      toAddress: params.hotWalletAddress,
      amount: params.amount,
      coin: params.coin,
      chainType: params.chainType,
      note: params.note ?? 'Consolidation',
    });
  }

  /**
   * 从热钱包出金到用户外部地址
   */
  async withdraw(params: {
    hotWalletId: string;
    hotWalletAddress: string;
    toAddress: string;
    coin: string;
    chainType: string;
    amount: string;
    idempotencyKey: string;
  }): Promise<SafeheronTx> {
    return this.createTransaction({
      walletId: params.hotWalletId,
      fromAddress: params.hotWalletAddress,
      toAddress: params.toAddress,
      amount: params.amount,
      coin: params.coin,
      chainType: params.chainType,
      txKey: params.idempotencyKey,
      note: 'User withdrawal',
    });
  }

  /**
   * 从温钱包向热钱包补充流动性
   */
  async replenishHotWallet(params: {
    warmWalletId: string;
    warmWalletAddress: string;
    hotWalletAddress: string;
    coin: string;
    chainType: string;
    amount: string;
  }): Promise<SafeheronTx> {
    return this.createTransaction({
      walletId: params.warmWalletId,
      fromAddress: params.warmWalletAddress,
      toAddress: params.hotWalletAddress,
      amount: params.amount,
      coin: params.coin,
      chainType: params.chainType,
      note: 'Hot wallet replenishment',
    });
  }
}

export function createTransactionService(env: Env): SafeheronTransactionService {
  return new SafeheronTransactionService(env);
}
