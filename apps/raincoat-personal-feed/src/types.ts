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
export type FetchMethod = "rss" | "api" | "cli" | "ego" | "cdp";
export type FetchMode = "api" | "browser" | "skill";
export type RunStatus =
  "ok" | "auth_expired" | "rate_limited" | "schema_broken" | "upstream_error";
export type Tier = "featured" | "candidate" | "filtered";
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
  is_read: number;
  is_bookmarked: number;
  is_dismissed: number;
  dismiss_reason: string | null;
  created_at: string;
  updated_at: string;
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
  constructor(
    public status: Exclude<RunStatus, "ok">,
    message: string,
  ) {
    super(message);
    this.name = "CollectorError";
  }
}
