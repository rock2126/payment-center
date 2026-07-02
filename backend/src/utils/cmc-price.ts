/**
 * CoinMarketCap 价格获取（共享兜底源）
 *
 * 用途：ETH/BNB/TRX 的主价格源（Jupiter / Coinbase，见 evm-price.ts / trx-price.ts）失败时的
 * 第二道兜底，在落回写死的静态估算值之前再多试一次实时数据。
 *
 * 需要 env.CMC_API_KEY（wrangler secret，非 KV/明文）。没配置时直接返回 0，
 * 调用方按约定继续走它自己的兜底链，不应报错。
 */
import type { Env } from '../index';

const CMC_URL = 'https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest';

export async function getCmcPriceUsd(env: Env, symbol: string): Promise<number> {
  if (!env.CMC_API_KEY) return 0;

  try {
    const price = await Promise.race([
      fetch(`${CMC_URL}?symbol=${symbol}&convert=USD`, {
        headers: { 'X-CMC_PRO_API_KEY': env.CMC_API_KEY },
      })
        .then((r) => r.json() as Promise<any>)
        .then((d) => Number(d?.data?.[symbol]?.quote?.USD?.price) || 0)
        .catch(() => 0),
      new Promise<number>((resolve) => setTimeout(() => resolve(0), 1500)),
    ]);
    return price;
  } catch {
    return 0;
  }
}
