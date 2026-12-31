import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  channels,
  ingestStatuses,
  readStates,
  mediaTypes,
  failureCodes,
} from "../types.js";
import { dailySlots } from "../schedule.js";
import { assertJobSpec } from "../collectors/config-schema.js";
import type {
  Channel,
  FailureCode,
  FetchJob,
  FetchMode,
  IngestStatus,
  JobSpec,
  MediaMeta,
  MediaType,
  ReadState,
  Topic,
  Item,
  RawItem,
  Score,
  Feedback,
} from "../types.js";
const moduleRoot = fileURLToPath(new URL("../../", import.meta.url));
export const appRoot = existsSync(resolve(moduleRoot, "package.json"))
  ? moduleRoot
  : resolve(moduleRoot, "..");
const fetchJobsSchema = `CREATE TABLE IF NOT EXISTS fetch_jobs(id TEXT PRIMARY KEY,name TEXT NOT NULL,topic_id TEXT NOT NULL REFERENCES topics(id),channel TEXT NOT NULL CHECK(channel IN ('${channels.join("','")}')),fetch_mode TEXT NOT NULL CHECK(fetch_mode IN ('api','browser','skill')),target_type TEXT NOT NULL CHECK(target_type IN ('source_pool','topic_search')),config_json TEXT NOT NULL CHECK(json_valid(config_json)),schedule_minutes INTEGER NOT NULL DEFAULT 360 CHECK(schedule_minutes>0),enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),watermark_at TEXT,etag TEXT,last_modified TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`;
const itemV5Columns: ReadonlyArray<[string, string]> = [
  [
    "ingest_status",
    `TEXT NOT NULL DEFAULT 'ready' CHECK(ingest_status IN ('${ingestStatuses.join("','")}'))`,
  ],
  ["raw_share_text", "TEXT NOT NULL DEFAULT ''"],
  [
    "failure_code",
    `TEXT CHECK(failure_code IS NULL OR failure_code IN ('${failureCodes.join("','")}'))`,
  ],
  ["failure_message", "TEXT"],
  ["source_lang", "TEXT NOT NULL DEFAULT 'unknown'"],
  [
    "media_type",
    `TEXT NOT NULL DEFAULT 'article' CHECK(media_type IN ('${mediaTypes.join("','")}'))`,
  ],
  [
    "media_meta_json",
    "TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(media_meta_json))",
  ],
  [
    "read_state",
    `TEXT NOT NULL DEFAULT 'unread' CHECK(read_state IN ('${readStates.join("','")}'))`,
  ],
  [
    "scroll_percent",
    "REAL NOT NULL DEFAULT 0 CHECK(scroll_percent >= 0 AND scroll_percent <= 100)",
  ],
  [
    "playback_seconds",
    "REAL NOT NULL DEFAULT 0 CHECK(playback_seconds >= 0)",
  ],
];
const itemV5ColumnsSql = itemV5Columns
  .map(([name, def]) => `${name} ${def}`)
  .join(",");
const itemsSchema = `CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,canonical_url TEXT NOT NULL UNIQUE,external_id TEXT,source_job_id TEXT REFERENCES fetch_jobs(id) ON DELETE SET NULL,topic_id TEXT NOT NULL REFERENCES topics(id),channel TEXT NOT NULL CHECK(channel IN ('${channels.join("','")}')),fetch_mode TEXT NOT NULL CHECK(fetch_mode IN ('api','browser','skill')),source_label TEXT NOT NULL,is_manual_ingest INTEGER NOT NULL DEFAULT 0 CHECK(is_manual_ingest IN (0,1)),title TEXT NOT NULL,author TEXT,published_at TEXT,summary_one_liner TEXT NOT NULL DEFAULT '',key_points_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(key_points_json)),body_markdown TEXT NOT NULL DEFAULT '',human_anchor TEXT NOT NULL DEFAULT '',media_urls_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(media_urls_json)),engagement_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(engagement_json)),score INTEGER CHECK(score BETWEEN 0 AND 100),score_reason TEXT,score_tier TEXT CHECK(score_tier IN ('featured','candidate','filtered')),scoring_mode TEXT CHECK(scoring_mode IN ('llm','heuristic')),scored_at TEXT,is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1)),is_bookmarked INTEGER NOT NULL DEFAULT 0 CHECK(is_bookmarked IN (0,1)),is_dismissed INTEGER NOT NULL DEFAULT 0 CHECK(is_dismissed IN (0,1)),dismiss_reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,${itemV5ColumnsSql});`;
const v5TablesSchema = `
CREATE TABLE IF NOT EXISTS item_translations(
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  target_lang TEXT NOT NULL DEFAULT 'zh',
  glossary_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(glossary_json)),
  summary_zh TEXT NOT NULL DEFAULT '',
  paragraphs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(paragraphs_json)),
  status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('pending','processing','ready','failed')),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS item_transcripts(
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK(source_type IN ('official','local_crisp_asr','local_whisper_cpp','cloud_asr')),
  language TEXT NOT NULL DEFAULT 'unknown',
  duration_sec REAL NOT NULL DEFAULT 0 CHECK(duration_sec >= 0),
  segments_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(segments_json)),
  guide_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(guide_json)),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS item_notes(
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  quote_excerpt TEXT NOT NULL DEFAULT '',
  body_markdown TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_notes_item ON item_notes(item_id, created_at);
CREATE TABLE IF NOT EXISTS preference_profiles(
  version INTEGER PRIMARY KEY,
  profile_json TEXT NOT NULL DEFAULT '{"focusTopics":[],"activeQuestions":[],"preferredSources":[],"avoidList":[]}' CHECK(json_valid(profile_json)),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS preference_proposals(
  id TEXT PRIMARY KEY,
  base_version INTEGER NOT NULL DEFAULT 0,
  proposed_json TEXT NOT NULL CHECK(json_valid(proposed_json)),
  diff_summary TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','edited')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_preference_proposals_status ON preference_proposals(status, created_at);
CREATE INDEX IF NOT EXISTS idx_items_ingest_status ON items(ingest_status, updated_at);
`;
const now = () => new Date().toISOString();
export class FeedDB {
  readonly sql: DatabaseSync;
  constructor(
    path = process.env.PFEED_DB_PATH
      ? resolve(appRoot, process.env.PFEED_DB_PATH)
      : resolve(appRoot, ".data/personal-feed.sqlite"),
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.sql.exec(
      "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;",
    );
    this.migrate();
  }
  migrate() {
    // Rebuild parent tables without firing ON DELETE actions on runs, items or feedback.
    this.sql.exec("PRAGMA foreign_keys=OFF");
    try {
      this.sql.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS topics(id TEXT PRIMARY KEY,name TEXT NOT NULL,intent_description TEXT NOT NULL DEFAULT '',kind TEXT NOT NULL CHECK(kind IN ('long_term','short_term')),is_system INTEGER NOT NULL DEFAULT 0 CHECK(is_system IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
 ${fetchJobsSchema}
 CREATE TABLE IF NOT EXISTS job_runs(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES fetch_jobs(id) ON DELETE CASCADE,trigger TEXT NOT NULL CHECK(trigger IN ('scheduled','manual','dry_run')),status TEXT NOT NULL CHECK(status IN ('ok','auth_expired','rate_limited','schema_broken','upstream_error')),started_at TEXT NOT NULL,finished_at TEXT NOT NULL,duration_ms INTEGER NOT NULL,scanned_count INTEGER NOT NULL,deduped_count INTEGER NOT NULL,ingested_count INTEGER NOT NULL,featured_count INTEGER NOT NULL,error_message TEXT,sample_json TEXT NOT NULL CHECK(json_valid(sample_json)));
 ${itemsSchema}
 CREATE TABLE IF NOT EXISTS topic_feedback(id TEXT PRIMARY KEY,topic_id TEXT NOT NULL REFERENCES topics(id),item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,signal TEXT NOT NULL CHECK(signal IN ('positive','negative')),reason_tag TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS idx_items_feed ON items(topic_id,score_tier,created_at);
 CREATE INDEX IF NOT EXISTS idx_feedback_topic ON topic_feedback(topic_id,created_at);
 CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs(job_id,started_at);
 INSERT OR IGNORE INTO schema_migrations VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
 CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL);
 INSERT OR IGNORE INTO schema_migrations VALUES(2,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
 CREATE TABLE IF NOT EXISTS workflow_drafts(id TEXT PRIMARY KEY,prompt TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('running','ready','failed')),attempt INTEGER NOT NULL DEFAULT 1,worker_pid INTEGER NOT NULL,feedback TEXT NOT NULL DEFAULT '',mode TEXT NOT NULL CHECK(mode IN ('compile','recheck')),steps_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(steps_json)),proposal_json TEXT CHECK(json_valid(proposal_json)),error TEXT,verified_until INTEGER,updated_at INTEGER NOT NULL);
 INSERT OR IGNORE INTO schema_migrations VALUES(3,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
 INSERT OR IGNORE INTO topics VALUES('manual','手动收录·待精读','','long_term',1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
 `);
      if (!this.one("SELECT 1 FROM schema_migrations WHERE version=4")) {
        for (const [table, schema] of [
          ["fetch_jobs", fetchJobsSchema],
          ["items", itemsSchema],
        ] as const) {
          const columns = this.all<{ name: string }>(
            `PRAGMA table_info(${table})`,
          ).map((c) => c.name);
          if (columns.includes("schedule_mode")) continue;
          const names = columns.map((name) => `"${name}"`).join(",");
          const create = schema.replace(
            `EXISTS ${table}(`,
            `EXISTS ${table}_v4(`,
          );
          this.sql.exec(`${create}
          INSERT INTO ${table}_v4(${names}) SELECT ${names} FROM ${table};
          DROP TABLE ${table};
          ALTER TABLE ${table}_v4 RENAME TO ${table};`);
          if (table === "fetch_jobs")
            this.sql.exec(`
          ALTER TABLE fetch_jobs ADD COLUMN schedule_mode TEXT NOT NULL DEFAULT 'interval' CHECK(schedule_mode IN ('interval','daily'));
          ALTER TABLE fetch_jobs ADD COLUMN schedule_times_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(schedule_times_json));`);
        }
        this.sql
          .exec(`CREATE INDEX IF NOT EXISTS idx_items_feed ON items(topic_id,score_tier,created_at);
        ALTER TABLE workflow_drafts ADD COLUMN structured_json TEXT;
        INSERT INTO schema_migrations VALUES(4,strftime('%Y-%m-%dT%H:%M:%fZ','now'));`);
        if (this.one("PRAGMA foreign_key_check"))
          throw new Error("迁移后外键检查失败");
      }
      if (!this.one("SELECT 1 FROM schema_migrations WHERE version=5")) {
        const existingCols = new Set(
          this.all<{ name: string }>("PRAGMA table_info(items)").map(
            (c) => c.name,
          ),
        );
        for (const [name, def] of itemV5Columns) {
          if (!existingCols.has(name)) {
            this.sql.exec(`ALTER TABLE items ADD COLUMN ${name} ${def};`);
          }
        }
        this.sql.exec(`
          UPDATE items SET read_state='read' WHERE is_read=1 AND read_state='unread';
          ${v5TablesSchema}
          INSERT OR IGNORE INTO schema_migrations VALUES(5,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
        `);
        if (this.one("PRAGMA foreign_key_check"))
          throw new Error("v5 迁移后外键检查失败");
      }
      this.sql.exec("COMMIT");
    } catch (error) {
      if (this.sql.isTransaction) this.sql.exec("ROLLBACK");
      throw error;
    } finally {
      this.sql.exec("PRAGMA foreign_keys=ON");
    }
  }
  setting<T>(key: string): T | undefined {
    const row = this.one<{ value_json: string }>(
      "SELECT value_json FROM app_settings WHERE key=?",
      key,
    );
    return row ? (JSON.parse(row.value_json) as T) : undefined;
  }
  saveSettings(values: Record<string, string>) {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const statement = this.sql.prepare(
        "INSERT INTO app_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
      );
      for (const [key, value] of Object.entries(values)) {
        if (
          !["agent_provider", "agent_model", "agent_model_provider"].includes(
            key,
          )
        )
          throw new Error("未知设置项");
        statement.run(key, JSON.stringify(value), now());
      }
      this.sql.exec("COMMIT");
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
  }
  close() {
    this.sql.close();
  }
  all<T>(query: string, ...args: SQLInputValue[]): T[] {
    return this.sql.prepare(query).all(...args) as unknown as T[];
  }
  one<T>(query: string, ...args: SQLInputValue[]): T | undefined {
    return this.sql.prepare(query).get(...args) as unknown as T | undefined;
  }
  write(table: string, record: Record<string, SQLInputValue>) {
    const keys = Object.keys(record);
    this.sql
      .prepare(
        `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
      )
      .run(...Object.values(record));
  }
  topic(id: string) {
    return this.one<Topic>("SELECT * FROM topics WHERE id=?", id);
  }
  topics() {
    return this.all<Topic>("SELECT * FROM topics ORDER BY created_at,id");
  }
  upsertTopic(input: {
    id?: string;
    name?: string;
    intent_description?: string;
    kind?: "long_term" | "short_term";
  }) {
    const id = input.id ?? randomUUID(),
      old = this.topic(id);
    if (!old && !input.name?.trim()) throw new Error("name is required");
    if (input.name !== undefined && !input.name.trim())
      throw new Error("name must be nonempty");
    if (
      input.kind !== undefined &&
      !["long_term", "short_term"].includes(input.kind)
    )
      throw new Error("kind must be long_term or short_term");
    this.sql
      .prepare(
        "INSERT INTO topics VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,intent_description=excluded.intent_description,kind=excluded.kind,updated_at=excluded.updated_at",
      )
      .run(
        id,
        input.name ?? old!.name,
        input.intent_description ?? old?.intent_description ?? "",
        input.kind ?? old?.kind ?? "long_term",
        old?.is_system ?? 0,
        old?.created_at ?? now(),
        now(),
      );
    return this.topic(id)!;
  }
  job(id: string) {
    const row = this.one<Record<string, unknown>>(
      "SELECT * FROM fetch_jobs WHERE id=?",
      id,
    );
    if (!row) return undefined;
    const { config_json, schedule_times_json, ...rest } = row;
    return {
      ...rest,
      schedule_times: JSON.parse(String(schedule_times_json)),
      config: JSON.parse(String(config_json)),
      enabled: !!row.enabled,
    } as FetchJob;
  }
  jobs() {
    return this.all<{ id: string }>(
      "SELECT id FROM fetch_jobs ORDER BY created_at,id",
    ).map((r) => this.job(r.id)!);
  }
  upsertJob(spec: JobSpec) {
    assertJobSpec(spec);
    if (!this.topic(spec.topic_id)) throw new Error("Unknown topic_id");
    const id = spec.id ?? randomUUID(),
      old = this.job(id);
    const changed =
      old &&
      (old.topic_id !== spec.topic_id ||
        old.channel !== spec.channel ||
        old.fetch_mode !== spec.fetch_mode ||
        old.target_type !== spec.target_type ||
        JSON.stringify(old.config) !== JSON.stringify(spec.config));
    this.sql
      .prepare(
        `INSERT INTO fetch_jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET schedule_mode=excluded.schedule_mode,schedule_times_json=excluded.schedule_times_json, name=excluded.name,topic_id=excluded.topic_id,channel=excluded.channel,fetch_mode=excluded.fetch_mode,target_type=excluded.target_type,config_json=excluded.config_json,schedule_minutes=excluded.schedule_minutes,enabled=excluded.enabled,watermark_at=excluded.watermark_at,etag=excluded.etag,last_modified=excluded.last_modified,updated_at=excluded.updated_at`,
      )
      .run(
        id,
        spec.name,
        spec.topic_id,
        spec.channel,
        spec.fetch_mode,
        spec.target_type,
        JSON.stringify(spec.config),
        spec.schedule_minutes ?? old?.schedule_minutes ?? 360,
        Number(spec.enabled ?? old?.enabled ?? true),
        changed ? null : (old?.watermark_at ?? null),
        changed ? null : (old?.etag ?? null),
        changed ? null : (old?.last_modified ?? null),
        old?.created_at ?? now(),
        now(),
        spec.schedule_mode ?? old?.schedule_mode ?? "interval",
        JSON.stringify(
          spec.schedule_mode === "interval"
            ? []
            : spec.schedule_mode === "daily"
              ? spec.schedule_times
              : (old?.schedule_times ?? []),
        ),
      );
    return this.job(id)!;
  }
  item(id: string) {
    return this.one<Item>("SELECT * FROM items WHERE id=?", id);
  }
  byUrl(url: string) {
    return this.one<Item>("SELECT * FROM items WHERE canonical_url=?", url);
  }
  insertItem(
    raw: RawItem,
    passport: {
      topic_id: string;
      source_job_id?: string | null;
      channel: Item["channel"];
      fetch_mode: Item["fetch_mode"];
      source_label: string;
      is_manual_ingest?: number;
      ingest_status?: IngestStatus;
      raw_share_text?: string;
      failure_code?: FailureCode | null;
      failure_message?: string | null;
      source_lang?: string;
      media_type?: MediaType;
      media_meta?: MediaMeta;
      read_state?: ReadState;
      scroll_percent?: number;
      playback_seconds?: number;
    },
    score?: Score,
  ) {
    const id = randomUUID(),
      t = now();
    const {
      media_meta,
      source_lang,
      media_type,
      ingest_status,
      raw_share_text,
      failure_code,
      failure_message,
      read_state,
      scroll_percent,
      playback_seconds,
      ...basePassport
    } = passport;
    const resolvedMediaMeta = media_meta ?? raw.media_meta ?? {};
    const resolvedMediaType = media_type ?? raw.media_type ?? "article";
    const resolvedSourceLang = source_lang ?? raw.source_lang ?? "unknown";
    const resolvedReadState = read_state ?? "unread";
    const record: Record<string, SQLInputValue> = {
      id,
      ...basePassport,
      source_job_id: passport.source_job_id ?? null,
      is_manual_ingest: passport.is_manual_ingest ?? 0,
      canonical_url: raw.canonical_url,
      external_id: raw.external_id,
      title: raw.title,
      author: raw.author,
      published_at: raw.published_at,
      body_markdown: raw.body_markdown,
      summary_one_liner: raw.summary_one_liner,
      human_anchor: raw.human_anchor,
      media_urls_json: JSON.stringify(raw.media_urls),
      engagement_json: JSON.stringify(raw.engagement),
      ingest_status: ingest_status ?? "ready",
      raw_share_text: raw_share_text ?? "",
      failure_code: failure_code ?? null,
      failure_message: failure_message ?? null,
      source_lang: resolvedSourceLang,
      media_type: resolvedMediaType,
      media_meta_json: JSON.stringify(resolvedMediaMeta),
      read_state: resolvedReadState,
      is_read: resolvedReadState === "read" ? 1 : 0,
      scroll_percent: scroll_percent ?? 0,
      playback_seconds: playback_seconds ?? 0,
      created_at: t,
      updated_at: t,
      ...score,
      ...(passport.is_manual_ingest ? { score_tier: "featured" } : {}),
    };
    this.write("items", record);
    return this.item(id)!;
  }
  upsertPendingOrFailedIngest(input: {
    canonical_url: string;
    raw_share_text: string;
    topic_id?: string;
    channel?: Channel;
    fetch_mode?: FetchMode;
    source_label?: string;
    title?: string;
    external_id?: string | null;
    ingest_status: IngestStatus;
    failure_code?: FailureCode | null;
    failure_message?: string | null;
    media_type?: MediaType;
    media_meta?: MediaMeta;
    source_lang?: string;
  }): { item: Item; created: boolean } {
    const topicId = input.topic_id || "manual";
    if (!this.topic(topicId)) throw new Error("Unknown topic_id");
    const existing = this.byUrl(input.canonical_url);
    const t = now();
    if (existing) {
      const nextRawShareText =
        input.raw_share_text.trim() || existing.raw_share_text;
      const nextTitle =
        existing.title.trim() || input.title?.trim() || input.canonical_url;
      const nextMediaMeta = input.media_meta
        ? JSON.stringify(input.media_meta)
        : existing.media_meta_json;
      this.sql
        .prepare(
          `UPDATE items SET
            topic_id=?,
            channel=?,
            fetch_mode=?,
            source_label=?,
            is_manual_ingest=1,
            score_tier='featured',
            is_dismissed=0,
            dismiss_reason=NULL,
            title=?,
            raw_share_text=?,
            ingest_status=?,
            failure_code=?,
            failure_message=?,
            media_type=?,
            media_meta_json=?,
            source_lang=?,
            updated_at=?
          WHERE id=?`,
        )
        .run(
          topicId,
          input.channel ?? existing.channel,
          input.fetch_mode ?? existing.fetch_mode,
          input.source_label ?? existing.source_label,
          nextTitle,
          nextRawShareText,
          input.ingest_status,
          input.failure_code ?? null,
          input.failure_message ?? null,
          input.media_type ?? existing.media_type,
          nextMediaMeta,
          input.source_lang ?? existing.source_lang,
          t,
          existing.id,
        );
      return { item: this.item(existing.id)!, created: false };
    }
    const id = randomUUID();
    const record: Record<string, SQLInputValue> = {
      id,
      canonical_url: input.canonical_url,
      external_id: input.external_id ?? null,
      source_job_id: null,
      topic_id: topicId,
      channel: input.channel ?? "web_list",
      fetch_mode: input.fetch_mode ?? "api",
      source_label: input.source_label ?? "手动收录",
      is_manual_ingest: 1,
      title: input.title?.trim() || input.canonical_url,
      author: null,
      published_at: null,
      summary_one_liner: "",
      key_points_json: "[]",
      body_markdown: "",
      human_anchor: "",
      media_urls_json: "[]",
      engagement_json: "{}",
      score_tier: "featured",
      ingest_status: input.ingest_status,
      raw_share_text: input.raw_share_text,
      failure_code: input.failure_code ?? null,
      failure_message: input.failure_message ?? null,
      source_lang: input.source_lang ?? "unknown",
      media_type: input.media_type ?? "article",
      media_meta_json: JSON.stringify(input.media_meta ?? {}),
      read_state: "unread",
      is_read: 0,
      scroll_percent: 0,
      playback_seconds: 0,
      created_at: t,
      updated_at: t,
    };
    this.write("items", record);
    return { item: this.item(id)!, created: true };
  }
  retryItemIngest(
    id: string,
    options: { raw_share_text?: string } = {},
  ): Item {
    const existing = this.item(id);
    if (!existing) throw new Error("Unknown item id");
    const nextShareText =
      options.raw_share_text !== undefined
        ? options.raw_share_text
        : existing.raw_share_text;
    this.sql
      .prepare(
        `UPDATE items SET
          ingest_status='processing',
          failure_code=NULL,
          failure_message=NULL,
          raw_share_text=?,
          is_dismissed=0,
          dismiss_reason=NULL,
          updated_at=?
        WHERE id=?`,
      )
      .run(nextShareText, now(), id);
    return this.item(id)!;
  }
  markItemIngestSuccess(
    id: string,
    raw: RawItem,
    meta: {
      channel?: Channel;
      fetch_mode?: FetchMode;
      source_label?: string;
      score?: Score;
      raw_share_text?: string;
      media_type?: MediaType;
      media_meta?: MediaMeta;
      source_lang?: string;
      canonical_url?: string;
    } = {},
  ): Item {
    const existing = this.item(id);
    if (!existing) throw new Error("Unknown item id");
    const nextUrl = meta.canonical_url ?? raw.canonical_url;
    const conflict = nextUrl !== existing.canonical_url ? this.byUrl(nextUrl) : undefined;
    const finalUrl = conflict && conflict.id !== id ? existing.canonical_url : nextUrl;
    const changes: Record<string, SQLInputValue> = {
      canonical_url: finalUrl,
      external_id: raw.external_id,
      channel: meta.channel ?? existing.channel,
      fetch_mode: meta.fetch_mode ?? existing.fetch_mode,
      source_label: meta.source_label ?? existing.source_label,
      title: raw.title || existing.title,
      author: raw.author,
      published_at: raw.published_at,
      body_markdown: raw.body_markdown,
      summary_one_liner: meta.score?.summary_one_liner ?? raw.summary_one_liner,
      human_anchor: meta.score?.human_anchor ?? raw.human_anchor,
      media_urls_json: JSON.stringify(raw.media_urls),
      engagement_json: JSON.stringify(raw.engagement),
      ingest_status: "ready",
      failure_code: null,
      failure_message: null,
      raw_share_text: meta.raw_share_text ?? existing.raw_share_text,
      source_lang: meta.source_lang ?? raw.source_lang ?? existing.source_lang,
      media_type: meta.media_type ?? raw.media_type ?? existing.media_type,
      media_meta_json: JSON.stringify(
        meta.media_meta ?? raw.media_meta ?? JSON.parse(existing.media_meta_json || "{}"),
      ),
      is_read: 0,
      read_state: "unread",
      is_dismissed: 0,
      dismiss_reason: null,
      updated_at: now(),
    };
    if (meta.score) {
      changes.score = meta.score.score;
      changes.score_reason = meta.score.score_reason;
      changes.score_tier =
        existing.is_manual_ingest === 1 ? "featured" : meta.score.score_tier;
      changes.scoring_mode = meta.score.scoring_mode;
      changes.scored_at = meta.score.scored_at;
      changes.key_points_json = meta.score.key_points_json;
    } else if (existing.is_manual_ingest === 1) {
      changes.score_tier = "featured";
    }
    this.sql
      .prepare(
        `UPDATE items SET ${Object.keys(changes)
          .map((k) => `${k}=?`)
          .join(",")} WHERE id=?`,
      )
      .run(...Object.values(changes), id);
    return this.item(id)!;
  }
  listItemsNeedingLocalAction(limit = 100): Item[] {
    return this.all<Item>(
      "SELECT * FROM items WHERE ingest_status='needs_local_action' AND is_dismissed=0 ORDER BY updated_at DESC,id LIMIT ?",
      Math.min(500, Math.max(1, limit)),
    );
  }
  saveScore(id: string, score: Score) {
    this.sql
      .prepare(
        `UPDATE items SET ${Object.keys(score)
          .map((k) => `${k}=?`)
          .join(
            ",",
          )},score_tier=CASE WHEN is_manual_ingest=1 THEN 'featured' ELSE ? END,updated_at=? WHERE id=?`,
      )
      .run(...Object.values(score), score.score_tier, now(), id);
    return this.item(id)!;
  }
  recentFeedback(topicId: string) {
    return this.all<Feedback>(
      `SELECT f.signal,f.reason_tag,f.note,i.title FROM topic_feedback f JOIN items i ON i.id=f.item_id WHERE f.topic_id=? ORDER BY f.created_at DESC,f.rowid DESC LIMIT 30`,
      topicId,
    );
  }
  addFeedback(
    topicId: string,
    itemId: string,
    signal: Feedback["signal"],
    reasonTag = "",
    note = "",
  ) {
    const item = this.item(itemId);
    if (!item || item.topic_id !== topicId)
      throw new Error("Feedback item must belong to topic");
    this.write("topic_feedback", {
      id: randomUUID(),
      topic_id: topicId,
      item_id: itemId,
      signal,
      reason_tag: reasonTag,
      note,
      created_at: now(),
    });
  }
  setItemState(
    id: string,
    state: {
      is_read?: boolean;
      read_state?: ReadState;
      scroll_percent?: number;
      playback_seconds?: number;
      is_bookmarked?: boolean;
      is_dismissed?: boolean;
      dismiss_reason?: string;
      promote?: boolean;
    },
  ) {
    const item = this.item(id);
    if (!item) throw new Error("Unknown item id");
    for (const [key, value] of Object.entries(state)) {
      if (
        ![
          "is_read",
          "read_state",
          "scroll_percent",
          "playback_seconds",
          "is_bookmarked",
          "is_dismissed",
          "dismiss_reason",
          "promote",
        ].includes(key)
      )
        throw new Error(`Invalid item state: ${key}`);
      if (key === "dismiss_reason") {
        if (typeof value !== "string")
          throw new Error(`Invalid item state: ${key}`);
      } else if (key === "read_state") {
        if (
          typeof value !== "string" ||
          !(readStates as readonly string[]).includes(value)
        )
          throw new Error(`Invalid item state: ${key}`);
      } else if (key === "scroll_percent") {
        if (
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < 0 ||
          value > 100
        )
          throw new Error(`Invalid item state: ${key}`);
      } else if (key === "playback_seconds") {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
          throw new Error(`Invalid item state: ${key}`);
      } else if (typeof value !== "boolean") {
        throw new Error(`Invalid item state: ${key}`);
      }
    }
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const changes: Record<string, SQLInputValue> = { updated_at: now() };
      for (const key of ["is_read", "is_bookmarked", "is_dismissed"] as const)
        if (state[key] !== undefined) changes[key] = Number(state[key]);
      if (state.read_state !== undefined) {
        changes.read_state = state.read_state;
        if (state.is_read === undefined)
          changes.is_read = state.read_state === "read" ? 1 : 0;
      } else if (state.is_read !== undefined) {
        changes.read_state = state.is_read ? "read" : "unread";
      }
      if (state.scroll_percent !== undefined)
        changes.scroll_percent = state.scroll_percent;
      if (state.playback_seconds !== undefined)
        changes.playback_seconds = state.playback_seconds;
      if (state.dismiss_reason !== undefined)
        changes.dismiss_reason = state.dismiss_reason;
      if (state.is_dismissed === false) changes.dismiss_reason = null;
      if (state.promote) {
        changes.score_tier = "featured";
        changes.is_dismissed = 0;
        changes.dismiss_reason = null;
      }
      this.sql
        .prepare(
          `UPDATE items SET ${Object.keys(changes)
            .map((k) => `${k}=?`)
            .join(",")} WHERE id=?`,
        )
        .run(...Object.values(changes), id);
      if (state.is_bookmarked === true || state.promote)
        this.addFeedback(
          item.topic_id,
          id,
          "positive",
          state.promote ? "捞进精选" : "收藏",
        );
      if (state.is_dismissed === true)
        this.addFeedback(
          item.topic_id,
          id,
          "negative",
          state.dismiss_reason ?? "不感兴趣",
        );
      this.sql.exec("COMMIT");
      return this.item(id)!;
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
  }
  feed(
    filter: {
      topic?: string;
      tier?: string;
      unread?: boolean;
      bookmarked?: boolean;
      ingestStatus?: IngestStatus;
      limit?: number;
      manualOnly?: boolean;
      sort?: "score" | "latest" | "recent";
      q?: string;
      offset?: number;
    } = {},
  ) {
    const w = ["is_dismissed=0"],
      a: SQLInputValue[] = [];
    if (filter.topic) {
      w.push("topic_id=?");
      a.push(filter.topic);
    }
    if (filter.tier !== "all") {
      w.push("score_tier=?");
      a.push(filter.tier ?? "featured");
    }
    if (filter.manualOnly) w.push("(topic_id='manual' OR is_manual_ingest=1)");
    if (filter.ingestStatus) {
      w.push("ingest_status=?");
      a.push(filter.ingestStatus);
    }
    if (filter.q?.trim()) {
      w.push(
        "(instr(lower(title),lower(?))>0 OR instr(lower(summary_one_liner),lower(?))>0 OR instr(lower(body_markdown),lower(?))>0)",
      );
      a.push(filter.q.trim(), filter.q.trim(), filter.q.trim());
    }
    if (filter.unread) w.push("is_read=0");
    if (filter.bookmarked) w.push("is_bookmarked=1");
    const orderBy =
      filter.sort === "recent"
        ? "updated_at DESC,created_at DESC,id"
        : `${filter.sort === "latest" ? "" : "COALESCE(score,-1) DESC,"} COALESCE(published_at,created_at) DESC,id`;
    return this.all<Item>(
      `SELECT * FROM items WHERE ${w.join(" AND ")} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      ...a,
      Math.min(500, Math.max(1, filter.limit ?? 100)),
      Math.max(0, filter.offset ?? 0),
    );
  }
  jobRuns(jobId: string, limit = 100) {
    return this.all<JobRun>(
      "SELECT * FROM job_runs WHERE job_id=? ORDER BY started_at DESC,rowid DESC LIMIT ?",
      jobId,
      Math.min(100, Math.max(1, limit)),
    );
  }
  jobsWithRuns(at = Date.now()) {
    return this.jobs().map((job) => {
      const recentRuns = this.jobRuns(job.id, 5),
        lastRun = recentRuns[0] ?? null;
      const ingested = recentRuns.reduce((n, r) => n + r.ingested_count, 0);
      const featured = recentRuns.reduce((n, r) => n + r.featured_count, 0);
      return {
        ...job,
        lastRun,
        recentRuns,
        lowSnrWarning: ingested >= 20 && featured / ingested < 0.05,
        nextRunAt: job.enabled
          ? job.schedule_mode === "daily"
            ? new Date(dailySlots(job.schedule_times!, at).next).toISOString()
            : lastRun
              ? new Date(
                  Date.parse(lastRun.finished_at) +
                    job.schedule_minutes * 60000,
                ).toISOString()
              : new Date(at).toISOString()
          : null,
      };
    });
  }
  briefingSummary() {
    return this.one<{
      featured: number;
      candidate: number;
      manualUnread: number;
      totalUnread: number;
      bookmarked: number;
    }>(`SELECT
      COALESCE(SUM(score_tier='featured'),0) featured, COALESCE(SUM(score_tier='candidate'),0) candidate,
      COALESCE(SUM((topic_id='manual' OR is_manual_ingest=1) AND is_read=0),0) manualUnread,
      COALESCE(SUM(is_read=0),0) totalUnread, COALESCE(SUM(is_bookmarked=1),0) bookmarked
      FROM items WHERE is_dismissed=0`)!;
  }
}

export interface JobRun {
  id: string;
  job_id: string;
  trigger: string;
  status: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  scanned_count: number;
  deduped_count: number;
  ingested_count: number;
  featured_count: number;
  error_message: string | null;
  sample_json: string;
}
