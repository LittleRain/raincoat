import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 重试预算与失败记录收拾：同一篇的失败记录不能越点越多，原文没了的失败要能清掉。

const tempDir = await mkdtemp(join(os.tmpdir(), 'kb-retry-'))
const vault = join(tempDir, 'vault')
const inboxDoc = '00 Inbox/2026/12/10/live.md'
const stuckDoc = '00 Inbox/2026/12/10/stuck.md'
await mkdir(join(vault, '00 Inbox/2026/12/10'), { recursive: true })
await writeFile(join(vault, inboxDoc), '# live\n', 'utf8')
await writeFile(join(vault, stuckDoc), '# stuck\n', 'utf8')

process.env.DSH_HOME = tempDir
const dataDir = join(tempDir, 'raincoat-kb-desk')
await mkdir(dataDir, { recursive: true })

const now = Date.now()
const seed = [
  { id: 'applied', path: inboxDoc, status: 'applied', attempt: 1, createdAt: now - 4000 },
  { id: 'old1', path: inboxDoc, status: 'failed', attempt: 2, createdAt: now - 3000, error: 'boom' },
  { id: 'old2', path: inboxDoc, status: 'failed', attempt: 3, createdAt: now - 2000, error: 'boom' },
  { id: 'gone', path: '00 Inbox/2026/11/20/gone.md', status: 'failed', attempt: 1, createdAt: now - 1000, error: 'boom' },
  { id: 'stuck', path: stuckDoc, status: 'failed', attempt: 20, createdAt: now - 500, error: 'boom' },
]
await writeFile(join(dataDir, 'triage-jobs.json'), JSON.stringify(seed, null, 1), 'utf8')

const queue = await import('../lib/triage-queue.js')
await queue.ready()

test('同一篇的尝试次数按最大 attempt 算，不受失败记录条数影响', () => {
  assert.equal(queue.maxAttemptFor(inboxDoc), 3)
  assert.equal(queue.attemptsUsed(inboxDoc), 3)
})

test('清理历史失败：原文不在的整条删掉，还在的按篇只留最新一条', async () => {
  const removed = await queue.pruneFailures(vault)
  assert.equal(removed.missing, 1)
  assert.equal(removed.duplicate, 1)
  const failed = queue.listJobs().filter((job) => job.status === 'failed')
  assert.deepEqual(failed.map((job) => job.id).sort(), ['old2', 'stuck'])
})

test('手动重试沿用失败预算：换掉旧失败记录、attempt 继续往上加', async () => {
  const { created, skipped } = await queue.enqueueManual(null, vault, [{ path: inboxDoc, title: 'live' }])
  assert.equal(skipped.length, 0)
  assert.equal(created.length, 1)
  assert.equal(created[0].attempt, 4)
  const failed = queue.listJobs().filter((job) => job.status === 'failed')
  assert.deepEqual(failed.map((job) => job.id), ['stuck'], '这篇的旧失败记录应该被新任务换掉')
})

test('超过手动重试上限就停下，不再制造新记录', async () => {
  const { created, skipped } = await queue.enqueueManual(null, vault, [{ path: stuckDoc, title: 'stuck' }])
  assert.equal(created.length, 0)
  assert.equal(skipped.length, 1)
  assert.match(skipped[0].reason, /已失败 20 次/)
})
