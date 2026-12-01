import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';

test('host installs its listeners and writes a credential-free status without reading dsh credentials', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'quota-dsh-'));
  const old = process.env.HOME, originalFetch = globalThis.fetch;
  const handlers = {}, disposers = [];
  process.env.HOME = home;
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://www.minimaxi.com/v1/token_plan/remains');
      assert.equal(options.redirect,'error');
      assert.equal(options.headers.Authorization,'Bearer fake-key');
      return {ok:true,text:async()=>JSON.stringify({base_resp:{status_code:0},model_remains:[{model_name:'general',current_interval_remaining_percent:0,current_weekly_remaining_percent:72}]})};
    };
    const ctx = {
      agents:{list:()=>[],get:()=>undefined},sessionController:{},sessionProjections:{},
      get credentials() { throw new Error('dsh credentials must never be read'); },
      inject:(_names, fn)=>fn(ctx),on:(name,fn)=>{handlers[name]=fn},effect:(fn)=>disposers.push(fn())
    };
    apply(ctx, {}, {
      readCredential: async () => ({key:'fake-key',region:'cn',revision:'test'}),
      readAccount: () => ({region:'cn',revision:'test'})
    });
    await new Promise(resolve=>setImmediate(resolve));
    const state=fs.readFileSync(path.join(home,'Library/Application Support/Codex Quota Companion/minimax-state.json'),'utf8');
    assert.equal(JSON.parse(state).usage.allowed,false);
    assert.equal(JSON.parse(state).usage.secondary.usedPercent,28);
    assert.ok(!state.includes('fake-key'));
    assert.ok(handlers['agent/error'] && handlers['agent/status'] && handlers['session/event']);
  } finally {
    for (const dispose of disposers) dispose();
    globalThis.fetch = originalFetch;
    if(old===undefined)delete process.env.HOME; else process.env.HOME=old;
    fs.rmSync(home,{recursive:true,force:true});
  }
});
