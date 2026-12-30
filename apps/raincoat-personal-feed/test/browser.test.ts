import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { runBrowser, browserExtractionSource, browserPrefix, type CdpTransport } from "../src/collectors/browser.js";
import { createAdapters } from "../src/collectors/adapters.js";
import { validateJobSpec } from "../src/collectors/config-schema.js";
import { doctor } from "../src/cli.js";
import { CollectorError, type JobSpec } from "../src/types.js";
import type { Runtime } from "../src/collectors/runtime.js";
for (const k of ["PFEED_EGO_COMMAND", "PFEED_EGO_BIN", "PFEED_CDP_URL"])
    delete process.env[k];
const job = (engine = "auto", channel = "xiaohongshu"): JobSpec => ({ name: "browser", topic_id: "manual", channel: channel as JobSpec["channel"], fetch_mode: "browser", target_type: "topic_search", config: channel === "xiaohongshu" ? { query: "Agent", browserEngine: engine, limit: 2 } : { url: "https://e.test/", itemSelector: "article", browserEngine: engine } });
const payload = { items: [{ canonical_url: "https://www.xiaohongshu.com/explore/n1?xsec_token=secret&xsec_source=pc_search", external_id: "n1", title: "Agent", body_markdown: "Body" }] };
function mock(value: unknown = payload) {
    const calls: string[] = [];
    let closed = false;
    const transport: CdpTransport = { async send(method, params) {
            calls.push(method);
            if (method === "Target.createTarget")
                return { targetId: "temporary" };
            if (method === "Target.attachToTarget")
                return { sessionId: "session" };
            if (method === "Target.closeTarget")
                assert.equal(params?.targetId, "temporary");
            if (method === "Runtime.evaluate")
                return { result: { value: String(params?.expression).includes("extractBrowserPage") ? value : true } };
            return {};
        }, close() { closed = true; } };
    const runtime: Runtime = { fetch: async () => Response.json({ Browser: "Chrome/mock", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/mock" }), cdpTransport: async () => transport, command: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } };
    return { runtime, calls, closed: () => closed };
}
test("browserEngine whitelist and mode validation", () => {
    for (const ch of ["xiaohongshu", "web_list"]) {
        for (const e of ["auto", "ego", "cdp"])
            assert.deepEqual(validateJobSpec(job(e, ch)), []);
        assert.match(validateJobSpec(job("invalid", ch)).join(), /browserEngine/);
        assert.match(validateJobSpec({ ...job("auto", ch), fetch_mode: ch === "xiaohongshu" ? "skill" : "api" }).join(), /browserEngine/);
    }
});
test("native ego marker, shared extraction, cleanup and xsec token preservation", async () => {
    const m = mock();
    m.runtime.command = async (file, args) => {
        assert.equal(file, "ego-browser");
        assert.deepEqual(args.slice(0, 2), ["nodejs", "-e"]);
        assert.match(args[2], /task.finish\(\{keep:\[\]\}\)/);
        assert.ok(args[2].includes(browserExtractionSource()));
        return `diagnostics\n${browserPrefix}${JSON.stringify(payload)}\nfinished`;
    };
    const result = await createAdapters(m.runtime).xiaohongshu.scan(job() as any);
    assert.match(result.items[0].canonical_url, /xsec_token=secret/);
    assert.equal(result.items[0].external_id, "n1");
    assert.equal(m.calls.length, 0);
});
test("auto falls back only for unavailable ego; forced engines", async () => {
    for (const message of ["ENOENT", "daemon unreachable", "not running"]) {
        const m = mock();
        m.runtime.command = async () => { throw new Error(message); };
        assert.deepEqual(await runBrowser(m.runtime, job()), payload);
        assert.ok(m.calls.includes("Target.closeTarget"));
        assert.equal(m.closed(), true);
    }
    const m = mock();
    await assert.rejects(runBrowser(m.runtime, job("ego")), /ENOENT/);
    assert.equal(m.calls.length, 0);
    m.runtime.command = async () => { throw new Error("must not call ego"); };
    assert.deepEqual(await runBrowser(m.runtime, job("cdp")), payload);
});
test("classified errors never trigger fallback; CDP auth cleans up tab", async () => {
    for (const status of ["auth_expired", "rate_limited", "schema_broken"]) {
        const m = mock({ status, error: "请在浏览器手动登录或验证后重试" });
        m.runtime.command = async () => browserPrefix + JSON.stringify({ status, error: "manual login" });
        await assert.rejects(runBrowser(m.runtime, job()), (e: any) => e.status === status);
        assert.equal(m.calls.length, 0);
        await assert.rejects(runBrowser(m.runtime, job("cdp")), (e: any) => e.status === status);
        assert.ok(m.calls.includes("Target.closeTarget"));
        assert.equal(m.closed(), true);
    }
    const m = mock();
    m.runtime.command = async () => { throw new CollectorError("auth_expired", "login"); };
    await assert.rejects(runBrowser(m.runtime, job()), (e: any) => e.status === "auth_expired");
    assert.equal(m.calls.length, 0);
});
test("web_list browser uses ego and CDP chain", async () => {
    const m = mock();
    const a = createAdapters(m.runtime);
    const result = await a.web_list.scan(job("auto", "web_list") as any);
    assert.equal(result.items.length, 1);
    assert.ok(m.calls.includes("Target.closeTarget"));
    m.runtime.command = async () => browserPrefix + JSON.stringify(payload);
    assert.equal((await a.web_list.scan(job("ego", "web_list") as any)).items.length, 1);
});
async function page(html: string, config: Record<string, unknown> = { query: "Agent" }, channel = "xiaohongshu", state?: unknown) {
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    for (const n of document.querySelectorAll("*"))
        (n as any).getClientRects = () => [1];
    return vm.runInNewContext(`(${browserExtractionSource()})(${JSON.stringify({ channel, config, waitMs: 0 })})`, { document, window: { __INITIAL_STATE__: state }, location: { href: "https://www.xiaohongshu.com/search_result?keyword=Agent", pathname: "/search_result" }, URL, setTimeout, getComputedStyle: () => ({ display: "block", visibility: "visible" }) });
}
test("shared extractor detects login, QR and CAPTCHA before cards", async () => {
    for (const html of ['<div class="login-container">登录/注册</div>', '<div class="qrcode">二维码</div>', '<div role="dialog">人机验证 拖动滑块</div>', '<div class="captcha">验证码</div>']) {
        assert.equal((await page(html + '<section class="note-item"><a href="/explore/n1">Note</a></section>')).status, "auth_expired");
    }
    assert.equal((await page("<main>changed</main>")).status, "schema_broken");
});
test("shared extractor combines state and DOM preserving signed links; generic selectors", async () => {
    const result = await page('<section class="note-item"><a href="/explore/n1?xsec_token=dom&amp;xsec_source=pc_search"><span class="title">DOM title</span></a><img src="https://e.test/cover.jpg"></section>', {}, "xiaohongshu", { search: { feeds: { value: [{ id: "n1", noteCard: { displayTitle: "State title", desc: "Summary", user: { nickname: "Author" } } }] } } });
    assert.equal(result.items.length, 1);
    assert.match(result.items[0].canonical_url, /xsec_token=dom/);
    assert.equal(result.items[0].title, "State title");
    assert.equal(result.items[0].author, "Author");
    const web = await page('<article><a href="https://e.test/a">Article</a><time datetime="2026-12-01"></time></article>', { itemSelector: "article", dateSelector: "time" }, "web_list");
    assert.equal(web.items[0].published_at, "2026-12-01");
});
test("doctor reports CLI installation and local CDP without probing external URLs", async () => {
    const m = mock();
    m.runtime.command = async () => "v2.2.1";
    const d = await doctor(m.runtime);
    assert.equal(d.backends.ego_browser.installed, true);
    assert.equal(d.backends.cdp.reachable, true);
    process.env.PFEED_CDP_URL = "https://external.test";
    let fetched = false;
    m.runtime.fetch = async () => { fetched = true; throw new Error("no"); };
    try {
        assert.equal((await doctor(m.runtime)).backends.cdp.reachable, false);
        assert.equal(fetched, false);
    }
    finally {
        delete process.env.PFEED_CDP_URL;
    }
});
test("native fetch and WebSocket drive a local CDP service and close only their target", async () => {
    const { createServer } = await import("node:http");
    const { createHash } = await import("node:crypto");
    const methods: string[] = [];
    const server = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ Browser: "Mock Chrome", webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as any).port}/devtools/browser/mock` }));
    });
    server.on("upgrade", (req, socket) => {
        const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        let buffer = Buffer.alloc(0);
        socket.on("data", chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 2) {
                const opcode = buffer[0] & 15;
                let length = buffer[1] & 127, offset = 2;
                if (length === 126) {
                    if (buffer.length < 4)
                        return;
                    length = buffer.readUInt16BE(2);
                    offset = 4;
                }
                if (length === 127) {
                    if (buffer.length < 10)
                        return;
                    length = Number(buffer.readBigUInt64BE(2));
                    offset = 10;
                }
                const masked = (buffer[1] & 128) !== 0;
                const start = offset + (masked ? 4 : 0);
                if (buffer.length < start + length)
                    return;
                const data = Buffer.from(buffer.subarray(start, start + length));
                if (masked)
                    for (let i = 0; i < length; i++)
                        data[i] ^= buffer[offset + i % 4];
                buffer = buffer.subarray(start + length);
                if (opcode === 8) {
                    socket.end(Buffer.from([0x88, 0]));
                    return;
                }
                if (opcode !== 1)
                    continue;
                const message = JSON.parse(data.toString());
                methods.push(message.method);
                let result: any = {};
                if (message.method === "Target.createTarget")
                    result = { targetId: "created-by-feed" };
                if (message.method === "Target.attachToTarget")
                    result = { sessionId: "feed-session" };
                if (message.method.startsWith("Page.") || message.method === "Runtime.evaluate")
                    assert.equal(message.sessionId, "feed-session");
                if (message.method === "Runtime.evaluate")
                    result = { result: { value: message.params.awaitPromise ? payload : true } };
                if (message.method === "Target.closeTarget")
                    assert.equal(message.params.targetId, "created-by-feed");
                const body = Buffer.from(JSON.stringify({ id: message.id, result }));
                const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
                socket.write(Buffer.concat([header, body]));
            }
        });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    process.env.PFEED_CDP_URL = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
        assert.deepEqual(await runBrowser({ fetch, command: async () => { throw new Error("EGO_BROWSER_NOT_RUNNING"); } }, job()), payload);
        assert.equal(methods.at(-1), "Target.closeTarget");
    }
    finally {
        delete process.env.PFEED_CDP_URL;
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
test("CDP extraction exceptions still close target; ego schema errors do not fall back", async () => {
    const m = mock();
    const factory = m.runtime.cdpTransport!;
    m.runtime.cdpTransport = async (url) => {
        const transport = await factory(url);
        const send = transport.send.bind(transport);
        transport.send = async (method, params, sessionId) => {
            if (method === "Runtime.evaluate" && params?.awaitPromise)
                throw new Error("evaluation failed");
            return send(method, params, sessionId);
        };
        return transport;
    };
    await assert.rejects(runBrowser(m.runtime, job("cdp")), /evaluation failed/);
    assert.ok(m.calls.includes("Target.closeTarget"));
    assert.equal(m.closed(), true);
    for (const output of ["", "missing marker", browserPrefix + "invalid JSON"]) {
        const n = mock();
        n.runtime.command = async () => output;
        await assert.rejects(runBrowser(n.runtime, job()), (e: any) => e.status === "schema_broken");
        assert.equal(n.calls.length, 0);
    }
});

test("native ego reads structured output when the CLI writes it to stderr", async () => {
    const { defaultRuntime } = await import("../src/collectors/runtime.js");
    const { readWechatInBrowser } = await import("../src/collectors/browser.js");
    const html = '<html><body><div id="js_content">公众号正文</div></body></html>';
    const runtime: Runtime = {
        ...defaultRuntime,
        command: (_file, _args, options) => defaultRuntime.command(process.execPath, [
            "-e", "process.stderr.write(process.argv[1])", "__PFEED_JSON__" + JSON.stringify({ html }),
        ], options),
    };
    assert.equal(await readWechatInBrowser(runtime, "https://mp.weixin.qq.com/s/fixture"), html);
});

test("小宇宙 page and browser share metadata, Reddit renders without anonymous JSON", async () => {
    const {FeedDB,FeedEngine,previewJob}=await import("../src/index.js");
    const db=new FeedDB(":memory:");
    try {
      const next=JSON.stringify({props:{pageProps:{podcast:{title:"节目",episodes:[{eid:"abc",title:"访谈",duration:120,pubDate:new Date().toISOString(),shownotes:"<p>摘要</p>"}]}}}});
      const html='<script id="__NEXT_DATA__" type="application/json">'+next+'</script>';
      const m=mock(await page(html,{},"xiaoyuzhou"));
      const spec:JobSpec={...job(),channel:"xiaoyuzhou",config:{podcastId:"show"}};
      const engine=new FeedEngine(db,m.runtime);
      const cdp=await engine.dryRunJob(spec);
      assert.equal(cdp.actualFetchMethod,"cdp");
      assert.equal(cdp.samples[0].canonical_url,"https://www.xiaoyuzhoufm.com/episode/abc");
      assert.equal(cdp.samples[0].engagement.duration,120);
      assert.equal(cdp.samples[0].body_markdown,"摘要");
      const calls:string[]=[];
      m.runtime.fetch=async url=>{calls.push(String(url));return new Response(html)};
      const api=await engine.dryRunJob({...spec,fetch_mode:"api"});
      assert.deepEqual(api.samples,cdp.samples);
      assert.deepEqual(calls,["https://www.xiaoyuzhoufm.com/podcast/show"]);
      assert.ok(validateJobSpec({...spec,config:{podcastUrl:"https://www.xiaoyuzhoufm.com/"}}).length);
      const posts=await page('<shreddit-post post-title="News" author="bob" permalink="https://www.reddit.com/r/news/comments/xyz/title/"><p>story</p></shreddit-post>',{},"reddit");
      m.runtime.command=async (_,args)=>{assert.match(args[2],/reddit.com\/r\/news\/hot\//);return browserPrefix+JSON.stringify(posts)};
      const reddit:JobSpec={...job(),channel:"reddit",config:{subreddit:"news",browserEngine:"auto"}};
      const preview=await previewJob(engine,reddit,0);
      assert.equal(preview.fetchMethod,"ego");
      assert.equal(preview.samples[0].author,"bob");
      assert.equal(preview.samples[0].summary,"story");
      assert.equal(calls.length,1);
    }finally{db.close()}
});
