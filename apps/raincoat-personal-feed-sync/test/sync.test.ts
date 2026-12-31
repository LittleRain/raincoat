import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  SyncDB,
  createSyncServer,
  hashToken,
  runCli,
  sanitizeShareText,
  type WechatOAuthConfig,
  type WechatOAuthFetcher,
} from "../src/index.js";

async function startTestServer(options?: {
  now?: () => number;
  runnerOnlineThresholdSec?: number;
  defaultLeaseTtlSec?: number;
  corsOrigins?: string[];
  publicOrigin?: string;
  iosShortcutUrl?: string;
  wechat?: Partial<WechatOAuthConfig>;
  wechatFetcher?: WechatOAuthFetcher;
}) {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-sync-test-"));
  const dbPath = join(dir, "sync.sqlite");
  const db = new SyncDB({
    path: dbPath,
    now: options?.now,
    runnerOnlineThresholdSec: options?.runnerOnlineThresholdSec ?? 90,
    defaultLeaseTtlSec: options?.defaultLeaseTtlSec ?? 120,
  });
  const server = createSyncServer({
    db,
    corsOrigins: options?.corsOrigins,
    publicOrigin: options?.publicOrigin,
    iosShortcutUrl: options?.iosShortcutUrl,
    wechat: options?.wechat,
    wechatFetcher: options?.wechatFetcher,
  });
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

function extractCookieValue(res: Response, name = "pfeed_session"): string | null {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return null;
  const match = setCookie.match(new RegExp(`(?:^|,\\s*)${name}=([^;]*)`));
  return match ? match[1] : null;
}

async function api(
  base: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
    redirect?: "follow" | "error" | "manual";
  } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.Cookie = `pfeed_session=${options.cookie}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    redirect: options.redirect ?? "manual",
  });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return {
    status: res.status,
    data,
    headers: res.headers,
    sessionCookie: extractCookieValue(res),
  };
}

async function registerUser(
  base: string,
  db: SyncDB,
  username: string,
  inviteCode?: string,
) {
  const cleanUsername = username.replace(/@.*/, "").replace(/[^a-zA-Z0-9._-]/g, "_");
  const password = "StrongPassword123!";
  const inv = inviteCode
    ? { code: inviteCode }
    : db.createInvite({ maxUses: 1, note: `test-${cleanUsername}` });
  const reg = await api(base, "/v1/auth/register", {
    method: "POST",
    body: {
      inviteCode: inv.code,
      username: cleanUsername,
      password,
      displayName: cleanUsername,
    },
  });
  assert.equal(reg.status, 201);
  assert.ok(reg.sessionCookie, "register should set pfeed_session cookie");
  const clientCookie = reg.sessionCookie!;

  // Mac companion login via username + password
  const macRes = await api(base, "/v1/auth/login", {
    method: "POST",
    body: {
      username: cleanUsername,
      password,
      deviceType: "mac_companion",
      deviceName: `${cleanUsername}-mac`,
    },
  });
  assert.equal(macRes.status, 200);

  // Managed iOS shortcut provisioning
  const shortcutRes = await api(base, "/v1/devices/shortcut", {
    method: "POST",
    cookie: clientCookie,
    body: { deviceName: `${cleanUsername}-shortcut` },
  });
  assert.equal(shortcutRes.status, 201);

  return {
    userId: reg.data.user.id as string,
    username: cleanUsername,
    password,
    clientCookie,
    clientToken: clientCookie, // Bearer compatibility alias for existing test assertions
    runnerToken: macRes.data.credential as string,
    runnerDeviceId: macRes.data.device.id as string,
    shortcutToken: shortcutRes.data.credential as string,
    shortcutDeviceId: shortcutRes.data.device.id as string,
  };
}

test("Invites validate one-time, exhausted, expired, revoked states, cookie sessions and scrypt/SHA-256 hashing", async () => {
  let fakeNow = Date.parse("2026-12-30T10:00:00.000Z");
  const env = await startTestServer({ now: () => fakeNow });

  try {
    // Health check & auth providers
    const health = await api(env.base, "/v1/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const providers = await api(env.base, "/v1/auth/providers");
    assert.equal(providers.status, 200);
    assert.equal(providers.data.usernamePassword, true);
    assert.equal(providers.data.inviteRequired, true);
    assert.equal(providers.data.wechat.enabled, false);

    // One-time invite succeeds once with username + password, sets HttpOnly cookie, stores only hashes
    const oneTime = env.db.createInvite({ maxUses: 1 });
    const reg1 = await api(env.base, "/v1/auth/register", {
      method: "POST",
      headers: { "X-Forwarded-Proto": "https" },
      body: {
        inviteCode: oneTime.code,
        username: "Alice_01",
        password: "MySecurePassword99",
        displayName: "Alice",
      },
    });
    assert.equal(reg1.status, 201);
    assert.equal(reg1.data.user.username, "alice_01");
    assert.equal(reg1.data.token, undefined, "web register should not return plaintext token in body");
    const setCookieHeader = reg1.headers.get("set-cookie") ?? "";
    assert.match(setCookieHeader, /pfeed_session=/);
    assert.match(setCookieHeader, /HttpOnly/i);
    assert.match(setCookieHeader, /SameSite=Lax/i);
    assert.match(setCookieHeader, /Path=\//i);
    assert.match(setCookieHeader, /Secure/i);
    const rawCookie = reg1.sessionCookie!;

    // Verify DB stores ONLY scrypt password_hash & SHA-256 credential_hash, never plaintext
    const userRow = env.db.sql
      .prepare("SELECT password_hash FROM users WHERE id = ?")
      .get(reg1.data.user.id) as { password_hash: string };
    assert.ok(userRow.password_hash.startsWith("scrypt$"));
    assert.ok(!userRow.password_hash.includes("MySecurePassword99"));

    const sessRow = env.db.sql
      .prepare("SELECT credential_hash FROM sessions WHERE user_id = ?")
      .get(reg1.data.user.id) as { credential_hash: string };
    assert.equal(sessRow.credential_hash, hashToken(rawCookie));
    assert.notEqual(sessRow.credential_hash, rawCookie);

    // Cookie authenticates /v1/auth/me
    const me = await api(env.base, "/v1/auth/me", { cookie: rawCookie });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.username, "alice_01");
    assert.equal(me.data.user.wechatBound, false);
    assert.equal(me.data.deviceType, "web");

    // Exhausted invite fails
    const reg2 = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: oneTime.code, username: "bob_01", password: "StrongPassword1" },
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
      body: { inviteCode: expiring.code, username: "charlie_1", password: "StrongPassword1" },
    });
    assert.equal(regExpired.status, 403);
    assert.equal(regExpired.data.code, "INVITE_EXPIRED");

    // Revoked invite fails
    const revokable = env.db.createInvite({ maxUses: 3 });
    assert.equal(env.db.revokeInvite(revokable.code), true);
    const regRevoked = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: revokable.code, username: "dave_01", password: "StrongPassword1" },
    });
    assert.equal(regRevoked.status, 403);
    assert.equal(regRevoked.data.code, "INVITE_REVOKED");

    // Invalid invite fails
    const regBad = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: "NO-SUCH-CODE", username: "eve_01", password: "StrongPassword1" },
    });
    assert.equal(regBad.status, 403);
    assert.equal(regBad.data.code, "INVITE_INVALID");

    // Short password & duplicate username (case-insensitive) fail
    const valid2 = env.db.createInvite({ maxUses: 2 });
    const shortPwd = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: valid2.code, username: "frank_1", password: "123" },
    });
    assert.equal(shortPwd.status, 400);
    assert.equal(shortPwd.data.code, "INVALID_PASSWORD");

    const dupUsername = await api(env.base, "/v1/auth/register", {
      method: "POST",
      body: { inviteCode: valid2.code, username: "ALICE_01", password: "StrongPassword1" },
    });
    assert.equal(dupUsername.status, 409);
    assert.equal(dupUsername.data.code, "USERNAME_TAKEN");

    // Login with wrong password fails, correct password succeeds, logout revokes session
    const badLogin = await api(env.base, "/v1/auth/login", {
      method: "POST",
      body: { username: "alice_01", password: "WrongPassword99" },
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await api(env.base, "/v1/auth/login", {
      method: "POST",
      body: { username: "ALICE_01", password: "MySecurePassword99" },
    });
    assert.equal(goodLogin.status, 200);
    assert.ok(goodLogin.sessionCookie);

    const logout = await api(env.base, "/v1/auth/logout", {
      method: "POST",
      cookie: goodLogin.sessionCookie!,
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);

    const afterLogout = await api(env.base, "/v1/auth/me", {
      cookie: goodLogin.sessionCookie!,
    });
    assert.equal(afterLogout.status, 401);

    // Managed shortcut provisioning & device disconnect (and reset revokes previous shortcut)
    const shc1 = await api(env.base, "/v1/devices/shortcut", {
      method: "POST",
      cookie: rawCookie,
      body: { deviceName: "iPhone 16" },
    });
    assert.equal(shc1.status, 201);
    const shc1Cred: string = shc1.data.credential;
    const shc1Id: string = shc1.data.device.id;

    const devList = await api(env.base, "/v1/devices", { cookie: rawCookie });
    assert.equal(devList.status, 200);
    assert.ok(devList.data.devices.some((d: { id: string }) => d.id === shc1Id));
    assert.ok(!JSON.stringify(devList.data).includes(shc1Cred));

    // Re-provisioning resets previous shortcut
    const shc2 = await api(env.base, "/v1/devices/shortcut", {
      method: "POST",
      cookie: rawCookie,
      body: { deviceName: "iPhone 16 Pro", reset: true },
    });
    assert.equal(shc2.status, 201);
    assert.equal(
      (await api(env.base, "/v1/auth/me", { token: shc1Cred })).status,
      401,
    );

    const delDev = await api(env.base, `/v1/devices/${shc2.data.device.id}`, {
      method: "DELETE",
      cookie: rawCookie,
    });
    assert.equal(delDev.status, 200);
    assert.equal(
      (await api(env.base, "/v1/auth/me", { token: shc2.data.credential })).status,
      401,
    );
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
        await api(env.base, `/v1/devices/${alice.shortcutDeviceId}`, {
          method: "DELETE",
          cookie: bob.clientCookie,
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


test("Lossless v1 SQLite migration backfills unique usernames and CLI set-password enables username/email login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-sync-migrate-"));
  const dbPath = join(dir, "legacy-v1.sqlite");
  const origLog = console.log;
  const outputs: string[] = [];
  console.log = (...args: unknown[]) => outputs.push(args.map(String).join(" "));

  try {
    // 1. Create a genuine v1 schema database with legacy users and an existing token
    const rawSql = new DatabaseSync(dbPath);
    rawSql.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        invite_code_used TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
      );
      CREATE TABLE api_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        scope TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      INSERT INTO schema_migrations VALUES (1, '2026-12-01T00:00:00.000Z');
      INSERT INTO users VALUES ('usr_rain1', 'raincai@rainpark.cn', 'Rain', NULL, 'admin', 'active', '2026-12-01T00:00:00.000Z');
      INSERT INTO users VALUES ('usr_rain2', 'raincai@other.org', 'Rain2', NULL, 'member', 'active', '2026-12-02T00:00:00.000Z');
    `);
    const legacyToken = "pfs_run_legacy_token_1234567890abcdef";
    rawSql
      .prepare(
        "INSERT INTO api_tokens VALUES ('tok_legacy', 'usr_rain1', ?, 'pfs_run_legacy', 'runner', 'old-mac', NULL, '2026-12-01T00:00:00.000Z', NULL)",
      )
      .run(hashToken(legacyToken));
    rawSql.close();

    // 2. Open with SyncDB -> triggers lossless v2 migration
    const db = new SyncDB({ path: dbPath });
    const server = createSyncServer({ db });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const u1 = db.findUserByIdOrHandle("raincai@rainpark.cn");
      const u2 = db.findUserByIdOrHandle("raincai@other.org");
      assert.ok(u1 && u2);
      assert.equal(u1.username, "raincai");
      assert.equal(u2.username, "raincai_1", "colliding legacy email prefix gets deduplicated suffix");

      // Legacy api_token continues to work seamlessly
      const legacyMe = await api(base, "/v1/auth/me", { token: legacyToken });
      assert.equal(legacyMe.status, 200);
      assert.equal(legacyMe.data.user.id, "usr_rain1");
      assert.equal(legacyMe.data.user.username, "raincai");

      // Before password is set, password login returns clear 401 PASSWORD_NOT_SET
      const unsetLogin = await api(base, "/v1/auth/login", {
        method: "POST",
        body: { username: "raincai@rainpark.cn", password: "NewPassword123!" },
      });
      assert.equal(unsetLogin.status, 401);
      assert.equal(unsetLogin.data.code, "PASSWORD_NOT_SET");

      // 3. Run CLI set-password for legacy user (never prints plaintext password)
      const rc = runCli([
        "set-password",
        "--db",
        dbPath,
        "--user",
        "raincai@rainpark.cn",
        "--username",
        "raincai",
        "--password",
        "NewPassword123!",
        "--json",
      ]);
      assert.equal(rc, 0);
      const cliOut = outputs.pop()!;
      assert.ok(!cliOut.includes("NewPassword123!"));
      const parsedOut = JSON.parse(cliOut);
      assert.equal(parsedOut.ok, true);
      assert.equal(parsedOut.user.username, "raincai");

      // Login works with BOTH username and legacy email handle
      const loginByUsername = await api(base, "/v1/auth/login", {
        method: "POST",
        body: { username: "raincai", password: "NewPassword123!" },
      });
      assert.equal(loginByUsername.status, 200);
      assert.ok(loginByUsername.sessionCookie);

      const loginByEmail = await api(base, "/v1/auth/login", {
        method: "POST",
        body: { username: "RAINCAI@RAINPARK.CN", password: "NewPassword123!" },
      });
      assert.equal(loginByEmail.status, 200);
      assert.equal(loginByEmail.data.user.id, "usr_rain1");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      db.close();
    }
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat OAuth2 handles unconfigured 503, CSRF state, replay protection, open-redirect guard, signup, returning login, and account binding", async () => {
  let fakeNow = Date.parse("2026-12-30T10:00:00.000Z");

  // 1. Unconfigured returns 503
  const unconfigured = await startTestServer({ now: () => fakeNow });
  try {
    const start503 = await api(unconfigured.base, "/v1/auth/wechat/start");
    assert.equal(start503.status, 503);
    assert.equal(start503.data.code, "WECHAT_NOT_CONFIGURED");
  } finally {
    await unconfigured.close();
  }

  // 2. Configured WeChat OAuth2 full flow with mocked fetcher
  let mockProfile = {
    openid: "wx_openid_001",
    unionid: "wx_unionid_001",
    nickname: "微信读者",
    headimgurl: "https://wx.qlogo.cn/avatar1.png",
  };
  const env = await startTestServer({
    now: () => fakeNow,
    publicOrigin: "https://rainpark.cn/pfeed-sync",
    corsOrigins: ["https://rainpark.cn"],
    wechat: {
      appId: "wx_test_appid",
      appSecret: "wx_test_secret",
      mode: "qrconnect",
    },
    wechatFetcher: async ({ code, appId }) => {
      assert.equal(appId, "wx_test_appid");
      assert.ok(code);
      return mockProfile;
    },
  });

  try {
    const providers = await api(env.base, "/v1/auth/providers", {
      headers: { Origin: "https://rainpark.cn" },
    });
    assert.equal(providers.status, 200);
    assert.equal(providers.data.wechat.enabled, true);
    assert.equal(providers.data.wechat.mode, "qrconnect");
    assert.equal(providers.headers.get("access-control-allow-origin"), "https://rainpark.cn");
    assert.equal(providers.headers.get("access-control-allow-credentials"), "true");

    // Start OAuth with untrusted external returnTo -> sanitized to /pfeed/
    const startEvil = await api(
      env.base,
      "/v1/auth/wechat/start?returnTo=https://evil.example/steal",
    );
    assert.equal(startEvil.status, 302);
    const authLocation = startEvil.headers.get("location")!;
    assert.ok(authLocation.startsWith("https://open.weixin.qq.com/connect/qrconnect?"));
    const authUrl = new URL(authLocation);
    const state1 = authUrl.searchParams.get("state")!;
    assert.ok(state1.length >= 16);
    assert.equal(
      authUrl.searchParams.get("redirect_uri"),
      "https://rainpark.cn/pfeed-sync/v1/auth/wechat/callback",
    );

    // Callback creates new user, sets HttpOnly cookie, redirects to safe /pfeed/
    const cb1 = await api(
      env.base,
      `/v1/auth/wechat/callback?code=wx_code_1&state=${encodeURIComponent(state1)}`,
    );
    assert.equal(cb1.status, 302);
    assert.equal(cb1.headers.get("location"), "/pfeed/");
    assert.ok(cb1.sessionCookie);

    const wxMe = await api(env.base, "/v1/auth/me", { cookie: cb1.sessionCookie! });
    assert.equal(wxMe.status, 200);
    assert.equal(wxMe.data.user.displayName, "微信读者");
    assert.equal(wxMe.data.user.avatarUrl, "https://wx.qlogo.cn/avatar1.png");
    assert.equal(wxMe.data.user.wechatBound, true);
    assert.ok(wxMe.data.user.username.startsWith("wx_"));
    const firstWxUserId: string = wxMe.data.user.id;

    // Replaying the exact same state MUST fail with 400 INVALID_OAUTH_STATE
    const replay = await api(
      env.base,
      `/v1/auth/wechat/callback?code=wx_code_1&state=${encodeURIComponent(state1)}`,
    );
    assert.equal(replay.status, 400);
    assert.equal(replay.data.code, "INVALID_OAUTH_STATE");

    // Expired state MUST fail
    const startExp = await api(env.base, "/v1/auth/wechat/start?returnTo=/pfeed/?tab=prefs");
    const stateExp = new URL(startExp.headers.get("location")!).searchParams.get("state")!;
    fakeNow += 6 * 60_000; // > 5 min TTL
    const cbExp = await api(
      env.base,
      `/v1/auth/wechat/callback?code=wx_code_2&state=${encodeURIComponent(stateExp)}`,
    );
    assert.equal(cbExp.status, 400);
    assert.equal(cbExp.data.code, "INVALID_OAUTH_STATE");

    // Returning WeChat user logs into the same account & preserves safe relative returnTo
    const start2 = await api(env.base, "/v1/auth/wechat/start?returnTo=/pfeed/?topic=manual");
    const state2 = new URL(start2.headers.get("location")!).searchParams.get("state")!;
    const cb2 = await api(
      env.base,
      `/v1/auth/wechat/callback?code=wx_code_3&state=${encodeURIComponent(state2)}`,
    );
    assert.equal(cb2.status, 302);
    assert.equal(cb2.headers.get("location"), "/pfeed/?topic=manual");
    const wxMe2 = await api(env.base, "/v1/auth/me", { cookie: cb2.sessionCookie! });
    assert.equal(wxMe2.data.user.id, firstWxUserId);

    // Existing logged-in password user binds a different WeChat identity
    const pwdUser = await registerUser(env.base, env.db, "binder_user");
    mockProfile = {
      openid: "wx_openid_bind_002",
      unionid: "wx_unionid_bind_002",
      nickname: "已绑定微信",
      headimgurl: "https://wx.qlogo.cn/avatar2.png",
    };
    const startBind = await api(env.base, "/v1/auth/wechat/start?returnTo=/pfeed/", {
      cookie: pwdUser.clientCookie,
    });
    const stateBind = new URL(startBind.headers.get("location")!).searchParams.get("state")!;
    const cbBind = await api(
      env.base,
      `/v1/auth/wechat/callback?code=wx_code_bind&state=${encodeURIComponent(stateBind)}`,
      { cookie: pwdUser.clientCookie },
    );
    assert.equal(cbBind.status, 302);
    const boundMe = await api(env.base, "/v1/auth/me", { cookie: cbBind.sessionCookie! });
    assert.equal(boundMe.data.user.id, pwdUser.userId);
    assert.equal(boundMe.data.user.wechatBound, true);
  } finally {
    await env.close();
  }
});

test("GET /v1/auth/providers exposes only official iCloud shortcut links", async () => {
  const configured = await startTestServer({
    iosShortcutUrl: "  https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef  ",
  });
  const invalid = await startTestServer({
    iosShortcutUrl: "https://www.icloud.com.example.org/shortcuts/fake",
  });
  const unset = await startTestServer({});

  try {
    const res1 = await api(configured.base, "/v1/auth/providers");
    assert.equal(res1.status, 200);
    assert.equal(
      res1.data.iosShortcutUrl,
      "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef",
    );

    const res2 = await api(invalid.base, "/v1/auth/providers");
    assert.equal(res2.status, 200);
    assert.equal(res2.data.iosShortcutUrl, null);

    const res3 = await api(unset.base, "/v1/auth/providers");
    assert.equal(res3.status, 200);
    assert.equal(res3.data.iosShortcutUrl, null);
  } finally {
    await configured.close();
    await invalid.close();
    await unset.close();
  }
});
