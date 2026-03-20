/**
 * MUSD Admin & Integration Routes
 *
 * GET  /api/musd/config                       — 查询 MusdConfig PDA 状态（paused/authority）
 * GET  /api/musd/balance/:tradeAccountId       — 查询链上 MUSD 余额
 *
 * POST /api/musd/init-config                  — 【一次性】初始化 MusdConfig PDA（需 ADMIN_API_KEY）
 * POST /api/musd/init-account                 — 初始化用户 MUSD PDA 账户（需 ADMIN_API_KEY）
 * POST /api/musd/mint                         — 手动触发铸造 MUSD（集成测试 / 补偿操作，需 ADMIN_API_KEY）
 * POST /api/musd/burn                         — 手动触发销毁 MUSD（集成测试 / 补偿操作，需 ADMIN_API_KEY）
 * POST /api/musd/set-paused                   — 设置紧急暂停状态（需 ADMIN_API_KEY）
 *
 * 鉴权：所有写操作需在 Header 中携带 `X-Admin-Key: <ADMIN_API_KEY>`
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import {
  initMusdConfig,
  initMusdAccount,
  mintMusd,
  burnMusd,
  setMusdPaused,
  getMusdBalance,
  getMusdConfigState,
} from '../services/musd';

const musdRoutes = new Hono<{ Bindings: Env }>();

// ─────────────────────────────────────────────────────────────────────────────
// 鉴权中间件（写操作）
// ─────────────────────────────────────────────────────────────────────────────
function requireAdminKey(env: Env, headerValue: string | null | undefined): boolean {
  if (!env.ADMIN_API_KEY) return false; // 未配置则拒绝所有请求
  return headerValue === env.ADMIN_API_KEY;
}

// ─────────────────────────────────────────────────────────────────────────────
// 只读接口
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/musd/config
 * 查询 MusdConfig PDA 当前状态：是否已初始化、是否暂停、管理员地址
 */
musdRoutes.get('/config', async (c) => {
  try {
    const state = await getMusdConfigState(c.env);
    return c.json({ success: true, data: state });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * GET /api/musd/balance/:tradeAccountId
 * 查询用户链上 MUSD 余额
 */
musdRoutes.get('/balance/:tradeAccountId', async (c) => {
  const tradeAccountId = c.req.param('tradeAccountId');
  if (!tradeAccountId) {
    return c.json({ success: false, error: 'tradeAccountId is required' }, 400);
  }
  try {
    const balance = await getMusdBalance(c.env, tradeAccountId);
    return c.json({ success: true, data: { tradeAccountId, ...balance } });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 写操作接口（需 ADMIN_API_KEY）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/musd/init-config
 * 一次性初始化 MusdConfig PDA。合约部署后调用一次，之后不再需要。
 * Body: {}
 */
musdRoutes.post('/init-config', async (c) => {
  if (!requireAdminKey(c.env, c.req.header('X-Admin-Key'))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  try {
    const sig = await initMusdConfig(c.env);
    return c.json({ success: true, data: { txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] init-config error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/init-account
 * 初始化用户 MUSD PDA 账户（幂等，已存在不报错）
 * Body: { tradeAccountId: string }
 */
musdRoutes.post('/init-account', async (c) => {
  if (!requireAdminKey(c.env, c.req.header('X-Admin-Key'))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId } = body;
  if (!tradeAccountId || typeof tradeAccountId !== 'string') {
    return c.json({ success: false, error: 'tradeAccountId is required' }, 400);
  }
  try {
    const sig = await initMusdAccount(c.env, tradeAccountId);
    return c.json({ success: true, data: { tradeAccountId, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] init-account error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/mint
 * 手动触发铸造 MUSD（集成测试 / 补偿漏单使用）
 * 正常充值流程由 deposit-monitor.ts 自动调用 mintMusdAfterDeposit()
 *
 * Body: { tradeAccountId: string, amount: string } // amount 为 raw unit（6位小数整数）
 */
musdRoutes.post('/mint', async (c) => {
  if (!requireAdminKey(c.env, c.req.header('X-Admin-Key'))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount } = body;
  if (!tradeAccountId || !amount) {
    return c.json({ success: false, error: 'tradeAccountId and amount are required' }, 400);
  }
  try {
    const sig = await mintMusd(c.env, tradeAccountId, String(amount));
    return c.json({ success: true, data: { tradeAccountId, amount, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] mint error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/burn
 * 手动触发销毁 MUSD（集成测试 / 补偿漏单使用）
 * 正常提现流程由 trade-payment.ts 在审批通过后自动调用
 *
 * Body: { tradeAccountId: string, amount: string }
 */
musdRoutes.post('/burn', async (c) => {
  if (!requireAdminKey(c.env, c.req.header('X-Admin-Key'))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount } = body;
  if (!tradeAccountId || !amount) {
    return c.json({ success: false, error: 'tradeAccountId and amount are required' }, 400);
  }
  try {
    const sig = await burnMusd(c.env, tradeAccountId, String(amount));
    return c.json({ success: true, data: { tradeAccountId, amount, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] burn error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/set-paused
 * 紧急暂停 / 恢复合约的 mint 和 burn 操作
 * Body: { paused: boolean }
 */
musdRoutes.post('/set-paused', async (c) => {
  if (!requireAdminKey(c.env, c.req.header('X-Admin-Key'))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { paused } = body;
  if (typeof paused !== 'boolean') {
    return c.json({ success: false, error: 'paused must be a boolean' }, 400);
  }
  try {
    const sig = await setMusdPaused(c.env, paused);
    return c.json({ success: true, data: { paused, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] set-paused error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

export default musdRoutes;
