import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyOpenLoop, isSoftLoopVisible, scoreBlockingQuestion } from '../src/open-loop.js'

const session = (extra = {}) => ({
  id: 's1',
  blank: false,
  running: false,
  updatedAt: 1000,
  projectionValues: {},
  ...extra,
})
const status = (extra = {}) => ({ running: false, ...extra })
const openLoop = (extra = {}) => ({
  turn: 1,
  lastAssistantSeq: 5,
  lastRole: 'assistant',
  tail: '要我现在合并，还是你先看 diff？',
  interrupted: false,
  lastUserAt: 900,
  lastAssistantAt: 950,
  turnEnd: 'completed',
  turnEndError: null,
  wrote: true,
  todoOpen: 0,
  endedAt: 960,
  ...extra,
})

test('high-confidence blocking questions pass', () => {
  for (const text of [
    '要我现在合并，还是你先看 diff？',
    '你先看方向对不对。确认后我再细化。',
    '需要我继续吗？',
    'Which option do you prefer?',
    'Done. Should I merge this?',
  ]) {
    assert.equal(scoreBlockingQuestion(text).blocking, true, text)
  }
})

test('polite and completed endings do not pass', () => {
  for (const text of [
    '已完成。要不要我再优化？',
    '如果你需要的话，要不要我顺便把单测补了呢？',
    '如果你需要，我可以再补。',
    '重启后生效，刷新一次才能看到。',
    '收到，已处理。',
    'Done. Would you like me to also update docs?',
    '```js\nconst x = 1\n```',
  ]) {
    assert.equal(scoreBlockingQuestion(text).blocking, false, text)
  }
})

test('instructions that merely mention 确认 are not ask', () => {
  const text = '重启已启动（pid 82236）。桌面 app 正在退出并重新打开： - 如果弹出「有活跃任务，确认中断？」，点确认；脚本最多等 60 秒，不会强杀。 - 回来后从侧栏进「赏类工作台 → 组赏 → 策略」，列表里会多出「复盘口径」列，编辑页基础信息下方会多出「复盘口径」块。 - 快速验证：编辑任一策略，主指标选「曝光转化率」，目标填 ，保存后列表应显示「转化率 ≥ 3%」。 - 如果 60 秒后 app 没回来，看 ；若日志写着 ，说明停在确认框，点确认后再跑一次脚本即可。'
  const result = scoreBlockingQuestion(text)
  assert.equal(result.blocking, false)
  assert.equal(result.rule, 'conditional-instruction')
})

test('a question followed by option lines still counts', () => {
  const result = scoreBlockingQuestion('这两个方案你选哪个？A 保留现状，B 迁移。')
  assert.equal(result.blocking, true)
  assert.equal(result.rule, 'choice')
})

test('English imperative approval counts', () => {
  assert.equal(scoreBlockingQuestion('Please approve the plan before I continue.').blocking, true)
})

test('informational need-you notes and conditional wants are not asks', () => {
  assert.equal(scoreBlockingQuestion('需要你留意的只有一处：inbox 提交仓里那 42 个已导入文件的删除动作还没 commit/push。').blocking, false)
  assert.equal(scoreBlockingQuestion('如果你只想约束非底赏，告诉我一句我就改口径。').blocking, false)
})

test('status reports with optional follow-ups are not asks', () => {
  assert.equal(scoreBlockingQuestion('改动已完成。要我提交的话，告诉我即可。').blocking, false)
  assert.equal(scoreBlockingQuestion('已落地并验证。要在桌面生效，重启 app；你说一声我再动。').blocking, false)
})

test('running sessions are listed for the sidebar but not the dock', () => {
  const running = classifyOpenLoop({ session: session({ running: true }), status: status(), projections: {}, now: 1000 })
  assert.equal(running.kind, 'running')
  assert.equal(running.dock, false)
  assert.equal(running.rank, 2)
  assert.equal(classifyOpenLoop({ session: session({ blank: true }), status: status(), projections: {}, now: 1000 }), undefined)
})

test('a running session with no output for the grace period sorts higher', () => {
  const now = 1000 + 6 * 60 * 1000
  const loop = classifyOpenLoop({ session: session({ running: true, updatedAt: 1000 }), status: status(), projections: {}, now })
  assert.equal(loop.kind, 'running')
  assert.equal(loop.rank, 2)
})

test('live pending interaction wins', () => {
  const loop = classifyOpenLoop({
    session: session(),
    status: status({ pendingInteraction: { kind: 'question' } }),
    projections: {},
    now: 1000,
  })
  assert.equal(loop.kind, 'decision')
  assert.equal(loop.reason, 'live-question')
})

test('soft asks surface only after 2h and before 3d', () => {
  const now = 10 * 24 * 60 * 60 * 1000
  const soft = { soft: true, since: now - 60 * 1000 }
  assert.equal(isSoftLoopVisible(soft, now), false)
  assert.equal(isSoftLoopVisible({ ...soft, since: now - 3 * 60 * 60 * 1000 }, now), true)
  assert.equal(isSoftLoopVisible({ ...soft, since: now - 4 * 24 * 60 * 60 * 1000 }, now), false)
  assert.equal(isSoftLoopVisible({ soft: false, since: now }, now), true)
})

test('an open turn is ignored within the interruption grace period', () => {
  const closure = openLoop({ turnEnd: null, lastRole: 'assistant', tail: '' })
  const loop = classifyOpenLoop({
    session: session({ projectionValues: { openLoop: closure } }),
    status: status({ running: false }),
    projections: { openLoop: closure },
    now: 1000,
  })
  assert.equal(loop, undefined)
})

test('an old open turn and an aborted/error turn become interrupted', () => {
  const open = openLoop({ turnEnd: null, lastRole: 'assistant', lastAssistantAt: 1000 })
  const openLoopResult = classifyOpenLoop({
    session: session({ projectionValues: { openLoop: open } }),
    status: status({ running: false }),
    projections: { openLoop: open },
    now: 1000 + 6 * 60 * 1000,
  })
  assert.equal(openLoopResult.kind, 'interrupted')
  assert.equal(openLoopResult.reason, 'turn-open')

  for (const turnEnd of ['aborted', 'error']) {
    const closure = openLoop({ turnEnd, endedAt: 1000 })
    const loop = classifyOpenLoop({
      session: session({ projectionValues: { openLoop: closure } }),
      status: status({ running: false }),
      projections: { openLoop: closure },
      now: 1000 + 60 * 1000,
    })
    assert.equal(loop.kind, 'interrupted', turnEnd)
    assert.equal(loop.reason, 'turn-' + turnEnd)
  }
})

test('goal keeps priority over a completed soft ask', () => {
  const closure = openLoop()
  const loop = classifyOpenLoop({
    session: session({ projectionValues: { openLoop: closure } }),
    status: status(),
    projections: { openLoop: closure, goal: { goal: { phase: 'active' }, updatedAt: 800 } },
    now: 1000,
  })
  assert.equal(loop.kind, 'goal')
})

test('goal and failed turn are hard signals', () => {
  const goal = classifyOpenLoop({
    session: session(),
    status: status(),
    projections: { goal: { goal: { phase: 'active' }, updatedAt: 800 } },
    now: 1000,
  })
  assert.equal(goal.kind, 'goal')
  const failed = classifyOpenLoop({
    session: session(),
    status: status(),
    projections: { conversationContinuation: 7 },
    now: 1000,
  })
  assert.equal(failed.kind, 'interrupted')
})

test('completed soft question becomes a loop', () => {
  const loop = classifyOpenLoop({
    session: session({ projectionValues: { openLoop: openLoop() } }),
    status: status(),
    projections: { openLoop: openLoop() },
    now: 1000,
  })
  assert.equal(loop.kind, 'decision')
  assert.equal(loop.soft, true)
  assert.equal(loop.rule, 'choice')
})

test('unlanded label when no write and deferral text', () => {
  const closure = openLoop({ wrote: false, tail: '我没有提交，确认后我就按这个方案改。' })
  const loop = classifyOpenLoop({
    session: session({ projectionValues: { openLoop: closure } }),
    status: status(),
    projections: { openLoop: closure },
    now: 1000,
  })
  assert.equal(loop.kind, 'unlanded')
})

test('manual entry shows until a newer user message', () => {
  const manual = {
    manualOpenAt: 500,
    baseline: { turn: 1, lastUserAt: 1000, lastAssistantAt: 950, lastAssistantSeq: 5 },
  }
  assert.equal(classifyOpenLoop({ session: session(), status: status(), projections: {}, manual, now: 1000 }).kind, 'manual')
  assert.equal(classifyOpenLoop({ session: session({ updatedAt: 1001 }), status: status(), projections: {}, manual, now: 1000 }), undefined)
})
