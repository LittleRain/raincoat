import { networkInterfaces } from "node:os";
import type { Topic } from "../types.js";
import {
  IOS_SHORTCUT_URL_REGEX,
  buildLocalIosShortcutPlist,
  buildSyncIosShortcutPlist,
  isLoopbackHost,
  parseReachableOrigin,
  parseSyncServerOrigin,
} from "../shared/shortcut-plist.js";

export {
  IOS_SHORTCUT_URL_REGEX,
  isLoopbackHost,
  parseReachableOrigin,
  parseSyncServerOrigin,
};

export interface ReachableAddress {
  origin: string;
  apiUrl: string;
  manualUrl: string;
  host: string;
  kind: "sync" | "current" | "lan" | "tailscale" | "network";
  label: string;
  iface?: string;
}

export interface IosShortcutInfo {
  mode?: "local" | "sync";
  syncServerUrl?: string | null;
  authRequired: boolean;
  authHeaders: Array<{
    name: string;
    example: string;
    recommended: boolean;
  }>;
  endpointPath: string;
  method: "POST";
  contentType: string;
  urlMatchRegex: string;
  payloadExample: {
    url: string;
    text?: string;
    topicId?: string;
    note?: string;
  };
  responseFields: Record<string, string>;
  listenHost: string | null;
  listenPort: number | null;
  loopbackOnly: boolean;
  addresses: ReachableAddress[];
  recommendedOrigin: string | null;
  warnings: string[];
  topics: Array<{ id: string; name: string }>;
  supportedScope: string;
  templateFilename: string;
  templateSigningNote: string;
  templateSignCommand: string;
}

function isLinkLocalIpv4(ip: string): boolean {
  return ip.startsWith("169.254.");
}

function classifyIpv4(ip: string): "tailscale" | "lan" | "network" {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return "network";
  const [a, b] = parts;
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  if (
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31)
  )
    return "lan";
  return "network";
}

export function parseSafeOrigin(
  hostHeader?: string | string[],
  forwardedProto?: string | string[],
): string | null {
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (!rawHost || /\s/.test(rawHost)) return null;
  const rawProto = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : forwardedProto;
  const proto = rawProto?.split(",")[0]?.trim().toLowerCase() === "https"
    ? "https"
    : "http";
  try {
    const parsed = new URL(`${proto}://${rawHost}`);
    if (
      parsed.host !== rawHost ||
      parsed.pathname !== "/" ||
      parsed.username ||
      parsed.password
    )
      return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function discoverReachableAddresses(options: {
  listenHost?: string | null;
  listenPort?: number | null;
  requestOrigin?: string | null;
  interfaces?: ReturnType<typeof networkInterfaces>;
}): {
  addresses: ReachableAddress[];
  recommendedOrigin: string | null;
  loopbackOnly: boolean;
  warnings: string[];
} {
  const listenHost = options.listenHost ?? null;
  const listenPort = options.listenPort ?? null;
  const loopbackOnly =
    !!listenHost &&
    listenHost !== "0.0.0.0" &&
    listenHost !== "::" &&
    isLoopbackHost(listenHost);
  const warnings: string[] = [];
  if (loopbackOnly)
    warnings.push(
      "当前服务仅监听本机回环地址，iPhone 无法直连；请将 PFEED_HOST 设为 0.0.0.0（默认）后重启服务。",
    );

  const byOrigin = new Map<string, ReachableAddress>();
  const add = (entry: ReachableAddress) => {
    if (!byOrigin.has(entry.origin)) byOrigin.set(entry.origin, entry);
  };

  if (options.requestOrigin) {
    try {
      const parsed = new URL(options.requestOrigin);
      if (
        ["http:", "https:"].includes(parsed.protocol) &&
        !isLoopbackHost(parsed.hostname)
      ) {
        add({
          origin: parsed.origin,
          apiUrl: `${parsed.origin}/api/ingest/url`,
          manualUrl: `${parsed.origin}/?topic=manual`,
          host: parsed.hostname,
          kind: "current",
          label: "当前访问地址",
        });
      }
    } catch {
      /* Ignore malformed host header */
    }
  }

  const ifacePort = listenPort ?? 3737;
  const rawInterfaces = options.interfaces ?? networkInterfaces();
  const discovered: ReachableAddress[] = [];
  for (const [iface, entries] of Object.entries(rawInterfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (isLoopbackHost(entry.address) || isLinkLocalIpv4(entry.address))
        continue;
      const kind = classifyIpv4(entry.address);
      const origin = `http://${entry.address}:${ifacePort}`;
      const labelPrefix =
        kind === "tailscale"
          ? "Tailscale 地址"
          : kind === "lan"
            ? "局域网地址"
            : "网络地址";
      discovered.push({
        origin,
        apiUrl: `${origin}/api/ingest/url`,
        manualUrl: `${origin}/?topic=manual`,
        host: entry.address,
        kind,
        label: `${labelPrefix} (${iface})`,
        iface,
      });
    }
  }

  const priority = { lan: 0, tailscale: 1, network: 2 };
  discovered.sort(
    (a, b) =>
      priority[a.kind as keyof typeof priority] -
        priority[b.kind as keyof typeof priority] ||
      a.origin.localeCompare(b.origin),
  );
  for (const item of discovered) add(item);

  const addresses = [...byOrigin.values()];
  if (addresses.length === 0) {
    warnings.push(
      "未检测到可用的局域网或 Tailscale IPv4 地址。请确认电脑已连入局域网或已启动 Tailscale，并在手机中填写电脑实际 IP（不要填 localhost）。",
    );
  }

  return {
    addresses,
    recommendedOrigin: addresses[0]?.origin ?? null,
    loopbackOnly,
    warnings,
  };
}

export function buildIosShortcutInfo(options: {
  authRequired: boolean;
  listenHost?: string | null;
  listenPort?: number | null;
  requestOrigin?: string | null;
  topics: Topic[];
  interfaces?: ReturnType<typeof networkInterfaces>;
  syncServerUrl?: string | null;
}): IosShortcutInfo {
  const discovery = discoverReachableAddresses(options);
  const rawSyncUrl = options.syncServerUrl?.trim() || null;
  if (rawSyncUrl) {
    const syncOrigin = parseSyncServerOrigin(rawSyncUrl);
    const syncHost = new URL(syncOrigin).hostname;
    const syncAddress: ReachableAddress = {
      origin: syncOrigin,
      apiUrl: `${syncOrigin}/v1/ingest`,
      manualUrl: `${syncOrigin}/?topic=manual`,
      host: syncHost,
      kind: "sync",
      label: "云端同步服务 (HTTPS)",
    };
    const templateFilename = "raincoat-feed-sync-ingest.shortcut";
    return {
      mode: "sync",
      syncServerUrl: syncOrigin,
      authRequired: true,
      authHeaders: [
        {
          name: "Authorization",
          example: "Bearer <自动托管的设备凭证>",
          recommended: true,
        },
      ],
      endpointPath: "/v1/ingest",
      method: "POST",
      contentType: "application/json",
      urlMatchRegex: IOS_SHORTCUT_URL_REGEX,
      payloadExample: {
        text: "推荐精读：https://mp.weixin.qq.com/s/替换为真实文章ID",
        url: "https://mp.weixin.qq.com/s/替换为真实文章ID",
      },
      responseFields: {
        status: "queued（已入队等待本机 Mac 同步处理）",
        queueId: "云端队列任务 ID",
        itemId: "对应的条目 ID",
        runnerOnline: "本机 Mac 同步客户端当前是否在线",
        lastSeenAt: "本机 Mac 同步客户端最后在线时间（ISO 时间或 null）",
        message: "可直接显示的中文入队状态提示",
        error: "失败时的错误原因",
      },
      listenHost: options.listenHost ?? null,
      listenPort: options.listenPort ?? null,
      loopbackOnly: false,
      addresses: [
        syncAddress,
        ...discovery.addresses.filter((a) => a.origin !== syncOrigin),
      ],
      recommendedOrigin: syncOrigin,
      warnings: [],
      topics: options.topics.map((t) => ({ id: t.id, name: t.name })),
      supportedScope:
        "云端轻同步模式：支持随时随地（含外网与 Mac 离线）将社媒分享文案、链接或纯文本秒级入队（POST /v1/ingest，202 Accepted），由本机 Mac 上线后完成抓取、转写与预译。",
      templateFilename,
      templateSigningNote:
        "模板在本地生成且未签名，不上传 iCloud。iOS 15+ 禁止直接导入未签名文件：如需导入到 iPhone，请先在 Mac 本地签名后再隔空投送。",
      templateSignCommand: `shortcuts sign --mode people-who-know-me -i ${templateFilename} -o raincoat-feed-sync-ingest-signed.shortcut`,
    };
  }

  const templateFilename = "raincoat-feed-ingest.shortcut";
  return {
    mode: "local",
    syncServerUrl: null,
    authRequired: options.authRequired,
    authHeaders: [],
    endpointPath: "/api/ingest/url",
    method: "POST",
    contentType: "application/json",
    urlMatchRegex: IOS_SHORTCUT_URL_REGEX,
    payloadExample: {
      url: "https://mp.weixin.qq.com/s/替换为真实文章ID",
    },
    responseFields: {
      status: "ingested（新收录） / duplicate（重复已恢复未读） / error（失败）",
      message: "可直接显示的中文结果提示",
      title: "收录后的文章标题",
      itemUrl: "直接打开该文章精读抽屉的 Web 链接",
      manualUrl: "打开 Web「手动收录·待精读」列表的链接",
      error: "失败时的真实错误原因（切勿在失败时直接报成功）",
    },
    listenHost: options.listenHost ?? null,
    listenPort: options.listenPort ?? null,
    loopbackOnly: discovery.loopbackOnly,
    addresses: discovery.addresses,
    recommendedOrigin: discovery.recommendedOrigin,
    warnings: discovery.warnings,
    topics: options.topics.map((t) => ({ id: t.id, name: t.name })),
    supportedScope:
      "与现有手动收录器保持一致：支持公开网页文章与微信公众号链接（含去重与本机浏览器兜底）；遇到登录墙、人机验证或无可提取正文时会返回真实错误，不会保存空壳文章，也不调用 Agent 或 buck。",
    templateFilename,
    templateSigningNote:
      "模板在本地生成且未签名，不上传 iCloud，完全免登录零凭证。iOS 15+ 禁止直接导入未签名文件：如需导入到 iPhone，请先在 Mac 本地签名后再隔空投送，或直接按下方步骤在 iPhone「快捷指令」App 内原生创建。",
    templateSignCommand: `shortcuts sign --mode people-who-know-me -i ${templateFilename} -o raincoat-feed-ingest-signed.shortcut`,
  };
}

export function buildIosShortcutPlist(options: {
  origin?: string;
  authRequired: boolean;
  syncServerUrl?: string;
  shortcutToken?: string;
  credential?: string;
}): string {
  if (options.syncServerUrl?.trim()) {
    return buildSyncIosShortcutPlist({
      syncServerUrl: options.syncServerUrl,
      credential: options.credential ?? options.shortcutToken,
    });
  }
  return buildLocalIosShortcutPlist({
    origin: options.origin ?? "",
    authRequired: options.authRequired,
  });
}
