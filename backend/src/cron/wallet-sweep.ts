/**
 * Wallet Sweep Cron Job
 *
 * 定时将所有用户 Privy 钱包余额归集到 LB/LD 地址：
 *   - Solana USDC      → LB_LD_SOL_ADDRESS（Solana）
 *   - ETH/BNB 原生币   → LB_LD_EVM_ADDRESS（EVM）
 *   - TRX 原生币       → LB_LD_TRON_ADDRESS（TRON）
 *
 * 数据来源：D1 user_deposit_addresses 表（避免 Privy API 全量分页）
 * 批次控制：每次 cron 最多处理 SWEEP_BATCH 个钱包，KV 记录游标，下次接续
 * 防重：每个钱包 24h 内只扫一次（KV key: sweep:done:{walletId}）
 */

import { PrivyClient } from '@privy-io/node';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, inArray } from 'drizzle-orm';
import type { Env } from '../index';
import { userDepositAddresses } from '../database/privy-schema';
import { checkWalletDeposits } from '../routes/deposit-monitor';
import { consolidateUsdt, consolidateUsdc } from '../services/deposit-issuance';
import { isPrivySponsorEnabled, isSafeToFallback } from '../services/privy-sponsor';
import { normalizePrivyBroadcastIdentity, type PrivyEvmBroadcastResult } from '../services/privy-transaction-tracking';

// ── 策略驱动归集：每钱包结果回收（sink）+ 选择条件 ───────────────────────────
//
// 设计：以下三个 sweep 函数全部「向后兼容」—— 不传 opts 时行为与改造前逐字节一致。
// 传 opts 时进入策略驱动模式（唯一调用方，2026-07-07 起 collection-executor 的
// 兜底分支也统一走 executeCollection→opts 传参，不再有裸调不传 opts 的旁路）：
//   - token        只归集指定币种
//   - minAmountMicro 触发阈值（余额 < 此值跳过）；不传用各链默认最小值
//   - maxWallets   单次最多处理多少钱包
//   - sink         每处理一个钱包回调一条记录（执行器据此写 collection_transactions）
export interface SweepRecord {
  chainId:     string;
  token:       string;
  userId?:     string;
  fromAddress: string;
  toWallet:    string;
  amountMicro: string;             // 6 位微单位字符串
  txHash:      string | null;
  providerTxId?: string | null;
  userOperationHash?: string | null;
  gasFee:      string | null;
  gasProvider?: 'privy-gas-sponsorship' | 'catfee' | 'tronsave' | 'unknown';
  errCode?: string;
  errMsg?: string;
  // on_chain_confirming = 已广播、回执未落。⚠️ sweep 内不做回执轮询——广播后必须立刻 sink
  // 落库（两段式），回执由 collection-receipt-reconciler 异步推进。实测：ETH 归集在
  // trade-solana 触发的 HTTP tick 上跑，回执轮询 6~36s 期间 Java 客户端超时断开 → Workers
  // 取消执行 → 广播成功但账全丢。
  status:      'confirmed' | 'confirmation_failed' | 'on_chain_confirming';
}
export interface SweepGasRecord {
  chainId: string;
  txHash: string | null;
  txType: 'activation';
  token: string;
  gasCurrency: string;
  gasAmount: string | null;
  provider: string;
  accountKey: string;
  accountName: string;
  fromAddress: string | null;
  toWallet: string;
  status: 'packing_success' | 'on_chain_confirming';
}
export interface SweepOpts {
  token?:            string;
  // 限定只处理这条 EVM 子链（'ETH' | 'BSC_BNB'）。sweepEvmTokens/sweepEvmNative 内部会
  // 同时持有 ETH+BSC 两条链的配置，不传时会两条都扫——若调用方（executeCollection）本身
  // 是按单链建的任务，另一条链扫出来的记录会被 sink() 的 chainId 过滤器静默丢弃（广播已
  // 上链但两边任务都不会建账）。sweepForChain 现在总是显式传入，关掉这个串链风险。
  chainId?:          string;
  minAmountMicro?:   bigint;
  // 单地址超过此余额时立即归集，绕过 minAmountMicro；仅自动策略传入。
  immediateStorageAmountMicro?: bigint;
  maxWallets?:       number;
  addresses?:        string[];        // 仅归集这些地址（手动归集勾选行）；不传=全量
  excludeAddresses?: Set<string>;     // 失败熔断名单：跳过这些地址（自动路径专用，手动归集不传）
  // sink 可返回 Promise（executeCollection 的写库 sink），调用处必须 await——保证记录
  // 先于任何后续 await 持久化，截断最多丢"最后一笔的回执"，不丢记录本身。
  sink?:             (r: SweepRecord) => void | Promise<void>;
  // 归集前置资金动作（目前为 TRON 地址激活）单独写 Gas 明细；不能混进稳定币归集明细。
  gasSink?:          (r: SweepGasRecord) => void | Promise<void>;
}

// ── 配置 ────────────────────────────────────────────────────────────────────

const SWEEP_BATCH      = 30;    // 每次 cron 最多处理多少个钱包

// Solana token mints
const SOL_USDC_MINT    = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_USDT_MINT    = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

// 最小归集阈值（低于此值跳过，避免 gas 超过转出额）
const MIN_SOL_TOKEN    = 0.01;   // 0.01 USDC/USDT（SPL，6 位小数）
const MIN_ETH_WEI      = BigInt('300000000000000');  // 0.0003 ETH
const MIN_BNB_WEI      = BigInt('500000000000000');  // 0.0005 BNB
const MIN_TRX_SUN      = 18_000_000; // 18 TRX（15 energy + 2 带宽 + 1 余量）
const TRX_FEE_SUN      = 15_000_000; // 15 TRX 预留（覆盖 TRC-20 energy 费用）
const MIN_TRC20_USDT   = 1_000_000n; // 1 USDT TRC-20（6 位小数）

// TRON 归集目标地址白名单（应用层防护，防止 env 配置错误或注入攻击）
const TRON_ALLOWED_DESTINATIONS = new Set([
  'TFvw1sQhCMHvEsj5SvRijsTLj52xM1GgQ9', // LB_LD_TRON_ADDRESS（新工作空间 Mullet Collection TRON）
  'TUUtxxse8DBHCyffor9X5cDZTQurH3AwPg', // 旧 LB/LD 协议金库（过渡期保留，旧尾款归集用）
]);

// EVM gas 参数
const ETH_GAS_LIMIT    = 21_000;
const ERC20_GAS_LIMIT  = 80_000;   // ERC-20 transfer gas 上限
const ETH_MIN_GAS      = 2_000_000_000;   // 2 gwei ETH
const BSC_MIN_GAS      = 3_000_000_000;   // 3 gwei BSC

// ── D1 分页查询（避免 .limit(10000) 硬截断） ─────────────────────────────────
//
// 活跃地址数一旦超过单次查询上限就会被静默截断且无告警。用 orderBy(address) +
// offset 分页取代单次 limit，保证数据量再大也不漏，量小时（当前几百条）行为不变。
const WALLET_PAGE_SIZE = 5000;

async function fetchAllActiveWallets(
  db: ReturnType<typeof drizzle>,
  chainId: string
): Promise<Array<{ walletId: string; address: string; userId: string }>> {
  const all: Array<{ walletId: string; address: string; userId: string }> = [];
  let offset = 0;

  while (true) {
    // BSC/BNB shares the EVM wallet address registered under ETH in D1.
    const registrationChain = ['BSC', 'BSC_BNB', 'BNB'].includes(chainId.toUpperCase()) ? 'ETH' : chainId;
    const page = await db.select({
      walletId: userDepositAddresses.walletId,
      address: userDepositAddresses.address,
      userId: userDepositAddresses.userId,
    })
      .from(userDepositAddresses)
      .where(and(eq(userDepositAddresses.chainId, registrationChain), eq(userDepositAddresses.status, 'active')))
      .groupBy(userDepositAddresses.address)
      .orderBy(userDepositAddresses.address)
      .limit(WALLET_PAGE_SIZE)
      .offset(offset);

    all.push(...page);
    if (page.length < WALLET_PAGE_SIZE) break;
    offset += WALLET_PAGE_SIZE;
  }

  return all;
}

// ── Privy 工具函数 ────────────────────────────────────────────────────────────

function getPrivyClient(env: Env): PrivyClient {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

// Privy 签名广播 / ethers 确认等待都是裸 await，SDK 内部无超时——一旦悬挂，await 永远不返回，
// 整条 sweep 链路（含 executeCollection 收尾更新 collection_tasks.status）跟着卡死，任务永久
// fundEvmGas 的 tx.wait() 悬挂，转账其实已上链，代码却永远没等到确认回调。超时后与真实错误
// 同等对待（不知道是否已广播/已上链，不能当成"确认失败"就重发，由调用方各自的安全语义处理）。
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function getAuthContext(env: Env) {
  const key = env.SESSION_SIGNER_PRIVATE_KEY || '';
  return {
    authorization_private_keys: [
      key.startsWith('wallet-auth:') ? key.substring('wallet-auth:'.length) : key,
    ],
  };
}

// ── RPC 工具函数 ──────────────────────────────────────────────────────────────

// EVM 归集改批量并发广播后（CONCURRENCY=5），去掉了原来逐钱包串行时天然形成的 1s 请求间隔，
// 一个批次可能同时打出 ~20 个 Ankr 请求；Ankr 限流(429) 下这里原来会直接抛错，被外层 try/catch
// 误判成"广播失败"而跳过整个钱包（其实什么都没发生）。429 短退避重试 2 次，其他错误不重试
// （避免把真实的链上/参数错误也拖慢）。
async function rpcPost(url: string, method: string, params: any[]): Promise<any> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (resp.status === 429 && attempt < 3) {
      await new Promise((res) => setTimeout(res, 250 * attempt));
      continue;
    }
    const data = await resp.json() as any;
    if (data.error) throw new Error(`RPC ${method} error: ${JSON.stringify(data.error)}`);
    return data.result;
  }
}

async function getEvmBalanceWei(rpcUrl: string, address: string): Promise<bigint> {
  const hex = await rpcPost(rpcUrl, 'eth_getBalance', [address, 'latest']);
  return BigInt(hex);
}

async function getEvmGasPriceWei(rpcUrl: string): Promise<bigint> {
  const hex = await rpcPost(rpcUrl, 'eth_gasPrice', []);
  return BigInt(hex);
}

// 回执确认/实付手续费查询已移到 cron/collection-receipt-reconciler.ts：sweep 内只负责
// 广播+落 confirming 记录，绝不在广播后做任何长等待（截断丢账的根源）。

/**
 * 归集前置对账闸：入金检测游标必须已追平链头，才允许扫走该地址的余额。
 *
 * checkWalletDeposits 内部把扫描 RPC 错误按币种 catch 吞掉，
 * 对外返回空数组——sweep 无法区分"确实没有新入金"和"检测刚才失败了"。
 * 入金后 4 分钟，sweep 的前置检测恰好 RPC 抖动返回空、游标冻结在入金块之前，sweep 照扫 →
 * 币进金库但入金单/MUSD 全无此单；扫完余额归零，地址不再被任何路径扫描，游标永久冻结。
 * 游标滞后 = 最近一次检测没有成功推进 = 链上余额里可能藏着"已到账未上账"的入金，扫走即吞单。
 */
async function depositCursorFresh(
  env: Env,
  chain: 'tron' | 'ethereum' | 'bsc',
  symbol: string,
  address: string,
  latestBlock: number | null,
  maxLagBlocks: number,
): Promise<boolean> {
  if (latestBlock == null) return false; // 连链头都拿不到，保守不扫
  const raw = await env.stateStore?.get(`deposit:sigcursor:${chain}:${symbol}:${address}`);
  const cursor = raw ? parseInt(raw, 10) : 0;
  return cursor > 0 && latestBlock - cursor <= maxLagBlocks;
}

/**
 * 归集广播前置锁：防止同一 (链,币种,地址) 在并发触发（原生每 5 分钟 cron 与 trade-solana
 * 每 ~5s 打 fast-tasks）重叠时被重复扫、背靠背广播两笔转账。实测 ETH USDC 撞过一次：
 * 第一笔成功清零余额，第二笔因此在链上 revert——归集记录卡在"确认失败"，但钱其实已经
 * 真实归集成功，账本完全看不出来。80ms grace period 检测并发写入者，非强一致但足以
 * 覆盖 cron/fast-tasks 这种秒级重叠窗口。
 */
async function acquireSweepBroadcastLock(env: Env, key: string, ttlSec = 90): Promise<boolean> {
  const lockKey = `sweep:broadcast:lock:${key}`;
  const existing = await env.stateStore?.get(lockKey);
  if (existing) return false;
  const lockId = crypto.randomUUID();
  await env.stateStore?.put(lockKey, lockId, { expirationTtl: ttlSec });
  await new Promise(r => setTimeout(r, 80));
  return (await env.stateStore?.get(lockKey)) === lockId;
}

/**
 * 只读探测某 (chainId,token,address) 当前是否有未过期的广播锁——不获取/不修改锁状态，
 * 供手动归集在建任务前先探一遍：命中就直接告诉调用方"正被占用，请稍后重试"，
 * 不建一个注定 0 归集的任务行。
 * key 格式须与 acquireSweepBroadcastLock 调用处完全一致（见 manualCollectLockKey）。
 */
export async function isSweepBroadcastLocked(env: Env, key: string): Promise<boolean> {
  return !!(await env.stateStore?.get(`sweep:broadcast:lock:${key}`));
}

async function getTrxBalanceSun(ankrKey: string, address: string): Promise<number> {
  const resp = await fetch(`https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/getaccount`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, visible: true }),
  });
  const data = await resp.json() as any;
  return parseInt(data?.balance ?? '0') || 0;
}

// ── Solana USDC 归集 ──────────────────────────────────────────────────────────

/**
 * 直接用 walletId + walletAddress（来自 D1）构建并广播 SPL USDC 转账。
 * 绕过 sweepUsdcToLbLd 的 KV 查找（KV key 依赖 tradeAccountId，可能与 userId 不一致）。
 * 使用 faucet 作为 fee payer，Privy 仅签名 transfer authority。
 */
async function sendSolanaTokenTransfer(
  env: Env,
  walletId: string,
  walletAddress: string,
  amountMicro: bigint,
  toAddress: string,
  rpcUrl: string,
  mintAddress: string,
): Promise<string> {
  const { PublicKey, Transaction } = await import('@solana/web3.js');
  const { Keypair }                = await import('@solana/web3.js');
  const {
    getAssociatedTokenAddressSync,
    createTransferInstruction,
    createAssociatedTokenAccountInstruction,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  } = await import('@solana/spl-token');
  const bs58 = (await import('bs58')).default;

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured');
  }
  const faucet = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const walletPk = new PublicKey(walletAddress);
  const toPk     = new PublicKey(toAddress);
  const mintPk   = new PublicKey(mintAddress);

  const sourceATA = getAssociatedTokenAddressSync(mintPk, walletPk);
  const destATA   = getAssociatedTokenAddressSync(mintPk, toPk);

  // ATA 存在检查
  const destAtaResp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [destATA.toBase58(), { encoding: 'base64' }] }),
  });
  const destAtaData = await destAtaResp.json() as any;

  const needCreateAta = destAtaData?.result?.value === null;

  const privy = getPrivyClient(env);
  const auth  = getAuthContext(env);

  // 重试 3 次：每次取新的 finalized blockhash（各节点均已知，规避 preflight 节点滞后导致的 BlockhashNotFound）
  // → 重新构建+签名 → skipPreflight 广播（跳过会因节点滞后误报 BlockhashNotFound 的 preflight 模拟）。
  // 归集幂等：若某笔实际未落账，余额仍在，下一轮 */5 会重新扫到并再次归集，故 skipPreflight 安全。
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const bhResp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'getLatestBlockhash', params: [{ commitment: 'finalized' }] }),
    });
    const bhData = await bhResp.json() as any;
    const recentBlockhash = bhData?.result?.value?.blockhash;
    if (!recentBlockhash) {
      lastErr = `blockhash fetch failed: ${JSON.stringify(bhData)}`;
      await new Promise(r => setTimeout(r, 400));
      continue;
    }

    const tx = new Transaction();
    tx.feePayer = faucet.publicKey;
    tx.recentBlockhash = recentBlockhash;
    if (needCreateAta) {
      tx.add(createAssociatedTokenAccountInstruction(
        faucet.publicKey, destATA, toPk, mintPk,
        TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
      ));
    }
    tx.add(createTransferInstruction(sourceATA, destATA, walletPk, amountMicro));

    // Privy 签名（用户子地址）+ faucet 付费签名
    const signResult = await withTimeout(
      privy.wallets().solana().signTransaction(walletId, {
        transaction: tx.serialize({ requireAllSignatures: false }).toString('base64'),
        authorization_context: auth,
      }),
      15_000, `Privy solana signTransaction ${walletAddress}`,
    );
    const signedTx = Transaction.from(Buffer.from(signResult.signed_transaction, 'base64'));
    signedTx.partialSign(faucet);

    const bcastResp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'sendTransaction',
        params: [signedTx.serialize().toString('base64'), { encoding: 'base64', skipPreflight: true, maxRetries: 3 }],
      }),
    });
    const bcastData = await bcastResp.json() as any;
    if (!bcastData.error) return bcastData.result as string;
    lastErr = JSON.stringify(bcastData.error);
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`Solana broadcast failed after 3 attempts: ${lastErr}`);
}

export async function sweepSolanaTokens(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number; lockSkipped: number }> {
  // V2.0 §4.2：归集目标优先解析 USDC 冷钱包，未配置则回落 LB/LD（待 6 钱包就绪后自动切换）
  let lbAddress = env.LB_LD_SOL_ADDRESS;
  try {
    const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
    const cold = await getPlatformWallet(env, PlatformWalletType.SOL_COLLECT);
    if (cold?.address) lbAddress = cold.address;
  } catch { /* 解析失败回落 LB/LD */ }
  if (!lbAddress) {
    console.warn('[WalletSweep:SOL] 既无 sol_collect 也无 LB_LD_SOL_ADDRESS，skipping');
    return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  }

  const rpcUrl = `https://rpc.ankr.com/solana/${(env as any).ANKR_API_KEY ?? ''}`;
  const db = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };

  // 全量高效扫描：每轮扫「所有」活跃 SOL 地址，一轮内完成全部归集。
  // 关键提效——不再每地址单独发 2 次 RPC，而是本地推导各 (地址×USDC/USDT) 的 ATA，
  // 再用 getMultipleAccounts 一次查 100 个账户余额：余额查询从 2N 次降到 ⌈2N/100⌉ 次。
  // 随后只对「有余额」的地址并行归集（绝大多数空地址零归集开销）。
  // 手动归集（opts.addresses）：按地址直查、**不过滤 status**——地址轮换后的旧地址
  // （status='invalid'）仍可能收到用户入金（实测 4 个失效地址上躺了 60+ U），
  // 自动扫描不含它们，管理员点名勾选时必须能扫；自动路径仍只扫 active。
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;
  let wallets = addrSet
    ? await db.select({
        walletId: userDepositAddresses.walletId,
        address: userDepositAddresses.address,
        userId: userDepositAddresses.userId,
      }).from(userDepositAddresses)
        .where(and(eq(userDepositAddresses.chainId, 'SOL'), inArray(userDepositAddresses.address, [...addrSet])))
        .groupBy(userDepositAddresses.address)
        .all()
    : await fetchAllActiveWallets(db, 'SOL');
  if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));

  const destAddress = lbAddress; // 已确认非空
  let SOL_TOKENS = [
    { mint: SOL_USDC_MINT, symbol: 'USDC' },
    { mint: SOL_USDT_MINT, symbol: 'USDT' },
  ];
  // 策略驱动：仅归集指定币种
  if (opts?.token) SOL_TOKENS = SOL_TOKENS.filter(t => t.symbol === opts.token);
  // 触发阈值（micro → token 单位）；不传用默认 MIN_SOL_TOKEN
  const minToken = opts?.minAmountMicro != null ? Number(opts.minAmountMicro) / 1_000_000 : MIN_SOL_TOKEN;
  if (!wallets.length || !SOL_TOKENS.length) return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };

  const { PublicKey } = await import('@solana/web3.js');
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');

  // 1) 本地推导所有 (钱包 × 代币) 的 ATA（纯计算，零 RPC）
  type SweepEntry = { walletId: string; address: string; userId: string; symbol: string; mint: string; ata: string };
  const entries: SweepEntry[] = [];
  for (const w of wallets) {
    if (w.address === destAddress) continue;
    for (const token of SOL_TOKENS) {
      try {
        const ata = getAssociatedTokenAddressSync(new PublicKey(token.mint), new PublicKey(w.address));
        entries.push({ walletId: w.walletId, address: w.address, userId: w.userId, symbol: token.symbol, mint: token.mint, ata: ata.toBase58() });
      } catch { /* 非法/off-curve 地址跳过 */ }
    }
  }

  // 2) getMultipleAccounts 批量查余额（每次最多 100 个账户）
  const balanceByAta = new Map<string, number>();
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    try {
      const resp = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts',
          params: [chunk.map(e => e.ata), { encoding: 'jsonParsed' }],
        }),
      });
      const data = await resp.json() as any;
      const vals = data?.result?.value ?? [];
      chunk.forEach((e, idx) => {
        const amt = vals[idx]?.data?.parsed?.info?.tokenAmount?.amount;
        if (amt) balanceByAta.set(e.ata, parseInt(amt) / 1_000_000);
      });
    } catch (e: any) {
      console.error(`[WalletSweep:SOL] getMultipleAccounts chunk@${i} error=${e.message}`, e);
    }
  }

  // 3) 只对有余额的地址走「入账管线」而非盲转。
  //
  // ⚠️ § deposit-pipeline-pitfalls：旧实现直接 sendSolanaTokenTransfer 把 USDC 扫进金库，
  // 与 deposit-monitor 的入账检测无协调。检测只扫「hot」地址（deposit:hot: TTL 仅 1h），而归集扫「全部」
  // 活跃地址 —— 当桥接到账晚于 hot TTL 过期、或检测尚未轮询时，归集会抢先把币扫走 → 用户拿不到 MUSD、
  // 业务不上账，但币已进池（静默吞单）。
  //
  // 现改为：对有余额地址直接调 checkWalletDeposits（绕过 hot 门），由它「先发 MUSD 再归集」（consolidateUsdc
  // 把币转入同一金库地址）。幂等由 musd:mint:dedup / consol:done KV key 保证；归集失败则币留在用户地址
  //（安全，下轮重试），绝不会出现「未入账先扫走」。
  // ⚠️ balance>0 是硬条件，不能只靠 >=minToken：手动归集传 minAmountMicro=0n 时 0>=0 恒真，
  // 会把已经被并发/更早一轮归集清零的钱包也当"待归集"选进来，白白广播一笔 0 转账
  // 钱早被扫走，manualCollect 还在传 0 转账，回执超时又记成失败。
  //
  // ⚠️ 入账检测（checkWalletDeposits，真正发 MUSD 的那一步）不能再用 minToken 卡门槛：
  // minToken=策略的 trigger_amount，本意是"这点钱够不够归集划算"，跟"够不够发 MUSD"是两件
  // 完全不同的事。之前两者共用同一个 filter，导致余额低于 trigger_amount、又赶上地址"冷"下来
  // （deposit:hot 过期、快速扫描跳过）的存款，会同时漏过快速检测和这里的兜底检测——两道本该
  // 互补的安全网叠在同一个缝隙上，真实发生过存款卡死不上账（实测 1.536 USDC 冻结数小时）。
  // 现在检测面放开到 balance>0（发 MUSD 无门槛），minToken 只用来决定下面「要不要真的广播归集」。
  let funded = entries.filter(e => (balanceByAta.get(e.ata) ?? 0) > 0);
  // 策略驱动：单次最多处理 maxWallets 个钱包（按余额降序，先归集大额）
  if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
    funded = funded
      .sort((a, b) => (balanceByAta.get(b.ata) ?? 0) - (balanceByAta.get(a.ata) ?? 0))
      .slice(0, opts.maxWallets);
  }
  let swept = 0, failed = 0;
  let skipped = entries.length - funded.length;
  // 有余额但被并发锁弹开的次数——跟"余额本来就是 0"是完全不同的原因，单独计数
  // 供调用方（executeCollection）区分"真的没啥可收"和"这轮被别的归集抢了，应该重试"。
  let lockSkipped = 0;

  const CONCURRENCY = 5;
  for (let i = 0; i < funded.length; i += CONCURRENCY) {
    await Promise.all(funded.slice(i, i + CONCURRENCY).map(async (e) => {
      const balance = balanceByAta.get(e.ata)!;
      const amountMicroStr = String(Math.round(balance * 1_000_000));
      if (!e.userId || e.userId === 'unknown') {
        console.warn(`[WalletSweep:SOL] ⏭️ ${e.address.slice(0,12)}… ${balance} ${e.symbol} 无 userId，跳过入账（避免未上账扫走）`);
        return;
      }
      try {
        // 走入账管线：检测余额 → 发 MUSD（不归集——归集统一在这里做，遵守策略的触发阈值/
        // 批次/Gas 闸门，不再有入账管线内置的即时归集旁路）。
        // ⚠️ 这一步不加广播锁：checkWalletDeposits/deposit-issuance 内部靠 musd:mint:dedup:{txHash}
        // 自带幂等（同一笔入金并发检测两次也只发一次 MUSD），不依赖这把锁。锁本来只该保护
        // "同一地址背靠背广播两笔归集转账"（见下），之前挪到最前面导致自动巡检哪怕只是路过
        // 做入账检测（balance>0 就会走到，不看归集阈值），也会把这地址锁住 90 秒，手动归集
        // 一撞一个准——哪怕这地址余额低到自动巡检压根不会真的收走。
        const detected = await checkWalletDeposits(env, 'solana', e.address, e.userId);
        console.log(`[WalletSweep:SOL] ✅ ${e.address.slice(0,12)}… ${balance} ${e.symbol} 已入账管线 detected=${detected.length}`);

        // 管线跑完后重读链上真实余额再归集（而非用批量预取的旧值），
        // consolidateUsdc/Usdt 返回真实 txHash；余额已被并发的其他路径清零则跳过、不落明细。
        const remainResp = await fetch(rpcUrl, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountBalance', params: [e.ata] }),
        });
        const remainData = await remainResp.json() as any;
        const remainMicro = BigInt(remainData?.result?.value?.amount ?? '0');

        if (remainMicro <= 0n) {
          console.log(`[WalletSweep:SOL] 存量已被清零，无需转账 ${e.address.slice(0,12)}…`);
          return;
        }
        // 入账已经做完（MUSD 该发的都发了）；超出单地址最高存储值时立即归集，
        // 否则才看 minToken（策略 trigger_amount）。
        const minTokenMicro = BigInt(Math.round(minToken * 1_000_000));
        const immediate = opts?.immediateStorageAmountMicro != null
          && remainMicro > opts.immediateStorageAmountMicro;
        if (!immediate && remainMicro < minTokenMicro) {
          console.log(`[WalletSweep:SOL] 💰 ${e.address.slice(0,12)}… ${Number(remainMicro) / 1e6} ${e.symbol} 已入账但低于归集阈值 ${minToken}，本轮不广播`);
          return;
        }

        // 真要广播归集交易了才拿锁——缩小到只保护这一步，避免跟"同地址第二笔背靠背广播、
        // 第一笔清零余额导致第二笔 revert"撞车。
        const lockOk = await acquireSweepBroadcastLock(env, `SOL:${e.symbol}:${e.address}`);
        if (!lockOk) {
          console.log(`[WalletSweep:SOL] ⏭️ ${e.address.slice(0,12)}… ${e.symbol} 并发归集进行中，跳过`);
          skipped++;
          lockSkipped++;
          return;
        }

        const res = e.symbol === 'USDT'
          ? await consolidateUsdt(env, remainMicro, e.userId)
          : await consolidateUsdc(env, remainMicro, e.userId);
        if (res) {
          console.log(`[WalletSweep:SOL] 📤 归集已广播 ${e.address.slice(0,12)}… ${Number(remainMicro) / 1e6} ${e.symbol} → ${res.destType} txHash=${res.txHash}`);
          // 广播后立刻落库（confirming），回执/手续费由 reconciler 异步推进——不在此等待
          await opts?.sink?.({
            chainId: 'SOL', token: e.symbol, userId: e.userId,
            fromAddress: e.address, toWallet: res.destAddress ?? destAddress,
            amountMicro: remainMicro.toString(), txHash: res.txHash, gasFee: null,
            status: 'on_chain_confirming',
          });
          swept++;
        } else {
          console.warn(`[WalletSweep:SOL] ⚠️ 无可用目标金库，跳过 ${e.address.slice(0,12)}…`);
          await opts?.sink?.({
            chainId: 'SOL', token: e.symbol, userId: e.userId,
            fromAddress: e.address, toWallet: destAddress,
            amountMicro: remainMicro.toString(), txHash: null, gasFee: null,
            errCode: 'DESTINATION_UNAVAILABLE', errMsg: '无可用目标金库',
            status: 'confirmation_failed',
          });
          failed++;
        }
      } catch (err: any) {
        console.error(`[WalletSweep:SOL] ❌ ${e.address.slice(0,12)}… ${e.symbol} error=${err.message}`, err);
        await opts?.sink?.({
          chainId: 'SOL', token: e.symbol, userId: e.userId,
          fromAddress: e.address, toWallet: destAddress,
          amountMicro: amountMicroStr, txHash: null, gasFee: null,
          errCode: 'SWEEP_FAILED', errMsg: String(err?.message ?? err).slice(0, 1000),
          status: 'confirmation_failed',
        });
        failed++;
      }
    }));
  }

  console.log(`[WalletSweep:SOL] scan-all done: wallets=${wallets.length} accounts=${entries.length} funded=${funded.length} credited=${swept} skipped=${skipped} failed=${failed} lockSkipped=${lockSkipped}`);

  return { swept, skipped, failed, lockSkipped };
}

// ── EVM 原生币归集（ETH / BNB）────────────────────────────────────────────────

interface EvmChainConfig {
  chainId: string;       // D1 chainId 字段
  caip2: string;         // eip155:1 / eip155:56
  evmId: number;
  rpcUrl: (env: Env) => string;
  minWei: bigint;
  minGasWei: bigint;
  lbAddressKey: keyof Env;
}

const EVM_CHAINS: EvmChainConfig[] = [
  {
    chainId:    'ETH',
    caip2:      'eip155:1',
    evmId:      1,
    rpcUrl:     (env) => `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}`,
    minWei:     MIN_ETH_WEI,
    minGasWei:  BigInt(ETH_MIN_GAS),
    lbAddressKey: 'LB_LD_EVM_ADDRESS' as keyof Env,
  },
  // BNB 钱包与 ETH 钱包共享同一 EVM 地址，在 D1 中以独立 chainId='BSC_BNB' 存储
  {
    chainId:    'BSC_BNB',
    caip2:      'eip155:56',
    evmId:      56,
    rpcUrl:     (env) => `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}`,
    minWei:     MIN_BNB_WEI,
    minGasWei:  BigInt(BSC_MIN_GAS),
    lbAddressKey: 'LB_LD_EVM_ADDRESS' as keyof Env,
  },
];

export async function sweepEvmNative(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number; lockSkipped: number }> {
  const privy  = getPrivyClient(env);
  const auth   = getAuthContext(env);
  const db     = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };

  // 优先按 opts.chainId 精确限定（sweepForChain 现在总是传）；没传时按 token 兜底
  // （token='ETH' 只处理 ETH 链，token='BNB' 只处理 BSC_BNB 链），都不传则两条链都跑。
  const wantSymbol = opts?.token?.toUpperCase();
  const chains = opts?.chainId
    ? EVM_CHAINS.filter((c) => c.chainId === opts.chainId)
    : wantSymbol
    ? EVM_CHAINS.filter((c) => (c.chainId === 'ETH' ? 'ETH' : 'BNB') === wantSymbol)
    : EVM_CHAINS;
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;

  let swept = 0, skipped = 0, failed = 0, lockSkipped = 0;

  for (const chain of chains) {
    const lbAddress = (env as any)[chain.lbAddressKey] as string | undefined;
    if (!lbAddress) {
      console.warn(`[WalletSweep:EVM-NATIVE] ${chain.lbAddressKey} not configured, skipping ${chain.chainId}`);
      skipped++;
      continue;
    }
    const symbol = chain.chainId === 'ETH' ? 'ETH' : 'BNB';
    const minWei = opts?.minAmountMicro ?? chain.minWei;

    const allWallets = await fetchAllActiveWallets(db, chain.chainId);
    let wallets = addrSet ? allWallets.filter((w) => addrSet.has(w.address)) : allWallets;
    if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));
    if (!opts?.maxWallets && wallets.length > SWEEP_BATCH && !addrSet) wallets = wallets.slice(0, SWEEP_BATCH);

    const rpcUrl = chain.rpcUrl(env);

    // 并发检查余额
    const withBalance = await Promise.all(wallets.map(async (w) => {
      const balance = await getEvmBalanceWei(rpcUrl, w.address).catch(() => 0n);
      return { ...w, balance };
    }));

    // balance>0n 硬条件：手动归集 minAmountMicro=0n 时 0n>=0n 恒真，防止把已清零钱包也当待归集
    let funded = withBalance.filter((w) => w.balance > 0n && w.address.toLowerCase() !== lbAddress.toLowerCase());
    if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
      funded = funded.sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0)).slice(0, opts.maxWallets);
    }
    skipped += withBalance.length - funded.length;

    for (const w of funded) {
      const immediate = opts?.immediateStorageAmountMicro != null
        && w.balance > opts.immediateStorageAmountMicro;
      if (!immediate && w.balance < minWei) {
        skipped++;
        continue;
      }
      const lockOk = await acquireSweepBroadcastLock(env, `${chain.chainId}:${symbol}:${w.address}`);
      if (!lockOk) {
        console.log(`[WalletSweep:EVM-NATIVE] ⏭️ ${chain.chainId} ${w.address.slice(0,10)}… 并发归集进行中，跳过`);
        skipped++;
        lockSkipped++;
        continue;
      }
      try {
        let sendWei = 0n;
        let result: PrivyEvmBroadcastResult | null = null;

        // 默认走 Privy 原生 sponsor（EIP-7702 paymaster 代付 gas）：原生余额可全额归集，
        // 不再本地扣 gas。被 Privy 明确 4xx 拒绝（未广播）才回落自付 gas 老路径。
        if (isPrivySponsorEnabled(env)) {
          sendWei = w.balance;
          try {
            result = await withTimeout(
              privy.wallets().ethereum().sendTransaction(
                w.walletId,
                {
                  caip2: chain.caip2,
                  params: {
                    transaction: {
                      to:       lbAddress,
                      value:    `0x${sendWei.toString(16)}`,
                      chain_id: chain.evmId,
                    },
                  },
                  authorization_context: auth,
                  sponsor: true,
                }
              ),
              20_000, `Privy sponsor sendTransaction ${chain.chainId}:${w.address}`,
            );
          } catch (e: any) {
            if (!isSafeToFallback(e)) throw e;
            console.warn(`[WalletSweep:EVM-NATIVE] ${chain.chainId} ${w.address.slice(0,10)}… sponsor 被拒（${e.status}），回落自付 gas: ${e.message}`);
          }
        }

        if (!result) {
          const gasPrice    = await getEvmGasPriceWei(rpcUrl);
          const effectiveGp = gasPrice > chain.minGasWei ? gasPrice : chain.minGasWei;
          const fee         = BigInt(ETH_GAS_LIMIT) * effectiveGp;
          sendWei           = w.balance - fee;
          if (sendWei <= 0n) { skipped++; continue; }

          result = await withTimeout(
            privy.wallets().ethereum().sendTransaction(
              w.walletId,
              {
                caip2: chain.caip2,
                params: {
                  transaction: {
                    to:       lbAddress,
                    value:    `0x${sendWei.toString(16)}`,
                    chain_id: chain.evmId,
                  },
                },
                authorization_context: auth,
              }
            ),
            20_000, `Privy sendTransaction ${chain.chainId}:${w.address}`,
          );
        }

        const identity = normalizePrivyBroadcastIdentity(result);
        if (!identity.txHash && !identity.providerTxId) {
          throw new Error(`Privy sendTransaction returned neither hash nor transaction_id (${chain.chainId}:${w.address})`);
        }
        // Sponsored EVM 广播时 hash 可为空；transaction_id/user_operation_hash 必须一并落库，
        // 由 receipt reconciler 查询 Privy 交易并恢复最终链上 hash。
        console.log(`[WalletSweep:EVM-NATIVE] 📤 已广播 ${chain.chainId} ${w.address.slice(0,12)}… ${Number(sendWei) / 1e18} ${symbol} → LB tx=${identity.txHash ?? 'pending-privy-hash'} providerTxId=${identity.providerTxId ?? '-'}`);
        await opts?.sink?.({
          chainId: chain.chainId, token: symbol, userId: w.userId ?? undefined,
          fromAddress: w.address, toWallet: lbAddress,
          amountMicro: (sendWei / 10n ** 12n).toString(), // 18位折算6位微单位，与稳定币记账口径一致
          txHash: identity.txHash,
          providerTxId: identity.providerTxId,
          userOperationHash: identity.userOperationHash,
          gasFee: null,
          status: 'on_chain_confirming',
        });
        swept++;
      } catch (e: any) {
        console.error(`[WalletSweep:EVM-NATIVE] ❌ ${chain.chainId} ${w.address.slice(0,12)}… error=${e.message}`, e);
        await opts?.sink?.({
          chainId: chain.chainId, token: symbol, userId: w.userId ?? undefined,
          fromAddress: w.address, toWallet: lbAddress,
          amountMicro: '0', txHash: null, gasFee: null,
          errCode: 'SWEEP_FAILED', errMsg: String(e?.message ?? e).slice(0, 1000),
          status: 'confirmation_failed',
        });
        failed++;
      }
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  return { swept, skipped, failed, lockSkipped };
}

// ── TRON TRX 归集 ────────────────────────────────────────────────────────────

export async function sweepTronNative(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number; lockSkipped: number }> {
  if (opts?.token && opts.token !== 'TRX') return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  const lbAddress = (env as any).LB_LD_TRON_ADDRESS as string | undefined;
  if (!lbAddress) {
    console.warn('[WalletSweep:TRON-NATIVE] LB_LD_TRON_ADDRESS not configured, skipping');
    return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  }
  if (!TRON_ALLOWED_DESTINATIONS.has(lbAddress)) {
    console.error(`[WalletSweep:TRON-NATIVE] Destination ${lbAddress} is NOT in whitelist, aborting`);
    return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  }

  const ankrKey = env.ANKR_API_KEY || '';
  const privy   = getPrivyClient(env);
  const auth    = getAuthContext(env);
  const db      = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };

  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;
  const allWallets = await fetchAllActiveWallets(db, 'TRON');
  let wallets = addrSet ? allWallets.filter((w) => addrSet.has(w.address)) : allWallets;
  if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));
  if (!opts?.maxWallets && wallets.length > SWEEP_BATCH && !addrSet) wallets = wallets.slice(0, SWEEP_BATCH);

  const minSun = opts?.minAmountMicro != null ? Number(opts.minAmountMicro) : MIN_TRX_SUN;

  // 并发检查余额
  const withBalance = await Promise.all(wallets.map(async (w) => {
    const balanceSun = await getTrxBalanceSun(ankrKey, w.address).catch(() => 0);
    return { ...w, balanceSun };
  }));

  // balanceSun>0 硬条件：手动归集 minAmountMicro=0n 时 0>=0 恒真，防止把已清零钱包也当待归集
  let funded = withBalance.filter((w) => w.balanceSun > 0 && w.address !== lbAddress);
  if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
    funded = funded.sort((a, b) => b.balanceSun - a.balanceSun).slice(0, opts.maxWallets);
  }
  let swept = 0, failed = 0, lockSkipped = 0;
  let skipped = withBalance.length - funded.length;

  for (const w of funded) {
    const immediate = opts?.immediateStorageAmountMicro != null
      && BigInt(w.balanceSun) > opts.immediateStorageAmountMicro;
    if (!immediate && w.balanceSun < minSun) {
      skipped++;
      continue;
    }
    const sendSun = w.balanceSun - TRX_FEE_SUN;
    if (sendSun <= 0) { skipped++; continue; }

    const lockOk = await acquireSweepBroadcastLock(env, `TRON:TRX:${w.address}`);
    if (!lockOk) {
      console.log(`[WalletSweep:TRON-NATIVE] ⏭️ ${w.address.slice(0,12)}… 并发归集进行中，跳过`);
      skipped++;
      lockSkipped++;
      continue;
    }

    try {
      // Privy tron_sendTransaction 直发：Privy 补 ref_block/expiration、签名并广播。
      // 不能改回 raw_sign——转账白名单 policy 按 TransferContract.to_address 放行，
      // raw_sign 签的是裸 hash 无收款人信息，挂 policy 后会被全拦（misc/privy_tron_policy_test 实测）。
      const resp = await withTimeout(
        privy.wallets().tron().sendTransaction(w.walletId, {
          caip2: 'tron:mainnet',
          params: { raw_data: { contract: [{
            type: 'TransferContract',
            owner_address: tronBase58ToHex41(w.address),
            to_address:    tronBase58ToHex41(lbAddress),
            amount:        sendSun,
          }] } },
          authorization_context: auth,
        }),
        20_000, `Privy tron sendTransaction TRX:${w.address}`,
      );
      const txid = resp.hash;
      if (!txid) throw new Error(`tron_sendTransaction returned no hash: ${JSON.stringify(resp)}`);

      // 广播后立刻落库（confirming），回执/手续费由 reconciler 用 TRON 原生 API 异步推进
      console.log(`[WalletSweep:TRON-NATIVE] 📤 已广播 ${w.address.slice(0,12)}… ${sendSun / 1e6} TRX → LB txid=${txid}`);
      await opts?.sink?.({
        chainId: 'TRON', token: 'TRX', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbAddress,
        amountMicro: sendSun.toString(), txHash: txid, gasFee: null,
        status: 'on_chain_confirming',
      });
      swept++;
    } catch (e: any) {
      console.error(`[WalletSweep:TRON-NATIVE] ❌ ${w.address.slice(0,12)}… error=${e.message}`, e);
      await opts?.sink?.({
        chainId: 'TRON', token: 'TRX', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbAddress,
        amountMicro: '0', txHash: null, gasFee: null,
        errCode: 'SWEEP_FAILED', errMsg: String(e?.message ?? e).slice(0, 1000),
        status: 'confirmation_failed',
      });
      failed++;
    }
    await new Promise(r => setTimeout(r, 1200));
  }

  return { swept, skipped, failed, lockSkipped };
}

// ── EVM ERC-20 稳定币归集（ETH/BNB USDT/USDC）────────────────────────────────

/**
 * 补充 EVM 用户钱包的 native gas（ETH/BNB）。
 * 与 auto-bridge.ts autoSponsorWallet 逻辑对齐：顶到目标余额，带乐观锁防重。
 * ETH 目标 0.001 ETH，BSC 目标 0.005 BNB（与 auto-bridge 保持一致）。
 */
async function fundEvmGas(
  chain: 'ethereum' | 'bsc',
  address: string,
  rpcUrl: string,
  env: Env,
): Promise<boolean> {
  const faucetKey = env.ETHEREUM_FAUCET_PRIVATE_KEY;
  if (!faucetKey) {
    console.warn(`[WalletSweep:GasFund] ETHEREUM_FAUCET_PRIVATE_KEY not set, skip`);
    return false;
  }

  const lockKey = `sponsor:lock:${chain}:${address}`;
  const existing = await env.stateStore?.get(lockKey);
  if (existing) {
    console.log(`[WalletSweep:GasFund] Lock held for ${chain}:${address.slice(0, 10)}…, skip`);
    return false;
  }
  const lockId = crypto.randomUUID();
  await env.stateStore?.put(lockKey, lockId, { expirationTtl: 120 });
  await new Promise(r => setTimeout(r, 80));
  if (await env.stateStore?.get(lockKey) !== lockId) {
    console.log(`[WalletSweep:GasFund] Lock race lost for ${chain}:${address.slice(0, 10)}…, skip`);
    return false;
  }

  try {
    const { ethers } = await import('ethers');
    const targetAmount = chain === 'ethereum' ? '0.001' : '0.005';
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const currentBal = await provider.getBalance(address);
    const targetWei = ethers.parseEther(targetAmount);

    if (currentBal >= targetWei) {
      await env.stateStore?.delete(lockKey);
      return true;
    }

    const topUpWei = targetWei - currentBal;
    const faucetWallet = new ethers.Wallet(faucetKey, provider);
    console.log(`[WalletSweep:GasFund] ${chain} top-up ${ethers.formatEther(topUpWei)} → ${address.slice(0, 10)}… (target ${targetAmount})`);

    const tx = await faucetWallet.sendTransaction({ to: address, value: topUpWei });

    // tx.wait() 无内置超时，节点卡住或被防 DDOS 可能永远不返回 → 45s 超时后放弃
    let receipt: Awaited<ReturnType<typeof tx.wait>>;
    try {
      receipt = await withTimeout(tx.wait(), 45_000, `fundEvmGas tx.wait ${chain}:${address}`);
    } catch (waitErr: any) {
      console.warn(`[WalletSweep:GasFund] ⏱️ ${chain} tx.wait 未确认 for ${address.slice(0, 10)}… txHash=${tx.hash}: ${waitErr.message}`);
      return false;
    }

    if (receipt?.status !== 1) {
      console.error(`[WalletSweep:GasFund] ❌ ${chain} tx failed for ${address.slice(0, 10)}…`);
      await env.stateStore?.delete(lockKey);
      return false;
    }

    console.log(`[WalletSweep:GasFund] ✅ ${chain} gas funded txHash=${tx.hash}`);
    // 锁 TTL 120s 自然过期，防止 tx 确认期间重复打款
    return true;
  } catch (err: any) {
    console.error(`[WalletSweep:GasFund] ❌ ${chain} fund failed for ${address.slice(0, 10)}…: ${err.message}`, err);
    await env.stateStore?.delete(lockKey);
    return false;
  }
}

/** ABI encode: balanceOf(address) → selector 0x70a08231 */
function encodeBalanceOf(walletAddress: string): string {
  const padded = walletAddress.replace('0x', '').toLowerCase().padStart(64, '0');
  return `0x70a08231${padded}`;
}

/** ABI encode: transfer(address,uint256) → selector 0xa9059cbb */
function encodeErc20Transfer(toAddress: string, amount: bigint): string {
  const paddedTo  = toAddress.replace('0x', '').toLowerCase().padStart(64, '0');
  const paddedAmt = amount.toString(16).padStart(64, '0');
  return `0xa9059cbb${paddedTo}${paddedAmt}`;
}

async function getErc20Balance(rpcUrl: string, tokenAddress: string, walletAddress: string): Promise<bigint> {
  const result = await rpcPost(rpcUrl, 'eth_call', [{ to: tokenAddress, data: encodeBalanceOf(walletAddress) }, 'latest']);
  return result && result !== '0x' ? BigInt(result) : 0n;
}

// Multicall3（ETH/BSC 同地址）批量读 ERC20 余额：把过去「每钱包每币种一次 eth_call」合并成
// 「每币种每 chunk 一次 eth_call」，Ankr 账单最大头（eth_call ~94k/天）由此降到接近零。
// 用 viem 做 aggregate3 的 ABI 编解码（手写嵌套动态编码风险太高，且这是资金归集路径）。
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_BAL_CHUNK = 400; // 单次 aggregate3 打包的钱包数上限，避免 eth_call 请求/响应过大
const AGGREGATE3_ABI = [{
  type: 'function', name: 'aggregate3', stateMutability: 'view',
  inputs: [{ name: 'calls', type: 'tuple[]', components: [
    { name: 'target', type: 'address' },
    { name: 'allowFailure', type: 'bool' },
    { name: 'callData', type: 'bytes' },
  ] }],
  outputs: [{ name: 'returnData', type: 'tuple[]', components: [
    { name: 'success', type: 'bool' },
    { name: 'returnData', type: 'bytes' },
  ] }],
}] as const;
const ERC20_BALANCEOF_ABI = [{
  type: 'function', name: 'balanceOf', stateMutability: 'view',
  inputs: [{ name: 'account', type: 'address' }],
  outputs: [{ name: '', type: 'uint256' }],
}] as const;

/**
 * 批量查一个 ERC20 合约下多个钱包的余额，返回 address(小写)→balance。
 * multicall 整体失败（节点拒绝/合约异常）时，自动回退到逐钱包 getErc20Balance——
 * 保证绝不因为批量优化而漏扫任何有余额的钱包（资金归集正确性优先于省钱）。
 */
export async function getErc20BalancesBatch(rpcUrl: string, tokenAddress: string, wallets: string[]): Promise<Map<string, bigint>> {
  const { encodeFunctionData, decodeFunctionResult } = await import('viem');
  const out = new Map<string, bigint>();
  for (let i = 0; i < wallets.length; i += MULTICALL3_BAL_CHUNK) {
    const chunk = wallets.slice(i, i + MULTICALL3_BAL_CHUNK);
    const calls = chunk.map((w) => ({
      target: tokenAddress as `0x${string}`,
      allowFailure: true,
      callData: encodeFunctionData({ abi: ERC20_BALANCEOF_ABI, functionName: 'balanceOf', args: [w as `0x${string}`] }),
    }));
    try {
      const data = encodeFunctionData({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', args: [calls] });
      const resultHex = await rpcPost(rpcUrl, 'eth_call', [{ to: MULTICALL3_ADDRESS, data }, 'latest']);
      const decoded = decodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', data: resultHex as `0x${string}` }) as readonly { success: boolean; returnData: `0x${string}` }[];
      chunk.forEach((w, idx) => {
        const r = decoded[idx];
        let bal = 0n;
        if (r && r.success && r.returnData && r.returnData !== '0x') {
          try { bal = BigInt(r.returnData); } catch { bal = 0n; }
        }
        out.set(w.toLowerCase(), bal);
      });
    } catch (e: any) {
      console.warn(`[WalletSweep:EVM-TOKEN] multicall 批量查余额失败，回退逐钱包 (${chunk.length} 个): ${e.message}`);
      for (const w of chunk) {
        try { out.set(w.toLowerCase(), await getErc20Balance(rpcUrl, tokenAddress, w)); }
        catch { out.set(w.toLowerCase(), 0n); }
      }
    }
  }
  return out;
}

interface EvmToken { address: string; symbol: string; decimals: number; minUnits: bigint; }

const ETH_TOKENS: EvmToken[] = [
  { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6,  minUnits: BigInt(1_000_000) },
  { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6,  minUnits: BigInt(1_000_000) },
];
const BSC_TOKENS: EvmToken[] = [
  { address: '0x55d398326f99059fF775485246999027B3197955', symbol: 'USDT', decimals: 18, minUnits: BigInt('1000000000000000000') },
  { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', symbol: 'USDC', decimals: 18, minUnits: BigInt('1000000000000000000') },
];

export async function sweepEvmTokens(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number; lockSkipped: number }> {
  const privy = getPrivyClient(env);
  const auth  = getAuthContext(env);
  const db    = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };

  const lbAddress = (env as any).LB_LD_EVM_ADDRESS as string | undefined;
  if (!lbAddress) {
    console.warn('[WalletSweep:EVM-TOKEN] LB_LD_EVM_ADDRESS not configured, skipping');
    return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  }

  // ⚠️ USDC/USDT 在 ETH 和 BSC 上 symbol 相同，opts.token 无法区分链——必须用 opts.chainId
  // 精确限定，否则一次调用会把两条链都扫了：调用方（executeCollection）按单链建任务，
  // sink() 只收自己链的记录，另一条链广播成功的记录会被静默丢弃（钱上链、账本无单）。
  const allChainTokenMap = [
    { chainId: 'ETH', caip2: 'eip155:1',  evmId: 1,  rpcUrlFn: (e: Env) => `https://rpc.ankr.com/eth/${e.ANKR_API_KEY}`, tokens: ETH_TOKENS },
    { chainId: 'BSC_BNB', caip2: 'eip155:56', evmId: 56, rpcUrlFn: (e: Env) => `https://rpc.ankr.com/bsc/${e.ANKR_API_KEY}`, tokens: BSC_TOKENS },
  ];
  const chainTokenMap = opts?.chainId
    ? allChainTokenMap.filter((c) => c.chainId === opts.chainId)
    : allChainTokenMap;

  let swept = 0, skipped = 0, failed = 0, lockSkipped = 0;
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;

  for (const chain of chainTokenMap) {
    // 全量扫描：取所有活跃地址（不再用 maxWallets 砍扫描集），与 SOL sweep 模型对齐
    const allWallets = await fetchAllActiveWallets(db, chain.chainId);
    let wallets = addrSet ? allWallets.filter(w => addrSet.has(w.address)) : allWallets;
    if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));

    const rpcUrl = chain.rpcUrlFn(env);
    const chainName = chain.evmId === 1 ? 'ethereum' : 'bsc';
    // 策略驱动：仅归集指定币种
    const tokens = opts?.token ? chain.tokens.filter(t => t.symbol === opts.token) : chain.tokens;

    // 批量查余额（Multicall3）：按币种一次性打包全部钱包 balanceOf，取代过去 wallet×token 各一次 eth_call。
    // ⚠️ 入账检测不能拿 minUnits（策略 trigger_amount，"值不值得广播归集"的门槛）卡门——那是两件
    // 不同的事，共用同一个 filter 会让低于阈值、又赶上地址"冷"下来的存款同时漏过快速检测和这里
    // 的兜底检测，永久卡死不发 MUSD（SOL 那边实测过一次，1.536 USDC 冻结数小时）。这里只要
    // balance>0 就选进来做检测；minUnits 挪到下面真正决定"要不要广播归集"的地方判断。
    type FundedEvm = { walletId: string; address: string; userId: string | null; token: EvmToken; balance: bigint };
    const scanWallets = wallets.filter(w => w.address.toLowerCase() !== lbAddress.toLowerCase());
    const pairsCount = scanWallets.length * tokens.length; // 仅用于 skipped 记账/日志
    const funded: FundedEvm[] = [];
    for (const token of tokens) {
      const balByAddr = await getErc20BalancesBatch(rpcUrl, token.address, scanWallets.map(w => w.address));
      for (const w of scanWallets) {
        const balance = balByAddr.get(w.address.toLowerCase()) ?? 0n;
        if (balance > 0n) funded.push({ walletId: w.walletId, address: w.address, userId: w.userId, token, balance });
      }
    }

    // maxWallets 只限「有余额」对的处理数（按面值降序，先归集大额），不再砍扫描集
    let toProcess: FundedEvm[] = funded;
    if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
      toProcess = [...funded]
        .sort((a, b) => (Number(b.balance) / 10 ** b.token.decimals) - (Number(a.balance) / 10 ** a.token.decimals))
        .slice(0, opts.maxWallets);
    }
    skipped += pairsCount - toProcess.length;
    console.log(`[WalletSweep:EVM-TOKEN] scan-all ${chain.chainId}: wallets=${scanWallets.length} pairs=${pairsCount} funded=${funded.length} toProcess=${toProcess.length}`);

    // 轮前取一次链头，供逐钱包的游标健康度判断（ETH ~12s/块给 50 块 ≈ 10min；BSC ~3s/块给 200 块）
    let latestBlockRound: number | null = null;
    if (toProcess.length > 0) {
      try {
        const bn = await rpcPost(rpcUrl, 'eth_blockNumber', []);
        latestBlockRound = parseInt(bn, 16) || null;
      } catch { latestBlockRound = null; }
    }
    const cursorMaxLag = chain.evmId === 1 ? 50 : 100;

    // 小批次并发广播（与 SOL sweep 模型对齐）：去掉逐钱包串行 + 1s sleep，缩短单轮耗时，
    // 降低整轮撞 Cron Trigger 墙钟上限、导致广播已成功但 sink() 未执行到的概率。
    // 不同钱包各自独立 nonce（Privy 按 walletId 管理），并发广播互不冲突。
    const CONCURRENCY = 5;
    for (let i = 0; i < toProcess.length; i += CONCURRENCY) {
      await Promise.all(toProcess.slice(i, i + CONCURRENCY).map(async (f) => {
        const w = { walletId: f.walletId, address: f.address, userId: f.userId };
        const token = f.token;
        const balance = f.balance;

        try {
          // ⚠️ 先入账再归集，防止 sweep 抢先把币扫走导致 deposit-monitor 检测不到。
          // 这一段（入账检测/游标校验）不加广播锁：checkWalletDeposits 内部靠
          // musd:mint:dedup:{txHash} 自带幂等，锁只该留给下面真要广播 ERC20 转账那一步——
          // 之前锁挡在最前面，balance>0 就会拿锁做入账检测（不看归集阈值），手动归集常年
          // 撞上自动巡检的锁，哪怕余额远低于归集阈值、自动巡检压根不会真的广播。
          // 三道闸与 TRON 路径一致：① userId 未知不扫；② 检测抛错不扫；③ 检测游标未追平
          // 链头不扫（checkWalletDeposits 把扫描 RPC 错误吞成空数组，游标滞后是唯一能暴露
          // "检测刚才失败、余额里可能有未上账入金"的信号——TRON 5.258 吞单事故同款豁口）。
          if (!w.userId || w.userId === 'unknown') {
            console.warn(`[WalletSweep:EVM-TOKEN] ⏭️ ${chain.chainId} ${w.address.slice(0,10)}… 无 userId，跳过（避免未上账扫走）`);
            skipped++;
            return;
          }
          try {
            const detected = await checkWalletDeposits(env, chainName, w.address, w.userId);
            if (detected.length > 0) {
              console.log(`[WalletSweep:EVM-TOKEN] 🪙 ${chain.chainId} ${w.address.slice(0,10)}… deposit detected & MUSD issued before sweep, count=${detected.length}`);
            }
          } catch (depositErr: any) {
            console.warn(`[WalletSweep:EVM-TOKEN] ⏭️ ${chain.chainId} ${w.address.slice(0,10)}… 入账检测失败，本轮不扫: ${depositErr.message}`, depositErr);
            skipped++;
            return;
          }
          if (!(await depositCursorFresh(env, chainName, token.symbol, w.address, latestBlockRound, cursorMaxLag))) {
            console.warn(`[WalletSweep:EVM-TOKEN] ⏭️ ${chain.chainId} ${w.address.slice(0,10)}… ${token.symbol} 检测游标未追平链头，本轮不扫`);
            skipped++;
            return;
          }

          // 入账已经做完（MUSD 该发的都发了）；是否值得真的广播一笔归集交易（要不要花 gas 自动
          // 充值、要不要签名广播），才看 minUnits（策略 trigger_amount）——币留在用户自己的托管
          // 地址不会丢，攒够阈值下轮自然收走。
          // Strategy amounts are stored in 6-decimal micro units. BSC stablecoins use
          // 18 raw decimals, so convert both the normal and immediate thresholds before
          // comparing them with the token balance returned by balanceOf().
          const scale = 10n ** BigInt(Math.max(0, token.decimals - 6));
          const minUnits = opts?.minAmountMicro != null
            ? opts.minAmountMicro * scale
            : token.minUnits;
          const immediateStorageUnits = opts?.immediateStorageAmountMicro != null
            ? opts.immediateStorageAmountMicro * scale
            : undefined;
          const immediate = immediateStorageUnits != null && balance > immediateStorageUnits;
          if (!immediate && balance < minUnits) {
            console.log(`[WalletSweep:EVM-TOKEN] 💰 ${chain.chainId} ${w.address.slice(0,10)}… ${Number(balance) / 10 ** token.decimals} ${token.symbol} 已入账但低于归集阈值，本轮不广播`);
            return;
          }

          // sponsor 模式下 gas 由 Privy 代付，不需要预查/补 native；自付模式才走 faucet 补 gas
          const sponsorOn = isPrivySponsorEnabled(env);
          if (!sponsorOn) {
            // 检查 native 余额是否足够 gas；不足则从 faucet 自动补充（参考 auto-bridge autoSponsorWallet）
            const nativeBal = await getEvmBalanceWei(rpcUrl, w.address).catch(() => 0n);
            const gasPrice  = await getEvmGasPriceWei(rpcUrl).catch(() => BigInt(chain.evmId === 1 ? ETH_MIN_GAS : BSC_MIN_GAS));
            const gasCost   = BigInt(ERC20_GAS_LIMIT) * gasPrice;
            if (nativeBal < gasCost) {
              console.log(`[WalletSweep:EVM-TOKEN] ${chain.chainId} ${w.address.slice(0,10)}… insufficient native for gas, attempting auto-fund…`);
              const gasFunded = await fundEvmGas(chainName, w.address, rpcUrl, env);
              if (!gasFunded) {
                console.warn(`[WalletSweep:EVM-TOKEN] ${chain.chainId} ${w.address.slice(0,10)}… auto-fund failed, skip ${token.symbol}`);
                skipped++;
                return;
              }
            }
          }

          // 真要广播归集转账了才拿锁——缩小到只保护"同一 (链,币种,地址) 背靠背广播两笔转账，
          // 第一笔清零余额、第二笔必 revert"这一种场景。
          const lockOk = await acquireSweepBroadcastLock(env, `${chain.chainId}:${token.symbol}:${w.address}`);
          if (!lockOk) {
            console.log(`[WalletSweep:EVM-TOKEN] ⏭️ ${chain.chainId} ${w.address.slice(0,10)}… ${token.symbol} 并发归集进行中，跳过`);
            skipped++;
            lockSkipped++;
            return;
          }

          const txParams = {
            caip2: chain.caip2,
            params: {
              transaction: {
                to:       token.address,
                value:    '0x0',
                data:     encodeErc20Transfer(lbAddress, balance),
                chain_id: chain.evmId,
              },
            },
            authorization_context: auth,
          } as const;

          let result: PrivyEvmBroadcastResult | null = null;
          if (sponsorOn) {
            try {
              result = await withTimeout(
                privy.wallets().ethereum().sendTransaction(w.walletId, { ...txParams, sponsor: true }),
                20_000, `Privy sponsor sendTransaction ${chain.chainId}:${token.symbol}:${w.address}`,
              );
            } catch (e: any) {
              if (!isSafeToFallback(e)) throw e;
              console.warn(`[WalletSweep:EVM-TOKEN] ${chain.chainId} ${w.address.slice(0,10)}… sponsor 被拒（${e.status}），回落自付 gas: ${e.message}`);
            }
          }
          if (!result) {
            // sponsor 被拒的回落：native 不够先 faucet 补 gas 再自付广播（非 sponsor 模式
            // 在拿锁前已做过同样的预检，不重复查）
            if (sponsorOn) {
              const nativeBal = await getEvmBalanceWei(rpcUrl, w.address).catch(() => 0n);
              const gasPrice  = await getEvmGasPriceWei(rpcUrl).catch(() => BigInt(chain.evmId === 1 ? ETH_MIN_GAS : BSC_MIN_GAS));
              if (nativeBal < BigInt(ERC20_GAS_LIMIT) * gasPrice) {
                const gasFunded = await fundEvmGas(chainName, w.address, rpcUrl, env);
                if (!gasFunded) {
                  console.warn(`[WalletSweep:EVM-TOKEN] ${chain.chainId} ${w.address.slice(0,10)}… auto-fund failed, skip ${token.symbol}`);
                  skipped++;
                  return;
                }
              }
            }
            result = await withTimeout(
              privy.wallets().ethereum().sendTransaction(w.walletId, txParams),
              20_000, `Privy sendTransaction ${chain.chainId}:${token.symbol}:${w.address}`,
            );
          }

          const identity = normalizePrivyBroadcastIdentity(result);
          if (!identity.txHash && !identity.providerTxId) {
            throw new Error(`Privy sendTransaction returned neither hash nor transaction_id (${chain.chainId}:${token.symbol}:${w.address})`);
          }
          // 广播后立刻落库（confirming），回执/实付手续费由 reconciler 异步推进——不在此轮询回执。
          // Sponsor 返回的 hash 按官方契约为空，必须保存 transaction_id 供后续恢复最终 hash。
          console.log(`[WalletSweep:EVM-TOKEN] 📤 已广播 ${chain.chainId} ${w.address.slice(0,10)}… ${Number(balance) / 10 ** token.decimals} ${token.symbol} → LB tx=${identity.txHash ?? 'pending-privy-hash'} providerTxId=${identity.providerTxId ?? '-'}`);
          await opts?.sink?.({
            chainId: chain.chainId, token: token.symbol, userId: w.userId ?? undefined,
            fromAddress: w.address, toWallet: lbAddress,
            // 统一折算成 6 位微单位记账（token.decimals 可能为 18，按地板除）
            amountMicro: String(token.decimals >= 6 ? balance / 10n ** BigInt(token.decimals - 6) : balance * 10n ** BigInt(6 - token.decimals)),
            txHash: identity.txHash,
            providerTxId: identity.providerTxId,
            userOperationHash: identity.userOperationHash,
            gasFee: null,
            status: 'on_chain_confirming',
          });
          swept++;
        } catch (e: any) {
          console.error(`[WalletSweep:EVM-TOKEN] ❌ ${chain.chainId} ${w.address.slice(0,10)}… ${token.symbol} err=${e.message}`, e);
          await opts?.sink?.({
            chainId: chain.chainId, token: token.symbol, userId: w.userId ?? undefined,
            fromAddress: w.address, toWallet: lbAddress,
            amountMicro: '0', txHash: null, gasFee: null,
            errCode: 'SWEEP_FAILED', errMsg: String(e?.message ?? e).slice(0, 1000),
            status: 'confirmation_failed',
          });
          failed++;
        }
      }));
    }
  }

  return { swept, skipped, failed, lockSkipped };
}

// ── TRON TRC-20 USDT 归集 ────────────────────────────────────────────────────

const TRON_USDT_CONTRACT  = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TRON_ENERGY_FEE_SUN = 15_000_000; // 15 TRX energy 上限

/** TRON Base58Check → 41 前缀 21-byte hex（Privy tron_sendTransaction 要求的地址格式）*/
function tronBase58ToHex41(addr: string): string {
  return `41${tronBase58ToHex20(addr)}`;
}

/** TRON Base58Check → 20-byte EVM 兼容 hex（用于 ABI 参数编码）*/
function tronBase58ToHex20(addr: string): string {
  const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const c of addr) {
    const i = ALPHA.indexOf(c);
    if (i < 0) throw new Error(`Invalid TRON base58 char: ${c}`);
    n = n * 58n + BigInt(i);
  }
  // 25 bytes = 50 hex: [41=1B version][20B address][4B checksum]
  return n.toString(16).padStart(50, '0').slice(2, 42);
}

/** 通过 triggerconstantcontract 查询 TRC-20 余额 */
async function getTrc20Balance(ankrKey: string, walletAddress: string, contractAddress: string): Promise<bigint> {
  const ownerHex  = tronBase58ToHex20(walletAddress);
  const parameter = `000000000000000000000000${ownerHex}`;
  const resp = await fetch(`https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/triggerconstantcontract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      owner_address: walletAddress,
      contract_address: contractAddress,
      function_selector: 'balanceOf(address)',
      parameter,
      visible: true,
    }),
  });
  const data = await resp.json() as any;
  const resultHex = data?.constant_result?.[0];
  return resultHex ? BigInt('0x' + resultHex) : 0n;
}

export async function sweepTronUsdt(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number; lockSkipped: number; notes?: string[] }> {
  // 策略驱动：TRON sweep 仅支持 USDT；若指定了非 USDT 币种则跳过
  if (opts?.token && opts.token !== 'USDT') return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  const lbTronAddress = (env as any).LB_LD_TRON_ADDRESS as string | undefined;
  if (!lbTronAddress) {
    console.warn('[WalletSweep:TRON-USDT] LB_LD_TRON_ADDRESS not configured, skipping');
    return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  }
  if (!TRON_ALLOWED_DESTINATIONS.has(lbTronAddress)) {
    console.error(`[WalletSweep:TRON-USDT] Destination ${lbTronAddress} is NOT in whitelist, aborting`);
    return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };
  }

  const lbHex    = tronBase58ToHex20(lbTronAddress);
  const ankrKey  = env.ANKR_API_KEY || '';
  const privy    = getPrivyClient(env);
  const auth     = getAuthContext(env);
  const db       = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0, lockSkipped: 0 };

  // 全量扫描：取所有活跃 TRON 地址（不再用 maxWallets 砍扫描集），与 SOL sweep 模型对齐
  const allWallets = await fetchAllActiveWallets(db, 'TRON');
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;
  let scanWallets = addrSet ? allWallets.filter(w => addrSet.has(w.address)) : allWallets;
  if (opts?.excludeAddresses?.size) scanWallets = scanWallets.filter((w) => !opts.excludeAddresses!.has(w.address));

  const minTrc20 = opts?.minAmountMicro ?? MIN_TRC20_USDT;

  // 能量档位按归集目标状态动态选：金库 USDT 账户为空（从未收到过 USDT）时，首笔转入
  // 要给收款方创建 token 存储，能量翻倍（~131k）；按 65k 租会在 6.5 万处 Out of Energy，
  // 交易 FAILED 还烧掉发送方 fee_limit 内的 TRX（2026-07-19 新金库两笔实败）。
  // 金库持有过 USDT 后永久回到 65k 档；查询失败按贵档处理，宁可多租不再失败。
  const { TRC20_TRANSFER_ENERGY, TRC20_TRANSFER_ENERGY_NEW_RECIPIENT } = await import('../services/tron-energy.service');
  let requiredEnergy: number = TRC20_TRANSFER_ENERGY;
  try {
    const vaultUsdt = await getTrc20Balance(ankrKey, lbTronAddress, TRON_USDT_CONTRACT);
    if (vaultUsdt === 0n) {
      requiredEnergy = TRC20_TRANSFER_ENERGY_NEW_RECIPIENT;
      console.warn(`[WalletSweep:TRON-USDT] 归集金库 ${lbTronAddress.slice(0, 12)}… USDT 账户为空，本轮按首笔翻倍档租能量 ${requiredEnergy}`);
    }
  } catch (e: any) {
    requiredEnergy = TRC20_TRANSFER_ENERGY_NEW_RECIPIENT;
    console.warn(`[WalletSweep:TRON-USDT] 金库 USDT 余额查询失败（${e.message}），保守按翻倍档租能量 ${requiredEnergy}`);
  }

  let swept = 0, failed = 0, lockSkipped = 0;
  // 逐地址跳过原因（仅手动点名场景有意义）：executeCollection 把它写进任务 note，
  // 让"0 归集"的任务能看出到底卡在哪，而不是无声 completed。
  const notes: string[] = [];
  if (addrSet && scanWallets.length < addrSet.size) {
    const known = new Set(scanWallets.map(w => w.address));
    for (const a of addrSet) if (!known.has(a)) notes.push(`${a.slice(0, 12)}… 不在存款地址登记表，无法归集`);
  }

  // 并发分块查 TRC-20 余额（300+ 地址串行会超 Worker 时限），只保留有余额的地址。
  // ⚠️ 入账检测不能拿 minTrc20（策略 trigger_amount，"值不值得广播归集"的门槛）卡门——那是
  // 两件不同的事，共用同一个 filter 会让低于阈值、又赶上地址"冷"下来的存款同时漏过快速检测
  // 和这里的兜底检测，永久卡死不发 MUSD（SOL 那边实测过一次，1.536 USDC 冻结数小时）。这里
  // 只要 balance>0 就选进来做检测；minTrc20 挪到下面真正决定"要不要广播归集"的地方判断。
  const BAL_CONCURRENCY = 10;
  type FundedTron = { walletId: string; address: string; userId: string | null; balance: bigint };
  const funded: FundedTron[] = [];
  for (let i = 0; i < scanWallets.length; i += BAL_CONCURRENCY) {
    const results = await Promise.all(scanWallets.slice(i, i + BAL_CONCURRENCY).map(async (w) => {
      if (w.address === lbTronAddress) return null;
      try {
        const balance = await getTrc20Balance(ankrKey, w.address, TRON_USDT_CONTRACT);
        return balance > 0n ? { walletId: w.walletId, address: w.address, userId: w.userId, balance } : null;
      } catch (e: any) {
        console.warn(`[WalletSweep:TRON-USDT] 余额查询失败 ${w.address.slice(0,12)}…: ${e.message}`, e);
        return null;
      }
    }));
    for (const r of results) if (r) funded.push(r);
  }

  // maxWallets 只限「有余额」地址的处理数（按余额降序，先归集大额），不再砍扫描集
  let toProcess = funded;
  if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
    toProcess = [...funded]
      .sort((a, b) => (a.balance < b.balance ? 1 : a.balance > b.balance ? -1 : 0))
      .slice(0, opts.maxWallets);
  }
  let skipped = scanWallets.length - toProcess.length;
  console.log(`[WalletSweep:TRON-USDT] scan-all: wallets=${scanWallets.length} funded=${funded.length} toProcess=${toProcess.length}`);

  // 轮前取一次链头，供逐钱包的游标健康度判断（TRON ~3s/块，200 块 ≈ 10 分钟容差）。
  // ⚠️ TronGrid 优先 + Ankr 兜底，与 deposit-monitor 检测路径对齐：此前这里只打 Ankr
  // （rpcPost(ankrUrl)），Ankr 的 tron_jsonrpc 权限/限流一挂，latestBlockRound 就 null，
  // depositCursorFresh(latestBlock==null → false) 把整链 TRON 归集全拦下——7 月曾出现
  // TronGrid 正常但归集整链空轮，钱一直卡用户地址。TronGrid 429 时短退避后换 Ankr。
  let latestBlockRound: number | null = null;
  if (toProcess.length > 0) {
    try {
      let bn: string | undefined;
      if (env.TRONGRID_API_KEY) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          const resp = await fetch('https://api.trongrid.io/jsonrpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'TRON-PRO-API-KEY': env.TRONGRID_API_KEY },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
          });
          if (resp.status === 429 && attempt === 1) { await new Promise(r => setTimeout(r, 250)); continue; }
          if (resp.ok) { const data = await resp.json() as any; bn = data?.result; break; }
          // 非 429 失败（5xx 等）直接交给下方 Ankr 兜底，不在此死磕
          break;
        }
      }
      if (!bn && ankrKey) {
        bn = await rpcPost(`https://rpc.ankr.com/tron_jsonrpc/${ankrKey}`, 'eth_blockNumber', []);
      }
      latestBlockRound = bn ? parseInt(bn, 16) || null : null;
    } catch { latestBlockRound = null; }
  }

  for (const w of toProcess) {
    const balance = w.balance;
    // 提到 try 外层：TronSave 能量租赁实付（sun）——一旦租成功钱就已经付了，即使后面
    // 广播失败也要能在 catch 里把这笔真实成本记下来，不能让 let 作用域困在 try 块内。
    let energyCostSun = '0';
    let energyProvider: SweepRecord['gasProvider'] = 'unknown';
    try {
      // 先入账再归集，防止 sweep 抢先扫走导致 deposit-monitor 检测不到。
      // ① userId 未知 → 不扫（检测/发币都做不了，扫走=必吞单，与 SOL 路径对齐）
      // ② 检测抛错 → 不扫（此前"will still sweep"是吞单豁口）
      // ③ 检测游标未追平链头 → 不扫（checkWalletDeposits 把 RPC 错误吞成空数组，
      //    游标滞后是唯一能暴露"检测刚才失败"的信号；实测 5.258 USDT 吞单即此因）
      // ⚠️ 这几步（入账检测/游标校验）不加广播锁：checkWalletDeposits 内部靠
      // musd:mint:dedup:{txHash} 自带幂等，balance>0 就会走到（不看归集阈值），
      // 之前锁挡在最前面会导致自动巡检哪怕不打算真的收，也把地址锁住 90 秒。
      if (!w.userId || w.userId === 'unknown') {
        console.warn(`[WalletSweep:TRON-USDT] ⏭️ ${w.address.slice(0,12)}… 无 userId，跳过（避免未上账扫走）`);
        notes.push(`${w.address.slice(0, 12)}… 无归属用户，跳过（避免未上账扫走）`);
        skipped++;
        continue;
      }
      try {
        const detected = await checkWalletDeposits(env, 'tron', w.address, w.userId);
        if (detected.length > 0) {
          console.log(`[WalletSweep:TRON-USDT] 🪙 ${w.address.slice(0,12)}… deposit detected & MUSD issued before sweep, count=${detected.length}`);
        }
      } catch (depositErr: any) {
        console.warn(`[WalletSweep:TRON-USDT] ⏭️ ${w.address.slice(0,12)}… 入账检测失败，本轮不扫: ${depositErr.message}`, depositErr);
        notes.push(`${w.address.slice(0, 12)}… 入账检测失败（${String(depositErr.message).slice(0, 80)}），跳过防吞单`);
        skipped++;
        continue;
      }
      if (!(await depositCursorFresh(env, 'tron', 'USDT', w.address, latestBlockRound, 100))) {
        console.warn(`[WalletSweep:TRON-USDT] ⏭️ ${w.address.slice(0,12)}… 检测游标未追平链头（最近一次检测未成功推进），本轮不扫`);
        notes.push(`${w.address.slice(0, 12)}… 入账检测游标未追平链头，跳过防吞单`);
        skipped++;
        continue;
      }
      // 入账已经做完（MUSD 该发的都发了）；超出单地址最高存储值时立即归集，
      // 否则才看 minTrc20（策略 trigger_amount）。
      const immediate = opts?.immediateStorageAmountMicro != null
        && balance > opts.immediateStorageAmountMicro;
      if (!immediate && balance < minTrc20) {
        console.log(`[WalletSweep:TRON-USDT] 💰 ${w.address.slice(0,12)}… ${Number(balance) / 1e6} USDT 已入账但低于归集阈值，本轮不广播`);
        continue;
      }

      // 真要花钱租能量+广播了才拿锁——挡在租能量之前（而不是等到最终广播前），
      // 避免两个并发流程都判定"够格归集"、都各花一笔真金白银租了能量，锁只在最后
      // 广播那一下才起作用会白白多付一份 TronSave 租金。
      const lockOk = await acquireSweepBroadcastLock(env, `TRON:USDT:${w.address}`);
      if (!lockOk) {
        console.log(`[WalletSweep:TRON-USDT] ⏭️ ${w.address.slice(0,12)}… 并发归集进行中，跳过`);
        skipped++;
        lockSkipped++;
        continue;
      }

      // 能量/带宽准备：一律先确保能量（TronSave 租 / 地址已有代理·手动租），拿不到能量
      // 一律跳过本轮——**不走"地址自持 TRX 自烧"**（自烧 ~13 TRX/笔比
      // 租赁贵 3 倍，烧的还是用户子地址上的资产；币留在链上无风险，能量就绪下轮自动收）。
      let energyReady = false;
      let bandwidthOk = false;
      try {
        const { ensureEnergyForCollection, ensureBandwidthTrx, checkEnergy } = await import('../services/tron-energy.service');

        // 1) 先激活账户：TronSave 对未激活地址拒租（TSAS:466），且 TRC-20 需带宽。
        //    必须在租能量「之前」给未激活账户发小额 TRX 激活（已激活则零开销返回）。
        const bw = await ensureBandwidthTrx(w.address, env);
        if (bw.sent) {
          await opts?.gasSink?.({
            chainId: 'TRON',
            txHash: bw.txHash ?? null,
            txType: 'activation',
            token: 'TRX',
            // 激活转账被 Safeheron/节点接受时尚拿不到最终链上手续费；以 null 明确表示未知，
            // 不能把发给用户的 0.1 TRX 本金冒充 Gas。
            gasCurrency: 'TRX',
            gasAmount: null,
            provider: bw.provider ?? 'unknown',
            accountKey: bw.accountKey ?? 'tron-sponsor-wallet',
            accountName: bw.accountName ?? 'TRON Sponsor Wallet',
            fromAddress: bw.fromAddress ?? null,
            toWallet: w.address,
            status: bw.status ?? 'on_chain_confirming',
          });
          await new Promise(r => setTimeout(r, 15_000)); // 等激活上链（Tron ~3s/块，留余量）
        }

        // 2) 租 Energy（额度按金库状态动态选：空金库首笔翻倍档，见 requiredEnergy 计算处）。
        //    ⚠️ 返回 'none' 有两义：地址本来就有足够能量（运营手动租/外部代理，
        //    ensure 内部短路返回）或租赁失败——只认 'rented' 会把手动充过能量的地址误判成
        //    "没能量"而跳过，用实际链上能量状态兜底判别（同样按 requiredEnergy 比较，
        //    不能用 hasEnoughEnergy——它按 65k 常规档判断，空金库场景会放过能量不足的地址）。
        const er = await ensureEnergyForCollection(w.address, env, requiredEnergy);
        const st = await checkEnergy(w.address, env).catch(() => null);
        energyReady = er.energyReady || (st?.energy ?? 0) >= requiredEnergy;
        if (er.action === 'rented' && er.costTrxSun) {
          energyCostSun = er.costTrxSun;
          energyProvider = er.provider ?? 'unknown';
        }

        // 3) 带宽两个来源任一即可：地址自持 ≥1 TRX 烧带宽，或已激活账户的每日免费带宽。
        //    两个都没有时不再给已激活子地址补 2 TRX，避免归集后留下碎片资金；本轮跳过，
        //    等每日免费带宽恢复后自动重试。
        const trxBal = await getTrxBalanceSun(ankrKey, w.address).catch(() => 0);
        bandwidthOk = trxBal >= 1_000_000 || !!st?.hasEnoughBandwidth;

        console.log(`[WalletSweep:TRON-USDT] ⚡ energy=${er.action} ready=${energyReady} bwOk=${bandwidthOk} trx=${trxBal / 1e6} requiredEnergy=${requiredEnergy} for ${w.address.slice(0,12)}… bw_sent=${bw.sent}`);
      } catch (e: any) {
        console.warn(`[WalletSweep:TRON-USDT] ⚡ energy ensure failed for ${w.address.slice(0,12)}…: ${e.message}`, e);
      }
      if (!energyReady || !bandwidthOk) {
        console.warn(`[WalletSweep:TRON-USDT] ${w.address.slice(0,12)}… ${!energyReady ? '能量未就绪' : '带宽不足'}，本轮跳过（不自烧 TRX）`);
        notes.push(`${w.address.slice(0, 12)}… ${!energyReady ? '能量未就绪（激活/能量租赁失败）' : '免费带宽不足（不补 TRX，等待恢复）'}，跳过`);
        skipped++;
        continue;
      }

      // TRC-20 transfer calldata：transfer(address,uint256) 选择子 a9059cbb + 收款人 + 数额
      const data = `a9059cbb000000000000000000000000${lbHex}${balance.toString(16).padStart(64, '0')}`;
      // Privy tron_sendTransaction 直发（同 TRX 归集，raw_sign 会被白名单 policy 全拦，勿改回）。
      // fee_limit 在 raw_data 顶层（放 contract 里会被 Privy 拒 Unrecognized key）。
      const resp = await withTimeout(
        privy.wallets().tron().sendTransaction(w.walletId, {
          caip2: 'tron:mainnet',
          params: { raw_data: {
            fee_limit: TRON_ENERGY_FEE_SUN,
            contract: [{
              type: 'TriggerSmartContract',
              owner_address:    tronBase58ToHex41(w.address),
              contract_address: tronBase58ToHex41(TRON_USDT_CONTRACT),
              data,
              call_value: 0,
            }],
          } },
          authorization_context: auth,
        }),
        20_000, `Privy tron sendTransaction USDT:${w.address}`,
      );
      const txid = resp.hash;
      if (!txid) throw new Error(`tron_sendTransaction returned no hash: ${JSON.stringify(resp)}`);

      // 广播后立刻落库（confirming），回执/手续费由 reconciler 用 TRON 原生 API 异步推进
      console.log(`[WalletSweep:TRON-USDT] 📤 已广播 ${w.address.slice(0,12)}… ${Number(balance) / 1e6} USDT → LB txid=${txid} energyCostSun=${energyCostSun}`);
      // gasFee 先写入能量租赁成本（sun）；带宽/净额烧损部分由 reconciler 用链上真实
      // fee 字段累加补齐（checkTron 只查得到带宽部分，能量走链下 TronSave 支付查不到）。
      await opts?.sink?.({
        chainId: 'TRON', token: 'USDT', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbTronAddress,
        amountMicro: balance.toString(), txHash: txid, gasFee: energyCostSun !== '0' ? energyCostSun : null, gasProvider: energyProvider,
        status: 'on_chain_confirming',
      });
      swept++;
    } catch (e: any) {
      console.error(`[WalletSweep:TRON-USDT] ❌ ${w.address.slice(0,12)}… err=${e.message}`, e);
      // 能量租赁一旦成功钱就已花掉——即使后面广播/签名失败，这笔真实成本也不能丢，
      // 否则 TronSave 账单和归集 Gas 费统计对不上（花了钱却查无此单）。
      // amountMicro 记尝试归集的金额（非 0）：任务表 totalAmount 的口径本来就是
      // "尝试归集总额（成功+失败都计入）"，链上失败（有 hash）的记录也带原金额，
      // 广播被拒的写 0 会让任务显示成 0.0000、跟"啥也没归集"混淆。
      await opts?.sink?.({
        chainId: 'TRON', token: 'USDT', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbTronAddress ?? '',
        amountMicro: balance.toString(), txHash: null, gasFee: energyCostSun !== '0' ? energyCostSun : null, gasProvider: energyProvider,
        errCode: 'SWEEP_FAILED', errMsg: String(e?.message ?? e).slice(0, 1000),
        status: 'confirmation_failed',
      });
      failed++;
    }
    await new Promise(r => setTimeout(r, 1200));
  }

  // 手动点名但所选地址链上余额全为 0（比如页面数据过期、或已被自动归集收走）
  if (addrSet && scanWallets.length > 0 && funded.length === 0) {
    notes.push('所选地址链上 USDT 余额为 0（可能已被自动归集收走或页面数据过期）');
  }

  return { swept, skipped, failed, lockSkipped, notes };
}

// ── 主入口 ────────────────────────────────────────────────────────────────────
