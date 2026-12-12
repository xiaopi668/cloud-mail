import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import cryptoUtils from '../src/utils/crypto-utils';

const ADMIN = 'admin@example.com';
const PASSWORD = 'test-password-123';

// perms 命名空间下的 i18n 文案（src/i18n/zh.js），用于锁定 message 真的被翻译过
const WRONG_APP_PASSWORD_ZH = '应用密码错误';
const NOT_EXIST_APP_PASSWORD_ZH = '应用密码不存在';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
// 默认语言由 accept-language 决定，要中文文案就显式带上
const ZH_JSON_HEADERS = { 'Content-Type': 'application/json', 'Accept-Language': 'zh-CN' };

function api(path, init) {
	return SELF.fetch(`https://mail.test${path}`, init);
}

function read(res) {
	return res.json();
}

async function passwordLogin() {
	const body = await read(await api('/api/login', {
		method: 'POST',
		headers: JSON_HEADERS,
		body: JSON.stringify({ email: ADMIN, password: PASSWORD })
	}));
	expect(body.code).toBe(200);
	return body.data.token;
}

function appPasswordLogin(appPassword, headers = JSON_HEADERS) {
	return api('/api/login', {
		method: 'POST',
		headers,
		body: JSON.stringify({ email: ADMIN, appPassword })
	}).then(read);
}

function createAppPassword(token, name) {
	return api('/api/my/appPassword', {
		method: 'POST',
		headers: { ...JSON_HEADERS, Authorization: token },
		body: JSON.stringify({ name })
	}).then(read);
}

function listAppPasswords(token) {
	return api('/api/my/appPassword', { headers: { Authorization: token } }).then(read);
}

function deleteAppPassword(token, id, headers = {}) {
	return api(`/api/my/appPassword/${id}`, {
		method: 'DELETE',
		headers: { Authorization: token, ...headers }
	}).then(read);
}

describe('应用专用密码 /my/appPassword + 应用密码登录', () => {
	let token;

	beforeEach(async () => {
		// 首次请求触发建表 + 播种管理员；存储按用例回滚时也要先跑一次
		await api('/api/setting/websiteConfig');
		await env.db.prepare('DELETE FROM app_password').run();
		token = await passwordLogin();
	});

	it('未登录不能创建：code=401', async () => {
		const res = await api('/api/my/appPassword', {
			method: 'POST',
			headers: JSON_HEADERS,
			body: JSON.stringify({ name: 'smtp' })
		});
		const body = await read(res);

		expect(res.status).toBe(200); // 错误也是 HTTP 200 + body.code
		expect(body.code).toBe(401);
	});

	it('创建返回 20 位明文，列表里没有 password/hash/salt', async () => {
		const created = await createAppPassword(token, 'smtp-client');

		expect(created.code).toBe(200);
		expect(created.data.name).toBe('smtp-client');
		expect(typeof created.data.id).toBe('number');
		expect(created.data.password).toHaveLength(20);
		expect(created.data.password).toMatch(/^[A-Za-z0-9]{20}$/);

		const list = await listAppPasswords(token);
		expect(list.code).toBe(200);
		expect(list.data).toHaveLength(1);

		const row = list.data[0];
		expect(Object.keys(row).sort()).toEqual(['createTime', 'id', 'lastTime', 'name']);
		expect(row.id).toBe(created.data.id);
		expect(row.name).toBe('smtp-client');
		expect(row.lastTime).toBeNull();

		// 明文、salt、hash 都不能出现在列表响应里
		const rawList = JSON.stringify(list);
		expect(rawList).not.toContain(created.data.password);
		expect(rawList.toLowerCase()).not.toContain('salt');
		expect(rawList.toLowerCase()).not.toContain('hash');
	});

	it('名称为空/空白：code=400', async () => {
		const body = await createAppPassword(token, '   ');
		expect(body.code).toBe(400);
	});

	it('应用密码登录拿到与普通登录一致的会话，并刷新 lastTime', async () => {
		const created = await createAppPassword(token, 'imap-client');
		const login = await appPasswordLogin(created.data.password);

		expect(login.code).toBe(200);
		expect(typeof login.data.token).toBe('string');

		// JWT 与普通登录同构：裸 token 放 Authorization，能过全局鉴权
		const me = await api('/api/my/loginUserInfo', {
			headers: { Authorization: login.data.token }
		}).then(read);
		expect(me.code).toBe(200);
		expect(me.data.email).toBe(ADMIN);

		const list = await listAppPasswords(token);
		expect(list.data[0].lastTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
	});

	it('应用密码错误：code=401，message 是 appPasswordWrong 的中文', async () => {
		await createAppPassword(token, 'pop3-client');

		const body = await appPasswordLogin('wrong-app-password', ZH_JSON_HEADERS);

		expect(body.code).toBe(401);
		expect(body.message).toBe(WRONG_APP_PASSWORD_ZH);
	});

	it('同时带 password 和错误 appPassword 不会走普通密码捷径', async () => {
		const body = await api('/api/login', {
			method: 'POST',
			headers: JSON_HEADERS,
			body: JSON.stringify({ email: ADMIN, password: PASSWORD, appPassword: 'not-the-app-password' })
		}).then(read);

		expect(body.code).toBe(401);
	});

	it('删除后原应用密码登录失败：code=401', async () => {
		const created = await createAppPassword(token, 'to-delete');

		const deleted = await deleteAppPassword(token, created.data.id);
		expect(deleted.code).toBe(200);

		const list = await listAppPasswords(token);
		expect(list.data).toHaveLength(0);

		const login = await appPasswordLogin(created.data.password);
		expect(login.code).toBe(401);
	});

	it('越权删除他人的应用密码：code=400 且该行仍在', async () => {
		const { salt, hash } = await cryptoUtils.hashPassword('foreign-app-password');
		const inserted = await env.db
			.prepare(`INSERT INTO app_password (user_id, name, salt, hash) VALUES (99, 'not-mine', ?, ?)`)
			.bind(salt, hash)
			.run();
		const foreignId = inserted.meta.last_row_id;

		const body = await deleteAppPassword(token, foreignId, { 'Accept-Language': 'zh-CN' });
		expect(body.code).toBe(400);
		expect(body.message).toBe(NOT_EXIST_APP_PASSWORD_ZH);

		const still = await env.db
			.prepare('SELECT COUNT(*) AS total FROM app_password WHERE app_password_id = ?')
			.bind(foreignId)
			.first();
		expect(still.total).toBe(1);
	});

	it('每人上限 20 条：第 21 条 code=400', async () => {
		for (let i = 0; i < 20; i++) {
			const created = await createAppPassword(token, `client-${i}`);
			expect(created.code).toBe(200);
		}

		const over = await createAppPassword(token, 'client-over');
		expect(over.code).toBe(400);
	});

	it('普通 {email, password} 登录行为不变（回归）', async () => {
		// beforeEach 已经用普通密码登录过一次，这里再看错误密码仍然是 IncorrectPwd
		const wrong = await api('/api/login', {
			method: 'POST',
			headers: JSON_HEADERS,
			body: JSON.stringify({ email: ADMIN, password: 'wrong-password' })
		}).then(read);
		expect(wrong.code).not.toBe(200);

		const login = await api('/api/login', {
			method: 'POST',
			headers: JSON_HEADERS,
			body: JSON.stringify({ email: ADMIN, password: PASSWORD })
		}).then(read);
		expect(login.code).toBe(200);
		expect(typeof login.data.token).toBe('string');

		const me = await api('/api/my/loginUserInfo', {
			headers: { Authorization: login.data.token }
		}).then(read);
		expect(me.data.email).toBe(ADMIN);
	});
});
