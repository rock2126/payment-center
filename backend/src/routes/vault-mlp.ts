/**
 * MLP 金库 API （vault-mlp）
 *
 * 路由前缀：/api/vault-mlp
 *
 * 金库信息（公开无需登录）：
 *   GET  /info               — TVL、APY、MXLP流通量、当前MLP价格
 *   GET  /historical         — 历史TVL/价格图表数据（?days=30|60|90）
 *
 * 用户持仓（需要钱包地址）：
 *   GET  /position           — 用户MLP持仓、成本价、收益、APY（?walletAddress=）
 *
 * 申购 MXLP：
 *   POST /subscribe/quote    — 申购预估（USDC → MXLP，含积分、gas 预估）
 *   POST /subscribe/build-tx — 构建未签名的 purchase_mxlp Solana 交易（前端签名后提交）
 *   POST /subscribe/confirm  — 前端签名提交后回调，记录交易到 D1
 *
 * 赎回 MXLP：
 *   POST /redeem/quote       — 赎回预估（MXLP → USDC，含手续费、价格影响）
 *   POST /redeem/build-tx    — 构建未签名的 redeem_mxlp Solana 交易
 *   POST /redeem/confirm     — 赎回申请提交后回调，记录到 D1
 *   POST /redeem/cancel      — 取消赎回（服务器执行 redeem_audit(false)）
 *
 * ────────────────────────────────────────────────────────────────
 * ABI 契约（与 mullet-contracts/mxlp-swap/target/idl/mxlp_swap.json 对齐）
 * ────────────────────────────────────────────────────────────────
 * purchase_mxlp(usdc_amount: u64, min_mxlp_out: u64)
 * redeem_mxlp(mxlp_amount: u64, min_usdc_out: u64)   // min_usdc_out 落库到 RedeemRecord，redeem_audit 时校验
 * MxlpManage   = 8 disc + total_minted(8) + total_burned(8) + total_assets(8)   → 32 bytes
 * RedeemRecord = 8 disc + redeem_address(32) + mxlp_amount(8) + min_usdc_out(8) → 56 bytes
 *
 * 份额价格**只能**由 MxlpManage.total_assets / (total_minted - total_burned) 推导。
 * 绝不能用 usdc_pool / lp_vault 的实时余额：链上已经改成记账口径，任何人直接 SPL
 * 转账进池子都不该影响价格；用余额算出来的报价必然和链上结算价背离 → SlippageExceeded。
 *
 * 滑点下限（min_*_out）由服务端按当前链上状态 + 容差推导，调用方可用
 * minMlpAmountLamports / minUsdcAmountLamports 覆盖（必须是十进制整数字符串）。
 * 永远不会下发 0 —— 0 等于关掉滑点保护，正是链上这次加固要防的东西。
 *
 * 交易历史：
 *   GET  /transactions       — 用户申购/赎回/取消历史（?walletAddress=&type=&page=&limit=）
 *
 * 积分系统：
 *   GET  /points             — 积分余额 & 过期时间（?walletAddress=）
 *   POST /points/collect     — 领取持仓积分奖励
 *   GET  /points/records     — 积分明细（?walletAddress=&type=earn|spend&page=&limit=）
 */

import { Hono } from 'hono';
import { PublicKey, Transaction, TransactionInstruction, SystemProgram } from '@solana/web3.js';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, desc, asc, sql, inArray } from 'drizzle-orm';
import type { Env } from '../index';
import {
  mlpVaultTransactions,
  mlpPoints,
  mlpPointsRecords,
  mlpTvlData,
  mlpApyData,
} from '../database/schema';

// ================================================================
// 常量 - 合约配置
// ================================================================

// Address strings — plain strings are safe at module level in CF Workers
//
// ⚠️ 未解决的漂移（需要合约侧/运维确认，本文件不擅自改）：
//   合约 lib.rs 的 declare_id! 已改成 3K1FyDbY62pbBPTt9uj6t57PaGKRDNztMCbZtJvg7SsB
//   （8KYG… 变成了 lib.rs:10 的注释行），而当前链上 8KYG… 那个程序还是旧账户布局的旧代码。
//   在新程序部署 + 双方对齐之前，申购/赎回全链路都跑不通（见 VAULT_MLP_ENABLED 闸门）。
const MXLP_PROGRAM_ID_ADDR   = '8KYGPUeMKA8vPfzfzu3qCZYHAqhbY3n31iHPCdHDPgpN';
const USDC_MINT_ADDR          = 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr'; // devnet USDC
const LP_VAULT_OWNER_ADDR     = '9DpsVGhz6kbfbJTjt44nzEAvkmoTeo8ZW9XkSuhc3LLD';
const TOKEN_PROGRAM_ID_ADDR   = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
// 修正：原值 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJe1bY7j' 根本不是合法 base58 pubkey，
// new PublicKey() 直接抛 "Invalid public key input" → getKeys() 一调就炸，本文件所有接口 500。
// 正确值取自 IDL 里 purchase_mxlp.purchase_mxlp_account.pda.program 的常量字节。
const ASSOC_TOKEN_PROG_ADDR   = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

// Lazy PublicKey init — new PublicKey() at module level causes CF Workers
// deployment validation error 10021 when the runtime env is not yet ready.
let _keys: {
  MXLP_PROGRAM_ID: PublicKey;
  USDC_MINT: PublicKey;
  LP_VAULT_OWNER: PublicKey;
  TOKEN_PROGRAM_ID: PublicKey;
  ASSOCIATED_TOKEN_PROGRAM_ID: PublicKey;
} | null = null;

function getKeys() {
  return (_keys ??= {
    MXLP_PROGRAM_ID: new PublicKey(MXLP_PROGRAM_ID_ADDR),
    USDC_MINT: new PublicKey(USDC_MINT_ADDR),
    LP_VAULT_OWNER: new PublicKey(LP_VAULT_OWNER_ADDR),
    TOKEN_PROGRAM_ID: new PublicKey(TOKEN_PROGRAM_ID_ADDR),
    ASSOCIATED_TOKEN_PROGRAM_ID: new PublicKey(ASSOC_TOKEN_PROG_ADDR),
  });
}

const USDC_DECIMALS = 6;
const MXLP_DECIMALS = 6;
// ⚠️ 纯后台/账面手续费：链上 redeem_audit 不扣任何费用，付给用户的是 gross。
// 所以 min_usdc_out 必须按 gross 推导，绝不能按扣费后的 net（否则下限被抬高 → 白白 revert）。
const REDEEM_FEE_BPS = 30; // 0.3%
const POINTS_PER_MLP_PER_DAY = 1; // 每持有 1 MXLP，每天获得 1 积分

// ---- 账户布局（与 IDL 一致，用于长度校验，避免读到旧布局账户时静默算错价）----
const MXLP_MANAGE_SIZE   = 8 + 8 + 8 + 8;       // disc + total_minted + total_burned + total_assets
const REDEEM_RECORD_SIZE = 8 + 32 + 8 + 8;      // disc + redeem_address + mxlp_amount + min_usdc_out

// ---- 链上常量镜像（constants/mod.rs）----
// 空池首笔申购最小额（USDC 最小单位）。链上 ErrorCode::FirstDepositTooSmall。
const MINIMUM_FIRST_DEPOSIT = 1_000_000n;

// ---- 滑点容差 ----
const DEFAULT_SUBSCRIBE_SLIPPAGE_BPS = 50;   // 0.5%
// 赎回下限在「申请」时锁进 RedeemRecord，真正结算是在人工审核之后，
// 中间窗口更长，容差给得比申购宽一点。
const DEFAULT_REDEEM_SLIPPAGE_BPS = 100;     // 1%
const MIN_SLIPPAGE_BPS = 1;                  // 不允许 0 —— 0 容差 ≈ 必然 revert
const MAX_SLIPPAGE_BPS = 2000;               // 20% 上限，防止调用方传 10000 把保护关掉

// ================================================================
// PDA 计算（程序级别固定，启动时缓存）
// ================================================================

let _pdaCache: {
  mxlpMint: PublicKey;
  mxlpManage: PublicKey;
  usdcPool: PublicKey;
  mxlpPool: PublicKey;
  lpVault: PublicKey;
} | null = null;

function getPdas() {
  if (_pdaCache) return _pdaCache;

  const { MXLP_PROGRAM_ID, LP_VAULT_OWNER, USDC_MINT } = getKeys();
  const [mxlpMint] = PublicKey.findProgramAddressSync([Buffer.from('mxlp-mint')], MXLP_PROGRAM_ID);
  const [mxlpManage] = PublicKey.findProgramAddressSync([Buffer.from('mxlp-manage')], MXLP_PROGRAM_ID);
  const [usdcPool] = PublicKey.findProgramAddressSync([Buffer.from('usdc-pool')], MXLP_PROGRAM_ID);
  const [mxlpPool] = PublicKey.findProgramAddressSync([Buffer.from('mxlp-pool')], MXLP_PROGRAM_ID);

  // LP金库 = LP金库所有者的 USDC ATA
  const lpVault = deriveATA(LP_VAULT_OWNER, USDC_MINT);

  _pdaCache = { mxlpMint, mxlpManage, usdcPool, mxlpPool, lpVault };
  return _pdaCache;
}

/** 计算关联代币账户（ATA）地址 */
function deriveATA(owner: PublicKey, mint: PublicKey): PublicKey {
  const { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = getKeys();
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return ata;
}

/** 计算用户赎回记录 PDA */
function deriveRedeemRecord(userPubkey: PublicKey): PublicKey {
  const { MXLP_PROGRAM_ID } = getKeys();
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('redeem-record'), userPubkey.toBytes()],
    MXLP_PROGRAM_ID,
  );
  return pda;
}

// ================================================================
// Solana RPC 工具
// ================================================================

function getSolanaRpcUrl(env: Env): string {
  return `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
}

async function solanaRpc(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  const resp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const json = await resp.json() as { result: unknown; error?: { message: string } };
  if (json.error) throw new Error(`Solana RPC error (${method}): ${json.error.message}`);
  return json.result;
}

/** 读取账户 base64 数据 */
async function getAccountData(rpcUrl: string, pubkey: string): Promise<Uint8Array | null> {
  const result = await solanaRpc(rpcUrl, 'getAccountInfo', [
    pubkey,
    { encoding: 'base64' },
  ]) as { value?: { data?: [string, string] } } | null;
  if (!result?.value?.data?.[0]) return null;
  const bin = atob(result.value.data[0]);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** 获取多个账户的 base64 数据（一次 RPC） */
async function getMultipleAccountsData(
  rpcUrl: string,
  pubkeys: string[],
): Promise<(Uint8Array | null)[]> {
  const result = await solanaRpc(rpcUrl, 'getMultipleAccounts', [
    pubkeys,
    { encoding: 'base64' },
  ]) as { value?: Array<{ data?: [string, string] } | null> };
  return (result?.value ?? []).map((acc) => {
    if (!acc?.data?.[0]) return null;
    const bin = atob(acc.data[0]);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  });
}

/** 小端读取 u64（避免 Buffer 依赖） */
function readU64LE(bytes: Uint8Array, offset: number): bigint {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getBigUint64(0, true);
}

/** 将 u64 写入 8 字节小端 buffer */
function writeU64LE(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

/**
 * 解析 MxlpManage 账户
 * Layout: 8 (discriminator) + 8 (total_minted u64 LE) + 8 (total_burned u64 LE)
 *                          + 8 (total_assets u64 LE)   ← 2026-07 新增，追加在末尾
 *
 * total_assets 是链上记账的金库资产总额（USDC 最小单位），份额价格唯一合法来源。
 * 长度不足 = 链上账户还是旧布局（旧程序创建的 24 字节账户）→ fail-closed，
 * 绝不 fallback 到 0：那会让价格假装成 1.0，报出去的价和链上结算价直接背离。
 */
function parseMxlpManage(data: Uint8Array): {
  totalMinted: bigint;
  totalBurned: bigint;
  totalAssets: bigint;
} {
  if (data.length < MXLP_MANAGE_SIZE) {
    throw new Error(
      `MxlpManage layout mismatch: got ${data.length} bytes, expected >= ${MXLP_MANAGE_SIZE}. ` +
      'The deployed program predates the total_assets field — redeploy mxlp-swap before using this API.',
    );
  }
  return {
    totalMinted: readU64LE(data, 8),
    totalBurned: readU64LE(data, 16),
    totalAssets: readU64LE(data, 24),
  };
}

/**
 * 解析 RedeemRecord 账户
 * Layout: 8 (discriminator) + 32 (redeem_address Pubkey)
 *       + 8 (mxlp_amount u64 LE) + 8 (min_usdc_out u64 LE) ← 2026-07 新增，追加在末尾
 *
 * 字段是追加的，所以 mxlp_amount 仍在 offset 40（原有 offset 未失效）。
 */
function parseRedeemRecord(data: Uint8Array): { mxlpAmount: bigint; minUsdcOut: bigint } {
  const mxlpAmount = readU64LE(data, 40);
  // 旧布局账户（48 字节）读不到 min_usdc_out，按 0 处理即可：它只是展示用，
  // 链上校验读的是它自己的账户数据，不受这里影响。
  const minUsdcOut = data.length >= REDEEM_RECORD_SIZE ? readU64LE(data, 48) : 0n;
  return { mxlpAmount, minUsdcOut };
}

/**
 * 解析 SPL Token Account amount
 * Layout: 32 (mint) + 32 (owner) + 8 (amount u64 LE) + ...
 */
function parseTokenAccountAmount(data: Uint8Array): bigint {
  return readU64LE(data, 64);
}

/** 获取最新区块哈希 */
async function getLatestBlockhash(rpcUrl: string): Promise<string> {
  const result = await solanaRpc(rpcUrl, 'getLatestBlockhash', [{ commitment: 'confirmed' }]) as {
    value: { blockhash: string };
  };
  return result.value.blockhash;
}

// ================================================================
// Anchor 指令鉴别符计算
// ================================================================

async function anchorDiscriminator(name: string): Promise<Uint8Array> {
  const msg = `global:${name}`;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(msg));
  return new Uint8Array(hash).slice(0, 8);
}

// ================================================================
// 金库读取工具
// ================================================================

interface VaultState {
  mxlpPrice: number;          // human-readable USDC per MXLP（= total_assets / mxlpTotal）
  circulation: number;        // MXLP 总流通量（human-readable，6 decimals）
  tvlUsdc: number;            // TVL（USDC，human-readable）= 链上记账 total_assets
  lpVaultAmount: bigint;      // LP金库实时余额（lamports）—— 仅运维观测用，不参与定价
  usdcPoolAmount: bigint;     // USDC赎回池实时余额（lamports）—— 仅运维观测用，不参与定价
  totalMinted: bigint;
  totalBurned: bigint;
  totalAssets: bigint;        // 链上记账资产总额（USDC 最小单位）—— 唯一定价来源
  mxlpTotal: bigint;          // 流通份额 = totalMinted - totalBurned
}

/** KV 里存的形态：bigint 不能 JSON.stringify（会抛 TypeError），一律转字符串 */
interface VaultStateCached {
  mxlpPrice: number;
  circulation: number;
  tvlUsdc: number;
  lpVaultAmount: string;
  usdcPoolAmount: string;
  totalMinted: string;
  totalBurned: string;
  totalAssets: string;
  mxlpTotal: string;
}

const VAULT_STATE_CACHE_KEY = 'mlp:vault_state';

/**
 * 读取金库状态。
 *
 * @param opts.skipCache 构建交易（build-tx）时必须为 true：min_out 是按当前份额价格
 *   推导的，用 5 分钟前的旧价（分母 total_assets 偏小 → 预期产出偏大 → 下限被抬高）
 *   会直接把交易推进 SlippageExceeded。
 */
async function fetchVaultState(env: Env, opts?: { skipCache?: boolean }): Promise<VaultState> {
  if (!opts?.skipCache) {
    const cachedRaw = await env.stateStore?.get(VAULT_STATE_CACHE_KEY);
    const cached = cachedRaw ? JSON.parse(cachedRaw) as VaultStateCached : null;
    // 老格式缓存（bigint 字段缺失/为 number）一律视为失效，重新拉链上
    if (cached && typeof cached.totalAssets === 'string') {
      return {
        mxlpPrice: cached.mxlpPrice,
        circulation: cached.circulation,
        tvlUsdc: cached.tvlUsdc,
        lpVaultAmount: BigInt(cached.lpVaultAmount),
        usdcPoolAmount: BigInt(cached.usdcPoolAmount),
        totalMinted: BigInt(cached.totalMinted),
        totalBurned: BigInt(cached.totalBurned),
        totalAssets: BigInt(cached.totalAssets),
        mxlpTotal: BigInt(cached.mxlpTotal),
      };
    }
  }

  const rpcUrl = getSolanaRpcUrl(env);
  const pdas = getPdas();

  const [manageData, usdcPoolData, lpVaultData] = await getMultipleAccountsData(rpcUrl, [
    pdas.mxlpManage.toBase58(),
    pdas.usdcPool.toBase58(),
    pdas.lpVault.toBase58(),
  ]);

  if (!manageData) throw new Error('MxlpManage account not found on-chain');

  const { totalMinted, totalBurned, totalAssets } = parseMxlpManage(manageData);
  const usdcPoolAmount = usdcPoolData ? parseTokenAccountAmount(usdcPoolData) : 0n;
  const lpVaultAmount = lpVaultData ? parseTokenAccountAmount(lpVaultData) : 0n;

  if (totalBurned > totalMinted) {
    throw new Error('MxlpManage inconsistent: total_burned > total_minted');
  }
  const mxlpTotal = totalMinted - totalBurned;

  // 与链上 purchase_mxlp / redeem_audit 的 fail-closed 校验保持一致：
  // 这两种状态下链上会直接报错，后台没必要报一个不可能成交的价。
  if (mxlpTotal === 0n && totalAssets > 0n) {
    throw new Error('Vault state invalid: assets accounted but no MXLP shares outstanding (VaultAssetsWithoutShares)');
  }
  if (mxlpTotal > 0n && totalAssets === 0n) {
    throw new Error('Vault state invalid: MXLP shares outstanding but no accounted assets (VaultSharesWithoutAssets)');
  }

  // 价格：USDC/MXLP 均为 6 decimals，ratio 即为 human-readable 价格。
  // 空池按链上 1:1 铸造口径记为 1.0。
  const mxlpPrice = mxlpTotal > 0n
    ? Number(totalAssets) / Number(mxlpTotal)
    : 1.0;

  const state: VaultState = {
    mxlpPrice,
    circulation: Number(mxlpTotal) / 10 ** MXLP_DECIMALS,
    tvlUsdc: Number(totalAssets) / 10 ** USDC_DECIMALS,
    lpVaultAmount,
    usdcPoolAmount,
    totalMinted,
    totalBurned,
    totalAssets,
    mxlpTotal,
  };

  const cachePayload: VaultStateCached = {
    mxlpPrice: state.mxlpPrice,
    circulation: state.circulation,
    tvlUsdc: state.tvlUsdc,
    lpVaultAmount: lpVaultAmount.toString(),
    usdcPoolAmount: usdcPoolAmount.toString(),
    totalMinted: totalMinted.toString(),
    totalBurned: totalBurned.toString(),
    totalAssets: totalAssets.toString(),
    mxlpTotal: mxlpTotal.toString(),
  };
  await env.stateStore?.put(VAULT_STATE_CACHE_KEY, JSON.stringify(cachePayload), { expirationTtl: 300 });
  return state;
}

// ================================================================
// 报价 / 滑点下限（整数运算，逐位复刻链上公式）
// ================================================================

/**
 * 申购产出（复刻 purchase_mxlp）：
 *   mxlpTotal == 0 → 1:1（并要求 usdc_amount >= MINIMUM_FIRST_DEPOSIT）
 *   否则 floor(usdc_amount * mxlpTotal / total_assets)
 */
function quotePurchaseMxlpRaw(state: VaultState, usdcLamports: bigint): bigint {
  if (usdcLamports <= 0n) return 0n;
  if (state.mxlpTotal === 0n) return usdcLamports;
  if (state.totalAssets === 0n) return 0n; // 已在 fetchVaultState 拦掉，这里只是防御
  return (usdcLamports * state.mxlpTotal) / state.totalAssets;
}

/**
 * 赎回产出（复刻 redeem_audit）：floor(mxlp_amount * total_assets / mxlpTotal)
 * 注意是 gross —— 链上不知道 REDEEM_FEE_BPS 这回事。
 */
function quoteRedeemUsdcRaw(state: VaultState, mxlpLamports: bigint): bigint {
  if (mxlpLamports <= 0n) return 0n;
  if (state.mxlpTotal === 0n) return 0n;
  return (mxlpLamports * state.totalAssets) / state.mxlpTotal;
}

/**
 * 由预期产出推导滑点下限：floor(expected * (10000 - bps) / 10000)，但至少 1。
 * 绝不返回 0：min_out = 0 等于关掉链上滑点保护。
 */
function slippageFloor(expected: bigint, bps: number): bigint {
  if (expected <= 0n) return 0n;
  const floored = (expected * BigInt(10000 - bps)) / 10000n;
  return floored > 0n ? floored : 1n;
}

/** 容差校验/收敛：非法值直接报错，不静默兜底成 0 */
function normalizeSlippageBps(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new Error('slippageBps must be an integer');
  }
  if (raw < MIN_SLIPPAGE_BPS || raw > MAX_SLIPPAGE_BPS) {
    throw new Error(`slippageBps must be between ${MIN_SLIPPAGE_BPS} and ${MAX_SLIPPAGE_BPS}`);
  }
  return raw;
}

/**
 * 解析调用方传入的「最小单位整数」金额。
 *
 * 只接受十进制整数字符串（/^\d+$/）。刻意不接受 JSON number：
 * 本仓库出过 parseFloat / BigInt 进制不一致导致金额算错的事故，
 * u64 最小单位数值不走 float，也不接受 '0x..' / '1e6' / '1.0' / 带符号。
 */
function parseRawU64Field(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`${field} must be a decimal integer string in base units (e.g. "1000000")`);
  }
  const parsed = BigInt(value);
  if (parsed > 18446744073709551615n) throw new Error(`${field} exceeds u64 range`);
  return parsed;
}

/**
 * 求最终写进指令的 min_out。
 * - 调用方没传 → 服务端按当前链上状态 + 容差推导（永不为 0）
 * - 调用方传了 → 严格校验格式，且不允许高于服务端算出的预期产出（否则必然 revert）
 *   也不允许为 0（显式关掉滑点保护）
 */
function resolveMinOut(
  supplied: unknown,
  expected: bigint,
  bps: number,
  field: string,
): bigint {
  const derived = slippageFloor(expected, bps);
  if (supplied === undefined || supplied === null) return derived;

  const caller = parseRawU64Field(supplied, field);
  if (caller === 0n) {
    throw new Error(`${field} must be > 0 — a zero minimum disables on-chain slippage protection`);
  }
  if (caller > expected) {
    throw new Error(
      `${field} (${caller}) exceeds the current expected output (${expected}); ` +
      'the transaction would fail on-chain with SlippageExceeded',
    );
  }
  return caller;
}

/** 获取用户 MXLP 余额（通过查询 ATA） */
async function getUserMxlpBalance(env: Env, walletAddress: string): Promise<bigint> {
  const rpcUrl = getSolanaRpcUrl(env);
  const pdas = getPdas();
  let userPubkey: PublicKey;
  try {
    userPubkey = new PublicKey(walletAddress);
  } catch {
    return 0n;
  }
  const userMxlpAta = deriveATA(userPubkey, pdas.mxlpMint);
  const data = await getAccountData(rpcUrl, userMxlpAta.toBase58());
  if (!data) return 0n;
  return parseTokenAccountAmount(data);
}

/**
 * 读取用户赎回记录 PDA（待赎回的 MXLP 数量 + 申请时锁定的 USDC 下限）
 *
 * min_usdc_out 是追加字段，mxlp_amount 仍在 offset 40 —— 已对照 IDL 确认，
 * 原有偏移未失效。
 */
async function getUserRedeemRecord(
  env: Env,
  walletAddress: string,
): Promise<{ mxlpAmount: bigint; minUsdcOut: bigint } | null> {
  const rpcUrl = getSolanaRpcUrl(env);
  let userPubkey: PublicKey;
  try {
    userPubkey = new PublicKey(walletAddress);
  } catch {
    return null;
  }
  const redeemRecordPda = deriveRedeemRecord(userPubkey);
  const data = await getAccountData(rpcUrl, redeemRecordPda.toBase58());
  if (!data) return null;
  const record = parseRedeemRecord(data);
  return record.mxlpAmount > 0n ? record : null;
}

// ================================================================
// 积分工具
// ================================================================

/** 确保积分记录存在，不存在则初始化 */
async function ensurePointsRecord(db: ReturnType<typeof drizzle>, walletAddress: string) {
  const existing = await db.select().from(mlpPoints)
    .where(eq(mlpPoints.walletAddress, walletAddress))
    .limit(1);
  if (existing.length === 0) {
    await db.insert(mlpPoints).values({
      walletAddress,
      balance: 0,
      totalEarned: 0,
      totalSpent: 0,
    });
  }
  return existing[0] ?? {
    id: '',
    walletAddress,
    balance: 0,
    totalEarned: 0,
    totalSpent: 0,
    expireAt: null,
    lastCollectedAt: null,
    createdAt: null,
    updatedAt: null,
  };
}

/** 计算持仓积分收益（每持有 1 MXLP 每天 POINTS_PER_MLP_PER_DAY 积分） */
function calcPendingPoints(mlpBalanceLamports: bigint, lastCollectedAt: Date | null): number {
  if (mlpBalanceLamports === 0n) return 0;
  const now = Date.now();
  const since = lastCollectedAt?.getTime() ?? now;
  const daysPassed = (now - since) / (1000 * 60 * 60 * 24);
  if (daysPassed < 0.0001) return 0;
  const mlpHumanReadable = Number(mlpBalanceLamports) / 10 ** MXLP_DECIMALS;
  return Math.floor(mlpHumanReadable * daysPassed * POINTS_PER_MLP_PER_DAY);
}

// ================================================================
// 钱包所有权验证
// ================================================================

/**
 * 验证 Solana 钱包所有权（Ed25519 签名校验）
 *
 * 前端在每次调用写入接口前，用钱包私钥对以下格式的消息进行签名：
 *   "Mullet Auth: {walletAddress} {unixTimestampSeconds}"
 * 并将 64 字节签名以 base64 编码传入。
 *
 * 服务端校验：
 *  1. 时间戳必须在 ±5 分钟内（防重放）
 *  2. 消息中的地址必须与请求体 walletAddress 一致
 *  3. Ed25519 签名必须与公钥（即钱包地址）匹配
 */
async function verifyWalletOwnership(
  walletAddress: string,
  message: string,
  signatureBase64: string,
): Promise<boolean> {
  try {
    // 1. 提取并验证时间戳（5分钟有效期，防重放攻击）
    const parts = message.split(' ');
    const ts = parseInt(parts[parts.length - 1] ?? '0', 10);
    if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) return false;

    // 2. 消息中的地址必须与请求 walletAddress 一致
    if (!message.includes(walletAddress)) return false;

    // 3. 获取 Ed25519 公钥字节（32 bytes from Solana address）
    const pubkeyBytes = new PublicKey(walletAddress).toBytes();

    // 4. 解码 base64 签名（必须为 64 字节 Ed25519 签名）
    const sigBytes = Uint8Array.from(atob(signatureBase64), (ch) => ch.charCodeAt(0));
    if (sigBytes.length !== 64) return false;

    // 5. 使用 Web Crypto API 验证 Ed25519 签名
    const key = await crypto.subtle.importKey(
      'raw',
      pubkeyBytes,
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      sigBytes,
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

// ================================================================
// 交易构建工具
// ================================================================

/**
 * 构建 purchase_mxlp 未签名交易
 * 账户顺序对应 Anchor struct PurchaseMxlp
 */
async function buildPurchaseMxlpTx(
  rpcUrl: string,
  userPubkey: PublicKey,
  usdcAmountLamports: bigint,
  minMxlpOutLamports: bigint,
): Promise<string> {
  const pdas = getPdas();
  const { MXLP_PROGRAM_ID, USDC_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, LP_VAULT_OWNER } = getKeys();
  if (usdcAmountLamports <= 0n) throw new Error('usdcAmount must be > 0');
  if (minMxlpOutLamports <= 0n) throw new Error('min_mxlp_out must be > 0');

  // ABI: purchase_mxlp(usdc_amount: u64, min_mxlp_out: u64)
  const discriminator = await anchorDiscriminator('purchase_mxlp');
  const amountBytes = writeU64LE(usdcAmountLamports);
  const minOutBytes = writeU64LE(minMxlpOutLamports);

  const instructionData = new Uint8Array(
    discriminator.length + amountBytes.length + minOutBytes.length,
  );
  instructionData.set(discriminator, 0);
  instructionData.set(amountBytes, discriminator.length);
  instructionData.set(minOutBytes, discriminator.length + amountBytes.length);

  const userUsdcAta = deriveATA(userPubkey, USDC_MINT);
  const userMxlpAta = deriveATA(userPubkey, pdas.mxlpMint);

  const ix = new TransactionInstruction({
    programId: MXLP_PROGRAM_ID,
    data: Buffer.from(instructionData),
    keys: [
      { pubkey: USDC_MINT,          isSigner: false, isWritable: false }, // usdc_mint
      { pubkey: pdas.mxlpMint,      isSigner: false, isWritable: true  }, // mxlp_mint
      { pubkey: pdas.mxlpManage,    isSigner: false, isWritable: true  }, // mxlp_manage
      { pubkey: pdas.usdcPool,      isSigner: false, isWritable: true  }, // usdc_pool
      { pubkey: pdas.lpVault,       isSigner: false, isWritable: true  }, // lp_vault
      { pubkey: LP_VAULT_OWNER,     isSigner: false, isWritable: false }, // lp_vault_owner
      { pubkey: userUsdcAta,        isSigner: false, isWritable: true  }, // purchase_usdc_account
      { pubkey: userMxlpAta,        isSigner: false, isWritable: true  }, // purchase_mxlp_account (init_if_needed)
      { pubkey: userPubkey,         isSigner: true,  isWritable: true  }, // signer
      { pubkey: TOKEN_PROGRAM_ID,   isSigner: false, isWritable: false }, // token_program
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, // associated_token_program
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, // system_program
    ],
  });

  const blockhash = await getLatestBlockhash(rpcUrl);
  const tx = new Transaction();
  tx.recentBlockhash = blockhash;
  tx.feePayer = userPubkey;
  tx.add(ix);

  return tx.serialize({ requireAllSignatures: false }).toString('base64');
}

/**
 * 构建 redeem_mxlp 未签名交易
 * 账户顺序对应 Anchor struct RedeemMxlp
 */
async function buildRedeemMxlpTx(
  rpcUrl: string,
  userPubkey: PublicKey,
  mxlpAmountLamports: bigint,
  minUsdcOutLamports: bigint,
): Promise<string> {
  const pdas = getPdas();
  const { MXLP_PROGRAM_ID, TOKEN_PROGRAM_ID } = getKeys();
  if (mxlpAmountLamports <= 0n) throw new Error('mlpAmount must be > 0');
  if (minUsdcOutLamports <= 0n) throw new Error('min_usdc_out must be > 0');

  // ABI: redeem_mxlp(mxlp_amount: u64, min_usdc_out: u64)
  // min_usdc_out 会被写进 RedeemRecord，稍后由 redeem_audit 校验实际 USDC 产出。
  const discriminator = await anchorDiscriminator('redeem_mxlp');
  const amountBytes = writeU64LE(mxlpAmountLamports);
  const minOutBytes = writeU64LE(minUsdcOutLamports);

  const instructionData = new Uint8Array(
    discriminator.length + amountBytes.length + minOutBytes.length,
  );
  instructionData.set(discriminator, 0);
  instructionData.set(amountBytes, discriminator.length);
  instructionData.set(minOutBytes, discriminator.length + amountBytes.length);

  const userMxlpAta = deriveATA(userPubkey, pdas.mxlpMint);
  const redeemRecord = deriveRedeemRecord(userPubkey);

  const ix = new TransactionInstruction({
    programId: MXLP_PROGRAM_ID,
    data: Buffer.from(instructionData),
    keys: [
      { pubkey: pdas.mxlpMint,     isSigner: false, isWritable: true  }, // mxlp_mint
      { pubkey: userMxlpAta,       isSigner: false, isWritable: true  }, // redeem_mxlp_account
      { pubkey: pdas.mxlpPool,     isSigner: false, isWritable: true  }, // mxlp_pool
      { pubkey: redeemRecord,      isSigner: false, isWritable: true  }, // redeem_record
      { pubkey: userPubkey,        isSigner: true,  isWritable: true  }, // signer
      { pubkey: TOKEN_PROGRAM_ID,  isSigner: false, isWritable: false }, // token_program
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, // system_program
    ],
  });

  const blockhash = await getLatestBlockhash(rpcUrl);
  const tx = new Transaction();
  tx.recentBlockhash = blockhash;
  tx.feePayer = userPubkey;
  tx.add(ix);

  return tx.serialize({ requireAllSignatures: false }).toString('base64');
}

/**
 * 构建 redeem_audit 交易并使用服务器钱包签名提交
 * (用于取消赎回 audit=false 或后台审核 audit=true)
 * 使用 Privy 服务器钱包（LB_LD_AUTH_ID）签名
 */
async function executeRedeemAudit(
  env: Env,
  userWalletAddress: string,
  audit: boolean,
): Promise<string> {
  const rpcUrl = getSolanaRpcUrl(env);
  const pdas = getPdas();
  const { MXLP_PROGRAM_ID, USDC_MINT, TOKEN_PROGRAM_ID } = getKeys();

  let userPubkey: PublicKey;
  try {
    userPubkey = new PublicKey(userWalletAddress);
  } catch {
    throw new Error('Invalid wallet address');
  }

  const serverWalletAddress = env.LB_LD_SOL_ADDRESS;
  if (!serverWalletAddress) throw new Error('Server wallet not configured (LB_LD_SOL_ADDRESS)');
  const serverWalletId = env.LB_LD_AUTH_ID;
  if (!serverWalletId) throw new Error('Server wallet ID not configured (LB_LD_AUTH_ID)');

  let serverPubkey: PublicKey;
  try {
    serverPubkey = new PublicKey(serverWalletAddress);
  } catch {
    throw new Error('Invalid server wallet address');
  }

  const discriminator = await anchorDiscriminator('redeem_audit');

  // Instruction data: discriminator (8) + redeem_address (32 bytes Pubkey) + audit (1 byte bool)
  const instructionData = new Uint8Array(8 + 32 + 1);
  instructionData.set(discriminator, 0);
  instructionData.set(userPubkey.toBytes(), 8);
  instructionData[40] = audit ? 1 : 0;

  const userUsdcAta = deriveATA(userPubkey, USDC_MINT);
  const userMxlpAta = deriveATA(userPubkey, pdas.mxlpMint);
  const redeemRecord = deriveRedeemRecord(userPubkey);

  const ix = new TransactionInstruction({
    programId: MXLP_PROGRAM_ID,
    data: Buffer.from(instructionData),
    keys: [
      { pubkey: USDC_MINT,             isSigner: false, isWritable: true  }, // usdc_mint
      { pubkey: pdas.mxlpMint,         isSigner: false, isWritable: true  }, // mxlp_mint
      { pubkey: pdas.mxlpManage,       isSigner: false, isWritable: true  }, // mxlp_manage
      { pubkey: pdas.usdcPool,         isSigner: false, isWritable: true  }, // usdc_pool
      { pubkey: pdas.mxlpPool,         isSigner: false, isWritable: true  }, // mxlp_pool
      { pubkey: userUsdcAta,           isSigner: false, isWritable: true  }, // redeem_usdc_account
      { pubkey: userMxlpAta,           isSigner: false, isWritable: true  }, // redeem_mxlp_account
      { pubkey: redeemRecord,          isSigner: false, isWritable: true  }, // redeem_record
      { pubkey: pdas.lpVault,          isSigner: false, isWritable: true  }, // lp_vault
      { pubkey: serverPubkey,          isSigner: true,  isWritable: true  }, // signer (server)
      { pubkey: TOKEN_PROGRAM_ID,      isSigner: false, isWritable: false }, // token_program
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, // system_program
    ],
  });

  const blockhash = await getLatestBlockhash(rpcUrl);
  const tx = new Transaction();
  tx.recentBlockhash = blockhash;
  tx.feePayer = serverPubkey;
  tx.add(ix);

  // 使用 Privy Node 客户端签名并发送
  const { PrivyClient } = await import('@privy-io/node');
  const privy = new PrivyClient({
    appId: env.PRIVY_APP_ID ?? '',
    appSecret: env.PRIVY_APP_SECRET ?? '',
  });

  const serialized = tx.serialize({ requireAllSignatures: false }).toString('base64');

  const result = await (privy.wallets() as any).solana().signAndSendTransaction({
    walletId: serverWalletId,
    network: { rpcUrl, cluster: 'devnet' },
    transaction: serialized,
  });

  return (result as any).hash ?? (result as any).signature ?? '';
}

// ================================================================
// 路由
// ================================================================

const app = new Hono<{ Bindings: Env }>();

/**
 * 写接口总闸（默认关闭）。
 *
 * 为什么需要：合约源码的 declare_id! 已经换成 3K1FyDbY62pb…，账户布局也变了
 * （MxlpManage +total_assets、RedeemRecord +min_usdc_out），而本文件指向的
 * 8KYGPUeMKA8v… 上跑的还是旧程序。在新程序部署 + 程序 ID / OWNER / usdc-pool
 * 注资三件事对齐之前，任何构建出来的交易都注定 revert
 * （InstructionDidNotDeserialize / NotOwner / 余额不足）。
 * 与其吐一笔必然失败的交易让用户去烧手续费，不如直接 503 说清楚。
 *
 * 约定沿用仓库既有写法：显式 'true' 才开（对比 MPC_SIGN_PAYOUT_ENABLED）。
 * TODO(coordinator)：在 src/index.ts 的 Env 里补 `VAULT_MLP_ENABLED?: string;`，
 * 之后这里的 cast 就可以去掉。
 */
function vaultMlpWritesEnabled(env: Env): boolean {
  return (env as unknown as Record<string, string | undefined>).VAULT_MLP_ENABLED === 'true';
}

const VAULT_MLP_DISABLED_MESSAGE =
  'MXLP vault writes are disabled (VAULT_MLP_ENABLED != "true"). The deployed mxlp-swap program ' +
  'does not match the current contract source (program id / account layout drift), so purchase and ' +
  'redeem transactions would revert on-chain.';

/** 写接口守卫：申购/赎回/取消 —— 只读接口不受影响 */
app.use('/subscribe/build-tx', async (c, next) => {
  if (!vaultMlpWritesEnabled(c.env)) return c.json({ error: VAULT_MLP_DISABLED_MESSAGE }, 503);
  await next();
});
app.use('/subscribe/confirm', async (c, next) => {
  if (!vaultMlpWritesEnabled(c.env)) return c.json({ error: VAULT_MLP_DISABLED_MESSAGE }, 503);
  await next();
});
app.use('/redeem/build-tx', async (c, next) => {
  if (!vaultMlpWritesEnabled(c.env)) return c.json({ error: VAULT_MLP_DISABLED_MESSAGE }, 503);
  await next();
});
app.use('/redeem/confirm', async (c, next) => {
  if (!vaultMlpWritesEnabled(c.env)) return c.json({ error: VAULT_MLP_DISABLED_MESSAGE }, 503);
  await next();
});
app.use('/redeem/cancel', async (c, next) => {
  if (!vaultMlpWritesEnabled(c.env)) return c.json({ error: VAULT_MLP_DISABLED_MESSAGE }, 503);
  await next();
});

// ----------------------------------------------------------------
// GET /info — 金库公开信息（TVL、APY、流通量、价格）
// ----------------------------------------------------------------
app.get('/info', async (c) => {
  try {
    const state = await fetchVaultState(c.env);

    // APY：从 D1 读最新一条，没有则使用估算值
    let apy = 0.08; // 默认 8%
    if (c.env.D1_SAFEHERON_DATABASE) {
      const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
      const apyRow = await db.select()
        .from(mlpApyData)
        .where(eq(mlpApyData.protocol, 'mxlp'))
        .orderBy(desc(mlpApyData.timestamp))
        .limit(1);
      const [apyRowFirst] = apyRow;
      if (apyRowFirst) apy = apyRowFirst.netApy;
    }

    return c.json({
      // TVL / 价格一律取链上记账口径（MxlpManage.total_assets），与结算价一致
      tvl: state.tvlUsdc,
      apy,
      circulation: state.circulation,
      mlpPrice: state.mxlpPrice,
      accountedAssetsUsdc: state.tvlUsdc,
      // 以下两项是 token account 的实时余额，仅供运维观测（可能与记账值不等：
      // 有人直接 SPL 转账进池子、或 usdc-pool 尚未注资）。不参与定价。
      lpVaultUsdc: Number(state.lpVaultAmount) / 10 ** USDC_DECIMALS,
      redeemPoolUsdc: Number(state.usdcPoolAmount) / 10 ** USDC_DECIMALS,
      writesEnabled: vaultMlpWritesEnabled(c.env),
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /historical — 历史 TVL / 价格（?days=30|60|90）
// ----------------------------------------------------------------
app.get('/historical', async (c) => {
  const days = parseInt(c.req.query('days') ?? '30', 10) || 30;
  const type = c.req.query('type') ?? 'both'; // tvl | price | both

  if (!c.env.D1_SAFEHERON_DATABASE) {
    return c.json({ error: 'Database not available' }, 503);
  }
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
  const since = Date.now() - days * 24 * 60 * 60 * 1000;

  const rows = await db.select()
    .from(mlpApyData)
    .where(
      and(
        eq(mlpApyData.protocol, 'mxlp'),
        sql`${mlpApyData.timestamp} >= ${since}`,
      ),
    )
    .orderBy(asc(mlpApyData.timestamp));

  const tvlRows = await db.select()
    .from(mlpTvlData)
    .where(
      and(
        eq(mlpTvlData.protocol, 'mxlp'),
        sql`${mlpTvlData.timestamp} >= ${since}`,
      ),
    )
    .orderBy(asc(mlpTvlData.timestamp));

  return c.json({
    tvl: tvlRows.map((r) => ({ timestamp: r.timestamp, value: r.tvlUsd })),
    apy: rows.map((r) => ({ timestamp: r.timestamp, value: r.netApy })),
    days,
  });
});

// ----------------------------------------------------------------
// GET /position — 用户持仓
// ----------------------------------------------------------------
app.get('/position', async (c) => {
  const walletAddress = c.req.query('walletAddress');
  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);

  try {
    const [state, mlpBalanceLamports] = await Promise.all([
      fetchVaultState(c.env),
      getUserMxlpBalance(c.env, walletAddress),
    ]);

    const mlpBalance = Number(mlpBalanceLamports) / 10 ** MXLP_DECIMALS;
    const positionValueUsdc = mlpBalance * state.mxlpPrice;

    // 从 D1 计算成本均价和收益
    let costPrice = state.mxlpPrice;
    let totalInvested = 0;
    let earnings = 0;
    let pendingRedeem = 0;

    if (c.env.D1_SAFEHERON_DATABASE) {
      const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
      const txs = await db.select()
        .from(mlpVaultTransactions)
        .where(
          and(
            eq(mlpVaultTransactions.walletAddress, walletAddress),
            eq(mlpVaultTransactions.status, 'confirmed'),
            inArray(mlpVaultTransactions.txType, ['subscribe', 'redeem']),
          ),
        )
        .orderBy(asc(mlpVaultTransactions.createdAt));

      let totalMlpBought = 0;
      let totalUsdcSpent = 0;
      for (const tx of txs) {
        if (tx.txType === 'subscribe' && tx.usdcAmount && tx.mlpAmount) {
          totalMlpBought += Number(tx.mlpAmount) / 10 ** MXLP_DECIMALS;
          totalUsdcSpent += Number(tx.usdcAmount) / 10 ** USDC_DECIMALS;
        }
      }
      if (totalMlpBought > 0) {
        costPrice = totalUsdcSpent / totalMlpBought;
        totalInvested = totalUsdcSpent;
        earnings = positionValueUsdc - totalUsdcSpent * (mlpBalance / totalMlpBought);
      }
    }

    // 检查是否有待赎回记录
    const redeemRecord = await getUserRedeemRecord(c.env, walletAddress);
    let pendingRedeemMinUsdc = 0;
    if (redeemRecord !== null) {
      pendingRedeem = Number(redeemRecord.mxlpAmount) / 10 ** MXLP_DECIMALS;
      pendingRedeemMinUsdc = Number(redeemRecord.minUsdcOut) / 10 ** USDC_DECIMALS;
    }

    return c.json({
      walletAddress,
      mlpBalance,
      mlpBalanceLamports: mlpBalanceLamports.toString(),
      positionValueUsdc,
      costPrice,
      currentPrice: state.mxlpPrice,
      earnings,
      totalInvested,
      pendingRedeemMlp: pendingRedeem,
      // 申请赎回时锁进 RedeemRecord 的 USDC 下限（redeem_audit 通过时链上校验）
      pendingRedeemMinUsdc,
      hasPendingRedeem: pendingRedeem > 0,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// POST /subscribe/quote — 申购预估
// ----------------------------------------------------------------
app.post('/subscribe/quote', async (c) => {
  const body = await c.req.json() as {
    walletAddress?: string;
    usdcAmount: number;   // human-readable
    slippageBps?: number;
  };

  const { walletAddress, usdcAmount } = body;
  if (!usdcAmount || usdcAmount <= 0) return c.json({ error: 'usdcAmount required' }, 400);

  let slippageBps: number;
  try {
    slippageBps = normalizeSlippageBps(body.slippageBps, DEFAULT_SUBSCRIBE_SLIPPAGE_BPS);
  } catch (err: any) {
    return c.json({ error: err.message }, 400);
  }

  try {
    const state = await fetchVaultState(c.env);
    const usdcLamports = BigInt(Math.round(usdcAmount * 10 ** USDC_DECIMALS));

    // 首笔申购（空池）链上有最小额门槛，先在这里给出明确报错
    if (state.mxlpTotal === 0n && usdcLamports < MINIMUM_FIRST_DEPOSIT) {
      return c.json({
        error: `First deposit must be at least ${Number(MINIMUM_FIRST_DEPOSIT) / 10 ** USDC_DECIMALS} USDC (on-chain FirstDepositTooSmall)`,
      }, 400);
    }

    // 整数运算复刻链上公式，再套容差 → 得到 min_mxlp_out（永不为 0）
    const expectedMlpLamports = quotePurchaseMxlpRaw(state, usdcLamports);
    if (expectedMlpLamports === 0n) {
      return c.json({ error: 'Deposit too small for the current share price (on-chain ZeroSharesMinted)' }, 400);
    }
    const minMlpLamports = slippageFloor(expectedMlpLamports, slippageBps);

    // 积分信息
    let pointsBalance = 0;
    if (walletAddress && c.env.D1_SAFEHERON_DATABASE) {
      const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
      const pts = await db.select().from(mlpPoints)
        .where(eq(mlpPoints.walletAddress, walletAddress)).limit(1);
      const [firstPts] = pts;
      if (firstPts) pointsBalance = firstPts.balance;
    }

    return c.json({
      usdcAmount,
      mlpPrice: state.mxlpPrice,
      expectedMlp: Number(expectedMlpLamports) / 10 ** MXLP_DECIMALS,
      minMlp: Number(minMlpLamports) / 10 ** MXLP_DECIMALS,
      // 最小单位整数字符串 —— 原样回传给 /subscribe/build-tx 的 minMlpAmountLamports
      expectedMlpLamports: expectedMlpLamports.toString(),
      minMlpAmountLamports: minMlpLamports.toString(),
      slippageBps,
      pointsBalance,
      estimatedGasUsdc: 0.002, // ~0.002 USDC gas
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// POST /subscribe/build-tx — 构建申购交易
// ----------------------------------------------------------------
app.post('/subscribe/build-tx', async (c) => {
  const body = await c.req.json() as {
    walletAddress: string;
    usdcAmount: number; // human-readable
    slippageBps?: number;
    /** 可选覆盖：min_mxlp_out，最小单位十进制整数字符串。不传则服务端按当前链上状态推导 */
    minMlpAmountLamports?: string;
  };

  const { walletAddress, usdcAmount } = body;
  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);
  if (!usdcAmount || usdcAmount <= 0) return c.json({ error: 'usdcAmount must be > 0' }, 400);

  let slippageBps: number;
  try {
    slippageBps = normalizeSlippageBps(body.slippageBps, DEFAULT_SUBSCRIBE_SLIPPAGE_BPS);
  } catch (err: any) {
    return c.json({ error: err.message }, 400);
  }

  try {
    const userPubkey = new PublicKey(walletAddress);
    const usdcLamports = BigInt(Math.round(usdcAmount * 10 ** USDC_DECIMALS));
    const rpcUrl = getSolanaRpcUrl(c.env);

    // skipCache：min_out 必须基于当前份额价格，旧缓存价会把下限抬高到必然 revert
    const state = await fetchVaultState(c.env, { skipCache: true });

    if (state.mxlpTotal === 0n && usdcLamports < MINIMUM_FIRST_DEPOSIT) {
      return c.json({
        error: `First deposit must be at least ${Number(MINIMUM_FIRST_DEPOSIT) / 10 ** USDC_DECIMALS} USDC (on-chain FirstDepositTooSmall)`,
      }, 400);
    }

    const expectedMlpLamports = quotePurchaseMxlpRaw(state, usdcLamports);
    if (expectedMlpLamports === 0n) {
      return c.json({ error: 'Deposit too small for the current share price (on-chain ZeroSharesMinted)' }, 400);
    }

    let minMlpLamports: bigint;
    try {
      minMlpLamports = resolveMinOut(
        body.minMlpAmountLamports,
        expectedMlpLamports,
        slippageBps,
        'minMlpAmountLamports',
      );
    } catch (err: any) {
      return c.json({ error: err.message }, 400);
    }

    const serializedTx = await buildPurchaseMxlpTx(
      rpcUrl,
      userPubkey,
      usdcLamports,
      minMlpLamports,
    );

    return c.json({
      transaction: serializedTx,
      expectedMlp: Number(expectedMlpLamports) / 10 ** MXLP_DECIMALS,
      minMlp: Number(minMlpLamports) / 10 ** MXLP_DECIMALS,
      expectedMlpLamports: expectedMlpLamports.toString(),
      minMlpAmountLamports: minMlpLamports.toString(),
      mlpPrice: state.mxlpPrice,
      usdcAmount,
      slippageBps,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// POST /subscribe/confirm — 前端提交链上签名后记录
// ----------------------------------------------------------------
app.post('/subscribe/confirm', async (c) => {
  const body = await c.req.json() as {
    walletAddress: string;
    signature: string;
    usdcAmount?: number;
    mlpAmount?: number;
    mlpPrice?: number;
    settlementType?: string;
    pointsConsumed?: number;
    authMessage?: string;
    authSignature?: string;
  };

  const { walletAddress, signature } = body;
  if (!walletAddress || !signature) {
    return c.json({ error: 'walletAddress and signature required' }, 400);
  }

  if (!body.authMessage || !body.authSignature) {
    return c.json({ error: 'Wallet ownership proof required (authMessage, authSignature)' }, 401);
  }
  if (!(await verifyWalletOwnership(walletAddress, body.authMessage, body.authSignature))) {
    return c.json({ error: 'Wallet ownership verification failed' }, 403);
  }

  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ error: 'Database not available' }, 503);
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);

  const row = await db.insert(mlpVaultTransactions).values({
    walletAddress,
    txType: 'subscribe',
    status: 'confirmed',
    signature,
    usdcAmount: body.usdcAmount != null ? String(Math.round(body.usdcAmount * 10 ** USDC_DECIMALS)) : null,
    mlpAmount: body.mlpAmount != null ? String(Math.round(body.mlpAmount * 10 ** MXLP_DECIMALS)) : null,
    mlpPrice: body.mlpPrice,
    settlementType: body.settlementType,
    pointsConsumed: body.pointsConsumed ?? 0,
  }).returning();

  // 扣除积分（如果使用了积分）
  if ((body.pointsConsumed ?? 0) > 0) {
    const pts = await db.select().from(mlpPoints)
      .where(eq(mlpPoints.walletAddress, walletAddress)).limit(1);
    const [currentPts] = pts;
    if (currentPts && currentPts.balance >= (body.pointsConsumed ?? 0)) {
      await db.update(mlpPoints)
        .set({
          balance: currentPts.balance - (body.pointsConsumed ?? 0),
          totalSpent: currentPts.totalSpent + (body.pointsConsumed ?? 0),
          updatedAt: new Date(),
        })
        .where(eq(mlpPoints.walletAddress, walletAddress));
      await db.insert(mlpPointsRecords).values({
        walletAddress,
        type: 'spend',
        amount: body.pointsConsumed ?? 0,
        source: 'subscribe_use',
        relatedTxId: row[0]?.id,
        description: '申购 MXLP 使用积分',
      });
    }
  }

  return c.json({ success: true, txId: row[0]?.id });
});

// ----------------------------------------------------------------
// POST /redeem/quote — 赎回预估
// ----------------------------------------------------------------
app.post('/redeem/quote', async (c) => {
  const body = await c.req.json() as {
    walletAddress?: string;
    mlpAmount: number; // human-readable
    slippageBps?: number;
  };

  const { mlpAmount } = body;
  if (!mlpAmount || mlpAmount <= 0) return c.json({ error: 'mlpAmount required' }, 400);

  let slippageBps: number;
  try {
    slippageBps = normalizeSlippageBps(body.slippageBps, DEFAULT_REDEEM_SLIPPAGE_BPS);
  } catch (err: any) {
    return c.json({ error: err.message }, 400);
  }

  try {
    const state = await fetchVaultState(c.env);
    const mxlpLamports = BigInt(Math.round(mlpAmount * 10 ** MXLP_DECIMALS));

    // 链上 redeem_audit 付出的是 gross（不知道 REDEEM_FEE_BPS），
    // 所以 min_usdc_out 只能从 gross 推导。
    const grossUsdcLamports = quoteRedeemUsdcRaw(state, mxlpLamports);
    if (grossUsdcLamports === 0n) {
      return c.json({ error: 'Redeem amount too small for the current share price (on-chain ZeroAmount)' }, 400);
    }
    const minUsdcLamports = slippageFloor(grossUsdcLamports, slippageBps);

    const grossUsdc = Number(grossUsdcLamports) / 10 ** USDC_DECIMALS;
    const feeUsdc = grossUsdc * (REDEEM_FEE_BPS / 10000);
    const netUsdc = grossUsdc - feeUsdc;

    // 价格影响（赎回导致的流通量变化对价格的影响）
    const newCirculation = Math.max(0, state.circulation - mlpAmount);
    const priceImpact = state.circulation > 0
      ? ((state.circulation - newCirculation) / state.circulation) * 100
      : 0;

    return c.json({
      mlpAmount,
      mlpPrice: state.mxlpPrice,
      grossUsdc,
      feeUsdc,
      feeRate: REDEEM_FEE_BPS / 10000,
      netUsdc,
      priceImpact,
      // 最小单位整数字符串 —— 原样回传给 /redeem/build-tx 的 minUsdcAmountLamports
      grossUsdcLamports: grossUsdcLamports.toString(),
      minUsdcAmountLamports: minUsdcLamports.toString(),
      slippageBps,
      estimatedGasUsdc: 0.002,
      // redeem_audit 是从 usdc-pool PDA 付款的，而合约里没有任何指令给这个 PDA 注资。
      // 池子不够时申请可以提交、审核那一步才会失败，所以这里先把余额暴露出来。
      redeemPoolUsdc: Number(state.usdcPoolAmount) / 10 ** USDC_DECIMALS,
      redeemPoolSufficient: state.usdcPoolAmount >= grossUsdcLamports,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// POST /redeem/build-tx — 构建赎回交易
// ----------------------------------------------------------------
app.post('/redeem/build-tx', async (c) => {
  const body = await c.req.json() as {
    walletAddress: string;
    mlpAmount: number; // human-readable
    slippageBps?: number;
    /** 可选覆盖：min_usdc_out，最小单位十进制整数字符串。不传则服务端按当前链上状态推导 */
    minUsdcAmountLamports?: string;
  };

  const { walletAddress, mlpAmount } = body;
  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);
  if (!mlpAmount || mlpAmount <= 0) return c.json({ error: 'mlpAmount must be > 0' }, 400);

  let slippageBps: number;
  try {
    slippageBps = normalizeSlippageBps(body.slippageBps, DEFAULT_REDEEM_SLIPPAGE_BPS);
  } catch (err: any) {
    return c.json({ error: err.message }, 400);
  }

  try {
    const userPubkey = new PublicKey(walletAddress);
    const mxlpLamports = BigInt(Math.round(mlpAmount * 10 ** MXLP_DECIMALS));
    const rpcUrl = getSolanaRpcUrl(c.env);

    // skipCache：见 /subscribe/build-tx 里的说明
    const state = await fetchVaultState(c.env, { skipCache: true });

    const grossUsdcLamports = quoteRedeemUsdcRaw(state, mxlpLamports);
    if (grossUsdcLamports === 0n) {
      return c.json({ error: 'Redeem amount too small for the current share price (on-chain ZeroAmount)' }, 400);
    }

    let minUsdcLamports: bigint;
    try {
      minUsdcLamports = resolveMinOut(
        body.minUsdcAmountLamports,
        grossUsdcLamports,
        slippageBps,
        'minUsdcAmountLamports',
      );
    } catch (err: any) {
      return c.json({ error: err.message }, 400);
    }

    const serializedTx = await buildRedeemMxlpTx(
      rpcUrl,
      userPubkey,
      mxlpLamports,
      minUsdcLamports,
    );

    const grossUsdc = Number(grossUsdcLamports) / 10 ** USDC_DECIMALS;
    const feeUsdc = grossUsdc * (REDEEM_FEE_BPS / 10000);

    return c.json({
      transaction: serializedTx,
      mlpAmount,
      mlpPrice: state.mxlpPrice,
      estimatedUsdc: grossUsdc - feeUsdc,
      feeUsdc,
      grossUsdcLamports: grossUsdcLamports.toString(),
      // 写进 RedeemRecord.min_usdc_out 的下限（gross 口径，链上审核时校验）
      minUsdcAmountLamports: minUsdcLamports.toString(),
      slippageBps,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// POST /redeem/confirm — 赎回申请提交后回调
// ----------------------------------------------------------------
app.post('/redeem/confirm', async (c) => {
  const body = await c.req.json() as {
    walletAddress: string;
    signature: string;
    mlpAmount?: number;
    mlpPrice?: number;
    authMessage?: string;
    authSignature?: string;
  };

  const { walletAddress, signature } = body;
  if (!walletAddress || !signature) {
    return c.json({ error: 'walletAddress and signature required' }, 400);
  }

  if (!body.authMessage || !body.authSignature) {
    return c.json({ error: 'Wallet ownership proof required (authMessage, authSignature)' }, 401);
  }
  if (!(await verifyWalletOwnership(walletAddress, body.authMessage, body.authSignature))) {
    return c.json({ error: 'Wallet ownership verification failed' }, 403);
  }

  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ error: 'Database not available' }, 503);
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);

  const row = await db.insert(mlpVaultTransactions).values({
    walletAddress,
    txType: 'redeem',
    status: 'pending', // 赎回需要等待服务器审核
    signature,
    mlpAmount: body.mlpAmount != null ? String(Math.round(body.mlpAmount * 10 ** MXLP_DECIMALS)) : null,
    mlpPrice: body.mlpPrice,
  }).returning();

  return c.json({ success: true, txId: row[0]?.id, status: 'pending' });
});

// ----------------------------------------------------------------
// POST /redeem/cancel — 取消赎回（服务器执行 redeem_audit(false)）
// ----------------------------------------------------------------
app.post('/redeem/cancel', async (c) => {
  const body = await c.req.json() as {
    walletAddress: string;
    authMessage?: string;
    authSignature?: string;
  };
  const { walletAddress } = body;
  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);

  if (!body.authMessage || !body.authSignature) {
    return c.json({ error: 'Wallet ownership proof required (authMessage, authSignature)' }, 401);
  }
  if (!(await verifyWalletOwnership(walletAddress, body.authMessage, body.authSignature))) {
    return c.json({ error: 'Wallet ownership verification failed' }, 403);
  }

  try {
    // 检查是否有待赎回记录
    const pendingRecord = await getUserRedeemRecord(c.env, walletAddress);
    if (pendingRecord === null) {
      return c.json({ error: 'No pending redeem record found' }, 404);
    }
    const pendingLamports = pendingRecord.mxlpAmount;

    const signature = await executeRedeemAudit(c.env, walletAddress, false);

    // 记录取消操作
    if (c.env.D1_SAFEHERON_DATABASE) {
      const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
      await db.insert(mlpVaultTransactions).values({
        walletAddress,
        txType: 'cancel_redeem',
        status: 'confirmed',
        signature,
        mlpAmount: pendingLamports.toString(),
      });

      // 将相应赎回记录标记为取消
      await db.update(mlpVaultTransactions)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            eq(mlpVaultTransactions.walletAddress, walletAddress),
            eq(mlpVaultTransactions.txType, 'redeem'),
            eq(mlpVaultTransactions.status, 'pending'),
          ),
        );
    }

    return c.json({
      success: true,
      signature,
      returnedMlp: Number(pendingLamports) / 10 ** MXLP_DECIMALS,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ----------------------------------------------------------------
// GET /transactions — 用户交易历史
// ----------------------------------------------------------------
app.get('/transactions', async (c) => {
  const walletAddress = c.req.query('walletAddress');
  const txType = c.req.query('type');   // subscribe | redeem | cancel_redeem
  const page = parseInt(c.req.query('page') ?? '1', 10) || 1;
  const limit = Math.min(parseInt(c.req.query('limit') ?? '20', 10) || 20, 100);
  const offset = (page - 1) * limit;

  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);
  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ error: 'Database not available' }, 503);

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);

  const conditions = [eq(mlpVaultTransactions.walletAddress, walletAddress)];
  if (txType && ['subscribe', 'redeem', 'cancel_redeem'].includes(txType)) {
    conditions.push(eq(mlpVaultTransactions.txType, txType as 'subscribe' | 'redeem' | 'cancel_redeem'));
  }

  const [rows, countRows] = await Promise.all([
    db.select().from(mlpVaultTransactions)
      .where(and(...conditions))
      .orderBy(desc(mlpVaultTransactions.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ count: sql<number>`count(*)` }).from(mlpVaultTransactions)
      .where(and(...conditions)),
  ]);

  const total = countRows[0]?.count ?? 0;

  return c.json({
    list: rows.map((r) => ({
      id: r.id,
      txType: r.txType,
      status: r.status,
      usdcAmount: r.usdcAmount ? Number(r.usdcAmount) / 10 ** USDC_DECIMALS : null,
      mlpAmount: r.mlpAmount ? Number(r.mlpAmount) / 10 ** MXLP_DECIMALS : null,
      mlpPrice: r.mlpPrice,
      fee: r.fee,
      signature: r.signature,
      settlementType: r.settlementType,
      createdAt: r.createdAt,
    })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

// ----------------------------------------------------------------
// GET /points — 积分余额
// ----------------------------------------------------------------
app.get('/points', async (c) => {
  const walletAddress = c.req.query('walletAddress');
  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);
  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ error: 'Database not available' }, 503);

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
  const pts = await db.select().from(mlpPoints)
    .where(eq(mlpPoints.walletAddress, walletAddress)).limit(1);

  // 计算待领取积分
  let mlpBalanceLamports = 0n;
  try {
    mlpBalanceLamports = await getUserMxlpBalance(c.env, walletAddress);
  } catch { /* ignore */ }

  const balance = pts[0]?.balance ?? 0;
  const lastCollectedAt = pts[0]?.lastCollectedAt ?? null;
  const pendingPoints = calcPendingPoints(mlpBalanceLamports, lastCollectedAt);

  return c.json({
    walletAddress,
    balance,
    pendingPoints,
    totalEarned: pts[0]?.totalEarned ?? 0,
    totalSpent: pts[0]?.totalSpent ?? 0,
    expireAt: pts[0]?.expireAt ?? null,
    lastCollectedAt,
  });
});

// ----------------------------------------------------------------
// POST /points/collect — 领取持仓积分
// ----------------------------------------------------------------
app.post('/points/collect', async (c) => {
  const body = await c.req.json() as {
    walletAddress: string;
    authMessage?: string;
    authSignature?: string;
  };
  const { walletAddress } = body;
  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);

  if (!body.authMessage || !body.authSignature) {
    return c.json({ error: 'Wallet ownership proof required (authMessage, authSignature)' }, 401);
  }
  if (!(await verifyWalletOwnership(walletAddress, body.authMessage, body.authSignature))) {
    return c.json({ error: 'Wallet ownership verification failed' }, 403);
  }

  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ error: 'Database not available' }, 503);

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);

  let mlpBalanceLamports = 0n;
  try {
    mlpBalanceLamports = await getUserMxlpBalance(c.env, walletAddress);
  } catch { /* ignore on-chain fetch failures */ }

  const pts = await ensurePointsRecord(db, walletAddress);
  const pendingPoints = calcPendingPoints(mlpBalanceLamports, pts.lastCollectedAt ?? null as Date | null);

  if (pendingPoints === 0) {
    return c.json({ success: true, collected: 0, balance: pts.balance, message: 'No points to collect' });
  }

  const newBalance = pts.balance + pendingPoints;
  const expireAtMs = Date.now() + 90 * 24 * 60 * 60 * 1000; // 90 天后过期
  const expireAt = new Date(expireAtMs);

  await db.update(mlpPoints)
    .set({
      balance: newBalance,
      totalEarned: pts.totalEarned + pendingPoints,
      lastCollectedAt: new Date(),
      expireAt,
      updatedAt: new Date(),
    })
    .where(eq(mlpPoints.walletAddress, walletAddress));

  await db.insert(mlpPointsRecords).values({
    walletAddress,
    type: 'earn',
    amount: pendingPoints,
    source: 'holding_reward',
    description: `持仓 ${(Number(mlpBalanceLamports) / 10 ** MXLP_DECIMALS).toFixed(2)} MXLP 领取积分`,
    expireAt: expireAt,
  });

  return c.json({ success: true, collected: pendingPoints, balance: newBalance });
});

// ----------------------------------------------------------------
// GET /points/records — 积分明细
// ----------------------------------------------------------------
app.get('/points/records', async (c) => {
  const walletAddress = c.req.query('walletAddress');
  const type = c.req.query('type'); // earn | spend
  const page = parseInt(c.req.query('page') ?? '1', 10) || 1;
  const limit = Math.min(parseInt(c.req.query('limit') ?? '20', 10) || 20, 100);
  const offset = (page - 1) * limit;

  if (!walletAddress) return c.json({ error: 'walletAddress required' }, 400);
  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ error: 'Database not available' }, 503);

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
  const conditions = [eq(mlpPointsRecords.walletAddress, walletAddress)];
  if (type === 'earn' || type === 'spend') {
    conditions.push(eq(mlpPointsRecords.type, type));
  }

  const [rows, countRows] = await Promise.all([
    db.select().from(mlpPointsRecords)
      .where(and(...conditions))
      .orderBy(desc(mlpPointsRecords.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ count: sql<number>`count(*)` }).from(mlpPointsRecords)
      .where(and(...conditions)),
  ]);

  const total = countRows[0]?.count ?? 0;

  return c.json({
    list: rows,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

export default app;
