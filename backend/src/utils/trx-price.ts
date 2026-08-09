/**
 * TRX/USD 价格获取（共享）
 *
 * 来源：Coinbase 公开现货价格接口（不用 CoinGecko/Binance——两者在 Workers 里请求失败，
 * 见 sol-price.ts / evm-price.ts 的注释）。TRX 没有 Wormhole 跨链包装版，走不了 Jupiter 那条路。
 *
 * 策略：Coinbase（1.5s 超时）→ 失败则试 CoinMarketCap（需 env.CMC_API_KEY）→ 都失败则回退 KV 缓存价。
 * 成功一律写回 KV 缓存（TTL 120s）。返回 0 表示当前无可用价格（调用方应回退到静态估算，不要让整个接口报错）。
 */
import type { Env } from '../index';
import { getCmcPriceUsd } from './cmc-price';

const COINBASE_URL = 'https://api.coinbase.com/v2/prices/TRX-USD/spot';
const KV_KEY = 'trx:price:usd';

export async function getTrxPriceUsd(env: Env): Promise<number> {
  const cachedStr = await env.stateStore?.get(KV_KEY).catch(() => null);
  const cached = cachedStr ? parseFloat(cachedStr) : 0;

  const fromCoinbase = await Promise.race([
    fetch(COINBASE_URL)
      .then((r) => r.json() as Promise<any>)
      .then((d) => Number(d?.data?.amount) || 0)
      .catch(() => 0),
    new Promise<number>((resolve) => setTimeout(() => resolve(0), 1500)),
  ]).catch(() => 0);

  const fresh = fromCoinbase > 0 ? fromCoinbase : await getCmcPriceUsd(env, 'TRX');

  if (fresh > 0) {
    env.stateStore?.put(KV_KEY, String(fresh), { expirationTtl: 120 })?.catch(() => {});
    return fresh;
  }
  return cached;
}
