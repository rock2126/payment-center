/**
 * 统一资金流水 API
 *
 * 提供用户维度的入金/出金/Swap/Bridge 历史查询接口
 * GET /api/fund-flow/history     — 分页流水列表（支持 eventType / token / chain / time 过滤）
 * GET /api/fund-flow/summary     — 余额汇总（available + frozen）
 * GET /api/fund-flow/deposit/:depositId   — 入金订单详情
 * GET /api/fund-flow/withdrawal/:withdrawId — 出金订单详情
 * GET /api/fund-flow/withdraw-estimate    — 出金手续费预估
 * GET /api/fund-flow/deposit-estimate     — 入金网络费预估（动态，Solana RPC）
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, sql, inArray } from 'drizzle-orm';
import type { Env } from '../index';
import { getLedgerHistory, getAvailableBalance } from '../services/ledger';
import { getSolPriceUsd } from '../utils/sol-price';
import { getEvmNativePriceUsd } from '../utils/evm-price';
import { getTrxPriceUsd } from '../utils/trx-price';
import {
  userBalances,
  chainDeposits,
  ledgerEvents,
  withdrawals,
  bridgeOrders,
  swapOrders,
  type DepositStatus,
} from '../database/privy-schema';
import { markWalletsHotForUser } from './deposit-monitor';
import { isInternalServiceCall, assertOwnsTradeAccount, resolveOwnedTradeAccountId } from '../utils/wallet-ownership';
import { logAdminAudit } from '../utils/admin-auth';

const fundFlowRoutes = new Hono<{
  Bindings: Env;
  Variables: {
    /** 'service' = Java 交易服务/运营后台内部调用；'user' = 已验签的 Privy 用户；'optional' = 可选模式（仅 test/dev 开关开启）下无 token 的请求 */
    authMode: 'service' | 'user' | 'optional';
    /** authMode === 'user' 时为 Privy token 里的 userId */
    privyUserId?: string;
  };
}>();

// ── 🔒 路由级鉴权（必须在所有 route handler 之前声明）─────────────────────────────
//
// Hono 忽略注册在 route 之后的中间件，所以这段必须留在所有 fundFlowRoutes.get 之前。
//
// 修复前：index.ts 挂载点无中间件 + 本文件无任何 token 校验 = 任何人都能读任意用户的财务数据：
//   GET /api/fund-flow/summary?userId=<任意用户>            → 该用户全部币种可用/冻结余额
//   GET /api/fund-flow/history?accountId=<任意账户>         → 该账户完整资金流水（金额/对手地址/txHash）
//   GET /api/fund-flow/deposit/:depositId                   → 任意入金订单详情
//   GET /api/fund-flow/withdrawal/:withdrawId               → 任意出金订单详情
// userId / accountId 是可枚举的数字型交易账户 ID，等于全量客户财务数据 + PII 敞口。
//
// 两条通道（管理后台与 Java 服务也要调这些接口，所以不能只认 Privy token）：
//   · 用户通道：Privy access token → 账户从 token 推导，请求里的 id 必须属于本人，否则拒绝
//   · 服务通道：TRADE_SERVICE_API_KEY / ADMIN_API_KEY / INTERNAL_API_KEY → 按传入 id 查（可信调用方），
//     并额外落一条 logAdminAudit，便于事后追「谁用哪把 key 查了谁的账」
//
// 用 isInternalServiceCall 而不是直接 verifyServiceKey：前端带的是 Privy JWT，
// 把 JWT 喂给 verifyServiceKey 会产生 admin-audit deny → Lark 告警刷屏。
//
// 例外：/withdraw-estimate 与 /deposit-estimate 是纯手续费预估，入参只有金额/链/币种，
// 不含任何用户身份、也不读任何用户数据，保持匿名可用（前端未登录也要显示费率）。
const PUBLIC_ESTIMATE_PATHS = ['/withdraw-estimate', '/deposit-estimate'];

export function resolvePrivyAccessToken(
  authorization: string | undefined,
  privyToken: string | undefined,
): string | undefined {
  const bearerMatch = authorization?.match(/^Bearer\s+(.+)$/i);
  return bearerMatch?.[1] || privyToken || undefined;
}

fundFlowRoutes.use('*', async (c, next) => {
  // 纯预估端点：不含用户身份、不读用户数据，保持公开
  if (PUBLIC_ESTIMATE_PATHS.some((p) => c.req.path.endsWith(p))) {
    return next();
  }

  if (await isInternalServiceCall(c)) {
    c.set('authMode', 'service');
    await logAdminAudit(
      {
        method: c.req.method,
        path: `${c.req.path}${c.req.url.includes('?') ? `?${c.req.url.split('?')[1]}` : ''}`,
        ip: c.req.header('CF-Connecting-IP'),
        db: c.env.D1_SAFEHERON_DATABASE,
      },
      c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, ''),
      'allow',
    );
    return next();
  }

  const accessToken = resolvePrivyAccessToken(
    c.req.header('Authorization'),
    c.req.header('privy-token'),
  );
  if (accessToken) {
    try {
      const { PrivyClient } = await import('@privy-io/server-auth');
      const privy = new PrivyClient(c.env.PRIVY_APP_ID || '', c.env.PRIVY_APP_SECRET || '');
      const claims = await privy.verifyAuthToken(accessToken);
      if (claims?.userId) {
        c.set('authMode', 'user');
        c.set('privyUserId', claims.userId);
        return next();
      }
    } catch {
      // 落到下面的 401，不泄漏具体原因
    }
    // token 验签失败 → 即使是可选模式也拒绝（坏凭证 ≠ 无凭证，不能降级放行）
    return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
  }

  // 无 token：可选模式（仅 test/dev 显式开 FUND_FLOW_AUTH_OPTIONAL=true）放行到路由层，
  // 由路由强制要求显式 accountId；未开开关（生产）保持强制 401。
  if (String(c.env.FUND_FLOW_AUTH_OPTIONAL ?? '').trim().toLowerCase() === 'true') {
    c.set('authMode', 'optional');
    return next();
  }

  return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
});

/**
 * 把请求里的账户 ID 收敛成「调用者有权访问的账户 ID」。
 *
 * · service 调用：按传入值返回（可信内部调用方，已在中间件里落审计日志）
 * · user 调用：
 *     - 没传 id → 从 token 推导（derive），不再要求前端自报账户
 *     - 传了 id → 必须属于本人（assertOwnsTradeAccount，fail-closed）
 * 返回 { error: Response } 时调用方必须直接 return 该 Response。
 */
async function resolveCallerAccountId(
  c: any,
  requestedId: string | undefined,
): Promise<{ accountId: string } | { error: Response }> {
  if (c.get('authMode') === 'service' || c.get('authMode') === 'optional') {
    if (!requestedId) {
      return { error: c.json({ success: false, code: 400, msg: '内部服务调用必须显式传账户 ID' }, 400) };
    }
    // optional 模式与 service 同权（按传入 id 查）——仅 test/dev 开关开启时生效，
    // 且强制要求显式 accountId，避免无凭证枚举遍历他人账户。
    return { accountId: requestedId };
  }

  const privyUserId = (c.get('privyUserId') as string | undefined) ?? '';

  if (!requestedId) {
    // 从 token 推导：tradeAccountId 跨链共用同一个值，任一链前缀解析到即可
    for (const prefix of ['solana', 'evm', 'tron'] as const) {
      const owned = await resolveOwnedTradeAccountId(c.env, privyUserId, prefix);
      if (owned) return { accountId: owned };
    }
    return { error: c.json({ success: false, code: 403, msg: '未查询到当前登录用户的账户绑定关系' }, 403) };
  }

  const owns = await assertOwnsTradeAccount(c.env, privyUserId, requestedId, 'solana');
  if (!owns.ok) {
    return { error: c.json({ success: false, code: owns.status, msg: owns.msg }, owns.status) };
  }
  return { accountId: requestedId };
}

/**
 * 校验某条订单记录（入金/出金）属于调用者。
 * service 调用放行；user 调用要求记录的 userId / tradeAccountId 之一属于本人。
 * 记录上没有任何归属字段 → 拒绝（fail-closed）。
 */
async function assertOwnsOrderRow(
  c: any,
  row: { userId?: string | null; tradeAccountId?: string | null },
): Promise<Response | null> {
  if (c.get('authMode') === 'service' || c.get('authMode') === 'optional') return null;

  const privyUserId = (c.get('privyUserId') as string | undefined) ?? '';
  const candidates = [row.tradeAccountId, row.userId].filter(Boolean) as string[];
  if (candidates.length === 0) {
    return c.json({ success: false, code: 403, msg: '无权查看该订单' }, 403);
  }
  for (const candidate of candidates) {
    const owns = await assertOwnsTradeAccount(c.env, privyUserId, candidate, 'solana');
    if (owns.ok) return null;
  }
  // 统一按 404 回，避免变成「订单是否存在 / 属于谁」的探测器
  return c.json({ success: false, code: 404, msg: 'Not found' }, 404);
}

// ----------------------------------------------------------------
// Helpers: UI status & timeline for chainDeposits
// ----------------------------------------------------------------
// 状态机四态（pending/confirming/completed/failed）的 UI 映射。
function computeDepositUiStatus(status: string): { uiStatus: string; uiStatusLabel: string } {
  const map: Record<DepositStatus, { uiStatus: string; uiStatusLabel: string }> = {
    pending:    { uiStatus: 'pending',    uiStatusLabel: '待处理' },
    confirming: { uiStatus: 'confirming', uiStatusLabel: '确认中' },
    completed:  { uiStatus: 'completed',  uiStatusLabel: '到账成功' },
    failed:     { uiStatus: 'failed',     uiStatusLabel: '存款失败' },
  };
  return map[status as DepositStatus] ?? { uiStatus: status, uiStatusLabel: status };
}

function buildDepositTimeline(uiStatus: string) {
  const steps = [
    { step: 'initiated',  label: '发起存款' },
    { step: 'confirming', label: '网络确认中' },
    { step: 'completed',  label: '存款到账' },
  ];
  const order: Record<string, number> = { pending: 1, confirming: 2, completed: 3 };
  const current = order[uiStatus] ?? 1;
  if (uiStatus === 'failed') {
    return [...steps.map(s => ({ ...s, completed: false, active: false })),
            { step: 'failed', label: '存款失败', completed: false, active: true }];
  }
  return steps.map((s, i) => ({
    ...s,
    completed: i + 1 < current,
    active: i + 1 === current,
  }));
}

function getTransactionExplorerUrl(chain: string | null | undefined, txHash: string | null | undefined): string | null {
  if (!chain || !txHash) return null;
  const explorerByChain: Record<string, string> = {
    SOL: 'https://solscan.io/tx/',
    SOLANA: 'https://solscan.io/tx/',
    ETH: 'https://etherscan.io/tx/',
    ETHEREUM: 'https://etherscan.io/tx/',
    TRON: 'https://tronscan.org/#/transaction/',
  };
  const baseUrl = explorerByChain[chain.toUpperCase()];
  return baseUrl ? `${baseUrl}${txHash}` : null;
}

const CHAIN_DISPLAY: Record<string, string> = {
  SOL: 'solana',
  SOLANA: 'solana',
  ETH: 'ethereum',
  ETHEREUM: 'ethereum',
  TRON: 'tron',
  TRX: 'tron',
};

function displayChain(chain: string | null | undefined): string | null {
  if (!chain) return null;
  return CHAIN_DISPLAY[chain.toUpperCase()] ?? chain.toLowerCase();
}

function displayToken(token: string | null | undefined): string | null {
  return token ? token.replace(/^[A-Z]+_/, '') : null;
}

type DepositPresentationInput = {
  ledgerChain: string | null | undefined;
  ledgerToken: string | null | undefined;
  detected?: {
    chain: string | null;
    token: string | null;
    metadata: string | null;
  };
  deposit?: {
    chainId: string;
    tokenId: string;
    toAddress: string;
    transactionId: string | null;
    sourceChainNetwork: string | null;
    sourceContractAddress: string | null;
  };
};

export function resolveDepositPresentation(input: DepositPresentationInput) {
  const { detected, deposit } = input;
  let detectedAddress: string | null = null;
  if (detected?.metadata) {
    try {
      const metadata = JSON.parse(detected.metadata) as { address?: unknown };
      if (typeof metadata.address === 'string') detectedAddress = metadata.address;
    } catch { /* malformed historical metadata falls back to the stored address */ }
  }

  const sourceChain = displayChain(
    detected?.chain ?? deposit?.sourceChainNetwork ?? input.ledgerChain,
  );
  const sourceToken = displayToken(detected?.token ?? input.ledgerToken);

  return {
    chain: sourceChain,
    token: sourceToken,
    depositToAddress: detectedAddress ?? deposit?.toAddress ?? null,
    depositExplorerUrl: getTransactionExplorerUrl(sourceChain, deposit?.transactionId),
    depositSourceChain: sourceChain,
    depositSourceToken: sourceToken,
    depositSourceContractAddress: deposit?.sourceContractAddress ?? null,
    settlementChain: displayChain(deposit?.chainId),
    settlementToken: displayToken(deposit?.tokenId),
    settlementToAddress: deposit?.toAddress ?? null,
  };
}

// ----------------------------------------------------------------
// Helpers: UI status & timeline for withdrawals
// ----------------------------------------------------------------
type BridgeRow = { status: string } | null | undefined;
type SwapRow   = { status: string } | null | undefined;

function computeWithdrawUiStatus(
  status: string,
  bridge: BridgeRow,
  swap: SwapRow,
): { uiStatus: string; uiStatusLabel: string } {
  if (status === 'failed')    return { uiStatus: 'failed',    uiStatusLabel: '取现失败' };
  if (status === 'completed') return { uiStatus: 'completed', uiStatusLabel: '取现到账' };

  if (swap && ['pending_signature', 'signed', 'submitted'].includes(swap.status)) {
    return { uiStatus: 'swapping', uiStatusLabel: 'Swap中' };
  }
  if (bridge && bridge.status !== 'failed' && bridge.status !== 'fulfilled') {
    return { uiStatus: 'bridging', uiStatusLabel: '跨链兑换中' };
  }
  if (status === 'submitted')  return { uiStatus: 'confirming', uiStatusLabel: '待网络确认' };
  if (status === 'processing') return { uiStatus: 'processing', uiStatusLabel: '系统处理中' };
  return { uiStatus: 'pending', uiStatusLabel: '发起取现' };
}

function buildWithdrawTimeline(uiStatus: string, hasBridgeStep: boolean) {
  const base: { step: string; label: string; order: number }[] = [
    { step: 'initiated',  label: '发起取现', order: 1 },
    { step: 'processing', label: '系统处理', order: 2 },
  ];
  let nextOrder = 3;
  if (hasBridgeStep) {
    base.push({ step: 'bridging', label: '跨链兑换', order: nextOrder++ });
  }
  if (uiStatus === 'swapping') {
    base.push({ step: 'swapping', label: 'Swap中', order: nextOrder++ });
  }
  base.push({ step: 'confirming', label: '网络确认中', order: nextOrder++ });
  base.push({ step: 'completed',  label: '取现到账',   order: nextOrder });

  const statusOrder: Record<string, number> = {
    pending: 1, processing: 2, swapping: 3, bridging: 3,
    confirming: nextOrder - 1, completed: nextOrder,
  };
  const current = statusOrder[uiStatus] ?? 1;

  if (uiStatus === 'failed') {
    return [...base.slice(0, -1).map(s => ({ step: s.step, label: s.label, completed: false, active: false })),
            { step: 'failed', label: '取现失败', completed: false, active: true }];
  }
  return base.map(s => ({
    step: s.step,
    label: s.label,
    completed: s.order < current,
    active: s.order === current,
  }));
}

// ----------------------------------------------------------------
// GET /api/fund-flow/history
// 查询资金流水（统一出入金记录）
// Query params:
//   accountId required（交易账户 ID，如 "544459612"）
//   limit     default 50
//   offset    default 0
//   eventType comma-separated, e.g. deposit_completed,withdrawal_completed
//   token     e.g. USDC
//   chain     e.g. SOL, ETH
//   startTime ms timestamp
//   endTime   ms timestamp
// ----------------------------------------------------------------
fundFlowRoutes.get('/history', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  // 🔒 账户从鉴权上下文推导：用户通道下 accountId 可省略（由 token 推导），
  //    传了就必须属于本人；服务通道按传入值查。所有后续查询都以此为唯一作用域。
  const resolved = await resolveCallerAccountId(c, c.req.query('accountId'));
  if ('error' in resolved) return resolved.error;
  const userId = resolved.accountId;

  const limit = Math.min(parseInt(c.req.query('limit') ?? '50'), 200);
  const offset = parseInt(c.req.query('offset') ?? '0');
  const eventTypeRaw = c.req.query('eventType');
  const eventTypes = eventTypeRaw ? eventTypeRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const token = (c.req.query('token') || undefined)?.toUpperCase();
  const chainRaw = c.req.query('chain') || undefined;
  const CHAIN_NORM: Record<string, string> = { SOLANA: 'SOL', SOL: 'SOL', ETHEREUM: 'ETH', ETH: 'ETH', TRON: 'TRON', TRX: 'TRON' };
  const chain = chainRaw ? (CHAIN_NORM[chainRaw.toUpperCase()] ?? chainRaw.toUpperCase()) : undefined;

  // startTime / endTime 支持两种格式：
  //   1. "YYYY-MM-DD HH:MM:SS" 或 "YYYY-MM-DD"（推荐）
  //   2. 毫秒时间戳（向后兼容）
  function parseTimeParam(raw: string | undefined): number | undefined {
    if (!raw) return undefined;
    // 毫秒时间戳：纯数字且长度 >= 10
    if (/^\d{10,}$/.test(raw)) return parseInt(raw);
    // YYYY-MM-DD HH:MM:SS 或 YYYY-MM-DD → 转为 ISO 格式再解析（避免跨平台问题）
    const iso = raw.replace(' ', 'T');
    const ms = new Date(iso).getTime();
    if (isNaN(ms)) return undefined;
    return ms;
  }

  const startTime = parseTimeParam(c.req.query('startTime') ?? undefined);
  const endTime   = parseTimeParam(c.req.query('endTime')   ?? undefined);

  try {
    const depositSourceIds = chain || token
      ? (await db.select({ depositId: ledgerEvents.depositId })
          .from(ledgerEvents)
          .where(and(
            eq(ledgerEvents.userId, userId),
            eq(ledgerEvents.eventType, 'deposit_detected'),
            chain ? eq(ledgerEvents.chain, chain) : undefined,
            token ? eq(ledgerEvents.token, token) : undefined,
          )))
          .map(row => row.depositId)
          .filter((depositId): depositId is string => Boolean(depositId))
      : undefined;

    const { records, total } = await getLedgerHistory({
      userId, limit, offset, eventTypes, token, chain, startTime, endTime, depositSourceIds, db,
    });

    // ── 补充关联订单字段（转入/转出地址、外部单号、状态）──
    const depositIds = [...new Set(records.map(r => r.depositId).filter(Boolean) as string[])];
    const withdrawalIds = [...new Set(records.map(r => r.withdrawalId).filter(Boolean) as string[])];

    const [depositRows, withdrawalRows] = await Promise.all([
      depositIds.length > 0
        ? db.select({
            depositId: chainDeposits.depositId,
            fromAddress: chainDeposits.fromAddress,
            toAddress: chainDeposits.toAddress,
            transactionId: chainDeposits.transactionId,
            status: chainDeposits.status,
            confirmations: chainDeposits.confirmations,
            requiredConfirmations: chainDeposits.requiredConfirmations,
            chainId: chainDeposits.chainId,
            tokenId: chainDeposits.tokenId,
            sourceChainNetwork: chainDeposits.sourceChainNetwork,
            sourceContractAddress: chainDeposits.sourceContractAddress,
          }).from(chainDeposits).where(inArray(chainDeposits.depositId, depositIds))
        : Promise.resolve([]),
      withdrawalIds.length > 0
        ? db.select({
            withdrawId: withdrawals.withdrawId,
            fromAddress: withdrawals.fromAddress,
            toAddress: withdrawals.toAddress,
            transactionId: withdrawals.transactionId,
            status: withdrawals.status,
          }).from(withdrawals).where(inArray(withdrawals.withdrawId, withdrawalIds))
        : Promise.resolve([]),
    ]);

    const depositMap = new Map(depositRows.map(d => [d.depositId, d]));
    const withdrawalMap = new Map(withdrawalRows.map(w => [w.withdrawId, w]));
    const detectedRows = depositIds.length > 0
      ? await db.select({
          depositId: ledgerEvents.depositId,
          chain: ledgerEvents.chain,
          token: ledgerEvents.token,
          metadata: ledgerEvents.metadata,
        }).from(ledgerEvents).where(and(
          inArray(ledgerEvents.depositId, depositIds),
          eq(ledgerEvents.eventType, 'deposit_detected'),
        ))
      : [];
    const detectedMap = new Map(detectedRows.map(d => [d.depositId, d]));

    const enriched = records.map(r => {
      const dep = r.depositId ? depositMap.get(r.depositId) : undefined;
      const wit = r.withdrawalId ? withdrawalMap.get(r.withdrawalId) : undefined;
      // Parse metadata for balance fallback (existing rows pre-fix won't have dedicated columns)
      let meta: Record<string, unknown> = {};
      if (r.metadata && typeof r.metadata === 'string') {
        try { meta = JSON.parse(r.metadata); } catch { /* ignore */ }
      }
      const balanceBefore = (r as any).balanceBefore ?? meta.balanceBefore ?? null;
      const balanceAfter  = (r as any).balanceAfter  ?? meta.balanceAfter  ?? null;
      const depositPresentation = dep
        ? resolveDepositPresentation({
            ledgerChain: r.chain,
            ledgerToken: r.token,
            detected: r.depositId ? detectedMap.get(r.depositId) : undefined,
            deposit: dep,
          })
        : null;
      const chain = depositPresentation?.chain ?? displayChain(r.chain);
      const token = depositPresentation?.token ?? displayToken(r.token);

      // ── depositStatus / depositConfirmations：事件时刻的状态快照 ─────────
      // 背景：`chain_deposits.status` 是订单的「当前状态」，直接把当前状态挂到每条
      // 历史 Ledger 事件上会违反直觉 —— 一笔已完成入金的 deposit_detected 事件也会
      // 显示 completed。这里按事件类型推导「事件发生时订单处于什么状态」：
      //   deposit_detected   → pending     （刚检测到，确认数 0）
      //   deposit_confirming → confirming  （≥1 且 < 阈值）
      //   deposit_completed  → completed
      //   deposit_failed     → failed
      //   其他事件（balance_updated / trading_enabled / 桥接/兑换中间态）→ 回退用订单当前状态
      const eventTimeDepositStatus: DepositStatus | null = dep
        ? (r.eventType === 'deposit_detected'   ? 'pending'
          : r.eventType === 'deposit_confirming' ? 'confirming'
          : r.eventType === 'deposit_completed'  ? 'completed'
          : r.eventType === 'deposit_failed'     ? 'failed'
          : (dep.status as DepositStatus) ?? null)
        : null;
      // 确认数快照：confirming 事件的 metadata 记了当时的 confirmations；detected 是 0；
      // 其余事件用订单当前确认数（无历史快照可回放）。
      const eventTimeConfirmations =
        r.eventType === 'deposit_detected' ? 0
        : r.eventType === 'deposit_confirming' ? (typeof meta.confirmations === 'number' ? meta.confirmations : dep?.confirmations ?? 0)
        : dep?.confirmations ?? 0;

      // Convert microunits → human-readable (6 decimals for USDC/USDT)
      const STABLECOIN_TOKENS = ['SOL_USDC', 'SOL_USDT', 'ETH_USDC', 'ETH_USDT', 'TRON_USDT', 'TRON_USDC', 'USDC', 'USDT'];
      const decimals = r.token && STABLECOIN_TOKENS.includes(r.token) ? 6 : null;
      const toDisplay = (raw: string | null | undefined): string | null => {
        if (!raw || decimals === null) return null;
        return (Number(raw) / Math.pow(10, decimals)).toFixed(decimals);
      };
      const amountDisplay = toDisplay(r.amount) ?? r.amount;
      return {
        ...r,
        chain,
        token,
        amount:        amountDisplay,
        amountDisplay: amountDisplay,
        balanceBefore: toDisplay(balanceBefore) ?? balanceBefore,
        balanceAfter:  toDisplay(balanceAfter)  ?? balanceAfter,
        // 入金补充字段
        depositFromAddress:    dep?.fromAddress    ?? null,
        depositToAddress:      depositPresentation?.depositToAddress ?? null,
        depositTransactionId:  dep?.transactionId  ?? null,
        depositStatus:         eventTimeDepositStatus,
        depositConfirmations:  eventTimeConfirmations,
        depositRequiredConfirmations: dep?.requiredConfirmations ?? null,
        depositExplorerUrl: depositPresentation?.depositExplorerUrl ?? null,
        depositSourceChain: depositPresentation?.depositSourceChain ?? null,
        depositSourceToken: depositPresentation?.depositSourceToken ?? null,
        depositSourceContractAddress: depositPresentation?.depositSourceContractAddress ?? null,
        settlementChain: depositPresentation?.settlementChain ?? null,
        settlementToken: depositPresentation?.settlementToken ?? null,
        settlementToAddress: depositPresentation?.settlementToAddress ?? null,
        depositFailureMessage: dep?.status === 'failed' ? '交易未在链上确认，请核实转账状态' : null,
        // 出金补充字段 — fallback to metadata / txHash for backfill records without a withdrawals row
        withdrawalFromAddress:   wit?.fromAddress   ?? null,
        withdrawalToAddress:     wit?.toAddress     ?? (meta.toAddress as string | undefined) ?? null,
        withdrawalTransactionId: wit?.transactionId ?? (r as any).txHash ?? null,
        withdrawalStatus:        wit?.status        ?? (r.eventType === 'withdrawal_completed' ? 'completed' : null),
      };
    });

    // 查流水 = App 活跃信号，标记为热钱包
    c.executionCtx?.waitUntil(
      markWalletsHotForUser(c.env, userId).catch(err =>
        console.error('[fund-flow/history] markWalletsHotForUser failed:', err))
    );

    return c.json({
      success: true,
      code: 200,
      msg: 'ok',
      data: {
        data: enriched,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + limit < total,
        },
      },
    });
  } catch (err: any) {
    console.error('[fund-flow/history] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /api/fund-flow/summary
// 余额汇总（按 userId，可选 tradeAccountId）
// ----------------------------------------------------------------
fundFlowRoutes.get('/summary', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  // 🔒 余额只能查自己的：userId 从 token 推导（可省略），传了就必须属于本人；
  //    服务通道按传入值查。
  const resolved = await resolveCallerAccountId(c, c.req.query('userId'));
  if ('error' in resolved) return resolved.error;
  const userId = resolved.accountId;

  // tradeAccountId 只是同一 userId 下的子账户过滤条件；用户通道下若显式传入，
  // 同样要求它属于本人，避免拿别人的子账户 ID 拼查询。
  const tradeAccountId = c.req.query('tradeAccountId') || undefined;
  if (tradeAccountId && c.get('authMode') === 'user') {
    const ownsSub = await resolveCallerAccountId(c, tradeAccountId);
    if ('error' in ownsSub) return ownsSub.error;
  }

  try {
    // If tradeAccountId is specified, further filter
    const rows = await db
      .select()
      .from(userBalances)
      .where(
        tradeAccountId
          ? and(eq(userBalances.userId, userId), eq(userBalances.tradeAccountId, tradeAccountId))
          : eq(userBalances.userId, userId)
      );

    // Aggregate totals
    const summary: Record<string, { available: string; frozen: string; total: string }> = {};
    for (const row of rows) {
      const key = `${row.tokenId}@${row.chainId}`;
      const avail = parseFloat(row.balance ?? '0');
      const frozen = parseFloat(row.frozenBalance ?? '0');
      if (!summary[key]) {
        summary[key] = { available: '0', frozen: '0', total: '0' };
      }
      summary[key].available = (parseFloat(summary[key].available) + avail).toString();
      summary[key].frozen = (parseFloat(summary[key].frozen) + frozen).toString();
      summary[key].total = (parseFloat(summary[key].available) + parseFloat(summary[key].frozen)).toString();
    }

    // 查余额汇总 = App 活跃信号，标记为热钱包
    c.executionCtx?.waitUntil(
      markWalletsHotForUser(c.env, tradeAccountId || userId).catch(err =>
        console.error('[fund-flow/summary] markWalletsHotForUser failed:', err))
    );

    return c.json({
      success: true,
      data: {
        userId,
        tradeAccountId: tradeAccountId ?? null,
        balances: rows,
        summary,
      },
    });
  } catch (err: any) {
    console.error('[fund-flow/summary] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /api/fund-flow/deposit/:depositId
// 入金订单详情（含 uiStatus / timeline / networkFee 说明）
// ----------------------------------------------------------------
fundFlowRoutes.get('/deposit/:depositId', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const { depositId } = c.req.param();

  try {
    const [row] = await db
      .select()
      .from(chainDeposits)
      .where(eq(chainDeposits.depositId, depositId))
      .limit(1);

    if (!row) {
      return c.json({ error: 'Deposit not found' }, 404);
    }

    // 🔒 depositId 可枚举；登录用户只能看自己的入金单（不属于本人一律按 404 回）。
    const denied = await assertOwnsOrderRow(c, row);
    if (denied) return denied;

    const { uiStatus, uiStatusLabel } = computeDepositUiStatus(row.status);
    const timeline = buildDepositTimeline(uiStatus);

    return c.json({
      success: true,
      data: {
        ...row,
        type: 'deposit',
        uiStatus,
        uiStatusLabel,
        timeline,
        explorerUrl: getTransactionExplorerUrl(row.sourceChainNetwork ?? row.chainId, row.txHash ?? row.transactionId),
        failureMessage: row.status === 'failed' ? '交易未在链上确认，请核实转账状态' : null,
        // 平台无法追踪用户链上 gas，返回 null
        networkFee: null,
        networkFeeToken: null,
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /api/fund-flow/withdrawal/:withdrawId
// 出金订单详情（含 uiStatus / timeline / bridge & swap 关联订单）
// ----------------------------------------------------------------
fundFlowRoutes.get('/withdrawal/:withdrawId', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const { withdrawId } = c.req.param();

  try {
    // 1. Fetch withdrawal row
    const [row] = await db
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.withdrawId, withdrawId))
      .limit(1);

    if (!row) {
      return c.json({ error: 'Withdrawal not found' }, 404);
    }

    // 🔒 withdrawId 可枚举；登录用户只能看自己的出金单（不属于本人一律按 404 回）。
    const denied = await assertOwnsOrderRow(c, row);
    if (denied) return denied;

    // 2. Parallel: look up related bridge order and swap order
    const [bridgeRows, swapRows] = await Promise.all([
      db.select()
        .from(bridgeOrders)
        .where(eq(bridgeOrders.coboWithdrawalId, withdrawId))
        .orderBy(sql`created_at DESC`)
        .limit(1),
      db.select()
        .from(swapOrders)
        .where(eq(swapOrders.withdrawalId, withdrawId))
        .orderBy(sql`created_at DESC`)
        .limit(1),
    ]);

    const bridge = bridgeRows[0] ?? null;
    const swap   = swapRows[0]   ?? null;

    // 3. Compute UI display status
    const { uiStatus, uiStatusLabel } = computeWithdrawUiStatus(row.status, bridge, swap);

    // 4. Build timeline (bridge step only when a bridge order exists)
    const timeline = buildWithdrawTimeline(uiStatus, bridge !== null);

    return c.json({
      success: true,
      data: {
        ...row,
        type: 'withdrawal',
        uiStatus,
        uiStatusLabel,
        timeline,
        // Gas fee alias (DB stores as `fee`, UI expects `networkFee`)
        networkFee: row.fee ?? null,
        networkFeeToken: row.chainId ?? null,
        // Related orders (null when not applicable)
        bridgeOrder: bridge
          ? {
              orderId: bridge.orderId,
              status: bridge.status,
              sourceChain: bridge.sourceChain,
              sourceToken: bridge.sourceToken,
              destinationChain: bridge.destinationChain,
              destinationToken: bridge.destinationToken,
              expectedAmount: bridge.expectedAmount,
              actualAmount: bridge.actualAmount,
              txHash: bridge.txHash,
              fulfillTxHash: bridge.fulfillTxHash,
            }
          : null,
        swapOrder: swap
          ? {
              orderId: swap.orderId,
              status: swap.status,
              sourceToken: swap.sourceToken,
              destinationToken: swap.destinationToken,
              expectedAmount: swap.expectedAmount,
              actualAmount: swap.actualAmount,
              txHash: swap.txHash,
              swapTool: swap.swapTool,
            }
          : null,
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ── EVM 出金网络费：实时查 Ankr RPC gas price + 实时币价，而不是写死的估算值 ──────
// 写死的表在 gas 长期低位/币价波动时会严重失真（曾经 ETH 档写死 $5，实际 <$0.02）。
type EvmChain = 'ETH' | 'BSC' | 'ARB' | 'BASE';
const EVM_ANKR_CHAIN: Record<EvmChain, string> = { ETH: 'eth', BSC: 'bsc', ARB: 'arbitrum', BASE: 'base' };
const EVM_NATIVE_TOKEN: Record<EvmChain, 'ETH' | 'BNB'> = { ETH: 'ETH', ARB: 'ETH', BASE: 'ETH', BSC: 'BNB' };
const EVM_GAS_LIMIT = 80_000; // ERC-20 transfer，与 wallet-sweep.ts 的 ERC20_GAS_LIMIT 对齐
const EVM_ESTIMATED_TIME: Record<EvmChain, string> = { ETH: '~ 30s', BSC: '~ 15s', ARB: '< 5s', BASE: '< 5s' };

// 静态兜底：RPC 或价格接口拿不到数据时用，避免接口报错；仅作最后防线。
// 按 2026-07-02 实测行情校准（非拍脑袋）：ETH baseFee ~0.075-0.1 gwei（区块 52.8% 满，不拥堵）、
// ETH 现价 $1616、BNB gasPrice 0.1 gwei、BNB 现价 $549；下面取 ~3 倍实测值做缓冲，
// 而不是继续用旧表假设的 ETH $2500 + 30 gwei（那套假设已经过时了两三百倍）。
const EVM_FEE_FALLBACK: Record<EvmChain, { networkFee: string; feeToken: string; networkFeeUsdc: string }> = {
  ETH:  { networkFee: '0.00002', feeToken: 'ETH', networkFeeUsdc: '0.03' }, // 80000 gas * 0.3 gwei * $1600
  ARB:  { networkFee: '0.00001', feeToken: 'ETH', networkFeeUsdc: '0.02' }, // L2，通常比 L1 更便宜
  BASE: { networkFee: '0.00001', feeToken: 'ETH', networkFeeUsdc: '0.02' },
  BSC:  { networkFee: '0.00002', feeToken: 'BNB', networkFeeUsdc: '0.01' }, // 80000 gas * 0.3 gwei * $550
};

async function getEvmGasFeeEstimate(
  env: Env,
  chain: EvmChain
): Promise<{ networkFee: string; feeToken: string; estimatedTime: string; networkFeeUsdc: string }> {
  const estimatedTime = EVM_ESTIMATED_TIME[chain];
  const fallback = { ...EVM_FEE_FALLBACK[chain], estimatedTime };

  try {
    if (!env.ANKR_API_KEY) { console.warn('[GasFee] no ANKR_API_KEY, using fallback'); return fallback; }
    const rpcUrl = `https://rpc.ankr.com/${EVM_ANKR_CHAIN[chain]}/${env.ANKR_API_KEY}`;

    const res = await Promise.race([
      fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_gasPrice', params: [] }),
      }).then((r) => r.json() as Promise<any>),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    if (!res?.result) { console.warn('[GasFee] gasPrice RPC failed, using fallback:', JSON.stringify(res)); return fallback; }

    const feeWei = BigInt(res.result) * BigInt(EVM_GAS_LIMIT);
    const feeNative = Number(feeWei) / 1e18;

    const nativeToken = EVM_NATIVE_TOKEN[chain];
    const priceUsd = await getEvmNativePriceUsd(env, nativeToken);
    if (!priceUsd) { console.warn(`[GasFee] ${nativeToken} price fetch failed, using fallback`); return fallback; }

    const feeUsd = feeNative * priceUsd;

    return {
      networkFee: feeNative.toFixed(8),
      feeToken: nativeToken,
      estimatedTime,
      networkFeeUsdc: feeUsd < 0.01 ? feeUsd.toFixed(4) : feeUsd.toFixed(2),
    };
  } catch (err: any) {
    console.error('[GasFee] exception, using fallback:', err?.message ?? err);
    return fallback;
  }
}

// ── TRON 出金网络费：实时查 TronGrid energy 单价 + 实时 TRX 价格 ─────────────────
// TRC-20 transfer 约耗 65,000 energy（与 tron-energy.service.ts 的 TRC20_TRANSFER_ENERGY
// 保持一致——按可能是全新/未初始化地址的保守估计，同类场景那边也是这个值）。
const TRC20_TRANSFER_ENERGY = 65_000;

// 静态兜底：TronGrid 或价格接口拿不到数据时用。按 2026-07-02 实测校准：
// energyFee 100 sun/energy（TronGrid chainparameters）、TRX 现价 $0.316（不是旧表假设的 $0.10）。
const TRON_FEE_FALLBACK = {
  networkFee: '6.5',   // 65000 energy * 100 sun
  feeToken: 'TRX',
  networkFeeUsdc: '2.05', // 6.5 TRX * $0.316
};

async function getTronFeeEstimate(
  env: Env
): Promise<{ networkFee: string; feeToken: string; estimatedTime: string; networkFeeUsdc: string }> {
  const estimatedTime = '~ 60s';
  const fallback = { ...TRON_FEE_FALLBACK, estimatedTime };

  try {
    const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : 'https://api.trongrid.io';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };

    const res = await Promise.race([
      fetch(`${base}/wallet/getchainparameters`, { headers }).then((r) => r.json() as Promise<any>),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    const energyFeeSun = res?.chainParameter?.find((p: any) => p.key === 'getEnergyFee')?.value;
    if (!energyFeeSun) { console.warn('[GasFee] chainparameters failed, using fallback'); return fallback; }

    const feeTrx = (TRC20_TRANSFER_ENERGY * energyFeeSun) / 1_000_000;

    const priceUsd = await getTrxPriceUsd(env);
    if (!priceUsd) { console.warn('[GasFee] TRX price fetch failed, using fallback'); return fallback; }

    const feeUsd = feeTrx * priceUsd;

    return {
      networkFee: feeTrx.toFixed(2),
      feeToken: 'TRX',
      estimatedTime,
      networkFeeUsdc: feeUsd.toFixed(2),
    };
  } catch (err: any) {
    console.error('[GasFee] TRON exception, using fallback:', err?.message ?? err);
    return fallback;
  }
}

// ----------------------------------------------------------------
// GET /api/fund-flow/withdraw-estimate
// 出金手续费预估（直接转账/USDC on Solana）
// Query params: amount (USDC), toAddress, chainId (SOL / ETH / etc.)
// ----------------------------------------------------------------
fundFlowRoutes.get('/withdraw-estimate', async (c) => {
  const amount = c.req.query('amount');
  // 入参大小写不敏感，统一转大写（SOL / ETH / ARB / BASE / TRON / BSC）
  const chainRaw2 = c.req.query('chainId') ?? 'SOL';
  const CHAIN_NORM2: Record<string, string> = {
    SOLANA: 'SOL', SOL: 'SOL', ETHEREUM: 'ETH', ETH: 'ETH', TRON: 'TRON', TRX: 'TRON',
    ARBITRUM: 'ARB', ARB: 'ARB', BASE: 'BASE', BSC: 'BSC', BNB: 'BSC',
  };
  const chainId = CHAIN_NORM2[chainRaw2.toUpperCase()] ?? chainRaw2.toUpperCase();
  // 响应返回给前端的公开链名（小写全称）
  const CHAIN_PUBLIC_ID: Record<string, string> = { SOL: 'solana', ETH: 'ethereum', TRON: 'tron', ARB: 'arbitrum', BASE: 'base', BSC: 'bsc' };
  const chainPublicId = CHAIN_PUBLIC_ID[chainId] ?? chainId.toLowerCase();

  if (!amount) {
    return c.json({ error: 'amount is required' }, 400);
  }

  // SOL 协议费恒定，不需要实时查（0.000005 SOL/签名是网络写死的常量，不受拥堵影响）
  const SOL_FEE = { networkFee: '0.000005', feeToken: 'SOL', estimatedTime: '< 10s', networkFeeUsdc: '0.001' };

  let fee: { networkFee: string; feeToken: string; estimatedTime: string; networkFeeUsdc: string };
  if (chainId in EVM_ANKR_CHAIN) {
    fee = await getEvmGasFeeEstimate(c.env, chainId as EvmChain);
  } else if (chainId === 'TRON') {
    fee = await getTronFeeEstimate(c.env);
  } else if (chainId === 'SOL') {
    fee = SOL_FEE;
  } else {
    fee = { networkFee: '0', feeToken: 'UNKNOWN', estimatedTime: 'unknown', networkFeeUsdc: '0' };
  }

  const amountNum = parseFloat(amount);
  const { SERVICE_FEE_RATE_DISPLAY, calcServiceFee } = await import('../config/payment-limits');
  const { resolveLargeThreshold } = await import('../services/withdrawalApproval');
  const LARGE_WITHDRAWAL_THRESHOLD = resolveLargeThreshold(c.env as any); // USDC，env 可覆盖

  // 平台服务费：0.01%，从出金 USDC 金额中扣除（与实际出金执行口径一致）
  const serviceFee = calcServiceFee(amountNum).toFixed(6);
  const serviceFeeRate = SERVICE_FEE_RATE_DISPLAY;

  // estimatedReceiveAmount: 扣除服务费后的到账金额（Gas 由原生代币支付，不从 USDC 中扣除）
  const estimatedReceiveAmount = (amountNum - parseFloat(serviceFee)).toFixed(2);

  return c.json({
    success: true,
    data: {
      inputAmount: amount,
      chainId: chainPublicId,
      ...fee,
      serviceFeeRate,
      serviceFee,
      estimatedReceiveAmount,
      requiresApproval: amountNum >= LARGE_WITHDRAWAL_THRESHOLD,
      approvalThreshold: LARGE_WITHDRAWAL_THRESHOLD.toString(),
    },
  });
});

// ----------------------------------------------------------------
// GET /deposit-estimate
// 预估直接入金的网络费（Solana 动态查 RPC，ETH/TRON 静态估算）
//
// Query params:
//   chain       — solana | ethereum | tron (default: solana)
//   token       — USDC | USDT (default: USDC)
//   toAddress   — 接收方地址（Solana 可选，用于检测是否需建 ATA）
// ----------------------------------------------------------------
fundFlowRoutes.get('/deposit-estimate', async (c) => {
  const env = c.env;
  const chainRaw = (c.req.query('chain') ?? 'solana').toLowerCase();
  const CHAIN_NORM: Record<string, string> = { solana: 'solana', sol: 'solana', ethereum: 'ethereum', eth: 'ethereum', tron: 'tron', trx: 'tron' };
  const chain = CHAIN_NORM[chainRaw] ?? chainRaw;
  const token = (c.req.query('token') ?? 'USDC').toUpperCase();
  const toAddress = c.req.query('toAddress') ?? null;

  // Validate supported chain+token combos (direct deposit mode)
  const SUPPORTED: Record<string, string[]> = {
    solana:   ['USDC', 'USDT'],
    ethereum: ['USDC', 'USDT'],
    tron:     ['USDT'],
  };
  if (!SUPPORTED[chain]) {
    return c.json({ success: false, error: `Unsupported chain: ${chain}. Supported: solana, ethereum, tron` }, 400);
  }
  if (!SUPPORTED[chain].includes(token)) {
    return c.json({ success: false, error: `${token} not supported on ${chain}. Supported: ${SUPPORTED[chain].join(', ')}` }, 400);
  }

  // ── ETH: 动态查 Ankr RPC gas price + 实时币价；TRON: static fee estimate ──
  if (chain === 'ethereum') {
    const ethFee = await getEvmGasFeeEstimate(env, 'ETH');
    return c.json({
      success: true,
      data: {
        token,
        chain: 'ethereum',
        networkFee: ethFee.networkFee,
        feeToken: ethFee.feeToken,
        feeUsdc: ethFee.networkFeeUsdc,
        estimatedTime: ethFee.estimatedTime,
      },
      code: 200, msg: 'ok',
    });
  }

  if (chain === 'tron') {
    const tronFee = await getTronFeeEstimate(env);
    return c.json({
      success: true,
      data: {
        token,
        chain: 'tron',
        networkFee: tronFee.networkFee,
        feeToken: tronFee.feeToken,
        feeUsdc: tronFee.networkFeeUsdc,
        estimatedTime: tronFee.estimatedTime,
      },
      code: 200, msg: 'ok',
    });
  }

  // ── Solana: dynamic fee from RPC ──────────────────────────────
  const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
  const mint = token === 'USDT' ? USDT_MINT : USDC_MINT;

  const rpcUrl = (env.ANKR_API_KEY ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}` : 'https://api.mainnet-beta.solana.com');

  const solanaRpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json() as Promise<any>;
  };

  try {
    const rentResp = await solanaRpc('getMinimumBalanceForRentExemption', [165]);
    const ataRentLamports: number = rentResp?.result ?? 2_039_280;

    let needsAtaCreation = true;
    if (toAddress) {
      try {
        const ataCheckResp = await solanaRpc('getTokenAccountsByOwner', [
          toAddress,
          { mint },
          { encoding: 'jsonParsed' },
        ]);
        needsAtaCreation = (ataCheckResp?.result?.value ?? []).length === 0;
      } catch {
        needsAtaCreation = true;
      }
    }

    const baseTxFeeLamports = 5_000;
    let priorityFeeLamports = 0;
    try {
      const prioResp = await solanaRpc('getRecentPrioritizationFees', [[]]);
      const fees: { prioritizationFee: number }[] = prioResp?.result ?? [];
      if (fees.length > 0) {
        const sorted = fees.map(f => f.prioritizationFee).sort((a, b) => a - b);
        const microLamportsPerCU = sorted[Math.floor(sorted.length * 0.75)] ?? 0;
        priorityFeeLamports = Math.ceil((microLamportsPerCU * 30_000) / 1_000_000);
      }
    } catch { /* ignore */ }

    const ataCost = needsAtaCreation ? ataRentLamports : 0;
    const totalLamports = ataCost + baseTxFeeLamports + priorityFeeLamports;
    const totalSol = totalLamports / 1e9;

    const solPrice = await getSolPriceUsd(env).catch(() => 0);
    const feeUsdc = solPrice > 0 ? (totalSol * solPrice).toFixed(4) : null;

    return c.json({
      success: true,
      data: {
        token,
        chain: 'solana',
        feeLamports: totalLamports,
        feeSol: totalSol.toFixed(9),
        feeToken: 'SOL',
        feeUsdc,
        solPrice: solPrice > 0 ? solPrice : null,
        breakdown: {
          ataRentLamports: ataCost,
          baseTxFeeLamports,
          priorityFeeLamports,
        },
        needsAtaCreation,
        estimatedTime: '< 30s',
      },
      code: 200, msg: 'ok',
    });
  } catch (err: any) {
    return c.json({ success: false, error: err?.message ?? 'Failed to estimate fee' }, 500);
  }
});

export default fundFlowRoutes;
