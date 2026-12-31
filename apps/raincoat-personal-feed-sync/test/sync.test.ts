import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SyncDB,
  createSyncServer,
  hashToken,
  runCli,
  sanitizeShareText,
} from "../src/index.js";

async function startTestServer(options?: {
  now?: () => number;
  runnerOnlineThresholdSec?: number;
  defaultLeaseTtlSec?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-sync-test-"));
  const dbPath = join(dir, "sync.sqlite");
  const db = new SyncDB({
    path: dbPath,
    now: options?.now,
    runnerOnlineThresholdSec: options?.runnerOnlineThresholdSec ?? 90,
    defaultLeaseTtlSec: options?.defaultLeaseTtlSec ?? 120,
  });
  const server = createSyncServer({ db });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  const close = async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { db, dbPath, dir, server, base, close };
}

async function api(
  base: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
  } = {},
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  return { status: res.status, data };
}

async function registerUser(
  base: string,
  db: SyncDB,
  handle: string,
  inviteCode?: string,
) {
  const inv = inviteCode
    ? { code: inviteCode }
    : db.createInvite({ maxUses: 1, note: `test-${handle}` });
  const reg = await api(base, "/v1/auth/register", {
    method: "POST",
    body: { inviteCode: inv.code, handle, displayName: handle },
  });
  assert.equal(reg.status, 201);
  const clientToken: string = reg.data.token.raw_token;

  const runnerRes = await api(base, "/v1/tokens", {
    method: "POST",
    token: clientToken,
    body: { scope: "runner", label: `${handle}-runner` },
  });
  assert.equal(runnerRes.status, 201);

  const shortcutRes = await api(base, "/v1/tokens", {
    method: "POST",
    token: clientToken,
    body: { scope: "shortcut", label: `${handle}-shortcut` },
  });
  assert.equal(shortcutRes.status, 201);

  return {
    userId: reg.data.user.id as string,
    clientToken,
    clientTokenId: reg.data.token.id as string,
    runnerToken: runnerRes.data.token.raw_token as string,
    runnerTokenId: runnerRes.data.token.id as string,
    shortcutToken: shortcutRes.data.token.raw_token as string,
    shortcutTokenId: shortcutRes.data.token.id as string,
  };
}

test("Invites validate one-time, exhausted, expired, revoked states and tokens store only SHA-256 hashes", async () => {
  let fakeNow = Date.parse("2026-12-30T10:00:00.000Z");
  const env = await startTestServer({ now: () => fakeNow });

  try {
    // Health check
    const health = await api(env.base, "/v1/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    // One-time invite succeeds once, second use is exhausted
    const oneTime = env.db.createInvite({ maxUses: 1 });
    const reg1 = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: oneTime.code, handle: "alice@example.com" },
    });
    assert.equal(reg1.status, 201);
    const rawToken: string = reg1.data.token.raw_token;

    // Verify DB stores ONLY SHA-256 hash, never plaintext token
    const storedRow = env.db.sql
      .prepare("SELECT token_hash, token_prefix FROM api_tokens WHERE id = ?")
      .get(reg1.data.token.id) as { token_hash: string; token_prefix: string };
    assert.equal(storedRow.token_hash, hashToken(rawToken));
    assert.notEqual(storedRow.token_hash, rawToken);
    assert.ok(!storedRow.token_prefix.includes(rawToken));

    // Exhausted invite fails
    const reg2 = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: oneTime.code, handle: "bob@example.com" },
    });
    assert.equal(reg2.status, 403);
    assert.equal(reg2.data.code, "INVITE_EXHAUSTED");

    // Expired invite fails
    const expiring = env.db.createInvite({
      maxUses: 5,
      expiresAt: "2026-12-30T10:05:00.000Z",
    });
    fakeNow = Date.parse("2026-12-30T10:06:00.000Z");
    const regExpired = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: expiring.code, handle: "charlie@example.com" },
    });
    assert.equal(regExpired.status, 403);
    assert.equal(regExpired.data.code, "INVITE_EXPIRED");

    // Revoked invite fails
    const revokable = env.db.createInvite({ maxUses: 3 });
    assert.equal(env.db.revokeInvite(revokable.code), true);
    const regRevoked = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: revokable.code, handle: "dave@example.com" },
    });
    assert.equal(regRevoked.status, 403);
    assert.equal(regRevoked.data.code, "INVITE_REVOKED");

    // Invalid invite fails
    const regBad = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: "NO-SUCH-CODE", handle: "eve@example.com" },
    });
    assert.equal(regBad.status, 403);
    assert.equal(regBad.data.code, "INVITE_INVALID");

    // Duplicate handle fails even with valid invite
    const valid2 = env.db.createInvite({ maxUses: 2 });
    const dupHandle = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: valid2.code, handle: "alice@example.com" },
    });
    assert.equal(dupHandle.status, 409);
    assert.equal(dupHandle.data.code, "HANDLE_TAKEN");

    // Token creation, listing, and revocation
    const mint = await api(env.base, "/v1/tokens", {
      method: "POST",
      token: rawToken,
      body: { scope: "shortcut", label: "iPhone" },
    });
    assert.equal(mint.status, 201);
    const shcToken: string = mint.data.token.raw_token;
    const shcId: string = mint.data.token.id;

    const listRes = await api(env.base, "/v1/tokens", { token: rawToken });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.tokens.length, 2);
    assert.ok(!JSON.stringify(listRes.data).includes(shcToken));

    const delRes = await api(env.base, `/v1/tokens/${shcId}`, {
      method: "DELETE",
      token: rawToken,
    });
    assert.equal(delRes.status, 200);

    const afterRevoke = await api(env.base, "/v1/auth/me", { token: shcToken });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await env.close();
  }
});

test("Strict two-user isolation blocks every cross-tenant read/write across all endpoints", async () => {
  const env = await startTestServer();
  try {
    const alice = await registerUser(env.base, env.db, "alice@test.local");
    const bob = await registerUser(env.base, env.db, "bob@test.local");

    // Alice ingests an item, creates a note, and gets a preference proposal
    const ingest = await api(env.base, "/v1/ingest", {
      method: "POST",
      token: alice.shortcutToken,
      body: { text: "Alice private share https://example.com/alice-only" },
    });
    assert.equal(ingest.status, 202);
    const aliceItemId: string = ingest.data.itemId;
    const aliceQueueId: string = ingest.data.queueId;

    const aliceNote = await api(env.base, `/v1/items/${aliceItemId}/notes`, {
      method: "POST",
      token: alice.clientToken,
      body: { body_markdown: "Alice secret note", quote_excerpt: "quote" },
    });
    assert.equal(aliceNote.status, 201);
    const aliceNoteId: string = aliceNote.data.note.id;

    const aliceProposal = await api(env.base, "/v1/preferences/proposals", {
      method: "POST",
      token: alice.runnerToken,
      body: {
        proposed: { focusTopics: ["Distributed Systems"] },
        diffSummary: "Add Distributed Systems",
      },
    });
    assert.equal(aliceProposal.status, 201);
    const aliceProposalId: string = aliceProposal.data.proposal.id;

    // Bob's feed is completely empty
    const bobFeed = await api(env.base, "/v1/feed", { token: bob.clientToken });
    assert.equal(bobFeed.status, 200);
    assert.equal(bobFeed.data.items.length, 0);

    // Bob cannot read/mutate Alice's item, queue, notes, token, or proposal
    assert.equal(
      (await api(env.base, `/v1/items/${aliceItemId}`, { token: bob.clientToken })).status,
      404,
    );
    assert.equal(
      (await api(env.base, `/v1/ingest/${aliceQueueId}`, { token: bob.clientToken })).status,
      404,
    );
    assert.equal(
      (
        await api(env.base, `/v1/items/${aliceItemId}/progress`, {
          method: "PATCH",
          token: bob.clientToken,
          body: { read_state: "read", scroll_percent: 100 },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await api(env.base, `/v1/items/${aliceItemId}/retry`, {
          method: "POST",
          token: bob.clientToken,
        })
      ).status,
      404,
    );
    assert.equal(
      (await api(env.base, `/v1/items/${aliceItemId}/notes`, { token: bob.clientToken }))
        .status,
      404,
    );
    assert.equal(
      (
        await api(env.base, `/v1/items/${aliceItemId}/notes/${aliceNoteId}`, {
          method: "PATCH",
          token: bob.clientToken,
          body: { body_markdown: "hacked" },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await api(env.base, `/v1/items/${aliceItemId}/notes/${aliceNoteId}`, {
          method: "DELETE",
          token: bob.clientToken,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await api(env.base, `/v1/tokens/${alice.shortcutTokenId}`, {
          method: "DELETE",
          token: bob.clientToken,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await api(
          env.base,
          `/v1/preferences/proposals/${aliceProposalId}/resolve`,
          {
            method: "POST",
            token: bob.clientToken,
            body: { action: "accept" },
          },
        )
      ).status,
      404,
    );

    // Bob's runner cannot lease Alice's tasks or push results to Alice's queue
    const bobLease = await api(env.base, "/v1/runner/lease", {
      method: "POST",
      token: bob.runnerToken,
      body: { runnerId: "bob-mac" },
    });
    assert.equal(bobLease.status, 200);
    assert.equal(bobLease.data.tasks.length, 0);

    const bobPush = await api(env.base, "/v1/runner/results", {
      method: "POST",
      token: bob.runnerToken,
      body: {
        queueId: aliceQueueId,
        runnerId: "bob-mac",
        status: "ready",
        item: { title: "hijacked" },
      },
    });
    assert.equal(bobPush.status, 404);
  } finally {
    await env.close();
  }
});

test("Scope enforcement blocks shortcut from /v1/feed and /v1/runner/*, and isolates runner/client scopes", async () => {
  const env = await startTestServer();
  try {
    const user = await registerUser(env.base, env.db, "scope@test.local");

    // Shortcut CAN ingest and check lightweight queue status
    const ingest = await api(env.base, "/v1/ingest", {
      method: "POST",
      token: user.shortcutToken,
      body: { text: "仅记一条纯文本灵感，没有链接" },
    });
    assert.equal(ingest.status, 202);
    assert.equal(ingest.data.extractedUrl, null);
    assert.equal(ingest.data.detectedChannel, "manual");

    const qStatus = await api(env.base, `/v1/ingest/${ingest.data.queueId}`, {
      token: user.shortcutToken,
    });
    assert.equal(qStatus.status, 200);
    assert.equal(qStatus.data.status, "queued");

    // Shortcut MUST be blocked (403) from /v1/feed, /v1/items/*, /v1/runner/*, /v1/tokens, /v1/preferences, /v1/sync/bootstrap
    const forbiddenForShortcut: Array<[string, string, unknown?]> = [
      ["GET", "/v1/feed"],
      ["GET", `/v1/items/${ingest.data.itemId}`],
      ["PATCH", `/v1/items/${ingest.data.itemId}/progress`, { read_state: "read" }],
      ["GET", `/v1/items/${ingest.data.itemId}/notes`],
      ["POST", `/v1/items/${ingest.data.itemId}/notes`, { body_markdown: "x" }],
      ["POST", `/v1/items/${ingest.data.itemId}/retry`],
      ["GET", "/v1/runner/status"],
      ["POST", "/v1/runner/heartbeat", { runnerId: "fake" }],
      ["POST", "/v1/runner/lease", { runnerId: "fake" }],
      ["POST", "/v1/runner/results", { queueId: ingest.data.queueId, status: "ready" }],
      ["GET", "/v1/tokens"],
      ["POST", "/v1/tokens", { scope: "client" }],
      ["GET", "/v1/preferences"],
      ["PUT", "/v1/preferences", { focusTopics: [] }],
      ["POST", "/v1/sync/bootstrap", { items: [] }],
    ];
    for (const [method, path, body] of forbiddenForShortcut) {
      const res = await api(env.base, path, {
        method,
        token: user.shortcutToken,
        body,
      });
      assert.equal(
        res.status,
        403,
        `expected 403 for shortcut on ${method} ${path}, got ${res.status}`,
      );
      assert.equal(res.data.code, "FORBIDDEN_SCOPE");
    }

    // Client CANNOT impersonate runner write endpoints
    for (const [path, body] of [
      ["/v1/runner/heartbeat", { runnerId: "x" }],
      ["/v1/runner/lease", { runnerId: "x" }],
      ["/v1/runner/results", { queueId: ingest.data.queueId, status: "ready" }],
    ] as const) {
      const res = await api(env.base, path, {
        method: "POST",
        token: user.clientToken,
        body,
      });
      assert.equal(res.status, 403);
    }

    // Runner CANNOT read user feed, mint tokens, ingest, or resolve proposals
    for (const [method, path, body] of [
      ["GET", "/v1/feed"],
      ["POST", "/v1/ingest", { text: "nope" }],
      ["POST", "/v1/tokens", { scope: "client" }],
      ["PUT", "/v1/preferences", { focusTopics: ["x"] }],
      ["POST", `/v1/items/${ingest.data.itemId}/retry`],
    ] as const) {
      const res = await api(env.base, path, {
        method,
        token: user.runnerToken,
        body,
      });
      assert.equal(res.status, 403);
    }
  } finally {
    await env.close();
  }
});

test("Offline instant 202, heartbeat online window, concurrent lease dedup, lease expiry, and failure retry flow", async () => {
  let fakeNow = Date.parse("2026-12-30T10:00:00.000Z");
  const env = await startTestServer({
    now: () => fakeNow,
    runnerOnlineThresholdSec: 60,
    defaultLeaseTtlSec: 30,
  });

  try {
    const user = await registerUser(env.base, env.db, "runnerflow@test.local");

    // 1. Ingest while runner offline -> instant 202, strips xsec_token from URL & share text
    const ingest1 = await api(env.base, "/v1/ingest", {
      method: "POST",
      token: user.shortcutToken,
      body: {
        text: "89 干货笔记 https://www.xiaohongshu.com/explore/abc123?xsec_token=TOPSECRET&xsec_source=app&utm_source=ios，快来看！",
      },
    });
    assert.equal(ingest1.status, 202);
    assert.equal(ingest1.data.status, "queued");
    assert.equal(ingest1.data.runnerOnline, false);
    assert.equal(ingest1.data.lastSeenAt, null);
    assert.equal(ingest1.data.detectedChannel, "xhs");
    assert.equal(
      ingest1.data.extractedUrl,
      "https://www.xiaohongshu.com/explore/abc123",
    );
    assert.match(ingest1.data.message, /待本机/);

    const ingest2 = await api(env.base, "/v1/ingest", {
      method: "POST",
      token: user.shortcutToken,
      body: {
        text: "小宇宙单集 https://www.xiaoyuzhoufm.com/episode/ep999?utm_medium=share",
      },
    });
    assert.equal(ingest2.status, 202);
    assert.equal(ingest2.data.detectedChannel, "xiaoyuzhou");

    // Verify xsec_token never landed in DB
    const storedItem1 = env.db.getItemDetail(user.userId, ingest1.data.itemId);
    assert.ok(storedItem1);
    assert.ok(!storedItem1.raw_share_text.includes("TOPSECRET"));
    assert.ok(!storedItem1.raw_share_text.includes("xsec_token"));

    // 2. Heartbeat makes runner online; advancing clock makes it offline while keeping lastSeenAt
    const hb = await api(env.base, "/v1/runner/heartbeat", {
      method: "POST",
      token: user.runnerToken,
      body: {
        runnerId: "mac-m5",
        deviceName: "MacBook Pro M5",
        appVersion: "1.0.0",
        capabilities: ["xhs", "xiaoyuzhou", "asr"],
      },
    });
    assert.equal(hb.status, 200);
    assert.equal(hb.data.runnerOnline, true);

    const statusOnline = await api(env.base, "/v1/runner/status", {
      token: user.clientToken,
    });
    assert.equal(statusOnline.status, 200);
    assert.equal(statusOnline.data.runnerOnline, true);
    assert.equal(statusOnline.data.lastSeenAt, "2026-12-30T10:00:00.000Z");

    // Advance 90s (> 60s threshold) -> offline with preserved lastSeenAt
    fakeNow += 90_000;
    const statusOffline = await api(env.base, "/v1/runner/status", {
      token: user.clientToken,
    });
    assert.equal(statusOffline.data.runnerOnline, false);
    assert.equal(statusOffline.data.lastSeenAt, "2026-12-30T10:00:00.000Z");

    // 3. Concurrent lease prevention: 5 parallel lease requests for 2 queued tasks
    const leaseResponses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        api(env.base, "/v1/runner/lease", {
          method: "POST",
          token: user.runnerToken,
          body: { runnerId: `worker-${idx}`, limit: 5, leaseSeconds: 30 },
        }),
      ),
    );
    const allLeasedTasks = leaseResponses.flatMap(
      (r) => r.data.tasks as Array<{ queueId: string; itemId: string; leaseToken: string }>,
    );
    assert.equal(allLeasedTasks.length, 2, "each task must be leased exactly once");
    const uniqueQueueIds = new Set(allLeasedTasks.map((t) => t.queueId));
    assert.equal(uniqueQueueIds.size, 2);

    const task1 = allLeasedTasks.find((t) => t.queueId === ingest1.data.queueId)!;
    const task2 = allLeasedTasks.find((t) => t.queueId === ingest2.data.queueId)!;

    // 4. Lease expiry + stale lease rejection
    fakeNow += 35_000; // past 30s lease TTL
    const reclaimed = await api(env.base, "/v1/runner/lease", {
      method: "POST",
      token: user.runnerToken,
      body: { runnerId: "mac-m5-reclaimer", limit: 5, leaseSeconds: 60 },
    });
    assert.equal(reclaimed.status, 200);
    assert.equal(reclaimed.data.tasks.length, 2);
    const newTask1 = reclaimed.data.tasks.find(
      (t: { queueId: string }) => t.queueId === task1.queueId,
    );
    assert.notEqual(newTask1.leaseToken, task1.leaseToken);

    // Stale runner attempting to push with old leaseToken gets 409 LEASE_MISMATCH
    const stalePush = await api(env.base, "/v1/runner/results", {
      method: "POST",
      token: user.runnerToken,
      body: {
        queueId: task1.queueId,
        runnerId: "worker-0",
        leaseToken: task1.leaseToken,
        status: "ready",
        item: { title: "stale write" },
      },
    });
    assert.equal(stalePush.status, 409);
    assert.equal(stalePush.data.code, "LEASE_MISMATCH");

    // 5. Runner reports needs_local_action (Spec A fallback) -> preserves raw share text & URL
    const failPush = await api(env.base, "/v1/runner/results", {
      method: "POST",
      token: user.runnerToken,
      body: {
        queueId: task1.queueId,
        runnerId: "mac-m5-reclaimer",
        leaseToken: newTask1.leaseToken,
        status: "needs_local_action",
        failureCode: "auth_expired",
        failureMessage: "小红书登录态失效，请回到 Mac 刷新后重试",
      },
    });
    assert.equal(failPush.status, 200);
    const failedDetail = await api(env.base, `/v1/items/${ingest1.data.itemId}`, {
      token: user.clientToken,
    });
    assert.equal(failedDetail.status, 200);
    assert.equal(failedDetail.data.item.ingest_status, "needs_local_action");
    assert.equal(failedDetail.data.item.failure_code, "auth_expired");
    assert.equal(
      failedDetail.data.item.extracted_url,
      "https://www.xiaohongshu.com/explore/abc123",
    );
    assert.ok(failedDetail.data.item.raw_share_text.includes("干货笔记"));

    // 6. Client clicks Retry -> returns to queued -> runner leases and finishes with ready + translation + transcript
    const retryRes = await api(
      env.base,
      `/v1/items/${ingest1.data.itemId}/retry`,
      { method: "POST", token: user.clientToken },
    );
    assert.equal(retryRes.status, 202);
    assert.equal(retryRes.data.status, "queued");
    assert.equal(retryRes.data.retryCount, 1);

    const retryLease = await api(env.base, "/v1/runner/lease", {
      method: "POST",
      token: user.runnerToken,
      body: { runnerId: "mac-m5-reclaimer", limit: 5 },
    });
    assert.equal(retryLease.status, 200);
    const retriedTask = retryLease.data.tasks.find(
      (t: { queueId: string }) => t.queueId === task1.queueId,
    );
    assert.ok(retriedTask);
    assert.equal(retriedTask.retryCount, 1);

    const readyPush = await api(env.base, "/v1/runner/results", {
      method: "POST",
      token: user.runnerToken,
      body: {
        queueId: retriedTask.queueId,
        runnerId: "mac-m5-reclaimer",
        leaseToken: retriedTask.leaseToken,
        status: "ready",
        item: {
          title: "小红书视频笔记：本地 ASR 实战",
          author: "博主A",
          channel: "xhs",
          mediaType: "video",
          bodyMarkdown: "这是一篇正常正文，讨论了浏览器如何处理 HTTP cookies 的机制。",
          summaryOneLiner: "本地 ASR 零成本方案",
          keyPoints: ["Qwen3-ASR 0.6B", "临时音频即删"],
          sourceLang: "zh",
          score: 92,
          scoreTier: "featured",
        },
        translation: {
          targetLang: "en",
          summaryZh: "本地 ASR 零成本方案",
          paragraphs: [{ idx: 0, orig: "正文", trans: "Body" }],
        },
        transcript: {
          sourceType: "local_crisp_asr",
          language: "zh",
          durationSec: 185,
          segments: [{ start_sec: 0, end_sec: 10.2, text: "大家好" }],
          guide: { oneLiner: "导读总结", timeline: [] },
        },
      },
    });
    assert.equal(readyPush.status, 200);

    const readyDetail = await api(env.base, `/v1/items/${ingest1.data.itemId}`, {
      token: user.clientToken,
    });
    assert.equal(readyDetail.status, 200);
    assert.equal(readyDetail.data.item.ingest_status, "ready");
    assert.equal(readyDetail.data.item.failure_code, null);
    assert.equal(readyDetail.data.item.media_type, "video");
    assert.equal(readyDetail.data.item.translation.paragraphs.length, 1);
    assert.equal(readyDetail.data.item.transcript.segments.length, 1);
    assert.equal(readyDetail.data.item.transcript.duration_sec, 185);
    assert.ok(task2.queueId);
  } finally {
    await env.close();
  }
});

test("Privacy guard rejects cookie, xsec_token, authorization, sk- leaks and non-allowlisted fields", async () => {
  const env = await startTestServer();
  try {
    const user = await registerUser(env.base, env.db, "privacy@test.local");
    const ingest = await api(env.base, "/v1/ingest", {
      method: "POST",
      token: user.clientToken,
      body: { text: "https://example.com/privacy-check" },
    });
    const lease = await api(env.base, "/v1/runner/lease", {
      method: "POST",
      token: user.runnerToken,
      body: { runnerId: "mac-m5" },
    });
    const task = lease.data.tasks[0];

    const badPayloads: Array<{ name: string; body: Record<string, unknown> }> = [
      {
        name: "top-level cookie field",
        body: {
          queueId: task.queueId,
          leaseToken: task.leaseToken,
          status: "ready",
          cookie: "sid=secret123",
          item: { title: "t" },
        },
      },
      {
        name: "Cookie header in bodyMarkdown",
        body: {
          queueId: task.queueId,
          leaseToken: task.leaseToken,
          status: "ready",
          item: { title: "t", bodyMarkdown: "Request failed:\nCookie: web_session=abcdef123456" },
        },
      },
      {
        name: "xsec_token leaked in canonicalUrl",
        body: {
          queueId: task.queueId,
          leaseToken: task.leaseToken,
          status: "ready",
          item: {
            title: "t",
            canonicalUrl: "https://www.xiaohongshu.com/explore/123?xsec_token=LEAKED_VALUE",
          },
        },
      },
      {
        name: "Authorization Bearer token leaked in failureMessage",
        body: {
          queueId: task.queueId,
          leaseToken: task.leaseToken,
          status: "failed",
          failureCode: "upstream_error",
          failureMessage: "Authorization: Bearer super_secret_token_999999",
        },
      },
      {
        name: "sk- OpenAI/DeepSeek key leaked in summaryOneLiner",
        body: {
          queueId: task.queueId,
          leaseToken: task.leaseToken,
          status: "ready",
          item: {
            title: "t",
            summaryOneLiner: "Debug key sk-proj-abc1234567890xyz leaked",
          },
        },
      },
      {
        name: "unlisted raw_html field rejected by explicit allowlist",
        body: {
          queueId: task.queueId,
          leaseToken: task.leaseToken,
          status: "ready",
          item: {
            title: "t",
            raw_html: "<html><body>secret</body></html>",
          },
        },
      },
    ];

    for (const tc of badPayloads) {
      const res = await api(env.base, "/v1/runner/results", {
        method: "POST",
        token: user.runnerToken,
        body: tc.body,
      });
      assert.equal(res.status, 400, `case "${tc.name}" should return 400`);
      assert.equal(res.data.code, "PRIVACY_VIOLATION");
      // Never echo raw secret values back
      assert.ok(!JSON.stringify(res.data).includes("LEAKED_VALUE"));
      assert.ok(!JSON.stringify(res.data).includes("sk-proj-abc1234567890xyz"));
    }

    // Bootstrap endpoint also rejects leaked secrets
    const badBootstrap = await api(env.base, "/v1/sync/bootstrap", {
      method: "POST",
      token: user.clientToken,
      body: {
        items: [
          {
            canonical_url: "https://example.com/1",
            title: "bad",
            body_markdown: "leaked sk-1234567890abcdef",
          },
        ],
      },
    });
    assert.equal(badBootstrap.status, 400);
    assert.equal(badBootstrap.data.code, "PRIVACY_VIOLATION");
  } finally {
    await env.close();
  }
});

test("Progress sync (LWW timestamps), note cards CRUD, preferences/proposals resolution, and bootstrap import", async () => {
  const env = await startTestServer({
    now: () => Date.parse("2026-12-30T10:00:00.000Z"),
  });
  try {
    const user = await registerUser(env.base, env.db, "learner@test.local");

    // Bootstrap import (idempotent)
    const boot1 = await api(env.base, "/v1/sync/bootstrap", {
      method: "POST",
      token: user.clientToken,
      body: {
        items: [
          {
            external_id: "local-001",
            canonical_url: "https://example.com/podcast-ep1",
            title: "深聊 Local-first 架构",
            channel: "xiaoyuzhou",
            media_type: "podcast",
            body_markdown: "Shownotes...",
            read_state: "unread",
            notes: [{ quote_excerpt: "本地优先", body_markdown: "很认同这个观点" }],
          },
        ],
        preferences: {
          focusTopics: ["Local-first", "AI Systems"],
          activeQuestions: ["如何设计轻同步协议？"],
          preferredSources: ["xiaoyuzhou"],
          avoidList: ["水文"],
        },
      },
    });
    assert.equal(boot1.status, 200);
    assert.equal(boot1.data.importedItems, 1);
    assert.equal(boot1.data.importedNotes, 1);
    assert.equal(boot1.data.preferenceVersion, 2);

    // Re-running bootstrap updates without duplicating item
    const boot2 = await api(env.base, "/v1/sync/bootstrap", {
      method: "POST",
      token: user.clientToken,
      body: {
        items: [
          {
            external_id: "local-001",
            canonical_url: "https://example.com/podcast-ep1",
            title: "深聊 Local-first 架构（修订）",
          },
        ],
      },
    });
    assert.equal(boot2.status, 200);
    assert.equal(boot2.data.importedItems, 0);
    assert.equal(boot2.data.updatedItems, 1);

    const feed = await api(env.base, "/v1/feed", { token: user.clientToken });
    assert.equal(feed.data.items.length, 1);
    const itemId: string = feed.data.items[0].id;
    assert.equal(feed.data.items[0].title, "深聊 Local-first 架构（修订）");

    // Progress sync: auto-promotes unread -> reading, rejects stale timestamp, applies newer timestamp
    const p1 = await api(env.base, `/v1/items/${itemId}/progress`, {
      method: "PATCH",
      token: user.clientToken,
      body: {
        scroll_percent: 45.5,
        playback_seconds: 620,
        client_updated_at: "2026-12-30T12:00:00.000Z",
        is_bookmarked: true,
      },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.applied, true);
    assert.equal(p1.data.progress.read_state, "reading");
    assert.equal(p1.data.progress.scroll_percent, 45.5);
    assert.equal(p1.data.progress.playback_seconds, 620);

    const stale = await api(env.base, `/v1/items/${itemId}/progress`, {
      method: "PATCH",
      token: user.clientToken,
      body: {
        scroll_percent: 10,
        playback_seconds: 30,
        client_updated_at: "2026-12-30T11:55:00.000Z",
      },
    });
    assert.equal(stale.status, 200);
    assert.equal(stale.data.applied, false);
    assert.equal(stale.data.reason, "stale_timestamp");
    assert.equal(stale.data.progress.scroll_percent, 45.5);

    const p2 = await api(env.base, `/v1/items/${itemId}/progress`, {
      method: "PATCH",
      token: user.clientToken,
      body: {
        read_state: "read",
        scroll_percent: 100,
        playback_seconds: 1800,
        client_updated_at: "2026-12-30T12:30:00.000Z",
      },
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.data.applied, true);
    assert.equal(p2.data.progress.read_state, "read");

    // Notes CRUD
    const nCreate = await api(env.base, `/v1/items/${itemId}/notes`, {
      method: "POST",
      token: user.clientToken,
      body: {
        quote_excerpt: "音频本地临时处理、识别后即删",
        body_markdown: "这样可以彻底避免音频隐私和存储成本问题。",
      },
    });
    assert.equal(nCreate.status, 201);
    const noteId: string = nCreate.data.note.id;

    const nEdit = await api(env.base, `/v1/items/${itemId}/notes/${noteId}`, {
      method: "PATCH",
      token: user.clientToken,
      body: { body_markdown: "更新后的观点：本地临时处理 + 即删非常干净。" },
    });
    assert.equal(nEdit.status, 200);
    assert.match(nEdit.data.note.body_markdown, /更新后的观点/);

    const nList1 = await api(env.base, `/v1/items/${itemId}/notes`, {
      token: user.clientToken,
    });
    assert.equal(nList1.data.notes.length, 2);

    const nDel = await api(env.base, `/v1/items/${itemId}/notes/${noteId}`, {
      method: "DELETE",
      token: user.clientToken,
    });
    assert.equal(nDel.status, 200);

    const nList2 = await api(env.base, `/v1/items/${itemId}/notes`, {
      token: user.clientToken,
    });
    assert.equal(nList2.data.notes.length, 1);

    // Preferences PUT & proposals (accept / edit / reject)
    const prefGet = await api(env.base, "/v1/preferences?history=1", {
      token: user.clientToken,
    });
    assert.equal(prefGet.status, 200);
    assert.equal(prefGet.data.current.version, 2);
    assert.deepEqual(prefGet.data.current.profile.focusTopics, [
      "Local-first",
      "AI Systems",
    ]);

    const prefPut = await api(env.base, "/v1/preferences", {
      method: "PUT",
      token: user.clientToken,
      body: {
        focusTopics: ["Local-first", "ASR 工程"],
        activeQuestions: ["Qwen3-ASR 实测效果如何？"],
        preferredSources: ["xiaoyuzhou", "x_twitter"],
        avoidList: ["水文"],
      },
    });
    assert.equal(prefPut.status, 200);
    assert.equal(prefPut.data.current.version, 3);

    // Proposal 1 -> accept
    const pr1 = await api(env.base, "/v1/preferences/proposals", {
      method: "POST",
      token: user.runnerToken,
      body: {
        baseVersion: 3,
        proposed: {
          focusTopics: ["Local-first", "ASR 工程", "SQLite 同步"],
          activeQuestions: ["Qwen3-ASR 实测效果如何？"],
          preferredSources: ["xiaoyuzhou", "x_twitter"],
          avoidList: ["水文"],
        },
        diffSummary: "根据最近 5 篇收藏，建议新增关注主题 SQLite 同步",
        evidence: [{ itemId, signal: "bookmarked" }],
      },
    });
    assert.equal(pr1.status, 201);

    const resolve1 = await api(
      env.base,
      `/v1/preferences/proposals/${pr1.data.proposal.id}/resolve`,
      {
        method: "POST",
        token: user.clientToken,
        body: { action: "accept" },
      },
    );
    assert.equal(resolve1.status, 200);
    assert.equal(resolve1.data.proposal.status, "accepted");
    assert.equal(resolve1.data.profile.version, 4);
    assert.ok(resolve1.data.profile.profile.focusTopics.includes("SQLite 同步"));

    // Double resolve fails 409
    const doubleResolve = await api(
      env.base,
      `/v1/preferences/proposals/${pr1.data.proposal.id}/resolve`,
      {
        method: "POST",
        token: user.clientToken,
        body: { action: "reject" },
      },
    );
    assert.equal(doubleResolve.status, 409);

    // Proposal 2 -> edit & accept
    const pr2 = await api(env.base, "/v1/preferences/proposals", {
      method: "POST",
      token: user.runnerToken,
      body: {
        proposed: { focusTopics: ["临时提案"], avoidList: ["噪音"] },
        diffSummary: "提案2",
      },
    });
    const resolve2 = await api(
      env.base,
      `/v1/preferences/proposals/${pr2.data.proposal.id}/resolve`,
      {
        method: "POST",
        token: user.clientToken,
        body: {
          action: "edit",
          editedProfile: {
            focusTopics: ["用户修改后的主题"],
            activeQuestions: [],
            preferredSources: [],
            avoidList: ["噪音"],
          },
        },
      },
    );
    assert.equal(resolve2.status, 200);
    assert.equal(resolve2.data.proposal.status, "edited");
    assert.equal(resolve2.data.profile.version, 5);
    assert.deepEqual(resolve2.data.profile.profile.focusTopics, [
      "用户修改后的主题",
    ]);

    // Proposal 3 -> reject (profile version unchanged)
    const pr3 = await api(env.base, "/v1/preferences/proposals", {
      method: "POST",
      token: user.runnerToken,
      body: {
        proposed: { focusTopics: ["不想加的主题"] },
        diffSummary: "提案3",
      },
    });
    const resolve3 = await api(
      env.base,
      `/v1/preferences/proposals/${pr3.data.proposal.id}/resolve`,
      {
        method: "POST",
        token: user.clientToken,
        body: { action: "reject" },
      },
    );
    assert.equal(resolve3.status, 200);
    assert.equal(resolve3.data.proposal.status, "rejected");
    assert.equal(resolve3.data.profile.version, 5);

    const listProposals = await api(env.base, "/v1/preferences/proposals", {
      token: user.clientToken,
    });
    assert.equal(listProposals.data.proposals.length, 3);
  } finally {
    await env.close();
  }
});

test("Admin CLI manages invites, users, and scoped tokens cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-sync-cli-"));
  const dbPath = join(dir, "cli.sqlite");
  const origLog = console.log;
  const outputs: string[] = [];
  console.log = (...args: unknown[]) => outputs.push(args.map(String).join(" "));

  try {
    assert.equal(
      runCli([
        "invite",
        "create",
        "--db",
        dbPath,
        "--code",
        "CLI-TEST-01",
        "--max-uses",
        "2",
        "--expires-in",
        "24h",
        "--json",
      ]),
      0,
    );
    const inv = JSON.parse(outputs.pop()!);
    assert.equal(inv.code, "CLI-TEST-01");
    assert.equal(inv.max_uses, 2);

    assert.equal(runCli(["invite", "list", "--db", dbPath, "--json"]), 0);
    const invList = JSON.parse(outputs.pop()!);
    assert.equal(invList.length, 1);

    assert.equal(
      runCli(["invite", "revoke", "CLI-TEST-01", "--db", dbPath, "--json"]),
      0,
    );
    outputs.pop();

    assert.equal(
      runCli([
        "user",
        "create",
        "--db",
        dbPath,
        "--handle",
        "selfhost@local",
        "--role",
        "admin",
        "--json",
      ]),
      0,
    );
    const created = JSON.parse(outputs.pop()!);
    assert.equal(created.user.handle, "selfhost@local");
    assert.equal(created.token.scope, "client");

    assert.equal(
      runCli([
        "token",
        "create",
        "--db",
        dbPath,
        "--user",
        "selfhost@local",
        "--scope",
        "runner",
        "--label",
        "mac",
        "--json",
      ]),
      0,
    );
    const runnerTok = JSON.parse(outputs.pop()!);
    assert.equal(runnerTok.scope, "runner");
    assert.ok(runnerTok.raw_token.startsWith("pfs_run_"));

    // Boolean flags (--json / --help) placed before subcommands must not swallow subcommand tokens
    assert.equal(runCli(["--db", dbPath, "--json", "user", "list"]), 0);
    const userList = JSON.parse(outputs.pop()!);
    assert.equal(userList.length, 1);
    assert.equal(userList[0].handle, "selfhost@local");

    assert.equal(runCli(["--json", "invite", "list", "--db", dbPath]), 0);
    const invListBefore = JSON.parse(outputs.pop()!);
    assert.equal(invListBefore.length, 1);
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeShareText strips sensitive query params cleanly without leaving orphan &", () => {
  assert.equal(
    sanitizeShareText("https://a.com/p?xsec_token=xxx&foo=bar"),
    "https://a.com/p?foo=bar",
  );
  assert.equal(
    sanitizeShareText("推荐 https://a.com/p?xsec_token=xxx&xsec_source=app&foo=bar，快看"),
    "推荐 https://a.com/p?foo=bar，快看",
  );
  assert.equal(
    sanitizeShareText("https://a.com/p?a=1&xsec_token=xxx&b=2"),
    "https://a.com/p?a=1&b=2",
  );
  assert.equal(
    sanitizeShareText("https://a.com/p?a=1&access_token=secret"),
    "https://a.com/p?a=1",
  );
  assert.equal(
    sanitizeShareText("https://a.com/p?api_key=secret#sec"),
    "https://a.com/p#sec",
  );
});
