import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { appRoot } from "../db/index.js";
import type { FetchMethod, JobSpec } from "../types.js";
import { catalog, route, type VisibleChannel } from "./catalog.js";
import { assertJobSpec } from "./config-schema.js";

export interface CuratedSource {
  id: string;
  name: string;
  channel: VisibleChannel;
  domains: string[];
  default_method: FetchMethod;
  target_type: JobSpec["target_type"];
  config: JobSpec["config"];
  language: "zh" | "en" | "mixed";
  quality_tier: "primary" | "curated";
  notes?: string;
  enabled: boolean;
}
export function fieldsOnly(
  value: unknown,
  keys: string[],
): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    throw new Error("对象格式或字段无效，允许 " + keys.join(", "));
}
export const nonempty = (v: unknown): v is string =>
  typeof v === "string" && !!v.trim();
export function loadCuratedSources(
  path = resolve(appRoot, "data/curated-sources.json"),
): CuratedSource[] {
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  fieldsOnly(data, ["version", "sources"]);
  if (data.version !== 1 || !Array.isArray(data.sources))
    throw new Error("信源需 version=1 和 sources 数组");
  const ids = new Set<string>();
  return data.sources.map((row: unknown, i) => {
    fieldsOnly(row, [
      "id",
      "name",
      "channel",
      "domains",
      "default_method",
      "target_type",
      "config",
      "language",
      "quality_tier",
      "notes",
      "enabled",
    ]);
    if (
      !nonempty(row.id) ||
      !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(row.id) ||
      ids.has(row.id) ||
      !nonempty(row.name) ||
      !nonempty(row.channel) ||
      !Object.hasOwn(catalog, row.channel) ||
      !Array.isArray(row.domains) ||
      !row.domains.length ||
      !row.domains.every(nonempty) ||
      !["zh", "en", "mixed"].some((v) => v === row.language) ||
      !["primary", "curated"].some((v) => v === row.quality_tier) ||
      (row.notes !== undefined && typeof row.notes !== "string") ||
      (row.enabled !== undefined && typeof row.enabled !== "boolean")
    )
      throw new Error(`信源 sources[${i}] 字段无效或 id 重复`);
    ids.add(row.id);
    const source = { enabled: true, ...row } as CuratedSource;
    const mapped = route(source.channel, source.default_method);
    assertJobSpec({
      ...mapped,
      name: source.name,
      topic_id: "$topic",
      target_type: source.target_type,
      config: source.config,
    });
    if (
      source.config.browserEngine !== undefined &&
      source.config.browserEngine !== source.default_method
    )
      throw new Error("browserEngine 与信源方式不一致");
    return source;
  });
}
