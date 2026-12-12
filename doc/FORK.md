# FORK.md — xiaopi-mail 分叉运维手册

本文件是本仓库相对上游的**唯一事实来源**：定位、同步流程、测试门槛、扩展方法、已知坑、变更清单。
改上游代码前先读 §4；加功能前先读 §3。

---

## 0. 这个仓库是什么

| 项 | 值 |
|---|---|
| 上游 | [maillab/cloud-mail](https://github.com/maillab/cloud-mail)（MIT，Copyright (c) 2025 aslost） |
| 分叉起点 | `20662c5` = 上游 `main` 头（2026-12-10），偏移 0 |
| 已发布版本 | 上游 tag `v3.6.1`；上游 main 头比它多 5 个未发版提交（含自动建库） |
| 部署形态 | 单个 Cloudflare Worker + D1 + KV + R2 + DO + Workers AI + Email Routing |

分叉原则：**保持"薄层"**。上游代码尽量不改，能通过配置/包装解决的就不动源码；每处源码改动必须登记到 §5。

---

## 1. 上游同步 SOP

只做一次：

```bash
git remote add upstream https://github.com/maillab/cloud-mail.git
```

每次同步：

```bash
git fetch upstream --tags
pnpm --prefix mail-worker install           # 依赖可能变
pnpm --prefix mail-worker test              # ① 同步前：确认自己这侧是绿的
git merge --ff-only upstream/main           # ② 偏移为 0 时优先 ff，历史干净
#    已有自己的提交时改用：git rebase upstream/main
pnpm --prefix mail-worker test              # ③ 同步后：必须再跑一遍
```

### 1.1 本地配置不入库（`mail-worker/wrangler.toml`）

`wrangler.toml` 里要填自己的 D1 `database_id`、KV `id`（以及可选的 R2 bucket）。
本仓库是 **public fork**，这些值只留在本地，**不进 git**，仓库里永远是空占位符。

用 `skip-worktree` 锁住（让 git 当这个文件没被改过，工作副本保留你的真值）：

```bash
git update-index --skip-worktree mail-worker/wrangler.toml     # 开启
git ls-files -v mail-worker/wrangler.toml                      # 前缀 S 表示生效
git update-index --no-skip-worktree mail-worker/wrangler.toml  # 关闭
```

上游动了这个文件时的正确流程（否则 merge 会报 “local changes would be overwritten”）：

```bash
git update-index --no-skip-worktree mail-worker/wrangler.toml
cp mail-worker/wrangler.toml /tmp/wrangler.local.toml     # 备份真值
git checkout -- mail-worker/wrangler.toml                 # 回占位符
git merge --ff-only upstream/main
cp /tmp/wrangler.local.toml mail-worker/wrangler.toml     # 填回（注意上游新增的 binding）
git update-index --skip-worktree mail-worker/wrangler.toml
```

注意：`git stash` 对 skip-worktree 文件不生效，别指望 stash 能保住配置。

**绝对不进库的清单**（只放 Secrets / dashboard Vars）：Cloudflare API Token、`jwt_secret`、Resend token、S3 凭据、TG bot token、OAuth client secret、Admin 初始密码、任何私钥。
资源 ID（D1 `database_id`、KV `id`）不是凭据——单有它调不动 API——但 public 仓库里的会被扫描器收集，所以同样只留本地。

部署两条路都不需要把真值写进 git：

- 本地：`cd mail-worker && pnpm deploy`（读你本地那份 `wrangler.toml`）
- CI：`.github/workflows/deploy-cloudflare.yml` 用 `D1_DATABASE_ID` / `KV_NAMESPACE_ID` / `JWT_SECRET` 等 secrets，通过 sed 注入 `wrangler-action.toml`

规则：

- **部署锁 tag，不跟 main 头**。`git checkout v3.6.1` 后再 `pnpm --prefix mail-worker deploy`，除非明确要未发版特性。
- 上游有安全修复史（DOMPurify XSS、附件 XSS、权限漏洞、TG Mini App XSS），**不要长期不合并**。
- 合并后若 `init/init.js` 的迁移段有增删，必须跑 `test/init.spec.js`（幂等性）。

---

## 2. 测试与验证（二开的门槛）

```bash
pnpm --prefix mail-worker test        # vitest run
pnpm --prefix mail-worker test:watch  # 开发时
```

- 运行环境：`@cloudflare/vitest-plugin` + Miniflare，真实跑 D1 / KV / Durable Object，**不连任何真实 Cloudflare 资源**。
- 测试配置：`mail-worker/wrangler.test.toml`（本地占位 ID）+ `vitest.config.mjs`（`remoteBindings: false`）。
  - 该文件必须是 `.mjs`：`package.json` 没有 `"type": "module"`，`.js` 配置会被 CJS 加载，ESM-only 的插件包直接报错。
  - `wrangler.test.toml` 里没有 `[ai]` 绑定：AI 是远端资源，本地会强制要求 `CLOUDFLARE_API_TOKEN`。
  - 也没有 `[assets]`：测试只打 `/api/*` 与 `/proxy`，不需要前端产物。
- 当前覆盖（7 个 spec / 43 用例）：

| 文件 | 锁定的契约 |
|---|---|
| `test/auth.spec.js` | 无 token / 伪 token → `body.code=401`；公开配置免鉴权；`/public/*` 需 public token；登录后 token 可用；**Authorization 是裸 JWT，带 `Bearer ` 前缀会被拒** |
| `test/inbound-email.spec.js` | 投递落库为 `type=0/status=0/unread=0`；未知收件人拒收；`receive` 总开关；主题黑名单；附件/纯文本解析 |
| `test/proxy.spec.js` | `/proxy` 不能当开放代理：缺 `emailId` → 403、`emailId` 非数字 → 403、URL 不在邮件正文 → 403、命中 → 放行（下游不可达 502）、IP 字面量 → 400 |
| `test/init.spec.js` | 首跑建出 12 张表；**三次重复初始化不报错、不重复写基础数据**；管理员绑定默认角色 |
| `test/bridge.spec.js` | 协议桥接口：目录列表、`uidNext`/计数、`sinceUid` 增量 + 升序、精确 `size`、`\Seen`/`\Answered` 批量写且**改不到他人的邮件**、非法 mailbox 400、未登录 401 |
| `test/bridge-append.spec.js` | IMAP APPEND：纯文本落库与精确 size、flags 持久化、`\Draft` 不进 Sent、附件 key/类型、内嵌图改写为 `{{domain}}` + EMBED、他人 accountId 拒绝、空/非法 base64 拒绝、未登录 401 |
| `test/app-password.spec.js` | 应用专用密码：创建返回 20 位明文且列表不含 hash/salt、名称空校验、上限 20、`{email, appPassword}` 登录并刷新 `last_time`、错误密码 401、同时带 password 无捷径、删除后失效、越权删除 400、普通密码登录回归 |

本机/沙箱环境注意：

- pnpm 12 把 store 操作锁放在 `$XDG_RUNTIME_DIR`（默认 `/run/user/<uid>/pnpm-store-operation-locks-*`），只允许写 workspace 的环境下会报 `ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`。装依赖要用：

  ```bash
  cd mail-worker
  mkdir -p .run .home
  HOME=$PWD/.home XDG_RUNTIME_DIR=$PWD/.run \
    pnpm install --frozen-lockfile --store-dir "$PWD/.pnpm-store"
  ```

- 依赖装好后可以**完全绕开 pnpm** 跑测试，`node_modules` 自带全部依赖，`.pnpm-store` 可直接删：

  ```bash
  ./node_modules/.bin/vitest run
  ```

- 前端产物验证：`pnpm --prefix mail-vue run build`，输出到 `mail-worker/dist`（已被 `.gitignore` 覆盖），是 `wrangler.toml` 里 `[assets] directory` 指向的位置。

注意事项：

- 存储**不是**每个用例独立隔离（同一 spec 文件内共享）。用例必须自带复位：
  `DELETE FROM email` + `UPDATE setting SET ...` + `env.kv.delete('setting:')`。
- 改了 `security.js` / `email/email.js` / `init/init.js` / `proxy-service.js`，必须补对应用例，否则等于没测。
- 新增功能的标准节奏：**先写一条会失败的用例 → 再实现 → 用例变绿**。

---

## 3. 二开扩展四步法

以"新增一个配置项 `att_max_size`（附件大小上限）"为例，四步缺一不可。

### Step 1 — entity 加列

`src/entity/setting.js`：

```js
attMaxSize: integer('att_max_size').default(0).notNull(),
```

### Step 2 — 写一个版本化迁移（必须幂等）

`src/init/init.js`，新增 `v3_7DB` 并在 `init()` 里按顺序调用：

```js
async v3_7DB(c) {
    // 重复执行时 SQLite 会报 duplicate column，靠 try/catch 吃掉
    try {
        await c.env.db.prepare(
            `ALTER TABLE setting ADD COLUMN att_max_size INTEGER NOT NULL DEFAULT 0`
        ).run();
    } catch (e) {
        console.warn(`sql skip:${e.message}`);
    }
},
```

**硬规则**：只追加，不改历史迁移函数；`CREATE TABLE IF NOT EXISTS`、`ALTER TABLE ... try/catch`、`CREATE INDEX IF NOT EXISTS` 三种写法保持原样风格。
跑 `test/init.spec.js` 验证幂等。

### Step 3 — 双份 i18n 同步

- 后端：`src/i18n/zh.js` / `src/i18n/en.js`（约 109 键）
- 前端：`src/i18n/zh.js` / `src/i18n/en.js`（约 394 键）

漏一份就会出现"中文环境里冒英文键名"。

### Step 4 — API + 权限 + 前端

1. 后端路由放 `src/api/*.js`，业务放 `src/service/*.js`。
2. 新接口如果是管理端能力，**两处都要登记**：
   - `src/security/security.js` 的 `requirePerms`（路径前缀）
   - 同文件的 `premKey`（权限键 → 路径列表）
   只登记 `premKey` 不登记 `requirePerms` = 该接口对任何登录用户开放。
3. 前端：`src/request/*.js` 加接口、页面加表单项、`settingStore` 同步。
4. 若配置项参与"设置缓存"，**改 `constant.SETTING_VERSION`**（当前 300），否则 KV 里的旧设置会一直生效，表现为"改了不生效"。
5. 补测试 → `pnpm test` 全绿再提交。

---

## 4. 必须知道的契约（踩过的坑）

1. **错误响应是 HTTP 200 + `body.code`**。`src/hono/hono.js` 的 `onError` 只写 body，不设状态码（`c.json(result.fail(...), err.code)` 的第二参实际未生效）。前端 axios 按 `data.code` 分支。
   → 任何"看 HTTP 状态码"的客户端/监控/CLI 都会误判。统一状态码是跨前后端改动，登记在 §7。
2. **`Authorization` 放裸 JWT**，不加 `Bearer `。加前缀会被 `token.split('.')` 当成非法 token。
3. **`setting` 是单行 70 字段的巨型配置表**，写入后必须 `settingService.refresh` 或 bump `SETTING_VERSION` 才会生效。
4. **超管身份 = `env.admin` 邮箱字符串比对**（`security.js`）。改这个变量等于换超管；角色表里的 `admin` 名字与超管权限无关。
5. **权限是按路径前缀匹配的静态表**（`requirePerms` / `premKey`）。新增路径必须同时进两张表。
6. **数据库没有 migration 框架**，全靠 `init/init.js` 里逐版本的 try/catch 幂等语句；初始化会在第一次请求时自动触发（`settingService.query` → `dbInit.init`）。
7. **`/oss/*`、`/static/*`、`/attachments/*` 无鉴权直出**，安全性依赖 key 不可猜（`attachments/<sha256>.<ext>`）。附件链接一外泄即公开。
8. **Workers AI 绑定是远端资源**，本地/测试环境不可用；`aiCode` 默认关闭，链路不依赖它。
9. **cron 声明是 `0 * * * *`，但 `index.js` 里有一个 `c.cron === '*/30 * * * *'` 的分支**，属于死代码。

---

## 5. 变更清单（本仓库独有，非上游）

| 文件 | 类型 | 原因 |
|---|---|---|
| `mail-worker/src/utils/jwt-utils.js` | 改 | `verifyToken` 补空值保护。缺 `Authorization` 头时原会抛 `TypeError`，被 `onError` 吞成 `code=500` 并掩盖鉴权失败 |
| `mail-worker/vitest.config.mjs` | 新增（替代 `vitest.config.js`） | 原配置指向不存在的 `./wrangler.jsonc`，且用 `defineWorkersConfig`（该包未安装）；改为 vitest 4 的 `cloudflareTest` 插件，`.mjs` 规避 CJS 加载 |
| `mail-worker/wrangler.test.toml` | 新增 | 测试专用本地绑定；替代上游 `wrangler-test.toml`（其中含上游真实 D1/KV id） |
| `mail-worker/wrangler-test.toml` | 删除 | 硬编码上游真实资源 ID，且原 `test` 脚本会让 vitest 部署到它 |
| `mail-worker/test/index.spec.js` | 删除 | create-cloudflare 的 "Hello World" 模板，对本站无意义 |
| `mail-worker/test/{auth,inbound-email,proxy,init}.spec.js`、`test/helpers/mail-message.js` | 新增 | 真实链路回归网，见 §2 |
| `mail-worker/package.json` | 改 | `test` 从 `wrangler deploy --config wrangler-test.toml`（会真部署！）改为 `vitest run`，并加 `test:watch` |
| `mail-worker/src/entity/email.js` | 改 | 新增 `answered`、`rawSize` 两列 |
| `mail-worker/src/init/init.js` | 改 | 新增 `v3_7DB`：`ALTER TABLE email ADD COLUMN raw_size / answered`，幂等 |
| `mail-worker/src/email/email.js` | 改 | 入站时写入 `rawSize`（`message.rawSize` 或原始字节数） |
| `mail-worker/src/service/bridge-service.js` | 新增 | 协议桥读取面：mailboxes / uidState / messages / setFlags |
| `mail-worker/src/api/bridge-api.js` | 新增 | `/api/bridge/*` 四个路由 |
| `mail-worker/src/hono/webs.js` | 改 | 注册 `bridge-api` |
| `mail-worker/src/i18n/{zh,en}.js` | 改 | 新增 `bridgeBadMailbox` |
| `mail-worker/test/bridge.spec.js` | 新增 | 7 条用例，见 §2 |
| `mail-worker/src/entity/email.js` | 改 | 追加 `draft` 列（APPEND 草稿标记） |
| `mail-worker/src/entity/app-password.js` | 新增 | `app_password` 表 |
| `mail-worker/src/init/init.js` | 改 | 追加 `v3_8DB`：`ALTER TABLE email ADD COLUMN draft` + 建 `app_password` 表与索引 |
| `mail-worker/src/service/bridge-append-service.js` | 新增 | IMAP APPEND → 复用入站链路落库（含附件/内嵌图） |
| `mail-worker/src/api/bridge-api.js` | 改 | 追加 `POST /bridge/append` |
| `mail-worker/src/service/bridge-service.js` | 改 | 列表与 `uidState` 排除 `draft=1` |
| `mail-worker/src/service/app-password-service.js` | 新增 | 创建 / 列表 / 删除 / 应用密码登录 |
| `mail-worker/src/api/app-password-api.js` | 新增 | `/my/appPassword` 三个路由 |
| `mail-worker/src/service/login-service.js` | 改 | 抽出 `issueSession(c, userRow)`，普通登录与应用密码登录共用会话生成 |
| `mail-worker/src/api/login-api.js` | 改 | `/login` 按 `appPassword` 字段分流 |
| `mail-worker/src/i18n/{zh,en}.js` | 改 | 新增 `bridgeBadAppend`、`bridgeAppendTooLarge`、`appPassword*` 共 7 个顶层 key（注意：必须放顶层，`perms` 子对象里取不到） |
| `mail-worker/test/bridge-append.spec.js`、`test/app-password.spec.js` | 新增 | 18 条用例，见 §2 |

> 协议桥（SMTP/IMAP/POP3）的接入方案、relay 侧改动与验收清单见 [BRIDGE.md](./BRIDGE.md)。

`git diff --stat` 应只出现上述文件。出现别的，说明有未登记的改动。

---

## 6. 与上游冲突的热点文件

按合并冲突概率排序，改这些地方时优先考虑"包装而非修改"：

1. `mail-worker/src/service/email-service.js`（1,528 行，收发核心，上游改动最频繁）
2. `mail-worker/src/security/security.js`（权限表，任何新接口都会碰）
3. `mail-worker/src/init/init.js`（迁移链，每个版本都追加）
4. `mail-worker/src/entity/setting.js` + `src/service/setting-service.js`
5. `mail-worker/src/i18n/{zh,en}.js` 与 `mail-vue/src/i18n/{zh,en}.js`（双份，必冲突）
6. `mail-vue/src/views/sys-setting/index.vue`（设置页，品牌与配置都在这）

---

## 7. 待办（按优先级）

| 优先级 | 事项 | 影响面 |
|---|---|---|
| P0 | 统一错误响应为 4xx/5xx 状态码 + 同步改 axios 拦截器 | 前后端一起改，改完 `test/auth.spec.js` 的 status 断言要跟着改 |
| P1 | 删掉 `security.js` 白名单里的 `/test` 与空的 `api/test-api.js` | 堵住"以后往这塞调试接口"的口子 |
| P1 | `index.js` 的 cron 分支与 `wrangler.toml` 对齐（或删死分支） | 定时任务语义 |
| P2 | 附件访问加签名 URL / Token 校验 | `/oss/*` 目前靠不可猜 |
| P2 | 品牌化 7 处（`index.html:8,133`、`login/index.vue:152`、`sys-setting:444,455,471,480,1172`、`.env.*` 的 `VITE_PWA_NAME`、`wrangler.toml` 的 `name`） | 含 `api.github.com/repos/maillab/cloud-mail/releases/latest` 版本检查，会提示上游版本 |
| P2 | CI：Forgejo/Gitea Actions runner + `pnpm test` 门槛（现有 `.github/workflows` 只适用 GitHub，且用 sed 注入 secrets） | 合并上游后的第一道闸 |
| P3 | 前端构建验证纳入门槛（`pnpm --prefix mail-vue run build`） | 目前测试只覆盖后端 |
