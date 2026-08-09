/**
 * 钱包归属校验公共工具（fail-closed）。
 *
 * 背景：出金/转账/桥接类接口普遍是「验完 Privy token 拿到 claims.userId，然后用请求体里的
 * tradeAccountId / walletId 去 KV 查钱包并签名」。claims.userId 只进了日志，从未参与授权判断，
 * 于是任何已登录用户都能把别人的托管钱包当成自己的来花。本文件把「归属」这件事收成单一真源。
 *
 * KV 键形状（grep 全仓确认，写入点见 routes/solana-wallet.ts、routes/server-wallet.ts、
 * routes/tron-wallet.ts、routes/deposit-address.ts、routes/privy-routes.ts）：
 *   {chain}:wallet:privy-user:{privyUserId}   → tradeAccountId   ← 归属唯一真源（目前仅 solana 前缀在写）
 *   {chain}:wallet:trade-account:{tradeAccountId} → walletId
 *   {chain}:wallet:owner:{walletId}           → tradeAccountId
 *   {chain}:wallet:address:{walletId}         → address
 *   {chain}:wallet:by-address:{address}       → tradeAccountId
 * chain ∈ {solana, evm, tron}（evm 一个地址覆盖 ethereum/bsc/arbitrum/base/polygon）。
 *
 * ⚠️ tradeAccountId 是平台级用户 ID，跨链共用同一个值。因此 privy-user → tradeAccountId 这层映射
 * 与链无关：解析时先查本链前缀，再回退到另外两条链的同名键（历史上只有
 * routes/solana-wallet.ts 的 /create 写过 solana:wallet:privy-user:*，evm/tron 从未写入）。
 *
 * ⚠️ fail-closed：KV 不可用、映射缺失、两个方向的反查互相矛盾——统统拒绝。
 * 归属信息缺失不代表「放行」，只代表「无法证明是本人」。
 */

import type { Context } from 'hono';
import { verifyServiceKey } from '../middleware/service-auth';
import { timingSafeEqualStr } from './admin-auth';

export type ChainPrefix = 'solana' | 'evm' | 'tron';

/** privy-user → tradeAccountId 的回退查找顺序：本链优先，其余按 solana(唯一实际写入) → evm → tron */
const FALLBACK_ORDER: ChainPrefix[] = ['solana', 'evm', 'tron'];

/** 统一失败结果（status 直接透传给 c.json） */
export type OwnershipFailure = { ok: false; status: 401 | 403 | 503; msg: string };
export type OwnershipResult = { ok: true } | OwnershipFailure;

const FAIL_NO_USER: OwnershipFailure = { ok: false, status: 401, msg: '未识别到已认证用户身份' };
const FAIL_KV_DOWN: OwnershipFailure = { ok: false, status: 503, msg: '归属校验暂不可用，请稍后重试' };
const FAIL_UNREGISTERED: OwnershipFailure = {
  ok: false,
  status: 403,
  msg: '未查询到该账户与当前登录用户的绑定关系，请联系客服完成账户绑定',
};
const FAIL_MISMATCH: OwnershipFailure = { ok: false, status: 403, msg: '无权操作该账户的钱包' };

/** 一律按「trim 后的字符串」比较：部分调用方把 tradeAccountId 当 number 传。 */
function norm(v: unknown): string {
  return String(v ?? '').trim();
}

type KvRead =
  | { kind: 'value'; value: string }
  | { kind: 'missing' }
  | { kind: 'unavailable' };

/** KV 读取：区分「读不到值」和「KV 本身不可用」，后者必须走 503 而不是当成 missing 放行/拒绝混淆。 */
async function kvGet(env: any, key: string): Promise<KvRead> {
  const kv = env?.stateStore;
  if (!kv?.get) return { kind: 'unavailable' };
  try {
    const raw = await kv.get(key);
    const value = norm(raw);
    return value ? { kind: 'value', value } : { kind: 'missing' };
  } catch {
    return { kind: 'unavailable' };
  }
}

type OwnedLookup =
  | { kind: 'ok'; tradeAccountId: string }
  | { kind: 'none' }
  | { kind: 'unavailable' };

/** 内部：解析归属，保留 unavailable 语义（导出的 resolveOwnedTradeAccountId 会把它折叠成 null）。 */
async function lookupOwned(env: any, privyUserId: string, chainPrefix: ChainPrefix): Promise<OwnedLookup> {
  if (!norm(privyUserId)) return { kind: 'none' };
  const prefixes = [chainPrefix, ...FALLBACK_ORDER.filter((p) => p !== chainPrefix)];
  let sawUnavailable = false;
  for (const prefix of prefixes) {
    const read = await kvGet(env, `${prefix}:wallet:privy-user:${norm(privyUserId)}`);
    if (read.kind === 'value') return { kind: 'ok', tradeAccountId: read.value };
    if (read.kind === 'unavailable') sawUnavailable = true;
  }
  // KV 挂了的情况绝不能被当成「该用户没登记过钱包」——两者的处置不同（503 vs 403）。
  return sawUnavailable ? { kind: 'unavailable' } : { kind: 'none' };
}

/**
 * 解析已认证调用者拥有的 tradeAccountId。
 * 返回 null 表示该 Privy 用户在此链上没有登记过钱包（KV 不可用时同样返回 null —— 调用方若需要
 * 区分 503，请改用 assertOwnsTradeAccount / assertOwnsWalletId）。
 */
export async function resolveOwnedTradeAccountId(
  env: any,
  privyUserId: string,
  chainPrefix: 'solana' | 'evm' | 'tron',
): Promise<string | null> {
  const owned = await lookupOwned(env, privyUserId, chainPrefix);
  return owned.kind === 'ok' ? owned.tradeAccountId : null;
}

/**
 * 断言 body 传入的 tradeAccountId 属于已认证用户。
 * 归属信息缺失时 fail-closed（拒绝），绝不放行。
 */
/**
 * 「未登记」放宽开关 —— 只针对数据缺口，不针对攻击。
 *
 * 背景：归属校验的唯一真源是 KV `{chain}:wallet:privy-user:{DID}`，而这条 key 只有
 * routes/solana-wallet.ts 与 server-wallet.ts 的 /create 写过。由 `/api/v1/wallet/create`
 * （ADMIN_API_KEY 网关、Java 服务端调用、请求体里只有 tradeAccountId、**没有任何 Privy 身份**）
 * 预建钱包的账户，结构上拿不到这条映射；而且用户之后登录再调 /create 会在「钱包已存在」
 * 分支提前 return，不会自愈。
 *
 * 所以 `FAIL_UNREGISTERED` 有两种完全不同的成因：
 *   a) 存量数据缺口 —— 合法用户，只是没人给他写过映射
 *   b) 攻击者拿自己的 Privy 账号去点别人的 tradeAccountId
 * 这个开关**只放宽 (a)**：`WALLET_OWNERSHIP_ENFORCE=monitor` 时，「查不到映射」放行并
 * 打一条 console.error（会进 Lark 告警），便于量化影响面。
 *
 * `FAIL_MISMATCH`（该 DID 明确绑着另一个账户）永远拦死 —— 那是 (b)，不是数据缺口，
 * 放宽它等于把刚堵上的洞重新打开。`FAIL_KV_DOWN` / `FAIL_NO_USER` 同样不受开关影响。
 *
 * 默认 `enforce`。monitor 只作为部署事故的逃生阀，必须限时。
 */
function unregisteredMode(env: any): 'enforce' | 'monitor' {
  return String(env?.WALLET_OWNERSHIP_ENFORCE ?? 'enforce').trim().toLowerCase() === 'monitor'
    ? 'monitor'
    : 'enforce';
}

/** 命中 FAIL_UNREGISTERED 时按开关决定拦或放，并留下可量化的日志。 */
function handleUnregistered(
  env: any, privyUserId: string, claimed: string, where: string,
): { ok: true } | OwnershipFailure {
  if (unregisteredMode(env) === 'monitor') {
    console.error(
      `[wallet-ownership] MONITOR 放行（未登记归属）: ${where} privyUser=${norm(privyUserId)} ` +
      `claimed=${claimed} —— 此模式下 IDOR 防护对该请求不生效，务必尽快回填映射并切回 enforce`,
    );
    return { ok: true };
  }
  return FAIL_UNREGISTERED;
}

export async function assertOwnsTradeAccount(
  env: any,
  privyUserId: string,
  claimedTradeAccountId: string,
  chainPrefix: 'solana' | 'evm' | 'tron',
): Promise<{ ok: true } | { ok: false; status: 401 | 403 | 503; msg: string }> {
  const claimed = norm(claimedTradeAccountId);
  if (!norm(privyUserId)) return FAIL_NO_USER;
  if (!claimed) return FAIL_MISMATCH;

  const owned = await lookupOwned(env, privyUserId, chainPrefix);
  if (owned.kind === 'unavailable') return FAIL_KV_DOWN;
  if (owned.kind === 'none') return handleUnregistered(env, privyUserId, claimed, 'assertOwnsTradeAccount');
  if (owned.tradeAccountId !== claimed) return FAIL_MISMATCH;
  return { ok: true };
}

/**
 * 断言 walletId 属于已认证用户（用于直接收 walletId 的端点）。
 * 两个方向都反查并要求互相一致：
 *   {chain}:wallet:owner:{walletId}            → tradeAccountId
 *   {chain}:wallet:trade-account:{tradeAccountId} → walletId
 * 两个方向都查不到 → 拒绝（fail-closed）。
 * 传了 claimedWalletAddress 时，还要求它与 {chain}:wallet:address:{walletId} 一致，
 * 避免调用方拿自己的 walletId 配别人的地址来构造交易。
 */
export async function assertOwnsWalletId(
  env: any,
  privyUserId: string,
  walletId: string,
  chainPrefix: 'solana' | 'evm' | 'tron',
  claimedWalletAddress?: string,
): Promise<{ ok: true } | { ok: false; status: 401 | 403 | 503; msg: string }> {
  const wid = norm(walletId);
  if (!norm(privyUserId)) return FAIL_NO_USER;
  if (!wid) return FAIL_MISMATCH;

  const owned = await lookupOwned(env, privyUserId, chainPrefix);
  if (owned.kind === 'unavailable') return FAIL_KV_DOWN;
  if (owned.kind === 'none') return handleUnregistered(env, privyUserId, wid, 'assertOwnsWalletId');

  const [ownerRead, walletRead] = await Promise.all([
    kvGet(env, `${chainPrefix}:wallet:owner:${wid}`),
    kvGet(env, `${chainPrefix}:wallet:trade-account:${owned.tradeAccountId}`),
  ]);
  if (ownerRead.kind === 'unavailable' || walletRead.kind === 'unavailable') return FAIL_KV_DOWN;

  // 任一方向有值就必须一致；两个方向都没值说明这个 walletId 没有可信归属记录 → 拒绝
  const ownerAgrees = ownerRead.kind === 'value' && ownerRead.value === owned.tradeAccountId;
  const walletAgrees = walletRead.kind === 'value' && walletRead.value === wid;
  if (ownerRead.kind === 'value' && !ownerAgrees) return FAIL_MISMATCH;
  if (walletRead.kind === 'value' && !walletAgrees) return FAIL_MISMATCH;
  if (!ownerAgrees && !walletAgrees) return handleUnregistered(env, privyUserId, String(walletId ?? '').trim(), 'assertOwnsWalletId');

  const claimedAddr = norm(claimedWalletAddress);
  if (claimedAddr) {
    const addrRead = await kvGet(env, `${chainPrefix}:wallet:address:${wid}`);
    if (addrRead.kind === 'unavailable') return FAIL_KV_DOWN;
    if (addrRead.kind === 'missing') return handleUnregistered(env, privyUserId, String(walletId ?? '').trim(), 'assertOwnsWalletId');
    // EVM 地址大小写只是 EIP-55 校验和，忽略大小写比较；Solana/TRON 是 base58，大小写有意义，必须精确比较
    const same = chainPrefix === 'evm'
      ? addrRead.value.toLowerCase() === claimedAddr.toLowerCase()
      : addrRead.value === claimedAddr;
    if (!same) return FAIL_MISMATCH;
  }

  return { ok: true };
}

/**
 * 是否为内部服务调用（Java 交易服务 / 运营后台）。
 * 仅用于那些确实由内部服务调用的端点（如 /api/solana-wallet/memo，调用方见
 * mpx-trade/.../CfWorkersApiServiceImpl.java），绝不用于用户出金端点。
 *
 * 密钥比较全部走项目既有原语：verifyServiceKey（TRADE_SERVICE_API_KEY / ADMIN_API_KEY）
 * 与 timingSafeEqualStr（INTERNAL_API_KEY，口径对齐 /internal/get），不写新的 === 比较。
 */
export async function isInternalServiceCall(c: Context): Promise<boolean> {
  const provided = c.req.header('X-API-Key') ||
    c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!provided) return false;
  // Privy access token 是 JWT（三段）。JWT 形状的凭证直接判为「不是服务调用」，
  // 避免把用户 token 喂给 verifyServiceKey，触发 admin-audit deny → Lark 告警刷屏。
  if (provided.split('.').length === 3) return false;
  if (timingSafeEqualStr(provided, (c.env as any)?.INTERNAL_API_KEY)) return true;
  return await verifyServiceKey(c);
}
