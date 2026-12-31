import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  CollectorError,
  FeedDB,
  FeedEngine,
  RunnerDaemon,
  SkillRegistry,
  SyncClient,
  appRoot,
  cleanupOrphanMediaDirs,
  createAppServer,
  createLocalAgentClient,
  getLatestProfile,
  normalizeSyncBaseUrl,
  parseRunnerCliArgs,
  proposePreferenceUpdate,
  rawItem,
  runRunnerCli,
  sanitizeMediaMetaForCloud,
  sanitizeTextForCloud,
  sanitizeUrlForCloud,
  saveItemTranscript,
  saveProfile,
  scoreItem,
  serializeReadyResultForCloud,
  upsertItemTranslation,
  validateCloudResultPayload,
  type ChannelSkill,
  type RunnerDaemonEvent,
  type Runtime,
} from "../src/index.js";

process.env.PFEED_LLM_API_KEY = "";
process.env.PFEED_ENABLE_BUCK = "false";
delete process.env.PFEED_WECHAT_COMMAND;
delete process.env.PFEED_EGO_COMMAND;

interface LoadedSyncServerModule {
  SyncDB: new (dbPath: string) => {
    createInvite: (opts?: { note?: string; maxUses?: number }) => { code: string };
    close: () => void;
  };
  createSyncServer: (opts: { db: unknown }) => Server;
}

async function loadSyncServerModule(): Promise<LoadedSyncServerModule> {
  const isTsRuntime = import.meta.url.endsWith(".ts");
  const candidate = resolve(
    appRoot,
    isTsRuntime
      ? "../raincoat-personal-feed-sync/src/index.ts"
      : "../raincoat-personal-feed-sync/dist/src/index.js",
  );
  const modUrl = pathToFileURL(candidate).href;
  return (await import(modUrl)) as LoadedSyncServerModule;
}

async function startRealSyncServer(dir: string) {
  const { SyncDB, createSyncServer } = await loadSyncServerModule();
  const dbPath = join(dir, "sync.sqlite");
  const syncDb = new SyncDB(dbPath);
  const server = createSyncServer({ db: syncDb });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const invite = syncDb.createInvite({ note: "w1c-e2e-test", maxUses: 5 });
  const username = "runner_e2e";
  const password = "RunnerPassword123!";

  const registerRes = await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      inviteCode: invite.code,
      username,
      password,
      displayName: "Runner E2E",
    }),
  });
  assert.equal(registerRes.status, 201);
  const setCookie = registerRes.headers.get("set-cookie") ?? "";
  const cookieMatch = setCookie.match(/pfeed_session=([^;]+)/);
  assert.ok(cookieMatch, "register should set pfeed_session cookie");
  const clientToken = decodeURIComponent(cookieMatch[1]);

  const macLoginRes = await fetch(`${baseUrl}/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username,
      password,
      deviceType: "mac_companion",
      deviceName: "macbook-local-runner",
    }),
  });
  assert.equal(macLoginRes.status, 200);
  const macBody = (await macLoginRes.json()) as { credential: string };
  const runnerToken = macBody.credential;

  const shortcutRes = await fetch(`${baseUrl}/v1/devices/shortcut`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `pfeed_session=${clientToken}`,
    },
    body: JSON.stringify({ deviceName: "iphone-shortcut" }),
  });
  assert.equal(shortcutRes.status, 201);
  const shortcutBody = (await shortcutRes.json()) as { credential: string };
  const shortcutToken = shortcutBody.credential;

  return {
    baseUrl,
    dbPath,
    syncDb,
    server,
    username,
    password,
    clientToken,
    runnerToken,
    shortcutToken,
    async close() {
      await new Promise<void>((res, rej) =>
        server.close((err) => (err ? rej(err) : res())),
      );
      syncDb.close();
    },
  };
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 5000,
  intervalMs = 30,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for condition${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

function dumpAllSqliteStrings(dbPath: string): string {
  const sql = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const tables = sql
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ name: string }>;
    const chunks: string[] = [];
    for (const { name } of tables) {
      const rows = sql.prepare(`SELECT * FROM "${name}"`).all();
      chunks.push(JSON.stringify({ table: name, rows }));
    }
    return chunks.join("\n");
  } finally {
    sql.close();
  }
}

test("sanitizer enforces explicit allowlist and strips xsec_token, cookies, CLI keys, ~/.dsh and raw HTML", () => {
  assert.equal(
    sanitizeUrlForCloud(
      "https://www.xiaohongshu.com/explore/67890abcdef1234567890abc?xsec_token=TOP_SECRET&xsec_source=pc_feed&utm_source=ios&keep=1",
    ),
    "https://www.xiaohongshu.com/explore/67890abcdef1234567890abc?keep=1",
  );

  const dirtyText = [
    "原文链接 https://www.xiaohongshu.com/explore/67890?xsec_token=SECRET999&a=1",
    "Cookie: web_session=super_secret_cookie_123456",
    "Authorization: Bearer pfs_run_secret_token_abcdef123456",
    "OPENAI_API_KEY=sk-testsecretkey123456789",
    "读取 ~/.dsh/credentials 失败",
  ].join("\n");
  const clean = sanitizeTextForCloud(dirtyText);
  assert.ok(!/xsec_token/i.test(clean));
  assert.ok(!/SECRET999/.test(clean));
  assert.ok(!/super_secret_cookie_123456/.test(clean));
  assert.ok(!/pfs_run_secret_token_abcdef123456/.test(clean));
  assert.ok(!/sk-testsecretkey123456789/.test(clean));
  assert.ok(!/\.dsh\/credentials/i.test(clean));
  assert.ok(clean.includes("https://www.xiaohongshu.com/explore/67890?a=1"));

  const cleanHtml = sanitizeTextForCloud(
    "<!doctype html><html><head><script>alert(1)</script></head><body><h1>标题</h1><p>正文</p></body></html>",
  );
  assert.ok(!/<html/i.test(cleanHtml));
  assert.ok(!/<script/i.test(cleanHtml));
  assert.ok(cleanHtml.includes("标题"));

  const cleanMeta = sanitizeMediaMetaForCloud({
    durationSeconds: 1845,
    audioUrl: "https://cdn.example.com/ep1.mp3?access_token=secret&v=2",
    audioType: "audio/mpeg",
    coverUrl: "https://cdn.example.com/cover.jpg?xsec_token=leak",
    podcastTitle: "技术播客",
    transcriptUrl: "https://cdn.example.com/ep1.vtt",
    tags: ["AI", "Local-first"],
    // Non-allowlisted / local-only fields must be dropped:
    localMeta: { xsec_token: "SHOULD_NEVER_SYNC" },
    raw_html: "<html><body>bad</body></html>",
    noteType: "video",
  } as Record<string, unknown>);

  assert.deepEqual(cleanMeta, {
    durationSec: 1845,
    audioUrl: "https://cdn.example.com/ep1.mp3?v=2",
    coverUrl: "https://cdn.example.com/cover.jpg",
    podcastTitle: "技术播客",
    hasTranscript: true,
    mimeType: "audio/mpeg",
    tags: ["AI", "Local-first"],
  });

  const violations = validateCloudResultPayload({
    queueId: "que_1",
    runnerId: "mac-1",
    status: "ready",
    localMeta: { xsec_token: "abc" },
    item: {
      title: "ok",
      raw_html: "<html><body>secret</body></html>",
    },
  });
  assert.ok(violations.length >= 2);
  assert.ok(violations.some((v) => v.path.includes("localMeta")));
  assert.ok(violations.some((v) => v.path.includes("raw_html")));

  // Ensure serializeReadyResultForCloud drops non-allowlisted fields and produces valid payload.
  const dir = mkdtempSync(join(tmpdir(), "pfeed-sanitizer-"));
  const db = new FeedDB(join(dir, "feed.sqlite"));
  try {
    const inserted = db.insertItem(
      rawItem({
        canonical_url: "https://example.com/post?xsec_token=LEAK123&id=42",
        title: "带敏感字样测试",
        body_markdown: "正文 Bearer secret_token_1234567890123 与 sk-abcdef123456",
        media_urls: ["https://cdn.example.com/1.png?xsec_token=LEAK999"],
        media_type: "podcast",
        media_meta: {
          durationSeconds: 600,
          audioUrl: "https://cdn.example.com/a.mp3?api_key=bad",
          audioType: "audio/mpeg",
        },
        local_meta: { xsec_token: "LOCAL_ONLY" },
      }),
      {
        topic_id: "manual",
        channel: "xiaohongshu",
        fetch_mode: "browser",
        source_label: "手动收录",
        is_manual_ingest: 1,
      },
    );
    const serialized = serializeReadyResultForCloud({
      queueId: "que_1",
      itemId: "itm_1",
      runnerId: "mac-1",
      leaseToken: "lse_1",
      item: inserted,
    });
    assert.equal(serialized.item.channel, "xhs");
    assert.equal(serialized.item.canonicalUrl, "https://example.com/post?id=42");
    assert.deepEqual(serialized.item.mediaUrls, ["https://cdn.example.com/1.png"]);
    assert.equal(serialized.item.mediaMeta?.durationSec, 600);
    assert.equal(serialized.item.mediaMeta?.audioUrl, "https://cdn.example.com/a.mp3");
    assert.equal(validateCloudResultPayload(serialized as unknown as Record<string, unknown>).length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("End-to-end RunnerDaemon <-> real raincoat-personal-feed-sync: offline enqueue, heartbeat, ready sync without secrets, Spec A auth_expired & client retry recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-runner-e2e-"));
  const sync = await startRealSyncServer(dir);
  const localDb = new FeedDB(join(dir, "local-feed.sqlite"));
  const mediaTempDir = join(dir, "pfeed-media");
  mkdirSync(mediaTempDir, { recursive: true });

  // Seed one stale orphan dir (>2h) and one fresh dir (<2h) to verify startup cleanup.
  const staleDir = join(mediaTempDir, "orphan-old-job");
  const freshDir = join(mediaTempDir, "active-recent-job");
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, "audio.mp3"), "old-temp-audio");
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
  utimesSync(staleDir, threeHoursAgo, threeHoursAgo);
  mkdirSync(freshDir, { recursive: true });
  writeFileSync(join(freshDir, "audio.mp3"), "recent-temp-audio");

  let authExpiredAttempts = 0;
  let shouldFailAuthExpired = true;
  const observedRetryInputs: string[] = [];

  const stubXhsSkill: ChannelSkill = {
    manifest: {
      id: "xhs",
      channel: "xiaohongshu",
      name: "小红书",
      version: "1.0.0",
      minAppVersion: "0.1.0",
      description: "Offline stub XHS skill for W1C E2E test",
      urlPatterns: ["xiaohongshu.com/explore/*"],
      requiresAuth: true,
      capabilities: {
        ingestUrl: true,
        scanFeed: false,
        mediaTypes: ["article", "video"],
      },
      authHint: "请回到 Mac 打开浏览器刷新小红书登录态后点击重试。",
    },
    matchUrl(url) {
      return /^https?:\/\/(?:www\.)?xiaohongshu\.com\/explore\//i.test(url);
    },
    normalizeUrl(url) {
      const u = new URL(url);
      return `https://www.xiaohongshu.com${u.pathname}`;
    },
    async healthCheck() {
      return {
        ok: true,
        skillId: "xhs",
        status: "ready",
        message: "stub ready",
      };
    },
    async ingestUrl(url, ctx) {
      observedRetryInputs.push(ctx.rawShareText ?? url);
      if (url.includes("666666666666666666666666")) {
        authExpiredAttempts += 1;
        if (shouldFailAuthExpired) {
          throw new CollectorError(
            "auth_expired",
            "小红书登录态失效 xsec_token=FAIL_SECRET_000 Cookie: web_session=leaked_session_cookie",
          );
        }
        return {
          skillId: "xhs",
          channel: "xiaohongshu",
          fetchMode: "browser",
          mediaType: "article",
          mediaMeta: {
            coverUrl: "https://cdn.example.com/recovered-cover.jpg?xsec_token=SHOULD_STRIP",
            tags: ["重登恢复", "SpecA"],
          },
          localMeta: {
            xsec_token: "LOCAL_ONLY_RETRY_TOKEN_777",
            cookies: "web_session=never_upload_this",
          },
          item: rawItem({
            canonical_url: "https://www.xiaohongshu.com/explore/666666666666666666666666",
            title: "重新登录后成功抓取的小红书深度笔记",
            author: "实操作者",
            published_at: "2026-12-29T10:00:00.000Z",
            body_markdown:
              "重新登录 Mac 浏览器后完整拉取正文，包含架构拆解、性能数据与步骤清单。".repeat(8),
            media_urls: ["https://cdn.example.com/recovered-1.png"],
            media_type: "article",
            local_meta: { xsec_token: "LOCAL_ONLY_RETRY_TOKEN_777" },
          }),
        };
      }

      // Normal XHS video/podcast-like note with rich mediaMeta AND accidental secret strings + localMeta
      return {
        skillId: "xhs",
        channel: "xiaohongshu",
        fetchMode: "browser",
        mediaType: "video",
        mediaMeta: {
          durationSeconds: 325,
          videoUrl: "https://cdn.example.com/video/1.mp4?xsec_token=VIDEO_SECRET_888",
          coverUrl: "https://cdn.example.com/cover/1.jpg?utm_source=xhs",
          tags: ["Agent", "工程实践"],
          noteType: "video",
          hasAudioTrack: true,
        },
        localMeta: {
          xsec_token: "LOCAL_ONLY_XSEC_TOKEN_999",
          cookie: "web_session=super_secret_browser_cookie_999",
          dshPath: "~/.dsh/credentials",
        },
        item: rawItem({
          canonical_url: "https://www.xiaohongshu.com/explore/111111111111111111111111",
          title: "Local-first AI 架构实战笔记",
          author: "RainTest",
          published_at: "2026-12-30T08:00:00.000Z",
          body_markdown:
            "这是一篇完整的 Local-first AI 架构分析，包含步骤与基准测试。附带误入凭据：Cookie: web_session=accidental_cookie_12345 与 sk-accidentalkey123456 与 ~/.dsh/credentials",
          media_urls: [
            "https://cdn.example.com/img/1.png?xsec_token=IMG_SECRET_555",
          ],
          media_type: "video",
          local_meta: {
            xsec_token: "LOCAL_ONLY_XSEC_TOKEN_999",
          },
        }),
      };
    },
  };

  const registry = new SkillRegistry([stubXhsSkill]);
  const offlineRuntime: Runtime = {
    fetch: async () => {
      throw new Error("unexpected network fetch during offline stub test");
    },
    command: async () => {
      throw new Error("unexpected shell command during offline stub test");
    },
  };

  const events: RunnerDaemonEvent[] = [];
  const submittedStatuses: Array<{ queueId: string; status: string }> = [];
  const spyingFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/runner/results") && typeof init?.body === "string") {
      try {
        const body = JSON.parse(init.body) as { queueId?: string; status?: string };
        if (body.queueId && body.status) {
          submittedStatuses.push({ queueId: body.queueId, status: body.status });
        }
      } catch {
        /* ignore */
      }
    }
    return globalThis.fetch(input, init);
  };

  const syncClient = new SyncClient({
    syncUrl: sync.baseUrl,
    token: sync.runnerToken,
    timeoutMs: 5000,
    fetch: spyingFetch,
  });

  const daemon = new RunnerDaemon({
    syncClient,
    db: localDb,
    runtime: offlineRuntime,
    registry,
    runnerId: "mac-e2e-runner",
    deviceName: "Rain MacBook Pro Test",
    appVersion: "0.1.0-test",
    heartbeatIntervalMs: 500,
    pollIntervalMs: 60,
    leaseSeconds: 60,
    concurrency: 1,
    mediaTempDir,
    onEvent: (e) => events.push(e),
  });

  try {
    // 1. Runner offline: iOS Shortcut (shortcut scope) enqueues via POST /v1/ingest -> 202 queued, runnerOnline: false, lastSeenAt: null
    const statusBeforeRes = await fetch(`${sync.baseUrl}/v1/runner/status`, {
      headers: { Authorization: `Bearer ${sync.clientToken}` },
    });
    assert.equal(statusBeforeRes.status, 200);
    const statusBefore = (await statusBeforeRes.json()) as {
      runnerOnline: boolean;
      lastSeenAt: string | null;
    };
    assert.equal(statusBefore.runnerOnline, false);
    assert.equal(statusBefore.lastSeenAt, null);

    const shareText1 =
      "89 强烈推荐这篇架构笔记 https://www.xiaohongshu.com/explore/111111111111111111111111?xsec_token=SHORTCUT_SECRET_111&xsec_source=app_share 复制打开小红书！";
    const ingest1Res = await fetch(`${sync.baseUrl}/v1/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sync.shortcutToken}`,
      },
      body: JSON.stringify({
        text: shareText1,
        url: "https://www.xiaohongshu.com/explore/111111111111111111111111?xsec_token=SHORTCUT_SECRET_111",
      }),
    });
    assert.equal(ingest1Res.status, 202);
    const ingest1 = (await ingest1Res.json()) as {
      ok: boolean;
      status: string;
      queueId: string;
      itemId: string;
      extractedUrl: string;
      runnerOnline: boolean;
      lastSeenAt: string | null;
    };
    assert.equal(ingest1.ok, true);
    assert.equal(ingest1.status, "queued");
    assert.equal(ingest1.runnerOnline, false);
    assert.equal(ingest1.lastSeenAt, null);
    assert.equal(
      ingest1.extractedUrl,
      "https://www.xiaohongshu.com/explore/111111111111111111111111",
    );

    // 2. Start RunnerDaemon -> orphan cleanup ran, heartbeat makes GET /v1/runner/status runnerOnline: true
    await daemon.start();
    assert.equal(existsSync(staleDir), false, "orphan dir >2h should be removed on startup");
    assert.equal(existsSync(freshDir), true, "recent dir <2h should be preserved on startup");

    const statusAfterRes = await fetch(`${sync.baseUrl}/v1/runner/status`, {
      headers: { Authorization: `Bearer ${sync.clientToken}` },
    });
    assert.equal(statusAfterRes.status, 200);
    const statusAfter = (await statusAfterRes.json()) as {
      runnerOnline: boolean;
      lastSeenAt: string | null;
      runners: Array<{
        runner_id: string;
        device_name: string;
        capabilities: string[];
        online: boolean;
      }>;
    };
    assert.equal(statusAfter.runnerOnline, true);
    assert.ok(statusAfter.lastSeenAt);
    assert.equal(statusAfter.runners[0]?.runner_id, "mac-e2e-runner");
    assert.equal(statusAfter.runners[0]?.device_name, "Rain MacBook Pro Test");
    assert.deepEqual(statusAfter.runners[0]?.capabilities, ["xhs"]);

    // 3. Normal pipeline: queued -> processing -> ready; client reads via GET /v1/feed & /v1/items/:id
    const readyDetail = await waitFor(async () => {
      const res = await fetch(`${sync.baseUrl}/v1/items/${ingest1.itemId}`, {
        headers: { Authorization: `Bearer ${sync.clientToken}` },
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { item: Record<string, any> };
      return body.item.ingest_status === "ready" ? body.item : null;
    });

    assert.equal(readyDetail.title, "Local-first AI 架构实战笔记");
    assert.equal(readyDetail.author, "RainTest");
    assert.equal(readyDetail.channel, "xhs");
    assert.equal(readyDetail.media_type, "video");
    assert.equal(readyDetail.media_meta.durationSec, 325);
    assert.equal(
      readyDetail.media_meta.videoUrl,
      "https://cdn.example.com/video/1.mp4",
    );
    assert.equal(
      readyDetail.media_meta.coverUrl,
      "https://cdn.example.com/cover/1.jpg",
    );
    assert.deepEqual(readyDetail.media_meta.tags, ["Agent", "工程实践"]);
    assert.deepEqual(readyDetail.media_urls, ["https://cdn.example.com/img/1.png"]);
    assert.ok(readyDetail.body_markdown.includes("Local-first AI 架构分析"));

    const feedRes = await fetch(`${sync.baseUrl}/v1/feed`, {
      headers: { Authorization: `Bearer ${sync.clientToken}` },
    });
    assert.equal(feedRes.status, 200);
    const feedBody = (await feedRes.json()) as { items: Array<{ id: string; ingest_status: string }> };
    assert.ok(
      feedBody.items.some(
        (it) => it.id === ingest1.itemId && it.ingest_status === "ready",
      ),
    );

    // 4. Spec A auth_expired -> needs_local_action (keeps raw_share_text + canonical url) -> client POST /v1/items/:id/retry -> ready
    const shareText2 =
      "收藏一篇需要登录态的小红书笔记 https://www.xiaohongshu.com/explore/666666666666666666666666?xsec_token=RETRY_SHARE_SECRET_222";
    const ingest2Res = await fetch(`${sync.baseUrl}/v1/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sync.shortcutToken}`,
      },
      body: JSON.stringify({ text: shareText2 }),
    });
    assert.equal(ingest2Res.status, 202);
    const ingest2 = (await ingest2Res.json()) as {
      queueId: string;
      itemId: string;
    };

    const needsActionDetail = await waitFor(async () => {
      const res = await fetch(`${sync.baseUrl}/v1/items/${ingest2.itemId}`, {
        headers: { Authorization: `Bearer ${sync.clientToken}` },
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { item: Record<string, any> };
      return body.item.ingest_status === "needs_local_action" ? body.item : null;
    });

    assert.equal(needsActionDetail.failure_code, "auth_expired");
    assert.match(needsActionDetail.failure_message, /小红书/);
    assert.equal(
      needsActionDetail.extracted_url,
      "https://www.xiaohongshu.com/explore/666666666666666666666666",
    );
    assert.ok(
      needsActionDetail.raw_share_text.includes("收藏一篇需要登录态的小红书笔记"),
    );

    // Confirm local DB also recorded the failed item as needs_local_action.
    const localFailed = localDb.byUrl(
      "https://www.xiaohongshu.com/explore/666666666666666666666666",
    );
    assert.ok(localFailed);
    assert.equal(localFailed.ingest_status, "needs_local_action");

    // Simulate user refreshed login on Mac, then clicked Retry in client app.
    shouldFailAuthExpired = false;
    const retryRes = await fetch(
      `${sync.baseUrl}/v1/items/${ingest2.itemId}/retry`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${sync.clientToken}` },
      },
    );
    assert.equal(retryRes.status, 202);
    const retryBody = (await retryRes.json()) as {
      ok: boolean;
      status: string;
      retryCount: number;
    };
    assert.equal(retryBody.ok, true);
    assert.equal(retryBody.status, "queued");
    assert.equal(retryBody.retryCount, 1);

    const recoveredDetail = await waitFor(async () => {
      const res = await fetch(`${sync.baseUrl}/v1/items/${ingest2.itemId}`, {
        headers: { Authorization: `Bearer ${sync.clientToken}` },
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { item: Record<string, any> };
      return body.item.ingest_status === "ready" ? body.item : null;
    });

    assert.equal(authExpiredAttempts, 2);
    assert.equal(recoveredDetail.title, "重新登录后成功抓取的小红书深度笔记");
    assert.equal(recoveredDetail.failure_code, null);
    assert.equal(recoveredDetail.failure_message, null);
    assert.ok(recoveredDetail.body_markdown.includes("重新登录 Mac 浏览器后完整拉取正文"));
    assert.equal(
      recoveredDetail.media_meta.coverUrl,
      "https://cdn.example.com/recovered-cover.jpg",
    );
    assert.equal(
      localDb.byUrl("https://www.xiaohongshu.com/explore/666666666666666666666666")
        ?.ingest_status,
      "ready",
    );

    // Verify lifecycle events and explicit processing -> ready / needs_local_action transitions.
    assert.ok(events.some((e) => e.type === "heartbeat_ok"));
    assert.ok(events.some((e) => e.type === "task_needs_local_action"));
    assert.ok(events.some((e) => e.type === "task_ready"));
    assert.deepEqual(
      submittedStatuses
        .filter((s) => s.queueId === ingest1.queueId)
        .map((s) => s.status),
      ["processing", "ready"],
    );
    assert.deepEqual(
      submittedStatuses
        .filter((s) => s.queueId === ingest2.queueId)
        .map((s) => s.status),
      ["processing", "needs_local_action", "processing", "ready"],
    );

    // 5. Inspect entire cloud SQLite database to guarantee ZERO secret/credential leakage.
    const cloudDbDump = dumpAllSqliteStrings(sync.dbPath);
    const forbiddenFragments = [
      "xsec_token",
      "SHORTCUT_SECRET_111",
      "RETRY_SHARE_SECRET_222",
      "LOCAL_ONLY_XSEC_TOKEN_999",
      "LOCAL_ONLY_RETRY_TOKEN_777",
      "VIDEO_SECRET_888",
      "IMG_SECRET_555",
      "FAIL_SECRET_000",
      "super_secret_browser_cookie_999",
      "accidental_cookie_12345",
      "leaked_session_cookie",
      "never_upload_this",
      "sk-accidentalkey123456",
      "~/.dsh/credentials",
      "localMeta",
    ];
    for (const secret of forbiddenFragments) {
      assert.equal(
        cloudDbDump.includes(secret),
        false,
        `Cloud SQLite must NOT contain forbidden secret: ${secret}`,
      );
    }
  } finally {
    await daemon.stop();
    await sync.close();
    localDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanupOrphanMediaDirs deletes directories older than 2h, keeps recent directories and never follows symlinks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-orphan-test-"));
  const baseDir = join(dir, "pfeed-media");
  const outsideDir = join(dir, "outside-target");
  mkdirSync(baseDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "keep.txt"), "do not delete");

  const expiredA = join(baseDir, "job-expired-3h");
  const expiredB = join(baseDir, "job-expired-2h-plus-1m");
  const recentA = join(baseDir, "job-recent-30m");
  const recentB = join(baseDir, "job-recent-now");
  const linkPath = join(baseDir, "job-symlink");

  for (const p of [expiredA, expiredB, recentA, recentB]) {
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "chunk.wav"), "data");
  }
  symlinkSync(outsideDir, linkPath);

  const nowMs = Date.now();
  const setAge = (p: string, ageMs: number) => {
    const t = new Date(nowMs - ageMs);
    utimesSync(p, t, t);
  };
  setAge(expiredA, 3 * 60 * 60 * 1000);
  setAge(expiredB, 2 * 60 * 60 * 1000 + 60_000);
  setAge(recentA, 30 * 60 * 1000);
  setAge(recentB, 5_000);

  try {
    const result = await cleanupOrphanMediaDirs({
      baseDir,
      maxAgeMs: 2 * 60 * 60 * 1000,
      nowMs,
    });
    assert.equal(result.removed.length, 2);
    assert.equal(existsSync(expiredA), false);
    assert.equal(existsSync(expiredB), false);
    assert.equal(existsSync(recentA), true);
    assert.equal(existsSync(recentB), true);
    assert.equal(existsSync(join(outsideDir, "keep.txt")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner CLI parses flags/env and executes --once mode cleanly against real sync server", async () => {
  const fromEnv = parseRunnerCliArgs([], {
    PFEED_SYNC_URL: "https://sync.example.com/",
    PFEED_RUNNER_TOKEN: "pfs_run_env_token",
    PFEED_DEVICE_NAME: "Env Mac",
  });
  assert.ok(!("help" in fromEnv));
  assert.equal(fromEnv.syncUrl, "https://sync.example.com");
  assert.equal(fromEnv.token, "pfs_run_env_token");
  assert.equal(fromEnv.deviceName, "Env Mac");
  assert.equal(fromEnv.once, false);

  assert.throws(() => parseRunnerCliArgs([], {}), /PFEED_SYNC_URL/);
  assert.throws(
    () => parseRunnerCliArgs(["--sync-url", "https://sync.example.com"], {}),
    /PFEED_RUNNER_TOKEN/,
  );

  const dir = mkdtempSync(join(tmpdir(), "pfeed-runner-cli-"));
  const sync = await startRealSyncServer(dir);
  const lines: string[] = [];
  const emptyRegistry = new SkillRegistry([]);
  try {
    const stats = await runRunnerCli(
      [
        "--sync-url",
        sync.baseUrl,
        "--token",
        sync.runnerToken,
        "--device-name",
        "CLI Once Mac",
        "--poll-ms",
        "200",
        "--heartbeat-ms",
        "1000",
        "--db-path",
        join(dir, "cli-local.sqlite"),
        "--once",
        "--json",
      ],
      {
        env: {},
        registry: emptyRegistry,
        stdout: (line) => lines.push(line),
        stderr: (line) => lines.push(line),
        installSignalHandlers: false,
      },
    );

    assert.ok(stats);
    assert.equal(stats.heartbeatOk, true);
    assert.equal(stats.leased, 0);
    assert.equal(lines.length, 1);
    const output = JSON.parse(lines[0]) as { ok: boolean; heartbeatOk: boolean };
    assert.equal(output.ok, true);
    assert.equal(output.heartbeatOk, true);

    const statusRes = await fetch(`${sync.baseUrl}/v1/runner/status`, {
      headers: { Authorization: `Bearer ${sync.clientToken}` },
    });
    const status = (await statusRes.json()) as {
      runnerOnline: boolean;
      runners: Array<{ device_name: string }>;
    };
    assert.equal(status.runnerOnline, true);
    assert.equal(status.runners[0]?.device_name, "CLI Once Mac");
  } finally {
    await sync.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RunnerDaemon handles 409 LEASE_MISMATCH safely and stops gracefully via AbortSignal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-runner-lease-"));
  const localDb = new FeedDB(join(dir, "local.sqlite"));
  const events: RunnerDaemonEvent[] = [];
  let leasedOnce = false;

  const mockFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/runner/heartbeat")) {
      return new Response(
        JSON.stringify({
          ok: true,
          heartbeat: {
            runner_id: "mac-lease-test",
            user_id: "usr_1",
            device_name: "Test Mac",
            app_version: "0.1.0",
            capabilities: [],
            status: "online",
            last_seen_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          runnerOnline: true,
          lastSeenAt: new Date().toISOString(),
          thresholdSeconds: 90,
          runners: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/runner/lease")) {
      if (leasedOnce) {
        return new Response(
          JSON.stringify({
            ok: true,
            leasedAt: new Date().toISOString(),
            leaseUntil: new Date(Date.now() + 60_000).toISOString(),
            tasks: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      leasedOnce = true;
      return new Response(
        JSON.stringify({
          ok: true,
          leasedAt: new Date().toISOString(),
          leaseUntil: new Date(Date.now() + 60_000).toISOString(),
          tasks: [
            {
              queueId: "que_stolen",
              itemId: "itm_stolen",
              rawShareText: "https://example.com/stolen",
              extractedUrl: "https://example.com/stolen",
              detectedChannel: "web_list",
              topicId: "manual",
              status: "processing",
              retryCount: 0,
              leaseOwner: "mac-lease-test",
              leaseToken: "lse_stale",
              leaseUntil: new Date(Date.now() + 60_000).toISOString(),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/runner/results")) {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "LEASE_MISMATCH",
          error: "任务租约已失效或被其他 Runner 认领",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const ac = new AbortController();
  const daemon = new RunnerDaemon({
    syncClient: new SyncClient({
      syncUrl: "https://sync.local.test",
      token: "pfs_run_test",
      fetch: mockFetch,
    }),
    db: localDb,
    registry: new SkillRegistry([]),
    runnerId: "mac-lease-test",
    heartbeatIntervalMs: 5000,
    pollIntervalMs: 50,
    mediaTempDir: join(dir, "empty-media"),
    signal: ac.signal,
    onEvent: (e) => events.push(e),
  });

  try {
    await daemon.start();
    await waitFor(async () => events.some((e) => e.type === "task_lease_lost"));
    assert.ok(events.some((e) => e.type === "task_lease_lost" && e.queueId === "que_stolen"));
    ac.abort();
    await daemon.waitUntilStopped();
  } finally {
    await daemon.stop();
    localDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Full E2E learning loop: English pre-translation, L1 official podcast transcript + guide without temp residue, preference proposal sync & approval, and zero cloud secret leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-v1-full-e2e-"));
  const sync = await startRealSyncServer(dir);
  const localDb = new FeedDB(join(dir, "local-feed.sqlite"));
  const mediaTempDir = join(dir, "pfeed-media");
  mkdirSync(mediaTempDir, { recursive: true });

  const englishHtml = [
    "<!doctype html><html><head><title>Local-First AI Agents in Production</title></head><body><article>",
    "<h1>Local-First AI Agents in Production</h1>",
    "<p>Modern personal knowledge agents benefit enormously from keeping raw credentials, cookies, and private drafts on the user device rather than central servers.</p>",
    "<p>By separating lightweight cloud relay queues from local Mac runners, users can capture links on mobile while executing heavy transcription and translation pipelines locally. Debug leak check: Cookie: web_session=en_secret_cookie_12345 and sk-enleakapikey987654321.</p>",
    "<pre><code>const runner = new RunnerDaemon({ enablePostProcessing: true });</code></pre>",
    "</article></body></html>",
  ].join("\n");

  const sampleVtt = [
    "WEBVTT",
    "",
    "00:00:02.000 --> 00:00:18.000",
    "Host: Welcome to Systems Engineering Pod. Today we examine local-first audio transcription pipelines.",
    "",
    "00:00:19.000 --> 00:00:46.000",
    "Guest: The key principle is zero audio retention on cloud servers and L1 official subtitle reuse whenever available.",
    "",
    "00:00:47.000 --> 00:01:22.000",
    "Guest: For long Chinese and English episodes, splitting on silence boundaries yields faster inference and accurate timestamps.",
  ].join("\n");

  const stubPodcastSkill: ChannelSkill = {
    manifest: {
      id: "podcast_rss",
      channel: "podcast",
      name: "海外/通用播客",
      version: "1.0.0",
      minAppVersion: "0.1.0",
      description: "Offline stub podcast skill with official VTT transcript",
      urlPatterns: ["podcast.example.com/episodes/*"],
      requiresAuth: false,
      capabilities: {
        ingestUrl: true,
        scanFeed: false,
        mediaTypes: ["podcast"],
      },
      authHint: "",
    },
    matchUrl(url) {
      return /^https?:\/\/podcast\.example\.com\/episodes\//i.test(url);
    },
    async healthCheck() {
      return {
        ok: true,
        skillId: "podcast_rss",
        status: "ready",
        message: "stub podcast ready",
      };
    },
    async ingestUrl(url) {
      return {
        skillId: "podcast_rss",
        channel: "podcast",
        fetchMode: "api",
        mediaType: "podcast",
        mediaMeta: {
          audioUrl: "https://cdn.example.com/ep42.mp3?xsec_token=POD_AUDIO_SECRET_111",
          audioType: "audio/mpeg",
          transcriptUrl: "https://podcast.example.com/ep42.vtt",
          transcriptType: "text/vtt",
          durationSeconds: 1200,
          podcastTitle: "Systems Engineering Pod",
        },
        localMeta: {
          xsec_token: "POD_LOCAL_ONLY_SECRET_222",
        },
        item: rawItem({
          canonical_url: url.split("?")[0],
          title: "EP42: Local-first 播客转写与时间戳导读实践",
          author: "Systems Engineering Pod",
          published_at: "2026-12-30T09:00:00.000Z",
          body_markdown:
            "本期节目讨论播客官方字幕优先复用、本地音频零残留与时间戳导读设计。",
          media_type: "podcast",
          media_meta: {
            audioUrl: "https://cdn.example.com/ep42.mp3?xsec_token=POD_AUDIO_SECRET_111",
            audioType: "audio/mpeg",
            transcriptUrl: "https://podcast.example.com/ep42.vtt",
            transcriptType: "text/vtt",
            durationSeconds: 1200,
            podcastTitle: "Systems Engineering Pod",
          },
          local_meta: {
            xsec_token: "POD_LOCAL_ONLY_SECRET_222",
          },
        }),
      };
    },
  };

  const mockRuntime: Runtime = {
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://blog.example.com/local-first-agents")) {
        return new Response(englishHtml, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (url === "https://podcast.example.com/ep42.vtt") {
        return new Response(sampleVtt, {
          status: 200,
          headers: { "Content-Type": "text/vtt; charset=utf-8" },
        });
      }
      throw new Error(`Unexpected fetch URL in offline test: ${url}`);
    },
    command: async () => {
      throw new Error("unexpected shell command in offline E2E test");
    },
  };

  const mockAgent = createLocalAgentClient({
    completer: async (prompt, opts) => {
      const system = opts?.system ?? "";
      // Stage 1 pre-translation (summary + glossary)
      if (system.includes("summaryZh") && system.includes("glossary")) {
        return JSON.stringify({
          summaryZh:
            "文章阐述了 Local-first AI Agent 将凭据与计算保留在本地设备、云端仅做轻量异步中继的架构优势。",
          glossary: [
            { src: "Local-First", zh: "本地优先" },
            { src: "RunnerDaemon", zh: "本地执行守护进程" },
          ],
          speakerContext: "面向工程实践者的技术架构文章。",
        });
      }
      // Stage 2 paragraph translation
      if (system.includes("translations") && prompt.includes("paragraphs")) {
        const parsed = JSON.parse(prompt) as {
          paragraphs: Array<{ idx: number; text: string }>;
        };
        return JSON.stringify({
          translations: parsed.paragraphs.map((p) => ({
            idx: p.idx,
            trans: `【中文译文#${p.idx}】${p.text.slice(0, 48)}`,
          })),
        });
      }
      // Transcript guide generation
      if (system.includes("listenFirst") || prompt.includes("transcript")) {
        return JSON.stringify({
          oneLiner: "优先复用官方字幕并采用静音切分，可在零云端音频留存下产出高精度时间戳导读。",
          timeline: [
            {
              timeSec: 2,
              title: "开场与议题介绍",
              summary: "介绍本地优先的音频转写架构背景。",
            },
            {
              timeSec: 19,
              title: "L1 官方字幕复用与零留存原则",
              summary: "优先抓取官方字幕，不在云端保留任何音频文件。",
            },
            {
              timeSec: 47,
              title: "静音切分与时间戳对齐",
              summary: "长节目按静音切块提升转写速度与准确率。",
            },
          ],
          keyTakeaways: [
            "优先使用 Podcasting 2.0 / VTT 官方字幕，避免无谓重跑 ASR。",
            "本地临时目录在任务结束或异常时立即清理，云端只同步文本与时间戳。",
          ],
          listenFirst: [
            {
              startSec: 19,
              endSec: 46,
              reason: "核心原则：零音频留存与 L1 官方字幕复用。",
            },
          ],
        });
      }
      // Preference update proposal
      if (system.includes("hasChanges") || prompt.includes("currentProfile")) {
        const parsed = JSON.parse(prompt) as {
          currentProfile: {
            focusTopics: string[];
            activeQuestions: string[];
            preferredSources: string[];
            avoidList: string[];
          };
        };
        return JSON.stringify({
          hasChanges: true,
          proposed: {
            focusTopics: [
              ...new Set([
                ...parsed.currentProfile.focusTopics,
                "Local-first AI",
              ]),
            ],
            activeQuestions: [
              ...new Set([
                ...parsed.currentProfile.activeQuestions,
                "如何做好播客时间戳导读与跨端阅读同步？",
              ]),
            ],
            preferredSources: [
              ...new Set([
                ...parsed.currentProfile.preferredSources,
                "podcast_rss",
              ]),
            ],
            avoidList: [
              ...new Set([
                ...parsed.currentProfile.avoidList,
                "无实操内容的营销号",
              ]),
            ],
          },
          diffSummary:
            "基于近期外文预译、观点卡片与播客精读行为，新增 Local-first AI 关注主题与播客信源。",
          evidence: [
            {
              type: "note",
              title: "Local-First AI Agents in Production",
              channel: "web_list",
              detail: "记录了关于本地优先架构与零密钥上云的观点卡片",
            },
          ],
        });
      }
      throw new Error(`Unexpected prompt in mockAgent: ${system.slice(0, 80)}`);
    },
  });

  const events: RunnerDaemonEvent[] = [];
  const syncClient = new SyncClient({
    syncUrl: sync.baseUrl,
    token: sync.runnerToken,
    timeoutMs: 5000,
  });

  const daemon = new RunnerDaemon({
    syncClient,
    db: localDb,
    runtime: mockRuntime,
    registry: new SkillRegistry([stubPodcastSkill]),
    agent: mockAgent,
    runnerId: "mac-learning-e2e",
    deviceName: "Rain Mac Learning E2E",
    heartbeatIntervalMs: 500,
    pollIntervalMs: 50,
    preferenceSyncIntervalMs: 0,
    mediaTempDir,
    onEvent: (e) => events.push(e),
  });

  try {
    await daemon.start();

    // 1. Enqueue English article -> auto pre-translation -> cloud /v1/items/:id has source_lang='en' & paragraph-level translation
    const enIngestRes = await fetch(`${sync.baseUrl}/v1/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sync.shortcutToken}`,
      },
      body: JSON.stringify({
        text: "Must read https://blog.example.com/local-first-agents?xsec_token=EN_URL_SECRET_333",
      }),
    });
    assert.equal(enIngestRes.status, 202);
    const enIngest = (await enIngestRes.json()) as { itemId: string; queueId: string };

    const enDetail = await waitFor(async () => {
      const res = await fetch(`${sync.baseUrl}/v1/items/${enIngest.itemId}`, {
        headers: { Authorization: `Bearer ${sync.clientToken}` },
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { item: Record<string, any> };
      return body.item.ingest_status === "ready" ? body.item : null;
    });

    assert.equal(enDetail.source_lang, "en");
    assert.equal(enDetail.has_translation, true);
    assert.ok(enDetail.translation);
    assert.equal(enDetail.translation.status, "ready");
    assert.match(enDetail.translation.summary_zh, /Local-first AI Agent/);
    assert.ok(Array.isArray(enDetail.translation.paragraphs));
    assert.ok(enDetail.translation.paragraphs.length >= 2);
    assert.ok(
      enDetail.translation.paragraphs.some((p: { trans: string }) =>
        p.trans.includes("【中文译文#"),
      ),
    );
    assert.ok(
      enDetail.translation.paragraphs.some((p: { orig: string; trans: string }) =>
        p.orig.includes("RunnerDaemon") && p.trans === p.orig,
      ),
      "code block paragraph should be preserved untranslated",
    );

    // 2. Enqueue podcast with official subtitle URL -> L1 official subtitle + generateTranscriptGuide -> cloud /v1/items/:id has transcript.segments & transcript.guide, zero temp audio residue
    const podIngestRes = await fetch(`${sync.baseUrl}/v1/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sync.shortcutToken}`,
      },
      body: JSON.stringify({
        text: "听这期播客 https://podcast.example.com/episodes/ep42?xsec_token=POD_URL_SECRET_444",
      }),
    });
    assert.equal(podIngestRes.status, 202);
    const podIngest = (await podIngestRes.json()) as { itemId: string; queueId: string };

    const podDetail = await waitFor(async () => {
      const res = await fetch(`${sync.baseUrl}/v1/items/${podIngest.itemId}`, {
        headers: { Authorization: `Bearer ${sync.clientToken}` },
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { item: Record<string, any> };
      return body.item.ingest_status === "ready" ? body.item : null;
    });

    assert.equal(podDetail.media_type, "podcast");
    assert.equal(podDetail.has_transcript, true);
    assert.equal(podDetail.media_meta.hasTranscript, true);
    assert.ok(podDetail.transcript);
    assert.equal(podDetail.transcript.source_type, "official");
    assert.ok(Array.isArray(podDetail.transcript.segments));
    assert.equal(podDetail.transcript.segments.length, 3);
    assert.equal(podDetail.transcript.segments[0].start_sec, 2);
    assert.ok(podDetail.transcript.guide);
    assert.match(podDetail.transcript.guide.oneLiner, /官方字幕/);
    assert.ok(podDetail.transcript.guide.timeline.length >= 2);
    assert.ok(podDetail.transcript.guide.listenFirst.length >= 1);
    assert.equal(
      readdirSync(mediaTempDir).length,
      0,
      "mediaTempDir must have zero leftover audio or temp directories after completion",
    );

    // 3. Client seeds preference v1, submits text note card + scroll_percent / playback_seconds
    // -> syncPreferencesAndPropose() pulls remote v1, generates diff proposal & pushes to cloud
    // -> Client approves proposal -> cloud preference version increments to v2
    const putPrefRes = await fetch(`${sync.baseUrl}/v1/preferences`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sync.clientToken}`,
      },
      body: JSON.stringify({
        focusTopics: ["Distributed Systems"],
        activeQuestions: [],
        preferredSources: [],
        avoidList: [],
      }),
    });
    assert.equal(putPrefRes.status, 200);
    const putPref = (await putPrefRes.json()) as { current: { version: number } };
    const remoteVersionBeforeProposal = putPref.current.version;
    assert.ok(remoteVersionBeforeProposal >= 1);

    const cloudNoteRes = await fetch(
      `${sync.baseUrl}/v1/items/${enIngest.itemId}/notes`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sync.clientToken}`,
        },
        body: JSON.stringify({
          quote_excerpt: "keeping raw credentials, cookies, and private drafts on the user device",
          body_markdown: "本地优先架构让移动端采集和 Mac 重计算 cleanly 解耦。",
        }),
      },
    );
    assert.equal(cloudNoteRes.status, 201);

    const cloudEnProgressRes = await fetch(
      `${sync.baseUrl}/v1/items/${enIngest.itemId}/progress`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sync.clientToken}`,
        },
        body: JSON.stringify({
          read_state: "reading",
          scroll_percent: 78.5,
          is_bookmarked: true,
        }),
      },
    );
    assert.equal(cloudEnProgressRes.status, 200);

    const cloudPodProgressRes = await fetch(
      `${sync.baseUrl}/v1/items/${podIngest.itemId}/progress`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sync.clientToken}`,
        },
        body: JSON.stringify({
          read_state: "reading",
          playback_seconds: 420,
        }),
      },
    );
    assert.equal(cloudPodProgressRes.status, 200);

    const updatedCloudEn = (
      await (
        await fetch(`${sync.baseUrl}/v1/items/${enIngest.itemId}`, {
          headers: { Authorization: `Bearer ${sync.clientToken}` },
        })
      ).json()
    ).item as Record<string, any>;
    assert.equal(updatedCloudEn.notes.length, 1);
    assert.equal(updatedCloudEn.progress.scroll_percent, 78.5);
    assert.equal(updatedCloudEn.is_bookmarked, true);

    const updatedCloudPod = (
      await (
        await fetch(`${sync.baseUrl}/v1/items/${podIngest.itemId}`, {
          headers: { Authorization: `Bearer ${sync.clientToken}` },
        })
      ).json()
    ).item as Record<string, any>;
    assert.equal(updatedCloudPod.progress.playback_seconds, 420);

    // Mirror local note & bookmark signal on local item (translation signal already exists locally too)
    const localEnItem = localDb.byUrl("https://blog.example.com/local-first-agents");
    assert.ok(localEnItem);
    localDb.setItemState(localEnItem.id, {
      read_state: "reading",
      scroll_percent: 78.5,
      is_bookmarked: true,
    });
    localDb.sql
      .prepare(
        "INSERT INTO item_notes (id, item_id, quote_excerpt, body_markdown, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        "not_local_signal_1",
        localEnItem.id,
        "keeping raw credentials",
        "本地优先架构让移动端采集和 Mac 重计算解耦。",
        new Date().toISOString(),
        new Date().toISOString(),
      );

    const prefSync = await daemon.syncPreferencesAndPropose();
    assert.equal(prefSync.remoteVersion, remoteVersionBeforeProposal);
    assert.equal(prefSync.pulledRemoteProfile, true);
    assert.equal(prefSync.proposalCreated, true);
    assert.equal(prefSync.proposalPushed, true);
    assert.ok(prefSync.cloudProposalId);
    assert.deepEqual(getLatestProfile(localDb).profile.focusTopics, [
      "Distributed Systems",
    ]);

    const listProposalsRes = await fetch(
      `${sync.baseUrl}/v1/preferences/proposals?status=pending`,
      {
        headers: { Authorization: `Bearer ${sync.clientToken}` },
      },
    );
    assert.equal(listProposalsRes.status, 200);
    const proposalsBody = (await listProposalsRes.json()) as {
      proposals: Array<{
        id: string;
        base_version: number;
        diff_summary: string;
        proposed: { focusTopics: string[] };
      }>;
    };
    assert.equal(proposalsBody.proposals.length, 1);
    const pendingProposal = proposalsBody.proposals[0];
    assert.equal(pendingProposal.id, prefSync.cloudProposalId);
    assert.equal(pendingProposal.base_version, remoteVersionBeforeProposal);
    assert.ok(pendingProposal.diff_summary.includes("Local-first AI"));
    assert.ok(pendingProposal.proposed.focusTopics.includes("Distributed Systems"));
    assert.ok(pendingProposal.proposed.focusTopics.includes("Local-first AI"));

    const resolveRes = await fetch(
      `${sync.baseUrl}/v1/preferences/proposals/${pendingProposal.id}/resolve`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sync.clientToken}`,
        },
        body: JSON.stringify({ action: "accept" }),
      },
    );
    assert.equal(resolveRes.status, 200);
    const resolved = (await resolveRes.json()) as {
      proposal: { status: string; resolved_profile_version: number };
      profile: { version: number; profile: { focusTopics: string[] } };
    };
    assert.equal(resolved.proposal.status, "accepted");
    assert.equal(resolved.profile.version, remoteVersionBeforeProposal + 1);
    assert.equal(
      resolved.proposal.resolved_profile_version,
      remoteVersionBeforeProposal + 1,
    );
    assert.ok(resolved.profile.profile.focusTopics.includes("Local-first AI"));

    // Verify CLI --sync-preferences argument parsing
    const cliParsed = parseRunnerCliArgs([
      "--sync-url",
      sync.baseUrl,
      "--token",
      sync.runnerToken,
      "--sync-preferences",
    ]);
    assert.ok(!("help" in cliParsed));
    assert.equal(cliParsed.syncPreferences, true);

    // 4. Full cloud SQLite scan: ZERO credential / Cookie / xsec_token / API key leaks
    const cloudDbDump = dumpAllSqliteStrings(sync.dbPath);
    for (const secret of [
      "xsec_token",
      "EN_URL_SECRET_333",
      "POD_URL_SECRET_444",
      "POD_AUDIO_SECRET_111",
      "POD_LOCAL_ONLY_SECRET_222",
      "en_secret_cookie_12345",
      "sk-enleakapikey987654321",
      "localMeta",
    ]) {
      assert.equal(
        cloudDbDump.includes(secret),
        false,
        `Cloud SQLite must NOT contain secret fragment: ${secret}`,
      );
    }

    assert.ok(events.some((e) => e.type === "media_processed"));
    assert.ok(events.some((e) => e.type === "translation_done"));
    assert.ok(events.some((e) => e.type === "preferences_proposal_pushed"));
  } finally {
    await daemon.stop();
    await sync.close();
    localDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Local-only HTTP APIs provide full parity for item detail (translation/transcript/notes), notes CRUD, progress sync, and preferences/proposals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-local-parity-"));
  const db = new FeedDB(join(dir, "local.sqlite"));
  const server = createAppServer({ db, enableScheduler: false });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const item = db.insertItem(
      rawItem({
        canonical_url: "https://example.com/local-parity-article",
        title: "Local Parity Article",
        body_markdown: "First paragraph about local-first software.\n\nSecond paragraph on privacy.",
        media_type: "podcast",
        media_meta: {
          audioUrl: "https://cdn.example.com/local.mp3",
          durationSeconds: 900,
        },
        source_lang: "en",
      }),
      {
        topic_id: "manual",
        channel: "podcast",
        fetch_mode: "api",
        source_label: "手动收录",
        is_manual_ingest: 1,
      },
    );

    upsertItemTranslation(db, {
      item_id: item.id,
      target_lang: "zh",
      summary_zh: "这是一篇关于本地优先软件的文章摘要。",
      glossary_json: JSON.stringify([{ src: "local-first", zh: "本地优先" }]),
      paragraphs_json: JSON.stringify([
        { idx: 0, orig: "First paragraph", trans: "第一段译文" },
      ]),
      status: "ready",
    });

    saveItemTranscript(db, {
      itemId: item.id,
      sourceType: "official",
      language: "en",
      durationSec: 900,
      segments: [{ startSec: 10, endSec: 25, text: "Hello local parity." }],
      guide: {
        oneLiner: "核心一句话导读",
        timeline: [{ timeSec: 10, title: "开场", summary: "介绍核心主题" }],
        keyTakeaways: ["本地模式与云端模式接口一致"],
        listenFirst: [{ startSec: 10, endSec: 25, reason: "精华开场" }],
      },
    });

    // 1. Notes CRUD via /api/items/:id/notes
    const createNoteRes = await fetch(`${base}/api/items/${item.id}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quote_excerpt: "local-first software",
        body_markdown: "纯本地模式下观点卡片也应直接落库 SQLite。",
      }),
    });
    assert.equal(createNoteRes.status, 201);
    const createdNote = (await createNoteRes.json()) as {
      ok: boolean;
      note: { id: string; body_markdown: string; quote_excerpt: string };
    };
    assert.equal(createdNote.ok, true);
    assert.equal(createdNote.note.quote_excerpt, "local-first software");

    const patchNoteRes = await fetch(
      `${base}/api/items/${item.id}/notes/${createdNote.note.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          body_markdown: "更新后的观点卡片内容。",
        }),
      },
    );
    assert.equal(patchNoteRes.status, 200);
    const patchedNote = (await patchNoteRes.json()) as {
      ok: boolean;
      note: { body_markdown: string };
    };
    assert.equal(patchedNote.note.body_markdown, "更新后的观点卡片内容。");

    const listNotesRes = await fetch(`${base}/api/items/${item.id}/notes`);
    assert.equal(listNotesRes.status, 200);
    const notesList = (await listNotesRes.json()) as {
      ok: boolean;
      notes: Array<{ id: string }>;
    };
    assert.equal(notesList.notes.length, 1);

    // 2. Progress update via PATCH /api/items/:id/progress (syncs read_state & is_read)
    const prog1Res = await fetch(`${base}/api/items/${item.id}/progress`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scroll_percent: 42.5,
        playback_seconds: 185,
      }),
    });
    assert.equal(prog1Res.status, 200);
    const prog1 = (await prog1Res.json()) as {
      ok: boolean;
      applied: boolean;
      item: { read_state: string; is_read: number; scroll_percent: number; playback_seconds: number };
      progress: { read_state: string; scroll_percent: number; playback_seconds: number };
    };
    assert.equal(prog1.applied, true);
    assert.equal(prog1.progress.read_state, "reading");
    assert.equal(prog1.item.is_read, 0);
    assert.equal(prog1.progress.scroll_percent, 42.5);
    assert.equal(prog1.progress.playback_seconds, 185);

    const prog2Res = await fetch(`${base}/api/items/${item.id}/progress`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        read_state: "read",
        scroll_percent: 100,
      }),
    });
    assert.equal(prog2Res.status, 200);
    const prog2 = (await prog2Res.json()) as {
      item: { read_state: string; is_read: number };
    };
    assert.equal(prog2.item.read_state, "read");
    assert.equal(prog2.item.is_read, 1);

    // 3. GET /api/items/:id returns translation, transcript, notes, and progress
    const detailRes = await fetch(`${base}/api/items/${item.id}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as Record<string, any>;
    assert.equal(detail.has_translation, true);
    assert.equal(detail.has_transcript, true);
    assert.equal(detail.note_count, 1);
    assert.equal(detail.translation.summary_zh, "这是一篇关于本地优先软件的文章摘要。");
    assert.equal(detail.transcript.segments.length, 1);
    assert.equal(detail.transcript.guide.oneLiner, "核心一句话导读");
    assert.equal(detail.notes.length, 1);
    assert.equal(detail.progress.read_state, "read");
    assert.equal(detail.progress.scroll_percent, 100);
    assert.equal(detail.progress.playback_seconds, 185);

    // Delete note
    const delNoteRes = await fetch(
      `${base}/api/items/${item.id}/notes/${createdNote.note.id}`,
      { method: "DELETE" },
    );
    assert.equal(delNoteRes.status, 200);
    const afterDelNotes = (await (await fetch(`${base}/api/items/${item.id}/notes`)).json()) as {
      notes: unknown[];
    };
    assert.equal(afterDelNotes.notes.length, 0);

    // 4. Preferences & Proposals CRUD/Resolve via /api/preferences*
    const initialPref = (await (await fetch(`${base}/api/preferences`)).json()) as {
      ok: boolean;
      current: { version: number; profile: { focusTopics: string[] } };
    };
    assert.equal(initialPref.ok, true);
    assert.equal(initialPref.current.version, 0);

    const savePrefRes = await fetch(`${base}/api/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        focusTopics: ["AI Agents"],
        activeQuestions: ["如何降低 ASR 延迟？"],
        preferredSources: ["xiaoyuzhou"],
        avoidList: ["软文"],
      }),
    });
    assert.equal(savePrefRes.status, 200);
    const savedPref = (await savePrefRes.json()) as {
      current: { version: number; profile: { focusTopics: string[] } };
    };
    assert.equal(savedPref.current.version, 1);
    assert.deepEqual(savedPref.current.profile.focusTopics, ["AI Agents"]);

    // Generate a local proposal and resolve it through HTTP API
    const stubAgent = createLocalAgentClient({
      completer: async () =>
        JSON.stringify({
          hasChanges: true,
          proposed: {
            focusTopics: ["AI Agents", "Rust"],
            activeQuestions: ["如何降低 ASR 延迟？"],
            preferredSources: ["xiaoyuzhou"],
            avoidList: ["软文"],
          },
          diffSummary: "新增 Rust 关注主题",
          evidence: [],
        }),
    });
    const proposed = await proposePreferenceUpdate(db, stubAgent);
    assert.equal(proposed.created, true);
    assert.ok(proposed.proposal);

    const propListRes = await fetch(`${base}/api/preferences/proposals?status=pending`);
    assert.equal(propListRes.status, 200);
    const propList = (await propListRes.json()) as {
      proposals: Array<{ id: string; base_version: number; diff_summary: string }>;
    };
    assert.equal(propList.proposals.length, 1);
    assert.equal(propList.proposals[0].id, proposed.proposal.id);
    assert.equal(propList.proposals[0].base_version, 1);

    const resolveRes = await fetch(
      `${base}/api/preferences/proposals/${proposed.proposal.id}/resolve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept" }),
      },
    );
    assert.equal(resolveRes.status, 200);
    const resolvedBody = (await resolveRes.json()) as {
      proposal: { status: string; resolved_profile_version: number };
      profile: { version: number; profile: { focusTopics: string[] } };
    };
    assert.equal(resolvedBody.proposal.status, "accepted");
    assert.equal(resolvedBody.profile.version, 2);
    assert.equal(resolvedBody.proposal.resolved_profile_version, 2);
    assert.deepEqual(resolvedBody.profile.profile.focusTopics, ["AI Agents", "Rust"]);

    // Resolving again returns 409 conflict
    const dupResolve = await fetch(
      `${base}/api/preferences/proposals/${proposed.proposal.id}/resolve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reject" }),
      },
    );
    assert.equal(dupResolve.status, 409);

    const historyPref = (
      await (await fetch(`${base}/api/preferences?history=1`)).json()
    ) as {
      current: { version: number };
      history: Array<{ version: number }>;
    };
    assert.equal(historyPref.current.version, 2);
    assert.equal(historyPref.history.length, 2);
  } finally {
    await server.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 3 scoring injects structured preference profile from DB and supports LocalAgentClient with deterministic heuristic fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-phase3-scoring-"));
  const db = new FeedDB(join(dir, "scoring.sqlite"));
  try {
    const topic = db.upsertTopic({
      name: "AI 工程",
      intent_description: "关注 Agent 工程实操与系统架构",
    });

    const sampleItem = rawItem({
      canonical_url: "https://example.com/local-asr-bench",
      title: "CrispASR 与 Whisper.cpp 本地转写实测复盘",
      body_markdown:
        "本文通过 10 组真实播客基准测试，给出步骤、代码与 45% 延迟优化数据。原话：本地优先是长期复利。",
    });

    // 1. No preference profile saved yet -> prompt uses topic.intent_description without preferenceProfile
    let capturedPromptWithoutProfile = "";
    const agent = createLocalAgentClient({
      completer: async (prompt) => {
        capturedPromptWithoutProfile = prompt;
        return JSON.stringify({
          score: 84,
          reason: "贴合主题且包含基准测试数据",
          oneLiner: "本地 ASR 延迟优化 45% 的实测复盘。",
          keyPoints: ["10 组真实播客基准测试", "步骤与代码完整"],
          humanAnchor: "本地优先是长期复利",
        });
      },
    });

    const scoreWithoutProfile = await scoreItem(sampleItem, topic, [], {
      db,
      agent,
      env: {},
    });
    assert.equal(scoreWithoutProfile.scoring_mode, "llm");
    assert.equal(scoreWithoutProfile.score, 84);
    assert.equal(scoreWithoutProfile.score_tier, "featured");
    assert.equal(scoreWithoutProfile.human_anchor, "本地优先是长期复利");
    const payload1 = JSON.parse(capturedPromptWithoutProfile) as Record<string, unknown>;
    assert.equal(payload1.intent, "关注 Agent 工程实操与系统架构");
    assert.equal(payload1.preferenceProfile, undefined);

    // 2. Save structured preference profile -> scoreItem & FeedEngine.scorePending inject it into prompt
    saveProfile(db, {
      focusTopics: ["本地 ASR", "Local-first AI"],
      activeQuestions: ["如何降低播客转写延迟？"],
      preferredSources: ["xiaoyuzhou", "podcast_rss"],
      avoidList: ["纯情绪吐槽", "标题党"],
    });

    let capturedPromptWithProfile = "";
    const agentWithProfile = createLocalAgentClient({
      completer: async (prompt) => {
        capturedPromptWithProfile = prompt;
        return JSON.stringify({
          score: 92,
          reason: "精准命中本地 ASR 关注主题与降低延迟问题",
          oneLiner: "高信噪比本地转写实测报告。",
          keyPoints: ["命中关注主题", "提供可复现数据"],
          humanAnchor: "",
        });
      },
    });

    const inserted = db.insertItem(sampleItem, {
      topic_id: topic.id,
      channel: "rss",
      fetch_mode: "api",
      source_label: "test",
    });
    const engine = new FeedEngine(db, undefined, undefined, agentWithProfile);
    const pendingRes = await engine.scorePending();
    assert.equal(pendingRes.scored, 1);

    const scoredRow = db.item(inserted.id)!;
    assert.equal(scoredRow.scoring_mode, "llm");
    assert.equal(scoredRow.score, 92);
    const payload2 = JSON.parse(capturedPromptWithProfile) as {
      preferenceProfile?: {
        focusTopics: string[];
        activeQuestions: string[];
        preferredSources: string[];
        avoidList: string[];
      };
    };
    assert.deepEqual(payload2.preferenceProfile?.focusTopics, [
      "本地 ASR",
      "Local-first AI",
    ]);
    assert.deepEqual(payload2.preferenceProfile?.avoidList, [
      "纯情绪吐槽",
      "标题党",
    ]);

    // 3. LocalAgentClient failure with no PFEED_LLM_API_KEY gracefully degrades to heuristic and applies avoidList penalty
    const failingAgent = createLocalAgentClient({
      completer: async () => {
        throw new Error("local CLI unavailable");
      },
    });
    const noisyItem = rawItem({
      canonical_url: "https://example.com/noisy-clickbait",
      title: "震惊标题党：纯情绪吐槽一篇水文",
      body_markdown: "全是纯情绪吐槽和标题党，没有任何步骤或实验数据。",
    });
    const fallbackGood = await scoreItem(sampleItem, topic, [], {
      db,
      agent: failingAgent,
      env: {},
    });
    const fallbackNoisy = await scoreItem(noisyItem, topic, [], {
      db,
      agent: failingAgent,
      env: {},
    });
    assert.equal(fallbackGood.scoring_mode, "heuristic");
    assert.equal(fallbackNoisy.scoring_mode, "heuristic");
    assert.ok(fallbackGood.score > fallbackNoisy.score);
    assert.match(fallbackNoisy.score_reason, /偏好避坑扣分/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SyncClient and normalizeSyncBaseUrl preserve subpath prefix (/pfeed-sync) and keep root URLs compatible", async () => {
  assert.equal(
    normalizeSyncBaseUrl("https://sync.example.com/"),
    "https://sync.example.com",
  );
  assert.equal(
    normalizeSyncBaseUrl("https://sync.example.com/v1/"),
    "https://sync.example.com",
  );
  assert.equal(
    normalizeSyncBaseUrl("https://rainpark.cn/pfeed-sync"),
    "https://rainpark.cn/pfeed-sync",
  );
  assert.equal(
    normalizeSyncBaseUrl("https://rainpark.cn/pfeed-sync/"),
    "https://rainpark.cn/pfeed-sync",
  );
  assert.equal(
    normalizeSyncBaseUrl("https://rainpark.cn/pfeed-sync/v1/"),
    "https://rainpark.cn/pfeed-sync",
  );

  for (const syncUrl of [
    "https://rainpark.cn/pfeed-sync",
    "https://rainpark.cn/pfeed-sync/",
    "https://rainpark.cn/pfeed-sync/v1/",
  ]) {
    const requested: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requested.push(`${init?.method ?? "GET"} ${url}`);
      return Response.json({
        ok: true,
        heartbeat: {},
        runnerOnline: true,
        lastSeenAt: null,
        thresholdSeconds: 90,
        runners: [],
        leasedAt: "2026-12-30T00:00:00.000Z",
        leaseUntil: "2026-12-30T00:02:00.000Z",
        tasks: [],
        queueId: "que_1",
        itemId: "itm_1",
        status: "processing",
        updatedAt: "2026-12-30T00:00:00.000Z",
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
        proposal: {
          id: "prp_1",
          base_version: 1,
          proposed: {
            focusTopics: [],
            activeQuestions: [],
            preferredSources: [],
            avoidList: [],
          },
          diff_summary: "test",
          evidence: [],
          status: "pending",
          resolved_profile_version: null,
          created_at: "2026-12-30T00:00:00.000Z",
          resolved_at: null,
        },
      });
    }) as typeof globalThis.fetch;

    const client = new SyncClient({
      syncUrl,
      token: "pfs_run_test",
      fetch: mockFetch,
    });
    assert.equal(client.baseUrl, "https://rainpark.cn/pfeed-sync");

    await client.heartbeat({ runnerId: "mac-1" });
    await client.lease({ runnerId: "mac-1", limit: 2 });
    await client.submitResult({
      queueId: "que_1",
      runnerId: "mac-1",
      status: "processing",
      extendLeaseSeconds: 60,
    });
    await client.getRunnerStatus();
    await client.getPreferences({ history: true });
    await client.postPreferenceProposal({
      baseVersion: 1,
      proposed: {
        focusTopics: ["AI"],
        activeQuestions: [],
        preferredSources: [],
        avoidList: [],
      },
      diffSummary: "add AI",
    });

    assert.deepEqual(requested, [
      "POST https://rainpark.cn/pfeed-sync/v1/runner/heartbeat",
      "POST https://rainpark.cn/pfeed-sync/v1/runner/lease",
      "POST https://rainpark.cn/pfeed-sync/v1/runner/results",
      "GET https://rainpark.cn/pfeed-sync/v1/runner/status",
      "GET https://rainpark.cn/pfeed-sync/v1/preferences?history=1",
      "POST https://rainpark.cn/pfeed-sync/v1/preferences/proposals",
    ]);
  }
});


test("Mac companion password login saves chmod 600 session, drives runner CLI & local /api/sync/companion/* without exposing credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-companion-login-"));
  const sync = await startRealSyncServer(dir);
  const credPath = join(dir, "sync-companion.json");
  const localDb = new FeedDB(join(dir, "local.sqlite"));
  const app = createAppServer({
    db: localDb,
    enableScheduler: false,
    companionCredentialPath: credPath,
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const localPort = (app.address() as { port: number }).port;
  const localBase = `http://127.0.0.1:${localPort}`;

  try {
    // 1. Runner CLI login -> saves 0600 file and never prints raw credential
    const cliLines: string[] = [];
    await runRunnerCli(
      [
        "login",
        "--sync-url",
        sync.baseUrl,
        "--username",
        sync.username,
        "--password",
        sync.password,
        "--device-name",
        "Rain Mac Studio",
        "--credential-path",
        credPath,
        "--json",
      ],
      { stdout: (l) => cliLines.push(l) },
    );
    const loginOut = JSON.parse(cliLines.pop()!);
    assert.equal(loginOut.ok, true);
    assert.equal(loginOut.connected, true);
    assert.equal(loginOut.username, sync.username);
    assert.equal(loginOut.credential, undefined, "CLI output must never leak credential");
    assert.equal(existsSync(credPath), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(credPath).mode & 0o777, 0o600);
    }

    // 2. Runner --once works directly from saved 0600 session without --token or --sync-url
    const onceLines: string[] = [];
    await runRunnerCli(
      [
        "--once",
        "--credential-path",
        credPath,
        "--db-path",
        join(dir, "runner-local.sqlite"),
        "--json",
      ],
      {
        env: {},
        registry: new SkillRegistry([]),
        stdout: (l) => onceLines.push(l),
      },
    );
    const onceOut = JSON.parse(onceLines.pop()!);
    assert.equal(onceOut.ok, true);
    assert.equal(onceOut.heartbeatOk, true);

    // 3. Local HTTP /api/sync/companion returns status without credential, disconnect removes file, login restores it
    const statusRes = await fetch(`${localBase}/api/sync/companion`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.username, sync.username);
    assert.equal(statusBody.credential, undefined);

    const discRes = await fetch(`${localBase}/api/sync/companion/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(discRes.status, 200);
    assert.equal(existsSync(credPath), false);

    const apiLoginRes = await fetch(`${localBase}/api/sync/companion/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        syncUrl: sync.baseUrl,
        username: sync.username,
        password: sync.password,
        deviceName: "Web Settings Mac",
      }),
    });
    assert.equal(apiLoginRes.status, 200);
    const apiLoginBody = (await apiLoginRes.json()) as Record<string, unknown>;
    assert.equal(apiLoginBody.connected, true);
    assert.equal(apiLoginBody.deviceName, "Web Settings Mac");
    assert.equal(apiLoginBody.credential, undefined);
    assert.equal(existsSync(credPath), true);
  } finally {
    await app.shutdown();
    localDb.close();
    await sync.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
