/**
 * Safeheron Transaction Service
 *
 * 负责：
 *   - 发起链上转账（归集 / 出金 / Treasury 内部调拨）
 *   - 查询交易状态
 *   - 批量归集（Tron / ETH / Solana）
 *   - 写入 D1 数据库 safeheron_transactions 表
 */

import { createSafeheronClient, createSafeheronGasClient, type SafeheronClient } from './client';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and } from 'drizzle-orm';
import Decimal from 'decimal.js';
import * as schema from '../../database/safeheron-schema';
import type { Env } from '../../index';
import { SafeheronProviderError } from './errors';

export type TransactionStatus =
  | 'pending'
  | 'processing'
  | 'broadcasting'   // 已广播、0 确认（还在内存池）
  | 'confirming'     // 已上链、≥1 确认，等更多确认
  | 'success'
  | 'failed'
  | 'rejected';

export interface SafeheronTx {
  txKey: string;        // Safeheron 内部 key（幂等 key）
  txHash?: string;
  status: TransactionStatus;
  /** Safeheron transactionSubStatus 原文 —— 失败原因（如「交易失败，请先配置交易策略」）。
   *  status 只有七个枚举值，说不清「为什么」；落库到 safeheron_transactions.sub_status。 */
  subStatus?: string;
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
  txKey: string;         // 必填幂等 key，由业务主键稳定派生
  note?: string;
}

export class SafeheronIdempotencyConflictError extends Error {
  constructor(readonly idempotencyKey: string) {
    super(`idempotency key ${idempotencyKey} is already bound to different transaction parameters`);
    this.name = 'SafeheronIdempotencyConflictError';
  }
}

export interface SafeheronTransactionIdentity {
  walletId: string;
  toAddress: string;
  amount: string;
  coin: string;
  chainType: string;
}

export function canRebindRejectedPolicyPlaceholder(
  existing: SafeheronTransactionIdentity & {
    safeheronTxId?: string | null;
    status: string;
    subStatus?: string | null;
  },
  expected: SafeheronTransactionIdentity,
): boolean {
  let amountMatches = existing.amount === expected.amount;
  try { amountMatches = new Decimal(existing.amount).eq(new Decimal(expected.amount)); } catch { /* 保留严格比较 */ }
  return !existing.safeheronTxId
    && existing.status === 'failed'
    && existing.subStatus === 'NO_MATCHING_RULE_FOUND'
    && existing.toAddress === expected.toAddress
    && amountMatches
    && existing.coin === expected.coin
    && existing.chainType === expected.chainType;
}

/** 同一 customerRefId 只能重试完全相同的资金指令，禁止换金额/币种/来源/目标复用。 */
export function assertSafeheronIdempotencyMatch(
  idempotencyKey: string,
  existing: SafeheronTransactionIdentity,
  expected: SafeheronTransactionIdentity,
  options: { allowLegacyEmptyDestination?: boolean } = {},
): void {
  let amountMatches = existing.amount === expected.amount;
  try { amountMatches = new Decimal(existing.amount).eq(new Decimal(expected.amount)); } catch { /* 保留严格比较 */ }
  const destinationMatches = existing.toAddress === expected.toAddress
    || (options.allowLegacyEmptyDestination === true && existing.toAddress === '');
  if (existing.walletId !== expected.walletId
    || !destinationMatches
    || !amountMatches
    || existing.coin.toUpperCase() !== expected.coin.toUpperCase()
    || existing.chainType.toUpperCase() !== expected.chainType.toUpperCase()) {
    throw new SafeheronIdempotencyConflictError(idempotencyKey);
  }
}

/** 将业务主键稳定映射为短 customerRefId，重试时必然得到同一值。 */
export async function buildSafeheronCustomerRef(prefix: string, businessKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${prefix}:${businessKey}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex.slice(0, 48)}`;
}

interface SolanaSignatureStatusResponse {
  result?: {
    value?: Array<{
      err: unknown;
      confirmationStatus?: string | null;
    } | null>;
  };
}

export async function isSolanaSignatureConfirmed(
  env: Env,
  signature: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!env.ANKR_API_KEY) return false;

  try {
    const response = await fetchImpl(`https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getSignatureStatuses',
        params: [[signature], { searchTransactionHistory: true }],
      }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return false;

    const payload = await response.json() as SolanaSignatureStatusResponse;
    const status = payload.result?.value?.[0];
    return status?.err === null
      && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized');
  } catch (error) {
    console.warn(`[Safeheron] Solana signature check failed txHash=${signature}:`, error);
    return false;
  }
}

export class SafeheronTransactionService {
  private readonly db!: ReturnType<typeof drizzle>;

  constructor(
    private readonly env: Env,
    private readonly clientOverride?: SafeheronClient,
  ) {
    if (env.D1_SAFEHERON_DATABASE) {
      this.db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    }
  }

  private get client() {
    return this.clientOverride ?? createSafeheronClient(this.env);
  }

  /**
   * 发起转账交易
   */
  async createTransaction(params: CreateTransactionParams): Promise<SafeheronTx> {
    if (!this.db) {
      throw new Error('[Safeheron] D1_SAFEHERON_DATABASE 未绑定，无法先持久化 customerRefId，已拒绝发起资金交易');
    }
    const txKey = params.txKey.trim();
    if (!txKey) throw new Error('[Safeheron] txKey/customerRefId 不能为空');

    // 幂等检查：
    //  - 已存在且【已成功建单】(safeheronTxId 非空) → 直接返回已有记录（防双发）。
    //  - 已存在但 safeheronTxId 为空（上次 create 调用失败/未完成，如 9017 手续费不足）
    //    → 不短路返回，复用该占位行重新尝试创建（Safeheron 以 customerRefId 幂等，重试安全），
    //      避免「失败占位行」永久短路、把未真正提交的出金误报成 submitted。
    let placeholderExists = false;
    if (this.db) {
      const existing = await this.db
        .select()
        .from(schema.safeheronTransactions)
        .where(eq(schema.safeheronTransactions.txKey, txKey))
        .limit(1);
      if (existing.length > 0) {
        const row = existing[0]!;
        let amountMatches = row.amount === params.amount;
        try { amountMatches = new Decimal(row.amount).eq(new Decimal(params.amount)); } catch { /* 保留严格比较结果 */ }
        const sameTransfer = row.toAddress === params.toAddress
          && amountMatches
          && row.coin === params.coin
          && row.chainType === params.chainType;
        const sourceMatches = row.walletId === params.walletId && row.fromAddress === params.fromAddress;
        // Safeheron 明确拒绝且未创建 tx 的策略缺口可安全改绑 L1/L2 来源。
        // 典型场景：Java 按毛额 100 选 L2，Backend 净额 99.8 应重选 L1。
        // 只有 NO_MATCHING_RULE_FOUND + 无 safeheronTxId 才允许；未知结果绝不改绑，避免双付。
        const canRebindSource = canRebindRejectedPolicyPlaceholder(row, params);
        if (!sameTransfer || (!sourceMatches && !canRebindSource)) {
          throw new Error(`[Safeheron] txKey=${txKey} 已绑定另一笔交易，拒绝复用（钱包/地址/金额/币种/链必须完全一致）`);
        }
        if (row.safeheronTxId) {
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
        if (!sourceMatches) {
          await this.db.update(schema.safeheronTransactions).set({
            walletId: params.walletId,
            fromAddress: params.fromAddress,
            status: 'pending',
            subStatus: null,
            updatedAt: new Date(),
          }).where(eq(schema.safeheronTransactions.txKey, txKey));
        }
        // 占位行存在但未建成单 → 复用它重试创建（下方跳过 insert，避免唯一键冲突）
        placeholderExists = true;
      }
    }

    // 先写入 D1（customerRefId 必须在调用 API 之前持久化，防止孤儿交易）
    // 仅当占位行不存在时 insert；已有失败占位行则复用。
    if (this.db && !placeholderExists) {
      await this.db.insert(schema.safeheronTransactions).values({
        txKey,
        safeheronTxId: null,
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
    let data: { txKey: string; transactionStatus?: string };
    try {
      data = await this.client.post<{ txKey: string; transactionStatus?: string }>('/v3/transactions/create', {
        sourceAccountKey: params.walletId,
        sourceAccountType: 'VAULT_ACCOUNT',
        destinationAccountType: 'ONE_TIME_ADDRESS',
        destinationAddress: params.toAddress,
        coinKey: params.coin,
        txAmount: params.amount,
        customerRefId: txKey,
        note: (params.note ?? 'Platform transfer').slice(0, 180),
        txFeeLevel: 'MIDDLE',
        failOnContract: false,
        failOnAml: true,
      });
    } catch (error) {
      if (error instanceof SafeheronProviderError && error.providerCode === 9028) {
        await this.db.update(schema.safeheronTransactions).set({
          status: 'failed',
          subStatus: 'NO_MATCHING_RULE_FOUND',
          updatedAt: new Date(),
        }).where(eq(schema.safeheronTransactions.txKey, txKey));
      }
      throw error;
    }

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
      transactionSubStatus?: string;
    }>('/v1/transactions/one', {
      customerRefId: txKey,
    });
    if (!data) return null;
    // Map Safeheron status to our internal status（区分 BROADCASTING=0确认 / CONFIRMING=已上链≥1确认）
    const statusMap: Record<string, string> = {
      SUBMITTED: 'pending',
      SIGNING: 'processing',
      BROADCASTING: 'broadcasting',
      CONFIRMING: 'confirming',
      COMPLETED: 'success',
      CANCELLED: 'failed',
      FAILED: 'failed',
      REJECTED: 'rejected',
    };
    let mapped = statusMap[data.transactionStatus] ?? 'pending';
    // 提现必须等待 Safeheron COMPLETED；MUSD 发放可直接向 Solana 验证签名，
    // 从 BROADCASTING 起绕过 Safeheron 状态传播延迟，同时避免把链上失败误报成功。
    if (
      txKey.startsWith('musdissue_')
      && data.txHash
      && (data.transactionStatus === 'BROADCASTING' || data.transactionStatus === 'CONFIRMING')
      && await isSolanaSignatureConfirmed(this.env, data.txHash)
    ) {
      mapped = 'success';
    }
    return {
      txKey: data.txKey,
      txHash: data.txHash,
      status: mapped as TransactionStatus,
      // 原样带出，不做映射：失败原因是给人看的，翻译/归类都会丢信息
      subStatus: data.transactionSubStatus,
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
      // 终态保护：已 success/failed/rejected 不回滚（防止本轮询把 webhook 已提前置的 success
      // 又降级回 confirming/broadcasting —— 出金提前终态后不能被拉回非终态）
      const TERMINAL = new Set(['success', 'failed', 'rejected']);
      const existing = await this.db
        .select({ status: schema.safeheronTransactions.status })
        .from(schema.safeheronTransactions)
        .where(eq(schema.safeheronTransactions.txKey, txKey))
        .limit(1);
      const cur = existing[0]?.status ?? '';
      if (!TERMINAL.has(cur)) {
        await this.db
          .update(schema.safeheronTransactions)
          .set({
            status: tx.status,
            txHash: tx.txHash ?? null,
            // 只在有值时覆盖：Safeheron 并非每个状态都回子状态，
            // 用 ?? null 会把先前拿到的失败原因擦掉。
            ...(tx.subStatus ? { subStatus: tx.subStatus } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.safeheronTransactions.txKey, txKey));
      }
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
    idempotencyKey?: string;
  }): Promise<SafeheronTx> {
    if (!this.db) {
      throw new Error('[Safeheron] D1_SAFEHERON_DATABASE 未绑定，无法先持久化 customerRefId，已拒绝发起资金交易');
    }
    const txKey = params.idempotencyKey ?? crypto.randomUUID().replace(/-/g, '');

    let placeholderExists = false;
    if (this.db) {
      const existing = await this.db
        .select()
        .from(schema.safeheronTransactions)
        .where(eq(schema.safeheronTransactions.txKey, txKey))
        .limit(1);
      if (existing.length > 0) {
        const row = existing[0]!;
        const chainType = params.coin.split('_')[0] ?? '';
        assertSafeheronIdempotencyMatch(txKey, row, {
          walletId: params.userAccountKey,
          toAddress: params.hotWalletAccountKey,
          amount: params.amount,
          coin: params.coin,
          chainType,
        }, { allowLegacyEmptyDestination: true });
        if (row.safeheronTxId) {
          return {
            txKey: row.safeheronTxId,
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
        placeholderExists = true;
      }
    }

    // 先写 DB
    if (this.db && !placeholderExists) {
      await this.db.insert(schema.safeheronTransactions).values({
        txKey,
        safeheronTxId: null,
        walletId: params.userAccountKey,
        walletType: 'user',
        fromAddress: '',
        // 内部 Vault 归集没有链上地址；保存目标 accountKey 作为幂等不可变字段。
        toAddress: params.hotWalletAccountKey,
        amount: params.amount,
        coin: params.coin,
        chainType: params.coin.split('_')[0] ?? '',
        status: 'pending',
        note: params.note,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    let data: { txKey: string };
    try {
      data = await this.client.post<{ txKey: string }>('/v3/transactions/create', {
        sourceAccountKey: params.userAccountKey,
        sourceAccountType: 'VAULT_ACCOUNT',
        destinationAccountType: 'VAULT_ACCOUNT',
        destinationAccountKey: params.hotWalletAccountKey,
        coinKey: params.coin,
        txAmount: params.amount,
        customerRefId: txKey,
        txFeeLevel: 'MIDDLE',
        note: (params.note ?? 'Auto sweep').slice(0, 180),
        failOnAml: true,
        failOnContract: true,
      });
    } catch (error) {
      // Safeheron 已受理但响应在网络中丢失时，重试会返回 9001。必须按相同
      // customerRefId 查回原交易，而不是换一个 ref 再发一笔。
      if (!/\b9001\b/.test(error instanceof Error ? error.message : String(error))) throw error;
      const existingTx = await this.getTransactionStatus(txKey);
      if (!existingTx?.txKey) throw error;
      data = { txKey: existingTx.txKey };
    }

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
      toAddress: params.hotWalletAccountKey,
      amount: params.amount,
      coin: params.coin,
      chainType: params.coin.split('_')[0] ?? '',
      walletId: params.userAccountKey,
    };
  }

  /** 固定运营钱包资助：VAULT_ACCOUNT → 已审批 WHITELISTING_ACCOUNT。 */
  async transferToWhitelist(params: {
    sourceAccountKey: string;
    destinationWhitelistKey: string;
    destinationAddress: string;
    coin: string;
    chainType: string;
    amount: string;
    note: string;
    idempotencyKey: string;
  }): Promise<SafeheronTx> {
    if (!this.db) {
      throw new Error('[Safeheron] D1_SAFEHERON_DATABASE 未绑定，无法先持久化 customerRefId，已拒绝发起资金交易');
    }
    const existing = this.db
      ? await this.db.select().from(schema.safeheronTransactions)
          .where(eq(schema.safeheronTransactions.txKey, params.idempotencyKey)).limit(1)
      : [];
    const row = existing[0];
    if (row) {
      assertSafeheronIdempotencyMatch(params.idempotencyKey, row, {
        walletId: params.sourceAccountKey,
        toAddress: params.destinationAddress,
        amount: params.amount,
        coin: params.coin,
        chainType: params.chainType,
      });
    }
    if (row?.safeheronTxId) {
      return {
        txKey: row.safeheronTxId,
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

    if (this.db && existing.length === 0) {
      await this.db.insert(schema.safeheronTransactions).values({
        txKey: params.idempotencyKey,
        safeheronTxId: null,
        walletId: params.sourceAccountKey,
        walletType: 'hot',
        fromAddress: '',
        toAddress: params.destinationAddress,
        amount: params.amount,
        coin: params.coin,
        chainType: params.chainType,
        status: 'pending',
        note: params.note,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    let data: { txKey: string };
    try {
      data = await this.client.post<{ txKey: string }>('/v3/transactions/create', {
        sourceAccountKey: params.sourceAccountKey,
        sourceAccountType: 'VAULT_ACCOUNT',
        destinationAccountType: 'WHITELISTING_ACCOUNT',
        destinationAccountKey: params.destinationWhitelistKey,
        coinKey: params.coin,
        txAmount: params.amount,
        customerRefId: params.idempotencyKey,
        txFeeLevel: 'MIDDLE',
        note: params.note.slice(0, 180),
        failOnContract: true,
        failOnAml: true,
      });
    } catch (error) {
      if (this.db) {
        await this.db.update(schema.safeheronTransactions)
          .set({ status: 'failed', updatedAt: new Date() })
          .where(eq(schema.safeheronTransactions.txKey, params.idempotencyKey));
      }
      throw error;
    }

    if (this.db) {
      await this.db.update(schema.safeheronTransactions)
        .set({ safeheronTxId: data.txKey, status: 'pending', updatedAt: new Date() })
        .where(eq(schema.safeheronTransactions.txKey, params.idempotencyKey));
    }

    return {
      txKey: data.txKey,
      status: 'pending',
      fromAddress: '',
      toAddress: params.destinationAddress,
      amount: params.amount,
      coin: params.coin,
      chainType: params.chainType,
      walletId: params.sourceAccountKey,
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
    idempotencyKey: string;
    note?: string;
  }): Promise<SafeheronTx> {
    return this.createTransaction({
      walletId: params.hotWalletId,
      fromAddress: params.fromAddress,
      toAddress: params.hotWalletAddress,
      amount: params.amount,
      coin: params.coin,
      chainType: params.chainType,
      txKey: params.idempotencyKey,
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
   * 游标翻页查询交易列表（POST /v1/transactions/list）
   * 用于 Webhook 漏单补偿轮询：每隔几分钟拉取最近 INFLOW COMPLETED 交易
   */
  async listTransactions(params: {
    /** 方向过滤：INFLOW（充值）| OUTFLOW（提现）*/
    direction?: 'INFLOW' | 'OUTFLOW';
    /** 状态过滤，可传多个 e.g. ['COMPLETED'] */
    transactionStatusList?: string[];
    /** 游标，上次返回的 pageIndex */
    pageIndex?: number;
    /** 每页数量，最大 50，默认 10 */
    pageSize?: number;
    /** 开始时间（毫秒时间戳） */
    startTime?: number;
    /** 结束时间（毫秒时间戳） */
    endTime?: number;
    /** 按指定 coinKey 过滤 */
    coinKey?: string;
  }): Promise<{
    transactions: Array<{
      txKey: string;
      txHash?: string;
      transactionStatus: string;
      direction: string;
      sourceAccountKey?: string;
      destinationAccountKey?: string;
      destinationAddress?: string;
      txAmount?: string;
      coinKey?: string;
      customerRefId?: string;
      createdTime?: number;
      completedTime?: number;
    }>;
    pageIndex: number;
    hasMore: boolean;
  }> {
    const body: Record<string, unknown> = {
      pageSize: params.pageSize ?? 10,
    };
    if (params.direction) body['direction'] = params.direction;
    if (params.transactionStatusList) body['transactionStatusList'] = params.transactionStatusList;
    if (params.pageIndex !== undefined) body['pageIndex'] = params.pageIndex;
    if (params.startTime) body['startTime'] = params.startTime;
    if (params.endTime) body['endTime'] = params.endTime;
    if (params.coinKey) body['coinKey'] = params.coinKey;

    const data = await this.client.post<{
      transactions?: Array<Record<string, unknown>>;
      pageIndex?: number;
      nextPageIndex?: number;
    }>('/v1/transactions/list', body);

    const txList = (data.transactions ?? []) as Array<Record<string, unknown>>;
    return {
      transactions: txList.map((t) => ({
        txKey: t['txKey'] as string,
        txHash: t['txHash'] as string | undefined,
        transactionStatus: t['transactionStatus'] as string,
        direction: t['direction'] as string,
        sourceAccountKey: t['sourceAccountKey'] as string | undefined,
        destinationAccountKey: t['destinationAccountKey'] as string | undefined,
        destinationAddress: t['destinationAddress'] as string | undefined,
        txAmount: t['txAmount'] as string | undefined,
        coinKey: t['coinKey'] as string | undefined,
        customerRefId: t['customerRefId'] as string | undefined,
        createdTime: t['createdTime'] as number | undefined,
        completedTime: t['completedTime'] as number | undefined,
      })),
      pageIndex: (data.nextPageIndex ?? data.pageIndex ?? 0) as number,
      hasMore: txList.length >= (params.pageSize ?? 10),
    };
  }

  /**
   * 预估交易手续费（POST /v1/transactions/fee-rate-set）
   * 提现前展示给用户选择费率档位
   */
  async estimateFee(params: {
    coinKey: string;
    txAmount: string;
    sourceAccountKey: string;
    destinationAddress: string;
  }): Promise<{
    low: { feeRate: string; fee: string; duration: string };
    middle: { feeRate: string; fee: string; duration: string };
    high: { feeRate: string; fee: string; duration: string };
  }> {
    const data = await this.client.post<{
      feeRateSet?: {
        LOW?: { feeRate: string; minerFee: string; minersFeeCoinKey: string };
        MIDDLE?: { feeRate: string; minerFee: string; minersFeeCoinKey: string };
        HIGH?: { feeRate: string; minerFee: string; minersFeeCoinKey: string };
      };
    }>('/v1/transactions/fee-rate-set', {
      coinKey: params.coinKey,
      txAmount: params.txAmount,
      sourceAccountKey: params.sourceAccountKey,
      destinationAddress: params.destinationAddress,
    });

    const feeSet = data.feeRateSet ?? {};
    return {
      low: {
        feeRate: feeSet.LOW?.feeRate ?? '0',
        fee: feeSet.LOW?.minerFee ?? '0',
        duration: '~30 min',
      },
      middle: {
        feeRate: feeSet.MIDDLE?.feeRate ?? '0',
        fee: feeSet.MIDDLE?.minerFee ?? '0',
        duration: '~10 min',
      },
      high: {
        feeRate: feeSet.HIGH?.feeRate ?? '0',
        fee: feeSet.HIGH?.minerFee ?? '0',
        duration: '~3 min',
      },
    };
  }

  /**
   * 取消交易（POST /v1/transactions/cancel）
   * 仅限 SUBMITTED / SIGNING 状态的交易可取消
   */
  async cancelTransaction(txKey: string): Promise<{ success: boolean }> {
    await this.client.post<Record<string, unknown>>('/v1/transactions/cancel', {
      txKey,
    });

    // 同步本地状态
    if (this.db) {
      await this.db
        .update(schema.safeheronTransactions)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(
          and(
            eq(schema.safeheronTransactions.txKey, txKey),
            eq(schema.safeheronTransactions.status, 'pending'),
          ),
        );
    }

    return { success: true };
  }
}

export function createTransactionService(env: Env): SafeheronTransactionService {
  return new SafeheronTransactionService(env);
}

/** Gas Wallet 出账专用：沿用交易落库/幂等流程，但使用隔离的 Gas API 凭证。 */
export function createGasTransactionService(env: Env): SafeheronTransactionService {
  return new SafeheronTransactionService(env, createSafeheronGasClient(env));
}
