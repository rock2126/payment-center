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
 * 统一响应包装中间件
 *
 * 自动将所有 JSON 响应转换为 { success, code, msg, data } 格式。
 * - 已经包含 success + code + msg 的响应原样返回
 * - 成功响应(2xx)：从 body 提取 data 字段（若无则整体作为 data）
 * - 失败响应(4xx/5xx)：从 body 提取 error / msg / message 作为 msg
 */
export const responseWrapper: MiddlewareHandler = async (c, next) => {
  await next();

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

  // 已经是标准格式，跳过
  if ('success' in body && 'code' in body && 'msg' in body) return;

  const status = res.status;
  let newBody: any;

  if (status >= 200 && status < 300) {
    // 成功响应
    const data = body.data !== undefined ? body.data : body;
    const msg = body.msg || body.message || 'ok';
    newBody = { success: true, code: status, msg, data };
  } else {
    // 失败响应
    const msg = body.error || body.msg || body.message || 'Unknown error';
    newBody = { success: false, code: status, msg };
  }

  // 保留原始 headers（CORS 等），替换 body
  const headers = new Headers(res.headers);
  c.res = new Response(JSON.stringify(newBody), {
    status,
    headers,
  });
};
