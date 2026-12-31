import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  formatSeconds,
  parseGuideObject,
  type ParsedGuide,
  type TranscriptData,
} from "./api";

export interface AudioPlayerHandle {
  seekTo: (seconds: number, autoPlay?: boolean) => void;
  getCurrentTime: () => number;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;

const TRANSCRIPT_SOURCE_LABELS: Record<string, string> = {
  official: "官方字幕",
  local_crisp_asr: "本机 CrispASR",
  local_whisper_cpp: "本机 Whisper",
  cloud_asr: "云端转写",
};

export const StickyAudioPlayer = forwardRef<
  AudioPlayerHandle,
  {
    audioUrl: string;
    title: string;
    initialSeconds?: number;
    durationHint?: number | null;
    onTimeChange?: (seconds: number) => void;
    onRestored?: (seconds: number) => void;
  }
>(function StickyAudioPlayer(
  {
    audioUrl,
    title,
    initialSeconds = 0,
    durationHint = null,
    onTimeChange,
    onRestored,
  },
  ref,
) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const restoredRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(Math.max(0, initialSeconds));
  const [duration, setDuration] = useState(
    durationHint && durationHint > 0 ? durationHint : 0,
  );
  const [rate, setRate] = useState<number>(1);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    restoredRef.current = false;
    setPlaying(false);
    setLoadError("");
    setCurrentTime(Math.max(0, initialSeconds));
    setDuration(durationHint && durationHint > 0 ? durationHint : 0);
  }, [audioUrl, initialSeconds, durationHint]);

  const seekTo = (seconds: number, autoPlay = false) => {
    const audio = audioRef.current;
    const clamped = Math.max(0, duration > 0 ? Math.min(seconds, duration) : seconds);
    setCurrentTime(clamped);
    if (audio) {
      try {
        audio.currentTime = clamped;
      } catch {
        /* Metadata may still be loading */
      }
      if (autoPlay) {
        void audio.play().catch(() => {
          setLoadError("浏览器阻止了自动播放，请手动点击播放按钮。");
        });
      }
    }
    onTimeChange?.(clamped);
  };

  useImperativeHandle(ref, () => ({
    seekTo,
    getCurrentTime: () => audioRef.current?.currentTime ?? currentTime,
  }));

  const togglePlay = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    setLoadError("");
    if (audio.paused) {
      try {
        await audio.play();
      } catch {
        setLoadError("音频无法直接播放，可能需要原平台访问或稍后重试。");
      }
    } else {
      audio.pause();
    }
  };

  const changeRate = (nextRate: number) => {
    setRate(nextRate);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextRate;
    }
  };

  const maxRange = duration > 0 ? duration : Math.max(currentTime, 1);

  return (
    <div className="sticky-audio-player" role="region" aria-label="音频播放器">
      <audio
        ref={audioRef}
        src={audioUrl}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
          }
          el.playbackRate = rate;
          if (!restoredRef.current && initialSeconds > 0) {
            restoredRef.current = true;
            const target =
              Number.isFinite(el.duration) && el.duration > 0
                ? Math.min(initialSeconds, Math.max(0, el.duration - 1))
                : initialSeconds;
            el.currentTime = target;
            setCurrentTime(target);
            if (target >= 5) {
              onRestored?.(target);
            }
          }
        }}
        onTimeUpdate={(e) => {
          const t = e.currentTarget.currentTime;
          setCurrentTime(t);
          onTimeChange?.(t);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() =>
          setLoadError("音频加载失败，可点击右上角原文链接访问原始节目。")
        }
      />
      <div className="audio-controls-row">
        <div className="audio-buttons">
          <button
            type="button"
            className="audio-play-btn"
            onClick={() => void togglePlay()}
            aria-label={playing ? "暂停播放" : "开始播放"}
          >
            {playing ? "暂停" : "播放"}
          </button>
          <button
            type="button"
            className="audio-skip-btn"
            onClick={() => seekTo(currentTime - 15)}
            aria-label="后退 15 秒"
          >
            -15s
          </button>
          <button
            type="button"
            className="audio-skip-btn"
            onClick={() => seekTo(currentTime + 15)}
            aria-label="快进 15 秒"
          >
            +15s
          </button>
        </div>
        <div className="audio-progress-wrap">
          <div className="audio-meta-line">
            <span className="audio-title" title={title}>
              {title}
            </span>
            <span className="audio-time">
              {formatSeconds(currentTime)} / {duration > 0 ? formatSeconds(duration) : "--:--"}
            </span>
          </div>
          <input
            type="range"
            className="audio-scrubber"
            aria-label="播放进度"
            min={0}
            max={maxRange}
            step={1}
            value={Math.min(currentTime, maxRange)}
            onChange={(e) => seekTo(Number(e.target.value))}
          />
        </div>
        <select
          className="audio-rate"
          aria-label="播放倍速"
          value={rate}
          onChange={(e) => changeRate(Number(e.target.value))}
        >
          {SPEED_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {option}x
            </option>
          ))}
        </select>
      </div>
      {loadError && (
        <p className="audio-error" role="alert">
          {loadError}
        </p>
      )}
    </div>
  );
});

export function TranscriptGuideCard({
  guideRaw,
  canSeek,
  hasTranscript = false,
  onSeek,
}: {
  guideRaw: Record<string, unknown> | null | undefined;
  canSeek: boolean;
  hasTranscript?: boolean;
  onSeek: (seconds: number) => void;
}) {
  const guide: ParsedGuide | null = useMemo(() => parseGuideObject(guideRaw), [guideRaw]);
  if (!guide) return null;
  const interactive = canSeek || hasTranscript;

  return (
    <details className="media-guide-card" open>
      <summary>
        <span>音视频导读</span>
        <small>
          {canSeek
            ? "点击任意时间戳立即跳播"
            : hasTranscript
              ? "点击任意时间戳定位逐字稿"
              : "含时间线与核心提炼"}
        </small>
      </summary>
      <div className="media-guide-body">
        {guide.oneLiner && (
          <div className="guide-section">
            <h4>一句话总结</h4>
            <p className="guide-oneliner">{guide.oneLiner}</p>
          </div>
        )}
        {guide.listenFirst.length > 0 && (
          <div className="guide-section">
            <h4>先听这几段</h4>
            <ul className="guide-timestamp-list">
              {guide.listenFirst.map((entry, idx) => (
                <li key={idx}>
                  {entry.startSec !== null && (
                    <button
                      type="button"
                      className="ts-chip"
                      disabled={!interactive}
                      onClick={() => onSeek(entry.startSec!)}
                    >
                      {formatSeconds(entry.startSec)}
                      {entry.endSec ? `–${formatSeconds(entry.endSec)}` : ""}
                    </button>
                  )}
                  <div>
                    <strong>{entry.title}</strong>
                    {entry.summary && <p>{entry.summary}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {guide.timeline.length > 0 && (
          <div className="guide-section">
            <h4>时间线</h4>
            <ul className="guide-timestamp-list">
              {guide.timeline.map((entry, idx) => (
                <li key={idx}>
                  {entry.startSec !== null && (
                    <button
                      type="button"
                      className="ts-chip"
                      disabled={!interactive}
                      onClick={() => onSeek(entry.startSec!)}
                    >
                      {formatSeconds(entry.startSec)}
                    </button>
                  )}
                  <div>
                    <strong>{entry.title}</strong>
                    {entry.summary && <p>{entry.summary}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {guide.keyTakeaways.length > 0 && (
          <div className="guide-section">
            <h4>核心观点</h4>
            <ul className="guide-takeaways">
              {guide.keyTakeaways.map((point, idx) => (
                <li key={idx}>{point}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}

export function TranscriptSegmentsPanel({
  transcript,
  currentTime,
  canSeek,
  jumpSignal = 0,
  onSeek,
}: {
  transcript: TranscriptData;
  currentTime: number;
  canSeek: boolean;
  jumpSignal?: number;
  onSeek: (seconds: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState(false);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  useEffect(() => {
    if (jumpSignal <= 0) return;
    setOpen(true);
    const timer = setTimeout(() => {
      const targetIdx = transcript.segments.findIndex(
        (seg) =>
          currentTime >= seg.start_sec &&
          currentTime < (seg.end_sec > seg.start_sec ? seg.end_sec : seg.start_sec + 8),
      );
      if (targetIdx >= 0) {
        rowRefs.current.get(targetIdx)?.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
        });
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [jumpSignal, currentTime, transcript.segments]);

  const segments = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return transcript.segments;
    return transcript.segments.filter(
      (seg) =>
        seg.text.toLowerCase().includes(keyword) ||
        (seg.speaker && seg.speaker.toLowerCase().includes(keyword)),
    );
  }, [transcript.segments, filter]);

  if (!transcript.segments.length) return null;

  const sourceLabel =
    TRANSCRIPT_SOURCE_LABELS[transcript.source_type] ?? transcript.source_type;

  return (
    <details
      className="transcript-panel"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <span>带时间戳逐字稿（{transcript.segments.length} 段）</span>
        <small>
          {sourceLabel} · {transcript.language || "auto"}
          {transcript.duration_sec ? ` · ${formatSeconds(transcript.duration_sec)}` : ""}
        </small>
      </summary>
      <div className="transcript-body">
        <div className="transcript-search">
          <input
            type="search"
            placeholder="在逐字稿中检索关键词…"
            aria-label="搜索逐字稿"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <span className="muted">匹配 {segments.length} 段</span>
          )}
        </div>
        <div className="transcript-list">
          {segments.map((seg, idx) => {
            const active =
              (canSeek || currentTime > 0) &&
              currentTime >= seg.start_sec &&
              currentTime < (seg.end_sec > seg.start_sec ? seg.end_sec : seg.start_sec + 8);
            return (
              <div
                key={`${seg.start_sec}-${idx}`}
                ref={(el) => {
                  if (el) rowRefs.current.set(idx, el);
                  else rowRefs.current.delete(idx);
                }}
                className={`transcript-row ${active ? "active" : ""}`}
              >
                <button
                  type="button"
                  className="ts-chip"
                  onClick={() => onSeek(seg.start_sec)}
                >
                  {formatSeconds(seg.start_sec)}
                </button>
                <p>
                  {seg.speaker && (
                    <strong className="transcript-speaker">{seg.speaker}：</strong>
                  )}
                  {seg.text}
                </p>
              </div>
            );
          })}
          {segments.length === 0 && (
            <p className="muted">没有找到匹配的逐字稿段落。</p>
          )}
        </div>
      </div>
    </details>
  );
}
