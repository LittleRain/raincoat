export interface TranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
}

export type SubtitleFormat = "vtt" | "srt" | "podcast_json";

export interface MergeSegmentsOptions {
  /** Maximum silence gap between adjacent segments to allow merging (seconds). Default: 1.2. */
  maxGapSec?: number;
  /** Maximum duration of a merged segment (seconds). Default: 25. */
  maxDurationSec?: number;
  /** Maximum character length of a merged segment. Default: 180. */
  maxChars?: number;
  /** Minimum character threshold below which segments are considered short fragments. Default: 35. */
  minSegmentChars?: number;
}

export interface ParseSubtitleOptions {
  format?: SubtitleFormat;
  contentType?: string;
  url?: string;
  merge?: boolean | MergeSegmentsOptions;
}

export interface ParsedSubtitleResult {
  format: SubtitleFormat;
  segments: TranscriptSegment[];
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  middot: "·",
};

const TERMINAL_PUNCTUATION_RE = /[。！？.!?…]["”’')）\]]*$/;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

function roundSec(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

/**
 * Decodes standard named, decimal (`&#39;`), and hexadecimal (`&#x27;`) HTML entities.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g,
    (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const cp = Number.parseInt(entity.slice(2), 16);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      if (entity.startsWith("#")) {
        const cp = Number.parseInt(entity.slice(1), 10);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      const lower = entity.toLowerCase();
      return NAMED_HTML_ENTITIES[lower] ?? match;
    },
  );
}

/**
 * Strips WebVTT / SRT / ASS formatting tags, extracts `<v Speaker>` voice labels when present,
 * decodes HTML entities, and collapses whitespace.
 */
export function cleanSubtitleText(raw: string): {
  text: string;
  speaker?: string;
} {
  if (!raw) return { text: "" };
  let working = raw.replace(/\uFEFF/g, "");
  let speaker: string | undefined;

  const voiceMatch = working.match(/<v(?:\.[^>\s]+)*\s+([^>]+)>/i);
  if (voiceMatch?.[1]) {
    const cleanedSpeaker = decodeHtmlEntities(voiceMatch[1]).trim();
    if (cleanedSpeaker) speaker = cleanedSpeaker;
  }

  // Convert explicit line-break tags to spaces, and strip inline ASS/VTT/HTML tags cleanly.
  working = working
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<[^>]+>/g, "");

  working = decodeHtmlEntities(working)
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading "Speaker: " prefix only when already extracted via <v ...> and duplicated.
  if (speaker && working.startsWith(`${speaker}:`)) {
    working = working.slice(speaker.length + 1).trim();
  }

  return speaker ? { text: working, speaker } : { text: working };
}

/**
 * Parses VTT/SRT/numeric timestamps into seconds:
 * - `01:02:03.456`, `01:02:03,456`, `02:03.456`, `02:03`, `123.45`
 */
export function parseTimestamp(raw: string): number | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? roundSec(n) : null;
  }

  const normalized = trimmed.replace(",", ".");
  const parts = normalized.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;

  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;

  if (nums.length === 3) {
    return roundSec(nums[0] * 3600 + nums[1] * 60 + nums[2]);
  }
  return roundSec(nums[0] * 60 + nums[1]);
}

function joinSegmentText(left: string, right: string): string {
  const a = left.trim();
  const b = right.trim();
  if (!a) return b;
  if (!b) return a;
  const lastChar = a[a.length - 1] ?? "";
  const firstChar = b[0] ?? "";
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    return `${a}${b}`;
  }
  return `${a} ${b}`;
}

/**
 * Merges short fragmented subtitle cues into readable sentence-like segments
 * while preserving speaker boundaries and deduplicating rolling-caption overlaps.
 */
export function mergeTranscriptSegments(
  segments: TranscriptSegment[],
  options: MergeSegmentsOptions = {},
): TranscriptSegment[] {
  if (!segments.length) return [];

  const maxGapSec = options.maxGapSec ?? 1.2;
  const maxDurationSec = options.maxDurationSec ?? 25;
  const maxChars = options.maxChars ?? 180;
  const minSegmentChars = options.minSegmentChars ?? 35;

  const normalized: TranscriptSegment[] = segments
    .filter((s) => Boolean(s) && typeof s.text === "string" && s.text.trim().length > 0)
    .map((s) => {
      const startSec = roundSec(s.startSec);
      const endSec = roundSec(Math.max(startSec, s.endSec));
      return {
        startSec,
        endSec,
        text: s.text.trim(),
        ...(s.speaker?.trim() ? { speaker: s.speaker.trim() } : {}),
      };
    })
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  if (!normalized.length) return [];

  const merged: TranscriptSegment[] = [{ ...normalized[0] }];

  for (let i = 1; i < normalized.length; i++) {
    const next = normalized[i];
    const current = merged[merged.length - 1];
    const sameSpeaker = (current.speaker ?? "") === (next.speaker ?? "");
    const gap = next.startSec - current.endSec;

    // Deduplicate identical consecutive captions (common in live auto-captions).
    if (sameSpeaker && gap <= maxGapSec && next.text === current.text) {
      current.endSec = Math.max(current.endSec, next.endSec);
      continue;
    }

    // Handle rolling captions where `next.text` starts with `current.text`.
    if (
      sameSpeaker &&
      gap <= maxGapSec &&
      current.text.length >= 4 &&
      next.text.startsWith(current.text) &&
      next.text.length <= maxChars
    ) {
      current.text = next.text;
      current.endSec = Math.max(current.endSec, next.endSec);
      continue;
    }

    const combinedText = joinSegmentText(current.text, next.text);
    const combinedDuration = Math.max(current.endSec, next.endSec) - current.startSec;
    const currentEndsSentence = TERMINAL_PUNCTUATION_RE.test(current.text);
    const cjkCount = (current.text.match(/[\u3400-\u9fff]/g) ?? []).length;
    const effectiveMinChars =
      cjkCount >= Math.max(4, current.text.length * 0.4)
        ? Math.min(minSegmentChars, 14)
        : minSegmentChars;
    const currentIsShort = current.text.length < effectiveMinChars;

    const shouldMerge =
      sameSpeaker &&
      gap <= maxGapSec &&
      combinedDuration <= maxDurationSec &&
      combinedText.length <= maxChars &&
      (!currentEndsSentence || currentIsShort);

    if (shouldMerge) {
      current.text = combinedText;
      current.endSec = Math.max(current.endSec, next.endSec);
    } else {
      merged.push({ ...next });
    }
  }

  return merged;
}

function parseCueBlocks(
  content: string,
  mode: "vtt" | "srt",
): TranscriptSegment[] {
  const normalized = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const segments: TranscriptSegment[] = [];

  for (const rawBlock of blocks) {
    const lines = rawBlock
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (!lines.length) continue;

    if (mode === "vtt") {
      const first = lines[0].trim();
      if (
        /^WEBVTT(?:\s|$)/i.test(first) ||
        /^NOTE(?:\s|$)/i.test(first) ||
        /^STYLE(?:\s|$)/i.test(first) ||
        /^REGION(?:\s|$)/i.test(first)
      ) {
        continue;
      }
    }

    const timingIdx = lines.findIndex((line) => line.includes("-->"));
    if (timingIdx === -1) continue;

    const timingLine = lines[timingIdx].trim();
    const match = timingLine.match(
      /^(\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?/,
    );
    if (!match) continue;

    const [rawStart, rawEnd] = match[0].split("-->").map((part) => part.trim());
    const startSec = parseTimestamp(rawStart);
    const endSec = parseTimestamp(rawEnd);
    if (startSec === null || endSec === null) continue;

    const cueBody = lines.slice(timingIdx + 1).join(" ");
    const cleaned = cleanSubtitleText(cueBody);
    if (!cleaned.text) continue;

    segments.push({
      startSec,
      endSec: Math.max(startSec, endSec),
      text: cleaned.text,
      ...(cleaned.speaker ? { speaker: cleaned.speaker } : {}),
    });
  }

  return segments;
}

/**
 * Parses WebVTT subtitles into normalized `TranscriptSegment[]`.
 */
export function parseVtt(
  input: string,
  options: { merge?: boolean | MergeSegmentsOptions } = {},
): TranscriptSegment[] {
  const rawSegments = parseCueBlocks(input, "vtt");
  if (options.merge === false) return rawSegments;
  return mergeTranscriptSegments(
    rawSegments,
    typeof options.merge === "object" ? options.merge : undefined,
  );
}

/**
 * Parses SubRip (`.srt`) subtitles into normalized `TranscriptSegment[]`.
 */
export function parseSrt(
  input: string,
  options: { merge?: boolean | MergeSegmentsOptions } = {},
): TranscriptSegment[] {
  const rawSegments = parseCueBlocks(input, "srt");
  if (options.merge === false) return rawSegments;
  return mergeTranscriptSegments(
    rawSegments,
    typeof options.merge === "object" ? options.merge : undefined,
  );
}

function readNumericSec(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return roundSec(value);
  }
  if (typeof value === "string") {
    return parseTimestamp(value);
  }
  return null;
}

/**
 * Parses Podcasting 2.0 Transcript JSON (`{ version, segments: [{ startTime, endTime, body, speaker }] }`)
 * as well as common JSON transcript arrays/objects (`start_sec`/`startSec`/`start`, `text`/`body`).
 */
export function parsePodcastJsonTranscript(
  input: string | Record<string, unknown> | unknown[],
  options: { merge?: boolean | MergeSegmentsOptions } = {},
): TranscriptSegment[] {
  let parsed: unknown;
  if (typeof input === "string") {
    const cleaned = input.replace(/^\uFEFF/, "").trim();
    if (!cleaned) return [];
    parsed = JSON.parse(cleaned) as unknown;
  } else {
    parsed = input;
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? Array.isArray((parsed as Record<string, unknown>).segments)
        ? ((parsed as Record<string, unknown>).segments as unknown[])
        : Array.isArray((parsed as Record<string, unknown>).cues)
          ? ((parsed as Record<string, unknown>).cues as unknown[])
          : Array.isArray((parsed as Record<string, unknown>).items)
            ? ((parsed as Record<string, unknown>).items as unknown[])
            : []
      : [];

  const preliminary: Array<{
    startSec: number;
    endSec: number | null;
    text: string;
    speaker?: string;
  }> = [];

  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const startSec =
      readNumericSec(row.startTime) ??
      readNumericSec(row.startSec) ??
      readNumericSec(row.start_sec) ??
      readNumericSec(row.start) ??
      readNumericSec(row.time);
    if (startSec === null) continue;

    let endSec =
      readNumericSec(row.endTime) ??
      readNumericSec(row.endSec) ??
      readNumericSec(row.end_sec) ??
      readNumericSec(row.end);
    if (endSec === null) {
      const duration = readNumericSec(row.duration);
      if (duration !== null) endSec = roundSec(startSec + duration);
    }

    const rawText =
      typeof row.body === "string"
        ? row.body
        : typeof row.text === "string"
          ? row.text
          : typeof row.content === "string"
            ? row.content
            : "";
    const cleaned = cleanSubtitleText(rawText);
    if (!cleaned.text) continue;

    const rawSpeaker =
      typeof row.speaker === "string"
        ? decodeHtmlEntities(row.speaker).trim()
        : cleaned.speaker;

    preliminary.push({
      startSec,
      endSec,
      text: cleaned.text,
      ...(rawSpeaker ? { speaker: rawSpeaker } : {}),
    });
  }

  const rawSegments: TranscriptSegment[] = preliminary.map((seg, idx) => {
    const nextStart = preliminary[idx + 1]?.startSec;
    const resolvedEnd =
      seg.endSec !== null
        ? Math.max(seg.startSec, seg.endSec)
        : nextStart !== undefined && nextStart >= seg.startSec
          ? nextStart
          : roundSec(seg.startSec + 2);
    return {
      startSec: seg.startSec,
      endSec: roundSec(resolvedEnd),
      text: seg.text,
      ...(seg.speaker ? { speaker: seg.speaker } : {}),
    };
  });

  if (options.merge === false) return rawSegments;
  return mergeTranscriptSegments(
    rawSegments,
    typeof options.merge === "object" ? options.merge : undefined,
  );
}

/**
 * Auto-detects WebVTT, SRT, or Podcasting 2.0 JSON from MIME type, URL extension, or content signature.
 */
export function detectSubtitleFormat(
  content: string,
  contentType?: string,
  url?: string,
): SubtitleFormat | null {
  const trimmed = content.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return null;

  if (/^WEBVTT(?:\s|$)/i.test(trimmed)) return "vtt";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "podcast_json";

  const mime = (contentType ?? "").toLowerCase();
  if (mime.includes("json")) return "podcast_json";
  if (mime.includes("vtt")) return "vtt";
  if (mime.includes("subrip") || mime.includes("srt")) return "srt";

  const path = (() => {
    if (!url) return "";
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  })();
  if (path.endsWith(".json")) return "podcast_json";
  if (path.endsWith(".vtt")) return "vtt";
  if (path.endsWith(".srt")) return "srt";

  if (/\d{1,2}:\d{2}:\d{2},\d{1,3}\s*-->/.test(trimmed)) return "srt";
  if (/\d{1,2}:\d{2}(?::\d{2})?\.\d{1,3}\s*-->/.test(trimmed)) return "vtt";

  return null;
}

/**
 * Unified L1 official subtitle parser supporting WebVTT, SRT, and Podcasting 2.0 Transcript JSON.
 */
export function parseSubtitle(
  content: string,
  options: ParseSubtitleOptions = {},
): ParsedSubtitleResult {
  const format =
    options.format ??
    detectSubtitleFormat(content, options.contentType, options.url);
  if (!format) {
    throw new Error("Unsupported or unrecognized subtitle format");
  }

  let segments: TranscriptSegment[];
  if (format === "vtt") {
    segments = parseVtt(content, { merge: options.merge });
  } else if (format === "srt") {
    segments = parseSrt(content, { merge: options.merge });
  } else {
    segments = parsePodcastJsonTranscript(content, { merge: options.merge });
  }

  return { format, segments };
}
