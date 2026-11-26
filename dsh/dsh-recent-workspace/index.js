/**
 * Host half: registers the `openLoop` summary projection and (once) warms the
 * last 14 days of historical sessions into the projection cache.
 *
 * The client half is lib/client.js; this package is still a UI bundle, but the
 * sidebar needs one durable, per-session fact that is not in an existing
 * summary projection: the last assistant tail and the shape of the last turn.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createOpenLoopState,
  applyOpenLoopEvent,
  toOpenLoopView,
  openLoopStateSchema,
  openLoopViewSchema,
} from './src/open-loop-fold.js'

export const inject = ['sessionProjections']

const BACKFILL_DAYS = 7
const BACKFILL_MAX = 300
const BACKFILL_VERSION = 1

function markerPath() {
  return path.join(os.homedir(), '.dsh', 'storages', 'dsh-open-loop', `backfill-v${BACKFILL_VERSION}.json`)
}

function statusPath() {
  return path.join(os.homedir(), '.dsh', 'storages', 'dsh-open-loop', 'backfill-status.json')
}

async function writeStatus(value) {
  try {
    const file = statusPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ at: Date.now(), ...value }, null, 2))
  } catch {
    /* diagnostics must not affect the plugin */
  }
}

async function markerExists() {
  try {
    await fs.access(markerPath())
    return true
  } catch {
    return false
  }
}

async function writeMarker(counts) {
  const file = markerPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify({ version: BACKFILL_VERSION, at: Date.now(), ...counts }, null, 2))
}

async function runBackfill(ctx) {
  const logger = ctx.logger
  try {
    if (await markerExists()) {
      await writeStatus({ stage: 'already-done' })
      return
    }
    const query = ctx.get('sessionQuery')
    const cache = ctx.get('sessionProjectionCache')
    await writeStatus({ stage: 'start', query: query !== undefined, cache: cache !== undefined })
    if (query === undefined || cache === undefined) {
      logger?.warn?.('open-loop backfill skipped: sessionQuery/sessionProjectionCache unavailable')
      await writeStatus({ stage: 'skipped', query: query !== undefined, cache: cache !== undefined })
      return
    }
    const cutoff = Date.now() - BACKFILL_DAYS * 24 * 60 * 60 * 1000
    const records = await query.listSessions()
    const targets = records
      .filter(record => record.live !== true)
      .filter(record => record.header !== undefined && record.header.cwd !== undefined)
      .filter(record => record.header.origin !== 'subagent')
      .filter(record => typeof record.header.createdAt === 'number' && record.header.createdAt >= cutoff)
      .slice(0, BACKFILL_MAX)
    await writeStatus({ stage: 'targets', count: targets.length })
    let warmed = 0
    let failed = 0
    for (let index = 0; index < targets.length; index += 1) {
      const record = targets[index]
      try {
        const snapshot = await query.readSession(record.header.id)
        cache.coldSnapshot(snapshot.session, snapshot.inheritedEventCount, snapshot.events)
        warmed += 1
      } catch (error) {
        failed += 1
        logger?.warn?.(`open-loop backfill failed for ${record.header.id}: ${String(error)}`)
      }
      if (index % 5 === 4) await new Promise(resolve => setImmediate(resolve))
    }
    await writeMarker({ targets: targets.length, warmed, failed })
    await writeStatus({ stage: failed === 0 ? 'done' : 'partial', targets: targets.length, warmed, failed })
    if (failed === 0) {
      logger?.info?.(`open-loop backfill warmed ${warmed}/${targets.length} sessions`)
    } else {
      logger?.warn?.(`open-loop backfill finished with ${failed} unreadable session(s); warmed ${warmed}/${targets.length}`)
    }
  } catch (error) {
    logger?.warn?.(`open-loop backfill aborted: ${String(error)}`)
    await writeStatus({ stage: 'error', error: String(error) })
  }
}

export async function apply(ctx) {
  try {
    await ctx.sessionProjections.register({
      key: 'openLoop',
      stateSchema: openLoopStateSchema,
      init: createOpenLoopState,
      apply: applyOpenLoopEvent,
      wire: {
        viewSchema: openLoopViewSchema,
        view: toOpenLoopView,
        summary: true,
      },
      stateVersion: 1,
    })
  } catch (error) {
    ctx.logger?.warn?.(`open-loop projection registration failed: ${String(error)}`)
    return
  }
  ctx.inject(['sessionQuery', 'sessionProjectionCache'], scope => {
    void runBackfill(scope)
  })
}
