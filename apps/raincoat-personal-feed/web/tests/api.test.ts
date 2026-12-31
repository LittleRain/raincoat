import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ApiError,
  FeedApiClient,
  clearCloudSyncConfig,
  displayChannelLabel,
  extractAudioUrl,
  formatSeconds,
  loadCloudSyncConfig,
  normalizeFeedArticle,
  normalizeFeedArticleDetail,
  normalizeServerUrl,
  parseGuideObject,
  parseTimestampToSeconds,
  probeLocalBackend,
  resolveRuntimeCapabilities,
  resolveIosShortcutUrl,
  saveCloudSyncConfig,
  type CloudAccountInfo,
} from "../src/api.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { copyText } from "../src/clipboard.ts";
import {
  buildCloudManualParameters,
  IosShortcutDialog,
  isIosDevice,
  resolveShortcutInstallMode,
} from "../src/ios-shortcut.tsx";
import { LocalWorkbenchStore } from "../src/local-workbench.ts";
import { diffPreferenceProfiles } from "../src/preferences.tsx";

const MOCK_USER: CloudAccountInfo = {
  id: "usr_demo",
  username: "raincai",
  displayName: "Rain",
  avatarUrl: "",
  wechatBound: false,
};

async function withMockLocalStorageAsync<T>(
  fn: (store: Map<string, string>) => Promise<T>,
): Promise<T> {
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
    return await fn(store);
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: origStorage,
    });
  }
}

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
  assert.match(swSource, /url\.origin !== self\.location\.origin/);
  assert.match(swSource, /"\.\/"/);
  assert.match(swSource, /"\.\/index\.html"/);
  assert.doesNotMatch(swSource, /caches\.match\("\/index\.html"\)/);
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
  assert.equal(
    await probeLocalBackend({
      fetchFn: (async () =>
        Response.json({ ok: true, service: "raincoat-personal-feed" })) as typeof fetch,
    }),
    true,
  );
  assert.equal(
    await probeLocalBackend({
      fetchFn: (async () =>
        new Response("<!doctype html><html></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })) as typeof fetch,
    }),
    false,
  );
  assert.equal(
    await probeLocalBackend({
      fetchFn: (async () => new Response("Not Found", { status: 404 })) as typeof fetch,
    }),
    false,
  );
});

test("loadCloudSyncConfig purges legacy clientToken/mode keys from localStorage and only keeps serverUrl", async () => {
  await withMockLocalStorageAsync(async (store) => {
    assert.deepEqual(loadCloudSyncConfig("https://rainpark.cn/pfeed-sync/"), {
      serverUrl: "https://rainpark.cn/pfeed-sync",
    });

    // Legacy entry with clientToken + mode gets silently migrated without throwing
    store.set(
      "pfeed-connection-v1",
      JSON.stringify({
        mode: "cloud",
        serverUrl: "https://rainpark.cn/pfeed-sync/v1/",
        clientToken: "pfs_cli_legacy_should_be_purged",
      }),
    );
    const loaded = loadCloudSyncConfig("");
    assert.deepEqual(loaded, { serverUrl: "https://rainpark.cn/pfeed-sync" });
    const persisted = JSON.parse(store.get("pfeed-connection-v1") ?? "{}") as Record<
      string,
      unknown
    >;
    assert.equal("clientToken" in persisted, false);
    assert.equal("mode" in persisted, false);

    saveCloudSyncConfig({ serverUrl: "https://sync.example.com/" });
    assert.deepEqual(loadCloudSyncConfig(""), {
      serverUrl: "https://sync.example.com",
    });

    clearCloudSyncConfig();
    assert.equal(store.has("pfeed-connection-v1"), false);
  });
});

test("resolveRuntimeCapabilities NEVER forces startup login and selects browser_local workbench when public & unauthenticated", () => {
  // 1. Public static host (/pfeed/), unauthenticated -> browser_local workbench, NO startup login!
  const publicUnauthed = resolveRuntimeCapabilities(
    false,
    { serverUrl: "https://rainpark.cn/pfeed-sync" },
    null,
  );
  assert.equal(publicUnauthed.hasLocalBackend, false);
  assert.equal(publicUnauthed.isCloudAuthenticated, false);
  assert.equal(publicUnauthed.dataPlane, "browser_local");
  assert.equal(publicUnauthed.usesBrowserLocalWorkbench, true);
  assert.equal(publicUnauthed.usesCloudDataPlane, false);
  assert.equal(publicUnauthed.requiresStartupCloudLogin, false);

  // 2. Public static host (/pfeed/), authenticated -> cloud data plane
  const publicAuthed = resolveRuntimeCapabilities(
    false,
    { serverUrl: "https://rainpark.cn/pfeed-sync" },
    MOCK_USER,
  );
  assert.equal(publicAuthed.dataPlane, "cloud");
  assert.equal(publicAuthed.usesCloudDataPlane, true);
  assert.equal(publicAuthed.usesBrowserLocalWorkbench, false);
  assert.equal(publicAuthed.requiresStartupCloudLogin, false);
  assert.equal(publicAuthed.canUseCloudFeatures, true);

  // 3. Local host, unauthenticated -> local_server data plane, all local features enabled
  const localUnauthed = resolveRuntimeCapabilities(
    true,
    { serverUrl: "https://rainpark.cn/pfeed-sync" },
    null,
  );
  assert.equal(localUnauthed.dataPlane, "local_server");
  assert.equal(localUnauthed.requiresStartupCloudLogin, false);
  assert.equal(localUnauthed.canRunLocalWorkflows, true);
  assert.equal(localUnauthed.canUseLocalShortcut, true);
  assert.equal(localUnauthed.canUseCloudFeatures, false);

  // 4. Local host + logged in -> local_server stays active AND cloud features unlock
  const localAuthed = resolveRuntimeCapabilities(
    true,
    { serverUrl: "https://rainpark.cn/pfeed-sync" },
    MOCK_USER,
  );
  assert.equal(localAuthed.dataPlane, "local_server");
  assert.equal(localAuthed.canRunLocalWorkflows, true);
  assert.equal(localAuthed.canUseCloudFeatures, true);
});

test("Public unauthenticated workbench seeds 3 interactive samples and persists notes, progress & preferences locally without login", async () => {
  await withMockLocalStorageAsync(async () => {
    const store1 = new LocalWorkbenchStore({ storageKey: "test-wb-1" });
    const client1 = new FeedApiClient({
      hasLocalBackend: false,
      cloud: { serverUrl: "https://rainpark.cn/pfeed-sync" },
      cloudUser: null,
      localWorkbench: store1,
    });

    assert.equal(client1.dataPlane, "browser_local");
    assert.equal(client1.requiresStartupCloudLogin, false);

    // 1. Lists 3 pre-seeded interactive sample items
    const { items } = await client1.listFeed({});
    assert.equal(items.length, 3);
    assert.ok(items.every((it) => it.is_sample === true));

    const essay = await client1.getItem("sample_local_first_essay");
    assert.ok(essay.translation && essay.translation.paragraphs.length >= 3);
    assert.ok(essay.translation.glossary.length >= 3);

    const podcast = await client1.getItem("sample_xiaoyuzhou_podcast");
    assert.equal(podcast.media_type, "podcast");
    assert.ok(podcast.transcript && podcast.transcript.segments.length >= 4);
    assert.ok(parseGuideObject(podcast.transcript.guide)?.timeline.length);

    // 2. Write note card, update progress/bookmark, edit preferences & resolve sample proposal
    const createdNote = await client1.createNote(essay.id, {
      quote_excerpt: "ownership and immediacy",
      body_markdown: "本地优先打开即用，体验明显更好。",
    });
    assert.ok(createdNote.id);

    await client1.updateProgress(podcast.id, {
      read_state: "reading",
      scroll_percent: 55,
      playback_seconds: 270,
      is_bookmarked: true,
    });

    const prefsBefore = await client1.getPreferences();
    assert.equal(prefsBefore.current.version, 1);
    assert.equal(prefsBefore.proposals.length, 1);

    const savedPref = await client1.savePreferences({
      ...prefsBefore.current.profile,
      focusTopics: [...prefsBefore.current.profile.focusTopics, "浏览器 IndexedDB"],
    });
    assert.equal(savedPref.version, 2);

    const resolved = await client1.resolveProposal(prefsBefore.proposals[0].id, {
      action: "accept",
    });
    assert.equal(resolved.proposal.status, "accepted");
    assert.equal(resolved.profile.version, 3);

    // 3. Attempting cloud ingest while unauthenticated signals CLOUD_LOGIN_REQUIRED so UI triggers on-demand login
    await assert.rejects(
      () => client1.ingest({ text: "https://example.com/article" }),
      (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === "CLOUD_LOGIN_REQUIRED",
    );

    // 4. Reload with a fresh LocalWorkbenchStore instance -> all edits persisted!
    const store2 = new LocalWorkbenchStore({ storageKey: "test-wb-1" });
    const client2 = new FeedApiClient({
      hasLocalBackend: false,
      cloud: { serverUrl: "https://rainpark.cn/pfeed-sync" },
      cloudUser: null,
      localWorkbench: store2,
    });

    const reloadedEssay = await client2.getItem(essay.id);
    assert.ok(
      reloadedEssay.notes.some((n) => n.body_markdown.includes("本地优先打开即用")),
    );
    const reloadedPodcast = await client2.getItem(podcast.id);
    assert.equal(reloadedPodcast.read_state, "reading");
    assert.equal(reloadedPodcast.playback_seconds, 270);
    assert.equal(reloadedPodcast.is_bookmarked, true);

    const reloadedPrefs = await client2.getPreferences();
    assert.equal(reloadedPrefs.current.version, 3);
    assert.ok(reloadedPrefs.current.profile.focusTopics.includes("播客转写与语音交互"));
  });
});

test("FeedApiClient uses credentials: 'include' cookie sessions for auth, cloud feed, devices & managed shortcut, with zero Bearer header", async () => {
  const calls: Array<{
    url: string;
    method: string;
    credentials?: RequestCredentials;
    headers: Record<string, string>;
    body?: unknown;
  }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(
      new Headers(init?.headers).entries(),
    );
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, credentials: init?.credentials, headers, body });

    if (url.endsWith("/v1/auth/providers")) {
      return Response.json({
        ok: true,
        usernamePassword: true,
        inviteRequired: true,
        iosShortcutUrl: "https://www.icloud.com/shortcuts/abc123",
        wechat: { enabled: true, mode: "qrconnect" },
      });
    }
    if (url.endsWith("/v1/auth/login")) {
      return Response.json({ ok: true, user: MOCK_USER });
    }
    if (url.endsWith("/v1/auth/me")) {
      return Response.json({ ok: true, user: MOCK_USER, deviceType: "web" });
    }
    if (url.endsWith("/v1/devices") && method === "GET") {
      return Response.json({
        ok: true,
        devices: [
          {
            id: "ses_1",
            deviceType: "web",
            deviceName: "Web 浏览器",
            createdAt: "2026-12-30T00:00:00.000Z",
            lastUsedAt: "2026-12-30T01:00:00.000Z",
            expiresAt: null,
            isCurrent: true,
          },
        ],
      });
    }
    if (url.endsWith("/v1/devices/shortcut") && method === "POST") {
      return Response.json(
        {
          ok: true,
          device: {
            id: "ses_shc",
            deviceType: "ios_shortcut",
            deviceName: "iOS 公网快捷指令",
            createdAt: "2026-12-30T01:00:00.000Z",
            lastUsedAt: null,
            expiresAt: null,
            isCurrent: false,
          },
          ingestUrl: "https://rainpark.cn/pfeed-sync/v1/ingest",
          credential: "pfs_shc_managed_internal",
        },
        { status: 201 },
      );
    }
    if (url.endsWith("/v1/ingest") && method === "POST") {
      return Response.json(
        {
          ok: true,
          status: "queued",
          queueId: "que_1",
          itemId: "itm_1",
          extractedUrl: "https://example.com/post",
          detectedChannel: "web_list",
          deduplicated: false,
          runnerOnline: true,
          lastSeenAt: "2026-12-30T00:00:00.000Z",
        },
        { status: 202 },
      );
    }
    if (url.endsWith("/v1/auth/logout") && method === "POST") {
      return Response.json({ ok: true });
    }
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;

  try {
    const anon = new FeedApiClient({
      hasLocalBackend: false,
      cloud: { serverUrl: "https://rainpark.cn/pfeed-sync/" },
      cloudUser: null,
    });

    const providers = await anon.getAuthProviders();
    assert.equal(providers.wechat.enabled, true);
    assert.equal(providers.iosShortcutUrl, "https://www.icloud.com/shortcuts/abc123");
    assert.equal(
      anon.getWechatStartUrl("https://rainpark.cn/pfeed-sync", "/pfeed/"),
      "https://rainpark.cn/pfeed-sync/v1/auth/wechat/start?returnTo=%2Fpfeed%2F",
    );

    const logged = await anon.loginAccount({
      serverUrl: "https://rainpark.cn/pfeed-sync/",
      username: "raincai",
      password: "Password123!",
    });
    assert.equal(logged.user.username, "raincai");

    // Simulate on-demand continuation after login (e.g. ingesting pending link + provisioning shortcut)
    const authed = new FeedApiClient({
      hasLocalBackend: false,
      cloud: { serverUrl: logged.serverUrl },
      cloudUser: logged.user,
    });
    assert.equal(authed.dataPlane, "cloud");

    const queued = await authed.ingest({ text: "https://example.com/post" });
    assert.equal(queued.mode, "cloud");

    const devices = await authed.listConnectedDevices();
    assert.equal(devices.length, 1);

    const shortcut = await authed.provisionCloudShortcut({ reset: true });
    assert.equal(shortcut.device.deviceType, "ios_shortcut");
    assert.equal(shortcut.ingestUrl, "https://rainpark.cn/pfeed-sync/v1/ingest");

    await authed.logoutAccount();

    // Every single cloud call MUST use credentials: "include" and NEVER send Authorization header
    for (const call of calls) {
      assert.equal(call.credentials, "include", `${call.method} ${call.url} must include credentials`);
      assert.equal(call.headers.authorization, undefined, `${call.url} should use HttpOnly cookie, not Bearer`);
      assert.ok(!call.url.includes("//v1/"), `unexpected double slash in ${call.url}`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Web UI sources completely remove all user-visible 令牌 / Token concepts", () => {
  const webSrcDir = resolve(import.meta.dirname, "../src");
  const files = readdirSync(webSrcDir).filter(
    (f) => f.endsWith(".ts") || f.endsWith(".tsx"),
  );
  const forbiddenPatterns = [
    /令牌/,
    /\bToken\b/,
    /Client Token/i,
    /Shortcut Token/i,
    /Runner Token/i,
    /已有 Token 登录/,
    /签发.*Token/i,
    /访问令牌/,
    /X-PFeed-Token/i,
  ];
  for (const file of files) {
    const src = readFileSync(resolve(webSrcDir, file), "utf8");
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(
        src,
        pattern,
        `web/src/${file} must not contain user-visible token/令牌 copy matching ${pattern}`,
      );
    }
  }
  assert.equal(
    files.includes("shortcut-token.tsx"),
    false,
    "legacy shortcut-token.tsx must be deleted",
  );
});

test("iPhone and desktop-mode iPad avoid unsigned downloads, Mac offers signing", (t) => {
  const nav = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5 };
  t.mock.getter(globalThis, "navigator", () => nav as Navigator);
  const cloud = { serverUrl: "https://example.org/pfeed-sync" };
  const client = new FeedApiClient({ hasLocalBackend: false, cloud, cloudUser: MOCK_USER });
  const render = () => renderToStaticMarkup(createElement(IosShortcutDialog, {
    api: async () => { throw new Error("unexpected request"); },
    client, cloudConfig: cloud, onRequestCloudAuth() {}, onClose() {},
  }));
  const url = "https://www.icloud.com/shortcuts/abc123";
  assert.equal(isIosDevice(), true);
  assert.equal(resolveShortcutInstallMode({ isIos: true, icloudUrl: url }), "ios_icloud");
  assert.equal(resolveShortcutInstallMode({ isIos: true }), "ios_manual");
  assert.doesNotMatch(render(), /下载快捷指令文件（供 Mac 签名）/);
  Object.assign(nav, { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel" });
  assert.equal(isIosDevice(), true);
  assert.match(render(), /生成个人专属配置/);
  nav.maxTouchPoints = 0;
  assert.equal(isIosDevice(), false);
  assert.equal(resolveShortcutInstallMode({ isIos: false, icloudUrl: url }), "desktop_download");
  assert.match(render(), /下载快捷指令文件（供 Mac 签名）/);
  assert.match(render(), /shortcuts sign --mode people-who-know-me -i raincoat-feed-ingest.shortcut/);
});

test("official iCloud build URL takes precedence and manual values preserve the sync prefix", () => {
  const url = "https://www.icloud.com/shortcuts/abc123";
  assert.equal(resolveIosShortcutUrl(url, url + "def"), url + "def");
  assert.equal(resolveIosShortcutUrl(url, "http://www.icloud.com/shortcuts/abc"), url);
  for (const raw of ["https://www.icloud.com.evil.test/shortcuts/abc", "https://www.icloud.com/photos/abc", "invalid"]) {
    assert.equal(resolveIosShortcutUrl(raw, ""), null);
  }
  const ingestUrl = "https://example.org/pfeed-sync/v1/ingest";
  const params = buildCloudManualParameters({ ingestUrl, credential: "demo" });
  assert.equal(params.ingestUrl, ingestUrl);
  assert.equal(params.authHeaderValue, "Bearer demo");
  assert.deepEqual(Object.keys(JSON.parse(params.jsonTemplate)), ["text", "url"]);
  assert.equal(new RegExp(params.urlMatchRegex).exec("分享 https://example.org。")?.[0], "https://example.org");
});

test("clipboard uses native write and cleans up selected textarea after fallback or denial", async (t) => {
  const value = "配置 demo";
  let written = "";
  const clipboard = { async writeText(text: string) { written = text; } };
  t.mock.getter(globalThis, "navigator", () => ({ clipboard }) as Navigator);
  assert.equal(await copyText(value), true);
  assert.equal(written, value);
  clipboard.writeText = async () => { throw new Error("denied"); };
  let removed = 0;
  let range: number[] = [];
  const area = {
    value: "", style: {}, focus() {}, select() {},
    setSelectionRange(start: number, end: number) { range = [start, end]; },
    remove() { removed++; },
  };
  const doc = {
    createElement: () => area, body: { appendChild() {} },
    execCommand: (command: string) => command === "copy",
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  try {
    assert.equal(await copyText(value), true);
    assert.equal(area.value, value);
    assert.deepEqual(range, [0, value.length]);
    doc.execCommand = () => { throw new Error("denied"); };
    assert.equal(await copyText(value), false);
    assert.equal(removed, 2);
  } finally {
    Reflect.deleteProperty(globalThis, "document");
  }
});
