export const MUSD_TOKEN_ID = 'MUSD';

function resolveDepositAccountingTokenId(tokenId: string): string {
  const symbol = tokenId.split('_').pop()?.toUpperCase();
  return symbol === 'USDC' || symbol === 'USDT' ? MUSD_TOKEN_ID : tokenId;
}
/**
 * Ledger 事件服务
 *
 * 负责记录资金变动的原子性事件日志，实现：
 * 1. 每笔资金变动的完整生命周期追踪
 * 2. 余额更新的原子操作（变动前/后快照）
 * 3. 入金完成后开放交易权限联动
 * 4. 出入金与 Vault 余额的闭环校验
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq, and, or, isNull, sql, gte, lte, inArray } from 'drizzle-orm';
import {
  ledgerEvents,
  userBalances,
  chainDeposits,
  withdrawals,
  channelExceptions,
  type NewLedgerEvent,
  type NewChannelException,
  type DepositStatus,
} from '../database/privy-schema';
import type { Env } from '../index';
import { publishDepositStatus } from '../websocket';

// ==================== 事件类型 ====================

export type LedgerEventType =
  | 'deposit_detected'          // 链上检测到充值
    | 'deposit_confirming'        // 链上确认数已达到入账阈值
  | 'deposit_bridge_started'    // 入金 Bridge 已创建
  | 'deposit_swap_started'      // 入金 Swap 已创建
  | 'deposit_completed'         // 入金最终完成（余额已更新）
  | 'deposit_failed'            // 入金失败
  | 'withdrawal_initiated'      // 用户发起出金
  | 'withdrawal_bridge_started' // 出金 Bridge 已创建
  | 'withdrawal_swap_started'   // 出金 Swap 已创建
  | 'withdrawal_completed'      // 出金最终完成
  | 'withdrawal_failed'         // 出金失败
  | 'balance_updated'           // 余额更新
  | 'trading_enabled'           // 开放交易权限
  | 'trading_disabled'          // 禁用交易权限
  | 'anomaly_detected';         // 异常检测

// ==================== 参数类型 ====================

interface LedgerEventParams {
  userId: string;
  eventType: LedgerEventType;
  idempotencyKey?: string;
  depositId?: string;
  withdrawalId?: string;
  bridgeOrderId?: string;
  swapOrderId?: string;
  chain?: string;
  token?: string;
  amount?: string;
  txHash?: string;
  metadata?: Record<string, unknown>;
  db: ReturnType<typeof drizzle>;
}

interface BalanceUpdateParams {
  userId: string;
  tokenId: string;   // e.g. 'SOL_USDC'
  chainId: string;   // e.g. 'SOL'
  delta: string;     // 正数=增加，负数=减少（字符串表示的 bigint）
  depositId?: string;
  withdrawalId?: string;
  txHash?: string;
  meta?: Record<string, unknown>;
  db: ReturnType<typeof drizzle>;
}

interface ChannelExceptionParams {
  userId: string;
  depositId?: string;
  withdrawalId?: string;
  bridgeOrderId?: string;
  swapOrderId?: string;
  ioType: 'deposit' | 'withdrawal';
  channelType: 'direct' | 'bridge' | 'swap';
  chain: string;
  token: string;
  amount: string;
  address?: string;
  reason: 'bridge_not_arrived' | 'swap_not_arrived' | 'amount_mismatch' | 'timeout' | 'signature_failed' | 'other';
  detail?: string;
  db: ReturnType<typeof drizzle>;
}

// ==================== 工具函数 ====================

function generateId(prefix: string): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).substring(2, 8);
  return `${prefix}_${ts}_${rand}`;
}

// ==================== 核心服务 ====================

/**
 * 记录一条 Ledger 事件
 */
export async function recordLedgerEvent(params: LedgerEventParams): Promise<string> {
  const result = await recordLedgerEventWithResult(params);
  return result.eventId;
}

export async function recordLedgerEventWithResult(params: LedgerEventParams): Promise<{ eventId: string; inserted: boolean }> {
  const eventId = params.idempotencyKey ? `evt_${params.idempotencyKey}` : generateId('evt');
  const now = Date.now();

  // Extract balanceBefore/balanceAfter from metadata if present
  const metaBalanceBefore = params.metadata?.balanceBefore as string | undefined;
  const metaBalanceAfter  = params.metadata?.balanceAfter  as string | undefined;

  const event: NewLedgerEvent = {
    eventId,
    userId: params.userId,
    eventType: params.eventType,
    depositId: params.depositId ?? null,
    withdrawalId: params.withdrawalId ?? null,
    bridgeOrderId: params.bridgeOrderId ?? null,
    swapOrderId: params.swapOrderId ?? null,
    chain: params.chain ?? null,
    token: params.token ?? null,
    amount: params.amount ?? null,
    balanceBefore: metaBalanceBefore ?? null,
    balanceAfter:  metaBalanceAfter  ?? null,
    txHash: params.txHash ?? null,
    metadata: params.metadata ? JSON.stringify(params.metadata) : null,
    createdAt: new Date(now),
  };

  try {
    const insert = params.db.insert(ledgerEvents).values(event);
    let inserted = true;
    if (params.idempotencyKey) {
      const rows = await insert.onConflictDoNothing({ target: ledgerEvents.eventId })
        .returning({ eventId: ledgerEvents.eventId });
      inserted = rows.length > 0;
    } else {
      await insert;
    }
    if (inserted) {
      console.log(`[Ledger] ✅ Event recorded: ${params.eventType} for user ${params.userId.slice(0, 8)}... (${eventId})`);
    }
    return { eventId, inserted };
  } catch (err: any) {
    // Ledger 记录失败不阻断主流程，仅打印错误
    console.error(`[Ledger] ❌ Failed to record event ${params.eventType}:`, err);
  }

  return { eventId, inserted: false };
}

/**
 * 原子性余额更新
 * 返回更新后的余额
 */
export async function updateUserBalance(params: BalanceUpdateParams): Promise<{
  balanceBefore: string;
  balanceAfter: string;
}> {
  const { userId, tokenId, chainId, delta, db } = params;

  // 读取当前余额
  const existing = await db
    .select()
    .from(userBalances)
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)))
    .limit(1);

  const balanceBefore = existing.length > 0 ? existing[0]!.balance : '0';
  const newBalance = (BigInt(balanceBefore) + BigInt(delta)).toString();

  if (existing.length > 0) {
    await db
      .update(userBalances)
      .set({
        balance: newBalance,
        lastUpdated: new Date(),
      })
      .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)));
  } else {
    await db.insert(userBalances).values({
      userId,
      tokenId,
      chainId,
      balance: newBalance,
      frozenBalance: '0',
      lastUpdated: new Date(),
    });
  }

  // 记录余额变动 Ledger
  await recordLedgerEvent({
    userId,
    eventType: 'balance_updated',
    depositId: params.depositId,
    withdrawalId: params.withdrawalId,
    chain: chainId,
    token: tokenId,
    amount: delta,
    txHash: params.txHash,
    metadata: {
      balanceBefore,
      balanceAfter: newBalance,
      ...params.meta,
    },
    db,
  });

  console.log(`[Ledger] 💰 Balance updated: user=${userId.slice(0, 8)}... ${tokenId} ${balanceBefore} → ${newBalance} (delta=${delta})`);

  return { balanceBefore, balanceAfter: newBalance };
}

/**
 * 冻结余额（出金时）
 */
export async function freezeBalance(params: {
  userId: string;
  tokenId: string;
  amount: string;
  withdrawalId: string;
  db: ReturnType<typeof drizzle>;
}): Promise<boolean> {
  const { userId, tokenId, amount, withdrawalId, db } = params;

  const existing = await db
    .select()
    .from(userBalances)
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)))
    .limit(1);

  if (existing.length === 0) return false;

  const current = BigInt(existing[0]!.balance);
  const frozen = BigInt(existing[0]!.frozenBalance);
  const toFreeze = BigInt(amount);

  // 可用余额 = balance - frozenBalance
  const available = current - frozen;
  if (available < toFreeze) {
    console.warn(`[Ledger] ⚠️ Insufficient available balance: ${available} < ${toFreeze}`);
    return false;
  }

  await db
    .update(userBalances)
    .set({
      frozenBalance: (frozen + toFreeze).toString(),
      lastUpdated: new Date(),
    })
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)));

  await recordLedgerEvent({
    userId,
    eventType: 'withdrawal_initiated',
    withdrawalId,
    token: tokenId,
    amount,
    metadata: { frozenAmount: amount.toString() },
    db,
  });

  return true;
}

/**
 * 解冻并扣减余额（出金完成时）
 */
export async function deductFrozenBalance(params: {
  userId: string;
  tokenId: string;
  amount: string;
  chainId: string;
  withdrawalId: string;
  txHash?: string;
  db: ReturnType<typeof drizzle>;
}): Promise<{ balanceBefore: string; balanceAfter: string }> {
  const { userId, tokenId, amount, chainId, withdrawalId, txHash, db } = params;

  const existing = await db
    .select()
    .from(userBalances)
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)))
    .limit(1);

  if (existing.length === 0) throw new Error('Balance record not found');

  const currentBalance = BigInt(existing[0]!.balance);
  const currentFrozen = BigInt(existing[0]!.frozenBalance);
  const amountBig = BigInt(amount);

  const newBalance = (currentBalance - amountBig).toString();
  const newFrozen = (currentFrozen >= amountBig ? currentFrozen - amountBig : 0n).toString();

  await db
    .update(userBalances)
    .set({
      balance: newBalance,
      frozenBalance: newFrozen,
      lastUpdated: new Date(),
    })
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)));

  await recordLedgerEvent({
    userId,
    eventType: 'withdrawal_completed',
    withdrawalId,
    chain: chainId,
    token: tokenId,
    amount,
    txHash,
    metadata: {
      balanceBefore: currentBalance.toString(),
      balanceAfter: newBalance,
    },
    db,
  });

  return { balanceBefore: currentBalance.toString(), balanceAfter: newBalance };
}

/**
 * 解冻余额（出金失败时回滚）
 */
export async function unfreezeBalance(params: {
  userId: string;
  tokenId: string;
  chainId: string;
  amount: string;
  withdrawalId: string;
  txHash?: string;
  failReason?: string;
  db: ReturnType<typeof drizzle>;
}): Promise<{ balanceBefore: string; balanceAfter: string }> {
  const { userId, tokenId, chainId, amount, withdrawalId, txHash, failReason, db } = params;

  const existing = await db
    .select()
    .from(userBalances)
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)))
    .limit(1);

  if (existing.length === 0) throw new Error('Balance record not found');

  const currentBalance = BigInt(existing[0]!.balance);
  const currentFrozen = BigInt(existing[0]!.frozenBalance);
  const amountBig = BigInt(amount);

  const newFrozen = (currentFrozen >= amountBig ? currentFrozen - amountBig : 0n).toString();

  await db
    .update(userBalances)
    .set({
      frozenBalance: newFrozen,
      lastUpdated: new Date(),
    })
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)));

  await recordLedgerEvent({
    userId,
    eventType: 'withdrawal_failed',
    withdrawalId,
    chain: chainId,
    token: tokenId,
    amount,
    txHash,
    metadata: {
      failReason,
      frozenBefore: currentFrozen.toString(),
      frozenAfter: newFrozen,
      balance: currentBalance.toString(),
    },
    db,
  });

  console.log(`[Ledger] ✅ Balance unfrozen (withdrawal failed): user=${userId.slice(0, 8)}... withdrawal=${withdrawalId} unfrozen=${amount} frozen=${currentFrozen}→${newFrozen}`);
  return { balanceBefore: currentFrozen.toString(), balanceAfter: newFrozen };
}

/**
 * 入金完成：更新余额 + 标记开放交易权限
 */
export async function completeDeposit(params: {
  userId: string;
  depositId?: string;  // 可选：Bridge 完成可能没有独立 depositId
  tokenId: string;     // e.g. 'SOL_USDC'
  chainId: string;
  amount: string;      // 原始单位
  txHash?: string;
  bridgeOrderId?: string;
  swapOrderId?: string;
  env?: Env;
  notification?: {
    chain?: string;
    token?: string;
    confirmations?: number;
    requiredConfirmations?: number;
  };
  db: ReturnType<typeof drizzle>;
}): Promise<void> {
  const { userId, depositId, tokenId, chainId, amount, txHash, bridgeOrderId, swapOrderId, env, notification, db } = params;
  const accountingTokenId = resolveDepositAccountingTokenId(tokenId);

  // 1. 抢占 pending/confirming → completed 状态转换；只有首次完成者可以更新余额。
  if (depositId) {
    const preCompleted: DepositStatus[] = ['pending', 'confirming'];
    const completed = await db
      .update(chainDeposits)
      .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(chainDeposits.depositId, depositId), inArray(chainDeposits.status, preCompleted)))
      .returning({ depositId: chainDeposits.depositId });
    if (completed.length === 0) {
      console.log(`[Ledger] ⏭️ Deposit already completed, skipping balance credit: deposit=${depositId}`);
      return;
    }
  }

  // 2. 原子性更新用户余额
  const { balanceBefore, balanceAfter } = await updateUserBalance({
    userId,
    tokenId: accountingTokenId,
    chainId,
    delta: amount,
    depositId,
    txHash,
    db,
  });

  // 3. 记录 deposit_completed 事件
  await recordLedgerEvent({
    userId,
    eventType: 'deposit_completed',
    depositId,
    bridgeOrderId,
    swapOrderId,
    chain: chainId,
    token: accountingTokenId,
    amount,
    txHash,
    metadata: { balanceBefore, balanceAfter },
    db,
  });

  // 4. 记录开放交易权限事件
  await recordLedgerEvent({
    userId,
    eventType: 'trading_enabled',
    depositId,
    chain: chainId,
    token: accountingTokenId,
    amount,
    metadata: { triggerEvent: 'deposit_completed', balance: balanceAfter },
    db,
  });

  console.log(`[Ledger] ✅ Deposit completed: user=${userId.slice(0, 8)}... deposit=${depositId} amount=${amount} balance=${balanceBefore}→${balanceAfter}`);

  if (env?.WEBSOCKET_DO && depositId) {
    await publishDepositStatus(env as Env & { WEBSOCKET_DO: DurableObjectNamespace }, userId, {
      depositId,
      status: 'completed',
      chain: notification?.chain ?? chainId,
      token: notification?.token ?? tokenId.replace(`${chainId}_`, ''),
      amount,
      txHash,
      confirmations: notification?.confirmations,
      requiredConfirmations: notification?.requiredConfirmations,
    }).catch((error) => console.error(`[Ledger] Failed to publish completed deposit ${depositId}:`, error));
  }
}

/**
 * 记录通道异常（Bridge 未到账、Swap 未到账、金额不一致等）
 */
export async function reportChannelException(params: ChannelExceptionParams): Promise<string> {
  const exceptionId = generateId('exc');
  const now = Date.now();

  const exception: NewChannelException = {
    exceptionId,
    depositId: params.depositId ?? null,
    withdrawalId: params.withdrawalId ?? null,
    bridgeOrderId: params.bridgeOrderId ?? null,
    swapOrderId: params.swapOrderId ?? null,
    userId: params.userId,
    ioType: params.ioType,
    channelType: params.channelType,
    chain: params.chain,
    token: params.token,
    amount: params.amount,
    address: params.address ?? null,
    reason: params.reason,
    detail: params.detail ?? null,
    status: 'open',
    createdAt: new Date(now),
    updatedAt: new Date(now),
  };

  try {
    await params.db.insert(channelExceptions).values(exception);
    console.warn(`[Ledger] ⚠️ Channel exception recorded: ${params.reason} for user ${params.userId.slice(0, 8)}... (${exceptionId})`);

    // 同步记录 Ledger 异常事件
    await recordLedgerEvent({
      userId: params.userId,
      eventType: 'anomaly_detected',
      depositId: params.depositId,
      withdrawalId: params.withdrawalId,
      bridgeOrderId: params.bridgeOrderId,
      swapOrderId: params.swapOrderId,
      chain: params.chain,
      token: params.token,
      amount: params.amount,
      metadata: { exceptionId, reason: params.reason, detail: params.detail },
      db: params.db,
    });
  } catch (err: any) {
    console.error(`[Ledger] ❌ Failed to record channel exception:`, err);
  }

  return exceptionId;
}

/**
 * 获取用户可用余额（balance - frozenBalance）
 */
export async function getAvailableBalance(params: {
  userId: string;
  tokenId: string;
  db: ReturnType<typeof drizzle>;
}): Promise<string> {
  const { userId, tokenId, db } = params;

  const existing = await db
    .select()
    .from(userBalances)
    .where(and(eq(userBalances.userId, userId), eq(userBalances.tokenId, tokenId)))
    .limit(1);

  if (existing.length === 0) return '0';

  const balance = BigInt(existing[0]!.balance);
  const frozen = BigInt(existing[0]!.frozenBalance);
  const available = balance >= frozen ? balance - frozen : 0n;

  return available.toString();
}

/**
 * 查询用户 Ledger 历史（统一资金流水）
 */
export async function getLedgerHistory(params: {
  userId: string;
  limit?: number;
  offset?: number;
  eventTypes?: string[];          // 按事件类型过滤
  token?: string;                 // 按 token 过滤（如 USDC）
  chain?: string;                 // 按链过滤
  startTime?: number;             // 毫秒时间戳（含）
  endTime?: number;               // 毫秒时间戳（含）
  depositSourceIds?: string[];    // 设置后，入金生命周期按来源链/币种匹配后的 depositId 过滤
  db: ReturnType<typeof drizzle>;
}): Promise<{records: typeof ledgerEvents.$inferSelect[], total: number}> {
  const {
    userId, limit = 50, offset = 0, eventTypes, token, chain,
    startTime, endTime, depositSourceIds, db,
  } = params;

  // Build where conditions
  const conditions = [eq(ledgerEvents.userId, userId)];
  if (eventTypes && eventTypes.length > 0) {
    conditions.push(inArray(ledgerEvents.eventType, eventTypes));
  }
  const directAssetConditions = [
    token ? eq(ledgerEvents.token, token) : undefined,
    chain ? eq(ledgerEvents.chain, chain) : undefined,
  ].filter(Boolean) as ReturnType<typeof eq>[];
  if (depositSourceIds !== undefined) {
    const nonDepositMatch = and(isNull(ledgerEvents.depositId), ...directAssetConditions);
    const assetCondition = depositSourceIds.length > 0
      ? or(inArray(ledgerEvents.depositId, depositSourceIds), nonDepositMatch)
      : nonDepositMatch;
    if (assetCondition) conditions.push(assetCondition);
  } else if (directAssetConditions.length > 0) {
    const assetCondition = and(...directAssetConditions);
    if (assetCondition) conditions.push(assetCondition);
  }
  if (startTime) {
    conditions.push(gte(ledgerEvents.createdAt, new Date(startTime)));
  }
  if (endTime) {
    conditions.push(lte(ledgerEvents.createdAt, new Date(endTime)));
  }

  const whereClause = and(...conditions);

  const [records, countRows] = await Promise.all([
    db
      .select()
      .from(ledgerEvents)
      .where(whereClause)
      .orderBy(sql`${ledgerEvents.createdAt} DESC`)
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)` })
      .from(ledgerEvents)
      .where(whereClause),
  ]);

  return { records, total: countRows[0]?.count ?? 0 };
}
