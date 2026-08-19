/**
 * 大额出金审批工作流服务
 *
 * 规则：出金金额 >= 10,000 USDC（env.LARGE_WITHDRAWAL_THRESHOLD_USDC 可覆盖）触发人工审批。
 *
 * 流程（真正的 2-of-2 双人审批，2026-07 修正：此前实现是「第一个人 approve 即可执行」）：
 *   1. 用户发起出金 → 创建 withdrawal_approvals 记录（status=WAIT，approver_1/approver_2 皆空）
 *   2. 第一位审批人 approve → 仍是 status=WAIT，但 approver_1 已落盘（对外语义 stage=PARTIAL），
 *      canExecute=false，出金不放行
 *   3. 第二位【不同的】审批人 approve → status=APPROVE，canExecute=true，才放行实际出金
 *   4. 任一位 reject → status=REJECT，流程终态（单人拒绝即终结，不需要第二人）
 *
 * 为什么 PARTIAL 不引入新的 status 值：管理后台待审列表按 status='WAIT' 精确查询
 * （见 trade-payment.ts /withdrawl/withdrawalOrderApprovalList）。若把半审批态写成
 * status='PARTIAL'，这些单子会从待审列表里消失、永远等不到第二个人。
 * 因此半审批态 = status='WAIT' + approver_1 非空，列表接口据此派生 PARTIAL 展示。
 *
 * 审批人身份（不可伪造）：
 *   approver 绝不能取 body 里的字符串。本项目没有后台会话系统，只有共享的 ADMIN_API_KEY，
 *   所以引入按人分发的 ADMIN_OPERATOR_KEYS（形如 "alice:key1,bob:key2"）：
 *   调用方带 X-Operator-Id + X-Operator-Key，用常量时间比较校验后由匹配到的 id 派生 approver。
 *   见 resolveOperator()。
 *
 * 自审防护：
 *   - approver_2 不得等于 approver_1（同一人点两次不构成双人审批）
 *   - approver 不得等于出金发起人。发起人记录在本表的 user_id 列（每个创建点传入的都是
 *     发起出金的账户 ID），没有单独的 initiated_by 列——加列要改 src/database/privy-schema.ts，
 *     不在本次改动范围内，因此以 user_id 作为发起人身份来源。ADMIN_OPERATOR_KEYS 的 id
 *     与交易账户 ID 是两个命名空间，正常不会相撞，撞上即视为自审并拒绝。
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq, and, or, inArray, desc, sql } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import {
  withdrawalApprovals,
  withdrawals,
  type NewWithdrawalApproval,
} from '../database/privy-schema';
import { timingSafeEqualStr } from '../utils/admin-auth';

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
  /**
   * 出金发起人 / 出金归属账户。同时充当自审防护的「发起人身份」来源
   * （本表没有独立的 initiated_by 列，见文件头说明）。
   */
  userId: string;
  amount: string;      // 最小单位整数字符串（USDC 6 位精度）
  tokenId: string;
  chainId: string;
  toAddress: string;
  db: ReturnType<typeof drizzle>;
  /** 触发审批的原因（如 large_amount / destination_not_whitelisted），仅用于后台展示 */
  triggerReason?: string;
}

export interface ApprovalResult {
  approvalId: string;
  requiresApproval: true;
  status: 'WAIT';
}

/**
 * 判断是否需要审批
 * amount 为最小单位（USDC 6位精度，1 USDC = 1_000_000）的十进制整数字符串
 *
 * 金额闸门必须与实付路径用同一个解析器（BigInt）。parseFloat 不认 0x/0o/0b，而 BigInt 认，
 * 两者对同一字符串给出不同结果 → 可绕过大额审批：
 *   parseFloat("0x2540BE400") === 0        （旧闸门：不需要审批）
 *   BigInt("0x2540BE400")   === 10000000000n（实付路径：10,000 USDC 真的出去了）
 * 另外旧实现在 NaN 时 fail-open（parseFloat("abc") → NaN → 返回 false → 免审批）。
 * 现在：非十进制整数、空值、负号、科学计数法一律 fail-closed 走审批。
 */
export function checkApprovalRequired(amount: string, thresholdUsdc: number = LARGE_WITHDRAWAL_THRESHOLD_USDC): boolean {
  const raw = String(amount ?? '').trim();
  if (!/^\d+$/.test(raw)) return true;   // fail-closed：解析不了的金额一律走人工审批
  const threshold = Number.isFinite(thresholdUsdc) && thresholdUsdc > 0
    ? thresholdUsdc
    : LARGE_WITHDRAWAL_THRESHOLD_USDC;   // 阈值本身异常时回落默认值，绝不放行
  return BigInt(raw) >= BigInt(Math.round(threshold * 1_000_000));
}

// ==================== 审批人身份（ADMIN_OPERATOR_KEYS） ====================

/** 解析结果：ok 时给出可信的 operatorId，否则给出应返回的 HTTP 状态与文案 */
export type OperatorResolution =
  | { ok: true; operatorId: string }
  | { ok: false; status: 401 | 503; error: string };

/**
 * 校验按人分发的操作员凭证，返回可信的 operatorId。
 *
 * registry 形如 "alice:key1,bob:key2"（env.ADMIN_OPERATOR_KEYS）。
 * key 用 timingSafeEqualStr 常量时间比较；未配置 registry 时返回 503，绝不放行。
 * body 里传来的 approver 一律忽略——那是可伪造的自述身份。
 *
 * TODO(index.ts): add ADMIN_OPERATOR_KEYS to Env
 */
export function resolveOperator(params: {
  operatorId?: string | null;
  operatorKey?: string | null;
  registry?: string | null;
}): OperatorResolution {
  const registry = String(params.registry ?? '').trim();
  if (!registry) {
    return { ok: false, status: 503, error: '审批未启用：ADMIN_OPERATOR_KEYS 未配置，无法确认审批人身份' };
  }

  const operatorId = String(params.operatorId ?? '').trim();
  const operatorKey = String(params.operatorKey ?? '').trim();
  if (!operatorId || !operatorKey) {
    return { ok: false, status: 401, error: '缺少审批人凭证：需要 X-Operator-Id 与 X-Operator-Key 请求头' };
  }

  // 先按 id 找到唯一候选，再常量时间比对 key。找不到 id 时用一个不可能匹配的占位串
  // 走一次同样的比较，避免「id 是否存在」通过响应时间泄漏。
  let expectedKey: string | undefined;
  for (const entry of registry.split(',')) {
    const sep = entry.indexOf(':');
    if (sep <= 0) continue;
    const id = entry.slice(0, sep).trim();
    const key = entry.slice(sep + 1).trim();
    if (!id || !key) continue;
    if (id === operatorId) expectedKey = key;
  }

  if (!timingSafeEqualStr(operatorKey, expectedKey ?? 'never-matches')) {
    return { ok: false, status: 401, error: '审批人凭证无效' };
  }
  return { ok: true, operatorId };
}

/**
 * 解析人工资金操作使用的单一操作员 token。
 *
 * Token 格式为 `operatorId:operatorKey`，operatorId 只用于定位 registry 条目，
 * 最终身份仍由 registry 中的 key 校验结果决定。不要把 token 原文写入日志或审计表。
 */
export function resolveOperatorToken(params: {
  token?: string | null;
  registry?: string | null;
}): OperatorResolution {
  const token = String(params.token ?? '').trim();
  const separator = token.indexOf(':');
  if (separator <= 0 || separator === token.length - 1) {
    return { ok: false, status: 401, error: '缺少或无效的操作员 token' };
  }
  return resolveOperator({
    operatorId: token.slice(0, separator).trim(),
    operatorKey: token.slice(separator + 1).trim(),
    registry: params.registry,
  });
}

/**
 * 创建审批单（在出金路由中调用）
 */
export async function createApprovalRequest(
  params: CreateApprovalParams
): Promise<ApprovalResult> {
  const { withdrawId, userId, amount, tokenId, chainId, toAddress, db, triggerReason } = params;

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
    reason: triggerReason ?? null,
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
  /**
   * 审批人 ID。必须由 resolveOperator() 从 X-Operator-Id/X-Operator-Key 派生，
   * 不得直接使用请求 body 里的字符串（可伪造）。
   */
  approver: string;
  action: 'approve' | 'reject';
  reason?: string;
  approverIp?: string;   // 操作人 IP（§6.2 审批留痕）
  db: ReturnType<typeof drizzle>;
}

export interface ProcessApprovalResult {
  approvalId: string;
  /** 落库状态（半审批态仍为 WAIT，保证留在管理后台待审列表里） */
  status: 'WAIT' | 'APPROVE' | 'REJECT';
  /** 对外语义阶段：WAIT=无人审批 / PARTIAL=已一人同意待第二人 / APPROVE / REJECT */
  stage: 'WAIT' | 'PARTIAL' | 'APPROVE' | 'REJECT';
  canExecute: boolean;   // 是否可以执行实际出金（必须两个不同的人都 approve）
  /** 已收集到的同意票数（0/1/2） */
  approvals: number;
  message: string;
}

/**
 * 处理一次审批动作（真正的 2-of-2）
 *
 * - 第一次 approve → status 保持 WAIT，approver_1 落盘，canExecute=false
 * - 第二次 approve（必须是不同的人）→ status=APPROVE，canExecute=true
 * - 任一次 reject → status=REJECT 终态
 * - 拒绝自审：approver 不得等于 user_id（出金发起人），approver_2 不得等于 approver_1
 */
export async function processApproval(
  params: ProcessApprovalParams
): Promise<ProcessApprovalResult> {
  const { approvalId, action, reason, approverIp, db } = params;
  const approver = String(params.approver ?? '').trim();

  if (!approver) {
    throw new Error('审批人身份缺失，拒绝处理审批');
  }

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

  // 自审防护 1：出金发起人（本表 user_id）不得审批自己的出金单
  if (record.userId && record.userId.trim() === approver) {
    throw new Error('禁止自审：审批人不得是该笔出金的发起人');
  }
  // 自审防护 2：同一人不得同时充当两位审批人
  if (record.approver1 && record.approver1.trim() === approver) {
    throw new Error('禁止重复审批：approver_2 不得与 approver_1 为同一人，需要另一位审批人');
  }

  const now = new Date();

  // reject 单人即终态：写在对应的空审批人槽位上，保留留痕
  if (action === 'reject') {
    const rejectPatch = record.approver1
      ? {
          approver2: approver,
          approver2At: now,
          approver2Action: 'reject',
          approver2Ip: approverIp ?? null,
        }
      : {
          approver1: approver,
          approver1At: now,
          approver1Action: 'reject',
          approver1Ip: approverIp ?? null,
        };

    await db
      .update(withdrawalApprovals)
      .set({
        ...rejectPatch,
        status: 'REJECT',
        reason: reason ?? '审批人拒绝',
        updatedAt: now,
      })
      .where(and(
        eq(withdrawalApprovals.approvalId, approvalId),
        eq(withdrawalApprovals.status, 'WAIT'),
      ));

    return {
      approvalId, status: 'REJECT', stage: 'REJECT', canExecute: false, approvals: 0,
      message: '审批人已拒绝，流程终止',
    };
  }

  // 第一位同意：停在 WAIT + approver_1（PARTIAL），不放行出金
  if (!record.approver1) {
    await db
      .update(withdrawalApprovals)
      .set({
        approver1: approver,
        approver1At: now,
        approver1Action: 'approve',
        approver1Ip: approverIp ?? null,
        status: 'WAIT',
        updatedAt: now,
      })
      // 乐观并发：只有 approver_1 仍为空才写得进去，防两个人同时点第一票
      .where(and(
        eq(withdrawalApprovals.approvalId, approvalId),
        eq(withdrawalApprovals.status, 'WAIT'),
        sql`${withdrawalApprovals.approver1} IS NULL`,
      ));

    // drizzle-d1 的 update 不返回 changes，写完回读一次确认这一票真的落到了 approver_1
    const after = await getApprovalById(approvalId, db);
    if (after?.approver1 && after.approver1.trim() !== approver) {
      // 竞态：别人抢到了第一票 → 让调用方重试，由本人去投第二票
      throw new Error('审批并发冲突：第一位审批人已由他人占据，请重新提交以投第二票');
    }

    return {
      approvalId, status: 'WAIT', stage: 'PARTIAL', canExecute: false, approvals: 1,
      message: '已记录第一位审批人同意，需另一位审批人同意后才会执行出金',
    };
  }

  // 第二位同意（已校验与 approver_1 不同）→ 双人齐备，放行
  await db
    .update(withdrawalApprovals)
    .set({
      approver2: approver,
      approver2At: now,
      approver2Action: 'approve',
      approver2Ip: approverIp ?? null,
      status: 'APPROVE',
      updatedAt: now,
    })
    .where(and(
      eq(withdrawalApprovals.approvalId, approvalId),
      eq(withdrawalApprovals.status, 'WAIT'),
      sql`${withdrawalApprovals.approver2} IS NULL`,
    ));

  const settled = await getApprovalById(approvalId, db);
  if (settled?.status !== 'APPROVE' || settled.approver2?.trim() !== approver) {
    throw new Error('审批并发冲突：第二票未能落库，请重新查询审批单状态');
  }

  return {
    approvalId, status: 'APPROVE', stage: 'APPROVE', canExecute: true, approvals: 2,
    message: '双人审批通过，执行出金',
  };
}

// ==================== 出金路由用的审批闸门 ====================

export type ApprovalGateDecision =
  /** 放行：无需审批，或双人审批已通过 */
  | { decision: 'allow'; approvalId?: string }
  /** 待审批：调用方应返回 202，不得动资金 */
  | { decision: 'pending'; approvalId: string; status: 'WAIT'; stage: 'WAIT' | 'PARTIAL'; message: string }
  /** 已被拒绝：调用方应返回 403，永久不放行 */
  | { decision: 'rejected'; approvalId: string; reason: string };

/**
 * 出金路由统一审批闸门（幂等：withdrawId 相同则复用同一张审批单）。
 *
 * 与「创建后直接 202」相比，这里能处理「审批通过后 Java 用同一 requestId 重投」的正常流程：
 *   无单 → 建单 + pending(202)
 *   WAIT → pending(202)
 *   APPROVE → allow（放行真正出金）
 *   REJECT → rejected(403)
 *
 * required=false 时（金额未达阈值等）仍会检查是否存在历史 REJECT 单，避免被拒绝过的单号绕道放行。
 */
export async function ensureApprovalGate(params: {
  required: boolean;
  withdrawId: string;
  userId: string;
  amount: string;      // 最小单位整数字符串
  tokenId: string;
  chainId: string;
  toAddress: string;
  db: ReturnType<typeof drizzle>;
  /** 触发审批的原因（写入 reason 便于后台展示，如 destination_not_whitelisted） */
  triggerReason?: string;
}): Promise<ApprovalGateDecision> {
  const { required, withdrawId, userId, amount, tokenId, chainId, toAddress, db, triggerReason } = params;

  const existing = await db
    .select()
    .from(withdrawalApprovals)
    .where(eq(withdrawalApprovals.withdrawId, withdrawId))
    .orderBy(desc(withdrawalApprovals.createdAt))
    .limit(1);

  const record = existing[0];
  if (record) {
    if (record.status === 'APPROVE') return { decision: 'allow', approvalId: record.approvalId };
    if (record.status === 'REJECT') {
      return { decision: 'rejected', approvalId: record.approvalId, reason: record.reason ?? '审批被拒绝' };
    }
    return {
      decision: 'pending',
      approvalId: record.approvalId,
      status: 'WAIT',
      stage: record.approver1 ? 'PARTIAL' : 'WAIT',
      message: record.approver1
        ? '已有一位审批人同意，等待第二位审批人'
        : '出金待人工审批（需两位审批人同意）',
    };
  }

  if (!required) return { decision: 'allow' };

  const created = await createApprovalRequest({
    withdrawId, userId, amount, tokenId, chainId, toAddress, db,
    ...(triggerReason ? { triggerReason } : {}),
  });

  return {
    decision: 'pending',
    approvalId: created.approvalId,
    status: 'WAIT',
    stage: 'WAIT',
    message: '出金已提交人工审批（需两位审批人同意）',
  };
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
