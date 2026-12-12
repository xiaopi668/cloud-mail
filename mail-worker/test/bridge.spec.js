import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

const ADMIN = 'admin@example.com';
const PASSWORD = 'test-password-123';

function api(path, init) {
	return SELF.fetch(`https://mail.test${path}`, init);
}

async function login() {
	await api('/api/setting/websiteConfig');
	const res = await api('/api/login', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ email: ADMIN, password: PASSWORD })
	});
	const body = await res.json();
	expect(body.code).toBe(200);
	return body.data.token;
}

async function get(path, token) {
	const res = await api(path, { headers: { Authorization: token } });
	return res.json();
}

async function put(path, token, payload) {
	const res = await api(path, {
		method: 'PUT',
		headers: { Authorization: token, 'Content-Type': 'application/json' },
		body: JSON.stringify(payload)
	});
	return res.json();
}

async function seed({
	userId = 1,
	accountId = 1,
	type = 0,
	status = 0,
	subject = 'seed',
	rawSize = 1024,
	unread = 0,
	answered = 0,
	isDel = 0
} = {}) {
	const res = await env.db
		.prepare(
			`INSERT INTO email (send_email, name, account_id, user_id, subject, content, type, status,
			 unread, answered, raw_size, to_email, to_name, recipient, is_del)
			 VALUES ('alice@sender.test', 'Alice', ?, ?, ?, '<p>hi</p>', ?, ?, ?, ?, ?, ?, 'x', ?, ?)`
		)
		.bind(
			accountId, userId, subject, type, status,
			unread, answered, rawSize, ADMIN,
			JSON.stringify([{ name: 'x', address: ADMIN }]), isDel
		)
		.run();
	return res.meta.last_row_id;
}

describe('协议桥 API /bridge/*', () => {
	let token;

	beforeEach(async () => {
		token = await login();
		await env.db.prepare('DELETE FROM email').run();
		await env.db.prepare('DELETE FROM account WHERE account_id <> 1').run();
	});

	async function addAccount(id, email, isDel = 0) {
		await env.db
			.prepare('INSERT INTO account (account_id, email, name, user_id, is_del) VALUES (?, ?, ?, 1, ?)')
			.bind(id, email, email.split('@')[0], isDel)
			.run();
	}

	it('mailboxes：返回 INBOX / Sent 与按邮箱的目录', async () => {
		const body = await get('/api/bridge/mailboxes', token);
		expect(body.code).toBe(200);

		const ids = body.data.map((item) => item.id);
		expect(ids).toContain('0:all');
		expect(ids).toContain('1:all');
		// 管理员初始化时自动创建了 admin@example.com 邮箱
		expect(ids.some((id) => id.startsWith('0:') && id !== '0:all')).toBe(true);
		expect(body.data.find((item) => item.id === '0:all').name).toBe('INBOX');
	});

	it('uidState：uidNext = 最大 uid + 1，messages 只数可见邮件', async () => {
		const first = await seed({ subject: 'a' });
		await seed({ subject: 'b' });
		await seed({ subject: 'deleted', isDel: 1 });
		await seed({ subject: 'sent', type: 1, status: 1 });

		const state = await get('/api/bridge/uidState?mailbox=0:all', token);
		expect(state.code).toBe(200);
		expect(state.data.uidValidity).toBe(1);
		expect(state.data.messages).toBe(2); // 已删除的与发件都不计入 INBOX
		expect(state.data.uidNext).toBeGreaterThan(first);
	});

	it('messages：按 uid 升序，sinceUid 增量，附带 flag 与精确 size', async () => {
		const uid1 = await seed({ subject: 'one', rawSize: 1111, unread: 1 });
		const uid2 = await seed({ subject: 'two', rawSize: 2222, answered: 1 });

		const all = await get('/api/bridge/messages?mailbox=0:all', token);
		expect(all.data.map((m) => m.uid)).toEqual([uid1, uid2]);
		expect(all.data[0].size).toBe(1111);
		expect(all.data[0].flags.seen).toBe(true);
		expect(all.data[1].flags.answered).toBe(true);
		expect(all.data[0].from.address).toBe('alice@sender.test');
		expect(all.data[0].to[0].address).toBe(ADMIN);

		const delta = await get(`/api/bridge/messages?mailbox=0:all&sinceUid=${uid1}`, token);
		expect(delta.data.map((m) => m.uid)).toEqual([uid2]);

		// 发件箱是独立 UID 空间
		const sent = await get('/api/bridge/messages?mailbox=1:all', token);
		expect(sent.data).toHaveLength(0);
	});

	it('flags：批量改 seen / answered，且只作用于本人邮件', async () => {
		const mine = await seed({ subject: 'mine' });
		const other = await seed({ subject: 'other', userId: 99 });

		const res = await put('/api/bridge/flags', token, {
			uids: [mine, other],
			seen: true,
			answered: true
		});
		expect(res.code).toBe(200);
		expect(res.data.updated).toBe(1); // 他人的那封被 WHERE user_id 挡住

		const mineRow = await env.db
			.prepare('SELECT unread, answered FROM email WHERE email_id = ?')
			.bind(mine)
			.first();
		expect(mineRow.unread).toBe(1);
		expect(mineRow.answered).toBe(1);

		const otherRow = await env.db
			.prepare('SELECT unread, answered FROM email WHERE email_id = ?')
			.bind(other)
			.first();
		expect(otherRow.unread).toBe(0);
		expect(otherRow.answered).toBe(0);
	});

	it('INBOX 合并本人全部在册邮箱，单目录仍可单独查', async () => {
		await addAccount(2, 'alias@example.com');
		await seed({ subject: 'main-box', accountId: 1 });
		await seed({ subject: 'alias-box', accountId: 2 });

		const inbox = await get('/api/bridge/messages?mailbox=0:all', token);
		expect(inbox.data.map((m) => m.subject).sort()).toEqual(['alias-box', 'main-box']);

		const single = await get('/api/bridge/messages?mailbox=0:2', token);
		expect(single.data.map((m) => m.subject)).toEqual(['alias-box']);

		const state = await get('/api/bridge/uidState?mailbox=0:all', token);
		expect(state.data.messages).toBe(2);
	});

	it('已注销的邮箱不进 INBOX（与其存量邮件一起隐藏）', async () => {
		await addAccount(2, 'gone@example.com', 1);
		await seed({ subject: 'main-box', accountId: 1 });
		await seed({ subject: 'gone-box', accountId: 2 });

		const inbox = await get('/api/bridge/messages?mailbox=0:all', token);
		expect(inbox.data.map((m) => m.subject)).toEqual(['main-box']);

		const single = await get('/api/bridge/messages?mailbox=0:2', token);
		expect(single.data).toHaveLength(0);

		const state = await get('/api/bridge/uidState?mailbox=0:all', token);
		expect(state.data.messages).toBe(1);
	});

	it('收信中（status=SAVING）与软删的邮件都不计入 INBOX', async () => {
		await seed({ subject: 'normal' });
		await seed({ subject: 'saving', status: 6 });
		await seed({ subject: 'deleted', isDel: 1 });

		const inbox = await get('/api/bridge/messages?mailbox=0:all', token);
		expect(inbox.data.map((m) => m.subject)).toEqual(['normal']);

		const state = await get('/api/bridge/uidState?mailbox=0:all', token);
		expect(state.data.messages).toBe(1);
	});

	it('他人的邮件不出现在列表里', async () => {
		await seed({ subject: 'mine' });
		await seed({ subject: 'not-mine', userId: 99 });

		const body = await get('/api/bridge/messages?mailbox=0:all', token);
		expect(body.data).toHaveLength(1);
		expect(body.data[0].subject).toBe('mine');
	});

	it('非法 mailbox 返回 400', async () => {
		const res = await get('/api/bridge/messages?mailbox=INBOX', token);
		expect(res.code).toBe(400);
	});

	it('未登录不能访问', async () => {
		const res = await api('/api/bridge/messages?mailbox=0:all');
		const body = await res.json();
		expect(body.code).toBe(401);
	});
});
