/**
 * Safeheron Gas Wallet 储备监控 + backend gas 钱包自动资助
 *
 * 背景（见用户提供的 excalidraw 流程图）：
 *   Mullet Gas Wallet 是 ETH / SOL / TRX 的中央资金源。Cron 同时检查中央储备和 backend
 *   faucet/sponsor 钱包；目标余额不足时，由 Gas Wallet 通过已审批白名单向目标钱包资助。
 *
 * TRON 能量租赁走 CatFee/TronSave；本模块同时维护 CatFee 预付 TRX 余额，
 * 但不直接参与能量下单。TronSave 暂无自动充值目标配置，仍仅告警。
 *
 * 依赖环境变量：
 *   SAFEHERON_GAS_API_KEY / SAFEHERON_GAS_RSA_PRIVATE_KEY / SAFEHERON_GAS_PLATFORM_PUBLIC_KEY
 *     — Gas Wallet 专用 API Key 三件套（见 client.ts createSafeheronGasClient）
 *   SAFEHERON_GAS_ACCOUNT_KEY               — Gas Wallet 的 accountKey（必须显式配置）
 *   GAS_WALLET_AUTO_TOPUP_ENABLED            — production/test 默认配置为 'true'；显式设为 'false' 可停用
 *   GAS_WALLET_{ETH,SOL,TRX}_MIN / _TOPUP    — 中央储备下限 / 单次目标资助量
 *   GAS_WALLET_{ETH,SOL,TRX}_TARGET_MIN      — backend 目标钱包触发阈值
 *   GAS_WALLET_{ETH,SOL,TRX}_TARGET_ADDRESS / _TARGET_WHITELIST_KEY
 *     — 固定目标地址及其已审批 Safeheron 白名单 key
 */

import { createSafeheronClient, createSafeheronGasClient } from './client';
import { createTransactionService, createGasTransactionService } from './transaction.service';
import { getAccountBalance as getCatFeeAccountBalance } from '../catfee-energy-rental';
import Decimal from 'decimal.js';
import { getEvmBalance, getSolBalance, getTrxBalance, resolveTestMonitoringWebhook, sendLarkTable, type LarkTableRow } from '../../cron/wallet-monitor';
import type { Env } from '../../index';

/**
 * 中央 Gas Wallet 凭证选择（2026-08-14 方案二 MULLET-DEC-GAS-001）：
 *   - prod：中央 Gas Wallet = Mullet TRC20 Gas（accountsqmgp3e0hozlrtics8184d62359f8002），
 *     属主工作空间/主账户，走主凭证（SAFEHERON_API_KEY / createTransactionService）。
 *   - test/dev：中央 Gas Wallet = SAFEHERON_GAS_ACCOUNT_KEY，走隔离的 Gas 专用凭证
 *     （SAFEHERON_GAS_* / createGasTransactionService）。
 */
function isProd(env: Env): boolean {
  return (env as any).NODE_ENV === 'production';
}

/** 按环境选择中央 Gas Wallet 的 SafeheronClient（prod 主凭证 / test Gas 凭证）。 */
function createGasWalletClient(env: Env): ReturnType<typeof createSafeheronClient> {
  return isProd(env) ? createSafeheronClient(env) : createSafeheronGasClient(env);
}

/** 按环境选择中央 Gas Wallet 的交易服务（prod 主凭证 / test Gas 凭证）。 */
function createGasWalletTxService(env: Env): ReturnType<typeof createTransactionService> {
  return isProd(env) ? createTransactionService(env) : createGasTransactionService(env);
}

/** 中央 Gas Wallet 账户 key：prod 固定 Mullet TRC20 Gas，test/dev 用 SAFEHERON_GAS_ACCOUNT_KEY。 */
const PROD_GAS_WALLET_ACCOUNT_KEY = 'accountsqmgp3e0hozlrtics8184d62359f8002';

interface CoinInfoResponse {
  coinKey: string;
  coinBalance?: string;
  balance?: string;
  frozenBalance?: string;
  availableBalance?: string;
  addressList?: Array<{ address: string; addressType?: string; derivePath?: string }>;
}

/** 原生 gas 币种配置：使用 Safeheron account coin API 返回的精确 coinKey。 */
interface NativeCoinSpec {
  label: string;
  coinKey: string;
  chainType: 'ETH' | 'SOL' | 'TRON';
  defaultMin: string;
  defaultTopup: string;
  defaultTargetMin: string;
  envMinKey: keyof Env;
  envTopupKey: keyof Env;
  envTargetMinKey: keyof Env;
  envTargetAddressKey: keyof Env;
  envTargetWhitelistKey: keyof Env;
  targetBalanceSource?: 'chain' | 'catfee';
}

const NATIVE_COINS: NativeCoinSpec[] = [
  // ⛔ ETH/SOL/TronSave 补水已禁用（2026-08-13，业务要求只保留 CatFee 能量租赁补水）。
  // 注释保留便于日后恢复；保留条目只参与展示/日志，不再触发自动资助。
  // { label: 'ETH', coinKey: 'ETH', chainType: 'ETH', defaultMin: '0.01', defaultTopup: '0.001', defaultTargetMin: '0.001', envMinKey: 'GAS_WALLET_ETH_MIN', envTopupKey: 'GAS_WALLET_ETH_TOPUP', envTargetMinKey: 'GAS_WALLET_ETH_TARGET_MIN', envTargetAddressKey: 'GAS_WALLET_ETH_TARGET_ADDRESS', envTargetWhitelistKey: 'GAS_WALLET_ETH_TARGET_WHITELIST_KEY' },
  // { label: 'SOL', coinKey: 'SOL_SOLANA_MAINNET', chainType: 'SOL', defaultMin: '0.1', defaultTopup: '0.01', defaultTargetMin: '0.01', envMinKey: 'GAS_WALLET_SOL_MIN', envTopupKey: 'GAS_WALLET_SOL_TOPUP', envTargetMinKey: 'GAS_WALLET_SOL_TARGET_MIN', envTargetAddressKey: 'GAS_WALLET_SOL_TARGET_ADDRESS', envTargetWhitelistKey: 'GAS_WALLET_SOL_TARGET_WHITELIST_KEY' },
  // label 仅用于展示/日志/Lark 表格与 Safeheron 交易 note，不参与任何匹配
  // （白名单校验走 envTargetWhitelistKey 的 UUID + 地址比对，见 validateSponsorshipTarget）。
  // 叫 'Privy-Tron Gas TRX' 而不是裸 'TRX'：TRON 侧有两个资助目标（Privy-Tron Gas Wallet / CatFee），
  // 只写 TRX 在告警和日志里跟下面那条分不清是哪个。
  // ⛔ Privy-Tron Gas Wallet 补水已禁用（2026-08-14 方案二 MULLET-DEC-GAS-001：TRX 全部存放于
  //    Safeheron，激活 sponsor 统一走 Safeheron 钱包 B，Privy-Tron Gas Wallet 不再参与）。
  //    注释保留便于日后恢复。
  // { label: 'Privy-Tron Gas TRX', coinKey: 'TRX', chainType: 'TRON', defaultMin: '100', defaultTopup: '10', defaultTargetMin: '10', envMinKey: 'GAS_WALLET_TRX_MIN', envTopupKey: 'GAS_WALLET_TRX_TOPUP', envTargetMinKey: 'GAS_WALLET_TRX_TARGET_MIN', envTargetAddressKey: 'GAS_WALLET_TRX_TARGET_ADDRESS', envTargetWhitelistKey: 'GAS_WALLET_TRX_TARGET_WHITELIST_KEY' },
  // ✅ CatFee 能量租赁补水：向 CatFee 充值地址补水购买能量
  { label: 'CatFee TRX', coinKey: 'TRX', chainType: 'TRON', defaultMin: '100', defaultTopup: '10', defaultTargetMin: '10', envMinKey: 'GAS_WALLET_TRX_MIN', envTopupKey: 'CATFEE_TOPUP_TRX', envTargetMinKey: 'CATFEE_MIN_TRX', envTargetAddressKey: 'CATFEE_RECHARGE_ADDRESS', envTargetWhitelistKey: 'CATFEE_RECHARGE_WHITELIST_KEY', targetBalanceSource: 'catfee' },
];

const SPONSOR_IDEMPOTENCY_PREFIX = 'gas2';

function envDecimal(env: Env, key: keyof Env, fallback: string): Decimal {
  const raw = (env as any)[key];
  try {
    const value = new Decimal(raw ?? fallback);
    return value.isPositive() ? value : new Decimal(fallback);
  } catch {
    return new Decimal(fallback);
  }
}

/**
 * 返回显式绑定的 Gas Wallet accountKey。
 * 禁止按账户列表自动选择：API Key 可能看见多个业务钱包，取第一条会误转资金。
 * prod 固定 Mullet TRC20 Gas；test/dev 用 SAFEHERON_GAS_ACCOUNT_KEY。
 */
export async function discoverGasWalletAccountKey(env: Env): Promise<string> {
  if (isProd(env)) return PROD_GAS_WALLET_ACCOUNT_KEY;
  const accountKey = env.SAFEHERON_GAS_ACCOUNT_KEY?.trim();
  if (!accountKey) {
    throw new Error('[GasWallet] SAFEHERON_GAS_ACCOUNT_KEY 未配置，拒绝自动选择业务钱包');
  }
  return accountKey;
}

/** 查询 Gas Wallet 名下所有代币余额（原始 Safeheron 响应） */
export async function getGasWalletBalances(env: Env, accountKey?: string): Promise<CoinInfoResponse[]> {
  const gasClient = createGasWalletClient(env);
  const key = accountKey ?? await discoverGasWalletAccountKey(env);
  const data = await gasClient.post<CoinInfoResponse[]>('/v1/account/coin/list', { accountKey: key });
  return data ?? [];
}

export interface GasWalletCheckResult {
  label: string;
  coinKey: string;
  sourceAddress?: string;
  balance: number;
  min: number;
  topup: number;
  below: boolean;
  toppedUp: boolean;
  targetAddress?: string;
  targetBalance?: number;
  targetMin?: number;
  targetBelow?: boolean;
  error?: string;
}

export interface GasWalletTargetWhitelist {
  label: string;
  address?: string;
  envKey: keyof Env;
  whitelistKey?: string;
  whitelistStatus?: string;
}

/** 仅匹配本环境固定配置的 Gas 资助目标，不返回其他 Safeheron 白名单。 */
export async function getGasWalletTargetWhitelists(env: Env): Promise<GasWalletTargetWhitelist[]> {
  // 凭证检查：prod 用主凭证（SAFEHERON_API_KEY），test/dev 用 Gas 凭证（SAFEHERON_GAS_*）。
  // 未配置对应凭证时返回空列表，避免空凭证调用报错。
  const hasCreds = isProd(env)
    ? Boolean(env.SAFEHERON_API_KEY && env.SAFEHERON_RSA_PRIVATE_KEY && env.SAFEHERON_PLATFORM_PUBLIC_KEY)
    : Boolean(env.SAFEHERON_GAS_API_KEY && env.SAFEHERON_GAS_RSA_PRIVATE_KEY && env.SAFEHERON_GAS_PLATFORM_PUBLIC_KEY);
  if (!hasCreds) {
    console.warn('[GasWallet] Safeheron 凭证未配置，跳过白名单查询');
    return [];
  }
  const client = createGasWalletClient(env);
  const list = await client.post<Array<{
    whitelistKey?: string;
    address?: string;
    whitelistStatus?: string;
  }>>('/v1/whitelist/list', { limit: 100 });

  return NATIVE_COINS
    .filter((spec) => spec.targetBalanceSource !== 'catfee' || (env.CATFEE_API_KEY && env.CATFEE_API_SECRET))
    .map((spec) => {
      const address = String((env as any)[spec.envTargetAddressKey] ?? '').trim();
      const match = (list ?? []).find((entry) =>
        entry.address?.toLowerCase() === address.toLowerCase());
      return {
        label: spec.label,
        address: address || undefined,
        envKey: spec.envTargetWhitelistKey,
        whitelistKey: match?.whitelistKey,
        whitelistStatus: match?.whitelistStatus,
      };
    });
}

async function getTargetBalance(spec: NativeCoinSpec, address: string, env: Env): Promise<Decimal> {
  if (spec.targetBalanceSource === 'catfee') {
    const account = await getCatFeeAccountBalance(env);
    if (!account) throw new Error('CatFee 账户余额查询失败');
    if (account.rechargeAddress !== address) throw new Error('CatFee API 返回的充值地址与配置不匹配');
    return new Decimal(account.balanceTrx);
  }
  if (spec.chainType === 'ETH') {
    const rpc = env.ETHEREUM_RPC_URL ?? (env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/eth');
    return new Decimal(await getEvmBalance(address, rpc));
  }
  if (spec.chainType === 'SOL') return new Decimal(await getSolBalance(address, env));
  return new Decimal(await getTrxBalance(address, env));
}

async function validateSponsorshipTarget(
  env: Env,
  spec: NativeCoinSpec,
  address: string,
  whitelistKey: string,
): Promise<void> {
  const client = createGasWalletClient(env);
  // ⛔ 白名单验证已注释（2026-08-14，业务要求跳过白名单校验直接补水）
  // const whitelist = await client.post<{ address?: string; whitelistStatus?: string }>('/v1/whitelist/one', {
  //   whitelistKey,
  //   address: '',
  // });
  // if (whitelist.whitelistStatus !== 'APPROVED' || whitelist.address?.toLowerCase() !== address.toLowerCase()) {
  //   throw new Error('目标 Safeheron 白名单未审批或地址不匹配');
  // }

  const checked = await client.post<{ addressValid?: boolean; amlValid?: boolean; contract?: boolean }>('/v1/coin/address/check', {
    coinKey: spec.coinKey,
    address,
    checkAddressValid: true,
    checkAml: true,
    checkContract: true,
  });
  if (!checked.addressValid || checked.amlValid === false || checked.contract) {
    throw new Error(
      `目标地址检查未通过（addressValid=${String(checked.addressValid)}, amlValid=${String(checked.amlValid)}, contract=${String(checked.contract)}）`,
    );
  }
}

/** 检查中央储备和 backend 目标钱包；只从 Gas Wallet 向已审批白名单目标资助。 */
export async function checkAndTopUpGasWallet(env: Env): Promise<GasWalletCheckResult[]> {
  // 凭证检查：prod 用主凭证（SAFEHERON_API_KEY），test/dev 用 Gas 凭证（SAFEHERON_GAS_*）。
  const hasCreds = isProd(env)
    ? Boolean(env.SAFEHERON_API_KEY && env.SAFEHERON_RSA_PRIVATE_KEY && env.SAFEHERON_PLATFORM_PUBLIC_KEY)
    : Boolean(env.SAFEHERON_GAS_API_KEY && env.SAFEHERON_GAS_RSA_PRIVATE_KEY && env.SAFEHERON_GAS_PLATFORM_PUBLIC_KEY);
  if (!hasCreds) {
    console.warn('[GasWallet] Safeheron 凭证未配置，跳过 Gas Wallet 监控');
    return [];
  }

  const autoTopupEnabled = env.GAS_WALLET_AUTO_TOPUP_ENABLED === 'true';

  let accountKey: string;
  let balances: CoinInfoResponse[];
  try {
    accountKey = await discoverGasWalletAccountKey(env);
    balances = await getGasWalletBalances(env, accountKey);
  } catch (err) {
    console.error('[GasWallet] 查询余额失败:', err);
    const error = err instanceof Error ? err.message : String(err);
    const result: GasWalletCheckResult = {
      label: 'API',
      coinKey: '',
      balance: 0,
      min: 0,
      topup: 0,
      below: true,
      toppedUp: false,
      error,
    };
    await sendLarkTable(
      '🚨 Gas Wallet 监控失败',
      new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
      [{ name: 'Gas Wallet API', value: '查询失败', ok: false, errorText: error }],
      '⛽ 无法确认 Safeheron Gas Wallet 余额，请检查账户绑定、API 凭证和网络。',
      resolveTestMonitoringWebhook(env, env.GAS_WALLET_LARK_WEBHOOK_URL, env.LARK_WEBHOOK_URL),
    );
    return [result];
  }

  const results: GasWalletCheckResult[] = [];
  const committedTopups = new Map<string, Decimal>();

  for (const spec of NATIVE_COINS) {
    if (spec.targetBalanceSource === 'catfee' && (!env.CATFEE_API_KEY || !env.CATFEE_API_SECRET)) continue;

    const coin = balances.find((c) => c.coinKey === spec.coinKey);
    const min = envDecimal(env, spec.envMinKey, spec.defaultMin);
    const topup = envDecimal(env, spec.envTopupKey, spec.defaultTopup);
    const targetMin = envDecimal(env, spec.envTargetMinKey, spec.defaultTargetMin);
    const targetAddress = String((env as any)[spec.envTargetAddressKey] ?? '').trim();
    const whitelistKey = String((env as any)[spec.envTargetWhitelistKey] ?? '').trim();

    if (!coin) {
      results.push({ label: spec.label, coinKey: spec.coinKey, balance: 0, min: min.toNumber(), topup: topup.toNumber(), below: true, toppedUp: false, error: '未在 Gas Wallet 中找到该币种（未添加或未激活）' });
      continue;
    }

    let balance: Decimal;
    try {
      balance = new Decimal(coin.availableBalance ?? coin.coinBalance ?? coin.balance ?? '0');
      if (balance.isNegative()) throw new Error('negative');
    } catch {
      results.push({ label: spec.label, coinKey: coin.coinKey, balance: 0, min: min.toNumber(), topup: topup.toNumber(), below: true, toppedUp: false, error: 'Safeheron 返回了无效余额' });
      continue;
    }

    const below = balance.lt(min);
    const sourceAddress = coin.addressList?.find(({ address }) => Boolean(address?.trim()))?.address.trim();
    const availableForSponsorship = balance.minus(committedTopups.get(spec.coinKey) ?? 0);
    let toppedUp = false;
    let error: string | undefined;
    let targetBalance: Decimal | undefined;
    let targetBelow: boolean | undefined;

    if (!targetAddress) {
      error = `未配置 ${String(spec.envTargetAddressKey)}`;
    } else {
      try {
        targetBalance = await getTargetBalance(spec, targetAddress, env);
        targetBelow = targetBalance.lt(targetMin);
      } catch (err) {
        error = `backend 目标余额查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (!error && targetBelow) {
      if (!autoTopupEnabled) {
        error = '自动资助未开启（GAS_WALLET_AUTO_TOPUP_ENABLED != true），仅告警';
      } else if (!whitelistKey) {
        error = `未配置 ${String(spec.envTargetWhitelistKey)}`;
      } else if (availableForSponsorship.lt(topup)) {
        error = `Gas Wallet 余额不足以完成单笔资助 ${topup.toString()} ${spec.label}`;
      } else {
        const hour = new Date().toISOString().slice(0, 13).replace(/[-T:]/g, '');
        try {
          // 白名单验证已在 validateSponsorshipTarget 内部注释（2026-08-14），地址检查仍保留
          await validateSponsorshipTarget(env, spec, targetAddress, whitelistKey);
          await createGasWalletTxService(env).transferToWhitelist({
            sourceAccountKey: accountKey,
            destinationWhitelistKey: whitelistKey,
            destinationAddress: targetAddress,
            coin: coin.coinKey,
            chainType: spec.chainType,
            amount: topup.toString(),
            note: `Gas Wallet sponsor backend ${spec.label}`,
            idempotencyKey: `${SPONSOR_IDEMPOTENCY_PREFIX}:${accountKey}:${whitelistKey}:${coin.coinKey}:${hour}`,
          });
          toppedUp = true;
          committedTopups.set(spec.coinKey, (committedTopups.get(spec.coinKey) ?? new Decimal(0)).plus(topup));
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          console.error(`[GasWallet] ${spec.label} backend 自动资助失败 (customerRefId hour=${hour}):`, err);
        }
      }
    }

    results.push({
      label: spec.label,
      coinKey: coin.coinKey,
      sourceAddress,
      balance: balance.toNumber(),
      min: min.toNumber(),
      topup: topup.toNumber(),
      below,
      toppedUp,
      targetAddress: targetAddress || undefined,
      targetBalance: targetBalance?.toNumber(),
      targetMin: targetMin.toNumber(),
      targetBelow,
      error,
    });
  }

  const hasAlert = results.some((r) => r.below || r.targetBelow || r.error || !r.sourceAddress);
  if (hasAlert) {
    const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const sourceRows: LarkTableRow[] = results
      .filter((result, index) => results.findIndex(({ coinKey }) => coinKey === result.coinKey) === index)
      .map((r) => ({
        name: `Gas Wallet 储备 ${r.label}`,
        value: `${r.balance.toFixed(4)} (下限 ${r.min})`,
        address: r.sourceAddress,
        ok: !r.below && Boolean(r.sourceAddress),
        errorText: r.sourceAddress ? undefined : 'Safeheron 未返回中央收款地址',
      }));
    const targetRows: LarkTableRow[] = results.map((r) => ({
        name: `Backend 资助目标 ${r.label}`,
        value: r.targetBalance == null ? '—' : `${r.targetBalance.toFixed(4)} (触发 ${r.targetMin})`,
        address: r.targetAddress,
        ok: !r.targetBelow && !r.error,
        errorText: r.toppedUp ? `已从 Gas Wallet 资助 +${r.topup}` : r.error,
      }));
    const rows = [...sourceRows, ...targetRows];
    await sendLarkTable(
      results.some((r) => (r.below || r.targetBelow) && !r.toppedUp) ? '🚨 Gas Wallet 资助告警' : '💰 Gas Wallet 资助巡检',
      timestamp,
      rows,
      autoTopupEnabled
        ? '⛽ Gas Wallet 是中央资金源；只向已审批的 backend 白名单钱包资助。TRON Energy 仍由 CatFee/TronSave 租赁。'
        : '⛽ 当前仅监控。请先给 Gas Wallet 注资并确认目标白名单，再开启自动资助。',
      resolveTestMonitoringWebhook(env, env.GAS_WALLET_LARK_WEBHOOK_URL, env.LARK_WEBHOOK_URL),
    );
  }

  return results;
}
