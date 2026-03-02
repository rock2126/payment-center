/**
 * 管理后台出入金 API
 *
 * 路由前缀：/api/trade-payment/paymentApi
 *
 * 入金管理：
 *   GET  /deposit/depositOrderListPage          — 入金分页列表
 *   GET  /deposit/getDepositOrderByOrderNo       — 按单号查入金详情
 *
 * 出金管理：
 *   GET  /withdrawl/withdrawalOrderApprovalList — 待审批出金列表
 *   GET  /withdrawl/withdrawalOrderPageList     — 出金全部列表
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
// 渠道配置
// ================================================================

/**
 * GET /channelConfig/list
 * 渠道配置列表
 */
tradePaymentRoutes.get('/channelConfig/list', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const channelType = c.req.query('channelType');
  const isActive    = c.req.query('isActive');

  const conditions: any[] = [];
  if (channelType) conditions.push(eq(channelConfigs.channelType, channelType));
  if (isActive !== undefined) {
    conditions.push(eq(channelConfigs.isActive, isActive === '1' || isActive === 'true'));
  }

  try {
    const rows = await db
      .select()
      .from(channelConfigs)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(channelConfigs.createdAt));

    return c.json({ success: true, data: rows });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

/**
 * GET /channelConfig/detail
 * 渠道详情
 * Query: channelId
 */
tradePaymentRoutes.get('/channelConfig/detail', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const channelId = c.req.query('channelId');

  if (!channelId) return c.json({ error: 'channelId is required' }, 400);

  try {
    const rows = await db
      .select()
      .from(channelConfigs)
      .where(eq(channelConfigs.channelId, channelId))
      .limit(1);

    if (!rows.length) return c.json({ error: 'Channel not found' }, 404);
    return c.json({ success: true, data: rows[0] });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelConfig/save
 * 新增渠道
 * Body: { channelType, channelName, feeRate, minAmount, maxAmount, configJson }
 */
tradePaymentRoutes.post('/channelConfig/save', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const body = await c.req.json();

  const { channelType, channelName, feeRate, minAmount, maxAmount, configJson } = body;

  if (!channelType || !channelName) {
    return c.json({ error: 'channelType and channelName are required' }, 400);
  }

  const now = new Date();
  const channelId = genId('channel');

  const newChannel: NewChannelConfig = {
    channelId,
    channelType,
    channelName,
    isActive: true,
    feeRate:   feeRate   ?? '0',
    minAmount: minAmount ?? '0',
    maxAmount: maxAmount ?? '0',
    configJson: configJson ? JSON.stringify(configJson) : undefined,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await db.insert(channelConfigs).values(newChannel);
    return c.json({ success: true, data: { channelId } });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelConfig/update
 * 更新渠道
 * Body: { channelId, channelName?, feeRate?, minAmount?, maxAmount?, configJson? }
 */
tradePaymentRoutes.post('/channelConfig/update', async (c) => {
  const db = drizzle(c.env.D1_COBO_DATABASE!);
  const body = await c.req.json();

  const { channelId, channelName, feeRate, minAmount, maxAmount, configJson } = body;

  if (!channelId) return c.json({ error: 'channelId is required' }, 400);

  const updateData: Partial<NewChannelConfig> = { updatedAt: new Date() };
  if (channelName !== undefined) updateData.channelName = channelName;
  if (feeRate      !== undefined) updateData.feeRate     = feeRate;
  if (minAmount    !== undefined) updateData.minAmount   = minAmount;
  if (maxAmount    !== undefined) updateData.maxAmount   = maxAmount;
  if (configJson   !== undefined) updateData.configJson  = JSON.stringify(configJson);

  try {
    await db
      .update(channelConfigs)
      .set(updateData)
      .where(eq(channelConfigs.channelId, channelId));

    return c.json({ success: true, data: { channelId } });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

/**
 * POST /channelConfig/updateStatus
 * 开关渠道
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

export default tradePaymentRoutes;
