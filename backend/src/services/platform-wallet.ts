/**
 * Platform Wallet Service — 六大 Safeheron 平台钱包（需求文档 V2.0 §3）
 *
 * 所有平台钱包仅部署于 Solana，由 Safeheron MPC+TEE 托管，转出一律 Safeheron 签名。
 * 本服务提供统一的钱包解析（按 type 查 walletId/address/coinKey）与签名权责守卫。
 *
 * 签名权责红线（§2.3 强制对照表）：
 *   - 任何【用户子地址】转出 → 必须 Privy 签名
 *   - 任何【平台钱包】转出   → 必须 Safeheron 签名
 * 代码层用 assertSigner() 在发起链上动作前强制断言，杜绝越权。
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import { platformWallets, type PlatformWallet } from '../database/privy-schema';
import type { Env } from '../index';

type DB = ReturnType<typeof drizzle>;

/** 六大平台钱包类型（§3） */
export const PlatformWalletType = {
  SOL_COLLECT:   'sol_collect',   // §3.1 Safeheron SOL 归集钱包（承接全用户 USDC/USDT 入金归集）
  WITHDRAW_HOT:  'withdraw_hot',  // §3.2 多链出金热钱包（SOL/EVM(ETH·BSC)/TRON，Safeheron 托管）
  MUSD_MANAGER:  'musd_manager',  // §3.3 MUSD 管理钱包（入金发放 + 出金回收）
  MUSD_LD:       'musd_ld',       // §3.4 LD 交易结算钱包（盈亏/手续费/库存费）
  MUSD_AGENT:    'musd_agent',    // §3.5 代理商返佣钱包
  MUSD_ACTIVITY: 'musd_activity', // §3.6 活动支出钱包
} as const;

export type PlatformWalletType = typeof PlatformWalletType[keyof typeof PlatformWalletType];

export const ALL_PLATFORM_WALLET_TYPES: PlatformWalletType[] = [
  PlatformWalletType.SOL_COLLECT,
  PlatformWalletType.WITHDRAW_HOT,
  PlatformWalletType.MUSD_MANAGER,
  PlatformWalletType.MUSD_LD,
  PlatformWalletType.MUSD_AGENT,
  PlatformWalletType.MUSD_ACTIVITY,
];

/** 钱包元数据：用途说明 + 主币种（用于初始化 & 展示） */
export const PLATFORM_WALLET_META: Record<PlatformWalletType, {
  name: string; coinKey: string; purpose: string; envWalletIdKey: keyof Env;
}> = {
  sol_collect:   { name: 'Safeheron SOL 归集钱包', coinKey: 'SOL_USDC', purpose: 'Safeheron 托管的 Solana 归集钱包，承接全用户 USDC/USDT 入金归集（env 键名沿用 SAFEHERON_USDC_COLD_WALLET_ID）', envWalletIdKey: 'SAFEHERON_USDC_COLD_WALLET_ID' },
  withdraw_hot:  { name: '多链出金热钱包', coinKey: 'SOL_USDC', purpose: 'Safeheron 托管的多链(SOL/EVM(ETH·BSC)/TRON)出金热钱包，支撑全用户出金付款', envWalletIdKey: 'SAFEHERON_HOT_WALLET_ID' },
  musd_manager:  { name: 'MUSD 管理钱包', coinKey: 'MUSD_SPLTOKEN_SOLANA_MAINNET', purpose: '入金 1:1 发放 MUSD、出金回收 MUSD', envWalletIdKey: 'SAFEHERON_MUSD_MANAGER_WALLET_ID' },
  musd_ld:       { name: 'LD 交易结算钱包', coinKey: 'MUSD_SPLTOKEN_SOLANA_MAINNET', purpose: '交易盈亏、手续费、库存费专项结算', envWalletIdKey: 'SAFEHERON_MUSD_LD_WALLET_ID' },
  musd_agent:    { name: '代理商返佣钱包', coinKey: 'MUSD_SPLTOKEN_SOLANA_MAINNET', purpose: '全网代理佣金专项发放', envWalletIdKey: 'SAFEHERON_MUSD_AGENT_WALLET_ID' },
  musd_activity: { name: '活动支出钱包',  coinKey: 'MUSD_SPLTOKEN_SOLANA_MAINNET', purpose: '平台运营活动奖励专项发放', envWalletIdKey: 'SAFEHERON_MUSD_ACTIVITY_WALLET_ID' },
};

/** 签名主体 */
export type SignProvider = 'privy' | 'safeheron';

/**
 * 解析某个平台钱包类型对应的签名主体——平台钱包恒为 Safeheron。
 */
export function resolveSigner(_type: PlatformWalletType): SignProvider {
  return 'safeheron';
}

/**
 * 签名权责守卫（§2.3 红线）。在发起任何链上转出前调用。
 *
 * @param expected  该笔转出应由哪方签名（平台钱包→safeheron；用户子地址→privy）
 * @param actual    实际即将使用的签名主体
 * @param context   出错时的上下文描述（便于审计定位）
 */
export function assertSigner(expected: SignProvider, actual: SignProvider, context: string): void {
  if (expected !== actual) {
    throw new Error(
      `[SignerGuard] 签名权责越权: ${context} 期望由 ${expected} 签名，实际为 ${actual}。` +
      `（红线：平台钱包转出必须 Safeheron，用户子地址转出必须 Privy）`,
    );
  }
}

/**
 * 断言「平台钱包转出」——必须 Safeheron 签名。
 */
export function assertPlatformWalletSigner(type: PlatformWalletType, actual: SignProvider): void {
  assertSigner('safeheron', actual, `平台钱包(${type})转出`);
}

/**
 * 断言「用户子地址转出」——必须 Privy 签名。
 */
export function assertUserAddressSigner(actual: SignProvider, context = '用户子地址转出'): void {
  assertSigner('privy', actual, context);
}

function buildDb(env: Env): DB {
  if (!env.D1_SAFEHERON_DATABASE) {
    throw new Error('[PlatformWallet] D1_SAFEHERON_DATABASE 未配置');
  }
  return drizzle(env.D1_SAFEHERON_DATABASE);
}

/**
 * 按类型获取平台钱包（优先 DB，未落库时回落到 env 兜底）。
 */
export async function getPlatformWallet(env: Env, type: PlatformWalletType): Promise<PlatformWallet | null> {
  const db = buildDb(env);
  const rows = await db.select().from(platformWallets).where(eq(platformWallets.type, type)).limit(1);
  if (rows.length > 0) return rows[0]!;
  return null;
}

/**
 * 解析平台钱包的 Safeheron walletId（DB → env 兜底），未配置抛错。
 */
export async function resolvePlatformWalletId(env: Env, type: PlatformWalletType): Promise<string> {
  const row = await getPlatformWallet(env, type);
  const fromDb = row?.safeheronWalletId ?? row?.walletId;
  if (fromDb) return fromDb;
  const envKey = PLATFORM_WALLET_META[type].envWalletIdKey;
  const fromEnv = env[envKey] as string | undefined;
  if (fromEnv) return fromEnv;
  throw new Error(`[PlatformWallet] 钱包 ${type} 未配置 walletId（DB 与 env 均缺失）`);
}

/**
 * 解析平台钱包的 Solana 地址（DB），未落库抛错。
 */
export async function resolvePlatformWalletAddress(env: Env, type: PlatformWalletType): Promise<string> {
  const row = await getPlatformWallet(env, type);
  if (row?.address) return row.address;
  throw new Error(`[PlatformWallet] 钱包 ${type} 未落库地址，请先执行初始化 /admin/platform-wallets/init`);
}

/**
 * 列出全部平台钱包（用于后台资产监控 §7.1）。
 */
export async function listPlatformWallets(env: Env): Promise<PlatformWallet[]> {
  const db = buildDb(env);
  return db.select().from(platformWallets).all();
}
