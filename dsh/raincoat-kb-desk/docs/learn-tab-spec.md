# 学习 tab 改版：需求与交互方案（v1，已被 v2 取代）

> 现行方案见 `docs/learn-tab-v2-spec.md`（2026-12-02 v1.0 冻结）。本文件保留 0.10.0 的实现依据。

> 开发用文档，不进 vault，也不在 `package.json` 的 `files` 里。
> 插件：`@local/raincoat-kb-desk`，当前 0.9.8，本次改版发 0.10.0。
> 定稿：2026-12-01。第 2 节的决策都经用户逐条确认，实现时不要改；第 13 节是实现时允许自行决定的部分。

## 目录

1. 要做什么
2. 已定决策
3. 概念与状态
4. 信息结构
5. 交互方案
6. 文件与数据
7. 原文入库与自动摄入
8. 模型调用
9. 接口
10. 边界情况
11. 代码改动范围与分期
12. AGENTS.md 修改
13. 实现时可自行决定
14. 验收

---

## 1. 要做什么

学习 tab 从「读一篇 + 聊一篇 + 存成 Inbox 笔记」改成四步：

1. **标记**：读一篇 URL 内容时，点段落或段内某几句，存成一条标记，可选附一句想法。
2. **讨论**：每条标记有自己的讨论线程。用户补充想法，LLM 结合原文和已有 wiki 接着聊。
3. **收成观点**：LLM 起草一句观点，用户确认或修改后保存，挂到一个或几个主题上。
4. **回看**：按主题归类、主题内按时间排，看过往观点怎么变。

它补充个人知识库：原文进 `00 raw/` 并自动走摄入（summary、concept 增量），学习 tab 额外沉淀「我对这段内容的判断」。

不做：全文摘要、相关推荐、提醒和欠账统计、多人协作、离线编辑。

## 2. 已定决策

| # | 问题 | 决定 |
|---|------|------|
| D1 | 宿主 | 复用 raincoat-kb-desk，改版现有「学习」tab |
| D2 | 设备 | 手机和 Mac 都要用，窄屏必须完整可用 |
| D3 | 入口 | 第一版只做「在 tab 里粘贴链接」；iOS 分享、微信 bot 是后续 |
| D4 | 自动初稿 | 去掉「打开就出四问初稿」；LLM 只在标记线程里开口 |
| D5 | 标记粒度 | 默认点选整段；可在段内选一句或连续几句 |
| D6 | 标记内容 | 引文 + 可选一句想法；录入不强制任何字段 |
| D7 | 讨论粒度 | 每条标记一个线程 |
| D8 | 讨论上下文 | 这段原文 + 整篇文章 + 相关 wiki 页 3–5 页（关键词匹配，不做向量检索） |
| D9 | 讨论产物 | 收成一句用户确认过的观点；回看只看观点 |
| D10 | 主题 | 确认观点时 LLM 推荐主题（优先已有 concept 页），用户接受或改 |
| D11 | 回看 | 按主题归类，主题内按时间排 |
| D12 | 原文入库 | 一篇文章打下第一条标记时，原文直接写进 `00 raw/`，不经 Inbox |
| D13 | 自动摄入 | 原文入库后**自动排进摄入队列**，生成 summary 和 concept 增量 |
| D14 | 存储位置 | 标记、线程、观点写在 `02 outputs/learning/` |
| D15 | concept 反链 | 观点挂到 concept 页时，在该页「相关链接」加一行「我的观点」，不改线上区 |
| D16 | 旧功能 | 去掉「沉淀进知识库」按钮、四问初稿、三个快捷提问按钮、`/learn/save` |
| D17 | 文档 | 本 spec 只给插件开发用，不进 vault |

## 3. 概念与状态

### 3.1 对象

| 对象 | 含义 | 标识 |
|------|------|------|
| 文章 | 一个 URL 抓到的正文 | 规范化 URL（`urlKeys` 的第一个 key） |
| 学习文件 | 一篇文章的全部标记、线程、观点 | `02 outputs/learning/{YYYY}/{MM}/{slug}.md` |
| 标记 Mark | 一段引文 + 可选想法 + 线程 + 观点 | `M-{YYYYMMDD}-{HHmmss}-{rand4}` |
| 消息 | 线程里的一条发言 | 线程内序号 |
| 观点 Claim | 一句确认过的判断，挂若干主题 | `{markId}#C{n}`，n 从 1 递增 |
| 主题 Topic | 观点的归类 | 已有 concept 页的 vault 相对路径（去 `.md`），或 `new:{名字}` |

### 3.2 标记状态

| 状态 | 符号 | 含义 | 进入条件 |
|------|------|------|---------|
| `marked` 已标记 | ○ | 只有引文和可选想法 | 创建标记 |
| `discussing` 讨论中 | ● | 线程里至少有一轮问答 | 第一条消息的回复完成 |
| `concluded` 已成观点 | ◆ | 有一条未被取代的观点 | 确认观点 |

- 状态只前进，除非：删除当前观点且没有旧版本时，回到 `discussing`（有消息）或 `marked`（无消息）。
- 已成观点后仍可继续讨论，状态保持 ◆。
- 颜色：○ 用次级文字色，● 用品牌色，◆ 用成功色（沿用插件现有 CSS 变量）。

### 3.3 文章的入库与摄入状态

| 状态 | 显示 | 判定 |
|------|------|------|
| `unsaved` | 未入库 | 没有对应 raw |
| `queued` | 摄入排队中 | 有 raw，队列里有 `queued` 任务 |
| `running` | 摄入中 | 队列任务 `running` 或 `proposal` |
| `ingested` | 已摄入 · S-xxxx | 有 summary 的 `source` 指向这份 raw |
| `failed` | 摄入失败 · 重试 | 最近任务 `failed`，没有 summary |

「已摄入」只看 summary 是否存在，不看 raw 的 frontmatter（raw 不可变，不回写状态）。

## 4. 信息结构

学习 tab 顶部三段切换：

```
[ 阅读 ]  [ 标记 · 12 ]  [ 观点 · 30 ]
```

- **阅读**：打开文章、打标记、进线程。
- **标记**：跨文章的标记清单，默认只显示未完成（○ + ●），角标数字也是未完成数。
- **观点**：按主题看已确认观点，角标是有效观点总数。

切换视图不丢阅读位置：阅读视图记住当前文章、滚动位置和打开的线程，切回来恢复。状态存在组件内存里，刷新页面后从 URL 参数恢复（见 5.9）。

## 5. 交互方案

断点：`≥1080px` 为宽屏（双栏），`<1080px` 为窄屏（单栏 + 抽屉）。

### 5.1 阅读 · 空状态

```
┌──────────────────────────────────────────────┐
│ [阅读] [标记·12] [观点·30]                     │
│ ┌──────────────────────────────┐ [打开]       │
│ │ 粘贴文章链接                   │              │
│ └──────────────────────────────┘              │
│ 打开剪贴板里的链接：mp.weixin.qq.com/s/…        │
│                                              │
│ 最近读过                                      │
│  Muse 解封谈判与 B2A 经济   11-30  ○2 ●1 ◆1    │
│  实测「小豆」               11-29  ○5          │
│  查看全部 →                                   │
└──────────────────────────────────────────────┘
```

- 回车或点「打开」。按钮在抓取中显示「抓取中…」并禁用。
- 输入框获焦时尝试 `navigator.clipboard.readText()`；读到 http(s) 链接且与输入框不同，显示「打开剪贴板里的链接」一行；读取失败或无权限时不显示，不报错。
- 「最近读过」显示最近 8 篇有学习文件的文章，按最近一次标记时间倒序，右侧是三种状态计数（为 0 的不显示）。「查看全部」切到标记视图并选「全部」。
- 点「最近读过」的文章：正文从 raw 读，不发网络请求。

### 5.2 阅读 · 抓取结果

| 情况 | 表现 |
|------|------|
| 正常 | 进入阅读视图 |
| 已有 raw（之前摄入过或学过） | 进入阅读视图，正文用 raw 的段落（见 6.4），标题下显示入库状态 |
| `thin`（正文 < 400 字） | 进入阅读视图，顶部黄条「正文没抽到多少，可能是登录墙或 JS 渲染页。原文视图可以看，但不能打标记。」 |
| 抓取失败 | 停在空状态，输入框下方红字显示错误，保留输入 |
| 非 http(s) / 非网页 | 同上，用接口返回的错误文案 |

### 5.3 阅读 · 宽屏

```
┌────────────────────────────────┬─────────────────────┐
│ 标题                            │ 本篇标记 4            │
│ 站点 · 作者 · 日期 · 42 段        │ [全部] [未完成]        │
│ builder ▾ · 已摄入 S-2135 ↗      │                     │
│ [阅读视图] [原文]                 │ ● 第 3 段             │
│────────────────────────────────│ 「Uber 万圣节那周……」  │
│ 段落 1 ……                       │ 我：渗透率其实为零？    │
│                                │                     │
│ ▌段落 3 ……              ②       │ ○ 第 3 段             │
│                                │ 「只有 4 单」          │
│ 段落 5 ……（选中，背景高亮）        │                     │
│ ┌────────────────────────────┐ │ ◆ 第 9 段             │
│ │ [标记] [标记并写一句] [选句]  │ │ 瓶颈是用户没有换……      │
│ └────────────────────────────┘ │                     │
│ 段落 6 ……                       │                     │
└────────────────────────────────┴─────────────────────┘
```

**头部**

- 第一行标题，第二行元信息，第三行 space 与入库状态（未入库时第三行不显示）。
- space 下拉只在「可改」时可点（见 7.4），否则显示为纯文本并带提示「已摄入，不能改 space」。
- 入库状态见 3.3；`ingested` 时 S-xxxx 可点，打开 Obsidian 链接；`failed` 时显示「重试」按钮。
- 「原文」视图是 iframe，不能打标记；切到原文时右栏照常显示。

**正文**

- 段落沿用现有 `kbd-para` 样式。悬停时浅色背景，光标为指针。
- 点段落：该段选中（背景高亮），段落下方出现浮条。再点同一段或按 Esc 取消选中。点另一段直接切换。
- 浮条动作：
  - `标记`：立即保存，浮条消失，段落出现色条，右栏新增一项并短暂高亮。
  - `标记并写一句`：浮条变成单行输入框 + 「保存」，回车保存，Esc 回到浮条。输入框最多 200 字。
  - `选句`：该段按句切成块（规则见 6.5），每块可点选，选中块加下划线；要求连续，点不连续的块时以它为新的起点重新选。浮条变为「标记这 N 句」「标记并写一句」「取消」。
  - 段落已有标记时，浮条第一个位置多一个「打开标记（N）」，N=1 时直接打开线程，N>1 时右栏滚到该段的标记并高亮。
- 原生划选（仅宽屏）：在一段内拖选，`mouseup` 时若选区非空且起止都在同一 `kbd-para` 内，弹出浮条，动作为「标记选中文字」「标记并写一句」。跨段时浮条显示「一次只能标一段之内」，2 秒后消失。选区引文按原文字符偏移存。
- 已标记段落：左侧 3px 色条，颜色取本段最高状态（◆ > ● > ○）；右上角小圆角数字为本段标记数（≥2 才显示）。
- 精确选句的标记：对应句子加同色下划线。

**右栏**

- 列表项：状态符号 + 「第 N 段」，下面引文前 60 字，再下面「我：」+ 想法前 40 字；◆ 的项改为显示观点前 60 字。
- 筛选「全部 / 未完成」，默认全部。
- 点一项：右栏切成线程（5.5），左栏滚到对应段并闪一下（背景 600ms 渐隐）。
- 空列表：「点任意一段开始标记」。

### 5.4 阅读 · 窄屏

```
┌─────────────────────────┐
│ [阅读] [标记·12] [观点]   │
│ 标题                     │
│ builder · 已摄入 · ○2 ●1 │
│─────────────────────────│
│ 段落 1 ……                │
│ ▌段落 3 ……   ②           │
│ 段落 5 ……（选中）          │
│                         │
│─────────────────────────│
│ [标记] [写一句] [选句] [×] │  ← 选中时
│ 本篇 4 条 ▴               │  ← 常驻
└─────────────────────────┘
```

- 单栏，只显示原文。头部第三行合并 space、入库状态和计数，点它展开完整头部（含 space 下拉和「原文」切换）。
- 选中段落时底部出现固定动作条，`×` 取消选中；动作同宽屏，「写一句」把动作条换成输入框，键盘弹起时动作条跟随（用 `visualViewport` 处理）。
- 不支持原生长按划选，精确选句只走「选句」。
- 「本篇 N 条」点开是底部抽屉，高度 85vh，顶部有拖拽条和「收起」；内容同宽屏右栏，点一项进入线程，线程也在抽屉里，顶部「← 本篇标记」。
- 抽屉打开时背景正文不可滚动；从线程点「跳到原文」时先收起抽屉再滚动并闪段。

### 5.5 标记线程

```
┌──────────────────────────────────────┐
│ ← 本篇标记             ● 讨论中   [⋯]   │
│ ┃「Uber 万圣节那一周……只有约 500 单」     │
│ ┃ 第 3 段 · 跳到原文                    │
│ 我的想法：渗透率是不是其实接近零？  [编辑]  │
│ ◆ 观点：瓶颈是用户没有换路径的理由  [修改]  │  ← 有观点时
│──────────────────────────────────────│
│ 我  10:15                             │
│ ……                                    │
│ 教练  10:15                           │
│ ……                                    │
│ 参考了：Muse（Meta 个人智能体）· B2A 经济  │
│──────────────────────────────────────│
│ ┌──────────────────────────┐ [发送]   │
│ │ 先说说你怎么看这段            │          │
│ └──────────────────────────┘          │
│                         [收成观点]      │
└──────────────────────────────────────┘
```

- 顶部固定：引文（最多 4 行，超出可展开）、位置、想法、当前观点。
- `[编辑]` 想法：原地变输入框，失焦或回车保存，空字符串表示删除想法。
- `[⋯]` 菜单：「删除这条标记」（有消息或观点时二次确认：「这条有 N 条讨论和 1 条观点，删除后不可恢复」）。
- 消息列表：「我」/「教练」，带时间（HH:mm，跨天显示 MM-DD HH:mm）。每条教练回复下方一行「参考了」，列出这一轮带给模型的 wiki 页，点开 Obsidian 链接。
- 输入框：无消息时占位「先说说你怎么看这段」，有消息时「补充你的想法，或追问」。`Cmd/Ctrl+Enter` 发送，最多 2000 字。
- 发送中：按钮显示「生成中…」，流式显示回复，可点「停止」中断（中断时已收到的部分保留为一条消息，末尾标「（已中断）」）。
- 发送失败：用户消息保留，下方红字错误 + 「重试」，不写入文件。
- LLM 不主动开场。
- 「收成观点」随时可点，包括零消息（只根据引文和想法起草）。生成中禁用发送。

### 5.6 收成观点

点「收成观点」，线程底部展开确认卡（窄屏占满抽屉底部）：

```
┌──────────────────────────────────────┐
│ 观点（可直接改）                        │
│ ┌──────────────────────────────────┐ │
│ │ 国外 PA 的瓶颈不在 App 权限，而在用户  │ │
│ │ 没有换路径的理由：简单操作自己点更快。  │ │
│ └──────────────────────────────────┘ │
│ 主题                                  │
│ [✓ C-013-Personal-Agent] [ B2A 经济 ]  │
│ [+ 其他主题…]                          │
│ 起草依据：你的想法 + 3 轮讨论             │
│ [重新起草]        [取消]  [确认保存]     │
└──────────────────────────────────────┘
```

- 打开时调用起草接口，期间文本框显示骨架占位，按钮禁用。失败时文本框为空可手写，提示「起草失败，可以直接写」。
- 观点文本 1–300 字，空时「确认保存」禁用。
- 主题候选最多 3 个，第一个默认勾选，可多选，至少选 1 个才能保存。候选标签显示 concept 页标题；新主题显示为虚线框 + 「新」。
- 「其他主题…」打开搜索框：实时搜 concept 页标题（三个 space 都搜，标出 space），回车且无匹配时作为新主题加入。
- 「重新起草」只重写观点文本和候选主题，保留用户手动加的主题。
- 「确认保存」：写学习文件和 concept 反链；卡片收起，线程顶部出现 ◆ 观点行。保存失败时卡片保持打开并显示错误。
- **修改观点**：线程顶部 `[修改]` 打开同一张卡，文本和主题预填当前值，不自动起草（可点「重新起草」）。保存时旧观点标为 `superseded`，新观点 n+1。
- 删除观点：卡片里「删除这条观点」（仅修改时出现），二次确认；删除当前观点后，上一版（若有）恢复为当前。

### 5.7 标记视图

```
┌─────────────────────────────────────────┐
│ [阅读] [标记·12] [观点·30]                 │
│ [未完成 12] [已标记 9] [讨论中 3] [已成观点 30] [全部] │
│                                         │
│ Muse 解封谈判与 B2A 经济   builder  11-30  │
│   ○ 第 2 段「Amazon 要求 Meta……」           │
│   ● 第 3 段「B2A 的意思是……」  我：这和……     │
│ 实测「小豆」               builder  11-29  │
│   ○ 第 7 段「三层主动性……」                 │
│ 加载更多                                  │
└─────────────────────────────────────────┘
```

- 按文章分组，文章按最近一次标记时间倒序，组内按原文顺序；每次加载 20 篇。
- 点文章标题：进阅读视图打开该文章。点一条标记：进阅读视图并直接打开该线程。
- 空状态：未完成为空时显示「没有没想完的标记」。

### 5.8 观点视图

```
┌──────────────────┬───────────────────────────┐
│ 主题               │ C-013-Personal-Agent  ↗   │
│ builder           │ builder · 4 条观点          │
│  Personal-Agent  4│                           │
│  B2A 经济        2│ 12-01  国外 PA 的瓶颈不在……   │
│ acg               │   ↳ Muse 解封谈判 · 线程     │
│  品牌-泡泡玛特   1│ 11-22  国内有超级 App，缺……   │
│ 未建页主题         │   ↳ 怪哥公众号 · 线程        │
│  内容飞轮        1│   改过 1 次 ▾               │
└──────────────────┴───────────────────────────┘
```

- 左栏：已有 concept 页的主题按 space 分组，组内按观点数倒序；最后是「未建页主题」。
- 右栏：主题标题（concept 页可点 ↗ 打开 Obsidian），下面观点时间线，按确认时间倒序。每条：日期、观点全文、出处行（文章标题 → 阅读视图，「线程」→ 打开线程）。
- 有旧版本的观点显示「改过 N 次 ▾」，展开后按时间列出旧版本（灰色）。
- 一条观点挂多个主题时，在每个主题下都出现。
- 窄屏：左栏是一级页面，点主题进二级页面，左上「← 主题」返回。
- 不做搜索、主题改名、合并；新主题以后被建成 concept 页时不自动迁移（见 13）。

### 5.9 URL 参数

面板路由上带查询参数，刷新可恢复：`?tab=learn&view=read&doc={学习文件路径}&mark={markId}`；`view=marks&filter=open`；`view=claims&topic={key}`。只读取这些参数，不做历史栈管理。

## 6. 文件与数据

### 6.1 学习文件

路径：`02 outputs/learning/{YYYY}/{MM}/{slug}.md`。`YYYY/MM` 是第一条标记的日期，`slug` 与 raw 文件同名。

```markdown
---
title: 亚马逊与 Meta 的 Muse 解封谈判与 B2A 经济
type: learning
space: builder
source_url: https://mp.weixin.qq.com/s/xxxx
raw: 00 raw/builder/2026/12/amazon-muse-b2a-economy.md
summary: 01 wiki/builder/summaries/S-2135-amazon-muse-b2a-economy.md
created: 2026-12-01
last_updated: 2026-12-01
mark_count: 3
claim_count: 1
tags: [learning]
---

# 亚马逊与 Meta 的 Muse 解封谈判与 B2A 经济

> 原文：[[00 raw/builder/2026/12/amazon-muse-b2a-economy]]

## M-20261201-101200-a3f9

<!-- kbd-mark {"id":"M-20261201-101200-a3f9","status":"concluded","para":3,"range":[0,42],"created":"2026-12-01T10:12:00+08:00","updated":"2026-12-01T10:30:00+08:00"} -->

> Uber 万圣节那一周……第三方智能体完成的外卖订单只有约 500 单。

**我的想法**：渗透率是不是其实接近零？

### 观点

<!-- kbd-claim {"id":"C2","topics":["01 wiki/builder/concepts/C-013-Personal-Agent"],"confirmed":"2026-12-01T10:30:00+08:00"} -->
国外 PA 的瓶颈不在 App 权限，而在用户没有换路径的理由。

<!-- kbd-claim {"id":"C1","topics":["01 wiki/builder/concepts/C-013-Personal-Agent"],"confirmed":"2026-12-01T10:20:00+08:00","superseded":"2026-12-01T10:30:00+08:00"} -->
~~国外 PA 订单少是因为权限没开。~~

### 讨论

<!-- kbd-msg {"role":"user","at":"2026-12-01T10:15:00+08:00"} -->
**我**：……

<!-- kbd-msg {"role":"assistant","at":"2026-12-01T10:15:20+08:00","related":["01 wiki/builder/concepts/Muse（Meta-个人智能体）"]} -->
**教练**：……
```

规则：

- 学习文件是唯一真源；Obsidian 里可读，注释 JSON 只给插件解析。
- 标记按原文顺序排列（`para` 升序，同段按 `range[0]`），不是按创建时间。
- `para`：段落序号，从 0 开始，按 6.4 的切分规则对 raw 正文计算。`range`：段内字符偏移 `[start, end)`；整段标记时为 `null`。
- 引文块必须是原文原样（多行时每行加 `> `），重新定位依赖它。
- 当前观点排最前，旧观点在后并用删除线；`claim_count` 只数当前观点。
- 消息的正文是注释下一行开始到下一个 `<!-- kbd-` 或下一个 `## `/`### ` 为止，保留用户原文的换行。
- 插件写文件时整份重写（读 → 改内存结构 → 序列化 → 原子写临时文件后 rename）。用户在 Obsidian 里手改学习文件时，只保证注释和标题结构不被破坏的情况下可读回；解析失败的块保留原文，界面显示「这条标记格式损坏」，不再写回该文件，直到修好。
- frontmatter 的 `summary` 在摄入完成后由插件补上（见 7.3）。

### 6.2 索引缓存

`~/.dsh/raincoat-kb-desk/learn-index.json`：

```json
{
  "version": 1,
  "files": {
    "02 outputs/learning/2026/12/amazon-muse-b2a-economy.md": {
      "mtime": 1764556800000,
      "title": "…", "url": "…", "space": "builder", "raw": "…", "summary": "…",
      "lastMarkAt": "2026-12-01T10:12:00+08:00",
      "marks": [{ "id": "…", "status": "concluded", "para": 3, "quote": "前 80 字", "thought": "前 40 字", "claim": "当前观点全文", "topics": ["…"], "confirmed": "…", "history": 1 }]
    }
  }
}
```

- 每次接口请求前按 mtime 增量刷新：只重新解析 mtime 变化的文件，删掉已不存在的文件。
- 索引文件缺失或 `version` 不符时全量重建。全量重建只扫 `02 outputs/learning/`。
- 两个实例（桌面 app 与 `co.dsh.web`）共用这份缓存，写缓存用临时文件 + rename，读到损坏 JSON 就当缺失重建。

### 6.3 ID

- 标记：`M-{YYYYMMDD}-{HHmmss}-{4 位 base36 随机}`，本地时区。
- 观点：同一标记内 `C1`、`C2`…，永不复用。
- 全局引用观点用 `{markId}#{claimId}`。

### 6.4 段落：抓取与 raw 的一致性

阅读视图的段落必须和 `para` 序号的计算方式一致，规则：

- 文章已有 raw 时，阅读视图**一律用 raw 的段落**，不管是哪条管道写的 raw。
- raw 段落切分（`rawParagraphs(body)`）：去掉 frontmatter；去掉第一个 `# ` 标题行；去掉以 `> 抓取于`、`> [Source:`、`> 原文：` 开头的行；按 `\n{2,}` 切段；每段 trim，丢弃空段；Markdown 图片行 `![...](...)` 丢弃；其余 Markdown 标记原样保留（显示时不渲染）。
- 学习 tab 写 raw 时，正文是抓到的段落用 `\n\n` 连接，保证 `rawParagraphs` 切回来的段落与抓取结果逐一相同。
- 文章还没有 raw 时，阅读视图用抓取结果；第一条标记时写 raw，之后的 `para` 都对 raw 计算，二者一致。
- 抓取时发现 raw 已存在（去重命中），`/learn/article` 直接返回 raw 的段落，不返回抓取结果，所以用户从第一条标记起就在 raw 段落上操作。

### 6.5 句子切分

`splitSentences(text)`：在 `。！？；!?;` 之后切，紧随的右引号/右括号（`”’」』）)`）并入前一句；英文 `.` 后跟空格且下一个字符为大写或数字时切；最短 4 字，短于 4 字的并入前一句；返回每句的 `[start, end)` 偏移。切分只用于界面选择，存储只存偏移，所以规则以后可以改。

### 6.6 重新定位

打开学习文件时，对每条标记：

1. 取 raw 第 `para` 段，若 `range` 为空则比对整段与引文；否则比对 `range` 对应文本与引文。相同 → 定位成功。
2. 不同 → 在全部段落里找包含引文的段（取第一个），更新 `para`/`range`，写回文件。
3. 找不到 → 标记照常显示在右栏，标「原文已变化」，左栏不画色条；点它时只打开线程，不跳原文。

### 6.7 写入路径与提交

- 新增写入路径：`02 outputs/learning/`，以及（已有的）`00 raw/`、`01 wiki/`。
- `lib/watcher.js` 的 `WRITE_PATHS` 加 `02 outputs/learning`，自动闭环的提交会带上学习文件。
- 「提交并推送」按钮同样带上。学习操作本身不触发 git 提交，由 watcher 下一轮提交。
- 提交信息沿用 watcher 的格式。

## 7. 原文入库与自动摄入

### 7.1 第一条标记时

`POST /learn/marks` 在文章还没有 raw 时，按顺序执行（任一步失败则整体失败，已写的 raw 不回滚，下次重试会通过去重复用）：

1. 去重：`localIngestIndex(root)` 按 URL 查 raw。命中 → 用它，不写新 raw，跳到第 4 步。
2. 判定 space（见 7.4），生成 slug：`slugify(title)`，与 `00 raw/{space}/` 下已有文件重名时加 `-2`、`-3`。
3. 写 raw：`00 raw/{space}/{YYYY}/{MM}/{slug}.md`

   ```yaml
   ---
   title: …
   space: builder
   platform: wechat | x | xiaohongshu | web   # 按 host 判断
   source_url: <原始 URL>
   canonical_url: <规范化 URL>
   ingested_at: <ISO 时间>
   captured_at: YYYY-MM-DD
   published_at: <抓到的发布时间或空>
   author: <抓到的作者或空>
   parser: kb-desk-learn
   status: parsed
   tags: [ingest/kb-desk, ingest/learn]
   ---

   # 标题

   段落 1

   段落 2
   …
   ```

   之后插件不再修改这个文件。
4. `01 wiki/log.md` 追加 `## [YYYY-MM-DD] triage:{space} | 标题 → raw（学习 tab 直接入库）`（去重命中时不追加）。
5. 创建学习文件并写入这条标记。
6. 若这份 raw 还没有 summary 且队列里没有它的活跃任务，入队摄入（7.2），不等待结果。
7. 返回标记、学习文件路径、raw 路径、入库状态。

后续标记只做第 5 步（追加）。

### 7.2 摄入任务

现有队列只处理 Inbox 文件（`proposeTriage` 读 Inbox，`applyTriage` 写 raw、写 summary/concept/索引/log、删 Inbox）。改造为支持两种来源：

- 队列任务加字段 `origin: 'inbox' | 'raw'`，缺省 `inbox`，兼容旧的 `triage-jobs.json`。
- `enqueue` 接受 `{ path, title, origin: 'raw' }`。
- `proposeTriage(ctx, root, path, { origin })`：`origin=raw` 时读 raw 文件；提示词追加一句「这篇原文已经入库，decision 固定为 raw，space 固定为 {space}」；返回后强制 `decision='raw'`、`space=raw 所在 space`、`slug=raw 文件名`。
- `applyTriage`：`origin=raw` 时
  - 跳过写 raw（`rawRel` 直接取任务路径）和 idea 分支；
  - summary 的来源和 `[Source:]` 指向这份 raw；
  - log 行照旧（`ingest:{space} | 标题 → {raw} + S-xxxx…`）；
  - 不删任何文件（没有 Inbox）。
- summary 去重沿用 `findExistingSummary(space, slug)`；因为 slug 与 raw 同名，同一篇不会生成两份 summary。
- 失败重试预算沿用 `attemptsFor` / `maxAttemptsPerDoc`；配额冷却沿用 `quotaCooldownLeft`。
- `autoApply` / `autoPush` 沿用现有设置；`autoIngest=false`（自动处理已暂停）时，学习 tab 仍入队，但 watcher 不自动 apply（与现有语义一致：只同步不整理），阅读头部显示「摄入排队中（自动处理已暂停）」。

### 7.3 兜底扫描与回写

- watcher 每轮第 5 步之后加一步：扫描学习文件索引里 `raw` 存在、`summary` 为空的文章；对没有 summary、没有活跃任务、未超重试预算的，入队 `origin=raw`。这覆盖宿主重启、入队失败等情况。
- 摄入任务 `applied` 后：在对应学习文件的 frontmatter 写入 `summary` 路径（只改这一个字段），并刷新索引。查找对应学习文件靠 raw 路径反查索引。
- 摄入出的 summary 页不需要链接学习文件（学习文件属于输出层，见 12）。

### 7.4 space

- 预判 `guessSpace({ title, paragraphs, url })`：关键词计分，命中 acg 词表（二次元、IP、潮玩、谷子、手办、一番赏、盲盒、品牌联名、B站 会员购…）计 acg；命中 work 词表（OKR、周会、会议纪要、B站内部…）计 work；都不命中或平分取 builder。词表放 `lib/learning-store.js` 常量，可在 settings 里追加。
- space 在第一条标记前就显示在阅读头部，用户可先改再标，第一条标记按选中的 space 入库。
- 入库后可改的条件：没有 summary，且队列任务不在 `running`。改动流程：取消该 raw 的 `queued`/`proposal` 任务 → 把 raw 移到新 space 目录（同名冲突时加后缀）→ 更新学习文件的 `space`、`raw` → log 追加 `## [YYYY-MM-DD] triage:{新space} | 标题 → raw（学习 tab 改 space：{旧} → {新}）` → 重新入队。
- 不满足条件时下拉只读，提示「已摄入，不能改 space」或「正在摄入，稍后再改」。

## 8. 模型调用

所有调用走现有 `callModel`（DSH 默认模型）。

### 8.1 讨论

`POST /learn/marks/:id/chat`，SSE，事件沿用 `delta` / `related` / `done` / `error`。

上下文预算约 24k 字，按以下顺序拼，超预算时从第 4 项开始截：

1. 标记引文 + 所在段 + 前后各 2 段
2. 用户的想法 + 本线程全部历史（超过 20 条时只带最近 20 条，前面压成一句「之前讨论过 N 轮」）
3. 相关 wiki 页：`searchVault(引文 + 想法 + 本条消息 + 文章标题, 8)`，排除这篇自己的 raw 和 summary，只保留 `01 wiki/` 下的页，取前 5；每页取线上区（State / Assessment / 一句话摘要），没有这些小节就取正文前 800 字
4. 整篇文章正文（最多 12k 字）

`LEARN_SYSTEM` 重写要点：

- 角色：陪用户想清楚一段内容，对方是熟练的产品/技术从业者。
- 先回应用户这一轮说的话，再补充；不复述原文，不做全文摘要，不换话题。
- 和 wiki 对照时要说清是冲突、印证还是补充，并点出页名；对照不上就不提。
- 区分事实和推断；原文没有的数字不编。
- 每次回复 300 字以内，除非用户要求展开。

`done` 后服务端把这一轮的用户消息和完整回复追加进学习文件，状态 `marked → discussing`。中断时把已收到的部分加「（已中断）」写入。

### 8.2 起草观点

两步、都是非流式：`POST /learn/claim/draft` 起草，`POST /learn/claim` 存。

起草输入：引文、想法、线程历史、候选主题。候选的挑法（`pickTopics`）：

- 从 `01 wiki/{builder,work,acg}/concepts/` 取全部概念页；
- 用「用户刚写的话 + 这一句引文」切成二字组/英文词（`bigrams`），和候选标题做字面重叠打分，**只把前 20 个**送进模型——候选表太长模型必然挑错；
- 文章标题**不参与**打散（会一律把候选带偏到文章主题上）。

要求模型输出 JSON：

```json
{
  "claim": "一句话，用用户自己的说法，≤60 字",
  "topics": [{ "key": "01 wiki/builder/concepts/C-013-Personal-Agent", "reason": "一句话" }]
}
```

- `topics` 最多 2 个；`key` 取候选原文，或 `new:主题名`（2–8 字）。对不上就返回 `"topics": []`——提示词明说不许凑数。
- key 写错形态（少了 `01 wiki/` 前缀、带了 `.md`）按 key / 结尾 / basename 三级找回，不整条丢掉。
- 模型没给可用主题时，只有字面重叠 ≥3 个片段才兜底挂一个；否则**不挂主题**，观点照样存下来，落进回看里「未归档」那组。
- 存观点时：旧观点置 `superseded`、新观点 push、标记转 `concluded`、逐条 `syncConceptBacklink` 往 concept 页「我的观点」加一行。
- 界面：**点「收成一句我的观点」才起草**，不是每标一条就跑一次模型。

## 9. 接口

路径都在 `/kb-desk/api` 下，实现在 `lib/learning-api.js`（`handleLearning`），`lib/http.js` 在 `/learn/article` 之后整体转交。错误统一 `{ error: 中文说明 }` + HTTP 状态码。

| 方法 | 路径 | 请求 | 响应 |
|------|------|------|------|
| POST | `/learn/open` | `{ url }` 或 `{ learning }` | `{ article: { learning, title, url, space, raw, summary, ingest, paragraphs, marks } }` |
| GET | `/learn/recent?limit=12&offset=0` | — | `{ items: [{ path, title, url, space, counts, lastMarkAt }] }` |
| POST | `/learn/mark` | `{ url, title, paragraphs, space, para, range?, quote?, thought? }` | `{ article, mark, created }`（首条自动落 raw、建学习文件、记 log） |
| PATCH | `/learn/mark` | `{ learning, markId, thought }` | `{ mark }` |
| DELETE | `/learn/mark` | `{ learning, markId }` | `{ ok }`（同时清 concept 反链） |
| GET | `/learn/marks?status=open\|all\|concluded&limit=40&offset=0` | — | `{ groups: [{ path, title, marks: [...] }], total }` |
| POST | `/learn/discuss` | `{ learning, markId, message }` | SSE：`related` → 多次 `delta` → `done{text, mark}` / `error` |
| POST | `/learn/claim/draft` | `{ learning, markId, text }` | `{ claim, topics: [{ key, title, reason }] }` |
| POST | `/learn/claim` | `{ learning, markId, text, topics: [{ key }] }` | `{ mark, conceptChanges }` |
| DELETE | `/learn/claim` | `{ learning, markId }` | `{ mark, conceptChanges }` |
| GET | `/learn/topics` | — | `{ topics: [{ key, title, space, isNew, count, claims, lastAt, untagged? }] }`，没挂主题的观点归到 `key: "__untagged__"`（标题「未归档」） |
| GET | `/learn/topic?key=` | — | `{ topic, claims: [{ markId, claimId, text, confirmed, article }] }` |
| GET | `/learn/related?learning=&markId=` | — | `{ items: [...] }` |
| GET | `/learn/locate?markId=` | — | `{ learning, para }`（跨篇跳回原文） |
| POST | `/learn/ingest` | `{ learning }` | `{ ingest }`；原文没入库则 409。手动补一次排队（自动补扫漏了、或失败重试） |
| POST | `/learn/space` | `{ learning, space }` | `{ article }`；已有摘要或任务在跑时 409 |

- `ingest` 统一为 `{ status, summary?, jobId? }`，状态见 3.3。
- `/learn/chat`、`/learn/save` 已删除（旧的四问初稿与「沉淀进知识库」按钮一起下线）。

## 10. 边界情况

| 情况 | 处理 |
|------|------|
| 同一 URL 在两个设备同时打第一条标记 | raw 写入前在 `~/.dsh/raincoat-kb-desk/learn.lock` 上取文件锁（同 watcher 锁的做法，TTL 30 秒）；后到者去重命中，复用 raw |
| 同一学习文件并发写 | 按学习文件路径串行（进程内 Promise 链）；跨实例靠写前比对 mtime，变了就重读再改 |
| 删除文章的最后一条标记 | 学习文件保留（frontmatter `mark_count: 0`），raw 和摄入不受影响；「最近读过」不再显示 mark_count 为 0 的文章 |
| 删除带观点的标记 | 同时删掉它在 concept 页的反链行 |
| concept 页被改名或归档 | 反链写入时找不到页 → 观点仍保存，主题降级为 `new:{原标题}`，返回 warning |
| concept 页没有「相关链接」区块 | 用 `insertIntoSection` 新建「相关链接」节（落在线下区之前的规则沿用） |
| 一条观点挂的主题后来被取消 | 删掉对应 concept 页的反链行 |
| raw 被别的管道写过且段落和抓取结果不同 | 以 raw 为准（6.4），第一条标记前就已经在 raw 段落上 |
| 原文视图（iframe）下 | 不能打标记，浮条不出现；右栏照常 |
| 摄入失败超过重试预算 | 阅读头部「摄入失败 · 重试」；点重试清零该路径的计数后入队 |
| 模型配额冷却中 | 讨论和起草直接返回错误「模型配额冷却中，还剩 N 分钟」；入队不受影响 |
| 文章超长（>4MB HTML 或 >2000 段） | 沿用 `fetchArticle` 的 4MB 截断；段落超过 2000 时只取前 2000 段并在头部提示 |
| 学习文件解析失败 | 见 6.1：只读展示，不写回 |

## 11. 代码改动范围与分期

### 11.1 文件

| 文件 | 改动 |
|------|------|
| `lib/learn.js` | 保留 `fetchArticle`；新增 `rawParagraphs`、`splitSentences`、`relocateMark` |
| `lib/learning-store.js`（新） | 学习文件解析/序列化、原子写、并发串行、索引缓存、`guessSpace`、raw 入库、concept 反链读写、改 space |
| `lib/ai.js` | 重写 `LEARN_SYSTEM`、`learnUserPrompt`；新增 `CLAIM_SYSTEM`、`claimUserPrompt` |
| `lib/triage-queue.js` | 任务加 `origin`；`enqueue` 透传；`pump` 调 `proposeTriage` 时带 origin；新增按路径取消任务、清零重试计数 |
| `lib/triage.js` | `proposeTriage` / `applyTriage` 支持 `origin=raw`（7.2） |
| `lib/watcher.js` | `WRITE_PATHS` 加 `02 outputs/learning`；新增 7.3 兜底扫描；apply 后回写学习文件 `summary` |
| `lib/http.js` | 按第 9 节加路由；删 `/learn/save`；`/learn/article` 增加 raw 优先 |
| `client.js` | `LearnTab` 拆成 `LearnShell`（三段切换与 URL 参数）、`LearnReader`、`MarkThread`、`ClaimCard`、`MarkList`、`ClaimTopics`；删 `SEED_KEYS`、`SEED_PROMPT`、`LEARN_ACTIONS`、沉淀弹窗；新增窄屏抽屉和底部动作条样式 |
| `README.md` | 「学习」模块说明、「写入边界」、「学习模式的设计取舍」改写 |
| `CHANGELOG.md` | 0.10.0 条目 |
| `package.json` | 版本 0.10.0 |

### 11.2 测试（`node --test`）

- `learning-store`：解析 → 序列化往返不变；注释损坏时只读；标记按原文顺序排序；观点修改生成 `superseded`。
- `rawParagraphs`：学习 tab 写的 raw 切回与抓取段落逐一相同；含标题、来源行、图片行的 raw 正确切分。
- `splitSentences`：中文标点、右引号并入、英文句号、短句合并。
- `relocateMark`：原位命中、换段命中、找不到。
- raw 入库：去重命中不写新 raw、slug 重名加后缀、log 行格式。
- `applyTriage(origin=raw)`：不写 raw、不删文件、summary 指向 raw、重复摄入复用 summary 编号。
- concept 反链：只新增/替换/删除「我的观点」下的一行，文件其余部分逐字节不变；页面没有「相关链接」时新建在线下区之前。
- 队列兼容：旧 `triage-jobs.json`（无 `origin`）加载后按 inbox 处理。

### 11.3 分期

每期结束都能用，按顺序做：

1. **存储与入库**：`learning-store`、raw 入库、学习文件、索引、相关测试。接口 `/learn/article`（raw 优先）、`/learn/marks` 增删改、`/learn/doc`、`/learn/articles`。
2. **自动摄入**：队列 `origin=raw`、triage 改造、watcher 兜底与回写、`WRITE_PATHS`、`/learn/ingest/retry`、改 space。
3. **阅读与标记界面**：三段切换外壳、宽屏阅读与浮条、选句、原生划选、窄屏动作条与抽屉、右栏列表、入库状态。删除旧学习界面。
4. **讨论与观点**：`/chat`、`/conclude`、`/claim`、concept 反链、线程界面、确认卡。
5. **回看**：标记视图、观点视图、主题接口、URL 参数恢复。
6. **收尾**：README、CHANGELOG、版本号、AGENTS.md 修改（第 12 节），按第 14 节验收。

改 `lib/*.js` 后需要重载宿主（ESM 按 URL 缓存）。按 `~/.dsh/AGENTS.md`：验证时 `launchctl kickstart -k gui/$(id -u)/co.dsh.web`，不重启桌面 app；每期改完攒一次再重载，不要改一行重载一次。改 `client.js` 刷新页面即可。

## 12. AGENTS.md 修改

随第 6 期提交到 vault。

**Architecture**，`02 outputs/` 下加一行：

```
│   ├── learning/                    # 学习 tab：标记、讨论线程、我确认过的观点（插件维护）
```

**Inbox（暂存区）** 一节末尾加：

> **例外：学习 tab 直接入库。** 在个人知识库插件的学习 tab 里被打过标记的文章，视为已判定有价值：原文由插件直接写入 `00 raw/{space}/`（补齐 raw 标准 frontmatter，`parser: kb-desk-learn`），不经 Inbox；`log.md` 记 `triage:{space} | 标题 → raw（学习 tab 直接入库）`；随后自动进入摄入队列，按标准 Ingest 生成 summary 和 concept 增量。

**链接规范 → 反向链接** 加：

> concept 页的「相关链接」可以有 `**我的观点**：` 小节，列出指向 `02 outputs/learning/` 的观点链接，由插件维护，Ingest 和 Lint 不改动它。学习文件属于输出层，不要求 summary 反链到它。

**Lint** 加一条：

> `02 outputs/learning/` 中 frontmatter 有 `raw` 但超过 1 天没有 `summary` 的文件 → 🟡 警告（说明自动摄入卡住）。

## 13. 实现时可自行决定

- 浮条、抽屉、确认卡的具体视觉样式（沿用插件现有组件和 CSS 变量）。
- space 词表的初始内容。
- 讨论上下文的具体截断字数（在第 8 节范围内）。
- 「未建页主题」后来被建成 concept 页时的迁移：第一版不做，观点继续挂在 `new:` 主题下。
- 消息中断、失败重试的具体文案。

## 14. 验收

- **手机全流程**：在 `co.dsh.web` 手机入口完成：粘贴链接 → 点段落标记 → 选句标记 → 打开线程讨论两轮 → 收成观点 → 在观点视图看到它 → 点出处回到线程。
- **入库**：第一条标记后 `00 raw/` 出现原文，frontmatter 符合 7.1，`log.md` 有一条 triage 记录；同一 URL 在另一台设备再标记，不产生第二份 raw。
- **自动摄入**：第一条标记后 2 个 watcher 周期内，阅读头部从「排队中」变为「已摄入 S-xxxx」；summary 的 `[Source:]` 指向这份 raw；学习文件 frontmatter 出现 `summary`；Inbox 无残留。
- **重启兜底**：入队后立即重载 `co.dsh.web`，重载后 watcher 补入队并完成摄入。
- **concept 反链**：确认观点后，对应 concept 页 `git diff` 只多「我的观点」下一行；修改观点后只改这一行；删除标记后这一行消失。
- **索引重建**：删除 `learn-index.json` 后重开 tab，标记、观点、主题统计不变。
- **不联网**：「最近读过」里的文章重新打开，网络面板无抓取请求。
- **改 space**：未摄入时改 space，raw 移到新目录、log 有记录、摄入按新 space 完成；已摄入后下拉只读。
- **测试**：`node --check` 全部通过，`node --test tests/*.test.mjs` 全部通过。
