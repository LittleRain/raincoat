import type { ChannelId } from "./types.js";

const HTTP_URL_CANDIDATE =
  /https?:\/\/[^\s<>"'`\u3000\u2018-\u201F\u3001-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]+/gi;
const TRAILING_ASCII_PUNCT = /[.,;:!?]+$/;
const BRACKET_PAIRS: [string, string][] = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
];

const SENSITIVE_QUERY_KEYS =
  /^(?:xsec_token|xsec_source|access_token|refresh_token|auth_token|authorization|cookie|cookies|api_key|apikey|secret|client_secret|password|passwd|session_id|sid)$/i;

const TRACKING_QUERY_KEYS =
  /^(?:utm_|spm$|fbclid$|gclid$|ref$|ref_src$|mc_cid$|mc_eid$|from$|isappinstalled$|share_token$)/i;

function trimCandidateUrl(raw: string): string {
  let value = raw.trim();
  while (value.length > 0) {
    const before = value;
    value = value.replace(TRAILING_ASCII_PUNCT, "");
    for (const [open, close] of BRACKET_PAIRS) {
      while (value.endsWith(close)) {
        const opens = value.split(open).length - 1;
        const closes = value.split(close).length - 1;
        if (closes > opens) value = value.slice(0, -1);
        else break;
      }
    }
    if (value === before) break;
  }
  return value;
}

export function extractFirstHttpUrl(input: string): string | null {
  if (typeof input !== "string" || !input.trim()) return null;
  for (const match of input.matchAll(HTTP_URL_CANDIDATE)) {
    const candidate = trimCandidateUrl(match[0]);
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (!["http:", "https:"].includes(parsed.protocol)) continue;
      if (!parsed.hostname || /^\.+$/.test(parsed.hostname)) continue;
      return parsed.href;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Normalizes an HTTP(S) URL for cloud storage:
 * - Strips userinfo & fragment
 * - Strips sensitive parameters (including xsec_token) and common tracking parameters
 * - Preserves WeChat article identity parameters (__biz, mid, idx, sn)
 */
export function canonicalizeSyncUrl(input: string): string {
  const u = new URL(input);
  if (!["http:", "https:"].includes(u.protocol)) {
    throw new Error("URL must use http or https");
  }
  u.username = "";
  u.password = "";
  u.hash = "";

  const host = u.hostname.toLowerCase();
  if (host === "mp.weixin.qq.com" && u.pathname === "/s" && u.searchParams.has("__biz")) {
    const kept = new URLSearchParams();
    for (const key of ["__biz", "mid", "idx", "sn"]) {
      const value = u.searchParams.get(key);
      if (value) kept.set(key, value);
    }
    u.search = kept.toString();
    return u.toString();
  }

  for (const key of [...u.searchParams.keys()]) {
    if (SENSITIVE_QUERY_KEYS.test(key) || TRACKING_QUERY_KEYS.test(key)) {
      u.searchParams.delete(key);
    }
  }
  u.searchParams.sort();
  return u.toString();
}

/**
 * Removes sensitive tokens (such as xsec_token query params) from raw share text
 * before persisting to cloud storage so secrets never land in the Sync DB.
 */
export function sanitizeShareText(raw: string): string {
  return raw
    .replace(/([?&])(xsec_token|xsec_source|access_token|api_key)=[^&\s#]*/gi, "$1")
    .replace(/\?&+/g, "?")
    .replace(/&{2,}/g, "&")
    .replace(/[?&](?=\s|$|#|[，。！？])/g, "")
    .trim();
}

export function detectChannel(url: string | null): ChannelId {
  if (!url) return "manual";
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (
      host === "xiaohongshu.com" ||
      host.endsWith(".xiaohongshu.com") ||
      host === "xhslink.com" ||
      host.endsWith(".xhslink.com")
    ) {
      return "xhs";
    }
    if (host === "mp.weixin.qq.com") {
      return "wechat";
    }
    if (
      host === "x.com" ||
      host === "www.x.com" ||
      host === "twitter.com" ||
      host === "www.twitter.com" ||
      host === "mobile.twitter.com" ||
      host === "fxtwitter.com" ||
      host === "vxtwitter.com"
    ) {
      return "x_twitter";
    }
    if (host === "xiaoyuzhoufm.com" || host.endsWith(".xiaoyuzhoufm.com")) {
      return "xiaoyuzhou";
    }
    if (host === "reddit.com" || host.endsWith(".reddit.com")) {
      return "reddit";
    }
    if (host === "v2ex.com" || host.endsWith(".v2ex.com")) {
      return "v2ex";
    }
    if (host === "news.ycombinator.com") {
      return "hacker_news";
    }
    if (
      path.endsWith(".rss") ||
      path.endsWith(".xml") ||
      path.includes("/podcast") ||
      host.startsWith("feeds.") ||
      host.includes("podcast")
    ) {
      return "podcast_rss";
    }
    return "web_list";
  } catch {
    return "manual";
  }
}
