/**
 * Deposit Tx On-Chain Verify — 入金补单的链上取证校验（Solana）
 *
 * 业务场景（补单唯一入口的安全闸门）：用户在交易所/钱包充值 USDC/USDT 后长时间未上账
 * （检测服务漏抓），客服/财务拿用户提供的真实 TxHash 补单。发币前必须证明两件事：
 *   1) 该 Hash 在链上真实存在、执行成功，且**接收地址属于该交易账户**
 *      （用户 Privy 收款钱包 + user_deposit_addresses 登记的充值地址）；
 *   2) 该 Hash **没执行过上账**（deposits 已 completed 或 musd_deposit 已发币均算已执行）。
 *
 * 仅支持 Solana（base58 签名）；EVM/TRON hash 由调用方决定是否放行（当前保持原行为）。
 * 供 /depositFillOrder/validateTxHash（预校验）与 /depositFillOrder/save（发币前强制校验）复用。
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, eq, inArray } from 'drizzle-orm';
import { deposits, userDepositAddresses } from '../database/privy-schema';
import { musdDeposits } from '../database/safeheron-schema';
import { getUserSolanaWallet } from './musd';
import type { Env } from '../index';

/** Solana 主网稳定币 mint → 符号 */
const SOL_STABLE_MINTS: Record<string, 'USDC' | 'USDT'> = {
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
};

/** 是否形如 Solana 交易签名（base58，64 字节签名通常 86-88 字符，放宽到 64-90） */
export function looksLikeSolSignature(txHash: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(txHash);
}

export interface SolDepositVerifyResult {
  valid: boolean;
  /** NOT_FOUND_ONCHAIN | TX_FAILED | WRONG_ACCOUNT | ALREADY_CREDITED | NO_STABLE_TRANSFER | RPC_ERROR */
  reason?: string;
  msg?: string;
  /** 命中的用户接收地址 */
  toAddress?: string;
  /** 链上实际到账（微单位整数字符串） */
  amountMicro?: string;
  tokenSymbol?: 'USDC' | 'USDT';
  /** 已上账场景的补充信息 */
  musdTxHash?: string | null;
}

/**
 * 链上取证：txHash 是否为「转入该交易账户地址的 USDC/USDT 且未上账」的真实交易。
 * RPC 异常返回 reason=RPC_ERROR（调用方 fail-closed：补单发币前校验失败即拒绝，防双发）。
 */
export async function verifySolDepositTx(
  env: Env,
  txHash: string,
  tradeAccountId: string,
): Promise<SolDepositVerifyResult> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);

  // ── 用户全部 SOL 收款地址：Privy 收款钱包 + user_deposit_addresses 登记地址 ──
  const addresses = new Set<string>();
  const uw = await getUserSolanaWallet(env, tradeAccountId).catch(() => null);
  if (uw?.address) addresses.add(uw.address);
  const regRows = await db.select({ address: userDepositAddresses.address })
    .from(userDepositAddresses)
    .where(and(
      eq(userDepositAddresses.userId, tradeAccountId),
      inArray(userDepositAddresses.chainId, ['SOL', 'Solana', 'solana']),
    )).all();
  for (const r of regRows) addresses.add(r.address);
  if (addresses.size === 0) {
    return { valid: false, reason: 'WRONG_ACCOUNT', msg: '该交易账户无任何 Solana 收款地址记录' };
  }

  // ── 未上账校验先行（纯 DB，不依赖 RPC 历史深度）：
  //    deposits 已 completed 或 musd_deposit 已发币/发币中 均视为已执行 ──
  const [depRows, issRows] = await Promise.all([
    db.select({ status: deposits.status, depositId: deposits.depositId })
      .from(deposits).where(eq(deposits.txHash, txHash)).limit(5).all(),
    db.select().from(musdDeposits).where(eq(musdDeposits.depositTxHash, txHash)).limit(1).all(),
  ]);
  const iss = issRows[0];
  const credited = depRows.some((d) => d.status === 'completed')
    || (!!iss && (iss.status === 'confirmed' || !!iss.musdTxHash || !!iss.safeheronTxKey));
  if (credited) {
    return {
      valid: false, reason: 'ALREADY_CREDITED',
      msg: '该TxHash已执行入金流程（已上账/已发放MUSD），不可重复补单',
      musdTxHash: iss?.musdTxHash ?? null,
    };
  }
  // 已被检测服务抓到、仍在自动链路处理中（pending 等非终态）→ 拒绝补单，防与自动上账赛跑双发。
  // 若长期卡死确需人工强推，走原始 POST /api/musd/manual-credit（仅幂等、无此闸门）。
  if (depRows.some((d) => d.status !== 'completed' && d.status !== 'failed')) {
    return {
      valid: false, reason: 'IN_PIPELINE',
      msg: '该TxHash已被入金检测服务识别、正在自动处理中，请稍候观察是否自动上账，勿重复补单',
    };
  }

  // ── 链上取交易（jsonParsed 拿 pre/postTokenBalances 的 owner 维度余额）。
  //    Ankr 优先（快、有 key），但其 Solana 节点不保留全量历史（几天前的交易查不到），
  //    result=null 时回退官方公共 RPC（全历史；补单是低频人工操作，公共限流足够）──
  const RPC_URLS = [
    `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`,
    'https://api.mainnet-beta.solana.com',
  ];
  let tx: any = null;
  let lastErr: string | null = null;
  for (const url of RPC_URLS) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'getTransaction',
          params: [txHash, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }],
        }),
      });
      const data = await resp.json() as any;
      if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
      if (data.result) { tx = data.result; break; }
      lastErr = null; // 正常返回 null：本节点无此历史，试下一个
    } catch (e: any) {
      // RPC 参数类报错（如 WrongSize：base58 解码后不是 64 字节签名）= Hash 本身无效，直接判无效
      if (/invalid param/i.test(e.message ?? '')) {
        return { valid: false, reason: 'NOT_FOUND_ONCHAIN', msg: '无效的 Solana 交易签名（格式/长度不正确）' };
      }
      lastErr = e.message;
    }
  }
  if (!tx && lastErr) return { valid: false, reason: 'RPC_ERROR', msg: `链上查询失败：${lastErr}` };
  if (!tx) return { valid: false, reason: 'NOT_FOUND_ONCHAIN', msg: '链上未找到该交易（请确认 Hash 与链是否正确）' };
  if (tx.meta?.err) return { valid: false, reason: 'TX_FAILED', msg: '该交易在链上执行失败，无实际到账' };

  // ── 计算稳定币入账增量：post - pre，按 (owner, mint) 聚合，取用户地址的正增量 ──
  const balKey = (b: any) => `${b.owner}|${b.mint}`;
  const pre = new Map<string, bigint>();
  for (const b of tx.meta?.preTokenBalances ?? []) pre.set(balKey(b), BigInt(b.uiTokenAmount?.amount ?? '0'));
  let hit: { owner: string; mint: string; delta: bigint } | null = null;
  for (const b of tx.meta?.postTokenBalances ?? []) {
    const symbol = SOL_STABLE_MINTS[b.mint];
    if (!symbol || !b.owner || !addresses.has(b.owner)) continue;
    const delta = BigInt(b.uiTokenAmount?.amount ?? '0') - (pre.get(balKey(b)) ?? 0n);
    if (delta > 0n && (!hit || delta > hit.delta)) hit = { owner: b.owner, mint: b.mint, delta };
  }
  if (!hit) {
    // 交易真实存在但收款方不是该用户地址（或不是 USDC/USDT 转账）
    const anyStable = (tx.meta?.postTokenBalances ?? []).some((b: any) => SOL_STABLE_MINTS[b.mint]);
    return anyStable
      ? { valid: false, reason: 'WRONG_ACCOUNT', msg: '该TxHash的接收地址与该交易账户的收款地址不一致' }
      : { valid: false, reason: 'NO_STABLE_TRANSFER', msg: '该交易不含 USDC/USDT 转账' };
  }

  return {
    valid: true,
    toAddress: hit.owner,
    amountMicro: hit.delta.toString(),
    tokenSymbol: SOL_STABLE_MINTS[hit.mint],
  };
}
