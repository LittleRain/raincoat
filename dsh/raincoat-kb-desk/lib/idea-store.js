// 想法：一句可站住的判断 + 证据链。证据永远落在 mark 上（mark.idea），
// 想法文件只存 statement / 主题 / 与别的主张之间的关系。
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { dataDir } from './config.js'
import { conceptExcerpt, getIndex, readLearning, writeLearning } from './learning-store.js'
import { formatDate, slugify } from './vault.js'

export const IDEAS_DIR = '02 outputs/learning/ideas'
export const LINK_TYPES = ['supports', 'contradicts', 'refines', 'depends', 'parallel']
export const LINK_LABEL = {
  supports: '支撑',
  contradicts: '冲突',
  refines: '演进',
  refined_by: '被演进',
  depends: '前提',
  prerequisite_for: '是前提',
  parallel: '并列',
}
const INVERSE = { supports: 'supports', contradicts: 'contradicts', refines: 'refined_by', depends: 'prerequisite_for', parallel: 'parallel' }
const MIGRATION_VERSION = 1

function ideasDir(root) {
  return join(root, IDEAS_DIR)
}

function migrationPath() {
  return join(dataDir(), 'ideas-migration.json')
}

function topicTitle(key) {
  const value = String(key || '')
  if (value.startsWith('new:')) return value.slice(4)
  return basename(value, '.md')
}

function topicSpace(key) {
  const hit = /\/(work|builder|acg)\//.exec(String(key || ''))
  return hit ? hit[1] : null
}

function topicView(key) {
  return { key, title: topicTitle(key), space: topicSpace(key), isNew: String(key).startsWith('new:') }
}

function parseLinks(value) {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => item && item.to && LINK_TYPES.includes(item.type)) : []
  } catch {
    return []
  }
}

export function parseIdeaFile(text, rel = '') {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const meta = { path: rel }
  if (!match) return { meta, statement: '' }
  for (const line of match[1].split('\n')) {
    const hit = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (!hit) continue
    const [, key, value] = hit
    if (key === 'links') meta.links = parseLinks(value)
    else if (key === 'topics') {
      const raw = value.trim()
      meta.topics = raw.startsWith('[') && raw.endsWith(']')
        ? raw.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
        : (raw ? [raw.replace(/^['"]|['"]$/g, '')] : [])
    } else meta[key] = value.replace(/^['"]|['"]$/g, '')
  }
  meta.id = meta.id || basename(rel, '.md').split('-')[0]
  meta.status = meta.status || 'active'
  meta.topics = Array.isArray(meta.topics) ? meta.topics : []
  meta.links = Array.isArray(meta.links) ? meta.links : []
  return { meta, statement: meta.statement || '' }
}

function oneLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim()
}

function ideaFileText(idea, evidence = []) {
  const topics = (idea.topics || []).filter(Boolean)
  const links = (idea.links || []).map((link) => ({ to: link.to, type: link.type, note: link.note || '' }))
  const lines = [
    '---',
    'type: idea',
    `id: ${idea.id}`,
    `statement: ${oneLine(idea.statement)}`,
    `status: ${idea.status || 'active'}`,
    `topics: [${topics.join(', ')}]`,
    `links: ${JSON.stringify(links)}`,
    `created: ${idea.created || formatDate(Date.now())}`,
    `updated: ${idea.updated || formatDate(Date.now())}`,
    '---',
    '',
    `# ${oneLine(idea.statement)}`,
    '',
    '<!-- kbd:idea:start -->',
    '## 证据',
    ...(evidence.length
      ? evidence.map((item) => `- ${String(item.created || '').slice(0, 10)} [[${item.learning.replace(/\.md$/, '')}#${item.id}]] — 「${oneLine(item.quote).slice(0, 120)}」`)
      : ['- （还没有证据）']),
    '<!-- kbd:idea:end -->',
    '',
  ]
  return lines.join('\n')
}

async function listIdeaFiles(root) {
  const out = []
  async function walk(dir, depth) {
    if (depth > 3) return
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else if (entry.name.endsWith('.md')) out.push(full)
    }
  }
  await walk(ideasDir(root), 0)
  return out
}

export async function readIdea(root, id) {
  const files = await listIdeaFiles(root)
  for (const full of files) {
    if (!basename(full).startsWith(`${id}-`) && basename(full, '.md') !== id) continue
    const text = await readFile(full, 'utf8')
    const rel = full.slice(root.length + 1)
    const idea = parseIdeaFile(text, rel)
    return { ...idea.meta, path: rel }
  }
  return null
}

async function loadIdeas(root) {
  const files = await listIdeaFiles(root)
  const out = []
  for (const full of files) {
    try {
      const text = await readFile(full, 'utf8')
      const rel = full.slice(root.length + 1)
      out.push({ ...parseIdeaFile(text, rel).meta, path: rel })
    } catch {
      // 单个想法文件坏了不影响列表
    }
  }
  return out
}

async function writeIdea(root, idea) {
  const index = await getIndex(root)
  const evidence = []
  for (const [rel, entry] of Object.entries(index.files)) {
    for (const mark of entry.marks || []) {
      if (mark.idea !== idea.id) continue
      evidence.push({ id: mark.id, learning: rel, quote: mark.quote, created: mark.createdAt })
    }
  }
  evidence.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))
  const full = join(ideasDir(root), `${idea.id}-${slugify(idea.statement).slice(0, 48) || 'idea'}.md`)
  await mkdir(dirname(full), { recursive: true })
  const tmp = `${full}.${Date.now()}.tmp`
  await writeFile(tmp, ideaFileText(idea, evidence), 'utf8')
  await rename(tmp, full)
  if (idea.path && join(root, idea.path) !== full) await unlink(join(root, idea.path)).catch(() => {})
  return { ...idea, path: full.slice(root.length + 1) }
}

async function nextIdeaId(root) {
  const ideas = await loadIdeas(root)
  let max = 0
  for (const idea of ideas) {
    const hit = /^I-(\d+)$/.exec(idea.id || '')
    if (hit) max = Math.max(max, Number(hit[1]))
  }
  return `I-${String(max + 1).padStart(4, '0')}`
}

export async function createIdea(root, { statement, topics = [], markId = null, learning = null } = {}) {
  const text = oneLine(statement)
  if (!text) throw Object.assign(new Error('想法需要一句判断'), { status: 400 })
  const id = await nextIdeaId(root)
  const now = new Date().toISOString()
  const idea = { id, statement: text, status: 'active', topics: topics.filter(Boolean), links: [], created: now, updated: now }
  const saved = await writeIdea(root, idea)
  if (markId && learning) await assignMarkIdea(root, { learning, markId, ideaId: id })
  return saved
}

export async function assignMarkIdea(root, { learning, markId, ideaId }) {
  const doc = await readLearning(root, learning)
  const mark = (doc.marks || []).find((item) => item.id === markId)
  if (!mark) throw Object.assign(new Error('找不到这条标记'), { status: 404 })
  const previous = mark.idea || null
  mark.idea = ideaId || null
  await writeLearning(root, doc)
  if (ideaId) {
    const idea = await readIdea(root, ideaId)
    if (idea) {
      idea.updated = new Date().toISOString()
      await writeIdea(root, idea)
    }
  }
  if (previous && previous !== ideaId) {
    const old = await readIdea(root, previous)
    if (old) {
      old.updated = new Date().toISOString()
      await writeIdea(root, old)
    }
  }
  return mark
}

export async function updateIdea(root, { id, statement, status, topics } = {}) {
  const idea = await readIdea(root, id)
  if (!idea) throw Object.assign(new Error('找不到这个想法'), { status: 404 })
  if (typeof statement === 'string' && statement.trim()) idea.statement = oneLine(statement)
  if (status === 'active' || status === 'archived') idea.status = status
  if (Array.isArray(topics)) idea.topics = topics.filter(Boolean)
  idea.updated = new Date().toISOString()
  return writeIdea(root, idea)
}

function evidenceFor(index, id) {
  const out = []
  for (const [rel, entry] of Object.entries(index.files)) {
    for (const mark of entry.marks || []) {
      if (mark.idea !== id) continue
      out.push({
        id: mark.id,
        learning: rel,
        article: entry.title,
        url: entry.url,
        para: mark.para,
        range: mark.range,
        quote: mark.quote,
        thought: mark.thought || '',
        status: mark.status,
        createdAt: mark.createdAt || null,
        claim: mark.claim || '',
        confirmed: mark.confirmed || null,
        topics: mark.topics || [],
        messages: mark.status === 'discussing' ? 1 : 0,
      })
    }
  }
  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
}

function ideaViews(root, ideas, index) {
  const evidence = new Map()
  for (const idea of ideas) evidence.set(idea.id, evidenceFor(index, idea.id))
  return ideas.map((idea) => {
    const items = evidence.get(idea.id) || []
    const claims = items.filter((item) => item.claim)
    return {
      ...idea,
      topics: (idea.topics || []).map(topicView),
      evidence: items.length,
      sources: new Set(items.map((item) => item.learning)).size,
      seed: claims.length === 0,
      latest: items[0] || null,
      updatedAt: idea.updated || items[0]?.createdAt || idea.created,
    }
  })
}

export async function listIdeas(root, { filter = 'all', topic = '', q = '', limit = 50, offset = 0 } = {}) {
  const index = await getIndex(root)
  await ensureIdeaMigration(root)
  let ideas = ideaViews(root, (await loadIdeas(root)).filter((idea) => idea.status !== 'archived' || filter === 'archived'), index)
  if (filter === 'seed') ideas = ideas.filter((idea) => idea.seed)
  if (filter === 'grown') ideas = ideas.filter((idea) => !idea.seed)
  if (topic) ideas = ideas.filter((idea) => (idea.topics || []).some((item) => item.key === topic))
  if (q) {
    const needle = String(q).toLowerCase()
    ideas = ideas.filter((idea) => `${idea.statement} ${(idea.latest?.quote || '')} ${(idea.topics || []).map((item) => item.title).join(' ')}`.toLowerCase().includes(needle))
  }
  ideas.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  return { total: ideas.length, items: ideas.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(1, Math.min(200, limit))) }
}

function inverseOf(type) {
  return INVERSE[type] || 'parallel'
}

export async function getIdea(root, id) {
  const index = await getIndex(root)
  await ensureIdeaMigration(root)
  const ideas = await loadIdeas(root)
  const idea = ideas.find((item) => item.id === id)
  if (!idea) return null
  const evidence = evidenceFor(index, id)
  for (const item of evidence) {
    try {
      const doc = await readLearning(root, item.learning)
      const full = (doc.marks || []).find((mark) => mark.id === item.id)
      item.claimHistory = (full?.claims || []).map((claim) => ({ id: claim.id, text: claim.text, topics: claim.topics || [], confirmed: claim.confirmed, superseded: claim.superseded || null }))
    } catch {
      item.claimHistory = []
    }
  }
  const links = []
  const seen = new Set()
  for (const link of idea.links || []) {
    const target = ideas.find((item) => item.id === link.to)
    if (!target) continue
    seen.add(target.id)
    links.push({ id: target.id, statement: target.statement, type: link.type, label: LINK_LABEL[link.type], note: link.note || '', direction: 'out' })
  }
  for (const other of ideas) {
    for (const link of other.links || []) {
      if (link.to !== id || seen.has(other.id)) continue
      seen.add(other.id)
      links.push({ id: other.id, statement: other.statement, type: inverseOf(link.type), label: LINK_LABEL[inverseOf(link.type)], note: link.note || '', direction: 'in' })
    }
  }
  const topics = (idea.topics || []).map(topicView)
  const topicKeys = new Set(topics.map((item) => item.key))
  const peers = ideas
    .filter((item) => item.id !== id && item.status !== 'archived' && !seen.has(item.id))
    .filter((item) => (item.topics || []).some((key) => topicKeys.has(key)))
    .map((item) => ({ id: item.id, statement: item.statement, evidence: evidenceFor(index, item.id).length }))
  const versions = []
  for (const item of evidence) {
    for (const claim of item.claimHistory || []) {
      versions.push({ date: claim.confirmed || item.createdAt, text: claim.text, superseded: claim.superseded || null, markId: item.id, article: item.article })
    }
  }
  versions.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
  return {
    idea: { ...idea, topics, evidence: evidence.length, sources: new Set(evidence.map((item) => item.learning)).size, seed: !evidence.some((item) => item.claim) },
    evidence,
    links,
    peers,
    versions,
    sources: [...new Map(evidence.map((item) => [item.learning, { title: item.article, learning: item.learning, date: String(item.createdAt || '').slice(0, 10) }])).values()],
  }
}

export async function linkIdeas(root, { from, to, type, note = '' } = {}) {
  if (!LINK_TYPES.includes(type)) throw Object.assign(new Error('不认识的关系类型'), { status: 400 })
  if (!from || !to || from === to) throw Object.assign(new Error('关联需要两条不同的想法'), { status: 400 })
  const text = String(note || '').trim()
  if (type === 'contradicts' && !text) throw Object.assign(new Error('冲突必须写一句冲突在哪'), { status: 400 })
  const source = await readIdea(root, from)
  const target = await readIdea(root, to)
  if (!source || !target) throw Object.assign(new Error('找不到要关联的想法'), { status: 404 })
  source.links = (source.links || []).filter((item) => item.to !== to)
  source.links.push({ to, type, note: text })
  target.links = (target.links || []).filter((item) => item.to !== from)
  source.updated = new Date().toISOString()
  target.updated = source.updated
  await writeIdea(root, source)
  await writeIdea(root, target)
  return { from, to, type, label: LINK_LABEL[type], note: text }
}

export async function unlinkIdeas(root, { from, to } = {}) {
  const source = await readIdea(root, from)
  const target = await readIdea(root, to)
  if (!source || !target) throw Object.assign(new Error('找不到要断开的想法'), { status: 404 })
  source.links = (source.links || []).filter((item) => item.to !== to)
  target.links = (target.links || []).filter((item) => item.to !== from)
  source.updated = new Date().toISOString()
  target.updated = source.updated
  await writeIdea(root, source)
  await writeIdea(root, target)
  return { from, to }
}

export async function mergeIdeas(root, { from, into, keep = 'into', statement } = {}) {
  if (!from || !into || from === into) throw Object.assign(new Error('合并需要两个不同的想法'), { status: 400 })
  const source = await readIdea(root, from)
  const target = await readIdea(root, into)
  if (!source || !target) throw Object.assign(new Error('找不到要合并的想法'), { status: 404 })
  const index = await getIndex(root)
  for (const [rel, entry] of Object.entries(index.files)) {
    let changed = false
    const doc = await readLearning(root, rel)
    for (const mark of doc.marks || []) {
      if (mark.idea === from) {
        mark.idea = into
        changed = true
      }
    }
    if (changed) await writeLearning(root, doc)
  }
  target.topics = [...new Set([...(target.topics || []), ...(source.topics || [])])]
  target.links = (target.links || []).filter((item) => item.to !== from)
  for (const link of source.links || []) {
    if (link.to === into) continue
    if (!target.links.some((item) => item.to === link.to)) target.links.push(link)
  }
  if (statement && String(statement).trim()) target.statement = oneLine(statement)
  else if (keep === 'from') target.statement = source.statement
  target.updated = new Date().toISOString()
  source.status = 'archived'
  source.links = []
  source.updated = target.updated
  await writeIdea(root, target)
  await writeIdea(root, source)
  return { into, merged: from, statement: target.statement }
}

export async function topicPage(root, topic, { limit = 200 } = {}) {
  const index = await getIndex(root)
  await ensureIdeaMigration(root)
  const ideas = ideaViews(root, await loadIdeas(root), index)
    .filter((idea) => idea.status !== 'archived' && (idea.topics || []).some((item) => item.key === topic))
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, limit)
  const ids = new Set(ideas.map((idea) => idea.id))
  const byId = new Map(ideas.map((idea) => [idea.id, idea]))
  const conflicts = []
  const consensus = []
  for (const idea of ideas) {
    const full = await readIdea(root, idea.id)
    for (const link of full?.links || []) {
      if (!ids.has(link.to)) continue
      const other = byId.get(link.to)
      if (!other) continue
      if (link.type === 'contradicts') conflicts.push({ a: idea.statement, b: other.statement, note: link.note || '', aId: idea.id, bId: other.id })
      if (link.type === 'supports') consensus.push({ a: idea.statement, b: other.statement, aId: idea.id, bId: other.id })
    }
  }
  const sourceMap = new Map()
  for (const idea of ideas) {
    if (!idea.latest) continue
    sourceMap.set(idea.latest.learning, { title: idea.latest.article, learning: idea.latest.learning, date: String(idea.latest.createdAt || '').slice(0, 10) })
  }
  let definition = ''
  if (String(topic).includes('/')) {
    const excerpt = await conceptExcerpt(root, topic).catch(() => null)
    definition = excerpt?.excerpt || ''
  }
  return {
    topic: { ...topicView(topic), definition },
    count: ideas.length,
    ideas,
    consensus,
    conflicts,
    open: ideas.filter((idea) => idea.seed).map((idea) => ({ id: idea.id, statement: idea.statement })),
    sources: [...sourceMap.values()],
  }
}

export async function listTopics(root) {
  const index = await getIndex(root)
  await ensureIdeaMigration(root)
  const ideas = ideaViews(root, await loadIdeas(root), index).filter((idea) => idea.status !== 'archived')
  const map = new Map()
  for (const idea of ideas) {
    for (const topic of idea.topics || []) {
      const item = map.get(topic.key) || { ...topic, count: 0, claims: 0, lastAt: null }
      item.count += 1
      if (!idea.seed) item.claims += 1
      if (!item.lastAt || String(idea.updatedAt) > item.lastAt) item.lastAt = idea.updatedAt
      map.set(topic.key, item)
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || String(b.lastAt || '').localeCompare(String(a.lastAt || '')))
}

export async function ensureIdeaMigration(root) {
  // 不做「一次性 marker 就永久跳过」：别的设备推来的旧学习文件、或手工补的历史文件，
  // 也要能在下一次打开时补上想法。索引里没有「有 claim 但没 idea」的标记时，这里零文件读取。
  const index = await getIndex(root)
  const created = []
  const createdIdeas = []
  for (const [rel, entry] of Object.entries(index.files)) {
    let changed = false
    const doc = await readLearning(root, rel)
    for (const mark of doc.marks || []) {
      if (mark.idea) continue
      const claim = (mark.claims || []).find((item) => !item.superseded)
      if (!claim) continue
      const id = await nextIdeaId(root)
      const now = new Date().toISOString()
      const idea = { id, statement: claim.text, status: 'active', topics: claim.topics || [], links: [], created: now, updated: now }
      const saved = await writeIdea(root, idea)
      mark.idea = id
      changed = true
      created.push(id)
      createdIdeas.push(saved)
    }
    if (changed) await writeLearning(root, doc)
  }
  for (const idea of createdIdeas) await writeIdea(root, idea).catch(() => {})
  await mkdir(dirname(migrationPath()), { recursive: true })
  await writeFile(migrationPath(), JSON.stringify({ version: MIGRATION_VERSION, at: new Date().toISOString(), created: created.length }, null, 1), 'utf8')
}

export { topicView }
