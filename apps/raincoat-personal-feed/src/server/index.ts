import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { networkInterfaces } from "node:os";
import { FeedDB } from "../db/index.js";
import { FeedEngine } from "../collectors/engine.js";
import { extractFirstHttpUrl } from "../collectors/normalize.js";
import { defaultRuntime, type Runtime } from "../collectors/runtime.js";
import { ingestUrl, retryIngest } from "../ingest/url-ingest.js";
import { defaultSkillRegistry } from "../skills/registry.js";
import { SCORING_RULE } from "../scoring/index.js";
import { doctor } from "../cli.js";
import { Scheduler } from "./scheduler.js";
import {
  buildIosShortcutInfo,
  buildIosShortcutPlist,
  discoverReachableAddresses,
  parseReachableOrigin,
  parseSafeOrigin,
} from "./ios-shortcut.js";
import { workflowCatalog,WorkflowCompiler, type WorkflowPlan } from "../workflow/compiler.js";
import { WorkflowDrafts } from "../workflow/drafts.js";
import { WorkflowExecutor } from "../workflow/executor.js";
import {
  getSettings,
  patchSettings,
  isProvider,
  testProvider,
  redact,
} from "../workflow/providers.js";
import { readDshModels, validModelId } from "../workflow/dsh-models.js";
import { CollectorError } from "../types.js";
import type { Item } from "../types.js";
class HttpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
export const serializeItem = (item: Item) => ({
  ...item,
  key_points: JSON.parse(item.key_points_json),
  media_urls: JSON.parse(item.media_urls_json),
  engagement: JSON.parse(item.engagement_json),
  media_meta: JSON.parse(item.media_meta_json || "{}"),
});
async function optionalBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > 65536)
      throw new HttpError(413, "请求内容过大");
  }
  if (!text.trim()) return {};
  try {
    const data = JSON.parse(text);
    if (!data || Array.isArray(data) || typeof data !== "object") throw 0;
    return data;
  } catch {
    throw new HttpError(400, "请提供有效的 JSON 对象");
  }
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > 65536)
      throw new HttpError(413, "请求内容过大");
  }
  try {
    const data = JSON.parse(text);
    if (!data || Array.isArray(data) || typeof data !== "object") throw 0;
    return data;
  } catch {
    throw new HttpError(400, "请提供有效的 JSON 对象");
  }
}
const equal = (a: string, b: string) => {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
export function createAppServer(options: {
  db: FeedDB;
  engine?: FeedEngine;
  runtime?: Runtime;
  staticDir?: string;
  enableScheduler?: boolean;
  accessToken?: string;
  networkInterfaces?: () => ReturnType<typeof networkInterfaces>;
}) {
  const { db } = options,
    runtime = {
      ...(options.runtime ?? options.engine?.runtime ?? defaultRuntime),
      allowBuck: false,
    };
  const engine = options.engine ?? new FeedEngine(db, runtime),
    scheduler = new Scheduler(db, engine);
  engine.runtime.allowBuck = false;
  const compiler = new WorkflowCompiler(db, engine),
    executor = new WorkflowExecutor(compiler, scheduler),
    drafts = new WorkflowDrafts(compiler);
  const json = (res: ServerResponse, value: unknown, status = 200) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(value));
  };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost"),
        path = decodeURIComponent(url.pathname),
        p = url.searchParams,
        method = req.method;
      if (path.startsWith("/api/")) {
        if (path !== "/api/health" && options.accessToken) {
          const token =
            req.headers.authorization?.replace(/^Bearer /, "") ??
            req.headers["x-pfeed-token"];
          if (typeof token !== "string" || !equal(token, options.accessToken))
            throw new HttpError(401, "请输入访问令牌");
        }
        if (method === "GET" && path === "/api/health")
          return json(res, { ok: true });
        if (method === "GET" && path === "/api/settings")
          return json(res, await getSettings(db, runtime));
        if (method === "PATCH" && path === "/api/settings") {
          try {
            patchSettings(db, await body(req));
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
          return json(res, await getSettings(db, runtime));
        }
        if (method === "GET" && path === "/api/settings/dsh-models")
          return json(res, { models: (await readDshModels()).models });
        if (method === "GET" && path === "/api/settings/ios-shortcut") {
          const addr = server.address();
          const listenHost =
            addr && typeof addr === "object" ? addr.address : null;
          const listenPort =
            addr && typeof addr === "object" ? addr.port : null;
          const requestOrigin = parseSafeOrigin(
            req.headers.host,
            req.headers["x-forwarded-proto"],
          );
          return json(
            res,
            buildIosShortcutInfo({
              authRequired: Boolean(options.accessToken),
              listenHost,
              listenPort,
              requestOrigin,
              topics: db.topics(),
              interfaces: options.networkInterfaces?.(),
            }),
          );
        }
        if (method === "GET" && path === "/api/settings/ios-shortcut/template") {
          const addr = server.address();
          const listenHost =
            addr && typeof addr === "object" ? addr.address : null;
          const listenPort =
            addr && typeof addr === "object" ? addr.port : null;
          const requestOrigin = parseSafeOrigin(
            req.headers.host,
            req.headers["x-forwarded-proto"],
          );
          const requestedOrigin = p.get("origin");
          let targetOrigin: string;
          if (requestedOrigin) {
            try {
              targetOrigin = parseReachableOrigin(requestedOrigin);
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
          } else {
            const discovery = discoverReachableAddresses({
              listenHost,
              listenPort,
              requestOrigin,
              interfaces: options.networkInterfaces?.(),
            });
            targetOrigin =
              discovery.recommendedOrigin ??
              `http://192.168.1.20:${listenPort ?? 3737}`;
          }
          const plist = buildIosShortcutPlist({
            origin: targetOrigin,
            authRequired: Boolean(options.accessToken),
          });
          res.writeHead(200, {
            "Content-Type": "application/x-apple-shortcut; charset=utf-8",
            "Content-Disposition":
              'attachment; filename="raincoat-feed-ingest.shortcut"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(plist);
          return;
        }
        if (method === "POST" && path === "/api/settings/test-agent") {
          const data = await body(req),
            settings = await getSettings(db, runtime);
          if (
            Object.keys(data).some((k) => !["provider", "model", "modelProvider"].includes(k)) ||
            (data.provider !== undefined && !isProvider(data.provider)) ||
            (data.model !== undefined && !validModelId(data.model)) ||
            (data.modelProvider !== undefined && !validModelId(data.modelProvider))
          )
            throw new HttpError(400, "Agent 使用方或模型名无效");
          return json(
            res,
            await testProvider(
              {
                provider: (data.provider ??
                  settings.agent_provider) as typeof settings.agent_provider,
                model: (data.model ?? settings.agent_model) as string,
                modelProvider: (data.modelProvider ??
                  (data.model === undefined ? settings.agent_model_provider : "")) as string,
              },
              runtime,
            ),
          );
        }
        if(method==="GET"&&path==="/api/workflows/catalog")return json(res,await workflowCatalog(engine.runtime));
        if (path === "/api/workflows/drafts") {
          if (method === "GET") return json(res, drafts.list());
          if (method === "POST") {
            const data = await body(req);
            if(Object.keys(data).some(k=>!["prompt","structured"].includes(k)))throw new HttpError(400,"草稿请求字段无效");
            try{return json(res,drafts.create(data.prompt,data.structured),202);}
            catch(error){throw new HttpError(400,redact((error as Error).message));}
          }
        }
        const draftMatch = path.match(/^\/api\/workflows\/drafts\/([^/]+)(\/commit)?$/);
        if (draftMatch) {
          const [, id, commit] = draftMatch;
          if (method === "GET" && !commit) {
            const draft = drafts.get(id);
            if (!draft) throw new HttpError(404, "工作流草稿不存在");
            return json(res, draft);
          }
          if (method === "POST") {
            const data = await body(req);
            if (Object.keys(data).some((key) => commit || key !== "feedback") ||
              (data.feedback !== undefined &&
                (typeof data.feedback !== "string" || data.feedback.length > 4000)))
              throw new HttpError(400, "草稿请求字段无效");
            let result;
            try {
              result = commit
                ? drafts.commit(id)
                : drafts.restart(id, (data.feedback as string | undefined)?.trim() || undefined);
            } catch (error) {
              throw new HttpError(409, redact((error as Error).message));
            }
            if (!result) throw new HttpError(404, "工作流草稿不存在或已上线");
            return json(res, result, commit ? 200 : 202);
          }
        }
        if (method === "POST" && path.startsWith("/api/workflows/")) {
          const data = await body(req);
          try {
            if (path === "/api/workflows/propose") {
              if (
                Object.keys(data).some(
                  (k) => !["prompt", "structured","previousPlan", "feedback"].includes(k),
                )
              )
                throw new Error("工作流请求字段无效");
              return json(
                res,
                await compiler.propose(
                  data as {
                    prompt: string;
                    previousPlan?: unknown;
                    feedback?: string;
                  },
                ),
              );
            }
            if (path === "/api/workflows/commit")
              return json(
                res,
                compiler.commit(data as unknown as WorkflowPlan, (id) =>
                  scheduler.isRunning(id),
                ),
              );
            if (path === "/api/workflows/run") {
              if (
                Object.keys(data).length !== 1 ||
                typeof data.topicId !== "string"
              )
                throw new Error("请提供 topicId");
              if (!db.topic(data.topicId))
                throw new HttpError(404, "主题不存在");
              return json(res, await executor.runTopic(data.topicId));
            }
          } catch (e) {
            if (e instanceof HttpError) throw e;
            throw new HttpError(
              e instanceof CollectorError
                ? 502
                : /正在运行/.test((e as Error).message)
                  ? 409
                  : 400,
              `工作流处理失败：${redact((e as Error).message)}`,
            );
          }
        }
        const repairMatch = path.match(/^\/api\/jobs\/([^/]+)\/repair$/);
        if (method === "POST" && repairMatch) {
          const id = repairMatch[1],
            data = await body(req);
          if (!db.job(id)) throw new HttpError(404, "任务不存在");
          if (scheduler.isRunning(id))
            throw new HttpError(409, "任务正在运行，请稍后修复");
          if (
            Object.keys(data).some(
              (k) => !["userHint", "apply", "runNow", "proposalId"].includes(k),
            ) ||
            (data.userHint !== undefined &&
              (typeof data.userHint !== "string" ||
                data.userHint.length > 4000)) ||
            (data.apply !== undefined && typeof data.apply !== "boolean") ||
            (data.runNow !== undefined && typeof data.runNow !== "boolean") ||
            (data.runNow === true && data.apply !== true) ||
            (data.apply === true && typeof data.proposalId !== "string")
          )
            throw new HttpError(400, "修复参数无效，应用时请提供 proposalId");
          try {
            return json(
              res,
              data.apply === true
                ? await executor.applyRepair(
                    id,
                    data.proposalId as string,
                    data.runNow === true,
                  )
                : await executor.repairJob(
                    id,
                    data.userHint as string | undefined,
                  ),
            );
          } catch (e) {
            throw new HttpError(
              e instanceof CollectorError
                ? 502
                : /正在运行/.test((e as Error).message)
                  ? 409
                  : 400,
              `修复失败：${redact((e as Error).message)}`,
            );
          }
        }
        if (method === "GET" && path === "/api/briefing")
          return json(res, {
            scoringRule: SCORING_RULE,
            counts: db.briefingSummary(),
            channelHealth: db.jobsWithRuns().map((j) => ({
              id: j.id,
              name: j.name,
              channel: j.channel,
              enabled: j.enabled,
              status: j.lastRun?.status ?? "never_run",
              error: j.lastRun?.error_message,
            })),
            updatedAt: new Date().toISOString(),
          });
        if (method === "GET" && path === "/api/topics")
          return json(res, db.topics());
        if (method === "GET" && path === "/api/feed") {
          const tier = p.get("tier") ?? "featured",
            sort = p.get("sort") ?? "score";
          if (
            !["featured", "candidate", "all"].includes(tier) ||
            !["score", "latest", "recent"].includes(sort)
          )
            throw new HttpError(400, "筛选参数无效");
          const integer = (key: string, fallback: number) => {
            const v = p.has(key) ? Number(p.get(key)) : fallback;
            if (!Number.isSafeInteger(v) || v < (key === "limit" ? 1 : 0))
              throw new HttpError(400, `${key} 必须为有效整数`);
            return v;
          };
          return json(
            res,
            db
              .feed({
                topic: p.get("topic") ?? undefined,
                manualOnly:
                  p.get("manualOnly") === "1" || p.get("manualOnly") === "true",
                tier,
                sort: sort as "score" | "latest" | "recent",
                unread: p.get("unread") === "1",
                bookmarked: p.get("bookmarked") === "1",
                q: p.get("q") ?? undefined,
                limit: integer("limit", 100),
                offset: integer("offset", 0),
              })
              .map(serializeItem),
          );
        }
        if (method === "POST" && path === "/api/ingest/url") {
          const data = await body(req);
          const rawInput =
            typeof data.url === "string"
              ? data.url
              : typeof data.text === "string"
                ? data.text
                : null;
          if (
            rawInput === null ||
            (data.url !== undefined && typeof data.url !== "string") ||
            (data.text !== undefined && typeof data.text !== "string") ||
            (data.topicId !== undefined && typeof data.topicId !== "string") ||
            (data.note !== undefined && typeof data.note !== "string") ||
            (data.preserveOnFailure !== undefined &&
              typeof data.preserveOnFailure !== "boolean")
          )
            throw new HttpError(400, "请提供 URL 和有效主题");
          const extracted = extractFirstHttpUrl(rawInput);
          if (!extracted)
            throw new HttpError(400, "未找到有效的 http 或 https 链接");
          const topicId =
            typeof data.topicId === "string" && data.topicId.trim()
              ? data.topicId.trim()
              : undefined;
          if (topicId && !db.topic(topicId))
            throw new HttpError(400, "主题不存在");
          // Transitional W1B rule: preserve needs_local_action for the 5 matched skills,
          // auth_expired/rate_limited, or explicit preserveOnFailure=true so locked
          // test/ios-shortcut.test.ts (lines 359-381) stays green until W1A merges.
          // Flip to always preserve and update test/ios-shortcut.test.ts after W1A merges.
          const matchedSkill = defaultSkillRegistry.matchUrl(extracted);
          const preserveAllFailures =
            data.preserveOnFailure === true || Boolean(matchedSkill);
          try {
            const result = await ingestUrl(
              {
                url: extracted,
                rawShareText: rawInput,
                topicId,
                note: data.note as string | undefined,
                preserveOnFailure: true,
                preserveFailureCodes: preserveAllFailures
                  ? undefined
                  : ["auth_expired", "rate_limited"],
              },
              db,
              runtime,
            );
            const item = serializeItem(result.item);
            const title = item.title.trim() || item.canonical_url;
            const requestOrigin = parseSafeOrigin(
              req.headers.host,
              req.headers["x-forwarded-proto"],
            );
            const itemPath = `/?topic=manual&item=${encodeURIComponent(item.id)}`;
            const manualPath = "/?topic=manual";
            if (result.status === "needs_local_action") {
              return json(res, {
                ok: true,
                status: "needs_local_action",
                ingest_status: item.ingest_status,
                duplicate: result.duplicate,
                failureCode: result.failureCode ?? item.failure_code,
                failureMessage: result.failureMessage ?? item.failure_message,
                message: `已保留原分享卡片（需本机处理）：${result.failureMessage ?? item.failure_message ?? title}`,
                title,
                extractedUrl: result.extractedUrl,
                itemUrl: requestOrigin
                  ? `${requestOrigin}${itemPath}`
                  : itemPath,
                manualUrl: requestOrigin
                  ? `${requestOrigin}${manualPath}`
                  : manualPath,
                item,
              });
            }
            const status = result.duplicate ? "duplicate" : "ingested";
            const message = result.duplicate
              ? `重复链接，已恢复未读：《${title}》`
              : `已收录：《${title}》`;
            return json(res, {
              ok: true,
              status,
              ingest_status: item.ingest_status,
              duplicate: result.duplicate,
              message,
              title,
              extractedUrl: result.extractedUrl,
              itemUrl: requestOrigin ? `${requestOrigin}${itemPath}` : itemPath,
              manualUrl: requestOrigin
                ? `${requestOrigin}${manualPath}`
                : manualPath,
              item,
            });
          } catch (e) {
            throw new HttpError(
              502,
              `收录失败：${redact(e instanceof Error ? e.message : String(e))}`,
            );
          }
        }
        const itemMatch = path.match(/^\/api\/items\/([^/]+)(\/(state|retry))?$/);
        if (itemMatch) {
          const item = db.item(itemMatch[1]);
          if (!item) throw new HttpError(404, "文章不存在");
          if (method === "GET" && !itemMatch[2])
            return json(res, serializeItem(item));
          if (method === "PATCH" && itemMatch[3] === "state") {
            try {
              return json(
                res,
                serializeItem(db.setItemState(item.id, await body(req))),
              );
            } catch (e) {
              throw new HttpError(400, `状态更新失败：${(e as Error).message}`);
            }
          }
          if (method === "POST" && itemMatch[3] === "retry") {
            const data = await optionalBody(req);
            if (
              Object.keys(data).some((k) => k !== "url") ||
              (data.url !== undefined && typeof data.url !== "string")
            ) {
              throw new HttpError(400, "重试参数无效");
            }
            const result = await retryIngest(item.id, db, runtime, {
              url: data.url as string | undefined,
            });
            const serialized = serializeItem(result.item);
            const title = serialized.title.trim() || serialized.canonical_url;
            return json(res, {
              ok: result.status === "ok",
              status: result.status === "ok" ? "ready" : "needs_local_action",
              ingest_status: serialized.ingest_status,
              failureCode: result.failureCode ?? serialized.failure_code,
              failureMessage:
                result.failureMessage ?? serialized.failure_message,
              message:
                result.status === "ok"
                  ? `重试成功：《${title}》`
                  : `重试仍需本机处理：${result.failureMessage ?? serialized.failure_message ?? title}`,
              item: serialized,
            });
          }
        }
        if (method === "GET" && path === "/api/jobs")
          return json(
            res,
            db
              .jobsWithRuns()
              .map((j) => ({ ...j, running: scheduler.isRunning(j.id) })),
          );
        const jobMatch = path.match(/^\/api\/jobs\/([^/]+)(\/(run|runs))?$/);
        if (jobMatch) {
          const id = jobMatch[1];
          if (!db.job(id)) throw new HttpError(404, "任务不存在");
          if (method === "GET" && jobMatch[3] === "runs")
            return json(res, db.jobRuns(id));
          if (method === "POST" && jobMatch[3] === "run") {
            if (scheduler.isRunning(id))
              throw new HttpError(409, "任务正在运行，请稍后查看账本");
            return json(res, {
              result: await scheduler.run(id),
              job: db.jobsWithRuns().find((j) => j.id === id),
            });
          }
          if (method === "PATCH" && !jobMatch[2]) {
            const data = await body(req);
            if (
              Object.keys(data).length !== 1 ||
              typeof data.enabled !== "boolean"
            )
              throw new HttpError(400, "仅支持 enabled 布尔字段");
            db.sql
              .prepare(
                "UPDATE fetch_jobs SET enabled=?,updated_at=? WHERE id=?",
              )
              .run(Number(data.enabled), new Date().toISOString(), id);
            return json(
              res,
              db.jobsWithRuns().find((j) => j.id === id),
            );
          }
          if (method === "DELETE" && !jobMatch[2]) {
            if (scheduler.isRunning(id))
              throw new HttpError(409, "请等待任务运行结束后再删除");
            db.sql.prepare("DELETE FROM fetch_jobs WHERE id=?").run(id);
            return json(res, { ok: true });
          }
        }
        if (method === "GET" && path === "/api/doctor")
          return json(res, await doctor(runtime));
        throw new HttpError(404, "接口不存在");
      }
      if (!["GET", "HEAD"].includes(method ?? ""))
        throw new HttpError(405, "不支持此请求方式");
      if (!options.staticDir)
        throw new HttpError(404, "请先运行 npm run build:web");
      const root = resolve(options.staticDir),
        candidate = resolve(root, "." + path);
      if (candidate !== root && !candidate.startsWith(root + sep))
        throw new HttpError(403, "无效路径");
      let file = candidate;
      try {
        if (!(await stat(file)).isFile()) file = resolve(root, "index.html");
      } catch {
        file = resolve(root, "index.html");
      }
      let content: Buffer;
      try {
        content = await readFile(file);
      } catch {
        throw new HttpError(404, "前端尚未构建，请运行 npm run build:web");
      }
      const mime: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon",
      };
      res.writeHead(200, {
        "Content-Type": mime[extname(file)] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'self'; img-src 'self' http: https: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      });
      res.end(method === "HEAD" ? undefined : content);
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : "服务暂时不可用";
      json(
        res,
        {
          ok: false,
          status: "error",
          error: errorMessage,
          message: errorMessage,
        },
        e instanceof HttpError ? e.code : 500,
      );
    }
  });
  if (options.enableScheduler !== false)
    server.once("listening", () => scheduler.start());
  server.once("close", () => {
    void scheduler.stop();
  });
  return Object.assign(server, {
    scheduler,
    shutdown: async () => {
      await scheduler.stop();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      await drafts.drain();
    },
  });
}
