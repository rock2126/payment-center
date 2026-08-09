/**
 * Privy 钱包策略巡检
 *
 * 分页拉取 Privy App 下全部服务端钱包（GET /v1/wallets），逐个核对：
 *   1. policy   —— policy_ids 是否包含该链应挂的转账白名单 policy（见 utils/wallet-policy.ts）
 *   2. signer   —— additional_signers 是否包含 SESSION_SIGNER_ID（server-sign，日常签名者；仅 quorum 模式检查）
 *   3. 新钱包准入 —— created_at ≥ 2026-07-19 的钱包 owner 必须是 Mullet-Owner（WALLET_OWNER_QUORUM_ID），
 *      否则报 new-bad-owner；新钱包即使 owner 不在平台组（散户级 quorum/无 owner）也纳入巡检，不再只计数。
 *
 * 存量旧钱包（<2026-07-19）owner 是否为 Mullet-Owner 不算违规（2026-07-19 老板拍板：不强制迁移），
 * owner 归属仅在卡片的 owner 组 × 链 分组统计里呈现。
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
/** 新钱包准入线：此时刻起创建的钱包强制 owner=Mullet-Owner + 挂现行 policy */
const NEW_WALLET_CUTOFF_MS = Date.parse('2026-07-19T00:00:00Z');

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
  issues: string[]; // 'no-policy' | 'missing-signer' | 'new-bad-owner'
  policyIds: string[];
  ownerId: string | null;
}

/** 已知 policy id → 可读名（告警/接口展示用；不在表内的显示原始 id） */
const POLICY_NAMES: Record<string, string> = {
  // v1（Dashboard 手建，规则形状全错，2026-07-19 废弃）
  arn9gy4ajzo5pqwjtt24nnw8: 'v1-tron(废弃)',
  uyl5f11ekvl7oe3xbj1k1rvg: 'v1-sol(废弃)',
  uzfo4pwbw977lmcf8q9mzypf: 'v1-evm(废弃)',
  gqkd08la700cosylx6tp1zve: 'v1-musd(废弃)',
  // v2+（重建并真机验证；sol/musd 后续版本补 Memo 放行与划转 TransferChecked 规则）
  an0oj2imfb6bcxdhk9gi3vn9: 'v2-tron',
  pt7frcnv4vrjq5nipbeqiu5s: 'v2-sol(弃用缺Memo)',
  vi0qo6xxzmzbdsy48og2eoy7: 'v2-evm',
  nyioseinwene7a4rwar4sdjn: 'v2-musd(弃用含Burn)',
  g2t3xok578e87v0bmsjwy0pv: 'v3-musd(弃用缺Memo)',
  icoyyketweqnlpsad1uu1yqj: 'v3-sol',
  tkxpwv569ey5kgr2jbrjcdjb: 'v4-musd',
};

/** 当前策略的白名单说明（告警卡片"规则说明"段；改策略时同步维护，复核跑 misc/privy_policy_v2_create.py --verify） */
const POLICY_DESCRIPTIONS: Record<string, string> = {
  icoyyketweqnlpsad1uu1yqj: '归集金库 2hUzuY8T… 的 USDC/USDT ATA；ATA 程序+Memo（无资产权限）',
  tkxpwv569ey5kgr2jbrjcdjb: '四平台钱包 MUSD ATA；TransferChecked 限 MUSD 可任意收款人（划转）；ATA+Memo；无 Burn',
  vi0qo6xxzmzbdsy48og2eoy7: '原生→金库 0x4162…B66E0216；ERC-20 限 ETH/BSC USDT/USDC 四合约且 calldata 收款人=金库',
  an0oj2imfb6bcxdhk9gi3vn9: 'TRX→金库 TFvw…M1GgQ9；USDT 限 TR7NH… 合约且 calldata 收款人=金库',
};

/** owner 组 × 链 × 策略状态 的统计行（Lark 卡片主体） */
export interface GroupChainPolicyStat {
  group: string;      // Mullet-Owner / server-sign(旧owner) / legacy(fdfl30…)
  chainType: string;
  policyLabel: string; // 无策略 / v1-xxx(废弃) / v2-xxx / 原始id
  count: number;
  ok: boolean;         // 是否命中该链当前应挂的 policy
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
  /** owner 组 × 链 × 策略状态 统计（平台管理钱包） */
  groupStats: GroupChainPolicyStat[];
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
  const statCounts = new Map<string, GroupChainPolicyStat>();
  let managed = 0;
  let unmanaged = 0;

  const ownerGroupOf = (ownerId: string): string => {
    if (ownerId === env.WALLET_OWNER_QUORUM_ID) return 'Mullet-Owner';
    if (ownerId === env.SESSION_SIGNER_ID) return 'server-sign(旧owner)';
    if (!ownerId) return '(无owner)';
    if (managedOwnerIds.has(ownerId)) return `legacy(${ownerId.slice(0, 8)}…)`;
    return `外部(${ownerId.slice(0, 8)}…)`;
  };
  const policyLabelOf = (pids: string[]): string =>
    pids.length === 0 ? '无策略' : pids.map((p) => POLICY_NAMES[p] ?? p).join('+');

  for (const w of wallets) {
    byChain[w.chain_type] = (byChain[w.chain_type] ?? 0) + 1;
    const ownerId = w.owner_id ?? 'null';
    ownerCounts[ownerId] = (ownerCounts[ownerId] ?? 0) + 1;

    // 新钱包（≥准入线）不论 owner 归属都纳入巡检；旧钱包非平台 owner 只计数
    const isNew = (w.created_at ?? 0) >= NEW_WALLET_CUTOFF_MS;
    if (!managedOwnerIds.has(w.owner_id ?? '') && !isNew) {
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

    // owner 组 × 链 × 策略状态 统计（告警卡主体）
    {
      const group = ownerGroupOf(w.owner_id ?? '');
      const label = policyLabelOf(policyIds);
      const ok = expectedPolicies.length === 0 || policyIds.some((p) => expectedPolicies.includes(p));
      const key = `${group}|${w.chain_type}|${label}`;
      const row = statCounts.get(key);
      if (row) row.count++;
      else statCounts.set(key, { group, chainType: w.chain_type, policyLabel: label, count: 1, ok });
    }

    // 该链配置了应挂 policy 才检查（test/dev 未建 policy 的链不误报）
    if (expectedPolicies.length > 0 && !policyIds.some((p) => expectedPolicies.includes(p))) {
      issues.push('no-policy');
    }
    // 新钱包准入：owner 必须是 Mullet-Owner
    if (isNew && env.WALLET_OWNER_QUORUM_ID && (w.owner_id ?? '') !== env.WALLET_OWNER_QUORUM_ID) {
      issues.push('new-bad-owner');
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
  // 排序：Mullet-Owner 组置顶，组内按链、不合规在前、数量降序
  const groupStats = [...statCounts.values()].sort((a, b) =>
    (a.group === 'Mullet-Owner' ? 0 : 1) - (b.group === 'Mullet-Owner' ? 0 : 1) ||
    a.group.localeCompare(b.group) || a.chainType.localeCompare(b.chainType) ||
    Number(a.ok) - Number(b.ok) || b.count - a.count,
  );

  const result: PolicyAuditResult = {
    total: wallets.length,
    byChain,
    managed,
    unmanaged,
    unmanagedExamples,
    compliant: managed - violations.length,
    violations,
    groupStats,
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
    const lastFingerprint = await env.stateStore?.get(ALERT_FINGERPRINT_KV_KEY);
    if (forceAlert || fingerprint !== lastFingerprint) {
      await sendPolicyAuditAlert(env, result);
      result.alerted = true;
      await env.stateStore?.put(ALERT_FINGERPRINT_KV_KEY, fingerprint, { expirationTtl: 7 * 86400 });
    }
  } else {
    // 全部合规：从"有违规"转绿的那一轮（指纹还在）或手动触发时推绿色确认卡；
    // 持续全绿的常规轮次不重复推。随后清指纹，下次再出现违规能立刻告警。
    const lastFingerprint = await env.stateStore?.get(ALERT_FINGERPRINT_KV_KEY);
    if (forceAlert || lastFingerprint) {
      await sendPolicyAuditAlert(env, result);
      result.alerted = true;
    }
    await env.stateStore?.delete(ALERT_FINGERPRINT_KV_KEY);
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
    'missing-signer': '缺server-sign签名者',
    'new-bad-owner': '新钱包(≥7.19号)Owner非Mullet-Owner',
  };

  // 卡片主体 = owner 组 × 链 × 策略状态 统计（Mullet-Owner 置顶、不合规在前）
  const rows: LarkTableRow[] = result.groupStats.slice(0, MAX_ALERT_ROWS).map((s) => ({
    name: `${s.group} ${s.chainType}`,
    value: `${s.policyLabel} ×${s.count}`,
    ok: s.ok,
  }));

  const hidden = result.groupStats.length - rows.length;

  // 违规钱包明细段：链+钱包ID / 问题+现挂策略+owner组 / 完整地址（缺 policy 排前，最多 MAX_ALERT_ROWS 条）
  const ownerGroupOf = (ownerId: string | null): string => {
    if (ownerId === env.WALLET_OWNER_QUORUM_ID) return 'Mullet-Owner';
    if (ownerId === env.SESSION_SIGNER_ID) return 'server-sign';
    if (!ownerId) return '(无owner)';
    return `${ownerId.slice(0, 8)}…`;
  };
  const detailSorted = [...result.violations].sort(
    (a, b) => Number(b.issues.includes('no-policy')) - Number(a.issues.includes('no-policy')),
  );
  const detailRows: LarkTableRow[] = detailSorted.slice(0, MAX_ALERT_ROWS).map((v) => ({
    name: `${v.chainType} ${v.walletId}`,
    value: `${v.issues.map((i) => issueLabel[i] ?? i).join('+')}｜挂:${v.policyIds.length ? v.policyIds.map((p) => POLICY_NAMES[p] ?? p).join('+') : '无'}｜${ownerGroupOf(v.ownerId)}`,
    address: v.address,
    ok: false,
  }));
  const detailHidden = result.violations.length - detailRows.length;
  if (detailRows.length > 0) {
    rows.push({ name: '── 违规钱包明细 ──', value: `共 ${result.violations.length} 个${detailHidden > 0 ? `（下表列前 ${detailRows.length}）` : ''}`, ok: false });
    rows.push(...detailRows);
  }

  // 当前各链应挂策略的白名单说明（按 env 配置的现行 id 输出）
  const currentPolicyLines = [
    env.PRIVY_POLICY_ID_SOLANA, env.PRIVY_POLICY_ID_SOLANA_MUSD,
    env.PRIVY_POLICY_ID_EVM, env.PRIVY_POLICY_ID_TRON,
  ].filter((v): v is string => !!v).map((id) =>
    `· **${POLICY_NAMES[id] ?? id}**（${id.slice(0, 8)}…）：${POLICY_DESCRIPTIONS[id] ?? '（说明未登记，跑 misc/privy_policy_v2_create.py --verify 核对）'}`);

  const footer = [
    `共 ${result.total} 个钱包：平台管理 ${result.managed}（违规 ${result.violations.length}：` +
      `${Object.entries(result.issueCounts).map(([k, n]) => `${issueLabel[k] ?? k}×${n}`).join('，')}），` +
      `非平台 owner ${result.unmanaged} 个只计数`,
    hidden > 0 ? `统计行超出 ${MAX_ALERT_ROWS} 已截断，全量见 GET /api/v1/wallets/policy-audit` : null,
    detailHidden > 0 ? `违规明细仅列前 ${MAX_ALERT_ROWS} 个（缺 policy 优先），其余 ${detailHidden} 个见 GET /api/v1/wallets/policy-audit` : '钱包级全量明细见 GET /api/v1/wallets/policy-audit',
    result.truncated ? `⚠️ 翻页达上限 ${MAX_PAGES}×100，结果不完整` : null,
    '',
    '**当前策略白名单**（复核：misc/privy_policy_v2_create.py --verify）',
    ...currentPolicyLines,
    '',
    '补挂 policy 需钱包 owner key 签名：Mullet-Owner 组跑 misc/privy_owner_policy_patch.py（需 owner key）；server-sign/legacy 组可用后端持有的 key 批量补',
  ].filter((l) => l !== null).join('\n');

  const envLabel = env.NODE_ENV === 'production' ? '' : `[${env.NODE_ENV ?? '?'}] `;
  await sendLarkTable(
    result.violations.length > 0
      ? `🛡️ ${envLabel}Privy 钱包策略巡检：${result.violations.length} 个钱包不合规`
      : `✅ ${envLabel}Privy 钱包策略巡检：全部合规（${result.managed} 个平台钱包）`,
    new Date().toISOString(),
    rows,
    footer,
    webhookUrl,
  );
}
