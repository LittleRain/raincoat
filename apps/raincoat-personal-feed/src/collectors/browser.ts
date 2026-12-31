import { randomUUID } from "node:crypto";
import { CollectorError, type JobSpec } from "../types.js";
import { parseJson, type Runtime } from "./runtime.js";
export interface CdpTransport {
    send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
    close(): void;
}
export const browserPrefix = "__PFEED_JSON__";
export function cdpUrl() {
    const url = new URL(process.env.PFEED_CDP_URL || "http://127.0.0.1:9222");
    if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password)
        throw new Error("PFEED_CDP_URL 仅允许本机回环 HTTP 地址");
    return url.href.replace(/\/$/, "");
}
export async function probeCdp(runtime: Runtime, timeout = 1500) {
    const configured_url = process.env.PFEED_CDP_URL || "http://127.0.0.1:9222";
    try {
        const response = await runtime.fetch(`${cdpUrl()}/json/version`, { signal: AbortSignal.timeout(timeout), redirect: "error" });
        if (!response.ok)
            throw new Error(`HTTP ${response.status}`);
        const version = await response.json() as any;
        return { configured_url, reachable: true, browser: version.Browser as string | undefined };
    }
    catch {
        return { configured_url, reachable: false };
    }
}
// This self-contained function is serialized unchanged into both browser engines.
export async function extractBrowserPage(input: {
    channel: string;
    config: Record<string, any>;
    waitMs?: number;
}) {
    const { channel, config: c } = input;
    const deadline = Date.now() + (input.waitMs ?? 12000);
    if (channel === "wechat") {
        if (location.hostname !== "mp.weixin.qq.com")
            return { status: "schema_broken", error: "公众号链接未打开微信文章页面" };
        const blocked = () => /环境异常|访问过于频繁|请完成.{0,8}验证|访问验证|安全验证/.test(document.title)
            || !!document.querySelector("#js_verify, #captcha, #js_captcha");
        while (!document.querySelector("#js_content") && !blocked() && Date.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 200));
        return { html: document.documentElement.outerHTML };
    }
    const visible = (selector: string) => [...document.querySelectorAll(selector)].some(n => {
        const style = getComputedStyle(n);
        return style.display !== "none" && style.visibility !== "hidden" && n.getClientRects().length > 0;
    });
    const auth = () => /\/login(?:[/?#]|$)/i.test(location.pathname) ||
        visible('.login-container, .login-modal, [class*="captcha"], [id*="captcha"], [class*="verify-slider"], [class*="qrcode"]') ||
        [...document.querySelectorAll('[role="dialog"], [class*="mask"], [class*="modal"], [class*="verify"]')].some(n => /登录\s*[\/／]?\s*注册|扫码登录|请先登录|验证码|人机验证|滑块|安全验证|captcha/i.test(n.textContent ?? "") &&
            getComputedStyle(n).display !== "none" && n.getClientRects().length > 0) ||
        /请完成安全验证|拖动滑块|访问验证|扫码登录|请先登录/.test(document.body?.innerText ?? "");
    const stateFeeds = () => {
        const s = (window as any).__INITIAL_STATE__?.search?.feeds;
        const v = s?.value ?? s?._value ?? s?._rawValue ?? s;
        return Array.isArray(v) ? v : Array.isArray(v?.items) ? v.items : [];
    };
    const selector = channel === "xiaoyuzhou" ? "#__NEXT_DATA__"
        : channel === "reddit" ? 'shreddit-post, a[href*="/comments/"]'
        : channel === "xiaohongshu" ? 'section.note-item, a[href*="/explore/"], a[href*="/search_result/"]' : String(c.itemSelector ?? "a[href]");
    while (!auth() && !document.querySelector(selector) && !stateFeeds().length && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 200));
    if (auth())
        return { status: "auth_expired", error: "需要登录或人工验证，请在浏览器中手动登录后重试" };
    if (/请求过于频繁|访问过于频繁/.test(document.body?.innerText ?? ""))
        return { status: "rate_limited", error: "上游限流，请稍后重试" };
    const rows: any[] = [];
    if (channel === "xiaoyuzhou") {
        const next = document.querySelector(selector)?.textContent;
        return next ? { next } : { status:"schema_broken",error:"未找到节目数据" };
    }
    if (channel === "reddit") {
        const seen = new Set<string>();
        for (const node of document.querySelectorAll(selector)) {
            const card = node.closest("shreddit-post,article,[data-testid=post-container]") ?? node;
            const link = card.querySelector('a[href*="/comments/"]') ?? node;
            const path = card.getAttribute("permalink") || link.getAttribute("href");
            const id = path?.match(/\/comments\/([a-z0-9]+)/i)?.[1];
            const title = card.getAttribute("post-title") || card.querySelector("h2,h3,[slot=title]")?.textContent?.trim() || link.textContent?.trim();
            if (!id || !title || seen.has(id)) continue;
            seen.add(id);
            rows.push({ canonical_url:new URL(path!,location.href).href,external_id:id,title,
                author:card.getAttribute("author") ?? card.querySelector('a[href*="/user/"]')?.textContent?.trim(),
                published_at:card.getAttribute("created-timestamp") ?? card.querySelector("time")?.getAttribute("datetime"),
                body_markdown:card.querySelector('[slot=text-body],p')?.textContent?.trim() || title });
        }
    }
    else if (channel === "xiaohongshu") {
        const byId = new Map<string, any>();
        for (const node of document.querySelectorAll(selector)) {
            const card = node.closest("section.note-item") ?? node;
            const links = [...card.querySelectorAll('a[href*="/explore/"], a[href*="/search_result/"]')];
            if (card.matches("a[href]"))
                links.push(card);
            const link = links.find(a => a.getAttribute("href")?.includes("xsec_token=")) ?? links[0];
            if (!link)
                continue;
            const url = new URL(link.getAttribute("href")!, location.href);
            const id = url.pathname.match(/\/(?:explore|search_result)\/([^/]+)/)?.[1];
            if (!id)
                continue;
            const title = card.querySelector(".title")?.textContent?.trim() || link.textContent?.trim() || card.textContent?.trim() || "";
            byId.set(id, { canonical_url: url.href, external_id: id, title, body_markdown: title,
                author: card.querySelector(".author .name, .username, .name")?.textContent?.trim(),
                media_urls: [...card.querySelectorAll("img")].map(i => i.getAttribute("src") || i.getAttribute("data-src")).filter(Boolean),
                engagement: { likes: card.querySelector(".like-wrapper .count, .like .count")?.textContent?.trim() } });
        }
        for (const row of stateFeeds()) {
            const note = row.noteCard ?? row.note_card ?? row;
            const id = String(row.id ?? row.note_id ?? note.noteId ?? note.note_id ?? note.id ?? "");
            if (!id)
                continue;
            const dom = byId.get(id);
            const url = new URL(dom?.canonical_url ?? row.url ?? row.link ?? `/explore/${id}`, location.href);
            const token = row.xsecToken ?? row.xsec_token ?? note.xsecToken ?? note.xsec_token;
            if (token && !url.searchParams.has("xsec_token"))
                url.searchParams.set("xsec_token", token);
            if (token && !url.searchParams.has("xsec_source"))
                url.searchParams.set("xsec_source", row.xsecSource ?? row.xsec_source ?? "pc_search");
            const title = note.displayTitle ?? note.display_title ?? note.title ?? dom?.title ?? "";
            byId.set(id, { ...dom, canonical_url: url.href, external_id: id, title, body_markdown: note.desc || dom?.body_markdown || title,
                author: note.user?.nickname ?? dom?.author, media_urls: dom?.media_urls?.length ? dom.media_urls : [note.cover?.urlDefault ?? note.cover?.url_default ?? note.cover?.url].filter(Boolean),
                engagement: note.interactInfo ?? note.interact_info ?? dom?.engagement ?? {} });
        }
        rows.push(...byId.values());
    }
    else {
        for (const n of document.querySelectorAll(selector)) {
            const link = c.linkSelector ? n.querySelector(c.linkSelector) : n.matches("a[href]") ? n : n.querySelector("a[href]");
            if (!link?.getAttribute("href"))
                continue;
            const title = (c.titleSelector ? n.querySelector(c.titleSelector)?.textContent : link.textContent)?.trim() ?? "";
            const date = c.dateSelector ? n.querySelector(c.dateSelector) : null;
            rows.push({ canonical_url: new URL(link.getAttribute("href")!, location.href).href, title, body_markdown: title,
                published_at: date?.getAttribute("datetime") ?? date?.textContent ?? null });
        }
    }
    return rows.length ? { items: rows.slice(0, Number(c.limit ?? 100)) } : { status: "schema_broken", error: "页面已加载但未匹配有效文章卡片，请检查页面结构或选择器" };
}
// tsx/esbuild may add a name helper to nested functions. Keep serialized page
// code self-contained in both development CLI and the compiled Node build.
export function browserExtractionSource() {
    return extractBrowserPage.toString().replace("{", "{ const __name = (fn) => fn;");
}
async function connectCdp(url: string): Promise<CdpTransport> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        const pending = new Map<number, {
            resolve: (v: any) => void;
            reject: (e: Error) => void;
            timer: ReturnType<typeof setTimeout>;
        }>();
        let seq = 0;
        const fail = () => { for (const p of pending.values()) {
            clearTimeout(p.timer);
            p.reject(new Error("CDP connection closed"));
        } pending.clear(); };
        const timer = setTimeout(() => { ws.close(); reject(new Error("CDP connection timeout")); }, 3000);
        ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP connection unavailable")); fail(); });
        ws.addEventListener("close", fail);
        ws.addEventListener("message", event => {
            const msg = JSON.parse(String(event.data));
            const p = pending.get(msg.id);
            if (!p)
                return;
            clearTimeout(p.timer);
            pending.delete(msg.id);
            msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        });
        ws.addEventListener("open", () => {
            clearTimeout(timer);
            resolve({ close: () => ws.close(), send(method, params = {}, sessionId) {
                    const id = ++seq;
                    return new Promise((resolve, reject) => {
                        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timeout`)); }, 20000);
                        pending.set(id, { resolve, reject, timer });
                        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
                    });
                } });
        });
    });
}
async function runCdp(runtime: Runtime, url: string, input: Parameters<typeof extractBrowserPage>[0]) {
    const response = await runtime.fetch(`${cdpUrl()}/json/version`, { signal: AbortSignal.timeout(3000), redirect: "error" });
    if (!response.ok)
        throw new Error(`CDP HTTP ${response.status}`);
    const version = await response.json() as any;
    const wsUrl = new URL(version.webSocketDebuggerUrl);
    if (!["ws:", "wss:"].includes(wsUrl.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(wsUrl.hostname))
        throw new Error("CDP WebSocket 必须位于本机回环地址");
    const transport = await (runtime.cdpTransport ?? connectCdp)(wsUrl.href);
    let targetId: string | undefined;
    let failed = false;
    try {
        ({ targetId } = await transport.send("Target.createTarget", { url: "about:blank" }));
        const { sessionId } = await transport.send("Target.attachToTarget", { targetId, flatten: true });
        await transport.send("Page.enable", {}, sessionId);
        const navigation = await transport.send("Page.navigate", { url }, sessionId);
        if (navigation.errorText)
            throw new Error(navigation.errorText);
        // Wait for the new document, rather than evaluating the old about:blank context.
        const deadline = Date.now() + 12000;
        while (true) {
            const ready = await transport.send("Runtime.evaluate", { expression: 'location.href !== "about:blank" && document.readyState !== "loading"', returnByValue: true }, sessionId);
            if (ready.result?.value === true)
                break;
            if (Date.now() > deadline)
                throw new Error("Navigation timeout");
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        const result = await transport.send("Runtime.evaluate", { expression: `(${browserExtractionSource()})(${JSON.stringify(input)})`, awaitPromise: true, returnByValue: true }, sessionId);
        if (result.exceptionDetails)
            throw new CollectorError("schema_broken", "浏览器页面提取失败");
        return checked(result.result?.value);
    }
    catch (error) {
        failed = true;
        throw error;
    }
    finally {
        try {
            if (targetId)
                await transport.send("Target.closeTarget", { targetId });
        }
        catch (cleanupError) {
            if (!failed)
                throw cleanupError;
        }
        finally {
            transport.close();
        }
    }
}
function checked(value: any) {
    if (["auth_expired", "rate_limited", "schema_broken", "upstream_error"].includes(value?.status))
        throw new CollectorError(value.status, value.error ?? "浏览器采集失败");
    return value;
}
export async function runBrowser(runtime: Runtime, job: Pick<JobSpec, "channel" | "config">): Promise<unknown> {
    return (await browserResult(runtime,job)).value;
}
export async function browserResult(runtime: Runtime, job: Pick<JobSpec, "channel" | "config">) {
    const c = job.config;
    if (process.env.PFEED_EGO_COMMAND?.trim())
        return { actualFetchMethod:"ego" as const, value:checked(parseJson(await runtime.command(process.env.PFEED_EGO_COMMAND, [JSON.stringify({ channel: job.channel, action: job.channel === "xiaohongshu" ? "search" : "list", ...c })]))) };
    const url = job.channel === "xiaohongshu" ? `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(String(c.query))}&source=web_search_result_notes` : String(c.url);
    return runNativeBrowser(runtime, url, { channel: job.channel, config: c });
}
export async function readWechatInBrowser(runtime: Runtime, url: string) {
    const {value:page} = await runNativeBrowser(runtime, url, { channel: "wechat", config: {}, waitMs: 4500 });
    if (typeof page?.html !== "string" || !page.html)
        throw new CollectorError("schema_broken", "本机浏览器未返回公众号页面");
    return page.html;
}
async function runNativeBrowser(runtime: Runtime, url: string, input: Parameters<typeof extractBrowserPage>[0]) {
    const engine = input.config.browserEngine ?? "auto";
    if (engine !== "cdp") {
        const script = `const task=await taskSpace(${JSON.stringify(`personal-feed-${randomUUID()}`)});try{const page=task.page("p1");await page.goto(${JSON.stringify(url)});const payload=await page.evaluate(${browserExtractionSource()},${JSON.stringify(input)});console.log(${JSON.stringify(browserPrefix)}+JSON.stringify(payload));}finally{await task.finish({keep:[]});}`;
        let output: string;
        let unavailableBackend = false;
        try {
            output = await runtime.command(process.env.PFEED_EGO_BIN || "ego-browser", ["nodejs", "-e", script], { includeStderr: true });
        }
        catch (error) {
            const message = String(error);
            const unavailable = (!(error instanceof CollectorError) || error.status === "upstream_error") && /ENOENT|未安装|not found|not[ _]running|EGO_BROWSER_NOT_RUNNING|未启动|ECONNREFUSED|daemon.*(?:unavailable|unreachable|not.*running)|守护进程|cannot connect|could not connect|failed to connect/i.test(message);
            if (engine !== "auto" || !unavailable)
                throw error;
            unavailableBackend = true;
            output = "";
        }
        if (!unavailableBackend) {
            const line = output.split(/\r?\n/).findLast(s => s.startsWith(browserPrefix));
            if (!line)
                throw new CollectorError("schema_broken", "ego-browser 未返回结构化采集标记");
            return { actualFetchMethod:"ego" as const, value:checked(parseJson(line.slice(browserPrefix.length))) };
        }
    }
    try {
        return { actualFetchMethod:"cdp" as const, value:checked(await runCdp(runtime, url, input)) };
    }
    catch (e) {
        if (e instanceof CollectorError)
            throw e;
        throw new CollectorError("upstream_error", `浏览器不可用：请安装并启动 ego-browser，或使用 --remote-debugging-port=9222 启动本地 Chrome。${String(e)}`);
    }
}
