import React, { useEffect, useState } from "react";
import type { IosShortcutInfo } from "../../src/server/ios-shortcut";
import {
  getDefaultSyncUrl,
  normalizeServerUrl,
  type CloudAuthRequest,
  type CloudSyncConfig,
  type FeedApiClient,
} from "./api";
import { copyText, ShortcutTokenIssuer } from "./shortcut-token";
import { Layer, type Api } from "./workflows";

export { ShortcutTokenIssuer } from "./shortcut-token";

type ShortcutChannel = "lan" | "cloud";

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
        reasonTitle: "登录以启用云端 iOS 快捷指令",
        reasonDetail:
          "离家或使用蜂窝网络时，可通过云端同步服务秒速入队（202 Accepted），待 Mac 上线后自动抓取与预译。登录后将立即生成你的云端配置并支持签发 shortcut 令牌。",
        onSuccess: () => {
          setChannel("cloud");
        },
      });
    }
  };

  return (
    <Layer
      title="iOS 快捷指令与提交网页 API"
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
                云端同步（离家 / 公网收录）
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
  const [copied, setCopied] = useState("");
  const baseUrl =
    normalizeServerUrl(serverUrl) || "https://rainpark.cn/pfeed-sync";
  const endpoint = `${baseUrl}/v1/ingest`;
  const payloadSample = JSON.stringify(
    { text: "粘贴的分享文案或链接", topicId: "manual" },
    null,
    2,
  );
  const curlSample = `curl -X POST '${endpoint}' \\\n  -H 'Authorization: Bearer <你的 shortcut 令牌>' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"text":"https://example.com/article","topicId":"manual"}'`;

  const copy = async (key: string, text: string) => {
    if (await copyText(text)) {
      setCopied(key);
      setTimeout(() => setCopied((cur) => (cur === key ? "" : cur)), 2000);
    }
  };

  return (
    <div className="workflow-content shortcut-panel">
      {!client.isCloudAuthenticated && (
        <div className="shortcut-cloud-gate" role="status">
          <p>
            云端公网收录需先登录跨端同步账号，随后可一键签发最小权限的{" "}
            <code>shortcut</code> 令牌。本机局域网直连无需登录。
          </p>
          <button
            type="button"
            className="primary"
            onClick={() =>
              onRequestCloudAuth({
                reasonTitle: "登录以启用云端 iOS 快捷指令",
                reasonDetail:
                  "登录或邀请码注册云端同步账号后，即可签发专用的 shortcut 令牌并使用离家/公网秒入队收录。",
              })
            }
          >
            登录 / 注册云端账号
          </button>
        </div>
      )}

      <section className="shortcut-section">
        <h3>1. 快速签发提交网页 API 令牌（Shortcut Token）</h3>
        <ShortcutTokenIssuer
          client={client}
          serverUrl={baseUrl}
          onRequestCloudAuth={onRequestCloudAuth}
          onCloudAuthExpired={onCloudAuthExpired}
        />
      </section>

      <section className="shortcut-section">
        <h3>2. 云端秒入队接口参数（202 Accepted）</h3>
        <p className="muted">
          使用 <code>shortcut</code> 作用域令牌直接向 Sync Server 投递分享内容，即使 Mac 离线也会立即入队，等本机 Runner 上线自动处理。
        </p>
        <div className="shortcut-field">
          <div className="shortcut-field-head">
            <strong>POST 接口地址</strong>
            <button type="button" onClick={() => void copy("url", endpoint)}>
              {copied === "url" ? "已复制 ✓" : "复制"}
            </button>
          </div>
          <pre className="shortcut-code">{endpoint}</pre>
        </div>
        <div className="shortcut-field">
          <div className="shortcut-field-head">
            <strong>请求头（Header）</strong>
            <button
              type="button"
              onClick={() =>
                void copy("header", "Authorization: Bearer <你的 shortcut 令牌>")
              }
            >
              {copied === "header" ? "已复制 ✓" : "复制"}
            </button>
          </div>
          <pre className="shortcut-code">
            Authorization: Bearer &lt;你的 shortcut 令牌&gt;{"\n"}
            Content-Type: application/json
          </pre>
        </div>
        <div className="shortcut-field">
          <div className="shortcut-field-head">
            <strong>请求体（JSON）</strong>
            <button
              type="button"
              onClick={() => void copy("body", payloadSample)}
            >
              {copied === "body" ? "已复制 ✓" : "复制"}
            </button>
          </div>
          <pre className="shortcut-code">{payloadSample}</pre>
        </div>
        <div className="shortcut-field">
          <div className="shortcut-field-head">
            <strong>外部调用示例（curl）</strong>
            <button
              type="button"
              onClick={() => void copy("curl", curlSample)}
            >
              {copied === "curl" ? "已复制 ✓" : "复制"}
            </button>
          </div>
          <pre className="shortcut-code">{curlSample}</pre>
        </div>
      </section>

      <section className="shortcut-section">
        <h3>3. iOS 快捷指令简明配置</h3>
        <ol className="shortcut-steps">
          <li>
            新建快捷指令并开启<strong>在共享表单中显示</strong>，接收{" "}
            <strong>URL、文本、Safari 网页、文章</strong>，无输入时<strong>获取剪贴板</strong>。
          </li>
          <li>
            添加<strong>获取 URL 内容</strong>：地址填 <code>{endpoint}</code>，方法选{" "}
            <strong>POST</strong>，标头添加 <code>Authorization</code> ={" "}
            <code>Bearer &lt;上方签发的 Shortcut Token&gt;</code> 与{" "}
            <code>Content-Type</code> = <code>application/json</code>。
          </li>
          <li>
            请求体选 <strong>JSON</strong>，添加文本字段 <code>text</code> = 共享内容或剪贴板文本（服务端自动提取首个有效链接并秒返{" "}
            <code>202 Accepted</code>）。
          </li>
        </ol>
      </section>

      {remoteOnlyNote && (
        <p className="muted">
          提示：如需配置局域网免云端直连，请在 Mac 本机打开个人阅读室并进入「iOS 快捷指令」。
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
      const token = sessionStorage.getItem("pfeed-token");
      const query = selectedOrigin
        ? `?origin=${encodeURIComponent(selectedOrigin)}`
        : "";
      const response = await fetch(
        `/api/settings/ios-shortcut/template${query}`,
        {
          headers: token ? { "X-PFeed-Token": token } : {},
        },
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
  const authHeaderLine = info?.authRequired
    ? "X-PFeed-Token: <你的访问令牌>"
    : "（当前未开启访问令牌；若已开启请加 X-PFeed-Token: <你的访问令牌>）";
  const curlCommand = info?.authRequired
    ? `curl -X POST '${apiUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -H 'X-PFeed-Token: <你的访问令牌>' \\\n  -d '{"url":"https://mp.weixin.qq.com/s/替换为真实文章ID"}'`
    : `curl -X POST '${apiUrl}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"url":"https://mp.weixin.qq.com/s/替换为真实文章ID"}'`;

  return (
    <div className="workflow-content shortcut-panel">
      <p className="muted">
        在微信、小红书、X 等 App 复制链接或使用系统「共享」菜单，运行同一套 iOS
        快捷指令即可直接收录，随后可点开文章或回到 Web「手动收录·待精读」阅读。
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
            <h3>2. API 接入参数（可一键复制）</h3>

            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>接口地址（URL）</strong>
                <button onClick={() => void copy("apiUrl", apiUrl)}>
                  {copiedKey === "apiUrl" ? "已复制 ✓" : "复制"}
                </button>
              </div>
              <pre className="shortcut-code">{apiUrl}</pre>
            </div>

            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>请求方法与请求头（Headers）</strong>
                <button
                  onClick={() =>
                    void copy(
                      "headers",
                      info.authRequired
                        ? "Content-Type: application/json\nX-PFeed-Token: <你的访问令牌>"
                        : "Content-Type: application/json",
                    )
                  }
                >
                  {copiedKey === "headers" ? "已复制 ✓" : "复制"}
                </button>
              </div>
              <pre className="shortcut-code">
                {`Method: ${info.method}\nContent-Type: ${info.contentType}\n${authHeaderLine}`}
              </pre>
              <p className="muted">
                {info.authRequired
                  ? "服务端已开启访问令牌（PFEED_ACCESS_TOKEN）。请通过请求头 X-PFeed-Token 或 Authorization: Bearer <你的访问令牌> 传递；令牌不会写入链接、模板或页面。"
                  : "服务端当前未开启访问令牌，局域网/Tailscale 可免鉴权。如后续设置 PFEED_ACCESS_TOKEN，请在快捷指令请求头中添加 X-PFeed-Token（或 Authorization: Bearer <令牌>），切勿拼进 URL。"}
              </p>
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
                传提取出的原始链接（不要 URL 编码，保留原参数；即使传入带文案的分享文本，服务端也会提取首个有效
                http/https 链接）。可选字段：<code>topicId</code>（默认{" "}
                <code>manual</code>）、<code>note</code>（阅读备注）。
              </p>
            </div>

            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>提取首个有效 HTTP(S) 链接正则（匹配文本用）</strong>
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
          </section>

          <section className="shortcut-section">
            <h3>3. iPhone 原生快捷指令配置步骤（共享菜单 + 复制后运行共用）</h3>
            <ol className="shortcut-steps">
              <li>
                打开 iPhone「快捷指令」App，新建快捷指令并命名为{" "}
                <strong>收进 Raincoat Feed</strong>。点底部信息图标{" "}
                <code>i</code>，打开<strong>在共享表单中显示</strong>
                ；顶部「接收」选 <strong>URL、文本、Safari 网页、文章</strong>
                ，下方「如果没有输入」选 <strong>获取剪贴板</strong>。
              </li>
              <li>
                添加动作 <strong>如果</strong>：条件设为「快捷指令输入」
                <strong>没有任何值</strong> → 内部添加{" "}
                <strong>获取剪贴板</strong>；<strong>否则</strong> →{" "}
                添加 <strong>文本</strong> 并填入「快捷指令输入」；
                <strong>结束如果</strong>（确保复制后直接点图标与共享菜单共用同一套流程）。
              </li>
              <li>
                添加动作 <strong>匹配文本</strong>：文本选上一步「如果的结果」，正则表达式粘贴上方复制的{" "}
                <code>https?://...</code>；再添加{" "}
                <strong>从列表中获取项目</strong>，选{" "}
                <strong>第一项</strong>。接着加 <strong>如果</strong>
                「来自列表的项目」没有任何值 → <strong>显示提醒</strong>
                （标题「未找到链接」，内容「共享内容或剪贴板中没有有效的
                http/https 链接」）→ <strong>停止此快捷指令</strong> →{" "}
                <strong>结束如果</strong>。
              </li>
              <li>
                添加动作 <strong>获取 URL 内容</strong>：URL 粘贴上方接口地址{" "}
                <code>{apiUrl}</code>；展开「显示更多」，方法选{" "}
                <strong>POST</strong>；标头添加{" "}
                <code>Content-Type</code> = <code>application/json</code>
                {info.authRequired
                  ? "，以及 X-PFeed-Token = <你的访问令牌>"
                  : "（若启用令牌则再加 X-PFeed-Token）"}
                ；请求体选 <strong>JSON</strong>，添加文本字段{" "}
                <code>url</code> = 第 3 步的「来自列表的项目」（
                <strong>不要</strong> URL 编码）。
              </li>
              <li>
                解析结果并跳转：连续添加 4 个 <strong>获取词典值</strong>
                ，输入都选第 4 步「URL 的内容」，键分别填{" "}
                <code>itemUrl</code>、<code>manualUrl</code>、
                <code>message</code>、<code>error</code>。添加{" "}
                <strong>如果</strong> <code>itemUrl</code> 有任何值 →{" "}
                <strong>从菜单中选取</strong>（提示填{" "}
                <code>message</code>
                ，自动区分「已收录」和「重复链接，已恢复未读」），三个菜单项分别为：
                <strong>打开这篇文章</strong>（接「打开 URL」
                <code>itemUrl</code>）、<strong>打开待精读列表</strong>
                （接「打开 URL」<code>manualUrl</code>）、<strong>完成</strong>
                。
              </li>
              <li>
                在 <strong>否则</strong> 分支内再加 <strong>如果</strong>{" "}
                <code>error</code> 有任何值 → <strong>显示提醒</strong>
                （标题「收录失败」，内容填 <code>error</code>）；
                <strong>否则</strong> → <strong>显示提醒</strong>
                （提示无法连接电脑服务，请检查服务是否在线及局域网/Tailscale
                连通性）。失败时绝不误报成功。
              </li>
            </ol>
            <details className="shortcut-details">
              <summary>查看 API 返回字段说明</summary>
              <ul>
                {Object.entries(info.responseFields).map(([field, desc]) => (
                  <li key={field}>
                    <code>{field}</code>：{desc}
                  </li>
                ))}
              </ul>
            </details>
          </section>

          <section className="shortcut-section">
            <h3>4. 可选：下载本地未签名快捷指令模板</h3>
            <p className="muted">{info.templateSigningNote}</p>
            <div className="workflow-buttons">
              <button
                className="primary"
                disabled={downloading || !selectedOrigin}
                onClick={() => void downloadTemplate()}
              >
                {downloading
                  ? "正在生成模板…"
                  : `下载未签名模板（${info.templateFilename}）`}
              </button>
              <button
                onClick={() => void copy("signCmd", info.templateSignCommand)}
              >
                {copiedKey === "signCmd" ? "已复制签名命令 ✓" : "复制 Mac 签名命令"}
              </button>
            </div>
            <pre className="shortcut-code">{info.templateSignCommand}</pre>
            <p className="muted">{info.supportedScope}</p>
          </section>
        </>
      )}
    </div>
  );
}
