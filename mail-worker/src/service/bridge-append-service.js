import PostalMime from 'postal-mime';
import { and, eq } from 'drizzle-orm';
import orm from '../entity/orm';
import account from '../entity/account';
import emailService from './email-service';
import attService from './att-service';
import settingService from './setting-service';
import fileUtils from '../utils/file-utils';
import constant from '../const/constant';
import BizError from '../error/biz-error';
import { emailConst, isDel } from '../const/entity-const';
import { t } from '../i18n/i18n';

// IMAP APPEND：把客户端上送的原始 RFC822 落库。
// 复用入站链路（emailService.receive → imgReplace → attService.addAtt），保证与收信同构。
const MAX_APPEND_BYTES = 25 * 1024 * 1024;
// base64 体积上限，留 8 字节给 padding 与换行
const MAX_BASE64_LENGTH = Math.ceil(MAX_APPEND_BYTES / 3) * 4 + 8;
const CREATE_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

const bridgeAppendService = {

	async append(c, userId, params) {
		const accountId = Number(params.accountId);
		if (!Number.isInteger(accountId) || accountId <= 0) {
			throw new BizError(t('emptyAccountId'), 400);
		}

		const accountRow = await orm(c)
			.select()
			.from(account)
			.where(and(
				eq(account.accountId, accountId),
				eq(account.userId, userId),
				eq(account.isDel, isDel.NORMAL)
			))
			.get();

		if (!accountRow) {
			throw new BizError(t('noUserAccount'), 400);
		}

		const raw = typeof params.raw === 'string' ? params.raw.trim() : '';
		if (!raw) {
			throw new BizError(t('bridgeBadAppend'), 400);
		}
		if (raw.length > MAX_BASE64_LENGTH) {
			throw new BizError(t('bridgeAppendTooLarge'), 413);
		}

		let bytes;
		try {
			bytes = fileUtils.base64ToUint8Array(raw);
		} catch {
			throw new BizError(t('bridgeBadAppend'), 400);
		}

		if (bytes.length === 0) {
			throw new BizError(t('bridgeBadAppend'), 400);
		}
		if (bytes.length > MAX_APPEND_BYTES) {
			throw new BizError(t('bridgeAppendTooLarge'), 413);
		}

		let parsed;
		try {
			parsed = await PostalMime.parse(
				bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
			);
		} catch {
			throw new BizError(t('bridgeBadAppend'), 400);
		}

		// 附件与内嵌图：与 inbound 相同的 key 规则（attachments/<sha256 前 16 字节><ext>）
		const attachments = [];
		const cidAttachments = [];

		for (const item of parsed.attachments ?? []) {
			const attachment = { ...item };
			attachment.key = constant.ATTACHMENT_PREFIX + await fileUtils.getBuffHash(item.content)
				+ fileUtils.getExtFileName(item.filename || '');
			attachment.size = item.content.length ?? item.content.byteLength;
			attachments.push(attachment);
			if (item.contentId) {
				cidAttachments.push(attachment);
			}
		}

		const flags = params.flags ?? {};
		const toList = parsed.to ?? [];

		const emailParams = {
			sendEmail: parsed.from?.address || '',
			name: parsed.from?.name || '',
			senderEmail: '',
			accountId,
			userId,
			subject: parsed.subject || '',
			code: '',
			text: parsed.text || '',
			content: parsed.html || '',
			cc: JSON.stringify(parsed.cc ?? []),
			bcc: JSON.stringify(parsed.bcc ?? []),
			recipient: JSON.stringify(toList),
			toEmail: toList[0]?.address || accountRow.email,
			toName: toList[0]?.name || '',
			inReplyTo: parsed.inReplyTo || '',
			relation: parsed.references || '',
			messageId: parsed.messageId || '',
			type: emailConst.type.SEND,
			status: emailConst.status.SENT,
			unread: flags.seen ? 1 : 0,
			answered: flags.answered ? 1 : 0,
			draft: flags.draft ? 1 : 0,
			rawSize: bytes.length,
			isDel: isDel.NORMAL
		};

		if (typeof params.internalDate === 'string' && CREATE_TIME_RE.test(params.internalDate)) {
			emailParams.createTime = params.internalDate;
		}

		const { r2Domain } = await settingService.query(c);
		let emailRow = await emailService.receive(c, emailParams, cidAttachments, r2Domain);

		if (attachments.length > 0) {
			for (const attachment of attachments) {
				attachment.emailId = emailRow.emailId;
				attachment.userId = userId;
				attachment.accountId = accountId;
			}
			try {
				await attService.addAtt(c, attachments);
			} catch (e) {
				console.error(e);
			}
		}

		return {
			uid: emailRow.emailId,
			draft: emailRow.draft,
			size: emailRow.rawSize,
			attachments: attachments.length
		};
	}
};

export default bridgeAppendService;
