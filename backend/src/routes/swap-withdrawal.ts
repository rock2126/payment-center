/**
 * Swap 出入金路由
 *
 * 实现 MRD §6.1.2 场景B（出金 Swap）和 §6.2.2
 *
 * 功能：
 * 1. POST /quote        - Swap 询价（滑点/费用预估）
 * 2. POST /deposit      - 入金 Swap（连接钱包，Solana 非 USDC → USDC，Privy 签名）
 * 3. POST /withdraw     - 出金 Swap（平台账户 Solana USDC → 其他 Solana 资产）
 * 4. GET  /order/:id    - 查询 Swap 订单状态
 * 5. GET  /orders       - 查询用户 Swap 订单列表
 * 6. POST /cron/process - Cron 轮询 pending Swap 订单
 *
 * 数据流（出金）：
 *   平台用户专属 Solana 子地址
 *     → 冻结余额
 *     → LiFi/Jupiter Swap（Privy 签名）
 *     → 轮询 Swap 结果
 *     → 链上验证到账
 *     → 扣减余额 + 更新 Ledger
 *     → 通知
 */

import { Hono } from 'hono';
import { getLiFiIntegrators as getLiFiIntegratorsFromEnv } from '../config/lifiConfig';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, desc, sql, inArray } from 'drizzle-orm';
import { PrivyClient } from '@privy-io/node';
import type { AuthorizationContext } from '@privy-io/node';
import * as schema from '../database/privy-schema';
import type { Env } from '../index';
import { getSolPriceUsd } from '../utils/sol-price';
import { markWalletsHotForUser } from './deposit-monitor';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';
import { assertOwnsTradeAccount } from '../utils/wallet-ownership';
import { isPrivySponsorEnabled, isSafeToFallback } from '../services/privy-sponsor';
import {
  freezeBalance,
  deductFrozenBalance,
  recordLedgerEvent,
  reportChannelException,
  getAvailableBalance,
} from '../services/ledger';
import {
  checkAndIncrementSwapLimit,
  checkAndIncrementWithdrawLimit,
  checkSlippage,
  DEFAULT_RISK_CONFIG,
} from '../services/riskControl';

const app = new Hono<{ Bindings: Env }>();

// ==================== 常量 ====================

const LIFI_API_URL = 'https://li.quest/v1';
const JUPITER_API_URL = 'https://lite-api.jup.ag/swap/v1';

// Solana Token Mints
export const SOLANA_TOKENS: Record<string, { mint: string; decimals: number; symbol: string }> = {
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, symbol: 'USDC' },
  USDT: { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6, symbol: 'USDT' },
  SOL: { mint: 'So11111111111111111111111111111111111111112', decimals: 9, symbol: 'SOL' },
  BONK: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5, symbol: 'BONK' },
  JUP: { mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6, symbol: 'JUP' },
};

// LI.FI integrator key 只从 env 读（services/../config/lifiConfig.ts 是单一来源）。
// SECURITY: 这里原本有一份 10 把 key 的硬编码回退数组，且与另外三个文件重复。
// 回退一旦存在，env 缺失时就会静默用回已泄露的 key —— 所以现在 fail-closed。
function getLiFiIntegrators(env?: Env): Array<{ name: string; apiKey: string }> {
  return getLiFiIntegratorsFromEnv(env);
}

// ==================== 工具函数 ====================

function generateOrderId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).substring(2, 8);
  return `swap_${ts}_${rand}`;
}

function getLiFiIntegrator(env?: Env): { name: string; apiKey: string } {
  const integrators = getLiFiIntegrators(env);
  return integrators[Math.floor(Date.now() / 60000) % integrators.length] || integrators[0]!;
}

function getPrivyNodeClient(env: Env) {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

function getAuthorizationContext(env: Env): AuthorizationContext {
  if (!env.SESSION_SIGNER_PRIVATE_KEY) throw new Error('SESSION_SIGNER_PRIVATE_KEY not configured');
  const privateKey = env.SESSION_SIGNER_PRIVATE_KEY.startsWith('wallet-auth:')
    ? env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
    : env.SESSION_SIGNER_PRIVATE_KEY;
  return { authorization_private_keys: [privateKey] };
}

export function getTokenInfo(symbol: string): { mint: string; decimals: number } | null {
  const upper = symbol.toUpperCase();
  return SOLANA_TOKENS[upper] ?? null;
}

/**
 * 通过 Jupiter 获取 Swap 报价
 */
export async function getJupiterQuote(params: {
  inputMint: string;
  outputMint: string;
  amount: string;
  slippageBps?: number;  // 默认 50 = 0.5%
  asLegacyTransaction?: boolean;  // 限制路由为 legacy 兼容（账户更少）
  maxAccounts?: number;           // 限制路由账户数，控制交易体积
}): Promise<any> {
  const { inputMint, outputMint, amount, slippageBps = 50, asLegacyTransaction = false, maxAccounts } = params;

  const url = new URL(`${JUPITER_API_URL}/quote`);
  url.searchParams.set('inputMint', inputMint);
  url.searchParams.set('outputMint', outputMint);
  url.searchParams.set('amount', amount);
  url.searchParams.set('slippageBps', String(slippageBps));
  url.searchParams.set('onlyDirectRoutes', 'false');
  url.searchParams.set('asLegacyTransaction', asLegacyTransaction ? 'true' : 'false');
  if (maxAccounts && maxAccounts > 0) {
    url.searchParams.set('maxAccounts', String(maxAccounts));
  }

  const resp = await fetch(url.toString());
  if (!resp.ok) throw new Error(`Jupiter quote failed: ${resp.status}`);
  return resp.json();
}

/**
 * 通过 Jupiter 获取 Swap 交易
 *
 * asLegacyTransaction: 强制使用 legacy 交易（不含 Address Lookup Tables）。
 * Privy 的 preflight simulation 无法加载 ALT，versioned tx 会报 AccountNotFound。
 * 对 Privy server-wallet 签名的场景必须传 true。
 */
export async function getJupiterSwapTx(params: {
  quoteResponse: any;
  userPublicKey: string;
  destinationTokenAccount?: string;
  asLegacyTransaction?: boolean;
}): Promise<{ swapTransaction: string }> {
  const { quoteResponse, userPublicKey, destinationTokenAccount, asLegacyTransaction = false } = params;

  const body: any = {
    quoteResponse,
    userPublicKey,
    wrapAndUnwrapSol: true,
    computeUnitPriceMicroLamports: 'auto',
    dynamicComputeUnitLimit: true,
    asLegacyTransaction,
  };
  if (destinationTokenAccount) {
    body.destinationTokenAccount = destinationTokenAccount;
  }

  const resp = await fetch(`${JUPITER_API_URL}/swap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const error = await resp.text();
    throw new Error(`Jupiter swap tx failed: ${error}`);
  }
  return resp.json() as Promise<{ swapTransaction: string }>;
}

/**
 * 通过 LiFi REST API 获取 Solana 内 Swap 报价 + 交易数据（一次调用）
 *
 * LiFi /quote 直接返回 transactionRequest，无需单独获取 swap tx。
 * Solana-to-Solana 同链 swap 使用 tool=jupiter/lifuelswap 等。
 */
async function getLiFiDepositQuote(params: {
  fromMint: string;
  toMint: string;
  fromAmount: string;         // smallest unit string
  fromAddress: string;        // Solana wallet address
  slippageBps?: number;       // default 50
  integrator: { name: string; apiKey: string };
}): Promise<{
  toAmount: string;           // expected output (smallest unit)
  toAmountMin: string;        // min output after slippage
  serializedTx: string;       // base64 serialized Solana tx from LiFi
  tool: string;               // which underlying dex LiFi chose
}> {
  const { fromMint, toMint, fromAmount, fromAddress, slippageBps = 50, integrator } = params;

  const url = new URL(`${LIFI_API_URL}/quote`);
  url.searchParams.set('fromChain', 'SOL');
  url.searchParams.set('toChain', 'SOL');
  url.searchParams.set('fromToken', fromMint);
  url.searchParams.set('toToken', toMint);
  url.searchParams.set('fromAmount', fromAmount);
  url.searchParams.set('fromAddress', fromAddress);
  url.searchParams.set('toAddress', fromAddress);   // same wallet for deposit swap
  url.searchParams.set('integrator', integrator.name);
  url.searchParams.set('slippage', String(slippageBps / 10000)); // LiFi: decimal e.g. 0.005 = 0.5%

  const resp = await fetch(url.toString(), {
    headers: {
      'x-lifi-api-key': integrator.apiKey,
    },
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`LiFi quote failed (${resp.status}): ${errText.slice(0, 200)}`);
  }

  const data: any = await resp.json();

  const serializedTx = data?.transactionRequest?.data;
  if (!serializedTx) {
    throw new Error(`LiFi quote response missing transactionRequest.data: ${JSON.stringify(data).slice(0, 200)}`);
  }

  return {
    toAmount: data.estimate?.toAmount ?? '0',
    toAmountMin: data.estimate?.toAmountMin ?? '0',
    serializedTx,
    tool: data.toolDetails?.name ?? data.tool ?? 'lifi',
  };
}

/**
 * 使用 Privy Server Wallet 签名并发送 Solana 交易
 */
export async function signAndSendSolanaWithPrivy(params: {
  serializedTransaction: string;
  walletId: string;
  env: Env;
}): Promise<string> {
  const { serializedTransaction, walletId, env } = params;
  const privy = getPrivyNodeClient(env);
  const authCtx = getAuthorizationContext(env);

  // 默认 Privy sponsor 代付 gas；被明确 4xx 拒绝（未广播）才回落钱包自付老路径
  let result: { hash?: string | null } | null = null;
  if (isPrivySponsorEnabled(env)) {
    try {
      result = await privy.wallets().solana().signAndSendTransaction(
        walletId,
        {
          caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          transaction: serializedTransaction,
          authorization_context: authCtx,
          sponsor: true,
        }
      );
    } catch (e: any) {
      if (!isSafeToFallback(e)) throw e;
      console.warn(`[SwapWithdrawal] sponsor 被拒（${e.status}），回落钱包自付 gas: ${e.message}`);
    }
  }
  if (!result) {
    result = await privy.wallets().solana().signAndSendTransaction(
      walletId,
      {
        caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        transaction: serializedTransaction,
        authorization_context: authCtx,
      }
    );
  }

  if (!(result as any)?.hash) throw new Error('Privy did not return tx hash');
  return (result as any).hash;
}

/**
 * 查询 Solana 交易确认状态（轮询）
 */
async function confirmSolanaTransaction(
  env: Env,
  txHash: string,
  maxAttempts = 30
): Promise<boolean> {
  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  for (let i = 0; i < maxAttempts; i++) {
    const resp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1,
        method: 'getTransaction',
        params: [txHash, { encoding: 'json', maxSupportedTransactionVersion: 0 }],
      }),
    });
    const data = await resp.json() as any;
    if (data.result !== null && data.result !== undefined) {
      if (data.result.meta?.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(data.result.meta.err)}`);
      return true;
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  return false;
}

// ==================== 路由 ====================

/**
 * GET /quote
 * LiFi Swap 询价（前端便捷调用，query params）
 *
 * ?fromToken=USDT&toToken=USDC&amount=1000000&fromAddress=<solana_addr>&slippageBps=50
 */
app.get('/quote', async (c) => {
  try {
    const fromToken   = c.req.query('fromToken');
    const toToken     = c.req.query('toToken');
    const amount      = c.req.query('amount');
    const fromAddress = c.req.query('fromAddress');
    const slippageBps = parseInt(c.req.query('slippageBps') ?? '50');

    if (!fromToken || !toToken || !amount) {
      return c.json({ success: false, code: 400, msg: '缺少必需参数: fromToken, toToken, amount' }, 400);
    }

    return c.json(await _lifiQuote({ fromToken, toToken, amount, fromAddress, slippageBps }));
  } catch (error: any) {
    console.error('[SwapRoute] GET /quote error:', error);
    return c.json({ success: false, code: 500, msg: error.message || '询价失败' }, 500);
  }
});

/**
 * POST /quote
 * LiFi Swap 询价（入金/出金均支持）
 *
 * body: { fromToken, toToken, amount, fromAddress?, slippageBps? }
 *
 * 返回字段：
 *   expectedOutputAmount  — 预期到账数量（最小单位）
 *   minOutputAmount       — 最低到账数量（滑点后）
 *   priceImpactPct        — 价格影响百分比
 *   tool                  — LiFi 选用的底层 DEX
 *   estimatedGasUSD       — 估算手续费（美元）
 *   lifiQuote             — LiFi 原始 quote（含 serializedTx，可透传给后端 /deposit 跳过二次 quote）
 */
app.post('/quote', async (c) => {
  try {
    const { fromToken, toToken, amount, fromAddress, toAddress, slippageBps, provider = 'jupiter' } = await c.req.json<{
      fromToken: string;
      toToken: string;
      amount: string;
      fromAddress?: string;
      toAddress?: string;
      slippageBps?: number;
      provider?: 'jupiter' | 'lifi';
    }>();

    if (!fromToken || !toToken || !amount) {
      return c.json({ success: false, code: 400, msg: '缺少必需参数: fromToken, toToken, amount' }, 400);
    }

    if (provider === 'lifi') {
      return c.json(await _lifiQuote({ fromToken, toToken, amount, fromAddress, slippageBps, env: c.env }));
    } else {
      if (!fromAddress) return c.json({ success: false, code: 400, msg: 'Jupiter /quote 需要 fromAddress' }, 400);
      return c.json(await _jupiterQuote({ fromToken, toToken, amount, fromAddress: fromAddress!, toAddress, slippageBps, env: c.env }));
    }
  } catch (error: any) {
    console.error('[SwapRoute] POST /quote error:', error);
    return c.json({ success: false, code: 500, msg: error.message || '询价失败' }, 500);
  }
});

/**
 * 共享 LiFi 询价逻辑（GET / POST 共用）
 */
async function _lifiQuote(params: {
  fromToken: string;
  toToken: string;
  amount: string;
  fromAddress?: string;
  toAddress?: string;
  slippageBps?: number;
  env?: Env;
}) {
  const { fromToken, toToken, amount, fromAddress, toAddress, slippageBps = 50, env } = params;

  const from = getTokenInfo(fromToken);
  const to   = getTokenInfo(toToken);
  if (!from) return { success: false, code: 400, msg: `不支持的 fromToken: ${fromToken}` };
  if (!to)   return { success: false, code: 400, msg: `不支持的 toToken: ${toToken}` };

  const slippageCheck = checkSlippage(slippageBps / 100);
  if (!slippageCheck.allowed) {
    return { success: false, code: 400, msg: slippageCheck.reason };
  }

  // LiFi requires a fromAddress to compute routing; use a placeholder when caller
  // only wants a price estimate (no wallet connected yet).
  const resolvedFromAddress = fromAddress ?? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  // LiFi does not support a different toAddress for same-chain swaps on Solana
  const resolvedToAddress = resolvedFromAddress;
  const integrator = getLiFiIntegrator(env);

  const url = new URL(`${LIFI_API_URL}/quote`);
  url.searchParams.set('fromChain', 'SOL');
  url.searchParams.set('toChain', 'SOL');
  url.searchParams.set('fromToken', from.mint);
  url.searchParams.set('toToken', to.mint);
  url.searchParams.set('fromAmount', amount);
  url.searchParams.set('fromAddress', resolvedFromAddress);
  url.searchParams.set('toAddress', resolvedToAddress);
  url.searchParams.set('integrator', integrator.name);
  url.searchParams.set('slippage', String(slippageBps / 10000)); // LiFi: decimal e.g. 0.005 = 0.5%

  const resp = await fetch(url.toString(), {
    headers: { 'x-lifi-api-key': integrator.apiKey },
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`LiFi quote failed (${resp.status}): ${errText.slice(0, 300)}`);
  }

  const lifi: any = await resp.json();

  // Normalized fields for frontend consumption
  const toAmount    = lifi.estimate?.toAmount ?? '0';
  const toAmountMin = lifi.estimate?.toAmountMin ?? '0';
  const gasCostUSD  = (lifi.estimate?.gasCosts ?? [])
    .reduce((sum: number, g: any) => sum + parseFloat(g.amountUSD ?? '0'), 0)
    .toFixed(4);
  const feeCostUSD  = (lifi.estimate?.feeCosts ?? [])
    .reduce((sum: number, f: any) => sum + parseFloat(f.amountUSD ?? '0'), 0)
    .toFixed(4);

  return {
    success: true,
    code: 200,
    data: {
      fromToken: fromToken.toUpperCase(),
      toToken: toToken.toUpperCase(),
      inputAmount: amount,
      expectedOutputAmount: toAmount,
      minOutputAmount: toAmountMin,
      priceImpactPct: lifi.estimate?.priceImpact ?? null,
      slippageBps,
      slippagePercent: slippageBps / 100,
      tool: lifi.toolDetails?.name ?? lifi.tool ?? 'lifi',
      estimatedGasUSD: gasCostUSD,
      estimatedFeeUSD: feeCostUSD,
      // Include serialized tx only when a real address was provided
      // Frontend can cache this and pass back serializedTx to skip re-quoting
      serializedTx: fromAddress ? (lifi.transactionRequest?.data ?? null) : null,
      // Raw LiFi response for advanced use
      lifiQuote: lifi,
    },
  };
}

/**
 * 共享 Jupiter 询价 + 构建交易逻辑
 * 返回与 _lifiQuote 相同的归一化字段结构，额外附带 serializedTx（base64）
 */
async function _jupiterQuote(params: {
  fromToken: string;
  toToken: string;
  amount: string;
  fromAddress: string;
  toAddress?: string;
  slippageBps?: number;
  env?: any;
}) {
  const { fromToken, toToken, amount, fromAddress, toAddress, slippageBps = 50, env } = params;

  const from = getTokenInfo(fromToken);
  const to   = getTokenInfo(toToken);
  if (!from) return { success: false, code: 400, msg: `不支持的 fromToken: ${fromToken}` };
  if (!to)   return { success: false, code: 400, msg: `不支持的 toToken: ${toToken}` };

  const slippageCheck = checkSlippage(slippageBps / 100);
  if (!slippageCheck.allowed) {
    return { success: false, code: 400, msg: slippageCheck.reason };
  }

  // Step 1: Get Jupiter quote
  const quoteUrl = new URL(`${JUPITER_API_URL}/quote`);
  quoteUrl.searchParams.set('inputMint', from.mint);
  quoteUrl.searchParams.set('outputMint', to.mint);
  quoteUrl.searchParams.set('amount', amount);
  quoteUrl.searchParams.set('slippageBps', String(slippageBps));
  quoteUrl.searchParams.set('onlyDirectRoutes', 'false');

  const quoteResp = await fetch(quoteUrl.toString());
  if (!quoteResp.ok) {
    const errText = await quoteResp.text();
    throw new Error(`Jupiter quote failed (${quoteResp.status}): ${errText.slice(0, 300)}`);
  }
  const jupQuote: any = await quoteResp.json();

  // Step 2: Build swap transaction
  // 如果 toAddress 与 fromAddress 不同，推导目标 ATA（destinationTokenAccount）
  let destinationTokenAccount: string | undefined;
  if (toAddress && toAddress !== fromAddress) {
    try {
      const ata = getAssociatedTokenAddressSync(
        new PublicKey(to.mint),
        new PublicKey(toAddress),
        true, // allowOwnerOffCurve
      );
      destinationTokenAccount = ata.toBase58();
      console.log('[Jupiter /swap] destinationTokenAccount:', destinationTokenAccount, '(toAddress:', toAddress, ')');
    } catch (e) {
      console.warn('[Jupiter] Failed to derive ATA for toAddress, ignoring:', e);
    }
  }

  const swapData = await getJupiterSwapTx({
    quoteResponse: jupQuote,
    userPublicKey: fromAddress,
    ...(destinationTokenAccount ? { destinationTokenAccount } : {}),
  });

  const toAmount    = jupQuote.outAmount ?? '0';
  const toAmountMin = jupQuote.otherAmountThreshold ?? '0';
  const priceImpact = jupQuote.priceImpactPct ?? null;

  // Fetch SOL price (Jupiter, shared helper), fall back to KV cache
  let solPriceUSD = 0;
  try {
    solPriceUSD = await getSolPriceUsd(env);
  } catch { /* ignore, fees will be null */ }

  // Jupiter fees: totalFeeAndDeposits covers sig fee + ATA deposits (lamports)
  const totalFeeLamports: number = jupQuote.fees?.totalFeeAndDeposits ?? jupQuote.fees?.signatureFee ?? 5000;
  const estimatedGasUSD = solPriceUSD > 0
    ? ((totalFeeLamports / 1e9) * solPriceUSD).toFixed(6)
    : null;

  // Platform fee (if any) from routePlan
  let platformFeeUSD: string | null = null;
  if (solPriceUSD > 0 && jupQuote.platformFee?.amount && jupQuote.platformFee?.feeBps) {
    const platLamports = parseFloat(jupQuote.platformFee.amount);
    platformFeeUSD = ((platLamports / 1e9) * solPriceUSD).toFixed(6);
  }

  return {
    success: true,
    code: 200,
    data: {
      fromToken: fromToken.toUpperCase(),
      toToken: toToken.toUpperCase(),
      inputAmount: amount,
      expectedOutputAmount: toAmount,
      minOutputAmount: toAmountMin,
      priceImpactPct: priceImpact,
      slippageBps,
      slippagePercent: slippageBps / 100,
      tool: 'jupiter',
      estimatedGasUSD,          // SOL tx fee in USD (sig fee + ATA deposits)
      estimatedFeeUSD: platformFeeUSD,  // platform fee in USD (通常为 null)
      estimatedGasSOL: (totalFeeLamports / 1e9).toFixed(9),  // 原始 SOL 数值
      solPriceUSD: solPriceUSD > 0 ? solPriceUSD : null,
      serializedTx: swapData.swapTransaction ?? null,
      jupiterQuote: jupQuote,
    },
  };
}

/**
 * POST /build-tx
 * 一步完成询价 + 构建未签名 Swap 交易
 *
 * 相当于 POST /quote 的超集：返回所有询价字段，同时附带 swapTransaction。
 * 前端无需提前调用 /quote，一次请求即可拿到价格信息 + 可直接签名的交易。
 *
 * body: { fromToken, toToken, amount, fromAddress, slippageBps?, provider? }
 *   provider: 'jupiter'（默认）| 'lifi'
 *
 * 前端使用：
 *   const tx = VersionedTransaction.deserialize(Buffer.from(data.swapTransaction, 'base64'))
 *   await provider.sendTransaction(tx, connection)
 */
app.post('/build-tx', async (c) => {
  try {
    const body = await c.req.json<{
      fromToken: string;
      toToken: string;
      amount: string;
      fromAddress: string;
      toAddress?: string;
      slippageBps?: number;
      provider?: 'jupiter' | 'lifi';
    }>();

    const { fromToken, toToken, amount, fromAddress, toAddress, slippageBps = 50, provider = 'jupiter' } = body;

    if (!fromToken || !toToken || !amount || !fromAddress) {
      return c.json({ success: false, code: 400, msg: '缺少必需参数: fromToken, toToken, amount, fromAddress' }, 400);
    }

    const slippageCheck = checkSlippage(slippageBps / 100);
    if (!slippageCheck.allowed) {
      return c.json({ success: false, code: 400, msg: slippageCheck.reason }, 400);
    }

    let quoteResult: any;
    if (provider === 'lifi') {
      quoteResult = await _lifiQuote({ fromToken, toToken, amount, fromAddress, slippageBps, env: c.env });
    } else {
      quoteResult = await _jupiterQuote({ fromToken, toToken, amount, fromAddress, toAddress, slippageBps, env: c.env });
    }
    if (!quoteResult.success) return c.json(quoteResult, quoteResult.code ?? 400);

    const { data: quoteData } = quoteResult;
    const swapTransaction: string = quoteData.serializedTx;
    if (!swapTransaction) {
      return c.json({ success: false, code: 500, msg: `${provider} 未返回交易数据，请确认 fromAddress 是真实地址` }, 500);
    }

    return c.json({
      success: true,
      code: 200,
      data: {
        swapTransaction,
        fromToken: quoteData.fromToken,
        toToken: quoteData.toToken,
        inputAmount: quoteData.inputAmount,
        expectedOutputAmount: quoteData.expectedOutputAmount,
        minOutputAmount: quoteData.minOutputAmount,
        priceImpactPct: quoteData.priceImpactPct,
        slippageBps: quoteData.slippageBps,
        slippagePercent: quoteData.slippagePercent,
        tool: quoteData.tool,
        estimatedGasUSD: quoteData.estimatedGasUSD,
        estimatedFeeUSD: quoteData.estimatedFeeUSD,
        provider,
        ...(provider === 'lifi' ? { lifiQuote: quoteData.lifiQuote } : { jupiterQuote: quoteData.jupiterQuote }),
      },
    });
  } catch (error: any) {
    console.error('[SwapRoute] POST /build-tx error:', error);
    return c.json({ success: false, code: 500, msg: error.message || '构建交易失败' }, 500);
  }
});

/**
 * POST /deposit
 * 入金 Swap：Solana 非 USDC → USDC
 * 由服务端自动执行（检测到非 USDC 入金后触发）- 需 TRADE_SERVICE_API_KEY 或 ADMIN_API_KEY
 *
 * body: {
 *   userId, walletId, walletAddress,
 *   fromToken, fromAmount,
 *   depositId?,          // 关联的入金记录
 *   slippageBps?
 * }
 */
app.post('/deposit', async (c) => {
  // Internal service-to-service endpoint: require TRADE_SERVICE_API_KEY or ADMIN_API_KEY
  const provided = c.req.header('X-API-Key') ||
    c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const tradeKey = c.env.TRADE_SERVICE_API_KEY;
  const adminKey = c.env.ADMIN_API_KEY;
  const authorized = timingSafeEqualStr(provided, tradeKey) || timingSafeEqualStr(provided, adminKey);
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
    provided, authorized ? 'allow' : 'deny',
  );
  if (!authorized) {
    return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
  }

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });

  try {
    const body = await c.req.json<{
      userId: string;
      walletId: string;
      walletAddress: string;
      fromToken: string;
      fromAmount: string;
      depositId?: string;
      slippageBps?: number;
    }>();

    const { userId, walletId, walletAddress, fromToken, fromAmount, depositId, slippageBps = 50 } = body;

    if (!userId || !walletId || !walletAddress || !fromToken || !fromAmount) {
      return c.json({ success: false, code: 400, msg: '缺少必需参数' }, 400);
    }

    // 如果已经是 USDC，无需 Swap
    if (fromToken.toUpperCase() === 'USDC') {
      return c.json({ success: false, code: 400, msg: '已经是 USDC，无需 Swap 入金' }, 400);
    }

    // 风控限额检查
    const riskCheck = await checkAndIncrementSwapLimit({
      userId, amount: fromAmount, db, stateStore: c.env.stateStore,
    });
    if (!riskCheck.allowed) {
      return c.json({ success: false, code: 429, msg: riskCheck.reason }, 429);
    }
    if (riskCheck.warningOnly) {
      console.warn(`[SwapDeposit] High frequency warning: ${riskCheck.reason}`);
    }

    // 滑点检查
    const slippageCheck = checkSlippage(slippageBps / 100);
    if (!slippageCheck.allowed) {
      return c.json({ success: false, code: 400, msg: slippageCheck.reason }, 400);
    }

    const from = getTokenInfo(fromToken);
    if (!from) return c.json({ success: false, code: 400, msg: `不支持的代币: ${fromToken}` }, 400);
    const to = SOLANA_TOKENS['USDC']!;

    const orderId = generateOrderId();
    const now = Date.now();

    // 创建 Swap 订单记录
    await db.insert(schema.swapOrders).values({
      orderId,
      userId,
      type: 'deposit',
      sourceChain: 'SOL',
      sourceToken: fromToken.toUpperCase(),
      sourceAmount: fromAmount,
      sourceAddress: walletAddress,
      destinationChain: 'SOL',
      destinationToken: 'USDC',
      destinationAddress: walletAddress,
      slippage: String(slippageBps / 100),
      swapTool: 'jupiter',
      status: 'pending_signature',
      depositId: depositId ?? null,
      createdAt: new Date(now),
      updatedAt: new Date(now),
    });

    // 记录 Ledger：Swap 开始
    await recordLedgerEvent({
      userId,
      eventType: 'deposit_swap_started',
      swapOrderId: orderId,
      depositId,
      chain: 'SOL',
      token: fromToken.toUpperCase(),
      amount: fromAmount,
      db,
    });

    // 更新待 Swap 汇总
    await updatePendingSwapSummary({ userId, walletAddress, token: fromToken.toUpperCase(), amount: fromAmount, delta: 1, db });

    // 获取 Jupiter 报价
    // asLegacyTransaction + maxAccounts：与下方 legacy 签名一致，限制路由账户数，
    // 避免 legacy tx 超过 1232 字节（USDT/USDC 稳定币对直连路由足够）。
    let quote: any;
    try {
      quote = await getJupiterQuote({ inputMint: from.mint, outputMint: to.mint, amount: fromAmount, slippageBps, asLegacyTransaction: true, maxAccounts: 20 });
    } catch (qErr: any) {
      await db.update(schema.swapOrders)
        .set({ status: 'failed', lastError: qErr.message, updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, orderId));
      await reportChannelException({
        userId, swapOrderId: orderId, depositId,
        ioType: 'deposit', channelType: 'swap',
        chain: 'SOL', token: fromToken.toUpperCase(), amount: fromAmount, address: walletAddress,
        reason: 'swap_not_arrived', detail: `Jupiter quote failed: ${qErr.message}`, db,
      });
      return c.json({ success: false, code: 502, msg: `获取 Swap 报价失败: ${qErr.message}` }, 502);
    }

    // 更新报价信息
    await db.update(schema.swapOrders)
      .set({
        expectedAmount: quote.outAmount,
        quoteId: String(now),
        status: 'signed',
        updatedAt: new Date(),
      })
      .where(eq(schema.swapOrders.orderId, orderId));

    // 获取 Swap 交易并签名
    let txHash: string;
    try {
      // asLegacyTransaction: true — Privy preflight simulation 不加载 ALT，
      // versioned tx 会报 AccountNotFound；legacy tx 可正常 simulate 并广播。
      const swapTxData = await getJupiterSwapTx({ quoteResponse: quote, userPublicKey: walletAddress, asLegacyTransaction: true });
      txHash = await signAndSendSolanaWithPrivy({ serializedTransaction: swapTxData.swapTransaction, walletId, env: c.env });
    } catch (txErr: any) {
      await db.update(schema.swapOrders)
        .set({ status: 'failed', lastError: txErr.message, updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, orderId));
      await reportChannelException({
        userId, swapOrderId: orderId, depositId,
        ioType: 'deposit', channelType: 'swap',
        chain: 'SOL', token: fromToken.toUpperCase(), amount: fromAmount, address: walletAddress,
        reason: 'signature_failed', detail: txErr.message, db,
      });
      return c.json({ success: false, code: 500, msg: `Swap 签名失败: ${txErr.message}` }, 500);
    }

    // 更新为已提交状态
    await db.update(schema.swapOrders)
      .set({ status: 'submitted', txHash, updatedAt: new Date() })
      .where(eq(schema.swapOrders.orderId, orderId));

    // 🔑 记录原始入金额，供 deposit-monitor 在「换出的 USDC 到账」时按原始额铸造 MUSD（补偿 Swap 滑点）。
    // 在 USDC 到账前写入，无竞态；复用 bridge:origin:sol 键（deposit-monitor Path A/B 读取后删除）。
    try {
      await c.env.stateStore?.put(
        `bridge:origin:sol:${walletAddress}`,
        JSON.stringify({ amount: fromAmount, chain: 'SOL', token: fromToken.toUpperCase() }),
        { expirationTtl: 7200 },
      );
    } catch { /* KV 不可用不阻断 */ }

    // 异步确认（不阻断返回）
    c.executionCtx?.waitUntil?.(
      confirmSwapDeposit({ orderId, userId, walletId, walletAddress, txHash, fromToken: fromToken.toUpperCase(), fromAmount, expectedOutputAmount: quote.outAmount, depositId, db, env: c.env })
    );

    return c.json({
      success: true,
      code: 200,
      msg: 'Swap 入金已提交',
      data: {
        orderId,
        fromToken,
        toToken: 'USDC',
        inputAmount: fromAmount,
        expectedOutputAmount: quote.outAmount,
        minOutputAmount: quote.otherAmountThreshold,
        txHash,
        status: 'submitted',
      },
    });
  } catch (error: any) {
    console.error('[SwapRoute] Deposit error:', error);
    return c.json({ success: false, code: 500, msg: error.message || 'Swap 入金失败' }, 500);
  }
});

/**
 * POST /withdraw
 * 出金 Swap：平台账户 Solana USDC → 其他 Solana 资产
 *
 * body: {
 *   accountId,             // 交易账户 ID（tradeAccountId）
 *   walletId, walletAddress,
 *   toToken,               // 目标代币（SOL / USDT 等）
 *   usdcAmount,            // 扣减的 USDC 数量（原始单位）
 *   destinationAddress,    // 出金接收地址（必填，目标地址）
 *   verifyCode / walletSignature  // 安全验证二选一
 *   slippageBps?
 * }
 */
app.post('/withdraw', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });

  try {
    // 🔒 Privy Bearer token 验证（与 /api/solana-wallet/transfer 一致）
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ success: false, code: 401, msg: 'Missing or invalid authorization header' }, 401);
    }
    const accessToken = authHeader.substring(7);
    const { PrivyClient: PrivyServerAuthClient } = await import('@privy-io/server-auth');
    const privyAuth = new PrivyServerAuthClient(c.env.PRIVY_APP_ID || '', c.env.PRIVY_APP_SECRET || '');
    let privyClaims: any;
    try {
      privyClaims = await privyAuth.verifyAuthToken(accessToken);
    } catch {
      return c.json({ success: false, code: 401, msg: 'Invalid or expired token' }, 401);
    }

    const body = await c.req.json<{
      accountId: string;
      toToken: string;
      usdcAmount: string;
      destinationAddress: string;
      verifyCode?: string;
      walletSignature?: string;
      slippageBps?: number;
    }>();

    const {
      accountId, toToken,
      usdcAmount, destinationAddress, verifyCode, walletSignature, slippageBps = 50,
    } = body;
    // 内部统一用 userId 对接下游服务
    const userId = accountId;

    if (!userId || !toToken || !usdcAmount || !destinationAddress) {
      return c.json({ success: false, code: 400, msg: '缺少必需参数' }, 400);
    }

    // 🔒 归属校验：body 里的 accountId 必须属于当前登录的 Privy 用户。
    // 必须在任何 KV 钱包查找 / 余额冻结 / 签名之前完成 —— 否则任何已登录用户都能冻结并花掉别人的余额。
    const ownership = await assertOwnsTradeAccount(c.env, privyClaims.userId, accountId, 'solana');
    if (!ownership.ok) {
      console.error('[SwapWithdraw] ❌ 归属校验失败:', {
        privyUserId: privyClaims.userId, claimedAccountId: accountId, status: ownership.status,
      });
      return c.json({ success: false, code: ownership.status, msg: ownership.msg }, ownership.status);
    }

    // 从 KV 查 walletId / walletAddress（与 /transfer 一致，不信任前端传入）
    const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${accountId}`);
    if (!walletId) {
      return c.json({ success: false, code: 404, msg: 'Solana 钱包未找到，请先创建钱包' }, 404);
    }
    const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${walletId}`);
    if (!walletAddress) {
      return c.json({ success: false, code: 404, msg: 'Solana 钱包地址未找到' }, 404);
    }

    console.log('[SwapWithdraw] Starting:', { accountId, toToken, usdcAmount, destinationAddress, privyUserId: privyClaims.userId });

    if (toToken.toUpperCase() === 'USDC') {
      return c.json({ success: false, code: 400, msg: '出金目标已是 USDC，请使用直接出金接口' }, 400);
    }

    // 🔒 出金安全验证：必须提供 verifyCode（OTP 令牌），且令牌必须是为本账户签发的。
    //
    // SECURITY: 原先「walletSignature 长度 ≥16 即放行」是零验证 —— 任意 16 个字符即可绕过二次验证。
    // 也不能改成 verifySolanaWithdrawSignature(destinationAddress, ...)：那验的是 **目标地址** 的签名，
    // 目标地址由攻击者自选自签，对「有权动这笔钱」毫无证明力；而真正的源钱包是 Privy Mode 2
    // 服务端托管钱包（私钥在平台 authorization key 手里，用户签不出来），本请求也没有 withdrawMessage
    // 可供验签。故 walletSignature 不再计作任何因子，出金一律要求 OTP。
    if (!verifyCode) {
      return c.json({ success: false, code: 401, msg: '出金需要安全验证：请提供 verifyCode（OTP 令牌）；walletSignature 已不再作为独立的二次验证手段' }, 401);
    }
    {
      const { validateVerifyCode } = await import('./verify-routes');
      const tokenCheck = await validateVerifyCode(verifyCode, db);
      // 令牌必须属于本账户，否则攻击者可用自己账号验一次，再冒充他人 accountId 出金
      if (!tokenCheck.valid || tokenCheck.userId !== String(userId)) {
        return c.json({ success: false, code: 401, msg: '安全验证令牌无效或已过期，请重新验证' }, 401);
      }
    }

    const receiveAddress = destinationAddress;

    // 🔒 大额出金审批
    const { checkApprovalRequired, createApprovalRequest, resolveLargeThreshold } = await import('../services/withdrawalApproval');
    if (checkApprovalRequired(usdcAmount, resolveLargeThreshold(c.env as any))) {
      const draftWithdrawId = `wd_pending_${Date.now().toString(36)}`;
      const approval = await createApprovalRequest({
        withdrawId: draftWithdrawId,
        userId,
        amount: usdcAmount,
        tokenId: 'SOL_USDC',
        chainId: 'SOL',
        toAddress: receiveAddress,
        db,
      });
      return c.json({
        success: true,
        requiresApproval: true,
        approvalId: approval.approvalId,
        code: 202,
        msg: `出金金额 ${usdcAmount} USDC 超过 10,000 USDC 限额，已提交人工审批`,
      }, 202);
    }

    // 风控检查
    const riskCheck = await checkAndIncrementWithdrawLimit({ userId, amount: usdcAmount, destinationAddress: receiveAddress, db });
    if (!riskCheck.allowed) return c.json({ success: false, code: 429, msg: riskCheck.reason }, 429);

    const swapRisk = await checkAndIncrementSwapLimit({ userId, amount: usdcAmount, db, stateStore: c.env.stateStore });
    if (!swapRisk.allowed) return c.json({ success: false, code: 429, msg: swapRisk.reason }, 429);

    const slippageCheck = checkSlippage(slippageBps / 100);
    if (!slippageCheck.allowed) return c.json({ success: false, code: 400, msg: slippageCheck.reason }, 400);

    // 检查可用余额
    const available = await getAvailableBalance({ userId, tokenId: 'SOL_USDC', db });
    if (BigInt(usdcAmount) > BigInt(available)) {
      const availableUsdc = (Number(available) / 1_000_000).toFixed(2);
      const neededUsdc = (Number(usdcAmount) / 1_000_000).toFixed(2);
      return c.json({ success: false, code: 400, msg: `可用余额不足: 可用 ${availableUsdc} USDC，需要 ${neededUsdc} USDC` }, 400);
    }

    // 💵 出金最低额 + 服务费（与 /api/solana-wallet/transfer 口径一致；usdcAmount 为 6 位微单位）
    const { getMinWithdrawUsd, SERVICE_FEE_RATE } = await import('../config/payment-limits');
    const usdcMicro = BigInt(usdcAmount);
    const minWithdrawMicro = BigInt(Math.round(getMinWithdrawUsd('SOL') * 1_000_000));
    if (usdcMicro < minWithdrawMicro) {
      return c.json({ success: false, code: 400, msg: `出金金额低于最低限额 ${getMinWithdrawUsd('SOL')} USDC` }, 400);
    }
    // 服务费 0.01% 从到账额扣除：账面冻结/扣全额，仅按净额 swap，fee（USDC）留在出金热钱包
    const feeDivisor = BigInt(Math.round(1 / SERVICE_FEE_RATE)); // 0.0001 → 10000
    const feeMicro = usdcMicro / feeDivisor;
    const swapInputMicro = (usdcMicro - feeMicro).toString();
    console.log('[SwapWithdraw] Service fee:', { usdcAmount, feeMicro: feeMicro.toString(), swapInputMicro });

    // 创建出金记录
    const withdrawId = `wd_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
    await db.insert(schema.withdrawals).values({
      withdrawId,
      userId,
      walletId,
      chainId: 'SOL',
      tokenId: 'SOL_USDC',
      fromAddress: walletAddress,
      toAddress: receiveAddress,
      amount: usdcAmount,
      status: 'pending',
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();

    // 冻结余额
    const frozen = await freezeBalance({ userId, tokenId: 'SOL_USDC', amount: usdcAmount, withdrawalId: withdrawId, db });
    if (!frozen) {
      return c.json({ success: false, code: 400, msg: '余额冻结失败，可用余额不足' }, 400);
    }

    // 创建 Swap 订单
    const orderId = generateOrderId();
    const to = getTokenInfo(toToken);
    if (!to) {
      return c.json({ success: false, code: 400, msg: `不支持的目标代币: ${toToken}` }, 400);
    }
    const from = SOLANA_TOKENS['USDC']!;
    const now = Date.now();

    await db.insert(schema.swapOrders).values({
      orderId,
      userId,
      type: 'withdrawal',
      sourceChain: 'SOL',
      sourceToken: 'USDC',
      sourceAmount: usdcAmount,
      sourceAddress: walletAddress,
      destinationChain: 'SOL',
      destinationToken: toToken.toUpperCase(),
      destinationAddress: receiveAddress,
      slippage: String(slippageBps / 100),
      swapTool: 'jupiter',
      status: 'pending_signature',
      withdrawalId: withdrawId,
      createdAt: new Date(now),
      updatedAt: new Date(now),
    });

    // Ledger: 出金 Swap 开始
    await recordLedgerEvent({
      userId,
      eventType: 'withdrawal_swap_started',
      swapOrderId: orderId,
      withdrawalId: withdrawId,
      chain: 'SOL',
      token: 'USDC',
      amount: usdcAmount,
      db,
    });

    // 更新出金记录
    await db.update(schema.withdrawals)
      .set({ status: 'submitted', submittedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.withdrawals.withdrawId, withdrawId));

    // 获取 Jupiter 报价
    // asLegacyTransaction + maxAccounts：与下方 legacy 签名一致，避免 Privy preflight ALT 问题与超大交易。
    let quote: any;
    try {
      quote = await getJupiterQuote({ inputMint: from.mint, outputMint: to.mint, amount: swapInputMicro, slippageBps, asLegacyTransaction: true, maxAccounts: 20 });
    } catch (qErr: any) {
      // 解冻余额
      await unfreezeBalance({ userId, tokenId: 'SOL_USDC', amount: usdcAmount, db });
      await db.update(schema.swapOrders).set({ status: 'failed', lastError: qErr.message, updatedAt: new Date() }).where(eq(schema.swapOrders.orderId, orderId));
      await db.update(schema.withdrawals).set({ status: 'failed', updatedAt: new Date() }).where(eq(schema.withdrawals.withdrawId, withdrawId));
      return c.json({ success: false, code: 502, msg: `Swap 询价失败: ${qErr.message}` }, 502);
    }

    // 更新报价
    await db.update(schema.swapOrders)
      .set({ expectedAmount: quote.outAmount, quoteId: String(now), status: 'signed', updatedAt: new Date() })
      .where(eq(schema.swapOrders.orderId, orderId));

    // 签名并发送
    let txHash: string;
    try {
      // 派生 destinationAddress 的 ATA（与 build-tx/_jupiterQuote 逻辑一致）
      let destinationTokenAccount: string | undefined;
      if (receiveAddress !== walletAddress) {
        try {
          const ata = getAssociatedTokenAddressSync(
            new PublicKey(to.mint),
            new PublicKey(receiveAddress),
            true,
          );
          destinationTokenAccount = ata.toBase58();
          console.log('[SwapWithdraw] destinationTokenAccount:', destinationTokenAccount, '(receiveAddress:', receiveAddress, ')');
        } catch (e) {
          console.warn('[SwapWithdraw] Failed to derive ATA for destinationAddress, output stays in walletAddress:', e);
        }
      }
      const swapTxData = await getJupiterSwapTx({
        quoteResponse: quote,
        userPublicKey: walletAddress,
        asLegacyTransaction: true,
        ...(destinationTokenAccount ? { destinationTokenAccount } : {}),
      });
      txHash = await signAndSendSolanaWithPrivy({ serializedTransaction: swapTxData.swapTransaction, walletId, env: c.env });
    } catch (txErr: any) {
      await unfreezeBalance({ userId, tokenId: 'SOL_USDC', amount: usdcAmount, db });
      await db.update(schema.swapOrders).set({ status: 'failed', lastError: txErr.message, updatedAt: new Date() }).where(eq(schema.swapOrders.orderId, orderId));
      await db.update(schema.withdrawals).set({ status: 'failed', updatedAt: new Date() }).where(eq(schema.withdrawals.withdrawId, withdrawId));
      await reportChannelException({
        userId, swapOrderId: orderId, withdrawalId: withdrawId,
        ioType: 'withdrawal', channelType: 'swap',
        chain: 'SOL', token: 'USDC', amount: usdcAmount, address: receiveAddress,
        reason: 'signature_failed', detail: txErr.message, db,
      });
      return c.json({ success: false, code: 500, msg: `Swap 签名失败: ${txErr.message}` }, 500);
    }

    // 更新为已提交
    await db.update(schema.swapOrders)
      .set({ status: 'submitted', txHash, updatedAt: new Date() })
      .where(eq(schema.swapOrders.orderId, orderId));

    // 异步确认
    c.executionCtx?.waitUntil?.(
      confirmSwapWithdrawal({ orderId, userId, walletAddress, receiveAddress, txHash, toToken: toToken.toUpperCase(), usdcAmount, expectedOutputAmount: quote.outAmount, withdrawId, db, env: c.env })
    );

    return c.json({
      success: true,
      code: 200,
      msg: 'Swap 出金已提交',
      data: {
        orderId,
        withdrawId,
        fromToken: 'USDC',
        toToken: toToken.toUpperCase(),
        inputAmount: usdcAmount,
        expectedOutputAmount: quote.outAmount,
        minOutputAmount: quote.otherAmountThreshold,
        txHash,
        status: 'submitted',
        estimatedTimeSeconds: 30,
      },
    });
  } catch (error: any) {
    console.error('[SwapRoute] Withdraw error:', error);
    return c.json({ success: false, code: 500, msg: error.message || 'Swap 出金失败' }, 500);
  }
});

/**
 * GET /order/:orderId
 * 查询单个 Swap 订单状态
 */
app.get('/order/:orderId', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });

  const orderId = c.req.param('orderId');
  const orders = await db
    .select()
    .from(schema.swapOrders)
    .where(eq(schema.swapOrders.orderId, orderId))
    .limit(1);

  if (orders.length === 0) {
    return c.json({ success: false, code: 404, msg: 'Swap 订单不存在' }, 404);
  }

  // 查订单详情 = App 活跃信号，标记为热钱包
  c.executionCtx?.waitUntil(
    markWalletsHotForUser(c.env, orders[0]!.userId).catch(err =>
      console.error('[swap/order] markWalletsHotForUser failed:', err))
  );

  return c.json({ success: true, code: 200, data: orders[0] });
});

/**
 * GET /orders?userId=xxx&type=deposit|withdrawal&limit=20&offset=0
 * 查询用户 Swap 订单列表
 */
app.get('/orders', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });

  const userId = c.req.query('userId');
  const type = c.req.query('type');
  const limit = Math.min(parseInt(c.req.query('limit') ?? '20'), 100);
  const offset = parseInt(c.req.query('offset') ?? '0');

  if (!userId) return c.json({ success: false, code: 400, msg: '缺少 userId' }, 400);

  const conditions = [eq(schema.swapOrders.userId, userId)];
  if (type === 'deposit' || type === 'withdrawal') {
    conditions.push(eq(schema.swapOrders.type, type));
  }

  const orders = await db
    .select()
    .from(schema.swapOrders)
    .where(and(...conditions))
    .orderBy(desc(schema.swapOrders.createdAt))
    .limit(limit)
    .offset(offset);

  // 查订单列表 = App 活跃信号，标记为热钱包
  c.executionCtx?.waitUntil(
    markWalletsHotForUser(c.env, userId).catch(err =>
      console.error('[swap/orders] markWalletsHotForUser failed:', err))
  );

  return c.json({ success: true, code: 200, msg: 'ok', data: { data: orders, pagination: { limit, offset } } });
});

/**
 * POST /cron/process
 * Cron 轮询：检查待确认的 Swap 订单
 * 由 scheduled handler 每分钟调用
 */
app.post('/cron/process', async (c) => {
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
  const result = await processSwapOrders(db, c.env);
  return c.json({ success: true, code: 200, data: result });
});

// ==================== 内部异步确认函数 ====================

/**
 * 确认入金 Swap 结果（异步）
 */
async function confirmSwapDeposit(params: {
  orderId: string;
  userId: string;
  walletId: string;
  walletAddress: string;
  txHash: string;
  fromToken: string;
  fromAmount: string;
  expectedOutputAmount: string;
  depositId?: string;
  db: ReturnType<typeof drizzle>;
  env: Env;
}): Promise<void> {
  const { orderId, userId, txHash, fromToken, fromAmount, expectedOutputAmount, depositId, db, env } = params;

  try {
    const confirmed = await confirmSolanaTransaction(env, txHash, 40);

    if (!confirmed) {
      await db.update(schema.swapOrders)
        .set({ status: 'failed', lastError: 'Transaction confirmation timeout', updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, orderId));

      await reportChannelException({
        userId, swapOrderId: orderId, depositId,
        ioType: 'deposit', channelType: 'swap',
        chain: 'SOL', token: fromToken, amount: fromAmount,
        reason: 'timeout', detail: `Swap tx ${txHash} not confirmed`, db,
      });
      return;
    }

    // 完成订单
    const actualAmount = expectedOutputAmount;
    await db.update(schema.swapOrders)
      .set({
        status: 'completed',
        actualAmount,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.swapOrders.orderId, orderId));

    // 更新待 Swap 汇总（减少）
    const dbInstance = drizzle(env.D1_SAFEHERON_DATABASE!, { schema });
    const walletAddress = params.walletAddress;
    await updatePendingSwapSummary({ userId, walletAddress, token: fromToken, amount: fromAmount, delta: -1, db: dbInstance });

    // 入金发币 + completeDeposit 改由 deposit-monitor 在「换出的 USDC 到账」时单点处理，
    // swap 流程只负责换币，不再发 MUSD（避免与 deposit-monitor 双发）。
    // 原始入金额已在广播时写入 bridge:origin:sol:<wallet>，deposit-monitor 据此按原始额铸造并补偿滑点。
    console.log(`[SwapDeposit] ✅ Confirmed (swap only, MUSD issued by deposit-monitor on USDC arrival): orderId=${orderId} txHash=${txHash.slice(0, 16)}...`);
  } catch (err: any) {
    console.error(`[SwapDeposit] ❌ Confirm failed: orderId=${orderId}`, err);
  }
}

/**
 * 确认出金 Swap 结果（异步）
 */
async function confirmSwapWithdrawal(params: {
  orderId: string;
  userId: string;
  walletAddress: string;
  receiveAddress: string;
  txHash: string;
  toToken: string;
  usdcAmount: string;
  expectedOutputAmount: string;
  withdrawId: string;
  db: ReturnType<typeof drizzle>;
  env: Env;
}): Promise<void> {
  const { orderId, userId, txHash, toToken, usdcAmount, expectedOutputAmount, withdrawId, env } = params;
  const db = drizzle(env.D1_SAFEHERON_DATABASE!, { schema });

  try {
    const confirmed = await confirmSolanaTransaction(env, txHash, 40);

    if (!confirmed) {
      // 解冻余额
      await unfreezeBalance({ userId, tokenId: 'SOL_USDC', amount: usdcAmount, db });
      await db.update(schema.swapOrders)
        .set({ status: 'failed', lastError: 'Timeout', retryCount: sql`retry_count + 1`, updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, orderId));
      await db.update(schema.withdrawals)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(eq(schema.withdrawals.withdrawId, withdrawId));

      await reportChannelException({
        userId, swapOrderId: orderId, withdrawalId: withdrawId,
        ioType: 'withdrawal', channelType: 'swap',
        chain: 'SOL', token: toToken, amount: usdcAmount,
        reason: 'timeout', detail: `Swap tx ${txHash} not confirmed`, db,
      });
      return;
    }

    // 扣减冻结余额
    const { deductFrozenBalance: deduct } = await import('../services/ledger');
    await deduct({
      userId,
      tokenId: 'SOL_USDC',
      amount: usdcAmount,
      chainId: 'SOL',
      withdrawalId: withdrawId,
      txHash,
      db,
    });

    // 更新订单和出金记录
    await db.update(schema.swapOrders)
      .set({ status: 'completed', actualAmount: expectedOutputAmount, completedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.swapOrders.orderId, orderId));

    await db.update(schema.withdrawals)
      .set({ status: 'completed', txHash, completedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.withdrawals.withdrawId, withdrawId));

    console.log(`[SwapWithdrawal] ✅ Confirmed: orderId=${orderId} txHash=${txHash.slice(0, 16)}...`);
  } catch (err: any) {
    console.error(`[SwapWithdrawal] ❌ Confirm failed: orderId=${orderId}`, err);
  }
}

// ==================== Cron 处理函数 ====================

/**
 * 处理所有待确认的 submitted Swap 订单
 * 由 scheduled handler 调用
 */
export async function processSwapOrders(
  db: ReturnType<typeof drizzle>,
  env: Env
): Promise<{ processed: number; completed: number; failed: number }> {
  const result = { processed: 0, completed: 0, failed: 0 };

  // 查找所有 submitted 状态的订单（最多处理 30 个）
  const pending = await db
    .select()
    .from(schema.swapOrders)
    .where(eq(schema.swapOrders.status, 'submitted'))
    .orderBy(schema.swapOrders.createdAt)
    .limit(30);

  for (const order of pending) {
    result.processed++;
    if (!order.txHash) {
      await db.update(schema.swapOrders)
        .set({ status: 'failed', lastError: 'No txHash', updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, order.orderId));
      result.failed++;
      continue;
    }

    try {
      const confirmed = await confirmSolanaTransaction(env, order.txHash, 5);

      if (confirmed) {
        await db.update(schema.swapOrders)
          .set({
            status: 'completed',
            actualAmount: order.expectedAmount,
            completedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(schema.swapOrders.orderId, order.orderId));

        // 出金：扣减余额
        if (order.type === 'withdrawal' && order.withdrawalId) {
          const { deductFrozenBalance: deduct } = await import('../services/ledger');
          await deduct({
            userId: order.userId,
            tokenId: 'SOL_USDC',
            amount: order.sourceAmount,
            chainId: 'SOL',
            withdrawalId: order.withdrawalId,
            txHash: order.txHash,
            db,
          });
          await db.update(schema.withdrawals)
            .set({ status: 'completed', txHash: order.txHash, completedAt: new Date(), updatedAt: new Date() })
            .where(eq(schema.withdrawals.withdrawId, order.withdrawalId));
        }

        // 入金：完成入金
        // 入金发币 + completeDeposit 改由 deposit-monitor 在「换出的 USDC 到账」时单点处理。
        // swap 流程只负责换币；原始入金额已在广播时写入 bridge:origin:sol:<wallet>，
        // deposit-monitor 据此按原始额铸造 MUSD 并补偿滑点。此处不再发币，避免双发。
        if (order.type === 'deposit' && order.depositId) {
          console.log(`[SyncSwapDeposit] ✅ Swap completed (MUSD issued by deposit-monitor on USDC arrival): orderId=${order.orderId}`);
        }

        result.completed++;
      } else {
        // 超时检查
        const createdAt = order.createdAt ? new Date(Number(order.createdAt)).getTime() : 0;
        const ageMinutes = (Date.now() - createdAt) / 60000;
        const retryCount = order.retryCount ?? 0;

        if (ageMinutes > 10 || retryCount >= 10) {
          // 超时：标记失败
          await db.update(schema.swapOrders)
            .set({ status: 'failed', lastError: 'Confirmation timeout', updatedAt: new Date() })
            .where(eq(schema.swapOrders.orderId, order.orderId));

          if (order.type === 'withdrawal' && order.withdrawalId) {
            // 解冻余额
            await unfreezeBalance({ userId: order.userId, tokenId: 'SOL_USDC', amount: order.sourceAmount, db });
            await db.update(schema.withdrawals)
              .set({ status: 'failed', updatedAt: new Date() })
              .where(eq(schema.withdrawals.withdrawId, order.withdrawalId));
          }

          await reportChannelException({
            userId: order.userId, swapOrderId: order.orderId,
            depositId: order.depositId ?? undefined, withdrawalId: order.withdrawalId ?? undefined,
            ioType: order.type as any, channelType: 'swap',
            chain: order.sourceChain, token: order.sourceToken, amount: order.sourceAmount,
            reason: 'timeout', detail: `Age: ${ageMinutes.toFixed(1)}min, retry: ${retryCount}`, db,
          });

          result.failed++;
        } else {
          // 继续等待，增加重试次数
          await db.update(schema.swapOrders)
            .set({ retryCount: retryCount + 1, updatedAt: new Date() })
            .where(eq(schema.swapOrders.orderId, order.orderId));
        }
      }
    } catch (err: any) {
      console.error(`[SwapCron] Error processing ${order.orderId}:`, err);
      await db.update(schema.swapOrders)
        .set({ lastError: err.message, retryCount: sql`retry_count + 1`, updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, order.orderId));
    }
  }

  return result;
}

// ==================== 辅助函数 ====================

async function unfreezeBalance(params: {
  userId: string;
  tokenId: string;
  amount: string;
  db: ReturnType<typeof drizzle>;
}): Promise<void> {
  const { userId, tokenId, amount, db } = params;
  const existing = await db
    .select()
    .from(schema.userBalances)
    .where(and(eq(schema.userBalances.userId, userId), eq(schema.userBalances.tokenId, tokenId)))
    .limit(1);
  if (existing.length === 0) return;

  const currentFrozen = BigInt(existing[0]!.frozenBalance);
  const toRelease = BigInt(amount);
  const newFrozen = currentFrozen >= toRelease ? (currentFrozen - toRelease).toString() : '0';

  await db.update(schema.userBalances)
    .set({ frozenBalance: newFrozen, lastUpdated: new Date() })
    .where(and(eq(schema.userBalances.userId, userId), eq(schema.userBalances.tokenId, tokenId)));
}

async function updatePendingSwapSummary(params: {
  userId: string;
  walletAddress: string;
  token: string;
  amount: string;
  delta: 1 | -1;
  db: ReturnType<typeof drizzle>;
}): Promise<void> {
  const { userId, walletAddress, token, amount, delta, db } = params;

  try {
    const existing = await db
      .select()
      .from(schema.pendingSwapSummary)
      .where(
        and(
          eq(schema.pendingSwapSummary.userId, userId),
          eq(schema.pendingSwapSummary.token, token),
          eq(schema.pendingSwapSummary.address, walletAddress)
        )
      )
      .limit(1);

    const now = new Date();
    if (existing.length === 0) {
      if (delta > 0) {
        await db.insert(schema.pendingSwapSummary).values({
          userId, chain: 'SOL', token, address: walletAddress,
          pendingAmount: amount, pendingCount: 1, lastUpdated: now,
        }).onConflictDoNothing();
      }
    } else {
      const current = existing[0]!;
      const newAmount = (BigInt(current.pendingAmount) + BigInt(amount) * BigInt(delta)).toString();
      const newCount = Math.max(0, (current.pendingCount ?? 0) + delta);
      await db.update(schema.pendingSwapSummary)
        .set({ pendingAmount: newAmount.startsWith('-') ? '0' : newAmount, pendingCount: newCount, lastUpdated: now })
        .where(
          and(
            eq(schema.pendingSwapSummary.userId, userId),
            eq(schema.pendingSwapSummary.token, token),
            eq(schema.pendingSwapSummary.address, walletAddress)
          )
        );
    }
  } catch (err: any) {
    console.error('[SwapRoute] updatePendingSwapSummary error:', err);
  }
}

// ================================================================
// CRON: Auto-swap Solana non-USDC deposits → USDC
// ================================================================
/**
 * processDepositAutoSwaps
 *
 * Called every minute by the every-1-min cron trigger.
 * Finds completed Solana non-USDC deposits that have no active swap
 * order yet, then gets a Jupiter quote, signs with the Privy server
 * wallet, and submits the swap.
 *
 * The subsequent `processSwapOrders` call (same cron tick) polls
 * submitted orders and calls ledger.completeDeposit once confirmed.
 */
export async function processDepositAutoSwaps(
  db: ReturnType<typeof drizzle>,
  env: Env,
): Promise<{ scanned: number; submitted: number; skipped: number; failed: number }> {
  const result = { scanned: 0, submitted: 0, skipped: 0, failed: 0 };

  try {
    // 1. 兜底重试：deposit-monitor 的 inline swap 触发若失败，swapOrder 会卡在 pending_signature/signed
    //    或被标 failed。swapOrder 才是「需要 swap」的持久真相（Solana 非USDC 中间态不再写 deposits 表，
    //    故不能再扫 deposits）。这里把卡住/失败的订单重新驱动一次（重新报价 + 广播）。
    //    仅重试：type=deposit、状态∈{pending_signature,signed,failed}、retryCount<3、创建于 3 分钟前~24h 内
    //    （3 分钟下限避开正在处理中的 inline swap，防止重复广播）。
    const stuckOrders = await db
      .select()
      .from(schema.swapOrders)
      .where(
        and(
          eq(schema.swapOrders.type, 'deposit'),
          inArray(schema.swapOrders.status, ['pending_signature', 'signed', 'failed']),
        ),
      )
      .orderBy(schema.swapOrders.createdAt)
      .limit(50);

    const nowTs = Date.now();
    const candidates = stuckOrders.filter((o) => {
      const age = o.createdAt ? nowTs - new Date(o.createdAt).getTime() : 0;
      return (o.retryCount ?? 0) < 3 && age > 3 * 60_000 && age < 24 * 60 * 60_000;
    });

    if (!candidates.length) return result;
    result.scanned = candidates.length;

    // 2. 排除同钱包+同币已有「在途/已完成」订单的（已有一次成功尝试，勿重复触发）
    const liveSiblings = await db
      .select({ sourceAddress: schema.swapOrders.sourceAddress, sourceToken: schema.swapOrders.sourceToken })
      .from(schema.swapOrders)
      .where(and(
        eq(schema.swapOrders.type, 'deposit'),
        inArray(schema.swapOrders.status, ['submitted', 'completed']),
      ));
    const liveSet = new Set(liveSiblings.map((s) => `${s.sourceAddress}|${s.sourceToken}`));

    // 3. 逐单重试（复用现有 swapOrder，不新建）
    for (const order of candidates) {
      const fromTokenSymbol = order.sourceToken;
      const walletAddress = order.sourceAddress;
      if (!walletAddress) { result.skipped++; continue; }
      if (liveSet.has(`${walletAddress}|${fromTokenSymbol}`)) { result.skipped++; continue; }

      const fromTokenInfo = getTokenInfo(fromTokenSymbol);
      if (!fromTokenInfo || fromTokenSymbol === 'USDC') { result.skipped++; continue; }

      // walletId 不在 swapOrders 中，从 userDepositAddresses 反查（SOL active 子地址）
      const wrow = await db
        .select({ walletId: schema.userDepositAddresses.walletId })
        .from(schema.userDepositAddresses)
        .where(and(
          eq(schema.userDepositAddresses.address, walletAddress),
          eq(schema.userDepositAddresses.chainId, 'SOL'),
        ))
        .limit(1);
      const walletId = wrow[0]?.walletId;
      if (!walletId) {
        console.warn(`[DepositAutoSwap:retry] no walletId for ${walletAddress.slice(0, 8)}..., skip orderId=${order.orderId}`);
        result.skipped++;
        continue;
      }

      const orderId = order.orderId;
      const now = Date.now();
      const USDC = SOLANA_TOKENS['USDC']!;
      const fromAmount = order.sourceAmount;
      const userId = order.userId;
      const depositId = order.depositId ?? undefined;

      // 增重试计数并回到 pending_signature（下方 4b/4c/4d 会推进状态）
      await db.update(schema.swapOrders)
        .set({ retryCount: (order.retryCount ?? 0) + 1, status: 'pending_signature', lastError: null, updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, orderId));

      console.log(`[DepositAutoSwap:retry] re-attempt orderId=${orderId} ${fromAmount} ${fromTokenSymbol} wallet=${walletAddress.slice(0, 8)}... retry=${(order.retryCount ?? 0) + 1}`);

      // 4b. LiFi quote (returns serialized tx in one call)
      let lifiResult: Awaited<ReturnType<typeof getLiFiDepositQuote>>;
      try {
        lifiResult = await getLiFiDepositQuote({
          fromMint: fromTokenInfo.mint,
          toMint: USDC.mint,
          fromAmount,
          fromAddress: walletAddress,
          slippageBps: 50,
          integrator: getLiFiIntegrator(env),
        });
        await db.update(schema.swapOrders)
          .set({
            expectedAmount: lifiResult.toAmount,
            quoteId: String(now),
            swapTool: lifiResult.tool,
            status: 'signed',
            updatedAt: new Date(),
          })
          .where(eq(schema.swapOrders.orderId, orderId));
      } catch (qErr: any) {
        console.error(`[DepositAutoSwap] LiFi quote failed for ${orderId}:`, qErr);
        await db.update(schema.swapOrders)
          .set({ status: 'failed', lastError: `LiFi quote: ${qErr.message}`, updatedAt: new Date() })
          .where(eq(schema.swapOrders.orderId, orderId));
        await reportChannelException({
          userId, swapOrderId: orderId, depositId,
          ioType: 'deposit', channelType: 'swap',
          chain: 'SOL', token: fromTokenSymbol, amount: fromAmount, address: walletAddress,
          reason: 'swap_not_arrived', detail: `LiFi quote failed (auto-swap): ${qErr.message}`, db,
        });
        result.failed++;
        continue;
      }

      // 4c. Sign + send the LiFi-provided serialized transaction via Privy server wallet
      let txHash: string;
      try {
        txHash = await signAndSendSolanaWithPrivy({
          serializedTransaction: lifiResult.serializedTx,
          walletId,
          env,
        });
      } catch (txErr: any) {
        console.error(`[DepositAutoSwap] Sign/send failed for ${orderId}:`, txErr);
        await db.update(schema.swapOrders)
          .set({ status: 'failed', lastError: txErr.message, updatedAt: new Date() })
          .where(eq(schema.swapOrders.orderId, orderId));
        await reportChannelException({
          userId, swapOrderId: orderId, depositId,
          ioType: 'deposit', channelType: 'swap',
          chain: 'SOL', token: fromTokenSymbol, amount: fromAmount, address: walletAddress,
          reason: 'signature_failed', detail: `Auto-swap sign failed: ${txErr.message}`, db,
        });
        result.failed++;
        continue;
      }

      // 4d. Mark submitted — processSwapOrders() will confirm on next tick(s)
      await db.update(schema.swapOrders)
        .set({ status: 'submitted', txHash, updatedAt: new Date() })
        .where(eq(schema.swapOrders.orderId, orderId));

      // 🔑 记录原始入金额，供 deposit-monitor 在「换出的 USDC 到账」时按原始额铸造 MUSD（补偿 Swap 滑点）。
      try {
        await env.stateStore?.put(
          `bridge:origin:sol:${walletAddress}`,
          JSON.stringify({ amount: fromAmount, chain: 'SOL', token: fromTokenSymbol }),
          { expirationTtl: 7200 },
        );
      } catch { /* KV 不可用不阻断 */ }

      console.log(`[DepositAutoSwap] ✅ Submitted orderId=${orderId} txHash=${txHash.slice(0, 16)}...`);
      result.submitted++;
    }
  } catch (err: any) {
    console.error('[DepositAutoSwap] Fatal error:', err);
  }

  return result;
}

export default app;
