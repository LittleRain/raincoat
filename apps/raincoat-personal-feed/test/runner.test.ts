import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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
  RunnerDaemon,
  SkillRegistry,
  SyncClient,
  appRoot,
  cleanupOrphanMediaDirs,
  parseRunnerCliArgs,
  rawItem,
  runRunnerCli,
  sanitizeMediaMetaForCloud,
  sanitizeTextForCloud,
  sanitizeUrlForCloud,
  serializeReadyResultForCloud,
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

  const registerRes = await fetch(`${baseUrl}/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      inviteCode: invite.code,
      handle: "runner-e2e@example.com",
      displayName: "Runner E2E",
      tokenLabel: "web-client",
    }),
  });
  assert.equal(registerRes.status, 201);
  const registered = (await registerRes.json()) as {
    user: { id: string };
    token: { raw_token: string };
  };
  const clientToken = registered.token.raw_token;

  const issueToken = async (scope: "runner" | "shortcut", label: string) => {
    const res = await fetch(`${baseUrl}/v1/tokens`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${clientToken}`,
      },
      body: JSON.stringify({ scope, label }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { token: { raw_token: string } };
    return body.token.raw_token;
  };

  const runnerToken = await issueToken("runner", "macbook-local-runner");
  const shortcutToken = await issueToken("shortcut", "iphone-shortcut");

  return {
    baseUrl,
    dbPath,
    syncDb,
    server,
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
