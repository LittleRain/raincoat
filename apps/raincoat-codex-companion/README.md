# 任务接力

Mac 菜单栏额度与任务监控工具，统一展示 GPT / OpenAI、MiniMax 和 Antigravity 的额度与任务。支持额度恢复后自动续跑的订阅可配置自动续跑。GPT 和 MiniMax 可选每日预热，尝试提前开启额度窗口。

当前菜单栏应用版本 0.7.0 为本机测试版。概览按订阅展示额度和任务，并列出检测到的第三方 API Agent；官方 Claude Code 以待接入额度的信息条展示。MiniMax Coding Plan 额度由 Python 后台直连官方接口读取应用保存于 macOS 钥匙串的 API Key，不依赖 dsh 插件。后台版本独立记录在状态文件中。

## 开始使用

1. 将 `dist/任务接力.app` 放到一个固定位置，例如 `~/Applications`，双击打开。
2. 点击菜单栏循环续跑图标，在概览点击「安装 / 更新后台」。工具自动寻找本机 Python 和 Codex CLI；找不到时在设置中选择。MiniMax 额度查询和订阅配置不依赖 Codex CLI。
3. 确认后台状态圆点变绿，按订阅配置中断监控和自动续跑。支持自动续跑的订阅会在确认额度可用后继续原会话。
4. 若需要提前开启窗口，在设置启用每日预热，选择 GPT、MiniMax 或两者，设置时间和工作日选项后保存。默认关闭，仅工作日执行。

需要 macOS 13+、Python 3.9+（推荐 Homebrew Python）和已登录的 Codex CLI。当前构建针对构建机器架构；本次产物为 Apple Silicon。本地构建采用 ad-hoc 签名，未公证，尚不作为公开分发版本。

升级复用旧 `Codex Quota Companion` 后台标签、数据和任务历史。存在正在执行或已排队的续跑时拒绝更新，避免中断。旧后台尚未更新时，界面会显示升级按钮。后台首次轮询完成后显示版本和连接状态，通常需要约一分钟。

## MiniMax Coding Plan / Token Plan

MiniMax API Key 在「任务接力 → 设置 → 订阅与 Agent 发现」中填写，保存在 macOS 钥匙串，服务名 `local.taskrelay.minimax`，中国站与国际站分别保存。支持保存、替换和删除；不从 dsh、环境变量或 Claude Code 读取、导入或回退使用凭据。后台直接读取 macOS 钥匙串查询 MiniMax 额度，无需打开 dsh。

1. 解压新版应用并打开，在设置选择中国站或国际站，填写 Coding Plan API Key（支持聚焦输入框后按 ⌘V，或点击「粘贴」按钮），再点击「保存 API Key」。粘贴仍以密码形式显示，不会自动保存。Key 不会显示回填，也不会进入日志、命令参数或配置 JSON。自动续跑按此 Key 的额度判断，请使用与待续跑任务相同的 MiniMax 账号。
2. 保存或删除 Key 后，应用立即调用 `refresh --subscription minimax` 查询额度。无需安装 dsh 适配器，也无需打开 dsh。订阅卡片可刷新 MiniMax 额度、设置监控与自动续跑，并显示对应任务。
3. 「订阅与 Agent 发现」会显示 Codex、MiniMax Code、Antigravity CLI 和 Claude Code 的发现结果与 Endpoint，可手动覆盖其订阅归属。第三方 API 只显示接入方式和域名，不展示额度进度条；额度由服务方决定。

订阅卡片显示五小时和每周额度、带日期的恢复时间、订阅任务与连接错误；可刷新额度、停止正在运行的会话、取消等待、手动继续。停止会保留原会话，不删除任务。历史 dsh 任务保留可选兼容操作，dsh 适配器不再是 MiniMax 额度查询的入口。

- 遗留 dsh 适配器通过 macOS 自带的 `security` 工具读取应用专属钥匙串条目。MiniMax 订阅卡片使用 Python 后台直接刷新额度；首次访问或钥匙串锁定时，系统可能请求授权。拒绝、超时或缺少 Key 时显示配置提示并阻止自动续跑。
- 删除 API Key 后会清除显示的旧额度并等待重新配置，不会改读 dsh 的凭据。仅地区、启用状态和版本号保存在 `minimax-account.json`，其中没有 Key。
- 官方接口为 `https://www.minimaxi.com/v1/token_plan/remains`（国际站 `www.minimax.io`）。后台每 60 秒查询一次，不发送模型测试请求。只读取 `general` 或 MiniMax 编程行，忽略视频额度；现行返回的 `total_count` 可能为零，以明确的 `remaining_percent` 为准，`1` 表示 1%，不换算成 100%。
- 五小时与每周窗口都明确可用才续跑；认证、网络或响应格式不明时停止自动投递并重试查询。普通错误不会被当作额度耗尽。
- 等待中的遗留 dsh 会话若出现新用户消息或切换到其他供应商，会跳过旧续跑；原任务仍运行时等待空闲。发送前记录请求 ID，dsh 用相同请求 ID 去重；投递结果不明时提示人工检查，避免重复发送。
- MiniMax 额度刷新由统一后台执行，不依赖 dsh 插件。遗留 dsh 任务仍可在 dsh 已安装时打开原会话；后台重启后不会盲目重发上一次未确认的请求。
- 后台状态文件使用 `schema_version: 2`，保留原有 `jobs`、`usage`、`monitor_enabled`、`notifications`、`warmup` 和轮询状态字段，同时增加 `subscriptions`、只读自动发现的 `agents` 与 `agent_overrides`。`configure` 支持按订阅设置自动续跑、每周保留额度阈值和 Agent 归属；`refresh --subscription gpt|minimax|antigravity|all` 可只刷新额度及 Agent 发现，不启动续跑任务。
- 旧版 dsh 适配器只作为遗留会话的可选兼容项，位于设置的折叠区。旧状态文件 `minimax-state.json` 中尚未合并的任务会并入任务列表，避免遗漏状态通知。

额度响应解析沿用已核对的官方数据格式。应用内新凭据的真实查询，需要用户自行保存 Key 后验证；额度恢复后的完整联调需要真实限额样本。

## Antigravity CLI

1. 在终端运行 `agy`，用自己的 Google 账户登录。在任务接力的 Antigravity 卡片检查 CLI 发现结果，必要时在设置填写可执行文件路径。
2. 更新任务接力后台后，在设置中点击「连接 Antigravity」。关闭并重新打开当前 Antigravity CLI，运行 `/usage` 刷新该终端的额度，菜单栏会显示收到的模型组额度和采集时间。
3. 开启「中断监控」后，明确因额度耗尽停止的会话会出现在任务列表。点击任务的打开按钮会在 Terminal 的原工作目录用同一个会话 ID 打开 Antigravity，由用户在该会话发出继续指令。

连接时会添加应用自己的 Stop hook。已有自定义状态栏时，应用保留原配置并给出转发 JSON 的命令。可在设置中点击「断开连接」移除应用添加的配置并清除额度快照。手动加入自定义状态栏的转发命令由用户自行移除。历史任务保留。Python 升级后可重新连接以更新应用添加的命令。

额度采集使用官方 [CLI 状态栏](https://antigravity.google/docs/cli/statusline/)，中断登记使用官方 [Stop hook](https://antigravity.google/docs/hooks#stop)。采集时间表示任务接力收到快照的时间。原终端关闭后，菜单栏保留上次收到的额度，重置时间只供参考。手动刷新入口请在 Antigravity CLI 内使用 `/usage`。

此版本交付 Antigravity CLI 的额度展示、中断登记和手动继续。真实额度耗尽、重开后的 hook 计数、后台自动刷新、会话占用检查、原生 App 和 IDE 续接仍待联调。任务接力只保存用于展示和去重的额度与会话元数据，复用 Antigravity 自身的登录和权限设置。

## 运行行为

- 后台解析 Codex CLI 时会校验候选（显式路径、PATH 与常见安装位置），不可用（例如 nvm 包缺原生依赖而启动即退出）就回退到可用路径，并把失败诊断写入后台日志；app-server 保留 stderr，子进程提前退出会立即带 stderr 报错，只有进程仍在运行时才报初始化超时。
- 后台每 60 秒查询一次 Codex app-server。检查最近更新的最多 100 个未归档本地会话的最新一轮错误，仅捕获启用监控之后发生的额度失败。
- 同时考虑五小时和每周窗口；只有账户明确允许普通使用时才续跑。额度数据未知或网络失败时不会盲目启动，后台稍后重试。
- 执行前重新检查原会话。如果已经产生新一轮，跳过旧续跑，避免重复继续；每个失败轮次只登记一次。
- 通过 `codex exec resume` 在原目录继续同一会话，要求先检查已有进展和工作区，只处理未完成工作，需要用户输入或批准时停止。沿用该 Codex CLI 的既有配置。
- 若原会话仍被桌面端持有，CLI 的第二个写入进程会被拒绝。此时通过当前用户私有的桌面 IPC 寻找原会话 owner，由原桌面会话接收续跑请求，沿用原模型和权限，不强制释放锁。IPC 是版本相关的内部接口；不兼容或 owner 不可用时保留等待并重试。旧版本因此停在「需要处理」的任务会自动重新检查。
- 桌面投递在发送前持久化；发送结果不明时只核对原会话，不重复发消息。五分钟内无法确认新轮次时提示人工检查。桌面续跑完成与否按实际轮次状态更新。
- CLI 任务按顺序执行；通过桌面投递的任务由原桌面会话执行。轮询和状态更新独立运行，长任务不会占用设置与状态文件的锁；日志实时写入磁盘。
- 任务显示「续跑结束」表示该次 CLI 执行正常退出，实际任务结果和待决问题仍以原会话为准。执行失败显示「需要处理」；新产生的额度失败会按新的轮次再次登记。
- 暂停监控不启动新的续跑，已运行的任务继续；可取消等待中的任务。后台异常重启后，之前显示执行中的任务标记为需要处理，避免不确定状态下重复执行。
- LaunchAgent 登录后自动运行；退出菜单栏不会停止后台。通知需要菜单栏应用运行并获得 macOS 通知许可；登录时打开菜单栏可以在设置启用。
- 每日预热可分别选择 GPT、MiniMax 或两者。每个模型独立检查额度窗口；额度不可用或已有使用中的额度窗口时跳过。GPT 在应用专属空目录中启动只读临时会话，不写入会话历史；MiniMax 通过应用保存的地区和钥匙串 Key 发送最小聊天请求。请求会消耗少量额度，不能保证服务端一定按请求开启额度窗口。计划每天最多执行一次，Mac 睡眠时不执行，错过计划 15 分钟后跳过当天，不会自动唤醒电脑。旧配置会迁移为仅预热 GPT。

## 数据与卸载

状态、任务日志和安装的 Python 后台位于：

```text
~/Library/Application Support/Codex Quota Companion/
~/Library/LaunchAgents/local.codex-quota-companion.plist
```

Codex 使用已有登录状态；MiniMax API Key 由应用保存到 macOS 钥匙串，删除入口位于应用设置。状态含会话 ID 和目录，日志可能含任务输出；均留在本机，不打包进应用或提交仓库。

在设置点击「卸载后台」会移除 LaunchAgent，保留历史日志。需要停止正在运行的任务时，应先在原 Codex 会话中处理。菜单栏登录启动是独立设置，卸载前可关闭；最后退出并删除应用即可。

## 构建与验证

```sh
./build.sh
python3 -m unittest discover -s tests -v
node --test dsh-plugin/*.test.mjs
"dist/任务接力.app/Contents/MacOS/TaskRelay" --smoke-test
"dist/任务接力.app/Contents/MacOS/TaskRelay" --editing-smoke-test
```

构建默认使用 macOS 的应用图标。如果本机有 `assets/quota-resume.png`，构建会用它生成各尺寸的 `AppIcon.icns`。菜单栏使用单色循环箭头与继续键，适配浅色与深色菜单栏。

构建需要 Xcode Command Line Tools，无第三方 Swift/Python 依赖。构建脚本会签名并执行原生状态解码检查。`dist/`、`.build/` 和 Python 缓存被忽略。

后台定向测试覆盖额度续跑、写入冲突恢复、桌面路由及投递超时去重，并使用临时配置验证 Antigravity 的连接、额度采集、任务登记和断开；构建会校验原生图标和状态解码。菜单栏点击、通知授权和登录启动需在本机交互验收，不能由后台测试替代。
