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
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LEASE_SECONDS,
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
  deviceName: string;
  runnerId?: string;
  pollMs: number;
  heartbeatMs: number;
  leaseSeconds: number;
  concurrency: number;
  dbPath?: string;
  json: boolean;
}

const runnerCliOptions = {
  "sync-url": { type: "string" },
  token: { type: "string" },
  once: { type: "boolean" },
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

  const syncUrlRaw = values["sync-url"] ?? env.PFEED_SYNC_URL ?? "";
  if (!syncUrlRaw.trim()) {
    throw new Error(
      "Missing --sync-url (or PFEED_SYNC_URL environment variable)",
    );
  }
  const syncUrl = normalizeSyncBaseUrl(syncUrlRaw);

  const token = (values.token ?? env.PFEED_RUNNER_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "Missing --token (or PFEED_RUNNER_TOKEN environment variable)",
    );
  }

  const deviceName =
    (values["device-name"] ?? env.PFEED_DEVICE_NAME ?? "").trim() || hostname();
  const runnerId =
    (values["runner-id"] ?? env.PFEED_RUNNER_ID ?? "").trim() || undefined;

  return {
    syncUrl,
    token,
    once: Boolean(values.once),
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
    json: Boolean(values.json),
  };
}

export function runnerUsage(): string {
  return [
    "Usage: npm run runner -- --sync-url <url> --token <runnerToken> [options]",
    "   or: npm run cli -- runner --sync-url <url> --token <runnerToken> [options]",
    "",
    "Options:",
    "  --sync-url <url>       Sync server base URL (env: PFEED_SYNC_URL)",
    "  --token <token>        Runner-scoped bearer token (env: PFEED_RUNNER_TOKEN)",
    "  --once                 Send one heartbeat, process one leased batch, then exit",
    "  --device-name <name>   Device display name (env: PFEED_DEVICE_NAME)",
    "  --runner-id <id>       Stable runner ID (env: PFEED_RUNNER_ID)",
    "  --poll-ms <ms>         Lease poll interval in ms (default: 5000)",
    "  --heartbeat-ms <ms>    Heartbeat interval in ms (default: 30000)",
    "  --lease-seconds <sec>  Lease TTL in seconds (default: 120)",
    "  --concurrency <n>      Max concurrent tasks (default: 1)",
    "  --db-path <path>       Optional local FeedDB SQLite path",
    "  --json                 Emit compact JSON output",
  ].join("\n");
}

export async function runRunnerCli(
  args = process.argv.slice(2),
  deps: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof globalThis.fetch;
    runtime?: Runtime;
    registry?: SkillRegistry;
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

  const parsed = parseRunnerCliArgs(args, deps.env ?? process.env);
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const errOut = deps.stderr ?? ((line: string) => console.error(line));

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
    if (parsed.once && parsed.json) return;
    if (parsed.json) {
      out(JSON.stringify(event));
      return;
    }
    if (event.type === "heartbeat_error" || event.type === "poll_error") {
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
      out(
        parsed.json
          ? JSON.stringify({ ok: true, runnerId: daemon.runnerId, ...stats })
          : JSON.stringify(
              { ok: true, runnerId: daemon.runnerId, ...stats },
              null,
              2,
            ),
      );
      return stats;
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
