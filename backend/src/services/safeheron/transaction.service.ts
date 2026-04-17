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

    const data = await this.client.post<SafeheronTx>('/v2/transactions/create', {
      walletId: params.walletId,
      coinKey: params.coin,
      txAmount: params.amount,
      toAddress: params.toAddress,
      customerRefId: txKey,
      note: params.note ?? 'Platform transfer',
    });

    // 写入 D1
    if (this.db) {
      await this.db.insert(schema.safeheronTransactions).values({
        txKey,
        safeheronTxId: data.txKey,
        walletId: params.walletId,
        walletType: 'hot',
        fromAddress: params.fromAddress,
        toAddress: params.toAddress,
        amount: params.amount,
        coin: params.coin,
        chainType: params.chainType,
        status: data.status,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    return { ...data, txKey };
  }

  /**
   * 查询交易状态
   */
  async getTransactionStatus(txKey: string): Promise<SafeheronTx | null> {
    const data = await this.client.post<SafeheronTx>('/v2/transactions/one', {
      customerRefId: txKey,
    });
    return data;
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
