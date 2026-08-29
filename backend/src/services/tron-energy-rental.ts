/**
 * Tron Energy Rental Service —— TronSave
 *
 * 第三方能量租赁商：TronSave（https://tronsave.io）
 *   - 估价  POST /v2/estimate-buy-resource
 *   - 下单  POST /v2/buy-resource
 *   - 查单  GET  /v2/order/{orderId}
 *   - 鉴权  请求头 `apikey: <TRONSAVE_API_KEY>`
 *
 * 文档：https://docs.tronsave.io/developers/api-reference
 * 数据库：tron_energy_rentals（safeheron D1）
 *
 * 单位说明：
 *   - resourceAmount：能量数量（无量纲，如 65000）
 *   - durationSec   ：租期（秒）
 *   - 金额          ：SUN（1 TRX = 1_000_000 SUN）
 */

import { drizzle } from 'drizzle-orm/d1';
import * as schema from '../database/safeheron-schema';
import type { Env } from '../index';
import { recordTronSaveSpend } from '../utils/api-usage-tracker';

export type EnergyProvider = 'catfee' | 'tronsave';

/** 价格档位：FAST 撮合快、价高；MEDIUM 均衡；SLOW 便宜但可能慢 */
export type UnitPriceTier = 'FAST' | 'MEDIUM' | 'SLOW';

export interface RentalQuote {
  energyAmount: number;
  durationSec: number;
  costTRX: string;     // 预估总价（TRX）
  costUSD: string;
  unitPriceSun: number;        // 单位能量价（SUN）
  availableResource: number;   // 市场当前可租能量
  provider: EnergyProvider;
}

export interface RentEnergyParams {
  toAddress: string;
  energyAmount: number;
  durationHours: number;
  unitPrice?: UnitPriceTier;
  env: Env;
}

export interface RentalResult {
  orderId: string;
  energyGranted: number;
  provider: EnergyProvider;
  costTRX?: string; // 本次租赁实付 TRX（估价，来自 quote），供归集 Gas费统计并入能量成本
}

const DEFAULT_BASE_URL = 'https://api.tronsave.io';
const DEFAULT_UNIT_PRICE: UnitPriceTier = 'MEDIUM';
const SUN_PER_TRX = 1_000_000;

function getBaseUrl(env: Env): string {
  return (env as any).TRONSAVE_API_URL || DEFAULT_BASE_URL;
}

function getTrxPriceUsd(env: Env): number {
  const raw = (env as any).TRX_PRICE_USD;
  const n = raw ? parseFloat(raw) : NaN;
  return !isNaN(n) && n > 0 ? n : 0.12; // 兜底估值
}

function authHeaders(env: Env): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    apikey: (env as any).TRONSAVE_API_KEY ?? '',
  };
}

export interface TronSaveAccountBalance {
  balanceSun: string;
  balanceTrx: number;
  depositAddress: string;
}

/** 强类型读取 TronSave 预付账户余额，供监控、管理页与自动补水共用。 */
export async function getTronSaveAccountBalance(env: Env, signal?: AbortSignal): Promise<TronSaveAccountBalance | null> {
  if (!(env as any).TRONSAVE_API_KEY) return null;
  const res = await fetch(`${getBaseUrl(env)}/v2/user-info`, {
    method: 'GET',
    headers: { apikey: (env as any).TRONSAVE_API_KEY },
    signal,
  });
  if (!res.ok) throw new Error(`[TronSave] user-info failed: HTTP ${res.status}`);
  const body = await res.json() as {
    error?: boolean;
    message?: string;
    data?: { balance?: string; depositAddress?: string };
  };
  if (body.error || !body.data) throw new Error(`[TronSave] user-info failed: ${body.message ?? 'no data'}`);
  const balanceSun = String(body.data.balance ?? '0');
  const balanceTrx = Number(balanceSun) / SUN_PER_TRX;
  if (!Number.isFinite(balanceTrx) || balanceTrx < 0) throw new Error('[TronSave] invalid account balance');
  return { balanceSun, balanceTrx, depositAddress: body.data.depositAddress ?? '' };
}

// ─────────────────────────────────────────────────────────────────────────────
// 公开 API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 估价：返回 TronSave 当前租赁报价（失败返回 null，不抛错以便上层降级）。
 */
export async function getRentalQuote(
  env: Env,
  energyAmount: number,
  durationHours: number,
  receiver: string,
  unitPrice: UnitPriceTier = DEFAULT_UNIT_PRICE,
): Promise<RentalQuote | null> {
  if (!(env as any).TRONSAVE_API_KEY) {
    console.warn('[TronSave] TRONSAVE_API_KEY not configured, skip quote');
    return null;
  }
  const durationSec = Math.round(durationHours * 3600);
  try {
    const res = await fetch(`${getBaseUrl(env)}/v2/estimate-buy-resource`, {
      method: 'POST',
      headers: authHeaders(env),
      body: JSON.stringify({
        receiver,
        resourceType: 'ENERGY',
        resourceAmount: energyAmount,
        durationSec,
        unitPrice,
      }),
    });
    if (!res.ok) {
      console.error(`[TronSave] estimate failed: ${res.status} ${await res.text()}`);
      return null;
    }
    // TronSave 响应统一信封：{ error, message, data }
    const body = await res.json() as {
      error?: boolean;
      message?: string;
      data?: { unitPrice?: number; durationSec?: number; estimateTrx?: number; availableResource?: number };
    };
    if (body.error || !body.data) {
      console.error(`[TronSave] estimate error: ${body.message ?? 'no data'}`);
      return null;
    }
    const data = body.data;
    const costTRX = ((data.estimateTrx ?? 0) / SUN_PER_TRX).toFixed(6);
    return {
      energyAmount,
      durationSec: data.durationSec ?? durationSec,
      costTRX,
      costUSD: (parseFloat(costTRX) * getTrxPriceUsd(env)).toFixed(4),
      unitPriceSun: data.unitPrice ?? 0,
      availableResource: data.availableResource ?? 0,
      provider: 'tronsave',
    };
  } catch (e: any) {
    console.error('[TronSave] estimate error:', e);
    return null;
  }
}

/**
 * 执行 Energy 租赁：估价 → 下单 → 写 D1。
 *
 * 大额告警：单次租赁费用 > $50 时记录警告并发 Lark。
 * @throws 下单失败时抛错，由上层（ensureEnergyForCollection）捕获降级。
 */
export async function rentEnergy(params: RentEnergyParams): Promise<RentalResult> {
  const { env, toAddress, energyAmount, durationHours } = params;
  const unitPrice = params.unitPrice ?? DEFAULT_UNIT_PRICE;

  if (!(env as any).TRONSAVE_API_KEY) {
    throw new Error('[TronSave] TRONSAVE_API_KEY not configured');
  }

  const durationSec = Math.round(durationHours * 3600);

  // 估价（用于大额告警 + D1 成本记录；失败不阻断下单）
  let quote = await getRentalQuote(env, energyAmount, durationHours, toAddress, unitPrice);

  if (quote && parseFloat(quote.costUSD) > 50) {
    console.warn(`[TronSave] Large rental: $${quote.costUSD} for ${energyAmount} energy → ${toAddress}`);
    const webhookUrl = (env as any).LARK_WEBHOOK_URL;
    if (webhookUrl) {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `⚠️ [Tron Energy] Large rental: $${quote.costUSD} for ${energyAmount} energy to ${toAddress}` },
        }),
      }).catch(() => {});
    }
  }

  // 下单
  const res = await fetch(`${getBaseUrl(env)}/v2/buy-resource`, {
    method: 'POST',
    headers: authHeaders(env),
    body: JSON.stringify({
      receiver: toAddress,
      resourceType: 'ENERGY',
      resourceAmount: energyAmount,
      durationSec,
      unitPrice,
      options: {
        allowPartialFill: true,                  // 市场流动性不足时按可成交量部分成交
        preventDuplicateIncompleteOrders: true,  // 同地址已有未完成订单时不重复下单
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`[TronSave] buy-resource failed: ${res.status} ${await res.text()}`);
  }

  // 信封：{ error, message, data: { orderId } }
  const body = await res.json() as { error?: boolean; message?: string; data?: { orderId?: string } };
  if (body.error || !body.data?.orderId) {
    throw new Error(`[TronSave] buy-resource failed: ${body.message ?? JSON.stringify(body)}`);
  }
  const orderId = body.data.orderId;

  // 下单前的估价若失败（quote===null），订单本身已经真实扣费——重试一次估价，
  // 尽量别让这笔已发生的支出在 D1/归集 Gas 费统计里完全消失（估价与下单各自独立失败，
  // 下单成功不代表估价一定能成功，反之亦然）。
  if (!quote) {
    quote = await getRentalQuote(env, energyAmount, durationHours, toAddress, unitPrice).catch(() => null);
    if (!quote) console.warn(`[TronSave] 下单成功但估价两次均失败，orderId=${orderId} 的实付成本将缺失于 Gas 费统计`);
  }

  // 用量监控：累计当日消耗（仅用于告警/日报，不是精确账单）
  if (env.D1_SAFEHERON_DATABASE && quote?.costUSD) {
    await recordTronSaveSpend(env.D1_SAFEHERON_DATABASE, parseFloat(quote.costUSD)).catch(() => {});
  }

  // 写入 D1 记录
  if (env.D1_SAFEHERON_DATABASE) {
    try {
      const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
      const expiresAt = new Date(Date.now() + durationSec * 1000);
      await db.insert(schema.tronEnergyRentals).values({
        targetAddress: toAddress,
        energyAmount,
        durationHours,
        costTrx: quote?.costTRX,
        provider: 'tronsave',
        rentalTxHash: orderId,   // TronSave 以 orderId 标识，后续可经 /v2/order 查交付
        expiresAt,
        status: 'active',
        createdAt: new Date(),
      });
    } catch (dbErr: any) {
      // D1 记录失败不影响租赁结果
      console.error('[TronSave] failed to record rental in D1:', dbErr);
    }
  }

  return {
    orderId,
    energyGranted: energyAmount,
    provider: 'tronsave',
    costTRX: quote?.costTRX,
  };
}

export interface EnergyOrderStatus {
  orderId: string;
  resourceAmount: number;
  fulfilledPercent: number;   // 100=全部成交，1-99=部分，0=待成交
  remainAmount: number;
  payoutAmountSun: number;
  durationSec: number;
}

/**
 * 查询订单交付状态（GET /v2/order/{orderId}）。
 */
export async function getEnergyOrderStatus(env: Env, orderId: string): Promise<EnergyOrderStatus | null> {
  try {
    const res = await fetch(`${getBaseUrl(env)}/v2/order/${orderId}`, {
      method: 'GET',
      headers: authHeaders(env),
    });
    if (!res.ok) {
      console.error(`[TronSave] get order failed: ${res.status}`);
      return null;
    }
    const body = await res.json() as {
      error?: boolean;
      message?: string;
      data?: { id?: string; resourceAmount?: number; fulfilledPercent?: number; remainAmount?: number; payoutAmount?: number; durationSec?: number };
    };
    if (body.error || !body.data) {
      console.error(`[TronSave] get order error: ${body.message ?? 'no data'}`);
      return null;
    }
    const data = body.data;
    return {
      orderId: data.id ?? orderId,
      resourceAmount: data.resourceAmount ?? 0,
      fulfilledPercent: data.fulfilledPercent ?? 0,
      remainAmount: data.remainAmount ?? 0,
      payoutAmountSun: data.payoutAmount ?? 0,
      durationSec: data.durationSec ?? 0,
    };
  } catch (e: any) {
    console.error('[TronSave] get order error:', e);
    return null;
  }
}
