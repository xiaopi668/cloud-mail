import BizError from '../error/biz-error';
import orm from '../entity/orm';
import { appPassword } from '../entity/app-password';
import { and, desc, eq } from 'drizzle-orm';
import cryptoUtils from '../utils/crypto-utils';
import userService from './user-service';
import loginService from './login-service';
import { isDel, userConst } from '../const/entity-const';
import dayjs from 'dayjs';
import { t } from '../i18n/i18n.js';

// 应用专用密码：给 SMTP / IMAP / POP3 协议桥与第三方客户端用的「可撤销密码」。
// 只保存 salt + hash，明文仅创建响应返回一次；列表永远不返回 salt/hash/明文。
const MAX_APP_PASSWORD = 20;
const PWD_LENGTH = 20;

const appPasswordService = {

	async add(c, params, userId) {

		const name = String(params?.name ?? '').trim();

		if (!name) {
			throw new BizError(t('appPasswordNameEmpty'), 400);
		}

		// 每人上限 20 条：先数再插，行数最多 20 条，成本可以忽略。
		const rows = await orm(c)
			.select({ appPasswordId: appPassword.appPasswordId })
			.from(appPassword)
			.where(eq(appPassword.userId, userId))
			.all();

		if (rows.length >= MAX_APP_PASSWORD) {
			throw new BizError(t('appPasswordLimit'), 400);
		}

		const password = cryptoUtils.genRandomPwd(PWD_LENGTH);
		const { salt, hash } = await cryptoUtils.hashPassword(password);

		const row = await orm(c)
			.insert(appPassword)
			.values({ userId, name, salt, hash, createTime: dayjs().format('YYYY-MM-DD HH:mm:ss') })
			.returning({ appPasswordId: appPassword.appPasswordId })
			.get();

		// 明文只在这里出现一次，之后任何接口都不再返回。
		return { id: row.appPasswordId, name, password };
	},

	async list(c, userId) {

		const rows = await orm(c)
			.select({
				id: appPassword.appPasswordId,
				name: appPassword.name,
				lastTime: appPassword.lastTime,
				createTime: appPassword.createTime
			})
			.from(appPassword)
			.where(eq(appPassword.userId, userId))
			.orderBy(desc(appPassword.appPasswordId))
			.all();

		// select 里显式列出字段，salt/hash 不会被带出去。
		return rows.map(row => ({
			id: row.id,
			name: row.name,
			lastTime: row.lastTime,
			createTime: row.createTime
		}));
	},

	async delete(c, id, userId) {

		const appPasswordId = Number(id);

		if (!Number.isInteger(appPasswordId) || appPasswordId <= 0) {
			throw new BizError(t('appPasswordNotExist'), 400);
		}

		const row = await orm(c)
			.select({ appPasswordId: appPassword.appPasswordId })
			.from(appPassword)
			.where(and(
				eq(appPassword.appPasswordId, appPasswordId),
				eq(appPassword.userId, userId)))
			.get();

		// 不存在与不属于自己一律同一个错误，避免探测他人 id。
		if (!row) {
			throw new BizError(t('appPasswordNotExist'), 400);
		}

		await orm(c)
			.delete(appPassword)
			.where(and(
				eq(appPassword.appPasswordId, appPasswordId),
				eq(appPassword.userId, userId)))
			.run();
	},

	// 无登录态入口：{ email, appPassword } 换会话。身份校验与普通登录一致，只是把密码换成了应用专用密码。
	async loginWithAppPassword(c, params) {

		const { email, appPassword: input } = params ?? {};

		if (typeof input !== 'string' || input === '') {
			throw new BizError(t('appPasswordWrong'), 401);
		}

		const userRow = await userService.selectByEmailIncludeDel(c, email);

		if (!userRow) {
			throw new BizError(t('notExistUser'));
		}

		if (userRow.isDel === isDel.DELETE) {
			throw new BizError(t('isDelUser'));
		}

		if (userRow.status === userConst.status.BAN) {
			throw new BizError(t('isBanUser'));
		}

		const rows = await orm(c)
			.select()
			.from(appPassword)
			.where(eq(appPassword.userId, userRow.userId))
			.all();

		let matched = null;

		for (const row of rows) {
			if (await cryptoUtils.verifyPassword(input, row.salt, row.hash)) {
				matched = row;
				break;
			}
		}

		if (!matched) {
			throw new BizError(t('appPasswordWrong'), 401);
		}

		await orm(c)
			.update(appPassword)
			.set({ lastTime: dayjs().format('YYYY-MM-DD HH:mm:ss') })
			.where(eq(appPassword.appPasswordId, matched.appPasswordId))
			.run();

		// 会话必须与普通登录完全一致：复用 loginService.issueSession，不另抄一份。
		return loginService.issueSession(c, userRow);
	}
};

export default appPasswordService;
