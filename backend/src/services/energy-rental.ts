/**
 * Energy Rental 主/备调度 —— CatFee 主用，TronSave 备用
 *
 * 归集/桥接前需要 Tron Energy 时统一走这里，而不是直接依赖单一供应商：
 *   - 估价 getBestRentalQuote  : CatFee 报价失败（未配置 Key / 接口异常）→ 回落 TronSave
 *   - 下单 rentEnergyWithFallback : CatFee 下单失败/被拒 → 回落 TronSave 重新下单
 *
 * CatFee 尚未配置 CATFEE_API_KEY/CATFEE_API_SECRET 时，getRentalQuote/rentEnergy 会
 * 直接抛错/返回 null，本模块据此秒级回落 TronSave —— 即使不配置 CatFee 也完全兼容现状。
 *
 * 两家均失败时，rentEnergyWithFallback 向上抛出 TronSave 的错误（调用方按现有逻辑降级处理）。
 */

import type { Env } from '../index';
import type { RentalQuote, RentEnergyParams, RentalResult } from './tron-energy-rental';

export async function getBestRentalQuote(
  env: Env,
  energyAmount: number,
  durationHours: number,
  receiver: string,
): Promise<RentalQuote | null> {
  const { getRentalQuote: getCatFeeQuote } = await import('./catfee-energy-rental');
  const catfeeQuote = await getCatFeeQuote(env, energyAmount, durationHours, receiver).catch(() => null);
  if (catfeeQuote) return catfeeQuote;

  const { getRentalQuote: getTronSaveQuote } = await import('./tron-energy-rental');
  return getTronSaveQuote(env, energyAmount, durationHours, receiver).catch(() => null);
}

export async function rentEnergyWithFallback(params: RentEnergyParams): Promise<RentalResult> {
  const { rentEnergy: rentViaCatFee } = await import('./catfee-energy-rental');
  try {
    return await rentViaCatFee(params);
  } catch (e: any) {
    console.warn(`[EnergyRental] CatFee 租赁失败，降级 TronSave: ${e.message}`);
    const { rentEnergy: rentViaTronSave } = await import('./tron-energy-rental');
    return rentViaTronSave(params);
  }
}
