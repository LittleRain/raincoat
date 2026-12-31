import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { SyncError } from "./db.js";

export const SESSION_COOKIE_NAME = "pfeed_session";
export const DEFAULT_WEB_SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days

const USERNAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/;

export function validateUsername(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !USERNAME_PATTERN.test(trimmed)) {
    throw new SyncError(
      400,
      "INVALID_USERNAME",
      "用户名须为 3-32 位，以字母或数字开头，仅支持字母、数字、下划线、连字符和点号",
    );
  }
  return trimmed.toLowerCase();
}

export function validatePassword(raw: string): string {
  if (typeof raw !== "string" || raw.length < 8) {
    throw new SyncError(400, "INVALID_PASSWORD", "密码长度至少需要 8 位");
  }
  if (raw.length > 128) {
    throw new SyncError(400, "INVALID_PASSWORD", "密码长度不能超过 128 位");
  }
  return raw;
}

export function deriveUsernameBaseFromHandle(handle: string): string {
  const localPart = handle.trim().toLowerCase().split("@")[0] ?? "";
  let cleaned = localPart
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[._-]+$/, "");
  if (!cleaned) cleaned = "user";
  if (cleaned.length < 3) cleaned = `${cleaned}_usr`;
  return cleaned.slice(0, 26);
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  }).toString("hex");
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

export function verifyPassword(
  password: string,
  storedHash: string | null | undefined,
): boolean {
  if (!storedHash || typeof password !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];
  if (
    !Number.isSafeInteger(N) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    !salt ||
    !expectedHex
  ) {
    return false;
  }
  try {
    const expected = Buffer.from(expectedHex, "hex");
    if (expected.length === 0) return false;
    const actual = scryptSync(password, salt, expected.length, { N, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

export function serializeSessionCookie(
  value: string,
  options: { maxAgeSeconds: number; secure: boolean },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}
