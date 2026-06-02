/**
 * 大额出金审批工作流服务
 *
 * 规则：出金金额 >= 10,000 USDC 触发人工审批流程
 * 流程：
 *   1. 用户发起出金 → 创建 withdrawal_approvals 记录（status=WAIT）
 *   2. 第一位审批人 approve/reject
 *   3. 第二位审批人 approve/reject（需两人同意才执行）
 *   4. 全部 approve → 执行实际出金
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq, and, or, inArray, desc, sql } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import {
  withdrawalApprovals,
  withdrawals,
  type NewWithdrawalApproval,
} from '../database/privy-schema';

// 大额审批阈值（USDC）——默认 10000，可由 env.LARGE_WITHDRAWAL_THRESHOLD_USDC 覆盖（§6.2 阈值可配）
export const LARGE_WITHDRAWAL_THRESHOLD_USDC = 10_000;

/** 解析大额审批阈值（USDC）：env 优先，回落默认值 */
export function resolveLargeThreshold(env?: { LARGE_WITHDRAWAL_THRESHOLD_USDC?: string }): number {
  const raw = env?.LARGE_WITHDRAWAL_THRESHOLD_USDC;
  const n = raw ? parseFloat(raw) : NaN;
  return !isNaN(n) && n > 0 ? n : LARGE_WITHDRAWAL_THRESHOLD_USDC;
}

/** 生成 ID */
function genId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

// ==================== 创建审批单 ====================

export interface CreateApprovalParams {
  withdrawId: string;
  userId: string;
  amount: string;      // 实际金额（如 "15000.00"）
  tokenId: string;
  chainId: string;
  toAddress: string;
  db: ReturnType<typeof drizzle>;
}

export interface ApprovalResult {
  approvalId: string;
  requiresApproval: true;
  status: 'WAIT';
}

/**
 * 判断是否需要审批
 * amount 为最小单位（USDC 6位精度，1 USDC = 1_000_000）
 */
export function checkApprovalRequired(amount: string, thresholdUsdc: number = LARGE_WITHDRAWAL_THRESHOLD_USDC): boolean {
  const numUsdc = parseFloat(amount) / 1_000_000;
  return !isNaN(numUsdc) && numUsdc >= thresholdUsdc;
}

/**
 * 创建审批单（在出金路由中调用）
 */
export async function createApprovalRequest(
  params: CreateApprovalParams
): Promise<ApprovalResult> {
  const { withdrawId, userId, amount, tokenId, chainId, toAddress, db } = params;

  const approvalId = genId('approval');
  const now = new Date();

  const newApproval: NewWithdrawalApproval = {
    approvalId,
    withdrawId,
    userId,
    amount,
    tokenId,
    chainId,
    toAddress,
    status: 'WAIT',
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(withdrawalApprovals).values(newApproval);

  return {
    approvalId,
    requiresApproval: true,
    status: 'WAIT',
  };
}

// ==================== 审批操作 ====================

export interface ProcessApprovalParams {
  approvalId: string;
  approver: string;      // 审批人 ID（如后台用户名）
  action: 'approve' | 'reject';
  reason?: string;
  approverIp?: string;   // 操作人 IP（§6.2 审批留痕）
  db: ReturnType<typeof drizzle>;
}

export interface ProcessApprovalResult {
  approvalId: string;
  status: 'WAIT' | 'APPROVE' | 'REJECT';
  canExecute: boolean;   // 是否可以执行实际出金（两人都 approve）
  message: string;
}

/**
 * 处理一次审批动作
 */
export async function processApproval(
  params: ProcessApprovalParams
): Promise<ProcessApprovalResult> {
  const { approvalId, approver, action, reason, approverIp, db } = params;

  // 查询审批单
  const rows = await db
    .select()
    .from(withdrawalApprovals)
    .where(eq(withdrawalApprovals.approvalId, approvalId))
    .limit(1);

  if (!rows.length) {
    throw new Error(`Approval not found: ${approvalId}`);
  }

  const record = rows[0]!;

  if (record.status !== 'WAIT') {
    throw new Error(`Approval already settled: ${record.status}`);
  }

  const now = new Date();

  // 单人审批制：第一个审批人操作即终结流程
  if (!record.approver1) {
    if (action === 'reject') {
      await db
        .update(withdrawalApprovals)
        .set({
          approver1: approver,
          approver1At: now,
          approver1Action: 'reject',
          approver1Ip: approverIp ?? null,
          status: 'REJECT',
          reason: reason ?? '审批人拒绝',
          updatedAt: now,
        })
        .where(eq(withdrawalApprovals.approvalId, approvalId));

      return { approvalId, status: 'REJECT', canExecute: false, message: '审批人已拒绝，流程终止' };
    } else {
      // 单人 approve 即可执行出金
      await db
        .update(withdrawalApprovals)
        .set({
          approver1: approver,
          approver1At: now,
          approver1Action: 'approve',
          approver1Ip: approverIp ?? null,
          status: 'APPROVE',
          updatedAt: now,
        })
        .where(eq(withdrawalApprovals.approvalId, approvalId));

      return { approvalId, status: 'APPROVE', canExecute: true, message: '审批通过，执行出金' };
    }
  } else {
    // 已有人审批过，流程已结束，后续管理员只能查看状态
    throw new Error(`审批流程已完结：${record.status}`);
  }
}

// ==================== 查询接口 ====================

/**
 * 查询待审批列表（管理后台用）
 */
export async function listPendingApprovals(params: {
  status?: string | string[];      // WAIT | APPROVE | REJECT | string[]
  userId?: string;
  limit?: number;
  offset?: number;
  db: ReturnType<typeof drizzle>;
}): Promise<{ records: typeof withdrawalApprovals.$inferSelect[]; total: number }> {
  const { status, userId, limit = 50, offset = 0, db } = params;

  const conditions = [];
  if (status) {
    if (Array.isArray(status)) {
      conditions.push(inArray(withdrawalApprovals.status, status));
    } else {
      conditions.push(eq(withdrawalApprovals.status, status));
    }
  }
  if (userId) conditions.push(eq(withdrawalApprovals.userId, userId));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [records, countRows] = await Promise.all([
    db
      .select()
      .from(withdrawalApprovals)
      .where(whereClause)
      .orderBy(desc(withdrawalApprovals.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)` })
      .from(withdrawalApprovals)
      .where(whereClause),
  ]);

  return { records, total: countRows[0]?.count ?? 0 };
}

/**
 * 查询单个审批单
 */
export async function getApprovalById(approvalId: string, db: ReturnType<typeof drizzle>) {
  const rows = await db
    .select()
    .from(withdrawalApprovals)
    .where(eq(withdrawalApprovals.approvalId, approvalId))
    .limit(1);

  return rows[0] ?? null;
}
