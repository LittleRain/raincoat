import { SourcePicker } from "./source-picker";
import type { Structured } from "../../src/workflow/structured";
import {
  channelLabel,
  configuredMethod,
  scheduleLabel,
} from "../../src/collectors/catalog";
import React, { useEffect, useRef, useState } from "react";
import type {
  AgentSettings,
  ProviderInfo,
  Provider,
} from "../../src/workflow/providers";
import type { WorkflowPlan } from "../../src/workflow/compiler";
import type { DshModel } from "../../src/workflow/dsh-models";
import type {
  WorkflowDraft,
  WorkflowDraftSummary,
} from "../../src/workflow/drafts";
import type { WorkflowExecutor } from "../../src/workflow/executor";
import {
  clearCloudSyncConfig,
  formatMinutesAgo,
  getDefaultSyncUrl,
  logoutCloudSession,
  type CloudAccountInfo,
  type CloudAuthRequest,
  type CloudSyncConfig,
  type FeedApiClient,
  type RunnerStatusData,
} from "./api";
import { ShortcutTokenIssuer } from "./shortcut-token";
export const relative = (date: string | null) => {
  if (!date) return "时间未知";
  const n = Math.max(0, Date.now() - Date.parse(date));
  return n < 60000
    ? "刚刚"
    : n < 3600000
      ? `${Math.floor(n / 60000)} 分钟前`
      : n < 86400000
        ? `${Math.floor(n / 3600000)} 小时前`
        : new Date(date).toLocaleDateString("zh-CN");
};
export type Api = <T>(
  path: string,
  data?: unknown,
  method?: string,
) => Promise<T>;
type Repair = Awaited<ReturnType<WorkflowExecutor["repairJob"]>>;
const names: Record<Provider, string> = {
  codex: "Codex CLI",
  claude: "Claude CLI",
  agy: "Antigravity CLI",
  kimi: "Kimi CLI",
  dsh: "DeepSeek Harness CLI",
  openai_api: "OpenAI 兼容 API",
};
const labels: Record<string, string> = {
  name: "任务名称",
  fetch_mode: "抓取方式",
  target_type: "来源类型",
  schedule_mode: "定时模式",
  schedule_times: "本机时间",
  podcastUrl: "节目链接",
  podcastId: "节目 ID",
  schedule_minutes: "刷新间隔（分钟）",
  enabled: "启用状态",
  url: "来源地址",
  urls: "文章链接",
  query: "搜索词",
  keywords: "包含关键词",
  excludeKeywords: "排除关键词",
  feed: "内容列表",
  node: "节点",
  account: "账号",
  subreddit: "社区",
  browserEngine: "浏览器引擎",
  limit: "抓取条数",
  lookbackHours: "首次回看小时数",
  maxDetailFetches: "详情请求预算",
  summaryIsBody: "列表正文足够",
  itemSelector: "条目选择器",
  linkSelector: "链接选择器",
  titleSelector: "标题选择器",
  dateSelector: "日期选择器",
  useJina: "使用正文提取服务",
};
const diagnosisNames: Record<string, string> = {
  low_snr: "近期精选率偏低",
  consecutive_empty: "连续三次空列表",
  schema_broken: "来源结构变化",
  upstream_error: "上游异常",
  user_requested: "主动优化",
};
const display = (value: unknown) =>
  value === undefined
    ? "未设置"
    : typeof value === "boolean"
      ? value
        ? "是"
        : "否"
      : Array.isArray(value)
        ? value.join("、")
        : String(value);
function changes(repair: Extract<Repair, { kind: "proposal" }>) {
  return Object.entries(repair.patch).flatMap(([key, value]) =>
    key === "config"
      ? Object.keys(value as object).map((k) => ({
          label: labels[k] ?? k,
          before: repair.before.config[k],
          after: repair.after.config[k],
        }))
      : [
          {
            label: labels[key] ?? key,
            before: repair.before[key as keyof typeof repair.before],
            after: repair.after[key as keyof typeof repair.after],
          },
        ],
  );
}
function target(config: Record<string, unknown>) {
  return Object.entries(config)
    .filter(([key]) =>
      [
        "url",
        "podcastId",
        "podcastUrl",
        "urls",
        "query",
        "keywords",
        "excludeKeywords",
        "feed",
        "node",
        "account",
        "subreddit",
        "browserEngine",
      ].includes(key),
    )
    .map(([key, value]) => (labels[key] ?? key) + "：" + display(value))
    .join(" · ");
}
export function Layer({
  title,
  onClose,
  drawer = false,
  dialogClassName,
  children,
}: {
  title: string;
  onClose: () => void;
  drawer?: boolean;
  dialogClassName?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement,
      overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key !== "Tab") return;
      const nodes = ref.current?.querySelectorAll<HTMLElement>(
        "button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]",
      );
      if (!nodes?.length) return;
      const first = nodes[0],
        last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener("keydown", key);
      opener?.focus();
    };
  }, []);
  return (
    <div
      className={"workflow-overlay " + (drawer ? "as-drawer" : "")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className={
          drawer
            ? "workflow-drawer"
            : dialogClassName
              ? `settings-dialog ${dialogClassName}`
              : "settings-dialog"
        }
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={ref}
      >
        <header className="workflow-toolbar">
          <h2>{title}</h2>
          <button onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}
export function SettingsDialog({
  api,
  client,
  cloudConfig,
  cloudAccount,
  runnerStatus,
  onRequestCloudAuth,
  onCloudConfigChange,
  onCloudAuthExpired,
  onOpenShortcut,
  onClose,
}: {
  api: Api;
  client: FeedApiClient;
  cloudConfig: CloudSyncConfig;
  cloudAccount: CloudAccountInfo | null;
  runnerStatus: RunnerStatusData | null;
  onRequestCloudAuth: (request: CloudAuthRequest) => void;
  onCloudConfigChange: (next: CloudSyncConfig, meta?: { reason?: "logout" | "clear" }) => void;
  onCloudAuthExpired?: () => void;
  onOpenShortcut?: () => void;
  onClose: () => void;
}) {
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [syncMessage, setSyncMessage] = useState("");

  const [settings, setSettings] = useState<
    (AgentSettings & { providers: ProviderInfo[] }) | null
  >(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [dshModels, setDshModels] = useState<DshModel[]>([]);
  const [catalogStatus, setCatalogStatus] = useState("");
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogRevision, refreshCatalog] = useState(0);
  const usingDsh = settings?.agent_provider === "dsh";
  const hasLocalBackend = client.hasLocalBackend;
  const isCloudAuthenticated = client.isCloudAuthenticated;
  const effectiveSyncUrl = cloudConfig.serverUrl || getDefaultSyncUrl();

  useEffect(() => {
    if (!hasLocalBackend || !usingDsh) return;
    let current = true;
    setCatalogLoading(true);
    setCatalogStatus("");
    void api<{ models: DshModel[] }>("/settings/dsh-models")
      .then(({ models }) => {
        if (!current) return;
        setDshModels(models);
        if (!models.length) setCatalogStatus("未找到 DSH 已配置的模型。");
      })
      .catch(() => {
        if (current) setCatalogStatus("读取 DSH 模型失败，请重试。");
      })
      .finally(() => {
        if (current) setCatalogLoading(false);
      });
    return () => {
      current = false;
    };
  }, [hasLocalBackend, usingDsh, catalogRevision, api]);

  useEffect(() => {
    if (!hasLocalBackend) return;
    void api<AgentSettings & { providers: ProviderInfo[] }>("/settings")
      .then(setSettings)
      .catch((e) => setError(e.message));
  }, [hasLocalBackend, api]);

  const testCloud = async () => {
    if (!isCloudAuthenticated) return;
    setSyncBusy(true);
    setSyncError("");
    setSyncMessage("");
    try {
      const check = await client.testCloudConnection(
        cloudConfig.serverUrl,
        cloudConfig.clientToken,
      );
      const runnerText = check.runnerStatus
        ? check.runnerStatus.runnerOnline
          ? "本机 Runner 在线"
          : check.runnerStatus.lastSeenAt
            ? `本机 Runner 离线（最后在线于 ${formatMinutesAgo(check.runnerStatus.lastSeenAt)}）`
            : "尚未检测到本机 Runner 上线"
        : "Runner 状态未返回";
      setSyncMessage(
        `连接正常：${check.displayName || check.userHandle}（${check.tokenScope}） · ${runnerText}`,
      );
    } catch (e) {
      setSyncError(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncBusy(false);
    }
  };

  const handleLogoutCloud = () => {
    const next = logoutCloudSession(cloudConfig.serverUrl);
    setSyncError("");
    setSyncMessage(
      hasLocalBackend
        ? "已退出云端同步账号；本机全部功能保持可用。"
        : "",
    );
    onCloudConfigChange(next, { reason: "logout" });
    if (!hasLocalBackend) {
      onClose();
    }
  };

  const handleClearCloud = () => {
    const cleared = clearCloudSyncConfig();
    setSyncError("");
    setSyncMessage(
      hasLocalBackend
        ? "已清除当前浏览器中保存的云端同步配置与令牌。"
        : "",
    );
    onCloudConfigChange(cleared, { reason: "clear" });
    if (!hasLocalBackend) {
      onClose();
    }
  };

  const act = async (test: boolean) => {
    if (!settings) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (test) {
        const result = await api<{
          ok: boolean;
          message: string;
          latencyMs: number;
        }>("/settings/test-agent", {
          provider: settings.agent_provider,
          model: settings.agent_model,
          modelProvider: settings.agent_model_provider,
        });
        if (!result.ok) setError(result.message);
        else setMessage("连接正常 · " + result.latencyMs + " ms");
      } else {
        await api(
          "/settings",
          {
            agent_provider: settings.agent_provider,
            agent_model: settings.agent_model,
            agent_model_provider: settings.agent_model_provider,
          },
          "PATCH",
        );
        setMessage("设置已保存");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const modelKey = (provider: string, id: string) =>
    JSON.stringify([provider, id]);
  const selectedModel =
    settings &&
    dshModels.find(
      (model) =>
        model.provider === settings.agent_model_provider &&
        model.id === settings.agent_model,
    );
  const modelGroups = new Map<string, DshModel[]>();
  for (const model of dshModels) {
    const group = modelGroups.get(model.provider);
    if (group) group.push(model);
    else modelGroups.set(model.provider, [model]);
  }
  return (
    <Layer
      title="阅读室设置"
      onClose={onClose}
      dialogClassName="shortcut-dialog"
    >
      <div className="workflow-content">
        <section className="settings-section">
          <h3>
            {hasLocalBackend ? "跨端云端同步（按需可选）" : "云端同步账号"}
          </h3>
          {isCloudAuthenticated ? (
            <div className="cloud-config-box">
              <div className="cloud-account-summary">
                <div className="cloud-account-row">
                  <span className="cloud-account-status">
                    <i
                      className={`dot ${runnerStatus?.runnerOnline ? "" : "warning"}`}
                    />
                    <strong>
                      {cloudAccount
                        ? `${cloudAccount.displayName}${cloudAccount.userHandle && cloudAccount.userHandle !== cloudAccount.displayName ? ` (@${cloudAccount.userHandle})` : ""}`
                        : "已连接云端同步账号"}
                    </strong>
                  </span>
                  <span className="muted">
                    {runnerStatus?.runnerOnline
                      ? "Mac Runner 在线"
                      : runnerStatus?.lastSeenAt
                        ? `Runner 最后在线 ${formatMinutesAgo(runnerStatus.lastSeenAt)}`
                        : "等待 Mac Runner 心跳"}
                  </span>
                </div>
                <div className="cloud-account-url">
                  <span>同步服务：</span>
                  <code>{cloudConfig.serverUrl}</code>
                </div>
              </div>
              <p className="shortcut-warning">
                隐私说明：Client Token 仅保存在当前浏览器 localStorage；所有平台 Cookie、浏览器 Profile 与本地 CLI 凭据均只留在你的 Mac 本机，绝不上云。
              </p>
              <div className="workflow-buttons">
                <button
                  type="button"
                  disabled={syncBusy}
                  onClick={() => void testCloud()}
                >
                  {syncBusy ? "测试中…" : "测试云端连接"}
                </button>
                <button
                  type="button"
                  disabled={syncBusy}
                  onClick={() =>
                    onRequestCloudAuth({
                      reasonTitle: "切换云端同步账号",
                      reasonDetail:
                        "可使用新的邀请码注册或粘贴另一份 Client Token 切换同步账号与服务地址。",
                      forcePrompt: true,
                    })
                  }
                >
                  切换账号 / 修改地址
                </button>
                <button
                  type="button"
                  className="danger-link"
                  disabled={syncBusy}
                  onClick={handleLogoutCloud}
                >
                  退出云端账号
                </button>
                {hasLocalBackend && (
                  <button
                    type="button"
                    className="danger-link"
                    disabled={syncBusy}
                    onClick={handleClearCloud}
                  >
                    清除云端配置
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="cloud-config-box">
              <p className="muted">
                {hasLocalBackend
                  ? "本机全部功能（Feed 流、精读与观点卡片、偏好档案、抓取渠道与工作流、局域网 iOS 快捷指令）均已默认就绪，无需登录。如需在手机或异地跨端同步，或签发公网 iOS 快捷指令令牌，可按需连接云端账号。"
                  : "当前为远程跨端访问，需登录云端同步账号以读取与同步个人 Feed。"}
              </p>
              {effectiveSyncUrl && (
                <p className="muted">
                  默认同步服务：<code>{effectiveSyncUrl}</code>
                </p>
              )}
              <div className="workflow-buttons">
                <button
                  type="button"
                  className="primary"
                  onClick={() =>
                    onRequestCloudAuth({
                      reasonTitle: "连接云端跨端同步",
                      reasonDetail:
                        "登录或凭邀请码注册云端账号后，将解锁跨端同步状态、公网 iOS 快捷指令与 shortcut 令牌签发；本机全部功能始终完整可用。",
                    })
                  }
                >
                  登录 / 邀请码注册云端账号
                </button>
              </div>
            </div>
          )}

          {syncError && (
            <p className="error-text" role="alert">
              {syncError}
            </p>
          )}
          {syncMessage && (
            <p role="status" className="workflow-success">
              {syncMessage}
            </p>
          )}
        </section>

        {isCloudAuthenticated && (
          <section className="settings-section">
            <h3>提交网页 API（Shortcut Token）</h3>
            <ShortcutTokenIssuer
              client={client}
              serverUrl={cloudConfig.serverUrl}
              compact
              onRequestCloudAuth={onRequestCloudAuth}
              onCloudAuthExpired={onCloudAuthExpired}
            />
            {onOpenShortcut && (
              <div className="workflow-buttons">
                <button type="button" onClick={onOpenShortcut}>
                  查看完整接口参数与 iOS 快捷指令指引 →
                </button>
              </div>
            )}
          </section>
        )}

        <section className="settings-section">
          <h3>本机 Agent 与工作流设置</h3>
          {!hasLocalBackend ? (
            <p className="muted">
              当前为远程跨端访问，本机 Agent CLI（Codex / Claude / DSH 等）与抓取工作流仅在你的 Mac 本机运行和管理；本地 CLI 凭据与平台登录态永远不会上传至云端。
            </p>
          ) : (
            <>
              <p className="muted">
                仅用于创建与修复抓取工作流。模型留空时沿用该 CLI 自身默认配置。
              </p>
              {settings ? (
                <>
                  <label>
                    模型使用方
                    <select
                      value={settings.agent_provider}
                      disabled={busy}
                      onChange={(e) => {
                        setSettings({
                          ...settings,
                          agent_provider: e.target.value as Provider,
                          agent_model: "",
                          agent_model_provider: "",
                        });
                        setMessage("");
                        setError("");
                      }}
                    >
                      {settings.providers.map((p) => (
                        <option key={p.provider} value={p.provider}>
                          {names[p.provider]} ·{" "}
                          {p.provider === "openai_api"
                            ? p.configured
                              ? "已配置"
                              : "未配置"
                            : p.installed
                              ? "本机已安装"
                              : "未安装"}
                        </option>
                      ))}
                    </select>
                  </label>
                  {usingDsh && (
                    <>
                      <label>
                        DSH 模型
                        <select
                          value={
                            selectedModel
                              ? modelKey(selectedModel.provider, selectedModel.id)
                              : settings.agent_model
                                ? "saved"
                                : ""
                          }
                          disabled={busy || catalogLoading}
                          onChange={(event) => {
                            const value = event.target.value;
                            const model = dshModels.find(
                              (item) => modelKey(item.provider, item.id) === value,
                            );
                            setSettings({
                              ...settings,
                              agent_model: model?.id ?? "",
                              agent_model_provider: model?.provider ?? "",
                            });
                            setMessage("");
                            setError("");
                          }}
                        >
                          <option value="">沿用 DSH headless 默认模型</option>
                          {settings.agent_model && !selectedModel && (
                            <option value="saved">
                              {settings.agent_model_provider
                                ? settings.agent_model_provider + " / "
                                : ""}
                              {settings.agent_model}（当前填写）
                            </option>
                          )}
                          {Array.from(modelGroups, ([provider, models]) => (
                            <optgroup
                              key={provider}
                              label={
                                models[0].providerName === provider
                                  ? provider
                                  : `${models[0].providerName} · ${provider}`
                              }
                            >
                              {models.map((model) => (
                                <option
                                  key={model.id}
                                  value={modelKey(provider, model.id)}
                                >
                                  {model.name === model.id
                                    ? model.id
                                    : `${model.name} · ${model.id}`}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      </label>
                      <div className="workflow-buttons">
                        <button
                          disabled={busy || catalogLoading}
                          onClick={() => refreshCatalog((n) => n + 1)}
                        >
                          {catalogLoading ? "正在读取模型…" : "刷新模型列表"}
                        </button>
                      </div>
                      {catalogStatus && (
                        <p role="status" className="muted">
                          {catalogStatus}
                        </p>
                      )}
                    </>
                  )}
                  {(!usingDsh || !selectedModel) && (
                    <label>
                      模型名（选填）
                      <input
                        value={settings.agent_model}
                        maxLength={200}
                        disabled={busy}
                        placeholder="沿用默认模型"
                        onChange={(e) => {
                          setSettings({
                            ...settings,
                            agent_model: e.target.value,
                            agent_model_provider: "",
                          });
                          setMessage("");
                        }}
                      />
                    </label>
                  )}
                  {settings.agent_provider === "openai_api" && (
                    <p className="muted">
                      连接地址、Key 与默认模型沿用服务端 .env 的 PFEED_LLM_* 配置。
                    </p>
                  )}
                  <div className="workflow-buttons">
                    <button disabled={busy} onClick={() => void act(true)}>
                      {busy ? "正在处理…" : "测试连接"}
                    </button>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() => void act(false)}
                    >
                      保存设置
                    </button>
                  </div>
                </>
              ) : (
                !error && <p role="status">正在检测本机 CLI…</p>
              )}
              {error && (
                <p className="error-text" role="alert">
                  {error}
                </p>
              )}
              {message && <p role="status">{message}</p>}
            </>
          )}
        </section>
      </div>
    </Layer>
  );
}
export function WorkflowDraftList({
  api,
  revision,
  onOpen,
}: {
  api: Api;
  revision: number;
  onOpen: (id: string) => void;
}) {
  const [drafts, setDrafts] = useState<WorkflowDraftSummary[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      let delay = 8000;
      try {
        const value = await api<WorkflowDraftSummary[]>("/workflows/drafts");
        if (!mounted) return;
        setDrafts(value);
        setError("");
        if (value.some((draft) => draft.status === "running")) delay = 2000;
      } catch (error) {
        if (mounted) setError((error as Error).message);
      }
      if (mounted) timer = setTimeout(() => void refresh(), delay);
    };
    void refresh();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [api, revision]);
  if (!drafts.length && !error) return null;
  return (
    <section className="workflow-drafts" aria-label="工作流草稿">
      <h2>工作流草稿</h2>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {drafts.map((draft) => (
        <article key={draft.id} className="workflow-card">
          <p className="workflow-draft-prompt">{draft.prompt}</p>
          <span className="muted">
            {draft.status === "running"
              ? "编译试抓中"
              : draft.status === "failed"
                ? "需要重试"
                : draft.verified_until === null
                  ? "待完善"
                  : draft.verified_until <= Date.now()
                    ? "试抓已过期"
                    : "待确认"}
          </span>
          <button onClick={() => onOpen(draft.id)}>
            {draft.status === "running" ? "查看进度" : "打开草稿"}
          </button>
        </article>
      ))}
    </section>
  );
}

export function WorkflowDrawer({
  api,
  repairId,
  draftId,
  onClose,
  onUpdated,
}: {
  api: Api;
  repairId?: string;
  draftId?: string;
  onClose: () => void;
  onUpdated: () => Promise<void>;
}) {
  const [structured, setStructured] = useState<Structured>({
    schedule: { mode: "daily", times: ["08:00"] },
  });
  const [prompt, setPrompt] = useState("");
  const [id, setId] = useState(draftId);
  const [draft, setDraft] = useState<WorkflowDraft | null>(null);
  const [repair, setRepair] = useState<Repair | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [pollRevision, retryPoll] = useState(0);

  useEffect(() => {
    if (!id) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api<WorkflowDraft>("/workflows/drafts/" + id);
        if (!mounted) return;
        setDraft(next);
        setError("");
        if (next.status === "running")
          timer = setTimeout(() => void poll(), 1500);
      } catch (error) {
        if (mounted) setError((error as Error).message);
      }
    };
    void poll();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [api, id, pollRevision]);

  const request = async () => {
    setBusy(true);
    setError("");
    setDone("");
    try {
      if (repairId) {
        setRepair(null);
        setRepair(
          await api<Repair>("/jobs/" + repairId + "/repair", {
            userHint: prompt || undefined,
          }),
        );
      } else {
        const path = "/workflows/drafts" + (id ? "/" + id : "");
        const next = await api<WorkflowDraft>(
          path,
          id
            ? { feedback: prompt.trim() || undefined }
            : {
                prompt,
                structured: {
                  schedule: {
                    ...structured.schedule,
                    times: structured.schedule?.times?.slice().sort(),
                  },
                  channels: structured.channels?.map((c) => ({
                    ...c,
                    targets: c.targets?.map((t) => t.trim()).filter(Boolean),
                  })),
                },
              },
        );
        setDraft(next);
        if (id) retryPoll((value) => value + 1);
        else setId(next.id);
      }
      setPrompt("");
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (repairId) void request();
  }, []);
  const inProgress = draft?.status === "running" || (!!id && !draft && !error);
  const details =
    repair?.kind === "proposal" ? repair : inProgress ? null : draft?.proposal;
  const plan: WorkflowPlan | undefined = details?.plan;
  const expired = !!draft?.verified_until && draft.verified_until <= Date.now();
  const ready =
    !!details &&
    details.previews.length > 0 &&
    details.previews.every((p) => p.ok && p.titles.length > 0) &&
    (repairId ||
      (draft?.status === "ready" && !!draft.verified_until && !expired));
  const apply = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      if (repairId && repair?.kind === "proposal") {
        const value = await api<{ result?: { ok: boolean; error?: string } }>(
          "/jobs/" + repairId + "/repair",
          { apply: true, runNow: true, proposalId: repair.proposalId },
        );
        setDone(
          value.result?.ok
            ? "已应用修复并完成运行，账本已更新。"
            : "修复已应用，运行失败：" + (value.result?.error ?? "请查看账本"),
        );
      } else if (id) {
        await api("/workflows/drafts/" + id + "/commit", {});
        setDone("工作流已上线。可以关闭助手并运行整组。");
        setId(undefined);
        setDraft(null);
      }
      setRepair(null);
      await onUpdated();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Layer title="工作流助手" onClose={onClose} drawer>
      <div className="workflow-content">
        <div className="edition">
          {repairId ? "REPAIR YOUR SOURCE" : "MAKE ROOM FOR SIGNAL"}
        </div>
        <p>
          {repairId
            ? "根据当前配置与最近账本修复，先试抓，再应用。"
            : "说说你想持续读到什么，先看真实试抓样本，再确认上线。"}
        </p>
        {draft && (
          <p className="workflow-draft-prompt">
            <strong>抓取需求</strong>
            <br />
            {draft.prompt}
          </p>
        )}
        {draft?.structured && (
          <div className="workflow-target">
            {draft.structured.schedule &&
              scheduleLabel({
                schedule_mode: draft.structured.schedule.mode,
                schedule_times: draft.structured.schedule.times,
                schedule_minutes: draft.structured.schedule.intervalMinutes,
              })}
            {draft.structured.channels?.map((c) => (
              <div key={c.channel}>
                {channelLabel(c.channel)} · {c.method?.toUpperCase()}{" "}
                {[...(c.targets ?? []), ...(c.curatedIds ?? [])].join("、")}
              </div>
            ))}
          </div>
        )}
        {id && error && (
          <button onClick={() => retryPoll((value) => value + 1)}>
            刷新草稿
          </button>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void request();
          }}
        >
          <label htmlFor="workflow-prompt">
            {draft
              ? "补充需求（选填）"
              : details
                ? "继续微调"
                : repairId
                  ? "补充修复线索（选填）"
                  : "主题与关注意图"}
          </label>
          <textarea
            id="workflow-prompt"
            value={prompt}
            disabled={busy || inProgress || (!!id && !draft)}
            maxLength={id ? 4000 : 8000}
            required={!repairId && !id && !structured.channels?.length}
            placeholder={
              repairId
                ? "例如：排除教程营销，只看实现步骤"
                : "例如：产品与大模型一手动态，排除软广"
            }
            onChange={(e) => setPrompt(e.target.value)}
            rows={2}
          />
          {!repairId && !id && (
            <SourcePicker
              api={api}
              value={structured}
              onChange={setStructured}
              disabled={busy}
            />
          )}
          <button
            className="primary"
            disabled={
              busy ||
              inProgress ||
              (!!id && !draft) ||
              (!repairId &&
                !id &&
                !prompt.trim() &&
                !structured.channels?.length)
            }
          >
            {busy || inProgress
              ? "正在处理…"
              : draft
                ? prompt.trim()
                  ? "继续微调并试抓"
                  : draft.status === "failed"
                    ? "重新开始"
                    : "重新试抓"
                : details
                  ? "继续微调并试抓"
                  : repairId
                    ? "重新诊断与试抓"
                    : "编译并试抓"}
          </button>
        </form>
        {(busy || inProgress) && (
          <p role="status" className="workflow-progress">
            {ready && busy
              ? "正在应用已确认配置…"
              : repairId
                ? "正在诊断并试抓…"
                : draft
                  ? "后台正在编译或试抓。关闭页面后，可在「抓取渠道 → 工作流草稿」继续查看。"
                  : "正在读取或保存工作流草稿…"}
          </p>
        )}
        {(error || draft?.error) && (
          <p role="alert" className="error-text">
            {error || draft?.error}
          </p>
        )}
        {done && (
          <p role="status" className="workflow-success">
            {done}
          </p>
        )}
        {draft?.steps.length || details || repair?.kind === "guidance" ? (
          <ol className="workflow-steps">
            {(draft?.steps ?? details?.steps ?? repair?.steps ?? []).map(
              (step, i) => (
                <li key={i}>{step}</li>
              ),
            )}
          </ol>
        ) : null}
        {repair?.kind === "proposal" && (
          <div className="repair-diff">
            <h3>
              配置变更 · {diagnosisNames[repair.diagnosis] ?? repair.diagnosis}
            </h3>
            {changes(repair).map((change, i) => (
              <div key={i}>
                <strong>{change.label}</strong>
                <div className="config-comparison">
                  <pre aria-label="修改前">{display(change.before)}</pre>
                  <span>→</span>
                  <pre aria-label="修改后">{display(change.after)}</pre>
                </div>
              </div>
            ))}
          </div>
        )}
        {plan && (
          <>
            <h3>{plan.topic.name}</h3>
            <p className="muted">{plan.topic.intent_description}</p>
            {plan.jobs.map((job, i) => {
              const preview = details?.previews.find((p) => p.index === i);
              return (
                <article className="workflow-card" key={i}>
                  <div className="edition">工作流验货卡 · {i + 1}</div>
                  <h3>{job?.name ?? "待修正任务"}</h3>
                  <p>
                    {preview?.channelLabel ?? channelLabel(job?.channel)} ·{" "}
                    <span className="method-tag">
                      {(
                        preview?.fetchMethod ?? configuredMethod(job)
                      ).toUpperCase()}
                    </span>
                    {" · "}
                    {scheduleLabel(job)}
                  </p>
                  <p className="workflow-target">
                    {job?.target_type === "topic_search"
                      ? "主动搜索"
                      : "常驻来源"}{" "}
                    · {job?.config ? target(job.config) || "默认列表" : ""}
                  </p>
                  {preview?.stats && (
                    <p className="workflow-target">
                      扫描 {preview.stats.scanned} · 去重{" "}
                      {preview.stats.deduped} · 新样本 {preview.stats.newCount}
                    </p>
                  )}
                  {preview?.samples?.length ? (
                    preview.samples.map((sample) => (
                      <section className="workflow-sample" key={sample.url}>
                        <small>
                          {sample.channelLabel} ·{" "}
                          {sample.fetchMethod.toUpperCase()} ·{" "}
                          {sample.author || "作者未知"} ·{" "}
                          <time
                            title={
                              sample.published_at
                                ? new Date(sample.published_at).toLocaleString()
                                : ""
                            }
                          >
                            {relative(sample.published_at)}
                          </time>
                        </small>
                        <a href={sample.url} target="_blank" rel="noreferrer">
                          {sample.title || sample.url}
                        </a>
                        <small title={sample.url}>{sample.url}</small>
                        <p title={sample.summary}>
                          {sample.summary || "暂无摘要"}
                        </p>
                      </section>
                    ))
                  ) : preview?.titles.length ? (
                    <ol>
                      {preview.titles.map((title, n) => (
                        <li key={n}>{title}</li>
                      ))}
                    </ol>
                  ) : (
                    <p className="muted">尚无可展示的真实新样本</p>
                  )}
                  {preview?.warning && (
                    <p className="low-snr">{preview.warning}</p>
                  )}
                  {preview?.error && (
                    <p className="error-text">{preview.error}</p>
                  )}
                </article>
              );
            })}
          </>
        )}
        {[
          ...(details?.needsAuthHints ?? []),
          ...(repair?.kind === "guidance" ? repair.needsAuthHints : []),
        ].map((hint, i) => (
          <p className="low-snr" key={i}>
            {hint}
          </p>
        ))}
      </div>
      {details && (
        <footer className="workflow-confirm">
          <span>
            {ready
              ? "请核对配置与真实样本后确认"
              : expired
                ? "试抓样本已过期，请重新试抓"
                : "试抓未通过或没有新样本，请处理指引或继续微调"}
          </span>
          <button
            className="primary"
            disabled={busy || !ready}
            onClick={() => void apply()}
          >
            {repairId ? "应用并重跑" : "确认上线"}
          </button>
        </footer>
      )}
    </Layer>
  );
}
