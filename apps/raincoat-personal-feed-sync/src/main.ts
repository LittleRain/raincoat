import { resolve } from "node:path";
import { SyncDB } from "./db.js";
import { createSyncServer } from "./server.js";
import type { WechatOAuthMode } from "./types.js";

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  return fallback;
}

const host = process.env.SYNC_HOST || "0.0.0.0";
const port = envInt("SYNC_PORT", 3838);
const dbPath = resolve(process.cwd(), process.env.SYNC_DB_PATH || "./.data/sync.sqlite");
const runnerOnlineThresholdSec = envInt("SYNC_RUNNER_ONLINE_THRESHOLD_SEC", 90);
const defaultLeaseTtlSec = envInt("SYNC_LEASE_TTL_SEC", 120);
const maxBodyBytes = envInt("SYNC_MAX_BODY_BYTES", 4 * 1024 * 1024);
const corsOrigins = (process.env.SYNC_CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const inviteRequired = envBool("SYNC_INVITE_REQUIRED", true);
const wechatMode: WechatOAuthMode =
  process.env.WECHAT_OAUTH_MODE?.trim() === "oauth2" ? "oauth2" : "qrconnect";
const wechatReturnOrigins = (process.env.WECHAT_RETURN_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const db = new SyncDB({
  path: dbPath,
  runnerOnlineThresholdSec,
  defaultLeaseTtlSec,
});

const server = createSyncServer({
  db,
  maxBodyBytes,
  corsOrigins,
  publicOrigin: process.env.SYNC_PUBLIC_ORIGIN,
  iosShortcutUrl: process.env.SYNC_IOS_SHORTCUT_ICLOUD_URL,
  inviteRequired,
  wechat: {
    appId: process.env.WECHAT_APP_ID || "",
    appSecret: process.env.WECHAT_APP_SECRET || "",
    mode: wechatMode,
    redirectUri: process.env.WECHAT_REDIRECT_URI || undefined,
    allowedReturnOrigins: wechatReturnOrigins,
  },
});

server.listen(port, host, () => {
  console.log(
    `[raincoat-personal-feed-sync] listening on http://${host}:${port} (db: ${dbPath})`,
  );
});

const shutdown = (signal: string) => {
  console.log(`[raincoat-personal-feed-sync] received ${signal}, shutting down...`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
