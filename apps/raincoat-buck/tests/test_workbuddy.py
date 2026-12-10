import asyncio
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from raincoat_buck import shared
from raincoat_buck import workbuddy
from raincoat_buck import bridge

class EventTests(unittest.TestCase):
    def setUp(self):self.state={'status':'submitted','model':'test','tool_calls':[],'message_usage':[]}
    def test_desktop_generated_catalog_is_used_for_model_validation(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path, 'home', return_value=Path(tmp)):
            cache = Path(tmp) / '.workbuddy/cache'
            cache.mkdir(parents=True)
            catalog = cache / 'acc-product-config-v3-12345-00000000-0000-4000-8000-000000000000.json'
            catalog.write_text(json.dumps({'endpoint': 'https://www.workbuddy.cn', 'models': [{'id': 'hy4flash'}]}))
            self.assertEqual(workbuddy.model_catalog()[0]['id'], 'hy4flash')
            self.assertEqual(workbuddy.validate_model('hy4flash'), catalog)

    def test_model_catalog_reports_overrides_and_exact_ids(self):
        product = {'endpoint': 'https://www.workbuddy.cn', 'models': [
            {'id': 'hy4flash', 'name': 'Hy4 flash'}, {'id': 'deepseek-v4.1-flash'}]}
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path, 'home', return_value=Path(tmp)):
            cache = Path(tmp) / '.workbuddy/cache'
            cache.mkdir(parents=True)
            catalog = cache / 'acc-product-config-v3.json'
            catalog.write_text(json.dumps(product))
            (cache.parent / 'models.json').write_text(json.dumps([{'id': 'deepseek-v4.1-flash'}]))
            models = workbuddy.model_catalog()
        self.assertTrue(models[0]['available'])
        self.assertFalse(models[1]['available'])
        with patch.object(workbuddy, '_catalog', return_value=(catalog, models)):
            workbuddy.validate_model('hy4flash')
            with self.assertRaisesRegex(ValueError, 'hy4flash'):
                workbuddy.validate_model('hy4-flash')
            with self.assertRaisesRegex(ValueError, 'overridden'):
                workbuddy.validate_model('deepseek-v4.1-flash')

    def test_installed_node_path_survives_minimal_desktop_path(self):
        with patch.dict(os.environ,{'PATH':'','LOCAL_AGENT_NODE':''}),patch.object(Path,'exists',return_value=True),patch.object(Path,'is_file',return_value=True),patch.object(shared,'read_json',return_value={'node':'/stable/node'}):
            self.assertEqual(workbuddy.node_binary(),'/stable/node')
    def test_allowed_tools_cannot_inject_cli_options(self):
        with self.assertRaisesRegex(ValueError,'explicit tool names'):
            bridge.submit_task('workbuddy','test',allowed_tools=['--dangerously-skip-permissions'])
    def test_intermediate_assistant_is_not_completion(self):
        workbuddy.consume_event(self.state,{'type':'assistant','message':{'content':[{'type':'text','text':'working'}]}})
        self.assertEqual(self.state['status'],'submitted')
        workbuddy.consume_event(self.state,{'type':'result','subtype':'success','result':'done','usage':{'output_tokens':3}})
        self.assertEqual(self.state['status'],'succeeded');self.assertEqual(self.state['run_usage']['output_tokens'],3)
    def test_permission_denial_cannot_be_success(self):
        workbuddy.consume_event(self.state,{'type':'result','subtype':'success','permission_denials':[{'tool':'Bash'}]})
        self.assertEqual(self.state['status'],'failed')
        self.assertEqual(self.state['error_kind'], 'permission_denied')
    def test_non_workbuddy_authentication_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError,'authenticate'):
            workbuddy.consume_event(self.state,{'type':'system','subtype':'init','apiKeySource':'api.deepseek.com'})
    def test_exit_without_final_result_is_not_success(self):
        with self.assertRaisesRegex(RuntimeError,'without a final result'):
            workbuddy.consume_event(self.state,{'type':'bridge_exit','code':0})

@unittest.skipUnless(shutil.which('node'), 'Requires a local Node executable')
class ContractTests(unittest.TestCase):
    def test_helper_exports_are_checked_and_cached_until_mtime_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / 'app.asar'
            archive.touch()
            helper = root / 'helper with spaces.mjs'
            m = 'export class m { static current() { throw new Error("credential read"); } }'
            s = 'export const S = {};'
            with patch.object(workbuddy, 'app_files', return_value=(root, archive, root / 'Electron')), \
                 patch.object(workbuddy.dependencies, 'helper_path', return_value=str(helper)), \
                 patch.object(workbuddy, 'node_binary', return_value=shutil.which('node')), \
                 patch.object(subprocess, 'run', wraps=subprocess.run) as run:
                for index, exports in enumerate((m, s, m + s)):
                    helper.write_text(exports, encoding='utf-8')
                    timestamp_ns = (1_700_000_000 + index) * 1_000_000_000
                    os.utime(helper, ns=(timestamp_ns, timestamp_ns))
                    expected = {'ok': False, 'missing': ['credential_helper_exports']} if index < 2 else {
                        'ok': True, 'missing': [],
                    }
                    with self.subTest(exports=exports):
                        self.assertEqual(workbuddy.contract_probe(), expected)
                        self.assertEqual(workbuddy.contract_probe(), expected)
                        self.assertEqual(run.call_count, index + 1)
                        self.assertEqual(run.call_args.kwargs['timeout'], 5)


class RunnerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.statepatch=patch.object(shared,'STATE',Path(self.tmp.name));self.statepatch.start()
        self.job='c'*32;directory=shared.job_dir(self.job)
        shared.atomic_json(directory/'request.json',{'backend':'workbuddy','model':'test','session_id':'','prompt':'test','timeout_seconds':5})
        shared.atomic_json(directory/'state.json',{'job_id':self.job,'status':'queued','backend':'workbuddy','model':'test','tool_calls':[],'message_usage':[]})
        self.ctx=shared.Worker(self.job);await self.ctx.start()
        self.original_spawn=asyncio.create_subprocess_exec
    async def asyncTearDown(self):
        await self.ctx.close();self.statepatch.stop();self.tmp.cleanup()
    def fake_spawn(self,script):
        async def spawn(*args,**kwargs):return await self.original_spawn(sys.executable,'-c',script,**kwargs)
        return spawn

    @unittest.skipUnless(sys.platform == 'darwin' and shutil.which('node'), 'Requires Node and a POSIX Electron fixture')
    async def test_node_bridge_sends_multiline_prompt_via_stdin_only(self):
        root = Path(self.tmp.name)
        electron = root / 'WorkBuddy.app/Contents/MacOS/Electron'
        electron.parent.mkdir(parents=True)
        electron.write_text(f'#!{sys.executable}\n' + """
import json
import sys
print(json.dumps({'type': 'result', 'subtype': 'success', 'result': {
    'argv': sys.argv[1:], 'stdin': sys.stdin.buffer.read().decode('utf-8'),
}}), flush=True)
""", encoding='utf-8')
        electron.chmod(0o700)
        helper = root / 'helper.mjs'
        helper.write_text("""
export const S = "fixture";
export class m {
  async current() {
    return {accessToken:"fixture-token",expiresAtMs:Date.now()+60_000,domain:"www.workbuddy.cn"};
  }
}
""", encoding='utf-8')
        catalog = root / 'catalog.json'
        shared.atomic_json(catalog, {'endpoint': 'https://www.workbuddy.cn', 'models': [{'id': 'fixture'}]})
        prompt = 'private prompt\n第二行\n'
        launch = root / 'launch.json'
        shared.atomic_json(launch, dict(prompt=prompt, cwd=str(root), model='fixture', product_config=str(catalog),
                                      session_id='fixture', allowed_tools=['mcp__buck__*'], allow_delegation=True,
                                      buck_mcp_config=shared.buck_mcp_config(True)))
        env = {**os.environ, 'HOME': str(root), 'WORKBUDDY_APP': str(electron.parents[2]),
               'WORKBUDDY_CREDENTIAL_HELPER': str(helper)}
        result = await asyncio.to_thread(subprocess.run, [
            shutil.which('node'), str(Path(workbuddy.__file__).with_suffix('.mjs')), str(launch),
        ], env=env, capture_output=True, text=True, timeout=10, check=True)
        events = [json.loads(line) for line in result.stdout.splitlines()]
        reply = events[0]['result']
        self.assertEqual(reply['stdin'], prompt)
        self.assertNotIn(prompt, reply['argv'])
        self.assertEqual(reply['argv'][reply['argv'].index('--input-format') + 1], 'text')
        self.assertEqual(reply['argv'][reply['argv'].index('--mcp-config') + 1], shared.buck_mcp_config(True))
    async def test_result_arrives_before_process_housekeeping(self):
        script='import json,time;print(json.dumps({"type":"result","subtype":"success","result":"done"}),flush=True);time.sleep(30)'
        captured = {}

        async def spawn(*args, **kwargs):
            captured.update(kwargs['env'])
            return await self.original_spawn(sys.executable, '-c', script, **kwargs)

        product_config = Path(self.tmp.name) / 'product.json'
        with patch.object(workbuddy, 'validate_model', return_value=product_config), \
             patch.object(workbuddy, 'app_root', return_value=Path(self.tmp.name) / 'WorkBuddy'), \
             patch.object(workbuddy.dependencies, 'helper_path', return_value=str(Path(self.tmp.name) / 'helper')), \
             patch.object(workbuddy, 'stop_process', wraps=workbuddy.stop_process) as stop, \
             patch.object(workbuddy, 'acquire_session_lock', wraps=workbuddy.acquire_session_lock) as acquire, \
             patch.object(asyncio,'create_subprocess_exec',spawn):
            running=asyncio.create_task(workbuddy.run(self.ctx))
            result=await shared.wait_task(self.job,2)
            self.assertEqual(result['status'],'succeeded');self.assertLess(result['completion_delivery_ms'],250)
            self.assertEqual(captured['RAINCOAT_BUCK_CALL_CHAIN'], 'workbuddy')
            self.assertEqual(captured['WORKBUDDY_APP'], str(Path(self.tmp.name) / 'WorkBuddy'))
            self.assertEqual(captured['WORKBUDDY_CREDENTIAL_HELPER'], str(Path(self.tmp.name) / 'helper'))
            self.assertEqual(shared.read_json(self.ctx.directory / 'launch.json'), {
                **self.ctx.request, 'session_id': result['session_id'], 'resume': False,
                'product_config': str(product_config), 'isolation': 'strict_empty_mcp',
            })
            await asyncio.wait_for(running,4)
            acquire.assert_awaited_once_with(self.ctx, result['session_id'])
            stop.assert_awaited_once()
    async def test_cancel_stops_process_before_confirming(self):
        with patch.object(workbuddy,'validate_model'),patch.object(asyncio,'create_subprocess_exec',self.fake_spawn('import time;time.sleep(30)')):
            running=asyncio.create_task(workbuddy.run(self.ctx))
            for _ in range(100):
                if self.ctx.state.get('runtime_pid'):break
                await asyncio.sleep(0.01)
            pid=self.ctx.state['runtime_pid']
            shared.atomic_json(self.ctx.directory/'cancel.json',{})
            await asyncio.wait_for(running,4)
            self.assertEqual(self.ctx.state['status'],'cancelled')
            self.assertFalse(shared.pid_alive(pid))
    @unittest.skipIf(shared.IS_WINDOWS, 'POSIX signal semantics')
    async def test_term_ignoring_descendant_is_killed_after_leader_exits(self):
        marker=Path(self.tmp.name)/'child.pid'
        child="import signal,time,os;signal.signal(signal.SIGTERM,signal.SIG_IGN);open("+repr(str(marker))+",'w').write(str(os.getpid()));time.sleep(30)"
        parent="import subprocess,sys,time;subprocess.Popen([sys.executable,'-c',"+repr(child)+"]);time.sleep(30)"
        process=await self.original_spawn(sys.executable,'-c',parent,start_new_session=True)
        try:
            for _ in range(100):
                if marker.exists():break
                await asyncio.sleep(.01)
            self.assertTrue(marker.exists())
            with patch.object(workbuddy, 'group_alive', wraps=workbuddy.group_alive) as group_alive:
                await asyncio.wait_for(workbuddy.stop_process(process), 5)
            group_alive.assert_awaited_with(process.pid)
            self.assertFalse(await workbuddy.group_alive(process.pid))
        finally:
            await workbuddy.stop_process(process)
    @unittest.skipIf(shared.IS_WINDOWS, 'fcntl-specific test')
    async def test_immediate_resume_waits_for_completed_predecessor_cleanup(self):
        import fcntl
        sid='12345678-1234-1234-1234-123456789abc'
        lock=shared.lock_path('workbuddy',sid).open('a+')
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        lock.write(self.job);lock.flush()
        self.ctx.state['status']='succeeded';self.ctx.save()
        async def release():
            await asyncio.sleep(.1);lock.close()
        release_task=asyncio.create_task(release())
        acquired=await workbuddy.acquire_session_lock(self.ctx,sid)
        acquired.close();await release_task
    @unittest.skipIf(shared.IS_WINDOWS, 'fcntl-specific test')
    async def test_running_session_is_not_queued_as_resume(self):
        import fcntl
        sid='12345678-1234-1234-1234-123456789abc'
        lock=shared.lock_path('workbuddy',sid).open('a+')
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB);lock.write(self.job);lock.flush()
            with self.assertRaisesRegex(RuntimeError,'已有桥接任务'):
                await workbuddy.acquire_session_lock(self.ctx,sid)
        finally:lock.close()
    async def test_crash_before_result_is_reported(self):
        with patch.object(workbuddy,'validate_model'),patch.object(asyncio,'create_subprocess_exec',self.fake_spawn('raise SystemExit(2)')):
            with self.assertRaisesRegex(RuntimeError,'before final result'):
                await workbuddy.run(self.ctx)

if __name__=='__main__':unittest.main()
