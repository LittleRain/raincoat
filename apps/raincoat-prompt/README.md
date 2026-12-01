# Raincoat Prompt

> 需求与架构设计见 [docs/product-v1.0.md](docs/product-v1.0.md)。

Raincoat Prompt 是一个基于 macOS 原生 AppKit（macOS 14+）的菜单栏与全局快捷键浮窗应用。按下快捷键即可唤起浮窗，自动识别当前窗口对应的目标 Agent 与模型，结合内置知识库与本机 AI CLI / 兼容 API，将口语任务改写为克制、高密度的 Prompt。

## 核心工作流

1. **快捷键唤起**：默认按 `⌃⌥Space` 或从菜单栏打开；可通过菜单栏「设置唤起快捷键…」或浮窗「唤起设置…」自定义组合键。
2. **Step 1 自由输入**：自动识别前一个激活窗口的目标 Agent（支持 ChatGPT、Codex CLI、Deep Research、Claude / Claude Code、DeepSeek / Bitto、WorkBuddy、Gemini、Grok、Qoder、豆包等，开启「截图识别目标模型」后可在本地 OCR 识别窗口模型标签）。支持切换「快速」与「深度」档位。
   - 按 `⌘↵` 进入本地毫秒级场景确认与可选补充；
   - 按 `⌘⇧↵` 跳过补充直接改写。
3. **Step 2 场景确认与可选补充**：展示 9 大高频场景（调研、数据分析与归因、方案设计、决策与挑刺、代码与技术开发、学习、写 PPT、写报告、写作），支持切换或取消选中；补充项全部可留空。
4. **Step 3 流式预览、占位符跳填与纯净复制**：实时流式显示结果，高亮 `{{待补充：...}}` 占位符并支持 `Tab` / `Shift+Tab` 循环跳转覆盖；下方可折叠查看 1 句话改写说明；按 `⌘↵` 只将纯净正文复制到剪贴板并关闭浮窗。

## 改写引擎与配置

改写引擎与目标模型解耦，可在菜单栏「引擎与 API 设置…」中配置：

- **本机 CLI 优先**：自动探测本机已安装的 `claude`、`codex`、`codebuddy`/`workbuddy`、`qodercli`/`qoder`，在隔离的空临时目录和无工具/只读边界下运行。
- **OpenAI-compatible API 兜底**：支持火山方舟（豆包）、DeepSeek、Kimi、OpenAI 与自定义预设；API Key 存储在 macOS Keychain。

## 知识库与热更新

内置知识库位于 `Sources/PromptCore/Resources/knowledge/`，包含 `manifest.json`（SHA-256 校验）、通用核心原则、11 份模型能力与怪癖卡、9 份场景翻车模式卡。

- 加载优先级：`RAINCOAT_PROMPT_KB_DIR` 环境变量覆盖 > `~/Library/Application Support/RaincoatPrompt/knowledge/` 已校验缓存 > 应用内置基线。
- 应用启动后按 24 小时限流静默检查远端 `manifest.json`（可通过 `RAINCOAT_PROMPT_KB_REMOTE_URL` 覆盖或设 `off` 禁用），仅当版本号严格升级且所有文件 SHA-256 与 Markdown 解析均通过时才原子切换。

## 构建、测试与命令行调试

适用于 macOS 14 及以上，需要 Xcode 或 Swift 6 Command Line Tools。

```sh
# 运行单元测试
bash scripts/test.sh

# 构建并签名 dist/Raincoat Prompt.app
bash scripts/build-app.sh
codesign --verify --deep --strict "dist/Raincoat Prompt.app"

# 打开应用
open "dist/Raincoat Prompt.app"
```

构建后的可执行文件提供以下只读/调试入口：

```sh
APP="dist/Raincoat Prompt.app/Contents/MacOS/RaincoatPrompt"

# 查看本机引擎探测状态（不输出任何密钥）
"$APP" --engines

# 仅做本地场景分类
printf '%s\n' '这两周退货率是不是变高了，问题主要出在哪？' | "$APP" --classify

# 组装 MetaPrompt（支持 --deep、--scene <id>、--clarify key=value）
printf '%s\n' '帮我设计一个新员工两周上手的 AI 工具培训方案' | "$APP" --meta-prompt claude

# 执行真实流式改写与护栏校验
printf '%s\n' '帮我调研一下今年二次元手游在B站的热度，看看哪款最值得做二创' | \
  "$APP" --rewrite doubao --engine claude
```
