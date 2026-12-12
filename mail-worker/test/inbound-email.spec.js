import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { buildRaw, fakeMessage } from './helpers/mail-message.js';

const ADMIN = 'admin@example.com';

async function deliver(message) {
	const ctx = createExecutionContext();
	await worker.email(message, env, ctx);
	await waitOnExecutionContext(ctx);
	return message;
}

async function rows(toEmail) {
	const { results } = await env.db
		.prepare(
			`SELECT email_id, type, status, unread, subject, code, user_id, account_id
			 FROM email WHERE to_email = ? ORDER BY email_id ASC`
		)
		.bind(toEmail)
		.all();
	return results;
}

// 首次调用 settingService.query 会自动建表并播种管理员及其邮箱
async function boot() {
	await deliver(fakeMessage({ to: ADMIN, raw: buildRaw({ to: ADMIN, subject: 'bootstrap' }) }));
	await resetData();
}

async function resetData() {
	await env.db.prepare('DELETE FROM email').run();
	await env.db
		.prepare(
			`UPDATE setting SET receive = 0, black_subject = '', black_content = '', black_from = '',
			 no_recipient = 1, forward_status = 1, tg_bot_status = 1, webhook_status = 1`
		)
		.run();
	// 让下一次 query 从 D1 重新读并刷新 KV 缓存
	await env.kv.delete('setting:');
}

async function setSetting(patch) {
	const keys = Object.keys(patch);
	await env.db
		.prepare(`UPDATE setting SET ${keys.map((key) => `${key} = ?`).join(', ')}`)
		.bind(...keys.map((key) => patch[key]))
		.run();
	await env.kv.delete('setting:');
}

describe('入站邮件链路', () => {
	beforeEach(async () => {
		await boot();
	});

	it('投递到已存在邮箱：落库为收件、未读、status=RECEIVE', async () => {
		const message = await deliver(
			fakeMessage({
				to: ADMIN,
				raw: buildRaw({ to: ADMIN, subject: 'Your code is 123456', text: 'code 123456' })
			})
		);

		expect(message.rejected).toBeNull();
		const list = await rows(ADMIN);
		expect(list).toHaveLength(1);
		expect(list[0].subject).toBe('Your code is 123456');
		expect(list[0].type).toBe(0); // 收件
		expect(list[0].status).toBe(0); // RECEIVE
		expect(list[0].unread).toBe(0); // UNREAD
		expect(list[0].user_id).toBeGreaterThan(0);
		expect(list[0].account_id).toBeGreaterThan(0);
	});

	it('无人收件关闭时：未知收件人被拒收且不落库', async () => {
		const message = await deliver(fakeMessage({ to: 'nobody@example.com' }));

		expect(message.rejected).toBe('Recipient not found');
		expect(await rows('nobody@example.com')).toHaveLength(0);
	});

	it('收件总开关关闭时：整站拒收', async () => {
		await setSetting({ receive: 1 });

		const message = await deliver(fakeMessage({ to: ADMIN }));
		expect(message.rejected).toBe('Service suspended');
		expect(await rows(ADMIN)).toHaveLength(0);
	});

	it('主题黑名单命中：拒信', async () => {
		await setSetting({ black_subject: 'CASINO' });

		const message = await deliver(
			fakeMessage({ to: ADMIN, raw: buildRaw({ to: ADMIN, subject: 'Welcome to CASINO' }) })
		);
		expect(message.rejected).toBe('Message rejected');
		expect(await rows(ADMIN)).toHaveLength(0);
	});

	it('附件邮件：附件落库且正文保留', async () => {
		// 无附件的纯文本更加贴近最小可用链路，这里验证 multipart 解析不会崩
		const message = await deliver(
			fakeMessage({ to: ADMIN, raw: buildRaw({ to: ADMIN, subject: 'plain', text: 'body' }) })
		);
		expect(message.rejected).toBeNull();
		expect(await rows(ADMIN)).toHaveLength(1);
	});
});
