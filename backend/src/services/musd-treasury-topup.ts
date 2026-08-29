/**
 * MUSD Directory（Treasury 角色）自动调拨
 *
 * 仅允许 musd_treasury → 四个已登记 Safeheron 平台 Vault Account。规则默认关闭；
 * 金额使用 Decimal + 十进制字符串，customerRefId 在 Safeheron API 调用前写入 D1。
 */

import Decimal from 'decimal.js';
import { PublicKey } from '@solana/web3.js';
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import {
  musdTreasuryTopupRecords,
  musdTreasuryTopupRules,
  platformWallets,
} from '../database/privy-schema';
import { safeheronTransactions } from '../database/safeheron-schema';
import type { Env } from '../index';
import {
  PlatformWalletType,
  assertPlatformWalletSigner,
  type PlatformWalletType as PlatformWalletTypeValue,
} from './platform-wallet';
import { buildSafeheronCustomerRef, createTransactionService } from './safeheron/transaction.service';
import { createWalletService } from './safeheron/wallet.service';

export const MUSD_TREASURY_COIN_KEY = 'MUSD_SPLTOKEN_SOLANA_MAINNET';
export const DEFAULT_MUSD_TOPUP_THRESHOLD = '10000';
export const DEFAULT_MUSD_TOPUP_TARGET = '10000';
export const DEFAULT_MUSD_TOPUP_MAX_ONCE = '10000';

export const MUSD_TREASURY_TARGET_TYPES = [
  PlatformWalletType.MUSD_MANAGER,
  PlatformWalletType.MUSD_LD,
  PlatformWalletType.MUSD_AGENT,
  PlatformWalletType.MUSD_ACTIVITY,
] as const;

export type MusdTreasuryTargetType = typeof MUSD_TREASURY_TARGET_TYPES[number];

const NON_TERMINAL_STATUSES = ['pending', 'processing', 'broadcasting', 'confirming'] as const;
const SUCCESS_COOLDOWN_MS = 30 * 60 * 1000;

export interface MusdTopupRuleConfig {
  walletType: MusdTreasuryTargetType;
  enabled: boolean;
  threshold: string;
  targetBalance: string;
  maxOnce: string;
}

export interface MusdTopupCheckResult extends MusdTopupRuleConfig {
  walletName?: string | null;
  address?: string | null;
  balance?: string;
  requestedAmount?: string;
  toppedUp: boolean;
  customerRefId?: string;
  safeheronTxKey?: string;
  skippedReason?: string;
  error?: string;
}

function requireDb(env: Env) {
  if (!env.D1_SAFEHERON_DATABASE) throw new Error('[MusdTreasuryTopup] D1_SAFEHERON_DATABASE 未绑定');
  return drizzle(env.D1_SAFEHERON_DATABASE);
}

export function isMusdTreasuryTargetType(value: string): value is MusdTreasuryTargetType {
  return (MUSD_TREASURY_TARGET_TYPES as readonly string[]).includes(value);
}

export function isValidSolanaAddress(value: string): boolean {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

export async function buildMusdTopupCustomerRef(
  treasuryAccountKey: string,
  walletType: MusdTreasuryTargetType,
  hourBucket: number,
): Promise<string> {
  return buildSafeheronCustomerRef('musdtopup', `${treasuryAccountKey}:${walletType}:${hourBucket}`);
}

function positiveDecimal(value: string, name: string): Decimal {
  let parsed: Decimal;
  try { parsed = new Decimal(value); } catch { throw new Error(`${name} must be a positive decimal`); }
  if (!parsed.isFinite() || parsed.lte(0)) throw new Error(`${name} must be a positive decimal`);
  return parsed;
}

export function validateMusdTopupRule(input: MusdTopupRuleConfig): MusdTopupRuleConfig {
  if (!isMusdTreasuryTargetType(input.walletType)) throw new Error('unsupported MUSD target wallet');
  const threshold = positiveDecimal(String(input.threshold), 'threshold');
  const target = positiveDecimal(String(input.targetBalance), 'targetBalance');
  const maxOnce = positiveDecimal(String(input.maxOnce), 'maxOnce');
  if (target.lt(threshold)) throw new Error('targetBalance must be greater than or equal to threshold');
  return {
    walletType: input.walletType,
    enabled: input.enabled === true,
    threshold: threshold.toString(),
    targetBalance: target.toString(),
    maxOnce: maxOnce.toString(),
  };
}

/** 余额未跌破阈值时返回 0；否则补至目标值，并受单次上限约束。 */
export function calculateMusdTopupAmount(
  balanceValue: string,
  thresholdValue: string,
  targetValue: string,
  maxOnceValue: string,
): string {
  const balance = new Decimal(balanceValue);
  const threshold = positiveDecimal(thresholdValue, 'threshold');
  const target = positiveDecimal(targetValue, 'targetBalance');
  const maxOnce = positiveDecimal(maxOnceValue, 'maxOnce');
  if (!balance.isFinite() || balance.isNegative()) throw new Error('balance must be a non-negative decimal');
  if (target.lt(threshold)) throw new Error('targetBalance must be greater than or equal to threshold');
  if (balance.gte(threshold)) return '0';
  const gap = target.minus(balance);
  return Decimal.min(gap, maxOnce).toString();
}

function defaultRule(walletType: MusdTreasuryTargetType): MusdTopupRuleConfig {
  return {
    walletType,
    enabled: false,
    threshold: DEFAULT_MUSD_TOPUP_THRESHOLD,
    targetBalance: DEFAULT_MUSD_TOPUP_TARGET,
    maxOnce: DEFAULT_MUSD_TOPUP_MAX_ONCE,
  };
}

/** 迁移未执行或查询失败时 fail-closed：返回四条默认关闭规则。 */
export async function loadMusdTreasuryTopupRules(env: Env): Promise<MusdTopupRuleConfig[]> {
  if (!env.D1_SAFEHERON_DATABASE) return MUSD_TREASURY_TARGET_TYPES.map(defaultRule);
  try {
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    const rows = await db.select().from(musdTreasuryTopupRules).all();
    const byType = new Map(rows.map((row) => [row.walletType, row]));
    return MUSD_TREASURY_TARGET_TYPES.map((walletType) => {
      const row = byType.get(walletType);
      return row ? validateMusdTopupRule({
        walletType,
        enabled: row.enabled,
        threshold: row.threshold,
        targetBalance: row.targetBalance,
        maxOnce: row.maxOnce,
      }) : defaultRule(walletType);
    });
  } catch (error) {
    console.error('[MusdTreasuryTopup] 规则读取失败，自动调拨按关闭处理:', error);
    return MUSD_TREASURY_TARGET_TYPES.map(defaultRule);
  }
}

export async function saveMusdTreasuryTopupRule(
  env: Env,
  input: MusdTopupRuleConfig,
  updatedBy?: string,
): Promise<MusdTopupRuleConfig> {
  const value = validateMusdTopupRule(input);
  const db = requireDb(env);
  const now = Date.now();
  await db.insert(musdTreasuryTopupRules).values({
    ...value,
    updatedBy: updatedBy?.slice(0, 128) || null,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoUpdate({
    target: musdTreasuryTopupRules.walletType,
    set: {
      enabled: value.enabled,
      threshold: value.threshold,
      targetBalance: value.targetBalance,
      maxOnce: value.maxOnce,
      updatedBy: updatedBy?.slice(0, 128) || null,
      updatedAt: now,
    },
  });
  return value;
}

export async function getMusdTreasuryTopupOverview(env: Env) {
  const rules = await loadMusdTreasuryTopupRules(env);
  if (!env.D1_SAFEHERON_DATABASE) {
    return { enabled: false, treasuryConfigured: false, treasuryAddress: env.MUSD_TREASURY_WALLET_ADDRESS ?? null, rules, records: [] };
  }
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const records = await db.select().from(musdTreasuryTopupRecords)
    .orderBy(desc(musdTreasuryTopupRecords.createdAt)).limit(50).all()
    .catch(() => []);
  const refs = records.map((record) => record.customerRefId);
  const txRows = refs.length > 0
    ? await db.select().from(safeheronTransactions).where(inArray(safeheronTransactions.txKey, refs)).all().catch(() => [])
    : [];
  const txByRef = new Map(txRows.map((row) => [row.txKey, row]));
  return {
    enabled: env.MUSD_TREASURY_AUTO_TOPUP_ENABLED === 'true',
    treasuryConfigured: Boolean(env.SAFEHERON_MUSD_TREASURY_WALLET_ID && env.MUSD_TREASURY_WALLET_ADDRESS),
    treasuryAddress: env.MUSD_TREASURY_WALLET_ADDRESS ?? null,
    rules,
    records: records.map((record) => {
      const tx = txByRef.get(record.customerRefId);
      return {
        ...record,
        status: tx?.status ?? record.status,
        safeheronTxKey: tx?.safeheronTxId ?? record.safeheronTxKey,
        txHash: tx?.txHash ?? null,
        error: tx?.subStatus ?? record.error,
      };
    }),
  };
}

function decimalBalance(balance: { availableBalance?: string; balance?: string } | null, label: string): Decimal {
  if (!balance) throw new Error(`${label} 未配置 ${MUSD_TREASURY_COIN_KEY}`);
  const value = new Decimal(balance.availableBalance ?? balance.balance ?? '0');
  if (!value.isFinite() || value.isNegative()) throw new Error(`${label} 返回无效余额`);
  return value;
}

export async function checkAndTopUpMusdWallets(env: Env): Promise<MusdTopupCheckResult[]> {
  const rules = await loadMusdTreasuryTopupRules(env);
  const globalEnabled = env.MUSD_TREASURY_AUTO_TOPUP_ENABLED === 'true';
  const treasuryAccountKey = String(env.SAFEHERON_MUSD_TREASURY_WALLET_ID ?? '').trim();
  const treasuryAddress = String(env.MUSD_TREASURY_WALLET_ADDRESS ?? '').trim();
  if (!env.D1_SAFEHERON_DATABASE) {
    return rules.map((rule) => ({ ...rule, toppedUp: false, error: 'D1_SAFEHERON_DATABASE 未绑定' }));
  }

  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const walletService = createWalletService(env);
  let treasuryAvailable = new Decimal(0);
  let treasuryError: string | undefined;
  if (!treasuryAccountKey || !treasuryAddress) {
    treasuryError = '未配置 SAFEHERON_MUSD_TREASURY_WALLET_ID / MUSD_TREASURY_WALLET_ADDRESS';
  } else {
    try {
      treasuryAvailable = decimalBalance(
        await walletService.getBalance(treasuryAccountKey, MUSD_TREASURY_COIN_KEY),
        'MUSD Directory',
      );
    } catch (error) {
      treasuryError = error instanceof Error ? error.message : String(error);
    }
  }

  const results: MusdTopupCheckResult[] = [];
  for (const rule of rules) {
    const result: MusdTopupCheckResult = { ...rule, toppedUp: false };
    try {
      const wallet = await db.select().from(platformWallets)
        .where(and(eq(platformWallets.type, rule.walletType), eq(platformWallets.status, 'active')))
        .limit(1).get();
      if (!wallet) throw new Error(`${rule.walletType} 未配置或未启用`);
      const destinationAccountKey = String(wallet.safeheronWalletId ?? wallet.walletId ?? '').trim();
      if (!destinationAccountKey || !wallet.address) throw new Error(`${rule.walletType} 缺少 Safeheron accountKey/address`);
      result.walletName = wallet.walletName;
      result.address = wallet.address;

      const targetBalance = decimalBalance(
        await walletService.getBalance(destinationAccountKey, MUSD_TREASURY_COIN_KEY),
        rule.walletType,
      );
      result.balance = targetBalance.toString();
      const calculatedAmount = calculateMusdTopupAmount(
        targetBalance.toString(), rule.threshold, rule.targetBalance, rule.maxOnce,
      );
      if (calculatedAmount === '0') {
        result.skippedReason = '余额未低于阈值';
        results.push(result);
        continue;
      }
      result.requestedAmount = calculatedAmount;
      if (!rule.enabled) {
        result.skippedReason = '该钱包自动调拨未开启';
        results.push(result);
        continue;
      }
      if (!globalEnabled) {
        result.skippedReason = 'MUSD_TREASURY_AUTO_TOPUP_ENABLED != true';
        results.push(result);
        continue;
      }
      if (treasuryError) throw new Error(treasuryError);

      // 已提交的同目标内部转账未到终态时，不再创建新调拨。若只有 DB 占位、Safeheron
      // 尚未返回 txKey，则复用原 customerRefId 和原金额安全重试。
      const inFlight = await db.select().from(safeheronTransactions).where(and(
        eq(safeheronTransactions.walletId, treasuryAccountKey),
        eq(safeheronTransactions.toAddress, destinationAccountKey),
        eq(safeheronTransactions.coin, MUSD_TREASURY_COIN_KEY),
        inArray(safeheronTransactions.status, [...NON_TERMINAL_STATUSES]),
      )).orderBy(desc(safeheronTransactions.createdAt)).limit(1).get();
      if (inFlight?.safeheronTxId) {
        result.customerRefId = inFlight.txKey;
        result.safeheronTxKey = inFlight.safeheronTxId;
        result.skippedReason = '已有在途自动调拨';
        results.push(result);
        continue;
      }

      const recentSuccess = await db.select({ txKey: safeheronTransactions.txKey })
        .from(safeheronTransactions).where(and(
          eq(safeheronTransactions.walletId, treasuryAccountKey),
          eq(safeheronTransactions.toAddress, destinationAccountKey),
          eq(safeheronTransactions.coin, MUSD_TREASURY_COIN_KEY),
          eq(safeheronTransactions.status, 'success'),
          gte(safeheronTransactions.updatedAt, new Date(Date.now() - SUCCESS_COOLDOWN_MS)),
        )).limit(1).get();
      if (recentSuccess) {
        result.customerRefId = recentSuccess.txKey;
        result.skippedReason = '最近 30 分钟已有成功调拨，等待余额源同步';
        results.push(result);
        continue;
      }

      const amount = inFlight?.safeheronTxId == null && inFlight
        ? new Decimal(inFlight.amount)
        : new Decimal(calculatedAmount);
      if (!amount.isFinite() || amount.lte(0)) throw new Error('自动调拨金额必须大于 0');
      if (treasuryAvailable.lt(amount)) throw new Error(`Treasury 可用余额不足：${treasuryAvailable.toString()} MUSD`);

      // 实际 Safeheron 请求使用 destinationAccountType=VAULT_ACCOUNT + destinationAccountKey，
      // 不提交外部 destinationAddress。Safeheron /coin/address/check 对自定义 MUSD coinKey
      // 无法可靠验证其所属 Solana 地址，因此这里用 PublicKey 做格式校验；accountKey 与地址
      // 的归属则由 D1 platform_wallets 固定绑定，调用方不能传入任意目标。
      if (!isValidSolanaAddress(wallet.address)) {
        throw new Error(`${rule.walletType} 地址格式校验失败`);
      }
      assertPlatformWalletSigner(rule.walletType as PlatformWalletTypeValue, 'safeheron');

      const hourBucket = Math.floor(Date.now() / 3_600_000);
      const customerRefId = inFlight?.txKey
        ?? await buildMusdTopupCustomerRef(treasuryAccountKey, rule.walletType, hourBucket);
      result.customerRefId = customerRefId;

      // 业务调拨单先落库；唯一 customerRefId 也是跨 isolate 的并发闸门。
      await db.insert(musdTreasuryTopupRecords).values({
        walletType: rule.walletType,
        customerRefId,
        amount: amount.toString(),
        balanceBefore: targetBalance.toString(),
        treasuryBalanceBefore: treasuryAvailable.toString(),
        status: 'pending',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).onConflictDoNothing({ target: musdTreasuryTopupRecords.customerRefId });

      const tx = await createTransactionService(env).sweepToHotWallet({
        userAccountKey: treasuryAccountKey,
        hotWalletAccountKey: destinationAccountKey,
        coin: MUSD_TREASURY_COIN_KEY,
        amount: amount.toString(),
        note: `MUSD Directory auto top-up ${rule.walletType}`,
        idempotencyKey: customerRefId,
      });
      result.toppedUp = true;
      result.requestedAmount = amount.toString();
      result.safeheronTxKey = tx.txKey;
      treasuryAvailable = treasuryAvailable.minus(amount);
      await db.update(musdTreasuryTopupRecords).set({
        safeheronTxKey: tx.txKey,
        status: 'submitted',
        error: null,
        updatedAt: Date.now(),
      }).where(eq(musdTreasuryTopupRecords.customerRefId, customerRefId));
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      if (result.customerRefId) {
        await db.update(musdTreasuryTopupRecords).set({
          status: 'failed', error: result.error.slice(0, 1000), updatedAt: Date.now(),
        }).where(eq(musdTreasuryTopupRecords.customerRefId, result.customerRefId)).catch(() => undefined);
      }
      console.error(`[MusdTreasuryTopup] ${rule.walletType} 自动调拨失败:`, error);
    }
    results.push(result);
  }
  return results;
}
