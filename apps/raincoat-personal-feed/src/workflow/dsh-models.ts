import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parse } from "yaml";

export interface DshModel {
  provider: string;
  providerName: string;
  id: string;
  name: string;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const validModelId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 200 && !/[\r\n\0]/.test(value);

const nativeAdapters = {
  "llm-deepseek": ["deepseek-official", "DeepSeek API"],
  "llm-deepseek-account": ["deepseek-account", "DeepSeek Account"],
} as const;

export async function readDshModels(
  home = process.env.DSH_HOME || resolve(homedir(), ".dsh"),
) {
  const providers = new Map<string, {
    adapter: string;
    config: Record<string, unknown>;
    name: string;
  }>();
  const defaults = new Map<string, string>();
  const profiles = ["headless", "web", "desktop"];
  const contents = await Promise.all(profiles.map(async (profile) => {
    try {
      return await readFile(resolve(home, "profiles", profile, "cordis.patch.yml"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw new Error(`无法读取 DSH 的 ${profile} 模型配置`);
    }
  }));
  for (const [index, content] of contents.entries()) {
    if (!content) continue;
    let rows: unknown;
    try {
      rows = parse(content, { logLevel: "silent" });
    } catch {
      throw new Error(`无法解析 DSH 的 ${profiles[index]} 模型配置`);
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows.map(object)) {
      const config = object(row.config);
      if (row.disabled === true) continue;
      if (row.id === "llm-pi-ai") {
        for (const [provider, value] of Object.entries(object(config.providers))) {
          if (!validModelId(provider) || !provider || value === null) continue;
          const previous = providers.get(provider);
          const entry = { ...previous?.config, ...object(value) };
          const name = typeof entry.displayName === "string" ? entry.displayName : provider;
          providers.set(provider, { adapter: row.id, config: entry, name });
        }
      } else if (typeof row.id === "string" && Object.hasOwn(nativeAdapters, row.id)) {
        const [provider, name] = nativeAdapters[row.id as keyof typeof nativeAdapters];
        providers.set(provider, { adapter: row.id, config, name });
      } else if (row.id === "agent-default-model" &&
        validModelId(config.provider) && config.provider &&
        validModelId(config.model) && config.model) {
        defaults.set(config.provider, config.model);
      }
    }
  }

  const models: DshModel[] = [];
  for (const provider of new Set([...providers.keys(), ...defaults.keys()])) {
    const entry = providers.get(provider);
    const entries = Array.isArray(entry?.config.models) ? entry.config.models.map(object) : [];
    const names = new Map<string, string>();
    for (const model of [...entries, ...Object.entries(object(entry?.config.modelOverrides))
      .map(([id, value]): Record<string, unknown> => ({ ...object(value), id }))]) {
      if (validModelId(model.id) && model.id) {
        names.set(model.id, typeof model.name === "string" ? model.name : names.get(model.id) ?? model.id);
      }
    }
    const defaultId = defaults.get(provider);
    if (defaultId && !names.has(defaultId)) names.set(defaultId, defaultId);
    for (const [id, name] of names) {
      models.push({ provider, providerName: entry?.name ?? provider, id, name });
    }
  }
  return { models, providers };
}
