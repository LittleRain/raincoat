import { parseHTML } from "linkedom";
import { rawItem } from "../../collectors/normalize.js";
import { parseJson, request } from "../../collectors/runtime.js";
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
import { scanXiaoyuzhouFeed } from "./scan.js";

type Row = Record<string, any>;

const XYZ_EPISODE_PATH = /^\/episode\/([^/?#]+)(?:\/|$)/i;
const XYZ_PODCAST_PATH = /^\/podcast\/([^/?#]+)(?:\/|$)/i;

export const xiaoyuzhouManifest = loadSkillManifest(
  import.meta.url,
  "xiaoyuzhou",
);

export function matchXiaoyuzhouUrl(input: string): boolean {
  try {
    const u = new URL(input);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (host !== "xiaoyuzhoufm.com" && !host.endsWith(".xiaoyuzhoufm.com")) {
      return false;
    }
    return XYZ_EPISODE_PATH.test(u.pathname) || XYZ_PODCAST_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

export function normalizeXiaoyuzhouUrl(input: string): string {
  const u = new URL(input);
  const ep = u.pathname.match(XYZ_EPISODE_PATH);
  if (ep) {
    return `https://www.xiaoyuzhoufm.com/episode/${encodeURIComponent(decodeURIComponent(ep[1]))}`;
  }
  const pod = u.pathname.match(XYZ_PODCAST_PATH);
  if (pod) {
    return `https://www.xiaoyuzhoufm.com/podcast/${encodeURIComponent(decodeURIComponent(pod[1]))}`;
  }
  return input;
}

export function extractXiaoyuzhouAudioUrl(ep: Row): string | undefined {
  const candidates = [
    ep?.enclosure?.url,
    ep?.media?.source?.url,
    ep?.media?.url,
    ep?.audioUrl,
    ep?.audio_url,
    ep?.mediaUrl,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && /^https?:\/\//i.test(c.trim())) {
      return c.trim();
    }
  }
  return undefined;
}

export function extractXiaoyuzhouCoverUrl(
  ep: Row,
  podcast?: Row,
): string | undefined {
  const candidates = [
    ep?.image?.largePicUrl,
    ep?.image?.picUrl,
    ep?.image?.middlePicUrl,
    ep?.podcast?.image?.largePicUrl,
    ep?.podcast?.image?.picUrl,
    podcast?.image?.largePicUrl,
    podcast?.image?.picUrl,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && /^https?:\/\//i.test(c.trim())) {
      return c.trim();
    }
  }
  return undefined;
}

export function parseXiaoyuzhouHtml(
  html: string,
  sourceUrl: string,
): SkillIngestResult {
  const nextText = parseHTML(html).document.querySelector(
    "#__NEXT_DATA__",
  )?.textContent;
  if (!nextText?.trim()) {
    throw new CollectorError("schema_broken", "未在小宇宙页面找到 __NEXT_DATA__ 数据");
  }
  const nextData = parseJson(nextText) as Row;
  const pageProps = nextData?.props?.pageProps ?? {};
  const podcast = pageProps.podcast ?? pageProps.episode?.podcast;
  const episodes =
    podcast?.episodes ?? podcast?.episodeList ?? podcast?.latestEpisodes;
  const ep: Row | undefined =
    pageProps.episode ??
    (Array.isArray(episodes) && episodes.length ? episodes[0] : undefined);

  if (!ep || (!ep.eid && !ep.title)) {
    throw new CollectorError("schema_broken", "未从小宇宙页面解析到有效单集信息");
  }

  const eid = String(
    ep.eid ??
      new URL(sourceUrl).pathname.match(XYZ_EPISODE_PATH)?.[1] ??
      "",
  ).trim();
  const canonicalUrl = eid
    ? `https://www.xiaoyuzhoufm.com/episode/${encodeURIComponent(eid)}`
    : normalizeXiaoyuzhouUrl(sourceUrl);
  const title = String(ep.title ?? "").trim() || canonicalUrl;
  const podcastTitle =
    String(ep.podcast?.title ?? podcast?.title ?? "").trim() || undefined;
  const author =
    typeof (ep.podcast?.author ?? podcast?.author) === "string"
      ? String(ep.podcast?.author ?? podcast?.author).trim() || podcastTitle || null
      : String(
          ep.podcast?.author?.name ??
            podcast?.author?.name ??
            podcastTitle ??
            "",
        ).trim() || null;

  const shownotesHtml = ep.shownotes || ep.description || ep.brief || "";
  const bodyMarkdown = htmlToMarkdown(shownotesHtml, canonicalUrl) || title;
  const audioUrl = extractXiaoyuzhouAudioUrl(ep);
  const coverUrl = extractXiaoyuzhouCoverUrl(ep, podcast);
  const durationSeconds = parseDurationSeconds(ep.duration);

  const mediaMeta: MediaMeta = {
    ...(audioUrl ? { audioUrl } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(podcastTitle ? { podcastTitle } : {}),
    ...(eid ? { episodeId: eid } : {}),
    needsTranscription: Boolean(audioUrl),
  };

  const sourceLang = detectSourceLang(`${title}\n${bodyMarkdown}`);
  const item = rawItem({
    canonical_url: canonicalUrl,
    external_id: eid || null,
    title,
    author,
    published_at: ep.pubDate ?? ep.publishedAt ?? ep.publishTime ?? null,
    body_markdown: bodyMarkdown,
    summary_one_liner: bodyMarkdown.replace(/\s+/g, " ").slice(0, 140),
    media_urls: coverUrl ? [coverUrl] : [],
    engagement: {
      ...(ep.duration !== undefined ? { duration: ep.duration } : {}),
      ...(ep.playCount !== undefined ? { playCount: ep.playCount } : {}),
      ...(ep.commentCount !== undefined ? { commentCount: ep.commentCount } : {}),
    },
    source_lang: sourceLang,
    media_type: "podcast",
    media_meta: mediaMeta,
  });

  return {
    skillId: "xiaoyuzhou",
    channel: "xiaoyuzhou",
    fetchMode: "api",
    actualFetchMethod: "api",
    item,
    mediaType: "podcast",
    mediaMeta,
  };
}

export async function ingestXiaoyuzhouUrl(
  url: string,
  ctx: SkillContext,
): Promise<SkillIngestResult> {
  const res = await request(ctx.runtime, url, { signal: ctx.signal });
  const html = await res.text();
  return parseXiaoyuzhouHtml(html, url);
}

export const xiaoyuzhouSkill: ChannelSkill = {
  manifest: xiaoyuzhouManifest,
  matchUrl: matchXiaoyuzhouUrl,
  normalizeUrl: normalizeXiaoyuzhouUrl,
  ingestUrl: ingestXiaoyuzhouUrl,
  scanFeed: scanXiaoyuzhouFeed,
  async healthCheck(): Promise<SkillHealth> {
    return {
      ok: true,
      skillId: "xiaoyuzhou",
      status: "ready",
      message: "内置小宇宙单集与节目 __NEXT_DATA__ 解析器就绪",
    };
  },
};
