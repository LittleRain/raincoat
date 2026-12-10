// 学习 tab 的自动摄入：origin=raw 时只补摘要与概念，不重写原文、不删文件。
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'kb-desk-learn-ingest-home-'))

const { applyTriage } = await import('../lib/triage.js')
const { pendingIngestDocs, setLearningSummary, ensureRaw, writeLearning, refreshIndex, learningRelPath } = await import('../lib/learning-store.js')

async function tempVault() {
  const root = await mkdtemp(join(tmpdir(), 'kb-desk-learn-ingest-'))
  for (const dir of ['00 Inbox', '00 raw/builder', '01 wiki/builder/concepts', '01 wiki/builder/summaries', '02 outputs/learning']) {
    await mkdir(join(root, dir), { recursive: true })
  }
  await writeFile(join(root, '01 wiki/builder/concepts/CLI-Agent.md'), [
    '---',
    'title: CLI Agent',
    'type: concept-page',
    'space: builder',
    'created: 2026-11-01',
    'last_updated: 2026-11-01',
    'source_count: 0',
    'status: draft',
    'tags: []',
    '---',
    '',
    '> 命令行形态的 agent 比聊天窗口更适合长任务。',
    '',
    '## State',
    '',
    '（待补）',
    '',
    '---',
    '',
    '## Timeline',
    '',
    '## 相关链接',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(root, '01 wiki/index.md'), '# 知识库\n', 'utf8')
  await writeFile(join(root, '01 wiki/builder/_index.md'), '# Builder\n', 'utf8')
  await writeFile(join(root, '01 wiki/log.md'), '# 操作日志\n', 'utf8')
  return root
}

test('origin=raw：写摘要与概念增量，原文一字不动、文件不被删', async () => {
  const root = await tempVault()
  const paragraphs = ['第一段事实。', '第二段给出判断。']
  const raw = await ensureRaw(root, { url: 'https://mp.weixin.qq.com/s/keep', title: '不能被改写的原文', paragraphs, space: 'builder' })
  const before = await readFile(join(root, raw.raw), 'utf8')

  const result = await applyTriage(null, root, {
    origin: 'raw',
    rawPath: raw.raw,
    inboxPath: raw.raw,
    decision: 'raw',
    space: 'builder',
    title: '不能被改写的原文',
    slug: 'keep',
    summary: { tldr: '一句话摘要。', keyPoints: ['要点一', '要点二'], judgement: '判断一句。', openQuestions: [] },
    concepts: [{ action: 'update', path: '01 wiki/builder/concepts/CLI-Agent.md', section: 'State', heading: '长任务更适合 CLI', text: '原文说长任务在命令行里更顺。' }],
    tags: ['learn'],
  })

  const after = await readFile(join(root, raw.raw), 'utf8')
  assert.equal(after, before, 'raw 不可变')

  assert.ok(result.summaryPath?.startsWith('01 wiki/builder/summaries/S-'))
  const summary = await readFile(join(root, result.summaryPath), 'utf8')
  assert.match(summary, /一句话摘要/)
  assert.match(summary, new RegExp(`\\[Source: ${raw.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`), '摘要要指回这篇 raw')

  const concept = await readFile(join(root, '01 wiki/builder/concepts/CLI-Agent.md'), 'utf8')
  assert.match(concept, /长任务更适合 CLI/)
  assert.match(concept, /源文件|相关链接/)

  const log = await readFile(join(root, '01 wiki/log.md'), 'utf8')
  assert.match(log, /ingest:builder/)
})

test('origin=raw 的提案不会被判 drop（原文是用户亲手收的）', async () => {
  const root = await tempVault()
  const raw = await ensureRaw(root, { url: 'https://example.com/d', title: '有价值的原文', paragraphs: ['正文。'], space: 'builder' })
  await applyTriage(null, root, {
    origin: 'raw',
    rawPath: raw.raw,
    inboxPath: raw.raw,
    decision: 'drop',
    space: 'builder',
    title: '有价值的原文',
    slug: 'd',
    summary: { tldr: 't', keyPoints: [], judgement: 'j', openQuestions: [] },
    concepts: [],
  })
  // drop 只在 proposeTriage 里被改回 raw；这里直接给 drop 也必须保住原文
  const text = await readFile(join(root, raw.raw), 'utf8').catch(() => null)
  assert.ok(text !== null, 'origin=raw 的原文不能被删')
  const summaries = await readdir(join(root, '01 wiki/builder/summaries'))
  assert.equal(summaries.length, 1, '即使提案是 drop 也要补出摘要')
})

test('补扫与回写：有 raw 没 summary 才入队，摄入完回写 summary', async () => {
  const root = await tempVault()
  const raw = await ensureRaw(root, { url: 'https://example.com/e', title: 'E', paragraphs: ['正文。'], space: 'builder' })
  const rel = learningRelPath({ slug: 'e', date: '2026-12-01' })
  const doc = {
    meta: { path: rel, title: 'E', space: 'builder', source_url: 'https://example.com/e', raw: raw.raw, created: '2026-12-01', tags: ['learn'] },
    marks: [{ id: 'M-e', status: 'marked', para: 0, range: null, created: '2026-12-01T00:00:00.000Z', quote: '正文。', thought: '', claims: [], messages: [] }],
  }
  await writeLearning(root, doc)
  await refreshIndex(root, { force: true })

  const pending = await pendingIngestDocs(root)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].origin, 'raw')
  assert.equal(pending[0].path, raw.raw)

  await setLearningSummary(root, { rawRel: raw.raw, summaryRel: '01 wiki/builder/summaries/S-9-e.md' })
  const again = await pendingIngestDocs(root)
  assert.equal(again.length, 0)
  const back = await readFile(join(root, rel), 'utf8')
  assert.match(back, /summary: 01 wiki\/builder\/summaries\/S-9-e\.md/)
})
