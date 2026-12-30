import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  FeedDB,
  SkillRegistry,
  defaultSkillRegistry,
  ingestUrl,
  retryIngest,
  createAdapters,
  parsePodcastRssXml,
  parseXiaoyuzhouHtml,
  parseTwitterPayload,
  parseXhsNotePayload,
  CollectorError,
  type Runtime,
} from "../src/index.js";
import { browserPrefix } from "../src/collectors/browser.js";

process.env.PFEED_LLM_API_KEY = "";
process.env.PFEED_ENABLE_BUCK = "false";
delete process.env.PFEED_EGO_COMMAND;
delete process.env.PFEED_WECHAT_COMMAND;

const fixtureDir = resolve("test/fixtures/skills");
const readFixture = (name: string) =>
  readFileSync(join(fixtureDir, name), "utf8");

test("SkillRegistry registers 5 built-in skills, routes URLs and resolves channels", () => {
  const registry = new SkillRegistry();
  const manifests = registry.manifests();
  assert.deepEqual(
    manifests.map((m) => m.id).sort(),
    ["podcast_rss", "wechat", "x_twitter", "xhs", "xiaoyuzhou"],
  );

  // URL matching (P0 single-URL routing)
  assert.equal(
    registry.matchUrl("https://www.xiaohongshu.com/explore/6771a2b3000000001a02c3d4?xsec_token=abc")?.manifest.id,
    "xhs",
  );
  assert.equal(
    registry.matchUrl("https://www.xiaohongshu.com/discovery/item/6771ffff0000000099887766")?.manifest.id,
    "xhs",
  );
  assert.equal(
    registry.matchUrl("http://xhslink.com/a/AbCd123")?.manifest.id,
    "xhs",
  );
  assert.equal(
    registry.matchUrl("https://mp.weixin.qq.com/s?__biz=MzA=&mid=1&idx=1&sn=abc")?.manifest.id,
    "wechat",
  );
  assert.equal(
    registry.matchUrl("https://x.com/alice_dev/status/1900000000000000101?s=20")?.manifest.id,
    "x_twitter",
  );
  assert.equal(
    registry.matchUrl("https://mobile.twitter.com/bob_systems/status/1900000000000000201")?.manifest.id,
    "x_twitter",
  );
  assert.equal(
    registry.matchUrl("https://x.com/i/article/1900000000000000999")?.manifest.id,
    "x_twitter",
  );
  assert.equal(
    registry.matchUrl("https://www.xiaoyuzhoufm.com/episode/67890abcdef1234567890abc?s=eyJ1IjoiIn0%3D")?.manifest.id,
    "xiaoyuzhou",
  );
  assert.equal(
    registry.matchUrl("https://www.xiaoyuzhoufm.com/podcast/pid-tech-talk")?.manifest.id,
    "xiaoyuzhou",
  );
  assert.equal(
    registry.matchUrl("https://feeds.transistor.fm/ai-engineering-weekly")?.manifest.id,
    "podcast_rss",
  );
  assert.equal(
    registry.matchUrl("https://podcast.example.com/feed.xml")?.manifest.id,
    "podcast_rss",
  );
  assert.equal(
    registry.matchUrl("https://changelog.com/podcast/feed")?.manifest.id,
    "podcast_rss",
  );
  assert.equal(
    registry.matchUrl("https://example.com/feed/podcast/")?.manifest.id,
    "podcast_rss",
  );
  // Generic web pages must fall back (return undefined)
  assert.equal(registry.matchUrl("https://example.com/blog/post-1"), undefined);
  assert.equal(registry.matchUrl("http://127.0.0.1:3737/broken"), undefined);

  // Channel lookup (P1 scan routing)
  assert.equal(registry.findByChannel("xiaohongshu")?.manifest.id, "xhs");
  assert.equal(registry.findByChannel("xhs")?.manifest.id, "xhs");
  assert.equal(registry.findByChannel("wechat")?.manifest.id, "wechat");
  assert.equal(registry.findByChannel("twitter")?.manifest.id, "x_twitter");
  assert.equal(registry.findByChannel("podcast")?.manifest.id, "podcast_rss");
  assert.equal(registry.findByChannel("xiaoyuzhou")?.manifest.id, "xiaoyuzhou");
});

test("podcast_rss skill extracts audio enclosure, Podcasting 2.0 transcript and feeds DB media_meta_json", async () => {
  const xml = readFixture("podcast-rss.xml");
  const parsed = parsePodcastRssXml(xml, "https://podcast.example.com/feed.xml");
  assert.equal(parsed.skillId, "podcast_rss");
  assert.equal(parsed.mediaType, "podcast");
  assert.equal(parsed.item.title, "Episode 42: Local-First Learning Agents");
  assert.equal(parsed.item.canonical_url, "https://podcast.example.com/episodes/42");
  assert.equal(parsed.mediaMeta.audioUrl, "https://cdn.example.com/audio/ep42.mp3");
  assert.equal(parsed.mediaMeta.audioType, "audio/mpeg");
  assert.equal(
    parsed.mediaMeta.transcriptUrl,
    "https://cdn.example.com/transcripts/ep42.json",
  );
  assert.equal(parsed.mediaMeta.transcriptType, "application/json");
  assert.equal(parsed.mediaMeta.transcripts?.length, 2);
  assert.equal(parsed.mediaMeta.durationSeconds, 2895);
  assert.equal(parsed.mediaMeta.needsTranscription, false);
  assert.match(parsed.item.body_markdown, /Shownotes/);

  // Selecting an episode without official transcript sets needsTranscription=true
  const ep41 = parsePodcastRssXml(xml, "https://podcast.example.com/feed.xml", {
    episodeGuid: "ep-041",
  });
  assert.equal(ep41.mediaMeta.audioUrl, "https://cdn.example.com/audio/ep41.m4a");
  assert.equal(ep41.mediaMeta.transcriptUrl, undefined);
  assert.equal(ep41.mediaMeta.needsTranscription, true);
  assert.equal(ep41.mediaMeta.durationSeconds, 3930);

  // Adapter scan also populates media_type & media_meta while preserving image-only media_urls
  const runtime: Runtime = {
    fetch: async () =>
      new Response(xml, { headers: { "content-type": "application/rss+xml" } }),
    command: async () => "",
  };
  const scan = await createAdapters(runtime).podcast.scan({
    name: "Podcast",
    topic_id: "manual",
    channel: "podcast",
    fetch_mode: "api",
    target_type: "source_pool",
    config: { url: "https://podcast.example.com/feed.xml" },
  });
  assert.equal(scan.items.length, 2);
  assert.equal(scan.items[0].media_type, "podcast");
  assert.equal(
    scan.items[0].media_meta?.audioUrl,
    "https://cdn.example.com/audio/ep42.mp3",
  );
  assert.equal(
    scan.items[0].media_meta?.transcriptUrl,
    "https://cdn.example.com/transcripts/ep42.json",
  );
  assert.deepEqual(scan.items[0].media_urls, []);

  // End-to-end ingestUrl routing writes media_type='podcast' and media_meta_json to DB
  const db = new FeedDB(":memory:");
  try {
    const res = await ingestUrl(
      { url: "推荐这期播客 https://podcast.example.com/feed.xml" },
      db,
      runtime,
    );
    assert.equal(res.status, "ok");
    assert.equal(res.skillId, "podcast_rss");
    assert.equal(res.item.channel, "podcast");
    assert.equal(res.item.media_type, "podcast");
    const meta = JSON.parse(res.item.media_meta_json);
    assert.equal(meta.audioUrl, "https://cdn.example.com/audio/ep42.mp3");
    assert.equal(
      meta.transcriptUrl,
      "https://cdn.example.com/transcripts/ep42.json",
    );
  } finally {
    db.close();
  }
});

test("xiaoyuzhou skill parses single episode __NEXT_DATA__ with audio direct URL and scans show list", async () => {
  const html = readFixture("xiaoyuzhou-episode.html");
  const episodeUrl =
    "https://www.xiaoyuzhoufm.com/episode/67890abcdef1234567890abc?s=eyJ1IjoiIn0%3D";
  const parsed = parseXiaoyuzhouHtml(html, episodeUrl);

  assert.equal(parsed.skillId, "xiaoyuzhou");
  assert.equal(parsed.mediaType, "podcast");
  assert.equal(
    parsed.item.canonical_url,
    "https://www.xiaoyuzhoufm.com/episode/67890abcdef1234567890abc",
  );
  assert.equal(parsed.item.title, "Vol.88 本地优先学习工具的工程取舍");
  assert.equal(parsed.item.author, "林工与陈工");
  assert.equal(
    parsed.mediaMeta.audioUrl,
    "https://media.xyzcdn.net/audio/ep88-main.m4a",
  );
  assert.equal(parsed.mediaMeta.durationSeconds, 3725);
  assert.equal(parsed.mediaMeta.podcastTitle, "工程对谈");
  assert.equal(parsed.mediaMeta.needsTranscription, true);
  assert.match(parsed.item.body_markdown, /本地执行采集/);

  // Single-URL ingest via ingestUrl
  const runtime: Runtime = {
    fetch: async () => new Response(html),
    command: async () => "",
  };
  const db = new FeedDB(":memory:");
  try {
    const res = await ingestUrl(
      { url: `听这期小宇宙：${episodeUrl}` },
      db,
      runtime,
    );
    assert.equal(res.status, "ok");
    assert.equal(res.skillId, "xiaoyuzhou");
    assert.equal(res.item.channel, "xiaoyuzhou");
    assert.equal(res.item.media_type, "podcast");
    assert.equal(
      JSON.parse(res.item.media_meta_json).audioUrl,
      "https://media.xyzcdn.net/audio/ep88-main.m4a",
    );
  } finally {
    db.close();
  }

  // Adapter scan extracts audioUrl from podcast show __NEXT_DATA__
  const showHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        podcast: {
          title: "工程对谈",
          author: "林工",
          episodes: [
            {
              eid: "ep100",
              title: "第 100 期",
              duration: 1800,
              pubDate: "2026-12-29T00:00:00Z",
              shownotes: "<p>节目简介</p>",
              media: { source: { url: "https://media.xyzcdn.net/ep100.m4a" } },
            },
          ],
        },
      },
    },
  })}</script>`;
  const scan = await createAdapters({
    fetch: async () => new Response(showHtml),
    command: async () => "",
  }).xiaoyuzhou.scan({
    name: "XYZ",
    topic_id: "manual",
    channel: "xiaoyuzhou",
    fetch_mode: "api",
    target_type: "source_pool",
    config: { podcastId: "pid-tech-talk" },
  });
  assert.equal(scan.items[0].media_type, "podcast");
  assert.equal(
    scan.items[0].media_meta?.audioUrl,
    "https://media.xyzcdn.net/ep100.m4a",
  );
});

test("x_twitter skill expands single tweet with quote and same-author thread while skipping other replies", async () => {
  const singleJson = JSON.parse(readFixture("x-twitter-single.json"));
  const single = parseTwitterPayload(
    singleJson,
    "https://twitter.com/alice_dev/status/1900000000000000101?s=20&t=abc",
  );
  assert.equal(single.skillId, "x_twitter");
  assert.equal(
    single.item.canonical_url,
    "https://x.com/alice_dev/status/1900000000000000101",
  );
  assert.equal(single.item.source_lang, "en");
  assert.equal(single.mediaMeta.threadLength, 1);
  assert.equal(single.mediaMeta.quotedTweet?.screenName, "sec_builder");
  assert.match(single.item.body_markdown, /> 引用 @sec_builder/);
  assert.deepEqual(single.item.media_urls, [
    "https://pbs.twimg.com/media/arch-diagram.png",
  ]);

  const threadJson = JSON.parse(readFixture("x-twitter-thread.json"));
  const thread = parseTwitterPayload(
    threadJson,
    "https://x.com/bob_systems/status/1900000000000000201",
  );
  assert.equal(thread.mediaMeta.threadLength, 3);
  assert.match(thread.item.body_markdown, /1\/ Why we split/);
  assert.match(thread.item.body_markdown, /2\/ When a capture fails/);
  assert.match(thread.item.body_markdown, /3\/ Once you refresh login/);
  assert.doesNotMatch(thread.item.body_markdown, /Great thread! Totally agree/);
  assert.deepEqual(thread.item.media_urls, [
    "https://pbs.twimg.com/media/fallback-card.jpg",
  ]);

  // Verify ingestUrl routes x.com to twitter CLI (with twitter-cli -> twitter fallback)
  const invoked: string[][] = [];
  const runtime: Runtime = {
    fetch: async () => {
      throw new Error("should not hit direct HTTP for x.com");
    },
    command: async (file, args) => {
      invoked.push([file, ...args]);
      if (file === "twitter-cli") {
        throw new CollectorError("upstream_error", "ENOENT 未安装");
      }
      return readFixture("x-twitter-thread.json");
    },
  };
  const db = new FeedDB(":memory:");
  try {
    const res = await ingestUrl(
      { url: "https://x.com/bob_systems/status/1900000000000000201?s=46" },
      db,
      runtime,
    );
    assert.equal(res.status, "ok");
    assert.equal(res.skillId, "x_twitter");
    assert.equal(res.item.channel, "twitter");
    assert.equal(res.item.source_lang, "en");
    assert.equal(JSON.parse(res.item.media_meta_json).threadLength, 3);
    assert.deepEqual(invoked[1], [
      "twitter",
      "tweet",
      "1900000000000000201",
      "--json",
    ]);
  } finally {
    db.close();
  }
});

test("xhs skill parses image & video notes, resolves xhslink.com via browser, and keeps xsec_token out of canonical URL", async () => {
  const imagePayload = JSON.parse(readFixture("xhs-image-note.json"));
  const imageRes = parseXhsNotePayload(imagePayload, imagePayload.url);
  assert.equal(imageRes.skillId, "xhs");
  assert.equal(imageRes.mediaType, "article");
  assert.equal(
    imageRes.item.canonical_url,
    "https://www.xiaohongshu.com/explore/6771a2b3000000001a02c3d4",
  );
  assert.ok(!imageRes.item.canonical_url.includes("xsec_token"));
  assert.equal(imageRes.localMeta?.xsec_token, "SECRET_XSEC_TOKEN_999");
  assert.equal(imageRes.item.author, "阿雨笔记");
  assert.deepEqual(imageRes.mediaMeta.tags, ["个人知识管理", "效率工具"]);
  assert.equal(imageRes.item.media_urls.length, 2);
  assert.match(imageRes.item.body_markdown, /#个人知识管理/);

  const videoPayload = JSON.parse(readFixture("xhs-video-note.json"));
  const videoRes = parseXhsNotePayload(videoPayload, videoPayload.url);
  assert.equal(videoRes.mediaType, "video");
  assert.equal(
    videoRes.item.canonical_url,
    "https://www.xiaohongshu.com/explore/6771ffff0000000099887766",
  );
  assert.ok(!videoRes.item.canonical_url.includes("xsec_token"));
  assert.equal(videoRes.localMeta?.xsec_token, "TOP_SECRET_VIDEO_TOKEN");
  assert.equal(
    videoRes.mediaMeta.videoUrl,
    "https://sns-video-bd.xhscdn.com/stream/demo-1080p.mp4",
  );
  assert.equal(
    videoRes.mediaMeta.audioUrl,
    "https://sns-video-bd.xhscdn.com/stream/demo-audio.m4a",
  );
  assert.equal(videoRes.mediaMeta.durationSeconds, 185);
  assert.equal(videoRes.mediaMeta.needsTranscription, true);
  assert.ok(!JSON.stringify(videoRes.mediaMeta).includes("TOP_SECRET_VIDEO_TOKEN"));

  // End-to-end xhslink.com short URL -> redirect -> ego-browser -> DB persistence
  const runtime: Runtime = {
    fetch: async (input) => {
      if (String(input).startsWith("http://xhslink.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: videoPayload.url },
        });
      }
      throw new Error("unexpected fetch: " + String(input));
    },
    command: async (file, args) => {
      assert.equal(file, "ego-browser");
      assert.match(args[2], /6771ffff0000000099887766/);
      return `ok\n${browserPrefix}${JSON.stringify(videoPayload)}\n`;
    },
  };
  const db = new FeedDB(":memory:");
  try {
    const shareText =
      "89 工程实验室发了一篇视频笔记 😆 http://xhslink.com/a/DemoVid99，复制本条信息打开【小红书】查看！";
    const res = await ingestUrl({ url: shareText }, db, runtime);
    assert.equal(res.status, "ok");
    assert.equal(res.skillId, "xhs");
    assert.equal(res.item.channel, "xiaohongshu");
    assert.equal(res.item.media_type, "video");
    assert.equal(
      res.item.canonical_url,
      "https://www.xiaohongshu.com/explore/6771ffff0000000099887766",
    );
    assert.ok(!res.item.canonical_url.includes("xsec_token"));
    assert.ok(!res.item.media_meta_json.includes("TOP_SECRET_VIDEO_TOKEN"));
    assert.equal(
      JSON.parse(res.item.media_meta_json).videoUrl,
      "https://sns-video-bd.xhscdn.com/stream/demo-1080p.mp4",
    );
  } finally {
    db.close();
  }
});

test("wechat skill extracts normal article and classifies verification page as auth_expired", async () => {
  const articleHtml = readFixture("wechat-article.html");
  const verifyHtml = readFixture("wechat-verify.html");
  const skill = defaultSkillRegistry.get("wechat")!;

  const okRes = await skill.ingestUrl("https://mp.weixin.qq.com/s/demo-ok", {
    runtime: {
      allowBuck: false,
      fetch: async () => new Response(articleHtml),
      command: async () => "",
    },
  });
  assert.equal(okRes.skillId, "wechat");
  assert.equal(okRes.item.title, "为什么个人学习系统需要本地优先架构");
  assert.equal(okRes.item.author, "深度工程观察");
  assert.equal(okRes.item.source_lang, "zh");
  assert.match(okRes.item.body_markdown, /轻同步服务/);
  assert.equal(okRes.item.media_urls[0], "https://mmbiz.qpic.cn/mmbiz_png/demo_arch_01/640");

  await assert.rejects(
    () =>
      skill.ingestUrl("https://mp.weixin.qq.com/s/demo-verify", {
        runtime: {
          allowBuck: false,
          fetch: async () => new Response(verifyHtml),
          command: async () =>
            browserPrefix + JSON.stringify({ html: verifyHtml }),
        },
      }),
    (e: any) => e instanceof CollectorError && e.status === "auth_expired",
  );
});

test("DB v4 to v5 migration is lossless, backfills read_state, adds 5 tables and keeps is_read/read_state synced", () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-v4-to-v5-"));
  const dbPath = join(dir, "legacy-v4.sqlite");
  try {
    // Construct a genuine legacy v4 SQLite DB with NO v5 columns or v5 tables
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE topics(id TEXT PRIMARY KEY,name TEXT NOT NULL,intent_description TEXT NOT NULL DEFAULT '',kind TEXT NOT NULL CHECK(kind IN ('long_term','short_term')),is_system INTEGER NOT NULL DEFAULT 0 CHECK(is_system IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE fetch_jobs(id TEXT PRIMARY KEY,name TEXT NOT NULL,topic_id TEXT NOT NULL REFERENCES topics(id),channel TEXT NOT NULL CHECK(channel IN ('rss','podcast','xiaoyuzhou','hacker_news','v2ex','reddit','twitter','xiaohongshu','wechat','web_list')),fetch_mode TEXT NOT NULL CHECK(fetch_mode IN ('api','browser','skill')),target_type TEXT NOT NULL CHECK(target_type IN ('source_pool','topic_search')),config_json TEXT NOT NULL CHECK(json_valid(config_json)),schedule_minutes INTEGER NOT NULL DEFAULT 360 CHECK(schedule_minutes>0),enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),watermark_at TEXT,etag TEXT,last_modified TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,schedule_mode TEXT NOT NULL DEFAULT 'interval' CHECK(schedule_mode IN ('interval','daily')),schedule_times_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(schedule_times_json)));
      CREATE TABLE job_runs(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES fetch_jobs(id) ON DELETE CASCADE,trigger TEXT NOT NULL CHECK(trigger IN ('scheduled','manual','dry_run')),status TEXT NOT NULL CHECK(status IN ('ok','auth_expired','rate_limited','schema_broken','upstream_error')),started_at TEXT NOT NULL,finished_at TEXT NOT NULL,duration_ms INTEGER NOT NULL,scanned_count INTEGER NOT NULL,deduped_count INTEGER NOT NULL,ingested_count INTEGER NOT NULL,featured_count INTEGER NOT NULL,error_message TEXT,sample_json TEXT NOT NULL CHECK(json_valid(sample_json)));
      CREATE TABLE items(id TEXT PRIMARY KEY,canonical_url TEXT NOT NULL UNIQUE,external_id TEXT,source_job_id TEXT REFERENCES fetch_jobs(id) ON DELETE SET NULL,topic_id TEXT NOT NULL REFERENCES topics(id),channel TEXT NOT NULL CHECK(channel IN ('rss','podcast','xiaoyuzhou','hacker_news','v2ex','reddit','twitter','xiaohongshu','wechat','web_list')),fetch_mode TEXT NOT NULL CHECK(fetch_mode IN ('api','browser','skill')),source_label TEXT NOT NULL,is_manual_ingest INTEGER NOT NULL DEFAULT 0 CHECK(is_manual_ingest IN (0,1)),title TEXT NOT NULL,author TEXT,published_at TEXT,summary_one_liner TEXT NOT NULL DEFAULT '',key_points_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(key_points_json)),body_markdown TEXT NOT NULL DEFAULT '',human_anchor TEXT NOT NULL DEFAULT '',media_urls_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(media_urls_json)),engagement_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(engagement_json)),score INTEGER CHECK(score BETWEEN 0 AND 100),score_reason TEXT,score_tier TEXT CHECK(score_tier IN ('featured','candidate','filtered')),scoring_mode TEXT CHECK(scoring_mode IN ('llm','heuristic')),scored_at TEXT,is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1)),is_bookmarked INTEGER NOT NULL DEFAULT 0 CHECK(is_bookmarked IN (0,1)),is_dismissed INTEGER NOT NULL DEFAULT 0 CHECK(is_dismissed IN (0,1)),dismiss_reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE topic_feedback(id TEXT PRIMARY KEY,topic_id TEXT NOT NULL REFERENCES topics(id),item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,signal TEXT NOT NULL CHECK(signal IN ('positive','negative')),reason_tag TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL);
      CREATE TABLE app_settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE workflow_drafts(id TEXT PRIMARY KEY,prompt TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('running','ready','failed')),attempt INTEGER NOT NULL DEFAULT 1,worker_pid INTEGER NOT NULL,feedback TEXT NOT NULL DEFAULT '',mode TEXT NOT NULL CHECK(mode IN ('compile','recheck')),steps_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(steps_json)),proposal_json TEXT CHECK(json_valid(proposal_json)),error TEXT,verified_until INTEGER,updated_at INTEGER NOT NULL,structured_json TEXT);
      INSERT INTO schema_migrations VALUES (1,'2026-12-01T00:00:00Z'),(2,'2026-12-02T00:00:00Z'),(3,'2026-12-03T00:00:00Z'),(4,'2026-12-04T00:00:00Z');
      INSERT INTO topics VALUES ('manual','手动收录·待精读','','long_term',1,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z');
      INSERT INTO items(id,canonical_url,topic_id,channel,fetch_mode,source_label,is_manual_ingest,title,body_markdown,score,score_tier,is_read,is_bookmarked,created_at,updated_at)
        VALUES
        ('legacy-read','https://example.com/old-read','manual','rss','api','旧源',0,'旧已读文章','旧正文内容',85,'featured',1,1,'2026-12-05T00:00:00Z','2026-12-05T00:00:00Z'),
        ('legacy-unread','https://example.com/old-unread','manual','wechat','api','手动收录',1,'旧未读文章','未读正文',78,'featured',0,0,'2026-12-06T00:00:00Z','2026-12-06T00:00:00Z');
      INSERT INTO app_settings VALUES ('agent_provider','"codex"','2026-12-04T00:00:00Z');
    `);
    legacy.close();

    // Open with v5 FeedDB -> lossless upgrade
    const db = new FeedDB(dbPath);
    try {
      db.migrate(); // Idempotent re-run
      assert.deepEqual(
        db
          .all<{ version: number }>(
            "SELECT version FROM schema_migrations ORDER BY version",
          )
          .map((r) => r.version),
        [1, 2, 3, 4, 5],
      );

      // Existing data & columns intact + read_state backfilled from is_read
      const readItem = db.item("legacy-read")!;
      assert.equal(readItem.title, "旧已读文章");
      assert.equal(readItem.body_markdown, "旧正文内容");
      assert.equal(readItem.is_read, 1);
      assert.equal(readItem.read_state, "read");
      assert.equal(readItem.ingest_status, "ready");
      assert.equal(readItem.media_type, "article");
      assert.equal(readItem.scroll_percent, 0);
      assert.equal(readItem.playback_seconds, 0);

      const unreadItem = db.item("legacy-unread")!;
      assert.equal(unreadItem.is_read, 0);
      assert.equal(unreadItem.read_state, "unread");
      assert.equal(db.setting("agent_provider"), "codex");

      // Bidirectional compatibility between is_read and read_state + progress fields
      const reading = db.setItemState("legacy-unread", {
        read_state: "reading",
        scroll_percent: 42.5,
        playback_seconds: 128,
      });
      assert.equal(reading.read_state, "reading");
      assert.equal(reading.is_read, 0);
      assert.equal(reading.scroll_percent, 42.5);
      assert.equal(reading.playback_seconds, 128);

      const done = db.setItemState("legacy-unread", { read_state: "read" });
      assert.equal(done.is_read, 1);
      assert.equal(done.read_state, "read");

      const reverted = db.setItemState("legacy-unread", { is_read: false });
      assert.equal(reverted.is_read, 0);
      assert.equal(reverted.read_state, "unread");

      // All 5 new tables exist and accept structured inserts
      const now = new Date().toISOString();
      db.write("item_translations", {
        item_id: "legacy-unread",
        target_lang: "zh",
        glossary_json: '[{"term":"Agent","zh":"智能体"}]',
        summary_zh: "中文摘要",
        paragraphs_json: '[{"idx":0,"orig":"Hi","trans":"你好"}]',
        status: "ready",
        updated_at: now,
      });
      db.write("item_transcripts", {
        item_id: "legacy-unread",
        source_type: "official",
        language: "en",
        duration_sec: 600,
        segments_json: '[{"start_sec":0,"end_sec":5,"text":"Hello"}]',
        guide_json: '{"oneLiner":"概要"}',
        updated_at: now,
      });
      db.write("item_notes", {
        id: "note-1",
        item_id: "legacy-unread",
        quote_excerpt: "未读正文",
        body_markdown: "我的观点记录",
        created_at: now,
        updated_at: now,
      });
      db.write("preference_profiles", {
        version: 1,
        profile_json:
          '{"focusTopics":["Local-first"],"activeQuestions":[],"preferredSources":[],"avoidList":[]}',
        updated_at: now,
      });
      db.write("preference_proposals", {
        id: "prop-1",
        base_version: 1,
        proposed_json:
          '{"focusTopics":["Local-first","ASR"],"activeQuestions":[],"preferredSources":[],"avoidList":[]}',
        diff_summary: "新增 ASR 关注主题",
        evidence_json: '["legacy-unread"]',
        status: "pending",
        created_at: now,
        resolved_at: null,
      });

      assert.equal(db.all("SELECT * FROM item_translations").length, 1);
      assert.equal(db.all("SELECT * FROM item_transcripts").length, 1);
      assert.equal(db.all("SELECT * FROM item_notes").length, 1);
      assert.equal(db.all("SELECT * FROM preference_profiles").length, 1);
      assert.equal(db.all("SELECT * FROM preference_proposals").length, 1);
      assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Spec A fallback preserves raw_share_text and original link card on auth_expired, then retryIngest transitions to ready", async () => {
  const db = new FeedDB(":memory:");
  const xhsFixture = JSON.parse(readFixture("xhs-image-note.json"));
  const shareText =
    "66 值得精读的效率方法：https://www.xiaohongshu.com/explore/6771a2b3000000001a02c3d4?xsec_token=SECRET_XSEC_TOKEN_999&xsec_source=pc_share 打开小红书查看";

  let loggedIn = false;
  const runtime: Runtime = {
    allowBuck: false,
    fetch: async () => {
      throw new Error("should not call fetch for xhs explore URL");
    },
    command: async () => {
      if (!loggedIn) {
        return (
          browserPrefix +
          JSON.stringify({
            status: "auth_expired",
            error: "需要登录，xsec_token=SECRET_XSEC_TOKEN_999",
          })
        );
      }
      return browserPrefix + JSON.stringify(xhsFixture);
    },
  };

  try {
    // First attempt fails with auth_expired -> preserved as needs_local_action
    const first = await ingestUrl({ url: shareText, note: "稍后精读" }, db, runtime);
    assert.equal(first.status, "needs_local_action");
    assert.equal(first.failureCode, "auth_expired");
    assert.equal(first.item.ingest_status, "needs_local_action");
    assert.equal(first.item.failure_code, "auth_expired");
    assert.equal(first.item.raw_share_text, shareText);
    assert.equal(
      first.item.canonical_url,
      "https://www.xiaohongshu.com/explore/6771a2b3000000001a02c3d4",
    );
    assert.ok(!first.item.canonical_url.includes("SECRET_XSEC_TOKEN_999"));
    assert.ok(
      !(first.item.failure_message ?? "").includes("SECRET_XSEC_TOKEN_999"),
    );
    assert.match(first.item.failure_message ?? "", /Mac|ego-browser|Chrome/);
    assert.equal(db.listItemsNeedingLocalAction().length, 1);

    // After user refreshes login on Mac -> retryIngest succeeds and clears failure_*
    loggedIn = true;
    const retried = await retryIngest(first.item.id, db, runtime);
    assert.equal(retried.status, "ok");
    assert.equal(retried.item.id, first.item.id);
    assert.equal(retried.item.ingest_status, "ready");
    assert.equal(retried.item.failure_code, null);
    assert.equal(retried.item.failure_message, null);
    assert.equal(retried.item.raw_share_text, shareText);
    assert.equal(retried.item.title, "Mac 本地搭建个人阅读系统的 4 个关键习惯");
    assert.match(retried.item.body_markdown, /个人知识管理/);
    assert.equal(db.listItemsNeedingLocalAction().length, 0);

    // Verify all other Spec A failure codes (rate_limited / schema_broken / upstream_error) also preserve cards
    for (const [code, url] of [
      ["rate_limited", "https://example.com/rate-limited-post"],
      ["schema_broken", "https://example.com/empty-post"],
      ["upstream_error", "https://example.com/down-post"],
    ] as const) {
      const failRes = await ingestUrl(
        { url: `收藏一篇 ${url}` },
        db,
        {
          fetch: async () => {
            if (code === "rate_limited") return new Response("429", { status: 429 });
            if (code === "schema_broken") return new Response("<html><body></body></html>");
            return new Response("500", { status: 500 });
          },
          command: async () => "",
        },
      );
      assert.equal(failRes.status, "needs_local_action");
      assert.equal(failRes.failureCode, code);
      assert.equal(failRes.item.ingest_status, "needs_local_action");
      assert.equal(failRes.item.failure_code, code);
      assert.equal(failRes.item.raw_share_text, `收藏一篇 ${url}`);
    }
  } finally {
    db.close();
  }
});
