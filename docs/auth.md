# 账号与登录

闲亭的账号体系解决三件事：**公网访问必须登录**、**账号只在服务器上创建**、**对局中不掉线**。
本文是运维手册：边界、环境变量、数据目录、管理命令、会话策略、公网（Cloudflare Tunnel）部署与回退。

> 相关文件：
> 领域层 `packages/auth/`，接入层 `apps/server/src/auth/`，闸门接入点 `apps/server/src/server.ts`、`apps/server/src/main.ts`。
> 玩法与前端源码（`packages/engine`、`packages/protocol`、`apps/web/src`）**没有为本功能改动**。

## 1. 分层与边界

| 层         | 位置                                   | 职责                                                                                    | 不做什么                                     |
| ---------- | -------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------- |
| 领域层     | `packages/auth/src/*`                  | 用户 / 密码（scrypt）/ 会话 / 邀请码 / 文件存储 / 事务与跨进程合并                      | 不认识 HTTP、不认识 `process.env`、不认识 ws |
| 接入层     | `apps/server/src/auth/*`               | 解析环境变量、SSR 登录页、`/api/auth/*`、HTTP 闸门、WS 握手闸门、管理 CLI               | 不实现会话规则（规则全在领域层）             |
| 既有代码缝 | `apps/server/src/server.ts`、`main.ts` | `server.ts:83-93` 建闸门、`server.ts:96-112` HTTP 前置校验、`server.ts:128-180` WS 握手 | 房间与对局逻辑一行未改                       |

关键接缝只有三处：

1. `main.ts:23-47`：按 `AUTH_MODE` 决定是否建库、首次创建 owner；
2. `server.ts:96`：每个 HTTP 请求先过 `AuthGuard.handle()`，未登录的页面请求返回 SSR 登录页、接口请求返回 401；
3. `server.ts:164-179`：WebSocket 握手时 `guard.authorize(req)`，失败 `close(4001, 'unauthorized')`。

因为闸门在传输层，**玩法、前端 bundle、协议消息都没有改动**：登录后拿到的 `park_sid` Cookie 会被浏览器自动带到 `ws://同源/ws` 的握手上，`apps/web/src/lib/platform.ts:32-37` 的同源地址推导本来就够用。

管理员（owner）与普通成员（member）的差别目前只在数据里（`role` 字段）；所有账号都通过同一个 CLI 管理。

## 2. 环境变量

| 变量                     | 默认值                          | 说明                                                                                           |
| ------------------------ | ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `AUTH_MODE`              | `on`                            | 只有显式 `off` 才关闭鉴权（见第 8 节回退）。未知取值按 `on` 处理，并在启动日志告警。           |
| `AUTH_DATA_DIR`          | 仓库根的上一级 `/deskpark-data` | `auth.json` 的父目录。启动日志会打印解析后的绝对路径，部署后请核对。                           |
| `ADMIN_USERNAME`         | 空                              | 只用于**首次**启动：库中还没有 `owner` 时创建一个 owner。                                      |
| `ADMIN_PASSWORD`         | 空                              | 同上，需满足密码规则（≥8 位、不能等于用户名）。创建成功后建议从环境变量/`.env` 删掉。          |
| `AUTH_REGISTRATION_MODE` | `invite`                        | `closed` 只能管理员建号；`invite` 需要邀请码；`open` 允许自由注册。变量名不是 `REGISTRATION`。 |
| `PORT`                   | `8787`                          | 网页、`/ws`、`/api` 共用这一个端口。                                                           |
| `HOST`                   | `0.0.0.0`                       | 用隧道/反代时建议 `127.0.0.1`，只让本机代理访问。                                              |
| `TURN_TIMEOUT_MS`        | `30000`                         | 联机每一步的思考时限，与账号无关。                                                             |

解析逻辑见 `apps/server/src/auth/config.ts:43-75`。`AUTH_DATA_DIR` 的默认值特意放在**仓库目录之外**：重新拉代码、切分支、`git clean` 都不会顺手删掉账号。

启动日志示例（`AUTH_MODE` 未设）：

```
   尚未创建任何管理员账号：请用管理 CLI 建号，或设置 ADMIN_USERNAME/ADMIN_PASSWORD
   访问需登录: 是
   认证数据目录: /opt/deskpark-data
   注册模式: invite
   账号库自动重载间隔: 3s（CLI 建号无需重启）
🏯 闲亭服务器已启动  http://localhost:8787   (WebSocket: /ws)
```

日志中不会出现密码、Cookie 值或会话 id；未授权连接只记录来源 IP（`[auth] 未授权连接 1.2.3.4`）。

## 3. 数据目录、权限与备份

### 3.1 位置

- 非 Docker：默认 `<仓库根的上一级>/deskpark-data`，例如 `/opt/DeskPark` 部署时是 `/opt/deskpark-data`。
- Docker 镜像：镜像内固定 `AUTH_DATA_DIR=/data`，`docker-compose.yml` 已把它挂成命名卷 `deskpark-data`。
- 想换位置就显式设 `AUTH_DATA_DIR`；**管理 CLI 与服务进程必须看到同一个值**，否则 CLI 建的号会落进另一份 `auth.json`。

### 3.2 权限

- 目录 `0700`，文件 `0600`（`store.ts:532-554` 写临时文件后 `chmod` 再 `rename`）。
- 实测：

  ```
  drwx------  Ekko:Ekko  .../todo12-auth
  -rw-------  Ekko:Ekko  .../todo12-auth/auth.json
  ```

- 用 systemd / Docker 跑时，目录必须属于运行用户（镜像里是 `node`）。目录不可写会直接启动失败：
  `Error: EACCES: permission denied, mkdir '/deskpark-data'`。

### 3.3 结构

单文件 JSON 快照，`version: 1`：

```json
{
  "version": 1,
  "users": [
    {
      "id": "WHxwrCojsiZwmF_5",
      "username": "alice",
      "displayName": "阿离",
      "pw": {
        "algo": "scrypt",
        "N": 32768,
        "r": 8,
        "p": 1,
        "keylen": 32,
        "salt": "…",
        "hash": "…"
      },
      "role": "member",
      "disabled": false,
      "createdAt": 1796724734000,
      "lastLoginAt": 1796724734000
    }
  ],
  "sessions": [
    {
      "id": "kX2wiHT9…",
      "userId": "WHxwrCojsiZwmF_5",
      "createdAt": 1796724760000,
      "lastSeenAt": 1796724760000,
      "expiresAt": 1799316760000,
      "remember": true,
      "ip": "127.0.0.1",
      "ua": "Mozilla/5.0 …"
    }
  ],
  "invites": [{ "code": "627AQSZB", "createdAt": 1796724840000, "expiresAt": 1799988840000 }],
  "tombstones": { "users": {}, "sessions": {}, "invites": {} }
}
```

- `pw` 只有哈希与盐，没有明文；`sessions[].id` 就是 Cookie 里的值，**整份文件等同凭据**。
- `tombstones` 是删除记录的“墓碑”：管理 CLI 与服务是两个进程，墓碑保证删号/吊销不会被另一端的内存快照复活（`store.ts:10-19`）。
- 删除/禁用是权威操作，正常运维不需要手改这个文件。

### 3.4 备份与恢复

```bash
# 备份（服务运行中也可以：写入是临时文件 + rename 的原子替换）
install -m 600 /opt/deskpark-data/auth.json /backup/deskpark-auth-$(date +%F).json
# 顺带备份目录权限，恢复时照抄
stat -c '%a %U:%G' /opt/deskpark-data

# 恢复
systemctl stop deskpark            # 或 docker compose stop
install -d -m 700 /opt/deskpark-data
install -m 600 -o www-data -g www-data /backup/deskpark-auth-2026-12-08.json /opt/deskpark-data/auth.json
rm -f /opt/deskpark-data/auth.json.lock   # 陈旧锁（进程已死）可以删
systemctl start deskpark
```

注意：

- 备份里含**活跃会话**。恢复一份旧文件等于把当时的登录状态一起复活，直到其 `expiresAt` 到期；对外发布过的主机请恢复后统一 `user:passwd` 一遍，强制所有人重登。
- 恢复后确认权限仍是 `600`、属主是运行用户。

### 3.5 Docker

镜像已内置 `AUTH_DATA_DIR=/data` 与 `/data` 数据卷，`docker-compose.yml` 里挂了 `deskpark-data`：

```bash
docker compose up -d
docker compose exec -u node deskpark node auth-cli.js user:list
docker compose exec -u node deskpark node auth-cli.js user:add alice 阿离   # 密码走 NEW_PASSWORD/stdin
docker compose logs -f deskpark
```

> 若自行 `docker run`，记得 `-v deskpark-auth:/data`，否则重建容器会换一份空账号库。

## 4. 管理命令（CLI）

两种等价入口：

```bash
# 源码/构建后（仓库内）
node apps/server/dist/auth-cli.js <命令>
# 或开发期
npm run auth:admin -w @park/server -- <命令>

# Docker 容器内
docker compose exec -u node deskpark node auth-cli.js <命令>
```

密码**只从 `NEW_PASSWORD` 环境变量或 stdin 读**，不接收命令行参数（避免进 shell 历史），失败也不回显。真实输出如下。

### 4.1 建号

```bash
$ NEW_PASSWORD='ParkTest2026' node apps/server/dist/auth-cli.js user:add alice 阿离
数据文件：/opt/deskpark-data/auth.json
提示：若服务正在运行，会在数秒内自动加载本次改动（无需重启）。
已创建账号 alice（显示名 阿离）
```

- 用户名会被归一化为小写，只允许 `[a-z0-9_-]{3,20}`；显示名可中文，≤20 字，省略时用用户名。
- 密码 ≥8 位、≤128 位，不能与用户名相同。

### 4.2 列表

```bash
$ node apps/server/dist/auth-cli.js user:list
用户名            显示名            角色    状态  最后登录
alice            阿离              member  正常  2026-12-08 18:12
bob              阿宝              member  正常  2026-12-08 18:14
```

### 4.3 禁用 / 启用（冻结语义）

```bash
$ node apps/server/dist/auth-cli.js user:disable bob
已禁用账号 bob
$ node apps/server/dist/auth-cli.js user:enable bob
已启用账号 bob
```

**`user:disable` 是“冻结”，不是“注销”**：

- 冻结期间该账号的 HTTP 请求与 WS 握手全部被拒（对外表现为登录页 / 401）；
- **不会删除会话**。实测冻结时磁盘上该用户的会话仍在，解禁后未过期的旧 Cookie 立刻恢复可用（`GET /` 直接回到大厅，`/api/auth/me` 返回 `authenticated: true`）；
- 冻结也不会主动掐断**已经建立**的对局连接（CLI 与服务是两个进程，不共享 socket），要立刻踢下线请用下一节的改密。

### 4.4 改密（彻底踢下线）

```bash
$ NEW_PASSWORD='ParkTest2026b' node apps/server/dist/auth-cli.js user:passwd bob
已重设 bob 的密码，该账号原有会话全部失效
```

- 同一个事务里「改密 + 删除该用户全部会话」，并留下会话墓碑；
- 实测改密后磁盘上 bob 的会话数为 `0`，旧 Cookie 立即失效（`GET /` 回到登录页），新密码可正常登录；
- 正在进行的对局连接仍会继续到下一次握手/请求，这也是“对局中不踢人”的一部分。

### 4.5 邀请码

```bash
$ node apps/server/dist/auth-cli.js invite:new 1
已生成 1 个邀请码：
  627AQSZB
$ node apps/server/dist/auth-cli.js invite:new 3 --days 7   # 7 天后过期
$ node apps/server/dist/auth-cli.js invite:list
邀请码    状态    过期时间
627AQSZB  已使用  2026-12-15 18:14
```

- 邀请码 8 位、Crockford Base32（去掉 0/1/I/L/O/U 等易混字符），一次性使用；
- 注册页在 `AUTH_REGISTRATION_MODE=invite` 时显示「有邀请码？在此注册」。

> **重要：刚生成的邀请码不是立刻生效。** 常驻服务每 3 秒按文件指纹重载一次账号库，CLI 写的邀请码要等下一次重载才被看见。实测“生成后立即注册”返回 `400 invite_invalid`（错误文案「邀请码无效或已被使用」），**等 5 秒再注册即成功**。给用户发码前先等 3–5 秒，或直接发完再通知。

## 5. 会话策略

| 场景           | 服务端有效期                                | Cookie `Max-Age` | 是否滑动                         |
| -------------- | ------------------------------------------- | ---------------- | -------------------------------- |
| 勾选「记住我」 | `min(最近活跃 + 7 天, 首次创建 + 30 天)`    | 30 天            | 每次请求/握手续 7 天，上限 30 天 |
| 不勾选         | `min(首次创建 + 12 小时, 首次创建 + 30 天)` | 12 小时          | **不滑动**，12 小时后必须重登    |

- 常量集中在 `packages/auth/src/constants.ts:12-16`，判定见 `packages/auth/src/session.ts:35-39`、`136-155`。
- 滑动续期会更新内存中的 `expiresAt`，磁盘最多每 60 秒跟写一次（`SESSION_TOUCH_MIN_INTERVAL_MS`），避免每个请求都整份重写 `auth.json`。
- 单用户最多 20 条活跃会话，超出淘汰最久未使用的。
- 登录成功会换新会话 id（防会话固定），登录前的旧 Cookie 直接作废。
- Cookie：`park_sid`，`Path=/`、`HttpOnly`、`SameSite=Lax`，HTTPS 下自动加 `Secure`（经 Cloudflare/Caddy 时看 `X-Forwarded-Proto`）。

### 5.1 对局中不校验会话（用户明确要求）

校验只发生在两个位置（`apps/server/src/auth/guard.ts:1-9`、`93-144`）：

1. 新的 HTTP 请求；
2. 新的 WebSocket 握手。

**已经建立的对局连接不会因为会话过期而被踢**。也就是说一局打到一半，7 天/12 小时的期限到了也继续打；只有关掉页面、刷新、断网重连等“再次连接服务器”的动作才会重新校验。

代价（必须知道）：

- 会话过期后网络抖一下导致的重连会失败，用户看到的是登录页——需要重新登录才能回到牌桌；
- 主动动作会立刻生效：登出（`POST /api/auth/logout`）与用户自己改密会关闭该会话的 WS（代码 4002）；管理员 `user:passwd` 会删会话，使下一次连接失败。
- 因此“最长 30 天”是**连接的上限**，不是单局的上限；对局本身可以跨越这个期限。

## 6. 公网部署：Cloudflare Tunnel 指向 8787

### 6.1 为什么不需要 `allowedHosts`

`Blocked request. This host ("mj.minusy.top") is not allowed.` 是 **Vite 开发服务器（5173）** 的主机白名单报错，不是应用本身。生产形态下页面由 `apps/server/dist/main.js` 直接提供静态文件（`server.ts:56-76`），只有路径解析，没有 Host 白名单；`/ws` 与 `/api` 同进程同端口。所以正确做法是**不再把 5173 暴露到公网**，隧道直接指向 8787。

WS 握手另有一道同源校验（`guard.ts:129-140`）：浏览器带来的 `Origin` 必须与请求的 `Host` 一致。Cloudflare Tunnel 默认保留原始 `Host`（`mj.minusy.top`），浏览器 `Origin` 也是 `https://mj.minusy.top`，两者一致，无需任何额外配置。**只在使用会改写 `Host` 的反向代理时需要注意**（Caddy/Nginx 的 `proxy_set_header Host $host` 已满足）。

### 6.2 服务先监听本机

```bash
# .env（Docker）或 systemd Environment
HTTP_BIND=127.0.0.1     # Docker：只把 8787 绑到回环
# 非 Docker：HOST=127.0.0.1 PORT=8787 npm start
```

同时确认 `AUTH_MODE` 是 `on`（默认），登录页才会拦在公网入口。

### 6.3 一次性创建隧道并解析域名

```bash
cloudflared tunnel login
cloudflared tunnel create deskpark
cloudflared tunnel route dns deskpark mj.minusy.top
```

### 6.4 配置片段

`/etc/cloudflared/config.yml`：

```yaml
tunnel: deskpark
credentials-file: /etc/cloudflared/<TUNNEL_ID>.json

ingress:
  - hostname: mj.minusy.top
    service: http://127.0.0.1:8787
    originRequest:
      # WebSocket 升级与长连接：默认即可，这里只是把超时写明确
      connectTimeout: 30s
      tcpKeepAlive: 30s
      noHappyEyeballs: false
  - service: http_status:404
```

`<TUNNEL_ID>` 用 `cloudflared tunnel list` 查到；`ingress` 的最后一条必须是无条件的兜底规则。

### 6.5 安装为服务并重启

```bash
sudo cloudflared service install          # 读取 /etc/cloudflared/config.yml
sudo systemctl enable --now cloudflared
sudo systemctl restart cloudflared        # 改完配置后
sudo systemctl status cloudflared
journalctl -u cloudflared -f              # 看连接与 502/1033
```

临时验证（不建正式隧道，URL 每次随机）：

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

### 6.6 验证清单

```bash
curl -I https://mj.minusy.top/healthz          # 200 {"ok":true,...}，公开
curl -s https://mj.minusy.top/ | grep 登录      # 未登录：SSR 登录页
# 浏览器登录后：大厅可见，开房/进房/出牌正常（WS 走 wss://mj.minusy.top/ws）
```

- Cloudflare 会自动处理 WebSocket，免费版即可；对局心跳 30 秒一次，长连接不会被闲置断开。
- 隧道回源是明文 HTTP，Cookie 的 `Secure` 由 `X-Forwarded-Proto: https` 判定，Cloudflare 会带这个头。
- 不要把 5173（Vite）映射到公网；也不要把 8787 直接暴露在防火墙外。

## 7. 管理接口（排障用）

| 方法 | 路径                 | 说明                                                    |
| ---- | -------------------- | ------------------------------------------------------- |
| GET  | `/healthz`           | 公开探活，不校验登录                                    |
| GET  | `/api/auth/config`   | 注册模式、密码最小长度、当前是否已登录                  |
| GET  | `/api/auth/me`       | 当前身份；未登录返回 `{"authenticated":false}`          |
| POST | `/api/auth/login`    | `username` / `password` / `remember`，成功 302 + Cookie |
| POST | `/api/auth/register` | `username` / `password` / `displayName` / `inviteCode`  |
| POST | `/api/auth/logout`   | 删除当前会话并关掉它的 WS（代码 4002）                  |
| POST | `/api/auth/password` | `currentPassword` / `newPassword`，保留当前会话         |

非浏览器客户端（curl/脚本）调用 POST 时必须带 `X-Requested-With: park`，或使用
`content-type: application/x-www-form-urlencoded`；带 `Origin` 时还必须与 `Host` 同源（CSRF 防护）。
登录限流：同一 IP 10 次/分钟、同一用户名 5 次/分钟，连续失败 5 次后额外延迟 1 秒。

## 8. 回退：`AUTH_MODE=off`

需要临时恢复“打开网页即可玩”（本地调试、回归测试、找回管理入口）时：

```bash
AUTH_MODE=off PORT=8787 npm start
# Docker：在 .env 里 AUTH_MODE=off 后 docker compose up -d
```

- 启动日志显示 `访问需登录: 否`，不建闸门、不读账号库，行为与没有鉴权的版本逐字一致；
- **仅限本地/回归**。公网关闭鉴权等于把建房、对局、`/api/ai-proxy/` 全部开放；
- 重新设回 `on` 后账号库原样还在（同一个 `AUTH_DATA_DIR`），不需要重建。

## 9. 常见问题

| 现象                                | 原因与处理                                                                                                |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 刚发的邀请码注册报 `invite_invalid` | 服务每 3 秒重载账号库，等 3–5 秒再试（见 4.5）。                                                          |
| 禁用后用户说“还能打”                | 冻结只拦新请求/握手，不断已有连接；要立刻踢下线用 `user:passwd`（见 4.3/4.4）。                           |
| 解禁后用户没重新登录就回来了        | 这是设计：冻结不删会话（见 4.3）。                                                                        |
| CLI 改完号，网页没反应              | 确认 CLI 与服务看到的 `AUTH_DATA_DIR` 一致，再等 3 秒；启动日志里打印的路径就是权威值。                   |
| 启动即 `EACCES: mkdir`              | `AUTH_DATA_DIR` 指向了运行用户不可写的位置；Docker 请挂载 `/data`（见 3.5）。                             |
| 登录后又被打回登录页                | Cookie 过期（不记住我 12 小时）、会话被改密吊销、或经代理时 Cookie 被剥掉；看 `curl -I` 的 `set-cookie`。 |
| Cloudflare 下 WS 一直 4001          | 反代改写了 `Host`，导致 `Origin` 与 `Host` 不一致；保留原始 Host 即可（见 6.1）。                         |
