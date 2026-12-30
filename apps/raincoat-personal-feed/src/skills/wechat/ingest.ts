import { canonicalizeUrl } from "../../collectors/normalize.js";
import { fetchArticle } from "../../ingest/extract.js";
import type { MediaMeta } from "../../types.js";
import {
  detectSourceLang,
  loadSkillManifest,
  type ChannelSkill,
  type SkillContext,
  type SkillHealth,
  type SkillIngestResult,
} from "../contract.js";
import { scanWechatFeed } from "./scan.js";

export const wechatManifest = loadSkillManifest(import.meta.url, "wechat");

export function matchWechatUrl(input: string): boolean {
  try {
    const u = new URL(input);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    return u.hostname.toLowerCase() === "mp.weixin.qq.com";
  } catch {
    return false;
  }
}

export function normalizeWechatUrl(input: string): string {
  return canonicalizeUrl(input);
}

export async function ingestWechatUrl(
  url: string,
  ctx: SkillContext,
): Promise<SkillIngestResult> {
  const item = await fetchArticle(url, ctx.runtime, { wechatBrowser: true });
  const sourceLang = detectSourceLang(`${item.title}\n${item.body_markdown}`);
  const mediaMeta: MediaMeta = item.media_urls[0]
    ? { coverUrl: item.media_urls[0] }
    : {};
  return {
    skillId: "wechat",
    channel: "wechat",
    fetchMode: "api",
    item: {
      ...item,
      source_lang: sourceLang,
      media_type: "article",
      media_meta: mediaMeta,
    },
    mediaType: "article",
    mediaMeta,
  };
}

export const wechatSkill: ChannelSkill = {
  manifest: wechatManifest,
  matchUrl: matchWechatUrl,
  normalizeUrl: normalizeWechatUrl,
  ingestUrl: ingestWechatUrl,
  scanFeed: scanWechatFeed,
  async healthCheck(): Promise<SkillHealth> {
    return {
      ok: true,
      skillId: "wechat",
      status: "ready",
      message: "支持直连 → Jina → 本地 Hook → ego-browser/CDP 四级链路",
    };
  },
};
