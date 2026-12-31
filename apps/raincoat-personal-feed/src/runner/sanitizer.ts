import type {
  FailureCode,
  Item,
  ItemTranscript,
  ItemTranslation,
  MediaMeta,
  MediaType,
  SkillId,
  Tier,
} from "../types.js";
import type {
  CloudItemPayload,
  CloudMediaMeta,
  CloudTranscriptPayload,
  CloudTranslationPayload,
  RunnerFailureResultPayload,
  RunnerProcessingResultPayload,
  RunnerReadyResultPayload,
  RunnerResultPayload,
} from "./sync-client.js";

export interface CloudPrivacyViolation {
  path: string;
  reason: string;
}

export const CLOUD_RESULT_TOP_KEYS = new Set([
  "queueId",
  "itemId",
  "runnerId",
  "leaseToken",
  "status",
  "extendLeaseSeconds",
  "failureCode",
  "failureMessage",
  "item",
  "translation",
  "transcript",
]);

export const CLOUD_ITEM_KEYS = new Set([
  "title",
  "author",
  "publishedAt",
  "canonicalUrl",
  "channel",
  "bodyMarkdown",
  "summaryOneLiner",
  "keyPoints",
  "mediaType",
  "mediaUrls",
  "mediaMeta",
  "sourceLang",
  "score",
  "scoreTier",
  "scoreReason",
  "guide",
]);

export const CLOUD_MEDIA_META_KEYS = new Set([
  "durationSec",
  "audioUrl",
  "videoUrl",
  "coverUrl",
  "episodeTitle",
  "podcastTitle",
  "hasTranscript",
  "mimeType",
  "width",
  "height",
  "tags",
]);

export const CLOUD_TRANSLATION_KEYS = new Set([
  "targetLang",
  "summaryZh",
  "glossary",
  "paragraphs",
  "status",
]);

export const CLOUD_TRANSCRIPT_KEYS = new Set([
  "sourceType",
  "language",
  "durationSec",
  "segments",
  "guide",
]);

const SENSITIVE_QUERY_KEYS =
  /^(?:xsec_token|xsec_source|access_token|refresh_token|auth_token|authorization|cookie|cookies|api_key|apikey|secret|client_secret|password|passwd|session_id|sid|pass_ticket|ct0)$/i;

const TRACKING_QUERY_KEYS =
  /^(?:utm_|spm$|fbclid$|gclid$|ref$|ref_src$|mc_cid$|mc_eid$|from$|isappinstalled$|share_token$|xhsshare$|appuid$|apptime$|share_id$)/i;

const FORBIDDEN_KEY_PATTERN =
  /^(?:local[-_]?meta|cookies?|set[-_]?cookie|xsec[-_]?token|x[-_]?s[-_]?common|authorization|auth[-_]?header|auth[-_]?token|bearer|api[-_]?key|cli[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|password|passwd|private[-_]?key|credentials?|browser[-_]?profile|raw[-_]?html|debug[-_]?html|session[-_]?id|dsh[-_]?credentials?|cookie[-_]?jar|headers?)$/i;

const FORBIDDEN_KEY_SUBSTRING =
  /(?:local[-_]?meta|xsec[-_]?token|set[-_]?cookie|browser[-_]?profile|private[-_]?key|client[-_]?secret|raw[-_]?html|debug[-_]?html|dsh[-_]?credentials)/i;

const SENSITIVE_VALUE_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\bxsec_token\b/i,
    reason: "contains forbidden xsec_token credential",
  },
  {
    pattern: /\b(?:set-)?cookie\s*:\s*\S+/i,
    reason: "contains forbidden Cookie header",
  },
  {
    pattern: /\b(?:cookie|cookies)\s*=\s*[^\s;]{4,}/i,
    reason: "contains forbidden cookie assignment",
  },
  {
    pattern:
      /(?:^|[;\s])(?:web_session|JSESSIONID|PHPSESSID|auth_token|ct0)\s*=\s*[^\s;]{6,}/i,
    reason: "contains forbidden session cookie token",
  },
  {
    pattern: /\bauthorization\s*:\s*(?:bearer|basic|token)\s+\S+/i,
    reason: "contains forbidden Authorization header",
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/,
    reason: "contains forbidden Bearer credential",
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/,
    reason: "contains forbidden sk- API key",
  },
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    reason: "contains forbidden private key material",
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
    reason: "contains forbidden GitHub token",
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/,
    reason: "contains forbidden Google API key",
  },
  {
    pattern:
      /\b(?:PFEED_LLM_API_KEY|PFEED_ACCESS_TOKEN|PFEED_RUNNER_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY)\s*=/,
    reason: "contains forbidden environment secret",
  },
  {
    pattern: /~\/\.dsh\/credentials/i,
    reason: "references local ~/.dsh credentials",
  },
  {
    pattern: /<!doctype\s+html\b|<html\b[^>]*>[\s\S]*<body\b/i,
    reason: "contains raw HTML document",
  },
];

export function scanCloudPayloadViolations(
  value: unknown,
  path = "$",
  maxDepth = 12,
): CloudPrivacyViolation[] {
  const violations: CloudPrivacyViolation[] = [];

  const visit = (node: unknown, currentPath: string, depth: number) => {
    if (depth > maxDepth || node === null || node === undefined) return;
    if (typeof node === "string") {
      for (const rule of SENSITIVE_VALUE_RULES) {
        if (rule.pattern.test(node)) {
          violations.push({ path: currentPath, reason: rule.reason });
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], `${currentPath}[${i}]`, depth + 1);
      }
      return;
    }
    if (typeof node === "object") {
      for (const [key, child] of Object.entries(
        node as Record<string, unknown>,
      )) {
        const nextPath = `${currentPath}.${key}`;
        if (
          FORBIDDEN_KEY_PATTERN.test(key) ||
          FORBIDDEN_KEY_SUBSTRING.test(key)
        ) {
          violations.push({
            path: nextPath,
            reason: `contains forbidden sensitive field "${key}"`,
          });
        }
        visit(child, nextPath, depth + 1);
      }
    }
  };

  visit(value, path, 0);
  return violations;
}

function checkAllowlist(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
): CloudPrivacyViolation[] {
  const violations: CloudPrivacyViolation[] = [];
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      violations.push({
        path: `${path}.${key}`,
        reason: `field "${key}" is not in the cloud sync allowlist`,
      });
    }
  }
  return violations;
}

export function validateCloudResultPayload(
  payload: Record<string, unknown>,
): CloudPrivacyViolation[] {
  const violations: CloudPrivacyViolation[] = [];
  violations.push(...scanCloudPayloadViolations(payload));
  violations.push(...checkAllowlist(payload, CLOUD_RESULT_TOP_KEYS, "$"));

  if (
    payload.item &&
    typeof payload.item === "object" &&
    !Array.isArray(payload.item)
  ) {
    const item = payload.item as Record<string, unknown>;
    violations.push(...checkAllowlist(item, CLOUD_ITEM_KEYS, "$.item"));
    if (
      item.mediaMeta &&
      typeof item.mediaMeta === "object" &&
      !Array.isArray(item.mediaMeta)
    ) {
      violations.push(
        ...checkAllowlist(
          item.mediaMeta as Record<string, unknown>,
          CLOUD_MEDIA_META_KEYS,
          "$.item.mediaMeta",
        ),
      );
    }
  }

  if (
    payload.translation &&
    typeof payload.translation === "object" &&
    !Array.isArray(payload.translation)
  ) {
    violations.push(
      ...checkAllowlist(
        payload.translation as Record<string, unknown>,
        CLOUD_TRANSLATION_KEYS,
        "$.translation",
      ),
    );
  }

  if (
    payload.transcript &&
    typeof payload.transcript === "object" &&
    !Array.isArray(payload.transcript)
  ) {
    violations.push(
      ...checkAllowlist(
        payload.transcript as Record<string, unknown>,
        CLOUD_TRANSCRIPT_KEYS,
        "$.transcript",
      ),
    );
  }

  return violations;
}

export function assertSafeCloudPayload<T extends RunnerResultPayload>(
  payload: T,
): T {
  const violations = validateCloudResultPayload(
    payload as unknown as Record<string, unknown>,
  );
  if (violations.length > 0) {
    throw new Error(
      `Cloud payload blocked by privacy sanitizer: ${violations[0].path} (${violations[0].reason})`,
    );
  }
  return payload;
}

/**
 * Normalizes and strips sensitive / tracking parameters from any URL before cloud sync.
 */
export function sanitizeUrlForCloud(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!["http:", "https:"].includes(u.protocol)) return undefined;
  u.username = "";
  u.password = "";
  u.hash = "";

  const host = u.hostname.toLowerCase();
  if (
    host === "mp.weixin.qq.com" &&
    u.pathname === "/s" &&
    u.searchParams.has("__biz")
  ) {
    const kept = new URLSearchParams();
    for (const key of ["__biz", "mid", "idx", "sn"]) {
      const value = u.searchParams.get(key);
      if (value) kept.set(key, value);
    }
    u.search = kept.toString();
    return u.toString();
  }

  for (const [key, value] of [...u.searchParams.entries()]) {
    if (
      SENSITIVE_QUERY_KEYS.test(key) ||
      TRACKING_QUERY_KEYS.test(key) ||
      SENSITIVE_VALUE_RULES.some((rule) => rule.pattern.test(value))
    ) {
      u.searchParams.delete(key);
    }
  }
  u.searchParams.sort();
  return u.toString();
}

/**
 * Removes sensitive secrets, credentials, cookies, xsec_token and raw HTML wrappers from text.
 */
export function sanitizeTextForCloud(input: string): string {
  if (typeof input !== "string" || !input) return "";
  let text = input;

  // Strip raw HTML documents if accidentally leaked into text fields.
  if (/<!doctype\s+html\b|<html\b[^>]*>[\s\S]*<body\b/i.test(text)) {
    text = text
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Strip sensitive query parameters cleanly from inline URLs.
  text = text
    .replace(
      /([?&])(?:xsec_token|xsec_source|access_token|refresh_token|auth_token|authorization|cookie|cookies|api_key|apikey|secret|client_secret|password|passwd|session_id|sid|pass_ticket|ct0)=[^&\s"'<>#]*/gi,
      "$1",
    )
    .replace(/\?&+/g, "?")
    .replace(/&{2,}/g, "&")
    .replace(/[?&](?=\s|$|[，。！？)"'<>])/g, "");

  // Scrub private key blocks and credential patterns without leaving forbidden keywords behind.
  text = text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[redacted]",
    )
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, "[redacted]")
    .replace(/\b(?:set-)?cookie\s*:\s*[^\r\n]+/gi, "[redacted]")
    .replace(
      /\b(?:cookie|cookies|web_session|JSESSIONID|PHPSESSID|auth_token|ct0)\s*=\s*[^\s;,'"\r\n]+/gi,
      "[redacted]",
    )
    .replace(
      /\bauthorization\s*:\s*(?:bearer|basic|token)\s+\S+/gi,
      "[redacted]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted]")
    .replace(
      /\b(?:PFEED_LLM_API_KEY|PFEED_ACCESS_TOKEN|PFEED_RUNNER_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY)\s*=\s*\S*/g,
      "[redacted]",
    )
    .replace(/~\/\.dsh(?:\/[^\s"'<>]*)?/gi, "[redacted]")
    .replace(/\bxsec_token\b/gi, "[redacted]");

  return text;
}

export function mapChannelForSync(
  channel: string | undefined,
  skillId?: SkillId | null,
): string {
  if (skillId) return skillId;
  switch (channel) {
    case "xiaohongshu":
      return "xhs";
    case "twitter":
      return "x_twitter";
    case "podcast":
      return "podcast_rss";
    default:
      return channel?.trim() || "web_list";
  }
}

export function sanitizeMediaMetaForCloud(
  raw: MediaMeta | Record<string, unknown> | null | undefined,
): CloudMediaMeta {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: CloudMediaMeta = {};

  const durationRaw =
    src.durationSec ?? src.duration_sec ?? src.durationSeconds;
  if (
    typeof durationRaw === "number" &&
    Number.isFinite(durationRaw) &&
    durationRaw >= 0
  ) {
    out.durationSec = durationRaw;
  }

  const audioUrl = sanitizeUrlForCloud(
    typeof src.audioUrl === "string"
      ? src.audioUrl
      : typeof src.audio_url === "string"
        ? src.audio_url
        : undefined,
  );
  if (audioUrl) out.audioUrl = audioUrl;

  const videoUrl = sanitizeUrlForCloud(
    typeof src.videoUrl === "string"
      ? src.videoUrl
      : typeof src.video_url === "string"
        ? src.video_url
        : undefined,
  );
  if (videoUrl) out.videoUrl = videoUrl;

  const coverUrl = sanitizeUrlForCloud(
    typeof src.coverUrl === "string"
      ? src.coverUrl
      : typeof src.cover_url === "string"
        ? src.cover_url
        : undefined,
  );
  if (coverUrl) out.coverUrl = coverUrl;

  const episodeTitle =
    typeof src.episodeTitle === "string"
      ? src.episodeTitle
      : typeof src.episode_title === "string"
        ? src.episode_title
        : undefined;
  if (episodeTitle?.trim()) {
    out.episodeTitle = sanitizeTextForCloud(episodeTitle.trim());
  }

  const podcastTitle =
    typeof src.podcastTitle === "string"
      ? src.podcastTitle
      : typeof src.podcast_title === "string"
        ? src.podcast_title
        : undefined;
  if (podcastTitle?.trim()) {
    out.podcastTitle = sanitizeTextForCloud(podcastTitle.trim());
  }

  const hasTranscriptRaw = src.hasTranscript ?? src.has_transcript;
  if (typeof hasTranscriptRaw === "boolean") {
    out.hasTranscript = hasTranscriptRaw;
  } else if (
    (typeof src.transcriptUrl === "string" && src.transcriptUrl.trim().length > 0) ||
    (Array.isArray(src.transcripts) && src.transcripts.length > 0)
  ) {
    out.hasTranscript = true;
  }

  const mimeType =
    typeof src.mimeType === "string"
      ? src.mimeType
      : typeof src.mime_type === "string"
        ? src.mime_type
        : typeof src.audioType === "string"
          ? src.audioType
          : undefined;
  if (mimeType?.trim()) {
    out.mimeType = sanitizeTextForCloud(mimeType.trim());
  }

  if (typeof src.width === "number" && Number.isFinite(src.width) && src.width > 0) {
    out.width = src.width;
  }
  if (
    typeof src.height === "number" &&
    Number.isFinite(src.height) &&
    src.height > 0
  ) {
    out.height = src.height;
  }

  if (Array.isArray(src.tags)) {
    const cleanTags = src.tags
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((t) => sanitizeTextForCloud(t.trim()))
      .filter(Boolean);
    if (cleanTags.length > 0) {
      out.tags = cleanTags;
    }
  }

  return out;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeJsonDeep(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeTextForCloud(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeJsonDeep(entry, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY_PATTERN.test(key) || FORBIDDEN_KEY_SUBSTRING.test(key)) {
        continue;
      }
      out[key] = sanitizeJsonDeep(child, depth + 1);
    }
    return out;
  }
  return undefined;
}

function sanitizeTranslationForCloud(
  raw: ItemTranslation | CloudTranslationPayload | null | undefined,
): CloudTranslationPayload | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const src = raw as unknown as Record<string, unknown>;
  const targetLang =
    typeof src.targetLang === "string"
      ? src.targetLang
      : typeof src.target_lang === "string"
        ? src.target_lang
        : "zh-CN";
  const summaryZh =
    typeof src.summaryZh === "string"
      ? src.summaryZh
      : typeof src.summary_zh === "string"
        ? src.summary_zh
        : "";
  const glossaryRaw = Array.isArray(src.glossary)
    ? src.glossary
    : typeof src.glossary_json === "string"
      ? safeJsonParse<unknown[]>(src.glossary_json, [])
      : [];
  const paragraphsRaw = Array.isArray(src.paragraphs)
    ? src.paragraphs
    : typeof src.paragraphs_json === "string"
      ? safeJsonParse<Array<{ idx: number; orig: string; trans: string }>>(
          src.paragraphs_json,
          [],
        )
      : [];
  const status = typeof src.status === "string" ? src.status : "ready";

  return {
    targetLang: sanitizeTextForCloud(targetLang),
    summaryZh: sanitizeTextForCloud(summaryZh),
    glossary: sanitizeJsonDeep(glossaryRaw) as unknown[],
    paragraphs: paragraphsRaw
      .filter(
        (p): p is { idx: number; orig: string; trans: string } =>
          Boolean(p) && typeof p === "object",
      )
      .map((p, i) => ({
        idx: typeof p.idx === "number" ? p.idx : i,
        orig: sanitizeTextForCloud(String(p.orig ?? "")),
        trans: sanitizeTextForCloud(String(p.trans ?? "")),
      })),
    status: sanitizeTextForCloud(status),
  };
}

function sanitizeTranscriptForCloud(
  raw: ItemTranscript | CloudTranscriptPayload | null | undefined,
): CloudTranscriptPayload | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const src = raw as unknown as Record<string, unknown>;
  const sourceType =
    typeof src.sourceType === "string"
      ? src.sourceType
      : typeof src.source_type === "string"
        ? src.source_type
        : "local_crisp_asr";
  const language =
    typeof src.language === "string" ? src.language : "unknown";
  const durationRaw = src.durationSec ?? src.duration_sec;
  const durationSec =
    typeof durationRaw === "number" &&
    Number.isFinite(durationRaw) &&
    durationRaw >= 0
      ? durationRaw
      : undefined;
  const segmentsRaw = Array.isArray(src.segments)
    ? src.segments
    : typeof src.segments_json === "string"
      ? safeJsonParse<
          Array<{ start_sec: number; end_sec: number; text: string; speaker?: string }>
        >(src.segments_json, [])
      : [];
  const guideRaw =
    src.guide && typeof src.guide === "object" && !Array.isArray(src.guide)
      ? (src.guide as Record<string, unknown>)
      : typeof src.guide_json === "string"
        ? safeJsonParse<Record<string, unknown>>(src.guide_json, {})
        : {};

  const out: CloudTranscriptPayload = {
    sourceType: sanitizeTextForCloud(sourceType),
    language: sanitizeTextForCloud(language),
    segments: segmentsRaw
      .filter((s) => Boolean(s) && typeof s === "object")
      .map((s) => ({
        start_sec: typeof s.start_sec === "number" ? s.start_sec : 0,
        end_sec: typeof s.end_sec === "number" ? s.end_sec : 0,
        text: sanitizeTextForCloud(String(s.text ?? "")),
        ...(typeof s.speaker === "string" && s.speaker.trim()
          ? { speaker: sanitizeTextForCloud(s.speaker.trim()) }
          : {}),
      })),
    guide: sanitizeJsonDeep(guideRaw) as Record<string, unknown>,
  };
  if (durationSec !== undefined) out.durationSec = durationSec;
  return out;
}

export function serializeProcessingResultForCloud(input: {
  queueId: string;
  itemId?: string;
  runnerId: string;
  leaseToken?: string | null;
  extendLeaseSeconds?: number;
}): RunnerProcessingResultPayload {
  const payload: RunnerProcessingResultPayload = {
    queueId: input.queueId,
    runnerId: input.runnerId,
    status: "processing",
  };
  if (input.itemId) payload.itemId = input.itemId;
  if (input.leaseToken) payload.leaseToken = input.leaseToken;
  if (
    typeof input.extendLeaseSeconds === "number" &&
    Number.isFinite(input.extendLeaseSeconds) &&
    input.extendLeaseSeconds >= 10
  ) {
    payload.extendLeaseSeconds = Math.floor(input.extendLeaseSeconds);
  }
  return assertSafeCloudPayload(payload);
}

export function serializeReadyResultForCloud(input: {
  queueId: string;
  itemId?: string;
  runnerId: string;
  leaseToken?: string | null;
  item: Item;
  skillId?: SkillId | null;
  translation?: ItemTranslation | CloudTranslationPayload | null;
  transcript?: ItemTranscript | CloudTranscriptPayload | null;
  guide?: Record<string, unknown> | null;
}): RunnerReadyResultPayload {
  const { item } = input;
  const keyPoints = safeJsonParse<unknown[]>(item.key_points_json, [])
    .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    .map((k) => sanitizeTextForCloud(k.trim()))
    .filter(Boolean);

  const mediaUrls = safeJsonParse<unknown[]>(item.media_urls_json, [])
    .filter((u): u is string => typeof u === "string")
    .map((u) => sanitizeUrlForCloud(u))
    .filter((u): u is string => Boolean(u));

  const parsedMediaMeta = safeJsonParse<MediaMeta>(item.media_meta_json, {});
  const mediaMeta = sanitizeMediaMetaForCloud(parsedMediaMeta);

  const cloudItem: CloudItemPayload = {
    title: sanitizeTextForCloud(item.title),
    channel: mapChannelForSync(item.channel, input.skillId),
    bodyMarkdown: sanitizeTextForCloud(item.body_markdown),
    summaryOneLiner: sanitizeTextForCloud(item.summary_one_liner),
    keyPoints,
    mediaType: item.media_type as MediaType,
    mediaUrls,
    mediaMeta,
    sourceLang: sanitizeTextForCloud(item.source_lang || "unknown"),
  };

  const canonicalUrl = sanitizeUrlForCloud(item.canonical_url);
  if (canonicalUrl) cloudItem.canonicalUrl = canonicalUrl;
  if (item.author && item.author.trim()) {
    cloudItem.author = sanitizeTextForCloud(item.author.trim());
  }
  if (item.published_at && item.published_at.trim()) {
    cloudItem.publishedAt = sanitizeTextForCloud(item.published_at.trim());
  }
  if (
    typeof item.score === "number" &&
    Number.isFinite(item.score) &&
    item.score >= 0 &&
    item.score <= 100
  ) {
    cloudItem.score = item.score;
  }
  if (item.score_tier) {
    cloudItem.scoreTier = item.score_tier as Tier;
  }
  if (item.score_reason && item.score_reason.trim()) {
    cloudItem.scoreReason = sanitizeTextForCloud(item.score_reason.trim());
  }
  if (input.guide && typeof input.guide === "object" && !Array.isArray(input.guide)) {
    cloudItem.guide = sanitizeJsonDeep(input.guide) as Record<string, unknown>;
  }

  const payload: RunnerReadyResultPayload = {
    queueId: input.queueId,
    runnerId: input.runnerId,
    status: "ready",
    item: cloudItem,
  };
  if (input.itemId) payload.itemId = input.itemId;
  if (input.leaseToken) payload.leaseToken = input.leaseToken;

  const translation = sanitizeTranslationForCloud(input.translation);
  if (translation) payload.translation = translation;

  const transcript = sanitizeTranscriptForCloud(input.transcript);
  if (transcript) {
    payload.transcript = transcript;
    if (payload.item.mediaMeta) {
      payload.item.mediaMeta.hasTranscript = true;
    }
  }

  return assertSafeCloudPayload(payload);
}

export function serializeFailureResultForCloud(input: {
  queueId: string;
  itemId?: string;
  runnerId: string;
  leaseToken?: string | null;
  status: "needs_local_action" | "failed";
  failureCode: FailureCode;
  failureMessage: string;
  title?: string;
  channel?: string;
  skillId?: SkillId | null;
}): RunnerFailureResultPayload {
  const safeMessage =
    sanitizeTextForCloud(input.failureMessage).trim().slice(0, 1000) ||
    (input.status === "needs_local_action"
      ? "需本机处理（登录态失效或受限）"
      : "处理失败");

  const payload: RunnerFailureResultPayload = {
    queueId: input.queueId,
    runnerId: input.runnerId,
    status: input.status,
    failureCode: input.failureCode,
    failureMessage: safeMessage,
  };
  if (input.itemId) payload.itemId = input.itemId;
  if (input.leaseToken) payload.leaseToken = input.leaseToken;

  const itemPatch: Pick<CloudItemPayload, "title" | "channel"> = {};
  if (input.title && input.title.trim()) {
    itemPatch.title = sanitizeTextForCloud(input.title.trim());
  }
  if (input.channel || input.skillId) {
    itemPatch.channel = mapChannelForSync(input.channel, input.skillId);
  }
  if (Object.keys(itemPatch).length > 0) {
    payload.item = itemPatch;
  }

  return assertSafeCloudPayload(payload);
}
