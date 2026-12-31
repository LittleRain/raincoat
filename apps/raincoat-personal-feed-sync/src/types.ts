export const INGEST_STATUSES = [
  "queued",
  "processing",
  "ready",
  "needs_local_action",
  "failed",
] as const;
export type IngestStatus = (typeof INGEST_STATUSES)[number];

export const READ_STATES = ["unread", "reading", "read"] as const;
export type ReadState = (typeof READ_STATES)[number];

export const MEDIA_TYPES = ["article", "podcast", "video"] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

export const FAILURE_CODES = [
  "auth_expired",
  "rate_limited",
  "schema_broken",
  "upstream_error",
  "media_missing",
  "unsupported",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const TOKEN_SCOPES = ["client", "runner", "shortcut"] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const DEVICE_TYPES = ["web", "mac_companion", "ios_shortcut"] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];

export type WechatOAuthMode = "qrconnect" | "oauth2";

export const PRIORITY_CHANNELS = [
  "xhs",
  "wechat",
  "x_twitter",
  "podcast_rss",
  "xiaoyuzhou",
] as const;

export const KNOWN_CHANNELS = [
  ...PRIORITY_CHANNELS,
  "web_list",
  "rss",
  "reddit",
  "v2ex",
  "hacker_news",
  "manual",
] as const;
export type ChannelId = (typeof KNOWN_CHANNELS)[number];

export const PROPOSAL_STATUSES = [
  "pending",
  "accepted",
  "rejected",
  "edited",
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const USER_ROLES = ["member", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const SCORE_TIERS = ["featured", "candidate", "filtered"] as const;
export type ScoreTier = (typeof SCORE_TIERS)[number];

export interface User {
  id: string;
  handle: string;
  username: string;
  display_name: string;
  password_hash: string | null;
  wechat_openid: string | null;
  wechat_unionid: string | null;
  avatar_url: string;
  invite_code_used: string | null;
  role: UserRole;
  status: "active" | "disabled";
  created_at: string;
}

export interface PublicUser {
  id: string;
  username: string;
  handle: string;
  displayName: string;
  display_name: string;
  avatarUrl: string;
  wechatBound: boolean;
  role: UserRole;
  status: "active" | "disabled";
  created_at: string;
}

export interface SessionDevice {
  id: string;
  user_id: string;
  device_type: DeviceType;
  device_name: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

export interface IssuedSession extends SessionDevice {
  raw_credential: string;
}

export interface OAuthStateRecord {
  state: string;
  provider: string;
  mode: WechatOAuthMode;
  return_to: string;
  bind_user_id: string | null;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

export interface WechatProfile {
  openid: string;
  unionid?: string;
  nickname?: string;
  headimgurl?: string;
}

export interface Invite {
  code: string;
  created_by: string;
  note: string;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface ApiTokenMetadata {
  id: string;
  user_id: string;
  token_prefix: string;
  scope: TokenScope;
  label: string;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface IssuedToken extends ApiTokenMetadata {
  raw_token: string;
}

export interface RunnerHeartbeat {
  runner_id: string;
  user_id: string;
  device_name: string;
  app_version: string;
  capabilities: string[];
  status: string;
  last_seen_at: string;
  updated_at: string;
}

export interface RunnerStatusSummary {
  runnerOnline: boolean;
  lastSeenAt: string | null;
  thresholdSeconds: number;
  runners: Array<RunnerHeartbeat & { online: boolean }>;
}

export interface IngestQueueTask {
  queueId: string;
  itemId: string;
  userId: string;
  rawShareText: string;
  extractedUrl: string | null;
  detectedChannel: string;
  topicId: string;
  status: IngestStatus;
  failureCode: FailureCode | null;
  failureMessage: string | null;
  retryCount: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TranslationParagraph {
  idx: number;
  orig: string;
  trans: string;
}

export interface ItemTranslation {
  item_id: string;
  target_lang: string;
  summary_zh: string;
  glossary: unknown[];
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

export interface ItemTranscript {
  item_id: string;
  source_type: string;
  language: string;
  duration_sec: number | null;
  segments: TranscriptSegment[];
  guide: Record<string, unknown>;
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

export interface ReadingProgress {
  item_id: string;
  read_state: ReadState;
  scroll_percent: number;
  playback_seconds: number;
  client_updated_at: string;
  updated_at: string;
}

export interface ItemView {
  id: string;
  external_id: string | null;
  topic_id: string;
  channel: string;
  canonical_url: string | null;
  extracted_url: string | null;
  raw_share_text: string;
  title: string;
  author: string | null;
  published_at: string | null;
  body_markdown: string;
  summary_one_liner: string;
  key_points: string[];
  media_type: MediaType;
  media_urls: string[];
  media_meta: Record<string, unknown>;
  source_lang: string;
  score: number | null;
  score_tier: ScoreTier | null;
  score_reason: string;
  guide: Record<string, unknown> | null;
  ingest_status: IngestStatus;
  failure_code: FailureCode | null;
  failure_message: string | null;
  is_bookmarked: boolean;
  is_dismissed: boolean;
  sync_version: number;
  read_state: ReadState;
  scroll_percent: number;
  playback_seconds: number;
  note_count: number;
  has_translation: boolean;
  has_transcript: boolean;
  created_at: string;
  updated_at: string;
}

export interface ItemDetailView extends ItemView {
  translation: ItemTranslation | null;
  transcript: ItemTranscript | null;
  notes: ItemNote[];
  progress: ReadingProgress;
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

export interface PreferenceProposal {
  id: string;
  base_version: number;
  proposed: PreferenceProfileData;
  diff_summary: string;
  evidence: unknown[];
  status: ProposalStatus;
  resolved_profile_version: number | null;
  created_at: string;
  resolved_at: string | null;
}

export function isIngestStatus(v: unknown): v is IngestStatus {
  return typeof v === "string" && (INGEST_STATUSES as readonly string[]).includes(v);
}

export function isReadState(v: unknown): v is ReadState {
  return typeof v === "string" && (READ_STATES as readonly string[]).includes(v);
}

export function isMediaType(v: unknown): v is MediaType {
  return typeof v === "string" && (MEDIA_TYPES as readonly string[]).includes(v);
}

export function isFailureCode(v: unknown): v is FailureCode {
  return typeof v === "string" && (FAILURE_CODES as readonly string[]).includes(v);
}

export function isTokenScope(v: unknown): v is TokenScope {
  return typeof v === "string" && (TOKEN_SCOPES as readonly string[]).includes(v);
}

export function isDeviceType(v: unknown): v is DeviceType {
  return typeof v === "string" && (DEVICE_TYPES as readonly string[]).includes(v);
}

export function isScoreTier(v: unknown): v is ScoreTier {
  return typeof v === "string" && (SCORE_TIERS as readonly string[]).includes(v);
}
