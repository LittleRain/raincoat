// 学习 tab 的存储层：一篇原文一个学习文件，标记、线程、观点都写在里面。
// 文件是唯一真源（Obsidian 里可直接读），插件需要的字段放在 HTML 注释的 JSON 里。
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { dataDir } from './config.js'
import {
  buildFrontmatter,
  formatDate,
  localIngestIndex,
  parseFrontmatter,
  relPath,
  resolveInVault,
  slugify,
  urlKeys,
} from './vault.js'

export const LEARNING_DIR = '02 outputs/learning'
const INDEX_VERSION = 2

// ── space 预判 ────────────────────────────────────────────────
// 只做关键词计分，判不准就 builder（AGENTS.md 的默认值）。
const SPACE_WORDS = {
  acg: ['二次元', '潮玩', '谷子', '手办', '一番赏', '盲盒', '魔力赏', 'IP 联名', '联名', '泡泡玛特', 'B站会员购', '番剧', '亚文化', '周边'],
  work: ['OKR', '周会', '会议纪要', '复盘', '汇报', 'B站内部', '团队', '绩效', '项目排期', '需求评审', '述职'],
  builder: ['创业', '独立开发', 'Agent', 'AI 工具', '副业', '产品', '增长', '融资', 'PMF', 'MVP'],
}

export function guessSpace({ title = '', paragraphs = [], url = '' } = {}) {
  const text = `${title}\n${paragraphs.slice(0, 40).join('\n')}\n${url}`.toLowerCase()
  const score = {}
  for (const [space, words] of Object.entries(SPACE_WORDS)) {
    score[space] = words.reduce((sum, word) => (text.includes(word.toLowerCase()) ? sum + 1 : sum), 0)
  }
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1])
  if (ranked[0][1] === 0) return 'builder'
  if (ranked[0][1] === ranked[1][1]) return 'builder'
  return ranked[0][0]
}

export function platformOf(url = '') {
  const host = (() => {
    try {
      return new URL(url).hostname
    } catch {
      return ''
    }
  })()
  if (host.includes('mp.weixin.qq.com')) return 'wechat'
  if (host.includes('xiaohongshu')) return 'xiaohongshu'
  if (host === 'x.com' || host.includes('twitter')) return 'x'
  if (host.includes('weibo')) return 'weibo'
  if (host.includes('youtube')) return 'youtube'
  return 'web'
}

// ── 文件解析与序列化 ─────────────────────────────────────────

function splitSections(body) {
  // 按 `## M-xxx` 切；第一个标记之前的散文（标题、原文链接）丢掉。
  const heads = [...body.matchAll(/^## (M-[^\n]*)$/gm)]
  return heads.map((hit, index) => {
    const start = hit.index + hit[0].length
    const end = index + 1 < heads.length ? heads[index + 1].index : body.length
    return { id: hit[1].trim(), chunk: body.slice(start, end) }
  })
}

function readComment(chunk, kind) {
  const hit = new RegExp(`<!-- kbd-${kind} (\\{[\\s\\S]*?\\}) -->`).exec(chunk)
  if (!hit) return null
  try {
    return JSON.parse(hit[1])
  } catch {
    return null
  }
}

function readQuote(chunk) {
  // 引文块：连续的 `> ` 行（可含空行），取第一条注释之后的第一段。
  const lines = chunk.split('\n')
  const out = []
  let started = false
  for (const line of lines) {
    if (/^>\s?/.test(line)) {
      started = true
      out.push(line.replace(/^>\s?/, ''))
      continue
    }
    if (started) {
      if (!line.trim()) continue
      break
    }
  }
  return out.join('\n').trim()
}

function readThought(chunk) {
  const hit = /\*\*我的想法\*\*：([\s\S]*?)(?:\n\n|\n###|$)/.exec(chunk)
  if (!hit) return ''
  return hit[1].split('\n').map((line) => line.replace(/^>\s?/, '')).join('\n').trim()
}

function readClaims(chunk) {
  const section = /### 观点\s*\n([\s\S]*?)(?=\n### |\n## |$)/.exec(chunk)
  if (!section) return []
  const claims = []
  const re = /<!-- kbd-claim (\{[\s\S]*?\}) -->\n([\s\S]*?)(?=\n<!-- kbd-claim |$)/g
  let hit
  while ((hit = re.exec(section[1]))) {
    let data
    try {
      data = JSON.parse(hit[1])
    } catch {
      continue
    }
    const raw = hit[2].trim()
    const text = data.superseded ? raw.replace(/^~~/, '').replace(/~~$/, '').trim() : raw
    claims.push({ ...data, text })
  }
  return claims
}

function readMessages(chunk) {
  const section = /### 讨论\s*\n([\s\S]*)$/.exec(chunk)
  if (!section) return []
  const messages = []
  const re = /<!-- kbd-msg (\{[\s\S]*?\}) -->\n([\s\S]*?)(?=\n<!-- kbd-msg |\n## |$)/g
  let hit
  while ((hit = re.exec(section[1]))) {
    let data
    try {
      data = JSON.parse(hit[1])
    } catch {
      continue
    }
    const body = hit[2]
      .split('\n')
      .map((line) => line.replace(/^\*\*(我|教练)\*\*：/, ''))
      .join('\n')
      .trim()
    messages.push({ ...data, content: body })
  }
  return messages
}

export function parseLearningFile(text, rel = '') {
  const { data, body } = parseFrontmatter(text)
  const meta = { ...(data || {}) }
  const marks = splitSections(body).map(({ id, chunk }) => {
    const head = readComment(chunk, 'mark')
    if (!head) return null
    const claims = readClaims(chunk)
    const messages = readMessages(chunk)
    const current = claims.find((claim) => !claim.superseded) || null
    return {
      ...head,
      id: head.id || id,
      quote: readQuote(chunk),
      thought: readThought(chunk),
      claims,
      messages,
      status: head.status || (current ? 'concluded' : messages.some((m) => m.role === 'assistant') ? 'discussing' : 'marked'),
    }
  }).filter(Boolean)
  marks.sort((a, b) => (a.para - b.para) || ((a.range?.[0] || 0) - (b.range?.[0] || 0)))
  meta.path = rel
  return { meta, marks }
}

function quoteBlock(quote) {
  return quote.split('\n').map((line) => `> ${line}`).join('\n')
}

function claimBlock(claim) {
  const data = { id: claim.id, topics: claim.topics || [], confirmed: claim.confirmed }
  if (claim.superseded) data.superseded = claim.superseded
  const text = claim.superseded ? `~~${claim.text}~~` : claim.text
  return `<!-- kbd-claim ${JSON.stringify(data)} -->\n${text}`
}

function messageBlock(message) {
  const data = { role: message.role, at: message.at }
  if (message.related?.length) data.related = message.related
  const label = message.role === 'user' ? '我' : '教练'
  return `<!-- kbd-msg ${JSON.stringify(data)} -->\n**${label}**：${message.content}`
}

export function serializeLearningFile(doc) {
  const meta = { ...doc.meta }
  const marks = (doc.marks || []).map(normalizeMark)
  meta.type = 'learning'
  meta.mark_count = marks.length
  meta.claim_count = marks.reduce((sum, mark) => sum + (mark.claims || []).filter((claim) => !claim.superseded).length, 0)
  meta.last_updated = doc.meta.last_updated || formatDate(Date.now())
  delete meta.path
  const lines = [buildFrontmatter(meta).trimEnd(), '', `# ${meta.title || '学习'}`, '']
  if (meta.raw) lines.push(`> 原文：[[${meta.raw.replace(/\.md$/, '')}]]`, '')
  for (const mark of marks) {
    lines.push(`## ${mark.id}`, '')
    const data = {
      id: mark.id,
      status: mark.status,
      para: mark.para,
      range: mark.range ?? null,
      created: mark.created,
    }
    if (mark.updated) data.updated = mark.updated
    if (mark.idea) data.idea = mark.idea
    lines.push(`<!-- kbd-mark ${JSON.stringify(data)} -->`, '')
    if (mark.quote) lines.push(quoteBlock(mark.quote), '')
    if (mark.thought) lines.push(`**我的想法**：${mark.thought}`, '')
    if (mark.claims?.length) {
      lines.push('### 观点', '')
      const ordered = [...mark.claims].sort((a, b) => (b.superseded ? 1 : 0) - (a.superseded ? 1 : 0))
      for (const claim of ordered) lines.push(claimBlock(claim), '')
    }
    if (mark.messages?.length) {
      lines.push('### 讨论', '')
      for (const message of mark.messages) lines.push(messageBlock(message), '')
    }
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}

// ── 并发与原子写 ─────────────────────────────────────────────

const locks = new Map()

function withLock(key, task) {
  const previous = locks.get(key) || Promise.resolve()
  const next = previous.then(task, task)
  locks.set(key, next.catch(() => {}))
  return next
}

async function atomicWrite(full, text) {
  await mkdir(dirname(full), { recursive: true })
  const tmp = `${full}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, full)
}

/** 手写或被别的工具改过的学习文件可能缺字段：读进来先补齐，后面才能安全地遍历。 */
function normalizeMark(mark) {
  return { ...mark, claims: Array.isArray(mark.claims) ? mark.claims : [], messages: Array.isArray(mark.messages) ? mark.messages : [] }
}

export function newMarkId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `M-${stamp}-${rand}`
}

/** 同一标题的不同文章不能共用一个学习文件：已有文件属于别的 URL 时顺延 -2、-3。 */
export async function resolveLearningPath(root, { slug, date, url }) {
  const base = learningRelPath({ slug, date })
  const mine = urlKeys(url || '')
  const owner = async (rel) => {
    let text = ''
    try {
      text = await readFile(resolveInVault(root, rel), 'utf8')
    } catch {
      return null
    }
    const data = parseFrontmatter(text).data || {}
    const theirs = urlKeys(data.source_url || data.canonical_url || '')
    const same = mine.length && theirs.some((key) => mine.includes(key))
    return same ? rel : true
  }
  const first = await owner(base)
  if (first === base || !first) return base
  for (let i = 2; i < 100; i += 1) {
    const rel = base.replace(/\.md$/, `-${i}.md`)
    const hit = await owner(rel)
    if (hit === rel || !hit) return rel
  }
  return base.replace(/\.md$/, `-${Date.now()}.md`)
}

export function learningRelPath({ slug, date = formatDate(Date.now()) }) {
  const [year, month] = date.split('-')
  return `${LEARNING_DIR}/${year}/${month}/${slug}.md`
}

export async function readLearning(root, rel) {
  const full = resolveInVault(root, rel)
  const text = await readFile(full, 'utf8')
  return parseLearningFile(text, relPath(root, full))
}

export async function writeLearning(root, doc) {
  const rel = doc.meta.path
  if (!rel) throw Object.assign(new Error('学习文件缺少路径'), { status: 400 })
  const full = resolveInVault(root, rel)
  return withLock(full, async () => {
    doc.meta.last_updated = formatDate(Date.now())
    await atomicWrite(full, serializeLearningFile(doc))
    await touchIndexEntry(root, doc)
    return doc
  })
}

/** 读 → 改 → 写，串行，跨实例靠 mtime 兜底。 */
export async function mutateLearning(root, rel, mutator) {
  const full = resolveInVault(root, rel)
  return withLock(full, async () => {
    const before = await stat(full)
    const doc = await readLearning(root, rel)
    const after = await stat(full)
    if (Math.abs(after.mtimeMs - before.mtimeMs) > 1) {
      // 另一台宿主在我们读的时候改过：重读一次再改，避免覆盖刚写进去的消息。
      Object.assign(doc, await readLearning(root, rel))
    }
    const result = await mutator(doc)
    doc.meta.last_updated = formatDate(Date.now())
    await atomicWrite(full, serializeLearningFile(doc))
    await touchIndexEntry(root, doc)
    return result === undefined ? doc : result
  })
}

// ── 索引缓存 ─────────────────────────────────────────────────

const indexCache = { loaded: false, data: null }

function indexPath() {
  return join(dataDir(), 'learn-index.json')
}

function emptyIndex() {
  return { version: INDEX_VERSION, files: {} }
}

async function loadIndex() {
  if (indexCache.loaded) return indexCache.data
  try {
    const raw = JSON.parse(await readFile(indexPath(), 'utf8'))
    indexCache.data = raw?.version === INDEX_VERSION && raw.files ? raw : emptyIndex()
  } catch {
    indexCache.data = emptyIndex()
  }
  indexCache.loaded = true
  return indexCache.data
}

async function saveIndex(index) {
  const full = indexPath()
  await mkdir(dirname(full), { recursive: true })
  await atomicWrite(full, JSON.stringify(index, null, 1))
}

function summaryOf(doc) {
  const marks = (doc.marks || []).map((rawMark) => {
    const mark = normalizeMark(rawMark)
    const current = mark.claims.find((claim) => !claim.superseded) || null
    return {
      id: mark.id,
      status: mark.status,
      para: mark.para,
      quote: (mark.quote || '').slice(0, 80),
      thought: (mark.thought || '').slice(0, 40),
      claim: current ? current.text : '',
      topics: current ? current.topics || [] : [],
      confirmed: current ? current.confirmed : null,
      idea: mark.idea || null,
      history: normalizeMark(mark).claims.filter((claim) => claim.superseded).length,
      createdAt: mark.created || null,
    }
  })
  return {
    mtime: Date.now(),
    title: doc.meta.title || '',
    url: doc.meta.source_url || '',
    space: doc.meta.space || 'builder',
    raw: doc.meta.raw || '',
    summary: doc.meta.summary || '',
    created: doc.meta.created || null,
    lastMarkAt: marks.reduce((latest, mark) => (mark.createdAt && mark.createdAt > (latest || '') ? mark.createdAt : latest), null),
    marks,
  }
}

async function touchIndexEntry(root, doc) {
  const index = await loadIndex()
  index.files[doc.meta.path] = summaryOf(doc)
  await saveIndex(index)
}

async function listLearningFiles(root) {
  const out = []
  async function walk(dir, depth) {
    if (depth > 4) return
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else if (entry.name.endsWith('.md')) out.push(full)
    }
  }
  await walk(resolveInVault(root, LEARNING_DIR), 0)
  return out
}

/** 增量刷新索引：只重解析 mtime 变了的文件，删掉已消失的。 */
export async function refreshIndex(root, { force = false } = {}) {
  const index = await loadIndex()
  const files = await listLearningFiles(root)
  const seen = new Set()
  let changed = false
  for (const full of files) {
    const rel = relPath(root, full)
    seen.add(rel)
    let info
    try {
      info = await stat(full)
    } catch {
      continue
    }
    const cached = index.files[rel]
    if (!force && cached && Math.abs((cached.mtime || 0) - info.mtimeMs) < 1) continue
    try {
      const doc = parseLearningFile(await readFile(full, 'utf8'), rel)
      index.files[rel] = { ...summaryOf(doc), mtime: info.mtimeMs }
      changed = true
    } catch {
      // 解析失败的文件留在索引外，界面按「损坏」处理
    }
  }
  for (const rel of Object.keys(index.files)) {
    if (!seen.has(rel)) {
      delete index.files[rel]
      changed = true
    }
  }
  if (changed || force) await saveIndex(index)
  return index
}

export async function getIndex(root) {
  return refreshIndex(root)
}

export async function findLearningByMark(root, markId) {
  const index = await getIndex(root)
  for (const [rel, entry] of Object.entries(index.files)) {
    if (entry.marks.some((mark) => mark.id === markId)) return rel
  }
  return null
}

export async function findLearningByUrl(root, url) {
  const keys = new Set(urlKeys(url))
  if (!keys.size) return null
  const index = await getIndex(root)
  for (const [rel, entry] of Object.entries(index.files)) {
    if (urlKeys(entry.url).some((key) => keys.has(key))) return rel
  }
  return null
}

export async function findLearningByRaw(root, rawRel) {
  const index = await getIndex(root)
  for (const [rel, entry] of Object.entries(index.files)) {
    if (entry.raw === rawRel) return rel
  }
  return null
}

export async function recentArticles(root, { limit = 8, offset = 0 } = {}) {
  const index = await getIndex(root)
  const items = Object.entries(index.files)
    .map(([path, entry]) => ({ path, ...entry }))
    .filter((item) => item.marks.length > 0)
    .sort((a, b) => String(b.lastMarkAt || '').localeCompare(String(a.lastMarkAt || '')))
  return {
    total: items.length,
    items: items.slice(offset, offset + limit).map((item) => ({
      path: item.path,
      title: item.title,
      url: item.url,
      space: item.space,
      raw: item.raw,
      summary: item.summary,
      lastMarkAt: item.lastMarkAt,
      counts: {
        marked: item.marks.filter((mark) => mark.status === 'marked').length,
        discussing: item.marks.filter((mark) => mark.status === 'discussing').length,
        concluded: item.marks.filter((mark) => mark.status === 'concluded').length,
      },
    })),
  }
}

export async function listMarks(root, { status = 'open', limit = 20, offset = 0 } = {}) {
  const index = await getIndex(root)
  const pick = (mark) => {
    if (status === 'all') return true
    if (status === 'open') return mark.status !== 'concluded'
    return mark.status === status
  }
  const groups = []
  for (const [path, entry] of Object.entries(index.files)) {
    const marks = entry.marks.filter(pick)
    if (!marks.length) continue
    groups.push({ path, title: entry.title, space: entry.space, lastMarkAt: entry.lastMarkAt, marks })
  }
  groups.sort((a, b) => String(b.lastMarkAt || '').localeCompare(String(a.lastMarkAt || '')))
  const total = groups.reduce((sum, group) => sum + group.marks.length, 0)
  return { total, groups: groups.slice(offset, offset + limit) }
}

/** 认了观点但没挑到主题的那一批，在回看里单独成组。 */
export const UNTAGGED_TOPIC = '__untagged__'

export async function listTopics(root) {
  const index = await getIndex(root)
  const map = new Map()
  let untagged = 0
  let untaggedLast = null
  for (const [path, entry] of Object.entries(index.files)) {
    for (const mark of entry.marks) {
      if (mark.status !== 'concluded') continue
      // 观点认了但没挑到主题：也要出现在回看里，否则这条沉淀就沉底了。
      if (!(mark.topics || []).length) {
        untagged += 1
        if (!untaggedLast || (mark.confirmed || '') > untaggedLast) untaggedLast = mark.confirmed || untaggedLast
        continue
      }
      for (const topic of mark.topics || []) {
        const item = map.get(topic) || { key: topic, count: 0, lastAt: null, claims: 0 }
        item.count += 1
        item.claims += 1
        if (!item.lastAt || (mark.confirmed || '') > item.lastAt) item.lastAt = mark.confirmed || item.lastAt
        map.set(topic, item)
      }
    }
  }
  const topics = [...map.values()].map((item) => {
    const isNew = item.key.startsWith('new:')
    return {
      ...item,
      isNew,
      title: isNew ? item.key.slice(4) : basename(item.key, '.md'),
      space: isNew ? null : (/\/(work|builder|acg)\//.exec(item.key) || [])[1] || null,
    }
  })
  topics.sort((a, b) => b.count - a.count || String(b.lastAt || '').localeCompare(String(a.lastAt || '')))
  if (untagged) topics.push({ key: UNTAGGED_TOPIC, title: '未归档', count: untagged, claims: untagged, lastAt: untaggedLast, space: null, isNew: false, untagged: true })
  return topics
}

export async function topicClaims(root, key) {
  const index = await getIndex(root)
  const claims = []
  const wantUntagged = key === UNTAGGED_TOPIC
  for (const [path, entry] of Object.entries(index.files)) {
    for (const mark of entry.marks) {
      if (mark.status !== 'concluded') continue
      const topics = mark.topics || []
      if (wantUntagged ? topics.length > 0 : !topics.includes(key)) continue
      claims.push({
        markId: mark.id,
        claimId: `C${(mark.history || 0) + 1}`,
        text: mark.claim,
        confirmed: mark.confirmed,
        article: { path, title: entry.title },
        history: mark.history,
      })
    }
  }
  claims.sort((a, b) => String(b.confirmed || '').localeCompare(String(a.confirmed || '')))
  return { topic: key, claims }
}

// ── raw 入库 ─────────────────────────────────────────────────

async function exists(full) {
  try {
    await stat(full)
    return true
  } catch {
    return false
  }
}

async function uniqueSlug(root, space, slug) {
  let attempt = 1
  const base = slug
  while (true) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`
    const year = formatDate(Date.now()).slice(0, 4)
    const month = formatDate(Date.now()).slice(5, 7)
    const rel = `00 raw/${space}/${year}/${month}/${candidate}.md`
    if (!(await exists(resolveInVault(root, rel)))) return { slug: candidate, rel }
    attempt += 1
    if (attempt > 50) throw Object.assign(new Error('同名文件太多，换个标题'), { status: 409 })
  }
}

export async function ensureRaw(root, { url, title, author, publishedAt, paragraphs, space }) {
  // 不用 30 秒缓存：刚写完 raw 就再判一次时缓存还是空的，会重复建文件。
  const lookup = await localIngestIndex(root, { ttl: 0 })
  const hit = url ? lookup(url) : null
  if (hit?.raw) {
    return { raw: hit.raw, created: false, space: (/\/(work|builder|acg)\//.exec(hit.raw) || [])[1] || space }
  }
  const base = slugify(title || 'learning')
  const { slug, rel } = await uniqueSlug(root, space, base)
  const date = formatDate(Date.now())
  const body = [
    buildFrontmatter({
      title: title || slug,
      space,
      platform: platformOf(url),
      source_url: url,
      canonical_url: url,
      ingested_at: new Date().toISOString(),
      captured_at: date,
      published_at: publishedAt || '',
      author: author || '',
      parser: 'kb-desk-learn',
      status: 'parsed',
      tags: ['ingest/kb-desk', 'ingest/learn'],
    }).trimEnd(),
    '',
    `# ${title || slug}`,
    '',
    (paragraphs || []).join('\n\n'),
    '',
  ].join('\n')
  await atomicWrite(resolveInVault(root, rel), body)
  return { raw: rel, created: true, space, slug }
}

export async function appendLog(root, line) {
  const rel = '01 wiki/log.md'
  const full = resolveInVault(root, rel)
  return withLock(full, async () => {
    let text = ''
    try {
      text = await readFile(full, 'utf8')
    } catch {
      text = '# 操作日志\n'
    }
    const next = `${text.trimEnd()}\n\n${line}\n`
    await atomicWrite(full, next)
    return rel
  })
}

// ── concept 反链 ─────────────────────────────────────────────

const OPINION_HEAD = '**我的观点**：'

function backlinkLine({ learningRel, markId, date, text }) {
  const link = `[[${learningRel.replace(/\.md$/, '')}#${markId}]]`
  return `- ${link} — ${date} ${String(text).replace(/\s+/g, ' ').slice(0, 120)}`
}

export async function syncConceptBacklink(root, { conceptRel, learningRel, markId, date, text, remove = false }) {
  const full = resolveInVault(root, conceptRel)
  return withLock(full, async () => {
    let body
    try {
      body = await readFile(full, 'utf8')
    } catch {
      return { ok: false, reason: 'concept-missing' }
    }
    const anchor = `#${markId}]]`
    const lines = body.split('\n')
    const existingIndex = lines.findIndex((line) => line.includes(anchor))
    if (remove) {
      if (existingIndex < 0) return { ok: true, changed: false }
      lines.splice(existingIndex, 1)
      await atomicWrite(full, lines.join('\n'))
      return { ok: true, changed: true }
    }
    const nextLine = backlinkLine({ learningRel, markId, date, text })
    if (existingIndex >= 0) {
      if (lines[existingIndex] === nextLine) return { ok: true, changed: false }
      lines[existingIndex] = nextLine
      await atomicWrite(full, lines.join('\n'))
      return { ok: true, changed: true }
    }
    const headIndex = lines.findIndex((line) => line.trim() === OPINION_HEAD)
    if (headIndex >= 0) {
      let insertAt = headIndex + 1
      while (insertAt < lines.length && /^-\s/.test(lines[insertAt])) insertAt += 1
      lines.splice(insertAt, 0, nextLine)
      await atomicWrite(full, lines.join('\n'))
      return { ok: true, changed: true }
    }
    const sectionIndex = lines.findIndex((line) => /^##\s*相关链接/.test(line))
    if (sectionIndex >= 0) {
      let insertAt = lines.length
      for (let i = sectionIndex + 1; i < lines.length; i += 1) {
        if (/^##\s/.test(lines[i])) {
          insertAt = i
          break
        }
      }
      const block = ['', OPINION_HEAD, nextLine, '']
      lines.splice(insertAt, 0, ...block)
      await atomicWrite(full, lines.join('\n'))
      return { ok: true, changed: true }
    }
    const next = `${body.trimEnd()}\n\n## 相关链接\n\n${OPINION_HEAD}\n${nextLine}\n`
    await atomicWrite(full, next)
    return { ok: true, changed: true }
  })
}

export async function removeConceptBacklinks(root, claims) {
  const changes = []
  for (const claim of claims) {
    for (const topic of claim.topics || []) {
      if (topic.startsWith('new:')) continue
      const result = await syncConceptBacklink(root, {
        conceptRel: `${topic}.md`,
        learningRel: claim.learningRel,
        markId: claim.markId,
        remove: true,
      })
      if (result.changed) changes.push(`${topic}.md`)
    }
  }
  return changes
}

// ── 旧文件清理 ───────────────────────────────────────────────

export async function deleteLearningFile(root, rel) {
  const full = resolveInVault(root, rel)
  await unlink(full).catch(() => {})
  const index = await loadIndex()
  if (index.files[rel]) {
    delete index.files[rel]
    await saveIndex(index)
  }
}

/** 摄入完成后再点：把 summary 路径回写到学习文件 frontmatter（watcher 用）。 */
export async function setLearningSummary(root, { rawRel, summaryRel }) {
  const rel = await findLearningByRaw(root, rawRel)
  if (!rel) return null
  return mutateLearning(root, rel, (doc) => {
    doc.meta.summary = summaryRel
    return doc
  })
}

/** 有标记、原文已进 raw、但还没有 summary 的学习文件：交给队列补一趟摄入。 */
export async function pendingIngestDocs(root) {
  const index = await getIndex(root)
  const lookup = await localIngestIndex(root, { ttl: 0 }).catch(() => null)
  const out = []
  for (const [rel, entry] of Object.entries(index.files)) {
    if (!entry.raw || entry.summary) continue
    if (!entry.marks?.length) continue
    // frontmatter 没回写、但摘要其实已经建出来了（手动 apply / 另一个实例跑完），也算完成。
    const hit = entry.url && lookup ? lookup(entry.url) : null
    if (hit?.summary) continue
    out.push({ path: entry.raw, title: entry.title, origin: 'raw', learningRel: rel })
  }
  return out
}

/** 候选主题：全库的概念页 / 打法页，按 space 排在前面。 */
export async function listConceptPages(root, space = 'builder') {
  const out = []
  for (const candidate of ['builder', 'work', 'acg']) {
    const dir = resolveInVault(root, `01 wiki/${candidate}/concepts`)
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('.')) continue
      const text = await readFile(join(dir, entry.name), 'utf8').catch(() => '')
      const title = parseFrontmatter(text).data?.title || basename(entry.name, '.md')
      out.push({ key: `01 wiki/${candidate}/concepts/${entry.name}`.replace(/\.md$/, ''), title, space: candidate })
    }
  }
  const rank = (item) => (item.space === space ? 0 : 1)
  out.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, 'zh'))
  return out
}

/** 概念页的一句话摘要，给讨论做上下文。 */
export async function conceptExcerpt(root, key) {
  const text = await readFile(resolveInVault(root, `${key}.md`), 'utf8').catch(() => '')
  if (!text) return null
  const { data, body } = parseFrontmatter(text)
  const line = body.split('\n').map((item) => item.trim()).find((item) => item && !item.startsWith('#') && !item.startsWith('<!--') && !item.startsWith('---'))
  return { key, title: data?.title || basename(key), excerpt: (line || '').replace(/^>\s*/, '').slice(0, 240) }
}
