import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  displayChannelLabel,
  extractAudioUrl,
  formatSeconds,
  normalizeFeedArticle,
  normalizeFeedArticleDetail,
  normalizeServerUrl,
  parseGuideObject,
  parseTimestampToSeconds,
} from "../src/api.ts";
import { diffPreferenceProfiles } from "../src/preferences.tsx";

test("normalizeServerUrl strips trailing slashes and /v1 suffix", () => {
  assert.equal(normalizeServerUrl("https://sync.example.com/"), "https://sync.example.com");
  assert.equal(normalizeServerUrl("https://sync.example.com/v1/"), "https://sync.example.com");
  assert.equal(normalizeServerUrl("  http://127.0.0.1:8787/v1  "), "http://127.0.0.1:8787");
  assert.equal(normalizeServerUrl(""), "");
});

test("displayChannelLabel maps both local and Sync Server channel IDs", () => {
  assert.equal(displayChannelLabel("xhs"), "小红书");
  assert.equal(displayChannelLabel("xiaohongshu"), "小红书");
  assert.equal(displayChannelLabel("x_twitter"), "X / Twitter");
  assert.equal(displayChannelLabel("podcast_rss"), "海外/通用播客");
  assert.equal(displayChannelLabel("xiaoyuzhou"), "小宇宙");
  assert.equal(displayChannelLabel("wechat"), "微信公众号");
  assert.equal(displayChannelLabel("manual"), "手动收录");
});

test("timestamp parsing and formatting handle MM:SS, HH:MM:SS and numbers", () => {
  assert.equal(parseTimestampToSeconds(125), 125);
  assert.equal(parseTimestampToSeconds("02:05"), 125);
  assert.equal(parseTimestampToSeconds("1:02:05"), 3725);
  assert.equal(parseTimestampToSeconds("invalid"), null);

  assert.equal(formatSeconds(0), "00:00");
  assert.equal(formatSeconds(125), "02:05");
  assert.equal(formatSeconds(3725), "1:02:05");
});

test("normalizeFeedArticleDetail normalizes Sync Server item with translation, transcript, notes and progress", () => {
  const detail = normalizeFeedArticleDetail({
    id: "itm_123",
    topic_id: "manual",
    channel: "xiaoyuzhou",
    canonical_url: "https://www.xiaoyuzhoufm.com/episode/abc",
    title: "测试播客单集",
    media_type: "podcast",
    media_meta: {
      audioUrl: "https://cdn.example.com/ep1.mp3",
      durationSec: 1800,
    },
    ingest_status: "ready",
    read_state: "reading",
    scroll_percent: 42.5,
    playback_seconds: 315,
    is_bookmarked: true,
    translation: {
      item_id: "itm_123",
      target_lang: "zh-CN",
      summary_zh: "中文摘要",
      glossary: [{ term: "Agent", zh: "智能体" }],
      paragraphs: [{ idx: 0, orig: "Hello world", trans: "你好世界" }],
      status: "ready",
      updated_at: "2026-12-30T10:00:00.000Z",
    },
    transcript: {
      item_id: "itm_123",
      source_type: "local_crisp_asr",
      language: "zh",
      duration_sec: 1800,
      segments: [{ start_sec: 12, end_sec: 20, text: "开场白" }],
      guide: {
        oneLiner: "核心结论",
        listenFirst: [{ start_sec: 120, title: "关键片段", reason: "干货密集" }],
        timeline: [{ time: "05:00", title: "主题展开" }],
        keyTakeaways: ["要点 A"],
      },
      updated_at: "2026-12-30T10:00:00.000Z",
    },
    notes: [
      {
        id: "not_1",
        item_id: "itm_123",
        quote_excerpt: "开场白",
        body_markdown: "非常有启发",
        created_at: "2026-12-30T10:05:00.000Z",
        updated_at: "2026-12-30T10:05:00.000Z",
      },
    ],
  });

  assert.equal(detail.id, "itm_123");
  assert.equal(extractAudioUrl(detail), "https://cdn.example.com/ep1.mp3");
  assert.equal(detail.translation?.paragraphs.length, 1);
  assert.equal(detail.translation?.glossary[0]?.zh, "智能体");
  assert.equal(detail.transcript?.segments[0]?.start_sec, 12);
  assert.equal(detail.notes.length, 1);
  assert.equal(detail.progress.scroll_percent, 42.5);
  assert.equal(detail.progress.playback_seconds, 315);

  const guide = parseGuideObject(detail.transcript?.guide);
  assert.ok(guide);
  assert.equal(guide.oneLiner, "核心结论");
  assert.equal(guide.listenFirst[0]?.startSec, 120);
  assert.equal(guide.timeline[0]?.startSec, 300);
  assert.deepEqual(guide.keyTakeaways, ["要点 A"]);
});

test("normalizeFeedArticle preserves needs_local_action fallback fields", () => {
  const item = normalizeFeedArticle({
    id: "itm_fail",
    channel: "xhs",
    ingest_status: "needs_local_action",
    raw_share_text: "推荐这篇笔记 https://www.xiaohongshu.com/explore/123",
    extracted_url: "https://www.xiaohongshu.com/explore/123",
    failure_code: "auth_expired",
    failure_message: "小红书登录态已失效，请回 Mac 刷新登录后重试。",
  });
  assert.equal(item.ingest_status, "needs_local_action");
  assert.equal(item.canonical_url, "https://www.xiaohongshu.com/explore/123");
  assert.equal(item.failure_code, "auth_expired");
  assert.match(item.raw_share_text, /推荐这篇笔记/);
});

test("diffPreferenceProfiles computes additions and removals accurately", () => {
  const diffs = diffPreferenceProfiles(
    {
      focusTopics: ["AI", "Rust"],
      activeQuestions: ["Q1"],
      preferredSources: ["xiaoyuzhou"],
      avoidList: [],
    },
    {
      focusTopics: ["AI", "Local-first"],
      activeQuestions: ["Q1"],
      preferredSources: ["xiaoyuzhou"],
      avoidList: ["营销号"],
    },
  );
  assert.equal(diffs.length, 2);
  assert.deepEqual(diffs[0], {
    key: "focusTopics",
    title: "关注主题",
    added: ["Local-first"],
    removed: ["Rust"],
  });
  assert.deepEqual(diffs[1], {
    key: "avoidList",
    title: "明确不想看的内容",
    added: ["营销号"],
    removed: [],
  });
});

test("sw.js strictly bypasses /api/*, /v1/* and authenticated requests", () => {
  const swPath = resolve(import.meta.dirname, "../public/sw.js");
  const swSource = readFileSync(swPath, "utf8");
  assert.match(swSource, /pathname\.startsWith\("\/api\/"\)/);
  assert.match(swSource, /pathname\.startsWith\("\/v1\/"\)/);
  assert.match(swSource, /headers\.has\("authorization"\)/);
  assert.match(swSource, /headers\.has\("x-pfeed-token"\)/);
  assert.match(swSource, /url\.origin !== self\.location\.origin/);
});
