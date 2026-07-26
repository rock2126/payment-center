/**
 * LiFi SDK Configuration for Backend
 *
 * ⚠️ 2026-07-26 安全审计：此文件此前把 10 把 LI.FI integrator API key 明文硬编码在源码里，
 *    同一份还复制在 routes/swap-withdrawal.ts、services/lifiSwapService.ts，以及
 *    mullet-frontend/src/config/lifiConfig.ts —— 前端那份会被打进浏览器包对外发布。
 *    index.ts 的 Env 里早就写了 `LIFI_API_KEYS`（注释是 "Set via: wrangler secret put"），
 *    但代码从未真正只依赖它。
 *
 *    现在 env 是唯一来源，且**不提供硬编码回退**：回退的存在会让「换成 secret」失去意义 ——
 *    只要 env 缺失就悄悄用回已泄露的那批 key，而且没人会发现。
 *
 * 配置方式（JSON 数组字符串）：
 *   wrangler secret put LIFI_API_KEYS
 *   [{"name":"m1","apiKey":"..."},{"name":"m2","apiKey":"..."}]
 */

export interface LiFiIntegrator {
	name: string;
	apiKey: string;
}

interface LiFiEnv {
	LIFI_API_KEYS?: string;
}

/** 未配置/格式非法时返回空数组并 warn，由调用方决定如何降级。 */
export function getLiFiIntegrators(env?: LiFiEnv): LiFiIntegrator[] {
	const raw = env?.LIFI_API_KEYS;
	if (!raw) {
		console.warn('[LiFi] LIFI_API_KEYS 未配置，LiFi 跨链能力不可用（wrangler secret put LIFI_API_KEYS）');
		return [];
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) {
			console.warn('[LiFi] LIFI_API_KEYS 不是 JSON 数组，已忽略');
			return [];
		}
		const valid = parsed.filter(
			(x): x is LiFiIntegrator =>
				!!x && typeof x === 'object' &&
				typeof (x as LiFiIntegrator).name === 'string' && (x as LiFiIntegrator).name.length > 0 &&
				typeof (x as LiFiIntegrator).apiKey === 'string' && (x as LiFiIntegrator).apiKey.length > 0,
		);
		if (valid.length !== parsed.length) {
			console.warn(`[LiFi] LIFI_API_KEYS 有 ${parsed.length - valid.length} 项格式不合法，已跳过`);
		}
		return valid;
	} catch {
		console.warn('[LiFi] LIFI_API_KEYS 解析失败（应为 JSON 数组字符串），已忽略');
		return [];
	}
}

/**
 * 按分钟轮换 integrator 以分散限流。
 * 未配置时返回 null —— 调用方必须处理，不要拿空 key 去请求。
 */
export function getIntegrator(env?: LiFiEnv): LiFiIntegrator | null {
	const list = getLiFiIntegrators(env);
	if (list.length === 0) return null;
	const index = Math.floor(Date.now() / 60000) % list.length;
	return list[index]!;
}

// LiFi configuration defaults
export const LIFI_CONFIG = {
	fee: 0.0025, // 0.25% integrator fee
	slippage: 0.03, // 3% slippage tolerance
	order: 'FASTEST' as const, // Route ordering preference
};
