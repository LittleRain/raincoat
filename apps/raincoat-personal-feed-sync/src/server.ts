import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { SyncDB, SyncError } from "./db.js";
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
  type IngestStatus,
  type ProposalStatus,
  type ReadState,
  type TokenScope,
  type User,
} from "./types.js";

export interface SyncServerOptions {
  db: SyncDB;
  maxBodyBytes?: number;
  corsOrigins?: string[];
  publicOrigin?: string;
}

interface AuthContext {
  user: User;
  token: ApiTokenMetadata;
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

function extractBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match) return match[1].trim();
  }
  const alt = req.headers["x-pfeed-token"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return null;
}

function requireScope(auth: AuthContext, allowed: readonly TokenScope[]): void {
  if (!allowed.includes(auth.token.scope)) {
    throw new SyncError(
      403,
      "FORBIDDEN_SCOPE",
      `当前令牌作用域 (${auth.token.scope}) 无权访问此接口`,
    );
  }
}

function applyCors(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: string[],
): void {
  if (allowedOrigins.length === 0) return;
  const origin = req.headers.origin;
  if (!origin) return;
  if (allowedOrigins.includes("*")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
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

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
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

      // ---------- Public endpoints ----------
      if (method === "GET" && (path === "/healthz" || path === "/v1/health")) {
        return sendJson(res, 200, {
          ok: true,
          service: "raincoat-personal-feed-sync",
          version: "0.1.0",
          now: new Date().toISOString(),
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
        const handle =
          typeof data.handle === "string"
            ? data.handle
            : typeof data.email === "string"
              ? data.email
              : "";
        const displayName =
          typeof data.displayName === "string"
            ? data.displayName
            : typeof data.display_name === "string"
              ? data.display_name
              : undefined;
        const tokenLabel =
          typeof data.tokenLabel === "string"
            ? data.tokenLabel
            : typeof data.token_label === "string"
              ? data.token_label
              : undefined;

        const result = db.registerWithInvite({
          inviteCode,
          handle,
          displayName,
          tokenLabel,
        });
        return sendJson(res, 201, {
          ok: true,
          user: result.user,
          token: result.token,
        });
      }

      // ---------- Authenticated /v1/* endpoints ----------
      if (!path.startsWith("/v1/")) {
        throw new SyncError(404, "NOT_FOUND", "接口不存在");
      }

      const rawToken = extractBearerToken(req);
      if (!rawToken) {
        throw new SyncError(401, "UNAUTHORIZED", "缺少有效访问令牌");
      }
      const auth = db.authenticateToken(rawToken);
      if (!auth) {
        throw new SyncError(401, "UNAUTHORIZED", "访问令牌无效或已吊销");
      }
      const userId = auth.user.id;

      // Current identity
      if (method === "GET" && path === "/v1/auth/me") {
        requireScope(auth, ["client", "runner", "shortcut"]);
        return sendJson(res, 200, {
          ok: true,
          user: auth.user,
          token: auth.token,
        });
      }

      // ---------- Token management (client only) ----------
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
          throw new SyncError(404, "TOKEN_NOT_FOUND", "令牌不存在或已吊销");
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
