# dsh-recent-workspace

给 DSH 侧栏工作区列表加两个分区：

- **待收尾**：最后一轮在等你决定、任务中断、目标未完成、只给了方案没落地，或仍在执行/被中断的会话；
- **最近**：最近活跃的会话，按最近一次用户提问时间排序。

它们就是侧栏里的前两个分区，不是新面板、不是新按钮：

```
Workspaces                    ← 分区标题（搜索 / 视图选项 / 添加工作区）
  待收尾 · 3                   ← 本插件加的「待收尾」分区，可折叠
    组赏策略复盘        待定 · 2天
    插件迁移方案        未落地 · 5天
    本周数据刷新        中断 · 1天
    长跑脚本            执行中 · 6min
  最近                         ← 本插件加的「最近」分区，可折叠
    本地Agent MCP接入Antigravity   50min
    …
  Default workspace
  ob_vault
  …
```

## 待收尾

### 判定口径

第一版只收两类：

1. **硬信号**：官方 `pendingInteraction`（question / approval / plan-review）、`userQuestions.active`、`conversationContinuation`、`inbox` 有排队输入、`goal.phase` 为 `active` / `blocked`。
2. **高置信度阻塞问句**：最后一轮正常结束、最后一条是 assistant、没有后续用户消息，且最后一段通过“阻塞框架 + 问号/确认请求”的门控；已交付后附带“要不要我再优化”之类客套提议不算。

每条候选带一个原因：

| 原因 | 文案 | 触发 |
| --- | --- | --- |
| `decision` | 待定 | pending question / userQuestions / 高置信度问句 |
| `unlanded` | 未落地 | 高置信度问句 + 没有 write/edit + 文本自认“没提交/确认后我再…” |
| `interrupted` | 中断 | `conversationContinuation` / `inbox` / `turnEnd=error\|aborted` / 未闭合超 5 分钟 |
| `running` | 执行中 | `session.running`；只进侧栏，不进对话条 |
| `goal` | 目标 | goal `active` / `blocked` |
| `manual` | 手动 | 用户在右键菜单标记 |

不做：`actionCards`（不在列表 summary）、`approvalState`（host-only，无 wire）、`plan.active`（只表示计划模式）、`todos`（不在列表 summary）、无问句的“方案未落地”自动识别。

### 显示规则

| 维度 | 行为 |
| --- | --- |
| 位置 | 「最近」上方；空队列时整个分区不渲染 |
| 行数 | 默认 3 行，超出用官方「Show N more sessions」展开；不硬截断 |
| 排序 | 原因优先级，再按等待时间从近到远（同优先级里最新的在前） |
| 与「最近」的关系 | 同一会话不重复：进入待收尾后从「最近」移除；`执行中` 例外——它同时保留在「最近」，避免正在看的会话突然消失 |
| 归档 | 归档即视为收尾，永不进入待收尾 |
| 空会话 / subagent | 不进入 |
| 执行中 | 进入侧栏「待收尾」，但**不在对话里弹条**；和中断同优先级，按最近活动排序 |
| 中断 | `turnEnd=error/aborted`，或 turn 未闭合超过 5 分钟；只保留最近 3 天 |
| 分组方式 = 按工作区树 / 单列表 / 手动排序 / 搜索 | 不显示（与「最近」一致） |
| 折叠 | 复用合成组 header；受官方 `retainAccountKeys` 影响，工作区列表变化后可能回弹（known issue） |
| 语言 | 中 / 英 / 日 / 西 / 法 / 德 / 俄 / 葡 |

## 对话内收尾

打开一条**已经沉底**的待收尾会话，输入框上方会出现一行。软问句要等 2 小时（3 天内）才出现；硬信号和手动标记立即出现：

条宽度对齐正文列（`--dsh-chat-content-width`，左右自动留白），不会撑满整个 composer。

```
● 等你决定 · 2h   「你确认的话我执行…」        ✓   ✗   │   Mark done
```

- **左侧证据**：状态点 + 短状态 + 等待时长；后面是最后一句证据摘要，点击打开 popover 显示 rule / evidence。
- **✓**：判定准确，记录正反馈并保持队列；状态跨会话切换保留。
- **✗**：单击默认按“其他”记误报并移出，条变成 6 秒的 Undo 条；Undo 条里可直接改原因（客套提议 / 不是待决），不再在条内展开、不会把条撑高。
- **Mark done**：主操作，从待收尾移除；6 秒内可撤销。
- **手动条**：只有一个 `Cancel mark` 主操作，取消后同样有 Undo。
- 官方问题/审批/计划审阅卡片接管输入框时，这个条会被官方 fallback 一起隐藏；这是官方槽位行为，避免两层卡片打架。
- 发送回复后条自动消失；发送失败会重新出现。

右键任意会话可以「标记为未收尾」，用于接住自动判定漏掉的会话。收尾与反馈只存在当前浏览器；web 与 desktop 各自记录（第一版取舍）。

## 安装

### 本机（已装好）

`web` 与 `desktop` 两个 profile 都已注册。`web` 实例即时生效；`desktop` 下次启动桌面 app 时生效。

### 别的设备

把这个目录拷过去（或放 git 仓库里 clone），然后：

```bash
# 方式一：应用内插件管理（推荐）
# 打开 Plugins → 安装本地 bundle → 选这个目录

# 方式二：脚本，写 profile 的 package.json + bundles + node_modules 链接
node scripts/install-profile.mjs web        # 浏览器 GUI
node scripts/install-profile.mjs desktop    # 桌面 app
```

脚本做的事和插件管理器一致：`dependencies["dsh-recent-workspace"] = "link:<本目录>"`、`dsh.profile.bundles` 追加一项、`node_modules/dsh-recent-workspace` 建符号链接，改前备份 `package.json`。跑完重载对应实例即可。

### 卸载

插件管理器里停用/删除，或从 profile 的 `package.json` 去掉依赖与 `bundles` 项，再删 `node_modules/dsh-recent-workspace`。停用后侧栏立即回到官方版本；待收尾的本地台账可用浏览器控制台清除：

```js
localStorage.removeItem('dsh.openLoops.loops.v1')
localStorage.removeItem('dsh.openLoops.feedback.v1')
```

## 工作原理

DSH 0.2.x 的侧栏只有 `sidebar.workspaces` 一个 single slot，由 `@deepseek-ai/dsh-client-ui-workspace` 独占，没有分区级扩展点。本插件不是往别人的 DOM 里塞东西，而是接管这个 slot：

```yaml
- id: ui-workspace
  name: '@deepseek-ai/dsh-client-ui-workspace'
  disabled: true
- insert:
    - id: recent-workspace
      name: dsh-recent-workspace
```

`lib/client.js` 是官方客户端 bundle 的补丁拷贝：构建时读取本机安装包里的 `@deepseek-ai/dsh-client-ui-workspace/lib/client.js`（未压缩、可读），做 **19 处字符串替换（11 个锚点 + 8 个 locale 字典）**。任一锚点匹配数不是 1 就构建失败，不会产出半成品。

`index.js` 是 host 半边：注册一个 `openLoop` session projection（summary: true），把最后一轮的 assistant 尾部、turn 状态、是否写入、turnEnd 等压成一个小对象，供客户端分类；同时在 `ctx.inject` 到 `sessionQuery` / `sessionProjectionCache` 后，一次性把最近 7 天的历史会话 `coldSnapshot` 进 projection cache，让旧会话也能参与软问句判定。backfill 有 marker，失败会跳过并在下次启动重试；进度写在 `~/.dsh/storages/dsh-open-loop/backfill-status.json`。

如果要重新补历史，删掉 `~/.dsh/storages/dsh-open-loop/backfill-v1.json` 后重载宿主即可；`backfill-status.json` 会记录上一次的 targets / warmed / failed。

客户端在 `src/open-loop.js` 里做分类与阻塞问句评分，在 `src/open-loop-store.js` 里做本地台账（收尾 / 误报 / 准确 / 手动未收尾），在 `src/open-loop.prelude.js` 里注册 `conversation.input.dock` 条和右键菜单项，在 `src/recent.prelude.js` 里合成两个分区。

## 构建 / 升级 DSH 之后

```bash
node scripts/build.mjs --check   # 只校验锚点，不写文件
node scripts/build.mjs           # 生成 lib/client.js，写 lib/build-meta.json
```

`lib/build-meta.json` 记录上游版本、字节数、命中的锚点。**DSH 升级后先跑 `--check`**：全部命中就直接重建；哪个锚点报错，就照着报错里的 `find:` 字符串去新的 `lib/client.js` 里找对应代码并更新 `scripts/build.mjs`。锚点集中在 11 个位置（wrapper id、prelude、SessionTree props、groups 派生、水位线、折叠、行标题、SessionTree 调用参数、apply 入口、行状态、状态 hook）。

当前对齐上游 `0.2.3-alpha.2`（记录在 `lib/build-meta.json`）。DSH 官方若将来自己做了「最近 / 待收尾」，本插件可以直接退场。

## 本地调试

```js
// 浏览器控制台
__dshOpenLoopFeedback()   // 反馈记录 JSON
__dshOpenLoopLedger()     // 收尾/误报/手动台账 JSON
__dshOpenLoopDebug()      // 每个列表行的分类结果（规则/分数/证据）
```

## 目录

```
index.js                  host 半边：openLoop projection + 7 天 backfill
lib/client.js             构建产物：官方 bundle + 本插件的补丁
lib/build-meta.json       上游版本 / 字节数 / 锚点清单
src/open-loop-fold.js     host 投影的纯 fold + schema
src/open-loop.js          纯分类器 / 阻塞问句评分
src/open-loop-store.js    本地台账（localStorage）
src/open-loop.prelude.js  对话条 + 右键菜单 + 安装入口
src/recent.prelude.js     待收尾 / 最近两个合成分区
scripts/build.mjs         读取上游 → 锚点替换 → 写 lib/client.js
scripts/install-profile.mjs  把插件注册进指定 profile
test/                     分类器、fold、语料评测
cordis.patch.yml          禁用官方 ui-workspace，插入自己
locale/{zh,en}.json       插件元信息
icon.svg                  插件图标
```

## 已知取舍

- **依赖上游内部结构**：补丁打在官方 bundle 上，DSH 升级可能让某个锚点失效；`--check` 会直接报出来，不会静默降级。
- **软问句仍会误报**：第一版靠 2h 沉底、3 天软问句窗口、可关闭、准确/误报反馈兜底；对话内的条同样只对 2h–3d 的软问句出现，刚回复完 1 分钟内不会弹。
- **侧栏右键**：活跃项可直接 `Mark done` / `Wrong`；手动项可 `Cancel mark`，不需要先打开会话。
- **没有问句的“没落地”不自动识别**：用右键「标记为未收尾」接住；后续再考虑 agent 显式 closeout。
- **本地台账不跨端**：web 与 desktop 各自记录；同一浏览器多 tab 通过 `storage` 事件同步。
- **官方 pending 接管时对话条隐藏**：官方卡片已经承担交互，侧栏仍会标「待定」。
- **折叠会回弹**：官方 `retainAccountKeys` 会清掉合成组键；第一版接受。
- **backfill 只覆盖最近 7 天**：更老会话只有硬信号；打开后会由 live projection 补齐。
