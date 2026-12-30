#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { FeedDB, appRoot } from "./db/index.js";
import { FeedEngine } from "./collectors/engine.js";
import { ingestUrl } from "./ingest/url-ingest.js";
import {
  defaultRuntime,
  classify,
  type Runtime,
} from "./collectors/runtime.js";
import { probeCdp } from "./collectors/browser.js";
import { runRunnerCli } from "./runner/cli.js";
import type { JobSpec } from "./types.js";
const options = {
  json: { type: "boolean" },
  file: { type: "string" },
  "json-spec": { type: "string" },
  verify: { type: "boolean" },
  enabled: { type: "string" },
  name: { type: "string" },
  intent: { type: "string" },
  kind: { type: "string" },
  id: { type: "string" },
  topic: { type: "string" },
  tier: { type: "string" },
  unread: { type: "boolean" },
  bookmarked: { type: "boolean" },
  pending: { type: "boolean" },
  note: { type: "string" },
} as const;
export async function doctor(runtime: Runtime = defaultRuntime) {
  const binaries = await Promise.all(
    [
      "twitter-cli",
      "twitter",
      "opencli",
      ...(runtime.allowBuck === false ? [] : ["buck"]),
      process.env.PFEED_EGO_BIN || "ego-browser",
    ].map(async (name) => {
      try {
        const version = await runtime.command(name, ["--version"]);
        return [
          name,
          {
            installed: true,
            detail: version.trim().slice(0, 200),
            auth: "not_verified",
          },
        ];
      } catch (e) {
        return [name, { installed: false, detail: String(e) }];
      }
    }),
  );
  let twitterDiagnostics: unknown = null;
  try {
    twitterDiagnostics = JSON.parse(
      await runtime.command("twitter", ["doctor", "--json"]),
    );
  } catch {}
  return {
    twitterDiagnostics,
    node: process.version,
    sqlite: "node:sqlite",
    backends: {
      rss: { available: true, check: "local; network not probed" },
      v2ex: { available: true, check: "local; network not probed" },
      reddit: { available: true, check: "local; network not probed" },
      ...Object.fromEntries(binaries),
      ego_browser:
        Object.fromEntries(binaries)[
          process.env.PFEED_EGO_BIN || "ego-browser"
        ],
      cdp: await probeCdp(runtime),
      ego_bridge: { configured: !!process.env.PFEED_EGO_COMMAND },
      wechat_hook: { configured: !!process.env.PFEED_WECHAT_COMMAND },
      buck_dispatch: {
        enabled:
          runtime.allowBuck !== false &&
          process.env.PFEED_ENABLE_BUCK === "true",
      },
      llm: {
        configured: !!(
          process.env.PFEED_LLM_API_KEY && process.env.PFEED_LLM_MODEL
        ),
        model: process.env.PFEED_LLM_MODEL ?? null,
      },
    },
  };
}
export async function main(args = process.argv.slice(2)) {
  const envPath = resolve(appRoot, ".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  if (args[0] === "runner") {
    await runRunnerCli(args.slice(1));
    return;
  }
  const { values: v, positionals: a } = parseArgs({
    args,
    options,
    allowPositionals: true,
  });
  const emit = (value: unknown) =>
    console.log(
      v.json ? JSON.stringify(value) : JSON.stringify(value, null, 2),
    );
  if (a[0] === "doctor") {
    emit(await doctor());
    return;
  }
  const db = new FeedDB(),
    engine = new FeedEngine(db);
  const spec = () => {
    if (!!v.file === !!v["json-spec"])
      throw new Error("Provide exactly one of --file or --json-spec");
    return JSON.parse(
      v.file ? readFileSync(v.file, "utf8") : v["json-spec"]!,
    ) as JobSpec;
  };
  const id = () => {
    if (!a[2]) throw new Error("id is required");
    return a[2];
  };
  try {
    let result: unknown;
    if (a[0] === "topic") {
      if (a[1] === "list") result = db.topics();
      else if (["create", "update"].includes(a[1])) {
        const topicId = v.id ?? a[2];
        if (a[1] === "update" && (!topicId || !db.topic(topicId)))
          throw new Error("Existing topic id is required");
        result = db.upsertTopic({
          id: a[1] === "update" ? topicId : v.id,
          name: v.name,
          intent_description: v.intent,
          kind: v.kind as "long_term" | "short_term" | undefined,
        });
      } else throw new Error("topic list|create|update");
    } else if (a[0] === "job") {
      switch (a[1]) {
        case "dry-run": {
          const r = await engine.dryRunJob(spec());
          result = r;
          if (!r.ok) process.exitCode = 1;
          break;
        }
        case "upsert": {
          const s = spec();
          if (v.verify) {
            const r = await engine.dryRunJob(s);
            if (!r.ok) {
              emit(r);
              process.exitCode = 1;
              return;
            }
          }
          result = db.upsertJob(s);
          break;
        }
        case "list":
          result = db.jobs();
          break;
        case "run": {
          const r = await engine.runJob(id());
          result = r;
          if (!r.ok) process.exitCode = 1;
          break;
        }
        case "logs":
          result = db.all(
            "SELECT * FROM job_runs WHERE job_id=? ORDER BY started_at DESC,rowid DESC LIMIT 100",
            id(),
          );
          break;
        case "toggle":
          if (!["true", "false"].includes(v.enabled ?? ""))
            throw new Error("--enabled true|false is required");
          if (!db.job(id())) throw new Error("Unknown job id");
          db.sql
            .prepare("UPDATE fetch_jobs SET enabled=?,updated_at=? WHERE id=?")
            .run(Number(v.enabled === "true"), new Date().toISOString(), id());
          result = db.job(id());
          break;
        case "delete":
          if (!db.job(id())) throw new Error("Unknown job id");
          db.sql.prepare("DELETE FROM fetch_jobs WHERE id=?").run(id());
          result = { deleted: id() };
          break;
        default:
          throw new Error("job dry-run|upsert|list|run|toggle|logs|delete");
      }
    } else if (a[0] === "ingest-url") {
      if (!a[1]) throw new Error("URL is required");
      result = await ingestUrl(
        { url: a[1], topicId: v.topic, note: v.note },
        db,
      );
    } else if (a[0] === "score") {
      if (!v.pending) throw new Error("Use score --pending");
      result = await engine.scorePending();
    } else if (a[0] === "feed") {
      if (v.tier && !["featured", "candidate", "all"].includes(v.tier))
        throw new Error("Invalid --tier");
      result = db.feed({
        topic: v.topic,
        tier: v.tier,
        unread: v.unread,
        bookmarked: v.bookmarked,
      });
    } else
      throw new Error(
        "Commands: doctor, topic, job, ingest-url, score --pending, feed, runner. See README.md.",
      );
    emit(result);
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main().catch((e) => {
    const err = classify(e);
    console.error(
      JSON.stringify({ ok: false, status: err.status, error: err.message }),
    );
    process.exitCode = 1;
  });
