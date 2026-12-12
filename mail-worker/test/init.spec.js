import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { dbInit } from '../src/init/init.js';

const TABLES = [
	'account', 'attachments', 'email', 'oauth', 'perm',
	'reg_key', 'role', 'role_perm', 'setting', 'star',
	'user', 'verify_record'
];

async function tableNames() {
	const { results } = await env.db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
		.all();
	return results.map((row) => row.name);
}

describe('数据库自动初始化（二开新增字段的前提）', () => {
	it('首跑建出全部 12 张业务表', async () => {
		await dbInit.init({ env });
		const names = await tableNames();
		for (const table of TABLES) {
			expect(names).toContain(table);
		}
	});

	it('可重复执行：二次初始化不报错、不重复写基础数据', async () => {
		await dbInit.init({ env });
		await dbInit.init({ env });
		await dbInit.init({ env });

		const setting = await env.db.prepare('SELECT COUNT(*) AS c FROM setting').first();
		expect(setting.c).toBe(1);

		const admin = await env.db
			.prepare('SELECT COUNT(*) AS c FROM user WHERE email = ?')
			.bind('admin@example.com')
			.first();
		expect(admin.c).toBe(1);

		const account = await env.db
			.prepare('SELECT COUNT(*) AS c FROM account WHERE email = ?')
			.bind('admin@example.com')
			.first();
		expect(account.c).toBe(1);
	});

	it('管理员绑定到默认角色上（超管身份由 env.admin 邮箱判定，不靠角色名）', async () => {
		await dbInit.init({ env });
		const row = await env.db
			.prepare(
				`SELECT u.email, r.name AS role_name, r.is_default
				 FROM user u LEFT JOIN role r ON r.role_id = u.type
				 WHERE u.email = ?`
			)
			.bind('admin@example.com')
			.first();
		expect(row.email).toBe('admin@example.com');
		expect(row.is_default).toBe(1);
	});
});
