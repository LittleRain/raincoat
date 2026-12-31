import { parseHTML } from "linkedom";
import { channels, type JobSpec } from "../types.js";
const common = ["summaryIsBody", "maxDetailFetches", "lookbackHours"];
const fields: Record<string, string[]> = {
  rss: ["url"],
  podcast: ["url", "limit"],
  xiaoyuzhou: ["podcastUrl", "podcastId", "limit", "browserEngine"],
  hacker_news: ["feed", "query", "limit"],
  v2ex: ["feed", "node", "keywords", "excludeKeywords"],
  reddit: ["browserEngine", "subreddit", "query", "sort", "limit"],
  twitter: ["query", "account", "limit"],
  xiaohongshu: ["query", "limit", "browserEngine"],
  wechat: ["urls", "query", "useBuck"],
  web_list: [
    "url",
    "itemSelector",
    "linkSelector",
    "titleSelector",
    "dateSelector",
    "useJina",
    "browserEngine",
  ],
};
const modes: Record<string, string[]> = {
  rss: ["api"],
  v2ex: ["api"],
  reddit: ["api", "browser"],
  podcast: ["api"],
  xiaoyuzhou: ["api", "browser"],
  hacker_news: ["api"],
  twitter: ["skill"],
  xiaohongshu: ["skill", "browser"],
  wechat: ["skill"],
  web_list: ["api", "browser"],
};
const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
export function scheduleIssues(
  mode: unknown = "interval",
  times: unknown = [],
): string[] {
  if (mode === "interval")
    return Array.isArray(times) && !times.length
      ? []
      : ["interval 不允许 schedule_times"];
  if (mode !== "daily") return ["schedule_mode 必须为 interval 或 daily"];
  return Array.isArray(times) &&
    times.length >= 1 &&
    times.length <= 3 &&
    times.every(
      (t, i) =>
        typeof t === "string" &&
        /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t) &&
        (!i || times[i - 1] < t),
    )
    ? []
    : ["daily 的 schedule_times 需要 1–3 个升序且不重复的 HH:MM"];
}
export function validateJobSpec(value: unknown): string[] {
  const e: string[] = [];
  if (!isObject(value)) return ["job must be an object"];
  for (const k of Object.keys(value))
    if (
      ![
        "id",
        "name",
        "topic_id",
        "channel",
        "fetch_mode",
        "target_type",
        "config",
        "schedule_minutes",
        "schedule_mode",
        "schedule_times",
        "enabled",
      ].includes(k)
    )
      e.push(`Unknown job field: ${k}`);
  for (const k of ["name", "topic_id"])
    if (typeof value[k] !== "string" || !String(value[k]).trim())
      e.push(`${k} is required (nonempty string)`);
  if (
    value.id !== undefined &&
    (typeof value.id !== "string" || !value.id.trim())
  )
    e.push("id must be a nonempty string");
  const ch = String(value.channel);
  if (
    typeof value.channel !== "string" ||
    !(channels as readonly string[]).includes(ch)
  )
    e.push("channel is invalid");
  else if (
    typeof value.fetch_mode !== "string" ||
    !modes[ch].includes(String(value.fetch_mode))
  )
    e.push(`fetch_mode invalid for ${ch}: ${modes[ch].join("|")}`);
  if (
    typeof value.target_type !== "string" ||
    !["source_pool", "topic_search"].includes(String(value.target_type))
  )
    e.push("target_type must be source_pool or topic_search");
  if (value.enabled !== undefined && typeof value.enabled !== "boolean")
    e.push("enabled must be boolean");
  if (
    value.schedule_minutes !== undefined &&
    (!Number.isInteger(value.schedule_minutes) ||
      Number(value.schedule_minutes) < 1)
  )
    e.push("schedule_minutes must be a positive integer");
  e.push(...scheduleIssues(value.schedule_mode, value.schedule_times));
  if (!isObject(value.config)) return [...e, "config must be an object"];
  const c = value.config;
  for (const k of Object.keys(c))
    if (
      ![...common, ...(Object.hasOwn(fields, ch) ? fields[ch] : [])].includes(k)
    )
      e.push(`Unknown ${ch} config field: ${k}`);
  if (c.browserEngine !== undefined) {
    if (value.fetch_mode !== "browser")
      e.push("browserEngine requires browser mode");
    if (
      typeof c.browserEngine !== "string" ||
      !["auto", "ego", "cdp"].includes(String(c.browserEngine))
    )
      e.push("browserEngine must be auto/ego/cdp");
  }
  for (const k of ["summaryIsBody", "useJina", "useBuck"])
    if (c[k] !== undefined && typeof c[k] !== "boolean")
      e.push(`${k} must be boolean`);
  for (const k of ["maxDetailFetches", "lookbackHours", "limit"])
    if (
      c[k] !== undefined &&
      (!Number.isInteger(c[k]) ||
        Number(c[k]) < (k === "maxDetailFetches" ? 0 : 1) ||
        Number(c[k]) >
          (k === "maxDetailFetches" ? 100 : k === "limit" ? 100 : 8760))
    )
      e.push(`${k} is outside allowed integer range`);
  for (const k of [
    "url",
    "query",
    "account",
    "node",
    "subreddit",
    "itemSelector",
    "linkSelector",
    "titleSelector",
    "dateSelector",
  ])
    if (
      c[k] !== undefined &&
      (typeof c[k] !== "string" || !String(c[k]).trim())
    )
      e.push(`${k} must be a nonempty string`);
  for (const k of ["keywords", "excludeKeywords", "urls"])
    if (
      c[k] !== undefined &&
      (!Array.isArray(c[k]) ||
        !(c[k] as unknown[]).every((v) => typeof v === "string" && v.trim()))
    )
      e.push(`${k} must be a string array`);
  for (const url of [c.url, ...(Array.isArray(c.urls) ? c.urls : [])].filter(
    (v) => v !== undefined,
  ))
    try {
      if (!["http:", "https:"].includes(new URL(String(url)).protocol)) throw 0;
    } catch {
      e.push(`Invalid http(s) URL: ${url}`);
    }
  if (["rss", "web_list", "podcast"].includes(ch) && !c.url)
    e.push("config.url is required");
  if (
    ch === "v2ex" &&
    ((c.feed !== undefined &&
      !["hot", "latest", "node"].some((v) => v === c.feed)) ||
      (c.feed === "node" && !c.node))
  )
    e.push("v2ex feed must be hot/latest/node; node feed requires node");
  if (
    ch === "podcast" &&
    typeof c.url === "string" &&
    /\.(?:mp3|wav|m4a|aac|ogg|opus|flac|mp4)(?:[?#]|$)/i.test(c.url)
  )
    e.push("请提供节目 RSS 地址，不能使用音频链接");
  if (
    ch === "hacker_news" &&
    c.feed !== undefined &&
    !["top", "new", "show", "ask"].some((f) => f === c.feed)
  )
    e.push("hacker_news feed must be top/new/show/ask");
  if (ch === "xiaoyuzhou") {
    if (
      (c.podcastId === undefined) === (c.podcastUrl === undefined) ||
      (c.podcastId !== undefined &&
        (typeof c.podcastId !== "string" ||
          !/^[a-zA-Z0-9_-]+$/.test(c.podcastId))) ||
      (c.podcastUrl !== undefined &&
        (typeof c.podcastUrl !== "string" ||
          !/^https:\/\/(?:www\.)?xiaoyuzhoufm\.com\/podcast\/[a-zA-Z0-9_-]+\/?(?:[?#].*)?$/.test(
            c.podcastUrl,
          )))
    )
      e.push("小宇宙需要单个节目 podcastUrl 或 podcastId");
  }
  if (ch === "reddit" && !c.subreddit && !c.query)
    e.push("reddit requires subreddit or query");
  if (
    ch === "reddit" &&
    c.sort !== undefined &&
    !["hot", "new", "top", "relevance"].some((v) => v === c.sort)
  )
    e.push("reddit sort is invalid");
  if (ch === "reddit" && !c.query && c.sort === "relevance")
    e.push("reddit relevance sort requires query");
  if (
    ch === "reddit" &&
    c.subreddit !== undefined &&
    !/^[A-Za-z0-9_+]+$/.test(String(c.subreddit))
  )
    e.push("subreddit contains invalid characters");
  if (ch === "twitter" && !!c.query === !!c.account)
    e.push("twitter requires exactly one of query or account");
  if (ch === "xiaohongshu" && !c.query) e.push("xiaohongshu requires query");
  if (
    ch === "wechat" &&
    !(Array.isArray(c.urls) && c.urls.length) &&
    !(c.query && c.useBuck === true)
  )
    e.push("wechat requires nonempty urls or query with useBuck=true");
  if (ch === "web_list" && !c.itemSelector && !c.useJina)
    e.push("web_list requires itemSelector or useJina=true");
  if (ch === "web_list")
    for (const key of [
      "itemSelector",
      "linkSelector",
      "titleSelector",
      "dateSelector",
    ])
      if (typeof c[key] === "string")
        try {
          parseHTML("<html></html>").document.querySelector(c[key] as string);
        } catch {
          e.push(`${key} must be valid CSS`);
        }
  return e;
}
export function assertJobSpec(value: unknown): asserts value is JobSpec {
  const issues = validateJobSpec(value);
  if (issues.length) throw new Error(issues.join("; "));
}

/** Compact facts for the workflow compiler; validation above remains authoritative. */
export const jobSchemaSummary = {
  job: [
    "id?",
    "name",
    "topic_id",
    "channel",
    "fetch_mode",
    "target_type:source_pool|topic_search",
    "config",
    "schedule_mode?:interval|daily",
    "schedule_times?:1-3 sorted unique HH:MM for daily only",
    "schedule_minutes?:positive integer (default 360)",
    "enabled?:boolean",
  ],
  common: {
    summaryIsBody: "boolean; false",
    maxDetailFetches: "0..100; 15",
    lookbackHours: "1..8760; 72",
  },
  fields,
  modes,
  requirements:
    "podcast:show RSS url; xiaoyuzhou:podcastUrl or podcastId; hacker_news:feed top/new/show/ask or query; rss:url; v2ex:feed hot/latest/node, node required for node; reddit:subreddit or query, sort hot/new/top/relevance; twitter:exactly one query/account; xiaohongshu:query; wechat:urls nonempty (workflow disallows useBuck); web_list:url + itemSelector or useJina=true; limit 1..100; browserEngine auto/ego/cdp only for browser; all URLs http(s); unknown fields forbidden",
};
