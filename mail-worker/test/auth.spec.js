import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const ADMIN = 'admin@example.com';

function api(path, init) {
	return SELF.fetch(`https://mail.test${path}`, init);
}

// 约定：本项目错误响应用 HTTP 200 + body.code 表达（见 src/hono/hono.js onError），
// 前端 axios 拦截器按 body.code 分支。测试锁定这个契约，改动前先改这里。
async function failure(res) {
	const body = await res.json();
	return { status: res.status, code: body.code, message: body.message };
}

describe('鉴权中间件', () => {
	it('无 token：鉴权失败，body.code=401（不是 500）', async () => {
		const res = await api('/api/email/list');
		const body = await failure(res);
		expect(body.code).toBe(401);
		// 回归点：token 缺失时曾抛 TypeError，被 onError 吞成 code=500
		expect(body.message).not.toContain('split');
	});

	it('伪造 token：body.code=401', async () => {
		const res = await api('/api/email/list', {
			headers: { Authorization: 'Bearer not-a-real-jwt' }
		});
		expect((await failure(res)).code).toBe(401);
	});

	it('公开配置接口不需要 token', async () => {
		const res = await api('/api/setting/websiteConfig');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.code).toBe(200);
		expect(body.data.domainList).toEqual(['@example.com']);
	});

	it('开放 API 在缺少 public token 时失败', async () => {
		const res = await api('/api/public/emailList', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{}'
		});
		expect((await failure(res)).code).toBe(401);
	});

	it('管理员登录后 token 可用，越权路径被拦', async () => {
		// 首次请求触发建表 + 播种管理员（env.admin / env.password）
		await api('/api/setting/websiteConfig');

		const login = await api('/api/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email: ADMIN, password: 'test-password-123' })
		});
		const { code, data } = await login.json();
		expect(code).toBe(200);
		expect(typeof data.token).toBe('string');

		// 注意：本项目 Authorization 直接放裸 JWT，不加 "Bearer " 前缀（前端即如此）
		const auth = { Authorization: data.token };

		const list = await api('/api/email/list?type=0&accountId=1&size=20', { headers: auth });
		expect((await list.json()).code).toBe(200);

		// 契约锁定：带 Bearer 前缀会被当成非法 token（不是标准 Bearer 认证）
		const withBearer = await api('/api/my/loginUserInfo', {
			headers: { Authorization: `Bearer ${data.token}` }
		});
		expect((await withBearer.json()).code).toBe(401);

		const me = await api('/api/my/loginUserInfo', { headers: auth });
		expect((await me.json()).data.email).toBe(ADMIN);

		// 管理员邮箱等于 env.admin，是权限判定的唯一依据
		const users = await api('/api/user/list', { headers: auth });
		expect((await users.json()).code).toBe(200);
	});
});
