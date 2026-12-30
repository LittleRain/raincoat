import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  FeedDB,
  FeedEngine,
  validateJobSpec,
  canonicalizeUrl,
  isoDate,
  rawItem,
  scoreItem,
  extractArticle,
  ingestUrl,
  createAdapters,
  CollectorError,
  type JobSpec,
  type Runtime,
} from "../src/index.js";
// Tests never use a developer's configured model key or browser/Agent hooks.
process.env.PFEED_LLM_API_KEY = "";
process.env.PFEED_ENABLE_BUCK = "false";
delete process.env.PFEED_EGO_COMMAND;
delete process.env.PFEED_WECHAT_COMMAND;
const exec = promisify(execFile);
const spec = (
  config: Record<string, unknown> = {},
  channel: JobSpec["channel"] = "rss",
  mode: JobSpec["fetch_mode"] = "api",
): JobSpec => ({
  name: "Test",
  topic_id: "manual",
  channel,
  fetch_mode: mode,
  target_type: "source_pool",
  config: { url: "https://example.com/feed", summaryIsBody: true, ...config },
});
const goodBody =
  "这里是一篇技术文章，包含数据、方法、实现步骤与代码示例。".repeat(40);
const article = `<!doctype html><html><head><title>Agent 实操教程</title></head><body><article><h1>Agent 实操教程</h1><p>${goodBody}</p><p>第二段具体实验数据是 42%。</p><img src="/hero.png"></article></body></html>`;
async function fixture(
  fn: (
    url: string,
    requests: { url: string; headers: Record<string, unknown> }[],
  ) => Promise<void>,
) {
  const requests: { url: string; headers: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url!, headers: req.headers });
    res.setHeader("Content-Type", "text/html");
    if (req.url?.startsWith("/feed")) {
      if (req.headers["if-none-match"] === '"v1"') {
        res.writeHead(304);
        res.end();
        return;
      }
      res.setHeader("etag", '"v1"');
      res.setHeader("last-modified", "Wed, 09 Dec 2026 00:00:00 GMT");
      res.end(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><item><guid>1</guid><title>Agent 实践</title><link>http://127.0.0.1:${(server.address() as any).port}/article?utm_source=rss</link><pubDate>${new Date().toUTCString()}</pubDate><description><![CDATA[<p>${goodBody}</p>]]></description></item></channel></rss>`,
      );
    } else if (req.url === "/atom")
      res.end(
        `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>atom1</id><title>Atom</title><link href="https://example.com/atom"/><updated>bad-time</updated><content type="html">&lt;p&gt;Atom content&lt;/p&gt;</content></entry></feed>`,
      );
    else if (req.url === "/bad") res.end("<html>changed upstream</html>");
    else if (req.url === "/limit") {
      res.writeHead(429);
      res.end("rate limited");
    } else if (req.url === "/auth") {
      res.writeHead(401);
      res.end("login");
    } else if (req.url === "/list")
      res.end(
        '<html><body><div class="post"><a href="/article?utm_source=list">An article</a><time datetime="2026-12-01"></time></div></body></html>',
      );
    else if (req.url?.startsWith("/api/topics"))
      res.end(
        JSON.stringify([
          {
            id: 1,
            title: "Agent 教程",
            url: "https://v2ex.com/t/1",
            created: 1700000000,
            content: "实际内容",
            member: { username: "a" },
            replies: 3,
          },
          {
            id: 2,
            title: "广告",
            url: "https://v2ex.com/t/2",
            content: "扫码",
          },
        ]),
      );
    else if (req.url?.startsWith("/reddit"))
      res.end(
        JSON.stringify({
          data: {
            children: [
              {
                data: {
                  id: "1",
                  permalink: "/r/test/comments/1",
                  title: "A post",
                  created_utc: 1700000000,
                  selftext: "body",
                  score: 4,
                },
              },
            ],
          },
        }),
      );
    else res.end(article);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await fn(`http://127.0.0.1:${(server.address() as any).port}`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}
test("SQLite migration is idempotent, constraints and persistence hold", () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-"));
  try {
    const db = new FeedDB(join(dir, "feed.sqlite"));
    db.migrate();
    assert.equal(db.topics().length, 1);
    assert.equal(db.all("SELECT * FROM schema_migrations").length, 5);
    db.upsertTopic({ id: "ai", name: "AI", intent_description: "Agent" });
    assert.throws(() => db.upsertJob(spec({ unknown: 1 })), /Unknown/);
    const job = db.upsertJob({ ...spec(), topic_id: "ai" });
    assert.equal(job.schedule_minutes, 360);
    db.close();
    const reopened = new FeedDB(join(dir, "feed.sqlite"));
    assert.equal(reopened.job(job.id)?.topic_id, "ai");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("whitelist rejects unknown top-level/config fields, missing and illegal values", () => {
  assert.deepEqual(validateJobSpec(spec()), []);
  for (const s of [
    { ...spec(), oops: 1 },
    spec({ oops: 1 }),
    spec({ maxDetailFetches: -1 }),
    spec({ url: "file:///etc/passwd" }),
    { ...spec(), enabled: "yes" },
    { ...spec(), config: [] },
    { ...spec(), channel: "bogus" },
    spec({ summaryIsBody: "false" }),
    { ...spec(), schedule_minutes: 0 },
    { ...spec(), config: {} },
  ])
    assert.ok(validateJobSpec(s).length, JSON.stringify(s));
  for (const s of [
    {
      ...spec(),
      channel: "twitter",
      fetch_mode: "api",
      config: { query: "AI" },
    },
    {
      ...spec(),
      channel: "twitter",
      fetch_mode: "skill",
      config: { query: "AI", account: "a" },
    },
    { ...spec(), channel: "v2ex", config: { feed: "node" } },
    { ...spec(), channel: "reddit", config: { subreddit: "../x" } },
    {
      ...spec(),
      channel: "wechat",
      fetch_mode: "skill",
      config: { query: "AI" },
    },
  ])
    assert.ok(validateJobSpec(s).length);
});
test("URL normalization and timestamps preserve content identity", () => {
  assert.equal(
    canonicalizeUrl(
      "https://EXAMPLE.com/a?utm_source=x&b=2&fbclid=q&ref=x&a=1#hi",
    ),
    "https://example.com/a?a=1&b=2",
  );
  assert.equal(
    canonicalizeUrl(
      "https://mp.weixin.qq.com/s?__biz=abc&mid=1&idx=2&sn=xyz&scene=2&from=timeline",
    ),
    "https://mp.weixin.qq.com/s?__biz=abc&mid=1&idx=2&sn=xyz",
  );
  assert.equal(
    canonicalizeUrl("https://mp.weixin.qq.com/s/short"),
    "https://mp.weixin.qq.com/s/short",
  );
  assert.equal(isoDate("bad"), null);
  assert.equal(isoDate(1700000000), "2023-11-14T22:13:20.000Z");
  assert.throws(() => canonicalizeUrl("javascript:alert(1)"));
});
test("RSS dry run is read-only, real run commits scored items and full ledger, ETag 304 skips", async () =>
  fixture(async (url, requests) => {
    const db = new FeedDB(":memory:"),
      engine = new FeedEngine(db);
    const s = spec({ url: url + "/feed" });
    const preview = await engine.dryRunJob(s);
    assert.equal(preview.ok, true, preview.error);
    assert.equal(preview.samples.length, 1);
    assert.equal(db.all("SELECT * FROM items").length, 0);
    assert.equal(db.all("SELECT * FROM job_runs").length, 0);
    assert.equal(db.jobs().length, 0);
    const job = db.upsertJob(s);
    const first = await engine.runJob(job.id);
    assert.equal(first.ok, true, first.error);
    assert.equal(first.stats.ingested, 1);
    const item = db.all<any>("SELECT * FROM items")[0];
    assert.equal(item.canonical_url, url + "/article");
    assert.equal(item.scoring_mode, "heuristic");
    assert.ok(item.score_reason);
    assert.equal(item.source_job_id, job.id);
    assert.ok(db.job(job.id)?.watermark_at);
    const second = await engine.runJob(job.id);
    assert.equal(second.notModified, true);
    assert.equal(second.stats.ingested, 0);
    assert.equal(requests.at(-1)?.headers["if-none-match"], '"v1"');
    assert.ok(requests.at(-1)?.headers["if-modified-since"]);
    const logs = db.all<any>("SELECT * FROM job_runs");
    assert.equal(logs.length, 2);
    for (const log of logs) {
      assert.equal(log.status, "ok");
      assert.ok(log.finished_at);
      assert.ok(log.duration_ms >= 0);
      assert.ok(Array.isArray(JSON.parse(log.sample_json)));
      assert.equal(log.trigger, "manual");
    }
    db.close();
  }));
test("incremental URL dedupe, equal watermarks, unknown dates and detail budget", async () => {
  const db = new FeedDB(":memory:");
  let details = 0;
  const now = new Date().toISOString();
  const rows = [
    rawItem({
      canonical_url: "https://e.test/a?utm_source=x",
      title: "A",
      published_at: now,
    }),
    rawItem({
      canonical_url: "https://e.test/a",
      title: "duplicate",
      published_at: now,
    }),
    rawItem({
      canonical_url: "https://e.test/old",
      published_at: "2000-01-01",
    }),
    rawItem({ canonical_url: "https://e.test/no-date" }),
  ];
  const runtime: Runtime = {
    fetch: async () => {
      details++;
      return new Response(article);
    },
    command: async () => "",
  };
  const engine = new FeedEngine(db, runtime, {
    rss: { scan: async () => ({ items: rows }) },
  });
  const j = db.upsertJob(spec({ summaryIsBody: false, maxDetailFetches: 1 }));
  const r = await engine.runJob(j.id);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.stats.ingested, 2);
  assert.equal(r.stats.deduped, 1);
  assert.equal(r.stats.skippedByWatermark, 1);
  assert.equal(details, 1);
  rows.push(rawItem({ canonical_url: "https://e.test/b", published_at: now }));
  const next = await engine.runJob(j.id);
  assert.equal(next.stats.ingested, 1);
  assert.equal(db.all("SELECT * FROM items").length, 3);
  db.close();
});
test("RSS Atom/WebList/V2EX/Reddit actual parsers and precise HTTP/schema errors", async () =>
  fixture(async (url) => {
    const runtime: Runtime = {
      fetch: async (input, init) => {
        const u = new URL(String(input));
        const mapped = u.hostname.includes("v2ex")
          ? url + u.pathname + u.search
          : u.hostname.includes("reddit")
            ? url + "/reddit"
            : String(input);
        return fetch(mapped, init);
      },
      command: async () => "",
    };
    const adapters = createAdapters(runtime);
    const atom = await adapters.rss.scan(spec({ url: url + "/atom" }));
    assert.equal(atom.items[0].canonical_url, "https://example.com/atom");
    assert.equal(atom.items[0].published_at, null);
    assert.match(atom.items[0].body_markdown, /Atom content/);
    const wl = await adapters.web_list.scan({
      ...spec(),
      channel: "web_list",
      config: {
        url: url + "/list",
        itemSelector: ".post",
        dateSelector: "time",
        summaryIsBody: true,
      },
    });
    assert.equal(wl.items[0].title, "An article");
    assert.equal(wl.items[0].canonical_url, url + "/article");
    assert.equal(wl.items[0].published_at, "2026-12-01T00:00:00.000Z");
    const v = await adapters.v2ex.scan({
      ...spec(),
      channel: "v2ex",
      config: { feed: "hot", keywords: ["Agent"], excludeKeywords: ["扫码"] },
    });
    assert.equal(v.items.length, 1);
    assert.equal(v.items[0].author, "a");
    assert.equal(v.items[0].published_at, "2023-11-14T22:13:20.000Z");
    const reddit = await adapters.reddit.scan({
      ...spec(),
      channel: "reddit",
      config: { subreddit: "test" },
    });
    assert.equal(reddit.items[0].engagement.score, 4);
    const db = new FeedDB(":memory:"),
      engine = new FeedEngine(db, runtime);
    for (const [path, status] of [
      ["bad", "schema_broken"],
      ["limit", "rate_limited"],
      ["auth", "auth_expired"],
    ]) {
      const j = db.upsertJob(spec({ url: url + "/" + path }));
      const r = await engine.runJob(j.id);
      assert.equal(r.status, status);
      assert.equal(
        db.one<any>("SELECT * FROM job_runs WHERE job_id=?", j.id).status,
        status,
      );
      assert.equal(r.stats.ingested, 0);
    }
    const badWeb = await engine.dryRunJob({
      ...spec(),
      channel: "web_list",
      config: { url: url + "/bad", itemSelector: ".post" },
    });
    assert.equal(badWeb.status, "schema_broken");
    db.close();
  }));
test("WeChat extractor handles title, author, time and lazy media; blocks classified", () => {
  const html =
    '<html><body><h1 id="activity-name">公众号标题</h1><span id="js_name">公众号</span><div id="js_content"><p>正文内容</p><img data-src="https://mmbiz.qpic.cn/a.jpg"></div><script>var ct = "1700000000";</script></body></html>';
  const item = extractArticle(html, "https://mp.weixin.qq.com/s/abc");
  assert.equal(item.title, "公众号标题");
  assert.equal(item.author, "公众号");
  assert.equal(item.published_at, "2023-11-14T22:13:20.000Z");
  assert.match(item.body_markdown, /正文内容/);
  assert.match(item.body_markdown, /https:\/\/mmbiz.qpic.cn\/a.jpg/);
  assert.equal(item.media_urls.length, 1);
  assert.throws(
    () =>
      extractArticle(
        "<html>环境异常，请完成验证</html>",
        "https://mp.weixin.qq.com/s/a",
      ),
    (e: any) => e.status === "auth_expired",
  );
  assert.throws(
    () => extractArticle("<html>empty</html>", "https://mp.weixin.qq.com/s/a"),
    (e: any) => e.status === "schema_broken",
  );
  const generic = extractArticle(article, "https://example.com/article");
  assert.match(generic.body_markdown, /实验数据/);
  assert.ok(generic.media_urls.includes("https://example.com/hero.png"));
});
test("manual ingest canonical duplicate revives dismissed item and always featured", async () =>
  fixture(async (url) => {
    const db = new FeedDB(":memory:");
    const first = await ingestUrl(
      { url: url + "/article?utm_source=phone", note: "稍后看" },
      db,
    );
    assert.equal(first.item.is_manual_ingest, 1);
    assert.equal(first.item.score_tier, "featured");
    assert.equal(first.item.source_label, "手动收录");
    assert.equal(first.item.topic_id, "manual");
    assert.equal(db.recentFeedback("manual").length, 1);
    db.sql
      .prepare("UPDATE items SET is_dismissed=1,is_manual_ingest=0 WHERE id=?")
      .run(first.item.id);
    const second = await ingestUrl({ url: url + "/article" }, db, {
      fetch: async () => {
        throw new Error("should not fetch duplicate");
      },
      command: async () => "",
    });
    assert.equal(second.duplicate, true);
    assert.equal(second.item.id, first.item.id);
    assert.equal(second.item.is_dismissed, 0);
    assert.equal(second.item.score_tier, "featured");
    db.close();
  }));
test("scoring deterministic fallback, negative feedback, manual protection and strict blind LLM", async () => {
  const db = new FeedDB(":memory:"),
    topic = db.upsertTopic({
      name: "Agent",
      intent_description: "Agent 实现教程",
    });
  const item = rawItem({
    canonical_url: "https://e.test",
    title: "Agent 实现教程",
    body_markdown: goodBody,
  });
  const noEnv = { env: {} };
  const a = await scoreItem(item, topic, [], noEnv),
    b = await scoreItem(item, topic, [], noEnv);
  assert.equal(a.score, b.score);
  const negative = await scoreItem(
    item,
    topic,
    [
      {
        signal: "negative",
        reason_tag: "太水没干货",
        title: "Agent",
        note: "",
      },
    ],
    noEnv,
  );
  assert.ok(negative.score < a.score);
  const manual = await scoreItem(
    {
      ...item,
      title: "广告",
      body_markdown: "扫码限时优惠立即购买",
      is_manual_ingest: 1,
    },
    topic,
    [],
    noEnv,
  );
  assert.ok(manual.score < 40);
  assert.equal(manual.score_tier, "featured");
  let body = "";
  const llm = await scoreItem(
    item,
    topic,
    [{ signal: "positive", reason_tag: "收藏", title: "Good", note: "" }],
    {
      env: {
        PFEED_LLM_API_KEY: "test",
        PFEED_LLM_MODEL: "mock",
        PFEED_LLM_BASE_URL: "http://mock/v1",
      },
      fetch: async (_u, init) => {
        body = String(init?.body);
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  score: 88,
                  reason: "内容具体",
                  oneLiner: "结论",
                  keyPoints: ["要点"],
                  humanAnchor: "编造摘录",
                }),
              },
            },
          ],
        });
      },
    },
  );
  assert.equal(llm.scoring_mode, "llm");
  assert.equal(llm.score, 88);
  assert.equal(llm.human_anchor, "");
  assert.ok(body.includes("Good"));
  assert.ok(!body.includes("canonical_url"));
  assert.ok(!body.includes("https://e.test"));
  const fallback = await scoreItem(item, topic, [], {
    env: { PFEED_LLM_API_KEY: "test", PFEED_LLM_MODEL: "mock" },
    fetch: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(fallback.scoring_mode, "heuristic");
  db.close();
});
test("skill adapters normalize output, fail clearly on auth/unavailable, browser hooks", async () => {
  const calls: string[][] = [];
  const runtime: Runtime = {
    fetch,
    command: async (file, args) => {
      calls.push([file, ...args]);
      return JSON.stringify({
        items: [
          {
            id: "1",
            url: "https://e.test/1",
            title: "Item",
            text: "body",
            created_at: "bad",
          },
        ],
      });
    },
  };
  const a = createAdapters(runtime);
  const twitter = await a.twitter.scan({
    ...spec(),
    channel: "twitter",
    fetch_mode: "skill",
    config: { query: "Agent" },
  });
  assert.equal(twitter.items[0].published_at, null);
  assert.equal(calls[0][0], "twitter-cli");
  await a.xiaohongshu.scan({
    ...spec(),
    channel: "xiaohongshu",
    fetch_mode: "skill",
    config: { query: "Agent" },
  });
  assert.deepEqual(calls[1].slice(0, 3), ["opencli", "xiaohongshu", "search"]);
  const bad = createAdapters({
    ...runtime,
    command: async () => JSON.stringify({ status: "auth_expired" }),
  });
  await assert.rejects(
    () => bad.twitter.scan({ ...spec(), config: { query: "a" } }),
    (e: any) => e.status === "auth_expired",
  );
  const empty = createAdapters({
    ...runtime,
    command: async () => JSON.stringify({ other: "changed" }),
  });
  await assert.rejects(
    () => empty.twitter.scan({ ...spec(), config: { query: "a" } }),
    (e: any) => e.status === "schema_broken",
  );
  await assert.rejects(
    () =>
      a.xiaohongshu.scan({
        ...spec(),
        fetch_mode: "browser",
        config: { query: "a" },
      }),
    (e: any) => e.status === "schema_broken",
  );
});
test("dry-run caps 10 samples and rejects invalid schema before network", async () => {
  const db = new FeedDB(":memory:");
  let calls = 0;
  const engine = new FeedEngine(db, undefined, {
    rss: {
      scan: async () => {
        calls++;
        return {
          items: Array.from({ length: 20 }, (_, i) =>
            rawItem({ canonical_url: `https://e.test/${i}` }),
          ),
        };
      },
    },
  });
  const invalid = await engine.dryRunJob(spec({ bad: true }));
  assert.equal(invalid.ok, false);
  assert.equal(calls, 0);
  const valid = await engine.dryRunJob(spec());
  assert.equal(valid.samples.length, 10);
  assert.equal(db.all("SELECT * FROM items").length, 0);
  db.close();
});
test("CLI JSON core commands smoke test against temporary SQLite and fixture HTTP", async () =>
  fixture(async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "pfeed-cli-"));
    const env = {
      ...process.env,
      PFEED_DB_PATH: join(dir, "cli.sqlite"),
      PFEED_LLM_API_KEY: "",
    };
    const run = async (...args: string[]) => {
      const { stdout } = await exec(
        process.execPath,
        ["--import", "tsx", resolve("src/cli.ts"), ...args, "--json"],
        { env },
      );
      return JSON.parse(stdout);
    };
    try {
      const topic = await run(
        "topic",
        "create",
        "--name",
        "Agent",
        "--intent",
        "实操教程",
      );
      assert.ok(topic.id);
      const updated = await run(
        "topic",
        "update",
        topic.id,
        "--name",
        "Agent2",
      );
      assert.equal(updated.name, "Agent2");
      assert.equal((await run("topic", "list")).length, 2);
      const s = { ...spec({ url: url + "/feed" }), topic_id: topic.id };
      const dry = await run("job", "dry-run", "--json-spec", JSON.stringify(s));
      assert.equal(dry.ok, true);
      const job = await run(
        "job",
        "upsert",
        "--verify",
        "--json-spec",
        JSON.stringify(s),
      );
      assert.equal((await run("job", "list")).length, 1);
      assert.equal((await run("job", "run", job.id)).ok, true);
      assert.equal((await run("job", "logs", job.id)).length, 1);
      assert.equal(
        (await run("job", "toggle", job.id, "--enabled", "false")).enabled,
        false,
      );
      assert.equal((await run("feed", "--tier", "all")).length, 1);
      assert.equal((await run("score", "--pending")).scored, 0);
      assert.equal((await run("ingest-url", url + "/article")).duplicate, true);
      assert.equal(
        (await run("feed", "--unread", "--topic", topic.id)).length,
        1,
      );
      assert.equal((await run("job", "delete", job.id)).deleted, job.id);
      assert.equal((await run("job", "list")).length, 0);
      assert.equal((await run("doctor")).sqlite, "node:sqlite");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));

test("browser bridge, installed twitter fallback and real Twitter serialization shape", async () => {
  const saved = process.env.PFEED_EGO_COMMAND;
  process.env.PFEED_EGO_COMMAND = "/mock/ego";
  const calls: { file: string; args: string[] }[] = [];
  const runtime: Runtime = {
    fetch,
    command: async (file, args) => {
      calls.push({ file, args });
      if (file === "twitter-cli")
        throw new CollectorError("upstream_error", "ENOENT 未安装");
      if (file === "twitter")
        return JSON.stringify({
          ok: true,
          data: [
            {
              id: "123",
              text: "Agent details",
              author: { screenName: "rain", name: "Rain" },
              createdAtISO: "2026-12-01T00:00:00Z",
              metrics: { likes: 42 },
              media: [{ url: "https://e.test/img.jpg" }],
            },
          ],
        });
      return JSON.stringify({
        items: [
          {
            canonical_url: "https://example.com/bridge",
            title: "Bridge",
            body_markdown: "body",
          },
        ],
      });
    },
  };
  try {
    const a = createAdapters(runtime);
    const r = await a.twitter.scan({
      ...spec(),
      fetch_mode: "skill",
      config: { account: "rain", limit: 5 },
    });
    assert.equal(r.items[0].canonical_url, "https://x.com/rain/status/123");
    assert.equal(r.items[0].engagement.likes, 42);
    assert.equal(r.items[0].media_urls.length, 1);
    assert.equal(r.items[0].published_at, "2026-12-01T00:00:00.000Z");
    assert.deepEqual(calls[1].args, [
      "user-posts",
      "rain",
      "--json",
      "-n",
      "5",
    ]);
    const w = await a.web_list.scan({
      ...spec(),
      channel: "web_list",
      fetch_mode: "browser",
      config: { url: "https://e.test", itemSelector: ".post" },
    });
    assert.equal(w.items[0].title, "Bridge");
    assert.equal(calls.at(-1)?.file, "/mock/ego");
    assert.equal(JSON.parse(calls.at(-1)!.args[0]).action, "list");
    await a.xiaohongshu.scan({
      ...spec(),
      channel: "xiaohongshu",
      fetch_mode: "browser",
      config: { query: "Agent" },
    });
    assert.equal(JSON.parse(calls.at(-1)!.args[0]).channel, "xiaohongshu");
  } finally {
    if (saved === undefined) delete process.env.PFEED_EGO_COMMAND;
    else process.env.PFEED_EGO_COMMAND = saved;
  }
});

test("WeChat blocked HTML falls back to Jina, then hook; URL lists respect detail cap", async () => {
  const { fetchArticle } = await import("../src/ingest/extract.js");
  const jina: Runtime = {
    fetch: async (input) =>
      new Response(
        String(input).startsWith("https://r.jina.ai/")
          ? "Title: Saved article\nMarkdown Content:\nRecovered original article content."
          : "<html>环境异常，请完成验证</html>",
      ),
    command: async () => "",
  };
  const recovered = await fetchArticle("https://mp.weixin.qq.com/s/test", jina);
  assert.equal(recovered.title, "Saved article");
  assert.match(recovered.body_markdown, /Recovered/);
  const saved = process.env.PFEED_WECHAT_COMMAND;
  process.env.PFEED_WECHAT_COMMAND = "/mock/wechat";
  try {
    const hook = await fetchArticle("https://mp.weixin.qq.com/s/hook", {
      fetch: async () => new Response("环境异常，请完成验证"),
      command: async (file, args) => {
        assert.equal(file, "/mock/wechat");
        assert.equal(JSON.parse(args[0]).action, "extract");
        return JSON.stringify({
          title: "Hook",
          body_markdown: "Recovered by local hook",
        });
      },
    });
    assert.equal(hook.title, "Hook");
  } finally {
    if (saved === undefined) delete process.env.PFEED_WECHAT_COMMAND;
    else process.env.PFEED_WECHAT_COMMAND = saved;
  }
  let count = 0;
  const runtime: Runtime = {
    fetch: async () => {
      count++;
      return new Response(
        '<html><body><h1 id="activity-name">微信</h1><div id="js_content"><p>真实正文</p></div></body></html>',
      );
    },
    command: async () => "",
  };
  const db = new FeedDB(":memory:");
  const job = db.upsertJob({
    ...spec(),
    channel: "wechat",
    fetch_mode: "skill",
    config: {
      urls: ["https://mp.weixin.qq.com/s/a", "https://mp.weixin.qq.com/s/b"],
      maxDetailFetches: 1,
    },
  });
  const run = await new FeedEngine(db, runtime).runJob(job.id);
  assert.equal(run.ok, true, run.error);
  assert.equal(count, 1);
  assert.equal(run.stats.detailFetched, 1);
  assert.equal(run.stats.ingested, 2);
  db.close();
});

test("WorkBuddy opt-in returns clear disabled/timeout/auth states and cancels timed out tasks", async () => {
  const { runBuck } = await import("../src/collectors/adapters.js");
  const saved = process.env.PFEED_ENABLE_BUCK;
  try {
    delete process.env.PFEED_ENABLE_BUCK;
    await assert.rejects(
      () =>
        runBuck("test", {
          fetch,
          command: async () => {
            throw new Error("must not dispatch");
          },
        }),
      (e: any) => e.status === "upstream_error" && e.message.includes("未启用"),
    );
    process.env.PFEED_ENABLE_BUCK = "true";
    const calls: string[][] = [];
    const runtime: Runtime = {
      fetch,
      command: async (_file, args) => {
        calls.push(args);
        return JSON.stringify(
          args[0] === "submit"
            ? { job_id: "test-task" }
            : args[0] === "wait"
              ? { status: "running" }
              : { status: "cancellation_requested" },
        );
      },
    };
    await assert.rejects(
      () => runBuck("test", runtime),
      (e: any) =>
        e.status === "upstream_error" && e.message.includes("test-task"),
    );
    assert.equal(calls.at(-1)?.[0], "cancel");
    const success = await runBuck("test", {
      fetch,
      command: async (_f, args) =>
        JSON.stringify(
          args[0] === "submit"
            ? { job_id: "done" }
            : {
                status: "succeeded",
                text: JSON.stringify({
                  items: [
                    {
                      canonical_url: "https://mp.weixin.qq.com/s/done",
                      title: "Done",
                      body_markdown: "Content",
                    },
                  ],
                }),
              },
        ),
    });
    assert.equal(success[0].title, "Done");
    await assert.rejects(
      () =>
        runBuck("test", {
          fetch,
          command: async (_f, args) =>
            JSON.stringify(
              args[0] === "submit"
                ? { job_id: "auth" }
                : { status: "failed", error: "login required" },
            ),
        }),
      (e: any) => e.status === "auth_expired",
    );
  } finally {
    if (saved === undefined) delete process.env.PFEED_ENABLE_BUCK;
    else process.env.PFEED_ENABLE_BUCK = saved;
  }
});

test("consumption state writes feedback; pending manual score stays featured; deleted job preserves items", async () => {
  const db = new FeedDB(":memory:"),
    job = db.upsertJob(spec());
  const item = db.insertItem(
    rawItem({
      canonical_url: "https://example.com/queued",
      title: "扫码推广",
      body_markdown: "立即购买",
    }),
    {
      topic_id: "manual",
      channel: "rss",
      fetch_mode: "api",
      source_job_id: job.id,
      source_label: "Source",
      is_manual_ingest: 1,
    },
  );
  assert.equal(item.score_tier, "featured");
  assert.equal(item.scored_at, null);
  const scored = await new FeedEngine(db).scorePending();
  assert.equal(scored.scored, 1);
  assert.equal(db.item(item.id)?.score_tier, "featured");
  db.setItemState(item.id, { is_bookmarked: true });
  db.setItemState(item.id, { is_dismissed: true, dismiss_reason: "软广营销" });
  assert.equal(db.recentFeedback("manual")[0].signal, "negative");
  assert.equal(db.feed().length, 0);
  db.setItemState(item.id, { promote: true, is_read: true });
  assert.equal(db.feed({ unread: true }).length, 0);
  assert.equal(db.feed({ bookmarked: true }).length, 1);
  assert.equal(db.recentFeedback("manual")[0].signal, "positive");
  assert.throws(
    () => db.setItemState(item.id, { is_read: "yes" } as any),
    /Invalid/,
  );
  assert.throws(() => db.addFeedback("missing", item.id, "negative"), /belong/);
  db.sql.prepare("DELETE FROM fetch_jobs WHERE id=?").run(job.id);
  assert.equal(db.item(item.id)?.source_job_id, null);
  db.close();
});

test("schema changes and malformed model response fall back or classify without partial writes", async () => {
  const db = new FeedDB(":memory:");
  const job = db.upsertJob(spec());
  const engine = new FeedEngine(db, undefined, {
    rss: {
      scan: async () => ({
        items: [
          rawItem({ canonical_url: "https://e.test/ok", body_markdown: "ok" }),
          { canonical_url: "javascript:bad" } as any,
        ],
      }),
    },
  });
  const result = await engine.runJob(job.id);
  assert.equal(result.status, "schema_broken");
  assert.equal(db.all("SELECT * FROM items").length, 0);
  assert.equal(db.job(job.id)?.watermark_at, null);
  assert.equal(db.all("SELECT * FROM job_runs").length, 1);
  const topic = db.topic("manual")!;
  const item = rawItem({
    canonical_url: "https://e.test/a",
    body_markdown: "Original content",
  });
  for (const output of [
    "not json",
    JSON.stringify({
      score: 101,
      reason: "bad",
      oneLiner: "bad",
      keyPoints: [],
      humanAnchor: "",
    }),
    JSON.stringify({
      score: 70.5,
      reason: "bad",
      oneLiner: "bad",
      keyPoints: [],
      humanAnchor: "",
    }),
  ]) {
    const score = await scoreItem(item, topic, [], {
      env: { PFEED_LLM_API_KEY: "mock", PFEED_LLM_MODEL: "mock" },
      fetch: async () =>
        Response.json({ choices: [{ message: { content: output } }] }),
    });
    assert.equal(score.scoring_mode, "heuristic");
  }
  assert.ok(
    validateJobSpec({
      ...spec(),
      channel: "web_list",
      config: { url: "https://e.test", itemSelector: "[" },
    }).length,
  );
  db.close();
});

test("standalone helpers own and close the default database; Jina list skips image links", async () => {
  const { dryRunJob, runJob } = await import("../src/index.js");
  const dir = mkdtempSync(join(tmpdir(), "pfeed-helpers-"));
  const saved = process.env.PFEED_DB_PATH;
  process.env.PFEED_DB_PATH = join(dir, "helpers.sqlite");
  const runtime: Runtime = {
    fetch: async (input) =>
      new Response(
        String(input).endsWith("/feed")
          ? "<rss><channel><item><title>Helper</title><link>https://example.com/helper</link><description>Helper body</description></item></channel></rss>"
          : article,
      ),
    command: async () => "",
  };
  try {
    const preview = await dryRunJob(
      spec({ url: "https://example.com/feed" }),
      undefined,
      runtime,
    );
    assert.equal(preview.ok, true);
    const db = new FeedDB();
    assert.equal(db.all("SELECT * FROM items").length, 0);
    const job = db.upsertJob(spec({ url: "https://example.com/feed" }));
    db.close();
    const run = await runJob(job.id, undefined, runtime);
    assert.equal(run.stats.ingested, 1);
    const added = await ingestUrl(
      { url: "https://example.com/standalone" },
      undefined,
      runtime,
    );
    assert.equal(added.item.is_manual_ingest, 1);
    const check = new FeedDB();
    assert.equal(check.all("SELECT * FROM items").length, 2);
    check.sql
      .prepare(
        "UPDATE fetch_jobs SET etag='old',watermark_at='2026-12-01T00:00:00.000Z' WHERE id=?",
      )
      .run(job.id);
    const updated = check.upsertJob({
      ...spec({ url: "https://example.com/new-feed" }),
      id: job.id,
    });
    assert.equal(updated.etag, null);
    assert.equal(updated.watermark_at, null);
    check.close();
    const jina = createAdapters({
      fetch: async () =>
        new Response(
          "![Cover](https://example.com/image.jpg)\n[Article](https://example.com/real?utm_source=x)",
        ),
      command: async () => "",
    });
    const r = await jina.web_list.scan({
      ...spec(),
      channel: "web_list",
      config: { url: "https://example.com/list", useJina: true },
    });
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].canonical_url, "https://example.com/real");
    assert.ok(
      validateJobSpec({ ...spec(), channel: "__proto__" }).includes(
        "channel is invalid",
      ),
    );
    assert.ok(
      validateJobSpec({
        ...spec(),
        channel: "reddit",
        config: { subreddit: "test", sort: "relevance" },
      }).length,
    );
  } finally {
    if (saved === undefined) delete process.env.PFEED_DB_PATH;
    else process.env.PFEED_DB_PATH = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command errors classify JSON stdout auth and rate limits without live accounts", async () => {
  const { defaultRuntime } = await import("../src/collectors/runtime.js");
  for (const [text, status] of [
    ["AUTH_REQUIRED: please log in", "auth_expired"],
    ["HTTP 429 rate limited", "rate_limited"],
  ])
    await assert.rejects(
      () =>
        defaultRuntime.command(process.execPath, [
          "-e",
          `process.stdout.write(${JSON.stringify(text)});process.exit(1)`,
        ]),
      (e: any) => e.status === status,
    );
  const a = createAdapters({
    fetch,
    command: async () => JSON.stringify({ status: "AUTH_REQUIRED" }),
  });
  await assert.rejects(
    () =>
      a.xiaohongshu.scan({
        ...spec(),
        channel: "xiaohongshu",
        fetch_mode: "skill",
        config: { query: "Agent" },
      }),
    (e: any) => e.status === "auth_expired",
  );
});

test("Manual WeChat ingest preserves signed URL, falls back to browser and deduplicates canonical URL", async () => {
  const url = "https://mp.weixin.qq.com/s?__biz=biz&mid=1&idx=1&sn=sig&pass_ticket=fixture";
  const seen: string[] = [];
  let browserCalls = 0;
  const runtime: Runtime = {
    allowBuck: false,
    fetch: async (input) => {
      seen.push(String(input));
      return new Response(String(input).startsWith("https://r.jina.ai/")
        ? "Title: 访问验证\nMarkdown Content:\n继续访问"
        : "<html><head><title>环境异常</title></head><body>请完成验证</body></html>");
    },
    command: async (_file, args) => {
      browserCalls++;
      assert.match(args[2], /pass_ticket=fixture/);
      return "__PFEED_JSON__" + JSON.stringify({ html: '<html><body><h1 id="activity-name">图文文章</h1><div id="js_content"><img data-src="https://mmbiz.qpic.cn/article.jpg"></div></body></html>' });
    },
  };
  const db = new FeedDB(":memory:");
  try {
    const result = await ingestUrl({ url }, db, runtime);
    assert.equal(seen[0], url);
    assert.ok(!seen[1].includes("pass_ticket"));
    assert.equal(result.item.title, "图文文章");
    assert.match(result.item.body_markdown, /article.jpg/);
    assert.ok(!result.item.canonical_url.includes("pass_ticket"));
    assert.equal((await ingestUrl({ url: result.item.canonical_url }, db, runtime)).duplicate, true);
    assert.equal(browserCalls, 1);
  } finally { db.close(); }
});

test("Manual WeChat ingest preserves raw share card with needs_local_action on verification", async () => {
  const blocked = '<html><head><title>访问验证</title></head><body><div id="js_content">请完成验证</div></body></html>';
  const db = new FeedDB(":memory:");
  try {
    const result = await ingestUrl(
      { url: "推荐一篇好文 https://mp.weixin.qq.com/s/blocked 稍后看" },
      db,
      {
        allowBuck: false,
        fetch: async () => new Response(blocked),
        command: async () => "__PFEED_JSON__" + JSON.stringify({ html: blocked }),
      },
    );
    assert.equal(result.status, "needs_local_action");
    assert.equal(result.failureCode, "auth_expired");
    assert.match(result.failureMessage ?? "", /微信公众号/);
    assert.equal(result.item.ingest_status, "needs_local_action");
    assert.equal(result.item.failure_code, "auth_expired");
    assert.match(result.item.raw_share_text, /推荐一篇好文/);
    assert.equal(db.feed({ tier: "all" }).length, 1);
  } finally { db.close(); }
});
