import assert from 'node:assert/strict'
import test from 'node:test'
import { createOpenLoopStore } from '../src/open-loop-store.js'

test('manual mark is active until a newer user message', () => {
  const store = createOpenLoopStore()
  const session = { id: 's1', updatedAt: 1000, projectionValues: { openLoop: { turn: 2, lastAssistantAt: 900, lastAssistantSeq: 9 } } }
  store.manualOpen('s1', session)
  assert.equal(store.getManual('s1')?.manualOpenAt > 0, true)
  const loop = { baseline: { turn: 2, lastUserAt: 1000, lastAssistantAt: 900, lastAssistantSeq: 9 } }
  assert.equal(store.isSuppressed('s1', loop), false)
  store.cancelManual('s1')
  assert.equal(store.getManual('s1'), undefined)
})

test('close suppresses the same loop and a newer assistant message reopens it', () => {
  const store = createOpenLoopStore()
  const loop = { baseline: { turn: 2, lastUserAt: 1000, lastAssistantAt: 900, lastAssistantSeq: 9 }, rule: 'choice', evidence: 'x' }
  store.close('s1', loop)
  assert.equal(store.isSuppressed('s1', loop), true)
  assert.equal(store.isSuppressed('s1', { baseline: { ...loop.baseline, lastAssistantSeq: 10 } }), false)
  store.undo('s1')
  assert.equal(store.isSuppressed('s1', loop), false)
})

test('wrong hides and records feedback; undo removes the recent wrong record', () => {
  const store = createOpenLoopStore()
  const loop = { baseline: { turn: 2, lastUserAt: 1000, lastAssistantAt: 900, lastAssistantSeq: 9 }, rule: 'confirm', evidence: 'y' }
  store.wrong('s1', loop, 'polite')
  assert.equal(store.isSuppressed('s1', loop), true)
  assert.equal(store.getFeedback().at(-1).verdict, 'wrong')
  store.undo('s1')
  assert.equal(store.isSuppressed('s1', loop), false)
})

test('accurate records a positive without hiding', () => {
  const store = createOpenLoopStore()
  const loop = { baseline: { turn: 2, lastUserAt: 1000, lastAssistantAt: 900, lastAssistantSeq: 9 }, rule: 'choice', evidence: 'z' }
  store.accurate('s1', loop)
  assert.equal(store.isSuppressed('s1', loop), false)
  assert.equal(store.getFeedback().at(-1).verdict, 'accurate')
})

test('accuracy persists per turn and is not duplicated', () => {
  const store = createOpenLoopStore()
  const loop = { baseline: { turn: 3, lastUserAt: 1000, lastAssistantAt: 900, lastAssistantSeq: 9 }, rule: 'choice', evidence: 'x' }
  store.accurate('s1', loop)
  store.accurate('s1', loop)
  assert.equal(store.isAccurate('s1', 3), true)
  assert.equal(store.isAccurate('s1', 4), false)
  assert.equal(store.getFeedback().filter(record => record.verdict === 'accurate').length, 1)
})

test('wrong reason can be changed while the undo window is open', () => {
  const store = createOpenLoopStore()
  const loop = { baseline: { turn: 3, lastUserAt: 1000, lastAssistantAt: 900, lastAssistantSeq: 9 }, rule: 'offer', evidence: 'x' }
  store.wrong('s1', loop, 'other')
  store.updateWrongReason('s1', 'polite')
  assert.equal(store.getFeedback().at(-1).reason, 'polite')
  assert.equal(store.getLoops().s1.reason, 'polite')
})

test('manual cancel returns an entry that can be restored', () => {
  const store = createOpenLoopStore()
  const session = { id: 's1', updatedAt: 1000, projectionValues: { openLoop: { turn: 1, lastAssistantAt: 900, lastAssistantSeq: 3 } } }
  store.manualOpen('s1', session)
  const entry = store.cancelManual('s1')
  assert.equal(store.getManual('s1'), undefined)
  store.restoreManual('s1', entry)
  assert.ok(store.getManual('s1'))
})
