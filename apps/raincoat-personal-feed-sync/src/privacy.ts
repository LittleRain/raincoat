export interface PrivacyViolation {
  path: string;
  reason: string;
}

const FORBIDDEN_KEY_PATTERN =
  /^(?:cookies?|set[-_]?cookie|xsec[-_]?token|x[-_]?s[-_]?common|authorization|auth[-_]?header|auth[-_]?token|bearer|api[-_]?key|cli[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|password|passwd|private[-_]?key|credentials?|browser[-_]?profile|raw[-_]?html|debug[-_]?html|session[-_]?id|dsh[-_]?credentials?|cookie[-_]?jar)$/i;

const FORBIDDEN_KEY_SUBSTRING =
  /(?:xsec[-_]?token|set[-_]?cookie|browser[-_]?profile|private[-_]?key|client[-_]?secret|raw[-_]?html|debug[-_]?html)/i;

const SENSITIVE_VALUE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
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
    pattern: /(?:^|[;\s])(?:web_session|JSESSIONID|PHPSESSID|auth_token|ct0)\s*=\s*[^\s;]{6,}/i,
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
    pattern: /\b(?:PFEED_LLM_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY)\s*=/,
    reason: "contains forbidden environment secret",
  },
  {
    pattern: /~\/\.dsh\/credentials/i,
    reason: "references local ~/.dsh credentials",
  },
];

export function scanForPrivacyViolations(
  value: unknown,
  path = "$",
  maxDepth = 12,
): PrivacyViolation[] {
  const violations: PrivacyViolation[] = [];

  const visit = (node: unknown, currentPath: string, depth: number) => {
    if (depth > maxDepth || node === null || node === undefined) return;
    if (typeof node === "string") {
      for (const rule of SENSITIVE_VALUE_PATTERNS) {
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
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = `${currentPath}.${key}`;
        if (FORBIDDEN_KEY_PATTERN.test(key) || FORBIDDEN_KEY_SUBSTRING.test(key)) {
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

export const RUNNER_RESULT_TOP_KEYS = new Set([
  "queueId",
  "itemId",
  "runnerId",
  "leaseToken",
  "status",
  "extendLeaseSeconds",
  "failureCode",
  "failureMessage",
  "failure_code",
  "failure_message",
  "item",
  "translation",
  "transcript",
]);

export const RUNNER_ITEM_KEYS = new Set([
  "title",
  "author",
  "publishedAt",
  "published_at",
  "canonicalUrl",
  "canonical_url",
  "channel",
  "bodyMarkdown",
  "body_markdown",
  "summaryOneLiner",
  "summary_one_liner",
  "keyPoints",
  "key_points",
  "mediaType",
  "media_type",
  "mediaUrls",
  "media_urls",
  "mediaMeta",
  "media_meta",
  "sourceLang",
  "source_lang",
  "score",
  "scoreTier",
  "score_tier",
  "scoreReason",
  "score_reason",
  "guide",
]);

export const RUNNER_MEDIA_META_KEYS = new Set([
  "durationSec",
  "duration_sec",
  "audioUrl",
  "audio_url",
  "videoUrl",
  "video_url",
  "coverUrl",
  "cover_url",
  "episodeTitle",
  "episode_title",
  "podcastTitle",
  "podcast_title",
  "hasTranscript",
  "has_transcript",
  "mimeType",
  "mime_type",
  "width",
  "height",
  "tags",
]);

export const RUNNER_TRANSLATION_KEYS = new Set([
  "targetLang",
  "target_lang",
  "summaryZh",
  "summary_zh",
  "glossary",
  "paragraphs",
  "status",
]);

export const RUNNER_TRANSCRIPT_KEYS = new Set([
  "sourceType",
  "source_type",
  "language",
  "durationSec",
  "duration_sec",
  "segments",
  "guide",
]);

export function checkAllowlistKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
): PrivacyViolation[] {
  const violations: PrivacyViolation[] = [];
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      violations.push({
        path: `${path}.${key}`,
        reason: `field "${key}" is not in the explicit sync allowlist`,
      });
    }
  }
  return violations;
}

export function validateRunnerResultPayloadSecurity(
  payload: Record<string, unknown>,
): PrivacyViolation[] {
  const violations: PrivacyViolation[] = [];
  // Always scan for sensitive keys/values first so security violations are explicitly flagged.
  violations.push(...scanForPrivacyViolations(payload));
  violations.push(...checkAllowlistKeys(payload, RUNNER_RESULT_TOP_KEYS, "$"));

  if (payload.item && typeof payload.item === "object" && !Array.isArray(payload.item)) {
    const itemObj = payload.item as Record<string, unknown>;
    violations.push(...checkAllowlistKeys(itemObj, RUNNER_ITEM_KEYS, "$.item"));
    const mediaMeta = itemObj.mediaMeta ?? itemObj.media_meta;
    if (mediaMeta && typeof mediaMeta === "object" && !Array.isArray(mediaMeta)) {
      violations.push(
        ...checkAllowlistKeys(
          mediaMeta as Record<string, unknown>,
          RUNNER_MEDIA_META_KEYS,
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
      ...checkAllowlistKeys(
        payload.translation as Record<string, unknown>,
        RUNNER_TRANSLATION_KEYS,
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
      ...checkAllowlistKeys(
        payload.transcript as Record<string, unknown>,
        RUNNER_TRANSCRIPT_KEYS,
        "$.transcript",
      ),
    );
  }

  return violations;
}
