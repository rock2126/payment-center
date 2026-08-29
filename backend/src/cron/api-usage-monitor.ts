/**
 * 第三方 API 用量/账单监控
 *
 * 覆盖：Ankr（自建请求量估算 + 错误计数，官方无 credit/用量查询 API）、
 * Jupiter（SOL/EVM 价格 + 兑换用的限流响应头快照）、TronSave（自建能量租赁每日消耗汇总）、
 * CoinMarketCap（官方 /v1/key/info 剩余额度）、TronGrid（仍保留在 TronGrid 上的两个端点的错误计数）、
 * Cloudflare Workers（官方 GraphQL Analytics API 查本 Worker 自己的月请求量/计费额度，非估算）。
 *
 * Ankr 请求量是近似值：ankr-fetch-patch.ts 里每次请求同步 +1 内存计数（零 I/O，不拖慢热路径），
 * 由 index.ts 的 fetch/scheduled 入口在每次调用结束时 flushAnkrCallVolume() 落 D1 累加成当天总量
 * （这里 tick 时也顺手 drain 一次本 isolate 的，让报表包含最新增量）。
 * 不是真实账单，每次日报/告警都带一条提醒：真实 credit 余额仍需人工登录 Ankr 控制台核对。
 *
 * 复用 wallet-monitor.ts 的 sendLarkTable 卡片，不引入新机制。不做去重——独立 webhook
 * （区别于其它巡检用的告警频道），独立 cron trigger 每 2 小时一趟，每次都发最新卡片。
 */

import type { Env } from '../index';
import { sendLarkTable, type LarkTableRow } from './wallet-monitor';
import {
  getAnkrErrorCountsToday,
  flushAnkrCallVolume,
  getAnkrCallVolumeToday,
  getJupiterUsageSnapshot,
  getJupiter429CountToday,
  getTronSaveSpendToday,
  getTronSaveSpendForDate,
  getCatFeeSpendToday,
  getCatFeeSpendForDate,
  getTronGridErrorCountToday,
} from '../utils/api-usage-tracker';

// 🔒 账单告警 webhook 只从 env.BILLING_LARK_WEBHOOK_URL 读。
// 这里原先内置一条 https://open.larksuite.com/... 字面量做兜底：机器人 webhook 是
// 「拿到 URL 就能往群里发消息」的凭证，写进源码等于永久进 git 历史，且 env 缺失时
// 又会落回硬编码地址，secret 化毫无意义。未配置时 sendLarkTable 会跳过并打警告。

// 2026-07-20 拿到一份 Ankr 官方按 (chain,method) 出的当日账单 CSV 反推出来的固定单价：
// Solana 侧所有方法（getSignaturesForAddress/getMultipleAccounts/getBalance...）统一
// 500 credits/次；EVM(eth/bsc)、TRON(tron/tron_jsonrpc) 侧所有方法统一 200 credits/次——
// 不是按方法复杂度算的，是按链固定费率。同一天 Solana 调用量占比 85.8%、credits 占比
// 更高，就是"量大 + 单价贵 2.5 倍"叠加的结果。这里只是按这个反推单价做估算，不是
// Ankr 官方接口（官方没有用量查询 API，见 checkThirdPartyApiUsage 顶部注释）。
const ANKR_CREDITS_PER_CALL: Record<string, number> = { solana: 500 };
const ANKR_CREDITS_PER_CALL_DEFAULT = 200;

function estimateAnkrCredits(byChain: Record<string, number>): number {
  let total = 0;
  for (const [chain, count] of Object.entries(byChain)) {
    total += count * (ANKR_CREDITS_PER_CALL[chain] ?? ANKR_CREDITS_PER_CALL_DEFAULT);
  }
  return total;
}

const ANKR_ERROR_ALERT_THRESHOLD = 20;
const TRONGRID_ERROR_ALERT_THRESHOLD = 10;
const TRONSAVE_DAILY_SPEND_ALERT_USD = 200;
const JUPITER_REMAINING_LOW_RATIO = 0.1;
const CMC_REMAINING_LOW_RATIO = 0.1;
const PRIVY_GAS_SPEND_ALERT_USD = 200; // Privy Gas Sponsorship 单日消耗告警阈值（USD）

// wrangler.toml 里的公开标识（非敏密），不是 secret：account_id / Worker 脚本名。
const CF_ACCOUNT_ID = 'ec9b597fa02615ca6a0e62b7ff35d0cc';
const CF_WORKER_SCRIPT_NAME = 'mullet-backend-serverless-prod'; // 2026-07-10 生产 worker 已改名，须与 wrangler.toml name 一致
const CF_WORKERS_QUOTA_DEFAULT = 10_000_000; // Workers Paid 标准月包含请求数，超出部分按量计费
const CF_QUOTA_ALERT_RATIO = 0.9; // 用到 90% 额度就提前告警，留出处理时间

interface CloudflareWorkersUsage {
  monthRequests: number;
  monthErrors: number;
  quota: number;
}

/**
 * Cloudflare 官方 GraphQL Analytics API —— 查这个 Worker 本月至今的真实请求量/错误数
 * （跟 Ankr 那种自建估算不一样，这是 Cloudflare 自己的计费口径，用来对比月度额度）。
 * 需要 CLOUDFLARE_API_TOKEN（Account Analytics:Read 权限）；未配置直接跳过该行。
 *
 * 字段名坑：数据集叫 workersInvocationsAdaptive，不是 workersInvocationsAdaptiveGroups
 * （后者根本不存在，实测会报 "unknown field"）。这个数据集不选 `dimensions` 时会自动把
 * 整个时间范围聚合成一行返回（而不是按行采样明细逐条返回再要自己 sum）——一旦加了
 * `dimensions { datetime }` 就会拆成多行采样点，得自己把每行 sum 加总才是总量，这里
 * 用不到明细，所以故意不选 dimensions。
 */
async function checkCloudflareWorkersUsage(env: Env): Promise<CloudflareWorkersUsage | null> {
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!token) return null;
  try {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const query = `
      query WorkersUsage($accountTag: String!, $scriptName: String!, $since: Time!, $until: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            workersInvocationsAdaptive(
              filter: { scriptName: $scriptName, datetime_geq: $since, datetime_lt: $until }
              limit: 1
            ) {
              sum { requests errors }
            }
          }
        }
      }
    `;
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        query,
        variables: {
          accountTag: CF_ACCOUNT_ID,
          scriptName: CF_WORKER_SCRIPT_NAME,
          since: monthStart.toISOString(),
          until: now.toISOString(),
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error(`[CfWorkersUsage] GraphQL HTTP ${res.status}: ${await res.text()}`);
      return null;
    }
    const body = (await res.json()) as {
      errors?: Array<{ message: string }>;
      data?: {
        viewer?: {
          accounts?: Array<{
            workersInvocationsAdaptive?: Array<{ sum?: { requests?: number; errors?: number } }>;
          }>;
        };
      };
    };
    if (body.errors?.length) {
      console.error(`[CfWorkersUsage] GraphQL error: ${JSON.stringify(body.errors).slice(0, 300)}`);
      return null;
    }
    const sum = body.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive?.[0]?.sum;
    if (!sum) return null;
    const quota = parseInt(env.CF_WORKERS_MONTHLY_QUOTA ?? '', 10) || CF_WORKERS_QUOTA_DEFAULT;
    return { monthRequests: sum.requests ?? 0, monthErrors: sum.errors ?? 0, quota };
  } catch (e) {
    console.error('[CfWorkersUsage] fetch error:', e);
    return null;
  }
}

/** CoinMarketCap 官方 /v1/key/info —— 免费/低量场景下多数部署不会配 CMC_API_KEY，未配置直接跳过该行。 */
async function checkCmcKeyInfo(env: Env): Promise<{ remaining: number; total: number } | null> {
  const apiKey = env.CMC_API_KEY;
  if (!apiKey) return null;
  try {
    const res = await fetch('https://pro-api.coinmarketcap.com/v1/key/info', {
      headers: { 'X-CMC_PRO_API_KEY': apiKey },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: {
        plan?: { credit_limit_monthly?: number };
        usage?: { current_month?: { credits_left?: number } };
      };
    };
    const total = body.data?.plan?.credit_limit_monthly ?? 0;
    const remaining = body.data?.usage?.current_month?.credits_left ?? 0;
    if (!total) return null;
    return { remaining, total };
  } catch {
    return null;
  }
}

/**
 * 查询 Privy Gas Sponsorship 今日消耗（USD）。
 *
 * Privy 无查询余额/额度的公开 API（信用卡绑定美元预付，余额在 Privy Dashboard 后台），
 * 但 SDK 提供 apps.getGasSpend() 查询指定钱包在某时间范围内的 gas credits 消耗（真实账单口径）。
 *
 * 钱包来源：从 D1 user_deposit_addresses 动态查询 SOL/ETH 用户钱包的 Privy walletId
 * （这些钱包归集/结算走 Privy Gas Sponsorship，产生消耗）。TRON 走能量租赁，不查。
 * getGasSpend 单次上限 100 个 wallet，超过则分批查询后汇总。
 *
 * @returns 今日消耗 USD；无钱包或查询失败返回 null（跳过该行）
 */
async function checkPrivyGasSpend(env: Env, date?: string): Promise<number | null> {
  const db = env.D1_SAFEHERON_DATABASE;
  if (!db) return null;

  const isWalletNotFoundError = (error: unknown): boolean => {
    const candidate = error as { status?: number; message?: string } | null;
    const message = candidate?.message ?? String(error);
    return candidate?.status === 404 || (/\b404\b/.test(message) && /wallet not found/i.test(message));
  };

  // 从 D1 动态查询 SOL/ETH 用户钱包的 Privy walletId（去重）
  let walletIds: string[] = [];
  try {
    const { drizzle } = await import('drizzle-orm/d1');
    const { inArray } = await import('drizzle-orm');
    const { userDepositAddresses } = await import('../database/privy-schema');
    const dbq = drizzle(db);
    const rows = await dbq
      .select({ walletId: userDepositAddresses.walletId })
      .from(userDepositAddresses)
      // 日终账单必须覆盖当天可能已转为 inactive 的历史钱包，不能只查当前 active 行。
      .where(inArray(userDepositAddresses.chainId, ['SOL', 'ETH']))
      .all();
    walletIds = [...new Set(rows.map((r) => r.walletId).filter(Boolean))];
  } catch (e: any) {
    console.error('[PrivyGasSpend] D1 wallet query failed:', e?.message ?? e);
    return null;
  }
  if (walletIds.length === 0) return null;

  try {
    const { PrivyClient } = await import('@privy-io/node');
    const privy = new PrivyClient({
      appId: env.PRIVY_APP_ID || '',
      appSecret: env.PRIVY_APP_SECRET || '',
    });
    const now = Date.now();
    const dayStart = date ? new Date(`${date}T00:00:00.000Z`) : new Date();
    if (!date) dayStart.setUTCHours(0, 0, 0, 0);
    const rangeEnd = date ? dayStart.getTime() + 24 * 60 * 60 * 1000 : now;
    if (!Number.isFinite(dayStart.getTime()) || rangeEnd > now + 60_000) throw new Error('invalid Privy gas-spend date');
    // Privy Node SDK exposes the Apps service through the apps() method.
    const apps = privy.apps();

    // 分批查询（每批 ≤100），汇总今日消耗
    let totalUsd = 0;
    let skippedWalletCount = 0;
    for (let i = 0; i < walletIds.length; i += 100) {
      const batch = walletIds.slice(i, i + 100);
      try {
        const res = await apps.getGasSpend({
          start_timestamp: dayStart.getTime(),
          end_timestamp: rangeEnd,
          wallet_ids: batch,
        });
        totalUsd += parseFloat(res.value) || 0;
      } catch (e: any) {
        // Privy rejects the whole batch when one historical wallet no longer exists.
        // Retry individually so valid wallets still contribute to the report.
        if (!isWalletNotFoundError(e)) throw e;
        for (const walletId of batch) {
          try {
            const res = await apps.getGasSpend({
              start_timestamp: dayStart.getTime(),
              end_timestamp: rangeEnd,
              wallet_ids: [walletId],
            });
            totalUsd += parseFloat(res.value) || 0;
          } catch (walletError: any) {
            if (!isWalletNotFoundError(walletError)) throw walletError;
            skippedWalletCount += 1;
          }
        }
      }
    }
    if (skippedWalletCount > 0) {
      console.warn(`[PrivyGasSpend] skipped ${skippedWalletCount} wallet(s) not found in Privy`);
    }

    // 同时累计到指定 UTC 日记账（供每日 Gas 对账使用）；0 也必须落库，避免沿用旧快照。
    {
      const { setPrivyGasSponsorSpendForDate } = await import('../utils/api-usage-tracker');
      // getGasSpend() already returns the cumulative amount for the requested day.
      // Store a snapshot; adding it on every two-hour cron would double-count the day.
      await setPrivyGasSponsorSpendForDate(db, date ?? new Date().toISOString().slice(0, 10), totalUsd).catch(() => {});
    }
    return totalUsd;
  } catch (e: any) {
    console.error('[PrivyGasSpend] query failed:', e?.message ?? e);
    return null;
  }
}

/**
 * 日终固化上一 UTC 日三方账单。Privy 重新按完整 [00:00,24:00) 区间查询真实账单；
 * CatFee/TronSave 从仍在 48h TTL 内的按日原子计数器取最终值。随后对账只读这张持久表，
 * 不再依赖“当天最后一次两小时巡检”或管理员打开页面。
 */
export async function finalizeProviderDailySpend(env: Env, date = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)): Promise<void> {
  const database = env.D1_SAFEHERON_DATABASE;
  if (!database) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date must be YYYY-MM-DD');
  const [privy, catfee, tronsave] = await Promise.all([
    checkPrivyGasSpend(env, date),
    getCatFeeSpendForDate(database, date),
    getTronSaveSpendForDate(database, date),
  ]);
  const { drizzle } = await import('drizzle-orm/d1');
  const { gasProviderDailySpend } = await import('../database/privy-schema');
  const db = drizzle(database);
  const snapshots: Array<[string, number, string]> = [
    ...(privy == null ? [] : [['Privy Gas Sponsorship', privy, 'privy_apps_getGasSpend_final'] as [string, number, string]]),
    ['CatFee', catfee, 'usage_tracker_final'],
    ['TronSave', tronsave, 'usage_tracker_final'],
  ];
  for (const [provider, amountUsd, source] of snapshots) {
    await db.insert(gasProviderDailySpend).values({ provider, spendDate: date, amountUsd: amountUsd.toFixed(4), source, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: [gasProviderDailySpend.provider, gasProviderDailySpend.spendDate],
        set: { amountUsd: amountUsd.toFixed(4), source, updatedAt: Date.now() },
      });
  }
}

export async function checkThirdPartyApiUsage(env: Env): Promise<void> {
  const db = env.D1_SAFEHERON_DATABASE;
  if (!db) return;

  // 把本 isolate 内存里攒的 Ankr 调用计数（每次请求同步 +1，零 I/O）落盘，再读当天累计总量。
  await flushAnkrCallVolume(db).catch(() => {});

  const [ankrErrors, ankrVolume, jupiterSnapshot, jupiter429, tronsaveSpend, trongridErrors, cmcInfo, cfWorkersUsage, privyGasSpend] = await Promise.all([
    getAnkrErrorCountsToday(db),
    getAnkrCallVolumeToday(db),
    getJupiterUsageSnapshot(db),
    getJupiter429CountToday(db),
    getTronSaveSpendToday(db),
    getTronGridErrorCountToday(db),
    checkCmcKeyInfo(env),
    checkCloudflareWorkersUsage(env),
    checkPrivyGasSpend(env),
  ]);

  // 日账单快照不能依赖管理员打开页面才落库；两小时监控每次幂等覆盖当天值，
  // 供历史区间和次日对账读取。
  try {
    const { drizzle } = await import('drizzle-orm/d1');
    const { gasProviderDailySpend } = await import('../database/privy-schema');
    const spendDate = new Date().toISOString().slice(0, 10);
    const dbq = drizzle(db);
    const catfeeSpend = await getCatFeeSpendToday(db);
    for (const [provider, amountUsd, source] of [
      ['Privy Gas Sponsorship', privyGasSpend ?? 0, 'privy_apps_getGasSpend'],
      ['CatFee', catfeeSpend, 'usage_tracker'],
      ['TronSave', tronsaveSpend, 'usage_tracker'],
    ] as const) {
      await dbq.insert(gasProviderDailySpend).values({ provider, spendDate, amountUsd: amountUsd.toFixed(4), source, updatedAt: Date.now() })
        .onConflictDoUpdate({
          target: [gasProviderDailySpend.provider, gasProviderDailySpend.spendDate],
          set: { amountUsd: amountUsd.toFixed(4), source, updatedAt: Date.now() },
        });
    }
  } catch (error) {
    console.error('[ApiUsage] provider daily spend persistence failed:', error);
  }

  const ankrTotal = ankrErrors['429'] + ankrErrors['5xx'] + ankrErrors.network + ankrErrors.other;
  const topChains = Object.entries(ankrVolume.byChain)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([chain, n]) => `${chain}:${n}`)
    .join(' ');

  const creditsEstimate = estimateAnkrCredits(ankrVolume.byChain);
  const topChainsByCredits = Object.entries(ankrVolume.byChain)
    .map(([chain, n]) => [chain, n * (ANKR_CREDITS_PER_CALL[chain] ?? ANKR_CREDITS_PER_CALL_DEFAULT)] as [string, number])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([chain, credits]) => `${chain}:${credits.toLocaleString()}`)
    .join(' ');

  const rows: LarkTableRow[] = [
    {
      name: 'Ankr 今日请求量估算',
      value: `约 ${ankrVolume.total} 次${topChains ? `（${topChains}）` : ''} —— 这是请求 API 接口的次数，Ankr 按合约调用计量 credit，两者不是同一维度`,
      ok: true,
    },
    {
      name: 'Ankr 今日预估credits',
      value: `约 ${creditsEstimate.toLocaleString()}${topChainsByCredits ? `（${topChainsByCredits}）` : ''} —— 按固定单价估算：Solana 500/次，EVM/TRON 200/次（2026-07-20 官方账单CSV反推），非真实账单`,
      ok: true,
    },
    {
      name: 'Ankr 今日错误',
      value: `${ankrTotal} 次（429:${ankrErrors['429']} 5xx:${ankrErrors['5xx']} 网络:${ankrErrors.network}）`,
      ok: ankrTotal < ANKR_ERROR_ALERT_THRESHOLD,
    },
    {
      name: 'TronSave 今日消耗（租赁能量）',
      value: `$${tronsaveSpend.toFixed(2)}`,
      ok: tronsaveSpend < TRONSAVE_DAILY_SPEND_ALERT_USD,
    },
    {
      name: 'Privy Gas Sponsorship 今日消耗',
      value: privyGasSpend == null ? '无可用钱包或查询失败，跳过' : `$${privyGasSpend.toFixed(2)}`,
      ok: privyGasSpend == null || privyGasSpend < PRIVY_GAS_SPEND_ALERT_USD,
    },
    {
      name: 'TronGrid 今日错误（查能量/TRX 原生余额）',
      value: env.TRONGRID_API_KEY ? `${trongridErrors} 次` : `${trongridErrors} 次（⚠️ 未配置 TRONGRID_API_KEY，走公共限流）`,
      ok: trongridErrors < TRONGRID_ERROR_ALERT_THRESHOLD && !!env.TRONGRID_API_KEY,
    },
  ];

  if (jupiterSnapshot && jupiterSnapshot.remaining >= 0) {
    const bucket = jupiterSnapshot.remaining + jupiterSnapshot.current;
    const ratio = bucket > 0 ? jupiterSnapshot.remaining / bucket : 1;
    rows.push({
      name: 'Jupiter 限流余量（SOL/EVM 价格 + 兑换）',
      value: `remaining=${jupiterSnapshot.remaining} current=${jupiterSnapshot.current}`,
      ok: ratio > JUPITER_REMAINING_LOW_RATIO,
    });
  }
  rows.push({
    name: 'Jupiter 今日 429（SOL/EVM 价格 + 兑换）',
    value: `${jupiter429} 次`,
    ok: jupiter429 === 0,
  });

  if (cmcInfo) {
    const ratio = cmcInfo.total > 0 ? cmcInfo.remaining / cmcInfo.total : 1;
    rows.push({
      name: 'CoinMarketCap 剩余额度',
      value: `${cmcInfo.remaining}/${cmcInfo.total}`,
      ok: ratio > CMC_REMAINING_LOW_RATIO,
    });
  }

  if (cfWorkersUsage) {
    const ratio = cfWorkersUsage.quota > 0 ? cfWorkersUsage.monthRequests / cfWorkersUsage.quota : 0;
    rows.push({
      name: 'Cloudflare Workers 本月请求量',
      value: `${cfWorkersUsage.monthRequests.toLocaleString()} / ${cfWorkersUsage.quota.toLocaleString()}（${(ratio * 100).toFixed(1)}%，错误 ${cfWorkersUsage.monthErrors} 次） —— Cloudflare 官方计费口径，非估算`,
      ok: ratio < CF_QUOTA_ALERT_RATIO,
    });
  } else if (!env.CLOUDFLARE_API_TOKEN) {
    rows.push({
      name: 'Cloudflare Workers 本月请求量',
      value: '未配置 CLOUDFLARE_API_TOKEN，无法查询',
      ok: true,
    });
  }

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const hasAlert = rows.some((r) => !r.ok);
  const footer =
    '📌 提醒：Ankr/TronGrid 官方都没有用量查询接口，以上请求量/错误数是自建近似计数，不是真实账单——请定期登录 https://www.ankr.com 控制台核对真实 credit/账单余额。';

  // 不做去重：每次 tick（2 小时一趟）都发一张最新卡片。
  const title = hasAlert ? '🚨 第三方 API 用量告警' : '💳 第三方 API 用量日报';
  const finalFooter = hasAlert ? `⚠️ 至少一项指标超过阈值。${footer}` : footer;
  await sendLarkTable(title, timestamp, rows, finalFooter, (env as any).BILLING_LARK_WEBHOOK_URL);
}

/**
 * 每日 Gas 对账（每日 cron 触发）。
 *
 * 比对「链上真实 Gas 消耗」与「服务商账单/自建记账」：
 *   ① 链上侧：gas_transactions（status=confirmed）按日累计的真实 Gas 量（原生币），
 *      按链单独列示（SOL/ETH/TRX）。
 *   ② 账单侧：Privy Gas Sponsorship（USD，真实账单）、CatFee（能量租赁）、TronSave（能量租赁）。
 *
 * 用 Lark 表格发送日报；差异（链上原生币量 vs 账单 USD）之间有汇率折算，不直接做
 * 数值比对，而是两侧并列展示 + 超阈值告警（各处独立的 USD 单日消耗阈值）。
 * 不做去重：每日一趟发一张最新卡片。
 */
export async function checkDailyGasReconciliation(env: Env): Promise<void> {
  const db = env.D1_SAFEHERON_DATABASE;
  if (!db) return;

  // 先固化上一日完整账单，再落逐笔/聚合对账账本；Lark 只是摘要通知。
  const reconciliationDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await finalizeProviderDailySpend(env, reconciliationDate);
  const { runDailyGasReconciliation } = await import('../services/gas-reconciliation');
  const persisted = await runDailyGasReconciliation(env, reconciliationDate);
  const { drizzle } = await import('drizzle-orm/d1');
  const { eq } = await import('drizzle-orm');
  const { gasReconciliationRuns } = await import('../database/privy-schema');
  const summaries = await drizzle(db).select().from(gasReconciliationRuns)
    .where(eq(gasReconciliationRuns.reconDate, persisted.date)).all();
  const rows: LarkTableRow[] = summaries.length > 0
    ? summaries.map((summary) => ({
      name: summary.provider,
      value: `账单 $${Number(summary.billValueUsd).toFixed(4)} / 链上 $${Number(summary.onchainValueUsd).toFixed(4)} / 差异 $${Number(summary.differenceUsd).toFixed(4)}（${summary.recordCount} 条，异常 ${summary.mismatchCount}）`,
      ok: summary.status !== 'mismatch',
    }))
    : [{ name: 'Gas 对账', value: `${persisted.date} 暂无记录`, ok: true }];

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const hasAlert = rows.some((r) => !r.ok);
  const footer =
    `📌 已持久化对账日期 ${persisted.date}：${persisted.records} 条，差异/缺失 ${persisted.mismatches} 条。`
    + ' Safeheron 按 txKey 逐笔核对；Privy/CatFee/TronSave 因供应商只提供聚合账单，按日聚合核对。';
  await sendLarkTable(
    hasAlert ? '🚨 每日 Gas 对账告警' : '💰 每日 Gas 对账日报',
    timestamp,
    rows,
    footer,
    (env as any).BILLING_LARK_WEBHOOK_URL,
  );
}
