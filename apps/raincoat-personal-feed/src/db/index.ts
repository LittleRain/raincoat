import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { channels } from "../types.js";
import { dailySlots } from "../schedule.js";
import { assertJobSpec } from "../collectors/config-schema.js";
import type {
  FetchJob,
  JobSpec,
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
const itemsSchema = `CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,canonical_url TEXT NOT NULL UNIQUE,external_id TEXT,source_job_id TEXT REFERENCES fetch_jobs(id) ON DELETE SET NULL,topic_id TEXT NOT NULL REFERENCES topics(id),channel TEXT NOT NULL CHECK(channel IN ('${channels.join("','")}')),fetch_mode TEXT NOT NULL CHECK(fetch_mode IN ('api','browser','skill')),source_label TEXT NOT NULL,is_manual_ingest INTEGER NOT NULL DEFAULT 0 CHECK(is_manual_ingest IN (0,1)),title TEXT NOT NULL,author TEXT,published_at TEXT,summary_one_liner TEXT NOT NULL DEFAULT '',key_points_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(key_points_json)),body_markdown TEXT NOT NULL DEFAULT '',human_anchor TEXT NOT NULL DEFAULT '',media_urls_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(media_urls_json)),engagement_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(engagement_json)),score INTEGER CHECK(score BETWEEN 0 AND 100),score_reason TEXT,score_tier TEXT CHECK(score_tier IN ('featured','candidate','filtered')),scoring_mode TEXT CHECK(scoring_mode IN ('llm','heuristic')),scored_at TEXT,is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1)),is_bookmarked INTEGER NOT NULL DEFAULT 0 CHECK(is_bookmarked IN (0,1)),is_dismissed INTEGER NOT NULL DEFAULT 0 CHECK(is_dismissed IN (0,1)),dismiss_reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`;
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
    },
    score?: Score,
  ) {
    const id = randomUUID(),
      t = now();
    const record = {
      id,
      ...passport,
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
      created_at: t,
      updated_at: t,
      ...score,
      ...(passport.is_manual_ingest ? { score_tier: "featured" } : {}),
    };
    this.write("items", record);
    return this.item(id)!;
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
      is_bookmarked?: boolean;
      is_dismissed?: boolean;
      dismiss_reason?: string;
      promote?: boolean;
    },
  ) {
    const item = this.item(id);
    if (!item) throw new Error("Unknown item id");
    for (const [key, value] of Object.entries(state))
      if (
        ![
          "is_read",
          "is_bookmarked",
          "is_dismissed",
          "dismiss_reason",
          "promote",
        ].includes(key) ||
        (key === "dismiss_reason"
          ? typeof value !== "string"
          : typeof value !== "boolean")
      )
        throw new Error(`Invalid item state: ${key}`);
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const changes: Record<string, SQLInputValue> = { updated_at: now() };
      for (const key of ["is_read", "is_bookmarked", "is_dismissed"] as const)
        if (state[key] !== undefined) changes[key] = Number(state[key]);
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
