/**
 * Tron Energy Rental Service
 *
 * 对接第三方 Energy 租赁平台：
 *   - TronEnergy.io  (provider: 'tronergy')
 *   - just.network   (provider: 'justnetwork')
 *
 * 提供双轨并行询价，自动选择最优报价。
 *
 * 数据库：tron_energy_rentals（safeheron D1）
 */

import { drizzle } from 'drizzle-orm/d1';
import * as schema from '../database/safeheron-schema';
import type { Env } from '../index';

export type EnergyProvider = 'tronergy' | 'justnetwork';

export interface RentalQuote {
  energyAmount: number;
  durationHours: number;
  costTRX: string;
  costUSD: string;
  provider: EnergyProvider;
}

export interface RentEnergyParams {
  toAddress: string;
  energyAmount: number;
  durationHours: 1 | 3 | 24;
  provider?: EnergyProvider;
  env: Env;
}

export interface RentalResult {
  txHash: string;
  energyGranted: number;
  provider: EnergyProvider;
}

// TRX/USD price estimate (replace with real oracle if needed)
const TRX_PRICE_USD = 0.12;

// ─────────────────────────────────────────────────────────────────────────────
// TronEnergy.io API
// ─────────────────────────────────────────────────────────────────────────────
async function quoteTronergy(energyAmount: number, durationHours: number): Promise<RentalQuote | null> {
  try {
    const res = await fetch(
      `https://api.tronyield.com/v1/energy/price?energy=${energyAmount}&duration=${durationHours}h`,
      { headers: { 'Content-Type': 'application/json' } },
    );
    if (!res.ok) return null;
    const data = await res.json() as { price_trx?: number };
    const costTRX = (data.price_trx ?? 0).toFixed(6);
    return {
      energyAmount,
      durationHours,
      costTRX,
      costUSD: (parseFloat(costTRX) * TRX_PRICE_USD).toFixed(4),
      provider: 'tronergy',
    };
  } catch {
    return null;
  }
}

async function rentFromTronergy(params: RentEnergyParams): Promise<RentalResult> {
  const res = await fetch('https://api.tronyield.com/v1/energy/delegate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${(params.env as any).TRONERGY_API_KEY ?? ''}`,
    },
    body: JSON.stringify({
      receiver: params.toAddress,
      energy: params.energyAmount,
      duration: `${params.durationHours}h`,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[TronEnergy] TronEnergy.io rental failed: ${res.status} ${text}`);
  }

  const data = await res.json() as { txId?: string; energy?: number };
  return {
    txHash: data.txId ?? '',
    energyGranted: data.energy ?? params.energyAmount,
    provider: 'tronergy',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// just.network API
// ─────────────────────────────────────────────────────────────────────────────
async function quoteJustNetwork(energyAmount: number, durationHours: number): Promise<RentalQuote | null> {
  try {
    const res = await fetch(
      `https://api.just.network/v1/energy/quote?amount=${energyAmount}&duration=${durationHours}`,
      { headers: { 'Content-Type': 'application/json' } },
    );
    if (!res.ok) return null;
    const data = await res.json() as { cost_trx?: number };
    const costTRX = (data.cost_trx ?? 0).toFixed(6);
    return {
      energyAmount,
      durationHours,
      costTRX,
      costUSD: (parseFloat(costTRX) * TRX_PRICE_USD).toFixed(4),
      provider: 'justnetwork',
    };
  } catch {
    return null;
  }
}

async function rentFromJustNetwork(params: RentEnergyParams): Promise<RentalResult> {
  const res = await fetch('https://api.just.network/v1/energy/rent', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': (params.env as any).JUST_NETWORK_API_KEY ?? '',
    },
    body: JSON.stringify({
      to: params.toAddress,
      amount: params.energyAmount,
      duration: params.durationHours,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[TronEnergy] just.network rental failed: ${res.status} ${text}`);
  }

  const data = await res.json() as { hash?: string; granted?: number };
  return {
    txHash: data.hash ?? '',
    energyGranted: data.granted ?? params.energyAmount,
    provider: 'justnetwork',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 公开 API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 获取租赁报价（并行询价，按价格排序）
 */
export async function getRentalQuote(
  energyAmount: number,
  durationHours: number,
): Promise<RentalQuote[]> {
  const [troneergy, justnet] = await Promise.all([
    quoteTronergy(energyAmount, durationHours),
    quoteJustNetwork(energyAmount, durationHours),
  ]);

  return [troneergy, justnet]
    .filter((q): q is RentalQuote => q !== null)
    .sort((a, b) => parseFloat(a.costTRX) - parseFloat(b.costTRX));
}

/**
 * 执行 Energy 租赁
 *
 * 大额告警：单次租赁费用 > $50 时记录警告
 */
export async function rentEnergy(params: RentEnergyParams): Promise<RentalResult> {
  const env = params.env;

  // 大额检查
  const quotes = await getRentalQuote(params.energyAmount, params.durationHours);
  const selectedProvider = params.provider ?? quotes[0]?.provider ?? 'tronergy';
  const quote = quotes.find(q => q.provider === selectedProvider) ?? quotes[0];

  if (quote && parseFloat(quote.costUSD) > 50) {
    console.warn(`[TronEnergy] Large rental: $${quote.costUSD} for ${params.energyAmount} energy`);
    // 触发 Lark 告警
    const webhookUrl = (env as any).LARK_WEBHOOK_URL;
    if (webhookUrl) {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `⚠️ [Tron Energy] Large rental: $${quote.costUSD} for ${params.energyAmount} energy to ${params.toAddress}` },
        }),
      }).catch(() => {});
    }
  }

  // 执行租赁
  let result: RentalResult;
  if (selectedProvider === 'justnetwork') {
    result = await rentFromJustNetwork(params);
  } else {
    result = await rentFromTronergy(params);
  }

  // 写入 D1 记录
  if (env.D1_SAFEHERON_DATABASE) {
    const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    const expiresAt = new Date(Date.now() + params.durationHours * 3_600_000);
    await db.insert(schema.tronEnergyRentals).values({
      targetAddress: params.toAddress,
      energyAmount: params.energyAmount,
      durationHours: params.durationHours,
      costTrx: quote?.costTRX,
      provider: selectedProvider,
      rentalTxHash: result.txHash,
      expiresAt,
      status: 'active',
      createdAt: new Date(),
    });
  }

  return result;
}
