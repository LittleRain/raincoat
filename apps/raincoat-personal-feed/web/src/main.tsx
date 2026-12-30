import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ReactMarkdown from "react-markdown";
import type { Item, Topic, FetchJob } from "../../src/types";
import type { JobRun } from "../../src/db";
import "./style.css";
import {channelLabel,configuredMethod,scheduleLabel} from '../../src/collectors/catalog';
import { relative,SettingsDialog, WorkflowDraftList, WorkflowDrawer } from "./workflows";
import { IosShortcutDialog } from "./ios-shortcut";
type Article = Item & {
  key_points: string[];
  media_urls: string[];
  engagement: Record<string, unknown>;
};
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
class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function api<T>(
  path: string,
  data?: unknown,
  method = data === undefined ? "GET" : "POST",
): Promise<T> {
  const token = sessionStorage.getItem("pfeed-token");
  const response = await fetch("/api" + path, {
    method,
    headers: {
      ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { "X-PFeed-Token": token } : {}),
    },
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    ...(method === "POST" && path === "/workflows/drafts" ? { keepalive: true } : {}),
  });
  const result = await response.json();
  if (!response.ok)
    throw new ApiError(response.status, result.error ?? "请求失败");
  return result;
}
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
const passport = (item: Article) =>
  item.is_manual_ingest ? "手动收录" : item.source_label;
function ScorePill({ item }: { item: Article }) {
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
function App() {
  const initialSearch = new URLSearchParams(location.search);
  const initialTopic = initialSearch.get("topic") ?? "";
  const initialManual = initialTopic === "manual";
  const [settingsOpen, setSettingsOpen] = useState(false),
    [shortcutOpen, setShortcutOpen] = useState(false),
    [workflow, setWorkflow] = useState<{ repairId?: string; draftId?: string } | null>(null),
    [draftRevision, refreshDrafts] = useState(0);
  const [tab, setTab] = useState<"feed" | "jobs">("feed"),
    [topics, setTopics] = useState<Topic[]>([]),
    [brief, setBrief] = useState<Briefing | null>(null),
    [items, setItems] = useState<Article[]>([]),
    [jobs, setJobs] = useState<Job[]>([]);
  const [topic, setTopic] = useState(initialTopic),
    [tier, setTier] = useState(initialManual ? "all" : "featured"),
    [unread, setUnread] = useState(initialManual),
    [bookmarked, setBookmarked] = useState(false),
    [sort, setSort] = useState(initialManual ? "recent" : "score"),
    [q, setQ] = useState(""),
    [search, setSearch] = useState("");
  const [url, setUrl] = useState(() => {
      const p = new URLSearchParams(location.search);
      return (
        p.get("clip") ??
        (location.pathname === "/clip" ? p.get("url") : "") ??
        ""
      );
    }),
    [clipTopic, setClipTopic] = useState("manual"),
    [ingesting, setIngesting] = useState(false);
  const [pendingItemId, setPendingItemId] = useState<string | null>(
    () => initialSearch.get("item")?.trim() || null,
  );
  const [pinned, setPinned] = useState<Article | null>(null),
    [reading, setReading] = useState<Article | null>(null),
    [toast, setToast] = useState<{ message: string; item?: Article } | null>(
      null,
    ),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [more, setMore] = useState(false),
    [busy, setBusy] = useState<string[]>([]),
    [dismiss, setDismiss] = useState<string | null>(null);
  const [needsToken, setNeedsToken] = useState(false),
    [token, setToken] = useState(""),
    [doctor, setDoctor] = useState<Record<string, unknown> | null>(null),
    [doctorBusy, setDoctorBusy] = useState(false),
    [doctorError, setDoctorError] = useState("");
  const closeButton = useRef<HTMLButtonElement>(null),
    opener = useRef<HTMLElement | null>(null),
    readerRef = useRef<HTMLElement>(null);
  const handleError = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 401) setNeedsToken(true);
    else setError(e instanceof Error ? e.message : String(e));
  }, []);
  const loadMeta = useCallback(async () => {
    const [b, t, j] = await Promise.all([
      api<Briefing>("/briefing"),
      api<Topic[]>("/topics"),
      api<Job[]>("/jobs"),
    ]);
    setBrief(b);
    setTopics(t);
    setJobs(j);
  }, []);
  const query = useCallback(
    (offset = 0) =>
      new URLSearchParams({
        ...(topic === "manual" ? { manualOnly: "1" } : topic ? { topic } : {}),
        tier: topic === "manual" ? "all" : tier,
        sort,
        ...(unread ? { unread: "1" } : {}),
        ...(bookmarked ? { bookmarked: "1" } : {}),
        q: search,
        limit: "30",
        offset: String(offset),
      }).toString(),
    [topic, tier, sort, unread, bookmarked, search],
  );
  useEffect(() => {
    const t = setTimeout(() => setSearch(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    void loadMeta().catch(handleError);
  }, [loadMeta, handleError]);
  useEffect(() => {
    if (!pendingItemId || needsToken) return;
    let live = true;
    api<Article>("/items/" + encodeURIComponent(pendingItemId))
      .then((item) => {
        if (!live) return;
        setReading(item);
        setPinned(item);
        setPendingItemId(null);
      })
      .catch((e) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) {
          setNeedsToken(true);
        } else {
          setPendingItemId(null);
          handleError(e);
        }
      });
    return () => {
      live = false;
    };
  }, [pendingItemId, needsToken, handleError]);
  useEffect(() => {
    let live = true;
    setLoading(true);
    api<Article[]>("/feed?" + query())
      .then((data) => {
        if (live) {
          setItems(data);
          setMore(data.length === 30);
          setError("");
        }
      })
      .catch(handleError)
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [query, handleError]);
  const refresh = async () => {
    await loadMeta();
    const data = await api<Article[]>("/feed?" + query());
    setItems(data);
    setMore(data.length === 30);
  };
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
    setUnread(true);
    setBookmarked(false);
    setSort("recent");
    setQ("");
    setSearch("");
  }, []);
  useEffect(() => {
    if (!reading) return;
    opener.current = document.activeElement as HTMLElement;
    const old = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButton.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeReader();
      if (e.key === "Tab") {
        const nodes = readerRef.current?.querySelectorAll<HTMLElement>(
          'button,a[href],input,select,textarea,[tabindex="0"]',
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
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.body.style.overflow = old;
      document.removeEventListener("keydown", key);
      opener.current?.focus();
    };
  }, [reading?.id]);
  const open = async (item: Article) => {
    try {
      setReading(await api<Article>("/items/" + item.id));
    } catch (e) {
      handleError(e);
    }
  };
  const change = async (item: Article, state: Record<string, unknown>) => {
    setBusy((b) => [...b, item.id]);
    try {
      const updated = await api<Article>(
        "/items/" + item.id + "/state",
        state,
        "PATCH",
      );
      if (reading?.id === item.id) setReading(updated);
      if (pinned?.id === item.id) setPinned(updated);
      setDismiss(null);
      await refresh();
    } catch (e) {
      handleError(e);
    } finally {
      setBusy((b) => b.filter((id) => id !== item.id));
    }
  };
  const ingest = async (e: React.FormEvent) => {
    e.preventDefault();
    setIngesting(true);
    setError("");
    try {
      const result = await api<{ duplicate: boolean; item: Article }>(
        "/ingest/url",
        { url, topicId: clipTopic },
      );
      setUrl("");
      setPinned(result.item);
      setToast({
        message: result.duplicate
          ? "已存在并已置顶到待精读"
          : "已收录，留待慢慢读",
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
      const list = await api<Article[]>(
        "/feed?manualOnly=1&unread=1&tier=all&sort=recent&limit=30",
      );
      setItems(list);
      setMore(list.length === 30);
    } catch (e) {
      handleError(e);
    } finally {
      setIngesting(false);
    }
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
        const r = await api<{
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
      } else
        await api(
          "/jobs/" + job.id,
          action === "toggle" ? { enabled: !job.enabled } : undefined,
          action === "toggle" ? "PATCH" : "DELETE",
        );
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
      const result = await api<{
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
  const actions = (item: Article) => (
    <div className="actions">
      <button
        disabled={busy.includes(item.id)}
        onClick={() => void change(item, { is_read: !item.is_read })}
      >
        {item.is_read ? "已读 ✓" : "标为已读"}
      </button>
      <button
        disabled={busy.includes(item.id)}
        aria-pressed={!!item.is_bookmarked}
        onClick={() =>
          void change(item, { is_bookmarked: !item.is_bookmarked })
        }
      >
        {item.is_bookmarked ? "已收藏 ★" : "收藏"}
      </button>
      <a href={item.canonical_url} target="_blank" rel="noopener noreferrer">
        原文 ↗
      </a>
    </div>
  );
  const broken =
    brief?.channelHealth.filter(
      (j) => j.enabled && !["ok", "never_run"].includes(j.status),
    ) ?? [];
  return (
    <>
      <header className="masthead">
        <div className="topline">
          <a className="brand" href="/">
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
              className={tab === "jobs" ? "active" : ""}
              onClick={() => setTab("jobs")}
            >
              抓取渠道{broken.length > 0 && <i className="dot warning" />}
            </button>
            <button onClick={() => setShortcutOpen(true)}>iOS 快捷指令</button>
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
            placeholder="粘贴文章链接或社媒分享文案…"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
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
          <button className="primary" disabled={ingesting}>
            {ingesting ? "正在提取并打分…" : "收录 ↗"}
          </button>
        </form>
      </header>
      <main>
        {error && (
          <div role="alert" className="error">
            {error}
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
        {tab === "feed" ? (
          <>
            <section className="briefing">
              <div className="edition">
                YOUR DAILY READING <span>把注意力留给好内容</span>
              </div>
              <div className="brief-line">
                <h1>今日，值得读。</h1>
                <p>
                  精选 <b>{brief?.counts.featured ?? "—"}</b> 条 <em>·</em> 候选{" "}
                  <b>{brief?.counts.candidate ?? "—"}</b> 条 <em>·</em>{" "}
                  <button
                    type="button"
                    className="brief-manual-link"
                    onClick={openManualList}
                  >
                    待精读 <b>{brief?.counts.manualUnread ?? "—"}</b> 条
                  </button>
                </p>
              </div>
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
            </section>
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
            <section className="filters" aria-label="Feed 筛选">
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
                {topic === "manual"
                  ? "留给自己的阅读清单"
                  : "经过筛选，仍保留你的判断"}
              </span>
              <span>{loading ? "正在整理…" : `${items.length} 条内容`}</span>
            </div>
            {loading ? (
              <div className="empty" role="status">
                正在整理阅读清单…
              </div>
            ) : items.length === 0 ? (
              <div className="empty">
                <h2>给好内容留个位置。</h2>
                <p>
                  粘贴一篇想读的文章，或调整筛选条件。抓取任务可以直接和 Agent
                  对话创建。
                </p>
              </div>
            ) : (
              <div className="feed-grid">
                {(topic === "manual" &&
                pinned &&
                !pinned.is_read &&
                !pinned.is_dismissed &&
                !search &&
                !bookmarked
                  ? [pinned, ...items.filter((i) => i.id !== pinned.id)]
                  : items
                ).map((item) => (
                  <article className="article-card" key={item.id}>
                    <div className="passport">
                      <span>{passport(item)}</span>
                      <span className="channel">{channelLabel(item.channel)}</span>
                      <time dateTime={item.published_at ?? item.created_at}>
                        {relative(item.published_at ?? item.created_at)}
                      </time>
                      <ScorePill item={item} />
                    </div>
                    <h2>
                      <button onClick={() => void open(item)}>
                        {item.title}
                      </button>
                    </h2>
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
                        <SafeImage
                          key={item.media_urls[0]}
                          src={item.media_urls[0]}
                        />
                      </div>
                    ) : null}
                    <p className="reason">
                      <span>评分依据</span>
                      {item.score_reason ?? "等待评分"}
                    </p>
                    <footer>
                      <button
                        className="read-link"
                        onClick={() => void open(item)}
                      >
                        精读 →
                      </button>
                      {actions(item)}
                      <button
                        onClick={() =>
                          setDismiss(dismiss === item.id ? null : item.id)
                        }
                      >
                        不感兴趣
                      </button>
                      {item.score_tier === "candidate" && (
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
                        {["软广营销", "太水没干货", "偏题", "重复看过"].map(
                          (reason) => (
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
                          ),
                        )}
                        <button onClick={() => setDismiss(null)}>取消</button>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
            {more && !loading && (
              <button
                className="load-more"
                onClick={async () => {
                  try {
                    const data = await api<Article[]>(
                      "/feed?" + query(items.length),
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
            <WorkflowDraftList api={api} revision={draftRevision}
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
                      <span>{job.fetch_mode==="browser" && (!job.config.browserEngine || job.config.browserEngine==="auto")?"EGO → CDP":configuredMethod(job).toUpperCase()}</span>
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
                  void api<Record<string, unknown>>("/doctor")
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
        <div
          className="reader-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeReader();
          }}
        >
          <section
            className="reader"
            role="dialog"
            aria-modal="true"
            aria-labelledby="reader-title"
            ref={readerRef}
          >
            <div className="reader-toolbar">
              <button ref={closeButton} onClick={closeReader}>
                ← 返回阅读清单
              </button>
              {actions(reading)}
            </div>
            <div className="reading-body">
              <div className="passport">
                <span>{passport(reading)}</span>
                <span>{channelLabel(reading.channel)}</span>
                <ScorePill item={reading} />
              </div>
              <h1 id="reader-title">{reading.title}</h1>
              <p className="byline">
                {reading.author ?? "作者未署名"} ·{" "}
                {dateTime(reading.published_at ?? reading.created_at)}
              </p>
              <aside className="reader-brief">
                <span>
                  {reading.scoring_mode === "llm"
                    ? "AI 提炼"
                    : "原文提要 · 规则提取"}
                </span>
                <p>{reading.summary_one_liner}</p>
                <ul>
                  {reading.key_points.slice(0, 3).map((point, i) => (
                    <li key={i}>{point}</li>
                  ))}
                </ul>
                <small>{reading.score_reason}</small>
              </aside>
              <div className="markdown">
                <ReactMarkdown
                  skipHtml
                  components={{
                    img: ({ src, alt }) =>
                      src ? <SafeImage key={src} src={src} alt={alt} /> : null,
                    a: ({ href, children }) => (
                      <a href={href} target="_blank" rel="noopener noreferrer">
                        {children}
                      </a>
                    ),
                  }}
                >
                  {reading.body_markdown}
                </ReactMarkdown>
              </div>
              <div className="reader-end">
                读到这里，留下一点反馈。{actions(reading)}
              </div>
            </div>
          </section>
        </div>
      )}
      {shortcutOpen && (
        <IosShortcutDialog api={api} onClose={() => setShortcutOpen(false)} />
      )}
      {settingsOpen && (
        <SettingsDialog api={api} onClose={() => setSettingsOpen(false)} />
      )}
      {workflow && (
        <WorkflowDrawer
          key={workflow.repairId ?? workflow.draftId ?? "create"}
          api={api}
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
      {needsToken && (
        <div className="token-overlay">
          <form
            className="token-form"
            onSubmit={async (e) => {
              e.preventDefault();
              sessionStorage.setItem("pfeed-token", token);
              try {
                await refresh();
                setNeedsToken(false);
                setError("");
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            <h2>进入你的阅读室</h2>
            <p>此服务已设置访问令牌。令牌只保留在当前浏览会话中。</p>
            <label>
              访问令牌
              <input
                type="password"
                autoComplete="current-password"
                required
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <button className="primary">进入</button>
          </form>
        </div>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
