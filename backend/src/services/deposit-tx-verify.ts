/**
 * Deposit Tx On-Chain Verify — 入金补单的链上取证校验（Solana / ETH / BSC / TRON）
 *
 * 业务场景（补单唯一入口的安全闸门）：用户在交易所/钱包充值 USDC/USDT 后长时间未上账
 * （检测服务漏抓），客服/财务拿用户提供的真实 TxHash 补单。发币前必须证明两件事：
 *   1) 该 Hash 在链上真实存在、执行成功，且**接收地址属于该交易账户**
 *      （Privy 收款钱包 + user_deposit_addresses 登记的充值地址）；
 *   2) 该 Hash **没执行过上账**（chainDeposits 已 completed / musd_deposit 已发币 / 自动链路处理中）。
 *
 * 按 Hash 形态路由：base58(64-90) → Solana；0x+64hex → EVM（先 ETH 后 BSC，按 receipt 命中）；
 * 裸 64hex → TRON（走 Ankr tron_jsonrpc，EVM 风格 receipt，与 EVM 共用解析器）。
 * 金额统一归一为 6 位微单位（BSC 稳定币 18 位精度 → /1e12）。
 * 供 /depositFillOrder/validateTxHash（预校验）与 /depositFillOrder/save（发币前强制校验）复用。
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, eq, inArray } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { chainDeposits, userDepositAddresses } from '../database/privy-schema';
import { musdDeposits } from '../database/safeheron-schema';
import { getUserSolanaWallet } from './musd';
import type { Env } from '../index';

// ─────────────────────────────────────────────────────────────────
// 常量（与 deposit-monitor.ts TOKEN_CONFIG 对齐）
// ─────────────────────────────────────────────────────────────────

/** Solana 主网稳定币 mint → 符号 */
const SOL_STABLE_MINTS: Record<string, 'USDC' | 'USDT'> = {
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
};

/** ERC20/TRC20 Transfer(address,address,uint256) 事件签名 */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** EVM 链稳定币合约（小写）→ 符号+精度 */
const EVM_STABLES: Record<'ethereum' | 'bsc', Record<string, { symbol: 'USDC' | 'USDT'; decimals: number }>> = {
  ethereum: {
    '0xdac17f958d2ee523a2206206994597c13d831ec7': { symbol: 'USDT', decimals: 6 },
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': { symbol: 'USDC', decimals: 6 },
  },
  bsc: {
    '0x55d398326f99059ff775485246999027b3197955': { symbol: 'USDT', decimals: 18 },
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': { symbol: 'USDC', decimals: 18 },
  },
};

/** TRON 稳定币（base58，运行时统一解码为 20 字节 hex 参与比对） */
const TRON_STABLES_B58: Record<string, 'USDC' | 'USDT'> = {
  'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t': 'USDT',
  'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8': 'USDC',
};

/** user_deposit_addresses.chain_id 的 EVM 家族取值（EVM 地址跨链相同，全取） */
const EVM_CHAIN_IDS = ['ETH', 'ETHEREUM', 'BSC', 'BNB', 'BASE', 'ARB', 'ARBITRUM', 'MATIC', 'POLYGON', 'HYPE'];

// ─────────────────────────────────────────────────────────────────
// Hash 形态判定
// ─────────────────────────────────────────────────────────────────

/** 是否形如 Solana 交易签名（base58，64 字节签名通常 86-88 字符，放宽到 64-90） */
export function looksLikeSolSignature(txHash: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(txHash);
}
/** 是否形如 EVM 交易哈希（0x + 64 hex） */
export function looksLikeEvmHash(txHash: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(txHash);
}
/** 是否形如 TRON 交易ID（裸 64 hex） */
export function looksLikeTronHash(txHash: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(txHash);
}

export interface DepositVerifyResult {
  valid: boolean;
  /** NOT_FOUND_ONCHAIN | TX_FAILED | WRONG_ACCOUNT | ALREADY_CREDITED | IN_PIPELINE | NO_STABLE_TRANSFER | RPC_ERROR | UNSUPPORTED_HASH */
  reason?: string;
  msg?: string;
  /** 命中的用户接收地址（原始格式：SOL/TRON base58、EVM 0x） */
  toAddress?: string;
  /** 链上实际到账（统一 6 位微单位整数字符串） */
  amountMicro?: string;
  tokenSymbol?: 'USDC' | 'USDT';
  /** 命中链：SOL | ETH | BSC | TRON */
  chainId?: string;
  /** 已上账场景的补充信息 */
  musdTxHash?: string | null;
}

// 兼容旧命名
export type SolDepositVerifyResult = DepositVerifyResult;

// ─────────────────────────────────────────────────────────────────
// 共享检查
// ─────────────────────────────────────────────────────────────────

/** 未上账校验（纯 DB，不依赖 RPC 历史深度）；返回 null 表示未执行过上账 */
async function checkAlreadyCredited(db: DrizzleD1Database, txHash: string): Promise<DepositVerifyResult | null> {
  const [depRows, issRows] = await Promise.all([
    db.select({ status: chainDeposits.status }).from(chainDeposits).where(eq(chainDeposits.txHash, txHash)).limit(5).all(),
    db.select().from(musdDeposits).where(eq(musdDeposits.depositTxHash, txHash)).limit(1).all(),
  ]);
  const iss = issRows[0];
  // 未达最低入金额、累计中的入金（musd_issued=0）：达标后自动发放，补单会双计
  if (iss && iss.musdIssued === 0) {
    return {
      valid: false, reason: 'IN_PIPELINE',
      msg: '该TxHash为未达最低入金额的累计中入金，累计达标后将自动发放，勿补单',
    };
  }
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
  return null;
}

/** 查用户在指定链家族登记的充值地址 */
async function getUserAddresses(db: DrizzleD1Database, tradeAccountId: string, chainIds: string[]): Promise<string[]> {
  const rows = await db.select({ address: userDepositAddresses.address })
    .from(userDepositAddresses)
    .where(and(
      eq(userDepositAddresses.userId, tradeAccountId),
      inArray(userDepositAddresses.chainId, chainIds),
    )).all();
  return rows.map((r) => r.address);
}

/** JSON-RPC 单调用（带错误抛出） */
async function rpcCall(url: string, method: string, params: any[]): Promise<any> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await resp.json() as any;
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  return data.result;
}

/** TRON base58check 地址 → 20 字节小写 hex（去 0x41 版本前缀与 4 字节校验和） */
async function tronB58ToHex20(addr: string): Promise<string | null> {
  try {
    const bs58 = (await import('bs58')).default;
    const bytes = bs58.decode(addr);
    if (bytes.length !== 25 || bytes[0] !== 0x41) return null;
    return Array.from(bytes.slice(1, 21)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

// ─────────────────────────────────────────────────────────────────
// Solana
// ─────────────────────────────────────────────────────────────────

/**
 * Solana 链上取证。RPC 异常返回 reason=RPC_ERROR
 * （调用方 fail-closed：补单发币前校验失败即拒绝，防双发）。
 */
export async function verifySolDepositTx(
  env: Env,
  txHash: string,
  tradeAccountId: string,
): Promise<DepositVerifyResult> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);

  // 用户全部 SOL 收款地址：Privy 收款钱包 + user_deposit_addresses 登记地址
  const addresses = new Set<string>(await getUserAddresses(db, tradeAccountId, ['SOL', 'Solana', 'solana']));
  const uw = await getUserSolanaWallet(env, tradeAccountId).catch(() => null);
  if (uw?.address) addresses.add(uw.address);
  if (addresses.size === 0) {
    return { valid: false, reason: 'WRONG_ACCOUNT', msg: '该交易账户无任何 Solana 收款地址记录' };
  }

  const credited = await checkAlreadyCredited(db, txHash);
  if (credited) return credited;

  // 链上取交易。Ankr 优先（快、有 key），但其 Solana 节点不保留全量历史（几天前的交易查不到），
  // result=null 时依次回退：Tatum 免费网关（有全历史、数据中心 IP 可达）→ 官方公共 RPC
  // （全历史，但封 Cloudflare Workers IP 段，仅作最后兜底）。补单是低频人工操作，免费限流足够。
  const RPC_URLS = [
    `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`,
    'https://api.tatum.io/v3/blockchain/node/solana-mainnet',
    'https://api.mainnet-beta.solana.com',
  ];
  let tx: any = null;
  let lastErr: string | null = null;
  for (const url of RPC_URLS) {
    try {
      const result = await rpcCall(url, 'getTransaction',
        [txHash, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
      if (result) { tx = result; break; }
      lastErr = null; // 正常返回 null：本节点无此历史，试下一个
    } catch (e: any) {
      // RPC 参数类报错（如 WrongSize：base58 解码后不是 64 字节签名）= Hash 本身无效
      if (/invalid param/i.test(e.message ?? '')) {
        return { valid: false, reason: 'NOT_FOUND_ONCHAIN', msg: '无效的 Solana 交易签名（格式/长度不正确）' };
      }
      lastErr = e.message;
    }
  }
  if (!tx && lastErr) return { valid: false, reason: 'RPC_ERROR', msg: `链上查询失败：${lastErr}` };
  if (!tx) return { valid: false, reason: 'NOT_FOUND_ONCHAIN', msg: '链上未找到该交易（请确认 Hash 与链是否正确）' };
  if (tx.meta?.err) return { valid: false, reason: 'TX_FAILED', msg: '该交易在链上执行失败，无实际到账' };

  // 稳定币入账增量：post - pre，按 (owner, mint) 聚合，取用户地址的最大正增量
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
    const anyStable = (tx.meta?.postTokenBalances ?? []).some((b: any) => SOL_STABLE_MINTS[b.mint]);
    return anyStable
      ? { valid: false, reason: 'WRONG_ACCOUNT', msg: '该TxHash的接收地址与该交易账户的收款地址不一致' }
      : { valid: false, reason: 'NO_STABLE_TRANSFER', msg: '该交易不含 USDC/USDT 转账' };
  }

  return {
    valid: true, chainId: 'SOL',
    toAddress: hit.owner,
    amountMicro: hit.delta.toString(),
    tokenSymbol: SOL_STABLE_MINTS[hit.mint],
  };
}

// ─────────────────────────────────────────────────────────────────
// EVM（ETH / BSC）与 TRON —— 共用 receipt 日志解析器
// ─────────────────────────────────────────────────────────────────

interface ReceiptChain {
  chainId: string;                 // 返回给业务的链标识 ETH | BSC | TRON
  rpcUrl: string;
  /** 稳定币合约（20 字节小写 hex，无 0x）→ 符号+精度 */
  stables: Record<string, { symbol: 'USDC' | 'USDT'; decimals: number }>;
  /** 用户地址（20 字节小写 hex，无 0x）→ 原始展示格式 */
  userAddrHexToRaw: Map<string, string>;
}

/** 解析 EVM 风格 receipt：Transfer(topic) 中转入用户地址的稳定币入账（返回微单位） */
function parseReceiptForUserTransfer(receipt: any, chain: ReceiptChain):
  | { kind: 'hit'; toRaw: string; amountMicro: bigint; symbol: 'USDC' | 'USDT' }
  | { kind: 'wrong_account' } | { kind: 'no_stable' } | { kind: 'tx_failed' } {
  if (receipt.status !== '0x1' && receipt.status !== 1) return { kind: 'tx_failed' };
  let anyStable = false;
  let hit: { toRaw: string; amountMicro: bigint; symbol: 'USDC' | 'USDT' } | null = null;
  for (const log of receipt.logs ?? []) {
    const contractHex = String(log.address ?? '').toLowerCase().replace(/^0x/, '');
    const stable = chain.stables[contractHex];
    if (!stable) continue;
    const topics: string[] = log.topics ?? [];
    if (topics[0]?.toLowerCase() !== TRANSFER_TOPIC || topics.length < 3) continue;
    anyStable = true;
    const toHex = topics[2]!.toLowerCase().replace(/^0x/, '').slice(-40);
    const toRaw = chain.userAddrHexToRaw.get(toHex);
    if (!toRaw) continue;
    let amount = BigInt(log.data === '0x' ? '0' : log.data);
    // 精度归一到 6 位微单位（BSC 稳定币 18 位）
    if (stable.decimals > 6) amount = amount / (10n ** BigInt(stable.decimals - 6));
    if (amount > 0n && (!hit || amount > hit.amountMicro)) hit = { toRaw, amountMicro: amount, symbol: stable.symbol };
  }
  if (hit) return { kind: 'hit', ...hit };
  return anyStable ? { kind: 'wrong_account' } : { kind: 'no_stable' };
}

/** EVM（ETH→BSC 依次找 receipt）链上取证 */
export async function verifyEvmDepositTx(env: Env, txHash: string, tradeAccountId: string): Promise<DepositVerifyResult> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);

  const rawAddrs = await getUserAddresses(db, tradeAccountId, EVM_CHAIN_IDS);
  const userAddrHexToRaw = new Map(rawAddrs.map((a) => [a.toLowerCase().replace(/^0x/, ''), a]));
  if (userAddrHexToRaw.size === 0) {
    return { valid: false, reason: 'WRONG_ACCOUNT', msg: '该交易账户无任何 EVM 收款地址记录' };
  }

  const credited = await checkAlreadyCredited(db, txHash);
  if (credited) return credited;

  const ankr = (base: string) => env.ANKR_API_KEY ? `${base}/${env.ANKR_API_KEY}` : base;
  const chains: ReceiptChain[] = [
    { chainId: 'ETH', rpcUrl: (env as any).ETHEREUM_RPC_URL || ankr('https://rpc.ankr.com/eth'),
      stables: Object.fromEntries(Object.entries(EVM_STABLES.ethereum).map(([k, v]) => [k.replace(/^0x/, ''), v])), userAddrHexToRaw },
    { chainId: 'BSC', rpcUrl: (env as any).BSC_MAINNET_RPC_URL || ankr('https://rpc.ankr.com/bsc'),
      stables: Object.fromEntries(Object.entries(EVM_STABLES.bsc).map(([k, v]) => [k.replace(/^0x/, ''), v])), userAddrHexToRaw },
  ];

  let lastErr: string | null = null;
  for (const chain of chains) {
    try {
      const receipt = await rpcCall(chain.rpcUrl, 'eth_getTransactionReceipt', [txHash]);
      if (!receipt) continue; // 本链无此交易，试下一条链
      const r = parseReceiptForUserTransfer(receipt, chain);
      if (r.kind === 'tx_failed')     return { valid: false, reason: 'TX_FAILED', msg: `该交易在 ${chain.chainId} 链上执行失败（reverted），无实际到账` };
      if (r.kind === 'wrong_account') return { valid: false, reason: 'WRONG_ACCOUNT', msg: `该TxHash（${chain.chainId}）的接收地址与该交易账户的收款地址不一致` };
      if (r.kind === 'no_stable')     return { valid: false, reason: 'NO_STABLE_TRANSFER', msg: `该交易（${chain.chainId}）不含 USDT/USDC 转账` };
      return { valid: true, chainId: chain.chainId, toAddress: r.toRaw, amountMicro: r.amountMicro.toString(), tokenSymbol: r.symbol };
    } catch (e: any) {
      lastErr = e.message;
    }
  }
  if (lastErr) return { valid: false, reason: 'RPC_ERROR', msg: `链上查询失败：${lastErr}` };
  return { valid: false, reason: 'NOT_FOUND_ONCHAIN', msg: '链上未找到该交易（已查 ETH/BSC；请确认 Hash 与链是否正确）' };
}

/** TRON 链上取证（Ankr tron_jsonrpc，EVM 风格 receipt） */
export async function verifyTronDepositTx(env: Env, txHash: string, tradeAccountId: string): Promise<DepositVerifyResult> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);

  const rawAddrs = await getUserAddresses(db, tradeAccountId, ['TRON', 'Tron', 'tron']);
  const userAddrHexToRaw = new Map<string, string>();
  for (const a of rawAddrs) {
    const hex = await tronB58ToHex20(a);
    if (hex) userAddrHexToRaw.set(hex, a);
  }
  if (userAddrHexToRaw.size === 0) {
    return { valid: false, reason: 'WRONG_ACCOUNT', msg: '该交易账户无任何 TRON 收款地址记录' };
  }

  const credited = await checkAlreadyCredited(db, txHash);
  if (credited) return credited;

  const stables: ReceiptChain['stables'] = {};
  for (const [b58, symbol] of Object.entries(TRON_STABLES_B58)) {
    const hex = await tronB58ToHex20(b58);
    if (hex) stables[hex] = { symbol: symbol as 'USDC' | 'USDT', decimals: 6 };
  }

  const chain: ReceiptChain = {
    chainId: 'TRON',
    rpcUrl: env.ANKR_API_KEY ? `https://rpc.ankr.com/tron_jsonrpc/${env.ANKR_API_KEY}` : 'https://api.trongrid.io/jsonrpc',
    stables, userAddrHexToRaw,
  };
  try {
    const receipt = await rpcCall(chain.rpcUrl, 'eth_getTransactionReceipt', [`0x${txHash}`]);
    if (!receipt) return { valid: false, reason: 'NOT_FOUND_ONCHAIN', msg: '链上未找到该交易（TRON；请确认 Hash 与链是否正确）' };
    const r = parseReceiptForUserTransfer(receipt, chain);
    if (r.kind === 'tx_failed')     return { valid: false, reason: 'TX_FAILED', msg: '该交易在 TRON 链上执行失败，无实际到账' };
    if (r.kind === 'wrong_account') return { valid: false, reason: 'WRONG_ACCOUNT', msg: '该TxHash（TRON）的接收地址与该交易账户的收款地址不一致' };
    if (r.kind === 'no_stable')     return { valid: false, reason: 'NO_STABLE_TRANSFER', msg: '该交易（TRON）不含 USDT/USDC 转账' };
    return { valid: true, chainId: 'TRON', toAddress: r.toRaw, amountMicro: r.amountMicro.toString(), tokenSymbol: r.symbol };
  } catch (e: any) {
    return { valid: false, reason: 'RPC_ERROR', msg: `链上查询失败：${e.message}` };
  }
}

// ─────────────────────────────────────────────────────────────────
// 统一入口：按 Hash 形态路由
// ─────────────────────────────────────────────────────────────────

/** 是否为可链上取证的 Hash 形态（SOL base58 / EVM 0x64hex / TRON 裸64hex） */
export function isVerifiableTxHash(txHash: string): boolean {
  return looksLikeEvmHash(txHash) || looksLikeTronHash(txHash) || looksLikeSolSignature(txHash);
}

/**
 * 统一链上取证入口。返回 chainId（SOL/ETH/BSC/TRON）+ 统一微单位金额。
 * 注意判定顺序：EVM(0x前缀) → TRON(裸hex) → SOL(base58)，三者形态互斥。
 */
export async function verifyDepositTxOnChain(env: Env, txHash: string, tradeAccountId: string): Promise<DepositVerifyResult> {
  if (looksLikeEvmHash(txHash))      return verifyEvmDepositTx(env, txHash, tradeAccountId);
  if (looksLikeTronHash(txHash))     return verifyTronDepositTx(env, txHash, tradeAccountId);
  if (looksLikeSolSignature(txHash)) return verifySolDepositTx(env, txHash, tradeAccountId);
  return { valid: false, reason: 'UNSUPPORTED_HASH', msg: '无法识别的交易 Hash 格式（支持 Solana 签名 / 0x EVM 哈希 / TRON 交易ID）' };
}
