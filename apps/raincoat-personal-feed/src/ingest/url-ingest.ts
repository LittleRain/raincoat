import type {
  Channel,
  FailureCode,
  FetchMode,
  Item,
  MediaMeta,
  MediaType,
  RawItem,
  SkillId,
} from "../types.js";
import { FeedDB } from "../db/index.js";
import {
  canonicalizeUrl,
  extractFirstHttpUrl,
} from "../collectors/normalize.js";
import { defaultRuntime, type Runtime } from "../collectors/runtime.js";
import { fetchArticle } from "./extract.js";
import type { LocalAgentClient } from "../learn/index.js";
import { scoreItem } from "../scoring/index.js";
import {
  classifySkillError,
  detectSourceLang,
  type ChannelSkill,
} from "../skills/contract.js";
import {
  defaultSkillRegistry,
  type SkillRegistry,
} from "../skills/registry.js";

const SPEC_A_FAILURE_CODES = new Set<FailureCode>([
  "auth_expired",
  "rate_limited",
  "schema_broken",
  "upstream_error",
  "media_missing",
  "unsupported",
]);

export interface IngestUrlInput {
  /** URL or full social share text containing at least one HTTP(S) URL. */
  url: string;
  /** Optional raw share text (defaults to input.url). */
  rawShareText?: string;
  topicId?: string;
  note?: string;
  /**
   * Spec A failure fallback: when true (default), preserve raw_share_text and
   * normalized link card with ingest_status='needs_local_action' on
   * auth_expired / rate_limited / schema_broken / upstream_error instead of throwing.
   */
  preserveOnFailure?: boolean;
  /** Optional failure code filter when preserving failures (defaults to all 4 Spec A codes). */
  preserveFailureCodes?: ReadonlyArray<FailureCode>;
  registry?: SkillRegistry;
  agent?: LocalAgentClient;
}

export interface IngestUrlResult {
  status: "ok" | "needs_local_action";
  duplicate: boolean;
  item: Item;
  extractedUrl: string;
  skillId: SkillId | null;
  failureCode?: FailureCode;
  failureMessage?: string;
}

function defaultFetchModeForSkill(skill?: ChannelSkill): FetchMode {
  if (!skill) return "api";
  if (skill.manifest.id === "xhs") return "browser";
  if (skill.manifest.id === "x_twitter") return "skill";
  return "api";
}

function deriveFallbackTitle(
  rawShareText: string,
  canonicalUrl: string,
  skill?: ChannelSkill,
): string {
  const withoutUrl = rawShareText
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[，。！？、：；,.!?;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (withoutUrl.length >= 4) {
    return withoutUrl.slice(0, 80);
  }
  if (skill) {
    return `${skill.manifest.name}待处理链接`;
  }
  try {
    return new URL(canonicalUrl).hostname;
  } catch {
    return canonicalUrl;
  }
}

async function fetchViaSkillOrArticle(
  requestHref: string,
  rawShareText: string,
  skill: ChannelSkill | undefined,
  runtime: Runtime,
): Promise<{
  raw: RawItem;
  channel: Channel;
  fetchMode: FetchMode;
  mediaType: MediaType;
  mediaMeta: MediaMeta;
  sourceLang: string;
}> {
  if (skill) {
    const result = await skill.ingestUrl(requestHref, {
      runtime,
      rawShareText,
    });
    return {
      raw: result.item,
      channel: result.channel,
      fetchMode: result.fetchMode,
      mediaType: result.mediaType,
      mediaMeta: result.mediaMeta,
      sourceLang:
        result.item.source_lang ??
        detectSourceLang(`${result.item.title}\n${result.item.body_markdown}`),
    };
  }
  const raw = await fetchArticle(requestHref, runtime, {
    wechatBrowser: false,
  });
  const sourceLang =
    raw.source_lang ?? detectSourceLang(`${raw.title}\n${raw.body_markdown}`);
  const mediaType: MediaType = raw.media_type ?? "article";
  const mediaMeta: MediaMeta = raw.media_meta ?? {};
  return {
    raw: {
      ...raw,
      source_lang: sourceLang,
      media_type: mediaType,
      media_meta: mediaMeta,
    },
    channel: "web_list",
    fetchMode: "api",
    mediaType,
    mediaMeta,
    sourceLang,
  };
}

export async function ingestUrl(
  input: IngestUrlInput,
  db?: FeedDB,
  runtime: Runtime = defaultRuntime,
): Promise<IngestUrlResult> {
  if (!db) {
    const connection = new FeedDB();
    try {
      return await ingestUrl(input, connection, runtime);
    } finally {
      connection.close();
    }
  }
  const extracted = extractFirstHttpUrl(input.url);
  if (!extracted) throw new Error("未找到有效的 http 或 https 链接");
  const rawShareText = (input.rawShareText ?? input.url).trim();
  const requestUrl = new URL(extracted);
  requestUrl.username = "";
  requestUrl.password = "";
  requestUrl.hash = "";

  const registry = input.registry ?? defaultSkillRegistry;
  const skill = registry.matchUrl(requestUrl.href);
  const canonicalUrl = canonicalizeUrl(
    skill?.normalizeUrl
      ? skill.normalizeUrl(requestUrl.href)
      : requestUrl.href,
  );

  const existing = db.byUrl(canonicalUrl);
  const topic = db.topic(input.topicId || existing?.topic_id || "manual");
  if (!topic) throw new Error("Unknown topicId");

  if (existing && existing.ingest_status === "ready") {
    db.sql
      .prepare(
        "UPDATE items SET is_manual_ingest=1,is_read=0,read_state='unread',score_tier='featured',is_dismissed=0,dismiss_reason=NULL,topic_id=?,raw_share_text=CASE WHEN raw_share_text='' THEN ? ELSE raw_share_text END,updated_at=? WHERE id=?",
      )
      .run(topic.id, rawShareText, new Date().toISOString(), existing.id);
    if (input.note)
      db.addFeedback(topic.id, existing.id, "positive", "手动收录", input.note);
    return {
      status: "ok",
      duplicate: true,
      item: db.item(existing.id)!,
      extractedUrl: requestUrl.href,
      skillId: skill?.manifest.id ?? null,
    };
  }

  try {
    const fetched = await fetchViaSkillOrArticle(
      requestUrl.href,
      rawShareText,
      skill,
      runtime,
    );
    const score = await scoreItem(
      { ...fetched.raw, is_manual_ingest: 1 },
      topic,
      db.recentFeedback(topic.id),
      {
        fetch: runtime.fetch,
        db,
        ...(input.agent ? { agent: input.agent } : {}),
      },
    );
    const finalCanonicalUrl = canonicalizeUrl(fetched.raw.canonical_url);

    if (existing) {
      const updated = db.markItemIngestSuccess(existing.id, fetched.raw, {
        channel: fetched.channel,
        fetch_mode: fetched.fetchMode,
        source_label: existing.source_label || "手动收录",
        score,
        raw_share_text: rawShareText || existing.raw_share_text,
        media_type: fetched.mediaType,
        media_meta: fetched.mediaMeta,
        source_lang: fetched.sourceLang,
        canonical_url: finalCanonicalUrl,
      });
      if (input.note)
        db.addFeedback(topic.id, updated.id, "positive", "手动收录", input.note);
      return {
        status: "ok",
        duplicate: false,
        item: updated,
        extractedUrl: requestUrl.href,
        skillId: skill?.manifest.id ?? null,
      };
    }

    // A concurrent ingestion may already have stored this URL (or resolved short URL) while we fetched/scored.
    const raced = db.byUrl(finalCanonicalUrl) ?? db.byUrl(canonicalUrl);
    if (raced && raced.ingest_status === "ready") {
      db.sql
        .prepare(
          "UPDATE items SET is_manual_ingest=1,is_read=0,read_state='unread',score_tier='featured',is_dismissed=0,dismiss_reason=NULL,topic_id=?,updated_at=? WHERE id=?",
        )
        .run(topic.id, new Date().toISOString(), raced.id);
      if (input.note)
        db.addFeedback(topic.id, raced.id, "positive", "手动收录", input.note);
      return {
        status: "ok",
        duplicate: true,
        item: db.item(raced.id)!,
        extractedUrl: requestUrl.href,
        skillId: skill?.manifest.id ?? null,
      };
    }
    if (raced) {
      const updated = db.markItemIngestSuccess(raced.id, fetched.raw, {
        channel: fetched.channel,
        fetch_mode: fetched.fetchMode,
        source_label: raced.source_label || "手动收录",
        score,
        raw_share_text: rawShareText || raced.raw_share_text,
        media_type: fetched.mediaType,
        media_meta: fetched.mediaMeta,
        source_lang: fetched.sourceLang,
        canonical_url: finalCanonicalUrl,
      });
      if (input.note)
        db.addFeedback(topic.id, updated.id, "positive", "手动收录", input.note);
      return {
        status: "ok",
        duplicate: false,
        item: updated,
        extractedUrl: requestUrl.href,
        skillId: skill?.manifest.id ?? null,
      };
    }

    const item = db.insertItem(
      fetched.raw,
      {
        topic_id: topic.id,
        channel: fetched.channel,
        fetch_mode: fetched.fetchMode,
        source_label: "手动收录",
        is_manual_ingest: 1,
        ingest_status: "ready",
        raw_share_text: rawShareText,
        source_lang: fetched.sourceLang,
        media_type: fetched.mediaType,
        media_meta: fetched.mediaMeta,
        read_state: "unread",
      },
      score,
    );
    if (input.note)
      db.addFeedback(topic.id, item.id, "positive", "手动收录", input.note);
    return {
      status: "ok",
      duplicate: false,
      item,
      extractedUrl: requestUrl.href,
      skillId: skill?.manifest.id ?? null,
    };
  } catch (error) {
    const preserve = input.preserveOnFailure ?? true;
    const { failureCode, failureMessage } = classifySkillError(error, skill);
    const allowedCodes = input.preserveFailureCodes
      ? new Set(input.preserveFailureCodes)
      : SPEC_A_FAILURE_CODES;

    if (!preserve || !allowedCodes.has(failureCode)) {
      throw error;
    }

    const fallbackTitle = deriveFallbackTitle(rawShareText, canonicalUrl, skill);
    const saved = db.upsertPendingOrFailedIngest({
      canonical_url: canonicalUrl,
      raw_share_text: rawShareText,
      topic_id: topic.id,
      channel: skill?.manifest.channel ?? "web_list",
      fetch_mode: defaultFetchModeForSkill(skill),
      source_label: "手动收录",
      title: fallbackTitle,
      ingest_status: "needs_local_action",
      failure_code: failureCode,
      failure_message: failureMessage,
      media_type: skill?.manifest.capabilities.mediaTypes[0] ?? "article",
    });
    if (input.note)
      db.addFeedback(topic.id, saved.item.id, "positive", "手动收录", input.note);
    return {
      status: "needs_local_action",
      duplicate: !saved.created,
      item: saved.item,
      extractedUrl: requestUrl.href,
      skillId: skill?.manifest.id ?? null,
      failureCode,
      failureMessage,
    };
  }
}

export async function retryIngest(
  itemId: string,
  db?: FeedDB,
  runtime: Runtime = defaultRuntime,
  options: { url?: string; registry?: SkillRegistry; agent?: LocalAgentClient } = {},
): Promise<IngestUrlResult> {
  if (!db) {
    const connection = new FeedDB();
    try {
      return await retryIngest(itemId, connection, runtime, options);
    } finally {
      connection.close();
    }
  }
  const existing = db.item(itemId);
  if (!existing) throw new Error("Unknown item id");

  const candidateText =
    options.url?.trim() || existing.raw_share_text || existing.canonical_url;
  const extracted =
    extractFirstHttpUrl(candidateText) ??
    extractFirstHttpUrl(existing.canonical_url);
  if (!extracted) {
    throw new Error("条目缺少可重试的有效 http 或 https 链接");
  }
  const requestUrl = new URL(extracted);
  requestUrl.username = "";
  requestUrl.password = "";
  requestUrl.hash = "";

  const registry = options.registry ?? defaultSkillRegistry;
  const skill = registry.matchUrl(requestUrl.href);
  const topic = db.topic(existing.topic_id) ?? db.topic("manual")!;

  db.retryItemIngest(itemId, {
    raw_share_text: options.url?.trim()
      ? options.url.trim()
      : existing.raw_share_text,
  });

  try {
    const fetched = await fetchViaSkillOrArticle(
      requestUrl.href,
      existing.raw_share_text || candidateText,
      skill,
      runtime,
    );
    const score = await scoreItem(
      { ...fetched.raw, is_manual_ingest: existing.is_manual_ingest },
      topic,
      db.recentFeedback(topic.id),
      {
        fetch: runtime.fetch,
        db,
        ...(options.agent ? { agent: options.agent } : {}),
      },
    );
    const finalCanonicalUrl = canonicalizeUrl(fetched.raw.canonical_url);
    const updated = db.markItemIngestSuccess(itemId, fetched.raw, {
      channel: fetched.channel,
      fetch_mode: fetched.fetchMode,
      source_label: existing.source_label || "手动收录",
      score,
      raw_share_text: existing.raw_share_text || candidateText,
      media_type: fetched.mediaType,
      media_meta: fetched.mediaMeta,
      source_lang: fetched.sourceLang,
      canonical_url: finalCanonicalUrl,
    });
    return {
      status: "ok",
      duplicate: false,
      item: updated,
      extractedUrl: requestUrl.href,
      skillId: skill?.manifest.id ?? null,
    };
  } catch (error) {
    const { failureCode, failureMessage } = classifySkillError(error, skill);
    const failed = db.upsertPendingOrFailedIngest({
      canonical_url: existing.canonical_url,
      raw_share_text: existing.raw_share_text || candidateText,
      topic_id: topic.id,
      channel: skill?.manifest.channel ?? existing.channel,
      fetch_mode: defaultFetchModeForSkill(skill),
      source_label: existing.source_label || "手动收录",
      title: existing.title,
      ingest_status: "needs_local_action",
      failure_code: failureCode,
      failure_message: failureMessage,
      media_type:
        skill?.manifest.capabilities.mediaTypes[0] ?? existing.media_type,
    });
    return {
      status: "needs_local_action",
      duplicate: false,
      item: failed.item,
      extractedUrl: requestUrl.href,
      skillId: skill?.manifest.id ?? null,
      failureCode,
      failureMessage,
    };
  }
}
