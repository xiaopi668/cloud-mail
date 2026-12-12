import app from '../hono/hono';
import loginService from '../service/login-service';
import appPasswordService from '../service/app-password-service';
import result from '../model/result';
import userContext from '../security/user-context';

app.post('/login', async (c) => {
	const params = await c.req.json();

	// 带 appPassword 就只走应用专用密码分支：不会因为同时带了 password 而回到普通密码流程，
	// 也不会跳过 isDel / isBan / 密码校验中的任何一步。
	const token = params.appPassword
		? await appPasswordService.loginWithAppPassword(c, params)
		: await loginService.login(c, params);

	return c.json(result.ok({ token: token }));
});

app.post('/register', async (c) => {
	const jwt = await loginService.register(c, await c.req.json());
	return c.json(result.ok(jwt));
});

app.delete('/logout', async (c) => {
	await loginService.logout(c, userContext.getUserId(c));
	return c.json(result.ok());
});
