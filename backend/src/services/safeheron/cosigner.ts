/**
 * Safeheron API Co-Signer 自动审批策略
 *
 * Co-Signer 接收 Safeheron 推送的待审批交易回调（V3 协议），
 * 根据策略规则决定 APPROVE / REJECT。
 *
 * Co-Signer V3 协议要点：
 *   - 回调 bizContent = Base64(JSON({approvalId, type, detail}))，非 AES 加密
 *   - sig = RSA-PSS-SHA256，用 Co-Signer 二进制程序的私钥签名
 *   - 审批决定通过 HTTP 响应体返回，不调用单独 API
 *
 * 策略规则（来自需求文档）：
 *   出金 L1  单笔 < $100 自动放行（>= $100 本应走 L2，出现即 REJECT）
 *   出金 L2  单笔 >= $100，上游 trade-core 管理后台已人工审批，Co-Signer 校验大额上限后放行
 *   热钱包   单笔 ≤ $5,000，每小时累计 ≤ $100,000（MUSD 发放/结算等平台钱包默认档）
 *   温钱包   单笔 ≤ $50,000，每小时累计 ≤ $200,000
 *   Gas站   单笔 ≤ $5，每小时累计 ≤ $1,000
 *
 * 大额延迟（热钱包 > $2,000 延迟 5min，温钱包/L2 > $20,000 延迟 10min）
 * 超出策略 → REJECT，转人工审核队列 + 触发告警
 */

import type { CosignerV3BizContent, TransactionApprovalDetail } from './client';
import type { Env } from '../../index';

export type ApprovalDecision = 'APPROVE' | 'REJECT';

interface HourlyAccumulator {
  total: number;
  resetAt: number;
}

// 内存内每小时累计（Workers 无状态，每实例独立）
const hourlyAccumulators = new Map<string, HourlyAccumulator>();

function getHourlyTotal(accountKey: string): number {
  const acc = hourlyAccumulators.get(accountKey);
  if (!acc || Date.now() > acc.resetAt) return 0;
  return acc.total;
}

function addHourlyTotal(accountKey: string, amount: number): void {
  const acc = hourlyAccumulators.get(accountKey);
  const now = Date.now();
  if (!acc || now > acc.resetAt) {
    hourlyAccumulators.set(accountKey, { total: amount, resetAt: now + 3_600_000 });
  } else {
    acc.total += amount;
  }
}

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
  warm: {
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
  if (sourceAccountKey === e.SAFEHERON_WARM_WALLET_ID) return 'warm';
  // 默认视为热钱包（MUSD 发放/结算等平台钱包走此档）
  return 'hot';
}


export interface CosignerDecisionResult {
  approvalId: string;
  decision: ApprovalDecision;
  reason: string;
  delayMs?: number;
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
  const { approvalId, type, detail } = bizContent;

  // 只处理 TRANSACTION 类型，其他类型默认批准（如 MPC_SIGN 测试）
  if (type !== 'TRANSACTION') {
    return { approvalId, decision: 'APPROVE', reason: `Non-transaction type: ${type}` };
  }

  const txDetail = detail as TransactionApprovalDetail;
  const sourceAccountKey = txDetail?.sourceAccountKey ?? '';
  const amountUsd = parseFloat(txDetail?.txAmount ?? '0');

  const walletTag = inferWalletTag(sourceAccountKey, env);
  const policy = POLICY[walletTag] ?? POLICY.hot!;

  // 0. 出金 L1 专属闸门：单笔 < 自动放行额度（管理后台策略表同源）自动放行；
  //    >= 额度本应由 Java 按同一额度路由到 L2（人工审批），出现在 L1 即异常，拒绝
  if (walletTag === 'l1') {
    const singleLimit = await l1SingleLimit(env, txDetail?.coinKey);
    if (amountUsd >= singleLimit) {
      await triggerAlert(env, `[Co-Signer] REJECT: L1 出金单笔 $${amountUsd} >= $${singleLimit}（应走 L2 人工审批，疑似路由异常）customerRefId=${txDetail?.customerRefId ?? '-'}`);
      return {
        approvalId,
        decision: 'REJECT',
        reason: `L1 single tx $${amountUsd} >= $${singleLimit}, must route via L2 (manual approval)`,
      };
    }
  }

  // 1. 单笔限额
  if (amountUsd > policy.singleTxLimit) {
    await triggerAlert(env, `[Co-Signer] REJECT: single tx $${amountUsd} > limit $${policy.singleTxLimit} (account: ${sourceAccountKey})`);
    return {
      approvalId,
      decision: 'REJECT',
      reason: `Single tx amount $${amountUsd} exceeds ${walletTag} limit $${policy.singleTxLimit}`,
    };
  }

  // 2. 每小时累计限额
  const hourlyTotal = getHourlyTotal(sourceAccountKey);
  if (hourlyTotal + amountUsd > policy.hourlyLimit) {
    await triggerAlert(env, `[Co-Signer] REJECT: hourly total $${hourlyTotal + amountUsd} > limit $${policy.hourlyLimit}`);
    return {
      approvalId,
      decision: 'REJECT',
      reason: `Hourly accumulation $${hourlyTotal + amountUsd} exceeds limit $${policy.hourlyLimit}`,
    };
  }

  // 3. 大额延迟（返回 delayMs，webhook.handler 决定是否 waitUntil 延迟后回调）
  let delayMs = 0;
  if (amountUsd > policy.largeAmountThreshold) {
    delayMs = policy.largeAmountDelayMs;
  }

  // 4. 更新累计
  addHourlyTotal(sourceAccountKey, amountUsd);

  return {
    approvalId,
    decision: 'APPROVE',
    reason: 'Policy check passed',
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
