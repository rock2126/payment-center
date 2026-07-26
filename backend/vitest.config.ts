import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		testTimeout: 30000, // 30 seconds for integration tests
		hookTimeout: 10000, // 10 seconds for setup/teardown
		reporter: ["verbose"],
		include: ["test/**/*.spec.ts"],
		// test/workers/** 要在 Workers 运行时语义下跑（import 真实的 src/index，依赖 `cloudflare:` 模块），
		// 本配置的 node 环境加载不了 `cloudflare:` 协议会直接报 ERR_UNSUPPORTED_ESM_URL_SCHEME。
		// 它们由 vitest.app.config.ts 承载 —— `npm run test:workers`，CI 里是独立一步。
		exclude: ["node_modules/**", "dist/**", "test/workers/**"],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json', 'html', 'lcov'],
			reportsDirectory: './coverage',
			include: [
				'src/**/*.{ts,js}',
			],
			exclude: [
				'node_modules/**',
				'dist/**',
				'test/**',
				'**/*.d.ts',
				'**/*.config.{ts,js}',
				'**/wrangler.*.toml',
			],
			all: true,
			lines: 80,
			functions: 80,
			branches: 70,
			statements: 80,
		},
	},
});
