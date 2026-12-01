import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, parseQuota } from './core.mjs';
const fixture = (remaining = 0) => ({ base_resp: { status_code: 0 }, model_remains: [
  { model_name: 'video', current_interval_status: 3, current_weekly_status: 3 },
  { model_name: 'general', current_interval_remaining_percent: remaining, current_weekly_remaining_percent: 72,
    current_interval_total_count: 0, end_time: 1800000000000, weekly_end_time: 1800600000000 }
] });
function setup(saved) {
  let now = 1800000000000, quota = parseQuota(fixture());
  const a = { id: 's1', status: 'idle', session: { id: 's1', seq: 10, header: { cwd: '/project' } } };
  const sent = [], cancelled = [];
  const d = { list: () => [a], get: () => a, route: () => ({ provider: 'minimax-cn' }),
    now: () => now, persist() {}, fetchQuota: async () => quota,
    send: async (...args) => sent.push(args), cancel: async (...args) => cancelled.push(args) };
  return { e: new Engine(d, saved), a, d, sent, cancelled, advance: () => now += 61000, recover: () => quota = parseQuota(fixture(100)) };
}
test('real percentage payload picks general and never treats zero counts as available', () => {
  const q = parseQuota(fixture()); assert.equal(q.primary.usedPercent, 100); assert.equal(q.secondary.usedPercent, 28); assert.equal(q.allowed, false);
  assert.equal(parseQuota(fixture(1)).primary.usedPercent, 99);
});
test('unknown and failed credentials do not permit continuation', () => {
  assert.throws(() => parseQuota({base_resp: {status_code: 1004}}));
  const v = fixture(); delete v.model_remains[1].current_weekly_remaining_percent;
  assert.equal(parseQuota({...v, model_remains: [{...v.model_remains[1], current_interval_remaining_percent: 80}]}).allowed, null);
});
test('quota failure is discovered, waits, then resumes original agent exactly once', async () => {
  const {e,a,sent,advance,recover} = setup();
  e.error(a, new Error('Token Plan rate limit reached (2062)'));
  await e.poll(); assert.equal(sent.length, 0); assert.equal(e.state.jobs[0].status, 'waiting');
  recover(); advance(); await e.poll(); await e.poll(); assert.equal(sent.length, 1); assert.equal(sent[0][0], a);
  e.status(a, 'idle'); assert.equal(e.state.jobs[0].status, 'finished');
});
test('pause, notify-only, and an active agent block automatic execution', async () => {
  const {e,a,sent,advance,recover} = setup(); e.error(a,new Error('2062')); recover(); advance();
  await e.command({action:'monitor-off'}); await e.poll();
  await e.command({action:'monitor-on'}); await e.command({action:'auto-off'}); await e.poll(); assert.equal(sent.length,0);
  await e.command({action:'auto-on'}); a.status='running'; await e.poll(); assert.equal(sent.length,0);
});
test('a newer user message supersedes old recovery; own message does not', () => {
  const {e,a} = setup(); e.error(a,new Error('2062')); const j=e.state.jobs[0];
  e.event(a.session,{type:'user/message',data:{source:{rpcId:j.requestId}}}); assert.equal(j.status,'waiting');
  e.event(a.session,{type:'user/message',data:{source:{rpcId:'manual'}}}); assert.equal(j.status,'superseded');
});
test('model switches and non-quota errors are never blindly resumed', async () => {
  const {e,a,d,sent,advance,recover} = setup(); e.error(a,new Error('authentication failed')); assert.equal(e.state.jobs[0].status,'needs_attention');
  e.error(a,new Error('2062')); d.route=()=>({provider:'other'}); recover(); advance(); await e.poll(); assert.equal(sent.length,0); assert.equal(e.state.jobs[0].status,'superseded');
});
test('uncertain send is persisted before dispatch and never duplicated after restart', async () => {
  const {e,a,d,advance,recover} = setup(); e.error(a,new Error('2062')); advance(); recover();
  d.send=async()=>{assert.equal(e.state.jobs[0].delivery,'pending');throw Error('lost response')};
  await e.poll(); assert.equal(e.state.jobs[0].status,'needs_attention'); const next=new Engine(d,JSON.parse(JSON.stringify(e.state)));
  assert.equal(next.state.jobs[0].status,'needs_attention');
});
test('stop and cancel operate on original task and unknown quota disables resume', async () => {
  const {e,a,d,cancelled} = setup(); e.error(a,new Error('2062')); await e.command({action:'cancel',jobId:'dsh-s1'}); assert.equal(e.state.jobs[0].status,'cancelled');
  a.status='running'; await e.command({action:'stop',jobId:'dsh-s1'}); assert.equal(cancelled.length,1);
  d.fetchQuota=async()=>{throw Error('offline')}; await e.poll(); assert.equal(e.state.usage.allowed,null);
});

test('removing app credentials clears cached quota and blocks automatic continuation', async () => {
  const {e,a,d,advance,recover,sent} = setup(); e.error(a,new Error('2062')); recover(); advance();
  d.fetchQuota=async()=>{throw Object.assign(new Error('not configured'),{code:'MINIMAX_KEY_MISSING'})};
  await e.poll(); assert.equal(sent.length,0); assert.equal(e.state.usage.primary,null); assert.equal(e.state.usage.allowed,null);
  assert.ok(e.state.last_error.includes('任务接力'));
});
