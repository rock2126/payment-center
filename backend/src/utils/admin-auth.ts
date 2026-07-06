/**
 * Admin 接口鉴权公共工具：常量时间比较 + 最小审计日志。
 *
 * ADMIN_API_KEY 等长期凭证一旦泄漏（如误写进文档），唯一的事后止损手段是
 * 能从日志里看出"谁在什么时候用什么 key 调了哪个接口"。这里只记 key 的短哈希指纹
 * （SHA-256 后 6 位十六进制），不落原始 key 或其任何子串，日志本身不会成为新的泄漏面。
 *
 * deny 走 console.error：项目已有全局 console.error → Lark 告警 hook
 * （见 lark-error-alert.ts），未授权调用会自动触发告警，无需额外接线。
 * allow 走 console.log：仅落 tail 日志，避免正常管理操作把告警刷屏。
 */

export interface AdminAuditRequest {
  method: string;
  path: string;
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
    return crypto.subtle.timingSafeEqual(a, b);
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
    } else {
      console.log(line);
    }
  } catch {
    // 审计日志本身绝不能影响鉴权结果或原有请求处理
  }
}
