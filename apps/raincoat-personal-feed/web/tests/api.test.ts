import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ApiError,
  FeedApiClient,
  clearCloudSyncConfig,
  displayChannelLabel,
  extractAudioUrl,
  formatSeconds,
  loadCloudSyncConfig,
  logoutCloudSession,
  normalizeFeedArticle,
  normalizeFeedArticleDetail,
  normalizeServerUrl,
  parseGuideObject,
  parseTimestampToSeconds,
  probeLocalBackend,
  resolveRuntimeCapabilities,
  saveCloudSyncConfig,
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

test("probeLocalBackend detects same-origin /api/health JSON and rejects static HTML or 404", async () => {
  // 1. Local Personal Feed server returning JSON { ok: true, service: "raincoat-personal-feed" }
  const localOk = await probeLocalBackend({
    fetchFn: (async () =>
      Response.json({ ok: true, service: "raincoat-personal-feed" })) as typeof fetch,
  });
  assert.equal(localOk, true);

  // 2. Older local server returning plain JSON { ok: true }
  const legacyLocalOk = await probeLocalBackend({
    fetchFn: (async () => Response.json({ ok: true })) as typeof fetch,
  });
  assert.equal(legacyLocalOk, true);

  // 3. Remote static host returning SPA HTML fallback with 200
  const spaHtml = await probeLocalBackend({
    fetchFn: (async () =>
      new Response("<!doctype html><html></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch,
  });
  assert.equal(spaHtml, false);

  // 4. Remote static host returning 404
  const notFound = await probeLocalBackend({
    fetchFn: (async () =>
      new Response("Not Found", { status: 404 })) as typeof fetch,
  });
  assert.equal(notFound, false);

  // 5. Unrelated /api/health from another service
  const otherService = await probeLocalBackend({
    fetchFn: (async () =>
      Response.json({ ok: true, service: "unrelated-service" })) as typeof fetch,
  });
  assert.equal(otherService, false);

  // 6. Network failure
  const networkError = await probeLocalBackend({
    fetchFn: (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch,
  });
  assert.equal(networkError, false);
});

test("loadCloudSyncConfig smoothly migrates legacy localStorage keys (mode, syncUrl, clientToken) and blocks shortcut token persistence", () => {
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
    // 1. Clean empty localStorage without defaultSyncUrl
    assert.deepEqual(loadCloudSyncConfig(""), {
      serverUrl: "",
      clientToken: "",
    });

    // 2. Empty localStorage with hosted defaultSyncUrl pre-fills serverUrl without forcing mode
    assert.deepEqual(loadCloudSyncConfig("https://rainpark.cn/pfeed-sync/"), {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });

    // 3. Legacy { mode: "cloud", serverUrl, clientToken } preserves existing logged-in token
    store.set(
      "pfeed-connection-v1",
      JSON.stringify({
        mode: "cloud",
        serverUrl: "https://rainpark.cn/pfeed-sync/v1/",
        clientToken: "pfs_cli_existing_user",
      }),
    );
    assert.deepEqual(loadCloudSyncConfig(""), {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "pfs_cli_existing_user",
    });

    // 4. Legacy { mode: "local", syncUrl, clientToken } preserves saved cloud token & migrates syncUrl
    store.set(
      "pfeed-connection-v1",
      JSON.stringify({
        mode: "local",
        syncUrl: "https://sync.example.com/pfeed-sync/",
        clientToken: "pfs_cli_kept_token",
      }),
    );
    assert.deepEqual(loadCloudSyncConfig("https://rainpark.cn/pfeed-sync"), {
      serverUrl: "https://sync.example.com/pfeed-sync",
      clientToken: "pfs_cli_kept_token",
    });

    // 5. Legacy { mode: "local", serverUrl: "", clientToken: "" } falls back to defaultSyncUrl cleanly
    store.set(
      "pfeed-connection-v1",
      JSON.stringify({ mode: "local", serverUrl: "", clientToken: "" }),
    );
    assert.deepEqual(loadCloudSyncConfig("https://rainpark.cn/pfeed-sync"), {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });

    // 6. Malformed JSON in localStorage never throws
    store.set("pfeed-connection-v1", "{bad-json");
    assert.deepEqual(loadCloudSyncConfig("https://rainpark.cn/pfeed-sync"), {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });

    // 7. saveCloudSyncConfig strips legacy mode and rejects shortcut token persistence
    const saved = saveCloudSyncConfig({
      serverUrl: "https://rainpark.cn/pfeed-sync/",
      clientToken: "pfs_cli_valid",
    });
    assert.deepEqual(saved, {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "pfs_cli_valid",
    });
    const rawSaved = JSON.parse(store.get("pfeed-connection-v1") ?? "{}") as Record<
      string,
      unknown
    >;
    assert.equal(Object.hasOwn(rawSaved, "mode"), false);

    assert.throws(
      () =>
        saveCloudSyncConfig({
          serverUrl: "https://rainpark.cn/pfeed-sync",
          clientToken: "pfs_shc_must_never_persist",
        }),
      (err: unknown) =>
        err instanceof ApiError && err.code === "SHORTCUT_TOKEN_NOT_PERSISTABLE",
    );

    // Also guard on read if a shortcut token somehow landed in storage
    store.set(
      "pfeed-connection-v1",
      JSON.stringify({
        serverUrl: "https://rainpark.cn/pfeed-sync",
        clientToken: "pfs_shc_injected",
      }),
    );
    assert.deepEqual(loadCloudSyncConfig(""), {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });

    // 8. Logout clears clientToken while retaining serverUrl for quick re-login
    const loggedOut = logoutCloudSession("https://rainpark.cn/pfeed-sync/", "");
    assert.deepEqual(loggedOut, {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });
    assert.deepEqual(loadCloudSyncConfig(""), {
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "",
    });

    // 9. clearCloudSyncConfig removes stored key
    clearCloudSyncConfig();
    assert.equal(store.has("pfeed-connection-v1"), false);
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: origStorage,
    });
  }
});

test("resolveRuntimeCapabilities guarantees local-first zero-login default, local+cloud coexistence, lossless logout, and remote login guidance", () => {
  // 1. Local host, not logged into cloud (even if defaultSyncUrl is prefilled):
  //    full local capabilities enabled, NO startup login popup!
  const localUnauthed = resolveRuntimeCapabilities(true, {
    serverUrl: "https://rainpark.cn/pfeed-sync",
    clientToken: "",
  });
  assert.equal(localUnauthed.hasLocalBackend, true);
  assert.equal(localUnauthed.isCloudAuthenticated, false);
  assert.equal(localUnauthed.usesCloudDataPlane, false);
  assert.equal(localUnauthed.requiresStartupCloudLogin, false);
  assert.equal(localUnauthed.canRunLocalWorkflows, true);
  assert.equal(localUnauthed.canUseLocalSettings, true);
  assert.equal(localUnauthed.canUseLocalShortcut, true);
  assert.equal(localUnauthed.canUseCloudFeatures, false);

  // 2. Local host, after on-demand cloud login:
  //    ALL local capabilities stay enabled alongside cloud capabilities!
  const localWithCloud = resolveRuntimeCapabilities(true, {
    serverUrl: "https://rainpark.cn/pfeed-sync",
    clientToken: "pfs_cli_user1",
  });
  assert.equal(localWithCloud.hasLocalBackend, true);
  assert.equal(localWithCloud.isCloudAuthenticated, true);
  assert.equal(localWithCloud.usesCloudDataPlane, false);
  assert.equal(localWithCloud.requiresStartupCloudLogin, false);
  assert.equal(localWithCloud.canRunLocalWorkflows, true);
  assert.equal(localWithCloud.canUseLocalSettings, true);
  assert.equal(localWithCloud.canUseLocalShortcut, true);
  assert.equal(localWithCloud.canUseCloudFeatures, true);

  // 3. Remote static host (/pfeed/), no local backend, not logged in:
  //    naturally requires cloud login; local-only features cleanly disabled.
  const remoteUnauthed = resolveRuntimeCapabilities(false, {
    serverUrl: "https://rainpark.cn/pfeed-sync",
    clientToken: "",
  });
  assert.equal(remoteUnauthed.hasLocalBackend, false);
  assert.equal(remoteUnauthed.isCloudAuthenticated, false);
  assert.equal(remoteUnauthed.usesCloudDataPlane, true);
  assert.equal(remoteUnauthed.requiresStartupCloudLogin, true);
  assert.equal(remoteUnauthed.canRunLocalWorkflows, false);
  assert.equal(remoteUnauthed.canUseLocalSettings, false);
  assert.equal(remoteUnauthed.canUseLocalShortcut, false);
  assert.equal(remoteUnauthed.canUseCloudFeatures, false);

  // 4. Remote static host (/pfeed/), logged into cloud:
  //    no startup login prompt, uses cloud data plane & cloud features.
  const remoteAuthed = resolveRuntimeCapabilities(false, {
    serverUrl: "https://rainpark.cn/pfeed-sync",
    clientToken: "pfs_cli_user1",
  });
  assert.equal(remoteAuthed.hasLocalBackend, false);
  assert.equal(remoteAuthed.isCloudAuthenticated, true);
  assert.equal(remoteAuthed.usesCloudDataPlane, true);
  assert.equal(remoteAuthed.requiresStartupCloudLogin, false);
  assert.equal(remoteAuthed.canUseCloudFeatures, true);
});

test("FeedApiClient with local backend uses /api/* by default and coexists with cloud sync /v1/* after login, then falls back cleanly on logout", async () => {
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
    if (url.startsWith("/api/feed?") && method === "GET") {
      return Response.json([]);
    }
    if (url === "https://rainpark.cn/pfeed-sync/v1/runner/status" && method === "GET") {
      return Response.json({
        ok: true,
        runnerOnline: true,
        lastSeenAt: "2026-12-31T00:00:00.000Z",
        thresholdSeconds: 90,
        runners: [],
      });
    }
    if (url === "https://rainpark.cn/pfeed-sync/v1/tokens" && method === "POST") {
      return Response.json(
        {
          ok: true,
          token: {
            id: "tok_shc_local",
            user_id: "usr_1",
            token_prefix: "pfs_shc_loc",
            scope: "shortcut",
            label: "iPhone",
            last_used_at: null,
            created_at: "2026-12-31T00:00:00.000Z",
            revoked_at: null,
            raw_token: "pfs_shc_loc_secret",
          },
        },
        { status: 201 },
      );
    }
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;

  try {
    // Stage 1: Local-only (unauthenticated) — zero login required, full local parity
    const localOnly = new FeedApiClient({
      hasLocalBackend: true,
      cloud: { serverUrl: "", clientToken: "" },
    });
    assert.equal(localOnly.requiresStartupCloudLogin, false);
    assert.equal(localOnly.isCloudAuthenticated, false);
    assert.equal(await localOnly.getRunnerStatus(), null);

    const note = await localOnly.createNote("itm_1", {
      quote_excerpt: "quote",
      body_markdown: "my take",
    });
    assert.equal(note.id, "not_1");

    const prog = await localOnly.updateProgress("itm_1", {
      read_state: "reading",
      scroll_percent: 60,
      playback_seconds: 95,
    });
    assert.equal(prog.applied, true);
    assert.equal(prog.progress?.playback_seconds, 95);

    const prefs = await localOnly.getPreferences();
    assert.equal(prefs.supported, true);
    assert.equal(prefs.current.version, 1);

    const saved = await localOnly.savePreferences({
      focusTopics: ["AI", "Systems"],
      activeQuestions: [],
      preferredSources: [],
      avoidList: [],
    });
    assert.equal(saved.version, 2);

    const resolved = await localOnly.resolveProposal("prp_1", { action: "accept" });
    assert.equal(resolved.profile.version, 3);

    // Stage 2: Local + Cloud logged in — local /api/* keeps working AND cloud /v1/* unlocks!
    const localPlusCloud = new FeedApiClient({
      hasLocalBackend: true,
      cloud: {
        serverUrl: "https://rainpark.cn/pfeed-sync",
        clientToken: "pfs_cli_test",
      },
    });
    assert.equal(localPlusCloud.hasLocalBackend, true);
    assert.equal(localPlusCloud.isCloudAuthenticated, true);
    assert.equal(localPlusCloud.usesCloudDataPlane, false);

    await localPlusCloud.listFeed({ topic: "manual" });
    const runner = await localPlusCloud.getRunnerStatus();
    assert.equal(runner?.runnerOnline, true);
    const shortcutTok = await localPlusCloud.createCloudToken({
      scope: "shortcut",
      label: "iPhone",
    });
    assert.equal(shortcutTok.raw_token, "pfs_shc_loc_secret");

    // Stage 3: After cloud logout — local /api/* continues cleanly with zero breakage
    const afterLogout = new FeedApiClient({
      hasLocalBackend: true,
      cloud: {
        serverUrl: "https://rainpark.cn/pfeed-sync",
        clientToken: "",
      },
    });
    assert.equal(afterLogout.isCloudAuthenticated, false);
    assert.equal(afterLogout.requiresStartupCloudLogin, false);
    assert.equal(await afterLogout.getRunnerStatus(), null);
    await afterLogout.listFeed({ topic: "manual" });

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        "POST /api/items/itm_1/notes",
        "PATCH /api/items/itm_1/progress",
        "GET /api/preferences?history=1",
        "GET /api/preferences/proposals",
        "PUT /api/preferences",
        "POST /api/preferences/proposals/prp_1/resolve",
        "GET /api/feed?manualOnly=1&tier=all&sort=score&q=&limit=30&offset=0",
        "GET https://rainpark.cn/pfeed-sync/v1/runner/status",
        "POST https://rainpark.cn/pfeed-sync/v1/tokens",
        "GET /api/feed?manualOnly=1&tier=all&sort=score&q=&limit=30&offset=0",
      ],
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("FeedApiClient without local backend (remote /pfeed/ static host) requires cloud login and routes all /v1/* calls with subpath prefix", async () => {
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
    const unauthedRemote = new FeedApiClient({
      hasLocalBackend: false,
      cloud: {
        serverUrl: "https://rainpark.cn/pfeed-sync/",
        clientToken: "",
      },
    });
    assert.equal(unauthedRemote.requiresStartupCloudLogin, true);
    await assert.rejects(
      () => unauthedRemote.listFeed({}),
      (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === "MISSING_TOKEN",
    );

    const client = new FeedApiClient({
      hasLocalBackend: false,
      cloud: {
        serverUrl: "https://rainpark.cn/pfeed-sync/",
        clientToken: "pfs_cli_test",
      },
    });
    assert.equal(client.requiresStartupCloudLogin, false);
    assert.equal(client.usesCloudDataPlane, true);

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
      hasLocalBackend: false,
      cloud: {
        serverUrl: "https://rainpark.cn/pfeed-sync/",
        clientToken: "",
      },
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
      hasLocalBackend: true,
      cloud: {
        serverUrl: reg.serverUrl,
        clientToken: reg.token.raw_token,
      },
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

test("on-demand cloud login flow on local host seamlessly continues shortcut token issuance and rolls back losslessly on logout", async () => {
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
    if (url === "https://rainpark.cn/pfeed-sync/v1/health") {
      return Response.json({ ok: true });
    }
    if (url === "https://rainpark.cn/pfeed-sync/v1/auth/me") {
      return Response.json({
        ok: true,
        user: { handle: "alice", display_name: "Alice" },
        token: { scope: "client" },
      });
    }
    if (url === "https://rainpark.cn/pfeed-sync/v1/runner/status") {
      return Response.json({
        ok: true,
        runnerOnline: true,
        lastSeenAt: "2026-12-31T00:00:00.000Z",
        thresholdSeconds: 90,
        runners: [],
      });
    }
    if (url === "https://rainpark.cn/pfeed-sync/v1/tokens" && method === "POST") {
      return Response.json(
        {
          ok: true,
          token: {
            id: "tok_shc_ondemand",
            user_id: "usr_alice",
            token_prefix: "pfs_shc_ond",
            scope: "shortcut",
            label: "离家快捷指令",
            last_used_at: null,
            created_at: "2026-12-31T00:00:00.000Z",
            revoked_at: null,
            raw_token: "pfs_shc_ond_raw_memory_only",
          },
        },
        { status: 201 },
      );
    }
    if (url.startsWith("/api/feed?")) {
      return Response.json([]);
    }
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;

  try {
    // 1. Local host starts unauthenticated: full local works, no startup login prompt
    const initialConfig = loadCloudSyncConfig("https://rainpark.cn/pfeed-sync");
    const localClient = new FeedApiClient({ hasLocalBackend: true, cloud: initialConfig });
    assert.equal(localClient.requiresStartupCloudLogin, false);
    assert.equal(localClient.isCloudAuthenticated, false);
    await localClient.listFeed({});

    // 2. User triggers Cloud iOS Shortcut / issue token on demand -> captures continuation
    let issuedRawToken = "";
    let prompted = false;
    let pendingContinuation:
      | ((nextClient: FeedApiClient) => Promise<void>)
      | null = null;

    if (!localClient.isCloudAuthenticated) {
      prompted = true;
      pendingContinuation = async (nextClient) => {
        const tok = await nextClient.createCloudToken({
          scope: "shortcut",
          label: "离家快捷指令",
        });
        issuedRawToken = tok.raw_token;
      };
    }
    assert.equal(prompted, true);

    // 3. User completes login inside on-demand modal
    const check = await localClient.testCloudConnection(
      "https://rainpark.cn/pfeed-sync",
      "pfs_cli_alice",
    );
    assert.equal(check.tokenScope, "client");
    const savedConfig = saveCloudSyncConfig({
      serverUrl: "https://rainpark.cn/pfeed-sync",
      clientToken: "pfs_cli_alice",
    });
    const authedLocalClient = new FeedApiClient({
      hasLocalBackend: true,
      cloud: savedConfig,
    });
    assert.equal(authedLocalClient.hasLocalBackend, true);
    assert.equal(authedLocalClient.isCloudAuthenticated, true);
    assert.equal(authedLocalClient.capabilities.canRunLocalWorkflows, true);
    assert.equal(authedLocalClient.capabilities.canUseLocalSettings, true);
    assert.equal(authedLocalClient.capabilities.canUseCloudFeatures, true);

    // 4. Continuation runs seamlessly to issue the one-time shortcut token
    assert.ok(pendingContinuation);
    await pendingContinuation(authedLocalClient);
    assert.equal(issuedRawToken, "pfs_shc_ond_raw_memory_only");

    // Verify shortcut token is NEVER persisted in localStorage
    const persisted = store.get("pfeed-connection-v1") ?? "";
    assert.ok(persisted.includes("pfs_cli_alice"));
    assert.ok(!persisted.includes("pfs_shc_"));

    // 5. Logout clears cloud token cleanly while keeping full local capabilities intact
    const loggedOutConfig = logoutCloudSession(savedConfig.serverUrl, "");
    const backToLocalOnly = new FeedApiClient({
      hasLocalBackend: true,
      cloud: loggedOutConfig,
    });
    assert.equal(backToLocalOnly.isCloudAuthenticated, false);
    assert.equal(backToLocalOnly.requiresStartupCloudLogin, false);
    assert.equal(backToLocalOnly.capabilities.canRunLocalWorkflows, true);
    assert.equal(backToLocalOnly.capabilities.canUseLocalSettings, true);
    await backToLocalOnly.listFeed({});
  } finally {
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: origStorage,
    });
  }
});

test("web UI sources remove dual-mode switching copy and remote local-mode fallback button", () => {
  const srcFiles = [
    "../src/api.ts",
    "../src/main.tsx",
    "../src/cloud-auth.tsx",
    "../src/ios-shortcut.tsx",
    "../src/shortcut-token.tsx",
    "../src/workflows.tsx",
    "../src/notes-panel.tsx",
    "../src/preferences.tsx",
  ];
  const forbiddenPatterns = [
    /纯本地模式/,
    /云端同步模式/,
    /改用纯本地模式/,
    /切回纯本地模式/,
    /切回本地模式/,
  ];
  for (const rel of srcFiles) {
    const content = readFileSync(resolve(import.meta.dirname, rel), "utf8");
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(
        content,
        pattern,
        `Forbidden dual-mode pattern ${pattern} found in ${rel}`,
      );
    }
  }
});
