/**
 * Settlement Routes — 交易平仓结算（需求文档 V2.0 §4.4）
 *
 * 由 Java 交易系统在平仓清算后调用（鉴权：TRADE_SERVICE_API_KEY / ADMIN_API_KEY）。
 *
 * POST /api/settlement/charge  — 用户亏损/手续费/库存费：用户(Privy) → LD 结算钱包
 * POST /api/settlement/payout  — 用户交易盈利：LD 结算钱包(Safeheron) → 用户
 *
 * 签名权责（§2.3）：扣费 = Privy（用户子地址转出）；发放 = Safeheron（LD 钱包转出）。
 *
 * ⚠️ 契约变更（2026-07）：/payout 的 settlementId 从「可选」改为「**必填**」，
 * 它是结算发放的幂等键（chain_task_log.task_no 唯一索引 + Safeheron customerRefId）。
 * 不带 settlementId 的旧调用会收到 400。/charge 的 settlementId 仍可选，但传了就会去重。
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import type { Env } from '../index';
import { verifyServiceKey } from '../middleware/service-auth';
import { PlatformWalletType } from '../services/platform-wallet';
import { chargeMusdToPlatform, payoutMusdFromPlatform } from '../services/platform-payout';
import { createTask, markProcessing, markConfirmed, markFailed, TaskStatus } from '../services/taskLog';
import { getAvailableBalance, updateUserBalance } from '../services/ledger';
import { chainTaskLog } from '../database/privy-schema';

const app = new Hono<{ Bindings: Env }>();

const MUSD_TOKEN_ID = 'SOL_MUSD';

/**
 * 金额归一化为微单位(6 位精度)字符串。
 *
 * 只接受十进制整数或最多 6 位小数（"1234" / "12.34"），且全程走字符串/BigInt——
 * 原实现对含小数点的走 parseFloat、不含小数点的走 BigInt，两个解析器对同一字符串
 * （如 "0x10"、"1e3"）给出不同结果；并且 parseFloat 在非法输入时给 NaN，
 * BigInt(Math.round(NaN)) 会抛，把请求打成 500 而不是明确的 400。
 * 解析不了一律抛 InvalidAmountError，由路由转 400。
 */
class InvalidAmountError extends Error {}

function toMicro(amount: string): string {
  const raw = String(amount ?? '').trim();
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(raw);
  if (!m) {
    throw new InvalidAmountError(`amount 格式非法（只接受十进制整数或最多 6 位小数）: ${raw.slice(0, 32)}`);
  }
  const frac = (m[2] ?? '').padEnd(6, '0');
  return (BigInt(m[1]!) * 1_000_000n + BigInt(frac)).toString();
}

/** settlementId → chain_task_log.task_no（唯一键，充当结算幂等键） */
function settlementTaskNo(direction: 'payout' | 'charge', settlementId: string): string {
  const sanitized = settlementId.replace(/[^a-zA-Z0-9_-]/g, '');
  return `STL${direction === 'payout' ? 'P' : 'C'}_${sanitized}`.slice(0, 60);
}

app.use('*', async (c, next) => {
  if (!(await verifyServiceKey(c))) return c.json({ success: false, msg: 'Unauthorized' }, 401);
  return next();
});

const CHARGE_TYPES = ['loss', 'fee', 'inventory'] as const;
type ChargeType = typeof CHARGE_TYPES[number];

/**
 * 扣费：亏损 / 手续费 / 库存费 → LD 结算钱包（Privy 签名从用户子地址转出）
 * body: { tradeAccountId, amount, type, settlementId? }
 */
app.post('/charge', async (c) => {
  try {
    const body = await c.req.json<{ tradeAccountId?: string; amount?: string; type?: ChargeType; settlementId?: string }>();
    const { tradeAccountId, amount, type, settlementId } = body;
    if (!tradeAccountId || !amount) return c.json({ success: false, msg: 'tradeAccountId 与 amount 必填' }, 400);
    if (!type || !CHARGE_TYPES.includes(type)) {
      return c.json({ success: false, msg: `type 必须为 ${CHARGE_TYPES.join('/')}` }, 400);
    }

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    let micro: string;
    try {
      micro = toMicro(String(amount));
    } catch (e: any) {
      if (e instanceof InvalidAmountError) return c.json({ success: false, msg: e.message }, 400);
      throw e;
    }

    // 幂等：settlementId 在 charge 侧仍为可选（不改 Java 现有契约），但一旦传了就按它去重，
    // 避免同一笔扣费被重试成两次扣款。未传 settlementId → 保持原行为（随机 taskNo，不去重）。
    const chargeTaskNo = settlementId && String(settlementId).trim()
      ? settlementTaskNo('charge', String(settlementId).trim())
      : undefined;
    if (chargeTaskNo) {
      const [priorCharge] = await db.select().from(chainTaskLog).where(eq(chainTaskLog.taskNo, chargeTaskNo)).limit(1);
      if (priorCharge) {
        console.warn(`[Settlement] charge duplicate settlementId=${settlementId} priorStatus=${priorCharge.status}`);
        if (priorCharge.txHash) {
          return c.json({
            success: true, duplicate: true,
            data: { txHash: priorCharge.txHash, taskNo: chargeTaskNo, type, settlementId, status: priorCharge.status },
          });
        }
        return c.json({
          success: false, duplicate: true,
          msg: `settlementId=${settlementId} 的扣费已在处理中或已失败（status=${priorCharge.status}），请勿重复提交`,
          data: { taskNo: chargeTaskNo, settlementId, status: priorCharge.status },
        }, 409);
      }
    }

    // §4.4：校验用户 MUSD 账本余额充足（业务账本前置校验，避免链上失败）
    const available = await getAvailableBalance({ userId: tradeAccountId, tokenId: MUSD_TOKEN_ID, db });
    if (BigInt(available) < BigInt(micro)) {
      return c.json({ success: false, msg: `MUSD 余额不足：可用 ${available}，需 ${micro}` }, 400);
    }

    // taskNo 由 settlementId 派生（若有）→ 下次重试能被上面的 prior 检查命中
    const taskNo = await createTask(db, {
      ...(chargeTaskNo ? { taskNo: chargeTaskNo } : {}),
      taskType: 'settle', signProvider: 'privy', userId: tradeAccountId,
      amount: micro, currency: 'MUSD', chainId: 'SOL',
      refTable: 'settlement', refId: settlementId,
      metadata: { direction: 'charge', tradeAccountId, amount, type },
    });

    try {
      // 传 micro（纯整数字符串）而不是原始 amount：platform-payout 的 normalizeToBaseUnits
      // 按「含小数点=人类可读，纯整数=微单位」区分，原来直接传 amount 时 "12" 会被当成
      // 12 微单位（0.000012 MUSD）上链，而账本按 toMicro 扣了 12 MUSD —— 相差 1e6。
      const result = await chargeMusdToPlatform(c.env, PlatformWalletType.MUSD_LD, tradeAccountId, micro, settlementId);
      await markConfirmed(db, taskNo, result.txHash); // Privy SPL 广播即确认
      // §4.4：扣费成功后更新业务账本（扣减用户 MUSD）
      await updateUserBalance({
        userId: tradeAccountId, tokenId: MUSD_TOKEN_ID, chainId: 'SOL',
        delta: `-${micro}`, txHash: result.txHash, db,
        meta: { source: 'settlement_charge', type, settlementId },
      });
      return c.json({ success: true, data: { ...result, taskNo, type, settlementId: settlementId ?? null } });
    } catch (err: any) {
      await markFailed(db, taskNo, err.message, c.env);
      return c.json({ success: false, msg: err.message, data: { taskNo } }, 500);
    }
  } catch (error: any) {
    console.error('[Settlement] charge error:', error);
    return c.json({ success: false, msg: error.message }, 500);
  }
});

/**
 * 发放：交易盈利 → 用户（Safeheron 从 LD 结算钱包转出）
 * body: { tradeAccountId, amount, settlementId }   ← settlementId 现在**必填**
 *
 * ⚠️ 幂等（2026-07 修正）：settlementId 原来可选且从不参与去重，Java 侧一次超时重试
 * 就会从 MUSD_LD 金库重复发放一次。现在：
 *   1. settlementId 必填，作为唯一幂等键；
 *   2. 调 Safeheron 之前先往 chain_task_log 抢占一行（task_no 唯一索引 = 结算级唯一约束），
 *      抢不到即判定重复请求，直接回上一次的结果，绝不二次发起转账；
 *   3. 同一个 settlementId 派生的 txKey 一路传到 payoutMusdFromPlatform，
 *      Safeheron customerRefId 幂等作为第二道防线（放行同 txKey 续单、不会双发）。
 */
app.post('/payout', async (c) => {
  try {
    const body = await c.req.json<{ tradeAccountId?: string; amount?: string; settlementId?: string }>();
    const { tradeAccountId, amount, settlementId } = body;
    if (!tradeAccountId || !amount) return c.json({ success: false, msg: 'tradeAccountId 与 amount 必填' }, 400);
    if (!settlementId || !String(settlementId).trim()) {
      return c.json({ success: false, msg: 'settlementId 必填（结算发放幂等键，防重试双发）' }, 400);
    }

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!);
    let micro: string;
    try {
      micro = toMicro(String(amount));
    } catch (e: any) {
      if (e instanceof InvalidAmountError) return c.json({ success: false, msg: e.message }, 400);
      throw e;
    }

    const taskNo = settlementTaskNo('payout', String(settlementId).trim());
    // Safeheron 幂等键：与 privy-routes 的 settle4_ 约定一致，
    // 便于 /api/v1/transaction/status?requestId=<settlementId> 反查真实 txHash
    const txKey = `settle4_${String(settlementId).replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);

    // ── 幂等抢占：先插 claim 行（task_no 唯一）。插失败 = 已有同 settlementId 的发放 ──
    const now = Date.now();
    try {
      await db.insert(chainTaskLog).values({
        taskNo,
        userId: tradeAccountId,
        taskType: 'settle',
        signProvider: 'safeheron',
        amount: micro,
        currency: 'MUSD',
        status: TaskStatus.PENDING,
        retryCount: 0,
        refTable: 'settlement',
        refId: String(settlementId),
        chainId: 'SOL',
        metadata: JSON.stringify({ direction: 'payout', tradeAccountId, amount, txKey }),
        createdAt: now,
        updatedAt: now,
      });
    } catch {
      // UNIQUE(task_no) 冲突 → 重复结算请求，回上一次的结果，不再发起任何转账
      const [prior] = await db.select().from(chainTaskLog).where(eq(chainTaskLog.taskNo, taskNo)).limit(1);
      console.warn(`[Settlement] payout duplicate settlementId=${settlementId} taskNo=${taskNo} priorStatus=${prior?.status}`);
      if (prior?.txHash) {
        return c.json({
          success: true,
          duplicate: true,
          data: {
            txHash: prior.txHash, walletType: PlatformWalletType.MUSD_LD, toAddress: null,
            taskNo, settlementId, status: prior.status,
          },
        });
      }
      // 上一次还没拿到 txHash（在途或已失败）→ 明确回 409，交给 Java 轮询
      // /api/v1/transaction/status?requestId=<settlementId>，绝不在这里重发
      return c.json({
        success: false,
        duplicate: true,
        msg: `settlementId=${settlementId} 的发放已在处理中或已失败（status=${prior?.status ?? 'unknown'}），请勿重复提交；`
          + `请用 /api/v1/transaction/status?requestId=${settlementId} 查询终态`,
        data: { taskNo, settlementId, status: prior?.status ?? null },
      }, 409);
    }

    try {
      // 同 /charge：传 micro（纯整数）避免 normalizeToBaseUnits 把 "12" 当 12 微单位，
      // 造成链上发放金额与账本记账相差 1e6
      const result = await payoutMusdFromPlatform(
        c.env, PlatformWalletType.MUSD_LD, tradeAccountId, micro, `Trade profit settlement ${settlementId}`, txKey,
      );
      await markProcessing(db, taskNo, result.txHash); // Safeheron：等回调翻 confirmed
      // §4.4：盈利发放后更新业务账本（增加用户 MUSD）
      await updateUserBalance({
        userId: tradeAccountId, tokenId: MUSD_TOKEN_ID, chainId: 'SOL',
        delta: micro, txHash: result.txHash, db,
        meta: { source: 'settlement_payout', settlementId },
      });
      return c.json({ success: true, data: { ...result, taskNo, settlementId } });
    } catch (err: any) {
      // claim 行保留（不删）：同 settlementId 不允许换一条链路重发，
      // 重试必须走 task-retry / 人工核对，避免「失败其实已广播」导致双发
      await markFailed(db, taskNo, err.message, c.env);
      return c.json({ success: false, msg: err.message, data: { taskNo, settlementId } }, 500);
    }
  } catch (error: any) {
    console.error('[Settlement] payout error:', error);
    return c.json({ success: false, msg: error.message }, 500);
  }
});

export default app;
