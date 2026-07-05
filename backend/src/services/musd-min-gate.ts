/**
 * 最低入金累计闸门 — 未达 (交易账户, 链+币种) 累计最低入金额时不发 MUSD
 *
 * 业务规则（资产文档 §4「待上账明细」注释早有此设计，本服务落地）：
 *   - 检测到入金 < 累计最低额：写 musd_deposit 行（musd_issued=0，safeheron_tx_key=null），
 *     不发 MUSD。Java 轮询 /musd-deposits/pending 只取 confirmed，天然不可见；
 *     管理后台「待上账明细」照常可见（pending），符合文档口径。
 *   - 某笔入金使 (本笔 + 此前未发累计) ≥ 最低额：发放**累计总额**的 MUSD（一笔 Safeheron 交易），
 *     此前累计行标记 musd_issued=1 并挂同一 safeheron_tx_key —— webhook/对账按 key 一次性
 *     把所有行翻 confirmed + 回填同一 musdTxHash，Java 按每行各自 amount 上账，总额恰为累计值。
 *
 * 最低额来源：deposit_withdraw_config（Java 定时推送），按 coinKey（如 SOL_USDC）查；
 * 无配置的链币（如 BSC 暂未配置）min=0 → 保持"来一笔发一笔"的原行为。
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, eq, isNull } from 'drizzle-orm';
import { musdDeposits } from '../database/safeheron-schema';
import { loadDepositWithdrawConfig, buildConfigLookup } from './deposit-config';
import { getUserMusdWallet } from './musd';
import { resolveSourceChainInfo } from '../routes/deposit-monitor';
import type { Env } from '../index';

export interface MinGateParams {
  tradeAccountId: string;
  /** 本笔入金微单位（6 位精度） */
  amountMicro: bigint;
  /** 检测链（小写：solana/ethereum/bsc/tron）与币种符号 */
  chain: string;
  symbol: string;
  /** 本笔入金的链上 hash（musd_deposit.deposit_tx_hash 唯一键） */
  depositTxHash: string;
  /** 本次发放的 Safeheron txKey：达标时原子认领累计行（挂 key + 翻 musd_issued=1） */
  safeheronTxKey: string;
}

export interface MinGateResult {
  /** true = 应发放（金额用 totalMicro）；false = 未达累计最低，已落累计行，跳过发放 */
  issue: boolean;
  /** 应发放总额 = 本笔 + 原子认领到的累计行合计（issue=true 时有效） */
  totalMicro: bigint;
  /** 认领到的累计行数（诊断用） */
  claimedCount: number;
  /** 诊断信息 */
  minMicro: bigint;
}

/**
 * 发放前调用。issue=false 时已把本笔写成累计行（幂等），调用方直接跳过发放；
 * issue=true 时调用方按 totalMicro 发放——累计行已**原子认领**（单条条件 UPDATE，
 * 并发两笔同时跨阈值时只有一方能领到，从根上消除累计行双发）。
 * 发放（issueMusdToUser）失败时调用方必须调 rollbackAccumulatedClaim(env, safeheronTxKey)
 * 释放认领，否则累计行会挂在一个不存在的 Safeheron 交易上。
 * 任何内部异常 → 放行（issue=true, total=本笔），绝不因闸门故障卡死正常发币。
 */
export async function musdMinDepositGate(env: Env, p: MinGateParams): Promise<MinGateResult> {
  const passThrough: MinGateResult = {
    issue: true, totalMicro: p.amountMicro, claimedCount: 0, minMicro: 0n,
  };
  try {
    if (!env.D1_SAFEHERON_DATABASE) return passThrough;

    const { coinKey, chainNetwork, contractAddress } = resolveSourceChainInfo(p.chain, p.symbol);

    // 最低额（人类可读 → 微单位）；无配置视为 0（不拦）
    const rows = await loadDepositWithdrawConfig(env);
    const cfg = rows ? buildConfigLookup(rows).byChainToken.get(coinKey) : undefined;
    const minMicro = cfg ? BigInt(Math.round(parseFloat(cfg.minDepositAmount || '0') * 1_000_000)) : 0n;
    if (minMicro <= 0n) return passThrough;

    const db = drizzle(env.D1_SAFEHERON_DATABASE);

    // 预读未发累计（仅作阈值判断；实际并入金额以下方原子认领结果为准）
    const prior = await db.select({ amount: musdDeposits.amount })
      .from(musdDeposits)
      .where(and(
        eq(musdDeposits.tradeAccountId, p.tradeAccountId),
        eq(musdDeposits.coinKey, coinKey),
        eq(musdDeposits.musdIssued, 0),
      )).all();
    const accumulatedMicro = prior.reduce(
      (s, r) => s + BigInt(Math.round(parseFloat(r.amount) * 1_000_000)), 0n);

    if (p.amountMicro + accumulatedMicro >= minMicro) {
      // 原子认领：单条条件 UPDATE（D1 串行执行），并发跨阈值时只有一方能把
      // musd_issued=0 的行翻走；输家 claimed=[]，只发自己本笔，不会双计累计行。
      //
      // 认领行转入终态 status='merged'（并入触发笔，经济上由触发行的累计总额代表）：
      // ⚠️ 不能让认领行挂真实 txKey 走 confirmed——合并发放只有一个链上签名，
      // trade-core 上账按签名幂等，多行同签名回调会被静默去重（实测丢 1.0U 的教训）。
      // Java 只会看到触发行一条（amount=累计总额），单回调单签名。
      // key 记为 merged:{txKey} 保留审计链路，且 webhook/对账的精确匹配不会碰到它。
      const claimed = await db.update(musdDeposits)
        .set({ musdIssued: 1, status: 'merged', safeheronTxKey: `merged:${p.safeheronTxKey}` })
        .where(and(
          eq(musdDeposits.tradeAccountId, p.tradeAccountId),
          eq(musdDeposits.coinKey, coinKey),
          eq(musdDeposits.musdIssued, 0),
        ))
        .returning({ id: musdDeposits.id, amount: musdDeposits.amount });
      const claimedMicro = claimed.reduce(
        (s, r) => s + BigInt(Math.round(parseFloat(r.amount) * 1_000_000)), 0n);
      const totalMicro = p.amountMicro + claimedMicro;
      if (claimed.length > 0) {
        console.log(`[MusdMinGate] ✅ 累计达标，原子认领 ${claimed.length} 行(${claimedMicro} micro) 随本笔发放: ` +
          `user=${p.tradeAccountId} ${coinKey} total=${totalMicro} txKey=${p.safeheronTxKey}`);
      }
      return { issue: true, totalMicro, claimedCount: claimed.length, minMicro };
    }

    // 未达标：落累计行（musd_issued=0，无 safeheronTxKey）。musdAddress 为 NOT NULL，
    // 预解析用户 MUSD 钱包地址（发放时也是它）；解析失败则放行发币，不做累计（保守）。
    const musdWallet = await getUserMusdWallet(env, p.tradeAccountId);
    if (!musdWallet) {
      console.warn(`[MusdMinGate] 无法解析 MUSD 钱包，放行发币: user=${p.tradeAccountId}`);
      return passThrough;
    }
    await db.insert(musdDeposits).values({
      tradeAccountId: p.tradeAccountId,
      musdAddress: musdWallet.address,
      musdTxHash: null,
      amount: (Number(p.amountMicro) / 1_000_000).toFixed(6),
      coinKey,
      depositTxHash: p.depositTxHash,
      safeheronTxKey: null,
      chainNetwork,
      contractAddress,
      status: 'pending',
      musdIssued: 0,
    }).onConflictDoNothing();
    console.log(`[MusdMinGate] ⏸️ 未达累计最低入金，暂不发放: user=${p.tradeAccountId} ${coinKey} ` +
      `本笔=${p.amountMicro} 累计=${p.amountMicro + accumulatedMicro}/${minMicro} tx=${p.depositTxHash.slice(0, 16)}`);
    return { issue: false, totalMicro: p.amountMicro + accumulatedMicro, claimedCount: 0, minMicro };
  } catch (e: any) {
    console.error(`[MusdMinGate] 闸门异常，放行发币: ${e.message}`, e);
    return passThrough;
  }
}

/**
 * 发放（issueMusdToUser）失败时释放原子认领：把挂在该 txKey 上、尚未确认的累计行
 * 恢复为未发状态（musd_issued=0 + 清 key），下笔入金可重新并入。
 * 条件含 musd_tx_hash IS NULL + status='pending'：若 Safeheron 实际已受理（仅调用方
 * 在发放后的其它步骤抛错），webhook 回填后行不满足条件 → 不会误释放导致双发。
 */
export async function rollbackAccumulatedClaim(env: Env, safeheronTxKey: string): Promise<void> {
  if (!env.D1_SAFEHERON_DATABASE) return;
  try {
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    const rows = await db.update(musdDeposits)
      .set({ musdIssued: 0, status: 'pending', safeheronTxKey: null })
      .where(and(
        eq(musdDeposits.safeheronTxKey, `merged:${safeheronTxKey}`),
        eq(musdDeposits.status, 'merged'),
        isNull(musdDeposits.musdTxHash),
      ))
      .returning({ id: musdDeposits.id });
    if (rows.length > 0) console.log(`[MusdMinGate] ↩️ 发放失败，释放 ${rows.length} 条累计行认领: txKey=${safeheronTxKey}`);
  } catch (e: any) {
    // 释放失败：累计行停留在 issued=1 + 无效 txKey → 永不 confirmed，会滞留「待上账明细」
    // 供人工发现处理（不会双发，只会少发），打日志即可。
    console.error(`[MusdMinGate] ❌ 释放认领失败（累计行将滞留待上账明细，需人工处理）: key=${safeheronTxKey}: ${e.message}`, e);
  }
}
