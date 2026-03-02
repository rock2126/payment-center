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
 *   POST /channelConfig/save         — 新增渠道
 *   POST /channelConfig/update       — 更新渠道
 *   POST /channelConfig/updateStatus — 开关渠道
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
 * 跨链和Swap交易明细（演示页）：
 *   GET  /swapBridge/orderList        — 跨链(Bridge)+Swap 交易明细统一列表
 *
 * 出入金币种配置：
 *   GET  /tokenConfig/list            — 币种配置列表（按链筛选+语义搜索）
 *   GET  /tokenConfig/detail          — 币种配置详情（按 id）
 *   POST /tokenConfig/save            — 新增币种配置
 *   POST /tokenConfig/update          — 更新币种配置
 *   POST /tokenConfig/updateStatus    — 开关入金/出金状态
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, like, gte, lte, desc, asc, sql, or, inArray } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import type { Env } from '../index';
import {
  deposits,
  withdrawals,
  channelConfigs,
  swapOrders,
  bridgeOrders,
  pendingBridgeSummary,
  pendingSwapSummary,
  tokenConfigs,
  type NewChannelConfig,
} from '../database/privy-schema';
import {
  listPendingApprovals,
  processApproval,
  getApprovalById,
} from '../services/withdrawalApproval';
import { withdrawalApprovals } from '../database/privy-schema';

const tradePaymentRoutes = new Hono<{ Bindings: Env }>();

function genId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
    case 'completed': return 'SUCCESS';
    case 'failed':    return 'FAIL';
    default:          return 'WAIT';
  }
}

/**
 * GET /deposit/getDepositOrderByOrderNo
 * 按单号查入金详情
 * Query: orderNo (depositId)
 */
tradePaymentRoutes.get('/deposit/getDepositOrderByOrderNo', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
  const pageSize       = Math.min(100, parseInt(c.req.query('pageSize') ?? '20'));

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
    if (statusFilter) conditions.push(eq(deposits.status, statusFilter));
    if (startTime)    conditions.push(gte(deposits.createdAt, new Date(startTime)));
    if (endTime)      conditions.push(lte(deposits.createdAt, new Date(endTime)));
    if (requiredDepositIds) {
      conditions.push(inArray(deposits.depositId, requiredDepositIds.slice(0, 300)));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Count + page fetch
    const [rows, countRows] = await Promise.all([
      db.select().from(deposits).where(whereClause)
        .orderBy(desc(deposits.updatedAt))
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
      let txHashVal: string | null;
      let arrivedAmountUsdc: string | null;
      let gasFee: string | null;
      let gasFeeToken: string | null;

      if (bridge) {
        route            = 'Bridge';
        channel          = 'deBridge';
        channelOrderIdVal = bridge.orderId;
        txHashVal        = bridge.fulfillTxHash ?? bridge.txHash ?? r.txHash ?? null;
        arrivedAmountUsdc = bridge.actualAmount ?? bridge.expectedAmount ?? null;
        gasFee           = null;  // bridge gas not tracked per-user in this table
        gasFeeToken      = null;
      } else if (swap) {
        route            = 'Swap';
        channel          = swap.swapTool ?? 'LiFi';
        channelOrderIdVal = swap.orderId;
        txHashVal        = swap.txHash ?? r.txHash ?? null;
        arrivedAmountUsdc = swap.actualAmount ?? swap.expectedAmount ?? null;
        gasFee           = swap.gasFee ?? null;
        gasFeeToken      = r.chainId === 'SOL' ? 'SOL' : r.chainId;
      } else {
        route            = 'Wallet';
        channel          = 'Privy';
        channelOrderIdVal = null;
        txHashVal        = r.txHash ?? null;
        arrivedAmountUsdc = r.amount;  // direct deposit: amount is already USDC
        gasFee           = null;
        gasFeeToken      = null;
      }

      // Post-filter for 'privy' channel filter
      if (channelFilter === 'privy' && route !== 'Wallet') return null;

      return {
        orderNo:           r.depositId,
        channelOrderId:    channelOrderIdVal,
        channel,
        route,
        userId:            r.userId,
        tradeAccountId:    r.tradeAccountId ?? null,
        fromAddress:       r.fromAddress,
        fromChain:         r.chainId,
        fromToken:         r.tokenId,
        fromAmount:        r.amount,
        txHash:            txHashVal,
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

  const status   = c.req.query('status') ?? 'WAIT';
  const current  = Math.max(1, parseInt(c.req.query('current') ?? '1'));
  const pageSize = Math.min(200, parseInt(c.req.query('pageSize') ?? '20'));
  const offset   = (current - 1) * pageSize;

  // Map manager status → internal approval status
  const approvalStatus = status === 'SUCCESS' ? 'APPROVE'
    : status === 'REJECT' ? 'REJECT'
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
      tokenId:       r.tokenId,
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
    case 'completed':  return 'SUCCESS';
    case 'failed':     return 'FAIL';
    case 'processing': return 'RECEIPT';
    case 'pending':    return 'WAIT';
    default:           return s ?? 'WAIT';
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
  const pageSize       = Math.min(100, parseInt(c.req.query('pageSize') ?? '20'));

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
      conditions.push(inArray(withdrawals.withdrawId, requiredWithdrawIds.slice(0, 300)));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRows] = await Promise.all([
      db.select().from(withdrawals).where(whereClause)
        .orderBy(desc(withdrawals.updatedAt))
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
        .limit(withdrawIds.length * 3),
      db.select().from(bridgeOrders)
        .where(and(
          eq(bridgeOrders.type, 'withdrawal'),
          inArray(bridgeOrders.coboWithdrawalId, withdrawIds),
        ))
        .orderBy(desc(bridgeOrders.createdAt))
        .limit(withdrawIds.length * 3),
    ]);

    // Build maps: withdrawId → latest linked order
    const swapMap   = new Map<string, typeof linkedSwaps[0]>();
    const bridgeMap = new Map<string, typeof linkedBridges[0]>();
    for (const s of linkedSwaps)   { if (!swapMap.has(s.withdrawalId!))          swapMap.set(s.withdrawalId!, s); }
    for (const b of linkedBridges) { if (!bridgeMap.has(b.coboWithdrawalId!))    bridgeMap.set(b.coboWithdrawalId!, b); }

    const records = rows.map(r => {
      const swap   = swapMap.get(r.withdrawId);
      const bridge = bridgeMap.get(r.withdrawId);

      let route: string;
      let channel: string;
      let channelOrderIdVal: string | null;
      let txHashVal: string | null;
      let arrivedAmount: string | null;
      let gasFeeUsdc: string | null;

      if (bridge) {
        route             = 'Bridge';
        channel           = 'deBridge';
        channelOrderIdVal = bridge.orderId;
        txHashVal         = bridge.fulfillTxHash ?? bridge.txHash ?? r.txHash ?? null;
        arrivedAmount     = bridge.actualAmount ?? bridge.expectedAmount ?? null;
        gasFeeUsdc        = null; // bridge protocol fee tracked in bridge order but not per-user gas
      } else if (swap) {
        route             = 'Swap';
        channel           = swap.swapTool ?? 'LiFi';
        channelOrderIdVal = swap.orderId;
        txHashVal         = swap.txHash ?? r.txHash ?? null;
        arrivedAmount     = swap.actualAmount ?? swap.expectedAmount ?? null;
        gasFeeUsdc        = swap.gasFee ?? null;
      } else {
        route             = 'Wallet';
        channel           = 'Privy';
        channelOrderIdVal = null;
        txHashVal         = r.txHash ?? null;
        arrivedAmount     = r.amount; // direct Solana transfer: amount is what arrives
        gasFeeUsdc        = r.fee ?? null;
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
        toToken:           r.tokenId,
        fromAmountUsdc:    r.amount,    // amount user initiated withdrawal for (USDC)
        txHash:            txHashVal,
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);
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
 *   integrationMode?, officialUrl?,
 *   feeType?, feeRate?,
 *   markupEnabled?, markupType?, markupValue?,
 *   minAmount?, maxAmount?, configJson?
 * }
 */
tradePaymentRoutes.post('/channelConfig/save', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const body = await c.req.json();

  const {
    channelId, channelName, channelType, sortOrder,
    integrationMode, officialUrl,
    feeType, feeRate,
    markupEnabled, markupType, markupValue,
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
    sortOrder:       sortOrder       ?? 0,
    integrationMode: integrationMode ?? 'API',
    officialUrl:     officialUrl     ?? '',
    feeType:         feeType         ?? 'percentage',
    feeRate:         feeRate         ?? '0',
    markupEnabled:   Boolean(markupEnabled ?? false),
    markupType:      markupType      ?? null,
    markupValue:     markupValue     ?? '0',
    isActive:        true,
    minAmount:       minAmount       ?? '0',
    maxAmount:       maxAmount       ?? '0',
    configJson:      configJson ? JSON.stringify(configJson) : undefined,
    createdAt:       now,
    updatedAt:       now,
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
 *         integrationMode?, officialUrl?,
 *         feeType?, feeRate?,
 *         markupEnabled?, markupType?, markupValue?,
 *         minAmount?, maxAmount?, configJson? }
 */
tradePaymentRoutes.post('/channelConfig/update', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const body = await c.req.json();

  const {
    channelId, channelName, channelType, sortOrder,
    integrationMode, officialUrl,
    feeType, feeRate,
    markupEnabled, markupType, markupValue,
    minAmount, maxAmount, configJson,
  } = body;

  if (!channelId) return c.json({ error: 'channelId is required' }, 400);

  const updateData: Partial<NewChannelConfig> = { updatedAt: new Date() };
  if (channelName      !== undefined) updateData.channelName      = channelName;
  if (channelType      !== undefined) updateData.channelType      = channelType;
  if (sortOrder        !== undefined) updateData.sortOrder        = Number(sortOrder);
  if (integrationMode  !== undefined) updateData.integrationMode  = integrationMode;
  if (officialUrl      !== undefined) updateData.officialUrl      = officialUrl;
  if (feeType          !== undefined) updateData.feeType          = feeType;
  if (feeRate          !== undefined) updateData.feeRate          = feeRate;
  if (markupEnabled    !== undefined) updateData.markupEnabled    = Boolean(markupEnabled);
  if (markupType       !== undefined) updateData.markupType       = markupType;
  if (markupValue      !== undefined) updateData.markupValue      = markupValue;
  if (minAmount        !== undefined) updateData.minAmount        = minAmount;
  if (maxAmount        !== undefined) updateData.maxAmount        = maxAmount;
  if (configJson       !== undefined) updateData.configJson       = JSON.stringify(configJson);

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
  const db = drizzle(c.env.D1_COBO_DATABASE!);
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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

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
  const db = drizzle(c.env.D1_COBO_DATABASE!);

  // ---- Parse time range ----
  const now = Date.now();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const startTime = c.req.query('startTime') ? parseInt(c.req.query('startTime')!) : todayStart.getTime();
  const endTime   = c.req.query('endTime')   ? parseInt(c.req.query('endTime')!)   : now;
  const rangeMs   = endTime - startTime;

  const autoGran  = rangeMs < 3 * 24 * 60 * 60 * 1000 ? 'hour' : 'day';
  const gran      = (c.req.query('granularity') === 'day' ? 'day' : c.req.query('granularity') === 'hour' ? 'hour' : autoGran) as 'hour' | 'day';

  // Previous period (same duration immediately before)
  const prevStartTime = startTime - rangeMs;
  const prevEndTime   = startTime;

  try {
    // ---- Fetch completed deposits + withdrawals for current + prev period ----
    const [allDeposits, allWithdrawals] = await Promise.all([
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
          gte(deposits.createdAt, new Date(prevStartTime)),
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
          gte(withdrawals.createdAt, new Date(prevStartTime)),
          lte(withdrawals.createdAt, new Date(endTime)),
        ))
        .orderBy(asc(withdrawals.createdAt))
        .limit(5000),
    ]);

    // ---- Helpers ----
    const toMs = (v: any): number =>
      v instanceof Date ? v.getTime() : typeof v === 'number' ? v : parseInt(v);

    const toBigInt = (s: string | null | undefined): bigint => {
      try { return BigInt(s ?? '0'); } catch { return 0n; }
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

    // Split into current / prev
    const curDeposits  = allDeposits .filter(r => toMs(r.createdAt) >= startTime);
    const prevDeposits = allDeposits .filter(r => toMs(r.createdAt) <  startTime);
    const curWithdraws = allWithdrawals.filter(r => toMs(r.createdAt) >= startTime);
    const prevWithdraws = allWithdrawals.filter(r => toMs(r.createdAt) <  startTime);

    // ---- Summary ----
    const sumAmounts = (rows: typeof curDeposits) =>
      rows.reduce((acc, r) => acc + toBigInt(r.amount), 0n);

    const curDepTotal  = sumAmounts(curDeposits);
    const prevDepTotal = sumAmounts(prevDeposits);
    const curWdTotal   = sumAmounts(curWithdraws);
    const prevWdTotal  = sumAmounts(prevWithdraws);

    const pctChange = (cur: bigint, prev: bigint): number | null => {
      if (prev === 0n) return null;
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
        depositAmount:    v.depositAmount.toString(),
        withdrawalAmount: v.withdrawalAmount.toString(),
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
    const sortByAmount = (map: Map<string, bigint>) =>
      [...map.entries()]
        .sort(([, a], [, b]) => (a > b ? -1 : a < b ? 1 : 0))
        .map(([tokenId, amount]) => ({ tokenId, amount: amount.toString() }));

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
        summary: {
          deposit: {
            total:         curDepTotal.toString(),
            prevTotal:     prevDepTotal.toString(),
            changePercent: pctChange(curDepTotal, prevDepTotal),
            count:         curDeposits.length,
            prevCount:     prevDeposits.length,
          },
          withdrawal: {
            total:         curWdTotal.toString(),
            prevTotal:     prevWdTotal.toString(),
            changePercent: pctChange(curWdTotal, prevWdTotal),
            count:         curWithdraws.length,
            prevCount:     prevWithdraws.length,
          },
        },
        timeSeries,
        tokenBreakdown: {
          deposit:    sortByAmount(tokenDepMap),
          withdrawal: sortByAmount(tokenWdMap),
        },
        channelBreakdown: {
          deposit:    sortByAmount(chanDepMap),
          withdrawal: sortByAmount(chanWdMap),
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
    const db = c.env.DB ? drizzle(c.env.DB) : drizzle(c.env.DB_D1);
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
    const db = c.env.DB ? drizzle(c.env.DB) : drizzle(c.env.DB_D1);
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
    const db = c.env.DB ? drizzle(c.env.DB) : drizzle(c.env.DB_D1);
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
    const db = c.env.DB ? drizzle(c.env.DB) : drizzle(c.env.DB_D1);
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
    const db = c.env.DB ? drizzle(c.env.DB) : drizzle(c.env.DB_D1);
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
    const db = c.env.DB ? drizzle(c.env.DB) : drizzle(c.env.DB_D1);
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

export default tradePaymentRoutes;
