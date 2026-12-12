// 构造入站邮件用的 EmailMessage 替身。
// Workers 的 email handler 只依赖：raw(ReadableStream) / to / from / setReject / forward。

export function buildRaw({
	from = 'alice@sender.test',
	to,
	subject = 'Hello',
	text = 'hello from test',
	messageId = `<${Date.now()}-${Math.random().toString(36).slice(2)}@sender.test>`
} = {}) {
	return [
		`From: ${from}`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Message-ID: ${messageId}`,
		'Date: Thu, 01 Jan 2026 00:00:00 +0000',
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=utf-8',
		'',
		text
	].join('\r\n');
}

export function fakeMessage({ to, from = 'alice@sender.test', raw } = {}) {
	const message = {
		to,
		from,
		headers: new Headers(),
		raw: new Response(raw ?? buildRaw({ to, from })).body,
		rejected: null,
		forwarded: [],
		setReject(reason) {
			message.rejected = reason;
		},
		async forward(address) {
			message.forwarded.push(address);
		}
	};
	return message;
}
