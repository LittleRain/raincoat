/**
 * Browser half for the open-loop section and its in-conversation bar.
 *
 * This file is inlined into the patched ui-workspace bundle, after
 * open-loop.js and open-loop-store.js. It may use the bundle-local `react`,
 * `react_jsx_runtime`, `NS`, and the functions from the preceding modules.
 * Keep it import-free and JSX-free.
 */

const OPEN_LOOP_EMPTY_STATUS = new Map();
const OPEN_LOOP_BAR_STYLE = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flexWrap: 'nowrap',
  gap: '8px',
  width: '100%',
  maxWidth: 'min(100%, var(--dsh-chat-content-width, 742px))',
  height: '36px',
  alignSelf: 'center',
  boxSizing: 'border-box',
  margin: '2px auto 0',
  padding: '0 10px 0 12px',
  border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.28))',
  borderRadius: '8px',
  background: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,.08))',
  color: 'var(--dsw-alias-text-secondary, inherit)',
  fontSize: '12px',
  lineHeight: '18px',
};
const OPEN_LOOP_MAIN_STYLE = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  flex: '1 1 auto',
  minWidth: '0',
};
const OPEN_LOOP_DOT_STYLE = {
  width: '6px',
  height: '6px',
  borderRadius: '50%',
  flex: 'none',
};
const OPEN_LOOP_TITLE_STYLE = {
  whiteSpace: 'nowrap',
  flex: 'none',
  fontWeight: '500',
  color: 'var(--dsw-alias-text-primary, inherit)',
};
const OPEN_LOOP_EVIDENCE_STYLE = {
  flex: '1 1 auto',
  minWidth: '0',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  border: '0',
  background: 'transparent',
  color: 'var(--dsw-alias-text-secondary, inherit)',
  cursor: 'pointer',
  font: 'inherit',
  padding: '0',
  textAlign: 'left',
};
const OPEN_LOOP_ACTIONS_STYLE = {
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
  flex: 'none',
};
const OPEN_LOOP_ICON_STYLE = {
  width: '24px',
  height: '24px',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: '0',
  borderRadius: '6px',
  background: 'transparent',
  color: 'var(--dsw-alias-text-secondary, inherit)',
  cursor: 'pointer',
  font: 'inherit',
  fontSize: '13px',
  lineHeight: '1',
  padding: '0',
};
const OPEN_LOOP_SEP_STYLE = {
  width: '1px',
  height: '14px',
  flex: 'none',
  background: 'var(--dsw-alias-border-subtle, rgba(127,127,127,.3))',
};
const OPEN_LOOP_PRIMARY_STYLE = {
  height: '24px',
  padding: '0 9px',
  border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.3))',
  borderRadius: '6px',
  background: 'var(--dsw-alias-bg-primary, transparent)',
  color: 'var(--dsw-alias-text-primary, inherit)',
  cursor: 'pointer',
  font: 'inherit',
  fontWeight: '500',
  whiteSpace: 'nowrap',
};
const OPEN_LOOP_WHY_STYLE = {
  position: 'absolute',
  bottom: 'calc(100% + 6px)',
  left: '0',
  zIndex: '20',
  width: 'max-content',
  maxWidth: '420px',
  maxHeight: '220px',
  overflow: 'auto',
  boxSizing: 'border-box',
  padding: '8px 10px',
  border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.28))',
  borderRadius: '8px',
  background: 'var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-primary, #fff))',
  boxShadow: '0 8px 24px rgba(0,0,0,.16)',
  color: 'var(--dsw-alias-text-secondary, inherit)',
  fontSize: '12px',
  lineHeight: '18px',
  whiteSpace: 'pre-wrap',
};
const OPEN_LOOP_CHIP_STYLE = {
  height: '22px',
  padding: '0 7px',
  border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.3))',
  borderRadius: '999px',
  background: 'transparent',
  color: 'var(--dsw-alias-text-secondary, inherit)',
  cursor: 'pointer',
  font: 'inherit',
  whiteSpace: 'nowrap',
};
const OPEN_LOOP_MENU_STYLE = {
  display: 'block',
  width: '100%',
  border: 0,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  font: 'inherit',
  padding: '5px 10px',
  textAlign: 'left',
};
const OPEN_LOOP_FALLBACK = {
  'openLoop.section': '待收尾 · {n}',
  'openLoop.short.decision': '等你决定',
  'openLoop.short.unlanded': '方案未落地',
  'openLoop.short.interrupted': '任务中断',
  'openLoop.short.goal': '目标未完成',
  'openLoop.short.manual': '手动待收尾',
  'openLoop.short.running': '执行中',
  'openLoop.running': '执行中',
  'openLoop.decision': '待定',
  'openLoop.unlanded': '未落地',
  'openLoop.interrupted': '中断',
  'openLoop.goal': '目标',
  'openLoop.manual': '手动',
  'openLoop.close': '标记收尾',
  'openLoop.accurate': '准确',
  'openLoop.accurateDone': '已确认',
  'openLoop.accurateAria': '判定准确',
  'openLoop.wrong': '误报',
  'openLoop.wrongAria': '误报并移出',
  'openLoop.wrong.polite': '客套提议',
  'openLoop.wrong.notDecision': '不是待决',
  'openLoop.wrong.other': '其他',
  'openLoop.cancelManual': '取消标记',
  'openLoop.undo': '撤销',
  'openLoop.closed': '已收尾',
  'openLoop.wrongDone': '已标记误报',
  'openLoop.manualRemoved': '已取消标记',
  'openLoop.manualAdd': '标记为未收尾',
  'openLoop.why': '为什么？',
  'openLoop.whyAria': '查看判定依据',
  'openLoop.whyRule': '判定规则',
  'openLoop.whyEvidence': '依据',
  'openLoop.age.minutes': '{n} 分钟',
  'openLoop.age.hours': '{n} 小时',
  'openLoop.age.days': '{n} 天',
};

function installOpenLoopStyles() {
  if (typeof document === 'undefined' || document.getElementById('dsh-open-loop-styles') !== null) return;
  const style = document.createElement('style');
  style.id = 'dsh-open-loop-styles';
  style.textContent = `
.dsh-ol-icon { opacity: .6; }
.dsh-ol-icon:hover, .dsh-ol-icon:focus-visible { opacity: 1; background: var(--dsw-alias-bg-hover, rgba(127,127,127,.12)); }
.dsh-ol-icon[aria-pressed="true"] { opacity: 1; color: var(--dsw-alias-success, #16a34a); }
.dsh-ol-icon:disabled { cursor: default; opacity: 1; }
.dsh-ol-primary:hover { background: var(--dsw-alias-bg-secondary, rgba(127,127,127,.1)); }
.dsh-ol-evidence:hover { text-decoration: underline; }
.dsh-ol-chip:hover { background: var(--dsw-alias-bg-hover, rgba(127,127,127,.12)); }
.dsh-ol-primary:focus-visible, .dsh-ol-evidence:focus-visible, .dsh-ol-chip:focus-visible, .dsh-ol-icon:focus-visible {
  outline: 2px solid var(--dsw-alias-accent, #2563eb);
  outline-offset: 2px;
}`;
  document.head.append(style);
}

function openLoopT(propsT) {
  const fallback = (key, params) => {
    const template = OPEN_LOOP_FALLBACK[key] ?? key;
    if (params === undefined) return template;
    return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
  };
  if (typeof propsT !== 'function') return fallback;
  return (key, params) => {
    const value = propsT(key, params);
    return value === undefined || value === key ? fallback(key, params) : value;
  };
}

function useOpenLoopVersion() {
  return react.useSyncExternalStore(openLoopStore.subscribe, openLoopStore.getVersion);
}

function openLoopSessionFor(session, projections, manual) {
  const openLoop = projections.openLoop;
  return {
    id: session.sessionId,
    blank: session.blank,
    running: session.running,
    origin: undefined,
    updatedAt: openLoop?.lastUserAt ?? manual?.baseline?.lastUserAt ?? 0,
    projectionValues: projections,
  };
}

function OpenLoopDock(props) {
  const { session, useProjection, useSessionStatus, t } = props;
  const tr = openLoopT(t);
  const readProjection = typeof useProjection === 'function' ? useProjection : () => undefined;
  const readStatuses = typeof useSessionStatus === 'function' ? useSessionStatus : null;
  useOpenLoopVersion();
  const statuses = readStatuses === null ? OPEN_LOOP_EMPTY_STATUS : readStatuses(snapshot => snapshot);
  const openLoop = readProjection('openLoop');
  const projections = {
    openLoop,
    goal: readProjection('goal'),
    inbox: readProjection('inbox'),
    conversationContinuation: readProjection('conversationContinuation'),
    userQuestions: readProjection('userQuestions'),
  };
  const manual = openLoopStore.getManual(session.sessionId);
  const status = statuses.get(session.sessionId);
  const loop = classifyOpenLoop({
    session: openLoopSessionFor(session, projections, manual),
    status,
    projections,
    manual,
    now: Date.now(),
  });
  const suppressed = loop !== undefined && openLoopStore.isSuppressed(session.sessionId, loop);
  const visible = loop !== undefined && !suppressed && loop.dock !== false && isSoftLoopVisible(loop, Date.now());
  const accurate = loop !== undefined && openLoopStore.isAccurate(session.sessionId, loop.baseline.turn);
  const [undo, setUndo] = react.useState(null);
  const [whyOpen, setWhyOpen] = react.useState(false);
  const barRef = react.useRef(null);
  const timer = react.useRef(undefined);

  react.useEffect(() => () => {
    if (timer.current !== undefined) clearTimeout(timer.current);
  }, []);

  react.useEffect(() => {
    setWhyOpen(false);
    setUndo(null);
    if (timer.current !== undefined) clearTimeout(timer.current);
  }, [session.sessionId]);

  react.useEffect(() => {
    if (loop !== undefined) setWhyOpen(false);
  }, [loop?.baseline?.turn, loop?.reason]);

  react.useEffect(() => {
    if (!whyOpen || typeof document === 'undefined') return undefined;
    const onDown = event => {
      if (barRef.current !== null && !barRef.current.contains(event.target)) setWhyOpen(false);
    };
    const onKey = event => {
      if (event.key === 'Escape') setWhyOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [whyOpen]);

  function rememberUndo(kind, extra) {
    setUndo({ at: Date.now(), kind, ...extra });
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => setUndo(null), 6000);
  }

  function undoAction() {
    if (undo === null) return;
    if (undo.kind === 'manual' && undo.manualEntry !== undefined) {
      openLoopStore.restoreManual(session.sessionId, undo.manualEntry);
    } else {
      openLoopStore.undo(session.sessionId);
    }
    setUndo(null);
    if (timer.current !== undefined) clearTimeout(timer.current);
  }

  if (!visible && undo === null) return null;

  if (!visible && undo !== null) {
    const chips = undo.kind === 'wrong'
      ? ['polite', 'not-decision'].map(reason => react.createElement(
        'button',
        {
          key: reason,
          type: 'button',
          className: 'dsh-ol-chip',
          style: { ...OPEN_LOOP_CHIP_STYLE, ...(undo.reason === reason ? { background: 'var(--dsw-alias-bg-hover, rgba(127,127,127,.14))' } : {}) },
          'aria-pressed': undo.reason === reason,
          onClick: () => {
            openLoopStore.updateWrongReason(session.sessionId, reason);
            setUndo(current => current === null ? current : ({ ...current, reason }));
          },
        },
        reason === 'polite' ? tr('openLoop.wrong.polite') : tr('openLoop.wrong.notDecision'),
      ))
      : [];
    return react.createElement(
      'div',
      {
        style: { ...OPEN_LOOP_BAR_STYLE, justifyContent: 'space-between' },
        role: 'status',
        'aria-live': 'polite',
        onMouseEnter: () => {
          if (timer.current !== undefined) {
            clearTimeout(timer.current);
            timer.current = undefined;
          }
        },
        onMouseLeave: () => {
          if (undo !== null) {
            if (timer.current !== undefined) clearTimeout(timer.current);
            timer.current = setTimeout(() => setUndo(null), 4000);
          }
        },
      },
      react.createElement(
        'div',
        { style: OPEN_LOOP_MAIN_STYLE },
        react.createElement('span', { style: OPEN_LOOP_TITLE_STYLE },
          undo.kind === 'wrong'
            ? tr('openLoop.wrongDone')
            : undo.kind === 'manual'
              ? tr('openLoop.manualRemoved')
              : tr('openLoop.closed')),
        ...chips,
      ),
      react.createElement(
        'button',
        { type: 'button', className: 'dsh-ol-primary', style: OPEN_LOOP_PRIMARY_STYLE, onClick: undoAction },
        tr('openLoop.undo'),
      ),
    );
  }

  const age = timeLabel(loop.since, Date.now(), t);
  const shortLabel = tr(`openLoop.short.${loop.kind}`);
  const evidence = loop.evidence ?? '';
  const evidenceLabel = evidence === '' ? tr('openLoop.why') : `「${evidence.length > 80 ? `${evidence.slice(0, 79)}…` : evidence}」`;
  const dotColor = {
    decision: 'var(--dsw-alias-warning, #d97706)',
    unlanded: 'var(--dsw-alias-warning, #d97706)',
    interrupted: 'var(--dsw-alias-error, #dc2626)',
    goal: 'var(--dsw-alias-info, #2563eb)',
    manual: 'var(--dsw-alias-text-tertiary, #6b7280)',
  }[loop.kind] ?? 'var(--dsw-alias-warning, #d97706)';

  function close() {
    openLoopStore.close(session.sessionId, loop);
    rememberUndo('closed');
  }

  function markWrong() {
    openLoopStore.wrong(session.sessionId, loop, 'other');
    rememberUndo('wrong', { reason: 'other' });
  }

  function cancelManual() {
    const entry = openLoopStore.cancelManual(session.sessionId);
    rememberUndo('manual', { manualEntry: entry });
  }

  const actions = [];
  if (loop.kind === 'manual') {
    actions.push(react.createElement(
      'button',
      { key: 'cancel', type: 'button', className: 'dsh-ol-primary', style: OPEN_LOOP_PRIMARY_STYLE, onClick: cancelManual },
      tr('openLoop.cancelManual'),
    ));
  } else {
    actions.push(react.createElement(
      'button',
      {
        key: 'accurate',
        type: 'button',
        className: 'dsh-ol-icon',
        style: OPEN_LOOP_ICON_STYLE,
        title: tr('openLoop.accurateAria'),
        'aria-label': tr('openLoop.accurateAria'),
        'aria-pressed': accurate,
        disabled: accurate,
        onClick: () => openLoopStore.accurate(session.sessionId, loop),
      },
      '\u2713',
    ));
    actions.push(react.createElement(
      'button',
      {
        key: 'wrong',
        type: 'button',
        className: 'dsh-ol-icon',
        style: OPEN_LOOP_ICON_STYLE,
        title: tr('openLoop.wrongAria'),
        'aria-label': tr('openLoop.wrongAria'),
        onClick: markWrong,
      },
      '\u2717',
    ));
    actions.push(react.createElement('span', { key: 'sep', style: OPEN_LOOP_SEP_STYLE }));
    actions.push(react.createElement(
      'button',
      { key: 'close', type: 'button', className: 'dsh-ol-primary', style: OPEN_LOOP_PRIMARY_STYLE, onClick: close },
      tr('openLoop.close'),
    ));
  }

  const why = loop.kind === 'manual' ? null : react.createElement(
    'div',
    { style: OPEN_LOOP_WHY_STYLE, role: 'dialog', 'aria-label': tr('openLoop.whyAria') },
    react.createElement('div', null,
      react.createElement('strong', null, `${tr('openLoop.whyRule')}: `),
      loop.rule ?? loop.reason ?? 'openLoop',
    ),
    react.createElement('div', { style: { marginTop: '4px' } },
      react.createElement('strong', null, `${tr('openLoop.whyEvidence')}: `),
      evidence === '' ? '—' : evidence,
    ),
  );

  return react.createElement(
    'div',
    {
      ref: barRef,
      style: OPEN_LOOP_BAR_STYLE,
      role: 'group',
    },
    react.createElement(
      'div',
      { style: OPEN_LOOP_MAIN_STYLE },
      react.createElement('span', { style: { ...OPEN_LOOP_DOT_STYLE, background: dotColor }, 'aria-hidden': true }),
      react.createElement('span', { style: OPEN_LOOP_TITLE_STYLE }, `${shortLabel} · ${age}`),
      why === null ? null : react.createElement(
        'button',
        {
          type: 'button',
          className: 'dsh-ol-evidence',
          style: OPEN_LOOP_EVIDENCE_STYLE,
          title: tr('openLoop.whyAria'),
          'aria-label': tr('openLoop.whyAria'),
          'aria-expanded': whyOpen,
          onClick: () => setWhyOpen(value => !value),
        },
        evidenceLabel,
      ),
    ),
    react.createElement('div', { style: OPEN_LOOP_ACTIONS_STYLE }, ...actions),
    whyOpen ? why : null,
  );
}

let openLoopUiCtx;
let openLoopUiSessions;

function OpenLoopMenuItem(props) {
  const id = props?.sessionId;
  if (typeof id !== 'string' || openLoopUiSessions === undefined) return null;
  const session = openLoopUiSessions.list.getSnapshot().byId[id];
  if (session === undefined || session.blank === true || session.running === true || session.origin === 'subagent') return null;
  const status = openLoopUiCtx?.uiSession?.sessionStatus?.getSnapshot?.().get(id);
  const manual = openLoopStore.getManual(id);
  const loop = classifyOpenLoop({
    session,
    status,
    projections: session.projectionValues,
    manual,
    now: Date.now(),
  });
  const suppressed = loop !== undefined && openLoopStore.isSuppressed(id, loop);
  const active = loop !== undefined && !suppressed;
  const tr = openLoopT(props?.t);

  function closeMenu() {
    try {
      props?.hookContext?.[1]?.(false);
    } catch {
      /* the menu may already be closed */
    }
    try {
      props?.dismiss?.();
    } catch {
      /* optional */
    }
  }

  function item(key, label, action) {
    return react.createElement(
      'button',
      {
        key,
        type: 'button',
        role: 'menuitem',
        style: OPEN_LOOP_MENU_STYLE,
        onClick: event => {
          event.preventDefault();
          event.stopPropagation();
          action();
          closeMenu();
        },
      },
      label,
    );
  }

  const buttons = [];
  if (active) {
    if (loop.kind === 'manual') {
      buttons.push(item('cancel', tr('openLoop.cancelManual'), () => openLoopStore.cancelManual(id)));
    } else {
      buttons.push(item('done', tr('openLoop.close'), () => openLoopStore.close(id, loop)));
      buttons.push(item('wrong', tr('openLoop.wrong'), () => openLoopStore.wrong(id, loop, 'other')));
    }
  } else {
    buttons.push(item('manual', tr('openLoop.manualAdd'), () => openLoopStore.manualOpen(id, session)));
  }

  return react.createElement(react.Fragment, null, ...buttons);
}

function installOpenLoopUi(ctx, sessions) {
  installOpenLoopStyles();
  openLoopUiCtx = ctx;
  openLoopUiSessions = sessions;
  if (typeof window !== 'undefined') {
    window.__dshOpenLoopDebug = () => {
      const list = sessions?.list?.getSnapshot?.();
      const statuses = ctx?.uiSession?.sessionStatus?.getSnapshot?.();
      const rows = (list?.ids ?? []).map(id => {
        const row = list.byId[id];
        const loop = classifyOpenLoop({
          session: row,
          status: statuses?.get?.(id),
          projections: row?.projectionValues,
          manual: openLoopStore.getManual(id),
          now: Date.now(),
        });
        return {
          id,
          title: row?.displayTitle,
          running: row?.running,
          keys: row?.projectionValues === undefined ? [] : Object.keys(row.projectionValues),
          loop: loop === undefined ? null : { kind: loop.kind, reason: loop.reason, soft: loop.soft === true, rule: loop.rule, score: loop.score, since: loop.since, evidence: loop.evidence, suppressed: openLoopStore.isSuppressed(id, loop) },
        };
      });
      return { installed: true, rows };
    };
  }
  try {
    if (ctx?.slots?.inject !== undefined) {
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock',
        id: 'open-loop',
        order: 5,
        locale: NS,
      }, OpenLoopDock));
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'open-loop',
        order: 300,
        locale: NS,
      }, OpenLoopMenuItem));
    }
  } catch (error) {
    try {
      ctx?.logger?.warn?.(`open-loop UI registration failed: ${String(error)}`);
    } catch {
      /* logging must not break the sidebar */
    }
  }
}
