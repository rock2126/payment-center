/**
 * SOL/USD 价格获取（共享）
 *
 * 来源：Jupiter Price API v3（https://lite-api.jup.ag/price/v3），Cloudflare Workers 可达。
 *
 * ⚠️ 旧实现用 Binance（api.binance.com），但 Binance 封禁数据中心/Workers 出口 IP（返回 451），
 *    导致线上 solPrice 恒为 0、SOL 估值恒为 $0。故全部改用 Jupiter。
 *
 * 策略：并发刷新（3s 超时）→ 成功则写回 KV 缓存（TTL 120s）并返回；失败则回退 KV 缓存价。
 * 返回 0 表示当前无可用价格。
 */
import type { Env } from '../index';
import { recordJupiterRateLimit } from './api-usage-tracker';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const PRICE_KV_KEY = 'sol:price:usd';
const JUPITER_PRICE_URL = `https://lite-api.jup.ag/price/v3?ids=${SOL_MINT}`;

export async function getSolPriceUsd(env: Env): Promise<number> {
  const cachedStr = await env.stateStore?.get(PRICE_KV_KEY).catch(() => null);
  const cached = cachedStr ? parseFloat(cachedStr) : 0;

  const fresh = await Promise.race([
    fetch(JUPITER_PRICE_URL)
      .then((r) => {
        recordJupiterRateLimit(env.D1_SAFEHERON_DATABASE, r).catch(() => {});
        return r.json() as Promise<any>;
      })
      .then((d) => Number(d?.[SOL_MINT]?.usdPrice) || 0)
      .catch(() => 0),
    new Promise<number>((resolve) => setTimeout(() => resolve(0), 1500)),
  ]).catch(() => 0);

  if (fresh > 0) {
    // 写回缓存，best-effort，不阻断
    env.stateStore?.put(PRICE_KV_KEY, String(fresh), { expirationTtl: 120 })?.catch(() => {});
    return fresh;
  }
  return cached;
}
