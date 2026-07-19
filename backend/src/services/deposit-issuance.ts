/**
 * Deposit Issuance Service — 入金发放 MUSD + 归集 USDC（需求文档 V2.0 §4.2 / §2.3）
 *
 * 按「六大平台钱包 + 签名权责」抽象封装入金后两个动作：
 *   1) issueMusdToUser     — MUSD 管理钱包(Safeheron) 1:1 发放 MUSD 给用户（§2.3 入金等额 MUSD 发放 = Safeheron）
 *   2) consolidateUsdc     — 用户子地址(Privy) 归集 USDC 至 USDC 冷钱包（§2.3 用户 USDC 归集 = Privy）
 *
 * 发放/回收均要求 MUSD 管理钱包已 provision 独立 Safeheron 托管（safeheronWalletId+address），
 * 未配置直接抛错（温钱包回落已移除）。归集目标优先 sol_collect(Safeheron SOL 归集钱包)，
 * 未配置则回落 LB_LD_SOL_ADDRESS。
 */

import type { Env } from '../index';
import {
  PlatformWalletType,
  getPlatformWallet,
  assertPlatformWalletSigner,
  assertUserAddressSigner,
} from './platform-wallet';
import {
  transferMusd,
  sweepUsdcToAddress,
  sweepUsdcToLbLd,
  sweepSplTokenToAddress,
  getUserMusdWallet,
} from './musd';
import { createTransactionService } from './safeheron/transaction.service';

export interface IssueResult {
  txHash: string;
  signer: 'safeheron';
  musdAddress?: string;   // 发放目标 = 用户 MUSD 交易钱包地址（供 musd_deposit 记录）
  txKey?: string;         // 本次 Safeheron 发放使用的 txKey/customerRefId（供 webhook 确认匹配）
}

export interface ConsolidateResult {
  txHash: string;
  destType: 'sol_collect' | 'lb_ld_fallback';
  destAddress: string;
}

/** 微单位(6 位精度) bigint → Safeheron 人类可读金额字符串 */
function toHumanAmount(baseUnits: bigint): string {
  return (Number(baseUnits) / 1_000_000).toFixed(6);
}

/**
 * 入金 1:1 发放 MUSD 至用户 Solana 子地址。
 * 目标：MUSD 管理钱包(Safeheron 签名)。
 *
 * @param amount  MUSD 微单位（6 位精度），与到账 USDC 等额
 */
export async function issueMusdToUser(
  env: Env,
  amount: bigint,
  tradeAccountId: string,
  txKey?: string,   // 可选：指定 Safeheron txKey/customerRefId（供 webhook 按此确认 musd_deposit）
): Promise<IssueResult> {
  if (amount <= 0n) throw new Error('issue amount must be > 0');

  // 1) 解析 MUSD 管理钱包（必须已 provision 独立 Safeheron 托管）
  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER);
  const managerWalletId = manager?.safeheronWalletId ?? env.SAFEHERON_MUSD_MANAGER_WALLET_ID;
  const managerAddress = manager?.address;
  if (!managerWalletId || !managerAddress) {
    throw new Error('musd_manager 未配置 Safeheron 托管(safeheronWalletId/address)，无法发放 MUSD');
  }

  // 2) 用户 MUSD 交易钱包地址（入金 1:1 发放 MUSD 的目标；双钱包拆分，存量用户回退原钱包）
  const userWallet = await getUserMusdWallet(env, tradeAccountId);
  if (!userWallet) throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);

  // 3) Safeheron 签名发放（§2.3 入金 MUSD 发放 = Safeheron 签名）
  assertPlatformWalletSigner(PlatformWalletType.MUSD_MANAGER, 'safeheron');
  const txService = createTransactionService(env);
  const submitStart = Date.now();
  const tx = await txService.createTransaction({
    ...(txKey ? { txKey } : {}),
    walletId: managerWalletId,
    fromAddress: managerAddress,
    toAddress: userWallet.address,
    amount: toHumanAmount(amount),
    coin: 'MUSD_SPLTOKEN_SOLANA_MAINNET',
    chainType: 'SOL',
    note: `Deposit MUSD issuance for ${tradeAccountId}`,
  });
  const submitMs = Date.now() - submitStart;
  console.log(`[Issuance] MUSD issued via Safeheron musd_manager: user=${userWallet.address} amount=${amount} txKey=${tx.txKey} submitMs=${submitMs}`);
  return { txHash: tx.txHash ?? tx.txKey, signer: 'safeheron', musdAddress: userWallet.address, txKey: tx.txKey };
}

/**
 * 入金后归集用户 Solana 子地址的 USDC 至冷钱包（§2.3 用户 USDC 归集 = Privy 签名）。
 * 目标：sol_collect(Safeheron SOL 归集钱包) 地址；回落：LB_LD_SOL_ADDRESS。
 *
 * @param amount  USDC 微单位（6 位精度）
 * @returns null 表示无可用归集目标（既无冷钱包也无 LB/LD），调用方应跳过
 */
export async function consolidateUsdc(
  env: Env,
  amount: bigint,
  tradeAccountId: string,
): Promise<ConsolidateResult | null> {
  if (amount <= 0n) throw new Error('consolidate amount must be > 0');

  // 归集由用户子地址发起 → 必须 Privy 签名（§2.3 红线）
  assertUserAddressSigner('privy', '用户 USDC 归集');

  const cold = await getPlatformWallet(env, PlatformWalletType.SOL_COLLECT);
  const coldAddress = cold?.address;

  if (coldAddress) {
    const sweepStart = Date.now();
    const txHash = await sweepUsdcToAddress(env, amount, tradeAccountId, coldAddress);
    console.log(`[Consolidate] USDC → sol_collect(${coldAddress}) amount=${amount} txHash=${txHash} submitMs=${Date.now() - sweepStart}`);
    return { txHash, destType: 'sol_collect', destAddress: coldAddress };
  }

  // 回落：LB/LD 协议钱包（现网行为，待冷钱包就绪后自动切换）
  const lbLd = (env as any).LB_LD_SOL_ADDRESS as string | undefined;
  if (lbLd) {
    console.warn('[Consolidate] sol_collect 未配置，回落到 LB/LD 钱包归集（待 6 钱包初始化后自动切换冷钱包）');
    const sweepStart = Date.now();
    const txHash = await sweepUsdcToLbLd(env, amount, tradeAccountId);
    console.log(`[Consolidate] USDC → lb_ld_fallback(${lbLd}) amount=${amount} txHash=${txHash} submitMs=${Date.now() - sweepStart}`);
    return { txHash, destType: 'lb_ld_fallback', destAddress: lbLd };
  }

  console.warn('[Consolidate] 既无 sol_collect 也无 LB_LD_SOL_ADDRESS，跳过归集');
  return null;
}

const SOL_USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

/**
 * 归集 Solana USDT：将用户 Privy 钱包的 USDT 转入 sol_collect(Safeheron SOL 归集钱包) 或 LB/LD 平台钱包。
 * Direct 模式下 MUSD 发放完成后异步调用（与 consolidateUsdc 对称）。
 */
export async function consolidateUsdt(
  env: Env,
  amount: bigint,
  tradeAccountId: string,
): Promise<ConsolidateResult | null> {
  if (amount <= 0n) throw new Error('consolidate amount must be > 0');

  assertUserAddressSigner('privy', '用户 USDT 归集');

  const cold = await getPlatformWallet(env, PlatformWalletType.SOL_COLLECT);
  const destAddress = cold?.address ?? (env as any).LB_LD_SOL_ADDRESS as string | undefined;

  if (!destAddress) {
    console.warn('[Consolidate] USDT: 既无 sol_collect 也无 LB_LD_SOL_ADDRESS，跳过归集');
    return null;
  }

  const destType = cold?.address ? 'sol_collect' : 'lb_ld_fallback';
  const sweepStart = Date.now();
  const txHash = await sweepSplTokenToAddress(env, SOL_USDT_MINT, amount, tradeAccountId, destAddress);
  console.log(`[Consolidate] USDT → ${destType}(${destAddress}) amount=${amount} txHash=${txHash} submitMs=${Date.now() - sweepStart}`);
  return { txHash, destType, destAddress };
}

export interface RecoverResult {
  txHash: string;
  destType: 'musd_manager';
  destAddress: string;
}

/**
 * 出金 MUSD 回收：用户 Solana 子地址(Privy 签名) → MUSD 管理钱包（§2.3 出金 MUSD 回收 = Privy）。
 * 目标：musd_manager 平台钱包地址（必须已配置）。
 *
 * @param amount  MUSD 微单位（6 位精度）
 */
export async function recoverMusdFromUser(
  env: Env,
  amount: bigint | string,
  tradeAccountId: string,
  relatedOrderId?: string | null,
): Promise<RecoverResult> {
  // 回收由用户子地址发起 → 必须 Privy 签名（§2.3 红线）
  assertUserAddressSigner('privy', '出金 MUSD 回收');

  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER);
  const managerAddress = manager?.address;
  if (!managerAddress) {
    throw new Error('musd_manager 未配置地址，无法回收 MUSD');
  }

  const txHash = await transferMusd(env, amount, tradeAccountId, managerAddress, relatedOrderId);
  console.log(`[Recover] MUSD → musd_manager(${managerAddress}) tradeAccountId=${tradeAccountId} amount=${amount} txHash=${txHash}`);
  return { txHash, destType: 'musd_manager', destAddress: managerAddress };
}

export interface WithdrawRefundResult {
  refunded: boolean;
  reason?: string;          // refunded=false 时的原因（幂等跳过/条件不满足）
  retryable?: boolean;      // refunded=false 时：true=条件暂不满足可重试（如回收还在确认中），false=终态不可退
  txKey?: string;           // 退回转账幂等键 musd-refund:{requestId}（Safeheron customerRefId）
  txHash?: string;          // 退回转账链上 hash（Safeheron 异步，提交时可能为空，由 webhook/poller 回填；
                            // Java 需要拿最终 hash 回调 trade-core 时轮询本接口直到非空）
  amountMicro?: string;
  toAddress?: string;
  reclaimTxHash?: string;   // Step1 回收交易 hash（退回依据）
}

/**
 * 出金最终失败后退回 MUSD：MUSD 管理钱包(Safeheron 签名) → 用户 MUSD 钱包，金额=Step1 实际回收量。
 *
 * 背景：/api/v1/withdraw 金库分支 Step1 先把用户 MUSD 回收进 musd_manager，Step2 Safeheron 出金
 * 若终态失败，trade-core 已按 Java 失败回调退回账本余额，但链上 MUSD 停在管理钱包，用户链上
 * 镜像短一笔——这里把回收原路退回（等价一笔发放），Safeheron note 携带回收 hash 与单号供审计。
 *
 * 安全闸门（三层，全部满足才发退回）：
 *   1. 出金记录 withdraw:{requestId} 必须终态 failed/rejected（防止给成功/进行中的出金双花）；
 *      Java 明确放弃的「提交 Safeheron 前持续失败」单（poison 链路）可传 allowUnsubmitted=true，
 *      放行「无出金记录 / 占位行未建成单(safeheron_tx_id 空)」两种未提交形态——配合 /withdraw
 *      入口的「已退回禁止重提」闸门，退回后该单号永久无法再出金，无双花窗口；
 *   2. 必须存在已确认的回收（musd_tasks burn 按单号，回落 KV musdreclaim: 幂等键）；
 *   3. 幂等：musd-refund:{requestId} 已成功建单（safeheron_tx_id 非空）直接短路返回。
 */
export async function refundMusdForFailedWithdrawal(
  env: Env,
  requestId: string,
  opts?: { allowUnsubmitted?: boolean },
): Promise<WithdrawRefundResult> {
  if (!requestId) return { refunded: false, retryable: false, reason: 'requestId required' };
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return { refunded: false, retryable: true, reason: 'D1_SAFEHERON_DATABASE not configured' };

  const refundTxKey = `musd-refund:${requestId}`;

  // 闸门3：幂等短路（已成功提交过退回）。退回交易自身终态失败的不再自动重发（防重复
  // 提交 Safeheron），返回不可重试原因等人工介入。
  const prior = await d1.prepare(
    `SELECT tx_hash, safeheron_tx_id, to_address, amount, status FROM safeheron_transactions WHERE tx_key = ?1`,
  ).bind(refundTxKey).first<{ tx_hash: string | null; safeheron_tx_id: string | null; to_address: string; amount: string; status: string }>();
  if (prior?.safeheron_tx_id) {
    if ((prior.status === 'failed' || prior.status === 'rejected') && !prior.tx_hash) {
      return {
        refunded: false, retryable: false, txKey: refundTxKey,
        reason: `refund tx itself ${prior.status} at Safeheron, manual intervention required`,
      };
    }
    return {
      refunded: true, reason: 'already submitted', txKey: refundTxKey,
      txHash: prior.tx_hash ?? undefined, toAddress: prior.to_address,
    };
  }

  // 闸门1：出金必须终态失败；allowUnsubmitted 额外放行「从未建成单」两种形态
  const wd = await d1.prepare(
    `SELECT status, tx_hash, safeheron_tx_id FROM safeheron_transactions WHERE tx_key = ?1`,
  ).bind(`withdraw:${requestId}`).first<{ status: string; tx_hash: string | null; safeheron_tx_id: string | null }>();
  const terminallyFailed = wd && (wd.status === 'failed' || wd.status === 'rejected');
  const neverSubmitted = (!wd || (!wd.safeheron_tx_id && wd.status === 'pending'));
  if (!terminallyFailed && !(opts?.allowUnsubmitted && neverSubmitted)) {
    if (!wd) return { refunded: false, retryable: false, reason: `withdrawal withdraw:${requestId} not found` };
    return { refunded: false, retryable: false, reason: `withdrawal status=${wd.status}, only failed/rejected is refundable` };
  }

  // 闸门2：定位已确认的回收（金额/用户/原地址）。burn 任务在广播点落库；
  // 漏落时回落 KV 幂等键 + musd_transactions（与 syncMusdTasks 兜底口径一致）。
  let amountMicro: string | undefined;
  let userId: string | null = null;
  let userAddress: string | null = null;
  let reclaimTxHash: string | undefined;

  const burnTask = await d1.prepare(
    `SELECT amount, user_id, user_address, tx_hash, status FROM musd_tasks WHERE type = 'burn' AND related_order_id = ?1 LIMIT 1`,
  ).bind(requestId).first<{ amount: string; user_id: string | null; user_address: string | null; tx_hash: string | null; status: string }>();

  if (burnTask) {
    if (burnTask.status === 'confirmation_failed' || burnTask.status === 'packing_failed') {
      return { refunded: false, retryable: false, reason: `MUSD reclaim ${burnTask.status}, nothing on-chain to refund` };
    }
    if (burnTask.status !== 'confirmed') {
      // 回收还在确认中：可重试原因，下一轮 sweep 再来
      return { refunded: false, retryable: true, reason: `MUSD reclaim not confirmed yet (status=${burnTask.status}), retry later` };
    }
    amountMicro = burnTask.amount;
    userId = burnTask.user_id;
    userAddress = burnTask.user_address;
    reclaimTxHash = burnTask.tx_hash ?? undefined;
  } else {
    const kvHash = await env.KV?.get(`musdreclaim:${requestId}`);
    if (!kvHash) return { refunded: false, retryable: false, reason: 'no MUSD reclaim found for this withdrawal, nothing to refund' };
    const tx = await d1.prepare(
      `SELECT amount, from_address, status FROM musd_transactions WHERE signature = ?1 LIMIT 1`,
    ).bind(kvHash).first<{ amount: string; from_address: string | null; status: string }>();
    if (!tx || tx.status !== 'confirmed') {
      return { refunded: false, retryable: true, reason: `reclaim tx ${kvHash} not confirmed in musd_transactions (status=${tx?.status ?? 'missing'}), retry later` };
    }
    amountMicro = tx.amount;
    userAddress = tx.from_address;
    reclaimTxHash = kvHash;
  }

  if (!amountMicro || BigInt(amountMicro) <= 0n) {
    return { refunded: false, retryable: false, reason: `invalid reclaim amount: ${amountMicro}` };
  }

  // 退回目标：原路退回收款来源地址；缺失时按用户ID解析当前 MUSD 钱包
  let toAddress = userAddress;
  if (!toAddress && userId) {
    const w = await getUserMusdWallet(env, userId);
    toAddress = w?.address ?? null;
  }
  if (!toAddress) return { refunded: false, retryable: false, reason: 'cannot resolve user MUSD address for refund' };

  // MUSD 管理钱包（与 issueMusdToUser 同源：必须已 provision Safeheron 托管）
  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER);
  const managerWalletId = manager?.safeheronWalletId ?? env.SAFEHERON_MUSD_MANAGER_WALLET_ID;
  const managerAddress = manager?.address;
  if (!managerWalletId || !managerAddress) {
    return { refunded: false, retryable: false, reason: 'musd_manager Safeheron wallet not configured' };
  }

  assertPlatformWalletSigner(PlatformWalletType.MUSD_MANAGER, 'safeheron');
  const txService = createTransactionService(env);
  const tx = await txService.createTransaction({
    txKey: refundTxKey,
    walletId: managerWalletId,
    fromAddress: managerAddress,
    toAddress,
    amount: toHumanAmount(BigInt(amountMicro)),
    coin: 'MUSD_SPLTOKEN_SOLANA_MAINNET',
    chainType: 'SOL',
    // note 携带原单号 + 回收 hash（Safeheron note 上限 180 字符，hash 截断即可定位）
    note: `Withdraw failed refund ${requestId} reclaimTx=${(reclaimTxHash ?? '').slice(0, 44)}`,
  });

  // 落发放任务（管理后台「MUSD发放回收」可见）；tx_hash/终态由 syncMusdTasks 按
  // safeheron_transactions(musd-refund:{requestId}) 回填推进
  const { recordMusdTask } = await import('./musd-tx-log');
  await recordMusdTask(env, {
    taskId: `mint:${refundTxKey}`,
    type: 'mint',
    userId,
    userAddress: toAddress,
    amountMicro,
    relatedOrderId: requestId,
    status: 'on_chain_confirming',
  });

  console.log(`[WithdrawRefund] MUSD refund submitted: requestId=${requestId} user=${userId} to=${toAddress} amountMicro=${amountMicro} reclaimTx=${reclaimTxHash} safeheronTxKey=${tx.txKey}`);
  return {
    refunded: true, txKey: refundTxKey, txHash: tx.txHash,
    amountMicro, toAddress, reclaimTxHash,
  };
}

/**
 * 自动补退巡检（每分钟 fast-tasks）：扫描终态失败的出金中「Step1 已确认回收 MUSD、
 * 但尚未成功提交退回」的单子，逐单调 refundMusdForFailedWithdrawal（全幂等）。
 * 不依赖 Java 触发，历史漏退与回调链路故障都由这里兜底。
 */
export async function sweepFailedWithdrawalMusdRefunds(env: Env): Promise<{ scanned: number; refunded: number; skipped: number; errors: number }> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return { scanned: 0, refunded: 0, skipped: 0, errors: 0 };

  // 已成功建单（safeheron_tx_id 非空）视为已退；建单失败的占位行会被重试
  const { results } = await d1.prepare(`
    SELECT REPLACE(sf.tx_key, 'withdraw:', '') AS request_id
    FROM safeheron_transactions sf
    WHERE sf.tx_key LIKE 'withdraw:%'
      AND sf.status IN ('failed', 'rejected')
      AND EXISTS (SELECT 1 FROM musd_tasks mt
        WHERE mt.type = 'burn' AND mt.related_order_id = REPLACE(sf.tx_key, 'withdraw:', ''))
      AND NOT EXISTS (SELECT 1 FROM safeheron_transactions r
        WHERE r.tx_key = 'musd-refund:' || REPLACE(sf.tx_key, 'withdraw:', '')
          AND r.safeheron_tx_id IS NOT NULL)
    LIMIT 5
  `).all<{ request_id: string }>();

  let refunded = 0, skipped = 0, errors = 0;
  for (const row of results ?? []) {
    try {
      const r = await refundMusdForFailedWithdrawal(env, row.request_id);
      if (r.refunded) {
        refunded++;
        console.log(`[WithdrawRefund] sweep refunded requestId=${row.request_id} txKey=${r.txKey} amountMicro=${r.amountMicro}`);
      } else {
        skipped++;
        console.warn(`[WithdrawRefund] sweep skipped requestId=${row.request_id}: ${r.reason}`);
      }
    } catch (e: any) {
      errors++;
      console.error(`[WithdrawRefund] sweep error requestId=${row.request_id}: ${e.message}`, e);
    }
  }
  return { scanned: results?.length ?? 0, refunded, skipped, errors };
}
