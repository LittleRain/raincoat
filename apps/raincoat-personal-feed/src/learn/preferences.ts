import { randomUUID } from "node:crypto";
import type { FeedDB } from "../db/index.js";
import { sanitizeTextForCloud } from "../runner/sanitizer.js";
import type { LocalAgentClient } from "./local-agent.js";

export interface PreferenceProfile {
  focusTopics: string[];
  activeQuestions: string[];
  preferredSources: string[];
  avoidList: string[];
}

export interface PreferenceProfileRecord {
  version: number;
  profile: PreferenceProfile;
  updatedAt: string;
}

export type ProposalStatus = "pending" | "accepted" | "rejected" | "edited";

export interface PreferenceEvidence {
  type: "bookmark" | "note" | "read" | "translation" | "dismiss";
  itemId?: string;
  title?: string;
  channel?: string;
  detail: string;
}

export interface PreferenceProposalRecord {
  id: string;
  baseVersion: number;
  proposed: PreferenceProfile;
  diffSummary: string;
  evidence: PreferenceEvidence[];
  status: ProposalStatus;
  createdAt: string;
  resolvedAt: string | null;
}

export interface PreferenceProfileDiff {
  hasChanges: boolean;
  added: PreferenceProfile;
  removed: PreferenceProfile;
  summary: string;
}

export interface PreferenceSignalSummary {
  totalSignals: number;
  bookmarked: Array<{
    itemId: string;
    title: string;
    channel: string;
    sourceLabel: string;
    sourceLang: string;
    summary: string;
  }>;
  readingActivity: Array<{
    itemId: string;
    title: string;
    channel: string;
    sourceLabel: string;
    readState: string;
    scrollPercent: number;
    playbackSeconds: number;
  }>;
  notes: Array<{
    itemId: string;
    title: string;
    channel: string;
    quoteExcerpt: string;
    body: string;
  }>;
  translations: Array<{
    itemId: string;
    title: string;
    channel: string;
    sourceLang: string;
    targetLang: string;
    summaryZh: string;
    terms: string[];
  }>;
  dismissed: Array<{
    itemId: string;
    title: string;
    channel: string;
    sourceLabel: string;
    reason: string;
  }>;
}

export interface ProposePreferenceOptions {
  since?: string;
  signalLimit?: number;
  minSignals?: number;
  allowDuplicatePending?: boolean;
  signal?: AbortSignal;
}

export interface ProposePreferenceResult {
  created: boolean;
  reason?: "no_signals" | "no_change" | "duplicate_pending";
  current: PreferenceProfileRecord;
  proposal: PreferenceProposalRecord | null;
  signals: PreferenceSignalSummary;
}

export interface ResolveProposalResult {
  proposal: PreferenceProposalRecord;
  profile: PreferenceProfileRecord;
}

export const EMPTY_PREFERENCE_PROFILE: PreferenceProfile = {
  focusTopics: [],
  activeQuestions: [],
  preferredSources: [],
  avoidList: [],
};

const PROFILE_KEYS: ReadonlyArray<keyof PreferenceProfile> = [
  "focusTopics",
  "activeQuestions",
  "preferredSources",
  "avoidList",
];

const FIELD_LABELS: Record<keyof PreferenceProfile, string> = {
  focusTopics: "关注主题",
  activeQuestions: "关心问题",
  preferredSources: "偏好信源",
  avoidList: "不想看内容",
};

const MAX_LIST_ITEMS = 50;
const MAX_ITEM_LENGTH = 200;

const PREFERENCE_SYSTEM_PROMPT = [
  "你是用户的本地学习偏好顾问。请根据用户当前的偏好档案和近期脱敏阅读行为信号，决定是否需要提出结构化偏好更新提议。",
  "信号来源包括：收藏内容、在读/已读内容、写下的观点卡片、触发外文预译的条目、跳过/不感兴趣的原因。",
  "规则：",
  "1. 保留用户原有有效条目，除非有明确反向信号（如跳过/不想看）；",
  "2. 如果近期行为没有体现出与当前档案不同的新主题、新问题、偏好信源或避坑项，请将 hasChanges 设为 false，并原样返回当前档案，不要制造噪音提议；",
  "3. 只输出脱敏、精炼、可读可改的中文/英文短语，绝不包含任何链接参数、Cookie、Token 或隐私信息；",
  "4. 严格只返回 JSON 对象：",
  '{"hasChanges":true,"proposed":{"focusTopics":[],"activeQuestions":[],"preferredSources":[],"avoidList":[]},"diffSummary":"一句话变更说明","evidence":[{"type":"bookmark","itemId":"","title":"","channel":"","detail":"依据说明"}]}',
].join("\n");

function cleanStringList(raw: unknown, strict: boolean, fieldName: string): string[] {
  if (raw === undefined) {
    if (strict) throw new Error(`PreferenceProfile.${fieldName} is required`);
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new Error(`PreferenceProfile.${fieldName} must be an array of strings`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      if (strict) {
        throw new Error(
          `PreferenceProfile.${fieldName} entries must be strings`,
        );
      }
      continue;
    }
    const sanitized = sanitizeTextForCloud(entry).trim().slice(0, MAX_ITEM_LENGTH);
    if (!sanitized) continue;
    const key = sanitized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sanitized);
    if (out.length >= MAX_LIST_ITEMS) break;
  }
  return out;
}

/**
 * Strictly validates a structured PreferenceProfile object.
 */
export function validatePreferenceProfile(input: unknown): PreferenceProfile {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("PreferenceProfile must be a non-null object");
  }
  const obj = input as Record<string, unknown>;
  return {
    focusTopics: cleanStringList(obj.focusTopics, true, "focusTopics"),
    activeQuestions: cleanStringList(
      obj.activeQuestions,
      true,
      "activeQuestions",
    ),
    preferredSources: cleanStringList(
      obj.preferredSources,
      true,
      "preferredSources",
    ),
    avoidList: cleanStringList(obj.avoidList, true, "avoidList"),
  };
}

/**
 * Leniently normalizes partial/LLM-produced profile objects into a valid PreferenceProfile.
 */
export function normalizePreferenceProfile(input: unknown): PreferenceProfile {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      focusTopics: [],
      activeQuestions: [],
      preferredSources: [],
      avoidList: [],
    };
  }
  const obj = input as Record<string, unknown>;
  return {
    focusTopics: cleanStringList(
      obj.focusTopics ?? obj.focus_topics ?? [],
      false,
      "focusTopics",
    ),
    activeQuestions: cleanStringList(
      obj.activeQuestions ?? obj.active_questions ?? [],
      false,
      "activeQuestions",
    ),
    preferredSources: cleanStringList(
      obj.preferredSources ?? obj.preferred_sources ?? [],
      false,
      "preferredSources",
    ),
    avoidList: cleanStringList(
      obj.avoidList ?? obj.avoid_list ?? [],
      false,
      "avoidList",
    ),
  };
}

function toNormalizedSet(list: string[]): Set<string> {
  return new Set(list.map((s) => s.trim().toLowerCase()).filter(Boolean));
}

export function isSamePreferenceProfile(
  a: PreferenceProfile,
  b: PreferenceProfile,
): boolean {
  for (const key of PROFILE_KEYS) {
    const setA = toNormalizedSet(a[key]);
    const setB = toNormalizedSet(b[key]);
    if (setA.size !== setB.size) return false;
    for (const val of setA) {
      if (!setB.has(val)) return false;
    }
  }
  return true;
}

export function computeProfileDiff(
  current: PreferenceProfile,
  proposed: PreferenceProfile,
): PreferenceProfileDiff {
  const added: PreferenceProfile = {
    focusTopics: [],
    activeQuestions: [],
    preferredSources: [],
    avoidList: [],
  };
  const removed: PreferenceProfile = {
    focusTopics: [],
    activeQuestions: [],
    preferredSources: [],
    avoidList: [],
  };
  const parts: string[] = [];

  for (const key of PROFILE_KEYS) {
    const curSet = toNormalizedSet(current[key]);
    const nextSet = toNormalizedSet(proposed[key]);
    added[key] = proposed[key].filter((v) => !curSet.has(v.trim().toLowerCase()));
    removed[key] = current[key].filter((v) => !nextSet.has(v.trim().toLowerCase()));

    if (added[key].length > 0) {
      parts.push(`新增${FIELD_LABELS[key]}：${added[key].join("、")}`);
    }
    if (removed[key].length > 0) {
      parts.push(`移除${FIELD_LABELS[key]}：${removed[key].join("、")}`);
    }
  }

  return {
    hasChanges: parts.length > 0,
    added,
    removed,
    summary: parts.join("；"),
  };
}

function parseProfileRow(row: {
  version: number;
  profile_json: string;
  updated_at: string;
}): PreferenceProfileRecord {
  let parsed: unknown = EMPTY_PREFERENCE_PROFILE;
  try {
    parsed = JSON.parse(row.profile_json);
  } catch {
    parsed = EMPTY_PREFERENCE_PROFILE;
  }
  return {
    version: Number(row.version),
    profile: normalizePreferenceProfile(parsed),
    updatedAt: String(row.updated_at),
  };
}

function parseProposalRow(row: Record<string, unknown>): PreferenceProposalRecord {
  let proposed: unknown = EMPTY_PREFERENCE_PROFILE;
  try {
    proposed = JSON.parse(String(row.proposed_json ?? "{}"));
  } catch {
    proposed = EMPTY_PREFERENCE_PROFILE;
  }
  let evidence: PreferenceEvidence[] = [];
  try {
    const parsedEv = JSON.parse(String(row.evidence_json ?? "[]"));
    if (Array.isArray(parsedEv)) {
      evidence = normalizeEvidence(parsedEv);
    }
  } catch {
    evidence = [];
  }
  return {
    id: String(row.id),
    baseVersion: Number(row.base_version ?? 0),
    proposed: normalizePreferenceProfile(proposed),
    diffSummary: String(row.diff_summary ?? ""),
    evidence,
    status: String(row.status) as ProposalStatus,
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
  };
}

function normalizeEvidence(raw: unknown): PreferenceEvidence[] {
  if (!Array.isArray(raw)) return [];
  const validTypes = new Set([
    "bookmark",
    "note",
    "read",
    "translation",
    "dismiss",
  ]);
  const out: PreferenceEvidence[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const rawType = String(obj.type ?? "read");
    const type = validTypes.has(rawType)
      ? (rawType as PreferenceEvidence["type"])
      : "read";
    const detail = sanitizeTextForCloud(String(obj.detail ?? "")).trim().slice(0, 300);
    if (!detail) continue;
    const item: PreferenceEvidence = { type, detail };
    if (typeof obj.itemId === "string" && obj.itemId.trim()) {
      item.itemId = obj.itemId.trim().slice(0, 100);
    }
    if (typeof obj.title === "string" && obj.title.trim()) {
      item.title = sanitizeTextForCloud(obj.title.trim()).slice(0, 160);
    }
    if (typeof obj.channel === "string" && obj.channel.trim()) {
      item.channel = sanitizeTextForCloud(obj.channel.trim()).slice(0, 60);
    }
    out.push(item);
    if (out.length >= 25) break;
  }
  return out;
}

export function getLatestProfile(db: FeedDB): PreferenceProfileRecord {
  const row = db.one<{
    version: number;
    profile_json: string;
    updated_at: string;
  }>(
    "SELECT version, profile_json, updated_at FROM preference_profiles ORDER BY version DESC LIMIT 1",
  );
  if (!row) {
    return {
      version: 0,
      profile: {
        focusTopics: [],
        activeQuestions: [],
        preferredSources: [],
        avoidList: [],
      },
      updatedAt: "",
    };
  }
  return parseProfileRow(row);
}

export function listProfileHistory(
  db: FeedDB,
  limit = 20,
): PreferenceProfileRecord[] {
  const rows = db.all<{
    version: number;
    profile_json: string;
    updated_at: string;
  }>(
    "SELECT version, profile_json, updated_at FROM preference_profiles ORDER BY version DESC LIMIT ?",
    Math.min(100, Math.max(1, limit)),
  );
  return rows.map(parseProfileRow);
}

export function saveProfile(
  db: FeedDB,
  profile: PreferenceProfile,
): PreferenceProfileRecord {
  const validated = validatePreferenceProfile(profile);
  const updatedAt = new Date().toISOString();
  db.sql.exec("BEGIN IMMEDIATE");
  try {
    const latest = db.one<{ max_v: number | null }>(
      "SELECT MAX(version) AS max_v FROM preference_profiles",
    );
    const nextVersion = (latest?.max_v ?? 0) + 1;
    db.sql
      .prepare(
        "INSERT INTO preference_profiles (version, profile_json, updated_at) VALUES (?, ?, ?)",
      )
      .run(nextVersion, JSON.stringify(validated), updatedAt);
    db.sql.exec("COMMIT");
    return { version: nextVersion, profile: validated, updatedAt };
  } catch (err) {
    if (db.sql.isTransaction) db.sql.exec("ROLLBACK");
    throw err;
  }
}

export function getProposal(
  db: FeedDB,
  id: string,
): PreferenceProposalRecord | null {
  const row = db.one<Record<string, unknown>>(
    "SELECT * FROM preference_proposals WHERE id=?",
    id,
  );
  return row ? parseProposalRow(row) : null;
}

export function listProposals(
  db: FeedDB,
  opts: { status?: ProposalStatus; limit?: number } = {},
): PreferenceProposalRecord[] {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const rows = opts.status
    ? db.all<Record<string, unknown>>(
        "SELECT * FROM preference_proposals WHERE status=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        opts.status,
        limit,
      )
    : db.all<Record<string, unknown>>(
        "SELECT * FROM preference_proposals ORDER BY created_at DESC, rowid DESC LIMIT ?",
        limit,
      );
  return rows.map(parseProposalRow);
}

/**
 * Aggregates sanitized behavioral signals from local SQLite tables for preference learning.
 */
export function collectPreferenceSignals(
  db: FeedDB,
  opts: { since?: string; limit?: number } = {},
): PreferenceSignalSummary {
  const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
  const since = opts.since?.trim() || "";

  const bookmarkedRows = since
    ? db.all<Record<string, unknown>>(
        `SELECT id, title, channel, source_label, source_lang, summary_one_liner
         FROM items
         WHERE is_bookmarked=1 AND is_dismissed=0 AND updated_at >= ?
         ORDER BY updated_at DESC LIMIT ?`,
        since,
        limit,
      )
    : db.all<Record<string, unknown>>(
        `SELECT id, title, channel, source_label, source_lang, summary_one_liner
         FROM items
         WHERE is_bookmarked=1 AND is_dismissed=0
         ORDER BY updated_at DESC LIMIT ?`,
        limit,
      );

  const readingRows = since
    ? db.all<Record<string, unknown>>(
        `SELECT id, title, channel, source_label, read_state, scroll_percent, playback_seconds
         FROM items
         WHERE is_dismissed=0 AND (read_state IN ('read','reading') OR is_read=1) AND updated_at >= ?
         ORDER BY updated_at DESC LIMIT ?`,
        since,
        limit,
      )
    : db.all<Record<string, unknown>>(
        `SELECT id, title, channel, source_label, read_state, scroll_percent, playback_seconds
         FROM items
         WHERE is_dismissed=0 AND (read_state IN ('read','reading') OR is_read=1)
         ORDER BY updated_at DESC LIMIT ?`,
        limit,
      );

  const noteRows = since
    ? db.all<Record<string, unknown>>(
        `SELECT n.item_id, n.quote_excerpt, n.body_markdown, i.title, i.channel
         FROM item_notes n
         JOIN items i ON i.id = n.item_id
         WHERE n.updated_at >= ?
         ORDER BY n.updated_at DESC LIMIT ?`,
        since,
        limit,
      )
    : db.all<Record<string, unknown>>(
        `SELECT n.item_id, n.quote_excerpt, n.body_markdown, i.title, i.channel
         FROM item_notes n
         JOIN items i ON i.id = n.item_id
         ORDER BY n.updated_at DESC LIMIT ?`,
        limit,
      );

  const translationRows = since
    ? db.all<Record<string, unknown>>(
        `SELECT t.item_id, t.target_lang, t.summary_zh, t.glossary_json, i.title, i.channel, i.source_lang
         FROM item_translations t
         JOIN items i ON i.id = t.item_id
         WHERE t.status='ready' AND t.updated_at >= ?
         ORDER BY t.updated_at DESC LIMIT ?`,
        since,
        limit,
      )
    : db.all<Record<string, unknown>>(
        `SELECT t.item_id, t.target_lang, t.summary_zh, t.glossary_json, i.title, i.channel, i.source_lang
         FROM item_translations t
         JOIN items i ON i.id = t.item_id
         WHERE t.status='ready'
         ORDER BY t.updated_at DESC LIMIT ?`,
        limit,
      );

  const dismissedRows = since
    ? db.all<Record<string, unknown>>(
        `SELECT id, title, channel, source_label, dismiss_reason
         FROM items
         WHERE is_dismissed=1 AND updated_at >= ?
         ORDER BY updated_at DESC LIMIT ?`,
        since,
        limit,
      )
    : db.all<Record<string, unknown>>(
        `SELECT id, title, channel, source_label, dismiss_reason
         FROM items
         WHERE is_dismissed=1
         ORDER BY updated_at DESC LIMIT ?`,
        limit,
      );

  const bookmarked = bookmarkedRows.map((r) => ({
    itemId: String(r.id),
    title: sanitizeTextForCloud(String(r.title ?? "")).slice(0, 160),
    channel: String(r.channel ?? ""),
    sourceLabel: sanitizeTextForCloud(String(r.source_label ?? "")).slice(0, 80),
    sourceLang: String(r.source_lang ?? "unknown"),
    summary: sanitizeTextForCloud(String(r.summary_one_liner ?? "")).slice(0, 240),
  }));

  const readingActivity = readingRows.map((r) => ({
    itemId: String(r.id),
    title: sanitizeTextForCloud(String(r.title ?? "")).slice(0, 160),
    channel: String(r.channel ?? ""),
    sourceLabel: sanitizeTextForCloud(String(r.source_label ?? "")).slice(0, 80),
    readState: String(r.read_state ?? "read"),
    scrollPercent: Number(r.scroll_percent ?? 0),
    playbackSeconds: Number(r.playback_seconds ?? 0),
  }));

  const notes = noteRows.map((r) => ({
    itemId: String(r.item_id),
    title: sanitizeTextForCloud(String(r.title ?? "")).slice(0, 160),
    channel: String(r.channel ?? ""),
    quoteExcerpt: sanitizeTextForCloud(String(r.quote_excerpt ?? "")).slice(0, 240),
    body: sanitizeTextForCloud(String(r.body_markdown ?? "")).slice(0, 360),
  }));

  const translations = translationRows.map((r) => {
    let terms: string[] = [];
    try {
      const parsed = JSON.parse(String(r.glossary_json ?? "[]"));
      if (Array.isArray(parsed)) {
        terms = parsed
          .map((g) =>
            g && typeof g === "object"
              ? String((g as Record<string, unknown>).src ?? "").trim()
              : "",
          )
          .filter(Boolean)
          .slice(0, 8)
          .map((t) => sanitizeTextForCloud(t));
      }
    } catch {
      terms = [];
    }
    return {
      itemId: String(r.item_id),
      title: sanitizeTextForCloud(String(r.title ?? "")).slice(0, 160),
      channel: String(r.channel ?? ""),
      sourceLang: String(r.source_lang ?? "unknown"),
      targetLang: String(r.target_lang ?? "zh"),
      summaryZh: sanitizeTextForCloud(String(r.summary_zh ?? "")).slice(0, 240),
      terms,
    };
  });

  const dismissed = dismissedRows.map((r) => ({
    itemId: String(r.id),
    title: sanitizeTextForCloud(String(r.title ?? "")).slice(0, 160),
    channel: String(r.channel ?? ""),
    sourceLabel: sanitizeTextForCloud(String(r.source_label ?? "")).slice(0, 80),
    reason: sanitizeTextForCloud(String(r.dismiss_reason ?? "不感兴趣")).slice(
      0,
      160,
    ),
  }));

  const totalSignals =
    bookmarked.length +
    readingActivity.length +
    notes.length +
    translations.length +
    dismissed.length;

  return {
    totalSignals,
    bookmarked,
    readingActivity,
    notes,
    translations,
    dismissed,
  };
}

function buildFallbackEvidence(
  signals: PreferenceSignalSummary,
): PreferenceEvidence[] {
  const out: PreferenceEvidence[] = [];
  for (const b of signals.bookmarked.slice(0, 3)) {
    out.push({
      type: "bookmark",
      itemId: b.itemId,
      title: b.title,
      channel: b.channel,
      detail: `收藏了《${b.title}》`,
    });
  }
  for (const n of signals.notes.slice(0, 3)) {
    out.push({
      type: "note",
      itemId: n.itemId,
      title: n.title,
      channel: n.channel,
      detail: `记录观点：${n.body.slice(0, 100)}`,
    });
  }
  for (const t of signals.translations.slice(0, 2)) {
    out.push({
      type: "translation",
      itemId: t.itemId,
      title: t.title,
      channel: t.channel,
      detail: `预译外文（${t.sourceLang}->${t.targetLang}）：${t.title}`,
    });
  }
  for (const d of signals.dismissed.slice(0, 3)) {
    out.push({
      type: "dismiss",
      itemId: d.itemId,
      title: d.title,
      channel: d.channel,
      detail: `跳过《${d.title}》，原因：${d.reason}`,
    });
  }
  return out;
}

/**
 * Summarizes local behavioral signals and asks the local Agent to propose structured
 * preference updates. Skips creating noisy proposals when there is no substantive change.
 */
export async function proposePreferenceUpdate(
  db: FeedDB,
  agent: LocalAgentClient,
  opts: ProposePreferenceOptions = {},
): Promise<ProposePreferenceResult> {
  const current = getLatestProfile(db);
  const signals = collectPreferenceSignals(db, {
    since: opts.since,
    limit: opts.signalLimit,
  });
  const minSignals = Math.max(1, opts.minSignals ?? 1);

  if (signals.totalSignals < minSignals) {
    return {
      created: false,
      reason: "no_signals",
      current,
      proposal: null,
      signals,
    };
  }

  const prompt = JSON.stringify(
    {
      currentProfile: current.profile,
      currentVersion: current.version,
      recentSignals: {
        bookmarked: signals.bookmarked,
        readingActivity: signals.readingActivity,
        notes: signals.notes,
        translations: signals.translations,
        dismissed: signals.dismissed,
      },
    },
    null,
    2,
  );

  const raw = await agent.completeJson<Record<string, unknown>>(prompt, {
    system: PREFERENCE_SYSTEM_PROMPT,
    json: true,
    signal: opts.signal,
  });

  const proposed = normalizePreferenceProfile(
    raw?.proposed ?? raw?.profile ?? current.profile,
  );
  const diff = computeProfileDiff(current.profile, proposed);

  if (
    raw?.hasChanges === false ||
    !diff.hasChanges ||
    isSamePreferenceProfile(current.profile, proposed)
  ) {
    return {
      created: false,
      reason: "no_change",
      current,
      proposal: null,
      signals,
    };
  }

  // Avoid duplicate pending proposals with identical effective profile for the same base version.
  if (!opts.allowDuplicatePending) {
    const existingPending = listProposals(db, { status: "pending", limit: 20 });
    const dup = existingPending.find(
      (p) =>
        p.baseVersion === current.version &&
        isSamePreferenceProfile(p.proposed, proposed),
    );
    if (dup) {
      return {
        created: false,
        reason: "duplicate_pending",
        current,
        proposal: dup,
        signals,
      };
    }
  }

  const rawDiffSummary = sanitizeTextForCloud(
    String(raw?.diffSummary ?? raw?.diff_summary ?? ""),
  ).trim();
  const diffSummary = rawDiffSummary || diff.summary;
  const parsedEvidence = normalizeEvidence(raw?.evidence);
  const evidence =
    parsedEvidence.length > 0 ? parsedEvidence : buildFallbackEvidence(signals);

  const id = `prp_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const createdAt = new Date().toISOString();

  db.sql
    .prepare(
      `INSERT INTO preference_proposals
        (id, base_version, proposed_json, diff_summary, evidence_json, status, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)`,
    )
    .run(
      id,
      current.version,
      JSON.stringify(proposed),
      diffSummary,
      JSON.stringify(evidence),
      createdAt,
    );

  const proposal = getProposal(db, id)!;
  return {
    created: true,
    current,
    proposal,
    signals,
  };
}

/**
 * Resolves a pending preference proposal with accept / edit / reject state machine.
 */
export function resolveProposal(
  db: FeedDB,
  id: string,
  action: "accept" | "edit" | "reject",
  editedProfile?: PreferenceProfile,
): ResolveProposalResult {
  if (!["accept", "edit", "reject"].includes(action)) {
    throw new Error("action must be accept, edit, or reject");
  }
  const resolvedAt = new Date().toISOString();

  db.sql.exec("BEGIN IMMEDIATE");
  try {
    const existingRow = db.one<Record<string, unknown>>(
      "SELECT * FROM preference_proposals WHERE id=?",
      id,
    );
    if (!existingRow) {
      throw new Error(`Preference proposal not found: ${id}`);
    }
    const existing = parseProposalRow(existingRow);
    if (existing.status !== "pending") {
      throw new Error(
        `Preference proposal ${id} is already resolved (${existing.status})`,
      );
    }

    if (action === "reject") {
      db.sql
        .prepare(
          "UPDATE preference_proposals SET status='rejected', resolved_at=? WHERE id=?",
        )
        .run(resolvedAt, id);
      db.sql.exec("COMMIT");
      return {
        proposal: getProposal(db, id)!,
        profile: getLatestProfile(db),
      };
    }

    const nextProfile =
      action === "edit"
        ? validatePreferenceProfile(editedProfile)
        : validatePreferenceProfile(existing.proposed);

    const latest = db.one<{ max_v: number | null }>(
      "SELECT MAX(version) AS max_v FROM preference_profiles",
    );
    const nextVersion = (latest?.max_v ?? 0) + 1;

    db.sql
      .prepare(
        "INSERT INTO preference_profiles (version, profile_json, updated_at) VALUES (?, ?, ?)",
      )
      .run(nextVersion, JSON.stringify(nextProfile), resolvedAt);

    const nextStatus: ProposalStatus = action === "edit" ? "edited" : "accepted";
    db.sql
      .prepare(
        "UPDATE preference_proposals SET status=?, proposed_json=?, resolved_at=? WHERE id=?",
      )
      .run(nextStatus, JSON.stringify(nextProfile), resolvedAt, id);

    db.sql.exec("COMMIT");
    return {
      proposal: getProposal(db, id)!,
      profile: {
        version: nextVersion,
        profile: nextProfile,
        updatedAt: resolvedAt,
      },
    };
  } catch (err) {
    if (db.sql.isTransaction) db.sql.exec("ROLLBACK");
    throw err;
  }
}
