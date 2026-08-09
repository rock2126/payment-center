/**
 * MUSD Admin & Integration Routes
 *
 * GET  /api/musd/config                       — 查询 MusdConfig PDA 状态（paused/authority）
 * GET  /api/musd/balance/:tradeAccountId       — 查询链上 MUSD 余额（顺带把该用户标记为热钱包，见 markWalletsHotForUser）
 *
 * POST /api/musd/init-config                  — 【一次性】初始化 MusdConfig PDA（需 ADMIN_API_KEY）
 * POST /api/musd/init-account                 — 初始化用户 MUSD PDA 账户（需 ADMIN_API_KEY）
 * POST /api/musd/mint                         — 手动触发铸造 MUSD（集成测试 / 补偿操作，需 ADMIN_API_KEY）
 * POST /api/musd/burn                         — 手动触发销毁 MUSD（集成测试 / 补偿操作，需 ADMIN_API_KEY）
 * POST /api/musd/set-paused                   — 设置紧急暂停状态（需 ADMIN_API_KEY）
 *
 * 鉴权：所有写操作需在 Header 中携带 `X-Admin-Key: <ADMIN_API_KEY>`
 *
 * ⚠️ 金额单位（2026-07 统一，全部接口一致）：
 *   **所有 amount 一律是微单位整数**（6 位精度，10 MUSD = "10000000"），
 *   与 /manual-credit、scripts/credit-user.sh、user_balances、链上 u64 口径相同。
 *   小数 / 0x / 科学计数法 / 空串一律回 400，不再"猜"单位。
 *   历史行为差异见 services/musd.ts 里 parseAmountMicro 的注释（/warm-transfer 原来
 *   把 "10" 当 10 MUSD，比 /warm-mint 多动 1e6 倍的钱）。
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import { parseMicroAmount, isAmountError } from '../utils/amount';
import { manualCreditMusd } from '../services/manual-credit';
import { markWalletsHotForUser } from './deposit-monitor';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';
import {
  initMusdConfig,
  initMusdAccount,
  mintMusd,
  burnMusd,
  mintMusdDirect,
  burnMusdDirect,
  mintMusdToAddress,
  burnMusdFromAddress,
  transferMusdFromWarmVaultToAddress,
  setMusdPaused,
  getMusdBalance,
  getMusdConfigState,
} from '../services/musd';

const musdRoutes = new Hono<{ Bindings: Env }>();

// ─────────────────────────────────────────────────────────────────────────────
// 鉴权中间件（写操作）
// ─────────────────────────────────────────────────────────────────────────────
async function requireAdminKey(env: Env, req: { header: (name: string) => string | undefined; method: string; path: string }): Promise<boolean> {
  if (!env.ADMIN_API_KEY) return false; // 未配置则拒绝所有请求
  // Accept X-API-Key, X-Admin-Key, or Authorization: Bearer <key>
  const provided = req.header('X-API-Key')
    || req.header('X-Admin-Key')
    || req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const ok = timingSafeEqualStr(provided, env.ADMIN_API_KEY);
  await logAdminAudit(
    { method: req.method, path: req.path, ip: req.header('CF-Connecting-IP'), db: env.D1_SAFEHERON_DATABASE },
    provided, ok ? 'allow' : 'deny',
  );
  return ok;
}

/**
 * SECURITY: 解析 body.amount → 微单位 bigint。
 * 原来各处直接 `BigInt(amount)`：`"0x2540BE400"` 被当十六进制吃下去 → 真铸/真转
 * 10,000 MUSD；`"10.5"` / `""` / `"NaN"` 抛原生异常变 500（看着像服务故障）。
 * 现在统一走 utils/amount.ts 的正则+BigInt 严格解析，非法输入回 400 且绝不上链。
 */
function parseAdminAmountMicro(amount: unknown): { ok: true; micro: bigint } | { ok: false; error: string } {
  try {
    return { ok: true, micro: parseMicroAmount(amount, { field: 'amount' }) };
  } catch (e: any) {
    if (!isAmountError(e)) throw e;
    return { ok: false, error: `${e.message}（本接口 amount 为微单位整数，10 MUSD = "10000000"）` };
  }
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
    // 查余额 = App 打开/活跃信号，顺带把该用户名下所有链的收款地址标记为"热钱包"，
    // 不必等用户专门打开充值页才被入金扫描 cron 优先扫描（见 deposit-monitor.ts markWalletsHotForUser）。
    c.executionCtx?.waitUntil(
      markWalletsHotForUser(c.env, tradeAccountId).catch(err =>
        console.error('[musd/balance] markWalletsHotForUser failed:', err))
    );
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
  if (!(await requireAdminKey(c.env, c.req))) {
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
  if (!(await requireAdminKey(c.env, c.req))) {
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
 * 使用 mintMusdDirect（直接 SPL Token mintTo 到用户 Privy 钱包 ATA）
 *
 * Body: { tradeAccountId: string, amount: string } // amount 为 raw unit（6位小数整数）
 */
musdRoutes.post('/mint', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount } = body;
  if (!tradeAccountId || !amount) {
    return c.json({ success: false, error: 'tradeAccountId and amount are required' }, 400);
  }
  const parsed = parseAdminAmountMicro(amount);
  if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
  try {
    const sig = await mintMusdDirect(c.env, parsed.micro, tradeAccountId);
    return c.json({ success: true, data: { tradeAccountId, amount, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] mint error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/mint-by-address
 * 通过 Solana 钱包地址直接补偿铸造 MUSD（无需 tradeAccountId）
 * 从 KV 反向查找 tradeAccountId 后调用 mintMusdDirect
 *
 * Body: { address: string, amount: string } // amount 为 raw unit（6位小数整数）
 */
musdRoutes.post('/mint-by-address', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { address, amount } = body;
  if (!address || !amount) {
    return c.json({ success: false, error: 'address and amount are required' }, 400);
  }
  const parsed = parseAdminAmountMicro(amount);
  if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
  // 从 KV 反向映射找 tradeAccountId
  const tradeAccountId = await c.env.stateStore?.get(`solana:wallet:by-address:${address}`);
  if (!tradeAccountId) {
    return c.json({ success: false, error: `No tradeAccountId found for address ${address}` }, 404);
  }
  try {
    const sig = await mintMusdDirect(c.env, parsed.micro, tradeAccountId);
    return c.json({ success: true, data: { address, tradeAccountId, amount, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] mint-by-address error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/manual-credit
 * 补单：对「链上 USDC 已到账并归集、但漏入账」的用户一次性补发 —— 发 MUSD + 上账 + 审计。
 * 复用 mintMusdDirect（链上发币）+ completeDeposit（user_balances 上账 + ledger 事件）+ musd_deposit 审计。
 *
 * 幂等：以 refTxHash（建议填链上到账 tx）为唯一键。
 *   - 已 confirmed → 直接返回 alreadyDone，不重复发/记。
 *   - 占位存在但未 confirmed（上次部分失败）→ 返回 409，需人工核查后处理，绝不自动重发（防双铸）。
 *
 * Body: { tradeAccountId, amount (6位微单位,如"21400000"=21.4), refTxHash, tokenId?=SOL_USDC, chainId?=SOL, note? }
 */
musdRoutes.post('/manual-credit', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount, refTxHash } = body;
  const tokenId = body.tokenId || 'SOL_USDC';
  const chainId = body.chainId || 'SOL';
  const note = body.note || 'manual-credit remediation';

  // 核心闭环抽到 services/manual-credit.ts，与 /depositFillOrder/save 共用同一条发币上账路径。
  const r = await manualCreditMusd(c.env, { tradeAccountId, amount, refTxHash, tokenId, chainId, note });
  if (r.ok) {
    return c.json({
      success: true,
      alreadyDone: r.alreadyDone,
      data: { tradeAccountId, amount, tokenId, chainId, musdTxHash: r.musdTxHash, signer: r.signer, depositId: r.depositId, refTxHash },
    });
  }
  return c.json({ success: false, error: r.error, musdTxHash: r.musdTxHash, hint: r.hint }, r.status as any);
});

/**
 * POST /api/musd/burn
 * 手动触发销毁 MUSD（集成测试 / 补偿漏单使用）
 * 使用 burnMusdDirect（直接 SPL Token burn，Privy 钱包代签）
 *
 * Body: { tradeAccountId: string, amount: string }
 */
musdRoutes.post('/burn', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount } = body;
  if (!tradeAccountId || !amount) {
    return c.json({ success: false, error: 'tradeAccountId and amount are required' }, 400);
  }
  const parsed = parseAdminAmountMicro(amount);
  if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
  try {
    const sig = await burnMusdDirect(c.env, parsed.micro, tradeAccountId);
    return c.json({ success: true, data: { tradeAccountId, amount, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] burn error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /admin/musd/mint  (admin-only warm wallet mint)
 * 铸造 MUSD 到温钱包（Safeheron 温钱包备付金补充）
 * Body: { amount: string, targetAddress?: string }
 *   amount        — raw microunits（6 位小数整数，如 1000000 = 1 MUSD）
 *   targetAddress — 目标 Solana 地址（默认使用 SAFEHERON_WARM_WALLET_SOLANA_ADDRESS）
 */
musdRoutes.post('/warm-mint', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { amount, targetAddress } = body;
  if (!amount) {
    return c.json({ success: false, error: 'amount is required' }, 400);
  }
  const warmWalletAddress = targetAddress
    ?? (c.env as any).MUSD_WARM_VAULT_SOLANA_ADDRESS
    ?? (c.env as any).SAFEHERON_WARM_WALLET_SOLANA_ADDRESS;
  if (!warmWalletAddress) {
    return c.json({ success: false, error: 'MUSD_WARM_VAULT_SOLANA_ADDRESS not configured and no targetAddress provided' }, 500);
  }
  const parsed = parseAdminAmountMicro(amount);
  if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
  try {
    const sig = await mintMusdToAddress(c.env, parsed.micro, warmWalletAddress);
    return c.json({
      success: true,
      data: { targetAddress: warmWalletAddress, amount, txHash: sig },
    });
  } catch (err: any) {
    console.error('[MUSD Route] warm-mint error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /admin/musd/warm-transfer  (admin-only)
 * 从温钱包 MUSD ATA 转 MUSD 到任意地址（给平台钱包充值备付金；不铸造，总量不变）。
 * Body: { toAddress: string, amount: string }
 *   amount — 微单位整数（6 位精度，10 MUSD = "10000000"）
 *
 * ⚠️ 行为变更（2026-07，需运维知晓）：本接口原来把 amount 当「有小数点=人类可读、
 * 无小数点=人类可读整数」解析，即 {"amount":"10"} = 10 MUSD；而同文件的 /warm-mint、
 * /warm-burn 把 "10" 当 10 微单位 —— 同一个 body 相差 1e6 倍。现统一为微单位：
 * 以前发 {"amount":"10"} 转 10 MUSD 的脚本/手册，必须改成 {"amount":"10000000"}；
 * 带小数的写法（"10.5"）现在回 400，请改传 10500000。
 */
musdRoutes.post('/warm-transfer', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { toAddress, amount } = body;
  if (!toAddress || !amount) {
    return c.json({ success: false, error: 'toAddress and amount are required' }, 400);
  }
  const parsed = parseAdminAmountMicro(amount);
  if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
  try {
    const sig = await transferMusdFromWarmVaultToAddress(c.env, parsed.micro, String(toAddress));
    return c.json({ success: true, data: { toAddress, amount, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] warm-transfer error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /admin/musd/burn  (admin-only warm wallet burn)
 * 从温钱包销毁 MUSD（备付金回收）
 * Body: { amount: string, sourceAddress?: string }
 *   amount        — raw microunits（6 位小数整数）
 *   sourceAddress — 来源 Solana 地址（默认使用 SAFEHERON_WARM_WALLET_SOLANA_ADDRESS）
 *
 * 注意：此操作要求温钱包 ATA 的 token account owner 是 MUSD mint authority。
 */
musdRoutes.post('/warm-burn', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { amount, sourceAddress } = body;
  if (!amount) {
    return c.json({ success: false, error: 'amount is required' }, 400);
  }
  const warmWalletAddress = sourceAddress ?? (c.env as any).SAFEHERON_WARM_WALLET_SOLANA_ADDRESS;
  if (!warmWalletAddress) {
    return c.json({ success: false, error: 'SAFEHERON_WARM_WALLET_SOLANA_ADDRESS not configured and no sourceAddress provided' }, 500);
  }
  const parsed = parseAdminAmountMicro(amount);
  if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
  try {
    const sig = await burnMusdFromAddress(c.env, parsed.micro, warmWalletAddress);
    return c.json({
      success: true,
      data: { sourceAddress: warmWalletAddress, amount, txHash: sig },
    });
  } catch (err: any) {
    console.error('[MUSD Route] warm-burn error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/set-paused
 * 紧急暂停 / 恢复合约的 mint 和 burn 操作
 * Body: { paused: boolean }
 */
musdRoutes.post('/set-paused', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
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


/**查询某个 Safeheron MPC Sign 请求当前状态（txKey 或 customerRefId 至少传一个）。 */
musdRoutes.get('/debug/mpcsign-status', async (c) => {
  if (!(await requireAdminKey(c.env, c.req))) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  const txKey = c.req.query('txKey') || undefined;
  const customerRefId = c.req.query('customerRefId') || undefined;
  if (!txKey && !customerRefId) return c.json({ success: false, error: 'txKey or customerRefId required' }, 400);
  try {
    const { getMpcSignOne } = await import('../services/safeheron/mpcsign.service');
    const rec = await getMpcSignOne(c.env, { txKey, customerRefId });
    return c.json({ success: true, data: rec });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

export default musdRoutes;
