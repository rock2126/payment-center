/**
 * Privy 钱包策略巡检
 *
 * 分页拉取 Privy App 下全部服务端钱包（GET /v1/wallets），逐个核对：
 *   1. policy   —— policy_ids 是否包含该链应挂的转账白名单 policy（见 utils/wallet-policy.ts）
 *   2. owner    —— owner_id 是否为 WALLET_OWNER_QUORUM_ID（Mullet-Owner；未配 quorum 时退化为 server-sign）
 *   3. signer   —— additional_signers 是否包含 SESSION_SIGNER_ID（server-sign，日常签名者；仅 quorum 模式检查）
 *
 * 只报告、不修复：额外签名者无权 PATCH 存量钱包 policy（owner 级操作，Mullet-Owner key 冷存），
 * 发现漏挂后需人工在 Privy Dashboard 用 owner key 补挂。
 *
 * 告警去重：对违规钱包 id 列表做指纹存 KV，指纹不变不重复推 Lark（7 天后过期兜底重提醒）。
 */

import type { Env } from '../index';
import { expectedPolicyIdsForChain } from '../utils/wallet-policy';
import { sendLarkTable, type LarkTableRow } from './wallet-monitor';

const PRIVY_BASE_URL = 'https://api.privy.io';
/** 单次巡检最多翻页数（100/页；防 subrequest 超限，超出会在结果里标 truncated）。
 * 实测生产分页有重叠（fetch 6097 → 去重 3403），页数按含重叠口径留足余量。 */
const MAX_PAGES = 150;
const ALERT_FINGERPRINT_KV_KEY = 'privy:policy-audit:last-alert-fingerprint';

interface PrivyWallet {
  id: string;
  address: string;
  chain_type: string;
  owner_id?: string | null;
  additional_signers?: Array<{ signer_id: string }>;
  policy_ids?: string[];
  created_at?: number;
}

export interface WalletViolation {
  walletId: string;
  address: string;
  chainType: string;
  issues: string[]; // 'no-policy' | 'legacy-owner' | 'missing-signer'
  policyIds: string[];
  ownerId: string | null;
}

export interface PolicyAuditResult {
  total: number;
  byChain: Record<string, number>;
  /** 平台管理钱包数（owner ∈ Mullet-Owner/server-sign/legacy quorum）；巡检只对这部分逐个核对 */
  managed: number;
  /** 非平台 owner 的钱包（散户级 quorum/测试遗留）——只计数+示例，不逐个报违规 */
  unmanaged: number;
  unmanagedExamples: Array<{ walletId: string; address: string; chainType: string; ownerId: string | null }>;
  compliant: number;
  violations: WalletViolation[];
  /** owner_id 分布（top 10，含 null） */
  ownerDistribution: Record<string, number>;
  /** 达到 MAX_PAGES 上限提前截断（结果不完整） */
  truncated: boolean;
  /** 各 issue 类型计数 */
  issueCounts: Record<string, number>;
  alerted: boolean;
}

function privyHeaders(env: Env): Record<string, string> {
  const token = btoa(`${env.PRIVY_APP_ID}:${env.PRIVY_APP_SECRET}`);
  return {
    Authorization: `Basic ${token}`,
    'privy-app-id': env.PRIVY_APP_ID || '',
    'Content-Type': 'application/json',
  };
}

async function listAllWallets(env: Env): Promise<{ wallets: PrivyWallet[]; truncated: boolean }> {
  // Privy 翻页窗口有重叠（实测同一钱包会出现在多页），必须按 id 去重
  const byId = new Map<string, PrivyWallet>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${PRIVY_BASE_URL}/v1/wallets`);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url.toString(), { headers: privyHeaders(env) });
    if (!res.ok) {
      throw new Error(`Privy list wallets failed: HTTP ${res.status} ${await res.text()}`);
    }
    const body: any = await res.json();
    const data: PrivyWallet[] = body?.data ?? [];
    for (const w of data) byId.set(w.id, w);
    cursor = body?.next_cursor ?? null;
    if (!cursor || data.length === 0) return { wallets: [...byId.values()], truncated: false };
  }
  return { wallets: [...byId.values()], truncated: true };
}

/**
 * 主入口：巡检 + （违规集合变化时）Lark 告警。
 * @param forceAlert 手动触发时可强制推送（忽略指纹去重）
 */
export async function auditPrivyWalletPolicies(env: Env, forceAlert = false): Promise<PolicyAuditResult> {
  if (!env.PRIVY_APP_ID || !env.PRIVY_APP_SECRET) {
    throw new Error('PRIVY_APP_ID / PRIVY_APP_SECRET not configured');
  }

  const { wallets, truncated } = await listAllWallets(env);

  const expectedOwner = env.WALLET_OWNER_QUORUM_ID || env.SESSION_SIGNER_ID || '';
  const quorumMode = !!(env.WALLET_OWNER_QUORUM_ID && env.WALLET_OWNER_QUORUM_ID !== env.SESSION_SIGNER_ID);
  // 平台管理钱包的 owner 集合：当前 Owner + server-sign（旧 owner=signer 模式）+ 历史 quorum（如 fdfl30…，
  // prod 存量 2400+ 个旧钱包的 owner）。其余 owner（散户级 quorum/测试遗留）只计数不逐个报违规。
  const managedOwnerIds = new Set(
    [
      env.WALLET_OWNER_QUORUM_ID,
      env.SESSION_SIGNER_ID,
      ...(env.PRIVY_LEGACY_OWNER_QUORUM_IDS ?? '').split(',').map((s) => s.trim()),
    ].filter((v): v is string => !!v),
  );

  const byChain: Record<string, number> = {};
  const ownerCounts: Record<string, number> = {};
  const issueCounts: Record<string, number> = {};
  const violations: WalletViolation[] = [];
  const unmanagedExamples: PolicyAuditResult['unmanagedExamples'] = [];
  let managed = 0;
  let unmanaged = 0;

  for (const w of wallets) {
    byChain[w.chain_type] = (byChain[w.chain_type] ?? 0) + 1;
    const ownerId = w.owner_id ?? 'null';
    ownerCounts[ownerId] = (ownerCounts[ownerId] ?? 0) + 1;

    if (!managedOwnerIds.has(w.owner_id ?? '')) {
      unmanaged++;
      if (unmanagedExamples.length < 10) {
        unmanagedExamples.push({ walletId: w.id, address: w.address, chainType: w.chain_type, ownerId: w.owner_id ?? null });
      }
      continue;
    }
    managed++;

    const issues: string[] = [];
    const policyIds = w.policy_ids ?? [];
    const expectedPolicies = expectedPolicyIdsForChain(env, w.chain_type);

    // 该链配置了应挂 policy 才检查（test/dev 未建 policy 的链不误报）
    if (expectedPolicies.length > 0 && !policyIds.some((p) => expectedPolicies.includes(p))) {
      issues.push('no-policy');
    }
    // owner 未迁到 Mullet-Owner 的历史钱包（迁移需现 owner key 签名，人工处理）
    if (expectedOwner && (w.owner_id ?? '') !== expectedOwner) {
      issues.push('legacy-owner');
    }
    if (quorumMode && (w.owner_id ?? '') === env.WALLET_OWNER_QUORUM_ID) {
      const signers = (w.additional_signers ?? []).map((s) => s.signer_id);
      if (env.SESSION_SIGNER_ID && !signers.includes(env.SESSION_SIGNER_ID)) {
        issues.push('missing-signer');
      }
    }

    if (issues.length > 0) {
      for (const i of issues) issueCounts[i] = (issueCounts[i] ?? 0) + 1;
      violations.push({
        walletId: w.id,
        address: w.address,
        chainType: w.chain_type,
        issues,
        policyIds,
        ownerId: w.owner_id ?? null,
      });
    }
  }

  const ownerDistribution = Object.fromEntries(
    Object.entries(ownerCounts).sort((a, b) => b[1] - a[1]).slice(0, 10),
  );

  const result: PolicyAuditResult = {
    total: wallets.length,
    byChain,
    managed,
    unmanaged,
    unmanagedExamples,
    compliant: managed - violations.length,
    violations,
    ownerDistribution,
    truncated,
    issueCounts,
    alerted: false,
  };

  console.log(
    `[PolicyAudit] total=${result.total} managed=${managed} unmanaged=${unmanaged} compliant=${result.compliant} ` +
    `violations=${violations.length} issues=${JSON.stringify(issueCounts)} byChain=${JSON.stringify(byChain)}${truncated ? ' (TRUNCATED)' : ''}`,
  );

  // ── 告警（指纹去重：违规钱包集合没变就不重复刷群） ──
  if (violations.length > 0) {
    const fingerprint = violations.map((v) => `${v.walletId}:${v.issues.join(',')}`).sort().join('|');
    const lastFingerprint = await env.KV?.get(ALERT_FINGERPRINT_KV_KEY);
    if (forceAlert || fingerprint !== lastFingerprint) {
      await sendPolicyAuditAlert(env, result);
      result.alerted = true;
      await env.KV?.put(ALERT_FINGERPRINT_KV_KEY, fingerprint, { expirationTtl: 7 * 86400 });
    }
  } else {
    // 全部合规：清指纹，下次再出现违规能立刻告警
    await env.KV?.delete(ALERT_FINGERPRINT_KV_KEY);
  }

  return result;
}

const MAX_ALERT_ROWS = 20;

async function sendPolicyAuditAlert(env: Env, result: PolicyAuditResult): Promise<void> {
  // 独立告警群（钱包策略巡检量大且是治理类信息，不挤占错误告警群）；未配置回退错误群
  const webhookUrl = env.LARK_POLICY_AUDIT_WEBHOOK_URL || env.LARK_ERROR_WEBHOOK_URL;
  if (!webhookUrl) {
    console.warn('[PolicyAudit] LARK_POLICY_AUDIT_WEBHOOK_URL/LARK_ERROR_WEBHOOK_URL not configured, skip alert');
    return;
  }

  const issueLabel: Record<string, string> = {
    'no-policy': '缺白名单policy',
    'legacy-owner': 'Owner未迁Mullet-Owner',
    'missing-signer': '缺server-sign签名者',
  };

  // 缺 policy 的排前面（资金安全风险 > owner 归属历史欠账）
  const sorted = [...result.violations].sort(
    (a, b) => Number(b.issues.includes('no-policy')) - Number(a.issues.includes('no-policy')),
  );
  const rows: LarkTableRow[] = sorted.slice(0, MAX_ALERT_ROWS).map((v) => ({
    name: `${v.chainType} ${v.walletId}`,
    value: v.issues.map((i) => issueLabel[i] ?? i).join(' + '),
    address: v.address,
    ok: false,
  }));

  const hidden = result.violations.length - rows.length;
  const footer = [
    `共 ${result.total} 个钱包（平台管理 ${result.managed}，非平台 owner ${result.unmanaged} 个只计数），` +
      `违规 ${result.violations.length} 个（${Object.entries(result.issueCounts).map(([k, n]) => `${issueLabel[k] ?? k}×${n}`).join('，')}）`,
    hidden > 0 ? `表格仅列前 ${MAX_ALERT_ROWS} 个，全量见 GET /api/v1/wallets/policy-audit` : '',
    result.truncated ? `⚠️ 翻页达上限 ${MAX_PAGES}×100，结果不完整` : '',
    '补挂 policy 需钱包 owner key 签名：旧 owner(server-sign/legacy quorum)钱包可用后端持有的 key 批量补；Mullet-Owner 钱包需人工用 owner key 操作',
  ].filter(Boolean).join('\n');

  const envLabel = env.NODE_ENV === 'production' ? '' : `[${env.NODE_ENV ?? '?'}] `;
  await sendLarkTable(
    `🛡️ ${envLabel}Privy 钱包策略巡检：${result.violations.length} 个钱包不合规`,
    new Date().toISOString(),
    rows,
    footer,
    webhookUrl,
  );
}
