/**
 * EVM 原生代币 USD 价格获取（共享，ETH / BNB）
 *
 * 来源：Jupiter Price API v3（https://lite-api.jup.ag/price/v3），Cloudflare Workers 可达。
 * 查的是 ETH/BNB 的 Wormhole 跨链包装版在 Solana 上的 mint（有真实流动性，价格随主链联动，
 * 和原生 ETH/BNB 价格几乎一致，2026-07-02 实测 wETH $1614.8 vs CoinGecko ETH $1616.1）。
 *
 * ⚠️ 试过直接查 CoinGecko（api.coingecko.com），在 Workers 里请求失败（大概率和 Binance 一样
 *    挡数据中心/Workers 出口 IP，见 sol-price.ts 的注释），故复用已验证可达的 Jupiter 路径。
 *
 * 策略：Jupiter（1.5s 超时）→ 失败则试 CoinMarketCap（需 env.CMC_API_KEY）→ 都失败则回退 KV 缓存价。
 * 成功一律写回 KV 缓存（TTL 120s）。返回 0 表示当前无可用价格（调用方应回退到静态估算，不要让整个接口报错）。
 */
import type { Env } from '../index';
import { getCmcPriceUsd } from './cmc-price';
import { recordJupiterRateLimit } from './api-usage-tracker';

// Wormhole 包装版 mint（Solana 上）
const WRAPPED_MINT: Record<'ETH' | 'BNB', string> = {
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // Wrapped ETH (Wormhole)
  BNB: '9gP2kCy3wA1ctvYWQk75guqXuHfrEomqydHLtcTCqiLa', // Wrapped BNB (Wormhole)
};

export async function getEvmNativePriceUsd(env: Env, symbol: 'ETH' | 'BNB'): Promise<number> {
  const mint = WRAPPED_MINT[symbol];
  const kvKey = `evm:price:usd:${symbol}`;

  const cachedStr = await env.stateStore?.get(kvKey).catch(() => null);
  const cached = cachedStr ? parseFloat(cachedStr) : 0;

  const fromJupiter = await Promise.race([
    fetch(`https://lite-api.jup.ag/price/v3?ids=${mint}`)
      .then((r) => {
        recordJupiterRateLimit(env.D1_SAFEHERON_DATABASE, r).catch(() => {});
        return r.json() as Promise<any>;
      })
      .then((d) => Number(d?.[mint]?.usdPrice) || 0)
      .catch(() => 0),
    new Promise<number>((resolve) => setTimeout(() => resolve(0), 1500)),
  ]).catch(() => 0);

  const fresh = fromJupiter > 0 ? fromJupiter : await getCmcPriceUsd(env, symbol);

  if (fresh > 0) {
    env.stateStore?.put(kvKey, String(fresh), { expirationTtl: 120 })?.catch(() => {});
    return fresh;
  }
  return cached;
}
