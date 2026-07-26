/**
 * Platform Wallet Admin Routes — 六大 Safeheron 平台钱包初始化与监控（§3 / §7.1）
 *
 * POST /admin/platform-wallets/init   — 【一次性】在 Safeheron 创建六大平台钱包并落库
 * GET  /admin/platform-wallets        — 列出六大平台钱包（含实时余额，§7.1 双托管资产监控）
 *
 * 鉴权：挂载处统一加 requireAdminAuth 中间件（见 index.ts）。
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import type { Env } from '../index';
import { platformWallets } from '../database/privy-schema';
import {
  ALL_PLATFORM_WALLET_TYPES,
  PLATFORM_WALLET_META,
  PlatformWalletType,
  getPlatformWallet,
  listPlatformWallets,
} from '../services/platform-wallet';
import { createWalletService } from '../services/safeheron/wallet.service';
import { createTransactionService } from '../services/safeheron/transaction.service';
import { parseDecimalAmount, formatBaseUnits, isAmountError, USDC_DECIMALS } from '../utils/amount';

const app = new Hono<{ Bindings: Env }>();

/**
 * 一次性初始化六大平台钱包。幂等：customerRefId = platform-<type>，
 * 同一 type 重复调用 Safeheron 返回同一 Vault Account；DB 侧用 upsert（按 type）。
 */
app.post('/init', async (c) => {
  const env = c.env;
  if (!env.D1_SAFEHERON_DATABASE) return c.json({ ok: false, error: 'D1_SAFEHERON_DATABASE 未配置' }, 503);
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const walletSvc = createWalletService(env);

  const results: Array<Record<string, unknown>> = [];

  for (const type of ALL_PLATFORM_WALLET_TYPES) {
    const meta = PLATFORM_WALLET_META[type];
    try {
      // 1) 创建（或幂等返回）Safeheron Vault Account
      const wallet = await walletSvc.createWallet({
        walletName: `platform-${type}`,
        walletType: 'warm', // 仅用于返回对象标注，不影响 Safeheron 账户本身
        customerRefId: `platform-${type}`,
        coinKeyList: [meta.coinKey],
      });

      // 2) 添加币种并取 Solana 收款地址
      const addr = await walletSvc.getOrCreateAddress({
        walletId: wallet.walletId,
        chainType: 'SOL',
        coin: meta.coinKey,
      });

      // 3) upsert 到 platform_wallets（按 type 去重）
      const existing = await db.select().from(platformWallets).where(eq(platformWallets.type, type)).limit(1);
      const now = Date.now();
      if (existing.length > 0) {
        await db.update(platformWallets).set({
          walletId: wallet.walletId,
          safeheronWalletId: wallet.walletId,
          coinKey: meta.coinKey,
          walletName: meta.name,
          walletPurpose: meta.purpose,
          chainId: 'SOL',
          address: addr.address,
          status: 'active',
          updatedAt: now,
        }).where(eq(platformWallets.type, type));
      } else {
        await db.insert(platformWallets).values({
          walletId: wallet.walletId,
          safeheronWalletId: wallet.walletId,
          coinKey: meta.coinKey,
          type,
          walletName: meta.name,
          walletPurpose: meta.purpose,
          chainId: 'SOL',
          address: addr.address,
          balance: '0',
          status: 'active',
          createdAt: now,
          updatedAt: now,
        });
      }

      results.push({ type, walletId: wallet.walletId, address: addr.address, coinKey: meta.coinKey, ok: true });
    } catch (error: any) {
      results.push({ type, ok: false, error: error.message });
    }
  }

  const allOk = results.every(r => r.ok);
  return c.json({ ok: allOk, data: results }, allOk ? 200 : 207);
});

/**
 * 列出六大平台钱包（DB 落库信息 + Safeheron 实时余额）。
 */
app.get('/', async (c) => {
  const env = c.env;
  try {
    const wallets = await listPlatformWallets(env);
    const walletSvc = createWalletService(env);

    const enriched = await Promise.all(
      wallets.map(async (w) => {
        let onchainBalance = w.balance;
        try {
          if (w.safeheronWalletId && w.coinKey) {
            const bal = await walletSvc.getBalance(w.safeheronWalletId, w.coinKey);
            if (bal) onchainBalance = bal.availableBalance;
          }
        } catch { /* 余额查询失败不阻断列表 */ }
        return {
          type: w.type,
          walletName: w.walletName,
          purpose: w.walletPurpose,
          chainId: w.chainId,
          address: w.address,
          coinKey: w.coinKey,
          walletId: w.safeheronWalletId ?? w.walletId,
          balance: onchainBalance,
          status: w.status,
        };
      }),
    );

    return c.json({ ok: true, data: enriched });
  } catch (error: any) {
    return c.json({ ok: false, error: error.message }, 500);
  }
});

/**
 * 冷钱包 → 热钱包人工补仓划转（§6.1，Safeheron VAULT→VAULT 签名）。
 * 需 Admin 鉴权（挂载处已加）；大额由 Safeheron Co-Signer 策略二次审批。
 * body: { amount, note? }
 */
app.post('/cold-to-hot', async (c) => {
  try {
    const body = await c.req.json<{ amount?: string; note?: string }>();
    // SECURITY: 原来闸门用 parseFloat("1e6")=1000000 判正数，却把 "1e6" 原样发给 Safeheron ——
    // 闸门看到的和通道收到的不是同一个值。改为单一解析器，并把**归一化后的十进制串**往下传，
    // 保证 Safeheron 只会收到闸门校验过的那个数值。
    let amountMicro: bigint;
    try {
      amountMicro = parseDecimalAmount(body.amount, USDC_DECIMALS, { field: 'amount' });
    } catch (e: any) {
      return c.json({ ok: false, error: isAmountError(e) ? e.message : 'amount 必须为正数' }, 400);
    }
    const amount = formatBaseUnits(amountMicro, USDC_DECIMALS);

    const cold = await getPlatformWallet(c.env, PlatformWalletType.SOL_COLLECT);
    const hot = await getPlatformWallet(c.env, PlatformWalletType.WITHDRAW_HOT);
    const coldWalletId = cold?.safeheronWalletId ?? cold?.walletId;
    const hotWalletId = hot?.safeheronWalletId ?? hot?.walletId;
    if (!coldWalletId || !hotWalletId) {
      return c.json({ ok: false, error: '冷/热钱包未初始化，请先 /init' }, 400);
    }

    const txService = createTransactionService(c.env);
    const tx = await txService.sweepToHotWallet({
      userAccountKey: coldWalletId,       // 源：冷钱包 Vault
      hotWalletAccountKey: hotWalletId,   // 目标：热钱包 Vault
      coin: 'SOL_USDC',
      amount,
      note: body.note ?? 'Cold→Hot replenishment (manual approval)',
    });

    return c.json({ ok: true, data: { txKey: tx.txKey, amount, from: 'sol_collect', to: 'withdraw_hot' } });
  } catch (error: any) {
    console.error('[PlatformWallet] cold-to-hot error:', error);
    return c.json({ ok: false, error: error.message }, 500);
  }
});

export default app;
