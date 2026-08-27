/**
 * Safeheron API Co-Signer 自动审批策略
 *
 * Co-Signer 接收 Safeheron 推送的待审批交易回调（V3 协议），
 * 根据策略规则决定 APPROVE / REJECT。
 *
 * ⚠️ 这是「Worker 被完全攻陷后的最后一道防线」：Worker 能发起任意托管交易，
 *    但只有这里放行的才会真正被 MPC 签名。因此本文件的默认行为一律 fail-closed：
 *    任何拿不准、算不出、查不到的情形都 REJECT + 告警，绝不"默认批准"。
 *
 * Co-Signer V3 协议要点：
 *   - 回调 bizContent = Base64(JSON({approvalId, type, detail}))，非 AES 加密
 *   - sig = RSA-PSS-SHA256，用 Co-Signer 二进制程序的私钥签名
 *   - 审批决定通过 HTTP 响应体返回，不调用单独 API（且响应时间戳须在 Co-Signer 系统时间 ±5s 内）
 *
 * 审批类型处理口径（fail-closed）：
 *   TRANSACTION   — 托管转账，走下方 POLICY 额度闸门
 *   MPC_SIGN      — 平台自拼交易的金库 Ed25519 签名（platform-payout.ts 的 MUSD 发放路径）：
 *                   反序列化 dataList[0].data 里的 Solana message，实质校验 源/mint/目标/金额
 *   CALLBACK_TEST — Safeheron 连通性探针，无资金语义，放行
 *   其它（含 WEB3_SIGN） — 平台不使用，一律 REJECT + 告警
 *
 * 策略规则（来自需求文档，单位一律 USD）：
 *   出金 L1  单笔 < $100 自动放行（>= $100 本应走 L2，出现即 REJECT）
 *   出金 L2  单笔 >= $100，上游 trade-core 管理后台已人工审批，Co-Signer 校验大额上限后放行
 *   热钱包   单笔 ≤ $5,000，每小时累计 ≤ $100,000（MUSD 发放/结算等平台钱包默认档）
 *   MUSD Treasury 单笔 ≤ $50,000，每小时累计 ≤ $200,000
 *   Gas站   单笔 ≤ $5，每小时累计 ≤ $1,000
 *
 * 大额延迟（热钱包 > $2,000 延迟 5min，Treasury/L2 > $20,000 延迟 10min）
 * 超出策略 → REJECT，转人工审核队列 + 触发告警
 */

import type { CosignerV3BizContent, MpcSignApprovalDetail, TransactionApprovalDetail } from './client';
import type { Env } from '../../index';
import { getSolPriceUsd } from '../../utils/sol-price';
import { getEvmNativePriceUsd } from '../../utils/evm-price';
import { getTrxPriceUsd } from '../../utils/trx-price';
import { getMpcPayoutIntent, sha256HexOfMessageData } from './mpc-payout-intent';
import Decimal from 'decimal.js';

export type ApprovalDecision = 'APPROVE' | 'REJECT';

interface PolicyRule {
  singleTxLimit: number;
  hourlyLimit: number;
  largeAmountThreshold: number;
  largeAmountDelayMs: number;
}

const POLICY: Record<string, PolicyRule> = {
  // 出金 L1：单笔 < L1_SINGLE_LIMIT 自动放行（>= 该值应走 L2，出现即拒）；
  // 真正的用户级约束是下方的 24h 累计闸门（durable），账户级小时限仅作兜底
  l1: {
    singleTxLimit: 100,
    hourlyLimit: 10_000,
    largeAmountThreshold: Infinity,
    largeAmountDelayMs: 0,
  },
  // 出金 L2：上游 trade-core 管理后台已人工审批，这里只做大额防呆上限
  l2: {
    singleTxLimit: 50_000,
    hourlyLimit: 200_000,
    largeAmountThreshold: 20_000,
    largeAmountDelayMs: 10 * 60 * 1000,
  },
  hot: {
    singleTxLimit: 5_000,
    hourlyLimit: 100_000,
    largeAmountThreshold: 2_000,
    largeAmountDelayMs: 5 * 60 * 1000,
  },
  treasury: {
    singleTxLimit: 50_000,
    hourlyLimit: 200_000,
    largeAmountThreshold: 20_000,
    largeAmountDelayMs: 10 * 60 * 1000,
  },
  gas_station: {
    singleTxLimit: 5,
    hourlyLimit: 1_000,
    largeAmountThreshold: Infinity,
    largeAmountDelayMs: 0,
  },
};

/** 出金 L1 单笔自动放行上限的回退值（USD）：D1 同步表无匹配/查询异常时使用 */
function l1SingleLimitFallback(env: Env): number {
  const v = parseFloat((env as any).WITHDRAW_L1_SINGLE_LIMIT_USD ?? '100');
  return Number.isFinite(v) && v > 0 ? v : 100;
}

/** Safeheron coinKey → 管理后台配置口径（chainNetwork 全名 + currency） */
function coinKeyToChainCurrency(coinKey: string | undefined): { chainNetwork: string; currency: string } | null {
  if (!coinKey) return null;
  const k = coinKey.toUpperCase();
  const currency = k.startsWith('USDT') ? 'USDT' : k.startsWith('USDC') ? 'USDC' : null;
  if (!currency) return null;
  // 顺序敏感：先判特定链再判泛 ERC20
  const chainNetwork = k.includes('SOLANA') || k.includes('SPLTOKEN') ? 'Solana'
    : k.includes('TRC20') ? 'Tron'
    : k.includes('BEP20') ? 'BSC'
    : k.includes('ERC20') ? 'Ethereum'
    : null;
  return chainNetwork ? { chainNetwork, currency } : null;
}

/**
 * 出金 L1 单笔自动放行上限（USD）——与管理后台"自动放行额度"同源联动。
 *
 * 数据链：trade-core mullet_chain_withdraw_auto_approval_strategy.auto_approval_amount
 * → Java DepositConfigSyncTask 每 5 分钟 enrich 进出入金配置推送
 * → Worker D1 deposit_withdraw_config.auto_approval_amount（本函数按 交易 coinKey 映射的链+币种 读取）。
 * 管理后台改额度，Java L1/L2 路由与本闸门同步跟随，无需发版。
 * 表无匹配（含 "0" 未配置）/查询异常时回退 WITHDRAW_L1_SINGLE_LIMIT_USD（fail-safe，当前 100）。
 */
async function l1SingleLimit(env: Env, coinKey: string | undefined): Promise<number> {
  const fallback = l1SingleLimitFallback(env);
  try {
    const db = (env as any).D1_SAFEHERON_DATABASE as D1Database | undefined;
    const mapped = coinKeyToChainCurrency(coinKey);
    if (!db || !mapped) return fallback;
    const row = await db.prepare(
      `SELECT auto_approval_amount AS a FROM deposit_withdraw_config
       WHERE chain_network = ? AND currency = ? LIMIT 1`,
    ).bind(mapped.chainNetwork, mapped.currency).first<{ a: string }>();
    const v = parseFloat(row?.a ?? '0');
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch (e: any) {
    console.error('[Co-Signer] 读取 D1 自动放行额度失败，回退默认值:', e?.message);
    return fallback;
  }
}

/** 通过 accountKey 前缀或 env 映射推断钱包类型标签 */
function inferWalletTag(sourceAccountKey: string, env: Env): keyof typeof POLICY {
  const e = env as any;
  if (sourceAccountKey && [
    e.SAFEHERON_HOT_WALLET_ID, e.SAFEHERON_HOT_WALLET_ID_ETH,
    e.SAFEHERON_HOT_WALLET_ID_BSC, e.SAFEHERON_HOT_WALLET_ID_TRON,
  ].includes(sourceAccountKey)) return 'l1';
  if (sourceAccountKey && [
    e.SAFEHERON_HOT_WALLET_ID_SOL_L2, e.SAFEHERON_HOT_WALLET_ID_ETH_L2,
    e.SAFEHERON_HOT_WALLET_ID_BSC_L2, e.SAFEHERON_HOT_WALLET_ID_TRON_L2,
  ].includes(sourceAccountKey)) return 'l2';
  if (sourceAccountKey === e.SAFEHERON_MUSD_TREASURY_WALLET_ID) return 'treasury';
  // 注：中央 Gas Wallet（SAFEHERON_GAS_ACCOUNT_KEY）不映射到 gas_station 档——
  // gas_station 单笔上限 $5，而实际 TRX 补给单笔 10~20 TRX 已接近/超过该值，
  // 映射过去会直接拒掉正常的 gas 补给。保持原有默认（hot）行为。
  // 默认视为热钱包（MUSD 发放/结算等平台钱包走此档）
  return 'hot';
}

/**
 * 小时累计上限（USD）：允许用 env 覆盖，键名 `COSIGNER_HOURLY_LIMIT_USD_<TAG>`
 * （如 COSIGNER_HOURLY_LIMIT_USD_L1 / _HOT / _TREASURY / _L2 / _GAS_STATION）。
 *
 * 为什么给这个逃生门：小时累计此前存在内存 Map 里、实际从未生效（每个 isolate 都读到 0），
 * 改成 D1 持久化后闸门第一次真的会跳。若线上真实流量本就高于文档里的档位
 * （例：L1 全平台出金合计 > $10,000/h），需要能不发版就抬额度，否则会变成大面积误拒。
 */
function hourlyLimitFor(env: Env, walletTag: string, policy: PolicyRule): number {
  const raw = (env as any)[`COSIGNER_HOURLY_LIMIT_USD_${walletTag.toUpperCase()}`];
  const v = parseFloat(String(raw ?? ''));
  return Number.isFinite(v) && v > 0 ? v : policy.hourlyLimit;
}

// ─────────────────────────────────────────────────────────────────────────────
// 金额 → USD 换算
//
// ⚠️ 历史 bug：txAmount 是【币的数量】（client.ts 的 TransactionApprovalDetail.txAmount），
//    而 POLICY 的限额单位是 USD。直接比较等于把 90 ETH 当成 $90 放行，
//    所有非稳定币链事实上无上限。这里一律先换算成 USD 再比。
//    换不出价格 → REJECT + 告警，绝不回落成"拿数量当美元"。
// ─────────────────────────────────────────────────────────────────────────────

/** 1:1 锚定美元的稳定币符号（按 coinKey 下划线分段精确匹配，不做子串包含判断） */
const USD_PEGGED_SYMBOLS = new Set(['USDC', 'USDT', 'MUSD', 'DAI', 'TUSD', 'FDUSD', 'BUSD', 'USDD', 'PYUSD']);

/** 原生币符号 → 价格源（复用 src/utils 下已在用的取价实现，含 KV 缓存与兜底链） */
const NATIVE_PRICE_SOURCES: Record<string, (env: Env) => Promise<number>> = {
  SOL: (env) => getSolPriceUsd(env),
  ETH: (env) => getEvmNativePriceUsd(env, 'ETH'),
  WETH: (env) => getEvmNativePriceUsd(env, 'ETH'),
  BNB: (env) => getEvmNativePriceUsd(env, 'BNB'),
  TRX: (env) => getTrxPriceUsd(env),
};

/**
 * 按资产符号取 USD 单价。返回 null = 无可用价格（调用方必须拒绝）。
 *
 * 覆盖的实际口径（grep 全仓 + wrangler.toml 得到的在用 coinKey）：
 *   稳定币 — SOL_USDC / SOL_USDT / ETH_USDT / ETH_USDC / TRON_USDT / TRON_USDC /
 *            USDT_TRC20 / USDC_TRC20 / USDT_ERC20 / USDC_ERC20 / USDT_BEP20 / USDC_BEP20…/
 *            USDC_SPLTOKEN_SOLANA_MAINNET / USDT_SPLTOKEN_SOLANA_MAINNET /
 *            MUSD_SPLTOKEN_SOLANA_MAINNET / SOL_MUSD
 *   原生币 — SOL_SOLANA_MAINNET、ETH、TRX（gas-wallet.service.ts 的 NATIVE_GAS_SPECS），BNB
 */
async function resolveSymbolUsdPrice(env: Env, symbol: string): Promise<number | null> {
  const s = symbol.toUpperCase();
  if (USD_PEGGED_SYMBOLS.has(s)) return 1;
  const src = NATIVE_PRICE_SOURCES[s];
  if (!src) return null;
  const p = await src(env).catch(() => 0);
  return p > 0 ? p : null;   // 取价源全挂（返回 0）也算拿不到价 → 拒
}

/** 从 Safeheron coinKey 解析计价符号（先判稳定币，再判原生币；`SOL_USDC` 必须解析成 USDC） */
function coinKeyToPriceSymbol(coinKey: string | undefined): string | null {
  if (!coinKey) return null;
  const segments = coinKey.toUpperCase().split(/[_\-]/).filter(Boolean);
  for (const seg of segments) if (USD_PEGGED_SYMBOLS.has(seg)) return seg;
  for (const seg of segments) if (NATIVE_PRICE_SOURCES[seg]) return seg;
  return null;
}

/** coinKey + 币数量 → USD 金额；null 表示无法定价（调用方拒绝） */
async function coinAmountToUsd(env: Env, coinKey: string | undefined, coinQuantity: number): Promise<number | null> {
  if (!Number.isFinite(coinQuantity) || coinQuantity < 0) return null;
  const symbol = coinKeyToPriceSymbol(coinKey);
  if (!symbol) return null;
  const price = await resolveSymbolUsdPrice(env, symbol);
  if (price === null) return null;
  return coinQuantity * price;
}

// ─────────────────────────────────────────────────────────────────────────────
// 每小时累计闸门（D1 持久化）
//
// ⚠️ 历史 bug：累计放在模块级 Map 里。Cloudflare 把并发请求打到很多 isolate 上、
//    并且不断回收 isolate ⇒ 几乎每次回调读到的都是 0，$100k/小时的上限从未生效。
//
// 现在落 D1 明细账 cosigner_spend_ledger：
//   - 主键 approval_id ⇒ 天然幂等（Co-Signer 对同一 approvalId 会反复回调，见 FAQ
//     "After cancelling a transaction, why does Co-Signer keep calling the Callback Service"，
//     每次都累加会把额度虚耗光）；
//   - 「先占额度再放行」：同一个 D1 batch（隐式事务）里先 INSERT 再 SUM 回读，
//     并发 isolate 不可能都读到自己那笔之前的旧值；
//   - 任何 D1 异常一律抛出 → 上层 fail-closed REJECT。
// ─────────────────────────────────────────────────────────────────────────────

const SPEND_LEDGER_DDL = `CREATE TABLE IF NOT EXISTS cosigner_spend_ledger (
  approval_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  hour_bucket INTEGER NOT NULL,
  amount_usd REAL NOT NULL,
  wallet_tag TEXT,
  created_at INTEGER NOT NULL
)`;
const SPEND_LEDGER_INDEX_DDL =
  `CREATE INDEX IF NOT EXISTS idx_cosigner_spend_bucket ON cosigner_spend_ledger (account_key, hour_bucket)`;

function requireDb(env: Env): D1Database {
  const db = (env as any).D1_SAFEHERON_DATABASE as D1Database | undefined;
  if (!db) throw new Error('D1_SAFEHERON_DATABASE 未绑定 – 无法做小时累计闸门（fail-closed）');
  return db;
}

/** 滚动小时桶（UTC 整小时序号） */
function currentHourBucket(now = Date.now()): number {
  return Math.floor(now / 3_600_000);
}

/**
 * 占额度 + 回读本小时累计（USD）。返回值【已包含】本次金额。
 * 同 approvalId 重复回调不会二次累加（INSERT … ON CONFLICT DO NOTHING）。
 */
async function reserveHourlySpend(
  env: Env,
  params: { approvalId: string; accountKey: string; amountUsd: number; walletTag: string },
): Promise<number> {
  const db = requireDb(env);
  const bucket = currentHourBucket();
  const run = async (): Promise<number> => {
    const results = await db.batch<{ total: number }>([
      db.prepare(
        `INSERT INTO cosigner_spend_ledger (approval_id, account_key, hour_bucket, amount_usd, wallet_tag, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(approval_id) DO NOTHING`,
      ).bind(params.approvalId, params.accountKey, bucket, params.amountUsd, params.walletTag, Date.now()),
      db.prepare(
        `SELECT COALESCE(SUM(amount_usd), 0) AS total FROM cosigner_spend_ledger
         WHERE account_key = ? AND hour_bucket = ?`,
      ).bind(params.accountKey, bucket),
    ]);
    const total = Number(results[1]?.results?.[0]?.total);
    if (!Number.isFinite(total)) throw new Error('小时累计回读失败（SUM 不可读）');
    return total;
  };
  try {
    return await run();
  } catch (e: any) {
    if (!/no such table/i.test(String(e?.message ?? e))) throw e;
    // 迁移（drizzle/safeheron/0001_cosigner_security_guards.sql）未执行时就地补建，
    // 否则会退化成"所有审批全拒"的线上事故。
    console.warn('[Co-Signer] cosigner_spend_ledger 不存在，就地补建（请补跑 0001 迁移）');
    await db.prepare(SPEND_LEDGER_DDL).run();
    await db.prepare(SPEND_LEDGER_INDEX_DDL).run();
    return await run();
  }
}

/** 退还占用（仅在本次最终 REJECT 时调用，避免被拒的尝试白吃掉小时额度） */
async function releaseHourlySpend(env: Env, approvalId: string): Promise<void> {
  try {
    const db = requireDb(env);
    await db.prepare('DELETE FROM cosigner_spend_ledger WHERE approval_id = ?').bind(approvalId).run();
  } catch (e: any) {
    // 退还失败只会让额度偏保守（少放行），不影响资金安全，记日志即可
    console.warn(`[Co-Signer] 退还小时额度占用失败 approvalId=${approvalId}: ${e?.message ?? e}`);
  }
}

/** 过期桶清理（抽样触发，省写入）；失败无害 */
async function pruneSpendLedger(env: Env): Promise<void> {
  if (Math.random() >= 0.05) return;
  try {
    const db = requireDb(env);
    await db.prepare('DELETE FROM cosigner_spend_ledger WHERE hour_bucket < ?')
      .bind(currentHourBucket() - 48).run();
  } catch { /* 清理失败无害 */ }
}

export interface CosignerDecisionResult {
  approvalId: string;
  decision: ApprovalDecision;
  reason: string;
  delayMs?: number;
  /**
   * true = 这个 REJECT 来自**内部故障**（D1 不可用、取价全挂、反序列化异常…），不是策略判定。
   *
   * 为什么必须区分：Co-Signer 的决定会落库缓存（防重放/防重复评估），而 REJECT 在 Safeheron
   * 侧是终态。若把一次 D1 抖动产生的 REJECT 也缓存下来，接下来 24 小时的上万次重试都会复用
   * 这个拒绝 —— 修好根因也救不回来，只能手工删 safeheron_callback_seen 的行，而且没有
   * 对应的管理接口。所以 transient 的 REJECT 一律不缓存，并让调用方返回 5xx 让对方重试。
   */
  transient?: true;
}

/**
 * 根据 Co-Signer V3 bizContent 评估审批策略
 *
 * @param bizContent — 已由 client.verifyCosignerCallback() 解码的 V3 bizContent
 * @param env — Cloudflare Worker Env
 */
export async function evaluateCosignerRequest(
  bizContent: CosignerV3BizContent,
  env: Env,
): Promise<CosignerDecisionResult> {
  const { approvalId, type } = bizContent;
  const detail = (bizContent.detail ?? bizContent.customerContent) as Record<string, unknown> | undefined;

  // ⚠️ 同时接受带与不带 `_APPROVAL` 后缀的写法。
  //
  // 官方文档自相矛盾：类型表里写的是 TRANSACTION / MPC_SIGN / WEB3_SIGN，但可执行示例
  // （references/js|java|go|python/COSIGNER.md）里的实际报文和判定代码用的是
  // `TRANSACTION_APPROVAL`。而整改前的代码是 `if (type !== 'TRANSACTION') return APPROVE`，
  // 也就是说：**假如线上真值带后缀，旧代码会无条件批准一切**，L1 的 $100 闸门和小时上限
  // 从来没生效过，而唯一的症状只是一行没人看的日志。所以"线上一直好着"并不能证明
  // 这个字符串是对的。
  //
  // 同一处已经对 detail/customerContent 两种拼法做了兜底（见上一行），却没对 type 做 ——
  // 补上。代价为零，而猜错的代价是所有托管出金与平台发放全部被拒（且 REJECT 在
  // Safeheron 侧是终态）。真值确认后可以收紧。
  const normalizedType = String(type ?? '').trim().replace(/_APPROVAL$/, '');

  try {
    switch (normalizedType) {
      case 'TRANSACTION':
        return await evaluateTransactionApproval(env, approvalId, detail as unknown as TransactionApprovalDetail);

      case 'MPC_SIGN':
        return await evaluateMpcSignApproval(env, approvalId, detail as unknown as MpcSignApprovalDetail);

      case 'CALLBACK_TEST':
        // Safeheron 控制台/Co-Signer 的连通性探针：不含任何待签数据与资金语义，放行。
        // 这是唯一被显式放行的非交易类型。
        return { approvalId, decision: 'APPROVE', reason: 'CALLBACK_TEST connectivity probe (no signable payload)' };

      default:
        // ⚠️ 这里原来是"其他类型默认批准"，等于对 MPC_SIGN/WEB3_SIGN 的原始字节签名盲批。
        // 现在 fail-closed：WEB3_SIGN（本平台不使用）与任何未知类型一律拒 + 告警。
        await triggerAlert(
          env,
          `[Co-Signer] REJECT: 未支持的审批类型 type=${type}（归一化后=${normalizedType}，fail-closed）approvalId=${approvalId}`,
        );
        return { approvalId, decision: 'REJECT', reason: `Unsupported approval type: ${type}` };
    }
  } catch (e: any) {
    // 评估链路里任何异常（D1 不可用、取价异常、反序列化失败…）一律拒绝，
    // 但标记为 transient：不缓存、让 Co-Signer 重试（见 CosignerDecisionResult.transient）
    await triggerAlert(env, `[Co-Signer] REJECT: 策略评估异常（fail-closed）type=${type} approvalId=${approvalId}: ${e?.message ?? e}`);
    return { approvalId, decision: 'REJECT', reason: `Policy evaluation error: ${e?.message ?? e}`, transient: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TRANSACTION（Safeheron 托管转账）
// ─────────────────────────────────────────────────────────────────────────────

async function evaluateTransactionApproval(
  env: Env,
  approvalId: string,
  txDetail: TransactionApprovalDetail | undefined,
): Promise<CosignerDecisionResult> {
  const sourceAccountKey = txDetail?.sourceAccountKey ?? '';
  const coinKey = txDetail?.coinKey;
  const coinQuantity = parseFloat(txDetail?.txAmount ?? 'NaN');

  if (!sourceAccountKey || !Number.isFinite(coinQuantity)) {
    await triggerAlert(env, `[Co-Signer] REJECT: TRANSACTION 缺少 sourceAccountKey/txAmount（fail-closed）approvalId=${approvalId}`);
    return { approvalId, decision: 'REJECT', reason: 'Missing sourceAccountKey or txAmount' };
  }

  // Treasury 自动调拨必须绑定到 DB-first 的真实业务单，并且只允许转给四个固定平台
  // VAULT_ACCOUNT。既按来源锁 Treasury，也按前缀锁业务单：这样即使攻击者换一个
  // customerRefId 前缀，Treasury 也不会退化为普通金额审批。
  const treasuryAccountKey = String((env as any).SAFEHERON_MUSD_TREASURY_WALLET_ID ?? '').trim();
  const customerRefId = String(txDetail?.customerRefId ?? '').trim();
  if (sourceAccountKey === treasuryAccountKey || customerRefId.startsWith('musdtopup_')) {
    if (!customerRefId.startsWith('musdtopup_')) {
      await triggerAlert(env, `[Co-Signer] REJECT MUSD Treasury 自动调拨: customerRefId 缺少 musdtopup_ 业务前缀 approvalId=${approvalId}`);
      return { approvalId, decision: 'REJECT', reason: 'MUSD Treasury transaction is not bound to a musdtopup_ business order' };
    }
    const intentError = await validateMusdTreasuryTopupApproval(env, txDetail!);
    if (intentError) {
      await triggerAlert(env, `[Co-Signer] REJECT MUSD Treasury 自动调拨: ${intentError} approvalId=${approvalId}`);
      return { approvalId, decision: 'REJECT', reason: intentError };
    }
  }

  // txAmount 是币数量，必须换算成 USD 才能和 POLICY 比（POLICY 单位是 USD）
  const amountUsd = await coinAmountToUsd(env, coinKey, coinQuantity);
  if (amountUsd === null) {
    await triggerAlert(env, `[Co-Signer] REJECT: 无法为 coinKey=${coinKey ?? '-'} 解析 USD 单价（数量=${coinQuantity}），拒绝放行（绝不拿币数量当美元比额度）approvalId=${approvalId}`);
    return { approvalId, decision: 'REJECT', reason: `Cannot price coinKey=${coinKey ?? 'unknown'} in USD` };
  }

  return applyAmountPolicy(env, {
    approvalId,
    sourceAccountKey,
    amountUsd,
    context: `coin=${coinKey ?? '-'} qty=${coinQuantity} customerRefId=${txDetail?.customerRefId ?? '-'}`,
    checkL1Gate: true,
    coinKey,
  });
}

async function validateMusdTreasuryTopupApproval(
  env: Env,
  detail: TransactionApprovalDetail,
): Promise<string | null> {
  const customerRefId = String(detail.customerRefId ?? '').trim();
  const sourceAccountKey = String(detail.sourceAccountKey ?? '').trim();
  const destinationAccountKey = String(detail.destinationAccountKey ?? '').trim();
  const treasuryAccountKey = String((env as any).SAFEHERON_MUSD_TREASURY_WALLET_ID ?? '').trim();
  if ((env as any).MUSD_TREASURY_AUTO_TOPUP_ENABLED !== 'true') return '全局自动调拨开关未开启';
  if (!treasuryAccountKey || sourceAccountKey !== treasuryAccountKey) return 'sourceAccountKey 不是已配置 MUSD Treasury';
  if (detail.sourceAccountType !== 'VAULT_ACCOUNT' || detail.destinationAccountType !== 'VAULT_ACCOUNT') {
    return '只允许 VAULT_ACCOUNT → VAULT_ACCOUNT 内部调拨';
  }
  if (!destinationAccountKey) return '缺少 destinationAccountKey';
  if (detail.coinKey !== 'MUSD_SPLTOKEN_SOLANA_MAINNET') return `不允许的 coinKey=${detail.coinKey}`;

  const db = requireDb(env);
  const [tx, target, record] = await Promise.all([
    db.prepare(
      `SELECT wallet_id, to_address, amount, coin, status
       FROM safeheron_transactions WHERE tx_key = ? LIMIT 1`,
    ).bind(customerRefId).first<{ wallet_id: string; to_address: string; amount: string; coin: string; status: string }>(),
    db.prepare(
      `SELECT type FROM platform_wallets
       WHERE status = 'active' AND (safeheron_wallet_id = ? OR wallet_id = ?)
         AND type IN ('musd_manager','musd_ld','musd_agent','musd_activity') LIMIT 1`,
    ).bind(destinationAccountKey, destinationAccountKey).first<{ type: string }>(),
    db.prepare(
      `SELECT wallet_type, amount FROM musd_treasury_topup_records
       WHERE customer_ref_id = ? LIMIT 1`,
    ).bind(customerRefId).first<{ wallet_type: string; amount: string }>(),
  ]);
  if (!tx) return 'customerRefId 不存在 safeheron_transactions 业务占位单';
  if (!target) return '目标不是已登记的四个 MUSD 平台钱包';
  if (!record || record.wallet_type !== target.type) return '自动调拨审计单与目标钱包不一致';
  if (tx.wallet_id !== sourceAccountKey || tx.to_address !== destinationAccountKey || tx.coin !== detail.coinKey) {
    return 'Safeheron 回调的源/目标/币种与 DB 业务单不一致';
  }
  try {
    if (!new Decimal(tx.amount).eq(new Decimal(detail.txAmount))
      || !new Decimal(record.amount).eq(new Decimal(detail.txAmount))) {
      return 'Safeheron 回调金额与 DB 业务单不一致';
    }
  } catch {
    return '自动调拨金额格式非法';
  }
  const rule = await db.prepare(
    `SELECT enabled, max_once FROM musd_treasury_topup_rules WHERE wallet_type = ? LIMIT 1`,
  ).bind(target.type).first<{ enabled: number; max_once: string }>();
  if (!rule?.enabled) return `${target.type} 自动调拨规则未开启`;
  try {
    if (new Decimal(detail.txAmount).gt(new Decimal(rule.max_once))) return '调拨金额超过该钱包单次上限';
  } catch {
    return '自动调拨单次上限格式非法';
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// MPC_SIGN（平台自拼 Solana 交易 → 金库 Ed25519 托管签名）
//
// 可校验性结论：**可以实质校验**。references/js/COSIGNER.md 的
// MPC_SIGN_APPROVAL Payload 带 `dataList: [{note, data}]`，Ed25519 场景下 data 就是
// platform-payout.ts 送签的那份序列化 Solana message（`message.serialize()` 的 hex），
// 不是不可还原的哈希。因此这里反序列化出指令级语义逐条校验：
//   (a) 源     — token 转账 authority == sourceAccountKey 对应平台金库地址，
//                且 source ATA == ATA(允许的 mint, 该金库)
//   (b) mint   — 只允许 MUSD（+ COSIGNER_MPCSIGN_ALLOWED_MINTS 显式扩展）
//   (c) 目标   — 目标 ATA 的 owner 必须在白名单/已知用户地址集合里
//   (d) 金额   — 换算 USD 后过 POLICY 单笔 + 小时累计闸门
// 任一项立不住（含只给 hashs 而不给 dataList、legacy message、带地址表查找）→ REJECT。
// ─────────────────────────────────────────────────────────────────────────────

const SOLANA_PROGRAMS = {
  SYSTEM: '11111111111111111111111111111111',
  TOKEN: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  ATA: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  MEMO: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  COMPUTE_BUDGET: 'ComputeBudget111111111111111111111111111111',
} as const;

interface MintSpec { decimals: number; symbol: string }

/** 允许被 MPC Sign 动用的 mint（platform-payout.ts 只发 MUSD） */
const DEFAULT_ALLOWED_MINTS: Record<string, MintSpec> = {
  MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd: { decimals: 6, symbol: 'MUSD' },
};

/** 额外 mint 白名单：`COSIGNER_MPCSIGN_ALLOWED_MINTS="<mint>:<decimals>:<symbol>,…"` */
function allowedMints(env: Env): Record<string, MintSpec> {
  const extra: Record<string, MintSpec> = {};
  const raw = String((env as any).COSIGNER_MPCSIGN_ALLOWED_MINTS ?? '').trim();
  for (const item of raw.split(/[,\s]+/).filter(Boolean)) {
    const [mint, dec, sym] = item.split(':');
    const decimals = parseInt(dec ?? '', 10);
    if (mint && Number.isInteger(decimals) && decimals >= 0 && sym) {
      extra[mint] = { decimals, symbol: sym.toUpperCase() };
    } else {
      console.warn(`[Co-Signer] COSIGNER_MPCSIGN_ALLOWED_MINTS 条目格式非法，已忽略: ${item}`);
    }
  }
  return { ...DEFAULT_ALLOWED_MINTS, ...extra };
}

/** hex → Uint8Array（非法 hex 返回 null） */
function hexToBytes(hex: string): Uint8Array | null {
  const s = hex.trim().toLowerCase().replace(/^0x/, '');
  if (s.length === 0 || s.length % 2 !== 0 || !/^[0-9a-f]+$/.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

function readU64LE(data: Uint8Array, offset: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(data[offset + i] ?? 0);
  return v;
}

/** 解析出的一笔 SPL 转账语义 */
interface ParsedSplTransfer {
  mint: string;
  spec: MintSpec;
  sourceAta: string;
  destAta: string;
  authority: string;
  rawAmount: bigint;
}

/** 平台金库 accountKey → Solana 地址（platform_wallets 落库口径） */
async function resolveVaultAddress(env: Env, accountKey: string): Promise<string | null> {
  const db = requireDb(env);
  const row = await db.prepare(
    `SELECT address FROM platform_wallets
     WHERE safeheron_wallet_id = ? OR wallet_id = ? LIMIT 1`,
  ).bind(accountKey, accountKey).first<{ address: string }>();
  return row?.address ?? null;
}

/**
 * 目标地址是否可信：显式白名单 → 平台钱包地址 → 已知用户 Privy 子地址 → 历史 MUSD 发放地址。
 * 全都查不到即 REJECT（宁可拒一笔新用户首发，也不能放行任意地址）。
 */
async function isTrustedDestination(env: Env, address: string): Promise<boolean> {
  const allowlist = String((env as any).COSIGNER_MPCSIGN_DEST_ALLOWLIST ?? '')
    .split(/[,\s]+/).filter(Boolean);
  if (allowlist.includes(address)) return true;

  const db = requireDb(env);
  const platform = await db.prepare('SELECT 1 AS ok FROM platform_wallets WHERE address = ? LIMIT 1')
    .bind(address).first<{ ok: number }>();
  if (platform) return true;

  // 用户 Solana / MUSD 子地址登记在 kv_store（env.stateStore 即 D1StateStore，见 d1-state-store.ts）
  const kvHit = await db.prepare(
    `SELECT 1 AS ok FROM kv_store
     WHERE value = ? AND (key LIKE 'solana:wallet:address:%' OR key LIKE 'solana:wallet:musd:address:%')
     LIMIT 1`,
  ).bind(address).first<{ ok: number }>();
  if (kvHit) return true;

  const musdHit = await db.prepare('SELECT 1 AS ok FROM musd_deposit WHERE musd_address = ? LIMIT 1')
    .bind(address).first<{ ok: number }>();
  return !!musdHit;
}

async function evaluateMpcSignApproval(
  env: Env,
  approvalId: string,
  detail: MpcSignApprovalDetail | undefined,
): Promise<CosignerDecisionResult> {
  const sourceAccountKey = detail?.sourceAccountKey ?? '';
  const reject = async (reason: string): Promise<CosignerDecisionResult> => {
    await triggerAlert(env, `[Co-Signer] REJECT MPC_SIGN: ${reason} (accountKey=${sourceAccountKey || '-'} customerRefId=${detail?.customerRefId ?? '-'} approvalId=${approvalId})`);
    return { approvalId, decision: 'REJECT', reason };
  };

  if (!sourceAccountKey) return reject('缺少 sourceAccountKey');
  const dataList = detail?.dataList ?? [];
  // 裸哈希无法还原被签内容 ⇒ 等于盲签，不放行。
  // 但**只在 dataList 缺失时**因 hashs 拒绝：厂商 payload 表里 hashs 与 dataList 是并列字段
  // （references/js/COSIGNER.md 的 MPC_SIGN_APPROVAL 表两者都列了，且没说互斥），
  // 若线上两者共存而这里无条件拒 hashs，结果是每一笔 MPC_SIGN 都被拒 —— 而 REJECT 在
  // Safeheron 侧是终态。有 dataList 就按 dataList 逐指令校验，安全性质不变。
  if ((detail?.hashs?.length ?? 0) > 0 && dataList.length === 0) {
    return reject('detail 只给了 hashs（裸哈希）而没有 dataList，无法校验被签语义');
  }
  const signAlg = String(detail?.signAlg ?? '').toLowerCase();
  if (signAlg && signAlg !== 'ed25519') {
    return reject(`不支持的 signAlg=${detail?.signAlg}（平台只用 Solana Ed25519）`);
  }
  if (dataList.length !== 1 || typeof dataList[0]?.data !== 'string') {
    return reject(`dataList 必须恰好 1 条被签 message（实际 ${dataList.length} 条）`);
  }
  const bytes = hexToBytes(dataList[0]!.data);
  if (!bytes) return reject('dataList[0].data 不是合法 hex');

  const vaultAddress = await resolveVaultAddress(env, sourceAccountKey);
  if (!vaultAddress) return reject(`sourceAccountKey=${sourceAccountKey} 不是已登记的平台金库（platform_wallets 无匹配）`);

  const mints = allowedMints(env);
  const parsed = await parseSolanaPayoutMessage(bytes, vaultAddress, mints);
  if (!parsed.ok) return reject(parsed.reason);

  const transfer = parsed.transfer;
  const customerRefId = String(detail?.customerRefId ?? '').trim();
  if (!customerRefId) return reject('缺少 customerRefId，无法绑定真实 payout 业务单');
  const intent = await getMpcPayoutIntent(env, customerRefId);
  if (!intent) return reject(`customerRefId=${customerRefId} 不存在已持久化的 MPC payout intent`);
  if (!['pending', 'submitted'].includes(intent.status)) {
    return reject(`customerRefId=${customerRefId} intent 状态 ${intent.status} 不允许新审批`);
  }
  const configuredMaxAge = Number((env as any).MPC_PAYOUT_INTENT_MAX_AGE_MS ?? 86_400_000);
  const maxIntentAgeMs = Number.isFinite(configuredMaxAge) && configuredMaxAge > 0
    ? configuredMaxAge
    : 86_400_000;
  if (!Number.isFinite(intent.createdAt) || Date.now() - intent.createdAt > maxIntentAgeMs) {
    return reject(`customerRefId=${customerRefId} intent 已超过自动审批有效期`);
  }
  const messageSha256 = await sha256HexOfMessageData(dataList[0]!.data);
  if (intent.messageSha256 !== messageSha256) {
    return reject(`customerRefId=${customerRefId} 被签 message 与业务 intent 不一致`);
  }
  if (intent.sourceAccountKey !== sourceAccountKey) {
    return reject(`customerRefId=${customerRefId} sourceAccountKey 与业务 intent 不一致`);
  }
  if (intent.vaultAddress !== vaultAddress || intent.vaultAddress !== transfer.authority) {
    return reject(`customerRefId=${customerRefId} source vault 与业务 intent 不一致`);
  }
  if (intent.destinationAddress !== parsed.destOwner) {
    return reject(`customerRefId=${customerRefId} destination 与业务 intent 不一致`);
  }
  if (intent.mintAddress !== transfer.mint) {
    return reject(`customerRefId=${customerRefId} mint 与业务 intent 不一致`);
  }
  if (intent.amountBaseUnits !== transfer.rawAmount.toString()) {
    return reject(`customerRefId=${customerRefId} amount 与业务 intent 不一致`);
  }
  if (!(await isTrustedDestination(env, parsed.destOwner))) {
    return reject(`目标地址 ${parsed.destOwner} 不在白名单且不是已知用户/平台地址`);
  }

  const quantity = Number(transfer.rawAmount) / 10 ** transfer.spec.decimals;
  const price = await resolveSymbolUsdPrice(env, transfer.spec.symbol);
  if (price === null) return reject(`无法为 mint=${transfer.mint}(${transfer.spec.symbol}) 解析 USD 单价`);
  const amountUsd = quantity * price;

  return applyAmountPolicy(env, {
    approvalId,
    sourceAccountKey,
    amountUsd,
    context: `MPC_SIGN mint=${transfer.spec.symbol} qty=${quantity} dest=${parsed.destOwner} customerRefId=${detail?.customerRefId ?? '-'}`,
    checkL1Gate: false,
  });
}

type ParseResult =
  | { ok: true; transfer: ParsedSplTransfer; destOwner: string }
  | { ok: false; reason: string };

/**
 * 反序列化并逐条校验平台发放交易的 Solana message。
 *
 * 允许的指令集合严格对齐 platform-payout.ts / mpcSignPayoutAttempt 实际构造的那几条：
 *   SystemProgram.nonceAdvance（仅兼容历史 durable nonce；出现时必须是首条，指令码 4）
 *   AssociatedToken 幂等建账（源/目标 ATA）
 *   SPL Token Transfer / TransferChecked（恰好 1 条）
 *   Memo（业务明细上链）
 *   ComputeBudget（当前未用，但纯手续费语义，放行）
 * 出现任何其它 programId / 其它 Token 指令（Approve/SetAuthority/Burn/CloseAccount…）→ 拒。
 */
async function parseSolanaPayoutMessage(
  raw: Uint8Array,
  vaultAddress: string,
  mints: Record<string, MintSpec>,
): Promise<ParseResult> {
  const { VersionedMessage, PublicKey } = await import('@solana/web3.js');
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');

  let message: any;
  try {
    message = VersionedMessage.deserialize(raw);
  } catch (e: any) {
    return { ok: false, reason: `被签数据无法反序列化为 Solana message: ${e?.message ?? e}` };
  }
  if (message.version !== 0) {
    // 平台一律 compileToV0Message()；legacy 版本出现即异常来源
    return { ok: false, reason: `只接受 v0 message（实际 version=${String(message.version)}）` };
  }
  if ((message.addressTableLookups?.length ?? 0) > 0) {
    // 走地址表查找时账户无法在本地解析 ⇒ 校验不了目标，直接拒
    return { ok: false, reason: 'message 使用了地址表查找(addressTableLookups)，账户不可解析' };
  }

  const keys: string[] = (message.staticAccountKeys as Array<{ toBase58(): string }>).map((k) => k.toBase58());
  const instructions: Array<{ programIdIndex: number; accountKeyIndexes: number[]; data: Uint8Array }> =
    message.compiledInstructions ?? [];
  if (instructions.length === 0) return { ok: false, reason: 'message 无任何指令' };

  // ATA 建账指令登记的 (ata → {owner, mint})，用于确定目标 ATA 的 owner
  const ataOwners = new Map<string, { owner: string; mint: string }>();
  const transfers: ParsedSplTransfer[] = [];

  for (let i = 0; i < instructions.length; i++) {
    const ix = instructions[i]!;
    const programId = keys[ix.programIdIndex];
    if (!programId) return { ok: false, reason: `指令 #${i} programIdIndex 越界` };
    const acct = (n: number): string | undefined => keys[ix.accountKeyIndexes[n] ?? -1];
    const data = ix.data ?? new Uint8Array(0);

    switch (programId) {
      case SOLANA_PROGRAMS.SYSTEM: {
        // 只允许 AdvanceNonceAccount（4 字节 LE 指令码 = 4）
        if (data.length < 4) return { ok: false, reason: `指令 #${i} System 指令数据过短` };
        const code = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true);
        if (code !== 4) return { ok: false, reason: `指令 #${i} 只允许 System nonceAdvance（实际指令码 ${code}）` };
        if (i !== 0) return { ok: false, reason: `指令 #${i} nonceAdvance 必须位于首条` };
        break;
      }
      case SOLANA_PROGRAMS.ATA: {
        // Create(空 data) / CreateIdempotent([1])；账户序：[payer, ata, owner, mint, …]
        if (data.length > 0 && data[0] !== 0 && data[0] !== 1) {
          return { ok: false, reason: `指令 #${i} ATA 指令码 ${data[0]} 不被允许` };
        }
        const ata = acct(1); const owner = acct(2); const mint = acct(3);
        if (!ata || !owner || !mint) return { ok: false, reason: `指令 #${i} ATA 建账账户不完整` };
        ataOwners.set(ata, { owner, mint });
        break;
      }
      case SOLANA_PROGRAMS.TOKEN: {
        const tag = data[0];
        if (tag === 3) {
          // Transfer: [source, dest, authority]，data = [3, amount u64]
          if (data.length < 9) return { ok: false, reason: `指令 #${i} Token Transfer 数据长度非法` };
          const sourceAta = acct(0); const destAta = acct(1); const authority = acct(2);
          if (!sourceAta || !destAta || !authority) return { ok: false, reason: `指令 #${i} Token Transfer 账户不完整` };
          // mint 不在指令里 ⇒ 反推：source ATA 必须等于「某个允许 mint + 期望金库」派生出的 ATA。
          // 这一步同时锁死了 (a) 源必须是该金库、(b) mint 必须在白名单内。
          let matched: { mint: string; spec: MintSpec } | null = null;
          for (const [mint, spec] of Object.entries(mints)) {
            try {
              const derived = getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(vaultAddress)).toBase58();
              if (derived === sourceAta) { matched = { mint, spec }; break; }
            } catch { /* 派生失败（地址非法）视为不匹配 */ }
          }
          if (!matched) {
            return { ok: false, reason: `Token Transfer 源账户 ${sourceAta} 不是金库 ${vaultAddress} 的允许 mint ATA` };
          }
          transfers.push({ mint: matched.mint, spec: matched.spec, sourceAta, destAta, authority, rawAmount: readU64LE(data, 1) });
        } else if (tag === 12) {
          // TransferChecked: [source, mint, dest, authority]，data = [12, amount u64, decimals u8]
          if (data.length < 10) return { ok: false, reason: `指令 #${i} Token TransferChecked 数据长度非法` };
          const sourceAta = acct(0); const mint = acct(1); const destAta = acct(2); const authority = acct(3);
          if (!sourceAta || !mint || !destAta || !authority) return { ok: false, reason: `指令 #${i} TransferChecked 账户不完整` };
          const spec = mints[mint];
          if (!spec) return { ok: false, reason: `mint ${mint} 不在 MPC Sign 允许清单内` };
          try {
            const derived = getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(vaultAddress)).toBase58();
            if (derived !== sourceAta) {
              return { ok: false, reason: `TransferChecked 源账户 ${sourceAta} 不是金库 ${vaultAddress} 的 ${mint} ATA` };
            }
          } catch (e: any) {
            return { ok: false, reason: `派生金库 ATA 失败: ${e?.message ?? e}` };
          }
          transfers.push({ mint, spec, sourceAta, destAta, authority, rawAmount: readU64LE(data, 1) });
        } else {
          // Approve / Revoke / SetAuthority / MintTo / Burn / CloseAccount … 一律拒
          return { ok: false, reason: `指令 #${i} 不允许的 SPL Token 指令码 ${String(tag)}` };
        }
        break;
      }
      case SOLANA_PROGRAMS.MEMO:
      case SOLANA_PROGRAMS.COMPUTE_BUDGET:
        // Memo/ComputeBudget 不具备动账能力
        break;
      default:
        return { ok: false, reason: `指令 #${i} programId ${programId} 不在允许清单内` };
    }
  }

  if (transfers.length !== 1) {
    // 平台发放路径恒为「恰好一条转账」；多条/零条都不是已知形态
    return { ok: false, reason: `期望恰好 1 条 SPL 转账指令，实际 ${transfers.length} 条` };
  }
  const transfer = transfers[0]!;
  if (transfer.authority !== vaultAddress) {
    return { ok: false, reason: `转账 authority ${transfer.authority} 与金库地址 ${vaultAddress} 不一致` };
  }
  if (transfer.rawAmount <= 0n) return { ok: false, reason: '转账金额为 0' };

  // 目标 owner：只认同一条 message 里 ATA 建账指令声明的 owner，且必须能派生回同一个 ATA
  const declared = ataOwners.get(transfer.destAta);
  if (!declared) {
    return { ok: false, reason: `目标 ATA ${transfer.destAta} 在本 message 中无对应 ATA 建账指令，无法确定收款人` };
  }
  if (declared.mint !== transfer.mint) {
    return { ok: false, reason: `目标 ATA 声明的 mint ${declared.mint} 与转账 mint ${transfer.mint} 不一致` };
  }
  try {
    const derived = getAssociatedTokenAddressSync(new PublicKey(transfer.mint), new PublicKey(declared.owner)).toBase58();
    if (derived !== transfer.destAta) {
      return { ok: false, reason: `目标 ATA ${transfer.destAta} 与 owner=${declared.owner} 派生结果不符` };
    }
  } catch (e: any) {
    return { ok: false, reason: `派生目标 ATA 失败: ${e?.message ?? e}` };
  }

  return { ok: true, transfer, destOwner: declared.owner };
}

// ─────────────────────────────────────────────────────────────────────────────
// 额度闸门（USD）
// ─────────────────────────────────────────────────────────────────────────────

async function applyAmountPolicy(
  env: Env,
  p: {
    approvalId: string;
    sourceAccountKey: string;
    amountUsd: number;
    context: string;
    checkL1Gate: boolean;
    coinKey?: string;
  },
): Promise<CosignerDecisionResult> {
  const { approvalId, sourceAccountKey, amountUsd } = p;
  const walletTag = inferWalletTag(sourceAccountKey, env);
  const policy = POLICY[walletTag] ?? POLICY.hot!;
  const usd = (v: number) => v.toFixed(2);

  // 0. 出金 L1 专属闸门：单笔 < 自动放行额度（管理后台策略表同源）自动放行；
  //    >= 额度本应由 Java 按同一额度路由到 L2（人工审批），出现在 L1 即异常，拒绝
  if (p.checkL1Gate && walletTag === 'l1') {
    const singleLimit = await l1SingleLimit(env, p.coinKey);
    if (amountUsd >= singleLimit) {
      await triggerAlert(env, `[Co-Signer] REJECT: L1 出金单笔 $${usd(amountUsd)} >= $${singleLimit}（应走 L2 人工审批，疑似路由异常）${p.context}`);
      return {
        approvalId,
        decision: 'REJECT',
        reason: `L1 single tx $${usd(amountUsd)} >= $${singleLimit}, must route via L2 (manual approval)`,
      };
    }
  }

  // 1. 单笔限额（USD）
  if (amountUsd > policy.singleTxLimit) {
    await triggerAlert(env, `[Co-Signer] REJECT: single tx $${usd(amountUsd)} > limit $${policy.singleTxLimit} (account: ${sourceAccountKey}, ${p.context})`);
    return {
      approvalId,
      decision: 'REJECT',
      reason: `Single tx amount $${usd(amountUsd)} exceeds ${walletTag} limit $${policy.singleTxLimit}`,
    };
  }

  // 2. 每小时累计限额（D1 持久化）——先占额度再放行：
  //    reserveHourlySpend 返回的 total【已含本次】，并发回调不可能都读到自己入账前的旧值。
  const hourlyLimit = hourlyLimitFor(env, walletTag, policy);
  const hourlyTotal = await reserveHourlySpend(env, {
    approvalId,
    accountKey: sourceAccountKey,
    amountUsd,
    walletTag,
  });
  if (hourlyTotal > hourlyLimit) {
    // 本次被拒 → 退还占用，别让被拒的尝试白吃掉后续合法额度
    await releaseHourlySpend(env, approvalId);
    await triggerAlert(env, `[Co-Signer] REJECT: hourly total $${usd(hourlyTotal)} > limit $${hourlyLimit} (account: ${sourceAccountKey}, ${p.context})`);
    return {
      approvalId,
      decision: 'REJECT',
      reason: `Hourly accumulation $${usd(hourlyTotal)} exceeds ${walletTag} limit $${hourlyLimit}`,
    };
  }

  await pruneSpendLedger(env);

  // 3. 大额延迟（返回 delayMs，webhook.handler 按 Co-Signer 的 5s 响应窗口裁剪并告警）
  let delayMs = 0;
  if (amountUsd > policy.largeAmountThreshold) {
    delayMs = policy.largeAmountDelayMs;
    await triggerAlert(env, `[Co-Signer] ⚠️ 大额放行（${walletTag} $${usd(amountUsd)} > $${policy.largeAmountThreshold}，本小时累计 $${usd(hourlyTotal)}）：${p.context}`);
  }

  return {
    approvalId,
    decision: 'APPROVE',
    reason: `Policy check passed ($${usd(amountUsd)} ${walletTag}, hourly $${usd(hourlyTotal)}/$${hourlyLimit})`,
    delayMs,
  };
}

/**
 * 向 Lark 发送告警（复用现有 Lark 通知模式）
 */
async function triggerAlert(env: Env, message: string): Promise<void> {
  console.error('[Safeheron Alert]', message);
  const webhookUrl = (env as any).LARK_WEBHOOK_URL;
  if (!webhookUrl) return;
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: `🚨 ${message}` } }),
    });
  } catch (e) {
    console.error('[Alert] Failed to send Lark notification:', e);
  }
}
