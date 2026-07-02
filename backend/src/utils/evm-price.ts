/**
 * EVM 原生代币 USD 价格获取（共享，ETH / BNB）
 *
 * 来源：CoinGecko 公开价格接口。
 * 策略同 sol-price.ts：并发刷新（3s 超时）→ 成功则写回 KV 缓存（TTL 120s）并返回；失败则回退 KV 缓存价。
 * 返回 0 表示当前无可用价格（调用方应回退到静态估算，不要让整个接口报错）。
 */
import type { Env } from '../index';

const COINGECKO_IDS: Record<'ETH' | 'BNB', string> = {
  ETH: 'ethereum',
  BNB: 'binancecoin',
};

export async function getEvmNativePriceUsd(env: Env, symbol: 'ETH' | 'BNB'): Promise<number> {
  const coingeckoId = COINGECKO_IDS[symbol];
  const kvKey = `evm:price:usd:${symbol}`;

  const cachedStr = await env.KV?.get(kvKey).catch(() => null);
  const cached = cachedStr ? parseFloat(cachedStr) : 0;

  const fresh = await Promise.race([
    fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${coingeckoId}&vs_currencies=usd`)
      .then((r) => r.json() as Promise<any>)
      .then((d) => Number(d?.[coingeckoId]?.usd) || 0)
      .catch(() => 0),
    new Promise<number>((resolve) => setTimeout(() => resolve(0), 1500)),
  ]).catch(() => 0);

  if (fresh > 0) {
    env.KV?.put(kvKey, String(fresh), { expirationTtl: 120 })?.catch(() => {});
    return fresh;
  }
  return cached;
}
