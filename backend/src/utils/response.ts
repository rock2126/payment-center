import type { Context, MiddlewareHandler } from 'hono';

/**
 * 统一 API 响应格式
 *
 * 成功: { success: true,  code: 200, msg: "ok", data: {...} }
 * 失败: { success: false, code: 400, msg: "错误信息" }
 */

/** 成功响应 */
export function ok<T>(c: Context, data: T, msg = 'ok', code = 200) {
  return c.json({ success: true, code, msg, data }, code as any);
}

/** 失败响应 */
export function fail(c: Context, msg: string, code = 400) {
  return c.json({ success: false, code, msg }, code as any);
}

/** 服务端错误响应 */
export function error(c: Context, msg = 'Internal server error', code = 500) {
  return c.json({ success: false, code, msg }, code as any);
}

/**
 * 统一响应包装中间件（向后兼容版本）
 *
 * 自动将所有 JSON 响应规范化为 { success, code, msg, data? } 格式，
 * 同时保留原始字段以兼容旧版前端：
 *
 * 成功(2xx)：
 *   原始平铺 { address, walletId }
 *   → { success: true, code: 200, msg: "ok", data: { address, walletId }, address, walletId }
 *   原始已封装 { success: true, data: { otpId } }
 *   → { success: true, code: 200, msg: "ok", data: { otpId } }
 *
 * 失败(4xx/5xx)：
 *   原始 { error: "xxx" }
 *   → { success: false, code: 400, msg: "xxx", error: "xxx" }
 *   保留 error 字段兼容 result.error 读取
 */
export const responseWrapper: MiddlewareHandler = async (c, next) => {
  await next();

  // ⚠️ Safeheron 回调/Webhook 必须返回「原样」响应体（如 Co-Signer 响应
  // {code,message,timestamp,bizContent,version,sig}）。Safeheron 端会按响应字段重建
  // 验签原文，若被本 wrapper 注入 success/msg/data 等字段会导致验签失败（误报公私钥不匹配）。
  // 故 /webhook/safeheron/* 一律跳过包装。
  if (c.req.path.startsWith('/webhook/safeheron')) return;

  const res = c.res;
  const contentType = res.headers.get('content-type');

  // 只处理 JSON 响应
  if (!contentType?.includes('application/json')) return;

  // 克隆响应以读取 body
  const cloned = res.clone();
  let body: any;
  try {
    body = await cloned.json();
  } catch {
    return; // 解析失败，不处理
  }

  if (!body || typeof body !== 'object') return;

  // 已经是标准格式（同时有 success + code + msg），跳过
  if ('success' in body && 'code' in body && 'msg' in body) return;

  const status = res.status;
  let newBody: any;

  if (status >= 200 && status < 300) {
    // ── 成功响应 ──
    const data = body.data !== undefined ? body.data : body;
    const msg = body.msg || body.message || 'ok';

    // 向后兼容：保留原始平铺字段（如 address, walletId, txHash, step1 等）
    // 旧前端直接 result.address 仍可读取
    if (body.data !== undefined) {
      // 已封装格式，只添加 code + msg
      newBody = { ...body, code: status, msg, success: true };
    } else {
      // 平铺格式，保留所有原始字段 + 添加 data 封装
      newBody = { success: true, code: status, msg, data, ...body };
    }
  } else {
    // ── 失败响应 ──
    const msg = body.error || body.msg || body.message || 'Unknown error';
    // 向后兼容：保留 error 字段，前端 result.error 仍可读取
    newBody = { success: false, code: status, msg, error: msg, ...body };
  }

  // 保留原始 headers（CORS 等），替换 body
  const headers = new Headers(res.headers);
  c.res = new Response(JSON.stringify(newBody), {
    status,
    headers,
  });
};
