/**
 * 应用级测试配置：import 真实的 src/index.ts 打请求。
 *
 * 与默认 vitest.config.ts 分开的原因见 test/workers/__stubs__/cloudflare-workers.ts。
 * 用法：npx vitest run --config vitest.app.config.ts
 */
import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
	resolve: {
		alias: {
			'cloudflare:workers': path.resolve(__dirname, 'test/workers/__stubs__/cloudflare-workers.ts'),
			'cloudflare:email': path.resolve(__dirname, 'test/workers/__stubs__/cloudflare-email.ts'),
		},
	},
	test: {
		// 必须把 agents 内联：vitest 默认外部化 node_modules，由 node 原生 ESM loader 加载，
		// 那样上面的 alias 根本不会生效（loader 直接对 `cloudflare:` 报错）。
		server: { deps: { inline: ['agents'] } },
		globals: true,
		environment: 'node',
		include: ['test/workers/**/*.spec.ts'],
		testTimeout: 30_000,
	},
});
