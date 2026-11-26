import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createOpenLoopState,
  applyOpenLoopEvent,
  toOpenLoopView,
  openLoopStateSchema,
  openLoopViewSchema,
} from '../src/open-loop-fold.js'

const ev = (seq, type, data, time = 1000 + seq) => ({ seq, type, time, data })

test('ignores inherited prefix', () => {
  const state = createOpenLoopState({}, 5)
  const next = applyOpenLoopEvent(state, ev(4, 'turn/start', { turn: 9 }))
  assert.equal(next, state)
})

test('folds a completed question turn', () => {
  let state = createOpenLoopState({}, 0)
  state = applyOpenLoopEvent(state, ev(0, 'turn/start', { turn: 1 }))
  state = applyOpenLoopEvent(state, ev(1, 'user/message', { source: { kind: 'user' }, content: [] }))
  state = applyOpenLoopEvent(state, ev(2, 'assistant/message', {
    interrupted: false,
    message: { content: [{ type: 'text', text: '要我现在合并吗？\n\n还是你先看 diff？' }] },
  }))
  state = applyOpenLoopEvent(state, ev(3, 'tool/call', { name: 'edit' }))
  state = applyOpenLoopEvent(state, ev(4, 'turn/end', { reason: { kind: 'completed' } }))
  const view = toOpenLoopView(state)
  assert.equal(view.turn, 1)
  assert.equal(view.lastRole, 'assistant')
  assert.equal(view.turnEnd, 'completed')
  assert.equal(view.wrote, true)
  assert.match(view.tail, /还是你先看 diff/)
  openLoopStateSchema.parse(state)
  openLoopViewSchema.parse(view)
})

test('strips code and caps the tail', () => {
  let state = createOpenLoopState({}, 0)
  const text = '```js\nconst x = 1\n```\n' + '结论 '.repeat(200) + '要不要我现在改？'
  state = applyOpenLoopEvent(state, ev(1, 'assistant/message', {
    message: { content: [{ type: 'text', text }] },
  }))
  assert.equal(state.tail.includes('```'), false)
  assert.ok(state.tail.length <= 240)
  assert.match(state.tail, /要不要我现在改/)
})

test('a new user message clears the tail and resets role', () => {
  let state = createOpenLoopState({}, 0)
  state = applyOpenLoopEvent(state, ev(1, 'assistant/message', {
    message: { content: [{ type: 'text', text: '要不要我继续？' }] },
  }))
  state = applyOpenLoopEvent(state, ev(2, 'user/message', { source: { kind: 'user' }, content: [] }))
  assert.equal(state.tail, '')
  assert.equal(state.lastRole, 'user')
})

test('todos count open items', () => {
  let state = createOpenLoopState({}, 0)
  state = applyOpenLoopEvent(state, ev(1, 'todo/write', { todos: [
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'in_progress' },
  ] }))
  assert.equal(state.todoOpen, 1)
})
