import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'kb-desk-idea-home-'))

const ideas = await import('../lib/idea-store.js')
const store = await import('../lib/learning-store.js')

async function vault() {
  const root = await mkdtemp(join(tmpdir(), 'kb-desk-idea-vault-'))
  for (const dir of ['00 raw/builder/2026/12', '01 wiki/builder/concepts', '02 outputs/learning/2026/12', '02 outputs/learning/ideas']) {
    await mkdir(join(root, dir), { recursive: true })
  }
  return root
}

function doc({ title, rawRel, marks }) {
  return {
    meta: { title, space: 'builder', source_url: `https://example.com/${title}`, raw: rawRel, created: '2026-12-01', type: 'learning' },
    marks,
  }
}

function mark(id, { text, topic = '', claim = text, confirmed = '2026-12-01' }) {
  return {
    id, status: claim ? 'concluded' : 'marked', para: 0, range: null, created: '2026-12-01T10:00:00Z',
    quote: '原文引文', thought: text, idea: null,
    claims: claim ? [{ id: 'C1', text: claim, topics: topic ? [topic] : [], confirmed }] : [],
    messages: [],
  }
}

test('迁移：每条旧 claim 各成一个想法，mark 写回 idea', async () => {
  const root = await vault()
  const d1 = doc({ title: 'A', rawRel: '00 raw/builder/2026/12/a.md', marks: [mark('M-1', { text: '判断甲', topic: 'C-001' })] })
  d1.meta.path = '02 outputs/learning/2026/12/a.md'
  await store.writeLearning(root, d1)
  const d2 = doc({ title: 'B', rawRel: '00 raw/builder/2026/12/b.md', marks: [mark('M-2', { text: '判断乙', topic: 'C-001' })] })
  d2.meta.path = '02 outputs/learning/2026/12/b.md'
  await store.writeLearning(root, d2)

  const page = await ideas.listIdeas(root, { limit: 10 })
  assert.equal(page.total, 2)
  const reloaded = await store.readLearning(root, d1.meta.path)
  assert.ok(reloaded.marks[0].idea)
  const detail = await ideas.getIdea(root, reloaded.marks[0].idea)
  assert.equal(detail.evidence.length, 1)
  assert.equal(detail.idea.statement, '判断甲')
})

test('关系：冲突必须写冲突点；写入后可反向读到', async () => {
  const root = await vault()
  const d = doc({ title: 'A', rawRel: '00 raw/builder/2026/12/a.md', marks: [mark('M-1', { text: '甲' }), mark('M-2', { text: '乙' })] })
  d.meta.path = '02 outputs/learning/2026/12/a.md'
  await store.writeLearning(root, d)
  const page = await ideas.listIdeas(root, { limit: 10 })
  const [a, b] = page.items
  await assert.rejects(() => ideas.linkIdeas(root, { from: a.id, to: b.id, type: 'contradicts' }), /冲突必须/)
  await ideas.linkIdeas(root, { from: a.id, to: b.id, type: 'contradicts', note: '两条不能同时成立' })
  const target = await ideas.getIdea(root, b.id)
  assert.equal(target.links[0].type, 'contradicts')
  assert.equal(target.links[0].note, '两条不能同时成立')
  assert.equal(target.links[0].direction, 'in')
  await ideas.linkIdeas(root, { from: a.id, to: b.id, type: 'supports' })
  const again = await ideas.getIdea(root, b.id)
  assert.equal(again.links.length, 1)
  assert.equal(again.links[0].type, 'supports')
})

test('主题页：同主题想法、冲突与未连线候选', async () => {
  const root = await vault()
  const d = doc({ title: 'A', rawRel: '00 raw/builder/2026/12/a.md', marks: [
    mark('M-1', { text: '关系网络是护城河', topic: 'C-013' }),
    mark('M-2', { text: '模型能力是护城河', topic: 'C-013' }),
  ] })
  d.meta.path = '02 outputs/learning/2026/12/a.md'
  await store.writeLearning(root, d)
  const page = await ideas.listIdeas(root, { limit: 10 })
  await ideas.linkIdeas(root, { from: page.items[0].id, to: page.items[1].id, type: 'contradicts', note: '对留存来源判断相反' })
  const topic = await ideas.topicPage(root, 'C-013')
  assert.equal(topic.count, 2)
  assert.equal(topic.conflicts.length, 1)
  assert.equal(topic.conflicts[0].note, '对留存来源判断相反')
  const detail = await ideas.getIdea(root, page.items[0].id)
  assert.equal(detail.peers.length, 0)
})

test('修订版本：getIdea 能看到被取代的旧观点', async () => {
  const root = await vault()
  const d = doc({ title: 'A', rawRel: '00 raw/builder/2026/12/a.md', marks: [{
    id: 'M-1', status: 'concluded', para: 0, range: null, created: '2026-12-01T10:00:00Z', quote: '引文', thought: '想法', idea: null,
    claims: [
      { id: 'C1', text: '旧判断', topics: ['C-001'], confirmed: '2026-12-01', superseded: '2026-12-02' },
      { id: 'C2', text: '新判断', topics: ['C-001'], confirmed: '2026-12-02' },
    ],
    messages: [],
  }] })
  d.meta.path = '02 outputs/learning/2026/12/a.md'
  await store.writeLearning(root, d)
  const page = await ideas.listIdeas(root, { limit: 10 })
  const detail = await ideas.getIdea(root, page.items[0].id)
  assert.equal(detail.versions.length, 2)
  assert.equal(detail.versions[0].text, '旧判断')
  assert.equal(detail.versions[1].superseded, null)
})

test('合并：证据移走、来源归档、链接并入目标', async () => {
  const root = await vault()
  const d = doc({ title: 'A', rawRel: '00 raw/builder/2026/12/a.md', marks: [
    mark('M-1', { text: '甲', topic: 'C-001' }),
    mark('M-2', { text: '乙', topic: 'C-001' }),
  ] })
  d.meta.path = '02 outputs/learning/2026/12/a.md'
  await store.writeLearning(root, d)
  const page = await ideas.listIdeas(root, { limit: 10 })
  const [a, b] = page.items
  await ideas.mergeIdeas(root, { from: a.id, into: b.id })
  const target = await ideas.getIdea(root, b.id)
  assert.equal(target.evidence.length, 2)
  const all = await ideas.listIdeas(root, { limit: 10 })
  assert.equal(all.total, 1)
})

test('改判断会刷新文件；断开关系保留想法', async () => {
  const root = await vault()
  const d = doc({ title: 'A', rawRel: '00 raw/builder/2026/12/a.md', marks: [
    mark('M-1', { text: '甲' }),
    mark('M-2', { text: '乙' }),
  ] })
  d.meta.path = '02 outputs/learning/2026/12/a.md'
  await store.writeLearning(root, d)
  const page = await ideas.listIdeas(root, { limit: 10 })
  await ideas.linkIdeas(root, { from: page.items[0].id, to: page.items[1].id, type: 'supports' })
  await ideas.unlinkIdeas(root, { from: page.items[0].id, to: page.items[1].id })
  const target = await ideas.getIdea(root, page.items[1].id)
  assert.equal(target.links.length, 0)
  await ideas.updateIdea(root, { id: page.items[0].id, statement: '改过的一句判断' })
  const updated = await ideas.getIdea(root, page.items[0].id)
  assert.equal(updated.idea.statement, '改过的一句判断')
})
