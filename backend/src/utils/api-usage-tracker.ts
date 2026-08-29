/**
 * 第三方 API 用量自建计数器（Ankr / TronGrid 没有官方用量查询接口，只能自己记；
 * Jupiter 有限流响应头，落地成快照方便告警）。
 *
 * 复用 D1StateStore 背后的同一张 kv_store 表，不新增 schema。
 * 计数走原子 UPSERT（INSERT ... ON CONFLICT DO UPDATE），避免高并发下
 * D1StateStore.get()+put() 两步式读写在竞态下互相覆盖丢计数。
 *
 * 这里只做「有没有出问题」级别的近似统计，不是精确账单 —— Ankr/TronGrid 官方本就
 * 没有用量 API，精确额度仍需人工登录控制台核对（见 checkThirdPartyApiUsage 的 footer 提示）。
 */

import { drainAnkrCallCounts } from '../ankr-fetch-patch';

const COUNTER_TTL = 2 * 24 * 3600; // 48h：够跨日读「今天」，又不会无限堆积
const SNAPSHOT_TTL = 3600; // 1h：限流快照只关心最新值

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function dateKey(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('date must be YYYY-MM-DD');
  return value;
}

async function incrementUsageCounter(
  db: D1Database,
  key: string,
  amount: number,
  ttlSeconds = COUNTER_TTL,
): Promise<void> {
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  await db
    .prepare(
      `INSERT INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS REAL) + ? AS TEXT), expires_at = ?`,
    )
    .bind(key, String(amount), expiresAt, amount, expiresAt)
    .run();
}

async function readCounter(db: D1Database, key: string): Promise<number> {
  const row = await db.prepare('SELECT value FROM kv_store WHERE key = ?').bind(key).first<{ value: string }>();
  return row ? parseFloat(row.value) || 0 : 0;
}

// ── Ankr ──────────────────────────────────────────────────────────────────
// 只按 HTTP 状态分类（429 限流 / 5xx 网关或上游故障 / network 请求本身失败），
// 不检查 body 里的 JSON-RPC 级错误（如 -32079）—— 那需要 clone+读取每个响应体，
// Ankr 是调用量最大的依赖，给热路径加这个开销不划算。

export type AnkrErrorReason = '429' | '5xx' | 'network' | 'other';

export function classifyAnkrErrorStatus(status: number): AnkrErrorReason {
  if (status === 429) return '429';
  if (status >= 500) return '5xx';
  return 'other';
}

export async function recordAnkrError(db: D1Database, reason: AnkrErrorReason): Promise<void> {
  await incrementUsageCounter(db, `usage:ankr:errors:${todayKey()}:${reason}`, 1);
}

export async function getAnkrErrorCountsToday(db: D1Database): Promise<Record<AnkrErrorReason, number>> {
  const date = todayKey();
  const [r429, r5xx, network, other] = await Promise.all([
    readCounter(db, `usage:ankr:errors:${date}:429`),
    readCounter(db, `usage:ankr:errors:${date}:5xx`),
    readCounter(db, `usage:ankr:errors:${date}:network`),
    readCounter(db, `usage:ankr:errors:${date}:other`),
  ]);
  return { '429': r429, '5xx': r5xx, network, other };
}

/**
 * 请求量估算（不是真实 credit 消耗，只是自数的调用次数）——落 D1 的部分，
 * 累加的是 ankr-fetch-patch.ts 里 drainAnkrCallCounts() 读出的内存计数。
 */
export async function recordAnkrCallVolume(db: D1Database, chainCounts: Record<string, number>): Promise<void> {
  const date = todayKey();
  const entries = Object.entries(chainCounts).filter(([, n]) => n > 0);
  if (!entries.length) return;
  await Promise.all(entries.map(([chain, n]) => incrementUsageCounter(db, `usage:ankr:calls:${date}:${chain}`, n)));
}

/**
 * 把本 isolate 内存里攒的 Ankr 调用计数落盘（drain + 累加 D1）。
 *
 * 必须由 fetch / scheduled 入口在【每次调用结束时】调用（fetch 走 ctx.waitUntil），
 * 即"承接流量的 isolate 自己负责落盘"。不能指望 2 小时一趟的用量 cron 来 drain——
 * scheduled 事件和 fetch 流量往往跑在不同 isolate 上，cron 那个 isolate 的内存计数
 * 几乎恒为 0，而真正有流量的 isolate 攒的计数会随 isolate 回收整体丢失
 * （2026-07-05/06 日报"Ankr 请求量≈0"的根因就是这个）。
 * 没有待落盘计数时 recordAnkrCallVolume 直接早退，零 I/O。
 */
export async function flushAnkrCallVolume(db: D1Database | undefined): Promise<void> {
  if (!db) return;
  await recordAnkrCallVolume(db, drainAnkrCallCounts());
}

export async function getAnkrCallVolumeToday(db: D1Database): Promise<{ total: number; byChain: Record<string, number> }> {
  const date = todayKey();
  const prefix = `usage:ankr:calls:${date}:`;
  const { results } = await db
    .prepare(`SELECT key, value FROM kv_store WHERE key >= ? AND key < ?`)
    .bind(prefix, prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1))
    .all<{ key: string; value: string }>();
  const byChain: Record<string, number> = {};
  let total = 0;
  for (const row of results ?? []) {
    const chain = row.key.slice(prefix.length);
    const n = parseFloat(row.value) || 0;
    byChain[chain] = n;
    total += n;
  }
  return { total, byChain };
}

// ── Jupiter ───────────────────────────────────────────────────────────────
// ⚠️ 2026-07-04 实测：本项目实际调用的免 key `lite-api.jup.ag`（price/v3、swap/v1）
// 不返回 x-ratelimit-* 响应头——官方文档里的限流头是 dev.jup.ag/api.jup.ag 新开发者
// 平台（需要注册 key）才有的。这里仍然按头解析（万一以后切到有 key 的 endpoint 就自动生效），
// 但目前这段基本是空跑，daily digest 里 Jupiter 限流余量这一行大概率不会出现。
// 429 计数不受影响：它读的是 HTTP status，跟 lite-api 也照样有效。

export interface JupiterRateLimitSnapshot {
  remaining: number;
  current: number;
  resetAt: number;
  observedAt: number;
}

const JUPITER_SNAPSHOT_KEY = 'usage:jupiter:ratelimit';

export async function recordJupiterRateLimit(db: D1Database | undefined, res: Response): Promise<void> {
  if (!db) return;
  const remaining = res.headers.get('x-ratelimit-remaining');
  const current = res.headers.get('x-ratelimit-current');
  const reset = res.headers.get('x-ratelimit-reset');

  const tasks: Promise<unknown>[] = [];
  if (remaining !== null || current !== null) {
    const snapshot: JupiterRateLimitSnapshot = {
      remaining: remaining !== null ? Number(remaining) : -1,
      current: current !== null ? Number(current) : -1,
      resetAt: reset !== null ? Number(reset) : 0,
      observedAt: Math.floor(Date.now() / 1000),
    };
    const expiresAt = Math.floor(Date.now() / 1000) + SNAPSHOT_TTL;
    tasks.push(
      db
        .prepare(
          `INSERT INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
        )
        .bind(JUPITER_SNAPSHOT_KEY, JSON.stringify(snapshot), expiresAt)
        .run(),
    );
  }
  if (res.status === 429) {
    tasks.push(incrementUsageCounter(db, `usage:jupiter:429:${todayKey()}`, 1));
  }
  await Promise.all(tasks).catch(() => {});
}

export async function getJupiterUsageSnapshot(db: D1Database): Promise<JupiterRateLimitSnapshot | null> {
  const row = await db.prepare('SELECT value FROM kv_store WHERE key = ?').bind(JUPITER_SNAPSHOT_KEY).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as JupiterRateLimitSnapshot;
  } catch {
    return null;
  }
}

export async function getJupiter429CountToday(db: D1Database): Promise<number> {
  return readCounter(db, `usage:jupiter:429:${todayKey()}`);
}

// ── TronSave ──────────────────────────────────────────────────────────────

export async function recordTronSaveSpend(db: D1Database, usd: number): Promise<void> {
  if (!(usd > 0)) return;
  await incrementUsageCounter(db, `usage:tronsave:spend-usd:${todayKey()}`, usd);
}

export async function getTronSaveSpendToday(db: D1Database): Promise<number> {
  return readCounter(db, `usage:tronsave:spend-usd:${todayKey()}`);
}

export async function getTronSaveSpendForDate(db: D1Database, date: string): Promise<number> {
  return readCounter(db, `usage:tronsave:spend-usd:${dateKey(date)}`);
}

// ── CatFee（主用能量供应商，见 services/catfee-energy-rental.ts / energy-rental.ts）───

export async function recordCatFeeSpend(db: D1Database, usd: number): Promise<void> {
  if (!(usd > 0)) return;
  await incrementUsageCounter(db, `usage:catfee:spend-usd:${todayKey()}`, usd);
}

export async function getCatFeeSpendToday(db: D1Database): Promise<number> {
  return readCounter(db, `usage:catfee:spend-usd:${todayKey()}`);
}

export async function getCatFeeSpendForDate(db: D1Database, date: string): Promise<number> {
  return readCounter(db, `usage:catfee:spend-usd:${dateKey(date)}`);
}

// ── Privy Gas Sponsorship（Solana/Ethereum 代付，美元预付）────────────────────
// Privy 无查询余额/额度的公开 API（信用卡绑定美元预付，余额在 Privy Dashboard 后台）。
// 只能通过累计每笔交易响应里的 gas_credits_charged_usd 估算消耗，用于日报/告警。
// 真实余额仍需人工登录 Privy Dashboard 核对。

export async function recordPrivyGasSponsorSpend(db: D1Database | undefined, usd: number): Promise<void> {
  if (!db || !(usd > 0)) return;
  await incrementUsageCounter(db, `usage:privy:gas-sponsor-usd:${todayKey()}`, usd);
}

export async function getPrivyGasSponsorSpendToday(db: D1Database): Promise<number> {
  return readCounter(db, `usage:privy:gas-sponsor-usd:${todayKey()}`);
}

export async function getPrivyGasSponsorSpendForDate(db: D1Database, date: string): Promise<number> {
  return readCounter(db, `usage:privy:gas-sponsor-usd:${dateKey(date)}`);
}

/** Store the cumulative Privy Apps gas-spend value returned for the current day. */
export async function setPrivyGasSponsorSpendToday(db: D1Database | undefined, usd: number): Promise<void> {
  return setPrivyGasSponsorSpendForDate(db, todayKey(), usd);
}

/** Store a cumulative Privy Apps gas-spend snapshot for an explicit UTC date. */
export async function setPrivyGasSponsorSpendForDate(db: D1Database | undefined, date: string, usd: number): Promise<void> {
  if (!db || !Number.isFinite(usd) || usd < 0) return;
  const key = `usage:privy:gas-sponsor-usd:${dateKey(date)}`;
  const expiresAt = Math.floor(Date.now() / 1000) + COUNTER_TTL;
  await db.prepare(
    `INSERT INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
  ).bind(key, String(usd), expiresAt).run();
}

// ── TronGrid（仅覆盖仍留在 TronGrid 上的两个端点：checkEnergy / getTronNativeBalance）──

export async function recordTronGridError(db: D1Database): Promise<void> {
  await incrementUsageCounter(db, `usage:trongrid:errors:${todayKey()}`, 1);
}

export async function getTronGridErrorCountToday(db: D1Database): Promise<number> {
  return readCounter(db, `usage:trongrid:errors:${todayKey()}`);
}
