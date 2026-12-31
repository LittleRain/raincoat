import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEVICE_TYPES,
  FAILURE_CODES,
  INGEST_STATUSES,
  MEDIA_TYPES,
  PROPOSAL_STATUSES,
  READ_STATES,
  TOKEN_SCOPES,
  isDeviceType,
  isFailureCode,
  isIngestStatus,
  isMediaType,
  isReadState,
  isScoreTier,
  isTokenScope,
  type ApiTokenMetadata,
  type DeviceType,
  type FailureCode,
  type IngestQueueTask,
  type IngestStatus,
  type Invite,
  type IssuedSession,
  type IssuedToken,
  type ItemDetailView,
  type ItemNote,
  type ItemTranscript,
  type ItemTranslation,
  type ItemView,
  type MediaType,
  type OAuthStateRecord,
  type PreferenceProfileData,
  type PreferenceProfileRecord,
  type PreferenceProposal,
  type ProposalStatus,
  type PublicUser,
  type ReadState,
  type ReadingProgress,
  type RunnerHeartbeat,
  type RunnerStatusSummary,
  type ScoreTier,
  type SessionDevice,
  type TokenScope,
  type User,
  type UserRole,
  type WechatOAuthMode,
  type WechatProfile,
} from "./types.js";
import {
  DEFAULT_WEB_SESSION_TTL_SEC,
  deriveUsernameBaseFromHandle,
  hashPassword,
  validatePassword,
  validateUsername,
  verifyPassword,
} from "./auth-crypto.js";
import {
  canonicalizeSyncUrl,
  detectChannel,
  extractFirstHttpUrl,
  sanitizeShareText,
} from "./url.js";

export class SyncError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "SyncError";
  }
}

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

function makeId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

function generateRawToken(scope: TokenScope): string {
  const shortScope =
    scope === "client" ? "cli" : scope === "runner" ? "run" : "shc";
  return `pfs_${shortScope}_${randomBytes(24).toString("base64url")}`;
}

function generateRawSessionCredential(deviceType: DeviceType): string {
  const shortType =
    deviceType === "web"
      ? "web"
      : deviceType === "mac_companion"
        ? "mac"
        : "shc";
  return `pfs_${shortType}_${randomBytes(32).toString("base64url")}`;
}

export function deviceTypeToScope(deviceType: DeviceType): TokenScope {
  if (deviceType === "mac_companion") return "runner";
  if (deviceType === "ios_shortcut") return "shortcut";
  return "client";
}

export function toPublicUser(user: User): PublicUser {
  const username = (user.username || "").trim() || deriveUsernameBaseFromHandle(user.handle);
  return {
    id: user.id,
    username,
    handle: user.handle,
    displayName: user.display_name || username,
    display_name: user.display_name || username,
    avatarUrl: user.avatar_url || "",
    wechatBound: Boolean(user.wechat_openid || user.wechat_unionid),
    role: user.role,
    status: user.status,
    created_at: user.created_at,
  };
}

function generateInviteCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const pick = (len: number) => {
    const bytes = randomBytes(len);
    let out = "";
    for (let i = 0; i < len; i++) {
      out += chars[bytes[i] % chars.length];
    }
    return out;
  };
  return `PFEED-${pick(4)}-${pick(4)}`;
}

function nowIso(nowMs?: number): string {
  return new Date(nowMs ?? Date.now()).toISOString();
}

export function normalizePreferenceProfile(input: unknown): PreferenceProfileData {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SyncError(400, "INVALID_PREFERENCES", "偏好档案必须为 JSON 对象");
  }
  const obj = input as Record<string, unknown>;
  const readList = (camel: string, snake: string): string[] => {
    const raw = obj[camel] ?? obj[snake];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string")) {
      throw new SyncError(400, "INVALID_PREFERENCES", `${camel} 必须为字符串数组`);
    }
    return raw.map((s) => s.trim()).filter(Boolean);
  };
  return {
    focusTopics: readList("focusTopics", "focus_topics"),
    activeQuestions: readList("activeQuestions", "active_questions"),
    preferredSources: readList("preferredSources", "preferred_sources"),
    avoidList: readList("avoidList", "avoid_list"),
  };
}

export const EMPTY_PREFERENCE_PROFILE: PreferenceProfileData = {
  focusTopics: [],
  activeQuestions: [],
  preferredSources: [],
  avoidList: [],
};

export interface SyncDBOptions {
  path?: string;
  runnerOnlineThresholdSec?: number;
  defaultLeaseTtlSec?: number;
  now?: () => number;
}

export class SyncDB {
  readonly sql: DatabaseSync;
  readonly runnerOnlineThresholdSec: number;
  readonly defaultLeaseTtlSec: number;
  private readonly clock: () => number;

  constructor(options: SyncDBOptions | string = {}) {
    const opts = typeof options === "string" ? { path: options } : options;
    const dbPath = opts.path ?? ":memory:";
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.runnerOnlineThresholdSec = opts.runnerOnlineThresholdSec ?? 90;
    this.defaultLeaseTtlSec = opts.defaultLeaseTtlSec ?? 120;
    this.clock = opts.now ?? (() => Date.now());
    this.sql = new DatabaseSync(dbPath);
    this.sql.exec(
      "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;",
    );
    this.migrate();
  }

  private nowMs(): number {
    return this.clock();
  }

  private nowIso(): string {
    return nowIso(this.nowMs());
  }

  private one<T>(query: string, ...params: SQLInputValue[]): T | undefined {
    return this.sql.prepare(query).get(...params) as T | undefined;
  }

  private all<T>(query: string, ...params: SQLInputValue[]): T[] {
    return this.sql.prepare(query).all(...params) as T[];
  }

  private tx<T>(fn: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.sql.isTransaction) {
        this.sql.exec("ROLLBACK");
      }
      throw error;
    }
  }

  migrate(): void {
    const ingestEnum = INGEST_STATUSES.map((s) => `'${s}'`).join(",");
    const readEnum = READ_STATES.map((s) => `'${s}'`).join(",");
    const mediaEnum = MEDIA_TYPES.map((s) => `'${s}'`).join(",");
    const failureEnum = FAILURE_CODES.map((s) => `'${s}'`).join(",");
    const scopeEnum = TOKEN_SCOPES.map((s) => `'${s}'`).join(",");
    const proposalEnum = PROPOSAL_STATUSES.map((s) => `'${s}'`).join(",");

    this.tx(() => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          handle TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL DEFAULT '',
          invite_code_used TEXT,
          role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','admin')),
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS invites (
          code TEXT PRIMARY KEY,
          created_by TEXT NOT NULL DEFAULT 'cli',
          note TEXT NOT NULL DEFAULT '',
          max_uses INTEGER NOT NULL DEFAULT 1 CHECK(max_uses >= 1),
          used_count INTEGER NOT NULL DEFAULT 0 CHECK(used_count >= 0),
          expires_at TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS api_tokens (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          scope TEXT NOT NULL CHECK(scope IN (${scopeEnum})),
          label TEXT NOT NULL DEFAULT '',
          last_used_at TEXT,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_api_tokens_user_scope ON api_tokens(user_id, scope);
        CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);

        CREATE TABLE IF NOT EXISTS runner_heartbeats (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          runner_id TEXT NOT NULL,
          device_name TEXT NOT NULL DEFAULT '',
          app_version TEXT NOT NULL DEFAULT '',
          capabilities_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(capabilities_json)),
          status TEXT NOT NULL DEFAULT 'online',
          last_seen_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, runner_id)
        );
        CREATE INDEX IF NOT EXISTS idx_runner_heartbeats_user_seen ON runner_heartbeats(user_id, last_seen_at DESC);

        CREATE TABLE IF NOT EXISTS items (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          external_id TEXT,
          topic_id TEXT NOT NULL DEFAULT 'manual',
          channel TEXT NOT NULL DEFAULT 'manual',
          canonical_url TEXT,
          extracted_url TEXT,
          raw_share_text TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          author TEXT,
          published_at TEXT,
          body_markdown TEXT NOT NULL DEFAULT '',
          summary_one_liner TEXT NOT NULL DEFAULT '',
          key_points_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(key_points_json)),
          media_type TEXT NOT NULL DEFAULT 'article' CHECK(media_type IN (${mediaEnum})),
          media_urls_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(media_urls_json)),
          media_meta_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(media_meta_json)),
          source_lang TEXT NOT NULL DEFAULT 'unknown',
          score REAL,
          score_tier TEXT CHECK(score_tier IS NULL OR score_tier IN ('featured','candidate','filtered')),
          score_reason TEXT NOT NULL DEFAULT '',
          guide_json TEXT CHECK(guide_json IS NULL OR json_valid(guide_json)),
          ingest_status TEXT NOT NULL DEFAULT 'queued' CHECK(ingest_status IN (${ingestEnum})),
          failure_code TEXT CHECK(failure_code IS NULL OR failure_code IN (${failureEnum})),
          failure_message TEXT,
          is_bookmarked INTEGER NOT NULL DEFAULT 0 CHECK(is_bookmarked IN (0,1)),
          is_dismissed INTEGER NOT NULL DEFAULT 0 CHECK(is_dismissed IN (0,1)),
          sync_version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_items_user_updated ON items(user_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_items_user_status ON items(user_id, ingest_status);
        CREATE INDEX IF NOT EXISTS idx_items_user_url ON items(user_id, canonical_url);
        CREATE INDEX IF NOT EXISTS idx_items_user_ext ON items(user_id, external_id);

        CREATE TABLE IF NOT EXISTS ingest_queue (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          raw_share_text TEXT NOT NULL DEFAULT '',
          extracted_url TEXT,
          detected_channel TEXT NOT NULL DEFAULT 'manual',
          topic_id TEXT NOT NULL DEFAULT 'manual',
          status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN (${ingestEnum})),
          failure_code TEXT CHECK(failure_code IS NULL OR failure_code IN (${failureEnum})),
          failure_message TEXT,
          retry_count INTEGER NOT NULL DEFAULT 0 CHECK(retry_count >= 0),
          lease_owner TEXT,
          lease_token TEXT,
          lease_until TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ingest_queue_lease ON ingest_queue(user_id, status, lease_until, created_at);
        CREATE INDEX IF NOT EXISTS idx_ingest_queue_item ON ingest_queue(user_id, item_id);

        CREATE TABLE IF NOT EXISTS item_translations (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          target_lang TEXT NOT NULL DEFAULT 'zh-CN',
          summary_zh TEXT NOT NULL DEFAULT '',
          glossary_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(glossary_json)),
          paragraphs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(paragraphs_json)),
          status TEXT NOT NULL DEFAULT 'ready',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, item_id)
        );

        CREATE TABLE IF NOT EXISTS item_transcripts (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          source_type TEXT NOT NULL DEFAULT 'unknown',
          language TEXT NOT NULL DEFAULT 'unknown',
          duration_sec REAL,
          segments_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(segments_json)),
          guide_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(guide_json)),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, item_id)
        );

        CREATE TABLE IF NOT EXISTS item_notes (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          quote_excerpt TEXT NOT NULL DEFAULT '',
          body_markdown TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_item_notes_user_item ON item_notes(user_id, item_id, created_at);

        CREATE TABLE IF NOT EXISTS reading_progress (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          read_state TEXT NOT NULL DEFAULT 'unread' CHECK(read_state IN (${readEnum})),
          scroll_percent REAL NOT NULL DEFAULT 0 CHECK(scroll_percent >= 0 AND scroll_percent <= 100),
          playback_seconds REAL NOT NULL DEFAULT 0 CHECK(playback_seconds >= 0),
          client_updated_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, item_id)
        );

        CREATE TABLE IF NOT EXISTS preference_profiles (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          profile_json TEXT NOT NULL CHECK(json_valid(profile_json)),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, version)
        );

        CREATE TABLE IF NOT EXISTS preference_proposals (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          base_version INTEGER NOT NULL,
          proposed_json TEXT NOT NULL CHECK(json_valid(proposed_json)),
          diff_summary TEXT NOT NULL DEFAULT '',
          evidence_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_json)),
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN (${proposalEnum})),
          resolved_profile_version INTEGER,
          created_at TEXT NOT NULL,
          resolved_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_preference_proposals_user_status ON preference_proposals(user_id, status, created_at DESC);

        INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
      `);

      // v2 lossless migration: standard username/password, WeChat OAuth, unified sessions & oauth_states
      const userCols = new Set(
        this.all<{ name: string }>("PRAGMA table_info(users)").map((c) => c.name),
      );
      if (!userCols.has("username")) {
        this.sql.exec("ALTER TABLE users ADD COLUMN username TEXT;");
      }
      if (!userCols.has("password_hash")) {
        this.sql.exec("ALTER TABLE users ADD COLUMN password_hash TEXT;");
      }
      if (!userCols.has("wechat_openid")) {
        this.sql.exec("ALTER TABLE users ADD COLUMN wechat_openid TEXT;");
      }
      if (!userCols.has("wechat_unionid")) {
        this.sql.exec("ALTER TABLE users ADD COLUMN wechat_unionid TEXT;");
      }
      if (!userCols.has("avatar_url")) {
        this.sql.exec("ALTER TABLE users ADD COLUMN avatar_url TEXT NOT NULL DEFAULT '';");
      }

      // Backfill username for legacy users without one (preserving uniqueness case-insensitively)
      const existingUsernames = new Set(
        this.all<{ username: string | null }>(
          "SELECT username FROM users WHERE username IS NOT NULL AND trim(username) != ''",
        ).map((r) => r.username!.trim().toLowerCase()),
      );
      const usersMissingUsername = this.all<{ id: string; handle: string }>(
        "SELECT id, handle FROM users WHERE username IS NULL OR trim(username) = '' ORDER BY created_at ASC, rowid ASC",
      );
      for (const row of usersMissingUsername) {
        const base = deriveUsernameBaseFromHandle(row.handle);
        let candidate = base;
        let suffix = 1;
        while (existingUsernames.has(candidate.toLowerCase())) {
          candidate = `${base.slice(0, 26)}_${suffix}`;
          suffix++;
        }
        existingUsernames.add(candidate.toLowerCase());
        this.sql
          .prepare("UPDATE users SET username = ? WHERE id = ?")
          .run(candidate, row.id);
      }

      const deviceEnum = DEVICE_TYPES.map((s) => `'${s}'`).join(",");
      this.sql.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase
          ON users(username COLLATE NOCASE) WHERE username IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wechat_openid
          ON users(wechat_openid) WHERE wechat_openid IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wechat_unionid
          ON users(wechat_unionid) WHERE wechat_unionid IS NOT NULL;

        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          device_type TEXT NOT NULL CHECK(device_type IN (${deviceEnum})),
          device_name TEXT NOT NULL DEFAULT '',
          credential_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          last_used_at TEXT,
          expires_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_user_device ON sessions(user_id, device_type);
        CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions(credential_hash);

        CREATE TABLE IF NOT EXISTS oauth_states (
          state TEXT PRIMARY KEY,
          provider TEXT NOT NULL DEFAULT 'wechat',
          mode TEXT NOT NULL DEFAULT 'qrconnect',
          return_to TEXT NOT NULL DEFAULT '/pfeed/',
          bind_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);

        INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
      `);
    });
  }

  close(): void {
    this.sql.close();
  }

  // ===================== Invites & Users =====================

  createInvite(options: {
    code?: string;
    maxUses?: number;
    expiresAt?: string | null;
    note?: string;
    createdBy?: string;
  } = {}): Invite {
    const code = (options.code?.trim() || generateInviteCode()).toUpperCase();
    if (!/^[A-Z0-9_-]{4,64}$/.test(code)) {
      throw new SyncError(400, "INVALID_INVITE_CODE", "邀请码仅支持 4-64 位字母、数字、连字符或下划线");
    }
    const maxUses = options.maxUses ?? 1;
    if (!Number.isSafeInteger(maxUses) || maxUses < 1) {
      throw new SyncError(400, "INVALID_MAX_USES", "maxUses 必须为正整数");
    }
    let expiresAt: string | null = null;
    if (options.expiresAt) {
      const parsed = new Date(options.expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new SyncError(400, "INVALID_EXPIRES_AT", "expiresAt 必须为有效时间");
      }
      expiresAt = parsed.toISOString();
    }
    const createdAt = this.nowIso();
    try {
      this.sql
        .prepare(
          `INSERT INTO invites (code, created_by, note, max_uses, used_count, expires_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, 0, ?, NULL, ?)`,
        )
        .run(
          code,
          options.createdBy?.trim() || "cli",
          options.note?.trim() || "",
          maxUses,
          expiresAt,
          createdAt,
        );
    } catch (e) {
      if (String(e).includes("UNIQUE")) {
        throw new SyncError(409, "INVITE_EXISTS", "邀请码已存在");
      }
      throw e;
    }
    return this.one<Invite>("SELECT * FROM invites WHERE code = ?", code)!;
  }

  listInvites(): Invite[] {
    return this.all<Invite>("SELECT * FROM invites ORDER BY created_at DESC");
  }

  revokeInvite(code: string): boolean {
    const normalized = code.trim().toUpperCase();
    const res = this.sql
      .prepare(
        "UPDATE invites SET revoked_at = ? WHERE code = ? AND revoked_at IS NULL",
      )
      .run(this.nowIso(), normalized);
    return Number(res.changes) > 0;
  }

  private allocateUniqueUsername(base: string): string {
    const cleanBase = base.slice(0, 26);
    let candidate = cleanBase;
    let suffix = 1;
    while (
      this.one<{ id: string }>(
        "SELECT id FROM users WHERE username = ? COLLATE NOCASE",
        candidate,
      )
    ) {
      candidate = `${cleanBase}_${suffix}`;
      suffix++;
    }
    return candidate.toLowerCase();
  }

  createUserDirect(options: {
    handle?: string;
    username?: string;
    password?: string;
    displayName?: string;
    role?: UserRole;
  }): { user: User; token: IssuedToken } {
    const rawHandle = (options.handle ?? options.username ?? "").trim().toLowerCase();
    if (!rawHandle || rawHandle.length > 120 || /\s/.test(rawHandle)) {
      throw new SyncError(400, "INVALID_HANDLE", "用户名/邮箱不能为空且不能包含空格");
    }
    const validatedUsername = options.username
      ? validateUsername(options.username)
      : null;
    const passwordHash = options.password
      ? hashPassword(validatePassword(options.password))
      : null;
    const role: UserRole = options.role ?? "member";
    const now = this.nowIso();
    return this.tx(() => {
      const existing = this.one<{ id: string }>(
        "SELECT id FROM users WHERE handle = ? COLLATE NOCASE",
        rawHandle,
      );
      if (existing) {
        throw new SyncError(409, "HANDLE_TAKEN", "该用户名/邮箱已被注册");
      }
      let username: string;
      if (validatedUsername) {
        const dupUsername = this.one<{ id: string }>(
          "SELECT id FROM users WHERE username = ? COLLATE NOCASE",
          validatedUsername,
        );
        if (dupUsername) {
          throw new SyncError(409, "USERNAME_TAKEN", "该用户名已被占用");
        }
        username = validatedUsername;
      } else {
        username = this.allocateUniqueUsername(
          deriveUsernameBaseFromHandle(rawHandle),
        );
      }
      const userId = makeId("usr");
      this.sql
        .prepare(
          `INSERT INTO users (id, handle, username, display_name, password_hash, wechat_openid, wechat_unionid, avatar_url, invite_code_used, role, status, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, '', NULL, ?, 'active', ?)`,
        )
        .run(
          userId,
          rawHandle,
          username,
          options.displayName?.trim() || username,
          passwordHash,
          role,
          now,
        );
      this.sql
        .prepare(
          `INSERT INTO preference_profiles (user_id, version, profile_json, updated_at)
           VALUES (?, 1, ?, ?)`,
        )
        .run(userId, JSON.stringify(EMPTY_PREFERENCE_PROFILE), now);
      const token = this.insertTokenRow(userId, "client", "initial-client", now);
      const user = this.one<User>("SELECT * FROM users WHERE id = ?", userId)!;
      return { user, token };
    });
  }

  listUsers(): User[] {
    return this.all<User>("SELECT * FROM users ORDER BY created_at DESC");
  }

  findUserByIdOrHandle(idOrHandle: string): User | undefined {
    const value = idOrHandle.trim();
    if (!value) return undefined;
    return (
      this.one<User>("SELECT * FROM users WHERE id = ?", value) ??
      this.one<User>(
        "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
        value,
      ) ??
      this.one<User>(
        "SELECT * FROM users WHERE handle = ? COLLATE NOCASE",
        value,
      )
    );
  }

  findUserByLoginIdentifier(identifier: string): User | undefined {
    const value = identifier.trim();
    if (!value) return undefined;
    return (
      this.one<User>(
        "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
        value,
      ) ??
      this.one<User>(
        "SELECT * FROM users WHERE handle = ? COLLATE NOCASE",
        value,
      )
    );
  }

  setUserPassword(options: {
    userRef: string;
    password: string;
    username?: string;
    displayName?: string;
  }): User {
    const password = validatePassword(options.password);
    const nextUsername =
      options.username !== undefined && options.username.trim() !== ""
        ? validateUsername(options.username)
        : undefined;
    const passwordHash = hashPassword(password);

    return this.tx(() => {
      const user = this.findUserByIdOrHandle(options.userRef);
      if (!user) {
        throw new SyncError(404, "USER_NOT_FOUND", `找不到用户: ${options.userRef}`);
      }
      if (nextUsername) {
        const conflict = this.one<{ id: string }>(
          "SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?",
          nextUsername,
          user.id,
        );
        if (conflict) {
          throw new SyncError(409, "USERNAME_TAKEN", "该用户名已被其他账号占用");
        }
      }
      const finalUsername = nextUsername ?? user.username;
      const finalDisplayName = options.displayName?.trim() || user.display_name;
      this.sql
        .prepare(
          "UPDATE users SET username = ?, password_hash = ?, display_name = ? WHERE id = ?",
        )
        .run(finalUsername, passwordHash, finalDisplayName, user.id);
      return this.one<User>("SELECT * FROM users WHERE id = ?", user.id)!;
    });
  }

  registerAccount(options: {
    username: string;
    password: string;
    inviteCode?: string;
    inviteRequired?: boolean;
    displayName?: string;
    deviceName?: string;
  }): { user: User; session: IssuedSession } {
    const username = validateUsername(options.username);
    const password = validatePassword(options.password);
    const inviteRequired = options.inviteRequired !== false;
    const inviteCode = (options.inviteCode ?? "").trim().toUpperCase();
    if (inviteRequired && !inviteCode) {
      throw new SyncError(400, "INVITE_REQUIRED", "请提供有效邀请码");
    }
    const passwordHash = hashPassword(password);
    const now = this.nowIso();

    return this.tx(() => {
      if (inviteCode) {
        const invite = this.one<Invite>(
          "SELECT * FROM invites WHERE code = ?",
          inviteCode,
        );
        if (!invite) {
          throw new SyncError(403, "INVITE_INVALID", "邀请码无效");
        }
        if (invite.revoked_at) {
          throw new SyncError(403, "INVITE_REVOKED", "邀请码已撤销");
        }
        if (invite.expires_at && Date.parse(invite.expires_at) <= this.nowMs()) {
          throw new SyncError(403, "INVITE_EXPIRED", "邀请码已过期");
        }
        if (invite.used_count >= invite.max_uses) {
          throw new SyncError(403, "INVITE_EXHAUSTED", "邀请码已用尽");
        }
      }

      const existing = this.one<{ id: string }>(
        "SELECT id FROM users WHERE username = ? COLLATE NOCASE OR handle = ? COLLATE NOCASE",
        username,
        username,
      );
      if (existing) {
        throw new SyncError(409, "USERNAME_TAKEN", "该用户名已被注册");
      }

      if (inviteCode) {
        const updateInvite = this.sql
          .prepare(
            "UPDATE invites SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses",
          )
          .run(inviteCode);
        if (Number(updateInvite.changes) !== 1) {
          throw new SyncError(403, "INVITE_EXHAUSTED", "邀请码已用尽");
        }
      }

      const userId = makeId("usr");
      this.sql
        .prepare(
          `INSERT INTO users (id, handle, username, display_name, password_hash, wechat_openid, wechat_unionid, avatar_url, invite_code_used, role, status, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, '', ?, 'member', 'active', ?)`,
        )
        .run(
          userId,
          username,
          username,
          options.displayName?.trim() || username,
          passwordHash,
          inviteCode || null,
          now,
        );

      this.sql
        .prepare(
          `INSERT INTO preference_profiles (user_id, version, profile_json, updated_at)
           VALUES (?, 1, ?, ?)`,
        )
        .run(userId, JSON.stringify(EMPTY_PREFERENCE_PROFILE), now);

      const session = this.insertSessionRow(
        userId,
        "web",
        options.deviceName?.trim() || "Web 浏览器",
        DEFAULT_WEB_SESSION_TTL_SEC,
        now,
      );
      const user = this.one<User>("SELECT * FROM users WHERE id = ?", userId)!;
      return { user, session };
    });
  }

  loginWithPassword(options: {
    username: string;
    password: string;
    deviceType?: "web" | "mac_companion";
    deviceName?: string;
  }): { user: User; session: IssuedSession } {
    const identifier = options.username.trim();
    if (!identifier) {
      throw new SyncError(400, "INVALID_CREDENTIALS", "请输入用户名或邮箱");
    }
    if (typeof options.password !== "string" || !options.password) {
      throw new SyncError(400, "INVALID_CREDENTIALS", "请输入密码");
    }
    const deviceType = options.deviceType ?? "web";
    if (deviceType !== "web" && deviceType !== "mac_companion") {
      throw new SyncError(400, "INVALID_DEVICE_TYPE", "不支持的登录设备类型");
    }

    const user = this.findUserByLoginIdentifier(identifier);
    if (!user || user.status !== "active") {
      throw new SyncError(401, "INVALID_CREDENTIALS", "用户名或密码错误");
    }
    if (!user.password_hash) {
      throw new SyncError(
        401,
        "PASSWORD_NOT_SET",
        "该账号尚未设置密码，请使用微信登录或由管理员设置密码",
      );
    }
    if (!verifyPassword(options.password, user.password_hash)) {
      throw new SyncError(401, "INVALID_CREDENTIALS", "用户名或密码错误");
    }

    const defaultName =
      deviceType === "mac_companion" ? "Mac 本机同步" : "Web 浏览器";
    const ttl = deviceType === "web" ? DEFAULT_WEB_SESSION_TTL_SEC : null;
    const session = this.createSession(
      user.id,
      deviceType,
      options.deviceName?.trim() || defaultName,
      ttl,
    );
    return { user, session };
  }

  registerWithInvite(options: {
    inviteCode: string;
    handle: string;
    displayName?: string;
    tokenLabel?: string;
  }): { user: User; token: IssuedToken } {
    const inviteCode = options.inviteCode.trim().toUpperCase();
    const handle = options.handle.trim().toLowerCase();
    if (!inviteCode) {
      throw new SyncError(400, "INVITE_REQUIRED", "请提供有效邀请码");
    }
    if (!handle || handle.length > 120 || /\s/.test(handle)) {
      throw new SyncError(400, "INVALID_HANDLE", "请提供有效的用户名或邮箱");
    }
    const now = this.nowIso();

    return this.tx(() => {
      const invite = this.one<Invite>(
        "SELECT * FROM invites WHERE code = ?",
        inviteCode,
      );
      if (!invite) {
        throw new SyncError(403, "INVITE_INVALID", "邀请码无效");
      }
      if (invite.revoked_at) {
        throw new SyncError(403, "INVITE_REVOKED", "邀请码已撤销");
      }
      if (invite.expires_at && Date.parse(invite.expires_at) <= this.nowMs()) {
        throw new SyncError(403, "INVITE_EXPIRED", "邀请码已过期");
      }
      if (invite.used_count >= invite.max_uses) {
        throw new SyncError(403, "INVITE_EXHAUSTED", "邀请码已用尽");
      }

      const existing = this.one<{ id: string }>(
        "SELECT id FROM users WHERE handle = ? COLLATE NOCASE",
        handle,
      );
      if (existing) {
        throw new SyncError(409, "HANDLE_TAKEN", "该用户名/邮箱已被注册");
      }

      const updateInvite = this.sql
        .prepare(
          "UPDATE invites SET used_count = used_count + 1 WHERE code = ? AND used_count < max_uses",
        )
        .run(inviteCode);
      if (Number(updateInvite.changes) !== 1) {
        throw new SyncError(403, "INVITE_EXHAUSTED", "邀请码已用尽");
      }

      const username = this.allocateUniqueUsername(
        deriveUsernameBaseFromHandle(handle),
      );
      const userId = makeId("usr");
      this.sql
        .prepare(
          `INSERT INTO users (id, handle, username, display_name, password_hash, wechat_openid, wechat_unionid, avatar_url, invite_code_used, role, status, created_at)
           VALUES (?, ?, ?, ?, NULL, NULL, NULL, '', ?, 'member', 'active', ?)`,
        )
        .run(
          userId,
          handle,
          username,
          options.displayName?.trim() || handle,
          inviteCode,
          now,
        );

      this.sql
        .prepare(
          `INSERT INTO preference_profiles (user_id, version, profile_json, updated_at)
           VALUES (?, 1, ?, ?)`,
        )
        .run(userId, JSON.stringify(EMPTY_PREFERENCE_PROFILE), now);

      const token = this.insertTokenRow(
        userId,
        "client",
        options.tokenLabel?.trim() || "initial-client",
        now,
      );
      const user = this.one<User>("SELECT * FROM users WHERE id = ?", userId)!;
      return { user, token };
    });
  }

  // ===================== Unified Sessions & Devices =====================

  private insertSessionRow(
    userId: string,
    deviceType: DeviceType,
    deviceName: string,
    ttlSeconds: number | null,
    createdAt: string,
  ): IssuedSession {
    const id = makeId("ses");
    const rawCredential = generateRawSessionCredential(deviceType);
    const credentialHash = hashToken(rawCredential);
    const expiresAt =
      ttlSeconds !== null && ttlSeconds > 0
        ? new Date(this.nowMs() + ttlSeconds * 1000).toISOString()
        : null;
    this.sql
      .prepare(
        `INSERT INTO sessions (id, user_id, device_type, device_name, credential_hash, created_at, last_used_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(
        id,
        userId,
        deviceType,
        deviceName.trim().slice(0, 100),
        credentialHash,
        createdAt,
        expiresAt,
      );
    return {
      id,
      user_id: userId,
      device_type: deviceType,
      device_name: deviceName.trim().slice(0, 100),
      created_at: createdAt,
      last_used_at: null,
      expires_at: expiresAt,
      revoked_at: null,
      raw_credential: rawCredential,
    };
  }

  createSession(
    userId: string,
    deviceType: DeviceType,
    deviceName: string,
    ttlSeconds: number | null = deviceType === "web"
      ? DEFAULT_WEB_SESSION_TTL_SEC
      : null,
  ): IssuedSession {
    if (!isDeviceType(deviceType)) {
      throw new SyncError(400, "INVALID_DEVICE_TYPE", "设备类型无效");
    }
    return this.insertSessionRow(
      userId,
      deviceType,
      deviceName,
      ttlSeconds,
      this.nowIso(),
    );
  }

  authenticateSession(
    rawCredential: string,
    options?: { allowedDeviceTypes?: readonly DeviceType[] },
  ): {
    user: User;
    session: SessionDevice;
    scope: TokenScope;
  } | null {
    if (!rawCredential || rawCredential.length < 16) return null;
    const credentialHash = hashToken(rawCredential);
    const row = this.one<{
      session_id: string;
      session_user_id: string;
      device_type: DeviceType;
      device_name: string;
      session_created_at: string;
      last_used_at: string | null;
      expires_at: string | null;
      revoked_at: string | null;
      user_id: string;
      handle: string;
      username: string;
      display_name: string;
      password_hash: string | null;
      wechat_openid: string | null;
      wechat_unionid: string | null;
      avatar_url: string;
      invite_code_used: string | null;
      role: UserRole;
      user_status: "active" | "disabled";
      user_created_at: string;
    }>(
      `SELECT
         s.id AS session_id,
         s.user_id AS session_user_id,
         s.device_type,
         s.device_name,
         s.created_at AS session_created_at,
         s.last_used_at,
         s.expires_at,
         s.revoked_at,
         u.id AS user_id,
         u.handle,
         u.username,
         u.display_name,
         u.password_hash,
         u.wechat_openid,
         u.wechat_unionid,
         u.avatar_url,
         u.invite_code_used,
         u.role,
         u.status AS user_status,
         u.created_at AS user_created_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.credential_hash = ? AND s.revoked_at IS NULL AND u.status = 'active'`,
      credentialHash,
    );
    if (!row) return null;
    if (row.expires_at && Date.parse(row.expires_at) <= this.nowMs()) {
      return null;
    }
    if (
      options?.allowedDeviceTypes &&
      !options.allowedDeviceTypes.includes(row.device_type)
    ) {
      return null;
    }
    const now = this.nowIso();
    this.sql
      .prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?")
      .run(now, row.session_id);
    return {
      user: {
        id: row.user_id,
        handle: row.handle,
        username: row.username,
        display_name: row.display_name,
        password_hash: row.password_hash,
        wechat_openid: row.wechat_openid,
        wechat_unionid: row.wechat_unionid,
        avatar_url: row.avatar_url ?? "",
        invite_code_used: row.invite_code_used,
        role: row.role,
        status: row.user_status,
        created_at: row.user_created_at,
      },
      session: {
        id: row.session_id,
        user_id: row.session_user_id,
        device_type: row.device_type,
        device_name: row.device_name,
        created_at: row.session_created_at,
        last_used_at: now,
        expires_at: row.expires_at,
        revoked_at: row.revoked_at,
      },
      scope: deviceTypeToScope(row.device_type),
    };
  }

  listDevices(userId: string): SessionDevice[] {
    const nowMs = this.nowMs();
    return this.all<SessionDevice>(
      `SELECT id, user_id, device_type, device_name, created_at, last_used_at, expires_at, revoked_at
       FROM sessions
       WHERE user_id = ? AND revoked_at IS NULL
       ORDER BY COALESCE(last_used_at, created_at) DESC`,
      userId,
    ).filter((s) => !s.expires_at || Date.parse(s.expires_at) > nowMs);
  }

  provisionShortcutDevice(
    userId: string,
    options?: { deviceName?: string; reset?: boolean },
  ): IssuedSession {
    const deviceName = options?.deviceName?.trim() || "iOS 快捷指令";
    const reset = options?.reset !== false;
    const now = this.nowIso();
    return this.tx(() => {
      if (reset) {
        this.sql
          .prepare(
            `UPDATE sessions
             SET revoked_at = ?
             WHERE user_id = ? AND device_type = 'ios_shortcut' AND revoked_at IS NULL`,
          )
          .run(now, userId);
      }
      return this.insertSessionRow(userId, "ios_shortcut", deviceName, null, now);
    });
  }

  revokeSession(userId: string, sessionId: string): boolean {
    const res = this.sql
      .prepare(
        `UPDATE sessions
         SET revoked_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .run(this.nowIso(), sessionId, userId);
    return Number(res.changes) > 0;
  }

  revokeSessionByCredential(rawCredential: string): boolean {
    if (!rawCredential || rawCredential.length < 16) return false;
    const credentialHash = hashToken(rawCredential);
    const now = this.nowIso();
    const res = this.sql
      .prepare(
        `UPDATE sessions
         SET revoked_at = ?
         WHERE credential_hash = ? AND revoked_at IS NULL`,
      )
      .run(now, credentialHash);
    if (Number(res.changes) > 0) return true;
    const tokRes = this.sql
      .prepare(
        `UPDATE api_tokens
         SET revoked_at = ?
         WHERE token_hash = ? AND revoked_at IS NULL`,
      )
      .run(now, credentialHash);
    return Number(tokRes.changes) > 0;
  }

  // ===================== WeChat OAuth States & Account Binding =====================

  createOAuthState(options: {
    provider?: string;
    mode: WechatOAuthMode;
    returnTo: string;
    bindUserId?: string | null;
    ttlSeconds?: number;
  }): OAuthStateRecord {
    const state = randomBytes(24).toString("base64url");
    const createdAt = this.nowIso();
    const ttlSeconds = options.ttlSeconds ?? 300;
    const expiresAt = new Date(this.nowMs() + ttlSeconds * 1000).toISOString();
    return this.tx(() => {
      // Opportunistically clean up expired states
      this.sql
        .prepare("DELETE FROM oauth_states WHERE expires_at <= ?")
        .run(createdAt);
      this.sql
        .prepare(
          `INSERT INTO oauth_states (state, provider, mode, return_to, bind_user_id, created_at, expires_at, consumed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          state,
          options.provider ?? "wechat",
          options.mode,
          options.returnTo,
          options.bindUserId ?? null,
          createdAt,
          expiresAt,
        );
      return this.one<OAuthStateRecord>(
        "SELECT * FROM oauth_states WHERE state = ?",
        state,
      )!;
    });
  }

  consumeOAuthState(state: string): OAuthStateRecord | null {
    const trimmed = state.trim();
    if (!trimmed) return null;
    const now = this.nowIso();
    return this.tx(() => {
      const row = this.one<OAuthStateRecord>(
        "SELECT * FROM oauth_states WHERE state = ?",
        trimmed,
      );
      if (!row || row.consumed_at !== null) return null;
      if (Date.parse(row.expires_at) <= this.nowMs()) return null;
      const res = this.sql
        .prepare(
          "UPDATE oauth_states SET consumed_at = ? WHERE state = ? AND consumed_at IS NULL",
        )
        .run(now, trimmed);
      if (Number(res.changes) !== 1) return null;
      return { ...row, consumed_at: now };
    });
  }

  findOrCreateWechatUser(
    profile: WechatProfile,
    options?: { bindUserId?: string | null },
  ): { user: User; isNewUser: boolean } {
    const openid = profile.openid.trim();
    const unionid = profile.unionid?.trim() || null;
    if (!openid) {
      throw new SyncError(502, "WECHAT_OAUTH_FAILED", "微信未返回有效 openid");
    }
    const now = this.nowIso();

    return this.tx(() => {
      if (options?.bindUserId) {
        const target = this.one<User>(
          "SELECT * FROM users WHERE id = ? AND status = 'active'",
          options.bindUserId,
        );
        if (!target) {
          throw new SyncError(404, "USER_NOT_FOUND", "待绑定的账号不存在或已停用");
        }
        const conflictOpenid = this.one<{ id: string }>(
          "SELECT id FROM users WHERE wechat_openid = ? AND id != ?",
          openid,
          target.id,
        );
        if (conflictOpenid) {
          throw new SyncError(409, "WECHAT_ALREADY_BOUND", "该微信已绑定其他账号");
        }
        if (unionid) {
          const conflictUnion = this.one<{ id: string }>(
            "SELECT id FROM users WHERE wechat_unionid = ? AND id != ?",
            unionid,
            target.id,
          );
          if (conflictUnion) {
            throw new SyncError(409, "WECHAT_ALREADY_BOUND", "该微信已绑定其他账号");
          }
        }
        const nextAvatar = target.avatar_url || profile.headimgurl || "";
        const nextDisplay = target.display_name || profile.nickname || target.username;
        this.sql
          .prepare(
            "UPDATE users SET wechat_openid = ?, wechat_unionid = COALESCE(?, wechat_unionid), avatar_url = ?, display_name = ? WHERE id = ?",
          )
          .run(openid, unionid, nextAvatar, nextDisplay, target.id);
        return {
          user: this.one<User>("SELECT * FROM users WHERE id = ?", target.id)!,
          isNewUser: false,
        };
      }

      const existing =
        (unionid
          ? this.one<User>(
              "SELECT * FROM users WHERE wechat_unionid = ?",
              unionid,
            )
          : undefined) ??
        this.one<User>("SELECT * FROM users WHERE wechat_openid = ?", openid);

      if (existing) {
        if (existing.status !== "active") {
          throw new SyncError(403, "ACCOUNT_DISABLED", "该账号已被停用");
        }
        const nextAvatar = profile.headimgurl || existing.avatar_url || "";
        this.sql
          .prepare(
            "UPDATE users SET wechat_openid = COALESCE(wechat_openid, ?), wechat_unionid = COALESCE(wechat_unionid, ?), avatar_url = ? WHERE id = ?",
          )
          .run(openid, unionid, nextAvatar, existing.id);
        return {
          user: this.one<User>("SELECT * FROM users WHERE id = ?", existing.id)!,
          isNewUser: false,
        };
      }

      const suffixSeed = hashToken(unionid || openid).slice(0, 8);
      const username = this.allocateUniqueUsername(`wx_${suffixSeed}`);
      const displayName = profile.nickname?.trim() || username;
      const avatarUrl = profile.headimgurl?.trim() || "";
      const userId = makeId("usr");
      this.sql
        .prepare(
          `INSERT INTO users (id, handle, username, display_name, password_hash, wechat_openid, wechat_unionid, avatar_url, invite_code_used, role, status, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, NULL, 'member', 'active', ?)`,
        )
        .run(
          userId,
          username,
          username,
          displayName,
          openid,
          unionid,
          avatarUrl,
          now,
        );
      this.sql
        .prepare(
          `INSERT INTO preference_profiles (user_id, version, profile_json, updated_at)
           VALUES (?, 1, ?, ?)`,
        )
        .run(userId, JSON.stringify(EMPTY_PREFERENCE_PROFILE), now);
      return {
        user: this.one<User>("SELECT * FROM users WHERE id = ?", userId)!,
        isNewUser: true,
      };
    });
  }

  // ===================== Legacy API Tokens (backwards compatible) =====================

  private insertTokenRow(
    userId: string,
    scope: TokenScope,
    label: string,
    createdAt: string,
  ): IssuedToken {
    const id = makeId("tok");
    const rawToken = generateRawToken(scope);
    const tokenHash = hashToken(rawToken);
    const tokenPrefix = rawToken.slice(0, 14);
    this.sql
      .prepare(
        `INSERT INTO api_tokens (id, user_id, token_hash, token_prefix, scope, label, last_used_at, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(id, userId, tokenHash, tokenPrefix, scope, label, createdAt);
    return {
      id,
      user_id: userId,
      token_prefix: tokenPrefix,
      scope,
      label,
      last_used_at: null,
      created_at: createdAt,
      revoked_at: null,
      raw_token: rawToken,
    };
  }

  createToken(userId: string, scope: TokenScope, label = ""): IssuedToken {
    if (!isTokenScope(scope)) {
      throw new SyncError(400, "INVALID_SCOPE", "scope 必须为 client、runner 或 shortcut");
    }
    return this.insertTokenRow(userId, scope, label.trim(), this.nowIso());
  }

  listTokens(userId: string): ApiTokenMetadata[] {
    return this.all<ApiTokenMetadata>(
      `SELECT id, user_id, token_prefix, scope, label, last_used_at, created_at, revoked_at
       FROM api_tokens
       WHERE user_id = ?
       ORDER BY created_at DESC`,
      userId,
    );
  }

  revokeToken(userId: string, tokenId: string): boolean {
    const res = this.sql
      .prepare(
        `UPDATE api_tokens
         SET revoked_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .run(this.nowIso(), tokenId, userId);
    return Number(res.changes) > 0;
  }

  authenticateToken(rawToken: string): {
    user: User;
    token: ApiTokenMetadata;
  } | null {
    if (!rawToken || rawToken.length < 16) return null;
    const tokenHash = hashToken(rawToken);
    const row = this.one<{
      token_id: string;
      token_user_id: string;
      token_prefix: string;
      scope: TokenScope;
      label: string;
      last_used_at: string | null;
      token_created_at: string;
      revoked_at: string | null;
      user_id: string;
      handle: string;
      username: string;
      display_name: string;
      password_hash: string | null;
      wechat_openid: string | null;
      wechat_unionid: string | null;
      avatar_url: string;
      invite_code_used: string | null;
      role: UserRole;
      user_status: "active" | "disabled";
      user_created_at: string;
    }>(
      `SELECT
         t.id AS token_id,
         t.user_id AS token_user_id,
         t.token_prefix,
         t.scope,
         t.label,
         t.last_used_at,
         t.created_at AS token_created_at,
         t.revoked_at,
         u.id AS user_id,
         u.handle,
         u.username,
         u.display_name,
         u.password_hash,
         u.wechat_openid,
         u.wechat_unionid,
         u.avatar_url,
         u.invite_code_used,
         u.role,
         u.status AS user_status,
         u.created_at AS user_created_at
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? AND t.revoked_at IS NULL AND u.status = 'active'`,
      tokenHash,
    );
    if (!row) return null;
    const now = this.nowIso();
    this.sql
      .prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
      .run(now, row.token_id);
    return {
      user: {
        id: row.user_id,
        handle: row.handle,
        username: row.username,
        display_name: row.display_name,
        password_hash: row.password_hash,
        wechat_openid: row.wechat_openid,
        wechat_unionid: row.wechat_unionid,
        avatar_url: row.avatar_url ?? "",
        invite_code_used: row.invite_code_used,
        role: row.role,
        status: row.user_status,
        created_at: row.user_created_at,
      },
      token: {
        id: row.token_id,
        user_id: row.token_user_id,
        token_prefix: row.token_prefix,
        scope: row.scope,
        label: row.label,
        last_used_at: now,
        created_at: row.token_created_at,
        revoked_at: row.revoked_at,
      },
    };
  }

  // ===================== Runner Heartbeat & Status =====================

  recordRunnerHeartbeat(
    userId: string,
    input: {
      runnerId: string;
      deviceName?: string;
      appVersion?: string;
      capabilities?: string[];
      status?: string;
    },
  ): RunnerHeartbeat {
    const runnerId = input.runnerId.trim();
    if (!runnerId || runnerId.length > 128) {
      throw new SyncError(400, "INVALID_RUNNER_ID", "runnerId 不能为空且长度不超过 128");
    }
    const capabilities = input.capabilities ?? [];
    if (!Array.isArray(capabilities) || !capabilities.every((c) => typeof c === "string")) {
      throw new SyncError(400, "INVALID_CAPABILITIES", "capabilities 必须为字符串数组");
    }
    const now = this.nowIso();
    this.sql
      .prepare(
        `INSERT INTO runner_heartbeats (user_id, runner_id, device_name, app_version, capabilities_json, status, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, runner_id) DO UPDATE SET
           device_name = excluded.device_name,
           app_version = excluded.app_version,
           capabilities_json = excluded.capabilities_json,
           status = excluded.status,
           last_seen_at = excluded.last_seen_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        runnerId,
        (input.deviceName ?? "").trim(),
        (input.appVersion ?? "").trim(),
        JSON.stringify(capabilities),
        (input.status ?? "online").trim() || "online",
        now,
        now,
      );
    return {
      runner_id: runnerId,
      user_id: userId,
      device_name: (input.deviceName ?? "").trim(),
      app_version: (input.appVersion ?? "").trim(),
      capabilities,
      status: (input.status ?? "online").trim() || "online",
      last_seen_at: now,
      updated_at: now,
    };
  }

  getRunnerStatus(
    userId: string,
    thresholdSeconds = this.runnerOnlineThresholdSec,
  ): RunnerStatusSummary {
    const rows = this.all<{
      runner_id: string;
      user_id: string;
      device_name: string;
      app_version: string;
      capabilities_json: string;
      status: string;
      last_seen_at: string;
      updated_at: string;
    }>(
      `SELECT runner_id, user_id, device_name, app_version, capabilities_json, status, last_seen_at, updated_at
       FROM runner_heartbeats
       WHERE user_id = ?
       ORDER BY last_seen_at DESC`,
      userId,
    );
    const cutoffMs = this.nowMs() - thresholdSeconds * 1000;
    const runners = rows.map((r) => {
      const seenMs = Date.parse(r.last_seen_at);
      const online = !Number.isNaN(seenMs) && seenMs >= cutoffMs && r.status !== "offline";
      return {
        runner_id: r.runner_id,
        user_id: r.user_id,
        device_name: r.device_name,
        app_version: r.app_version,
        capabilities: JSON.parse(r.capabilities_json) as string[],
        status: r.status,
        last_seen_at: r.last_seen_at,
        updated_at: r.updated_at,
        online,
      };
    });
    const lastSeenAt = runners[0]?.last_seen_at ?? null;
    const runnerOnline = runners.some((r) => r.online);
    return {
      runnerOnline,
      lastSeenAt,
      thresholdSeconds,
      runners,
    };
  }

  // ===================== Ingest Queue, Lease, Results, Retry =====================

  enqueueIngest(
    userId: string,
    input: { text?: string; url?: string; topicId?: string },
  ): {
    status: IngestStatus;
    queueId: string;
    itemId: string;
    extractedUrl: string | null;
    detectedChannel: string;
    deduplicated: boolean;
    runnerOnline: boolean;
    lastSeenAt: string | null;
    message: string;
  } {
    const rawText = typeof input.text === "string" ? input.text.trim() : "";
    const rawUrlInput = typeof input.url === "string" ? input.url.trim() : "";
    if (!rawText && !rawUrlInput) {
      throw new SyncError(400, "EMPTY_INGEST", "请提供分享文本 text 或链接 url");
    }
    const topicId =
      typeof input.topicId === "string" && input.topicId.trim()
        ? input.topicId.trim()
        : "manual";
    const combinedRaw = rawText || rawUrlInput;
    const extractedRaw =
      (rawUrlInput ? extractFirstHttpUrl(rawUrlInput) : null) ??
      extractFirstHttpUrl(combinedRaw);
    const extractedUrl = extractedRaw ? canonicalizeSyncUrl(extractedRaw) : null;
    const sanitizedShareText = sanitizeShareText(combinedRaw);
    const detectedChannel = detectChannel(extractedUrl);
    const now = this.nowIso();

    const runnerStatus = this.getRunnerStatus(userId);
    const makeMessage = (dedup: boolean) => {
      if (runnerStatus.runnerOnline) {
        return dedup
          ? "链接已在队列中，本机 Runner 在线处理中"
          : "已入队，本机 Runner 在线处理中";
      }
      if (runnerStatus.lastSeenAt) {
        return dedup
          ? `链接已在队列中，待本机上线同步（上次在线：${runnerStatus.lastSeenAt}）`
          : `已入队，待本机上线同步（上次在线：${runnerStatus.lastSeenAt}）`;
      }
      return dedup
        ? "链接已在队列中，待本机 Runner 绑定并上线同步"
        : "已入队，待本机 Runner 绑定并上线同步";
    };

    return this.tx(() => {
      if (extractedUrl) {
        const existingQueue = this.one<{
          id: string;
          item_id: string;
          status: IngestStatus;
        }>(
          `SELECT id, item_id, status
           FROM ingest_queue
           WHERE user_id = ? AND extracted_url = ? AND status IN ('queued', 'processing')
           ORDER BY created_at DESC
           LIMIT 1`,
          userId,
          extractedUrl,
        );
        if (existingQueue) {
          return {
            status: existingQueue.status,
            queueId: existingQueue.id,
            itemId: existingQueue.item_id,
            extractedUrl,
            detectedChannel,
            deduplicated: true,
            runnerOnline: runnerStatus.runnerOnline,
            lastSeenAt: runnerStatus.lastSeenAt,
            message: makeMessage(true),
          };
        }
      }

      const itemId = makeId("itm");
      const queueId = makeId("que");
      const placeholderTitle =
        sanitizedShareText.split(/\r?\n/)[0]?.slice(0, 120) ||
        extractedUrl ||
        "待本机处理内容";

      this.sql
        .prepare(
          `INSERT INTO items (
             id, user_id, topic_id, channel, canonical_url, extracted_url, raw_share_text,
             title, ingest_status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          itemId,
          userId,
          topicId,
          detectedChannel,
          extractedUrl,
          extractedUrl,
          sanitizedShareText,
          placeholderTitle,
          now,
          now,
        );

      this.sql
        .prepare(
          `INSERT INTO reading_progress (user_id, item_id, read_state, scroll_percent, playback_seconds, client_updated_at, updated_at)
           VALUES (?, ?, 'unread', 0, 0, ?, ?)`,
        )
        .run(userId, itemId, now, now);

      this.sql
        .prepare(
          `INSERT INTO ingest_queue (
             id, user_id, item_id, raw_share_text, extracted_url, detected_channel,
             topic_id, status, retry_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
        )
        .run(
          queueId,
          userId,
          itemId,
          sanitizedShareText,
          extractedUrl,
          detectedChannel,
          topicId,
          now,
          now,
        );

      return {
        status: "queued" as IngestStatus,
        queueId,
        itemId,
        extractedUrl,
        detectedChannel,
        deduplicated: false,
        runnerOnline: runnerStatus.runnerOnline,
        lastSeenAt: runnerStatus.lastSeenAt,
        message: makeMessage(false),
      };
    });
  }

  getQueueStatus(userId: string, queueId: string) {
    const row = this.one<{
      id: string;
      item_id: string;
      status: IngestStatus;
      failure_code: FailureCode | null;
      failure_message: string | null;
      retry_count: number;
      detected_channel: string;
      extracted_url: string | null;
      updated_at: string;
    }>(
      `SELECT id, item_id, status, failure_code, failure_message, retry_count, detected_channel, extracted_url, updated_at
       FROM ingest_queue
       WHERE id = ? AND user_id = ?`,
      queueId,
      userId,
    );
    if (!row) return null;
    const runnerStatus = this.getRunnerStatus(userId);
    return {
      queueId: row.id,
      itemId: row.item_id,
      status: row.status,
      failureCode: row.failure_code,
      failureMessage: row.failure_message,
      retryCount: row.retry_count,
      detectedChannel: row.detected_channel,
      extractedUrl: row.extracted_url,
      runnerOnline: runnerStatus.runnerOnline,
      lastSeenAt: runnerStatus.lastSeenAt,
      updatedAt: row.updated_at,
    };
  }

  leaseTasks(
    userId: string,
    options: { runnerId: string; limit?: number; leaseSeconds?: number },
  ): { tasks: IngestQueueTask[]; leasedAt: string; leaseUntil: string } {
    const runnerId = options.runnerId.trim();
    if (!runnerId) {
      throw new SyncError(400, "INVALID_RUNNER_ID", "runnerId 不能为空");
    }
    const limit = Math.min(Math.max(options.limit ?? 5, 1), 20);
    const leaseSeconds = Math.min(
      Math.max(options.leaseSeconds ?? this.defaultLeaseTtlSec, 10),
      900,
    );
    const nowMs = this.nowMs();
    const leasedAt = nowIso(nowMs);
    const leaseUntil = nowIso(nowMs + leaseSeconds * 1000);

    return this.tx(() => {
      const candidates = this.all<{
        id: string;
        user_id: string;
        item_id: string;
        raw_share_text: string;
        extracted_url: string | null;
        detected_channel: string;
        topic_id: string;
        retry_count: number;
        created_at: string;
      }>(
        `SELECT id, user_id, item_id, raw_share_text, extracted_url, detected_channel, topic_id, retry_count, created_at
         FROM ingest_queue
         WHERE user_id = ?
           AND (
             status = 'queued'
             OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ?)
           )
         ORDER BY created_at ASC
         LIMIT ?`,
        userId,
        leasedAt,
        limit,
      );

      const tasks: IngestQueueTask[] = [];
      for (const row of candidates) {
        const leaseToken = makeId("lse");
        const updated = this.sql
          .prepare(
            `UPDATE ingest_queue
             SET status = 'processing',
                 lease_owner = ?,
                 lease_token = ?,
                 lease_until = ?,
                 updated_at = ?
             WHERE id = ? AND user_id = ?
               AND (
                 status = 'queued'
                 OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ?)
               )`,
          )
          .run(runnerId, leaseToken, leaseUntil, leasedAt, row.id, userId, leasedAt);
        if (Number(updated.changes) !== 1) continue;

        this.sql
          .prepare(
            `UPDATE items
             SET ingest_status = 'processing',
                 sync_version = sync_version + 1,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(leasedAt, row.item_id, userId);

        tasks.push({
          queueId: row.id,
          itemId: row.item_id,
          userId: row.user_id,
          rawShareText: row.raw_share_text,
          extractedUrl: row.extracted_url,
          detectedChannel: row.detected_channel,
          topicId: row.topic_id,
          status: "processing",
          failureCode: null,
          failureMessage: null,
          retryCount: row.retry_count,
          leaseOwner: runnerId,
          leaseToken,
          leaseUntil,
          createdAt: row.created_at,
          updatedAt: leasedAt,
        });
      }

      return { tasks, leasedAt, leaseUntil };
    });
  }

  submitRunnerResult(
    userId: string,
    payload: Record<string, unknown>,
  ): {
    queueId: string;
    itemId: string;
    status: IngestStatus;
    updatedAt: string;
  } {
    const queueId = typeof payload.queueId === "string" ? payload.queueId.trim() : "";
    const itemIdInput = typeof payload.itemId === "string" ? payload.itemId.trim() : "";
    const runnerId = typeof payload.runnerId === "string" ? payload.runnerId.trim() : "";
    const leaseToken =
      typeof payload.leaseToken === "string" ? payload.leaseToken.trim() : "";
    const status = payload.status;

    if (!queueId && !itemIdInput) {
      throw new SyncError(400, "INVALID_PAYLOAD", "必须提供 queueId 或 itemId");
    }
    if (
      !isIngestStatus(status) ||
      status === "queued"
    ) {
      throw new SyncError(
        400,
        "INVALID_STATUS",
        "status 必须为 processing、ready、needs_local_action 或 failed",
      );
    }

    const nowMs = this.nowMs();
    const now = nowIso(nowMs);

    return this.tx(() => {
      const queueRow = queueId
        ? this.one<{
            id: string;
            item_id: string;
            status: IngestStatus;
            lease_owner: string | null;
            lease_token: string | null;
            lease_until: string | null;
          }>(
            `SELECT id, item_id, status, lease_owner, lease_token, lease_until
             FROM ingest_queue
             WHERE id = ? AND user_id = ?`,
            queueId,
            userId,
          )
        : this.one<{
            id: string;
            item_id: string;
            status: IngestStatus;
            lease_owner: string | null;
            lease_token: string | null;
            lease_until: string | null;
          }>(
            `SELECT id, item_id, status, lease_owner, lease_token, lease_until
             FROM ingest_queue
             WHERE item_id = ? AND user_id = ?
             ORDER BY created_at DESC
             LIMIT 1`,
            itemIdInput,
            userId,
          );

      if (!queueRow) {
        throw new SyncError(404, "QUEUE_NOT_FOUND", "队列任务不存在");
      }

      if (itemIdInput && itemIdInput !== queueRow.item_id) {
        throw new SyncError(400, "ITEM_MISMATCH", "queueId 与 itemId 不匹配");
      }

      // Guard against stale lease overwrites when another runner holds an active lease.
      const leaseActive =
        queueRow.lease_token !== null &&
        queueRow.lease_until !== null &&
        Date.parse(queueRow.lease_until) > nowMs;
      if (leaseActive) {
        if (leaseToken && leaseToken !== queueRow.lease_token) {
          throw new SyncError(409, "LEASE_MISMATCH", "任务租约已失效或被其他 Runner 认领");
        }
        if (!leaseToken && runnerId && queueRow.lease_owner && runnerId !== queueRow.lease_owner) {
          throw new SyncError(409, "LEASE_MISMATCH", "任务正由其他 Runner 处理中");
        }
      }

      if (status === "processing") {
        const extendSec =
          typeof payload.extendLeaseSeconds === "number" &&
          Number.isFinite(payload.extendLeaseSeconds) &&
          payload.extendLeaseSeconds >= 10
            ? Math.min(payload.extendLeaseSeconds, 900)
            : this.defaultLeaseTtlSec;
        const nextLeaseUntil = nowIso(nowMs + extendSec * 1000);
        this.sql
          .prepare(
            `UPDATE ingest_queue
             SET status = 'processing',
                 lease_until = ?,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(nextLeaseUntil, now, queueRow.id, userId);
        this.sql
          .prepare(
            `UPDATE items
             SET ingest_status = 'processing',
                 sync_version = sync_version + 1,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(now, queueRow.item_id, userId);
        return {
          queueId: queueRow.id,
          itemId: queueRow.item_id,
          status,
          updatedAt: now,
        };
      }

      if (status === "needs_local_action" || status === "failed") {
        const rawFailureCode = payload.failureCode ?? payload.failure_code;
        if (!isFailureCode(rawFailureCode)) {
          throw new SyncError(
            400,
            "INVALID_FAILURE_CODE",
            `failureCode 必须为 ${FAILURE_CODES.join(" / ")}`,
          );
        }
        const rawFailureMessage = payload.failureMessage ?? payload.failure_message;
        const failureMessage =
          typeof rawFailureMessage === "string" && rawFailureMessage.trim()
            ? rawFailureMessage.trim().slice(0, 1000)
            : status === "needs_local_action"
              ? "需本机处理（登录态失效或受限）"
              : "处理失败";

        const itemPatch =
          payload.item && typeof payload.item === "object" && !Array.isArray(payload.item)
            ? (payload.item as Record<string, unknown>)
            : null;
        const optionalTitle =
          itemPatch && typeof itemPatch.title === "string" && itemPatch.title.trim()
            ? itemPatch.title.trim()
            : null;
        const optionalChannel =
          itemPatch && typeof itemPatch.channel === "string" && itemPatch.channel.trim()
            ? itemPatch.channel.trim()
            : null;

        this.sql
          .prepare(
            `UPDATE items
             SET ingest_status = ?,
                 failure_code = ?,
                 failure_message = ?,
                 title = COALESCE(?, title),
                 channel = COALESCE(?, channel),
                 sync_version = sync_version + 1,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(
            status,
            rawFailureCode,
            failureMessage,
            optionalTitle,
            optionalChannel,
            now,
            queueRow.item_id,
            userId,
          );

        this.sql
          .prepare(
            `UPDATE ingest_queue
             SET status = ?,
                 failure_code = ?,
                 failure_message = ?,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_until = NULL,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(status, rawFailureCode, failureMessage, now, queueRow.id, userId);

        return {
          queueId: queueRow.id,
          itemId: queueRow.item_id,
          status,
          updatedAt: now,
        };
      }

      // status === 'ready'
      const itemData =
        payload.item && typeof payload.item === "object" && !Array.isArray(payload.item)
          ? (payload.item as Record<string, unknown>)
          : {};

      const str = (a: string, b?: string): string | undefined => {
        const v = itemData[a] ?? (b ? itemData[b] : undefined);
        if (v === undefined || v === null) return undefined;
        if (typeof v !== "string") {
          throw new SyncError(400, "INVALID_ITEM_FIELD", `item.${a} 必须为字符串`);
        }
        return v;
      };

      const canonicalUrlRaw = str("canonicalUrl", "canonical_url");
      const canonicalUrl = canonicalUrlRaw ? canonicalizeSyncUrl(canonicalUrlRaw) : null;
      const title = str("title");
      const author = str("author");
      const publishedAt = str("publishedAt", "published_at");
      const channel = str("channel");
      const bodyMarkdown = str("bodyMarkdown", "body_markdown");
      const summaryOneLiner = str("summaryOneLiner", "summary_one_liner");
      const sourceLang = str("sourceLang", "source_lang");
      const scoreReason = str("scoreReason", "score_reason");

      const rawMediaType = itemData.mediaType ?? itemData.media_type;
      let mediaType: MediaType | null = null;
      if (rawMediaType !== undefined && rawMediaType !== null) {
        if (!isMediaType(rawMediaType)) {
          throw new SyncError(400, "INVALID_MEDIA_TYPE", "mediaType 无效");
        }
        mediaType = rawMediaType;
      }

      const rawKeyPoints = itemData.keyPoints ?? itemData.key_points;
      let keyPointsJson: string | null = null;
      if (rawKeyPoints !== undefined) {
        if (!Array.isArray(rawKeyPoints) || !rawKeyPoints.every((x) => typeof x === "string")) {
          throw new SyncError(400, "INVALID_ITEM_FIELD", "keyPoints 必须为字符串数组");
        }
        keyPointsJson = JSON.stringify(rawKeyPoints);
      }

      const rawMediaUrls = itemData.mediaUrls ?? itemData.media_urls;
      let mediaUrlsJson: string | null = null;
      if (rawMediaUrls !== undefined) {
        if (!Array.isArray(rawMediaUrls) || !rawMediaUrls.every((x) => typeof x === "string")) {
          throw new SyncError(400, "INVALID_ITEM_FIELD", "mediaUrls 必须为字符串数组");
        }
        mediaUrlsJson = JSON.stringify(rawMediaUrls);
      }

      const rawMediaMeta = itemData.mediaMeta ?? itemData.media_meta;
      let mediaMetaJson: string | null = null;
      if (rawMediaMeta !== undefined) {
        if (!rawMediaMeta || typeof rawMediaMeta !== "object" || Array.isArray(rawMediaMeta)) {
          throw new SyncError(400, "INVALID_ITEM_FIELD", "mediaMeta 必须为对象");
        }
        mediaMetaJson = JSON.stringify(rawMediaMeta);
      }

      const rawScore = itemData.score;
      let score: number | null = null;
      if (rawScore !== undefined && rawScore !== null) {
        if (typeof rawScore !== "number" || !Number.isFinite(rawScore) || rawScore < 0 || rawScore > 100) {
          throw new SyncError(400, "INVALID_ITEM_FIELD", "score 必须为 0-100 数值");
        }
        score = rawScore;
      }

      const rawScoreTier = itemData.scoreTier ?? itemData.score_tier;
      let scoreTier: ScoreTier | null = null;
      if (rawScoreTier !== undefined && rawScoreTier !== null) {
        if (!isScoreTier(rawScoreTier)) {
          throw new SyncError(400, "INVALID_ITEM_FIELD", "scoreTier 无效");
        }
        scoreTier = rawScoreTier;
      }

      const rawGuide = itemData.guide;
      let guideJson: string | null = null;
      if (rawGuide !== undefined && rawGuide !== null) {
        if (typeof rawGuide !== "object" || Array.isArray(rawGuide)) {
          throw new SyncError(400, "INVALID_ITEM_FIELD", "guide 必须为对象");
        }
        guideJson = JSON.stringify(rawGuide);
      }

      this.sql
        .prepare(
          `UPDATE items
           SET canonical_url = COALESCE(?, canonical_url),
               channel = COALESCE(?, channel),
               title = COALESCE(?, title),
               author = COALESCE(?, author),
               published_at = COALESCE(?, published_at),
               body_markdown = COALESCE(?, body_markdown),
               summary_one_liner = COALESCE(?, summary_one_liner),
               key_points_json = COALESCE(?, key_points_json),
               media_type = COALESCE(?, media_type),
               media_urls_json = COALESCE(?, media_urls_json),
               media_meta_json = COALESCE(?, media_meta_json),
               source_lang = COALESCE(?, source_lang),
               score = COALESCE(?, score),
               score_tier = COALESCE(?, score_tier),
               score_reason = COALESCE(?, score_reason),
               guide_json = COALESCE(?, guide_json),
               ingest_status = 'ready',
               failure_code = NULL,
               failure_message = NULL,
               sync_version = sync_version + 1,
               updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          canonicalUrl,
          channel ?? null,
          title ?? null,
          author ?? null,
          publishedAt ?? null,
          bodyMarkdown ?? null,
          summaryOneLiner ?? null,
          keyPointsJson,
          mediaType,
          mediaUrlsJson,
          mediaMetaJson,
          sourceLang ?? null,
          score,
          scoreTier,
          scoreReason ?? null,
          guideJson,
          now,
          queueRow.item_id,
          userId,
        );

      if (payload.translation && typeof payload.translation === "object" && !Array.isArray(payload.translation)) {
        this.upsertTranslationRow(
          userId,
          queueRow.item_id,
          payload.translation as Record<string, unknown>,
          now,
        );
      }

      if (payload.transcript && typeof payload.transcript === "object" && !Array.isArray(payload.transcript)) {
        this.upsertTranscriptRow(
          userId,
          queueRow.item_id,
          payload.transcript as Record<string, unknown>,
          now,
        );
      }

      this.sql
        .prepare(
          `UPDATE ingest_queue
           SET status = 'ready',
               failure_code = NULL,
               failure_message = NULL,
               lease_owner = NULL,
               lease_token = NULL,
               lease_until = NULL,
               updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(now, queueRow.id, userId);

      return {
        queueId: queueRow.id,
        itemId: queueRow.item_id,
        status: "ready",
        updatedAt: now,
      };
    });
  }

  private upsertTranslationRow(
    userId: string,
    itemId: string,
    tr: Record<string, unknown>,
    now: string,
  ): void {
    const targetLang = String(tr.targetLang ?? tr.target_lang ?? "zh-CN");
    const summaryZh = String(tr.summaryZh ?? tr.summary_zh ?? "");
    const glossary = Array.isArray(tr.glossary) ? tr.glossary : [];
    const paragraphs = Array.isArray(tr.paragraphs) ? tr.paragraphs : [];
    const status = String(tr.status ?? "ready");
    this.sql
      .prepare(
        `INSERT INTO item_translations (user_id, item_id, target_lang, summary_zh, glossary_json, paragraphs_json, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, item_id) DO UPDATE SET
           target_lang = excluded.target_lang,
           summary_zh = excluded.summary_zh,
           glossary_json = excluded.glossary_json,
           paragraphs_json = excluded.paragraphs_json,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        itemId,
        targetLang,
        summaryZh,
        JSON.stringify(glossary),
        JSON.stringify(paragraphs),
        status,
        now,
      );
  }

  private upsertTranscriptRow(
    userId: string,
    itemId: string,
    ts: Record<string, unknown>,
    now: string,
  ): void {
    const sourceType = String(ts.sourceType ?? ts.source_type ?? "local_asr");
    const language = String(ts.language ?? "unknown");
    const rawDuration = ts.durationSec ?? ts.duration_sec;
    const durationSec =
      typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration >= 0
        ? rawDuration
        : null;
    const segments = Array.isArray(ts.segments) ? ts.segments : [];
    const guide =
      ts.guide && typeof ts.guide === "object" && !Array.isArray(ts.guide)
        ? ts.guide
        : {};
    this.sql
      .prepare(
        `INSERT INTO item_transcripts (user_id, item_id, source_type, language, duration_sec, segments_json, guide_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, item_id) DO UPDATE SET
           source_type = excluded.source_type,
           language = excluded.language,
           duration_sec = excluded.duration_sec,
           segments_json = excluded.segments_json,
           guide_json = excluded.guide_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        itemId,
        sourceType,
        language,
        durationSec,
        JSON.stringify(segments),
        JSON.stringify(guide),
        now,
      );
  }

  retryItem(userId: string, itemId: string): {
    status: "queued";
    queueId: string;
    itemId: string;
    retryCount: number;
    runnerOnline: boolean;
    lastSeenAt: string | null;
  } {
    const now = this.nowIso();
    const runnerStatus = this.getRunnerStatus(userId);
    return this.tx(() => {
      const item = this.one<{
        id: string;
        ingest_status: IngestStatus;
        raw_share_text: string;
        extracted_url: string | null;
        channel: string;
        topic_id: string;
      }>(
        `SELECT id, ingest_status, raw_share_text, extracted_url, channel, topic_id
         FROM items
         WHERE id = ? AND user_id = ?`,
        itemId,
        userId,
      );
      if (!item) {
        throw new SyncError(404, "ITEM_NOT_FOUND", "条目不存在");
      }
      if (item.ingest_status !== "needs_local_action" && item.ingest_status !== "failed") {
        throw new SyncError(
          409,
          "ITEM_NOT_RETRYABLE",
          `当前状态为 ${item.ingest_status}，仅 needs_local_action 或 failed 状态可重试`,
        );
      }

      this.sql
        .prepare(
          `UPDATE items
           SET ingest_status = 'queued',
               failure_code = NULL,
               failure_message = NULL,
               sync_version = sync_version + 1,
               updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(now, itemId, userId);

      const existingQueue = this.one<{ id: string; retry_count: number }>(
        `SELECT id, retry_count
         FROM ingest_queue
         WHERE item_id = ? AND user_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
        itemId,
        userId,
      );

      let queueId: string;
      let retryCount: number;
      if (existingQueue) {
        queueId = existingQueue.id;
        retryCount = existingQueue.retry_count + 1;
        this.sql
          .prepare(
            `UPDATE ingest_queue
             SET status = 'queued',
                 failure_code = NULL,
                 failure_message = NULL,
                 retry_count = ?,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_until = NULL,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(retryCount, now, queueId, userId);
      } else {
        queueId = makeId("que");
        retryCount = 1;
        this.sql
          .prepare(
            `INSERT INTO ingest_queue (
               id, user_id, item_id, raw_share_text, extracted_url, detected_channel,
               topic_id, status, retry_count, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 1, ?, ?)`,
          )
          .run(
            queueId,
            userId,
            itemId,
            item.raw_share_text,
            item.extracted_url,
            item.channel,
            item.topic_id,
            now,
            now,
          );
      }

      return {
        status: "queued",
        queueId,
        itemId,
        retryCount,
        runnerOnline: runnerStatus.runnerOnline,
        lastSeenAt: runnerStatus.lastSeenAt,
      };
    });
  }

  // ===================== Feed & Item Detail =====================

  private mapItemRow(row: Record<string, unknown>): ItemView {
    return {
      id: String(row.id),
      external_id: row.external_id ? String(row.external_id) : null,
      topic_id: String(row.topic_id),
      channel: String(row.channel),
      canonical_url: row.canonical_url ? String(row.canonical_url) : null,
      extracted_url: row.extracted_url ? String(row.extracted_url) : null,
      raw_share_text: String(row.raw_share_text ?? ""),
      title: String(row.title ?? ""),
      author: row.author ? String(row.author) : null,
      published_at: row.published_at ? String(row.published_at) : null,
      body_markdown: String(row.body_markdown ?? ""),
      summary_one_liner: String(row.summary_one_liner ?? ""),
      key_points: JSON.parse(String(row.key_points_json ?? "[]")) as string[],
      media_type: (row.media_type as MediaType) ?? "article",
      media_urls: JSON.parse(String(row.media_urls_json ?? "[]")) as string[],
      media_meta: JSON.parse(String(row.media_meta_json ?? "{}")) as Record<string, unknown>,
      source_lang: String(row.source_lang ?? "unknown"),
      score: row.score === null || row.score === undefined ? null : Number(row.score),
      score_tier: (row.score_tier as ScoreTier | null) ?? null,
      score_reason: String(row.score_reason ?? ""),
      guide: row.guide_json ? (JSON.parse(String(row.guide_json)) as Record<string, unknown>) : null,
      ingest_status: row.ingest_status as IngestStatus,
      failure_code: (row.failure_code as FailureCode | null) ?? null,
      failure_message: row.failure_message ? String(row.failure_message) : null,
      is_bookmarked: Boolean(row.is_bookmarked),
      is_dismissed: Boolean(row.is_dismissed),
      sync_version: Number(row.sync_version ?? 1),
      read_state: (row.read_state as ReadState) ?? "unread",
      scroll_percent: Number(row.scroll_percent ?? 0),
      playback_seconds: Number(row.playback_seconds ?? 0),
      note_count: Number(row.note_count ?? 0),
      has_translation: Boolean(row.has_translation),
      has_transcript: Boolean(row.has_transcript),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  listFeed(
    userId: string,
    filters: {
      topic?: string;
      status?: IngestStatus;
      readState?: ReadState;
      channel?: string;
      bookmarked?: boolean;
      includeDismissed?: boolean;
      q?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): ItemView[] {
    const where: string[] = ["i.user_id = ?"];
    const params: SQLInputValue[] = [userId];

    if (filters.topic) {
      where.push("i.topic_id = ?");
      params.push(filters.topic);
    }
    if (filters.status) {
      where.push("i.ingest_status = ?");
      params.push(filters.status);
    }
    if (filters.readState) {
      where.push("COALESCE(p.read_state, 'unread') = ?");
      params.push(filters.readState);
    }
    if (filters.channel) {
      where.push("i.channel = ?");
      params.push(filters.channel);
    }
    if (filters.bookmarked) {
      where.push("i.is_bookmarked = 1");
    }
    if (!filters.includeDismissed) {
      where.push("i.is_dismissed = 0");
    }
    if (filters.q && filters.q.trim()) {
      const pattern = `%${filters.q.trim()}%`;
      where.push("(i.title LIKE ? OR i.summary_one_liner LIKE ? OR i.raw_share_text LIKE ?)");
      params.push(pattern, pattern, pattern);
    }

    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    params.push(limit, offset);

    const rows = this.all<Record<string, unknown>>(
      `SELECT
         i.*,
         COALESCE(p.read_state, 'unread') AS read_state,
         COALESCE(p.scroll_percent, 0) AS scroll_percent,
         COALESCE(p.playback_seconds, 0) AS playback_seconds,
         (SELECT COUNT(1) FROM item_notes n WHERE n.user_id = i.user_id AND n.item_id = i.id AND n.deleted_at IS NULL) AS note_count,
         EXISTS(SELECT 1 FROM item_translations tr WHERE tr.user_id = i.user_id AND tr.item_id = i.id) AS has_translation,
         EXISTS(SELECT 1 FROM item_transcripts ts WHERE ts.user_id = i.user_id AND ts.item_id = i.id) AS has_transcript
       FROM items i
       LEFT JOIN reading_progress p ON p.user_id = i.user_id AND p.item_id = i.id
       WHERE ${where.join(" AND ")}
       ORDER BY i.updated_at DESC, i.created_at DESC
       LIMIT ? OFFSET ?`,
      ...params,
    );
    return rows.map((r) => this.mapItemRow(r));
  }

  getItemDetail(userId: string, itemId: string): ItemDetailView | null {
    const row = this.one<Record<string, unknown>>(
      `SELECT
         i.*,
         COALESCE(p.read_state, 'unread') AS read_state,
         COALESCE(p.scroll_percent, 0) AS scroll_percent,
         COALESCE(p.playback_seconds, 0) AS playback_seconds,
         COALESCE(p.client_updated_at, i.created_at) AS progress_client_updated_at,
         COALESCE(p.updated_at, i.created_at) AS progress_updated_at,
         (SELECT COUNT(1) FROM item_notes n WHERE n.user_id = i.user_id AND n.item_id = i.id AND n.deleted_at IS NULL) AS note_count,
         EXISTS(SELECT 1 FROM item_translations tr WHERE tr.user_id = i.user_id AND tr.item_id = i.id) AS has_translation,
         EXISTS(SELECT 1 FROM item_transcripts ts WHERE ts.user_id = i.user_id AND ts.item_id = i.id) AS has_transcript
       FROM items i
       LEFT JOIN reading_progress p ON p.user_id = i.user_id AND p.item_id = i.id
       WHERE i.id = ? AND i.user_id = ?`,
      itemId,
      userId,
    );
    if (!row) return null;

    const base = this.mapItemRow(row);
    const trRow = this.one<{
      item_id: string;
      target_lang: string;
      summary_zh: string;
      glossary_json: string;
      paragraphs_json: string;
      status: string;
      updated_at: string;
    }>(
      "SELECT * FROM item_translations WHERE user_id = ? AND item_id = ?",
      userId,
      itemId,
    );
    const translation: ItemTranslation | null = trRow
      ? {
          item_id: trRow.item_id,
          target_lang: trRow.target_lang,
          summary_zh: trRow.summary_zh,
          glossary: JSON.parse(trRow.glossary_json) as unknown[],
          paragraphs: JSON.parse(trRow.paragraphs_json) as ItemTranslation["paragraphs"],
          status: trRow.status,
          updated_at: trRow.updated_at,
        }
      : null;

    const tsRow = this.one<{
      item_id: string;
      source_type: string;
      language: string;
      duration_sec: number | null;
      segments_json: string;
      guide_json: string;
      updated_at: string;
    }>(
      "SELECT * FROM item_transcripts WHERE user_id = ? AND item_id = ?",
      userId,
      itemId,
    );
    const transcript: ItemTranscript | null = tsRow
      ? {
          item_id: tsRow.item_id,
          source_type: tsRow.source_type,
          language: tsRow.language,
          duration_sec: tsRow.duration_sec,
          segments: JSON.parse(tsRow.segments_json) as ItemTranscript["segments"],
          guide: JSON.parse(tsRow.guide_json) as Record<string, unknown>,
          updated_at: tsRow.updated_at,
        }
      : null;

    const notes = this.listNotes(userId, itemId);
    const queueRow = this.one<{
      id: string;
      status: IngestStatus;
      retry_count: number;
      failure_code: FailureCode | null;
      failure_message: string | null;
      updated_at: string;
    }>(
      `SELECT id, status, retry_count, failure_code, failure_message, updated_at
       FROM ingest_queue
       WHERE user_id = ? AND item_id = ?
       ORDER BY created_at DESC
       LIMIT 1`,
      userId,
      itemId,
    );

    return {
      ...base,
      translation,
      transcript,
      notes,
      progress: {
        item_id: itemId,
        read_state: base.read_state,
        scroll_percent: base.scroll_percent,
        playback_seconds: base.playback_seconds,
        client_updated_at: String(row.progress_client_updated_at),
        updated_at: String(row.progress_updated_at),
      },
      queue: queueRow
        ? {
            queueId: queueRow.id,
            status: queueRow.status,
            retryCount: queueRow.retry_count,
            failureCode: queueRow.failure_code,
            failureMessage: queueRow.failure_message,
            updatedAt: queueRow.updated_at,
          }
        : null,
    };
  }

  // ===================== Reading Progress =====================

  updateProgress(
    userId: string,
    itemId: string,
    patch: {
      read_state?: ReadState;
      scroll_percent?: number;
      playback_seconds?: number;
      client_updated_at?: string;
      is_bookmarked?: boolean;
      is_dismissed?: boolean;
    },
  ): { applied: boolean; reason?: string; progress: ReadingProgress } {
    if (patch.read_state !== undefined && !isReadState(patch.read_state)) {
      throw new SyncError(400, "INVALID_READ_STATE", "read_state 必须为 unread、reading 或 read");
    }
    if (
      patch.scroll_percent !== undefined &&
      (typeof patch.scroll_percent !== "number" ||
        !Number.isFinite(patch.scroll_percent) ||
        patch.scroll_percent < 0 ||
        patch.scroll_percent > 100)
    ) {
      throw new SyncError(400, "INVALID_SCROLL_PERCENT", "scroll_percent 必须为 0-100 数值");
    }
    if (
      patch.playback_seconds !== undefined &&
      (typeof patch.playback_seconds !== "number" ||
        !Number.isFinite(patch.playback_seconds) ||
        patch.playback_seconds < 0)
    ) {
      throw new SyncError(400, "INVALID_PLAYBACK_SECONDS", "playback_seconds 必须为非负数值");
    }

    const now = this.nowIso();
    let incomingTs = now;
    if (patch.client_updated_at !== undefined) {
      const parsed = new Date(patch.client_updated_at);
      if (Number.isNaN(parsed.getTime())) {
        throw new SyncError(400, "INVALID_TIMESTAMP", "client_updated_at 必须为有效 ISO 时间");
      }
      incomingTs = parsed.toISOString();
    }

    return this.tx(() => {
      const item = this.one<{ id: string }>(
        "SELECT id FROM items WHERE id = ? AND user_id = ?",
        itemId,
        userId,
      );
      if (!item) {
        throw new SyncError(404, "ITEM_NOT_FOUND", "条目不存在");
      }

      const existing = this.one<ReadingProgress>(
        `SELECT item_id, read_state, scroll_percent, playback_seconds, client_updated_at, updated_at
         FROM reading_progress
         WHERE user_id = ? AND item_id = ?`,
        userId,
        itemId,
      );

      if (
        existing &&
        patch.client_updated_at !== undefined &&
        Date.parse(incomingTs) < Date.parse(existing.client_updated_at)
      ) {
        return {
          applied: false,
          reason: "stale_timestamp",
          progress: existing,
        };
      }

      const nextScroll = patch.scroll_percent ?? existing?.scroll_percent ?? 0;
      const nextPlayback = patch.playback_seconds ?? existing?.playback_seconds ?? 0;
      let nextReadState: ReadState = patch.read_state ?? existing?.read_state ?? "unread";
      if (
        patch.read_state === undefined &&
        nextReadState === "unread" &&
        (nextScroll > 0 || nextPlayback > 0)
      ) {
        nextReadState = "reading";
      }

      this.sql
        .prepare(
          `INSERT INTO reading_progress (user_id, item_id, read_state, scroll_percent, playback_seconds, client_updated_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, item_id) DO UPDATE SET
             read_state = excluded.read_state,
             scroll_percent = excluded.scroll_percent,
             playback_seconds = excluded.playback_seconds,
             client_updated_at = excluded.client_updated_at,
             updated_at = excluded.updated_at`,
        )
        .run(userId, itemId, nextReadState, nextScroll, nextPlayback, incomingTs, now);

      if (patch.is_bookmarked !== undefined || patch.is_dismissed !== undefined) {
        this.sql
          .prepare(
            `UPDATE items
             SET is_bookmarked = COALESCE(?, is_bookmarked),
                 is_dismissed = COALESCE(?, is_dismissed),
                 sync_version = sync_version + 1,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(
            patch.is_bookmarked === undefined ? null : Number(patch.is_bookmarked),
            patch.is_dismissed === undefined ? null : Number(patch.is_dismissed),
            now,
            itemId,
            userId,
          );
      }

      return {
        applied: true,
        progress: {
          item_id: itemId,
          read_state: nextReadState,
          scroll_percent: nextScroll,
          playback_seconds: nextPlayback,
          client_updated_at: incomingTs,
          updated_at: now,
        },
      };
    });
  }

  // ===================== Notes CRUD =====================

  private ensureItemOwned(userId: string, itemId: string): void {
    const row = this.one<{ id: string }>(
      "SELECT id FROM items WHERE id = ? AND user_id = ?",
      itemId,
      userId,
    );
    if (!row) {
      throw new SyncError(404, "ITEM_NOT_FOUND", "条目不存在");
    }
  }

  listNotes(userId: string, itemId: string): ItemNote[] {
    this.ensureItemOwned(userId, itemId);
    return this.all<ItemNote>(
      `SELECT id, item_id, quote_excerpt, body_markdown, created_at, updated_at
       FROM item_notes
       WHERE user_id = ? AND item_id = ? AND deleted_at IS NULL
       ORDER BY created_at ASC`,
      userId,
      itemId,
    );
  }

  createNote(
    userId: string,
    itemId: string,
    input: { body_markdown: string; quote_excerpt?: string },
  ): ItemNote {
    this.ensureItemOwned(userId, itemId);
    const bodyMarkdown = input.body_markdown.trim();
    if (!bodyMarkdown) {
      throw new SyncError(400, "INVALID_NOTE", "观点内容 body_markdown 不能为空");
    }
    const quoteExcerpt = (input.quote_excerpt ?? "").trim();
    const id = makeId("not");
    const now = this.nowIso();
    this.sql
      .prepare(
        `INSERT INTO item_notes (id, user_id, item_id, quote_excerpt, body_markdown, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, userId, itemId, quoteExcerpt, bodyMarkdown, now, now);
    return {
      id,
      item_id: itemId,
      quote_excerpt: quoteExcerpt,
      body_markdown: bodyMarkdown,
      created_at: now,
      updated_at: now,
    };
  }

  updateNote(
    userId: string,
    itemId: string,
    noteId: string,
    patch: { body_markdown?: string; quote_excerpt?: string },
  ): ItemNote {
    this.ensureItemOwned(userId, itemId);
    const existing = this.one<ItemNote>(
      `SELECT id, item_id, quote_excerpt, body_markdown, created_at, updated_at
       FROM item_notes
       WHERE id = ? AND item_id = ? AND user_id = ? AND deleted_at IS NULL`,
      noteId,
      itemId,
      userId,
    );
    if (!existing) {
      throw new SyncError(404, "NOTE_NOT_FOUND", "观点卡片不存在");
    }
    const nextBody =
      patch.body_markdown !== undefined ? patch.body_markdown.trim() : existing.body_markdown;
    if (!nextBody) {
      throw new SyncError(400, "INVALID_NOTE", "观点内容 body_markdown 不能为空");
    }
    const nextQuote =
      patch.quote_excerpt !== undefined ? patch.quote_excerpt.trim() : existing.quote_excerpt;
    const now = this.nowIso();
    this.sql
      .prepare(
        `UPDATE item_notes
         SET body_markdown = ?, quote_excerpt = ?, updated_at = ?
         WHERE id = ? AND item_id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .run(nextBody, nextQuote, now, noteId, itemId, userId);
    return {
      ...existing,
      body_markdown: nextBody,
      quote_excerpt: nextQuote,
      updated_at: now,
    };
  }

  deleteNote(userId: string, itemId: string, noteId: string): boolean {
    this.ensureItemOwned(userId, itemId);
    const res = this.sql
      .prepare(
        `UPDATE item_notes
         SET deleted_at = ?, updated_at = ?
         WHERE id = ? AND item_id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .run(this.nowIso(), this.nowIso(), noteId, itemId, userId);
    return Number(res.changes) > 0;
  }

  // ===================== Preference Profile & Proposals =====================

  getPreferences(userId: string, includeHistory = false): {
    current: PreferenceProfileRecord;
    history?: PreferenceProfileRecord[];
  } {
    const rows = this.all<{
      version: number;
      profile_json: string;
      updated_at: string;
    }>(
      `SELECT version, profile_json, updated_at
       FROM preference_profiles
       WHERE user_id = ?
       ORDER BY version DESC`,
      userId,
    );
    const parsed: PreferenceProfileRecord[] = rows.map((r) => ({
      version: r.version,
      profile: JSON.parse(r.profile_json) as PreferenceProfileData,
      updated_at: r.updated_at,
    }));
    const current = parsed[0] ?? {
      version: 0,
      profile: { ...EMPTY_PREFERENCE_PROFILE },
      updated_at: this.nowIso(),
    };
    return includeHistory ? { current, history: parsed } : { current };
  }

  putPreferences(userId: string, rawProfile: unknown): PreferenceProfileRecord {
    const profile = normalizePreferenceProfile(rawProfile);
    const now = this.nowIso();
    return this.tx(() => {
      const latest = this.one<{ max_v: number | null }>(
        "SELECT MAX(version) AS max_v FROM preference_profiles WHERE user_id = ?",
        userId,
      );
      const nextVersion = (latest?.max_v ?? 0) + 1;
      this.sql
        .prepare(
          `INSERT INTO preference_profiles (user_id, version, profile_json, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(userId, nextVersion, JSON.stringify(profile), now);
      return {
        version: nextVersion,
        profile,
        updated_at: now,
      };
    });
  }

  listProposals(userId: string, status?: ProposalStatus): PreferenceProposal[] {
    const rows = status
      ? this.all<Record<string, unknown>>(
          `SELECT * FROM preference_proposals
           WHERE user_id = ? AND status = ?
           ORDER BY created_at DESC`,
          userId,
          status,
        )
      : this.all<Record<string, unknown>>(
          `SELECT * FROM preference_proposals
           WHERE user_id = ?
           ORDER BY created_at DESC`,
          userId,
        );
    return rows.map((r) => ({
      id: String(r.id),
      base_version: Number(r.base_version),
      proposed: JSON.parse(String(r.proposed_json)) as PreferenceProfileData,
      diff_summary: String(r.diff_summary ?? ""),
      evidence: JSON.parse(String(r.evidence_json ?? "[]")) as unknown[],
      status: r.status as ProposalStatus,
      resolved_profile_version:
        r.resolved_profile_version === null || r.resolved_profile_version === undefined
          ? null
          : Number(r.resolved_profile_version),
      created_at: String(r.created_at),
      resolved_at: r.resolved_at ? String(r.resolved_at) : null,
    }));
  }

  createProposal(
    userId: string,
    input: {
      baseVersion?: number;
      proposed: unknown;
      diffSummary?: string;
      evidence?: unknown[];
    },
  ): PreferenceProposal {
    const proposed = normalizePreferenceProfile(input.proposed);
    const evidence = input.evidence ?? [];
    if (!Array.isArray(evidence)) {
      throw new SyncError(400, "INVALID_PROPOSAL", "evidence 必须为数组");
    }
    const now = this.nowIso();
    return this.tx(() => {
      const latest = this.one<{ max_v: number | null }>(
        "SELECT MAX(version) AS max_v FROM preference_profiles WHERE user_id = ?",
        userId,
      );
      const baseVersion = input.baseVersion ?? latest?.max_v ?? 0;
      const id = makeId("prp");
      const diffSummary = (input.diffSummary ?? "").trim();
      this.sql
        .prepare(
          `INSERT INTO preference_proposals (id, user_id, base_version, proposed_json, diff_summary, evidence_json, status, resolved_profile_version, created_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
        )
        .run(
          id,
          userId,
          baseVersion,
          JSON.stringify(proposed),
          diffSummary,
          JSON.stringify(evidence),
          now,
        );
      return {
        id,
        base_version: baseVersion,
        proposed,
        diff_summary: diffSummary,
        evidence,
        status: "pending",
        resolved_profile_version: null,
        created_at: now,
        resolved_at: null,
      };
    });
  }

  resolveProposal(
    userId: string,
    proposalId: string,
    input: { action: "accept" | "edit" | "reject"; editedProfile?: unknown },
  ): {
    proposal: PreferenceProposal;
    profile: PreferenceProfileRecord;
  } {
    if (!["accept", "edit", "reject"].includes(input.action)) {
      throw new SyncError(400, "INVALID_ACTION", "action 必须为 accept、edit 或 reject");
    }
    const now = this.nowIso();
    return this.tx(() => {
      const row = this.one<Record<string, unknown>>(
        `SELECT * FROM preference_proposals WHERE id = ? AND user_id = ?`,
        proposalId,
        userId,
      );
      if (!row) {
        throw new SyncError(404, "PROPOSAL_NOT_FOUND", "偏好提议不存在");
      }
      if (row.status !== "pending") {
        throw new SyncError(409, "PROPOSAL_ALREADY_RESOLVED", `该提议已处理（状态：${row.status}）`);
      }

      const proposedData = JSON.parse(String(row.proposed_json)) as PreferenceProfileData;
      let nextStatus: ProposalStatus;
      let resolvedVersion: number | null = null;
      let finalProfile: PreferenceProfileRecord;

      if (input.action === "reject") {
        nextStatus = "rejected";
        finalProfile = this.getPreferences(userId).current;
      } else {
        const appliedData =
          input.action === "edit"
            ? normalizePreferenceProfile(input.editedProfile)
            : proposedData;
        nextStatus = input.action === "edit" ? "edited" : "accepted";
        const latest = this.one<{ max_v: number | null }>(
          "SELECT MAX(version) AS max_v FROM preference_profiles WHERE user_id = ?",
          userId,
        );
        resolvedVersion = (latest?.max_v ?? 0) + 1;
        this.sql
          .prepare(
            `INSERT INTO preference_profiles (user_id, version, profile_json, updated_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(userId, resolvedVersion, JSON.stringify(appliedData), now);
        finalProfile = {
          version: resolvedVersion,
          profile: appliedData,
          updated_at: now,
        };
      }

      this.sql
        .prepare(
          `UPDATE preference_proposals
           SET status = ?, resolved_profile_version = ?, resolved_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(nextStatus, resolvedVersion, now, proposalId, userId);

      return {
        proposal: {
          id: String(row.id),
          base_version: Number(row.base_version),
          proposed: proposedData,
          diff_summary: String(row.diff_summary ?? ""),
          evidence: JSON.parse(String(row.evidence_json ?? "[]")) as unknown[],
          status: nextStatus,
          resolved_profile_version: resolvedVersion,
          created_at: String(row.created_at),
          resolved_at: now,
        },
        profile: finalProfile,
      };
    });
  }

  // ===================== One-time Local DB Bootstrap =====================

  bootstrapUserData(
    userId: string,
    payload: {
      items?: Array<Record<string, unknown>>;
      preferences?: unknown;
    },
  ): {
    importedItems: number;
    updatedItems: number;
    importedNotes: number;
    importedTranslations: number;
    importedTranscripts: number;
    preferenceVersion: number | null;
  } {
    const now = this.nowIso();
    return this.tx(() => {
      let importedItems = 0;
      let updatedItems = 0;
      let importedNotes = 0;
      let importedTranslations = 0;
      let importedTranscripts = 0;
      let preferenceVersion: number | null = null;

      for (const raw of payload.items ?? []) {
        const canonicalRaw =
          typeof raw.canonical_url === "string"
            ? raw.canonical_url
            : typeof raw.canonicalUrl === "string"
              ? raw.canonicalUrl
              : null;
        const canonicalUrl = canonicalRaw ? canonicalizeSyncUrl(canonicalRaw) : null;
        const externalId =
          typeof raw.external_id === "string"
            ? raw.external_id
            : typeof raw.externalId === "string"
              ? raw.externalId
              : typeof raw.id === "string"
                ? raw.id
                : null;

        let existingId: string | undefined;
        if (canonicalUrl) {
          existingId = this.one<{ id: string }>(
            "SELECT id FROM items WHERE user_id = ? AND canonical_url = ? LIMIT 1",
            userId,
            canonicalUrl,
          )?.id;
        }
        if (!existingId && externalId) {
          existingId = this.one<{ id: string }>(
            "SELECT id FROM items WHERE user_id = ? AND external_id = ? LIMIT 1",
            userId,
            externalId,
          )?.id;
        }

        const ingestStatusRaw = raw.ingest_status ?? raw.ingestStatus ?? "ready";
        const ingestStatus: IngestStatus = isIngestStatus(ingestStatusRaw)
          ? ingestStatusRaw
          : "ready";
        const mediaTypeRaw = raw.media_type ?? raw.mediaType ?? "article";
        const mediaType: MediaType = isMediaType(mediaTypeRaw) ? mediaTypeRaw : "article";
        const scoreTierRaw = raw.score_tier ?? raw.scoreTier ?? null;
        const scoreTier: ScoreTier | null = isScoreTier(scoreTierRaw) ? scoreTierRaw : null;

        const title = String(raw.title ?? "");
        const topicId = String(raw.topic_id ?? raw.topicId ?? "manual");
        const channel = String(raw.channel ?? detectChannel(canonicalUrl));
        const author = typeof raw.author === "string" ? raw.author : null;
        const publishedAt =
          typeof raw.published_at === "string"
            ? raw.published_at
            : typeof raw.publishedAt === "string"
              ? raw.publishedAt
              : null;
        const bodyMarkdown = String(raw.body_markdown ?? raw.bodyMarkdown ?? "");
        const summaryOneLiner = String(raw.summary_one_liner ?? raw.summaryOneLiner ?? "");
        const keyPoints = Array.isArray(raw.key_points ?? raw.keyPoints)
          ? (raw.key_points ?? raw.keyPoints)
          : [];
        const mediaUrls = Array.isArray(raw.media_urls ?? raw.mediaUrls)
          ? (raw.media_urls ?? raw.mediaUrls)
          : [];
        const mediaMeta =
          raw.media_meta && typeof raw.media_meta === "object"
            ? raw.media_meta
            : raw.mediaMeta && typeof raw.mediaMeta === "object"
              ? raw.mediaMeta
              : {};
        const sourceLang = String(raw.source_lang ?? raw.sourceLang ?? "unknown");
        const score = typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : null;
        const scoreReason = String(raw.score_reason ?? raw.scoreReason ?? "");
        const isBookmarked = Boolean(raw.is_bookmarked ?? raw.isBookmarked) ? 1 : 0;
        const isDismissed = Boolean(raw.is_dismissed ?? raw.isDismissed) ? 1 : 0;
        const rawShareText = sanitizeShareText(
          String(raw.raw_share_text ?? raw.rawShareText ?? canonicalUrl ?? title),
        );

        let itemId: string;
        if (existingId) {
          itemId = existingId;
          updatedItems++;
          this.sql
            .prepare(
              `UPDATE items
               SET title = COALESCE(NULLIF(?, ''), title),
                   body_markdown = COALESCE(NULLIF(?, ''), body_markdown),
                   summary_one_liner = COALESCE(NULLIF(?, ''), summary_one_liner),
                   is_bookmarked = ?,
                   is_dismissed = ?,
                   sync_version = sync_version + 1,
                   updated_at = ?
               WHERE id = ? AND user_id = ?`,
            )
            .run(
              title,
              bodyMarkdown,
              summaryOneLiner,
              isBookmarked,
              isDismissed,
              now,
              itemId,
              userId,
            );
        } else {
          itemId = makeId("itm");
          importedItems++;
          this.sql
            .prepare(
              `INSERT INTO items (
                 id, user_id, external_id, topic_id, channel, canonical_url, extracted_url,
                 raw_share_text, title, author, published_at, body_markdown, summary_one_liner,
                 key_points_json, media_type, media_urls_json, media_meta_json, source_lang,
                 score, score_tier, score_reason, ingest_status, is_bookmarked, is_dismissed,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              itemId,
              userId,
              externalId,
              topicId,
              channel,
              canonicalUrl,
              canonicalUrl,
              rawShareText,
              title,
              author,
              publishedAt,
              bodyMarkdown,
              summaryOneLiner,
              JSON.stringify(keyPoints),
              mediaType,
              JSON.stringify(mediaUrls),
              JSON.stringify(mediaMeta),
              sourceLang,
              score,
              scoreTier,
              scoreReason,
              ingestStatus,
              isBookmarked,
              isDismissed,
              now,
              now,
            );
        }

        // Reading progress
        const rawReadState = raw.read_state ?? raw.readState ?? (raw.is_read ? "read" : "unread");
        const readState: ReadState = isReadState(rawReadState) ? rawReadState : "unread";
        const scrollPercent =
          typeof (raw.scroll_percent ?? raw.scrollPercent) === "number"
            ? Math.min(Math.max(Number(raw.scroll_percent ?? raw.scrollPercent), 0), 100)
            : 0;
        const playbackSeconds =
          typeof (raw.playback_seconds ?? raw.playbackSeconds) === "number"
            ? Math.max(Number(raw.playback_seconds ?? raw.playbackSeconds), 0)
            : 0;
        this.sql
          .prepare(
            `INSERT INTO reading_progress (user_id, item_id, read_state, scroll_percent, playback_seconds, client_updated_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, item_id) DO UPDATE SET
               read_state = excluded.read_state,
               scroll_percent = excluded.scroll_percent,
               playback_seconds = excluded.playback_seconds,
               updated_at = excluded.updated_at`,
          )
          .run(userId, itemId, readState, scrollPercent, playbackSeconds, now, now);

        if (raw.translation && typeof raw.translation === "object" && !Array.isArray(raw.translation)) {
          this.upsertTranslationRow(
            userId,
            itemId,
            raw.translation as Record<string, unknown>,
            now,
          );
          importedTranslations++;
        }

        if (raw.transcript && typeof raw.transcript === "object" && !Array.isArray(raw.transcript)) {
          this.upsertTranscriptRow(
            userId,
            itemId,
            raw.transcript as Record<string, unknown>,
            now,
          );
          importedTranscripts++;
        }

        if (Array.isArray(raw.notes)) {
          for (const n of raw.notes) {
            if (!n || typeof n !== "object" || Array.isArray(n)) continue;
            const noteObj = n as Record<string, unknown>;
            const body = String(noteObj.body_markdown ?? noteObj.bodyMarkdown ?? "").trim();
            if (!body) continue;
            const quote = String(noteObj.quote_excerpt ?? noteObj.quoteExcerpt ?? "").trim();
            this.sql
              .prepare(
                `INSERT INTO item_notes (id, user_id, item_id, quote_excerpt, body_markdown, created_at, updated_at, deleted_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
              )
              .run(makeId("not"), userId, itemId, quote, body, now, now);
            importedNotes++;
          }
        }
      }

      if (payload.preferences !== undefined && payload.preferences !== null) {
        const profile = normalizePreferenceProfile(payload.preferences);
        const latest = this.one<{ max_v: number | null }>(
          "SELECT MAX(version) AS max_v FROM preference_profiles WHERE user_id = ?",
          userId,
        );
        preferenceVersion = (latest?.max_v ?? 0) + 1;
        this.sql
          .prepare(
            `INSERT INTO preference_profiles (user_id, version, profile_json, updated_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(userId, preferenceVersion, JSON.stringify(profile), now);
      }

      return {
        importedItems,
        updatedItems,
        importedNotes,
        importedTranslations,
        importedTranscripts,
        preferenceVersion,
      };
    });
  }
}
