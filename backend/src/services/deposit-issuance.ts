/**
 * Deposit Issuance Service — 入金发放 MUSD + 归集 USDC（需求文档 V2.0 §4.2 / §2.3）
 *
 * 按「六大平台钱包 + 签名权责」抽象封装入金后两个动作：
 *   1) issueMusdToUser     — MUSD 管理钱包(Safeheron) 1:1 发放 MUSD 给用户（§2.3 入金等额 MUSD 发放 = Safeheron）
 *   2) consolidateUsdc     — 用户子地址(Privy) 归集 USDC 至 USDC 冷钱包（§2.3 用户 USDC 归集 = Privy）
 *
 * 渐进式落地（用户决策「先复用现有地址」）：
 *   - 若已配置专属 Safeheron MUSD 管理钱包（DB/env）→ 走 Safeheron 签名 SPL 转账（目标架构）
 *   - 否则回落到现有温钱包 transferMusdFromWarmVault（保留现网可用）
 *   - 归集目标优先解析 sol_collect(Safeheron SOL 归集钱包) 地址，未配置则回落到 LB_LD_SOL_ADDRESS
 * 待 6 钱包就绪并落库后，无需改业务代码即自动切换到文档合规路径。
 */

import type { Env } from '../index';
import {
  PlatformWalletType,
  getPlatformWallet,
  assertPlatformWalletSigner,
  assertUserAddressSigner,
} from './platform-wallet';
import {
  transferMusdFromWarmVault,
  transferMusdToWarmVault,
  transferMusd,
  sweepUsdcToAddress,
  sweepUsdcToLbLd,
  sweepSplTokenToAddress,
  getUserMusdWallet,
} from './musd';
import { createTransactionService } from './safeheron/transaction.service';

export interface IssueResult {
  txHash: string;
  signer: 'safeheron' | 'warm_vault_fallback';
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
 * 目标：MUSD 管理钱包(Safeheron 签名)；回落：温钱包 SPL 转账。
 *
 * @param amount  MUSD 微单位（6 位精度），与到账 USDC 等额
 */
export async function issueMusdToUser(
  env: Env,
  amount: bigint,
  tradeAccountId: string,
): Promise<IssueResult> {
  if (amount <= 0n) throw new Error('issue amount must be > 0');

  // 1) 解析 MUSD 管理钱包（Safeheron）
  // 仅当配置了【真实 Safeheron accountKey】(safeheronWalletId 或 env) 才走 Safeheron；
  // 否则（如平台钱包仅配了地址=9GCW 占位、无 Safeheron 托管）回落温钱包。不可用内部 walletId 冒充 Safeheron key。
  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER);
  const managerWalletId = manager?.safeheronWalletId ?? env.SAFEHERON_MUSD_MANAGER_WALLET_ID;
  const managerAddress = manager?.address;

  // 2) 用户 MUSD 交易钱包地址（入金 1:1 发放 MUSD 的目标；双钱包拆分，存量用户回退原钱包）
  const userWallet = await getUserMusdWallet(env, tradeAccountId);
  if (!userWallet) throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);

  // 3) 优先 Safeheron 路径（§2.3 入金 MUSD 发放 = Safeheron 签名）
  if (managerWalletId && managerAddress) {
    assertPlatformWalletSigner(PlatformWalletType.MUSD_MANAGER, 'safeheron');
    const txService = createTransactionService(env);
    const tx = await txService.createTransaction({
      walletId: managerWalletId,
      fromAddress: managerAddress,
      toAddress: userWallet.address,
      amount: toHumanAmount(amount),
      coin: 'SOL_MUSD',
      chainType: 'SOL',
      note: `Deposit MUSD issuance for ${tradeAccountId}`,
    });
    console.log(`[Issuance] MUSD issued via Safeheron musd_manager: user=${userWallet.address} amount=${amount} txKey=${tx.txKey}`);
    return { txHash: tx.txHash ?? tx.txKey, signer: 'safeheron' };
  }

  // 4) 回落：温钱包 SPL 转账（现网可用，待专属钱包就绪后自动切换）
  console.warn('[Issuance] musd_manager 未配置，回落到温钱包发放 MUSD（待 6 钱包初始化后自动切换 Safeheron 路径）');
  const sig = await transferMusdFromWarmVault(env, amount, tradeAccountId);
  return { txHash: sig, signer: 'warm_vault_fallback' };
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
    const txHash = await sweepUsdcToAddress(env, amount, tradeAccountId, coldAddress);
    console.log(`[Consolidate] USDC → sol_collect(${coldAddress}) amount=${amount} txHash=${txHash}`);
    return { txHash, destType: 'sol_collect', destAddress: coldAddress };
  }

  // 回落：LB/LD 协议钱包（现网行为，待冷钱包就绪后自动切换）
  const lbLd = (env as any).LB_LD_SOL_ADDRESS as string | undefined;
  if (lbLd) {
    console.warn('[Consolidate] sol_collect 未配置，回落到 LB/LD 钱包归集（待 6 钱包初始化后自动切换冷钱包）');
    const txHash = await sweepUsdcToLbLd(env, amount, tradeAccountId);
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
  const txHash = await sweepSplTokenToAddress(env, SOL_USDT_MINT, amount, tradeAccountId, destAddress);
  console.log(`[Consolidate] USDT → ${destType}(${destAddress}) amount=${amount} txHash=${txHash}`);
  return { txHash, destType, destAddress };
}

export interface RecoverResult {
  txHash: string;
  destType: 'musd_manager' | 'warm_vault_fallback';
  destAddress: string;
}

/**
 * 出金 MUSD 回收：用户 Solana 子地址(Privy 签名) → MUSD 管理钱包（§2.3 出金 MUSD 回收 = Privy）。
 * 目标：musd_manager 平台钱包地址；回落：温钱包。
 *
 * @param amount  MUSD 微单位（6 位精度）
 */
export async function recoverMusdFromUser(
  env: Env,
  amount: bigint | string,
  tradeAccountId: string,
): Promise<RecoverResult> {
  // 回收由用户子地址发起 → 必须 Privy 签名（§2.3 红线）
  assertUserAddressSigner('privy', '出金 MUSD 回收');

  const manager = await getPlatformWallet(env, PlatformWalletType.MUSD_MANAGER);
  const managerAddress = manager?.address;

  if (managerAddress) {
    const txHash = await transferMusd(env, amount, tradeAccountId, managerAddress);
    console.log(`[Recover] MUSD → musd_manager(${managerAddress}) tradeAccountId=${tradeAccountId} amount=${amount} txHash=${txHash}`);
    return { txHash, destType: 'musd_manager', destAddress: managerAddress };
  }

  // 回落：温钱包（现网行为，待 musd_manager 就绪后自动切换）
  console.warn('[Recover] musd_manager 未配置，回落到温钱包回收 MUSD（待 6 钱包初始化后自动切换）');
  const txHash = await transferMusdToWarmVault(env, amount, tradeAccountId);
  return { txHash, destType: 'warm_vault_fallback', destAddress: '' };
}
