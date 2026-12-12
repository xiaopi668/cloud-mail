# BRIDGE.md — SMTP / IMAP / POP3 接入

配套实现：`~/Documents/deepseek-harness/default-workspace/mail-relay/`（`relay.py` / `imap.py` / `pop3.py` + compose）。

---

## 0. 结论

**能加，而且协议侧已经写好了。** 但有一条硬约束：

> Cloudflare Workers 只接收 HTTP 请求和 Email Routing 投递，**不能监听 587/993/995 这类入站 TCP**。
> 所以 SMTP/IMAP/POP3 服务端必须跑在有公网 TCP 的机器上，Worker 侧只负责提供 HTTP 后端。

`mail-relay` 的形态正好就是这个"协议桥"：客户端说 SMTP/IMAP，桥翻译成 CloudMail 的 HTTP API。
本次在 fork 侧补齐了 **IMAP 语义需要的专用接口**，桥不再需要用 `email/list` 拼 5~6 次请求。

```
邮件客户端 ──SMTP 587/465──┐
           ──IMAP 993──────┤ mail-relay（VM，docker compose）
           ──POP3 995──────┘        │ HTTPS + WSS
                                      ▼
                        CloudMail Worker（本仓库）
                  /api/login  /api/bridge/*  /api/email/*  /realtime
                                      │
                     D1 · KV · R2 · DO(MailHub) · Resend / CF Email
入站：MX → Cloudflare Email Routing → Worker email() → D1
```

DNS：`smtp` / `imap` / `pop` 三条记录**灰云直连**（Cloudflare 代理不转发这些端口）；证书 SAN 要覆盖三个子域（compose 里已按 `xiaopi-combined` 引用）。

---

## 1. 为什么 UID 可以直接用 `email_id`

IMAP 要求 UID 在一个 `uidValidity` 周期内**单调递增且不复用**。

`email.email_id` 是 `INTEGER PRIMARY KEY AUTOINCREMENT`，SQLite 的 AUTOINCREMENT 语义保证"只增不复用"（即使删掉最大行，下一个 id 仍更大）。
所以：**`email_id` 天然就是合格的 IMAP UID**，不需要额外的 uid 映射表。

- `uidValidity = 1`（整库重建才会变，届时手动 bump）
- `uidNext = MAX(email_id) + 1`（按 mailbox 范围算）

---

## 2. fork 侧新增（已实现并有测试）

### 2.1 表结构（`init/init.js` 的 `v3_7DB`，幂等）

| 列 | 用途 |
|---|---|
| `email.raw_size` | 精确 `RFC822.SIZE`，入站时由 `message.rawSize` 或原始字节数写入；取代桥端的 `estimate_size()` 估算 |
| `email.answered` | `\Answered` 持久化（原先"接受但忽略"） |
| `email.draft` | `APPEND \Draft` 落库标记；草稿不进 `INBOX` / `Sent` 列表 |

### 2.2 接口（全部走普通登录态，只返回本人数据）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/bridge/mailboxes` | 目录列表。`INBOX`(=`0:all`)、`Sent`(=`1:all`)，外加每个邮箱的 `INBOX/<address>`、`Sent/<address>` |
| GET | `/api/bridge/uidState?mailbox=` | `{ uidValidity, uidNext, messages }`，SELECT 用 |
| GET | `/api/bridge/messages?mailbox=&sinceUid=&limit=` | 按 uid **升序**增量取信，一次拿到 size / flags / 信封。`limit` 上限 200 |
| POST | `/api/bridge/append` | IMAP `APPEND`：上送 base64 原始 RFC822 → 解析、落库、写附件，返回 `{ uid, draft, size, attachments }` |
| PUT | `/api/bridge/flags` | 批量置 `\Seen` / `\Answered`；`WHERE user_id` 兜底越权 |

**mailbox 语法**：`"<type>:<accountId|all>"`，`type` 0=收件 1=发件。
例：`0:all` = 全部收件、`1:all` = 全部发件、`0:7` = accountId 7 的收件箱。
非法值返回 `code=400`（`bridgeBadMailbox`）。

**`INBOX` 的确切范围**（`0:all`）：

| 目录 | id | 命中条件 |
|---|---|---|
| `INBOX` | `0:all` | `user_id = 本人` ∧ `type = 0` ∧ `draft = 0` ∧ `is_del = 0` ∧ `status ≠ 6(SAVING)` ∧ **所属 account 未注销** |
| `Sent` | `1:all` | 同上，`type = 1` |
| `INBOX/<address>` | `0:<accountId>` | 在上述条件上再加 `account_id = <id>` |

**不进 INBOX 的**：无人收件（`user_id = 0`，落在「全部邮件」而不是某人的收件箱）、收信中的半成品（`status = 6`）、已软删（`is_del = 1`）、APPEND 出的草稿（`draft = 1`）、已注销邮箱的存量邮件、别人的邮件。

`uidNext` 取该范围内 `MAX(email_id) + 1`（**包含**已软删的行，保证 UID 不复用），`messages` 只数可见行。

> relay 现状不同：`imap.py` 的 `INBOX` 绑定到登录时的**单个** `account_id`（`DEFAULT_MB` 或登录邮箱），其余地址是并列文件夹。
> 想要「一个 INBOX 收全部地址」，桥侧应改用 `0:all` 并把 `INBOX/<address>` 保留为子目录。

### 2.3 响应示例

```bash
TOKEN=$(curl -s https://mail.xiaopi.ink/api/login -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"***"}' | jq -r .data.token)
# 注意：Authorization 放裸 JWT，不要加 "Bearer "

curl -s -H "Authorization: $TOKEN" 'https://mail.xiaopi.ink/api/bridge/messages?mailbox=0:all&sinceUid=0&limit=2' | jq
```

```json
{
  "code": 200,
  "data": [
    {
      "uid": 42,
      "size": 20481,
      "internalDate": "2026-12-12 09:00:20",
      "subject": "Your code is 123456",
      "from": { "name": "Alice", "address": "alice@sender.test" },
      "to": [{ "name": "admin", "address": "admin@example.com" }],
      "cc": [],
      "messageId": "<abc@sender.test>",
      "flags": { "seen": false, "answered": false, "starred": false }
    }
  ]
}
```

`flags.seen = (unread === 1)`；`flags.starred` 来自 `star` 表 join，**只读**（写仍走 `POST /api/star/add`、`DELETE /api/star/cancel`）。

### 2.4 APPEND（草稿 / 已发送落库）

```bash
# 把一封 .eml 上送给 IMAP APPEND（base64 编码）
python3 -c "import base64,json;print(json.dumps({'accountId':1,'raw':base64.b64encode(open('/tmp/mail.eml','rb').read()).decode(),'flags':{'seen':False,'draft':True}}))" > /tmp/append.json
curl -s -H "Authorization: $TOKEN" -H 'Content-Type: application/json' \
  --data @/tmp/append.json https://mail.xiaopi.ink/api/bridge/append | jq
```

要点：

- 复用入站链路（`emailService.receive` → `imgReplace` → `attService.addAtt`），附件 key 规则与收信一致（`attachments/<sha256 前 16 字节><ext>`），内嵌图被改写成 `{{domain}}attachments/...` 并标为 `EMBED`。
- `flags.draft=true` → `email.draft=1`，该行**不出现在** `INBOX` / `Sent`，也不计入 `uidState.messages`。
- 上限 25 MB（`bridgeAppendTooLarge` / code 413）；`accountId` 必须属于当前用户，否则 `noUserAccount`。
- `internalDate` 可选，格式 `YYYY-MM-DD HH:mm:ss`。

### 2.5 应用专用密码（IMAP/SMTP 不该用网页密码）

网页登录一旦开启 `loginVerify` / Turnstile，协议桥的 `POST /api/login` 会被拦。
应用专用密码是专门给协议桥和第三方客户端用的可撤销凭据：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/my/appPassword` | body `{name}` → 返回 `{id, name, password}`，20 位随机明文**只出现这一次** |
| GET | `/api/my/appPassword` | 列表 `{id, name, lastTime, createTime}`，永不返回 hash/salt |
| DELETE | `/api/my/appPassword/:id` | 只删自己的；不存在与不属于自己返回同一个错误（防探测） |

登录换一个字段即可，**不触发 Turnstile**，其余身份校验（`isDel` / `isBan`）与应用会话完全一致：

```bash
curl -s https://mail.xiaopi.ink/api/login -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","appPassword":"<创建时返回的 20 位>"}' | jq -r .data.token
```

存储：`app_password` 表，`salt` + `SHA-256(salt + password)`（与 `user.password` 同算法）；每人上限 20 条；每次使用刷新 `last_time`。
桥侧只需把 `CM_PASSWORD` 换成应用密码，`relay.py` / `imap.py` / `pop3.py` 的 `api_login` 改传 `appPassword` 字段：

```python
def api_login(email, password):
    # 应用专用密码走独立字段，服务端不会触发 Turnstile / loginVerify
    return _request("/api/login", {"email": email, "appPassword": password})
```

残余风险（已记录，未处理）：`appPassword` 分支不做验证码/频控，靠 20 位随机密码的熵兜底；如果需要更强约束，可在该分支前加按 IP 的 `verify_record` 计数。


---

## 3. relay 侧建议改的 4 处

> 这些改动落在 `mail-relay/`，不在本仓库内，按需应用。

### 3.1 `imap.py`：`api_page` → `api_messages`

```python
# 替换 api_page()
def api_messages(token, mailbox, since_uid=0, limit=200):
    q = {"mailbox": mailbox, "sinceUid": since_uid, "limit": limit}
    return _request("/api/bridge/messages?" + urllib.parse.urlencode(q),
                    token=token, method="GET") or []

def api_uid_state(token, mailbox):
    q = {"mailbox": mailbox}
    return _request("/api/bridge/uidState?" + urllib.parse.urlencode(q),
                    token=token, method="GET") or {}
```

收益：SELECT 从"每 50 封一次分页请求，1000 封 = 20 次"变成"1 次 200 条上限 + 增量"，而且拿到的是**升序 uid**，不用再自己排序。

### 3.2 flag 批量写

```python
def api_set_flags(token, uids, seen=None, answered=None):
    body = {"uids": list(uids)}
    if seen is not None:
        body["seen"] = bool(seen)
    if answered is not None:
        body["answered"] = bool(answered)
    return _request("/api/bridge/flags", body, token=token, method="PUT")
```

替代现在的 `api_mark_read(token, ids)` 逐封路径；`\Answered` 从此可以真正持久化（原 README 里的"接受但忽略"可以删掉）。

### 3.3 RFC822.SIZE

`estimate_size()` 直接换成 `msg["size"]`：

```python
def size_of(self, msg):
    return int(msg.get("size") or 0) or estimate_size(msg)   # 存量邮件 raw_size=0 时仍回退估算
```

### 3.4 认证方式换成应用专用密码

`relay.py` / `imap.py` / `pop3.py` 里把 `api_login(email, password)` 的 `password` 换成应用密码，请求体字段从 `password` 改成 `appPassword`（见 §2.5）。这样网页端开启 Turnstile 也不会把客户端锁在门外。

### 3.5 IDLE：轮询 → WebSocket 推送

fork 侧的 `/realtime` 已经是 Durable Object 的 Hibernation WebSocket，入站邮件落库后会推：

```json
{ "type": "new_message", "emailId": 4312, "accountId": 7, "userId": 1 }
```

`imap.py` 本来就是 asyncio，直接把 `IMAP_IDLE_POLL=20` 的轮询换成订阅即可：

```python
async def idle_watch(token, on_new):
    url = API.replace("https://", "wss://").replace("http://", "ws://") + "/realtime?token=" + token
    async with websockets.connect(url, ping_interval=20) as ws:
        async for raw in ws:
            evt = json.loads(raw)
            if evt.get("type") == "new_message":
                await on_new(evt)          # on_new 里发 "* N EXISTS" / "* N RECENT"
```

要点：
- 握手鉴权用 `?token=<裸 JWT>`（也可以用 `Authorization` 头）。
- 桥不是浏览器，**不带 `Origin`**，`hasValidWsOrigin` 会放行；一旦带了必须是同 host。
- 拉新邮件仍走 `/api/bridge/messages?sinceUid=<lastUid>`，WS 只负责"什么时候该拉"。
- 断线要退避重连，重连后先跑一次 `sinceUid` 补齐。

---

## 4. 还没覆盖的（按优先级）

| 优先级 | 缺口 | 说明 |
|---|---|---|
| P1 | **`\Deleted` / EXPUNGE 不可持久化** | CloudMail 的删除是即时软删（`is_del=1`），没有"标记删除但仍可见"的中间态。要么加 `expunged` 列，要么桥端只在 EXPUNGE 时调 `DELETE`（现状） |
| P2 | 草稿在网页端不可见 | `draft=1` 目前只对 IMAP 可见，网页端没有草稿箱 API |
| P3 | 草稿的 `\Deleted` 清理 | APPEND 出来的草稿被客户端丢弃后不会自动清理，需要按 `draft=1 AND create_time < ?` 加清理任务 |
| P2 | 自定义文件夹 / 标签 | 没有对应模型；可以先用 `account` 维度兜住 |
| P3 | 发件箱的 `raw_size` | 现在只有入站写了 `raw_size`，站内/SMTP 发出的邮件仍是 0，靠桥端回退估算 |

---

## 5. 上线验收清单

1. `pnpm --prefix mail-worker test` 全绿（含 `test/bridge.spec.js` 7 条）。
2. DNS：`smtp` / `imap` / `pop` 灰云 A 记录指向 relay 主机；`mail` 仍是橙云。
3. 证书：SAN 含三个子域，`docker compose` 挂载路径与 `TLS_CERT`/`TLS_KEY` 一致。
4. 端口：587/465/993/995 在主机安全组与 relay 防火墙都放开；25 不需要（入站走 Email Routing）。
5. 用真实客户端连一遍（Thunderbird / Apple Mail / 手机自带）：
   - 登录 → `LIST` 应看到 `INBOX`、`Sent`、`INBOX/<address>`
   - 收一封新邮件 → IDLE 应立即看到 `* EXISTS`
   - 标记已读 → 网页端刷新同步；加星 → 网页端同步
6. 回归：网页端发信、收信、附件下载不受影响（`bridge` 只是新增路由与三列）。
7. `APPEND` 打通：客户端「存草稿」→ 库里 `draft=1`；「保存到已发送」→ 出现在 `Sent`，网页端发件箱也能看到。
