import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ApiError,
  FeedApiClient,
  displayChannelLabel,
  extractAudioUrl,
  formatSeconds,
  loadConnectionConfig,
  logoutCloudSession,
  normalizeFeedArticle,
  normalizeFeedArticleDetail,
  normalizeServerUrl,
  parseGuideObject,
  parseTimestampToSeconds,
  saveConnectionConfig,
} from "../src/api.ts";
import { diffPreferenceProfiles } from "../src/preferences.tsx";

test("normalizeServerUrl strips trailing slashes and /v1 suffix while preserving subpath prefix", () => {
  assert.equal(normalizeServerUrl("https://sync.example.com/"), "https://sync.example.com");
  assert.equal(normalizeServerUrl("https://sync.example.com/v1/"), "https://sync.example.com");
  assert.equal(normalizeServerUrl("  http://127.0.0.1:8787/v1  "), "http://127.0.0.1:8787");
  assert.equal(normalizeServerUrl("https://rainpark.cn/pfeed-sync"), "https://rainpark.cn/pfeed-sync");
  assert.equal(normalizeServerUrl("https://rainpark.cn/pfeed-sync/"), "https://rainpark.cn/pfeed-sync");
  assert.equal(normalizeServerUrl("https://rainpark.cn/pfeed-sync/v1/"), "https://rainpark.cn/pfeed-sync");
  assert.equal(
    normalizeServerUrl("https://rainpark.cn/pfeed-sync/?ref=test#hash"),
    "https://rainpark.cn/pfeed-sync",
  );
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

test("sw.js strictly bypasses /api/*, /v1/* and authenticated requests and uses scope-relative shell paths", () => {
  const swPath = resolve(import.meta.dirname, "../public/sw.js");
  const swSource = readFileSync(swPath, "utf8");
  assert.match(swSource, /pathname\.startsWith\("\/api\/"\)/);
  assert.match(swSource, /pathname\.includes\("\/api\/"\)/);
  assert.match(swSource, /pathname\.startsWith\("\/v1\/"\)/);
  assert.match(swSource, /pathname\.includes\("\/v1\/"\)/);
  assert.match(swSource, /headers\.has\("authorization"\)/);
  assert.match(swSource, /headers\.has\("x-pfeed-token"\)/);
  assert.match(swSource, /url\.origin !== self\.location\.origin/);
  assert.match(swSource, /"\.\/"/);
  assert.match(swSource, /"\.\/index\.html"/);
  assert.doesNotMatch(swSource, /caches\.match\("\/index\.html"\)/);
  assert.doesNotMatch(swSource, /cache\.put\("\/index\.html"/);
});

test("manifest.webmanifest uses relative ./ scope, start_url and icon paths for subpath hosting", () => {
  const manifestPath = resolve(import.meta.dirname, "../public/manifest.webmanifest");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    start_url: string;
    scope: string;
    icons: Array<{ src: string }>;
  };
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.ok(manifest.icons.length >= 3);
  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith("./icons/"), `icon src should be relative: ${icon.src}`);
  }
});

test("loadConnectionConfig respects VITE_DEFAULT_SYNC_URL fallback and localStorage overrides", () => {
  const store = new Map<string, string>();
  const origStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
    },
  });

  try {
    // 1. Default pure local mode when no defaultSyncUrl and no localStorage
    assert.deepEqual(loadConnectionConfig(""), {
      mode: "local",
      serverUrl: "",
      clientToken: "",
    });

    // 2. Hosted subpath default enters cloud mode with normalized Sync URL and empty token
    assert.deepEqual(loadConnectionConfig("https://rainpark.cn/pfeed-sync/"), {
      mode: "cloud",
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });

    // 3. Explicit user switch to local mode is preserved even with defaultSyncUrl
    saveConnectionConfig({ mode: "local", serverUrl: "", clientToken: "" });
    assert.deepEqual(loadConnectionConfig("https://rainpark.cn/pfeed-sync"), {
      mode: "local",
      serverUrl: "",
      clientToken: "",
    });

    // 4. Logout in cloud mode clears clientToken while retaining serverUrl for re-login/register
    const loggedOut = logoutCloudSession("https://rainpark.cn/pfeed-sync/");
    assert.deepEqual(loggedOut, {
      mode: "cloud",
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });
    assert.deepEqual(loadConnectionConfig("https://rainpark.cn/pfeed-sync"), {
      mode: "cloud",
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: origStorage,
    });
  }
});

test("FeedApiClient in local mode routes notes, progress, and preferences to /api/* parity endpoints", async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });

    if (url === "/api/items/itm_1/notes" && method === "POST") {
      return Response.json(
        {
          ok: true,
          note: {
            id: "not_1",
            item_id: "itm_1",
            quote_excerpt: body.quote_excerpt,
            body_markdown: body.body_markdown,
            created_at: "2026-12-30T00:00:00.000Z",
            updated_at: "2026-12-30T00:00:00.000Z",
          },
        },
        { status: 201 },
      );
    }
    if (url === "/api/items/itm_1/progress" && method === "PATCH") {
      return Response.json({
        ok: true,
        applied: true,
        progress: {
          item_id: "itm_1",
          read_state: body.read_state ?? "reading",
          scroll_percent: body.scroll_percent ?? 0,
          playback_seconds: body.playback_seconds ?? 0,
          client_updated_at: body.client_updated_at,
          updated_at: "2026-12-30T00:00:00.000Z",
        },
      });
    }
    if (url === "/api/preferences?history=1" && method === "GET") {
      return Response.json({
        ok: true,
        current: {
          version: 1,
          profile: {
            focusTopics: ["AI"],
            activeQuestions: [],
            preferredSources: [],
            avoidList: [],
          },
          updated_at: "2026-12-30T00:00:00.000Z",
        },
        history: [],
      });
    }
    if (url === "/api/preferences/proposals" && method === "GET") {
      return Response.json({ ok: true, proposals: [] });
    }
    if (url === "/api/preferences" && method === "PUT") {
      return Response.json({
        ok: true,
        current: {
          version: 2,
          profile: body,
          updated_at: "2026-12-30T00:01:00.000Z",
        },
      });
    }
    if (url === "/api/preferences/proposals/prp_1/resolve" && method === "POST") {
      return Response.json({
        ok: true,
        proposal: {
          id: "prp_1",
          base_version: 2,
          proposed: { focusTopics: ["AI"], activeQuestions: [], preferredSources: [], avoidList: [] },
          diff_summary: "ok",
          evidence: [],
          status: "accepted",
          resolved_profile_version: 3,
          created_at: "2026-12-30T00:00:00.000Z",
          resolved_at: "2026-12-30T00:02:00.000Z",
        },
        profile: {
          version: 3,
          profile: { focusTopics: ["AI"], activeQuestions: [], preferredSources: [], avoidList: [] },
          updated_at: "2026-12-30T00:02:00.000Z",
        },
      });
    }
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;

  try {
    const client = new FeedApiClient({ mode: "local", serverUrl: "", clientToken: "" });
    const note = await client.createNote("itm_1", {
      quote_excerpt: "quote",
      body_markdown: "my take",
    });
    assert.equal(note.id, "not_1");

    const prog = await client.updateProgress("itm_1", {
      read_state: "reading",
      scroll_percent: 60,
      playback_seconds: 95,
    });
    assert.equal(prog.applied, true);
    assert.equal(prog.progress?.playback_seconds, 95);

    const prefs = await client.getPreferences();
    assert.equal(prefs.supported, true);
    assert.equal(prefs.current.version, 1);

    const saved = await client.savePreferences({
      focusTopics: ["AI", "Systems"],
      activeQuestions: [],
      preferredSources: [],
      avoidList: [],
    });
    assert.equal(saved.version, 2);

    const resolved = await client.resolveProposal("prp_1", { action: "accept" });
    assert.equal(resolved.profile.version, 3);

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        "POST /api/items/itm_1/notes",
        "PATCH /api/items/itm_1/progress",
        "GET /api/preferences?history=1",
        "GET /api/preferences/proposals",
        "PUT /api/preferences",
        "POST /api/preferences/proposals/prp_1/resolve",
      ],
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("FeedApiClient in cloud mode preserves subpath prefix (/pfeed-sync) for all /v1/* requests", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    calls.push({ url, method });

    if (url.endsWith("/v1/health")) {
      return Response.json({ ok: true });
    }
    if (url.endsWith("/v1/auth/me")) {
      return Response.json({
        ok: true,
        user: { handle: "alice", display_name: "Alice" },
        token: { scope: "client" },
      });
    }
    if (url.endsWith("/v1/runner/status")) {
      return Response.json({
        ok: true,
        runnerOnline: true,
        lastSeenAt: "2026-12-30T00:00:00.000Z",
        thresholdSeconds: 90,
        runners: [],
      });
    }
    if (url.includes("/v1/feed?")) {
      return Response.json({ ok: true, items: [] });
    }
    if (url.endsWith("/v1/ingest")) {
      return Response.json(
        {
          ok: true,
          status: "queued",
          queueId: "que_1",
          itemId: "itm_1",
          extractedUrl: "https://example.com/a",
          detectedChannel: "web_list",
          deduplicated: false,
          runnerOnline: true,
          lastSeenAt: "2026-12-30T00:00:00.000Z",
        },
        { status: 202 },
      );
    }
    if (url.endsWith("/v1/items/itm_1/notes")) {
      return Response.json(
        {
          ok: true,
          note: {
            id: "not_1",
            item_id: "itm_1",
            quote_excerpt: "",
            body_markdown: "good read",
            created_at: "2026-12-30T00:00:00.000Z",
            updated_at: "2026-12-30T00:00:00.000Z",
          },
        },
        { status: 201 },
      );
    }
    if (url.endsWith("/v1/preferences?history=1")) {
      return Response.json({
        ok: true,
        current: {
          version: 1,
          profile: {
            focusTopics: [],
            activeQuestions: [],
            preferredSources: [],
            avoidList: [],
          },
          updated_at: "2026-12-30T00:00:00.000Z",
        },
        history: [],
      });
    }
    if (url.endsWith("/v1/preferences/proposals")) {
      return Response.json({ ok: true, proposals: [] });
    }
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;

  try {
    const client = new FeedApiClient({
      mode: "cloud",
      serverUrl: "https://rainpark.cn/pfeed-sync/",
      clientToken: "pfs_cli_test",
    });

    const check = await client.testCloudConnection(
      "https://rainpark.cn/pfeed-sync/",
      "pfs_cli_test",
    );
    assert.equal(check.ok, true);
    await client.listFeed({ topic: "manual" });
    await client.ingest({ text: "https://example.com/a" });
    await client.createNote("itm_1", { body_markdown: "good read" });
    await client.getPreferences();

    assert.equal(calls.length, 8);
    assert.equal(calls[0].url, "https://rainpark.cn/pfeed-sync/v1/health");
    assert.equal(calls[1].url, "https://rainpark.cn/pfeed-sync/v1/auth/me");
    assert.equal(calls[2].url, "https://rainpark.cn/pfeed-sync/v1/runner/status");
    assert.ok(calls[3].url.startsWith("https://rainpark.cn/pfeed-sync/v1/feed?"));
    assert.equal(calls[4].url, "https://rainpark.cn/pfeed-sync/v1/ingest");
    assert.equal(calls[5].url, "https://rainpark.cn/pfeed-sync/v1/items/itm_1/notes");
    assert.equal(calls[6].url, "https://rainpark.cn/pfeed-sync/v1/preferences?history=1");
    assert.equal(calls[7].url, "https://rainpark.cn/pfeed-sync/v1/preferences/proposals");
    for (const c of calls) {
      assert.ok(!c.url.includes("//v1/"), `unexpected double slash in ${c.url}`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("FeedApiClient supports invite registration and one-time shortcut token management without persisting shortcut token", async () => {
  const calls: Array<{
    url: string;
    method: string;
    auth: string | null;
    body?: Record<string, unknown>;
  }> = [];
  const store = new Map<string, string>();
  const origStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
    },
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, auth: headers.get("authorization"), body });

    if (url === "https://rainpark.cn/pfeed-sync/v1/auth/register" && method === "POST") {
      if (body?.inviteCode === "BAD-CODE") {
        return Response.json(
          { ok: false, code: "INVITE_INVALID", error: "邀请码无效" },
          { status: 403 },
        );
      }
      return Response.json(
        {
          ok: true,
          user: {
            id: "usr_new",
            handle: "bob@rainpark.cn",
            display_name: "Bob",
            role: "member",
            status: "active",
            created_at: "2026-12-31T00:00:00.000Z",
          },
          token: {
            id: "tok_cli_1",
            user_id: "usr_new",
            token_prefix: "pfs_cli_demo",
            scope: "client",
            label: "rainpark-web",
            last_used_at: null,
            created_at: "2026-12-31T00:00:00.000Z",
            revoked_at: null,
            raw_token: "pfs_cli_demo_secret_token",
          },
        },
        { status: 201 },
      );
    }

    if (url === "https://rainpark.cn/pfeed-sync/v1/tokens" && method === "POST") {
      return Response.json(
        {
          ok: true,
          token: {
            id: "tok_shc_1",
            user_id: "usr_new",
            token_prefix: "pfs_shc_demo",
            scope: "shortcut",
            label: body?.label ?? "",
            last_used_at: null,
            created_at: "2026-12-31T00:01:00.000Z",
            revoked_at: null,
            raw_token: "pfs_shc_demo_one_time_secret",
          },
        },
        { status: 201 },
      );
    }

    if (url === "https://rainpark.cn/pfeed-sync/v1/tokens" && method === "GET") {
      return Response.json({
        ok: true,
        tokens: [
          {
            id: "tok_shc_1",
            user_id: "usr_new",
            token_prefix: "pfs_shc_demo",
            scope: "shortcut",
            label: "iPhone 快捷指令",
            last_used_at: null,
            created_at: "2026-12-31T00:01:00.000Z",
            revoked_at: null,
          },
        ],
      });
    }

    if (url === "https://rainpark.cn/pfeed-sync/v1/tokens/tok_shc_1" && method === "DELETE") {
      return Response.json({ ok: true, revoked: true });
    }

    return Response.json({ ok: false, error: "unexpected" }, { status: 404 });
  }) as typeof globalThis.fetch;

  try {
    const anonClient = new FeedApiClient({
      mode: "cloud",
      serverUrl: "https://rainpark.cn/pfeed-sync/",
      clientToken: "",
    });

    await assert.rejects(
      () =>
        anonClient.registerCloudAccount({
          serverUrl: "https://rainpark.cn/pfeed-sync/",
          handle: "bob@rainpark.cn",
          inviteCode: "BAD-CODE",
        }),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "INVITE_INVALID",
    );

    const reg = await anonClient.registerCloudAccount({
      serverUrl: "https://rainpark.cn/pfeed-sync/",
      handle: "bob@rainpark.cn",
      displayName: "Bob",
      inviteCode: "PFEED-TEST-1234",
    });
    assert.equal(reg.serverUrl, "https://rainpark.cn/pfeed-sync");
    assert.equal(reg.user.handle, "bob@rainpark.cn");
    assert.equal(reg.token.scope, "client");
    assert.equal(reg.token.raw_token, "pfs_cli_demo_secret_token");
    assert.equal(calls[1].auth, null);

    const authedClient = new FeedApiClient({
      mode: "cloud",
      serverUrl: reg.serverUrl,
      clientToken: reg.token.raw_token,
    });
    const shortcutToken = await authedClient.createCloudToken({
      scope: "shortcut",
      label: "iPhone 快捷指令",
    });
    assert.equal(shortcutToken.scope, "shortcut");
    assert.equal(shortcutToken.raw_token, "pfs_shc_demo_one_time_secret");
    // Ensure shortcut token raw_token is never written to localStorage
    assert.equal(store.size, 0);

    const list = await authedClient.listCloudTokens();
    assert.equal(list.length, 1);
    assert.equal(list[0].token_prefix, "pfs_shc_demo");

    await authedClient.revokeCloudToken("tok_shc_1");
    assert.equal(calls[calls.length - 1].method, "DELETE");
    assert.equal(
      calls[calls.length - 1].url,
      "https://rainpark.cn/pfeed-sync/v1/tokens/tok_shc_1",
    );
  } finally {
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: origStorage,
    });
  }
});
