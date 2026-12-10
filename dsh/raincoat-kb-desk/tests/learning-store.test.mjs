// 学习 tab 存储层：学习文件读写、标记定位、raw 段落一致性、concept 反链。
// 用临时 DSH_HOME + 临时 vault，不碰真实知识库。
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'kb-desk-learn-home-'))

const store = await import('../lib/learning-store.js')
const learn = await import('../lib/learn.js')
const vault = await import('../lib/vault.js')

async function tempVault() {
  const root = await mkdtemp(join(tmpdir(), 'kb-desk-learn-vault-'))
  for (const dir of ['00 Inbox', '00 raw/builder', '01 wiki/builder/concepts', '01 wiki/builder/summaries', '01 wiki/work/concepts', '01 wiki/acg/concepts', '02 outputs/learning']) {
    await mkdir(join(root, dir), { recursive: true })
  }
  await writeFile(join(root, '01 wiki/builder/concepts/CLI-Agent.md'), [
    '---',
    'title: CLI Agent',
    'type: concept-page',
    'space: builder',
    '---',
    '',
    '> 命令行形态的 agent 比聊天窗口更适合长任务。',
    '',
    '## State',
    '',
    '## 相关链接',
    '',
  ].join('\n'), 'utf8')
  return root
}

test('rawParagraphs：切段与还原一致', async () => {
  const root = await tempVault()
  const paragraphs = ['第一段说了一件事实。', '第二段给出一个判断。它还有第二句。', '第三段是结论。']
  const raw = await store.ensureRaw(root, {
    url: 'https://mp.weixin.qq.com/s/abc',
    title: '一篇测试文章',
    paragraphs,
    space: 'builder',
  })
  assert.ok(raw.raw.startsWith('00 raw/builder/'))
  const doc = await vault.readDoc(root, raw.raw)
  const back = learn.rawParagraphs(doc.body)
  assert.deepEqual(back, paragraphs)
})

test('ensureRaw：同一 URL 不重复建文件', async () => {
  const root = await tempVault()
  const first = await store.ensureRaw(root, { url: 'https://x.com/a/status/1', title: 'Same', paragraphs: ['正文内容足够长的一段。'], space: 'builder' })
  const second = await store.ensureRaw(root, { url: 'https://x.com/a/status/1', title: 'Same', paragraphs: ['正文内容足够长的一段。'], space: 'builder' })
  assert.equal(second.raw, first.raw)
  assert.equal(second.created, false)
})

test('学习文件：写出再读回，标记 / 观点 / 消息都在', async () => {
  const root = await tempVault()
  const paragraphs = ['第一段。', '第二段，值得记下来。']
  const raw = await store.ensureRaw(root, { url: 'https://example.com/post', title: '读一篇', paragraphs, space: 'builder' })
  const rel = store.learningRelPath({ slug: 'read-one', date: '2026-12-01' })
  const doc = {
    meta: { path: rel, title: '读一篇', space: 'builder', source_url: 'https://example.com/post', raw: raw.raw, created: '2026-12-01', tags: ['learn'] },
    marks: [{
      id: 'M-20261201-101010-abcd',
      status: 'concluded',
      para: 1,
      range: [3, 10],
      created: '2026-12-01T02:10:10.000Z',
      quote: '第二段，值得记下来。',
      thought: '这里的关键是「筛选」',
      claims: [{ id: 'C1', text: '信息过载的解药是筛选而不是更快', topics: ['01 wiki/builder/concepts/CLI-Agent'], confirmed: '2026-12-01' }],
      messages: [
        { role: 'user', at: '2026-12-01T02:11:00.000Z', content: '这个判断成立吗？' },
        { role: 'assistant', at: '2026-12-01T02:11:20.000Z', content: '只在有明确保留标准时成立。', related: ['01 wiki/builder/concepts/CLI-Agent'] },
      ],
    }],
  }
  await store.writeLearning(root, doc)
  const back = await store.readLearning(root, rel)
  assert.equal(back.marks.length, 1)
  const mark = back.marks[0]
  assert.equal(mark.status, 'concluded')
  assert.equal(mark.quote, '第二段，值得记下来。')
  assert.equal(mark.thought, '这里的关键是「筛选」')
  assert.deepEqual(mark.range, [3, 10])
  assert.equal(mark.claims.length, 1)
  assert.equal(mark.claims[0].text, '信息过载的解药是筛选而不是更快')
  assert.deepEqual(mark.claims[0].topics, ['01 wiki/builder/concepts/CLI-Agent'])
  assert.equal(mark.messages.length, 2)
  assert.equal(mark.messages[1].role, 'assistant')
  assert.deepEqual(mark.messages[1].related, ['01 wiki/builder/concepts/CLI-Agent'])
  // 文件里该有的手写结构也在
  const text = await readFile(join(root, rel), 'utf8')
  assert.match(text, /## M-20261201-101010-abcd/)
  assert.match(text, /\*\*我的想法\*\*：这里的关键是「筛选」/)
  assert.match(text, /> 第二段，值得记下来。/)
})

test('观点被新观点取代：旧的那条变成删除线且不算当前观点', async () => {
  const root = await tempVault()
  const rel = '02 outputs/learning/2026/12/x.md'
  await mkdir(join(root, '02 outputs/learning/2026/12'), { recursive: true })
  const text = [
    '---',
    'title: X',
    'type: learning',
    'space: builder',
    '---',
    '',
    '# X',
    '',
    '## M-1',
    '',
    '<!-- kbd-mark {"id":"M-1","status":"concluded","para":0,"range":[0,3],"created":"2026-12-01T00:00:00.000Z"} -->',
    '',
    '> 引文。',
    '',
    '### 观点',
    '',
    '<!-- kbd-claim {"id":"C2","topics":[],"confirmed":"2026-12-02"} -->',
    '新的判断。',
    '',
    '<!-- kbd-claim {"id":"C1","topics":[],"confirmed":"2026-12-01","superseded":"2026-12-02"} -->',
    '~~旧的判断。~~',
    '',
  ].join('\n')
  await writeFile(join(root, rel), text, 'utf8')
  const doc = await store.readLearning(root, rel)
  const mark = doc.marks[0]
  assert.equal(mark.claims.length, 2)
  const current = mark.claims.find((claim) => !claim.superseded)
  assert.equal(current.text, '新的判断。')
  assert.equal(mark.claims.find((claim) => claim.superseded).text, '旧的判断。')
})

test('relocateMark：引文还在就按引文选段，找不到就退回段落序号', async () => {
  const paragraphs = ['甲。', '乙这句话是关键。', '丙。']
  const exact = learn.relocateMark({ quote: '乙这句话', para: 2, range: [0, 3] }, paragraphs)
  assert.deepEqual(exact.para, 1)
  assert.deepEqual(exact.range, [0, 4])
  assert.equal(exact.rangeReliable, true)
  const lost = learn.relocateMark({ quote: '已经不存在的引文', para: 2, range: [0, 3] }, paragraphs)
  assert.equal(lost.para, 2)
  assert.equal(lost.range, null)
  assert.equal(lost.rangeReliable, false)
})

test('splitSentences：中文按句切，尾引号并进前一句', () => {
  const out = learn.splitSentences('他说“先做出来”。然后再判断行不行？最后写下来！')
  assert.deepEqual(out, ['他说“先做出来”。', '然后再判断行不行？', '最后写下来！'])
})

test('concept 反链：加一行、改一行、删一行，不动线上区', async () => {
  const root = await tempVault()
  const conceptRel = '01 wiki/builder/concepts/CLI-Agent.md'
  const add = await store.syncConceptBacklink(root, {
    conceptRel,
    learningRel: '02 outputs/learning/2026/12/x',
    markId: 'M-1',
    date: '2026-12-01',
    text: '筛选比提速更重要',
  })
  assert.equal(add.changed, true)
  let text = await readFile(join(root, conceptRel), 'utf8')
  assert.match(text, /\*\*我的观点\*\*：\n- \[\[02 outputs\/learning\/2026\/12\/x#M-1\]\] — 2026-12-01 筛选比提速更重要/)
  assert.match(text, /> 命令行形态的 agent 比聊天窗口更适合长任务。/)

  await store.syncConceptBacklink(root, { conceptRel, learningRel: '02 outputs/learning/2026/12/x', markId: 'M-1', date: '2026-12-03', text: '改过的判断' })
  text = await readFile(join(root, conceptRel), 'utf8')
  assert.equal(text.split('#M-1]]').length - 1, 1, '同一条标记只应有一行')
  assert.match(text, /2026-12-03 改过的判断/)

  await store.syncConceptBacklink(root, { conceptRel, learningRel: '02 outputs/learning/2026/12/x', markId: 'M-1', remove: true })
  text = await readFile(join(root, conceptRel), 'utf8')
  assert.doesNotMatch(text, /#M-1\]\]/)
})

test('索引与回看：recentArticles / listMarks / listTopics / topicClaims', async () => {
  const root = await tempVault()
  const raw = await store.ensureRaw(root, { url: 'https://example.com/a', title: 'A 文', paragraphs: ['第一段。', '第二段。'], space: 'builder' })
  const rel = store.learningRelPath({ slug: 'a', date: '2026-12-01' })
  const doc = {
    meta: { path: rel, title: 'A 文', space: 'builder', source_url: 'https://example.com/a', raw: raw.raw, created: '2026-12-01', summary: '01 wiki/builder/summaries/S-1-a.md' },
    marks: [
      { id: 'M-a', status: 'concluded', para: 0, range: null, created: '2026-12-01T01:00:00.000Z', quote: '第一段。', thought: '', claims: [{ id: 'C1', text: '判断一', topics: ['01 wiki/builder/concepts/CLI-Agent'], confirmed: '2026-12-01' }], messages: [] },
      { id: 'M-b', status: 'marked', para: 1, range: null, created: '2026-12-02T01:00:00.000Z', quote: '第二段。', thought: '', claims: [], messages: [] },
    ],
  }
  await store.writeLearning(root, doc)
  await store.refreshIndex(root, { force: true })

  const recent = await store.recentArticles(root, { limit: 5 })
  assert.equal(recent.total, 1)
  assert.equal(recent.items[0].title, 'A 文')
  assert.equal(recent.items[0].counts.concluded, 1)
  assert.equal(recent.items[0].counts.marked, 1)

  const open = await store.listMarks(root, { status: 'open' })
  assert.equal(open.total, 1)
  assert.equal(open.groups[0].marks[0].id, 'M-b')

  const topics = await store.listTopics(root)
  assert.equal(topics.length, 1)
  assert.equal(topics[0].key, '01 wiki/builder/concepts/CLI-Agent')
  assert.equal(topics[0].count, 1)

  const claims = await store.topicClaims(root, topics[0].key)
  assert.equal(claims.claims.length, 1)
  assert.equal(claims.claims[0].text, '判断一')

  const pending = await store.pendingIngestDocs(root)
  assert.equal(pending.length, 0, '已有 summary 的不再入队')
})

test('同标题的两篇文章不会挤进同一个学习文件', async () => {
  const root = await tempVault()
  const date = '2026-12-01'
  const first = await store.resolveLearningPath(root, { slug: '同名标题', date, url: 'https://a.example/1' })
  await mkdir(join(root, '02 outputs/learning/2026/12'), { recursive: true })
  await writeFile(join(root, first), '---\ntitle: 同名标题\nsource_url: https://a.example/1\n---\n', 'utf8')
  const same = await store.resolveLearningPath(root, { slug: '同名标题', date, url: 'https://a.example/1' })
  assert.equal(same, first)
  const second = await store.resolveLearningPath(root, { slug: '同名标题', date, url: 'https://a.example/2' })
  assert.notEqual(second, first)
  assert.ok(second.endsWith('同名标题-2.md'))
})

test('补扫只收「有 raw 没摘要」的，摘要已经在磁盘上就不收', async () => {
  const root = await tempVault()
  const raw = await store.ensureRaw(root, {
    url: 'https://mp.weixin.qq.com/s/pending',
    title: '待摄入的文章',
    paragraphs: ['这一段值得记。'],
    space: 'builder',
  })
  const rel = await store.resolveLearningPath(root, { slug: '待摄入的文章', date: '2026-12-01', url: 'https://mp.weixin.qq.com/s/pending' })
  const doc = { meta: { title: '待摄入的文章', type: 'learning', space: 'builder', source_url: 'https://mp.weixin.qq.com/s/pending', raw: raw.raw, created: '2026-12-01', tags: ['learn'], path: rel }, marks: [] }
  await store.writeLearning(root, doc)
  await store.mutateLearning(root, rel, (draft) => {
    draft.marks.push({ id: 'M-1', status: 'marked', para: 0, range: null, quote: '这一段值得记。', created: '2026-12-01T00:00:00.000Z' })
  })
  assert.equal((await store.pendingIngestDocs(root)).length, 1)
  // 摘要路径回写之后也不该再入队
  await store.mutateLearning(root, rel, (draft) => {
    draft.meta.summary = '01 wiki/builder/summaries/S-0001-待摄入的文章.md'
  })
  assert.equal((await store.pendingIngestDocs(root)).length, 0)
})
