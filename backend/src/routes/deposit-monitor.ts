/**
 * Deposit Monitor Service
 * 
 * 后端链上交易监控服务
 * 监控用户 Server Wallet 的充值，检测到后触发桥接
 * 
 * 支持的链:
 * - TRON: TRC20 USDT/USDC
 * - Ethereum: ERC20 USDT/USDC  
 * - Solana: SPL USDT/USDC
 * - BSC/Base: ERC20 tokens
 * 
 * 使用方式:
 * 1. 通过 Cloudflare Cron 定时触发 (每分钟)
 * 2. 前端调用 API 轮询检查
 * 3. 检测到充值后通过 WebSocket 推送通知
 * 4. 🔥 将充值记录写入 D1 数据库，供 Java 服务轮询
 */

import { Hono } from 'hono';
import { eq, and, sql } from 'drizzle-orm';
import type { Env } from '../index';
import type { D1StateStore } from '../services/d1-state-store';
import { LiFiSwapService } from '../services/lifiSwapService';
import { recordLedgerEvent, recordLedgerEventWithResult, completeDeposit, reportChannelException } from '../services/ledger';
import type { DepositStatus } from '../database/privy-schema';
import { checkAndIncrementBridgeLimit } from '../services/riskControl';
import { musdMinDepositGate, issueGatedMusdItems } from '../services/musd-min-gate';
import { createTask, markConfirmed, markFailedFinal } from '../services/taskLog';
import { isInternalServiceCall, resolveOwnedTradeAccountId } from '../utils/wallet-ownership';
import { publishDepositStatus } from '../websocket';

const app = new Hono<{
  Bindings: Env;
  Variables: {
    /** 'service' = Java/运营后台内部调用；'user' = 已验签的 Privy 用户 */
    authMode: 'service' | 'user';
    /** authMode === 'user' 时为 Privy token 里的 userId */
    privyUserId?: string;
  };
}>();

// ── 🔒 路由级鉴权（必须在所有 route handler 之前声明）─────────────────────────────
//
// Hono 忽略注册在 route 之后的中间件，所以这段必须留在文件顶部所有 app.get/app.post 之前。
//
// 修复前：index.ts 的挂载点没有中间件，本文件也没有任何鉴权，于是
//   POST   /api/deposit-monitor/scan            → 任何人都能反复触发全量链上扫描，
//                                                 直接烧 Ankr 付费 credits（放大攻击）
//   GET    /api/deposit-monitor/history/:address→ 任何人拿一个地址就能读出别人的入金流水
//   GET    /api/deposit-monitor/pending-bridges → 全体用户在途桥接任务
//   DELETE /api/deposit-monitor/reset/:chain/:address → 清掉受害者的余额基线/检测缓存（已删除）
//
// 现在两条通道都要凭证，匿名一律 401：
//   · 服务/运维通道：TRADE_SERVICE_API_KEY / ADMIN_API_KEY / INTERNAL_API_KEY
//   · 用户通道：Privy access token（前端充值页轮询 /check、/history 用），
//     且只能查自己名下登记过的地址（见 assertCallerOwnsAddress）
//
// 为什么用 isInternalServiceCall 而不是直接 verifyServiceKey：本 router 是混合鉴权，
// 前端会带 Privy JWT 过来；把 JWT 喂给 verifyServiceKey 会产生 admin-audit deny 日志
// → 触发 Lark 告警刷屏。isInternalServiceCall 先按 JWT 形状短路，避免误报。
//
// cron 不受影响：cron 直接 import scanAllWalletDeposits / scanAllDeposits 等函数调用，
// 不经过 HTTP，本文件所有导出签名均未改动。
app.use('*', async (c, next) => {
  if (await isInternalServiceCall(c)) {
    c.set('authMode', 'service');
    return next();
  }

  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const { PrivyClient } = await import('@privy-io/server-auth');
      const privy = new PrivyClient(c.env.PRIVY_APP_ID || '', c.env.PRIVY_APP_SECRET || '');
      const claims = await privy.verifyAuthToken(authHeader.substring(7));
      if (claims?.userId) {
        c.set('authMode', 'user');
        c.set('privyUserId', claims.userId);
        return next();
      }
    } catch {
      // 落到下面的 401，不泄漏具体原因
    }
  }

  return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
});

/** 仅允许内部服务/运维 key 的端点用：非服务调用返回 403 Response，否则 null。 */
function requireServiceCaller(c: any): Response | null {
  if (c.get('authMode') === 'service') return null;
  return c.json({ success: false, code: 403, msg: '该接口仅限内部服务调用' }, 403);
}

/**
 * 校验调用者有权查看某个收款地址（fail-closed）。
 * service 调用直接放行；用户调用必须能证明该地址登记在自己名下：
 *   Privy userId → tradeAccountId（KV，见 utils/wallet-ownership）
 *   → user_deposit_addresses / monitored_wallets 里存在 (user_id, address) 这一行
 * 按地址匹配、不带链条件：同一把 EVM 私钥在 ethereum/bsc 共用地址，登记时 chain_id 只写了一条。
 * 解析不出归属 → 拒绝。「查不到绑定关系」不等于「可以放行」。
 */
async function assertCallerOwnsAddress(c: any, address: string): Promise<Response | null> {
  if (c.get('authMode') === 'service') return null;

  const privyUserId = c.get('privyUserId') as string | undefined;
  const env = c.env as Env;
  if (!privyUserId) return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
  if (!address) return c.json({ success: false, code: 400, msg: '缺少地址参数' }, 400);

  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return c.json({ success: false, code: 503, msg: '归属校验暂不可用，请稍后重试' }, 503);

  // tradeAccountId 跨链共用同一个值，任一链前缀解析到即可
  let tradeAccountId: string | null = null;
  for (const prefix of ['solana', 'evm', 'tron'] as const) {
    tradeAccountId = await resolveOwnedTradeAccountId(env, privyUserId, prefix);
    if (tradeAccountId) break;
  }
  if (!tradeAccountId) {
    return c.json({ success: false, code: 403, msg: '未查询到当前登录用户的账户绑定关系' }, 403);
  }

  try {
    const [uda, mw] = await Promise.all([
      d1.prepare('SELECT 1 AS hit FROM user_deposit_addresses WHERE user_id = ? AND address = ? LIMIT 1')
        .bind(tradeAccountId, address).first<{ hit: number }>(),
      d1.prepare('SELECT 1 AS hit FROM monitored_wallets WHERE user_id = ? AND address = ? LIMIT 1')
        .bind(tradeAccountId, address).first<{ hit: number }>(),
    ]);
    if (uda || mw) return null;
  } catch (err) {
    console.warn('[DepositMonitor] 地址归属查询失败，按 fail-closed 拒绝:', err);
    return c.json({ success: false, code: 503, msg: '归属校验暂不可用，请稍后重试' }, 503);
  }

  return c.json({ success: false, code: 403, msg: '该地址不属于当前登录用户' }, 403);
}

// Token 配置（export：collection/pendingList 链上实查复用同一套 mint/合约/精度）
// ⚠️ TRC20-USDC 已下线（不再监听/展示）：仅保留 TRON.USDT，勿再加回 USDC。
export const TOKEN_CONFIG = {
  tron: {
    USDT: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
  },
  ethereum: {
    USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
    USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  },
  bsc: {
    USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
    USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
  },
  solana: {
    USDC: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    USDT: { address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  },
};

// 区块确认数标准（PRD §6.1，OKX 保守配置）
// Solana: finalized（≈32 确认）· Ethereum: 32 区块 · Tron: 19 区块
// bsc/base/polygon/arbitrum 不在本次 PRD 范围内，维持原值不变。
const REQUIRED_CONFIRMATIONS: Record<string, number> = {
  solana: 32,
  ethereum: 32,
  bsc: 15,
  base: 15,
  polygon: 15,
  arbitrum: 15,
  tron: 19,
};

// 原始入金链网络（与 mullet_deposit_withdraw_config.chain_network 对齐：Ethereum/Tron/Solana）
const SOURCE_CHAIN_NETWORK: Record<string, string> = {
  ETH: 'Ethereum', ETHEREUM: 'Ethereum',
  TRON: 'Tron',
  SOL: 'Solana', SOLANA: 'Solana',
  BSC: 'BSC', BASE: 'Base', MATIC: 'Polygon',
};

// 原始链上各币种合约地址（key: `${chainId}_${token}`）
// ⚠️ TRC20-USDC 已下线：不再登记 TRON_USDC。
const SOURCE_CONTRACT_ADDRESS: Record<string, string> = {
  ETH_USDC:  '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  ETH_USDT:  '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  TRON_USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  SOL_USDC:  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  SOL_USDT:  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  BSC_USDT:  '0x55d398326f99059fF775485246999027B3197955',
  BSC_USDC:  '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
};

// musd_deposit 写入失败时的诊断留痕：写入 chain_task_log（持久化，不受 wrangler tail 时序限制），
// 供事后用 D1 直接查询失败原因（console.error 只在实时 tail 窗口内可见，容易错过）。
export async function logMusdDepositInsertFailure(
  env: { D1_SAFEHERON_DATABASE?: D1Database },
  params: { tradeAccountId: string; toAddr: string; amount: string; depositTxHash: string; error: unknown },
): Promise<void> {
  try {
    if (!env.D1_SAFEHERON_DATABASE) return;
    const { drizzle: drzlLog } = await import('drizzle-orm/d1');
    const { chainTaskLog } = await import('../database/privy-schema');
    const logDb = drzlLog(env.D1_SAFEHERON_DATABASE);
    const now = Date.now();
    const errAny = params.error as any;
    await logDb.insert(chainTaskLog).values({
      taskNo: `MDERR-${params.depositTxHash}`.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 60),
      userId: params.tradeAccountId,
      taskType: 'issue',
      signProvider: 'safeheron',
      toAddr: params.toAddr,
      amount: params.amount,
      currency: 'MUSD',
      txHash: params.depositTxHash,
      status: 3, // FAILED
      retryCount: 0,
      lastError: String(errAny?.message ?? errAny).slice(0, 500),
      refTable: 'musd_deposit',
      refId: params.depositTxHash,
      chainId: 'SOL',
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();
  } catch (e) {
    console.error('[MUSD Deposit] Failed to log insert failure to chain_task_log:', e);
  }
}

// direct 模式（chain 为小写如 'ethereum'/'bsc'/'tron'/'solana'）→ 原始链网络名 + 合约地址 + coinKey，写 musd_deposit 审计用
export function resolveSourceChainInfo(chain: string, symbol: string): { chainNetwork: string; contractAddress: string | null; coinKey: string } {
  const shortMap: Record<string, string> = { ethereum: 'ETH', bsc: 'BSC', tron: 'TRON', solana: 'SOL' };
  const short = shortMap[chain] ?? chain.toUpperCase();
  return {
    chainNetwork: SOURCE_CHAIN_NETWORK[chain.toUpperCase()] ?? chain,
    contractAddress: SOURCE_CONTRACT_ADDRESS[`${short}_${symbol}`] ?? null,
    coinKey: `${short}_${symbol}`,
  };
}

// RPC 配置
const getRpcUrl = (chain: string, env: Env) => {
  const ankrKey = env.ANKR_API_KEY;
  const withAnkr = (base: string) => ankrKey ? `${base}/${ankrKey}` : base;
  const rpcs: Record<string, string> = {
    tron: withAnkr('https://rpc.ankr.com/premium-http/tron'),
    ethereum: env.ETHEREUM_RPC_URL || withAnkr('https://rpc.ankr.com/eth'),
    bsc: env.BSC_MAINNET_RPC_URL || withAnkr('https://rpc.ankr.com/bsc'),
    solana: `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`,
  };
  return rpcs[chain] || '';
};

interface DepositDetection {
  chain: string;
  token: string;
  address: string;
  amount: string;
  rawAmount: string;
  txHash?: string;
  fromAddress?: string; // 真实链上发起地址（转出方）——三条链从各自的转账原语里顺带取，取不到就留空
  previousBalance: string;
  newBalance: string;
  timestamp: string;
  privyUserId?: string;
  confirmations?: number;
}

export function deduplicateDeposits(deposits: DepositDetection[]): DepositDetection[] {
  const unique = new Map<string, DepositDetection>();
  const canonicalSources = new Set<string>();
  for (const deposit of deposits) {
    const normalizedTxHash = normalizeDepositTxHash(deposit.chain, deposit.txHash);
    const normalizedDeposit = normalizedTxHash === deposit.txHash
      ? deposit
      : { ...deposit, txHash: normalizedTxHash };
    const key = normalizedTxHash || [
      deposit.chain,
      deposit.address,
      deposit.token,
      deposit.previousBalance,
      deposit.newBalance,
      deposit.rawAmount,
    ].join(':');
    const existing = unique.get(key);
    const isCanonicalSource = deposit.txHash === normalizedTxHash;
    if (!existing || (isCanonicalSource && !canonicalSources.has(key))) {
      unique.set(key, normalizedDeposit);
    }
    if (isCanonicalSource) canonicalSources.add(key);
  }
  return [...unique.values()];
}

interface ScannedTransfer {
  signature: string;
  amount: bigint;
  fromAddress?: string;
  confirmations?: number;
}

async function enrichDepositProgress(env: Env, deposits: DepositDetection[]): Promise<Array<DepositDetection & {
  status?: string;
  requiredConfirmations?: number;
}>> {
  const txHashes = [...new Set(deposits.map((deposit) => deposit.txHash).filter((txHash): txHash is string => !!txHash))];
  if (!env.D1_SAFEHERON_DATABASE || txHashes.length === 0) return deposits;

  const placeholders = txHashes.map(() => '?').join(',');
  const rows = await env.D1_SAFEHERON_DATABASE.prepare(
    `SELECT transaction_id, status, confirmations, required_confirmations
       FROM chain_deposits
      WHERE transaction_id IN (${placeholders})`,
  ).bind(...txHashes).all<{
    transaction_id: string;
    status: string;
    confirmations: number;
    required_confirmations: number;
  }>();
  const progressByTx = new Map(rows.results.map((row) => [row.transaction_id, row]));
  return deposits.map((deposit) => {
    const progress = deposit.txHash ? progressByTx.get(deposit.txHash) : undefined;
    return progress ? {
      ...deposit,
      status: progress.status,
      confirmations: progress.confirmations,
      requiredConfirmations: progress.required_confirmations,
    } : deposit;
  });
}

export function resolveDepositNotificationSource(
  sourceChainNetwork: string | null | undefined,
  sourceContractAddress: string | null | undefined,
  fallbackChainId: string,
  fallbackTokenId: string,
): { chain: string; token: string } {
  const sourceChainMap: Record<string, keyof typeof TOKEN_CONFIG> = {
    ethereum: 'ethereum',
    tron: 'tron',
    solana: 'solana',
  };
  const sourceChain = sourceChainMap[(sourceChainNetwork ?? '').toLowerCase()];
  if (sourceChain && sourceContractAddress) {
    const token = Object.entries(TOKEN_CONFIG[sourceChain]).find(([, config]) =>
      sourceChain === 'ethereum'
        ? config.address.toLowerCase() === sourceContractAddress.toLowerCase()
        : config.address === sourceContractAddress,
    )?.[0];
    if (token) return { chain: sourceChain, token };
  }
  return {
    chain: fallbackChainId.toLowerCase(),
    token: fallbackTokenId.replace(`${fallbackChainId}_`, ''),
  };
}

async function completeConfirmedDepositLedger(env: Env, txHash?: string): Promise<void> {
  if (!env.D1_SAFEHERON_DATABASE || !txHash) return;
  const d1 = env.D1_SAFEHERON_DATABASE;
  const deposit = await d1.prepare(
        `SELECT deposit_id, user_id, token_id, chain_id, amount, status,
          confirmations, required_confirmations, source_chain_network, source_contract_address
       FROM chain_deposits
      WHERE transaction_id = ?
      LIMIT 1`,
  ).bind(txHash).first<{
    deposit_id: string;
    user_id: string;
    token_id: string;
    chain_id: string;
    amount: string;
    status: string;
    confirmations: number | null;
    required_confirmations: number | null;
    source_chain_network: string | null;
    source_contract_address: string | null;
  }>();
  if (!deposit) return;

  if (deposit.status === 'completed') {
    await d1.prepare(
      `UPDATE chain_deposits
          SET status = 'confirming', completed_at = NULL, updated_at = ?
        WHERE deposit_id = ?
          AND status = 'completed'
          AND NOT EXISTS (
            SELECT 1 FROM ledger_events
             WHERE deposit_id = ? AND event_type = 'deposit_completed'
          )`,
    ).bind(Date.now(), deposit.deposit_id, deposit.deposit_id).run();
  }

  const { drizzle } = await import('drizzle-orm/d1');
  const notificationSource = resolveDepositNotificationSource(
    deposit.source_chain_network,
    deposit.source_contract_address,
    deposit.chain_id,
    deposit.token_id,
  );
  await completeDeposit({
    userId: deposit.user_id,
    depositId: deposit.deposit_id,
    tokenId: deposit.token_id,
    chainId: deposit.chain_id,
    amount: deposit.amount,
    txHash,
    env,
    notification: {
      ...notificationSource,
      confirmations: deposit.confirmations ?? undefined,
      requiredConfirmations: deposit.required_confirmations ?? undefined,
    },
    db: drizzle(d1),
  });
}

async function reconcileCompletedDepositLedgers(env: Env): Promise<number> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return 0;

  const { results } = await d1.prepare(
    `SELECT cd.transaction_id
       FROM chain_deposits cd
       JOIN musd_deposit md ON md.deposit_tx_hash = cd.transaction_id
      WHERE cd.status = 'completed'
        AND md.status = 'confirmed'
        AND md.musd_issued = 1
        AND NOT EXISTS (
          SELECT 1 FROM ledger_events le
           WHERE le.deposit_id = cd.deposit_id
             AND le.event_type = 'deposit_completed'
        )
      LIMIT 50`,
  ).all<{ transaction_id: string }>();

  for (const row of results ?? []) {
    await completeConfirmedDepositLedger(env, row.transaction_id);
  }
  return results?.length ?? 0;
}

export interface TrustedDepositEvent {
  assetAddress: string;
  rawAmount: string;
  txHash: string;
  fromAddress?: string;
  confirmations?: number;
}

export function normalizeDepositConfirmations(
  observedConfirmations: number | undefined,
  requiredConfirmations: number,
  fallbackConfirmations = requiredConfirmations,
): number {
  return Math.max(0, Math.min(observedConfirmations ?? fallbackConfirmations, requiredConfirmations));
}

export function hasRequiredDepositConfirmations(observedConfirmations: number | undefined, requiredConfirmations: number): boolean {
  return normalizeDepositConfirmations(observedConfirmations, requiredConfirmations, 0) >= requiredConfirmations;
}

export function normalizeDepositTxHash(chain: string, txHash?: string): string | undefined {
  if (!txHash || !['tron', 'ethereum', 'bsc'].includes(chain.toLowerCase())) return txHash;
  const hex = txHash.toLowerCase().replace(/^0x/, '');
  return /^[0-9a-f]{64}$/.test(hex) ? `0x${hex}` : txHash;
}

// 单次 RPC 请求超时上限——Cloudflare Workers 的 fetch 本身没有默认超时，RPC 提供方
// 偶尔响应很慢时会一直挂着，拖慢整批 Promise.all 扫描（一个钱包卡住，全部钱包等它）。
// 超时后按普通失败处理：外层已有的 catch/fallback 逻辑照常走，下一轮 cron 重新扫描即可。
const RPC_TIMEOUT_MS = 12000;

async function fetchWithTimeout(url: string, options: RequestInit, timeoutMs: number = RPC_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 读取 RPC 响应并解析 JSON。Ankr 前面的 Cloudflare 边缘出错时（520/522 等）返回的是
 * 纯文本错误页（如 "error code: 520"），直接 resp.json() 会炸出 SyntaxError 且信息全无
 * ——这里统一转成带 HTTP 状态码和响应片段的 Error，让上层能识别并按瞬态错误重试/降噪。
 */
async function parseRpcJson(resp: Response): Promise<any> {
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`RPC non-JSON response (HTTP ${resp.status}): ${text.slice(0, 100).trim()}`);
  }
}

/**
 * 给没有备用 RPC provider 的单点调用加一次重试（新起一个 AbortController，不复用超时的旧信号）。
 * 只重试一次：多数超时是单次抖动，重试一次基本能过；再多重试只会把慢请求拖得更久没意义。
 * JSON 解析也在重试范围内：HTTP 520 错误页在 fetch 层是"成功响应"，只有解析时才暴露。
 */
async function fetchJsonWithRetry(url: string, options: RequestInit, timeoutMs: number = RPC_TIMEOUT_MS): Promise<any> {
  try {
    return await parseRpcJson(await fetchWithTimeout(url, options, timeoutMs));
  } catch (e) {
    console.warn(`[fetchJsonWithRetry] first attempt failed, retrying once: ${e instanceof Error ? e.message : e}`);
    return await parseRpcJson(await fetchWithTimeout(url, options, timeoutMs));
  }
}

/**
 * Tron base58check → 20-byte hex（ABI 参数用）
 * Tron 地址 = version(0x41) + 20 bytes + 4 bytes checksum，base58check 编码
 */
function tronAddressToAbiParam(base58Address: string): string {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let num = BigInt(0);
  for (const char of base58Address) {
    const idx = ALPHABET.indexOf(char);
    if (idx < 0) throw new Error(`Invalid base58 char: ${char}`);
    num = num * BigInt(58) + BigInt(idx);
  }
  // 25 bytes = 50 hex chars; skip version byte (41 = 2 chars) + checksum (4 bytes = 8 chars)
  const hex50 = num.toString(16).padStart(50, '0');
  const addr20 = hex50.slice(2, 42); // 20 bytes
  return '000000000000000000000000' + addr20; // left-pad to 32 bytes for ABI
}

/**
 * tronAddressToAbiParam 的逆运算：20-byte hex（不带 41 前缀）→ TRON base58check 地址。
 * 用于把 eth_getLogs Transfer 日志 topics[1]（32 字节 padded 的转出方地址）解回真实 TRON 地址——
 * 这笔数据本就在 RPC 返回里，不需要额外查询。
 */
async function tronHexToBase58(addr20Hex: string): Promise<string> {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const fullHex = '41' + addr20Hex.toLowerCase(); // version(0x41) + 20-byte address
  const bytes = new Uint8Array(fullHex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(fullHex.slice(i * 2, i * 2 + 2), 16);
  const hash1 = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hash2 = new Uint8Array(await crypto.subtle.digest('SHA-256', hash1));
  const full = new Uint8Array(bytes.length + 4);
  full.set(bytes, 0);
  full.set(hash2.slice(0, 4), bytes.length);
  let num = BigInt(0);
  for (const b of full) num = num * BigInt(256) + BigInt(b);
  let out = '';
  while (num > BigInt(0)) {
    out = ALPHABET[Number(num % BigInt(58))] + out;
    num = num / BigInt(58);
  }
  for (const b of full) { if (b === 0) out = '1' + out; else break; } // 前导 0 字节 → 前导 '1'
  return out;
}

/**
 * 检查 Solana SPL Token 余额
 */
async function checkSolanaTokenBalance(
  rpcUrl: string,
  walletAddress: string,
  mintAddress: string,
  decimals: number
): Promise<{ balance: string; formatted: string }> {
  console.log(`[checkSolanaTokenBalance] RPC URL: ${rpcUrl.slice(0, 50)}...`);
  console.log(`[checkSolanaTokenBalance] Wallet: ${walletAddress}, Mint: ${mintAddress}`);
  
  const response = await fetchWithTimeout(rpcUrl, {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
      'Origin': 'https://api.mulletfinance.xyz',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTokenAccountsByOwner',
      params: [
        walletAddress,
        { mint: mintAddress },
        { encoding: 'jsonParsed', commitment: 'finalized' },
      ],
    }),
  });

  const result = await response.json() as any;
  console.log(`[checkSolanaTokenBalance] Response:`, JSON.stringify(result).slice(0, 200));
  
  if (result.error) {
    console.error(`[checkSolanaTokenBalance] RPC Error:`, result.error);
    throw new Error(result.error.message || 'RPC Error');
  }
  
  if (result.result?.value?.length > 0) {
    const tokenAccount = result.result.value[0];
    const balance = tokenAccount.account.data.parsed.info.tokenAmount.amount;
    const formatted = (Number(balance) / Math.pow(10, decimals)).toFixed(decimals);
    console.log(`[checkSolanaTokenBalance] Found balance: ${balance} (${formatted})`);
    return { balance, formatted };
  }

  console.log(`[checkSolanaTokenBalance] No token account found, returning 0`);
  return { balance: '0', formatted: '0.000000' };
}

type TokenBalanceMap = Record<string, { balance: string; formatted: string }>;

/**
 * 批量获取一个钱包所有 SPL token 余额 —— 一次 getMultipleAccounts 读完所有 ATA。
 * 取代「每币种一次 getTokenAccountsByOwner」（重查询，Ankr 上 500 credits/次），把 N 次合并成 1 次。
 * 入金都打到标准 ATA，故按 ATA 推导读取与原 getTokenAccountsByOwner 等价。
 */
async function batchSolanaTokenBalances(
  rpcUrl: string,
  walletAddress: string,
  tokens: Record<string, { address: string; decimals: number }>,
): Promise<TokenBalanceMap> {
  const { PublicKey } = await import('@solana/web3.js');
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
  const owner = new PublicKey(walletAddress);
  const entries = Object.entries(tokens);
  const atas = entries.map(([, cfg]) =>
    getAssociatedTokenAddressSync(new PublicKey(cfg.address), owner, true).toBase58(),
  );

  const resp = await fetchWithTimeout(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Origin': 'https://api.mulletfinance.xyz' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getMultipleAccounts',
      params: [atas, { encoding: 'jsonParsed', commitment: 'finalized' }],
    }),
  });
  const result = (await resp.json()) as any;
  if (result.error) throw new Error(result.error.message || 'getMultipleAccounts error');

  const accounts = result.result?.value ?? [];
  const map: TokenBalanceMap = {};
  entries.forEach(([symbol, cfg], i) => {
    const amount = accounts[i]?.data?.parsed?.info?.tokenAmount?.amount ?? '0';
    const formatted = (Number(amount) / Math.pow(10, cfg.decimals)).toFixed(cfg.decimals);
    map[symbol] = { balance: String(amount), formatted };
  });
  return map;
}

/**
 * 🔥 获取真正的充值交易签名
 * 余额增加了，就一定有对应的交易！必须找到真实的token转入交易
 * 🔥 导出供 API 调用，实时获取交易签名
 */
export async function getSolanaDepositTransaction(
  rpcUrl: string,
  walletAddress: string,
  tokenMint: string
): Promise<string | null> {
  try {
    console.log(`[getSolanaDepositTransaction] 🔍 Querying for wallet=${walletAddress.slice(0, 12)}... token=${tokenMint.slice(0, 12)}...`);
    
    // 🔥 第一步：ATA 地址本地推导，不需要 getTokenAccountsByOwner 查一次 RPC
    let tokenAccountAddress: string;
    try {
      const { PublicKey } = await import('@solana/web3.js');
      const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
      tokenAccountAddress = getAssociatedTokenAddressSync(
        new PublicKey(tokenMint), new PublicKey(walletAddress), true,
      ).toBase58();
      console.log(`[getSolanaDepositTransaction] 📍 Token Account: ${tokenAccountAddress.slice(0, 12)}...`);
    } catch (err) {
      console.error(`[getSolanaDepositTransaction] ❌ Failed to derive Token Account:`, err);
      return null;
    }
    
    // 🔥 第二步：查询Token Account的交易历史（充值交易发生在Token Account上！）
    const response = await fetchWithTimeout(rpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://api.mulletfinance.xyz',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getSignaturesForAddress',
        params: [
          tokenAccountAddress,  // 🔥 查询Token Account而不是主钱包！
          { limit: 30 },
        ],
      }),
    });

    const result = await response.json() as any;

    if (!result.result || result.result.length === 0) {
      console.warn(`[getSolanaDepositTransaction] ❌ No transactions found for Token Account ${tokenAccountAddress?.slice(0, 10)}...`);
      return null;
    }

    console.log(`[getSolanaDepositTransaction] 📋 Found ${result.result.length} transactions on Token Account`);

    // 只看近 24 小时内的交易，避免拉取过长历史；调用方是给一笔已知存在的入金记录回填
    // 真实 hash，24 小时足够覆盖检测延迟
    const oneDayAgo = Math.floor(Date.now() / 1000) - 86400;

    for (const sig of result.result) {
      if (!sig.blockTime || sig.blockTime < oneDayAgo) {
        continue;
      }

      try {
        const txResponse = await fetchWithTimeout(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'getTransaction',
            params: [
              sig.signature,
              { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }
            ],
          }),
        });

        const txResult = await txResponse.json() as any;

        if (!txResult.result || txResult.result.meta?.err) {
          continue; // 跳过失败的交易
        }

        const tx = txResult.result;
        const postBalances = tx.meta?.postTokenBalances || [];
        const preBalances = tx.meta?.preTokenBalances || [];

        // 检查是否有我们自己这个钱包的 token 余额增加（=充值）
        for (const postBalance of postBalances) {
          // 必须是指定的 token，且变多的账户 owner 是我们自己（不能是归集转出时对方账户变多）
          if (postBalance.mint !== tokenMint || postBalance.owner !== walletAddress) {
            continue;
          }

          const preBalance = preBalances.find(
            (pre: any) => pre.accountIndex === postBalance.accountIndex
          );

          const preAmount = BigInt(preBalance?.uiTokenAmount?.amount || '0');
          const postAmount = BigInt(postBalance.uiTokenAmount?.amount || '0');

          if (postAmount > preAmount) {
            const diff = postAmount - preAmount;
            const ageSeconds = Math.floor(Date.now() / 1000) - sig.blockTime;
            console.log(`[getSolanaDepositTransaction] ✅ Found deposit tx: ${sig.signature.slice(0, 12)}... (+${diff} tokens, ${ageSeconds}s ago)`);
            return sig.signature;
          }
        }
      } catch (txError) {
        console.error(`[getSolanaDepositTransaction] Error parsing tx ${sig.signature.slice(0, 12)}:`, txError);
        continue;
      }
    }

    console.warn(`[getSolanaDepositTransaction] ⚠️ No matching deposit tx found in last 24h for ${walletAddress.slice(0, 10)}...`);
    return null;
  } catch (error) {
    console.error(`[getSolanaDepositTransaction] ❌ Critical error:`, error);
    return null;
  }
}

/** TRON 真实 txid 为 64-hex（无 0x，与区块浏览器/TronGrid 一致）；eth_getLogs 返回带 0x，去掉前缀 */
function normalizeTronTxId(hash: string | undefined): string | null {
  if (!hash) return null;
  return hash.startsWith('0x') ? hash.slice(2) : hash;
}

/**
 * 同一钱包多个币种（USDC/USDT）合并成一次 eth_getLogs（address 传数组），取代
 * 逐币种各查一次——Ankr 按调用次数计费，跟单次查询的区块跨度无关，合并调用次数
 * 直接省钱。合并查询的起点取"所有币种里游标最旧的那个"，保证任何币种都不会漏扫；
 * 查回来的结果按 log.address 分流到对应币种，再用该币种自己的游标过滤掉早于自己
 * 进度的记录——防止游标较新的币种因为区间取的是"最旧游标"而被重复处理。
 */
export async function getNewTronTokenTransfersMulti(
  walletAddress: string,
  tokens: Record<string, { address: string; decimals: number }>,
  ankrApiKey: string,
  cursors: Record<string, number | null>,
  preFetchedLatestBlock?: number | null,
  tronGridApiKey?: string,
  requiredConfirmations = REQUIRED_CONFIRMATIONS.tron,
): Promise<Record<string, { transfers: ScannedTransfer[]; newestBlock: number | null }>> {
  const entries = Object.entries(tokens);
  const fallbackResult = (): Record<string, { transfers: Array<{ signature: string; amount: bigint; fromAddress?: string }>; newestBlock: number | null }> => {
    const out: Record<string, { transfers: Array<{ signature: string; amount: bigint }>; newestBlock: number | null }> = {};
    for (const [symbol] of entries) out[symbol] = { transfers: [], newestBlock: cursors[symbol] ?? null };
    return out;
  };
  if (!ankrApiKey && !tronGridApiKey) return fallbackResult();
  const ankrUrl = ankrApiKey ? `https://rpc.ankr.com/tron_jsonrpc/${ankrApiKey}` : '';
  // TronGrid 自己的节点也支持 java-tron 的 eth_* JSON-RPC（与 Ankr tron_jsonrpc 同一套协议），
  // 优先走 TronGrid（专用 TRON 节点，不与 Solana/EVM 共享 Ankr 账号的速率限制）；
  // 超时/失败再退回 Ankr，两边任一挂了都还能扫到新入账，只是本轮慢一拍。
  const rpcOnce = async (url: string, headers: Record<string, string>, method: string, params: any[]): Promise<any> => {
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!resp.ok) throw new Error(`${url.includes('trongrid') ? 'trongrid_jsonrpc' : 'tron_jsonrpc'} ${method} HTTP ${resp.status}`);
    return resp.json();
  };
  const rpc = async (method: string, params: any[]): Promise<any> => {
    if (tronGridApiKey) {
      try {
        return await rpcOnce('https://api.trongrid.io/jsonrpc', { 'Content-Type': 'application/json', 'TRON-PRO-API-KEY': tronGridApiKey }, method, params);
      } catch (e) {
        console.warn(`[getNewTronTokenTransfersMulti] TronGrid JSON-RPC ${method} 失败，回退 Ankr: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (!ankrUrl) throw new Error('[getNewTronTokenTransfersMulti] 无可用 TRON RPC provider');
    return rpcOnce(ankrUrl, { 'Content-Type': 'application/json' }, method, params);
  };
  const MAX_LOOKBACK_BLOCKS = 28800; // ~24h @ 3s/block

  try {
    const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const toTopic = '0x' + tronAddressToAbiParam(walletAddress);
    const addressHexList = entries.map(([, cfg]) => '0x' + tronAddressToAbiParam(cfg.address).slice(24));
    const addrToSymbol = new Map(entries.map(([symbol, cfg]) => [('0x' + tronAddressToAbiParam(cfg.address).slice(24)).toLowerCase(), symbol]));

    let latestBlock = preFetchedLatestBlock ?? 0;
    if (!latestBlock) {
      const bnData = await rpc('eth_blockNumber', []);
      latestBlock = parseInt(bnData?.result, 16);
    }
    if (!latestBlock) return fallbackResult();
    const confirmationDepth = requiredConfirmations ?? 1;
    const safeBlock = Math.max(0, latestBlock - Math.max(0, confirmationDepth - 1));

    const earliestAllowed = latestBlock - MAX_LOOKBACK_BLOCKS;
    const perSymbolFrom = entries.map(([symbol]) => {
      const c = cursors[symbol] ?? null;
      return c != null ? Math.max(c + 1, earliestAllowed) : earliestAllowed;
    });
    const combinedFrom = Math.min(...perSymbolFrom);
    if (combinedFrom > latestBlock) {
      const out: Record<string, { transfers: ScannedTransfer[]; newestBlock: number | null }> = {};
      for (const [symbol] of entries) out[symbol] = { transfers: [], newestBlock: safeBlock };
      return out;
    }

    let windowSize = latestBlock - combinedFrom + 1;
    let logs: any[] | null = null;
    let scannedToBlock = latestBlock;
    for (let attempt = 0; attempt < 6; attempt++) {
      const toBlockNum = Math.min(latestBlock, combinedFrom + windowSize - 1);
      const fromBlock = '0x' + Math.max(0, combinedFrom).toString(16);
      const toBlock = '0x' + toBlockNum.toString(16);

      const logsData = await rpc('eth_getLogs', [{
        fromBlock, toBlock, address: addressHexList, topics: [TRANSFER_TOPIC, null, toTopic],
      }]);
      if (Array.isArray(logsData?.result)) {
        logs = logsData.result;
        scannedToBlock = toBlockNum;
        break;
      }
      const errMsg = logsData?.error?.message || '';
      if (/range/i.test(errMsg) && windowSize > 1) {
        windowSize = Math.max(1, Math.floor(windowSize / 2));
        continue;
      }
      console.warn(`[getNewTronTokenTransfersMulti] eth_getLogs 异常: ${JSON.stringify(logsData).slice(0, 200)}`);
      return fallbackResult();
    }
    if (!logs) {
      console.warn(`[getNewTronTokenTransfersMulti] eth_getLogs 折半窗口多次仍失败，本轮跳过`);
      return fallbackResult();
    }

    const bucketed: Record<string, ScannedTransfer[]> = {};
    for (const [symbol] of entries) bucketed[symbol] = [];
    for (const log of logs) {
      const symbol = addrToSymbol.get(String(log.address ?? '').toLowerCase());
      if (!symbol) continue;
      const blockNum = parseInt(log.blockNumber, 16);
      const ownCursor = cursors[symbol] ?? null;
      if (ownCursor != null && blockNum <= ownCursor) continue; // 早于自己游标，防止合并区间导致重复处理
      const sig = normalizeTronTxId(log.transactionHash);
      const amount = BigInt(log.data ?? '0x0');
      if (!sig || amount <= 0n) continue;
      // topics[1] = Transfer 事件的 from（indexed，32 字节 padded）——日志本就取回来了，
      // 顺手解出真实发起地址，不需要额外查交易详情。
      const fromTopic = String(log.topics?.[1] ?? '').replace(/^0x/, '').slice(-40);
      const fromAddress = fromTopic && !/^0+$/.test(fromTopic)
        ? await tronHexToBase58(fromTopic).catch(() => undefined)
        : undefined;
      bucketed[symbol]!.push({
        signature: sig,
        amount,
        fromAddress,
        confirmations: Math.max(1, latestBlock - blockNum + 1),
      });
    }

    const out: Record<string, { transfers: Array<{ signature: string; amount: bigint; fromAddress?: string }>; newestBlock: number | null }> = {};
    for (const [symbol] of entries) out[symbol] = {
      transfers: bucketed[symbol]!,
      newestBlock: Math.min(scannedToBlock, safeBlock),
    };
    return out;
  } catch (e: any) {
    console.error('[getNewTronTokenTransfersMulti] error:', e);
    return fallbackResult();
  }
}

/**
 * 同一钱包多个币种（USDC/USDT）合并成一次 eth_getLogs（address 传数组），原理同
 * getNewTronTokenTransfersMulti——Ankr 按调用次数计费，合并调用次数直接省钱；起点
 * 取所有币种里游标最旧的一个，查回来按 log.address 分流、再按各自游标过滤防重复。
 */
async function getNewEvmTokenTransfersMulti(
  rpcUrl: string,
  walletAddress: string,
  tokens: Record<string, { address: string; decimals: number }>,
  cursors: Record<string, number | null>,
  ankrFallbackUrl?: string,
  preFetchedLatestBlock?: number | null,
  requiredConfirmations = REQUIRED_CONFIRMATIONS.ethereum,
): Promise<Record<string, { transfers: ScannedTransfer[]; newestBlock: number | null }>> {
  const MAX_LOOKBACK_BLOCKS = 7200;
  const entries = Object.entries(tokens);
  const addrToSymbol = new Map(entries.map(([symbol, cfg]) => [cfg.address.toLowerCase(), symbol]));

  async function scan(url: string, knownLatestBlock?: number | null): Promise<Record<string, { transfers: ScannedTransfer[]; newestBlock: number | null }> | null> {
    try {
      const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
      const toTopic = '0x' + walletAddress.replace(/^0x/, '').toLowerCase().padStart(64, '0');

      let latestBlock = knownLatestBlock ?? 0;
      if (!latestBlock) {
        const blockNumResp = await fetchWithTimeout(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
        });
        const blockNumData = await blockNumResp.json() as any;
        latestBlock = parseInt(blockNumData.result, 16);
      }
      if (!latestBlock) return null;
      const confirmationDepth = requiredConfirmations ?? 1;
      const safeBlock = Math.max(0, latestBlock - Math.max(0, confirmationDepth - 1));

      const earliestAllowed = latestBlock - MAX_LOOKBACK_BLOCKS;
      const perSymbolFrom = entries.map(([symbol]) => {
        const c = cursors[symbol] ?? null;
        return c != null ? Math.max(c + 1, earliestAllowed) : earliestAllowed;
      });
      const combinedFrom = Math.min(...perSymbolFrom);
      if (combinedFrom > latestBlock) {
        const out: Record<string, { transfers: ScannedTransfer[]; newestBlock: number | null }> = {};
        for (const [symbol] of entries) out[symbol] = { transfers: [], newestBlock: safeBlock };
        return out;
      }

      const fromBlock = '0x' + Math.max(0, combinedFrom).toString(16);
      const toBlock = '0x' + latestBlock.toString(16);
      const addressList = entries.map(([, cfg]) => cfg.address);

      const logsResp = await fetchWithTimeout(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'eth_getLogs',
          params: [{ fromBlock, toBlock, address: addressList, topics: [TRANSFER_TOPIC, null, toTopic] }],
        }),
      });
      const logsData = await logsResp.json() as any;
      if (!Array.isArray(logsData?.result)) return null;

      const bucketed: Record<string, ScannedTransfer[]> = {};
      for (const [symbol] of entries) bucketed[symbol] = [];
      for (const log of logsData.result) {
        const symbol = addrToSymbol.get(String(log.address ?? '').toLowerCase());
        if (!symbol) continue;
        const blockNum = parseInt(log.blockNumber, 16);
        const ownCursor = cursors[symbol] ?? null;
        if (ownCursor != null && blockNum <= ownCursor) continue; // 早于自己游标，防止合并区间导致重复处理
        const amount = BigInt(log.data ?? '0x0');
        if (amount <= 0n) continue;
        // topics[1] = Transfer 事件的 from（indexed，32 字节 padded）——日志里本就有，直接截取即可。
        const fromTopic = String(log.topics?.[1] ?? '').replace(/^0x/, '').slice(-40);
        const fromAddress = fromTopic && !/^0+$/.test(fromTopic) ? `0x${fromTopic}` : undefined;
        bucketed[symbol]!.push({
          signature: log.transactionHash as string,
          amount,
          fromAddress,
          confirmations: Math.max(1, latestBlock - blockNum + 1),
        });
      }

      const out: Record<string, { transfers: Array<{ signature: string; amount: bigint; fromAddress?: string }>; newestBlock: number | null }> = {};
      for (const [symbol] of entries) out[symbol] = { transfers: bucketed[symbol]!, newestBlock: safeBlock };
      return out;
    } catch (e: any) {
      console.warn(`[getNewEvmTokenTransfersMulti] ${url.slice(0, 40)} error: ${e.message}`, e);
      return null;
    }
  }

  const primary = await scan(rpcUrl, preFetchedLatestBlock);
  if (primary) return primary;
  if (ankrFallbackUrl && ankrFallbackUrl !== rpcUrl) {
    const fallback = await scan(ankrFallbackUrl);
    if (fallback) return fallback;
  }
  const out: Record<string, { transfers: Array<{ signature: string; amount: bigint }>; newestBlock: number | null }> = {};
  for (const [symbol] of entries) out[symbol] = { transfers: [], newestBlock: cursors[symbol] ?? null };
  return out;
}

/**
 * 🔥 根据 Solana 钱包地址获取 Privy Wallet ID
 * 用于自动 swap 时签名交易
 */
async function getPrivyWalletIdByAddress(env: Env, walletAddress: string): Promise<string | null> {
  try {
    // 遍历所有 walletId 查找对应的地址
    const walletPrefix = 'solana:wallet:address:';
    const list = await env.stateStore?.list({ prefix: walletPrefix, limit: 1000 });
    
    if (list?.keys) {
      for (const key of list.keys) {
        const address = await env.stateStore?.get(key.name);
        if (address === walletAddress) {
          // 从 key 中提取 walletId
          const walletId = key.name.replace(walletPrefix, '');
          console.log(`[getPrivyWalletIdByAddress] Found walletId: ${walletId.slice(0, 10)}... for address: ${walletAddress.slice(0, 10)}...`);
          return walletId;
        }
      }
    }
    
    console.log(`[getPrivyWalletIdByAddress] WalletId not found for address: ${walletAddress.slice(0, 10)}...`);
    return null;
  } catch (error) {
    console.error(`[getPrivyWalletIdByAddress] Error:`, error);
    return null;
  }
}

/**
 * 按签名游标扫描该 Solana Token Account 之后的新交易，逐笔核实 postTokenBalances 里
 * 余额变多的账户 owner 是不是我们自己监控的钱包，是的话才算一笔入账。
 *
 * 不依赖余额差值（previousBalance/currentBalance）来判断有没有新入账、也不用它反推
 * 该找哪笔交易——游标只前进、不依赖时间窗口，每笔入账只认它自己的真实签名+真实金额，
 * 天然按签名去重，不会漏、也不会把归集转出（金库那头余额变多）误判成用户入金。
 */
export async function getNewSolanaTokenTransfers(
  rpcUrl: string,
  walletAddress: string,
  tokenMint: string,
  sinceSignature: string | null,
): Promise<{ transfers: Array<{ signature: string; amount: bigint; fromAddress?: string }>; newestSignature: string | null }> {
  try {
    // ATA 地址是 (mint, owner) 的确定性推导结果，本地算就行，不需要 getTokenAccountsByOwner
    // 查一次 RPC 才能拿到——入金都打到标准 ATA，与 batchSolanaTokenBalances 用的是同一套推导，
    // 已验证等价。省下这次 RPC 调用是这条路径 Ankr 成本最大的一块（每钱包每币种每轮都会调）。
    const { PublicKey } = await import('@solana/web3.js');
    const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
    const tokenAccountAddress = getAssociatedTokenAddressSync(
      new PublicKey(tokenMint), new PublicKey(walletAddress), true,
    ).toBase58();

    // 唯一没有备用 provider 的单点调用——只打 Ankr，超时/失败重试一次再放弃。
    const fetchSignatures = async (params: Record<string, unknown>) => {
      return await fetchJsonWithRetry(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Origin': 'https://api.mulletfinance.xyz' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: [tokenAccountAddress, params] }),
      });
    };

    const sigParams: Record<string, unknown> = { limit: 30, commitment: 'finalized' };
    if (sinceSignature) sigParams.until = sinceSignature;
    let sigResult = await fetchSignatures(sigParams);

    // Ankr（或任何 RPC 节点）对较早的签名有留存期限，一旦 until 指向的那笔签名被节点
    // 裁剪掉，会直接返回 JSON-RPC 错误（如 code -32020 "Transaction ... not found"），
    // 而不是把 until 当无效值忽略——`sigResult.result` 这时是 undefined，`|| []` 会把
    // 它悄悄吃成"这批没有新签名"，游标从此永远卡在这个 until 值上、每轮都稳定复现同一个
    // 错误，而且这个错误从不抛异常、不会被任何 catch/log 捕获。发现是 signature-not-found
    // 类错误时丢弃 until 重新查一次最新 30 笔（不看游标位置），让游标能重新往前走；
    // 代价是最坏情况下会漏检 cursor 与最新 30 笔之间、且此次仍未覆盖到的历史入账，
    // 但相比"永久卡死、后续入账全部检测不到"是远小得多的风险，且下游按签名去重是幂等的。
    if (sigResult.error && sinceSignature) {
      console.warn(`[getNewSolanaTokenTransfers] until=${sinceSignature.slice(0, 12)}... rejected by RPC (${JSON.stringify(sigResult.error)}), retrying without until`);
      sigResult = await fetchSignatures({ limit: 30, commitment: 'finalized' });
    }

    const sigs: Array<{ signature: string; err: unknown }> = sigResult.result || [];
    if (sigs.length === 0) return { transfers: [], newestSignature: sinceSignature };

    // getSignaturesForAddress 按时间倒序返回（最新在前，sigs[0] 最新）。
    // 每笔独立按签名去重，处理顺序不影响正确性——并发查，而不是挨个 await，避免AbortError。
    const perTx = await Promise.all(sigs.map(async (sig) => {
      if (sig.err) return { signature: sig.signature, ok: true, found: [] as Array<{ signature: string; amount: bigint; fromAddress?: string }> };
      try {
        const txResp = await fetchWithTimeout(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'finalized' }] }),
        });
        const txResult = await txResp.json() as any;
        if (!txResult.result) return { signature: sig.signature, ok: false, found: [] };
        if (txResult.result.meta?.err) return { signature: sig.signature, ok: true, found: [] };
        const tx = txResult.result;
        const postBalances: any[] = tx.meta?.postTokenBalances || [];
        const preBalances: any[] = tx.meta?.preTokenBalances || [];
        const found: Array<{ signature: string; amount: bigint; fromAddress?: string }> = [];
        for (const post of postBalances) {
          // 必须校验 owner === 我们自己的钱包，否则归集转出时金库那头的余额增长
          // 会被误判成我们钱包的新入金。
          if (post.mint !== tokenMint || post.owner !== walletAddress) continue;
          const pre = preBalances.find((p: any) => p.accountIndex === post.accountIndex);
          const preAmt = BigInt(pre?.uiTokenAmount?.amount || '0');
          const postAmt = BigInt(post.uiTokenAmount?.amount || '0');
          if (postAmt > preAmt) {
            // 真实发起地址：同一笔交易里，同 mint 下余额减少的那个账户的 owner——
            // 这笔交易已经整个拉下来了（preBalances/postBalances 本就在手），不需要额外 RPC。
            let fromAddress: string | undefined;
            for (const otherPost of postBalances) {
              if (otherPost.mint !== tokenMint || otherPost.accountIndex === post.accountIndex) continue;
              const otherPre = preBalances.find((p: any) => p.accountIndex === otherPost.accountIndex);
              const otherPreAmt = BigInt(otherPre?.uiTokenAmount?.amount || '0');
              const otherPostAmt = BigInt(otherPost.uiTokenAmount?.amount || '0');
              if (otherPreAmt > otherPostAmt) { fromAddress = otherPost.owner; break; }
            }
            found.push({ signature: sig.signature, amount: postAmt - preAmt, fromAddress });
          }
        }
        return { signature: sig.signature, ok: true, found };
      } catch (txError) {
        console.error(`[getNewSolanaTokenTransfers] Error parsing tx ${sig.signature.slice(0, 12)}:`, txError);
        return { signature: sig.signature, ok: false, found: [] as Array<{ signature: string; amount: bigint; fromAddress?: string }> };
      }
    }));

    // 游标只能推进到"从上次游标起、连续都处理成功"的那一条为止——不能像过去那样无条件
    // 推到 sigs[0]（批次最新一条）：如果某笔 getTransaction 超时失败，但比它新的那些都成功了，
    // 无条件推进会让这笔失败的交易永远退出下次扫描窗口（until 是排他的边界），如果它恰好是
    // 一笔真实入账就永久丢单。按时间从旧到新走，遇到第一个失败就停止推进，未推进的部分下次
    // 整批重扫——重复处理已成功的签名是安全的（天然按签名去重，见函数顶部注释）。
    let newestSignature = sinceSignature;
    for (let i = perTx.length - 1; i >= 0; i--) {
      if (!perTx[i]!.ok) break;
      newestSignature = perTx[i]!.signature;
    }
    const transfers = perTx.flatMap((p) => p.found);
    return { transfers, newestSignature };
  } catch (error) {
    console.error('[getNewSolanaTokenTransfers] Critical error:', error);
    return { transfers: [], newestSignature: sinceSignature };
  }
}

/**
 * 检查单个钱包的所有代币余额
 */
export async function checkWalletDeposits(
  env: Env,
  chain: string,
  walletAddress: string,
  privyUserId: string,
  trustedEvent?: TrustedDepositEvent,
): Promise<DepositDetection[]> {
  const deposits: DepositDetection[] = [];
  const tokens = TOKEN_CONFIG[chain as keyof typeof TOKEN_CONFIG];
  
  if (!tokens) {
    console.warn(`[DepositMonitor] Unsupported chain: ${chain}`);
    return deposits;
  }

  const trustedToken = trustedEvent
    ? Object.entries(tokens).find(([, config]) =>
        chain === 'ethereum' || chain === 'bsc'
          ? config.address.toLowerCase() === trustedEvent.assetAddress.toLowerCase()
          : config.address === trustedEvent.assetAddress)
    : undefined;
  if (trustedEvent && !trustedToken) {
    console.warn(`[DepositMonitor] Trusted webhook asset is not configured: ${chain}:${trustedEvent.assetAddress}`);
    return deposits;
  }

  const rpcUrl = getRpcUrl(chain, env);

  // ⚡ 批量预取：把同一钱包的多币种余额合并成一次 RPC（Solana→getMultipleAccounts）。
  // EVM/TRON 不查余额——入金检测全靠下面的游标扫描，余额结果在这两条链上纯粹只进日志，
  // 没有任何判断/归集逻辑依赖它（Solana 有"非 USDC 自动 swap"/"残留 USDC 兜底归集"两处
  // 真实依赖，必须保留）。省下 eth_call/triggerconstantcontract 这部分 Ankr 开销。
  let batchBalances: TokenBalanceMap | null = null;
  try {
    if (chain === 'solana' && !trustedEvent) {
      batchBalances = await batchSolanaTokenBalances(rpcUrl, walletAddress, tokens as any);
    }
  } catch (e) {
    console.warn(`[DepositMonitor] 批量取余额失败，回退逐币种 (${chain} ${walletAddress.slice(0, 10)}): ${e instanceof Error ? e.message : e}`);
    batchBalances = null;
  }

  // ⚡ 同一钱包的多个币种（USDC/USDT）共用同一个"最新区块号"——分开查是纯浪费
  // （Ankr 账单里 eth_blockNumber 一天几万次的大头）。这里查一次，下面按币种扫转账时传进去。
  let sharedLatestBlock: number | null = null;
  if (!trustedEvent && (chain === 'ethereum' || chain === 'bsc')) {
    try {
      const bnResp = await fetchWithTimeout(rpcUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      });
      const bnData = await bnResp.json() as any;
      sharedLatestBlock = parseInt(bnData?.result, 16) || null;
    } catch (e) {
      console.warn(`[DepositMonitor] 预取 ${chain} blockNumber 失败，逐币种各自查: ${e instanceof Error ? e.message : e}`);
    }
  } else if (!trustedEvent && chain === 'tron' && (env.TRONGRID_API_KEY || env.ANKR_API_KEY)) {
    try {
      const useTronGrid = !!env.TRONGRID_API_KEY;
      const bnResp = await fetchWithTimeout(
        useTronGrid ? 'https://api.trongrid.io/jsonrpc' : `https://rpc.ankr.com/tron_jsonrpc/${env.ANKR_API_KEY}`,
        {
          method: 'POST',
          headers: useTronGrid
            ? { 'Content-Type': 'application/json', 'TRON-PRO-API-KEY': env.TRONGRID_API_KEY! }
            : { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
        },
      );
      const bnData = await bnResp.json() as any;
      sharedLatestBlock = parseInt(bnData?.result, 16) || null;
    } catch (e) {
      console.warn(`[DepositMonitor] 预取 tron blockNumber 失败，逐币种各自查: ${e instanceof Error ? e.message : e}`);
    }
  }

  // ⚡ 同一钱包的多个币种（USDC/USDT）合并成一次 eth_getLogs，取代逐币种各查一次——
  // 见 getNewTronTokenTransfersMulti/getNewEvmTokenTransfersMulti 顶部注释。游标批量
  // 读一次（kvGetMany），供下面合并查询和每币种循环共用，不再逐币种各自 get。
  let multiCursors: Record<string, number | null> = {};
  let precomputedTransfers: Record<string, { transfers: ScannedTransfer[]; newestBlock: number | null }> | null = null;
  if (!trustedEvent && (chain === 'tron' || chain === 'ethereum' || chain === 'bsc')) {
    const symbols = Object.keys(tokens);
    const cursorKeys = symbols.map((symbol) => `deposit:sigcursor:${chain}:${symbol}:${walletAddress}`);
    const cursorMap = await kvGetMany(env, cursorKeys);
    for (const symbol of symbols) {
      const raw = cursorMap.get(`deposit:sigcursor:${chain}:${symbol}:${walletAddress}`);
      multiCursors[symbol] = raw ? parseInt(raw, 10) : null;
    }

    if (chain === 'tron') {
      precomputedTransfers = await getNewTronTokenTransfersMulti(
        walletAddress,
        tokens as any,
        env.ANKR_API_KEY ?? '',
        multiCursors,
        sharedLatestBlock,
        env.TRONGRID_API_KEY,
        REQUIRED_CONFIRMATIONS.tron,
      );
    } else {
      const ankrEvmUrl = env.ANKR_API_KEY
        ? `https://rpc.ankr.com/${chain === 'ethereum' ? 'eth' : 'bsc'}/${env.ANKR_API_KEY}`
        : undefined;
      precomputedTransfers = await getNewEvmTokenTransfersMulti(
        rpcUrl,
        walletAddress,
        tokens as any,
        multiCursors,
        ankrEvmUrl,
        sharedLatestBlock,
        REQUIRED_CONFIRMATIONS[chain] ?? 1,
      );
    }
  }

  for (const [symbol, config] of Object.entries(tokens)) {
    try {
      if (trustedToken && trustedToken[0] !== symbol) continue;

      const balanceKey = `deposit:balance:${chain}:${symbol}:${walletAddress}`;
      const previousBalance = await env.stateStore?.get(balanceKey) || '0';
      let balanceResult: { balance: string; formatted: string };

      console.log(`[DepositMonitor] Checking ${chain} ${symbol} for ${walletAddress.slice(0, 10)}...`);

      // 优先用批量结果；Solana 缺失时逐币种回退查询。EVM/TRON 不查余额（纯日志用途，
      // 见上方批量预取处的说明），占位值即可。
      if (trustedEvent) {
        const trustedBalance = BigInt(previousBalance) + BigInt(trustedEvent.rawAmount);
        balanceResult = {
          balance: trustedBalance.toString(),
          formatted: (Number(trustedBalance) / Math.pow(10, config.decimals)).toFixed(config.decimals),
        };
      } else if (batchBalances && batchBalances[symbol]) {
        balanceResult = batchBalances[symbol];
      } else if (chain === 'solana') {
        balanceResult = await checkSolanaTokenBalance(rpcUrl, walletAddress, config.address, config.decimals);
      } else {
        balanceResult = { balance: '0', formatted: '0.000000' };
      }

      console.log(`[DepositMonitor] ${chain} ${symbol} balance:`, balanceResult);

      // balanceKey 现在只用于管理端点展示/日志，不再参与任何一条链的检测判定——
      // 三条链统一改成游标扫描真实交易（Solana 按签名游标，TRON/EVM 按区块号游标），
      // 见 getNewSolanaTokenTransfers/getNewTronTokenTransfersMulti/getNewEvmTokenTransfersMulti
      // 顶部注释：游标只前进、不依赖时间窗口，不会漏、不会因为余额基线漂移而算错。
      const currentBalance = balanceResult.balance;
      const currentBigInt = BigInt(currentBalance); // 下方"残留余额兜底归集"用，非检测判定
      console.log(`[DepositMonitor] ${chain} ${symbol} previous=${previousBalance} current=${currentBalance}`);

      let newTransfers: ScannedTransfer[] = [];
      const cursorKey = `deposit:sigcursor:${chain}:${symbol}:${walletAddress}`;
      const scanStart = Date.now();
      if (trustedEvent) {
        newTransfers = [{
          signature: trustedEvent.txHash,
          amount: BigInt(trustedEvent.rawAmount),
          fromAddress: trustedEvent.fromAddress,
          // A verified webhook proves that Privy observed the transfer, not that the
          // source chain reached finality. It grants ZERO on-chain confirmations —
          // the deposit starts at pending (0/N) and RPC/Cron scans advance it later.
          // fallbackConfirmations=0: webhook 不携带确认数时按 0 处理，绝不冒充链上最终性。
          confirmations: normalizeDepositConfirmations(trustedEvent.confirmations, REQUIRED_CONFIRMATIONS[chain] ?? 1, 0),
        }];
      } else if (chain === 'solana') {
        const cursor = (await env.stateStore?.get(cursorKey)) || null;
        const { transfers, newestSignature } = await getNewSolanaTokenTransfers(rpcUrl, walletAddress, config.address, cursor);
        newTransfers = transfers;
        // 游标无论本轮有没有发现新入账都要推进，避免下次重复扫描同一批签名（含归集转出）。
        if (newestSignature && newestSignature !== cursor) {
          await env.stateStore?.put(cursorKey, newestSignature);
        }
      } else if (chain === 'tron' || chain === 'ethereum' || chain === 'bsc') {
        // 合并查询的结果（见循环外 getNewTronTokenTransfersMulti/getNewEvmTokenTransfersMulti），
        // 游标也已经在循环外批量读过一次，这里直接复用，不再逐币种各自 get。
        const cursor = multiCursors[symbol] ?? null;
        const precomputed = precomputedTransfers?.[symbol];
        const transfers = precomputed?.transfers ?? [];
        const newestBlock = precomputed?.newestBlock ?? null;
        newTransfers = transfers;
        if (newestBlock != null && newestBlock !== cursor) {
          await env.stateStore?.put(cursorKey, String(newestBlock));
        }
      }
      const scanMs = Date.now() - scanStart;

      const diff = newTransfers.reduce((s, t) => s + t.amount, 0n);

      // 检测到新入账：三条链都已经是游标扫描出的真实交易，直接用，不需要再靠余额差值
      // 反推该找哪一笔、也不需要"找不齐就拆一条兜底记录"。
      if (diff > 0n) {
        const diffFormatted = (Number(diff) / Math.pow(10, config.decimals)).toFixed(config.decimals);

        console.log(`[DepositMonitor] ✅ Detected ${chain} ${symbol} deposit:`, {
          address: walletAddress.slice(0, 10) + '...',
          amount: diffFormatted,
          transfers: newTransfers.map(t => `${t.amount}(${t.signature.slice(0, 8)}...)`),
          scanMs,
        });

        // 正常情况（单笔）：1 条记录；同一轮询窗口内收到多笔转账时：N 条各自独立的记录，
        // 每条都有自己真实的 amount + txHash（来自游标扫描的真实交易），各自独立走
        // 下面的建档+铸币流程，不存在"合并总额配错 hash"的问题。
        const depositRecordsThisDetection: DepositDetection[] = newTransfers.map((t) => ({
          chain,
          token: symbol,
          address: walletAddress,
          amount: (Number(t.amount) / Math.pow(10, config.decimals)).toFixed(config.decimals),
          rawAmount: t.amount.toString(),
          txHash: normalizeDepositTxHash(chain, t.signature),
          fromAddress: t.fromAddress,
          previousBalance,
          newBalance: currentBalance,
          timestamp: new Date().toISOString(),
          privyUserId,
          confirmations: t.confirmations ?? REQUIRED_CONFIRMATIONS[chain] ?? 1,
        }));

        if (depositRecordsThisDetection.length > 1) {
          console.log(`[DepositMonitor] 🔀 ${chain} 本轮发现 ${depositRecordsThisDetection.length} 笔独立入金: ${depositRecordsThisDetection.map(r => `${r.amount}(${r.txHash?.slice(0, 8)}...)`).join(', ')}`);
        }

        // 🔥 先更新余额，防止重复检测同一笔充值（无论拆成几条记录，最终余额只需写一次）
        // ⚠️ 即使 D1 保存失败，也要更新余额，否则会无限循环
        await env.stateStore?.put(balanceKey, currentBalance);

        for (const splitRecord of depositRecordsThisDetection) {
          const splitStart = Date.now();
          deposits.push(splitRecord);

          // 记录充值事件到 KV（key 带 txHash 区分同一毫秒内拆出的多条记录）
          const eventKey = `deposit:event:${chain}:${walletAddress}:${Date.now()}:${splitRecord.txHash ?? Math.random().toString(36).slice(2)}`;
          await env.stateStore?.put(eventKey, JSON.stringify(splitRecord), {
            expirationTtl: 86400 * 30, // 30 天
          });

          // 🔥 写入 D1 数据库，供 Java 服务轮询
          const d1Start = Date.now();
          try {
            await saveDepositToD1(env, splitRecord);
          } catch (error: any) {
            console.error(`[DepositMonitor] ❌ D1 save failed (balance already updated):`, {
              error: error.message,
              depositId: splitRecord.address.slice(0, 10),
              amount: splitRecord.amount,
              chain: splitRecord.chain,
            });
            // ⚠️ D1 失败不影响余额更新，避免无限重复检测
          }
          const d1Ms = Date.now() - d1Start;

          const requiredConfirmations = REQUIRED_CONFIRMATIONS[chain] ?? 1;
          const currentConfirmations = normalizeDepositConfirmations(splitRecord.confirmations, requiredConfirmations);
          if (currentConfirmations < requiredConfirmations) {
            console.log(`[DepositMonitor] ⏳ Confirmation pending: txHash=${splitRecord.txHash?.slice(0, 12)} ${currentConfirmations}/${requiredConfirmations}`);
            continue;
          }

          // 🔥 Direct mode: EVM/TRON 入金 → 从 musd ld 转出等额 MUSD
          // 按拆分后的每条记录（各自真实 rawAmount + txHash，来自游标扫描的真实交易）
          // 独立铸造，而不是用外层合并后的 diff——否则窗口内多笔转账只会铸一次合并
          // 金额、且只挂最后一笔的 hash。单笔场景下 depositRecordsThisDetection 恒为
          // 单条，splitRecord.rawAmount === diff，行为与单笔时完全一致。
          if (['ethereum', 'bsc', 'tron'].includes(chain) && env.DEPOSIT_DEBRIDGE_ENABLED !== 'true') {
            try {
              // 无 txHash 时用 prevBalance+本条 rawAmount 区分同额多次入金，避免碰撞
              const dedupKey = splitRecord.txHash
                ? `musd:mint:dedup:${splitRecord.txHash}`
                : `musd:mint:dedup:${walletAddress}:${previousBalance}:${splitRecord.rawAmount}`;
              const alreadyMinted = await env.stateStore?.get(dedupKey);
              if (alreadyMinted) {
                console.log(`[DepositMonitor] ⏭️ MUSD already transferred for direct deposit, skipping: ${dedupKey}`);
                await completeConfirmedDepositLedger(env, splitRecord.txHash);
              } else if (privyUserId && privyUserId !== 'unknown') {
                await env.stateStore?.put(dedupKey, '1', { expirationTtl: 86400 * 7 });
                const mintAmount = BigInt(splitRecord.rawAmount);
                console.log(`[DepositMonitor] 🪙 Direct mode: transferring ${mintAmount.toString()} MUSD from warm vault for userId=${privyUserId} (${chain} ${symbol})...`);
                const issuanceTxKey = splitRecord.txHash || `kv:${dedupKey}`;
                const musdIssueTxKeyD = `musdissue_${issuanceTxKey.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
                // 最低入金累计闸门：未达 (账户,链+币种) 累计最低额 → 只落累计行不发放
                const gateD = await musdMinDepositGate(env, { tradeAccountId: privyUserId, amountMicro: mintAmount, chain, symbol, depositTxHash: issuanceTxKey, safeheronTxKey: musdIssueTxKeyD });
                // ⚠️ 必须 await（而非 fire-and-forget .then()）：Cloudflare Workers 的 cron 调用在
                //    scheduled() 返回后可能回收执行上下文，未 await 的嵌套 Promise 链可能在网络往返
                //    完成前被终止，导致 musd_deposit 写入（含本文件的诊断日志）静默永不执行。
                if (gateD.issue) try {
                  // 逐笔独立发放（本笔 + 认领到的累计行各自一笔 Safeheron 交易）；
                  // 失败的累计行自动回滚认领，本笔失败会在此统一抛出。
                  const { currentTxHash: sig, currentMusdAddress: issuedMusdAddrD } = await issueGatedMusdItems(env, gateD, privyUserId, 'direct');
                  // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）；
                  //    webhook/兜底轮询按 safeheronTxKey 翻 confirmed。
                  if (env.D1_SAFEHERON_DATABASE && issuedMusdAddrD) {
                    try {
                      const { drizzle: drzlMdD } = await import('drizzle-orm/d1');
                      const mdSchemaD = await import('../database/safeheron-schema');
                      const mdDbD = drzlMdD(env.D1_SAFEHERON_DATABASE, { schema: mdSchemaD });
                      const { chainNetwork: cnD, contractAddress: caD, coinKey: ckD } = resolveSourceChainInfo(chain, symbol);
                      const insD = await mdDbD.insert(mdSchemaD.musdDeposits).values({
                        tradeAccountId: privyUserId,
                        musdAddress: issuedMusdAddrD,
                        musdTxHash: null,
                        amount: (Number(mintAmount) / 1_000_000).toFixed(6),
                        coinKey: ckD,
                        depositTxHash: issuanceTxKey,
                        safeheronTxKey: musdIssueTxKeyD,
                        chainNetwork: cnD,
                        contractAddress: caD,
                        status: 'pending',
                      }).onConflictDoUpdate({
                        // 同 hash 已存在的行若是"发放失败停靠"的累计行（issued=0 无 key），本次真实
                        // 发放后就地转正挂 key——否则它滞留累计态，将来触发合并会把同一笔再发一份。
                        // 已确认/已认领的行 setWhere 不命中，等价 DoNothing。
                        target: mdSchemaD.musdDeposits.depositTxHash,
                        set: { musdAddress: issuedMusdAddrD, safeheronTxKey: musdIssueTxKeyD, musdIssued: 1, status: 'pending' },
                        setWhere: sql`musd_issued = 0 AND safeheron_tx_key IS NULL`,
                      }).returning({ id: mdSchemaD.musdDeposits.id });
                      console.log(`[MUSD Deposit] insert (direct) result: ${JSON.stringify(insD)} depositTxHash=${issuanceTxKey}`);
                    } catch (mdErrD: any) {
                      console.error('[MUSD Deposit] Failed to insert pending musd_deposit (direct):', mdErrD.message, mdErrD.stack, mdErrD.cause);
                      await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrD, amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey, error: mdErrD });
                    }
                  } else {
                    console.error(`[MUSD Deposit] skipped insert (direct): hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrD=${issuedMusdAddrD} depositTxHash=${issuanceTxKey}`);
                    await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrD ?? '', amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrD=${issuedMusdAddrD}` });
                  }
                  await completeConfirmedDepositLedger(env, splitRecord.txHash);
                } catch (issueErrD: any) {
                  console.error(`[DepositMonitor] ❌ MUSD transfer FAILED (direct): userId=${privyUserId} amount=${mintAmount.toString()} error=${issueErrD.message}`, issueErrD);
                  // currentParked=true：本笔已停靠为累计行（等下笔触发合并发放），必须保留
                  // 防重 key——删了 key 一旦重扫会再发一份，加上停靠行合并又发一份 = 双发。
                  if (!issueErrD?.currentParked) await env.stateStore?.delete(dedupKey);
                }
              } else {
                console.warn(`[DepositMonitor] ⚠️ MUSD transfer skipped (direct): unknown userId for ${walletAddress.slice(0, 12)}`);
              }
            } catch (mintErrD: any) {
              console.error(`[DepositMonitor] ❌ MUSD direct transfer error:`, mintErrD);
            }
          }

          // 🔥 Solana USDT 直接到账（swap 关闭时）→ 从 warm vault 发等额 MUSD，不做 swap。
          // 按拆分后的每条记录（各自真实 rawAmount + txHash）独立铸造——同一个坑之前只在
          // TRON/EVM 修过，这里之前仍用循环外的合并 depositRecord（拆分数组最后一条），
          // 窗口内多笔转账只会铸一次合并金额、且只挂最后一笔的 hash。归集不在此处做，
          // 统一收口到策略执行器（collection-executor.ts）。
          if (chain === 'solana' && symbol === 'USDT' && env.DEPOSIT_SWAP_ENABLED === 'false' && env.DEPOSIT_DIRECT_ENABLED !== 'false') {
            try {
              const dedupKeyUsdt = splitRecord.txHash
                ? `musd:mint:dedup:${splitRecord.txHash}`
                : `musd:mint:dedup:${walletAddress}:${previousBalance}:${splitRecord.rawAmount}`;
              const alreadyMintedUsdt = await env.stateStore?.get(dedupKeyUsdt);
              if (alreadyMintedUsdt) {
                console.log(`[DepositMonitor] ⏭️ MUSD already issued for Solana USDT, skipping: ${dedupKeyUsdt}`);
                await completeConfirmedDepositLedger(env, splitRecord.txHash);
              } else if (privyUserId && privyUserId !== 'unknown') {
                await env.stateStore?.put(dedupKeyUsdt, '1', { expirationTtl: 86400 * 7 });
                const mintAmountUsdt = BigInt(splitRecord.rawAmount);
                console.log(`[DepositMonitor] 🪙 Solana USDT direct: issuing ${mintAmountUsdt.toString()} MUSD for userId=${privyUserId}...`);
                const issuanceTxKeyUsdt = splitRecord.txHash || `kv:${dedupKeyUsdt}`;
                const musdIssueTxKeyUsdt = `musdissue_${issuanceTxKeyUsdt.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
                // 最低入金累计闸门：未达 (账户,链+币种) 累计最低额 → 只落累计行不发放
                const gateUsdt = await musdMinDepositGate(env, { tradeAccountId: privyUserId, amountMicro: mintAmountUsdt, chain, symbol, depositTxHash: issuanceTxKeyUsdt, safeheronTxKey: musdIssueTxKeyUsdt });
                if (gateUsdt.issue) try {
                  // 逐笔独立发放（本笔 + 认领到的累计行各自一笔 Safeheron 交易）
                  const { currentTxHash: sig, currentMusdAddress: issuedMusdAddrUsdt } = await issueGatedMusdItems(env, gateUsdt, privyUserId, 'Solana USDT direct');
                  // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）；
                  //    webhook/兜底轮询按 safeheronTxKey 翻 confirmed。
                  if (env.D1_SAFEHERON_DATABASE && issuedMusdAddrUsdt) {
                    try {
                      const { drizzle: drzlMdUsdt } = await import('drizzle-orm/d1');
                      const mdSchemaUsdt = await import('../database/safeheron-schema');
                      const mdDbUsdt = drzlMdUsdt(env.D1_SAFEHERON_DATABASE, { schema: mdSchemaUsdt });
                      const { chainNetwork: cnUsdt, contractAddress: caUsdt, coinKey: ckUsdt } = resolveSourceChainInfo(chain, symbol);
                      const insUsdt = await mdDbUsdt.insert(mdSchemaUsdt.musdDeposits).values({
                        tradeAccountId: privyUserId,
                        musdAddress: issuedMusdAddrUsdt,
                        musdTxHash: null,
                        amount: (Number(mintAmountUsdt) / 1_000_000).toFixed(6),
                        coinKey: ckUsdt,
                        depositTxHash: issuanceTxKeyUsdt,
                        safeheronTxKey: musdIssueTxKeyUsdt,
                        chainNetwork: cnUsdt,
                        contractAddress: caUsdt,
                        status: 'pending',
                      }).onConflictDoUpdate({
                        // 停靠行转正（同 direct 路径注释）：issued=0 无 key 的停靠行就地挂 key，防将来合并双发
                        target: mdSchemaUsdt.musdDeposits.depositTxHash,
                        set: { musdAddress: issuedMusdAddrUsdt, safeheronTxKey: musdIssueTxKeyUsdt, musdIssued: 1, status: 'pending' },
                        setWhere: sql`musd_issued = 0 AND safeheron_tx_key IS NULL`,
                      }).returning({ id: mdSchemaUsdt.musdDeposits.id });
                      console.log(`[MUSD Deposit] insert (Solana USDT) result: ${JSON.stringify(insUsdt)} depositTxHash=${issuanceTxKeyUsdt}`);
                    } catch (mdErrUsdt: any) {
                      console.error('[MUSD Deposit] Failed to insert pending musd_deposit (Solana USDT):', mdErrUsdt.message, mdErrUsdt.stack, mdErrUsdt.cause);
                      await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrUsdt, amount: (Number(mintAmountUsdt) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKeyUsdt, error: mdErrUsdt });
                    }
                  } else {
                    console.error(`[MUSD Deposit] skipped insert (Solana USDT): hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrUsdt=${issuedMusdAddrUsdt} depositTxHash=${issuanceTxKeyUsdt}`);
                    await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddrUsdt ?? '', amount: (Number(mintAmountUsdt) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKeyUsdt, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrUsdt=${issuedMusdAddrUsdt}` });
                  }
                  await completeConfirmedDepositLedger(env, splitRecord.txHash);
                } catch (issueErrUsdt: any) {
                  console.error(`[DepositMonitor] ❌ MUSD issue FAILED (Solana USDT): userId=${privyUserId} error=${issueErrUsdt.message}`, issueErrUsdt);
                  // currentParked=true：本笔已停靠为累计行，保留防重 key 防重扫双发（同 direct 路径注释）
                  if (!issueErrUsdt?.currentParked) await env.stateStore?.delete(dedupKeyUsdt);
                }
              } else {
                console.warn(`[DepositMonitor] ⚠️ MUSD issue skipped (Solana USDT): unknown userId for ${walletAddress.slice(0, 12)}`);
              }
            } catch (usdtMintErr: any) {
              console.error(`[DepositMonitor] ❌ Solana USDT direct mint error:`, usdtMintErr);
            }
          }

          console.log(`[Timing] ${chain} ${symbol} split pipeline done: txHash=${splitRecord.txHash?.slice(0, 12)} amount=${splitRecord.amount} d1Ms=${d1Ms} pipelineMs=${Date.now() - splitStart}`);
        }

        // 🔥 Solana USDT：MUSD 已按每笔真实 transfer 独立发放（见上方循环内逻辑）。
        // 归集不在检测时立即做——统一收口到策略执行器（collection-executor.ts），
        // 按 collection_strategies 配置的触发阈值/批次/Gas 闸门执行，链上余额留在用户
        // 子地址等下一轮归集巡检（最长 5 分钟），不再有"检测到即无条件立即扫走"的旁路。

        // 后续逻辑（零余额冷却清除 / 下方 Solana USDC 直发等）只对非拆分场景/特定链生效；
        // depositRecordsThisDetection 在非 solana-多笔拆分场景下恒为单条，取它代表本轮
        // 检测记录，与改动前变量名/语义保持一致。
        const depositRecord = depositRecordsThisDetection[depositRecordsThisDetection.length - 1]!;

        // 🔥 EVM 入金检测到余额增加 → 立即清除零余额冷却 key，让 auto-bridge cron 下次立即扫描
        if (['bsc', 'ethereum', 'polygon', 'base', 'avalanche', 'optimism'].includes(chain)) {
          const zeroKey = `scan:zero:${chain}:${walletAddress}:${symbol}`;
          await env.stateStore?.delete(zeroKey);
          console.log(`[DepositMonitor] 🧹 Cleared zero-balance cooldown: ${zeroKey}`);
        }

        // ⚠️ TRON 能量租赁已移至 auto-bridge 的 executeTronBridge（桥接转账前才租），
        //    避免在检测时对未达 $20 桥接闸门、不会桥接的入金浪费能量租赁费。

        // 🔥 Solana USDC 到账 → 铸造等额 MUSD（包含跨链桥到账场景）
        if (chain === 'solana' && symbol === 'USDC' && env.DEPOSIT_DIRECT_ENABLED !== 'false') {
          try {
            // 防重: 以 txHash 为 key，7 天内不重复铸造；无 txHash 时用 prevBalance+diff 避免同额碰撞
            const dedupKey = depositRecord.txHash
              ? `musd:mint:dedup:${depositRecord.txHash}`
              : `musd:mint:dedup:${walletAddress}:${previousBalance}:${diff.toString()}`;
            // 防重命中：swap 流程在广播时已写入 musd:mint:dedup:<txHash>，拦截 swap 产出 USDC 的重复铸造
            const alreadyMinted = await env.stateStore?.get(dedupKey);
            if (alreadyMinted) {
              // MUSD 已发放；归集不在检测时做，统一收口到策略执行器巡检，此处无需处理。
              console.log(`[DepositMonitor] ⏭️ MUSD 已发放，skip: ${dedupKey}`);
            } else if (privyUserId && privyUserId !== 'unknown') {
              // 写防重 key（先写防重，再铸造，避免 Worker 超时导致重复入队）
              await env.stateStore?.put(dedupKey, '1', { expirationTtl: 86400 * 7 });
              // 🔥 若有跨链桥原始入金记录，铸造原始金额（补偿桥接手续费损耗）
              // 只有 EVM/TRON 作为源头时才会存在此 key
              const originKey = `bridge:origin:sol:${walletAddress}`;
              const originRaw = await env.stateStore?.get(originKey);
              let originInfo: { amount: string; chain: string; token: string } | null = null;
              if (originRaw) {
                try { originInfo = JSON.parse(originRaw); } catch { originInfo = { amount: originRaw, chain: 'evm', token: 'USDT' }; }
              }
              const mintAmount = originInfo && BigInt(originInfo.amount) > diff
                ? BigInt(originInfo.amount)
                : diff;
              if (originInfo) {
                console.log(`[DepositMonitor] 🪙 Bridge origin: chain=${originInfo.chain} token=${originInfo.token} amount=${originInfo.amount}, arrived: ${diff.toString()}, minting: ${mintAmount.toString()}`);
                await env.stateStore?.delete(originKey);
              }
              console.log(`[DepositMonitor] 🪙 Transferring ${mintAmount.toString()} MUSD from warm vault for userId=${privyUserId}...`);
              const issuanceTxKey1 = depositRecord.txHash || `kv:${dedupKey}`;
              const musdIssueTxKey1 = `musdissue_${issuanceTxKey1.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);

              // 发放 MUSD（归集成功后调用）
              const doIssueMusd = async () => {
                // 最低入金累计闸门：未达 (账户,链+币种) 累计最低额 → 只落累计行不发放（归集已完成）
                const gate1 = await musdMinDepositGate(env, { tradeAccountId: privyUserId, amountMicro: mintAmount, chain, symbol, depositTxHash: issuanceTxKey1, safeheronTxKey: musdIssueTxKey1 });
                if (!gate1.issue) return;
                // 逐笔独立发放（本笔 + 认领到的累计行各自一笔 Safeheron 交易），再向上抛给外层任务日志
                const { currentTxHash: sig, currentMusdAddress: issuedMusdAddr1 } = await issueGatedMusdItems(env, gate1, privyUserId, 'Solana USDC');
                // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）；
                //    webhook/兜底轮询按 safeheronTxKey 翻 confirmed。
                if (env.D1_SAFEHERON_DATABASE && issuedMusdAddr1) {
                  try {
                    const { drizzle: drzlMd1 } = await import('drizzle-orm/d1');
                    const mdSchema1 = await import('../database/safeheron-schema');
                    const mdDb1 = drzlMd1(env.D1_SAFEHERON_DATABASE, { schema: mdSchema1 });
                    const { chainNetwork: cn1, contractAddress: ca1, coinKey: ck1 } = resolveSourceChainInfo(chain, symbol);
                    const ins1 = await mdDb1.insert(mdSchema1.musdDeposits).values({
                      tradeAccountId: privyUserId,
                      musdAddress: issuedMusdAddr1,
                      musdTxHash: null,
                      amount: (Number(mintAmount) / 1_000_000).toFixed(6),
                      coinKey: ck1,
                      depositTxHash: issuanceTxKey1,
                      safeheronTxKey: musdIssueTxKey1,
                      chainNetwork: cn1,
                      contractAddress: ca1,
                      status: 'pending',
                    }).onConflictDoUpdate({
                      // 停靠行转正（同 direct 路径注释）：issued=0 无 key 的停靠行就地挂 key，防将来合并双发
                      target: mdSchema1.musdDeposits.depositTxHash,
                      set: { musdAddress: issuedMusdAddr1, safeheronTxKey: musdIssueTxKey1, musdIssued: 1, status: 'pending' },
                      setWhere: sql`musd_issued = 0 AND safeheron_tx_key IS NULL`,
                    }).returning({ id: mdSchema1.musdDeposits.id });
                    console.log(`[MUSD Deposit] insert result: ${JSON.stringify(ins1)} depositTxHash=${issuanceTxKey1}`);
                  } catch (mdErr1: any) {
                    console.error('[MUSD Deposit] Failed to insert pending musd_deposit:', mdErr1.message, mdErr1.stack, mdErr1.cause);
                    await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddr1, amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey1, error: mdErr1 });
                  }
                } else {
                  console.error(`[MUSD Deposit] skipped insert: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr1=${issuedMusdAddr1} depositTxHash=${issuanceTxKey1}`);
                  await logMusdDepositInsertFailure(env, { tradeAccountId: privyUserId, toAddr: issuedMusdAddr1 ?? '', amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey1, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr1=${issuedMusdAddr1}` });
                }
                // 有补偿金额时写入 depositCompensations
                const compensationAmt = mintAmount - diff;
                if (compensationAmt > 0n && env.D1_SAFEHERON_DATABASE) {
                  try {
                    const { drizzle: drzl } = await import('drizzle-orm/d1');
                    const sch = await import('../database/privy-schema');
                    const compDb = drzl(env.D1_SAFEHERON_DATABASE, { schema: sch });
                    await compDb.insert(sch.depositCompensations).values({
                      compensationId:       `dc_autobr_${depositRecord.txHash || Date.now()}_${walletAddress.slice(0, 8)}`,
                      userId:               privyUserId,
                      depositId:            null,
                      bridgeOrderId:        null,
                      swapOrderId:          null,
                      sourceChain:          originInfo?.chain || 'evm',
                      sourceToken:          originInfo?.token || 'USDT',
                      originalTxHash:       depositRecord.txHash || null,
                      originalAmount:       mintAmount.toString(),
                      actualReceivedAmount: diff.toString(),
                      compensationAmount:   compensationAmt.toString(),
                      mintTxSignature:      sig,
                      status:               'completed',
                      createdAt:            new Date(),
                      updatedAt:            new Date(),
                    }).onConflictDoNothing();
                    console.log(`[DepositMonitor] 📝 Compensation recorded: ${compensationAmt.toString()} for userId=${privyUserId}`);
                  } catch (compErr: any) {
                    console.error(`[DepositMonitor] ❌ Failed to record compensation:`, compErr);
                  }
                }
              };

              // §5.1/§7.7：入金归集+发币写统一任务日志（审计溯源；失败用 no-retry，
              // 因入金 cron 每分钟重扫 + KV 去重已有自身重试机制）
              let depositTaskNo: string | null = null;
              if (env.D1_SAFEHERON_DATABASE) {
                try {
                  const { drizzle: drzlT } = await import('drizzle-orm/d1');
                  const tdb = drzlT(env.D1_SAFEHERON_DATABASE);
                  depositTaskNo = await createTask(tdb, {
                    taskType: 'issue', signProvider: 'safeheron', userId: privyUserId,
                    amount: mintAmount.toString(), currency: 'MUSD', chainId: 'SOL',
                    toAddr: walletAddress, refTable: 'musd_deposit', refId: issuanceTxKey1,
                    txHash: issuanceTxKey1,
                    metadata: { kind: 'deposit_issue', tradeAccountId: privyUserId, amount: mintAmount.toString(), consolidateAmount: diff.toString() },
                  });
                } catch { /* 任务日志失败不阻断入金 */ }
              }

              // 只发 MUSD，不在检测时归集——归集统一收口到策略执行器（collection-executor.ts），
              // 按 collection_strategies 配置的触发阈值/批次/Gas 闸门执行；链上 USDC 留在用户
              // 子地址等下一轮归集巡检（最长 5 分钟）。
              // ⚠️ 必须 await（而非 fire-and-forget .then() 链）：Cloudflare Workers 的 cron
              //    调用在 scheduled() 返回后可能回收执行上下文，未 await 的嵌套 Promise 链可能在
              //    发币完成前被终止，导致 MUSD 已扣但用户没收到。
              try {
                await doIssueMusd();
                // 基线回退到 previousBalance：本轮增量已处理完毕（发币或跳过均已终结），
                // 避免高水位卡住导致漏检；不再依赖归集是否成功来决定基线（归集已解耦）。
                await env.stateStore?.put(balanceKey, previousBalance);
                if (depositTaskNo && env.D1_SAFEHERON_DATABASE) {
                  try {
                    const { drizzle: drzlT2 } = await import('drizzle-orm/d1');
                    await markConfirmed(drzlT2(env.D1_SAFEHERON_DATABASE), depositTaskNo, issuanceTxKey1);
                  } catch { /* ignore */ }
                }
              } catch (err: any) {
                console.error(`[DepositMonitor] ❌ 入金发币失败: userId=${privyUserId} amount=${mintAmount.toString()} error=${err.message}`, err);
                if (depositTaskNo && env.D1_SAFEHERON_DATABASE) {
                  try {
                    const { drizzle: drzlT3 } = await import('drizzle-orm/d1');
                    await markFailedFinal(drzlT3(env.D1_SAFEHERON_DATABASE), depositTaskNo, err.message);
                  } catch { /* ignore */ }
                }
                // 失败删除防重 key，允许下次重试；但 currentParked=true 表示本笔已
                // 停靠为累计行（等下笔触发合并发放），必须保留 key 防重扫双发。
                if (!err?.currentParked) await env.stateStore?.delete(dedupKey).catch(() => {});
              }
            } else {
              console.warn(`[DepositMonitor] ⚠️ MUSD mint skipped: unknown userId for ${walletAddress.slice(0, 12)}`);
            }
          } catch (mintErr: any) {
            console.error(`[DepositMonitor] ❌ MUSD mint error:`, mintErr);
          }
        }

        // 🔥 Solana 非 USDC 自动 swap 成 USDC（调用 swap-withdrawal 路由）
        if (chain === 'solana' && symbol !== 'USDC' && LiFiSwapService.needsSwap(symbol) && env.DEPOSIT_SWAP_ENABLED !== 'false') {
          try {
            console.log(`[DepositMonitor] 🔄 Solana ${symbol} deposit detected, triggering auto-swap to USDC...`);
            
            const walletId = await getPrivyWalletIdByAddress(env, walletAddress);
            
            if (walletId) {
              // 查找关联的 depositId
              let linkedDepositId: string | undefined;
              if (env.D1_SAFEHERON_DATABASE) {
                try {
                  const { drizzle: drizzleImport } = await import('drizzle-orm/d1');
                  const coboSch = await import('../database/privy-schema');
                  const dbInner = drizzleImport(env.D1_SAFEHERON_DATABASE, { schema: coboSch });
                  const found = await dbInner
                    .select({ depositId: coboSch.chainDeposits.depositId })
                    .from(coboSch.chainDeposits)
                    .where(eq(coboSch.chainDeposits.toAddress, walletAddress))
                    .orderBy(coboSch.chainDeposits.createdAt)
                    .limit(1);
                  if (found.length > 0) linkedDepositId = found[0]!.depositId;
                } catch (lookupErr) {
                  console.warn('[DepositMonitor] linkedDepositId lookup failed:', lookupErr);
                }
              }

              // 优先使用新的 swap-withdrawal service（带 Ledger + 风控）
              try {
                const { default: swapRoute } = await import('./swap-withdrawal');
                const swapResp = await swapRoute.fetch(
                  new Request('https://internal/deposit', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'X-API-Key': env.TRADE_SERVICE_API_KEY || env.ADMIN_API_KEY || '',
                    },
                    body: JSON.stringify({
                      userId: privyUserId,
                      walletId,
                      walletAddress,
                      fromToken: symbol,
                      fromAmount: diff.toString(),
                      depositId: linkedDepositId,
                      slippageBps: 50,
                    }),
                  }),
                  env as any
                );
                const swapResult = await swapResp.json() as any;
                if (swapResult.success) {
                  console.log(`[DepositMonitor] ✅ Auto-swap via SwapRoute submitted: orderId=${swapResult.data?.orderId}`);
                } else {
                  throw new Error(swapResult.msg || 'SwapRoute failed');
                }
              } catch (swapRouteErr: any) {
                // Fallback：使用旧的 LiFiSwapService
                console.warn(`[DepositMonitor] ⚠️ SwapRoute failed, fallback to LiFiSwapService: ${swapRouteErr.message}`, swapRouteErr);
                const swapService = new LiFiSwapService(env);
                const swapResult = await swapService.swapToUsdc(config.address, diff.toString(), walletAddress, walletId);
                if (swapResult.success) {
                  console.log(`[DepositMonitor] ✅ Fallback auto-swap successful: txHash=${swapResult.txHash}`);
                } else {
                  console.error(`[DepositMonitor] ❌ Fallback auto-swap failed:`, swapResult.error);
                }
              }
            } else {
              console.warn(`[DepositMonitor] ⚠️ Cannot auto-swap: walletId not found for ${walletAddress.slice(0, 10)}...`);
            }
          } catch (swapError: any) {
            console.error(`[DepositMonitor] ❌ Auto-swap error:`, swapError);
          }
        }
      } else {
        // 没有新充值，但检查是否有非 USDC 余额需要 swap
        await env.stateStore?.put(balanceKey, currentBalance);
        
        // 🔥 如果 Solana 上有非 USDC 余额，自动 swap 成 USDC（swap 开关关闭时跳过）
        if (chain === 'solana' && symbol !== 'USDC' && currentBigInt > 0n && env.DEPOSIT_SWAP_ENABLED !== 'false') {
          try {
            console.log(`[DepositMonitor] 🔄 Found existing ${symbol} balance: ${balanceResult.formatted}, triggering auto-swap to USDC...`);
            
            const walletId = await getPrivyWalletIdByAddress(env, walletAddress);
            
            if (walletId) {
              const swapService = new LiFiSwapService(env);
              const swapResult = await swapService.swapToUsdc(
                config.address,
                currentBalance,
                walletAddress,
                walletId
              );

              if (swapResult.success) {
                console.log(`[DepositMonitor] ✅ Auto-swap successful:`, {
                  from: `${swapResult.inputAmount} ${swapResult.inputToken}`,
                  to: `${swapResult.outputAmount} USDC`,
                  txHash: swapResult.txHash,
                });
                // swap 成功后更新余额为 0
                await env.stateStore?.put(balanceKey, '0');
              } else {
                console.error(`[DepositMonitor] ❌ Auto-swap failed:`, swapResult.error);
              }
            } else {
              console.warn(`[DepositMonitor] ⚠️ Cannot auto-swap: walletId not found for ${walletAddress.slice(0, 10)}...`);
            }
          } catch (swapError: any) {
            console.error(`[DepositMonitor] ❌ Auto-swap error:`, swapError);
          }
        }

        // 归集不再在检测时兜底做——任何链上余额>0 的活跃地址都会被策略执行器
        // （collection-executor.ts）每轮全量扫到，按 collection_strategies 配置的
        // 触发阈值/批次/Gas 闸门执行，此处不再需要单独的"残留兜底归集"分支。
      }

    } catch (error) {
      console.error(`[DepositMonitor] Error checking ${chain} ${symbol}:`, error);
    }
  }

  return deposits;
}

/**
 * 🔥 将充值记录写入 D1 数据库，供 Java 服务轮询
 */
async function saveDepositToD1(env: Env, deposit: DepositDetection): Promise<void> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) {
    console.warn('[DepositMonitor] D1_SAFEHERON_DATABASE not configured, skipping D1 save');
    return;
  }

  try {
    const normalizedTxHash = normalizeDepositTxHash(deposit.chain, deposit.txHash);
    if (normalizedTxHash !== deposit.txHash) deposit = { ...deposit, txHash: normalizedTxHash };
    const { drizzle } = await import('drizzle-orm/d1');
    const coboSchema = await import('../database/privy-schema');
    const db = drizzle(d1, { schema: coboSchema });

    let depositId = `DEP-${Date.now()}-${deposit.address.slice(0, 8)}`;
    const now = new Date();

    // 🔥 查询 tradeAccountId 和 walletId（从 userDepositAddresses 表）
    // 注意：'unknown' 视为空值，优先从 DB/KV 反查真实 userId
    let tradeAccountId = (deposit.privyUserId && deposit.privyUserId !== 'unknown') ? deposit.privyUserId : '';
    let walletId = 'unknown';
    
    try {
      const addressInfo = await db
        .select({ 
          walletId: coboSchema.userDepositAddresses.walletId,
          userId: coboSchema.userDepositAddresses.userId 
        })
        .from(coboSchema.userDepositAddresses)
        .where(eq(coboSchema.userDepositAddresses.address, deposit.address))
        .limit(1);
      
      if (addressInfo.length > 0) {
        if (addressInfo[0]?.walletId) {
          walletId = addressInfo[0].walletId;
        }
        // 🔥 如果传入的 privyUserId 为空，使用数据库中的 userId
        if (!tradeAccountId && addressInfo[0]?.userId) {
          tradeAccountId = addressInfo[0].userId;
          console.log(`[DepositMonitor] 🔧 Retrieved tradeAccountId from DB: ${tradeAccountId}`);
        }
      }
    } catch (e) {
      console.warn('[DepositMonitor] Failed to lookup wallet info:', e);
    }
    
    // 🔥 如果还是没有找到 tradeAccountId，从 KV 查询
    if (!tradeAccountId) {
      try {
        // 🔥 方法1: 优先使用反向映射 solana:wallet:by-address:{address} -> tradeAccountId
        const byAddressKey = `solana:wallet:by-address:${deposit.address}`;
        const directTradeAccountId = await env.stateStore?.get(byAddressKey);
        if (directTradeAccountId) {
          tradeAccountId = directTradeAccountId;
          console.log(`[DepositMonitor] 🔧 Retrieved tradeAccountId from by-address mapping: ${tradeAccountId}`);
        }
      } catch (kvError) {
        console.warn('[DepositMonitor] Failed to lookup tradeAccountId from by-address:', kvError);
      }
    }
    
    // 🔥 方法2: 如果反向映射没找到，遍历所有钱包查找
    if (!tradeAccountId) {
      try {
        // 通过地址查找对应的 tradeAccountId (从 solana:wallet:trade-account:* 映射)
        const privyPrefix = 'solana:wallet:trade-account:';
        const privyList = await env.stateStore?.list({ prefix: privyPrefix, limit: 1000 });
        
        if (privyList?.keys) {
          for (const key of privyList.keys) {
            const kvTradeAccountId = key.name.replace(privyPrefix, '');
            const kvWalletId = await env.stateStore?.get(key.name);
            
            if (kvWalletId) {
              const addressKey = `solana:wallet:address:${kvWalletId}`;
              const kvAddress = await env.stateStore?.get(addressKey);
              
              if (kvAddress === deposit.address) {
                tradeAccountId = kvTradeAccountId;
                console.log(`[DepositMonitor] 🔧 Retrieved tradeAccountId from KV scan: ${tradeAccountId}`);
                break;
              }
            }
          }
        }
      } catch (kvError) {
        console.warn('[DepositMonitor] Failed to lookup tradeAccountId from KV scan:', kvError);
      }
    }
    
    // 🔥 如果实在找不到，记录错误并抛出异常，避免写入 'unknown'
    if (!tradeAccountId) {
      const errorMsg = `Cannot find tradeAccountId for address ${deposit.address}`;
      console.error(`[DepositMonitor] ❌ ${errorMsg}`);
      throw new Error(errorMsg);
    }

    // 将链名转换为 chainId 格式
    const chainIdMap: Record<string, string> = {
      solana: 'SOL',
      ethereum: 'ETH',
      tron: 'TRON',
      bsc: 'BSC',
      base: 'BASE',
      polygon: 'MATIC',
    };
    const chainId = chainIdMap[deposit.chain] || deposit.chain.toUpperCase();

    // 🔥 Direct 模式：ETH/TRON 充值映射成 Solana 地址写入，供 Java Solana 扫描器发现并回调 trade-core
    // trade-core 只认识用户的 Solana 地址，传 ETH/TRON 地址会报"地址不对应"
    let effectiveChainId = chainId;
    let effectiveToAddress = deposit.address;
    let effectiveWalletId = walletId;
    let effectiveTokenId = `${chainId}_${deposit.token}`;

    const isNonSolanaChain = ['ETH', 'TRON', 'BSC', 'BASE', 'MATIC'].includes(chainId);
    const isDirectMode = env.DEPOSIT_DEBRIDGE_ENABLED !== 'true';

    if (isNonSolanaChain && isDirectMode) {
      try {
        const solanaRow = await db
          .select({
            address: coboSchema.userDepositAddresses.address,
            walletId: coboSchema.userDepositAddresses.walletId,
          })
          .from(coboSchema.userDepositAddresses)
          .where(and(
            eq(coboSchema.userDepositAddresses.userId, tradeAccountId),
            eq(coboSchema.userDepositAddresses.chainId, 'SOL'),
            eq(coboSchema.userDepositAddresses.status, 'active')
          ))
          .limit(1);

        if (solanaRow.length > 0 && solanaRow[0]?.address) {
          effectiveChainId = 'SOL';
          effectiveToAddress = solanaRow[0].address;
          effectiveWalletId = solanaRow[0].walletId || walletId;
          effectiveTokenId = 'SOL_USDC'; // direct 模式：TRON/EVM USDT 统一映射为 SOL_USDC，Java 以 coinKey=SOL_USDC 回调 trade-core
          console.log(`[DepositMonitor] 🔄 Direct mode remap: ${deposit.chain} ${deposit.token} ${deposit.address.slice(0, 10)} → SOL ${solanaRow[0].address.slice(0, 10)} userId=${tradeAccountId}`);
        } else {
          console.warn(`[DepositMonitor] ⚠️ Direct mode: no active Solana address for userId=${tradeAccountId}, keeping original chain=${chainId}`);
        }
      } catch (remapErr: any) {
        console.warn('[DepositMonitor] Failed to lookup Solana address for remap:', remapErr);
      }
    }

    // 🔥 中间态入金不写 deposits 表，避免「源链入金」与「USDC 到账」两次通知
    // （通知由 Java 后端轮询 deposits 表触发）。两类中间态最终都以 SOL_USDC 到账时统一写表+发币+通知：
    //   1) Solana 非 USDC（USDT/SOL 等）→ swap 换成 USDC（swap 模式时）
    //   2) 非 Solana 链（ETH/TRON 等）且 DeBridge 开启 → 跨链桥到 Solana USDC
    // 审计仍记 Ledger 事件。注：DeBridge 关闭时(direct 模式)ETH/TRON 为最终入账，仍需写表。
    // Direct 模式下 Solana USDT 也是最终入账（直接发 MUSD），不是中间态。
    // ⚠️ 不重命名 effectiveTokenId：trade-core 的 mullet_deposit_withdraw_config 已注册
    // Solana/USDT 为独立生效币种（与 Solana/USDC 同级），此前把它强制记成 SOL_USDC 只是
    // chain_deposits 这张表自己的历史遗留，与 musd_deposit.coin_key（走 resolveSourceChainInfo，
    // 一直如实记 SOL_USDT）不一致，会让同一行 token_id 和 sourceContractAddress 自相矛盾。
    const isSolanaUsdtDirect = chainId === 'SOL' && deposit.token === 'USDT' &&
      env.DEPOSIT_SWAP_ENABLED === 'false' && env.DEPOSIT_DIRECT_ENABLED !== 'false';
    const isConversionIntermediate =
      (chainId === 'SOL' && deposit.token !== 'USDC' && !isSolanaUsdtDirect) ||
      (chainId !== 'SOL' && env.DEPOSIT_DEBRIDGE_ENABLED === 'true');
    const isSolanaUsdc = chainId === 'SOL' && deposit.token === 'USDC';
    const requiredConfirmations = REQUIRED_CONFIRMATIONS[deposit.chain] ?? 1;
    const currentConfirmations = normalizeDepositConfirmations(deposit.confirmations, requiredConfirmations);
    // 三态严格类型（+ 历史 failed）：
    //   pending    — 确认数为 0（刚检测到，尚未有任何链上确认，无资金副作用）
    //   confirming — 确认数 >= 1 且 < 门槛（确认中，等待 worker 推进到门槛）
    //   completed  — 完成管线已原子抢占并执行（由 completeDeposit 写入）
    // 状态只能前进：pending → confirming → completed；completed 后不可回退。
    const confirmationStatus: DepositStatus = currentConfirmations === 0 ? 'pending' : 'confirming';

    // 🔥 用 onConflictDoUpdate 防止 transactionId UNIQUE 冲突（同一笔 txHash 重复检测时更新 userId）
    // TRON/EVM direct 模式没有真实 on-chain txHash，用 depositId 占位，确保 trade-core 每笔唯一（防 dedup 吞单）
    const effectiveTxHash = deposit.txHash || (isNonSolanaChain && isDirectMode ? depositId : null);
    if (!isConversionIntermediate) {
    // 原始入金链 + 合约（即使 direct 模式 effectiveChainId/effectiveTokenId 映射成 SOL_USDC，也保留用户实际充值的链/合约）
    const sourceChainNetwork   = SOURCE_CHAIN_NETWORK[chainId] ?? chainId;
    const sourceContractAddress = SOURCE_CONTRACT_ADDRESS[`${chainId}_${deposit.token}`] ?? null;

    await db.insert(coboSchema.chainDeposits).values({
      depositId,
      transactionId: effectiveTxHash,
      userId: tradeAccountId,
      walletId: effectiveWalletId,
      chainId: effectiveChainId,
      tokenId: effectiveTokenId,
      fromAddress: deposit.fromAddress || 'external', // 真实链上发起地址；三条链的转账原语都取不到时兜底为 'external'
      toAddress: effectiveToAddress,
      amount: deposit.rawAmount, // 原始金额（最小单位）
      txHash: effectiveTxHash,
      status: confirmationStatus,
      confirmations: currentConfirmations,
      requiredConfirmations,
      sourceChainNetwork,
      sourceContractAddress,
      sourceToAddress: deposit.address,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    }).onConflictDoUpdate({
      target: coboSchema.chainDeposits.transactionId,
      set: {
        userId: tradeAccountId,
        walletId,
        status: confirmationStatus,
        confirmations: currentConfirmations,
        requiredConfirmations,
        sourceChainNetwork,
        sourceContractAddress,
        sourceToAddress: deposit.address,
        updatedAt: now,
        completedAt: null,
      },
      // 🔥 webhook 与 Cron 轮询可能对同一笔 txHash 产生重复检测（同一 wallet 的两条扫描路径
      // 竞态读到同一游标）。一旦该行已是 completed，后续重复检测只应是 no-op，不能把
      // completedAt/updatedAt 重置成"本次重复检测"的时间——否则会造成"入账时间"看起来
      // 比 webhook 通知时间晚了几分钟的假象（实际上真实入账早已完成）。
      setWhere: sql`status != 'completed'`,
    });

    console.log(`[DepositMonitor] ✅ Saved deposit to D1: ${depositId}, userId=${tradeAccountId}, amount=${deposit.amount} ${deposit.token}`);

    // upsert 可能因 transactionId UNIQUE 冲突而保留了旧 depositId，
    // 查一次实际入库的 depositId，确保 ledger 事件与 deposits 表一致
    if (deposit.txHash) {
      const actualDeposit = await db
        .select({ depositId: coboSchema.chainDeposits.depositId })
        .from(coboSchema.chainDeposits)
        .where(eq(coboSchema.chainDeposits.transactionId, deposit.txHash))
        .limit(1);
      if (actualDeposit[0]?.depositId && actualDeposit[0].depositId !== depositId) {
        console.log(`[DepositMonitor] depositId corrected: ${depositId} → ${actualDeposit[0].depositId}`);
        depositId = actualDeposit[0].depositId;
      }
    }
    } else {
      console.log(`[DepositMonitor] ⏭️ ${chainId} ${deposit.token} 为转换中间态(swap/bridge)，跳过写入 deposits 表（最终以 SOL_USDC 到账时统一记账+通知+发币）`);
    }

    // ==================== Ledger 集成 ====================
    const isSolanaNonUsdc = chainId === 'SOL' && deposit.token !== 'USDC';
    const isNonSolana = chainId !== 'SOL';

    // 1. 记录「检测到充值」Ledger 事件
    const detectedEvent = await recordLedgerEventWithResult({
      userId: tradeAccountId,
      eventType: 'deposit_detected',
      idempotencyKey: `deposit_detected_${depositId}`,
      depositId,
      chain: chainId,
      token: deposit.token,
      amount: deposit.rawAmount,
      txHash: deposit.txHash || undefined,
      metadata: { address: deposit.address, isSolanaUsdc, isSolanaNonUsdc, isNonSolana },
      db,
    });

    if (detectedEvent.inserted && env.WEBSOCKET_DO) {
      await publishDepositStatus(env as Env & { WEBSOCKET_DO: DurableObjectNamespace }, tradeAccountId, {
        depositId,
        status: 'detected',
        chain: deposit.chain,
        token: deposit.token,
        amount: deposit.rawAmount,
        txHash: deposit.txHash || undefined,
        confirmations: currentConfirmations,
        requiredConfirmations,
      }).catch((error) => console.error(`[DepositMonitor] Failed to publish detected deposit ${depositId}:`, error));
    }

    if (confirmationStatus === 'confirming') {
      const confirmingEvent = await recordLedgerEventWithResult({
        userId: tradeAccountId,
        eventType: 'deposit_confirming',
        idempotencyKey: `deposit_confirming_${depositId}`,
        depositId,
        chain: chainId,
        token: deposit.token,
        amount: deposit.rawAmount,
        txHash: deposit.txHash || undefined,
        metadata: { confirmations: currentConfirmations, requiredConfirmations },
        db,
      });
      if (confirmingEvent.inserted && env.WEBSOCKET_DO) {
        await publishDepositStatus(env as Env & { WEBSOCKET_DO: DurableObjectNamespace }, tradeAccountId, {
          depositId,
          status: 'confirming',
          chain: deposit.chain,
          token: deposit.token,
          amount: deposit.rawAmount,
          txHash: deposit.txHash || undefined,
          confirmations: currentConfirmations,
          requiredConfirmations,
        }).catch((error) => console.error(`[DepositMonitor] Failed to publish confirming deposit ${depositId}:`, error));
      }
    }

    // Privy webhook 只证明发现交易，默认从 1 个确认开始。任何 MUSD 发放、余额入账、
    // swap/bridge 汇总都必须等 RPC worker 或 finalized 扫描把确认数推进到链阈值。
    if (!hasRequiredDepositConfirmations(currentConfirmations, requiredConfirmations)) {
      console.log(`[DepositMonitor] ⏳ Persisted detected deposit without downstream side effects: ${depositId} ${currentConfirmations}/${requiredConfirmations}`);
      return;
    }

    // 2. Solana USDC 直通：立即完成入金，更新余额 + 开放交易权限
    if (isSolanaUsdc) {
      try {
        // 🔥 先读 bridge:origin key（仅 EVM/TRON 桥接来源时存在），决定铸造/通知金额
        // 必须在 completeDeposit 之前读取，以便通知金额正确
        const solOriginKey = `bridge:origin:sol:${deposit.address}`;
        const solOriginRaw = await env.stateStore?.get(solOriginKey);
        let solOriginInfo: { amount: string; chain: string; token: string } | null = null;
        if (solOriginRaw) {
          try { solOriginInfo = JSON.parse(solOriginRaw); } catch { solOriginInfo = { amount: solOriginRaw, chain: 'evm', token: 'USDT' }; }
        }
        const rawAmountBigInt = BigInt(deposit.rawAmount);
        const mintAmountForD1 = solOriginInfo && BigInt(solOriginInfo.amount) > rawAmountBigInt
          ? BigInt(solOriginInfo.amount)
          : rawAmountBigInt;
        if (solOriginInfo) {
          console.log(`[MUSD Mint] 🪙 Bridge origin: chain=${solOriginInfo.chain} token=${solOriginInfo.token} amount=${solOriginInfo.amount}, arrived: ${deposit.rawAmount}, minting: ${mintAmountForD1.toString()}`);
          await env.stateStore?.delete(solOriginKey);
          // 🔥 同步更新 D1 deposits.amount 为原始金额，Java 后端通知金额正确
          try {
            await db.update(coboSchema.chainDeposits)
              .set({ amount: mintAmountForD1.toString(), updatedAt: new Date() })
              .where(eq(coboSchema.chainDeposits.depositId, depositId));
          } catch (updErr: any) {
            console.warn(`[MUSD Mint] Failed to update deposits.amount:`, updErr);
          }
        }

        // 🔥 发币成功才上账：先发 MUSD，成功后再 completeDeposit；失败则不上账、报异常转 manual-credit 待办
        //（避免"账本有余额、链上没 MUSD"的半失败态）
        const doCompleteDeposit = async () => {
          await completeDeposit({
            userId: tradeAccountId,
            depositId,
            tokenId: 'SOL_USDC',
            chainId: 'SOL',
            amount: mintAmountForD1.toString(),
            txHash: deposit.txHash || undefined,
            env,
            notification: {
              chain: chainId,
              token: deposit.token,
              confirmations: currentConfirmations,
              requiredConfirmations,
            },
            db,
          });
        };

        // ── MUSD 发放：充值完成后从 musd_manager(Safeheron) 转出等额 MUSD 至用户 MUSD 钱包 ──
        // 防重：以 txHash 或 depositId 为 key，7 天内不重复发放（防止余额检测路径同时触发）
        const mintDedupKey = deposit.txHash
          ? `musd:mint:dedup:${deposit.txHash}`
          : `musd:mint:dedup:deposit:${depositId}`;
        const alreadyMintedByOtherPath = await env.stateStore?.get(mintDedupKey);
        const issuanceTxKey2 = deposit.txHash || `deposit:${depositId}`;

        if (alreadyMintedByOtherPath) {
          // MUSD 已由其它路径发放 → 直接上账
          console.log(`[MUSD Mint] ⏭️ Already minted for deposit=${depositId}, completing deposit`);
          await doCompleteDeposit();
        } else {
          await env.stateStore?.put(mintDedupKey, '1', { expirationTtl: 86400 * 7 });
          // Safeheron 发放 txKey（customerRefId，供 webhook 确认时按此匹配 musd_deposit；≤60 字符）
          const musdIssueTxKey = `musdissue_${depositId.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
          // 最低入金累计闸门：未达累计最低额 → 只落累计行，不发放、不上账（doCompleteDeposit 一并跳过，
          // 保持"任何一侧都未入账"的一致性；达标笔会连同累计一起发放+上账）
          const gate2 = await musdMinDepositGate(env, { tradeAccountId, amountMicro: mintAmountForD1, chain: deposit.chain, symbol: deposit.token, depositTxHash: issuanceTxKey2, safeheronTxKey: musdIssueTxKey });
          if (gate2.issue) try {
            // ── 逐笔独立发币（本笔 + 认领到的累计行各自一笔 Safeheron 交易；成功才上账）──
            const { currentTxHash: mintSig, currentMusdAddress: issuedMusdAddr } = await issueGatedMusdItems(env, gate2, tradeAccountId, 'MUSD Mint');
            console.log(
              `[MUSD Mint] deposit=${depositId} tradeAccountId=${tradeAccountId}`,
              `amount=${mintAmountForD1.toString()} sig=${mintSig} musdWallet=${issuedMusdAddr}`,
            );
            // 🔥 写 musd_deposit(pending)：MUSD 到账表，供 Java 轮询回调 trade-core（用 MUSD 钱包地址+MUSD tx）。
            //   status=pending → 待 Safeheron 确认 MUSD tx 上链成功后由 webhook/轮询翻 confirmed。
            if (env.D1_SAFEHERON_DATABASE && issuedMusdAddr) {
              try {
                const { drizzle: drzlMd } = await import('drizzle-orm/d1');
                const mdSchema = await import('../database/safeheron-schema');
                const mdDb = drzlMd(env.D1_SAFEHERON_DATABASE, { schema: mdSchema });
                const { chainNetwork: cn4, contractAddress: ca4, coinKey: ck4 } = resolveSourceChainInfo(deposit.chain, deposit.token);
                const ins = await mdDb.insert(mdSchema.musdDeposits).values({
                  tradeAccountId,
                  musdAddress: issuedMusdAddr,
                  musdTxHash: null,                 // 确认后由 webhook 回填真实链上 tx
                  amount: (Number(mintAmountForD1) / 1_000_000).toFixed(6),
                  coinKey: ck4,
                  depositTxHash: issuanceTxKey2,
                  safeheronTxKey: musdIssueTxKey,
                  chainNetwork: cn4,
                  contractAddress: ca4,
                  status: 'pending',
                }).onConflictDoUpdate({
                  // 停靠行转正（同 direct 路径注释）：issued=0 无 key 的停靠行就地挂 key，防将来合并双发
                  target: mdSchema.musdDeposits.depositTxHash,
                  set: { musdAddress: issuedMusdAddr, safeheronTxKey: musdIssueTxKey, musdIssued: 1, status: 'pending' },
                  setWhere: sql`musd_issued = 0 AND safeheron_tx_key IS NULL`,
                }).returning({ id: mdSchema.musdDeposits.id });
                console.log(`[MUSD Deposit] insert result: ${JSON.stringify(ins)} depositTxHash=${issuanceTxKey2}`);
              } catch (mdErr: any) {
                console.error('[MUSD Deposit] Failed to insert pending musd_deposit:', mdErr.message, mdErr.stack, mdErr.cause);
                await logMusdDepositInsertFailure(env, { tradeAccountId, toAddr: issuedMusdAddr, amount: (Number(mintAmountForD1) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey2, error: mdErr });
              }
            } else {
              console.error(`[MUSD Deposit] skipped insert: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr=${issuedMusdAddr} depositTxHash=${issuanceTxKey2}`);
              await logMusdDepositInsertFailure(env, { tradeAccountId, toAddr: issuedMusdAddr ?? '', amount: (Number(mintAmountForD1) / 1_000_000).toFixed(6), depositTxHash: issuanceTxKey2, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddr=${issuedMusdAddr}` });
            }
            // 🔥 发币成功 → 上账（user_balances + deposit_completed + trading_enabled）
            await doCompleteDeposit();
            // 🔥 有补偿金额时写入 depositCompensations
            const rawAmountBn2 = BigInt(deposit.rawAmount);
            const compensationAmt2 = mintAmountForD1 - rawAmountBn2;
            if (compensationAmt2 > 0n && env.D1_SAFEHERON_DATABASE) {
              try {
                const { drizzle: drzl2 } = await import('drizzle-orm/d1');
                const sch2 = await import('../database/privy-schema');
                const compDb2 = drzl2(env.D1_SAFEHERON_DATABASE, { schema: sch2 });
                await compDb2.insert(sch2.depositCompensations).values({
                  compensationId:       `dc_autobr_${deposit.txHash || depositId}_${tradeAccountId.slice(0, 8)}`,
                  userId:               tradeAccountId,
                  depositId:            depositId,
                  bridgeOrderId:        null,
                  swapOrderId:          null,
                  sourceChain:          solOriginInfo?.chain || 'evm',
                  sourceToken:          solOriginInfo?.token || deposit.token,
                  originalTxHash:       deposit.txHash || null,
                  originalAmount:       mintAmountForD1.toString(),
                  actualReceivedAmount: deposit.rawAmount,
                  compensationAmount:   compensationAmt2.toString(),
                  mintTxSignature:      mintSig,
                  status:               'completed',
                  createdAt:            new Date(),
                  updatedAt:            new Date(),
                }).onConflictDoNothing();
                console.log(`[MUSD Mint] 📝 Compensation recorded: ${compensationAmt2.toString()} for tradeAccountId=${tradeAccountId}`);
              } catch (compErr: any) {
                console.error(`[MUSD Mint] ❌ Failed to record compensation:`, compErr);
              }
            }
          } catch (mintErr: any) {
            // 🔥 发币失败 → 不上账（不 completeDeposit），删除防重 key 允许重试，
            //    报渠道异常转 manual-credit 待办。currentParked=true 表示本笔已停靠为
            //    累计行自愈（musd_deposit 有行了），保留防重 key 防重扫双发。
            console.error(
              `[MUSD Mint] FAILED for deposit=${depositId} tradeAccountId=${tradeAccountId}: ${mintErr.message} — ` +
              (mintErr?.currentParked ? '已停靠累计行，下笔触发自动合并发放' : '入金未上账，待 manual-credit'),
            );
            if (!mintErr?.currentParked) env.stateStore?.delete(mintDedupKey).catch(() => {});
            // 发币失败：把 deposit 置回非终态，避免 Java 轮询把它当"已完成"回调 trade-core 上账
            try {
              await db.update(coboSchema.chainDeposits)
                .set({ status: 'confirming', updatedAt: new Date() })
                .where(eq(coboSchema.chainDeposits.depositId, depositId));
            } catch (stErr: any) {
              console.warn('[MUSD Mint] 置 deposit=confirming 失败:', stErr);
            }
            try {
              await reportChannelException({
                userId: tradeAccountId,
                depositId,
                ioType: 'deposit',
                channelType: 'direct',
                chain: 'SOL',
                token: 'USDC',
                amount: mintAmountForD1.toString(),
                address: deposit.address,
                reason: 'signature_failed',
                detail: `MUSD 发放失败，入金未上账，待 manual-credit（refTxHash=${issuanceTxKey2}）: ${mintErr.message}`,
                db,
              });
            } catch (excErr: any) {
              console.error('[MUSD Mint] reportChannelException failed:', excErr);
            }
          }
        }
      } catch (ledgerErr: any) {
        console.error(`[DepositMonitor] Ledger completeDeposit failed for ${depositId}:`, ledgerErr);
      }
    }

    // 3. Solana 非 USDC：记录待 Swap 汇总
    if (isSolanaNonUsdc) {
      try {
        const existingSummary = await db
          .select()
          .from(coboSchema.pendingSwapSummary)
          .where(
            and(
              eq(coboSchema.pendingSwapSummary.userId, tradeAccountId),
              eq(coboSchema.pendingSwapSummary.token, deposit.token),
              eq(coboSchema.pendingSwapSummary.address, deposit.address)
            )
          )
          .limit(1);

        const newPendingAmount = (BigInt(existingSummary[0]?.pendingAmount ?? '0') + BigInt(deposit.rawAmount)).toString();
        const newCount = (existingSummary[0]?.pendingCount ?? 0) + 1;

        if (existingSummary.length === 0) {
          await db.insert(coboSchema.pendingSwapSummary).values({
            userId: tradeAccountId,
            chain: 'SOL',
            token: deposit.token,
            address: deposit.address,
            pendingAmount: deposit.rawAmount,
            pendingCount: 1,
            lastDepositTxHash: deposit.txHash || null,
            lastUpdated: now,
          }).onConflictDoNothing();
        } else {
          await db.update(coboSchema.pendingSwapSummary)
            .set({ pendingAmount: newPendingAmount, pendingCount: newCount, lastDepositTxHash: deposit.txHash || null, lastUpdated: now })
            .where(
              and(
                eq(coboSchema.pendingSwapSummary.userId, tradeAccountId),
                eq(coboSchema.pendingSwapSummary.token, deposit.token),
                eq(coboSchema.pendingSwapSummary.address, deposit.address)
              )
            );
        }
        console.log(`[DepositMonitor] 📋 PendingSwap updated: user=${tradeAccountId.slice(0, 8)}... ${deposit.token}=${newPendingAmount}`);
      } catch (summaryErr: any) {
        console.error(`[DepositMonitor] PendingSwap update failed:`, summaryErr);
      }
    }

    // 4. 非 Solana 链：风控检查 + 记录待 Bridge 汇总
    if (isNonSolana && !isDirectMode) {
      // 风控：检查 Bridge 日限额
      // ⚠️ 限额配置为 6 位精度（USDC），但 deposit.rawAmount 是代币原生精度
      //（EVM USDT/USDC 为 18 位），直接传会让 1.9e19 > 1e11 恒成立 → 误判"金额已达上限"。
      // 用人类可读 deposit.amount 归一到 6 位微单位再传。
      const bridgeAmount6 = BigInt(Math.round(Number(deposit.amount) * 1_000_000)).toString();
      try {
        const riskCheck = await checkAndIncrementBridgeLimit({
          userId: tradeAccountId,
          amount: bridgeAmount6,
          db,
        });
        if (!riskCheck.allowed) {
          console.warn(`[DepositMonitor] ⚠️ Bridge risk limit hit for ${tradeAccountId.slice(0, 8)}...: ${riskCheck.reason}`);
          await reportChannelException({
            userId: tradeAccountId,
            depositId,
            ioType: 'deposit',
            channelType: 'bridge',
            chain: chainId,
            token: deposit.token,
            amount: deposit.rawAmount,
            address: deposit.address,
            reason: 'other',
            detail: `Risk limit: ${riskCheck.reason}`,
            db,
          });
          // 即使风控拦截，仍记录汇总（后续人工处理）
        }
      } catch (riskErr: any) {
        console.error(`[DepositMonitor] Risk check error:`, riskErr);
      }

      // 更新待 Bridge 汇总
      try {
        const existingBridgeSummary = await db
          .select()
          .from(coboSchema.pendingBridgeSummary)
          .where(
            and(
              eq(coboSchema.pendingBridgeSummary.userId, tradeAccountId),
              eq(coboSchema.pendingBridgeSummary.chain, chainId),
              eq(coboSchema.pendingBridgeSummary.token, deposit.token),
              eq(coboSchema.pendingBridgeSummary.address, deposit.address)
            )
          )
          .limit(1);

        const newPendingAmount = (BigInt(existingBridgeSummary[0]?.pendingAmount ?? '0') + BigInt(deposit.rawAmount)).toString();
        const newCount = (existingBridgeSummary[0]?.pendingCount ?? 0) + 1;

        if (existingBridgeSummary.length === 0) {
          await db.insert(coboSchema.pendingBridgeSummary).values({
            userId: tradeAccountId,
            chain: chainId,
            token: deposit.token,
            address: deposit.address,
            pendingAmount: deposit.rawAmount,
            pendingCount: 1,
            lastDepositTxHash: deposit.txHash || null,
            lastUpdated: now,
          }).onConflictDoNothing();
        } else {
          await db.update(coboSchema.pendingBridgeSummary)
            .set({ pendingAmount: newPendingAmount, pendingCount: newCount, lastDepositTxHash: deposit.txHash || null, lastUpdated: now })
            .where(
              and(
                eq(coboSchema.pendingBridgeSummary.userId, tradeAccountId),
                eq(coboSchema.pendingBridgeSummary.chain, chainId),
                eq(coboSchema.pendingBridgeSummary.token, deposit.token),
                eq(coboSchema.pendingBridgeSummary.address, deposit.address)
              )
            );
        }
        console.log(`[DepositMonitor] 📋 PendingBridge updated: user=${tradeAccountId.slice(0, 8)}... ${chainId}/${deposit.token}=${newPendingAmount}`);
      } catch (summaryErr: any) {
        console.error(`[DepositMonitor] PendingBridge update failed:`, summaryErr);
      }
    }
    // ==================== Ledger 集成结束 ====================

  } catch (error: any) {
    console.error('[DepositMonitor] ❌ Failed to save deposit to D1:', {
      error: error.message,
      stack: error.stack?.split('\n').slice(0, 3).join('\n'),
      deposit: {
        chain: deposit.chain,
        token: deposit.token,
        amount: deposit.amount,
        address: deposit.address.slice(0, 12) + '...',
      },
    });
    // 🔥 抛出异常，让调用方知道 D1 保存失败
    throw error;
  }
}

/**
 * 获取所有需要监控的钱包
 * 🔥 支持 Privy 钱包（使用 solana:wallet:trade-account:* 键）
 */
// D1-backed KV is a real DB round trip per key — batch reads via IN (...)
// instead of firing one D1 connection per key through Promise.all.
async function kvGetMany(env: Env, keys: string[]): Promise<Map<string, string>> {
  const kv = env.stateStore as unknown as D1StateStore | undefined;
  if (!kv || keys.length === 0) return new Map();
  return kv.getMany(keys);
}

/**
 * 单条记录钱包创建事件，供 getMonitoredWallets() 走快速路径读取，
 * 避免每次调用都重新拼装全量钱包列表。
 */
export async function addMonitoredWallet(env: Env, chain: string, address: string, userId: string): Promise<void> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return;
  try {
    await d1
      .prepare('INSERT INTO monitored_wallets (chain, address, user_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(chain, address) DO NOTHING')
      .bind(chain, address, userId, Date.now())
      .run();
  } catch (error) {
    console.error(`[DepositMonitor] addMonitoredWallet failed for ${chain}:${address}:`, error);
  }
}

/**
 * evm 钱包地址在多条 EVM 链上共用，按 getMonitoredWallets 的既有展开规则
 * （ethereum + bsc）各记一条；solana/tron 直接记一条。
 */
export async function addMonitoredWalletForKvPrefix(
  env: Env,
  kvPrefix: 'solana' | 'evm' | 'tron',
  address: string,
  userId: string,
): Promise<void> {
  if (kvPrefix === 'evm') {
    await Promise.all([
      addMonitoredWallet(env, 'ethereum', address, userId),
      addMonitoredWallet(env, 'bsc', address, userId),
    ]);
  } else {
    await addMonitoredWallet(env, kvPrefix, address, userId);
  }
}

async function persistMonitoredWallets(env: Env, wallets: Array<{ chain: string; address: string; userId: string }>): Promise<void> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1 || wallets.length === 0) return;
  const now = Date.now();
  const CHUNK_SIZE = 50;
  for (let i = 0; i < wallets.length; i += CHUNK_SIZE) {
    const chunk = wallets.slice(i, i + CHUNK_SIZE);
    try {
      await d1.batch(
        chunk.map(w =>
          d1
            .prepare('INSERT INTO monitored_wallets (chain, address, user_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(chain, address) DO NOTHING')
            .bind(w.chain, w.address, w.userId, now)
        )
      );
    } catch (error) {
      console.error('[DepositMonitor] persistMonitoredWallets batch failed:', error);
    }
  }
}

/**
 * 全量重建监控钱包列表（Privy KV + D1 userDepositAddresses + 历史 KV 映射），
 * 仅在 monitored_wallets 表为空（首次上线）或定期对账（见 index.ts 每 30 分钟 cron）时调用。
 */
async function rebuildMonitoredWalletsFromScratch(env: Env): Promise<Array<{ chain: string; address: string; userId: string }>> {
  const wallets: Array<{ chain: string; address: string; userId: string }> = [];

  // 🔥 1. 首先从 KV 获取 Privy Server Wallet（使用 trade-account 作为 key）
  // 账户集合取 solana/evm/tron 三个 trade-account 前缀的并集——只列 solana 前缀会漏掉
  // "只建了 EVM/TRON 钱包、没建 Solana 钱包"的账户（历史上确实存在这类账户）。
  const privyPrefix = 'solana:wallet:trade-account:';
  const evmPrefix = 'evm:wallet:trade-account:';
  const tronPrefix = 'tron:wallet:trade-account:';
  const [privyList, evmTradeAccountList, tronTradeAccountList] = await Promise.all([
    env.stateStore?.list({ prefix: privyPrefix, limit: 1000 }),
    env.stateStore?.list({ prefix: evmPrefix, limit: 1000 }),
    env.stateStore?.list({ prefix: tronPrefix, limit: 1000 }),
  ]);

  const tradeAccountIdSet = new Set<string>();
  privyList?.keys.forEach((key) => tradeAccountIdSet.add(key.name.replace(privyPrefix, '')));
  evmTradeAccountList?.keys.forEach((key) => tradeAccountIdSet.add(key.name.replace(evmPrefix, '')));
  tronTradeAccountList?.keys.forEach((key) => tradeAccountIdSet.add(key.name.replace(tronPrefix, '')));

  if (tradeAccountIdSet.size > 0) {
    const tradeAccountIds = Array.from(tradeAccountIdSet);
    console.log(`[DepositMonitor] Found ${tradeAccountIds.length} Privy wallets in KV`);

    // Round 1: batch-fetch solana/evm/tron walletIds for every trade account
    const walletIdKeys: string[] = [];
    for (const id of tradeAccountIds) {
      walletIdKeys.push(
        `solana:wallet:trade-account:${id}`,
        `evm:wallet:trade-account:${id}`,
        `tron:wallet:trade-account:${id}`
      );
    }
    const walletIds = await kvGetMany(env, walletIdKeys);

    // Round 2: batch-fetch addresses for whatever walletIds resolved above
    const addressKeys: string[] = [];
    for (const id of tradeAccountIds) {
      const solWalletId = walletIds.get(`solana:wallet:trade-account:${id}`);
      const evmWalletId = walletIds.get(`evm:wallet:trade-account:${id}`);
      const tronWalletId = walletIds.get(`tron:wallet:trade-account:${id}`);
      if (solWalletId) addressKeys.push(`solana:wallet:address:${solWalletId}`);
      if (evmWalletId) addressKeys.push(`evm:wallet:address:${evmWalletId}`);
      if (tronWalletId) addressKeys.push(`tron:wallet:address:${tronWalletId}`);
    }
    const addresses = await kvGetMany(env, addressKeys);

    for (const tradeAccountId of tradeAccountIds) {
      const solWalletId = walletIds.get(`solana:wallet:trade-account:${tradeAccountId}`);
      const evmWalletId = walletIds.get(`evm:wallet:trade-account:${tradeAccountId}`);
      const tronWalletId = walletIds.get(`tron:wallet:trade-account:${tradeAccountId}`);

      if (solWalletId) {
        const address = addresses.get(`solana:wallet:address:${solWalletId}`);
        if (address) {
          console.log(`[DepositMonitor] 📍 Wallet: ${address.slice(0, 12)}... -> tradeAccountId: ${tradeAccountId}`);
          wallets.push({ chain: 'solana', address, userId: tradeAccountId });
        } else {
          console.warn(`[DepositMonitor] ⚠️ No address found for walletId: ${solWalletId}, tradeAccountId: ${tradeAccountId}`);
        }
      }

      // 🔥 EVM/TRON 地址监控与该账户是否有 Solana 钱包无关，独立判断——曾经嵌套在
      // solWalletId 分支内，导致只建了 EVM/TRON、没建 Solana 钱包的账户永远不会被监控。
      if (evmWalletId) {
        const evmAddress = addresses.get(`evm:wallet:address:${evmWalletId}`);
        if (evmAddress && !wallets.some(w => w.address === evmAddress && w.chain === 'ethereum')) {
          wallets.push({ chain: 'ethereum', address: evmAddress, userId: tradeAccountId });
          wallets.push({ chain: 'bsc', address: evmAddress, userId: tradeAccountId });
        }
      }

      if (tronWalletId) {
        const tronAddress = addresses.get(`tron:wallet:address:${tronWalletId}`);
        if (tronAddress && !wallets.some(w => w.address === tronAddress && w.chain === 'tron')) {
          wallets.push({ chain: 'tron', address: tronAddress, userId: tradeAccountId });
        }
      }

      if (!solWalletId) {
        console.warn(`[DepositMonitor] ⚠️ No walletId found for tradeAccount: ${tradeAccountId}`);
      }
    }
  }

  // 🔥 2. 也从 D1 数据库获取（userDepositAddresses 表）
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (d1) {
    try {
      const { drizzle } = await import('drizzle-orm/d1');
      const coboSchema = await import('../database/privy-schema');
      const db = drizzle(d1, { schema: coboSchema });
      
      const dbAddresses = await db
        .select({
          address: coboSchema.userDepositAddresses.address,
          userId: coboSchema.userDepositAddresses.userId,
          chainId: coboSchema.userDepositAddresses.chainId,
        })
        .from(coboSchema.userDepositAddresses)
        .where(eq(coboSchema.userDepositAddresses.status, 'active'));
      
      console.log(`[DepositMonitor] Found ${dbAddresses.length} addresses in D1`);
      
      for (const addr of dbAddresses) {
        // 避免重复
        const exists = wallets.some(w => w.address === addr.address);
        if (!exists) {
          // 将 chainId 转为小写
          const chainMap: Record<string, string> = {
            SOL: 'solana',
            ETH: 'ethereum',
            TRON: 'tron',
            BSC: 'bsc',
            BASE: 'base',
            MATIC: 'polygon',
          };
          const chain = chainMap[addr.chainId] || addr.chainId.toLowerCase();
          // 只监控 TOKEN_CONFIG 支持的链，过滤掉 arbitrum 等不需要监控的链
          if (!TOKEN_CONFIG[chain as keyof typeof TOKEN_CONFIG]) {
            console.log(`[DepositMonitor] Skipping unsupported chain: ${chain} (chainId: ${addr.chainId})`);
            continue;
          }
          wallets.push({ chain, address: addr.address, userId: addr.userId });
        }
      }
    } catch (dbError) {
      console.error('[DepositMonitor] Error reading from D1:', dbError);
    }
  }

  // 3. 传统的 KV 钱包映射（保持向后兼容）
  const chains = ['tron', 'solana', 'evm'];
  
  for (const chain of chains) {
    const prefix = `${chain}:wallet:user:`;
    const list = await env.stateStore?.list({ prefix, limit: 1000 });

    if (list?.keys && list.keys.length > 0) {
      const walletIds = await kvGetMany(env, list.keys.map((key) => key.name));

      const addressKeys: string[] = [];
      for (const key of list.keys) {
        const walletId = walletIds.get(key.name);
        if (walletId) addressKeys.push(`${chain}:wallet:address:${walletId}`);
      }
      const addressesByWalletId = await kvGetMany(env, addressKeys);

      for (const key of list.keys) {
        const userId = key.name.replace(prefix, '');
        const walletId = walletIds.get(key.name);
        if (!walletId) continue;

        const address = addressesByWalletId.get(`${chain}:wallet:address:${walletId}`);
        if (!address) continue;

        // 避免重复
        const exists = wallets.some(w => w.address === address);
        if (!exists) {
          // EVM 钱包需要展开到所有 EVM 链
          if (chain === 'evm') {
            wallets.push({ chain: 'ethereum', address, userId });
            wallets.push({ chain: 'bsc', address, userId });
          } else {
            wallets.push({ chain, address, userId });
          }
        }
      }
    }
  }

  console.log(`[DepositMonitor] Total wallets to monitor: ${wallets.length}`);
  return wallets;
}

async function getMonitoredWallets(env: Env): Promise<Array<{ chain: string; address: string; userId: string }>> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (d1) {
    try {
      const { results } = await d1
        .prepare('SELECT chain, address, user_id as userId FROM monitored_wallets')
        .all<{ chain: string; address: string; userId: string }>();
      if (results && results.length > 0) {
        return results;
      }
    } catch (error) {
      console.error('[DepositMonitor] Failed to read monitored_wallets table, falling back to full rebuild:', error);
    }
  }

  // monitored_wallets 表为空（首次上线，还没有任何 addMonitoredWallet 写入）：
  // 全量重建一次并落库，后续调用都会走上面的快速路径。
  const wallets = await rebuildMonitoredWalletsFromScratch(env);
  await persistMonitoredWallets(env, wallets);
  return wallets;
}

/**
 * 反查 KV 的 Solana 钱包映射（trade-account -> walletId -> address），
 * 把 userDepositAddresses 里缺失的行补上（归集面兜底）。
 *
 * 背景（2026-07-20 实测）：monitored_wallets（检测面）早就有本函数上面这条 30 分钟全量对账
 * 兜底，但 userDepositAddresses（归集/待归集面）此前完全没有等价兜底——钱包创建时那次 D1
 * 写入若瞬时失败，只要用户后续没有恰好触发到某个"已有钱包"分支的自愈重试，地址就会永久停留在
 * "能收款、能发 MUSD，但归集/待归集列表查无此人"的分裂态。当时实测线上一次性发现 27 个账户
 * 有此缺口，其中 1 个已经卡着 150 USDC 出不来。只增不删，ON CONFLICT DO NOTHING 幂等。
 */
async function reconcileUserDepositAddressesFromSolanaKv(env: Env): Promise<{ inserted: number }> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return { inserted: 0 };
  try {
    const now = Date.now();
    const result = await d1
      .prepare(`
        INSERT INTO user_deposit_addresses (user_id, chain_id, address, wallet_id, address_index, sign_provider, status, created_at, updated_at)
        SELECT
          substr(kv1.key, length('solana:wallet:trade-account:') + 1) AS user_id,
          'SOL',
          kv2.value AS address,
          kv1.value AS wallet_id,
          0, 'privy', 'active', ?, ?
        FROM kv_store kv1
        JOIN kv_store kv2 ON kv2.key = 'solana:wallet:address:' || kv1.value
        WHERE kv1.key LIKE 'solana:wallet:trade-account:%'
          AND NOT EXISTS (
            SELECT 1 FROM user_deposit_addresses uda
            WHERE uda.chain_id = 'SOL' AND uda.address = kv2.value
          )
        ON CONFLICT DO NOTHING
      `)
      .bind(now, now)
      .run();
    const inserted = result.meta?.changes ?? 0;
    if (inserted > 0) {
      console.warn(`[DepositMonitor] ⚠️ reconcileUserDepositAddressesFromSolanaKv backfilled ${inserted} missing userDepositAddresses rows`);
    }
    return { inserted };
  } catch (error) {
    console.error('[DepositMonitor] reconcileUserDepositAddressesFromSolanaKv failed:', error);
    return { inserted: 0 };
  }
}

/**
 * 定期全量对账（index.ts 每 30 分钟 cron 调用）：把 rebuildMonitoredWalletsFromScratch()
 * 重新拼装出的钱包列表与 monitored_wallets 表做补齐（只增不删），
 * 兜底任何遗漏调用 addMonitoredWallet 的创建路径。
 * 顺带兜底 userDepositAddresses（归集面）的等价缺口，见 reconcileUserDepositAddressesFromSolanaKv。
 */
export async function reconcileMonitoredWallets(env: Env): Promise<{ total: number }> {
  const wallets = await rebuildMonitoredWalletsFromScratch(env);
  await persistMonitoredWallets(env, wallets);
  await reconcileUserDepositAddressesFromSolanaKv(env);
  return { total: wallets.length };
}

/**
 * 扫描所有钱包的充值（可被 Cron 直接调用）
 * 返回检测到的充值列表
 */
export async function checkAllWalletDeposits(env: Env): Promise<{
  success: boolean;
  scanned: number;
  deposits: DepositDetection[];
  duration: string;
}> {
  const startTime = Date.now();

  try {
    const reconciled = await reconcileCompletedDepositLedgers(env);
    if (reconciled > 0) {
      console.log(`[DepositMonitor] Reconciled ${reconciled} completed deposits missing Ledger events`);
    }
    const wallets = await getMonitoredWallets(env);
    console.log(`[DepositMonitor] Scanning ${wallets.length} wallets...`);

    // 🔥 热钱包过滤：只扫描 4 小时内打开过充值页面的钱包
    const hotFlags = await kvGetMany(env, wallets.map(wallet => `deposit:hot:${wallet.chain}:${wallet.address}`));
    const hotWallets = wallets.filter(wallet => hotFlags.has(`deposit:hot:${wallet.chain}:${wallet.address}`));
    const skipped = wallets.length - hotWallets.length;
    console.log(`[DepositMonitor] Hot wallets: ${hotWallets.length}, skipped cold: ${skipped}`);

    // 🔥 并发扫描所有钱包，显著提升速度
    const depositPromises = hotWallets.map(wallet => 
      checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId)
        .catch(error => {
          console.error(`[DepositMonitor] Error scanning ${wallet.chain}:${wallet.address.slice(0, 10)}:`, error);
          return []; // 失败时返回空数组，不影响其他钱包
        })
    );

    const depositResults = await Promise.all(depositPromises);
    const allDeposits = depositResults.flat();

    const duration = Date.now() - startTime;

    // 如果检测到充值，可以触发后续操作（如桥接）
    if (allDeposits.length > 0) {
      console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
      
      // 记录待处理的桥接任务
      for (const deposit of allDeposits) {
        const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
        await env.stateStore?.put(bridgeKey, JSON.stringify(deposit), {
          expirationTtl: 86400 * 7, // 7 天
        });
      }
    }

    return {
      success: true,
      scanned: hotWallets.length,
      deposits: allDeposits,
      duration: `${duration}ms`,
    };

  } catch (error: any) {
    console.error('[DepositMonitor] Scan error:', error);
    throw error;
  }
}

/**
 * POST /api/deposit-monitor/scan
 * 
 * 扫描所有钱包的充值（由 Cron 触发或手动调用）
 */
app.post('/scan', async (c) => {
  // 🔒 全量扫描直接烧付费 Ankr credits，只能由内部服务/运维触发，普通登录用户也不行。
  const denied = requireServiceCaller(c);
  if (denied) return denied;

  try {
    const result = await checkAllWalletDeposits(c.env);
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

/**
 * 用户活跃信号（如查询 MUSD 余额）→ 把该用户名下所有链的收款地址标记为"热钱包"
 * （4 小时内被 scanAllWalletDeposits/checkAllWalletDeposits 优先扫描）。
 * 供"App 打开必调"的接口（如 GET /api/musd/balance/:tradeAccountId）调用，
 * 不必等用户专门打开充值页才热起来——覆盖"打开 App 看余额但没点进充值页"的场景。
 * 用 waitUntil 调用，不阻塞、不影响调用方本身的响应。
 */
export async function markWalletsHotForUser(env: Env, tradeAccountId: string): Promise<number> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1 || !tradeAccountId) return 0;

  // 两个地址来源合并去重：monitored_wallets（检测巡检表）+ user_deposit_addresses（权威地址簿）。
  // 只用前者会漏（实测 TRON 地址 TUx3Sw… 有 5.123 USDT 入金，因不热+TRON 归集被 gas 闸门
  // 暂停而无人检测）；ETH 地址同时标 ethereum/bsc 两条链（同一把 EVM 私钥两条网络）。
  const keys = new Set<string>();
  const { results } = await d1
    .prepare('SELECT chain, address FROM monitored_wallets WHERE user_id = ?')
    .bind(tradeAccountId)
    .all<{ chain: string; address: string }>();
  for (const w of results ?? []) keys.add(`deposit:hot:${w.chain}:${w.address}`);

  const { results: uda } = await d1
    .prepare("SELECT chain_id as chainId, address FROM user_deposit_addresses WHERE user_id = ? AND status = 'active' GROUP BY chain_id, address")
    .bind(tradeAccountId)
    .all<{ chainId: string; address: string }>();
  for (const w of uda ?? []) {
    const c = (w.chainId || '').toUpperCase();
    if (c === 'SOL') keys.add(`deposit:hot:solana:${w.address}`);
    else if (c === 'TRON') keys.add(`deposit:hot:tron:${w.address}`);
    else if (c === 'ETH') { keys.add(`deposit:hot:ethereum:${w.address}`); keys.add(`deposit:hot:bsc:${w.address}`); }
    else if (c === 'BSC' || c === 'BSC_BNB') keys.add(`deposit:hot:bsc:${w.address}`);
  }

  if (!keys.size) return 0;
  await Promise.all([...keys].map(k => env.stateStore?.put(k, '1', { expirationTtl: 14400 })));
  return keys.size;
}

/**
 * GET /api/deposit-monitor/check/:chain/:address
 *
 * 检查特定钱包的充值（前端轮询用）
 */
app.get('/check/:chain/:address', async (c) => {
  const env = c.env;
  const chain = c.req.param('chain');
  const address = c.req.param('address');

  // 不支持的链直接返回，不浪费 RPC 调用
  const SUPPORTED_CHAINS = Object.keys(TOKEN_CONFIG);
  if (!SUPPORTED_CHAINS.includes(chain)) {
    return c.json({ success: false, chain, address, deposits: [], message: `Chain '${chain}' is not monitored` }, 400);
  }

  // 🔒 登录用户只能轮询自己名下登记过的收款地址（否则可拿任意地址反复触发付费 RPC，
  //    并读出他人入金明细）。内部服务调用放行。
  const denied = await assertCallerOwnsAddress(c, address);
  if (denied) return denied;

  try {
    // 用户正在前端主动轮询，标记为热钱包（4 小时内 cron 优先扫描）
    await env.stateStore?.put(`deposit:hot:${chain}:${address}`, '1', { expirationTtl: 14400 });

    // 🔥 解析真实 userId：优先级 KV反向映射 > DB > Privy token > Header > 'unknown'
    // 🔒 X-Privy-User-Id 是客户端可任意伪造的头，只在内部服务调用时才采信；
    //    用户通道下 userId 一律由下面的 KV/D1 反查 + Privy token 决定。
    let userId = (c.get('authMode') === 'service' ? c.req.header('X-Privy-User-Id') : '') || '';

    // 1. 从 KV 反向映射查找（solana 链）
    if ((!userId || userId === 'unknown') && chain === 'solana') {
      const kvUserId = await env.stateStore?.get(`solana:wallet:by-address:${address}`);
      if (kvUserId) userId = kvUserId;
    }

    // 2. 从 D1 userDepositAddresses 表查找（所有链）
    if (!userId || userId === 'unknown') {
      if (env.D1_SAFEHERON_DATABASE) {
        try {
          const { drizzle: drizzleD1 } = await import('drizzle-orm/d1');
          const coboSch = await import('../database/privy-schema');
          const dbLookup = drizzleD1(env.D1_SAFEHERON_DATABASE, { schema: coboSch });
          const found = await dbLookup
            .select({ userId: coboSch.userDepositAddresses.userId })
            .from(coboSch.userDepositAddresses)
            .where(eq(coboSch.userDepositAddresses.address, address))
            .limit(1);
          if (found[0]?.userId) userId = found[0].userId;
        } catch (lookupErr) {
          console.warn('[DepositMonitor] userId D1 lookup failed:', lookupErr);
        }
      }
    }

    // 3. 从 Authorization Bearer 解析 Privy token
    if (!userId || userId === 'unknown') {
      const authHeader = c.req.header('Authorization');
      if (authHeader?.startsWith('Bearer ')) {
        const accessToken = authHeader.substring(7);
        try {
          const { PrivyClient } = await import('@privy-io/server-auth');
          const privy = new PrivyClient(env.PRIVY_APP_ID || '', env.PRIVY_APP_SECRET || '');
          const claims = await privy.verifyAuthToken(accessToken);
          if (claims.userId) userId = claims.userId;
        } catch (verifyErr) {
          console.warn('[DepositMonitor] Privy token verify failed:', verifyErr);
        }
      }
    }

    if (!userId) userId = 'unknown';

    // 🔥 优先查询最近 5 分钟内 cron 已检测到的 KV 事件
    // 解决竞态：cron 先消费余额变化，前端余额比较看不到变化，但 KV 事件还存着
    const recentDeposits: DepositDetection[] = [];
    const recentWindowStart = Date.now() - 15 * 60 * 1000;
    const eventPrefix = `deposit:event:${chain}:${address}:`;
    const eventList = await env.stateStore?.list({ prefix: eventPrefix, limit: 20 });
    if (eventList?.keys) {
      for (const key of eventList.keys) {
        // key name: deposit:event:${chain}:${address}:${timestamp}
        const tsStr = key.name.slice(eventPrefix.length);
        const ts = parseInt(tsStr, 10);
        if (!isNaN(ts) && ts >= recentWindowStart) {
          const data = await env.stateStore?.get(key.name);
          if (data) {
            recentDeposits.push(JSON.parse(data));
          }
        }
      }
    }

    if (recentDeposits.length > 0) {
      recentDeposits.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      const uniqueRecentDeposits = deduplicateDeposits(recentDeposits);

      // 🔥 如果 KV 事件里 privyUserId 是 'unknown'，用已解析的 userId 补全，且补写 D1
      if (userId && userId !== 'unknown') {
        for (const dep of uniqueRecentDeposits) {
          if (!dep.privyUserId || dep.privyUserId === 'unknown') {
            dep.privyUserId = userId;
            // 更新 KV 事件
            const eventPrefix = `deposit:event:${chain}:${address}:`;
            const keys = await env.stateStore?.list({ prefix: eventPrefix, limit: 20 });
            if (keys?.keys) {
              for (const k of keys.keys) {
                const raw = await env.stateStore?.get(k.name);
                if (raw) {
                  const stored = JSON.parse(raw) as DepositDetection;
                  if (stored.txHash === dep.txHash) {
                    stored.privyUserId = userId;
                    await env.stateStore?.put(k.name, JSON.stringify(stored), { expirationTtl: 86400 * 30 });
                    // 补写 D1
                    try {
                      await saveDepositToD1(env, stored);
                    } catch (e: any) {
                      console.warn(`[DepositMonitor] D1 补写失败（可能已存在）:`, e);
                    }
                  }
                }
              }
            }
          }
        }
      }

      console.log(`[DepositMonitor] ✅ Found ${uniqueRecentDeposits.length} unique recent KV events for ${chain}/${address} (cron already processed)`);
      return c.json({
        success: true,
        chain,
        address,
        deposits: await enrichDepositProgress(env, uniqueRecentDeposits),
        timestamp: new Date().toISOString(),
        source: 'kv-events',
      });
    }

    // 🔥 KV 缓存：60 秒内同一 (chain, address) 不重复查询 Ankr，节省 RPC 调用次数
    const cacheKey = `deposit:check-cache:${chain}:${address}`;
    const cached = await env.stateStore?.get(cacheKey);
    if (cached) {
      console.log(`[DepositMonitor] Cache hit for ${chain}/${address}`);
      return c.json(JSON.parse(cached));
    }

    console.log(`[DepositMonitor] Checking ${chain}/${address}`);
    const deposits = await checkWalletDeposits(env, chain, address, userId);
    console.log(`[DepositMonitor] Found ${deposits.length} deposits`);

    const responseBody = {
      success: true,
      chain,
      address,
      deposits: await enrichDepositProgress(env, deposits),
      timestamp: new Date().toISOString(),
    };

    // 缓存 60 秒（KV 最低 TTL 为 60 秒；只缓存无充值的响应，有充值时不缓存）
    if (deposits.length === 0) {
      await env.stateStore?.put(cacheKey, JSON.stringify(responseBody), { expirationTtl: 60 });
    }

    return c.json(responseBody);

  } catch (error: any) {
    console.error(`[DepositMonitor] Check error for ${chain}/${address}:`, error);
    return c.json({ error: error.message }, 500);
  }
});

/**
 * GET /api/deposit-monitor/history/:address
 * 
 * 获取钱包的充值历史
 */
app.get('/history/:address', async (c) => {
  const env = c.env;
  const address = c.req.param('address');

  // 🔒 入金流水是用户 PII（金额/对手方/时间），登录用户只能查自己名下的地址。
  const denied = await assertCallerOwnsAddress(c, address);
  if (denied) return denied;

  try {
    // 查找所有链上的充值记录
    const events: DepositDetection[] = [];
    const chains = ['tron', 'ethereum', 'bsc', 'solana'];

    for (const chain of chains) {
      const prefix = `deposit:event:${chain}:${address}:`;
      const list = await env.stateStore?.list({ prefix, limit: 100 });

      if (list?.keys) {
        for (const key of list.keys) {
          const data = await env.stateStore?.get(key.name);
          if (data) {
            events.push(JSON.parse(data));
          }
        }
      }
    }

    // 按时间排序
    events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    const uniqueEvents = deduplicateDeposits(events);

    return c.json({
      success: true,
      address,
      deposits: uniqueEvents,
      count: uniqueEvents.length,
    });

  } catch (error: any) {
    console.error(`[DepositMonitor] History error for ${address}:`, error);
    return c.json({ error: error.message }, 500);
  }
});

/**
 * GET /api/deposit-monitor/pending-bridges
 * 
 * 获取待处理的桥接任务
 */
app.get('/pending-bridges', async (c) => {
  const env = c.env;

  // 🔒 这是全体用户的在途桥接任务清单（跨用户），仅限内部服务/运维。
  const denied = requireServiceCaller(c);
  if (denied) return denied;

  try {
    const pending: DepositDetection[] = [];
    const prefix = 'bridge:pending:';
    const list = await env.stateStore?.list({ prefix, limit: 100 });

    if (list?.keys) {
      for (const key of list.keys) {
        const data = await env.stateStore?.get(key.name);
        if (data) {
          pending.push(JSON.parse(data));
        }
      }
    }

    return c.json({
      success: true,
      pending,
      count: pending.length,
    });

  } catch (error: any) {
    console.error('[DepositMonitor] Pending bridges error:', error);
    return c.json({ error: error.message }, 500);
  }
});

/**
 * Cron 可调用的扫描函数
 */
export async function scanAllDeposits(env: Env): Promise<{
  scanned: number;
  deposits: DepositDetection[];
}> {
  const startTime = Date.now();
  const wallets = await getMonitoredWallets(env);
  console.log(`[DepositMonitor] Scanning ${wallets.length} wallets...`);

  // 🔥 热钱包过滤：只扫描 4 小时内打开过充值页面的钱包
  const hotFlags = await Promise.all(
    wallets.map(wallet => env.stateStore?.get(`deposit:hot:${wallet.chain}:${wallet.address}`))
  );
  const hotWallets = wallets.filter((_, i) => !!hotFlags[i]);
  const skipped = wallets.length - hotWallets.length;
  console.log(`[DepositMonitor] Hot wallets: ${hotWallets.length}, skipped cold: ${skipped}`);

  const allDeposits: DepositDetection[] = [];

  const depositResults = await Promise.all(
    hotWallets.map(wallet =>
      checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId)
        .catch(error => {
          console.error(`[DepositMonitor] Error scanning ${wallet.chain}:${wallet.address.slice(0, 10)}:`, error);
          return [] as DepositDetection[];
        })
    )
  );
  allDeposits.push(...depositResults.flat());

  const duration = Date.now() - startTime;

  if (allDeposits.length > 0) {
    console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
    
    for (const deposit of allDeposits) {
      const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
      await env.stateStore?.put(bridgeKey, JSON.stringify(deposit), {
        expirationTtl: 86400 * 7,
      });
    }
  }

  return {
    scanned: hotWallets.length,
    deposits: allDeposits,
  };
}

// 🔒 已删除 DELETE /api/deposit-monitor/reset/:chain/:address（原注释写明「用于测试」）。
// 它原本匿名可达，任何人传一个受害者地址就能删掉 deposit:balance:{chain}:{symbol}:{address}
// 余额基线和 deposit:check-cache:* 检测缓存。生产托管服务不应上线「重置别人余额记录」的端点。
//
// 安全性说明（此前审计已确认）：/reset 不是重复上账原语——入金检测走的是
// deposit:sigcursor:* 游标，MUSD 发放另有 musd:mint:dedup:{txHash} 幂等键 +
// musd_deposits.depositTxHash 唯一约束兜底。所以删除它只是清理攻击面，不改变上账语义；
// 测试环境需要重置基线时用 wrangler kv key delete，不要重新加回 HTTP 端点。

/**
 * 导出扫描函数供 Cron 直接调用
 */
export async function scanAllWalletDeposits(env: Env): Promise<{
  scanned: number;
  deposits: DepositDetection[];
  duration: number;
}> {
  const startTime = Date.now();
  
  const wallets = await getMonitoredWallets(env);
  console.log(`[DepositMonitor] Scanning ${wallets.length} wallets...`);

  const allDeposits: DepositDetection[] = [];

  // 批量获取所有热钱包标记，再并发扫描热钱包
  const hotFlags = await kvGetMany(env, wallets.map(wallet => `deposit:hot:${wallet.chain}:${wallet.address}`));
  const hotWallets = wallets.filter(wallet => hotFlags.has(`deposit:hot:${wallet.chain}:${wallet.address}`));

  // 🔥 EVM/TRON 扫描防抖：当前本函数只由 */5 cron 做常规全量扫描，因此每个 cron 周期都会扫描；
  // HTTP fast-tasks 不调用本函数。这个 KV 时间戳用于拦住手动触发、并发 cron 或未来更高频调度
  // 在 60s 内重复消耗 eth_getLogs/eth_blockNumber/Tron RPC credits（间隔可由
  // env.EVM_TRON_SCAN_INTERVAL_MS 调整）。Solana 不经过这层防抖，每次调用本函数都会扫描。
  const isEvmTron = (c: string) => c === 'ethereum' || c === 'bsc' || c === 'tron';
  const evmTronInterval = parseInt((env as any).EVM_TRON_SCAN_INTERVAL_MS ?? '60000', 10);
  const lastEvmRaw = await env.stateStore?.get('deposit:evmtron:lastscan');
  const lastEvm = lastEvmRaw ? parseInt(lastEvmRaw, 10) : 0;
  const includeEvmTron = (startTime - lastEvm) >= (evmTronInterval - 2000); // 2s 抖动容差
  if (includeEvmTron) {
    await env.stateStore?.put('deposit:evmtron:lastscan', String(startTime));
  }

  // 🚫 BSC 暂停扫描（业务未开 BSC 入金；EVM 地址在登记时 ethereum/bsc 双写，扫 BSC 等于把
  // ETH 的 eth_getLogs/eth_blockNumber 账单原样再烧一遍）。监控登记与 hot 标记仍照常双写
  // （纯 KV，无 RPC 成本），重新开放 BSC 时删掉这一行过滤即可，无需补数据。
  const activeWallets = hotWallets.filter(w => w.chain !== 'bsc');
  const scanWallets = includeEvmTron ? activeWallets : activeWallets.filter(w => !isEvmTron(w.chain));
  const coldSkipped = wallets.length - hotWallets.length;
  const evmTronThrottled = activeWallets.length - scanWallets.length;

  const depositResults = await Promise.all(
    scanWallets.map(wallet =>
      checkWalletDeposits(env, wallet.chain, wallet.address, wallet.userId)
        .catch(error => {
          console.error(`[DepositMonitor] Error scanning ${wallet.chain}:${wallet.address.slice(0, 10)}:`, error);
          return [] as DepositDetection[];
        })
    )
  );
  allDeposits.push(...depositResults.flat());

  const duration = Date.now() - startTime;
  console.log(`[DepositMonitor] Scanned ${scanWallets.length} hot wallets (cold skipped ${coldSkipped}, EVM/TRON throttled ${evmTronThrottled}, includeEvmTron=${includeEvmTron})`);

  if (allDeposits.length > 0) {
    console.log(`[DepositMonitor] 🎉 Detected ${allDeposits.length} deposits in ${duration}ms`);
    
    for (const deposit of allDeposits) {
      const bridgeKey = `bridge:pending:${deposit.chain}:${deposit.address}:${Date.now()}`;
      await env.stateStore?.put(bridgeKey, JSON.stringify(deposit), {
        expirationTtl: 86400 * 7,
      });
    }
  }

  return {
    scanned: scanWallets.length,
    deposits: allDeposits,
    duration,
  };
}

export default app;
