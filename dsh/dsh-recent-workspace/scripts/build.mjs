#!/usr/bin/env node
/**
 * Build `lib/client.js` for dsh-recent-workspace.
 *
 * The plugin replaces the sidebar "workspaces" browser with a patched copy of
 * @deepseek-ai/dsh-client-ui-workspace (the official package keeps its slot;
 * we disable its row and occupy `sidebar.workspaces` ourselves). Instead of
 * vendoring 250 KB of TSX and a CSS-module pipeline, this script takes the
 * *shipped* client bundle, which is unminified and has only five external
 * requires, and applies a small number of anchored splices. Every anchor is
 * asserted, so a DSH upgrade that changes the shape fails the build loudly
 * instead of shipping a silently broken sidebar.
 *
 * Run: node scripts/build.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM = '@deepseek-ai/dsh-client-ui-workspace';
const OUT = path.join(ROOT, 'lib', 'client.js');
const META = path.join(ROOT, 'lib', 'build-meta.json');
const PKG_ID = 'dsh-recent-workspace';

const dshBinary =
  process.env.DSH_NODE_EXECUTABLE || '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';

const candidates = [
  process.env.DSH_UI_WORKSPACE_DIR,
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules',
  ...(process.env.DSH_INSTALL_DIR
    ? [path.resolve(process.env.DSH_INSTALL_DIR, '..', '..')]
    : []),
  path.join(process.env.HOME || '', '.dsh/profiles/web/node_modules'),
].filter(Boolean);

/** Existence cannot be probed inside app.asar with plain fs, so probe by reading. */
function findUpstream() {
  for (const base of candidates) {
    const dir = path.join(base, UPSTREAM);
    try {
      const raw = readThroughAsar(path.join(dir, 'package.json'));
      return { dir, pkg: JSON.parse(raw) };
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** The installer lives inside app.asar, which only Electron's fs can read. */
function readThroughAsar(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (!String(error?.message || '').match(/asar|ENOTDIR|ENOENT/)) throw error;
    const script =
      'const fs=require("fs");process.stdout.write(fs.readFileSync(process.argv[1],"utf8"))';
    const result = spawnSync(dshBinary, ['-e', script, file], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0) {
      throw new Error(
        `cannot read ${file}\nset DSH_NODE_EXECUTABLE to the Harness binary if it is not at the default path\n${result.stderr}`,
      );
    }
    return String(result.stdout);
  }
}

const found = findUpstream();
if (found === undefined) {
  console.error('build: cannot locate', UPSTREAM, '\nlooked in:\n  ' + candidates.join('\n  '));
  process.exit(1);
}
const upstreamDir = found.dir;
const upstreamPkg = found.pkg;
const source = readThroughAsar(path.join(upstreamDir, 'lib', 'client.js'));
const prelude = ['open-loop.js', 'open-loop-store.js', 'open-loop.prelude.js', 'recent.prelude.js']
  .map(name => fs.readFileSync(path.join(ROOT, 'src', name), 'utf8').trim())
  .join('\n\n')
  .replace(/^export\s+/gm, '');

/** Anchor table: [label, find, replace, expectedCount?] is expressed as objects. */
const edits = [
  {
    label: 'wrapper-id',
    find: 'window.__ModuleLoader__.load({id:`' + UPSTREAM + '`',
    replace: 'window.__ModuleLoader__.load({id:`' + PKG_ID + '`',
  },
  {
    label: 'prelude',
    find: 'let react_jsx_runtime=require("react/jsx-runtime");',
    replace: 'let react_jsx_runtime=require("react/jsx-runtime");\n' + prelude + '\n',
  },
  {
    label: 'session-tree-props',
    find: 'function SessionTree({list,',
    replace: 'function SessionTree({recentManualOrder,list,',
  },
  {
    label: 'groups',
    find:
      'const groups=(0,react.useMemo)(()=>deriveGroups(list,workspaces,rowState,statuses,{expandedGroups,ungroupedOrder:ungroupedSessionIds}),[list,workspaces,rowState,statuses,expandedGroups,ungroupedSessionIds]);',
    replace:
      'const baseGroups=(0,react.useMemo)(()=>deriveGroups(list,workspaces,rowState,statuses,{expandedGroups,ungroupedOrder:ungroupedSessionIds}),[list,workspaces,rowState,statuses,expandedGroups,ungroupedSessionIds]);' +
      'const groups=(0,react.useMemo)(()=>withSections(baseGroups,list,rowState,statuses,groupExpansion,recentManualOrder,nestWorkspaces,openLoopVersion),[baseGroups,list,rowState,statuses,groupExpansion,recentManualOrder,nestWorkspaces,openLoopVersion]);',
  },
  {
    label: 'watermark',
    find:
      'const watermark=sessionWatermarks[group.key]??SESSION_WATERMARK_BASE;const collapsed=watermarkRows(group.sessions,baselines.get(group.key)??SESSION_WATERMARK_BASE);',
    replace:
      'const syntheticLimit=SYNTHETIC_LIMITS[group.key];' +
      'const syntheticBaseline=SYNTHETIC_BASELINES[group.key];' +
      'const watermark=syntheticLimit===void 0?(sessionWatermarks[group.key]??SESSION_WATERMARK_BASE):Math.max(syntheticLimit,sessionWatermarks[group.key]??syntheticLimit);' +
      'const collapsed=watermarkRows(group.sessions,syntheticBaseline??(baselines.get(group.key)??SESSION_WATERMARK_BASE));',
  },
  {
    label: 'collapse',
    find: 'const sessions=visible.rows;',
    replace: 'const sessions=SYNTHETIC_KEY_SET.has(group.key)&&!group.expanded?[]:visible.rows;',
  },
  {
    label: 'label',
    find: 'const label=row.workspaceId===void 0?t(`group.ungrouped`):row.label;',
    replace:
      'const label=syntheticLabel(row.key,t,row.sessionCount)??(row.workspaceId===void 0?t(`group.ungrouped`):row.label);',
  },
  {
    label: 'session-tree-call',
    find: 'setGroupExpanded:actions.setGroupExpanded,setSessionOrder:saveSessionOrder,rowState',
    replace:
      'setGroupExpanded:actions.setGroupExpanded,setSessionOrder:saveSessionOrder,recentManualOrder:orderBy===`manual`,rowState',
  },
  {
    label: 'apply-head',
    find: 'function apply(ctx,config){const sessions=ctx.get(`sessions`);',
    replace: 'function apply(ctx,config){const sessions=ctx.get(`sessions`);installOpenLoopUi(ctx,sessions);',
  },
  {
    label: 'session-statuses',
    find: 'function sessionStatuses(node,t){const subagents=',
    replace:
      'function sessionStatuses(node,t){if(node.openLoop!==void 0&&node.pendingInteraction===void 0&&node.running!==true)return[openLoopStatus(node.openLoop,t,node.updatedAt)];const subagents=',
  },
  {
    label: 'statuses-hook',
    find: 'const panelActive=usePanelInfo(info=>info.activePanelId!==null);const statuses=useSessionStatus(s=>s);const current=',
    replace:
      'const panelActive=usePanelInfo(info=>info.activePanelId!==null);const statuses=useSessionStatus(s=>s);const openLoopVersion=useOpenLoopVersion();const current=',
  },
];

/** Section titles and open-loop strings per locale; the upstream bundle carries all dictionaries. */
const labels = {
  zh: {
    'recent.section': '最近',
    'openLoop.section': '待收尾 · {n}',
    'openLoop.decision': '待定',
    'openLoop.unlanded': '未落地',
    'openLoop.interrupted': '中断',
    'openLoop.goal': '目标',
    'openLoop.manual': '手动',
    'openLoop.bar.decision': '待收尾 · 等你决定（{age}）',
    'openLoop.bar.unlanded': '待收尾 · 方案未落地（{age}）',
    'openLoop.bar.interrupted': '待收尾 · 任务中断（{age}）',
    'openLoop.bar.goal': '待收尾 · 目标未完成（{age}）',
    'openLoop.bar.manual': '你标记为未收尾（{age}）',
    'openLoop.close': '标记收尾',
    'openLoop.accurate': '准确',
    'openLoop.accurateDone': '已确认',
    'openLoop.wrong': '误报',
    'openLoop.wrong.polite': '客套提议',
    'openLoop.wrong.notDecision': '不是待决',
    'openLoop.wrong.other': '其他',
    'openLoop.cancelManual': '取消标记',
    'openLoop.undo': '撤销',
    'openLoop.closed': '已收尾',
    'openLoop.manualAdd': '标记为未收尾',
    'openLoop.why': '为什么？',
    'openLoop.whyTip': '判定：{rule}\\n证据：{evidence}',
    'openLoop.age.minutes': '{n} 分钟',
    'openLoop.age.hours': '{n} 小时',
    'openLoop.age.days': '{n} 天',
  },
  en: {
    'recent.section': 'Recent',
    'openLoop.section': 'Open loops · {n}',
    'openLoop.decision': 'Waiting',
    'openLoop.unlanded': 'Not landed',
    'openLoop.interrupted': 'Interrupted',
    'openLoop.goal': 'Goal',
    'openLoop.manual': 'Manual',
    'openLoop.bar.decision': 'Open loop · waiting for you ({age})',
    'openLoop.bar.unlanded': 'Open loop · plan not landed ({age})',
    'openLoop.bar.interrupted': 'Open loop · interrupted ({age})',
    'openLoop.bar.goal': 'Open loop · goal unfinished ({age})',
    'openLoop.bar.manual': 'Marked by you ({age})',
    'openLoop.close': 'Mark done',
    'openLoop.accurate': 'Correct',
    'openLoop.accurateDone': 'Confirmed',
    'openLoop.wrong': 'Wrong',
    'openLoop.wrong.polite': 'Polite offer',
    'openLoop.wrong.notDecision': 'Not a decision',
    'openLoop.wrong.other': 'Other',
    'openLoop.cancelManual': 'Cancel mark',
    'openLoop.undo': 'Undo',
    'openLoop.closed': 'Marked done',
    'openLoop.manualAdd': 'Mark as open loop',
    'openLoop.why': 'Why?',
    'openLoop.whyTip': 'Rule: {rule}\\nEvidence: {evidence}',
    'openLoop.age.minutes': '{n} min',
    'openLoop.age.hours': '{n} h',
    'openLoop.age.days': '{n} d',
  },
  ja: {
    'recent.section': '最近',
    'openLoop.section': 'Open loops · {n}',
    'openLoop.decision': 'Waiting',
    'openLoop.unlanded': 'Not landed',
    'openLoop.interrupted': 'Interrupted',
    'openLoop.goal': 'Goal',
    'openLoop.manual': 'Manual',
    'openLoop.bar.decision': 'Open loop · waiting for you ({age})',
    'openLoop.bar.unlanded': 'Open loop · plan not landed ({age})',
    'openLoop.bar.interrupted': 'Open loop · interrupted ({age})',
    'openLoop.bar.goal': 'Open loop · goal unfinished ({age})',
    'openLoop.bar.manual': 'Marked by you ({age})',
    'openLoop.close': 'Mark done',
    'openLoop.accurate': 'Correct',
    'openLoop.accurateDone': 'Confirmed',
    'openLoop.wrong': 'Wrong',
    'openLoop.wrong.polite': 'Polite offer',
    'openLoop.wrong.notDecision': 'Not a decision',
    'openLoop.wrong.other': 'Other',
    'openLoop.cancelManual': 'Cancel mark',
    'openLoop.undo': 'Undo',
    'openLoop.closed': 'Marked done',
    'openLoop.manualAdd': 'Mark as open loop',
    'openLoop.why': 'Why?',
    'openLoop.whyTip': 'Rule: {rule}\\nEvidence: {evidence}',
    'openLoop.age.minutes': '{n} min',
    'openLoop.age.hours': '{n} h',
    'openLoop.age.days': '{n} d',
  },
  es: {
    'recent.section': 'Recientes',
    'openLoop.section': 'Pendientes · {n}',
    'openLoop.decision': 'Espera',
    'openLoop.unlanded': 'Sin aterrizar',
    'openLoop.interrupted': 'Interrumpido',
    'openLoop.goal': 'Objetivo',
    'openLoop.manual': 'Manual',
    'openLoop.bar.decision': 'Pendiente · esperando tu decisión ({age})',
    'openLoop.bar.unlanded': 'Pendiente · plan sin aterrizar ({age})',
    'openLoop.bar.interrupted': 'Pendiente · interrumpido ({age})',
    'openLoop.bar.goal': 'Pendiente · objetivo sin terminar ({age})',
    'openLoop.bar.manual': 'Marcado por ti ({age})',
    'openLoop.close': 'Marcar hecho',
    'openLoop.accurate': 'Correcto',
    'openLoop.accurateDone': 'Confirmado',
    'openLoop.wrong': 'Falso',
    'openLoop.wrong.polite': 'Oferta cortés',
    'openLoop.wrong.notDecision': 'No es decisión',
    'openLoop.wrong.other': 'Otro',
    'openLoop.cancelManual': 'Cancelar marca',
    'openLoop.undo': 'Deshacer',
    'openLoop.closed': 'Marcado hecho',
    'openLoop.manualAdd': 'Marcar pendiente',
    'openLoop.why': '¿Por qué?',
    'openLoop.whyTip': 'Regla: {rule}\\nEvidencia: {evidence}',
    'openLoop.age.minutes': '{n} min',
    'openLoop.age.hours': '{n} h',
    'openLoop.age.days': '{n} d',
  },
  fr: {
    'recent.section': 'Récents',
    'openLoop.section': 'À finaliser · {n}',
    'openLoop.decision': 'En attente',
    'openLoop.unlanded': 'Non abouti',
    'openLoop.interrupted': 'Interrompu',
    'openLoop.goal': 'Objectif',
    'openLoop.manual': 'Manuel',
    'openLoop.bar.decision': 'À finaliser · en attente de vous ({age})',
    'openLoop.bar.unlanded': 'À finaliser · plan non abouti ({age})',
    'openLoop.bar.interrupted': 'À finaliser · interrompu ({age})',
    'openLoop.bar.goal': 'À finaliser · objectif inachevé ({age})',
    'openLoop.bar.manual': 'Marqué par vous ({age})',
    'openLoop.close': 'Marquer terminé',
    'openLoop.accurate': 'Correct',
    'openLoop.accurateDone': 'Confirmé',
    'openLoop.wrong': 'Faux',
    'openLoop.wrong.polite': 'Offre polie',
    'openLoop.wrong.notDecision': 'Pas une décision',
    'openLoop.wrong.other': 'Autre',
    'openLoop.cancelManual': 'Annuler la marque',
    'openLoop.undo': 'Annuler',
    'openLoop.closed': 'Marqué terminé',
    'openLoop.manualAdd': 'Marquer à finaliser',
    'openLoop.why': 'Pourquoi ?',
    'openLoop.whyTip': 'Règle : {rule}\\nPreuve : {evidence}',
    'openLoop.age.minutes': '{n} min',
    'openLoop.age.hours': '{n} h',
    'openLoop.age.days': '{n} j',
  },
  de: {
    'recent.section': 'Neueste',
    'openLoop.section': 'Offen · {n}',
    'openLoop.decision': 'Wartet',
    'openLoop.unlanded': 'Nicht gelandet',
    'openLoop.interrupted': 'Unterbrochen',
    'openLoop.goal': 'Ziel',
    'openLoop.manual': 'Manuell',
    'openLoop.bar.decision': 'Offen · wartet auf dich ({age})',
    'openLoop.bar.unlanded': 'Offen · Plan nicht gelandet ({age})',
    'openLoop.bar.interrupted': 'Offen · unterbrochen ({age})',
    'openLoop.bar.goal': 'Offen · Ziel unvollendet ({age})',
    'openLoop.bar.manual': 'Von dir markiert ({age})',
    'openLoop.close': 'Erledigt',
    'openLoop.accurate': 'Korrekt',
    'openLoop.accurateDone': 'Bestätigt',
    'openLoop.wrong': 'Falsch',
    'openLoop.wrong.polite': 'Höfliches Angebot',
    'openLoop.wrong.notDecision': 'Keine Entscheidung',
    'openLoop.wrong.other': 'Andere',
    'openLoop.cancelManual': 'Markierung aufheben',
    'openLoop.undo': 'Rückgängig',
    'openLoop.closed': 'Erledigt',
    'openLoop.manualAdd': 'Als offen markieren',
    'openLoop.why': 'Warum?',
    'openLoop.whyTip': 'Regel: {rule}\\nBeleg: {evidence}',
    'openLoop.age.minutes': '{n} Min.',
    'openLoop.age.hours': '{n} Std.',
    'openLoop.age.days': '{n} T.',
  },
  ru: {
    'recent.section': 'Недавние',
    'openLoop.section': 'Незавершённые · {n}',
    'openLoop.decision': 'Ждёт',
    'openLoop.unlanded': 'Не выполнено',
    'openLoop.interrupted': 'Прервано',
    'openLoop.goal': 'Цель',
    'openLoop.manual': 'Вручную',
    'openLoop.bar.decision': 'Незавершённое · ждёт вас ({age})',
    'openLoop.bar.unlanded': 'Незавершённое · план не выполнен ({age})',
    'openLoop.bar.interrupted': 'Незавершённое · прервано ({age})',
    'openLoop.bar.goal': 'Незавершённое · цель не достигнута ({age})',
    'openLoop.bar.manual': 'Отмечено вами ({age})',
    'openLoop.close': 'Завершить',
    'openLoop.accurate': 'Верно',
    'openLoop.accurateDone': 'Подтверждено',
    'openLoop.wrong': 'Ошибка',
    'openLoop.wrong.polite': 'Вежливое предложение',
    'openLoop.wrong.notDecision': 'Не решение',
    'openLoop.wrong.other': 'Другое',
    'openLoop.cancelManual': 'Снять отметку',
    'openLoop.undo': 'Отменить',
    'openLoop.closed': 'Завершено',
    'openLoop.manualAdd': 'Отметить незавершённым',
    'openLoop.why': 'Почему?',
    'openLoop.whyTip': 'Правило: {rule}\\nДоказательство: {evidence}',
    'openLoop.age.minutes': '{n} мин',
    'openLoop.age.hours': '{n} ч',
    'openLoop.age.days': '{n} д',
  },
  pt: {
    'recent.section': 'Recentes',
    'openLoop.section': 'Pendentes · {n}',
    'openLoop.decision': 'Aguardando',
    'openLoop.unlanded': 'Não concluído',
    'openLoop.interrupted': 'Interrompido',
    'openLoop.goal': 'Objetivo',
    'openLoop.manual': 'Manual',
    'openLoop.bar.decision': 'Pendente · aguardando você ({age})',
    'openLoop.bar.unlanded': 'Pendente · plano não concluído ({age})',
    'openLoop.bar.interrupted': 'Pendente · interrompido ({age})',
    'openLoop.bar.goal': 'Pendente · objetivo inacabado ({age})',
    'openLoop.bar.manual': 'Marcado por você ({age})',
    'openLoop.close': 'Marcar concluído',
    'openLoop.accurate': 'Correto',
    'openLoop.accurateDone': 'Confirmado',
    'openLoop.wrong': 'Erro',
    'openLoop.wrong.polite': 'Oferta educada',
    'openLoop.wrong.notDecision': 'Não é decisão',
    'openLoop.wrong.other': 'Outro',
    'openLoop.cancelManual': 'Cancelar marca',
    'openLoop.undo': 'Desfazer',
    'openLoop.closed': 'Marcado concluído',
    'openLoop.manualAdd': 'Marcar pendente',
    'openLoop.why': 'Por quê?',
    'openLoop.whyTip': 'Regra: {rule}\\nEvidência: {evidence}',
    'openLoop.age.minutes': '{n} min',
    'openLoop.age.hours': '{n} h',
    'openLoop.age.days': '{n} d',
  },
};

/** New open-loop strings added after the first locale block; non-zh/en fall
 * back to English until a native translation lands, so no bare key can leak. */
const openLoopExtra = {
  zh: {
    'openLoop.short.decision': '等你决定',
    'openLoop.short.unlanded': '方案未落地',
    'openLoop.short.interrupted': '任务中断',
    'openLoop.short.goal': '目标未完成',
    'openLoop.short.manual': '手动待收尾',
    'openLoop.short.running': '执行中',
    'openLoop.running': '执行中',
    'openLoop.wrongDone': '已标记误报',
    'openLoop.manualRemoved': '已取消标记',
    'openLoop.whyRule': '判定规则',
    'openLoop.whyEvidence': '依据',
    'openLoop.accurateAria': '判定准确',
    'openLoop.wrongAria': '误报并移出',
    'openLoop.whyAria': '查看判定依据',
  },
  en: {
    'openLoop.short.decision': 'Waiting on you',
    'openLoop.short.unlanded': 'Not landed',
    'openLoop.short.interrupted': 'Interrupted',
    'openLoop.short.goal': 'Goal unfinished',
    'openLoop.short.manual': 'Marked by you',
    'openLoop.short.running': 'Running',
    'openLoop.running': 'Running',
    'openLoop.wrongDone': 'Marked wrong',
    'openLoop.manualRemoved': 'Mark removed',
    'openLoop.whyRule': 'Rule',
    'openLoop.whyEvidence': 'Evidence',
    'openLoop.accurateAria': 'Signal is accurate',
    'openLoop.wrongAria': 'Wrong signal — remove',
    'openLoop.whyAria': 'Why this is an open loop',
  },
};
for (const [lang, entries] of Object.entries(labels)) {
  const extra = openLoopExtra[lang] ?? openLoopExtra.en;
  for (const [key, value] of Object.entries(extra)) {
    if (entries[key] === undefined) entries[key] = value;
  }
}

function applyEdit(text, edit) {
  const count = text.split(edit.find).length - 1;
  const expected = edit.expected ?? 1;
  if (count !== expected) {
    throw new Error(
      `anchor "${edit.label}" matched ${count} times, expected ${expected}\n` +
        `  find: ${edit.find.slice(0, 140)}${edit.find.length > 140 ? '…' : ''}`,
    );
  }
  return text.replace(edit.find, () => edit.replace);
}

let out = source;
for (const edit of edits) out = applyEdit(out, edit);

for (const [lang, entries] of Object.entries(labels)) {
  const preamble = Object.entries(entries)
    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
    .join(',');
  out = applyEdit(out, {
    label: `locale-${lang}`,
    find: 'const ' + lang + '={',
    replace: 'const ' + lang + '={' + preamble + ',',
  });
}

const checkOnly = process.argv.includes('--check');
if (checkOnly) {
  console.log(
    `compat ok: ${edits.length + Object.keys(labels).length} anchors match ` +
      `${UPSTREAM}@${upstreamPkg.version} (no files written)`,
  );
  process.exit(0);
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, out);
fs.writeFileSync(
  META,
  JSON.stringify(
    {
      upstream: UPSTREAM,
      upstreamVersion: upstreamPkg.version,
      upstreamClientBytes: Buffer.byteLength(source),
      clientBytes: Buffer.byteLength(out),
      anchors: edits.map((edit) => edit.label),
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ) + '\n',
);

console.log(
  `built lib/client.js from ${UPSTREAM}@${upstreamPkg.version} ` +
    `(${Buffer.byteLength(source)} → ${Buffer.byteLength(out)} bytes, ${edits.length + Object.keys(labels).length} splices)`,
);
