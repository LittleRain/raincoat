/**
 * Injected prelude for the "Recent" and "待收尾" sidebar sections.
 *
 * `scripts/build.mjs` inlines this file verbatim into the patched copy of
 * @deepseek-ai/dsh-client-ui-workspace/lib/client.js, so it runs inside that
 * bundle's module scope and may call the module-local helpers that already
 * exist there: mainSessionId, sessionVisible, sessionNode.
 *
 * Keep this file plain ES2020 with no imports and no JSX.
 */
const RECENT_KEY = `__recent__`;
const RECENT_LIMIT = 8;
const OPENLOOP_KEY = `__openloop__`;
const OPENLOOP_LIMIT = 3;
const SYNTHETIC_LIMITS = { [RECENT_KEY]: RECENT_LIMIT, [OPENLOOP_KEY]: OPENLOOP_LIMIT };
const SYNTHETIC_BASELINES = { [RECENT_KEY]: RECENT_LIMIT, [OPENLOOP_KEY]: OPENLOOP_LIMIT };
const SYNTHETIC_KEY_SET = new Set([RECENT_KEY, OPENLOOP_KEY]);

function deriveRecentSection(list, rowState, statuses, pinned, archived, groupExpansion, exclude) {
  const current = mainSessionId(list);
  const items = [];
  for (const id of list.ids) {
    if (exclude !== undefined && exclude.has(id)) continue;
    const session = list.byId[id];
    if (session === undefined || session.blank) continue;
    if (!sessionVisible(session, current, archived, rowState.archivedFilter)) continue;
    items.push(session);
  }
  if (items.length === 0) return undefined;
  items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const top = items.slice(0, RECENT_LIMIT);
  return {
    key: RECENT_KEY,
    workspaceId: undefined,
    cwd: undefined,
    createdAt: undefined,
    label: `__recent__`,
    sessionCount: items.length,
    expanded: groupExpansion[RECENT_KEY] !== false,
    containsCurrent: false,
    sessions: top.map((session) => sessionNode(session, list, statuses, pinned, archived)),
  };
}

function deriveOpenLoopSection(list, rowState, statuses, pinned, archived, groupExpansion) {
  const current = mainSessionId(list);
  const now = Date.now();
  const items = [];
  for (const id of list.ids) {
    const session = list.byId[id];
    if (session === undefined || session.blank) continue;
    if (session.origin === 'subagent') continue;
    if (archived.has(id)) continue;
    if (!sessionVisible(session, current, archived, rowState.archivedFilter)) continue;
    const loop = classifyOpenLoop({
      session,
      status: statuses.get(id),
      projections: session.projectionValues,
      manual: openLoopStore.getManual(id),
      now,
    });
    if (loop === undefined) continue;
    if (openLoopStore.isSuppressed(id, loop)) continue;
    if (!isSoftLoopVisible(loop, now)) continue;
    items.push({ session, loop });
  }
  if (items.length === 0) return undefined;
  items.sort((left, right) => compareLoops(left.loop, right.loop));
  return {
    key: OPENLOOP_KEY,
    workspaceId: undefined,
    cwd: undefined,
    createdAt: undefined,
    label: `__openloop__`,
    sessionCount: items.length,
    expanded: groupExpansion[OPENLOOP_KEY] !== false,
    containsCurrent: false,
    sessions: items.map(({ session, loop }) => ({
      ...sessionNode(session, list, statuses, pinned, archived),
      openLoop: loop,
      updatedAt: loop.since,
    })),
  };
}

function withSections(groups, list, rowState, statuses, groupExpansion, manualOrder, nested, openLoopVersion) {
  // The version participates only through the memo dependencies; read it so
  // the parameter cannot be accidentally dropped by a future refactor.
  void openLoopVersion;
  // Hidden in manual ordering (the list is the user order) and in the workspace
  // tree (sessions already nest under their workspace).
  if (manualOrder === true || nested === true) return groups;
  if (list === undefined || list.ids.length === 0) return groups;
  const pinned = new Set(rowState.pinnedSessionIds);
  const archived = new Set(rowState.archivedSessionIds);
  const openLoop = deriveOpenLoopSection(list, rowState, statuses, pinned, archived, groupExpansion ?? {});
  // Running sessions stay in "Recent" too: a live turn should not disappear
  // from the normal list just because the lens also lists it.
  const excluded = new Set((openLoop?.sessions ?? []).filter(session => session.openLoop?.kind !== 'running').map(session => session.id));
  const recent = deriveRecentSection(list, rowState, statuses, pinned, archived, groupExpansion ?? {}, excluded);
  if (openLoop === undefined && recent === undefined) return groups;
  return [
    ...(openLoop === undefined ? [] : [openLoop]),
    ...(recent === undefined ? [] : [recent]),
    ...groups,
  ];
}

function withRecentSection(groups, list, rowState, statuses, groupExpansion, manualOrder, nested) {
  if (manualOrder === true || nested === true) return groups;
  if (list === undefined || list.ids.length === 0) return groups;
  const pinned = new Set(rowState.pinnedSessionIds);
  const archived = new Set(rowState.archivedSessionIds);
  const recent = deriveRecentSection(list, rowState, statuses, pinned, archived, groupExpansion ?? {});
  return recent === undefined ? groups : [recent, ...groups];
}

function openLoopStatus(loop, t, updatedAt) {
  const config = {
    decision: { state: `warning`, label: `openLoop.decision`, compact: `openLoop.decision` },
    unlanded: { state: `warning`, label: `openLoop.unlanded`, compact: `openLoop.unlanded` },
    interrupted: { state: `error`, label: `openLoop.interrupted`, compact: `openLoop.interrupted` },
    goal: { state: `ongoing`, label: `openLoop.goal`, compact: `openLoop.goal` },
    manual: { state: `ongoing`, label: `openLoop.manual`, compact: `openLoop.manual` },
    running: { state: `ongoing`, label: `openLoop.running`, compact: `openLoop.running` },
  }[loop.kind] ?? { state: `warning`, label: `openLoop.decision`, compact: `openLoop.decision` };
  const age = timeLabel(updatedAt ?? Date.now(), Date.now(), t);
  return {
    state: config.state,
    // Keep the spoken status name only; the compact trailing seat carries the
    // age, so the DOM no longer repeats "Waiting · 2d" twice.
    label: t(config.label),
    trailingLabel: loop.kind === 'decision' ? age : `${t(config.compact)} · ${age}`,
  };
}

function syntheticLabel(key, t, count) {
  if (key === RECENT_KEY) return t(`recent.section`);
  if (key === OPENLOOP_KEY) return t(`openLoop.section`, { n: count ?? 0 });
  return undefined;
}
