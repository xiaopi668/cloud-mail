import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

export default defineConfig({
	plugins: [
		cloudflareTest({
			// 测试专用绑定配置：本地 D1/KV/DO，不指向任何远端资源
			wrangler: { configPath: './wrangler.test.toml' },
			// 全部绑定走本地 Miniflare，任何绑定都不代理到 Cloudflare
			remoteBindings: false
		})
	],
	test: {
		include: ['test/**/*.spec.js'],
		// 入站邮件与鉴权链路真实读写 D1/KV/DO，串行跑更好定位失败
		fileParallelism: false,
		testTimeout: 30000,
		hookTimeout: 30000
	}
});
