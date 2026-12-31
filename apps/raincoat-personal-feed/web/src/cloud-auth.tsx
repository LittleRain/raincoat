import React, { useEffect, useState } from "react";
import {
  getDefaultSyncUrl,
  normalizeServerUrl,
  saveCloudSyncConfig,
  type AuthProvidersInfo,
  type CloudAccountInfo,
  type CloudSyncConfig,
  type FeedApiClient,
} from "./api";

type AuthTab = "login" | "register";

export function CloudAuthCard({
  client,
  cloudConfig,
  reasonTitle,
  reasonDetail,
  initialNotice,
  initialTab = "login",
  canDismiss = true,
  onAuthenticated,
  onDismiss,
}: {
  client: FeedApiClient;
  cloudConfig: CloudSyncConfig;
  reasonTitle?: string;
  reasonDetail?: string;
  initialNotice?: string;
  initialTab?: AuthTab;
  canDismiss?: boolean;
  onAuthenticated: (
    next: CloudSyncConfig,
    meta: { isNewAccount: boolean; user: CloudAccountInfo },
  ) => void;
  onDismiss?: () => void;
}) {
  const defaultUrl = cloudConfig.serverUrl || getDefaultSyncUrl();
  const [authTab, setAuthTab] = useState<AuthTab>(initialTab);
  const [serverUrl, setServerUrl] = useState(defaultUrl);
  const [editingServer, setEditingServer] = useState(!defaultUrl);
  const [providers, setProviders] = useState<AuthProvidersInfo>({
    usernamePassword: true,
    inviteRequired: true,
    wechat: { enabled: false, mode: "qrconnect" },
  });
  const [wechatHint, setWechatHint] = useState("");

  // Shared / Login fields
  const [loginUsername, setLoginUsername] = useState("");
  const [loginPassword, setLoginPassword] = useState("");

  // Register fields
  const [regUsername, setRegUsername] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regInviteCode, setRegInviteCode] = useState("");
  const [regDisplayName, setRegDisplayName] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const cleanServerUrl = normalizeServerUrl(serverUrl);

  useEffect(() => {
    if (!cleanServerUrl || !/^https?:\/\//i.test(cleanServerUrl)) return;
    let live = true;
    void client.getAuthProviders(cleanServerUrl).then((info) => {
      if (live) setProviders(info);
    });
    return () => {
      live = false;
    };
  }, [client, cleanServerUrl]);

  useEffect(() => {
    if (!canDismiss || !onDismiss) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onDismiss();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [canDismiss, onDismiss, busy]);

  const submitLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setWechatHint("");
    if (!cleanServerUrl || !/^https?:\/\//i.test(cleanServerUrl)) {
      setEditingServer(true);
      setError("请填写有效的同步服务地址（以 http:// 或 https:// 开头）");
      return;
    }
    setBusy(true);
    try {
      const res = await client.loginAccount({
        serverUrl: cleanServerUrl,
        username: loginUsername,
        password: loginPassword,
      });
      const saved = saveCloudSyncConfig({ serverUrl: res.serverUrl });
      onAuthenticated(saved, {
        isNewAccount: false,
        user: res.user,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setWechatHint("");
    if (!cleanServerUrl || !/^https?:\/\//i.test(cleanServerUrl)) {
      setEditingServer(true);
      setError("请填写有效的同步服务地址（以 http:// 或 https:// 开头）");
      return;
    }
    setBusy(true);
    try {
      const res = await client.registerAccount({
        serverUrl: cleanServerUrl,
        username: regUsername,
        password: regPassword,
        inviteCode: regInviteCode,
        displayName: regDisplayName,
      });
      const saved = saveCloudSyncConfig({ serverUrl: res.serverUrl });
      onAuthenticated(saved, {
        isNewAccount: true,
        user: res.user,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleWechatClick = () => {
    setError("");
    if (!cleanServerUrl || !/^https?:\/\//i.test(cleanServerUrl)) {
      setEditingServer(true);
      setError("请先填写有效的同步服务地址");
      return;
    }
    if (!providers.wechat.enabled) {
      setWechatHint(
        "当前服务暂未启用微信登录，请先使用用户名和密码登录，或联系管理员配置微信开放平台参数。",
      );
      return;
    }
    saveCloudSyncConfig({ serverUrl: cleanServerUrl });
    const startUrl = client.getWechatStartUrl(cleanServerUrl);
    if (startUrl) {
      window.location.href = startUrl;
    }
  };

  const titleText = reasonTitle || "登录个人同步账号";
  const detailText =
    reasonDetail ||
    "本地工作台随时免登录可用；登录账号后可开启跨端同步、云端链接投递与公网 iOS 快捷指令。";

  return (
    <div
      className={`token-overlay cloud-auth-overlay${canDismiss ? " dismissible" : ""}`}
      onClick={(e) => {
        if (canDismiss && !busy && e.target === e.currentTarget) {
          onDismiss?.();
        }
      }}
    >
      <section
        className="token-form cloud-auth-card"
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
      >
        <div className="cloud-auth-head">
          <div>
            <div className="edition">RAINPARK PERSONAL FEED</div>
            <h2>{titleText}</h2>
          </div>
          {canDismiss && onDismiss && (
            <button
              type="button"
              className="cloud-auth-close"
              aria-label="关闭登录弹窗"
              disabled={busy}
              onClick={onDismiss}
            >
              ×
            </button>
          )}
        </div>
        <p className="muted cloud-auth-reason">{detailText}</p>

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
              同步服务地址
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
          aria-label="账号认证方式"
        >
          <button
            type="button"
            role="tab"
            aria-selected={authTab === "login"}
            className={authTab === "login" ? "selected" : ""}
            disabled={busy}
            onClick={() => {
              setAuthTab("login");
              setError("");
              setWechatHint("");
            }}
          >
            登录
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={authTab === "register"}
            className={authTab === "register" ? "selected" : ""}
            disabled={busy}
            onClick={() => {
              setAuthTab("register");
              setError("");
              setWechatHint("");
            }}
          >
            邀请码注册
          </button>
        </div>

        {authTab === "login" ? (
          <form onSubmit={submitLogin} className="cloud-auth-form">
            <label>
              用户名或邮箱
              <input
                type="text"
                required
                autoComplete="username"
                placeholder="输入用户名或历史邮箱账号"
                value={loginUsername}
                disabled={busy}
                onChange={(e) => setLoginUsername(e.target.value)}
              />
            </label>
            <label>
              密码
              <input
                type="password"
                required
                autoComplete="current-password"
                placeholder="请输入密码"
                value={loginPassword}
                disabled={busy}
                onChange={(e) => setLoginPassword(e.target.value)}
              />
            </label>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            <button
              type="submit"
              className="primary cloud-auth-submit"
              disabled={busy}
            >
              {busy ? "正在登录…" : "登录"}
            </button>
          </form>
        ) : (
          <form onSubmit={submitRegister} className="cloud-auth-form">
            <label>
              用户名
              <input
                type="text"
                required
                autoComplete="username"
                placeholder="3-32 位字母、数字、下划线或点号"
                value={regUsername}
                disabled={busy}
                onChange={(e) => setRegUsername(e.target.value)}
              />
            </label>
            <label>
              密码（至少 8 位）
              <input
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                placeholder="设置至少 8 位登录密码"
                value={regPassword}
                disabled={busy}
                onChange={(e) => setRegPassword(e.target.value)}
              />
            </label>
            <label>
              邀请码
              <input
                type="text"
                required={providers.inviteRequired}
                autoComplete="off"
                placeholder="PFEED-XXXX-XXXX"
                value={regInviteCode}
                disabled={busy}
                onChange={(e) => setRegInviteCode(e.target.value)}
              />
            </label>
            <label>
              显示名（选填）
              <input
                type="text"
                autoComplete="name"
                placeholder="留空则默认使用用户名"
                value={regDisplayName}
                disabled={busy}
                onChange={(e) => setRegDisplayName(e.target.value)}
              />
            </label>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            <button
              type="submit"
              className="primary cloud-auth-submit"
              disabled={busy}
            >
              {busy ? "正在注册并登录…" : "注册并登录"}
            </button>
          </form>
        )}

        <div className="cloud-auth-divider" aria-hidden="true">
          <span>其他登录方式</span>
        </div>

        <button
          type="button"
          className={`wechat-login-btn${providers.wechat.enabled ? "" : " unavailable"}`}
          disabled={busy}
          title={
            providers.wechat.enabled
              ? "使用微信扫码或微信授权一键登录"
              : "当前服务暂未配置微信登录"
          }
          onClick={handleWechatClick}
        >
          <span>微信登录</span>
          {!providers.wechat.enabled && <small>未启用</small>}
        </button>

        {wechatHint && (
          <p className="muted cloud-auth-wechat-hint" role="status">
            {wechatHint}
          </p>
        )}

        <p className="cloud-auth-privacy muted">
          登录状态由服务端安全会话 Cookie 托管；所有平台 Cookie、浏览器登录态与本地工具配置均只留在你的 Mac 本机，绝不上云。
        </p>

        {canDismiss && onDismiss && (
          <div className="cloud-auth-footer">
            <button type="button" disabled={busy} onClick={onDismiss}>
              暂不登录，继续使用本地工作台
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
