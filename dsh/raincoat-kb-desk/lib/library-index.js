// 文章视图的索引：扫 00 raw 的 frontmatter，给出「最近摄入」并挂上学习状态。
// 列表只读索引，不逐篇解析正文；raw 的 mtime 没变就复用缓存。
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { dataDir } from './config.js'
import { getIndex } from './learning-store.js'
import { parseFrontmatter, relPath, resolveInVault } from './vault.js'

const INDEX_VERSION = 1
const RAW_DIR = '00 raw'
const WIKI_DIR = '01 wiki'
const SKIP = /^(\.|_|README)/i

function indexPath() {
  return join(dataDir(), 'library-index.json')
}

async function readHead(full, limit = 8192) {
  const handle = await open(full, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

async function walk(root, prefix, out = []) {
  const full = resolveInVault(root, prefix)
  let entries = []
  try {
    entries = await readdir(full, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (SKIP.test(entry.name)) continue
    const rel = `${prefix}/${entry.name}`
    if (entry.isDirectory()) await walk(root, rel, out)
    else if (entry.name.toLowerCase().endsWith('.md')) out.push(rel)
  }
  return out
}

function iso(value, fallback = null) {
  if (!value) return fallback
  const ms = Date.parse(String(value).replace(/'/g, ''))
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback
}

function spaceOf(rel, data) {
  if (data?.space) return data.space
  const hit = new RegExp(`^${RAW_DIR}/([^/]+)/`).exec(rel)
  return hit ? hit[1] : 'builder'
}

function titleOf(rel, data) {
  if (data?.title) return data.title
  return basename(rel, '.md').replace(/^\d{4}[-_]\d{2}[-_]\d{2}[-_]/, '').replace(/[-_]/g, ' ')
}

function countsOf(entry) {
  const marks = entry?.marks || []
  const claims = marks.filter((mark) => mark.status === 'concluded').length
  const ideas = new Set(marks.map((mark) => mark.idea).filter(Boolean)).size
  return { marks: marks.length, claims, ideas }
}

function stateOf(counts) {
  if (counts.claims > 0) return 'idea'
  if (counts.marks > 0) return 'reading'
  return 'new'
}

async function loadCache() {
  try {
    const raw = JSON.parse(await readFile(indexPath(), 'utf8'))
    if (raw?.version === INDEX_VERSION && raw.raws) return raw
  } catch {
    // 首次构建
  }
  return { version: INDEX_VERSION, builtAt: null, raws: {}, summaries: {} }
}

async function saveCache(cache) {
  const full = indexPath()
  await mkdir(dirname(full), { recursive: true })
  const { writeFile, rename } = await import('node:fs/promises')
  const tmp = `${full}.tmp`
  await writeFile(tmp, JSON.stringify(cache, null, 1), 'utf8')
  await rename(tmp, full)
}

async function scanSummaries(root, cache) {
  const files = await walk(root, WIKI_DIR)
  const next = {}
  for (const rel of files) {
    if (!/\/summaries\//.test(rel) || !rel.endsWith('.md')) continue
    let info
    try {
      info = await stat(resolveInVault(root, rel))
    } catch {
      continue
    }
    const cached = cache.summaries[rel]
    if (cached && cached.mtime === info.mtimeMs) {
      next[rel] = cached
      continue
    }
    try {
      const text = await readHead(resolveInVault(root, rel))
      const { data } = parseFrontmatter(text)
      if (!data?.source) continue
      next[rel] = { mtime: info.mtimeMs, source: String(data.source).replace(/^['"]|['"]$/g, '') }
    } catch {
      // 单个摘要坏了不影响列表
    }
  }
  return next
}

export async function buildLibraryIndex(root, { force = false } = {}) {
  const cache = await loadCache()
  const files = await walk(root, RAW_DIR)
  const nextRaws = {}
  const nextSummaries = force ? {} : await scanSummaries(root, cache)
  const summaryByRaw = {}
  for (const [rel, item] of Object.entries(nextSummaries)) {
    if (item.source) summaryByRaw[item.source] = rel
  }
  for (const rel of files) {
    let info
    try {
      info = await stat(resolveInVault(root, rel))
    } catch {
      continue
    }
    const cached = cache.raws[rel]
    if (!force && cached && cached.mtime === info.mtimeMs && cached.size === info.size) {
      nextRaws[rel] = cached
      continue
    }
    try {
      const { data } = parseFrontmatter(await readHead(resolveInVault(root, rel)))
      const captured = iso(data?.captured_at || data?.captured)
      const ingested = iso(data?.ingested_at || data?.ingested, captured || new Date(info.mtimeMs).toISOString())
      nextRaws[rel] = {
        raw: rel,
        title: titleOf(rel, data),
        space: spaceOf(rel, data),
        platform: data?.platform || data?.clipper || '',
        author: data?.author || '',
        source: data?.canonical_url || data?.source_url || data?.source || '',
        ingestedAt: ingested,
        capturedAt: captured,
        publishedAt: iso(data?.published_at),
        status: data?.status || '',
        mtime: info.mtimeMs,
        size: info.size,
      }
    } catch {
      // 读不到 frontmatter 的 raw 也保留一行，至少能在列表里看见
      nextRaws[rel] = {
        raw: rel,
        title: titleOf(rel, null),
        space: spaceOf(rel, null),
        platform: '',
        author: '',
        source: '',
        ingestedAt: new Date(info.mtimeMs).toISOString(),
        capturedAt: null,
        publishedAt: null,
        status: '',
        mtime: info.mtimeMs,
        size: info.size,
      }
    }
  }
  const next = {
    version: INDEX_VERSION,
    builtAt: new Date().toISOString(),
    raws: nextRaws,
    summaries: nextSummaries,
  }
  await saveCache(next)
  return { cache: next, summaryByRaw }
}

function matches(item, { status, space, q }) {
  if (status === 'new' && item.state !== 'new') return false
  if (status === 'reading' && item.state !== 'reading') return false
  if (status === 'idea' && item.state !== 'idea') return false
  if (space && item.space !== space) return false
  if (q) {
    const hay = `${item.title} ${item.author} ${item.space} ${item.source} ${item.platform}`.toLowerCase()
    if (!hay.includes(String(q).toLowerCase())) return false
  }
  return true
}

export async function listLibrary(root, { status = 'all', space = '', q = '', limit = 50, offset = 0 } = {}) {
  const { cache, summaryByRaw } = await buildLibraryIndex(root)
  const learn = await getIndex(root)
  const byRaw = new Map()
  for (const [rel, entry] of Object.entries(learn.files)) if (entry.raw) byRaw.set(entry.raw, { rel, entry })
  const all = Object.values(cache.raws).map((raw) => {
    const hit = byRaw.get(raw.raw)
    const counts = countsOf(hit?.entry)
    return {
      ...raw,
      summary: summaryByRaw[raw.raw] || hit?.entry?.summary || '',
      learning: hit?.rel || '',
      counts,
      state: stateOf(counts),
      lastMarkAt: hit?.entry?.lastMarkAt || null,
    }
  }).sort((a, b) => String(b.ingestedAt).localeCompare(String(a.ingestedAt)) || a.raw.localeCompare(b.raw))
  const counts = { all: 0, new: 0, reading: 0, idea: 0 }
  const scoped = []
  for (const item of all) {
    if (!matches(item, { status: 'all', space, q })) continue
    scoped.push(item)
    counts[item.state] += 1
    counts.all += 1
  }
  const items = scoped.filter((item) => matches(item, { status, space, q }))
  return {
    total: items.length,
    counts,
    spaces: [...new Set(all.map((item) => item.space))].sort(),
    items: items.slice(Math.max(0, offset), Math.max(0, offset) + Math.min(2000, Math.max(1, limit))),
  }
}

export async function libraryNeighbors(root, { raw, status = 'all', space = '', q = '' } = {}) {
  const payload = await listLibrary(root, { status, space, q, limit: 2000, offset: 0 })
  const index = payload.items.findIndex((item) => item.raw === raw)
  if (index < 0) return { prev: null, next: null }
  return {
    prev: index > 0 ? payload.items[index - 1] : null,
    next: index + 1 < payload.items.length ? payload.items[index + 1] : null,
  }
}

export async function getLibraryMeta(root, raw) {
  const { cache, summaryByRaw } = await buildLibraryIndex(root)
  const item = cache.raws[raw]
  if (!item) return null
  return { ...item, summary: summaryByRaw[raw] || '' }
}
