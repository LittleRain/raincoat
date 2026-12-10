import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'kb-desk-lib-home-'))

const lib = await import('../lib/library-index.js')
const store = await import('../lib/learning-store.js')

async function tempVault() {
  const root = await mkdtemp(join(tmpdir(), 'kb-desk-lib-vault-'))
  for (const dir of ['00 raw/builder/2026/12', '01 wiki/builder/summaries', '02 outputs/learning/2026/12']) {
    await mkdir(join(root, dir), { recursive: true })
  }
  return root
}

async function raw(root, name, { title, ingested, space = 'builder' }) {
  const rel = `00 raw/${space}/2026/12/${name}.md`
  await writeFile(join(root, rel), [
    '---',
    `title: ${title}`,
    `space: ${space}`,
    'platform: wechat',
    `source_url: https://example.com/${name}`,
    `ingested_at: ${ingested}`,
    '---',
    '',
    `# ${title}`,
    '',
    '正文第一段。',
  ].join('\n'), 'utf8')
  return rel
}

test('listLibrary 按 ingested_at 倒序，带上学习状态', async () => {
  const root = await tempVault()
  await raw(root, 'old', { title: '旧文章', ingested: '2026-11-01T01:00:00Z' })
  const newer = await raw(root, 'new', { title: '新文章', ingested: '2026-12-01T01:22:13Z' })
  await writeFile(join(root, '01 wiki/builder/summaries/S-1-new.md'), [
    '---',
    'title: S-1', 'type: source-summary', `source: ${newer}`, '---', '', '# S-1', '',
  ].join('\n'), 'utf8')
  const doc = {
    meta: { title: '新文章', space: 'builder', source_url: 'https://example.com/new', raw: newer, created: '2026-12-01', type: 'learning' },
    marks: [{ id: 'M-1', status: 'concluded', para: 0, range: null, created: '2026-12-01T10:00:00Z', quote: '正文', thought: '', claims: [{ id: 'C1', text: '一句判断', topics: [], confirmed: '2026-12-01' }], messages: [] }],
  }
  doc.meta.path = '02 outputs/learning/2026/12/new.md'
  await store.writeLearning(root, doc)

  const page = await lib.listLibrary(root, { limit: 10 })
  assert.equal(page.total, 2)
  assert.equal(page.items[0].raw, newer)
  assert.equal(page.items[0].state, 'idea')
  assert.equal(page.items[0].counts.marks, 1)
  assert.equal(page.items[0].summary, '01 wiki/builder/summaries/S-1-new.md')
  assert.equal(page.items[1].state, 'new')

  const reading = await lib.listLibrary(root, { status: 'idea' })
  assert.equal(reading.total, 1)
  const meta = await lib.getLibraryMeta(root, newer)
  assert.equal(meta.title, '新文章')
})

test('listLibrary 的筛选与上下篇', async () => {
  const root = await tempVault()
  await raw(root, 'a', { title: 'A', ingested: '2026-12-01T01:00:00Z' })
  await raw(root, 'b', { title: 'Beta', ingested: '2026-12-02T01:00:00Z' })
  const page = await lib.listLibrary(root, { limit: 10, q: 'Beta' })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].title, 'Beta')
  const nb = await lib.libraryNeighbors(root, { raw: '00 raw/builder/2026/12/a.md' })
  assert.equal(nb.prev.raw, '00 raw/builder/2026/12/b.md')
  assert.equal(nb.next, null)
})
