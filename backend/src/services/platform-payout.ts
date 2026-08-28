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
import { transferMusd, getUserMusdWallet } from './musd';
import { createTransactionService } from './safeheron/transaction.service';
import { createMpcSignEd25519, pollMpcSignSig, isMpcSignNotEnabled } from './safeheron/mpcsign.service';
import {
  claimMpcPayoutBroadcast,
  expireMpcPayoutIntentIfNeverBroadcast,
  getMpcPayoutIntent,
  markMpcPayoutIntent,
  markMpcPayoutIntentsByTxKey,
  prepareMpcPayoutIntent,
  resetMpcPayoutIntentAfterRpcRejection,
  type MpcPayoutMessageMode,
} from './safeheron/mpc-payout-intent';
import { recordMusdTx } from './musd-tx-log';
import {
  AmountError,
  MUSD_DECIMALS,
  formatBaseUnitsFixed,
  parseDecimalAmount,
  parseMicroAmount,
} from '../utils/amount';

/**
 * MUSD 监控页「交易记录」type 分类，跟 classifyMusdTxTypes 里按平台钱包地址分类的规则对齐。
 * bizType='adjustment'（资金调账，法币入金/出金之外的人工调账）优先于钱包类型判断——
 * 调账和法币入金/出金共用同一个 MUSD_MANAGER 钱包，仅凭地址无法区分，必须靠调用方
 * 传入的 bizType 才能正确落 'adjustment' 而不是被地址规则误判成 'issue'/'recycle'。
 */
function payoutTypeForWallet(
  walletType: PlatformWalletType,
  bizType?: string | null,
): 'issue' | 'trade_settlement' | 'agent_rebate' | 'activity' | 'adjustment' {
  if (bizType === 'adjustment') return 'adjustment';
  if (walletType === PlatformWalletType.MUSD_AGENT) return 'agent_rebate';
  if (walletType === PlatformWalletType.MUSD_ACTIVITY) return 'activity';
  if (walletType === PlatformWalletType.MUSD_LD) return 'trade_settlement';
  return 'issue'; // musd_manager / musd_ld
}

/**
 * 微单位(6 位精度) bigint → Safeheron 人类可读金额字符串
 *
 * SECURITY: 原实现是 `(Number(baseUnits) / 1_000_000).toFixed(6)`。Number(bigint) 在
 * >9e15 微单位（~90 亿 MUSD）时静默丢精度，付给 Safeheron 的就是个圆整过的数字。
 * 改成精确字符串数学，输出格式与 toFixed(6) 完全一致（"10" → "10.000000"）。
 */
function toHumanAmount(baseUnits: bigint): string {
  return formatBaseUnitsFixed(baseUnits, MUSD_DECIMALS);
}

/**
 * 解析平台发放/扣收的 amount → MUSD 微单位。
 *
 * ⚠️ 这里保留了历史上的「双约定」（无小数点 = 微单位整数，有小数点 = 人类可读），
 * 因为两侧调用方各自依赖其中一种、且都不在本次可改范围内：
 *   - `routes/settlement.ts` 明确传 micro 纯整数（文件内注释写死了这个前提）；
 *   - `routes/privy-routes.ts` changeType=4/6 把 Java 传来的金额原样透传（人类可读小数）。
 * 因此这里**不改语义**，只把「无校验」补成「严格校验」：
 *
 * SECURITY: 原实现 `amount.includes('.') ? BigInt(Math.round(parseFloat(a)*1e6)) : BigInt(a)`
 * 没有任何格式校验 —— `"0x2540BE400"` 会被 BigInt 当十六进制吃下去、链上真付 10,000 MUSD；
 * `"1e3"` / `""` 直接抛原生异常变成 500；`"10.0000009"` 被 Math.round 悄悄改成 10.000001。
 * 现在全部走 utils/amount.ts 的正则+BigInt 精确解析，非法输入抛 AmountError（调用方回 400）。
 *
 * 新代码请优先直接传 `bigint` 微单位，彻底绕开这个双约定（rebate/activity 路由已改成这样）。
 */
export function parseMusdPayoutAmount(amount: bigint | string | number, field = 'amount'): bigint {
  if (typeof amount === 'bigint') {
    if (amount <= 0n) throw new AmountError('NOT_POSITIVE', field, `必须 > 0: ${amount.toString()}n`);
    return amount;
  }
  const raw = typeof amount === 'string' ? amount.trim() : amount;
  if (typeof raw === 'string' && raw.includes('.')) {
    // ⚠️ 这里**必须**容忍超过 6 位的小数，不能直接用 parseDecimalAmount。
    //
    // Java 侧 trade_solana_sync.amount 是 decimal(24,8)，而 PrivyTransferRequest 用的是
    // BigDecimal.toPlainString()（没有 stripTrailingZeros），所以线上收到的永远是 8 位小数：
    // {"amount":"10.00000000"}。parseDecimalAmount 在小数位超过币种精度时抛 TOO_MANY_DECIMALS
    // （刻意不截断），于是 changeType=4/6 的每一笔出款都会 500，Java 标记失败后无限重试。
    // 这是一个被实测确认过的回归，不是理论边界。
    //
    // 语义与同分支 /api/v1/withdraw 用的 decimalToMicro 对齐：按第 7 位四舍五入。
    // 只在「多出来的位全是 0」这种无损情况静默通过；真正会丢精度时打一条 warn 留痕。
    return parseMusdDecimalWithRounding(raw, field);
  }
  return parseMicroAmount(raw, { field });                  // 微单位整数，如 "10500000"
}

/**
 * 人类可读小数 → MUSD 微单位，超出 6 位按第 7 位四舍五入（半进位）。
 * 全程字符串/BigInt，不经过浮点。
 */
function parseMusdDecimalWithRounding(raw: string, field: string): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!m) {
    // 交给严格解析器给出统一的报错信息（0x/科学计数法/负号/千分位等都在这里被拒）
    return parseDecimalAmount(raw, MUSD_DECIMALS, { field });
  }
  const intPart = m[1]!;
  const fracRaw = m[2] ?? '';
  if (fracRaw.length <= MUSD_DECIMALS) {
    return parseDecimalAmount(raw, MUSD_DECIMALS, { field });
  }
  const frac = fracRaw.padEnd(MUSD_DECIMALS + 1, '0');
  let micro = BigInt(intPart) * 10n ** BigInt(MUSD_DECIMALS) + BigInt(frac.slice(0, MUSD_DECIMALS));
  if (Number(frac[MUSD_DECIMALS]) >= 5) micro += 1n;
  const dropped = fracRaw.slice(MUSD_DECIMALS);
  if (/[1-9]/.test(dropped)) {
    console.warn(
      `[PlatformPayout] ${field} 小数位超过 MUSD 精度且非零，已按第 ${MUSD_DECIMALS + 1} 位四舍五入: ` +
      `${raw} → ${micro} 微单位（丢弃 "${dropped}"）`,
    );
  }
  if (micro <= 0n) {
    throw new AmountError('NOT_POSITIVE', field, `四舍五入后为 0，拒绝上链: ${raw}`);
  }
  return micro;
}

/** 内部别名（保留原调用点命名） */
const normalizeToBaseUnits = parseMusdPayoutAmount;

export interface PayoutResult { txHash: string; walletType: PlatformWalletType; toAddress: string; }
export interface ChargeResult { txHash: string; walletType: PlatformWalletType; fromUser: string; }

/** blockhash 已过期（真过期，非节点滞后）——外层换槽位重签。reusedSig 区分是复用旧签名还是本次新签的 */
class BlockhashExpiredError extends Error {
  constructor(message: string, readonly reusedSig: boolean) { super(message); }
}

/**
 * 槽位在 Safeheron 侧已是终态（REJECTED/CANCELLED/FAILED）——从未产生签名、
 * 永不可能落链，外层可把槽位游标永久推进过去（区别于 BlockhashExpiredError：
 * 签过名的槽还需回查 getSignatureStatuses 防双发）。reused 区分历史槽/本次新建被拒。
 */
class SlotTerminalError extends Error {
  constructor(message: string, readonly reused: boolean) { super(message); }
}

// 槽位游标（表 mpc_payout_slot_cursor，迁移 0003）：next_slot 只越过终态槽；
// rejected_streak 连续被审批拒绝的熔断计数。读写失败 fail-open 回落「从 1 起扫」旧行为。
const SLOT_CURSOR_DDL = `CREATE TABLE IF NOT EXISTS mpc_payout_slot_cursor (
  tx_key TEXT PRIMARY KEY,
  next_slot INTEGER NOT NULL DEFAULT 1,
  rejected_streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
)`;

/** 连续被审批拒绝的熔断上限（跨调用累计，落地/人工重置后清零） */
const REJECT_STREAK_CAP = 24;

interface SlotCursor { nextSlot: number; rejectedStreak: number }

async function loadSlotCursor(env: Env, txKey: string): Promise<SlotCursor> {
  const fallback: SlotCursor = { nextSlot: 1, rejectedStreak: 0 };
  const db = env.D1_SAFEHERON_DATABASE;
  if (!db) return fallback;
  try {
    const row = await db.prepare(
      'SELECT next_slot AS n, rejected_streak AS r FROM mpc_payout_slot_cursor WHERE tx_key = ? LIMIT 1',
    ).bind(txKey).first<{ n: number; r: number }>();
    if (!row) return fallback;
    return {
      nextSlot: Number.isInteger(row.n) && row.n >= 1 ? row.n : 1,
      rejectedStreak: Number.isInteger(row.r) && row.r >= 0 ? row.r : 0,
    };
  } catch (e: any) {
    if (/no such table/i.test(String(e?.message ?? e))) {
      await db.prepare(SLOT_CURSOR_DDL).run().catch(() => undefined);
    } else {
      console.warn(`[MpcPayout] 槽位游标读取失败（回落从槽 1 起扫）txKey=${txKey}: ${e?.message ?? e}`);
    }
    return fallback;
  }
}

/** 推进游标（next_slot 只增不减）；bumpStreak = 本次是新建请求被审批拒绝。失败无害。 */
async function saveSlotCursor(env: Env, txKey: string, nextSlot: number, bumpStreak: boolean): Promise<void> {
  const db = env.D1_SAFEHERON_DATABASE;
  if (!db) return;
  const bump = bumpStreak ? 1 : 0;
  const run = () => db.prepare(
    `INSERT INTO mpc_payout_slot_cursor (tx_key, next_slot, rejected_streak, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tx_key) DO UPDATE SET
       next_slot = MAX(next_slot, excluded.next_slot),
       rejected_streak = rejected_streak + ?,
       updated_at = excluded.updated_at`,
  ).bind(txKey, nextSlot, bump, Date.now(), bump).run();
  try {
    await run();
  } catch (e: any) {
    if (!/no such table/i.test(String(e?.message ?? e))) {
      console.warn(`[MpcPayout] 槽位游标写入失败（无害，下轮会重扫死槽）txKey=${txKey}: ${e?.message ?? e}`);
      return;
    }
    console.warn('[MpcPayout] mpc_payout_slot_cursor 不存在，就地补建（请补跑 0003 迁移）');
    await db.prepare(SLOT_CURSOR_DDL).run().catch(() => undefined);
    await run().catch((e2: any) =>
      console.warn(`[MpcPayout] 槽位游标补建后写入仍失败（无害）txKey=${txKey}: ${e2?.message ?? e2}`));
  }
}

/** 发放已落地：游标使命完成，删行清理（含 streak 清零）。失败无害。 */
async function clearSlotCursor(env: Env, txKey: string): Promise<void> {
  const db = env.D1_SAFEHERON_DATABASE;
  if (!db) return;
  await db.prepare('DELETE FROM mpc_payout_slot_cursor WHERE tx_key = ?').bind(txKey).run()
    .catch((e: any) => console.warn(`[MpcPayout] 槽位游标清理失败（无害）txKey=${txKey}: ${e?.message ?? e}`));
}

const MUSD_MINT_ADDR = 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd';
const MEMO_PROGRAM_ID_ADDR = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const SYSTEM_PROGRAM_ID_ADDR = '11111111111111111111111111111111';

type NonceCtx = { pubkey: string; value: string };
type RpcFn = (method: string, params: unknown[]) => Promise<any>;
type PayoutBlockhashMode =
  | { kind: 'recent' }
  | { kind: 'durable'; nonce: NonceCtx };

function createSolanaRpc(env: Env): RpcFn {
  if (!env.ANKR_API_KEY) throw new Error('ANKR_API_KEY not configured – required for MPC Sign payout');
  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  return async (method, params) => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json();
  };
}

/** 读取 nonce 账户当前的 durable nonce 值（账户不存在/未初始化返回 null） */
async function fetchNonceValue(rpc: RpcFn, noncePubkey: string): Promise<string | null> {
  const { NonceAccount } = await import('@solana/web3.js');
  const info = await rpc('getAccountInfo', [noncePubkey, { encoding: 'base64', commitment: 'confirmed' }]);
  if (info?.error || !Object.prototype.hasOwnProperty.call(info ?? {}, 'result')) {
    throw new Error(`[MpcPayout] durable nonce query failed for ${noncePubkey}: ${JSON.stringify(info)}`);
  }
  const data = info.result?.value?.data?.[0];
  if (!data) return null;
  try {
    return NonceAccount.fromAccountData(Buffer.from(data, 'base64')).nonce;
  } catch {
    return null;
  }
}

export async function isRecentBlockhashValid(rpc: RpcFn, blockhash: string): Promise<boolean> {
  const response = await rpc('isBlockhashValid', [blockhash, { commitment: 'processed' }]);
  if (response?.error || typeof response?.result?.value !== 'boolean') {
    throw new Error(`[MpcPayout] isBlockhashValid query failed for ${blockhash}: ${JSON.stringify(response)}`);
  }
  return response.result.value;
}

/**
 * Compatibility probe for transactions created before the API Co-Signer policy became 1/1.
 *
 * New txKeys never create a nonce account. If the deterministic legacy account already exists,
 * however, every old Safeheron signature for that txKey may still depend on it. Keep that txKey on
 * the durable path until it reaches a terminal state; switching an in-flight signature to a fresh
 * recent blockhash could make both messages land and double-pay.
 */
export async function findLegacyDurableNonce(rpc: RpcFn, txKey: string): Promise<NonceCtx | null> {
  const { Keypair } = await import('@solana/web3.js');
  const seed = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`musd-mpc-nonce:${txKey}`)),
  );
  const nonceKp = Keypair.fromSeed(seed);
  const noncePubkey = nonceKp.publicKey.toBase58();
  const existing = await fetchNonceValue(rpc, noncePubkey);
  return existing ? { pubkey: noncePubkey, value: existing } : null;
}

/** Return the nonce account used by a serialized v0 message, or null for recent-blockhash messages. */
export function extractDurableNoncePubkey(message: {
  staticAccountKeys?: Array<{ toBase58(): string }>;
  compiledInstructions?: Array<{ programIdIndex: number; accountKeyIndexes: number[]; data: Uint8Array }>;
}): string | null {
  const keys = message.staticAccountKeys ?? [];
  const first = message.compiledInstructions?.[0];
  if (!first) return null;
  const programId = keys[first.programIdIndex]?.toBase58();
  if (programId !== SYSTEM_PROGRAM_ID_ADDR || first.data.length < 4) return null;
  const code = new DataView(first.data.buffer, first.data.byteOffset, first.data.byteLength).getUint32(0, true);
  if (code !== 4) return null;
  return keys[first.accountKeyIndexes[0] ?? -1]?.toBase58() ?? null;
}

/**
 * 平台金库发放 MUSD（自拼交易 + 链上 memo + Safeheron MPC Sign Ed25519 签名）。
 *
 * 与托管转账路径的区别：交易由我们自己拼（SPL transfer + Memo Program），
 * Safeheron 只负责对序列化 message 做 Ed25519 托管签名，广播走 Ankr。
 * faucet 本地签作 fee payer + ATA 租金，金库地址只作 token authority。
 *
 * 当前 Safeheron 审批节点为 API Co-Signer 1/1，自动审批通常能在 recent blockhash
 * 有效期内返回。因此新 txKey 不再创建 durable nonce（每单锁约 0.00145 SOL 且历史
 * 从不回收）；仅检测到确定性旧 nonce 账户的在途 txKey 继续兼容旧模式。
 *
 * 幂等设计：
 *   1. 每个 customerRefId 的业务字段和精确 message bytes 先落 D1 intent，再调 Safeheron；
 *   2. 9001 复用时永远用 Safeheron 保存的原 message/签名重建交易；
 *   3. 广播前查 getSignatureStatuses，并用 D1 lease 避免并发 isolate 重复广播；
 *   4. recent blockhash 只有在「未尝试广播且已确定过期」时才换下一个槽位；广播结果
 *      未知则停止自动重签，防止旧交易晚到后与新槽位同时落链。
 *
 * 9001 复用取回的旧 message 若 blockhash
 * 已过期，广播必败——若固定数量的 customerRefId 槽位全被过期签名占满，同 txKey 的
 * 每轮重试都秒败、永不自愈。因此：
 *   - 复用签名广播前先 isBlockhashValid 校验，过期秒跳下一槽位（过期 message 永不
 *     可能落链，弃之无双发风险；弃前仍先查 getSignatureStatuses 兜底）；
 *   - 槽位跨调用累积推进（每次调用最多新签 2 份），保证每次调用都能轮到新鲜
 *     create，而不是在烧尽的固定槽位里打转；
 *   - 审批拒绝终态槽（SlotTerminalError，从未产生签名）由游标永久越过、不占
 *     MAX_SLOTS 窗口；连续被拒达 REJECT_STREAK_CAP 次熔断，重置游标行恢复。
 */
export async function payoutMusdWithMemoMpcSign(
  env: Env,
  params: {
    txKey: string;             // 幂等根：customerRefId 从它派生
    sourceAccountKey: string;  // Safeheron vault accountKey（= 平台钱包 safeheronWalletId）
    vaultAddress: string;      // 金库 Solana 地址（token authority）
    toAddress: string;         // 用户 MUSD 子地址
    baseUnits: bigint;         // MUSD 微单位
    memo: string;              // 上链的业务明细（Memo Program，≤566 字节）
  },
): Promise<string> {
  // MAX_SLOTS 是「签过名的死槽」扫描窗口（从游标起算），走满即真烧尽需人工介入；
  // 终态槽不占窗口。MAX_WALK_PER_CALL 是游标写失败时的防死循环兜底。
  const MAX_SLOTS = 12;
  const MAX_FRESH_PER_CALL = 2;
  const MAX_WALK_PER_CALL = 200;
  const rpc = createSolanaRpc(env);
  const legacyNonce = await findLegacyDurableNonce(rpc, params.txKey);
  const mode: PayoutBlockhashMode = legacyNonce
    ? { kind: 'durable', nonce: legacyNonce }
    : { kind: 'recent' };
  console.log(
    `[MpcPayout] ${params.txKey} messageMode=${mode.kind}` +
    (mode.kind === 'durable' ? ` legacyNonce=${mode.nonce.pubkey}` : ' (API Co-Signer 1/1)'),
  );
  const cursor = await loadSlotCursor(env, params.txKey);
  if (cursor.rejectedStreak >= REJECT_STREAK_CAP) {
    throw new Error(
      `[MpcPayout] ${params.txKey} 连续 ${cursor.rejectedStreak} 份签名请求被审批拒绝，已熔断停止自动重签。` +
      `修复审批策略后执行 UPDATE mpc_payout_slot_cursor SET rejected_streak = 0 WHERE tx_key = '${params.txKey}' 恢复自动重试`,
    );
  }
  let freshFailed = 0;
  let expiredSkipped = 0;
  let rejectedSkipped = 0;
  // scanned 只计占窗口的槽（签过名的死槽 + 新鲜尝试），终态槽被游标越过不计数
  for (let slot = cursor.nextSlot, scanned = 0; scanned < MAX_SLOTS; slot++) {
    if (slot - cursor.nextSlot >= MAX_WALK_PER_CALL) {
      throw new Error(`[MpcPayout] ${params.txKey} 单次调用扫描已超 ${MAX_WALK_PER_CALL} 个槽位（游标持久化异常？），中止防死循环`);
    }
    try {
      const txHash = await mpcSignPayoutAttempt(env, params, slot, mode, rpc);
      await clearSlotCursor(env, params.txKey);
      return txHash;
    } catch (err) {
      if (err instanceof SlotTerminalError) {
        await saveSlotCursor(env, params.txKey, slot + 1, !err.reused);
        if (err.reused) {
          rejectedSkipped++;
          console.warn(`[MpcPayout] ${params.txKey} slot ${slot} 历史终态槽（被拒/取消/失败），游标越过`);
          continue;
        }
        // 新建请求即被拒 = 审批人明确拒绝本笔业务，如实抛错不换槽硬闯
        throw new Error(
          `[MpcPayout] ${params.txKey} 签名请求被审批拒绝（slot=${slot}，连续第 ${cursor.rejectedStreak + 1} 次，` +
          `达 ${REJECT_STREAK_CAP} 次熔断）: ${err.message}`,
        );
      }
      if (!(err instanceof BlockhashExpiredError)) throw err;
      scanned++;
      if (err.reusedSig) {
        // 签过名的过期槽不推进游标：下轮仍要 getSignatureStatuses 回查防双发
        expiredSkipped++;
        console.warn(`[MpcPayout] ${params.txKey} slot ${slot} 复用签名已过期，跳到下一槽位`);
        continue;
      }
      freshFailed++;
      if (freshFailed >= MAX_FRESH_PER_CALL) {
        // 连续新鲜签名都在广播前确定过期时，本轮停止继续烧审批槽位；下一轮仍会先
        // 扫历史签名和链上状态，再决定是否安全续签。
        throw new Error(
          `[MpcPayout] ${params.txKey} 本次调用 ${freshFailed} 份新鲜签名广播均失败（slot=${slot}），` +
          `下一轮重试将幂等续上。原始错误: ${err.message}`,
        );
      }
      console.warn(`[MpcPayout] ${params.txKey} slot ${slot} 新鲜签名广播时已不可落地，换槽重签`);
    }
  }
  throw new Error(
    `[MpcPayout] ${params.txKey} 扫描窗口 ${MAX_SLOTS} 个签名槽位已烧尽` +
    `（本轮：签名过期 ${expiredSkipped} 个 / 历史被拒越过 ${rejectedSkipped} 个，起始槽位 ${cursor.nextSlot}），` +
    `停止自动重签，需人工处理`,
  );
}

async function mpcSignPayoutAttempt(
  env: Env,
  p: { txKey: string; sourceAccountKey: string; vaultAddress: string; toAddress: string; baseUnits: bigint; memo: string },
  slot: number,
  mode: PayoutBlockhashMode,
  rpc: RpcFn,
): Promise<string> {
  const {
    PublicKey, VersionedTransaction, VersionedMessage, TransactionMessage, TransactionInstruction, Keypair, SystemProgram,
  } = await import('@solana/web3.js');
  const {
    getAssociatedTokenAddressSync, createTransferInstruction,
    createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  } = await import('@solana/spl-token');
  const bs58 = (await import('bs58')).default;

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for MPC Sign payout');
  const faucet = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const vaultPubkey = new PublicKey(p.vaultAddress);
  const destPubkey = new PublicKey(p.toAddress);
  const mintPubkey = new PublicKey(MUSD_MINT_ADDR);
  const sourceATA = getAssociatedTokenAddressSync(mintPubkey, vaultPubkey);
  const destATA = getAssociatedTokenAddressSync(mintPubkey, destPubkey);

  // 新交易使用 recent blockhash；只有已存在确定性 nonce 账户的历史 txKey 才保留
  // nonceAdvance。ATA 仍无条件幂等预置，faucet 仅承担真实转账手续费/必要 ATA 租金。
  const instructions: InstanceType<typeof TransactionInstruction>[] = [
    createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, sourceATA, vaultPubkey, mintPubkey, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, destATA, destPubkey, mintPubkey, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID),
    createTransferInstruction(sourceATA, destATA, vaultPubkey, p.baseUnits),
  ];
  let recentBlockhash: string;
  let lastValidBlockHeight: number | null = null;
  if (mode.kind === 'durable') {
    instructions.unshift(SystemProgram.nonceAdvance({
      noncePubkey: new PublicKey(mode.nonce.pubkey),
      authorizedPubkey: faucet.publicKey,
    }));
    recentBlockhash = mode.nonce.value;
  } else {
    const latest = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    recentBlockhash = latest.result?.value?.blockhash;
    lastValidBlockHeight = latest.result?.value?.lastValidBlockHeight ?? null;
    if (!recentBlockhash) throw new Error(`[MpcPayout] getLatestBlockhash failed: ${JSON.stringify(latest)}`);
  }
  const memoBytes = Buffer.from(p.memo, 'utf-8');
  if (memoBytes.length > 0) {
    instructions.push(new TransactionInstruction({
      keys: [{ pubkey: vaultPubkey, isSigner: true, isWritable: false }],
      programId: new PublicKey(MEMO_PROGRAM_ID_ADDR),
      data: memoBytes.length > 566 ? memoBytes.subarray(0, 566) : memoBytes,
    }));
  }

  const message = new TransactionMessage({ payerKey: faucet.publicKey, instructions, recentBlockhash }).compileToV0Message();
  const builtDataHex = Buffer.from(message.serialize()).toString('hex');

  // customerRefId 按槽位确定派生：同 txKey 同槽位重试命中 9001 → 复用 Safeheron 已存的
  // 原 message+签名。槽位序列 mpc_<txKey>, _r2, _r3, … 跨调用稳定，保证任何可能已
  // 落链的历史签名都能被后续调用按序重建出来查重（防双发的关键不变量）。
  const customerRefId = slot === 1 ? `mpc_${p.txKey}` : `mpc_${p.txKey}_r${slot}`;
  // SECURITY: intent 必须先于 Safeheron create 落库。并发调用若构建出不同 blockhash，
  // prepareMpcPayoutIntent 会返回首个成功插入的 canonical message，所有调用统一送签它。
  const intent = await prepareMpcPayoutIntent(env, {
    txKey: p.txKey,
    customerRefId,
    sourceAccountKey: p.sourceAccountKey,
    vaultAddress: p.vaultAddress,
    destinationAddress: p.toAddress,
    mintAddress: MUSD_MINT_ADDR,
    amountBaseUnits: p.baseUnits.toString(),
    messageMode: mode.kind as MpcPayoutMessageMode,
    messageDataHex: builtDataHex,
    recentBlockhash,
    lastValidBlockHeight,
  });
  const { txKey: shTxKey, reused } = await createMpcSignEd25519(env, {
    customerRefId,
    sourceAccountKey: p.sourceAccountKey,
    dataHex: intent.messageDataHex,
    note: p.memo,
  });
  if (!reused) await markMpcPayoutIntent(env, customerRefId, 'submitted', { safeheronTxKey: shTxKey });
  console.log(`[MpcPayout] ${p.txKey} mpcsign ${reused ? 'reused(9001)' : 'created'} shTxKey=${shTxKey} slot=${slot}`);

  let polled: { sigHex: string; dataHex: string };
  try {
    polled = await pollMpcSignSig(env, shTxKey);
  } catch (err) {
    if (err instanceof Error && /polling timeout/.test(err.message)) {
      throw new Error(`${err.message} —— API Co-Signer 1/1 未在本轮完成；保留同一 customerRefId，下一轮继续幂等查询`);
    }
    // 终态失败（REJECTED/CANCELLED/FAILED）：无可用签名、永不可能落链，交外层推进游标
    if (err instanceof Error && /terminal status=/.test(err.message)) {
      const status = /terminal status=(REJECTED|CANCELLED|FAILED)/.exec(err.message)?.[1]?.toLowerCase();
      await markMpcPayoutIntent(
        env,
        customerRefId,
        (status === 'rejected' || status === 'cancelled' || status === 'failed') ? status : 'failed',
        { safeheronTxKey: shTxKey },
      );
      throw new SlotTerminalError(
        reused ? `复用槽位终态失败，游标越过: ${err.message}` : err.message,
        reused,
      );
    }
    throw err;
  }
  const { sigHex, dataHex: signedDataHex } = polled;
  if (!reused) await markMpcPayoutIntent(env, customerRefId, 'signed', { safeheronTxKey: shTxKey });

  // 一律以 Safeheron 记录里的被签数据重建交易：9001 复用时它是「上次的」message
  // （含上次的 blockhash），与签名严格一致；非复用时与本次 dataHex 相同。
  const signedMessage = VersionedMessage.deserialize(Buffer.from(signedDataHex, 'hex'));
  const tx = new VersionedTransaction(signedMessage);
  tx.addSignature(vaultPubkey, Buffer.from(sigHex, 'hex'));
  tx.sign([faucet]);

  // 交易签名 = fee payer(faucet) 的签名；Ed25519 确定性 ⇒ 跨重试稳定，可用于查重
  const txHash = bs58.encode(tx.signatures[0]!);
  const statusResp = await rpc('getSignatureStatuses', [[txHash], { searchTransactionHistory: true }]);
  const prior = statusResp.result?.value?.[0];
  if (prior && !prior.err) {
    await markMpcPayoutIntent(env, customerRefId, 'completed', { safeheronTxKey: shTxKey, txHash });
    console.log(`[MpcPayout] ${p.txKey} tx ${txHash} already landed (${prior.confirmationStatus}), idempotent return`);
    return txHash;
  }
  if (prior?.err) {
    await markMpcPayoutIntent(env, customerRefId, 'failed', { safeheronTxKey: shTxKey, txHash });
    throw new Error(`[MpcPayout] signed transaction already landed with error: ${JSON.stringify(prior.err)}`);
  }

  // 判断 Safeheron 实际签回的是旧 durable message 还是 recent-blockhash message；不能
  // 只看本轮 mode，因为 9001 复用可能返回改造前保存的旧 message。
  const msgBh = signedMessage.recentBlockhash;
  const signedNoncePubkey = extractDurableNoncePubkey(signedMessage as any);
  if (signedNoncePubkey) {
    const nonceNow = await fetchNonceValue(rpc, signedNoncePubkey);
    if (nonceNow !== msgBh) {
      throw new Error(
        `[MpcPayout] durable nonce 已推进但交易状态暂不可见，停止自动重签防双发: ` +
        `customerRefId=${customerRefId} txHash=${txHash} nonceAccount=${signedNoncePubkey}`,
      );
    }
  } else {
    if (!(await isRecentBlockhashValid(rpc, msgBh))) {
      const currentIntent = await getMpcPayoutIntent(env, customerRefId);
      if (currentIntent?.status === 'expired') {
        throw new BlockhashExpiredError(`message blockhash ${msgBh} already marked expired`, true);
      }
      const expired = await expireMpcPayoutIntentIfNeverBroadcast(env, customerRefId);
      if (expired) {
        throw new BlockhashExpiredError(`message blockhash ${msgBh} is no longer valid before broadcast`, reused);
      }
      throw new Error(
        `[MpcPayout] blockhash 已过期且该签名曾尝试广播，结果未知；停止自动换槽防双发: ` +
        `customerRefId=${customerRefId} txHash=${currentIntent?.txHash ?? txHash}`,
      );
    }
  }

  const broadcastClaim = await claimMpcPayoutBroadcast(env, customerRefId, txHash);
  if (!broadcastClaim.claimed) {
    throw new Error(`[MpcPayout] ${customerRefId} 已有广播在途，等待链上对账后重试`);
  }

  // 广播相同签名可安全重试。只有第一次广播收到明确 Blockhash-not-found 且链上确认
  // 已失效，才能把槽位置 expired；历史广播结果未知时绝不自动创建新签名。
  for (let sendTry = 1; ; sendTry++) {
    let broadcast: any;
    try {
      broadcast = await rpc('sendTransaction', [
        Buffer.from(tx.serialize()).toString('base64'),
        { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' },
      ]);
    } catch (error: any) {
      // 请求可能已到 RPC，只是响应丢失；intent 保持 broadcasting，后续只允许查重或
      // 重投同一签名，绝不能把它当未发送而创建下一槽位。
      throw new Error(`[MpcPayout] broadcast response unknown for tx=${txHash}: ${error?.message ?? error}`);
    }
    if (!broadcast.error) {
      console.log(`[MpcPayout] ✅ ${p.txKey} broadcast tx=${broadcast.result} memoLen=${memoBytes.length} sendTry=${sendTry} mode=${signedNoncePubkey ? 'durable' : 'recent'}`);
      return broadcast.result as string;
    }
    const msg: string = broadcast.error.message || JSON.stringify(broadcast.error);
    if (/already been processed/i.test(msg)) return txHash;
    if (!/[Bb]lockhash not found/.test(msg)) {
      // A JSON-RPC error response is a definitive rejection (unlike a lost HTTP response). Restore
      // the same signed message so a faucet top-up or transient RPC recovery can retry it safely.
      await resetMpcPayoutIntentAfterRpcRejection(env, customerRefId, txHash);
      throw new Error(`[MpcPayout] broadcast failed: ${msg}`);
    }
    let stillLandable: boolean;
    if (signedNoncePubkey) {
      const nonceNow = await fetchNonceValue(rpc, signedNoncePubkey);
      stillLandable = nonceNow === msgBh;
    } else {
      stillLandable = await isRecentBlockhashValid(rpc, msgBh);
    }
    if (!stillLandable) {
      if (broadcastClaim.firstAttempt && !signedNoncePubkey) {
        await markMpcPayoutIntent(env, customerRefId, 'expired', { safeheronTxKey: shTxKey, txHash: null });
        throw new BlockhashExpiredError(msg, reused);
      }
      throw new Error(
        `[MpcPayout] signed transaction became non-landable after a prior broadcast attempt; ` +
        `manual reconciliation required customerRefId=${customerRefId} txHash=${txHash}`,
      );
    }
    if (sendTry >= 5) {
      throw new Error(`[MpcPayout] blockhash/nonce remains valid but RPC rejected ${sendTry} broadcasts; retry same signature later: ${msg}`);
    }
    console.warn(`[MpcPayout] ${p.txKey} sendTry=${sendTry} 模拟节点未识别仍可落地的 blockhash/nonce（节点滞后），2s 后重投`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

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
  note: string | undefined,
  txKey: string,   // 必填幂等键：由业务任务号派生；同 txKey 重复调用只恢复原交易
  bizTypeHint?: string | null,   // 调用方传入的原始 bizType（如 'adjustment'），用于精确落 musd_transactions.type
): Promise<PayoutResult> {
  const baseUnits = normalizeToBaseUnits(amount);
  if (baseUnits <= 0n) throw new Error('payout amount must be > 0');

  // §2.3 红线：平台钱包转出必须 Safeheron 签名
  assertPlatformWalletSigner(walletType, 'safeheron');

  const wallet = await getPlatformWallet(env, walletType);
  // 平台钱包必须已 provision 独立 Safeheron 托管（safeheronWalletId + address）。
  const walletId = wallet?.safeheronWalletId;
  const fromAddress = wallet?.address;
  if (!walletId || !fromAddress) {
    throw new Error(`平台钱包 ${walletType} 未配置 Safeheron 托管(safeheronWalletId/address)，请先 provision 并落库`);
  }

  const user = await getUserMusdWallet(env, tradeAccountId);
  if (!user) throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);

  // ── 优先走 MPC Sign 路径（自拼交易，Java 传的 memo/明细上链）──
  // 开关：MPC_SIGN_PAYOUT_ENABLED=true。Safeheron 未开通 policy（9028）时自动回落
  // 托管转账（链上无 memo）；一旦签名请求已创建成功则不再回落（避免双发），直接抛错
  // 交由上游以同 txKey 重试 —— customerRefId 幂等会恢复同一笔。
  //
  // 串道防双发：同 txKey 若已在托管路径建过单（如上次 9028 回落后 Java 超时重试，
  // 期间 policy 恰好开通/flag 翻转），必须继续走托管路径的 D1 幂等续单，
  // 不能让 MPC 路径对同一笔业务再发第二笔。
  let custodialRowExists = false;
  if (!txKey.trim()) throw new Error('payout txKey is required for idempotency');
  if (env.D1_SAFEHERON_DATABASE) {
    const { drizzle } = await import('drizzle-orm/d1');
    const { eq } = await import('drizzle-orm');
    const schema = await import('../database/safeheron-schema');
    const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    const existing = await db
      .select({ txKey: schema.safeheronTransactions.txKey })
      .from(schema.safeheronTransactions)
      .where(eq(schema.safeheronTransactions.txKey, txKey))
      .limit(1);
    custodialRowExists = existing.length > 0;
    if (custodialRowExists) {
      console.log(`[Payout] txKey=${txKey} 已有托管路径记录，跳过 MPC Sign 走托管幂等续单`);
    }
  }
  if (env.MPC_SIGN_PAYOUT_ENABLED === 'true' && !custodialRowExists) {
    const memoText = note ?? `Payout from ${walletType} to ${tradeAccountId}`;
    const mpcTxKey = txKey;
    try {
      const txHash = await payoutMusdWithMemoMpcSign(env, {
        txKey: mpcTxKey,
        sourceAccountKey: walletId,
        vaultAddress: fromAddress,
        toAddress: user.address,
        baseUnits,
        memo: memoText,
      });
      console.log(`[Payout] ${walletType}(MPC Sign) → user=${user.address} amount=${baseUnits} tx=${txHash} memo 已上链`);
      // ⚠️ 这条 MPC Sign 直发路径广播成功后从不落 musd_transactions（既不写 safeheron_transactions
      // ——见 payoutMusdWithMemoMpcSign 顶部注释，也没有调用方在拿到 txHash 后补记）：MUSD 监控页
      // 「累计发放/持有列表」会永久少算这笔，账实不符（2026-07-10 实测：一笔卡壳重签后成功广播的
      // 结算发放，链上/Java 两边都确认成功，musd_transactions 里却完全查不到）。此处补上，状态先记
      // on_chain_confirming，交给 confirmPendingMusdTxs 按签名查链上终态 + 回填 gasFee，跟其他广播
      // 路径（musd.ts 各铸造/销毁函数）记账口径一致。record 失败只打日志，不影响已经成功的资金操作。
      await recordMusdTx(env, {
        signature: txHash,
        fromAddress,
        toAddress: user.address,
        amountMicro: baseUnits,
        type: payoutTypeForWallet(walletType, bizTypeHint),
        memo: note ?? null,
        tradeAccountId,
        relatedOrderId: txKey ?? null,
      }).catch((e: any) => console.error(`[Payout] recordMusdTx failed tx=${txHash}: ${e.message}`, e));
      return { txHash, walletType, toAddress: user.address };
    } catch (err) {
      if (isMpcSignNotEnabled(err)) {
        await markMpcPayoutIntentsByTxKey(
          env,
          mpcTxKey,
          'cancelled',
          'MPC_POLICY_9028_CUSTODIAL_FALLBACK',
        );
        console.warn(`[Payout] MPC Sign policy 未开通(9028)，回落 Safeheron 托管转账（链上无 memo）txKey=${mpcTxKey}`);
      } else {
        throw err;
      }
    }
  }

  const txService = createTransactionService(env);
  const tx = await txService.createTransaction({
    txKey,
    walletId,
    fromAddress,
    toAddress: user.address,
    amount: toHumanAmount(baseUnits),
    coin: 'MUSD_SPLTOKEN_SOLANA_MAINNET',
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
 * @param walletType     扣收目标平台钱包（musd_ld）
 * @param amount         MUSD 微单位或人类可读金额
 * @param relatedOrderId 关联结算单号（落回收任务供管理后台展示）
 */
export async function chargeMusdToPlatform(
  env: Env,
  walletType: PlatformWalletType,
  tradeAccountId: string,
  amount: bigint | string,
  relatedOrderId?: string | null,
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

  const txHash = await transferMusd(env, baseUnits, tradeAccountId, destAddress, relatedOrderId);
  console.log(`[Charge] user=${tradeAccountId}(Privy) → ${walletType}(${destAddress}) amount=${baseUnits} txHash=${txHash}`);
  return { txHash, walletType, fromUser: tradeAccountId };
}
