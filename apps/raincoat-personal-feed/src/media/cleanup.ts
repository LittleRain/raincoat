import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

/**
 * Shared media temp root directory, aligned with W1C RunnerDaemon orphan cleanup
 * (`os.tmpdir()/pfeed-media/*`).
 */
export const MEDIA_TEMP_BASE_DIR = join(tmpdir(), "pfeed-media");

export interface TempMediaDirOptions {
  /** Override root directory (primarily for isolated tests). Defaults to `os.tmpdir()/pfeed-media`. */
  baseDir?: string;
  /** Optional cancellation signal; aborts execution and guarantees temp directory cleanup. */
  signal?: AbortSignal;
  /** Optional lifecycle hook fired immediately after the private temp dir is created. */
  onCreated?: (dir: string) => void;
  /** Optional lifecycle hook fired after cleanup finishes. */
  onCleaned?: (dir: string) => void;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === "AbortError" || reason.name === "TimeoutError") {
      return reason;
    }
    const err = new Error(reason.message);
    err.name = "AbortError";
    return err;
  }
  const err = new Error(
    typeof reason === "string" && reason.trim()
      ? reason.trim()
      : "Media operation aborted",
  );
  err.name = "AbortError";
  return err;
}

/**
 * Normalizes an arbitrary task / item identifier into a safe single path segment
 * that cannot traverse outside `os.tmpdir()/pfeed-media/`.
 */
export function sanitizeTaskId(taskId: string): string {
  const cleaned = String(taskId ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
  return cleaned || "task";
}

/**
 * Creates a private `0700` temporary working directory under `os.tmpdir()/pfeed-media/<safeTaskId>-<nonce>/`
 * and guarantees recursive removal on success, exception, timeout, or AbortSignal cancellation.
 */
export async function withTempMediaDir<T>(
  taskId: string,
  fn: (dir: string) => Promise<T>,
  options: TempMediaDirOptions = {},
): Promise<T> {
  const { signal } = options;
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const baseDir = resolve(options.baseDir ?? MEDIA_TEMP_BASE_DIR);
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  try {
    await chmod(baseDir, 0o700);
  } catch {
    /* Best-effort on platforms/filesystems without POSIX chmod support */
  }

  const safePrefix = sanitizeTaskId(taskId);
  const nonce = randomBytes(4).toString("hex");
  const dir = resolve(join(baseDir, `${safePrefix}-${nonce}`));
  const expectedPrefix = baseDir.endsWith(sep) ? baseDir : `${baseDir}${sep}`;
  if (!dir.startsWith(expectedPrefix)) {
    throw new Error(`Refusing to create temp media directory outside ${baseDir}`);
  }

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  options.onCreated?.(dir);

  let removeStarted = false;
  const removeDir = async () => {
    await rm(dir, { recursive: true, force: true });
  };

  let onAbort: (() => void) | undefined;
  let fnPromise: Promise<T> | undefined;
  try {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    fnPromise = Promise.resolve().then(() => fn(dir));
    if (!signal) {
      return await fnPromise;
    }

    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => reject(createAbortError(signal.reason));
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    return await Promise.race([fnPromise, abortPromise]);
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    removeStarted = true;
    await removeDir();
    // If fn was raced out by an AbortSignal and settles later, sweep again to ensure no stray files remain.
    if (fnPromise) {
      void fnPromise
        .catch(() => undefined)
        .finally(() => {
          if (removeStarted) {
            return removeDir().catch(() => undefined);
          }
          return undefined;
        });
    }
    options.onCleaned?.(dir);
  }
}
