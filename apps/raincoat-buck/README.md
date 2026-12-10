# Raincoat Buck

Buck 是 macOS 和 Windows 上供本机 Agent 共用的委派总线，支持 Bitto、WorkBuddy、Codex CLI、Antigravity CLI 和 Claude Code。客户端通过 stdio MCP 查询后端状态，并在提交新任务时用 `backend` 显式指定后端。Bitto 在 Windows 上需要带本地 WebSocket sidecar 的桌面版本。

> **分发状态**　当前版本为 0.5.0，尚未发布到 PyPI。可通过 wheel 或源码安装。每台设备单独登录和配置。Windows 上的 Bitto 需手动提供本地连接地址。

## 先确认你的设备

- macOS 或 Windows 10/11、Python 3.11+、[uv](https://docs.astral.sh/uv/getting-started/installation/)。
- 至少安装并登录一个要调用的后端。只用 GPT 时安装 Codex CLI；只用 Antigravity 时安装 `agy`；只用 Bitto 或 WorkBuddy 时两者都不需要。
- 安装时需要联网获取 Python 依赖。使用 WorkBuddy 时，还需要 Node.js 22.19+（22 系列）或 24+、npm，并在准备后端的步骤中安装辅助模块。
- 调用模型使用这台设备上对应产品的账号和额度，不使用发布者的账号。

| `backend` | 本机运行时 | 提交前要做什么 | 默认模型 |
| --- | --- | --- | --- |
| `bitto` | Bitto 桌面端 sidecar | 打开 Bitto 并登录；Windows 需配置 `BITTO_HOME` 和 `BITTO_BRIDGE_WS_URL` | Bitto 当前设置 |
| `workbuddy` | WorkBuddy 自带 CLI | 安装并登录 WorkBuddy；安装辅助模块 | `deepseek-v4.1-flash` |
| `gpt` | Codex CLI | 安装 Codex CLI，运行 `codex login` | Codex CLI 默认模型 |
| `agy` | Antigravity CLI（`agy`） | 安装 Antigravity CLI 并登录一次 | Antigravity 当前设置（`agy models` 可查） |
| `claude` | Claude Code CLI | 安装 Claude Code，运行 `claude` 完成登录 | Claude Code 默认模型 |

Linux 尚未适配。

## 安装到自己的设备

拿到发布者提供的 wheel 后，在终端执行，替换成真实文件路径。Windows 在 PowerShell 中使用相应的磁盘路径，例如 `C:\Downloads\raincoat_buck-...whl`：

```sh
uv tool install --python 3.11 /path/to/raincoat_buck-0.5.0-py3-none-any.whl
buck --version
```

如果拿到的是仓库源码，在仓库根目录执行：

```sh
uv tool install --python 3.11 ./apps/raincoat-buck
buck --version
```

若终端提示找不到 `buck`，运行 `uv tool update-shell` 后重新打开终端。若 `uv` 找不到 Python 3.11，可按其提示安装，或将 `--python 3.11` 换成这台设备已有的 Python 3.11+。

### 准备一个后端

只运行你要使用的命令。`doctor` 默认检查本地依赖和 CLI 协议参数，`doctor --verify` 还会调用模型。`--backend all` 检查全部五个后端。只安装部分后端时可用 `buck init` 查看整机状态，或用 `doctor --backend <backend>` 检查单个后端。

```sh
# Bitto：先打开并登录桌面端
buck doctor --backend bitto

# WorkBuddy：先打开并登录桌面端；此命令用 npm 安装固定版本的辅助模块
buck doctor --backend workbuddy --install-deps

# GPT：先安装 Codex CLI 并运行 codex login
buck doctor --backend gpt

# Antigravity：先安装 agy 并登录一次
curl -fsSL https://antigravity.google/cli | bash
agy                          # 交互式运行一次完成登录，随后退出
buck doctor --backend agy

# Claude Code：启动 claude 完成登录
buck doctor --backend claude
```

WorkBuddy 的辅助模块是 `dsh-workbuddy-connect@0.7.9`，安装在用户目录下的 `.local/share/raincoat-buck/workbuddy/`。macOS 默认查找 `/Applications/WorkBuddy.app`，Windows 默认查找 `%LOCALAPPDATA%\Programs\WorkBuddy`。非默认安装位置可设置 `WORKBUDDY_APP` 为应用根目录。`doctor` 用 Node 检查辅助模块的 `m` 和 `S` 导出。WorkBuddy 在提交任务时验证登录有效性。GPT 和 Claude 的 `doctor` 分别用 `codex login status` 和 `claude auth status` 检查本机登录。自定义 Claude Code CLI 路径可设置 `BUCK_CLAUDE`。

Windows 上的 Bitto 不自动扫描监听端口。先确认安装版本带有本地 WebSocket sidecar，再把 `BITTO_HOME` 设为含 `credentials/auth.json`、`device.id` 的本机数据目录，把 `BITTO_BRIDGE_WS_URL` 设为本机 `ws://127.0.0.1:<port>` 地址。可在 PowerShell 中为当前终端设置后运行 `buck doctor --backend bitto`；使用桌面 MCP 客户端时，要让该客户端也能读取这两个环境变量并重启客户端。若 Windows Bitto 没有该 sidecar，这个后端无法调用。

```powershell
$env:BITTO_HOME = 'C:\Users\你的用户名\.bitto'
$env:BITTO_BRIDGE_WS_URL = 'ws://127.0.0.1:实际端口'
buck doctor --backend bitto
```

### 接入 MCP 客户端

新机安装 Buck 后，先预览接入结果，再应用配置。

```sh
buck init
buck init --yes
buck doctor --clients
```

`init --yes` 为已发现的客户端更新 Buck 注册，保存本机已安装后端的路径。WorkBuddy 已安装且 Node.js 可用时，Buck 会补装缺失的辅助模块。应用后会执行一次 MCP 握手并列出需要重启的客户端。握手只调用 `initialize` 和 `tools/list`。模型验证由 `--verify` 单独开启，会使用账号额度。

加装客户端、切换 Buck 安装路径或升级后端后，用 `sync` 增量处理。

```sh
buck setup --check
buck sync
buck sync --apply
buck sync --apply --verify
buck sync --all-verify
```

预览会列出客户端和后端的能力矩阵。`--verify` 只实测已就绪且未验或过期的后端，`--all-verify` 会重新验证每个已就绪的后端。未安装的客户端和后端会跳过。若后端版本变化使上次实测失效，状态会标记 `stale_reason: agent_upgraded`。

可以用 `--client` 单独检查、配置或握手。DeepSeek Harness 用 `--dsh-profile` 指定 profile，默认 `desktop`。

| `--client` | 默认配置 |
| --- | --- |
| `codex` | `~/.codex/config.toml` |
| `deepseek` | `~/.dsh/profiles/desktop/cordis.patch.yml` |
| `workbuddy` | `~/.workbuddy/mcp.json` |
| `agy` | `~/.gemini/config/mcp_config.json` |
| `bitto` | `~/.bitto/mcp.json` |
| `claude` | 优先用 `claude mcp add-json --scope user`。CLI 不可用时可迁移已存在的 `~/.claude.json`，请先退出 Claude Code 再重载。 |

```sh
buck setup --check --client codex
buck setup --client deepseek --dsh-profile web --apply
buck doctor --clients --client claude
```

其他 stdio MCP 客户端可生成标准 JSON，或将现有 JSON 配置加入托管。

```sh
buck setup --client generic
buck setup --client generic --config-file ./mcp.json --apply
buck setup --ignore-client workbuddy
buck setup --unignore-client workbuddy
```

`--output` 仍可作为 `--config-file` 的别名。Buck 将已应用的自定义配置路径记入 `~/.config/raincoat-buck/runtime.json`，后续巡检和同步会一并处理。忽略名单支持内置客户端名和自定义配置路径。

Buck 迁移 JSON 时保留其他服务和顶层设置，并清理引用旧 Buck 入口的注册。直接改写已有文件前会保留 `*.before-buck-<时间戳>` 备份。配置内容无变化时跳过写入和备份。

## 发起第一个任务

客户端加载后，调用 `agent_status()` 查看本机后端和接入待办，也可以传 `backend` 指定一个。`capabilities` 列出写入权限、MCP 隔离、沙箱网络、续接、交互授权和桌面可见性。`local_availability` 表示安装、依赖和可检查的登录条件。`model_call.status: passed` 表示默认模型在过去 15 分钟内通过实测，且已知的后端版本没有变化。其他实测状态包括 `not_checked`、`stale`、`failed` 和 `blocked`。

首次配置、登录、升级或切换网络后，使用 `buck doctor --backend <backend> --verify` 复验。MCP 对应 `agent_status(backend="codex", verify=true)`。实测走正常的后台任务链路，要求默认模型返回固定文本并且无工具调用。每个后端分别记录结果，失败时返回原因和有记录的 `job_id`。实测会使用账号额度，Bitto 会在桌面端显示探测任务。自动化可以用 `doctor --verify` 的退出码作为运行门槛。状态可用于选择后端，任务通过 `backend` 明确指定。

提交只读复核时可使用 Codex：

```json
{
  "backend": "codex",
  "prompt": "检查当前改动，按严重程度报告发现并引用文件行号",
  "cwd": "/absolute/workspace",
  "sandbox": "read-only"
}
```

Codex 的 `backend` 也可写成 `gpt`。Codex 和 Antigravity 默认使用 `read-only`，`workspace-write` 授予工作区写入，`danger-full-access` 授予全权。GPT 的 `workspace-write` 默认启用网络，可用 `network: false` 或 CLI 的 `--no-network` 关闭。结果会记录 `network_effective`。WorkBuddy 用 `allowed_tools` 授权工具，例如 `"allowed_tools": ["Bash(python3:*)"]`。Bitto 使用桌面运行时的交互授权，可通过 `agent_respond_permission` 回应当前请求。

WorkBuddy、Antigravity 和 Claude Code 默认返回模型数量和推荐清单。用 `agent_status(include_models=true)` 或 `buck status --include-models` 查看完整清单。WorkBuddy 校验和执行使用同一份本机官方模型目录，被同名自定义路由覆盖的模型会标记为不可用。Antigravity 的模型清单按运行时版本缓存一小时。Claude Code 报告 `opus`、`sonnet` 和 `haiku` 三个已知别名。

Antigravity 的 `backend` 写作 `agy`，结果中的 `sandbox_effective` 记录实际档位。只读档在无头模式下会拒绝写入类工具。任何被拒绝的操作都会令任务进入 `failed` 并标记 `error_kind=permission_denied`，模型已经生成的文本仍可查询。

Claude Code 的三个档位分别映射到 CLI 的 `plan`、`acceptEdits` 和 `--dangerously-skip-permissions`。实际文件和网络权限由 Claude Code 执行。被拒绝的操作会保留已有文本并返回 `permission_denied`。

`agent_submit_task` 默认等待最多 25 秒。后台提交时设 `wait_seconds=0`，立即拿到 `job_id`，之后用 `agent_wait_task` 取结果。等待接口的 `timeout_seconds=0` 立即查询状态，正数则等到完成、需授权或超时。等待超时不会取消任务。用 `agent_cancel_task` 请求取消，再用等待接口确认是否终止。若状态为 `interrupted`，先检查后端会话，避免重复提交可能仍在执行的任务。

非终态结果的 `progress` 包含最新 500 个字符、当前或最近完成的工具、工具调用数和距上次状态写盘的秒数。默认终态结果返回最多 32,000 个字符。需要查看完整文本、工具和用量时，传 `include_details=true`。

取消父任务时，Buck 会同时请求取消其活跃后代，响应中的 `cascaded_job_ids` 列出本次涉及的任务。已结束的父任务仍可用于级联取消。各任务是否已终止，以等待接口返回的状态为准。

调用 `agent_list_tasks` 或 `buck tasks` 可按创建时间倒序查询任务摘要。默认状态筛选为 `active`，也可传 `terminal`、`all` 或单个状态（如 `failed`），并按后端或父任务 ID 过滤。默认返回 20 条，`limit` 可设为 1 到 200。返回结果包含匹配总数、是否截断及跳过的损坏记录数。用摘要中的 `job_id` 继续查询完整结果。

任务失败且 `error_kind=quota` 时，`alternatives` 会列出近期实测成功或有本机运行时记录的其他后端。调用方可查看状态后决定是否重新提交。

续接已结束的任务时，向 `agent_submit_task` 传入 `{"resume_from_job_id":"原任务 ID","prompt":"解释第一条发现"}`。系统会用原后端、会话、工作目录和权限启动新任务，返回新的 `job_id`。原任务需要留有请求记录和会话 ID。

也可直接用 CLI 验证调用链；以下 `submit` 会实际调用模型：

```sh
buck status
buck submit codex '总结当前目录' --cwd /absolute/workspace --wait-seconds 0
buck tasks --status terminal --backend codex --limit 10
buck wait JOB_ID
buck resume JOB_ID '补充测试入口'
```

### 受控委派和互通验收

子任务默认以叶子模式运行。用 `allow_delegation=true` 或 `--allow-delegation` 为单次 CLI 任务开放 Buck MCP。Codex、Claude Code 和 WorkBuddy 使用本次任务的 Buck 注册。Antigravity 要求用户配置中已注册 Buck，并屏蔽用户配置和插件配置中列出的其他 MCP 服务。先用 `buck setup --check --client agy` 检查注册，缺少 Buck 时运行 `buck sync --apply`。Bitto 复用桌面 MCP 配置，Buck 无法在该运行时内隔离 MCP。

Buck 通过环境变量和父进程链识别子任务，并记录父任务 ID、深度和调用链。顶层深度为 0，默认上限为 2，当前支持一次子任务向下委派。只读父任务只能在只读权限内委派，禁止调用 Bitto 或为 WorkBuddy 授予工具。Buck 默认允许全局 8 个活跃任务，包括排队和等待授权的任务。10 分钟内会拦截同后端、同指令的重复嵌套任务，以及 Bitto 在途的重复提交。可分别用 `RAINCOAT_BUCK_MAX_ACTIVE_JOBS` 和 `RAINCOAT_BUCK_LOOP_WINDOW_SECONDS` 调整上限和窗口。

```sh
buck doctor --matrix
buck doctor --matrix --confirm
```

不加 `--confirm` 时会列出已就绪的后端、将验证的规则和桌面端人工核对清单。确认后，Buck 会验证深度和权限规则，并调用各就绪后端的模型检查 Buck 工具能否通过一跳调用及默认叶子是否隔离。Bitto 的叶子隔离会标记为已知例外。确认执行会消耗账号额度。

### 清理旧任务

```sh
buck gc --older-than 30d
buck gc --older-than 30d --apply
```

第一条命令预览清理范围和可回收空间，第二条删除匹配的任务目录。Buck 只清理已落盘为终态的旧任务，保留其他任务。时长支持天数或 `d`、`h`、`m`、`s` 后缀。

## 常见问题

| 现象 | 检查和处理 |
| --- | --- |
| `buck: command not found` | 运行 `uv tool update-shell` 并重新打开终端，确认 `uv tool list` 中有此包。 |
| `doctor --backend all` 失败 | 只安装了部分后端时，改用 `buck sync` 或通过 `doctor --backend <backend>` 检查所选后端。 |
| WorkBuddy 显示缺少 Node 或辅助模块 | 使用受支持的 Node/npm，运行 `buck doctor --backend workbuddy --install-deps`；确认应用路径，非默认位置设置 `WORKBUDDY_APP`。 |
| WorkBuddy 缺少可用模型目录 | 打开 WorkBuddy 刷新模型列表，再执行 `buck doctor --backend workbuddy --verify`。 |
| GPT 显示未登录 | 在同一用户下执行 `codex login`，再运行 `buck doctor --backend gpt --verify`。 |
| GPT 报告正在重连 | Buck 继续等待 Codex CLI 的终态。若 CLI 切换到 HTTPS，通知记录在 `runtime_notice`。 |
| Antigravity 实测返回 `authentication` | 在终端运行 `agy` 完成登录，退出后运行 `buck doctor --backend agy --verify`。 |
| Antigravity 任务因 `write_file` 被拒而失败 | 获得写入授权后，以 `"sandbox": "workspace-write"` 重新提交，并将 `cwd` 指向要写入的工作区。 |
| Bitto 找不到本地运行时 | 打开 Bitto；macOS 多实例或 Windows 上用 `BITTO_BRIDGE_WS_URL` 指定本机 loopback WebSocket。 |
| 客户端看不到工具 | 确认已执行对应的 `setup --apply`，再重载 MCP 或重启客户端。 |
| 安装 wheel 时依赖解析失败 | 确认能访问 Python 包索引；wheel 不包含 `mcp`、`websockets` 等第三方依赖。 |

## 更新与回退

现在通过文件分发时，先拿到新 wheel，再更新：

```sh
buck update --from /path/to/new.whl
```

若未来发布到 PyPI，可用 `buck update --check` 查询公开版本，再运行 `buck update`。目前 `--check` 会因尚未发布而报告错误。回退时保留旧 wheel，执行 `buck update --from /path/to/old.whl`。Windows 上的 `update` 会输出 `powershell_command`，复制到 PowerShell 执行可避免安装目录被当前进程占用。更新前完成或取消仍在执行、等待授权的任务。更新和全量 `buck status` 会报告 `pending_integrations`，需迁移注册时可运行 `buck sync --apply`，然后重载 MCP。

## 运行边界

- 本机使用各后端原有的运行时和登录。只有 Bitto 任务会出现在桌面客户端任务列表。
- GPT 使用 `codex exec --json`，默认只读；`model` 留空时使用 Codex CLI 默认模型。`project` 对 GPT 和 WorkBuddy 不生效。WorkBuddy 只接受其官方模型 ID。
- Antigravity 使用 `agy --output-format stream-json --input-format text`，prompt 走 stdin；`model` 留空时用它自己的默认模型，可用 `agy models` 查看可填的 ID。续接靠 `--conversation <id>`，会话 ID 就是 Antigravity 的 `conversation_id`。
- 四个 CLI 后端均通过 stdin 接收 prompt。流式文本最多每 100 毫秒写入一次任务状态，状态和工具调用变化会立即写入，事件日志仍逐条保留。
- 任务请求、输出和事件保存在本机 `~/.local/state/raincoat-buck/`（0.3.0 起；旧路径 `~/.local/state/bitto-agent-bridge/` 保留为符号链接），可用 `RAINCOAT_BUCK_STATE_DIR` 改路径。请按本机数据管理习惯处理这些记录。
- 默认结果包含任务状态、文本、错误和日志路径。失败或中断时的 `error_kind` 可用于区分权限、认证、额度、连接、超时、模型和运行时错误。需要工具调用及用量明细时，用 `agent_wait_task` 的 `include_details=true` 或读取 `result_path`。
- MCP 工具调用结束后不会主动唤醒客户端模型；调用方需要持续调用 `agent_wait_task` 等待终态。

### 旧入口迁移

将 `agent_get_task(job_id)` 改为 `agent_wait_task(job_id, timeout_seconds=0)`。旧 `bitto_status` 和 `bitto_submit_task` 对应通用工具并传 `backend="bitto"`。旧 Bitto 等待、取消、授权改用对应的通用工具。迁移期间可在 MCP 服务进程的环境中设置 `LOCAL_AGENT_MCP_LEGACY_TOOLS=1`，重载后会显示旧工具，并恢复原来的结果摘要格式。原有 `job_id` 继续可查询。

若客户端仍从源码目录启动旧 `bridge.py`，先安装 wheel 或源码包，运行 `buck setup --apply` 后重载客户端。安装、配置预览和启动统一使用已安装的 `buck`。

## 维护者：构建与发布

在仓库根目录运行：

```sh
python3 -m unittest discover -s apps/raincoat-buck/tests -v
node --check apps/raincoat-buck/src/raincoat_buck/workbuddy.mjs
uv build apps/raincoat-buck --wheel --out-dir /tmp/buck-dist-smoke
python3 apps/raincoat-buck/tests/distribution_smoke.py /tmp/buck-dist-smoke/raincoat_buck-0.5.0-py3-none-any.whl
```

分发验收会在临时用户目录中安装 wheel、完成 MCP 握手、从已安装包启动后台 worker、升级和回退，不调用模型；需可访问 Python 包索引。`.github/workflows/raincoat-buck-release.yml` 在 macOS 和 Windows 运行检查并上传构建产物。当前工作流未自动提供面向使用者的下载入口，且未发布到 PyPI；正式开放前需要确定交付 wheel 或源码的渠道。

版本只在 `src/raincoat_buck/_version.py` 维护。标签为 `raincoat-buck/v<version>`。只有配置好 PyPI Trusted Publisher 和仓库变量 `LOCAL_AGENT_MCP_PYPI_ENABLED=true` 时，标签工作流才会发布到 PyPI。模型互通验收由 `buck doctor --matrix --confirm` 单独执行。
