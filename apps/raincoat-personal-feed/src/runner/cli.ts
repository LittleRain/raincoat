#!/usr/bin/env node
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { FeedDB, appRoot } from "../db/index.js";
import { defaultRuntime, type Runtime } from "../collectors/runtime.js";
import {
  defaultSkillRegistry,
  type SkillRegistry,
} from "../skills/registry.js";
import type { LocalAgentClient } from "../learn/index.js";
import type { ProcessMediaItemOptions } from "../media/transcribe.js";
import {
  clearCompanionSession,
  defaultCompanionCredentialPath,
  loadCompanionSession,
  saveCompanionSession,
  toPublicCompanionStatus,
} from "./credentials.js";
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LEASE_SECONDS,
  DEFAULT_MEDIA_TMP_DIR,
  DEFAULT_POLL_INTERVAL_MS,
  RunnerDaemon,
  type RunnerCycleStats,
  type RunnerDaemonEvent,
} from "./daemon.js";
import { SyncClient, normalizeSyncBaseUrl } from "./sync-client.js";

export interface RunnerCliConfig {
  syncUrl: string;
  token: string;
  once: boolean;
  syncPreferences: boolean;
  deviceName: string;
  runnerId?: string;
  pollMs: number;
  heartbeatMs: number;
  leaseSeconds: number;
  concurrency: number;
  dbPath?: string;
  credentialPath: string;
  json: boolean;
}

const runnerCliOptions = {
  "sync-url": { type: "string" },
  token: { type: "string" },
  username: { type: "string" },
  password: { type: "string" },
  "credential-path": { type: "string" },
  once: { type: "boolean" },
  "sync-preferences": { type: "boolean" },
  "device-name": { type: "string" },
  "runner-id": { type: "string" },
  "poll-ms": { type: "string" },
  "heartbeat-ms": { type: "string" },
  "lease-seconds": { type: "string" },
  concurrency: { type: "string" },
  "db-path": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  flagName: string,
): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${flagName} must be a positive integer`);
  }
  return n;
}

export function parseRunnerCliArgs(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): RunnerCliConfig | { help: true } {
  const { values } = parseArgs({
    args,
    options: runnerCliOptions,
    allowPositionals: false,
  });

  if (values.help) {
    return { help: true };
  }

  const credentialPath = values["credential-path"]?.trim()
    ? resolve(values["credential-path"].trim())
    : defaultCompanionCredentialPath(env);
  const savedSession = loadCompanionSession(credentialPath);

  const syncUrlRaw =
    values["sync-url"] ?? env.PFEED_SYNC_URL ?? savedSession?.syncUrl ?? "";
  if (!syncUrlRaw.trim()) {
    throw new Error(
      "Missing --sync-url (or PFEED_SYNC_URL, or run `runner login` first)",
    );
  }
  const syncUrl = normalizeSyncBaseUrl(syncUrlRaw);

  const token = (
    values.token ??
    env.PFEED_RUNNER_TOKEN ??
    savedSession?.credential ??
    ""
  ).trim();
  if (!token) {
    throw new Error(
      "Missing Mac companion login session (run `runner login --sync-url <url> --username <user> --password <pwd>` or set PFEED_RUNNER_TOKEN)",
    );
  }

  const deviceName =
    (
      values["device-name"] ??
      env.PFEED_DEVICE_NAME ??
      savedSession?.deviceName ??
      ""
    ).trim() || hostname();
  const runnerId =
    (values["runner-id"] ?? env.PFEED_RUNNER_ID ?? "").trim() || undefined;

  return {
    syncUrl,
    token,
    once: Boolean(values.once),
    syncPreferences: Boolean(values["sync-preferences"]),
    deviceName,
    runnerId,
    pollMs: parsePositiveInt(
      values["poll-ms"],
      DEFAULT_POLL_INTERVAL_MS,
      "--poll-ms",
    ),
    heartbeatMs: parsePositiveInt(
      values["heartbeat-ms"],
      DEFAULT_HEARTBEAT_INTERVAL_MS,
      "--heartbeat-ms",
    ),
    leaseSeconds: parsePositiveInt(
      values["lease-seconds"],
      DEFAULT_LEASE_SECONDS,
      "--lease-seconds",
    ),
    concurrency: parsePositiveInt(values.concurrency, 1, "--concurrency"),
    dbPath: values["db-path"]?.trim() || undefined,
    credentialPath,
    json: Boolean(values.json),
  };
}

export function runnerUsage(): string {
  return [
    "Usage:",
    "  npm run runner -- login --sync-url <url> --username <user> --password <pwd> [--device-name <name>]",
    "  npm run runner -- status",
    "  npm run runner -- logout",
    "  npm run runner -- [--once] [--sync-preferences] [options]",
    "",
    "Options:",
    "  --sync-url <url>         Sync server base URL (env: PFEED_SYNC_URL)",
    "  --username <user>        Account username or email (for login)",
    "  --password <pwd>         Account password (for login)",
    "  --credential-path <path> Local 0600 session file path (default: .data/sync-companion.json)",
    "  --once                   Send one heartbeat, process one leased batch, then exit",
    "  --sync-preferences       Sync remote preference profile & propose updates from local signals",
    "  --device-name <name>     Device display name (env: PFEED_DEVICE_NAME)",
    "  --runner-id <id>         Stable runner ID (env: PFEED_RUNNER_ID)",
    "  --poll-ms <ms>           Lease poll interval in ms (default: 5000)",
    "  --heartbeat-ms <ms>      Heartbeat interval in ms (default: 30000)",
    "  --lease-seconds <sec>    Lease TTL in seconds (default: 120)",
    "  --concurrency <n>        Max concurrent tasks (default: 1)",
    "  --db-path <path>         Optional local FeedDB SQLite path",
    "  --json                   Emit compact JSON output",
  ].join("\n");
}

export async function runRunnerCli(
  args = process.argv.slice(2),
  deps: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof globalThis.fetch;
    runtime?: Runtime;
    registry?: SkillRegistry;
    agent?: LocalAgentClient;
    mediaOptions?: ProcessMediaItemOptions;
    signal?: AbortSignal;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    installSignalHandlers?: boolean;
  } = {},
): Promise<RunnerCycleStats | void> {
  const envPath = resolve(appRoot, ".env");
  if (!deps.env && existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
  const activeEnv = deps.env ?? process.env;
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const errOut = deps.stderr ?? ((line: string) => console.error(line));

  const subcommand = args[0];
  if (subcommand === "login" || subcommand === "logout" || subcommand === "status") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: runnerCliOptions,
      allowPositionals: false,
    });
    const credentialPath = values["credential-path"]?.trim()
      ? resolve(values["credential-path"].trim())
      : defaultCompanionCredentialPath(activeEnv);

    if (subcommand === "status") {
      const status = toPublicCompanionStatus(loadCompanionSession(credentialPath));
      out(values.json ? JSON.stringify(status) : JSON.stringify(status, null, 2));
      return;
    }

    if (subcommand === "logout") {
      const existing = loadCompanionSession(credentialPath);
      if (existing) {
        await SyncClient.logoutSession({
          syncUrl: existing.syncUrl,
          credential: existing.credential,
          fetch: deps.fetch,
        });
      }
      clearCompanionSession(credentialPath);
      const result = { ok: true, connected: false };
      out(values.json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
      return;
    }

    // subcommand === "login"
    const syncUrlRaw = values["sync-url"] ?? activeEnv.PFEED_SYNC_URL ?? "";
    const username = (values.username ?? "").trim();
    const password = values.password ?? "";
    const deviceName =
      (values["device-name"] ?? activeEnv.PFEED_DEVICE_NAME ?? "").trim() ||
      hostname();
    if (!syncUrlRaw.trim()) {
      throw new Error("请提供 --sync-url <同步服务地址>");
    }
    if (!username || !password) {
      throw new Error("请提供 --username <用户名> 与 --password <密码>");
    }
    const loggedIn = await SyncClient.loginMacCompanion({
      syncUrl: syncUrlRaw,
      username,
      password,
      deviceName,
      fetch: deps.fetch,
    });
    const saved = saveCompanionSession(
      {
        syncUrl: loggedIn.syncUrl,
        username: loggedIn.user.username,
        displayName: loggedIn.user.displayName || loggedIn.user.username,
        deviceId: loggedIn.device.id,
        deviceName: loggedIn.device.deviceName || deviceName,
        credential: loggedIn.credential,
        savedAt: new Date().toISOString(),
      },
      credentialPath,
    );
    const pub = { ok: true, ...toPublicCompanionStatus(saved) };
    out(values.json ? JSON.stringify(pub) : JSON.stringify(pub, null, 2));
    return;
  }

  const parsed = parseRunnerCliArgs(args, activeEnv);
  if ("help" in parsed) {
    out(runnerUsage());
    return;
  }

  const db = new FeedDB(parsed.dbPath);
  const syncClient = new SyncClient({
    syncUrl: parsed.syncUrl,
    token: parsed.token,
    fetch: deps.fetch,
  });

  const onEvent = (event: RunnerDaemonEvent) => {
    if ((parsed.once || parsed.syncPreferences) && parsed.json) return;
    if (parsed.json) {
      out(JSON.stringify(event));
      return;
    }
    if (
      event.type === "heartbeat_error" ||
      event.type === "poll_error" ||
      event.type === "media_warning" ||
      event.type === "translation_warning" ||
      event.type === "preferences_sync_error"
    ) {
      errOut(`[runner] ${event.type}: ${event.detail ?? ""}`);
    } else if (
      event.type === "task_ready" ||
      event.type === "task_needs_local_action" ||
      event.type === "task_failed" ||
      event.type === "task_lease_lost"
    ) {
      out(
        `[runner] ${event.type} queue=${event.queueId ?? "-"} item=${event.itemId ?? "-"}${event.detail ? ` (${event.detail})` : ""}`,
      );
    }
  };

  const daemon = new RunnerDaemon({
    syncClient,
    db,
    runtime: deps.runtime ?? defaultRuntime,
    registry: deps.registry ?? defaultSkillRegistry,
    agent: deps.agent,
    mediaOptions: deps.mediaOptions,
    runnerId: parsed.runnerId,
    deviceName: parsed.deviceName,
    heartbeatIntervalMs: parsed.heartbeatMs,
    pollIntervalMs: parsed.pollMs,
    leaseSeconds: parsed.leaseSeconds,
    concurrency: parsed.concurrency,
    signal: deps.signal,
    onEvent,
  });

  try {
    if (parsed.once) {
      const stats = await daemon.runOnce();
      const preferencesSync = parsed.syncPreferences
        ? await daemon.syncPreferencesAndPropose()
        : undefined;
      const output = {
        ok: true,
        runnerId: daemon.runnerId,
        ...stats,
        ...(preferencesSync ? { preferencesSync } : {}),
      };
      out(parsed.json ? JSON.stringify(output) : JSON.stringify(output, null, 2));
      return preferencesSync ? { ...stats, preferencesSync } : stats;
    }

    if (parsed.syncPreferences) {
      const preferencesSync = await daemon.syncPreferencesAndPropose();
      const output = {
        ok: true,
        runnerId: daemon.runnerId,
        ...preferencesSync,
      };
      out(parsed.json ? JSON.stringify(output) : JSON.stringify(output, null, 2));
      return {
        heartbeatOk: false,
        leased: 0,
        succeeded: 0,
        needsLocalAction: 0,
        failed: 0,
        leaseLost: 0,
        orphanCleanup: {
          baseDir: DEFAULT_MEDIA_TMP_DIR,
          removed: [],
          kept: [],
        },
        preferencesSync,
      };
    }

    const installHandlers = deps.installSignalHandlers ?? true;
    const onStopSignal = () => {
      void daemon.stop();
    };
    if (installHandlers) {
      process.on("SIGINT", onStopSignal);
      process.on("SIGTERM", onStopSignal);
    }
    try {
      await daemon.start();
      if (!parsed.json) {
        out(
          `[runner] online runnerId=${daemon.runnerId} device="${daemon.deviceName}" sync=${syncClient.baseUrl}`,
        );
      }
      await daemon.waitUntilStopped();
    } finally {
      if (installHandlers) {
        process.off("SIGINT", onStopSignal);
        process.off("SIGTERM", onStopSignal);
      }
    }
  } finally {
    db.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  runRunnerCli().catch((error) => {
    console.error(
      JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exitCode = 1;
  });
}
