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
import { completeDeposit } from '../services/ledger';
import { issueMusdToUser } from '../services/deposit-issuance';
import {
  initMusdConfig,
  initMusdAccount,
  mintMusd,
  burnMusd,
  mintMusdDirect,
  burnMusdDirect,
  mintMusdToAddress,
  burnMusdFromAddress,
  setMusdPaused,
  getMusdBalance,
  getMusdConfigState,
} from '../services/musd';

const musdRoutes = new Hono<{ Bindings: Env }>();

// ─────────────────────────────────────────────────────────────────────────────
// 鉴权中间件（写操作）
// ─────────────────────────────────────────────────────────────────────────────
function requireAdminKey(env: Env, req: { header: (name: string) => string | undefined }): boolean {
  if (!env.ADMIN_API_KEY) return false; // 未配置则拒绝所有请求
  // Accept X-API-Key, X-Admin-Key, or Authorization: Bearer <key>
  const provided = req.header('X-API-Key')
    || req.header('X-Admin-Key')
    || req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  return provided === env.ADMIN_API_KEY;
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
  if (!requireAdminKey(c.env, c.req)) {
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
  if (!requireAdminKey(c.env, c.req)) {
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
  if (!requireAdminKey(c.env, c.req)) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount } = body;
  if (!tradeAccountId || !amount) {
    return c.json({ success: false, error: 'tradeAccountId and amount are required' }, 400);
  }
  try {
    const sig = await mintMusdDirect(c.env, BigInt(amount), tradeAccountId);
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
  if (!requireAdminKey(c.env, c.req)) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { address, amount } = body;
  if (!address || !amount) {
    return c.json({ success: false, error: 'address and amount are required' }, 400);
  }
  // 从 KV 反向映射找 tradeAccountId
  const tradeAccountId = await c.env.KV?.get(`solana:wallet:by-address:${address}`);
  if (!tradeAccountId) {
    return c.json({ success: false, error: `No tradeAccountId found for address ${address}` }, 404);
  }
  try {
    const sig = await mintMusdDirect(c.env, BigInt(amount), tradeAccountId);
    return c.json({ success: true, data: { address, tradeAccountId, amount, txHash: sig } });
  } catch (err: any) {
    console.error('[MUSD Route] mint-by-address error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * POST /api/musd/manual-credit
 * 补单：对「链上 USDC 已到账并归集、但漏入账」的用户一次性补发 —— 发 MUSD + 上账 + 审计。
 * 复用 mintMusdDirect（链上发币）+ completeDeposit（user_balances 上账 + ledger 事件）+ musd_issuances 审计。
 *
 * 幂等：以 refTxHash（建议填链上到账 tx）为唯一键。
 *   - 已 confirmed → 直接返回 alreadyDone，不重复发/记。
 *   - 占位存在但未 confirmed（上次部分失败）→ 返回 409，需人工核查后处理，绝不自动重发（防双铸）。
 *
 * Body: { tradeAccountId, amount (6位微单位,如"21400000"=21.4), refTxHash, tokenId?=SOL_USDC, chainId?=SOL, note? }
 */
musdRoutes.post('/manual-credit', async (c) => {
  if (!requireAdminKey(c.env, c.req)) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount, refTxHash } = body;
  const tokenId = body.tokenId || 'SOL_USDC';
  const chainId = body.chainId || 'SOL';
  const note = body.note || 'manual-credit remediation';
  if (!tradeAccountId || !amount || !refTxHash) {
    return c.json({ success: false, error: 'tradeAccountId, amount, refTxHash are required' }, 400);
  }
  let amountBn: bigint;
  try { amountBn = BigInt(amount); } catch { return c.json({ success: false, error: 'amount must be integer microunits' }, 400); }
  if (amountBn <= 0n) return c.json({ success: false, error: 'amount must be > 0' }, 400);
  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ success: false, error: 'D1 not configured' }, 503);

  const { drizzle } = await import('drizzle-orm/d1');
  const { eq } = await import('drizzle-orm');
  const issSchema = await import('../database/safeheron-schema');
  const issDb = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: issSchema });

  // 幂等（以 musd_issuances 行状态为准，重试安全）：
  //  - status=confirmed                  → 已完成，直接返回
  //  - 有 musdTxHash 但未 confirmed       → 已发币、上账未完成 → 转人工（防双发）
  //  - 无行 / pending 且 musdTxHash 为空  → 没发过币 → 可安全（重）试
  const existing = await issDb.select().from(issSchema.musdIssuances)
    .where(eq(issSchema.musdIssuances.depositTxHash, refTxHash)).limit(1);
  const existingRow = existing[0];
  if (existingRow?.status === 'confirmed') {
    return c.json({ success: true, alreadyDone: true, data: { tradeAccountId, amount, refTxHash, musdTxHash: existingRow.musdTxHash } });
  }
  if (existingRow?.musdTxHash) {
    return c.json({ success: false, error: 'MUSD already issued but crediting incomplete; needs manual review (do NOT re-run to avoid double-issue)', musdTxHash: existingRow.musdTxHash }, 409);
  }

  // 短并发锁（120s）：仅防同一 ref 并发双发；瞬时失败后自动过期，可直接重试
  const lockKey = `musd:mc:lock:${refTxHash}`;
  if (await c.env.KV?.get(lockKey)) {
    return c.json({ success: false, error: 'manual-credit in progress for this refTxHash; retry in ~2min' }, 429);
  }
  await c.env.KV?.put(lockKey, '1', { expirationTtl: 120 });

  // 落 pending（唯一键 depositTxHash，重试不会重复插）
  await issDb.insert(issSchema.musdIssuances).values({
    userId: tradeAccountId,
    depositTxHash: refTxHash,
    amount: (Number(amountBn) / 1_000_000).toFixed(6),
    status: 'pending',
  }).onConflictDoNothing();

  let sig: string | null = null;
  try {
    // 1) 发放 MUSD —— 走规范入金发放路径 issueMusdToUser（Safeheron musd_manager，回落温钱包 SPL 转账）。
    //    与正常入金一致；不走 mintMusdDirect（mint authority 路径曾遇 RPC "Blockhash not found"）。
    const issued = await issueMusdToUser(c.env, amountBn, tradeAccountId);
    sig = issued.txHash;
    // 立刻落 musdTxHash：即使后续上账失败，下次也会命中 409 转人工，绝不重复发币
    await issDb.update(issSchema.musdIssuances)
      .set({ musdTxHash: sig })
      .where(eq(issSchema.musdIssuances.depositTxHash, refTxHash));

    // 2) 建 deposits 行 —— Java(trade-core) 靠轮询 getPendingDeposits（读 deposits 表）上账，
    //    缺这行业务侧永不上账。⚠️ 必须在发币成功后建，避免"上账无背书"。
    //    createdAt 用当前时间（必须 > Java lastPollTime 才会被轮询到）；depositId 由 refTxHash 派生以幂等。
    const { getUserSolanaWallet } = await import('../services/musd');
    const privySchema = await import('../database/privy-schema');
    const uw = await getUserSolanaWallet(c.env, tradeAccountId);
    if (!uw) throw new Error(`No Privy Solana wallet for tradeAccountId=${tradeAccountId}`);
    const depositId = `DEP-MANUAL-${refTxHash.slice(0, 16)}`;
    const depDb = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: privySchema });
    const nowDt = new Date();
    await depDb.insert(privySchema.deposits).values({
      depositId,
      transactionId: refTxHash,
      userId: tradeAccountId,
      walletId: uw.walletId,
      chainId, tokenId,
      fromAddress: 'external',
      toAddress: uw.address,
      amount: String(amount),
      txHash: refTxHash,
      status: 'pending',
      confirmations: 12,
      requiredConfirmations: 12,
      createdAt: nowDt,
      updatedAt: nowDt,
    }).onConflictDoNothing();

    // 3) 上账 + ledger（completeDeposit：deposits.status=completed + updateUserBalance → user_balances + deposit_completed/trading_enabled 事件）
    const ledgerDb = drizzle(c.env.D1_SAFEHERON_DATABASE);
    await completeDeposit({ userId: tradeAccountId, depositId, tokenId, chainId, amount: String(amount), txHash: refTxHash, db: ledgerDb });

    // 4) 审计 → confirmed
    await issDb.update(issSchema.musdIssuances)
      .set({ status: 'confirmed', confirmedAt: new Date() })
      .where(eq(issSchema.musdIssuances.depositTxHash, refTxHash));

    await c.env.KV?.delete(lockKey);
    console.log(`[MUSD ManualCredit] ✅ user=${tradeAccountId} amount=${amount} ${tokenId} signer=${issued.signer} tx=${sig} deposit=${depositId} ref=${refTxHash} note=${note}`);
    return c.json({ success: true, data: { tradeAccountId, amount, tokenId, chainId, musdTxHash: sig, signer: issued.signer, depositId, refTxHash } });
  } catch (err: any) {
    // 释放锁以便重试。若已发币（sig 非空），musdTxHash 已落库 → 下次命中 409 转人工，不会重复发。
    await c.env.KV?.delete(lockKey);
    console.error(`[MUSD ManualCredit] ❌ user=${tradeAccountId} ref=${refTxHash} sig=${sig ?? 'none'}:`, err.message);
    return c.json({ success: false, error: err.message, musdTxHash: sig, hint: sig ? 'MUSD issued but crediting failed; inspect before retry' : 'issuance failed before sending; safe to retry' }, 500);
  }
});

/**
 * POST /api/musd/burn
 * 手动触发销毁 MUSD（集成测试 / 补偿漏单使用）
 * 使用 burnMusdDirect（直接 SPL Token burn，Privy 钱包代签）
 *
 * Body: { tradeAccountId: string, amount: string }
 */
musdRoutes.post('/burn', async (c) => {
  if (!requireAdminKey(c.env, c.req)) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const { tradeAccountId, amount } = body;
  if (!tradeAccountId || !amount) {
    return c.json({ success: false, error: 'tradeAccountId and amount are required' }, 400);
  }
  try {
    const sig = await burnMusdDirect(c.env, String(amount), tradeAccountId);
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
  if (!requireAdminKey(c.env, c.req)) {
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
  try {
    const sig = await mintMusdToAddress(c.env, BigInt(amount), warmWalletAddress);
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
 * POST /admin/musd/burn  (admin-only warm wallet burn)
 * 从温钱包销毁 MUSD（备付金回收）
 * Body: { amount: string, sourceAddress?: string }
 *   amount        — raw microunits（6 位小数整数）
 *   sourceAddress — 来源 Solana 地址（默认使用 SAFEHERON_WARM_WALLET_SOLANA_ADDRESS）
 *
 * 注意：此操作要求温钱包 ATA 的 token account owner 是 MUSD mint authority。
 */
musdRoutes.post('/warm-burn', async (c) => {
  if (!requireAdminKey(c.env, c.req)) {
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
  try {
    const sig = await burnMusdFromAddress(c.env, BigInt(amount), warmWalletAddress);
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
  if (!requireAdminKey(c.env, c.req)) {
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

// drain-lbld-usdc 已迁移到 privy-routes.ts → POST /api/privy/admin/drain-lbld-usdc

export default musdRoutes;
