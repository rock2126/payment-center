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
 * 幂等：以 refTxHash 为唯一键（musd_deposit.depositTxHash）。
 *   - confirmed                  → alreadyDone，不重复发。
 *   - 有 musdTxHash 但未 confirmed → 409，已发币但上账未完成，转人工，绝不自动重发（防双铸）。
 *   - 无行 / pending 且无 musdTxHash → 安全（重）试。
 */

import type { Env } from '../index';
import { completeDeposit } from './ledger';
import { issueMusdToUser } from './deposit-issuance';
import { getUserMusdWallet } from './musd';
import { resolveSourceChainInfo } from '../routes/deposit-monitor';

export interface ManualCreditParams {
  tradeAccountId: string;
  amount: string | number | bigint; // 6 位微单位（如 "21400000" = 21.4 USDC）
  refTxHash: string;
  tokenId?: string;  // 默认 SOL_USDC
  chainId?: string;  // 默认 SOL
  note?: string;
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
  if (existingRow?.musdTxHash) {
    return { ok: false, status: 409, error: 'MUSD already issued but crediting incomplete; needs manual review (do NOT re-run to avoid double-issue)', musdTxHash: existingRow.musdTxHash };
  }

  // 短并发锁（120s）：仅防同一 ref 并发双发
  const lockKey = `musd:mc:lock:${refTxHash}`;
  if (await env.KV?.get(lockKey)) {
    return { ok: false, status: 429, error: 'manual-credit in progress for this refTxHash; retry in ~2min' };
  }
  await env.KV?.put(lockKey, '1', { expirationTtl: 120 });

  const musdWallet = await getUserMusdWallet(env, tradeAccountId);
  if (!musdWallet) {
    await env.KV?.delete(lockKey);
    return { ok: false, status: 400, error: `No MUSD wallet for tradeAccountId=${tradeAccountId}` };
  }

  // trade-core 的回调校验要求 contractAddress 非空（留空会被拒绝、Java 端无限重试）
  const chainLower = ({ SOL: 'solana', ETH: 'ethereum', TRON: 'tron', BSC: 'bsc' } as Record<string, string>)[chainId] ?? chainId.toLowerCase();
  const tokenSymbol = tokenId.split('_').pop() ?? 'USDC';
  const { chainNetwork, contractAddress } = resolveSourceChainInfo(chainLower, tokenSymbol);

  // 落 pending（唯一键 depositTxHash，重试不会重复插）
  await mdDb.insert(mdSchema.musdDeposits).values({
    tradeAccountId,
    musdAddress: musdWallet.address,
    amount: (Number(amountBn) / 1_000_000).toFixed(6),
    coinKey: tokenId,
    depositTxHash: refTxHash,
    chainNetwork,
    contractAddress,
    status: 'pending',
  }).onConflictDoNothing();

  let sig: string | null = null;
  try {
    // 1) 发放 MUSD —— 走规范入金发放路径（Safeheron musd_manager，回落温钱包 SPL 转账）。
    const issued = await issueMusdToUser(env, amountBn, tradeAccountId);
    sig = issued.txHash;
    // 立刻落 musdTxHash：即使后续上账失败，下次也会命中 409 转人工，绝不重复发币。
    await mdDb.update(mdSchema.musdDeposits)
      .set({ musdTxHash: sig })
      .where(eq(mdSchema.musdDeposits.depositTxHash, refTxHash));

    // 2) 建 deposits 行 —— Java(trade-core) 靠轮询 getPendingDeposits（读 deposits 表）上账。
    const { getUserSolanaWallet } = await import('./musd');
    const privySchema = await import('../database/privy-schema');
    const uw = await getUserSolanaWallet(env, tradeAccountId);
    if (!uw) throw new Error(`No Privy Solana wallet for tradeAccountId=${tradeAccountId}`);
    const depositId = `DEP-MANUAL-${refTxHash.slice(0, 16)}`;
    const depDb = drizzle(env.D1_SAFEHERON_DATABASE, { schema: privySchema });
    const nowDt = new Date();
    await depDb.insert(privySchema.deposits).values({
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
    await completeDeposit({ userId: tradeAccountId, depositId, tokenId, chainId, amount: String(params.amount), txHash: refTxHash, db: ledgerDb });

    // 4) 审计 → confirmed（供 Java /musd-deposits/pending 轮询回调 trade-core）
    await mdDb.update(mdSchema.musdDeposits)
      .set({ status: 'confirmed', confirmedAt: new Date() })
      .where(eq(mdSchema.musdDeposits.depositTxHash, refTxHash));

    await env.KV?.delete(lockKey);
    console.log(`[ManualCredit] ✅ user=${tradeAccountId} amount=${params.amount} ${tokenId} signer=${issued.signer} tx=${sig} deposit=${depositId} ref=${refTxHash} note=${note}`);
    return { ok: true, status: 200, musdTxHash: sig, signer: issued.signer, depositId };
  } catch (err: any) {
    // 释放锁以便重试。若已发币（sig 非空），musdTxHash 已落库 → 下次命中 409 转人工，不会重复发。
    await env.KV?.delete(lockKey);
    console.error(`[ManualCredit] ❌ user=${tradeAccountId} ref=${refTxHash} sig=${sig ?? 'none'}:`, err.message);
    return {
      ok: false, status: 500, error: err.message, musdTxHash: sig,
      hint: sig ? 'MUSD issued but crediting failed; inspect before retry' : 'issuance failed before sending; safe to retry',
    };
  }
}
