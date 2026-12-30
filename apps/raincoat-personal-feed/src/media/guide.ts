import { parseTimestamp, type TranscriptSegment } from "./subtitle.js";

export interface GuideTimelineEntry {
  timeSec: number;
  title: string;
  summary: string;
}

export interface GuideListenFirstEntry {
  startSec: number;
  endSec: number;
  reason: string;
}

export interface TranscriptGuide {
  oneLiner: string;
  timeline: GuideTimelineEntry[];
  keyTakeaways: string[];
  listenFirst: GuideListenFirstEntry[];
}

export type GuideLlmCompleter = (
  prompt: { system: string; user: string },
  options?: { signal?: AbortSignal },
) => Promise<string>;

export interface GuideTranscriptInput {
  segments: TranscriptSegment[];
  durationSec?: number;
  language?: string;
}

export interface GenerateGuideOptions {
  llmCompleter?: GuideLlmCompleter;
  title?: string;
  channel?: string;
  signal?: AbortSignal;
  maxTimelineItems?: number;
  maxTakeaways?: number;
  maxListenFirst?: number;
}

const GREETING_NOISE_RE =
  /^(?:大家好|哈喽|嗨|欢迎来到|欢迎收听|各位好|hello\s+everyone|welcome\s+(?:back\s+)?to|hey\s+guys)/i;
const INSIGHT_SIGNAL_RE =
  /核心|关键|本质|原则|方法|步骤|结论|建议|经验|架构|策略|因为|所以|首先|其次|最后|第一|第二|注意|陷阱|误区|contrast|framework|principle|takeaway|because|therefore|first|second|finally|strategy|lesson|\d+(?:\.\d+)?[%％倍万亿]/gi;

function roundSec(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

export function formatGuideTimestamp(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

function normalizeTimeValue(value: unknown, maxDurationSec?: number): number | null {
  let parsed: number | null = null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    parsed = roundSec(value);
  } else if (typeof value === "string") {
    parsed = parseTimestamp(value);
  }
  if (parsed === null) return null;
  if (
    typeof maxDurationSec === "number" &&
    Number.isFinite(maxDurationSec) &&
    maxDurationSec > 0
  ) {
    return roundSec(Math.min(parsed, maxDurationSec));
  }
  return parsed;
}

function cleanShortText(text: string, maxLen: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Extracts a balanced JSON object from raw LLM output, tolerating markdown code fences
 * and leading/trailing explanatory prose.
 */
export function extractJsonObject(raw: string): unknown {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text) return null;

  // Prefer fenced JSON block if present.
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    text = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    /* Fall through to balanced-brace scanner */
  }

  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          const candidate = text.slice(start, i + 1);
          try {
            return JSON.parse(candidate) as unknown;
          } catch {
            start = -1;
          }
        }
      }
    }
  }

  return null;
}

/**
 * Strictly validates and normalizes a parsed guide object against the TranscriptGuide contract.
 * Returns `null` when required fields are missing or malformed so callers can safely fall back.
 */
export function validateTranscriptGuide(
  raw: unknown,
  durationSec?: number,
): TranscriptGuide | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const oneLinerRaw =
    typeof obj.oneLiner === "string"
      ? obj.oneLiner.trim()
      : typeof obj.one_liner === "string"
        ? obj.one_liner.trim()
        : "";
  if (!oneLinerRaw) return null;

  const rawTimeline = Array.isArray(obj.timeline) ? obj.timeline : null;
  if (!rawTimeline || rawTimeline.length === 0) return null;

  const timeline: GuideTimelineEntry[] = [];
  for (const item of rawTimeline) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const timeSec = normalizeTimeValue(
      row.timeSec ?? row.time_sec ?? row.timestamp,
      durationSec,
    );
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const summary = typeof row.summary === "string" ? row.summary.trim() : "";
    if (timeSec === null || !title || !summary) return null;
    timeline.push({
      timeSec,
      title: cleanShortText(title, 60),
      summary: cleanShortText(summary, 220),
    });
  }
  timeline.sort((a, b) => a.timeSec - b.timeSec);

  const rawTakeaways = Array.isArray(obj.keyTakeaways)
    ? obj.keyTakeaways
    : Array.isArray(obj.key_takeaways)
      ? obj.key_takeaways
      : null;
  if (!rawTakeaways || rawTakeaways.length === 0) return null;

  const keyTakeaways: string[] = [];
  const seenTakeaways = new Set<string>();
  for (const entry of rawTakeaways) {
    if (typeof entry !== "string") return null;
    const cleaned = cleanShortText(entry, 220);
    if (!cleaned) continue;
    if (!seenTakeaways.has(cleaned)) {
      seenTakeaways.add(cleaned);
      keyTakeaways.push(cleaned);
    }
  }
  if (!keyTakeaways.length) return null;

  const rawListenFirst = Array.isArray(obj.listenFirst)
    ? obj.listenFirst
    : Array.isArray(obj.listen_first)
      ? obj.listen_first
      : [];

  const listenFirst: GuideListenFirstEntry[] = [];
  for (const entry of rawListenFirst) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;
    const startSec = normalizeTimeValue(
      row.startSec ?? row.start_sec ?? row.start,
      durationSec,
    );
    const endSec = normalizeTimeValue(
      row.endSec ?? row.end_sec ?? row.end,
      durationSec,
    );
    const reason = typeof row.reason === "string" ? row.reason.trim() : "";
    if (startSec === null || endSec === null || endSec < startSec || !reason) {
      return null;
    }
    listenFirst.push({
      startSec,
      endSec,
      reason: cleanShortText(reason, 180),
    });
  }

  return {
    oneLiner: cleanShortText(oneLinerRaw, 220),
    timeline,
    keyTakeaways,
    listenFirst,
  };
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
}

function scoreSentence(sentence: string): number {
  const clean = sentence.trim();
  if (!clean) return -100;
  let score = Math.min(35, clean.length * 0.4);
  if (clean.length > 160) score -= 8;
  if (GREETING_NOISE_RE.test(clean)) score -= 25;
  const signalHits = (clean.match(INSIGHT_SIGNAL_RE) ?? []).length;
  score += signalHits * 12;
  if (/[：:“”「」]/.test(clean)) score += 6;
  return score;
}

function deriveBucketTitle(text: string, bucketIndex: number): string {
  const clauses = text
    .split(/[。！？.!?；;，,\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
  const candidate =
    clauses.find((c) => !GREETING_NOISE_RE.test(c)) ?? clauses[0] ?? text.trim();
  if (!candidate) return `片段 ${bucketIndex + 1}`;
  return cleanShortText(candidate, 28);
}

function inferDurationSec(transcript: GuideTranscriptInput): number {
  if (
    typeof transcript.durationSec === "number" &&
    Number.isFinite(transcript.durationSec) &&
    transcript.durationSec > 0
  ) {
    return roundSec(transcript.durationSec);
  }
  const lastEnd = transcript.segments.reduce(
    (max, seg) => Math.max(max, seg.endSec, seg.startSec),
    0,
  );
  return roundSec(lastEnd);
}

/**
 * Deterministic time-bucketed heuristic guide generator used when no LLM completer is configured
 * or when LLM output fails validation.
 */
export function buildHeuristicGuide(
  transcript: GuideTranscriptInput,
  options: GenerateGuideOptions = {},
): TranscriptGuide {
  const segments = [...transcript.segments]
    .filter((s) => s.text.trim().length > 0)
    .sort((a, b) => a.startSec - b.startSec);
  const durationSec = inferDurationSec(transcript);
  const maxTimelineItems = Math.max(1, options.maxTimelineItems ?? 6);
  const maxTakeaways = Math.max(1, options.maxTakeaways ?? 4);
  const maxListenFirst = Math.max(1, options.maxListenFirst ?? 2);

  if (!segments.length) {
    const fallbackTitle = options.title?.trim() || "音视频内容";
    return {
      oneLiner: `${fallbackTitle}（暂无可用逐字稿片段）`,
      timeline: [
        {
          timeSec: 0,
          title: cleanShortText(fallbackTitle, 28),
          summary: "暂无可解析的语音文字内容。",
        },
      ],
      keyTakeaways: [`${fallbackTitle}：当前未提取到有效语音文字。`],
      listenFirst:
        durationSec > 0
          ? [
              {
                startSec: 0,
                endSec: Math.min(durationSec, 30),
                reason: "从开头快速试听确认内容主题",
              },
            ]
          : [],
    };
  }

  // Decide bucket count based on segment count & total duration.
  const desiredBuckets = Math.min(
    maxTimelineItems,
    segments.length,
    durationSec < 45
      ? Math.min(2, segments.length)
      : durationSec < 180
        ? Math.min(4, segments.length)
        : Math.min(maxTimelineItems, Math.max(3, Math.ceil(durationSec / 240))),
  );
  const bucketCount = Math.max(1, desiredBuckets);

  // Partition segments into balanced time buckets.
  const buckets: TranscriptSegment[][] = [];
  if (durationSec > 0 && bucketCount > 1) {
    const span = durationSec / bucketCount;
    for (let i = 0; i < bucketCount; i++) buckets.push([]);
    for (const seg of segments) {
      const idx = Math.min(bucketCount - 1, Math.floor(seg.startSec / span));
      buckets[idx].push(seg);
    }
  } else {
    const perBucket = Math.ceil(segments.length / bucketCount);
    for (let i = 0; i < segments.length; i += perBucket) {
      buckets.push(segments.slice(i, i + perBucket));
    }
  }

  const nonEmptyBuckets = buckets.filter((b) => b.length > 0);
  const timeline: GuideTimelineEntry[] = [];
  const bucketHighlights: Array<{
    bucketIdx: number;
    startSec: number;
    endSec: number;
    sentence: string;
    score: number;
  }> = [];

  for (let i = 0; i < nonEmptyBuckets.length; i++) {
    const bucket = nonEmptyBuckets[i];
    const combinedText = bucket.map((s) => s.text.trim()).join(" ");
    const sentences = splitSentences(combinedText);
    const ranked = (sentences.length ? sentences : [combinedText])
      .map((s) => ({ sentence: s, score: scoreSentence(s) }))
      .sort((a, b) => b.score - a.score);

    const best = ranked[0] ?? { sentence: combinedText, score: 0 };
    const summaryText =
      ranked.length >= 2 && ranked[0].sentence.length < 75
        ? `${ranked[0].sentence} ${ranked[1].sentence}`
        : best.sentence;

    const bucketStart = roundSec(bucket[0].startSec);
    const bucketEnd = roundSec(
      Math.max(bucketStart, bucket[bucket.length - 1].endSec),
    );

    timeline.push({
      timeSec: bucketStart,
      title: deriveBucketTitle(best.sentence, i),
      summary: cleanShortText(summaryText, 160),
    });

    // Pick the single strongest segment inside this bucket for listenFirst candidates.
    const bestSeg = [...bucket]
      .map((seg) => ({ seg, score: scoreSentence(seg.text) }))
      .sort((a, b) => b.score - a.score)[0];

    bucketHighlights.push({
      bucketIdx: i,
      startSec: roundSec(bestSeg?.seg.startSec ?? bucketStart),
      endSec: roundSec(
        Math.max(
          bestSeg?.seg.startSec ?? bucketStart,
          bestSeg?.seg.endSec ?? bucketEnd,
        ),
      ),
      sentence: best.sentence,
      score: best.score + (i > 0 ? 4 : 0),
    });
  }

  const sortedHighlights = [...bucketHighlights].sort((a, b) => b.score - a.score);
  const topLead = sortedHighlights[0]?.sentence ?? timeline[0].summary;
  const oneLiner = options.title?.trim()
    ? cleanShortText(`${options.title.trim()}：${topLead}`, 200)
    : cleanShortText(topLead, 200);

  const keyTakeaways: string[] = [];
  const seen = new Set<string>();
  for (const h of sortedHighlights) {
    const clean = cleanShortText(h.sentence, 160);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    keyTakeaways.push(clean);
    if (keyTakeaways.length >= maxTakeaways) break;
  }
  if (!keyTakeaways.length) {
    keyTakeaways.push(cleanShortText(timeline[0].summary, 160));
  }

  const listenFirst: GuideListenFirstEntry[] = sortedHighlights
    .slice(0, maxListenFirst)
    .sort((a, b) => a.startSec - b.startSec)
    .map((h) => ({
      startSec: h.startSec,
      endSec: Math.max(h.startSec, h.endSec),
      reason: cleanShortText(h.sentence, 120),
    }));

  return {
    oneLiner,
    timeline,
    keyTakeaways,
    listenFirst,
  };
}

function formatTranscriptForPrompt(
  segments: TranscriptSegment[],
  maxChars = 14_000,
): string {
  if (!segments.length) return "";
  const lines = segments.map((seg) => {
    const ts = formatGuideTimestamp(seg.startSec);
    const speaker = seg.speaker ? `${seg.speaker}: ` : "";
    return `[${ts} - ${formatGuideTimestamp(seg.endSec)}] ${speaker}${seg.text}`;
  });
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;

  // Evenly sample segments across the entire timeline so long podcasts keep full arc coverage.
  const sampled: string[] = [];
  const step = Math.max(1, Math.ceil(lines.length / 80));
  let totalLen = 0;
  for (let i = 0; i < lines.length; i += step) {
    const line = lines[i];
    if (totalLen + line.length + 1 > maxChars) break;
    sampled.push(line);
    totalLen += line.length + 1;
  }
  return sampled.join("\n");
}

/**
 * Generates a timestamped structured reading/listening guide from a transcript.
 * Uses the injected `llmCompleter` when supplied with strict JSON validation,
 * and falls back deterministically to time-bucketed heuristics if unavailable or invalid.
 */
export async function generateTranscriptGuide(
  transcript: GuideTranscriptInput,
  options: GenerateGuideOptions = {},
): Promise<TranscriptGuide> {
  const durationSec = inferDurationSec(transcript);

  if (options.llmCompleter && transcript.segments.length > 0) {
    try {
      const system = [
        "你是音视频学习导读助手。根据带时间戳的逐字稿输出严格 JSON 对象，不要包含额外解释。",
        "JSON 字段必须严格为：",
        '{"oneLiner":"一句话核心结论","timeline":[{"timeSec":0,"title":"章节小标题","summary":"该段核心内容"}],"keyTakeaways":["核心观点1","核心观点2"],"listenFirst":[{"startSec":0,"endSec":30,"reason":"优先试听理由"}]}',
        "要求：timeSec/startSec/endSec 为非负数字秒数；所有内容必须忠于逐字稿，不编造。",
      ].join("\n");
      const user = JSON.stringify({
        title: options.title ?? "",
        channel: options.channel ?? "",
        durationSec,
        transcript: formatTranscriptForPrompt(transcript.segments),
      });

      const raw = await options.llmCompleter(
        { system, user },
        { signal: options.signal },
      );
      const extracted = extractJsonObject(raw);
      const validated = validateTranscriptGuide(extracted, durationSec);
      if (validated) {
        return validated;
      }
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw error;
      }
      /* Fall through to deterministic heuristic guide */
    }
  }

  return buildHeuristicGuide(transcript, options);
}
