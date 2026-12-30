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
