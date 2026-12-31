import React, { useCallback, useEffect, useState } from "react";
import type { IosShortcutInfo } from "../../src/server/ios-shortcut";
import {
  IOS_SHORTCUT_URL_REGEX,
  buildSyncIosShortcutPlist,
} from "../../src/shared/shortcut-plist";
import {
  ApiError,
  getDefaultSyncUrl,
  normalizeIosShortcutUrl,
  normalizeServerUrl,
  resolveIosShortcutUrl,
  type CloudAuthRequest,
  type CloudSyncConfig,
  type ConnectedDevice,
  type FeedApiClient,
} from "./api";
import { copyText } from "./clipboard";
import { Layer, type Api } from "./workflows";

type ShortcutChannel = "lan" | "cloud";

export type ShortcutInstallMode =
  "ios_icloud" | "ios_manual" | "desktop_download";

export interface DeviceEnvLike {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}

export function isIosDevice(env?: DeviceEnvLike): boolean {
  const nav = env ?? (typeof navigator === "undefined" ? undefined : navigator);
  if (!nav) return false;
  const ua = nav.userAgent ?? "";
  return (
    /iPhone|iPad|iPod/i.test(ua) ||
    ((nav.platform === "MacIntel" || /Macintosh/i.test(ua)) &&
      (nav.maxTouchPoints ?? 0) > 1)
  );
}

export function resolveShortcutInstallMode(options: {
  isIos: boolean;
  icloudUrl?: string | null;
}): ShortcutInstallMode {
  if (!options.isIos) return "desktop_download";
  return normalizeIosShortcutUrl(options.icloudUrl)
    ? "ios_icloud"
    : "ios_manual";
}

export function buildCloudManualParameters(options: {
  ingestUrl: string;
  credential?: string | null;
  urlMatchRegex?: string;
}) {
  const cred = options.credential?.trim() ?? "";
  return {
    ingestUrl: options.ingestUrl,
    authHeaderValue: cred ? `Bearer ${cred}` : null,
    jsonTemplate: JSON.stringify(
      {
        text: "快捷指令输入",
        url: "来自列表的项目",
      },
      null,
      2,
    ),
    urlMatchRegex: options.urlMatchRegex ?? IOS_SHORTCUT_URL_REGEX,
  };
}

function triggerPlistDownload(plistXml: string, filename: string): void {
  const blob = new Blob([plistXml], {
    type: "application/x-apple-shortcut",
  });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export function IosShortcutDialog({
  api,
  client,
  cloudConfig,
  onRequestCloudAuth,
  onCloudAuthExpired,
  onClose,
}: {
  api: Api;
  client: FeedApiClient;
  cloudConfig: CloudSyncConfig;
  onRequestCloudAuth: (request: CloudAuthRequest) => void;
  onCloudAuthExpired?: () => void;
  onClose: () => void;
}) {
  const [channel, setChannel] = useState<ShortcutChannel>(
    client.hasLocalBackend ? "lan" : "cloud",
  );

  const selectCloudChannel = () => {
    setChannel("cloud");
    if (!client.isCloudAuthenticated) {
      onRequestCloudAuth({
        reasonTitle: "登录以启用公网 iOS 快捷指令",
        reasonDetail:
          "离家或使用蜂窝网络时，可通过云端队列随时随地秒速收录，待 Mac 上线后自动抓取与预译。登录后即可获取已绑定当前账号的快捷指令配置。",
        onSuccess: () => {
          setChannel("cloud");
        },
      });
    }
  };

  return (
    <Layer
      title="iOS 快捷指令"
      onClose={onClose}
      dialogClassName="shortcut-dialog"
    >
      {client.hasLocalBackend ? (
        <>
          <div className="shortcut-channel-bar">
            <div
              className="segments shortcut-channel-tabs"
              role="tablist"
              aria-label="iOS 快捷指令收录通道"
            >
              <button
                type="button"
                role="tab"
                aria-selected={channel === "lan"}
                className={channel === "lan" ? "selected" : ""}
                onClick={() => setChannel("lan")}
              >
                局域网 / Tailscale 直连（免登录）
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={channel === "cloud"}
                className={channel === "cloud" ? "selected" : ""}
                onClick={selectCloudChannel}
              >
                公网 / 离家版（云端队列）
              </button>
            </div>
          </div>
          {channel === "cloud" ? (
            <CloudIosShortcutGuide
              client={client}
              serverUrl={cloudConfig.serverUrl || getDefaultSyncUrl()}
              onRequestCloudAuth={onRequestCloudAuth}
              onCloudAuthExpired={onCloudAuthExpired}
            />
          ) : (
            <IosShortcutSettings api={api} />
          )}
        </>
      ) : (
        <CloudIosShortcutGuide
          client={client}
          serverUrl={cloudConfig.serverUrl || getDefaultSyncUrl()}
          onRequestCloudAuth={onRequestCloudAuth}
          onCloudAuthExpired={onCloudAuthExpired}
          remoteOnlyNote
        />
      )}
    </Layer>
  );
}

function CloudIosShortcutGuide({
  client,
  serverUrl,
  onRequestCloudAuth,
  onCloudAuthExpired,
  remoteOnlyNote = false,
}: {
  client: FeedApiClient;
  serverUrl: string;
  onRequestCloudAuth: (request: CloudAuthRequest) => void;
  onCloudAuthExpired?: () => void;
  remoteOnlyNote?: boolean;
}) {
  const [devices, setDevices] = useState<ConnectedDevice[]>([]);
  const [providerShortcutUrl, setProviderShortcutUrl] = useState<string | null>(
    null,
  );
  const [personal, setProvisionedConfig] = useState<{
    owner: string;
    ingestUrl: string;
    credential: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  const baseUrl =
    normalizeServerUrl(serverUrl) || "https://rainpark.cn/pfeed-sync";
  const isIos = isIosDevice();
  const icloudShortcutUrl = resolveIosShortcutUrl(providerShortcutUrl);
  const installMode = resolveShortcutInstallMode({
    isIos,
    icloudUrl: icloudShortcutUrl,
  });

  const signCmd =
    "shortcuts sign --mode people-who-know-me -i raincoat-feed-ingest.shortcut -o raincoat-feed-ingest-signed.shortcut";
  const provisionedConfig =
    personal?.owner === client.cloudUser?.id &&
    personal?.ingestUrl === `${baseUrl}/v1/ingest`
      ? personal
      : null;
  const effectiveIngestUrl =
    provisionedConfig?.ingestUrl || `${baseUrl}/v1/ingest`;
  const manualParams = buildCloudManualParameters({
    ingestUrl: effectiveIngestUrl,
    credential: provisionedConfig?.credential,
  });

  useEffect(() => {
    if (!isIos || resolveIosShortcutUrl()) return;
    let live = true;
    setProviderShortcutUrl(null);
    void client
      .getAuthProviders(baseUrl)
      .then((info) => {
        if (live) {
          setProviderShortcutUrl(info.iosShortcutUrl ?? null);
        }
      })
      .catch(() => {
        /* Ignore provider lookup failures */
      });
    return () => {
      live = false;
    };
  }, [client, baseUrl, isIos]);

  const loadShortcutDevices = useCallback(
    async (targetClient: FeedApiClient) => {
      if (!targetClient.isCloudAuthenticated) {
        setDevices([]);
        return;
      }
      setLoading(true);
      try {
        const list = await targetClient.listConnectedDevices();
        setDevices(list.filter((d) => d.deviceType === "ios_shortcut"));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onCloudAuthExpired?.();
        }
      } finally {
        setLoading(false);
      }
    },
    [onCloudAuthExpired],
  );

  useEffect(() => {
    void loadShortcutDevices(client);
  }, [client, loadShortcutDevices]);

  const provisionShortcut = useCallback(
    async (
      targetClient: FeedApiClient,
      targetServerUrl: string,
      options: { downloadPlist: boolean },
    ) => {
      setBusy(true);
      setError("");
      setStatusMessage("");
      try {
        const provisioned = await targetClient.provisionCloudShortcut({
          deviceName: "iOS 公网快捷指令",
          reset: true,
        });
        const effectiveSyncUrl = normalizeServerUrl(
          targetServerUrl || provisioned.ingestUrl.replace(/\/v1\/ingest$/, ""),
        );
        const ingestUrl = `${effectiveSyncUrl}/v1/ingest`;
        setProvisionedConfig({
          owner: targetClient.cloudUser!.id,
          ingestUrl,
          credential: provisioned.credential,
        });
        if (options.downloadPlist && !isIosDevice()) {
          const plistXml = buildSyncIosShortcutPlist({
            syncServerUrl: effectiveSyncUrl,
            credential: provisioned.credential,
          });
          triggerPlistDownload(plistXml, "raincoat-feed-ingest.shortcut");
          setStatusMessage(
            "公网快捷指令文件已下载（已自动绑定当前账号，旧版已自动失效）。请先在 Mac 终端运行下方签名命令，再隔空投送至 iPhone 打开。",
          );
        } else {
          setStatusMessage(
            "专属配置已生成，旧配置已失效。请在关闭本页前复制，仅供自己使用。",
          );
        }
        await loadShortcutDevices(targetClient);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onCloudAuthExpired?.();
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadShortcutDevices, onCloudAuthExpired],
  );

  const handleProvisionClick = (downloadPlist: boolean) => {
    if (!client.isCloudAuthenticated) {
      onRequestCloudAuth({
        reasonTitle: "登录以启用公网 iOS 快捷指令",
        reasonDetail: downloadPlist
          ? "登录后系统会为你生成已绑定当前账号的快捷指令文件，在 Mac 本地签名后隔空投送给 iPhone 即可使用。"
          : "登录后系统会为你生成个人专属提交地址与认证请求头值，一键复制即可在 iPhone「快捷指令」App 内完成配置。",
        onSuccess: async (nextConfig, _nextUser, nextClient) => {
          await provisionShortcut(nextClient, nextConfig.serverUrl || baseUrl, {
            downloadPlist,
          });
        },
      });
      return;
    }
    void provisionShortcut(client, baseUrl, { downloadPlist });
  };

  const handleDisconnect = async (deviceId: string) => {
    setDisconnectingId(deviceId);
    setError("");
    setStatusMessage("");
    try {
      await client.disconnectDevice(deviceId);
      setProvisionedConfig(null);
      setStatusMessage("已断开该公网快捷指令，旧快捷指令将立即停止生效。");
      await loadShortcutDevices(client);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onCloudAuthExpired?.();
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDisconnectingId(null);
    }
  };

  const copy = async (key: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setError("");
      setCopied(key);
      setTimeout(() => setCopied((cur) => (cur === key ? "" : cur)), 2000);
    } else {
      setError("浏览器未允许自动复制，请长按或选中下方文本手动复制。");
    }
  };

  const activeShortcut = devices[0] ?? null;

  const viaCloud = installMode === "ios_icloud";
  const field = (key: string, title: string, value: string | null) => (
    <div className="shortcut-field">
      <div className="shortcut-field-head">
        <strong>{title}</strong>
        {value && (
          <button type="button" onClick={() => void copy(key, value)}>
            {copied === key ? "已复制 ✓" : "一键复制"}
          </button>
        )}
      </div>
      {value ? (
        <pre className="shortcut-code">{value}</pre>
      ) : (
        <p className="muted">请先在上方生成专属配置。</p>
      )}
    </div>
  );
  const address = field("address", "专属提交地址", manualParams.ingestUrl);
  const steps = [
    {
      title: "新建「收进 Raincoat Feed」",
      hint: "在「快捷指令」点 +，打开详情，开启「在共享表单中显示」，接收文本和 URL。无输入时选「获取剪贴板」。添加「匹配文本」，输入选「快捷指令输入」，粘贴下方规则，再用「从列表中获取项目」取第一项。",
      content: field("regex", "提取链接正则", manualParams.urlMatchRegex),
    },
    {
      title: "添加「获取 URL 内容」",
      hint: "将地址粘贴到 URL 栏，展开选项，方法选 POST。",
      content: address,
    },
    {
      title: "添加标头 Authorization",
      hint: "在「标头」添加一项，键填 Authorization，值粘贴下方完整内容。",
      content: field("header", "认证请求头值", manualParams.authHeaderValue),
    },
    {
      title: "填写请求体并测试",
      hint: "请求体选 JSON，按示例添加 text 和 url 两个文本字段。值分别选择「快捷指令输入」和第 1 步的「来自列表的项目」变量，别填成固定文字。保存后共享一条链接测试。",
      content: field("json", "JSON 模板", manualParams.jsonTemplate),
    },
  ];
  const manual = (
    <section className="shortcut-section">
      <h3>30 秒极简手建 · iPhone 快捷指令</h3>
      <div className="shortcut-step-cards">
        {steps.map(({ title, hint, content }, index) => (
          <div className="shortcut-step-card" key={title}>
            <div className="shortcut-step-head">
              <span className="shortcut-step-badge">第 {index + 1} 步</span>
              <strong>{title}</strong>
            </div>
            <p>{hint}</p>
            {content}
          </div>
        ))}
      </div>
    </section>
  );
  const signing = (
    <section className="shortcut-section">
      <h3>签名并隔空投送给 iPhone</h3>
      <p>
        iOS 15 及以上会拦截未签名文件。请在 Mac
        打开本页下载文件，在「终端」进入下载目录（<code>cd ~/Downloads</code>
        ），再运行下方命令。
      </p>
      {field("sign", "Mac 签名命令", signCmd)}
      <p>
        只将 <code>raincoat-feed-ingest-signed.shortcut</code> 隔空投送到自己的
        iPhone，打开并添加。文件已绑定你的账号，请勿公开分享。
      </p>
    </section>
  );

  return (
    <div className="workflow-content shortcut-panel">
      <p className="muted">
        共享链接或复制后运行快捷指令，内容会先存入云端，等 Mac 上线后自动收录。
      </p>
      {viaCloud && icloudShortcutUrl && (
        <a
          className="primary shortcut-action-link"
          href={icloudShortcutUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          一键添加到 iPhone 快捷指令
        </a>
      )}
      <section className="shortcut-section">
        {activeShortcut && (
          <p>
            已连接「{activeShortcut.deviceName}」。重新生成会让旧配置立即失效。
          </p>
        )}
        <div className="workflow-buttons">
          {(!isIos || !provisionedConfig) && (
            <button
              type="button"
              className={viaCloud ? "" : "primary"}
              disabled={busy || loading || !!disconnectingId}
              onClick={() => handleProvisionClick(!isIos)}
            >
              {busy ? (
                "正在生成…"
              ) : loading ? (
                "检查中…"
              ) : (
                <>
                  {!client.isCloudAuthenticated && "登录并"}
                  {activeShortcut && "重新"}
                  {isIos
                    ? "生成个人专属配置"
                    : "下载快捷指令文件（供 Mac 签名）"}
                </>
              )}
            </button>
          )}
          {activeShortcut && (
            <button
              type="button"
              className="danger-link"
              disabled={busy || !!disconnectingId}
              onClick={() => void handleDisconnect(activeShortcut.id)}
            >
              {disconnectingId ? "断开中…" : "断开连接"}
            </button>
          )}
        </div>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {statusMessage && (
          <p role="status" className="workflow-success">
            {statusMessage}
          </p>
        )}
        {viaCloud && (
          <>
            <p>
              生成后复制个人专属配置，再点上方一键添加。导入时确认提交地址，在第二个「文本」中粘贴个人专属配置。
            </p>
            {field(
              "personal",
              "个人专属配置",
              provisionedConfig?.credential ?? null,
            )}
            {address}
          </>
        )}
      </section>
      {installMode === "ios_manual" ? (
        manual
      ) : (
        <details className="shortcut-details">
          <summary>在 iPhone 上手动创建</summary>
          {manual}
        </details>
      )}
      {isIos ? (
        <details className="shortcut-details">
          <summary>手边有 Mac？下载后签名并隔空投送给 iPhone</summary>
          {signing}
        </details>
      ) : (
        signing
      )}

      {remoteOnlyNote && (
        <p className="muted">
          提示：如需配置完全免云端的局域网直连版，请在 Mac
          本机打开个人阅读室并进入「iOS 快捷指令」。
        </p>
      )}
    </div>
  );
}

export function IosShortcutSettings({ api }: { api: Api }) {
  const [info, setInfo] = useState<IosShortcutInfo | null>(null);
  const [selectedOrigin, setSelectedOrigin] = useState("");
  const [copiedKey, setCopiedKey] = useState("");
  const [error, setError] = useState("");
  const [downloading, setDownloading] = useState(false);

  const isIos = isIosDevice();

  useEffect(() => {
    let live = true;
    void api<IosShortcutInfo>("/settings/ios-shortcut")
      .then((data) => {
        if (!live) return;
        setInfo(data);
        setSelectedOrigin(data.recommendedOrigin ?? "");
      })
      .catch((e) => {
        if (live) setError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [api]);

  const copy = async (key: string, value: string) => {
    const ok = await copyText(value);
    if (ok) {
      setError("");
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((current) => (current === key ? "" : current));
      }, 2000);
    } else {
      setError("浏览器未允许自动复制，请长按或选中下方文本手动复制。");
    }
  };

  const downloadTemplate = async () => {
    if (!info || isIos) return;
    setDownloading(true);
    setError("");
    try {
      const query = selectedOrigin
        ? `?origin=${encodeURIComponent(selectedOrigin)}`
        : "";
      const response = await fetch(
        `/api/settings/ios-shortcut/template${query}`,
      );
      if (!response.ok) {
        const failed = await response.json().catch(() => null);
        throw new Error(failed?.error ?? "模板下载失败");
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = info.templateFilename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDownloading(false);
    }
  };

  if (!info && !error) {
    return (
      <div className="workflow-content">
        <p role="status">正在读取可达的局域网与 Tailscale 地址…</p>
      </div>
    );
  }

  const fallbackPort = info?.listenPort ?? 3737;
  const effectiveOrigin = (
    selectedOrigin || `http://<电脑局域网或Tailscale-IP>:${fallbackPort}`
  ).replace(/\/+$/, "");
  const apiUrl = `${effectiveOrigin}${info?.endpointPath ?? "/api/ingest/url"}`;
  const manualUrl = `${effectiveOrigin}/?topic=manual`;
  const jsonExample = JSON.stringify(
    {
      url: "快捷指令输入",
    },
    null,
    2,
  );
  const curlCommand = `curl -X POST '${apiUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"url":"https://mp.weixin.qq.com/s/替换为真实文章ID"}'`;

  return (
    <div className="workflow-content shortcut-panel">
      <p className="muted">
        局域网 / Tailscale 直连模式完全免登录、零凭证：在微信、小红书、X 等 App
        复制链接或使用系统「共享」菜单，即可直接收录到本机阅读室。
      </p>

      {isIos && (
        <div className="shortcut-info-banner" role="note">
          <strong>提示：iPhone 无法直接打开未签名的快捷指令文件</strong>
          <p>
            苹果 iOS 15+ 会拦截未签名的 <code>.shortcut</code>{" "}
            文件并提示「无法打开」。请直接在 iPhone「快捷指令」App
            内按下方步骤一键复制参数创建，或在 Mac
            打开本页下载后签名再隔空投送。
          </p>
        </div>
      )}

      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}

      {info?.warnings.map((warning, i) => (
        <p key={i} className="shortcut-warning" role="alert">
          {warning}
        </p>
      ))}

      {info && (
        <>
          <section className="shortcut-section">
            <h3>1. 选择手机可达地址（切勿使用 localhost）</h3>
            {info.addresses.length > 0 ? (
              <>
                <label>
                  电脑服务地址（局域网或已有 Tailscale）
                  <select
                    aria-label="选择手机可达地址"
                    value={selectedOrigin}
                    onChange={(e) => setSelectedOrigin(e.target.value)}
                  >
                    {info.addresses.map((addr) => (
                      <option key={addr.origin} value={addr.origin}>
                        {addr.label} · {addr.origin}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="muted">
                  先在 iPhone Safari 打开 <code>{manualUrl}</code>{" "}
                  确认可连通，再配置快捷指令。同一 Wi-Fi
                  选局域网地址，外网场景选 Tailscale 地址。
                </p>
              </>
            ) : (
              <p className="muted">
                请将下方示例中的 <code>{effectiveOrigin}</code>{" "}
                替换为电脑真实的局域网 IP 或 Tailscale IP。
              </p>
            )}
          </section>

          {!isIos ? (
            <section className="shortcut-section">
              <h3>2. 下载快捷指令文件并签名隔空投送给 iPhone</h3>
              <p className="shortcut-warning" role="note">
                苹果 iOS 15+ 要求先在 Mac 终端运行下方{" "}
                <code>shortcuts sign</code> 命令签名，再将签名后的文件隔空投送至
                iPhone 打开（直接传未签名文件会被 iOS 拦截并提示「无法打开」）。
              </p>
              <div className="workflow-buttons">
                <button
                  type="button"
                  className="primary"
                  disabled={downloading || !selectedOrigin}
                  onClick={() => void downloadTemplate()}
                >
                  {downloading
                    ? "正在生成模板…"
                    : `下载快捷指令文件（供 Mac 签名 · ${info.templateFilename}）`}
                </button>
                <button
                  type="button"
                  onClick={() => void copy("signCmd", info.templateSignCommand)}
                >
                  {copiedKey === "signCmd"
                    ? "已复制签名命令 ✓"
                    : "一键复制 Mac 签名命令"}
                </button>
              </div>
              <pre className="shortcut-code">{info.templateSignCommand}</pre>
            </section>
          ) : (
            <section className="shortcut-section">
              <h3>2. iPhone 快捷指令 4 步极简创建</h3>
              <div className="shortcut-step-cards">
                <div className="shortcut-step-card">
                  <div className="shortcut-step-head">
                    <span className="shortcut-step-badge">第 1 步</span>
                    <strong>新建快捷指令并开启共享表单</strong>
                  </div>
                  <p className="muted">
                    在 iPhone「快捷指令」App
                    新建快捷指令，开启「在共享表单中显示」，无输入时选「获取剪贴板」。
                  </p>
                </div>
                <div className="shortcut-step-card">
                  <div className="shortcut-step-head">
                    <span className="shortcut-step-badge">第 2 步</span>
                    <strong>提取链接（可选，推荐）</strong>
                  </div>
                  <p className="muted">
                    添加「匹配文本」（使用下方正则）并取「第一项」；跳过本步也可直接把分享文本传给{" "}
                    <code>url</code> 字段，服务端会自动提取首个有效链接。
                  </p>
                  <div className="shortcut-field">
                    <div className="shortcut-field-head">
                      <strong>提取链接正则</strong>
                      <button
                        type="button"
                        onClick={() => void copy("regex", info.urlMatchRegex)}
                      >
                        {copiedKey === "regex" ? "已复制 ✓" : "一键复制"}
                      </button>
                    </div>
                    <pre className="shortcut-code">{info.urlMatchRegex}</pre>
                  </div>
                </div>
                <div className="shortcut-step-card">
                  <div className="shortcut-step-head">
                    <span className="shortcut-step-badge">第 3 步</span>
                    <strong>添加「获取 URL 内容」（POST JSON）</strong>
                  </div>
                  <p>
                    请求体选 JSON，添加文本字段
                    url，值选择「快捷指令输入」变量。
                  </p>
                  <div className="shortcut-field">
                    <div className="shortcut-field-head">
                      <strong>专属提交地址（POST）</strong>
                      <button
                        type="button"
                        onClick={() => void copy("apiUrl", apiUrl)}
                      >
                        {copiedKey === "apiUrl" ? "已复制 ✓" : "一键复制"}
                      </button>
                    </div>
                    <pre className="shortcut-code">{apiUrl}</pre>
                  </div>
                  <div className="shortcut-field">
                    <div className="shortcut-field-head">
                      <strong>JSON 模板</strong>
                      <button
                        type="button"
                        onClick={() => void copy("json", jsonExample)}
                      >
                        {copiedKey === "json" ? "已复制 ✓" : "一键复制"}
                      </button>
                    </div>
                    <pre className="shortcut-code">{jsonExample}</pre>
                  </div>
                </div>
                <div className="shortcut-step-card">
                  <div className="shortcut-step-head">
                    <span className="shortcut-step-badge">第 4 步</span>
                    <strong>显示结果提醒</strong>
                  </div>
                  <p className="muted">
                    添加「获取词典值」（键填 <code>message</code>
                    ）并接「显示提醒」，完成后即可在各 App 共享收录。
                  </p>
                </div>
              </div>

              <details className="shortcut-details">
                <summary>手边有 Mac？查看 Mac 签名并隔空投送导入方式</summary>
                <div className="shortcut-details-body">
                  <p className="muted">
                    在 Mac 浏览器打开本页下载{" "}
                    <code>{info.templateFilename}</code>，运行下方{" "}
                    <code>shortcuts sign</code> 命令签名后再隔空投送给 iPhone
                    打开。
                  </p>
                  <div className="shortcut-field">
                    <div className="shortcut-field-head">
                      <strong>Mac 本地签名命令</strong>
                      <button
                        type="button"
                        onClick={() =>
                          void copy("signCmd", info.templateSignCommand)
                        }
                      >
                        {copiedKey === "signCmd" ? "已复制 ✓" : "一键复制"}
                      </button>
                    </div>
                    <pre className="shortcut-code">
                      {info.templateSignCommand}
                    </pre>
                  </div>
                </div>
              </details>
            </section>
          )}

          {!isIos && (
            <section className="shortcut-section">
              <h3>3. 手动配置参数（可选）</h3>

              <div className="shortcut-field">
                <div className="shortcut-field-head">
                  <strong>接口地址（POST）</strong>
                  <button
                    type="button"
                    onClick={() => void copy("apiUrl", apiUrl)}
                  >
                    {copiedKey === "apiUrl" ? "已复制 ✓" : "一键复制"}
                  </button>
                </div>
                <pre className="shortcut-code">{apiUrl}</pre>
              </div>

              <div className="shortcut-field">
                <div className="shortcut-field-head">
                  <strong>JSON 请求体字段</strong>
                  <button
                    type="button"
                    onClick={() => void copy("json", jsonExample)}
                  >
                    {copiedKey === "json" ? "已复制 ✓" : "一键复制"}
                  </button>
                </div>
                <pre className="shortcut-code">{jsonExample}</pre>
                <p className="muted">
                  字段 <code>url</code> 传提取出的原始链接（不要 URL
                  编码；即使传入带文案的分享文本，服务端也会自动提取首个有效
                  http/https 链接）。
                </p>
              </div>

              <div className="shortcut-field">
                <div className="shortcut-field-head">
                  <strong>提取链接正则</strong>
                  <button
                    type="button"
                    onClick={() => void copy("regex", info.urlMatchRegex)}
                  >
                    {copiedKey === "regex" ? "已复制 ✓" : "一键复制"}
                  </button>
                </div>
                <pre className="shortcut-code">{info.urlMatchRegex}</pre>
              </div>

              <div className="shortcut-field">
                <div className="shortcut-field-head">
                  <strong>本机联调命令（curl）</strong>
                  <button
                    type="button"
                    onClick={() => void copy("curl", curlCommand)}
                  >
                    {copiedKey === "curl" ? "已复制 ✓" : "一键复制"}
                  </button>
                </div>
                <pre className="shortcut-code">{curlCommand}</pre>
              </div>

              <p className="muted">{info.supportedScope}</p>
            </section>
          )}
        </>
      )}
    </div>
  );
}
