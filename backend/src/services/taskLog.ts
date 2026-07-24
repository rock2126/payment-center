/**
 * Task Log Service — 统一链上任务编排/审计层（需求文档 V2.0 §5 状态机 + §8.3）
 *
 * 所有链上动作（归集/跨链/发币/回收/结算/返佣/活动）在「即将发起」时 createTask，
 * 广播后 markProcessing，确认后 markConfirmed，失败 markFailed（自动排程 3/5/10min 重试）。
 * 3 次重试仍失败 → status=4 人工复核 + Lark 告警 + 账本回滚（出金类 unfreeze）。
 *
 * 设计要点：作为编排层，不替代各业务表自身状态；db 由调用方传入（与 ledger.ts 一致）。
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import { chainTaskLog, type ChainTask } from '../database/privy-schema';
import { unfreezeBalance } from './ledger';
import type { Env } from '../index';

type DB = ReturnType<typeof drizzle>;

/** 数值状态机 */
export const TaskStatus = {
  PENDING: 0,
  PROCESSING: 1,
  CONFIRMED: 2,
  FAILED: 3,
  MANUAL_REVIEW: 4,
} as const;

export type TaskType =
  | 'collection' | 'bridge' | 'issue' | 'recycle' | 'settle' | 'rebate' | 'activity';

/** 3 阶梯重试间隔：3min / 5min / 10min */
const RETRY_LADDER_MS = [3 * 60_000, 5 * 60_000, 10 * 60_000];
const MAX_RETRIES = 3;

/** 异常告警 Lark webhook（复用运营告警机器人；默认生产群，非生产环境用 env.TASK_ALERT_WEBHOOK_URL 覆盖） */
export const TASK_ALERT_WEBHOOK =
  'https://open.larksuite.com/open-apis/bot/v2/hook/5bb8d4c7-a0f3-4d9c-8c1e-caab1783febc';

/** 按环境解析任务告警 webhook：env.TASK_ALERT_WEBHOOK_URL 未配置时回落生产默认群 */
export function resolveTaskAlertWebhook(env?: Env): string {
  return (env as any)?.TASK_ALERT_WEBHOOK_URL || TASK_ALERT_WEBHOOK;
}

export async function sendTaskAlert(text: string, webhookUrl: string = TASK_ALERT_WEBHOOK): Promise<void> {
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    });
    if (!res.ok) console.error(`[TaskLog] Lark alert failed: ${res.status}`);
  } catch (err) {
    console.error('[TaskLog] Failed to send Lark alert:', err);
  }
}

export function genTaskNo(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).slice(2, 10).toUpperCase();
  return `CTL${ts}${rand}`;
}

export interface CreateTaskParams {
  taskNo?: string;
  userId?: string | null;
  taskType: TaskType;
  signProvider: 'privy' | 'safeheron';
  fromAddr?: string;
  toAddr?: string;
  amount: string;
  currency: 'USDC' | 'MUSD';
  txHash?: string;
  refTable?: string;
  refId?: string;
  tokenId?: string;
  chainId?: string;
  metadata?: Record<string, unknown>;
}

/** 创建任务（status=0 pending） */
export async function createTask(db: DB, p: CreateTaskParams): Promise<string> {
  const taskNo = p.taskNo ?? genTaskNo();
  const now = Date.now();
  await db.insert(chainTaskLog).values({
    taskNo,
    userId: p.userId ?? null,
    taskType: p.taskType,
    signProvider: p.signProvider,
    fromAddr: p.fromAddr ?? null,
    toAddr: p.toAddr ?? null,
    amount: p.amount,
    currency: p.currency,
    txHash: p.txHash ?? null,
    status: TaskStatus.PENDING,
    retryCount: 0,
    refTable: p.refTable ?? null,
    refId: p.refId ?? null,
    tokenId: p.tokenId ?? null,
    chainId: p.chainId ?? null,
    metadata: p.metadata ? JSON.stringify(p.metadata) : null,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoNothing();
  return taskNo;
}

/** 已提交上链、等待确认（status=1） */
export async function markProcessing(db: DB, taskNo: string, txHash?: string): Promise<void> {
  await db.update(chainTaskLog).set({
    status: TaskStatus.PROCESSING,
    txHash: txHash ?? undefined,
    nextRetryAt: null,
    updatedAt: Date.now(),
  }).where(eq(chainTaskLog.taskNo, taskNo));
}

/** 链上确认成功（status=2） */
export async function markConfirmed(db: DB, taskNo: string, txHash?: string): Promise<void> {
  const now = Date.now();
  await db.update(chainTaskLog).set({
    status: TaskStatus.CONFIRMED,
    txHash: txHash ?? undefined,
    nextRetryAt: null,
    confirmedAt: now,
    updatedAt: now,
  }).where(eq(chainTaskLog.taskNo, taskNo));
}

/**
 * 失败处理（status=3）。按 retryCount 排程下次重试；达上限 → status=4 + 告警 + 回滚。
 */
export async function markFailed(db: DB, taskNo: string, error: string, env?: Env): Promise<void> {
  const rows = await db.select().from(chainTaskLog).where(eq(chainTaskLog.taskNo, taskNo)).limit(1);
  const task = rows[0];
  if (!task) return;

  const newRetryCount = (task.retryCount ?? 0) + 1;
  const now = Date.now();

  if (newRetryCount >= MAX_RETRIES) {
    // 终态：转人工复核 + 告警 + 账本回滚
    await db.update(chainTaskLog).set({
      status: TaskStatus.MANUAL_REVIEW,
      retryCount: newRetryCount,
      abnormal: true,
      lastError: error,
      nextRetryAt: null,
      updatedAt: now,
    }).where(eq(chainTaskLog.taskNo, taskNo));

    await rollbackTask(db, { ...task, retryCount: newRetryCount }, `auto-retry exhausted: ${error}`);
    await sendTaskAlert(
      `🚨 任务异常转人工\n任务号: ${taskNo}\n类型: ${task.taskType}\n签名方: ${task.signProvider}\n金额: ${task.amount} ${task.currency}\n错误: ${error}`,
      resolveTaskAlertWebhook(env),
    );
  } else {
    // 排程下次重试（存 next_retry_at，cron 到点重派）
    await db.update(chainTaskLog).set({
      status: TaskStatus.FAILED,
      retryCount: newRetryCount,
      lastError: error,
      nextRetryAt: now + RETRY_LADDER_MS[newRetryCount - 1]!,
      updatedAt: now,
    }).where(eq(chainTaskLog.taskNo, taskNo));
  }
}

/**
 * 记录失败但不进入共享重试队列（status=3, next_retry_at=null）。
 * 用于自身已有重试机制的流程（如入金 cron 每分钟重扫 + KV 去重），仅做审计留痕。
 */
export async function markFailedFinal(db: DB, taskNo: string, error: string): Promise<void> {
  await db.update(chainTaskLog).set({
    status: TaskStatus.FAILED,
    lastError: error,
    nextRetryAt: null,
    updatedAt: Date.now(),
  }).where(eq(chainTaskLog.taskNo, taskNo));
}

/** 重试 sweep 专用：置 processing 并 retryCount++（重派前调用） */
export async function beginRetry(db: DB, taskNo: string): Promise<ChainTask | null> {
  const rows = await db.select().from(chainTaskLog).where(eq(chainTaskLog.taskNo, taskNo)).limit(1);
  const task = rows[0];
  if (!task) return null;
  await db.update(chainTaskLog).set({
    status: TaskStatus.PROCESSING,
    nextRetryAt: null,
    updatedAt: Date.now(),
  }).where(eq(chainTaskLog.taskNo, taskNo));
  return task;
}

/**
 * 账本回滚：仅出金/扣费类（已 freeze）调 unfreezeBalance。
 * 入账类（deposit/issue）无 freeze，回滚为 no-op，仅标记 rolledBack。
 */
export async function rollbackTask(db: DB, task: ChainTask, reason: string): Promise<void> {
  if (task.rolledBack) return;
  try {
    const isWithdrawalClass = task.taskType === 'recycle';
    if (isWithdrawalClass && task.userId && task.tokenId && task.chainId && task.refId) {
      await unfreezeBalance({
        userId: task.userId,
        tokenId: task.tokenId,
        chainId: task.chainId,
        amount: task.amount,
        withdrawalId: task.refId,
        failReason: reason,
        db,
      });
    }
  } catch (err) {
    console.error(`[TaskLog] rollbackTask failed for ${task.taskNo}:`, err);
  } finally {
    await db.update(chainTaskLog).set({ rolledBack: true, updatedAt: Date.now() })
      .where(eq(chainTaskLog.taskNo, task.taskNo));
  }
}
