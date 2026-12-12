import app from '../hono/hono';
import result from '../model/result';
import userContext from '../security/user-context';
import bridgeService from '../service/bridge-service';
import bridgeAppendService from '../service/bridge-append-service';

// 协议桥（mail-relay）读取面：全部走普通登录态鉴权，只返回本人数据。
app.get('/bridge/mailboxes', async (c) => {
	const list = await bridgeService.mailboxes(c, userContext.getUserId(c));
	return c.json(result.ok(list));
});

app.get('/bridge/uidState', async (c) => {
	const state = await bridgeService.uidState(c, userContext.getUserId(c), c.req.query());
	return c.json(result.ok(state));
});

app.get('/bridge/messages', async (c) => {
	const list = await bridgeService.messages(c, userContext.getUserId(c), c.req.query());
	return c.json(result.ok(list));
});

// IMAP APPEND：原始 RFC822 → 落库（可带 \Draft 标记）
app.post('/bridge/append', async (c) => {
	const res = await bridgeAppendService.append(c, userContext.getUserId(c), await c.req.json());
	return c.json(result.ok(res));
});

app.put('/bridge/flags', async (c) => {
	const res = await bridgeService.setFlags(c, userContext.getUserId(c), await c.req.json());
	return c.json(result.ok(res));
});
