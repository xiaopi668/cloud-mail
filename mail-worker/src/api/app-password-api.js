import app from '../hono/hono';
import result from '../model/result';
import userContext from '../security/user-context';
import appPasswordService from '../service/app-password-service';

// 应用专用密码：需要登录态（security.js 全局中间件），只能操作自己的数据。
app.post('/my/appPassword', async (c) => {
	const data = await appPasswordService.add(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok(data));
});

app.get('/my/appPassword', async (c) => {
	const list = await appPasswordService.list(c, userContext.getUserId(c));
	return c.json(result.ok(list));
});

app.delete('/my/appPassword/:id', async (c) => {
	await appPasswordService.delete(c, c.req.param('id'), userContext.getUserId(c));
	return c.json(result.ok());
});
