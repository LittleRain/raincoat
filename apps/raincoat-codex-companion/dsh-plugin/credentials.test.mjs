import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAppCredential, readAppAccount, KEYCHAIN_SERVICE } from './credentials.mjs';
function setup(t, region='cn') {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'quota-keychain-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  fs.writeFileSync(path.join(home,'minimax-account.json'),JSON.stringify({region,enabled:true,revision:'v1'}));
  return home;
}
test('only the app-owned Keychain item is queried; secrets never enter command arguments',async t=>{
  const home=setup(t);
  const value=await readAppCredential(home,async (file,args,options)=>{
    assert.equal(file,'/usr/bin/security');
    assert.deepEqual(args,['find-generic-password','-s',KEYCHAIN_SERVICE,'-a','cn','-w']);
    assert.ok(options.timeout>0); assert.ok(options.maxBuffer<=16384);
    return {stdout:'app-owned-secret\n'};
  });
  assert.deepEqual(value,{key:'app-owned-secret',region:'cn',revision:'v1'});
  assert.ok(!fs.readFileSync(path.join(home,'minimax-account.json'),'utf8').includes(value.key));
});
test('international region selects a separate Keychain account',async t=>{
  const home=setup(t,'international');
  const value=await readAppCredential(home,async (_file,args)=>{assert.equal(args[4],'international');return {stdout:'international-key'}});
  assert.equal(value.region,'international');
});
test('missing Keychain access fails closed even when legacy env is configured',async t=>{
  const home=setup(t), old=process.env.MINIMAX_CN_API_KEY;
  process.env.MINIMAX_CN_API_KEY='must-not-use-this';
  try { await assert.rejects(readAppCredential(home,async()=>{throw Error('raw secret-sensitive diagnostic')}),e=>e.code==='MINIMAX_KEY_MISSING'&&!e.message.includes('sensitive')); }
  finally { if(old===undefined)delete process.env.MINIMAX_CN_API_KEY;else process.env.MINIMAX_CN_API_KEY=old; }
});
test('deleted account is disabled without querying any credentials',async t=>{
  const home=setup(t); fs.writeFileSync(path.join(home,'minimax-account.json'),JSON.stringify({region:'cn',revision:'v2',enabled:false}));
  await assert.rejects(readAppCredential(home,async()=>assert.fail('must not read Keychain')),e=>e.code==='MINIMAX_KEY_MISSING');
});
test('unknown region is rejected and account revision exposes in-flight changes',async t=>{
  const home=setup(t); const old=readAppAccount(home);
  fs.writeFileSync(path.join(home,'minimax-account.json'),JSON.stringify({region:'international',revision:'v2',enabled:true}));
  assert.notEqual(old.revision,readAppAccount(home).revision);
  fs.writeFileSync(path.join(home,'minimax-account.json'),JSON.stringify({region:'evil.example',revision:'v3',enabled:true}));
  await assert.rejects(readAppCredential(home),e=>e.code==='MINIMAX_ACCOUNT_INVALID');
});
