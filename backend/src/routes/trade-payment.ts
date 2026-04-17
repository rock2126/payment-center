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
 *   GET  /stats/overview             — 累计入金/出金、时序图、币种分布、通道分布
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
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, like, gte, lte, lt, desc, asc, sql, or, inArray } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import type { Env } from '../index';
import {
  deposits,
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
  type NewChannelConfig,
  type NewChannelTokenConfig,
  type NewDepositFillOrder,
} from '../database/privy-schema';
import {
  listPendingApprovals,
  processApproval,
  getApprovalById,
} from '../services/withdrawalApproval';
import { withdrawalApprovals } from '../database/privy-schema';
import { burnMusdDirect } from '../services/musd';

const tradePaymentRoutes = new Hono<{ Bindings: Env }>();

// ================================================================
// 鉴权中间件：所有管理后台接口均需要 X-API-Key
// ================================================================
tradePaymentRoutes.use('*', async (c, next) => {
  const requiredKey = c.env.ADMIN_API_KEY;
  if (!requiredKey) {
    return c.json({ success: false, code: 503, msg: 'Service unavailable (ADMIN_API_KEY not configured)' }, 503);
  }
  const provided = c.req.header('X-API-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  if (provided !== requiredKey) {
    return c.json({ success: false, code: 401, msg: 'Unauthorized: invalid API key' }, 401);
  }
  return next();
});

function genId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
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
  if (account)    conditions.push(eq(deposits.userId, account));
  if (orderNo)    conditions.push(eq(deposits.depositId, orderNo));
  if (status)     conditions.push(eq(deposits.status, status));
  if (tradeAccId) conditions.push(eq(deposits.tradeAccountId, tradeAccId));
  if (startTime)  conditions.push(gte(deposits.createdAt, new Date(startTime)));
  if (endTime)    conditions.push(lte(deposits.createdAt, new Date(endTime)));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  try {
    const [rows, countRows] = await Promise.all([
      db.select().from(deposits).where(whereClause)
        .orderBy(desc(deposits.createdAt))
        .limit(pageSize).offset(offset),
      db.select({ count: sql<number>`count(*)` }).from(deposits).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    // Map to manager expected shape
    const records = rows.map(r => ({
      orderNo:           r.depositId,
      channelOrderNo:    r.transactionId ?? '',
      channelRevealName: r.chainId,
      status:            mapDepositStatus(r.status),
      channelType:       'direct',            // or derive from metadata
      orderAmount:       r.amount,
      tokenId:           r.tokenId,
      chainId:           r.chainId,
      tradeAccountId:    r.tradeAccountId ?? '',
      userId:            r.userId,
      fromAddress:       r.fromAddress,
      toAddress:         r.toAddress,
      txHash:            r.txHash ?? '',
      createTime:        r.createdAt ? new Date(r.createdAt).getTime() : null,
      completedTime:     r.completedAt ? new Date(r.completedAt).getTime() : null,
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
      .from(deposits)
      .where(eq(deposits.depositId, orderNo))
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
  const pageSize       = Math.min(50, parseInt(c.req.query('pageSize') ?? '20'));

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
    // bridge channels: debridge, rango, rocketx → only deposits that have a bridgeOrder
    // swap channels: jupiter, lifi, orca → only deposits that have a swapOrder
    // privy → direct deposits (no related bridge/swap order, chainId=SOL)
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
    if (orderNo)      conditions.push(eq(deposits.depositId, orderNo));
    if (userId)       conditions.push(eq(deposits.userId, userId));
    if (tradeAccId)   conditions.push(eq(deposits.tradeAccountId, tradeAccId));
    if (fromAddress)  conditions.push(eq(deposits.fromAddress, fromAddress));
    if (fromChain)    conditions.push(eq(deposits.chainId, fromChain));
    if (fromToken)    conditions.push(like(deposits.tokenId, `%${fromToken}%`));
    if (statusFilter) {
      // 'confirmed' is a legacy alias for 'completed' — treat them as the same
      if (statusFilter === 'completed') {
        conditions.push(inArray(deposits.status, ['completed', 'confirmed']));
      } else {
        conditions.push(eq(deposits.status, statusFilter));
      }
    }
    if (startTime)    conditions.push(gte(deposits.createdAt, new Date(startTime)));
    if (endTime)      conditions.push(lte(deposits.createdAt, new Date(endTime)));
    if (requiredDepositIds) {
      // D1 limit: 100 bound variables total; stay well under with slice(0, 50)
      conditions.push(inArray(deposits.depositId, requiredDepositIds.slice(0, 50)));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Count + page fetch
    const [rows, countRows] = await Promise.all([
      db.select().from(deposits).where(whereClause)
        .orderBy(desc(deposits.updatedAt), desc(deposits.depositId))
        .limit(pageSize).offset((current - 1) * pageSize),
      db.select({ count: sql<number>`count(*)` }).from(deposits).where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    if (rows.length === 0) {
      return c.json({ success: true, data: { records: [], total, current, pageSize, pages: Math.ceil(total / pageSize) } });
    }

    // ── Enrich: batch-fetch linked swap/bridge orders ──
    const depositIds = rows.map(r => r.depositId);

    const [linkedSwaps, linkedBridges] = await Promise.all([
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
    ]);

    // Build maps: depositId → latest swap/bridge row
    const swapMap  = new Map<string, typeof linkedSwaps[0]>();
    const bridgeMap = new Map<string, typeof linkedBridges[0]>();
    for (const s of linkedSwaps)  { if (!swapMap.has(s.depositId!))         swapMap.set(s.depositId!, s); }
    for (const b of linkedBridges){ if (!bridgeMap.has(b.coboDepositId!))   bridgeMap.set(b.coboDepositId!, b); }

    // ── Derive route + channel + amounts ──
    const records = rows.map(r => {
      const swap   = swapMap.get(r.depositId);
      const bridge = bridgeMap.get(r.depositId);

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
        // Fallback: if neither hash in bridge table, try deposits.txHash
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
  const pageSize = Math.min(200, parseInt(c.req.query('pageSize') ?? '20'));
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
  const pageSize   = Math.min(200, parseInt(c.req.query('pageSize') ?? '20'));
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
  const pageSize       = Math.min(50, parseInt(c.req.query('pageSize') ?? '20'));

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

    // ── Enrich: batch-fetch linked swap/bridge orders ──
    const withdrawIds = rows.map(r => r.withdrawId);

    const [linkedSwaps, linkedBridges] = await Promise.all([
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
    ]);

    // Build maps: withdrawId → ALL linked orders (collect all rows)
    const swapMap   = new Map<string, typeof linkedSwaps[0][]>();
    const bridgeMap = new Map<string, typeof linkedBridges[0][]>();
    for (const s of linkedSwaps) {
      if (!swapMap.has(s.withdrawalId!)) swapMap.set(s.withdrawalId!, []);
      swapMap.get(s.withdrawalId!)!.push(s);
    }
    for (const b of linkedBridges) {
      if (!bridgeMap.has(b.coboWithdrawalId!)) bridgeMap.set(b.coboWithdrawalId!, []);
      bridgeMap.get(b.coboWithdrawalId!)!.push(b);
    }

    const records = rows.map(r => {
      const swaps   = swapMap.get(r.withdrawId) ?? [];
      const bridges = bridgeMap.get(r.withdrawId) ?? [];
      const swap    = swaps[0]   ?? null;
      const bridge  = bridges[0] ?? null;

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
 * 人工审批出金
 * Body: { orderNo: string, action: 'approve'|'reject', reason?: string, approver?: string }
 */
tradePaymentRoutes.post('/withdrawl/approval', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
  const body = await c.req.json();
  const { orderNo, action, reason, approver = 'admin' } = body;

  if (!orderNo || !action) {
    return c.json({ error: 'orderNo and action are required' }, 400);
  }

  if (action !== 'approve' && action !== 'reject') {
    return c.json({ error: 'action must be approve or reject' }, 400);
  }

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
      db,
    });

    // If approved by 2 people → allow the withdrawal to execute (update withdrawal status)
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

        // ── MUSD 销毁：先 burn 成功，才将状态改为 pending 放行 USDC 转出 ──
        if (withdrawalRow?.chainId === 'SOL') {
          try {
            const sig = await burnMusdDirect(c.env, withdrawalRow.amount, withdrawalRow.tradeAccountId ?? '');
            console.log(
              `[MUSD Burn] withdrawId=${approval.withdrawId}`,
              `tradeAccountId=${withdrawalRow.tradeAccountId}`,
              `amount=${withdrawalRow.amount} sig=${sig}`,
            );
          } catch (burnErr: any) {
            // 销毁失败，拒绝放行 USDC，等待人工介入
            console.error(
              `[MUSD Burn] FAILED withdrawId=${approval.withdrawId}:`,
              burnErr.message,
            );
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
  const pageSize       = Math.min(100, parseInt(c.req.query('pageSize') ?? '20'));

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
 *   tradeAccountId — 交易账户 ID（精确匹配，通过 deposits 关联过滤）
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
  const pageSize       = Math.min(100, parseInt(c.req.query('pageSize') ?? '20'));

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

    // tradeAccountId filter: collect allowed userIds from deposits table
    if (tradeAccountId) {
      const depositRows = await db
        .select({ userId: deposits.userId })
        .from(deposits)
        .where(eq(deposits.tradeAccountId, tradeAccountId))
        .limit(500);
      const allowed = new Set(depositRows.map(r => r.userId));
      merged = merged.filter(r => allowed.has(r.userId));
    }

    // Enrich with tradeAccountId: fetch latest deposit per userId
    const uniqueUserIds = [...new Set(merged.map(r => r.userId))];
    const tradeAccountMap: Record<string, string | null> = {};
    if (uniqueUserIds.length > 0) {
      const latestDeposits = await db
        .select({ userId: deposits.userId, tradeAccountId: deposits.tradeAccountId })
        .from(deposits)
        .where(inArray(deposits.userId, uniqueUserIds.slice(0, 200)))
        .orderBy(desc(deposits.createdAt))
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
 *
 * Query:
 *   startTime   — 起始 ms 时间戳（默认今日 00:00:00）
 *   endTime     — 结束 ms 时间戳（默认现在）
 *   granularity — hour | day（不填则自动：< 3天 → hour，否则 → day）
 */
tradePaymentRoutes.get('/stats/overview', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);

  // ---- Parse time range ----
  const now = Date.now();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const yesterdayStart = new Date(todayStart.getTime() - 86400_000);

  const startTime = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : todayStart.getTime();
  const endTime   = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : now;
  const rangeMs   = endTime - startTime;

  const autoGran  = rangeMs < 3 * 24 * 60 * 60 * 1000 ? 'hour' : 'day';
  const gran      = (c.req.query('granularity') === 'day' ? 'day' : c.req.query('granularity') === 'hour' ? 'hour' : autoGran) as 'hour' | 'day';



  try {
    // ---- Fetch completed deposits + withdrawals for current + prev period + all-time + today + yesterday ----
    const [allDeposits, allWithdrawals, allTimeDeposits, allTimeWithdrawals, todayDeposits, todayWithdrawals, yesterdayDeposits, yesterdayWithdrawals, allTokenConfigs] = await Promise.all([
      db.select({
        depositId:  deposits.depositId,
        amount:     deposits.amount,
        tokenId:    deposits.tokenId,
        chainId:    deposits.chainId,
        status:     deposits.status,
        createdAt:  deposits.createdAt,
      })
        .from(deposits)
        .where(and(
          eq(deposits.status, 'completed'),
          gte(deposits.createdAt, new Date(startTime)),
          lte(deposits.createdAt, new Date(endTime)),
        ))
        .orderBy(asc(deposits.createdAt))
        .limit(5000),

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

      // All-time: only need amount + count, no time filter
      db.select({ amount: deposits.amount })
        .from(deposits)
        .where(eq(deposits.status, 'completed'))
        .limit(100000),

      db.select({ amount: withdrawals.amount })
        .from(withdrawals)
        .where(eq(withdrawals.status, 'completed'))
        .limit(100000),

      // Today: fixed to calendar today regardless of query params
      db.select({ amount: deposits.amount })
        .from(deposits)
        .where(and(
          eq(deposits.status, 'completed'),
          gte(deposits.createdAt, todayStart),
          lte(deposits.createdAt, new Date(now)),
        ))
        .limit(10000),

      db.select({ amount: withdrawals.amount })
        .from(withdrawals)
        .where(and(
          eq(withdrawals.status, 'completed'),
          gte(withdrawals.createdAt, todayStart),
          lte(withdrawals.createdAt, new Date(now)),
        ))
        .limit(10000),

      // Yesterday: fixed to calendar yesterday 00:00 ~ today 00:00
      db.select({ amount: deposits.amount })
        .from(deposits)
        .where(and(
          eq(deposits.status, 'completed'),
          gte(deposits.createdAt, yesterdayStart),
          lt(deposits.createdAt, todayStart),
        ))
        .limit(10000),

      db.select({ amount: withdrawals.amount })
        .from(withdrawals)
        .where(and(
          eq(withdrawals.status, 'completed'),
          gte(withdrawals.createdAt, yesterdayStart),
          lt(withdrawals.createdAt, todayStart),
        ))
        .limit(10000),

      // Token configs: for logo URLs in tokenBreakdown
      db.select({ chainId: tokenConfigs.chainId, tokenSymbol: tokenConfigs.tokenSymbol, logoUrl: tokenConfigs.logoUrl })
        .from(tokenConfigs),
    ]);

    // ---- Helpers ----
    const toMs = (v: any): number =>
      v instanceof Date ? v.getTime() : typeof v === 'number' ? v : parseInt(v);

    const toBigInt = (s: string | null | undefined): bigint => {
      try { return BigInt(s ?? '0'); } catch { return 0n; }
    };

    // Convert minimum-unit bigint to human-readable USDC string (6 decimal places)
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

    // Rename for clarity — these are the custom-range rows used for chart data
    const curDeposits  = allDeposits;
    const curWithdraws = allWithdrawals;

    const sumAmounts = (rows: Array<{ amount: string }>) =>
      rows.reduce((acc, r) => acc + toBigInt(r.amount), 0n);

    // ---- All-time summary ----
    const allTimeDepTotal = sumAmounts(allTimeDeposits);
    const allTimeWdTotal  = sumAmounts(allTimeWithdrawals);

    // ---- Today summary (always calendar today, independent of query params) ----
    const todayDepTotal       = sumAmounts(todayDeposits);
    const todayWdTotal        = sumAmounts(todayWithdrawals);
    const yesterdayDepTotal   = sumAmounts(yesterdayDeposits);
    const yesterdayWdTotal    = sumAmounts(yesterdayWithdrawals);

    // allTime prev = cumulative as of yesterday (exclude today's contribution)
    const allTimePrevDepTotal = allTimeDepTotal - todayDepTotal;
    const allTimePrevWdTotal  = allTimeWdTotal  - todayWdTotal;

    const pctChange = (cur: bigint, prev: bigint): number => {
      if (prev === 0n) return cur > 0n ? 100 : 0;
      return Number(((cur - prev) * 10000n) / prev) / 100;
    };

    // ---- Time series ----
    // Merge all current rows into a map keyed by granKey
    const tsMap = new Map<string, { depositAmount: bigint; withdrawalAmount: bigint }>();

    // Pre-generate all bucket keys in the range so chart has no gaps
    const bucketMs = gran === 'hour' ? 3600_000 : 86400_000;
    for (let t = startTime; t <= endTime; t += bucketMs) {
      const k = granKey(t);
      if (!tsMap.has(k)) tsMap.set(k, { depositAmount: 0n, withdrawalAmount: 0n });
    }

    for (const r of curDeposits) {
      const k = granKey(toMs(r.createdAt));
      if (!tsMap.has(k)) tsMap.set(k, { depositAmount: 0n, withdrawalAmount: 0n });
      tsMap.get(k)!.depositAmount += toBigInt(r.amount);
    }
    for (const r of curWithdraws) {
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

    // ---- Token breakdown ----
    const tokenDepMap  = new Map<string, bigint>();
    const tokenWdMap   = new Map<string, bigint>();
    for (const r of curDeposits) {
      tokenDepMap.set(r.tokenId, (tokenDepMap.get(r.tokenId) ?? 0n) + toBigInt(r.amount));
    }
    for (const r of curWithdraws) {
      tokenWdMap.set(r.tokenId, (tokenWdMap.get(r.tokenId) ?? 0n) + toBigInt(r.amount));
    }
    // Build tokenId → logoUrl map from tokenConfigs (tokenId = chainId + '_' + tokenSymbol)
    const logoMap = new Map<string, string>();
    for (const tc of allTokenConfigs) {
      logoMap.set(`${tc.chainId}_${tc.tokenSymbol}`, tc.logoUrl ?? '');
    }

    const sortByToken = (map: Map<string, bigint>) =>
      [...map.entries()]
        .sort(([, a], [, b]) => (a > b ? -1 : a < b ? 1 : 0))
        .map(([tokenId, amount]) => {
          const chainId = tokenId.split('_')[0] ?? '';
          return {
            tokenId,
            amount: amount.toString(),
            amountDisplay: toDisplay(amount),
            logoUrl: logoMap.get(tokenId) ?? '',
            chainLogoUrl: CHAIN_LOGO_MAP[chainId] ?? '',
          };
        });

    const sortByChannel = (map: Map<string, bigint>) =>
      [...map.entries()]
        .sort(([, a], [, b]) => (a > b ? -1 : a < b ? 1 : 0))
        .map(([channel, amount]) => ({ channel, amount: amount.toString(), amountDisplay: toDisplay(amount) }));

    // ---- Channel breakdown ----
    const chanDepMap = new Map<string, bigint>();
    const chanWdMap  = new Map<string, bigint>();
    for (const r of curDeposits) {
      const ch = depositChannel(r);
      chanDepMap.set(ch, (chanDepMap.get(ch) ?? 0n) + toBigInt(r.amount));
    }
    for (const r of curWithdraws) {
      const ch = withdrawalChannel(r);
      chanWdMap.set(ch, (chanWdMap.get(ch) ?? 0n) + toBigInt(r.amount));
    }

    return c.json({
      success: true,
      data: {
        period: { startTime, endTime, granularity: gran },
        todaySummary: {
          deposit: {
            total:            todayDepTotal.toString(),
            totalDisplay:     toDisplay(todayDepTotal),
            prevTotal:        yesterdayDepTotal.toString(),
            prevTotalDisplay: toDisplay(yesterdayDepTotal),
            changePercent:    pctChange(todayDepTotal, yesterdayDepTotal),
            changeDirection:  changeDirection(todayDepTotal, yesterdayDepTotal),
            count:            todayDeposits.length,
            prevCount:        yesterdayDeposits.length,
          },
          withdrawal: {
            total:            todayWdTotal.toString(),
            totalDisplay:     toDisplay(todayWdTotal),
            prevTotal:        yesterdayWdTotal.toString(),
            prevTotalDisplay: toDisplay(yesterdayWdTotal),
            changePercent:    pctChange(todayWdTotal, yesterdayWdTotal),
            changeDirection:  changeDirection(todayWdTotal, yesterdayWdTotal),
            count:            todayWithdrawals.length,
            prevCount:        yesterdayWithdrawals.length,
          },
        },
        allTimeSummary: {
          deposit: {
            total:            allTimeDepTotal.toString(),
            totalDisplay:     toDisplay(allTimeDepTotal),
            prevTotal:        allTimePrevDepTotal.toString(),
            prevTotalDisplay: toDisplay(allTimePrevDepTotal),
            changePercent:    pctChange(allTimeDepTotal, allTimePrevDepTotal),
            changeDirection:  changeDirection(allTimeDepTotal, allTimePrevDepTotal),
            count:            allTimeDeposits.length,
            prevCount:        allTimeDeposits.length - todayDeposits.length,
          },
          withdrawal: {
            total:            allTimeWdTotal.toString(),
            totalDisplay:     toDisplay(allTimeWdTotal),
            prevTotal:        allTimePrevWdTotal.toString(),
            prevTotalDisplay: toDisplay(allTimePrevWdTotal),
            changePercent:    pctChange(allTimeWdTotal, allTimePrevWdTotal),
            changeDirection:  changeDirection(allTimeWdTotal, allTimePrevWdTotal),
            count:            allTimeWithdrawals.length,
            prevCount:        allTimeWithdrawals.length - todayWithdrawals.length,
          },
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
      pageSize = '20',
    } = c.req.query();

    const page  = Math.max(1, parseInt(current));
    const limit = Math.min(100, parseInt(pageSize) || 20);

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
        like(tokenConfigs.tokenSymbol,    `%${keyword}%`),
        like(tokenConfigs.contractAddress, `%${keyword}%`),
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
      withdrawalFeeRate = '0',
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
      'withdrawalFeeRate', 'withdrawalEnabled', 'depositEnabled',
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
    ] = await Promise.all([
      // 1. 用户余额表汇总
      db.select({
        totalBalance:  sql<string>`CAST(SUM(CAST(balance AS REAL)) AS TEXT)`,
        totalFrozen:   sql<string>`CAST(SUM(CAST(frozen_balance AS REAL)) AS TEXT)`,
      }).from(userBalances).all(),

      // 2. 全量已完成入金总金额
      db.select({
        total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)`,
      }).from(deposits)
        .where(eq(deposits.status, 'completed'))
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
      }).from(deposits)
        .where(and(
          eq(deposits.status, 'completed'),
          gte(deposits.completedAt, new Date(ts24hAgo))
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
      }).from(deposits)
        .where(and(
          eq(deposits.status, 'completed'),
          gte(deposits.completedAt, new Date(ts30dAgo))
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

        // 24h 提现
        withdrawal24h:            fmt(wd24h),
        pendingWithdrawalAmount:  fmt(pendingWdAmt),
        pendingWithdrawalCount:   pendingWdCnt,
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
        .from(deposits).where(eq(deposits.status, 'completed')).all(),

      // 全量已完成出金
      db.select({ total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)` })
        .from(withdrawals).where(eq(withdrawals.status, 'completed')).all(),

      // 24h 已完成入金
      db.select({ total: sql<string>`CAST(SUM(CAST(amount AS REAL)) AS TEXT)` })
        .from(deposits)
        .where(and(eq(deposits.status, 'completed'), gte(deposits.completedAt, new Date(ts24hAgo))))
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

    // 今日入金总额（deposits, completed, today）
    const todayDeposits = await db
      .select({ total: sql<number>`COALESCE(SUM(CAST(${deposits.amount} AS REAL)), 0)` })
      .from(deposits)
      .where(
        and(
          eq(deposits.status, 'completed'),
          gte(deposits.createdAt, new Date(todayMs))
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
    const pageSize     = Math.min(100, Math.max(1, parseInt(q.pageSize || '20', 10)));
    const offset       = (current - 1) * pageSize;

    const conditions: any[] = [];
    if (userId)       conditions.push(like(reconciliationBatches.userId,        `%${userId}%`));
    if (tradeAcctId)  conditions.push(like(reconciliationBatches.tradeAccountId, `%${tradeAcctId}%`));
    if (walletAddr)   conditions.push(like(reconciliationBatches.walletAddress,  `%${walletAddr}%`));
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
        tradeAccountId:  lastTx?.tradeAccountId ?? null,
        walletAddress:   lastTx?.walletAddress ?? balanceRow?.tradeAccountId ?? null,
        onchainBalance:  onchainBalance.toFixed(4),
        positionMargin:  positionMargin.toFixed(4),
        positionPnl:     positionPnl.toFixed(4),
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
    const pageSize     = Math.min(100, Math.max(1, parseInt(q.pageSize || '20', 10)));
    const offset       = (current - 1) * pageSize;

    if (!userId) return c.json({ success: false, code: 400, msg: 'userId is required' }, 400);

    const conditions: any[] = [eq(userTransactions.userId, userId)];
    if (orderId)      conditions.push(like(userTransactions.orderId, `%${orderId}%`));
    if (txHashQ)      conditions.push(like(userTransactions.txHash, `%${txHashQ}%`));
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
      deposit:        '充値',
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
  const pageSize     = Math.min(100, parseInt(c.req.query('pageSize') ?? '20'));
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
  const pageSize    = Math.min(100, parseInt(c.req.query('pageSize') ?? '20'));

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
    // Step 1: look up the txHash in deposits table
    const depositRows = await db.select().from(deposits)
      .where(eq(deposits.txHash, txHash))
      .limit(5);

    if (depositRows.length === 0) {
      // txHash not yet in system — check if account has any registered addresses at all
      const addrRows = await db.select({ address: userDepositAddresses.address })
        .from(userDepositAddresses)
        .where(eq(userDepositAddresses.userId, tradeAccountId))
        .limit(1);
      if (addrRows.length === 0) {
        return c.json({
          success: false,
          code: 404,
          msg: '该交易账户暂无入金地址记录',
          valid: false,
        });
      }
      // TxHash not in our DB yet — cannot verify on-chain, return unverified
      return c.json({
        success: true,
        data: { valid: false, reason: 'NOT_IN_DB', msg: '系统暂未检测到该TxHash对应入金记录，请人工核实' },
      });
    }

    // Step 2: check if any of the found deposits belong to this tradeAccountId
    const matched = depositRows.find(
      d => d.tradeAccountId === tradeAccountId || d.userId === tradeAccountId
    );

    if (matched) {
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
      const depositRows = await db.select().from(deposits)
        .where(eq(deposits.depositId, userOrderNo))
        .limit(1);
      const orig = depositRows[0] ?? null;
      resolvedTradeAccountId = orig?.tradeAccountId ?? orig?.userId ?? null;
      resolvedOrderAmount    = orig?.amount ?? null;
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

    return c.json({ success: true, data: { fillOrderNo } });
  } catch (err: any) {
    console.error('[depositFillOrder/save] error:', err);
    return c.json({ error: err.message }, 500);
  }
});

export default tradePaymentRoutes;

