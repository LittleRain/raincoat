import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import type { ReadState } from "../../src/types";
import {
  displayChannelLabel,
  extractAudioUrl,
  FAILURE_CODE_LABELS,
  formatSeconds,
  INGEST_STATUS_LABELS,
  READ_STATE_LABELS,
  type FeedApiClient,
  type FeedArticle,
  type FeedArticleDetail,
  type ItemNoteItem,
} from "./api";
import {
  StickyAudioPlayer,
  TranscriptGuideCard,
  TranscriptSegmentsPanel,
  type AudioPlayerHandle,
} from "./audio-player";
import { NotesPanel } from "./notes-panel";

type BilingualMode = "bilingual" | "original" | "translated";

const dateTime = (date: string | null) =>
  date ? new Date(date).toLocaleString("zh-CN") : "时间未知";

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

export function ReaderDrawer({
  client,
  item,
  busy,
  onClose,
  onItemPatch,
  onRetry,
}: {
  client: FeedApiClient;
  item: FeedArticleDetail;
  busy: boolean;
  onClose: () => void;
  onItemPatch: (itemId: string, patch: Partial<FeedArticle>) => void;
  onRetry: (item: FeedArticle) => Promise<void>;
}) {
  const readerRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const articleBodyRef = useRef<HTMLDivElement>(null);
  const audioPlayerRef = useRef<AudioPlayerHandle>(null);

  const [bilingualMode, setBilingualMode] = useState<BilingualMode>("bilingual");
  const [readState, setReadState] = useState<ReadState>(item.read_state);
  const [bookmarked, setBookmarked] = useState<boolean>(item.is_bookmarked);
  const [scrollPercent, setScrollPercent] = useState<number>(item.scroll_percent);
  const [playbackSeconds, setPlaybackSeconds] = useState<number>(item.playback_seconds);
  const [restoredHint, setRestoredHint] = useState<string>("");
  const [selectedQuote, setSelectedQuote] = useState<string>("");
  const [incomingQuote, setIncomingQuote] = useState<string>("");
  const [savingState, setSavingState] = useState<boolean>(false);
  const [transcriptJumpSignal, setTranscriptJumpSignal] = useState<number>(0);

  // Refs for throttled + unmount/visibility flush
  const latestProgressRef = useRef({
    read_state: item.read_state,
    scroll_percent: item.scroll_percent,
    playback_seconds: item.playback_seconds,
  });
  const lastSyncedRef = useRef({
    read_state: item.read_state,
    scroll_percent: item.scroll_percent,
    playback_seconds: item.playback_seconds,
  });
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoredScrollRef = useRef(false);

  const hasBilingual = (item.translation?.paragraphs?.length ?? 0) > 0;
  const audioUrl = useMemo(() => {
    if (item.media_type !== "podcast" && item.media_type !== "video") return null;
    return extractAudioUrl(item);
  }, [item]);

  const guideSource = useMemo(() => {
    if (item.transcript?.guide && Object.keys(item.transcript.guide).length > 0) {
      return item.transcript.guide;
    }
    return item.guide;
  }, [item.transcript, item.guide]);

  useEffect(() => {
    setReadState(item.read_state);
    setBookmarked(item.is_bookmarked);
    setScrollPercent(item.scroll_percent);
    setPlaybackSeconds(item.playback_seconds);
    latestProgressRef.current = {
      read_state: item.read_state,
      scroll_percent: item.scroll_percent,
      playback_seconds: item.playback_seconds,
    };
    lastSyncedRef.current = {
      read_state: item.read_state,
      scroll_percent: item.scroll_percent,
      playback_seconds: item.playback_seconds,
    };
    restoredScrollRef.current = false;
    setSelectedQuote("");
    setIncomingQuote("");
    setRestoredHint("");
  }, [item.id]);

  const flushProgress = useCallback(
    (force = false, keepalive = false) => {
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      const next = latestProgressRef.current;
      const prev = lastSyncedRef.current;
      const changed =
        force ||
        next.read_state !== prev.read_state ||
        Math.abs(next.scroll_percent - prev.scroll_percent) >= 1.5 ||
        Math.abs(next.playback_seconds - prev.playback_seconds) >= 2;
      if (!changed) return;

      lastSyncedRef.current = { ...next };
      onItemPatch(item.id, {
        read_state: next.read_state,
        is_read: next.read_state === "read",
        scroll_percent: next.scroll_percent,
        playback_seconds: next.playback_seconds,
      });
      void client
        .updateProgress(
          item.id,
          {
            read_state: next.read_state,
            scroll_percent: next.scroll_percent,
            playback_seconds: next.playback_seconds,
          },
          { keepalive },
        )
        .catch(() => {
          /* Non-fatal background sync failure */
        });
    },
    [client, item.id, onItemPatch],
  );

  const scheduleProgressSync = useCallback(() => {
    if (throttleTimerRef.current) return;
    throttleTimerRef.current = setTimeout(() => {
      throttleTimerRef.current = null;
      flushProgress(false, false);
    }, 2000);
  }, [flushProgress]);

  const handleClose = useCallback(() => {
    flushProgress(false, true);
    onClose();
  }, [flushProgress, onClose]);

  // Focus trap, body scroll lock, Escape close
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        handleClose();
        return;
      }
      if (e.key === "Tab") {
        const nodes = readerRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]',
        );
        if (!nodes?.length) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushProgress(false, true);
      }
    };
    const onPageHide = () => flushProgress(false, true);

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      if (throttleTimerRef.current) clearTimeout(throttleTimerRef.current);
      opener?.focus();
    };
  }, [handleClose, flushProgress]);

  // Restore scroll position on open
  useEffect(() => {
    if (restoredScrollRef.current) return;
    if (item.scroll_percent <= 2) {
      restoredScrollRef.current = true;
      return;
    }
    const timer = setTimeout(() => {
      const container = readerRef.current;
      if (!container) return;
      const maxScroll = container.scrollHeight - container.clientHeight;
      if (maxScroll > 40) {
        container.scrollTop = Math.round((item.scroll_percent / 100) * maxScroll);
        restoredScrollRef.current = true;
        setRestoredHint(
          `已恢复至上次位置（阅读 ${Math.round(item.scroll_percent)}%${
            item.playback_seconds >= 5
              ? ` · 音频 ${formatSeconds(item.playback_seconds)}`
              : ""
          }）`,
        );
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [item.id, item.scroll_percent, item.playback_seconds]);

  useEffect(() => {
    if (!restoredHint) return;
    const timer = setTimeout(() => setRestoredHint(""), 5000);
    return () => clearTimeout(timer);
  }, [restoredHint]);

  // Track reader scrolling
  const handleScroll = useCallback(() => {
    const el = readerRef.current;
    if (!el) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 20) return;
    const pct = Math.max(0, Math.min(100, (el.scrollTop / maxScroll) * 100));
    setScrollPercent(pct);

    let nextState = latestProgressRef.current.read_state;
    if (nextState === "unread" && pct >= 3) {
      nextState = "reading";
      setReadState("reading");
    } else if (nextState !== "read" && pct >= 95) {
      nextState = "read";
      setReadState("read");
    }

    latestProgressRef.current = {
      ...latestProgressRef.current,
      read_state: nextState,
      scroll_percent: Math.round(pct * 10) / 10,
    };
    scheduleProgressSync();
  }, [scheduleProgressSync]);

  // Track audio time updates
  const handleAudioTimeChange = useCallback(
    (sec: number) => {
      const floored = Math.max(0, Math.floor(sec));
      setPlaybackSeconds(floored);
      let nextState = latestProgressRef.current.read_state;
      if (nextState === "unread" && floored >= 3) {
        nextState = "reading";
        setReadState("reading");
      }
      latestProgressRef.current = {
        ...latestProgressRef.current,
        read_state: nextState,
        playback_seconds: floored,
      };
      scheduleProgressSync();
    },
    [scheduleProgressSync],
  );

  // Track text selection inside reading body for "引用到观点"
  const captureSelection = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      setSelectedQuote("");
      return;
    }
    const anchor = selection.anchorNode;
    const focus = selection.focusNode;
    if (
      !articleBodyRef.current ||
      !anchor ||
      !focus ||
      !articleBodyRef.current.contains(anchor) ||
      !articleBodyRef.current.contains(focus)
    ) {
      setSelectedQuote("");
      return;
    }
    const text = selection.toString().replace(/\s+/g, " ").trim();
    if (text.length >= 2) {
      setSelectedQuote(text.slice(0, 420));
    } else {
      setSelectedQuote("");
    }
  }, []);

  const handleManualReadState = async (next: ReadState) => {
    setReadState(next);
    latestProgressRef.current = {
      ...latestProgressRef.current,
      read_state: next,
    };
    setSavingState(true);
    try {
      await client.updateProgress(item.id, {
        read_state: next,
        scroll_percent: latestProgressRef.current.scroll_percent,
        playback_seconds: latestProgressRef.current.playback_seconds,
      });
      lastSyncedRef.current = { ...latestProgressRef.current };
      onItemPatch(item.id, {
        read_state: next,
        is_read: next === "read",
      });
    } finally {
      setSavingState(false);
    }
  };

  const handleToggleBookmark = async () => {
    const next = !bookmarked;
    setBookmarked(next);
    setSavingState(true);
    try {
      await client.updateProgress(item.id, { is_bookmarked: next });
      onItemPatch(item.id, { is_bookmarked: next });
    } catch {
      setBookmarked(!next);
    } finally {
      setSavingState(false);
    }
  };

  const handleSeek = useCallback(
    (sec: number) => {
      if (audioPlayerRef.current) {
        audioPlayerRef.current.seekTo(sec, true);
      } else {
        handleAudioTimeChange(sec);
      }
      setTranscriptJumpSignal((n) => n + 1);
    },
    [handleAudioTimeChange],
  );

  const handleNotesChanged = useCallback(
    (nextNotes: ItemNoteItem[]) => {
      onItemPatch(item.id, { note_count: nextNotes.length });
    },
    [item.id, onItemPatch],
  );

  const passportText = item.is_manual_ingest ? "手动收录" : item.source_label;
  const isNonReady = item.ingest_status !== "ready";

  return (
    <div
      className="reader-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <section
        className="reader"
        role="dialog"
        aria-modal="true"
        aria-labelledby="reader-title"
        ref={readerRef}
        onScroll={handleScroll}
      >
        <div className="reader-toolbar">
          <button ref={closeButtonRef} type="button" onClick={handleClose}>
            ← 返回阅读清单
          </button>
          <div className="reader-toolbar-right">
            <span className="progress-pill" title="当前阅读进度">
              {Math.round(scrollPercent)}%
            </span>
            <select
              className="read-state-select"
              aria-label="阅读状态"
              value={readState}
              disabled={savingState || busy}
              onChange={(e) =>
                void handleManualReadState(e.target.value as ReadState)
              }
            >
              {(["unread", "reading", "read"] as const).map((state) => (
                <option key={state} value={state}>
                  {READ_STATE_LABELS[state]}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={savingState || busy}
              aria-pressed={bookmarked}
              onClick={() => void handleToggleBookmark()}
            >
              {bookmarked ? "已收藏 ★" : "收藏"}
            </button>
            {item.canonical_url && (
              <a
                href={item.canonical_url}
                target="_blank"
                rel="noopener noreferrer"
              >
                原文 ↗
              </a>
            )}
          </div>
        </div>

        {audioUrl && (
          <StickyAudioPlayer
            ref={audioPlayerRef}
            audioUrl={audioUrl}
            title={item.title}
            initialSeconds={item.playback_seconds}
            durationHint={
              item.transcript?.duration_sec ??
              (typeof item.media_meta.durationSeconds === "number"
                ? item.media_meta.durationSeconds
                : typeof item.media_meta.durationSec === "number"
                  ? item.media_meta.durationSec
                  : null)
            }
            onTimeChange={handleAudioTimeChange}
            onRestored={(sec) =>
              setRestoredHint((prev) =>
                prev || `已恢复至上次位置（音频 ${formatSeconds(sec)}）`,
              )
            }
          />
        )}

        {restoredHint && (
          <div className="restore-banner" role="status">
            <span>{restoredHint}</span>
            <button
              type="button"
              onClick={() => {
                readerRef.current?.scrollTo({ top: 0, behavior: "smooth" });
                setRestoredHint("");
              }}
            >
              回到顶部
            </button>
          </div>
        )}

        <div className="reading-body">
          <div className="passport">
            {item.is_sample && <span className="sample-badge">示例</span>}
            <span>{passportText}</span>
            <span className="channel">{displayChannelLabel(item.channel)}</span>
            {item.media_type !== "article" && (
              <span className="channel">
                {item.media_type === "podcast" ? "播客" : "视频"}
              </span>
            )}
            {item.score !== null && (
              <span
                className={`score ${item.score >= 85 ? "high" : item.score >= 70 ? "good" : ""}`}
              >
                {item.score}{" "}
                <small>{item.scoring_mode === "llm" ? "AI" : "规则"}</small>
              </span>
            )}
          </div>

          <h1 id="reader-title">{item.title}</h1>
          <p className="byline">
            {item.author ?? "作者未署名"} ·{" "}
            {dateTime(item.published_at ?? item.created_at)}
          </p>

          {isNonReady && (
            <div className={`reader-status-card status-${item.ingest_status}`}>
              <div className="status-card-head">
                <span className={`status-badge status-${item.ingest_status}`}>
                  {INGEST_STATUS_LABELS[item.ingest_status]}
                </span>
                {item.failure_code && (
                  <span className="failure-code-tag">
                    {FAILURE_CODE_LABELS[item.failure_code] ?? item.failure_code}
                  </span>
                )}
              </div>
              {item.failure_message && (
                <p className="status-failure-msg">{item.failure_message}</p>
              )}
              {item.raw_share_text && (
                <blockquote className="raw-share-quote">
                  {item.raw_share_text}
                </blockquote>
              )}
              <div className="status-card-actions">
                {item.canonical_url && (
                  <a
                    href={item.canonical_url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    打开规范化原链 ↗
                  </a>
                )}
                {(item.ingest_status === "needs_local_action" ||
                  item.ingest_status === "failed") && (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void onRetry(item)}
                  >
                    {busy ? "正在重试…" : "一键重试抓取 ↻"}
                  </button>
                )}
              </div>
            </div>
          )}

          {(item.summary_one_liner || item.key_points.length > 0) && (
            <aside className="reader-brief">
              <span>
                {item.scoring_mode === "llm"
                  ? "AI 提炼"
                  : "原文提要 · 规则提取"}
              </span>
              {item.summary_one_liner && <p>{item.summary_one_liner}</p>}
              {item.key_points.length > 0 && (
                <ul>
                  {item.key_points.slice(0, 4).map((point, i) => (
                    <li key={i}>{point}</li>
                  ))}
                </ul>
              )}
              {item.score_reason && <small>{item.score_reason}</small>}
            </aside>
          )}

          <TranscriptGuideCard
            guideRaw={guideSource}
            canSeek={Boolean(audioUrl)}
            hasTranscript={Boolean(item.transcript?.segments.length)}
            onSeek={handleSeek}
          />

          {item.transcript && (
            <TranscriptSegmentsPanel
              transcript={item.transcript}
              currentTime={playbackSeconds}
              canSeek={Boolean(audioUrl)}
              jumpSignal={transcriptJumpSignal}
              onSeek={handleSeek}
            />
          )}

          {hasBilingual && item.translation && (
            <div className="bilingual-bar">
              <div
                className="segments"
                role="tablist"
                aria-label="双语阅读视图切换"
              >
                {(
                  [
                    ["bilingual", "双语"],
                    ["original", "原文"],
                    ["translated", "译文"],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={bilingualMode === mode}
                    className={bilingualMode === mode ? "selected" : ""}
                    onClick={() => setBilingualMode(mode)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="muted">
                共 {item.translation.paragraphs.length} 段预译
              </span>
            </div>
          )}

          {item.translation &&
            (item.translation.summary_zh ||
              item.translation.glossary.length > 0) && (
              <details className="translation-context-bar">
                <summary>
                  中文导读与术语表
                  {item.translation.glossary.length > 0
                    ? `（${item.translation.glossary.length} 个术语）`
                    : ""}
                </summary>
                {item.translation.summary_zh && (
                  <p className="translation-summary-zh">
                    {item.translation.summary_zh}
                  </p>
                )}
                {item.translation.glossary.length > 0 && (
                  <dl className="glossary-list">
                    {item.translation.glossary.map((g, idx) => (
                      <div key={idx} className="glossary-item">
                        <dt>{g.term}</dt>
                        <dd>
                          {g.zh}
                          {g.note ? ` · ${g.note}` : ""}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </details>
            )}

          {selectedQuote && (
            <div className="selection-quote-bar" role="region" aria-label="引用选中文字">
              <span className="selection-quote-preview">
                已选中：「{selectedQuote.slice(0, 48)}
                {selectedQuote.length > 48 ? "…" : ""}」
              </span>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setIncomingQuote(selectedQuote);
                  setSelectedQuote("");
                  window.getSelection()?.removeAllRanges();
                }}
              >
                引用到观点
              </button>
            </div>
          )}

          <div
            ref={articleBodyRef}
            onMouseUp={captureSelection}
            onTouchEnd={captureSelection}
            onKeyUp={captureSelection}
          >
            {hasBilingual && item.translation ? (
              <div className={`bilingual-body mode-${bilingualMode}`}>
                {item.translation.paragraphs.map((para, idx) => (
                  <div className="bilingual-pair" key={`${para.idx}-${idx}`}>
                    {bilingualMode !== "translated" && para.orig && (
                      <p className="para-orig">{para.orig}</p>
                    )}
                    {bilingualMode !== "original" && para.trans && (
                      <p className="para-trans">{para.trans}</p>
                    )}
                  </div>
                ))}
              </div>
            ) : item.body_markdown ? (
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
                  {item.body_markdown}
                </ReactMarkdown>
              </div>
            ) : (
              <p className="muted">
                {isNonReady
                  ? "正文尚未同步完成，等待本机处理后自动展示。"
                  : "暂无正文内容，可点击右上角查看原文。"}
              </p>
            )}
          </div>

          <NotesPanel
            client={client}
            itemId={item.id}
            initialNotes={item.notes}
            incomingQuote={incomingQuote}
            onClearIncomingQuote={() => setIncomingQuote("")}
            onNotesChanged={handleNotesChanged}
          />

          <div className="reader-end">
            <span>读到这里，随时同步进度或留下观点。</span>
            <div className="actions">
              <button
                type="button"
                disabled={savingState}
                onClick={() =>
                  void handleManualReadState(
                    readState === "read" ? "reading" : "read",
                  )
                }
              >
                {readState === "read" ? "已读 ✓" : "标为已读"}
              </button>
              <button
                type="button"
                disabled={savingState}
                aria-pressed={bookmarked}
                onClick={() => void handleToggleBookmark()}
              >
                {bookmarked ? "已收藏 ★" : "收藏"}
              </button>
              {item.canonical_url && (
                <a
                  href={item.canonical_url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  原文 ↗
                </a>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
