import { isoDate, rawItem } from "../../collectors/normalize.js";
import { parseJson, type Runtime } from "../../collectors/runtime.js";
import { CollectorError, type MediaMeta, type MediaType } from "../../types.js";
import {
  detectSourceLang,
  loadSkillManifest,
  type ChannelSkill,
  type SkillContext,
  type SkillHealth,
  type SkillIngestResult,
} from "../contract.js";
import { scanTwitterFeed } from "./scan.js";

const TWITTER_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
]);

const STATUS_PATH = /^\/(?:i\/web|([^/]+))\/status(?:es)?\/(\d+)(?:\/|$)/i;
const ARTICLE_PATH = /^\/(?:i\/articles?|([^/]+)\/articles?)\/([^/?#]+)(?:\/|$)/i;

export const twitterManifest = loadSkillManifest(import.meta.url, "x-twitter");

export function parseTwitterUrl(input: string): {
  kind: "tweet" | "article";
  id: string;
  screenName?: string;
} | null {
  try {
    const u = new URL(input);
    if (!["http:", "https:"].includes(u.protocol)) return false as never;
    if (!TWITTER_HOSTS.has(u.hostname.toLowerCase())) return null;
    const statusMatch = u.pathname.match(STATUS_PATH);
    if (statusMatch) {
      const user = statusMatch[1];
      return {
        kind: "tweet",
        id: statusMatch[2],
        screenName: user && user.toLowerCase() !== "i" ? user : undefined,
      };
    }
    const articleMatch = u.pathname.match(ARTICLE_PATH);
    if (articleMatch) {
      return {
        kind: "article",
        id: articleMatch[2],
        screenName: articleMatch[1] || undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function matchTwitterUrl(input: string): boolean {
  return parseTwitterUrl(input) !== null;
}

export function normalizeTwitterUrl(input: string): string {
  const parsed = parseTwitterUrl(input);
  if (!parsed) return input;
  if (parsed.kind === "tweet") {
    return `https://x.com/${parsed.screenName ?? "i"}/status/${parsed.id}`;
  }
  return parsed.screenName
    ? `https://x.com/${parsed.screenName}/articles/${parsed.id}`
    : `https://x.com/i/article/${parsed.id}`;
}

type RawTweet = Record<string, any>;

function authorHandle(tweet: RawTweet): string {
  return String(
    tweet.author?.screenName ??
      tweet.author?.screen_name ??
      tweet.author?.username ??
      tweet.user?.screen_name ??
      tweet.user?.screenName ??
      tweet.screen_name ??
      tweet.username ??
      "",
  )
    .replace(/^@/, "")
    .trim();
}

function authorName(tweet: RawTweet): string | null {
  const name = String(
    tweet.author?.name ?? tweet.user?.name ?? authorHandle(tweet) ?? "",
  ).trim();
  return name || null;
}

function tweetIdOf(tweet: RawTweet): string {
  return String(tweet.id ?? tweet.id_str ?? tweet.tweetId ?? "").trim();
}

function tweetTextOf(tweet: RawTweet): string {
  return String(
    tweet.full_text ?? tweet.fullText ?? tweet.text ?? tweet.noteText ?? "",
  ).trim();
}

function tweetDateOf(tweet: RawTweet): string | null {
  return isoDate(
    tweet.createdAtISO ??
      tweet.created_at ??
      tweet.createdAt ??
      tweet.published_at ??
      null,
  );
}

function extractTweetMedia(tweet: RawTweet): {
  images: string[];
  videoUrls: string[];
} {
  const images: string[] = [];
  const videoUrls: string[] = [];
  const list = Array.isArray(tweet.media)
    ? tweet.media
    : Array.isArray(tweet.extended_entities?.media)
      ? tweet.extended_entities.media
      : Array.isArray(tweet.media_urls)
        ? tweet.media_urls.map((url: string) => ({ type: "photo", url }))
        : [];
  for (const m of list) {
    const type = String(m?.type ?? "photo").toLowerCase();
    const url =
      m?.url ??
      m?.mediaUrl ??
      m?.media_url_https ??
      m?.videoUrl ??
      m?.video_url;
    if (type === "video" || type === "animated_gif") {
      const variants = Array.isArray(m?.variants ?? m?.video_info?.variants)
        ? (m.variants ?? m.video_info.variants)
        : [];
      const bestMp4 = variants
        .filter((v: any) => String(v?.content_type ?? v?.contentType ?? "").includes("mp4"))
        .sort((a: any, b: any) => Number(b?.bitrate ?? 0) - Number(a?.bitrate ?? 0))[0]
        ?.url;
      const vid = bestMp4 ?? url;
      if (typeof vid === "string" && /^https?:\/\//i.test(vid) && !videoUrls.includes(vid)) {
        videoUrls.push(vid);
      }
      const thumb = m?.thumbnailUrl ?? m?.preview_image_url ?? m?.media_url_https;
      if (typeof thumb === "string" && /^https?:\/\//i.test(thumb) && !images.includes(thumb)) {
        images.push(thumb);
      }
    } else if (typeof url === "string" && /^https?:\/\//i.test(url) && !images.includes(url)) {
      images.push(url);
    }
  }
  return { images, videoUrls };
}

function checkCliErrorEnvelope(value: any) {
  if (!value || typeof value !== "object") return;
  if (
    value.status &&
    /auth_expired|login_required|auth_required|unauthorized/i.test(
      String(value.status),
    )
  ) {
    throw new CollectorError(
      "auth_expired",
      "twitter CLI 登录态失效，请重新登录后重试",
    );
  }
  if (/^rate_limited$/i.test(String(value.status))) {
    throw new CollectorError("rate_limited", "X (Twitter) 限流，请稍后重试");
  }
  if (value.ok === false || value.success === false || value.error) {
    const serialized = JSON.stringify(value).slice(0, 400);
    if (/429|rate.?limit|限流/i.test(serialized)) {
      throw new CollectorError("rate_limited", "X (Twitter) 限流，请稍后重试");
    }
    if (/login|auth|cookie|unauthorized|ct0|auth_token|登录/i.test(serialized)) {
      throw new CollectorError(
        "auth_expired",
        "twitter CLI 登录态失效，请重新登录后重试",
      );
    }
    throw new CollectorError("upstream_error", serialized);
  }
}

export function parseTwitterPayload(
  rawPayload: unknown,
  originalUrl: string,
): SkillIngestResult {
  checkCliErrorEnvelope(rawPayload);
  const parsedUrl = parseTwitterUrl(originalUrl);
  const root = (rawPayload ?? {}) as Record<string, any>;
  const data = root.data !== undefined ? root.data : root;

  // Handle X Article response shape.
  if (
    data &&
    !Array.isArray(data) &&
    typeof data === "object" &&
    (data.markdown || data.body_markdown || data.content || data.article)
  ) {
    const art = data.article ?? data;
    const title = String(art.title ?? data.title ?? "").trim();
    const body = String(
      art.markdown ?? art.body_markdown ?? art.content ?? art.text ?? "",
    ).trim();
    if (!title && !body) {
      throw new CollectorError("schema_broken", "未能从 X Article 提取正文");
    }
    const handle = authorHandle(art) || authorHandle(data);
    const canonical =
      typeof (art.url ?? data.url) === "string"
        ? normalizeTwitterUrl(art.url ?? data.url)
        : normalizeTwitterUrl(originalUrl);
    const coverUrl =
      art.coverUrl ?? art.cover_url ?? art.coverImage ?? undefined;
    const mediaUrls = typeof coverUrl === "string" ? [coverUrl] : [];
    const mediaMeta: MediaMeta = coverUrl ? { coverUrl } : {};
    const sourceLang = detectSourceLang(`${title}\n${body}`);
    const item = rawItem({
      canonical_url: canonical,
      external_id: String(art.id ?? parsedUrl?.id ?? "") || null,
      title: title || body.slice(0, 80),
      author: authorName(art) ?? authorName(data) ?? (handle || null),
      published_at: tweetDateOf(art) ?? tweetDateOf(data),
      body_markdown: body,
      summary_one_liner: body.replace(/\s+/g, " ").slice(0, 140),
      media_urls: mediaUrls,
      engagement: art.metrics ?? data.metrics ?? {},
      source_lang: sourceLang,
      media_type: "article",
      media_meta: mediaMeta,
    });
    return {
      skillId: "x_twitter",
      channel: "twitter",
      fetchMode: "skill",
      actualFetchMethod: "cli",
      item,
      mediaType: "article",
      mediaMeta,
    };
  }

  let tweets: RawTweet[] = [];
  if (Array.isArray(data)) {
    tweets = data;
  } else if (data && typeof data === "object") {
    if (Array.isArray(data.tweets)) tweets = data.tweets;
    else if (Array.isArray(data.items)) tweets = data.items;
    else if (data.tweet) {
      tweets = [
        data.tweet,
        ...(Array.isArray(data.thread) ? data.thread : []),
        ...(Array.isArray(data.replies) ? data.replies : []),
      ];
    } else if (tweetIdOf(data) || tweetTextOf(data)) {
      tweets = [
        data,
        ...(Array.isArray(data.thread) ? data.thread : []),
        ...(Array.isArray(data.replies) ? data.replies : []),
      ];
    }
  }

  tweets = tweets.filter(
    (t) => t && typeof t === "object" && (tweetIdOf(t) || tweetTextOf(t)),
  );
  if (!tweets.length) {
    throw new CollectorError("schema_broken", "未能从 twitter CLI 返回中解析到推文");
  }

  const targetId = parsedUrl?.kind === "tweet" ? parsedUrl.id : "";
  const focal =
    (targetId ? tweets.find((t) => tweetIdOf(t) === targetId) : undefined) ??
    tweets[0];
  const focalHandle = authorHandle(focal).toLowerCase();
  const focalAuthorId = String(
    focal.author?.id ?? focal.user?.id_str ?? focal.authorId ?? "",
  );

  // Deduplicate and collect same-author thread tweets in chronological order.
  const byId = new Map<string, RawTweet>();
  for (const t of tweets) {
    const id = tweetIdOf(t) || `idx-${byId.size}`;
    if (!byId.has(id)) byId.set(id, t);
  }
  const sameAuthorTweets = [...byId.values()].filter((t) => {
    if (t === focal) return true;
    const h = authorHandle(t).toLowerCase();
    const aid = String(t.author?.id ?? t.user?.id_str ?? t.authorId ?? "");
    if (focalHandle && h) return h === focalHandle;
    if (focalAuthorId && aid) return aid === focalAuthorId;
    return false;
  });

  sameAuthorTweets.sort((a, b) => {
    const da = tweetDateOf(a);
    const db = tweetDateOf(b);
    if (da && db && da !== db) return da.localeCompare(db);
    const ia = tweetIdOf(a);
    const ib = tweetIdOf(b);
    if (/^\d+$/.test(ia) && /^\d+$/.test(ib)) {
      const ba = BigInt(ia),
        bb = BigInt(ib);
      return ba < bb ? -1 : ba > bb ? 1 : 0;
    }
    return 0;
  });

  const lead = sameAuthorTweets[0] ?? focal;
  const allImages: string[] = [];
  const allVideos: string[] = [];
  const parts: string[] = [];

  for (const t of sameAuthorTweets) {
    const body = tweetTextOf(t);
    const { images, videoUrls } = extractTweetMedia(t);
    for (const img of images) if (!allImages.includes(img)) allImages.push(img);
    for (const vid of videoUrls) if (!allVideos.includes(vid)) allVideos.push(vid);
    const chunk: string[] = [];
    if (body) chunk.push(body);
    if (images.length) {
      chunk.push(images.map((u) => `![](${u})`).join("\n"));
    }
    if (chunk.length) parts.push(chunk.join("\n\n"));
  }

  const rawQuote =
    focal.quotedTweet ??
    focal.quoted_tweet ??
    focal.quotedStatus ??
    focal.quoted_status ??
    lead.quotedTweet ??
    lead.quoted_tweet;

  let quotedTweet: MediaMeta["quotedTweet"];
  if (rawQuote && typeof rawQuote === "object") {
    const qHandle = authorHandle(rawQuote);
    const qText = tweetTextOf(rawQuote);
    const qId = tweetIdOf(rawQuote);
    const qUrl =
      rawQuote.url ??
      (qId ? `https://x.com/${qHandle || "i"}/status/${qId}` : undefined);
    quotedTweet = {
      id: qId || undefined,
      url: qUrl,
      author: authorName(rawQuote) ?? undefined,
      screenName: qHandle || undefined,
      text: qText || undefined,
    };
    if (qText) {
      const quoteHeader = qHandle ? `> 引用 @${qHandle}：` : "> 引用推文：";
      const quoteLines = qText
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join("\n");
      parts.push(`${quoteHeader}\n${quoteLines}${qUrl ? `\n> \n> ${qUrl}` : ""}`);
    }
    const qMedia = extractTweetMedia(rawQuote);
    for (const img of qMedia.images)
      if (!allImages.includes(img)) allImages.push(img);
  }

  const screenName = authorHandle(lead) || parsedUrl?.screenName;
  const canonicalId = tweetIdOf(focal) || tweetIdOf(lead) || targetId;
  const canonicalUrl = canonicalId
    ? `https://x.com/${screenName || "i"}/status/${canonicalId}`
    : normalizeTwitterUrl(originalUrl);

  const firstText = tweetTextOf(lead) || tweetTextOf(focal);
  const titlePrefix = screenName ? `@${screenName}: ` : "";
  const titleSnippet = firstText.replace(/\s+/g, " ").slice(0, 88);
  const title = `${titlePrefix}${titleSnippet}`.trim() || canonicalUrl;
  const bodyMarkdown = parts.join("\n\n---\n\n").trim() || title;

  const mediaType: MediaType = allVideos.length ? "video" : "article";
  const mediaMeta: MediaMeta = {
    threadLength: sameAuthorTweets.length,
    ...(allImages[0] ? { coverUrl: allImages[0] } : {}),
    ...(quotedTweet ? { quotedTweet } : {}),
    ...(allVideos.length
      ? {
          videoUrl: allVideos[0],
          videoStreamUrls: allVideos,
          hasAudioTrack: true,
          needsTranscription: true,
        }
      : {}),
  };
  const sourceLang = detectSourceLang(bodyMarkdown);

  const item = rawItem({
    canonical_url: canonicalUrl,
    external_id: canonicalId || null,
    title,
    author: authorName(lead) ?? (screenName ? `@${screenName}` : null),
    published_at: tweetDateOf(lead) ?? tweetDateOf(focal),
    body_markdown: bodyMarkdown,
    summary_one_liner: firstText.replace(/\s+/g, " ").slice(0, 140),
    media_urls: allImages,
    engagement: focal.metrics ?? lead.metrics ?? focal.engagement ?? {},
    source_lang: sourceLang,
    media_type: mediaType,
    media_meta: mediaMeta,
  });

  return {
    skillId: "x_twitter",
    channel: "twitter",
    fetchMode: "skill",
    actualFetchMethod: "cli",
    item,
    mediaType,
    mediaMeta,
  };
}

async function runTwitterCli(runtime: Runtime, args: string[]): Promise<string> {
  try {
    return await runtime.command("twitter-cli", args);
  } catch (error) {
    if (
      error instanceof CollectorError &&
      error.status === "upstream_error" &&
      /未安装|ENOENT|not found/i.test(error.message)
    ) {
      return await runtime.command("twitter", args);
    }
    throw error;
  }
}

export async function ingestTwitterUrl(
  url: string,
  ctx: SkillContext,
): Promise<SkillIngestResult> {
  const parsed = parseTwitterUrl(url);
  if (!parsed) {
    throw new CollectorError(
      "schema_broken",
      "无效的 X (Twitter) 链接",
      "unsupported",
    );
  }
  const args =
    parsed.kind === "article"
      ? ["article", normalizeTwitterUrl(url), "--json"]
      : ["tweet", parsed.id, "--json"];
  const output = await runTwitterCli(ctx.runtime, args);
  return parseTwitterPayload(parseJson(output), url);
}

export const twitterSkill: ChannelSkill = {
  manifest: twitterManifest,
  matchUrl: matchTwitterUrl,
  normalizeUrl: normalizeTwitterUrl,
  ingestUrl: ingestTwitterUrl,
  scanFeed: scanTwitterFeed,
  async healthCheck(ctx): Promise<SkillHealth> {
    for (const bin of ["twitter-cli", "twitter"]) {
      try {
        const version = await ctx.runtime.command(bin, ["--version"]);
        return {
          ok: true,
          skillId: "x_twitter",
          status: "ready",
          message: `已检测到 ${bin}`,
          details: { bin, version: version.trim().slice(0, 80) },
        };
      } catch {
        continue;
      }
    }
    return {
      ok: false,
      skillId: "x_twitter",
      status: "unavailable",
      message: "未检测到 twitter / twitter-cli 命令",
    };
  },
};
