import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedDB, FeedEngine, rawItem, type Runtime } from "../src/index.js";
import { createAppServer } from "../src/server/index.js";
import { Scheduler } from "../src/server/scheduler.js";
process.env.PFEED_LLM_API_KEY = "";
process.env.PFEED_ENABLE_BUCK = "false";
delete process.env.PFEED_WECHAT_COMMAND;
delete process.env.PFEED_EGO_COMMAND;
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((e) => (e ? reject(e) : resolve())),
  );
}
const runtime: Runtime = {
  fetch: globalThis.fetch,
  command: async () => {
    throw new Error("not installed");
  },
};
async function fixture(
  fn: (ctx: {
    db: FeedDB;
    base: string;
    source: string;
    app: ReturnType<typeof createAppServer>;
  }) => Promise<void>,
  accessToken?: string,
) {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-server-"));
  const db = new FeedDB(join(dir, "feed.sqlite"));
  mkdirSync(join(dir, "static"));
  writeFileSync(join(dir, "static/index.html"), "<html>reading room</html>");
  writeFileSync(join(dir, "static/test.css"), "body{}");
  writeFileSync(
    join(dir, "static/manifest.webmanifest"),
    '{"name":"Raincoat Feed"}',
  );
  const mock = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      `<html><head><title>公众号实操文章</title></head><body><h1 id="activity-name">公众号实操文章</h1><div id="js_name">本地公众号</div><div id="js_content"><p>${"这篇文章介绍 Agent 实现步骤与实验数据，示例提供详细代码。".repeat(40)}</p></div></body></html>`,
    );
  });
  const source = await listen(mock);
  const app = createAppServer({
    db,
    runtime,
    staticDir: join(dir, "static"),
    enableScheduler: false,
    accessToken,
  });
  const base = await listen(app);
  try {
    await fn({ db, base, source, app });
  } finally {
    await app.shutdown();
    await close(mock);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
async function json(
  base: string,
  path: string,
  data?: unknown,
  method = data === undefined ? "GET" : "POST",
  headers: Record<string, string> = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return { status: res.status, data: await res.json() };
}
function seed(
  db: FeedDB,
  name: string,
  score: number,
  tier: "featured" | "candidate" | "filtered",
  date: string,
  manual = 0,
  topic = "manual",
) {
  return db.insertItem(
    {
      ...rawItem({
        title: name,
        body_markdown: `正文 ${name}`,
        canonical_url: `https://example.com/${name}`,
      }),
      published_at: date,
    },
    {
      topic_id: topic,
      channel: "rss",
      fetch_mode: "api",
      source_label: "常驻源 · test",
      is_manual_ingest: manual,
    },
    {
      score,
      score_tier: tier,
      score_reason: "测试依据",
      scoring_mode: "heuristic",
      scored_at: new Date().toISOString(),
      summary_one_liner: `摘要 ${name}`,
      key_points_json: '["要点"]',
      human_anchor: "",
    },
  );
}
test("HTTP health, briefing, ingest, parsed article and duplicate unread recovery", async () =>
  fixture(async ({ db, base, source }) => {
    assert.equal((await json(base, "/api/health")).data.ok, true);
    assert.equal((await json(base, "/api/topics")).data[0].id, "manual");
    const doctor = await json(base, "/api/doctor");
    assert.equal(doctor.data.backends.rss.available, true);
    assert.equal(doctor.data.backends.opencli.installed, false);
    const topic = db.upsertTopic({ name: "工程" });
    const first = await json(base, "/api/ingest/url", {
      url: source + "/article",
      topicId: topic.id,
      note: "稍后读",
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.duplicate, false);
    assert.match(first.data.item.body_markdown, /实现步骤/);
    assert.ok(Array.isArray(first.data.item.key_points));
    assert.ok(Array.isArray(first.data.item.media_urls));
    db.setItemState(first.data.item.id, {
      is_read: true,
      is_dismissed: true,
      dismiss_reason: "偏题",
    });
    const second = await json(base, "/api/ingest/url", {
      url: source + "/article",
    });
    assert.equal(second.data.duplicate, true);
    assert.equal(second.data.item.id, first.data.item.id);
    assert.equal(second.data.item.is_read, 0);
    assert.equal(second.data.item.is_dismissed, 0);
    assert.equal(second.data.item.topic_id, topic.id);
    assert.equal((await json(base, "/api/feed?manualOnly=1")).data.length, 1);
    const detail = await json(base, "/api/items/" + first.data.item.id);
    assert.equal(detail.data.title, "公众号实操文章");
    assert.equal(typeof detail.data.engagement, "object");
    const brief = await json(base, "/api/briefing");
    assert.equal(brief.data.counts.manualUnread, 1);
    assert.equal(brief.data.counts.totalUnread, 1);
    assert.match(brief.data.scoringRule, /70/);
    assert.equal(
      (await json(base, "/api/ingest/url", { url: "javascript:alert(1)" }))
        .status,
      400,
    );
    assert.equal(
      (await json(base, "/api/ingest/url", { url: source, topicId: "missing" }))
        .status,
      400,
    );
    assert.equal((await json(base, "/api/items/missing")).status, 404);
  }));
test("Feed filtering, scoring/time order, pagination and consumption feedback", async () =>
  fixture(async ({ db, base }) => {
    const topic = db.upsertTopic({ name: "代码" });
    const a = seed(
        db,
        "older",
        95,
        "featured",
        "2026-01-01T00:00:00Z",
        0,
        topic.id,
      ),
      b = seed(
        db,
        "newer",
        75,
        "featured",
        "2026-02-01T00:00:00Z",
        1,
        topic.id,
      ),
      c = seed(db, "candidate", 55, "candidate", "2026-03-01T00:00:00Z"),
      d = seed(db, "filtered", 20, "filtered", "2026-04-01T00:00:00Z");
    assert.deepEqual(
      (await json(base, "/api/feed?sort=score")).data.map((i: any) => i.id),
      [a.id, b.id],
    );
    assert.deepEqual(
      (await json(base, "/api/feed?sort=latest")).data.map((i: any) => i.id),
      [b.id, a.id],
    );
    assert.equal(
      (await json(base, "/api/feed?tier=candidate")).data[0].id,
      c.id,
    );
    assert.equal((await json(base, "/api/feed?tier=all")).data.length, 4);
    assert.equal(
      (await json(base, "/api/feed?tier=all&manualOnly=1")).data.length,
      3,
    );
    assert.equal(
      (await json(base, `/api/feed?topic=${topic.id}`)).data.length,
      2,
    );
    assert.equal(
      (await json(base, "/api/feed?tier=all&q=正文%20filtered")).data[0].id,
      d.id,
    );
    assert.equal(
      (await json(base, "/api/feed?tier=all&q=older")).data[0].id,
      a.id,
    );
    assert.equal(
      (await json(base, "/api/feed?limit=1&offset=1")).data[0].id,
      b.id,
    );
    assert.equal((await json(base, "/api/feed?sort=bad")).status, 400);
    assert.equal((await json(base, "/api/feed?limit=abc")).status, 400);
    assert.equal(
      (
        await json(
          base,
          `/api/items/${a.id}/state`,
          { is_read: true, is_bookmarked: true },
          "PATCH",
        )
      ).status,
      200,
    );
    assert.equal((await json(base, "/api/feed?unread=1")).data.length, 1);
    assert.equal((await json(base, "/api/feed?bookmarked=1")).data[0].id, a.id);
    await json(base, `/api/items/${c.id}/state`, { promote: true }, "PATCH");
    assert.equal(db.item(c.id)?.score_tier, "featured");
    await json(
      base,
      `/api/items/${b.id}/state`,
      { is_dismissed: true, dismiss_reason: "软广营销" },
      "PATCH",
    );
    assert.equal(db.recentFeedback(topic.id)[0].reason_tag, "软广营销");
    assert.equal((await json(base, "/api/feed?tier=all")).data.length, 3);
    assert.equal(
      (await json(base, `/api/items/${a.id}/state`, { is_read: 1 }, "PATCH"))
        .status,
      400,
    );
  }));
test("Manual history includes read articles across topics unless unread is requested", async () =>
  fixture(async ({ db, base }) => {
    const topic = db.upsertTopic({ name: "手动收藏归属主题" });
    const read = seed(
      db,
      "manual-read",
      75,
      "featured",
      "2026-01-01T00:00:00Z",
      1,
      topic.id,
    );
    const unread = seed(
      db,
      "manual-unread",
      80,
      "featured",
      "2026-02-01T00:00:00Z",
      1,
      topic.id,
    );
    seed(db, "automatic", 90, "featured", "2026-03-01T00:00:00Z", 0, topic.id);
    await json(base, `/api/items/${read.id}/state`, { is_read: true }, "PATCH");
    const history = await json(
      base,
      "/api/feed?manualOnly=1&tier=all&sort=latest",
    );
    assert.equal(history.status, 200);
    assert.deepEqual(
      history.data.map((item: any) => item.id),
      [unread.id, read.id],
    );
    assert.equal(history.data[1].is_read, 1);
    const pending = await json(
      base,
      "/api/feed?manualOnly=1&tier=all&unread=1",
    );
    assert.deepEqual(
      pending.data.map((item: any) => item.id),
      [unread.id],
    );
  }));
test("Jobs execution ledger, enable, delete preserves articles and low SNR", async () =>
  fixture(async ({ db, base }) => {
    const job = db.upsertJob({
      name: "测试源",
      topic_id: "manual",
      channel: "rss",
      fetch_mode: "api",
      target_type: "source_pool",
      config: { url: "https://example.com/feed", summaryIsBody: true },
    });
    // Inject a fully local collector; no public requests or CLI commands.
    const engine = new FeedEngine(db, runtime, {
      rss: {
        scan: async () => ({
          items: [
            rawItem({
              canonical_url: "https://example.com/job-article",
              title: "测试抓取",
              body_markdown: "详细实现步骤 ".repeat(80),
            }),
          ],
        }),
      },
    });
    const app = createAppServer({ db, engine, enableScheduler: false });
    const local = await listen(app);
    try {
      const run = await json(local, `/api/jobs/${job.id}/run`, {});
      assert.equal(run.data.result.ok, true);
      assert.equal(run.data.result.stats.ingested, 1);
      const jobs = (await json(local, "/api/jobs")).data;
      assert.equal(jobs[0].recentRuns.length, 1);
      assert.equal(jobs[0].lastRun.status, "ok");
      assert.ok(jobs[0].nextRunAt);
      assert.equal(
        (await json(local, `/api/jobs/${job.id}/runs`)).data.length,
        1,
      );
      assert.equal(
        (await json(local, `/api/jobs/${job.id}`, { enabled: false }, "PATCH"))
          .data.enabled,
        false,
      );
      assert.equal(
        (await json(local, `/api/jobs/${job.id}`, { enabled: true }, "PATCH"))
          .data.enabled,
        true,
      );
      assert.equal(
        (
          await json(
            local,
            `/api/jobs/${job.id}`,
            { name: "not allowed" },
            "PATCH",
          )
        ).status,
        400,
      );
      db.sql
        .prepare(
          "UPDATE job_runs SET ingested_count=25,featured_count=0 WHERE job_id=?",
        )
        .run(job.id);
      assert.equal(
        (await json(local, "/api/jobs")).data[0].lowSnrWarning,
        true,
      );
      assert.equal(
        (await json(local, `/api/jobs/${job.id}`, undefined, "DELETE")).status,
        200,
      );
      assert.equal(db.jobsWithRuns().length, 0);
      assert.equal(db.feed({ tier: "all" })[0].source_job_id, null);
    } finally {
      await app.shutdown();
    }
  }));
test("Access token, static files, SPA fallback and malformed JSON", async () =>
  fixture(async ({ base }) => {
    assert.equal((await json(base, "/api/health")).status, 200);
    assert.equal((await json(base, "/api/topics")).status, 401);
    assert.equal(
      (
        await json(base, "/api/topics", undefined, "GET", {
          "X-PFeed-Token": "secret",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await json(base, "/api/topics", undefined, "GET", {
          Authorization: "Bearer secret",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await json(base, "/api/topics", undefined, "GET", {
          Authorization: "Bearer wrong",
        })
      ).status,
      401,
    );
    const indexRes = await fetch(base + "/clip?url=hello");
    assert.match(await indexRes.text(), /reading room/);
    assert.match(
      indexRes.headers.get("content-security-policy") ?? "",
      /connect-src 'self' http: https:/,
    );
    const manifestRes = await fetch(base + "/manifest.webmanifest");
    assert.equal(manifestRes.status, 200);
    assert.equal(
      manifestRes.headers.get("content-type"),
      "application/manifest+json; charset=utf-8",
    );
    assert.equal(await (await fetch(base + "/test.css")).text(), "body{}");
    const bad = await fetch(base + "/api/ingest/url", {
      method: "POST",
      headers: { "X-PFeed-Token": "secret" },
      body: "invalid",
    });
    assert.equal(bad.status, 400);
  }, "secret"));
test("Scheduler due interval, disabled jobs, failed run interval, shared concurrency and graceful drain", async () => {
  const db = new FeedDB(":memory:");
  const job = db.upsertJob({
    name: "定时",
    topic_id: "manual",
    channel: "rss",
    fetch_mode: "api",
    target_type: "source_pool",
    schedule_minutes: 60,
    config: { url: "https://example.com/feed", summaryIsBody: true },
  });
  const disabled = db.upsertJob({
    name: "暂停",
    enabled: false,
    topic_id: "manual",
    channel: "rss",
    fetch_mode: "api",
    target_type: "source_pool",
    config: { url: "https://example.com/disabled", summaryIsBody: true },
  });
  let count = 0,
    release: () => void = () => {};
  let gated = false;
  const engine = new FeedEngine(db, runtime, {
    rss: {
      scan: async () => {
        count++;
        if (gated)
          await new Promise<void>((r) => {
            release = r;
          });
        return { items: [] };
      },
    },
  });
  const scheduler = new Scheduler(db, engine);
  try {
    await scheduler.tick();
    assert.equal(count, 1);
    assert.equal(db.jobRuns(job.id)[0].trigger, "scheduled");
    assert.equal(db.jobRuns(disabled.id).length, 0);
    await scheduler.tick();
    assert.equal(count, 1);
    await scheduler.tick(Date.now() + 61 * 60000);
    assert.equal(count, 2);
    db.sql
      .prepare("UPDATE job_runs SET status='upstream_error' WHERE job_id=?")
      .run(job.id);
    await scheduler.tick();
    assert.equal(count, 2);
    gated = true;
    const pending = scheduler.run(job.id);
    await new Promise((r) => setImmediate(r));
    await assert.rejects(scheduler.run(job.id), /正在运行/);
    await scheduler.tick(Date.now() + 120 * 60000);
    assert.equal(count, 3);
    let stopped = false;
    const drain = scheduler.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(stopped, false);
    release();
    await pending;
    await drain;
    assert.equal(stopped, true);
    await assert.rejects(scheduler.run(job.id), /停止/);
  } finally {
    await scheduler.stop();
    db.close();
  }
});

test("HTTP manual runs share scheduler lock and reject deletion while active", async () => {
  const db = new FeedDB(":memory:");
  const job = db.upsertJob({
    name: "阻塞测试",
    topic_id: "manual",
    channel: "rss",
    fetch_mode: "api",
    target_type: "source_pool",
    config: { url: "https://example.com/feed", summaryIsBody: true },
  });
  let release: () => void = () => {},
    entered: () => void = () => {};
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const engine = new FeedEngine(db, runtime, {
    rss: {
      scan: async () => {
        entered();
        await new Promise<void>((r) => {
          release = r;
        });
        return { items: [] };
      },
    },
  });
  const app = createAppServer({ db, engine, enableScheduler: false });
  const base = await listen(app);
  try {
    const first = json(base, `/api/jobs/${job.id}/run`, {});
    await ready;
    assert.equal((await json(base, `/api/jobs/${job.id}/run`, {})).status, 409);
    assert.equal(
      (await json(base, `/api/jobs/${job.id}`, undefined, "DELETE")).status,
      409,
    );
    await app.scheduler.tick(Date.now() + 100000000);
    assert.equal(db.jobRuns(job.id).length, 0);
    release();
    assert.equal((await first).data.result.ok, true);
    assert.equal(db.jobRuns(job.id).length, 1);
  } finally {
    release();
    await app.shutdown();
    db.close();
  }
});

test("All workflow/settings routes require the existing access token", async () =>
  fixture(async ({ base }) => {
    for (const [method, path, data] of [
      ["GET", "/api/settings", undefined],
      ["GET", "/api/settings/dsh-models", undefined],
      ["PATCH", "/api/settings", { agent_provider: "codex" }],
      ["POST", "/api/settings/test-agent", {}],
      ["GET", "/api/workflows/drafts", undefined],
      ["POST", "/api/workflows/drafts", {}],
      ["GET", "/api/workflows/drafts/example", undefined],
      ["POST", "/api/workflows/drafts/example", {}],
      ["POST", "/api/workflows/drafts/example/commit", {}],
      ["POST", "/api/workflows/propose", { prompt: "test" }],
      ["POST", "/api/workflows/commit", {}],
      ["POST", "/api/workflows/run", { topicId: "manual" }],
      ["POST", "/api/jobs/any/repair", {}],
    ] as const) {
      assert.equal(
        (await json(base, path, data, method)).status,
        401,
        method + " " + path,
      );
    }
    const settings = await json(base, "/api/settings", undefined, "GET", {
      "X-PFeed-Token": "secret",
    });
    assert.equal(settings.status, 200);
    assert.equal(settings.data.providers.length, 6);
    assert.equal(
      (
        await json(base, "/api/settings", { apiKey: "leak" }, "PATCH", {
          "X-PFeed-Token": "secret",
        })
      ).status,
      400,
    );
  }, "secret"));

test("HTTP create/refine/commit/run/repair/apply closes the loop using local RSS and mock CLI", async () => {
  const db = new FeedDB(":memory:");
  let agentCalls = 0,
    proposalOutput: unknown,
    sourceBase = "";
  const source = createServer((req, res) => {
    res.setHeader("Content-Type", "application/rss+xml");
    const prefix = req.url === "/fixed" ? "fixed" : "initial";
    res.end(
      '<rss version="2.0"><channel><title>offline</title>' +
        Array.from(
          { length: 5 },
          (_, i) =>
            "<item><title>本地真实 " +
            prefix +
            i +
            "</title><link>" +
            sourceBase +
            "/" +
            prefix +
            i +
            "</link><description>实现步骤与实验数据</description></item>",
        ).join("") +
        "</channel></rss>",
    );
  });
  sourceBase = await listen(source);
  const invoked: string[] = [];
  const runtime: Runtime = {
    fetch,
    command: async (file, args) => {
      invoked.push(file);
      assert.notEqual(file, "buck");
      if (args[0] === "--version") {
        if (file === "codex") return "version";
        throw new Error("missing");
      }
      agentCalls++;
      if (args.at(-1)?.includes("连接探测")) return '{"ok":true}';
      return JSON.stringify(proposalOutput);
    },
  };
  const app = createAppServer({ db, runtime, enableScheduler: false });
  const base = await listen(app);
  const request = {
    name: "RSS",
    topic_id: "$topic",
    channel: "rss",
    fetch_mode: "api",
    target_type: "source_pool",
    config: { url: sourceBase + "/feed", summaryIsBody: true },
  };
  const oldKey = process.env.PFEED_LLM_API_KEY;
  process.env.PFEED_LLM_API_KEY = "offline-private-key";
  try {
    const health = await json(base, "/api/doctor");
    assert.equal(health.data.backends.buck_dispatch.enabled, false);
    assert.ok(!invoked.includes("buck"));
    let settings = await json(base, "/api/settings");
    assert.equal(settings.data.agent_provider, "codex");
    assert.ok(!JSON.stringify(settings.data).includes("offline-private-key"));
    settings = await json(
      base,
      "/api/settings",
      { agent_provider: "codex", agent_model: "test-model" },
      "PATCH",
    );
    assert.equal(settings.data.agent_model, "test-model");
    assert.equal(
      (await json(base, "/api/settings", { agent_provider: "buck" }, "PATCH"))
        .status,
      400,
    );
    assert.equal(
      (await json(base, "/api/settings/test-agent", { provider: "codex" })).data
        .ok,
      true,
    );
    const dshSettings = await json(
      base,
      "/api/settings",
      { agent_provider: "dsh" },
      "PATCH",
    );
    assert.equal(dshSettings.data.agent_provider, "dsh");
    assert.ok(
      dshSettings.data.providers.some(
        (p: { provider: string }) => p.provider === "dsh",
      ),
    );
    assert.equal(
      (await json(base, "/api/settings/test-agent", {})).data.ok,
      true,
    );
    await json(base, "/api/settings", { agent_provider: "codex" }, "PATCH");
    assert.equal(
      (await json(base, "/api/settings/test-agent", { provider: "unknown" }))
        .status,
      400,
    );
    const afterTest = agentCalls;
    assert.equal(
      (await json(base, "/api/workflows/propose", { prompt: "" })).status,
      400,
    );
    proposalOutput = {
      topic: { name: "离线工程", intent_description: "实现步骤" },
      jobs: [request],
    };
    const proposed = await json(base, "/api/workflows/propose", {
      prompt: "每天阅读工程实践",
    });
    assert.equal(proposed.status, 200);
    assert.equal(agentCalls, afterTest + 1);
    assert.equal(proposed.data.previews[0].titles.length, 5);
    assert.equal(db.jobsWithRuns().length, 0);
    // Refine a new topic that is deliberately not yet persisted.
    proposalOutput = {
      ...proposed.data.plan,
      jobs: [{ ...proposed.data.plan.jobs[0], schedule_minutes: 120 }],
    };
    const refined = await json(base, "/api/workflows/propose", {
      prompt: "每天阅读工程实践",
      previousPlan: proposed.data.plan,
      feedback: "改为每两小时",
    });
    assert.equal(refined.status, 200);
    const committed = await json(
      base,
      "/api/workflows/commit",
      refined.data.plan,
    );
    assert.equal(committed.status, 200);
    const id = committed.data.jobs[0].id,
      topicId = committed.data.topicId;
    assert.equal(db.job(id)?.schedule_minutes, 120);
    assert.equal(
      (await json(base, "/api/workflows/commit", refined.data.plan)).status,
      400,
    );
    const beforeRun = agentCalls;
    const run = await json(base, "/api/workflows/run", { topicId });
    assert.deepEqual(run.data.summary, { total: 1, succeeded: 1, failed: 0 });
    assert.equal(run.data.results[0].ledger.status, "ok");
    assert.equal(agentCalls, beforeRun);
    assert.equal(
      (await json(base, "/api/workflows/run", { topicId: "missing" })).status,
      404,
    );
    assert.equal(
      (await json(base, "/api/workflows/run", { topicId, extra: 1 })).status,
      400,
    );
    db.sql
      .prepare("UPDATE job_runs SET status='auth_expired' WHERE job_id=?")
      .run(id);
    const guidance = await json(base, "/api/jobs/" + id + "/repair", {});
    assert.equal(guidance.data.kind, "guidance");
    assert.equal(agentCalls, beforeRun);
    db.sql
      .prepare("UPDATE job_runs SET status='schema_broken' WHERE job_id=?")
      .run(id);
    proposalOutput = {
      patch: { config: { url: sourceBase + "/fixed" }, schedule_minutes: 180 },
    };
    const repair = await json(base, "/api/jobs/" + id + "/repair", {
      userHint: "换到新源",
    });
    assert.equal(repair.status, 200);
    assert.equal(repair.data.kind, "proposal");
    assert.equal(db.job(id)?.config.url, sourceBase + "/feed");
    const applied = await json(base, "/api/jobs/" + id + "/repair", {
      apply: true,
      runNow: true,
      proposalId: repair.data.proposalId,
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.data.result.ok, true);
    assert.equal(db.job(id)?.config.url, sourceBase + "/fixed");
    assert.equal(db.jobRuns(id).length, 2);
    assert.equal(
      (
        await json(base, "/api/jobs/" + id + "/repair", {
          apply: true,
          runNow: true,
        })
      ).status,
      400,
    );
    assert.equal(
      (await json(base, "/api/jobs/missing/repair", {})).status,
      404,
    );
  } finally {
    process.env.PFEED_LLM_API_KEY = oldKey ?? "";
    await app.shutdown();
    await close(source);
    db.close();
  }
});


test("DSH catalog exposes model routes only and the saved provider reaches the probe", async () => {
  const home = mkdtempSync(join(tmpdir(), "pfeed-dsh-home-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const db = new FeedDB(":memory:");
  const app = createAppServer({
    db,
    enableScheduler: false,
    runtime: {
      fetch,
      command: async (_file, args) => {
        if (args.includes("--version")) return "fixture";
        const patch = JSON.parse(readFileSync(args[args.indexOf("--patch") + 1], "utf8"));
        assert.deepEqual(patch.at(-1).insert[0].config, { provider: "second", model: "same-model" });
        assert.deepEqual(Object.keys(patch.find((row: {id: string}) => row.id === "llm-pi-ai").config.providers), ["second"]);
        return JSON.stringify({ type: "final", reason: { kind: "completed" }, text: "{\"ok\":true}" });
      },
    },
  });
  const base = await listen(app);
  try {
    for (const profile of ["desktop", "web"]) {
      const dir = join(home, "profiles", profile);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "cordis.patch.yml"), `
- id: llm-pi-ai
  config:
    providers:
      ${profile === "desktop" ? "second" : "first"}:
        apiKeyEnv: PRIVATE_KEY_REFERENCE
        headers:
          Authorization: private-fixture
        models:
          - id: same-model
`);
    }
    const { status, data } = await json(base, "/api/settings/dsh-models");
    assert.equal(status, 200);
    assert.deepEqual(data.models, [
      { provider: "first", providerName: "first", id: "same-model", name: "same-model" },
      { provider: "second", providerName: "second", id: "same-model", name: "same-model" },
    ]);
    assert.doesNotMatch(JSON.stringify(data), /private-fixture|PRIVATE_KEY_REFERENCE/);
    const settings = await json(base, "/api/settings", {
      agent_provider: "dsh", agent_model: "same-model", agent_model_provider: "second",
    }, "PATCH");
    assert.equal(settings.data.agent_model_provider, "second");
    assert.equal((await json(base, "/api/settings/test-agent", {})).data.ok, true);
    assert.equal((await json(base, "/api/settings", { agent_model: "" }, "PATCH")).data.agent_model_provider, "");
  } finally {
    await app.shutdown();
    db.close();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});


test("workflow drafts outlive the request and restart, and confirm only once after successful preview", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-drafts-"));
  const path = join(dir, "feed.sqlite");
  const prompt = "持续收集给定 RSS";
  const job = {
    name: "Sources",
    topic_id: "$topic",
    channel: "rss",
    fetch_mode: "api",
    target_type: "source_pool",
    config: { url: "https://example.com/source.xml" },
  };
  let modelCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fixtureRuntime: Runtime = {
    fetch: async (input) => {
      if (String(input).includes("example.com"))
        return new Response('<rss><channel><item><title>Real preview title</title><link>https://example.com/post</link><description>Article body</description></item></channel></rss>');
      throw new Error("no local browser");
    },
    command: async (_file, args) => {
      if (args.includes("--version")) return "fixture";
      modelCalls++;
      await gate;
      return JSON.stringify({ topic: { name: "RSS draft" }, jobs: [job] });
    },
  };
  let db = new FeedDB(path);
  let app = createAppServer({ db, runtime: fixtureRuntime, enableScheduler: false });
  let base = await listen(app);
  let stopped = false;
  const waitForPreview = async (draftPath: string) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const response = await json(base, draftPath);
      if (response.data.status !== "running") return response.data;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("workflow preview did not complete");
  };
  try {
    assert.equal((await json(base, "/api/workflows/drafts", { prompt: "" })).status, 400);
    const submitted = await json(base, "/api/workflows/drafts", { prompt });
    assert.equal(submitted.status, 202);
    assert.equal(submitted.data.status, "running");
    const id = submitted.data.id;
    const draftPath = "/api/workflows/drafts/" + id;
    const inAnotherClient = (await json(base, "/api/workflows/drafts")).data;
    assert.deepEqual(inAnotherClient.map(({ id, prompt, status }: Record<string, string>) => ({ id, prompt, status })), [
      { id, prompt, status: "running" },
    ]);
    assert.equal((await json(base, draftPath, {})).status, 409);
    assert.equal((await json(base, draftPath + "/commit", {})).status, 409);
    assert.equal(db.jobsWithRuns().length, 0);

    release();
    await app.shutdown();
    stopped = true;
    db.close();
    db = new FeedDB(path);
    db.sql.prepare(
      "INSERT INTO workflow_drafts(id,prompt,status,mode,worker_pid,updated_at) VALUES('interrupted','可恢复的需求','running','compile',?,?)",
    ).run(2147483647, Date.now());
    app = createAppServer({ db, runtime: fixtureRuntime, enableScheduler: false });
    base = await listen(app);
    stopped = false;
    const completed = (await json(base, draftPath)).data;
    assert.equal(completed.status, "ready");
    const interrupted = (await json(base, "/api/workflows/drafts/interrupted")).data;
    assert.equal(interrupted.status, "failed");
    assert.equal(interrupted.prompt, "可恢复的需求");
    assert.match(interrupted.error, /编译中断/);
    assert.deepEqual(completed.proposal.previews[0].titles, ["Real preview title"]);
    assert.equal(modelCalls, 1);

    db.sql.prepare("UPDATE workflow_drafts SET verified_until=? WHERE id=?").run(Date.now() - 1000, id);
    assert.equal((await json(base, draftPath + "/commit", {})).status, 409);
    assert.equal((await json(base, draftPath, {})).status, 202);
    assert.equal((await waitForPreview(draftPath)).status, "ready");
    assert.equal(modelCalls, 1, "rechecking persisted config should not reopen the model");

    const accepts = await Promise.all([
      json(base, draftPath + "/commit", {}),
      json(base, draftPath + "/commit", {}),
    ]);
    assert.deepEqual(accepts.map((entry) => entry.status).sort(), [200, 404]);
    assert.equal(db.jobsWithRuns().length, 1);
    assert.deepEqual((await json(base, "/api/workflows/drafts")).data.map((entry: { id: string }) => entry.id), ["interrupted"]);
  } finally {
    release();
    if (!stopped) await app.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workflow catalog and structured-only draft/proposal enforce selections despite agent and patch drift",async()=>{
 const db=new FeedDB(":memory:");
 let calls=0;
 const model={name:"ignored",channel:"v2ex",fetch_mode:"api",topic_id:"$topic",config:{},target_type:"source_pool",schedule_minutes:90};
 const captured:string[]=[];
 const app=createAppServer({db,enableScheduler:false,runtime:{
 fetch:async url=>{
 if(String(url).includes("/json/version"))throw Error("offline");
 assert.match(String(url),/hn.algolia.com/);
 calls++;
 if(calls===1)return Response.json({unexpected:true});
 return Response.json({hits:[{objectID:"7",author:"Al",title:"Topic",story_text:"short"}]});
 },
 command:async(bin,args)=>{
 if(args[0]==="--version"){
 if(bin==="codex"||bin==="opencli")return "installed";
 throw Error("missing");
 }
 const prompt=args.at(-1)!;captured.push(prompt);
 return JSON.stringify(prompt.includes('"failures"')?{patches:[{index:0,job:model}]}:{topic:{name:"daily"},jobs:[model]});
 }
 }});
 const base=await listen(app);
 try{
 const response=await json(base,"/api/workflows/catalog");
 assert.equal(response.status,200);assert.deepEqual(response.data.curatedSources,[]);
 const channels=response.data.groups.flatMap((g:any)=>g.channels);
 assert.deepEqual(channels.map((c:any)=>c.id),["media_blog","xiaoyuzhou","podcast","hacker_news","v2ex","reddit","twitter","xiaohongshu"]);
 assert.deepEqual(channels.at(-1).methods.map((m:any)=>m.ready),[false,false,true]);
 const structured={schedule:{mode:"daily",times:["08:00","20:00"]},channels:[{channel:"hacker_news",method:"api",targets:["ask"]}]};
 for(const route of ["propose","drafts"]){
 const invalid=await json(base,"/api/workflows/"+route,{structured:{channels:[{channel:"rss"}]}});
 assert.equal(invalid.status,400);
 }
 const p=await json(base,"/api/workflows/propose",{structured});
 assert.equal(p.status,200,JSON.stringify(p.data));assert.equal(calls,2);assert.match(captured[0],/08:00/);
 const [job]=p.data.plan.jobs;
 assert.equal(job.channel,"hacker_news");assert.equal(job.config.feed,"ask");assert.equal(job.schedule_mode,"daily");assert.deepEqual(job.schedule_times,structured.schedule.times);
 assert.equal(p.data.previews[0].samples[0].author,"Al");assert.equal(db.jobs().length,0);
 const draft=await json(base,"/api/workflows/drafts",{structured});
 assert.equal(draft.status,202);assert.match(draft.data.prompt,/Hacker News/);
 const get=await json(base,"/api/workflows/drafts/"+draft.data.id);
 assert.deepEqual(get.data.structured,structured);
 assert.equal(db.one<any>("SELECT structured_json FROM workflow_drafts").structured_json,JSON.stringify(structured));
 }finally{await app.shutdown();db.close()}
});

test("HTTP /api/ingest/url preserves needs_local_action card on auth_expired and POST /api/items/:id/retry recovers to ready", async () => {
  const db = new FeedDB(":memory:");
  let verified = false;
  const blockedHtml =
    '<html><head><title>环境异常</title></head><body><div id="js_verify">请完成验证</div></body></html>';
  const okHtml =
    '<html><head><title>验证后的公众号全文</title></head><body><h1 id="activity-name">验证后的公众号全文</h1><span id="js_name">工程频道</span><div id="js_content"><p>刷新登录态后通过一键重试成功拿到正文内容。</p></div><script>var ct = "1735459200";</script></body></html>';
  const mockRuntime: Runtime = {
    allowBuck: false,
    fetch: async () => new Response(verified ? okHtml : blockedHtml),
    command: async () =>
      "__PFEED_JSON__" + JSON.stringify({ html: verified ? okHtml : blockedHtml }),
  };
  const app = createAppServer({
    db,
    runtime: mockRuntime,
    enableScheduler: false,
    accessToken: "retry-secret",
  });
  const base = await listen(app);
  const auth = { "X-PFeed-Token": "retry-secret" };
  try {
    // Retry endpoint requires token
    assert.equal(
      (await json(base, "/api/items/nonexistent/retry", {}, "POST")).status,
      401,
    );
    assert.equal(
      (await json(base, "/api/items/nonexistent/retry", {}, "POST", auth)).status,
      404,
    );

    const shareCopy =
      "分享一篇公众号文章：https://mp.weixin.qq.com/s/spec-a-demo?scene=21，打开微信查看！";
    const failed = await json(
      base,
      "/api/ingest/url",
      { text: shareCopy },
      "POST",
      auth,
    );
    assert.equal(failed.status, 200);
    assert.equal(failed.data.ok, true);
    assert.equal(failed.data.status, "needs_local_action");
    assert.equal(failed.data.ingest_status, "needs_local_action");
    assert.equal(failed.data.failureCode, "auth_expired");
    assert.equal(failed.data.item.raw_share_text, shareCopy);
    assert.equal(failed.data.item.ingest_status, "needs_local_action");
    assert.equal(failed.data.item.failure_code, "auth_expired");

    // Retry succeeds after verification is cleared
    verified = true;
    const retried = await json(
      base,
      `/api/items/${failed.data.item.id}/retry`,
      {},
      "POST",
      auth,
    );
    assert.equal(retried.status, 200);
    assert.equal(retried.data.ok, true);
    assert.equal(retried.data.status, "ready");
    assert.equal(retried.data.ingest_status, "ready");
    assert.equal(retried.data.failureCode, null);
    assert.equal(retried.data.failureMessage, null);
    assert.equal(retried.data.item.title, "验证后的公众号全文");
    assert.match(retried.data.item.body_markdown, /一键重试成功/);
  } finally {
    await app.shutdown();
    db.close();
  }
});
