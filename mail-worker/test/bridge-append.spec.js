import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

const ADMIN = 'admin@example.com';
const PASSWORD = 'test-password-123';

function api(path, init) {
	return SELF.fetch(`https://mail.test${path}`, init);
}

async function post(path, token, payload) {
	const res = await api(path, {
		method: 'POST',
		headers: { Authorization: token, 'Content-Type': 'application/json' },
		body: JSON.stringify(payload)
	});
	return res.json();
}

async function get(path, token) {
	const res = await api(path, { headers: { Authorization: token } });
	return res.json();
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

// —— 原始 RFC822 构造（只用 ASCII，方便 btoa） ——
function plainRaw({ subject = 'appended', body = 'hello' } = {}) {
	return [
		'From: Alice <alice@sender.test>',
		`To: ${ADMIN}`,
		`Subject: ${subject}`,
		'Message-ID: <append-plain@sender.test>',
		'Date: Thu, 01 Jan 2026 00:00:00 +0000',
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=us-ascii',
		'',
		body
	].join('\r\n');
}

function attachmentRaw() {
	return [
		'From: Alice <alice@sender.test>',
		`To: ${ADMIN}`,
		'Subject: with attachment',
		'Message-ID: <append-att@sender.test>',
		'MIME-Version: 1.0',
		'Content-Type: multipart/mixed; boundary="B1"',
		'',
		'--B1',
		'Content-Type: text/plain; charset=us-ascii',
		'',
		'see attached',
		'--B1',
		'Content-Type: application/pdf; name="a.pdf"',
		'Content-Disposition: attachment; filename="a.pdf"',
		'Content-Transfer-Encoding: base64',
		'',
		'JVBERi0xLjQK',
		'--B1--',
		''
	].join('\r\n');
}

function inlineImageRaw() {
	return [
		'From: Alice <alice@sender.test>',
		`To: ${ADMIN}`,
		'Subject: inline image',
		'Message-ID: <append-cid@sender.test>',
		'MIME-Version: 1.0',
		'Content-Type: multipart/related; boundary="R1"',
		'',
		'--R1',
		'Content-Type: text/html; charset=us-ascii',
		'',
		'<html><body><p>hi</p><img src="cid:logo@x"></body></html>',
		'--R1',
		'Content-Type: image/gif; name="logo.gif"',
		'Content-ID: <logo@x>',
		'Content-Disposition: inline; filename="logo.gif"',
		'Content-Transfer-Encoding: base64',
		'',
		'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
		'--R1--',
		''
	].join('\r\n');
}

function b64(text) {
	return btoa(text);
}

async function emailRow(uid) {
	return env.db
		.prepare('SELECT email_id, type, status, draft, unread, answered, raw_size, subject, content FROM email WHERE email_id = ?')
		.bind(uid)
		.first();
}

async function attRows(uid) {
	const { results } = await env.db
		.prepare('SELECT key, filename, type, size FROM attachments WHERE email_id = ?')
		.bind(uid)
		.all();
	return results;
}

describe('IMAP APPEND /api/bridge/append', () => {
	let token;
	let accountId;

	beforeEach(async () => {
		token = await login();
		await env.db.prepare('DELETE FROM attachments').run();
		await env.db.prepare('DELETE FROM email').run();
		const boxes = await get('/api/bridge/mailboxes', token);
		accountId = boxes.data.find((item) => item.id.startsWith('0:') && item.id !== '0:all').accountId;
	});

	it('纯文本落库：发件箱、非草稿、记录精确大小', async () => {
		const body = await post('/api/bridge/append', token, {
			accountId,
			raw: b64(plainRaw())
		});

		expect(body.code).toBe(200);
		expect(body.data.uid).toBeGreaterThan(0);

		const row = await emailRow(body.data.uid);
		expect(row.type).toBe(1); // 发件
		expect(row.draft).toBe(0);
		expect(row.subject).toBe('appended');
		expect(row.raw_size).toBeGreaterThan(0);
		expect(row.unread).toBe(0); // 未标记已读

		// 出现在发件箱列表里，且 size 与库里一致
		const list = await get('/api/bridge/messages?mailbox=1:all', token);
		const found = list.data.find((item) => item.uid === body.data.uid);
		expect(found).toBeTruthy();
		expect(found.size).toBe(row.raw_size);
		expect(found.flags.seen).toBe(false);
	});

	it('flags：seen / answered 落库', async () => {
		const body = await post('/api/bridge/append', token, {
			accountId,
			raw: b64(plainRaw({ subject: 'flags' })),
			flags: { seen: true, answered: true }
		});

		const row = await emailRow(body.data.uid);
		expect(row.unread).toBe(1);
		expect(row.answered).toBe(1);

		const list = await get('/api/bridge/messages?mailbox=1:all', token);
		const found = list.data.find((item) => item.uid === body.data.uid);
		expect(found.flags.seen).toBe(true);
		expect(found.flags.answered).toBe(true);
	});

	it('\\Draft：落库为草稿且不出现在发件箱', async () => {
		const body = await post('/api/bridge/append', token, {
			accountId,
			raw: b64(plainRaw({ subject: 'draft' })),
			flags: { draft: true }
		});

		expect(body.data.draft).toBe(1);
		const row = await emailRow(body.data.uid);
		expect(row.draft).toBe(1);

		const sent = await get('/api/bridge/messages?mailbox=1:all', token);
		expect(sent.data.find((item) => item.uid === body.data.uid)).toBeUndefined();

		const state = await get('/api/bridge/uidState?mailbox=1:all', token);
		expect(state.data.messages).toBe(0);
	});

	it('附件落库：key 走 attachments/ 前缀，类型为普通附件', async () => {
		const body = await post('/api/bridge/append', token, {
			accountId,
			raw: b64(attachmentRaw())
		});

		expect(body.code).toBe(200);
		expect(body.data.attachments).toBe(1);

		const atts = await attRows(body.data.uid);
		expect(atts).toHaveLength(1);
		expect(atts[0].filename).toBe('a.pdf');
		expect(atts[0].key.startsWith('attachments/')).toBe(true);
		expect(atts[0].type).toBe(0); // attConst.type.ATT
	});

	it('内嵌图：改写为 {{domain}} 引用，类型为 EMBED', async () => {
		const body = await post('/api/bridge/append', token, {
			accountId,
			raw: b64(inlineImageRaw())
		});

		const row = await emailRow(body.data.uid);
		expect(row.content).toContain('{{domain}}attachments/');
		expect(row.content).not.toContain('cid:logo@x');

		const atts = await attRows(body.data.uid);
		expect(atts[0].type).toBe(1); // attConst.type.EMBED
	});

	it('不属于本人的 accountId：拒绝', async () => {
		const body = await post('/api/bridge/append', token, {
			accountId: 999999,
			raw: b64(plainRaw())
		});
		expect(body.code).toBe(400);
	});

	it('空内容或非法 base64：拒绝', async () => {
		const empty = await post('/api/bridge/append', token, { accountId, raw: '' });
		expect(empty.code).toBe(400);

		const bad = await post('/api/bridge/append', token, { accountId, raw: '!!!not-base64!!!' });
		expect(bad.code).toBe(400);
	});

	it('未登录不能 APPEND', async () => {
		const res = await api('/api/bridge/append', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ accountId, raw: b64(plainRaw()) })
		});
		expect((await res.json()).code).toBe(401);
	});
});
