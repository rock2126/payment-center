/**
 * Task Log Query Routes — 任务日志溯源（需求文档 V2.0 §7.7）
 *
 * 按 任务编号 / Tx哈希 / 用户UID 精准查询全链路链上任务日志。
 * 鉴权：挂载处统一加 requireAdminAuth（见 index.ts）。
 *
 * GET /admin/task-log?taskNo=&txHash=&userId=&taskType=&status=&signProvider=&abnormal=&limit=&offset=
 * GET /admin/task-log/:taskNo   — 单条任务详情
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { and, eq, desc, sql } from 'drizzle-orm';
import type { Env } from '../index';
import { chainTaskLog } from '../database/privy-schema';

const app = new Hono<{ Bindings: Env }>();

const STATUS_LABEL: Record<number, string> = {
  0: 'pending', 1: 'processing', 2: 'confirmed', 3: 'failed', 4: 'manual_review',
};

function decorate(row: any) {
  return {
    ...row,
    statusLabel: STATUS_LABEL[row.status as number] ?? String(row.status),
    metadata: row.metadata ? safeParse(row.metadata) : null,
  };
}
function safeParse(s: string) { try { return JSON.parse(s); } catch { return s; } }

/** 多维度查询任务日志 */
app.get('/', async (c) => {
  const env = c.env;
  if (!env.D1_SAFEHERON_DATABASE) return c.json({ success: false, msg: 'D1 未配置' }, 503);
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  const q = c.req.query();
  const conds: any[] = [];
  if (q.taskNo)       conds.push(eq(chainTaskLog.taskNo, q.taskNo));
  if (q.txHash)       conds.push(eq(chainTaskLog.txHash, q.txHash));
  if (q.userId)       conds.push(eq(chainTaskLog.userId, q.userId));
  if (q.taskType)     conds.push(eq(chainTaskLog.taskType, q.taskType));
  if (q.signProvider) conds.push(eq(chainTaskLog.signProvider, q.signProvider));
  if (q.status !== undefined && q.status !== '') conds.push(eq(chainTaskLog.status, Number(q.status)));
  if (q.abnormal === 'true') conds.push(eq(chainTaskLog.abnormal, true));

  const limit = Math.min(Number(q.limit) || 50, 200);
  const offset = Number(q.offset) || 0;
  const where = conds.length ? and(...conds) : undefined;

  const [rows, totalRow] = await Promise.all([
    db.select().from(chainTaskLog).where(where).orderBy(desc(chainTaskLog.createdAt)).limit(limit).offset(offset),
    db.select({ n: sql<number>`count(*)` }).from(chainTaskLog).where(where),
  ]);

  return c.json({
    success: true,
    data: { total: totalRow[0]?.n ?? 0, limit, offset, records: rows.map(decorate) },
  });
});

/** 状态机统计（后台概览：各状态/异常任务计数） */
app.get('/stats', async (c) => {
  const env = c.env;
  if (!env.D1_SAFEHERON_DATABASE) return c.json({ success: false, msg: 'D1 未配置' }, 503);
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const byStatus = await db
    .select({ status: chainTaskLog.status, n: sql<number>`count(*)` })
    .from(chainTaskLog).groupBy(chainTaskLog.status);
  const abnormal = await db
    .select({ n: sql<number>`count(*)` }).from(chainTaskLog).where(eq(chainTaskLog.abnormal, true));
  return c.json({
    success: true,
    data: {
      byStatus: byStatus.map(r => ({ status: r.status, statusLabel: STATUS_LABEL[r.status as number], count: r.n })),
      abnormalCount: abnormal[0]?.n ?? 0,
    },
  });
});

/** 单条任务详情（按 taskNo） */
app.get('/:taskNo', async (c) => {
  const env = c.env;
  if (!env.D1_SAFEHERON_DATABASE) return c.json({ success: false, msg: 'D1 未配置' }, 503);
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const taskNo = c.req.param('taskNo');
  const rows = await db.select().from(chainTaskLog).where(eq(chainTaskLog.taskNo, taskNo)).limit(1);
  if (!rows.length) return c.json({ success: false, msg: 'task not found' }, 404);
  return c.json({ success: true, data: decorate(rows[0]) });
});

export default app;
