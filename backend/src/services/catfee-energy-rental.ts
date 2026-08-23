/**
 * Tron Energy Rental Service —— CatFee（主用，见 services/energy-rental.ts 的 主/备调度）
 *
 * 第三方能量租赁商：CatFee.IO（https://catfee.io）
 *   - 估价  GET  /v1/estimate?quantity=&duration=1h
 *   - 下单  POST /v1/order?quantity=&receiver=&duration=1h&client_order_id=&activate=
 *   - 查单  GET  /v1/order/{order_id}
 *   - 账户  GET  /v1/account（含预付余额 balance，SUN）
 *   - 鉴权  CF-ACCESS-KEY / CF-ACCESS-SIGN / CF-ACCESS-TIMESTAMP
 *          sign = base64(HMAC-SHA256(secret, timestamp + method + requestPath))
 *          requestPath 含 query string；timestamp 为 ISO8601（含毫秒）
 *
 * 文档：https://docs.catfee.io/getting-started/buy-energy-via-api-on-catfee/api-overview.md
 *      https://docs.catfee.io/api-reference/flash.md （另有资源速充 API，起租量 500,000，
 *      量级远高于单笔 TRC20 归集需求 65,000~150,000，本服务不使用）
 * 数据库：tron_energy_rentals（safeheron D1，provider='catfee'）
 *
 * 单位说明：
 *   - quantity   ：能量数量（无量纲，CatFee 要求 >= 65000）
 *   - duration   ：租期，CatFee 当前仅支持 "1h"
 *   - 金额        ：SUN（1 TRX = 1_000_000 SUN）
 */

import { drizzle } from 'drizzle-orm/d1';
import * as schema from '../database/safeheron-schema';
import type { Env } from '../index';
import { recordCatFeeSpend } from '../utils/api-usage-tracker';
import type { RentalQuote, RentEnergyParams, RentalResult, EnergyOrderStatus } from './tron-energy-rental';

const DEFAULT_BASE_URL = 'https://api.catfee.io';
const SUN_PER_TRX = 1_000_000;
const MIN_QUANTITY = 65_000; // CatFee /v1/order 要求 quantity >= 65000

function getBaseUrl(env: Env): string {
  return (env as any).CATFEE_API_URL || DEFAULT_BASE_URL;
}

function getTrxPriceUsd(env: Env): number {
  const raw = (env as any).TRX_PRICE_USD;
  const n = raw ? parseFloat(raw) : NaN;
  return !isNaN(n) && n > 0 ? n : 0.12; // 兜底估值
}

function isConfigured(env: Env): boolean {
  return !!(env as any).CATFEE_API_KEY && !!(env as any).CATFEE_API_SECRET;
}

/** HMAC-SHA256(secret, message) → base64（Workers 环境用 Web Crypto，不依赖 node:crypto） */
async function hmacSha256Base64(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  const bytes = new Uint8Array(sigBuf);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * 签名请求：requestPath（含 query string）与 timestamp 必须跟实际发出的 URL 完全一致，
 * 否则 CatFee 侧签名校验失败——这里统一构建一次 query string，签名与 URL 共用。
 */
async function signedFetch(
  env: Env,
  method: 'GET' | 'POST',
  path: string,
  query?: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  const apiKey = (env as any).CATFEE_API_KEY as string;
  const apiSecret = (env as any).CATFEE_API_SECRET as string;
  const qs = query && Object.keys(query).length > 0 ? `?${new URLSearchParams(query).toString()}` : '';
  const requestPath = `${path}${qs}`;
  const timestamp = new Date().toISOString();
  const sign = await hmacSha256Base64(apiSecret, `${timestamp}${method}${requestPath}`);
  return fetch(`${getBaseUrl(env)}${requestPath}`, {
    method,
    signal,
    headers: {
      'Content-Type': 'application/json',
      'CF-ACCESS-KEY': apiKey,
      'CF-ACCESS-SIGN': sign,
      'CF-ACCESS-TIMESTAMP': timestamp,
    },
  });
}

interface CatFeeEnvelope<T> { code?: number; msg?: string; sub_code?: string; sub_msg?: string; data?: T; }
interface CatFeeOrderData {
  id?: string;
  client_order_id?: string;
  status?: string;
  confirm_status?: string;
  quantity?: number;
  duration?: number; // 分钟
  pay_amount_sun?: number;
  balance?: number;
}

// 下单被拒的终态：不会有能量交付，必须当失败处理（触发降级到 TronSave）
const ORDER_FAIL_STATUSES = new Set([
  'DELEGATE_FAIL',
  'INSUFFICIENT_BALANCE',
  'QUANTITY_TOO_HIGH',
  'QUANTITY_TOO_LOW',
  'ADDRESS_NOT_ACTIVATED',
  'INVALID_ADDRESS',
  'UNKNOWN',
]);

// ─────────────────────────────────────────────────────────────────────────────
// 公开 API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 估价：返回 CatFee 当前 1 小时租赁报价（失败返回 null，不抛错以便上层降级）。
 * CatFee /v1/estimate 目前只支持 duration=1h，且不返回市场可用量——量级远大于单笔
 * 归集需求，故 availableResource 恒置 0（未知，非"不足"）。
 */
export async function getRentalQuote(
  env: Env,
  energyAmount: number,
  durationHours: number,
  _receiver: string,
): Promise<RentalQuote | null> {
  if (!isConfigured(env)) {
    console.warn('[CatFee] CATFEE_API_KEY/CATFEE_API_SECRET not configured, skip quote');
    return null;
  }
  const quantity = Math.max(energyAmount, MIN_QUANTITY);
  try {
    const res = await signedFetch(env, 'GET', '/v1/estimate', { quantity: String(quantity), duration: '1h' });
    if (!res.ok) {
      console.error(`[CatFee] estimate failed: ${res.status} ${await res.text()}`);
      return null;
    }
    const body = await res.json() as CatFeeEnvelope<number>;
    if (body.code !== 0 || body.data == null) {
      console.error(`[CatFee] estimate error: ${body.msg ?? 'no data'}`);
      return null;
    }
    const priceSun = body.data;
    const costTRX = (priceSun / SUN_PER_TRX).toFixed(6);
    return {
      energyAmount: quantity,
      durationSec: Math.round(durationHours * 3600),
      costTRX,
      costUSD: (parseFloat(costTRX) * getTrxPriceUsd(env)).toFixed(4),
      unitPriceSun: quantity > 0 ? Math.round(priceSun / quantity) : 0,
      availableResource: 0,
      provider: 'catfee',
    };
  } catch (e: any) {
    console.error('[CatFee] estimate error:', e);
    return null;
  }
}

/**
 * 执行 Energy 租赁：估价 → 下单 → 写 D1。
 *
 * 大额告警：单次租赁费用 > $50 时记录警告并发 Lark。
 * quantity 不足 65000 时按 65000 下单（CatFee 起租门槛）。
 * duration 固定 "1h"（CatFee 当前唯一支持值）。
 * @throws 下单失败/被拒时抛错，由上层（energy-rental.ts 的 rentEnergyWithFallback）捕获降级到 TronSave。
 */
export async function rentEnergy(params: RentEnergyParams): Promise<RentalResult> {
  const { env, toAddress, energyAmount, durationHours } = params;

  if (!isConfigured(env)) {
    throw new Error('[CatFee] CATFEE_API_KEY/CATFEE_API_SECRET not configured');
  }

  const quantity = Math.max(energyAmount, MIN_QUANTITY);

  // 估价（用于大额告警 + D1 成本记录；失败不阻断下单）
  let quote = await getRentalQuote(env, quantity, durationHours, toAddress);

  if (quote && parseFloat(quote.costUSD) > 50) {
    console.warn(`[CatFee] Large rental: $${quote.costUSD} for ${quantity} energy → ${toAddress}`);
    const webhookUrl = (env as any).LARK_WEBHOOK_URL;
    if (webhookUrl) {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `⚠️ [Tron Energy] Large rental: $${quote.costUSD} for ${quantity} energy to ${toAddress}` },
        }),
      }).catch(() => {});
    }
  }

  // 幂等：同地址同小时窗口复用同一 client_order_id，避免重试/并发导致重复扣费下单
  const clientOrderId = `cf-${toAddress}-${Math.floor(Date.now() / 3_600_000)}`;

  const res = await signedFetch(env, 'POST', '/v1/order', {
    quantity: String(quantity),
    receiver: toAddress,
    duration: '1h',
    client_order_id: clientOrderId,
    activate: 'true',
  });

  if (!res.ok) {
    throw new Error(`[CatFee] order failed: ${res.status} ${await res.text()}`);
  }

  const body = await res.json() as CatFeeEnvelope<CatFeeOrderData>;
  if (body.code !== 0 || !body.data?.id) {
    throw new Error(`[CatFee] order failed: ${body.msg ?? JSON.stringify(body)}`);
  }
  if (body.data.status && ORDER_FAIL_STATUSES.has(body.data.status)) {
    throw new Error(`[CatFee] order rejected: status=${body.data.status}`);
  }
  const orderId = body.data.id;

  // 下单前的估价若失败，重试一次估价——同 TronSave 逻辑，尽量别让已发生的支出在
  // D1/归集 Gas 费统计里完全消失。
  if (!quote) {
    quote = await getRentalQuote(env, quantity, durationHours, toAddress).catch(() => null);
    if (!quote) console.warn(`[CatFee] 下单成功但估价两次均失败，orderId=${orderId} 的实付成本将缺失于 Gas 费统计`);
  }
  const costTRX = quote?.costTRX
    ?? (body.data.pay_amount_sun != null ? (body.data.pay_amount_sun / SUN_PER_TRX).toFixed(6) : undefined);

  // 用量监控：累计当日消耗（仅用于告警/日报，不是精确账单）
  if (env.D1_SAFEHERON_DATABASE && costTRX) {
    await recordCatFeeSpend(env.D1_SAFEHERON_DATABASE, parseFloat(costTRX) * getTrxPriceUsd(env)).catch(() => {});
  }

  // 写入 D1 记录
  if (env.D1_SAFEHERON_DATABASE) {
    try {
      const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
      const expiresAt = new Date(Date.now() + Math.round(durationHours * 3600) * 1000);
      await db.insert(schema.tronEnergyRentals).values({
        targetAddress: toAddress,
        energyAmount: quantity,
        durationHours,
        costTrx: costTRX,
        provider: 'catfee',
        rentalTxHash: orderId, // CatFee 以 order id 标识，后续可经 /v1/order/{id} 查交付
        expiresAt,
        status: 'active',
        createdAt: new Date(),
      });
    } catch (dbErr: any) {
      // D1 记录失败不影响租赁结果
      console.error('[CatFee] failed to record rental in D1:', dbErr);
    }
  }

  return {
    orderId,
    energyGranted: quantity,
    provider: 'catfee',
    costTRX,
  };
}

/**
 * 查询订单交付状态（GET /v1/order/{order_id}）。
 */
export async function getEnergyOrderStatus(env: Env, orderId: string): Promise<EnergyOrderStatus | null> {
  if (!isConfigured(env)) return null;
  try {
    const res = await signedFetch(env, 'GET', `/v1/order/${orderId}`);
    if (!res.ok) {
      console.error(`[CatFee] get order failed: ${res.status}`);
      return null;
    }
    const body = await res.json() as CatFeeEnvelope<CatFeeOrderData>;
    if (body.code !== 0 || !body.data) {
      console.error(`[CatFee] get order error: ${body.msg ?? 'no data'}`);
      return null;
    }
    const data = body.data;
    const delivered = data.status === 'DELEGATE_SUCCESS' && data.confirm_status !== 'DELEGATION_CONFIRMED_FAIL';
    return {
      orderId: data.id ?? orderId,
      resourceAmount: data.quantity ?? 0,
      fulfilledPercent: delivered ? 100 : 0,
      remainAmount: delivered ? 0 : (data.quantity ?? 0),
      payoutAmountSun: data.pay_amount_sun ?? 0,
      durationSec: (data.duration ?? 60) * 60, // CatFee duration 单位为分钟
    };
  } catch (e: any) {
    console.error('[CatFee] get order error:', e);
    return null;
  }
}

/**
 * 查询 CatFee 预付账户余额（GET /v1/account）——用于余额监控告警（见 cron/wallet-monitor.ts）。
 */
export async function getAccountBalance(env: Env, signal?: AbortSignal): Promise<{ balanceTrx: number; rechargeAddress: string } | null> {
  if (!isConfigured(env)) return null;
  try {
    const res = await signedFetch(env, 'GET', '/v1/account', undefined, signal);
    if (!res.ok) {
      console.error(`[CatFee] account query failed: ${res.status}`);
      return null;
    }
    const body = await res.json() as CatFeeEnvelope<{ balance?: number; recharge_address?: string }>;
    if (body.code !== 0 || !body.data) {
      console.error(`[CatFee] account query error: ${body.msg ?? 'no data'}`);
      return null;
    }
    return {
      balanceTrx: (body.data.balance ?? 0) / SUN_PER_TRX,
      rechargeAddress: body.data.recharge_address ?? '',
    };
  } catch (e: any) {
    console.error('[CatFee] account query error:', e);
    return null;
  }
}
