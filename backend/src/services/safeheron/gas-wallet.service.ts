/**
 * Safeheron Gas Wallet 储备监控 + backend gas 钱包自动资助
 *
 * 背景（见用户提供的 excalidraw 流程图）：
 *   Mullet Gas Wallet 是 ETH / SOL / TRX 的中央资金源。Cron 同时检查中央储备和 backend
 *   faucet/sponsor 钱包；目标余额不足时，由 Gas Wallet 通过已审批白名单向目标钱包资助。
 *
 * TRON 能量租赁走 CatFee/TronSave；本模块维护两者的预付 TRX 余额和自动补水，
 * 但不直接参与能量下单。
 *
 * 依赖环境变量：
 *   SAFEHERON_GAS_API_KEY / SAFEHERON_GAS_RSA_PRIVATE_KEY / SAFEHERON_GAS_PLATFORM_PUBLIC_KEY
 *     — Gas Wallet 专用 API Key 三件套（见 client.ts createSafeheronGasClient）
 *   SAFEHERON_GAS_ACCOUNT_KEY               — Gas Wallet 的 accountKey（必须显式配置）
 *   GAS_WALLET_AUTO_TOPUP_ENABLED            — 缺省 false；仅显式设为 'true' 才允许自动补水
 *   GAS_WALLET_{ETH,SOL,TRX}_MIN / _TOPUP    — 中央储备下限 / 单次目标资助量
 *   GAS_WALLET_{ETH,SOL,TRX}_TARGET_MIN      — backend 目标钱包触发阈值
 *   GAS_WALLET_{ETH,SOL,TRX}_TARGET_ADDRESS / _TARGET_WHITELIST_KEY
 *     — 固定目标地址及其已审批 Safeheron 白名单 key
 */

import { createSafeheronClient, createSafeheronGasClient } from './client';
import {
  createTransactionService,
  createGasTransactionService,
  SafeheronIdempotencyConflictError,
} from './transaction.service';
import { getAccountBalance as getCatFeeAccountBalance } from '../catfee-energy-rental';
import { getTronSaveAccountBalance } from '../tron-energy-rental';
import Decimal from 'decimal.js';
import { getEvmBalance, getSolBalance, getTrxBalance, resolveTestMonitoringWebhook, sendLarkTable, type LarkTableRow } from '../../cron/wallet-monitor';
import type { Env } from '../../index';
import { drizzle } from 'drizzle-orm/d1';
import { gasMonitorAlerts, gasMonitorRules, gasTopupRecords } from '../../database/privy-schema';
import { and, eq, gte, inArray } from 'drizzle-orm';

/**
 * 中央 Gas Wallet 凭证选择（2026-08-14 方案二 MULLET-DEC-GAS-001）：
 *   - prod：中央 Gas Wallet = Mullet TRC20 Gas，属主工作空间/主账户，走主凭证
 *     （SAFEHERON_API_KEY / createTransactionService）；账户 key 在 wrangler.toml
 *     顶层配置 SAFEHERON_GAS_ACCOUNT_KEY。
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
  targetBalanceSource?: 'chain' | 'catfee' | 'tronsave';
  /**
   * gas_monitor_rules.account_key 对应的服务方级别键（如 'catfee'）。
   * 与 checkAndTopUpGasWallet 内部的中央 Gas Wallet accountKey（Safeheron Vault accountKey）
   * 是两个不同的东西——种子数据/管理端 auto-topup/save 都按服务方键存储 per-account 开关，
   * 必须用这个字段去匹配，不能用中央钱包的 accountKey（那样永远匹配不上，开关形同虚设）。
   */
  ruleAccountKey: string;
}

const NATIVE_COINS: NativeCoinSpec[] = [
  // ⛔ ETH/SOL backend 目标补水已禁用；用户侧由 Sponsorship，业务侧由 Gas Service 承担。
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
  { label: 'CatFee TRX', coinKey: 'TRX', chainType: 'TRON', defaultMin: '100', defaultTopup: '10', defaultTargetMin: '10', envMinKey: 'GAS_WALLET_TRX_MIN', envTopupKey: 'CATFEE_TOPUP_TRX', envTargetMinKey: 'CATFEE_MIN_TRX', envTargetAddressKey: 'CATFEE_RECHARGE_ADDRESS', envTargetWhitelistKey: 'CATFEE_RECHARGE_WHITELIST_KEY', targetBalanceSource: 'catfee', ruleAccountKey: 'catfee' },
  // ✅ TronSave 备用供应商同样是预付费账户，余额不足时从中央 Gas Wallet 充值。
  { label: 'TronSave TRX', coinKey: 'TRX', chainType: 'TRON', defaultMin: '100', defaultTopup: '50', defaultTargetMin: '50', envMinKey: 'GAS_WALLET_TRX_MIN', envTopupKey: 'TRONSAVE_TOPUP_TRX', envTargetMinKey: 'TRONSAVE_MIN_TRX', envTargetAddressKey: 'TRONSAVE_RECHARGE_ADDRESS', envTargetWhitelistKey: 'TRONSAVE_RECHARGE_WHITELIST_KEY', targetBalanceSource: 'tronsave', ruleAccountKey: 'tronsave' },
];

const SPONSOR_IDEMPOTENCY_PREFIX = 'gas_topup';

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
 * test/dev 使用 SAFEHERON_GAS_ACCOUNT_KEY secret；生产使用 PROD_SAFEHERON_GAS_ACCOUNT_KEY secret。
 * 保留标准名优先级，便于未来把生产无中断迁回统一命名。
 */
export function resolveGasWalletAccountKey(env: Env): string | undefined {
  return env.SAFEHERON_GAS_ACCOUNT_KEY?.trim()
    || env.PROD_SAFEHERON_GAS_ACCOUNT_KEY?.trim()
    || undefined;
}

export async function discoverGasWalletAccountKey(env: Env): Promise<string> {
  const accountKey = resolveGasWalletAccountKey(env);
  if (!accountKey) {
    throw new Error('[GasWallet] SAFEHERON_GAS_ACCOUNT_KEY/PROD_SAFEHERON_GAS_ACCOUNT_KEY 未配置，拒绝自动选择业务钱包');
  }
  return accountKey;
}

/** 查询 Gas Wallet 名下所有代币余额（原始 Safeheron 响应） */
export async function getGasWalletBalances(
  env: Env,
  accountKey?: string,
  options: { signal?: AbortSignal } = {},
): Promise<CoinInfoResponse[]> {
  const gasClient = createGasWalletClient(env);
  const key = accountKey ?? await discoverGasWalletAccountKey(env);
  const data = await gasClient.post<CoinInfoResponse[]>('/v1/account/coin/list', { accountKey: key }, options);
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

export function resolveAccountAutoTopup(
  rule: { enabled: boolean; autoTopupOverride: boolean | null } | undefined,
  globalAutoTopup: boolean,
): boolean {
  if (!rule) return globalAutoTopup;
  if (!rule.enabled) return false;
  return rule.autoTopupOverride ?? globalAutoTopup;
}

export interface ManualGasTopUpParams {
  target: 'activation' | 'catfee' | 'tronsave';
  coinKey: string;
  amount: string;
  operator: string;
  idempotencyKey: string;
  note?: string;
}

export interface ManualGasTopUpResult {
  txKey: string;
  txHash?: string;
  accountKey: string;
  accountName: string;
  coinKey: string;
  amount: string;
  destinationAddress: string;
  method: 'manual-vault' | 'manual-whitelist';
}

export type GasTopUpErrorCode =
  | 'UNSUPPORTED_COIN'
  | 'INVALID_AMOUNT'
  | 'DATABASE_UNAVAILABLE'
  | 'SOURCE_ACCOUNT_UNAVAILABLE'
  | 'TARGET_NOT_CONFIGURED'
  | 'WHITELIST_NOT_CONFIGURED'
  | 'WHITELIST_NOT_APPROVED'
  | 'TARGET_ADDRESS_REJECTED'
  | 'INSUFFICIENT_BALANCE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'PROVIDER_REQUEST_FAILED'
  | 'AUDIT_WRITE_FAILED';

export class GasTopUpError extends Error {
  constructor(
    readonly errCode: GasTopUpErrorCode,
    readonly httpStatus: 400 | 409 | 422 | 500 | 502 | 503,
    message: string,
    readonly retryable = false,
    readonly data?: Record<string, string>,
  ) {
    super(message);
    this.name = 'GasTopUpError';
  }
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
    .filter((spec) => {
      if (spec.targetBalanceSource === 'catfee') return Boolean(env.CATFEE_API_KEY && env.CATFEE_API_SECRET);
      if (spec.targetBalanceSource === 'tronsave') return Boolean(env.TRONSAVE_API_KEY);
      return true;
    })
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
  if (spec.targetBalanceSource === 'tronsave') {
    const account = await getTronSaveAccountBalance(env);
    if (!account) throw new Error('TronSave 账户余额查询失败');
    if (account.depositAddress !== address) throw new Error('TronSave API 返回的充值地址与配置不匹配');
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
  const whitelist = await client.post<{ address?: string; whitelistStatus?: string }>('/v1/whitelist/one', {
    whitelistKey,
    address: '',
  });
  if (whitelist.whitelistStatus !== 'APPROVED' || whitelist.address?.toLowerCase() !== address.toLowerCase()) {
    throw new GasTopUpError('WHITELIST_NOT_APPROVED', 422, '目标 Safeheron 白名单未审批或地址不匹配');
  }
  const checked = await client.post<{ addressValid?: boolean; amlValid?: boolean; contract?: boolean }>('/v1/coin/address/check', {
    coinKey: spec.coinKey,
    address,
    checkAddressValid: true,
    checkAml: true,
    checkContract: true,
  });
  if (!checked.addressValid || checked.amlValid === false || checked.contract) {
    throw new GasTopUpError(
      'TARGET_ADDRESS_REJECTED',
      422,
      `目标地址检查未通过（addressValid=${String(checked.addressValid)}, amlValid=${String(checked.amlValid)}, contract=${String(checked.contract)}）`,
    );
  }
}

/** 人工补水只允许走当前已启用的固定目标，不接受调用方自定义收款地址或白名单。 */
export async function manuallyTopUpGasWallet(
  env: Env,
  params: ManualGasTopUpParams,
): Promise<ManualGasTopUpResult> {
  if (params.coinKey !== 'TRX') throw new GasTopUpError('UNSUPPORTED_COIN', 400, `不支持人工补水币种: ${params.coinKey}`);

  let amount: Decimal;
  try {
    amount = new Decimal(params.amount);
  } catch {
    throw new GasTopUpError('INVALID_AMOUNT', 400, 'amount 必须是十进制正数');
  }
  if (!amount.isFinite() || !amount.isPositive()) throw new GasTopUpError('INVALID_AMOUNT', 400, 'amount 必须是十进制正数');
  const normalizedAmount = amount.toFixed();
  const db = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) throw new GasTopUpError('DATABASE_UNAVAILABLE', 503, 'D1_SAFEHERON_DATABASE not configured', true);
  let accountKey: string;
  try {
    accountKey = await discoverGasWalletAccountKey(env);
  } catch (error) {
    throw new GasTopUpError('SOURCE_ACCOUNT_UNAVAILABLE', 503, error instanceof Error ? error.message : 'Gas Wallet account unavailable', true);
  }
  const activationWalletId = String(env.SAFEHERON_TRON_ACTIVATE_WALLET_ID ?? '').trim();
  const activationWalletAddress = String(env.SAFEHERON_TRON_ACTIVATE_WALLET_ADDRESS ?? '').trim();
  const catfeeAddress = String(env.CATFEE_RECHARGE_ADDRESS ?? '').trim();
  const catfeeWhitelistKey = String(env.CATFEE_RECHARGE_WHITELIST_KEY ?? '').trim();
  const tronsaveAddress = String(env.TRONSAVE_RECHARGE_ADDRESS ?? '').trim();
  const tronsaveWhitelistKey = String(env.TRONSAVE_RECHARGE_WHITELIST_KEY ?? '').trim();
  const destinationAddress = params.target === 'activation'
    ? activationWalletAddress
    : params.target === 'catfee' ? catfeeAddress : tronsaveAddress;
  if (!destinationAddress) throw new GasTopUpError('TARGET_NOT_CONFIGURED', 503, '补水目标未配置');
  if (params.target === 'activation' && !activationWalletId) throw new GasTopUpError('TARGET_NOT_CONFIGURED', 503, 'SAFEHERON_TRON_ACTIVATE_WALLET_ID 未配置');
  if (params.target === 'catfee' && !catfeeWhitelistKey) throw new GasTopUpError('WHITELIST_NOT_CONFIGURED', 503, 'CATFEE_RECHARGE_WHITELIST_KEY 未配置');
  if (params.target === 'tronsave' && !tronsaveWhitelistKey) throw new GasTopUpError('WHITELIST_NOT_CONFIGURED', 503, 'TRONSAVE_RECHARGE_WHITELIST_KEY 未配置');

  let balances: Awaited<ReturnType<typeof getGasWalletBalances>>;
  try {
    balances = await getGasWalletBalances(env, accountKey);
  } catch (error) {
    throw new GasTopUpError('SOURCE_ACCOUNT_UNAVAILABLE', 502, error instanceof Error ? error.message : 'Gas Wallet balance query failed', true);
  }
  const coin = balances.find((candidate) => candidate.coinKey === 'TRX');
  const available = new Decimal(coin?.availableBalance ?? coin?.coinBalance ?? coin?.balance ?? '0');
  if (available.lt(amount)) {
    throw new GasTopUpError(
      'INSUFFICIENT_BALANCE',
      409,
      `Gas Wallet 余额不足: available=${available.toFixed()} TRX`,
      false,
      { availableBalance: available.toFixed(), requestedAmount: normalizedAmount, currency: 'TRX' },
    );
  }

  const txService = createGasWalletTxService(env);
  let tx: Awaited<ReturnType<typeof txService.sweepToHotWallet>>;
  try {
    tx = params.target === 'activation'
      ? await txService.sweepToHotWallet({
        userAccountKey: accountKey,
        hotWalletAccountKey: activationWalletId,
        coin: 'TRX',
        amount: normalizedAmount,
        note: (params.note ?? `Manual Activation Gas Wallet top-up by ${params.operator}`).slice(0, 180),
        idempotencyKey: params.idempotencyKey,
      })
      : await (async () => {
        const source = params.target === 'catfee' ? 'catfee' : 'tronsave';
        const providerSpec = NATIVE_COINS.find((candidate) => candidate.targetBalanceSource === source)!;
        const whitelistKey = params.target === 'catfee' ? catfeeWhitelistKey : tronsaveWhitelistKey;
        await validateSponsorshipTarget(env, providerSpec, destinationAddress, whitelistKey);
        return txService.transferToWhitelist({
          sourceAccountKey: accountKey,
          destinationWhitelistKey: whitelistKey,
          destinationAddress,
          coin: 'TRX',
          chainType: 'TRON',
          amount: normalizedAmount,
          note: (params.note ?? `Manual ${params.target === 'catfee' ? 'CatFee' : 'TronSave'} top-up by ${params.operator}`).slice(0, 180),
          idempotencyKey: params.idempotencyKey,
        });
        })();
  } catch (error) {
    if (error instanceof GasTopUpError) throw error;
    if (error instanceof SafeheronIdempotencyConflictError) {
      throw new GasTopUpError('IDEMPOTENCY_CONFLICT', 409, '幂等键已绑定其他补水参数，请为新操作生成新的 X-Idempotency-Key');
    }
    throw new GasTopUpError('PROVIDER_REQUEST_FAILED', 502, error instanceof Error ? error.message : 'Safeheron top-up request failed', true);
  }

  try {
    await db.insert(gasTopupRecords).values({
      accountKey,
      accountName: params.target === 'activation' ? 'Safeheron Activation Gas Wallet' : params.target === 'catfee' ? 'CatFee' : 'TronSave',
      coinKey: 'TRX',
      amount: normalizedAmount,
      operator: params.operator,
      method: params.target === 'activation' ? 'manual-vault' : 'manual-whitelist',
      note: params.note ?? `target=${params.target}`,
      txHash: tx.txHash ?? null,
      txKey: tx.txKey ?? null,
      fromAccountName: 'Safeheron Gas Wallet',
      idempotencyKey: params.idempotencyKey,
      createdAt: Date.now(),
    });
  } catch (error: any) {
    // A concurrent retry may have completed the same audit insert. The Safeheron
    // transaction is already idempotent; do not turn that retry into a second audit row.
    if (!String(error?.message ?? error).toLowerCase().includes('unique')) {
      throw new GasTopUpError('AUDIT_WRITE_FAILED', 500, '补水交易已提交，但审计记录写入失败；请使用同一幂等键重试', true);
    }
  }

  return {
    txKey: tx.txKey,
    txHash: tx.txHash,
    accountKey,
    accountName: params.target === 'activation' ? 'Safeheron Activation Gas Wallet' : params.target === 'catfee' ? 'CatFee' : 'TronSave',
    coinKey: 'TRX',
    amount: normalizedAmount,
    destinationAddress,
    method: params.target === 'activation' ? 'manual-vault' : 'manual-whitelist',
  };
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

  // 自动补水：per-account 显式覆盖（gas_monitor_rules.auto_topup_override，按服务方级别
  // ruleAccountKey 匹配，如 'catfee'）优先；未设置过（NULL）时回退 env
  // GAS_WALLET_AUTO_TOPUP_ENABLED 全局开关（缺省 false）。
  const globalAutoTopup = env.GAS_WALLET_AUTO_TOPUP_ENABLED === 'true';
  const dbForRules = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  let ruleQueryFailed = false;
  const autoTopupRules = dbForRules
    ? await dbForRules.select({
        accountKey: gasMonitorRules.accountKey,
        enabled: gasMonitorRules.enabled,
        autoTopupOverride: gasMonitorRules.autoTopupOverride,
        topupAmount: gasMonitorRules.topupAmount,
        // V4.4 管理端自动补水四参数（0014）：NULL = 沿用 env/内置默认
        autoTopupThreshold: gasMonitorRules.autoTopupThreshold,
        autoTopupTarget: gasMonitorRules.autoTopupTarget,
        autoTopupMaxOnce: gasMonitorRules.autoTopupMaxOnce,
        autoTopupMaxDay: gasMonitorRules.autoTopupMaxDay,
      }).from(gasMonitorRules).all().catch((error) => {
        ruleQueryFailed = true;
        console.error(`[GasWallet] 自动补水规则读取失败，按关闭处理: ${error instanceof Error ? error.message : error}`);
        return [];
      })
    : [];
  if (!dbForRules) ruleQueryFailed = true;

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
  const db = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;

  for (const spec of NATIVE_COINS) {
    if (spec.targetBalanceSource === 'catfee' && (!env.CATFEE_API_KEY || !env.CATFEE_API_SECRET)) continue;
    if (spec.targetBalanceSource === 'tronsave' && !env.TRONSAVE_API_KEY) continue;

    const coin = balances.find((c) => c.coinKey === spec.coinKey);
    const min = envDecimal(env, spec.envMinKey, spec.defaultMin);
    const topup = envDecimal(env, spec.envTopupKey, spec.defaultTopup);
    // 管理端自动补水「触发阈值」（gas_monitor_rules.auto_topup_threshold）优先于 env 阈值
    const acctRule = autoTopupRules.find((r) => r.accountKey === spec.ruleAccountKey);
    let targetMin = envDecimal(env, spec.envTargetMinKey, spec.defaultTargetMin);
    if (acctRule?.autoTopupThreshold) {
      try { const t = new Decimal(acctRule.autoTopupThreshold); if (t.isPositive()) targetMin = t; } catch { /* 非法值忽略，沿用 env */ }
    }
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
      // per-account 显式覆盖优先（按 ruleAccountKey 匹配，不是中央 Gas Wallet 的 accountKey）；
      // 未设置过（NULL）时回退全局 env 开关。
      const ruleRow = acctRule;
      const accountAutoTopup = !ruleQueryFailed && resolveAccountAutoTopup(ruleRow, globalAutoTopup);

      // 单次补水量（V4.4 管理端参数覆盖 env 固定量）：
      //   1. 「补至目标值」模式：sendAmount = target - 目标当前余额；
      //   2. 管理端 topupAmount（固定量）；
      //   3. env 固定量（CATFEE_TOPUP_TRX）。
      // 再按「单次上限」封顶；「单日上限」按 gas_topup_records method=auto 当日（UTC）累计判断。
      let sendAmount = topup;
      if (ruleRow?.autoTopupTarget && targetBalance != null) {
        try {
          const gap = new Decimal(ruleRow.autoTopupTarget).minus(targetBalance);
          if (gap.isPositive()) sendAmount = gap;
        } catch { /* 非法值忽略 */ }
      } else if (ruleRow?.topupAmount) {
        try { const t = new Decimal(ruleRow.topupAmount); if (t.isPositive()) sendAmount = t; } catch { /* 非法值忽略 */ }
      }
      if (ruleRow?.autoTopupMaxOnce) {
        try { const cap = new Decimal(ruleRow.autoTopupMaxOnce); if (cap.isPositive() && sendAmount.gt(cap)) sendAmount = cap; } catch { /* 非法值忽略 */ }
      }
      let dailyCapHit = false;
      if (ruleRow?.autoTopupMaxDay && db) {
        try {
          const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
          const todayRows = await db.select({ amount: gasTopupRecords.amount }).from(gasTopupRecords)
            .where(and(
              eq(gasTopupRecords.method, 'auto'),
              eq(gasTopupRecords.accountKey, spec.ruleAccountKey),
              eq(gasTopupRecords.coinKey, spec.coinKey),
              gte(gasTopupRecords.createdAt, dayStart.getTime()),
            )).all();
          const spentToday = todayRows.reduce((s, r) => { try { return s.plus(new Decimal(r.amount || '0')); } catch { return s; } }, new Decimal(0));
          if (spentToday.plus(sendAmount).gt(new Decimal(ruleRow.autoTopupMaxDay))) {
            dailyCapHit = true;
            error = `已达单日自动补水上限 ${ruleRow.autoTopupMaxDay} ${spec.label}（今日已补 ${spentToday.toString()}），本轮跳过`;
          }
        } catch (e) {
          dailyCapHit = true;
          error = `单日补水上限检查失败，已按安全策略拒绝自动补水：${e instanceof Error ? e.message : e}`;
          console.error(`[GasWallet] ${error}`);
        }
      }

      if (dailyCapHit) {
        // error 已置，仅告警不补水
      } else if (!accountAutoTopup) {
        error = '自动资助未开启（管理端已关闭该账户自动补水，或 GAS_WALLET_AUTO_TOPUP_ENABLED != true），仅告警';
      } else if (!whitelistKey) {
        error = `未配置 ${String(spec.envTargetWhitelistKey)}`;
      } else if (availableForSponsorship.lt(sendAmount)) {
        error = `Gas Wallet 余额不足以完成单笔资助 ${sendAmount.toString()} ${spec.label}`;
      } else {
        const hour = new Date().toISOString().slice(0, 13).replace(/[-T:]/g, '');
        try {
          await validateSponsorshipTarget(env, spec, targetAddress, whitelistKey);
          const idempotencyKey = `${SPONSOR_IDEMPOTENCY_PREFIX}:${spec.ruleAccountKey}:${coin.coinKey}:${hour}`;
          const tx = await createGasWalletTxService(env).transferToWhitelist({
            sourceAccountKey: accountKey,
            destinationWhitelistKey: whitelistKey,
            destinationAddress: targetAddress,
            coin: coin.coinKey,
            chainType: spec.chainType,
            amount: sendAmount.toString(),
            note: `Gas Wallet sponsor backend ${spec.label}`,
            idempotencyKey,
          });
          toppedUp = true;
          committedTopups.set(spec.coinKey, (committedTopups.get(spec.coinKey) ?? new Decimal(0)).plus(sendAmount));
          await db?.insert(gasTopupRecords).values({
            accountKey: spec.ruleAccountKey,
            accountName: spec.label.replace(/ TRX$/, ''),
            coinKey: coin.coinKey,
            amount: sendAmount.toString(),
            operator: 'system',
            method: 'auto',
            note: `backend 目标 ${spec.label} 低于阈值，自动资助`,
            txHash: tx.txHash ?? null,
            txKey: tx.txKey ?? null,
            fromAccountName: 'Safeheron Gas Wallet',
            idempotencyKey,
            createdAt: Date.now(),
          }).catch((auditError: any) => console.error(`[GasWallet] topup audit write failed: ${auditError.message}`));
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
  if (db) {
    const rules = await db.select().from(gasMonitorRules).where(and(
      eq(gasMonitorRules.accountKey, accountKey),
      eq(gasMonitorRules.enabled, true),
      inArray(gasMonitorRules.coinKey, results.map((r) => r.coinKey)),
    )).all().catch(() => []);
    for (const result of results) {
      const rule = rules.find((candidate) => candidate.coinKey === result.coinKey);
      const p1 = rule?.p1Threshold && rule.p1Operator === 'lte' && result.balance <= Number(rule.p1Threshold);
      const p2 = rule?.p2Threshold && rule.p2Operator === 'lte' && result.balance <= Number(rule.p2Threshold);
      const level = p1 ? 'P1' : p2 ? 'P2' : null;
      if (!level) continue;
      const existing = await db.select({ id: gasMonitorAlerts.id }).from(gasMonitorAlerts).where(and(
        eq(gasMonitorAlerts.accountKey, accountKey),
        eq(gasMonitorAlerts.coinKey, result.coinKey),
        eq(gasMonitorAlerts.status, 'active'),
      )).limit(1).all();
      if (!existing.length) {
        await db.insert(gasMonitorAlerts).values({
          accountKey,
          accountName: result.label,
          coinKey: result.coinKey,
          level,
          triggeredAt: Date.now(),
          condition: `balance=${result.balance} ${level} threshold`,
          reminderCount: 1,
          larkNotified: hasAlert,
          status: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }).catch((auditError: any) => console.error(`[GasWallet] alert audit write failed: ${auditError.message}`));
      }
    }
  }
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
      autoTopupRules.some((r) => r.autoTopupOverride === true) || globalAutoTopup
        ? '⛽ Gas Wallet 是中央资金源；只向已审批的 backend 白名单钱包资助。TRON Energy 仍由 CatFee/TronSave 租赁。'
        : '⛽ 当前仅监控。请先给 Gas Wallet 注资并确认目标白名单，再开启自动资助。',
      resolveTestMonitoringWebhook(env, env.GAS_WALLET_LARK_WEBHOOK_URL, env.LARK_WEBHOOK_URL),
    );
  }

  return results;
}
