import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import {
  FeedDB,
  buildIosShortcutInfo,
  buildIosShortcutPlist,
  createAppServer,
  discoverReachableAddresses,
  extractFirstHttpUrl,
  parseSyncServerOrigin,
  rawItem,
  type Runtime,
} from "../src/index.js";

import { buildSyncIosShortcutPlist } from "../src/shared/shortcut-plist.js";

const exec = promisify(execFile);

process.env.PFEED_LLM_API_KEY = "";
process.env.PFEED_ENABLE_BUCK = "false";
delete process.env.PFEED_WECHAT_COMMAND;
delete process.env.PFEED_EGO_COMMAND;

async function listen(server: Server, host = "127.0.0.1") {
  server.listen(0, host);
  await once(server, "listening");
  const addr = server.address() as { port: number };
  return {
    port: addr.port,
    base: `http://127.0.0.1:${addr.port}`,
  };
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((e) => (e ? reject(e) : resolve())),
  );
}

const mockInterfaces = () => ({
  lo0: [
    {
      address: "127.0.0.1",
      netmask: "255.0.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: true,
      cidr: "127.0.0.1/8",
    } as NetworkInterfaceInfo,
  ],
  en0: [
    {
      address: "192.168.1.25",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "aa:bb:cc:dd:ee:ff",
      internal: false,
      cidr: "192.168.1.25/24",
    } as NetworkInterfaceInfo,
  ],
  utun4: [
    {
      address: "100.100.158.23",
      netmask: "255.192.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "100.100.158.23/10",
    } as NetworkInterfaceInfo,
  ],
  awdl0: [
    {
      address: "169.254.10.20",
      netmask: "255.255.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "169.254.10.20/16",
    } as NetworkInterfaceInfo,
  ],
});

test("extractFirstHttpUrl handles social share copy, preserves params and skips invalid/non-HTTP URLs", () => {
  assert.equal(
    extractFirstHttpUrl(
      "推荐精读《Agent 实战》：https://mp.weixin.qq.com/s?__biz=MzA=&mid=100&idx=1&sn=abc&chksm=xyz123&scene=21，复制打开微信！",
    ),
    "https://mp.weixin.qq.com/s?__biz=MzA=&mid=100&idx=1&sn=abc&chksm=xyz123&scene=21",
  );
  assert.equal(
    extractFirstHttpUrl(
      "89 博主发了一篇笔记 😆 http://xhslink.com/a/AbCd123?xsec_token=AB12%3D%3D&xsec_source=app，复制本条信息，打开【小红书】查看！",
    ),
    "http://xhslink.com/a/AbCd123?xsec_token=AB12%3D%3D&xsec_source=app",
  );
  assert.equal(
    extractFirstHttpUrl(
      "先跳过 ftp://example.com/file 和 javascript:alert(1)，看 (https://example.com/wiki/Agent_(AI)?s=20&t=keep_me)! 再看 https://second.example.com/2",
    ),
    "https://example.com/wiki/Agent_(AI)?s=20&t=keep_me",
  );
  assert.equal(
    extractFirstHttpUrl("损坏链接 http://[invalid] 正常链接 https://ok.example.com/post?k=v。"),
    "https://ok.example.com/post?k=v",
  );
  assert.equal(extractFirstHttpUrl("javascript:alert(1)"), null);
  assert.equal(extractFirstHttpUrl("今天只有纯文本，没有链接"), null);
  assert.equal(extractFirstHttpUrl("ftp://files.example.com/doc.pdf"), null);
});

test("discoverReachableAddresses finds LAN and Tailscale and never treats localhost as phone address", () => {
  const result = discoverReachableAddresses({
    listenHost: "0.0.0.0",
    listenPort: 3739,
    requestOrigin: "http://localhost:3739",
    interfaces: mockInterfaces(),
  });
  assert.equal(result.loopbackOnly, false);
  assert.equal(result.warnings.length, 0);
  assert.deepEqual(
    result.addresses.map((a) => ({ origin: a.origin, kind: a.kind })),
    [
      { origin: "http://192.168.1.25:3739", kind: "lan" },
      { origin: "http://100.100.158.23:3739", kind: "tailscale" },
    ],
  );
  assert.equal(result.recommendedOrigin, "http://192.168.1.25:3739");

  const loopback = discoverReachableAddresses({
    listenHost: "127.0.0.1",
    listenPort: 3739,
    requestOrigin: "http://127.0.0.1:3739",
    interfaces: { lo0: mockInterfaces().lo0 },
  });
  assert.equal(loopback.loopbackOnly, true);
  assert.equal(loopback.addresses.length, 0);
  assert.equal(loopback.recommendedOrigin, null);
  assert.ok(loopback.warnings.some((w) => /回环/.test(w)));
  assert.ok(loopback.warnings.some((w) => /未检测到/.test(w)));
});

test("Simulated iOS Shortcut ingest covers share text, preserved params, duplicate unread recovery, errors, auth and Web quick lookup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-ios-"));
  const db = new FeedDB(join(dir, "feed.sqlite"));
  const upstreamHits: string[] = [];
  const invokedCommands: string[] = [];

  const sourceServer = createServer((req, res) => {
    upstreamHits.push(req.url ?? "/");
    if (req.url?.startsWith("/broken")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><head><title>空壳页</title></head><body></body></html>");
      return;
    }
    if (req.url?.startsWith("/error500")) {
      res.writeHead(500);
      res.end("upstream down");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><head><title>iOS 快捷指令实操指南</title></head><body><article><h1>iOS 快捷指令实操指南</h1><time datetime="2024-01-10T00:00:00Z">2024-01-10</time><p>${"详细讲解 Agent 工程实践步骤、实验数据与代码示例。".repeat(35)}</p></article></body></html>`,
    );
  });
  const source = await listen(sourceServer);

  const runtime: Runtime = {
    fetch: globalThis.fetch,
    command: async (file) => {
      invokedCommands.push(file);
      throw new Error("should not run agent or buck during shortcut ingest");
    },
  };

  const secret = "ios-shortcut-secret-token";
  const app = createAppServer({
    db,
    runtime,
    enableScheduler: false,
    accessToken: secret,
    networkInterfaces: mockInterfaces,
  });
  const { base } = await listen(app);

  try {
    // Seed an older manual item with a newer published_at to verify sort=recent puts newly ingested item first.
    db.insertItem(
      {
        ...rawItem({
          canonical_url: "https://example.com/newer-pub-date",
          title: "已有较新发布日期的文章",
          body_markdown: "正文内容",
        }),
        published_at: "2026-12-01T00:00:00.000Z",
      },
      {
        topic_id: "manual",
        channel: "web_list",
        fetch_mode: "api",
        source_label: "手动收录",
        is_manual_ingest: 1,
      },
      {
        score: 90,
        score_tier: "featured",
        score_reason: "高分",
        scoring_mode: "heuristic",
        scored_at: new Date().toISOString(),
        summary_one_liner: "已有文章",
        key_points_json: '["要点"]',
        human_anchor: "",
      },
    );
    // Backdate existing item's updated_at so the newly ingested item has a strictly newer updated_at.
    db.sql
      .prepare("UPDATE items SET updated_at='2026-12-01T00:00:00.000Z', created_at='2026-12-01T00:00:00.000Z'")
      .run();

    // 1. Auth token required on shortcut settings, template and ingest endpoints.
    assert.equal((await fetch(base + "/api/settings/ios-shortcut")).status, 401);
    assert.equal(
      (await fetch(base + "/api/settings/ios-shortcut/template")).status,
      401,
    );
    const unauthIngest = await fetch(base + "/api/ingest/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `${source.base}/article?token=abc` }),
    });
    assert.equal(unauthIngest.status, 401);
    assert.equal((await unauthIngest.json()).ok, false);

    // 2. Settings API exposes LAN & Tailscale addresses, never localhost or real token.
    const infoRes = await fetch(base + "/api/settings/ios-shortcut", {
      headers: { "X-PFeed-Token": secret },
    });
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.authRequired, true);
    assert.ok(!JSON.stringify(info).includes(secret));
    assert.ok(info.addresses.some((a: { kind: string }) => a.kind === "lan"));
    assert.ok(info.addresses.some((a: { kind: string }) => a.kind === "tailscale"));
    assert.ok(!info.addresses.some((a: { host: string }) => a.host === "127.0.0.1" || a.host === "localhost"));

    // 3. Template endpoint rejects localhost, generates valid plist without real token.
    assert.equal(
      (
        await fetch(
          base + "/api/settings/ios-shortcut/template?origin=http://localhost:3737",
          { headers: { "X-PFeed-Token": secret } },
        )
      ).status,
      400,
    );
    const tplRes = await fetch(
      base +
        "/api/settings/ios-shortcut/template?origin=http://100.100.158.23:3737",
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    assert.equal(tplRes.status, 200);
    assert.equal(tplRes.headers.get("content-type"), "application/x-apple-shortcut");
    assert.equal(tplRes.headers.get("content-disposition"),
      'attachment; filename="raincoat-feed-ingest.shortcut"');
    const plistText = await tplRes.text();
    assert.ok(plistText.includes("http://100.100.158.23:3737/api/ingest/url"));
    assert.ok(plistText.includes("ActionExtension"));
    assert.ok(plistText.includes("WFWorkflowNoInputBehaviorGetClipboard"));
    assert.ok(plistText.includes("X-PFeed-Token"));
    assert.ok(!plistText.includes(secret));
    if (process.platform === "darwin") {
      const plistFile = join(dir, "raincoat-feed-ingest.shortcut");
      writeFileSync(plistFile, plistText, "utf8");
      const { stdout } = await exec("/usr/bin/plutil", ["-lint", plistFile]);
      assert.match(stdout, /OK/);
    }

    // 4. First valid HTTP(S) URL extracted from social share text, preserving original params.
    const shareText = `89 分享一篇干货，跳过 ftp://bad.test/a，快来看！${source.base}/article?utm_source=ios_share&token=keep_123&scene=21，打开 App 查看！第二链接 ${source.base}/other`;
    const firstRes = await fetch(base + "/api/ingest/url", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-PFeed-Token": secret,
      },
      body: JSON.stringify({ url: shareText }),
    });
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.equal(first.ok, true);
    assert.equal(first.status, "ingested");
    assert.equal(first.duplicate, false);
    assert.match(first.message, /^已收录：《iOS 快捷指令实操指南》$/);
    assert.equal(
      first.extractedUrl,
      `${source.base}/article?utm_source=ios_share&token=keep_123&scene=21`,
    );
    assert.equal(
      upstreamHits[0],
      "/article?utm_source=ios_share&token=keep_123&scene=21",
    );
    assert.ok(first.item.canonical_url.includes("token=keep_123"));
    assert.ok(!first.item.canonical_url.includes("utm_source"));
    assert.ok(first.itemUrl.includes(`/?topic=manual&item=${first.item.id}`));
    assert.ok(first.manualUrl.endsWith("/?topic=manual"));
    assert.ok(!first.itemUrl.includes(secret));
    assert.ok(!first.manualUrl.includes(secret));

    // Web quick lookup: sort=recent puts just-ingested article at #1 even though another article has newer published_at.
    const recentFeedRes = await fetch(
      base + "/api/feed?manualOnly=1&unread=1&tier=all&sort=recent",
      { headers: { "X-PFeed-Token": secret } },
    );
    const recentFeed = await recentFeedRes.json();
    assert.equal(recentFeed[0].id, first.item.id);

    // 5. Mark read & dismissed, then re-import with different share text/tracking params via Bearer token -> duplicate restored to unread.
    db.setItemState(first.item.id, {
      is_read: true,
      is_dismissed: true,
      dismiss_reason: "偏题",
    });
    const hitsBeforeDup = upstreamHits.length;
    const dupRes = await fetch(base + "/api/ingest/url", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        text: `再次转发 (${source.base}/article?token=keep_123&scene=21&utm_campaign=repost)！`,
      }),
    });
    assert.equal(dupRes.status, 200);
    const dup = await dupRes.json();
    assert.equal(dup.ok, true);
    assert.equal(dup.status, "duplicate");
    assert.equal(dup.duplicate, true);
    assert.match(dup.message, /^重复链接，已恢复未读：《iOS 快捷指令实操指南》$/);
    assert.equal(dup.item.id, first.item.id);
    assert.equal(dup.item.is_read, 0);
    assert.equal(dup.item.is_dismissed, 0);
    assert.equal(upstreamHits.length, hitsBeforeDup, "duplicate should not re-fetch upstream");

    // 6. Error & Spec A fallback: no valid URL -> 400; unreadable / upstream 500 -> preserve raw_share_text + normalized card with needs_local_action.
    const countBeforeErrors = db.all("SELECT id FROM items").length;
    const noUrlRes = await fetch(base + "/api/ingest/url", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-PFeed-Token": secret,
      },
      body: JSON.stringify({ url: "纯文字没有链接 javascript:alert(1)" }),
    });
    assert.equal(noUrlRes.status, 400);
    const noUrl = await noUrlRes.json();
    assert.equal(noUrl.ok, false);
    assert.equal(noUrl.status, "error");
    assert.match(noUrl.error, /http 或 https/);
    assert.equal(db.all("SELECT id FROM items").length, countBeforeErrors);

    const brokenShareText = `分享空壳页 ${source.base}/broken?utm_source=ios_share 请稍后在电脑查看`;
    const brokenRes = await fetch(base + "/api/ingest/url", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-PFeed-Token": secret,
      },
      body: JSON.stringify({ url: brokenShareText }),
    });
    assert.equal(brokenRes.status, 200);
    const broken = await brokenRes.json();
    assert.equal(broken.ok, true);
    assert.equal(broken.status, "needs_local_action");
    assert.equal(broken.ingest_status, "needs_local_action");
    assert.equal(broken.failureCode, "schema_broken");
    assert.equal(broken.item.ingest_status, "needs_local_action");
    assert.equal(broken.item.raw_share_text, brokenShareText);
    assert.equal(broken.item.canonical_url, `${source.base}/broken`);

    const err500ShareText = `上游故障文章 ${source.base}/error500?utm_medium=share`;
    const err500Res = await fetch(base + "/api/ingest/url", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-PFeed-Token": secret,
      },
      body: JSON.stringify({ url: err500ShareText }),
    });
    assert.equal(err500Res.status, 200);
    const err500 = await err500Res.json();
    assert.equal(err500.ok, true);
    assert.equal(err500.status, "needs_local_action");
    assert.equal(err500.ingest_status, "needs_local_action");
    assert.equal(err500.failureCode, "upstream_error");
    assert.equal(err500.item.ingest_status, "needs_local_action");
    assert.equal(err500.item.raw_share_text, err500ShareText);
    assert.equal(err500.item.canonical_url, `${source.base}/error500`);
    assert.equal(db.all("SELECT id FROM items").length, countBeforeErrors + 2);

    // 7. Normal shortcut ingestion never invokes any Agent CLI or buck.
    assert.deepEqual(invokedCommands, []);
  } finally {
    await app.shutdown();
    await close(sourceServer);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Sync Server mode validates HTTPS origin, preserves subpath prefix, builds /v1/ingest { text, url } plist and preserves local fallback", async () => {
  assert.equal(
    parseSyncServerOrigin("https://sync.example.com"),
    "https://sync.example.com",
  );
  assert.equal(
    parseSyncServerOrigin("https://sync.example.com/"),
    "https://sync.example.com",
  );
  assert.equal(
    parseSyncServerOrigin("https://sync.example.com/v1/"),
    "https://sync.example.com",
  );
  assert.equal(
    parseSyncServerOrigin("https://rainpark.cn/pfeed-sync"),
    "https://rainpark.cn/pfeed-sync",
  );
  assert.equal(
    parseSyncServerOrigin("https://rainpark.cn/pfeed-sync/"),
    "https://rainpark.cn/pfeed-sync",
  );
  assert.equal(
    parseSyncServerOrigin("https://rainpark.cn/pfeed-sync///?ref=test#hash"),
    "https://rainpark.cn/pfeed-sync",
  );
  assert.equal(
    parseSyncServerOrigin("https://rainpark.cn/pfeed-sync/v1/"),
    "https://rainpark.cn/pfeed-sync",
  );
  assert.throws(() => parseSyncServerOrigin("http://sync.example.com"), /https/);
  assert.throws(() => parseSyncServerOrigin("https://localhost:3838"), /回环/);
  assert.throws(() => parseSyncServerOrigin("https://127.0.0.1:3838"), /回环/);

  // Info with syncServerUrl upgrades endpoint & payload while retaining LAN addresses as fallback
  const syncInfo = buildIosShortcutInfo({
    authRequired: false,
    listenHost: "0.0.0.0",
    listenPort: 3737,
    topics: [],
    interfaces: mockInterfaces(),
    syncServerUrl: "https://sync.example.com/",
  });
  assert.equal(syncInfo.mode, "sync");
  assert.equal(syncInfo.syncServerUrl, "https://sync.example.com");
  assert.equal(syncInfo.endpointPath, "/v1/ingest");
  assert.equal(syncInfo.authRequired, true);
  assert.equal(syncInfo.recommendedOrigin, "https://sync.example.com");
  assert.equal(syncInfo.addresses[0]?.kind, "sync");
  assert.equal(syncInfo.addresses[0]?.apiUrl, "https://sync.example.com/v1/ingest");
  assert.ok(syncInfo.addresses.some((a) => a.kind === "lan"));
  assert.ok(typeof syncInfo.payloadExample.text === "string");
  assert.ok(syncInfo.authHeaders[0]?.name === "Authorization" && syncInfo.authHeaders[0]?.recommended);

  // Subpath syncServerUrl (with and without trailing slash) preserves /pfeed-sync prefix and avoids //v1/ingest
  for (const inputUrl of [
    "https://rainpark.cn/pfeed-sync",
    "https://rainpark.cn/pfeed-sync/",
  ]) {
    const subpathInfo = buildIosShortcutInfo({
      authRequired: false,
      listenHost: "0.0.0.0",
      listenPort: 3737,
      topics: [],
      interfaces: mockInterfaces(),
      syncServerUrl: inputUrl,
    });
    assert.equal(subpathInfo.mode, "sync");
    assert.equal(subpathInfo.syncServerUrl, "https://rainpark.cn/pfeed-sync");
    assert.equal(subpathInfo.recommendedOrigin, "https://rainpark.cn/pfeed-sync");
    assert.equal(subpathInfo.addresses[0]?.origin, "https://rainpark.cn/pfeed-sync");
    assert.equal(
      subpathInfo.addresses[0]?.apiUrl,
      "https://rainpark.cn/pfeed-sync/v1/ingest",
    );
    assert.ok(!subpathInfo.addresses[0]?.apiUrl.includes("//v1/ingest"));

    const subpathPlist = buildIosShortcutPlist({
      authRequired: true,
      syncServerUrl: inputUrl,
    });
    assert.ok(subpathPlist.includes("<string>https://rainpark.cn/pfeed-sync/v1/ingest</string>"));
    assert.ok(!subpathPlist.includes("rainpark.cn/v1/ingest"));
    assert.ok(!subpathPlist.includes("//v1/ingest"));
  }

  // Sync plist points to POST /v1/ingest with Authorization Bearer + { text, url } JSON payload
  const plistWithoutToken = buildIosShortcutPlist({
    authRequired: true,
    syncServerUrl: "https://sync.example.com",
  });
  assert.ok(plistWithoutToken.includes("https://sync.example.com/v1/ingest"));
  assert.ok(plistWithoutToken.includes("<string>Authorization</string>"));
  assert.ok(plistWithoutToken.includes("<string>Bearer \uFFFC</string>"));
  assert.ok(plistWithoutToken.includes("<string>text</string>"));
  assert.ok(plistWithoutToken.includes("<string>url</string>"));
  assert.ok(plistWithoutToken.includes("<string>queueId</string>"));
  assert.ok(!plistWithoutToken.includes("/api/ingest/url"));

  // Optional shortcutToken pre-fills token text action when explicitly provided
  const plistWithToken = buildIosShortcutPlist({
    authRequired: true,
    syncServerUrl: "https://sync.example.com",
    shortcutToken: "pfs_shc_demo_token",
  });
  assert.ok(plistWithToken.includes("<string>pfs_shc_demo_token</string>"));

  if (process.platform === "darwin") {
    const dir = mkdtempSync(join(tmpdir(), "pfeed-sync-plist-"));
    try {
      const plistFile = join(dir, "raincoat-feed-sync-ingest.shortcut");
      const browserPlist = buildSyncIosShortcutPlist({
        syncServerUrl: "https://example.org/pfeed-sync",
        credential: "demo<&>",
      });
      for (const xml of [plistWithoutToken, browserPlist]) {
        writeFileSync(plistFile, xml, "utf8");
        const lint = await exec("/usr/bin/plutil", ["-lint", plistFile]);
        assert.match(lint.stdout, /OK/);
        const { stdout } = await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistFile]);
        const workflow = JSON.parse(stdout);
        assert.equal(typeof workflow.WFWorkflowMinimumClientVersion, "number");
        assert.ok(workflow.WFWorkflowTypes.includes("ActionExtension"));
        assert.ok(Array.isArray(workflow.WFWorkflowActions));
        assert.equal(workflow.WFWorkflowImportQuestions.length, xml === browserPlist ? 1 : 2);
        if (xml === browserPlist) {
          assert.equal(workflow.WFWorkflowActions[1].WFWorkflowActionParameters.WFTextActionText, "demo<&>");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
