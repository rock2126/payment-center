/**
 * Manual Credit Service — 入金补单核心（发 MUSD + 上账 + 审计）
 *
 * 抽取自 musd-routes 的 /api/musd/manual-credit，供以下两处复用，保证「只有一条发币上账路径」：
 *   1) POST /api/musd/manual-credit            （运维直接补发）
 *   2) POST /depositFillOrder/save             （管理后台入金补单表单提交）
 *
 * 闭环：issueMusdToUser（发 MUSD，Safeheron musd_manager，回落温钱包）
 *      → 建 deposits 行（Java trade-core 轮询 getPendingDeposits 上账的背书）
 *      → completeDeposit（deposits.status=completed + user_balances 上账 + ledger 事件）
 *      → musd_deposit 审计 pending（供 Java 轮询 /musd-deposits/pending 回调 trade-core）。
 *
 * musd_tx_hash 的真实链上签名由 webhook 回填（跟自动入金 4 条路径完全一致，见 deposit-monitor.ts）：
 * 发放时 Safeheron createTransaction 只返回内部 txKey，尚无真实 tx hash；这里落库时故意留空
 * （musdTxHash: null, status: pending），等 Safeheron 确认上链后 webhook 按 safeheronTxKey 匹配、
 * 回填真实 txHash 并翻 confirmed。绝不能在这里直接把 txKey 当 tx hash 落库（历史 bug：
 * trade-core 收到的 signature 字段会是 Safeheron 内部 ID 而非可验证的链上签名）。
 *
 * 幂等：以 refTxHash 为唯一键（musd_deposit.depositTxHash）。
 *   - confirmed                    → alreadyDone，不重复发。
 *   - pending 且已有 safeheronTxKey → 409，已发币但尚未 webhook 确认，转人工，绝不自动重发（防双铸）。
 *   - 无行                          → 安全（重）试。
 */

import type { Env } from '../index';
import { completeDeposit } from './ledger';
import { issueMusdToUser } from './deposit-issuance';
import { getUserMusdWallet } from './musd';
import { resolveSourceChainInfo } from '../routes/deposit-monitor';
import { formatBaseUnitsFixed, USDC_DECIMALS } from '../utils/amount';

export interface ManualCreditParams {
  tradeAccountId: string;
  amount: string | number | bigint; // 6 位微单位（如 "21400000" = 21.4 USDC）
  refTxHash: string;
  tokenId?: string;  // 默认 SOL_USDC
  chainId?: string;  // 默认 SOL
  note?: string;
  dryRun?: boolean;  // 仅校验与预览，不占锁、不发币、不写账
}

export interface ManualCreditResult {
  ok: boolean;
  status: number;            // 建议 HTTP 状态码
  alreadyDone?: boolean;
  musdTxHash?: string | null;
  signer?: string;
  depositId?: string;
  error?: string;
  hint?: string;
  dryRun?: boolean;
  preview?: Record<string, unknown>;
}

/**
 * 执行一次入金补单（发币 + 上账）。返回结构化结果，由调用方映射为 HTTP 响应。
 * 不做鉴权 —— 调用方（路由）负责鉴权。
 */
export async function manualCreditMusd(env: Env, params: ManualCreditParams): Promise<ManualCreditResult> {
  const tradeAccountId = params.tradeAccountId;
  const refTxHash = params.refTxHash;
  const tokenId = params.tokenId || 'SOL_USDC';
  const chainId = params.chainId || 'SOL';
  const note = params.note || 'manual-credit remediation';

  if (!tradeAccountId || params.amount == null || !refTxHash) {
    return { ok: false, status: 400, error: 'tradeAccountId, amount, refTxHash are required' };
  }
  let amountBn: bigint;
  try { amountBn = BigInt(params.amount as any); } catch { return { ok: false, status: 400, error: 'amount must be integer microunits' }; }
  if (amountBn <= 0n) return { ok: false, status: 400, error: 'amount must be > 0' };
  if (!env.D1_SAFEHERON_DATABASE) return { ok: false, status: 503, error: 'D1 not configured' };

  const { drizzle } = await import('drizzle-orm/d1');
  const { eq } = await import('drizzle-orm');
  const mdSchema = await import('../database/safeheron-schema');
  const mdDb = drizzle(env.D1_SAFEHERON_DATABASE, { schema: mdSchema });

  // 幂等（以 musd_deposit 行状态为准）
  const existing = await mdDb.select().from(mdSchema.musdDeposits)
    .where(eq(mdSchema.musdDeposits.depositTxHash, refTxHash)).limit(1);
  const existingRow = existing[0];
  if (existingRow?.status === 'confirmed') {
    return { ok: true, status: 200, alreadyDone: true, musdTxHash: existingRow.musdTxHash, depositId: undefined };
  }
  if (existingRow?.safeheronTxKey) {
    return { ok: false, status: 409, error: 'MUSD already issued, awaiting webhook confirmation; needs manual review (do NOT re-run to avoid double-issue)', musdTxHash: existingRow.musdTxHash };
  }
  // 未达最低入金额的累计中入金（musd_issued=0）：达标后随触发笔自动发放，单独补发会双计
  if (existingRow && existingRow.musdIssued === 0) {
    return { ok: false, status: 409, error: '该TxHash为未达最低入金额的累计中入金，累计达标后将自动发放，不可单独补发（防双计）' };
  }

  const musdWallet = await getUserMusdWallet(env, tradeAccountId);
  if (!musdWallet) {
    return { ok: false, status: 400, error: `No MUSD wallet for tradeAccountId=${tradeAccountId}` };
  }

  // trade-core 的回调校验要求 contractAddress 非空（留空会被拒绝、Java 端无限重试）
  const chainLower = ({ SOL: 'solana', ETH: 'ethereum', TRON: 'tron', BSC: 'bsc' } as Record<string, string>)[chainId] ?? chainId.toLowerCase();
  const tokenSymbol = tokenId.split('_').pop() ?? 'USDC';
  const { chainNetwork, contractAddress } = resolveSourceChainInfo(chainLower, tokenSymbol);
  const musdIssueTxKey = `musdissue_${refTxHash.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);

  if (params.dryRun) {
    return {
      ok: true,
      status: 200,
      dryRun: true,
      preview: {
        tradeAccountId,
        amountMicro: amountBn.toString(),
        amount: formatBaseUnitsFixed(amountBn, USDC_DECIMALS),
        tokenId,
        chainId,
        chainNetwork,
        contractAddress,
        musdAddress: musdWallet.address,
        safeheronCustomerRefId: musdIssueTxKey,
        refTxHash,
        sourceTransactionVerified: false,
        mutations: ['issue_musd', 'insert_chain_deposit', 'credit_user_ledger', 'insert_musd_deposit'],
      },
    };
  }

  // 短并发锁（120s）：仅防同一 ref 并发双发
  const lockKey = `musd:mc:lock:${refTxHash}`;
  if (await env.stateStore?.get(lockKey)) {
    return { ok: false, status: 429, error: 'manual-credit in progress for this refTxHash; retry in ~2min' };
  }
  await env.stateStore?.put(lockKey, '1', { expirationTtl: 120 });

  // 抢占入金扫描器的发币去重键（deposit-monitor 按 musd:mint:dedup:{txHash} 幂等）：
  // 补单的是"近期真实交易"时，扫描器稍后扫到同一笔会因 KV 命中而跳过，消除
  // 补单 ↔ 自动上账的双发竞态（扫描器先跑则本函数会被 musd_deposit 幂等/IN_PIPELINE 拦住）。
  await env.stateStore?.put(`musd:mint:dedup:${refTxHash}`, '1', { expirationTtl: 86400 * 7 });

  // 落 pending（唯一键 depositTxHash，重试不会重复插）
  await mdDb.insert(mdSchema.musdDeposits).values({
    tradeAccountId,
    musdAddress: musdWallet.address,
    amount: formatBaseUnitsFixed(amountBn, USDC_DECIMALS),
    coinKey: tokenId,
    depositTxHash: refTxHash,
    safeheronTxKey: musdIssueTxKey,
    chainNetwork,
    contractAddress,
    status: 'pending',
  }).onConflictDoNothing();

  let sig: string | null = null;
  try {
    // 1) 发放 MUSD —— 走规范入金发放路径（Safeheron musd_manager，回落温钱包 SPL 转账）。
    //    此时返回的 txHash 只是 Safeheron 内部 txKey（尚未上链确认），仅用于日志/API 即时反馈，
    //    不落 musd_deposit.musd_tx_hash —— 真实链上签名交给 webhook 回填（见文件头注释）。
    const issued = await issueMusdToUser(env, amountBn, tradeAccountId, musdIssueTxKey);
    sig = issued.txHash;

    // 2) 建 deposits 行 —— Java(trade-core) 靠轮询 getPendingDeposits（读 deposits 表）上账。
    const { getUserSolanaWallet } = await import('./musd');
    const privySchema = await import('../database/privy-schema');
    const uw = await getUserSolanaWallet(env, tradeAccountId);
    if (!uw) throw new Error(`No Privy Solana wallet for tradeAccountId=${tradeAccountId}`);
    // depositId 必须含 refTxHash 的唯一部分。历史 bug：slice(0,16) 对 manual_{userId}_{ts}
    // 形式刚好截掉时间戳 → 同一用户多次补单撞同一 depositId，deposits 审计行被
    // onConflictDoNothing 吞掉（余额上账不受影响，completeDeposit 无条件执行）。
    const depositId = `DEP-MANUAL-${refTxHash}`.slice(0, 64);
    const depDb = drizzle(env.D1_SAFEHERON_DATABASE, { schema: privySchema });
    const nowDt = new Date();
    await depDb.insert(privySchema.chainDeposits).values({
      depositId,
      transactionId: refTxHash,
      userId: tradeAccountId,
      walletId: uw.walletId,
      chainId, tokenId,
      fromAddress: 'external',
      toAddress: uw.address,
      amount: String(params.amount),
      txHash: refTxHash,
      status: 'pending',
      confirmations: 12,
      requiredConfirmations: 12,
      createdAt: nowDt,
      updatedAt: nowDt,
    }).onConflictDoNothing();

    // 3) 上账 + ledger（completeDeposit：deposits.status=completed + user_balances + deposit_completed/trading_enabled 事件）
    const ledgerDb = drizzle(env.D1_SAFEHERON_DATABASE);
    await completeDeposit({ userId: tradeAccountId, depositId, tokenId, chainId, amount: String(params.amount), txHash: refTxHash, env, db: ledgerDb });

    // musd_deposit 留在 pending：真实链上签名到位、状态翻 confirmed 交给 webhook（4.5 节，按 safeheronTxKey 匹配）
    // 或每分钟兜底轮询（musd-deposit-reconcile.ts）完成，不在此处提前落 confirmed。

    await env.stateStore?.delete(lockKey);
    console.log(`[ManualCredit] ✅ user=${tradeAccountId} amount=${params.amount} ${tokenId} signer=${issued.signer} txKey=${sig} deposit=${depositId} ref=${refTxHash} note=${note}`);
    return { ok: true, status: 200, musdTxHash: sig, signer: issued.signer, depositId };
  } catch (err: any) {
    // 释放锁以便重试。若已发币（sig 非空），safeheronTxKey 已落库 → 下次命中 409 转人工，不会重复发。
    await env.stateStore?.delete(lockKey);
    console.error(`[ManualCredit] ❌ user=${tradeAccountId} ref=${refTxHash} sig=${sig ?? 'none'}:`, err);
    return {
      ok: false, status: 500, error: err.message, musdTxHash: sig,
      hint: sig ? 'MUSD issued but crediting failed; inspect before retry' : 'issuance failed before sending; safe to retry',
    };
  }
}
