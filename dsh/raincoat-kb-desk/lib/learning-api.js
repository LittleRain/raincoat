// 学习 tab 的接口：打开文章 → 标记 → 线程 → 收成观点 → 按主题回看。
// 状态全在 vault 的文件里，这里只做编排；模型调用只有线程对话与观点起草两处。
import { readFile, rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { CLAIM_SYSTEM, claimUserPrompt, callModel, parseJsonLoose, THREAD_SYSTEM, threadUserPrompt } from './ai.js'
import { fetchArticle, rawParagraphs, textOnly } from './learn.js'
import {
  appendLog,
  conceptExcerpt,
  ensureRaw,
  findLearningByMark,
  findLearningByRaw,
  findLearningByUrl,
  guessSpace,
  resolveLearningPath,
  listConceptPages,
  learningRelPath,
  listMarks,
  listTopics,
  mutateLearning,
  newMarkId,
  readLearning,
  recentArticles,
  removeConceptBacklinks,
  syncConceptBacklink,
  topicClaims,
  writeLearning,
} from './learning-store.js'
import { enqueue, findByPath } from './triage-queue.js'
import { assignMarkIdea, createIdea, ensureIdeaMigration, getIdea, linkIdeas, listIdeas, listTopics as listIdeaTopics, mergeIdeas, topicPage, unlinkIdeas, updateIdea } from './idea-store.js'
import { getLibraryMeta, libraryNeighbors, listLibrary } from './library-index.js'
import { buildFrontmatter, formatDate, localIngestIndex, parseFrontmatter, readDoc, resolveInVault, searchVault, slugify } from './vault.js'

const CONCEPT_TEMPLATE = (title, space, date, note) => `${buildFrontmatter({
  title,
  type: 'concept-page',
  space,
  created: date,
  last_updated: date,
  source_count: 0,
  status: 'draft',
  tags: [],
}).trimEnd()}
<!-- ═══ 线上区：当前真相，有新信息就重写 ═══ -->

> ${note || title}

## State

（待补：这个主题暂时只有「我的观点」里的一条判断，还没有入库来源。）

## Open Threads

- （无）

---

## Timeline

## 相关链接

**我的观点**：
`

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

async function readRawParagraphs(root, rawRel) {
  if (!rawRel) return null
  try {
    const doc = await readDoc(root, rawRel)
    return rawParagraphs(doc.body)
  } catch {
    return null
  }
}

function ingestState(rawRel, summaryRel) {
  if (!rawRel) return { status: 'unfiled', raw: null, summary: null, job: null }
  if (summaryRel) return { status: 'ingested', raw: rawRel, summary: summaryRel, job: null }
  const job = findByPath(rawRel)
  if (job && job.status !== 'applied' && job.status !== 'failed') {
    return { status: job.status === 'running' ? 'running' : 'queued', raw: rawRel, summary: null, job: { status: job.status, error: null } }
  }
  if (job?.status === 'failed') return { status: 'failed', raw: rawRel, summary: null, job: { status: 'failed', error: job.error } }
  return { status: 'pending', raw: rawRel, summary: null, job: null }
}

function relatedFromClaims(doc, mark) {
  const keys = new Set()
  for (const claim of mark?.claims || []) for (const key of claim.topics || []) if (!key.startsWith('new:')) keys.add(key)
  return [...keys]
}

async function relatedContext(root, doc, mark, message) {
  const items = []
  for (const key of relatedFromClaims(doc, mark).slice(0, 3)) {
    const item = await conceptExcerpt(root, key)
    if (item) items.push(item)
  }
  try {
    const hits = await searchVault(root, `${mark?.quote || ''} ${mark?.thought || ''} ${message || ''} ${doc.meta.title || ''}`, 8)
    for (const hit of hits) {
      if (hit.path.startsWith('00 raw/')) continue
      if (hit.path === doc.meta.raw) continue
      if (items.some((item) => item.key === hit.path.replace(/\.md$/, ''))) continue
      items.push({ key: hit.path, title: hit.title, excerpt: hit.excerpt })
      if (items.length >= 5) break
    }
  } catch {
    // 检索失败不影响讨论
  }
  return items
}

function markView(mark) {
  const current = mark.claims.find((claim) => !claim.superseded) || null
  return {
    id: mark.id,
    status: mark.status,
    para: mark.para,
    range: mark.range ?? null,
    idea: mark.idea || null,
    quote: mark.quote,
    thought: mark.thought || '',
    created: mark.created,
    updated: mark.updated || null,
    claim: current,
    history: mark.claims.filter((claim) => claim.superseded).map((claim) => ({ text: claim.text, topics: claim.topics, superseded: claim.superseded })),
    messages: (mark.messages || []).map((message) => ({ role: message.role, at: message.at, content: message.content, related: message.related || [] })),
  }
}

function docView(doc, paragraphs) {
  return {
    learning: doc.meta.path,
    title: doc.meta.title || '',
    url: doc.meta.source_url || '',
    space: doc.meta.space || 'builder',
    raw: doc.meta.raw || null,
    summary: doc.meta.summary || null,
    ingest: ingestState(doc.meta.raw || null, doc.meta.summary || null),
    paragraphs: paragraphs || [],
    marks: (doc.marks || []).map(markView),
  }
}

async function articleInfo(root, url) {
  const fetched = await fetchArticle(url)
  const learningRel = await findLearningByUrl(root, url)
  if (learningRel) {
    const doc = await readLearning(root, learningRel)
    const paragraphs = (await readRawParagraphs(root, doc.meta.raw)) || fetched.paragraphs
    return { fetched, doc, paragraphs, learningRel }
  }
  // 链接可能早就被别的通道收进 raw 了（worker 投递 / 手动入库），这时阅读也用 raw 的段落。
  const rawRel = await rawFromUrl(root, url)
  const paragraphs = (await readRawParagraphs(root, rawRel)) || fetched.paragraphs
  return { fetched, doc: null, paragraphs, learningRel: null, rawRel }
}

async function rawFromUrl(root, url) {
  const lookup = await localIngestIndex(root)
  return lookup(url)?.raw || null
}

async function ensureLearningDoc(root, { url, title, author, publishedAt, paragraphs, space }) {
  const existing = await findLearningByUrl(root, url)
  if (existing) {
    const doc = await readLearning(root, existing)
    const rawParagraphsNow = await readRawParagraphs(root, doc.meta.raw)
    return { doc, paragraphs: rawParagraphsNow || paragraphs, created: false }
  }
  const pickedSpace = space || guessSpace({ title, paragraphs, url })
  const raw = await ensureRaw(root, { url, title, author, publishedAt, paragraphs, space: pickedSpace })
  const normalized = (await readRawParagraphs(root, raw.raw)) || paragraphs
  const slug = basename(raw.raw, '.md')
  const rel = await resolveLearningPath(root, { slug, date: formatDate(Date.now()), url })
  const doc = {
    meta: {
      title: title || slug,
      type: 'learning',
      space: raw.space || pickedSpace,
      source_url: url,
      raw: raw.raw,
      created: formatDate(Date.now()),
      last_updated: formatDate(Date.now()),
      tags: ['learn'],
    },
    marks: [],
  }
  doc.meta.path = rel
  await writeLearning(root, doc)
  return { doc, paragraphs: normalized, created: true }
}

/** 中文按二字组、英文按词切开，用来给候选主题预筛与兜底排序（不引入分词依赖）。 */
function bigrams(value) {
  const clean = String(value || '').toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, ' ')
  const out = new Set()
  for (const token of clean.split(' ')) {
    if (!token) continue
    if (/^[a-z0-9]+$/.test(token)) {
      if (token.length >= 3) out.add(token)
      continue
    }
    for (let i = 0; i + 2 <= token.length; i += 1) out.add(token.slice(i, i + 2))
  }
  return out
}

function overlapScore(a, b) {
  let hits = 0
  for (const gram of a) if (b.has(gram)) hits += 1
  return hits
}

/** 候选太多时先按字面重叠收窄，模型才看得见标题；相关性为 0 的页不送进去。 */
function shortlistTopics(candidates, probe, space) {
  const scored = candidates.map((item) => {
    const bag = bigrams(`${item.title} ${basename(item.key)}`)
    return { item, score: overlapScore(probe, bag) + (item.space === space ? 1 : 0) }
  })
  scored.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title, 'zh'))
  return { shortlist: scored.slice(0, 20).map((row) => row.item), best: scored[0] || null }
}

/** 模型可能把 key 写成 basename 或缺前缀，按 key / 结尾 / basename 三级找回。 */
function resolveCandidate(rawKey, candidates) {
  const key = String(rawKey || '').trim().replace(/\.md$/, '')
  if (!key) return null
  const exact = candidates.find((item) => item.key === key)
  if (exact) return exact
  const tail = basename(key)
  return candidates.find((item) => basename(item.key) === tail) || null
}

async function pickTopics(ctx, root, { article, mark, text, space }) {
  const all = await listConceptPages(root, space)
  // 预筛与兜底只看「用户确认的判断 + 这一句引文」：带上文章标题会把候选一律带偏到文章主题上。
  const probe = bigrams([text, mark?.quote || ''].join(' '))
  const { shortlist } = shortlistTopics(all, probe, space)
  let picked = null
  try {
    const { text: raw } = await callModel(ctx, {
      system: CLAIM_SYSTEM,
      messages: [{ role: 'user', content: claimUserPrompt({ article, mark, candidates: shortlist, text }) }],
      maxTokens: 400,
    })
    const parsed = parseJsonLoose(raw)
    if (parsed && typeof parsed === 'object') picked = parsed
  } catch {
    picked = null
  }
  const toTopic = (item) => {
    const key = String(item?.key || '').trim()
    if (!key) return null
    if (key.startsWith('new:')) {
      const name = key.slice(4).trim().slice(0, 20)
      return name ? { key: `new:${name}`, title: name, reason: String(item?.reason || '').slice(0, 80) } : null
    }
    const hit = resolveCandidate(key, all)
    if (!hit) return null
    return { key: hit.key, title: hit.title, reason: String(item?.reason || '').slice(0, 80) }
  }
  const topics = (Array.isArray(picked?.topics) ? picked.topics : []).map(toTopic).filter(Boolean).slice(0, 2)
  const claim = String(picked?.claim || text || '').trim().slice(0, 120) || text
  if (topics.length) return { claim, topics }
  // 模型没给可用主题时：只有字面确实压得上（≥3 个字面片段）才兜底挂一个，否则宁可不挂。
  const fallback = all
    .map((item) => ({ item, score: overlapScore(probe, bigrams(`${item.title} ${basename(item.key)}`)) }))
    .sort((a, b) => b.score - a.score)[0]
  if (fallback && fallback.score >= 3) {
    return { claim, topics: [{ key: fallback.item.key, title: fallback.item.title, reason: '字面重叠' }] }
  }
  return { claim, topics: [] }
}

async function ensureConceptPage(root, key, space, date, note) {
  if (!key.startsWith('new:')) return { key, title: basename(key), created: false }
  const title = key.slice(4).trim()
  const rel = `01 wiki/${space}/concepts/${slugify(title)}.md`
  const full = resolveInVault(root, rel)
  try {
    await readFile(full, 'utf8')
    return { key: rel.replace(/\.md$/, ''), title, created: false }
  } catch {
    const { mkdir, writeFile } = await import('node:fs/promises')
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, CONCEPT_TEMPLATE(title, space, date, note), 'utf8')
    return { key: rel.replace(/\.md$/, ''), title, created: true }
  }
}

export async function handleLearning(ctx, { req, res, url, path, method, root, json, readJson, query }) {
  // ── 打开一篇文章（新链接或已有学习文件） ──
  if (path === '/learn/open' && method === 'POST') {
    const body = await readJson(req)
    if (body.raw) {
      const raw = String(body.raw)
      const learning = await findLearningByRaw(root, raw)
      if (learning) {
        const doc = await readLearning(root, learning)
        const paragraphs = (await readRawParagraphs(root, raw)) || []
        return json(res, 200, { article: docView(doc, paragraphs) })
      }
      const rawDoc = await readDoc(root, raw)
      const meta = (await getLibraryMeta(root, raw)) || {}
      const paragraphs = rawParagraphs(rawDoc.body)
      return json(res, 200, {
        article: {
          learning: null,
          title: rawDoc.title,
          url: rawDoc.frontmatter?.source_url || rawDoc.frontmatter?.canonical_url || rawDoc.frontmatter?.source || '',
          site: rawDoc.frontmatter?.platform || '',
          author: rawDoc.frontmatter?.author || '',
          publishedAt: rawDoc.frontmatter?.published_at || '',
          space: rawDoc.frontmatter?.space || meta.space || 'builder',
          raw,
          summary: meta.summary || null,
          ingest: ingestState(raw, meta.summary || null),
          paragraphs,
          marks: [],
          thin: paragraphs.join('').length < 400,
        },
      })
    }
    if (body.learning) {
      const doc = await readLearning(root, String(body.learning))
      const paragraphs = (await readRawParagraphs(root, doc.meta.raw)) || []
      return json(res, 200, { article: docView(doc, paragraphs) })
    }
    const target = String(body.url || '').trim()
    if (!target) return json(res, 400, { error: '缺少 url' })
    const { fetched, doc, paragraphs, rawRel } = await articleInfo(root, target)
    if (doc) return json(res, 200, { article: docView(doc, paragraphs) })
    return json(res, 200, {
      article: {
        learning: null,
        title: fetched.title,
        url: fetched.url,
        site: fetched.site,
        author: fetched.author,
        publishedAt: fetched.publishedAt,
        space: guessSpace({ title: fetched.title, paragraphs, url: target }),
        raw: rawRel || null,
        summary: null,
        ingest: ingestState(rawRel, null),
        paragraphs,
        marks: [],
        thin: fetched.thin,
      },
    })
  }

  // ── 加标记（第一次标记时原文落 raw 并自动排队摄入） ──
  if (path === '/learn/mark' && method === 'POST') {
    const body = await readJson(req)
    const target = String(body.url || '').trim()
    const rawTarget = String(body.raw || '').trim()
    const paragraphs = Array.isArray(body.paragraphs) ? body.paragraphs.map((line) => String(line)) : []
    const para = Math.max(0, Number(body.para) || 0)
    if (!target && !rawTarget) return json(res, 400, { error: '缺少 url' })
    if (!paragraphs.length) return json(res, 400, { error: '这篇文章没有正文段落，回原文里标吧' })
    let learning = rawTarget && !target ? await findLearningByRaw(root, rawTarget) : null
    let prepared
    if (learning) {
      const doc = await readLearning(root, learning)
      prepared = { doc, paragraphs: (await readRawParagraphs(root, rawTarget)) || paragraphs, created: false }
    } else if (rawTarget && !target) {
      const rawDoc = await readDoc(root, rawTarget)
      const rel = learningRelPath({ slug: basename(rawTarget, '.md'), date: formatDate(Date.now()) })
      const doc = {
        meta: {
          title: rawDoc.title,
          space: rawDoc.frontmatter?.space || body.space || 'builder',
          source_url: rawDoc.frontmatter?.source_url || rawDoc.frontmatter?.canonical_url || rawDoc.frontmatter?.source || '',
          raw: rawTarget,
          created: formatDate(Date.now()),
          last_updated: formatDate(Date.now()),
          type: 'learning',
          tags: [],
        },
        marks: [],
        path: rel,
      }
      doc.meta.path = rel
      prepared = { doc, paragraphs: (await readRawParagraphs(root, rawTarget)) || paragraphs, created: true }
    } else {
      prepared = await ensureLearningDoc(root, {
        url: target,
        title: String(body.title || '').trim() || '未命名文章',
        author: body.author || '',
        publishedAt: body.publishedAt || '',
        paragraphs,
        space: body.space || null,
      })
    }
    const { doc, paragraphs: canonical, created } = prepared
    const quote = String(body.quote || canonical[para] || '').trim()
    if (!quote) return json(res, 400, { error: '这一段是空的' })
    const existing = doc.marks.find((mark) => mark.para === para && mark.quote === quote)
    if (existing) {
      if (body.thought) existing.thought = String(body.thought).slice(0, 400)
      await writeLearning(root, doc)
      return json(res, 200, { learning: doc.meta.path, mark: markView(existing), article: docView(doc, canonical), created })
    }
    const now = new Date()
    const mark = {
      id: newMarkId(now),
      status: 'marked',
      para,
      range: Array.isArray(body.range) ? [Number(body.range[0]) || 0, Number(body.range[1]) || quote.length] : null,
      created: now.toISOString(),
      quote,
      thought: String(body.thought || '').slice(0, 400),
      claims: [],
      messages: [],
    }
    doc.marks.push(mark)
    doc.marks.sort((a, b) => (a.para - b.para) || ((a.range?.[0] || 0) - (b.range?.[0] || 0)))
    await writeLearning(root, doc)
    if (created) await appendLog(root, `## [${formatDate(now)}] learn:${doc.meta.space} | 开始学习《${doc.meta.title}》→ ${doc.meta.raw}`)
    return json(res, 200, { learning: doc.meta.path, mark: markView(mark), article: docView(doc, canonical), created })
  }

  // ── 手动补一次摄入（自动补扫没跑到、或失败后重试） ──
  if (path === '/learn/ingest' && method === 'POST') {
    const body = await readJson(req)
    const doc = await readLearning(root, String(body.learning || ''))
    if (!doc.meta.raw) return json(res, 409, { error: '这篇原文还没入库，先标一条' })
    if (doc.meta.summary) return json(res, 200, { ingest: ingestState(doc.meta.raw, doc.meta.summary) })
    await enqueue(ctx, root, [{ path: doc.meta.raw, title: doc.meta.title, origin: 'raw' }])
    return json(res, 200, { ingest: ingestState(doc.meta.raw, doc.meta.summary) })
  }

  // ── 改标记（想法 / 引文） ──
  if (path === '/learn/mark' && method === 'PATCH') {
    const body = await readJson(req)
    const result = await mutateLearning(root, String(body.learning || ''), (doc) => {
      const mark = doc.marks.find((item) => item.id === body.markId)
      if (!mark) throw bad('找不到这条标记', 404)
      if (typeof body.thought === 'string') mark.thought = body.thought.slice(0, 400)
      if (typeof body.quote === 'string' && body.quote.trim()) mark.quote = body.quote.trim()
      mark.updated = new Date().toISOString()
      return markView(mark)
    })
    return json(res, 200, { mark: result })
  }

  // ── 删标记 ──
  if (path === '/learn/mark' && method === 'DELETE') {
    const body = await readJson(req)
    const removed = await mutateLearning(root, String(body.learning || ''), async (doc) => {
      const index = doc.marks.findIndex((item) => item.id === body.markId)
      if (index < 0) throw bad('找不到这条标记', 404)
      const [mark] = doc.marks.splice(index, 1)
      await removeConceptBacklinks(root, (mark.claims || []).map((claim) => ({ ...claim, markId: mark.id, learningRel: doc.meta.path })))
      return { ok: true, id: mark.id }
    })
    return json(res, 200, removed)
  }

  // ── 文章视图：最近摄入 / 上下篇 ──
  if (path === '/learn/library/neighbors' && method === 'GET') {
    return json(res, 200, await libraryNeighbors(root, {
      raw: query(url, 'raw') || '',
      status: query(url, 'status', 'all'),
      space: query(url, 'space') || '',
      q: query(url, 'q') || '',
    }))
  }
  if (path === '/learn/library' && method === 'GET') {
    return json(res, 200, await listLibrary(root, {
      status: query(url, 'status', 'all'),
      space: query(url, 'space') || '',
      q: query(url, 'q') || '',
      limit: Math.min(Number(query(url, 'limit', 50)) || 50, 200),
      offset: Number(query(url, 'offset', 0)) || 0,
    }))
  }

  // ── 想法列表 / 详情 / 主题页 / 关系 ──
  if (path === '/learn/ideas' && method === 'GET') {
    return json(res, 200, await listIdeas(root, {
      filter: query(url, 'filter', 'all'),
      topic: query(url, 'topic') || '',
      q: query(url, 'q') || '',
      limit: Math.min(Number(query(url, 'limit', 50)) || 50, 200),
      offset: Number(query(url, 'offset', 0)) || 0,
    }))
  }
  if (path === '/learn/idea/topics' && method === 'GET') {
    return json(res, 200, { topics: await listIdeaTopics(root) })
  }
  if (path === '/learn/idea/topic' && method === 'GET') {
    const topic = query(url, 'topic') || ''
    if (!topic) return json(res, 400, { error: '缺少 topic' })
    return json(res, 200, await topicPage(root, topic))
  }
  if (path === '/learn/idea' && method === 'GET') {
    const id = query(url, 'id') || ''
    if (!id) return json(res, 400, { error: '缺少 id' })
    const payload = await getIdea(root, id)
    return payload ? json(res, 200, payload) : json(res, 404, { error: '找不到这个想法' })
  }
  if (path === '/learn/idea' && method === 'POST') {
    const body = await readJson(req)
    return json(res, 200, await createIdea(root, {
      statement: body.statement,
      topics: Array.isArray(body.topics) ? body.topics : [],
      markId: body.markId || null,
      learning: body.learning || null,
    }))
  }
  if (path === '/learn/idea' && method === 'PATCH') {
    const body = await readJson(req)
    return json(res, 200, await updateIdea(root, body))
  }
  if (path === '/learn/idea/link' && method === 'POST') {
    const body = await readJson(req)
    return json(res, 200, await linkIdeas(root, { from: body.from, to: body.to, type: body.type, note: body.note }))
  }
  if (path === '/learn/idea/link' && method === 'DELETE') {
    const body = await readJson(req)
    return json(res, 200, await unlinkIdeas(root, { from: body.from, to: body.to }))
  }
  if (path === '/learn/idea/merge' && method === 'POST') {
    const body = await readJson(req)
    return json(res, 200, await mergeIdeas(root, { from: body.from, into: body.into, keep: body.keep, statement: body.statement }))
  }

  // ── 标记列表（未收/已收） ──
  if (path === '/learn/marks' && method === 'GET') {
    const status = query(url, 'status', 'open')
    const limit = Math.min(Number(query(url, 'limit', 20)) || 20, 50)
    const offset = Number(query(url, 'offset', 0)) || 0
    return json(res, 200, await listMarks(root, { status, limit, offset }))
  }

  // ── 最近学过的文章 ──
  if (path === '/learn/recent' && method === 'GET') {
    const limit = Math.min(Number(query(url, 'limit', 8)) || 8, 30)
    const offset = Number(query(url, 'offset', 0)) || 0
    return json(res, 200, await recentArticles(root, { limit, offset }))
  }

  // ── 讨论（SSE） ──
  if (path === '/learn/discuss' && method === 'POST') {
    const body = await readJson(req)
    const message = String(body.message || '').trim()
    if (!message) return json(res, 400, { error: '说点什么再发' })
    const rel = String(body.learning || '')
    let doc = await readLearning(root, rel)
    const mark = doc.marks.find((item) => item.id === body.markId)
    if (!mark) return json(res, 404, { error: '找不到这条标记' })
    const paragraphs = (await readRawParagraphs(root, doc.meta.raw)) || []
    const related = await relatedContext(root, doc, mark, message)
    mark.messages.push({ role: 'user', at: new Date().toISOString(), content: message.slice(0, 4000) })
    if (mark.status === 'marked') mark.status = 'discussing'
    await writeLearning(root, doc)

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    const send = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    send('related', { items: related.map((item) => ({ key: item.key, title: item.title })) })
    try {
      const result = await callModel(ctx, {
        system: THREAD_SYSTEM,
        messages: [{
          role: 'user',
          content: threadUserPrompt({
            article: { title: doc.meta.title, url: doc.meta.source_url, paragraphs: textOnly(paragraphs) },
            mark,
            related,
            history: mark.messages.slice(0, -1),
            message,
          }),
        }],
        maxTokens: 1200,
        onText: (delta) => send('delta', { text: delta }),
      })
      doc = await readLearning(root, rel)
      const again = doc.marks.find((item) => item.id === body.markId)
      again.messages.push({
        role: 'assistant',
        at: new Date().toISOString(),
        content: String(result.text || '').slice(0, 4000),
        related: related.slice(0, 4).map((item) => item.key),
      })
      await writeLearning(root, doc)
      send('done', { text: result.text, mark: markView(again) })
    } catch (error) {
      send('error', { message: error?.message || String(error) })
    }
    res.end()
    return undefined
  }

  // ── 起草观点（一句话 + 主题推荐） ──
  if (path === '/learn/claim/draft' && method === 'POST') {
    const body = await readJson(req)
    const doc = await readLearning(root, String(body.learning || ''))
    const mark = doc.marks.find((item) => item.id === body.markId)
    if (!mark) return json(res, 404, { error: '找不到这条标记' })
    const text = String(body.text || mark.thought || mark.quote || '').slice(0, 500)
    const picked = await pickTopics(ctx, root, {
      article: { title: doc.meta.title },
      mark,
      text,
      space: doc.meta.space || 'builder',
    })
    const all = await listIdeas(root, { filter: 'all', limit: 100 })
    const wanted = new Set((picked.topics || []).map((item) => item.key))
    const ideas = all.items
      .filter((item) => item.id !== mark.idea)
      .map((item) => {
        const shared = (item.topics || []).filter((topic) => wanted.has(topic.key)).length
        return { ...item, score: shared * 2 + overlapScore(bigrams(text), bigrams(item.statement)) }
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((item) => ({ id: item.id, statement: item.statement, evidence: item.evidence, reason: (item.topics || []).some((topic) => wanted.has(topic.key)) ? '和推荐主题相同' : '和这句话接近' }))
    return json(res, 200, { ...picked, ideas })
  }

  // ── 确认观点 ──
  if (path === '/learn/claim' && method === 'POST') {
    const body = await readJson(req)
    const text = String(body.text || '').trim()
    if (!text) return json(res, 400, { error: '先把观点写成一句话' })
    if (text.length > 200) return json(res, 400, { error: '观点太长，压到 200 字以内' })
    const keys = (Array.isArray(body.topics) ? body.topics : []).map((item) => String(item?.key || item || '')).filter(Boolean).slice(0, 2)
    const date = formatDate(Date.now())
    const result = await mutateLearning(root, String(body.learning || ''), async (doc) => {
      const mark = doc.marks.find((item) => item.id === body.markId)
      if (!mark) throw bad('找不到这条标记', 404)
      const resolved = []
      const created = []
      for (const key of keys) {
        const page = await ensureConceptPage(root, key, doc.meta.space || 'builder', date, '')
        if (page.created) created.push(page.key)
        resolved.push(page.key)
      }
      for (const claim of mark.claims) if (!claim.superseded) claim.superseded = date
      const claim = {
        id: `C${mark.claims.filter((item) => item.superseded).length + 1}`,
        text,
        topics: resolved,
        confirmed: date,
      }
      mark.claims.push(claim)
      mark.status = 'concluded'
      for (const key of resolved) {
        await syncConceptBacklink(root, {
          conceptRel: `${key}.md`,
          learningRel: doc.meta.path,
          markId: mark.id,
          date,
          text,
        })
      }
      await appendLog(root, `## [${date}] learn:${doc.meta.space} | ${doc.meta.title} 收成观点「${text.slice(0, 30)}」→ ${resolved.map((key) => basename(key)).join('、') || '未挂主题'}`)
      return { mark: markView(mark), topics: resolved, created }
    })
    const ideaId = String(body.ideaId || '').trim()
    if (ideaId) {
      await assignMarkIdea(root, { learning: String(body.learning || ''), markId: String(body.markId || ''), ideaId })
      result.idea = { id: ideaId }
    } else if (body.newIdea || !result.mark?.idea) {
      const idea = await createIdea(root, {
        statement: text,
        topics: result.topics || [],
        markId: String(body.markId || ''),
        learning: String(body.learning || ''),
      })
      result.idea = { id: idea.id, statement: idea.statement }
    } else if (result.mark?.idea) {
      await updateIdea(root, { id: result.mark.idea })
    }
    return json(res, 200, result)
  }

  // ── 撤回观点 ──
  if (path === '/learn/claim' && method === 'DELETE') {
    const body = await readJson(req)
    const date = formatDate(Date.now())
    const result = await mutateLearning(root, String(body.learning || ''), async (doc) => {
      const mark = doc.marks.find((item) => item.id === body.markId)
      if (!mark) throw bad('找不到这条标记', 404)
      const current = mark.claims.find((claim) => !claim.superseded)
      if (!current) throw bad('这条还没有观点', 409)
      current.superseded = date
      mark.status = 'discussing'
      for (const key of current.topics || []) {
        if (key.startsWith('new:')) continue
        await syncConceptBacklink(root, {
          conceptRel: `${key}.md`,
          learningRel: doc.meta.path,
          markId: mark.id,
          remove: true,
        })
      }
      return { mark: markView(mark) }
    })
    return json(res, 200, result)
  }

  // ── 主题列表 / 主题下的观点 ──
  if (path === '/learn/topics' && method === 'GET') {
    return json(res, 200, { topics: await listTopics(root) })
  }
  if (path === '/learn/topic' && method === 'GET') {
    const key = query(url, 'key')
    if (!key) return json(res, 400, { error: '缺少 key' })
    return json(res, 200, await topicClaims(root, key))
  }

  // ── 改 space（只在还没摄入时允许） ──
  if (path === '/learn/space' && method === 'POST') {
    const body = await readJson(req)
    const space = String(body.space || '')
    if (!['work', 'builder', 'acg'].includes(space)) return json(res, 400, { error: 'space 只能是 work / builder / acg' })
    const rel = String(body.learning || '')
    const doc = await readLearning(root, rel)
    if (doc.meta.summary) return json(res, 409, { error: '这篇已经摄入过了，改 space 要人工处理 wiki 页面' })
    const job = findByPath(doc.meta.raw)
    if (job && ['queued', 'running', 'proposal'].includes(job.status)) return json(res, 409, { error: '这张任务正在整理，等它跑完再改' })
    if (doc.meta.space === space) return json(res, 200, { learning: rel, space, moved: null })
    const oldFull = resolveInVault(root, doc.meta.raw)
    const date = formatDate(Date.now())
    const nextRel = `00 raw/${space}/${date.slice(0, 4)}/${date.slice(5, 7)}/${basename(doc.meta.raw)}`
    const nextFull = resolveInVault(root, nextRel)
    const { mkdir, writeFile } = await import('node:fs/promises')
    const text = await readFile(oldFull, 'utf8')
    const { body: rawBody } = parseFrontmatter(text)
    const rewritten = `${buildFrontmatter({
      ...(parseFrontmatter(text).data || {}),
      space,
    })}${rawBody}`
    await mkdir(join(nextFull, '..'), { recursive: true })
    await writeFile(nextFull, rewritten, 'utf8')
    const { unlink } = await import('node:fs/promises')
    await unlink(oldFull).catch(() => {})
    await mutateLearning(root, rel, (d) => {
      d.meta.space = space
      d.meta.raw = nextRel
      return { ok: true }
    })
    await appendLog(root, `## [${date}] learn:${space} | 改归档 space：${doc.meta.title} ${doc.meta.raw} → ${nextRel}`)
    return json(res, 200, { learning: rel, space, moved: nextRel })
  }

  // ── 相关页面（讨论时给「依据」） ──
  if (path === '/learn/related' && method === 'GET') {
    const rel = query(url, 'learning')
    const markId = query(url, 'markId')
    const doc = await readLearning(root, rel)
    const mark = doc.marks.find((item) => item.id === markId)
    const items = await relatedContext(root, doc, mark, '')
    return json(res, 200, { items })
  }

  // ── 找标记属于哪个学习文件（深链用） ──
  if (path === '/learn/locate' && method === 'GET') {
    const markId = query(url, 'markId')
    if (!markId) return json(res, 400, { error: '缺少 markId' })
    const rel = await findLearningByMark(root, markId)
    return json(res, 200, { learning: rel })
  }

  return false
}
