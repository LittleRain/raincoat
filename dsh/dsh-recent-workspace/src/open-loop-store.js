/**
 * Local, per-browser ledger for open loops.
 *
 * Two keys keep the hot path small and reduce multi-tab whole-key rewrites:
 * - dsh.openLoops.loops.v1    sessionId -> suppression/manual baseline
 * - dsh.openLoops.feedback.v1 bounded feedback records
 *
 * Web and Desktop use separate browser profiles; this is intentional for MVP.
 */

const LOOPS_KEY = 'dsh.openLoops.loops.v1';
const FEEDBACK_KEY = 'dsh.openLoops.feedback.v1';
const FEEDBACK_LIMIT = 500;
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

function safeStorage() {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function readJson(storage, key, fallback) {
  if (storage === null) return fallback;
  try {
    const raw = storage.getItem(key);
    if (raw === null) return fallback;
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(storage, key, value) {
  if (storage === null) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota or private mode: keep the in-memory copy */
  }
}

function sanitizeBaseline(value) {
  const source = value !== null && typeof value === 'object' ? value : {};
  return {
    turn: Number.isSafeInteger(source.turn) && source.turn >= 0 ? source.turn : 0,
    lastUserAt: typeof source.lastUserAt === 'number' && Number.isFinite(source.lastUserAt) ? source.lastUserAt : 0,
    lastAssistantAt: typeof source.lastAssistantAt === 'number' && Number.isFinite(source.lastAssistantAt) ? source.lastAssistantAt : 0,
    lastAssistantSeq: Number.isSafeInteger(source.lastAssistantSeq) && source.lastAssistantSeq >= -1 ? source.lastAssistantSeq : -1,
  };
}

function pruneLoops(loops, now) {
  const result = {};
  for (const [id, entry] of Object.entries(loops)) {
    if (entry === null || typeof entry !== 'object') continue;
    const at = entry.closedAt ?? entry.wrongAt ?? entry.manualOpenAt ?? 0;
    if (typeof at !== 'number' || now - at > MAX_AGE_MS) continue;
    result[id] = {
      baseline: sanitizeBaseline(entry.baseline),
      ...(typeof entry.closedAt === 'number' ? { closedAt: entry.closedAt } : {}),
      ...(typeof entry.wrongAt === 'number' ? { wrongAt: entry.wrongAt } : {}),
      ...(typeof entry.manualOpenAt === 'number' ? { manualOpenAt: entry.manualOpenAt } : {}),
      ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
    };
  }
  return result;
}

export function createOpenLoopStore() {
  const storage = safeStorage();
  let loops = pruneLoops(readJson(storage, LOOPS_KEY, {}), Date.now());
  let feedback = readJson(storage, FEEDBACK_KEY, []);
  if (!Array.isArray(feedback)) feedback = [];
  let version = 0;
  const listeners = new Set();

  function bump() {
    version += 1;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* a broken subscriber must not break the ledger */
      }
    }
  }

  function persistLoops() {
    writeJson(storage, LOOPS_KEY, loops);
  }

  function persistFeedback() {
    feedback = feedback.slice(-FEEDBACK_LIMIT);
    writeJson(storage, FEEDBACK_KEY, feedback);
  }

  function reload() {
    loops = pruneLoops(readJson(storage, LOOPS_KEY, {}), Date.now());
    const next = readJson(storage, FEEDBACK_KEY, []);
    feedback = Array.isArray(next) ? next : [];
    bump();
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', event => {
      if (event.key === LOOPS_KEY || event.key === FEEDBACK_KEY || event.key === null) reload();
    });
  }

  function getLoops() {
    return loops;
  }

  function getFeedback() {
    return feedback.slice();
  }

  function getManual(sessionId) {
    const entry = loops[sessionId];
    if (entry === undefined || typeof entry.manualOpenAt !== 'number') return undefined;
    if (typeof entry.closedAt === 'number' || typeof entry.wrongAt === 'number') return undefined;
    return entry;
  }

  function isSuppressed(sessionId, loop) {
    const entry = loops[sessionId];
    if (entry === undefined) return false;
    const baseline = sanitizeBaseline(loop?.baseline);
    if (typeof entry.manualOpenAt === 'number' && typeof entry.closedAt !== 'number' && typeof entry.wrongAt !== 'number') {
      // Manual entries stay visible until a newer user message; the classifier
      // drops them when session.updatedAt advances.
      return false;
    }
    const saved = sanitizeBaseline(entry.baseline);
    if (baseline.turn > saved.turn) return false;
    if (baseline.lastUserAt > saved.lastUserAt) return false;
    if (baseline.lastAssistantAt > saved.lastAssistantAt) return false;
    if (baseline.lastAssistantSeq > saved.lastAssistantSeq) return false;
    return true;
  }

  function baseFromSession(session) {
    const openLoop = session?.projectionValues?.openLoop;
    return sanitizeBaseline({
      turn: openLoop?.turn ?? 0,
      lastUserAt: session?.updatedAt ?? 0,
      lastAssistantAt: openLoop?.lastAssistantAt ?? 0,
      lastAssistantSeq: openLoop?.lastAssistantSeq ?? -1,
    });
  }

  function close(sessionId, loop) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const baseline = sanitizeBaseline(loop?.baseline);
    loops = { ...loops, [sessionId]: { baseline, closedAt: Date.now(), reason: 'done' } };
    persistLoops();
    bump();
  }

  function wrong(sessionId, loop, reason) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const baseline = sanitizeBaseline(loop?.baseline);
    const at = Date.now();
    loops = { ...loops, [sessionId]: { baseline, wrongAt: at, reason: reason ?? 'other' } };
    feedback.push({
      sessionId,
      turn: baseline.turn,
      rule: loop?.rule ?? 'unknown',
      signal: loop?.reason ?? 'unknown',
      verdict: 'wrong',
      reason: reason ?? 'other',
      evidence: loop?.evidence ?? '',
      at,
    });
    persistLoops();
    persistFeedback();
    bump();
  }

  function isAccurate(sessionId, turn) {
    return feedback.some(record => record.sessionId === sessionId
      && record.verdict === 'accurate'
      && (turn === undefined || record.turn === turn));
  }

  function updateWrongReason(sessionId, reason) {
    const entry = loops[sessionId];
    if (entry !== undefined && typeof entry.wrongAt === 'number') {
      loops = { ...loops, [sessionId]: { ...entry, reason: reason ?? 'other' } };
      persistLoops();
    }
    for (let index = feedback.length - 1; index >= 0; index -= 1) {
      const record = feedback[index];
      if (record.sessionId === sessionId && record.verdict === 'wrong') {
        feedback[index] = { ...record, reason: reason ?? 'other' };
        persistFeedback();
        break;
      }
    }
    bump();
  }

  function accurate(sessionId, loop) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const baseline = sanitizeBaseline(loop?.baseline);
    if (isAccurate(sessionId, baseline.turn)) return;
    feedback.push({
      sessionId,
      turn: baseline.turn,
      rule: loop?.rule ?? 'unknown',
      signal: loop?.reason ?? 'unknown',
      verdict: 'accurate',
      reason: null,
      evidence: loop?.evidence ?? '',
      at: Date.now(),
    });
    persistFeedback();
    bump();
  }

  function manualOpen(sessionId, session) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    loops = {
      ...loops,
      [sessionId]: { baseline: baseFromSession(session), manualOpenAt: Date.now() },
    };
    persistLoops();
    bump();
  }

  function cancelManual(sessionId) {
    const entry = loops[sessionId];
    if (entry === undefined) return undefined;
    if (typeof entry.manualOpenAt !== 'number') return undefined;
    const next = { ...loops };
    delete next[sessionId];
    loops = next;
    persistLoops();
    bump();
    return entry;
  }

  function restoreManual(sessionId, entry) {
    if (typeof sessionId !== 'string' || sessionId === '' || entry === undefined) return;
    loops = { ...loops, [sessionId]: { ...entry } };
    persistLoops();
    bump();
  }

  function undo(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const next = { ...loops };
    delete next[sessionId];
    loops = next;
    const cutoff = Date.now() - 15 * 1000;
    feedback = feedback.filter(record => !(record.sessionId === sessionId && record.verdict === 'wrong' && record.at >= cutoff));
    persistLoops();
    persistFeedback();
    bump();
  }

  return {
    getVersion: () => version,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getLoops,
    getFeedback,
    getManual,
    isSuppressed,
    close,
    wrong,
    updateWrongReason,
    isAccurate,
    accurate,
    manualOpen,
    cancelManual,
    restoreManual,
    undo,
  };
}

const openLoopStore = createOpenLoopStore();

if (typeof window !== 'undefined') {
  window.__dshOpenLoopFeedback = () => JSON.stringify(openLoopStore.getFeedback(), null, 2);
  window.__dshOpenLoopLedger = () => JSON.stringify(openLoopStore.getLoops(), null, 2);
}
