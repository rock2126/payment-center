/**
 * Admin 接口鉴权公共工具：常量时间比较 + 最小审计日志 + 扫描聚合检测。
 *
 * ADMIN_API_KEY 等长期凭证一旦泄漏（如误写进文档），唯一的事后止损手段是
 * 能从日志里看出"谁在什么时候用什么 key 调了哪个接口"。这里只记 key 的短哈希指纹
 * （SHA-256 后 6 位十六进制），不落原始 key 或其任何子串，日志本身不会成为新的泄漏面。
 *
 * deny 走 console.error：项目已有全局 console.error → Lark 告警 hook
 * （见 lark-error-alert.ts），未授权调用会自动触发告警，无需额外接线。
 * allow 走 console.log：仅落 tail 日志，避免正常管理操作把告警刷屏。
 *
 * 扫描聚合检测：单次 deny（如探测一个不存在的路径）是背景噪音，不代表攻击；
 * 但同一 IP 短时间内命中大量不同路径均被拒绝，是系统性扫描/爆破的信号，值得单独升级告警。
 * 用 D1StateStore（kv_store 表）按 IP 记录滚动窗口内命中的路径集合，见 trackDenyAndMaybeEscalate。
 */

import { D1StateStore } from '../services/d1-state-store';

export interface AdminAuditRequest {
  method: string;
  path: string;
  /** 客户端 IP（如 CF-Connecting-IP），用于扫描聚合检测；不传则跳过检测，不影响原有审计日志 */
  ip?: string | null;
  /** D1 绑定，用于扫描聚合检测的持久化；不传则跳过检测 */
  db?: D1Database;
}

const SCAN_WINDOW_SECONDS = 5 * 60;          // 滚动窗口：5 分钟
const SCAN_DISTINCT_PATH_THRESHOLD = 5;      // 窗口内命中 ≥5 个不同路径 → 判定为系统性扫描
const SCAN_ESCALATION_SUPPRESS_SECONDS = 30 * 60; // 同一 IP 30 分钟内只升级告警一次，避免刷屏

/** 记录本次 deny 的 (IP, 路径)，窗口内命中路径数达标则发一条独立的升级告警。 */
export async function trackDenyAndMaybeEscalate(ip: string | null | undefined, path: string, db: D1Database | undefined): Promise<void> {
  if (!ip || !db) return; // 调用点没传 IP/D1 时直接跳过，不影响原有的单条 deny 日志
  try {
    const kv = new D1StateStore(db);
    const key = `admin-scan:${ip}`;
    const now = Math.floor(Date.now() / 1000);

    // path → 最近一次命中时间戳。用 map 而不是逐次追加的数组：
    // 同一路径反复被拒（如误配置的客户端不断用错 key 重试同一接口）不会无界膨胀存储，
    // 且天然按路径去重，判定阈值只关心「窗口内不同路径数」。
    let hits: Record<string, number> = {};
    const raw = await kv.get(key);
    if (raw) {
      try { hits = JSON.parse(raw); } catch { hits = {}; }
    }
    for (const p of Object.keys(hits)) {
      if (now - hits[p]! >= SCAN_WINDOW_SECONDS) delete hits[p];
    }
    hits[path] = now;
    await kv.put(key, JSON.stringify(hits), { expirationTtl: SCAN_WINDOW_SECONDS });

    const distinctPaths = Object.keys(hits);
    if (distinctPaths.length < SCAN_DISTINCT_PATH_THRESHOLD) return;

    const suppressKey = `admin-scan-alerted:${ip}`;
    if (await kv.get(suppressKey)) return; // 同一 IP 已经升级告警过，30 分钟内不重复
    await kv.put(suppressKey, '1', { expirationTtl: SCAN_ESCALATION_SUPPRESS_SECONDS });

    console.error(
      `[admin-audit] 疑似系统性扫描/爆破：IP ${ip} 在 ${SCAN_WINDOW_SECONDS / 60} 分钟内命中 ` +
      `${distinctPaths.length} 个不同管理接口路径均被拒绝\n路径: ${distinctPaths.join(', ')}`
    );
  } catch {
    // 扫描检测本身绝不能影响鉴权结果或原有审计日志
  }
}

async function keyFingerprint(key: string | undefined | null): Promise<string> {
  if (!key) return 'none';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return hex.slice(-6);
}

/** 长度不等时短路返回 false（本身会泄漏长度信息，但比较对象是固定长度的密钥，可接受）。 */
export function timingSafeEqualStr(provided: string | undefined | null, expected: string | undefined | null): boolean {
  if (!provided || !expected) return false;
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  try {
    const timingSafeEqual = (crypto.subtle as SubtleCrypto & {
      timingSafeEqual?: (left: Uint8Array, right: Uint8Array) => boolean;
    }).timingSafeEqual;
    if (timingSafeEqual) return timingSafeEqual.call(crypto.subtle, a, b);

    // Node's Web Crypto API has no timingSafeEqual method. Keep the same
    // fixed-length comparison semantics when this helper runs outside Workers.
    let difference = 0;
    for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
    return difference === 0;
  } catch {
    return false;
  }
}

export async function logAdminAudit(
  req: AdminAuditRequest,
  provided: string | undefined | null,
  outcome: 'allow' | 'deny',
): Promise<void> {
  try {
    const fp = await keyFingerprint(provided);
    const line = `[admin-audit] ${outcome} ${req.method} ${req.path} key=***${fp}`;
    if (outcome === 'deny') {
      console.error(line);
      await trackDenyAndMaybeEscalate(req.ip, req.path, req.db);
    } else {
      console.log(line);
    }
  } catch {
    // 审计日志本身绝不能影响鉴权结果或原有请求处理
  }
}
