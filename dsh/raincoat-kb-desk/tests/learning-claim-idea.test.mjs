import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'kb-desk-claim-home-'))

const { handleLearning } = await import('../lib/learning-api.js')
const store = await import('../lib/learning-store.js')
const ideas = await import('../lib/idea-store.js')

async function tempVault() {
  const root = await mkdtemp(join(tmpdir(), 'kb-desk-claim-vault-'))
  for (const dir of ['00 raw/builder/2026/12', '01 wiki/builder/concepts', '01 wiki', '02 outputs/learning/2026/12']) {
    await mkdir(join(root, dir), { recursive: true })
  }
  return root
}

function res() {
  return {
    headersSent: false,
    status: null,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = body || '' },
  }
}

async function claim(root, body) {
  const response = res()
  await handleLearning(null, {
    req: {}, res: response, url: '/learn/claim', path: '/learn/claim', method: 'POST', root,
    json: (target, status, payload) => { target.writeHead(status); target.end(JSON.stringify(payload)) },
    readJson: async () => body, query: () => null,
  })
  return { status: response.status, payload: response.body ? JSON.parse(response.body) : null }
}

test('确认观点：新想法落盘并写回 mark.idea；第二次归入同一想法', async () => {
  const root = await tempVault()
  const doc = {
    meta: { title: 'A', space: 'builder', source_url: 'https://example.com/a', raw: '00 raw/builder/2026/12/a.md', created: '2026-12-02', type: 'learning' },
    marks: [
      { id: 'M-1', status: 'marked', para: 0, range: null, created: '2026-12-02T10:00:00Z', quote: '引文一', thought: '想法一', claims: [], messages: [] },
      { id: 'M-2', status: 'marked', para: 1, range: null, created: '2026-12-02T10:01:00Z', quote: '引文二', thought: '想法二', claims: [], messages: [] },
    ],
  }
  doc.meta.path = '02 outputs/learning/2026/12/a.md'
  await store.writeLearning(root, doc)

  const first = await claim(root, { learning: doc.meta.path, markId: 'M-1', text: '第一句判断', topics: [] })
  assert.equal(first.status, 200)
  assert.ok(first.payload.idea?.id)
  const d1 = await store.readLearning(root, doc.meta.path)
  assert.equal(d1.marks[0].idea, first.payload.idea.id)
  const list1 = await ideas.listIdeas(root, { limit: 10 })
  assert.equal(list1.total, 1)

  const second = await claim(root, { learning: doc.meta.path, markId: 'M-2', text: '第二句判断', topics: [], ideaId: first.payload.idea.id })
  assert.equal(second.status, 200)
  const detail = await ideas.getIdea(root, first.payload.idea.id)
  assert.equal(detail.evidence.length, 2)
  const d2 = await store.readLearning(root, doc.meta.path)
  assert.equal(d2.marks[1].idea, first.payload.idea.id)
})
