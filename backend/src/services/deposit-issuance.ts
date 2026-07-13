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
