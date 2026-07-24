/**
 * Safeheron Gas Wallet 监控 + 自动补水
 *
 * 背景（见用户提供的 excalidraw 流程图）：
 *   在 Safeheron 新建一个独立 Vault Account 专门存放 ETH / SOL / TRX 原生 gas，
 *   由一把权限受限的专用 API Key 操作（仅"读取,发起/取消"，与主账户完全隔离）。
 *   Cron 定期查询余额，低于阈值时从管理/温钱包内部转账（VAULT_ACCOUNT→VAULT_ACCOUNT）补水，
 *   并推送 Lark 告警。
 *
 * TRON 能量（区别于 TRX 原生 gas）走 CatFee/TronSave，见 services/energy-rental.ts +
 * cron/wallet-monitor.ts 的 checkCatFeeBalance/checkTronSaveBalance，与本模块无关。
 *
 * 依赖环境变量：
 *   SAFEHERON_GAS_API_KEY / SAFEHERON_GAS_RSA_PRIVATE_KEY / SAFEHERON_GAS_PLATFORM_PUBLIC_KEY
 *     — Gas Wallet 专用 API Key 三件套（见 client.ts createSafeheronGasClient）
 *   SAFEHERON_GAS_ACCOUNT_KEY               — Gas Wallet 的 accountKey（未设时自动发现）
 *   SAFEHERON_GAS_TOPUP_SOURCE_ACCOUNT_KEY  — 补水来源账户 accountKey（缺省回退 SAFEHERON_WARM_WALLET_ID）
 *   GAS_WALLET_AUTO_TOPUP_ENABLED            — 'true' 才真正发起转账，缺省仅监控告警
 *   GAS_WALLET_{ETH,SOL,TRX}_MIN / _TOPUP    — 各链阈值 / 补水量（人类可读单位）
 */

import { createSafeheronGasClient } from './client';
import { createTransactionService } from './transaction.service';
import { sendLarkTable, LARK_WEBHOOK_URL, type LarkTableRow } from '../../cron/wallet-monitor';
import type { Env } from '../../index';

interface AccountListResponse {
  accountKey: string;
  accountName?: string;
  accountTag?: string;
}

interface CoinInfoResponse {
  coinKey: string;
  coinBalance?: string;
  balance?: string;
  frozenBalance?: string;
  availableBalance?: string;
}

/** 原生 gas 币种配置：按 coinKey 前缀匹配（Safeheron 格式如 ETHEREUM_ETH / TRON_TRX / SOLANA_SOL） */
interface NativeCoinSpec {
  label: string;
  coinKeyPrefix: string;
  defaultMin: number;
  defaultTopup: number;
  envMinKey: keyof Env;
  envTopupKey: keyof Env;
}

const NATIVE_COINS: NativeCoinSpec[] = [
  { label: 'ETH', coinKeyPrefix: 'ETHEREUM_ETH', defaultMin: 0.1, defaultTopup: 0.3, envMinKey: 'GAS_WALLET_ETH_MIN', envTopupKey: 'GAS_WALLET_ETH_TOPUP' },
  { label: 'SOL', coinKeyPrefix: 'SOLANA_SOL', defaultMin: 0.5, defaultTopup: 2, envMinKey: 'GAS_WALLET_SOL_MIN', envTopupKey: 'GAS_WALLET_SOL_TOPUP' },
  { label: 'TRX', coinKeyPrefix: 'TRON_TRX', defaultMin: 500, defaultTopup: 2000, envMinKey: 'GAS_WALLET_TRX_MIN', envTopupKey: 'GAS_WALLET_TRX_TOPUP' },
];

function envNumber(env: Env, key: keyof Env, fallback: number): number {
  const raw = (env as any)[key];
  const parsed = parseFloat(raw ?? '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * 发现 Gas Wallet 的 accountKey（优先用户手工固定的 SAFEHERON_GAS_ACCOUNT_KEY，
 * 未设时取该 API Key 权限范围内的第一个 Vault Account —— 该 Key 权限受限，
 * 通常只能看到自己名下这一个账户）。
 */
export async function discoverGasWalletAccountKey(env: Env): Promise<string> {
  if (env.SAFEHERON_GAS_ACCOUNT_KEY) return env.SAFEHERON_GAS_ACCOUNT_KEY;

  const gasClient = createSafeheronGasClient(env);
  const resp = await gasClient.post<{ content?: AccountListResponse[] } | AccountListResponse[]>(
    '/v1/account/list',
    { pageNumber: 1, pageSize: 20 },
  );
  const list: AccountListResponse[] = Array.isArray(resp) ? resp : ((resp as any)?.content ?? []);
  const first = list[0];
  if (!first?.accountKey) {
    throw new Error('[GasWallet] 未能发现 Vault Account，请确认 Gas Wallet API Key 凭证正确，或手动设置 SAFEHERON_GAS_ACCOUNT_KEY');
  }
  return first.accountKey;
}

/** 查询 Gas Wallet 名下所有代币余额（原始 Safeheron 响应） */
export async function getGasWalletBalances(env: Env, accountKey?: string): Promise<CoinInfoResponse[]> {
  const gasClient = createSafeheronGasClient(env);
  const key = accountKey ?? await discoverGasWalletAccountKey(env);
  const data = await gasClient.post<CoinInfoResponse[]>('/v1/account/coin/list', { accountKey: key });
  return data ?? [];
}

export interface GasWalletCheckResult {
  label: string;
  coinKey: string;
  balance: number;
  min: number;
  topup: number;
  below: boolean;
  toppedUp: boolean;
  error?: string;
}

/**
 * 检查 Gas Wallet 各原生币余额，低于阈值时告警；若 GAS_WALLET_AUTO_TOPUP_ENABLED=true
 * 且配置了补水来源账户，则自动从来源账户内部转账补水（VAULT_ACCOUNT→VAULT_ACCOUNT）。
 *
 * 幂等：customerRefId 按"币种+小时"粒度生成（sweepToHotWallet 内部会用 txKey 做幂等/写库），
 * 避免同一小时内因多次触发而重复补水。
 */
export async function checkAndTopUpGasWallet(env: Env): Promise<GasWalletCheckResult[]> {
  if (!env.SAFEHERON_GAS_API_KEY || !env.SAFEHERON_GAS_RSA_PRIVATE_KEY || !env.SAFEHERON_GAS_PLATFORM_PUBLIC_KEY) {
    console.warn('[GasWallet] SAFEHERON_GAS_* 凭证未配置，跳过 Gas Wallet 监控');
    return [];
  }

  const autoTopupEnabled = env.GAS_WALLET_AUTO_TOPUP_ENABLED === 'true';
  const topupSourceAccountKey = env.SAFEHERON_GAS_TOPUP_SOURCE_ACCOUNT_KEY || env.SAFEHERON_WARM_WALLET_ID;

  let accountKey: string;
  let balances: CoinInfoResponse[];
  try {
    accountKey = await discoverGasWalletAccountKey(env);
    balances = await getGasWalletBalances(env, accountKey);
  } catch (err) {
    console.error('[GasWallet] 查询余额失败:', err);
    return [];
  }

  const results: GasWalletCheckResult[] = [];

  for (const spec of NATIVE_COINS) {
    const coin = balances.find((c) => c.coinKey?.startsWith(spec.coinKeyPrefix));
    const min = envNumber(env, spec.envMinKey, spec.defaultMin);
    const topup = envNumber(env, spec.envTopupKey, spec.defaultTopup);

    if (!coin) {
      results.push({ label: spec.label, coinKey: spec.coinKeyPrefix, balance: 0, min, topup, below: false, toppedUp: false, error: '未在 Gas Wallet 中找到该币种（未添加或未激活）' });
      continue;
    }

    const balance = parseFloat(coin.availableBalance ?? coin.coinBalance ?? coin.balance ?? '0');
    const below = balance < min;
    let toppedUp = false;
    let error: string | undefined;

    if (below && autoTopupEnabled && topupSourceAccountKey) {
      const hour = new Date().toISOString().slice(0, 13).replace(/[-T:]/g, ''); // YYYYMMDDHH
      try {
        const txService = createTransactionService(env);
        await txService.sweepToHotWallet({
          userAccountKey: topupSourceAccountKey,
          hotWalletAccountKey: accountKey,
          coin: coin.coinKey,
          amount: topup.toString(),
          note: `Gas wallet auto top-up ${spec.label}`,
        });
        toppedUp = true;
      } catch (err: any) {
        error = err?.message ?? String(err);
        console.error(`[GasWallet] ${spec.label} 自动补水失败 (customerRefId hour=${hour}):`, err);
      }
    } else if (below && (!autoTopupEnabled || !topupSourceAccountKey)) {
      error = !autoTopupEnabled
        ? '自动补水未开启（GAS_WALLET_AUTO_TOPUP_ENABLED != true），仅告警'
        : '未配置补水来源账户（SAFEHERON_GAS_TOPUP_SOURCE_ACCOUNT_KEY / SAFEHERON_WARM_WALLET_ID）';
    }

    results.push({ label: spec.label, coinKey: coin.coinKey, balance, min, topup, below, toppedUp, error });
  }

  const hasAlert = results.some((r) => r.below || r.error);
  if (hasAlert) {
    const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const rows: LarkTableRow[] = results.map((r) => ({
      name: `Gas Wallet ${r.label}`,
      value: `${r.balance.toFixed(4)} (阈值 ${r.min})`,
      ok: !r.below,
      errorText: r.toppedUp ? `已自动补水 +${r.topup}` : r.error,
    }));
    await sendLarkTable(
      results.some((r) => r.below && !r.toppedUp) ? '🚨 Gas Wallet 余额告警' : '💰 Gas Wallet 余额巡检（已自动补水）',
      timestamp,
      rows,
      autoTopupEnabled
        ? '⛽ Safeheron Gas Wallet 余额不足时会自动从管理钱包补水，请确认补水是否成功。'
        : '⛽ Safeheron Gas Wallet 余额不足，自动补水未开启，请人工核实后从管理钱包转入。',
      env.GAS_WALLET_LARK_WEBHOOK_URL || LARK_WEBHOOK_URL,
    );
  }

  return results;
}
