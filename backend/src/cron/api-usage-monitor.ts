/**
 * 第三方 API 用量/账单监控
 *
 * 覆盖：Ankr（自建请求量估算 + 错误计数，官方无 credit/用量查询 API）、
 * Jupiter（SOL/EVM 价格 + 兑换用的限流响应头快照）、TronSave（自建能量租赁每日消耗汇总）、
 * CoinMarketCap（官方 /v1/key/info 剩余额度）、TronGrid（仍保留在 TronGrid 上的两个端点的错误计数）。
 *
 * Ankr 请求量是近似值：ankr-fetch-patch.ts 里每次请求同步 +1 内存计数（零 I/O，不拖慢热路径），
 * 这里每次 tick 读走+清零、落 D1 累加成当天总量——isolate 被回收会丢未落盘的部分，是已知误差。
 * 不是真实账单，每次日报/告警都带一条提醒：真实 credit 余额仍需人工登录 Ankr 控制台核对。
 *
 * 复用 wallet-monitor.ts 的 sendLarkTable 卡片 + D1KVAdapter 去重，不引入新机制。
 * 独立 webhook（区别于其它巡检用的告警频道），走每 10 分钟 cron 复用 tick：
 *   - 任一指标超阈值 → 立即告警（6h 去重）
 *   - 否则每天发一次routine 日报（~20h 去重）
 */

import type { Env } from '../index';
import { D1KVAdapter } from '../services/d1-kv-adapter';
import { sendLarkTable, type LarkTableRow } from './wallet-monitor';
import { drainAnkrCallCounts } from '../ankr-fetch-patch';
import {
  getAnkrErrorCountsToday,
  recordAnkrCallVolume,
  getAnkrCallVolumeToday,
  getJupiterUsageSnapshot,
  getJupiter429CountToday,
  getTronSaveSpendToday,
  getTronGridErrorCountToday,
} from '../utils/api-usage-tracker';

const BILLING_LARK_WEBHOOK_URL =
  'https://open.larksuite.com/open-apis/bot/v2/hook/c5e73964-f874-4435-92b2-a3c1a32c1061';

const ALERT_DEDUP_TTL = 6 * 3600;
const DAILY_DIGEST_TTL = 20 * 3600; // 一天内首个 */10 tick 发一次，不是精确 24h 周期

const ANKR_ERROR_ALERT_THRESHOLD = 20;
const TRONGRID_ERROR_ALERT_THRESHOLD = 10;
const TRONSAVE_DAILY_SPEND_ALERT_USD = 200;
const JUPITER_REMAINING_LOW_RATIO = 0.1;
const CMC_REMAINING_LOW_RATIO = 0.1;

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

export async function checkThirdPartyApiUsage(env: Env): Promise<void> {
  const db = env.D1_SAFEHERON_DATABASE;
  if (!db) return;
  const kv = new D1KVAdapter(db);

  // 把内存里攒的 Ankr 调用计数（每次请求同步 +1，零 I/O）落盘，再读当天累计总量。
  await recordAnkrCallVolume(db, drainAnkrCallCounts()).catch(() => {});

  const [ankrErrors, ankrVolume, jupiterSnapshot, jupiter429, tronsaveSpend, trongridErrors, cmcInfo] = await Promise.all([
    getAnkrErrorCountsToday(db),
    getAnkrCallVolumeToday(db),
    getJupiterUsageSnapshot(db),
    getJupiter429CountToday(db),
    getTronSaveSpendToday(db),
    getTronGridErrorCountToday(db),
    checkCmcKeyInfo(env),
  ]);

  const ankrTotal = ankrErrors['429'] + ankrErrors['5xx'] + ankrErrors.network + ankrErrors.other;
  const topChains = Object.entries(ankrVolume.byChain)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([chain, n]) => `${chain}:${n}`)
    .join(' ');

  const rows: LarkTableRow[] = [
    {
      name: 'Ankr 今日请求量估算',
      value: `约 ${ankrVolume.total} 次${topChains ? `（${topChains}）` : ''} —— 自数近似值非真实 credit`,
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

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const hasAlert = rows.some((r) => !r.ok);
  const footer =
    '📌 提醒：Ankr/TronGrid 官方都没有用量查询接口，以上请求量/错误数是自建近似计数，不是真实账单——请定期登录 https://www.ankr.com 控制台核对真实 credit/账单余额。';

  if (hasAlert) {
    const alertDedupKey = 'usage-monitor:alert';
    if (!(await kv.get(alertDedupKey))) {
      await kv.put(alertDedupKey, '1', { expirationTtl: ALERT_DEDUP_TTL });
      // 告警已经把当天摘要发了一遍，顺带占掉日报名额，避免同一 tick 内重复推两张卡片
      await kv.put('usage-monitor:daily-digest', '1', { expirationTtl: DAILY_DIGEST_TTL });
      await sendLarkTable('🚨 第三方 API 用量告警', timestamp, rows, `⚠️ 至少一项指标超过阈值。${footer}`, BILLING_LARK_WEBHOOK_URL);
    }
    return;
  }

  const digestDedupKey = 'usage-monitor:daily-digest';
  if (!(await kv.get(digestDedupKey))) {
    await kv.put(digestDedupKey, '1', { expirationTtl: DAILY_DIGEST_TTL });
    await sendLarkTable('📊 第三方 API 用量日报', timestamp, rows, footer, BILLING_LARK_WEBHOOK_URL);
  }
}
