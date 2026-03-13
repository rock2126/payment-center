/**
 * 风控限额服务
 *
 * 实现 MRD §6.4 要求：
 * 1. 单用户单日 Bridge 上限（笔数 + 金额）
 * 2. 高风险地址拦截
 * 3. 滑点超阈值自动拦截
 * 4. 异常高频 Swap 行为告警
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq, and } from 'drizzle-orm';
import { riskLimits, type NewRiskLimit } from '../database/privy-schema';

// ==================== 限额配置 ====================

export interface RiskConfig {
  // Bridge 限额
  maxBridgeCountPerDay: number;    // 每日最大 Bridge 笔数
  maxBridgeAmountPerDay: string;   // 每日最大 Bridge 金额（USDC 原始单位，6位精度）
  minBridgeAmount: string;         // 最小 Bridge 金额（原始单位）

  // Swap 限额
  maxSwapCountPerDay: number;
  maxSwapAmountPerDay: string;
  minSwapAmount: string;

  // 出金限额
  maxWithdrawCountPerDay: number;
  maxWithdrawAmountPerDay: string;
  minWithdrawAmount: string;

  // 滑点保护
  maxSlippagePercent: number;      // 最大允许滑点百分比，如 3.0 = 3%

  // 高频告警阈值（每小时）
  alertSwapCountPerHour: number;
  alertBridgeCountPerHour: number;
}

// 默认风控配置
export const DEFAULT_RISK_CONFIG: RiskConfig = {
  maxBridgeCountPerDay: 20,
  maxBridgeAmountPerDay: '100000000000',   // 100,000 USDC (6 decimals)
  minBridgeAmount: '10000000',             // 10 USDC

  maxSwapCountPerDay: 50,
  maxSwapAmountPerDay: '100000000000',
  minSwapAmount: '0',                     // 暂不限制最小 Swap 金额

  maxWithdrawCountPerDay: 10,
  maxWithdrawAmountPerDay: '50000000000', // 50,000 USDC
  minWithdrawAmount: '0',                 // 暂不限制最小提现金额

  maxSlippagePercent: 5.0,

  alertSwapCountPerHour: 10,
  alertBridgeCountPerHour: 5,
};

// 高风险地址黑名单（OFAC 等）- 实际应从外部数据源加载
const HIGH_RISK_ADDRESSES = new Set<string>([
  // 示例：从合规数据库加载
]);

// ==================== 返回类型 ====================

export interface RiskCheckResult {
  allowed: boolean;
  reason?: string;        // 拒绝原因
  warningOnly?: boolean;  // 仅告警，不拒绝
  currentCount?: number;
  currentAmount?: string;
  limitCount?: number;
  limitAmount?: string;
}

// ==================== 工具函数 ====================

function getTodayKey(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function getCurrentHourKey(): string {
  const now = new Date();
  return `${now.toISOString().slice(0, 13)}`; // YYYY-MM-DDTHH
}

async function getOrCreateRiskLimit(
  userId: string,
  db: ReturnType<typeof drizzle>
): Promise<typeof riskLimits.$inferSelect> {
  const dateKey = getTodayKey();

  const existing = await db
    .select()
    .from(riskLimits)
    .where(and(eq(riskLimits.userId, userId), eq(riskLimits.dateKey, dateKey)))
    .limit(1);

  if (existing.length > 0) return existing[0]!

  const newRecord: NewRiskLimit = {
    userId,
    dateKey,
    bridgeCountToday: 0,
    bridgeAmountToday: '0',
    swapCountToday: 0,
    swapAmountToday: '0',
    withdrawCountToday: 0,
    withdrawAmountToday: '0',
    isBlocked: false,
    updatedAt: new Date(),
  };

  await db.insert(riskLimits).values(newRecord).onConflictDoNothing();

  const created = await db
    .select()
    .from(riskLimits)
    .where(and(eq(riskLimits.userId, userId), eq(riskLimits.dateKey, dateKey)))
    .limit(1);

  return created[0]! ?? { ...newRecord, id: 0, blockReason: null };
}

// ==================== 核心检查函数 ====================

/**
 * 检查地址是否为高风险地址
 */
export function checkHighRiskAddress(address: string): RiskCheckResult {
  const normalized = address.toLowerCase().trim();
  if (HIGH_RISK_ADDRESSES.has(normalized)) {
    return {
      allowed: false,
      reason: `高风险地址被拦截: ${address.slice(0, 10)}...`,
    };
  }
  return { allowed: true };
}

/**
 * 检查滑点是否超过阈值
 */
export function checkSlippage(
  slippagePercent: number,
  config: RiskConfig = DEFAULT_RISK_CONFIG
): RiskCheckResult {
  if (slippagePercent > config.maxSlippagePercent) {
    return {
      allowed: false,
      reason: `滑点 ${slippagePercent.toFixed(2)}% 超过最大限制 ${config.maxSlippagePercent}%，交易已拒绝`,
    };
  }
  return { allowed: true };
}

/**
 * 检查并更新 Bridge 限额
 */
export async function checkAndIncrementBridgeLimit(params: {
  userId: string;
  amount: string;            // 原始单位
  destinationAddress?: string;
  config?: RiskConfig;
  db: ReturnType<typeof drizzle>;
}): Promise<RiskCheckResult> {
  const { userId, amount, destinationAddress, db } = params;
  const config = params.config ?? DEFAULT_RISK_CONFIG;

  // 1. 地址检查
  if (destinationAddress) {
    const addrCheck = checkHighRiskAddress(destinationAddress);
    if (!addrCheck.allowed) return addrCheck;
  }

  // 2. 最小金额检查
  if (BigInt(amount) < BigInt(config.minBridgeAmount)) {
    return {
      allowed: false,
      reason: `Bridge 金额 ${amount} 低于最小限额 ${config.minBridgeAmount}`,
    };
  }

  // 3. 读取今日限额
  const limit = await getOrCreateRiskLimit(userId, db);

  // 4. 用户是否被封禁
  if (limit.isBlocked) {
    return {
      allowed: false,
      reason: `账户已被风控封禁: ${limit.blockReason ?? '异常行为'}`,
    };
  }

  // 5. 笔数检查
  const currentCount = limit.bridgeCountToday ?? 0;
  if (currentCount >= config.maxBridgeCountPerDay) {
    return {
      allowed: false,
      reason: `今日 Bridge 次数已达上限 ${config.maxBridgeCountPerDay}`,
      currentCount,
      limitCount: config.maxBridgeCountPerDay,
    };
  }

  // 6. 金额检查
  const currentAmount = BigInt(limit.bridgeAmountToday ?? '0');
  const newAmount = currentAmount + BigInt(amount);
  if (newAmount > BigInt(config.maxBridgeAmountPerDay)) {
    return {
      allowed: false,
      reason: `今日 Bridge 金额已达上限`,
      currentAmount: currentAmount.toString(),
      limitAmount: config.maxBridgeAmountPerDay,
    };
  }

  // 7. 通过检查，累加计数
  await db
    .update(riskLimits)
    .set({
      bridgeCountToday: currentCount + 1,
      bridgeAmountToday: newAmount.toString(),
      updatedAt: new Date(),
    })
    .where(and(eq(riskLimits.userId, userId), eq(riskLimits.dateKey, getTodayKey())));

  return { allowed: true, currentCount: currentCount + 1, currentAmount: newAmount.toString() };
}

/**
 * 检查并更新 Swap 限额
 */
export async function checkAndIncrementSwapLimit(params: {
  userId: string;
  amount: string;
  config?: RiskConfig;
  db: ReturnType<typeof drizzle>;
  kv?: KVNamespace;       // 用于高频告警计数
}): Promise<RiskCheckResult> {
  const { userId, amount, db, kv } = params;
  const config = params.config ?? DEFAULT_RISK_CONFIG;

  // 最小金额检查
  if (BigInt(amount) < BigInt(config.minSwapAmount)) {
    return {
      allowed: false,
      reason: `Swap 金额 ${amount} 低于最小限额 ${config.minSwapAmount}`,
    };
  }

  const limit = await getOrCreateRiskLimit(userId, db);

  if (limit.isBlocked) {
    return {
      allowed: false,
      reason: `账户已被风控封禁: ${limit.blockReason ?? '异常行为'}`,
    };
  }

  const currentCount = limit.swapCountToday ?? 0;
  if (currentCount >= config.maxSwapCountPerDay) {
    return {
      allowed: false,
      reason: `今日 Swap 次数已达上限 ${config.maxSwapCountPerDay}`,
      currentCount,
      limitCount: config.maxSwapCountPerDay,
    };
  }

  const currentAmount = BigInt(limit.swapAmountToday ?? '0');
  const newAmount = currentAmount + BigInt(amount);
  if (newAmount > BigInt(config.maxSwapAmountPerDay)) {
    return {
      allowed: false,
      reason: `今日 Swap 金额已达上限`,
      currentAmount: currentAmount.toString(),
      limitAmount: config.maxSwapAmountPerDay,
    };
  }

  // 高频检查（KV 计数器）
  let isHighFrequency = false;
  if (kv) {
    const hourKey = `risk:swap:hour:${userId}:${getCurrentHourKey()}`;
    const hourCountRaw = await kv.get(hourKey);
    const hourCount = hourCountRaw ? parseInt(hourCountRaw) : 0;

    if (hourCount >= config.alertSwapCountPerHour) {
      isHighFrequency = true;
      console.warn(`[RiskControl] ⚠️ High frequency swap alert: user=${userId.slice(0, 8)}... hourCount=${hourCount + 1}`);
    }

    await kv.put(hourKey, String(hourCount + 1), { expirationTtl: 3600 });
  }

  // 累加计数
  await db
    .update(riskLimits)
    .set({
      swapCountToday: currentCount + 1,
      swapAmountToday: newAmount.toString(),
      updatedAt: new Date(),
    })
    .where(and(eq(riskLimits.userId, userId), eq(riskLimits.dateKey, getTodayKey())));

  return {
    allowed: true,
    warningOnly: isHighFrequency,
    reason: isHighFrequency ? '高频 Swap 行为告警，已记录' : undefined,
    currentCount: currentCount + 1,
    currentAmount: newAmount.toString(),
  };
}

/**
 * 检查并更新出金限额
 */
export async function checkAndIncrementWithdrawLimit(params: {
  userId: string;
  amount: string;
  destinationAddress?: string;
  config?: RiskConfig;
  db: ReturnType<typeof drizzle>;
}): Promise<RiskCheckResult> {
  const { userId, amount, destinationAddress, db } = params;
  const config = params.config ?? DEFAULT_RISK_CONFIG;

  // 地址检查
  if (destinationAddress) {
    const addrCheck = checkHighRiskAddress(destinationAddress);
    if (!addrCheck.allowed) return addrCheck;
  }

  // 最小金额检查
  if (BigInt(amount) < BigInt(config.minWithdrawAmount)) {
    return {
      allowed: false,
      reason: `出金金额低于最小限额 ${config.minWithdrawAmount}`,
    };
  }

  const limit = await getOrCreateRiskLimit(userId, db);

  if (limit.isBlocked) {
    return { allowed: false, reason: `账户已被风控封禁: ${limit.blockReason ?? '异常行为'}` };
  }

  const currentCount = limit.withdrawCountToday ?? 0;
  if (currentCount >= config.maxWithdrawCountPerDay) {
    return {
      allowed: false,
      reason: `今日出金次数已达上限 ${config.maxWithdrawCountPerDay}`,
      currentCount,
      limitCount: config.maxWithdrawCountPerDay,
    };
  }

  const currentAmount = BigInt(limit.withdrawAmountToday ?? '0');
  const newAmount = currentAmount + BigInt(amount);
  if (newAmount > BigInt(config.maxWithdrawAmountPerDay)) {
    return {
      allowed: false,
      reason: `今日出金金额已达上限`,
      currentAmount: currentAmount.toString(),
      limitAmount: config.maxWithdrawAmountPerDay,
    };
  }

  await db
    .update(riskLimits)
    .set({
      withdrawCountToday: currentCount + 1,
      withdrawAmountToday: newAmount.toString(),
      updatedAt: new Date(),
    })
    .where(and(eq(riskLimits.userId, userId), eq(riskLimits.dateKey, getTodayKey())));

  return { allowed: true, currentCount: currentCount + 1, currentAmount: newAmount.toString() };
}

/**
 * 封禁用户
 */
export async function blockUser(params: {
  userId: string;
  reason: string;
  db: ReturnType<typeof drizzle>;
}): Promise<void> {
  const { userId, reason, db } = params;
  const dateKey = getTodayKey();

  await db
    .update(riskLimits)
    .set({ isBlocked: true, blockReason: reason, updatedAt: new Date() })
    .where(and(eq(riskLimits.userId, userId), eq(riskLimits.dateKey, dateKey)));

  console.warn(`[RiskControl] 🚫 User blocked: ${userId.slice(0, 8)}... Reason: ${reason}`);
}

/**
 * 获取用户今日限额使用情况
 */
export async function getUserRiskStatus(params: {
  userId: string;
  db: ReturnType<typeof drizzle>;
}): Promise<{
  dateKey: string;
  bridge: { count: number; amount: string; maxCount: number; maxAmount: string };
  swap: { count: number; amount: string; maxCount: number; maxAmount: string };
  withdraw: { count: number; amount: string; maxCount: number; maxAmount: string };
  isBlocked: boolean;
  blockReason?: string;
}> {
  const limit = await getOrCreateRiskLimit(params.userId, params.db);
  const config = DEFAULT_RISK_CONFIG;

  return {
    dateKey: limit.dateKey,
    bridge: {
      count: limit.bridgeCountToday ?? 0,
      amount: limit.bridgeAmountToday ?? '0',
      maxCount: config.maxBridgeCountPerDay,
      maxAmount: config.maxBridgeAmountPerDay,
    },
    swap: {
      count: limit.swapCountToday ?? 0,
      amount: limit.swapAmountToday ?? '0',
      maxCount: config.maxSwapCountPerDay,
      maxAmount: config.maxSwapAmountPerDay,
    },
    withdraw: {
      count: limit.withdrawCountToday ?? 0,
      amount: limit.withdrawAmountToday ?? '0',
      maxCount: config.maxWithdrawCountPerDay,
      maxAmount: config.maxWithdrawAmountPerDay,
    },
    isBlocked: limit.isBlocked ?? false,
    blockReason: limit.blockReason ?? undefined,
  };
}
