import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

const TARGET_URL = 'https://cdn.test/img/logo.png';

function proxy(query) {
	return SELF.fetch(`https://mail.test/proxy${query}`);
}

// 先打一次公开配置接口，触发自动建表；再清掉邮件数据，避免用例之间互相影响
async function boot() {
	await SELF.fetch('https://mail.test/api/setting/websiteConfig');
	await env.db.prepare('DELETE FROM email').run();
}

async function seedEmailWithContent(content) {
	await env.db
		.prepare(
			`INSERT INTO email (send_email, name, account_id, user_id, subject, content, type, status, unread, to_email, to_name)
			 VALUES ('alice@sender.test', 'Alice', 1, 1, 'seeded', ?, 0, 0, 0, 'inbox@example.com', 'inbox')`
		)
		.bind(content)
		.run();
	const { results } = await env.db.prepare('SELECT email_id FROM email ORDER BY email_id DESC LIMIT 1').all();
	return results[0].email_id;
}

describe('邮件图片代理 /proxy', () => {
	beforeEach(async () => {
		await boot();
	});

	it('缺少 emailId：403（不能当开放代理用）', async () => {
		const res = await proxy(`?url=${encodeURIComponent(TARGET_URL)}`);
		expect(res.status).toBe(403);
	});

	it('emailId 非数字：403', async () => {
		const res = await proxy(`?url=${encodeURIComponent(TARGET_URL)}&emailId=abc`);
		expect(res.status).toBe(403);
	});

	it('目标 URL 不在任何邮件正文里：403', async () => {
		const id = await seedEmailWithContent('<p>no remote image here</p>');

		const res = await proxy(`?url=${encodeURIComponent(TARGET_URL)}&emailId=${id}`);
		expect(res.status).toBe(403);
	});

	it('目标 URL 命中邮件正文：放行到出站抓取（下游不可达时表现为 502）', async () => {
		const id = await seedEmailWithContent(`<p><img src="${TARGET_URL}"></p>`);

		const res = await proxy(`?url=${encodeURIComponent(TARGET_URL)}&emailId=${id}`);
		expect(res.status).toBe(502);
	});

	it('IP 字面量目标被拒绝：400', async () => {
		const ipUrl = 'http://127.0.0.1:8080/a.png';
		const id = await seedEmailWithContent(`<img src="${ipUrl}">`);

		const res = await proxy(`?url=${encodeURIComponent(ipUrl)}&emailId=${id}`);
		expect(res.status).toBe(400);
	});
});
