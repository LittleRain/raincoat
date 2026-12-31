import { SyncError } from "./db.js";
import type { WechatOAuthMode, WechatProfile } from "./types.js";

export interface WechatOAuthConfig {
  appId: string;
  appSecret: string;
  mode: WechatOAuthMode;
  redirectUri?: string;
  allowedReturnOrigins?: string[];
}

export type WechatOAuthFetcher = (input: {
  code: string;
  appId: string;
  appSecret: string;
  mode: WechatOAuthMode;
}) => Promise<WechatProfile>;

export function isWechatConfigured(
  config: Partial<WechatOAuthConfig> | undefined,
): config is WechatOAuthConfig {
  return Boolean(config?.appId?.trim() && config?.appSecret?.trim());
}

export function validateReturnTo(
  raw: string | null | undefined,
  allowedOrigins: string[] = [],
  fallback = "/pfeed/",
): string {
  const candidate = (raw ?? "").trim();
  if (!candidate) return fallback;
  if (/[\r\n\\]/.test(candidate)) return fallback;
  if (candidate.startsWith("/") && !candidate.startsWith("//")) {
    return candidate;
  }
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      allowedOrigins.includes(parsed.origin)
    ) {
      return parsed.toString();
    }
  } catch {
    /* ignore invalid URL */
  }
  return fallback;
}

export function buildWechatAuthorizeUrl(input: {
  appId: string;
  redirectUri: string;
  mode: WechatOAuthMode;
  state: string;
}): string {
  const base =
    input.mode === "oauth2"
      ? "https://open.weixin.qq.com/connect/oauth2/authorize"
      : "https://open.weixin.qq.com/connect/qrconnect";
  const scope = input.mode === "oauth2" ? "snsapi_userinfo" : "snsapi_login";
  const params = new URLSearchParams({
    appid: input.appId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope,
    state: input.state,
  });
  return `${base}?${params.toString()}#wechat_redirect`;
}

export async function defaultWechatFetcher(input: {
  code: string;
  appId: string;
  appSecret: string;
  mode: WechatOAuthMode;
}): Promise<WechatProfile> {
  const tokenParams = new URLSearchParams({
    appid: input.appId,
    secret: input.appSecret,
    code: input.code,
    grant_type: "authorization_code",
  });
  let tokenRes: Response;
  try {
    tokenRes = await fetch(
      `https://api.weixin.qq.com/sns/oauth2/access_token?${tokenParams.toString()}`,
      { signal: AbortSignal.timeout(10_000) },
    );
  } catch {
    throw new SyncError(502, "WECHAT_OAUTH_FAILED", "无法连接微信认证服务，请稍后重试");
  }
  const tokenJson = (await tokenRes.json().catch(() => null)) as {
    access_token?: string;
    openid?: string;
    unionid?: string;
    errcode?: number;
    errmsg?: string;
  } | null;
  if (!tokenRes.ok || !tokenJson?.openid || tokenJson.errcode) {
    throw new SyncError(
      502,
      "WECHAT_OAUTH_FAILED",
      `微信授权换取身份失败${tokenJson?.errmsg ? `：${tokenJson.errmsg}` : ""}`,
    );
  }

  let nickname: string | undefined;
  let headimgurl: string | undefined;
  let unionid = tokenJson.unionid;

  if (tokenJson.access_token) {
    try {
      const infoParams = new URLSearchParams({
        access_token: tokenJson.access_token,
        openid: tokenJson.openid,
        lang: "zh_CN",
      });
      const infoRes = await fetch(
        `https://api.weixin.qq.com/sns/userinfo?${infoParams.toString()}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (infoRes.ok) {
        const infoJson = (await infoRes.json().catch(() => null)) as {
          nickname?: string;
          headimgurl?: string;
          unionid?: string;
          errcode?: number;
        } | null;
        if (infoJson && !infoJson.errcode) {
          if (typeof infoJson.nickname === "string" && infoJson.nickname.trim()) {
            nickname = infoJson.nickname.trim();
          }
          if (
            typeof infoJson.headimgurl === "string" &&
            /^https?:\/\//i.test(infoJson.headimgurl.trim())
          ) {
            headimgurl = infoJson.headimgurl.trim();
          }
          if (!unionid && typeof infoJson.unionid === "string" && infoJson.unionid.trim()) {
            unionid = infoJson.unionid.trim();
          }
        }
      }
    } catch {
      /* Profile fetch is optional; openid is sufficient */
    }
  }

  return {
    openid: tokenJson.openid,
    ...(unionid ? { unionid } : {}),
    ...(nickname ? { nickname } : {}),
    ...(headimgurl ? { headimgurl } : {}),
  };
}
