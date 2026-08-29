import Decimal from 'decimal.js';
import type { Env } from '../index';
import { getSolPriceUsd } from './sol-price';
import { getEvmNativePriceUsd } from './evm-price';
import { getTrxPriceUsd } from './trx-price';

export type NativeGasCurrency = 'SOL' | 'ETH' | 'BNB' | 'TRX' | 'USD' | 'USDC' | 'USDT';

export interface NativeGasPriceSnapshot {
  pricesUsd: Record<string, string | null>;
  updatedAt: number;
  method: 'query_time_spot';
}

/**
 * 统一 Gas 原生币现价快照。接口层同一次响应只取一次价格，避免逐行请求价格源；
 * 取不到时返回 null，不用静态假价格伪造财务数据。
 */
export async function getNativeGasPriceSnapshot(
  env: Env,
  currencies: Iterable<string | null | undefined>,
): Promise<NativeGasPriceSnapshot> {
  const symbols = [...new Set([...currencies]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toUpperCase()))];

  const entries = await Promise.all(symbols.map(async (symbol): Promise<[string, string | null]> => {
    if (symbol === 'USD' || symbol === 'USDC' || symbol === 'USDT') return [symbol, '1'];
    try {
      const price = symbol === 'SOL' ? await getSolPriceUsd(env)
        : symbol === 'TRX' ? await getTrxPriceUsd(env)
          : symbol === 'ETH' || symbol === 'BNB' ? await getEvmNativePriceUsd(env, symbol)
            : 0;
      return [symbol, Number.isFinite(price) && price > 0 ? new Decimal(price).toString() : null];
    } catch {
      return [symbol, null];
    }
  }));

  return { pricesUsd: Object.fromEntries(entries), updatedAt: Date.now(), method: 'query_time_spot' };
}

export function gasAmountToUsd(
  amount: string | number | null | undefined,
  currency: string | null | undefined,
  snapshot: NativeGasPriceSnapshot,
  decimalPlaces = 8,
): string | null {
  if (amount == null || !currency) return null;
  const price = snapshot.pricesUsd[currency.toUpperCase()];
  if (price == null) return null;
  try {
    return new Decimal(amount).mul(price).toFixed(decimalPlaces);
  } catch {
    return null;
  }
}
