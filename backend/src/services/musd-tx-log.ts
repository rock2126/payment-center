/**
 * MUSD 链上交易记录（musd_transactions）统一写入 + 状态推进
 *
 * 供管理后台 GET /assets/musd/transactions 消费。三个入口：
 *   1) recordMusdTx          — musd.ts 各上链函数广播后立即落一条 on_chain_confirming
 *                              （失败静默吞掉，绝不阻断铸造/销毁/转账主流程）
 *   2) confirmPendingMusdTxs — cron：轮询非终态记录，getSignatureStatuses 推进到
 *                              confirmed / confirmation_failed，并回填 gasFee（SOL）
 *   3) backfillMusdIssuanceTxs — cron：Safeheron 入金发放不走 musd.ts（issueMusdToUser），
 *                              从 musd_deposit（status=confirmed 且有 musd_tx_hash）回填
 *
 * 状态机（与表注释对齐）：
 *   on_chain_confirming → confirmed（链上 confirmed/finalized）
 *                       → confirmation_failed（链上返回 err，或超时未见签名——blockhash 已过期）
 */

import { Connection } from '@solana/web3.js';
import { drizzle } from 'drizzle-orm/d1';
import { and, eq, inArray, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import { musdTransactions, musdTasks } from '../database/privy-schema';
import { musdDeposits } from '../database/safeheron-schema';
import { getPlatformWallet, PlatformWalletType } from './platform-wallet';
import type { Env } from '../index';

/** 单轮最多推进的 pending 记录数（getSignatureStatuses 单次上限 256，取保守值） */
const CONFIRM_BATCH_LIMIT = 50;
/** 广播后超过该时长仍查不到签名 → blockhash 必然已过期，判 confirmation_failed */
const CONFIRM_TIMEOUT_MS = 30 * 60 * 1000;
/** 单轮回填条数上限（存量分多轮补齐；D1 单条 insert，不受绑定参数限制） */
const BACKFILL_SCAN_LIMIT = 50;

export interface RecordMusdTxEntry {
  /** Solana 交易签名（唯一键，重复写入幂等忽略） */
  signature: string;
  /** 发起地址；铸造（mint）传 null */
  fromAddress?: string | null;
  /** 接收地址；销毁（burn）传 null */
  toAddress?: string | null;
  /** 交易数量，MUSD 微单位（6 位精度整数） */
  amountMicro: bigint | string;
  /** 可选业务审计 Memo；通常由 LD 结算 MPC payout 写入 */
  memo?: string | null;
  tradeAccountId?: string | null;
  relatedOrderId?: string | null;
  status?: 'on_chain_confirming' | 'confirmed' | 'confirmation_failed';
  /** 业务类型 issue/recycle/treasury_topup/trade_settlement/agent_rebate/activity/adjustment/other；缺省 null，由 cron 分类 */
  type?: string | null;
  /** 交易时间 ms，缺省取当前时间 */
  tradedAt?: number;
}

/**
 * 广播后落一条交易记录。任何异常只打日志，不向上抛——
 * 记账失败不能影响链上主流程（签名已广播，资金操作已发生）。
 */
export async function recordMusdTx(env: Env, entry: RecordMusdTxEntry): Promise<void> {
  try {
    if (!env.D1_SAFEHERON_DATABASE) return;
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    await db.insert(musdTransactions).values({
      signature: entry.signature,
      txHash: entry.signature,
      fromAddress: entry.fromAddress ?? null,
      toAddress: entry.toAddress ?? null,
      amount: entry.amountMicro.toString(),
      memo: entry.memo ?? null,
      tradeAccountId: entry.tradeAccountId ?? null,
      relatedOrderId: entry.relatedOrderId ?? null,
      status: entry.status ?? 'on_chain_confirming',
      type: entry.type ?? null,
      tradedAt: entry.tradedAt ?? Date.now(),
    }).onConflictDoNothing();
  } catch (e: any) {
    console.error(`[MusdTxLog] record failed sig=${entry.signature}: ${e.message}`, e);
  }
}

/**
 * 推进非终态记录：链上查签名状态，confirmed/finalized → confirmed（回填 gasFee），
 * err → confirmation_failed；超过 30 分钟仍无踪迹 → confirmation_failed。
 */
export async function confirmPendingMusdTxs(
  env: Env,
): Promise<{ scanned: number; confirmed: number; failed: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, confirmed: 0, failed: 0 };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  const pending = await db.select().from(musdTransactions)
    .where(inArray(musdTransactions.status, ['pending_packing', 'packing_success', 'on_chain_confirming']))
    .limit(CONFIRM_BATCH_LIMIT).all();
  if (pending.length === 0) return { scanned: 0, confirmed: 0, failed: 0 };

  const connection = new Connection(`https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`, 'confirmed');
  const sigs = pending.map((p) => p.signature);
  const statuses = await connection.getSignatureStatuses(sigs, { searchTransactionHistory: true });

  let confirmed = 0;
  let failed = 0;
  for (let i = 0; i < pending.length; i++) {
    const row = pending[i]!;
    const s = statuses.value[i];
    try {
      if (s?.err) {
        await db.update(musdTransactions)
          .set({ status: 'confirmation_failed', updatedAt: Date.now() })
          .where(eq(musdTransactions.id, row.id));
        failed++;
        console.warn(`[MusdTxLog] confirmation_failed sig=${row.signature} err=${JSON.stringify(s.err)}`);
      } else if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') {
        // 回填 gasFee / 链上时间（拿不到也照常翻 confirmed）
        let gasFee: string | null = null;
        let tradedAt = row.tradedAt;
        try {
          const tx = await connection.getTransaction(row.signature, { maxSupportedTransactionVersion: 0 });
          if (tx?.meta?.fee != null) gasFee = (tx.meta.fee / 1e9).toFixed(9);
          if (tx?.blockTime) tradedAt = tx.blockTime * 1000;
        } catch { /* gasFee 缺省 null */ }
        await db.update(musdTransactions)
          .set({ status: 'confirmed', gasFee, tradedAt, updatedAt: Date.now() })
          .where(eq(musdTransactions.id, row.id));
        confirmed++;
      } else if (Date.now() - row.createdAt > CONFIRM_TIMEOUT_MS) {
        await db.update(musdTransactions)
          .set({ status: 'confirmation_failed', updatedAt: Date.now() })
          .where(eq(musdTransactions.id, row.id));
        failed++;
        console.warn(`[MusdTxLog] confirmation timeout sig=${row.signature} (created ${new Date(row.createdAt).toISOString()})`);
      }
      // 其余：仍在确认中，下一轮再看
    } catch (e: any) {
      console.error(`[MusdTxLog] confirm update failed sig=${row.signature}: ${e.message}`, e);
    }
  }
  return { scanned: pending.length, confirmed, failed };
}

/**
 * 回填 Safeheron 入金发放（musd_manager → 用户 MUSD 钱包）：
 * musd_deposit 确认后有真实链上签名（musd_tx_hash），但该链路不经过 musd.ts，
 * 这里增量搬进 musd_transactions（直接 confirmed；gasFee 由 Safeheron 代付，留空）。
 */
export async function backfillMusdIssuanceTxs(env: Env): Promise<{ scanned: number; inserted: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, inserted: 0 };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  // 增量：只取尚未搬入 musd_transactions 的确认发放（关联子查询，天然幂等）
  const deposits = await db.select({
    musdTxHash: musdDeposits.musdTxHash,
    musdAddress: musdDeposits.musdAddress,
    amount: musdDeposits.amount,
    tradeAccountId: musdDeposits.tradeAccountId,
    relatedOrderId: musdDeposits.depositTxHash,
    confirmedAt: musdDeposits.confirmedAt,
    createdAt: musdDeposits.createdAt,
  }).from(musdDeposits)
    .where(and(
      eq(musdDeposits.status, 'confirmed'),
      isNotNull(musdDeposits.musdTxHash),
      notExists(
        db.select({ one: sql`1` }).from(musdTransactions)
          .where(eq(musdTransactions.signature, musdDeposits.musdTxHash)),
      ),
    ))
    .orderBy(musdDeposits.id)
    .limit(BACKFILL_SCAN_LIMIT).all();
  if (deposits.length === 0) return { scanned: 0, inserted: 0 };

  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER).catch(() => null);
  const managerAddress = manager?.address ?? null;

  let inserted = 0;
  for (const d of deposits) {
    // musd_deposit.amount 是人类可读单位（如 "10.000000"），转微单位
    const amountMicro = Math.round(Number(d.amount) * 1_000_000).toString();
    const tradedAt = d.confirmedAt instanceof Date ? d.confirmedAt.getTime()
      : d.createdAt instanceof Date ? d.createdAt.getTime() : Date.now();
    await recordMusdTx(env, {
      signature: d.musdTxHash!,
      fromAddress: managerAddress,
      toAddress: d.musdAddress,
      amountMicro,
      tradeAccountId: d.tradeAccountId,
      relatedOrderId: d.relatedOrderId,
      status: 'confirmed',
      tradedAt,
    });
    inserted++;
  }
  if (inserted > 0) console.log(`[MusdTxLog] backfilled ${inserted} issuance tx(s) from musd_deposit`);
  return { scanned: deposits.length, inserted };
}

/**
 * 回填 Safeheron 侧全部 MUSD 流水（safeheron_transactions，coin=MUSD）：
 * 覆盖入金发放（musd_manager）、结算盈利（musd_ld）、代理返佣（musd_agent）、
 * 活动支出（musd_activity）——这些平台钱包转出都走 Safeheron，不经过 musd.ts。
 * NOT EXISTS 增量；Treasury 自动补水按 tx_key 直接落 treasury_topup，其他类型留 null
 * 由 classifyMusdTxTypes 统一分类。
 */
export async function backfillSafeheronMusdTxs(env: Env): Promise<{ inserted: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { inserted: 0 };
  const now = Date.now();
  const r = await env.D1_SAFEHERON_DATABASE.prepare(`
    INSERT INTO musd_transactions (signature, tx_hash, from_address, to_address, amount, status, type, traded_at, created_at, updated_at)
    SELECT sf.tx_hash, sf.tx_hash,
           CASE WHEN sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
                THEN COALESCE(NULLIF(?2, ''), sf.from_address) ELSE sf.from_address END,
           CASE WHEN sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
                THEN COALESCE((
                  SELECT pw.address
                  FROM musd_treasury_topup_records tr
                  JOIN platform_wallets pw ON pw.type = tr.wallet_type
                  WHERE tr.customer_ref_id = sf.tx_key
                  ORDER BY CASE WHEN pw.status = 'active' THEN 0 ELSE 1 END, pw.id DESC
                  LIMIT 1
                ), sf.to_address)
                ELSE sf.to_address END,
           CAST(CAST(ROUND(CAST(sf.amount AS REAL) * 1000000) AS INTEGER) AS TEXT),
           CASE sf.status WHEN 'success' THEN 'confirmed' WHEN 'failed' THEN 'confirmation_failed'
                          WHEN 'rejected' THEN 'confirmation_failed' ELSE 'on_chain_confirming' END,
           CASE WHEN sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\' THEN 'treasury_topup' ELSE NULL END,
           sf.updated_at, ?1, ?1
    FROM safeheron_transactions sf
    WHERE sf.coin LIKE '%MUSD%' AND sf.tx_hash IS NOT NULL AND sf.tx_hash != ''
      AND NOT EXISTS (SELECT 1 FROM musd_transactions t WHERE t.signature = sf.tx_hash)
    LIMIT 50
  `).bind(now, env.MUSD_TREASURY_WALLET_ADDRESS ?? '').run();
  const inserted = r.meta.changes ?? 0;
  if (inserted > 0) console.log(`[MusdTxLog] backfilled ${inserted} Safeheron MUSD tx(s)`);
  return { inserted };
}

/** 单轮最多补查的 gasFee 缺失记录数（每条一次 getTransaction RPC 调用，控制预算） */
const GAS_BACKFILL_BATCH_LIMIT = 30;

/**
 * 补齐 gasFee 缺失的 confirmed 记录：backfillMusdIssuanceTxs / backfillSafeheronMusdTxs
 * 都是直接落 status=confirmed（不经过 confirmPendingMusdTxs 的轮询），gasFee 从落库起
 * 就永远是 null——但这些签名本身是真实上链交易，链上确实有手续费（2026-07-10 用户反馈：
 * Solscan 上能查到 0.000005 SOL 的真实 fee，后台却显示 --）。这里补一轮，逻辑与
 * confirmPendingMusdTxs 回填 gasFee 那段一致，只是数据源换成「已 confirmed 但 gasFee 为
 * null」而不是「未终态」。
 *
 * 按 updated_at 升序（最久没试过的优先）：查不到就顺手刷新 updated_at 让它排到队尾，
 * 避免某些确实查不到的老签名（如超出 Ankr 保留窗口）每轮都占着配额、卡住后面能查到的。
 */
export async function backfillMissingGasFees(env: Env): Promise<{ scanned: number; filled: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { scanned: 0, filled: 0 };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);

  const rows = await db.select().from(musdTransactions)
    .where(and(eq(musdTransactions.status, 'confirmed'), isNull(musdTransactions.gasFee)))
    .orderBy(musdTransactions.updatedAt)
    .limit(GAS_BACKFILL_BATCH_LIMIT).all();
  if (rows.length === 0) return { scanned: 0, filled: 0 };

  const connection = new Connection(`https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`, 'confirmed');
  let filled = 0;
  for (const row of rows) {
    try {
      const tx = await connection.getTransaction(row.signature, { maxSupportedTransactionVersion: 0 });
      if (tx?.meta?.fee != null) {
        await db.update(musdTransactions)
          .set({ gasFee: (tx.meta.fee / 1e9).toFixed(9), updatedAt: Date.now() })
          .where(eq(musdTransactions.id, row.id));
        filled++;
      } else {
        await db.update(musdTransactions).set({ updatedAt: Date.now() }).where(eq(musdTransactions.id, row.id));
      }
    } catch (e: any) {
      console.error(`[MusdTxLog] gasFee backfill failed sig=${row.signature}: ${e.message}`);
      await db.update(musdTransactions).set({ updatedAt: Date.now() }).where(eq(musdTransactions.id, row.id)).catch(() => {});
    }
  }
  if (filled > 0) console.log(`[MusdTxLog] backfilled gasFee for ${filled}/${rows.length} tx(s)`);
  return { scanned: rows.length, filled };
}

/**
 * 给未分类交易分类，并纠正历史上被归为 other 的 Treasury 自动补水（一次 UPDATE）：
 *   safeheron_transactions.tx_key 以 musdtopup_ 开头 → treasury_topup（Treasury 自动补水）
 *     ——Safeheron 原始流水的 from_address 可能为空，to_address 是 accountKey；这里按
 *     Treasury 环境配置 + topup 业务单 wallet_type → platform_wallets.address 回填真实地址。
 *   safeheron_transactions.tx_key 以 adjust_ 开头 → adjustment（调账，无论正负方向）
 *     ——法币入金(fiat_deposit)/出金(fiat_withdrawal) 和资金调账(adjustment) 都走同一个
 *     musd_manager 钱包，仅凭地址无法区分；调账在 platform-payout.ts createTransaction
 *     时把 txKey 落成 `adjust_${requestId}`（见 privy-routes.ts changeType=6/3 两处），
 *     这里通过 txKey 前缀把它从"入金/出金"里挑出来，而不是笼统归为 issue/recycle。
 *   from=musd_agent → agent_rebate（代理商返佣提现）
 *   from=musd_activity → activity（活动支出）
 *   用户 ↔ musd_ld（交易盈亏/库存费/手续费合并结算）→ trade_settlement（交易结算）
 *   to IS NULL（burn）/ to=musd_manager（出金回收）→ recycle（回收）
 *   from IS NULL（mint）/ from=musd_manager（入金发放）→ issue（发放）
 *   其余（用户间划转、平台内部调拨）→ other
 */
export async function classifyMusdTxTypes(env: Env): Promise<{ classified: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { classified: 0 };

  const [manager, ld, agent, activity] = await Promise.all([
    getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER).catch(() => null),
    getPlatformWallet(env, PlatformWalletType.MUSD_LD).catch(() => null),
    getPlatformWallet(env, PlatformWalletType.MUSD_AGENT).catch(() => null),
    getPlatformWallet(env, PlatformWalletType.MUSD_ACTIVITY).catch(() => null),
  ]);
  // 平台钱包未配置时用占位符（不可能匹配任何地址），保证 SQL 绑定位齐全
  const addr = (w: { address?: string | null } | null, ph: string) => w?.address || ph;

  const r = await env.D1_SAFEHERON_DATABASE.prepare(`
    UPDATE musd_transactions SET type = CASE
        WHEN EXISTS (
          SELECT 1 FROM safeheron_transactions sf
          WHERE sf.tx_hash = musd_transactions.signature AND sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
        ) THEN 'treasury_topup'
        WHEN EXISTS (
          SELECT 1 FROM safeheron_transactions sf
          WHERE sf.tx_hash = musd_transactions.signature AND sf.tx_key LIKE 'adjust\\_%' ESCAPE '\\'
        ) THEN 'adjustment'
        WHEN from_address = ?1 THEN 'agent_rebate'
        WHEN from_address = ?2 THEN 'activity'
        WHEN (from_address = ?4 AND to_address IS NOT NULL AND to_address NOT IN (?1, ?2, ?3, ?4))
          OR (to_address = ?4 AND from_address IS NOT NULL AND from_address NOT IN (?1, ?2, ?3, ?4))
          THEN 'trade_settlement'
        WHEN to_address IS NULL OR to_address = ?3 THEN 'recycle'
        WHEN from_address IS NULL OR from_address = ?3 THEN 'issue'
        ELSE 'other' END,
      from_address = CASE WHEN EXISTS (
          SELECT 1 FROM safeheron_transactions sf
          WHERE sf.tx_hash = musd_transactions.signature AND sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
        ) THEN COALESCE(NULLIF(?6, ''), from_address) ELSE from_address END,
      to_address = CASE WHEN EXISTS (
          SELECT 1 FROM safeheron_transactions sf
          WHERE sf.tx_hash = musd_transactions.signature AND sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
        ) THEN COALESCE((
          SELECT pw.address
          FROM safeheron_transactions sf
          JOIN musd_treasury_topup_records tr ON tr.customer_ref_id = sf.tx_key
          JOIN platform_wallets pw ON pw.type = tr.wallet_type
          WHERE sf.tx_hash = musd_transactions.signature
            AND sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
          ORDER BY CASE WHEN pw.status = 'active' THEN 0 ELSE 1 END, pw.id DESC
          LIMIT 1
        ), to_address) ELSE to_address END,
      updated_at = ?5
    WHERE type IS NULL OR (
      EXISTS (
        SELECT 1 FROM safeheron_transactions sf
        WHERE sf.tx_hash = musd_transactions.signature AND sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
      ) AND (
        type IS NOT 'treasury_topup'
        OR from_address IS NOT COALESCE(NULLIF(?6, ''), from_address)
        OR to_address IS NOT COALESCE((
          SELECT pw.address
          FROM safeheron_transactions sf
          JOIN musd_treasury_topup_records tr ON tr.customer_ref_id = sf.tx_key
          JOIN platform_wallets pw ON pw.type = tr.wallet_type
          WHERE sf.tx_hash = musd_transactions.signature
            AND sf.tx_key LIKE 'musdtopup\\_%' ESCAPE '\\'
          ORDER BY CASE WHEN pw.status = 'active' THEN 0 ELSE 1 END, pw.id DESC
          LIMIT 1
        ), to_address)
      )
    )
  `).bind(
    addr(agent, '__NO_AGENT__'),
    addr(activity, '__NO_ACTIVITY__'),
    addr(manager, '__NO_MANAGER__'),
    addr(ld, '__NO_LD__'),
    Date.now(),
    env.MUSD_TREASURY_WALLET_ADDRESS ?? '',
  ).run();
  const classified = r.meta.changes ?? 0;
  if (classified > 0) console.log(`[MusdTxLog] classified ${classified} tx type(s)`);
  return { classified };
}

// ════════════════════════════════════════════════════════════════
// musd_tasks（发放/回收任务）——概览 KPI / 持有列表 / 任务明细的数据源
//   mint（发放）：唯一来源是 musd_deposit（所有发放路径——Safeheron 正常发放、
//                bridge、手动补单——都先写 musd_deposit），由 cron 增量同步，
//                避免在多个发放调用点重复落任务导致双计。
//   burn（回收）：出金回收(transferMusd)/划转销毁(burnMusdDirect) 广播时落任务
//                （见 musd.ts），状态由 cron 从 musd_transactions 按 txHash 推进。
// ════════════════════════════════════════════════════════════════

export interface RecordMusdTaskEntry {
  /** 确定性任务ID（幂等键），如 `burn:{signature}` */
  taskId: string;
  type: 'mint' | 'burn';
  userId?: string | null;
  userAddress?: string | null;
  txHash?: string | null;
  amountMicro: bigint | string;
  relatedOrderId?: string | null;
  status?: string;
  executedAt?: number | null;
}

/** 落一条发放/回收任务。幂等（taskId 唯一）、失败不抛，不阻断链上主流程。 */
export async function recordMusdTask(env: Env, t: RecordMusdTaskEntry): Promise<void> {
  try {
    if (!env.D1_SAFEHERON_DATABASE) return;
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    await db.insert(musdTasks).values({
      taskId: t.taskId,
      type: t.type,
      userId: t.userId ?? null,
      userAddress: t.userAddress ?? null,
      txHash: t.txHash ?? null,
      amount: t.amountMicro.toString(),
      relatedOrderId: t.relatedOrderId ?? null,
      status: t.status ?? 'on_chain_confirming',
      executedAt: t.executedAt ?? null,
    }).onConflictDoNothing();
  } catch (e: any) {
    console.error(`[MusdTxLog] recordTask failed taskId=${t.taskId}: ${e.message}`, e);
  }
}

/**
 * cron：同步 musd_tasks（五条原生 SQL，各一次 D1 round-trip）
 *   1) mint 增量插入：musd_deposit → 'mint:{depositTxHash}' 任务（含历史存量，50 条/轮）
 *   2) burn 增量插入：musd_transactions(type='recycle') → 'burn:{signature}' 任务。
 *      兜底所有回收路径（出金金库分支 handleUserPrivyTransfer 不落任务，只写
 *      musd_transactions）；广播点已落任务的（transferMusd/burnMusdDirect）靠
 *      task_id 幂等跳过。此路径无单号/用户ID，仅用户地址。
 *   3) mint 状态推进：musd_deposit 状态翻转（pending→confirmed/failed）回写任务 + txHash
 *   4) burn 单号升级：requestId → 出金链上 hash（safeheron_transactions webhook 回填后）
 *   5) burn 状态推进：按 txHash 从 musd_transactions 同步终态 + 执行时间
 */
export async function syncMusdTasks(env: Env): Promise<{ mintInserted: number; burnInserted: number; mintUpdated: number; burnOrderUpgraded: number; burnPromoted: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { mintInserted: 0, burnInserted: 0, mintUpdated: 0, burnOrderUpgraded: 0, burnPromoted: 0 };
  const d1 = env.D1_SAFEHERON_DATABASE;
  const now = Date.now();

  // 1) mint 增量插入（musd_deposit.amount 是人类可读单位 → 微单位；状态映射到任务状态机）
  const ins = await d1.prepare(`
    INSERT INTO musd_tasks (task_id, related_order_id, user_id, user_address, type, tx_hash, amount, status, executed_at, created_at, updated_at)
    SELECT 'mint:' || md.deposit_tx_hash, md.deposit_tx_hash, md.trade_account_id, md.musd_address, 'mint', md.musd_tx_hash,
           CAST(CAST(ROUND(CAST(md.amount AS REAL) * 1000000) AS INTEGER) AS TEXT),
           CASE md.status WHEN 'confirmed' THEN 'confirmed' WHEN 'failed' THEN 'confirmation_failed' ELSE 'on_chain_confirming' END,
           md.confirmed_at, ?1, ?1
    FROM musd_deposit md
    WHERE md.musd_issued = 1
      AND md.status != 'merged'
      AND NOT EXISTS (SELECT 1 FROM musd_tasks mt WHERE mt.task_id = 'mint:' || md.deposit_tx_hash)
    LIMIT 50
  `).bind(now).run();

  // 2) burn 增量插入（musd_transactions.amount 已是微单位；含历史存量，50 条/轮）
  //    user_id 用 musd_deposit(用户地址↔trade_account_id) 反查——钱包映射在 KV，
  //    但持有 MUSD 的用户必然有过发放记录；
  //    related_order_id 用幂等键 kv_store 反查：出金回收 'musdreclaim:{单号}'→txHash，
  //    结算扣费 'usertransfer:{结算单号}'→txHash（KV 是 D1 适配，两类键都在 kv_store 表）
  //    （30 天 TTL，cron 每分钟跑足够新鲜；过期的历史单号无处可查，留空）
  const insBurn = await d1.prepare(`
    INSERT INTO musd_tasks (task_id, related_order_id, user_id, user_address, type, tx_hash, amount, status, executed_at, created_at, updated_at)
    SELECT 'burn:' || t.signature,
           COALESCE(
             (SELECT REPLACE(k.key, 'musdreclaim:', '') FROM kv_store k
               WHERE k.key LIKE 'musdreclaim:%' AND k.value = t.signature LIMIT 1),
             (SELECT REPLACE(k.key, 'usertransfer:', '') FROM kv_store k
               WHERE k.key LIKE 'usertransfer:%' AND k.value = t.signature LIMIT 1)
           ),
           (SELECT md.trade_account_id FROM musd_deposit md
             WHERE md.musd_address = t.from_address AND md.trade_account_id IS NOT NULL
             ORDER BY md.created_at DESC LIMIT 1),
           t.from_address, 'burn', t.signature, t.amount,
           CASE t.status WHEN 'confirmed' THEN 'confirmed' WHEN 'confirmation_failed' THEN 'confirmation_failed' ELSE 'on_chain_confirming' END,
           t.traded_at, ?1, ?1
    FROM musd_transactions t
    WHERE t.type = 'recycle'
      AND NOT EXISTS (SELECT 1 FROM musd_tasks mt WHERE mt.task_id = 'burn:' || t.signature)
    LIMIT 50
  `).bind(now).run();

  // 3) mint 状态推进（发放确认/失败后回写；txHash 由 webhook/对账回填到 musd_deposit）
  const upd = await d1.prepare(`
    UPDATE musd_tasks SET
      status = CASE (SELECT md.status FROM musd_deposit md WHERE 'mint:' || md.deposit_tx_hash = musd_tasks.task_id)
                 WHEN 'confirmed' THEN 'confirmed' WHEN 'failed' THEN 'confirmation_failed' ELSE musd_tasks.status END,
      tx_hash = COALESCE((SELECT md.musd_tx_hash FROM musd_deposit md WHERE 'mint:' || md.deposit_tx_hash = musd_tasks.task_id), tx_hash),
      executed_at = COALESCE((SELECT md.confirmed_at FROM musd_deposit md WHERE 'mint:' || md.deposit_tx_hash = musd_tasks.task_id), executed_at),
      updated_at = ?1
    WHERE type = 'mint'
      AND status IN ('pending_packing', 'packing_success', 'on_chain_confirming')
      AND (SELECT md.status FROM musd_deposit md WHERE 'mint:' || md.deposit_tx_hash = musd_tasks.task_id) IN ('confirmed', 'failed')
  `).bind(now).run();

  // 3.5) burn 单号补愈：cron 兜底插入可能跑在广播点写 KV/任务之前（竞态落成 NULL 后
  //      广播点 onConflictDoNothing 补不进去），从 kv_store 幂等键按 txHash 回填
  await d1.prepare(`
    UPDATE musd_tasks SET
      related_order_id = COALESCE(
        (SELECT REPLACE(k.key, 'musdreclaim:', '') FROM kv_store k
          WHERE k.key LIKE 'musdreclaim:%' AND k.value = musd_tasks.tx_hash LIMIT 1),
        (SELECT REPLACE(k.key, 'usertransfer:', '') FROM kv_store k
          WHERE k.key LIKE 'usertransfer:%' AND k.value = musd_tasks.tx_hash LIMIT 1)
      ),
      updated_at = ?1
    WHERE type = 'burn' AND related_order_id IS NULL AND tx_hash IS NOT NULL
      AND created_at > ?1 - 35 * 86400000
      AND EXISTS (SELECT 1 FROM kv_store k
        WHERE (k.key LIKE 'musdreclaim:%' OR k.key LIKE 'usertransfer:%')
          AND k.value = musd_tasks.tx_hash)
  `).bind(now).run();

  // 4) burn 单号升级：出金回收的 related_order_id 从 requestId(UUID) 升级为出金链上 hash，
  //    与 mint 行（related=入金链上hash）口径对齐。出金 hash 由 Safeheron webhook 回填到
  //    safeheron_transactions（tx_key='withdraw:{requestId}'），到位即替换；
  //    Privy 出金通道/结算扣收无此映射，保持原值
  const updOrder = await d1.prepare(`
    UPDATE musd_tasks SET
      related_order_id = (SELECT sf.tx_hash FROM safeheron_transactions sf
        WHERE sf.tx_key = 'withdraw:' || musd_tasks.related_order_id
          AND sf.tx_hash IS NOT NULL AND sf.tx_hash != ''),
      updated_at = ?1
    WHERE type = 'burn' AND related_order_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM safeheron_transactions sf
        WHERE sf.tx_key = 'withdraw:' || musd_tasks.related_order_id
          AND sf.tx_hash IS NOT NULL AND sf.tx_hash != '')
  `).bind(now).run();

  // 4.4) Java 管理钱包发放任务（法币入金 mint:gift_* / 正向调账 mint:adjust_*）hash/状态回填。
  //      两者均由 changeType=6 直接写 safeheron_transactions，不经过 musd_deposit。
  await d1.prepare(`
    UPDATE musd_tasks SET
      tx_hash = COALESCE((SELECT sf.tx_hash FROM safeheron_transactions sf
        WHERE 'mint:' || sf.tx_key = musd_tasks.task_id
          AND sf.tx_hash IS NOT NULL AND sf.tx_hash != ''), tx_hash),
      status = CASE (SELECT sf.status FROM safeheron_transactions sf
                 WHERE 'mint:' || sf.tx_key = musd_tasks.task_id)
                 WHEN 'success' THEN 'confirmed'
                 WHEN 'failed' THEN 'confirmation_failed'
                 WHEN 'rejected' THEN 'confirmation_failed'
                 ELSE musd_tasks.status END,
      executed_at = CASE WHEN (SELECT sf.status FROM safeheron_transactions sf
                            WHERE 'mint:' || sf.tx_key = musd_tasks.task_id) = 'success'
                         THEN COALESCE(executed_at, (SELECT sf.updated_at FROM safeheron_transactions sf
                           WHERE 'mint:' || sf.tx_key = musd_tasks.task_id))
                         ELSE executed_at END,
      updated_at = ?1
    WHERE (musd_tasks.task_id LIKE 'mint:gift_%' OR musd_tasks.task_id LIKE 'mint:adjust_%')
      AND musd_tasks.status IN ('pending_packing', 'packing_success', 'on_chain_confirming')
      AND EXISTS (SELECT 1 FROM safeheron_transactions sf
        WHERE 'mint:' || sf.tx_key = musd_tasks.task_id
          AND ((sf.tx_hash IS NOT NULL AND sf.tx_hash != '') OR sf.status IN ('success', 'failed', 'rejected')))
  `).bind(now).run();

  // 4.5) 出金失败退回任务（mint:musd-refund:{requestId}）hash/状态回填：
  //      退回走 Safeheron 异步提交，广播点落任务时无链上 hash，这里按
  //      safeheron_transactions(tx_key='musd-refund:{requestId}') 回填 hash 并推进终态
  //      （success→confirmed，failed/rejected→confirmation_failed）
  await d1.prepare(`
    UPDATE musd_tasks SET
      tx_hash = COALESCE((SELECT sf.tx_hash FROM safeheron_transactions sf
        WHERE sf.tx_key = 'musd-refund:' || musd_tasks.related_order_id
          AND sf.tx_hash IS NOT NULL AND sf.tx_hash != ''), tx_hash),
      status = CASE (SELECT sf.status FROM safeheron_transactions sf
                 WHERE sf.tx_key = 'musd-refund:' || musd_tasks.related_order_id)
                 WHEN 'success' THEN 'confirmed'
                 WHEN 'failed' THEN 'confirmation_failed'
                 WHEN 'rejected' THEN 'confirmation_failed'
                 ELSE musd_tasks.status END,
      updated_at = ?1
    WHERE musd_tasks.task_id LIKE 'mint:musd-refund:%'
      AND musd_tasks.status IN ('pending_packing', 'packing_success', 'on_chain_confirming')
      AND EXISTS (SELECT 1 FROM safeheron_transactions sf
        WHERE sf.tx_key = 'musd-refund:' || musd_tasks.related_order_id
          AND ((sf.tx_hash IS NOT NULL AND sf.tx_hash != '') OR sf.status IN ('success', 'failed', 'rejected')))
  `).bind(now).run();

  // 4.6) 出金失败退回任务 executed_at 自愈回填：4.5 推终态时 musd_transactions 的链上时间
  //      （traded_at，由 Safeheron 流水回填步骤写入）可能还没就绪，这里每轮补挂——
  //      管理后台「发放/回收明细」的时间列即 executed_at，缺失会显示"–"
  await d1.prepare(`
    UPDATE musd_tasks SET
      executed_at = (SELECT t.traded_at FROM musd_transactions t WHERE t.signature = musd_tasks.tx_hash),
      updated_at = ?1
    WHERE musd_tasks.task_id LIKE 'mint:musd-refund:%'
      AND musd_tasks.executed_at IS NULL
      AND musd_tasks.tx_hash IS NOT NULL AND musd_tasks.tx_hash != ''
      AND EXISTS (SELECT 1 FROM musd_transactions t
        WHERE t.signature = musd_tasks.tx_hash AND t.traded_at IS NOT NULL)
  `).bind(now).run();

  // 5) burn 状态推进（musd_transactions 终态由 confirmPendingMusdTxs 维护）
  const prom = await d1.prepare(`
    UPDATE musd_tasks SET
      status = (SELECT t.status FROM musd_transactions t WHERE t.signature = musd_tasks.tx_hash),
      executed_at = COALESCE((SELECT t.traded_at FROM musd_transactions t WHERE t.signature = musd_tasks.tx_hash), executed_at),
      updated_at = ?1
    WHERE type = 'burn'
      AND status IN ('pending_packing', 'packing_success', 'on_chain_confirming')
      AND tx_hash IS NOT NULL
      AND (SELECT t.status FROM musd_transactions t WHERE t.signature = musd_tasks.tx_hash) IN ('confirmed', 'confirmation_failed')
  `).bind(now).run();

  const r = {
    mintInserted: ins.meta.changes ?? 0,
    burnInserted: insBurn.meta.changes ?? 0,
    mintUpdated: upd.meta.changes ?? 0,
    burnOrderUpgraded: updOrder.meta.changes ?? 0,
    burnPromoted: prom.meta.changes ?? 0,
  };
  if (r.mintInserted || r.burnInserted || r.mintUpdated || r.burnOrderUpgraded || r.burnPromoted) console.log(`[MusdTxLog] syncMusdTasks: ${JSON.stringify(r)}`);
  return r;
}
