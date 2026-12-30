import type { RawItem } from "../types.js";
const HTTP_URL_CANDIDATE =
  /https?:\/\/[^\s<>"'`\u3000\u2018-\u201F\u3001-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]+/gi;
const TRAILING_ASCII_PUNCT = /[.,;:!?]+$/;
const BRACKET_PAIRS: [string, string][] = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
];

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

export function canonicalizeUrl(input: string): string {
  const u = new URL(input);
  if (!["http:", "https:"].includes(u.protocol))
    throw new Error("URL must use http or https");
  u.username = "";
  u.password = "";
  u.hash = "";
  if (u.hostname === "mp.weixin.qq.com") {
    if (u.pathname === "/s" && u.searchParams.has("__biz")) {
      const q = new URLSearchParams();
      for (const key of ["__biz", "mid", "idx", "sn"]) {
        const v = u.searchParams.get(key);
        if (v) q.set(key, v);
      }
      u.search = q.toString();
    } else {
      for (const key of [...u.searchParams.keys()])
        if (/^(utm_|spm|fbclid|ref$|from$|scene$|isappinstalled$)/i.test(key))
          u.searchParams.delete(key);
    }
  } else {
    for (const key of [...u.searchParams.keys()])
      if (/^(utm_|spm|fbclid$|gclid$|ref$|ref_src$|mc_cid$|mc_eid$)/i.test(key))
        u.searchParams.delete(key);
    u.searchParams.sort();
  }
  return u.toString();
}
export function isoDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const d =
    typeof value === "number"
      ? new Date(value < 1e12 ? value * 1000 : value)
      : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
export function rawItem(
  input: Partial<RawItem> & { canonical_url: string },
): RawItem {
  for (const key of [
    "title",
    "body_markdown",
    "summary_one_liner",
    "human_anchor",
  ] as const)
    if (input[key] !== undefined && typeof input[key] !== "string")
      throw new Error(`Invalid RawItem ${key}`);
  if (
    input.media_urls !== undefined &&
    (!Array.isArray(input.media_urls) ||
      !input.media_urls.every((u) => typeof u === "string"))
  )
    throw new Error("Invalid RawItem media_urls");
  if (
    input.engagement !== undefined &&
    (!input.engagement ||
      typeof input.engagement !== "object" ||
      Array.isArray(input.engagement))
  )
    throw new Error("Invalid RawItem engagement");
  return {
    external_id: null,
    title: "",
    author: null,
    body_markdown: "",
    summary_one_liner: "",
    human_anchor: "",
    media_urls: [],
    engagement: {},
    ...input,
    canonical_url: canonicalizeUrl(input.canonical_url),
    published_at: isoDate(input.published_at),
  };
}
