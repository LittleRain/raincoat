import { randomUUID } from "node:crypto";
import {
  browserPrefix,
  cdpUrl,
  probeCdp,
  type CdpTransport,
} from "../../collectors/browser.js";
import { isoDate, rawItem } from "../../collectors/normalize.js";
import { parseJson, type Runtime } from "../../collectors/runtime.js";
import { CollectorError, type MediaMeta, type MediaType } from "../../types.js";
import {
  detectSourceLang,
  loadSkillManifest,
  parseDurationSeconds,
  type ChannelSkill,
  type SkillContext,
  type SkillHealth,
  type SkillIngestResult,
} from "../contract.js";
import { scanXhsFeed } from "./scan.js";

const XHS_NOTE_PATH =
  /^\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([a-zA-Z0-9]{16,32})(?:\/|$)/;

export const xhsManifest = loadSkillManifest(import.meta.url, "xhs");

function unwrapRef<T = any>(value: any): T {
  let current = value;
  for (let i = 0; i < 4 && current && typeof current === "object"; i++) {
    if ("_rawValue" in current) current = current._rawValue;
    else if ("_value" in current) current = current._value;
    else if ("value" in current && Object.keys(current).length <= 3)
      current = current.value;
    else break;
  }
  return current as T;
}

export function extractXhsNoteId(input: string): string | null {
  try {
    const u = new URL(input);
    const host = u.hostname.toLowerCase();
    if (
      host !== "xiaohongshu.com" &&
      !host.endsWith(".xiaohongshu.com")
    )
      return null;
    const match = u.pathname.match(XHS_NOTE_PATH);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function matchXhsUrl(input: string): boolean {
  try {
    const u = new URL(input);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (host === "xhslink.com" || host === "www.xhslink.com") {
      return u.pathname.length > 1;
    }
    if (host === "xiaohongshu.com" || host.endsWith(".xiaohongshu.com")) {
      return XHS_NOTE_PATH.test(u.pathname);
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizeXhsUrl(input: string): string {
  const u = new URL(input);
  const noteId = extractXhsNoteId(u.href);
  if (noteId) {
    return `https://www.xiaohongshu.com/explore/${noteId}`;
  }
  u.username = "";
  u.password = "";
  u.hash = "";
  for (const key of [...u.searchParams.keys()]) {
    if (
      /^(xsec_token|xsec_source|xhsshare|appuid|apptime|share_id|utm_|spm|ref$|from$)/i.test(
        key,
      )
    ) {
      u.searchParams.delete(key);
    }
  }
  u.searchParams.sort();
  return u.toString();
}

export function extractXhsLocalMeta(input: string): Record<string, unknown> {
  try {
    const u = new URL(input);
    const local: Record<string, unknown> = {};
    const token = u.searchParams.get("xsec_token");
    const source = u.searchParams.get("xsec_source");
    if (token) local.xsec_token = token;
    if (source) local.xsec_source = source;
    return local;
  } catch {
    return {};
  }
}

async function resolveShortXhsUrl(
  url: string,
  runtime: Runtime,
  signal?: AbortSignal,
): Promise<string> {
  const parsed = new URL(url);
  if (!/^(?:www\.)?xhslink\.com$/i.test(parsed.hostname)) return url;
  try {
    const res = await runtime.fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: signal ?? AbortSignal.timeout(10000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
    });
    const location = res.headers.get("location");
    if (location) {
      return new URL(location, url).href;
    }
    if (res.url && res.url !== url) {
      return res.url;
    }
  } catch {
    // Fall back to letting the local browser resolve the short link directly.
  }
  return url;
}

function collectStreamUrls(stream: Record<string, any> | undefined): {
  videoStreamUrls: string[];
  audioUrl?: string;
} {
  const videoStreamUrls: string[] = [];
  let audioUrl: string | undefined;
  if (!stream || typeof stream !== "object") return { videoStreamUrls };

  const pushUrl = (u: unknown) => {
    if (typeof u === "string" && /^https?:\/\//i.test(u.trim())) {
      const cleaned = u.trim();
      if (!videoStreamUrls.includes(cleaned)) videoStreamUrls.push(cleaned);
    }
  };

  for (const codec of ["h264", "h265", "av1", "mp4"]) {
    const list = stream[codec];
    if (Array.isArray(list)) {
      for (const entry of list) {
        pushUrl(entry?.masterUrl ?? entry?.master_url ?? entry?.url);
        if (Array.isArray(entry?.backupUrls ?? entry?.backup_urls)) {
          for (const backup of entry.backupUrls ?? entry.backup_urls)
            pushUrl(backup);
        }
      }
    }
  }
  if (Array.isArray(stream.audio)) {
    for (const entry of stream.audio) {
      const candidate = entry?.masterUrl ?? entry?.master_url ?? entry?.url;
      if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) {
        audioUrl = candidate;
        break;
      }
    }
  }
  return { videoStreamUrls, audioUrl };
}

export function parseXhsNotePayload(
  rawPayload: unknown,
  sourceUrl: string,
): SkillIngestResult {
  const payload = (rawPayload ?? {}) as Record<string, any>;
  if (
    ["auth_expired", "rate_limited", "schema_broken", "upstream_error"].includes(
      String(payload.status),
    )
  ) {
    throw new CollectorError(
      payload.status,
      String(payload.error ?? "小红书页面采集失败"),
    );
  }

  const pageUrl =
    typeof payload.url === "string" && /^https?:\/\//i.test(payload.url)
      ? payload.url
      : sourceUrl;
  const localMeta: Record<string, unknown> = {
    ...extractXhsLocalMeta(sourceUrl),
    ...extractXhsLocalMeta(pageUrl),
  };

  // Accept either full __INITIAL_STATE__, { state, dom }, { note, dom }, or raw note object.
  const state = unwrapRef<Record<string, any>>(payload.state ?? payload);
  const noteState = unwrapRef<Record<string, any>>(state?.note);
  const detailMap = unwrapRef<Record<string, any>>(
    noteState?.noteDetailMap ?? payload.noteDetailMap,
  );
  const urlNoteId = extractXhsNoteId(pageUrl) ?? extractXhsNoteId(sourceUrl);

  let note: Record<string, any> | undefined;
  if (payload.note && !payload.note.noteDetailMap) {
    note = unwrapRef<Record<string, any>>(payload.note);
  } else if (detailMap && typeof detailMap === "object") {
    const entry =
      (urlNoteId ? detailMap[urlNoteId] : undefined) ??
      Object.values(detailMap)[0];
    note = unwrapRef<Record<string, any>>(entry?.note ?? entry);
  } else if (payload.noteId || payload.title || payload.desc || payload.imageList) {
    note = payload;
  }

  const dom = (payload.dom ?? {}) as Record<string, any>;
  const noteId = String(
    note?.noteId ?? note?.note_id ?? note?.id ?? urlNoteId ?? "",
  ).trim();
  const canonicalUrl = noteId
    ? `https://www.xiaohongshu.com/explore/${noteId}`
    : normalizeXhsUrl(pageUrl);

  const rawTitle = String(
    note?.title ?? note?.displayTitle ?? dom.title ?? "",
  ).trim();
  const desc = String(note?.desc ?? dom.desc ?? "").trim();
  const title =
    rawTitle ||
    desc
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
      ?.slice(0, 80) ||
    "";

  const author =
    String(
      note?.user?.nickname ??
        note?.user?.name ??
        note?.author?.nickname ??
        dom.author ??
        "",
    ).trim() || null;

  const tags: string[] = [];
  if (Array.isArray(note?.tagList)) {
    for (const tag of note.tagList) {
      const name = String(tag?.name ?? tag ?? "").trim();
      if (name && !tags.includes(name)) tags.push(name);
    }
  } else if (Array.isArray(dom.tags)) {
    for (const tag of dom.tags) {
      const name = String(tag ?? "").replace(/^#/, "").trim();
      if (name && !tags.includes(name)) tags.push(name);
    }
  }

  const imageUrls: string[] = [];
  const pushImg = (u: unknown) => {
    if (typeof u === "string" && /^https?:\/\//i.test(u.trim())) {
      const cleaned = u.trim();
      if (!imageUrls.includes(cleaned)) imageUrls.push(cleaned);
    }
  };
  if (Array.isArray(note?.imageList)) {
    for (const img of note.imageList) {
      pushImg(
        img?.urlDefault ??
          img?.url_default ??
          img?.infoList?.find((i: any) => i?.imageScene === "WB_DFT")?.url ??
          img?.infoList?.[0]?.url ??
          img?.urlPre ??
          img?.url,
      );
    }
  }
  if (Array.isArray(dom.images)) {
    for (const img of dom.images) pushImg(img);
  }
  const coverUrl =
    imageUrls[0] ??
    (typeof note?.cover?.urlDefault === "string"
      ? note.cover.urlDefault
      : undefined);

  const isVideo =
    note?.type === "video" ||
    Boolean(note?.video) ||
    Boolean(dom.videoUrl);
  const mediaType: MediaType = isVideo ? "video" : "article";

  const streamInfo = collectStreamUrls(note?.video?.media?.stream);
  if (
    typeof dom.videoUrl === "string" &&
    /^https?:\/\//i.test(dom.videoUrl) &&
    !streamInfo.videoStreamUrls.includes(dom.videoUrl)
  ) {
    streamInfo.videoStreamUrls.push(dom.videoUrl);
  }
  const originVideoKey = note?.video?.consumer?.originVideoKey;
  if (
    !streamInfo.videoStreamUrls.length &&
    typeof originVideoKey === "string" &&
    originVideoKey.trim()
  ) {
    streamInfo.videoStreamUrls.push(
      `https://sns-video-bd.xhscdn.com/${originVideoKey.replace(/^\/+/, "")}`,
    );
  }

  const durationSeconds = parseDurationSeconds(
    note?.video?.media?.video?.duration ??
      note?.video?.capa?.duration ??
      note?.video?.duration,
  );

  if (!title && !desc && !imageUrls.length && !streamInfo.videoStreamUrls.length) {
    throw new CollectorError(
      "schema_broken",
      "未能从小红书页面提取到有效笔记内容",
    );
  }

  const sections: string[] = [];
  if (desc) sections.push(desc);
  if (tags.length) sections.push(tags.map((t) => `#${t}`).join(" "));
  if (imageUrls.length) {
    sections.push(imageUrls.map((u, idx) => `![图片 ${idx + 1}](${u})`).join("\n\n"));
  }
  const bodyMarkdown = sections.join("\n\n").trim() || title;

  const mediaMeta: MediaMeta = {
    noteType: isVideo ? "video" : "normal",
    ...(coverUrl ? { coverUrl } : {}),
    ...(tags.length ? { tags } : {}),
  };
  if (isVideo) {
    mediaMeta.videoUrl = streamInfo.videoStreamUrls[0];
    mediaMeta.videoStreamUrls = streamInfo.videoStreamUrls;
    if (streamInfo.audioUrl) mediaMeta.audioUrl = streamInfo.audioUrl;
    mediaMeta.hasAudioTrack = true;
    mediaMeta.needsTranscription = true;
    if (durationSeconds !== undefined) mediaMeta.durationSeconds = durationSeconds;
  }

  const interact = note?.interactInfo ?? note?.interact_info ?? dom.engagement ?? {};
  const sourceLang = detectSourceLang(`${title}\n${desc}`);

  const item = rawItem({
    canonical_url: canonicalUrl,
    external_id: noteId || null,
    title: title || canonicalUrl,
    author,
    published_at: isoDate(note?.time ?? note?.lastUpdateTime ?? dom.publishedAt),
    body_markdown: bodyMarkdown,
    summary_one_liner: desc.slice(0, 140),
    media_urls: imageUrls,
    engagement:
      interact && typeof interact === "object" && !Array.isArray(interact)
        ? interact
        : {},
    source_lang: sourceLang,
    media_type: mediaType,
    media_meta: mediaMeta,
    local_meta: localMeta,
  });

  return {
    skillId: "xhs",
    channel: "xiaohongshu",
    fetchMode: "browser",
    item,
    mediaType,
    mediaMeta,
    localMeta,
  };
}

// Self-contained browser page extractor for XHS note detail pages.
export async function extractXhsNotePage(input: { waitMs?: number } = {}) {
  const deadline = Date.now() + (input.waitMs ?? 12000);
  const visible = (selector: string) =>
    [...document.querySelectorAll(selector)].some((n) => {
      const style = getComputedStyle(n);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        n.getClientRects().length > 0
      );
    });
  const auth = () =>
    /\/login(?:[/?#]|$)/i.test(location.pathname) ||
    visible(
      '.login-container, .login-modal, [class*="captcha"], [id*="captcha"], [class*="verify-slider"], [class*="qrcode"]',
    ) ||
    [
      ...document.querySelectorAll(
        '[role="dialog"], [class*="mask"], [class*="modal"], [class*="verify"]',
      ),
    ].some(
      (n) =>
        /登录\s*[\/／]?\s*注册|扫码登录|请先登录|验证码|人机验证|滑块|安全验证|captcha/i.test(
          n.textContent ?? "",
        ) &&
        getComputedStyle(n).display !== "none" &&
        n.getClientRects().length > 0,
    ) ||
    /请完成安全验证|拖动滑块|访问验证|扫码登录|请先登录/.test(
      document.body?.innerText ?? "",
    );

  const readStateNote = () => {
    const state = (window as any).__INITIAL_STATE__;
    const noteObj = state?.note;
    const rawMap =
      noteObj?.noteDetailMap?._rawValue ??
      noteObj?.noteDetailMap?._value ??
      noteObj?.noteDetailMap?.value ??
      noteObj?.noteDetailMap;
    if (!rawMap || typeof rawMap !== "object") return null;
    const keys = Object.keys(rawMap);
    if (!keys.length) return null;
    const pathId = location.pathname.match(
      /\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([a-zA-Z0-9]{16,32})/,
    )?.[1];
    const entry = (pathId && rawMap[pathId]) || rawMap[keys[0]];
    const note = entry?.note ?? entry;
    return note && (note.title || note.desc || note.imageList || note.video)
      ? note
      : null;
  };

  while (
    !auth() &&
    !readStateNote() &&
    !document.querySelector("#detail-title, #detail-desc, .note-content") &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  if (auth()) {
    return {
      status: "auth_expired",
      error: "小红书需要登录或安全验证，请在浏览器中登录后重试",
    };
  }
  if (/请求过于频繁|访问过于频繁/.test(document.body?.innerText ?? "")) {
    return { status: "rate_limited", error: "小红书限流，请稍后重试" };
  }
  const note = readStateNote();
  const dom = {
    title:
      document.querySelector("#detail-title, .note-content .title")?.textContent?.trim() ??
      "",
    desc:
      document.querySelector("#detail-desc, .note-content .desc")?.textContent?.trim() ??
      "",
    author:
      document.querySelector(".author-wrapper .username, .author .name")?.textContent?.trim() ??
      "",
    tags: [...document.querySelectorAll('a.tag, #detail-desc a[href*="/search_result"]')]
      .map((n) => n.textContent?.trim() ?? "")
      .filter(Boolean),
    images: [
      ...document.querySelectorAll(
        ".swiper-slide img, .note-slider-img, .media-container img",
      ),
    ]
      .map((img) => img.getAttribute("src") || img.getAttribute("data-src") || "")
      .filter((s) => /^https?:\/\//i.test(s)),
    videoUrl:
      document.querySelector("video source")?.getAttribute("src") ||
      document.querySelector("video")?.getAttribute("src") ||
      "",
  };
  if (!note && !dom.title && !dom.desc && !dom.images.length && !dom.videoUrl) {
    return {
      status: "schema_broken",
      error: "未能在小红书页面提取到笔记正文或媒体",
    };
  }
  return { url: location.href, note, dom };
}

function xhsNoteExtractionSource(): string {
  return extractXhsNotePage
    .toString()
    .replace("{", "{ const __name = (fn) => fn;");
}

async function connectCdp(url: string): Promise<CdpTransport> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map<
      number,
      {
        resolve: (v: any) => void;
        reject: (e: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let seq = 0;
    const fail = () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP connection closed"));
      }
      pending.clear();
    };
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("CDP connection timeout"));
    }, 3000);
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("CDP connection unavailable"));
      fail();
    });
    ws.addEventListener("close", fail);
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      const p = pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    });
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve({
        close: () => ws.close(),
        send(method, params = {}, sessionId) {
          const id = ++seq;
          return new Promise((res, rej) => {
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} timeout`));
            }, 20000);
            pending.set(id, { resolve: res, reject: rej, timer: t });
            ws.send(
              JSON.stringify({
                id,
                method,
                params,
                ...(sessionId ? { sessionId } : {}),
              }),
            );
          });
        },
      });
    });
  });
}

async function readXhsNoteViaCdp(runtime: Runtime, url: string) {
  const response = await runtime.fetch(`${cdpUrl()}/json/version`, {
    signal: AbortSignal.timeout(3000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`CDP HTTP ${response.status}`);
  const version = (await response.json()) as any;
  const wsUrl = new URL(version.webSocketDebuggerUrl);
  if (
    !["ws:", "wss:"].includes(wsUrl.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(wsUrl.hostname)
  ) {
    throw new Error("CDP WebSocket 必须位于本机回环地址");
  }
  const transport = await (runtime.cdpTransport ?? connectCdp)(wsUrl.href);
  let targetId: string | undefined;
  let failed = false;
  try {
    ({ targetId } = await transport.send("Target.createTarget", {
      url: "about:blank",
    }));
    const { sessionId } = await transport.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    await transport.send("Page.enable", {}, sessionId);
    const navigation = await transport.send("Page.navigate", { url }, sessionId);
    if (navigation.errorText) throw new Error(navigation.errorText);
    const deadline = Date.now() + 12000;
    while (true) {
      const ready = await transport.send(
        "Runtime.evaluate",
        {
          expression:
            'location.href !== "about:blank" && document.readyState !== "loading"',
          returnByValue: true,
        },
        sessionId,
      );
      if (ready.result?.value === true) break;
      if (Date.now() > deadline) throw new Error("Navigation timeout");
      await new Promise((r) => setTimeout(r, 100));
    }
    const result = await transport.send(
      "Runtime.evaluate",
      {
        expression: `(${xhsNoteExtractionSource()})(${JSON.stringify({ waitMs: 12000 })})`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new CollectorError("schema_broken", "小红书页面提取失败");
    }
    return result.result?.value;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (targetId) await transport.send("Target.closeTarget", { targetId });
    } catch (cleanupError) {
      if (!failed) throw cleanupError;
    } finally {
      transport.close();
    }
  }
}

async function readXhsNoteInBrowser(
  runtime: Runtime,
  url: string,
  engine: "auto" | "ego" | "cdp" = "auto",
): Promise<{ actualFetchMethod: "ego" | "cdp"; value: unknown }> {
  if (process.env.PFEED_EGO_COMMAND?.trim()) {
    const out = await runtime.command(process.env.PFEED_EGO_COMMAND, [
      JSON.stringify({ channel: "xiaohongshu", action: "note", url }),
    ]);
    return { actualFetchMethod: "ego", value: parseJson(out) };
  }
  if (engine !== "cdp") {
    const script = `const task=await taskSpace(${JSON.stringify(`personal-feed-xhs-${randomUUID()}`)});try{const page=task.page("p1");await page.goto(${JSON.stringify(url)});const payload=await page.evaluate(${xhsNoteExtractionSource()},${JSON.stringify({ waitMs: 12000 })});console.log(${JSON.stringify(browserPrefix)}+JSON.stringify(payload));}finally{await task.finish({keep:[]});}`;
    let output = "";
    let unavailableBackend = false;
    try {
      output = await runtime.command(
        process.env.PFEED_EGO_BIN || "ego-browser",
        ["nodejs", "-e", script],
        { includeStderr: true },
      );
    } catch (error) {
      const message = String(error);
      const unavailable =
        (!(error instanceof CollectorError) || error.status === "upstream_error") &&
        /ENOENT|未安装|not found|not[ _]running|EGO_BROWSER_NOT_RUNNING|未启动|ECONNREFUSED|daemon.*(?:unavailable|unreachable|not.*running)|守护进程|cannot connect|could not connect|failed to connect/i.test(
          message,
        );
      if (engine !== "auto" || !unavailable) throw error;
      unavailableBackend = true;
    }
    if (!unavailableBackend) {
      const line = output
        .split(/\r?\n/)
        .findLast((s) => s.startsWith(browserPrefix));
      if (!line) {
        throw new CollectorError(
          "schema_broken",
          "ego-browser 未返回结构化小红书笔记数据",
        );
      }
      return {
        actualFetchMethod: "ego",
        value: parseJson(line.slice(browserPrefix.length)),
      };
    }
  }
  try {
    return {
      actualFetchMethod: "cdp",
      value: await readXhsNoteViaCdp(runtime, url),
    };
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    throw new CollectorError(
      "upstream_error",
      `本机浏览器不可用：请安装并启动 ego-browser，或以 --remote-debugging-port=9222 启动 Chrome。${String(error)}`,
    );
  }
}

export async function ingestXhsUrl(
  url: string,
  ctx: SkillContext,
): Promise<SkillIngestResult> {
  const resolvedUrl = await resolveShortXhsUrl(url, ctx.runtime, ctx.signal);
  const { actualFetchMethod, value } = await readXhsNoteInBrowser(
    ctx.runtime,
    resolvedUrl,
    ctx.browserEngine ?? "auto",
  );
  const parsed = parseXhsNotePayload(value, resolvedUrl);
  return {
    ...parsed,
    actualFetchMethod,
    localMeta: {
      ...extractXhsLocalMeta(url),
      ...parsed.localMeta,
    },
  };
}

export const xhsSkill: ChannelSkill = {
  manifest: xhsManifest,
  matchUrl: matchXhsUrl,
  normalizeUrl: normalizeXhsUrl,
  ingestUrl: ingestXhsUrl,
  scanFeed: scanXhsFeed,
  async healthCheck(ctx): Promise<SkillHealth> {
    let egoAvailable = false;
    try {
      await ctx.runtime.command(process.env.PFEED_EGO_BIN || "ego-browser", [
        "--version",
      ]);
      egoAvailable = true;
    } catch {
      egoAvailable = false;
    }
    const cdp = await probeCdp(ctx.runtime);
    const ok = egoAvailable || cdp.reachable || Boolean(process.env.PFEED_EGO_COMMAND?.trim());
    return {
      ok,
      skillId: "xhs",
      status: ok ? "ready" : "unavailable",
      message: ok
        ? "浏览器态可用（ego-browser / Chrome CDP）"
        : "未检测到 ego-browser 或本机 Chrome CDP",
      details: { egoAvailable, cdpReachable: cdp.reachable },
    };
  },
};
