// 整理任务的异步队列：点「整理」只入队，模型在宿主里串行跑，界面轮询状态。
// 任务落盘到 ~/.dsh/raincoat-kb-desk/triage-jobs.json，重启后提案还在，不用重跑模型。
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { dataDir, readSettings } from './config.js'
import { applyTriage, proposeTriage } from './triage.js'
import { resolveInVault } from './vault.js'

const ACTIVE = new Set(['queued', 'running', 'proposal'])
// 这几类错误重试也没用，只会按 60 秒的节奏反复撞网关
const QUOTA_ERROR = /429|insufficient_quota|quota|配额/i
const jobs = new Map()
let loaded = false
let pumping = false
// 队列文件最后被谁写成什么样：两台宿主共用一个文件，靠 mtime 判断要不要整体接管
let lastDiskMtime = 0

const storePath = () => join(dataDir(), 'triage-jobs.json')

function mtimeOfStore() {
  try {
    return statSync(storePath()).mtimeMs
  } catch {
    return 0
  }
}

function summary(job) {
  return {
    id: job.id,
    path: job.path,
    title: job.title,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    appliedAt: job.appliedAt,
    error: job.error || null,
    origin: job.origin || 'inbox',
    attempt: Number(job.attempt) || 1,
    decision: job.proposal?.decision || null,
    space: job.proposal?.space || null,
    changes: job.changes?.length || 0,
  }
}

/** 路由/巡检在同步读 jobs 之前先 await 这个，否则新进程里 store 还没加载、列表永远是空。 */
export async function ready() {
  await ensureLoaded()
}

export function listJobs() {
  return [...jobs.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(summary)
}

export function getJob(id) {
  const job = jobs.get(id)
  return job ? { ...summary(job), proposal: job.proposal || null, result: job.result || null, warnings: job.warnings || [] } : null
}

export function findByPath(path, { activeOnly = false } = {}) {
  for (const job of jobs.values()) {
    if (job.path !== path) continue
    if (activeOnly && !ACTIVE.has(job.status)) continue
    return job
  }
  return null
}

async function persist() {
  try {
    await mkdir(dataDir(), { recursive: true })
    await writeFile(storePath(), JSON.stringify([...jobs.values()].slice(-200), null, 1), 'utf8')
    lastDiskMtime = mtimeOfStore()
  } catch {
    // 落盘失败不影响内存里的队列
  }
}

async function ensureLoaded() {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(await readFile(storePath(), 'utf8'))
    for (const job of raw) {
      // 上次退出时还在跑的，标成 interrupted，允许重新入队
      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'failed'
        job.error = '宿主重启，任务已中断'
      }
      jobs.set(job.id, job)
    }
  } catch {
    // 没有历史记录就是空的
  }
  lastDiskMtime = mtimeOfStore()
}

/** 入队：同一路径已有活跃任务时直接复用，不重复烧模型。 */
export async function enqueue(ctx, root, entries) {
  return (await enqueueInternal(ctx, root, entries, {})).created
}

/**
 * 面板上的「整理 / 重试 / 全部整理」走这里。和自动巡检用同一份失败预算，
 * 并且先把这篇以前的失败记录并成一条，避免手点一次就多一条失败任务。
 * 返回 { created, skipped }：跳过的要在界面上说明原因，不能安静地不动。
 */
export async function enqueueManual(ctx, root, entries) {
  return enqueueInternal(ctx, root, entries, { manual: true })
}

async function enqueueInternal(ctx, root, entries, { manual = false } = {}) {
  await ensureLoaded()
  const settings = readSettings()
  // 手动重试给自动预算的 4 倍：人明确点了就多给几次，但不能无限点下去。
  const cap = Math.max(1, Number(settings.maxAttemptsPerDoc) || 5) * 4
  const created = []
  const skipped = []
  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : entry?.path
    const title = typeof entry === 'string' ? null : entry?.title
    const origin = typeof entry === 'string' ? 'inbox' : (entry?.origin === 'raw' ? 'raw' : 'inbox')
    if (!path) continue
    const existing = findByPath(path, { activeOnly: true })
    if (existing) {
      created.push(summary(existing))
      continue
    }
    const tried = maxAttemptFor(path)
    if (manual && tried >= cap) {
      skipped.push({ path, attempts: tried, reason: `已失败 ${tried} 次，先停下等人看` })
      continue
    }
    if (manual) dropFailedFor(path)
    const job = {
      id: randomUUID(),
      path,
      title: title || path,
      origin,
      status: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      appliedAt: null,
      proposal: null,
      result: null,
      warnings: [],
      error: null,
      // 第几次尝试：失败记录可以被合并，次数不能丢，否则预算会被重置。
      attempt: tried + 1,
    }
    jobs.set(job.id, job)
    created.push(summary(job))
  }
  await persist()
  if (created.length) queueMicrotask(() => pump(ctx, root))
  return { created, skipped }
}

/** 这一篇历史上最多试过几次。旧记录没有 attempt 字段时按 1 算。 */
export function maxAttemptFor(path) {
  let max = 0
  for (const job of jobs.values()) {
    if (job.path !== path) continue
    max = Math.max(max, Number(job.attempt) || 1)
  }
  return max
}

/** 巡检用的「已经用掉多少预算」：失败记录被合并后仍按真实尝试次数算。 */
export function attemptsUsed(path) {
  return Math.max(attemptsFor(path), maxAttemptFor(path))
}

/** 重试一篇时把它的旧失败记录整条换掉：新任务就是这篇的最新状态，旧的只会让列表越点越长。 */
function dropFailedFor(path) {
  for (const job of [...jobs.values()]) {
    if (job.path !== path || job.status !== 'failed') continue
    jobs.delete(job.id)
  }
}

/**
 * 清理历史失败记录：原文已经不在 Inbox 的整条删掉；
 * 还在的按篇只留最新一条，剩下的失败不再出现在列表里。
 */
export async function pruneFailures(root) {
  await ensureLoaded()
  const removed = { missing: 0, duplicate: 0 }
  const newest = new Map()
  for (const job of [...jobs.values()]) {
    if (job.status !== 'failed') continue
    let exists = true
    try {
      exists = existsSync(resolveInVault(root, job.path))
    } catch {
      exists = false
    }
    if (!exists) {
      jobs.delete(job.id)
      removed.missing += 1
      continue
    }
    const kept = newest.get(job.path)
    if (!kept) {
      newest.set(job.path, job)
      continue
    }
    if ((job.createdAt || 0) > (kept.createdAt || 0)) {
      jobs.delete(kept.id)
      removed.duplicate += 1
      newest.set(job.path, job)
    } else {
      jobs.delete(job.id)
      removed.duplicate += 1
    }
  }
  if (removed.missing || removed.duplicate) await persist()
  return removed
}

async function pump(ctx, root) {
  if (pumping) return
  pumping = true
  try {
    for (;;) {
      const next = [...jobs.values()]
        .filter((job) => job.status === 'queued')
        .sort((a, b) => a.createdAt - b.createdAt)[0]
      if (!next) break
      next.status = 'running'
      next.startedAt = Date.now()
      await persist()
      try {
        const payload = await proposeTriage(ctx, root, next.path, { origin: next.origin || 'inbox' })
        next.proposal = payload.proposal
        next.title = payload.inbox?.title || next.title
        next.status = 'proposal'
      } catch (error) {
        next.status = 'failed'
        next.error = error?.message || String(error)
      } finally {
        next.finishedAt = Date.now()
        await persist()
      }
    }
  } finally {
    pumping = false
  }
}

/** 确认写入：只有 proposal 状态的能写。 */
export async function apply(id, ctx, root) {
  const job = jobs.get(id)
  if (!job) throw Object.assign(new Error('找不到这个整理任务'), { status: 404 })
  if (job.status === 'applied') return { already: true, ...job.result }
  if (job.status !== 'proposal' || !job.proposal) {
    throw Object.assign(new Error('提案还没准备好，稍等一下'), { status: 409 })
  }
  const proposal = {
    ...job.proposal,
    inboxPath: job.path,
    origin: job.origin || 'inbox',
    rawPath: job.rawPath || job.proposal?.rawPath || null,
  }
  const result = await applyTriage(ctx, root, proposal)
  job.status = 'applied'
  job.appliedAt = Date.now()
  job.result = { changes: result.changes, warnings: result.warnings, summaryPath: result.summaryPath, rawPath: result.rawPath || null }
  job.warnings = result.warnings
  job.changes = result.changes
  await persist()
  return { ...result, id: job.id }
}

/** 丢弃一条坏掉的提案，重新入队时会给新 id。 */
export async function dismiss(id) {
  const job = jobs.get(id)
  if (!job) return false
  jobs.delete(id)
  await persist()
  return true
}

export function activeCount() {
  return [...jobs.values()].filter((job) => ACTIVE.has(job.status)).length
}

export function hasRunning() {
  return [...jobs.values()].some((job) => job.status === 'running')
}

/** 同一篇已经失败过几次：给重试加预算，别用 60 秒一次的节奏无限重撞。 */
export function attemptsFor(path) {
  let count = 0
  for (const job of jobs.values()) {
    if (job.path === path && job.status === 'failed') count += 1
  }
  return count
}

/** 配额/429 之后的冷却剩余毫秒数；冷却中不再入队。 */
export function quotaCooldownLeft(settings = {}) {
  const minutes = Number(settings.quotaCooldownMinutes)
  if (!Number.isFinite(minutes) || minutes <= 0) return 0
  const since = Date.now() - minutes * 60_000
  let latest = 0
  for (const job of jobs.values()) {
    if (job.status !== 'failed' || !QUOTA_ERROR.test(job.error || '')) continue
    if ((job.createdAt || 0) < since) continue
    latest = Math.max(latest, job.finishedAt || job.createdAt || 0)
  }
  return latest ? Math.max(0, latest + minutes * 60_000 - Date.now()) : 0
}

/**
 * 提案卡住会连带冻住「提交」这一步：原文已经没了立刻判废；
 * afterApply 为真时，反复落盘失败且超过 TTL 的也判废，让人/下一轮重新来。
 */
export async function expireStaleProposals(ctx, root, settings = {}, { afterApply = false } = {}) {
  await ensureLoaded()
  const minutes = Number(settings.proposalTtlMinutes)
  const ttl = (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60_000
  const now = Date.now()
  const expired = []
  for (const job of jobs.values()) {
    if (job.status !== 'proposal') continue
    let target = null
    try {
      target = resolveInVault(root, job.path)
    } catch {
      target = null
    }
    let reason = null
    if (!target || !existsSync(target)) {
      reason = job.origin === 'raw'
        ? '学习 tab 的原文已不存在，提案作废'
        : 'Inbox 原文已不存在（可能已被人工处理），提案作废'
    } else if (afterApply && (job.finishedAt || job.createdAt || 0) + ttl < now) {
      reason = `提案超过 ${Math.round(ttl / 60000)} 分钟没能落盘，已作废，稍后重新整理`
    }
    if (!reason) continue
    job.status = 'failed'
    job.error = reason
    job.finishedAt = now
    expired.push({ id: job.id, path: job.path, error: reason })
  }
  if (expired.length) await persist()
  return expired
}

/** 两台宿主共用同一份队列文件：磁盘被别人改过就整体接管，避免各跑一份内存。 */
export async function syncFromDisk() {
  await ensureLoaded()
  if (hasRunning()) return false
  const mtime = mtimeOfStore()
  if (!mtime || mtime <= lastDiskMtime) return false
  try {
    const raw = JSON.parse(await readFile(storePath(), 'utf8'))
    const next = new Map()
    for (const job of raw) {
      // 别的宿主上次退出时还在跑的，标成中断，允许重新入队
      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'failed'
        job.error = '宿主重启，任务已中断'
      }
      next.set(job.id, job)
    }
    jobs.clear()
    for (const [id, job] of next) jobs.set(id, job)
    lastDiskMtime = mtime
    return true
  } catch {
    return false
  }
}
