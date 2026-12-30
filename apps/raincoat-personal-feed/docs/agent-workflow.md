# Agent 采集专项工作流

本文是 Web 内嵌工作流及外部 Agent 使用 CLI 时的执行约定。已实现入口在 src/workflow/，不依赖 buck。只有两个专项场景：创建抓取工作流、执行/自愈抓取工作流。模型只给 JSON 提案，后端承担校验、采集、事务与账本；禁止让模型写源码或直写数据库。

## 极简设置与安全调用

SQLite 迁移 v2 幂等新增 app_settings(key,value_json,updated_at)，保存 agent_provider、agent_model 和 DSH 模型所属的 agent_model_provider。Provider 按 codex、claude、agy、kimi、dsh、openai_api 顺序自动选择首个已安装 CLI 或已配置 API；用户可手动切换。安装探测只执行 --version，不提交模型任务。模型名为空不传 --model，由 CLI 决定默认模型。API 复用服务端 .env 配置，密钥不保存到设置、不回传、不注入编译事实包。

Provider 通过 Runtime.command 的参数数组 spawn 调用；无 shell 拼接，stdout/stderr 总计上限 8 MiB。模型默认 90 秒超时、测试连接 30 秒，超时中止整个进程组；API 取消请求。模型输出支持最终 JSON、代码围栏、CLI 结果封装与 Codex JSONL，禁止把工具调用参数当最终提案。认证、限流与普通上游错误分别归类，失败不会自动降级到另一个可写 Agent。

- Codex：exec --sandbox read-only --ephemeral，清空 MCP 配置，关闭 hooks、plugins、apps 与 shell_tool，不覆盖用户默认模型配置。
- Claude：-p --tools ""，严格空 MCP、safe-mode、禁用斜杠命令、不保留会话。
- agy：-p --mode plan --sandbox，禁用内置工具/MCP、斜杠命令，输出 JSON。
- Kimi：--print 配合应用自带空工具/空子 Agent 定义、显式空 MCP 和独立空 skills 目录。由于 --print 隐含 yolo，检测到全局插件时拒绝调用，避免某些版本绕过 tools: [] 加载插件工具。
- DSH：--profile headless，使用临时 --patch 定义 pfeed-read-only 权限（sandbox:read-only、approval:never），重新启用 headless bundle 默认关闭的官方 credentials 插件，以复用 DSH Models 中对应 Provider 的凭据（不读取或复制密钥）；关闭原工具执行器，注入应用自带空工具执行器（schemas:[]，派发直接拒绝），并添加全局拒绝工具 guard。禁用额外的会话标题模型调用、项目指令读取与上游 Skill 同步。--json 只提取 reason.kind:completed 的 final.text，工具结果不能充当提案。设置页通过 GET /api/settings/dsh-models 从本机 DSH headless、web 和 desktop 的 cordis.patch.yml 读取显式模型。重复路由以桌面配置优先。只返回服务商和模型的名称与 ID。测试连接和工作流共用所选服务商与模型，并仅把该模型所需的服务商配置放入临时 patch。模型名为空沿用 headless 默认选择；手填模型沿用 headless 默认 Provider。临时配置在成功、失败或超时后删除。凭据错误按 DSH 错误码区分：缺少/无效 Key 为 auth_expired，限流为 rate_limited，账户额度不足为 upstream_error；缺少 Key 指当前选择的模型路由，不代表其他 Provider 也无凭据。启动环境中的 DEEPSEEK_API_KEY 仍可作为 DSH 官方支持的凭据来源。
- OpenAI 兼容 API：chat/completions，只传 system/user 消息与 JSON 输出要求，不提供 tools。

安全参数不被本机版本支持时返回明确错误，保持原配置，不回退可写模式。Web 不提供通用聊天室；本地 Agent 不参与日常文章评分。

## 创建：最小事实包 → 编译 → 并行验货 → 确认

Web 先用 POST /api/workflows/drafts 提交 { prompt }，在 SQLite 保存后返回 202，后台继续编译。用 GET /api/workflows/drafts 与 GET /api/workflows/drafts/:id 找回草稿、进度和结果。POST /api/workflows/drafts/:id 接收 { feedback? }，用于继续微调或重试。同步接口 POST /api/workflows/propose 仍接收 { prompt, previousPlan?, feedback? }。两种入口先整理：

- 60 秒缓存的 API 通道、CLI 安装与本机 CDP 连通性摘要；安装/连通不等于平台已登录。
- 非系统主题的 id、name、intent；优先复用意图一致的主题。
- 从实际校验器导出的 JobSpec 字段、通道模式与配置白名单。
- 硬路由：API/RSS 优先；小红书 browser + browserEngine:auto，ego-browser 首选、CDP 次选；Twitter/Reddit 搜索词按英语习惯、小红书按中文习惯分别拆词。新工作流不创建公众号任务，首页手动收录；不编造源 URL、不使用 useBuck。

通常一次 Agent 调用返回 { topic, jobs }。topic 使用 { id?, name, intent_description?, kind? }；新主题省略 id，jobs 中 topic_id 用 "$topic"，后端赋予新主题 ID，创建任务省略 id。任务遵守 README 中的严格 JobSpec，刷新默认 360 分钟，一次最多 12 个任务。不能把 FetchJob 的运行元数据当输入。

后端并行执行白名单校验与真实 engine.dryRunJob()。试抓不保存主题、任务、文章、反馈、水位、ETag 或运行账本。每项返回最多 5 条带原文链接的真实新样本；不足 3 条提示覆盖不足，不能虚构样本。零新样本不能上线，也可能是已去重或暂时无新内容，需要继续微调或补源。

若出现白名单错误、schema_broken 或普通异常，只把失败项配置、下标、精简错误回喂，模型返回 { patches:[{index,job}] }。补丁必须恰好覆盖失败项，不得改已通过项；只对修正项再次并行试抓，最多两轮。任意 auth_expired / rate_limited 立即停止自纠，展示人工指引，已通过项保留。

返回 { steps, plan, previews, needsAuthHints }。steps 是实际执行轨迹；Web 等待期间显示处理中，不伪造实时执行进度。验货卡展示渠道、抓取方式、目标、频率、真实样本与异常提示。用户可补一句人话再次编译验货。

用户看到样本并点击「确认上线」后，POST /api/workflows/commit 原样提交 { topic, jobs }。服务检查白名单、已验货配置指纹、有效期及运行锁，在 SQLite 单事务中创建/复用主题和 upsertJob。复用主题保留已有意图；任一写入失败全部回滚。同步接口的提案 15 分钟内、当前服务进程中有效，单次提交后失效。网页草稿改用 POST /api/workflows/drafts/:id/commit，读取 SQLite 中同一份验货结果，在上线事务中移除草稿。草稿与试抓结果跨服务重启保留，试抓超过 15 分钟后可对保存的配置重新试抓，无需再次调用模型。后台进程异常退出的草稿保留需求和已有提案，可手动重试。

## 执行：确定性快跑与失败隔离

POST /api/workflows/run { topicId } 只运行该主题下启用任务，全部并行，不调用 Agent。复用 Scheduler 的单任务锁；手动、定时、整组执行不能重入。每项独立返回 result、ledger、hint，汇总 total/succeeded/failed；一个渠道失败不会取消其他渠道。锁冲突明确返回该任务的失败说明，不冒充新的采集账本。

采集失败本身不表示需要模型。登录/验证码问题请在对应浏览器或 CLI 恢复授权；限流等待窗口结束、降低频率后重跑，不高频自纠。Web 关闭旧采集器的 buck 降级；旧 CLI 的显式 opt-in 仅为兼容存量，不属于内嵌工作流。

## 修复：异常分流 → 最小补丁 → 验货 → 应用重跑

POST /api/jobs/:id/repair { userHint? }：

1. 最新账本为 auth_expired 或 rate_limited 时，确定性返回 kind:guidance 与可操作指引，零 Agent 调用。小红书 browser 默认提示打开 ego-browser 登录；强制 CDP 时提示对应 Chrome。
2. 其他情况读取当前 JobSpec、主题意图、最近 5 次失败账本、最近 5 次运行摘要、最多 5 个近期低分标题。连续三次成功扫描 0 条标记 consecutive_empty；最近五次累计入库至少 20 条、精选率低于 5% 标记 low_snr。提醒本身不证明来源差，还应核对主题、正文和评分依据。
3. 一次 Agent 调用只返回 { patch }。顶层仅允许 name、fetch_mode、target_type、config、schedule_minutes、schedule_mode、schedule_times、enabled；禁止修改 id、topic_id、channel。config 为局部键补丁，null 删除该键；合并后仍须通过完整白名单，不能用局部补丁绕过限制。
4. 后端立刻 dryRunJob 验货，返回 kind:proposal、diagnosis、before/after、patch、plan、previews、proposalId 与步骤。失败和零新样本不能应用；不得自动落盘、自动改源码。
5. 用户点击「应用并重跑」，发送 { apply:true, runNow:true, proposalId }。服务使用已保存的提案，核对任务原配置仍与开始修复时一致、提案有效且任务未运行，再通过相同事务提交，随后进入 Scheduler.run。也可把返回 plan 提交到 workflows/commit，只应用而不立即运行。

应用后若上游再次失败，保留已确认配置与真实失败账本，Web 明确区分「修复已应用」和「运行成功」，不声称自愈必然成功。

## 外部 Agent CLI 兼容入口

命令均在本应用目录执行，先体检与读取主题，再按相同路由、试抓、亮样本、确认原则处理：

    npm run cli -- doctor --json
    npm run cli -- topic list --json
    npm run cli -- job dry-run --file /path/to/job.json --json

用户确认后：

    npm run cli -- job upsert --file /path/to/confirmed-job.json --verify --json
    npm run cli -- job run <id> --json
    npm run cli -- job logs <id> --json

复杂 JSON 使用文件或参数数组，禁止 shell 拼接。CLI 的 --verify 会重新试抓，不能代替用户对样本与配置的确认。网络或社交账号登录未经实测时明确保留该限制。

## 离线验证

npm run typecheck 检查前后端，npm run build 构建服务与 Web，npm test 使用临时 SQLite、本地 HTTP、Runtime.command/fetch 替身和离线采集器验证迁移、参数与超时、编译自纠、原子提交、并发锁、自愈与 HTTP 鉴权闭环。测试不触达真实模型或社交账号，不能把离线通过描述成平台已登录。

## 结构化创建与试抓契约

`GET /api/workflows/catalog` 返回 `groups[].channels[]` 和 `curatedSources`。渠道包含 id、label、description、placeholder、defaultMethod 与 methods 数组，每个方式含 method 和 ready。API 与 RSS 使用应用内置能力，CLI 按对应程序检测，EGO 检查本地程序或配置的桥接，CDP 检查本机连接。可选信源见[字段规范](curated-sources-schema.md)。

`POST /api/workflows/drafts` 与 `POST /api/workflows/propose` 都保留仅传 prompt 的调用，也可提交以下内容。

```json
{
  "prompt": "产品与大模型一手动态，排除软广",
  "structured": {
    "schedule": {"mode":"daily","times":["08:00","20:00"]},
    "channels": [
      {"channel":"hacker_news","method":"api","targets":["show"]},
      {"channel":"reddit","method":"cdp","targets":["r/example"],"curatedIds":[]}
    ]
  }
}
```

- schedule 或 channels 均可省略。按间隔示例为 `{"mode":"interval","intervalMinutes":360}`。没有 prompt 时用选定渠道和目标生成需求。没有勾选渠道时省略 channels，由模型根据意图选源。每个渠道只选一次，每行一个具体目标。
- targets 对媒体和通用播客为 URL，对小宇宙为节目链接或 ID。Hacker News 支持 top/new/show/ask 或关键词，V2EX 节点用 /go/ 前缀，Reddit 社区用 r/ 前缀，X 账号用 @ 前缀，其余文本按关键词处理。curatedIds 只能引用同渠道启用的条目。
- 首次编译和定向补丁都会重新应用选定的时间、方式和目标。媒体与博客按方式落到 rss 或 web_list，浏览器指定 browserEngine，CLI 使用 skill。未指定方式时优先选用所选信源的 default_method，随后使用渠道默认值。若缺少具体节目，请补充链接或 ID。不能从意图推测全站播客任务。
- 草稿详情返回 structured，微调继续使用原选择。v4 将它保存在 workflow_drafts.structured_json 中。验货卡保留 titles，新增 channel、channelLabel、fetchMethod、stats 与 samples。stats 包含 scanned、deduped、newCount，样本最多 5 条，包含原文 URL、标题、渠道、实际方式、作者、发布时间和一行摘要。自动浏览器成功后返回实际引擎，未成功时显示配置方式。试抓不调用文章打分模型。
