import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dailySlots } from "../src/schedule.js";
import {
  FeedDB,
  FeedEngine,
  rawItem,
  validateJobSpec,
  loadCuratedSources,
  Scheduler,
  previewJob,
  type JobSpec,
  type Runtime,
} from "../src/index.js";
import { parseInput, constrain } from "../src/workflow/structured.js";
process.env.PFEED_LLM_API_KEY = "";
const job: JobSpec = {
  name: "test",
  topic_id: "manual",
  channel: "v2ex",
  fetch_mode: "api",
  target_type: "source_pool",
  config: { summaryIsBody: true },
};
const runtime: Runtime = {
  fetch: async () => Response.json([]),
  command: async () => {
    throw Error("offline");
  },
};

test("v3 parent constraints upgrade without cascading deletes or losing settings and drafts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feed-v3-"));
  const path = join(dir, "old.sqlite");
  let db = new FeedDB(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const topic = db.upsertTopic({ name: "old" });
  const old = db.upsertJob({ ...job, topic_id: topic.id });
  await new FeedEngine(db, runtime).runJob(old.id);
  const item = db.insertItem(
    rawItem({ canonical_url: "https://example.org/1" }),
    {
      topic_id: topic.id,
      channel: "v2ex",
      fetch_mode: "api",
      source_job_id: old.id,
      source_label: "old",
    },
  );
  db.addFeedback(topic.id, item.id, "positive");
  db.saveSettings({ agent_provider: "codex" });
  db.sql
    .exec(`INSERT INTO workflow_drafts(id,prompt,status,worker_pid,mode,updated_at) VALUES('d','old','ready',1,'compile',1);
 PRAGMA foreign_keys=OFF;
 ALTER TABLE fetch_jobs DROP COLUMN schedule_times_json;
 ALTER TABLE fetch_jobs DROP COLUMN schedule_mode;
 ALTER TABLE workflow_drafts DROP COLUMN structured_json;
 DELETE FROM schema_migrations WHERE version=4;`);
  for (const table of ["fetch_jobs", "items"]) {
    const ddl = db.one<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE name=?",
      table,
    )!.sql;
    const legacy = ddl
      .replace(
        /channel IN \([^)]+\)/,
        "channel IN ('rss','v2ex','reddit','twitter','xiaohongshu','wechat','web_list')",
      )
      .replace(/CREATE TABLE [^(]+/, "CREATE TABLE legacy");
    db.sql.exec(
      `${legacy}; INSERT INTO legacy SELECT * FROM ${table};DROP TABLE ${table};ALTER TABLE legacy RENAME TO ${table};`,
    );
    assert.throws(
      () => db.sql.exec(`UPDATE ${table} SET channel='podcast'`),
      /CHECK/,
    );
  }
  const snapshots = [
    "topics",
    "fetch_jobs",
    "job_runs",
    "items",
    "topic_feedback",
    "app_settings",
    "workflow_drafts",
  ].map((table) => {
    const cols = db
      .all<{ name: string }>(`pragma table_info(${table})`)
      .map((c) => c.name);
    const query = `SELECT ${cols.join(",")} FROM ${table} ORDER BY 1`;
    return { query, rows: db.all(query) };
  });
  db.close();
  db = new FeedDB(path);
  db.migrate();
  for (const { query, rows } of snapshots)
    assert.deepEqual(db.all(query), rows);
  assert.deepEqual(db.all("pragma foreign_key_check"), []);
  assert.equal(db.one<any>("pragma foreign_keys").foreign_keys, 1);
  assert.equal(db.job(old.id)?.schedule_mode, "interval");
  assert.deepEqual(db.job(old.id)?.schedule_times, []);
  for (const channel of ["hacker_news", "podcast", "xiaoyuzhou"] as const) {
    const config =
      channel === "podcast"
        ? { url: "https://example.org/show.xml" }
        : channel === "xiaoyuzhou"
          ? { podcastId: "xyz" }
          : {};
    const saved = db.upsertJob({
      ...job,
      channel,
      config,
      schedule_mode: "daily",
      schedule_times: ["08:00"],
    });
    assert.deepEqual(saved.schedule_times, ["08:00"]);
    db.insertItem(
      rawItem({ canonical_url: "https://example.org/" + channel }),
      {
        channel,
        topic_id: topic.id,
        fetch_mode: "api",
        source_label: channel,
        source_job_id: saved.id,
      },
    );
  }
});
test("dailySlots uses the earliest time tomorrow for unsorted input", () => {
  const times = ["20:00", "08:00", "12:30"];
  const now = new Date(2026, 10, 10, 21).getTime();
  assert.deepEqual(dailySlots(times, now), {
    latest: new Date(2026, 10, 10, 20).getTime(),
    next: new Date(2026, 10, 11, 8).getTime(),
  });
  assert.deepEqual(times, ["20:00", "08:00", "12:30"]);
});

test("daily clock uses today's latest local slot, including restarts and next day", async (t) => {
  const at = (hour: number, day = 10) =>
    new Date(2026, 10, day, hour).getTime();
  t.mock.timers.enable({ apis: ["Date"], now: at(7) });
  const db = new FeedDB(":memory:");
  t.after(() => db.close());
  const daily: JobSpec = {
    ...job,
    schedule_mode: "daily",
    schedule_times: ["08:00", "20:00"],
  };
  for (const times of [
    undefined,
    [],
    ["8:00"],
    ["24:00"],
    ["09:60"],
    ["08:00", "08:00"],
    ["20:00", "08:00"],
    ["00:00", "01:00", "02:00", "03:00"],
  ])
    assert.ok(validateJobSpec({ ...daily, schedule_times: times }).length);
  assert.ok(validateJobSpec({ ...daily, schedule_mode: "interval" }).length);
  const saved = db.upsertJob(daily);
  const engine = new FeedEngine(db, runtime);
  let scheduler = new Scheduler(db, engine);
  const check = async (now: number, count: number, next: number) => {
    t.mock.timers.setTime(now);
    await scheduler.tick();
    assert.equal(db.jobRuns(saved.id).length, count);
    assert.equal(db.jobsWithRuns()[0].nextRunAt, new Date(next).toISOString());
  };
  await check(at(7), 0, at(8));
  await check(at(9), 1, at(20));
  scheduler = new Scheduler(db, engine);
  await check(at(10), 1, at(20));
  await check(at(20), 2, at(8, 11));
  await check(at(21, 11), 3, at(8, 12));
});
test("empty curated data, strict schema and selected source override", (t) => {
  assert.deepEqual(loadCuratedSources(), []);
  const dir = mkdtempSync(join(tmpdir(), "sources-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "sources.json");
  const row = {
    id: "one",
    name: "One",
    channel: "media_blog",
    domains: ["产品"],
    default_method: "rss",
    target_type: "source_pool",
    config: { url: "https://example.org/rss" },
    language: "en",
    quality_tier: "primary",
  };
  const read = (sources: unknown[]) => {
    writeFileSync(path, JSON.stringify({ version: 1, sources }));
    return loadCuratedSources(path);
  };
  const sources = read([row]);
  assert.equal(sources[0].enabled, true);
  for (const patch of [
    { id: "bad id" },
    { domains: [1] },
    { channel: "rss" },
    { language: "cn" },
    { quality_tier: "other" },
    { config: { url: "ftp://a" } },
    { default_method: "cli" },
    { x: true },
    { enabled: 1 },
    { config: { ...row.config, query: "extra" } },
  ])
    assert.throws(() => read([{ ...row, ...patch }]));
  assert.throws(() => read([row, row]));
  const parsed = parseInput(
    "",
    {
      channels: [{ channel: "media_blog", curatedIds: ["one"], method: "cdp" }],
      schedule: { mode: "interval", intervalMinutes: 120 },
    },
    sources,
  );
  const plan = constrain([job], "t", parsed);
  const bound = plan.apply(job, 0);
  assert.equal(bound.channel, "web_list");
  assert.equal(bound.fetch_mode, "browser");
  assert.equal(bound.config.browserEngine, "cdp");
  assert.equal(bound.config.url, row.config.url);
  assert.equal(bound.schedule_minutes, 120);
  assert.throws(() =>
    parseInput("", { channels: [{ channel: "podcast", targets: ["all"] }] }),
  );
  assert.throws(() =>
    parseInput("", { channels: [{ channel: "reddit", method: "cli" }] }),
  );
  assert.throws(() =>
    constrain(
      [{ ...job, channel: "podcast", config: row.config }],
      "t",
      parseInput("扫全部播客", {}),
    ),
  );
});
test("HN search, feed tags and one-line lightweight preview with dedupe", async (t) => {
  const db = new FeedDB(":memory:");
  t.after(() => db.close());
  const calls: URL[] = [];
  const engine = new FeedEngine(db, {
    ...runtime,
    fetch: async (input) => {
      calls.push(new URL(String(input)));
      return Response.json({
        hits: [1, 1, 2, 3, 4, 5, 6].map((objectID) => ({
          objectID,
          title: "Title",
          author: "Alice",
          created_at: new Date().toISOString(),
          story_text: "<p>Hello</p><p>World</p>",
        })),
      });
    },
  });
  const spec: JobSpec = {
    ...job,
    channel: "hacker_news",
    config: { query: "AI & ML" },
  };
  const p = await previewJob(engine, spec, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, "/api/v1/search_by_date");
  assert.equal(calls[0].searchParams.get("query"), "AI & ML");
  assert.deepEqual(p.stats, { scanned: 7, deduped: 1, newCount: 6 });
  assert.equal(p.samples.length, 5);
  assert.equal(p.titles.length, 5);
  assert.equal(p.samples[0].url, "https://news.ycombinator.com/item?id=1");
  assert.equal(p.samples[0].channelLabel, "Hacker News");
  assert.equal(p.samples[0].fetchMethod, "api");
  assert.equal(p.samples[0].author, "Alice");
  assert.ok(p.samples[0].published_at);
  assert.equal(p.samples[0].summary, "Hello World");
  for (const [feed, tag] of Object.entries({
    top: "front_page",
    new: "story",
    ask: "ask_hn",
    show: "show_hn",
  })) {
    const result = await engine.dryRunJob({
      ...spec,
      config: { feed, limit: 1 },
    });
    assert.equal(result.samples.length, 1);
    assert.equal(calls.at(-1)?.searchParams.get("tags"), tag);
  }
});
test("podcast only requests program RSS and extracts shownotes and duration", async (t) => {
  const db = new FeedDB(":memory:");
  t.after(() => db.close());
  const calls: string[] = [];
  const url = "https://example.org/program.xml";
  const engine = new FeedEngine(db, {
    ...runtime,
    fetch: async (input) => {
      calls.push(String(input));
      return new Response(
        `<rss xmlns:itunes="urn:itunes" xmlns:content="urn:content"><channel><item><title>first</title><link>https://example.org/ep</link><content:encoded><![CDATA[<p>Notes</p>]]></content:encoded><itunes:duration>01:20</itunes:duration><enclosure type="audio/mpeg" url="https://example.org/file.mp3"/></item><item><title>second</title><link>https://example.org/ep2</link><itunes:summary>More</itunes:summary></item></channel></rss>`,
      );
    },
  });
  assert.ok(
    validateJobSpec({
      ...job,
      channel: "podcast",
      config: { url: "https://example.org/file.mp3" },
    }).length,
  );
  const p = await engine.dryRunJob({
    ...job,
    channel: "podcast",
    config: { url, summaryIsBody: false },
  });
  assert.deepEqual(calls, [url]);
  assert.equal(p.actualFetchMethod, "rss");
  assert.deepEqual(
    p.samples.map((s) => s.body_markdown),
    ["Notes", "More"],
  );
  assert.equal(p.samples[0].engagement.duration, "01:20");
  assert.deepEqual(p.samples[0].media_urls, []);
});

test("media selection pins the address and method while retaining matching source options", () => {
  const url = "https://example.org/feed";
  const input = parseInput("", {
    channels: [{ channel: "media_blog", method: "rss", targets: [url] }],
    schedule: { mode: "daily", times: ["09:00"] },
  });
  const candidate: JobSpec = {
    ...job,
    channel: "web_list",
    fetch_mode: "browser",
    config: {
      url,
      summaryIsBody: true,
      browserEngine: "auto",
      itemSelector: "a",
    },
  };
  const plan = constrain([job, candidate], "t", input);
  assert.equal(plan.jobs.length, 1);
  assert.equal(plan.jobs[0].channel, "rss");
  assert.equal(plan.jobs[0].fetch_mode, "api");
  assert.deepEqual(plan.jobs[0].config, { url, summaryIsBody: true });
  const corrected = plan.apply(
    { ...candidate, config: { url: "https://wrong.test" } },
    0,
  );
  assert.deepEqual(corrected.config, { url });
  assert.deepEqual(corrected.schedule_times, ["09:00"]);
});
