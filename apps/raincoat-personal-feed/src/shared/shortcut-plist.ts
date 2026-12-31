export const IOS_SHORTCUT_URL_REGEX =
  "https?://[^\\s<>\"'`，。！？；：（）【】《》「」『』“”‘’、]+";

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

export function buildSyncIosShortcutPlist(options: {
  syncServerUrl: string;
  credential?: string;
}): string {
  const safeSyncOrigin = parseSyncServerOrigin(options.syncServerUrl);
  const apiUrl = `${safeSyncOrigin}/v1/ingest`;
  const initialCredential = options.credential?.trim() ?? "";

  const U = {
    apiUrlText: "33333333-3333-4333-8333-000000000001",
    credText: "33333333-3333-4333-8333-000000000002",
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
        UUID: U.credText,
        WFTextActionText: initialCredential,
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
                tokenStringWithPrefix("Bearer ", U.credText, "文本"),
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
          "无法连接 Raincoat Feed 云端服务，请检查网络连接或在网页端重新生成公网快捷指令。",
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
      Text: "确认 Raincoat Feed 云端收录地址（已自动配置）",
    },
  ];
  if (!initialCredential) {
    importQuestions.push({
      ActionIndex: 1,
      Category: "Parameter",
      DefaultValue: "",
      ParameterKey: "WFTextActionText",
      Text: "填入当前账号的公网快捷指令专属凭据（建议直接从网页端一键生成自动预填版本）",
    });
  }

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

export function buildLocalIosShortcutPlist(options: {
  origin: string;
  authRequired?: boolean;
}): string {
  const safeOrigin = parseReachableOrigin(options.origin);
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
      Text: "填写 Raincoat Feed 局域网校验口令（仅保存在本机快捷指令中）",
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
