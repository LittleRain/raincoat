# Raincoat Personal Feed v1 — Sync Server Protocol (`v1`)

> 适用对接方：`W1C-LocalRunner`（本机守护进程）、`W2C-ReaderAndPWA`（跨端前端）、iOS 快捷指令（云端同步模式）以及自托管 / 官方邀请制同步实例。

## 1. 通用约定

- **Base Path**：服务端内部监听根路径 `/v1`（公开健康检查同时支持 `GET /healthz` 与 `GET /v1/health`）。
- **子路径反代部署**：若通过宿主机 Nginx 挂载在子路径下（如 `https://rainpark.cn/pfeed-sync/`），Sync Server 本身仍监听根路径，由 Nginx 使用带结尾斜杠的 `proxy_pass http://127.0.0.1:3838/;` 剥离 `/pfeed-sync/` 前缀；所有客户端（Runner、Web/PWA、iOS 快捷指令）均保留该子路径并拼接 `/v1/*`（例如 `POST https://rainpark.cn/pfeed-sync/v1/ingest`）。示例配置：
  ```nginx
  location = /pfeed-sync {
      return 308 /pfeed-sync/;
  }
  location /pfeed-sync/ {
      proxy_pass http://127.0.0.1:3838/; # 结尾 / 必填，用于剥离前缀
      proxy_http_version 1.1;
      proxy_set_header Host $host;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
      client_max_body_size 8m;
  }
  ```
- **编码与头部**：请求与响应均为 `application/json; charset=utf-8`，响应带 `Cache-Control: no-store`。
- **鉴权方式**：
  - 推荐：`Authorization: Bearer <raw_token>`
  - 兼容：`X-PFeed-Token: <raw_token>`
  - 服务端数据库**仅存 token 的 SHA-256 哈希**，明文 token 仅在签发时返回一次。
- **用户隔离**：所有业务表按 `user_id` 强隔离；访问他人的资源一律返回 `404`（不暴露资源是否存在）。
- **错误响应格式**：
  ```json
  {
    "ok": false,
    "code": "ERROR_CODE",
    "error": "人类可读中文提示",
    "details": {}
  }
  ```

---

## 2. 共享枚举契约

| 枚举 | 合法值 |
| :--- | :--- |
| `ingest_status` | `'queued' \| 'processing' \| 'ready' \| 'needs_local_action' \| 'failed'` |
| `read_state` | `'unread' \| 'reading' \| 'read'` |
| `media_type` | `'article' \| 'podcast' \| 'video'` |
| `failure_code` | `'auth_expired' \| 'rate_limited' \| 'schema_broken' \| 'upstream_error' \| 'media_missing' \| 'unsupported'` |
| `token scope` | `'client' \| 'runner' \| 'shortcut'` |
| `channel` | `'xhs' \| 'wechat' \| 'x_twitter' \| 'podcast_rss' \| 'xiaoyuzhou'`（兼容 `'web_list' \| 'rss' \| 'reddit' \| 'v2ex' \| 'hacker_news' \| 'manual'`） |
| `proposal status` | `'pending' \| 'accepted' \| 'rejected' \| 'edited'` |

---

## 3. Token Scope 权限矩阵

| 路由 | `client` | `runner` | `shortcut` | 说明 |
| :--- | :---: | :---: | :---: | :--- |
| `GET /v1/health`, `GET /healthz` | 公开 | 公开 | 公开 | 健康检查 |
| `POST /v1/auth/register` | 公开 | 公开 | 公开 | 凭有效邀请码注册，签发初始 `client` 令牌 |
| `GET /v1/auth/me` | ✅ | ✅ | ✅ | 当前用户与令牌元信息 |
| `GET / POST /v1/tokens`, `DELETE /v1/tokens/:id` | ✅ | ❌ 403 | ❌ 403 | 管理 `client` / `runner` / `shortcut` 令牌 |
| `POST /v1/ingest` | ✅ | ❌ 403 | ✅ | 异步入队，秒返 `202 Accepted` |
| `GET /v1/ingest/:queueId` | ✅ | ❌ 403 | ✅ | 单条队列轻量状态（不含正文与笔记） |
| `GET /v1/runner/status` | ✅ | ✅ | ❌ 403 | 查询本用户 Runner 在线状态与最后在线时间 |
| `POST /v1/runner/heartbeat` | ❌ 403 | ✅ | ❌ 403 | Runner 上报心跳与能力 |
| `POST /v1/runner/lease` | ❌ 403 | ✅ | ❌ 403 | Runner 原子认领队列任务 |
| `POST /v1/runner/results` | ❌ 403 | ✅ | ❌ 403 | Runner 回传结果（强制白名单 + 隐私拦截） |
| `GET /v1/feed`, `GET /v1/items/:id` | ✅ | ❌ 403 | ❌ 403 | 阅读列表与精读详情 |
| `POST /v1/items/:id/retry` | ✅ | ❌ 403 | ❌ 403 | 将失败/需本机处理条目重新入队 |
| `PATCH /v1/items/:id/progress` | ✅ | ❌ 403 | ❌ 403 | 阅读状态、滚动百分比、播客播放秒数同步 |
| `GET / POST / PATCH / DELETE /v1/items/:id/notes` | ✅ | ❌ 403 | ❌ 403 | 内容级文字观点卡片 CRUD |
| `GET /v1/preferences` | ✅ | ✅ | ❌ 403 | 读取偏好档案（Runner 拉取用于评分/提议） |
| `PUT /v1/preferences` | ✅ | ❌ 403 | ❌ 403 | 更新结构化偏好档案（版本自增） |
| `GET /v1/preferences/proposals` | ✅ | ✅ | ❌ 403 | 读取偏好更新提议列表 |
| `POST /v1/preferences/proposals` | ✅ | ✅ | ❌ 403 | 提交偏好更新提议 |
| `POST /v1/preferences/proposals/:id/resolve` | ✅ | ❌ 403 | ❌ 403 | 审批提议（接受 / 编辑接受 / 驳回） |
| `POST /v1/sync/bootstrap` | ✅ | ✅ | ❌ 403 | 纯本地旧库一次性幂等导入 |

---

## 4. 鉴权与令牌管理

### `POST /v1/auth/register`
请求：
```json
{
  "inviteCode": "PFEED-ABCD-1234",
  "handle": "alice@example.com",
  "displayName": "Alice",
  "tokenLabel": "mac-web"
}
```
响应 (`201 Created`)：
```json
{
  "ok": true,
  "user": {
    "id": "usr_...",
    "handle": "alice@example.com",
    "display_name": "Alice",
    "invite_code_used": "PFEED-ABCD-1234",
    "role": "member",
    "status": "active",
    "created_at": "2026-12-30T10:00:00.000Z"
  },
  "token": {
    "id": "tok_...",
    "user_id": "usr_...",
    "token_prefix": "pfs_cli_...",
    "scope": "client",
    "label": "mac-web",
    "raw_token": "pfs_cli_..."
  }
}
```
失败码：`403 INVITE_INVALID` / `INVITE_EXPIRED` / `INVITE_EXHAUSTED` / `INVITE_REVOKED`，`409 HANDLE_TAKEN`。

### `POST /v1/tokens` / `GET /v1/tokens` / `DELETE /v1/tokens/:id`
- `POST /v1/tokens` 请求：`{ "scope": "runner" | "shortcut" | "client", "label": "MacBook Pro" }`，返回 `201` 与一次性 `raw_token`。
- `GET /v1/tokens` 返回当前用户所有令牌元数据（不含哈希与明文）。
- `DELETE /v1/tokens/:id` 立即吊销指定令牌（后续使用该令牌返回 `401`）。

---

## 5. 异步收件与 Local Runner 对接协议（W1C 核心）

### 5.1 异步入队：`POST /v1/ingest`（`client` / `shortcut`）
请求（`text` 与 `url` 至少提供一项；兼容无链接纯文本；自动提取首链并剥离 `xsec_token` / `utm_*` 等参数）：
```json
{
  "text": "推荐一篇小红书笔记 https://www.xiaohongshu.com/explore/67890",
  "url": "https://www.xiaohongshu.com/explore/67890",
  "topicId": "manual"
}
```
响应（**秒返 `202 Accepted`**）：
```json
{
  "ok": true,
  "status": "queued",
  "queueId": "que_...",
  "itemId": "itm_...",
  "extractedUrl": "https://www.xiaohongshu.com/explore/67890",
  "detectedChannel": "xhs",
  "deduplicated": false,
  "runnerOnline": false,
  "lastSeenAt": "2026-12-30T09:50:00.000Z",
  "message": "已入队，待本机上线同步（上次在线：2026-12-30T09:50:00.000Z）"
}
```

### 5.2 Runner 在线状态：`GET /v1/runner/status`（`client` / `runner`）
响应 (`200 OK`)：
```json
{
  "ok": true,
  "runnerOnline": true,
  "lastSeenAt": "2026-12-30T10:00:10.000Z",
  "thresholdSeconds": 90,
  "runners": [
    {
      "runner_id": "macbook-m5",
      "device_name": "Rain's MacBook Pro",
      "app_version": "0.1.0",
      "capabilities": ["xhs", "wechat", "x_twitter", "podcast_rss", "xiaoyuzhou", "asr"],
      "status": "online",
      "last_seen_at": "2026-12-30T10:00:10.000Z",
      "online": true
    }
  ]
}
```

### 5.3 Runner 心跳：`POST /v1/runner/heartbeat`（仅 `runner`）
推荐每 30 秒发送一次：
```json
{
  "runnerId": "macbook-m5",
  "deviceName": "Rain's MacBook Pro",
  "appVersion": "0.1.0",
  "capabilities": ["xhs", "wechat", "x_twitter", "podcast_rss", "xiaoyuzhou", "asr"]
}
```

### 5.4 原子认领任务：`POST /v1/runner/lease`（仅 `runner`）
请求：
```json
{
  "runnerId": "macbook-m5",
  "limit": 5,
  "leaseSeconds": 120
}
```
行为说明：
- 在 SQLite `BEGIN IMMEDIATE` 事务中原子选取 `status = 'queued'` 或 `status = 'processing' AND lease_until <= now` 的任务（包括用户点击重试后重新变为 `queued` 的任务），按 `created_at ASC` 排序。
- 为每条任务生成唯一 `leaseToken` 与 `leaseUntil`，同步将 `items.ingest_status` 置为 `'processing'`。
- 并发调用不会重复认领同一条任务。

响应 (`200 OK`)：
```json
{
  "ok": true,
  "leasedAt": "2026-12-30T10:01:00.000Z",
  "leaseUntil": "2026-12-30T10:03:00.000Z",
  "tasks": [
    {
      "queueId": "que_...",
      "itemId": "itm_...",
      "rawShareText": "推荐一篇小红书笔记 https://www.xiaohongshu.com/explore/67890",
      "extractedUrl": "https://www.xiaohongshu.com/explore/67890",
      "detectedChannel": "xhs",
      "topicId": "manual",
      "status": "processing",
      "retryCount": 0,
      "leaseOwner": "macbook-m5",
      "leaseToken": "lse_...",
      "leaseUntil": "2026-12-30T10:03:00.000Z",
      "createdAt": "2026-12-30T10:00:00.000Z",
      "updatedAt": "2026-12-30T10:01:00.000Z"
    }
  ]
}
```

### 5.5 回传处理结果：`POST /v1/runner/results`（仅 `runner`）

#### (A) 续租 / 进度心跳（如长播客 ASR 转写期间）
```json
{
  "queueId": "que_...",
  "runnerId": "macbook-m5",
  "leaseToken": "lse_...",
  "status": "processing",
  "extendLeaseSeconds": 300
}
```

#### (B) 处理成功（`status: "ready"`）
```json
{
  "queueId": "que_...",
  "itemId": "itm_...",
  "runnerId": "macbook-m5",
  "leaseToken": "lse_...",
  "status": "ready",
  "item": {
    "title": "标题",
    "author": "作者",
    "publishedAt": "2026-12-29T08:00:00.000Z",
    "canonicalUrl": "https://example.com/post/1",
    "channel": "x_twitter",
    "bodyMarkdown": "清洗后的正文 Markdown",
    "summaryOneLiner": "一句话摘要",
    "keyPoints": ["要点1", "要点2"],
    "mediaType": "article",
    "mediaUrls": ["https://cdn.example.com/img.png"],
    "mediaMeta": { "durationSec": 1800, "hasTranscript": true },
    "sourceLang": "en",
    "score": 88,
    "scoreTier": "featured",
    "scoreReason": "匹配关注主题",
    "guide": { "oneLiner": "导读总结", "timeline": [], "keyTakeaways": [] }
  },
  "translation": {
    "targetLang": "zh-CN",
    "summaryZh": "中文摘要",
    "glossary": [{ "term": "Agent", "zh": "智能体" }],
    "paragraphs": [{ "idx": 0, "orig": "Hello", "trans": "你好" }],
    "status": "ready"
  },
  "transcript": {
    "sourceType": "local_crisp_asr",
    "language": "zh",
    "durationSec": 1800,
    "segments": [{ "start_sec": 0, "end_sec": 12.5, "text": "大家好" }],
    "guide": { "oneLiner": "导读", "listenFirst": [] }
  }
}
```

#### (C) 需本机处理 / 失败（`status: "needs_local_action" | "failed"`）
> 服务端保留原始 `raw_share_text` 与 `extracted_url`，绝不丢链。
```json
{
  "queueId": "que_...",
  "runnerId": "macbook-m5",
  "leaseToken": "lse_...",
  "status": "needs_local_action",
  "failureCode": "auth_expired",
  "failureMessage": "小红书登录态已失效，请回到 Mac 打开浏览器刷新登录后点击重试。"
}
```

#### (D) 显式白名单与隐私红线拦截（返回 `400 PRIVACY_VIOLATION`）
服务端对 `POST /v1/runner/results` 执行**双层拦截**：
1. **显式字段白名单**：任何未在白名单内的字段（如 `headers`、`raw_html`、`browser_profile`、`debug_html`）直接拒绝，返回 `400`。
2. **递归敏感键/值扫描**：任何包含 `cookie` / `set-cookie` / `xsec_token` / `authorization` / `Bearer <token>` / `sk-...` / `api_key` / `PRIVATE KEY` / `~/.dsh/credentials` 等敏感键或明文泄漏的载荷直接拒绝，返回 `400 PRIVACY_VIOLATION`（错误提示不回显敏感原文）。

#### (E) 租约防覆盖
若任务租约已过期并被其他 Runner 重新认领，旧 Runner 携带过期 `leaseToken` 回传时返回 `409 LEASE_MISMATCH`。

### 5.6 失败重试回流：`POST /v1/items/:id/retry`（仅 `client`）
将状态为 `needs_local_action` 或 `failed` 的条目重新置为 `queued`（`retryCount + 1`），返回 `202 Accepted`，等待 Mac Local Runner 下一次 `POST /v1/runner/lease` 拉取。

---

## 6. 阅读、学习、观点卡片与偏好同步接口

### 6.1 Feed 与详情
- `GET /v1/feed?topic=&status=&readState=&channel=&bookmarked=1&q=&limit=50&offset=0`
- `GET /v1/items/:id`：返回条目正文、元数据、`translation`、`transcript`、`notes`、`progress`、`queue`。

### 6.2 阅读与播放进度：`PATCH /v1/items/:id/progress`
请求：
```json
{
  "read_state": "reading",
  "scroll_percent": 42.5,
  "playback_seconds": 315,
  "client_updated_at": "2026-12-30T10:15:00.000Z",
  "is_bookmarked": true
}
```
冲突合并规则：
- 若传入 `client_updated_at` 早于库内当前 `client_updated_at`，返回 `200 { ok: true, applied: false, reason: "stale_timestamp", progress }`，防止旧端离线重放覆盖最新进度。
- 若未显式传入 `read_state` 且当前为 `unread`，只要 `scroll_percent > 0` 或 `playback_seconds > 0` 自动推进为 `reading`。

### 6.3 观点卡片 CRUD
- `GET /v1/items/:id/notes`
- `POST /v1/items/:id/notes`：`{ "body_markdown": "我的思考", "quote_excerpt": "引用的原文摘录" }` (`201`)
- `PATCH /v1/items/:id/notes/:noteId`：`{ "body_markdown": "...", "quote_excerpt": "..." }`
- `DELETE /v1/items/:id/notes/:noteId`（软删除）

### 6.4 结构化偏好档案与提议审批
- `GET /v1/preferences?history=1`
- `PUT /v1/preferences`：
  ```json
  {
    "focusTopics": ["Local-first AI", "Agent 工程"],
    "activeQuestions": ["如何在 Mac 本地低成本做高质量中文播客转写？"],
    "preferredSources": ["xiaoyuzhou", "x_twitter"],
    "avoidList": ["标题党营销号"]
  }
  ```
- `GET /v1/preferences/proposals?status=pending`
- `POST /v1/preferences/proposals`：`{ "baseVersion": 1, "proposed": { ... }, "diffSummary": "...", "evidence": [...] }` (`201`)
- `POST /v1/preferences/proposals/:id/resolve`：
  - 接受：`{ "action": "accept" }`
  - 编辑接受：`{ "action": "edit", "editedProfile": { ... } }`
  - 驳回：`{ "action": "reject" }`

### 6.5 本地旧库一次性导入：`POST /v1/sync/bootstrap`
支持将纯本地 SQLite 导出的数据幂等导入当前用户的云端空间（按 `canonical_url` / `external_id` 去重更新），并同样经过隐私扫描拦截：
```json
{
  "items": [
    {
      "external_id": "local-item-1",
      "canonical_url": "https://example.com/a",
      "title": "旧库文章",
      "body_markdown": "...",
      "read_state": "reading",
      "scroll_percent": 60,
      "notes": [{ "quote_excerpt": "摘录", "body_markdown": "观点" }],
      "translation": { "target_lang": "zh-CN", "paragraphs": [] }
    }
  ],
  "preferences": {
    "focusTopics": ["系统设计"],
    "activeQuestions": [],
    "preferredSources": [],
    "avoidList": []
  }
}
```
