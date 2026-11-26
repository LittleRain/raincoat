/**
 * Pure fold for the `openLoop` session projection.
 *
 * The host half registers this unit with `ctx.sessionProjections`; the client
 * reads the summary view. Keep this module free of DSH/cordis imports so it is
 * unit-testable with plain Node.
 */

const TAIL_LIMIT = 240;
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch']);

function stripCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
}

function tailOf(content) {
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      text += (text === '' ? '' : '\n') + block.text;
    }
  }
  return stripCode(text).replace(/\s+/g, ' ').trim().slice(-TAIL_LIMIT);
}

function isStringOrNull(value) {
  return value === null || typeof value === 'string';
}

function isNumberOrNull(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isOpenLoopState(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!Number.isSafeInteger(value.inheritedEventCount) || value.inheritedEventCount < 0) return false;
  if (!Number.isSafeInteger(value.turn) || value.turn < 0) return false;
  if (!Number.isSafeInteger(value.lastAssistantSeq) || value.lastAssistantSeq < -1) return false;
  if (!['none', 'user', 'assistant'].includes(value.lastRole)) return false;
  if (typeof value.tail !== 'string' || value.tail.length > TAIL_LIMIT) return false;
  if (typeof value.interrupted !== 'boolean' || typeof value.wrote !== 'boolean') return false;
  if (!Number.isSafeInteger(value.todoOpen) || value.todoOpen < 0) return false;
  if (!isNumberOrNull(value.lastUserAt) || !isNumberOrNull(value.lastAssistantAt)) return false;
  if (!isNumberOrNull(value.endedAt)) return false;
  if (!isStringOrNull(value.turnEnd)) return false;
  if (!isStringOrNull(value.turnEndError)) return false;
  return true;
}

function isOpenLoopView(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.v !== 1) return false;
  return isOpenLoopState({
    inheritedEventCount: 0,
    ...value,
    turnEndError: value.turnEndError ?? null,
  });
}

/** Zod-like schema accepted by the projection registry (`parse` is the only runtime contract). */
export const openLoopStateSchema = {
  parse(value) {
    if (!isOpenLoopState(value)) throw new Error('invalid openLoop projection state');
    return value;
  },
};

export const openLoopViewSchema = {
  parse(value) {
    if (!isOpenLoopView(value)) throw new Error('invalid openLoop projection view');
    return value;
  },
};

export function createOpenLoopState(_header, inheritedEventCount) {
  return {
    inheritedEventCount: Number(inheritedEventCount) || 0,
    turn: 0,
    lastAssistantSeq: -1,
    lastRole: 'none',
    tail: '',
    interrupted: false,
    lastUserAt: null,
    lastAssistantAt: null,
    turnEnd: null,
    turnEndError: null,
    wrote: false,
    todoOpen: 0,
    endedAt: null,
  };
}

export function toOpenLoopView(state) {
  return {
    v: 1,
    turn: state.turn,
    lastAssistantSeq: state.lastAssistantSeq,
    lastRole: state.lastRole,
    tail: state.tail,
    interrupted: state.interrupted,
    lastUserAt: state.lastUserAt,
    lastAssistantAt: state.lastAssistantAt,
    turnEnd: state.turnEnd,
    turnEndError: state.turnEndError,
    wrote: state.wrote,
    todoOpen: state.todoOpen,
    endedAt: state.endedAt,
  };
}

export function applyOpenLoopEvent(state, event) {
  if (event.seq < state.inheritedEventCount) return state;
  switch (event.type) {
    case 'turn/start':
      return {
        ...state,
        turn: event.data.turn,
        lastAssistantSeq: -1,
        lastRole: 'none',
        tail: '',
        interrupted: false,
        turnEnd: null,
        turnEndError: null,
        wrote: false,
        todoOpen: 0,
        endedAt: null,
      };
    case 'user/message': {
      if (event.data.source?.kind !== 'user') return state;
      return {
        ...state,
        lastUserAt: event.time,
        lastRole: 'user',
        tail: '',
        interrupted: false,
      };
    }
    case 'assistant/message': {
      const message = event.data.message;
      const tail = tailOf(message?.content);
      return {
        ...state,
        lastAssistantSeq: event.seq,
        lastAssistantAt: event.time,
        lastRole: 'assistant',
        interrupted: event.data.interrupted === true,
        ...(tail === '' ? {} : { tail }),
      };
    }
    case 'tool/call': {
      if (!WRITE_TOOLS.has(event.data.name) || state.wrote) return state;
      return { ...state, wrote: true };
    }
    case 'turn/end': {
      const reason = event.data.reason ?? {};
      return {
        ...state,
        turnEnd: typeof reason.kind === 'string' ? reason.kind : 'completed',
        turnEndError: reason.error?.code ?? null,
        endedAt: event.time,
      };
    }
    case 'todo/write': {
      const todos = Array.isArray(event.data.todos) ? event.data.todos : [];
      return { ...state, todoOpen: todos.filter(todo => todo.status !== 'completed').length };
    }
    default:
      return state;
  }
}
