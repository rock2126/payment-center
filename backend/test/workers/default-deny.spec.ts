/**
 * 挂载层默认拒绝的回归测试。
 *
 * 为什么需要它：这一层的正确性完全取决于 src/index.ts 里 PUBLIC_PATHS 白名单与真实路由表
 * 是否对得上，而这种「配置和现实脱节」的错误静态类型检查完全看不出来 —— 加一条新的公开
 * 路由却忘了进白名单，表现是线上 401，而不是编译失败。
 *
 * 这里直接 import 真实的 Hono app 打请求（不是复制一份判定逻辑来测，那样只会测到副本）。
 * 默认拒绝中间件在任何 binding 被用到之前执行，所以给一个几乎空的 env 就够。
 */
import { describe, it, expect } from 'vitest';
import worker from '../../src/index';

/** 最小 env：默认拒绝层只读 WORKER_DEFAULT_DENY；其余 binding 缺失时上游中间件会自行跳过。 */
const env = (extra: Record<string, unknown> = {}) => ({ NODE_ENV: 'test', ...extra }) as any;

const ctx = () => ({ waitUntil: () => {}, passThroughOnException: () => {} }) as any;

async function req(path: string, init?: RequestInit) {
	return worker.fetch(new Request(`https://api.example.test${path}`, init), env(), ctx());
}

/** 是否被默认拒绝层拦下（而不是被路由自身的鉴权拦下）——靠固定文案区分。 */
async function blockedByDefaultDeny(res: Response): Promise<boolean> {
	if (res.status !== 401) return false;
	const body = await res.clone().text();
	return body.includes('Authentication required');
}

describe('挂载层默认拒绝', () => {
	describe('白名单路径：无凭证也必须放行', () => {
		// 与 src/index.ts 的 PUBLIC_PATHS 一一对应。新增公开路由时这里也要加，
		// 漏加会在 CI 里以「本该放行却 401」的形式暴露出来。
		const publicPaths = [
			'/',
			'/health',
			'/api/sync/status',
			'/api/deposit/supportedChains',
			'/api/deposit/supportedTokens',
			'/api/withdraw/supportedChains',
			'/api/withdraw/supportedTokens',
			'/api/fund-flow/withdraw-estimate',
			'/api/fund-flow/deposit-estimate',
			'/api/musd/config',
			'/api/vault-mlp/info',
			// 公开链上数据（handler 自己标注无需认证），前端匿名调用
			'/api/solana-wallet/balance',
			// 出金验证的两个公开辅助接口
			'/api/verify/withdraw-message',
			'/api/verify/check-token',
		];

		it.each(publicPaths)('%s 不应被默认拒绝层拦下', async (p) => {
			const res = await req(p);
			expect(await blockedByDefaultDeny(res)).toBe(false);
		});
	});

	describe('前缀型白名单：子路径也要放行', () => {
		// 这几条在 PUBLIC_PATHS 里是以 '/' 结尾的前缀项。写错成精确匹配的话
		// 子路径会被拦 —— provider webhook 被拦就是回调全断。
		const prefixPaths = [
			'/webhooks/privy',
			'/webhook/safeheron/transaction',
			'/webhook/safeheron/deposit',
			'/webhook/safeheron/cosigner',
			'/api/swap/order/abc123',
			'/api/debridge-bridge/status/order-1',
			'/api/debridge-monitor/status/order-1',
			'/api/server-wallet-bridge/status/order-1',
		];

		it.each(prefixPaths)('%s 不应被默认拒绝层拦下', async (p) => {
			const res = await req(p, { method: p.startsWith('/webhook') ? 'POST' : 'GET' });
			expect(await blockedByDefaultDeny(res)).toBe(false);
		});
	});

	describe('非白名单路径：无凭证必须拦下', () => {
		// 这些正是审计里「匿名可访问」的那批，回归后必须是 401。
		const guarded: Array<[string, string]> = [
			['GET', '/api/fund-flow/summary?userId=victim'],
			['GET', '/api/fund-flow/history?accountId=victim'],
			['POST', '/api/auto-bridge/process'],
			['POST', '/api/deposit-monitor/scan'],
			['POST', '/api/solana-wallet/memo'],
			['POST', '/api/verify/send-otp'],
			['POST', '/api/debridge-bridge/withdraw'],
			['POST', '/api/musd/manual-credit'],
			['POST', '/api/v1/withdraw'],
		];

		it.each(guarded)('%s %s 应被拦下', async (method, p) => {
			const res = await req(p, { method });
			expect(await blockedByDefaultDeny(res)).toBe(true);
		});
	});

	describe('带任意凭证头时放行到路由自身鉴权', () => {
		// 这一层只判断「有没有带凭证」，不判断对不对 —— 校验仍由路由自己做。
		// 所以带一个假 key 应该越过这一层（然后被路由拒，但不是 'Authentication required'）。
		const headers = [
			{ 'X-API-Key': 'wrong-but-present' },
			{ Authorization: 'Bearer wrong-but-present' },
			{ 'X-Admin-Key': 'wrong-but-present' },
			{ 'X-Vault-Key': 'wrong-but-present' },
			{ 'X-Operator-Key': 'wrong-but-present' },
		];

		it.each(headers)('%o 应越过默认拒绝层', async (h) => {
			const res = await req('/api/fund-flow/summary?userId=x', { headers: h as HeadersInit });
			expect(await blockedByDefaultDeny(res)).toBe(false);
		});
	});

	it('CORS 预检（OPTIONS，不带凭证）必须放行，否则所有跨域请求在预检就挂', async () => {
		const res = await req('/api/fund-flow/summary', {
			method: 'OPTIONS',
			headers: { Origin: 'https://app.example.test', 'Access-Control-Request-Method': 'GET' },
		});
		expect(await blockedByDefaultDeny(res)).toBe(false);
	});

	it('monitor 模式只告警不拦（逃生阀）', async () => {
		const res = await worker.fetch(
			new Request('https://api.example.test/api/fund-flow/summary?userId=x'),
			env({ WORKER_DEFAULT_DENY: 'monitor' }),
			ctx(),
		);
		expect(await blockedByDefaultDeny(res)).toBe(false);
	});

	it('根路径在白名单里，但绝不能因此把所有路径都放行（第一版就踩过这个坑）', async () => {
		// 第一版把「精确」和「前缀」混在一个数组里、靠「是否以 / 结尾」推断，
		// 而根路径 '/' 也以 '/' 结尾 → startsWith('/') 对任何路径都成立 → 整层门禁失效。
		const root = await req('/');
		expect(await blockedByDefaultDeny(root)).toBe(false);      // 根路径本身放行
		const deep = await req('/api/fund-flow/summary?userId=x');
		expect(await blockedByDefaultDeny(deep)).toBe(true);       // 但不能因此放行别人
	});

	it('未知路径无凭证时被拦下（默认拒绝，不是 404 泄露路由表）', async () => {
		const res = await req('/api/definitely-not-a-route');
		expect(await blockedByDefaultDeny(res)).toBe(true);
	});
});

describe('fund-flow 可选鉴权（FUND_FLOW_AUTH_OPTIONAL=true，仅 test/dev 联调用）', () => {
	// 与 WS 端 WEBSOCKET_DEPOSIT_AUTH_OPTIONAL 口径一致：开关开启时无凭证请求放行到
	// 路由层（路由仍强制要求显式 accountId），生产不配置 → 默认强制 401。
	const optionalEnv = () => env({ FUND_FLOW_AUTH_OPTIONAL: 'true' });

	async function reqWithEnv(path: string, e: any, init?: RequestInit) {
		return worker.fetch(new Request(`https://api.example.test${path}`, init), e, ctx());
	}

	it('开启开关后 /api/fund-flow/history 无凭证也放行到路由层（不是默认拒绝的 401）', async () => {
		const res = await reqWithEnv('/api/fund-flow/history?accountId=xyz', optionalEnv());
		// 越过默认拒绝层；路由层因缺 D1 binding 等返回其它状态，但不该是 'Authentication required'
		expect(await blockedByDefaultDeny(res)).toBe(false);
	});

	it('开启开关后 /api/fund-flow/summary 无凭证也放行到路由层', async () => {
		const res = await reqWithEnv('/api/fund-flow/summary?userId=xyz', optionalEnv());
		expect(await blockedByDefaultDeny(res)).toBe(false);
	});

	it('开启开关后 non-fund-flow 路径仍被默认拒绝', async () => {
		const res = await reqWithEnv('/api/auto-bridge/process', optionalEnv(), { method: 'POST' });
		expect(await blockedByDefaultDeny(res)).toBe(true);
	});

	it('估算端点本来就在白名单，不受开关影响', async () => {
		const res = await reqWithEnv('/api/fund-flow/deposit-estimate', optionalEnv());
		expect(await blockedByDefaultDeny(res)).toBe(false);
	});

	it('未配置开关（生产）时 history 无凭证仍被默认拒绝', async () => {
		const res = await req('/api/fund-flow/history?accountId=victim');
		expect(await blockedByDefaultDeny(res)).toBe(true);
	});

	it('privy-token 头视为凭证（前端只带 privy-token 时不被默认层误拦）', async () => {
		const res = await req('/api/fund-flow/history?accountId=xyz', {
			headers: { 'privy-token': 'not-a-real-jwt' },
		});
		// 越过默认拒绝层；路由层验签失败后返回自己的 401，不是默认拒绝层的固定文案
		expect(await blockedByDefaultDeny(res)).toBe(false);
	});
});

describe('错误回显脱敏', () => {
	it('生产环境不回显内部报错细节，只给 traceId', async () => {
		// 打一个存在但缺 binding 的路径，触发 handler 抛错 → onError
		const res = await worker.fetch(
			new Request('https://api.example.test/api/sync/status'),
			env({ NODE_ENV: 'production' }),
			ctx(),
		);
		if (res.status === 500) {
			const body = await res.json() as Record<string, unknown>;
			expect(body.msg).toBe('Internal Server Error');
			expect(body).toHaveProperty('traceId');
			expect(body).not.toHaveProperty('debug');
		}
	});
});
