import { channelLabel } from "../../src/collectors/catalog";
import type {
  FailureCode,
  IngestStatus,
  MediaType,
  ReadState,
  Tier,
} from "../../src/types";
import {
  browserLocalWorkbench,
  type LocalWorkbenchStore,
} from "./local-workbench";

export interface CloudSyncConfig {
  serverUrl: string;
}

export interface CloudAccountInfo {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string;
  wechatBound: boolean;
}

export interface AuthProvidersInfo {
  usernamePassword: boolean;
  inviteRequired: boolean;
  iosShortcutUrl?: string | null;
  wechat: {
    enabled: boolean;
    mode: "qrconnect" | "oauth2";
  };
}

export type ConnectedDeviceType = "web" | "mac_companion" | "ios_shortcut";

export interface ConnectedDevice {
  id: string;
  deviceType: ConnectedDeviceType;
  deviceName: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  isCurrent: boolean;
}

export interface ProvisionedShortcutResult {
  device: ConnectedDevice;
  ingestUrl: string;
  credential: string;
}

export interface MacCompanionStatus {
  connected: boolean;
  syncUrl?: string;
  username?: string;
  displayName?: string;
  deviceId?: string;
  deviceName?: string;
  savedAt?: string;
}

export type WorkbenchDataPlane = "local_server" | "cloud" | "browser_local";

export interface FeedClientOptions {
  /** Whether the same-origin local Personal Feed backend (/api/*) is reachable. Defaults to true. */
  hasLocalBackend?: boolean;
  /** Sync Server URL configuration (session itself lives in HttpOnly cookie). */
  cloud?: CloudSyncConfig;
  /** Authenticated cloud user returned by /v1/auth/me or login/register. */
  cloudUser?: CloudAccountInfo | null;
  /** Optional custom IndexedDB/localStorage browser workbench store (injectable for tests). */
  localWorkbench?: LocalWorkbenchStore;
}

export interface RuntimeCapabilities {
  hasLocalBackend: boolean;
  isCloudAuthenticated: boolean;
  dataPlane: WorkbenchDataPlane;
  usesBrowserLocalWorkbench: boolean;
  usesCloudDataPlane: boolean;
  requiresStartupCloudLogin: boolean;
  canRunLocalWorkflows: boolean;
  canUseLocalSettings: boolean;
  canUseLocalShortcut: boolean;
  canUseCloudFeatures: boolean;
}

export interface CloudAuthRequest {
  /** Contextual title for why account login is requested */
  reasonTitle: string;
  /** Contextual explanation shown in the auth modal */
  reasonDetail: string;
  /** Optional warning/notice (e.g. session expired) */
  notice?: string;
  /** Default active tab */
  initialTab?: "login" | "register";
  /** Allow switching account even if already logged in */
  forcePrompt?: boolean;
  /** Seamless continuation executed immediately after login/registration succeeds */
  onSuccess?: (
    nextConfig: CloudSyncConfig,
    nextUser: CloudAccountInfo,
    nextClient: FeedApiClient,
  ) => void | Promise<void>;
}

export interface TranslationGlossaryEntry {
  term: string;
  zh: string;
  note?: string;
}

export interface TranslationParagraph {
  idx: number;
  orig: string;
  trans: string;
}

export interface TranslationData {
  item_id: string;
  target_lang: string;
  summary_zh: string;
  glossary: TranslationGlossaryEntry[];
  paragraphs: TranslationParagraph[];
  status: string;
  updated_at: string;
}

export interface TranscriptSegment {
  start_sec: number;
  end_sec: number;
  text: string;
  speaker?: string;
}

export interface GuideTimelineEntry {
  startSec: number | null;
  endSec?: number | null;
  title: string;
  summary?: string;
}

export interface ParsedGuide {
  oneLiner: string;
  timeline: GuideTimelineEntry[];
  keyTakeaways: string[];
  listenFirst: GuideTimelineEntry[];
}

export interface TranscriptData {
  item_id: string;
  source_type: string;
  language: string;
  duration_sec: number | null;
  segments: TranscriptSegment[];
  guide: Record<string, unknown>;
  updated_at: string;
}

export interface ItemNoteItem {
  id: string;
  item_id: string;
  quote_excerpt: string;
  body_markdown: string;
  created_at: string;
  updated_at: string;
}

export interface ReadingProgressData {
  item_id: string;
  read_state: ReadState;
  scroll_percent: number;
  playback_seconds: number;
  client_updated_at: string;
  updated_at: string;
}

export interface RunnerInfo {
  runner_id: string;
  device_name: string;
  app_version: string;
  capabilities: string[];
  status: string;
  last_seen_at: string;
  online: boolean;
}

export interface RunnerStatusData {
  runnerOnline: boolean;
  lastSeenAt: string | null;
  thresholdSeconds: number;
  runners: RunnerInfo[];
}

export interface FeedArticle {
  id: string;
  topic_id: string;
  channel: string;
  source_label: string;
  is_manual_ingest: boolean;
  is_sample?: boolean;
  canonical_url: string;
  extracted_url: string | null;
  raw_share_text: string;
  title: string;
  author: string | null;
  published_at: string | null;
  body_markdown: string;
  summary_one_liner: string;
  key_points: string[];
  human_anchor: string;
  media_type: MediaType;
  media_urls: string[];
  media_meta: Record<string, unknown>;
  engagement: Record<string, unknown>;
  source_lang: string;
  score: number | null;
  score_tier: Tier | null;
  score_reason: string | null;
  scoring_mode: "llm" | "heuristic" | null;
  guide: Record<string, unknown> | null;
  ingest_status: IngestStatus;
  failure_code: FailureCode | null;
  failure_message: string | null;
  read_state: ReadState;
  scroll_percent: number;
  playback_seconds: number;
  is_read: boolean;
  is_bookmarked: boolean;
  is_dismissed: boolean;
  dismiss_reason: string | null;
  note_count: number;
  has_translation: boolean;
  has_transcript: boolean;
  created_at: string;
  updated_at: string;
}

export interface FeedArticleDetail extends FeedArticle {
  translation: TranslationData | null;
  transcript: TranscriptData | null;
  notes: ItemNoteItem[];
  progress: ReadingProgressData;
  queue: {
    queueId: string;
    status: IngestStatus;
    retryCount: number;
    failureCode: FailureCode | null;
    failureMessage: string | null;
    updatedAt: string;
  } | null;
}

export interface PreferenceProfileData {
  focusTopics: string[];
  activeQuestions: string[];
  preferredSources: string[];
  avoidList: string[];
}

export interface PreferenceProfileRecord {
  version: number;
  profile: PreferenceProfileData;
  updated_at: string;
}

export interface PreferenceProposalItem {
  id: string;
  base_version: number;
  proposed: PreferenceProfileData;
  diff_summary: string;
  evidence: unknown[];
  status: "pending" | "accepted" | "rejected" | "edited";
  resolved_profile_version: number | null;
  created_at: string;
  resolved_at: string | null;
}

export interface PreferencesSnapshot {
  supported: boolean;
  current: PreferenceProfileRecord;
  history: PreferenceProfileRecord[];
  proposals: PreferenceProposalItem[];
}

export interface FeedListQuery {
  topic?: string;
  tier?: string;
  sort?: string;
  unread?: boolean;
  bookmarked?: boolean;
  status?: IngestStatus | "";
  readState?: ReadState | "";
  channel?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export type IngestResponse =
  | {
      mode: "local";
      status: string;
      duplicate: boolean;
      message: string;
      item: FeedArticle;
    }
  | {
      mode: "cloud";
      status: "queued";
      queueId: string;
      itemId: string;
      extractedUrl: string | null;
      detectedChannel: string;
      deduplicated: boolean;
      runnerOnline: boolean;
      lastSeenAt: string | null;
      message: string;
    };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const CONNECTION_STORAGE_KEY = "pfeed-connection-v1";

export const EMPTY_PREFERENCE_PROFILE: PreferenceProfileData = {
  focusTopics: [],
  activeQuestions: [],
  preferredSources: [],
  avoidList: [],
};

export const FAILURE_CODE_LABELS: Record<string, string> = {
  auth_expired: "登录态失效",
  rate_limited: "触发限流/验证",
  schema_broken: "页面结构变化",
  upstream_error: "上游异常",
  media_missing: "媒体资源缺失",
  unsupported: "暂不支持的链接",
};

export const INGEST_STATUS_LABELS: Record<IngestStatus, string> = {
  queued: "已入队",
  processing: "本机处理中",
  ready: "可精读",
  needs_local_action: "需本机处理",
  failed: "处理失败",
};

export const READ_STATE_LABELS: Record<ReadState, string> = {
  unread: "未读",
  reading: "在读",
  read: "已读",
};

export const DEVICE_TYPE_LABELS: Record<ConnectedDeviceType, string> = {
  web: "Web 浏览器",
  mac_companion: "Mac 本机同步",
  ios_shortcut: "公网 iOS 快捷指令",
};

const SYNC_CHANNEL_LABELS: Record<string, string> = {
  xhs: "小红书",
  xiaohongshu: "小红书",
  wechat: "微信公众号",
  x_twitter: "X / Twitter",
  twitter: "X / Twitter",
  podcast_rss: "海外/通用播客",
  podcast: "海外/通用播客",
  xiaoyuzhou: "小宇宙",
  manual: "手动收录",
};

export function displayChannelLabel(channel: string): string {
  if (Object.hasOwn(SYNC_CHANNEL_LABELS, channel)) {
    return SYNC_CHANNEL_LABELS[channel];
  }
  return channelLabel(channel);
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      let pathname = parsed.pathname.replace(/\/+$/, "");
      if (pathname === "/v1" || pathname.endsWith("/v1")) {
        pathname = pathname.slice(0, -3).replace(/\/+$/, "");
      }
      return `${parsed.origin}${pathname}`;
    }
  } catch {
    /* Fall back to string normalization for partial/non-URL input */
  }
  let normalized = trimmed.replace(/\/+$/, "");
  if (normalized.endsWith("/v1")) {
    normalized = normalized.slice(0, -3).replace(/\/+$/, "");
  }
  return normalized;
}

export function getAppBaseUrl(): string {
  try {
    const raw = import.meta.env.BASE_URL || "/";
    return raw.endsWith("/") ? raw : `${raw}/`;
  } catch {
    return "/";
  }
}

export function getDefaultSyncUrl(): string {
  try {
    return normalizeServerUrl(import.meta.env.VITE_DEFAULT_SYNC_URL ?? "");
  } catch {
    return "";
  }
}

export function normalizeIosShortcutUrl(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (
      parsed.origin !== "https://www.icloud.com" ||
      parsed.username || parsed.password ||
      !/^\/shortcuts\/[a-z0-9-]+\/?$/i.test(parsed.pathname)
    ) return null;
    return parsed.origin + parsed.pathname;
  } catch {
    return null;
  }
}

export function resolveIosShortcutUrl(
  providerUrl?: string | null,
  envUrl = import.meta.env?.VITE_IOS_SHORTCUT_ICLOUD_URL,
): string | null {
  return normalizeIosShortcutUrl(envUrl) ?? normalizeIosShortcutUrl(providerUrl);
}

export function resolveRuntimeCapabilities(
  hasLocalBackend: boolean,
  cloud: CloudSyncConfig,
  cloudUser: CloudAccountInfo | null,
): RuntimeCapabilities {
  const cleanUrl = normalizeServerUrl(cloud.serverUrl);
  const isCloudAuthenticated = Boolean(cleanUrl && cloudUser?.id);
  const dataPlane: WorkbenchDataPlane = hasLocalBackend
    ? "local_server"
    : isCloudAuthenticated
      ? "cloud"
      : "browser_local";
  return {
    hasLocalBackend,
    isCloudAuthenticated,
    dataPlane,
    usesBrowserLocalWorkbench: dataPlane === "browser_local",
    usesCloudDataPlane: dataPlane === "cloud",
    // First-principles local-first rule: NEVER force a startup login wall.
    requiresStartupCloudLogin: false,
    canRunLocalWorkflows: hasLocalBackend,
    canUseLocalSettings: hasLocalBackend,
    canUseLocalShortcut: hasLocalBackend,
    canUseCloudFeatures: isCloudAuthenticated,
  };
}

export async function probeLocalBackend(options?: {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return false;
  const timeoutMs = options?.timeoutMs ?? 2500;
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  try {
    const res = await fetchFn("/api/health", {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return false;
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) return false;
    const data = (await res.json().catch(() => null)) as {
      ok?: unknown;
      service?: unknown;
    } | null;
    if (!data || data.ok !== true) return false;
    if (
      data.service !== undefined &&
      data.service !== "raincoat-personal-feed"
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function loadCloudSyncConfig(
  defaultSyncUrlOverride?: string,
): CloudSyncConfig {
  const defaultSyncUrl = normalizeServerUrl(
    defaultSyncUrlOverride !== undefined
      ? defaultSyncUrlOverride
      : getDefaultSyncUrl(),
  );
  const fallback: CloudSyncConfig = {
    serverUrl: defaultSyncUrl,
  };
  try {
    if (typeof localStorage === "undefined") {
      return fallback;
    }
    const raw = localStorage.getItem(CONNECTION_STORAGE_KEY);
    if (!raw) {
      return fallback;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rawUrl =
      typeof parsed.serverUrl === "string"
        ? parsed.serverUrl
        : typeof parsed.syncUrl === "string"
          ? parsed.syncUrl
          : "";
    const storedUrl = normalizeServerUrl(rawUrl);
    // Silently purge any legacy clientToken / mode fields from older releases
    if ("clientToken" in parsed || "mode" in parsed || "syncUrl" in parsed) {
      try {
        localStorage.setItem(
          CONNECTION_STORAGE_KEY,
          JSON.stringify({ serverUrl: storedUrl || defaultSyncUrl }),
        );
      } catch {
        /* Ignore storage quota errors */
      }
    }
    return {
      serverUrl: storedUrl || defaultSyncUrl,
    };
  } catch {
    return fallback;
  }
}

export function saveCloudSyncConfig(config: CloudSyncConfig): CloudSyncConfig {
  const clean: CloudSyncConfig = {
    serverUrl: normalizeServerUrl(config.serverUrl),
  };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    /* Ignore storage quota issues */
  }
  return clean;
}

export function clearCloudSyncConfig(): CloudSyncConfig {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(CONNECTION_STORAGE_KEY);
    }
  } catch {
    /* Ignore storage errors */
  }
  return { serverUrl: getDefaultSyncUrl() };
}

export function formatSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const whole = Math.floor(seconds);
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function parseTimestampToSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    const parts = trimmed.split(":").map((part) => Number(part));
    if (parts.every((n) => Number.isFinite(n) && n >= 0)) {
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
  }
  return null;
}

export function formatMinutesAgo(isoDate: string | null): string {
  if (!isoDate) return "暂无记录";
  const ms = Date.parse(isoDate);
  if (!Number.isFinite(ms)) return "时间未知";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${Math.floor(diffHr / 24)} 天前`;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeUserPayload(raw: unknown): CloudAccountInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const id = String(u.id ?? "").trim();
  const username = String(u.username ?? u.handle ?? "").trim();
  if (!id && !username) return null;
  const displayName = String(u.displayName ?? u.display_name ?? username).trim() || username;
  return {
    id: id || username,
    username,
    displayName,
    avatarUrl: typeof u.avatarUrl === "string" ? u.avatarUrl : "",
    wechatBound: Boolean(u.wechatBound),
  };
}

function normalizeGlossary(raw: unknown): TranslationGlossaryEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? safeJsonParse<unknown[]>(raw, [])
      : [];
  const entries: TranslationGlossaryEntry[] = [];
  for (const entry of list) {
    if (typeof entry === "string" && entry.trim()) {
      entries.push({ term: entry.trim(), zh: "" });
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const term = String(obj.term ?? obj.source ?? obj.orig ?? obj.en ?? "").trim();
      const zh = String(obj.zh ?? obj.translation ?? obj.trans ?? obj.target ?? "").trim();
      const note = typeof obj.note === "string" ? obj.note.trim() : undefined;
      if (term || zh) entries.push({ term: term || zh, zh, note });
    }
  }
  return entries;
}

function normalizeTranslation(raw: unknown, fallbackItemId: string): TranslationData | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawParagraphs = Array.isArray(obj.paragraphs)
    ? obj.paragraphs
    : typeof obj.paragraphs_json === "string"
      ? safeJsonParse<unknown[]>(obj.paragraphs_json, [])
      : [];
  const paragraphs: TranslationParagraph[] = [];
  rawParagraphs.forEach((p, idx) => {
    if (p && typeof p === "object") {
      const rec = p as Record<string, unknown>;
      const orig = String(rec.orig ?? rec.original ?? rec.source ?? "").trim();
      const trans = String(rec.trans ?? rec.translated ?? rec.target ?? rec.zh ?? "").trim();
      if (orig || trans) {
        paragraphs.push({
          idx: typeof rec.idx === "number" ? rec.idx : idx,
          orig,
          trans,
        });
      }
    }
  });
  const summaryZh = String(obj.summary_zh ?? obj.summaryZh ?? "").trim();
  const glossary = normalizeGlossary(obj.glossary ?? obj.glossary_json);
  if (!paragraphs.length && !summaryZh && !glossary.length) return null;
  return {
    item_id: String(obj.item_id ?? fallbackItemId),
    target_lang: String(obj.target_lang ?? obj.targetLang ?? "zh-CN"),
    summary_zh: summaryZh,
    glossary,
    paragraphs,
    status: String(obj.status ?? "ready"),
    updated_at: String(obj.updated_at ?? obj.updatedAt ?? ""),
  };
}

function normalizeTranscript(raw: unknown, fallbackItemId: string): TranscriptData | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawSegments = Array.isArray(obj.segments)
    ? obj.segments
    : typeof obj.segments_json === "string"
      ? safeJsonParse<unknown[]>(obj.segments_json, [])
      : [];
  const segments: TranscriptSegment[] = [];
  for (const seg of rawSegments) {
    if (!seg || typeof seg !== "object") continue;
    const rec = seg as Record<string, unknown>;
    const startSec =
      parseTimestampToSeconds(rec.start_sec ?? rec.startSec ?? rec.start ?? rec.timestamp) ?? 0;
    const endSec =
      parseTimestampToSeconds(rec.end_sec ?? rec.endSec ?? rec.end) ?? startSec;
    const text = String(rec.text ?? rec.content ?? "").trim();
    if (!text) continue;
    segments.push({
      start_sec: startSec,
      end_sec: endSec,
      text,
      ...(typeof rec.speaker === "string" && rec.speaker.trim()
        ? { speaker: rec.speaker.trim() }
        : {}),
    });
  }
  const guideRaw =
    obj.guide && typeof obj.guide === "object" && !Array.isArray(obj.guide)
      ? (obj.guide as Record<string, unknown>)
      : typeof obj.guide_json === "string"
        ? safeJsonParse<Record<string, unknown>>(obj.guide_json, {})
        : {};
  if (!segments.length && Object.keys(guideRaw).length === 0) return null;
  const durationRaw = obj.duration_sec ?? obj.durationSec;
  return {
    item_id: String(obj.item_id ?? fallbackItemId),
    source_type: String(obj.source_type ?? obj.sourceType ?? "local_crisp_asr"),
    language: String(obj.language ?? "zh"),
    duration_sec: typeof durationRaw === "number" && Number.isFinite(durationRaw) ? durationRaw : null,
    segments,
    guide: guideRaw,
    updated_at: String(obj.updated_at ?? obj.updatedAt ?? ""),
  };
}

export function extractAudioUrl(item: Pick<FeedArticle, "media_meta" | "media_type">): string | null {
  const meta = item.media_meta ?? {};
  const candidates = [meta.audioUrl, meta.audio_url, meta.enclosureUrl, meta.enclosure_url];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

export function parseGuideObject(
  guide: Record<string, unknown> | null | undefined,
): ParsedGuide | null {
  if (!guide || typeof guide !== "object") return null;
  const oneLiner = String(
    guide.oneLiner ?? guide.one_liner ?? guide.summary ?? guide.summaryZh ?? guide.summary_zh ?? "",
  ).trim();

  const parseEntries = (raw: unknown): GuideTimelineEntry[] => {
    if (!Array.isArray(raw)) return [];
    const out: GuideTimelineEntry[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        out.push({ startSec: null, title: item.trim() });
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const startSec = parseTimestampToSeconds(
          rec.start_sec ?? rec.startSec ?? rec.start ?? rec.time ?? rec.timestamp ?? rec.at,
        );
        const endSec = parseTimestampToSeconds(rec.end_sec ?? rec.endSec ?? rec.end);
        const title = String(
          rec.title ?? rec.topic ?? rec.label ?? rec.heading ?? rec.reason ?? rec.summary ?? "",
        ).trim();
        const summary = String(
          rec.summary ?? rec.description ?? rec.detail ?? rec.reason ?? "",
        ).trim();
        if (title || summary || startSec !== null) {
          out.push({
            startSec,
            ...(endSec !== null ? { endSec } : {}),
            title: title || summary || "精选片段",
            ...(summary && summary !== title ? { summary } : {}),
          });
        }
      }
    }
    return out;
  };

  const timeline = parseEntries(guide.timeline ?? guide.chapters ?? guide.sections);
  const listenFirst = parseEntries(
    guide.listenFirst ?? guide.listen_first ?? guide.recommendedSegments ?? guide.highlights,
  );
  const rawTakeaways =
    guide.keyTakeaways ?? guide.key_takeaways ?? guide.keyPoints ?? guide.key_points ?? guide.takeaways;
  const keyTakeaways = Array.isArray(rawTakeaways)
    ? rawTakeaways.map((v) => String(v ?? "").trim()).filter(Boolean)
    : [];

  if (!oneLiner && !timeline.length && !keyTakeaways.length && !listenFirst.length) {
    return null;
  }
  return { oneLiner, timeline, keyTakeaways, listenFirst };
}

export function normalizeFeedArticle(raw: Record<string, unknown>): FeedArticle {
  const id = String(raw.id ?? "");
  const ingestStatusRaw = String(raw.ingest_status ?? "ready") as IngestStatus;
  const ingest_status: IngestStatus = (
    ["queued", "processing", "ready", "needs_local_action", "failed"] as const
  ).includes(ingestStatusRaw)
    ? ingestStatusRaw
    : "ready";

  const mediaTypeRaw = String(raw.media_type ?? "article") as MediaType;
  const media_type: MediaType = (["article", "podcast", "video"] as const).includes(mediaTypeRaw)
    ? mediaTypeRaw
    : "article";

  const isReadBool = Boolean(raw.is_read) || raw.read_state === "read";
  const readStateRaw = String(raw.read_state ?? (isReadBool ? "read" : "unread")) as ReadState;
  const read_state: ReadState = (["unread", "reading", "read"] as const).includes(readStateRaw)
    ? readStateRaw
    : isReadBool
      ? "read"
      : "unread";

  const keyPoints = Array.isArray(raw.key_points)
    ? raw.key_points.map((v) => String(v))
    : typeof raw.key_points_json === "string"
      ? safeJsonParse<string[]>(raw.key_points_json, [])
      : [];

  const mediaUrls = Array.isArray(raw.media_urls)
    ? raw.media_urls.map((v) => String(v))
    : typeof raw.media_urls_json === "string"
      ? safeJsonParse<string[]>(raw.media_urls_json, [])
      : [];

  const mediaMeta =
    raw.media_meta && typeof raw.media_meta === "object" && !Array.isArray(raw.media_meta)
      ? (raw.media_meta as Record<string, unknown>)
      : typeof raw.media_meta_json === "string"
        ? safeJsonParse<Record<string, unknown>>(raw.media_meta_json, {})
        : {};

  const engagement =
    raw.engagement && typeof raw.engagement === "object" && !Array.isArray(raw.engagement)
      ? (raw.engagement as Record<string, unknown>)
      : typeof raw.engagement_json === "string"
        ? safeJsonParse<Record<string, unknown>>(raw.engagement_json, {})
        : {};

  const canonicalUrl = String(raw.canonical_url ?? raw.extracted_url ?? "");
  const topicId = String(raw.topic_id ?? "manual");
  const isManual =
    raw.is_manual_ingest !== undefined
      ? Boolean(raw.is_manual_ingest)
      : topicId === "manual" || Boolean(raw.raw_share_text);

  const channel = String(raw.channel ?? "manual");
  const sourceLabel =
    typeof raw.source_label === "string" && raw.source_label.trim()
      ? raw.source_label.trim()
      : isManual
        ? "手动收录"
        : displayChannelLabel(channel);

  return {
    id,
    topic_id: topicId,
    channel,
    source_label: sourceLabel,
    is_manual_ingest: isManual,
    is_sample: Boolean(raw.is_sample) || id.startsWith("sample_"),
    canonical_url: canonicalUrl,
    extracted_url: typeof raw.extracted_url === "string" ? raw.extracted_url : null,
    raw_share_text: typeof raw.raw_share_text === "string" ? raw.raw_share_text : "",
    title:
      typeof raw.title === "string" && raw.title.trim()
        ? raw.title.trim()
        : canonicalUrl || "未命名条目",
    author: typeof raw.author === "string" && raw.author.trim() ? raw.author.trim() : null,
    published_at: typeof raw.published_at === "string" ? raw.published_at : null,
    body_markdown: typeof raw.body_markdown === "string" ? raw.body_markdown : "",
    summary_one_liner: typeof raw.summary_one_liner === "string" ? raw.summary_one_liner : "",
    key_points: keyPoints,
    human_anchor: typeof raw.human_anchor === "string" ? raw.human_anchor : "",
    media_type,
    media_urls: mediaUrls,
    media_meta: mediaMeta,
    engagement,
    source_lang: typeof raw.source_lang === "string" ? raw.source_lang : "",
    score: typeof raw.score === "number" ? raw.score : null,
    score_tier: (raw.score_tier as Tier | null) ?? null,
    score_reason: typeof raw.score_reason === "string" && raw.score_reason ? raw.score_reason : null,
    scoring_mode:
      raw.scoring_mode === "llm" || raw.scoring_mode === "heuristic" ? raw.scoring_mode : null,
    guide:
      raw.guide && typeof raw.guide === "object" && !Array.isArray(raw.guide)
        ? (raw.guide as Record<string, unknown>)
        : null,
    ingest_status,
    failure_code: (raw.failure_code as FailureCode | null) ?? null,
    failure_message: typeof raw.failure_message === "string" ? raw.failure_message : null,
    read_state,
    scroll_percent:
      typeof raw.scroll_percent === "number" && Number.isFinite(raw.scroll_percent)
        ? Math.max(0, Math.min(100, raw.scroll_percent))
        : 0,
    playback_seconds:
      typeof raw.playback_seconds === "number" && Number.isFinite(raw.playback_seconds)
        ? Math.max(0, raw.playback_seconds)
        : 0,
    is_read: read_state === "read" || isReadBool,
    is_bookmarked: Boolean(raw.is_bookmarked),
    is_dismissed: Boolean(raw.is_dismissed),
    dismiss_reason: typeof raw.dismiss_reason === "string" ? raw.dismiss_reason : null,
    note_count: typeof raw.note_count === "number" ? raw.note_count : 0,
    has_translation: Boolean(raw.has_translation),
    has_transcript: Boolean(raw.has_transcript),
    created_at: String(raw.created_at ?? new Date().toISOString()),
    updated_at: String(raw.updated_at ?? raw.created_at ?? new Date().toISOString()),
  };
}

export function normalizeFeedArticleDetail(raw: Record<string, unknown>): FeedArticleDetail {
  const base = normalizeFeedArticle(raw);
  const progressRaw =
    raw.progress && typeof raw.progress === "object"
      ? (raw.progress as Record<string, unknown>)
      : null;

  const progress: ReadingProgressData = {
    item_id: base.id,
    read_state: (progressRaw?.read_state as ReadState | undefined) ?? base.read_state,
    scroll_percent:
      typeof progressRaw?.scroll_percent === "number"
        ? progressRaw.scroll_percent
        : base.scroll_percent,
    playback_seconds:
      typeof progressRaw?.playback_seconds === "number"
        ? progressRaw.playback_seconds
        : base.playback_seconds,
    client_updated_at: String(progressRaw?.client_updated_at ?? base.updated_at),
    updated_at: String(progressRaw?.updated_at ?? base.updated_at),
  };

  const notes: ItemNoteItem[] = Array.isArray(raw.notes)
    ? raw.notes
        .filter((n): n is Record<string, unknown> => Boolean(n && typeof n === "object"))
        .map((n) => ({
          id: String(n.id ?? ""),
          item_id: String(n.item_id ?? base.id),
          quote_excerpt: String(n.quote_excerpt ?? ""),
          body_markdown: String(n.body_markdown ?? ""),
          created_at: String(n.created_at ?? ""),
          updated_at: String(n.updated_at ?? n.created_at ?? ""),
        }))
    : [];

  const queueRaw =
    raw.queue && typeof raw.queue === "object"
      ? (raw.queue as Record<string, unknown>)
      : null;

  return {
    ...base,
    read_state: progress.read_state,
    scroll_percent: progress.scroll_percent,
    playback_seconds: progress.playback_seconds,
    is_read: progress.read_state === "read" || base.is_read,
    translation: normalizeTranslation(raw.translation, base.id),
    transcript: normalizeTranscript(raw.transcript, base.id),
    notes,
    note_count: notes.length || base.note_count,
    progress,
    queue: queueRaw
      ? {
          queueId: String(queueRaw.queueId ?? ""),
          status: (queueRaw.status as IngestStatus) ?? base.ingest_status,
          retryCount: Number(queueRaw.retryCount ?? 0),
          failureCode: (queueRaw.failureCode as FailureCode | null) ?? null,
          failureMessage:
            typeof queueRaw.failureMessage === "string" ? queueRaw.failureMessage : null,
          updatedAt: String(queueRaw.updatedAt ?? ""),
        }
      : null,
  };
}

export class FeedApiClient {
  readonly hasLocalBackend: boolean;
  readonly cloud: CloudSyncConfig;
  readonly cloudUser: CloudAccountInfo | null;
  readonly workbench: LocalWorkbenchStore;

  constructor(options: FeedClientOptions = {}) {
    this.hasLocalBackend = options.hasLocalBackend ?? true;
    this.cloud = {
      serverUrl: normalizeServerUrl(options.cloud?.serverUrl ?? ""),
    };
    this.cloudUser = options.cloudUser ?? null;
    this.workbench = options.localWorkbench ?? browserLocalWorkbench;
  }

  get capabilities(): RuntimeCapabilities {
    return resolveRuntimeCapabilities(
      this.hasLocalBackend,
      this.cloud,
      this.cloudUser,
    );
  }

  get dataPlane(): WorkbenchDataPlane {
    return this.capabilities.dataPlane;
  }

  get isCloudAuthenticated(): boolean {
    return this.capabilities.isCloudAuthenticated;
  }

  get usesBrowserLocalWorkbench(): boolean {
    return this.capabilities.usesBrowserLocalWorkbench;
  }

  get usesCloudDataPlane(): boolean {
    return this.capabilities.usesCloudDataPlane;
  }

  get requiresStartupCloudLogin(): boolean {
    return false;
  }

  async localRequest<T>(
    path: string,
    data?: unknown,
    method = data === undefined ? "GET" : "POST",
    options?: { keepalive?: boolean },
  ): Promise<T> {
    const response = await fetch("/api" + path, {
      method,
      headers: {
        ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
      ...(options?.keepalive || (method === "POST" && path === "/workflows/drafts")
        ? { keepalive: true }
        : {}),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(response.status, result.error ?? "请求失败", result.code);
    }
    return result as T;
  }

  async cloudRequest<T>(
    path: string,
    data?: unknown,
    method = data === undefined ? "GET" : "POST",
    options?: { keepalive?: boolean; serverUrl?: string },
  ): Promise<T> {
    const baseUrl = normalizeServerUrl(options?.serverUrl ?? this.cloud.serverUrl);
    if (!baseUrl) {
      throw new ApiError(400, "请先填写云端同步服务地址", "MISSING_URL");
    }
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${normalizedPath}`, {
        method,
        credentials: "include",
        headers: {
          Accept: "application/json",
          ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
        ...(options?.keepalive ? { keepalive: true } : {}),
      });
    } catch {
      throw new ApiError(
        0,
        "无法连接云端同步服务，请检查服务地址、网络或跨域设置。",
        "NETWORK_ERROR",
      );
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(
        response.status,
        result.error ?? `同步请求失败（HTTP ${response.status}）`,
        result.code,
      );
    }
    return result as T;
  }

  async getAuthProviders(serverUrl?: string): Promise<AuthProvidersInfo> {
    const baseUrl = normalizeServerUrl(serverUrl ?? this.cloud.serverUrl);
    if (!baseUrl) {
      return {
        usernamePassword: true,
        inviteRequired: true,
        iosShortcutUrl: null,
        wechat: { enabled: false, mode: "qrconnect" },
      };
    }
    try {
      const res = await this.cloudRequest<{
        ok: boolean;
        usernamePassword?: boolean;
        inviteRequired?: boolean;
        iosShortcutUrl?: string | null;
        wechat?: { enabled?: boolean; mode?: "qrconnect" | "oauth2" };
      }>("/v1/auth/providers", undefined, "GET", { serverUrl: baseUrl });
      return {
        usernamePassword: res.usernamePassword !== false,
        inviteRequired: res.inviteRequired !== false,
        iosShortcutUrl: normalizeIosShortcutUrl(res.iosShortcutUrl),
        wechat: {
          enabled: Boolean(res.wechat?.enabled),
          mode: res.wechat?.mode === "oauth2" ? "oauth2" : "qrconnect",
        },
      };
    } catch {
      return {
        usernamePassword: true,
        inviteRequired: true,
        iosShortcutUrl: null,
        wechat: { enabled: false, mode: "qrconnect" },
      };
    }
  }

  getWechatStartUrl(serverUrl?: string, returnTo?: string): string {
    const baseUrl = normalizeServerUrl(serverUrl ?? this.cloud.serverUrl);
    if (!baseUrl) return "";
    const targetReturn =
      returnTo ||
      (typeof location !== "undefined"
        ? `${location.pathname}${location.search}`
        : getAppBaseUrl());
    const qs = new URLSearchParams({ returnTo: targetReturn });
    return `${baseUrl}/v1/auth/wechat/start?${qs.toString()}`;
  }

  async checkCloudSession(serverUrl?: string): Promise<CloudAccountInfo | null> {
    const baseUrl = normalizeServerUrl(serverUrl ?? this.cloud.serverUrl);
    if (!baseUrl) return null;
    try {
      const me = await this.cloudRequest<{
        ok: boolean;
        user?: Record<string, unknown>;
      }>("/v1/auth/me", undefined, "GET", { serverUrl: baseUrl });
      return normalizeUserPayload(me.user);
    } catch {
      return null;
    }
  }

  async registerAccount(input: {
    serverUrl: string;
    username: string;
    password: string;
    inviteCode: string;
    displayName?: string;
  }): Promise<{ serverUrl: string; user: CloudAccountInfo }> {
    const cleanUrl = normalizeServerUrl(input.serverUrl);
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      throw new ApiError(
        400,
        "请输入有效的同步服务地址（以 http:// 或 https:// 开头）",
        "INVALID_URL",
      );
    }
    const username = input.username.trim();
    if (!username) {
      throw new ApiError(400, "请输入用户名", "INVALID_USERNAME");
    }
    if (!input.password || input.password.length < 8) {
      throw new ApiError(400, "密码长度至少需要 8 位", "INVALID_PASSWORD");
    }
    const inviteCode = input.inviteCode.trim();
    if (!inviteCode) {
      throw new ApiError(400, "请输入邀请码", "INVITE_REQUIRED");
    }
    const res = await this.cloudRequest<{
      ok: boolean;
      user?: Record<string, unknown>;
    }>(
      "/v1/auth/register",
      {
        username,
        password: input.password,
        inviteCode,
        ...(input.displayName?.trim()
          ? { displayName: input.displayName.trim() }
          : {}),
      },
      "POST",
      { serverUrl: cleanUrl },
    );
    const user = normalizeUserPayload(res.user);
    if (!user) {
      throw new ApiError(502, "服务端注册响应缺少用户信息，请稍后重试", "INVALID_RESPONSE");
    }
    return { serverUrl: cleanUrl, user };
  }

  async loginAccount(input: {
    serverUrl: string;
    username: string;
    password: string;
  }): Promise<{ serverUrl: string; user: CloudAccountInfo }> {
    const cleanUrl = normalizeServerUrl(input.serverUrl);
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      throw new ApiError(
        400,
        "请输入有效的同步服务地址（以 http:// 或 https:// 开头）",
        "INVALID_URL",
      );
    }
    const username = input.username.trim();
    if (!username) {
      throw new ApiError(400, "请输入用户名或邮箱", "INVALID_CREDENTIALS");
    }
    if (!input.password) {
      throw new ApiError(400, "请输入密码", "INVALID_CREDENTIALS");
    }
    const res = await this.cloudRequest<{
      ok: boolean;
      user?: Record<string, unknown>;
    }>(
      "/v1/auth/login",
      {
        username,
        password: input.password,
        deviceType: "web",
      },
      "POST",
      { serverUrl: cleanUrl },
    );
    const user = normalizeUserPayload(res.user);
    if (!user) {
      throw new ApiError(502, "服务端登录响应缺少用户信息，请稍后重试", "INVALID_RESPONSE");
    }
    return { serverUrl: cleanUrl, user };
  }

  async logoutAccount(serverUrl?: string): Promise<void> {
    const baseUrl = normalizeServerUrl(serverUrl ?? this.cloud.serverUrl);
    if (!baseUrl) return;
    try {
      await this.cloudRequest("/v1/auth/logout", {}, "POST", {
        serverUrl: baseUrl,
      });
    } catch {
      /* Ignore network errors on logout */
    }
  }

  async listConnectedDevices(): Promise<ConnectedDevice[]> {
    const res = await this.cloudRequest<{
      ok: boolean;
      devices?: ConnectedDevice[];
    }>("/v1/devices", undefined, "GET");
    return res.devices ?? [];
  }

  async provisionCloudShortcut(options?: {
    deviceName?: string;
    reset?: boolean;
  }): Promise<ProvisionedShortcutResult> {
    const res = await this.cloudRequest<{
      ok: boolean;
      device: ConnectedDevice;
      ingestUrl: string;
      credential: string;
    }>("/v1/devices/shortcut", {
      deviceName: options?.deviceName?.trim() || "iOS 快捷指令",
      reset: options?.reset !== false,
    });
    if (!res?.device?.id || !res?.credential) {
      throw new ApiError(502, "服务端未能生成公网快捷指令配置，请稍后重试");
    }
    return {
      device: res.device,
      ingestUrl: res.ingestUrl,
      credential: res.credential,
    };
  }

  async disconnectDevice(deviceId: string): Promise<void> {
    await this.cloudRequest(
      `/v1/devices/${encodeURIComponent(deviceId)}`,
      undefined,
      "DELETE",
    );
  }

  async getMacCompanionStatus(): Promise<MacCompanionStatus> {
    if (!this.hasLocalBackend) return { connected: false };
    return this.localRequest<MacCompanionStatus>("/sync/companion", undefined, "GET");
  }

  async loginMacCompanion(input: {
    syncUrl: string;
    username: string;
    password: string;
    deviceName?: string;
  }): Promise<MacCompanionStatus> {
    return this.localRequest<MacCompanionStatus>("/sync/companion/login", input, "POST");
  }

  async disconnectMacCompanion(): Promise<MacCompanionStatus> {
    return this.localRequest<MacCompanionStatus>("/sync/companion/disconnect", {}, "POST");
  }

  async getRunnerStatus(): Promise<RunnerStatusData | null> {
    if (!this.isCloudAuthenticated) return null;
    return this.cloudRequest<RunnerStatusData>("/v1/runner/status", undefined, "GET");
  }

  async listFeed(
    params: FeedListQuery,
  ): Promise<{ items: FeedArticle[]; runnerStatus: RunnerStatusData | null }> {
    if (this.dataPlane === "browser_local") {
      const items = await this.workbench.listFeed(params);
      return { items, runnerStatus: null };
    }

    if (this.dataPlane === "local_server") {
      const sp = new URLSearchParams({
        ...(params.topic === "manual"
          ? { manualOnly: "1" }
          : params.topic
            ? { topic: params.topic }
            : {}),
        tier: params.topic === "manual" ? "all" : (params.tier ?? "featured"),
        sort: params.sort ?? "score",
        ...(params.unread ? { unread: "1" } : {}),
        ...(params.bookmarked ? { bookmarked: "1" } : {}),
        q: params.q ?? "",
        limit: String(params.limit ?? 30),
        offset: String(params.offset ?? 0),
      });
      const rawItems = await this.localRequest<Record<string, unknown>[]>(
        "/feed?" + sp.toString(),
      );
      const items = rawItems.map(normalizeFeedArticle);
      return { items, runnerStatus: null };
    }

    const sp = new URLSearchParams();
    if (params.topic) sp.set("topic", params.topic);
    if (params.status) sp.set("status", params.status);
    if (params.readState) sp.set("readState", params.readState);
    else if (params.unread) sp.set("readState", "unread");
    if (params.channel) sp.set("channel", params.channel);
    if (params.bookmarked) sp.set("bookmarked", "1");
    if (params.q) sp.set("q", params.q);
    sp.set("limit", String(params.limit ?? 30));
    sp.set("offset", String(params.offset ?? 0));

    const res = await this.cloudRequest<{
      ok: boolean;
      items: Record<string, unknown>[];
      runnerStatus?: RunnerStatusData;
    }>("/v1/feed?" + sp.toString(), undefined, "GET");

    let items = (res.items ?? []).map(normalizeFeedArticle);
    if (params.tier && params.tier !== "all" && params.topic !== "manual" && !params.status) {
      items = items.filter(
        (item) => item.ingest_status !== "ready" || item.score_tier === params.tier || !item.score_tier,
      );
    }
    if (params.sort === "score") {
      items = [...items].sort((a, b) => {
        const nonReadyA = a.ingest_status !== "ready" ? 1 : 0;
        const nonReadyB = b.ingest_status !== "ready" ? 1 : 0;
        if (nonReadyA !== nonReadyB) return nonReadyB - nonReadyA;
        return (b.score ?? -1) - (a.score ?? -1);
      });
    } else if (params.sort === "latest") {
      items = [...items].sort(
        (a, b) =>
          Date.parse(b.published_at ?? b.created_at) -
          Date.parse(a.published_at ?? a.created_at),
      );
    }
    return { items, runnerStatus: res.runnerStatus ?? null };
  }

  async getItem(id: string): Promise<FeedArticleDetail> {
    if (this.dataPlane === "browser_local") {
      const detail = await this.workbench.getItem(id);
      if (!detail) throw new ApiError(404, "条目不存在", "ITEM_NOT_FOUND");
      return detail;
    }

    if (this.dataPlane === "local_server") {
      const raw = await this.localRequest<Record<string, unknown>>(
        "/items/" + encodeURIComponent(id),
      );
      return normalizeFeedArticleDetail(raw);
    }

    const res = await this.cloudRequest<{ ok: boolean; item: Record<string, unknown> }>(
      "/v1/items/" + encodeURIComponent(id),
      undefined,
      "GET",
    );
    return normalizeFeedArticleDetail(res.item);
  }

  async ingest(input: { text: string; topicId?: string }): Promise<IngestResponse> {
    const trimmed = input.text.trim();
    if (this.dataPlane === "browser_local") {
      throw new ApiError(
        401,
        "请先登录账号，以将链接投递到云端队列并由本机 Mac 自动抓取。",
        "CLOUD_LOGIN_REQUIRED",
      );
    }

    if (this.dataPlane === "local_server") {
      const res = await this.localRequest<{
        status?: string;
        duplicate?: boolean;
        message?: string;
        item: Record<string, unknown>;
      }>("/ingest/url", {
        url: trimmed,
        text: trimmed,
        topicId: input.topicId || "manual",
      });
      const item = normalizeFeedArticle(res.item);
      return {
        mode: "local",
        status: res.status ?? item.ingest_status,
        duplicate: Boolean(res.duplicate),
        message:
          res.message ??
          (res.duplicate ? "已存在并已置顶到待精读" : "已收录，留待慢慢读"),
        item,
      };
    }

    const res = await this.cloudRequest<{
      ok: boolean;
      status: "queued";
      queueId: string;
      itemId: string;
      extractedUrl: string | null;
      detectedChannel: string;
      deduplicated: boolean;
      runnerOnline: boolean;
      lastSeenAt: string | null;
      message?: string;
    }>("/v1/ingest", {
      text: trimmed,
      topicId: input.topicId || "manual",
    });

    const fallbackMsg = res.runnerOnline
      ? "已入队（202），本机 Mac 同步即将拉取处理"
      : res.lastSeenAt
        ? `已入队（202），待本机上线同步（最后在线于 ${formatMinutesAgo(res.lastSeenAt)}）`
        : "已入队（202），待本机 Mac 上线同步";

    return {
      mode: "cloud",
      status: "queued",
      queueId: res.queueId,
      itemId: res.itemId,
      extractedUrl: res.extractedUrl ?? null,
      detectedChannel: res.detectedChannel ?? "manual",
      deduplicated: Boolean(res.deduplicated),
      runnerOnline: Boolean(res.runnerOnline),
      lastSeenAt: res.lastSeenAt ?? null,
      message: res.message || fallbackMsg,
    };
  }

  async retryItem(
    id: string,
  ): Promise<{ ok: boolean; status: string; message: string; item?: FeedArticle }> {
    if (this.dataPlane === "browser_local") {
      throw new ApiError(401, "请先登录账号以重试云端任务。", "CLOUD_LOGIN_REQUIRED");
    }
    if (this.dataPlane === "local_server") {
      const res = await this.localRequest<{
        ok: boolean;
        status: string;
        message: string;
        item?: Record<string, unknown>;
      }>("/items/" + encodeURIComponent(id) + "/retry", {});
      return {
        ok: res.ok,
        status: res.status,
        message: res.message,
        item: res.item ? normalizeFeedArticle(res.item) : undefined,
      };
    }
    const res = await this.cloudRequest<{
      ok: boolean;
      status?: string;
      message?: string;
    }>("/v1/items/" + encodeURIComponent(id) + "/retry", {});
    return {
      ok: res.ok !== false,
      status: res.status ?? "queued",
      message: res.message ?? "已重新加入队列，等待本机 Mac 拉取重试。",
    };
  }

  async updateProgress(
    id: string,
    patch: {
      read_state?: ReadState;
      scroll_percent?: number;
      playback_seconds?: number;
      is_bookmarked?: boolean;
      is_dismissed?: boolean;
      dismiss_reason?: string;
      promote?: boolean;
    },
    options?: { keepalive?: boolean },
  ): Promise<{ applied: boolean; item?: FeedArticle; progress?: ReadingProgressData }> {
    if (this.dataPlane === "browser_local") {
      return this.workbench.updateProgress(id, patch);
    }

    const payload: Record<string, unknown> = {
      client_updated_at: new Date().toISOString(),
    };
    if (patch.read_state !== undefined) payload.read_state = patch.read_state;
    if (patch.scroll_percent !== undefined) {
      payload.scroll_percent = Math.round(patch.scroll_percent * 10) / 10;
    }
    if (patch.playback_seconds !== undefined) {
      payload.playback_seconds = Math.max(0, Math.floor(patch.playback_seconds));
    }
    if (patch.is_bookmarked !== undefined) payload.is_bookmarked = patch.is_bookmarked;
    if (patch.is_dismissed !== undefined) payload.is_dismissed = patch.is_dismissed;

    if (this.dataPlane === "local_server") {
      if (patch.dismiss_reason !== undefined) payload.dismiss_reason = patch.dismiss_reason;
      if (patch.promote !== undefined) payload.promote = patch.promote;
      const res = await this.localRequest<{
        ok: boolean;
        applied?: boolean;
        item?: Record<string, unknown>;
        progress?: ReadingProgressData;
      }>("/items/" + encodeURIComponent(id) + "/progress", payload, "PATCH", options);
      return {
        applied: res.applied !== false,
        item: res.item ? normalizeFeedArticle(res.item) : undefined,
        progress: res.progress,
      };
    }

    const res = await this.cloudRequest<{
      ok: boolean;
      applied?: boolean;
      progress?: ReadingProgressData;
    }>("/v1/items/" + encodeURIComponent(id) + "/progress", payload, "PATCH", options);
    return {
      applied: res.applied !== false,
      progress: res.progress,
    };
  }

  async listNotes(itemId: string): Promise<ItemNoteItem[]> {
    if (this.dataPlane === "browser_local") {
      return this.workbench.listNotes(itemId);
    }
    if (this.dataPlane === "local_server") {
      const res = await this.localRequest<{ ok: boolean; notes: ItemNoteItem[] }>(
        "/items/" + encodeURIComponent(itemId) + "/notes",
        undefined,
        "GET",
      );
      return res.notes ?? [];
    }
    const res = await this.cloudRequest<{ ok: boolean; notes: ItemNoteItem[] }>(
      "/v1/items/" + encodeURIComponent(itemId) + "/notes",
      undefined,
      "GET",
    );
    return res.notes ?? [];
  }

  async createNote(
    itemId: string,
    input: { body_markdown: string; quote_excerpt?: string },
  ): Promise<ItemNoteItem> {
    const body = input.body_markdown.trim();
    const quote = (input.quote_excerpt ?? "").trim();
    if (!body) {
      throw new ApiError(400, "请输入观点内容");
    }
    if (this.dataPlane === "browser_local") {
      return this.workbench.createNote(itemId, {
        body_markdown: body,
        quote_excerpt: quote,
      });
    }
    if (this.dataPlane === "local_server") {
      const res = await this.localRequest<{ ok: boolean; note: ItemNoteItem }>(
        "/items/" + encodeURIComponent(itemId) + "/notes",
        { body_markdown: body, quote_excerpt: quote },
        "POST",
      );
      return res.note;
    }
    const res = await this.cloudRequest<{ ok: boolean; note: ItemNoteItem }>(
      "/v1/items/" + encodeURIComponent(itemId) + "/notes",
      { body_markdown: body, quote_excerpt: quote },
      "POST",
    );
    return res.note;
  }

  async updateNote(
    itemId: string,
    noteId: string,
    input: { body_markdown: string; quote_excerpt?: string },
  ): Promise<ItemNoteItem> {
    const body = input.body_markdown.trim();
    const quote = (input.quote_excerpt ?? "").trim();
    if (!body) {
      throw new ApiError(400, "请输入观点内容");
    }
    if (this.dataPlane === "browser_local") {
      return this.workbench.updateNote(itemId, noteId, {
        body_markdown: body,
        quote_excerpt: quote,
      });
    }
    if (this.dataPlane === "local_server") {
      const res = await this.localRequest<{ ok: boolean; note: ItemNoteItem }>(
        `/items/${encodeURIComponent(itemId)}/notes/${encodeURIComponent(noteId)}`,
        { body_markdown: body, quote_excerpt: quote },
        "PATCH",
      );
      return res.note;
    }
    const res = await this.cloudRequest<{ ok: boolean; note: ItemNoteItem }>(
      `/v1/items/${encodeURIComponent(itemId)}/notes/${encodeURIComponent(noteId)}`,
      { body_markdown: body, quote_excerpt: quote },
      "PATCH",
    );
    return res.note;
  }

  async deleteNote(itemId: string, noteId: string): Promise<void> {
    if (this.dataPlane === "browser_local") {
      await this.workbench.deleteNote(itemId, noteId);
      return;
    }
    if (this.dataPlane === "local_server") {
      await this.localRequest(
        `/items/${encodeURIComponent(itemId)}/notes/${encodeURIComponent(noteId)}`,
        undefined,
        "DELETE",
      );
      return;
    }
    await this.cloudRequest(
      `/v1/items/${encodeURIComponent(itemId)}/notes/${encodeURIComponent(noteId)}`,
      undefined,
      "DELETE",
    );
  }

  async getPreferences(): Promise<PreferencesSnapshot> {
    if (this.dataPlane === "browser_local") {
      return this.workbench.getPreferences();
    }
    const [prefRes, propRes] =
      this.dataPlane === "cloud"
        ? await Promise.all([
            this.cloudRequest<{
              ok: boolean;
              current: PreferenceProfileRecord;
              history?: PreferenceProfileRecord[];
            }>("/v1/preferences?history=1", undefined, "GET"),
            this.cloudRequest<{
              ok: boolean;
              proposals: PreferenceProposalItem[];
            }>("/v1/preferences/proposals", undefined, "GET"),
          ])
        : await Promise.all([
            this.localRequest<{
              ok: boolean;
              current: PreferenceProfileRecord;
              history?: PreferenceProfileRecord[];
            }>("/preferences?history=1", undefined, "GET"),
            this.localRequest<{
              ok: boolean;
              proposals: PreferenceProposalItem[];
            }>("/preferences/proposals", undefined, "GET"),
          ]);
    return {
      supported: true,
      current: prefRes.current ?? {
        version: 0,
        profile: { ...EMPTY_PREFERENCE_PROFILE },
        updated_at: "",
      },
      history: prefRes.history ?? [],
      proposals: propRes.proposals ?? [],
    };
  }

  async savePreferences(
    profile: PreferenceProfileData,
  ): Promise<PreferenceProfileRecord> {
    if (this.dataPlane === "browser_local") {
      return this.workbench.savePreferences(profile);
    }
    if (this.dataPlane === "local_server") {
      const res = await this.localRequest<{
        ok: boolean;
        current: PreferenceProfileRecord;
      }>("/preferences", profile, "PUT");
      return res.current;
    }
    const res = await this.cloudRequest<{
      ok: boolean;
      current: PreferenceProfileRecord;
    }>("/v1/preferences", profile, "PUT");
    return res.current;
  }

  async resolveProposal(
    proposalId: string,
    payload: {
      action: "accept" | "edit" | "reject";
      editedProfile?: PreferenceProfileData;
    },
  ): Promise<{
    proposal: PreferenceProposalItem;
    profile: PreferenceProfileRecord;
  }> {
    if (this.dataPlane === "browser_local") {
      return this.workbench.resolveProposal(proposalId, payload);
    }
    if (this.dataPlane === "local_server") {
      const res = await this.localRequest<{
        ok: boolean;
        proposal: PreferenceProposalItem;
        profile: PreferenceProfileRecord;
      }>(
        `/preferences/proposals/${encodeURIComponent(proposalId)}/resolve`,
        payload,
        "POST",
      );
      return { proposal: res.proposal, profile: res.profile };
    }
    const res = await this.cloudRequest<{
      ok: boolean;
      proposal: PreferenceProposalItem;
      profile: PreferenceProfileRecord;
    }>(
      `/v1/preferences/proposals/${encodeURIComponent(proposalId)}/resolve`,
      payload,
      "POST",
    );
    return { proposal: res.proposal, profile: res.profile };
  }
}
