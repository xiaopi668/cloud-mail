import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

const ADMIN = 'admin@example.com';
const SUB = 'sales@example.com';
const PASSWORD = 'test-password-123';

function api(path, init) {
	return SELF.fetch(`https://mail.test${path}`, init);
}

async function login(payload) {
	const res = await api('/api/login', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(payload)
	});
	return res.json();
}

async function boot() {
	await api('/api/setting/websiteConfig');
	await env.db
		.prepare(
			`INSERT INTO account (account_id, email, name, user_id, is_del) VALUES (2, ?, 'sales', 1, 0)
			 ON CONFLICT(account_id) DO UPDATE SET email = excluded.email, is_del = 0`
		)
		.bind(SUB)
		.run();
}

describe('用名下地址当用户名登录', () => {
	beforeEach(boot);

	it('子邮箱地址可以登录，且回到所属用户', async () => {
		const body = await login({ email: SUB, password: PASSWORD });
		expect(body.code).toBe(200);
		expect(typeof body.data.token).toBe('string');

		const me = await api('/api/my/loginUserInfo', {
			headers: { Authorization: body.data.token }
		});
		// 身份仍是登录邮箱本人，不是子地址
		expect((await me.json()).data.email).toBe(ADMIN);
	});

	it('子邮箱地址 + 错误密码：拒绝', async () => {
		const body = await login({ email: SUB, password: 'wrong-password' });
		expect(body.code).not.toBe(200);
	});

	it('已注销的地址不能当用户名登录', async () => {
		await env.db.prepare('UPDATE account SET is_del = 1 WHERE email = ?').bind(SUB).run();

		const body = await login({ email: SUB, password: PASSWORD });
		expect(body.code).not.toBe(200);
	});

	it('子邮箱地址 + 应用密码也能登录', async () => {
		const token = (await login({ email: ADMIN, password: PASSWORD })).data.token;
		const created = await api('/api/my/appPassword', {
			method: 'POST',
			headers: { Authorization: token, 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'imap' })
		});
		const { password } = (await created.json()).data;

		const body = await login({ email: SUB, appPassword: password });
		expect(body.code).toBe(200);
		const me = await api('/api/my/loginUserInfo', {
			headers: { Authorization: body.data.token }
		});
		expect((await me.json()).data.email).toBe(ADMIN);
	});
});
