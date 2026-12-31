import { XMLParser, XMLValidator } from "fast-xml-parser";
import { canonicalizeUrl, rawItem } from "../../collectors/normalize.js";
import { request } from "../../collectors/runtime.js";
import { htmlToMarkdown } from "../../ingest/extract.js";
import { CollectorError, type MediaMeta } from "../../types.js";
import {
  detectSourceLang,
  loadSkillManifest,
  parseDurationSeconds,
  type ChannelSkill,
  type SkillContext,
  type SkillHealth,
  type SkillIngestResult,
} from "../contract.js";
import { scanPodcastRssFeed } from "./scan.js";

type Row = Record<string, any>;

const list = (v: any): any[] =>
  v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];
const textOf = (v: any): string => String(v?.["#text"] ?? v ?? "").trim();

const AUDIO_URL_RE = /\.(?:mp3|m4a|aac|ogg|opus|wav)(?:[?#]|$)/i;
const PODCAST_HOSTS = new Set([
  "feed.xyzfm.space",
  "rss.art19.com",
  "feeds.transistor.fm",
  "feeds.megaphone.fm",
  "feeds.simplecast.com",
  "feeds.buzzsprout.com",
  "feeds.fireside.fm",
  "feeds.acast.com",
  "feeds.libsyn.com",
  "feeds.captivate.fm",
  "feeds.soundcloud.com",
]);

export const podcastRssManifest = loadSkillManifest(
  import.meta.url,
  "podcast-rss",
);

export function matchPodcastRssUrl(input: string): boolean {
  try {
    const u = new URL(input);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (PODCAST_HOSTS.has(host) || host.startsWith("feeds.")) return true;
    if (host === "anchor.fm" && path.includes("/rss")) return true;
    if (
      /\.(?:rss|xml)$/i.test(path) ||
      /\/(?:rss|podcast\/rss|podcast\/feed|feed\/podcast|feed\.xml|rss\.xml|atom\.xml)\/?$/i.test(
        path,
      )
    ) {
      return true;
    }
    if (
      u.searchParams.get("format")?.toLowerCase() === "rss" ||
      u.searchParams.get("feed")?.toLowerCase() === "podcast"
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizePodcastRssUrl(input: string): string {
  return canonicalizeUrl(input);
}

export function extractPodcastEntryMedia(
  entry: Row,
  feedUrl: string,
  channelMeta: { title?: string; coverUrl?: string } = {},
): {
  imageUrls: string[];
  mediaMeta: MediaMeta;
  hasAudio: boolean;
} {
  const enclosures = [
    ...list(entry.enclosure),
    ...list(entry["media:content"]),
  ].filter((e): e is Row => Boolean(e && typeof e === "object"));

  const imageUrls: string[] = [];
  let audioUrl: string | undefined;
  let audioType: string | undefined;

  for (const enc of enclosures) {
    const rawUrl = String(enc["@_url"] ?? "").trim();
    const type = String(enc["@_type"] ?? "").trim();
    if (!rawUrl) continue;
    let resolvedUrl: string;
    try {
      resolvedUrl = new URL(rawUrl, feedUrl).href;
    } catch {
      continue;
    }
    if (type.toLowerCase().startsWith("image/")) {
      if (!imageUrls.includes(resolvedUrl)) imageUrls.push(resolvedUrl);
      continue;
    }
    if (
      !audioUrl &&
      (type.toLowerCase().startsWith("audio/") || AUDIO_URL_RE.test(resolvedUrl))
    ) {
      audioUrl = resolvedUrl;
      audioType = type || undefined;
    }
  }

  const rawTranscripts = list(entry["podcast:transcript"]).filter(
    (t): t is Row => Boolean(t && typeof t === "object"),
  );
  const transcripts: Array<{ url: string; type?: string; language?: string }> =
    [];
  for (const tr of rawTranscripts) {
    const rawUrl = String(tr["@_url"] ?? "").trim();
    if (!rawUrl) continue;
    try {
      transcripts.push({
        url: new URL(rawUrl, feedUrl).href,
        type: tr["@_type"] ? String(tr["@_type"]).trim() : undefined,
        language: tr["@_language"] ? String(tr["@_language"]).trim() : undefined,
      });
    } catch {
      continue;
    }
  }

  const transcriptRank = (type?: string) => {
    const t = (type ?? "").toLowerCase();
    if (t.includes("json")) return 1;
    if (t.includes("vtt")) return 2;
    if (t.includes("srt") || t.includes("subrip")) return 3;
    if (t.includes("text")) return 4;
    return 5;
  };
  const preferredTranscript = [...transcripts].sort(
    (a, b) => transcriptRank(a.type) - transcriptRank(b.type),
  )[0];

  const itunesImage =
    entry["itunes:image"]?.["@_href"] ??
    entry["media:thumbnail"]?.["@_url"] ??
    channelMeta.coverUrl;
  let coverUrl: string | undefined = imageUrls[0];
  if (!coverUrl && typeof itunesImage === "string" && itunesImage.trim()) {
    try {
      coverUrl = new URL(itunesImage.trim(), feedUrl).href;
    } catch {
      coverUrl = undefined;
    }
  }

  const durationText = textOf(entry["itunes:duration"]) || undefined;
  const durationSeconds = parseDurationSeconds(entry["itunes:duration"]);
  const episodeId = textOf(entry.guid ?? entry.id) || undefined;

  const mediaMeta: MediaMeta = {
    ...(audioUrl ? { audioUrl } : {}),
    ...(audioType ? { audioType } : {}),
    ...(preferredTranscript
      ? {
          transcriptUrl: preferredTranscript.url,
          transcriptType: preferredTranscript.type,
        }
      : {}),
    ...(transcripts.length ? { transcripts } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(durationText ? { durationText } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(channelMeta.title ? { podcastTitle: channelMeta.title } : {}),
    ...(episodeId ? { episodeId } : {}),
    needsTranscription: Boolean(audioUrl) && !preferredTranscript,
  };

  return { imageUrls, mediaMeta, hasAudio: Boolean(audioUrl) };
}

export function parsePodcastRssXml(
  xml: string,
  feedUrl: string,
  options: { episodeGuid?: string } = {},
): SkillIngestResult {
  if (XMLValidator.validate(xml) !== true) {
    throw new CollectorError("schema_broken", "无效的播客 RSS/Atom XML");
  }
  const data = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    processEntities: true,
  }).parse(xml);

  const channel = data.rss?.channel;
  const feed = data.feed;
  if (!channel && !feed) {
    throw new CollectorError("schema_broken", "响应不包含有效的 RSS 或 Atom 频道");
  }
  const entries = list(channel?.item ?? feed?.entry);
  if (!entries.length) {
    throw new CollectorError("schema_broken", "播客 RSS 中未找到任何单集条目");
  }

  const podcastTitle = textOf(channel?.title ?? feed?.title) || undefined;
  const channelCover =
    channel?.["itunes:image"]?.["@_href"] ??
    channel?.image?.url ??
    undefined;

  let matched: Row | undefined;
  if (options.episodeGuid) {
    const wanted = options.episodeGuid.trim();
    matched = entries.find(
      (e: Row) =>
        textOf(e.guid ?? e.id) === wanted ||
        textOf(e.link) === wanted ||
        textOf(e.title) === wanted,
    );
  }
  const target: Row =
    matched ??
    entries.find((e: Row) => extractPodcastEntryMedia(e, feedUrl).hasAudio) ??
    entries[0];

  const { imageUrls, mediaMeta } = extractPodcastEntryMedia(target, feedUrl, {
    title: podcastTitle,
    coverUrl: typeof channelCover === "string" ? channelCover : undefined,
  });

  let link = target.link;
  if (typeof link !== "string") {
    link = list(link).find(
      (l: Row) => !l["@_rel"] || l["@_rel"] === "alternate",
    )?.["@_href"];
  }
  if (!textOf(link)) {
    const guid = textOf(target.guid);
    if (/^https?:\/\//i.test(guid)) link = guid;
  }
  const canonicalUrl = textOf(link)
    ? new URL(textOf(link), feedUrl).href
    : mediaMeta.audioUrl ?? feedUrl;

  const title = textOf(target.title) || podcastTitle || canonicalUrl;
  const author =
    textOf(
      target["dc:creator"] ??
        target.author?.name ??
        target.author ??
        target["itunes:author"] ??
        channel?.["itunes:author"],
    ) ||
    podcastTitle ||
    null;
  const bodyMarkdown = htmlToMarkdown(
    textOf(
      target["content:encoded"] ||
        target.content ||
        target.description ||
        target.summary ||
        target["itunes:summary"],
    ),
    feedUrl,
  );
  const summary = htmlToMarkdown(
    textOf(target.description ?? target.summary ?? target["itunes:subtitle"]),
    feedUrl,
  );
  const sourceLang = detectSourceLang(`${title}\n${bodyMarkdown}`);

  const item = rawItem({
    canonical_url: canonicalUrl,
    external_id: textOf(target.guid ?? target.id) || null,
    title,
    author,
    published_at:
      textOf(target.pubDate ?? target.published ?? target.updated) || null,
    body_markdown: bodyMarkdown || title,
    summary_one_liner: summary.slice(0, 140),
    media_urls: imageUrls,
    engagement:
      target["itunes:duration"] != null
        ? { duration: target["itunes:duration"] }
        : {},
    source_lang: sourceLang,
    media_type: "podcast",
    media_meta: mediaMeta,
  });

  return {
    skillId: "podcast_rss",
    channel: "podcast",
    fetchMode: "api",
    actualFetchMethod: "rss",
    item,
    mediaType: "podcast",
    mediaMeta,
  };
}

export async function ingestPodcastRssUrl(
  url: string,
  ctx: SkillContext,
): Promise<SkillIngestResult> {
  const parsed = new URL(url);
  const episodeGuid =
    parsed.searchParams.get("episode") ??
    (parsed.hash.startsWith("#episode=")
      ? decodeURIComponent(parsed.hash.slice("#episode=".length))
      : undefined) ??
    undefined;
  const res = await request(ctx.runtime, url, { signal: ctx.signal });
  if (/^audio\//i.test(res.headers.get("content-type") ?? "")) {
    await res.body?.cancel();
    throw new CollectorError(
      "schema_broken",
      "请提供节目 RSS 订阅地址，不能直接传入音频流链接",
    );
  }
  const xml = await res.text();
  return parsePodcastRssXml(xml, url, { episodeGuid });
}

export const podcastRssSkill: ChannelSkill = {
  manifest: podcastRssManifest,
  matchUrl: matchPodcastRssUrl,
  normalizeUrl: normalizePodcastRssUrl,
  ingestUrl: ingestPodcastRssUrl,
  scanFeed: scanPodcastRssFeed,
  async healthCheck(): Promise<SkillHealth> {
    return {
      ok: true,
      skillId: "podcast_rss",
      status: "ready",
      message: "内置播客 RSS/Atom 解析器就绪（支持 audio enclosure 与 podcast:transcript）",
    };
  },
};
