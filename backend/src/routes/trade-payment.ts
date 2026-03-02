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
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, like, gte, lte, desc, sql, or } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import type { Env } from '../index';
import {
  deposits,
  withdrawals,
  channelConfigs,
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

export default tradePaymentRoutes;
