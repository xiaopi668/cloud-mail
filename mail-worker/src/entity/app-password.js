import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// 应用专用密码：给 SMTP / IMAP / POP3 协议桥（mail-relay）和第三方客户端用。
// 只存 salt + hash（与 user.password 同算法），明文仅在创建时返回一次。
export const appPassword = sqliteTable('app_password', {
	appPasswordId: integer('app_password_id').primaryKey({ autoIncrement: true }),
	userId: integer('user_id').notNull(),
	name: text('name').notNull().default(''),
	salt: text('salt').notNull(),
	hash: text('hash').notNull(),
	lastTime: text('last_time'),
	createTime: text('create_time').default(sql`CURRENT_TIMESTAMP`).notNull()
});

export default appPassword;
