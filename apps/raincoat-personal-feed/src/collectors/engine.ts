import { randomUUID } from "node:crypto";
import { FeedDB } from "../db/index.js";
import {
  CollectorError,
  type JobSpec,
  type FetchJob,
  type CollectorAdapter,
  type RawItem,
  type RunStatus,
  type Stats,
  type ScanResult,
  type Item,
} from "../types.js";
import { validateJobSpec } from "./config-schema.js";
import { defaultRuntime, classify, type Runtime } from "./runtime.js";
import { rawItem } from "./normalize.js";
import { channelLabel, configuredMethod } from "./catalog.js";
import { createAdapters } from "./adapters.js";
import { fetchArticle } from "../ingest/extract.js";
import type { LocalAgentClient } from "../learn/index.js";
import { scoreItem } from "../scoring/index.js";
export interface RunResult {
  actualFetchMethod?: ScanResult["actualFetchMethod"];
  ok: boolean;
  status: RunStatus;
  validationIssues: string[];
  samples: RawItem[];
  stats: Stats;
  error?: string;
  notModified?: boolean;
  runId?: string;
}
const emptyStats = (): Stats => ({
  scanned: 0,
  deduped: 0,
  ingested: 0,
  featured: 0,
  detailFetched: 0,
  skippedByWatermark: 0,
});
export class FeedEngine {
  readonly adapters: Record<string, CollectorAdapter>;
  constructor(
    readonly db: FeedDB,
    readonly runtime: Runtime = defaultRuntime,
    adapters?: Record<string, CollectorAdapter>,
    readonly agent?: LocalAgentClient,
  ) {
    this.adapters = adapters ?? createAdapters(runtime);
  }
  private async collect(
    job: JobSpec & Partial<FetchJob>,
    dry: boolean,
    result: RunResult,
  ): Promise<ScanResult> {
    const adapter = this.adapters[job.channel];
    if (!adapter)
      throw new CollectorError(
        "upstream_error",
        `No adapter for ${job.channel}`,
      );
    const response = await adapter.scan(job);
    result.actualFetchMethod =
      response.actualFetchMethod ?? configuredMethod(job);
    result.notModified = !!response.notModified;
    if (response.notModified) return response;
    const seen = new Set<string>(),
      items: RawItem[] = [];
    const floor =
      job.watermark_at ??
      new Date(
        Date.now() - Number(job.config.lookbackHours ?? 72) * 3600000,
      ).toISOString();
    result.stats.scanned = response.items.length;
    for (const input of response.items) {
      let item: RawItem;
      try {
        item = rawItem(input);
      } catch {
        throw new CollectorError(
          "schema_broken",
          "Collector returned an invalid item URL",
        );
      }
      if (seen.has(item.canonical_url) || this.db.byUrl(item.canonical_url)) {
        result.stats.deduped++;
        continue;
      }
      seen.add(item.canonical_url);
      // Equal timestamps remain eligible; URL uniqueness makes boundary replay safe.
      if (item.published_at && item.published_at < floor) {
        result.stats.skippedByWatermark++;
        continue;
      }
      items.push(item);
    }
    const summaryOnly =
      job.channel === "podcast" ||
      (job.config.summaryIsBody ??
        (job.channel === "xiaoyuzhou" ||
          job.channel === "hacker_news" ||
          (job.channel === "reddit" && job.fetch_mode === "browser")));
    if (dry) items.splice(10);
    const budget = Number(job.config.maxDetailFetches ?? 15);
    for (let n = 0; n < items.length; n++) {
      if (!summaryOnly && result.stats.detailFetched < budget) {
        result.stats.detailFetched++;
        const old = items[n];
        try {
          const detail = await fetchArticle(old.canonical_url, this.runtime);
          items[n] = {
            ...old,
            title: detail.title || old.title,
            author: detail.author || old.author,
            published_at: old.published_at ?? detail.published_at,
            body_markdown: detail.body_markdown || old.body_markdown,
            media_urls: [...new Set([...old.media_urls, ...detail.media_urls])],
          };
        } catch (e) {
          if (!old.body_markdown.trim())
            throw e; /* A usable list body survives optional detail failure. */
        }
      }
    }
    result.samples = items.slice(0, 10);
    return { ...response, items };
  }
  async dryRunJob(spec: unknown): Promise<RunResult> {
    const issues = validateJobSpec(spec);
    const result: RunResult = {
      ok: false,
      status: "schema_broken",
      validationIssues: issues,
      samples: [],
      stats: emptyStats(),
    };
    if (issues.length) return result;
    try {
      await this.collect(spec as JobSpec, true, result);
      result.ok = true;
      result.status = "ok";
    } catch (e) {
      const err = classify(e);
      result.status = err.status;
      result.error = err.message;
    }
    return result;
  }
  async runJob(
    jobId: string,
    trigger: "manual" | "scheduled" = "manual",
  ): Promise<RunResult> {
    const job = this.db.job(jobId);
    if (!job) throw new Error("Unknown job id");
    const started = new Date();
    const result: RunResult = {
      ok: false,
      status: "ok",
      validationIssues: [],
      samples: [],
      stats: emptyStats(),
      runId: randomUUID(),
    };
    try {
      result.validationIssues = validateJobSpec({
        id: job.id,
        name: job.name,
        topic_id: job.topic_id,
        channel: job.channel,
        fetch_mode: job.fetch_mode,
        target_type: job.target_type,
        config: job.config,
        schedule_minutes: job.schedule_minutes,
        schedule_mode: job.schedule_mode,
        schedule_times: job.schedule_times,
        enabled: job.enabled,
      });
      if (result.validationIssues.length)
        throw new CollectorError(
          "schema_broken",
          result.validationIssues.join("; "),
        );
      const response = await this.collect(job, false, result);
      const topic = this.db.topic(job.topic_id)!;
      const prepared = [];
      for (const item of response.items)
        prepared.push({
          item,
          score: await scoreItem(
            item,
            topic,
            this.db.recentFeedback(topic.id),
            {
              fetch: this.runtime.fetch,
              db: this.db,
              ...(this.agent ? { agent: this.agent } : {}),
            },
          ),
        });
      this.db.sql.exec("BEGIN IMMEDIATE");
      try {
        for (const { item, score } of prepared) {
          if (this.db.byUrl(item.canonical_url)) {
            result.stats.deduped++;
            continue;
          }
          this.db.insertItem(
            item,
            {
              source_job_id: job.id,
              topic_id: job.topic_id,
              channel: job.channel,
              fetch_mode: job.fetch_mode,
              source_label:
                job.target_type === "source_pool"
                  ? `常驻源 · ${job.name}`
                  : `主动搜“${job.config.query ?? (job.config.keywords as string[] | undefined)?.join(" ") ?? topic.name}” · ${channelLabel(job.channel)}`,
            },
            score,
          );
          result.stats.ingested++;
          if (score.score_tier === "featured") result.stats.featured++;
        }
        if (!response.notModified) {
          const dates = response.items
            .map((i) => i.published_at)
            .filter((d): d is string => !!d && d <= started.toISOString());
          const watermark =
            [this.db.job(job.id)?.watermark_at, ...dates]
              .filter((d): d is string => !!d)
              .sort()
              .at(-1) ?? null;
          this.db.sql
            .prepare(
              "UPDATE fetch_jobs SET watermark_at=?,etag=?,last_modified=?,updated_at=? WHERE id=?",
            )
            .run(
              watermark,
              response.etag ?? null,
              response.lastModified ?? null,
              new Date().toISOString(),
              job.id,
            );
        }
        this.db.sql.exec("COMMIT");
      } catch (e) {
        this.db.sql.exec("ROLLBACK");
        result.stats.ingested = 0;
        result.stats.featured = 0;
        throw e;
      }
      result.ok = true;
    } catch (e) {
      const err = classify(e);
      result.status = err.status;
      result.error = err.message;
    }
    const finished = new Date();
    this.db.write("job_runs", {
      id: result.runId!,
      job_id: jobId,
      trigger,
      status: result.status,
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
      duration_ms: finished.getTime() - started.getTime(),
      scanned_count: result.stats.scanned,
      deduped_count: result.stats.deduped,
      ingested_count: result.stats.ingested,
      featured_count: result.stats.featured,
      error_message: result.error ?? null,
      sample_json: JSON.stringify(result.samples),
    });
    return result;
  }
  async scorePending() {
    const pending = this.db.all<Item>(
      "SELECT * FROM items WHERE scored_at IS NULL",
    );
    for (const item of pending)
      this.db.saveScore(
        item.id,
        await scoreItem(
          item,
          this.db.topic(item.topic_id)!,
          this.db.recentFeedback(item.topic_id),
          {
            fetch: this.runtime.fetch,
            db: this.db,
            ...(this.agent ? { agent: this.agent } : {}),
          },
        ),
      );
    return { scored: pending.length };
  }
}
export async function dryRunJob(spec: unknown, db?: FeedDB, runtime?: Runtime) {
  const connection = db ?? new FeedDB();
  try {
    return await new FeedEngine(connection, runtime).dryRunJob(spec);
  } finally {
    if (!db) connection.close();
  }
}
export async function runJob(jobId: string, db?: FeedDB, runtime?: Runtime) {
  const connection = db ?? new FeedDB();
  try {
    return await new FeedEngine(connection, runtime).runJob(jobId);
  } finally {
    if (!db) connection.close();
  }
}
