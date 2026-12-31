import React, { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  formatMinutesAgo,
  normalizeServerUrl,
  type CloudAuthRequest,
  type CloudTokenMetadata,
  type FeedApiClient,
  type IssuedCloudToken,
} from "./api";

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* Fall back for non-HTTPS LAN origins */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function ShortcutTokenIssuer({
  client,
  serverUrl,
  compact = false,
  onIssued,
  onRequestCloudAuth,
  onCloudAuthExpired,
}: {
  client: FeedApiClient;
  serverUrl: string;
  compact?: boolean;
  onIssued?: (token: IssuedCloudToken | null) => void;
  onRequestCloudAuth?: (request: CloudAuthRequest) => void;
  onCloudAuthExpired?: () => void;
}) {
  const [label, setLabel] = useState("iPhone 快捷指令");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [issuedToken, setIssuedToken] = useState<IssuedCloudToken | null>(null);
  const [existingTokens, setExistingTokens] = useState<CloudTokenMetadata[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const baseUrl =
    normalizeServerUrl(serverUrl) || "https://rainpark.cn/pfeed-sync";
  const endpoint = `${baseUrl}/v1/ingest`;

  const loadTokens = useCallback(async (targetClient: FeedApiClient) => {
    if (!targetClient.isCloudAuthenticated) {
      setExistingTokens([]);
      return;
    }
    setLoadingList(true);
    try {
      const all = await targetClient.listCloudTokens();
      setExistingTokens(
        all.filter((t) => t.scope === "shortcut" && !t.revoked_at),
      );
    } catch {
      /* Ignore non-fatal list failures */
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    void loadTokens(client);
  }, [client, loadTokens]);

  const copy = async (key: string, text: string) => {
    if (await copyText(text)) {
      setCopied(key);
      setTimeout(() => setCopied((cur) => (cur === key ? "" : cur)), 2000);
    } else {
      setError("浏览器未允许自动复制，请手动选中复制。");
    }
  };

  const issueWithClient = useCallback(
    async (targetClient: FeedApiClient, tokenLabel: string) => {
      setBusy(true);
      setError("");
      try {
        const created = await targetClient.createCloudToken({
          scope: "shortcut",
          label: tokenLabel.trim() || "iPhone 快捷指令",
        });
        setIssuedToken(created);
        onIssued?.(created);
        await loadTokens(targetClient);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onCloudAuthExpired?.();
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadTokens, onIssued, onCloudAuthExpired],
  );

  const issue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client.isCloudAuthenticated) {
      if (onRequestCloudAuth) {
        const currentLabel = label;
        onRequestCloudAuth({
          reasonTitle: "登录以签发云端 Shortcut Token",
          reasonDetail:
            "签发公网 iOS 快捷指令专用的 shortcut 令牌需要先连接云端同步账号；登录成功后将立即自动签发（明文仅展示一次，绝不写入 localStorage）。",
          onSuccess: async (_nextConfig, nextClient) => {
            await issueWithClient(nextClient, currentLabel);
          },
        });
      } else {
        setError("请先登录云端账号后再签发 Shortcut Token。");
      }
      return;
    }
    await issueWithClient(client, label);
  };

  const revoke = async (tokenId: string) => {
    setRevokingId(tokenId);
    setError("");
    try {
      await client.revokeCloudToken(tokenId);
      if (issuedToken?.id === tokenId) {
        setIssuedToken(null);
        onIssued?.(null);
      }
      await loadTokens(client);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onCloudAuthExpired?.();
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="shortcut-issuer">
      <p className="muted">
        <code>shortcut</code> 令牌拥有最小权限：仅允许调用{" "}
        <code>POST {endpoint}</code> 提交网页或分享文案及查询队列状态，无法读取你的笔记或冒充 Mac Runner。
      </p>

      <form className="shortcut-issue-form" onSubmit={(e) => void issue(e)}>
        <input
          type="text"
          aria-label="Shortcut 令牌备注"
          placeholder="备注（如 iPhone 快捷指令 / 浏览器插件）"
          value={label}
          maxLength={64}
          disabled={busy}
          onChange={(e) => setLabel(e.target.value)}
        />
        <button type="submit" className="primary" disabled={busy}>
          {busy
            ? "签发中…"
            : client.isCloudAuthenticated
              ? "签发 Shortcut Token"
              : "登录并签发 Shortcut Token"}
        </button>
      </form>

      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}

      {issuedToken && (
        <div className="one-time-token-box" role="status">
          <div className="one-time-token-head">
            <strong>一次性 Shortcut Token（仅显示这一次）</strong>
            <button
              type="button"
              onClick={() => {
                setIssuedToken(null);
                onIssued?.(null);
              }}
            >
              我已复制并隐藏
            </button>
          </div>
          <p className="shortcut-warning">
            安全提示：此明文令牌<strong>绝不写入 localStorage</strong>，关闭弹窗或刷新页面后无法再次查看，请立即复制到 iOS 快捷指令或外部调用方。
          </p>
          <div className="shortcut-field">
            <div className="shortcut-field-head">
              <strong>Shortcut Token 明文</strong>
              <button
                type="button"
                onClick={() => void copy("rawToken", issuedToken.raw_token)}
              >
                {copied === "rawToken" ? "已复制 ✓" : "复制令牌"}
              </button>
            </div>
            <pre className="shortcut-code">{issuedToken.raw_token}</pre>
          </div>
          <div className="shortcut-field">
            <div className="shortcut-field-head">
              <strong>Authorization 请求头</strong>
              <button
                type="button"
                onClick={() =>
                  void copy(
                    "authHeader",
                    `Authorization: Bearer ${issuedToken.raw_token}`,
                  )
                }
              >
                {copied === "authHeader" ? "已复制 ✓" : "复制 Header"}
              </button>
            </div>
            <pre className="shortcut-code">
              Authorization: Bearer {issuedToken.raw_token}
            </pre>
          </div>
          {!compact && (
            <div className="shortcut-field">
              <div className="shortcut-field-head">
                <strong>快速验证命令（curl）</strong>
                <button
                  type="button"
                  onClick={() =>
                    void copy(
                      "curlWithToken",
                      `curl -X POST '${endpoint}' \\\n  -H 'Authorization: Bearer ${issuedToken.raw_token}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"text":"https://example.com/article","topicId":"manual"}'`,
                    )
                  }
                >
                  {copied === "curlWithToken" ? "已复制 ✓" : "复制 curl"}
                </button>
              </div>
              <pre className="shortcut-code">
                {`curl -X POST '${endpoint}' \\\n  -H 'Authorization: Bearer ${issuedToken.raw_token}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"text":"https://example.com/article","topicId":"manual"}'`}
              </pre>
            </div>
          )}
        </div>
      )}

      {client.isCloudAuthenticated && !loadingList && existingTokens.length > 0 && (
        <div className="shortcut-token-list">
          <div className="shortcut-token-list-head">
            <span>
              已签发的 Shortcut 令牌（仅展示前缀，共 {existingTokens.length} 个）
            </span>
          </div>
          <ul>
            {existingTokens.map((t) => (
              <li key={t.id}>
                <div className="shortcut-token-meta">
                  <strong>{t.label || "未命名"}</strong>
                  <code>{t.token_prefix}…</code>
                  <span className="muted">
                    {t.last_used_at
                      ? `最近使用 ${formatMinutesAgo(t.last_used_at)}`
                      : `创建于 ${formatMinutesAgo(t.created_at)}`}
                  </span>
                </div>
                <button
                  type="button"
                  className="danger-link"
                  disabled={revokingId === t.id}
                  onClick={() => void revoke(t.id)}
                >
                  {revokingId === t.id ? "吊销中…" : "吊销"}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
