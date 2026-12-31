import { networkInterfaces } from "node:os";
import type { Topic } from "../types.js";

export const IOS_SHORTCUT_URL_REGEX =
  "https?://[^\\s<>\"'`，。！？；：（）【】《》「」『』“”‘’、]+";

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

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "localhost." ||
    normalized === "::1" ||
    normalized === "::" ||
    normalized === "0.0.0.0" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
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

export function parseReachableOrigin(originInput: string): string {
  let parsed: URL;
  try {
    parsed = new URL(originInput.trim());
  } catch {
    throw new Error("请提供有效的 http 或 https 服务地址");
  }
  if (!["http:", "https:"].includes(parsed.protocol))
    throw new Error("服务地址必须以 http:// 或 https:// 开头");
  if (isLoopbackHost(parsed.hostname))
    throw new Error("手机地址不能使用 localhost 或本机回环地址，请选择局域网或 Tailscale 地址");
  return parsed.origin;
}

export function parseSyncServerOrigin(originInput: string): string {
  let parsed: URL;
  try {
    parsed = new URL(originInput.trim());
  } catch {
    throw new Error("请提供有效的 https 同步服务地址");
  }
  if (parsed.protocol !== "https:")
    throw new Error("同步服务地址必须使用 https:// 协议");
  if (isLoopbackHost(parsed.hostname))
    throw new Error("同步服务地址不能使用 localhost 或本机回环地址");
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/v1" || pathname.endsWith("/v1")) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  }
  return `${parsed.origin}${pathname}`;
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
          example: "Bearer <你的 shortcut 作用域令牌>",
          recommended: true,
        },
        {
          name: "X-PFeed-Token",
          example: "<你的 shortcut 作用域令牌>",
          recommended: false,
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
        status: "queued（已入队等待本机 Runner 处理）",
        queueId: "云端队列任务 ID",
        itemId: "对应的条目 ID",
        runnerOnline: "本机 Mac Runner 当前是否在线",
        lastSeenAt: "本机 Mac Runner 最后在线时间（ISO 时间或 null）",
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
        "云端轻同步模式：支持随时随地（含外网与 Mac 离线）将社媒分享文案、链接或纯文本秒级入队（POST /v1/ingest，202 Accepted），由本机 Mac Runner 上线后完成抓取、转写与预译；shortcut 令牌仅限入队与单条状态查询。",
      templateFilename,
      templateSigningNote:
        "模板在本地生成且未签名，不上传 iCloud。iOS 15+ 禁止直接导入未签名文件：如需导入到 iPhone，请先在 Mac 本地签名后再隔空投送，或在 iPhone「快捷指令」App 内原生创建。",
      templateSignCommand: `shortcuts sign --mode people-who-know-me -i ${templateFilename} -o raincoat-feed-sync-ingest-signed.shortcut`,
    };
  }

  const templateFilename = "raincoat-feed-ingest.shortcut";
  return {
    mode: "local",
    syncServerUrl: null,
    authRequired: options.authRequired,
    authHeaders: [
      {
        name: "X-PFeed-Token",
        example: "<你的访问令牌>",
        recommended: true,
      },
      {
        name: "Authorization",
        example: "Bearer <你的访问令牌>",
        recommended: false,
      },
    ],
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
      itemUrl: "直接打开该文章精读抽屉的 Web 链接（不含令牌）",
      manualUrl: "打开 Web「手动收录·待精读」列表的链接（不含令牌）",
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
      "模板在本地生成且未签名，不上传 iCloud，也不含真实令牌。iOS 15+ 禁止直接导入未签名文件：如需导入到 iPhone，请先在 Mac 本地签名后再隔空投送，或直接按下方步骤在 iPhone「快捷指令」App 内原生创建。",
    templateSignCommand: `shortcuts sign --mode people-who-know-me -i ${templateFilename} -o raincoat-feed-ingest-signed.shortcut`,
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function toPlistXml(value: unknown, indent = ""): string {
  if (value === null || value === undefined) return `${indent}<string></string>`;
  if (typeof value === "boolean")
    return `${indent}<${value ? "true" : "false"}/>`;
  if (typeof value === "number")
    return Number.isInteger(value)
      ? `${indent}<integer>${value}</integer>`
      : `${indent}<real>${value}</real>`;
  if (typeof value === "string")
    return `${indent}<string>${escapeXml(value)}</string>`;
  if (Array.isArray(value)) {
    if (value.length === 0) return `${indent}<array/>`;
    return [
      `${indent}<array>`,
      ...value.map((item) => toPlistXml(item, indent + "  ")),
      `${indent}</array>`,
    ].join("\n");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (entries.length === 0) return `${indent}<dict/>`;
    return [
      `${indent}<dict>`,
      ...entries.flatMap(([k, v]) => [
        `${indent}  <key>${escapeXml(k)}</key>`,
        toPlistXml(v, indent + "  "),
      ]),
      `${indent}</dict>`,
    ].join("\n");
  }
  return `${indent}<string>${escapeXml(String(value))}</string>`;
}

function tokenAttachment(outputUUID: string, outputName: string) {
  return {
    Value: {
      OutputName: outputName,
      OutputUUID: outputUUID,
      Type: "ActionOutput",
    },
    WFSerializationType: "WFTextTokenAttachment",
  };
}

function tokenStringFromAction(outputUUID: string, outputName: string) {
  return {
    Value: {
      attachmentsByRange: {
        "{0, 1}": {
          OutputName: outputName,
          OutputUUID: outputUUID,
          Type: "ActionOutput",
        },
      },
      string: "\uFFFC",
    },
    WFSerializationType: "WFTextTokenString",
  };
}

function tokenStringWithPrefix(
  prefix: string,
  outputUUID: string,
  outputName: string,
) {
  return {
    Value: {
      attachmentsByRange: {
        [`{${prefix.length}, 1}`]: {
          OutputName: outputName,
          OutputUUID: outputUUID,
          Type: "ActionOutput",
        },
      },
      string: `${prefix}\uFFFC`,
    },
    WFSerializationType: "WFTextTokenString",
  };
}

function tokenStringLiteral(text: string) {
  return {
    Value: {
      attachmentsByRange: {},
      string: text,
    },
    WFSerializationType: "WFTextTokenString",
  };
}

function dictFieldItem(
  key: string,
  value: ReturnType<typeof tokenStringLiteral> | ReturnType<typeof tokenStringFromAction>,
) {
  return {
    WFItemType: 0,
    WFKey: tokenStringLiteral(key),
    WFValue: value,
  };
}

function buildSyncIosShortcutPlist(options: {
  syncServerUrl: string;
  shortcutToken?: string;
}): string {
  const safeSyncOrigin = parseSyncServerOrigin(options.syncServerUrl);
  const apiUrl = `${safeSyncOrigin}/v1/ingest`;
  const initialToken = options.shortcutToken?.trim() ?? "";

  const U = {
    apiUrlText: "33333333-3333-4333-8333-000000000001",
    tokenText: "33333333-3333-4333-8333-000000000002",
    inputGroup: "44444444-4444-4444-8444-000000000001",
    clipboard: "33333333-3333-4333-8333-000000000003",
    inputText: "33333333-3333-4333-8333-000000000004",
    rawInput: "33333333-3333-4333-8333-000000000005",
    emptyInputGroup: "44444444-4444-4444-8444-000000000002",
    matchedUrls: "33333333-3333-4333-8333-000000000006",
    firstUrl: "33333333-3333-4333-8333-000000000007",
    response: "33333333-3333-4333-8333-000000000008",
    queueId: "33333333-3333-4333-8333-000000000009",
    message: "33333333-3333-4333-8333-000000000010",
    error: "33333333-3333-4333-8333-000000000011",
    okGroup: "44444444-4444-4444-8444-000000000003",
    errorGroup: "44444444-4444-4444-8444-000000000004",
  };

  const actions: Array<Record<string, unknown>> = [
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.gettext",
      WFWorkflowActionParameters: {
        UUID: U.apiUrlText,
        WFTextActionText: apiUrl,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.gettext",
      WFWorkflowActionParameters: {
        UUID: U.tokenText,
        WFTextActionText: initialToken,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.inputGroup,
        WFCondition: 101,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: {
            Value: { Type: "ExtensionInput" },
            WFSerializationType: "WFTextTokenAttachment",
          },
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getclipboard",
      WFWorkflowActionParameters: {
        UUID: U.clipboard,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.inputGroup,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.gettext",
      WFWorkflowActionParameters: {
        UUID: U.inputText,
        WFTextActionText: {
          Value: {
            attachmentsByRange: {
              "{0, 1}": { Type: "ExtensionInput" },
            },
            string: "\uFFFC",
          },
          WFSerializationType: "WFTextTokenString",
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.inputGroup,
        UUID: U.rawInput,
        WFControlFlowMode: 2,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.emptyInputGroup,
        WFCondition: 101,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: tokenAttachment(U.rawInput, "如果的结果"),
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.alert",
      WFWorkflowActionParameters: {
        WFAlertActionCancelButtonShown: false,
        WFAlertActionMessage: "共享内容和剪贴板均为空，没有可入队的内容。",
        WFAlertActionTitle: "未找到内容",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.exit",
      WFWorkflowActionParameters: {},
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.emptyInputGroup,
        WFControlFlowMode: 2,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.text.match",
      WFWorkflowActionParameters: {
        UUID: U.matchedUrls,
        WFMatchTextCaseSensitive: false,
        WFMatchTextPattern: IOS_SHORTCUT_URL_REGEX,
        text: tokenStringFromAction(U.rawInput, "如果的结果"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getitemfromlist",
      WFWorkflowActionParameters: {
        UUID: U.firstUrl,
        WFInput: tokenAttachment(U.matchedUrls, "匹配项"),
        WFItemSpecifier: "First Item",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.downloadurl",
      WFWorkflowActionParameters: {
        UUID: U.response,
        WFHTTPBodyType: "JSON",
        WFHTTPHeaders: {
          Value: {
            WFDictionaryFieldValueItems: [
              dictFieldItem("Content-Type", tokenStringLiteral("application/json")),
              dictFieldItem(
                "Authorization",
                tokenStringWithPrefix("Bearer ", U.tokenText, "文本"),
              ),
            ],
          },
          WFSerializationType: "WFDictionaryFieldValue",
        },
        WFHTTPMethod: "POST",
        WFJSONValues: {
          Value: {
            WFDictionaryFieldValueItems: [
              dictFieldItem("text", tokenStringFromAction(U.rawInput, "如果的结果")),
              dictFieldItem(
                "url",
                tokenStringFromAction(U.firstUrl, "来自列表的项目"),
              ),
            ],
          },
          WFSerializationType: "WFDictionaryFieldValue",
        },
        WFURL: tokenStringFromAction(U.apiUrlText, "文本"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.queueId,
        WFDictionaryKey: "queueId",
        WFInput: tokenAttachment(U.response, "URL的内容"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.message,
        WFDictionaryKey: "message",
        WFInput: tokenAttachment(U.response, "URL的内容"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.error,
        WFDictionaryKey: "error",
        WFInput: tokenAttachment(U.response, "URL的内容"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.okGroup,
        WFCondition: 100,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: tokenAttachment(U.queueId, "词典值"),
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.alert",
      WFWorkflowActionParameters: {
        WFAlertActionCancelButtonShown: false,
        WFAlertActionMessage: tokenStringFromAction(U.message, "词典值"),
        WFAlertActionTitle: "已入队 Raincoat Feed",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.okGroup,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.errorGroup,
        WFCondition: 100,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: tokenAttachment(U.error, "词典值"),
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.alert",
      WFWorkflowActionParameters: {
        WFAlertActionCancelButtonShown: false,
        WFAlertActionMessage: tokenStringFromAction(U.error, "词典值"),
        WFAlertActionTitle: "入队失败",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.errorGroup,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.alert",
      WFWorkflowActionParameters: {
        WFAlertActionCancelButtonShown: false,
        WFAlertActionMessage:
          "无法连接 Raincoat Feed Sync 服务，请确认 HTTPS 地址、shortcut 令牌与网络连接。",
        WFAlertActionTitle: "无法连接同步服务",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.errorGroup,
        WFControlFlowMode: 2,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.okGroup,
        WFControlFlowMode: 2,
      },
    },
  ];

  const importQuestions: Array<Record<string, unknown>> = [
    {
      ActionIndex: 0,
      Category: "Parameter",
      DefaultValue: apiUrl,
      ParameterKey: "WFTextActionText",
      Text: "确认 Raincoat Feed Sync 异步入队接口地址（HTTPS Base URL + /v1/ingest）",
    },
    {
      ActionIndex: 1,
      Category: "Parameter",
      DefaultValue: initialToken,
      ParameterKey: "WFTextActionText",
      Text: "填写 shortcut 作用域令牌（仅允许入队，通过 Authorization: Bearer 发送）",
    },
  ];

  const workflow = {
    WFWorkflowActions: actions,
    WFWorkflowClientVersion: "2302.0.4",
    WFWorkflowHasOutputFallback: false,
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowIcon: {
      WFWorkflowIconGlyphNumber: 59722,
      WFWorkflowIconStartColor: 4282601983,
    },
    WFWorkflowImportQuestions: importQuestions,
    WFWorkflowInputContentItemClasses: [
      "WFURLContentItem",
      "WFStringContentItem",
      "WFArticleContentItem",
      "WFSafariWebPageContentItem",
    ],
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: "900",
    WFWorkflowNoInputBehavior: {
      Name: "WFWorkflowNoInputBehaviorGetClipboard",
      Parameters: {},
    },
    WFWorkflowOutputContentItemClasses: [],
    WFWorkflowTypes: ["ActionExtension", "NCWidget"],
  };

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    toPlistXml(workflow),
    "</plist>",
    "",
  ].join("\n");
}

export function buildIosShortcutPlist(options: {
  origin?: string;
  authRequired: boolean;
  syncServerUrl?: string;
  shortcutToken?: string;
}): string {
  if (options.syncServerUrl?.trim()) {
    return buildSyncIosShortcutPlist({
      syncServerUrl: options.syncServerUrl,
      shortcutToken: options.shortcutToken,
    });
  }
  const safeOrigin = parseReachableOrigin(options.origin ?? "");
  const apiUrl = `${safeOrigin}/api/ingest/url`;

  const U = {
    apiUrlText: "11111111-1111-4111-8111-000000000001",
    tokenText: "11111111-1111-4111-8111-000000000002",
    inputGroup: "22222222-2222-4222-8222-000000000001",
    clipboard: "11111111-1111-4111-8111-000000000003",
    inputText: "11111111-1111-4111-8111-000000000004",
    rawInput: "11111111-1111-4111-8111-000000000005",
    matchedUrls: "11111111-1111-4111-8111-000000000006",
    firstUrl: "11111111-1111-4111-8111-000000000007",
    missingUrlGroup: "22222222-2222-4222-8222-000000000002",
    response: "11111111-1111-4111-8111-000000000008",
    itemUrl: "11111111-1111-4111-8111-000000000009",
    manualUrl: "11111111-1111-4111-8111-000000000010",
    message: "11111111-1111-4111-8111-000000000011",
    error: "11111111-1111-4111-8111-000000000012",
    okGroup: "22222222-2222-4222-8222-000000000003",
    menuGroup: "22222222-2222-4222-8222-000000000004",
    errorGroup: "22222222-2222-4222-8222-000000000005",
  };

  const actions: Array<Record<string, unknown>> = [
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.gettext",
      WFWorkflowActionParameters: {
        UUID: U.apiUrlText,
        WFTextActionText: apiUrl,
      },
    },
  ];

  const importQuestions: Array<Record<string, unknown>> = [
    {
      ActionIndex: 0,
      Category: "Parameter",
      DefaultValue: apiUrl,
      ParameterKey: "WFTextActionText",
      Text: "确认 Raincoat Feed 收录接口地址（使用电脑的局域网或 Tailscale 地址，不要填 localhost）",
    },
  ];

  if (options.authRequired) {
    actions.push({
      WFWorkflowActionIdentifier: "is.workflow.actions.gettext",
      WFWorkflowActionParameters: {
        UUID: U.tokenText,
        WFTextActionText: "",
      },
    });
    importQuestions.push({
      ActionIndex: 1,
      Category: "Parameter",
      DefaultValue: "",
      ParameterKey: "WFTextActionText",
      Text: "填写 Raincoat Feed 访问令牌（通过 X-PFeed-Token 请求头发送，仅保存在本机快捷指令中）",
    });
  }

  const headerItems = [
    dictFieldItem("Content-Type", tokenStringLiteral("application/json")),
    ...(options.authRequired
      ? [
          dictFieldItem(
            "X-PFeed-Token",
            tokenStringFromAction(U.tokenText, "文本"),
          ),
        ]
      : []),
  ];

  actions.push(
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.inputGroup,
        WFCondition: 101,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: {
            Value: { Type: "ExtensionInput" },
            WFSerializationType: "WFTextTokenAttachment",
          },
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getclipboard",
      WFWorkflowActionParameters: {
        UUID: U.clipboard,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.inputGroup,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.gettext",
      WFWorkflowActionParameters: {
        UUID: U.inputText,
        WFTextActionText: {
          Value: {
            attachmentsByRange: {
              "{0, 1}": { Type: "ExtensionInput" },
            },
            string: "\uFFFC",
          },
          WFSerializationType: "WFTextTokenString",
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.inputGroup,
        UUID: U.rawInput,
        WFControlFlowMode: 2,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.text.match",
      WFWorkflowActionParameters: {
        UUID: U.matchedUrls,
        WFMatchTextCaseSensitive: false,
        WFMatchTextPattern: IOS_SHORTCUT_URL_REGEX,
        text: tokenStringFromAction(U.rawInput, "如果的结果"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getitemfromlist",
      WFWorkflowActionParameters: {
        UUID: U.firstUrl,
        WFInput: tokenAttachment(U.matchedUrls, "匹配项"),
        WFItemSpecifier: "First Item",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.missingUrlGroup,
        WFCondition: 101,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: tokenAttachment(U.firstUrl, "来自列表的项目"),
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.alert",
      WFWorkflowActionParameters: {
        WFAlertActionCancelButtonShown: false,
        WFAlertActionMessage: "共享内容或剪贴板中没有有效的 http/https 链接。",
        WFAlertActionTitle: "未找到链接",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.exit",
      WFWorkflowActionParameters: {},
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.missingUrlGroup,
        WFControlFlowMode: 2,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.downloadurl",
      WFWorkflowActionParameters: {
        UUID: U.response,
        WFHTTPBodyType: "JSON",
        WFHTTPHeaders: {
          Value: {
            WFDictionaryFieldValueItems: headerItems,
          },
          WFSerializationType: "WFDictionaryFieldValue",
        },
        WFHTTPMethod: "POST",
        WFJSONValues: {
          Value: {
            WFDictionaryFieldValueItems: [
              dictFieldItem(
                "url",
                tokenStringFromAction(U.firstUrl, "来自列表的项目"),
              ),
            ],
          },
          WFSerializationType: "WFDictionaryFieldValue",
        },
        WFURL: tokenStringFromAction(U.apiUrlText, "文本"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.itemUrl,
        WFDictionaryKey: "itemUrl",
        WFInput: tokenAttachment(U.response, "URL的内容"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.manualUrl,
        WFDictionaryKey: "manualUrl",
        WFInput: tokenAttachment(U.response, "URL的内容"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.message,
        WFDictionaryKey: "message",
        WFInput: tokenAttachment(U.response, "URL的内容"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.error,
        WFDictionaryKey: "error",
        WFInput: tokenAttachment(U.response, "URL的内容"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.okGroup,
        WFCondition: 100,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: tokenAttachment(U.itemUrl, "词典值"),
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.choosefrommenu",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.menuGroup,
        WFControlFlowMode: 0,
        WFMenuItems: ["打开这篇文章", "打开待精读列表", "完成"],
        WFMenuPrompt: tokenStringFromAction(U.message, "词典值"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.choosefrommenu",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.menuGroup,
        WFControlFlowMode: 1,
        WFMenuItemTitle: "打开这篇文章",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.openurl",
      WFWorkflowActionParameters: {
        WFInput: tokenAttachment(U.itemUrl, "词典值"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.choosefrommenu",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.menuGroup,
        WFControlFlowMode: 1,
        WFMenuItemTitle: "打开待精读列表",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.openurl",
      WFWorkflowActionParameters: {
        WFInput: tokenAttachment(U.manualUrl, "词典值"),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.choosefrommenu",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.menuGroup,
        WFControlFlowMode: 1,
        WFMenuItemTitle: "完成",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.choosefrommenu",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.menuGroup,
        WFControlFlowMode: 2,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.okGroup,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.errorGroup,
        WFCondition: 100,
        WFControlFlowMode: 0,
        WFInput: {
          Type: "Variable",
          Variable: tokenAttachment(U.error, "词典值"),
        },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.alert",
      WFWorkflowActionParameters: {
        WFAlertActionCancelButtonShown: false,
        WFAlertActionMessage: tokenStringFromAction(U.error, "词典值"),
        WFAlertActionTitle: "收录失败",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.errorGroup,
        WFControlFlowMode: 1,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.alert",
      WFWorkflowActionParameters: {
        WFAlertActionCancelButtonShown: false,
        WFAlertActionMessage:
          "请确认电脑上的 Raincoat Feed 服务已启动，且手机与电脑处于同一局域网或 Tailscale 网络。",
        WFAlertActionTitle: "无法连接 Raincoat Feed",
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.errorGroup,
        WFControlFlowMode: 2,
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.okGroup,
        WFControlFlowMode: 2,
      },
    },
  );

  const workflow = {
    WFWorkflowActions: actions,
    WFWorkflowClientVersion: "2302.0.4",
    WFWorkflowHasOutputFallback: false,
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowIcon: {
      WFWorkflowIconGlyphNumber: 59722,
      WFWorkflowIconStartColor: 4282601983,
    },
    WFWorkflowImportQuestions: importQuestions,
    WFWorkflowInputContentItemClasses: [
      "WFURLContentItem",
      "WFStringContentItem",
      "WFArticleContentItem",
      "WFSafariWebPageContentItem",
    ],
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: "900",
    WFWorkflowNoInputBehavior: {
      Name: "WFWorkflowNoInputBehaviorGetClipboard",
      Parameters: {},
    },
    WFWorkflowOutputContentItemClasses: [],
    WFWorkflowTypes: ["ActionExtension", "NCWidget"],
  };

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    toPlistXml(workflow),
    "</plist>",
    "",
  ].join("\n");
}
