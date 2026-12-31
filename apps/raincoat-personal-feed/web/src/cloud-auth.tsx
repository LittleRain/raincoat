import React, { useState } from "react";
import {
  getDefaultSyncUrl,
  normalizeServerUrl,
  saveConnectionConfig,
  type FeedApiClient,
  type SyncConnectionConfig,
} from "./api";

type AuthTab = "register" | "login";

export function CloudAuthCard({
  client,
  connection,
  initialNotice,
  onAuthenticated,
  onSwitchToLocal,
  onOpenSettings,
}: {
  client: FeedApiClient;
  connection: SyncConnectionConfig;
  initialNotice?: string;
  onAuthenticated: (
    next: SyncConnectionConfig,
    meta: { isNewAccount: boolean; userHandle: string; displayName: string },
  ) => void;
  onSwitchToLocal: () => void;
  onOpenSettings: () => void;
}) {
  const defaultUrl = connection.serverUrl || getDefaultSyncUrl();
  const [authTab, setAuthTab] = useState<AuthTab>("register");
  const [serverUrl, setServerUrl] = useState(defaultUrl);
  const [editingServer, setEditingServer] = useState(!defaultUrl);

  // Tab 1: Invite registration
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [inviteCode, setInviteCode] = useState("");

  // Tab 2: Existing token login
  const [clientToken, setClientToken] = useState("");
  const [showToken, setShowToken] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submitRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    const cleanUrl = normalizeServerUrl(serverUrl);
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      setEditingServer(true);
      setError("请填写有效的同步服务地址（以 http:// 或 https:// 开头）");
      return;
    }
    setBusy(true);
    try {
      const reg = await client.registerCloudAccount({
        serverUrl: cleanUrl,
        handle,
        displayName,
        inviteCode,
        tokenLabel: "rainpark-web",
      });
      const saved = saveConnectionConfig({
        mode: "cloud",
        serverUrl: reg.serverUrl,
        clientToken: reg.token.raw_token,
      });
      onAuthenticated(saved, {
        isNewAccount: true,
        userHandle: reg.user.handle,
        displayName: reg.user.display_name || reg.user.handle,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitTokenLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    const cleanUrl = normalizeServerUrl(serverUrl);
    const trimmedToken = clientToken.trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      setEditingServer(true);
      setError("请填写有效的同步服务地址（以 http:// 或 https:// 开头）");
      return;
    }
    if (!trimmedToken) {
      setError("请输入云端 Client Token");
      return;
    }
    setBusy(true);
    try {
      const check = await client.testCloudConnection(cleanUrl, trimmedToken);
      if (check.tokenScope !== "client") {
        setError(
          `当前令牌作用域为「${check.tokenScope}」，Web 阅读室登录需要 client 作用域令牌。`,
        );
        return;
      }
      const saved = saveConnectionConfig({
        mode: "cloud",
        serverUrl: cleanUrl,
        clientToken: trimmedToken,
      });
      onAuthenticated(saved, {
        isNewAccount: false,
        userHandle: check.userHandle,
        displayName: check.displayName || check.userHandle,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="token-overlay cloud-auth-overlay">
      <section
        className="token-form cloud-auth-card"
        role="dialog"
        aria-modal="true"
        aria-label="登录或邀请码注册"
      >
        <div className="edition">RAINPARK PERSONAL FEED</div>
        <h2>登录 / 邀请码注册</h2>
        <p className="muted">
          登录后可查看自己的全部 Feed 与精读笔记，并签发提交网页 API 令牌供 iOS 快捷指令调用。
        </p>

        {initialNotice && (
          <p className="shortcut-warning" role="status">
            {initialNotice}
          </p>
        )}

        <div className="cloud-auth-server">
          {!editingServer && serverUrl ? (
            <div className="cloud-auth-server-row">
              <span>
                同步服务：<code>{serverUrl}</code>
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditingServer(true)}
              >
                修改
              </button>
            </div>
          ) : (
            <label>
              同步服务地址（Sync Server URL）
              <input
                type="url"
                required
                placeholder="https://rainpark.cn/pfeed-sync"
                value={serverUrl}
                disabled={busy}
                onChange={(e) => setServerUrl(e.target.value)}
              />
            </label>
          )}
        </div>

        <div
          className="segments cloud-auth-tabs"
          role="tablist"
          aria-label="云端登录方式"
        >
          <button
            type="button"
            role="tab"
            aria-selected={authTab === "register"}
            className={authTab === "register" ? "selected" : ""}
            disabled={busy}
            onClick={() => {
              setAuthTab("register");
              setError("");
            }}
          >
            邀请码注册
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={authTab === "login"}
            className={authTab === "login" ? "selected" : ""}
            disabled={busy}
            onClick={() => {
              setAuthTab("login");
              setError("");
            }}
          >
            已有 Token 登录
          </button>
        </div>

        {authTab === "register" ? (
          <form onSubmit={submitRegister} className="cloud-auth-form">
            <label>
              邮箱 / 账号名
              <input
                type="text"
                required
                autoComplete="username"
                placeholder="例如 alice@rainpark.cn 或 alice"
                value={handle}
                disabled={busy}
                onChange={(e) => setHandle(e.target.value)}
              />
            </label>
            <label>
              显示名（可选）
              <input
                type="text"
                autoComplete="name"
                placeholder="例如 Alice"
                value={displayName}
                disabled={busy}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </label>
            <label>
              邀请码
              <input
                type="text"
                required
                autoComplete="off"
                placeholder="PFEED-XXXX-XXXX"
                value={inviteCode}
                disabled={busy}
                onChange={(e) => setInviteCode(e.target.value)}
              />
            </label>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="primary cloud-auth-submit" disabled={busy}>
              {busy ? "正在注册并登录…" : "注册并进入阅读室"}
            </button>
          </form>
        ) : (
          <form onSubmit={submitTokenLogin} className="cloud-auth-form">
            <label>
              Client Token（scope: client）
              <div className="token-input-row">
                <input
                  type={showToken ? "text" : "password"}
                  required
                  autoComplete="off"
                  placeholder="pfs_cli_..."
                  value={clientToken}
                  disabled={busy}
                  onChange={(e) => setClientToken(e.target.value)}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setShowToken((v) => !v)}
                >
                  {showToken ? "隐藏" : "显示"}
                </button>
              </div>
            </label>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="primary cloud-auth-submit" disabled={busy}>
              {busy ? "正在验证连通性…" : "验证并进入阅读室"}
            </button>
          </form>
        )}

        <p className="cloud-auth-privacy muted">
          Client Token 仅保存于当前浏览器 localStorage；注册后可在「iOS 快捷指令」或「设置」中单独签发提交网页 API 令牌。
        </p>

        <div className="cloud-auth-footer">
          <button type="button" disabled={busy} onClick={onSwitchToLocal}>
            改用纯本地模式
          </button>
          <button type="button" disabled={busy} onClick={onOpenSettings}>
            高级连接设置
          </button>
        </div>
      </section>
    </div>
  );
}
