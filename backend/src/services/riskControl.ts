/**
 * 风控限额服务
 *
 * 实现 MRD §6.4 要求：
 * 1. 单用户单日 Bridge / Swap / 出金上限（笔数 + 金额）
 * 2. 高风险地址拦截（制裁名单，**未配置即 fail-closed**，见下方 HighRiskScreening 段注释）
 * 3. 滑点超阈值自动拦截
 * 4. 异常高频 Swap 行为告警
 *
 * 金额约定：所有 amount 参数都是「最小单位十进制整数字符串」（USDC 6 位精度）。
 * 各闸门统一用 BigInt 解析并先做 /^\d+$/ 线格式校验——与实付路径同一个解析器，
 * 避免 parseFloat/BigInt 对 "0x..." 之类给出不同结果而绕过限额。
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq, and } from 'drizzle-orm';
import { riskLimits, type NewRiskLimit } from '../database/privy-schema';
import type { D1StateStore } from './d1-state-store';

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

// ==================== 高风险地址筛查（OFAC 等） ====================
//
// ⚠️ 2026-07 修正：这里原来是一个空的 Set + 「示例：从合规数据库加载」注释，
// 于是 checkHighRiskAddress() 在所有调用点都是静默恒真的空操作——出金看起来有制裁筛查，
// 实际上一个地址都不会被拦。这比没有检查更危险，因为它让上层误以为已经筛过了。
//
// 现在的行为（已选定：**未配置即 fail-closed**）：
//   1. 名单来源（并集，全部规范化为小写）：
//      a) env.HIGH_RISK_ADDRESSES —— 逗号分隔地址列表；
//         特殊值 "none" 表示「明确配置为空名单」（用于确实不需要名单时解除 fail-closed）
//      b) D1 表 high_risk_addresses(address TEXT, active INTEGER) —— 表不存在则跳过，
//         便于合规侧后续建表灌数据而无需改代码（见 loadHighRiskScreening）
//   2. 名单未配置时：
//      - RISK_SCREENING_MODE 未设或 = 'enforce'（默认）→ **拒绝出金**（fail-closed），
//        并每次 console.error 告警（console.error 已接 Lark 告警 hook）
//      - RISK_SCREENING_MODE = 'warn' → 放行但标记 warningOnly 并持续 console.error 告警
//        （明确的、留痕的降级开关，不是静默通过）
//
// 🚨 部署前必须配置 HIGH_RISK_ADDRESSES（或 RISK_SCREENING_MODE=warn），
//    否则所有带目标地址的出金/跨链请求都会被拒。
//
// TODO(index.ts): add HIGH_RISK_ADDRESSES and RISK_SCREENING_MODE to Env

export interface HighRiskScreening {
  /** 名单是否已明确配置（未配置 → 按 mode 决定 fail-closed 还是降级告警） */
  configured: boolean;
  /** 已规范化（小写 + trim）的高风险地址集合 */
  addresses: Set<string>;
  /** enforce（默认，未配置即拒绝）| warn（未配置时放行但持续告警） */
  mode: 'enforce' | 'warn';
  /** 名单来源描述，仅用于日志 */
  source: string;
}

/** 未配置筛查（默认值）：enforce 模式下任何地址检查都会被拒绝 */
export const UNCONFIGURED_SCREENING: HighRiskScreening = {
  configured: false,
  addresses: new Set<string>(),
  mode: 'enforce',
  source: 'none',
};

export interface RiskScreeningEnv {
  HIGH_RISK_ADDRESSES?: string;
  RISK_SCREENING_MODE?: string;
}

function normalizeAddr(a: string): string {
  return a.toLowerCase().trim();
}

/** 从 env 同步解析筛查配置（不查 D1）。无 env 时返回 UNCONFIGURED_SCREENING。 */
export function resolveHighRiskScreening(env?: RiskScreeningEnv): HighRiskScreening {
  const mode = String(env?.RISK_SCREENING_MODE ?? '').trim().toLowerCase() === 'warn' ? 'warn' : 'enforce';
  const raw = String(env?.HIGH_RISK_ADDRESSES ?? '').trim();

  if (!raw) return { configured: false, addresses: new Set(), mode, source: 'none' };
  if (raw.toLowerCase() === 'none') {
    return { configured: true, addresses: new Set(), mode, source: 'env(explicitly-empty)' };
  }

  const addresses = new Set(raw.split(',').map(normalizeAddr).filter(Boolean));
  return { configured: addresses.size > 0, addresses, mode, source: `env(${addresses.size})` };
}

// D1 名单缓存：同一个 isolate 内 5 分钟复用，避免每笔出金都查一次库
const SCREENING_CACHE_TTL_MS = 5 * 60_000;
let screeningCache: { at: number; value: HighRiskScreening } | null = null;

/**
 * 解析筛查配置（env + 可选 D1 表 high_risk_addresses 的并集）。
 * 表不存在 / 查询失败时只用 env 名单（并降级告警），绝不因为查库失败就变成「名单为空即放行」。
 */
export async function loadHighRiskScreening(
  env?: RiskScreeningEnv,
  d1?: D1Database,
): Promise<HighRiskScreening> {
  const now = Date.now();
  if (screeningCache && now - screeningCache.at < SCREENING_CACHE_TTL_MS) return screeningCache.value;

  const base = resolveHighRiskScreening(env);
  let value = base;

  if (d1) {
    try {
      const rows = await d1
        .prepare(`SELECT address FROM high_risk_addresses WHERE active = 1`)
        .all<{ address: string }>();
      const fromDb = (rows?.results ?? []).map((r) => normalizeAddr(r.address)).filter(Boolean);
      if (fromDb.length > 0) {
        const merged = new Set([...base.addresses, ...fromDb]);
        value = { configured: true, addresses: merged, mode: base.mode, source: `${base.source}+d1(${fromDb.length})` };
      }
    } catch {
      // 表不存在（合规侧尚未建表）或查询失败 → 保持 env 名单，不改变 configured 判定
    }
  }

  screeningCache = { at: now, value };
  return value;
}

/** 测试/运维用：清掉 D1 名单缓存 */
export function resetHighRiskScreeningCache(): void {
  screeningCache = null;
}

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
 * 检查地址是否为高风险地址（制裁/合规名单）
 *
 * screening 省略时使用 UNCONFIGURED_SCREENING → enforce 模式下**拒绝**，不再静默放行。
 * 调用方应通过 loadHighRiskScreening(env, d1) 拿到真实配置后传入。
 */
export function checkHighRiskAddress(
  address: string,
  screening: HighRiskScreening = UNCONFIGURED_SCREENING,
): RiskCheckResult {
  const normalized = normalizeAddr(String(address ?? ''));

  if (normalized && screening.addresses.has(normalized)) {
    console.error(`[RiskControl] 🚫 高风险地址命中名单并被拦截: ${address.slice(0, 12)}... source=${screening.source}`);
    return {
      allowed: false,
      reason: `高风险地址被拦截: ${address.slice(0, 10)}...`,
    };
  }

  if (!screening.configured) {
    // console.error 已接全局 Lark 告警 hook（见 lark-error-alert.ts），这里必须响
    console.error(
      '[RiskControl] ⚠️ 制裁/高风险地址名单未配置（HIGH_RISK_ADDRESSES 为空且 D1 high_risk_addresses 无数据）'
      + ` — mode=${screening.mode}。enforce 模式下相关出金将被拒绝；如确认无需名单请显式设置 HIGH_RISK_ADDRESSES=none。`,
    );
    if (screening.mode === 'enforce') {
      return {
        allowed: false,
        reason: '合规筛查未就绪：高风险地址名单未配置，出金已拒绝（fail-closed）。请配置 HIGH_RISK_ADDRESSES 后重试',
      };
    }
    return {
      allowed: true,
      warningOnly: true,
      reason: '高风险地址名单未配置，本次未做制裁筛查（RISK_SCREENING_MODE=warn 降级放行，已告警）',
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
  amount: string;            // 原始单位（最小单位十进制整数字符串）
  destinationAddress?: string;
  config?: RiskConfig;
  db: ReturnType<typeof drizzle>;
  /** 高风险地址名单（loadHighRiskScreening 解析）。省略 → 未配置，enforce 模式下拒绝 */
  screening?: HighRiskScreening;
}): Promise<RiskCheckResult> {
  const { userId, amount, destinationAddress, db, screening } = params;
  const config = params.config ?? DEFAULT_RISK_CONFIG;

  // 0. 金额线格式校验：与实付路径同一个解析器（BigInt）。
  //    非十进制整数（0x.../1e3/带小数点/负号）一律拒绝，既堵住「闸门与实付解析不一致」的绕过，
  //    也避免 BigInt(userString) 直接抛异常把路由打成 500。
  const amountRaw = String(amount ?? '').trim();
  if (!/^\d+$/.test(amountRaw)) {
    return { allowed: false, reason: `Bridge 金额格式非法（必须是最小单位十进制整数）: ${amountRaw.slice(0, 32)}` };
  }

  // 1. 地址检查
  if (destinationAddress) {
    const addrCheck = checkHighRiskAddress(destinationAddress, screening);
    if (!addrCheck.allowed) return addrCheck;
  }

  // 2. 最小金额检查
  if (BigInt(amountRaw) < BigInt(config.minBridgeAmount)) {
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
  const newAmount = currentAmount + BigInt(amountRaw);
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
  stateStore?: D1StateStore;       // 用于高频告警计数
}): Promise<RiskCheckResult> {
  const { userId, amount, db, stateStore } = params;
  const config = params.config ?? DEFAULT_RISK_CONFIG;

  // 金额线格式校验（同上：BigInt 语义 + 防 BigInt(userString) 抛异常打成 500）
  const amountRaw = String(amount ?? '').trim();
  if (!/^\d+$/.test(amountRaw)) {
    return { allowed: false, reason: `Swap 金额格式非法（必须是最小单位十进制整数）: ${amountRaw.slice(0, 32)}` };
  }

  // 最小金额检查
  if (BigInt(amountRaw) < BigInt(config.minSwapAmount)) {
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
  const newAmount = currentAmount + BigInt(amountRaw);
  if (newAmount > BigInt(config.maxSwapAmountPerDay)) {
    return {
      allowed: false,
      reason: `今日 Swap 金额已达上限`,
      currentAmount: currentAmount.toString(),
      limitAmount: config.maxSwapAmountPerDay,
    };
  }

  // 高频检查（D1 state-store 计数器）
  let isHighFrequency = false;
  if (stateStore) {
    const hourKey = `risk:swap:hour:${userId}:${getCurrentHourKey()}`;
    const hourCountRaw = await stateStore.get(hourKey);
    const hourCount = hourCountRaw ? parseInt(hourCountRaw) : 0;

    if (hourCount >= config.alertSwapCountPerHour) {
      isHighFrequency = true;
      console.warn(`[RiskControl] ⚠️ High frequency swap alert: user=${userId.slice(0, 8)}... hourCount=${hourCount + 1}`);
    }

    await stateStore.put(hourKey, String(hourCount + 1), { expirationTtl: 3600 });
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
  amount: string;            // 最小单位十进制整数字符串（USDC 6 位精度）
  destinationAddress?: string;
  config?: RiskConfig;
  db: ReturnType<typeof drizzle>;
  /** 高风险地址名单（loadHighRiskScreening 解析）。省略 → 未配置，enforce 模式下拒绝 */
  screening?: HighRiskScreening;
}): Promise<RiskCheckResult> {
  const { userId, amount, destinationAddress, db, screening } = params;
  const config = params.config ?? DEFAULT_RISK_CONFIG;

  // 金额线格式校验（与 checkApprovalRequired / 实付路径同为 BigInt 语义，见 Bridge 版注释）
  const amountRaw = String(amount ?? '').trim();
  if (!/^\d+$/.test(amountRaw)) {
    return { allowed: false, reason: `出金金额格式非法（必须是最小单位十进制整数）: ${amountRaw.slice(0, 32)}` };
  }

  // 地址检查
  if (destinationAddress) {
    const addrCheck = checkHighRiskAddress(destinationAddress, screening);
    if (!addrCheck.allowed) return addrCheck;
  }

  // 最小金额检查
  if (BigInt(amountRaw) < BigInt(config.minWithdrawAmount)) {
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
  const newAmount = currentAmount + BigInt(amountRaw);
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
