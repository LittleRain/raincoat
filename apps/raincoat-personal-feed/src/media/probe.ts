import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export interface CommandExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface CommandExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  command: string;
  args: string[];
  /** Always false: shell execution is never permitted for media/ASR commands. */
  shell: false;
}

export type CommandExecutor = (
  command: string,
  args: string[],
  options?: CommandExecOptions,
) => Promise<CommandExecResult>;

export class MediaCommandError extends Error {
  public readonly command: string;
  public readonly args: string[];
  public readonly exitCode?: number;
  public readonly stderr?: string;
  public readonly timedOut?: boolean;
  public readonly aborted?: boolean;

  constructor(
    message: string,
    details: {
      command: string;
      args: string[];
      exitCode?: number;
      stderr?: string;
      timedOut?: boolean;
      aborted?: boolean;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = details.aborted ? "AbortError" : "MediaCommandError";
    this.command = details.command;
    this.args = details.args;
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
    this.timedOut = details.timedOut;
    this.aborted = details.aborted;
    if (details.cause !== undefined) {
      (this as { cause?: unknown }).cause = details.cause;
    }
  }
}

export interface ToolAvailability {
  available: boolean;
  bin: string;
  version?: string;
  source: "env" | "path" | "missing";
  error?: string;
}

export interface MediaToolchain {
  ffmpeg: ToolAvailability;
  ffprobe: ToolAvailability;
  crispasr: ToolAvailability;
}

export interface MediaProbeResult {
  durationSec: number;
  hasAudio: boolean;
  hasVideo: boolean;
  audioCodec?: string;
  videoCodec?: string;
  sampleRate?: number;
  channels?: number;
  formatName?: string;
}

export interface SilenceInterval {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface AudioChunkPlan {
  index: number;
  offsetStartSec: number;
  offsetEndSec: number;
  durationSec: number;
}

export interface AudioChunk extends AudioChunkPlan {
  filePath: string;
}

export interface SilenceDetectOptions {
  noiseDb?: number;
  minSilenceSec?: number;
  totalDurationSec?: number;
  ffmpegBin?: string;
  exec?: CommandExecutor;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface PlanChunksOptions {
  /** Minimum preferred chunk duration in seconds. Default: 15. */
  minChunkSec?: number;
  /** Target chunk duration in seconds when choosing silence cut points. Default: 25. */
  targetChunkSec?: number;
  /** Maximum chunk duration in seconds before forcing a split. Default: 30. */
  maxChunkSec?: number;
}

export interface SplitAudioOptions {
  ffmpegBin?: string;
  exec?: CommandExecutor;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Force creating a sliced file even when there is only one chunk covering the whole file. */
  forceSliceSingle?: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

function roundSec(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

/**
 * Safe subprocess executor with `shell: false`, process-group termination on timeout/abort,
 * and bounded output buffering.
 */
export const defaultCommandExecutor: CommandExecutor = async (
  command,
  args,
  options = {},
) => {
  if (options.signal?.aborted) {
    throw new MediaCommandError(`${command}: aborted before start`, {
      command,
      args,
      aborted: true,
    });
  }

  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  return await new Promise<CommandExecResult>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let outputOverflow = false;

    const killChild = () => {
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        /* Process already terminated */
      }
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeoutMs)
        : null;

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
    }

    const appendOutput = (chunk: Buffer, target: "stdout" | "stderr") => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maxOutputBytes) {
        outputOverflow = true;
        killChild();
        return;
      }
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };

    child.stdout?.on("data", (chunk: Buffer) => appendOutput(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => appendOutput(chunk, "stderr"));

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new MediaCommandError(`${command}: failed to spawn (${error.message})`, {
          command,
          args,
          cause: error,
        }),
      );
    });

    child.on("close", (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (aborted) {
        reject(
          new MediaCommandError(`${command}: cancelled by AbortSignal`, {
            command,
            args,
            stderr,
            aborted: true,
          }),
        );
        return;
      }
      if (timedOut) {
        reject(
          new MediaCommandError(`${command}: timed out after ${timeoutMs}ms`, {
            command,
            args,
            stderr,
            timedOut: true,
          }),
        );
        return;
      }
      if (outputOverflow) {
        reject(
          new MediaCommandError(
            `${command}: output exceeded ${maxOutputBytes} bytes`,
            { command, args, stderr },
          ),
        );
        return;
      }

      resolvePromise({
        exitCode: code ?? (exitSignal ? 1 : 0),
        stdout,
        stderr,
        signal: exitSignal,
        command,
        args: [...args],
        shell: false,
      });
    });
  });
};

export function resolveToolBinary(
  tool: "ffmpeg" | "ffprobe" | "crispasr",
  env: NodeJS.ProcessEnv = process.env,
): { bin: string; source: "env" | "path" } {
  const envKey =
    tool === "crispasr"
      ? "PFEED_CRISPASR_BIN"
      : tool === "ffmpeg"
        ? "PFEED_FFMPEG_BIN"
        : "PFEED_FFPROBE_BIN";
  const fromEnv = env[envKey]?.trim();
  if (fromEnv) {
    return { bin: fromEnv, source: "env" };
  }
  return { bin: tool, source: "path" };
}

function firstNonEmptyLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

function extractCrispAsrVersion(
  stdout: string,
  stderr: string,
): string | undefined {
  const combined = `${stdout}\n${stderr}`;
  const match = combined.match(/^\s*version\s*:\s*(\S+)/im);
  if (match?.[1]) return match[1].trim();
  return firstNonEmptyLine(stdout) ?? firstNonEmptyLine(stderr);
}

async function checkSingleTool(
  tool: "ffmpeg" | "ffprobe" | "crispasr",
  exec: CommandExecutor,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ToolAvailability> {
  const { bin, source } = resolveToolBinary(tool, env);
  const versionArgs = tool === "crispasr" ? ["--version"] : ["-version"];

  try {
    const res = await exec(bin, versionArgs, {
      env,
      signal,
      timeoutMs: 5_000,
    });
    if (res.exitCode === 0) {
      return {
        available: true,
        bin,
        source,
        version:
          tool === "crispasr"
            ? extractCrispAsrVersion(res.stdout, res.stderr)
            : (firstNonEmptyLine(res.stdout) ?? firstNonEmptyLine(res.stderr)),
      };
    }

    // Some crisp builds print usage on `-h` rather than supporting `--version`.
    if (tool === "crispasr") {
      const helpRes = await exec(bin, ["-h"], {
        env,
        signal,
        timeoutMs: 5_000,
      });
      if (helpRes.exitCode === 0 || /crisp|qwen3|whisper/i.test(helpRes.stdout + helpRes.stderr)) {
        return {
          available: true,
          bin,
          source,
          version: extractCrispAsrVersion(helpRes.stdout, helpRes.stderr),
        };
      }
    }

    return {
      available: false,
      bin,
      source: "missing",
      error: `exited with code ${res.exitCode}: ${(res.stderr || res.stdout).trim().slice(0, 200)}`,
    };
  } catch (error) {
    return {
      available: false,
      bin,
      source: "missing",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Probes local availability of `ffmpeg`, `ffprobe`, and `crispasr`
 * (honoring `PFEED_CRISPASR_BIN`, `PFEED_FFMPEG_BIN`, `PFEED_FFPROBE_BIN`, and `PATH`).
 */
export async function detectMediaTools(
  options: {
    exec?: CommandExecutor;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  } = {},
): Promise<MediaToolchain> {
  const exec = options.exec ?? defaultCommandExecutor;
  const env = options.env ?? process.env;
  const [ffmpeg, ffprobe, crispasr] = await Promise.all([
    checkSingleTool("ffmpeg", exec, env, options.signal),
    checkSingleTool("ffprobe", exec, env, options.signal),
    checkSingleTool("crispasr", exec, env, options.signal),
  ]);
  return { ffmpeg, ffprobe, crispasr };
}

/**
 * Probes audio/video stream metadata and duration via `ffprobe`.
 */
export async function probeMediaFile(
  inputPath: string,
  options: {
    ffprobeBin?: string;
    exec?: CommandExecutor;
    signal?: AbortSignal;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<MediaProbeResult> {
  const env = options.env ?? process.env;
  const bin = options.ffprobeBin ?? resolveToolBinary("ffprobe", env).bin;
  const exec = options.exec ?? defaultCommandExecutor;
  const args = [
    "-v",
    "error",
    "-show_entries",
    "format=duration,format_name",
    "-show_entries",
    "stream=codec_type,codec_name,sample_rate,channels",
    "-of",
    "json",
    inputPath,
  ];

  const res = await exec(bin, args, {
    env,
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 30_000,
  });
  if (res.exitCode !== 0) {
    throw new MediaCommandError(
      `ffprobe failed with exit code ${res.exitCode}: ${res.stderr.trim().slice(0, 300)}`,
      { command: bin, args, exitCode: res.exitCode, stderr: res.stderr },
    );
  }

  let parsed: {
    format?: { duration?: string | number; format_name?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      sample_rate?: string | number;
      channels?: number;
    }>;
  };
  try {
    parsed = JSON.parse(res.stdout || "{}") as typeof parsed;
  } catch (error) {
    throw new MediaCommandError("ffprobe returned invalid JSON", {
      command: bin,
      args,
      stderr: res.stderr,
      cause: error,
    });
  }

  const rawDuration = Number(parsed.format?.duration ?? 0);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0
    ? roundSec(rawDuration)
    : 0;
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const audioStream = streams.find((s) => s.codec_type === "audio");
  const videoStream = streams.find((s) => s.codec_type === "video");
  const sampleRate = Number(audioStream?.sample_rate);

  return {
    durationSec,
    hasAudio: Boolean(audioStream),
    hasVideo: Boolean(videoStream),
    ...(audioStream?.codec_name ? { audioCodec: audioStream.codec_name } : {}),
    ...(videoStream?.codec_name ? { videoCodec: videoStream.codec_name } : {}),
    ...(Number.isFinite(sampleRate) && sampleRate > 0 ? { sampleRate } : {}),
    ...(typeof audioStream?.channels === "number" && audioStream.channels > 0
      ? { channels: audioStream.channels }
      : {}),
    ...(parsed.format?.format_name
      ? { formatName: parsed.format.format_name }
      : {}),
  };
}

/**
 * Extracts and normalizes any video/audio file into 16kHz mono 16-bit PCM WAV for ASR:
 * `ffmpeg -hide_banner -y -i <input> -vn -ac 1 -ar 16000 -c:a pcm_s16le <output>`
 */
export async function extractNormalizedWav(
  inputPath: string,
  outputWavPath: string,
  options: {
    ffmpegBin?: string;
    exec?: CommandExecutor;
    signal?: AbortSignal;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const bin = options.ffmpegBin ?? resolveToolBinary("ffmpeg", env).bin;
  const exec = options.exec ?? defaultCommandExecutor;
  const args = [
    "-hide_banner",
    "-y",
    "-i",
    inputPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "pcm_s16le",
    outputWavPath,
  ];

  const res = await exec(bin, args, {
    env,
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 5 * 60 * 1000,
  });
  if (res.exitCode !== 0) {
    throw new MediaCommandError(
      `ffmpeg audio extraction failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 300)}`,
      { command: bin, args, exitCode: res.exitCode, stderr: res.stderr },
    );
  }
  return outputWavPath;
}

/**
 * Parses `ffmpeg -af silencedetect` stderr log lines into ordered silence intervals.
 */
export function parseSilenceDetectOutput(
  stderr: string,
  totalDurationSec?: number,
): SilenceInterval[] {
  if (!stderr) return [];
  const intervals: SilenceInterval[] = [];
  let pendingStart: number | null = null;

  const lines = stderr.split(/\r?\n/);
  for (const line of lines) {
    const startMatch = line.match(/silence_start:\s*([0-9]+(?:\.[0-9]+)?)/);
    if (startMatch) {
      const start = Number(startMatch[1]);
      if (Number.isFinite(start) && start >= 0) {
        pendingStart = roundSec(start);
      }
      continue;
    }

    const endMatch = line.match(
      /silence_end:\s*([0-9]+(?:\.[0-9]+)?)(?:\s*\|\s*silence_duration:\s*([0-9]+(?:\.[0-9]+)?))?/,
    );
    if (endMatch) {
      const end = Number(endMatch[1]);
      const parsedDuration = endMatch[2] ? Number(endMatch[2]) : NaN;
      if (Number.isFinite(end) && end >= 0) {
        const start =
          pendingStart !== null
            ? pendingStart
            : Number.isFinite(parsedDuration)
              ? Math.max(0, end - parsedDuration)
              : end;
        const duration = Number.isFinite(parsedDuration)
          ? parsedDuration
          : Math.max(0, end - start);
        intervals.push({
          startSec: roundSec(start),
          endSec: roundSec(Math.max(start, end)),
          durationSec: roundSec(duration),
        });
        pendingStart = null;
      }
    }
  }

  if (
    pendingStart !== null &&
    typeof totalDurationSec === "number" &&
    Number.isFinite(totalDurationSec) &&
    totalDurationSec > pendingStart
  ) {
    intervals.push({
      startSec: roundSec(pendingStart),
      endSec: roundSec(totalDurationSec),
      durationSec: roundSec(totalDurationSec - pendingStart),
    });
  }

  return intervals.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
}

/**
 * Runs `ffmpeg silencedetect` on a normalized WAV file and parses detected silence intervals.
 */
export async function detectSilences(
  wavPath: string,
  options: SilenceDetectOptions = {},
): Promise<SilenceInterval[]> {
  const env = options.env ?? process.env;
  const bin = options.ffmpegBin ?? resolveToolBinary("ffmpeg", env).bin;
  const exec = options.exec ?? defaultCommandExecutor;
  const noiseDb = options.noiseDb ?? -35;
  const minSilenceSec = options.minSilenceSec ?? 0.45;
  const args = [
    "-hide_banner",
    "-i",
    wavPath,
    "-af",
    `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
    "-f",
    "null",
    "-",
  ];

  const res = await exec(bin, args, {
    env,
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 3 * 60 * 1000,
  });
  if (res.exitCode !== 0) {
    throw new MediaCommandError(
      `ffmpeg silencedetect failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 300)}`,
      { command: bin, args, exitCode: res.exitCode, stderr: res.stderr },
    );
  }
  return parseSilenceDetectOutput(res.stderr, options.totalDurationSec);
}

/**
 * Plans monotonic, non-overlapping `[offsetStartSec, offsetEndSec]` chunks covering `[0, totalDurationSec]`
 * by preferring silence midpoints inside `[minChunkSec, maxChunkSec]` closest to `targetChunkSec`.
 */
export function planAudioChunks(
  totalDurationSec: number,
  silences: SilenceInterval[] = [],
  options: PlanChunksOptions = {},
): AudioChunkPlan[] {
  const total = roundSec(totalDurationSec);
  if (total <= 0) {
    return [];
  }

  const minChunkSec = Math.max(1, options.minChunkSec ?? 15);
  const maxChunkSec = Math.max(minChunkSec + 1, options.maxChunkSec ?? 30);
  const targetChunkSec = Math.min(
    maxChunkSec,
    Math.max(minChunkSec, options.targetChunkSec ?? 25),
  );

  if (total <= maxChunkSec) {
    return [
      {
        index: 0,
        offsetStartSec: 0,
        offsetEndSec: total,
        durationSec: total,
      },
    ];
  }

  const sortedSilences = [...silences]
    .filter((s) => s.endSec > s.startSec && s.startSec >= 0)
    .sort((a, b) => a.startSec - b.startSec);

  const plans: AudioChunkPlan[] = [];
  let cursor = 0;

  while (cursor < total - 0.05) {
    const remaining = total - cursor;
    if (remaining <= maxChunkSec) {
      plans.push({
        index: plans.length,
        offsetStartSec: roundSec(cursor),
        offsetEndSec: total,
        durationSec: roundSec(total - cursor),
      });
      break;
    }

    const windowMin = cursor + minChunkSec;
    const windowTarget = cursor + targetChunkSec;
    const windowMax = Math.min(total, cursor + maxChunkSec);

    // Search for silence midpoints in the preferred [minChunkSec, maxChunkSec] window.
    const findBestCut = (low: number, high: number): number | null => {
      let bestMid: number | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const s of sortedSilences) {
        const mid = (s.startSec + s.endSec) / 2;
        if (mid < low || mid > high) continue;
        // Favor proximity to target while slightly rewarding longer pauses.
        const score = Math.abs(mid - windowTarget) - Math.min(2, s.durationSec) * 0.5;
        if (score < bestScore) {
          bestScore = score;
          bestMid = mid;
        }
      }
      return bestMid;
    };

    let cut =
      findBestCut(windowMin, windowMax) ??
      findBestCut(cursor + minChunkSec * 0.5, windowMax) ??
      windowMax;

    // Avoid leaving a tiny trailing sliver (< 3s) when we can merge cleanly without exploding chunk size.
    if (total - cut < 3 && total - cursor <= maxChunkSec + 3) {
      cut = total;
    }

    cut = roundSec(Math.min(total, Math.max(cursor + 1, cut)));
    plans.push({
      index: plans.length,
      offsetStartSec: roundSec(cursor),
      offsetEndSec: cut,
      durationSec: roundSec(cut - cursor),
    });
    cursor = cut;
  }

  return plans;
}

/**
 * Splits a normalized 16kHz mono WAV into planned chunks under `chunksDir`.
 * When there is only a single full-length chunk, reuses `wavPath` directly unless `forceSliceSingle` is set.
 */
export async function splitAudioIntoChunks(
  wavPath: string,
  chunksDir: string,
  plans: AudioChunkPlan[],
  options: SplitAudioOptions = {},
): Promise<AudioChunk[]> {
  if (!plans.length) return [];

  if (
    plans.length === 1 &&
    !options.forceSliceSingle &&
    plans[0].offsetStartSec === 0
  ) {
    return [{ ...plans[0], filePath: wavPath }];
  }

  const env = options.env ?? process.env;
  const bin = options.ffmpegBin ?? resolveToolBinary("ffmpeg", env).bin;
  const exec = options.exec ?? defaultCommandExecutor;
  await mkdir(chunksDir, { recursive: true, mode: 0o700 });

  const chunks: AudioChunk[] = [];
  for (const plan of plans) {
    const filePath = join(
      chunksDir,
      `chunk_${String(plan.index).padStart(4, "0")}.wav`,
    );
    const args = [
      "-hide_banner",
      "-y",
      "-ss",
      String(plan.offsetStartSec),
      "-t",
      String(plan.durationSec),
      "-i",
      wavPath,
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      filePath,
    ];
    const res = await exec(bin, args, {
      env,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 2 * 60 * 1000,
    });
    if (res.exitCode !== 0) {
      throw new MediaCommandError(
        `ffmpeg chunk split failed for chunk ${plan.index} (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 300)}`,
        { command: bin, args, exitCode: res.exitCode, stderr: res.stderr },
      );
    }
    chunks.push({ ...plan, filePath });
  }

  return chunks;
}
