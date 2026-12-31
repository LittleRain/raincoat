# Raincoat Personal Feed Sync Server

Personal Feed 的多用户轻同步服务端（Sync / Relay）。采用 **Node 24 + `node:sqlite` (WAL 模式)**，**零运行时第三方依赖**，同时支持**个人一条命令自托管**与**官方邀请制多用户实例**。

## 核心职责与隐私边界

- **只做轻同步与任务队列中继**：不运行浏览器、不托管 LLM 推理、不做重型音频转写。
- **隐私红线**：平台 Cookie、浏览器 Profile、`xsec_token`、本地 CLI 凭据、`.env`、`~/.dsh` 凭据、原始调试 HTML、临时音视频文件**永远不上云**。服务端对 Runner 回传载荷执行**显式字段白名单 + 敏感内容递归拦截**。
- **标准账号与托管设备会话**：
  - 支持 **用户名 + 密码**（`crypto.scrypt` 加盐哈希，注册需邀请码，登录兼容历史邮箱账号）以及可选的 **微信登录**（完整 OAuth2 闭环，按环境变量启用）；
  - Web 端使用同域 `HttpOnly` Session Cookie（`pfeed_session`，HTTPS / `X-Forwarded-Proto: https` 下自动启用 `Secure`）；
  - Mac 本机同步（`mac_companion`）与公网 iOS 快捷指令（`ios_shortcut`）采用后台托管设备凭证，数据库仅存 SHA-256 哈希，不存明文密码与明文凭证，所有业务表按 `user_id` 强隔离。

详细接口协议见 [PROTOCOL.md](./PROTOCOL.md)。

## 快速启动

### 方式一：Docker Compose 一条命令自托管（推荐）

```bash
cp .env.example .env
docker compose up -d --build
```

默认监听 `http://localhost:3838`，SQLite 数据持久化在 `./data/sync.sqlite`。

在容器内签发邀请码：

```bash
docker compose exec sync node dist/src/cli.js invite create --max-uses 1 --expires-in 7d --note "my-account"
```

### 方式二：本地 Node 24 运行

需要 Node.js >= 24.0.0。

```bash
npm install
npm run typecheck
npm test
npm run build
npm start
```

## 管理员 CLI 与老账号升级

```bash
# 生成一次性邀请码（7 天有效）
npm run cli -- invite create --max-uses 1 --expires-in 7d --note "invite-alice"

# 查看 / 撤销邀请码
npm run cli -- invite list
npm run cli -- invite revoke PFEED-XXXX-XXXX

# 为既有历史账号设置用户名与密码（v1 -> v2 无损升级）
npm run cli -- set-password --user raincai@rainpark.cn --username raincai --password '<强密码至少8位>'

# 自托管单人模式也可直接建账号
npm run cli -- user create --username me --password '<强密码至少8位>' --name "Self Hosted" --role admin
npm run cli -- user list
```

## 标准认证与微信登录环境变量

| 环境变量 | 说明 |
|---|---|
| `SYNC_PUBLIC_ORIGIN` | 公网同步服务基址（如 `https://rainpark.cn/pfeed-sync`），用于生成微信回调与快捷指令地址 |
| `SYNC_IOS_SHORTCUT_ICLOUD_URL` | 可选，官方 iCloud 共享快捷指令链接（`https://www.icloud.com/shortcuts/...`），配置后通过 `GET /v1/auth/providers` 透出 `iosShortcutUrl`，iPhone 端直接一键添加 |
| `SYNC_INVITE_REQUIRED` | 注册是否必须填写邀请码（默认 `true`） |
| `SYNC_CORS_ORIGINS` | 可选，逗号分隔的显式跨域来源；命中时自动返回 `Access-Control-Allow-Credentials: true` |
| `WECHAT_APP_ID` | 可选，微信开放平台 / 公众号 AppID（与 `WECHAT_APP_SECRET` 同时非空时启用微信登录） |
| `WECHAT_APP_SECRET` | 可选，微信 AppSecret |
| `WECHAT_OAUTH_MODE` | 可选，`qrconnect`（默认，PC/Web 扫码登录）或 `oauth2`（微信内网页授权） |
| `WECHAT_REDIRECT_URI` | 可选，显式回调地址（默认 `${SYNC_PUBLIC_ORIGIN}/v1/auth/wechat/callback`） |
| `WECHAT_RETURN_ORIGINS` | 可选，允许外部跳回的来源白名单（同域相对路径如 `/pfeed/` 默认允许） |

## 核心接口概览

- `GET /v1/auth/providers`：公开返回支持的登录方式、微信登录开关状态与可选 `iosShortcutUrl`（iCloud 一键安装链接）。
- `POST /v1/auth/register`：`{ username, password, inviteCode, displayName? }` 注册并下发 `HttpOnly` Cookie。
- `POST /v1/auth/login`：`{ username, password, deviceType?, deviceName? }` 登录（兼容用户名与历史邮箱）。
- `POST /v1/auth/logout`：撤销当前会话并清除 Cookie。
- `GET /v1/auth/me`：返回当前登录用户信息（`id / username / displayName / avatarUrl / wechatBound`）。
- `GET /v1/auth/wechat/start` & `GET /v1/auth/wechat/callback`：微信 OAuth2 登录与已登录账号绑定闭环（防 CSRF 一次性 `state`）。
- `GET /v1/devices`、`POST /v1/devices/shortcut`、`DELETE /v1/devices/:id`：已连接设备查看、公网快捷指令托管配置生成与断开。

## Nginx 子路径反向代理部署（如 `/pfeed-sync/`）

Sync Server 进程内部始终监听根路径（`/healthz`、`/v1/*`），不需要修改应用路由。与同域静态站 `/pfeed/` 共用域名时，同域 `HttpOnly` Cookie（`Path=/; SameSite=Lax; Secure`）自动生效，无需额外跨域配置：

```nginx
location = /pfeed-sync {
    return 308 /pfeed-sync/;
}

location /pfeed-sync/ {
    proxy_pass http://127.0.0.1:3838/;
    proxy_http_version 1.1;

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    client_max_body_size 8m;
    proxy_connect_timeout 10s;
    proxy_read_timeout 60s;
    proxy_send_timeout 60s;
    proxy_buffering off;
}
```
