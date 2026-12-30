import type { FeedDB } from "../db/index.js";
import type { Item, ItemTranslation } from "../types.js";
import {
  detectLanguageDetail,
  shouldAutoTranslate,
  type DetectedLanguage,
} from "./lang.js";
import { redactSecrets, type LocalAgentClient } from "./local-agent.js";

export interface GlossaryEntry {
  src: string;
  zh: string;
  note?: string;
}

export interface TranslationParagraph {
  idx: number;
  orig: string;
  trans: string;
}

export interface MarkdownParagraphBlock {
  idx: number;
  orig: string;
  kind: "text" | "code" | "media" | "rule";
  translatable: boolean;
}

export interface PreTranslateOptions {
  targetLang?: string;
  force?: boolean;
  maxBatchChars?: number;
  maxBatchItems?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

export interface PreTranslateResult {
  itemId: string;
  sourceLang: DetectedLanguage;
  skipped: boolean;
  skipReason?:
    | "empty_body"
    | "already_target_lang"
    | "unknown_lang"
    | "already_ready";
  status: "ready" | "failed" | "skipped";
  translation: ItemTranslation | null;
  error?: string;
}

interface Stage1Context {
  summaryZh: string;
  glossary: GlossaryEntry[];
  speakerContext: string;
}

const DEFAULT_MAX_BATCH_CHARS = 2400;
const DEFAULT_MAX_BATCH_ITEMS = 8;
const DEFAULT_MAX_RETRIES = 1;
const STAGE1_PREVIEW_CHARS = 8000;

const STAGE1_SYSTEM_PROMPT = [
  "你是专业双语学习编辑，负责在正式翻译前先提取文章上下文。",
  "请仅根据提供的标题与正文，提炼：",
  "1. summaryZh：2-3 句准确自然的简体中文摘要；",
  "2. glossary：专有名词、产品名、技术术语表（数组元素形如 {\"src\":\"原词\",\"zh\":\"统一中文译法\"}，保留无需翻译的术语也可写相同值，最多 30 项）；",
  "3. speakerContext：作者/说话人角色、语气风格与核心语境提示（1-2 句，若无明显特征可留空字符串）。",
  "只返回合法 JSON 对象，字段名严格为 summaryZh、glossary、speakerContext。",
].join("\n");

const STAGE2_SYSTEM_PROMPT = [
  "你是专业技术与社媒内容译者，正在执行术语一致的段落级中文预译。",
  "规则：",
  "1. 严格参考给定摘要、语境提示与术语表保持译法一致；",
  "2. 保留原有 Markdown 行内语法（如 **加粗**、`行内代码`、[链接文本](URL)、标题 # 前缀、引用 > 前缀、列表符号）；",
  "3. 按输入段落 idx 一一对应翻译，不得合并、遗漏或重排段落；",
  "4. 只返回合法 JSON 对象：{\"translations\":[{\"idx\":0,\"trans\":\"译文\"}]}。",
].join("\n");

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})/;
const HORIZONTAL_RULE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const STANDALONE_IMAGE_RE = /^\s*!\[[^\]]*\]\([^)]+\)\s*$/;
const STANDALONE_URL_RE = /^\s*https?:\/\/\S+\s*$/i;
const HEADING_RE = /^\s*#{1,6}\s+/;

/**
 * Splits Markdown into natural paragraphs while protecting fenced code blocks,
 * standalone images/URLs, and horizontal rules so Markdown rendering never breaks.
 */
export function splitMarkdownParagraphs(
  markdown: string,
): MarkdownParagraphBlock[] {
  const normalized = String(markdown ?? "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];

  const lines = normalized.split("\n");
  const rawBlocks: Array<Omit<MarkdownParagraphBlock, "idx">> = [];

  let textBuf: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceBuf: string[] = [];

  const flushText = () => {
    if (textBuf.length === 0) return;
    const joined = textBuf.join("\n").trim();
    textBuf = [];
    if (joined) {
      rawBlocks.push({ orig: joined, kind: "text", translatable: true });
    }
  };

  for (const line of lines) {
    if (inFence) {
      fenceBuf.push(line);
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        rawBlocks.push({
          orig: fenceBuf.join("\n"),
          kind: "code",
          translatable: false,
        });
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceBuf = [];
      }
      continue;
    }

    const openMatch = line.match(FENCE_OPEN_RE);
    if (openMatch) {
      flushText();
      inFence = true;
      fenceChar = openMatch[2][0];
      fenceLen = openMatch[2].length;
      fenceBuf = [line];
      continue;
    }

    if (!line.trim()) {
      flushText();
      continue;
    }

    if (HORIZONTAL_RULE_RE.test(line)) {
      flushText();
      rawBlocks.push({ orig: line.trim(), kind: "rule", translatable: false });
      continue;
    }

    if (STANDALONE_IMAGE_RE.test(line) || STANDALONE_URL_RE.test(line)) {
      flushText();
      rawBlocks.push({ orig: line.trim(), kind: "media", translatable: false });
      continue;
    }

    if (HEADING_RE.test(line)) {
      flushText();
      rawBlocks.push({ orig: line.trim(), kind: "text", translatable: true });
      continue;
    }

    textBuf.push(line);
  }

  if (inFence && fenceBuf.length > 0) {
    rawBlocks.push({
      orig: fenceBuf.join("\n"),
      kind: "code",
      translatable: false,
    });
  }
  flushText();

  return rawBlocks.map((block, idx) => ({ idx, ...block }));
}

export function getItemTranslation(
  db: FeedDB,
  itemId: string,
): ItemTranslation | null {
  return (
    db.one<ItemTranslation>(
      "SELECT * FROM item_translations WHERE item_id=?",
      itemId,
    ) ?? null
  );
}

export function upsertItemTranslation(
  db: FeedDB,
  input: {
    item_id: string;
    target_lang: string;
    glossary_json: string;
    summary_zh: string;
    paragraphs_json: string;
    status: ItemTranslation["status"];
  },
): ItemTranslation {
  const updatedAt = new Date().toISOString();
  db.sql
    .prepare(
      `INSERT INTO item_translations (item_id, target_lang, glossary_json, summary_zh, paragraphs_json, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         target_lang=excluded.target_lang,
         glossary_json=excluded.glossary_json,
         summary_zh=excluded.summary_zh,
         paragraphs_json=excluded.paragraphs_json,
         status=excluded.status,
         updated_at=excluded.updated_at`,
    )
    .run(
      input.item_id,
      input.target_lang,
      input.glossary_json,
      input.summary_zh,
      input.paragraphs_json,
      input.status,
      updatedAt,
    );
  return getItemTranslation(db, input.item_id)!;
}

function updateItemSourceLang(
  db: FeedDB,
  itemId: string,
  sourceLang: DetectedLanguage,
): void {
  db.sql
    .prepare("UPDATE items SET source_lang=?, updated_at=? WHERE id=?")
    .run(sourceLang, new Date().toISOString(), itemId);
}

function normalizeGlossary(raw: unknown): GlossaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: GlossaryEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const src = String(obj.src ?? obj.term ?? "").trim();
    const zh = String(obj.zh ?? obj.translation ?? "").trim();
    if (!src || !zh) continue;
    const key = src.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const note = typeof obj.note === "string" && obj.note.trim() ? obj.note.trim() : undefined;
    out.push(note ? { src, zh, note } : { src, zh });
    if (out.length >= 30) break;
  }
  return out;
}

async function runWithRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  signal?: AbortSignal,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("翻译已取消");
    }
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries) break;
    }
  }
  throw lastError;
}

function batchTranslatableBlocks(
  blocks: MarkdownParagraphBlock[],
  maxBatchChars: number,
  maxBatchItems: number,
): MarkdownParagraphBlock[][] {
  const translatable = blocks.filter((b) => b.translatable);
  const batches: MarkdownParagraphBlock[][] = [];
  let current: MarkdownParagraphBlock[] = [];
  let currentChars = 0;

  for (const block of translatable) {
    const len = block.orig.length;
    if (
      current.length > 0 &&
      (current.length >= maxBatchItems || currentChars + len > maxBatchChars)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(block);
    currentChars += len;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function buildStage1Prompt(item: Item, blocks: MarkdownParagraphBlock[]): string {
  const textOnly = blocks
    .filter((b) => b.translatable)
    .map((b) => b.orig)
    .join("\n\n");
  const preview =
    textOnly.length > STAGE1_PREVIEW_CHARS
      ? `${textOnly.slice(0, STAGE1_PREVIEW_CHARS)}\n...(truncated)`
      : textOnly;

  return JSON.stringify(
    {
      title: item.title,
      author: item.author ?? "",
      channel: item.channel,
      bodyPreview: preview,
    },
    null,
    2,
  );
}

function buildStage2Prompt(
  targetLang: string,
  ctx: Stage1Context,
  batch: MarkdownParagraphBlock[],
): string {
  return JSON.stringify(
    {
      targetLang,
      summaryZh: ctx.summaryZh,
      speakerContext: ctx.speakerContext,
      glossary: ctx.glossary,
      paragraphs: batch.map((b) => ({ idx: b.idx, text: b.orig })),
    },
    null,
    2,
  );
}

function extractBatchTranslations(
  raw: unknown,
  batch: MarkdownParagraphBlock[],
): Map<number, string> {
  const out = new Map<number, string>();
  if (!raw || typeof raw !== "object") return out;
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.translations)
    ? obj.translations
    : Array.isArray(obj.paragraphs)
      ? obj.paragraphs
      : Array.isArray(raw)
        ? raw
        : [];

  const validIdx = new Set(batch.map((b) => b.idx));
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const idx =
      typeof rec.idx === "number" && Number.isInteger(rec.idx)
        ? rec.idx
        : batch[i]?.idx;
    const trans = String(rec.trans ?? rec.translation ?? rec.text ?? "").trim();
    if (idx !== undefined && validIdx.has(idx) && trans) {
      out.set(idx, trans);
    }
  }
  return out;
}

function assembleParagraphs(
  blocks: MarkdownParagraphBlock[],
  translatedMap: Map<number, string>,
): TranslationParagraph[] {
  return blocks.map((block) => ({
    idx: block.idx,
    orig: block.orig,
    trans: block.translatable ? (translatedMap.get(block.idx) ?? "") : block.orig,
  }));
}

/**
 * Runs the two-stage paragraph-level pre-translation pipeline on an item:
 * Stage 1: extract Chinese summary, glossary, and speaker/context hints.
 * Stage 2: translate translatable paragraphs in controlled batches using the glossary,
 * while preserving fenced code blocks, images, and layout structure.
 * Never throws on translation failure: preserves original paragraphs and marks status='failed'.
 */
export async function preTranslateItem(
  item: Item,
  db: FeedDB,
  agent: LocalAgentClient,
  opts: PreTranslateOptions = {},
): Promise<PreTranslateResult> {
  const targetLang = opts.targetLang?.trim() || "zh";
  const maxBatchChars = Math.max(400, opts.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS);
  const maxBatchItems = Math.max(1, opts.maxBatchItems ?? DEFAULT_MAX_BATCH_ITEMS);
  const maxRetries = Math.max(0, opts.maxRetries ?? DEFAULT_MAX_RETRIES);

  const sampleText = [item.title, item.body_markdown].filter(Boolean).join("\n\n");
  const langDetail = detectLanguageDetail(sampleText);
  updateItemSourceLang(db, item.id, langDetail.lang);

  if (!item.body_markdown.trim()) {
    return {
      itemId: item.id,
      sourceLang: langDetail.lang,
      skipped: true,
      skipReason: "empty_body",
      status: "skipped",
      translation: null,
    };
  }

  if (!opts.force && !shouldAutoTranslate(langDetail, targetLang)) {
    return {
      itemId: item.id,
      sourceLang: langDetail.lang,
      skipped: true,
      skipReason:
        langDetail.lang === "unknown" ? "unknown_lang" : "already_target_lang",
      status: "skipped",
      translation: null,
    };
  }

  const existing = getItemTranslation(db, item.id);
  if (
    !opts.force &&
    existing &&
    existing.status === "ready" &&
    existing.target_lang === targetLang
  ) {
    return {
      itemId: item.id,
      sourceLang: langDetail.lang,
      skipped: true,
      skipReason: "already_ready",
      status: "skipped",
      translation: existing,
    };
  }

  const blocks = splitMarkdownParagraphs(item.body_markdown);
  const translatedMap = new Map<number, string>();
  let stage1: Stage1Context = {
    summaryZh: "",
    glossary: [],
    speakerContext: "",
  };

  // Record processing state with original paragraphs preserved before calling LLM.
  upsertItemTranslation(db, {
    item_id: item.id,
    target_lang: targetLang,
    glossary_json: "[]",
    summary_zh: "",
    paragraphs_json: JSON.stringify(assembleParagraphs(blocks, translatedMap)),
    status: "processing",
  });

  try {
    // Stage 1: summary + glossary + speaker/context hints.
    const rawStage1 = await runWithRetry(
      () =>
        agent.completeJson<Record<string, unknown>>(
          buildStage1Prompt(item, blocks),
          {
            system: STAGE1_SYSTEM_PROMPT,
            json: true,
            signal: opts.signal,
          },
        ),
      maxRetries,
      opts.signal,
    );

    stage1 = {
      summaryZh: String(
        rawStage1?.summaryZh ?? rawStage1?.summary_zh ?? "",
      ).trim(),
      glossary: normalizeGlossary(rawStage1?.glossary),
      speakerContext: String(
        rawStage1?.speakerContext ?? rawStage1?.speaker_context ?? "",
      ).trim(),
    };

    // Stage 2: glossary-guided batched paragraph translation.
    const batches = batchTranslatableBlocks(
      blocks,
      maxBatchChars,
      maxBatchItems,
    );

    for (const batch of batches) {
      const batchResult = await runWithRetry(
        async () => {
          const rawBatch = await agent.completeJson<unknown>(
            buildStage2Prompt(targetLang, stage1, batch),
            {
              system: STAGE2_SYSTEM_PROMPT,
              json: true,
              signal: opts.signal,
            },
          );
          const mapped = extractBatchTranslations(rawBatch, batch);
          const missing = batch.filter((b) => !mapped.has(b.idx));
          if (missing.length > 0) {
            throw new Error(
              `翻译批次缺少段落译文：idx=${missing.map((m) => m.idx).join(",")}`,
            );
          }
          return mapped;
        },
        maxRetries,
        opts.signal,
      );

      for (const [idx, trans] of batchResult.entries()) {
        translatedMap.set(idx, trans);
      }
    }

    const paragraphs = assembleParagraphs(blocks, translatedMap);
    const saved = upsertItemTranslation(db, {
      item_id: item.id,
      target_lang: targetLang,
      glossary_json: JSON.stringify(stage1.glossary),
      summary_zh: stage1.summaryZh,
      paragraphs_json: JSON.stringify(paragraphs),
      status: "ready",
    });

    return {
      itemId: item.id,
      sourceLang: langDetail.lang,
      skipped: false,
      status: "ready",
      translation: saved,
    };
  } catch (error) {
    const safeError = redactSecrets(
      error instanceof Error ? error.message : String(error),
    );
    const paragraphs = assembleParagraphs(blocks, translatedMap);
    const failed = upsertItemTranslation(db, {
      item_id: item.id,
      target_lang: targetLang,
      glossary_json: JSON.stringify(stage1.glossary),
      summary_zh: stage1.summaryZh,
      paragraphs_json: JSON.stringify(paragraphs),
      status: "failed",
    });

    return {
      itemId: item.id,
      sourceLang: langDetail.lang,
      skipped: false,
      status: "failed",
      translation: failed,
      error: safeError,
    };
  }
}

/**
 * Retries translation for an existing item in the database (forces re-translation).
 */
export async function retryTranslate(
  itemId: string,
  db: FeedDB,
  agent: LocalAgentClient,
  opts: PreTranslateOptions = {},
): Promise<PreTranslateResult> {
  const item = db.item(itemId);
  if (!item) {
    throw new Error(`Unknown item id: ${itemId}`);
  }
  return preTranslateItem(item, db, agent, { ...opts, force: true });
}
