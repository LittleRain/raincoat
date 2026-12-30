import type { Channel, FetchMethod, JobSpec } from "../types.js";

export const catalog = {
  media_blog: {
    group: "news",
    label: "媒体与博客",
    description: "订阅媒体、个人博客或文章列表",
    placeholder: "订阅地址或文章列表 URL",
    methods: ["rss", "api", "ego", "cdp"],
  },
  xiaoyuzhou: {
    group: "podcast",
    label: "小宇宙",
    description: "只读指定节目的单集简介",
    placeholder: "节目链接或节目 ID",
    methods: ["api", "ego", "cdp"],
  },
  podcast: {
    group: "podcast",
    label: "海外/通用播客",
    description: "只读指定节目的订阅源，不下载音频",
    placeholder: "节目 RSS 地址",
    methods: ["rss"],
  },
  hacker_news: {
    group: "community",
    label: "Hacker News",
    description: "浏览热门、最新或按关键词搜索",
    placeholder: "top / new / show / ask 或关键词",
    methods: ["api"],
  },
  v2ex: {
    group: "community",
    label: "V2EX",
    description: "跟踪热门讨论或指定节点",
    placeholder: "关键词或 /go/节点名",
    methods: ["api"],
  },
  reddit: {
    group: "community",
    label: "Reddit",
    description: "关注社区或搜索帖子",
    placeholder: "r/社区名 或关键词",
    methods: ["api", "ego", "cdp"],
  },
  twitter: {
    group: "community",
    label: "X / Twitter",
    description: "关注账号或搜索动态",
    placeholder: "@账号 或关键词",
    methods: ["cli"],
  },
  xiaohongshu: {
    group: "community",
    label: "小红书",
    description: "按关键词搜索笔记",
    placeholder: "搜索关键词",
    methods: ["ego", "cdp", "cli"],
  },
} as const;
export type VisibleChannel = keyof typeof catalog;
export const visibleChannels = Object.keys(catalog) as VisibleChannel[];
export function visibleChannel(channel: string) {
  return channel === "rss" || channel === "web_list" ? "media_blog" : channel;
}
export function channelLabel(channel: string) {
  const key = visibleChannel(channel);
  return key === "wechat"
    ? "微信公众号"
    : Object.hasOwn(catalog, key)
      ? catalog[key as VisibleChannel].label
      : "未知渠道";
}
export function configuredMethod(
  job: Pick<JobSpec, "channel" | "fetch_mode" | "config">,
): FetchMethod {
  if (job.channel === "rss" || job.channel === "podcast") return "rss";
  if (job.fetch_mode === "skill") return "cli";
  if (job.fetch_mode === "browser")
    return job.config?.browserEngine === "cdp" ? "cdp" : "ego";
  return "api";
}
export function route(channel: VisibleChannel, method: FetchMethod) {
  if (!catalog[channel].methods.some((m) => m === method))
    throw new Error(`${catalog[channel].label} 不支持 ${method}`);
  const storage: Channel =
    channel === "media_blog"
      ? method === "rss"
        ? "rss"
        : "web_list"
      : channel;
  const fetch_mode: JobSpec["fetch_mode"] =
    method === "cli"
      ? "skill"
      : method === "ego" || method === "cdp"
        ? "browser"
        : "api";
  return { channel: storage, fetch_mode };
}
export function scheduleLabel(
  job: Pick<JobSpec, "schedule_mode" | "schedule_times" | "schedule_minutes">,
) {
  return job.schedule_mode === "daily"
    ? `每天 ${job.schedule_times?.join("、")}`
    : `每 ${job.schedule_minutes ?? 360} 分钟`;
}
