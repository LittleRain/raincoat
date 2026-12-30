import {
  catalog,
  route,
  visibleChannel,
  type VisibleChannel,
} from "../collectors/catalog.js";
import {
  fieldsOnly,
  nonempty,
  loadCuratedSources,
  type CuratedSource,
} from "../collectors/curated-sources.js";
import { scheduleIssues, assertJobSpec } from "../collectors/config-schema.js";
import type { FetchMethod, JobSpec } from "../types.js";

export interface Selection {
  channel: VisibleChannel;
  method?: FetchMethod;
  targets?: string[];
  curatedIds?: string[];
}
export interface Structured {
  schedule?: {
    mode: "daily" | "interval";
    times?: string[];
    intervalMinutes?: number;
  };
  channels?: Selection[];
}
export function parseInput(
  prompt: unknown,
  structured: unknown,
  sources = loadCuratedSources().filter((s) => s.enabled),
) {
  if (
    prompt !== undefined &&
    (typeof prompt !== "string" || prompt.length > 8000)
  )
    throw new Error("请输入不超过 8000 字的抓取需求");
  if (structured !== undefined) {
    fieldsOnly(structured, ["channels", "schedule"]);
    const { schedule, channels } = structured;
    if (schedule !== undefined) {
      fieldsOnly(schedule, ["mode", "times", "intervalMinutes"]);
      const issues = scheduleIssues(schedule.mode, schedule.times);
      if (issues.length) throw new Error(issues.join("；"));
      if (
        schedule.mode === "daily"
          ? schedule.intervalMinutes !== undefined
          : schedule.mode !== "interval" ||
            !Number.isSafeInteger(schedule.intervalMinutes) ||
            Number(schedule.intervalMinutes) < 1
      )
        throw new Error("定时模式或间隔分钟数无效");
    }
    if (channels !== undefined) {
      if (!Array.isArray(channels) || !channels.length)
        throw new Error("请选择渠道或省略 channels");
      const seen = new Set<string>();
      let count = 0;
      for (const entry of channels) {
        fieldsOnly(entry, ["channel", "method", "targets", "curatedIds"]);
        if (
          !nonempty(entry.channel) ||
          !Object.hasOwn(catalog, entry.channel) ||
          seen.has(entry.channel)
        )
          throw new Error("渠道无效或重复");
        seen.add(entry.channel);
        const selection = entry as unknown as Selection;
        if (entry.method !== undefined)
          route(selection.channel, selection.method!);
        for (const list of [entry.targets, entry.curatedIds]) {
          if (
            list !== undefined &&
            (!Array.isArray(list) ||
              !list.every(nonempty) ||
              new Set(list).size !== list.length)
          )
            throw new Error("目标和信源 ID 必须是不重复的字符串数组");
        }
        const pinned = targets(selection, sources);
        count += Math.max(1, pinned.length);
        for (const target of pinned)
          assertJobSpec(bind(selection, target, undefined, "$topic"));
      }
      if (count > 12) throw new Error("单个工作流最多支持 12 条任务");
    }
  }
  const value = structured as Structured | undefined;
  const description =
    (prompt as string | undefined)?.trim() ||
    value?.channels
      ?.map(
        (s) => catalog[s.channel].label + " " + (s.targets ?? []).join("、"),
      )
      .join("，")
      .trim();
  if (!description || description.length > 8000)
    throw new Error("请输入不超过 8000 字的抓取需求或选择渠道");
  return { prompt: description, structured: value, sources };
}
type Target = Pick<CuratedSource, "name" | "config" | "target_type"> & {
  default_method?: FetchMethod;
};
function targets(selection: Selection, sources: CuratedSource[]): Target[] {
  const { channel } = selection;
  const chosen = (selection.curatedIds ?? []).map((id) => {
    const source = sources.find(
      (s) => s.enabled && s.id === id && s.channel === channel,
    );
    if (!source) throw new Error("未知或已停用的渠道信源 " + id);
    return source;
  });
  const manual = (selection.targets ?? []).map((raw) => {
    const t = raw.trim();
    function configFor(): JobSpec["config"] {
      switch (channel) {
        case "media_blog":
        case "podcast":
          return { url: t };
        case "xiaoyuzhou":
          return t.startsWith("https://")
            ? { podcastUrl: t }
            : { podcastId: t };
        case "twitter":
          return t.startsWith("@") ? { account: t.slice(1) } : { query: t };
        case "reddit":
          return /^\/?r\//.test(t)
            ? { subreddit: t.replace(/^\/?r\//, "") }
            : { query: t };
        case "v2ex":
          return t.startsWith("/go/")
            ? { feed: "node", node: t.slice(4) }
            : { keywords: [t] };
        case "hacker_news":
          return ["top", "new", "ask", "show"].includes(t)
            ? { feed: t }
            : { query: t };
        case "xiaohongshu":
          return { query: t };
      }
    }
    const config = configFor();
    return {
      name: catalog[channel].label + " · " + t,
      config,
      target_type: (config.query || config.keywords
        ? "topic_search"
        : "source_pool") as JobSpec["target_type"],
    };
  });
  return [...chosen, ...manual];
}
function bind(
  selection: Selection,
  pinned: Target | undefined,
  candidate: JobSpec | undefined,
  topic_id: string,
): JobSpec {
  const { channel } = selection;
  const method =
    selection.method ?? pinned?.default_method ?? catalog[channel].methods[0];
  const mapped = route(channel, method);
  const config = { ...(pinned ?? candidate)?.config };
  // An explicit target fixes the address. Keep model tuning for that target only.
  if (
    pinned &&
    !pinned.default_method &&
    candidate?.config &&
    Object.entries(pinned.config).every(
      ([key, value]) =>
        JSON.stringify(candidate.config[key]) === JSON.stringify(value),
    )
  ) {
    for (const key of [
      "summaryIsBody",
      "maxDetailFetches",
      "lookbackHours",
      "limit",
      "sort",
      "excludeKeywords",
    ])
      if (candidate.config[key] !== undefined)
        config[key] = candidate.config[key];
  }
  delete config.browserEngine;
  if (mapped.fetch_mode === "browser") config.browserEngine = method;
  if (channel === "media_blog") {
    if (method === "rss")
      for (const key of [
        "itemSelector",
        "linkSelector",
        "titleSelector",
        "dateSelector",
        "useJina",
      ])
        delete config[key];
    else {
      if (
        candidate?.config &&
        candidate.config.url === config.url &&
        !pinned?.default_method
      ) {
        for (const key of [
          "itemSelector",
          "linkSelector",
          "titleSelector",
          "dateSelector",
          "useJina",
        ])
          if (candidate.config[key] !== undefined)
            config[key] = candidate.config[key];
      }
      if (method !== "api") delete config.useJina;
      if (!config.itemSelector && !config.useJina)
        config.itemSelector = "a[href]";
    }
  }
  return {
    ...mapped,
    topic_id,
    config,
    name: pinned?.name ?? candidate?.name ?? catalog[channel].label,
    target_type: pinned?.target_type ?? candidate?.target_type ?? "source_pool",
    enabled: true,
  };
}

// Keep a per-index binding so targeted repairs cannot switch the selected source or route.
export function constrain(
  jobs: JobSpec[],
  topicId: string,
  input: ReturnType<typeof parseInput>,
  feedback = "",
) {
  const { structured, sources } = input;
  const schedule = structured?.schedule;
  const bindings: {
    candidate: JobSpec | undefined;
    selection?: Selection;
    pinned?: Target;
  }[] = [];
  if (structured?.channels) {
    for (const selection of structured.channels) {
      const matches = jobs.filter(
        (j) => visibleChannel(j?.channel) === selection.channel,
      );
      const fixed = targets(selection, sources);
      if (fixed.length) {
        for (const pinned of fixed)
          bindings.push({
            selection,
            pinned,
            candidate:
              matches.find((j) => j.config?.url === pinned.config.url) ??
              matches[0],
          });
      } else if (matches.length) {
        for (const candidate of matches)
          bindings.push({ selection, candidate });
      } else if (
        selection.channel === "hacker_news" ||
        selection.channel === "v2ex"
      ) {
        bindings.push({
          selection,
          candidate: bind(selection, undefined, undefined, topicId),
        });
      } else
        throw new Error(
          "请补充 " + catalog[selection.channel].label + " 的具体目标",
        );
    }
  } else for (const candidate of jobs) bindings.push({ candidate });
  if (bindings.length > 12) throw new Error("单个工作流最多支持 12 条任务");
  function apply(candidate: JobSpec | undefined, index: number) {
    const { selection, pinned } = bindings[index];
    if (
      selection &&
      !pinned &&
      visibleChannel(candidate?.channel ?? "") !== selection.channel
    )
      throw new Error("修正任务不能更换已选渠道");
    const job = selection
      ? bind(selection, pinned, candidate, topicId)
      : candidate;
    if (!job) throw new Error("任务格式无效");
    if (job?.channel === "wechat")
      throw new Error("微信公众号请在首页手动收录");
    if (job?.channel === "podcast" || job?.channel === "xiaoyuzhou") {
      const address =
        job.config?.url ?? job.config?.podcastUrl ?? job.config?.podcastId;
      if (
        !pinned &&
        (!nonempty(address) ||
          (!input.prompt.includes(address) &&
            !feedback.includes(address) &&
            !sources.some(
              (s) =>
                s.channel === job.channel &&
                Object.values(s.config).includes(address),
            )))
      )
        throw new Error("请指定具体节目链接、ID 或节目 RSS 地址");
    }
    if (!schedule) return job;
    const result = {
      ...job,
      schedule_mode: schedule.mode,
      schedule_times: schedule.times ?? [],
    };
    if (schedule.mode === "daily") delete result.schedule_minutes;
    else result.schedule_minutes = schedule.intervalMinutes;
    return result;
  }
  return {
    jobs: bindings.map(({ candidate }, i) => apply(candidate, i)),
    apply,
  };
}
