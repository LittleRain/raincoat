# Raincoat Personal Feed Sync Server

Personal Feed v1 的多用户轻同步服务端（Sync / Relay）。采用 **Node 24 + `node:sqlite` (WAL 模式)**，**零运行时第三方依赖**，同时支持**个人一条命令自托管**与**官方邀请制多用户实例**。

## 核心职责与隐私边界

- **只做轻同步与任务队列中继**：不运行浏览器、不托管 LLM 推理、不做重型音频转写。
- **隐私红线**：Cookie、浏览器 Profile、`xsec_token`、CLI Token、`.env`、`~/.dsh` 凭据、原始调试 HTML、临时音视频文件**永远不上云**。服务端对 Runner 回传载荷执行**显式字段白名单 + 敏感内容递归拦截**。
- **多用户强隔离**：所有业务表按 `user_id` 隔离，API 令牌仅存 SHA-256 哈希，支持 `client` / `runner` / `shortcut` 三种最小权限作用域。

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

## 管理员 CLI

```bash
# 生成一次性邀请码（7 天有效）
npm run cli -- invite create --max-uses 1 --expires-in 7d --note "invite-alice"

# 查看 / 撤销邀请码
npm run cli -- invite list
npm run cli -- invite revoke PFEED-XXXX-XXXX

# 自托管单人模式也可直接建用户并签发多端令牌
npm run cli -- user create --handle me@local --name "Self Hosted" --role admin
npm run cli -- token create --user me@local --scope runner --label "MacBook Runner"
npm run cli -- token create --user me@local --scope shortcut --label "iPhone Shortcut"
```

## 注册与多端配对流程

1. 管理员用 CLI 签发邀请码。
2. 用户调用 `POST /v1/auth/register` 凭邀请码注册并获取初始 `client` 令牌。
3. 用户用 `client` 令牌调用 `POST /v1/tokens` 分别签发：
   - `scope: "runner"` 令牌给 Mac 本机 Local Runner；
   - `scope: "shortcut"` 令牌给 iPhone 快捷指令（仅允许入队与单条状态查询，无法读取笔记或冒充 Runner）。
4. 手机在任何网络（含 Mac 离线）调用 `POST /v1/ingest` 秒返 `202 Accepted`；Mac 上线后通过 `POST /v1/runner/lease` 认领任务、本地抓取/转写/预译并脱敏回传 `POST /v1/runner/results`。

## Nginx 子路径反向代理部署（如 `/pfeed-sync/`）

Sync Server 进程内部始终监听根路径（`/healthz`、`/v1/*`），不需要修改应用路由。若与其他站共享域名并挂载在 HTTPS 子路径下（例如 `https://rainpark.cn/pfeed-sync/`）：

1. 建议将容器端口仅绑定宿主机回环地址 `127.0.0.1:3838:3838`，避免直接暴露明文 HTTP 端口，并将 SQLite 持久化目录挂载到宿主机固定路径（如 `/home/ubuntu/pfeed-sync/data:/data`）。
2. 在宿主机 Nginx HTTPS `server` 块中配置去前缀反代，**注意 `proxy_pass http://127.0.0.1:3838/;` 结尾的 `/` 不可省略**（缺少结尾 `/` 会把 `/pfeed-sync` 原样透传给后端导致 `404`）：

```nginx
# 兼容无尾斜杠访问（308 保留请求方法与正文，避免 POST 降级为 GET）
location = /pfeed-sync {
    return 308 /pfeed-sync/;
}

# 核心反代：proxy_pass 结尾必须带 / 以剥离 /pfeed-sync/ 前缀
location /pfeed-sync/ {
    proxy_pass http://127.0.0.1:3838/;
    proxy_http_version 1.1;

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    # 与服务端默认 SYNC_MAX_BODY_BYTES (4 MiB) 匹配并留余量
    client_max_body_size 8m;
    proxy_connect_timeout 10s;
    proxy_read_timeout 60s;
    proxy_send_timeout 60s;

    # 避免反向代理缓存动态同步响应
    proxy_buffering off;
}
```

3. 客户端配置时直接填写子路径前缀（带或不带尾斜杠均可，客户端会自动规范化并拼接 `/v1/*`）：
   - **Local Runner**：`--sync-url https://rainpark.cn/pfeed-sync`（或 `PFEED_SYNC_URL=https://rainpark.cn/pfeed-sync`）
   - **Web / PWA 设置**：`https://rainpark.cn/pfeed-sync`（跨源访问时请在服务端配置 `SYNC_CORS_ORIGINS` 为允许的前端源，不要依赖未配置 CORS）
   - **iOS 快捷指令**：`POST https://rainpark.cn/pfeed-sync/v1/ingest`
   - **健康检查**：`GET https://rainpark.cn/pfeed-sync/healthz` 或 `GET https://rainpark.cn/pfeed-sync/v1/health`
