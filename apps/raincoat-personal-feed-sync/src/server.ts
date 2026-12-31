import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  DEFAULT_WEB_SESSION_TTL_SEC,
  SESSION_COOKIE_NAME,
  parseCookies,
  serializeSessionCookie,
} from "./auth-crypto.js";
import { SyncDB, SyncError, toPublicUser } from "./db.js";
import {
  scanForPrivacyViolations,
  validateRunnerResultPayloadSecurity,
} from "./privacy.js";
import {
  isIngestStatus,
  isReadState,
  isTokenScope,
  PROPOSAL_STATUSES,
  type ApiTokenMetadata,
  type DeviceType,
  type IngestStatus,
  type ProposalStatus,
  type ReadState,
  type SessionDevice,
  type TokenScope,
  type User,
  type WechatOAuthMode,
} from "./types.js";
import {
  buildWechatAuthorizeUrl,
  defaultWechatFetcher,
  isWechatConfigured,
  validateReturnTo,
  type WechatOAuthConfig,
  type WechatOAuthFetcher,
} from "./wechat.js";

export interface SyncServerOptions {
  db: SyncDB;
  maxBodyBytes?: number;
  corsOrigins?: string[];
  publicOrigin?: string;
  iosShortcutUrl?: string;
  inviteRequired?: boolean;
  cookieSecure?: boolean;
  wechat?: Partial<WechatOAuthConfig>;
  wechatFetcher?: WechatOAuthFetcher;
}

interface AuthContext {
  user: User;
  scope: TokenScope;
  deviceType: DeviceType;
  sessionId: string | null;
  token?: ApiTokenMetadata;
}

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      throw new SyncError(413, "PAYLOAD_TOO_LARGE", "请求体超出大小限制");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new SyncError(400, "INVALID_JSON", "请求体必须为有效的 JSON 对象");
  }
}

function extractBearerCredential(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match) return match[1].trim();
  }
  const alt = req.headers["x-pfeed-token"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return null;
}

function extractSessionCookie(req: IncomingMessage): string | null {
  const cookies = parseCookies(req.headers.cookie);
  const val = cookies[SESSION_COOKIE_NAME]?.trim();
  return val || null;
}

function isRequestHttps(req: IncomingMessage, override?: boolean): boolean {
  if (typeof override === "boolean") return override;
  const forwarded = req.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (rawProto && rawProto.split(",")[0]?.trim().toLowerCase() === "https") {
    return true;
  }
  return Boolean((req.socket as { encrypted?: boolean } | null)?.encrypted);
}

function resolveRequestBaseUrl(
  req: IncomingMessage,
  publicOrigin?: string,
): string {
  const configured = (publicOrigin ?? "").trim().replace(/\/+$/, "");
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  const host = req.headers.host || "localhost";
  const proto = isRequestHttps(req) ? "https" : "http";
  return `${proto}://${host}`;
}

function normalizeIosShortcutUrl(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (
      parsed.origin !== "https://www.icloud.com" ||
      parsed.username || parsed.password ||
      !/^\/shortcuts\/[a-z0-9-]+\/?$/i.test(parsed.pathname)
    ) return null;
    return parsed.origin + parsed.pathname;
  } catch {
    return null;
  }
}

function authenticateRequest(
  req: IncomingMessage,
  db: SyncDB,
): AuthContext | null {
  const bearer = extractBearerCredential(req);
  if (bearer) {
    const sessAuth = db.authenticateSession(bearer);
    if (sessAuth) {
      return {
        user: sessAuth.user,
        scope: sessAuth.scope,
        deviceType: sessAuth.session.device_type,
        sessionId: sessAuth.session.id,
      };
    }
    const tokAuth = db.authenticateToken(bearer);
    if (tokAuth) {
      const deviceType: DeviceType =
        tokAuth.token.scope === "runner"
          ? "mac_companion"
          : tokAuth.token.scope === "shortcut"
            ? "ios_shortcut"
            : "web";
      return {
        user: tokAuth.user,
        scope: tokAuth.token.scope,
        deviceType,
        sessionId: null,
        token: tokAuth.token,
      };
    }
    return null;
  }

  const cookieVal = extractSessionCookie(req);
  if (cookieVal) {
    const sessAuth = db.authenticateSession(cookieVal, {
      allowedDeviceTypes: ["web"],
    });
    if (sessAuth) {
      return {
        user: sessAuth.user,
        scope: sessAuth.scope,
        deviceType: sessAuth.session.device_type,
        sessionId: sessAuth.session.id,
      };
    }
  }
  return null;
}

function requireScope(auth: AuthContext, allowed: readonly TokenScope[]): void {
  if (!allowed.includes(auth.scope)) {
    throw new SyncError(
      403,
      "FORBIDDEN_SCOPE",
      `当前设备权限 (${auth.deviceType}) 无权访问此接口`,
    );
  }
}

function serializeDevice(device: SessionDevice, isCurrent: boolean) {
  return {
    id: device.id,
    deviceType: device.device_type,
    deviceName: device.device_name,
    createdAt: device.created_at,
    lastUsedAt: device.last_used_at,
    expiresAt: device.expires_at,
    isCurrent,
  };
}

function applyCors(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: string[],
): void {
  if (allowedOrigins.length === 0) return;
  const origin = req.headers.origin;
  if (!origin) return;
  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  } else if (allowedOrigins.includes("*")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else {
    return;
  }
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, X-PFeed-Token",
  );
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendRedirect(
  res: ServerResponse,
  location: string,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  res.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end();
}

function parseIntParam(
  raw: string | null,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new SyncError(400, "INVALID_QUERY", `${name} 必须为 ${min}-${max} 之间的整数`);
  }
  return n;
}

export function createSyncServer(options: SyncServerOptions): Server {
  const { db } = options;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const corsOrigins = options.corsOrigins ?? [];
  const inviteRequired = options.inviteRequired !== false;
  const iosShortcutUrl = normalizeIosShortcutUrl(options.iosShortcutUrl);
  const wechatConfig = options.wechat;
  const wechatFetcher = options.wechatFetcher ?? defaultWechatFetcher;
  const wechatMode: WechatOAuthMode =
    wechatConfig?.mode === "oauth2" ? "oauth2" : "qrconnect";

  const allowedReturnOrigins = Array.from(
    new Set([
      ...corsOrigins.filter((o) => o !== "*"),
      ...(wechatConfig?.allowedReturnOrigins ?? []),
      ...(options.publicOrigin
        ? (() => {
            try {
              return [new URL(options.publicOrigin).origin];
            } catch {
              return [];
            }
          })()
        : []),
    ]),
  );

  return createServer(async (req, res) => {
    applyCors(req, res, corsOrigins);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      let path: string;
      try {
        path = decodeURIComponent(parsedUrl.pathname);
      } catch {
        throw new SyncError(400, "INVALID_PATH", "请求路径编码无效");
      }
      const method = req.method ?? "GET";
      const q = parsedUrl.searchParams;
      const secureCookie = isRequestHttps(req, options.cookieSecure);

      // ---------- Public endpoints ----------
      if (method === "GET" && (path === "/healthz" || path === "/v1/health")) {
        return sendJson(res, 200, {
          ok: true,
          service: "raincoat-personal-feed-sync",
          version: "0.2.0",
          now: new Date().toISOString(),
        });
      }

      if (method === "GET" && path === "/v1/auth/providers") {
        return sendJson(res, 200, {
          ok: true,
          usernamePassword: true,
          inviteRequired,
          iosShortcutUrl,
          wechat: {
            enabled: isWechatConfigured(wechatConfig),
            mode: wechatMode,
          },
        });
      }

      if (method === "POST" && path === "/v1/auth/register") {
        const data = await readJsonBody(req, maxBodyBytes);
        const inviteCode =
          typeof data.inviteCode === "string"
            ? data.inviteCode
            : typeof data.invite_code === "string"
              ? data.invite_code
              : "";
        const username =
          typeof data.username === "string" ? data.username : "";
        const password =
          typeof data.password === "string" ? data.password : "";
        const displayName =
          typeof data.displayName === "string"
            ? data.displayName
            : typeof data.display_name === "string"
              ? data.display_name
              : undefined;
        const deviceName =
          typeof data.deviceName === "string"
            ? data.deviceName
            : typeof data.device_name === "string"
              ? data.device_name
              : undefined;

        const result = db.registerAccount({
          username,
          password,
          inviteCode,
          inviteRequired,
          displayName,
          deviceName,
        });
        const cookieHeader = serializeSessionCookie(
          result.session.raw_credential,
          {
            maxAgeSeconds: DEFAULT_WEB_SESSION_TTL_SEC,
            secure: secureCookie,
          },
        );
        return sendJson(
          res,
          201,
          {
            ok: true,
            user: toPublicUser(result.user),
          },
          { "Set-Cookie": cookieHeader },
        );
      }

      if (method === "POST" && path === "/v1/auth/login") {
        const data = await readJsonBody(req, maxBodyBytes);
        const username =
          typeof data.username === "string"
            ? data.username
            : typeof data.handle === "string"
              ? data.handle
              : typeof data.email === "string"
                ? data.email
                : "";
        const password =
          typeof data.password === "string" ? data.password : "";
        const rawDeviceType =
          typeof data.deviceType === "string"
            ? data.deviceType
            : typeof data.device_type === "string"
              ? data.device_type
              : "web";
        const deviceName =
          typeof data.deviceName === "string"
            ? data.deviceName
            : typeof data.device_name === "string"
              ? data.device_name
              : undefined;

        if (rawDeviceType !== "web" && rawDeviceType !== "mac_companion") {
          throw new SyncError(
            400,
            "INVALID_DEVICE_TYPE",
            "deviceType 仅支持 web 或 mac_companion",
          );
        }

        const result = db.loginWithPassword({
          username,
          password,
          deviceType: rawDeviceType,
          deviceName,
        });

        if (rawDeviceType === "mac_companion") {
          return sendJson(res, 200, {
            ok: true,
            user: toPublicUser(result.user),
            device: serializeDevice(result.session, false),
            credential: result.session.raw_credential,
          });
        }

        const cookieHeader = serializeSessionCookie(
          result.session.raw_credential,
          {
            maxAgeSeconds: DEFAULT_WEB_SESSION_TTL_SEC,
            secure: secureCookie,
          },
        );
        return sendJson(
          res,
          200,
          {
            ok: true,
            user: toPublicUser(result.user),
          },
          { "Set-Cookie": cookieHeader },
        );
      }

      if (method === "POST" && path === "/v1/auth/logout") {
        const bearer = extractBearerCredential(req);
        const cookieVal = extractSessionCookie(req);
        if (bearer) db.revokeSessionByCredential(bearer);
        if (cookieVal) db.revokeSessionByCredential(cookieVal);
        const clearCookie = serializeSessionCookie("", {
          maxAgeSeconds: 0,
          secure: secureCookie,
        });
        return sendJson(
          res,
          200,
          { ok: true },
          { "Set-Cookie": clearCookie },
        );
      }

      if (method === "GET" && path === "/v1/auth/wechat/start") {
        if (!isWechatConfigured(wechatConfig)) {
          throw new SyncError(
            503,
            "WECHAT_NOT_CONFIGURED",
            "当前服务端暂未配置微信登录（需设置 WECHAT_APP_ID 与 WECHAT_APP_SECRET），请使用用户名和密码登录。",
          );
        }
        const returnTo = validateReturnTo(
          q.get("returnTo"),
          allowedReturnOrigins,
          "/pfeed/",
        );
        const currentAuth = authenticateRequest(req, db);
        const bindUserId =
          currentAuth && currentAuth.scope === "client"
            ? currentAuth.user.id
            : null;
        const oauthState = db.createOAuthState({
          provider: "wechat",
          mode: wechatMode,
          returnTo,
          bindUserId,
          ttlSeconds: 300,
        });
        const redirectUri =
          wechatConfig.redirectUri?.trim() ||
          `${resolveRequestBaseUrl(req, options.publicOrigin)}/v1/auth/wechat/callback`;
        const authUrl = buildWechatAuthorizeUrl({
          appId: wechatConfig.appId.trim(),
          redirectUri,
          mode: wechatMode,
          state: oauthState.state,
        });
        return sendRedirect(res, authUrl);
      }

      if (method === "GET" && path === "/v1/auth/wechat/callback") {
        if (!isWechatConfigured(wechatConfig)) {
          throw new SyncError(
            503,
            "WECHAT_NOT_CONFIGURED",
            "当前服务端暂未配置微信登录，无法处理回调。",
          );
        }
        const code = (q.get("code") ?? "").trim();
        const state = (q.get("state") ?? "").trim();
        if (!code || !state) {
          throw new SyncError(
            400,
            "INVALID_OAUTH_CALLBACK",
            "微信回调缺少必要的 code 或 state 参数",
          );
        }
        const consumed = db.consumeOAuthState(state);
        if (!consumed) {
          throw new SyncError(
            400,
            "INVALID_OAUTH_STATE",
            "微信登录状态校验失败或已过期，请重新发起登录",
          );
        }

        const profile = await wechatFetcher({
          code,
          appId: wechatConfig.appId.trim(),
          appSecret: wechatConfig.appSecret.trim(),
          mode: consumed.mode,
        });

        const currentAuth = authenticateRequest(req, db);
        const effectiveBindUserId =
          consumed.bind_user_id ??
          (currentAuth && currentAuth.scope === "client"
            ? currentAuth.user.id
            : null);

        const { user } = db.findOrCreateWechatUser(profile, {
          bindUserId: effectiveBindUserId,
        });
        const session = db.createSession(
          user.id,
          "web",
          "微信登录浏览器",
          DEFAULT_WEB_SESSION_TTL_SEC,
        );
        const cookieHeader = serializeSessionCookie(session.raw_credential, {
          maxAgeSeconds: DEFAULT_WEB_SESSION_TTL_SEC,
          secure: secureCookie,
        });
        const safeReturnTo = validateReturnTo(
          consumed.return_to,
          allowedReturnOrigins,
          "/pfeed/",
        );
        return sendRedirect(res, safeReturnTo, { "Set-Cookie": cookieHeader });
      }

      // ---------- Authenticated /v1/* endpoints ----------
      if (!path.startsWith("/v1/")) {
        throw new SyncError(404, "NOT_FOUND", "接口不存在");
      }

      const auth = authenticateRequest(req, db);
      if (!auth) {
        throw new SyncError(401, "UNAUTHORIZED", "请先登录账号");
      }
      const userId = auth.user.id;

      // Current identity
      if (method === "GET" && path === "/v1/auth/me") {
        requireScope(auth, ["client", "runner", "shortcut"]);
        return sendJson(res, 200, {
          ok: true,
          user: toPublicUser(auth.user),
          deviceType: auth.deviceType,
        });
      }

      // ---------- Connected Devices & Managed Shortcut Provisioning ----------
      if (method === "GET" && path === "/v1/devices") {
        requireScope(auth, ["client"]);
        const devices = db
          .listDevices(userId)
          .map((d) => serializeDevice(d, d.id === auth.sessionId));
        return sendJson(res, 200, {
          ok: true,
          devices,
        });
      }

      if (method === "POST" && path === "/v1/devices/shortcut") {
        requireScope(auth, ["client"]);
        const data = await readJsonBody(req, maxBodyBytes);
        const deviceName =
          typeof data.deviceName === "string"
            ? data.deviceName
            : typeof data.device_name === "string"
              ? data.device_name
              : "iOS 快捷指令";
        const reset = data.reset !== false;
        const session = db.provisionShortcutDevice(userId, {
          deviceName,
          reset,
        });
        const ingestUrl = `${resolveRequestBaseUrl(req, options.publicOrigin)}/v1/ingest`;
        return sendJson(res, 201, {
          ok: true,
          device: serializeDevice(session, false),
          ingestUrl,
          credential: session.raw_credential,
        });
      }

      const deviceDeleteMatch = path.match(/^\/v1\/devices\/([^/]+)$/);
      if (method === "DELETE" && deviceDeleteMatch) {
        requireScope(auth, ["client"]);
        const revoked = db.revokeSession(userId, deviceDeleteMatch[1]);
        if (!revoked) {
          throw new SyncError(404, "DEVICE_NOT_FOUND", "设备记录不存在或已断开");
        }
        return sendJson(res, 200, { ok: true, revoked: true });
      }

      // ---------- Legacy Token management (backwards compatibility) ----------
      if (method === "GET" && path === "/v1/tokens") {
        requireScope(auth, ["client"]);
        return sendJson(res, 200, {
          ok: true,
          tokens: db.listTokens(userId),
        });
      }

      if (method === "POST" && path === "/v1/tokens") {
        requireScope(auth, ["client"]);
        const data = await readJsonBody(req, maxBodyBytes);
        if (!isTokenScope(data.scope)) {
          throw new SyncError(400, "INVALID_SCOPE", "scope 必须为 client、runner 或 shortcut");
        }
        const label = typeof data.label === "string" ? data.label : "";
        const token = db.createToken(userId, data.scope, label);
        return sendJson(res, 201, {
          ok: true,
          token,
        });
      }

      const tokenDeleteMatch = path.match(/^\/v1\/tokens\/([^/]+)$/);
      if (method === "DELETE" && tokenDeleteMatch) {
        requireScope(auth, ["client"]);
        const revoked = db.revokeToken(userId, tokenDeleteMatch[1]);
        if (!revoked) {
          throw new SyncError(404, "TOKEN_NOT_FOUND", "记录不存在或已撤销");
        }
        return sendJson(res, 200, { ok: true, revoked: true });
      }

      // ---------- Async Ingest Queue ----------
      if (method === "POST" && path === "/v1/ingest") {
        requireScope(auth, ["client", "shortcut"]);
        const data = await readJsonBody(req, maxBodyBytes);
        if (data.text !== undefined && typeof data.text !== "string") {
          throw new SyncError(400, "INVALID_PAYLOAD", "text 必须为字符串");
        }
        if (data.url !== undefined && typeof data.url !== "string") {
          throw new SyncError(400, "INVALID_PAYLOAD", "url 必须为字符串");
        }
        const topicId =
          typeof data.topicId === "string"
            ? data.topicId
            : typeof data.topic_id === "string"
              ? data.topic_id
              : undefined;
        const result = db.enqueueIngest(userId, {
          text: data.text as string | undefined,
          url: data.url as string | undefined,
          topicId,
        });
        return sendJson(res, 202, {
          ok: true,
          ...result,
        });
      }

      const ingestStatusMatch = path.match(/^\/v1\/ingest\/([^/]+)$/);
      if (method === "GET" && ingestStatusMatch) {
        requireScope(auth, ["client", "shortcut"]);
        const status = db.getQueueStatus(userId, ingestStatusMatch[1]);
        if (!status) {
          throw new SyncError(404, "QUEUE_NOT_FOUND", "队列任务不存在");
        }
        return sendJson(res, 200, { ok: true, ...status });
      }

      // ---------- Runner Status, Heartbeat, Lease, Results ----------
      if (method === "GET" && path === "/v1/runner/status") {
        requireScope(auth, ["client", "runner"]);
        return sendJson(res, 200, {
          ok: true,
          ...db.getRunnerStatus(userId),
        });
      }

      if (method === "POST" && path === "/v1/runner/heartbeat") {
        requireScope(auth, ["runner"]);
        const data = await readJsonBody(req, maxBodyBytes);
        const runnerId =
          typeof data.runnerId === "string"
            ? data.runnerId
            : typeof data.runner_id === "string"
              ? data.runner_id
              : "";
        const deviceName =
          typeof data.deviceName === "string"
            ? data.deviceName
            : typeof data.device_name === "string"
              ? data.device_name
              : "";
        const appVersion =
          typeof data.appVersion === "string"
            ? data.appVersion
            : typeof data.app_version === "string"
              ? data.app_version
              : "";
        const capabilities = Array.isArray(data.capabilities)
          ? (data.capabilities as string[])
          : [];
        const status = typeof data.status === "string" ? data.status : "online";
        const heartbeat = db.recordRunnerHeartbeat(userId, {
          runnerId,
          deviceName,
          appVersion,
          capabilities,
          status,
        });
        return sendJson(res, 200, {
          ok: true,
          heartbeat,
          ...db.getRunnerStatus(userId),
        });
      }

      if (method === "POST" && path === "/v1/runner/lease") {
        requireScope(auth, ["runner"]);
        const data = await readJsonBody(req, maxBodyBytes);
        const runnerId =
          typeof data.runnerId === "string"
            ? data.runnerId
            : typeof data.runner_id === "string"
              ? data.runner_id
              : "";
        const limit =
          typeof data.limit === "number" && Number.isSafeInteger(data.limit)
            ? data.limit
            : undefined;
        const leaseSeconds =
          typeof data.leaseSeconds === "number" &&
          Number.isSafeInteger(data.leaseSeconds)
            ? data.leaseSeconds
            : typeof data.lease_seconds === "number" &&
                Number.isSafeInteger(data.lease_seconds)
              ? data.lease_seconds
              : undefined;
        const leased = db.leaseTasks(userId, { runnerId, limit, leaseSeconds });
        return sendJson(res, 200, {
          ok: true,
          ...leased,
        });
      }

      if (method === "POST" && path === "/v1/runner/results") {
        requireScope(auth, ["runner"]);
        const data = await readJsonBody(req, maxBodyBytes);
        const violations = validateRunnerResultPayloadSecurity(data);
        if (violations.length > 0) {
          throw new SyncError(
            400,
            "PRIVACY_VIOLATION",
            `回传载荷触发隐私红线或白名单拦截：${violations[0].path} (${violations[0].reason})`,
            { violations },
          );
        }
        const result = db.submitRunnerResult(userId, data);
        return sendJson(res, 200, {
          ok: true,
          ...result,
        });
      }

      // ---------- Feed & Items (client only) ----------
      if (method === "GET" && path === "/v1/feed") {
        requireScope(auth, ["client"]);
        const statusRaw = q.get("status");
        let statusFilter: IngestStatus | undefined;
        if (statusRaw) {
          if (!isIngestStatus(statusRaw)) {
            throw new SyncError(400, "INVALID_QUERY", "status 参数无效");
          }
          statusFilter = statusRaw;
        }
        const readStateRaw = q.get("readState") ?? q.get("read_state");
        let readStateFilter: ReadState | undefined;
        if (readStateRaw) {
          if (!isReadState(readStateRaw)) {
            throw new SyncError(400, "INVALID_QUERY", "readState 参数无效");
          }
          readStateFilter = readStateRaw;
        }
        const limit = parseIntParam(q.get("limit"), 50, "limit", 1, 200);
        const offset = parseIntParam(q.get("offset"), 0, "offset", 0, 100000);
        const items = db.listFeed(userId, {
          topic: q.get("topic") ?? undefined,
          status: statusFilter,
          readState: readStateFilter,
          channel: q.get("channel") ?? undefined,
          bookmarked: q.get("bookmarked") === "1" || q.get("bookmarked") === "true",
          includeDismissed:
            q.get("includeDismissed") === "1" || q.get("includeDismissed") === "true",
          q: q.get("q") ?? undefined,
          limit,
          offset,
        });
        return sendJson(res, 200, {
          ok: true,
          items,
          runnerStatus: db.getRunnerStatus(userId),
        });
      }

      const itemRetryMatch = path.match(/^\/v1\/items\/([^/]+)\/retry$/);
      if (method === "POST" && itemRetryMatch) {
        requireScope(auth, ["client"]);
        const result = db.retryItem(userId, itemRetryMatch[1]);
        return sendJson(res, 202, {
          ok: true,
          ...result,
        });
      }

      const itemProgressMatch = path.match(/^\/v1\/items\/([^/]+)\/progress$/);
      if (method === "PATCH" && itemProgressMatch) {
        requireScope(auth, ["client"]);
        const data = await readJsonBody(req, maxBodyBytes);
        const readState = (data.read_state ?? data.readState) as
          | "unread"
          | "reading"
          | "read"
          | undefined;
        const scrollPercent = (data.scroll_percent ?? data.scrollPercent) as
          | number
          | undefined;
        const playbackSeconds = (data.playback_seconds ?? data.playbackSeconds) as
          | number
          | undefined;
        const clientUpdatedAt = (data.client_updated_at ??
          data.clientUpdatedAt ??
          data.updated_at ??
          data.updatedAt) as string | undefined;
        const isBookmarked =
          data.is_bookmarked !== undefined
            ? Boolean(data.is_bookmarked)
            : data.isBookmarked !== undefined
              ? Boolean(data.isBookmarked)
              : undefined;
        const isDismissed =
          data.is_dismissed !== undefined
            ? Boolean(data.is_dismissed)
            : data.isDismissed !== undefined
              ? Boolean(data.isDismissed)
              : undefined;

        const result = db.updateProgress(userId, itemProgressMatch[1], {
          read_state: readState,
          scroll_percent: scrollPercent,
          playback_seconds: playbackSeconds,
          client_updated_at: clientUpdatedAt,
          is_bookmarked: isBookmarked,
          is_dismissed: isDismissed,
        });
        return sendJson(res, 200, {
          ok: true,
          ...result,
        });
      }

      const itemNoteDetailMatch = path.match(/^\/v1\/items\/([^/]+)\/notes\/([^/]+)$/);
      if (itemNoteDetailMatch) {
        requireScope(auth, ["client"]);
        const [, itemId, noteId] = itemNoteDetailMatch;
        if (method === "PATCH") {
          const data = await readJsonBody(req, maxBodyBytes);
          const bodyMarkdown =
            typeof data.body_markdown === "string"
              ? data.body_markdown
              : typeof data.bodyMarkdown === "string"
                ? data.bodyMarkdown
                : undefined;
          const quoteExcerpt =
            typeof data.quote_excerpt === "string"
              ? data.quote_excerpt
              : typeof data.quoteExcerpt === "string"
                ? data.quoteExcerpt
                : undefined;
          const note = db.updateNote(userId, itemId, noteId, {
            body_markdown: bodyMarkdown,
            quote_excerpt: quoteExcerpt,
          });
          return sendJson(res, 200, { ok: true, note });
        }
        if (method === "DELETE") {
          const deleted = db.deleteNote(userId, itemId, noteId);
          if (!deleted) {
            throw new SyncError(404, "NOTE_NOT_FOUND", "观点卡片不存在");
          }
          return sendJson(res, 200, { ok: true, deleted: true });
        }
      }

      const itemNotesMatch = path.match(/^\/v1\/items\/([^/]+)\/notes$/);
      if (itemNotesMatch) {
        requireScope(auth, ["client"]);
        const itemId = itemNotesMatch[1];
        if (method === "GET") {
          return sendJson(res, 200, {
            ok: true,
            notes: db.listNotes(userId, itemId),
          });
        }
        if (method === "POST") {
          const data = await readJsonBody(req, maxBodyBytes);
          const bodyMarkdown =
            typeof data.body_markdown === "string"
              ? data.body_markdown
              : typeof data.bodyMarkdown === "string"
                ? data.bodyMarkdown
                : "";
          const quoteExcerpt =
            typeof data.quote_excerpt === "string"
              ? data.quote_excerpt
              : typeof data.quoteExcerpt === "string"
                ? data.quoteExcerpt
                : "";
          const note = db.createNote(userId, itemId, {
            body_markdown: bodyMarkdown,
            quote_excerpt: quoteExcerpt,
          });
          return sendJson(res, 201, { ok: true, note });
        }
      }

      const itemDetailMatch = path.match(/^\/v1\/items\/([^/]+)$/);
      if (method === "GET" && itemDetailMatch) {
        requireScope(auth, ["client"]);
        const item = db.getItemDetail(userId, itemDetailMatch[1]);
        if (!item) {
          throw new SyncError(404, "ITEM_NOT_FOUND", "条目不存在");
        }
        return sendJson(res, 200, { ok: true, item });
      }

      // ---------- Preferences & Proposals ----------
      if (path === "/v1/preferences") {
        if (method === "GET") {
          requireScope(auth, ["client", "runner"]);
          const includeHistory =
            q.get("history") === "1" || q.get("history") === "true";
          return sendJson(res, 200, {
            ok: true,
            ...db.getPreferences(userId, includeHistory),
          });
        }
        if (method === "PUT") {
          requireScope(auth, ["client"]);
          const data = await readJsonBody(req, maxBodyBytes);
          const profileInput =
            data.profile && typeof data.profile === "object" && !Array.isArray(data.profile)
              ? data.profile
              : data;
          const record = db.putPreferences(userId, profileInput);
          return sendJson(res, 200, {
            ok: true,
            current: record,
          });
        }
      }

      if (path === "/v1/preferences/proposals") {
        if (method === "GET") {
          requireScope(auth, ["client", "runner"]);
          const statusParam = q.get("status");
          if (
            statusParam &&
            !(PROPOSAL_STATUSES as readonly string[]).includes(statusParam)
          ) {
            throw new SyncError(400, "INVALID_QUERY", "status 参数无效");
          }
          return sendJson(res, 200, {
            ok: true,
            proposals: db.listProposals(
              userId,
              (statusParam as ProposalStatus | null) ?? undefined,
            ),
          });
        }
        if (method === "POST") {
          requireScope(auth, ["runner", "client"]);
          const data = await readJsonBody(req, maxBodyBytes);
          const privacyViolations = scanForPrivacyViolations(data);
          if (privacyViolations.length > 0) {
            throw new SyncError(
              400,
              "PRIVACY_VIOLATION",
              `提议载荷包含敏感字段：${privacyViolations[0].path}`,
              { violations: privacyViolations },
            );
          }
          const proposal = db.createProposal(userId, {
            baseVersion:
              typeof (data.baseVersion ?? data.base_version) === "number"
                ? Number(data.baseVersion ?? data.base_version)
                : undefined,
            proposed: data.proposed,
            diffSummary: String(data.diffSummary ?? data.diff_summary ?? ""),
            evidence: Array.isArray(data.evidence) ? data.evidence : [],
          });
          return sendJson(res, 201, { ok: true, proposal });
        }
      }

      const proposalResolveMatch = path.match(
        /^\/v1\/preferences\/proposals\/([^/]+)\/resolve$/,
      );
      if (method === "POST" && proposalResolveMatch) {
        requireScope(auth, ["client"]);
        const data = await readJsonBody(req, maxBodyBytes);
        const action = String(data.action ?? "") as "accept" | "edit" | "reject";
        const editedProfile = data.editedProfile ?? data.edited_profile ?? data.profile;
        const result = db.resolveProposal(userId, proposalResolveMatch[1], {
          action,
          editedProfile,
        });
        return sendJson(res, 200, {
          ok: true,
          ...result,
        });
      }

      // ---------- Bootstrap Import ----------
      if (method === "POST" && path === "/v1/sync/bootstrap") {
        requireScope(auth, ["client", "runner"]);
        const data = await readJsonBody(req, maxBodyBytes);
        const violations = scanForPrivacyViolations(data);
        if (violations.length > 0) {
          throw new SyncError(
            400,
            "PRIVACY_VIOLATION",
            `导入载荷包含敏感字段：${violations[0].path} (${violations[0].reason})`,
            { violations },
          );
        }
        if (data.items !== undefined && !Array.isArray(data.items)) {
          throw new SyncError(400, "INVALID_PAYLOAD", "items 必须为数组");
        }
        const summary = db.bootstrapUserData(userId, {
          items: (data.items as Array<Record<string, unknown>> | undefined) ?? [],
          preferences: data.preferences,
        });
        return sendJson(res, 200, {
          ok: true,
          ...summary,
        });
      }

      throw new SyncError(404, "NOT_FOUND", "接口不存在");
    } catch (err) {
      if (err instanceof SyncError) {
        return sendJson(res, err.statusCode, {
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.details ? { details: err.details } : {}),
        });
      }
      return sendJson(res, 500, {
        ok: false,
        code: "INTERNAL_ERROR",
        error: "服务端内部错误",
      });
    }
  });
}
