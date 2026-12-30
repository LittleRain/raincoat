export const channels = [
  "rss",
  "podcast",
  "xiaoyuzhou",
  "hacker_news",
  "v2ex",
  "reddit",
  "twitter",
  "xiaohongshu",
  "wechat",
  "web_list",
] as const;
export type Channel = (typeof channels)[number];
export const skillIds = [
  "xhs",
  "wechat",
  "x_twitter",
  "podcast_rss",
  "xiaoyuzhou",
] as const;
export type SkillId = (typeof skillIds)[number];
export const ingestStatuses = [
  "queued",
  "processing",
  "ready",
  "needs_local_action",
  "failed",
] as const;
export type IngestStatus = (typeof ingestStatuses)[number];
export const readStates = ["unread", "reading", "read"] as const;
export type ReadState = (typeof readStates)[number];
export const mediaTypes = ["article", "podcast", "video"] as const;
export type MediaType = (typeof mediaTypes)[number];
export const failureCodes = [
  "auth_expired",
  "rate_limited",
  "schema_broken",
  "upstream_error",
  "media_missing",
  "unsupported",
] as const;
export type FailureCode = (typeof failureCodes)[number];
export type FetchMethod = "rss" | "api" | "cli" | "ego" | "cdp";
export type FetchMode = "api" | "browser" | "skill";
export type RunStatus =
  "ok" | "auth_expired" | "rate_limited" | "schema_broken" | "upstream_error";
export type Tier = "featured" | "candidate" | "filtered";
export interface MediaMeta {
  audioUrl?: string;
  audioType?: string;
  videoUrl?: string;
  videoStreamUrls?: string[];
  transcriptUrl?: string;
  transcriptType?: string;
  transcripts?: Array<{ url: string; type?: string; language?: string }>;
  durationSeconds?: number;
  durationText?: string;
  coverUrl?: string;
  tags?: string[];
  noteType?: "normal" | "video";
  hasAudioTrack?: boolean;
  needsTranscription?: boolean;
  podcastTitle?: string;
  episodeId?: string;
  quotedTweet?: {
    id?: string;
    url?: string;
    author?: string;
    screenName?: string;
    text?: string;
  };
  threadLength?: number;
  [key: string]: unknown;
}
export interface Topic {
  id: string;
  name: string;
  intent_description: string;
  kind: "long_term" | "short_term";
  is_system: number;
  created_at: string;
  updated_at: string;
}
export interface JobSpec {
  id?: string;
  name: string;
  topic_id: string;
  channel: Channel;
  fetch_mode: FetchMode;
  target_type: "source_pool" | "topic_search";
  config: Record<string, unknown>;
  schedule_mode?: "interval" | "daily";
  schedule_times?: string[];
  schedule_minutes?: number;
  enabled?: boolean;
}
export interface FetchJob extends JobSpec {
  id: string;
  schedule_minutes: number;
  enabled: boolean;
  watermark_at: string | null;
  etag: string | null;
  last_modified: string | null;
  created_at: string;
  updated_at: string;
}
export interface RawItem {
  canonical_url: string;
  external_id: string | null;
  title: string;
  author: string | null;
  published_at: string | null;
  body_markdown: string;
  summary_one_liner: string;
  human_anchor: string;
  media_urls: string[];
  engagement: Record<string, unknown>;
  source_lang?: string;
  media_type?: MediaType;
  media_meta?: MediaMeta;
  /** Local-only metadata (e.g. XHS xsec_token). Never persisted to canonical_url or cloud sync. */
  local_meta?: Record<string, unknown>;
}
export interface Score {
  score: number;
  score_reason: string;
  score_tier: Tier;
  scoring_mode: "llm" | "heuristic";
  scored_at: string;
  summary_one_liner: string;
  key_points_json: string;
  human_anchor: string;
}
export interface Item extends Omit<
  Score,
  "score" | "score_reason" | "score_tier" | "scoring_mode" | "scored_at"
> {
  score: number | null;
  score_reason: string | null;
  score_tier: Tier | null;
  scoring_mode: "llm" | "heuristic" | null;
  scored_at: string | null;
  id: string;
  canonical_url: string;
  external_id: string | null;
  source_job_id: string | null;
  topic_id: string;
  channel: Channel;
  fetch_mode: FetchMode;
  source_label: string;
  is_manual_ingest: number;
  title: string;
  author: string | null;
  published_at: string | null;
  body_markdown: string;
  media_urls_json: string;
  engagement_json: string;
  ingest_status: IngestStatus;
  raw_share_text: string;
  failure_code: FailureCode | null;
  failure_message: string | null;
  source_lang: string;
  media_type: MediaType;
  media_meta_json: string;
  read_state: ReadState;
  scroll_percent: number;
  playback_seconds: number;
  is_read: number;
  is_bookmarked: number;
  is_dismissed: number;
  dismiss_reason: string | null;
  created_at: string;
  updated_at: string;
}
export interface ItemTranslation {
  item_id: string;
  target_lang: string;
  glossary_json: string;
  summary_zh: string;
  paragraphs_json: string;
  status: "pending" | "processing" | "ready" | "failed";
  updated_at: string;
}
export interface ItemTranscript {
  item_id: string;
  source_type: "official" | "local_crisp_asr" | "local_whisper_cpp" | "cloud_asr";
  language: string;
  duration_sec: number;
  segments_json: string;
  guide_json: string;
  updated_at: string;
}
export interface ItemNote {
  id: string;
  item_id: string;
  quote_excerpt: string;
  body_markdown: string;
  created_at: string;
  updated_at: string;
}
export interface PreferenceProfile {
  version: number;
  profile_json: string;
  updated_at: string;
}
export interface PreferenceProposal {
  id: string;
  base_version: number;
  proposed_json: string;
  diff_summary: string;
  evidence_json: string;
  status: "pending" | "accepted" | "rejected" | "edited";
  created_at: string;
  resolved_at: string | null;
}
export interface Feedback {
  signal: "positive" | "negative";
  reason_tag: string;
  note: string;
  title?: string;
}
export interface ScanResult {
  actualFetchMethod?: FetchMethod;
  items: RawItem[];
  notModified?: boolean;
  etag?: string | null;
  lastModified?: string | null;
}
export interface CollectorAdapter {
  scan(job: JobSpec & Partial<FetchJob>): Promise<ScanResult>;
}
export interface Stats {
  scanned: number;
  deduped: number;
  ingested: number;
  featured: number;
  detailFetched: number;
  skippedByWatermark: number;
}
export class CollectorError extends Error {
  public readonly failureCode: FailureCode;
  constructor(
    public status: Exclude<RunStatus, "ok">,
    message: string,
    failureCode?: FailureCode,
  ) {
    super(message);
    this.name = "CollectorError";
    this.failureCode = failureCode ?? status;
  }
}
