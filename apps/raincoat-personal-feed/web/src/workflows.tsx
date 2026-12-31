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
  clearCloudConnectionConfig,
  formatMinutesAgo,
  getDefaultSyncUrl,
  logoutCloudSession,
  normalizeServerUrl,
  saveConnectionConfig,
  type ConnectionMode,
  type FeedApiClient,
  type SyncConnectionConfig,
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
  connection,
  onConnectionChange,
  onOpenShortcut,
  onClose,
}: {
  api: Api;
  client: FeedApiClient;
  connection: SyncConnectionConfig;
  onConnectionChange: (next: SyncConnectionConfig) => void;
  onOpenShortcut?: () => void;
  onClose: () => void;
}) {
  const defaultSyncUrl = getDefaultSyncUrl();
  const [mode, setMode] = useState<ConnectionMode>(connection.mode);
  const [serverUrl, setServerUrl] = useState(connection.serverUrl || defaultSyncUrl);
  const [clientToken, setClientToken] = useState(connection.clientToken);
  const [showToken, setShowToken] = useState(false);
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
  const isLocalActive = connection.mode === "local";

  useEffect(() => {
    if (!isLocalActive || !usingDsh) return;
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
  }, [isLocalActive, usingDsh, catalogRevision, api]);

  useEffect(() => {
    if (!isLocalActive) return;
    void api<AgentSettings & { providers: ProviderInfo[] }>("/settings")
      .then(setSettings)
      .catch((e) => setError(e.message));
  }, [isLocalActive, api]);

  const testCloud = async () => {
    setSyncBusy(true);
    setSyncError("");
    setSyncMessage("");
    try {
      const check = await client.testCloudConnection(serverUrl, clientToken);
      const runnerText = check.runnerStatus
        ? check.runnerStatus.runnerOnline
          ? "本机 Runner 在线"
          : check.runnerStatus.lastSeenAt
            ? `本机 Runner 离线（最后在线于 ${formatMinutesAgo(check.runnerStatus.lastSeenAt)}）`
            : "尚未检测到本机 Runner 上线"
        : "Runner 状态未返回";
      setSyncMessage(
        `连接成功：${check.displayName || check.userHandle}（${check.tokenScope}） · ${runnerText}`,
      );
    } catch (e) {
      setSyncError(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncBusy(false);
    }
  };

  const applyConnection = () => {
    setSyncError("");
    setSyncMessage("");
    if (mode === "cloud") {
      const cleanUrl = normalizeServerUrl(serverUrl);
      if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
        setSyncError("请输入有效的 Sync Server URL（以 http:// 或 https:// 开头）");
        return;
      }
      if (!clientToken.trim()) {
        setSyncError("请输入云端 Client Token");
        return;
      }
      const saved = saveConnectionConfig({
        mode: "cloud",
        serverUrl: cleanUrl,
        clientToken: clientToken.trim(),
      });
      setServerUrl(saved.serverUrl);
      onConnectionChange(saved);
      setSyncMessage("已切换至云端同步模式，数据将自动刷新。");
      return;
    }
    const saved = saveConnectionConfig({
      mode: "local",
      serverUrl: normalizeServerUrl(serverUrl),
      clientToken: clientToken.trim(),
    });
    onConnectionChange(saved);
    setSyncMessage("已切换至纯本地模式（直连同源 /api/*）。");
  };

  const clearCloud = () => {
    const cleared = clearCloudConnectionConfig();
    setMode("local");
    setServerUrl("");
    setClientToken("");
    setSyncError("");
    setSyncMessage("已清除本机浏览器中的云端同步凭据并切回纯本地模式。");
    onConnectionChange(cleared);
  };

  const logoutCloud = () => {
    const next = logoutCloudSession(serverUrl || connection.serverUrl);
    setMode("cloud");
    setServerUrl(next.serverUrl);
    setClientToken("");
    setSyncError("");
    setSyncMessage("");
    onConnectionChange(next);
    onClose();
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
      title="连接与阅读室设置"
      onClose={onClose}
      dialogClassName="shortcut-dialog"
    >
      <div className="workflow-content">
        <section className="settings-section">
          <h3>数据源与跨端同步</h3>
          <p className="muted">
            默认采用纯本地模式直连本机 <code>/api/*</code>；开启云端同步后，可在手机与多端跨设备接着看、记录观点并审批偏好档案。
          </p>
          <div className="segments mode-segments" role="tablist" aria-label="数据源模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "local"}
              className={mode === "local" ? "selected" : ""}
              onClick={() => {
                setMode("local");
                setSyncError("");
                setSyncMessage("");
              }}
            >
              纯本地模式（默认）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "cloud"}
              className={mode === "cloud" ? "selected" : ""}
              onClick={() => {
                setMode("cloud");
                if (!serverUrl && defaultSyncUrl) {
                  setServerUrl(defaultSyncUrl);
                }
                setSyncError("");
                setSyncMessage("");
              }}
            >
              云端同步模式（/v1/*）
            </button>
          </div>

          {mode === "cloud" ? (
            <div className="cloud-config-box">
              <label>
                Sync Server URL
                <input
                  type="url"
                  placeholder="https://sync.example.com 或 https://example.com/pfeed-sync"
                  value={serverUrl}
                  disabled={syncBusy}
                  onChange={(e) => setServerUrl(e.target.value)}
                />
              </label>
              <label>
                Client Token（scope: client）
                <div className="token-input-row">
                  <input
                    type={showToken ? "text" : "password"}
                    autoComplete="off"
                    placeholder="pfs_cli_..."
                    value={clientToken}
                    disabled={syncBusy}
                    onChange={(e) => setClientToken(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                  >
                    {showToken ? "隐藏" : "显示"}
                  </button>
                </div>
              </label>
              <p className="shortcut-warning">
                隐私说明：Sync Server URL 与 Client Token <strong>仅保存在当前浏览器的 localStorage</strong>，不会发送给任何第三方；平台 Cookie 与本地登录态永远只保留在你的 Mac 本机。
              </p>
              <div className="workflow-buttons">
                <button
                  type="button"
                  disabled={syncBusy || !serverUrl.trim() || !clientToken.trim()}
                  onClick={() => void testCloud()}
                >
                  {syncBusy ? "测试中…" : "测试连接"}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={syncBusy}
                  onClick={applyConnection}
                >
                  保存并启用云端同步
                </button>
                {connection.mode === "cloud" && connection.clientToken && (
                  <button
                    type="button"
                    disabled={syncBusy}
                    onClick={logoutCloud}
                  >
                    退出登录 / 切换账号
                  </button>
                )}
                {(connection.serverUrl || connection.clientToken) && (
                  <button
                    type="button"
                    className="danger-link"
                    disabled={syncBusy}
                    onClick={clearCloud}
                  >
                    清除并切回本地
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="workflow-buttons">
              <button
                type="button"
                className="primary"
                disabled={connection.mode === "local"}
                onClick={applyConnection}
              >
                {connection.mode === "local"
                  ? "当前已为纯本地模式"
                  : "切回纯本地模式"}
              </button>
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

        {connection.mode === "cloud" && client.isCloudConfigured && (
          <section className="settings-section">
            <h3>提交网页 API（Shortcut Token）</h3>
            <ShortcutTokenIssuer
              client={client}
              serverUrl={connection.serverUrl}
              compact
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
          <h3>本地 Agent 设置</h3>
          {!isLocalActive ? (
            <p className="muted">
              当前处于云端同步模式，本机抓取工作流与本地 Agent 配置请在 Mac 上切回「纯本地模式」或通过本地 Runner CLI 管理。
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
