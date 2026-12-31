import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { FeedDB } from "../db/index.js";
import type { Item, ItemTranscript, MediaMeta } from "../types.js";
import { withTempMediaDir } from "./cleanup.js";
import {
  generateTranscriptGuide,
  type GuideLlmCompleter,
  type TranscriptGuide,
} from "./guide.js";
import {
  defaultCommandExecutor,
  detectSilences,
  extractNormalizedWav,
  planAudioChunks,
  probeMediaFile,
  resolveToolBinary,
  splitAudioIntoChunks,
  type AudioChunk,
  type AudioChunkPlan,
  type CommandExecutor,
  type PlanChunksOptions,
} from "./probe.js";
import {
  mergeTranscriptSegments,
  parseSubtitle,
  parseTimestamp,
  type TranscriptSegment,
} from "./subtitle.js";

export type TranscriptSourceType = ItemTranscript["source_type"];

export interface TranscriptResult {
  sourceType: TranscriptSourceType;
  language: string;
  durationSec: number;
  segments: TranscriptSegment[];
  providerName: string;
  engine?: string;
  model?: string;
  warnings: string[];
}

export interface PreparedAudio {
  sourceFilePath: string;
  normalizedWavPath: string;
  durationSec: number;
  chunks: AudioChunk[];
}

export interface TranscriptProviderContext {
  item: Pick<
    Item,
    "id" | "title" | "canonical_url" | "media_type" | "media_meta_json" | "source_lang"
  >;
  mediaMeta: MediaMeta;
  tempDir: string;
  env: NodeJS.ProcessEnv;
  fetch: typeof globalThis.fetch;
  exec: CommandExecutor;
  signal?: AbortSignal;
  chunkOptions?: PlanChunksOptions;
  hasLocalMedia?: boolean;
  /** Lazily downloads, extracts 16kHz mono WAV, detects silences, and slices audio chunks inside `tempDir`. */
  prepareAudio: () => Promise<PreparedAudio>;
}

export interface TranscriptProvider {
  readonly name: string;
  readonly sourceType: TranscriptSourceType;
  canHandle(ctx: TranscriptProviderContext): Promise<boolean> | boolean;
  transcribe(ctx: TranscriptProviderContext): Promise<TranscriptResult>;
}

export interface ProcessMediaItemOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  exec?: CommandExecutor;
  signal?: AbortSignal;
  mediaTempDir?: string;
  providers?: TranscriptProvider[];
  llmCompleter?: GuideLlmCompleter;
  chunkOptions?: PlanChunksOptions;
  /** Skip transcription if `item_transcripts` already has a row for this item unless `force` is true. */
  force?: boolean;
  /** Optional local file override (for offline testing / local files) instead of downloading media URL. */
  localMediaPath?: string;
  onTempDirCreated?: (dir: string) => void;
  onTempDirCleaned?: (dir: string) => void;
}

export interface ProcessMediaItemResult {
  record: ItemTranscript;
  transcript: TranscriptResult;
  guide: TranscriptGuide;
  reusedExisting: boolean;
}

export class MediaTranscriptionError extends Error {
  public readonly attempts: Array<{ provider: string; error: string }>;

  constructor(
    message: string,
    attempts: Array<{ provider: string; error: string }> = [],
  ) {
    super(message);
    this.name = "MediaTranscriptionError";
    this.attempts = attempts;
  }
}

export interface DbTranscriptSegment {
  start_sec: number;
  end_sec: number;
  text: string;
  speaker?: string;
}

const DEFAULT_MIN_ASR_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_WHISPER_MODEL = "auto";
const DEFAULT_QWEN3_MODEL = "auto";
const DEFAULT_CLOUD_ASR_MODEL = "whisper-1";
const MAX_MEDIA_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function roundSec(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

/**
 * Dynamic ASR subprocess timeout budget: `max(5min, duration * 1.5)`,
 * optionally overridden by positive `PFEED_ASR_TIMEOUT_MS`.
 */
export function computeAsrTimeoutMs(
  durationSec: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = Number(env.PFEED_ASR_TIMEOUT_MS);
  if (Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  return Math.max(DEFAULT_MIN_ASR_TIMEOUT_MS, Math.ceil(safeDuration * 1.5 * 1000));
}

export function inferTranscriptLanguage(
  segments: TranscriptSegment[],
  fallback = "unknown",
): string {
  const combined = segments.map((s) => s.text).join(" ");
  if (!combined.trim()) return fallback || "unknown";
  const cjk = (combined.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (combined.match(/[A-Za-z]/g) ?? []).length;
  if (cjk >= 8 && cjk >= latin * 0.25) return "zh";
  if (latin >= 20 && cjk < 4) return "en";
  if (cjk > 0) return "zh";
  if (latin > 0) return "en";
  return fallback || "unknown";
}

function inferDurationFromSegments(
  segments: TranscriptSegment[],
  hintSec?: number,
): number {
  const maxSegEnd = segments.reduce(
    (max, seg) => Math.max(max, seg.endSec, seg.startSec),
    0,
  );
  if (typeof hintSec === "number" && Number.isFinite(hintSec) && hintSec > 0) {
    return roundSec(Math.max(hintSec, maxSegEnd));
  }
  return roundSec(maxSegEnd);
}

/**
 * Serializes internal camelCase `TranscriptSegment[]` into snake_case DB/Cloud Sync format
 * expected by `src/runner/sanitizer.ts` and `PROTOCOL.md`.
 */
export function serializeSegmentsForDb(
  segments: TranscriptSegment[],
): DbTranscriptSegment[] {
  return segments.map((s) => ({
    start_sec: roundSec(s.startSec),
    end_sec: roundSec(Math.max(s.startSec, s.endSec)),
    text: s.text,
    ...(s.speaker?.trim() ? { speaker: s.speaker.trim() } : {}),
  }));
}

/**
 * Reads `item_transcripts.segments_json` back into normalized `TranscriptSegment[]`,
 * accepting both `start_sec`/`end_sec` and `startSec`/`endSec`.
 */
export function deserializeSegmentsFromDb(rawJson: string): TranscriptSegment[] {
  if (!rawJson?.trim()) return [];
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: TranscriptSegment[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      const startSec =
        typeof row.start_sec === "number"
          ? row.start_sec
          : typeof row.startSec === "number"
            ? row.startSec
            : 0;
      const endSec =
        typeof row.end_sec === "number"
          ? row.end_sec
          : typeof row.endSec === "number"
            ? row.endSec
            : startSec;
      const text = typeof row.text === "string" ? row.text.trim() : "";
      if (!text) continue;
      const speaker =
        typeof row.speaker === "string" && row.speaker.trim()
          ? row.speaker.trim()
          : undefined;
      out.push({
        startSec: roundSec(startSec),
        endSec: roundSec(Math.max(startSec, endSec)),
        text,
        ...(speaker ? { speaker } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function parseMediaMeta(raw: string | MediaMeta | null | undefined): MediaMeta {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as MediaMeta)
      : {};
  } catch {
    return {};
  }
}

/**
 * Collects candidate official subtitle URLs in priority order (JSON > VTT > SRT).
 */
export function collectOfficialTranscriptCandidates(
  mediaMeta: MediaMeta,
): Array<{ url: string; type?: string; language?: string }> {
  const candidates: Array<{ url: string; type?: string; language?: string }> = [];
  const seen = new Set<string>();
  const push = (entry: { url?: string; type?: string; language?: string }) => {
    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    candidates.push({ url, type: entry.type, language: entry.language });
  };

  if (mediaMeta.transcriptUrl) {
    push({ url: mediaMeta.transcriptUrl, type: mediaMeta.transcriptType });
  }
  if (Array.isArray(mediaMeta.transcripts)) {
    for (const tr of mediaMeta.transcripts) {
      if (tr && typeof tr === "object") {
        push(tr);
      }
    }
  }

  const rank = (type?: string, url?: string): number => {
    const target = `${type ?? ""} ${url ?? ""}`.toLowerCase();
    if (target.includes("json")) return 1;
    if (target.includes("vtt")) return 2;
    if (target.includes("srt") || target.includes("subrip")) return 3;
    return 4;
  };

  return candidates.sort((a, b) => rank(a.type, a.url) - rank(b.type, b.url));
}

export function resolveSourceMediaUrl(mediaMeta: MediaMeta): string | null {
  const candidates = [
    mediaMeta.audioUrl,
    mediaMeta.videoUrl,
    ...(Array.isArray(mediaMeta.videoStreamUrls) ? mediaMeta.videoStreamUrls : []),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

export function shouldProcessMediaItem(
  item: Pick<Item, "media_type" | "media_meta_json">,
): boolean {
  const meta = parseMediaMeta(item.media_meta_json);
  if (collectOfficialTranscriptCandidates(meta).length > 0) return true;
  if (meta.needsTranscription === true) return true;
  if (
    (item.media_type === "podcast" || item.media_type === "video") &&
    resolveSourceMediaUrl(meta) !== null
  ) {
    return true;
  }
  return false;
}

/**
 * L1 Provider: Fetches and parses official subtitles (Podcasting 2.0 JSON / WebVTT / SRT)
 * without downloading audio or invoking ASR.
 */
export class OfficialSubtitleProvider implements TranscriptProvider {
  public readonly name = "official-subtitle";
  public readonly sourceType: TranscriptSourceType = "official";

  canHandle(ctx: TranscriptProviderContext): boolean {
    return collectOfficialTranscriptCandidates(ctx.mediaMeta).length > 0;
  }

  async transcribe(ctx: TranscriptProviderContext): Promise<TranscriptResult> {
    const candidates = collectOfficialTranscriptCandidates(ctx.mediaMeta);
    if (!candidates.length) {
      throw new Error("No official transcriptUrl present in media_meta");
    }

    const warnings: string[] = [];
    for (const candidate of candidates) {
      try {
        const res = await ctx.fetch(candidate.url, {
          method: "GET",
          signal: ctx.signal,
        });
        if (!res.ok) {
          warnings.push(
            `Official transcript fetch failed (${res.status}) for ${candidate.url}`,
          );
          continue;
        }
        const body = await res.text();
        const contentType =
          res.headers.get("content-type") ?? candidate.type ?? undefined;
        const parsed = parseSubtitle(body, {
          contentType,
          url: candidate.url,
        });
        if (!parsed.segments.length) {
          warnings.push(`Official transcript parsed 0 segments for ${candidate.url}`);
          continue;
        }
        const language =
          candidate.language?.trim() ||
          inferTranscriptLanguage(parsed.segments, ctx.item.source_lang);
        return {
          sourceType: "official",
          language,
          durationSec: inferDurationFromSegments(
            parsed.segments,
            ctx.mediaMeta.durationSeconds,
          ),
          segments: parsed.segments,
          providerName: this.name,
          engine: parsed.format,
          warnings,
        };
      } catch (error) {
        if (ctx.signal?.aborted || isAbortError(error)) throw error;
        warnings.push(
          `Official transcript error (${candidate.url}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    throw new Error(
      warnings.join("; ") || "Official transcript candidates could not be parsed",
    );
  }
}

/**
 * Parses `crispasr` stdout for a single chunk into timestamped segments shifted by `chunk.offsetStartSec`.
 * Supports JSON output, bracketed timestamp lines (`[00:00.000 --> 00:05.000] text`), and plain text.
 */
export function parseCrispAsrOutput(
  stdout: string,
  chunk: AudioChunkPlan,
): { segments: TranscriptSegment[]; language?: string } {
  const trimmed = stdout.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { segments: [] };

  // 1. JSON output (e.g. { text, language, segments: [{ start, end, text }] })
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const language =
          typeof obj.language === "string" && obj.language.trim()
            ? obj.language.trim()
            : undefined;
        if (Array.isArray(obj.segments) && obj.segments.length > 0) {
          const out: TranscriptSegment[] = [];
          for (const rawSeg of obj.segments) {
            if (!rawSeg || typeof rawSeg !== "object") continue;
            const row = rawSeg as Record<string, unknown>;
            const text = String(row.text ?? row.body ?? "").trim();
            if (!text) continue;
            const relStart = Number(row.start ?? row.startSec ?? row.start_sec ?? 0);
            const relEnd = Number(
              row.end ?? row.endSec ?? row.end_sec ?? chunk.durationSec,
            );
            const startSec = roundSec(
              Math.min(
                chunk.offsetEndSec,
                chunk.offsetStartSec + (Number.isFinite(relStart) ? Math.max(0, relStart) : 0),
              ),
            );
            const endSec = roundSec(
              Math.min(
                chunk.offsetEndSec,
                Math.max(
                  startSec,
                  chunk.offsetStartSec +
                    (Number.isFinite(relEnd) ? Math.max(0, relEnd) : chunk.durationSec),
                ),
              ),
            );
            out.push({ startSec, endSec, text });
          }
          if (out.length) return { segments: out, language };
        }
        const plainText = String(obj.text ?? "").trim();
        if (plainText) {
          return {
            segments: [
              {
                startSec: roundSec(chunk.offsetStartSec),
                endSec: roundSec(chunk.offsetEndSec),
                text: plainText,
              },
            ],
            language,
          };
        }
      }
    } catch {
      /* Not valid JSON; fall through to line/plain-text parsing */
    }
  }

  // 2. Timestamped lines: [00:00.000 --> 00:04.200] Hello
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const timestamped: TranscriptSegment[] = [];
  for (const line of lines) {
    const match = line.match(
      /^\[(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\]\s*(.+)$/,
    );
    if (!match) continue;
    const relStart = parseTimestamp(match[1]);
    const relEnd = parseTimestamp(match[2]);
    const text = match[3].trim();
    if (relStart === null || relEnd === null || !text) continue;
    const startSec = roundSec(
      Math.min(chunk.offsetEndSec, chunk.offsetStartSec + relStart),
    );
    const endSec = roundSec(
      Math.min(chunk.offsetEndSec, Math.max(startSec, chunk.offsetStartSec + relEnd)),
    );
    timestamped.push({ startSec, endSec, text });
  }
  if (timestamped.length > 0) {
    return { segments: timestamped };
  }

  // 3. Plain text output -> synthesize exact chunk-level segment timestamp from silence offsets.
  const combined = lines.join(" ").replace(/\s+/g, " ").trim();
  if (!combined) return { segments: [] };
  return {
    segments: [
      {
        startSec: roundSec(chunk.offsetStartSec),
        endSec: roundSec(chunk.offsetEndSec),
        text: combined,
      },
    ],
  };
}

/**
 * L2 Provider: Local `crispasr` subprocess ASR (note: `crispasr` v0.8.61 on macOS arm64
 * dynamically links `@rpath/libc2pa_c.dylib`, so the sibling `libc2pa_c.dylib` must be
 * installed alongside the `crispasr` binary).
 * Default prefers Qwen3-ASR 0.6B (`crispasr --backend qwen3 -m auto -f <chunk.wav>`)
 * and automatically falls back to Whisper via the same binary
 * (`crispasr --backend whisper -m auto -f <chunk.wav>`).
 */
export class LocalCrispAsrProvider implements TranscriptProvider {
  public readonly name = "local-crisp-asr";
  public readonly sourceType: TranscriptSourceType = "local_crisp_asr";

  canHandle(ctx: TranscriptProviderContext): boolean {
    return Boolean(ctx.hasLocalMedia) || resolveSourceMediaUrl(ctx.mediaMeta) !== null;
  }

  private buildEngineArgs(
    engine: "qwen3" | "whisper",
    chunkPath: string,
    env: NodeJS.ProcessEnv,
  ): { args: string[]; model: string; sourceType: TranscriptSourceType } {
    if (engine === "qwen3") {
      const model = env.PFEED_ASR_MODEL?.trim() || DEFAULT_QWEN3_MODEL;
      return {
        args: ["--backend", "qwen3", "-m", model, "-f", chunkPath],
        model,
        sourceType: "local_crisp_asr",
      };
    }
    const forcedWhisper = env.PFEED_ASR_ENGINE?.trim().toLowerCase() === "whisper";
    const model =
      (forcedWhisper ? env.PFEED_ASR_MODEL?.trim() : undefined) ||
      env.PFEED_WHISPER_MODEL?.trim() ||
      DEFAULT_WHISPER_MODEL;
    return {
      args: ["--backend", "whisper", "-m", model, "-f", chunkPath],
      model,
      sourceType: "local_whisper_cpp",
    };
  }

  private async runEngineOverChunks(
    engine: "qwen3" | "whisper",
    crispBin: string,
    prepared: PreparedAudio,
    ctx: TranscriptProviderContext,
  ): Promise<TranscriptResult> {
    const segments: TranscriptSegment[] = [];
    let detectedLang: string | undefined;
    let usedModel = "";
    let usedSourceType: TranscriptSourceType =
      engine === "qwen3" ? "local_crisp_asr" : "local_whisper_cpp";

    for (const chunk of prepared.chunks) {
      if (ctx.signal?.aborted) {
        const abortErr = new Error("ASR transcription aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const { args, model, sourceType } = this.buildEngineArgs(
        engine,
        chunk.filePath,
        ctx.env,
      );
      usedModel = model;
      usedSourceType = sourceType;

      const timeoutMs = computeAsrTimeoutMs(chunk.durationSec, ctx.env);
      const res = await ctx.exec(crispBin, args, {
        env: ctx.env,
        signal: ctx.signal,
        timeoutMs,
      });

      if (res.exitCode !== 0) {
        throw new Error(
          `crispasr (${engine}) exited with code ${res.exitCode}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
        );
      }

      const parsed = parseCrispAsrOutput(res.stdout, chunk);
      if (parsed.language && !detectedLang) {
        detectedLang = parsed.language;
      }
      segments.push(...parsed.segments);
    }

    if (!segments.length) {
      throw new Error(`crispasr (${engine}) produced empty transcript output`);
    }

    return {
      sourceType: usedSourceType,
      language:
        detectedLang ||
        inferTranscriptLanguage(segments, ctx.item.source_lang),
      durationSec: inferDurationFromSegments(segments, prepared.durationSec),
      segments,
      providerName: engine === "qwen3" ? "crispasr-qwen3" : "crispasr-whisper",
      engine,
      model: usedModel,
      warnings: [],
    };
  }

  async transcribe(ctx: TranscriptProviderContext): Promise<TranscriptResult> {
    const prepared = await ctx.prepareAudio();
    const crispBin = resolveToolBinary("crispasr", ctx.env).bin;
    const preferred = ctx.env.PFEED_ASR_ENGINE?.trim().toLowerCase();
    const engines: Array<"qwen3" | "whisper"> =
      preferred === "whisper" ? ["whisper"] : ["qwen3", "whisper"];

    const warnings: string[] = [];
    for (const engine of engines) {
      try {
        const result = await this.runEngineOverChunks(
          engine,
          crispBin,
          prepared,
          ctx,
        );
        return { ...result, warnings };
      } catch (error) {
        if (ctx.signal?.aborted || isAbortError(error)) {
          throw error;
        }
        warnings.push(
          `Local crispasr (${engine}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    throw new Error(
      warnings.join("; ") || "Local crispasr failed across all engines",
    );
  }
}

/**
 * L3 Provider: Optional BYO Cloud ASR (OpenAI `/audio/transcriptions` compatible).
 * Disabled by default; enabled ONLY when both `PFEED_CLOUD_ASR_API_KEY` and
 * `PFEED_CLOUD_ASR_BASE_URL` are explicitly configured.
 */
export class CloudAsrProvider implements TranscriptProvider {
  public readonly name = "cloud-asr";
  public readonly sourceType: TranscriptSourceType = "cloud_asr";

  canHandle(ctx: TranscriptProviderContext): boolean {
    const apiKey = ctx.env.PFEED_CLOUD_ASR_API_KEY?.trim();
    const baseUrl = ctx.env.PFEED_CLOUD_ASR_BASE_URL?.trim();
    return (
      Boolean(apiKey && baseUrl) &&
      (Boolean(ctx.hasLocalMedia) || resolveSourceMediaUrl(ctx.mediaMeta) !== null)
    );
  }

  async transcribe(ctx: TranscriptProviderContext): Promise<TranscriptResult> {
    const apiKey = ctx.env.PFEED_CLOUD_ASR_API_KEY?.trim();
    const baseUrl = ctx.env.PFEED_CLOUD_ASR_BASE_URL?.trim();
    if (!apiKey || !baseUrl) {
      throw new Error("Cloud ASR is disabled (missing PFEED_CLOUD_ASR_API_KEY or PFEED_CLOUD_ASR_BASE_URL)");
    }

    const prepared = await ctx.prepareAudio();
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/audio/transcriptions`;
    const model = ctx.env.PFEED_CLOUD_ASR_MODEL?.trim() || DEFAULT_CLOUD_ASR_MODEL;

    const segments: TranscriptSegment[] = [];
    let detectedLang: string | undefined;

    for (const chunk of prepared.chunks) {
      if (ctx.signal?.aborted) {
        const abortErr = new Error("Cloud ASR aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const fileBuffer = await readFile(chunk.filePath);
      const form = new FormData();
      form.append(
        "file",
        new Blob([fileBuffer], { type: "audio/wav" }),
        `chunk_${chunk.index}.wav`,
      );
      form.append("model", model);
      form.append("response_format", "verbose_json");

      const res = await ctx.fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body: form,
        signal: ctx.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(
          `Cloud ASR HTTP ${res.status}: ${errBody.trim().slice(0, 200)}`,
        );
      }

      const payload = (await res.json()) as {
        text?: string;
        language?: string;
        segments?: Array<{ start?: number; end?: number; text?: string }>;
      };

      if (typeof payload.language === "string" && payload.language.trim() && !detectedLang) {
        detectedLang = payload.language.trim();
      }

      if (Array.isArray(payload.segments) && payload.segments.length > 0) {
        for (const seg of payload.segments) {
          const text = String(seg.text ?? "").trim();
          if (!text) continue;
          const relStart = typeof seg.start === "number" && Number.isFinite(seg.start) ? Math.max(0, seg.start) : 0;
          const relEnd =
            typeof seg.end === "number" && Number.isFinite(seg.end)
              ? Math.max(relStart, seg.end)
              : chunk.durationSec;
          segments.push({
            startSec: roundSec(Math.min(chunk.offsetEndSec, chunk.offsetStartSec + relStart)),
            endSec: roundSec(Math.min(chunk.offsetEndSec, chunk.offsetStartSec + relEnd)),
            text,
          });
        }
      } else if (typeof payload.text === "string" && payload.text.trim()) {
        segments.push({
          startSec: roundSec(chunk.offsetStartSec),
          endSec: roundSec(chunk.offsetEndSec),
          text: payload.text.trim(),
        });
      }
    }

    if (!segments.length) {
      throw new Error("Cloud ASR returned empty transcript");
    }

    return {
      sourceType: "cloud_asr",
      language:
        detectedLang ||
        inferTranscriptLanguage(segments, ctx.item.source_lang),
      durationSec: inferDurationFromSegments(segments, prepared.durationSec),
      segments: mergeTranscriptSegments(segments),
      providerName: this.name,
      engine: "openai-compatible",
      model,
      warnings: [],
    };
  }
}

export function createDefaultTranscriptProviders(): TranscriptProvider[] {
  return [
    new OfficialSubtitleProvider(),
    new LocalCrispAsrProvider(),
    new CloudAsrProvider(),
  ];
}

function guessMediaExtension(url: string, contentType?: string | null): string {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("mp4") || ct.includes("video/")) return ".mp4";
  if (ct.includes("mpeg") || ct.includes("mp3")) return ".mp3";
  if (ct.includes("m4a") || ct.includes("aac")) return ".m4a";
  if (ct.includes("wav")) return ".wav";
  if (ct.includes("ogg") || ct.includes("opus")) return ".ogg";
  try {
    const ext = extname(new URL(url).pathname).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  } catch {
    /* ignore */
  }
  return ".media";
}

async function downloadMediaToTemp(
  url: string,
  tempDir: string,
  fetchImpl: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetchImpl(url, { method: "GET", signal });
  if (!res.ok) {
    throw new Error(`Media download failed (${res.status}) for ${url}`);
  }
  const contentLength = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_MEDIA_DOWNLOAD_BYTES) {
    throw new Error(
      `Media file too large (${contentLength} bytes exceeds ${MAX_MEDIA_DOWNLOAD_BYTES} bytes)`,
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0) {
    throw new Error(`Downloaded media file is empty for ${url}`);
  }
  if (buf.byteLength > MAX_MEDIA_DOWNLOAD_BYTES) {
    throw new Error(
      `Downloaded media exceeded max size (${MAX_MEDIA_DOWNLOAD_BYTES} bytes)`,
    );
  }
  const ext = guessMediaExtension(url, res.headers.get("content-type"));
  const filePath = join(tempDir, `source${ext}`);
  await writeFile(filePath, buf, { mode: 0o600 });
  return filePath;
}

/**
 * Executes providers in strict priority order (L1 official -> L2 local crispasr -> L3 optional cloud ASR).
 */
export async function transcribeWithProviders(
  ctx: TranscriptProviderContext,
  providers: TranscriptProvider[] = createDefaultTranscriptProviders(),
): Promise<TranscriptResult> {
  const attempts: Array<{ provider: string; error: string }> = [];
  const accumulatedWarnings: string[] = [];

  for (const provider of providers) {
    if (ctx.signal?.aborted) {
      const abortErr = new Error("Transcription aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const eligible = await provider.canHandle(ctx);
    if (!eligible) continue;

    try {
      const result = await provider.transcribe(ctx);
      return {
        ...result,
        warnings: [...accumulatedWarnings, ...result.warnings],
      };
    } catch (error) {
      if (ctx.signal?.aborted || isAbortError(error)) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      attempts.push({ provider: provider.name, error: message });
      accumulatedWarnings.push(`${provider.name}: ${message}`);
    }
  }

  throw new MediaTranscriptionError(
    attempts.length
      ? `All transcript providers failed: ${attempts.map((a) => `${a.provider} (${a.error})`).join(" | ")}`
      : "No eligible transcript provider for item",
    attempts,
  );
}

/**
 * Persists a transcript and guide into SQLite `item_transcripts` (upsert by `item_id`).
 * Segments are stored in snake_case (`start_sec`, `end_sec`, `text`, `speaker?`) to align
 * 1:1 with `src/runner/sanitizer.ts` and Sync Server `PROTOCOL.md`.
 */
export function saveItemTranscript(
  db: FeedDB,
  input: {
    itemId: string;
    sourceType: TranscriptSourceType;
    language: string;
    durationSec: number;
    segments: TranscriptSegment[];
    guide: TranscriptGuide;
    updatedAt?: string;
  },
): ItemTranscript {
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const segmentsJson = JSON.stringify(serializeSegmentsForDb(input.segments));
  const guideJson = JSON.stringify(input.guide);
  const durationSec = roundSec(input.durationSec);

  db.sql
    .prepare(
      `INSERT INTO item_transcripts(item_id,source_type,language,duration_sec,segments_json,guide_json,updated_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(item_id) DO UPDATE SET
         source_type=excluded.source_type,
         language=excluded.language,
         duration_sec=excluded.duration_sec,
         segments_json=excluded.segments_json,
         guide_json=excluded.guide_json,
         updated_at=excluded.updated_at`,
    )
    .run(
      input.itemId,
      input.sourceType,
      input.language || "unknown",
      durationSec,
      segmentsJson,
      guideJson,
      updatedAt,
    );

  return db.one<ItemTranscript>(
    "SELECT * FROM item_transcripts WHERE item_id=?",
    input.itemId,
  )!;
}

export function readItemTranscript(
  db: FeedDB,
  itemId: string,
): ItemTranscript | null {
  return (
    db.one<ItemTranscript>(
      "SELECT * FROM item_transcripts WHERE item_id=?",
      itemId,
    ) ?? null
  );
}

/**
 * End-to-end unified media transcription & timestamped guide pipeline for a feed item.
 * Always wraps execution in `withTempMediaDir` so downloaded/normalized audio files are
 * deleted immediately on completion, error, timeout, or AbortSignal cancellation.
 */
export async function processMediaItem(
  item: Item,
  db: FeedDB,
  options: ProcessMediaItemOptions = {},
): Promise<ProcessMediaItemResult> {
  if (!options.force) {
    const existing = readItemTranscript(db, item.id);
    if (existing) {
      const segments = deserializeSegmentsFromDb(existing.segments_json);
      let guide: TranscriptGuide;
      try {
        guide = JSON.parse(existing.guide_json) as TranscriptGuide;
      } catch {
        guide = await generateTranscriptGuide(
          {
            segments,
            durationSec: existing.duration_sec,
            language: existing.language,
          },
          { title: item.title, channel: item.channel },
        );
      }
      return {
        record: existing,
        transcript: {
          sourceType: existing.source_type,
          language: existing.language,
          durationSec: existing.duration_sec,
          segments,
          providerName: "cached",
          warnings: [],
        },
        guide,
        reusedExisting: true,
      };
    }
  }

  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const exec = options.exec ?? defaultCommandExecutor;
  const mediaMeta = parseMediaMeta(item.media_meta_json);
  const providers = options.providers ?? createDefaultTranscriptProviders();

  return await withTempMediaDir(
    item.id,
    async (tempDir) => {
      let cachedAudio: PreparedAudio | undefined;
      let prepareInFlight: Promise<PreparedAudio> | undefined;

      const prepareAudio = async (): Promise<PreparedAudio> => {
        if (cachedAudio) return cachedAudio;
        if (prepareInFlight) return prepareInFlight;

        prepareInFlight = (async () => {
          const sourceFilePath = options.localMediaPath
            ? options.localMediaPath
            : await (() => {
                const url = resolveSourceMediaUrl(mediaMeta);
                if (!url) {
                  throw new Error("No downloadable audioUrl or videoUrl in media_meta");
                }
                return downloadMediaToTemp(url, tempDir, fetchImpl, options.signal);
              })();

          const normalizedWavPath = join(tempDir, "normalized.wav");
          await extractNormalizedWav(sourceFilePath, normalizedWavPath, {
            exec,
            env,
            signal: options.signal,
          });

          let durationSec =
            typeof mediaMeta.durationSeconds === "number" &&
            Number.isFinite(mediaMeta.durationSeconds) &&
            mediaMeta.durationSeconds > 0
              ? roundSec(mediaMeta.durationSeconds)
              : 0;
          try {
            const probed = await probeMediaFile(normalizedWavPath, {
              exec,
              env,
              signal: options.signal,
            });
            if (probed.durationSec > 0) {
              durationSec = probed.durationSec;
            }
          } catch (error) {
            if (options.signal?.aborted || isAbortError(error)) throw error;
            /* Continue with mediaMeta duration hint if ffprobe is unavailable */
          }

          let silences: Awaited<ReturnType<typeof detectSilences>> = [];
          try {
            silences = await detectSilences(normalizedWavPath, {
              exec,
              env,
              signal: options.signal,
              totalDurationSec: durationSec > 0 ? durationSec : undefined,
            });
          } catch (error) {
            if (options.signal?.aborted || isAbortError(error)) throw error;
            /* Proceed without silence hints if silencedetect fails */
          }

          const effectiveDuration =
            durationSec > 0
              ? durationSec
              : silences.length > 0
                ? silences[silences.length - 1].endSec
                : 30;
          const plans = planAudioChunks(
            effectiveDuration,
            silences,
            options.chunkOptions,
          );
          const chunks = await splitAudioIntoChunks(
            normalizedWavPath,
            join(tempDir, "chunks"),
            plans,
            { exec, env, signal: options.signal },
          );

          cachedAudio = {
            sourceFilePath,
            normalizedWavPath,
            durationSec: effectiveDuration,
            chunks,
          };
          return cachedAudio;
        })();

        return prepareInFlight;
      };

      const ctx: TranscriptProviderContext = {
        item,
        mediaMeta,
        tempDir,
        env,
        fetch: fetchImpl,
        exec,
        signal: options.signal,
        chunkOptions: options.chunkOptions,
        hasLocalMedia: Boolean(options.localMediaPath),
        prepareAudio,
      };

      const transcript = await transcribeWithProviders(ctx, providers);
      const guide = await generateTranscriptGuide(transcript, {
        llmCompleter: options.llmCompleter,
        title: item.title,
        channel: item.channel,
        signal: options.signal,
      });

      const record = saveItemTranscript(db, {
        itemId: item.id,
        sourceType: transcript.sourceType,
        language: transcript.language,
        durationSec: transcript.durationSec,
        segments: transcript.segments,
        guide,
      });

      return {
        record,
        transcript,
        guide,
        reusedExisting: false,
      };
    },
    {
      baseDir: options.mediaTempDir,
      signal: options.signal,
      onCreated: options.onTempDirCreated,
      onCleaned: options.onTempDirCleaned,
    },
  );
}
