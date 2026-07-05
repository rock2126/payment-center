/**
 * Ankr 域名白名单全局注入 —— ⚠️ 必须作为 index.ts 的【第一个 import】。
 *
 * 背景：Ankr 白名单按 API key 校验请求的 Referer/Origin，而 Workers 的 fetch 默认不带这两个头。
 * 本模块在加载时 monkey-patch globalThis.fetch：命中 rpc.ankr.com 且配置了域名时注入 Referer/Origin。
 *
 * 为什么必须第一个 import：@solana/web3.js 在【模块加载时】执行 `var fetchImpl = globalThis.fetch`
 * 把 fetch 引用一次性抓走（调用时不再读全局）。web3.js 被多个文件静态 import，会在 index.ts 的
 * import 阶段就加载。若本 patch 晚于 web3.js 加载，它抓到的就是未打补丁的原始 fetch，注入永远无效
 * （典型现象：web3.js getBalance 抛 `StructError ... received [object Object]`，实为 Ankr "Origin not allowed"）。
 * 作为首个 import 可保证 patch 先于任何库的 fetch 捕获安装。
 * ethers（调用时才读全局 fetch、且动态 import）与裸 fetch 本就不受顺序影响。
 */
let ankrWhitelistDomain: string | undefined;

/** 由 fetch/scheduled 入口在每次调用时写入（静态配置，无跨请求泄露风险）。 */
export function setAnkrWhitelistDomain(domain: string | undefined): void {
  ankrWhitelistDomain = domain;
}

/**
 * Ankr 用量监控用的 D1 句柄 —— 官方没有用量查询 API，只能在这唯一拦截所有 Ankr 请求的
 * 地方自己计数错误。由 fetch/scheduled 入口写入，同 ankrWhitelistDomain 的模式。
 */
let ankrUsageDb: D1Database | undefined;
export function setAnkrUsageDb(db: D1Database | undefined): void {
  ankrUsageDb = db;
}

/**
 * 只按 HTTP 状态分类计数（429/5xx/网络错误），不检查 body 里的 JSON-RPC 级错误
 * （如 -32079 origin not allowed）—— 那需要 clone+读取每个响应体，Ankr 是调用量
 * 最大的依赖，给热路径加这个开销不划算。计数失败绝不能影响真正的业务调用。
 */
function trackAnkrOutcome(responsePromise: Promise<Response>): void {
  const db = ankrUsageDb;
  if (!db) return;
  (async () => {
    const { recordAnkrError, classifyAnkrErrorStatus } = await import('./utils/api-usage-tracker');
    try {
      const res = await responsePromise;
      if (!res.ok) await recordAnkrError(db, classifyAnkrErrorStatus(res.status));
    } catch {
      await recordAnkrError(db, 'network').catch(() => {});
    }
  })().catch(() => {});
}

/**
 * 请求量估算 —— Ankr 官方没有 credit/账单查询 API，只能自己数调用次数当近似替代
 * （不是真实 credit 消耗，只是"打了多少次"）。内存计数，不在热路径写 D1；
 * 由 fetch/scheduled 入口在【每次调用结束时】经 flushAnkrCallVolume() 读走+清零落 D1
 * （fetch 走 waitUntil）。⚠️ 不能只靠用量 cron 来 drain：scheduled 和 fetch 流量往往
 * 在不同 isolate，cron 那个 isolate 的计数恒近 0，有流量的 isolate 计数随回收丢光——
 * 2026-07-05/06 日报"请求量≈0"的根因。isolate 崩溃丢最后一次未落盘的增量仍可能，误差很小。
 */
const ankrCallCounts: Record<string, number> = {};

function ankrChainFromUrl(url: string): string {
  const m = url.match(/rpc\.ankr\.com\/(?:premium-http\/)?([a-z0-9_]+)/i);
  return m?.[1]?.toLowerCase() ?? 'unknown';
}

/** 供 api-usage-monitor.ts 调用：读走当前累计并清零。 */
export function drainAnkrCallCounts(): Record<string, number> {
  const snapshot = { ...ankrCallCounts };
  for (const k of Object.keys(ankrCallCounts)) delete ankrCallCounts[k];
  return snapshot;
}

const __ankrOriginalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = function ankrAwareFetch(input: any, init?: any): Promise<Response> {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url ?? '';
  const isAnkr = typeof url === 'string' && url.includes('rpc.ankr.com');

  let result: Promise<Response>;
  if (ankrWhitelistDomain && isAnkr) {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    if (!headers.has('Referer')) headers.set('Referer', ankrWhitelistDomain);
    if (!headers.has('Origin')) headers.set('Origin', ankrWhitelistDomain);
    result = __ankrOriginalFetch(input, { ...(init ?? {}), headers });
  } else {
    result = __ankrOriginalFetch(input as any, init);
  }
  if (isAnkr) {
    const chain = ankrChainFromUrl(url);
    ankrCallCounts[chain] = (ankrCallCounts[chain] ?? 0) + 1;
    trackAnkrOutcome(result);
  }
  return result;
} as typeof fetch;
