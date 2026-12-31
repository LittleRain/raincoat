import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { appRoot } from "../db/index.js";

export interface MacCompanionSession {
  syncUrl: string;
  username: string;
  displayName: string;
  deviceId: string;
  deviceName: string;
  credential: string;
  savedAt: string;
}

export interface PublicCompanionStatus {
  connected: boolean;
  syncUrl?: string;
  username?: string;
  displayName?: string;
  deviceId?: string;
  deviceName?: string;
  savedAt?: string;
}

export function defaultCompanionCredentialPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env.PFEED_SYNC_CREDENTIAL_PATH?.trim();
  if (custom) return resolve(appRoot, custom);
  return resolve(appRoot, ".data/sync-companion.json");
}

export function loadCompanionSession(
  filePath = defaultCompanionCredentialPath(),
): MacCompanionSession | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<MacCompanionSession>;
    if (
      !parsed ||
      typeof parsed.syncUrl !== "string" ||
      !parsed.syncUrl.trim() ||
      typeof parsed.credential !== "string" ||
      !parsed.credential.trim()
    ) {
      return null;
    }
    return {
      syncUrl: parsed.syncUrl.trim(),
      username: typeof parsed.username === "string" ? parsed.username.trim() : "",
      displayName:
        typeof parsed.displayName === "string"
          ? parsed.displayName.trim()
          : typeof parsed.username === "string"
            ? parsed.username.trim()
            : "",
      deviceId: typeof parsed.deviceId === "string" ? parsed.deviceId.trim() : "",
      deviceName:
        typeof parsed.deviceName === "string" ? parsed.deviceName.trim() : "",
      credential: parsed.credential.trim(),
      savedAt:
        typeof parsed.savedAt === "string"
          ? parsed.savedAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveCompanionSession(
  session: MacCompanionSession,
  filePath = defaultCompanionCredentialPath(),
): MacCompanionSession {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const normalized: MacCompanionSession = {
    syncUrl: session.syncUrl.trim(),
    username: session.username.trim(),
    displayName: (session.displayName || session.username).trim(),
    deviceId: session.deviceId.trim(),
    deviceName: session.deviceName.trim(),
    credential: session.credential.trim(),
    savedAt: session.savedAt || new Date().toISOString(),
  };
  writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* Ignore chmod errors on platforms without POSIX modes */
  }
  return normalized;
}

export function clearCompanionSession(
  filePath = defaultCompanionCredentialPath(),
): boolean {
  try {
    if (!existsSync(filePath)) return false;
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function toPublicCompanionStatus(
  session: MacCompanionSession | null,
): PublicCompanionStatus {
  if (!session) return { connected: false };
  return {
    connected: true,
    syncUrl: session.syncUrl,
    username: session.username,
    displayName: session.displayName || session.username,
    deviceId: session.deviceId,
    deviceName: session.deviceName,
    savedAt: session.savedAt,
  };
}
