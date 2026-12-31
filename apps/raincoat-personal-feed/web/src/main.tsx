import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Topic, FetchJob, IngestStatus } from "../../src/types";
import type { JobRun } from "../../src/db";
import "./style.css";
import {
  channelLabel,
  configuredMethod,
  scheduleLabel,
} from "../../src/collectors/catalog";
import {
  relative,
  SettingsDialog,
  WorkflowDraftList,
  WorkflowDrawer,
  type Api,
} from "./workflows";
import { IosShortcutDialog } from "./ios-shortcut";
import {
  ApiError,
  displayChannelLabel,
  FAILURE_CODE_LABELS,
  FeedApiClient,
  formatMinutesAgo,
  formatSeconds,
  getAppBaseUrl,
  INGEST_STATUS_LABELS,
  loadCloudSyncConfig,
  probeLocalBackend,
  READ_STATE_LABELS,
  type CloudAccountInfo,
  type CloudAuthRequest,
  type CloudSyncConfig,
  type FeedArticle,
  type FeedArticleDetail,
  type RunnerStatusData,
} from "./api";
import { CloudAuthCard } from "./cloud-auth";
import { ReaderDrawer } from "./reader";
import { PreferencesView } from "./preferences";

type Job = FetchJob & {
  lastRun: JobRun | null;
  recentRuns: JobRun[];
  lowSnrWarning: boolean;
  nextRunAt: string | null;
  running?: boolean;
};

type Briefing = {
  scoringRule: string;
  counts: {
    featured: number;
    candidate: number;
    manualUnread: number;
    totalUnread: number;
    bookmarked: number;
  };
  channelHealth: {
    id: string;
    name: string;
    status: string;
    enabled: boolean;
    error?: string;
  }[];
  updatedAt: string;
};

const dateTime = (date: string | null) =>
  date ? new Date(date).toLocaleString("zh-CN") : "尚未运行";

const targetLabels: Record<string, string> = {
  browserEngine: "浏览器引擎",
  podcastUrl: "节目链接",
  podcastId: "节目 ID",
};

const statuses: Record<string, string> = {
  ok: "正常",
  never_run: "尚未运行",
  auth_expired: "登录失效",
  rate_limited: "上游限流",
  schema_broken: "结构变化",
  upstream_error: "上游异常",
};

const passport = (item: FeedArticle) =>
  item.is_manual_ingest ? "手动收录" : item.source_label;

function ScorePill({ item }: { item: FeedArticle }) {
  return (
    <span
      className={`score ${item.score !== null && item.score >= 85 ? "high" : item.score !== null && item.score >= 70 ? "good" : ""}`}
    >
      {item.score ?? "—"}{" "}
      <small>{item.scoring_mode === "llm" ? "AI" : "规则"}</small>
    </span>
  );
}

function SafeImage({ src, alt = "文章配图" }: { src: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function RunnerStatusBar({
  status,
  hasLocalBackend,
  accountLabel,
  refreshing,
  onRefresh,
  onOpenSettings,
}: {
  status: RunnerStatusData | null;
  hasLocalBackend: boolean;
  accountLabel?: string;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenSettings: () => void;
}) {
  const online = Boolean(status?.runnerOnline);
  const primaryRunner = status?.runners?.[0];
  const deviceLabel = primaryRunner?.device_name
    ? ` · ${primaryRunner.device_name}`
    : "";
  const prefix = hasLocalBackend
    ? accountLabel
      ? `云端同步已连（${accountLabel}） · `
      : "云端同步已连 · "
    : "";

  return (
    <div
      className={`runner-status-bar ${online ? "online" : "offline"}`}
      role="status"
      aria-live="polite"
    >
      <div className="runner-status-main">
        <i className={`dot ${online ? "" : "warning"}`} />
        {online ? (
          <span>
            {prefix}
            <strong>本机 Runner 在线</strong>
            {deviceLabel}
            {status?.lastSeenAt
              ? ` · 心跳 ${formatMinutesAgo(status.lastSeenAt)}`
              : ""}
          </span>
        ) : status?.lastSeenAt ? (
          <span>
            {prefix}
            <strong>待本机 Runner 上线同步</strong>（最后在线于{" "}
            {formatMinutesAgo(status.lastSeenAt)}）
          </span>
        ) : (
          <span>
            {prefix}
            <strong>待本机 Runner 上线同步</strong>（尚未检测到 Mac Runner 心跳）
          </span>
        )}
      </div>
      <div className="runner-status-actions">
        <button type="button" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? "刷新中…" : "刷新状态"}
        </button>
        <button type="button" onClick={onOpenSettings}>
          同步设置
        </button>
      </div>
    </div>
  );
}

function App() {
  const initialSearch = new URLSearchParams(location.search);
  const initialTopic = initialSearch.get("topic") ?? "";
  const initialManual = initialTopic === "manual";

  const [localBackendState, setLocalBackendState] = useState<
    "checking" | "available" | "unavailable"
  >("checking");
  const [cloudConfig, setCloudConfig] = useState<CloudSyncConfig>(() =>
    loadCloudSyncConfig(),
  );
  const [cloudAccount, setCloudAccount] = useState<CloudAccountInfo | null>(
    null,
  );
  const [cloudAuthPrompt, setCloudAuthPrompt] =
    useState<CloudAuthRequest | null>(null);

  useEffect(() => {
    let live = true;
    const initialCloud = loadCloudSyncConfig();
    const probeClient = new FeedApiClient({
      hasLocalBackend: false,
      cloud: initialCloud,
    });
    void Promise.all([
      probeLocalBackend(),
      initialCloud.serverUrl
        ? probeClient.checkCloudSession(initialCloud.serverUrl)
        : Promise.resolve(null),
    ]).then(([available, user]) => {
      if (!live) return;
      setCloudAccount(user);
      setLocalBackendState(available ? "available" : "unavailable");
    });
    return () => {
      live = false;
    };
  }, []);

  const hasLocalBackend = localBackendState === "available";
  const client = useMemo(
    () =>
      new FeedApiClient({
        hasLocalBackend,
        cloud: cloudConfig,
        cloudUser: cloudAccount,
      }),
    [hasLocalBackend, cloudConfig, cloudAccount],
  );
  const usesCloudDataPlane = client.usesCloudDataPlane;
  const usesBrowserLocalWorkbench = client.usesBrowserLocalWorkbench;
  const isCloudAuthenticated = client.isCloudAuthenticated;

  const localApi: Api = useCallback(
    <T,>(path: string, data?: unknown, method?: string) =>
      client.localRequest<T>(path, data, method),
    [client],
  );

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutOpen, setShortcutOpen] = useState(false);
  const [workflow, setWorkflow] = useState<{
    repairId?: string;
    draftId?: string;
  } | null>(null);
  const [draftRevision, refreshDrafts] = useState(0);

  const [tab, setTab] = useState<"feed" | "preferences" | "jobs">("feed");
  const [topics, setTopics] = useState<Topic[]>([]);
  const [brief, setBrief] = useState<Briefing | null>(null);
  const [runnerStatus, setRunnerStatus] = useState<RunnerStatusData | null>(null);
  const [runnerRefreshing, setRunnerRefreshing] = useState(false);
  const [pendingProposalCount, setPendingProposalCount] = useState(0);
  const [items, setItems] = useState<FeedArticle[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);

  const [topic, setTopic] = useState(initialTopic);
  const [tier, setTier] = useState(initialManual ? "all" : "featured");
  const [statusFilter, setStatusFilter] = useState<IngestStatus | "">("");
  const [unread, setUnread] = useState(initialManual);
  const [bookmarked, setBookmarked] = useState(false);
  const [sort, setSort] = useState(initialManual ? "recent" : "score");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");

  const [url, setUrl] = useState(() => {
    const p = new URLSearchParams(location.search);
    return (
      p.get("clip") ??
      (location.pathname === "/clip" || location.pathname.endsWith("/clip")
        ? p.get("url")
        : "") ??
      ""
    );
  });
  const [clipTopic, setClipTopic] = useState("manual");
  const [ingesting, setIngesting] = useState(false);

  const [pendingItemId, setPendingItemId] = useState<string | null>(
    () => initialSearch.get("item")?.trim() || null,
  );
  const [pinned, setPinned] = useState<FeedArticle | null>(null);
  const [reading, setReading] = useState<FeedArticleDetail | null>(null);
  const [toast, setToast] = useState<{
    message: string;
    item?: FeedArticle;
  } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState<string[]>([]);
  const [dismiss, setDismiss] = useState<string | null>(null);

  const [cloudAuthNotice, setCloudAuthNotice] = useState("");
  const [doctor, setDoctor] = useState<Record<string, unknown> | null>(null);
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [doctorError, setDoctorError] = useState("");

  const requireCloudAuth = useCallback(
    (request: CloudAuthRequest) => {
      if (client.isCloudAuthenticated && cloudAccount && !request.forcePrompt) {
        void request.onSuccess?.(cloudConfig, cloudAccount, client);
        return true;
      }
      setCloudAuthPrompt(request);
      return false;
    },
    [client, cloudConfig, cloudAccount],
  );

  const handleCloudAuthExpired = useCallback(() => {
    setCloudAccount(null);
    setRunnerStatus(null);
    if (hasLocalBackend) {
      setToast({
        message:
          "云端登录状态已失效，本机全部功能不受影响；如需使用跨端同步请重新登录。",
      });
    } else {
      setToast({
        message:
          "登录状态已过期，已回到浏览器本地工作台；如需继续跨端同步请重新登录。",
      });
      setCloudAuthNotice("当前登录状态已过期，请重新登录。");
      setError("");
    }
  }, [hasLocalBackend]);

  const handleError = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.status === 401 && usesCloudDataPlane) {
        handleCloudAuthExpired();
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [usesCloudDataPlane, handleCloudAuthExpired],
  );

  const loadCloudStatus = useCallback(
    async (targetClient: FeedApiClient) => {
      if (!targetClient.isCloudAuthenticated) {
        setRunnerStatus(null);
        return;
      }
      try {
        const rs = await targetClient.getRunnerStatus();
        if (rs) setRunnerStatus(rs);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          handleCloudAuthExpired();
        }
      }
    },
    [handleCloudAuthExpired],
  );

  const loadMeta = useCallback(async () => {
    if (localBackendState === "checking") return;

    if (!hasLocalBackend) {
      setBrief(null);
      setJobs([]);
      setTopics([]);
      const [, prefRes] = await Promise.all([
        isCloudAuthenticated ? loadCloudStatus(client) : Promise.resolve(),
        client.getPreferences().catch(() => null),
      ]);
      if (prefRes?.supported) {
        setPendingProposalCount(
          prefRes.proposals.filter((p) => p.status === "pending").length,
        );
      } else {
        setPendingProposalCount(0);
      }
      if (!isCloudAuthenticated) {
        setRunnerStatus(null);
      }
      return;
    }

    const [b, t, j, prefRes] = await Promise.all([
      localApi<Briefing>("/briefing"),
      localApi<Topic[]>("/topics"),
      localApi<Job[]>("/jobs"),
      client.getPreferences().catch(() => null),
    ]);
    setBrief(b);
    setTopics(t);
    setJobs(j);
    if (prefRes?.supported) {
      setPendingProposalCount(
        prefRes.proposals.filter((p) => p.status === "pending").length,
      );
    } else {
      setPendingProposalCount(0);
    }
    if (isCloudAuthenticated) {
      void loadCloudStatus(client);
    } else {
      setRunnerStatus(null);
    }
  }, [
    localBackendState,
    hasLocalBackend,
    isCloudAuthenticated,
    client,
    localApi,
    loadCloudStatus,
  ]);

  const feedQuery = useCallback(
    (offset = 0) => ({
      topic: topic || undefined,
      tier: topic === "manual" ? "all" : tier,
      status: usesCloudDataPlane ? statusFilter : ("" as const),
      sort,
      unread,
      bookmarked,
      q: search,
      limit: 30,
      offset,
    }),
    [
      topic,
      tier,
      usesCloudDataPlane,
      statusFilter,
      sort,
      unread,
      bookmarked,
      search,
    ],
  );

  useEffect(() => {
    const t = setTimeout(() => setSearch(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    if (localBackendState === "checking") return;
    void loadMeta().catch(handleError);
  }, [localBackendState, loadMeta, handleError]);

  useEffect(() => {
    if (localBackendState === "checking" || !pendingItemId) {
      return;
    }
    let live = true;
    client
      .getItem(pendingItemId)
      .then((item) => {
        if (!live) return;
        setReading(item);
        setPinned(item);
        setPendingItemId(null);
      })
      .catch((e) => {
        if (!live) return;
        setPendingItemId(null);
        handleError(e);
      });
    return () => {
      live = false;
    };
  }, [localBackendState, pendingItemId, client, handleError]);

  useEffect(() => {
    if (localBackendState === "checking") {
      setLoading(true);
      return;
    }
    let live = true;
    setLoading(true);
    client
      .listFeed(feedQuery(0))
      .then(({ items: data, runnerStatus: rs }) => {
        if (!live) return;
        setItems(data);
        if (rs) setRunnerStatus(rs);
        setMore(data.length === 30);
        setError("");
      })
      .catch(handleError)
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [localBackendState, client, feedQuery, handleError]);

  const refresh = useCallback(async () => {
    if (localBackendState === "checking") return;
    await loadMeta();
    const { items: data, runnerStatus: rs } = await client.listFeed(
      feedQuery(0),
    );
    setItems(data);
    if (rs) setRunnerStatus(rs);
    setMore(data.length === 30);
  }, [localBackendState, loadMeta, client, feedQuery]);

  // Poll Mac runner status every 30s whenever cloud sync is connected
  useEffect(() => {
    if (localBackendState === "checking" || !isCloudAuthenticated) return;
    const poll = () => {
      if (document.visibilityState === "hidden") return;
      void client
        .getRunnerStatus()
        .then((rs) => {
          if (rs) setRunnerStatus(rs);
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 401) {
            handleCloudAuthExpired();
          }
        });
    };
    const timer = setInterval(poll, 30000);
    return () => clearInterval(timer);
  }, [localBackendState, isCloudAuthenticated, client, handleCloudAuthExpired]);

  // Gently poll feed while any item is still queued or processing in remote cloud view
  const hasInFlightItems = useMemo(
    () =>
      usesCloudDataPlane &&
      isCloudAuthenticated &&
      items.some(
        (i) => i.ingest_status === "queued" || i.ingest_status === "processing",
      ),
    [usesCloudDataPlane, isCloudAuthenticated, items],
  );

  useEffect(() => {
    if (!hasInFlightItems) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void client
        .listFeed(feedQuery(0))
        .then(({ items: data, runnerStatus: rs }) => {
          setItems(data);
          if (rs) setRunnerStatus(rs);
        })
        .catch(() => {});
    }, 6000);
    return () => clearInterval(timer);
  }, [hasInFlightItems, client, feedQuery]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 8000);
    return () => clearTimeout(timer);
  }, [toast]);

  const closeReader = useCallback(() => {
    setReading(null);
    const params = new URLSearchParams(location.search);
    if (params.has("item")) {
      params.delete("item");
      const next = params.toString();
      history.replaceState(
        null,
        "",
        location.pathname + (next ? `?${next}` : ""),
      );
    }
  }, []);

  const openManualList = useCallback(() => {
    setTab("feed");
    setTopic("manual");
    setTier("all");
    setStatusFilter("");
    setUnread(true);
    setBookmarked(false);
    setSort("recent");
    setQ("");
    setSearch("");
  }, []);

  const open = async (item: FeedArticle) => {
    try {
      const detail = await client.getItem(item.id);
      setReading(detail);
    } catch (e) {
      handleError(e);
    }
  };

  const patchItemLocally = useCallback(
    (itemId: string, patch: Partial<FeedArticle>) => {
      setItems((prev) =>
        prev.map((item) => (item.id === itemId ? { ...item, ...patch } : item)),
      );
      setPinned((prev) =>
        prev && prev.id === itemId ? { ...prev, ...patch } : prev,
      );
      setReading((prev) =>
        prev && prev.id === itemId ? { ...prev, ...patch } : prev,
      );
    },
    [],
  );

  const change = async (
    item: FeedArticle,
    state: {
      is_read?: boolean;
      is_bookmarked?: boolean;
      is_dismissed?: boolean;
      dismiss_reason?: string;
      promote?: boolean;
    },
  ) => {
    setBusy((b) => [...b, item.id]);
    try {
      const res = await client.updateProgress(item.id, {
        ...(state.is_read !== undefined
          ? { read_state: state.is_read ? "read" : "unread" }
          : {}),
        ...(state.is_bookmarked !== undefined
          ? { is_bookmarked: state.is_bookmarked }
          : {}),
        ...(state.is_dismissed !== undefined
          ? { is_dismissed: state.is_dismissed }
          : {}),
        ...(state.dismiss_reason !== undefined
          ? { dismiss_reason: state.dismiss_reason }
          : {}),
        ...(state.promote !== undefined ? { promote: state.promote } : {}),
      });
      if (res.item) {
        patchItemLocally(item.id, res.item);
      } else {
        patchItemLocally(item.id, {
          ...(state.is_read !== undefined
            ? { is_read: state.is_read, read_state: state.is_read ? "read" : "unread" }
            : {}),
          ...(state.is_bookmarked !== undefined
            ? { is_bookmarked: state.is_bookmarked }
            : {}),
          ...(state.is_dismissed !== undefined
            ? { is_dismissed: state.is_dismissed }
            : {}),
        });
      }
      setDismiss(null);
      await refresh();
    } catch (e) {
      handleError(e);
    } finally {
      setBusy((b) => b.filter((id) => id !== item.id));
    }
  };

  const retryItem = async (item: FeedArticle) => {
    setBusy((b) => [...b, item.id]);
    setError("");
    try {
      const result = await client.retryItem(item.id);
      setToast({
        message: result.message,
        item: result.item,
      });
      if (result.item) {
        patchItemLocally(item.id, result.item);
        if (reading?.id === item.id) {
          const fresh = await client.getItem(item.id);
          setReading(fresh);
        }
      } else if (usesCloudDataPlane) {
        patchItemLocally(item.id, {
          ingest_status: "queued",
          failure_code: null,
          failure_message: null,
        });
      }
      await refresh();
    } catch (e) {
      handleError(e);
    } finally {
      setBusy((b) => b.filter((id) => id !== item.id));
    }
  };

  const executeIngest = useCallback(
    async (
      targetClient: FeedApiClient,
      rawText: string,
      targetTopic: string,
    ) => {
      setIngesting(true);
      setError("");
      try {
        const result = await targetClient.ingest({
          text: rawText,
          topicId: targetTopic,
        });
        setUrl("");

        if (result.mode === "cloud") {
          setToast({ message: result.message });
          setTab("feed");
          setTopic("");
          setTier("all");
          setStatusFilter("");
          setUnread(false);
          setBookmarked(false);
          setSort("recent");
          setQ("");
          setSearch("");
          const { items: list, runnerStatus: rs } = await targetClient.listFeed({
            tier: "all",
            sort: "recent",
            limit: 30,
            offset: 0,
          });
          setItems(list);
          if (rs) setRunnerStatus(rs);
          setMore(list.length === 30);
        } else {
          setPinned(result.item);
          setToast({
            message: result.message,
            item: result.item,
          });
          await loadMeta();
          setTopic("manual");
          setTier("all");
          setSort("recent");
          setUnread(true);
          setBookmarked(false);
          setQ("");
          setSearch("");
          setTab("feed");
          const { items: list } = await targetClient.listFeed({
            topic: "manual",
            tier: "all",
            sort: "recent",
            unread: true,
            limit: 30,
            offset: 0,
          });
          setItems(list);
          setMore(list.length === 30);
        }
      } catch (e) {
        handleError(e);
      } finally {
        setIngesting(false);
      }
    },
    [handleError, loadMeta],
  );

  const ingest = async (e: React.FormEvent) => {
    e.preventDefault();
    const pendingText = url.trim();
    if (!pendingText) return;
    if (usesBrowserLocalWorkbench) {
      requireCloudAuth({
        reasonTitle: "登录以投递链接到云端队列",
        reasonDetail:
          "将文章或分享文案投递到云端队列需要绑定个人同步账号；登录成功后会自动把刚才粘贴的链接加入你的队列。",
        onSuccess: async (_nextConfig, _nextUser, nextClient) => {
          await executeIngest(nextClient, pendingText, clipTopic);
        },
      });
      return;
    }
    await executeIngest(client, pendingText, clipTopic);
  };

  const jobAction = async (job: Job, action: "run" | "toggle" | "delete") => {
    if (
      action === "delete" &&
      !confirm(`删除「${job.name}」及运行记录？已收录文章会保留。`)
    )
      return;
    setBusy((b) => [...b, job.id]);
    try {
      if (action === "run") {
        const r = await localApi<{
          result: {
            ok: boolean;
            error?: string;
            stats: { ingested: number; featured: number };
          };
        }>("/jobs/" + job.id + "/run", {});
        setToast({
          message: r.result.ok
            ? `运行完成：新入库 ${r.result.stats.ingested} 条，精选 ${r.result.stats.featured} 条`
            : `运行失败：${r.result.error ?? "请查看账本"}`,
        });
      } else {
        await localApi(
          "/jobs/" + job.id,
          action === "toggle" ? { enabled: !job.enabled } : undefined,
          action === "toggle" ? "PATCH" : "DELETE",
        );
      }
      await refresh();
    } catch (e) {
      handleError(e);
    } finally {
      setBusy((b) => b.filter((id) => id !== job.id));
    }
  };

  const runGroup = async (topicId: string) => {
    const key = "topic:" + topicId;
    setBusy((b) => [...b, key]);
    try {
      const result = await localApi<{
        summary: { total: number; succeeded: number; failed: number };
      }>("/workflows/run", { topicId });
      setToast({
        message: `整组运行完成：${result.summary.succeeded}/${result.summary.total} 成功，${result.summary.failed} 失败，逐项结果见账本。`,
      });
      await refresh();
    } catch (e) {
      handleError(e);
    } finally {
      setBusy((b) => b.filter((id) => id !== key));
    }
  };

  const groupedJobs = [...jobs].sort((a, b) =>
    a.topic_id.localeCompare(b.topic_id),
  );

  const actions = (item: FeedArticle) => (
    <div className="actions">
      <button
        disabled={busy.includes(item.id)}
        onClick={() => void change(item, { is_read: !item.is_read })}
      >
        {item.is_read ? "已读 ✓" : "标为已读"}
      </button>
      <button
        disabled={busy.includes(item.id)}
        aria-pressed={item.is_bookmarked}
        onClick={() =>
          void change(item, { is_bookmarked: !item.is_bookmarked })
        }
      >
        {item.is_bookmarked ? "已收藏 ★" : "收藏"}
      </button>
      {item.canonical_url && (
        <a href={item.canonical_url} target="_blank" rel="noopener noreferrer">
          原文 ↗
        </a>
      )}
    </div>
  );

  const broken =
    brief?.channelHealth.filter(
      (j) => j.enabled && !["ok", "never_run"].includes(j.status),
    ) ?? [];

  const cloudCounts = useMemo(() => {
    let queued = 0;
    let processing = 0;
    let needsAction = 0;
    let unreadCount = 0;
    for (const item of items) {
      if (item.ingest_status === "queued") queued += 1;
      else if (item.ingest_status === "processing") processing += 1;
      else if (
        item.ingest_status === "needs_local_action" ||
        item.ingest_status === "failed"
      ) {
        needsAction += 1;
      }
      if (item.read_state !== "read") unreadCount += 1;
    }
    return { queued, processing, needsAction, unreadCount };
  }, [items]);

  const visibleItems =
    !usesCloudDataPlane &&
    topic === "manual" &&
    pinned &&
    !pinned.is_read &&
    !pinned.is_dismissed &&
    !search &&
    !bookmarked
      ? [pinned, ...items.filter((i) => i.id !== pinned.id)]
      : items;

  const renderCard = (item: FeedArticle) => {
    const isNonReady = item.ingest_status !== "ready";
    const needsAction =
      item.ingest_status === "needs_local_action" ||
      item.ingest_status === "failed";

    if (isNonReady) {
      return (
        <article
          className={`article-card status-card status-${item.ingest_status}`}
          key={item.id}
        >
          <div className="passport">
            <span className={`status-badge status-${item.ingest_status}`}>
              {item.ingest_status === "processing" && (
                <i className="pulse-dot" />
              )}
              {INGEST_STATUS_LABELS[item.ingest_status]}
            </span>
            <span className="channel">
              {displayChannelLabel(item.channel)}
            </span>
            {item.failure_code && (
              <span className="failure-code-tag">
                {FAILURE_CODE_LABELS[item.failure_code] ?? item.failure_code}
              </span>
            )}
            <time dateTime={item.updated_at || item.created_at}>
              {relative(item.updated_at || item.created_at)}
            </time>
          </div>

          <h2>
            <button onClick={() => void open(item)}>{item.title}</button>
          </h2>

          {needsAction && item.failure_message && (
            <p className="status-failure-msg">{item.failure_message}</p>
          )}

          {item.ingest_status === "queued" && (
            <p className="one-liner muted">
              {runnerStatus?.runnerOnline
                ? "已加入同步队列，等待 Mac 本机 Runner 拉取抓取与预译。"
                : "已加入同步队列，待 Mac 上线后自动拉取处理。"}
            </p>
          )}

          {item.ingest_status === "processing" && (
            <p className="one-liner muted">
              本机 Runner 正在抓取正文、转写音视频或预译双语段落…
            </p>
          )}

          {item.raw_share_text && (
            <blockquote className="raw-share-quote">
              {item.raw_share_text}
            </blockquote>
          )}

          {(item.canonical_url || item.extracted_url) && (
            <p className="preserved-url">
              <span>原链</span>
              <a
                href={item.canonical_url || item.extracted_url || "#"}
                target="_blank"
                rel="noopener noreferrer"
              >
                {item.canonical_url || item.extracted_url}
              </a>
            </p>
          )}

          <footer>
            <button className="read-link" onClick={() => void open(item)}>
              查看详情 →
            </button>
            {needsAction && (
              <button
                type="button"
                className="primary retry-btn"
                disabled={busy.includes(item.id)}
                onClick={() => void retryItem(item)}
              >
                {busy.includes(item.id) ? "重试中…" : "一键重试 ↻"}
              </button>
            )}
            {actions(item)}
          </footer>
        </article>
      );
    }

    return (
      <article className="article-card" key={item.id}>
        <div className="passport">
          {item.is_sample && <span className="sample-badge">示例</span>}
          <span>{passport(item)}</span>
          <span className="channel">{displayChannelLabel(item.channel)}</span>
          {item.media_type !== "article" && (
            <span className="channel">
              {item.media_type === "podcast" ? "播客" : "视频"}
            </span>
          )}
          <time dateTime={item.published_at ?? item.created_at}>
            {relative(item.published_at ?? item.created_at)}
          </time>
          <ScorePill item={item} />
        </div>
        <h2>
          <button onClick={() => void open(item)}>{item.title}</button>
        </h2>

        {(item.read_state !== "unread" ||
          item.scroll_percent > 0 ||
          item.playback_seconds > 0 ||
          item.has_translation ||
          item.has_transcript ||
          item.note_count > 0) && (
          <div className="card-learning-badges">
            {item.read_state !== "unread" && (
              <span className={`meta-chip state-${item.read_state}`}>
                {READ_STATE_LABELS[item.read_state]}
                {item.read_state === "reading" && item.scroll_percent > 0
                  ? ` ${Math.round(item.scroll_percent)}%`
                  : ""}
              </span>
            )}
            {item.playback_seconds >= 5 && (
              <span className="meta-chip">
                播至 {formatSeconds(item.playback_seconds)}
              </span>
            )}
            {item.has_translation && (
              <span className="meta-chip accent">双语译文</span>
            )}
            {item.has_transcript && (
              <span className="meta-chip accent">逐字稿</span>
            )}
            {item.note_count > 0 && (
              <span className="meta-chip">{item.note_count} 条观点</span>
            )}
          </div>
        )}

        <p className="one-liner">{item.summary_one_liner}</p>
        {item.key_points.length > 0 && (
          <ul className="keypoints">
            {item.key_points.slice(0, 3).map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        )}
        {item.human_anchor ? (
          <blockquote>{item.human_anchor}</blockquote>
        ) : item.media_urls[0] ? (
          <div className="preview">
            <SafeImage key={item.media_urls[0]} src={item.media_urls[0]} />
          </div>
        ) : null}
        <p className="reason">
          <span>评分依据</span>
          {item.score_reason ?? "等待评分"}
        </p>
        <footer>
          <button className="read-link" onClick={() => void open(item)}>
            精读 →
          </button>
          {actions(item)}
          <button
            onClick={() => setDismiss(dismiss === item.id ? null : item.id)}
          >
            不感兴趣
          </button>
          {!usesCloudDataPlane && item.score_tier === "candidate" && (
            <button
              disabled={busy.includes(item.id)}
              onClick={() => void change(item, { promote: true })}
            >
              捞进精选 ↑
            </button>
          )}
        </footer>
        {dismiss === item.id && (
          <div className="dismiss-reasons" aria-label="屏蔽原因">
            {["软广营销", "太水没干货", "偏题", "重复看过"].map((reason) => (
              <button
                key={reason}
                disabled={busy.includes(item.id)}
                onClick={() =>
                  void change(item, {
                    is_dismissed: true,
                    dismiss_reason: reason,
                  })
                }
              >
                {reason}
              </button>
            ))}
            <button onClick={() => setDismiss(null)}>取消</button>
          </div>
        )}
      </article>
    );
  };

  return (
    <>
      <header className="masthead">
        <div className="topline">
          <a className="brand" href={getAppBaseUrl()}>
            Raincoat<span>个人情报阅读室</span>
          </a>
          <nav aria-label="主导航">
            <button
              className={tab === "feed" ? "active" : ""}
              onClick={() => setTab("feed")}
            >
              Feed 流
            </button>
            <button
              className={tab === "preferences" ? "active" : ""}
              onClick={() => setTab("preferences")}
            >
              偏好档案
              {pendingProposalCount > 0 && (
                <i className="nav-badge">{pendingProposalCount}</i>
              )}
            </button>
            <button
              className={tab === "jobs" ? "active" : ""}
              onClick={() => setTab("jobs")}
            >
              抓取渠道{broken.length > 0 && <i className="dot warning" />}
            </button>
            <button onClick={() => setShortcutOpen(true)}>iOS 快捷指令</button>
            {localBackendState !== "checking" &&
              (isCloudAuthenticated && cloudAccount ? (
                <button
                  type="button"
                  className="nav-cloud-btn connected nav-user-btn"
                  title={`已登录：${cloudAccount.displayName} (@${cloudAccount.username})`}
                  onClick={() => setSettingsOpen(true)}
                >
                  {cloudAccount.avatarUrl ? (
                    <img
                      className="user-avatar-chip small"
                      src={cloudAccount.avatarUrl}
                      alt={cloudAccount.displayName}
                    />
                  ) : (
                    <span className="user-avatar-chip small">
                      {(cloudAccount.displayName || cloudAccount.username || "U")
                        .slice(0, 1)
                        .toUpperCase()}
                    </span>
                  )}
                  <span>{cloudAccount.displayName}</span>
                  <i
                    className={`dot ${runnerStatus?.runnerOnline ? "" : "warning"}`}
                  />
                </button>
              ) : (
                <button
                  type="button"
                  className="nav-cloud-btn"
                  onClick={() =>
                    requireCloudAuth({
                      reasonTitle: "登录个人同步账号",
                      reasonDetail: hasLocalBackend
                        ? "登录或凭邀请码注册账号后，可在手机等其他设备跨端同步阅读进度、观点卡片与偏好档案，并生成公网 iOS 快捷指令。本机全部功能无需登录即可使用。"
                        : "登录或凭邀请码注册账号后，可开启跨端同步、云端队列投递与公网 iOS 快捷指令。未登录时可直接在当前浏览器本地工作台体验全部精读功能。",
                    })
                  }
                >
                  登录
                </button>
              ))}
            <button onClick={() => setSettingsOpen(true)}>设置</button>
          </nav>
        </div>
        <form className="clip" onSubmit={ingest}>
          <label className="clip-label" htmlFor="clip-url">
            留住值得读的
          </label>
          <input
            id="clip-url"
            type="text"
            inputMode="url"
            required
            placeholder={
              usesCloudDataPlane
                ? "粘贴文章链接或社媒分享文案（秒入队，本机离线也可提交）…"
                : usesBrowserLocalWorkbench
                  ? "粘贴链接投递到云端队列（按需登录账号后自动提交）…"
                  : "粘贴文章链接或社媒分享文案…"
            }
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          {hasLocalBackend && (
            <select
              aria-label="收录主题"
              value={clipTopic}
              onChange={(e) => setClipTopic(e.target.value)}
            >
              {topics.length ? (
                topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))
              ) : (
                <option value="manual">手动收录·待精读</option>
              )}
            </select>
          )}
          <button className="primary" disabled={ingesting}>
            {ingesting
              ? usesCloudDataPlane
                ? "正在入队…"
                : "正在提取并打分…"
              : hasLocalBackend
                ? "收录 ↗"
                : "投递到云端 ↗"}
          </button>
        </form>
      </header>

      <main>
        {localBackendState !== "checking" && usesBrowserLocalWorkbench && (
          <div className="local-workbench-banner" role="status">
            <div className="local-workbench-banner-text">
              <span className="sample-badge">本地工作台</span>
              <span>
                免登录即可精读内置的 3 条示例内容（双语对照、播客导读、精选长文），观点卡片、阅读进度与偏好档案均真实保存在本机浏览器。
              </span>
            </div>
            <div className="runner-status-actions">
              <button
                type="button"
                className="primary"
                onClick={() =>
                  requireCloudAuth({
                    reasonTitle: "登录以开启跨端同步",
                    reasonDetail:
                      "登录后即可同步你的个人云端 Feed、投递链接到云端队列并一键生成公网 iOS 快捷指令。",
                  })
                }
              >
                登录开启跨端同步
              </button>
              <button
                type="button"
                onClick={() => {
                  void client.workbench
                    .resetToSamples()
                    .then(() => refresh())
                    .then(() =>
                      setToast({ message: "已恢复 3 条内置示例内容与初始偏好档案。" }),
                    );
                }}
              >
                重置示例
              </button>
            </div>
          </div>
        )}

        {localBackendState !== "checking" && isCloudAuthenticated && (
          <RunnerStatusBar
            status={runnerStatus}
            hasLocalBackend={hasLocalBackend}
            accountLabel={cloudAccount?.displayName || cloudAccount?.username}
            refreshing={runnerRefreshing}
            onRefresh={() => {
              setRunnerRefreshing(true);
              void refresh()
                .catch(handleError)
                .finally(() => setRunnerRefreshing(false));
            }}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        )}

        {error && (
          <div role="alert" className="error">
            <span>{error}</span>
            <button
              onClick={() => {
                setError("");
                void refresh().catch(handleError);
              }}
            >
              重试
            </button>
          </div>
        )}

        {localBackendState === "checking" ? (
          <div className="empty" role="status" style={{ marginTop: 32 }}>
            正在连接个人阅读室…
          </div>
        ) : tab === "feed" ? (
          <>
            <section className="briefing">
              <div className="edition">
                YOUR DAILY READING{" "}
                <span>
                  {usesCloudDataPlane
                    ? "跨端同步 · 随时扔进来，随时接着看"
                    : usesBrowserLocalWorkbench
                      ? "浏览器本地工作台 · 免登录直接精读与记观点"
                      : isCloudAuthenticated
                        ? "本机全量运行 · 跨端同步已连接"
                        : "把注意力留给好内容"}
                </span>
              </div>
              <div className="brief-line">
                <h1>今日，值得读。</h1>
                {!hasLocalBackend ? (
                  <p>
                    当前列表 <b>{items.length}</b> 条 <em>·</em> 未读{" "}
                    <b>{cloudCounts.unreadCount}</b> 条
                    {usesCloudDataPlane &&
                      cloudCounts.queued + cloudCounts.processing > 0 && (
                        <>
                          {" "}
                          <em>·</em> 队列处理中{" "}
                          <b>{cloudCounts.queued + cloudCounts.processing}</b> 条
                        </>
                      )}
                    {usesCloudDataPlane && cloudCounts.needsAction > 0 && (
                      <>
                        {" "}
                        <em>·</em>{" "}
                        <button
                          type="button"
                          className="brief-manual-link"
                          onClick={() => setStatusFilter("needs_local_action")}
                        >
                          需本机处理 <b>{cloudCounts.needsAction}</b> 条
                        </button>
                      </>
                    )}
                  </p>
                ) : (
                  <p>
                    精选 <b>{brief?.counts.featured ?? "—"}</b> 条 <em>·</em>{" "}
                    候选 <b>{brief?.counts.candidate ?? "—"}</b> 条 <em>·</em>{" "}
                    <button
                      type="button"
                      className="brief-manual-link"
                      onClick={openManualList}
                    >
                      待精读 <b>{brief?.counts.manualUnread ?? "—"}</b> 条
                    </button>
                  </p>
                )}
              </div>
              {hasLocalBackend && (
                <div className="brief-foot">
                  <details>
                    <summary>如何打分？贴合主题 + 干货 − 水文</summary>
                    <p>
                      {brief?.scoringRule} 手动收录始终保留在精选中；AI
                      不可用时采用规则评分。
                    </p>
                  </details>
                  {broken.map((j) => (
                    <button
                      key={j.id}
                      className="health"
                      onClick={() => {
                        setTab("jobs");
                        setTimeout(
                          () =>
                            document
                              .getElementById("job-" + j.id)
                              ?.scrollIntoView({
                                behavior: "smooth",
                                block: "center",
                              }),
                          0,
                        );
                      }}
                    >
                      {j.name} · {statuses[j.status]}
                    </button>
                  ))}
                </div>
              )}
            </section>

            {usesCloudDataPlane ? (
              <div className="topics" role="group" aria-label="队列与内容状态">
                {(
                  [
                    ["", "全部内容"],
                    ["ready", "可精读"],
                    ["queued", "已入队"],
                    ["processing", "本机处理中"],
                    ["needs_local_action", "需本机处理"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value || "all"}
                    className={statusFilter === value ? "selected" : ""}
                    onClick={() => setStatusFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : hasLocalBackend ? (
              <div className="topics" role="group" aria-label="主题">
                <button
                  className={!topic ? "selected" : ""}
                  onClick={() => setTopic("")}
                >
                  全部
                </button>
                <button
                  className={topic === "manual" ? "selected" : ""}
                  onClick={openManualList}
                >
                  手动收录·待精读 <span>{brief?.counts.manualUnread ?? 0}</span>
                </button>
                {topics
                  .filter((t) => t.id !== "manual")
                  .map((t) => (
                    <button
                      key={t.id}
                      className={topic === t.id ? "selected" : ""}
                      onClick={() => setTopic(t.id)}
                    >
                      {t.name}
                    </button>
                  ))}
              </div>
            ) : null}

            <section className="filters" aria-label="Feed 筛选">
              {hasLocalBackend && (
                <div className="segments">
                  {[
                    ["featured", "精选"],
                    ["candidate", "候选池"],
                    ["all", "全部"],
                  ].map(([value, label]) => (
                    <button
                      key={value}
                      className={tier === value ? "selected" : ""}
                      onClick={() => setTier(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={unread}
                  onChange={(e) => setUnread(e.target.checked)}
                />
                仅未读
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={bookmarked}
                  onChange={(e) => setBookmarked(e.target.checked)}
                />
                已收藏
              </label>
              <select
                aria-label="排序"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
              >
                <option value="score">分数优先</option>
                <option value="recent">最近收录</option>
                <option value="latest">发布时间最新</option>
              </select>
              <input
                type="search"
                aria-label="搜索文章"
                placeholder="搜索标题、摘要、正文"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </section>

            <div className="feed-label">
              <span>
                {usesCloudDataPlane
                  ? "云端同步队列与精读清单"
                  : topic === "manual"
                    ? "留给自己的阅读清单"
                    : "经过筛选，仍保留你的判断"}
              </span>
              <span>{loading ? "正在整理…" : `${visibleItems.length} 条内容`}</span>
            </div>

            {loading ? (
              <div className="empty" role="status">
                正在整理阅读清单…
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="empty">
                <h2>给好内容留个位置。</h2>
                <p>
                  {usesCloudDataPlane
                    ? "在上方粘贴任意文章、小红书、X 或播客链接即可秒入队；Mac Runner 上线后会自动抓取与预译。"
                    : "粘贴一篇想读的文章，或调整筛选条件。抓取任务可以直接和 Agent 对话创建。"}
                </p>
              </div>
            ) : (
              <div className="feed-grid">{visibleItems.map(renderCard)}</div>
            )}

            {more && !loading && (
              <button
                className="load-more"
                onClick={async () => {
                  try {
                    const { items: data } = await client.listFeed(
                      feedQuery(items.length),
                    );
                    setItems((old) => [...old, ...data]);
                    setMore(data.length === 30);
                  } catch (e) {
                    handleError(e);
                  }
                }}
              >
                再读一些 ↓
              </button>
            )}
          </>
        ) : tab === "preferences" ? (
          <PreferencesView
            client={client}
            onOpenSettings={() => setSettingsOpen(true)}
            onPendingCountChange={setPendingProposalCount}
          />
        ) : !hasLocalBackend ? (
          <div className="empty pref-local-empty" style={{ marginTop: 32 }}>
            <h2>抓取渠道与工作流仅在 Mac 本机运行。</h2>
            <p>
              当前为远程跨端访问。所有平台 Cookie、浏览器登录态和常驻定时抓取渠道均仅保留在你的 Mac 本机，永远不上云。如需新建、运行或修复抓取渠道，请在 Mac 上直接打开本地个人阅读室。
            </p>
          </div>
        ) : (
          <>
            <section className="channel-heading">
              <div className="edition">YOUR SOURCES, IN PLAIN SIGHT</div>
              <h1>抓取有来路，运行有账本。</h1>
              <p>在这里查看渠道、立即运行，或让一个源休息一下。</p>
            </section>
            <div className="workflow-create">
              <button className="primary" onClick={() => setWorkflow({})}>
                创建工作流
              </button>
              <span className="muted">先试抓验货，确认后上线。</span>
            </div>
            <WorkflowDraftList
              api={localApi}
              revision={draftRevision}
              onOpen={(draftId) => setWorkflow({ draftId })}
            />
            <div className="jobs">
              {jobs.length === 0 && (
                <div className="empty">
                  <h2>还没有常驻的抓取渠道。</h2>
                  <p>把你关心的主题和常看的账号告诉 Agent，就可以开始试抓。</p>
                </div>
              )}
              {groupedJobs.map((job, index) => (
                <React.Fragment key={job.id}>
                  {(index === 0 ||
                    groupedJobs[index - 1].topic_id !== job.topic_id) && (
                    <div className="topic-run-heading">
                      <h2>
                        {topics.find((t) => t.id === job.topic_id)?.name ??
                          job.topic_id}
                      </h2>
                      <button
                        disabled={
                          busy.includes("topic:" + job.topic_id) ||
                          !jobs.some(
                            (j) => j.topic_id === job.topic_id && j.enabled,
                          ) ||
                          jobs.some(
                            (j) =>
                              j.topic_id === job.topic_id &&
                              (j.running || busy.includes(j.id)),
                          )
                        }
                        onClick={() => void runGroup(job.topic_id)}
                      >
                        {busy.includes("topic:" + job.topic_id)
                          ? "整组运行中…"
                          : "运行整组"}
                      </button>
                    </div>
                  )}
                  <article
                    id={"job-" + job.id}
                    className="job-card"
                    key={job.id}
                  >
                    <div className="job-title">
                      <h2>
                        <i
                          className={`dot ${!job.enabled ? "paused" : job.lastRun && job.lastRun.status !== "ok" ? "warning" : ""}`}
                        />
                        {job.name}
                      </h2>
                      <span>
                        {!job.enabled
                          ? "已暂停"
                          : job.running || busy.includes(job.id)
                            ? "运行中"
                            : "已启用"}
                      </span>
                    </div>
                    <div className="job-tags">
                      <span>{channelLabel(job.channel)}</span>
                      <span>
                        {job.fetch_mode === "browser" &&
                        (!job.config.browserEngine ||
                          job.config.browserEngine === "auto")
                          ? "EGO → CDP"
                          : configuredMethod(job).toUpperCase()}
                      </span>
                      <span>
                        {topics.find((t) => t.id === job.topic_id)?.name ??
                          job.topic_id}
                      </span>
                      <span>
                        {job.target_type === "topic_search"
                          ? "主动搜索"
                          : "常驻来源"}
                      </span>
                    </div>
                    <p className="target">
                      {Object.entries(job.config)
                        .filter(([key]) =>
                          [
                            "url",
                            "urls",
                            "podcastUrl",
                            "podcastId",
                            "node",
                            "query",
                            "account",
                            "keywords",
                            "subreddit",
                            "feed",
                            "browserEngine",
                          ].includes(key),
                        )
                        .map(
                          ([k, v]) =>
                            `${targetLabels[k] ?? k}: ${Array.isArray(v) ? v.join("、") : String(v)}`,
                        )
                        .join(" · ")}
                    </p>
                    <div className="schedule">
                      {scheduleLabel(job)} · 下次：
                      {job.enabled ? dateTime(job.nextRunAt) : "已暂停"}
                    </div>
                    {job.lastRun ? (
                      <div className="run-summary">
                        <div>
                          <strong>
                            {statuses[job.lastRun.status] ?? job.lastRun.status}
                          </strong>
                          <span>
                            {dateTime(job.lastRun.finished_at)} ·{" "}
                            {(job.lastRun.duration_ms / 1000).toFixed(1)} 秒
                          </span>
                        </div>
                        <p>
                          扫描 {job.lastRun.scanned_count} → 去重{" "}
                          {job.lastRun.deduped_count} → 新入库{" "}
                          {job.lastRun.ingested_count} → 进精选{" "}
                          {job.lastRun.featured_count}
                        </p>
                        {job.lastRun.error_message && (
                          <p className="error-text">
                            {job.lastRun.error_message}
                          </p>
                        )}
                      </div>
                    ) : (
                      <p className="muted">尚未运行，可以先运行一次看看。</p>
                    )}
                    {job.lowSnrWarning && (
                      <p className="low-snr">
                        最近精选率低于 5%，可以和 Agent 一起收窄主题或更换来源。
                      </p>
                    )}
                    <details className="run-log">
                      <summary>最近 {job.recentRuns.length} 次运行记录</summary>
                      <div className="table-scroll">
                        <table>
                          <thead>
                            <tr>
                              <th>时间 / 触发</th>
                              <th>状态 / 耗时</th>
                              <th>扫描 → 去重 → 入库 → 精选</th>
                            </tr>
                          </thead>
                          <tbody>
                            {job.recentRuns.map((run) => (
                              <React.Fragment key={run.id}>
                                <tr>
                                  <td>
                                    {dateTime(run.started_at)}
                                    <small>
                                      {run.trigger === "scheduled"
                                        ? "定时"
                                        : "手动"}
                                    </small>
                                  </td>
                                  <td>
                                    {statuses[run.status]}
                                    <small>
                                      {(run.duration_ms / 1000).toFixed(1)} 秒
                                    </small>
                                  </td>
                                  <td>
                                    {run.scanned_count} → {run.deduped_count} →{" "}
                                    {run.ingested_count} → {run.featured_count}
                                  </td>
                                </tr>
                                {run.error_message && (
                                  <tr>
                                    <td colSpan={3} className="error-text">
                                      {run.error_message}
                                    </td>
                                  </tr>
                                )}
                              </React.Fragment>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                    <footer className="job-actions">
                      <button
                        disabled={
                          job.running ||
                          busy.includes(job.id) ||
                          busy.includes("topic:" + job.topic_id)
                        }
                        onClick={() => setWorkflow({ repairId: job.id })}
                      >
                        智能修复
                      </button>
                      <button
                        className="primary"
                        disabled={busy.includes(job.id) || job.running}
                        onClick={() => void jobAction(job, "run")}
                      >
                        {busy.includes(job.id) || job.running
                          ? "正在处理…"
                          : "立即运行"}
                      </button>
                      <button
                        disabled={busy.includes(job.id)}
                        onClick={() => void jobAction(job, "toggle")}
                      >
                        {job.enabled ? "暂停" : "启用"}
                      </button>
                      <button
                        className="delete"
                        disabled={busy.includes(job.id) || job.running}
                        onClick={() => void jobAction(job, "delete")}
                      >
                        删除
                      </button>
                    </footer>
                  </article>
                </React.Fragment>
              ))}
            </div>
            <details
              className="doctor"
              onToggle={(e) => {
                if (e.currentTarget.open && !doctor && !doctorBusy) {
                  setDoctorBusy(true);
                  setDoctorError("");
                  void localApi<Record<string, unknown>>("/doctor")
                    .then(setDoctor)
                    .catch((e) => setDoctorError(e.message))
                    .finally(() => setDoctorBusy(false));
                }
              }}
            >
              <summary>本机通道状态（Doctor）</summary>
              <p className="muted">
                仅检查本机工具与配置，远端连通性及登录状态需实际试抓确认。
              </p>
              {doctorBusy ? (
                <p>正在检查本机工具…</p>
              ) : doctorError ? (
                <p role="alert">{doctorError}</p>
              ) : doctor ? (
                <div className="doctor-grid">
                  {Object.entries(
                    (doctor.backends ?? {}) as Record<
                      string,
                      Record<string, unknown>
                    >,
                  ).map(([name, value]) => (
                    <div key={name}>
                      <strong>{name}</strong>
                      <span>
                        {value.installed === false
                          ? "未安装"
                          : value.available || value.installed
                            ? "本机可用"
                            : value.configured || value.enabled
                              ? "已配置"
                              : "未配置"}
                      </span>
                      <p>{String(value.detail ?? value.check ?? "")}</p>
                    </div>
                  ))}
                </div>
              ) : null}
            </details>
          </>
        )}

        <div className="page-footer">
          Raincoat <span>少一点噪声，多一点值得读的。</span>
        </div>
      </main>

      {toast && (
        <div className="toast" role="status">
          <span>{toast.message}</span>
          {toast.item && (
            <button
              onClick={() => {
                void open(toast.item!);
                setToast(null);
              }}
            >
              现在精读 →
            </button>
          )}
          <button aria-label="关闭提示" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}

      {reading && (
        <ReaderDrawer
          client={client}
          item={reading}
          busy={busy.includes(reading.id)}
          onClose={closeReader}
          onItemPatch={patchItemLocally}
          onRetry={retryItem}
        />
      )}

      {shortcutOpen && (
        <IosShortcutDialog
          api={localApi}
          client={client}
          cloudConfig={cloudConfig}
          onRequestCloudAuth={requireCloudAuth}
          onCloudAuthExpired={handleCloudAuthExpired}
          onClose={() => setShortcutOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          api={localApi}
          client={client}
          cloudConfig={cloudConfig}
          cloudAccount={cloudAccount}
          runnerStatus={runnerStatus}
          onRequestCloudAuth={requireCloudAuth}
          onCloudAuthExpired={handleCloudAuthExpired}
          onLogoutCloud={async () => {
            await client.logoutAccount();
            setCloudAccount(null);
            setRunnerStatus(null);
            setError("");
            setCloudAuthNotice("");
            if (!hasLocalBackend) {
              setReading(null);
              setPinned(null);
              setStatusFilter("");
              setTab("feed");
              setToast({
                message: "已退出登录，已无缝回到浏览器本地工作台。",
              });
            } else {
              setToast({
                message: "已退出云端账号；本机全部功能保持完整可用。",
              });
            }
          }}
          onOpenShortcut={() => {
            setSettingsOpen(false);
            setShortcutOpen(true);
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {cloudAuthPrompt && (
        <CloudAuthCard
          client={client}
          cloudConfig={cloudConfig}
          reasonTitle={cloudAuthPrompt.reasonTitle}
          reasonDetail={cloudAuthPrompt.reasonDetail}
          initialNotice={cloudAuthPrompt.notice ?? cloudAuthNotice}
          initialTab={cloudAuthPrompt.initialTab}
          canDismiss
          onDismiss={() => setCloudAuthPrompt(null)}
          onAuthenticated={(next, meta) => {
            const onSuccess = cloudAuthPrompt.onSuccess;
            const nextClient = new FeedApiClient({
              hasLocalBackend,
              cloud: next,
              cloudUser: meta.user,
            });
            setCloudConfig(next);
            setCloudAccount(meta.user);
            setCloudAuthPrompt(null);
            setCloudAuthNotice("");
            setError("");
            if (!hasLocalBackend) {
              setReading(null);
              setPinned(null);
              setTab("feed");
              setStatusFilter("");
            }
            setToast({
              message: meta.isNewAccount
                ? hasLocalBackend
                  ? `欢迎加入，${meta.user.displayName}！已连接跨端同步，本机与云端能力现已同时就绪。`
                  : `欢迎加入，${meta.user.displayName}！已切换到你的个人云端阅读室。`
                : hasLocalBackend
                  ? `已登录账号 ${meta.user.displayName}，本机与跨端能力现已同时就绪。`
                  : `已登录账号 ${meta.user.displayName}，正在同步你的个人阅读室。`,
            });
            void loadCloudStatus(nextClient);
            if (onSuccess) {
              void onSuccess(next, meta.user, nextClient);
            }
          }}
        />
      )}

      {workflow && hasLocalBackend && (
        <WorkflowDrawer
          key={workflow.repairId ?? workflow.draftId ?? "create"}
          api={localApi}
          repairId={workflow.repairId}
          draftId={workflow.draftId}
          onClose={() => {
            setWorkflow(null);
            refreshDrafts((revision) => revision + 1);
          }}
          onUpdated={async () => {
            refreshDrafts((revision) => revision + 1);
            await refresh();
          }}
        />
      )}
    </>
  );
}

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  window.addEventListener("load", () => {
    const swUrl = `${getAppBaseUrl()}sw.js`;
    void navigator.serviceWorker.register(swUrl).catch(() => {
      /* Ignore SW registration failures on non-secure origins */
    });
  });
}

createRoot(document.getElementById("root")!).render(<App />);
