/**
 * Platform Payout Service — 平台钱包 MUSD 发放 / 用户 MUSD 扣收（§4.4 / §4.6 / §4.7 / §2.3）
 *
 * 两个核心原语，复用于交易结算、代理返佣、活动奖励：
 *   - payoutMusdFromPlatform  : 平台钱包(Safeheron 签名) → 用户 Solana 子地址（发放）
 *   - chargeMusdToPlatform     : 用户 Solana 子地址(Privy 签名) → 平台钱包（扣收）
 *
 * 签名权责（§2.3 红线，代码层强制）：
 *   - 平台钱包转出 → Safeheron（payoutMusdFromPlatform 内 assertPlatformWalletSigner）
 *   - 用户子地址转出 → Privy（chargeMusdToPlatform 内 assertUserAddressSigner）
 */

import type { Env } from '../index';
import {
  PlatformWalletType,
  getPlatformWallet,
  assertPlatformWalletSigner,
  assertUserAddressSigner,
} from './platform-wallet';
import { transferMusd, getUserMusdWallet, transferMusdFromWarmVault } from './musd';
import { createTransactionService } from './safeheron/transaction.service';

/** 微单位(6 位精度) bigint → Safeheron 人类可读金额字符串 */
function toHumanAmount(baseUnits: bigint): string {
  return (Number(baseUnits) / 1_000_000).toFixed(6);
}

function normalizeToBaseUnits(amount: bigint | string): bigint {
  if (typeof amount === 'bigint') return amount;
  // 字符串：支持「微单位整数」或「人类可读小数」两种；含小数点按人类可读解析
  if (amount.includes('.')) return BigInt(Math.round(parseFloat(amount) * 1_000_000));
  return BigInt(amount);
}

export interface PayoutResult { txHash: string; walletType: PlatformWalletType; toAddress: string; }
export interface ChargeResult { txHash: string; walletType: PlatformWalletType; fromUser: string; }

/**
 * 平台钱包发放 MUSD 给用户（Safeheron 签名）。
 * 用于：交易盈利(musd_ld)、代理返佣(musd_agent)、活动奖励(musd_activity)。
 *
 * @param walletType  发放来源平台钱包（musd_ld | musd_agent | musd_activity）
 * @param amount      MUSD 微单位或人类可读金额
 * @param note        交易备注（审计）
 */
export async function payoutMusdFromPlatform(
  env: Env,
  walletType: PlatformWalletType,
  tradeAccountId: string,
  amount: bigint | string,
  note?: string,
  txKey?: string,   // 幂等键：同 txKey 重复调用直接返回已有交易（防 Java 重试双发）
): Promise<PayoutResult> {
  const baseUnits = normalizeToBaseUnits(amount);
  if (baseUnits <= 0n) throw new Error('payout amount must be > 0');

  // §2.3 红线：平台钱包转出必须 Safeheron 签名
  assertPlatformWalletSigner(walletType, 'safeheron');

  const wallet = await getPlatformWallet(env, walletType);
  // 仅当配置了【真实 Safeheron accountKey】(safeheronWalletId) 才走 Safeheron 分账；
  // 否则（如仅配地址=9GCW 占位、无 Safeheron 托管）回落温钱包发放。不可用内部 walletId 冒充 Safeheron key。
  const walletId = wallet?.safeheronWalletId;
  const fromAddress = wallet?.address;
  if (!walletId || !fromAddress) {
    // 专属平台钱包(musd_agent/musd_activity)尚未 provision → 回落温钱包发放 MUSD
    //（与入金 issueMusdToUser 的 warm_vault_fallback 一致；待钱包初始化后自动切回 Safeheron 分账路径）。
    console.warn(`[Payout] 平台钱包 ${walletType} 未配置，回落温钱包 MUSD 发放：tradeAccountId=${tradeAccountId} amount=${baseUnits}`);
    const sig = await transferMusdFromWarmVault(env, baseUnits, tradeAccountId);
    const u = await getUserMusdWallet(env, tradeAccountId);
    return { txHash: sig, walletType, toAddress: u?.address ?? '' };
  }

  const user = await getUserMusdWallet(env, tradeAccountId);
  if (!user) throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);

  const txService = createTransactionService(env);
  const tx = await txService.createTransaction({
    ...(txKey ? { txKey } : {}),
    walletId,
    fromAddress,
    toAddress: user.address,
    amount: toHumanAmount(baseUnits),
    coin: 'SOL_MUSD',
    chainType: 'SOL',
    note: note ?? `Payout from ${walletType} to ${tradeAccountId}`,
  });

  console.log(`[Payout] ${walletType}(Safeheron) → user=${user.address} amount=${baseUnits} txKey=${tx.txKey}`);
  return { txHash: tx.txHash ?? tx.txKey, walletType, toAddress: user.address };
}

/**
 * 用户扣收 MUSD 至平台钱包（Privy 签名）。
 * 用于：交易亏损/手续费/库存费 → musd_ld。
 *
 * @param walletType  扣收目标平台钱包（musd_ld）
 * @param amount      MUSD 微单位或人类可读金额
 */
export async function chargeMusdToPlatform(
  env: Env,
  walletType: PlatformWalletType,
  tradeAccountId: string,
  amount: bigint | string,
): Promise<ChargeResult> {
  const baseUnits = normalizeToBaseUnits(amount);
  if (baseUnits <= 0n) throw new Error('charge amount must be > 0');

  // §2.3 红线：用户子地址转出必须 Privy 签名
  assertUserAddressSigner('privy', `用户扣收至 ${walletType}`);

  const wallet = await getPlatformWallet(env, walletType);
  const destAddress = wallet?.address;
  if (!destAddress) {
    throw new Error(`平台钱包 ${walletType} 未配置地址，请先初始化 /admin/platform-wallets/init`);
  }

  const txHash = await transferMusd(env, baseUnits, tradeAccountId, destAddress);
  console.log(`[Charge] user=${tradeAccountId}(Privy) → ${walletType}(${destAddress}) amount=${baseUnits} txHash=${txHash}`);
  return { txHash, walletType, fromUser: tradeAccountId };
}
