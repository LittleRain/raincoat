/**
 * Pure open-loop classifier. This module is inlined into the browser bundle by
 * scripts/build.mjs, so it must stay ES2020, import-free, and DOM-free.
 *
 * `classifyOpenLoop` returns a compact loop object or null. The caller applies
 * the local ledger (closed/wrong/manual) and the 2h quiet period for soft asks.
 */

const SOFT_QUIET_MS = 2 * 60 * 60 * 1000;
const SOFT_EXPIRY_MS = 3 * 24 * 60 * 60 * 1000;
const INTERRUPT_GRACE_MS = 5 * 60 * 1000;
const INTERRUPT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

const DELIVERED = /(已完成|已提交|已合并|已推送|已部署|测试通过|改好了|修好了|done|fixed|completed|shipped)/i;
const OPTIONAL = /(顺便|另外|也可以|需要的话|如果你需要|要不要我顺便|再(优化|补|加|改一版)|would you like me to also|optionally|as well|additionally)/i;
const PURE_CLOSE = /^(收到|好的|好|ok|已完成|完成|done|fixed|completed)[。.!！]?\s*$/i;
const CONDITIONAL = /(如果你需要|需要的话|if you need|if you want|feel free)/i;
const CONDITIONAL_START = /^(如果|若|万一|假如|要是|一旦)/;
const RHETORICAL = /(不是吗|对吧|难道|何必|为什么呢)/;
const CHOICE = /(还是|哪个|哪一个|选一个|选哪|选哪个|方案[一二三1-3]|选项[一二三1-3]|按\s*[a-z0-9]|按这个|按该方案|\bwhich option\b|\bchoose\b|\boption [ab12]\b)/i;
const CONFIRM_REQUEST = /(你确认|确认一下|确认后我|确认后你|确认[^。！？!?]{0,20}后我|批准|同意后|拍板|approve|approval|go ahead|sign off|once you confirm|after your confirmation|是否按|是否要|是否用)/i;
const APPROVAL_ASK = /^(批准|同意|approve|approval|sign off)\b/i;
const BLOCKING = /(需要你|等你|由你决定|你定|你先定|你来定|your call|waiting on you|need your)/i;
const DIRECT_ASK = /(请确认|请选择|告诉我|你说一声|let me know|please confirm|please approve|please choose|要哪个|选哪个)/i;
const DIRECT_REQUEST = /(你确认|请确认|告诉我|你说一声|let me know|please confirm|please approve|请选择|要哪个|选哪个)/i;
const OFFER = /(要不要我|需要我|要我|would you like me to|do you want me to|should i|may i)/i;
const SECOND_PERSON = /(你|您|你们|\byou\b|\byour\b)/i;
const UNLANDED = /(没有改|没改|没有提交|没提交|未提交|没有执行|未执行|没执行|只出方案|只写了方案|方案还没|确认后我再|你确认我就|没有替你|还没改)/;
const CLOSING_DEFERRAL = /(等你下次|等你需要|下次需要|有需要再|随时)/;
const INFORMATIONAL = /(需要你(留意|注意|知道|了解)|提醒你|供你参考|仅供参考|告知你)/;
const STATUS_REPORT = /(已落地|已验证|已生效|已修复|已提交|已合并|已完成|测试通过|改动尚未|已上线|部署完成)/;
const OPTIONAL_FOLLOWUP = /((要我|需要我|要不要我|如需)[^。！？!?]{0,40}(告诉我|你说一声|即可|就行)|(告诉我|你说一声)(即可|就行))/;
const CONDITIONAL_WANT = /(如果|若|万一|要是)[^。！？!?]{0,20}(想|只想|需要|希望|倾向|顺便|也可以)/;
const DEFER = /(确认后我|确认[^。！？!?]{0,20}后我|我就|我再|你定|你先定|你来定|由你决定|等你决定|after your confirmation|once you confirm)/i;
const INSTRUCTION = /(点确认|确认框|看日志|查看日志|执行脚本|跑一次|重试|再跑|按提示|点击|打开|重启|切换到|进入)/i;
const DATA_TAIL = /^(\||\{|\[)/;

const MAX_EVIDENCE = 160;

function stripQuotes(text) {
  return text
    .replace(/「[^」]*」/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/"[^"]*"/g, ' ')
    .replace(/'[^']*'/g, ' ')
    .replace(/【[^】]*】/g, ' ');
}

function normalizeText(text) {
  return stripQuotes(String(text || ''))
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitSentences(text) {
  return text.split(/(?<=[。！？!?；;])\s*/).map(sentence => sentence.trim()).filter(Boolean);
}

function pickAskSentence(sentences, paragraph) {
  const last = sentences.length === 0 ? paragraph : sentences[sentences.length - 1];
  if (last === '') return last;
  if (endsQuestion(last) || CONFIRM_REQUEST.test(last) || BLOCKING.test(last)
    || DIRECT_ASK.test(last) || OFFER.test(last)) return last;
  const previous = sentences[sentences.length - 2];
  if (previous !== undefined && endsQuestion(previous) && last.length <= 80
    && (CHOICE.test(previous) || SECOND_PERSON.test(previous) || OFFER.test(previous))) {
    return previous;
  }
  return last;
}

function sentenceContext(text) {
  const normalized = normalizeText(text);
  const paragraphs = normalized.split(/\n\s*\n/).filter(Boolean);
  const paragraph = paragraphs.length === 0 ? '' : paragraphs[paragraphs.length - 1];
  const sentences = splitSentences(paragraph);
  const ask = pickAskSentence(sentences, paragraph);
  const last = sentences.length === 0 ? paragraph : sentences[sentences.length - 1];
  const context = sentences.slice(-2).join(' ');
  return { paragraph, ask, last, context };
}

function evidenceOf(text) {
  return normalizeText(text).slice(-MAX_EVIDENCE);
}

function endsQuestion(sentence) {
  return /[?？]\s*$/.test(sentence);
}

function scoreOf(last, context, frame, hasSecondPerson) {
  let score = 0;
  if (endsQuestion(last)) score += 3;
  if (frame !== null) score += 3;
  if (hasSecondPerson) score += 1;
  if (CHOICE.test(last)) score += 1;
  if (DEFER.test(last)) score += 2;
  if (DIRECT_ASK.test(last)) score += 1;
  if (last.length <= 120) score += 1;
  if (DELIVERED.test(context) && OPTIONAL.test(context)) score -= 5;
  if (CONDITIONAL.test(context) && OPTIONAL.test(context)) score -= 5;
  if (RHETORICAL.test(context) && !hasSecondPerson) score -= 5;
  return score;
}

/**
 * Decide whether the last assistant text is a blocking decision request.
 * Only the final sentence may carry the ask; the previous sentence is used for
 * delivery/conditional context. This keeps UI instructions that merely mention
 * 确认 / 还是 out of the queue.
 * Returns `{ blocking, score, rule, evidence }`.
 */
export function scoreBlockingQuestion(text) {
  const { paragraph, ask, last, context } = sentenceContext(text);
  const evidence = evidenceOf(ask || paragraph);
  const hasSecondPerson = SECOND_PERSON.test(ask);

  if (paragraph === '' || last === '' || ask === '') return { blocking: false, score: 0, rule: 'empty', evidence };
  if (PURE_CLOSE.test(paragraph)) return { blocking: false, score: 0, rule: 'closed', evidence };
  if (DELIVERED.test(context) && CLOSING_DEFERRAL.test(context)) {
    return { blocking: false, score: 0, rule: 'delivered-closing', evidence };
  }
  if (DELIVERED.test(context) && OPTIONAL.test(context)) {
    return { blocking: false, score: 0, rule: 'delivered-optional', evidence };
  }
  if (CONDITIONAL.test(context) && OPTIONAL.test(context)) {
    return { blocking: false, score: 0, rule: 'conditional-optional', evidence };
  }
  if (CONDITIONAL_START.test(last) && !endsQuestion(last)) {
    return { blocking: false, score: 0, rule: 'conditional-instruction', evidence };
  }
  if (INFORMATIONAL.test(context) && !endsQuestion(last)) {
    return { blocking: false, score: 0, rule: 'informational', evidence };
  }
  if (OPTIONAL_FOLLOWUP.test(last) && !endsQuestion(last)) {
    return { blocking: false, score: 0, rule: 'optional-followup', evidence };
  }
  if (STATUS_REPORT.test(paragraph) && /(你说一声|告诉我|要我|需要我)/.test(last) && !endsQuestion(last)) {
    return { blocking: false, score: 0, rule: 'status-report', evidence };
  }
  if (CONDITIONAL_WANT.test(last) && !endsQuestion(last)) {
    return { blocking: false, score: 0, rule: 'conditional-offer', evidence };
  }
  if (/(即可|就行|就可以了)\s*[。.!！]?$/.test(last) && !DIRECT_REQUEST.test(last)) {
    return { blocking: false, score: 0, rule: 'instruction-tail', evidence };
  }
  if (INSTRUCTION.test(last) && !endsQuestion(last) && !DIRECT_REQUEST.test(last)) {
    return { blocking: false, score: 0, rule: 'instruction', evidence };
  }
  if (CONDITIONAL.test(context) && OFFER.test(context)
    && !CONFIRM_REQUEST.test(context) && !CHOICE.test(context) && !BLOCKING.test(context)) {
    return { blocking: false, score: 0, rule: 'conditional-offer', evidence };
  }
  if (RHETORICAL.test(context) && !hasSecondPerson) {
    return { blocking: false, score: 0, rule: 'rhetorical', evidence };
  }
  if (DATA_TAIL.test(last)) {
    return { blocking: false, score: 0, rule: 'data-tail', evidence };
  }

  let frame = null;
  if (CONFIRM_REQUEST.test(ask)
    && (DEFER.test(ask) || hasSecondPerson || (endsQuestion(ask) && CHOICE.test(ask)))) {
    frame = 'confirm';
  } else if (APPROVAL_ASK.test(ask) && endsQuestion(ask)) {
    frame = 'confirm';
  } else if (CHOICE.test(ask)
    && (endsQuestion(ask) || /(你选|你定|哪个|选一个|要哪)/.test(ask))) {
    frame = 'choice';
  } else if (BLOCKING.test(ask) && !CONDITIONAL_START.test(ask)) {
    frame = 'blocking';
  } else if (DIRECT_ASK.test(ask)) {
    frame = 'direct-ask';
  } else if (OFFER.test(ask) && endsQuestion(ask) && !OPTIONAL.test(ask)) {
    frame = 'offer';
  } else if (endsQuestion(ask) && hasSecondPerson) {
    frame = 'question';
  }

  if (frame === null) return { blocking: false, score: 0, rule: 'no-frame', evidence };

  const score = scoreOf(ask, context, frame, hasSecondPerson);
  return { blocking: score >= 5, score, rule: frame, evidence };
}

function hardLoop(kind, reason, since, baseline, evidence, soft) {
  return {
    kind,
    reason,
    since: typeof since === 'number' && Number.isFinite(since) ? since : Date.now(),
    baseline,
    evidence: evidence || '',
    soft: soft === true,
    rank: kind === 'manual' ? 0 : kind === 'interrupted' ? 2 : kind === 'goal' ? 3 : 1,
  };
}

function baselineOf(session, openLoop) {
  return {
    turn: openLoop?.turn ?? 0,
    lastUserAt: openLoop?.lastUserAt ?? session.updatedAt ?? 0,
    lastAssistantAt: openLoop?.lastAssistantAt ?? 0,
    lastAssistantSeq: openLoop?.lastAssistantSeq ?? -1,
  };
}

function pendingInbox(inbox) {
  if (inbox === null || typeof inbox !== 'object') return 0;
  const nextTurn = Array.isArray(inbox['next-turn']) ? inbox['next-turn'].length : 0;
  const nextStep = Array.isArray(inbox['next-step']) ? inbox['next-step'].length : 0;
  return nextTurn + nextStep;
}

function activeQuestions(userQuestions) {
  if (userQuestions === null || typeof userQuestions !== 'object') return 0;
  const active = userQuestions.active;
  return Array.isArray(active) ? active.length : 0;
}

function goalPhase(goal) {
  return goal !== null && typeof goal === 'object' && goal.goal !== null && typeof goal.goal === 'object'
    ? goal.goal.phase
    : undefined;
}

function goalUpdatedAt(goal) {
  return goal !== null && typeof goal === 'object' && typeof goal.updatedAt === 'number'
    ? goal.updatedAt
    : undefined;
}

/**
 * Classify one session.
 * @param {object} input
 * @param {object} input.session - client SessionSummary (or a minimal equivalent)
 * @param {object|undefined} input.status - useSessionStatus entry
 * @param {object|undefined} input.projections - summary projection values
 * @param {object|undefined} input.manual - local manual-open entry
 * @param {number} input.now
 */
export function classifyOpenLoop(input) {
  const { session, status, projections, manual, now = Date.now() } = input;
  if (session === undefined || session === null) return undefined;
  if (session.blank === true) return undefined;
  if (session.origin === 'subagent') return undefined;

  const p = projections ?? session.projectionValues ?? {};
  const openLoop = p.openLoop;
  const baseline = baselineOf(session, openLoop);
  const evidence = openLoop?.tail ?? '';

  const pending = status?.pendingInteraction;
  if (pending !== undefined && pending !== null) {
    const kind = pending.kind === 'approval' ? 'approval' : pending.kind === 'plan-review' ? 'plan-review' : 'question';
    return hardLoop('decision', 'live-' + kind, openLoop?.lastAssistantAt ?? session.updatedAt ?? now, baseline, evidence, false);
  }

  if (activeQuestions(p.userQuestions) > 0) {
    return hardLoop('decision', 'question', openLoop?.lastAssistantAt ?? session.updatedAt ?? now, baseline, evidence, false);
  }

  // A running turn is not waiting on the user, but the user asked to see it in
  // the queue. Keep it out of the conversation dock; only the sidebar lists it.
  // A running turn with no output for the grace period is more likely stuck,
  // so it sorts near interrupted instead of behind all fresh work.
  if (session.running === true || status?.running === true) {
    const runningSince = session.updatedAt ?? openLoop?.lastAssistantAt ?? now;
    return {
      kind: 'running',
      reason: 'running',
      since: runningSince,
      baseline,
      evidence: '',
      soft: false,
      rank: 2,
      dock: false,
    };
  }

  if (p.conversationContinuation !== undefined && p.conversationContinuation !== null) {
    return hardLoop('interrupted', 'failed-turn', openLoop?.endedAt ?? openLoop?.lastAssistantAt ?? session.updatedAt ?? now, baseline, evidence, false);
  }

  if (pendingInbox(p.inbox) > 0) {
    return hardLoop('interrupted', 'queued-input', openLoop?.lastAssistantAt ?? session.updatedAt ?? now, baseline, evidence, false);
  }

  if (openLoop !== undefined && openLoop !== null) {
    // A closed turn that ended in error/aborted is an interrupted run. Limit
    // it to the same 3-day window as soft asks so old failures do not rebuild
    // the wall of history the user just cleaned up.
    if (openLoop.turnEnd === 'error' || openLoop.turnEnd === 'aborted') {
      const at = openLoop.endedAt ?? openLoop.lastAssistantAt ?? now;
      if (now - at <= INTERRUPT_WINDOW_MS) {
        return hardLoop('interrupted', 'turn-' + openLoop.turnEnd, at, baseline, evidence, false);
      }
    }
    // An open turn while the session is not running is a likely crash or
    // forced stop. Require a grace period so a client that briefly sees
    // running=false during a live turn cannot trigger an immediate prompt.
    if (openLoop.turnEnd === null && openLoop.lastRole === 'assistant'
      && typeof openLoop.lastAssistantAt === 'number'
      && now - openLoop.lastAssistantAt >= INTERRUPT_GRACE_MS) {
      return hardLoop('interrupted', 'turn-open', openLoop.lastAssistantAt, baseline, evidence, false);
    }
  }

  const phase = goalPhase(p.goal);
  if (phase === 'active' || phase === 'blocked') {
    return hardLoop('goal', 'goal-' + phase, goalUpdatedAt(p.goal) ?? session.updatedAt ?? now, baseline, evidence, false);
  }

  if (openLoop !== undefined && openLoop !== null
    && openLoop.turnEnd === 'completed' && openLoop.lastRole === 'assistant' && openLoop.interrupted !== true) {
    const scored = scoreBlockingQuestion(openLoop.tail);
    if (scored.blocking) {
      const unlanded = openLoop.wrote !== true && UNLANDED.test(openLoop.tail);
      return {
        kind: unlanded ? 'unlanded' : 'decision',
        reason: unlanded ? 'unlanded-ask' : 'soft-ask',
        since: openLoop.lastAssistantAt ?? now,
        baseline,
        evidence: scored.evidence,
        soft: true,
        rule: scored.rule,
        score: scored.score,
        rank: unlanded ? 1 : 1,
      };
    }
  }

  if (manual !== undefined && manual !== null) {
    const manualSince = typeof manual.manualOpenAt === 'number' ? manual.manualOpenAt : now;
    const manualBaseline = manual.baseline ?? baseline;
    if ((session.updatedAt ?? 0) <= (manualBaseline.lastUserAt ?? 0)) {
      return hardLoop('manual', 'manual', manualSince, manualBaseline, '', false);
    }
  }

  return undefined;
}

export function softQuietMs() {
  return SOFT_QUIET_MS;
}

/**
 * Whether a soft ask is old enough to surface, and not too old. Hard/manual
 * loops are always visible; this only gates inferred questions.
 */
export function isSoftLoopVisible(loop, now = Date.now()) {
  if (loop === undefined || loop === null || loop.soft !== true) return true;
  const age = now - loop.since;
  return age >= SOFT_QUIET_MS && age <= SOFT_EXPIRY_MS;
}

export function isSoftLoop(loop) {
  return loop?.soft === true;
}

export function compareLoops(left, right) {
  if (left.rank !== right.rank) return left.rank - right.rank;
  // Newest first within a priority bucket: a freshly stuck conversation is
  // more actionable than a two-day-old one, especially with only three rows.
  return right.since - left.since;
}

export function loopBaseline(loop) {
  return loop?.baseline ?? { turn: 0, lastUserAt: 0, lastAssistantAt: 0, lastAssistantSeq: -1 };
}
