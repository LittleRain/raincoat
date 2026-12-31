import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FeedDB, appRoot } from "../db/index.js";
import {
  canonicalizeUrl,
  extractFirstHttpUrl,
} from "../collectors/normalize.js";
import { defaultRuntime, type Runtime } from "../collectors/runtime.js";
import { ingestUrl, retryIngest } from "../ingest/url-ingest.js";
import {
  createLocalAgentClient,
  getLatestProfile,
  isSamePreferenceProfile,
  preTranslateItem,
  proposePreferenceUpdate,
  saveProfile,
  type LocalAgentClient,
  type ProposePreferenceOptions,
} from "../learn/index.js";
import {
  processMediaItem,
  shouldProcessMediaItem,
  type ProcessMediaItemOptions,
} from "../media/transcribe.js";
import type { GuideLlmCompleter } from "../media/guide.js";
import { classifySkillError, type SkillHealth } from "../skills/contract.js";
import {
  defaultSkillRegistry,
  type SkillRegistry,
} from "../skills/registry.js";
import type { ItemTranscript, ItemTranslation } from "../types.js";
import {
  mapChannelForSync,
  serializeFailureResultForCloud,
  serializeProcessingResultForCloud,
  serializeReadyResultForCloud,
} from "./sanitizer.js";
import {
  SyncClient,
  SyncClientError,
  type SyncQueueTask,
} from "./sync-client.js";

export const DEFAULT_MEDIA_TMP_DIR = join(tmpdir(), "pfeed-media");
export const DEFAULT_ORPHAN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_LEASE_SECONDS = 120;
export const DEFAULT_PREFERENCE_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface PreferenceSyncResult {
  remoteVersion: number;
  localVersion: number;
  pulledRemoteProfile: boolean;
  proposalCreated: boolean;
  proposalPushed: boolean;
  proposalId: string | null;
  cloudProposalId: string | null;
  reason?: "no_signals" | "no_change" | "duplicate_pending";
}

export interface OrphanCleanupResult {
  baseDir: string;
  removed: string[];
  kept: string[];
}

export interface RunnerCycleStats {
  heartbeatOk: boolean;
  leased: number;
  succeeded: number;
  needsLocalAction: number;
  failed: number;
  leaseLost: number;
  orphanCleanup: OrphanCleanupResult;
  preferencesSync?: PreferenceSyncResult;
}

export interface RunnerDaemonEvent {
  type:
    | "orphan_cleanup"
    | "heartbeat_ok"
    | "heartbeat_error"
    | "poll_error"
    | "task_leased"
    | "task_ready"
    | "task_needs_local_action"
    | "task_failed"
    | "task_lease_lost"
    | "media_processed"
    | "media_warning"
    | "translation_done"
    | "translation_warning"
    | "preferences_synced"
    | "preferences_proposal_pushed"
    | "preferences_sync_error";
  queueId?: string;
  itemId?: string;
  detail?: string;
  data?: Record<string, unknown>;
}

export interface RunnerDaemonOptions {
  syncClient: SyncClient;
  db: FeedDB;
  runtime?: Runtime;
  registry?: SkillRegistry;
  agent?: LocalAgentClient;
  mediaOptions?: ProcessMediaItemOptions;
  enablePostProcessing?: boolean;
  preferenceSyncIntervalMs?: number;
  runnerId?: string;
  deviceName?: string;
  appVersion?: string;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  leaseSeconds?: number;
  leaseRenewIntervalMs?: number;
  concurrency?: number;
  mediaTempDir?: string;
  orphanMaxAgeMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: RunnerDaemonEvent) => void;
}

function readAppVersion(): string {
  try {
    const pkgPath = resolve(appRoot, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        version?: unknown;
      };
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        return pkg.version.trim();
      }
    }
  } catch {
    /* ignore */
  }
  return "0.1.0";
}

function defaultRunnerId(deviceName: string): string {
  const slug = deviceName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug ? `mac-${slug}` : "mac-runner";
}

export function buildCapabilitySummary(healthList: SkillHealth[]): string[] {
  return healthList.map((item) =>
    item.status === "ready" ? item.skillId : `${item.skillId}:${item.status}`,
  );
}

/**
 * Removes orphan temp directories under `os.tmpdir()/pfeed-media/*` older than `maxAgeMs` (default 2h).
 * Skips symlinks so cleanup never escapes the temp directory.
 */
export async function cleanupOrphanMediaDirs(options: {
  baseDir?: string;
  maxAgeMs?: number;
  nowMs?: number;
} = {}): Promise<OrphanCleanupResult> {
  const baseDir = options.baseDir ?? DEFAULT_MEDIA_TMP_DIR;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_ORPHAN_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const removed: string[] = [];
  const kept: string[] = [];

  if (!existsSync(baseDir)) {
    return { baseDir, removed, kept };
  }

  let entries: string[];
  try {
    entries = await readdir(baseDir);
  } catch {
    return { baseDir, removed, kept };
  }

  for (const name of entries) {
    const fullPath = join(baseDir, name);
    try {
      const stats = await lstat(fullPath);
      if (stats.isSymbolicLink()) {
        kept.push(fullPath);
        continue;
      }
      if (nowMs - stats.mtimeMs > maxAgeMs) {
        await rm(fullPath, { recursive: true, force: true });
        removed.push(fullPath);
      } else {
        kept.push(fullPath);
      }
    } catch {
      /* Ignore concurrently removed entries */
    }
  }

  return { baseDir, removed, kept };
}

function isLeaseMismatchError(error: unknown): boolean {
  return (
    error instanceof SyncClientError &&
    (error.status === 409 || error.code === "LEASE_MISMATCH")
  );
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

export class RunnerDaemon {
  public readonly runnerId: string;
  public readonly deviceName: string;
  public readonly appVersion: string;
  private readonly syncClient: SyncClient;
  private readonly db: FeedDB;
  private readonly runtime: Runtime;
  private readonly registry: SkillRegistry;
  private readonly agent: LocalAgentClient;
  private readonly mediaOptions?: ProcessMediaItemOptions;
  private readonly enablePostProcessing: boolean;
  private readonly preferenceSyncIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly leaseSeconds: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly concurrency: number;
  private readonly mediaTempDir: string;
  private readonly orphanMaxAgeMs: number;
  private readonly onEvent?: (event: RunnerDaemonEvent) => void;
  private readonly externalSignal?: AbortSignal;

  private controller = new AbortController();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private preferenceSyncTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight = new Set<Promise<void>>();
  private polling = false;
  private started = false;
  private stopped = false;
  private stopPromise: Promise<void> | null = null;
  private stoppedResolve: (() => void) | null = null;
  private stoppedWaiter: Promise<void>;

  constructor(options: RunnerDaemonOptions) {
    this.syncClient = options.syncClient;
    this.db = options.db;
    this.runtime = options.runtime ?? defaultRuntime;
    this.registry = options.registry ?? defaultSkillRegistry;
    this.agent =
      options.agent ??
      createLocalAgentClient({ db: this.db, runtime: this.runtime });
    this.mediaOptions = options.mediaOptions;
    this.enablePostProcessing = options.enablePostProcessing ?? true;
    this.preferenceSyncIntervalMs =
      options.preferenceSyncIntervalMs ?? DEFAULT_PREFERENCE_SYNC_INTERVAL_MS;
    this.deviceName = options.deviceName?.trim() || hostname();
    this.runnerId = options.runnerId?.trim() || defaultRunnerId(this.deviceName);
    this.appVersion = options.appVersion?.trim() || readAppVersion();
    this.heartbeatIntervalMs = Math.max(
      200,
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.pollIntervalMs = Math.max(
      50,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
    this.leaseSeconds = Math.min(
      900,
      Math.max(10, options.leaseSeconds ?? DEFAULT_LEASE_SECONDS),
    );
    this.leaseRenewIntervalMs = Math.max(
      500,
      options.leaseRenewIntervalMs ?? Math.floor(this.leaseSeconds * 500),
    );
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
    this.mediaTempDir = options.mediaTempDir ?? DEFAULT_MEDIA_TMP_DIR;
    this.orphanMaxAgeMs = options.orphanMaxAgeMs ?? DEFAULT_ORPHAN_MAX_AGE_MS;
    this.externalSignal = options.signal;
    this.onEvent = options.onEvent;
    this.stoppedWaiter = new Promise<void>((resolve) => {
      this.stoppedResolve = resolve;
    });
  }

  private emit(event: RunnerDaemonEvent): void {
    this.onEvent?.(event);
  }

  async sendHeartbeat(): Promise<boolean> {
    if (this.stopped || this.controller.signal.aborted) return false;
    try {
      const healthList = await this.registry.healthCheckAll({
        runtime: this.runtime,
        signal: this.controller.signal,
      });
      const capabilities = buildCapabilitySummary(healthList);
      await this.syncClient.heartbeat(
        {
          runnerId: this.runnerId,
          deviceName: this.deviceName,
          appVersion: this.appVersion,
          capabilities,
          status: "online",
        },
        this.controller.signal,
      );
      this.emit({
        type: "heartbeat_ok",
        data: { capabilities },
      });
      return true;
    } catch (error) {
      if (!isAbortError(error)) {
        this.emit({
          type: "heartbeat_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    if (this.externalSignal) {
      if (this.externalSignal.aborted) {
        await this.stop();
        return;
      }
      this.externalSignal.addEventListener(
        "abort",
        () => {
          void this.stop();
        },
        { once: true },
      );
    }

    const cleanup = await cleanupOrphanMediaDirs({
      baseDir: this.mediaTempDir,
      maxAgeMs: this.orphanMaxAgeMs,
    });
    this.emit({
      type: "orphan_cleanup",
      data: {
        baseDir: cleanup.baseDir,
        removedCount: cleanup.removed.length,
        keptCount: cleanup.kept.length,
      },
    });

    await this.sendHeartbeat();
    if (this.stopped) return;

    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat();
    }, this.heartbeatIntervalMs);

    this.pollTimer = setInterval(() => {
      void this.pollTick();
    }, this.pollIntervalMs);

    if (this.preferenceSyncIntervalMs > 0) {
      this.preferenceSyncTimer = setInterval(() => {
        void this.syncPreferencesAndPropose().catch((error) => {
          if (!isAbortError(error)) {
            this.emit({
              type: "preferences_sync_error",
              detail: error instanceof Error ? error.message : String(error),
            });
          }
        });
      }, this.preferenceSyncIntervalMs);
    }

    // Kick off first poll immediately after startup heartbeat.
    void this.pollTick();
  }

  waitUntilStopped(): Promise<void> {
    return this.stoppedWaiter;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.preferenceSyncTimer) {
      clearInterval(this.preferenceSyncTimer);
      this.preferenceSyncTimer = null;
    }
    this.controller.abort();
    this.stopPromise = Promise.allSettled([...this.inFlight]).then(() => {
      this.stoppedResolve?.();
    });
    return this.stopPromise;
  }

  async runOnce(): Promise<RunnerCycleStats> {
    const cleanup = await cleanupOrphanMediaDirs({
      baseDir: this.mediaTempDir,
      maxAgeMs: this.orphanMaxAgeMs,
    });
    this.emit({
      type: "orphan_cleanup",
      data: {
        baseDir: cleanup.baseDir,
        removedCount: cleanup.removed.length,
        keptCount: cleanup.kept.length,
      },
    });

    const stats: RunnerCycleStats = {
      heartbeatOk: await this.sendHeartbeat(),
      leased: 0,
      succeeded: 0,
      needsLocalAction: 0,
      failed: 0,
      leaseLost: 0,
      orphanCleanup: cleanup,
    };

    if (this.stopped || this.controller.signal.aborted) {
      return stats;
    }

    const tasks = await this.leaseBatch(this.concurrency);
    stats.leased = tasks.length;

    await Promise.all(
      tasks.map(async (task) => {
        const outcome = await this.executeTask(task);
        if (outcome === "ready") stats.succeeded += 1;
        else if (outcome === "needs_local_action") stats.needsLocalAction += 1;
        else if (outcome === "failed") stats.failed += 1;
        else if (outcome === "lease_lost") stats.leaseLost += 1;
      }),
    );

    return stats;
  }

  private async leaseBatch(limit: number): Promise<SyncQueueTask[]> {
    if (limit <= 0 || this.stopped || this.controller.signal.aborted) return [];
    try {
      const leased = await this.syncClient.lease(
        {
          runnerId: this.runnerId,
          limit,
          leaseSeconds: this.leaseSeconds,
        },
        this.controller.signal,
      );
      return leased.tasks;
    } catch (error) {
      if (!isAbortError(error)) {
        this.emit({
          type: "poll_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return [];
    }
  }

  private async pollTick(): Promise<void> {
    if (this.polling || this.stopped || this.controller.signal.aborted) return;
    const available = this.concurrency - this.inFlight.size;
    if (available <= 0) return;

    this.polling = true;
    try {
      const tasks = await this.leaseBatch(available);
      for (const task of tasks) {
        if (this.stopped || this.controller.signal.aborted) break;
        const job = this.executeTask(task)
          .then(() => undefined)
          .finally(() => {
            this.inFlight.delete(job);
            if (!this.stopped && !this.controller.signal.aborted) {
              // Immediately check if more queued tasks are waiting when a slot frees up.
              void this.pollTick();
            }
          });
        this.inFlight.add(job);
      }
    } finally {
      this.polling = false;
    }
  }

  async syncPreferencesAndPropose(
    opts: ProposePreferenceOptions = {},
  ): Promise<PreferenceSyncResult> {
    const signal = opts.signal ?? this.controller.signal;
    try {
      const remote = await this.syncClient.getPreferences({ signal });
      const localBefore = getLatestProfile(this.db);
      let localAfter = localBefore;
      let pulledRemoteProfile = false;

      if (
        remote.current.version > localBefore.version &&
        (localBefore.version === 0 ||
          !isSamePreferenceProfile(localBefore.profile, remote.current.profile))
      ) {
        localAfter = saveProfile(this.db, remote.current.profile);
        pulledRemoteProfile = true;
      }

      this.emit({
        type: "preferences_synced",
        data: {
          remoteVersion: remote.current.version,
          localVersion: localAfter.version,
          pulledRemoteProfile,
        },
      });

      const proposed = await proposePreferenceUpdate(this.db, this.agent, {
        ...opts,
        signal,
      });

      let proposalPushed = false;
      let cloudProposalId: string | null = null;
      if (proposed.created && proposed.proposal) {
        const pushed = await this.syncClient.postPreferenceProposal(
          {
            baseVersion: remote.current.version,
            proposed: proposed.proposal.proposed,
            diffSummary: proposed.proposal.diffSummary,
            evidence: proposed.proposal.evidence,
          },
          signal,
        );
        proposalPushed = true;
        cloudProposalId = pushed.proposal.id;
        this.emit({
          type: "preferences_proposal_pushed",
          data: {
            localProposalId: proposed.proposal.id,
            cloudProposalId,
            baseVersion: remote.current.version,
          },
        });
      }

      return {
        remoteVersion: remote.current.version,
        localVersion: localAfter.version,
        pulledRemoteProfile,
        proposalCreated: proposed.created,
        proposalPushed,
        proposalId: proposed.proposal?.id ?? null,
        cloudProposalId,
        ...(proposed.reason ? { reason: proposed.reason } : {}),
      };
    } catch (error) {
      if (!isAbortError(error)) {
        this.emit({
          type: "preferences_sync_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  private readLocalTranslation(itemId: string): ItemTranslation | null {
    return (
      this.db.one<ItemTranslation>(
        "SELECT * FROM item_translations WHERE item_id=?",
        itemId,
      ) ?? null
    );
  }

  private readLocalTranscript(itemId: string): ItemTranscript | null {
    return (
      this.db.one<ItemTranscript>(
        "SELECT * FROM item_transcripts WHERE item_id=?",
        itemId,
      ) ?? null
    );
  }

  private async executeTask(
    task: SyncQueueTask,
  ): Promise<"ready" | "needs_local_action" | "failed" | "lease_lost"> {
    this.emit({
      type: "task_leased",
      queueId: task.queueId,
      itemId: task.itemId,
      data: { detectedChannel: task.detectedChannel, retryCount: task.retryCount },
    });

    const taskController = new AbortController();
    const onDaemonAbort = () => taskController.abort();
    if (this.controller.signal.aborted) {
      taskController.abort();
    } else {
      this.controller.signal.addEventListener("abort", onDaemonAbort, {
        once: true,
      });
    }

    let leaseLost = false;
    let leaseUntilMs = task.leaseUntil
      ? Date.parse(task.leaseUntil)
      : Date.now() + this.leaseSeconds * 1000;

    const markLeaseLost = (detail?: string) => {
      if (leaseLost) return;
      leaseLost = true;
      taskController.abort();
      this.emit({
        type: "task_lease_lost",
        queueId: task.queueId,
        itemId: task.itemId,
        detail,
      });
    };

    const reportProcessing = async (): Promise<boolean> => {
      if (leaseLost || taskController.signal.aborted) return false;
      try {
        const payload = serializeProcessingResultForCloud({
          queueId: task.queueId,
          itemId: task.itemId,
          runnerId: this.runnerId,
          leaseToken: task.leaseToken,
          extendLeaseSeconds: this.leaseSeconds,
        });
        await this.syncClient.submitResult(payload, taskController.signal);
        leaseUntilMs = Date.now() + this.leaseSeconds * 1000;
        return true;
      } catch (error) {
        if (isLeaseMismatchError(error)) {
          markLeaseLost(error instanceof Error ? error.message : String(error));
          return false;
        }
        return false;
      }
    };

    let renewTimer: ReturnType<typeof setInterval> | null = null;
    try {
      // 1. Report processing immediately upon lease acquisition.
      const acked = await reportProcessing();
      if (!acked && leaseLost) {
        return "lease_lost";
      }

      // Start periodic lease extension to protect long-running fetches/transcriptions.
      renewTimer = setInterval(() => {
        if (leaseLost || taskController.signal.aborted) return;
        void reportProcessing();
      }, this.leaseRenewIntervalMs);

      const rawShareText = (task.rawShareText || task.extractedUrl || "").trim();
      const candidateUrl =
        (task.extractedUrl ? extractFirstHttpUrl(task.extractedUrl) : null) ??
        extractFirstHttpUrl(rawShareText);

      if (!candidateUrl) {
        const failurePayload = serializeFailureResultForCloud({
          queueId: task.queueId,
          itemId: task.itemId,
          runnerId: this.runnerId,
          leaseToken: task.leaseToken,
          status: "needs_local_action",
          failureCode: "unsupported",
          failureMessage:
            "未找到有效的 http 或 https 链接，已保留原始分享文本卡片。",
          channel: task.detectedChannel,
        });
        await this.syncClient.submitResult(failurePayload, taskController.signal);
        this.emit({
          type: "task_needs_local_action",
          queueId: task.queueId,
          itemId: task.itemId,
          detail: "unsupported",
        });
        return "needs_local_action";
      }

      const skill = this.registry.matchUrl(candidateUrl);
      const canonical = canonicalizeUrl(
        skill?.normalizeUrl ? skill.normalizeUrl(candidateUrl) : candidateUrl,
      );
      const localTopicId = this.db.topic(task.topicId) ? task.topicId : "manual";
      const existing = this.db.byUrl(canonical);

      // 2. Route through local retryIngest if a failed/pending local item already exists
      // (preserving existing local raw_share_text / localMeta), otherwise ingestUrl.
      const result =
        existing && existing.ingest_status !== "ready"
          ? await retryIngest(existing.id, this.db, this.runtime, {
              registry: this.registry,
              ...(existing.raw_share_text ? {} : { url: candidateUrl }),
            })
          : await ingestUrl(
              {
                url: candidateUrl,
                rawShareText,
                topicId: localTopicId,
                preserveOnFailure: true,
                registry: this.registry,
              },
              this.db,
              this.runtime,
            );

      // Guard against stale lease before uploading result.
      if (leaseLost || taskController.signal.aborted) {
        return "lease_lost";
      }
      if (Number.isFinite(leaseUntilMs) && Date.now() >= leaseUntilMs) {
        const renewed = await reportProcessing();
        if (!renewed && leaseLost) {
          return "lease_lost";
        }
      }

      // 3. Run local W2A (media transcript/guide) + W2B (pre-translation) post-processing,
      // then submit allowlisted, sanitized result back to sync server.
      if (result.status === "ok") {
        let latestItem = result.item;

        if (this.enablePostProcessing) {
          if (
            !leaseLost &&
            !taskController.signal.aborted &&
            shouldProcessMediaItem(latestItem)
          ) {
            try {
              const agentCompleter = this.agent.asCompleter();
              const guideCompleter: GuideLlmCompleter = (prompt, opts) =>
                agentCompleter(prompt.user, {
                  system: prompt.system,
                  json: true,
                  signal: opts?.signal ?? taskController.signal,
                });
              const mediaResult = await processMediaItem(latestItem, this.db, {
                mediaTempDir: this.mediaTempDir,
                signal: taskController.signal,
                fetch: this.runtime.fetch,
                llmCompleter: guideCompleter,
                ...this.mediaOptions,
              });
              this.emit({
                type: "media_processed",
                queueId: task.queueId,
                itemId: task.itemId,
                data: {
                  localItemId: latestItem.id,
                  sourceType: mediaResult.transcript.sourceType,
                  segmentCount: mediaResult.transcript.segments.length,
                  reusedExisting: mediaResult.reusedExisting,
                },
              });
            } catch (mediaErr) {
              if (
                leaseLost ||
                taskController.signal.aborted ||
                isAbortError(mediaErr)
              ) {
                return "lease_lost";
              }
              this.emit({
                type: "media_warning",
                queueId: task.queueId,
                itemId: task.itemId,
                detail:
                  mediaErr instanceof Error
                    ? mediaErr.message
                    : String(mediaErr),
              });
            }
          }

          if (!leaseLost && !taskController.signal.aborted) {
            try {
              const itemForTranslate =
                this.db.item(latestItem.id) ?? latestItem;
              const translateResult = await preTranslateItem(
                itemForTranslate,
                this.db,
                this.agent,
                { signal: taskController.signal },
              );
              if (translateResult.status === "failed") {
                this.emit({
                  type: "translation_warning",
                  queueId: task.queueId,
                  itemId: task.itemId,
                  detail: translateResult.error ?? "translation_failed",
                });
              } else {
                this.emit({
                  type: "translation_done",
                  queueId: task.queueId,
                  itemId: task.itemId,
                  data: {
                    localItemId: latestItem.id,
                    sourceLang: translateResult.sourceLang,
                    skipped: translateResult.skipped,
                    skipReason: translateResult.skipReason,
                  },
                });
              }
            } catch (translateErr) {
              if (
                leaseLost ||
                taskController.signal.aborted ||
                isAbortError(translateErr)
              ) {
                return "lease_lost";
              }
              this.emit({
                type: "translation_warning",
                queueId: task.queueId,
                itemId: task.itemId,
                detail:
                  translateErr instanceof Error
                    ? translateErr.message
                    : String(translateErr),
              });
            }
          }

          latestItem = this.db.item(latestItem.id) ?? latestItem;
        }

        if (leaseLost || taskController.signal.aborted) {
          return "lease_lost";
        }

        const localTranslation = this.readLocalTranslation(latestItem.id);
        const localTranscript = this.readLocalTranscript(latestItem.id);
        let parsedGuide: Record<string, unknown> | null = null;
        if (localTranscript?.guide_json) {
          try {
            const parsed = JSON.parse(localTranscript.guide_json);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedGuide = parsed as Record<string, unknown>;
            }
          } catch {
            parsedGuide = null;
          }
        }

        const readyPayload = serializeReadyResultForCloud({
          queueId: task.queueId,
          itemId: task.itemId,
          runnerId: this.runnerId,
          leaseToken: task.leaseToken,
          item: latestItem,
          skillId: result.skillId,
          translation: localTranslation,
          transcript: localTranscript,
          guide: parsedGuide,
        });
        await this.syncClient.submitResult(readyPayload, taskController.signal);
        this.emit({
          type: "task_ready",
          queueId: task.queueId,
          itemId: task.itemId,
          data: { localItemId: latestItem.id, skillId: result.skillId },
        });
        return "ready";
      }

      const needsActionPayload = serializeFailureResultForCloud({
        queueId: task.queueId,
        itemId: task.itemId,
        runnerId: this.runnerId,
        leaseToken: task.leaseToken,
        status: "needs_local_action",
        failureCode: result.failureCode ?? result.item.failure_code ?? "upstream_error",
        failureMessage:
          result.failureMessage ??
          result.item.failure_message ??
          "需本机处理（登录态失效或受限）",
        title: result.item.title,
        channel: mapChannelForSync(result.item.channel, result.skillId),
      });
      await this.syncClient.submitResult(
        needsActionPayload,
        taskController.signal,
      );
      this.emit({
        type: "task_needs_local_action",
        queueId: task.queueId,
        itemId: task.itemId,
        detail: needsActionPayload.failureCode,
      });
      return "needs_local_action";
    } catch (error) {
      if (isLeaseMismatchError(error)) {
        markLeaseLost(error instanceof Error ? error.message : String(error));
        return "lease_lost";
      }
      if (leaseLost || taskController.signal.aborted || isAbortError(error)) {
        return "lease_lost";
      }

      const classified = classifySkillError(error);
      try {
        const failedPayload = serializeFailureResultForCloud({
          queueId: task.queueId,
          itemId: task.itemId,
          runnerId: this.runnerId,
          leaseToken: task.leaseToken,
          status:
            classified.failureCode === "auth_expired" ||
            classified.failureCode === "rate_limited"
              ? "needs_local_action"
              : "failed",
          failureCode: classified.failureCode,
          failureMessage: classified.failureMessage,
          channel: task.detectedChannel,
        });
        await this.syncClient.submitResult(failedPayload, this.controller.signal);
        this.emit({
          type:
            failedPayload.status === "needs_local_action"
              ? "task_needs_local_action"
              : "task_failed",
          queueId: task.queueId,
          itemId: task.itemId,
          detail: classified.failureCode,
        });
        return failedPayload.status;
      } catch (submitErr) {
        if (isLeaseMismatchError(submitErr)) {
          markLeaseLost(
            submitErr instanceof Error ? submitErr.message : String(submitErr),
          );
          return "lease_lost";
        }
        this.emit({
          type: "task_failed",
          queueId: task.queueId,
          itemId: task.itemId,
          detail: submitErr instanceof Error ? submitErr.message : String(submitErr),
        });
        return "failed";
      }
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      this.controller.signal.removeEventListener("abort", onDaemonAbort);
    }
  }
}
