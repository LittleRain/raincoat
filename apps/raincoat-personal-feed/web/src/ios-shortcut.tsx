import React, { useCallback, useEffect, useState } from "react";
import type { IosShortcutInfo } from "../../src/server/ios-shortcut";
import { buildSyncIosShortcutPlist } from "../../src/shared/shortcut-plist";
import {
  ApiError,
  formatMinutesAgo,
  getDefaultSyncUrl,
  normalizeServerUrl,
  type CloudAuthRequest,
  type CloudSyncConfig,
  type ConnectedDevice,
  type FeedApiClient,
} from "./api";
import { copyText } from "./clipboard";
import { Layer, type Api } from "./workflows";

type ShortcutChannel = "lan" | "cloud";

function triggerPlistDownload(plistXml: string, filename: string): void {
  const blob = new Blob([plistXml], {
    type: "application/x-apple-shortcut;charset=utf-8",
  });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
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
          "离家或使用蜂窝网络时，可通过云端队列随时随地秒速收录，待 Mac 上线后自动抓取与预译。登录后即可一键生成已绑定当前账号的快捷指令。",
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
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  const baseUrl =
    normalizeServerUrl(serverUrl) || "https://rainpark.cn/pfeed-sync";
  const signCmd =
    "shortcuts sign --mode people-who-know-me -i raincoat-feed-cloud.shortcut -o raincoat-feed-cloud-signed.shortcut";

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

  const provisionAndDownload = useCallback(
    async (targetClient: FeedApiClient, targetServerUrl: string) => {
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
        const plistXml = buildSyncIosShortcutPlist({
          syncServerUrl: effectiveSyncUrl,
          credential: provisioned.credential,
        });
        triggerPlistDownload(plistXml, "raincoat-feed-cloud.shortcut");
        setStatusMessage(
          "公网快捷指令已生成并开始下载（已自动绑定你的账号，旧版快捷指令已自动失效）。",
        );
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

  const handleGenerateClick = () => {
    if (!client.isCloudAuthenticated) {
      onRequestCloudAuth({
        reasonTitle: "登录以生成公网 iOS 快捷指令",
        reasonDetail:
          "登录后系统会自动为你的账号生成专用的公网快捷指令文件，无需手动填写任何凭证。",
        onSuccess: async (nextConfig, _nextUser, nextClient) => {
          await provisionAndDownload(
            nextClient,
            nextConfig.serverUrl || baseUrl,
          );
        },
      });
      return;
    }
    void provisionAndDownload(client, baseUrl);
  };

  const handleDisconnect = async (deviceId: string) => {
    setDisconnectingId(deviceId);
    setError("");
    setStatusMessage("");
    try {
      await client.disconnectDevice(deviceId);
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
    if (await copyText(text)) {
      setCopied(key);
      setTimeout(() => setCopied((cur) => (cur === key ? "" : cur)), 2000);
    }
  };

  const activeShortcut = devices[0] ?? null;

  return (
    <div className="workflow-content shortcut-panel">
      <p className="muted">
        在手机任意 App 点「共享」或复制链接后运行公网快捷指令，即使不在家或 Mac 关机也会立即入队，等 Mac 上线后自动完成抓取、转写与双语预译。
      </p>

      {!client.isCloudAuthenticated ? (
        <div className="shortcut-cloud-gate" role="status">
          <p>
            公网/离家版需要登录账号以绑定你的个人云端队列；登录后一键生成已自动绑定的{" "}
            <code>.shortcut</code> 文件，全程无需手动配置凭证。
          </p>
          <button
            type="button"
            className="primary"
            onClick={handleGenerateClick}
          >
            登录并生成公网快捷指令
          </button>
        </div>
      ) : (
        <section className="shortcut-section">
          <div className="shortcut-ready-card">
            <div className="shortcut-ready-head">
              <div>
                <span
                  className={`status-badge ${activeShortcut ? "status-processing" : "status-queued"}`}
                >
                  {loading
                    ? "检查中…"
                    : activeShortcut
                      ? "公网快捷指令已就绪"
                      : "尚未生成公网快捷指令"}
                </span>
                <h3>
                  {activeShortcut
                    ? activeShortcut.deviceName || "iOS 公网快捷指令"
                    : "一键生成绑定当前账号的快捷指令"}
                </h3>
                {activeShortcut && (
                  <p className="muted">
                    {activeShortcut.lastUsedAt
                      ? `最近使用：${formatMinutesAgo(activeShortcut.lastUsedAt)}`
                      : `创建于：${formatMinutesAgo(activeShortcut.createdAt)}`}
                  </p>
                )}
              </div>
            </div>
            <p className="muted">
              云端收录服务：<code>{baseUrl}</code>（账号认证信息由系统自动托管并写入下载的快捷指令文件，重新生成会自动作废旧版本）。
            </p>
            <div className="workflow-buttons">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={handleGenerateClick}
              >
                {busy
                  ? "正在生成…"
                  : activeShortcut
                    ? "重新生成并下载快捷指令"
                    : "一键生成并下载快捷指令"}
              </button>
              {activeShortcut && (
                <button
                  type="button"
                  className="danger-link"
                  disabled={disconnectingId === activeShortcut.id}
                  onClick={() => void handleDisconnect(activeShortcut.id)}
                >
                  {disconnectingId === activeShortcut.id
                    ? "断开中…"
                    : "断开连接"}
                </button>
              )}
            </div>
          </div>
        </section>
      )}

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

      <section className="shortcut-section">
        <h3>导入到 iPhone 的步骤</h3>
        <ol className="shortcut-steps">
          <li>
            点击上方按钮下载已绑定当前账号的{" "}
            <code>raincoat-feed-cloud.shortcut</code> 文件（不经 iCloud 中转）。
          </li>
          <li>
            因 iOS 15+ 禁止直接导入未签名文件，请在 Mac 终端执行下方本地签名命令后，通过隔空投送（AirDrop）发给 iPhone 并点「添加快捷指令」。
          </li>
          <li>
            在微信、小红书、X 或小宇宙点击「共享 → 收进 Raincoat Feed」（或复制链接后直接点快捷指令图标），即可秒速入队。
          </li>
        </ol>
        <div className="shortcut-field">
          <div className="shortcut-field-head">
            <strong>Mac 本地签名命令</strong>
            <button type="button" onClick={() => void copy("sign", signCmd)}>
              {copied === "sign" ? "已复制 ✓" : "复制"}
            </button>
          </div>
          <pre className="shortcut-code">{signCmd}</pre>
        </div>
      </section>

      {remoteOnlyNote && (
        <p className="muted">
          提示：如需配置完全免云端的局域网直连版，请在 Mac 本机打开个人阅读室并进入「iOS 快捷指令」。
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
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((current) => (current === key ? "" : current));
      }, 2000);
    } else {
      setError("浏览器未允许自动复制，请手动选中文本复制。");
    }
  };

  const downloadTemplate = async () => {
    if (!info) return;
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
      URL.revokeObjectURL(objectUrl);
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
      url: "https://mp.weixin.qq.com/s/替换为真实文章ID",
    },
    null,
    2,
  );
  const curlCommand = `curl -X POST '${apiUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"url":"https://mp.weixin.qq.com/s/替换为真实文章ID"}'`;

  return (
    <div className="workflow-content shortcut-panel">
      <p className="muted">
        局域网 / Tailscale 直连模式完全免登录、零凭证：在微信、小红书、X 等 App 复制链接或使用系统「共享」菜单，即可直接收录到本机阅读室。
      </p>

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
                  先在 iPhone Safari 打开{" "}
                  <code>{manualUrl}</code>{" "}
                  确认可连通，再配置快捷指令。同一 Wi-Fi 选局域网地址，外网场景选
                  Tailscale 地址。
                </p>
              </>
            ) : (
              <p className="muted">
                请将下方示例中的 <code>{effectiveOrigin}</code>{" "}
                替换为电脑真实的局域网 IP 或 Tailscale IP。
              </p>
            )}
          </section>

          <section className="shortcut-section">
            <h3>2. 一键下载局域网快捷指令模板</h3>
            <p className="muted">{info.templateSigningNote}</p>
            <div className="workflow-buttons">
              <button
                className="primary"
                disabled={downloading || !selectedOrigin}
                onClick={() => void downloadTemplate()}
              >
                {downloading
                  ? "正在生成模板…"
                  : `下载局域网模板（${info.templateFilename}）`}
              </button>
              <button
                onClick={() => void copy("signCmd", info.templateSignCommand)}
              >
                {copiedKey === "signCmd" ? "已复制签名命令 ✓" : "复制 Mac 签名命令"}
              </button>
            </div>
            <pre className="shortcut-code">{info.templateSignCommand}</pre>
          </section>

          <section className="shortcut-section">
            <h3>3. 手动配置参数（可选）</h3>

            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>接口地址（POST）</strong>
                <button onClick={() => void copy("apiUrl", apiUrl)}>
                  {copiedKey === "apiUrl" ? "已复制 ✓" : "复制"}
                </button>
              </div>
              <pre className="shortcut-code">{apiUrl}</pre>
            </div>

            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>JSON 请求体字段</strong>
                <button onClick={() => void copy("json", jsonExample)}>
                  {copiedKey === "json" ? "已复制 ✓" : "复制"}
                </button>
              </div>
              <pre className="shortcut-code">{jsonExample}</pre>
              <p className="muted">
                字段 <code>url</code>{" "}
                传提取出的原始链接（不要 URL 编码；即使传入带文案的分享文本，服务端也会自动提取首个有效 http/https 链接）。
              </p>
            </div>

            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>提取链接正则</strong>
                <button
                  onClick={() => void copy("regex", info.urlMatchRegex)}
                >
                  {copiedKey === "regex" ? "已复制 ✓" : "复制"}
                </button>
              </div>
              <pre className="shortcut-code">{info.urlMatchRegex}</pre>
            </div>

            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>本机联调命令（curl）</strong>
                <button onClick={() => void copy("curl", curlCommand)}>
                  {copiedKey === "curl" ? "已复制 ✓" : "复制"}
                </button>
              </div>
              <pre className="shortcut-code">{curlCommand}</pre>
            </div>

            <p className="muted">{info.supportedScope}</p>
          </section>
        </>
      )}
    </div>
  );
}
