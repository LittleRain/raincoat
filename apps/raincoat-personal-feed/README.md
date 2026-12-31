# Raincoat Personal Feed

Node.js 24+、TypeScript ESM、内置 `node:sqlite` 的个人 Feed 核心。包含十类采集器、严格任务配置、试抓、增量与去重、极简打分、URL 收录和 Agent CLI。本目录可独立运行，不依赖仓库其他应用。

## 安装与启动

```sh
cd apps/raincoat-personal-feed
npm install
cp .env.example .env
npm run cli -- doctor --json
npm run cli -- topic create --name 'AI Agent' --intent '想看 Agent 工程实践、实验数据；不看营销与泛泛新闻' --json
npm run cli -- job dry-run --file examples/rss-job.json --json
npm run cli -- job upsert --file examples/rss-job.json --verify --json
npm run cli -- job list --json
npm run cli -- job run <id> --json
npm run cli -- ingest-url 'https://example.com/article' --json
npm run cli -- feed --tier all --json
```

示例默认使用内置 `manual` 主题，实际使用时换成 `topic create` 返回的主题 ID。试抓会访问真实上游；示例中的 `example.com` URL 是占位值，需要先替换。

数据库默认在本应用 `.data/personal-feed.sqlite`；`PFEED_DB_PATH` 可设置绝对路径或相对**应用目录**的路径。CLI 自动加载应用根目录 `.env`，已有环境变量优先。作为库调用时由宿主加载环境变量。构建产物 `dist/src/cli.js` 也使用应用根目录。数据库、WAL、缓存、日志、`.env`、构建结果和依赖均已忽略。

```sh
npm test
npm run typecheck
npm run build
node dist/src/cli.js topic list --json
```

## CLI

通过对话创建采集任务时，Agent 必须遵循 [Agent 采集工作流](docs/agent-workflow.md)：先体检、按梯队选型、试抓验货，展示真实样本并获得确认后再提交。

所有命令支持 `--json`（单行 JSON）；默认输出缩进 JSON，适合人阅读。错误以 JSON 写到 stderr，退出码为 1；试抓/运行失败会输出完整结果并退出 1。

| 命令                | 参数与行为                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `doctor`            | 检测 Node、SQLite、CLI 是否安装、Twitter 本地诊断、ego_browser 安装状态、cdp 本机连通性、LLM/桥接配置；不探测远端连通性、不派单、不泄露 Key |
| `topic list`        | 列出主题及系统主题                                                                                    |
| `topic create`      | `--name` 必填，`--id`、`--intent`、`--kind long_term / short_term` 可选 |
| `topic update <id>` | `--name`、`--intent`、`--kind`，也可用 `--id`                                                         |
| `job dry-run`       | `--file <spec.json>` 或 `--json-spec '<JSON>'`，二选一                                                |
| `job upsert`        | 同上；带 `id` 更新，否则新建；`--verify` 先试抓成功才保存                                             |
| `job list`          | 返回配置对象及水位、条件请求元数据                                                                    |
| `job run <id>`      | 手动执行一次，写运行账本；允许手动执行已停用任务                                                      |
| `job toggle <id>`   | `--enabled true / false`           |
| `job logs <id>`     | 最近 100 次账本；`sample_json` 为 JSON 字符串                                                         |
| `job delete <id>`   | 删除任务及运行账本，保留条目，`source_job_id` 置空                                                    |
| `ingest-url <url>`  | `--topic <id>`、`--note <文字>`；失败保留明确分类，不写空壳文章                                       |
| `score --pending`   | 为 `scored_at IS NULL` 的条目补评分                                                                   |
| `feed`              | `--topic <id>`、`--tier featured / candidate / all`、`--unread`、`--bookmarked`；默认精选，最多 100 条，隐藏 dismissed |

顶层 `dryRunJob(spec)`、`runJob(id)`、`ingestUrl(input)` 可省略数据库参数，自动使用默认数据库并在返回时关闭连接；API 服务建议复用显式 `FeedDB` 实例。

`npm start` 启动 HTTP API、静态 Web UI 和轻量调度器；CLI 本身仍只执行单次命令。服务启动即扫描到期任务，之后每 60 秒扫描一次，失败运行也遵循任务间隔；单任务手动与定时运行共用防重入锁。

## 严格任务配置

对外输入使用 `config` 对象，落库为 `config_json`。顶层只允许 `id?`, `name`, `topic_id`, `channel`, `fetch_mode`, `target_type`, `config`, `schedule_minutes?`, `schedule_mode?`, `schedule_times?`, `enabled?`；`target_type` 为 `source_pool` / `topic_search`。未知字段、缺少必填值、类型或模式错误会明确拒绝。运行查询返回的额外元数据不能直接作为 upsert 输入。更换主题、渠道、模式、目标类型或配置会清空旧水位与条件请求元数据，避免新源被旧进度跳过。

定时模式默认 `interval`，按上次完成时间加 `schedule_minutes`（默认 360 分钟），不能填非空时刻数组。`daily` 使用本机时区，要求 1–3 个去重升序时刻，如 `"schedule_mode":"daily","schedule_times":["08:00","20:00"]`。重启时只补今天已到的最近一个时刻。该时刻起已有手动或定时运行记录（含失败）则不重复执行，下一次时间显示今天剩余或明天首个时刻。

公共配置为 `summaryIsBody`（默认 false）、`maxDetailFetches`（默认 15，0–100）、`lookbackHours`（默认 72）。详情补抓失败但列表正文可用时保留正文；没有可用正文则本轮失败，避免推进水位后丢失文章。设置 `summaryIsBody: true` 表示列表正文已足够，不再请求详情。预算只约束详情补抓，不包含列表请求、显式配置的降级请求或外部 Skill 内部请求。

| channel / fetch_mode          | 配置白名单（公共配置之外）                                                                                                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rss / api`                   | `url` 必填；RSS 2.0 / Atom，ETag 与 Last-Modified 条件请求                                                                                                                                                           |
| `v2ex / api`                  | `feed: hot / latest / node`（默认 hot）、`node`（node 模式必填）、`keywords: string[]`、`excludeKeywords: string[]`；包含词 OR，排除词优先，匹配标题+正文 |
| `hacker_news / api` | Algolia，feed 为 top（默认）、new、show、ask，query 非空时按时间搜索故事，limit 1–100 |
| `xiaoyuzhou / api,browser` | podcastUrl（https://www.xiaoyuzhoufm.com/podcast/&lt;id&gt;）或 podcastId 二选一，limit 1–100，浏览器可指定 browserEngine。解析节目页 __NEXT_DATA__，默认不补详情 |
| `podcast / api` | url 为具体节目 RSS/Atom，limit 1–100，读取单集链接、shownotes 与时长，不访问单集详情或音频 enclosure |
| `reddit / api,browser`                | `subreddit` 或 `query` 必填一个；`sort: hot / new / top / relevance`、`limit: 1–100`；browser 可选 browserEngine，在本机浏览器读取帖子列表。公共 JSON 接口可能被上游 403 拦截，归类 auth_expired，不声称匿名访问总是可用 |
| `twitter / skill`             | `query` / `account` 必须且只能一个，`limit: 1–100`；使用 twitter-cli 软件包的 CLI                                                                                                                                    |
| `xiaohongshu / skill,browser` | `query` 必填，`limit: 1–100`；推荐 browser：ego-browser 优先 → 本地 Chrome CDP 次选；`browserEngine: auto / ego / cdp` 仅 browser 模式合法；skill 使用 OpenCLI                                                                                                                                      |
| `wechat / skill`              | `urls: string[]` 非空，或 `query` + `useBuck: true`；URL 列表走统一详情预算，搜索走 WorkBuddy                                                                                                                        |
| `web_list / api,browser`      | `url` 必填；`itemSelector` 或 `useJina: true` 必填一个，browser 还支持 `browserEngine: auto / ego / cdp`；另有 `linkSelector`、`titleSelector`、`dateSelector`；CSS 模式默认取 item 内第一个链接或 item 自身链接，日期优先 datetime；Jina 模式从 Markdown 链接提取候选 |

首次按 72 小时窗口过滤已知发布日期；后续按水位增量。未知时间保留 `null`；同一时间戳允许重放，再按规范 URL 去重，防止边界漏抓。水位只推进到成功处理的有效发布日期，不使用抓取当前时间冒充发布时间，不接受未来日期推进水位。规范 URL 在库内全局唯一，跨主题重复保持最早来源护照；手动摄入可通过 `topicId` 显式移动归属。

有效空 JSON 列表可以成功返回零项。非 RSS/Atom、非 Reddit/V2EX JSON、WebList 非空响应匹配零项、结构化 CLI 字段变化均为 `schema_broken`；RSS/Atom 非空响应零 entry 也要求检查源结构。关键词过滤后零项属正常结果。`429 → rate_limited`，`401/403 → auth_expired`，网络/超时/命令缺失为 `upstream_error`。任务失败不会影响其他单次任务调用。

## 本机采集后端与桥接

Twitter 先尝试 `twitter-cli` 可执行文件，未安装时使用本机常见的 `twitter`（`pipx install twitter-cli` 安装的命令名）。调用 `search <query> --json -n <limit>` 或 `user-posts <account> --json -n <limit>`。已按本机 CLI help 与序列化代码核对命令、`author.screenName`、`createdAtISO`、metrics 与 media 字段；真实账户搜索与时间线未在测试中联网执行。

OpenCLI 调用 `opencli xiaohongshu search <query> -f json`。需要安装 OpenCLI、Chrome 扩展并在浏览器登录小红书；收到 AUTH_REQUIRED / 登录错误时返回 `auth_expired`。列表支持数组，或 `items`, `data`, `tweets`, `notes`, `results` 包装；每条优先使用完整 url/link，保留小红书 URL 中用于访问的 xsec_token。对某些仅返回 note_id 的上游会生成浏览 URL，详情可能仍需有效登录及 token。

小红书推荐 `fetch_mode: "browser"`，示例见 [xiaohongshu-job.json](examples/xiaohongshu-job.json)。默认 `browserEngine: "auto"`，先运行 PATH 中的 `ego-browser nodejs -e`（可用 `PFEED_EGO_BIN` 指定路径），仅后端未安装或未启动时降级 CDP；已返回的认证、限流和结构错误不回退。设为 `ego` / `cdp` 可强制引擎，`web_list/browser` 使用相同执行链。

CDP 复用用户已登录的本地 Chrome，`PFEED_CDP_URL` 默认 `http://127.0.0.1:9222`，仅允许回环地址。Chrome 启动示例（Chrome 的远程调试需要独立用户数据目录，首次请手动登录）：

```sh
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.pfeed-chrome"
```

遇登录弹窗、二维码、滑块或人机验证返回 `auth_expired`，请在对应浏览器手动登录或验证后重试。采集只关闭自己创建的临时标签页。`doctor.backends.ego_browser` 报告安装状态，`doctor.backends.cdp` 返回 `{ configured_url, reachable, browser? }`，仅短时探测本机，不探测站点登录态。

高级覆盖配置 `PFEED_EGO_COMMAND` 非空时优先于 `browserEngine`，保留兼容。它是**可执行程序路径**，不经 shell 执行。它负责用 ego-browser 复用登录浏览器并返回结构化结果：

```text
<executable> '{"channel":"xiaohongshu","action":"search","query":"Agent","limit":20}'
<executable> '{"channel":"web_list","action":"list","url":"https://...","itemSelector":".post","linkSelector":"a"}'
stdout: {"items":[{"canonical_url":"https://...","title":"...","body_markdown":"...","published_at":null,"media_urls":[]}]}
```

`PFEED_WECHAT_COMMAND` 可配置统一文章提取钩子：接收 `{"url":"...","action":"extract"}`，返回单个带 `body_markdown` 的文章 JSON。公众号优先提取 `#activity-name`、`#js_name`、`#js_content`、ct/create_time 与 data-src 图片；遇验证或空正文先尝试 Jina，再尝试该钩子。手动收录还会用本机 ego-browser 试读原链接，ego-browser 不可用时尝试本地 Chrome CDP。手动收录保留完整微信链接用于直连和浏览器读取，规范地址仅用于存储和去重。旧 CLI 可显式启用 buck 降级。验证页不会作为正文保存。

WorkBuddy **默认关闭**，只有 `PFEED_ENABLE_BUCK=true` 才调用 `buck submit workbuddy`，25 秒有界等待，未完成尝试 `buck cancel` 并返回可查询任务 ID，防止持续阻塞。需要已安装并授权的 buck / WorkBuddy；可运行 `buck doctor --backend workbuddy` 排查。测试使用替身，不提交真实 Agent 任务、不产生模型费用。

所有外部命令以参数数组执行、45 秒上限；HTTP 请求 15 秒上限。桥接应仅在 stdout 输出 JSON，诊断写 stderr；登录失败返回 `{"status":"auth_expired"}`，限流返回 `{"status":"rate_limited"}`，其他错误返回 `{"error":"..."}` 或非零退出。

## 打分与消费反馈

> 盲评 0–100 = 贴合主题 + 信息增量/实操干货 − 软广水文；≥70 进精选，40–69 留候选，＜40 折叠。

配置 `.env.example` 中 OpenAI 兼容地址、Key、模型名后启用 LLM。模型输入只有主题意图、最近 30 条反馈的标签/标题/备注、待评标题与正文（最多 24000 字符），不传 URL、作者、渠道、来源标签和互动量。严格验证输出 JSON、整数分数、字符串和要点数组；原话摘录必须实际出现在正文。未配 Key/模型、超时、网络/HTTP 错误、无效输出均回退确定性 heuristic。`score_reason` 公开命中数、正文长度、实操线索、营销与负面反馈扣分，`scoring_mode` 明确区分。启发式摘要使用原文首句及前四句，不声称具有模型推理能力。

`is_manual_ingest=1` 始终为 featured；重复 URL 手动收录会恢复该保护、取消 dismissed，不重复建条目。手动评分也会生成摘要/要点，得分仍保留实际数值。

## Task 2 API/UI 复用接口

统一从 `src/index.ts` 导入，无需启动 CLI：

```ts
import { FeedDB, FeedEngine, ingestUrl } from "./src/index.js";
const db = new FeedDB(); // 或 new FeedDB(':memory:')
const engine = new FeedEngine(db);
const preview = await engine.dryRunJob(jobSpec);
// { ok, status, validationIssues, samples: RawItem[<=10], stats, error?, notModified? }
const saved = db.upsertJob(jobSpec);
const run = await engine.runJob(saved.id); // 同结构，另有 runId
const { item, duplicate } = await ingestUrl({ url, topicId, note }, db);
const feed = db.feed({
  topic: topicId,
  tier: "featured",
  unread: true,
  limit: 100,
});
db.setItemState(item.id, { is_bookmarked: true }); // 自动写 positive 反馈
// db.setItemState(id, { promote: true }); // 捞进精选 + positive
// db.setItemState(id, { is_dismissed: true, dismiss_reason: '软广营销' }); // negative
// db.setItemState(id, { is_read: true });
db.close();
```

`FeedEngine` 可注入 `Runtime { fetch, command, cdpTransport? }` 和 `Record<channel, CollectorAdapter>`；适配器只有 `scan(job): Promise<ScanResult>`，补全文、预算、去重、评分、事务与账本在引擎管理。`dryRunJob` 不保存任务、条目、反馈、水位、ETag 或账本。`runJob` 会在事务中写全部条目和进度，失败保留完整失败账本。数据库迁移在构造时幂等执行，`schema_migrations` 当前版本 4，保留 v1–v3 的旧任务、运行账本、文章、反馈、设置与草稿，并检查外键。ScanResult 与 RunResult 通过 actualFetchMethod 返回成功采集时的实际方式。

`Topic` / `FetchJob` / `RawItem` / `Item` / `Score` / `RunResult` / `Stats` 均有导出类型。SQLite 的 `*_json` 字段在 `Item` 返回值中仍为 JSON 字符串；`RawItem` 的 media_urls / engagement 则为数组/对象。`Item` 的 score/scored_at 等字段在待评分状态可为 null。SQLite 布尔字段为 0/1，`FetchJob.enabled` 在查询 API 中归一为 boolean。`stats` 字段为 scanned/deduped/ingested/featured/detailFetched/skippedByWatermark，账本列使用 *_count 命名。

`setItemState` 提供消费状态更新与正负反馈的事务入口；`recentFeedback(topicId)`、`addFeedback(...)` 可用于独立反馈。负反馈反哺后续打分，不自动重评历史项目。显式主题调整时历史反馈保留原 topic_id。底层 `db.sql` 为 DatabaseSync；SQL 辅助方法仅限可信应用内部使用，不将表名或 SQL 直接暴露为用户输入。

## 验证范围

测试用本地 HTTP server、内存/临时 SQLite 和命令替身，覆盖迁移、严格白名单、规范 URL、跨次增量、ETag/304、RSS/Atom/V2EX/Reddit/WebList/公众号解析、异常分类、预算、dry-run 无污染、成功与失败账本、手动保护、负反馈、盲评与模型降级、CLI 主路径。测试不依赖公网稳定性，不能替代真实平台登录验证；doctor 会明确报告尚未探测远端与登录状态。

## 本地阅读室与手机收录

Node.js 24+ 下安装并启动完整服务：

```sh
npm install
npm run build
npm start
```

默认 `http://localhost:3737`，监听 `0.0.0.0`，控制台也会打印局域网 IPv4 地址。手机连接同一局域网，或通过已有的 Tailscale 网络访问本机 IP，即可粘贴公众号/文章链接。没有内置二维码或 Tailscale 安装步骤。可通过 `PFEED_HOST`、`PFEED_PORT` 更换监听地址；`SIGINT` / `SIGTERM` 会先停止调度、等待正在运行的请求与任务，再关闭数据库。

Web 端包含 Feed 流、手动待精读清单、主题与分数筛选、关键词搜索、收藏和反馈，以及宽屏抽屉/手机全屏精读。正文通过 React Markdown 安全渲染，不执行原始 HTML。重复收录恢复未读、取消屏蔽，并将本次收录条目置于当前待精读清单顶部；成功收录后会切回手动清单、全部层级、最近收录和仅未读，并清除搜索与收藏筛选。主动进入手动清单（或访问 `/?topic=manual`）默认全部层级、仅未读、按最近收录排序；访问 `/?topic=manual&item=<id>` 可直接打开对应文章精读抽屉；取消「仅未读」即可回看已读手动文章。手动清单查询始终使用全部层级，条目即使归入自定义主题，也可在这里找到。评分规则不因手动保护而伪造高分。

访问 `/?clip=<URL编码后的文章地址>` 或 `/clip?url=<URL编码后的文章地址>` 会预填收录框，由用户点击收录；顶部收录框与 API 也支持直接粘贴社媒分享文案，会自动提取首个有效 HTTP(S) 链接并保留原参数。主题默认「手动收录·待精读」。渠道看板支持「创建工作流」、按主题「运行整组」、查看账本、启停和删除；「智能修复」在同一个工作流助手内展示配置对比与试抓样本，确认后应用并重跑。顶部「iOS 快捷指令」提供手机接入参数与配置指引，「设置」可选择本机 Agent CLI、填写可选模型名并测试连接。

如果设置 `PFEED_ACCESS_TOKEN`，除健康检查之外的 API 都要求 `Authorization: Bearer <token>` 或 `X-PFeed-Token`。Web 会显示令牌输入页，令牌仅保存于当前浏览器 sessionStorage。未设置时局域网免鉴权；此服务不提供 HTTPS 终止。Doctor 仅在展开面板时检查本机工具，不保证平台远端或登录状态。

### 手机端一键收录文章（iOS 快捷指令 / 书签）

先在电脑运行 `npm start` 并保持服务在线，再打开 Web 顶部 **iOS 快捷指令** 查看当前可达的局域网或已有 Tailscale 地址、可一键复制的 API 参数、正则与分步配置指引。手机必须使用局域网地址（例如 `http://192.168.1.20:3737`）或电脑已有的 Tailscale IP（例如 `http://100.64.0.10:3737`），切勿填写 `localhost`。先在 iPhone Safari 打开该地址验证可连通，以下示例统一用 `http://192.168.1.20:3737`，实际使用时替换。

**推荐方式（API 直连，共享菜单与复制后运行共用同一套）**：新建名为「收进 Raincoat Feed」的 iOS 快捷指令，开启「在共享表单中显示」，接收类型选 **URL、文本、Safari 网页、文章**，无输入时选「获取剪贴板」。依次添加动作：

1. **如果**「快捷指令输入」没有任何值 → **获取剪贴板**；**否则** → 使用「快捷指令输入」；**结束如果**。
2. **匹配文本**：在「如果的结果」中用正则 `https?://[^\s<>"'`，。！？；：（）【】《》「」『』“”‘’、]+` 提取链接，接 **从列表中获取第一项**（保留原链接查询参数，兼容社媒分享文案）；若为空则 **显示提醒**「未找到链接」并 **停止此快捷指令**。
3. **获取 URL 内容**：地址设为 `http://192.168.1.20:3737/api/ingest/url`，方法选 `POST`，标头设 `Content-Type: application/json`（启用访问令牌时再加 `X-PFeed-Token: <你的访问令牌>` 或 `Authorization: Bearer <你的访问令牌>`，切勿将令牌拼进 URL），请求体选 `JSON`，字段 `url` 选上一步「来自列表的项目」（不要 URL 编码；可选 `topicId`、`note`）。
4. 连续用 **获取词典值** 读取返回的 `itemUrl`、`manualUrl`、`message`、`error`。**如果** `itemUrl` 有任何值 → **从菜单中选取**（提示填 `message`，自动区分「已收录」与「重复链接，已恢复未读」），分别接「打开这篇文章（打开 `itemUrl`）」「打开待精读列表（打开 `manualUrl`）」「完成」；**否则**若 `error` 有值则 **显示提醒** 展示真实 `error`，否则提示无法连接电脑服务，绝不在失败时误报成功。

等价联调请求如下（服务端也会自动从带分享文案的 `url`/`text` 中提取首个有效 HTTP(S) 链接）：

```sh
curl -X POST 'http://192.168.1.20:3737/api/ingest/url' \
  -H 'Content-Type: application/json' \
  -d '{"url":"推荐阅读 https://mp.weixin.qq.com/s/替换为真实文章ID"}'
```

在顶部 **iOS 快捷指令** 面板中也可本地下载未签名的 `.shortcut` 模板（纯本地生成、不上传 iCloud、不含真实令牌）。由于 iOS 15+ 禁止直接导入未签名文件，如需通过文件导入，请先在 Mac 本地执行 `shortcuts sign --mode people-who-know-me -i raincoat-feed-ingest.shortcut -o raincoat-feed-ingest-signed.shortcut` 后隔空投送至 iPhone；否则直接按上述步骤在 iPhone「快捷指令」App 内原生创建即可。

**备选方式（打开网页预填 / 书签）**：若更喜欢先在浏览器确认，可用快捷指令将编码后的文章 URL 拼到 `http://192.168.1.20:3737/clip?url=` 并打开，或在手机浏览器收藏以下书签：

```javascript
javascript:(()=>{const u=prompt('粘贴文章链接');if(u)location.href='http://192.168.1.20:3737/clip?url='+encodeURIComponent(u.trim())})()
```

支持范围与现有手动收录器保持一致：支持公开网页文章与微信公众号链接（含去重与本机浏览器兜底）；遇公众号验证页、登录墙、限流或无可提取正文时会返回真实错误，不会保存空壳文章，正常快捷指令收录不调用 Agent 或 buck。遇到提取失败可将原始链接和错误交给 Agent 按[采集工作流](docs/agent-workflow.md)诊断。

开发时分别启动两个终端：

```sh
npm run dev:api
npm run dev:web
```

Vite 默认 5173 端口，`/api` 代理至 `http://127.0.0.1:3737`；修改 API 端口时同步修改 `web/vite.config.ts` 的代理。`npm run build:web` 单独构建前端，`npm run build` 同时构建 TypeScript 服务与 `web/dist/`。`npm run typecheck` 检查前后端，`npm test` 使用临时 SQLite、本地 HTTP 和采集器替身，不依赖公网。

### 本地默认运行、按需云端同步与 `/pfeed/` 静态 PWA 托管

Personal Feed 采用统一的 **本地全量底座 + 按需云端跨端同步** 架构，不再区分「本地模式 / 云端模式」双模式切换：

- **本机运行（默认，零登录门槛）**：当同源本地后端 `/api/*` 可用（如 `http://localhost:3737` 或局域网地址）时，打开即可使用全部本地功能（Feed 流、精读与双语对照、观点卡片、播放进度、偏好档案、抓取渠道与工作流 Agent、手动收录、局域网/Tailscale iOS 快捷指令、本地 Agent/DSH 设置），启动时绝不弹出云端登录框。
- **按需连接云端同步**：在本机环境下，仅当主动点击顶部「云端同步」、在「设置」中登录跨端账号，或在「iOS 快捷指令」中选择「云端同步（离家/公网收录）」/ 签发云端 `shortcut` 令牌时，才会按需弹出登录 / 邀请码注册窗口，登录完成后无缝继续原操作。登录云端后本机全部能力保持完整可用，同时解锁 Mac Runner 心跳状态与云端 `shortcut` 令牌管理；退出云端账号后无损回退为纯本地使用。
- **远程静态托管（如 `https://rainpark.cn/pfeed/`）**：前端支持通过构建环境变量打包并托管在独立 HTTPS 子路径下，与同域 Sync Server（`https://rainpark.cn/pfeed-sync`）配合使用：

```sh
cd apps/raincoat-personal-feed
VITE_BASE_PATH=/pfeed/ \
VITE_DEFAULT_SYNC_URL=https://rainpark.cn/pfeed-sync \
npm run build:web
```

- `VITE_BASE_PATH`（默认 `/`）：控制 Vite `base`、`index.html` 资源引用与 Service Worker 注册路径；`manifest.webmanifest` 与 `sw.js` 均采用相对 scope 路径（`./`），确保根路径与 `/pfeed/` 子路径下都能正常安装 PWA，且 `sw.js` 严格跳过 `/api/*`、`/v1/*` 与 `/healthz`。
- `VITE_DEFAULT_SYNC_URL`（可选）：预填默认的 Sync Server 地址。远程静态站探测到同源无 `/api/*` 本地后端且未登录云端账号时，自然引导登录 / 邀请码注册（支持 `POST /v1/auth/register` 或已有 `client` 令牌登录）；已登录用户直接读写 `/v1/*` 数据，依赖 Mac 本机的抓取工作流与本地 CLI 设置给出清晰的远程说明。
- **隐私与令牌边界**：`client` 令牌仅保存于当前浏览器 `localStorage`；通过 `POST <syncUrl>/v1/tokens` 签发的 `scope: "shortcut"` 令牌明文**仅在签发当次内存中展示一次**供立即复制，绝不写入 `localStorage`；所有平台 Cookie、浏览器 Profile 与本地 CLI 凭据仅保留在你的 Mac 本机，绝不上云。

宿主机 Nginx 托管 `web/dist/` 静态产物示例（配合 [Sync Server README](../raincoat-personal-feed-sync/README.md) 中的 `/pfeed-sync/` 反代片段）：

```nginx
location = /pfeed {
    return 308 /pfeed/;
}

location ^~ /pfeed/ {
    alias /var/www/pfeed/; # 指向 web/dist/ 构建产物目录，结尾 / 不可省略
    index index.html;
    try_files $uri $uri/ /pfeed/index.html;

    # 避免 index.html、manifest 与 Service Worker 被长期强缓存
    location ~* ^/pfeed/(index\.html|sw\.js|manifest\.webmanifest)$ {
        add_header Cache-Control "no-cache";
    }

    # 带内容哈希的构建静态资源可长期缓存
    location ^~ /pfeed/assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
    }
}
```

## Web 内嵌专项工作流

仅用于两件事：创建抓取工作流、执行与修复抓取工作流。内嵌 Agent 直接调用本机 CLI，无 buck 依赖；日常抓取、调度与原有评分流程不调用这些本地 Agent。Web 服务关闭旧采集器的 buck 降级，即使环境中设置了旧开关也不会派单；旧 CLI 的显式 opt-in 桥接保留兼容。

创建时按渠道选择方式，首项为默认值。媒体与博客提供 RSS/API/EGO/CDP，小宇宙提供 API/EGO/CDP，海外或通用播客使用 RSS，Hacker News 和 V2EX 使用 API，Reddit 提供 API/EGO/CDP，X / Twitter 使用 CLI，小红书提供 EGO/CDP/CLI。RSS 和 web_list 只用于执行层。播客限具体节目，绝不下载音频。当前[信源数据](data/curated-sources.json)为空，按[字段规范](docs/curated-sources-schema.md)新增后即可勾选。[结构化请求示例](docs/agent-workflow.md#结构化创建与试抓契约)也适用于同步提案。

1. 打开顶部「设置」。自动选择第一个已安装的 codex / claude / agy / kimi / dsh；没有 CLI 时可选已配置的 OpenAI 兼容 API。选择 DSH 时会自动读取本机已配置的模型，按服务商分组。选中后可先「测试连接」，再点「保存设置」用于工作流。在 DSH 修改配置后点「刷新模型列表」。选择默认模型时沿用 CLI 默认配置。API 沿用 .env 的 PFEED_LLM_BASE_URL / PFEED_LLM_API_KEY / PFEED_LLM_MODEL，Key 不入 SQLite 设置、不返回客户端。
2. 打开「抓取渠道 → 创建工作流」，输入主题与关注意图，选择抓取时间（默认每天 08:00，可增至三个时间点，或按 2/6/12/24 小时间隔）和具体渠道，每行可填一个目标。选定渠道后可省略意图，再点「编译并试抓」。需求、进度和样本写入本机数据库，关闭或刷新页面后可在「抓取渠道 → 工作流草稿」继续查看。后端注入 60 秒缓存的本机通道摘要、现有主题和白名单，通常一次模型调用完成编译。任务列表数量无效时自动纠正一次。多个任务并行试抓，失败项最多定向修正两轮，已成功项不重跑。公众号使用首页手动收录。
3. 查看「工作流验货卡」中的配置、实际方式、扫描/去重/新样本数、最多 5 条真实样本（原文链接、作者、发布时间和摘要）和异常指引。少于 3 条会提示覆盖不足，零新样本或任何失败均不能上线；可以补一句话继续微调。登录失效、限流直接给人工指引并停止自纠。
4. 点击「确认上线」才在事务中创建/复用主题与写入任务。复用主题保留原意图。服务只接受本次已验货的同一份配置；草稿可跨服务重启恢复，试抓样本有效期 15 分钟，超时可从同一草稿重新试抓。服务异常退出导致编译中断时，可打开草稿并重新开始。上线后可点击「运行整组」，逐渠道结果与账本隔离，手动、整组与调度共用单任务锁。
5. 对结构异常、连续三次空列表、低精选率或其他需要主动优化的任务点「智能修复」。登录/限流不调模型；其他情况提交配置、主题意图、最近 5 次失败账本、最近运行摘要和最多 5 个低分标题，生成最小补丁并立即试抓。配置前后对比和样本确认后，点「应用并重跑」。修复不会自动修改采集器源码。

Provider 使用参数数组 spawn，不经 shell。Codex 使用 read-only sandbox，并关闭 MCP、hooks、plugins、apps 与 shell 工具；Claude 使用空 tools、严格空 MCP 与 safe-mode；agy 使用 plan + sandbox、关闭内置工具/MCP 并禁用斜杠命令；Kimi 使用本应用的空工具、空子 Agent 定义与显式空 MCP。DSH 使用 headless profile、临时只读权限配置层与本应用的空工具执行器，所有工具派发均被拒绝；临时配置重新启用 DSH 官方 credentials 插件，以复用 Models 页面为当前模型 Provider 配置的凭据，不读取或复制 Key，也不修改用户 profile。从列表选中的 DSH 模型会把服务商和模型一起应用到本次运行。留空沿用 headless 默认值，手填模型名沿用 headless 默认服务商。Kimi 某些版本额外加载全局插件，检测到插件时会拒绝调用，需使用无插件配置或切换 Provider。需要支持这些安全参数的 CLI 版本；不支持时返回错误，不会退回可写模式。提示中已有完成推理所需事实，不需要 Agent 读取源码或数据库。

DSH 返回缺少凭据时，表示当前模型路由没有可用 API Key；连接测试会继续使用 DSH 官方 credential store 解析 Models 页面为该 Provider 配置的 Key。无效 Key、账户额度不足和限流会分别显示为授权失败或限额/限流，不会误报为完全没有配置凭据。`DEEPSEEK_API_KEY` 仍可由 DSH 按官方机制从启动环境读取。

模型调用默认 90 秒、连接测试 30 秒；超时终止 CLI 进程组或取消 HTTP 请求。连接测试只验证该 Provider 本机登录与连通性，通道安装状态不代表社交账号已经登录。创建/修复中的网络访问来自后端试抓；离线自动化测试使用命令替身与本地 HTTP，不调用真实模型或社交账号。

## HTTP API

`createAppServer({ db, engine?, runtime?, staticDir?, enableScheduler?, accessToken? })` 从 `src/server/index.ts` 或 `src/index.ts` 导出，返回原生 Node HTTP server，另有 `scheduler` 与异步 `shutdown()`。默认启用调度器；测试可传 `enableScheduler: false`。`shutdown()` 等待任务和 HTTP 请求完成，但由调用者关闭数据库，便于嵌入宿主复用；`src/server/main.ts` 负责信号与数据库生命周期。

| 方法 / 路径                  | 返回与用途                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /api/health`            | `{ ok: true }`，不鉴权                                                                              |
| `GET /api/briefing`          | 评分规则、未屏蔽条目的精选/候选/手动未读/全部未读/收藏统计、渠道健康、更新时间                      |
| `GET /api/topics`            | 主题数组                                                                                            |
| `GET /api/feed`              | 条目数组；支持 `topic`, `manualOnly=1`, `tier=featured / candidate / all`, `unread=1`, `bookmarked=1`, `sort=score / latest / recent`, `q`, `limit`, `offset` |
| `GET /api/items/:id`         | 完整正文及解析后的 `key_points`, `media_urls`, `engagement`                                         |
| `PATCH /api/items/:id/state` | `is_read`, `is_bookmarked`, `is_dismissed`, `dismiss_reason`, `promote`；通过数据库统一反馈事务更新 |
| `POST /api/ingest/url`       | `{ url / text, topicId?, note? }`（支持含分享文案的首个有效 HTTP(S) URL 提取）→ `{ ok: true, status, duplicate, message, title, extractedUrl, itemUrl, manualUrl, item }` |
| `GET /api/jobs`              | 全部任务，附最近 5 次账本、`lastRun`, `lowSnrWarning`, `nextRunAt`, `running`                       |
| `POST /api/jobs/:id/run`     | `{ result, job }`；正在执行返回 409；上游采集失败仍返回 200，并在 `result.ok=false` 与账本中解释    |
| `PATCH /api/jobs/:id`        | 仅接受 `{ enabled: boolean }`                                                                       |
| `DELETE /api/jobs/:id`       | 删除任务及其账本，保留文章；运行中返回 409                                                          |
| `GET /api/jobs/:id/runs`     | 最近最多 100 条账本                                                                                 |
| `GET /api/doctor`            | 本机后端体检，无凭据输出                                                                            |
| `GET /api/settings` | 当前 agent_provider、agent_model、agent_model_provider 与 CLI 安装/配置状态，无 Key |
| `GET /api/settings/dsh-models` | `{ models: [{ provider, providerName, id, name }] }`，仅读取 DSH 中显式配置的模型和模型路由 |
| `GET /api/settings/ios-shortcut` | 手机可达的局域网/Tailscale 地址列表、API 参数、正则与鉴权状态（不含真实令牌） |
| `GET /api/settings/ios-shortcut/template` | 本地生成未签名 `.shortcut` XML plist 模板（拒绝 localhost，不含真实令牌） |
| `PATCH /api/settings` | 仅接受 agent_provider、agent_model、agent_model_provider |
| `POST /api/settings/test-agent` | { provider?, model?, modelProvider? } → { ok, provider, model, latencyMs, message, status? } |
| `GET /api/workflows/catalog` | 分组渠道、方式、本机就绪状态与已启用的信源 |
| `GET /api/workflows/drafts` | 未上线草稿列表 |
| `POST /api/workflows/drafts` | `{ prompt?, structured? }`，保存草稿并在后台开始编译，返回 202 |
| `GET /api/workflows/drafts/:id` | 草稿进度、原始需求和已完成的试抓结果 |
| `POST /api/workflows/drafts/:id` | `{ feedback? }`，微调、重试失败编译或重新试抓原提案 |
| `POST /api/workflows/drafts/:id/commit` | `{}`，确认已验货草稿并在同一事务中移除草稿 |
| `POST /api/workflows/propose` | { prompt?, structured?, previousPlan?, feedback? } → { steps, plan: { topic, jobs }, previews, needsAuthHints }；不落盘 |
| `POST /api/workflows/commit` | 原样提交已确认的 { topic, jobs } → { topics, jobs, topicId }；事务落盘，配置未验货/过期返回 400，运行中返回 409 |
| `POST /api/workflows/run` | { topicId } → { results: [{ jobId, name, result, ledger, hint }], summary }；所有启用任务并行，失败隔离 |
| `POST /api/jobs/:id/repair` | { userHint? } → guidance 或 proposal（before/after/patch/plan/previews/proposalId）；{ apply:true, runNow:true, proposalId } 确认应用并运行，也可提交返回的 plan 到 commit |

Feed 默认精选、分数优先，按 `COALESCE(score,-1) DESC, COALESCE(published_at,created_at) DESC` 排序；`sort=latest` 仅按发布/创建时间排序；`sort=recent` 按 `updated_at DESC, created_at DESC` 排序（手动待精读清单默认使用）。`q` 是标题/摘要/正文的字面关键词匹配（SQLite 内置大小写规则），`limit` 默认 100、最多 500，`offset` 从 0 开始。所有列表隐藏已屏蔽条目，手动视图通过 `manualOnly` 保留已移到其他主题的手动文章。精选/候选统计含已读条目，待精读只计未读。低信噪比提醒取最近 5 次运行，累计新入库至少 20 条且精选率低于 5%。暂停时 `nextRunAt=null`，从未运行的启用间隔任务视为立即到期。

API 错误格式为 `{ ok:false, status:"error", error:中文说明, message:中文说明 }`，无效输入 400、缺少令牌 401、未知资源 404、任务冲突 409、摄入上游失败 502。JSON 请求最大 64 KiB；未找到的前端路由回退到 `index.html`。
