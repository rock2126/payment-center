/**
 * 出入金币种配置读取（worker 侧）
 *
 * 数据来源：D1 deposit_withdraw_config（由 trade-solana 定时 POST /api/deposit-config/sync 推送）。
 * 供 supportedChains / supportedTokens 与内部限额/费率校验读取。
 * DB 为空或异常时返回 null，调用方回退到硬编码静态配置，保证前端永不被打挂。
 */
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../index';
import { depositWithdrawConfig, type DepositWithdrawConfig } from '../database/privy-schema';

/** chain_network（Ethereum/Tron/Solana）→ 内部 chainId（ETH/TRON/SOL） */
export function chainNetworkToId(network: string): string {
  const map: Record<string, string> = {
    ETHEREUM: 'ETH', TRON: 'TRON', SOLANA: 'SOL',
  };
  return map[(network || '').toUpperCase()] ?? (network || '').toUpperCase();
}

/** 内部 chainId（ETH/TRON/SOL）→ chain_network（Ethereum/Tron/Solana） */
export function chainIdToNetwork(chainId: string): string {
  const map: Record<string, string> = {
    ETH: 'Ethereum', TRON: 'Tron', SOL: 'Solana',
  };
  return map[(chainId || '').toUpperCase()] ?? chainId;
}

/**
 * 读取 worker 缓存的出入金配置。空/异常返回 null（调用方回退静态配置）。
 */
export async function loadDepositWithdrawConfig(env: Env): Promise<DepositWithdrawConfig[] | null> {
  if (!env.D1_SAFEHERON_DATABASE) return null;
  try {
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    const rows = await db.select().from(depositWithdrawConfig).all();
    return rows.length ? rows : null;
  } catch (e: any) {
    console.warn('[deposit-config] load failed, fallback to static:', e);
    return null;
  }
}

/** 按 chainId（ETH/TRON/SOL）分组的配置查找表 */
export interface ConfigLookup {
  /** key: `${chainId}_${currency}` → row */
  byChainToken: Map<string, DepositWithdrawConfig>;
  /** key: chainId → 是否有任一入金开启的币种 */
  depositChains: Set<string>;
  /** key: chainId → 是否有任一出金开启的币种 */
  withdrawChains: Set<string>;
}

export function buildConfigLookup(rows: DepositWithdrawConfig[]): ConfigLookup {
  const byChainToken = new Map<string, DepositWithdrawConfig>();
  const depositChains = new Set<string>();
  const withdrawChains = new Set<string>();
  for (const r of rows) {
    const cid = chainNetworkToId(r.chainNetwork);
    const currency = r.currency.toUpperCase();
    // TRC20-USDC 已下线；外部配置同步中的历史行不得重新开启入金能力。
    if (cid === 'TRON' && currency === 'USDC') continue;
    byChainToken.set(`${cid}_${currency}`, r);
    if (r.depositStatus === 1) depositChains.add(cid);
    if (r.withdrawStatus === 1) withdrawChains.add(cid);
  }
  return { byChainToken, depositChains, withdrawChains };
}
