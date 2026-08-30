/**
 * 管理后台出入金 API
 *
 * 路由前缀：/api/trade-payment/paymentApi
 *
 * 入金管理：
 *   GET  /deposit/depositOrderListPage          — 入金分页列表（简版）
 *   GET  /deposit/depositDetailList             — 入金明细列表（含通道订单+路由+Gas费）
 *   GET  /deposit/getDepositOrderByOrderNo       — 按单号查入金详情
 *
 * 出金管理：
 *   GET  /withdrawl/withdrawalOrderApprovalList — 待审批出金列表
 *   GET  /withdrawl/withdrawalOrderPageList     — 出金全部列表
 *   GET  /withdrawl/withdrawalDetailList        — 出金明细列表（含通道订单+路由+Gas费）
 *   POST /withdrawl/approval                    — 审批 approve/reject
 *
 * 渠道配置：
 *   GET  /channelConfig/list         — 渠道列表
 *   GET  /channel/assets             — 资产统计用渠道配置 + 链币 SQL 分页直查
 *   GET  /channelConfig/detail       — 渠道详情
 *   POST /channelConfig/save         — 新增渠道（常规+费率+其它属性）
 *   POST /channelConfig/update       — 更新渠道
 *   POST /channelConfig/updateStatus — 开关渠道
 *
 * 通道商链和币种：
 *   GET  /channelTokenConfig/list    — 渠道支持的币种和链（按 channelId+chainId 筛选）
 *   POST /channelTokenConfig/save    — 新增渠道支持币种
 *   POST /channelTokenConfig/update  — 更新渠道币种配置
 *   POST /channelTokenConfig/delete  — 删除渠道币种
 *
 * 通道订单（Swap + Bridge 统一）：
 *   GET  /channel/orderPageList      — Swap+Bridge 通道订单分页列表
 *
 * 待跨链交易（演示页）：
 *   GET  /pendingBridge/userList     — 用户维度待跨链明细（待跨链交易数量 + 充值笔数）
 *   GET  /pendingBridge/summary      — 链+币种维度汇总（待跨链交易数量 + 关联账户数）
 *
 * 出入金统计（演示页）：
 *   GET  /stats/overview             — 累计入金/出金、今日均值、时序图、币种分布、通道分布、平台KPI（可用余额/补贴/Gas）
 *
 * 资产管理：
 *   GET  /assets/healthMonitor       — 资产健康监控（LP池净资产、风险敞口、热冷钱包、24h提现等）
 *   GET  /assets/lpMonitor           — LP池监控（总资产、链上余额、保证金覆盖率、风险率）
 *
 * 跨链和Swap交易明细（演示页）：
 *   GET  /swapBridge/orderList        — 跨链(Bridge)+Swap 交易明细统一列表
 *
 * 出入金币种配置：
 *   GET  /tokenConfig/list            — 币种配置列表（按链筛选+语义搜索）
 *   GET  /tokenConfig/detail          — 币种配置详情（按 id）
 *   POST /tokenConfig/save            — 新增币种配置
 *   POST /tokenConfig/update          — 更新币种配置
 *   POST /tokenConfig/updateStatus    — 开关入金/出金状态
 *
 * 对账管理：
 *   GET  /reconciliation/summary     — 对账概览 KPI（当前差异金额、未关闭批次、今日出入金总额）
 *   GET  /reconciliation/batchList   — 对账批次分页列表（按用户ID/交易账户ID/钱包地址筛选）
 *
 * 用户资产：
 *   GET  /user/assetSummary          — 用户资产信息卡（userId/tradeAccountId/钱包地址/链上余额/持仓保证金/PnL）
 *   GET  /user/transactionList       — 用户交易明细分页列表（类型/状态筛选）
 *
 * 热钱包监控：
 *   GET  /hotWalletMonitor/list         — 按钱包（label+链+地址）分组的监听币种实时余额+状态（正常/超低/超高）
 *   POST /hotWalletMonitor/addToken     — 添加监听币种（幂等：(链,地址,币种) 已存在则更新 label/阈值）
 *   POST /hotWalletMonitor/setAlert     — 设置某监听币种的超低/超高预警阈值
 *   POST /hotWalletMonitor/removeToken  — 移除监听币种
 *   POST /hotWalletMonitor/migrateLegacy— 一次性迁移 cron/wallet-monitor.ts 里写死的监控项（幂等，可重复调用）
 *
 * 待上账明细（资产管理）：
 *   GET  /pendingCredit/summary         — 按链网络+币种汇总待上账数额（顶部卡片）
 *   GET  /pendingCredit/list            — 按收款地址+链网络+币种分组的分页列表
 *   GET  /pendingCredit/detail          — 单个分组下的关联链上订单明细（点击详情展开）
 */

import { Hono, type Context } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, like, gte, lte, lt, desc, asc, sql, or, inArray, isNull, isNotNull, ne } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import Decimal from 'decimal.js';
import type { Env } from '../index';
import {
  chainDeposits,
  withdrawals,
  userBalances,
  userDepositAddresses,
  channelConfigs,
  channelTokenConfigs,
  reconciliationBatches,
  userTransactions,
  swapOrders,
  bridgeOrders,
  pendingBridgeSummary,
  pendingSwapSummary,
  tokenConfigs,
  depositCompensations,
  depositFillOrders,
  musdTasks,
  musdTransactions,
  platformWallets,
  collectionTransactions,
  gasTransactions,
  gasMonitorRules,
  gasMonitorAlerts,
  gasTopupRecords,
  gasProviderDailySpend,
  gasReconciliationRecords,
  gasReconciliationRuns,
  assetDailySnapshots,
  collectionTasks,
  collectionStrategies,
  type NewChannelConfig,
  type NewChannelTokenConfig,
  type NewDepositFillOrder,
} from '../database/privy-schema';
import {
  listPendingApprovals,
  processApproval,
  getApprovalById,
  resolveOperator,
  resolveOperatorToken,
} from '../services/withdrawalApproval';
import { withdrawalApprovals } from '../database/privy-schema';
import { musdDeposits, safeheronTransactions } from '../database/safeheron-schema';
import { recoverMusdFromUser } from '../services/deposit-issuance';
import { manualCreditMusd } from '../services/manual-credit';
import { executeCollection, genTaskId } from '../cron/collection-executor';
import { isSweepBroadcastLocked } from '../cron/wallet-sweep';
import { MUSD_MINT_ADDRESS, MUSD_WALLETS, MUSD_INTERNAL_ADDRESSES } from '../cron/wallet-monitor';
import { listHotWalletMonitor, addHotWalletWatch, setHotWalletAlert, removeHotWalletWatch, migrateLegacyMonitors } from '../services/hot-wallet-monitor';
import { createWalletService } from '../services/safeheron/wallet.service';
import { buildUserChainAddresses } from './deposit-address';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';
import { CHAIN_DISPLAY_NAME, CHAIN_GAS_CURRENCY, CHAIN_GAS_DIVISOR } from '../utils/chain-gas-display';
import { GasTopUpError, manuallyTopUpGasWallet } from '../services/safeheron/gas-wallet.service';
import { createAmlService } from '../services/safeheron/aml.service';
import { GasServiceLookupError } from '../services/safeheron/errors';
import { getCatFeeSpendToday, getPrivyGasSponsorSpendToday, getTronSaveSpendToday } from '../utils/api-usage-tracker';
import { getTrxPriceUsd } from '../utils/trx-price';
import { gasAmountToUsd, getNativeGasPriceSnapshot } from '../utils/native-gas-price';
import { isPrivySponsorshipRule, validateGasMonitorRuleConfig } from '../utils/gas-monitor-rule';
import { GAS_MONITOR_SNAPSHOT_FRESH_MS, getGasMonitorExternalSnapshot } from '../services/gas-monitor-snapshot';
import { gasSpendSharePercent } from '../utils/gas-spend-share';
import { getPlatformWallet, PlatformWalletType } from '../services/platform-wallet';
import { resolveCollectionTarget } from '../utils/collection-target';
import { CSV_EXPORT_MAX_ROWS, csvResponse, csvUtcTime } from '../utils/csv-export';
import { resolvePendingCollectionAlertThresholdUsd } from '../utils/asset-admin-config';
import {
  checkAndTopUpMusdWallets,
  getMusdTreasuryTopupOverview,
  isMusdTreasuryTargetType,
  saveMusdTreasuryTopupRule,
} from '../services/musd-treasury-topup';

const tradePaymentRoutes = new Hono<{ Bindings: Env }>();
type PaymentContext = Context<{ Bindings: Env }>;

const GAS_ACCOUNT_NAMES: Record<string, string> = {
  'privy-gas-sponsorship': 'Privy Gas Sponsorship',
  'safeheron-gas-service': 'Safeheron Gas Service',
  catfee: 'CatFee',
  tronsave: 'TronSave',
  'gas-wallet': 'Safeheron Gas Wallet',
  'safeheron-gas-wallet': 'Safeheron Gas Wallet',
  'safeheron-activation-gas-wallet': 'Safeheron Activation Gas Wallet',
  unknown: 'Unknown',
};

const GAS_ALERT_STATUSES = ['active', 'recovered'] as const;
const GAS_TRANSACTION_STATUS_OPTIONS = [
  { value: 'pending_packing', label: '待打包' },
  { value: 'packing_failed', label: '打包失败' },
  { value: 'packing_success', label: '打包成功待确认' },
  { value: 'on_chain_confirming', label: '链上确认中' },
  { value: 'confirmed', label: '确认完成' },
  { value: 'confirmation_failed', label: '确认失败' },
] as const;
const GAS_TRANSACTION_STATUSES = GAS_TRANSACTION_STATUS_OPTIONS.map((option) => option.value);

function assetWalletCode(type: string, weightOrder: number | null): string {
  if (type === 'sol_collect') return weightOrder && weightOrder > 1 ? `SWEEP_COLD_${weightOrder}` : 'SWEEP_COLD';
  if (type === 'withdraw_hot') return weightOrder && weightOrder > 1 ? `WITHDRAW_HOT_${weightOrder}` : 'WITHDRAW_HOT';
  return type.toUpperCase();
}

function gasProviderLabelToAccountKey(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (normalized.includes('privy')) return 'privy-gas-sponsorship';
  if (normalized.includes('safeheron gas service')) return 'safeheron-gas-service';
  if (normalized.includes('catfee')) return 'catfee';
  if (normalized.includes('tronsave')) return 'tronsave';
  if (normalized.includes('gas wallet')) return 'safeheron-gas-wallet';
  return normalized.replace(/[^a-z0-9]+/g, '-') || 'unknown';
}

function normalizeNativeGasCurrency(value: unknown): string {
  const key = String(value ?? '').trim().toUpperCase();
  if (key === 'USD' || key === 'USDC' || key === 'USDT') return key;
  if (key === 'SOL' || key.includes('SOLANA_MAINNET')) return 'SOL';
  if (key === 'TRX' || key.includes('TRON_TRX')) return 'TRX';
  if (key === 'ETH' || key.includes('ETHEREUM_ETH')) return 'ETH';
  if (key === 'BNB' || key.includes('BSC_BNB')) return 'BNB';
  return key;
}

function normalizeCollectionChain(value: unknown): string {
  const chain = String(value ?? '').trim().toUpperCase();
  if (chain === 'BSC_BNB' || chain === 'BNB') return 'BSC';
  if (chain === 'SOLANA') return 'SOL';
  if (chain === 'ETHEREUM') return 'ETH';
  return chain;
}

function isCollectionStrategyConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /idx_cs_chain_token_unique|unique constraint failed.*collection_strategies/i.test(message);
}

const SUPPORTED_COLLECTION_TOKENS: Record<string, ReadonlySet<string>> = {
  SOL: new Set(['USDC', 'USDT']),
  ETH: new Set(['USDC', 'USDT']),
  BSC: new Set(['USDC', 'USDT']),
  TRON: new Set(['USDC', 'USDT']),
};

function trustedAdminActor(c: any): string {
  const resolved = resolveOperatorToken({
    token: c.req.header('X-Operator-Token'),
    registry: c.env.ADMIN_OPERATOR_KEYS,
  });
  // 管理接口本身已经通过 ADMIN_API_KEY；只有额外 token 验证成功时才记录个人身份，
  // 绝不直接信任 body/header 里的自述 updatedBy。
  return resolved.ok ? resolved.operatorId : 'admin-api-key';
}

// ================================================================
// 鉴权中间件：所有管理后台接口均需要 X-API-Key
// /wallet/reportActive 例外：这是给真实客户端（App/Web）在登录时调用的低敏感度
// 上报接口（只是把用户地址标热 4 小时，供入金检测优先扫描，不碰资金/敏感数据），
// 跟 markWalletsHotForUser 在 musd-routes.ts / swap-withdrawal.ts / privy.api.ts /
// deposit-address.ts / fund-flow.ts 里被其他用户态接口顺手调用时一样，不需要
// ADMIN_API_KEY 这把能解锁本文件全部管理接口的主控钥匙——客户端没有理由持有它。
// ================================================================
tradePaymentRoutes.use('*', async (c, next) => {
  if (c.req.path.endsWith('/wallet/reportActive')) {
    return next();
  }
  const requiredKey = c.env.ADMIN_API_KEY;
  if (!requiredKey) {
    return c.json({ success: false, code: 503, msg: 'Service unavailable (ADMIN_API_KEY not configured)' }, 503);
  }
  const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const ok = timingSafeEqualStr(provided, requiredKey);
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
    provided, ok ? 'allow' : 'deny',
  );
  if (!ok) {
    return c.json({ success: false, code: 401, msg: 'Unauthorized: invalid API key' }, 401);
  }
  return next();
});

function exportQuery(c: PaymentContext): URLSearchParams {
  const params = new URLSearchParams(c.req.query());
  params.delete('current');
  params.delete('pageSize');
  params.delete('size');
  params.set('current', '1');
  params.set('pageSize', String(CSV_EXPORT_MAX_ROWS));
  params.set('exportMode', 'csv');
  return params;
}

async function internalAdminGet(c: PaymentContext, path: string, params: URLSearchParams): Promise<any> {
  const apiKey = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const response = await tradePaymentRoutes.request(
    `http://asset-admin.local${path}?${params.toString()}`,
    { headers: { 'X-API-Key': apiKey ?? '' } },
    c.env,
    c.executionCtx,
  );
  const payload = await response.json() as any;
  if (!response.ok || payload?.success === false) {
    throw new Error(payload?.msg ?? payload?.error ?? `internal ${path} failed with HTTP ${response.status}`);
  }
  return payload.data;
}

function exportLimitError(c: PaymentContext, total: number): Response | null {
  if (total <= CSV_EXPORT_MAX_ROWS) return null;
  return c.json({
    success: false,
    code: 409,
    errCode: 'EXPORT_ROW_LIMIT_EXCEEDED',
    msg: `筛选结果 ${total} 行，超过同步导出上限 ${CSV_EXPORT_MAX_ROWS} 行，请缩小筛选范围`,
    data: { total, limit: CSV_EXPORT_MAX_ROWS },
  }, 409);
}

function genId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

// D1 的 SQLite 对 LIKE '%...%' 的模式长度有内部上限40 字符能查，
// 50 字符起报 "LIKE or GLOB pattern too complex" 500——完整 Solana 签名/地址 87~88 字符
// 必然触发）。粘贴完整哈希/地址本就该精确匹配，比模糊搜索更准；只有短的部分输入才用
// LIKE 模糊搜索，两者用同一个阈值切换，调用方不用关心这个 D1 限制。
function likeOrExact(column: any, value: string) {
  return value.length >= 40 ? eq(column, value) : like(column, `%${value}%`);
}

// ── 模块级常量：链图标 & 链展示名 ──────────────────────────────────────────
const CHAIN_LOGO_MAP: Record<string, string> = {
  SOL:  'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png',
  ETH:  'https://assets.coingecko.com/coins/images/279/standard/ethereum.png',
  TRON: 'https://assets.coingecko.com/coins/images/1094/standard/tron-logo.png',
  BSC:  'https://assets.coingecko.com/coins/images/825/standard/bnb-icon2_2x.png',
  ARB:  'https://cdn.jsdelivr.net/gh/trustwallet/assets@master/blockchains/arbitrum/info/logo.png',
  BASE: 'https://assets.coingecko.com/coins/images/32600/standard/base-symbol-blue.png',
  OP:   'https://assets.coingecko.com/coins/images/25244/standard/Optimism.png',
};

const CHAIN_DISPLAY_MAP: Record<string, string> = {
  SOL:  'Solana',
  ETH:  'Ethereum',
  TRON: 'Tron',
  BSC:  'BSC',
  ARB:  'Arbitrum',
  BASE: 'Base',
  OP:   'Optimism',
};

/**
 * 将金额从微单位（microunits，1 USDC = 1_000_000）转为 6 位小数的 USDC 字符串。
 * 兼容旧数据：原始值 < 1000 视为已是 USDC 小数格式，直接保留精度。
 */
function toUsdc6(raw: string | null | undefined): string | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!isFinite(n)) return null;
  return n >= 1000 ? (n / 1_000_000).toFixed(6) : n.toFixed(6);
}

function microUnitsToDecimal(raw: string | null | undefined): string | null {
  if (raw == null || raw === '') return null;
  try {
    const value = BigInt(raw);
    const sign = value < 0n ? '-' : '';
    const absolute = value < 0n ? -value : value;
    return `${sign}${absolute / 1_000_000n}.${(absolute % 1_000_000n).toString().padStart(6, '0')}`;
  } catch {
    return null;
  }
}

function parseMusdMemoDetail(memo: string | null | undefined): Record<string, unknown> | null {
  const raw = String(memo ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { format: 'json', ...(parsed as Record<string, unknown>) };
    }
  } catch { /* 继续尝试 key=value 文本 */ }

  const detail: Record<string, unknown> = { format: 'unstructured', raw };
  let matched = false;
  for (const key of ['tradeNo', 'pnl', 'carry', 'fee', 'net']) {
    const match = raw.match(new RegExp(`(?:^|[,;|\\s])${key}\\s*[:=]\\s*([^,;|\\s]+)`, 'i'));
    if (!match?.[1]) continue;
    detail[key] = match[1];
    matched = true;
  }
  if (matched) detail.format = 'key_value';
  return detail;
}

function chainIdToNetwork(chainId: string | null | undefined): string {
  switch ((chainId ?? '').toUpperCase()) {
    case 'SOL':  return 'Solana';
    case 'ETH':  return 'Ethereum';
    case 'TRON': return 'Tron';
    case 'BSC':  return 'BSC';
    case 'ARB':  return 'Arbitrum';
    case 'BASE': return 'Base';
    default:     return chainId ?? 'Unknown';
  }
}

/** chainNetwork（Solana/Ethereum/Tron/BSC）→ token_configs.chain_id 短代码。 */
function chainNetworkToChainId(chainNetwork: string | null | undefined): string {
  switch ((chainNetwork ?? '').toUpperCase()) {
    case 'SOLANA':   return 'SOL';
    case 'ETHEREUM': return 'ETH';
    case 'TRON':     return 'TRON';
    case 'BSC':      return 'BSC';
    case 'ARBITRUM': return 'ARB';
    case 'BASE':     return 'BASE';
    default:         return chainNetwork ?? '';
  }
}

// ================================================================
// 入金管理
// ================================================================

/**
 * GET /deposit/depositOrderListPage
 * 入金分页列表
 * Query: account, orderNo, status, tradeAccountId, startTime, endTime, current, pageSize
 */
tradePaymentRoutes.get('/deposit/depositOrderListPage', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const account      = c.req.query('account');        // userId / userEmail (fuzzy)
  const orderNo      = c.req.query('orderNo');        // depositId
  const status       = c.req.query('status');         // pending | confirming | completed | failed
  const tradeAccId   = c.req.query('tradeAccountId');
  const startTime    = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime      = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;
  const current      = Math.max(1, parseInt(c.req.query('current')  ?? '1'));
  const pageSize     = Math.min(200, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));
  const offset       = (current - 1) * pageSize;

  const conditions: any[] = [];
  if (account)    conditions.push(eq(chainDeposits.userId, account));
  if (orderNo)    conditions.push(eq(chainDeposits.depositId, orderNo));
  if (status)     conditions.push(eq(chainDeposits.status, status));
  if (tradeAccId) conditions.push(eq(chainDeposits.tradeAccountId, tradeAccId));
  if (startTime)  conditions.push(gte(chainDeposits.createdAt, new Date(startTime)));
  if (endTime)    conditions.push(lte(chainDeposits.createdAt, new Date(endTime)));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  try {
    const [rows, countRows] = await Promise.all([
      db
        .select({
          depositId:          chainDeposits.depositId,
          transactionId:      chainDeposits.transactionId,
          chainId:            chainDeposits.chainId,
          tokenId:            chainDeposits.tokenId,
          amount:             chainDeposits.amount,
          status:             chainDeposits.status,
          tradeAccountId:     chainDeposits.tradeAccountId,
          userId:             chainDeposits.userId,
          fromAddress:        chainDeposits.fromAddress,
          toAddress:          chainDeposits.toAddress,
          txHash:             chainDeposits.txHash,
          createdAt:          chainDeposits.createdAt,
          completedAt:        chainDeposits.completedAt,
          compensationAmount: depositCompensations.compensationAmount,
        })
        .from(chainDeposits)
        .leftJoin(
          depositCompensations,
          eq(chainDeposits.depositId, depositCompensations.depositId),
        )
        .where(whereClause)
        .orderBy(desc(chainDeposits.createdAt))
        .limit(pageSize).offset(offset),
      db.select({ count: sql<number>`count(*)` }).from(chainDeposits).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    // Map to manager expected shape
    const records = rows.map(r => ({
      orderNo:              r.depositId,
      channelOrderNo:       r.transactionId ?? '',
      channelRevealName:    r.chainId,
      status:               mapDepositStatus(r.status),
      channelType:          'direct',
      orderAmount:          r.amount,
      tokenId:              r.tokenId,
      chainId:              r.chainId,
      tradeAccountId:       r.tradeAccountId ?? '',
      userId:               r.userId,
      fromAddress:          r.fromAddress,
      toAddress:            r.toAddress,
      txHash:               r.txHash ?? '',
      createTime:           r.createdAt ? new Date(r.createdAt).getTime() : null,
      completedTime:        r.completedAt ? new Date(r.completedAt).getTime() : null,
      compensationAmount:   r.compensationAmount ?? '0',
    }));

    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[trade-payment/deposit list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

function mapDepositStatus(s: string | null): string {
  switch (s) {
    case 'completed':
    case 'confirmed':  return 'SUCCESS';
    case 'failed':     return 'FAIL';
    default:           return 'WAIT';
  }
}

/**
 * GET /deposit/getDepositOrderByOrderNo
 * 按单号查入金详情
 * Query: orderNo (depositId)
 */
tradePaymentRoutes.get('/deposit/getDepositOrderByOrderNo', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const orderNo = c.req.query('orderNo');

  if (!orderNo) {
    return c.json({ error: 'orderNo is required' }, 400);
  }

  try {
    const rows = await db
      .select()
      .from(chainDeposits)
      .where(eq(chainDeposits.depositId, orderNo))
      .limit(1);

    if (!rows.length) {
      return c.json({ error: 'Deposit order not found' }, 404);
    }

    const r = rows[0]!;
    return c.json({
      success: true,
      data: {
        orderNo:           r.depositId,
        channelOrderNo:    r.transactionId ?? '',
        channelRevealName: r.chainId,
        status:            mapDepositStatus(r.status),
        channelType:       'direct',
        orderAmount:       r.amount,
        tokenId:           r.tokenId,
        chainId:           r.chainId,
        tradeAccountId:    r.tradeAccountId ?? '',
        userId:            r.userId,
        fromAddress:       r.fromAddress,
        toAddress:         r.toAddress,
        txHash:            r.txHash ?? '',
        confirmations:     r.confirmations ?? 0,
        createTime:        r.createdAt ? new Date(r.createdAt).getTime() : null,
        completedTime:     r.completedAt ? new Date(r.completedAt).getTime() : null,
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /deposit/depositDetailList
 * 入金明细列表（富化版：含通道订单、路由、Gas费、到账USDC金额）
 *
 * 列：入金订单ID、通道订单ID、支付通道、用户ID、交易账户ID、发起地址、
 *     发起网络、发起币种、发起数额、路由(Wallet/Bridge/Swap)、txHash、
 *     到账金额(USDC)、用户支付Gas费、更新时间
 *
 * Query:
 *   orderNo        — 入金订单ID（精确）
 *   channelOrderId — 通道订单ID（swapOrders.orderId 或 bridgeOrders.orderId）
 *   channel        — 支付通道：privy / debridge / jupiter / lifi / rango / rocketx（模糊）
 *   userId         — 用户ID（精确）
 *   tradeAccountId — 交易账户ID（精确）
 *   fromAddress    — 发起地址（精确）
 *   fromChain      — 发起链网络：SOL / ETH / TRON / BSC / ARB / BASE
 *   fromToken      — 发起币种：USDC / USDT / SOL / ETH…（tokenId 模糊前缀）
 *   status         — 订单状态：pending / confirming / completed / failed
 *   startTime      — 起始时间（ms）
 *   endTime        — 结束时间（ms）
 *   current        — 当前页（默认1）
 *   pageSize       — 每页条数（默认20，最大100）
 */
tradePaymentRoutes.get('/deposit/depositDetailList', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const orderNo        = c.req.query('orderNo')?.trim();
  const channelOrderId = c.req.query('channelOrderId')?.trim();
  const channelFilter  = c.req.query('channel')?.trim().toLowerCase();
  const userId         = c.req.query('userId')?.trim();
  const tradeAccId     = c.req.query('tradeAccountId')?.trim();
  const fromAddress    = c.req.query('fromAddress')?.trim();
  const fromChain      = c.req.query('fromChain')?.trim().toUpperCase();
  const fromToken      = c.req.query('fromToken')?.trim().toUpperCase();
  const statusFilter   = c.req.query('status')?.trim().toLowerCase();
  const startTime      = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime        = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;
  const current        = Math.max(1, parseInt(c.req.query('current')   ?? '1'));
  // D1 max 100 bound variables per query; inArray(depositIds, N) + LIMIT + OFFSET + other conditions
  // must stay under 100, so cap pageSize at 50
  const pageSize       = Math.min(50, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));

  try {
    // ── If channelOrderId filter: resolve deposit IDs via swap/bridge tables first ──
    let channelDepositIds: string[] | null = null;
    if (channelOrderId) {
      const [swapHits, bridgeHits] = await Promise.all([
        db.select({ depositId: swapOrders.depositId })
          .from(swapOrders).where(eq(swapOrders.orderId, channelOrderId)).limit(10),
        db.select({ coboDepositId: bridgeOrders.coboDepositId })
          .from(bridgeOrders).where(eq(bridgeOrders.orderId, channelOrderId)).limit(10),
      ]);
      channelDepositIds = [
        ...swapHits.map(r => r.depositId).filter(Boolean) as string[],
        ...bridgeHits.map(r => r.coboDepositId).filter(Boolean) as string[],
      ];
      if (channelDepositIds.length === 0) {
        // No match — return empty
        return c.json({ success: true, data: { records: [], total: 0, current, pageSize, pages: 0 } });
      }
    }

    // ── If channel filter points to bridge/swap-only type, resolve deposiIDs ──
    // bridge channels: debridge, rango, rocketx → only chainDeposits that have a bridgeOrder
    // swap channels: jupiter, lifi, orca → only chainDeposits that have a swapOrder
    // privy → direct chainDeposits (no related bridge/swap order, chainId=SOL)
    const bridgeChannels = ['debridge', 'rango', 'rocketx'];
    const swapChannels   = ['jupiter', 'lifi', 'orca', 'raydium'];

    let channelFilterDepositIds: string[] | null = null;
    if (channelFilter) {
      if (bridgeChannels.includes(channelFilter)) {
        const rows = await db.select({ id: bridgeOrders.coboDepositId })
          .from(bridgeOrders)
          .where(and(
            sql`lower(${bridgeOrders.type}) != 'withdrawal'`,
          ))
          .limit(2000);
        channelFilterDepositIds = rows.map(r => r.id).filter(Boolean) as string[];
      } else if (swapChannels.includes(channelFilter)) {
        const rows = await db.select({ id: swapOrders.depositId })
          .from(swapOrders)
          .where(and(
            eq(swapOrders.type, 'deposit'),
            sql`lower(${swapOrders.swapTool}) = ${channelFilter}`,
          ))
          .limit(2000);
        channelFilterDepositIds = rows.map(r => r.id).filter(Boolean) as string[];
      }
      // 'privy' → handled after fetch by filtering rows with no linked order
    }

    // Merge channelOrderId + channel deposit ID filters
    let requiredDepositIds: string[] | null = null;
    if (channelDepositIds !== null && channelFilterDepositIds !== null) {
      const set = new Set(channelFilterDepositIds);
      requiredDepositIds = channelDepositIds.filter(id => set.has(id));
    } else {
      requiredDepositIds = channelDepositIds ?? channelFilterDepositIds;
    }

    // ── Build deposit query conditions ──
    const conditions: any[] = [];
    if (orderNo)      conditions.push(eq(chainDeposits.depositId, orderNo));
    if (userId)       conditions.push(eq(chainDeposits.userId, userId));
    if (tradeAccId)   conditions.push(eq(chainDeposits.tradeAccountId, tradeAccId));
    if (fromAddress)  conditions.push(eq(chainDeposits.fromAddress, fromAddress));
    if (fromChain)    conditions.push(eq(chainDeposits.chainId, fromChain));
    if (fromToken)    conditions.push(like(chainDeposits.tokenId, `%${fromToken}%`));
    if (statusFilter) {
      // 'confirmed' is a legacy alias for 'completed' — treat them as the same
      if (statusFilter === 'completed') {
        conditions.push(inArray(chainDeposits.status, ['completed', 'confirmed']));
      } else {
        conditions.push(eq(chainDeposits.status, statusFilter));
      }
    }
    if (startTime)    conditions.push(gte(chainDeposits.createdAt, new Date(startTime)));
    if (endTime)      conditions.push(lte(chainDeposits.createdAt, new Date(endTime)));
    if (requiredDepositIds) {
      // D1 limit: 100 bound variables total; stay well under with slice(0, 50)
      conditions.push(inArray(chainDeposits.depositId, requiredDepositIds.slice(0, 50)));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Count + page fetch
    const [rows, countRows] = await Promise.all([
      db.select().from(chainDeposits).where(whereClause)
        .orderBy(desc(chainDeposits.updatedAt), desc(chainDeposits.depositId))
        .limit(pageSize).offset((current - 1) * pageSize),
      db.select({ count: sql<number>`count(*)` }).from(chainDeposits).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    if (rows.length === 0) {
      return c.json({ success: true, data: { records: [], total, current, pageSize, pages: Math.ceil(total / pageSize) } });
    }

    // ── Enrich: batch-fetch linked swap/bridge orders and MUSD issuance ──
    const depositIds = rows.map(r => r.depositId);
    const depositTxHashes = rows.map(r => r.txHash).filter(Boolean) as string[];

    const [linkedSwaps, linkedBridges, linkedMusdDeposits] = await Promise.all([
      db.select().from(swapOrders)
        .where(and(
          eq(swapOrders.type, 'deposit'),
          inArray(swapOrders.depositId, depositIds),
        ))
        .orderBy(desc(swapOrders.createdAt))
        .limit(depositIds.length * 3),
      db.select().from(bridgeOrders)
        .where(and(
          inArray(bridgeOrders.coboDepositId, depositIds),
        ))
        .orderBy(desc(bridgeOrders.createdAt))
        .limit(depositIds.length * 3),
      depositTxHashes.length > 0
        ? db.select().from(musdDeposits)
            .where(inArray(musdDeposits.depositTxHash, depositTxHashes))
            .limit(depositTxHashes.length)
        : Promise.resolve([]),
    ]);

    // Build maps: depositId → latest swap/bridge row
    const swapMap  = new Map<string, typeof linkedSwaps[0]>();
    const bridgeMap = new Map<string, typeof linkedBridges[0]>();
    const musdDepositMap = new Map<string, typeof linkedMusdDeposits[0]>();
    for (const s of linkedSwaps)  { if (!swapMap.has(s.depositId!))         swapMap.set(s.depositId!, s); }
    for (const b of linkedBridges){ if (!bridgeMap.has(b.coboDepositId!))   bridgeMap.set(b.coboDepositId!, b); }
    for (const m of linkedMusdDeposits) musdDepositMap.set(m.depositTxHash, m);

    // ── Derive route + channel + amounts ──
    const records = rows.map(r => {
      const swap   = swapMap.get(r.depositId);
      const bridge = bridgeMap.get(r.depositId);
      const musdIssuance = r.txHash ? musdDepositMap.get(r.txHash) : undefined;

      let route: string;
      let channel: string;
      let channelOrderIdVal: string | null;
      let arrivedAmountUsdc: string | null;
      let gasFee: string | null;
      let gasFeeToken: string | null;
      let txList: Array<{ txHash: string; fromAddress: string | null; toAddress: string | null; network: string }>;

      if (bridge) {
        route             = 'Bridge';
        channel           = 'deBridge';
        channelOrderIdVal = bridge.orderId;
        arrivedAmountUsdc = toUsdc6(bridge.actualAmount ?? bridge.expectedAmount ?? null);
        gasFee            = null;
        gasFeeToken       = null;
        // Bridge: up to 2 txs — source chain + destination chain
        txList = [];
        if (bridge.txHash) {
          txList.push({
            txHash:      bridge.txHash,
            fromAddress: bridge.sourceAddress ?? null,
            toAddress:   null,
            network:     chainIdToNetwork(bridge.sourceChain),
          });
        }
        if (bridge.fulfillTxHash) {
          txList.push({
            txHash:      bridge.fulfillTxHash,
            fromAddress: null,
            toAddress:   bridge.destinationAddress ?? null,
            network:     chainIdToNetwork(bridge.destinationChain),
          });
        }
        // Fallback: if neither hash in bridge table, try chainDeposits.txHash
        if (txList.length === 0 && r.txHash) {
          txList.push({ txHash: r.txHash, fromAddress: r.fromAddress ?? null, toAddress: r.toAddress ?? null, network: chainIdToNetwork(r.chainId) });
        }
      } else if (swap) {
        route             = 'Swap';
        channel           = swap.swapTool ?? 'LiFi';
        channelOrderIdVal = swap.orderId;
        arrivedAmountUsdc = toUsdc6(swap.actualAmount ?? swap.expectedAmount ?? null);
        gasFee            = swap.gasFee ?? null;
        gasFeeToken       = r.chainId === 'SOL' ? 'SOL' : r.chainId;
        txList = (swap.txHash ?? r.txHash) ? [{
          txHash:      (swap.txHash ?? r.txHash)!,
          fromAddress: swap.sourceAddress ?? r.fromAddress ?? null,
          toAddress:   swap.destinationAddress ?? null,
          network:     chainIdToNetwork(swap.sourceChain ?? r.chainId),
        }] : [];
      } else {
        route             = 'Wallet';
        channel           = 'Privy';
        channelOrderIdVal = null;
        arrivedAmountUsdc = toUsdc6(r.amount);
        gasFee            = null;
        gasFeeToken       = null;
        txList = r.txHash ? [{
          txHash:      r.txHash,
          fromAddress: r.fromAddress ?? null,
          toAddress:   r.toAddress   ?? null,
          network:     chainIdToNetwork(r.chainId),
        }] : [];
      }

      // Post-filter for 'privy' channel filter
      if (channelFilter === 'privy' && route !== 'Wallet') return null;

      return {
        orderNo:           r.depositId,
        channelOrderId:    channelOrderIdVal,
        channel,
        route,
        userId:            r.userId,
        tradeAccountId:    r.tradeAccountId ?? r.userId ?? null,
        fromAddress:       r.fromAddress,
        fromChain:         r.chainId,
        fromToken:         r.tokenId?.includes('_') ? r.tokenId.split('_').pop()! : (r.tokenId ?? null),
        fromAmount:        toUsdc6(r.amount),
        txList,
        arrivedAmountUsdc,
        gasFee,
        gasFeeToken,
        musdIssuance: musdIssuance ? {
          txHash:        musdIssuance.musdTxHash ?? null,
          address:       musdIssuance.musdAddress,
          amount:        musdIssuance.amount,
          status:        musdIssuance.status,
          issued:        musdIssuance.musdIssued === 1,
          safeheronTxKey: musdIssuance.safeheronTxKey ?? null,
          confirmedAt:   musdIssuance.confirmedAt ? new Date(musdIssuance.confirmedAt).getTime() : null,
        } : null,
        status:            r.status,
        uiStatus:          mapDepositStatus(r.status),
        createdAt:         r.createdAt ? new Date(r.createdAt).getTime() : null,
        updatedAt:         r.updatedAt ? new Date(r.updatedAt).getTime() : null,
        completedAt:       r.completedAt ? new Date(r.completedAt).getTime() : null,
      };
    }).filter(Boolean);

    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[depositDetailList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 出金管理
// ================================================================

/**
 * GET /withdrawl/withdrawalOrderApprovalList
 * 出金审批待审列表
 * Query: account, orderNo, status (WAIT|SUCCESS|REJECT|RECEIPT|FAIL), tradeAccountId
 *        current, pageSize
 */
tradePaymentRoutes.get('/withdrawl/withdrawalOrderApprovalList', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const status   = c.req.query('status') ?? 'WAIT';
  const current  = Math.max(1, parseInt(c.req.query('current') ?? '1'));
  const pageSize = Math.min(200, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));
  const offset   = (current - 1) * pageSize;

  // Map manager status → internal approval status
  const approvalStatus: string | string[] =
      status === 'SUCCESS' ? 'APPROVE'
    : status === 'REJECT'  ? 'REJECT'
    : status === 'DONE'    ? ['APPROVE', 'REJECT']   // 已审批（通过 + 拒绝）
    : 'WAIT';

  try {
    const { records, total } = await listPendingApprovals({
      status: approvalStatus,
      limit: pageSize,
      offset,
      db,
    });

    const data = records.map(r => ({
      approvalId:    r.approvalId,
      orderNo:       r.withdrawId,
      userId:        r.userId,
      amount:        r.amount,
      tokenId:       r.tokenId?.replace(/^[A-Z]+_/, '') ?? r.tokenId,
      chainId:       r.chainId,
      toAddress:     r.toAddress,
      tradeAccountId: '',
      status:        r.status === 'APPROVE' ? 'SUCCESS' : r.status,
      // 半审批态在库里仍是 status='WAIT'（否则会从待审列表消失，永远等不到第二个人），
      // 这里派生给前端：PARTIAL = 已有一位审批人同意，还需第二位
      stage:         r.status === 'WAIT' ? (r.approver1 ? 'PARTIAL' : 'WAIT') : r.status,
      approvalsNeeded: 2,
      approvalsGot:  r.status === 'APPROVE' ? 2 : (r.approver1Action === 'approve' ? 1 : 0),
      approver:      r.approver1 ?? '',
      approverTime:  r.approver1At ? new Date(r.approver1At).getTime() : null,
      approver2:     r.approver2 ?? '',
      approver2Time: r.approver2At ? new Date(r.approver2At).getTime() : null,
      reason:        r.reason ?? '',
      createTime:    r.createdAt ? new Date(r.createdAt).getTime() : null,
    }));

    return c.json({
      success: true,
      data: {
        records: data,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /withdrawl/withdrawalOrderPageList
 * 出金全部列表（含普通提现）
 */
tradePaymentRoutes.get('/withdrawl/withdrawalOrderPageList', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const account    = c.req.query('account');
  const orderNo    = c.req.query('orderNo');
  const status     = c.req.query('status');
  const tradeAccId = c.req.query('tradeAccountId');
  const startTime  = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime    = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;
  const current    = Math.max(1, parseInt(c.req.query('current')  ?? '1'));
  const pageSize   = Math.min(200, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));
  const offset     = (current - 1) * pageSize;

  const conditions: any[] = [];
  if (account)    conditions.push(eq(withdrawals.userId, account));
  if (orderNo)    conditions.push(eq(withdrawals.withdrawId, orderNo));
  if (tradeAccId) conditions.push(eq(withdrawals.tradeAccountId, tradeAccId));
  if (status) {
    const internalStatus = status === 'SUCCESS' ? 'completed'
      : status === 'FAIL' ? 'failed'
      : status === 'RECEIPT' ? 'processing'
      : status === 'WAIT' ? 'pending'
      : status;
    conditions.push(eq(withdrawals.status, internalStatus));
  }
  if (startTime)  conditions.push(gte(withdrawals.createdAt, new Date(startTime)));
  if (endTime)    conditions.push(lte(withdrawals.createdAt, new Date(endTime)));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  try {
    const [rows, countRows] = await Promise.all([
      db.select().from(withdrawals).where(whereClause)
        .orderBy(desc(withdrawals.createdAt))
        .limit(pageSize).offset(offset),
      db.select({ count: sql<number>`count(*)` }).from(withdrawals).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    const data = rows.map(r => ({
      orderNo:       r.withdrawId,
      account:       r.userId,
      address:       r.toAddress,
      amount:        r.amount,
      fee:           r.fee ?? '0',
      tokenId:       r.tokenId,
      chainId:       r.chainId,
      tradeAccountId: r.tradeAccountId ?? '',
      status:        mapWithdrawalStatus(r.status),
      txHash:        r.txHash ?? '',
      riskStatus:    r.riskStatus ?? '',
      approvedBy:    r.approvedBy ?? '',
      rejectionReason: r.rejectionReason ?? '',
      createTime:    r.createdAt ? new Date(r.createdAt).getTime() : null,
      completedTime: r.completedAt ? new Date(r.completedAt).getTime() : null,
    }));

    return c.json({
      success: true,
      data: {
        records: data,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

function mapWithdrawalStatus(s: string | null): string {
  switch (s) {
    case 'completed':  return '已完成';
    case 'failed':     return '失败';
    case 'processing': return '处理中';
    case 'submitted':  return '已提交';
    case 'pending':    return '待审批';
    default:           return s ?? '待审批';
  }
}

/**
 * GET /withdrawl/withdrawalDetailList
 * 出金明细列表（富化版：含通道订单、路由、Gas费、到账数额）
 *
 * 列：出金订单ID、通道订单ID、支付通道、用户ID、交易账户ID、接收地址、
 *     接收链网络、接收币种、发起数额(USDC)、路由(Wallet/Bridge/Swap)、
 *     txHash、到账数额、用户支付Gas费(USDC)、更新时间
 *
 * Query:
 *   orderNo        — 出金订单ID（精确）
 *   channelOrderId — 通道订单ID（swapOrders.orderId 或 bridgeOrders.orderId）
 *   channel        — 支付通道：privy / debridge / jupiter / lifi / rango / rocketx
 *   userId         — 用户ID（精确）
 *   tradeAccountId — 交易账户ID（精确）
 *   toAddress      — 接收地址（精确）
 *   toChain        — 接收链网络：SOL / ETH / TRON / BSC / ARB / BASE
 *   toToken        — 接收币种（tokenId 模糊前缀）
 *   status         — 订单状态：pending / submitted / processing / completed / failed
 *   startTime      — 起始时间（ms）
 *   endTime        — 结束时间（ms）
 *   current        — 当前页（默认1）
 *   pageSize       — 每页条数（默认20，最大100）
 */
tradePaymentRoutes.get('/withdrawl/withdrawalDetailList', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const orderNo        = c.req.query('orderNo')?.trim();
  const channelOrderId = c.req.query('channelOrderId')?.trim();
  const channelFilter  = c.req.query('channel')?.trim().toLowerCase();
  const userId         = c.req.query('userId')?.trim();
  const tradeAccId     = c.req.query('tradeAccountId')?.trim();
  const toAddress      = c.req.query('toAddress')?.trim();
  const toChain        = c.req.query('toChain')?.trim().toUpperCase();
  const toToken        = c.req.query('toToken')?.trim().toUpperCase();
  const statusFilter   = c.req.query('status')?.trim().toLowerCase();
  const startTime      = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime        = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;
  const current        = Math.max(1, parseInt(c.req.query('current')   ?? '1'));
  // D1 max 100 bound variables per query; cap pageSize at 50
  const pageSize       = Math.min(50, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));

  try {
    // ── Resolve withdrawal IDs from channelOrderId filter ──
    let channelWithdrawIds: string[] | null = null;
    if (channelOrderId) {
      const [swapHits, bridgeHits] = await Promise.all([
        db.select({ withdrawalId: swapOrders.withdrawalId })
          .from(swapOrders).where(eq(swapOrders.orderId, channelOrderId)).limit(10),
        db.select({ coboWithdrawalId: bridgeOrders.coboWithdrawalId })
          .from(bridgeOrders).where(eq(bridgeOrders.orderId, channelOrderId)).limit(10),
      ]);
      channelWithdrawIds = [
        ...swapHits.map(r => r.withdrawalId).filter(Boolean) as string[],
        ...bridgeHits.map(r => r.coboWithdrawalId).filter(Boolean) as string[],
      ];
      if (channelWithdrawIds.length === 0) {
        return c.json({ success: true, data: { records: [], total: 0, current, pageSize, pages: 0 } });
      }
    }

    // ── Resolve withdrawal IDs from channel filter ──
    const bridgeChannels = ['debridge', 'rango', 'rocketx'];
    const swapChannels   = ['jupiter', 'lifi', 'orca', 'raydium'];

    let channelFilterWithdrawIds: string[] | null = null;
    if (channelFilter) {
      if (bridgeChannels.includes(channelFilter)) {
        const rows = await db.select({ id: bridgeOrders.coboWithdrawalId })
          .from(bridgeOrders)
          .where(eq(bridgeOrders.type, 'withdrawal'))
          .limit(2000);
        channelFilterWithdrawIds = rows.map(r => r.id).filter(Boolean) as string[];
      } else if (swapChannels.includes(channelFilter)) {
        const rows = await db.select({ id: swapOrders.withdrawalId })
          .from(swapOrders)
          .where(and(
            eq(swapOrders.type, 'withdrawal'),
            sql`lower(${swapOrders.swapTool}) = ${channelFilter}`,
          ))
          .limit(2000);
        channelFilterWithdrawIds = rows.map(r => r.id).filter(Boolean) as string[];
      }
      // 'privy' → direct SOL withdrawals, handled by post-filter
    }

    // Merge the two ID filters
    let requiredWithdrawIds: string[] | null = null;
    if (channelWithdrawIds !== null && channelFilterWithdrawIds !== null) {
      const set = new Set(channelFilterWithdrawIds);
      requiredWithdrawIds = channelWithdrawIds.filter(id => set.has(id));
    } else {
      requiredWithdrawIds = channelWithdrawIds ?? channelFilterWithdrawIds;
    }

    // ── Build withdrawals query conditions ──
    const conditions: any[] = [];
    if (orderNo)      conditions.push(eq(withdrawals.withdrawId, orderNo));
    if (userId)       conditions.push(eq(withdrawals.userId, userId));
    if (tradeAccId)   conditions.push(eq(withdrawals.tradeAccountId, tradeAccId));
    if (toAddress)    conditions.push(eq(withdrawals.toAddress, toAddress));
    if (toChain)      conditions.push(eq(withdrawals.chainId, toChain));
    if (toToken)      conditions.push(like(withdrawals.tokenId, `%${toToken}%`));
    if (statusFilter) conditions.push(eq(withdrawals.status, statusFilter));
    if (startTime)    conditions.push(gte(withdrawals.createdAt, new Date(startTime)));
    if (endTime)      conditions.push(lte(withdrawals.createdAt, new Date(endTime)));
    if (requiredWithdrawIds) {
      // D1 limit: 100 bound variables total; stay well under with slice(0, 50)
      conditions.push(inArray(withdrawals.withdrawId, requiredWithdrawIds.slice(0, 50)));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRows] = await Promise.all([
      db.select().from(withdrawals).where(whereClause)
        .orderBy(desc(withdrawals.updatedAt), desc(withdrawals.withdrawId))
        .limit(pageSize).offset((current - 1) * pageSize),
      db.select({ count: sql<number>`count(*)` }).from(withdrawals).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    if (rows.length === 0) {
      return c.json({ success: true, data: { records: [], total, current, pageSize, pages: Math.ceil(total / pageSize) } });
    }

    // ── Enrich: batch-fetch linked swap/bridge orders and MUSD reclaim tasks ──
    const withdrawIds = rows.map(r => r.withdrawId);

    const [linkedSwaps, linkedBridges, linkedMusdReclaims] = await Promise.all([
      db.select().from(swapOrders)
        .where(and(
          eq(swapOrders.type, 'withdrawal'),
          inArray(swapOrders.withdrawalId, withdrawIds),
        ))
        .orderBy(desc(swapOrders.createdAt))
        .limit(withdrawIds.length * 5),
      db.select().from(bridgeOrders)
        .where(and(
          eq(bridgeOrders.type, 'withdrawal'),
          inArray(bridgeOrders.coboWithdrawalId, withdrawIds),
        ))
        .orderBy(desc(bridgeOrders.createdAt))
        .limit(withdrawIds.length * 5),
      db.select().from(musdTasks)
        .where(and(
          eq(musdTasks.type, 'burn'),
          inArray(musdTasks.relatedOrderId, withdrawIds),
        ))
        .orderBy(desc(musdTasks.createdAt))
        .limit(withdrawIds.length),
    ]);

    // Build maps: withdrawId → ALL linked orders (collect all rows)
    const swapMap   = new Map<string, typeof linkedSwaps[0][]>();
    const bridgeMap = new Map<string, typeof linkedBridges[0][]>();
    const musdReclaimMap = new Map<string, typeof linkedMusdReclaims[0]>();
    for (const s of linkedSwaps) {
      if (!swapMap.has(s.withdrawalId!)) swapMap.set(s.withdrawalId!, []);
      swapMap.get(s.withdrawalId!)!.push(s);
    }
    for (const b of linkedBridges) {
      if (!bridgeMap.has(b.coboWithdrawalId!)) bridgeMap.set(b.coboWithdrawalId!, []);
      bridgeMap.get(b.coboWithdrawalId!)!.push(b);
    }
    for (const task of linkedMusdReclaims) {
      if (task.relatedOrderId && !musdReclaimMap.has(task.relatedOrderId)) {
        musdReclaimMap.set(task.relatedOrderId, task);
      }
    }

    const records = rows.map(r => {
      const swaps   = swapMap.get(r.withdrawId) ?? [];
      const bridges = bridgeMap.get(r.withdrawId) ?? [];
      const swap    = swaps[0]   ?? null;
      const bridge  = bridges[0] ?? null;
      const musdReclaimTask = musdReclaimMap.get(r.withdrawId);

      let route: string;
      let channel: string;
      let channelOrderIdVal: string | null;
      let arrivedAmount: string | null;
      let gasFeeUsdc: string | null;
      let txList: Array<{ txHash: string; fromAddress: string | null; toAddress: string | null; network: string }>;
      let orders: Array<{
        orderId: string | null;
        type: string;
        channel: string;
        status: string | null;
        fromAmount: string | null;
        toAmount: string | null;
        fromChain: string | null;
        toChain: string | null;
        gasFee: string | null;
        createdAt: number | null;
      }>;

      if (bridge) {
        route             = 'Bridge';
        channel           = 'deBridge';
        channelOrderIdVal = bridge.orderId;
        arrivedAmount     = toUsdc6(bridge.actualAmount ?? bridge.expectedAmount ?? null);
        gasFeeUsdc        = null;
        // Build txList from all bridge hops
        txList = [];
        for (const b of bridges) {
          if (b.txHash) {
            txList.push({
              txHash:      b.txHash,
              fromAddress: b.sourceAddress ?? null,
              toAddress:   null,
              network:     chainIdToNetwork(b.sourceChain),
            });
          }
          if (b.fulfillTxHash) {
            txList.push({
              txHash:      b.fulfillTxHash,
              fromAddress: null,
              toAddress:   b.destinationAddress ?? null,
              network:     chainIdToNetwork(b.destinationChain),
            });
          }
        }
        if (txList.length === 0 && r.txHash) {
          txList.push({ txHash: r.txHash, fromAddress: null, toAddress: r.toAddress ?? null, network: chainIdToNetwork(r.chainId) });
        }
        orders = bridges.map(b => ({
          orderId:   b.orderId,
          type:      'Bridge',
          channel:   'deBridge',
          status:    b.status ?? null,
          fromAmount:toUsdc6(b.sourceAmount ?? null),
          toAmount:  toUsdc6(b.actualAmount ?? b.expectedAmount ?? null),
          fromChain: b.sourceChain ?? null,
          toChain:   b.destinationChain ?? null,
          gasFee:    null,
          createdAt: b.createdAt ? new Date(b.createdAt).getTime() : null,
        }));
      } else if (swap) {
        route             = 'Swap';
        channel           = swap.swapTool ?? 'LiFi';
        channelOrderIdVal = swap.orderId;
        arrivedAmount     = toUsdc6(swap.actualAmount ?? swap.expectedAmount ?? null);
        gasFeeUsdc        = swap.gasFee ?? null;
        txList = [];
        for (const s of swaps) {
          if (s.txHash ?? r.txHash) {
            txList.push({
              txHash:      (s.txHash ?? r.txHash)!,
              fromAddress: s.sourceAddress ?? null,
              toAddress:   s.destinationAddress ?? r.toAddress ?? null,
              network:     chainIdToNetwork(s.sourceChain ?? r.chainId),
            });
          }
        }
        orders = swaps.map(s => ({
          orderId:   s.orderId,
          type:      'Swap',
          channel:   s.swapTool ?? 'LiFi',
          status:    s.status ?? null,
          fromAmount:toUsdc6(s.sourceAmount ?? null),
          toAmount:  toUsdc6(s.actualAmount ?? s.expectedAmount ?? null),
          fromChain: s.sourceChain ?? r.chainId ?? null,
          toChain:   s.destinationChain ?? 'SOL',
          gasFee:    s.gasFee ?? null,
          createdAt: s.createdAt ? new Date(s.createdAt).getTime() : null,
        }));
      } else {
        route             = 'Wallet';
        channel           = 'Privy';
        channelOrderIdVal = null;
        arrivedAmount     = toUsdc6(r.amount);
        gasFeeUsdc        = r.fee ?? null;
        txList = r.txHash ? [{
          txHash:      r.txHash,
          fromAddress: r.fromAddress ?? null,
          toAddress:   r.toAddress ?? null,
          network:     chainIdToNetwork(r.chainId),
        }] : [];
        orders = [];
      }

      // Post-filter for 'privy' channel filter
      if (channelFilter === 'privy' && route !== 'Wallet') return null;

      return {
        orderNo:           r.withdrawId,
        channelOrderId:    channelOrderIdVal,
        channel,
        route,
        userId:            r.userId,
        tradeAccountId:    r.tradeAccountId ?? null,
        toAddress:         r.toAddress,
        toChain:           r.chainId,
        toToken:           r.tokenId?.includes('_') ? r.tokenId.split('_').pop()! : (r.tokenId ?? null),
        fromAmountUsdc:    toUsdc6(r.amount),
        txList,
        orders,
        arrivedAmount,
        gasFeeUsdc,
        musdReclaim: (r.musdReclaimTxHash || r.musdReclaimStatus || musdReclaimTask) ? {
          txHash:     r.musdReclaimTxHash ?? musdReclaimTask?.txHash ?? null,
          amount:     musdReclaimTask ? microUnitsToDecimal(musdReclaimTask.amount) : toUsdc6(r.amount),
          status:     r.musdReclaimStatus ?? musdReclaimTask?.status ?? null,
          executedAt: musdReclaimTask?.executedAt ?? null,
        } : null,
        status:            r.status,
        uiStatus:          mapWithdrawalStatus(r.status),
        riskStatus:        r.riskStatus ?? null,
        createdAt:         r.createdAt   ? new Date(r.createdAt).getTime()   : null,
        updatedAt:         r.updatedAt   ? new Date(r.updatedAt).getTime()   : null,
        completedAt:       r.completedAt ? new Date(r.completedAt).getTime() : null,
      };
    }).filter(Boolean);

    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[withdrawalDetailList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /withdrawl/approval
 * 人工审批出金（**真双人审批**：第一位 approve 只落 approver_1，第二位不同的人 approve 才放行）
 *
 * Body: { orderNo: string, action: 'approve'|'reject', reason?: string }
 * Headers: X-Operator-Id + X-Operator-Key（必填）
 *
 * ⚠️ 契约变更（2026-07）：
 *   1. body 里的 `approver` 字段**已废弃并被忽略**。它原来是可伪造的自述身份
 *      （`approver = 'admin'` 默认值），审批留痕形同虚设。现在审批人身份由
 *      X-Operator-Id + X-Operator-Key 对 env.ADMIN_OPERATOR_KEYS 校验后派生。
 *   2. 单次 approve 不再返回 canExecute=true；需要两位不同的审批人。
 *      第一票返回 stage='PARTIAL'。
 *   3. 未配置 ADMIN_OPERATOR_KEYS → 503（审批链路不可用），绝不回落到共享 ADMIN_API_KEY。
 */
tradePaymentRoutes.post('/withdrawl/approval', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();
  // ⚠️ 故意不从 body 取 approver：审批人身份必须不可伪造
  const { orderNo, action, reason } = body;

  if (!orderNo || !action) {
    return c.json({ error: 'orderNo and action are required' }, 400);
  }

  if (action !== 'approve' && action !== 'reject') {
    return c.json({ error: 'action must be approve or reject' }, 400);
  }

  // 审批人身份：按人分发的 ADMIN_OPERATOR_KEYS（"id:key,id2:key2"），常量时间比较
  const operator = resolveOperator({
    operatorId: c.req.header('X-Operator-Id'),
    operatorKey: c.req.header('X-Operator-Key'),
    registry: (c.env as any).ADMIN_OPERATOR_KEYS,
  });
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
    c.req.header('X-Operator-Key'), operator.ok ? 'allow' : 'deny',
  );
  if (!operator.ok) {
    return c.json({ error: operator.error }, operator.status);
  }
  const approver = operator.operatorId;

  try {
    // orderNo could be either approvalId or withdrawId
    let approvalId = orderNo;

    // If does not look like an approvalId, search by withdrawId
    if (!orderNo.startsWith('approval_')) {
      const found = await db
        .select()
        .from(withdrawalApprovals)
        .where(eq(withdrawalApprovals.withdrawId, orderNo))
        .limit(1);
      if (found.length && found[0]) {
        approvalId = found[0].approvalId;
      }
    }

    const result = await processApproval({
      approvalId,
      approver,
      action,
      reason,
      approverIp: c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || undefined,
      db,
    });

    // 只有两位不同的审批人都同意（canExecute=true）才动资金：回收 MUSD + 放行出金
    if (result.canExecute) {
      // Find the withdrawId from the approval record
      const approval = await getApprovalById(approvalId, db);
      if (approval?.withdrawId) {
        // 查询出金记录，获取 tradeAccountId 和 amount
        const [withdrawalRow] = await db
          .select()
          .from(withdrawals)
          .where(eq(withdrawals.withdrawId, approval.withdrawId))
          .limit(1);

        // ── MUSD 回收：用户 ATA 的 MUSD 回收至 MUSD 管理钱包（§4.5），再放行 USDC 转出 ──
        if (withdrawalRow?.chainId === 'SOL') {
          try {
            const { txHash: sig } = await recoverMusdFromUser(c.env, withdrawalRow.amount, withdrawalRow.tradeAccountId ?? '', approval.withdrawId);
            console.log(
              `[MUSD Reclaim] withdrawId=${approval.withdrawId}`,
              `tradeAccountId=${withdrawalRow.tradeAccountId}`,
              `amount=${withdrawalRow.amount} sig=${sig}`,
            );
            await db
              .update(withdrawals)
              .set({ musdReclaimStatus: 'confirmed' })
              .where(eq(withdrawals.withdrawId, approval.withdrawId));
          } catch (burnErr: any) {
            // 回流失败，拒绝放行 USDC，等待人工介入
            console.error(
              `[MUSD Reclaim] FAILED withdrawId=${approval.withdrawId}:`,
              burnErr.message,
            );
            await db
              .update(withdrawals)
              .set({ musdReclaimStatus: 'failed' })
              .where(eq(withdrawals.withdrawId, approval.withdrawId));
            return c.json({ error: `MUSD burn failed, withdrawal blocked: ${burnErr.message}` }, 500);
          }
        }

        await db
          .update(withdrawals)
          .set({ status: 'pending', approvedBy: approver, approvedAt: new Date() })
          .where(eq(withdrawals.withdrawId, approval.withdrawId));
      }
    }

    return c.json({
      success: true,
      data: {
        approvalId: result.approvalId,
        status: result.status,
        // stage：WAIT（无人审批）/ PARTIAL（已一人同意，等第二人）/ APPROVE / REJECT
        stage: result.stage,
        approvals: result.approvals,
        approver,
        canExecute: result.canExecute,
        message: result.message,
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 400);
  }
});

// ================================================================
// 渠道配置（通道商管理）
// ================================================================

/**
 * GET /channelConfig/list
 * 通道商列表
 * Query: channelId（ID模糊）, channelName（名称模糊）, channelType, isActive
 */
tradePaymentRoutes.get('/channelConfig/list', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const { channelId: channelIdKw, channelName: channelNameKw, channelType, isActive } = c.req.query();

  const conditions: any[] = [];
  if (channelIdKw)   conditions.push(like(channelConfigs.channelId,   `%${channelIdKw}%`));
  if (channelNameKw) conditions.push(like(channelConfigs.channelName, `%${channelNameKw}%`));
  if (channelType)   conditions.push(eq(channelConfigs.channelType,   channelType));
  if (isActive !== undefined && isActive !== '') {
    conditions.push(eq(channelConfigs.isActive, isActive === '1' || isActive === 'true'));
  }

  try {
    const rows = await db
      .select()
      .from(channelConfigs)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(channelConfigs.sortOrder), asc(channelConfigs.id));

    return c.json({ success: true, data: rows });
  } catch (err: any) {
    console.error('[channelConfig/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /channel/assets
 * 资产统计专用的渠道配置直查。筛选和分页均由 SQL 承担，不缓存、不做聚合预计算；
 * 仅把当前页 channel_configs 对应的 channel_token_configs 一次性拼回响应。
 */
tradePaymentRoutes.get('/channel/assets', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q = c.req.query();
    const current = Math.max(1, Number.parseInt(q.current ?? '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(q.pageSize ?? q.size ?? '20', 10) || 20));
    const conditions: any[] = [];
    if (q.channelId) conditions.push(like(channelConfigs.channelId, `%${q.channelId.trim()}%`));
    if (q.channelName) conditions.push(like(channelConfigs.channelName, `%${q.channelName.trim()}%`));
    if (q.channelType) conditions.push(eq(channelConfigs.channelType, q.channelType));
    if (q.isActive !== undefined && q.isActive !== '') {
      conditions.push(eq(channelConfigs.isActive, q.isActive === '1' || q.isActive === 'true'));
    }
    const where = conditions.length ? and(...conditions) : undefined;
    const [configs, count] = await Promise.all([
      db.select().from(channelConfigs).where(where)
        .orderBy(asc(channelConfigs.sortOrder), asc(channelConfigs.id))
        .limit(pageSize).offset((current - 1) * pageSize).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(channelConfigs).where(where).get(),
    ]);
    const channelIds = configs.map((config) => config.channelId);
    const tokens = channelIds.length
      ? await db.select().from(channelTokenConfigs).where(inArray(channelTokenConfigs.channelId, channelIds))
        .orderBy(asc(channelTokenConfigs.channelId), asc(channelTokenConfigs.chainId), asc(channelTokenConfigs.tokenSymbol)).all()
      : [];
    const records = configs.map((config) => ({
      ...config,
      tokens: tokens.filter((token) => token.channelId === config.channelId),
    }));
    const total = Number(count?.total ?? 0);
    return c.json({ success: true, data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize) } });
  } catch (err: any) {
    console.error('[channel/assets] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /channelConfig/detail
 * 通道商详情（编辑表单回显）
 * Query: channelId（通道商唯一ID）
 */
tradePaymentRoutes.get('/channelConfig/detail', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const channelId = c.req.query('channelId');

  if (!channelId) return c.json({ error: 'channelId is required' }, 400);

  try {
    const [row] = await db
      .select()
      .from(channelConfigs)
      .where(eq(channelConfigs.channelId, channelId))
      .limit(1)
      .all();

    if (!row) return c.json({ error: 'Channel not found' }, 404);
    return c.json({ success: true, data: row });
  } catch (err: any) {
    console.error('[channelConfig/detail] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelConfig/save
 * 新增通道商
 * Body: {
 *   channelId, channelName, channelType, sortOrder?,
 *   integrationMode?, officialUrl?, apiKey?,
 *   feeType?, feeRate?,
 *   markupEnabled?, markupType?, markupValue?,
 *   slippageMode?, slippageValue?,
 *   supportsAtomic?, supportsAutoRefund?, supportsManualRecovery?,
 *   orderValiditySeconds?, timeoutCancelSeconds?,
 *   minAmount?, maxAmount?, configJson?
 * }
 */
tradePaymentRoutes.post('/channelConfig/save', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();

  const {
    channelId, channelName, channelType, sortOrder,
    integrationMode, officialUrl, apiKey,
    feeType, feeRate,
    markupEnabled, markupType, markupValue,
    slippageMode, slippageValue,
    supportsAtomic, supportsAutoRefund, supportsManualRecovery,
    orderValiditySeconds, timeoutCancelSeconds,
    minAmount, maxAmount, configJson,
  } = body;

  if (!channelId || !channelName || !channelType) {
    return c.json({ error: 'channelId, channelName and channelType are required' }, 400);
  }

  const now = new Date();
  const newChannel: NewChannelConfig = {
    channelId,
    channelName,
    channelType,
    sortOrder:              sortOrder              ?? 0,
    integrationMode:        integrationMode        ?? 'API',
    officialUrl:            officialUrl            ?? '',
    apiKey:                 apiKey                 ?? '',
    feeType:                feeType                ?? 'percentage',
    feeRate:                feeRate                ?? '0',
    markupEnabled:          Boolean(markupEnabled ?? false),
    markupType:             markupType             ?? null,
    markupValue:            markupValue            ?? '0',
    slippageMode:           slippageMode           ?? 'auto',
    slippageValue:          slippageValue          ?? '0',
    supportsAtomic:         Boolean(supportsAtomic         ?? true),
    supportsAutoRefund:     Boolean(supportsAutoRefund     ?? true),
    supportsManualRecovery: Boolean(supportsManualRecovery ?? true),
    orderValiditySeconds:   orderValiditySeconds   ?? null,
    timeoutCancelSeconds:   timeoutCancelSeconds   ?? null,
    isActive:               true,
    minAmount:              minAmount              ?? '0',
    maxAmount:              maxAmount              ?? '0',
    configJson:             configJson ? JSON.stringify(configJson) : undefined,
    createdAt:              now,
    updatedAt:              now,
  };

  try {
    await db.insert(channelConfigs).values(newChannel);
    return c.json({ success: true, data: { channelId } });
  } catch (err: any) {
    console.error('[channelConfig/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelConfig/update
 * 更新通道商配置
 * Body: { channelId, channelName?, channelType?, sortOrder?,
 *         integrationMode?, officialUrl?, apiKey?,
 *         feeType?, feeRate?,
 *         markupEnabled?, markupType?, markupValue?,
 *         slippageMode?, slippageValue?,
 *         supportsAtomic?, supportsAutoRefund?, supportsManualRecovery?,
 *         orderValiditySeconds?, timeoutCancelSeconds?,
 *         minAmount?, maxAmount?, configJson? }
 */
tradePaymentRoutes.post('/channelConfig/update', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();

  const {
    channelId, channelName, channelType, sortOrder,
    integrationMode, officialUrl, apiKey,
    feeType, feeRate,
    markupEnabled, markupType, markupValue,
    slippageMode, slippageValue,
    supportsAtomic, supportsAutoRefund, supportsManualRecovery,
    orderValiditySeconds, timeoutCancelSeconds,
    minAmount, maxAmount, configJson,
  } = body;

  if (!channelId) return c.json({ error: 'channelId is required' }, 400);

  const updateData: Partial<NewChannelConfig> = { updatedAt: new Date() };
  if (channelName              !== undefined) updateData.channelName              = channelName;
  if (channelType              !== undefined) updateData.channelType              = channelType;
  if (sortOrder                !== undefined) updateData.sortOrder                = Number(sortOrder);
  if (integrationMode          !== undefined) updateData.integrationMode          = integrationMode;
  if (officialUrl              !== undefined) updateData.officialUrl              = officialUrl;
  if (apiKey                   !== undefined) updateData.apiKey                   = apiKey;
  if (feeType                  !== undefined) updateData.feeType                  = feeType;
  if (feeRate                  !== undefined) updateData.feeRate                  = feeRate;
  if (markupEnabled            !== undefined) updateData.markupEnabled            = Boolean(markupEnabled);
  if (markupType               !== undefined) updateData.markupType               = markupType;
  if (markupValue              !== undefined) updateData.markupValue              = markupValue;
  if (slippageMode             !== undefined) updateData.slippageMode             = slippageMode;
  if (slippageValue            !== undefined) updateData.slippageValue            = slippageValue;
  if (supportsAtomic           !== undefined) updateData.supportsAtomic           = Boolean(supportsAtomic);
  if (supportsAutoRefund       !== undefined) updateData.supportsAutoRefund       = Boolean(supportsAutoRefund);
  if (supportsManualRecovery   !== undefined) updateData.supportsManualRecovery   = Boolean(supportsManualRecovery);
  if (orderValiditySeconds     !== undefined) updateData.orderValiditySeconds     = orderValiditySeconds;
  if (timeoutCancelSeconds     !== undefined) updateData.timeoutCancelSeconds     = timeoutCancelSeconds;
  if (minAmount                !== undefined) updateData.minAmount                = minAmount;
  if (maxAmount                !== undefined) updateData.maxAmount                = maxAmount;
  if (configJson               !== undefined) updateData.configJson               = JSON.stringify(configJson);

  try {
    await db
      .update(channelConfigs)
      .set(updateData)
      .where(eq(channelConfigs.channelId, channelId));

    return c.json({ success: true, data: { channelId } });
  } catch (err: any) {
    console.error('[channelConfig/update] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelConfig/updateStatus
 * 开关通道商状态
 * Body: { channelId, isActive: boolean }
 */
tradePaymentRoutes.post('/channelConfig/updateStatus', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();

  const { channelId, isActive } = body;

  if (!channelId || isActive === undefined) {
    return c.json({ error: 'channelId and isActive are required' }, 400);
  }

  try {
    await db
      .update(channelConfigs)
      .set({ isActive: Boolean(isActive), updatedAt: new Date() })
      .where(eq(channelConfigs.channelId, channelId));

    return c.json({ success: true, data: { channelId, isActive: Boolean(isActive) } });
  } catch (err: any) {
    console.error('[channelConfig/updateStatus] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 通道商链和币种配置（channelTokenConfig）
// ================================================================

/**
 * GET /channelTokenConfig/list
 * 通道商支持的币种列表
 * Query: channelId（必填）, chainId（可选，按链筛选）
 */
tradePaymentRoutes.get('/channelTokenConfig/list', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const { channelId, chainId } = c.req.query();

  if (!channelId) return c.json({ error: 'channelId is required' }, 400);

  const conditions: any[] = [eq(channelTokenConfigs.channelId, channelId)];
  if (chainId) conditions.push(eq(channelTokenConfigs.chainId, chainId));

  try {
    const rows = await db
      .select()
      .from(channelTokenConfigs)
      .where(and(...conditions))
      .orderBy(asc(channelTokenConfigs.chainId), asc(channelTokenConfigs.tokenSymbol));

    return c.json({ success: true, data: rows });
  } catch (err: any) {
    console.error('[channelTokenConfig/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelTokenConfig/save
 * 新增通道商支持的币种
 * Body: { channelId, chainId, tokenSymbol, contractAddress?, contractDecimals?,
 *         minDepositAmount?, sellEnabled?, buyEnabled? }
 */
tradePaymentRoutes.post('/channelTokenConfig/save', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();

  const {
    channelId, chainId, tokenSymbol,
    contractAddress, contractDecimals,
    minDepositAmount, sellEnabled, buyEnabled,
  } = body;

  if (!channelId || !chainId || !tokenSymbol) {
    return c.json({ error: 'channelId, chainId and tokenSymbol are required' }, 400);
  }

  const now = new Date();
  const row: NewChannelTokenConfig = {
    channelId,
    chainId,
    tokenSymbol,
    contractAddress:  contractAddress  ?? '',
    contractDecimals: contractDecimals ?? 18,
    minDepositAmount: minDepositAmount ?? '0',
    sellEnabled:      Boolean(sellEnabled ?? true),
    buyEnabled:       Boolean(buyEnabled  ?? true),
    createdAt: now,
    updatedAt: now,
  };

  try {
    await db.insert(channelTokenConfigs).values(row);
    return c.json({ success: true, data: { channelId, chainId, tokenSymbol } });
  } catch (err: any) {
    console.error('[channelTokenConfig/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelTokenConfig/update
 * 更新通道商币种配置
 * Body: { id, contractAddress?, contractDecimals?, minDepositAmount?,
 *         sellEnabled?, buyEnabled? }
 */
tradePaymentRoutes.post('/channelTokenConfig/update', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();

  const { id, contractAddress, contractDecimals, minDepositAmount, sellEnabled, buyEnabled } = body;

  if (!id) return c.json({ error: 'id is required' }, 400);

  const updateData: Partial<NewChannelTokenConfig> = { updatedAt: new Date() };
  if (contractAddress  !== undefined) updateData.contractAddress  = contractAddress;
  if (contractDecimals !== undefined) updateData.contractDecimals = Number(contractDecimals);
  if (minDepositAmount !== undefined) updateData.minDepositAmount = minDepositAmount;
  if (sellEnabled      !== undefined) updateData.sellEnabled      = Boolean(sellEnabled);
  if (buyEnabled       !== undefined) updateData.buyEnabled       = Boolean(buyEnabled);

  try {
    await db
      .update(channelTokenConfigs)
      .set(updateData)
      .where(eq(channelTokenConfigs.id, Number(id)));

    return c.json({ success: true, data: { id } });
  } catch (err: any) {
    console.error('[channelTokenConfig/update] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelTokenConfig/delete
 * 删除通道商币种配置
 * Body: { id }
 */
tradePaymentRoutes.post('/channelTokenConfig/delete', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const { id } = await c.req.json();

  if (!id) return c.json({ error: 'id is required' }, 400);

  try {
    await db
      .delete(channelTokenConfigs)
      .where(eq(channelTokenConfigs.id, Number(id)));

    return c.json({ success: true, data: { id } });
  } catch (err: any) {
    console.error('[channelTokenConfig/delete] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 通道订单管理（Swap + Bridge 统一列表）
// ================================================================

/**
 * GET /channel/orderPageList
 * 渠道订单分页列表（Swap 订单 + Bridge 订单 合并，仅管理后台使用）
 *
 * Query params:
 *   ioOrderId      — 关联出入金订单 ID（depositId / withdrawId 模糊匹配）
 *   channelOrderId — 通道订单 ID（swapOrders.orderId / bridgeOrders.orderId）
 *   channel        — 通道名称（jupiter / lifi / debridge / rango / rocketx 等，不区分大小写）
 *   type           — 类型：deposit(入金) / withdrawal(出金)
 *   fromAddress    — 发起地址
 *   toAddress      — 接收地址
 *   fromChain      — 发起链网络（SOL / ETH / TRON）
 *   fromToken      — 发起币种（USDT / USDC）
 *   toChain        — 接收链网络
 *   toToken        — 接收币种
 *   status         — 订单状态：completed(完成) / failed(失败) / exception(交易异常)
 *   timeField      — 时间字段：createdAt(发起时间，默认) / updatedAt(最后更新时间)
 *   startTime      — 起始时间（ms timestamp）
 *   endTime        — 结束时间（ms timestamp）
 *   current        — 当前页（默认 1）
 *   pageSize       — 每页条数（默认 20，最大 100）
 */
tradePaymentRoutes.get('/channel/orderPageList', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  // ---- Parse params ----
  const ioOrderId      = c.req.query('ioOrderId')?.trim();
  const channelOrderId = c.req.query('channelOrderId')?.trim();
  const channel        = c.req.query('channel')?.trim().toLowerCase();
  const typeFilter     = c.req.query('type')?.trim().toLowerCase();     // deposit | withdrawal
  const fromAddress    = c.req.query('fromAddress')?.trim();
  const toAddress      = c.req.query('toAddress')?.trim();
  const fromChain      = c.req.query('fromChain')?.trim().toUpperCase();
  const fromToken      = c.req.query('fromToken')?.trim().toUpperCase();
  const toChain        = c.req.query('toChain')?.trim().toUpperCase();
  const toToken        = c.req.query('toToken')?.trim().toUpperCase();
  const statusFilter   = c.req.query('status')?.trim().toLowerCase();   // completed | failed | exception
  const timeField      = c.req.query('timeField') === 'updatedAt' ? 'updatedAt' : 'createdAt';
  const startTime      = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime        = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;
  const current        = Math.max(1, parseInt(c.req.query('current')   ?? '1'));
  const pageSize       = Math.min(100, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));

  try {
    // ================================================================
    // 1. Query swapOrders (same-chain swap: SOL non-USDC ↔ USDC)
    // ================================================================
    const swapConditions: any[] = [];

    if (channelOrderId) swapConditions.push(eq(swapOrders.orderId, channelOrderId));
    if (fromAddress)    swapConditions.push(eq(swapOrders.sourceAddress, fromAddress));
    if (toAddress)      swapConditions.push(eq(swapOrders.destinationAddress, toAddress));
    if (fromChain)      swapConditions.push(eq(swapOrders.sourceChain, fromChain));
    if (fromToken)      swapConditions.push(eq(swapOrders.sourceToken, fromToken));
    if (toChain)        swapConditions.push(eq(swapOrders.destinationChain, toChain));
    if (toToken)        swapConditions.push(eq(swapOrders.destinationToken, toToken));
    if (typeFilter)     swapConditions.push(eq(swapOrders.type, typeFilter));

    if (ioOrderId) {
      swapConditions.push(or(
        eq(swapOrders.depositId, ioOrderId),
        eq(swapOrders.withdrawalId, ioOrderId),
      ));
    }

    if (channel) {
      swapConditions.push(eq(swapOrders.swapTool, channel));
    }

    // Status mapping: 'exception' = failed with a lastError message
    if (statusFilter === 'completed') {
      swapConditions.push(eq(swapOrders.status, 'completed'));
    } else if (statusFilter === 'failed') {
      swapConditions.push(and(eq(swapOrders.status, 'failed'), sql`${swapOrders.lastError} IS NULL`));
    } else if (statusFilter === 'exception') {
      swapConditions.push(and(eq(swapOrders.status, 'failed'), sql`${swapOrders.lastError} IS NOT NULL`));
    }

    const swapTimeCol = timeField === 'updatedAt' ? swapOrders.updatedAt : swapOrders.createdAt;
    if (startTime) swapConditions.push(gte(swapTimeCol, new Date(startTime)));
    if (endTime)   swapConditions.push(lte(swapTimeCol, new Date(endTime)));

    // Skip swap table if channel filter is a known bridge protocol
    const bridgeOnlyChannels = ['debridge', 'rango', 'rocketx', 'lifi-bridge'];
    const skipSwap = channel !== undefined && bridgeOnlyChannels.includes(channel);

    // ================================================================
    // 2. Query bridgeOrders (cross-chain: ETH/TRON → SOL)
    // ================================================================
    const bridgeConditions: any[] = [];

    if (channelOrderId) bridgeConditions.push(eq(bridgeOrders.orderId, channelOrderId));
    if (fromAddress)    bridgeConditions.push(eq(bridgeOrders.sourceAddress, fromAddress));
    if (toAddress)      bridgeConditions.push(eq(bridgeOrders.destinationAddress, toAddress));
    if (fromChain)      bridgeConditions.push(eq(bridgeOrders.sourceChain, fromChain));
    if (fromToken)      bridgeConditions.push(eq(bridgeOrders.sourceToken, fromToken));
    if (toChain)        bridgeConditions.push(eq(bridgeOrders.destinationChain, toChain));
    if (toToken)        bridgeConditions.push(eq(bridgeOrders.destinationToken, toToken));

    if (ioOrderId) {
      bridgeConditions.push(or(
        eq(bridgeOrders.coboDepositId, ioOrderId),
        eq(bridgeOrders.coboWithdrawalId, ioOrderId),
      ));
    }

    // bridgeOrders.type: 'consolidation'(=入金) | 'withdrawal'(=出金)
    if (typeFilter === 'deposit') {
      bridgeConditions.push(eq(bridgeOrders.type, 'consolidation'));
    } else if (typeFilter === 'withdrawal') {
      bridgeConditions.push(eq(bridgeOrders.type, 'withdrawal'));
    }

    if (statusFilter === 'completed') {
      bridgeConditions.push(or(eq(bridgeOrders.status, 'fulfilled'), eq(bridgeOrders.status, 'completed')));
    } else if (statusFilter === 'failed' || statusFilter === 'exception') {
      bridgeConditions.push(eq(bridgeOrders.status, 'failed'));
    }

    const bridgeTimeCol = timeField === 'updatedAt' ? bridgeOrders.updatedAt : bridgeOrders.createdAt;
    if (startTime) bridgeConditions.push(gte(bridgeTimeCol, new Date(startTime)));
    if (endTime)   bridgeConditions.push(lte(bridgeTimeCol, new Date(endTime)));

    // Skip bridge table if channel filter is a swap-only tool
    const swapOnlyChannels = ['jupiter', 'lifi', 'raydium', 'orca'];
    const skipBridge = channel !== undefined && swapOnlyChannels.includes(channel);

    // ================================================================
    // 3. Fetch both tables in parallel (up to 500 each to allow in-JS pagination)
    // ================================================================
    const [swapRows, bridgeRows] = await Promise.all([
      skipSwap ? [] : db
        .select()
        .from(swapOrders)
        .where(swapConditions.length > 0 ? and(...swapConditions) : undefined)
        .orderBy(desc(swapTimeCol))
        .limit(500),
      skipBridge ? [] : db
        .select()
        .from(bridgeOrders)
        .where(bridgeConditions.length > 0 ? and(...bridgeConditions) : undefined)
        .orderBy(desc(bridgeTimeCol))
        .limit(500),
    ]);

    // ================================================================
    // 4. Normalize to unified shape
    // ================================================================
    type ChannelOrder = {
      channelOrderId: string;
      ioOrderId: string | null;          // depositId or withdrawId
      channel: string;                   // swapTool or bridge protocol
      type: 'deposit' | 'withdrawal';
      sourceTxHash: string | null;
      fromAddress: string | null;
      fromChain: string;
      fromToken: string;
      fromAmount: string;
      toAddress: string;
      toChain: string;
      toToken: string;
      toAmount: string | null;           // actualAmount (null if pending)
      expectedAmount: string | null;
      protocolFee: string | null;
      gasFee: string | null;
      slippage: string | null;
      status: string;
      uiStatus: string;                  // completed | failed | exception | pending
      createdAt: number;
      updatedAt: number;
      orderKind: 'swap' | 'bridge';
    };

    const normalizedSwap: ChannelOrder[] = (swapRows as any[]).map(r => ({
      channelOrderId: r.orderId,
      ioOrderId: r.depositId ?? r.withdrawalId ?? null,
      channel: r.swapTool ?? 'unknown',
      type: r.type === 'deposit' ? 'deposit' : 'withdrawal',
      sourceTxHash: r.txHash ?? null,
      fromAddress: r.sourceAddress ?? null,
      fromChain: r.sourceChain,
      fromToken: r.sourceToken,
      fromAmount: r.sourceAmount,
      toAddress: r.destinationAddress,
      toChain: r.destinationChain,
      toToken: r.destinationToken,
      toAmount: r.actualAmount ?? null,
      expectedAmount: r.expectedAmount ?? null,
      protocolFee: r.protocolFee ?? null,
      gasFee: r.gasFee ?? null,
      slippage: r.slippage ?? null,
      status: r.status,
      uiStatus: r.status === 'completed' ? 'completed'
        : (r.status === 'failed' && r.lastError) ? 'exception'
        : r.status === 'failed' ? 'failed'
        : 'pending',
      createdAt: r.createdAt instanceof Date ? r.createdAt.getTime() : Number(r.createdAt),
      updatedAt: r.updatedAt instanceof Date ? r.updatedAt.getTime() : Number(r.updatedAt),
      orderKind: 'swap',
    }));

    const normalizedBridge: ChannelOrder[] = (bridgeRows as any[]).map(r => ({
      channelOrderId: r.orderId,
      ioOrderId: r.coboDepositId ?? r.coboWithdrawalId ?? null,
      channel: 'debridge',   // currently only deBridge is used for cross-chain
      type: r.type === 'withdrawal' ? 'withdrawal' : 'deposit',
      sourceTxHash: r.txHash ?? null,
      fromAddress: r.sourceAddress ?? null,
      fromChain: r.sourceChain,
      fromToken: r.sourceToken,
      fromAmount: r.sourceAmount,
      toAddress: r.destinationAddress,
      toChain: r.destinationChain,
      toToken: r.destinationToken,
      toAmount: r.actualAmount ?? null,
      expectedAmount: r.expectedAmount ?? null,
      protocolFee: null,     // bridge fee not tracked per-order
      gasFee: null,
      slippage: null,
      status: r.status,
      uiStatus: (r.status === 'fulfilled' || r.status === 'completed') ? 'completed'
        : r.status === 'failed' ? 'failed'
        : 'pending',
      createdAt: r.createdAt instanceof Date ? r.createdAt.getTime() : Number(r.createdAt),
      updatedAt: r.updatedAt instanceof Date ? r.updatedAt.getTime() : Number(r.updatedAt),
      orderKind: 'bridge',
    }));

    // ================================================================
    // 5. Merge, sort by timeField desc, paginate
    // ================================================================
    const all = [...normalizedSwap, ...normalizedBridge];
    all.sort((a, b) => {
      const ta = timeField === 'updatedAt' ? b.updatedAt : b.createdAt;
      const tb = timeField === 'updatedAt' ? a.updatedAt : a.createdAt;
      return ta - tb;
    });

    const total  = all.length;
    const offset = (current - 1) * pageSize;
    const page   = all.slice(offset, offset + pageSize);

    return c.json({
      success: true,
      data: {
        records: page,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
        hasMore: offset + pageSize < total,
      },
    });
  } catch (err: any) {
    console.error('[ChannelOrderList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 待跨链交易（管理后台演示页）
// ================================================================

/**
 * GET /pendingBridge/userList
 * 待跨链 / 待 Swap 交易 — 用户维度明细列表
 *
 * 待跨链（pendingBridgeSummary）+ 待 Swap（pendingSwapSummary）合并返回
 *
 * Query:
 *   chain        — 链网络（ETH / TRON / BSC / ARB / SOL，不填=全部）
 *   token        — 币种（USDT / USDC / SOL 等，不填=全部）
 *   kind         — 类型：bridge / swap（不填=全部）
 *   userId       — 用户 ID（模糊搜索）
 *   tradeAccountId — 交易账户 ID（精确匹配，通过 chainDeposits 关联过滤）
 *   current      — 页码（默认 1）
 *   pageSize     — 每页条数（默认 20，最大 100）
 */
tradePaymentRoutes.get('/pendingBridge/userList', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const chain          = c.req.query('chain')?.trim().toUpperCase();
  const token          = c.req.query('token')?.trim().toUpperCase();
  const kindFilter     = c.req.query('kind')?.trim().toLowerCase(); // bridge | swap
  const userId         = c.req.query('userId')?.trim();
  const tradeAccountId = c.req.query('tradeAccountId')?.trim();
  const current        = Math.max(1, parseInt(c.req.query('current')   ?? '1'));
  const pageSize       = Math.min(100, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));

  try {
    // Helper to build shared conditions for either table
    const buildConditions = (table: typeof pendingBridgeSummary | typeof pendingSwapSummary) => {
      const conds: any[] = [];
      if (chain)  conds.push(eq(table.chain,  chain));
      if (token)  conds.push(eq(table.token,  token));
      if (userId) conds.push(like(table.userId, `%${userId}%`));
      return conds.length > 0 ? and(...conds) : undefined;
    };

    const [bridgeRows, swapRows] = await Promise.all([
      kindFilter === 'swap' ? [] : db
        .select()
        .from(pendingBridgeSummary)
        .where(buildConditions(pendingBridgeSummary))
        .orderBy(desc(pendingBridgeSummary.lastUpdated))
        .limit(1000),
      kindFilter === 'bridge' ? [] : db
        .select()
        .from(pendingSwapSummary)
        .where(buildConditions(pendingSwapSummary))
        .orderBy(desc(pendingSwapSummary.lastUpdated))
        .limit(1000),
    ]);

    // Normalize to unified shape with kind label
    type PendingRow = ReturnType<typeof normalize>[0];
    const normalize = (rows: any[], kind: 'bridge' | 'swap') =>
      rows.map(r => ({ ...r, kind }));

    let merged = [
      ...normalize(bridgeRows as any[], 'bridge'),
      ...normalize(swapRows  as any[], 'swap'),
    ];
    merged.sort((a, b) => Number(b.lastUpdated) - Number(a.lastUpdated));

    // tradeAccountId filter: collect allowed userIds from chainDeposits table
    if (tradeAccountId) {
      const depositRows = await db
        .select({ userId: chainDeposits.userId })
        .from(chainDeposits)
        .where(eq(chainDeposits.tradeAccountId, tradeAccountId))
        .limit(500);
      const allowed = new Set(depositRows.map(r => r.userId));
      merged = merged.filter(r => allowed.has(r.userId));
    }

    // Enrich with tradeAccountId: fetch latest deposit per userId
    const uniqueUserIds = [...new Set(merged.map(r => r.userId))];
    const tradeAccountMap: Record<string, string | null> = {};
    if (uniqueUserIds.length > 0) {
      const latestDeposits = await db
        .select({ userId: chainDeposits.userId, tradeAccountId: chainDeposits.tradeAccountId })
        .from(chainDeposits)
        .where(inArray(chainDeposits.userId, uniqueUserIds.slice(0, 200)))
        .orderBy(desc(chainDeposits.createdAt))
        .limit(2000);
      for (const d of latestDeposits) {
        if (!(d.userId in tradeAccountMap)) {
          tradeAccountMap[d.userId] = d.tradeAccountId ?? null;
        }
      }
    }

    const total  = merged.length;
    const offset = (current - 1) * pageSize;
    const page   = merged.slice(offset, offset + pageSize);

    const records = page.map(r => ({
      userId:            r.userId,
      tradeAccountId:    tradeAccountMap[r.userId] ?? null,
      chain:             r.chain,
      token:             r.token,
      address:           r.address,
      maxStorageAmount:   r.maxStorageAmount == null ? null : (parseFloat(r.maxStorageAmount) / 1e6).toFixed(4),
      pendingAmount:     r.pendingAmount,
      pendingCount:      r.pendingCount ?? 0,  // 充值笔数
      kind:              r.kind,               // bridge | swap
      lastDepositTxHash: r.lastDepositTxHash ?? null,
      lastUpdated:       r.lastUpdated instanceof Date
                           ? r.lastUpdated.getTime()
                           : Number(r.lastUpdated),
    }));

    return c.json({
      success: true,
      data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize), hasMore: offset + pageSize < total },
    });
  } catch (err: any) {
    console.error('[PendingBridgeUserList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /pendingBridge/summary
 * 待跨链 / 待 Swap 交易 — 链+币种维度聚合汇总
 *
 * 待跨链（pendingBridgeSummary）+ 待 Swap（pendingSwapSummary）合并按 chain+token 聚合
 *
 * Query:
 *   chain  — 链网络过滤（不填=全部）
 *   token  — 币种过滤：USDT / USDC（不填=全部）
 *   kind   — bridge / swap（不填=合并输出）
 */
tradePaymentRoutes.get('/pendingBridge/summary', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const chain      = c.req.query('chain')?.trim().toUpperCase();
  const token      = c.req.query('token')?.trim().toUpperCase();
  const kindFilter = c.req.query('kind')?.trim().toLowerCase();

  try {
    const buildConditions = (table: typeof pendingBridgeSummary | typeof pendingSwapSummary) => {
      const conds: any[] = [];
      if (chain) conds.push(eq(table.chain, chain));
      if (token) conds.push(eq(table.token, token));
      return conds.length > 0 ? and(...conds) : undefined;
    };

    const [bridgeRows, swapRows] = await Promise.all([
      kindFilter === 'swap' ? [] : db
        .select()
        .from(pendingBridgeSummary)
        .where(buildConditions(pendingBridgeSummary)),
      kindFilter === 'bridge' ? [] : db
        .select()
        .from(pendingSwapSummary)
        .where(buildConditions(pendingSwapSummary)),
    ]);

    // Aggregate: group by chain + token + kind
    const groupMap = new Map<string, {
      chain: string; token: string; kind: string;
      totalPendingAmountRaw: bigint; totalPendingCount: number; userIds: Set<string>;
    }>();

    const accumulate = (rows: any[], kind: 'bridge' | 'swap') => {
      for (const r of rows) {
        const key = `${r.chain}::${r.token}::${kind}`;
        if (!groupMap.has(key)) {
          groupMap.set(key, { chain: r.chain, token: r.token, kind,
            totalPendingAmountRaw: 0n, totalPendingCount: 0, userIds: new Set() });
        }
        const g = groupMap.get(key)!;
        try { g.totalPendingAmountRaw += BigInt(r.pendingAmount ?? '0'); } catch {}
        g.totalPendingCount += r.pendingCount ?? 0;
        g.userIds.add(r.userId);
      }
    };
    accumulate(bridgeRows as any[], 'bridge');
    accumulate(swapRows  as any[], 'swap');

    const summary = [...groupMap.values()]
      .map(g => ({
        chain:              g.chain,
        token:              g.token,
        kind:               g.kind,
        totalPendingAmount: g.totalPendingAmountRaw.toString(),
        totalPendingCount:  g.totalPendingCount,
        accountCount:       g.userIds.size,
      }))
      .sort((a, b) =>
        a.chain.localeCompare(b.chain) ||
        a.token.localeCompare(b.token) ||
        a.kind.localeCompare(b.kind)
      );

    return c.json({ success: true, data: summary });
  } catch (err: any) {
    console.error('[PendingBridgeSummary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 出入金统计（演示页）
// ================================================================

/**
 * GET /stats/overview
 * 出入金统计全量数据，供演示页「当日数据」或自定义时间段使用
 *
 * 返回：
 *   summary      — 累计入金/出金总额 + 较上一周期变化百分比
 *   timeSeries   — 按小时（< 3天）或按天分组的入金/出金趋势折线图数据
 *   tokenBreakdown — 出入金币种横条图（按 tokenId 分组）
 *   channelBreakdown — 通道饼图
 *     deposit:    direct(SOL USDC 直充) | swap(SOL 非USDC 换入) | bridge(跨链)
 *     withdrawal: direct(Solana 直转) | bridge(跨链出金)
 *   platformKpi  — 平台级聚合指标
 *     totalUserAvailableBalance  — 所有用户剩余可用余额合计（USD）
 *     totalSubsidy               — 累计已发放补贴金额（USD）
 *     gasByChain                 — Gas 费支出按链汇总（SOL/ETH/TRON 等）
 *     avgDepositAmount           — 单笔平均入金量（历史全量）
 *     avgWithdrawalAmount        — 单笔平均出金量（历史全量）
 *     todayAvgDepositAmount      — 今日单笔平均入金量
 *     todayAvgWithdrawalAmount   — 今日单笔平均出金量
 *
 * Query:
 *   startTime   — 起始 ms 时间戳（默认今日 00:00:00）
 *   endTime     — 结束 ms 时间戳（默认现在）
 *   granularity — hour | day | month（不填则自动：< 3天 → hour，< 90天 → day，否则 → month）
 *   period      — day | month | year  快捷参数，自动设置 startTime/endTime + granularity
 *                 day   → 今日 00:00 ~ 现在，granularity=hour
 *                 month → 本月 1 日 00:00 ~ 现在，granularity=day
 *                 year  → 本年 1 月 1 日 00:00 ~ 现在，granularity=month
 */
tradePaymentRoutes.get('/stats/overview', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  // ---- Parse time range ----
  const now = Date.now();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  // period 快捷参数: day | month | year
  const period = c.req.query('period');
  let periodStart: number | undefined;
  let periodGran: 'hour' | 'day' | 'month' | undefined;
  // prevStart/prevEnd: 「上一周期」边界（下方根据 period 或自定义范围计算）
  let prevStart = 0;
  let prevEnd   = 0;

  if (period === 'day') {
    periodStart = todayStart.getTime();
    periodGran  = 'hour';
    prevEnd     = periodStart;
    prevStart   = prevEnd - 86400_000;
  } else if (period === 'month') {
    const m = new Date(); m.setDate(1); m.setHours(0, 0, 0, 0);
    periodStart = m.getTime();
    periodGran  = 'day';
    prevEnd     = periodStart;
    const lm = new Date(m); lm.setMonth(lm.getMonth() - 1);
    prevStart   = lm.getTime();
  } else if (period === 'year') {
    const y = new Date(); y.setMonth(0, 1); y.setHours(0, 0, 0, 0);
    periodStart = y.getTime();
    periodGran  = 'month';
    prevEnd     = periodStart;
    const ly = new Date(y); ly.setFullYear(ly.getFullYear() - 1);
    prevStart   = ly.getTime();
  }

  const startTime = periodStart ?? (c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : todayStart.getTime());
  const endTime   = c.req.query('endTime') ? parseInt(c.req.query('endTime')!) : now;
  const rangeMs   = endTime - startTime;

  // 自定义时间范围：上一周期 = 相同长度的前一段
  if (!period) {
    prevEnd   = startTime;
    prevStart = startTime - rangeMs;
  }

  const autoGran: 'hour' | 'day' | 'month' =
    rangeMs < 3 * 24 * 60 * 60 * 1000  ? 'hour' :
    rangeMs < 90 * 24 * 60 * 60 * 1000 ? 'day'  : 'month';
  const rawGran = c.req.query('granularity');
  const gran: 'hour' | 'day' | 'month' = periodGran ??
    (rawGran === 'month' ? 'month' : rawGran === 'day' ? 'day' : rawGran === 'hour' ? 'hour' : autoGran);



  try {
    // ---- Fetch data for current period + previous period ----
    const [
      curDeposits,  curWithdrawals,
      prevDeposits, prevWithdrawals,
      allTokenConfigs,
      allUserBalances,
      curSubsidies,  prevSubsidies,
      curGas,        prevGas,
    ] = await Promise.all([
      // Current period chainDeposits (full cols: timeseries + token/channel breakdown)
      db.select({
        depositId: chainDeposits.depositId,
        amount:    chainDeposits.amount,
        tokenId:   chainDeposits.tokenId,
        chainId:   chainDeposits.chainId,
        status:    chainDeposits.status,
        createdAt: chainDeposits.createdAt,
      })
        .from(chainDeposits)
        .where(and(
          eq(chainDeposits.status, 'completed'),
          gte(chainDeposits.createdAt, new Date(startTime)),
          lte(chainDeposits.createdAt, new Date(endTime)),
        ))
        .orderBy(asc(chainDeposits.createdAt))
        .limit(5000),

      // Current period withdrawals
      db.select({
        withdrawId: withdrawals.withdrawId,
        amount:     withdrawals.amount,
        tokenId:    withdrawals.tokenId,
        chainId:    withdrawals.chainId,
        status:     withdrawals.status,
        createdAt:  withdrawals.createdAt,
      })
        .from(withdrawals)
        .where(and(
          eq(withdrawals.status, 'completed'),
          gte(withdrawals.createdAt, new Date(startTime)),
          lte(withdrawals.createdAt, new Date(endTime)),
        ))
        .orderBy(asc(withdrawals.createdAt))
        .limit(5000),

      // Previous period chainDeposits (amount only for KPI comparison)
      db.select({ amount: chainDeposits.amount })
        .from(chainDeposits)
        .where(and(
          eq(chainDeposits.status, 'completed'),
          gte(chainDeposits.createdAt, new Date(prevStart)),
          lt(chainDeposits.createdAt,  new Date(prevEnd)),
        ))
        .limit(10000),

      // Previous period withdrawals
      db.select({ amount: withdrawals.amount })
        .from(withdrawals)
        .where(and(
          eq(withdrawals.status, 'completed'),
          gte(withdrawals.createdAt, new Date(prevStart)),
          lt(withdrawals.createdAt,  new Date(prevEnd)),
        ))
        .limit(10000),

      // Token configs
      db.select({ chainId: tokenConfigs.chainId, tokenSymbol: tokenConfigs.tokenSymbol, logoUrl: tokenConfigs.logoUrl })
        .from(tokenConfigs),

      // All-time user available balances (snapshot, no time filter)
      db.select({ balance: userBalances.balance, frozenBalance: userBalances.frozenBalance })
        .from(userBalances)
        .limit(500000),

      // Current period subsidies (completed)
      db.select({ compensationAmount: depositCompensations.compensationAmount })
        .from(depositCompensations)
        .where(and(
          eq(depositCompensations.status, 'completed'),
          gte(depositCompensations.createdAt, new Date(startTime)),
          lte(depositCompensations.createdAt, new Date(endTime)),
        ))
        .limit(100000),

      // Previous period subsidies
      db.select({ compensationAmount: depositCompensations.compensationAmount })
        .from(depositCompensations)
        .where(and(
          eq(depositCompensations.status, 'completed'),
          gte(depositCompensations.createdAt, new Date(prevStart)),
          lt(depositCompensations.createdAt,  new Date(prevEnd)),
        ))
        .limit(100000),

      // Current period gas fees (swap orders, completed)
      db.select({ gasFee: swapOrders.gasFee, sourceChain: swapOrders.sourceChain })
        .from(swapOrders)
        .where(and(
          eq(swapOrders.status, 'completed'),
          gte(swapOrders.createdAt, new Date(startTime)),
          lte(swapOrders.createdAt, new Date(endTime)),
        ))
        .limit(100000),

      // Previous period gas fees
      db.select({ gasFee: swapOrders.gasFee, sourceChain: swapOrders.sourceChain })
        .from(swapOrders)
        .where(and(
          eq(swapOrders.status, 'completed'),
          gte(swapOrders.createdAt, new Date(prevStart)),
          lt(swapOrders.createdAt,  new Date(prevEnd)),
        ))
        .limit(100000),
    ]);

    // ---- Helpers ----
    const toMs = (v: any): number =>
      v instanceof Date ? v.getTime() : typeof v === 'number' ? v : parseInt(v);

    const toBigInt = (s: string | null | undefined): bigint => {
      try { return BigInt(s ?? '0'); } catch { return 0n; }
    };

    const toDisplay = (v: bigint): string => {
      const abs  = v < 0n ? -v : v;
      const sign = v < 0n ? '-' : '';
      const whole = abs / 1_000_000n;
      const frac  = abs % 1_000_000n;
      return `${sign}${whole}.${String(frac).padStart(6, '0')}`;
    };

    const changeDirection = (cur: bigint, prev: bigint): 'up' | 'down' | 'unchanged' => {
      if (prev === 0n) return cur > 0n ? 'up' : 'unchanged';
      if (cur > prev) return 'up';
      if (cur < prev) return 'down';
      return 'unchanged';
    };

    const granKey = (ms: number): string => {
      const d = new Date(ms);
      const pad = (n: number) => String(n).padStart(2, '0');
      if (gran === 'hour') {
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
      }
      if (gran === 'month') {
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
      }
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    };

    // Classify deposit channel
    const depositChannel = (d: { chainId: string; tokenId: string }): string => {
      if (d.chainId === 'SOL') {
        return d.tokenId === 'SOL_USDC' || d.tokenId === 'SOL_USDT' ? 'direct' : 'swap';
      }
      // ETH, TRON, BSC, ARB, BASE... → bridge
      return `bridge_${d.chainId.toLowerCase()}`;
    };

    // Classify withdrawal channel
    const withdrawalChannel = (w: { chainId: string }): string => {
      if (w.chainId === 'SOL') return 'direct';
      return `bridge_${w.chainId.toLowerCase()}`;
    };

    const sumAmounts = (rows: Array<{ amount: string }>) =>
      rows.reduce((acc, r) => acc + toBigInt(r.amount), 0n);

    const sumField = (rows: Array<Record<string, string | null | undefined>>, field: string): bigint =>
      rows.reduce((acc, r) => acc + toBigInt(r[field]), 0n);

    const pctChange = (cur: bigint, prev: bigint): number => {
      if (prev === 0n) return cur > 0n ? 100 : 0;
      return Number(((cur - prev) * 10000n) / prev) / 100;
    };

    // ---- Period KPI ----
    const curDepTotal  = sumAmounts(curDeposits);
    const curWdTotal   = sumAmounts(curWithdrawals);
    const prevDepTotal = sumAmounts(prevDeposits);
    const prevWdTotal  = sumAmounts(prevWithdrawals);
    const curNetDep    = curDepTotal  - curWdTotal;
    const prevNetDep   = prevDepTotal - prevWdTotal;
    const curDepAvg    = curDeposits.length    > 0 ? curDepTotal  / BigInt(curDeposits.length)    : 0n;
    const curWdAvg     = curWithdrawals.length > 0 ? curWdTotal   / BigInt(curWithdrawals.length) : 0n;
    const prevDepAvg   = prevDeposits.length   > 0 ? prevDepTotal / BigInt(prevDeposits.length)   : 0n;
    const prevWdAvg    = prevWithdrawals.length > 0 ? prevWdTotal / BigInt(prevWithdrawals.length) : 0n;

    const curSubsidyTotal  = sumField(curSubsidies  as any[], 'compensationAmount');
    const prevSubsidyTotal = sumField(prevSubsidies as any[], 'compensationAmount');

    // Gas by chain: current + prev with comparison
    const buildGasMap = (rows: Array<{ gasFee: string | null; sourceChain: string | null }>): Map<string, bigint> => {
      const m = new Map<string, bigint>();
      for (const r of rows) {
        if (!r.gasFee || r.gasFee === '0') continue;
        const chain = (r.sourceChain ?? 'UNKNOWN').toUpperCase();
        m.set(chain, (m.get(chain) ?? 0n) + toBigInt(r.gasFee));
      }
      return m;
    };
    const curGasMap  = buildGasMap(curGas);
    const prevGasMap = buildGasMap(prevGas);
    const allChains  = new Set([...curGasMap.keys(), ...prevGasMap.keys()]);
    const gasByChain = [...allChains]
      .map(chain => {
        const cur  = curGasMap.get(chain)  ?? 0n;
        const prev = prevGasMap.get(chain) ?? 0n;
        return {
          chain,
          amount:            cur.toString(),
          amountDisplay:     toDisplay(cur),
          prevAmount:        prev.toString(),
          prevAmountDisplay: toDisplay(prev),
          changePercent:     pctChange(cur, prev),
          changeDirection:   changeDirection(cur, prev),
        };
      })
      .sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1));

    // ---- User available balance (all-time snapshot) ----
    const totalUserAvailableMicro = allUserBalances.reduce((acc, r) => {
      const bal    = toBigInt(r.balance);
      const frozen = toBigInt(r.frozenBalance);
      return acc + (bal > frozen ? bal - frozen : 0n);
    }, 0n);

    // ---- Time series (current period) ----
    const tsMap = new Map<string, { depositAmount: bigint; withdrawalAmount: bigint }>();
    const bucketMs = gran === 'hour' ? 3600_000 : gran === 'month' ? 30 * 86400_000 : 86400_000;
    for (let t = startTime; t <= endTime; t += bucketMs) {
      const k = granKey(t);
      if (!tsMap.has(k)) tsMap.set(k, { depositAmount: 0n, withdrawalAmount: 0n });
    }
    for (const r of curDeposits) {
      const k = granKey(toMs(r.createdAt));
      if (!tsMap.has(k)) tsMap.set(k, { depositAmount: 0n, withdrawalAmount: 0n });
      tsMap.get(k)!.depositAmount += toBigInt(r.amount);
    }
    for (const r of curWithdrawals) {
      const k = granKey(toMs(r.createdAt));
      if (!tsMap.has(k)) tsMap.set(k, { depositAmount: 0n, withdrawalAmount: 0n });
      tsMap.get(k)!.withdrawalAmount += toBigInt(r.amount);
    }
    const timeSeries = [...tsMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([time, v]) => ({
        time,
        depositAmount:           v.depositAmount.toString(),
        depositAmountDisplay:    toDisplay(v.depositAmount),
        withdrawalAmount:        v.withdrawalAmount.toString(),
        withdrawalAmountDisplay: toDisplay(v.withdrawalAmount),
      }));

    // ---- Token breakdown (current period) ----
    const tokenDepMap = new Map<string, bigint>();
    const tokenWdMap  = new Map<string, bigint>();
    for (const r of curDeposits)    tokenDepMap.set(r.tokenId, (tokenDepMap.get(r.tokenId) ?? 0n) + toBigInt(r.amount));
    for (const r of curWithdrawals) tokenWdMap.set(r.tokenId,  (tokenWdMap.get(r.tokenId)  ?? 0n) + toBigInt(r.amount));
    const logoMap = new Map<string, string>();
    for (const tc of allTokenConfigs) logoMap.set(`${tc.chainId}_${tc.tokenSymbol}`, tc.logoUrl ?? '');
    const sortByToken = (map: Map<string, bigint>) =>
      [...map.entries()]
        .sort(([, a], [, b]) => (a > b ? -1 : 1))
        .map(([tokenId, amount]) => ({
          tokenId,
          amount: amount.toString(),
          amountDisplay: toDisplay(amount),
          logoUrl: logoMap.get(tokenId) ?? '',
          chainLogoUrl: CHAIN_LOGO_MAP[tokenId.split('_')[0] ?? ''] ?? '',
        }));

    // ---- Channel breakdown (current period) ----
    const chanDepMap = new Map<string, bigint>();
    const chanWdMap  = new Map<string, bigint>();
    for (const r of curDeposits)    { const ch = depositChannel(r);    chanDepMap.set(ch, (chanDepMap.get(ch) ?? 0n) + toBigInt(r.amount)); }
    for (const r of curWithdrawals) { const ch = withdrawalChannel(r); chanWdMap.set(ch,  (chanWdMap.get(ch)  ?? 0n) + toBigInt(r.amount)); }
    const sortByChannel = (map: Map<string, bigint>) =>
      [...map.entries()]
        .sort(([, a], [, b]) => (a > b ? -1 : 1))
        .map(([channel, amount]) => ({ channel, amount: amount.toString(), amountDisplay: toDisplay(amount) }));

    return c.json({
      success: true,
      data: {
        period: {
          startTime,
          endTime,
          prevStartTime: prevStart,
          prevEndTime:   prevEnd,
          granularity:   gran,
        },
        periodSummary: {
          deposit: {
            total:                curDepTotal.toString(),
            totalDisplay:         toDisplay(curDepTotal),
            prevTotal:            prevDepTotal.toString(),
            prevTotalDisplay:     toDisplay(prevDepTotal),
            changePercent:        pctChange(curDepTotal, prevDepTotal),
            changeDirection:      changeDirection(curDepTotal, prevDepTotal),
            count:                curDeposits.length,
            prevCount:            prevDeposits.length,
            avgAmount:            curDepAvg.toString(),
            avgAmountDisplay:     toDisplay(curDepAvg),
            prevAvgAmount:        prevDepAvg.toString(),
            prevAvgAmountDisplay: toDisplay(prevDepAvg),
          },
          withdrawal: {
            total:                curWdTotal.toString(),
            totalDisplay:         toDisplay(curWdTotal),
            prevTotal:            prevWdTotal.toString(),
            prevTotalDisplay:     toDisplay(prevWdTotal),
            changePercent:        pctChange(curWdTotal, prevWdTotal),
            changeDirection:      changeDirection(curWdTotal, prevWdTotal),
            count:                curWithdrawals.length,
            prevCount:            prevWithdrawals.length,
            avgAmount:            curWdAvg.toString(),
            avgAmountDisplay:     toDisplay(curWdAvg),
            prevAvgAmount:        prevWdAvg.toString(),
            prevAvgAmountDisplay: toDisplay(prevWdAvg),
          },
          netDeposit: {
            total:            curNetDep.toString(),
            totalDisplay:     toDisplay(curNetDep),
            prevTotal:        prevNetDep.toString(),
            prevTotalDisplay: toDisplay(prevNetDep),
            changePercent:    pctChange(curNetDep < 0n ? 0n : curNetDep, prevNetDep < 0n ? 0n : prevNetDep),
            changeDirection:  changeDirection(curNetDep, prevNetDep),
          },
          subsidy: {
            total:            curSubsidyTotal.toString(),
            totalDisplay:     toDisplay(curSubsidyTotal),
            prevTotal:        prevSubsidyTotal.toString(),
            prevTotalDisplay: toDisplay(prevSubsidyTotal),
            changePercent:    pctChange(curSubsidyTotal, prevSubsidyTotal),
            changeDirection:  changeDirection(curSubsidyTotal, prevSubsidyTotal),
          },
          gasByChain,
        },
        platformKpi: {
          totalUserAvailableBalance:        totalUserAvailableMicro.toString(),
          totalUserAvailableBalanceDisplay: toDisplay(totalUserAvailableMicro),
        },
        timeSeries,
        tokenBreakdown: {
          deposit:    sortByToken(tokenDepMap),
          withdrawal: sortByToken(tokenWdMap),
        },
        channelBreakdown: {
          deposit:    sortByChannel(chanDepMap),
          withdrawal: sortByChannel(chanWdMap),
        },
      },
    });
  } catch (err: any) {
    console.error('[StatsOverview] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /swapBridge/orderList
 * 跨链和Swap交易明细统一列表
 *
 * Query params:
 *   linkedOrderId  — 关联出入金订单ID（depositId / withdrawalId 精确匹配）
 *   orderId        — 通道订单ID（精确）
 *   channel        — jupiter | lifi | raydium | debridge
 *   orderType      — deposit | withdrawal
 *   fromAddress    — 发起地址
 *   toAddress      — 接收地址
 *   txHash         — 发起源txHash
 *   fromChain      — 发起链网络
 *   fromToken      — 发起币种（前缀模糊）
 *   toChain        — 接收链网络
 *   toToken        — 接收币种（前缀模糊）
 *   status         — 订单状态（原始值）
 *   startTime      — 发起时间起（ms）
 *   endTime        — 发起时间止（ms）
 *   current        — 页码（默认1）
 *   pageSize       — 每页条数（默认20，最大100）
 */
tradePaymentRoutes.get('/swapBridge/orderList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const query = c.req.query();
    const {
      linkedOrderId,
      orderId,
      channel,
      orderType,
      fromAddress,
      toAddress,
      txHash,
      fromChain,
      fromToken,
      toChain,
      toToken,
      status,
      startTime,
      endTime,
      current  = '1',
      pageSize,
      size,
    } = query;

    const page  = Math.max(1, parseInt(current));
    const limit = Math.min(100, parseInt(pageSize ?? size ?? '20') || 20);

    const isBridgeOnly = channel === 'debridge';
    const isSwapOnly   = channel && channel !== 'debridge';

    // ---------- swapOrders ----------
    const swapConds: any[] = [];
    if (orderId)     swapConds.push(eq(swapOrders.orderId, orderId));
    if (isSwapOnly)  swapConds.push(eq(swapOrders.swapTool, channel));
    if (orderType)   swapConds.push(eq(swapOrders.type, orderType));
    if (fromAddress) swapConds.push(eq(swapOrders.sourceAddress, fromAddress));
    if (toAddress)   swapConds.push(eq(swapOrders.destinationAddress, toAddress));
    if (txHash)      swapConds.push(eq(swapOrders.sourceTxHash, txHash));
    if (fromChain)   swapConds.push(eq(swapOrders.sourceChain, fromChain));
    if (fromToken)   swapConds.push(like(swapOrders.sourceToken, `${fromToken}%`));
    if (toChain)     swapConds.push(eq(swapOrders.destinationChain, toChain));
    if (toToken)     swapConds.push(like(swapOrders.destinationToken, `${toToken}%`));
    if (status)      swapConds.push(eq(swapOrders.status, status));
    if (startTime)   swapConds.push(gte(swapOrders.createdAt, new Date(parseInt(startTime))));
    if (endTime)     swapConds.push(lte(swapOrders.createdAt, new Date(parseInt(endTime))));
    if (linkedOrderId) {
      swapConds.push(or(
        eq(swapOrders.depositId,   linkedOrderId),
        eq(swapOrders.withdrawalId, linkedOrderId),
      ));
    }

    // ---------- bridgeOrders ----------
    const bridgeConds: any[] = [];
    if (orderId) bridgeConds.push(eq(bridgeOrders.orderId, orderId));
    if (orderType) {
      const bType = orderType === 'deposit' ? 'consolidation' : 'withdrawal';
      bridgeConds.push(eq(bridgeOrders.type, bType));
    }
    if (fromAddress) bridgeConds.push(eq(bridgeOrders.sourceAddress, fromAddress));
    if (toAddress)   bridgeConds.push(eq(bridgeOrders.destinationAddress, toAddress));
    if (txHash)      bridgeConds.push(eq(bridgeOrders.txHash, txHash));
    if (fromChain)   bridgeConds.push(eq(bridgeOrders.sourceChain, fromChain));
    if (fromToken)   bridgeConds.push(like(bridgeOrders.sourceToken, `${fromToken}%`));
    if (toChain)     bridgeConds.push(eq(bridgeOrders.destinationChain, toChain));
    if (toToken)     bridgeConds.push(like(bridgeOrders.destinationToken, `${toToken}%`));
    if (status)      bridgeConds.push(eq(bridgeOrders.status, status));
    if (startTime)   bridgeConds.push(gte(bridgeOrders.createdAt, new Date(parseInt(startTime))));
    if (endTime)     bridgeConds.push(lte(bridgeOrders.createdAt, new Date(parseInt(endTime))));
    if (linkedOrderId) {
      bridgeConds.push(or(
        eq(bridgeOrders.coboDepositId,   linkedOrderId),
        eq(bridgeOrders.coboWithdrawalId, linkedOrderId),
      ));
    }

    // Run queries (skip table if channel filter excludes it)
    const [swapRows, bridgeRows] = await Promise.all([
      isBridgeOnly ? Promise.resolve([]) :
        db.select().from(swapOrders)
          .where(swapConds.length ? and(...swapConds) : undefined)
          .orderBy(desc(swapOrders.createdAt))
          .all(),
      isSwapOnly ? Promise.resolve([]) :
        db.select().from(bridgeOrders)
          .where(bridgeConds.length ? and(...bridgeConds) : undefined)
          .orderBy(desc(bridgeOrders.createdAt))
          .all(),
    ]);

    // Status UI mapping
    const mapSwapUiStatus = (s: string) => {
      switch (s) {
        case 'pending_signature': return '待签名';
        case 'signed':            return '签名完成待交易';
        case 'submitted':         return '签名完成待交易';
        case 'completed':         return '交易成功';
        case 'failed':            return '交易失败';
        case 'cancelled':         return '取消交易';
        default:                  return s;
      }
    };
    const mapBridgeUiStatus = (s: string) => {
      switch (s) {
        case 'pending':   return '待处理';
        case 'fulfilled': return '交易成功';
        case 'failed':    return '交易失败';
        default:          return s;
      }
    };

    // Normalise to unified shape
    const swapMapped = swapRows.map(s => ({
      kind:             'swap' as const,
      linkedOrderId:    s.depositId ?? s.withdrawalId ?? null,
      orderId:          s.orderId,
      channel:          s.swapTool ?? 'swap',
      orderType:        s.type,           // deposit | withdrawal
      sourceTxHash:     s.sourceTxHash ?? null,
      txHash:           s.txHash ?? null,
      fromAddress:      s.sourceAddress ?? null,
      fromChain:        s.sourceChain,
      fromToken:        s.sourceToken,
      fromAmount:       s.sourceAmount,
      toAddress:        s.destinationAddress,
      toChain:          s.destinationChain,
      toToken:          s.destinationToken,
      arrivedAmount:    s.actualAmount ?? null,
      protocolFee:      s.protocolFee ?? null,
      protocolFeeToken: s.sourceToken ?? null,
      gasFee:           s.gasFee ?? null,
      gasFeeToken:      s.sourceToken ?? null,
      slippage:         s.slippage ? `${s.slippage}%` : null,
      status:           s.status,
      uiStatus:         mapSwapUiStatus(s.status),
      createdAt:        s.createdAt.getTime(),
      updatedAt:        s.updatedAt.getTime(),
      completedAt:      s.completedAt?.getTime() ?? null,
    }));

    const bridgeMapped = bridgeRows.map(b => ({
      kind:             'bridge' as const,
      linkedOrderId:    b.coboDepositId ?? b.coboWithdrawalId ?? null,
      orderId:          b.orderId,
      channel:          'deBridge',
      orderType:        b.type === 'consolidation' ? 'deposit' : 'withdrawal',
      sourceTxHash:     b.txHash ?? null,  // bridge source-chain tx
      txHash:           b.fulfillTxHash ?? null,
      fromAddress:      b.sourceAddress ?? null,
      fromChain:        b.sourceChain,
      fromToken:        b.sourceToken,
      fromAmount:       b.sourceAmount,
      toAddress:        b.destinationAddress,
      toChain:          b.destinationChain,
      toToken:          b.destinationToken,
      arrivedAmount:    b.actualAmount ?? null,
      protocolFee:      null,
      protocolFeeToken: null,
      gasFee:           null,
      gasFeeToken:      null,
      slippage:         null,
      status:           b.status,
      uiStatus:         mapBridgeUiStatus(b.status),
      createdAt:        b.createdAt.getTime(),
      updatedAt:        b.updatedAt.getTime(),
      completedAt:      b.completedAt?.getTime() ?? null,
    }));

    // Merge & sort by createdAt desc, then paginate
    const all     = [...swapMapped, ...bridgeMapped].sort((a, b) => b.createdAt - a.createdAt);
    const total   = all.length;
    const records = all.slice((page - 1) * limit, page * limit);

    return c.json({
      success: true,
      data: {
        records,
        total,
        current: page,
        pageSize: limit,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (err: any) {
    console.error('[swapBridge/orderList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /tokenConfig/list
 * 币种配置列表
 * Query: chainId, keyword (币种名称或合约地址模糊搜索)
 */
tradePaymentRoutes.get('/tokenConfig/list', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const { chainId, keyword } = c.req.query();

    const conds: any[] = [];
    if (chainId) conds.push(eq(tokenConfigs.chainId, chainId));
    if (keyword) {
      conds.push(or(
        likeOrExact(tokenConfigs.tokenSymbol,    keyword),
        likeOrExact(tokenConfigs.contractAddress, keyword),
      ));
    }

    const rows = await db.select().from(tokenConfigs)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(tokenConfigs.chainId), asc(tokenConfigs.tokenSymbol))
      .all();

    return c.json({ success: true, data: rows });
  } catch (err: any) {
    console.error('[tokenConfig/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /tokenConfig/detail
 * 单条币种配置详情（编辑表单回显）
 * Query: id（必填）
 */
tradePaymentRoutes.get('/tokenConfig/detail', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const { id } = c.req.query();
    if (!id) return c.json({ error: 'id is required' }, 400);

    const [row] = await db.select().from(tokenConfigs)
      .where(eq(tokenConfigs.id, Number(id)))
      .limit(1)
      .all();

    if (!row) return c.json({ error: 'record not found' }, 404);
    return c.json({ success: true, data: row });
  } catch (err: any) {
    console.error('[tokenConfig/detail] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /tokenConfig/save
 * 新增币种配置
 */
tradePaymentRoutes.post('/tokenConfig/save', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json();
    const now = new Date();
    const {
      chainId, tokenSymbol, contractAddress,
      contractDecimals = 18, displayDecimals = 4,
      minDepositAmount = '0', minWithdrawalAmount = '0', maxWithdrawalAmount = '0',
      withdrawalFeeRate = '0', withdrawalServiceFeeRate = '0',
      withdrawalEnabled = true, depositEnabled = true,
    } = body;
    if (!chainId || !tokenSymbol) {
      return c.json({ error: 'chainId and tokenSymbol are required' }, 400);
    }
    const [row] = await db.insert(tokenConfigs).values({
      chainId, tokenSymbol, contractAddress: contractAddress ?? null,
      contractDecimals: Number(contractDecimals),
      displayDecimals:  Number(displayDecimals),
      minDepositAmount:    String(minDepositAmount),
      minWithdrawalAmount: String(minWithdrawalAmount),
      maxWithdrawalAmount: String(maxWithdrawalAmount),
      withdrawalFeeRate:   String(withdrawalFeeRate),
      withdrawalServiceFeeRate: String(withdrawalServiceFeeRate),
      withdrawalEnabled: Boolean(withdrawalEnabled),
      depositEnabled:    Boolean(depositEnabled),
      createdAt: now, updatedAt: now,
    }).returning();
    return c.json({ success: true, data: row });
  } catch (err: any) {
    console.error('[tokenConfig/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /tokenConfig/update
 * 更新币种配置（必须传 id）
 */
tradePaymentRoutes.post('/tokenConfig/update', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json();
    const { id, ...rest } = body;
    if (!id) return c.json({ error: 'id is required' }, 400);

    const updateData: Record<string, any> = { updatedAt: new Date() };
    const allowed = [
      'contractAddress', 'contractDecimals', 'displayDecimals',
      'minDepositAmount', 'minWithdrawalAmount', 'maxWithdrawalAmount',
      'withdrawalFeeRate', 'withdrawalServiceFeeRate', 'withdrawalEnabled', 'depositEnabled',
    ];
    for (const key of allowed) {
      if (rest[key] !== undefined) updateData[key] = rest[key];
    }

    const [updated] = await db.update(tokenConfigs)
      .set(updateData)
      .where(eq(tokenConfigs.id, Number(id)))
      .returning();

    if (!updated) return c.json({ error: 'record not found' }, 404);
    return c.json({ success: true, data: updated });
  } catch (err: any) {
    console.error('[tokenConfig/update] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /tokenConfig/updateStatus
 * 开关入金/出金状态
 * Body: { id, type: 'deposit'|'withdrawal', enabled: boolean }
 */
tradePaymentRoutes.post('/tokenConfig/updateStatus', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const { id, type, enabled } = await c.req.json();
    if (!id || !type) return c.json({ error: 'id and type are required' }, 400);
    if (type !== 'deposit' && type !== 'withdrawal') {
      return c.json({ error: 'type must be deposit or withdrawal' }, 400);
    }

    const field = type === 'deposit' ? { depositEnabled: Boolean(enabled) } : { withdrawalEnabled: Boolean(enabled) };
    const [updated] = await db.update(tokenConfigs)
      .set({ ...field, updatedAt: new Date() })
      .where(eq(tokenConfigs.id, Number(id)))
      .returning();

    if (!updated) return c.json({ error: 'record not found' }, 404);
    return c.json({ success: true, data: updated });
  } catch (err: any) {
    console.error('[tokenConfig/updateStatus] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 热钱包监控
// ================================================================

/**
 * GET /hotWalletMonitor/list
 * 按链分组的监听币种实时余额+状态（正常/超低/超高）
 */
tradePaymentRoutes.get('/hotWalletMonitor/list', async (c) => {
  try {
    const data = await listHotWalletMonitor(c.env);
    return c.json({ success: true, data });
  } catch (err: any) {
    console.error('[hotWalletMonitor/list] error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /hotWalletMonitor/addToken
 * 添加监听币种（幂等：(chainId, walletAddress, token) 已存在则更新 label/阈值）。
 * 同一条链可反复调用此接口添加多个不同用途的钱包（如 SOL 上的 MUSD 管理钱包和出金热钱包
 * 是两个不同的 walletAddress，各自独立成组，不会互相覆盖）。
 * Body: { label?, chainId, token, walletAddress, lowThreshold?, highThreshold? }
 */
tradePaymentRoutes.post('/hotWalletMonitor/addToken', async (c) => {
  try {
    const body = await c.req.json();
    const { label, chainId, token, walletAddress, lowThreshold, highThreshold } = body;
    if (!chainId || !token || !walletAddress) {
      return c.json({ success: false, error: 'chainId, token and walletAddress are required' }, 400);
    }
    await addHotWalletWatch(c.env, { label, chainId, token, walletAddress, lowThreshold, highThreshold });
    return c.json({ success: true });
  } catch (err: any) {
    console.error('[hotWalletMonitor/addToken] error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /hotWalletMonitor/setAlert
 * 设置某监听币种的超低/超高预警阈值（该钱包须已通过 addToken 添加）
 * Body: { chainId, walletAddress, token, lowThreshold?, highThreshold? }（传 null 表示取消该方向监控）
 */
tradePaymentRoutes.post('/hotWalletMonitor/setAlert', async (c) => {
  try {
    const body = await c.req.json();
    const { chainId, walletAddress, token, lowThreshold, highThreshold } = body;
    if (!chainId || !walletAddress || !token) {
      return c.json({ success: false, error: 'chainId, walletAddress and token are required' }, 400);
    }

    const ok = await setHotWalletAlert(c.env, { chainId, walletAddress, token, lowThreshold, highThreshold });
    if (!ok) return c.json({ success: false, error: 'watch not found, call addToken first' }, 404);
    return c.json({ success: true });
  } catch (err: any) {
    console.error('[hotWalletMonitor/setAlert] error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /hotWalletMonitor/removeToken
 * 移除监听币种
 * Body: { chainId, walletAddress, token }
 */
tradePaymentRoutes.post('/hotWalletMonitor/removeToken', async (c) => {
  try {
    const { chainId, walletAddress, token } = await c.req.json();
    if (!chainId || !walletAddress || !token) {
      return c.json({ success: false, error: 'chainId, walletAddress and token are required' }, 400);
    }
    const ok = await removeHotWalletWatch(c.env, chainId, walletAddress, token);
    if (!ok) return c.json({ success: false, error: 'watch not found' }, 404);
    return c.json({ success: true });
  } catch (err: any) {
    console.error('[hotWalletMonitor/removeToken] error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /hotWalletMonitor/migrateLegacy
 * 一次性迁移：把 cron/wallet-monitor.ts 里写死的监控项（Gas 水龙头 / LB-LD 归集金库 /
 * 出金热钱包(L1) / MUSD 四钱包）友好命名后灌入 hot_wallet_watch，统一走本套动态配置管理。
 * 幂等，可重复调用（按 chainId+walletAddress+token upsert，不会产生重复行）。
 * 无参数。
 */
tradePaymentRoutes.post('/hotWalletMonitor/migrateLegacy', async (c) => {
  try {
    const result = await migrateLegacyMonitors(c.env);
    return c.json({ success: true, data: result });
  } catch (err: any) {
    console.error('[hotWalletMonitor/migrateLegacy] error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

// ================================================================
// 资产管理 - 资产健康监控
// ================================================================

/**
 * GET /assets/healthMonitor
 * 资产健康监控仪表盘
 *
 * 返回字段：
 *   lpNetAssets            — LP池净资产（已完成入金 - 已完成出金）
 *   riskExposure           — 当前风险敞口（待处理 bridge/swap 金额）
 *   riskCoverageRate       — 风险覆盖率 = lpNetAssets / riskExposure * 100%
 *   riskStatus             — safe | warning | danger
 *   onchainAssetTotal      — 链上资产总额（已完成入金量）
 *   lpOnchainAssetTotal    — LP池链上资产总额（已达目标链）
 *   userOnchainAssetTotal  — 用户链上资产总额（用户余额表 balance 夸和）
 *   userTotalAssets        — 用户链上总资产（含冻结）
 *   tradeAccountAssets     — 交易账户剩余总资产
 *   userPositionLockedMargin — 用户持仓锁定保证金（frozenBalance 夸和）
 *   userAssetDifference    — 用户资产差额（余额表 vs 净入资）
 *   hotWalletAssets        — 热钱包资产（近 30 日已完成入金 - 已完成出金）
 *   coldWalletAssets       — 冷钱包资产（全局净资产 - 热钱包资产）
 *   withdrawal24h          — 24小时已提现金额
 *   pendingWithdrawalAmount — 待处理提现数额
 *   deposit24h             — 24小时已入金金额
 *   pendingBridgeAmount    — 待跨链等待金额
 *   pendingSwapAmount      — 待 Swap 金额
 *   updatedAt              — 数据计算时间
 */
tradePaymentRoutes.get('/assets/healthMonitor', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const now = Date.now();
  const ts24hAgo = now - 24 * 60 * 60 * 1000;
  const ts30dAgo = now - 30 * 24 * 60 * 60 * 1000;

  try {
    // 并行执行其予查询
    const [
      userBalanceRows,
      completedDepositsTotal,
      completedWithdrawalsTotal,
      deposit24hRows,
      withdrawal24hRows,
      pendingWithdrawalRows,
      pendingBridgeRows,
      pendingSwapRows,
      hotDeposit30d,
      hotWithdrawal30d,
      musdMintedRows,
      musdBurnedRows,
      musdPendingMintRows,
      musdPendingBurnRows,
      musdHolderCountRows,
    ] = await Promise.all([      // 1. 用户余额表汇总
      db.select({
        totalBalance:  sql<string>`CAST(SUM(CAST(balance AS REAL)) AS TEXT)`,
        totalFrozen:   sql<string>`CAST(SUM(CAST(frozen_balance AS REAL)) AS TEXT)`,
      }).from(userBalances).all(),

      // 2. 全量已完成入金总金额
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
      }).from(chainDeposits)
        .where(eq(chainDeposits.status, 'completed'))
        .all(),

      // 3. 全量已完成出金总金额
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
      }).from(withdrawals)
        .where(eq(withdrawals.status, 'completed'))
        .all(),

      // 4. 24h 已完成入金
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
      }).from(chainDeposits)
        .where(and(
          eq(chainDeposits.status, 'completed'),
          gte(chainDeposits.completedAt, new Date(ts24hAgo))
        ))
        .all(),

      // 5. 24h 已完成出金
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
      }).from(withdrawals)
        .where(and(
          eq(withdrawals.status, 'completed'),
          gte(withdrawals.completedAt, new Date(ts24hAgo))
        ))
        .all(),

      // 6. 待处理出金（pending / submitted / processing）
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
        count: sql<number>`COUNT(*)`,
      }).from(withdrawals)
        .where(inArray(withdrawals.status, ['pending', 'submitted', 'processing']))
        .all(),

      // 7. 待 Bridge 汇总
      db.select({
        total: sql<string>`CAST(SUM(CAST(pending_amount AS REAL)) AS TEXT)`,
        count: sql<number>`SUM(pending_count)`,
      }).from(pendingBridgeSummary).all(),

      // 8. 待 Swap 汇总
      db.select({
        total: sql<string>`CAST(SUM(CAST(pending_amount AS REAL)) AS TEXT)`,
        count: sql<number>`SUM(pending_count)`,
      }).from(pendingSwapSummary).all(),

      // 9. 近 30d 热钱包入金
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
      }).from(chainDeposits)
        .where(and(
          eq(chainDeposits.status, 'completed'),
          gte(chainDeposits.completedAt, new Date(ts30dAgo))
        ))
        .all(),

      // 10. 近 30d 热钱包出金
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
      }).from(withdrawals)
        .where(and(
          eq(withdrawals.status, 'completed'),
          gte(withdrawals.completedAt, new Date(ts30dAgo))
        ))
        .all(),

      // 11. MUSD 累计已发放（confirmed mint）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(musdTasks)
        .where(and(eq(musdTasks.type, 'mint'), eq(musdTasks.status, 'confirmed')))
        .all(),

      // 12. MUSD 累计已回收（confirmed burn）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(musdTasks)
        .where(and(eq(musdTasks.type, 'burn'), eq(musdTasks.status, 'confirmed')))
        .all(),

      // 13. MUSD 待发放（pending mint）
      db.select({
        total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        latestUpdatedAt: sql<number>`MAX(updated_at)`,
      }).from(musdTasks)
        .where(and(
          eq(musdTasks.type, 'mint'),
          inArray(musdTasks.status, ['pending_packing', 'packing_success', 'on_chain_confirming'])
        ))
        .all(),

      // 14. MUSD 待回收（pending burn）
      db.select({
        total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        latestUpdatedAt: sql<number>`MAX(updated_at)`,
      }).from(musdTasks)
        .where(and(
          eq(musdTasks.type, 'burn'),
          inArray(musdTasks.status, ['pending_packing', 'packing_success', 'on_chain_confirming'])
        ))
        .all(),

      // 15. MUSD 持有用户数（曾经收到 mint 且 confirmed 的不重复用户）
      db.select({ count: sql<number>`COUNT(DISTINCT user_id)` })
        .from(musdTasks)
        .where(and(eq(musdTasks.type, 'mint'), eq(musdTasks.status, 'confirmed')))
        .all(),
    ]);

    // 计算派生指标
    const toNum = (v: string | null | undefined) => parseFloat(v ?? '0') || 0;
    const fmt   = (n: number) => n.toFixed(4);

    const totalBalance  = toNum(userBalanceRows[0]?.totalBalance);
    const totalFrozen   = toNum(userBalanceRows[0]?.totalFrozen);
    const completedDep  = toNum(completedDepositsTotal[0]?.total);
    const completedWd   = toNum(completedWithdrawalsTotal[0]?.total);
    const dep24h        = toNum(deposit24hRows[0]?.total);
    const wd24h         = toNum(withdrawal24hRows[0]?.total);
    const pendingWdAmt  = toNum(pendingWithdrawalRows[0]?.total);
    const pendingWdCnt  = Number(pendingWithdrawalRows[0]?.count ?? 0);
    const bridgeAmt     = toNum(pendingBridgeRows[0]?.total);
    const bridgeCnt     = Number(pendingBridgeRows[0]?.count  ?? 0);
    const swapAmt       = toNum(pendingSwapRows[0]?.total);
    const swapCnt       = Number(pendingSwapRows[0]?.count   ?? 0);
    const hotDep30d     = toNum(hotDeposit30d[0]?.total);
    const hotWd30d      = toNum(hotWithdrawal30d[0]?.total);

    const musdTotalMinted    = toNum(musdMintedRows[0]?.total) / 1e6;
    const musdTotalBurned    = toNum(musdBurnedRows[0]?.total) / 1e6;
    const musdCirculation    = Math.max(0, musdTotalMinted - musdTotalBurned);
    const musdPendingMint    = toNum(musdPendingMintRows[0]?.total) / 1e6;
    const musdPendingBurn    = toNum(musdPendingBurnRows[0]?.total) / 1e6;
    const musdPendingMintUpdatedAt = musdPendingMintRows[0]?.latestUpdatedAt ?? null;
    const musdPendingBurnUpdatedAt = musdPendingBurnRows[0]?.latestUpdatedAt ?? null;
    const musdHolderCount    = Number(musdHolderCountRows[0]?.count ?? 0);

    // LP池净资产 = 全量已完成入金 - 已完成出金
    const lpNetAssets = completedDep - completedWd;

    // 当前风险敞口 = 待跨链 + 待 Swap + 待处理出金
    const riskExposure = bridgeAmt + swapAmt + pendingWdAmt;

    // 风险覆盖率
    const riskCoverageRate = riskExposure > 0
      ? (lpNetAssets / riskExposure) * 100
      : Infinity;
    const riskStatus = riskCoverageRate === Infinity
      ? 'safe'
      : riskCoverageRate >= 200 ? 'safe'
      : riskCoverageRate >= 120 ? 'warning'
      : 'danger';

    // 热钱包资产 = 近 30d 净入资
    const hotWalletAssets  = Math.max(0, hotDep30d - hotWd30d);
    // 冷钱包资产 = 全局净资产 - 热钱包
    const coldWalletAssets = Math.max(0, lpNetAssets - hotWalletAssets);
    // 热钱包安全率 = 热钱包资产 / 待处理出金 * 100%（待处理出金为0时为N/A）
    const hotWalletSafetyRate = pendingWdAmt > 0
      ? Math.min(9999, (hotWalletAssets / pendingWdAmt) * 100)
      : null;
    const hotWalletSafetyStatus = hotWalletSafetyRate === null ? 'safe'
      : hotWalletSafetyRate >= 200 ? 'safe'
      : hotWalletSafetyRate >= 120 ? 'warning'
      : 'danger';

    // 用户资产差额 = 用户余额表 balance 和 - 已完成入金 + 已完成出金
    const userAssetDifference = totalBalance - (completedDep - completedWd);

    return c.json({
      success: true,
      data: {
        // LP池和风险
        lpNetAssets:              fmt(lpNetAssets),
        lpNetAssetsChange24h:     fmt(dep24h - wd24h),
        riskExposure:             fmt(riskExposure),
        riskCoverageRate:         riskCoverageRate === Infinity ? 'N/A' : fmt(riskCoverageRate) + '%',
        riskStatus,

        // 链上资产
        onchainAssetTotal:        fmt(completedDep),
        onchainAssetChange24h:    fmt(dep24h),
        lpOnchainAssetTotal:      fmt(Math.max(0, lpNetAssets)),
        lpOnchainAssetChange24h:  fmt(dep24h - wd24h),
        userOnchainAssetTotal:    fmt(totalBalance),
        userOnchainAssetChange24h: fmt(dep24h),

        // 用户资产
        userTotalAssets:          fmt(totalBalance + totalFrozen),
        tradeAccountAssets:       fmt(totalBalance),      // 全部为交易账户资产
        userPositionLockedMargin: fmt(totalFrozen),
        userAssetDifference:      fmt(userAssetDifference),

        // 热冷钱包
        hotWalletAssets:          fmt(hotWalletAssets),
        coldWalletAssets:         fmt(coldWalletAssets),
        hotWalletSafetyRate:      hotWalletSafetyRate !== null ? fmt(hotWalletSafetyRate) + '%' : 'N/A',
        hotWalletSafetyStatus,

        // 已归集 / 待归集 USDC
        collectedUsdc:            fmt(completedDep),
        collectedUsdcChange24h:   fmt(dep24h),
        pendingCollectionUsdc:    fmt(bridgeAmt + swapAmt),
        pendingCollectionUsdcChange24h: '0.0000',

        // MUSD 指标
        musdCirculation:          fmt(musdCirculation),
        musdTotalMinted:          fmt(musdTotalMinted),
        musdTotalBurned:          fmt(musdTotalBurned),
        musdPendingMint:          fmt(musdPendingMint),
        musdPendingMintUpdatedAt,
        musdPendingBurn:          fmt(musdPendingBurn),
        musdPendingBurnUpdatedAt,
        musdHolderCount,

        // 24h 提现
        withdrawal24h:            fmt(wd24h),
        pendingWithdrawalAmount:  fmt(pendingWdAmt),
        pendingWithdrawalCount:   pendingWdCnt,
        pendingWithdrawalUpdatedAt: new Date(now).toISOString(),
        deposit24h:               fmt(dep24h),

        // 待处理跨链/Swap
        pendingBridgeAmount:      fmt(bridgeAmt),
        pendingBridgeCount:       bridgeCnt,
        pendingSwapAmount:        fmt(swapAmt),
        pendingSwapCount:         swapCnt,

        updatedAt: new Date(now).toISOString(),
      },
    });
  } catch (err: any) {
    console.error('[assets/healthMonitor] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /assets/stat
 * V4.4 资产统计总账：真实 U 储备、用户待归集资产、MUSD 用户负债与覆盖率。
 *
 * 该接口只使用真实数据源：Safeheron 账户余额、用户充值地址链上余额和 Solana
 * MUSD 持有人枚举。渠道后台余额目前没有 D1/上游适配器，因此不会用原型 Mock 数字
 * 填充，响应中会明确标记 dataSources.channelBackend.available=false。
 */
/** V4.4 资产统计：Safeheron 真实 U 钱包（归集/出金热钱包）实时余额。
 * 供 /assets/stat 与 /assets/stat/export?type=wallets（钱包资产明细 CSV）共用同一口径。 */
async function fetchAssetStatWalletRecords(env: Env) {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const walletRows = await db.select().from(platformWallets)
    .where(and(
      eq(platformWallets.status, 'active'),
      inArray(platformWallets.type, ['sol_collect', 'withdraw_hot']),
    ))
    .orderBy(asc(platformWallets.type), asc(platformWallets.weightOrder))
    .all();

  const walletService = createWalletService(env);
  const stableBalances = await Promise.all(walletRows.map(async (wallet) => {
    try {
      if (!wallet.safeheronWalletId && !wallet.walletId) {
        return { wallet, balances: [], error: 'Safeheron walletId missing' };
      }
      const balances = await walletService.getBalances(wallet.safeheronWalletId ?? wallet.walletId);
      return {
        wallet,
        balances: balances
          .filter((balance) => /(?:^|_)(USDC|USDT)$/i.test(balance.coin))
          .map((balance) => {
            const [chainId, ...tokenParts] = balance.coin.split('_');
            return {
              chainId: chainId ?? balance.coin,
              token: tokenParts.join('_') || balance.coin,
              balance: Number.parseFloat(balance.availableBalance ?? balance.balance ?? '0') || 0,
              source: 'safeheron' as const,
            };
          }),
        error: null,
      };
    } catch (error: any) {
      console.error(`[assets/stat] Safeheron balance query failed: ${wallet.type}`, error);
      return { wallet, balances: [], error: error?.message ?? 'Safeheron balance query failed' };
    }
  }));

  const walletRecords = stableBalances.map(({ wallet, balances, error }) => ({
    group: wallet.type === 'sol_collect' ? 'collection' : 'withdrawal',
    groupName: wallet.type === 'sol_collect' ? '归集钱包' : '出金钱包',
    walletId: wallet.walletId,
    walletCode: assetWalletCode(wallet.type, wallet.weightOrder),
    walletName: wallet.walletName,
    note: wallet.walletPurpose ?? null,
    custody: 'Safeheron MPC',
    address: wallet.address,
    balances,
    totalUsd: balances.reduce((sum, item) => sum + item.balance, 0),
    error,
  }));
  return { walletRows, walletRecords };
}

tradePaymentRoutes.get('/assets/stat', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const pendingCollectionAlertThreshold = resolvePendingCollectionAlertThresholdUsd(
      c.env.PENDING_COLLECTION_ALERT_THRESHOLD_USD,
    );
    const now = Date.now();
    const { walletRows, walletRecords } = await fetchAssetStatWalletRecords(c.env);

    const pendingRows = await db.select({
      userId: userDepositAddresses.userId,
      chainId: userDepositAddresses.chainId,
      address: userDepositAddresses.address,
    }).from(userDepositAddresses)
      .where(eq(userDepositAddresses.status, 'active'))
      .all();
    const uniqueAddresses = new Map<string, { userId: string; chainId: string; address: string }>();
    for (const row of pendingRows) {
      const key = `${row.chainId}:${row.address}`;
      if (!uniqueAddresses.has(key)) uniqueAddresses.set(key, row);
    }

    const pendingItems = [...uniqueAddresses.values()].flatMap((row) => {
      const combos = row.chainId === 'SOL'
        ? ['SOL_USDC', 'SOL_USDT']
        : row.chainId === 'ETH'
          ? ['ETH_USDC', 'ETH_USDT', 'BSC_USDC', 'BSC_USDT']
          : row.chainId === 'TRON'
            ? ['TRON_USDT']
            : [];
      return combos.map((tokenId) => ({ chainId: tokenId.split('_')[0]!, tokenId, address: row.address }));
    });
    const { fetchOnChainBalances, balanceKey } = await import('../services/onchain-balance');
    const pendingOnchain = await fetchOnChainBalances(c.env, pendingItems);
    const pendingByAsset = new Map<string, { chainId: string; token: string; amount: number; addressCount: number }>();
    const pendingAddressKeys = new Set<string>();
    for (const item of pendingItems) {
      const amount = Number.parseFloat(pendingOnchain.get(balanceKey(item)) ?? '0') || 0;
      if (amount <= 0) continue;
      pendingAddressKeys.add(item.address);
      const token = item.tokenId.split('_').slice(1).join('_');
      const key = `${item.chainId}:${token}`;
      const current = pendingByAsset.get(key) ?? { chainId: item.chainId, token, amount: 0, addressCount: 0 };
      current.amount += amount;
      current.addressCount += 1;
      pendingByAsset.set(key, current);
    }
    const pendingCollection = [...pendingByAsset.values()];

    const musdHolders = await fetchAllMusdOnchainHolders(c.env, db);
    const configuredAssetMusdWallets = await db.select({ address: platformWallets.address })
      .from(platformWallets)
      .where(inArray(platformWallets.type, ['musd_manager', 'musd_ld', 'musd_agent', 'musd_activity']))
      .all();
    const platformAddresses = new Set([
      ...configuredAssetMusdWallets.map((wallet) => wallet.address),
      ...(c.env.MUSD_TREASURY_WALLET_ADDRESS ? [c.env.MUSD_TREASURY_WALLET_ADDRESS] : []),
      ...MUSD_WALLETS.map((wallet) => wallet.address),
      ...MUSD_INTERNAL_ADDRESSES,
    ]);
    const unattributedMusdHolders = musdHolders.filter((holder) => !platformAddresses.has(holder.address) && holder.userId == null);
    const userMusdHolders = musdHolders.filter((holder) => !platformAddresses.has(holder.address) && holder.userId != null);
    const userMusdLiability = userMusdHolders.reduce((sum, holder) => sum + holder.balance, 0);
    const reserveUsd = walletRecords.reduce((sum, wallet) => sum + wallet.totalUsd, 0);
    const pendingUsd = pendingCollection.reduce((sum, asset) => sum + asset.amount, 0);
    const coverageRate = userMusdLiability > 0 ? (reserveUsd / userMusdLiability) * 100 : null;
    const snapshotDate = new Date(now).toISOString().slice(0, 10);
    await db.insert(assetDailySnapshots).values({
      snapshotDate,
      realUReserve: reserveUsd.toFixed(4),
      pendingCollection: pendingUsd.toFixed(4),
      userMusdLiability: userMusdLiability.toFixed(4),
      reserveCoverageRate: coverageRate == null ? null : coverageRate.toFixed(2),
      createdAt: now,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: assetDailySnapshots.snapshotDate,
      set: {
        realUReserve: reserveUsd.toFixed(4),
        pendingCollection: pendingUsd.toFixed(4),
        userMusdLiability: userMusdLiability.toFixed(4),
        reserveCoverageRate: coverageRate == null ? null : coverageRate.toFixed(2),
        updatedAt: now,
      },
    }).catch((error: any) => console.error('[assets/stat] snapshot write failed:', error));
    const trendRows = await db.select().from(assetDailySnapshots)
      .orderBy(desc(assetDailySnapshots.snapshotDate)).limit(14).all();
    const runningTaskRow = await db.select({ total: sql<number>`COUNT(*)` }).from(collectionTasks)
      .where(inArray(collectionTasks.status, ['pending', 'running'])).get();
    const reserveBreakdown = {
      collection: walletRecords
        .filter((wallet) => wallet.group === 'collection')
        .reduce((sum, wallet) => sum + wallet.totalUsd, 0).toFixed(4),
      withdrawalHot: walletRecords
        .filter((wallet) => wallet.group === 'withdrawal')
        .reduce((sum, wallet) => sum + wallet.totalUsd, 0).toFixed(4),
      channelBackend: '0.0000',
    };

    const distribution = [
      ...walletRecords.flatMap((wallet) => wallet.balances.map((balance) => ({
        category: 'real_u_reserve',
        chainId: balance.chainId,
        token: balance.token,
        amountUsd: balance.balance,
        source: balance.source,
      }))),
      ...pendingCollection.map((asset) => ({
        category: 'pending_collection',
        chainId: asset.chainId,
        token: asset.token,
        amountUsd: asset.amount,
        source: 'onchain',
      })),
      {
        category: 'user_musd_liability',
        chainId: 'SOL',
        token: 'MUSD',
        amountUsd: userMusdLiability,
        source: 'onchain',
      },
    ];

    return c.json({
      success: true,
      data: {
        summary: {
          realUReserve: reserveUsd.toFixed(4),
          realUReserveBreakdown: reserveBreakdown,
          userMusdLiability: userMusdLiability.toFixed(4),
          pendingCollection: pendingUsd.toFixed(4),
          reserveCoverageRate: coverageRate == null ? null : `${coverageRate.toFixed(2)}%`,
          assetTotal: (reserveUsd + pendingUsd + userMusdLiability).toFixed(4),
          runningTaskCount: Number(runningTaskRow?.total ?? 0),
          pendingCollectionAlertThreshold: pendingCollectionAlertThreshold.value,
          pendingCollectionAlertThresholdSource: pendingCollectionAlertThreshold.source,
        },
        wallets: walletRecords.map((wallet) => ({
          ...wallet,
          balances: wallet.balances.map((balance) => ({ ...balance, balance: balance.balance.toFixed(8) })),
          totalUsd: wallet.totalUsd.toFixed(4),
        })),
        pendingCollection: {
          total: pendingUsd.toFixed(4),
          addressCount: pendingAddressKeys.size,
          assets: pendingCollection.map((asset) => ({ ...asset, amount: asset.amount.toFixed(4) })),
        },
        musd: {
          userLiability: userMusdLiability.toFixed(4),
          holderCount: userMusdHolders.length,
          unattributedHolderCount: unattributedMusdHolders.length,
        },
        distribution: distribution.map((asset) => ({ ...asset, amountUsd: asset.amountUsd.toFixed(4) })),
        trend: {
          available: trendRows.length > 0,
          days: 14,
          records: trendRows.reverse().map((row) => ({
            date: row.snapshotDate,
            realUReserve: row.realUReserve,
            pendingCollection: row.pendingCollection,
            userMusdLiability: row.userMusdLiability,
            reserveCoverageRate: row.reserveCoverageRate,
          })),
        },
        dataSources: {
          safeheron: { available: walletRows.length > 0, walletCount: walletRows.length },
          userDepositOnchain: { available: pendingItems.length === 0 || !!c.env.ANKR_API_KEY, addressCount: uniqueAddresses.size },
          musdOnchain: { available: true },
          channelBackend: { available: false, reason: 'No channel balance adapter is configured' },
        },
        timeZone: 'UTC',
        updatedAt: now,
      },
    });
  } catch (err: any) {
    console.error('[assets/stat] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** GET /assets/stat/walletDetail - 资产统计钱包钻取（实时 Safeheron 余额）。 */
tradePaymentRoutes.get('/assets/stat/walletDetail', async (c) => {
  try {
    const walletId = String(c.req.query('walletId') ?? '').trim();
    const address = String(c.req.query('address') ?? '').trim();
    if (!walletId && !address) return c.json({ success: false, code: 400, msg: 'walletId or address is required' }, 400);
    const { walletRecords } = await fetchAssetStatWalletRecords(c.env);
    const wallet = walletRecords.find((record) => walletId ? record.walletId === walletId : record.address === address);
    if (!wallet) return c.json({ success: false, code: 404, msg: 'asset wallet not found' }, 404);
    return c.json({ success: true, data: {
      ...wallet,
      balances: wallet.balances.map((balance) => ({ ...balance, balance: balance.balance.toFixed(8) })),
      totalUsd: wallet.totalUsd.toFixed(4),
      updatedAt: Date.now(),
    } });
  } catch (err: any) {
    console.error('[assets/stat/walletDetail] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** GET /assets/stat/export - V4.4 资产统计 CSV 导出。
 * ?type=trend（默认）：asset_daily_snapshots 逐日趋势；
 * ?type=wallets：钱包资产明细（原型「钱包资产明细·导出」口径，Safeheron 实时余额逐币种一行）。 */
tradePaymentRoutes.get('/assets/stat/export', async (c) => {
  try {
    const typeQ = c.req.query('type') || 'trend';
    if (typeQ === 'wallets') {
      const { walletRecords } = await fetchAssetStatWalletRecords(c.env);
      const rows = walletRecords.flatMap((w) => (w.balances.length ? w.balances : [null]).map((b: any) => [
        w.group, w.groupName, w.walletCode, w.walletName, w.note, w.custody, w.address ?? '',
        b?.chainId ?? '', b?.token ?? '', b?.balance ?? '', w.totalUsd.toFixed(4), w.error ?? '',
      ]));
      return csvResponse(
        `asset-wallets-${new Date().toISOString().slice(0, 10)}.csv`,
        ['group', 'groupName', 'walletCode', 'walletName', 'note', 'custody', 'address', 'chainId', 'token', 'balance', 'walletTotalUsd', 'error'],
        rows,
      );
    }
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const rows = await db.select().from(assetDailySnapshots)
      .orderBy(asc(assetDailySnapshots.snapshotDate)).all();
    return csvResponse(
      `asset-stat-${new Date().toISOString().slice(0, 10)}.csv`,
      ['date', 'realUReserve', 'pendingCollection', 'userMusdLiability', 'reserveCoverageRate'],
      rows.map((row) => [row.snapshotDate, row.realUReserve, row.pendingCollection, row.userMusdLiability, row.reserveCoverageRate]),
    );
  } catch (err: any) {
    console.error('[assets/stat/export] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /assets/lpMonitor
 * LP池监控
 *
 * 返回字段：
 *   lpTotalAssets          — LP池总资产（已完成入金 - 已完成出金）
 *   lpTotalAssetsChange24h — 过24h变动量
 *   lpOnchainBalance       — LP池链上地址余额（待跨链 + 待Swap金额，即在途中资产）
 *   lpOnchainBalanceChange24h
 *   userMargin             — 当前用户持仓保证金（frozenBalance 夸和）
 *   userUnrealizedPnl      — 用户未平仓PnL（balance和 - 入金元本值简住）
 *   marginCoverageRate     — 保证金覆盖率 = lpTotalAssets / userMargin * 100%
 *   marginCoverageStatus   — safe | warning | danger
 *   riskRate               — 风险率 = userMargin / lpTotalAssets * 100%
 *   riskStatus             — safe | warning | danger
 *   updatedAt
 */
tradePaymentRoutes.get('/assets/lpMonitor', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const now = Date.now();
  const ts24hAgo = now - 24 * 60 * 60 * 1000;

  try {
    const [
      completedDepositsTotal,
      completedWithdrawalsTotal,
      deposit24hRows,
      withdrawal24hRows,
      userBalanceRows,
      pendingBridgeRows,
      pendingSwapRows,
    ] = await Promise.all([
      // 全量已完成入金
      db.select({ total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)` })
        .from(chainDeposits).where(eq(chainDeposits.status, 'completed')).all(),

      // 全量已完成出金
      db.select({ total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)` })
        .from(withdrawals).where(eq(withdrawals.status, 'completed')).all(),

      // 24h 已完成入金
      db.select({ total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)` })
        .from(chainDeposits)
        .where(and(eq(chainDeposits.status, 'completed'), gte(chainDeposits.completedAt, new Date(ts24hAgo))))
        .all(),

      // 24h 已完成出金
      db.select({ total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)` })
        .from(withdrawals)
        .where(and(eq(withdrawals.status, 'completed'), gte(withdrawals.completedAt, new Date(ts24hAgo))))
        .all(),

      // 用户余额表汇总
      db.select({
        totalBalance: sql<string>`CAST(SUM(CAST(balance AS REAL)) AS TEXT)`,
        totalFrozen:  sql<string>`CAST(SUM(CAST(frozen_balance AS REAL)) AS TEXT)`,
      }).from(userBalances).all(),

      // 待 Bridge 金额（链上地址持有中资产）
      db.select({ total: sql<string>`CAST(SUM(CAST(pending_amount AS REAL)) AS TEXT)` })
        .from(pendingBridgeSummary).all(),

      // 待 Swap 金额
      db.select({ total: sql<string>`CAST(SUM(CAST(pending_amount AS REAL)) AS TEXT)` })
        .from(pendingSwapSummary).all(),
    ]);

    const toNum = (v: string | null | undefined) => parseFloat(v ?? '0') || 0;
    const fmt   = (n: number) => n.toFixed(4);

    const completedDep  = toNum(completedDepositsTotal[0]?.total);
    const completedWd   = toNum(completedWithdrawalsTotal[0]?.total);
    const dep24h        = toNum(deposit24hRows[0]?.total);
    const wd24h         = toNum(withdrawal24hRows[0]?.total);
    const totalBalance  = toNum(userBalanceRows[0]?.totalBalance);
    const totalFrozen   = toNum(userBalanceRows[0]?.totalFrozen);
    const bridgeAmt     = toNum(pendingBridgeRows[0]?.total);
    const swapAmt       = toNum(pendingSwapRows[0]?.total);

    // LP池总资产 = 已完成入金 - 已完成出金
    const lpTotalAssets = completedDep - completedWd;

    // LP池链上地址余额 = 待跨链 + 待Swap（转账中，尚未到账的资产）
    const lpOnchainBalance = bridgeAmt + swapAmt;

    // 用户保证金 = 冻结余额
    const userMargin = totalFrozen;

    // 用户未平仓PnL = 当前余额 - 净入金（简化估算）
    const netDeployed = completedDep - completedWd; // LP投入资中
    const userUnrealizedPnl = totalBalance - lpTotalAssets; // 用户余额 vs LP净资产

    // 保证金覆盖率 = LP总资产 / 用户保证金
    const marginCoverage = userMargin > 0 ? (lpTotalAssets / userMargin) * 100 : Infinity;
    const marginCoverageStatus = marginCoverage === Infinity ? 'safe'
      : marginCoverage >= 200 ? 'safe'
      : marginCoverage >= 110 ? 'warning'
      : 'danger';

    // 风险率 = 用户保证金 / LP总资产
    const riskRate = lpTotalAssets > 0 ? (userMargin / lpTotalAssets) * 100 : 0;
    const riskStatus = riskRate <= 50 ? 'safe' : riskRate <= 80 ? 'warning' : 'danger';

    return c.json({
      success: true,
      data: {
        lpTotalAssets:             fmt(lpTotalAssets),
        lpTotalAssetsChange24h:    fmt(dep24h - wd24h),
        lpOnchainBalance:          fmt(lpOnchainBalance),
        lpOnchainBalanceChange24h: fmt(dep24h),
        userMargin:                fmt(userMargin),
        userUnrealizedPnl:         fmt(userUnrealizedPnl),
        marginCoverageRate:        marginCoverage === Infinity ? 'N/A' : fmt(marginCoverage) + '%',
        marginCoverageStatus,
        riskRate:                  fmt(riskRate) + '%',
        riskStatus,
        updatedAt: new Date(now).toISOString(),
      },
    });
  } catch (err: any) {
    console.error('[assets/lpMonitor] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /reconciliation/summary
 * 对账-出入金对账 — KPI 汇总卡片
 * 返回：当前差异金额、未关闭批次数、今日入金总额、今日出金总额、今日调账总额
 */
tradePaymentRoutes.get('/reconciliation/summary', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();

    // 未关闭批次 + 差异金额（status != 'closed'）
    const openBatches = await db
      .select()
      .from(reconciliationBatches)
      .where(sql`${reconciliationBatches.status} != 'closed'`)
      .all();

    const pendingBatchCount = openBatches.length;
    const currentDifferenceAmount = openBatches.reduce((sum, b) => {
      return sum + Math.abs(Number(b.difference ?? '0'));
    }, 0);

    // 今日入金总额（chainDeposits, completed, today）
    const todayDeposits = await db
      .select({ total: sql<number>`COALESCE(SUM(CAST(${chainDeposits.amount} AS REAL)), 0)` })
      .from(chainDeposits)
      .where(
        and(
          eq(chainDeposits.status, 'completed'),
          gte(chainDeposits.createdAt, new Date(todayMs))
        )
      )
      .get();

    // 今日出金总额（withdrawals, completed, today）
    const todayWithdrawals = await db
      .select({ total: sql<number>`COALESCE(SUM(CAST(${withdrawals.amount} AS REAL)), 0)` })
      .from(withdrawals)
      .where(
        and(
          eq(withdrawals.status, 'completed'),
          gte(withdrawals.createdAt, new Date(todayMs))
        )
      )
      .get();

    // 今日调账总额（今日已关闭的批次差额之和）
    const todayAdjustment = await db
      .select()
      .from(reconciliationBatches)
      .where(
        and(
          eq(reconciliationBatches.status, 'closed'),
          gte(reconciliationBatches.closedAt, todayMs)
        )
      )
      .all();

    const adjustmentTotal = todayAdjustment.reduce((sum, b) => {
      return sum + Math.abs(Number(b.difference ?? '0'));
    }, 0);

    return c.json({
      success: true,
      data: {
        currentDifferenceAmount: String(currentDifferenceAmount),
        pendingBatchCount,
        todayDepositTotal:    String(Math.round(Number(todayDeposits?.total ?? 0))),
        todayWithdrawalTotal: String(Math.round(Number(todayWithdrawals?.total ?? 0))),
        todayAdjustmentTotal: String(adjustmentTotal),
        updatedAt: now,
      },
    });
  } catch (err: any) {
    console.error('[reconciliation/summary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /reconciliation/batchList
 * 对账-出入金对账 — 批次分页列表
 * 查询参数: userId, tradeAccountId, walletAddress, type, status, current, pageSize
 */
tradePaymentRoutes.get('/reconciliation/batchList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q = c.req.query();

    const userId        = q.userId        || '';
    const tradeAcctId  = q.tradeAccountId || '';
    const walletAddr   = q.walletAddress  || '';
    const typeFilter   = q.type           || '';  // deposit | withdrawal
    const statusFilter = q.status         || '';  // comparing | difference_pending | auto_fixing | closed
    const current      = Math.max(1, parseInt(q.current   || '1',  10));
    const pageSize     = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset       = (current - 1) * pageSize;

    const conditions: any[] = [];
    if (userId)       conditions.push(like(reconciliationBatches.userId,        `%${userId}%`));
    if (tradeAcctId)  conditions.push(like(reconciliationBatches.tradeAccountId, `%${tradeAcctId}%`));
    if (walletAddr)   conditions.push(likeOrExact(reconciliationBatches.walletAddress,  walletAddr));
    if (typeFilter)   conditions.push(eq(reconciliationBatches.type,   typeFilter));
    if (statusFilter) conditions.push(eq(reconciliationBatches.status, statusFilter));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRow] = await Promise.all([
      db
        .select()
        .from(reconciliationBatches)
        .where(whereClause)
        .orderBy(desc(reconciliationBatches.createdAt))
        .limit(pageSize)
        .offset(offset)
        .all(),
      db
        .select({ total: sql<number>`COUNT(*)` })
        .from(reconciliationBatches)
        .where(whereClause)
        .get(),
    ]);

    const total = Number(countRow?.total ?? 0);

    // UI 状态标签映射
    const statusLabel: Record<string, string> = {
      comparing:          '帐目比对中',
      difference_pending: '存在差异，等待处理',
      auto_fixing:        '自动修复中',
      closed:             '已关闭',
    };

    const records = rows.map((b) => ({
      id:                   b.id,
      batchNo:              b.batchNo,
      type:                 b.type,             // deposit | withdrawal
      uiType:               b.type === 'deposit' ? '入金' : '出金',
      userId:               b.userId,
      tradeAccountId:       b.tradeAccountId,
      walletAddress:        b.walletAddress,
      createdAt:            b.createdAt,
      executedAt:           b.executedAt,
      batchTxTotal:         b.batchTxTotal,
      onchainTxTotal:       b.onchainTxTotal,
      difference:           b.difference,
      differenceCount:      b.differenceCount,
      status:               b.status,
      uiStatus:             statusLabel[b.status] ?? b.status,
      closedAt:             b.closedAt,
      updatedAt:            b.updatedAt,
    }));

    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[reconciliation/batchList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /user/assetSummary
 * 用户资产-交易明细 — 顶部用户信息卡片
 * 测试参数: userId（必填）
 */
tradePaymentRoutes.get('/user/assetSummary', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const userId = c.req.query('userId') || '';
    if (!userId) return c.json({ success: false, code: 400, msg: 'userId is required' }, 400);

    // 从 user_balances 获取该用户的账户信息 + 链上余额
    const balanceRow = await db
      .select()
      .from(userBalances)
      .where(eq(userBalances.userId, userId))
      .get();

    // 真实多链充值地址：与前端 GET /api/deposit/address 共用同一构造器，覆盖 SOL/ETH/TRON 三链，
    // 结构完全一致（userId 即 tradeAccountId）。admin 侧只读：ensure=false，缺地址的链返回
    // address:null，绝不为后台查询凭空创建 Privy 钱包。
    const addressList = await buildUserChainAddresses(c.env, userId, null, { ensure: false });
    const addresses: any[] = Array.isArray(addressList) ? addressList : [];
    // 主地址优先取 SOL（结算主链），否则取第一条
    const primaryAddress =
      addresses.find((a) => a.chainId === 'SOL')?.address ?? addresses[0]?.address ?? null;

    // 累计入金（completed chainDeposits）
    const totalDepositRow = await db
      .select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
      .from(chainDeposits)
      .where(and(eq(chainDeposits.userId, userId), eq(chainDeposits.status, 'completed')))
      .get();

    // 从 user_transactions 获取控制信息快照
    const lastTx = await db
      .select()
      .from(userTransactions)
      .where(eq(userTransactions.userId, userId))
      .orderBy(desc(userTransactions.tradedAt))
      .limit(1)
      .get();

    // 持仓PnL: 开仓(open_position)求和 + 平仓(close_position)求和
    const pnlRows = await db
      .select({ type: userTransactions.type, amount: userTransactions.amount })
      .from(userTransactions)
      .where(
        and(
          eq(userTransactions.userId, userId),
          sql`${userTransactions.type} IN ('open_position', 'close_position')`
        )
      )
      .all();

    const positionPnl = pnlRows.reduce((sum, r) => {
      const v = parseFloat(r.amount.replace('+', ''));
      return sum + (isNaN(v) ? 0 : v);
    }, 0);

    const positionMargin = pnlRows
      .filter(r => r.type === 'open_position')
      .reduce((sum, r) => {
        const v = Math.abs(parseFloat(r.amount.replace('+', '')));
        return sum + (isNaN(v) ? 0 : v);
      }, 0);

    const onchainBalance = parseFloat(balanceRow?.balance ?? '0') / 1e6;

    return c.json({
      success: true,
      data: {
        userId,
        tradeAccountId:      lastTx?.tradeAccountId ?? null,
        // 真实充值地址（主地址 + 多链列表，结构同 /api/deposit/address），不再回退成 tradeAccountId
        walletAddress:       primaryAddress ?? lastTx?.walletAddress ?? null,
        addresses,
        totalDepositAmount:  (parseFloat(totalDepositRow?.total ?? '0') / 1e6).toFixed(4),
        onchainBalance:      onchainBalance.toFixed(4),
        positionMargin:      positionMargin.toFixed(4),
        positionPnl:         positionPnl.toFixed(4),
      },
    });
  } catch (err: any) {
    console.error('[user/assetSummary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /user/transactionList
 * 用户资产-交易明细 — 交易记录分页列表
 * 查询参数: userId, orderId, txHash, type, status, current, pageSize
 */
tradePaymentRoutes.get('/user/transactionList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q = c.req.query();

    const userId       = q.userId   || '';
    const orderId      = q.orderId  || '';
    const txHashQ      = q.txHash   || '';
    const typeFilter   = q.type     || '';
    const statusFilter = q.status   || '';
    const current      = Math.max(1, parseInt(q.current   || '1',  10));
    const pageSize     = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset       = (current - 1) * pageSize;

    if (!userId) return c.json({ success: false, code: 400, msg: 'userId is required' }, 400);

    const conditions: any[] = [eq(userTransactions.userId, userId)];
    if (orderId)      conditions.push(like(userTransactions.orderId, `%${orderId}%`));
    if (txHashQ)      conditions.push(likeOrExact(userTransactions.txHash, txHashQ));
    if (typeFilter)   conditions.push(eq(userTransactions.type, typeFilter));
    if (statusFilter) conditions.push(eq(userTransactions.status, statusFilter));

    const whereClause = and(...conditions);

    const [rows, countRow] = await Promise.all([
      db
        .select()
        .from(userTransactions)
        .where(whereClause)
        .orderBy(desc(userTransactions.tradedAt))
        .limit(pageSize)
        .offset(offset)
        .all(),
      db
        .select({ total: sql<number>`COUNT(*)` })
        .from(userTransactions)
        .where(whereClause)
        .get(),
    ]);

    const total = Number(countRow?.total ?? 0);

    // UI 映射
    const typeLabel: Record<string, string> = {
      deposit:        '充值',
      withdrawal:     '出金',
      open_position:  '开仓',
      close_position: '平仓',
      transfer:       '划转',
    };
    const statusLabel: Record<string, string> = {
      pending_packing:   '待打包',
      packing_failed:    '打包失败',
      packing_success:   '打包成功待确认',
      on_chain_confirming: '链上确认中',
      confirmed:         '确认完成',
      confirmation_failed: '确认失败',
    };

    const records = rows.map((r) => ({
      id:              r.id,
      orderId:         r.orderId,
      txHash:          r.txHash,
      type:            r.type,
      uiType:          typeLabel[r.type] ?? r.type,
      fromAddress:     r.fromAddress,
      toAddress:       r.toAddress,
      amount:          r.amount,
      status:          r.status,
      uiStatus:        statusLabel[r.status] ?? r.status,
      tradedAt:        r.tradedAt,
      updatedAt:       r.updatedAt,
    }));

    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[user/transactionList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 通用配置 — 下拉筛选选项
// ================================================================

/**
 * GET /config/filterOptions
 * 返回入金明细/出金明细页面下拉菜单的全量配置项
 *
 * Query:
 *   type — 可选，`deposit`（入金）/ `withdrawal`（出金），不传则同时返回
 *
 * 返回：
 *   channels       — 支付通道列表（从 channel_configs 动态读取）
 *   chains         — 链网络列表（从 token_configs 去重读取）
 *   tokens         — 币种列表（从 token_configs 去重读取，含 logoUrl）
 *   depositStatuses    — 入金订单状态枚举
 *   withdrawalStatuses — 出金订单状态枚举
 */
tradePaymentRoutes.get('/config/filterOptions', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  try {
    const [channelRows, chainRows, tokenRows] = await Promise.all([
      // 渠道：从 channel_configs 读，按 sortOrder 排
      db.select({
        channelId:   channelConfigs.channelId,
        channelName: channelConfigs.channelName,
      })
        .from(channelConfigs)
        .where(eq(channelConfigs.isActive, true))
        .orderBy(asc(channelConfigs.sortOrder)),

      // 链：从 token_configs 去重取 chainId + depositEnabled + withdrawalEnabled
      db.select({
        chainId:            tokenConfigs.chainId,
        depositEnabled:     tokenConfigs.depositEnabled,
        withdrawalEnabled:  tokenConfigs.withdrawalEnabled,
      })
        .from(tokenConfigs)
        .groupBy(tokenConfigs.chainId),

      // 币种：从 token_configs 去重取 tokenSymbol + logoUrl + enabled 状态
      db.select({
        tokenSymbol:        tokenConfigs.tokenSymbol,
        logoUrl:            tokenConfigs.logoUrl,
        depositEnabled:     tokenConfigs.depositEnabled,
        withdrawalEnabled:  tokenConfigs.withdrawalEnabled,
      })
        .from(tokenConfigs)
        .groupBy(tokenConfigs.tokenSymbol)
        .orderBy(asc(tokenConfigs.tokenSymbol)),
    ]);

    // 链网络列表：按 chainId 去重聚合（group by 后 enabled 取 OR）
    const chainMap = new Map<string, { depositEnabled: boolean; withdrawalEnabled: boolean }>();
    for (const r of chainRows) {
      const prev = chainMap.get(r.chainId);
      chainMap.set(r.chainId, {
        depositEnabled:    (prev?.depositEnabled    ?? false) || (r.depositEnabled    ?? false),
        withdrawalEnabled: (prev?.withdrawalEnabled ?? false) || (r.withdrawalEnabled ?? false),
      });
    }

    // 币种列表：按 tokenSymbol 去重聚合
    const tokenMap = new Map<string, { logoUrl: string; depositEnabled: boolean; withdrawalEnabled: boolean }>();
    for (const r of tokenRows) {
      const prev = tokenMap.get(r.tokenSymbol);
      tokenMap.set(r.tokenSymbol, {
        logoUrl:           r.logoUrl ?? prev?.logoUrl ?? '',
        depositEnabled:    (prev?.depositEnabled    ?? false) || (r.depositEnabled    ?? false),
        withdrawalEnabled: (prev?.withdrawalEnabled ?? false) || (r.withdrawalEnabled ?? false),
      });
    }

    const chains = Array.from(chainMap.entries()).map(([chainId, v]) => ({
      value:             chainId,
      label:             CHAIN_DISPLAY_MAP[chainId] ?? chainId,
      chainLogoUrl:      CHAIN_LOGO_MAP[chainId] ?? '',
      depositEnabled:    v.depositEnabled,
      withdrawalEnabled: v.withdrawalEnabled,
    }));

    const tokens = Array.from(tokenMap.entries()).map(([tokenSymbol, v]) => ({
      value:             tokenSymbol,
      label:             tokenSymbol,
      logoUrl:           v.logoUrl,
      depositEnabled:    v.depositEnabled,
      withdrawalEnabled: v.withdrawalEnabled,
    }));

    const channels = channelRows.map(r => ({
      value: r.channelId,
      label: r.channelName,
    }));

    return c.json({
      success: true,
      data: {
        channels,
        chains,
        tokens,
        depositStatuses: [
          { value: 'completed',  label: '完成',    uiStatus: 'SUCCESS' },
          { value: 'confirming', label: '交易异常', uiStatus: 'WAIT' },
          { value: 'failed',     label: '失败',    uiStatus: 'FAIL' },
          { value: 'pending',    label: '待处理',   uiStatus: 'WAIT' },
        ],
        withdrawalStatuses: [
          { value: 'completed',  label: '完成',    uiStatus: 'SUCCESS' },
          { value: 'processing', label: '交易异常', uiStatus: 'RECEIPT' },
          { value: 'failed',     label: '失败',    uiStatus: 'FAIL' },
          { value: 'submitted',  label: '已提交',   uiStatus: 'WAIT' },
          { value: 'pending',    label: '待审批',   uiStatus: 'WAIT' },
        ],
      },
    });
  } catch (err: any) {
    console.error('[config/filterOptions] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 补入金明细（Swap / Bridge 滑点资损补贴）
// ================================================================

/**
 * GET /depositCompensation/summary
 * 补贴概览 KPI
 * Query: userId, tradeAccountId, sourceChain, startTime, endTime
 */
tradePaymentRoutes.get('/depositCompensation/summary', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const userId       = c.req.query('userId');
  const tradeAccId   = c.req.query('tradeAccountId');
  const sourceChain  = c.req.query('sourceChain')?.toUpperCase();
  const startTime    = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime      = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;

  const conditions: any[] = [];
  if (userId)      conditions.push(eq(depositCompensations.userId, userId));
  if (tradeAccId)  conditions.push(eq(depositCompensations.userId, tradeAccId));
  if (sourceChain) conditions.push(eq(depositCompensations.sourceChain, sourceChain));
  if (startTime)   conditions.push(gte(depositCompensations.createdAt, new Date(startTime)));
  if (endTime)     conditions.push(lte(depositCompensations.createdAt, new Date(endTime)));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  try {
    const rows = await db.select().from(depositCompensations).where(whereClause);

    const totalCount         = rows.length;
    const completedCount     = rows.filter(r => r.status === 'completed').length;
    const pendingCount       = rows.filter(r => r.status === 'pending').length;
    const failedCount        = rows.filter(r => r.status === 'failed').length;

    // 以 6 dec 微单位累加，再转 USDC 字符串
    const totalOriginalMicro       = rows.reduce((s, r) => s + BigInt(r.originalAmount ?? '0'), 0n);
    const totalActualMicro         = rows.reduce((s, r) => s + BigInt(r.actualReceivedAmount ?? '0'), 0n);
    const totalCompensationMicro   = rows.reduce((s, r) => s + BigInt(r.compensationAmount ?? '0'), 0n);
    const completedCompensationMicro = rows
      .filter(r => r.status === 'completed')
      .reduce((s, r) => s + BigInt(r.compensationAmount ?? '0'), 0n);

    const microToUsdc = (n: bigint) => (Number(n) / 1_000_000).toFixed(6);

    return c.json({
      success: true,
      data: {
        totalCount,
        completedCount,
        pendingCount,
        failedCount,
        totalOriginalAmount:         microToUsdc(totalOriginalMicro),
        totalActualReceivedAmount:   microToUsdc(totalActualMicro),
        totalCompensationAmount:     microToUsdc(totalCompensationMicro),
        completedCompensationAmount: microToUsdc(completedCompensationMicro),
      },
    });
  } catch (err: any) {
    console.error('[depositCompensation/summary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /depositCompensation/list
 * 补贴明细分页列表
 * Query:
 *   userId, tradeAccountId, sourceChain, sourceToken,
 *   bridgeOrderId, swapOrderId, status (pending|completed|failed),
 *   startTime, endTime, current, pageSize
 */
tradePaymentRoutes.get('/depositCompensation/list', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  const userId       = c.req.query('userId');
  const tradeAccId   = c.req.query('tradeAccountId');
  const sourceChain  = c.req.query('sourceChain')?.toUpperCase();
  const sourceToken  = c.req.query('sourceToken')?.toUpperCase();
  const bridgeOrdId  = c.req.query('bridgeOrderId');
  const swapOrdId    = c.req.query('swapOrderId');
  const statusFilter = c.req.query('status');
  const startTime    = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime      = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;
  const current      = Math.max(1, parseInt(c.req.query('current')   ?? '1'));
  const pageSize     = Math.min(100, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));
  const offset       = (current - 1) * pageSize;

  const conditions: any[] = [];
  if (userId)       conditions.push(eq(depositCompensations.userId, userId));
  if (tradeAccId)   conditions.push(eq(depositCompensations.userId, tradeAccId));
  if (sourceChain)  conditions.push(eq(depositCompensations.sourceChain, sourceChain));
  if (sourceToken)  conditions.push(eq(depositCompensations.sourceToken, sourceToken));
  if (bridgeOrdId)  conditions.push(eq(depositCompensations.bridgeOrderId, bridgeOrdId));
  if (swapOrdId)    conditions.push(eq(depositCompensations.swapOrderId, swapOrdId));
  if (statusFilter) conditions.push(eq(depositCompensations.status, statusFilter));
  if (startTime)    conditions.push(gte(depositCompensations.createdAt, new Date(startTime)));
  if (endTime)      conditions.push(lte(depositCompensations.createdAt, new Date(endTime)));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const microToUsdc = (raw: string | null) => {
    if (!raw) return null;
    const n = Number(raw);
    return isFinite(n) ? (n / 1_000_000).toFixed(6) : null;
  };

  try {
    const [rows, countRows] = await Promise.all([
      db.select().from(depositCompensations).where(whereClause)
        .orderBy(desc(depositCompensations.createdAt))
        .limit(pageSize).offset(offset),
      db.select({ count: sql<number>`count(*)` }).from(depositCompensations).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    const records = rows.map(r => ({
      compensationId:       r.compensationId,
      userId:               r.userId,
      depositId:            r.depositId,
      bridgeOrderId:        r.bridgeOrderId,
      swapOrderId:          r.swapOrderId,
      sourceChain:          r.sourceChain,
      sourceToken:          r.sourceToken,
      originalTxHash:       r.originalTxHash,
      // USDC 可读格式
      originalAmount:       microToUsdc(r.originalAmount),
      actualReceivedAmount: microToUsdc(r.actualReceivedAmount),
      compensationAmount:   microToUsdc(r.compensationAmount),
      // 原始微单位（供前端精确计算）
      originalAmountRaw:       r.originalAmount,
      actualReceivedAmountRaw: r.actualReceivedAmount,
      compensationAmountRaw:   r.compensationAmount,
      mintTxSignature:      r.mintTxSignature,
      status:               r.status,
      errorMessage:         r.errorMessage,
      createdAt:            r.createdAt ? new Date(r.createdAt).getTime() : null,
      updatedAt:            r.updatedAt ? new Date(r.updatedAt).getTime() : null,
    }));

    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[depositCompensation/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 入金补单管理
// ================================================================

/**
 * GET /depositFillOrder/list
 * 入金补单列表（分页）
 * Query: account, fillOrderNo, tradeAccountId, status, current, pageSize
 */
tradePaymentRoutes.get('/depositFillOrder/list', async (c) => {
  const db          = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const account     = c.req.query('account')?.trim();
  const fillOrderNo = c.req.query('fillOrderNo')?.trim();
  const tradeAccId  = c.req.query('tradeAccountId')?.trim();
  const statusFilter= c.req.query('status')?.trim();
  const startTime   = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : undefined;
  const endTime     = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : undefined;
  const current     = Math.max(1, parseInt(c.req.query('current')  ?? '1'));
  const pageSize    = Math.min(100, parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20'));

  try {
    const conditions: any[] = [];
    if (fillOrderNo) conditions.push(eq(depositFillOrders.fillOrderNo, fillOrderNo));
    if (tradeAccId)  conditions.push(eq(depositFillOrders.tradeAccountId, tradeAccId));
    if (account)     conditions.push(eq(depositFillOrders.tradeAccountId, account));
    if (statusFilter)conditions.push(eq(depositFillOrders.status, statusFilter));
    if (startTime)   conditions.push(gte(depositFillOrders.createdAt, new Date(startTime)));
    if (endTime)     conditions.push(lte(depositFillOrders.createdAt, new Date(endTime)));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRows] = await Promise.all([
      db.select().from(depositFillOrders).where(whereClause)
        .orderBy(desc(depositFillOrders.createdAt))
        .limit(pageSize).offset((current - 1) * pageSize),
      db.select({ count: sql<number>`count(*)` }).from(depositFillOrders).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    const records = rows.map(r => ({
      id:               r.id,
      fillOrderNo:      r.fillOrderNo,
      userOrderNo:      r.userOrderNo,
      tradeAccountId:   r.tradeAccountId,
      tradeAccountAddress: r.tradeAccountAddress,
      channelOrderNo:   r.channelOrderNo,
      channelName:      r.channelName,
      channelType:      r.channelType,
      orderAmount:      r.orderAmount ? Number(r.orderAmount) : null,
      baseOrderAmount:  r.baseOrderAmount ? Number(r.baseOrderAmount) : null,
      actualAmount:     r.actualAmount ? Number(r.actualAmount) : null,
      receiptAmount:    r.receiptAmount ? Number(r.receiptAmount) : null,
      baseReceiptAmount:r.baseReceiptAmount ? Number(r.baseReceiptAmount) : null,
      exchangeRate:     r.exchangeRate ? Number(r.exchangeRate) : null,
      symbol:           r.symbol,
      baseCurrency:     r.baseCurrency,
      txHash:           r.txHash,
      isCollected:      r.isCollected ?? false,
      remark:           r.remark,
      voucherPicture:   r.voucherPicture,
      status:           r.status,
      createTime:       r.createdAt ? new Date(r.createdAt).getTime() : null,
      updateTime:       r.updatedAt ? new Date(r.updatedAt).getTime() : null,
    }));

    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[depositFillOrder/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /depositFillOrder/detail
 * 入金补单详情
 * Query: id
 */
tradePaymentRoutes.get('/depositFillOrder/detail', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const idParam = c.req.query('id');
  if (!idParam) {
    return c.json({ success: false, code: 400, msg: 'Missing required query param: id' }, 400);
  }

  try {
    const rows = await db.select().from(depositFillOrders)
      .where(eq(depositFillOrders.id, parseInt(idParam)))
      .limit(1);

    if (rows.length === 0) {
      return c.json({ success: false, code: 404, msg: 'Fill order not found' }, 404);
    }

    const r = rows[0]!;
    return c.json({
      success: true,
      data: {
        id:               r.id,
        fillOrderNo:      r.fillOrderNo,
        userOrderNo:      r.userOrderNo,
        tradeAccountId:   r.tradeAccountId,
        tradeAccountAddress: r.tradeAccountAddress,
        channelOrderNo:   r.channelOrderNo,
        channelName:      r.channelName,
        channelType:      r.channelType,
        orderAmount:      r.orderAmount ? Number(r.orderAmount) : null,
        baseOrderAmount:  r.baseOrderAmount ? Number(r.baseOrderAmount) : null,
        actualAmount:     r.actualAmount ? Number(r.actualAmount) : null,
        receiptAmount:    r.receiptAmount ? Number(r.receiptAmount) : null,
        baseReceiptAmount:r.baseReceiptAmount ? Number(r.baseReceiptAmount) : null,
        exchangeRate:     r.exchangeRate ? Number(r.exchangeRate) : null,
        symbol:           r.symbol,
        baseCurrency:     r.baseCurrency,
        txHash:           r.txHash,
        isCollected:      r.isCollected ?? false,
        remark:           r.remark,
        voucherPicture:   r.voucherPicture,
        status:           r.status,
        createTime:       r.createdAt ? new Date(r.createdAt).getTime() : null,
        updateTime:       r.updatedAt ? new Date(r.updatedAt).getTime() : null,
      },
    });
  } catch (err: any) {
    console.error('[depositFillOrder/detail] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /depositFillOrder/validateTxHash
 * 校验 TxHash 是否属于指定交易账户的入金地址
 * Query: txHash (required), tradeAccountId (required)
 */
tradePaymentRoutes.get('/depositFillOrder/validateTxHash', async (c) => {
  const db             = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const txHash         = c.req.query('txHash')?.trim();
  const tradeAccountId = c.req.query('tradeAccountId')?.trim();

  if (!txHash)         return c.json({ success: false, code: 400, msg: 'Missing txHash' }, 400);
  if (!tradeAccountId) return c.json({ success: false, code: 400, msg: 'Missing tradeAccountId' }, 400);

  try {
    // Step 1: look up the txHash in chainDeposits table
    const depositRows = await db.select().from(chainDeposits)
      .where(eq(chainDeposits.txHash, txHash))
      .limit(5);

    if (depositRows.length === 0) {
      // txHash 不在系统内 —— 正是补单的典型场景（检测服务漏抓）。
      // 按 Hash 形态链上取证（SOL/ETH/BSC/TRON）：接收地址是否属于该账户 + 是否已执行过上账。
      const { verifyDepositTxOnChain } = await import('../services/deposit-tx-verify');
      const v = await verifyDepositTxOnChain(c.env, txHash, tradeAccountId);
      if (v.valid) {
        return c.json({
          success: true,
          data: {
            valid: true,
            reason: 'ONCHAIN_VERIFIED',
            msg: `链上校验通过（${v.chainId}）：该交易转入本账户收款地址且未上账，可补单`,
            toAddress: v.toAddress,
            amount: (Number(v.amountMicro) / 1e6).toFixed(6),   // 补单表单应回填此到账额
            chainId: v.chainId,
            tokenId: `${v.chainId}_${v.tokenSymbol}`,
          },
        });
      }
      return c.json({
        success: true,
        data: { valid: false, reason: v.reason, msg: v.msg, musdTxHash: v.musdTxHash ?? undefined },
      });
    }

    // Step 2: check if any of the found chainDeposits belong to this tradeAccountId
    const matched = depositRows.find(
      d => d.tradeAccountId === tradeAccountId || d.userId === tradeAccountId
    );

    if (matched) {
      // 未上账校验（需求 #3「未执行入金流程」）：
      //  - chainDeposits.status=completed         → 已上账
      //  - musd_deposit 存在该 txHash 且已发币 → 已发放 MUSD（补单/正常入金都会写）
      // 命中任一即视为「已执行入金流程」，禁止补单以防双发。
      const issRow = await db.select().from(musdDeposits)
        .where(eq(musdDeposits.depositTxHash, txHash)).limit(1);
      const alreadyIssued = !!issRow[0] && (issRow[0].status === 'confirmed' || !!issRow[0].musdTxHash);
      const alreadyCredited = matched.status === 'completed' || alreadyIssued;

      if (alreadyCredited) {
        return c.json({
          success: true,
          data: {
            valid: false,
            reason: 'ALREADY_CREDITED',
            msg: '该TxHash已执行入金流程（已上账/已发放MUSD），不可重复补单',
            depositId: matched.depositId,
            status: matched.status,
            musdTxHash: issRow[0]?.musdTxHash ?? null,
          },
        });
      }

      return c.json({
        success: true,
        data: {
          valid: true,
          depositId: matched.depositId,
          toAddress: matched.toAddress,
          amount: matched.amount,
          chainId: matched.chainId,
          tokenId: matched.tokenId,
          status: matched.status,
        },
      });
    }

    // txHash exists but belongs to a different account
    return c.json({
      success: true,
      data: { valid: false, reason: 'WRONG_ACCOUNT', msg: '该TxHash非交易账户地址所产生' },
    });

  } catch (err: any) {
    console.error('[depositFillOrder/validateTxHash] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /depositFillOrder/save
 * 新增入金补单
 * Body (新版表单): { tradeAccountId, tradeAccountAddress, actualAmount, txHash, isCollected, remark }
 * Body (旧版兼容): { userOrderNo, actualAmount, remark, voucherPicture }
 */
tradePaymentRoutes.post('/depositFillOrder/save', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, code: 400, msg: 'Invalid JSON body' }, 400);
  }

  const {
    actualAmount,
    remark,
    userOrderNo,
    voucherPicture,
    // 新版表单字段
    tradeAccountId: bodyTradeAccountId,
    tradeAccountAddress,
    txHash,
    isCollected,
  } = body;

  if (actualAmount == null) {
    return c.json({ success: false, code: 400, msg: 'Missing required field: actualAmount' }, 400);
  }
  // 新版需要 tradeAccountId；旧版需要 userOrderNo
  if (!bodyTradeAccountId && !userOrderNo) {
    return c.json({ success: false, code: 400, msg: 'Missing required field: tradeAccountId or userOrderNo' }, 400);
  }

  try {
    let resolvedTradeAccountId: string | null = bodyTradeAccountId ?? null;
    let resolvedOrderAmount: string | null = null;

    if (userOrderNo && !bodyTradeAccountId) {
      // 旧版：从原始入金单获取账户信息
      const depositRows = await db.select().from(chainDeposits)
        .where(eq(chainDeposits.depositId, userOrderNo))
        .limit(1);
      const orig = depositRows[0] ?? null;
      resolvedTradeAccountId = orig?.tradeAccountId ?? orig?.userId ?? null;
      resolvedOrderAmount    = orig?.amount ?? null;
    }

    // ── 发币前强制链上取证（SOL/ETH/BSC/TRON，fail-closed），放在落单之前：
    // 被拒的尝试不留 WAIT_CALLBACK 孤儿单据（此前先插后验，错一次金额就多一条死单）。
    // 证明两件事才放行：① Hash 接收地址属于该账户；② 该 Hash 未执行过上账。
    // RPC 异常/无法识别的 Hash 形态同样拒绝（宁可让客服重试，不可凭空发币）；
    // 运维确有特殊场景可走原始 POST /api/musd/manual-credit（无链上校验，仅幂等）兜底。
    let verified: import('../services/deposit-tx-verify').DepositVerifyResult | null = null;
    if (txHash && resolvedTradeAccountId) {
      const microAmount = String(Math.round(parseFloat(String(actualAmount)) * 1e6));
      const { verifyDepositTxOnChain } = await import('../services/deposit-tx-verify');
      const v = await verifyDepositTxOnChain(c.env, txHash, resolvedTradeAccountId);
      if (!v.valid) {
        return c.json({
          success: false, code: 400,
          msg: `补单校验未通过（${v.reason}）：${v.msg}`,
          data: { reason: v.reason },
        }, 400);
      }
      // 金额必须与链上实际到账一致（表单填错直接打回并告知链上值）
      if (v.amountMicro !== microAmount) {
        return c.json({
          success: false, code: 400,
          msg: `补单金额与链上到账不一致：表单 ${actualAmount}，链上实际到账 ${(Number(v.amountMicro) / 1e6).toFixed(6)} ${v.tokenSymbol}（${v.chainId}），请按链上金额填写`,
          data: { reason: 'AMOUNT_MISMATCH', onChainAmount: (Number(v.amountMicro) / 1e6).toFixed(6) },
        }, 400);
      }
      verified = v;
    }

    const now = new Date();
    const fillOrderNo = genId('DFO');

    const newRecord: NewDepositFillOrder = {
      fillOrderNo,
      userOrderNo:      userOrderNo ?? null,
      tradeAccountId:   resolvedTradeAccountId,
      tradeAccountAddress: tradeAccountAddress ?? null,
      channelOrderNo:   null,
      channelName:      null,
      channelType:      null,
      orderAmount:      resolvedOrderAmount,
      baseOrderAmount:  null,
      actualAmount:     String(actualAmount),
      receiptAmount:    null,
      baseReceiptAmount:null,
      exchangeRate:     null,
      symbol:           'USDC',
      baseCurrency:     'USD',
      txHash:           txHash ?? null,
      isCollected:      isCollected === true || isCollected === 1 ? true : false,
      remark:           remark ?? null,
      voucherPicture:   voucherPicture ?? null,
      status:           'WAIT_CALLBACK',
      createdAt:        now,
      updatedAt:        now,
    };

    await db.insert(depositFillOrders).values(newRecord);

    // 新版表单（带 txHash + tradeAccountId）：上方链上取证已通过，发放 MUSD + 通知交易系统上账。
    // 走与 /api/musd/manual-credit 同一条幂等闭环（refTxHash 为唯一键，防双发）。
    // 旧版（仅 userOrderNo、无 txHash）保持只落库行为，无 refTxHash 无法幂等发币。
    if (txHash && resolvedTradeAccountId && verified) {
      const microAmount = String(Math.round(parseFloat(String(actualAmount)) * 1e6));

      const credit = await manualCreditMusd(c.env, {
        tradeAccountId: resolvedTradeAccountId,
        amount: microAmount,
        refTxHash: txHash,
        tokenId: `${verified.chainId}_${verified.tokenSymbol}`,
        chainId: verified.chainId,
        note: `depositFillOrder ${fillOrderNo}`,
      });

      if (credit.ok) {
        // 发币+上账成功 → 补单状态置 RECEIPT（已到账），回填到账额与 MUSD txHash
        await db.update(depositFillOrders)
          .set({
            status:        'RECEIPT',
            receiptAmount: String(actualAmount),
            channelOrderNo: credit.musdTxHash ?? null,
            updatedAt:     new Date(),
          })
          .where(eq(depositFillOrders.fillOrderNo, fillOrderNo));
        return c.json({
          success: true,
          data: { fillOrderNo, status: 'RECEIPT', musdTxHash: credit.musdTxHash, depositId: credit.depositId, alreadyDone: credit.alreadyDone ?? false },
        });
      }

      // 发币/上账失败 → 补单记录保留为 WAIT_CALLBACK，返回失败详情供人工处理（绝不重复发币）。
      return c.json({
        success: false,
        code: credit.status,
        msg: credit.error,
        data: { fillOrderNo, status: 'WAIT_CALLBACK', musdTxHash: credit.musdTxHash ?? null, hint: credit.hint },
      }, credit.status as any);
    }

    return c.json({ success: true, data: { fillOrderNo, status: 'WAIT_CALLBACK' } });
  } catch (err: any) {
    console.error('[depositFillOrder/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 用户资产 — 分页列表（界面3）
// ================================================================

/**
 * GET /user/assetList
 * 用户资产明细分页列表 + 全局 KPI 汇总
 * Query: userId, tradeAccountId, walletAddress, current, pageSize
 */
tradePaymentRoutes.get('/user/assetList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q = c.req.query();

    const userIdQ       = q.userId        || '';
    const tradeAcctQ    = q.tradeAccountId || '';
    const walletAddrQ   = q.walletAddress  || '';
    const current       = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize      = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset        = (current - 1) * pageSize;

    // 全局 KPI（不受搜索条件影响）
    const [globalBalance] = await Promise.all([
      db.select({
        totalBalance: sql<string>`CAST(COALESCE(SUM(CAST(balance AS REAL)), 0) AS TEXT)`,
        totalFrozen:  sql<string>`CAST(COALESCE(SUM(CAST(frozen_balance AS REAL)), 0) AS TEXT)`,
        userCount:    sql<number>`COUNT(*)`,
      }).from(userBalances).all(),
    ]);

    const globalTotalBalance = parseFloat(globalBalance[0]?.totalBalance ?? '0') / 1e6;
    const globalTotalFrozen  = parseFloat(globalBalance[0]?.totalFrozen  ?? '0') / 1e6;
    const globalUserCount    = Number(globalBalance[0]?.userCount ?? 0);

    // 分页查询 user_balances
    const conditions: any[] = [];
    if (userIdQ)     conditions.push(likeOrExact(userBalances.userId,         userIdQ));
    if (tradeAcctQ)  conditions.push(likeOrExact(userBalances.tradeAccountId, tradeAcctQ));
    if (walletAddrQ) conditions.push(likeOrExact(userBalances.tradeAccountId, walletAddrQ));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRow] = await Promise.all([
      db.select().from(userBalances).where(whereClause)
        .orderBy(desc(userBalances.lastUpdated))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(userBalances).where(whereClause).get(),
    ]);

    const total = Number(countRow?.total ?? 0);

    const records = rows.map((r) => {
      const balance = parseFloat(r.balance ?? '0') / 1e6;
      const frozen  = parseFloat(r.frozenBalance ?? '0') / 1e6;
      return {
        userId:          r.userId,
        tradeAccountId:  r.tradeAccountId,
        walletAddress:   r.tradeAccountId,
        availableBalance: balance.toFixed(4),
        positionMargin:  frozen.toFixed(4),
        unrealizedPnl:   '0.0000',
        status:          'active',
        updatedAt:       r.lastUpdated,
      };
    });

    return c.json({
      success: true,
      data: {
        summary: {
          totalOnchainBalance: globalTotalBalance.toFixed(4),
          totalPositionMargin: globalTotalFrozen.toFixed(4),
          totalUnrealizedPnl:  '0.0000',
          totalUserCount:      globalUserCount,
        },
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
      },
    });
  } catch (err: any) {
    console.error('[user/assetList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// LP池监控 — 时序图数据
// ================================================================

/**
 * GET /assets/lpMonitor/timeSeries
 * LP池监控折线图数据
 * Query: period=day|month|year, year=2026, month=1（仅 period=day 时有效）
 * 返回: [{time, lockedMargin, realizedPnl}]
 */
tradePaymentRoutes.get('/assets/lpMonitor/timeSeries', async (c) => {
  try {
    const db     = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q      = c.req.query();
    const period = (q.period || 'month') as 'day' | 'month' | 'year';
    const year   = parseInt(q.year  || String(new Date().getFullYear()), 10);
    const month  = parseInt(q.month || String(new Date().getMonth() + 1), 10);

    // 计算时间范围
    let startMs: number;
    let endMs: number;
    let bucketSql: string;

    if (period === 'day') {
      // 指定年月内按天分组
      const start = new Date(year, month - 1, 1);
      const end   = new Date(year, month, 1);
      startMs  = start.getTime();
      endMs    = end.getTime();
      bucketSql = `strftime('%Y-%m-%d', datetime(traded_at / 1000, 'unixepoch'))`;
    } else if (period === 'month') {
      // 指定年内按月分组
      const start = new Date(year, 0, 1);
      const end   = new Date(year + 1, 0, 1);
      startMs  = start.getTime();
      endMs    = end.getTime();
      bucketSql = `strftime('%Y-%m', datetime(traded_at / 1000, 'unixepoch'))`;
    } else {
      // 过去5年按年分组
      const start = new Date(year - 4, 0, 1);
      const end   = new Date(year + 1, 0, 1);
      startMs  = start.getTime();
      endMs    = end.getTime();
      bucketSql = `strftime('%Y', datetime(traded_at / 1000, 'unixepoch'))`;
    }

    const rows = await db
      .select({
        timeBucket:    sql<string>`${sql.raw(bucketSql)}`,
        type:          userTransactions.type,
        totalAmount:   sql<string>`CAST(SUM(ABS(CAST(amount AS REAL))) AS TEXT)`,
      })
      .from(userTransactions)
      .where(and(
        inArray(userTransactions.type, ['open_position', 'close_position']),
        gte(userTransactions.tradedAt, startMs),
        lt(userTransactions.tradedAt, endMs),
      ))
      .groupBy(sql`${sql.raw(bucketSql)}`, userTransactions.type)
      .orderBy(sql`${sql.raw(bucketSql)}`)
      .all();

    // 合并 open / close 到同一时间桶
    const bucketMap: Record<string, { lockedMargin: number; realizedPnl: number }> = {};
    for (const r of rows) {
      if (!bucketMap[r.timeBucket]) bucketMap[r.timeBucket] = { lockedMargin: 0, realizedPnl: 0 };
      const bucket = bucketMap[r.timeBucket]!;
      const v = parseFloat(r.totalAmount ?? '0') || 0;
      if (r.type === 'open_position')  bucket.lockedMargin += v;
      if (r.type === 'close_position') bucket.realizedPnl  += v;
    }

    const series = Object.entries(bucketMap).map(([time, vals]) => ({
      time,
      lockedMargin: vals.lockedMargin.toFixed(4),
      realizedPnl:  vals.realizedPnl.toFixed(4),
    }));

    return c.json({ success: true, data: { period, year, month, series } });
  } catch (err: any) {
    console.error('[assets/lpMonitor/timeSeries] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// 创世/未发行储备账户——999,999,989.8 总供应量里 999,990,000 从未动过，躺在这个地址，
// 不是"流通"的一部分。
const MUSD_GENESIS_RESERVE_ADDRESS = '8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y';

interface MusdOnchainHolder {
  address: string; balance: number;
  userId: string | null; firstMintAt: number | null;
  totalMinted: number; totalBurned: number;
}

/**
 * 枚举链上全部 MUSD 持有者（getProgramAccounts 按 mint 过滤 Token Program 账户），
 * 而不是从 musd_tasks 反推"谁应该持有"。
 * 现至少 2 个地址持有的
 * MUSD（496.75、25.0）完全来自 activity/issue 类型的直接转账，从未在 musd_tasks。
 * userId 归属：从 musd_tasks.userAddress 反查，查不到的地址仍然保留在列表里
 */
async function fetchAllMusdOnchainHolders(env: Env, db: ReturnType<typeof drizzle>): Promise<MusdOnchainHolder[]> {
  const solRpcUrl = env.ANKR_API_KEY ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}` : 'https://api.mainnet-beta.solana.com';
  const resp = await fetch(solRpcUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'getProgramAccounts',
      params: [
        'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        { encoding: 'jsonParsed', filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: MUSD_MINT_ADDRESS } }] },
      ],
    }),
  });
  const data = await resp.json() as any;
  if (data.error) throw new Error(`getProgramAccounts: ${JSON.stringify(data.error)}`);

  const onchain: Array<{ owner: string; balance: number }> = (data.result ?? [])
    .map((acc: any) => ({
      owner: acc.account?.data?.parsed?.info?.owner as string,
      balance: parseFloat(acc.account?.data?.parsed?.info?.tokenAmount?.uiAmountString ?? '0'),
    }))
    .filter((x: any) => x.owner && x.owner !== MUSD_GENESIS_RESERVE_ADDRESS && x.balance > 0);

  // musd_tasks 反查 userId + 首次发放时间 + 历史 mint/burn（仅作展示参考，不再是余额来源）
  const taskRows = await db.select({
    userId: musdTasks.userId, userAddress: musdTasks.userAddress,
    type: musdTasks.type, executedAt: musdTasks.executedAt, amount: musdTasks.amount,
  }).from(musdTasks).where(eq(musdTasks.status, 'confirmed')).all();
  const byAddress: Record<string, { userId: string | null; minted: number; burned: number; firstMintAt: number | null }> = {};
  for (const r of taskRows) {
    const addr = r.userAddress ?? '';
    if (!addr) continue;
    if (!byAddress[addr]) byAddress[addr] = { userId: r.userId, minted: 0, burned: 0, firstMintAt: null };
    const b = byAddress[addr]!;
    const amt = parseFloat(r.amount ?? '0') || 0;
    if (r.type === 'mint') {
      b.minted += amt;
      if (r.executedAt != null && (b.firstMintAt == null || r.executedAt < b.firstMintAt)) b.firstMintAt = r.executedAt;
    }
    if (r.type === 'burn') b.burned += amt;
  }

  return onchain.map((h) => {
    const meta = byAddress[h.owner];
    return {
      address: h.owner, balance: h.balance,
      userId: meta?.userId ?? null, firstMintAt: meta?.firstMintAt ?? null,
      totalMinted: meta?.minted ?? 0, totalBurned: meta?.burned ?? 0,
    };
  });
}

// ================================================================
// MUSD 监控
// ================================================================

/**
 * GET /assets/musd
 * MUSD 监控概览：钱包地址、流通量、累计发放/回收、待回收、持有用户数、
 * 代理商返佣支出、活动发放、用户钱包余额
 */
tradePaymentRoutes.get('/assets/musd', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

    const [mintedRows, burnedRows, pendingBurnRows, agentRebateRows, activityRows, settlementRows, settlement7dRows, typeRows, type7dRows, statusRows] = await Promise.all([
      // 累计发放（confirmed mint）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(musdTasks).where(and(eq(musdTasks.type, 'mint'), eq(musdTasks.status, 'confirmed'))).all(),

      // 累计回收（confirmed burn）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(musdTasks).where(and(eq(musdTasks.type, 'burn'), eq(musdTasks.status, 'confirmed'))).all(),

      // 待回收（pending burn）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(musdTasks)
        .where(and(
          eq(musdTasks.type, 'burn'),
          inArray(musdTasks.status, ['pending_packing', 'packing_success', 'on_chain_confirming'])
        ))
        .all(),

      // 代理商返佣支出（confirmed agent_rebate 流水合计）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(musdTransactions).where(and(eq(musdTransactions.type, 'agent_rebate'), eq(musdTransactions.status, 'confirmed'))).all(),

      // 活动发放（confirmed activity 流水合计）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(musdTransactions).where(and(eq(musdTransactions.type, 'activity'), eq(musdTransactions.status, 'confirmed'))).all(),

      // LD 结算：盈亏、库存费、手续费在同一笔链上流水内轧差，不拆成独立流水
      db.select({
        total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        count: sql<number>`COUNT(*)`,
      }).from(musdTransactions).where(and(
        eq(musdTransactions.type, 'trade_settlement'),
        eq(musdTransactions.status, 'confirmed'),
      )).all(),

      db.select({
        total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        count: sql<number>`COUNT(*)`,
      }).from(musdTransactions).where(and(
        eq(musdTransactions.type, 'trade_settlement'),
        eq(musdTransactions.status, 'confirmed'),
        gte(musdTransactions.tradedAt, Date.now() - 7 * 24 * 60 * 60 * 1000),
      )).all(),

      // 按类型交易量（原型「按类型的交易量」：入金/出金/交易结算/代理返佣/活动）
      db.select({
        type: musdTransactions.type,
        total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        count: sql<number>`COUNT(*)`,
      }).from(musdTransactions)
        .where(eq(musdTransactions.status, 'confirmed'))
        .groupBy(musdTransactions.type).all(),

      db.select({
        type: musdTransactions.type,
        total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        count: sql<number>`COUNT(*)`,
      }).from(musdTransactions)
        .where(and(
          eq(musdTransactions.status, 'confirmed'),
          gte(musdTransactions.tradedAt, Date.now() - 7 * 24 * 60 * 60 * 1000),
        ))
        .groupBy(musdTransactions.type).all(),

      // 状态分布（原型「链上交易成功率」：异常笔数/在途笔数）
      db.select({
        status: musdTransactions.status,
        count: sql<number>`COUNT(*)`,
      }).from(musdTransactions).groupBy(musdTransactions.status).all(),
    ]);

    const toNum = (v: string | null | undefined) => parseFloat(v ?? '0') || 0;
    const fmt6  = (n: number) => (n / 1e6).toFixed(4);

    const totalMinted   = toNum(mintedRows[0]?.total);
    const totalBurned   = toNum(burnedRows[0]?.total);
    const pendingBurn   = toNum(pendingBurnRows[0]?.total);
    const agentRebate   = toNum(agentRebateRows[0]?.total);
    const activityIssued = toNum(activityRows[0]?.total);
    const settlementTotal = toNum(settlementRows[0]?.total);
    const settlement7d = toNum(settlement7dRows[0]?.total);

    // 按类型交易量（金额单位：微单位 → 折算为可读小数）
    const typeTotalMap = new Map<string, number>();
    const typeCountMap = new Map<string, number>();
    const type7dTotalMap = new Map<string, number>();
    const type7dCountMap = new Map<string, number>();
    for (const row of typeRows) {
      if (!row.type) continue;
      typeTotalMap.set(row.type, (typeTotalMap.get(row.type) ?? 0) + toNum(row.total));
      typeCountMap.set(row.type, (typeCountMap.get(row.type) ?? 0) + Number(row.count ?? 0));
    }
    for (const row of type7dRows) {
      if (!row.type) continue;
      type7dTotalMap.set(row.type, (type7dTotalMap.get(row.type) ?? 0) + toNum(row.total));
      type7dCountMap.set(row.type, (type7dCountMap.get(row.type) ?? 0) + Number(row.count ?? 0));
    }
    const typeRow = (type: string, label: string) => ({
      type,
      label,
      amount: ((typeTotalMap.get(type) ?? 0) / 1e6).toFixed(4),
      count: typeCountMap.get(type) ?? 0,
      amount7d: ((type7dTotalMap.get(type) ?? 0) / 1e6).toFixed(4),
      count7d: type7dCountMap.get(type) ?? 0,
    });
    const typeBreakdown = [
      typeRow('issue', '入金'),
      typeRow('recycle', '出金'),
      typeRow('treasury_topup', 'Treasury 自动补水'),
      typeRow('trade_settlement', '交易结算'),
      typeRow('agent_rebate', '代理商返佣提现'),
      typeRow('activity', '活动'),
      typeRow('adjustment', '调账'),
      typeRow('other', '其他'),
    ].filter((row) => row.count > 0 || Number(row.amount) > 0 || row.count7d > 0);

    // 链上交易成功率：终态 confirmed / 全部非在途
    const statusCountMap = new Map<string, number>();
    for (const row of statusRows) statusCountMap.set(row.status ?? '', Number(row.count ?? 0));
    const confirmedCount = statusCountMap.get('confirmed') ?? 0;
    const failedCount = statusCountMap.get('confirmation_failed') ?? 0;
    const pendingCount = (statusCountMap.get('pending_packing') ?? 0)
      + (statusCountMap.get('packing_success') ?? 0)
      + (statusCountMap.get('on_chain_confirming') ?? 0);
    const settledCount = confirmedCount + failedCount;
    const successRate = settledCount > 0 ? (confirmedCount / settledCount) * 100 : null;

    // 流通总量/用户钱包余额/持有人数：全部改用链上真实持有者枚举（getProgramAccounts
    // 按 mint 过滤），不再依赖 musd_tasks 账本推算——账本会漏记 activity/issue
    // 类直接转账的收款地址。
    const allHolders = await fetchAllMusdOnchainHolders(c.env, db);
    // 平台口径 = 五钱包 + 内部地址（老工作空间金库/注资中转），二者都不算"用户持有"；
    // "用户钱包余额/持有人数"只统计能映射到平台用户（musd_tasks 反查出 userId）的地址，
    // 映射不到的链上持有单独归入 unattributedBalance，不混进用户口径。
    const configuredMusdWallets = await db.select({ type: platformWallets.type, address: platformWallets.address })
      .from(platformWallets)
      .where(inArray(platformWallets.type, ['musd_manager', 'musd_ld', 'musd_agent', 'musd_activity']))
      .all();
    const platformAddrSet = new Set([
      ...configuredMusdWallets.map((wallet) => wallet.address),
      ...(c.env.MUSD_TREASURY_WALLET_ADDRESS ? [c.env.MUSD_TREASURY_WALLET_ADDRESS] : []),
      ...MUSD_WALLETS.map((w) => w.address),
      ...MUSD_INTERNAL_ADDRESSES,
    ]);
    const nonPlatform = allHolders.filter((h) => !platformAddrSet.has(h.address));
    const userHolders = nonPlatform.filter((h) => h.userId != null);
    const platformTotal = allHolders.filter((h) => platformAddrSet.has(h.address)).reduce((s, h) => s + h.balance, 0);
    const userWalletBalance = userHolders.reduce((s, h) => s + h.balance, 0);
    const unattributedBalance = nonPlatform.filter((h) => h.userId == null).reduce((s, h) => s + h.balance, 0);
    const circulation = platformTotal + userWalletBalance + unattributedBalance; // = 全部持有者（不含创世未发行储备）之和
    const holderCount = userHolders.length;

    type MusdWalletRecord = { type: string; walletName: string | null; note: string | null; address: string | null; balance: number | null; error: string | null };
    const musdWalletTypes = ['musd_manager', 'musd_ld', 'musd_agent', 'musd_activity'] as const;
    const walletService = createWalletService(c.env);
    const musdWallets: MusdWalletRecord[] = await Promise.all(musdWalletTypes.map(async (type): Promise<MusdWalletRecord> => {
      const wallet = await db.select().from(platformWallets)
        .where(eq(platformWallets.type, type)).limit(1).get();
      if (!wallet) return { type, walletName: null, note: null, address: null, balance: null, error: 'wallet not configured' };
      try {
        const balance = await walletService.getBalance(
          wallet.safeheronWalletId ?? wallet.walletId,
          'MUSD_SPLTOKEN_SOLANA_MAINNET',
        );
        return {
          type,
          walletName: wallet.walletName,
          note: wallet.walletPurpose ?? null,
          address: wallet.address,
          balance: balance ? Number.parseFloat(balance.availableBalance ?? balance.balance ?? '0') || 0 : 0,
          error: balance ? null : 'MUSD coin not configured on Safeheron wallet',
        };
      } catch (error: any) {
        return { type, walletName: wallet.walletName, note: wallet.walletPurpose ?? null, address: wallet.address, balance: null, error: error?.message ?? 'balance query failed' };
      }
    }));
    if (c.env.MUSD_TREASURY_WALLET_ADDRESS) {
      const treasuryAddress = c.env.MUSD_TREASURY_WALLET_ADDRESS;
      let treasuryBalance: number | null = null;
      let treasuryError: string | null = null;
      try {
        const holder = allHolders.find((item) => item.address === treasuryAddress);
        treasuryBalance = holder?.balance ?? 0;
      } catch (error: any) {
        treasuryError = error?.message ?? 'treasury balance query failed';
      }
      musdWallets.push({ type: 'musd_treasury', walletName: 'MUSD Directory', note: '自动调拨资金源', address: treasuryAddress, balance: treasuryBalance, error: treasuryError });
    }

    // 近 7 日出账：按钱包 as from 地址汇总 confirmed 流水（原型钱包明细「近 7 日出账」列）
    const outflow7dCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const outflowRows = await db.select({
      fromAddress: musdTransactions.fromAddress,
      total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
    }).from(musdTransactions)
      .where(and(eq(musdTransactions.status, 'confirmed'), gte(musdTransactions.tradedAt, outflow7dCutoff)))
      .groupBy(musdTransactions.fromAddress).all();
    const outflowByAddr = new Map<string, number>();
    for (const row of outflowRows) {
      if (!row.fromAddress) continue;
      outflowByAddr.set(row.fromAddress, (outflowByAddr.get(row.fromAddress) ?? 0) + toNum(row.total));
    }
    const safeheronStorage = musdWallets.reduce((sum, wallet) => sum + (wallet.balance ?? 0), 0);
    const ldWalletAddress = musdWallets.find((wallet) => wallet.type === 'musd_ld')?.address ?? null;
    const settlementDirectionRows = ldWalletAddress ? await db.select({
      direction: sql<string>`CASE WHEN ${musdTransactions.fromAddress} = ${ldWalletAddress} THEN 'to_user' WHEN ${musdTransactions.toAddress} = ${ldWalletAddress} THEN 'to_ld' ELSE 'other' END`,
      total: sql<string>`CAST(COALESCE(SUM(CAST(${musdTransactions.amount} AS REAL)), 0) AS TEXT)`,
      count: sql<number>`COUNT(*)`,
    }).from(musdTransactions).where(and(
      eq(musdTransactions.type, 'trade_settlement'),
      eq(musdTransactions.status, 'confirmed'),
    )).groupBy(sql`CASE WHEN ${musdTransactions.fromAddress} = ${ldWalletAddress} THEN 'to_user' WHEN ${musdTransactions.toAddress} = ${ldWalletAddress} THEN 'to_ld' ELSE 'other' END`).all() : [];
    const directionMap = new Map(settlementDirectionRows.map((row) => [row.direction, row]));
    const toUserSettlement = toNum(directionMap.get('to_user')?.total);
    const toLdSettlement = toNum(directionMap.get('to_ld')?.total);
    const { walletRecords: reserveWalletRecords } = await fetchAssetStatWalletRecords(c.env);
    const realUReserve = reserveWalletRecords.reduce((sum, wallet) => sum + wallet.totalUsd, 0);
    const reserveCoverageRate = userWalletBalance > 0 ? (realUReserve / userWalletBalance) * 100 : null;
    // 原型钱包明细「占 Safeheron 存储」列：单钱包余额 / Safeheron 存储合计（%）。
    // 余额查询失败（balance=null）时该行占比无意义，返回 null 由前端展示 '--'。
    const musdWalletsWithOutflow = musdWallets.map((w) => ({
      ...w,
      outflow7d: w.address && outflowByAddr.has(w.address)
        ? ((outflowByAddr.get(w.address) ?? 0) / 1e6).toFixed(4)
        : '0.0000',
      sharePercent: w.balance != null && safeheronStorage > 0
        ? ((w.balance / safeheronStorage) * 100).toFixed(1)
        : null,
    }));

    return c.json({
      success: true,
      data: {
        walletAddress:       MUSD_MINT_ADDRESS,
        circulation:         circulation.toFixed(4), // 链上真实持有者总和（不含创世未发行储备）
        totalIssued:         circulation.toFixed(4),
        platformBalance:     platformTotal.toFixed(4),
        circulationPercent:  circulation > 0 ? (((userWalletBalance + unattributedBalance) / circulation) * 100).toFixed(2) : '0.00',
        platformPercent:     circulation > 0 ? ((platformTotal / circulation) * 100).toFixed(2) : '0.00',
        totalMinted:         fmt6(totalMinted),
        totalBurned:         fmt6(totalBurned),
        netIssued:           fmt6(totalMinted - totalBurned),
        realUReserve:        realUReserve.toFixed(4),
        reserveCoverageRate: reserveCoverageRate == null ? null : `${reserveCoverageRate.toFixed(2)}%`,
        pendingBurn:         fmt6(pendingBurn),
        holderCount,
        agentRebate:         fmt6(agentRebate),
        activityIssued:      fmt6(activityIssued),
        settlement: {
          total: fmt6(settlementTotal),
          amount: fmt6(settlementTotal),
          grossAmount: fmt6(settlementTotal),
          netAmount: fmt6(toUserSettlement - toLdSettlement),
          last7d: fmt6(settlement7d),
          amount7d: fmt6(settlement7d),
          count: Number(settlementRows[0]?.count ?? 0),
          last7dCount: Number(settlement7dRows[0]?.count ?? 0),
          avgAmount: Number(settlementRows[0]?.count ?? 0) > 0
            ? fmt6(settlementTotal / Number(settlementRows[0]?.count ?? 1))
            : '0.0000',
          toUserAmount: fmt6(toUserSettlement),
          toUserCount: Number(directionMap.get('to_user')?.count ?? 0),
          toLdAmount: fmt6(toLdSettlement),
          toLdCount: Number(directionMap.get('to_ld')?.count ?? 0),
          source: 'musd_transactions',
          window: 'rolling_168h',
        },
        wallets: musdWalletsWithOutflow,
        safeheronStorage: safeheronStorage.toFixed(4),
        userWalletBalance:   userWalletBalance.toFixed(4), // 仅平台内用户（userId 可映射）的链上持有
        unattributedBalance: unattributedBalance.toFixed(4), // 映射不到用户的链上持有（测试期/外部地址）
        typeBreakdown,   // 按类型交易量：入金/出金/Treasury 自动补水/交易结算/代理返佣/活动/其他
        successRate:     successRate == null ? null : successRate.toFixed(1), // 链上交易成功率（%）
        onchainStats: { confirmedCount, failedCount, pendingCount },
        updatedAt:           Date.now(),
      },
    });
  } catch (err: any) {
    console.error('[assets/musd] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** GET /assets/musd/auto-topup — Treasury → 四个 MUSD 平台钱包自动调拨配置与最近审计。 */
tradePaymentRoutes.get('/assets/musd/auto-topup', async (c) => {
  try {
    return c.json({ success: true, data: await getMusdTreasuryTopupOverview(c.env) });
  } catch (err: any) {
    console.error('[assets/musd/auto-topup] error:', err);
    return c.json({ success: false, code: 500, msg: err.message }, 500);
  }
});

/**
 * POST /assets/musd/auto-topup/save
 * 仅保存规则，资金动作由下一轮 10 分钟 cron 执行。
 * Body: { walletType, enabled, threshold, targetBalance, maxOnce }
 */
tradePaymentRoutes.post('/assets/musd/auto-topup/save', async (c) => {
  try {
    const body = await c.req.json() as Record<string, unknown>;
    const walletType = String(body.walletType ?? '').trim();
    if (!isMusdTreasuryTargetType(walletType)) {
      return c.json({ success: false, code: 400, msg: 'walletType must be musd_manager, musd_ld, musd_agent or musd_activity' }, 400);
    }
    if (typeof body.enabled !== 'boolean') {
      return c.json({ success: false, code: 400, msg: 'enabled must be boolean' }, 400);
    }
    const required = ['threshold', 'targetBalance', 'maxOnce'] as const;
    for (const key of required) {
      if (body[key] == null || String(body[key]).trim() === '') {
        return c.json({ success: false, code: 400, msg: `${key} is required` }, 400);
      }
    }
    const saved = await saveMusdTreasuryTopupRule(c.env, {
      walletType,
      enabled: body.enabled,
      threshold: String(body.threshold).trim(),
      targetBalance: String(body.targetBalance).trim(),
      maxOnce: String(body.maxOnce).trim(),
    }, c.req.header('X-Operator-Token') || 'admin-api');
    return c.json({ success: true, data: saved });
  } catch (err: any) {
    const validation = /must be|unsupported|greater than/.test(String(err?.message ?? ''));
    console.error('[assets/musd/auto-topup/save] error:', err);
    return c.json({ success: false, code: validation ? 400 : 500, msg: err.message }, validation ? 400 : 500);
  }
});

/**
 * POST /assets/musd/auto-topup/run
 * 管理端手动触发一次与 cron 完全相同的巡检。接口不接收来源、目标或金额参数；
 * 仅执行 D1 中已开启的四个固定 Vault 规则，并复用在途去重与 customerRefId 幂等。
 */
tradePaymentRoutes.post('/assets/musd/auto-topup/run', async (c) => {
  try {
    const results = await checkAndTopUpMusdWallets(c.env);
    return c.json({ success: true, data: { results, executedAt: Date.now() } });
  } catch (err: any) {
    console.error('[assets/musd/auto-topup/run] error:', err);
    return c.json({ success: false, code: 500, msg: err.message }, 500);
  }
});

/**
 * GET /assets/musd/transactions
 * MUSD 交易记录分页列表（Tab1: 交易记录）
 * Query: signature, txHash, fromAddress, toAddress, type, status, current, pageSize
 *   type: issue(发放) | recycle(回收) | treasury_topup(Treasury 自动补水) | trade_settlement(交易结算) |
 *         agent_rebate(代理商返佣提现) | activity(活动支出) | other(其他)
 */
tradePaymentRoutes.get('/assets/musd/transactions', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const signatureQ = q.signature   || '';
    const txHashQ    = q.txHash      || '';
    const fromQ      = q.fromAddress || '';
    const toQ        = q.toAddress   || '';
    const typeQ      = q.type        || '';
    const statusQ    = q.status      || '';
    // 原型「用户ID」筛选：musd_transactions 是链上流水表（地址维度，无 userId 列），
    // 按用户查 = 先把 userId/tradeAccountId 解析成该用户的 MUSD 钱包地址集合
    // （musd_deposit.musd_address + musd_tasks.user_address 两个来源合并），再按 from/to 命中。
    const userQ      = (q.userId || q.tradeAccountId || '').trim();
    const startTime  = q.startTime ? parseInt(q.startTime, 10) : null; // tradedAt >=（ms）
    const endTime    = q.endTime   ? parseInt(q.endTime,   10) : null; // tradedAt <=（ms）
    const current    = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize   = Math.min(q.exportMode === 'csv' ? CSV_EXPORT_MAX_ROWS : 100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset     = (current - 1) * pageSize;

    const conditions: any[] = [];
    if (signatureQ) conditions.push(likeOrExact(musdTransactions.signature,   signatureQ));
    if (txHashQ)    conditions.push(likeOrExact(musdTransactions.txHash,      txHashQ));
    if (fromQ)      conditions.push(likeOrExact(musdTransactions.fromAddress, fromQ));
    if (toQ)        conditions.push(likeOrExact(musdTransactions.toAddress,   toQ));
    if (typeQ)      conditions.push(eq(musdTransactions.type,   typeQ));
    if (statusQ)    conditions.push(eq(musdTransactions.status, statusQ));
    if (startTime != null && Number.isFinite(startTime)) conditions.push(gte(musdTransactions.tradedAt, startTime));
    if (endTime   != null && Number.isFinite(endTime))   conditions.push(lte(musdTransactions.tradedAt, endTime));
    if (userQ) {
      const [depAddrRows, taskAddrRows] = await Promise.all([
        db.select({ addr: musdDeposits.musdAddress }).from(musdDeposits)
          .where(like(musdDeposits.tradeAccountId, `%${userQ}%`))
          .groupBy(musdDeposits.musdAddress).limit(50).all(),
        db.select({ addr: musdTasks.userAddress }).from(musdTasks)
          .where(like(musdTasks.userId, `%${userQ}%`))
          .groupBy(musdTasks.userAddress).limit(50).all(),
      ]);
      const userAddrs = [...new Set([...depAddrRows, ...taskAddrRows].map((r) => r.addr).filter((a): a is string => !!a))];
      const userConditions: any[] = [likeOrExact(musdTransactions.tradeAccountId, userQ)];
      if (userAddrs.length) {
        userConditions.push(
          inArray(musdTransactions.fromAddress, userAddrs),
          inArray(musdTransactions.toAddress, userAddrs),
        );
      }
      conditions.push(or(...userConditions));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRow, summaryRow] = await Promise.all([
      db.select().from(musdTransactions).where(whereClause)
        .orderBy(desc(musdTransactions.tradedAt))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(musdTransactions).where(whereClause).get(),
      db.select({
        totalAmount: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        totalGasFee: sql<string>`CAST(COALESCE(SUM(CAST(gas_fee AS REAL)), 0) AS TEXT)`,
        confirmedCount: sql<number>`SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END)`,
      }).from(musdTransactions).where(whereClause).get(),
    ]);

    const total = Number(countRow?.total ?? 0);
    const gasPricing = await getNativeGasPriceSnapshot(c.env, ['SOL']);
    const totalGasFee = new Decimal(summaryRow?.totalGasFee ?? '0');
    const totalGasFeeUsd = totalGasFee.isZero()
      ? '0.0000'
      : gasAmountToUsd(totalGasFee.toString(), 'SOL', gasPricing, 4);

    const addresses = [...new Set(rows.flatMap((row) => [row.fromAddress, row.toAddress]).filter((value): value is string => Boolean(value)))];
    const txHashes = [...new Set(rows.flatMap((row) => [row.txHash, row.signature]).filter((value): value is string => Boolean(value)))];
    // 导出可达 10k 行，不能生成 `IN (?, ?, ...)`：D1 绑定参数上限会在普通分页之外爆掉。
    // 用一个 JSON 数组参数 + json_each 展开，页面和导出保持同一套关联补全口径。
    const addressJson = JSON.stringify(addresses);
    const txHashJson = JSON.stringify(txHashes);
    const d1 = c.env.D1_SAFEHERON_DATABASE!;
    const [namedWalletsResult, depositUsersResult, taskUsersResult, relatedTasksResult] = await Promise.all([
      addresses.length ? d1.prepare(`
        SELECT address, wallet_name AS walletName, type
        FROM platform_wallets
        WHERE address IN (SELECT value FROM json_each(?1))
      `).bind(addressJson).all<{ address: string; walletName: string | null; type: string }>() : { results: [] },
      addresses.length ? d1.prepare(`
        SELECT musd_address AS address, trade_account_id AS tradeAccountId
        FROM musd_deposit
        WHERE musd_address IN (SELECT value FROM json_each(?1))
        GROUP BY musd_address, trade_account_id
      `).bind(addressJson).all<{ address: string; tradeAccountId: string | null }>() : { results: [] },
      addresses.length ? d1.prepare(`
        SELECT user_address AS address, user_id AS tradeAccountId
        FROM musd_tasks
        WHERE user_address IN (SELECT value FROM json_each(?1))
        GROUP BY user_address, user_id
      `).bind(addressJson).all<{ address: string | null; tradeAccountId: string | null }>() : { results: [] },
      txHashes.length ? d1.prepare(`
        SELECT tx_hash AS txHash, related_order_id AS relatedOrderId, user_id AS tradeAccountId
        FROM musd_tasks
        WHERE tx_hash IN (SELECT value FROM json_each(?1))
      `).bind(txHashJson).all<{ txHash: string | null; relatedOrderId: string | null; tradeAccountId: string | null }>() : { results: [] },
    ]);
    const namedWallets = namedWalletsResult.results;
    const depositUsers = depositUsersResult.results;
    const taskUsers = taskUsersResult.results;
    const relatedTasks = relatedTasksResult.results;
    const walletNameByAddress = new Map(namedWallets.map((wallet) => [wallet.address, wallet.walletName ?? wallet.type]));
    if (c.env.MUSD_TREASURY_WALLET_ADDRESS) {
      walletNameByAddress.set(c.env.MUSD_TREASURY_WALLET_ADDRESS, 'MUSD Treasury');
    }
    const userByAddress = new Map<string, string>();
    for (const row of [...depositUsers, ...taskUsers]) {
      if (row.address && row.tradeAccountId && !userByAddress.has(row.address)) userByAddress.set(row.address, row.tradeAccountId);
    }
    const taskByTxHash = new Map(relatedTasks.filter((row) => row.txHash).map((row) => [row.txHash!, row]));

    const statusLabel: Record<string, string> = {
      pending_packing:      '待打包',
      packing_failed:       '打包失败',
      packing_success:      '打包成功待确认',
      on_chain_confirming:  '链上确认中',
      confirmed:            '确认完成',
      confirmation_failed:  '确认失败',
    };
    const typeLabel: Record<string, string> = {
      issue:        '发放',
      recycle:      '回收',
      treasury_topup: 'Treasury 自动补水',
      trade_settlement: '交易结算',
      agent_rebate: '代理商返佣提现',
      activity:     '活动支出',
      adjustment:   '调账',
      other:        '其他',
    };

    const records = rows.map((r) => {
      const relatedTask = taskByTxHash.get(r.txHash ?? r.signature);
      const tradeAccountId = r.tradeAccountId
        ?? relatedTask?.tradeAccountId
        ?? (r.toAddress ? userByAddress.get(r.toAddress) : null)
        ?? (r.fromAddress ? userByAddress.get(r.fromAddress) : null)
        ?? null;
      return {
      id:          r.id,
      signature:   r.signature,
      txHash:      r.txHash,
      fromAddress: r.fromAddress,
      toAddress:   r.toAddress,
      fromWalletName: r.fromAddress ? (walletNameByAddress.get(r.fromAddress) ?? (userByAddress.has(r.fromAddress) ? '用户 MUSD 钱包' : null)) : null,
      toWalletName: r.toAddress ? (walletNameByAddress.get(r.toAddress) ?? (userByAddress.has(r.toAddress) ? '用户 MUSD 钱包' : null)) : null,
      userId:      tradeAccountId,
      tradeAccountId,
      relatedOrderId: r.relatedOrderId ?? relatedTask?.relatedOrderId ?? null,
      amount:      (parseFloat(r.amount ?? '0') / 1e6).toFixed(4),
      gasFee:      r.gasFee,
      gasFeeUsd:   r.gasFee == null ? null : gasAmountToUsd(r.gasFee, 'SOL', gasPricing, 4),
      gasPriceUsd: gasPricing.pricesUsd.SOL ?? null,
      memo:        r.memo,
      memoDetail:  parseMusdMemoDetail(r.memo),
      type:        r.type,
      uiType:      r.type ? (typeLabel[r.type] ?? r.type) : null,
      status:      r.status,
      uiStatus:    statusLabel[r.status] ?? r.status,
      tradedAt:    r.tradedAt,
      };
    });

    return c.json({
      success: true,
      data: {
        records, total, current, pageSize, pages: Math.ceil(total / pageSize),
        summary: {
          totalAmount: new Decimal(summaryRow?.totalAmount ?? '0').div(1e6).toFixed(4),
          totalGasFee: totalGasFee.toFixed(8),
          totalGasFeeUsd,
          confirmedCount: Number(summaryRow?.confirmedCount ?? 0),
        },
        pricing: gasPricing,
      },
    });
  } catch (err: any) {
    console.error('[assets/musd/transactions] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /assets/musd/transactions/retry
 * MUSD 交易「重发」（V4.4 原型交易明细行操作，仅失败终态行可用）。
 * Body: { id? , signature? }（至少一个）
 *
 * ⚠️ 资金安全设计（防双铸三重闸门）：
 *   1. 只接受 status ∈ {packing_failed, confirmation_failed} 的行；重发前先查链上
 *      getSignatureStatuses——若签名其实已确认（cron 误判/30min 窗口误伤），只把记录治愈为
 *      confirmed，绝不重发。
 *   2. 只支持 type=issue（入金发放，musd_manager Safeheron 路径）：按 musd_deposit 行重发，
 *      要求该行未 confirmed/merged 且原 Safeheron 交易为 failed/rejected 终态。回收/结算/划转
 *      走各自的幂等补救通道（musd-refund、结算重放），本接口一律 400 拒绝。
 *   3. 重发 = 新 txKey 走 issueMusdToUser 原路发放 + 原子换绑 musd_deposit.safeheron_tx_key，
 *      webhook/兜底轮询按新 key 确认；120s 并发锁防连点。原失败流水记录保留不动。
 */
tradePaymentRoutes.post('/assets/musd/transactions/retry', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const idQ  = body.id != null ? Number(body.id) : null;
    const sigQ = String(body.signature ?? '').trim();
    if (idQ == null && !sigQ) return c.json({ success: false, code: 400, msg: 'id or signature required' }, 400);

    const txRows = await db.select().from(musdTransactions)
      .where(idQ != null ? eq(musdTransactions.id, idQ) : eq(musdTransactions.signature, sigQ))
      .limit(1).all();
    const tx = txRows[0];
    if (!tx) return c.json({ success: false, code: 404, msg: 'MUSD transaction not found' }, 404);

    if (tx.status !== 'packing_failed' && tx.status !== 'confirmation_failed') {
      return c.json({ success: false, code: 400, msg: `仅失败终态（packing_failed/confirmation_failed）的交易可重发，当前状态：${tx.status}` }, 400);
    }

    // 闸门 1：链上复核。签名真实已确认 → 治愈记录，不重发。
    if (tx.signature) {
      try {
        const resp = await fetch(`https://rpc.ankr.com/solana/${c.env.ANKR_API_KEY}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignatureStatuses', params: [[tx.signature], { searchTransactionHistory: true }] }),
        });
        const data = await resp.json() as any;
        const st = data?.result?.value?.[0];
        if (st && !st.err && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
          await db.update(musdTransactions).set({ status: 'confirmed' }).where(eq(musdTransactions.id, tx.id));
          return c.json({ success: true, data: { healed: true, alreadyDone: true, signature: tx.signature, msg: '该交易链上实际已确认，已修正记录状态为 confirmed，未重发' } });
        }
      } catch (e: any) {
        console.warn(`[musd/retry] 链上复核失败（继续按失败处理）: ${e.message}`);
      }
    }

    // 闸门 2：只支持入金发放（issue）路径
    if (tx.type !== 'issue') {
      return c.json({
        success: false, code: 400,
        msg: `type=${tx.type ?? 'unknown'} 的交易不支持后台重发：回收/结算/划转类失败请走对应幂等补救通道（出金退回 musd-refund、结算由 Java 重放、划转由用户重发起），盲目重广播有双发风险`,
      }, 400);
    }

    // 定位 musd_deposit：优先按已回填的 musdTxHash=签名；否则经 safeheron_transactions 反查 txKey
    let dep = tx.signature
      ? (await db.select().from(musdDeposits).where(eq(musdDeposits.musdTxHash, tx.signature)).limit(1).all())[0]
      : undefined;
    if (!dep && tx.signature) {
      const sfRows = await db.select({ txKey: safeheronTransactions.txKey })
        .from(safeheronTransactions)
        .where(eq(safeheronTransactions.txHash, tx.signature)).limit(1).all();
      if (sfRows[0]?.txKey) {
        const oldKey = sfRows[0].txKey;
        dep = (await db.select().from(musdDeposits).where(eq(musdDeposits.safeheronTxKey, oldKey)).limit(1).all())[0];
        // 之前重发过一次的行 safeheron_tx_key 已换绑为 `{base}_rN`，精确匹配不到——按 base 前缀回查。
        // ⚠️ 不能用 LIKE 'prefix%'：D1 对 LIKE 模式长度有 ~50 字符上限（"LIKE or GLOB pattern too
        // complex"，实测 2026-08-20），60 字符 txKey 的前缀必超；改用 substr() 等值比较无此限制。
        if (!dep && oldKey.length > 8) {
          const prefix = oldKey.slice(0, 52);
          dep = (await db.select().from(musdDeposits)
            .where(sql`substr(${musdDeposits.safeheronTxKey}, 1, ${prefix.length}) = ${prefix}`)
            .limit(1).all())[0];
        }
      }
    }
    if (!dep) {
      return c.json({
        success: false, code: 404,
        msg: '未找到该发放交易关联的 musd_deposit 行（可能是历史流水或非入金发放）；请改走「入金补单」按原始入金 TxHash 补发',
      }, 404);
    }
    if (dep.status === 'confirmed' || dep.status === 'merged') {
      return c.json({ success: true, data: { alreadyDone: true, depositTxHash: dep.depositTxHash, musdTxHash: dep.musdTxHash, msg: '该笔发放已完成（可能已由后续重试/补单成功），不可重发' } });
    }
    if (dep.musdIssued === 0) {
      return c.json({ success: false, code: 409, msg: '该行为未达最低入金额的累计中入金，不可单独重发（防双计）' }, 409);
    }

    // 闸门 2b：原 Safeheron 交易必须是失败终态（success 说明 webhook/轮询滞后，等确认即可）
    if (dep.safeheronTxKey) {
      const oldSf = (await db.select({ status: safeheronTransactions.status })
        .from(safeheronTransactions)
        .where(eq(safeheronTransactions.txKey, dep.safeheronTxKey)).limit(1).all())[0];
      if (oldSf && oldSf.status !== 'failed' && oldSf.status !== 'rejected') {
        return c.json({ success: false, code: 409, msg: `原发放交易 Safeheron 状态为 ${oldSf.status}（非失败终态），不可重发——若长期停留请人工核查该 txKey：${dep.safeheronTxKey}` }, 409);
      }
    }

    // 闸门 3：并发锁（防连点双发）
    const lockKey = `musd:retry:${dep.depositTxHash}`;
    if (await c.env.stateStore?.get(lockKey)) {
      return c.json({ success: false, code: 429, msg: '该笔发放重发进行中，请 2 分钟后再试' }, 429);
    }
    await c.env.stateStore?.put(lockKey, '1', { expirationTtl: 120 });

    try {
      const amountMicro = BigInt(Math.round(parseFloat(dep.amount) * 1e6));
      // 确定性重试 key（_r1/_r2/...而非随机后缀）：若上次重发"已提交 Safeheron 后才抛错"，
      // 下次点重发会用同一个 key——Safeheron 按 customerRefId 幂等/报 9001 重复，都不会双发。
      const curKey = dep.safeheronTxKey ?? `musdissue_${dep.depositTxHash.replace(/[^a-zA-Z0-9]/g, '')}`;
      const rMatch = curKey.match(/^(.*)_r(\d+)$/);
      const base = (rMatch ? rMatch[1]! : curKey).slice(0, 52);
      const attempt = rMatch ? parseInt(rMatch[2]!, 10) + 1 : 1;
      const newTxKey = `${base}_r${attempt}`.slice(0, 60);

      // 先换绑再发放：即使发放调用中途断连/抛错，musd_deposit 已指向本次 key，
      // 下一次重发按确定性规则得到同一个 key（或 +1），任何路径都不会出现两个"活" key 同时可确认
      await db.update(musdDeposits).set({
        safeheronTxKey: newTxKey,
        musdTxHash: null,
        status: 'pending', // 原行可能已被 reconcile 翻 failed，重发后回到 pending 等新交易确认
      }).where(eq(musdDeposits.id, dep.id));

      const { issueMusdToUser } = await import('../services/deposit-issuance');
      const issued = await issueMusdToUser(c.env, amountMicro, dep.tradeAccountId, newTxKey);
      // 成功后故意不释放 120s 锁：新交易的 safeheron_transactions 行同步有滞后，窗口内
      // 立刻连点会绕过 2b 闸门；锁自然过期后，重复点击会被 2b（非失败终态）/alreadyDone 拦住。

      console.log(`[musd/retry] ✅ resent issue deposit=${dep.depositTxHash} account=${dep.tradeAccountId} amount=${dep.amount} oldKey=${dep.safeheronTxKey} newKey=${newTxKey} signer=${issued.signer}`);
      return c.json({
        success: true,
        data: {
          depositTxHash: dep.depositTxHash,
          tradeAccountId: dep.tradeAccountId,
          amount: dep.amount,
          newSafeheronTxKey: newTxKey,
          signer: issued.signer,
          message: '已按原路重发发放交易（新 txKey），webhook/兜底轮询确认后自动回填签名并转 confirmed；原失败流水记录保留',
        },
      });
    } catch (issueErr: any) {
      // 发放调用失败才释放锁允许重试。换绑已先行落库 + 确定性 key：
      // 「已提交 Safeheron 后抛错」的下次重发拿到 _r(n+1)，上一笔 _rn 若真的在 Safeheron 活着，
      // 2b 闸门会看到它非失败终态而拒绝——不存在两个可确认发放并存的路径。
      await c.env.stateStore?.delete(lockKey).catch(() => {});
      throw issueErr;
    }
  } catch (err: any) {
    console.error('[assets/musd/transactions/retry] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /assets/musd/holders
 * MUSD 持有列表（Tab2: 持有列表）
 * Query: userId, walletAddress, current, pageSize
 */
tradePaymentRoutes.get('/assets/musd/holders', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const userIdQ    = q.userId      || '';
    const walletQ    = q.walletAddress || '';
    const current    = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize   = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset     = (current - 1) * pageSize;

    // 持有量改用链上全量持有者枚举（getProgramAccounts），不用 musd_tasks 账本推算。
    // 平台钱包与内部地址不算用户持有；无法映射 userId 的真实地址仍保留，避免把链上
    // 真实持仓隐藏掉，前端以未归属标记展示。
    const platformAddrSet = new Set([...MUSD_WALLETS.map((w) => w.address), ...MUSD_INTERNAL_ADDRESSES]);
    let holders = (await fetchAllMusdOnchainHolders(c.env, db))
      .filter((h) => !platformAddrSet.has(h.address));
    if (userIdQ) holders = holders.filter((h) => (h.userId ?? '').includes(userIdQ));
    if (walletQ) holders = holders.filter((h) => h.address.includes(walletQ));
    holders.sort((a, b) => b.balance - a.balance);

    const totalHolding = holders.reduce((s, h) => s + h.balance, 0);
    const total = holders.length;
    const records = holders.slice(offset, offset + pageSize).map((h) => ({
      userId:        h.userId,
      tradeAccountId: h.userId, // 与本后台其它列表（如待归集列表）的字段命名保持一致；查不到归属用户时为 null
      walletAddress: h.address,
      createdAt:     h.firstMintAt, // 该用户首次发放 MUSD 的时间（近似）；查不到归属用户时为 null
      holdingAmount: h.balance.toFixed(4),
      holdingPercent: totalHolding > 0 ? ((h.balance / totalHolding) * 100).toFixed(2) : '0.00',
      totalMinted:   (h.totalMinted / 1e6).toFixed(4),
      totalBurned:   (h.totalBurned / 1e6).toFixed(4),
    }));

    return c.json({
      success: true,
      data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize) },
    });
  } catch (err: any) {
    console.error('[assets/musd/holders] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// MUSD 发放/回收任务明细
// ================================================================

/**
 * GET /musd/taskList
 * 发放/回收任务明细分页列表
 * Query: relatedOrderId, userId, userAddress, type(mint|burn), status, current, pageSize
 */
tradePaymentRoutes.get('/musd/taskList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const orderQ    = q.relatedOrderId || '';
    const userIdQ   = q.userId         || '';
    const walletQ   = q.userAddress    || '';
    const typeQ     = q.type           || '';
    const statusQ   = q.status         || '';
    const current   = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize  = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset    = (current - 1) * pageSize;

    const conditions: any[] = [];
    // 本列表仅【出入金】口径：mint 全是入金发放；burn 只保留出金回收（回收进 musd_manager 管理钱包）。
    // 成交结算扣收(→musd_ld)、划转销毁(to 为空) 不属于出入金，不在此列表展示（完整流水见 5.2 交易记录）。
    // musd_manager 地址从 platform_wallets 实时解析，金库迁移自动生效。
    conditions.push(sql`(${musdTasks.type} = 'mint' OR EXISTS (
      SELECT 1 FROM musd_transactions tx
      WHERE tx.signature = ${musdTasks.txHash}
        AND tx.to_address IN (SELECT address FROM platform_wallets WHERE type = 'musd_manager')
    ))`);
    if (orderQ)  conditions.push(likeOrExact(musdTasks.relatedOrderId, orderQ));
    if (userIdQ) conditions.push(likeOrExact(musdTasks.userId,         userIdQ));
    if (walletQ) conditions.push(likeOrExact(musdTasks.userAddress,    walletQ));
    if (typeQ)   conditions.push(eq(musdTasks.type,   typeQ));
    if (statusQ) conditions.push(eq(musdTasks.status, statusQ));
    const whereClause = and(...conditions);

    const [rows, countRow] = await Promise.all([
      db.select().from(musdTasks).where(whereClause)
        .orderBy(desc(musdTasks.createdAt))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(musdTasks).where(whereClause).get(),
    ]);

    const total = Number(countRow?.total ?? 0);

    const typeLabel: Record<string, string> = { mint: '发放', burn: '回收' };
    const statusLabel: Record<string, string> = {
      pending_packing:      '待打包',
      packing_failed:       '打包失败',
      packing_success:      '打包成功待确认',
      on_chain_confirming:  '链上确认中',
      confirmed:            '确认成功',
      confirmation_failed:  '确认失败',
    };

    const records = rows.map((r) => ({
      taskId:          r.taskId,
      ledgerFlowId:    r.ledgerFlowId,
      relatedOrderId:  r.relatedOrderId,
      userId:          r.userId,
      userAddress:     r.userAddress,
      type:            r.type,
      uiType:          typeLabel[r.type] ?? r.type,
      txHash:          r.txHash,
      executedAt:      r.executedAt,
      amount:          (parseFloat(r.amount ?? '0') / 1e6).toFixed(4),
      status:          r.status,
      uiStatus:        statusLabel[r.status] ?? r.status,
      createdAt:       r.createdAt,
      updatedAt:       r.updatedAt,
    }));

    return c.json({
      success: true,
      data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize) },
    });
  } catch (err: any) {
    console.error('[musd/taskList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// USDC 资产管理
// ================================================================

/**
 * GET /assets/usdc
 * USDC 资产概览 KPI
 * 返回：链上资产余额（冷钱包/热钱包）、累计归集（今日/待归集）、累计出金（待出金）
 */
tradePaymentRoutes.get('/assets/usdc', async (c) => {
  try {
    const db  = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();

    const [
      walletBalances,
      totalCollected,
      todayCollected,
      pendingCollection,
      totalWithdrawal,
      pendingWithdrawalRows,
    ] = await Promise.all([
      // 各钱包余额
      db.select({
        type:  platformWallets.type,
        total: sql<string>`CAST(COALESCE(SUM(CAST(balance AS REAL)), 0) AS TEXT)`,
      }).from(platformWallets)
        .where(eq(platformWallets.status, 'active'))
        .groupBy(platformWallets.type)
        .all(),

      // 累计归集（confirmed）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(collectionTransactions)
        .where(eq(collectionTransactions.status, 'confirmed'))
        .all(),

      // 今日归集（confirmed，今日）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(collectionTransactions)
        .where(and(
          eq(collectionTransactions.status, 'confirmed'),
          gte(collectionTransactions.collectedAt, todayMs),
        ))
        .all(),

      // 待归集（pending/packing）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(collectionTransactions)
        .where(inArray(collectionTransactions.status, [
          'pending_packing', 'packing_success', 'on_chain_confirming',
        ]))
        .all(),

      // 累计出金（completed）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(withdrawals)
        .where(eq(withdrawals.status, 'completed'))
        .all(),

      // 待出金（pending）
      db.select({ total: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)` })
        .from(withdrawals)
        .where(inArray(withdrawals.status, ['pending', 'submitted', 'processing']))
        .all(),
    ]);

    const toNum = (v: string | null | undefined) => parseFloat(v ?? '0') || 0;
    const fmt6  = (n: number) => (n / 1e6).toFixed(4);

    const coldBalance = toNum(walletBalances.find(r => r.type === 'cold')?.total ?? '0');
    const hotBalance  = toNum(walletBalances.find(r => r.type === 'hot')?.total  ?? '0');
    const totalBalance = coldBalance + hotBalance;

    return c.json({
      success: true,
      data: {
        // 链上资产余额
        onchainBalance:        fmt6(totalBalance),
        coldWalletBalance:     fmt6(coldBalance),
        hotWalletBalance:      fmt6(hotBalance),
        // 归集
        totalCollected:        fmt6(toNum(totalCollected[0]?.total)),
        todayCollected:        fmt6(toNum(todayCollected[0]?.total)),
        pendingCollection:     fmt6(toNum(pendingCollection[0]?.total)),
        // 出金
        totalWithdrawal:       fmt6(toNum(totalWithdrawal[0]?.total)),
        pendingWithdrawal:     fmt6(toNum(pendingWithdrawalRows[0]?.total)),
        updatedAt: now,
      },
    });
  } catch (err: any) {
    console.error('[assets/usdc] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /assets/usdc/collectionList
 * USDC 归集明细分页列表（Tab: 归集明细）
 * Query: signature, txHash, walletAddress, status, current, pageSize
 */
tradePaymentRoutes.get('/assets/usdc/collectionList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const signatureQ  = q.signature    || '';
    const txHashQ     = q.txHash       || '';
    const walletQ     = q.walletAddress || '';
    const statusQ     = q.status       || '';
    const current     = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize    = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset      = (current - 1) * pageSize;

    const conditions: any[] = [];
    if (signatureQ) conditions.push(likeOrExact(collectionTransactions.signature,   signatureQ));
    if (txHashQ)    conditions.push(likeOrExact(collectionTransactions.txHash,       txHashQ));
    if (walletQ)    conditions.push(or(
      likeOrExact(collectionTransactions.fromAddress, walletQ),
      likeOrExact(collectionTransactions.toWallet,    walletQ),
    ));
    if (statusQ)    conditions.push(eq(collectionTransactions.status, statusQ));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRow] = await Promise.all([
      db.select().from(collectionTransactions).where(whereClause)
        .orderBy(desc(collectionTransactions.collectedAt))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(collectionTransactions).where(whereClause).get(),
    ]);

    const total = Number(countRow?.total ?? 0);
    const statusLabel: Record<string, string> = {
      pending_packing:     '待打包',
      packing_failed:      '打包失败',
      packing_success:     '打包成功待确认',
      on_chain_confirming: '链上确认中',
      confirmed:           '确认完成',
      confirmation_failed: '确认失败',
    };

    const records = rows.map((r) => ({
      txId:           r.txId,
      tradeAccountId: r.tradeAccountId,
      signature:      r.signature,
      txHash:         r.txHash,
      fromAddress:    r.fromAddress,
      toWallet:       r.toWallet,
      amount:         (parseFloat(r.amount ?? '0') / 1e6).toFixed(4),
      gasFee:         r.gasFee,
      status:         r.status,
      uiStatus:       statusLabel[r.status] ?? r.status,
      collectedAt:    r.collectedAt,
    }));

    return c.json({
      success: true,
      data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize) },
    });
  } catch (err: any) {
    console.error('[assets/usdc/collectionList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /assets/usdc/withdrawalList
 * USDC 出账明细分页列表（Tab: 出账明细）
 * Query: txHash, walletAddress, status, current, pageSize（复用 withdrawals 表）
 */
tradePaymentRoutes.get('/assets/usdc/withdrawalList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const txHashQ   = q.txHash        || '';
    const walletQ   = q.walletAddress  || '';
    const statusQ   = q.status         || '';
    const current   = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize  = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset    = (current - 1) * pageSize;

    const conditions: any[] = [];
    if (txHashQ)  conditions.push(likeOrExact(withdrawals.txHash,       txHashQ));
    if (walletQ)  conditions.push(or(
      likeOrExact(withdrawals.fromAddress, walletQ),
      likeOrExact(withdrawals.toAddress,   walletQ),
    ));
    if (statusQ)  conditions.push(eq(withdrawals.status, statusQ));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRow] = await Promise.all([
      db.select().from(withdrawals).where(whereClause)
        .orderBy(desc(withdrawals.createdAt))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(withdrawals).where(whereClause).get(),
    ]);

    const total = Number(countRow?.total ?? 0);

    const records = rows.map((r) => ({
      withdrawalId: r.withdrawId,
      txHash:       r.txHash,
      fromAddress:  r.fromAddress,
      toAddress:    r.toAddress,
      amount:       r.amount,
      status:       r.status,
      createdAt:    r.createdAt,
      completedAt:  r.completedAt,
    }));

    return c.json({
      success: true,
      data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize) },
    });
  } catch (err: any) {
    console.error('[assets/usdc/withdrawalList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 冷/热钱包管理
// ================================================================

/**
 * GET /wallet/list
 * 冷/热钱包列表
 */
tradePaymentRoutes.get('/wallet/list', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const rows = await db.select().from(platformWallets)
      .orderBy(asc(platformWallets.type), asc(platformWallets.weightOrder))
      .all();

    const coldWallets = rows
      .filter(r => r.type === 'cold')
      .map(r => ({
        walletId:      r.walletId,
        walletName:    r.walletName,
        avatarUrl:     r.avatarUrl,
        type:          r.type,
        chainId:       r.chainId,
        address:       r.address,
        balance:       (parseFloat(r.balance ?? '0') / 1e6).toFixed(4),
        maxCapacity:   r.maxCapacity ? (parseFloat(r.maxCapacity) / 1e6).toFixed(4) : null,
        healthCapacity: null,
        weightOrder:   r.weightOrder,
        status:        r.status,
        lastSyncAt:    r.lastSyncAt,
      }));

    const hotWallets = rows
      .filter(r => r.type === 'hot')
      .map(r => ({
        walletId:      r.walletId,
        walletName:    r.walletName,
        avatarUrl:     r.avatarUrl,
        type:          r.type,
        chainId:       r.chainId,
        address:       r.address,
        balance:       (parseFloat(r.balance ?? '0') / 1e6).toFixed(4),
        maxCapacity:   r.maxCapacity   ? (parseFloat(r.maxCapacity)   / 1e6).toFixed(4) : null,
        healthCapacity: r.healthCapacity ? (parseFloat(r.healthCapacity) / 1e6).toFixed(4) : null,
        weightOrder:   r.weightOrder,
        status:        r.status,
        lastSyncAt:    r.lastSyncAt,
      }));

    return c.json({ success: true, data: { coldWallets, hotWallets } });
  } catch (err: any) {
    console.error('[wallet/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /wallet/save
 * 新增热钱包
 * Body: walletName, avatarUrl, chainId, address, maxCapacity, healthCapacity, weightOrder
 */
tradePaymentRoutes.post('/wallet/save', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;

    const { walletName, avatarUrl, chainId, address, maxCapacity, healthCapacity, weightOrder } = body;
    if (!address) return c.json({ success: false, code: 400, msg: 'address is required' }, 400);
    if (!chainId) return c.json({ success: false, code: 400, msg: 'chainId is required' }, 400);

    const walletId = genId('pw');
    const now      = Date.now();

    await db.insert(platformWallets).values({
      walletId,
      walletName:     walletName   ?? null,
      avatarUrl:      avatarUrl    ?? null,
      type:           'hot',
      chainId,
      address,
      balance:        '0',
      maxCapacity:    maxCapacity     ? String(Math.round(parseFloat(maxCapacity) * 1e6))    : null,
      healthCapacity: healthCapacity  ? String(Math.round(parseFloat(healthCapacity) * 1e6)) : null,
      weightOrder:    weightOrder ?? 1,
      status:         'active',
      createdAt:      now,
      updatedAt:      now,
    });

    return c.json({ success: true, data: { walletId } });
  } catch (err: any) {
    console.error('[wallet/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /wallet/update
 * 更新钱包（通用：名称/容量/权重）
 * Body: walletId, walletName?, avatarUrl?, maxCapacity?, healthCapacity?, weightOrder?
 */
tradePaymentRoutes.post('/wallet/update', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const { walletId, walletName, avatarUrl, maxCapacity, healthCapacity, weightOrder } = body;

    if (!walletId) return c.json({ success: false, code: 400, msg: 'walletId is required' }, 400);

    const patch: any = { updatedAt: Date.now() };
    if (walletName     !== undefined) patch.walletName     = walletName;
    if (avatarUrl      !== undefined) patch.avatarUrl      = avatarUrl;
    if (maxCapacity    !== undefined) patch.maxCapacity    = String(Math.round(parseFloat(maxCapacity) * 1e6));
    if (healthCapacity !== undefined) patch.healthCapacity = String(Math.round(parseFloat(healthCapacity) * 1e6));
    if (weightOrder    !== undefined) patch.weightOrder    = weightOrder;

    await db.update(platformWallets).set(patch).where(eq(platformWallets.walletId, walletId));

    return c.json({ success: true });
  } catch (err: any) {
    console.error('[wallet/update] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /wallet/freeze
 * 冻结/解冻钱包
 * Body: walletId, action: 'freeze' | 'unfreeze'
 */
tradePaymentRoutes.post('/wallet/freeze', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const { walletId, action } = body;

    if (!walletId) return c.json({ success: false, code: 400, msg: 'walletId is required' }, 400);
    if (action !== 'freeze' && action !== 'unfreeze')
      return c.json({ success: false, code: 400, msg: 'action must be freeze or unfreeze' }, 400);

    await db.update(platformWallets)
      .set({ status: action === 'freeze' ? 'frozen' : 'active', updatedAt: Date.now() })
      .where(eq(platformWallets.walletId, walletId));

    return c.json({ success: true });
  } catch (err: any) {
    console.error('[wallet/freeze] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// Gas费钱包管理
// ================================================================

/**
 * GET /gas/overview
 * Gas费钱包管理概览
 * 返回：各链累计支出 + 各链Gas钱包地址+余额
 */
tradePaymentRoutes.get('/gas/overview', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

    // 各链累计 Gas 支出（confirmed）
    const gasByChain = await db
      .select({
        chainId:    gasTransactions.chainId,
        gasCurrency: gasTransactions.gasCurrency,
        total:      sql<string>`CAST(COALESCE(SUM(CAST(gas_amount AS REAL)), 0) AS TEXT)`,
      })
      .from(gasTransactions)
      .where(eq(gasTransactions.status, 'confirmed'))
      .groupBy(gasTransactions.chainId, gasTransactions.gasCurrency)
      .all();

    // Gas钱包地址（type='gas'的 platformWallets）
    const gasWallets = await db.select()
      .from(platformWallets)
      .where(eq(platformWallets.type, 'gas'))
      .orderBy(asc(platformWallets.chainId))
      .all();

    const gasSpending = gasByChain.map(r => ({
      chainId:     r.chainId,
      chainName:   CHAIN_DISPLAY_NAME[r.chainId] ?? r.chainId,
      gasCurrency: r.gasCurrency ?? CHAIN_GAS_CURRENCY[r.chainId] ?? r.chainId,
      totalSpent:  parseFloat(r.total ?? '0').toFixed(4),
    }));

    const walletList = gasWallets.map(r => ({
      chainId:    r.chainId,
      chainName:  CHAIN_DISPLAY_NAME[r.chainId ?? ''] ?? r.chainId,
      address:    r.address,
      balance:    r.balance,
      currency:   CHAIN_GAS_CURRENCY[r.chainId ?? ''] ?? r.chainId,
      lastSyncAt: r.lastSyncAt,
    }));

    return c.json({ success: true, data: { gasSpending, walletList } });
  } catch (err: any) {
    console.error('[gas/overview] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /gas/monitor
 * V4.4 Gas 监控：五类来源余额/消费、P1/P2 规则、告警历史与补水审计。
 */
tradePaymentRoutes.get('/gas/monitor', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const accountSpendRowsPromise = db.select({
      accountKey: gasTransactions.accountKey,
      provider: gasTransactions.provider,
      gasCurrency: gasTransactions.gasCurrency,
      amount: sql<string>`CAST(COALESCE(SUM(CAST(${gasTransactions.gasAmount} AS REAL)), 0) AS TEXT)`,
    }).from(gasTransactions).where(and(
      eq(gasTransactions.status, 'confirmed'),
      gte(gasTransactions.tradedAt, sevenDaysAgo),
    )).groupBy(gasTransactions.accountKey, gasTransactions.provider, gasTransactions.gasCurrency).all();
    // 价格读取只依赖上面的本地 D1 结果，尽早启动，与外部余额快照并行，而不是等余额全部完成后再串行取价。
    const spendPricingPromise = accountSpendRowsPromise.then((rows) =>
      getNativeGasPriceSnapshot(c.env, rows.map((row) => row.gasCurrency)));
    // 外部供应商余额、D1 配置/历史和 Privy 本地计数同时读取。外部余额内部再并发，
    // 并使用 30s 新鲜快照 + stale-while-revalidate，避免供应商延迟串行叠加到主请求。
    const [balanceSnapshot, privyGasSpendToday, rules, alerts, topups, accountSpendRows, providerSpendRows, spendPricing] = await Promise.all([
      getGasMonitorExternalSnapshot(c.env, c.executionCtx),
      getPrivyGasSponsorSpendToday(c.env.D1_SAFEHERON_DATABASE!),
      db.select().from(gasMonitorRules).orderBy(asc(gasMonitorRules.accountName), asc(gasMonitorRules.coinKey)).all(),
      db.select().from(gasMonitorAlerts).orderBy(desc(gasMonitorAlerts.triggeredAt)).limit(20).all(),
      db.select().from(gasTopupRecords).orderBy(desc(gasTopupRecords.createdAt)).limit(20).all(),
      accountSpendRowsPromise,
      db.select({
        provider: gasProviderDailySpend.provider,
        amountUsd: sql<string>`CAST(COALESCE(SUM(CAST(${gasProviderDailySpend.amountUsd} AS REAL)), 0) AS TEXT)`,
      }).from(gasProviderDailySpend)
        .where(gte(gasProviderDailySpend.spendDate, new Date(sevenDaysAgo).toISOString().slice(0, 10)))
        .groupBy(gasProviderDailySpend.provider).all(),
      spendPricingPromise,
    ]);
    const { gasWallet, gasService, catfee, tronSaveAccount, activationAccount } = balanceSnapshot;
    const dataSources = {
      ...balanceSnapshot.dataSources,
      privyGasSponsorship: { available: true, error: null as string | null },
    };
    const spend7dUsdByAccount = new Map<string, Decimal>();
    const spend7dNativeByAccount = new Map<string, Map<string, Decimal>>();
    const spend7dUsdIncomplete = new Set<string>();
    for (const row of accountSpendRows) {
      const rawAccountKey = row.accountKey ?? row.provider;
      const accountKey = rawAccountKey === 'gas-wallet' ? 'safeheron-gas-wallet' : rawAccountKey;
      const currency = row.gasCurrency?.toUpperCase();
      if (currency) {
        const currencyMap = spend7dNativeByAccount.get(accountKey) ?? new Map<string, Decimal>();
        currencyMap.set(currency, (currencyMap.get(currency) ?? new Decimal(0)).plus(row.amount ?? '0'));
        spend7dNativeByAccount.set(accountKey, currencyMap);
      }
      const amountUsd = gasAmountToUsd(row.amount, row.gasCurrency, spendPricing);
      if (amountUsd != null) spend7dUsdByAccount.set(accountKey, (spend7dUsdByAccount.get(accountKey) ?? new Decimal(0)).plus(amountUsd));
      else if (new Decimal(row.amount ?? '0').isZero() === false) spend7dUsdIncomplete.add(accountKey);
    }
    for (const row of providerSpendRows) {
      const accountKey = gasProviderLabelToAccountKey(row.provider);
      spend7dUsdByAccount.set(accountKey, new Decimal(row.amountUsd ?? '0'));
      spend7dUsdIncomplete.delete(accountKey);
    }
    const balanceCurrencies = [
      ...gasWallet.balances,
      ...activationAccount.balances,
      ...gasService.balances,
      ...tronSaveAccount.balances,
      ...(catfee.balanceTrx == null ? [] : [{ coinKey: 'TRX', balance: catfee.balanceTrx.toString() }]),
    ].map((balance: any) => normalizeNativeGasCurrency(balance.coinKey ?? balance.symbol)).filter(Boolean);
    const balancePricing = await getNativeGasPriceSnapshot(c.env, balanceCurrencies);
    const enrichBalances = (balances: any[]) => balances.map((balance) => {
      const coinKey = normalizeNativeGasCurrency(balance.coinKey ?? balance.symbol);
      const amount = balance.balance ?? balance.amount ?? '0';
      const amountUsd = gasAmountToUsd(String(amount), coinKey, balancePricing, 4);
      return { ...balance, balanceUsd: amountUsd, priceUsd: coinKey === 'USD' ? '1.0000' : balancePricing.pricesUsd[coinKey] ?? null };
    });
    const accountBalanceUsd = (balances: any[]): string | null => {
      const enriched = enrichBalances(balances);
      if (enriched.some((balance: any) => {
        try { return balance.balanceUsd == null && !new Decimal(balance.balance ?? balance.amount ?? '0').isZero(); }
        catch { return true; }
      })) return null;
      return enriched.reduce((sum: Decimal, balance: any) => sum.plus(balance.balanceUsd ?? '0'), new Decimal(0)).toFixed(4);
    };
    const ruleByAccount = new Map(rules.map((rule) => [rule.accountKey, rule]));
    const globalAutoTopup = c.env.GAS_WALLET_AUTO_TOPUP_ENABLED === 'true';
    const sourceTrxBalance = gasWallet.balances.find((balance: any) => balance.coinKey === 'TRX')?.balance ?? null;
    const accountMeta = (accountKey: string, options: { refillable: boolean; autoTopupSupported: boolean }) => {
      const rule = ruleByAccount.get(accountKey);
      const nativeSpend = spend7dNativeByAccount.get(accountKey);
      const nativeEntry = nativeSpend?.size === 1 ? [...nativeSpend.entries()][0] : null;
      const autoTopupEnabled = options.autoTopupSupported
        ? (rule?.enabled === false ? false : (rule?.autoTopupOverride == null ? globalAutoTopup : rule.autoTopupOverride))
        : false;
      return {
        accountKey,
        accountName: GAS_ACCOUNT_NAMES[accountKey] ?? rule?.accountName ?? accountKey,
        ruleMutable: accountKey !== 'privy-gas-sponsorship',
        managedBy: accountKey === 'privy-gas-sponsorship' ? 'sponsorship-quota' : 'rule',
        refillable: options.refillable,
        autoTopupSupported: options.autoTopupSupported,
        autoTopupEnabled,
        targetBalance: rule?.autoTopupTarget ?? null,
        refillThreshold: rule?.autoTopupThreshold ?? null,
        fundFromAccountKey: options.refillable ? 'safeheron-gas-wallet' : null,
        fundFromAccountName: options.refillable ? GAS_ACCOUNT_NAMES['gas-wallet'] : null,
        fundFromBalance: options.refillable ? sourceTrxBalance : null,
        avgDailySpend7d: nativeEntry ? nativeEntry[1].div(7).toFixed(8) : null,
        avgDailySpend7dCurrency: nativeEntry?.[0] ?? null,
        avgDailySpend7dUsd: spend7dUsdIncomplete.has(accountKey)
          ? null
          : (spend7dUsdByAccount.get(accountKey) ?? new Decimal(0)).div(7).toFixed(4),
      };
    };

    return c.json({
      success: true,
      data: {
        accounts: (() => {
          const privyRule = ruleByAccount.get('privy-gas-sponsorship');
          const quota = privyRule?.quotaAmount == null ? null : new Decimal(privyRule.quotaAmount);
          const raw = [
            { account: 'safeheron_gas_wallet', ...accountMeta('safeheron-gas-wallet', { refillable: false, autoTopupSupported: false }), provider: 'Safeheron', balances: gasWallet.balances, error: gasWallet.error },
            { ...activationAccount, ...accountMeta('safeheron-activation-gas-wallet', { refillable: true, autoTopupSupported: false }) },
            { account: 'safeheron_gas_service', ...accountMeta('safeheron-gas-service', { refillable: false, autoTopupSupported: false }), provider: 'Safeheron', balances: gasService.balances, configuration: gasService.configuration, error: gasService.error },
            { account: 'catfee', ...accountMeta('catfee', { refillable: true, autoTopupSupported: true }), provider: 'CatFee', balances: catfee.balanceTrx == null ? [] : [{ coinKey: 'TRX', balance: catfee.balanceTrx.toFixed(4) }], error: catfee.error },
            {
              account: 'privy_gas_sponsorship',
              ...accountMeta('privy-gas-sponsorship', { refillable: false, autoTopupSupported: false }),
              provider: 'Privy', balances: [{ coinKey: 'USD', balance: privyGasSpendToday.toFixed(4), metric: 'today_spend' }],
              quotaAmount: privyRule?.quotaAmount ?? null,
              spendToday: privyGasSpendToday.toFixed(4),
              quotaRemaining: quota?.isPositive() ? Decimal.max(0, quota.minus(privyGasSpendToday)).toFixed(4) : null,
              timeZone: 'UTC',
              error: 'Privy does not expose prepaid balance via API',
            },
            { ...tronSaveAccount, ...accountMeta('tronsave', { refillable: true, autoTopupSupported: true }) },
          ];
          return raw.map((account: any) => ({
            ...account,
            balances: enrichBalances(account.balances ?? []),
            balanceUsd: accountBalanceUsd(account.balances ?? []),
          }));
        })(),
        catfee,
        autoTopup: {
          global: c.env.GAS_WALLET_AUTO_TOPUP_ENABLED === 'true',
          globalMutable: false,
          globalManagedBy: 'environment',
          timeZone: 'UTC',
          // per-account 覆盖：null=未设置过（跟随 global），true/false=管理端显式设置
          accounts: rules
            .filter((r) => r.autoTopupOverride != null || r.topupAmount != null
              || r.autoTopupThreshold != null || r.autoTopupTarget != null
              || r.autoTopupMaxOnce != null || r.autoTopupMaxDay != null)
            .map((r) => ({
              accountKey: r.accountKey, coinKey: r.coinKey, override: r.autoTopupOverride, topupAmount: r.topupAmount,
              autoTopupThreshold: r.autoTopupThreshold, autoTopupTarget: r.autoTopupTarget,
              autoTopupMaxOnce: r.autoTopupMaxOnce, autoTopupMaxDay: r.autoTopupMaxDay,
              updatedBy: r.updatedBy ?? null,
              updatedAt: r.lastUpdatedAt,
            })),
        },
        rules: { available: true, records: rules },
        alerts: {
          available: true,
          records: alerts.map((row) => ({ ...row, ongoing: row.status === 'active' })),
          limit: 20,
          hasMore: alerts.length === 20,
        },
        topups: { available: true, records: topups, limit: 20, hasMore: topups.length === 20 },
        dataSources,
        balanceSnapshot: {
          updatedAt: balanceSnapshot.updatedAt,
          ageMs: Math.max(0, Date.now() - balanceSnapshot.updatedAt),
          cacheStatus: balanceSnapshot.cacheStatus,
          freshForSeconds: GAS_MONITOR_SNAPSHOT_FRESH_MS / 1000,
        },
        updatedAt: Date.now(),
      },
    });
  } catch (err: any) {
    console.error('[gas/monitor] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** GET /gas/monitor/alerts - 告警历史分页钻取。 */
tradePaymentRoutes.get('/gas/monitor/alerts', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q = c.req.query();
    const current = Math.max(1, Number.parseInt(q.current ?? '1', 10) || 1);
    const pageSize = Math.min(q.exportMode === 'csv' ? CSV_EXPORT_MAX_ROWS : 100, Math.max(1, Number.parseInt(q.pageSize ?? q.size ?? '20', 10) || 20));
    const status = String(q.status ?? '').trim().toLowerCase();
    if (status && !GAS_ALERT_STATUSES.includes(status as typeof GAS_ALERT_STATUSES[number])) {
      return c.json({
        success: false,
        code: 400,
        errCode: 'INVALID_ALERT_STATUS',
        msg: `status must be one of: ${GAS_ALERT_STATUSES.join(', ')}`,
        data: { allowedValues: GAS_ALERT_STATUSES },
      }, 400);
    }
    const conditions: any[] = [];
    if (q.accountKey) conditions.push(eq(gasMonitorAlerts.accountKey, q.accountKey));
    if (q.coinKey) conditions.push(eq(gasMonitorAlerts.coinKey, q.coinKey.toUpperCase()));
    if (q.level) conditions.push(eq(gasMonitorAlerts.level, q.level.toUpperCase()));
    if (status) conditions.push(eq(gasMonitorAlerts.status, status));
    if (q.startTime) conditions.push(gte(gasMonitorAlerts.triggeredAt, Number(q.startTime)));
    if (q.endTime) conditions.push(lte(gasMonitorAlerts.triggeredAt, Number(q.endTime)));
    const where = conditions.length ? and(...conditions) : undefined;
    const now = Date.now();
    const [rows, totalRow, summaryRow] = await Promise.all([
      db.select().from(gasMonitorAlerts).where(where)
        .orderBy(desc(gasMonitorAlerts.triggeredAt)).limit(pageSize).offset((current - 1) * pageSize).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(gasMonitorAlerts).where(where).get(),
      db.select({
        activeCount: sql<number>`SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END)`,
        p1Count: sql<number>`SUM(CASE WHEN level = 'P1' THEN 1 ELSE 0 END)`,
        p2Count: sql<number>`SUM(CASE WHEN level = 'P2' THEN 1 ELSE 0 END)`,
        totalDurationSeconds: sql<number>`COALESCE(SUM(CASE WHEN status = 'active' THEN MAX(0, ${now} - triggered_at) / 1000 ELSE COALESCE(duration_seconds, MAX(0, recovered_at - triggered_at) / 1000, 0) END), 0)`,
      }).from(gasMonitorAlerts).where(where).get(),
    ]);
    const records = rows.map((row) => ({
      ...row,
      ongoing: row.status === 'active',
      durationSeconds: row.durationSeconds ?? Math.max(0, Math.floor(((row.recoveredAt ?? now) - row.triggeredAt) / 1000)),
      durationMinutes: Math.floor((row.durationSeconds ?? Math.max(0, Math.floor(((row.recoveredAt ?? now) - row.triggeredAt) / 1000))) / 60),
    }));
    const total = Number(totalRow?.total ?? 0);
    return c.json({
      success: true,
      data: {
        records,
        total,
        current,
        pageSize,
        pages: Math.ceil(total / pageSize),
        summary: {
          activeCount: Number(summaryRow?.activeCount ?? 0),
          p1Count: Number(summaryRow?.p1Count ?? 0),
          p2Count: Number(summaryRow?.p2Count ?? 0),
          totalDurationMinutes: Math.floor(Number(summaryRow?.totalDurationSeconds ?? 0) / 60),
          ongoingIncluded: true,
        },
        statusOptions: [
          { value: 'active', label: '告警中', ongoing: true },
          { value: 'recovered', label: '已恢复', ongoing: false },
        ],
      },
    });
  } catch (err: any) {
    console.error('[gas/monitor/alerts] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** GET /gas/monitor/topups - 人工/自动补水审计分页钻取。 */
tradePaymentRoutes.get('/gas/monitor/topups', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q = c.req.query();
    const current = Math.max(1, Number.parseInt(q.current ?? '1', 10) || 1);
    const pageSize = Math.min(q.exportMode === 'csv' ? CSV_EXPORT_MAX_ROWS : 100, Math.max(1, Number.parseInt(q.pageSize ?? q.size ?? '20', 10) || 20));
    const conditions: any[] = [];
    if (q.accountKey) conditions.push(eq(gasTopupRecords.accountKey, q.accountKey));
    if (q.coinKey) conditions.push(eq(gasTopupRecords.coinKey, q.coinKey.toUpperCase()));
    if (q.method) conditions.push(eq(gasTopupRecords.method, q.method));
    if (q.operator) conditions.push(like(gasTopupRecords.operator, `%${q.operator}%`));
    if (q.startTime) conditions.push(gte(gasTopupRecords.createdAt, Number(q.startTime)));
    if (q.endTime) conditions.push(lte(gasTopupRecords.createdAt, Number(q.endTime)));
    const where = conditions.length ? and(...conditions) : undefined;
    const [recordsRaw, totalRow, groupedRows, summaryCount] = await Promise.all([
      db.select().from(gasTopupRecords).where(where)
        .orderBy(desc(gasTopupRecords.createdAt)).limit(pageSize).offset((current - 1) * pageSize).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(gasTopupRecords).where(where).get(),
      db.select({
        coinKey: gasTopupRecords.coinKey,
        amount: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
      }).from(gasTopupRecords).where(where).groupBy(gasTopupRecords.coinKey).all(),
      db.select({
        autoCount: sql<number>`SUM(CASE WHEN method = 'auto' THEN 1 ELSE 0 END)`,
        manualCount: sql<number>`SUM(CASE WHEN method <> 'auto' THEN 1 ELSE 0 END)`,
      }).from(gasTopupRecords).where(where).get(),
    ]);
    const total = Number(totalRow?.total ?? 0);
    const pricing = await getNativeGasPriceSnapshot(c.env, groupedRows.map((row) => row.coinKey));
    const records = recordsRaw.map((row) => ({
      ...row,
      way: row.method === 'auto' ? 'auto' : 'manual',
      txKey: row.txKey ?? row.idempotencyKey ?? null,
      fromAccountName: row.fromAccountName ?? 'Safeheron Gas Wallet',
    }));
    return c.json({
      success: true,
      data: {
        records, total, current, pageSize, pages: Math.ceil(total / pageSize),
        summary: {
          totalByCoin: groupedRows.map((row) => ({
            coinKey: row.coinKey,
            amount: new Decimal(row.amount ?? '0').toFixed(8),
            amountUsd: gasAmountToUsd(row.amount, row.coinKey, pricing),
          })),
          autoCount: Number(summaryCount?.autoCount ?? 0),
          manualCount: Number(summaryCount?.manualCount ?? 0),
        },
        pricing,
      },
    });
  } catch (err: any) {
    console.error('[gas/monitor/topups] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** POST /gas/monitor/rule/save - V4.4 P1/P2 规则保存，不触发资金操作。 */
tradePaymentRoutes.post('/gas/monitor/rule/save', async (c) => {
  try {
    const body = await c.req.json() as any;
    const now = Date.now();
    const accountKey = String(body.accountKey ?? '').trim();
    const coinKey = String(body.coinKey ?? '').trim().toUpperCase();
    const accountName = String(body.accountName ?? '').trim();
    const provider = String(body.provider ?? '').trim();
    if (!accountKey || !coinKey || !accountName || !provider) {
      return c.json({ success: false, code: 400, msg: 'accountKey, accountName, provider and coinKey are required' }, 400);
    }
    if (isPrivySponsorshipRule(accountKey, coinKey)) {
      return c.json({
        success: false,
        code: 400,
        errCode: 'PRIVY_RULE_MANAGED_BY_QUOTA',
        msg: 'Privy sponsorship quota and thresholds must be updated via /gas/sponsorship/quota',
      }, 400);
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return c.json({ success: false, code: 400, errCode: 'INVALID_GAS_RULE', msg: 'enabled must be boolean' }, 400);
    }

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const existing = await db.select().from(gasMonitorRules)
      .where(and(eq(gasMonitorRules.accountKey, accountKey), eq(gasMonitorRules.coinKey, coinKey))).limit(1).get();
    const nullableString = (field: string, fallback: string | null): string | null => {
      if (!(field in body)) return fallback;
      if (body[field] == null || String(body[field]).trim() === '') return null;
      return String(body[field]).trim();
    };
    const p1Threshold = nullableString('p1Threshold', existing?.p1Threshold ?? null);
    const p2Threshold = nullableString('p2Threshold', existing?.p2Threshold ?? null);
    const quotaAmount = nullableString('quotaAmount', existing?.quotaAmount ?? null);
    const p1Operator = String(body.p1Operator ?? existing?.p1Operator ?? 'lte').trim();
    const p2Operator = String(body.p2Operator ?? existing?.p2Operator ?? 'lte').trim();
    const p1IntervalMinutes = Number(body.p1IntervalMinutes ?? existing?.p1IntervalMinutes ?? 30);
    const p2IntervalMinutes = Number(body.p2IntervalMinutes ?? existing?.p2IntervalMinutes ?? 120);
    const validationError = validateGasMonitorRuleConfig({
      p1Threshold, p1Operator, p1IntervalMinutes,
      p2Threshold, p2Operator, p2IntervalMinutes,
      quotaAmount,
    });
    if (validationError) {
      return c.json({ success: false, code: 400, errCode: 'INVALID_GAS_RULE', msg: validationError }, 400);
    }
    const values = {
      accountKey, accountName, provider, coinKey,
      p1Threshold, p1Operator, p1IntervalMinutes,
      p2Threshold, p2Operator, p2IntervalMinutes,
      quotaAmount,
      responsible: body.responsible === undefined ? existing?.responsible ?? null : body.responsible ?? null,
      enabled: body.enabled === undefined ? existing?.enabled ?? true : body.enabled,
      ...(body.autoTopupEnabled !== undefined ? { autoTopupOverride: body.autoTopupEnabled === true } : {}),
      ...(body.topupAmount !== undefined ? { topupAmount: body.topupAmount == null || body.topupAmount === '' ? null : String(body.topupAmount) } : {}),
      updatedBy: trustedAdminActor(c),
      lastUpdatedAt: now,
    };
    if (existing) await db.update(gasMonitorRules).set(values).where(eq(gasMonitorRules.id, existing.id));
    else await db.insert(gasMonitorRules).values(values);
    return c.json({ success: true });
  } catch (err: any) {
    console.error('[gas/monitor/rule/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** GET /gas/sponsorship/quota - Privy Gas Sponsorship 当日额度与使用率。 */
tradePaymentRoutes.get('/gas/sponsorship/quota', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const rule = await db.select().from(gasMonitorRules).where(and(
      eq(gasMonitorRules.accountKey, 'privy-gas-sponsorship'),
      eq(gasMonitorRules.coinKey, 'USD'),
    )).limit(1).get();
    const spendToday = await getPrivyGasSponsorSpendToday(c.env.D1_SAFEHERON_DATABASE!);
    const quota = Number(rule?.quotaAmount ?? '0');
    const usedPercent = quota > 0 ? spendToday / quota * 100 : null;
    return c.json({
      success: true,
      data: {
        quotaAmount: rule?.quotaAmount ?? null,
        spendToday: spendToday.toFixed(4),
        remaining: quota > 0 ? Math.max(0, quota - spendToday).toFixed(4) : null,
        usedPercent: usedPercent == null ? null : usedPercent.toFixed(2),
        p1Threshold: rule?.p1Threshold ?? '90',
        p2Threshold: rule?.p2Threshold ?? '75',
        enabled: rule?.enabled ?? true,
        timeZone: 'UTC',
        updatedAt: Date.now(),
      },
    });
  } catch (err: any) {
    console.error('[gas/sponsorship/quota] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** POST /gas/sponsorship/quota - 调整本系统用于监控的 Privy 当日额度，不触发供应商资金动作。 */
tradePaymentRoutes.post('/gas/sponsorship/quota', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const quotaAmount = String(body.quotaAmount ?? '').trim();
    let quota: Decimal | null = null;
    try { quota = new Decimal(quotaAmount); } catch { /* 由下方统一返回参数错误 */ }
    if (!quotaAmount || !quota?.isFinite() || !quota.isPositive()) {
      return c.json({ success: false, code: 400, msg: 'quotaAmount must be a positive decimal string' }, 400);
    }
    const now = Date.now();
    const existing = await db.select().from(gasMonitorRules).where(and(
      eq(gasMonitorRules.accountKey, 'privy-gas-sponsorship'),
      eq(gasMonitorRules.coinKey, 'USD'),
    )).limit(1).get();
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return c.json({ success: false, code: 400, errCode: 'INVALID_GAS_RULE', msg: 'enabled must be boolean' }, 400);
    }
    const p1 = String(body.p1Threshold ?? existing?.p1Threshold ?? '90').trim();
    const p2 = String(body.p2Threshold ?? existing?.p2Threshold ?? '75').trim();
    const validationError = validateGasMonitorRuleConfig({
      p1Threshold: p1,
      p1Operator: 'gte_percent',
      p1IntervalMinutes: existing?.p1IntervalMinutes ?? 30,
      p2Threshold: p2,
      p2Operator: 'gte_percent',
      p2IntervalMinutes: existing?.p2IntervalMinutes ?? 120,
      quotaAmount,
    });
    if (validationError) {
      return c.json({ success: false, code: 400, errCode: 'INVALID_GAS_RULE', msg: validationError }, 400);
    }
    const enabled = body.enabled === undefined ? existing?.enabled ?? true : body.enabled;
    const values = {
      accountKey: 'privy-gas-sponsorship', accountName: 'Privy Gas Sponsorship', provider: 'Privy', coinKey: 'USD',
      quotaAmount, p1Threshold: p1, p1Operator: 'gte_percent',
      p2Threshold: p2, p2Operator: 'gte_percent', enabled, lastUpdatedAt: now,
      updatedBy: trustedAdminActor(c),
    };
    if (existing) await db.update(gasMonitorRules).set(values).where(eq(gasMonitorRules.id, existing.id));
    else await db.insert(gasMonitorRules).values(values);
    return c.json({ success: true, data: { quotaAmount, p1Threshold: p1, p2Threshold: p2, enabled } });
  } catch (err: any) {
    console.error('[gas/sponsorship/quota save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /gas/monitor/auto-topup/save
 * V4.4 自动补水设置（per-account 开关 + 阈值/目标/上限四参数）。仅保存偏好，不触发资金操作，
 * 生效时机为下一轮 checkAndTopUpGasWallet cron 巡检。
 * Body: { accountKey, coinKey, autoTopupEnabled: boolean, topupAmount?: string,
 *         autoTopupThreshold?, autoTopupTarget?, autoTopupMaxOnce?, autoTopupMaxDay? }
 *   accountKey 必须是服务方级别键（'catfee' 或 'tronsave'），与 GasView 里"补水"按钮使用的 target 对应，
 *   不是 Safeheron 中央 Gas Wallet 的 Vault accountKey。
 * 说明：cron 巡检（checkAndTopUpGasWallet）读取 gas_monitor_rules.auto_topup_override 作为该
 *       账户的显式偏好；未设置过（NULL）时回退 env GAS_WALLET_AUTO_TOPUP_ENABLED 全局开关，
 *       避免这张表的默认值意外关闭现有生产自动补水。
 * ⚠️ 仅 CatFee/TronSave 会被 cron 实际消费——Activation Gas Wallet 目前只有人工补水路径
 *    （POST /gas/monitor/topup），没有自动巡检逻辑，此接口拒绝其他 accountKey，避免管理员
 *    误以为设置了就会自动生效。
 */
tradePaymentRoutes.post('/gas/monitor/auto-topup/save', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const accountKey = String(body.accountKey ?? '').trim();
    const coinKey = String(body.coinKey ?? '').trim();
    if (!accountKey || !coinKey) {
      return c.json({ success: false, code: 400, msg: 'accountKey and coinKey are required' }, 400);
    }
    if (accountKey !== 'catfee' && accountKey !== 'tronsave') {
      return c.json({ success: false, code: 400, msg: `accountKey must be 'catfee' or 'tronsave'` }, 400);
    }
    const now = Date.now();
    const autoTopupOverride = body.autoTopupEnabled === true;
    // 可选四参数（V4.4 原型「自动补水设置」弹窗）：传 null/'' 清除该项（回退 env/内置默认），
    // 不传则保留原值。数值必须为正十进制。
    const parseOptDec = (key: string): { set: boolean; value: string | null } => {
      if (!(key in body)) return { set: false, value: null };
      const raw = body[key];
      if (raw == null || raw === '') return { set: true, value: null };
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${key} must be a positive number`);
      return { set: true, value: String(raw) };
    };
    let threshold, target, maxOnce, maxDay;
    try {
      threshold = parseOptDec('autoTopupThreshold');
      target    = parseOptDec('autoTopupTarget');
      maxOnce   = parseOptDec('autoTopupMaxOnce');
      maxDay    = parseOptDec('autoTopupMaxDay');
    } catch (e: any) {
      return c.json({ success: false, code: 400, msg: e.message }, 400);
    }
    if (threshold.value != null && target.value != null && Number(target.value) <= Number(threshold.value)) {
      return c.json({ success: false, code: 400, msg: '补至目标值必须大于触发阈值' }, 400);
    }
    const topupAmount = body.topupAmount == null || body.topupAmount === '' ? null : String(body.topupAmount);
    const optionalSets = {
      ...(body.topupAmount !== undefined ? { topupAmount } : {}),
      ...(threshold.set ? { autoTopupThreshold: threshold.value } : {}),
      ...(target.set    ? { autoTopupTarget:    target.value }    : {}),
      ...(maxOnce.set   ? { autoTopupMaxOnce:   maxOnce.value }   : {}),
      ...(maxDay.set    ? { autoTopupMaxDay:    maxDay.value }    : {}),
    };
    const existing = await db.select({ id: gasMonitorRules.id, accountName: gasMonitorRules.accountName, provider: gasMonitorRules.provider })
      .from(gasMonitorRules)
      .where(and(eq(gasMonitorRules.accountKey, accountKey), eq(gasMonitorRules.coinKey, coinKey))).limit(1).all();
    if (existing[0]) {
      await db.update(gasMonitorRules).set({ autoTopupOverride, ...optionalSets, updatedBy: trustedAdminActor(c), lastUpdatedAt: now })
        .where(eq(gasMonitorRules.id, existing[0].id));
      const [saved] = await db.select().from(gasMonitorRules).where(eq(gasMonitorRules.id, existing[0].id)).limit(1).all();
      return c.json({ success: true, data: {
        accountKey, coinKey, autoTopupEnabled: autoTopupOverride,
        topupAmount: saved?.topupAmount ?? null,
        autoTopupThreshold: saved?.autoTopupThreshold ?? null,
        autoTopupTarget: saved?.autoTopupTarget ?? null,
        autoTopupMaxOnce: saved?.autoTopupMaxOnce ?? null,
        autoTopupMaxDay: saved?.autoTopupMaxDay ?? null,
      } });
    }
    // 规则行不存在（如从没保存过 P1/P2 规则）时，用账户信息建一行（只落开关与补水参数，不落阈值）
    await db.insert(gasMonitorRules).values({
      accountKey,
      accountName: String(body.accountName ?? accountKey),
      provider: String(body.provider ?? (accountKey === 'tronsave' ? 'TronSave' : 'CatFee')),
      coinKey,
      autoTopupOverride,
      topupAmount,
      autoTopupThreshold: threshold.value,
      autoTopupTarget:    target.value,
      autoTopupMaxOnce:   maxOnce.value,
      autoTopupMaxDay:    maxDay.value,
      enabled: true,
      updatedBy: trustedAdminActor(c),
      lastUpdatedAt: now,
    });
    return c.json({ success: true, data: {
      accountKey, coinKey, autoTopupEnabled: autoTopupOverride, topupAmount,
      autoTopupThreshold: threshold.value, autoTopupTarget: target.value,
      autoTopupMaxOnce: maxOnce.value, autoTopupMaxDay: maxDay.value,
    } });
  } catch (err: any) {
    console.error('[gas/monitor/auto-topup/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /gas/monitor/topup
 * 人工补水：需要共享管理 key + 独立操作员 token，避免共享 key 被误当作操作人。
 * Headers: X-Operator-Token: operatorId:operatorKey
 *          X-Idempotency-Key: 本次人工操作的唯一请求号
 * Body: { coinKey: 'TRX', amount: '10', note?: string }
 */
tradePaymentRoutes.post('/gas/monitor/topup', async (c) => {
  const operator = resolveOperatorToken({
    token: c.req.header('X-Operator-Token'),
    registry: (c.env as any).ADMIN_OPERATOR_KEYS,
  });
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
    c.req.header('X-Operator-Token'), operator.ok ? 'allow' : 'deny',
  );
  if (!operator.ok) return c.json({ success: false, code: operator.status, msg: operator.error }, operator.status);

  const idempotencyKey = c.req.header('X-Idempotency-Key')?.trim();
  if (!idempotencyKey) return c.json({ success: false, code: 400, msg: 'X-Idempotency-Key is required' }, 400);
  if (idempotencyKey.length > 120) return c.json({ success: false, code: 400, msg: 'X-Idempotency-Key is too long' }, 400);

  try {
    const body = await c.req.json() as any;
    const coinKey = String(body.coinKey ?? '').trim().toUpperCase();
    const amount = String(body.amount ?? '').trim();
    if (!coinKey || !amount) return c.json({ success: false, code: 400, msg: 'coinKey and amount are required' }, 400);
    const target = body.target === 'activation' || body.target === 'catfee' || body.target === 'tronsave' ? body.target : '';
    if (!target) return c.json({ success: false, code: 400, msg: 'target must be activation, catfee or tronsave' }, 400);
    const result = await manuallyTopUpGasWallet(c.env, {
      target,
      coinKey,
      amount,
      operator: operator.operatorId,
      idempotencyKey: `gas-manual:${idempotencyKey}`,
      note: body.note == null ? undefined : String(body.note),
    });
    return c.json({ success: true, data: { ...result, operator: operator.operatorId } });
  } catch (err: any) {
    console.error('[gas/monitor/topup] error:', err);
    if (err instanceof GasTopUpError) {
      return c.json({
        success: false,
        code: err.httpStatus,
        errCode: err.errCode,
        msg: err.message,
        retryable: err.retryable,
        ...(err.data ? { data: err.data } : {}),
      }, err.httpStatus);
    }
    return c.json({ success: false, code: 500, errCode: 'INTERNAL_ERROR', msg: err?.message ?? 'manual gas top-up failed', retryable: false }, 500);
  }
});

/** GET /gas/service/transaction - Safeheron Gas Service 逐交易扣费明细。 */
tradePaymentRoutes.get('/gas/service/transaction', async (c) => {
  try {
    const txKey = c.req.query('txKey')?.trim();
    if (!txKey) return c.json({
      success: false, code: 400, errCode: 'INVALID_TX_KEY', msg: 'txKey is required', retryable: false,
    }, 400);
    const data = await createAmlService(c.env).getGasTransactionsByTxKey(txKey);
    return c.json({ success: true, data });
  } catch (err: any) {
    console.error('[gas/service/transaction] error:', err);
    if (err instanceof GasServiceLookupError) {
      return c.json({
        success: false,
        code: err.httpStatus,
        errCode: err.errCode,
        msg: err.message,
        retryable: err.retryable,
      }, err.httpStatus);
    }
    return c.json({
      success: false,
      code: 500,
      errCode: 'INTERNAL_ERROR',
      msg: 'Gas Service transaction query failed',
      retryable: false,
    }, 500);
  }
});

/** GET /gas/reconciliation - 每日 Gas 对账运行汇总与逐笔差异。 */
tradePaymentRoutes.get('/gas/reconciliation', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const date = c.req.query('date')?.trim();
    const provider = c.req.query('provider')?.trim();
    const status = c.req.query('status')?.trim();
    const current = Math.max(1, Number.parseInt(c.req.query('current') ?? '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(c.req.query('pageSize') ?? c.req.query('size') ?? '20', 10) || 20));
    const conditions: any[] = [];
    if (date) conditions.push(eq(gasReconciliationRecords.reconDate, date));
    if (provider) conditions.push(eq(gasReconciliationRecords.provider, provider));
    if (status) conditions.push(eq(gasReconciliationRecords.status, status));
    const where = conditions.length ? and(...conditions) : undefined;
    const [records, count, runs] = await Promise.all([
      db.select().from(gasReconciliationRecords).where(where)
        .orderBy(desc(gasReconciliationRecords.reconciledAt)).limit(pageSize).offset((current - 1) * pageSize).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(gasReconciliationRecords).where(where).get(),
      db.select().from(gasReconciliationRuns)
        .where(date ? eq(gasReconciliationRuns.reconDate, date) : undefined)
        .orderBy(desc(gasReconciliationRuns.reconDate), asc(gasReconciliationRuns.provider)).limit(100).all(),
    ]);
    const total = Number(count?.total ?? 0);
    return c.json({ success: true, data: { records, runs, total, current, pageSize, pages: Math.ceil(total / pageSize) } });
  } catch (err: any) {
    console.error('[gas/reconciliation] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /gas/spend
 * V4.4 Gas 消耗汇总：自有钱包逐笔 Gas 交易 + 服务方每日总额。
 */
tradePaymentRoutes.get('/gas/spend', async (c) => {
  try {
    const database = c.env.D1_SAFEHERON_DATABASE;
    if (!database) return c.json({ success: false, code: 503, msg: 'D1_SAFEHERON_DATABASE not configured' }, 503);
    const db = drizzle(database);
    // 范围三选一：`from`/`to`（YYYY-MM-DD，自定义区间，含两端，最长 366 天）优先；
    // `all=true` 查询全部历史；否则 `days`（默认 30，最大 90）。
    const fromQ = c.req.query('from') || '';
    const toQ   = c.req.query('to')   || '';
    const requestedAccountKey = (c.req.query('accountKey') || '').trim();
    const accountKeyQ = requestedAccountKey === 'gas-wallet' ? 'safeheron-gas-wallet' : requestedAccountKey;
    let since: number; let until: number = Date.now();
    if (/^\d{4}-\d{2}-\d{2}$/.test(fromQ) && /^\d{4}-\d{2}-\d{2}$/.test(toQ)) {
      since = Date.parse(`${fromQ}T00:00:00.000Z`);
      until = Date.parse(`${toQ}T23:59:59.999Z`);
      if (!Number.isFinite(since) || !Number.isFinite(until) || since > until) {
        return c.json({ success: false, code: 400, msg: 'invalid from/to range' }, 400);
      }
      if (until - since > 366 * 24 * 60 * 60 * 1000) {
        return c.json({ success: false, code: 400, msg: 'range too large (max 366 days)' }, 400);
      }
    } else if (c.req.query('all') === 'true') {
      since = 0;
    } else {
      const days = Math.min(90, Math.max(1, Number.parseInt(c.req.query('days') ?? '30', 10) || 30));
      since = Date.now() - days * 24 * 60 * 60 * 1000;
    }
    const gasConditions: any[] = [
      eq(gasTransactions.status, 'confirmed'),
      gte(gasTransactions.tradedAt, since),
      lte(gasTransactions.tradedAt, until),
    ];
    if (accountKeyQ) {
      gasConditions.push(or(
        eq(gasTransactions.accountKey, accountKeyQ),
        and(isNull(gasTransactions.accountKey), eq(gasTransactions.provider, accountKeyQ)),
        ...(accountKeyQ === 'safeheron-gas-wallet' ? [eq(gasTransactions.accountKey, 'gas-wallet'), eq(gasTransactions.provider, 'gas-wallet')] : []),
      ));
    }
    const rows = await db.select({
      chainId: gasTransactions.chainId,
      provider: gasTransactions.provider,
      accountKey: gasTransactions.accountKey,
      accountName: gasTransactions.accountName,
      gasCurrency: gasTransactions.gasCurrency,
      gasAmount: gasTransactions.gasAmount,
      tradedAt: gasTransactions.tradedAt,
      status: gasTransactions.status,
    }).from(gasTransactions)
      .where(and(...gasConditions))
      .orderBy(desc(gasTransactions.tradedAt))
      .all();

    const gasPricing = await getNativeGasPriceSnapshot(c.env, rows.map((row) => row.gasCurrency));
    type OwnAggregate = {
      chainId: string; provider: string; accountKey: string; accountName: string;
      gasCurrency: string; amount: Decimal; amountUsd: Decimal; txCount: number;
    };
    const byChain = new Map<string, OwnAggregate>();
    const byAccount = new Map<string, Omit<OwnAggregate, 'chainId'> & { chains: Set<string> }>();
    const byDay = new Map<string, { date: string; amountUsd: Decimal; usdComplete: boolean; txCount: number; native: Map<string, Decimal>; sources: Set<string> }>();
    const unpricedCurrencies = new Set<string>();
    for (const row of rows) {
      let amount: Decimal;
      try { amount = new Decimal(row.gasAmount ?? '0'); } catch { continue; }
      const currency = row.gasCurrency ?? CHAIN_GAS_CURRENCY[row.chainId] ?? row.chainId;
      const amountUsdText = gasAmountToUsd(amount.toString(), currency, gasPricing);
      if (!amount.isZero() && amountUsdText == null) unpricedCurrencies.add(currency);
      const amountUsd = new Decimal(amountUsdText ?? '0');
      const rawAccountKey = row.accountKey ?? row.provider;
      const accountKey = rawAccountKey === 'gas-wallet' ? 'safeheron-gas-wallet' : rawAccountKey;
      const accountName = row.accountName ?? GAS_ACCOUNT_NAMES[accountKey] ?? row.provider;
      const chainKey = `${row.chainId}:${row.provider}:${accountKey}:${currency}`;
      const chain = byChain.get(chainKey) ?? {
        chainId: row.chainId,
        provider: row.provider,
        accountKey,
        accountName,
        gasCurrency: currency,
        amount: new Decimal(0),
        amountUsd: new Decimal(0),
        txCount: 0,
      };
      chain.amount = chain.amount.plus(amount);
      chain.amountUsd = chain.amountUsd.plus(amountUsd);
      chain.txCount += 1;
      byChain.set(chainKey, chain);

      const accountMapKey = `${accountKey}:${currency}`;
      const account = byAccount.get(accountMapKey) ?? {
        provider: row.provider, accountKey, accountName, gasCurrency: currency,
        amount: new Decimal(0), amountUsd: new Decimal(0), txCount: 0, chains: new Set<string>(),
      };
      account.amount = account.amount.plus(amount);
      account.amountUsd = account.amountUsd.plus(amountUsd);
      account.txCount += 1;
      account.chains.add(row.chainId);
      byAccount.set(accountMapKey, account);

      const date = new Date(row.tradedAt ?? 0).toISOString().slice(0, 10);
      const day = byDay.get(date) ?? { date, amountUsd: new Decimal(0), usdComplete: true, txCount: 0, native: new Map<string, Decimal>(), sources: new Set<string>() };
      day.amountUsd = day.amountUsd.plus(amountUsd);
      if (!amount.isZero() && amountUsdText == null) day.usdComplete = false;
      day.txCount += 1;
      day.native.set(currency, (day.native.get(currency) ?? new Decimal(0)).plus(amount));
      day.sources.add(accountKey);
      byDay.set(date, day);
    }

    const [privyToday, catfeeToday, tronsaveToday] = await Promise.all([
      getPrivyGasSponsorSpendToday(database),
      getCatFeeSpendToday(database),
      getTronSaveSpendToday(database),
    ]);
    const spendDate = new Date().toISOString().slice(0, 10);
    const [safeheronTodayRow, gasWalletTodayRows, trxPriceRaw] = await Promise.all([
      db.select({ amount: gasProviderDailySpend.amountUsd }).from(gasProviderDailySpend).where(and(
        eq(gasProviderDailySpend.provider, 'Safeheron Gas Service'), eq(gasProviderDailySpend.spendDate, spendDate),
      )).limit(1).get(),
      db.select({ amount: gasTopupRecords.amount }).from(gasTopupRecords).where(gte(gasTopupRecords.createdAt, Date.parse(`${spendDate}T00:00:00.000Z`))).all(),
      getTrxPriceUsd(c.env).catch(() => null),
    ]);
    const asDecimal = (value: unknown): Decimal => {
      try {
        const parsed = new Decimal(String(value ?? '0'));
        return parsed.isFinite() ? parsed : new Decimal(0);
      } catch {
        return new Decimal(0);
      }
    };
    const safeheronToday = asDecimal(safeheronTodayRow?.amount);
    const gasWalletTodayTrx = gasWalletTodayRows.reduce((sum, row) => sum.plus(asDecimal(row.amount)), new Decimal(0));
    const trxPrice = trxPriceRaw != null && Number.isFinite(trxPriceRaw) && trxPriceRaw > 0
      ? new Decimal(trxPriceRaw)
      : null;
    const gasWalletTodayUsd = gasWalletTodayTrx.isZero()
      ? new Decimal(0)
      : trxPrice?.mul(gasWalletTodayTrx) ?? null;

    // 服务方按日历史（原型消耗趋势/按日展开的服务方行）：gas_provider_daily_spend 逐日累计表，
    // 每次本接口/告警 cron 运行时按 (provider, 日期) 幂等覆盖当天值，历史行沉淀后即可回溯。
    const sinceDate = new Date(since).toISOString().slice(0, 10);
    const untilDate = new Date(until).toISOString().slice(0, 10);
    for (const [provider, amountUsd, source] of [
      ['Privy Gas Sponsorship', new Decimal(privyToday), 'privy_apps_getGasSpend'],
      ['CatFee', new Decimal(catfeeToday), 'usage_tracker'],
      ['TronSave', new Decimal(tronsaveToday), 'usage_tracker'],
    ] as const) {
      await db.insert(gasProviderDailySpend).values({
        provider,
        spendDate,
        amountUsd: amountUsd.toFixed(4),
        source,
        updatedAt: Date.now(),
      }).onConflictDoUpdate({
        target: [gasProviderDailySpend.provider, gasProviderDailySpend.spendDate],
        set: { amountUsd: amountUsd.toFixed(4), source, updatedAt: Date.now() },
      }).catch((error: any) => console.error(`[gas/spend] provider daily spend write failed: ${provider}`, error));
    }

    // 当天快照先写后读，保证首次打开页面也能出现在当前区间。Gas Wallet 是中央钱包
    // 向各 Gas 目标的实际补水出账，按补水记录归日；历史 USD 暂按本次查询时 TRX 汇率折算。
    const [providerRows, rangeTopups] = await Promise.all([
      db.select().from(gasProviderDailySpend)
        .where(and(gte(gasProviderDailySpend.spendDate, sinceDate), lte(gasProviderDailySpend.spendDate, untilDate)))
        .orderBy(asc(gasProviderDailySpend.spendDate))
        .all(),
      db.select({ amount: gasTopupRecords.amount, createdAt: gasTopupRecords.createdAt }).from(gasTopupRecords)
        .where(and(gte(gasTopupRecords.createdAt, since), lte(gasTopupRecords.createdAt, until))).all(),
    ]);
    type ProviderDay = {
      date: string;
      privyGasSponsorshipUsd: Decimal;
      safeheronGasServiceUsd: Decimal;
      catfeeUsd: Decimal;
      tronsaveUsd: Decimal;
      gasWalletTopupTrx: Decimal;
      gasWalletUsd: Decimal | null;
    };
    const emptyProviderDay = (date: string): ProviderDay => ({
      date,
      privyGasSponsorshipUsd: new Decimal(0),
      safeheronGasServiceUsd: new Decimal(0),
      catfeeUsd: new Decimal(0),
      tronsaveUsd: new Decimal(0),
      gasWalletTopupTrx: new Decimal(0),
      gasWalletUsd: new Decimal(0),
    });
    const providerByDay = new Map<string, ProviderDay>();
    for (const row of providerRows) {
      if (accountKeyQ && gasProviderLabelToAccountKey(row.provider) !== accountKeyQ) continue;
      const d = providerByDay.get(row.spendDate) ?? emptyProviderDay(row.spendDate);
      const usd = asDecimal(row.amountUsd);
      if (row.provider === 'Privy Gas Sponsorship') d.privyGasSponsorshipUsd = d.privyGasSponsorshipUsd.plus(usd);
      else if (row.provider === 'Safeheron Gas Service') d.safeheronGasServiceUsd = d.safeheronGasServiceUsd.plus(usd);
      else if (row.provider === 'CatFee') d.catfeeUsd = d.catfeeUsd.plus(usd);
      else if (row.provider === 'TronSave') d.tronsaveUsd = d.tronsaveUsd.plus(usd);
      providerByDay.set(row.spendDate, d);
    }
    for (const row of rangeTopups) {
      if (accountKeyQ && accountKeyQ !== 'safeheron-gas-wallet') continue;
      const date = new Date(row.createdAt).toISOString().slice(0, 10);
      const d = providerByDay.get(date) ?? emptyProviderDay(date);
      const trx = asDecimal(row.amount);
      d.gasWalletTopupTrx = d.gasWalletTopupTrx.plus(trx);
      if (!trx.isZero()) {
        d.gasWalletUsd = trxPrice && d.gasWalletUsd != null
          ? d.gasWalletUsd.plus(trx.mul(trxPrice))
          : null;
      }
      providerByDay.set(date, d);
    }
    const providerDays = [...providerByDay.values()].sort((a, b) => a.date.localeCompare(b.date));
    const rangeTotals = providerDays.reduce((total, day) => ({
      privyGasSponsorshipUsd: total.privyGasSponsorshipUsd.plus(day.privyGasSponsorshipUsd),
      safeheronGasServiceUsd: total.safeheronGasServiceUsd.plus(day.safeheronGasServiceUsd),
      catfeeUsd: total.catfeeUsd.plus(day.catfeeUsd),
      tronsaveUsd: total.tronsaveUsd.plus(day.tronsaveUsd),
      gasWalletTopupTrx: total.gasWalletTopupTrx.plus(day.gasWalletTopupTrx),
      gasWalletUsd: total.gasWalletUsd == null || day.gasWalletUsd == null
        ? null
        : total.gasWalletUsd.plus(day.gasWalletUsd),
    }), {
      privyGasSponsorshipUsd: new Decimal(0), safeheronGasServiceUsd: new Decimal(0), catfeeUsd: new Decimal(0),
      tronsaveUsd: new Decimal(0), gasWalletTopupTrx: new Decimal(0), gasWalletUsd: new Decimal(0) as Decimal | null,
    });
    // 消耗与补水本金是两种资金口径。rangeUsd/totalUsd 只统计实际 Gas 服务消耗；
    // Gas Wallet → 服务商的充值本金单列 fundingFlow，避免同一资金重复计为成本。
    const rangeUsd = rangeTotals.privyGasSponsorshipUsd.plus(rangeTotals.safeheronGasServiceUsd)
      .plus(rangeTotals.catfeeUsd).plus(rangeTotals.tronsaveUsd);
    const ownWalletTotalUsd = [...byChain.values()].reduce((sum, row) => sum.plus(row.amountUsd), new Decimal(0));
    const sourceToday = {
      'privy-gas-sponsorship': new Decimal(privyToday),
      'safeheron-gas-service': safeheronToday,
      catfee: new Decimal(catfeeToday),
      tronsave: new Decimal(tronsaveToday),
    } as const;
    const selectedTodayUsd = Object.entries(sourceToday)
      .filter(([accountKey]) => !accountKeyQ || accountKey === accountKeyQ)
      .reduce((sum, [, value]) => sum.plus(value), new Decimal(0));
    const ownAccountRecords = [...byAccount.values()].map((row) => ({
      accountKey: row.accountKey,
      accountName: row.accountName,
      provider: row.provider,
      category: 'consumption' as const,
      granularity: 'transaction' as const,
      chains: [...row.chains].sort(),
      amount: row.amount.toFixed(8),
      gasCurrency: row.gasCurrency,
      amountUsd: row.amount.isZero() || gasPricing.pricesUsd[row.gasCurrency] != null ? row.amountUsd.toFixed(8) : null,
      txCount: row.txCount,
    }));
    const providerAccountRecords = [
      { accountKey: 'privy-gas-sponsorship', accountName: GAS_ACCOUNT_NAMES['privy-gas-sponsorship'], provider: 'Privy', category: 'consumption' as const, amount: null, gasCurrency: 'USD', amountUsd: rangeTotals.privyGasSponsorshipUsd },
      { accountKey: 'safeheron-gas-service', accountName: GAS_ACCOUNT_NAMES['safeheron-gas-service'], provider: 'Safeheron', category: 'consumption' as const, amount: null, gasCurrency: 'USD', amountUsd: rangeTotals.safeheronGasServiceUsd },
      { accountKey: 'catfee', accountName: GAS_ACCOUNT_NAMES.catfee, provider: 'CatFee', category: 'consumption' as const, amount: null, gasCurrency: 'USD', amountUsd: rangeTotals.catfeeUsd },
      { accountKey: 'tronsave', accountName: GAS_ACCOUNT_NAMES.tronsave, provider: 'TronSave', category: 'consumption' as const, amount: null, gasCurrency: 'USD', amountUsd: rangeTotals.tronsaveUsd },
      { accountKey: 'safeheron-gas-wallet', accountName: GAS_ACCOUNT_NAMES['safeheron-gas-wallet'], provider: 'Safeheron', category: 'funding' as const, amount: rangeTotals.gasWalletTopupTrx.toFixed(4), gasCurrency: 'TRX', amountUsd: rangeTotals.gasWalletUsd },
    ].filter((row) => (!accountKeyQ || row.accountKey === accountKeyQ)
      && (row.category === 'funding' ? !rangeTotals.gasWalletTopupTrx.isZero() : row.amountUsd?.isPositive()))
      .map((row) => ({
        ...row,
        granularity: 'daily_bill' as const,
        amountUsd: row.amountUsd?.toFixed(4) ?? null,
        txCount: null,
      }));
    // 消耗占比分母统一为「自有钱包已定价消耗 + 服务方消耗」。任一非零自有钱包币种
    // 无法取价时不能保证完整分母，所有 consumption 行返回 sharePercent=null；
    // funding 本金始终不参与消耗占比。
    const consumptionTotalUsd = unpricedCurrencies.size === 0
      ? ownWalletTotalUsd.plus(rangeUsd)
      : null;
    const byAccountRecords = [...ownAccountRecords, ...providerAccountRecords].map((row) => ({
      ...row,
      sharePercent: gasSpendSharePercent(row.amountUsd, row.category, consumptionTotalUsd),
    }));
    const rangeDays = Math.max(1, Math.ceil((until - since) / (24 * 60 * 60 * 1000)));
    const dailyAvgUsd = consumptionTotalUsd == null ? null : consumptionTotalUsd.div(rangeDays).toFixed(4);
    const nativeSharePercent = consumptionTotalUsd == null || consumptionTotalUsd.isZero()
      ? null
      : ownWalletTotalUsd.div(consumptionTotalUsd).mul(100).toFixed(1);

    let accountDetail: Record<string, unknown> | null = null;
    if (accountKeyQ) {
      const [snapshot, activeAlert, rule] = await Promise.all([
        getGasMonitorExternalSnapshot(c.env, c.executionCtx),
        db.select().from(gasMonitorAlerts).where(and(
          eq(gasMonitorAlerts.accountKey, accountKeyQ),
          eq(gasMonitorAlerts.status, 'active'),
        )).orderBy(asc(gasMonitorAlerts.level)).limit(1).get(),
        db.select().from(gasMonitorRules).where(eq(gasMonitorRules.accountKey, accountKeyQ)).limit(1).get(),
      ]);
      let balances: Array<{ coinKey: string; balance: string }> = [];
      if (accountKeyQ === 'safeheron-gas-wallet') {
        balances = snapshot.gasWallet.balances.map((item: any) => ({ coinKey: normalizeNativeGasCurrency(item.coinKey ?? item.symbol), balance: String(item.balance ?? item.amount ?? '0') }));
      } else if (accountKeyQ === 'safeheron-activation-gas-wallet') {
        balances = snapshot.activationAccount.balances.map((item: any) => ({ coinKey: normalizeNativeGasCurrency(item.coinKey ?? item.symbol), balance: String(item.balance ?? item.amount ?? '0') }));
      } else if (accountKeyQ === 'safeheron-gas-service') {
        balances = snapshot.gasService.balances.map((item: any) => ({ coinKey: normalizeNativeGasCurrency(item.coinKey ?? item.symbol), balance: String(item.balance ?? item.amount ?? '0') }));
      } else if (accountKeyQ === 'catfee' && snapshot.catfee.balanceTrx != null) {
        balances = [{ coinKey: 'TRX', balance: snapshot.catfee.balanceTrx.toFixed(4) }];
      } else if (accountKeyQ === 'tronsave') {
        balances = snapshot.tronSaveAccount.balances.map((item: any) => ({ coinKey: normalizeNativeGasCurrency(item.coinKey ?? item.symbol), balance: String(item.balance ?? item.amount ?? '0') }));
      } else if (accountKeyQ === 'privy-gas-sponsorship') {
        balances = [{ coinKey: 'USD', balance: privyToday.toFixed(4) }];
      }
      const preferredCurrency = byAccountRecords.find((row) => row.accountKey === accountKeyQ && row.gasCurrency)?.gasCurrency;
      const selectedBalance = balances.find((balance) => balance.coinKey === preferredCurrency) ?? (balances.length === 1 ? balances[0] : null);
      const balancePricing = await getNativeGasPriceSnapshot(c.env, balances.map((balance) => balance.coinKey));
      const balanceUsd = selectedBalance
        ? gasAmountToUsd(selectedBalance.balance, selectedBalance.coinKey, balancePricing, 4)
        : null;
      accountDetail = {
        accountKey: accountKeyQ,
        accountName: GAS_ACCOUNT_NAMES[accountKeyQ] ?? rule?.accountName ?? accountKeyQ,
        balance: selectedBalance?.balance ?? null,
        coinKey: selectedBalance?.coinKey ?? null,
        balanceUsd,
        balances: balances.map((balance) => ({
          ...balance,
          balanceUsd: gasAmountToUsd(balance.balance, balance.coinKey, balancePricing, 4),
        })),
        level: activeAlert?.level ?? null,
        lastCheckedAt: snapshot.updatedAt,
      };
    }

    return c.json({
      success: true,
      data: {
        range: { since, until, from: sinceDate, to: untilDate, days: rangeDays },
        grandTotalUsd: consumptionTotalUsd?.toFixed(4) ?? null,
        dailyAvgUsd,
        nativeSharePercent,
        grandTotalPriced: consumptionTotalUsd != null,
        account: accountDetail,
        ownWallet: {
          // 不再把 SOL/ETH/BNB/TRX 原生数量直接相加；保留 total=null 明确提示旧字段已废弃。
          total: null,
          totalUsd: unpricedCurrencies.size === 0 ? ownWalletTotalUsd.toFixed(8) : null,
          transactionCount: rows.length,
          byChain: [...byChain.values()].map((row) => ({
            chainId: row.chainId, provider: row.provider, accountKey: row.accountKey, accountName: row.accountName,
            gasCurrency: row.gasCurrency,
            amount: row.amount.toFixed(8),
            amountUsd: row.amount.isZero() || gasPricing.pricesUsd[row.gasCurrency] != null ? row.amountUsd.toFixed(8) : null,
            txCount: row.txCount,
          })),
          byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).map((row) => ({
            date: row.date,
            amountUsd: row.usdComplete ? row.amountUsd.toFixed(8) : null,
            txCount: row.txCount,
            source: row.sources.size === 1 ? [...row.sources][0] : 'multiple',
            sources: [...row.sources].sort(),
            nativeAmounts: [...row.native.entries()].map(([currency, amount]) => ({ currency, amount: amount.toFixed(8) })),
          })),
          detailAvailable: true,
          unpricedCurrencies: [...unpricedCurrencies].sort(),
        },
        byAccount: byAccountRecords,
        serviceProvider: {
          todayUsd: selectedTodayUsd.toFixed(4),
          rangeUsd: rangeUsd.toFixed(4),
          rangeTotals: {
            privyGasSponsorshipUsd: rangeTotals.privyGasSponsorshipUsd.toFixed(4),
            safeheronGasServiceUsd: rangeTotals.safeheronGasServiceUsd.toFixed(4),
            catfeeUsd: rangeTotals.catfeeUsd.toFixed(4),
            tronsaveUsd: rangeTotals.tronsaveUsd.toFixed(4),
            gasWalletTopupTrx: rangeTotals.gasWalletTopupTrx.toFixed(4),
            gasWalletUsd: rangeTotals.gasWalletUsd?.toFixed(4) ?? null,
          },
          fundingFlow: {
            todayTrx: gasWalletTodayTrx.toFixed(4),
            todayUsd: gasWalletTodayUsd?.toFixed(4) ?? null,
            rangeTrx: rangeTotals.gasWalletTopupTrx.toFixed(4),
            rangeUsd: rangeTotals.gasWalletUsd?.toFixed(4) ?? null,
          },
          today: {
            privyGasSponsorshipUsd: privyToday.toFixed(4), safeheronGasServiceUsd: safeheronToday.toFixed(4),
            catfeeUsd: catfeeToday.toFixed(4), tronsaveUsd: tronsaveToday.toFixed(4),
            gasWalletTopupTrx: gasWalletTodayTrx.toFixed(4), gasWalletTopupUsd: gasWalletTodayUsd?.toFixed(4) ?? null,
          },
          sources: [
            { key: 'privy-gas-sponsorship', name: 'Privy Gas Sponsorship', category: 'consumption', todayUsd: privyToday.toFixed(4), rangeUsd: rangeTotals.privyGasSponsorshipUsd.toFixed(4), detailAvailable: false },
            { key: 'safeheron-gas-service', name: 'Safeheron Gas Service', category: 'consumption', todayUsd: safeheronToday.toFixed(4), rangeUsd: rangeTotals.safeheronGasServiceUsd.toFixed(4), detailAvailable: true },
            { key: 'catfee', name: 'CatFee', category: 'consumption', todayUsd: catfeeToday.toFixed(4), rangeUsd: rangeTotals.catfeeUsd.toFixed(4), detailAvailable: false },
            { key: 'tronsave', name: 'TronSave', category: 'consumption', todayUsd: tronsaveToday.toFixed(4), rangeUsd: rangeTotals.tronsaveUsd.toFixed(4), detailAvailable: false },
            { key: 'safeheron-gas-wallet', name: 'Safeheron Gas Wallet', category: 'funding', todayUsd: gasWalletTodayUsd?.toFixed(4) ?? null, rangeUsd: rangeTotals.gasWalletUsd?.toFixed(4) ?? null, quantity: gasWalletTodayTrx.toFixed(4), rangeQuantity: rangeTotals.gasWalletTopupTrx.toFixed(4), currency: 'TRX', detailAvailable: true },
          ],
          // 按日历史来自 gas_provider_daily_spend 逐日沉淀；表上线（2026-08）前的日期无行可查
          byDay: providerDays.map((d) => ({
            date: d.date,
            // 动态来源结构：key 与 serviceProvider.sources[].key 完全一致；固定字段保留兼容。
            sources: {
              'privy-gas-sponsorship': d.privyGasSponsorshipUsd.toFixed(4),
              'safeheron-gas-service': d.safeheronGasServiceUsd.toFixed(4),
              catfee: d.catfeeUsd.toFixed(4),
              tronsave: d.tronsaveUsd.toFixed(4),
              'safeheron-gas-wallet': d.gasWalletUsd?.toFixed(4) ?? null,
            },
            privyGasSponsorshipUsd: d.privyGasSponsorshipUsd.toFixed(4),
            safeheronGasServiceUsd: d.safeheronGasServiceUsd.toFixed(4),
            catfeeUsd: d.catfeeUsd.toFixed(4),
            tronsaveUsd: d.tronsaveUsd.toFixed(4),
            gasWalletTopupTrx: d.gasWalletTopupTrx.toFixed(4),
            gasWalletUsd: d.gasWalletUsd?.toFixed(4) ?? null,
            fundingFlowUsd: d.gasWalletUsd?.toFixed(4) ?? null,
            totalUsd: d.privyGasSponsorshipUsd.plus(d.safeheronGasServiceUsd).plus(d.catfeeUsd).plus(d.tronsaveUsd).toFixed(4),
          })),
          detailAvailable: true,
          note: 'Safeheron Gas Service 支持 txKey 逐笔明细；Privy/CatFee/TronSave 按供应商可用能力提供日聚合；Gas Wallet 历史 USD 使用查询时 TRX 汇率估值。',
        },
        pricing: gasPricing,
        filters: { accountKey: accountKeyQ || null, requestedAccountKey: requestedAccountKey || null },
        timeZone: 'UTC',
        updatedAt: Date.now(),
      },
    });
  } catch (err: any) {
    console.error('[gas/spend] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /gas/transactionList
 * Gas费交易明细分页列表
 * Query: txHash, walletAddress, chainId, txType, status, current, pageSize
 */
tradePaymentRoutes.get('/gas/transactionList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const txHashQ   = q.txHash        || '';
    const walletQ   = q.walletAddress  || '';
    const chainQ    = q.chainId        || '';
    const typeQ     = q.txType         || '';
    const statusQ   = q.status         || '';
    const providerQ = q.provider       || '';
    const accountKeyQ = q.accountKey   || '';
    if (statusQ && !GAS_TRANSACTION_STATUSES.includes(statusQ as typeof GAS_TRANSACTION_STATUSES[number])) {
      return c.json({
        success: false,
        code: 400,
        errCode: 'INVALID_GAS_TRANSACTION_STATUS',
        msg: `status must be one of: ${GAS_TRANSACTION_STATUSES.join(', ')}`,
        data: { allowedValues: GAS_TRANSACTION_STATUSES },
      }, 400);
    }
    // 时间范围（ms，闭区间）：Gas 消耗页「当天交易请求消费明细」按日钻取用——
    // 传该日 00:00:00.000Z ~ 23:59:59.999Z 即得当天逐笔
    const startTime = q.startTime ? parseInt(q.startTime, 10) : null;
    const endTime   = q.endTime   ? parseInt(q.endTime,   10) : null;
    const current   = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize  = Math.min(q.exportMode === 'csv' ? CSV_EXPORT_MAX_ROWS : 100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset    = (current - 1) * pageSize;

    const conditions: any[] = [];
    if (txHashQ)  conditions.push(likeOrExact(gasTransactions.txHash,      txHashQ));
    if (walletQ)  conditions.push(or(
      likeOrExact(gasTransactions.fromAddress, walletQ),
      likeOrExact(gasTransactions.toWallet,    walletQ),
    ));
    if (chainQ)   conditions.push(eq(gasTransactions.chainId,  chainQ));
    if (typeQ)    conditions.push(eq(gasTransactions.txType,   typeQ));
    if (statusQ)  conditions.push(eq(gasTransactions.status,   statusQ));
    if (providerQ) conditions.push(eq(gasTransactions.provider, providerQ));
    if (accountKeyQ) {
      const canonicalAccountKey = accountKeyQ === 'gas-wallet' ? 'safeheron-gas-wallet' : accountKeyQ;
      conditions.push(or(
        eq(gasTransactions.accountKey, canonicalAccountKey),
        and(isNull(gasTransactions.accountKey), eq(gasTransactions.provider, canonicalAccountKey)),
        ...(canonicalAccountKey === 'safeheron-gas-wallet'
          ? [eq(gasTransactions.accountKey, 'gas-wallet'), eq(gasTransactions.provider, 'gas-wallet')]
          : []),
      ));
    }
    if (startTime != null && Number.isFinite(startTime)) conditions.push(gte(gasTransactions.tradedAt, startTime));
    if (endTime   != null && Number.isFinite(endTime))   conditions.push(lte(gasTransactions.tradedAt, endTime));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRow, gasSummaryRows, failureRow] = await Promise.all([
      db.select().from(gasTransactions).where(whereClause)
        .orderBy(desc(gasTransactions.tradedAt))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(gasTransactions).where(whereClause).get(),
      db.select({
        gasCurrency: gasTransactions.gasCurrency,
        amount: sql<string>`CAST(COALESCE(SUM(CAST(gas_amount AS REAL)), 0) AS TEXT)`,
      }).from(gasTransactions).where(whereClause).groupBy(gasTransactions.gasCurrency).all(),
      db.select({
        failCount: sql<number>`SUM(CASE WHEN status IN ('packing_failed','confirmation_failed') THEN 1 ELSE 0 END)`,
      }).from(gasTransactions).where(whereClause).get(),
    ]);

    const total = Number(countRow?.total ?? 0);
    const gasPricing = await getNativeGasPriceSnapshot(c.env, [
      ...rows.map((row) => row.gasCurrency),
      ...gasSummaryRows.map((row) => row.gasCurrency),
    ]);

    const chainName: Record<string, string> = {
      SOL: 'Solana', ETH: 'Ethereum', TRON: 'Tron', BNB: 'BNB Chain',
    };
    const txTypeLabel: Record<string, string> = {
      open_position:  '开仓',
      close_position: '平仓',
      transfer:       '划转',
      deposit:        '入金',
      withdrawal:     '出金',
      collection:     '归集',
      activation:     '地址激活',
    };
    const statusLabel: Record<string, string> = {
      pending_packing:     '待打包',
      packing_failed:      '打包失败',
      packing_success:     '打包成功待确认',
      on_chain_confirming: '链上确认中',
      confirmed:           '确认完成',
      confirmation_failed: '确认失败',
    };

    const records = rows.map((r) => {
      const accountKey = (r.accountKey ?? r.provider) === 'gas-wallet' ? 'safeheron-gas-wallet' : (r.accountKey ?? r.provider);
      return ({
      txId:        r.txId,
      chainId:     r.chainId,
      provider:    r.provider,
      accountKey,
      accountName: r.accountName ?? GAS_ACCOUNT_NAMES[accountKey] ?? r.provider,
      uiChain:     chainName[r.chainId]    ?? r.chainId,
      txHash:      r.txHash,
      txType:      r.txType,
      uiTxType:    txTypeLabel[r.txType]   ?? r.txType,
      token:       r.token,
      gasCurrency: r.gasCurrency,
      gasAmount:   r.gasAmount,
      amountUsd:   gasAmountToUsd(r.gasAmount, r.gasCurrency, gasPricing),
      priceUsd:    r.gasCurrency ? gasPricing.pricesUsd[r.gasCurrency] ?? null : null,
      fromAddress: r.fromAddress,
      toWallet:    r.toWallet,
      status:      r.status,
      uiStatus:    statusLabel[r.status]   ?? r.status,
      tradedAt:    r.tradedAt,
      });
    });
    let totalUsdComplete = true;
    const totalUsd = gasSummaryRows.reduce((sum, row) => {
      const amount = new Decimal(row.amount ?? '0');
      const usd = gasAmountToUsd(amount.toString(), row.gasCurrency, gasPricing);
      if (!amount.isZero() && usd == null) totalUsdComplete = false;
      return usd == null ? sum : sum.plus(usd);
    }, new Decimal(0));

    return c.json({
      success: true,
      data: {
        records, total, current, pageSize, pages: Math.ceil(total / pageSize),
        summary: {
          totalNative: gasSummaryRows.filter((row) => row.gasCurrency != null).map((row) => ({
            gasCurrency: row.gasCurrency,
            amount: new Decimal(row.amount ?? '0').toFixed(8),
          })),
          totalUsd: totalUsdComplete ? totalUsd.toFixed(4) : null,
          failCount: Number(failureRow?.failCount ?? 0),
        },
        statusOptions: GAS_TRANSACTION_STATUS_OPTIONS,
        pricing: gasPricing,
      },
    });
  } catch (err: any) {
    console.error('[gas/transactionList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 资产归集管理
// ================================================================

/**
 * GET /collection/pendingList
 * 待归集列表（Tab: 待归集）
 * 从 userDepositAddresses + userBalances 查出当前有余额待归集的用户钱包
 * Query: userId, tradeAccountId, address, current, pageSize
 */
tradePaymentRoutes.get('/collection/pendingList', async (c) => {
  const stepMs: Record<string, number> = {};
  const tStart = Date.now();
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const userIdQ    = q.userId         || '';
    const accountQ   = q.tradeAccountId || '';
    const addressQ   = q.address        || '';
    // BSC_BNB 是 wallet-sweep.ts 内部历史命名；本接口对外统一用 BSC（与 collection_strategies/
    // collection_tasks 一致），BSC_BNB 当兼容别名接受。
    const chainIdQ   = q.chainId === 'BSC_BNB' ? 'BSC' : (q.chainId || '');
    const tokenQ     = q.token          || '';
    const current    = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize   = Math.min(q.exportMode === 'csv' ? CSV_EXPORT_MAX_ROWS : 100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset     = (current - 1) * pageSize;

    // 候选池：全量活跃存款地址（SOL/ETH/TRON）× 该链支持的币种，不再依赖 user_balances。
    // ⚠️ 账本(user_balances) 只有 SOL_USDC 一条入金路径会写（deposit-monitor.ts 的
    // isSolanaUsdc 分支）；ETH/BSC/TRON/SOL_USDT 全部走"direct 模式"只发 MUSD 不上账本，
    // 之前按账本选候选会导致这些链的存款永远不出现在待归集列表——哪怕链上明明有余额、
    // 且归集执行器（不依赖账本，直接扫活跃地址）照常能收走。改为跟归集执行器同源。
    const addrConditions: any[] = [eq(userDepositAddresses.status, 'active')];
    if (userIdQ)  addrConditions.push(likeOrExact(userDepositAddresses.userId, userIdQ));
    if (addressQ) addrConditions.push(likeOrExact(userDepositAddresses.address, addressQ));
    // BSC 稳定币复用 ETH 地址（同一把 EVM 私钥，链上是两条独立网络），按 chainId=BSC 筛时
    // 要查 ETH 地址表再在下方按币种组合筛回 BSC，这里先放行 ETH 行。
    if (chainIdQ) addrConditions.push(eq(userDepositAddresses.chainId, chainIdQ === 'BSC' ? 'ETH' : chainIdQ));

    const addrRows = await db.select({
        userId:  userDepositAddresses.userId,
        chainId: userDepositAddresses.chainId,
        address: userDepositAddresses.address,
      }).from(userDepositAddresses)
        .where(and(...addrConditions))
        .groupBy(userDepositAddresses.address)
        .all();
    stepMs.addrQuery = Date.now() - tStart;

    // 每条活跃地址 × 该链支持的币种组合出候选；ETH 地址额外叠加 BSC（同地址不同网络）
    const CHAIN_TOKEN_COMBOS: Record<string, { chainId: string; symbol: string }[]> = {
      SOL:  [{ chainId: 'SOL', symbol: 'USDC' }, { chainId: 'SOL', symbol: 'USDT' }],
      ETH:  [
        { chainId: 'ETH', symbol: 'USDC' }, { chainId: 'ETH', symbol: 'USDT' },
        { chainId: 'BSC', symbol: 'USDC' }, { chainId: 'BSC', symbol: 'USDT' },
      ],
      TRON: [{ chainId: 'TRON', symbol: 'USDT' }, { chainId: 'TRON', symbol: 'USDC' }],
    };

    let baseRecords = addrRows.flatMap((a) => {
      const combos = CHAIN_TOKEN_COMBOS[a.chainId] ?? [];
      return combos.map((cb) => ({
        userId:         a.userId,
        tradeAccountId: a.userId,
        address:        a.address,
        chainId:        cb.chainId,
        token:          `${cb.chainId}_${cb.symbol}`,
        ledgerAmount:   '0.0000', // 账本口径覆盖不全（见上），不再作为参考值来源
      }));
    });
    if (accountQ) baseRecords = baseRecords.filter(r => r.tradeAccountId.includes(accountQ));
    if (chainIdQ) baseRecords = baseRecords.filter(r => r.chainId === chainIdQ);
    if (tokenQ)   baseRecords = baseRecords.filter(r => r.token === tokenQ || r.token.endsWith(`_${tokenQ}`));

    // 全量候选实查链上余额（SOL 合并 getMultipleAccounts / EVM Multicall3 / TRON eth_call），
    // 过滤链上>0 的行后内存分页——这才是"待归集"的真实口径（与归集执行器同源）。
    //
    // 快照缓存（KV，TTL 60s，按筛选条件为键）：刷新/翻页复用同一份实查结果不再扫链，
    // 省 Ankr credits；current/pageSize 不进键（翻页=快照切片）。?refresh=1 强制重扫。
    const snapKey = `collection:pendinglist:snap:${userIdQ}|${accountQ}|${addressQ}|${chainIdQ}|${tokenQ}`;
    const forceRefresh = q.refresh === '1';
    let enriched: any[] | null = null;
    let scannedAt: number | null = null;
    if (!forceRefresh) {
      try {
        const cached = await c.env.stateStore?.get(snapKey);
        if (cached) {
          const snap = JSON.parse(cached);
          enriched = snap.rows;
          scannedAt = snap.scannedAt;
        }
      } catch { /* 缓存损坏视为未命中 */ }
    }

    stepMs.cacheCheck = Date.now() - tStart - stepMs.addrQuery!;
    if (!enriched) {
      const { fetchOnChainBalances, balanceKey } = await import('../services/onchain-balance');
      const onchain = await fetchOnChainBalances(
        c.env,
        baseRecords.filter(r => r.address).map(r => ({ chainId: r.chainId, tokenId: r.token, address: r.address })),
      );
      stepMs.onchainScan = Date.now() - tStart - stepMs.addrQuery! - stepMs.cacheCheck;
      enriched = baseRecords
        .map(({ ledgerAmount, ...r }) => {
          const chain = onchain.get(balanceKey({ chainId: r.chainId, tokenId: r.token, address: r.address }));
          return { ...r, pendingAmount: chain != null ? parseFloat(chain).toFixed(4) : null, source: 'onchain' as const };
        })
        // pendingAmount=null 是查询失败（不是"确认为 0"），本轮不展示；下一轮（60s 后或手动
        // ?refresh=1）重新全量扫。
        .filter((r) => r.pendingAmount != null && parseFloat(r.pendingAmount) > 0);

      // ── 快照内附加：预估 Gas（每条链一次报价）+ TRON 地址激活状态（V4.4 原型
      // 「预估 Gas」「地址状态」列）。都走链上/服务方查询，随快照缓存 60s 复用。──
      const chainsPresent = [...new Set(enriched.map((r: any) => r.chainId as string))];
      const gasByChain = new Map<string, { amount: number; currency: string; usd: number | null }>();
      await Promise.all(chainsPresent.map(async (chain) => {
        const { estimateCollectionGasFee } = await import('../cron/collection-executor');
        const est = await estimateCollectionGasFee(c.env, chain);
        if (!est) return;
        let price = 0;
        try {
          if (est.currency === 'SOL')      price = await (await import('../utils/sol-price')).getSolPriceUsd(c.env);
          else if (est.currency === 'TRX') price = await (await import('../utils/trx-price')).getTrxPriceUsd(c.env);
          else                             price = await (await import('../utils/evm-price')).getEvmNativePriceUsd(c.env, est.currency as 'ETH' | 'BNB');
        } catch { /* 无价格时 gasEstUsd=null，前端展示原生数量 */ }
        gasByChain.set(chain, { ...est, usd: price > 0 ? est.amount * price : null });
      }));

      const tronAddrs = [...new Set(enriched.filter((r: any) => r.chainId === 'TRON').map((r: any) => r.address as string))];
      const activatedMap = new Map<string, boolean>();
      if (tronAddrs.length) {
        const { isTronAccountActivated } = await import('../services/tron-energy.service');
        const ACT_CONCURRENCY = 20;
        for (let off = 0; off < tronAddrs.length; off += ACT_CONCURRENCY) {
          await Promise.all(tronAddrs.slice(off, off + ACT_CONCURRENCY).map(async (a) => {
            // 查询失败按已激活放行（与 manualCollect 前置检查同口径），不因单点故障标红整列
            activatedMap.set(a, await isTronAccountActivated(a, c.env).catch(() => true));
          }));
        }
      }

      enriched = enriched.map((r: any) => {
        const gas = gasByChain.get(r.chainId);
        return {
          ...r,
          gasEst:         gas ? gas.amount.toFixed(8) : null,
          gasEstCurrency: gas?.currency ?? null,
          gasEstUsd:      gas?.usd != null ? gas.usd.toFixed(4) : null,
          activated:      r.chainId === 'TRON' ? (activatedMap.get(r.address) ?? true) : true,
        };
      });
      scannedAt = Date.now();
      await c.env.stateStore?.put(snapKey, JSON.stringify({ scannedAt, rows: enriched }), { expirationTtl: 60 })
        .catch((e: any) => console.warn('[pendingList] snapshot cache put failed:', e?.message));
    }

    // 按"最近一次真实入账时间"降序排序——顺序取决于地址表的查询返回顺序，
    // 管理员看不出哪些是最近新增的待归集。
    // 时间来源分两段查、按 (地址,币种) / (交易账户,币种) 两种键合并，任一命中即可：
    //   1) chain_deposits：按 (to_address, token_id) 记账，覆盖 SOL/ETH，唯独 TRON 全程不写
    //      这张表（TRON 走纯 direct 模式，从不落账本）；
    //   2) musd_deposit：按 (trade_account_id, coin_key) 记录 MUSD 发放，TRON 也会写（发
    //      MUSD 本身就需要认领入账），补上 chain_deposits 漏掉的 TRON 那一段。
    // 两边都查不到才是真没有时间数据，排最后——不能让"数据源缺口"看起来像"很久以前的旧单"。
    if (enriched.length) {
      const addrList = [...new Set(enriched.map((r: any) => r.address as string))];
      const acctList = [...new Set(enriched.map((r: any) => r.tradeAccountId as string))];
      const lastDepositMap  = new Map<string, number>();
      const firstDepositMap = new Map<string, number>();
      if (addrList.length) {
        try {
          const depRows = await db.select({
            toAddress: chainDeposits.toAddress,
            tokenId:   chainDeposits.tokenId,
            lastAt:    sql<number>`MAX(${chainDeposits.createdAt})`,
            firstAt:   sql<number>`MIN(${chainDeposits.createdAt})`,
          }).from(chainDeposits)
            .where(inArray(chainDeposits.toAddress, addrList))
            .groupBy(chainDeposits.toAddress, chainDeposits.tokenId)
            .all();
          for (const r of depRows) {
            lastDepositMap.set(`addr:${r.toAddress}|${r.tokenId}`, Number(r.lastAt));
            firstDepositMap.set(`addr:${r.toAddress}|${r.tokenId}`, Number(r.firstAt));
          }
        } catch (e: any) {
          console.warn('[pendingList] chain_deposits 最近入账时间查询失败（不影响列表本身）:', e?.message);
        }
      }
      if (acctList.length) {
        try {
          const musdRows = await db.select({
            tradeAccountId: musdDeposits.tradeAccountId,
            coinKey:        musdDeposits.coinKey,
            lastAt:         sql<number>`MAX(${musdDeposits.createdAt})`,
            firstAt:        sql<number>`MIN(${musdDeposits.createdAt})`,
          }).from(musdDeposits)
            .where(inArray(musdDeposits.tradeAccountId, acctList))
            .groupBy(musdDeposits.tradeAccountId, musdDeposits.coinKey)
            .all();
          for (const r of musdRows) {
            lastDepositMap.set(`acct:${r.tradeAccountId}|${r.coinKey}`, Number(r.lastAt));
            firstDepositMap.set(`acct:${r.tradeAccountId}|${r.coinKey}`, Number(r.firstAt));
          }
        } catch (e: any) {
          console.warn('[pendingList] musd_deposit 最近入账时间查询失败（不影响列表本身）:', e?.message);
        }
      }

      // 上次归集：collection_transactions（join tasks 拿链+币种）里该地址最近一次归集尝试。
      // 失败回流 = 最近一次尝试是失败终态（confirmation_failed/packing_failed）——该地址余额
      // 仍在待归集列表里，等下一轮策略重扫（与原型「批次内失败不重试、回到待归集」语义一致）。
      const sweepMap = new Map<string, { at: number | null; status: string }>();
      const normChainKey = (x: string | null | undefined) => {
        const u = (x ?? '').toUpperCase();
        return (u === 'BSC_BNB' || u === 'BNB') ? 'BSC' : (u === 'SOLANA' ? 'SOL' : (u === 'ETHEREUM' ? 'ETH' : u));
      };
      try {
        for (let off = 0; off < addrList.length; off += 80) { // D1 绑定参数上限保护，分块 IN 查询
          const chunk = addrList.slice(off, off + 80);
          const swRows = await db.select({
            fromAddress: collectionTransactions.fromAddress,
            status:      collectionTransactions.status,
            collectedAt: collectionTransactions.collectedAt,
            taskChain:   collectionTasks.chainId,
            taskToken:   collectionTasks.token,
          }).from(collectionTransactions)
            .leftJoin(collectionTasks, eq(collectionTransactions.taskId, collectionTasks.taskId))
            .where(inArray(collectionTransactions.fromAddress, chunk))
            .orderBy(desc(collectionTransactions.collectedAt))
            .limit(2000)
            .all();
          for (const r of swRows) {
            const key = `${r.fromAddress}|${normChainKey(r.taskChain)}|${(r.taskToken ?? '').toUpperCase()}`;
            if (!sweepMap.has(key)) sweepMap.set(key, { at: r.collectedAt == null ? null : Number(r.collectedAt), status: r.status });
          }
        }
      } catch (e: any) {
        console.warn('[pendingList] 上次归集查询失败（不影响列表本身）:', e?.message);
      }

      enriched = enriched
        .map((r: any) => {
          const byAddr = lastDepositMap.get(`addr:${r.address}|${r.token}`);
          const byAcct = lastDepositMap.get(`acct:${r.tradeAccountId}|${r.token}`);
          const lastDepositAt  = Math.max(byAddr ?? 0, byAcct ?? 0) || null;
          const fByAddr = firstDepositMap.get(`addr:${r.address}|${r.token}`);
          const fByAcct = firstDepositMap.get(`acct:${r.tradeAccountId}|${r.token}`);
          const firsts = [fByAddr, fByAcct].filter((x): x is number => x != null && x > 0);
          const firstDepositAt = firsts.length ? Math.min(...firsts) : null;
          const symbol = String(r.token).split('_').pop()!.toUpperCase();
          const sweep = sweepMap.get(`${r.address}|${normChainKey(r.chainId)}|${symbol}`) ?? null;
          return {
            ...r, lastDepositAt, firstDepositAt,
            lastSweepAt:     sweep?.at ?? null,
            lastSweepStatus: sweep?.status ?? null,
            failedBack:      sweep != null && (sweep.status === 'confirmation_failed' || sweep.status === 'packing_failed'),
          };
        })
        .sort((a: any, b: any) => (b.lastDepositAt ?? 0) - (a.lastDepositAt ?? 0));
    }

    // ── 策略命中 + 归集判定（V4.4 原型「命中策略」「归集判定」列）──
    const [strategyRows, solCollectWallet] = await Promise.all([
      db.select().from(collectionStrategies).all(),
      getPlatformWallet(c.env, PlatformWalletType.SOL_COLLECT).catch(() => null),
    ]);
    const normChain = (x: string) => {
      const u = (x || '').toUpperCase();
      return (u === 'BSC_BNB' || u === 'BNB') ? 'BSC' : (u === 'SOLANA' ? 'SOL' : (u === 'ETHEREUM' ? 'ETH' : u));
    };
    const activeStrategyBy = new Map<string, (typeof strategyRows)[number]>();
    for (const s of strategyRows) {
      if (s.status === 'active') activeStrategyBy.set(`${normChain(s.chainId)}|${s.token.toUpperCase()}`, s);
    }
    const strategyView = (s: (typeof strategyRows)[number]) => ({
      strategyId:       s.strategyId,
      name:             s.name,
      collectTarget:    resolveCollectionTarget(c.env, s.chainId, solCollectWallet?.address),
      triggerAmount:    (parseFloat(s.triggerAmount ?? '0') / 1e6).toFixed(4),
      maxStorageAmount: s.maxStorageAmount == null ? null : (parseFloat(s.maxStorageAmount) / 1e6).toFixed(4),
      intervalMinutes:  s.intervalMinutes,
      maxGasFee:        s.maxGasFee ?? null,
      maxGasFeeCurrency: CHAIN_GAS_CURRENCY[normalizeCollectionChain(s.chainId)] ?? null,
      lastRunAt:        s.lastRunAt ?? null,
      nextRunAt:        s.status === 'active'
        ? (s.lastRunAt ? s.lastRunAt + (s.intervalMinutes || 1440) * 60_000 : Date.now())
        : null,
    });
    enriched = enriched.map((r: any) => {
      const symbol = String(r.token).split('_').pop()!.toUpperCase();
      const st = activeStrategyBy.get(`${normChain(r.chainId)}|${symbol}`);
      let judgment: 'over' | 'reach' | 'wait' | 'none' = 'none';
      if (st) {
        const amt = parseFloat(r.pendingAmount ?? '0');
        const maxStore = st.maxStorageAmount ? parseFloat(st.maxStorageAmount) / 1e6 : null;
        const trigger  = parseFloat(st.triggerAmount ?? '0') / 1e6;
        judgment = (maxStore != null && maxStore > 0 && amt > maxStore) ? 'over' : (amt >= trigger ? 'reach' : 'wait');
      }
      return {
        ...r,
        judgment,
        collectTarget: resolveCollectionTarget(c.env, r.chainId, solCollectWallet?.address),
        strategy: st ? strategyView(st) : null,
      };
    });

    // ── 内存筛选（原型：归集判定 / 地址状态 / 失败回流 / 余额区间 / 首次到账起始日）——
    // 不进快照键，同一份链上快照可复用 ──
    const judgmentQ  = q.judgment  || '';                       // over | reach | wait | none
    const activatedQ = q.activated === undefined ? '' : q.activated;   // '1' | '0'
    const failedBackQ = q.failedBack === undefined ? '' : q.failedBack; // '1' | '0'
    const minAmountQ = q.minAmount ? parseFloat(q.minAmount) : null;
    const maxAmountQ = q.maxAmount ? parseFloat(q.maxAmount) : null;
    const firstDepositFromQ = q.firstDepositFrom ? Date.parse(`${q.firstDepositFrom}T00:00:00Z`) : null;
    const firstDepositToQ   = q.firstDepositTo   ? Date.parse(`${q.firstDepositTo}T23:59:59.999Z`) : null;
    enriched = enriched.filter((r: any) => {
      if (judgmentQ && r.judgment !== judgmentQ) return false;
      if (activatedQ !== '' && String(r.activated ? 1 : 0) !== activatedQ) return false;
      if (failedBackQ !== '' && String(r.failedBack ? 1 : 0) !== failedBackQ) return false;
      const amt = parseFloat(r.pendingAmount ?? '0');
      if (minAmountQ != null && !(amt >= minAmountQ)) return false;
      if (maxAmountQ != null && !(amt <= maxAmountQ)) return false;
      if (firstDepositFromQ != null && !(r.firstDepositAt != null && r.firstDepositAt >= firstDepositFromQ)) return false;
      if (firstDepositToQ != null && !(r.firstDepositAt != null && r.firstDepositAt <= firstDepositToQ)) return false;
      return true;
    });

    // ── 全量汇总（原型页顶 KPI + 「按链+币种汇总」表；对当前筛选后的全集统计，非当前页）──
    type PendingGroup = {
      chainId: string; token: string; rowCount: number; totalAmount: number;
      reachedCount: number; reachedAmount: number; overCount: number;
      notActivatedCount: number; failedBackCount: number; gasEstUsd: number; gasEstUsdKnown: boolean;
      collectTarget: ReturnType<typeof resolveCollectionTarget>;
      strategy: ReturnType<typeof strategyView> | null;
    };
    const groupsMap = new Map<string, PendingGroup>();
    let totalPending = 0, overCount = 0, reachCount = 0, waitCount = 0, noneCount = 0;
    let notActivatedCount = 0, failedBackCount = 0, gasUsdTotal = 0, gasUsdKnownAll = true;
    for (const r of enriched as any[]) {
      const symbol = String(r.token).split('_').pop()!.toUpperCase();
      const gKey = `${r.chainId}|${symbol}`;
      const st = activeStrategyBy.get(`${normChain(r.chainId)}|${symbol}`);
      const g = groupsMap.get(gKey) ?? {
        chainId: r.chainId, token: symbol, rowCount: 0, totalAmount: 0,
        reachedCount: 0, reachedAmount: 0, overCount: 0,
        notActivatedCount: 0, failedBackCount: 0, gasEstUsd: 0, gasEstUsdKnown: true,
        collectTarget: resolveCollectionTarget(c.env, r.chainId, solCollectWallet?.address),
        strategy: st ? strategyView(st) : null,
      };
      const amt = parseFloat(r.pendingAmount ?? '0');
      g.rowCount += 1; g.totalAmount += amt; totalPending += amt;
      if (r.judgment === 'over')  { g.overCount += 1; g.reachedCount += 1; g.reachedAmount += amt; overCount += 1; }
      if (r.judgment === 'reach') { g.reachedCount += 1; g.reachedAmount += amt; reachCount += 1; }
      if (r.judgment === 'wait')  waitCount += 1;
      if (r.judgment === 'none')  noneCount += 1;
      if (r.activated === false)  { g.notActivatedCount += 1; notActivatedCount += 1; }
      if (r.failedBack)           { g.failedBackCount += 1; failedBackCount += 1; }
      if (r.gasEstUsd != null) { g.gasEstUsd += parseFloat(r.gasEstUsd); gasUsdTotal += parseFloat(r.gasEstUsd); }
      else { g.gasEstUsdKnown = false; gasUsdKnownAll = false; }
      groupsMap.set(gKey, g);
    }
    const summary = {
      addressCount: new Set((enriched as any[]).map((r) => r.address)).size,
      rowCount:     enriched.length,
      totalPending: totalPending.toFixed(4),
      overCount, reachCount, waitCount, noStrategyCount: noneCount,
      notActivatedCount, failedBackCount,
      gasEstUsdTotal: gasUsdKnownAll && enriched.length ? gasUsdTotal.toFixed(4) : (gasUsdTotal > 0 ? gasUsdTotal.toFixed(4) : null),
      groups: [...groupsMap.values()].map((g) => ({
        ...g,
        totalAmount:   g.totalAmount.toFixed(4),
        reachedAmount: g.reachedAmount.toFixed(4),
        gasEstUsd:     g.gasEstUsdKnown && g.rowCount ? g.gasEstUsd.toFixed(4) : (g.gasEstUsd > 0 ? g.gasEstUsd.toFixed(4) : null),
      })),
    };

    stepMs.total = Date.now() - tStart;
    console.log(`[pendingList] candidates=${baseRecords.length} enriched=${enriched.length} cacheHit=${!!scannedAt && stepMs.onchainScan == null} timing(ms): ${JSON.stringify(stepMs)}`);

    const total = enriched.length;
    const records = enriched.slice(offset, offset + pageSize);

    return c.json({
      success: true,
      data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize), scannedAt, summary },
    });
  } catch (err: any) {
    console.error('[collection/pendingList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /wallet/reportActive
 * 用户活跃上报：前端在用户登录/打开 App 时触发，把该用户名下所有链的收款地址
 * （SOL / ETH+BSC 同地址 / TRON）标记为"热钱包"，4 小时内被入金检测扫描。
 * 解决"用户从交易所直接提现到入金地址、不打开充值页"时地址不热、检测不到的洞
 * Body: { tradeAccountId }（兼容 userId 字段名）
 */
tradePaymentRoutes.post('/wallet/reportActive', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({} as any));
    const tradeAccountId = String(body.tradeAccountId ?? body.userId ?? '').trim();
    if (!tradeAccountId) return c.json({ success: false, code: 400, msg: 'tradeAccountId required' }, 400);

    const { markWalletsHotForUser } = await import('./deposit-monitor');
    const marked = await markWalletsHotForUser(c.env, tradeAccountId);
    console.log(`[wallet/reportActive] ✅ tradeAccountId=${tradeAccountId} marked=${marked} ua=${c.req.header('user-agent') ?? '-'}`);
    return c.json({ success: true, data: { tradeAccountId, marked, ttlSeconds: 14400 } });
  } catch (err: any) {
    console.error('[wallet/reportActive] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /collection/manualCollect
 * 手动归集（待归集页勾选行 → 立即建任务并执行）。
 * Body（批量，推荐）：{ rows: [{ address, chainId, token }] }
 * Body（分组全选）：  { groups: [{ chainId, token }], filters?: { userId, tradeAccountId, address }, note? }
 * Body（兼容单个）：  { userId, chainId, token }  —— 自动解析该用户在该链的地址
 *
 * 按 (chainId, token) 分组，每组建一个归集任务，针对勾选地址立即执行（minAmount=0，手动覆盖阈值）。
 */
tradePaymentRoutes.post('/collection/manualCollect', async (c) => {
  try {
    const body = await c.req.json() as any;
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);

    // token 归一化：待归集列表返回的是带链前缀的 token（如 ETH_USDT），前端勾选行原样回传时
    // 必须剥掉前缀成裸符号（USDT）——sweep 按裸符号过滤，'ETH_USDT' 匹配不到任何币种会静默空跑。
    const normToken = (t: any) => {
      const s = String(t ?? 'USDC').trim().toUpperCase();
      return s.includes('_') ? s.split('_').pop()! : s;
    };

    // 归一化为 rows: [{ address, chainId, token }]
    let rows: Array<{ address: string; chainId: string; token: string }> = [];
    if (Array.isArray(body.rows) && body.rows.length) {
      rows = body.rows
        .filter((r: any) => r?.address && r?.chainId)
        .map((r: any) => ({ address: String(r.address).trim(), chainId: normalizeCollectionChain(r.chainId), token: normToken(r.token) }));
    } else if (Array.isArray(body.groups) && body.groups.length) {
      // “分组全选”必须由服务端根据当前登记表展开，不能依赖浏览器把当前页 rows 回传，
      // 否则分页后的未展示地址会被静默漏掉。只接受固定链/币种组合，不接受任意资产。
      const requestedGroups = new Map<string, { chainId: string; token: string }>();
      for (const raw of body.groups) {
        const chainId = normalizeCollectionChain(raw?.chainId);
        const token = normToken(raw?.token);
        if (!SUPPORTED_COLLECTION_TOKENS[chainId]?.has(token)) {
          return c.json({ success: false, code: 400, msg: `unsupported collection group: ${chainId || '-'}_${token || '-'}` }, 400);
        }
        requestedGroups.set(`${chainId}:${token}`, { chainId, token });
      }

      const filters = body.filters && typeof body.filters === 'object' ? body.filters : {};
      const userFilter = String(filters.userId ?? '').trim();
      const accountFilter = String(filters.tradeAccountId ?? '').trim();
      const addressFilter = String(filters.address ?? '').trim();
      const minAmount = filters.minAmount == null || filters.minAmount === '' ? null : Number(filters.minAmount);
      const maxAmount = filters.maxAmount == null || filters.maxAmount === '' ? null : Number(filters.maxAmount);
      if (minAmount != null && (!Number.isFinite(minAmount) || minAmount < 0)) {
        return c.json({ success: false, code: 400, msg: 'filters.minAmount must be a non-negative number' }, 400);
      }
      if (maxAmount != null && (!Number.isFinite(maxAmount) || maxAmount < 0 || (minAmount != null && maxAmount < minAmount))) {
        return c.json({ success: false, code: 400, msg: 'filters.maxAmount must be a non-negative number not less than minAmount' }, 400);
      }
      for (const group of requestedGroups.values()) {
        const registrationChain = group.chainId === 'BSC' ? 'ETH' : group.chainId;
        const conditions: any[] = [
          eq(userDepositAddresses.status, 'active'),
          eq(userDepositAddresses.chainId, registrationChain),
        ];
        if (userFilter) conditions.push(likeOrExact(userDepositAddresses.userId, userFilter));
        if (accountFilter) conditions.push(likeOrExact(userDepositAddresses.userId, accountFilter));
        if (addressFilter) conditions.push(likeOrExact(userDepositAddresses.address, addressFilter));
        const registered = await db.select({ address: userDepositAddresses.address })
          .from(userDepositAddresses)
          .where(and(...conditions))
          .groupBy(userDepositAddresses.address)
          .all();
        const registeredSet = new Set(registered.map((row) => row.address));

        // 优先复用 pendingList 的 60 秒链上余额快照；快照未命中时由服务端做一次同源批量链上实查。
        // 这样“整组全选”只展开当前确有余额的地址，不会因浏览器分页截断，也不会为空地址建 0 金额任务。
        let candidates: Array<{ address: string; balance: number }> | null = null;
        const snapshotKeys = [
          `collection:pendinglist:snap:${userFilter}|${accountFilter}|${addressFilter}|${group.chainId}|${group.token}`,
          `collection:pendinglist:snap:${userFilter}|${accountFilter}|${addressFilter}|${group.chainId}|${group.chainId}_${group.token}`,
          `collection:pendinglist:snap:${userFilter}|${accountFilter}|${addressFilter}||`,
        ];
        for (const snapshotKey of snapshotKeys) {
          try {
            const cached = await c.env.stateStore?.get(snapshotKey);
            if (!cached) continue;
            const parsed = JSON.parse(cached);
            if (!Array.isArray(parsed?.rows)) continue;
            candidates = parsed.rows
              .filter((row: any) => registeredSet.has(row.address)
                && normalizeCollectionChain(row.chainId) === group.chainId
                && normToken(row.token) === group.token
                && Number(row.pendingAmount) > 0)
              .map((row: any) => ({ address: String(row.address), balance: Number(row.pendingAmount) }));
            break;
          } catch { /* 缓存损坏/不可用时回退链上实查 */ }
        }
        if (candidates == null) {
          const { fetchOnChainBalances, balanceKey } = await import('../services/onchain-balance');
          const tokenId = `${group.chainId}_${group.token}`;
          const balances = await fetchOnChainBalances(c.env, registered.map((row) => ({
            chainId: group.chainId,
            tokenId,
            address: row.address,
          })));
          let observedBalances = 0;
          candidates = registered.flatMap((row) => {
            const value = balances.get(balanceKey({ chainId: group.chainId, tokenId, address: row.address }));
            if (value != null) observedBalances += 1;
            const balance = value == null ? Number.NaN : Number(value);
            return Number.isFinite(balance) && balance > 0 ? [{ address: row.address, balance }] : [];
          });
          if (registered.length > 0 && observedBalances === 0) {
            return c.json({
              success: false,
              code: 503,
              msg: `${group.chainId}_${group.token} 链上余额查询失败，已安全中止整组归集，请稍后重试`,
            }, 503);
          }
        }
        candidates = candidates.filter(({ balance }) =>
          (minAmount == null || balance >= minAmount) && (maxAmount == null || balance <= maxAmount));
        rows.push(...candidates.map((row) => ({ address: row.address, chainId: group.chainId, token: group.token })));
      }
    } else if (body.userId && body.chainId) {
      // 兼容：单用户 → 解析其在该链的存款地址
      const normalizedChain = normalizeCollectionChain(body.chainId);
      const addrRows = await db.select({ address: userDepositAddresses.address })
        .from(userDepositAddresses)
        .where(and(
          eq(userDepositAddresses.userId, String(body.userId)),
          eq(userDepositAddresses.chainId, normalizedChain === 'BSC' ? 'ETH' : normalizedChain),
        )).limit(1);
      if (addrRows[0]?.address) {
        rows = [{ address: addrRows[0].address, chainId: normalizedChain, token: normToken(body.token) }];
      }
    }

    if (!rows.length) return c.json({ success: false, code: 400, msg: '没有符合条件的可归集地址（需要 rows、groups+filters 或 userId+chainId）' }, 400);

    rows = [...new Map(rows.map((row) => [`${row.chainId}:${row.token}:${row.address}`, row])).values()];
    for (const row of rows) {
      if (!SUPPORTED_COLLECTION_TOKENS[row.chainId]?.has(row.token)) {
        return c.json({ success: false, code: 400, msg: `unsupported collection group: ${row.chainId}_${row.token}` }, 400);
      }
    }

    // 按 chainId+token 分组
    const groups = new Map<string, { chainId: string; token: string; addresses: string[] }>();
    for (const r of rows) {
      const key = `${r.chainId}__${r.token}`;
      if (!groups.has(key)) groups.set(key, { chainId: r.chainId, token: r.token, addresses: [] });
      groups.get(key)!.addresses.push(r.address);
    }

    // ── 前置校验（先于锁探测：这些是"永远归集不了"的根因错误，必须最先暴露；锁只是
    // "现在忙 90 秒后再来"的暂时状态。自动巡检失败循环会持续占锁，锁检查在前会把根因
    // 错误永远挡在 409 后面）────────────────────────────────────────────────
    // 实测两类"completed/0 归集"任务全部源于缺前置检查：① 勾选行来自清理前的旧页面，
    // 地址已不在 user_deposit_addresses（sweep 按登记表取交集 → 空扫）；② TRON 地址未
    // 激活且赞助钱包 TRX 不足（激活转账被节点拒 → TronSave TSAS:466 拒租 → 静默跳过）。
    const precheckFailed: Array<{ chainId: string; token: string; address: string; reason: string }> = [];

    // ① 登记表校验（sweep 只认 user_deposit_addresses 里的地址；BSC 复用 ETH 登记）
    for (const g of groups.values()) {
      const regChain = (g.chainId === 'BSC' || g.chainId === 'BNB' || g.chainId === 'BSC_BNB') ? 'ETH' : g.chainId;
      const regRows = await db.select({ address: userDepositAddresses.address })
        .from(userDepositAddresses)
        .where(and(
          eq(userDepositAddresses.chainId, regChain),
          inArray(userDepositAddresses.address, g.addresses),
        )).all();
      const registered = new Set(regRows.map(r => r.address));
      const missing = g.addresses.filter(a => !registered.has(a));
      for (const a of missing) {
        precheckFailed.push({ chainId: g.chainId, token: g.token, address: a, reason: '地址未在存款地址登记表中（可能已被清理），归集执行器无法处理' });
      }
      g.addresses = g.addresses.filter(a => registered.has(a));
    }

    // ② TRON 激活校验：未激活地址需要赞助钱包发 1.2 TRX 激活，赞助钱包没钱就是必然失败
    const tronGroup = [...groups.values()].find(g => g.chainId.toUpperCase() === 'TRON');
    if (tronGroup && tronGroup.addresses.length) {
      const { isTronAccountActivated, getTronSponsorStatus } = await import('../services/tron-energy.service');
      const inactive: string[] = [];
      for (const a of tronGroup.addresses) {
        const activated = await isTronAccountActivated(a, c.env).catch(() => true); // 查询失败按已激活放行，交给 sweep 兜底
        if (!activated) inactive.push(a);
      }
      if (inactive.length) {
        const sponsor = await getTronSponsorStatus(c.env).catch(() => ({ configured: false } as any));
        const needTrx = inactive.length * 1.2;
        if (!sponsor.configured) {
          for (const a of inactive) precheckFailed.push({ chainId: 'TRON', token: tronGroup.token, address: a, reason: 'TRON 地址未激活且未配置赞助钱包（SAFEHERON_TRON_ACTIVATE_WALLET_* 或 TRON_SPONSOR_PRIVATE_KEY），无法激活' });
          tronGroup.addresses = tronGroup.addresses.filter(a => !inactive.includes(a));
        } else if ((sponsor.balanceTrx ?? 0) < needTrx) {
          for (const a of inactive) precheckFailed.push({ chainId: 'TRON', token: tronGroup.token, address: a, reason: `TRON 地址未激活，赞助钱包 ${sponsor.address} 余额 ${sponsor.balanceTrx?.toFixed(2)} TRX 不足（激活需 ${needTrx} TRX），请先充值` });
          tronGroup.addresses = tronGroup.addresses.filter(a => !inactive.includes(a));
        }
        // 赞助钱包余额充足 → 放行，sweep 会先激活再租能量
      }
    }

    for (const [gk, g] of groups) {
      if (g.addresses.length === 0) groups.delete(gk);
    }
    if (groups.size === 0) {
      return c.json({
        success: false,
        code: 400,
        msg: precheckFailed[0]?.reason ?? '所选地址均无法归集',
        data: { precheckFailed },
      });
    }

    // ⚠️ 建任务前先探一遍并发广播锁（只读，不获取/不修改锁状态）：sweep:broadcast:lock 没有
    // 主动释放机制（固定 90s TTL），命中说明这地址正被自动巡检/另一次手动操作处理。此前不查
    // 直接建任务，sweep 内部撞锁跳过后任务会落成 status=failed（0 归集）——虽然已经不再伪装成
    // "completed"，但管理员还是要等一轮 sweep（含入账检测等 RPC 往返）才知道结果。这里提前到
    // 建任务之前查，命中就直接同步返回，不产生任何任务行，响应速度也从"一轮 sweep 耗时"降到
    // 一次 KV 读。
    // 锁 key 格式必须跟 wallet-sweep.ts 各 sweep 函数内部构造的完全一致（见各 acquireSweepBroadcastLock
    // 调用处）：SOL 用 `SOL:{symbol}:{address}`，TRON 用 `TRON:{TRX|USDT}:{address}`，
    // EVM 统一把 BSC/BNB 归一成 BSC_BNB（sweepForChain 内部就是这么分发的，见其注释）。
    const lockKeyFor = (chainId: string, token: string, address: string): string => {
      const c = chainId.toUpperCase();
      const evmChain = (c === 'BSC' || c === 'BNB' || c === 'BSC_BNB') ? 'BSC_BNB'
        : (c === 'ETH' || c === 'ETHEREUM') ? 'ETH' : c;
      return `${evmChain}:${token.toUpperCase()}:${address}`;
    };

    // sweep:broadcast:lock 固定 90s TTL（见 wallet-sweep.ts acquireSweepBroadcastLock 的 ttlSec 默认值），
    // 没有主动释放机制——给个具体的重试等待时间，而不是"请稍后"。
    const SWEEP_LOCK_TTL_SECONDS = 90;
    const skipped: Array<{ chainId: string; token: string; address: string; reason: string; retryAfterSeconds: number }> = [];
    for (const g of groups.values()) {
      const free: string[] = [];
      for (const addr of g.addresses) {
        const locked = await isSweepBroadcastLocked(c.env, lockKeyFor(g.chainId, g.token, addr));
        if (locked) {
          skipped.push({
            chainId: g.chainId, token: g.token, address: addr,
            reason: `该地址正在归集中，请 ${SWEEP_LOCK_TTL_SECONDS} 秒后重试`,
            retryAfterSeconds: SWEEP_LOCK_TTL_SECONDS,
          });
        } else {
          free.push(addr);
        }
      }
      g.addresses = free;
    }
    // 整组地址全部被锁占用 → 这组没有可建的任务，直接从 groups 里摘掉
    for (const [key, g] of groups) {
      if (g.addresses.length === 0) groups.delete(key);
    }

    if (groups.size === 0) {
      // 所有勾选地址都被锁占用：同步直接返回，不建任何任务行
      return c.json({
        success: false,
        code: 409,
        msg: `所选钱包地址都正在归集中，请 ${SWEEP_LOCK_TTL_SECONDS} 秒后重试`,
        data: { skipped, retryAfterSeconds: SWEEP_LOCK_TTL_SECONDS },
      });
    }

    // 资金任务落库前解析执行器实际使用的可信归集目标。目标只来自平台钱包表/环境配置，
    // 不接受请求体地址；缺配置时在创建任务前 fail-closed，避免弹窗确认的是空目标。
    const solCollectWallet = await getPlatformWallet(c.env, PlatformWalletType.SOL_COLLECT).catch(() => null);
    const collectTargetByGroup = new Map<string, ReturnType<typeof resolveCollectionTarget>>();
    for (const g of groups.values()) {
      const target = resolveCollectionTarget(c.env, g.chainId, solCollectWallet?.address);
      if (!target.address) {
        return c.json({
          success: false,
          code: 503,
          errCode: 'COLLECTION_TARGET_NOT_CONFIGURED',
          msg: `${g.chainId}_${g.token} collection target is not configured`,
          data: { chainId: g.chainId, token: g.token, collectTarget: target },
        }, 503);
      }
      collectTargetByGroup.set(`${g.chainId}__${g.token}`, target);
    }

    // ⚠️ 2026-07-07 实测两次真实事故：ETH 5.258/5.361 USDT/USDC 手动归集广播成功、链上真实
    // 到账金库，但 collection_tasks/collection_transactions 完全空白。两次时间点都不对齐
    // 策略 5 分钟节奏（自动路径产生的记录全部完整），指向手动触发——本接口此前是裸 await
    // 完整执行链路（发MUSD+Privy签名+RPC广播+D1写库可能耗时数秒到十几秒）才返回响应，
    // 若管理后台前端网络超时/断开，Cloudflare Workers 会取消尚未用 waitUntil 保护的执行，
    // 可能正卡在"广播已成功、sink 写库还没跑完"那一刻——与 fast-tasks 当年那个 bug 同类，
    // 只是换了个没做 waitUntil 保护的入口。
    //
    // 修复：taskId 同步预生成 + 立即建 'running' 任务行（写库这一步足够快，不怕断连），
    // 实际 sweep 广播丢进 ctx.waitUntil 后台跑，响应只带 taskId 供前端轮询查明细/结果。
    const now = Date.now();
    const note = body.note == null ? null : String(body.note).trim().slice(0, 500) || null;
    const tasks: Array<{
      taskId: string;
      chainId: string;
      token: string;
      requestedWallets: number;
      collectTarget: ReturnType<typeof resolveCollectionTarget>;
    }> = [];
    for (const g of groups.values()) {
      const taskId = genTaskId();
      tasks.push({
        taskId,
        chainId: g.chainId,
        token: g.token,
        requestedWallets: g.addresses.length,
        collectTarget: collectTargetByGroup.get(`${g.chainId}__${g.token}`)!,
      });
      await db.insert(collectionTasks).values({
        taskId, chainId: g.chainId, token: g.token, source: 'manual',
        totalWallets: 0, totalAmount: '0', successCount: 0, failCount: 0,
        status: 'running', note, createdAt: now, updatedAt: now,
      }).onConflictDoNothing();
    }

    const execCtx = c.executionCtx as unknown as ExecutionContext;
    execCtx.waitUntil((async () => {
      for (const g of groups.values()) {
        const t = tasks.find(x => x.chainId === g.chainId && x.token === g.token)!;
        try {
          const res = await executeCollection(c.env, {
            chainId:        g.chainId,
            token:          g.token,
            addresses:      g.addresses,
            minAmountMicro: 0n,
            source:         'manual',
            taskId:         t.taskId,
          });
          console.log(`[manualCollect] task=${t.taskId} done: ${JSON.stringify(res)}`);
        } catch (e: any) {
          console.error(`[manualCollect] task=${t.taskId} failed: ${e.message}`, e);
        }
      }
    })());

    const skipNote = skipped.length ? `；另有 ${skipped.length} 个地址正被并发占用已跳过，未建任务` : '';
    const precheckNote = precheckFailed.length ? `；另有 ${precheckFailed.length} 个地址未通过前置检查已拒绝（详见 precheckFailed）` : '';
    return c.json({
      success: true,
      data: { tasks, skipped, precheckFailed, message: `已创建 ${tasks.length} 个归集任务，正在后台执行——请稍后查看归集明细获取最终结果${skipNote}${precheckNote}` },
    });
  } catch (err: any) {
    console.error('[collection/manualCollect] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /collection/taskList
 * 归集任务列表（Tab: 归集任务）
 * Query: taskId, chainId, token, current, pageSize
 */
tradePaymentRoutes.get('/collection/taskList', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const taskIdQ   = q.taskId     || '';
    const chainIdQ  = q.chainId    || '';
    const tokenQ    = q.token      || '';
    const statusQ   = q.status     || '';   // pending | running | completed | failed；支持逗号多值
    const sourceQ   = q.source     || '';   // manual | fallback | vaultrecon | strategy（前缀）| strategy:CS_xxx（精确）
    const strategyIdQ = q.strategyId || ''; // 等价于 source=strategy:{id}（含手动触发的 strategy:{id}:manual）
    const startTime = q.startTime ? parseInt(q.startTime, 10) : null; // createdAt >=（ms）
    const endTime   = q.endTime   ? parseInt(q.endTime,   10) : null; // createdAt <=（ms）
    const current  = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize = Math.min(q.exportMode === 'csv' ? CSV_EXPORT_MAX_ROWS : 100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset   = (current - 1) * pageSize;

    const conditions: any[] = [];
    if (taskIdQ)  conditions.push(like(collectionTasks.taskId, `%${taskIdQ}%`));
    if (chainIdQ) conditions.push(eq(collectionTasks.chainId, chainIdQ));
    if (tokenQ)   conditions.push(eq(collectionTasks.token, tokenQ));
    if (statusQ) {
      const statuses = [...new Set(statusQ.split(',').map((value) => value.trim()).filter(Boolean))];
      if (statuses.length === 1) conditions.push(eq(collectionTasks.status, statuses[0]!));
      else if (statuses.length > 1) conditions.push(inArray(collectionTasks.status, statuses));
    }
    if (strategyIdQ)         conditions.push(like(collectionTasks.source, `strategy:${strategyIdQ}%`));
    else if (sourceQ === 'strategy') conditions.push(like(collectionTasks.source, 'strategy:%'));
    else if (sourceQ)        conditions.push(eq(collectionTasks.source, sourceQ));
    if (startTime != null && Number.isFinite(startTime)) conditions.push(gte(collectionTasks.createdAt, startTime));
    if (endTime   != null && Number.isFinite(endTime))   conditions.push(lte(collectionTasks.createdAt, endTime));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRow, aggRow] = await Promise.all([
      db.select().from(collectionTasks).where(whereClause)
        .orderBy(desc(collectionTasks.createdAt))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(collectionTasks).where(whereClause).get(),
      // 页顶 KPI（对筛选后全集聚合，非当前页）：批次总数按状态分布、金额合计、成功/失败地址数
      db.select({
        completedCount: sql<number>`SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)`,
        failedCount:    sql<number>`SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)`,
        runningCount:   sql<number>`SUM(CASE WHEN status IN ('pending','running') THEN 1 ELSE 0 END)`,
        partialCount:   sql<number>`SUM(CASE WHEN status = 'completed' AND fail_count > 0 THEN 1 ELSE 0 END)`,
        // 0008 迁移前的历史行 planned_amount 是默认 '0'（非 NULL），COALESCE 兜不住——
        // 计划额为 0 时回退 total_amount（当轮尝试总额），与行级展示口径一致
        plannedMicro:   sql<number>`COALESCE(SUM(CASE WHEN CAST(planned_amount AS REAL) > 0 THEN CAST(planned_amount AS REAL) ELSE CAST(total_amount AS REAL) END), 0)`,
        actualMicro:    sql<number>`COALESCE(SUM(CAST(actual_amount AS REAL)), 0)`,
        successWallets: sql<number>`COALESCE(SUM(success_count), 0)`,
        failWallets:    sql<number>`COALESCE(SUM(fail_count), 0)`,
      }).from(collectionTasks).where(whereClause).get(),
    ]);
    // Gas 合计按币种分组（gas_amount 为链原生单位，跨链不能直接相加；USD 换算由前端按价格源折算）
    const gasRows = await db.select({
      gasCurrency: collectionTasks.gasCurrency,
      amount: sql<number>`COALESCE(SUM(CAST(gas_amount AS REAL)), 0)`,
    }).from(collectionTasks).where(whereClause).groupBy(collectionTasks.gasCurrency).all();
    const gasPricing = await getNativeGasPriceSnapshot(c.env, [
      ...gasRows.map((row) => row.gasCurrency),
      ...rows.map((row) => row.gasCurrency),
    ]);
    let gasUsdComplete = true;
    const gasUsdTotal = gasRows.reduce((totalUsd, row) => {
      const usd = gasAmountToUsd(String(row.amount ?? 0), row.gasCurrency, gasPricing);
      if (Number(row.amount ?? 0) !== 0 && usd == null) gasUsdComplete = false;
      return usd == null ? totalUsd : totalUsd.plus(usd);
    }, new Decimal(0));

    const total = Number(countRow?.total ?? 0);
    const summary = {
      gasByCurrency: gasRows
        .filter((g) => g.gasCurrency != null && Number(g.amount) > 0)
        .map((g) => {
          const amount = Number(g.amount).toFixed(8);
          return {
            currency: g.gasCurrency,
            amount,
            priceUsd: g.gasCurrency ? gasPricing.pricesUsd[g.gasCurrency] ?? null : null,
            amountUsd: gasAmountToUsd(amount, g.gasCurrency, gasPricing),
          };
        }),
      gasUsdTotal: gasUsdComplete ? gasUsdTotal.toFixed(8) : null,
      taskCount:      total,
      completedCount: Number(aggRow?.completedCount ?? 0),
      partialCount:   Number(aggRow?.partialCount ?? 0),   // 完成但含失败笔数的批次（原型「部分成功」）
      failedCount:    Number(aggRow?.failedCount ?? 0),
      runningCount:   Number(aggRow?.runningCount ?? 0),
      plannedAmount:  ((aggRow?.plannedMicro ?? 0) / 1e6).toFixed(4),
      actualAmount:   ((aggRow?.actualMicro ?? 0) / 1e6).toFixed(4),
      successWallets: Number(aggRow?.successWallets ?? 0),
      failWallets:    Number(aggRow?.failWallets ?? 0),
    };

    const records = rows.map(r => ({
      taskId:       r.taskId,
      totalWallets: r.totalWallets,
      chainId:      r.chainId,
      token:        r.token,
      // totalAmount 是本任务尝试归集的总金额（成功+失败都计入，复用同一字段）——
      // 具体多少成功多少失败看 successCount/failCount，失败明细去 collection_transactions 查。
      totalAmount:  (parseFloat(r.totalAmount ?? '0') / 1e6).toFixed(4),
      // 历史行（0008 迁移前）planned_amount 是默认 '0' 而非 NULL，?? 兜不住 → 为 0 时回退 total_amount
      plannedAmount: ((parseFloat(r.plannedAmount ?? '0') > 0 ? parseFloat(r.plannedAmount!) : parseFloat(r.totalAmount ?? '0')) / 1e6).toFixed(4),
      actualAmount:  (parseFloat(r.actualAmount ?? '0') / 1e6).toFixed(4),
      gasAmount: r.gasAmount ?? '0.00000000',
      gasCurrency: r.gasCurrency ?? null,
      gasUsd: gasAmountToUsd(r.gasAmount, r.gasCurrency, gasPricing),
      successCount: r.successCount,
      failCount:    r.failCount,
      status:       r.status,
      // 触发来源：strategy:{id}（自动策略）| fallback（策略表异常时的兜底）| manual（管理后台
      // 手动归集）| vaultrecon（对账巡检自动补账）。
      source:       r.source,
      createdAt:    r.createdAt,
      updatedAt:    r.updatedAt,
      // 同 taskDetail：失败原因（目前仅"手动归集全部命中并发锁"场景有值）
      note:         r.note ?? null,
    }));

    const strategyIds = [...new Set(rows.flatMap((row) => {
      const matched = /^strategy:([^:]+)/.exec(row.source ?? '');
      return matched?.[1] ? [matched[1]] : [];
    }))];
    const strategyNameRows = strategyIds.length
      ? await db.select({ strategyId: collectionStrategies.strategyId, name: collectionStrategies.name })
        .from(collectionStrategies).where(inArray(collectionStrategies.strategyId, strategyIds)).all()
      : [];
    const strategyNameById = new Map(strategyNameRows.map((row) => [row.strategyId, row.name]));
    for (const record of records) {
      const strategyId = /^strategy:([^:]+)/.exec(record.source ?? '')?.[1];
      (record as typeof record & { strategyName: string | null }).strategyName = strategyId
        ? strategyNameById.get(strategyId) ?? null
        : null;
    }

    return c.json({
      success: true,
      data: {
        records, total, current, pageSize, pages: Math.ceil(total / pageSize), summary,
        pricing: gasPricing,
      },
    });
  } catch (err: any) {
    console.error('[collection/taskList] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /collection/task/run
 * 催执行一个已存在的 pending 批次。只复用服务端已持久化的地址明细或策略范围，
 * 不接受请求体传地址/金额/目标钱包，避免借“立即执行”扩大资金动作范围。
 */
tradePaymentRoutes.post('/collection/task/run', async (c) => {
  const operator = resolveOperatorToken({
    token: c.req.header('X-Operator-Token'),
    registry: c.env.ADMIN_OPERATOR_KEYS,
  });
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
    c.req.header('X-Operator-Token'), operator.ok ? 'allow' : 'deny',
  );
  if (!operator.ok) return c.json({ success: false, code: operator.status, msg: operator.error }, operator.status);

  const idempotencyKey = c.req.header('X-Idempotency-Key')?.trim();
  if (!idempotencyKey) return c.json({ success: false, code: 400, errCode: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'X-Idempotency-Key is required' }, 400);
  if (idempotencyKey.length > 120) return c.json({ success: false, code: 400, errCode: 'INVALID_IDEMPOTENCY_KEY', msg: 'X-Idempotency-Key is too long' }, 400);
  if (!c.env.stateStore) return c.json({ success: false, code: 503, errCode: 'IDEMPOTENCY_STORE_UNAVAILABLE', msg: 'stateStore is required' }, 503);

  try {
    const body = await c.req.json() as { taskId?: string };
    const taskId = String(body.taskId ?? '').trim();
    if (!taskId) return c.json({ success: false, code: 400, msg: 'taskId is required' }, 400);
    const dedupKey = `collection:task-run:${idempotencyKey}`;
    const priorTaskId = await c.env.stateStore.get(dedupKey);
    if (priorTaskId && priorTaskId !== taskId) {
      return c.json({ success: false, code: 409, errCode: 'IDEMPOTENCY_CONFLICT', msg: 'X-Idempotency-Key is already bound to another taskId' }, 409);
    }

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const task = await db.select().from(collectionTasks).where(eq(collectionTasks.taskId, taskId)).limit(1).get();
    if (!task) return c.json({ success: false, code: 404, errCode: 'COLLECTION_TASK_NOT_FOUND', msg: `task not found: ${taskId}` }, 404);
    if (priorTaskId === taskId) {
      return c.json({ success: true, data: { taskId, status: task.status, replayed: true } });
    }
    if (task.status !== 'pending') {
      return c.json({ success: false, code: 409, errCode: 'COLLECTION_TASK_NOT_PENDING', msg: `task status must be pending, current=${task.status}` }, 409);
    }

    const persistedAddresses = await db.select({ address: collectionTransactions.fromAddress })
      .from(collectionTransactions).where(eq(collectionTransactions.taskId, taskId))
      .groupBy(collectionTransactions.fromAddress).all();
    const addresses = persistedAddresses.map((row) => row.address).filter((address): address is string => Boolean(address));
    const strategyId = /^strategy:([^:]+)/.exec(task.source ?? '')?.[1] ?? null;
    const strategy = strategyId
      ? await db.select().from(collectionStrategies).where(eq(collectionStrategies.strategyId, strategyId)).limit(1).get()
      : null;
    if (!addresses.length && !strategy) {
      return c.json({
        success: false,
        code: 409,
        errCode: 'COLLECTION_TASK_SCOPE_UNAVAILABLE',
        msg: 'pending task has no persisted address scope or strategy scope; refused to broaden collection range',
      }, 409);
    }

    const solCollectWallet = await getPlatformWallet(c.env, PlatformWalletType.SOL_COLLECT).catch(() => null);
    const collectTarget = resolveCollectionTarget(c.env, task.chainId, solCollectWallet?.address);
    if (!collectTarget.address) {
      return c.json({ success: false, code: 503, errCode: 'COLLECTION_TARGET_NOT_CONFIGURED', msg: 'collection target is not configured', data: { collectTarget } }, 503);
    }

    const now = Date.now();
    const claimed = await db.update(collectionTasks)
      .set({ status: 'running', note: `立即执行：${operator.operatorId}`, updatedAt: now })
      .where(and(eq(collectionTasks.taskId, taskId), eq(collectionTasks.status, 'pending')))
      .returning({ taskId: collectionTasks.taskId });
    if (!claimed.length) {
      return c.json({ success: false, code: 409, errCode: 'COLLECTION_TASK_ALREADY_CLAIMED', msg: 'task has already been claimed by another executor' }, 409);
    }
    try {
      await c.env.stateStore.put(dedupKey, taskId, { expirationTtl: 86400 * 30 });
    } catch (error: any) {
      await db.update(collectionTasks)
        .set({ status: 'pending', note: task.note ?? null, updatedAt: Date.now() })
        .where(and(eq(collectionTasks.taskId, taskId), eq(collectionTasks.status, 'running')))
        .catch(() => undefined);
      return c.json({
        success: false,
        code: 503,
        errCode: 'IDEMPOTENCY_STORE_UNAVAILABLE',
        msg: `failed to persist idempotency claim: ${error?.message ?? error}`,
      }, 503);
    }

    c.executionCtx.waitUntil((async () => {
      try {
        await executeCollection(c.env, {
          taskId,
          chainId: task.chainId,
          token: task.token,
          source: task.source ?? 'manual',
          ...(addresses.length ? { addresses, minAmountMicro: 0n } : {
            minAmountMicro: strategy?.triggerAmount ? BigInt(strategy.triggerAmount) : undefined,
            immediateStorageAmountMicro: strategy?.maxStorageAmount ? BigInt(strategy.maxStorageAmount) : undefined,
            maxWallets: strategy?.maxWalletsPerTask ?? undefined,
          }),
        });
      } catch (error: any) {
        console.error(`[collection/task/run] task=${taskId} failed:`, error);
        await db.update(collectionTasks).set({ status: 'failed', note: String(error?.message ?? error).slice(0, 500), updatedAt: Date.now() })
          .where(eq(collectionTasks.taskId, taskId)).catch(() => undefined);
      }
    })());

    return c.json({
      success: true,
      data: {
        taskId,
        status: 'running',
        operator: operator.operatorId,
        collectTarget,
        replayed: false,
        message: '归集任务已认领并开始后台执行',
      },
    });
  } catch (error: any) {
    console.error('[collection/task/run] error:', error);
    return c.json({ success: false, code: 500, errCode: 'INTERNAL_ERROR', msg: error?.message ?? 'collection task run failed' }, 500);
  }
});

/**
 * GET /collection/taskDetail
 * 归集任务明细（KPI + 明细列表）
 * Query: taskId (required), txHash, walletAddress, status, current, pageSize
 */
tradePaymentRoutes.get('/collection/taskDetail', async (c) => {
  try {
    const db     = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q      = c.req.query();
    const taskId = q.taskId || '';
    if (!taskId) return c.json({ success: false, code: 400, msg: 'taskId required' }, 400);

    const txHashQ  = q.txHash        || '';
    const walletQ  = q.walletAddress  || '';
    const statusQ  = q.status         || '';
    const current  = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset   = (current - 1) * pageSize;

    // 任务基本信息
    const task = await db.select().from(collectionTasks)
      .where(eq(collectionTasks.taskId, taskId)).get();
    if (!task) return c.json({ success: false, code: 404, msg: 'task not found' }, 404);

    // 明细过滤：⚠️ 必须按 task_id 限定到本任务（修复此前串全表 BUG）
    const txConditions: any[] = [eq(collectionTransactions.taskId, taskId)];
    if (txHashQ)  txConditions.push(likeOrExact(collectionTransactions.txHash,      txHashQ));
    if (walletQ)  txConditions.push(or(
      likeOrExact(collectionTransactions.fromAddress, walletQ),
      likeOrExact(collectionTransactions.toWallet,    walletQ),
    ));
    if (statusQ)  txConditions.push(eq(collectionTransactions.status, statusQ));
    const txWhere = and(...txConditions);

    const [txRows, txCount] = await Promise.all([
      db.select().from(collectionTransactions).where(txWhere)
        .orderBy(desc(collectionTransactions.collectedAt))
        .limit(pageSize).offset(offset).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(collectionTransactions).where(txWhere).get(),
    ]);

    // KPI 汇总：按本任务全量（不受分页/明细筛选影响），按状态分组
    const kpiRows = await db.select({
      status:      collectionTransactions.status,
      walletCount: sql<number>`COUNT(*)`,
      totalAmount: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
    }).from(collectionTransactions)
      .where(eq(collectionTransactions.taskId, taskId))
      .groupBy(collectionTransactions.status)
      .all();

    const FAIL_STATUSES = new Set(['confirmation_failed', 'packing_failed']);
    const sumAmount = (pred: (s: string) => boolean) =>
      kpiRows.filter(r => pred(r.status)).reduce((s, r) => s + parseFloat(r.totalAmount ?? '0'), 0);
    const kpi = {
      totalWallets:   kpiRows.reduce((s, r) => s + Number(r.walletCount), 0),
      successWallets: kpiRows.filter(r => r.status === 'confirmed').reduce((s, r) => s + Number(r.walletCount), 0),
      failWallets:    kpiRows.filter(r => FAIL_STATUSES.has(r.status)).reduce((s, r) => s + Number(r.walletCount), 0),
      totalAmount:    (sumAmount(() => true) / 1e6).toFixed(4),
      successAmount:  (sumAmount(s => s === 'confirmed') / 1e6).toFixed(4),
      failAmount:     (sumAmount(s => FAIL_STATUSES.has(s)) / 1e6).toFixed(4),
    };

    const txTotal = Number(txCount?.total ?? 0);
    const statusLabel: Record<string, string> = {
      pending_packing:     '待打包',
      packing_failed:      '打包失败',
      packing_success:     '打包成功待确认',
      on_chain_confirming: '链上确认中',
      confirmed:           '确认完成',
      confirmation_failed: '确认失败',
    };

    // Gas 费落库是链上原生最小单位（EVM=wei，18位小数）；本任务全部行同一条链，
    // 用 task.chainId 统一换算成人类可读单位。查不到时保持 null 让前端显示"--"，
    // 不显示一个位数对不上的假数字。
    const gasDivisor = CHAIN_GAS_DIVISOR[task.chainId] ?? null;
    const gasPricing = await getNativeGasPriceSnapshot(c.env, [task.gasCurrency]);
    const txRecords = txRows.map(r => {
      const gasFee = (r.gasFee != null && gasDivisor) ? (parseFloat(r.gasFee) / gasDivisor).toFixed(8) : null;
      return {
      txId:        r.txId,
      txHash:      r.txHash,
      userId:      r.tradeAccountId ?? null,
      tradeAccountId: r.tradeAccountId ?? null,
      fromAddress: r.fromAddress,
      toWallet:    r.toWallet,
      amount:      (parseFloat(r.amount ?? '0') / 1e6).toFixed(4),
      gasFee,
      gasCurrency: task.gasCurrency ?? null,
      gasUsd:      gasAmountToUsd(gasFee, task.gasCurrency, gasPricing),
      errCode:     r.errCode ?? null,
      errMsg:      r.errMsg ?? null,
      status:      r.status,
      uiStatus:    statusLabel[r.status] ?? r.status,
      collectedAt: r.collectedAt,
      };
    });

    const taskDetail = {
      taskId:    task.taskId,
      chainId:   task.chainId,
      token:     task.token,
      source:    task.source,
      plannedAmount: (parseFloat(task.plannedAmount ?? task.totalAmount ?? '0') / 1e6).toFixed(4),
      actualAmount: (parseFloat(task.actualAmount ?? '0') / 1e6).toFixed(4),
      gasAmount: task.gasAmount ?? '0.00000000',
      gasCurrency: task.gasCurrency ?? null,
      gasUsd: gasAmountToUsd(task.gasAmount, task.gasCurrency, gasPricing),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      status:    task.status,
      // 目前仅 status=failed 且"手动归集全部命中并发锁"这一种场景会有值，
      // 解释失败原因（如"N 个地址被并发归集占用，请重试"）
      note:      task.note ?? null,
    };
    const data = {
      task: taskDetail,
      kpi,
      transactions: { records: txRecords, total: txTotal, current, pageSize, pages: Math.ceil(txTotal / pageSize) },
      pricing: gasPricing,
    };

    return c.json({
      success: true,
      taskSucceeded: task.status !== 'failed',
      ...(task.status === 'failed' ? { msg: task.note ?? '归集任务失败' } : {}),
      data,
    });
  } catch (err: any) {
    console.error('[collection/taskDetail] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /collection/confirmedSummary
 * 已确认归集统计。累计/自定义区间与今日口径均只统计 status=confirmed，
 * 并通过 taskId 关联取得真实链和币种，避免从地址或 txHash 猜测。
 * Query: chainId, token, startTime(ms), endTime(ms)
 */
tradePaymentRoutes.get('/collection/confirmedSummary', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const chainId = c.req.query('chainId')?.trim().toUpperCase();
    const token = c.req.query('token')?.trim().toUpperCase();
    const startTime = c.req.query('startTime') ? Number.parseInt(c.req.query('startTime')!, 10) : null;
    const endTime = c.req.query('endTime') ? Number.parseInt(c.req.query('endTime')!, 10) : null;
    if (startTime != null && !Number.isFinite(startTime) || endTime != null && !Number.isFinite(endTime)) {
      return c.json({ success: false, code: 400, msg: 'invalid startTime or endTime' }, 400);
    }
    if (startTime != null && endTime != null && startTime > endTime) {
      return c.json({ success: false, code: 400, msg: 'startTime must not be after endTime' }, 400);
    }

    const base = [eq(collectionTransactions.status, 'confirmed')];
    if (chainId) base.push(eq(collectionTasks.chainId, chainId));
    if (token) base.push(eq(collectionTasks.token, token));
    const rangeConditions = [...base];
    if (startTime != null) rangeConditions.push(gte(collectionTransactions.collectedAt, startTime));
    if (endTime != null) rangeConditions.push(lte(collectionTransactions.collectedAt, endTime));

    const aggregate = async (conditions: any[]) => db.select({
      amount: sql<string>`CAST(COALESCE(SUM(CAST(${collectionTransactions.amount} AS INTEGER)), 0) AS TEXT)`,
      count: sql<number>`COUNT(*)`,
      walletCount: sql<number>`COUNT(DISTINCT ${collectionTransactions.fromAddress})`,
    }).from(collectionTransactions)
      .innerJoin(collectionTasks, eq(collectionTransactions.taskId, collectionTasks.taskId))
      .where(and(...conditions)).get();

    const todayStart = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    const [selected, today, grouped] = await Promise.all([
      aggregate(rangeConditions),
      aggregate([...base, gte(collectionTransactions.collectedAt, todayStart)]),
      db.select({
        chainId: collectionTasks.chainId,
        token: collectionTasks.token,
        amount: sql<string>`CAST(COALESCE(SUM(CAST(${collectionTransactions.amount} AS INTEGER)), 0) AS TEXT)`,
        count: sql<number>`COUNT(*)`,
        walletCount: sql<number>`COUNT(DISTINCT ${collectionTransactions.fromAddress})`,
      }).from(collectionTransactions)
        .innerJoin(collectionTasks, eq(collectionTransactions.taskId, collectionTasks.taskId))
        .where(and(...rangeConditions))
        .groupBy(collectionTasks.chainId, collectionTasks.token)
        .orderBy(asc(collectionTasks.chainId), asc(collectionTasks.token))
        .all(),
    ]);

    const format = (row: { amount?: string | null; count?: number | null; walletCount?: number | null } | undefined) => ({
      amountMicro: row?.amount ?? '0',
      amount: (Number.parseFloat(row?.amount ?? '0') / 1e6).toFixed(4),
      transactionCount: Number(row?.count ?? 0),
      walletCount: Number(row?.walletCount ?? 0),
    });
    return c.json({
      success: true,
      data: {
        selected: format(selected),
        today: format(today),
        byAsset: grouped.map((row) => ({ chainId: row.chainId, token: row.token, ...format(row) })),
        filters: { chainId: chainId ?? null, token: token ?? null, startTime, endTime },
        timeZone: 'UTC',
        updatedAt: Date.now(),
      },
    });
  } catch (err: any) {
    console.error('[collection/confirmedSummary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 归集策略管理
// ================================================================

/**
 * GET /collection/strategy/list
 * 归集策略列表
 */
tradePaymentRoutes.get('/collection/strategy/list', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q = c.req.query();
    const current = Math.max(1, Number.parseInt(q.current ?? '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(q.pageSize ?? q.size ?? '20', 10) || 20));
    const chainId = normalizeCollectionChain(q.chainId);
    const token = String(q.token ?? '').trim().toUpperCase();
    const search = String(q.search ?? q.keyword ?? '').trim();
    const status = q.status === 'enabled' ? 'active' : q.status === 'inactive' ? 'disabled' : String(q.status ?? '').trim();
    const conditions: any[] = [];
    if (chainId) conditions.push(chainId === 'BSC'
      ? inArray(collectionStrategies.chainId, ['BSC', 'BSC_BNB', 'BNB'])
      : eq(collectionStrategies.chainId, chainId));
    if (token) conditions.push(eq(collectionStrategies.token, token));
    if (status) conditions.push(eq(collectionStrategies.status, status));
    if (search) conditions.push(or(
      likeOrExact(collectionStrategies.strategyId, search),
      like(collectionStrategies.name, `%${search}%`),
      like(collectionStrategies.note, `%${search}%`),
    ));
    const where = conditions.length ? and(...conditions) : undefined;
    const [rows, totalRow, summaryRow, solCollectWallet] = await Promise.all([
      db.select().from(collectionStrategies).where(where)
        .orderBy(desc(collectionStrategies.updatedAt), asc(collectionStrategies.createdAt))
        .limit(pageSize).offset((current - 1) * pageSize).all(),
      db.select({ total: sql<number>`COUNT(*)` }).from(collectionStrategies).where(where).get(),
      db.select({
        enabledCount: sql<number>`SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END)`,
        total: sql<number>`COUNT(*)`,
      }).from(collectionStrategies).where(where).get(),
      getPlatformWallet(c.env, PlatformWalletType.SOL_COLLECT).catch(() => null),
    ]);

    const chainDisplay: Record<string, string> = {
      SOL: 'Solana', ETH: 'Ethereum', TRON: 'Tron', BSC: 'BNB Chain', BNB: 'BNB Chain',
    };

    const records = rows.map(r => {
      const normalizedRowChain = normalizeCollectionChain(r.chainId);
      return ({
      strategyId:        r.strategyId,
      name:              r.name,
      chainId:           normalizedRowChain,
      chainName:         chainDisplay[normalizedRowChain] ?? normalizedRowChain,
      token:             r.token,
      collectTarget:     resolveCollectionTarget(c.env, normalizedRowChain, solCollectWallet?.address),
      triggerAmount:     (parseFloat(r.triggerAmount ?? '0') / 1e6).toFixed(4),
      maxStorageAmount:  r.maxStorageAmount == null ? null : (parseFloat(r.maxStorageAmount) / 1e6).toFixed(4),
      collectionMode:    r.collectionMode,
      maxWalletsPerTask: r.maxWalletsPerTask,
      intervalMinutes:   r.intervalMinutes,
      strategy:          `每${r.intervalMinutes}min`,
      maxGasFee:         r.maxGasFee,
      maxGasFeeCurrency: CHAIN_GAS_CURRENCY[normalizedRowChain] ?? null,
      note:              r.note ?? null,
      updatedBy:         r.updatedBy ?? null,
      status:            r.status,
      uiStatus:          r.status === 'active' ? '启用' : '禁用',
      enabled:           r.status === 'active',
      // 原型「上次 / 下次执行」列：lastRunAt 为执行器占位式写入的上次触发时间；
      // nextRunAt 为推算值（lastRunAt + intervalMinutes），禁用策略恒为 null
      lastRunAt:         r.lastRunAt ?? null,
      nextRunAt:         r.status === 'active'
        ? (r.lastRunAt ? r.lastRunAt + (r.intervalMinutes || 1440) * 60_000 : Date.now())
        : null,
      createdAt:         r.createdAt,
      updatedAt:         r.updatedAt,
      });
    });

    const total = Number(totalRow?.total ?? 0);
    return c.json({
      success: true,
      data: {
        records, total, current, pageSize, pages: Math.ceil(total / pageSize),
        summary: { enabledCount: Number(summaryRow?.enabledCount ?? 0), total: Number(summaryRow?.total ?? 0) },
      },
    });
  } catch (err: any) {
    console.error('[collection/strategy/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /collection/strategy/save
 * 新增归集策略
 * Body: name, chainId, token, triggerAmount, maxStorageAmount, collectionMode, maxWalletsPerTask, intervalMinutes, maxGasFee, enabled
 */
tradePaymentRoutes.post('/collection/strategy/save', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const {
      name, chainId, token, triggerAmount, maxStorageAmount,
      collectionMode, maxWalletsPerTask, intervalMinutes, maxGasFee, enabled, note,
    } = body;

    const normalizedChain = normalizeCollectionChain(chainId);
    const normalizedToken = String(token ?? '').trim().toUpperCase();
    const normalizedName = String(name ?? '').trim();
    const normalizedMode = collectionMode ?? 'single';

    if (!normalizedName) return c.json({ success: false, code: 400, msg: 'name is required' }, 400);
    if (!normalizedChain) return c.json({ success: false, code: 400, msg: 'chainId is required' }, 400);
    if (!normalizedToken) return c.json({ success: false, code: 400, msg: 'token is required' }, 400);
    if (normalizedMode !== 'single' && normalizedMode !== 'multi') {
      return c.json({ success: false, code: 400, msg: 'collectionMode must be single or multi' }, 400);
    }
    if (!SUPPORTED_COLLECTION_TOKENS[normalizedChain]?.has(normalizedToken)) {
      return c.json({ success: false, code: 400, msg: `unsupported collection strategy: ${normalizedChain}_${normalizedToken}` }, 400);
    }
    const triggerNumber = Number(triggerAmount ?? 0);
    const maxStorageNumber = maxStorageAmount == null || maxStorageAmount === '' ? null : Number(maxStorageAmount);
    const intervalNumber = Number(intervalMinutes ?? 1440);
    const maxWalletsNumber = Number(maxWalletsPerTask ?? 20);
    const maxGasFeeNumber = maxGasFee == null || maxGasFee === '' ? null : Number(maxGasFee);
    if (!Number.isFinite(triggerNumber) || triggerNumber < 0) return c.json({ success: false, code: 400, msg: 'triggerAmount must be a non-negative number' }, 400);
    if (maxStorageNumber != null && (!Number.isFinite(maxStorageNumber) || maxStorageNumber <= triggerNumber)) {
      return c.json({ success: false, code: 400, msg: 'maxStorageAmount must be greater than triggerAmount' }, 400);
    }
    if (!Number.isInteger(intervalNumber) || intervalNumber < 1 || intervalNumber > 10080) {
      return c.json({ success: false, code: 400, msg: 'intervalMinutes must be an integer between 1 and 10080' }, 400);
    }
    if (!Number.isInteger(maxWalletsNumber) || maxWalletsNumber < 1 || maxWalletsNumber > 200) {
      return c.json({ success: false, code: 400, msg: 'maxWalletsPerTask must be an integer between 1 and 200' }, 400);
    }
    if (maxGasFeeNumber != null && (!Number.isFinite(maxGasFeeNumber) || maxGasFeeNumber < 0)) {
      return c.json({ success: false, code: 400, msg: 'maxGasFee must be a non-negative number' }, 400);
    }
    const duplicate = await db.select({ strategyId: collectionStrategies.strategyId }).from(collectionStrategies)
      .where(and(
        normalizedChain === 'BSC'
          ? inArray(collectionStrategies.chainId, ['BSC', 'BSC_BNB', 'BNB'])
          : eq(collectionStrategies.chainId, normalizedChain),
        eq(collectionStrategies.token, normalizedToken),
      )).limit(1).get();
    if (duplicate) return c.json({
      success: false,
      code: 409,
      errCode: 'COLLECTION_STRATEGY_CONFLICT',
      msg: `${normalizedChain}_${normalizedToken} strategy already exists`,
      data: { chainId: normalizedChain, token: normalizedToken, existingStrategyId: duplicate.strategyId },
    }, 409);

    const strategyId = genId('CS');
    const now        = Date.now();

    await db.insert(collectionStrategies).values({
      strategyId,
      name:              normalizedName,
      chainId: normalizedChain,
      token: normalizedToken,
      triggerAmount:     String(Math.round(triggerNumber * 1e6)),
      maxStorageAmount:  maxStorageNumber != null
        ? String(Math.round(maxStorageNumber * 1e6))
        : null,
      collectionMode:    normalizedMode,
      maxWalletsPerTask: maxWalletsNumber,
      intervalMinutes:   intervalNumber,
      maxGasFee:         maxGasFeeNumber == null ? null : String(maxGasFeeNumber),
      note:              note == null ? null : String(note).trim().slice(0, 500) || null,
      updatedBy:         trustedAdminActor(c),
      status:            enabled === false ? 'disabled' : 'active',
      createdAt:         now,
      updatedAt:         now,
    });

    return c.json({ success: true, data: { strategyId } });
  } catch (err: any) {
    console.error('[collection/strategy/save] error:', err);
    if (isCollectionStrategyConflict(err)) {
      return c.json({
        success: false,
        code: 409,
        errCode: 'COLLECTION_STRATEGY_CONFLICT',
        msg: 'A strategy already exists for this chainId and token',
      }, 409);
    }
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /collection/strategy/update
 * 编辑归集策略
 * Body: strategyId (required), name?, chainId?, token?, triggerAmount?, maxStorageAmount?, collectionMode?,
 *       maxWalletsPerTask?, intervalMinutes?, maxGasFee?, enabled?
 */
tradePaymentRoutes.post('/collection/strategy/update', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const { strategyId, name, chainId, token, triggerAmount, maxStorageAmount,
            collectionMode, maxWalletsPerTask, intervalMinutes, maxGasFee, enabled, note } = body;

    if (!strategyId) return c.json({ success: false, code: 400, msg: 'strategyId required' }, 400);

    const existingStrategy = await db.select().from(collectionStrategies)
      .where(eq(collectionStrategies.strategyId, strategyId)).limit(1).get();
    if (!existingStrategy) return c.json({ success: false, code: 404, msg: `strategy not found: ${strategyId}` }, 404);
    const existingChain = normalizeCollectionChain(existingStrategy.chainId);
    const existingToken = existingStrategy.token.toUpperCase();
    if ((chainId !== undefined && normalizeCollectionChain(chainId) !== existingChain)
      || (token !== undefined && String(token).trim().toUpperCase() !== existingToken)) {
      return c.json({
        success: false,
        code: 409,
        errCode: 'COLLECTION_STRATEGY_IDENTITY_IMMUTABLE',
        msg: 'chainId and token cannot be changed; update the existing strategy settings instead',
        data: { chainId: existingChain, token: existingToken },
      }, 409);
    }
    const mergedTrigger = triggerAmount === undefined ? Number(existingStrategy.triggerAmount) / 1e6 : Number(triggerAmount);
    const mergedMax = maxStorageAmount === undefined
      ? (existingStrategy.maxStorageAmount == null ? null : Number(existingStrategy.maxStorageAmount) / 1e6)
      : (maxStorageAmount === null || maxStorageAmount === '' ? null : Number(maxStorageAmount));
    const mergedInterval = intervalMinutes === undefined ? existingStrategy.intervalMinutes : Number(intervalMinutes);
    const mergedChain = existingChain;
    const mergedToken = existingToken;
    const mergedMaxWallets = maxWalletsPerTask === undefined ? existingStrategy.maxWalletsPerTask : Number(maxWalletsPerTask);
    const mergedMaxGasFee = maxGasFee === undefined
      ? (existingStrategy.maxGasFee == null ? null : Number(existingStrategy.maxGasFee))
      : (maxGasFee === null || maxGasFee === '' ? null : Number(maxGasFee));
    const mergedMode = collectionMode === undefined ? existingStrategy.collectionMode : collectionMode;
    if (name !== undefined && !String(name).trim()) return c.json({ success: false, code: 400, msg: 'name must not be empty' }, 400);
    if (mergedMode !== 'single' && mergedMode !== 'multi') {
      return c.json({ success: false, code: 400, msg: 'collectionMode must be single or multi' }, 400);
    }
    if (!Number.isFinite(mergedTrigger) || mergedTrigger < 0) return c.json({ success: false, code: 400, msg: 'triggerAmount must be a non-negative number' }, 400);
    if (mergedMax != null && (!Number.isFinite(mergedMax) || mergedMax <= mergedTrigger)) {
      return c.json({ success: false, code: 400, msg: 'maxStorageAmount must be greater than triggerAmount' }, 400);
    }
    if (!Number.isInteger(mergedInterval) || mergedInterval < 1 || mergedInterval > 10080) {
      return c.json({ success: false, code: 400, msg: 'intervalMinutes must be an integer between 1 and 10080' }, 400);
    }
    if (!SUPPORTED_COLLECTION_TOKENS[mergedChain]?.has(mergedToken)) {
      return c.json({ success: false, code: 400, msg: `unsupported collection strategy: ${mergedChain}_${mergedToken}` }, 400);
    }
    if (!Number.isInteger(mergedMaxWallets) || mergedMaxWallets < 1 || mergedMaxWallets > 200) {
      return c.json({ success: false, code: 400, msg: 'maxWalletsPerTask must be an integer between 1 and 200' }, 400);
    }
    if (mergedMaxGasFee != null && (!Number.isFinite(mergedMaxGasFee) || mergedMaxGasFee < 0)) {
      return c.json({ success: false, code: 400, msg: 'maxGasFee must be a non-negative number' }, 400);
    }
    const conflict = await db.select({ strategyId: collectionStrategies.strategyId }).from(collectionStrategies).where(and(
      mergedChain === 'BSC'
        ? inArray(collectionStrategies.chainId, ['BSC', 'BSC_BNB', 'BNB'])
        : eq(collectionStrategies.chainId, mergedChain),
      eq(collectionStrategies.token, mergedToken),
      ne(collectionStrategies.strategyId, strategyId),
    )).limit(1).get();
    if (conflict) return c.json({
      success: false,
      code: 409,
      errCode: 'COLLECTION_STRATEGY_CONFLICT',
      msg: `${mergedChain}_${mergedToken} strategy already exists`,
      data: { chainId: mergedChain, token: mergedToken, existingStrategyId: conflict.strategyId },
    }, 409);

    const patch: any = { updatedAt: Date.now(), updatedBy: trustedAdminActor(c) };
    if (name              !== undefined) patch.name              = String(name).trim();
    if (chainId           !== undefined) patch.chainId           = mergedChain;
    if (token             !== undefined) patch.token             = mergedToken;
    if (triggerAmount     !== undefined) patch.triggerAmount     = String(Math.round(mergedTrigger * 1e6));
    if (maxStorageAmount  !== undefined) {
      patch.maxStorageAmount = maxStorageAmount === null || maxStorageAmount === ''
        ? null
        : String(Math.round(mergedMax! * 1e6));
    }
    if (collectionMode    !== undefined) patch.collectionMode    = collectionMode;
    if (maxWalletsPerTask !== undefined) patch.maxWalletsPerTask = mergedMaxWallets;
    if (intervalMinutes   !== undefined) patch.intervalMinutes   = mergedInterval;
    if (maxGasFee         !== undefined) patch.maxGasFee         = mergedMaxGasFee == null ? null : String(mergedMaxGasFee);
    if (note              !== undefined) patch.note              = note == null ? null : String(note).trim().slice(0, 500) || null;
    if (enabled           !== undefined) patch.status            = enabled ? 'active' : 'disabled';

    const updated = await db.update(collectionStrategies).set(patch)
      .where(eq(collectionStrategies.strategyId, strategyId))
      .returning({ status: collectionStrategies.status });
    const row = updated[0];
    if (!row)
      return c.json({ success: false, code: 404, msg: `strategy not found: ${strategyId}` }, 404);

    return c.json({
      success: true,
      data: { strategyId, status: row.status, uiStatus: row.status === 'active' ? '启用' : '禁用' },
    });
  } catch (err: any) {
    console.error('[collection/strategy/update] error:', err);
    if (isCollectionStrategyConflict(err)) {
      return c.json({
        success: false,
        code: 409,
        errCode: 'COLLECTION_STRATEGY_CONFLICT',
        msg: 'A strategy already exists for this chainId and token',
      }, 409);
    }
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /collection/strategy/toggle
 * 启用/禁用归集策略
 * Body: strategyId, action: 'enable' | 'disable'
 */
tradePaymentRoutes.post('/collection/strategy/toggle', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const { strategyId, action } = body;

    if (!strategyId) return c.json({ success: false, code: 400, msg: 'strategyId required' }, 400);
    if (action !== 'enable' && action !== 'disable')
      return c.json({ success: false, code: 400, msg: 'action must be enable or disable' }, 400);

    const status  = action === 'enable' ? 'active' : 'disabled';
    const updated = await db.update(collectionStrategies)
      .set({ status, updatedBy: trustedAdminActor(c), updatedAt: Date.now() })
      .where(eq(collectionStrategies.strategyId, strategyId))
      .returning({ strategyId: collectionStrategies.strategyId });
    if (!updated.length)
      return c.json({ success: false, code: 404, msg: `strategy not found: ${strategyId}` }, 404);

    return c.json({
      success: true,
      data: { strategyId, status, uiStatus: status === 'active' ? '启用' : '禁用' },
    });
  } catch (err: any) {
    console.error('[collection/strategy/toggle] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /collection/strategy/run
 * 策略级「立即执行」（V4.4 原型归集策略行操作）：跳过间隔闸门，按该策略的
 * 阈值/最高存储值/单次钱包数立即扫描并建批次执行。
 * Body: { strategyId }
 *
 * 与 cron 的并发安全：先原子推进 last_run_at 占位（与 runStrategyDrivenCollection 同一把
 * 条件更新锁），cron 在下一个 intervalMinutes 内不会再触发同策略，不会建出成对任务。
 * 执行走 manualCollect 同款「任务行同步预建 + sweep 丢 waitUntil」模式，断连不丢账。
 */
tradePaymentRoutes.post('/collection/strategy/run', async (c) => {
  try {
    const db   = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const body = await c.req.json() as any;
    const strategyId = String(body.strategyId ?? '').trim();
    if (!strategyId) return c.json({ success: false, code: 400, msg: 'strategyId required' }, 400);

    const rows = await db.select().from(collectionStrategies)
      .where(eq(collectionStrategies.strategyId, strategyId)).limit(1).all();
    const s = rows[0];
    if (!s) return c.json({ success: false, code: 404, msg: `strategy not found: ${strategyId}` }, 404);

    // 占位 last_run_at：避免 cron 在同一间隔内重复触发同策略（disabled 策略 cron 本就不会跑，
    // 但仍然占位，保持"立即执行后 nextRunAt 顺延"的展示一致性）
    const now = Date.now();
    await db.update(collectionStrategies)
      .set({ lastRunAt: now, updatedBy: trustedAdminActor(c), updatedAt: now })
      .where(eq(collectionStrategies.strategyId, strategyId));

    const { genTaskId, executeCollection } = await import('../cron/collection-executor');
    const taskId = genTaskId();
    const source = `strategy:${strategyId}:manual`;
    await db.insert(collectionTasks).values({
      taskId, chainId: s.chainId, token: s.token, source,
      totalWallets: 0, totalAmount: '0', successCount: 0, failCount: 0,
      status: 'running', createdAt: now, updatedAt: now,
    }).onConflictDoNothing();

    const execCtx = c.executionCtx as unknown as ExecutionContext;
    execCtx.waitUntil((async () => {
      try {
        const res = await executeCollection(c.env, {
          chainId: s.chainId,
          token:   s.token,
          minAmountMicro: s.triggerAmount ? BigInt(s.triggerAmount) : undefined,
          immediateStorageAmountMicro: s.maxStorageAmount && BigInt(s.maxStorageAmount) > 0n ? BigInt(s.maxStorageAmount) : undefined,
          maxWallets: s.maxWalletsPerTask ?? undefined,
          source,
          taskId,
        });
        console.log(`[strategy/run] task=${taskId} strategy=${strategyId} done: ${JSON.stringify(res)}`);
      } catch (e: any) {
        console.error(`[strategy/run] task=${taskId} strategy=${strategyId} failed: ${e.message}`, e);
      }
    })());

    return c.json({
      success: true,
      data: {
        taskId, strategyId, chainId: s.chainId, token: s.token,
        message: '已按该策略生成归集任务，正在后台执行——请稍后在归集明细中查看结果',
      },
    });
  } catch (err: any) {
    console.error('[collection/strategy/run] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================================
// 0827 原型对齐：分页列表的筛选后全量 CSV 导出（统一 UTF-8 BOM / UTC / 10k 上限）
// ================================================================

tradePaymentRoutes.get('/gas/monitor/alerts/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/gas/monitor/alerts', exportQuery(c));
    const tooLarge = exportLimitError(c, Number(data.total ?? 0));
    if (tooLarge) return tooLarge;
    return csvResponse(`gas-alerts-${new Date().toISOString().slice(0, 10)}.csv`, [
      '账户/钱包', '账户键', '币种', '告警级别', '触发时间(UTC)', '告警时长(分)', '是否告警中',
      '恢复时间(UTC)', '触发条件', '告警通道', '提醒次数',
    ], data.records.map((row: any) => [
      row.accountName, row.accountKey, row.coinKey, row.level, csvUtcTime(row.triggeredAt), row.durationMinutes,
      row.ongoing ? '是' : '否', csvUtcTime(row.recoveredAt), row.condition ?? row.rule,
      row.larkNotified ? 'Lark' : '', row.reminderCount ?? row.notifiedCount ?? 0,
    ]));
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

tradePaymentRoutes.get('/gas/monitor/topups/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/gas/monitor/topups', exportQuery(c));
    const tooLarge = exportLimitError(c, Number(data.total ?? 0));
    if (tooLarge) return tooLarge;
    return csvResponse(`gas-topups-${new Date().toISOString().slice(0, 10)}.csv`, [
      '账户/钱包', '金额/数量', '资产', '操作人', '时间(UTC)', '资金来源', '方式', '链上交易键', '备注',
    ], data.records.map((row: any) => [
      row.accountName, row.amount, row.coinKey, row.operator, csvUtcTime(row.createdAt),
      row.fromAccountName, row.way ?? row.method, row.txKey ?? row.txHash, row.note,
    ]));
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

tradePaymentRoutes.get('/gas/spend/byAccount/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/gas/spend', exportQuery(c));
    const records = data.byAccount ?? [];
    const tooLarge = exportLimitError(c, records.length);
    if (tooLarge) return tooLarge;
    return csvResponse(`gas-spend-by-account-${new Date().toISOString().slice(0, 10)}.csv`, [
      '账户/钱包', '服务商', '来源性质', '消耗数量', 'Gas币种', '折USD', '交易笔数', '占比', '数据粒度',
    ], records.map((row: any) => [
      row.accountName, row.provider, row.category, row.amount, row.gasCurrency, row.amountUsd,
      row.txCount, row.sharePercent, row.granularity,
    ]));
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

tradePaymentRoutes.get('/gas/spend/byDay/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/gas/spend', exportQuery(c));
    const sourceDefs = (data.serviceProvider?.sources ?? []) as any[];
    const ownMap = new Map((data.ownWallet?.byDay ?? []).map((row: any) => [row.date, row]));
    const providerMap = new Map((data.serviceProvider?.byDay ?? []).map((row: any) => [row.date, row]));
    const dates = [...new Set([...ownMap.keys(), ...providerMap.keys()])].sort();
    const tooLarge = exportLimitError(c, dates.length);
    if (tooLarge) return tooLarge;
    const dynamicHeaders = sourceDefs.map((source) => source.category === 'funding'
      ? `${source.name}（补水本金·不计入消耗）`
      : source.name);
    return csvResponse(`gas-spend-by-day-${new Date().toISOString().slice(0, 10)}.csv`, [
      '日期(UTC)', '消耗总额(USD)', '链上原生消耗(USD)', '原生数量', '资产', '交易笔数', '数据来源', ...dynamicHeaders,
    ], dates.map((date) => {
      const own: any = ownMap.get(date);
      const provider: any = providerMap.get(date);
      const ownUsd = own == null ? new Decimal(0) : (own.amountUsd == null ? null : new Decimal(own.amountUsd));
      const providerUsd = provider?.totalUsd == null ? new Decimal(0) : new Decimal(provider.totalUsd);
      const nativeAmounts = own?.nativeAmounts ?? [];
      return [
        date,
        ownUsd == null ? null : ownUsd.plus(providerUsd).toFixed(4),
        own?.amountUsd ?? null,
        nativeAmounts.map((item: any) => item.amount).join(';'),
        nativeAmounts.map((item: any) => item.currency).join(';'),
        own?.txCount ?? 0,
        own?.source ?? (provider ? 'service_provider' : null),
        ...sourceDefs.map((source) => provider?.sources?.[source.key] ?? null),
      ];
    }));
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

tradePaymentRoutes.get('/gas/transactionList/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/gas/transactionList', exportQuery(c));
    const tooLarge = exportLimitError(c, Number(data.total ?? 0));
    if (tooLarge) return tooLarge;
    return csvResponse(`gas-transactions-${new Date().toISOString().slice(0, 10)}.csv`, [
      '请求号', '时间(UTC)', '账户/钱包', '业务用途', '业务代码', '链', '链代码', '原生消耗',
      '资产', '折USD', '凭证', '状态', '状态码',
    ], data.records.map((row: any) => [
      row.txId, csvUtcTime(row.tradedAt), row.accountName, row.uiTxType, row.txType, row.uiChain, row.chainId,
      row.gasAmount, row.gasCurrency, row.amountUsd, row.txHash, row.uiStatus, row.status,
    ]));
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

tradePaymentRoutes.get('/assets/musd/transactions/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/assets/musd/transactions', exportQuery(c));
    const tooLarge = exportLimitError(c, Number(data.total ?? 0));
    if (tooLarge) return tooLarge;
    return csvResponse(`musd-transactions-${new Date().toISOString().slice(0, 10)}.csv`, [
      'TxHash', '交易签名', '类型', '类型代码', '交易数量', '发起地址', '接收地址', '发起方钱包名',
      '接收方钱包名', 'Gas(SOL)', 'Gas(USD)', '交易时间(UTC)', '状态', '状态码', '用户ID',
      '交易账户ID', '业务单号', 'memo',
    ], data.records.map((row: any) => [
      row.txHash, row.signature, row.uiType, row.type, row.amount, row.fromAddress, row.toAddress,
      row.fromWalletName, row.toWalletName, row.gasFee, row.gasFeeUsd, csvUtcTime(row.tradedAt),
      row.uiStatus, row.status, row.userId, row.tradeAccountId, row.relatedOrderId, row.memo,
    ]));
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

tradePaymentRoutes.get('/collection/pendingList/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/collection/pendingList', exportQuery(c));
    const tooLarge = exportLimitError(c, Number(data.total ?? 0));
    if (tooLarge) return tooLarge;
    return csvResponse(`collection-pending-${new Date().toISOString().slice(0, 10)}.csv`, [
      '用户ID', '交易账户ID', '收款地址', '链', '币种', '待归集余额', '命中策略', '归集阈值',
      '最高存储值', '归集判定', '地址状态', '失败回流', '预估Gas(USD)', '归集目标',
      '首次到账(UTC)', '上次归集(UTC)', '上次归集状态',
    ], data.records.map((row: any) => [
      row.userId, row.tradeAccountId, row.address, row.chainId, row.token, row.pendingAmount,
      row.strategy?.name, row.strategy?.triggerAmount, row.strategy?.maxStorageAmount, row.judgment,
      row.activated ? '已激活' : '未激活', row.failedBack ? '是' : '否', row.gasEstUsd,
      row.collectTarget?.name, csvUtcTime(row.firstDepositAt), csvUtcTime(row.lastSweepAt), row.lastSweepStatus,
    ]), [['scannedAt', csvUtcTime(data.scannedAt)]]);
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

tradePaymentRoutes.get('/collection/taskList/export', async (c) => {
  try {
    const data = await internalAdminGet(c, '/collection/taskList', exportQuery(c));
    const tooLarge = exportLimitError(c, Number(data.total ?? 0));
    if (tooLarge) return tooLarge;
    return csvResponse(`collection-tasks-${new Date().toISOString().slice(0, 10)}.csv`, [
      '批次号', '链', '币种', '归集策略', '触发来源', '地址数', '成功地址', '失败地址', '计划金额',
      '实际金额', 'Gas原生量', 'Gas币种', 'Gas成本(USD)', '状态', '创建时间(UTC)', '更新时间(UTC)',
    ], data.records.map((row: any) => [
      row.taskId, row.chainId, row.token, row.strategyName, row.source, row.totalWallets, row.successCount,
      row.failCount, row.plannedAmount, row.actualAmount, row.gasAmount, row.gasCurrency, row.gasUsd,
      row.status, csvUtcTime(row.createdAt), csvUtcTime(row.updatedAt),
    ]));
  } catch (error: any) {
    return c.json({ success: false, code: 500, msg: error.message }, 500);
  }
});

// ================================================================
// 待上账明细（资产管理）
// ================================================================
//
// 数据来源：musd_deposit 表（MUSD 已发放，等待 Java trade-core 轮询 `/musd-chainDeposits/pending`
// 回调上账到用户交易账户余额，见 privy-routes.ts 的 getPendingDeposits/musd-chainDeposits/pending）。
// 「待上账」= notified_at 为空（Java 尚未回调确认上账）且非终态失败（status != 'failed'）：
//   - status=pending   → MUSD 发放交易已提交，等待 Safeheron 确认上链
//   - status=confirmed → MUSD 已确认到账，等待 Java 轮询通知 trade-core 记入余额
//     （含因未达累计最低入金额而被暂缓通知的部分，见 musd-chainDeposits/pending 的 cumulative hold-back 逻辑）
// 分组维度：收款地址(musdAddress) + 链网络(chainNetwork，已是 Solana/Ethereum/Tron 人话值)
//          + 币种(coinKey 去掉链前缀，如 SOL_USDC → USDC)

const PENDING_CREDIT_NOT_YET_NOTIFIED = and(
  isNull(musdDeposits.notifiedAt),
  ne(musdDeposits.status, 'failed'),
  // merged = 小额累计并入触发笔发放的终态行：金额已由触发行（累计总额）代表并上账，
  // 不算待上账（否则汇总虚高，且"手动上账"按钮点了就是双计）
  ne(musdDeposits.status, 'merged'),
);

function pendingCreditTokenSymbol(coinKey: string | null): string {
  if (!coinKey) return '';
  const parts = coinKey.split('_');
  return parts.length > 1 ? parts.slice(1).join('_') : coinKey;
}

/**
 * GET /pendingCredit/summary
 * 待上账明细 — 顶部卡片：按链网络+币种汇总待上账数额（无需参数）
 * 卡片集合固定为 token_configs 中 deposit_enabled=true 的全部链+币种组合（即使某组合当前无待上账记录，
 * 也展示金额为 0 的卡片，而不是只显示当前有数据的分组）。
 */
tradePaymentRoutes.get('/pendingCredit/summary', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

    const [enabledTokens, pendingRows] = await Promise.all([
      db.select({
        chainId: tokenConfigs.chainId,
        tokenSymbol: tokenConfigs.tokenSymbol,
        minDepositAmount: tokenConfigs.minDepositAmount,
      })
        .from(tokenConfigs)
        .where(eq(tokenConfigs.depositEnabled, true))
        .orderBy(asc(tokenConfigs.chainId), asc(tokenConfigs.tokenSymbol))
        .all(),
      db.select({
        chainNetwork: musdDeposits.chainNetwork,
        coinKey:      musdDeposits.coinKey,
        pendingAmount: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
        pendingCount:  sql<number>`COUNT(*)`,
        addressCount:  sql<number>`COUNT(DISTINCT musd_address)`,
      }).from(musdDeposits)
        .where(PENDING_CREDIT_NOT_YET_NOTIFIED)
        .groupBy(musdDeposits.chainNetwork, musdDeposits.coinKey)
        .all(),
    ]);

    // key = "{链网络人话名}::{币种}"，如 "Ethereum::USDT"
    const pendingByKey = new Map(pendingRows.map(r => [
      `${r.chainNetwork ?? ''}::${pendingCreditTokenSymbol(r.coinKey)}`,
      r,
    ]));

    const records = enabledTokens.map(t => {
      const chainNetwork = chainIdToNetwork(t.chainId);
      const token = t.tokenSymbol;
      const match = pendingByKey.get(`${chainNetwork}::${token}`);
      return {
        chainNetwork,
        chainId:       t.chainId,
        token,
        label:         `${chainNetwork}-${token}`,
        pendingAmount: parseFloat(match?.pendingAmount ?? '0').toFixed(4),
        minThreshold:  t.minDepositAmount ?? '0',
        pendingCount:  Number(match?.pendingCount ?? 0),
        addressCount:  Number(match?.addressCount ?? 0),
      };
    });

    // 原型顶部第一张卡片「待上账额（USD）」是跨链+币种的总卡，不是按分组的卡片之一——
    // 单独聚合返回，前端不用再对 records 手动 reduce（且这里的地址数按分组地址数求和，
    // 与 pendingCredit/list 全量分组数一致，不去重跨链重复地址）。
    const total = {
      pendingAmount: records.reduce((sum, r) => sum + parseFloat(r.pendingAmount), 0).toFixed(4),
      addressCount:  records.reduce((sum, r) => sum + r.addressCount, 0),
      pendingCount:  records.reduce((sum, r) => sum + r.pendingCount, 0),
    };

    return c.json({ success: true, data: { total, records } });
  } catch (err: any) {
    console.error('[pendingCredit/summary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/** chainNetwork（Solana/Ethereum/Tron/BSC）→ user_deposit_addresses.chain_id 候选（按优先级） */
function pendingCreditDepositChainIds(chainNetwork: string): string[] {
  switch ((chainNetwork || '').toUpperCase()) {
    case 'SOLANA':   return ['SOL'];
    case 'ETHEREUM': return ['ETH'];
    case 'TRON':     return ['TRON'];
    case 'BSC':      return ['BSC_BNB', 'ETH']; // EVM 同地址：BSC 行缺失时回退 ETH 行
    default:         return [];
  }
}

/** 批量解析 (交易账户, 链网络) → 用户真实充值地址。返回 key = `${userId}|${chainNetwork}` 的映射。 */
async function resolveDepositAddresses(
  db: ReturnType<typeof drizzle>,
  pairs: Array<{ userId: string; chainNetwork: string }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const userIds = [...new Set(pairs.map(p => p.userId).filter(Boolean))];
  if (!userIds.length) return out;
  const rows = await db.select({
    userId:  userDepositAddresses.userId,
    chainId: userDepositAddresses.chainId,
    address: userDepositAddresses.address,
  }).from(userDepositAddresses).where(inArray(userDepositAddresses.userId, userIds)).all();
  const byUserChain = new Map<string, string>();
  for (const r of rows) byUserChain.set(`${r.userId}|${r.chainId}`, r.address);
  for (const p of pairs) {
    for (const cid of pendingCreditDepositChainIds(p.chainNetwork)) {
      const addr = byUserChain.get(`${p.userId}|${cid}`);
      if (addr) { out.set(`${p.userId}|${p.chainNetwork}`, addr); break; }
    }
  }
  return out;
}

/**
 * GET /pendingCredit/list
 * 待上账明细 — 按收款地址+链网络+币种分组的分页列表
 * Query: address（收款地址模糊，兼容充值地址/MUSD 地址）、tradeAccountId（交易账户ID，模糊；
 *        原型「用户ID」「交易账户ID」两个搜索框在本系统里是同一个字段——musd_deposit.trade_account_id
 *        本身就是交易账户 ID，本表没有独立的 Privy userId 概念，两个框按同一参数处理）、
 *        chainNetwork（Solana/Ethereum/Tron 精确）、token（币种）、current、pageSize
 */
tradePaymentRoutes.get('/pendingCredit/list', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const addressQ = q.address       || '';
    // 原型有「用户ID」「交易账户ID」两个搜索框，但 musd_deposit 只落了 trade_account_id 一个字段
    // （无独立 Privy userId），两个参数名都接受，按同一列过滤。
    const tradeAccountQ = (q.tradeAccountId || q.userId || '').trim();
    // musdDeposits.chainNetwork 存的值（Solana/Ethereum/Tron），
    // 传 chainId 短代码（SOL/ETH/TRON）时必须先转换，否则 eq() 永远匹配不上、静默返回 0 条。
    const chainQ   = q.chainNetwork || (q.chainId ? chainIdToNetwork(q.chainId) : '');
    const tokenQ   = (q.token || '').trim().toUpperCase();
    const current  = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));

    // address 搜索不再下推 SQL：展示地址已改为真实充值地址（用户搜的是它），
    // 但行内只存 musd_address——先取全量分组、解析充值地址后在内存里对两种地址一起匹配。
    const conditions: any[] = [PENDING_CREDIT_NOT_YET_NOTIFIED];
    if (chainQ)   conditions.push(eq(musdDeposits.chainNetwork, chainQ));
    if (tokenQ)   conditions.push(like(musdDeposits.coinKey, `%_${tokenQ}`));
    if (tradeAccountQ) conditions.push(like(musdDeposits.tradeAccountId, `%${tradeAccountQ}%`));
    const whereClause = and(...conditions);

    // 分组明细：管理后台待上账队列规模有限，按分组行取全量后在内存分页（同 /pendingBridge/userList 惯例）
    const grouped = await db.select({
      address:      musdDeposits.musdAddress,
      chainNetwork: musdDeposits.chainNetwork,
      coinKey:      musdDeposits.coinKey,
      tradeAccountId: sql<string>`MAX(trade_account_id)`,
      pendingAmount: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
      orderCount:    sql<number>`COUNT(*)`,
      lastUpdated:   sql<number>`MAX(COALESCE(confirmed_at, created_at))`,
    }).from(musdDeposits)
      .where(whereClause)
      .groupBy(musdDeposits.musdAddress, musdDeposits.chainNetwork, musdDeposits.coinKey)
      .all();

    // 收款地址 = 用户在该链的真实充值地址（user_deposit_addresses），不是 MUSD 交易钱包——
    // 用户充值打的是前者，后者只是内部发放 MUSD 的目标。解析不到（历史脏数据等）才回退 MUSD 地址。
    const depositAddrMap = await resolveDepositAddresses(
      db, grouped.map(r => ({ userId: r.tradeAccountId, chainNetwork: r.chainNetwork ?? '' })));

    let enriched = grouped.map(r => {
      const chargeAddr = depositAddrMap.get(`${r.tradeAccountId}|${r.chainNetwork ?? ''}`);
      return { ...r, displayAddress: chargeAddr ?? r.address };
    });
    if (addressQ) {
      enriched = enriched.filter(r => r.displayAddress.includes(addressQ) || r.address.includes(addressQ));
    }

    enriched.sort((a, b) => Number(b.lastUpdated) - Number(a.lastUpdated));

    const total  = enriched.length;
    const offset = (current - 1) * pageSize;
    const page   = enriched.slice(offset, offset + pageSize);

    // 链+币种 → 最小上账额（原型「待上账明细」行内展示 85% · 差 7.50）
    const minDepositMap = new Map<string, number>();
    const minConfigs = await db.select({
      chainId: tokenConfigs.chainId,
      tokenSymbol: tokenConfigs.tokenSymbol,
      minDepositAmount: tokenConfigs.minDepositAmount,
    }).from(tokenConfigs).where(eq(tokenConfigs.depositEnabled, true)).all();
    for (const cfg of minConfigs) {
      minDepositMap.set(`${cfg.chainId}::${cfg.tokenSymbol}`, parseFloat(cfg.minDepositAmount ?? '0') || 0);
    }

    const records = page.map(r => {
      const token = pendingCreditTokenSymbol(r.coinKey);
      const chainId = chainNetworkToChainId(r.chainNetwork ?? '');
      const minThreshold = minDepositMap.get(`${chainId}::${token}`) ?? 0;
      const pending = parseFloat(r.pendingAmount ?? '0') || 0;
      const differenceToMin = minThreshold > 0 ? Math.max(0, minThreshold - pending) : 0;
      const progressPercent = minThreshold > 0 ? Math.min(100, (pending / minThreshold) * 100) : 0;
      return {
        address:       r.displayAddress,   // 真实充值地址（详情接口两种地址都接受）
        musdAddress:   r.address,          // 内部 MUSD 交易钱包（保留供排查）
        chainNetwork:  r.chainNetwork ?? '',
        chainId,
        coinKey:       r.coinKey,
        token,
        userId:         r.tradeAccountId ?? null, // 当前系统 userId 与 tradeAccountId 为同一业务标识
        tradeAccountId: r.tradeAccountId ?? null,
        pendingAmount: pending.toFixed(4),
        minThreshold,                       // 该链+币种最小上账额
        progressPercent: Math.round(progressPercent), // 距最小上账额进度（0-100）
        differenceToMin: differenceToMin.toFixed(4),   // 距最小上账额差额
        orderCount:    Number(r.orderCount),
        lastUpdated:   Number(r.lastUpdated),
      };
    });

    return c.json({
      success: true,
      data: { records, total, current, pageSize, pages: Math.ceil(total / pageSize) },
    });
  } catch (err: any) {
    console.error('[pendingCredit/list] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /pendingCredit/export
 * 待上账明细 — CSV 导出（原型「待上账明细」列表页「导出」按钮）。
 * 支持与 /pendingCredit/list 相同的筛选参数（address/tradeAccountId(或userId)/chainNetwork/token），导出全部匹配行，不分页。
 */
tradePaymentRoutes.get('/pendingCredit/export', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const addressQ = q.address       || '';
    const tradeAccountQ = (q.tradeAccountId || q.userId || '').trim();
    const chainQ   = q.chainNetwork || (q.chainId ? chainIdToNetwork(q.chainId) : '');
    const tokenQ   = (q.token || '').trim().toUpperCase();

    const conditions: any[] = [PENDING_CREDIT_NOT_YET_NOTIFIED];
    if (chainQ)   conditions.push(eq(musdDeposits.chainNetwork, chainQ));
    if (tokenQ)   conditions.push(like(musdDeposits.coinKey, `%_${tokenQ}`));
    if (tradeAccountQ) conditions.push(like(musdDeposits.tradeAccountId, `%${tradeAccountQ}%`));
    const whereClause = and(...conditions);

    const grouped = await db.select({
      address:      musdDeposits.musdAddress,
      chainNetwork: musdDeposits.chainNetwork,
      coinKey:      musdDeposits.coinKey,
      tradeAccountId: sql<string>`MAX(trade_account_id)`,
      pendingAmount: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
      orderCount:    sql<number>`COUNT(*)`,
      lastUpdated:   sql<number>`MAX(COALESCE(confirmed_at, created_at))`,
    }).from(musdDeposits)
      .where(whereClause)
      .groupBy(musdDeposits.musdAddress, musdDeposits.chainNetwork, musdDeposits.coinKey)
      .all();

    const depositAddrMap = await resolveDepositAddresses(
      db, grouped.map(r => ({ userId: r.tradeAccountId, chainNetwork: r.chainNetwork ?? '' })));

    let enriched = grouped.map(r => {
      const chargeAddr = depositAddrMap.get(`${r.tradeAccountId}|${r.chainNetwork ?? ''}`);
      return { ...r, displayAddress: chargeAddr ?? r.address };
    });
    if (addressQ) {
      enriched = enriched.filter(r => r.displayAddress.includes(addressQ) || r.address.includes(addressQ));
    }
    enriched.sort((a, b) => Number(b.lastUpdated) - Number(a.lastUpdated));

    const minDepositMap = new Map<string, number>();
    const minConfigs = await db.select({
      chainId: tokenConfigs.chainId,
      tokenSymbol: tokenConfigs.tokenSymbol,
      minDepositAmount: tokenConfigs.minDepositAmount,
    }).from(tokenConfigs).where(eq(tokenConfigs.depositEnabled, true)).all();
    for (const cfg of minConfigs) {
      minDepositMap.set(`${cfg.chainId}::${cfg.tokenSymbol}`, parseFloat(cfg.minDepositAmount ?? '0') || 0);
    }

    const csvEscape = (v: string | number) => {
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = 'userId,tradeAccountId,address,chainNetwork,chainId,token,tokenId,pendingAmount,minThreshold,progressPercent,differenceToMin,orderCount,lastUpdated';
    const rows = enriched.map((r) => {
      const token = pendingCreditTokenSymbol(r.coinKey);
      const chainId = chainNetworkToChainId(r.chainNetwork ?? '');
      const minThreshold = minDepositMap.get(`${chainId}::${token}`) ?? 0;
      const pending = parseFloat(r.pendingAmount ?? '0') || 0;
      const differenceToMin = minThreshold > 0 ? Math.max(0, minThreshold - pending) : 0;
      const progressPercent = minThreshold > 0 ? Math.round(Math.min(100, (pending / minThreshold) * 100)) : 0;
      return [
        csvEscape(r.tradeAccountId ?? ''),
        csvEscape(r.tradeAccountId ?? ''),
        csvEscape(r.displayAddress),
        csvEscape(r.chainNetwork ?? ''),
        csvEscape(chainId),
        csvEscape(token),
        csvEscape(r.coinKey ?? `${chainId}_${token}`),
        pending.toFixed(4),
        minThreshold,
        progressPercent,
        differenceToMin.toFixed(4),
        r.orderCount,
        r.lastUpdated,
      ].join(',');
    }).join('\n');

    return new Response(`${header}\n${rows}\n`, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="pending-credit-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  } catch (err: any) {
    console.error('[pendingCredit/export] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /pendingCredit/detail
 * 待上账明细 — 单个 收款地址+链网络+币种 分组下的关联链上订单明细（点击「详情」展开）
 * Query: address（必填）、chainNetwork（必填）、token（必填）、current、pageSize
 */
tradePaymentRoutes.get('/pendingCredit/detail', async (c) => {
  try {
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    const q  = c.req.query();

    const address      = q.address      || '';
    // 同 /pendingCredit/list：chainId 短代码必须先转成 chainNetwork 存的人话值再比较。
    const chainNetwork = q.chainNetwork || (q.chainId ? chainIdToNetwork(q.chainId) : '');
    const token        = (q.token || '').trim().toUpperCase();
    if (!address || !chainNetwork || !token) {
      return c.json({ success: false, code: 400, msg: 'address, chainNetwork, token required' }, 400);
    }

    const current  = Math.max(1, parseInt(q.current  || '1',  10));
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize || q.size || '20', 10)));
    const offset   = (current - 1) * pageSize;

    // address 兼容两种：真实充值地址（列表接口现在展示/回传的是它）或 MUSD 交易钱包地址（旧口径）。
    // 充值地址 → 先经 user_deposit_addresses 解析出交易账户，再按账户过滤。
    const depAddrRow = await db.select({ userId: userDepositAddresses.userId })
      .from(userDepositAddresses)
      .where(eq(userDepositAddresses.address, address))
      .limit(1).all();
    const addressCondition = depAddrRow[0]?.userId
      ? eq(musdDeposits.tradeAccountId, depAddrRow[0].userId)
      : eq(musdDeposits.musdAddress, address);

    const whereClause = and(
      PENDING_CREDIT_NOT_YET_NOTIFIED,
      addressCondition,
      eq(musdDeposits.chainNetwork, chainNetwork),
      like(musdDeposits.coinKey, `%_${token}`),
    );

    // recentlyCredited：同分组、最近 10 分钟内刚完成上账（notified_at 落值）的行。
    // 外层列表和展开明细不是同一次快照——两次请求间 Java 回调把某笔上账后，明细会比
    // 列表行的总额/笔数少（实测 2026-07-09 一笔 2.121 USDC 在两次请求间隔的 5 秒内被
    // 上账，页面呈现"总额 5.121、明细只剩 3.0"）。把刚上账的行单独带回，明细自己
    // 就能解释差额；summary 则是本次请求时点的分组最新汇总，供前端同步外层行。
    const recentCutoff = Date.now() - 10 * 60_000;
    const [rows, countRow, creditedRows] = await Promise.all([
      db.select().from(musdDeposits).where(whereClause)
        .orderBy(desc(musdDeposits.createdAt))
        .limit(pageSize).offset(offset).all(),
      db.select({
        total: sql<number>`COUNT(*)`,
        pendingAmount: sql<string>`CAST(COALESCE(SUM(CAST(amount AS REAL)), 0) AS TEXT)`,
      }).from(musdDeposits).where(whereClause).get(),
      db.select().from(musdDeposits).where(and(
        addressCondition,
        eq(musdDeposits.chainNetwork, chainNetwork),
        like(musdDeposits.coinKey, `%_${token}`),
        isNotNull(musdDeposits.notifiedAt),
        gte(musdDeposits.notifiedAt, new Date(recentCutoff)),
      )).orderBy(desc(musdDeposits.notifiedAt)).limit(20).all(),
    ]);

    const total = Number(countRow?.total ?? 0);
    const statusLabel: Record<string, string> = {
      pending:   '待确认上链',
      confirmed: '待通知上账',
    };
    const toMs = (v: any) => v instanceof Date ? v.getTime() : (v ?? null);

    // 发起/接收地址：按 tx hash 关联 chain_deposits，取真实链上发起方/接收方
    // （musd_deposit.deposit_tx_hash 与 chain_deposits.tx_hash 是同一笔入金的同一个签名）。
    const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
    const manager = await getPlatformWallet(c.env, PlatformWalletType.MUSD_MANAGER).catch(() => null);
    const managerAddress = manager?.address ?? null;

    const txHashes = [...new Set([...rows, ...creditedRows].map(r => r.depositTxHash).filter(Boolean))] as string[];
    const chainDepositByTxHash = new Map<string, { fromAddress: string; toAddress: string }>();
    if (txHashes.length) {
      const chainDepRows = await db.select({
        txHash:      chainDeposits.txHash,
        fromAddress: chainDeposits.fromAddress,
        toAddress:   chainDeposits.toAddress,
      }).from(chainDeposits).where(inArray(chainDeposits.txHash, txHashes)).all();
      for (const d of chainDepRows) {
        if (d.txHash) chainDepositByTxHash.set(d.txHash, { fromAddress: d.fromAddress, toAddress: d.toAddress });
      }
    }

    // 接收地址 = 用户在该链的真实充值地址。注意不能用 chain_deposits.to_address：direct 模式下
    // TRON/EVM 入金会被重映射成用户的 SOL 地址存进去，不是用户实际充值的那条链的地址。
    const chargeAddrMap = await resolveDepositAddresses(
      db, [...rows, ...creditedRows].map(r => ({ userId: r.tradeAccountId, chainNetwork: r.chainNetwork ?? chainNetwork })));

    const toRecord = (r: typeof rows[number]) => {
      // musd_issued=0：最低入金累计行——尚未发放 MUSD（无发放交易），
      // 待同 (账户,链+币种) 累计 ≥ 最低额后随触发笔合并发放，不可手动上账。
      const accumulating = r.musdIssued === 0;
      const chainDep = chainDepositByTxHash.get(r.depositTxHash);
      // 'external' 是旧检测逻辑留下的占位符，不是真实地址，视同未关联到。
      const realFrom = chainDep?.fromAddress && chainDep.fromAddress !== 'external' ? chainDep.fromAddress : null;
      const chargeAddr = chargeAddrMap.get(`${r.tradeAccountId}|${r.chainNetwork ?? chainNetwork}`);
      return {
        id:            r.id,
        depositTxHash: r.depositTxHash,
        musdTxHash:    r.musdTxHash,
        tradeAccountId: r.tradeAccountId, // 用户交易账户 ID
        userId:         r.tradeAccountId, // 当前系统没有独立 userId，显式返回同值别名
        fromAddress:   realFrom ?? managerAddress,       // 真实链上发起方；关联不到才退回 MUSD 管理钱包
        toAddress:     chargeAddr ?? chainDep?.toAddress ?? r.musdAddress, // 用户真实充值地址；解析不到再退 chain_deposits/MUSD 钱包
        amount:        parseFloat(r.amount ?? '0').toFixed(4),
        coinKey:       r.coinKey,
        chainNetwork:  r.chainNetwork,
        chainId:       chainNetworkToChainId(r.chainNetwork ?? chainNetwork),
        tokenId:       r.coinKey,
        token:         pendingCreditTokenSymbol(r.coinKey),
        status:        r.status,
        musdIssued:    r.musdIssued,     // 0=累计中（前端应禁用「手动上账」）
        uiStatus:      accumulating ? '累计中（未达最低入金额）' : (statusLabel[r.status] ?? r.status),
        createdAt:     toMs(r.createdAt),
        confirmedAt:   toMs(r.confirmedAt),
      };
    };

    const records = rows.map(toRecord);
    // 刚上账的行单独一组返回（不混入 records，不影响现有前端分页/按钮逻辑），
    // 供前端展示"总额里包含但已在两次请求间完成上账"的部分。
    const recentlyCredited = creditedRows.map(r => ({
      ...toRecord(r),
      uiStatus:   '已上账',
      notifiedAt: toMs(r.notifiedAt),
    }));

    return c.json({
      success: true,
      data: {
        records, total, current, pageSize, pages: Math.ceil(total / pageSize),
        // 本次请求时点的分组最新汇总——外层列表行是上一次快照，展开详情时用它同步，
        // 消除"列表总额与明细对不上"的瞬时错位（见 recentCutoff 处注释）。
        summary: {
          pendingAmount: parseFloat(countRow?.pendingAmount ?? '0').toFixed(4),
          orderCount:    total,
        },
        recentlyCredited,
      },
    });
  } catch (err: any) {
    console.error('[pendingCredit/detail] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /musd/manual-credit
 * 待上账明细「手动上账」按钮 —— POST /api/musd/manual-credit 的 paymentApi 别名。
 * 后台前端 base 前缀为 /api/trade-payment/paymentApi（生产网关也只转发该前缀），故在此挂同款路由；
 * 底层同一条发币上账闭环（services/manual-credit.ts），幂等口径见 musd-routes.ts 同名接口注释。
 * Body: { tradeAccountId, amount (6位微单位), refTxHash, tokenId?=SOL_USDC, chainId?=SOL, note?, dryRun? }
 */
tradePaymentRoutes.post('/musd/manual-credit', async (c) => {
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, code: 400, msg: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount, refTxHash } = body;
  const tokenId = body.tokenId || 'SOL_USDC';
  const chainId = body.chainId || 'SOL';
  const note = body.note || 'manual-credit remediation';

  const r = await manualCreditMusd(c.env, { tradeAccountId, amount, refTxHash, tokenId, chainId, note, dryRun: body.dryRun === true });
  if (r.ok) {
    return c.json({
      success: true,
      alreadyDone: r.alreadyDone,
      dryRun: r.dryRun === true,
      data: r.dryRun ? r.preview : { tradeAccountId, amount, tokenId, chainId, musdTxHash: r.musdTxHash, signer: r.signer, depositId: r.depositId, refTxHash },
    });
  }
  return c.json({ success: false, code: r.status, msg: r.error, error: r.error, musdTxHash: r.musdTxHash, hint: r.hint }, r.status as any);
});

export default tradePaymentRoutes;
