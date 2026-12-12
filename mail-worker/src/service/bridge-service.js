import { and, asc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import orm from '../entity/orm';
import email from '../entity/email';
import account from '../entity/account';
import { star } from '../entity/star';
import BizError from '../error/biz-error';
import { emailConst, isDel } from '../const/entity-const';
import { t } from '../i18n/i18n';

// 协议桥（mail-relay 的 SMTP / IMAP / POP3）专用读取面。
//
// 设计约束：
// 1. UID 直接复用 email.email_id —— AUTOINCREMENT 保证单调、不复用，天然满足 IMAP UID 语义。
// 2. mailbox 用 "<type>:<accountId|all>" 表达，避免云端"收件/发件 + 多邮箱"二维模型丢失信息。
// 3. 只返回 IMAP 需要的形状（uid/size/flags/内部日期/信封），一次请求替代桥端的多次拼接。

const MAILBOX_RE = /^([01]):(all|\d+)$/;
const MAX_LIMIT = 200;

function parseAddressList(value, fallback) {
	if (value) {
		try {
			const parsed = JSON.parse(value);
			if (Array.isArray(parsed) && parsed.length > 0) {
				return parsed.map((item) => ({
					name: item?.name ?? '',
					address: item?.address ?? ''
				}));
			}
		} catch {
			// 存量数据可能是非 JSON，退回 fallback
		}
	}
	return fallback ? [fallback] : [];
}

const bridgeService = {

	parseMailbox(mailbox) {
		const matched = MAILBOX_RE.exec(String(mailbox ?? ''));
		if (!matched) {
			throw new BizError(t('bridgeBadMailbox'), 400);
		}
		return {
			type: Number(matched[1]),
			accountId: matched[2] === 'all' ? null : Number(matched[2])
		};
	},

	scopeConditions(userId, { type, accountId }) {
		// 草稿只存在于 IMAP 侧（APPEND 落库），不进 INBOX / Sent。
		// 已注销邮箱（account.is_del = 1）的存量邮件同样排除，与上游 email/list 的 join 过滤对齐。
		const conditions = [
			eq(email.userId, userId),
			eq(email.type, type),
			eq(email.draft, 0),
			sql`EXISTS (SELECT 1 FROM account a WHERE a.account_id = ${email.accountId} AND a.is_del = ${isDel.NORMAL})`
		];
		if (accountId !== null) {
			conditions.push(eq(email.accountId, accountId));
		}
		return conditions;
	},

	// 目录列表：INBOX / Sent 两个聚合目录 + 每个邮箱自己的收发目录
	async mailboxes(c, userId) {
		const accounts = await orm(c)
			.select()
			.from(account)
			.where(and(eq(account.userId, userId), eq(account.isDel, isDel.NORMAL)))
			.orderBy(asc(account.sort), asc(account.accountId))
			.all();

		const list = [
			{ id: '0:all', name: 'INBOX', type: emailConst.type.RECEIVE, accountId: null },
			{ id: '1:all', name: 'Sent', type: emailConst.type.SEND, accountId: null }
		];

		for (const row of accounts) {
			list.push({
				id: `0:${row.accountId}`,
				name: `INBOX/${row.email}`,
				type: emailConst.type.RECEIVE,
				accountId: row.accountId,
				address: row.email
			});
			list.push({
				id: `1:${row.accountId}`,
				name: `Sent/${row.email}`,
				type: emailConst.type.SEND,
				accountId: row.accountId,
				address: row.email
			});
		}

		return list;
	},

	// SELECT 所需的 UID 状态。uidValidity 固定为 1：email_id 不复用，只有整库重建才会变。
	async uidState(c, userId, params) {
		const scope = this.parseMailbox(params.mailbox);
		const conditions = this.scopeConditions(userId, scope);

		const maxRow = await orm(c)
			.select({ maxUid: sql`COALESCE(MAX(${email.emailId}), 0)` })
			.from(email)
			.where(and(...conditions))
			.get();

		const totalRow = await orm(c)
			.select({ total: sql`COUNT(*)` })
			.from(email)
			.where(and(
				...conditions,
				eq(email.isDel, isDel.NORMAL),
				ne(email.status, emailConst.status.SAVING)
			))
			.get();

		return {
			uidValidity: 1,
			uidNext: Number(maxRow?.maxUid ?? 0) + 1,
			messages: Number(totalRow?.total ?? 0)
		};
	},

	// 增量取信：sinceUid 之后按 uid 升序，桥端一次拿到 flag/大小/信封
	async messages(c, userId, params) {
		const scope = this.parseMailbox(params.mailbox);
		const limit = Math.min(Math.max(Number(params.limit) || 100, 1), MAX_LIMIT);
		const sinceUid = Number(params.sinceUid) || 0;

		const conditions = [
			...this.scopeConditions(userId, scope),
			eq(email.isDel, isDel.NORMAL),
			ne(email.status, emailConst.status.SAVING)
		];
		if (sinceUid > 0) {
			conditions.push(gt(email.emailId, sinceUid));
		}

		const rows = await orm(c)
			.select({
				uid: email.emailId,
				size: email.rawSize,
				internalDate: email.createTime,
				subject: email.subject,
				fromName: email.name,
				fromAddress: email.sendEmail,
				toName: email.toName,
				toAddress: email.toEmail,
				recipient: email.recipient,
				cc: email.cc,
				messageId: email.messageId,
				unread: email.unread,
				answered: email.answered,
				starred: star.emailId
			})
			.from(email)
			.leftJoin(star, and(eq(star.emailId, email.emailId), eq(star.userId, userId)))
			.where(and(...conditions))
			.orderBy(asc(email.emailId))
			.limit(limit)
			.all();

		return rows.map((row) => ({
			uid: row.uid,
			size: row.size,
			internalDate: row.internalDate,
			subject: row.subject ?? '',
			from: { name: row.fromName ?? '', address: row.fromAddress ?? '' },
			to: parseAddressList(row.recipient, {
				name: row.toName ?? '',
				address: row.toAddress ?? ''
			}),
			cc: parseAddressList(row.cc),
			messageId: row.messageId ?? '',
			flags: {
				seen: row.unread === 1,
				answered: row.answered === 1,
				starred: row.starred !== null && row.starred !== undefined
			}
		}));
	},

	// 批量改 flag：只允许改本人的邮件（userId 参与 WHERE）
	async setFlags(c, userId, params) {
		const uids = Array.isArray(params.uids)
			? params.uids.map(Number).filter((uid) => Number.isInteger(uid) && uid > 0)
			: [];

		if (uids.length === 0) {
			return { updated: 0 };
		}

		const patch = {};
		if (typeof params.seen === 'boolean') {
			patch.unread = params.seen ? 1 : 0;
		}
		if (typeof params.answered === 'boolean') {
			patch.answered = params.answered ? 1 : 0;
		}
		if (Object.keys(patch).length === 0) {
			return { updated: 0 };
		}

		const res = await orm(c)
			.update(email)
			.set(patch)
			.where(and(eq(email.userId, userId), inArray(email.emailId, uids)))
			.run();

		return { updated: Number(res?.meta?.changes ?? 0) };
	}
};

export default bridgeService;
