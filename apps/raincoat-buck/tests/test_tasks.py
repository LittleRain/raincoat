import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from raincoat_buck import agy, bridge, cli, health, shared, updates


class TaskFiles(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(shared, 'STATE', self.home))
        self.enterContext(patch.dict(os.environ, {}, clear=True))

    def put_state(self, job_id, status, **fields):
        shared.atomic_json(shared.job_dir(job_id) / 'state.json',
                           dict(job_id=job_id, status=status, **fields))

    def test_worker_spawn_failure_does_not_block_update(self):
        with patch.object(shared, '_ancestor_job_id', return_value=''), \
             patch.object(agy, 'status', return_value={'execution_ready': True}), \
             patch.object(bridge.subprocess, 'Popen', side_effect=OSError('worker missing')):
            with self.assertRaisesRegex(OSError, 'worker missing'):
                bridge.submit_task('agy', 'test', cwd=str(self.home))
        state_path, = (self.home / 'jobs').glob('*/state.json')
        state = shared.read_json(state_path)
        self.assertEqual(state['status'], 'failed')
        self.assertEqual(state['error_kind'], 'runtime')
        self.assertEqual(state['error'], '后台 worker 启动失败：worker missing')
        self.assertGreaterEqual(state['finished_at'], state['created_at'])
        updates.ensure_idle()

    def test_orphan_queue_has_a_thirty_second_grace_period(self):
        job_id = 'f' * 32
        self.put_state(job_id, 'queued', created_at=100)
        with patch.object(shared.time, 'time', return_value=130):
            self.assertEqual(shared.get_task(job_id)['status'], 'queued')
        with patch.object(shared.time, 'time', return_value=131):
            state = shared.get_task(job_id)
            self.assertEqual(state['status'], 'failed')
            self.assertEqual(state['error_kind'], 'runtime')
            self.assertEqual(state['error'], '后台 worker 未启动；任务未执行。')
            updates.ensure_idle()
        self.assertEqual(shared.read_json(shared.job_dir(job_id) / 'state.json')['status'], 'queued')

    def test_pid_reuse_from_both_worker_records_and_legacy_pid(self):
        job_id = 'a' * 32
        for worker_started in (False, True):
            with self.subTest(worker_started=worker_started):
                if worker_started:
                    self.put_state(job_id, 'running', worker_pid=123, worker_create_time='old')
                else:
                    self.put_state(job_id, 'queued', created_at=100)
                    shared.atomic_json(shared.job_dir(job_id) / 'worker.json', {'pid': 123, 'create_time': 'old'})
                with patch.object(shared, 'process_create_time', return_value='reused'):
                    state = shared.get_task(job_id)
                self.assertEqual(state['status'], 'interrupted')
                self.assertEqual(state['error_kind'], 'runtime')
        self.put_state(job_id, 'running', worker_pid=os.getpid())
        self.assertEqual(shared.get_task(job_id)['status'], 'running')

    def test_current_pid_matches_recorded_create_time(self):
        pid = os.getpid()
        created = shared.process_create_time(pid)
        self.assertIsNotNone(created)
        self.assertTrue(shared.pid_alive(pid, created))

    def test_windows_worker_identity_uses_process_creation_time(self):
        class ProcessUnavailable(Exception):
            pass

        psutil = Mock(Error=ProcessUnavailable)
        psutil.Process.return_value.create_time.return_value = 123.5
        psutil.pid_exists.return_value = True
        with patch.object(shared, 'IS_WINDOWS', True), patch.object(shared, 'psutil', psutil, create=True):
            self.assertTrue(shared.pid_alive(123, 123.5))
            self.assertFalse(shared.pid_alive(123, 123.0))
            psutil.Process.side_effect = ProcessUnavailable
            self.assertIsNone(shared.process_create_time(123))

    def test_listing_filters_sorts_truncates_and_skips_bad_directories(self):
        parent = 'f' * 32
        self.put_state('a' * 32, 'running', backend='gpt', created_at=3, parent_job_id=parent,
                       title='running title', depth=1, model='fixture')
        self.put_state('b' * 32, 'failed', backend='gpt', created_at=5, parent_job_id=parent, error='quota ' + 'x' * 300)
        self.put_state('c' * 32, 'succeeded', created_at=1)
        shared.atomic_json(shared.job_dir('c' * 32) / 'request.json', {'title': 'historic'})
        self.put_state('d' * 32, 'waiting_permission', backend='bitto', created_at=2)
        self.put_state('e' * 32, 'failed', backend='agy', created_at=4, parent_job_id='9' * 32)
        bad = shared.job_dir('0' * 32)
        bad.mkdir()
        (bad / 'state.json').write_text('malformed', encoding='utf-8')
        active = shared.list_tasks()
        self.assertEqual([task['status'] for task in active['tasks']], ['running', 'waiting_permission'])
        self.assertEqual(active['skipped_errors'], 1)
        self.assertEqual(active['tasks'][0]['title'], 'running title')
        self.assertEqual(active['tasks'][0]['model'], 'fixture')
        self.assertEqual(active['tasks'][0]['depth'], 1)

        filtered = shared.list_tasks('all', 'codex', parent, 1)
        self.assertEqual(filtered['total_matched'], 2)
        self.assertTrue(filtered['truncated'])
        task, = filtered['tasks']
        self.assertEqual(task['job_id'], 'b' * 32)
        self.assertEqual(task['error_kind'], 'quota')
        self.assertEqual(len(task['error']), 200)
        self.assertEqual(shared.list_tasks('terminal', parent_job_id=parent)['total_matched'], 1)
        historic, = shared.list_tasks('succeeded')['tasks']
        self.assertEqual((historic['backend'], historic['title']), ('bitto', 'historic'))
        for kwargs in ({'status': 'bad'}, {'backend': 'bad'}, {'parent_job_id': 'bad'},
                       {'limit': 0}, {'limit': 201}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                shared.list_tasks(**kwargs)

    def test_tasks_cli_uses_same_filters(self):
        self.put_state('a' * 32, 'failed', backend='gpt', created_at=3)
        self.put_state('b' * 32, 'succeeded', backend='agy', created_at=4)
        output = io.StringIO()
        argv = ['buck', 'tasks', '--status', 'terminal', '--backend', 'codex', '--limit', '1']
        with patch.object(sys, 'argv', argv), patch.object(sys, 'stdout', output):
            cli.main()
        self.assertEqual([row['backend'] for row in json.loads(output.getvalue())['tasks']], ['gpt'])


class DelegationTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(shared, 'STATE', self.home))
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.parent = 'a' * 32
        self.request = dict(backend='gpt', depth=0, call_chain=[], allow_delegation=False, sandbox='read-only')
        self.write_parent()

    def write_parent(self, **state):
        directory = shared.job_dir(self.parent)
        shared.atomic_json(directory / 'request.json', self.request)
        shared.atomic_json(directory / 'state.json', state)

    def test_environment_only_and_depth_without_parent_fail_closed(self):
        ctx = SimpleNamespace(job_id=self.parent, request=self.request)
        self.assertEqual(shared.child_delegation_env(ctx), {
            'RAINCOAT_BUCK_PARENT_JOB': self.parent, 'RAINCOAT_BUCK_DEPTH': '1', 'RAINCOAT_BUCK_CALL_CHAIN': 'gpt',
        })
        with patch.object(shared, '_ancestor_job_id', return_value=''):
            self.assertEqual(shared.detect_caller_origin()['origin'], 'top_level')
            with patch.dict(os.environ, shared.child_delegation_env(ctx)):
                caller = shared.detect_caller_origin()
                self.assertEqual(caller['parent_job_id'], self.parent)
                self.assertEqual(caller['call_chain'], ['gpt'])
                self.assertEqual(caller['depth'], 1)
                self.assertFalse(caller['parent_allow_delegation'])
                with self.assertRaisesRegex(ValueError, '叶子子任务'):
                    bridge.submit_task('agy', 'test')
            with patch.dict(os.environ, {'RAINCOAT_BUCK_DEPTH': '2'}):
                caller = shared.detect_caller_origin()
                self.assertEqual((caller['origin'], caller['depth']), ('job', 2))
                self.assertFalse(caller['parent_allow_delegation'])

    def test_posix_ancestry_without_environment(self):
        with patch.object(shared, 'IS_WINDOWS', False), patch.object(shared.os, 'getppid', return_value=300), \
             patch.object(shared.subprocess, 'run', side_effect=[
                 subprocess.CompletedProcess([], 0, ' 200 child-shell\n'),
                 subprocess.CompletedProcess([], 0, f' 100 python -m raincoat_buck _worker {self.parent}\n'),
             ]) as probe:
            caller = shared.detect_caller_origin()
            self.assertEqual(caller['parent_job_id'], self.parent)
            self.assertEqual(caller['call_chain'], ['gpt'])
            self.assertEqual(probe.call_args.args[0], ['ps', '-o', 'ppid=,command=', '-p', '200'])

    def test_windows_ancestry_takes_priority_over_conflicting_environment(self):
        parents = [Mock(**{'cmdline.return_value': ['app.exe']}),
                   Mock(**{'cmdline.return_value': ['python.exe', '-m', 'raincoat_buck', '_worker', self.parent]})]
        psutil = Mock(**{'Process.return_value.parents.return_value': parents})
        with patch.object(shared, 'IS_WINDOWS', True), patch.object(shared, 'psutil', psutil, create=True), \
             patch.dict(os.environ, {'RAINCOAT_BUCK_PARENT_JOB': 'b' * 32, 'RAINCOAT_BUCK_DEPTH': '2'}):
            caller = shared.detect_caller_origin()
        self.assertEqual((caller['parent_job_id'], caller['depth']), (self.parent, 1))

    def test_depth_loop_and_effective_sandbox_are_checked_before_launch(self):
        self.request.update(allow_delegation=True, sandbox='danger-full-access')
        self.write_parent(sandbox_effective='read-only')
        with patch.object(shared, '_ancestor_job_id', return_value=self.parent):
            with self.assertRaisesRegex(ValueError, 'sandbox'):
                bridge.submit_task('agy', 'test', sandbox='workspace-write')
            with self.assertRaisesRegex(ValueError, '环路'):
                bridge.submit_task('codex', 'test')
            self.request.update(depth=1, call_chain=['bitto'])
            self.write_parent(sandbox_effective='read-only')
            with self.assertRaisesRegex(ValueError, '深度上限'):
                bridge.submit_task('agy', 'test')

    def test_workbuddy_tool_and_write_privileges_cannot_be_expanded(self):
        self.request.update(backend='workbuddy', allow_delegation=True, allowed_tools=[], sandbox='')
        self.write_parent()
        with patch.object(shared, '_ancestor_job_id', return_value=self.parent):
            with self.assertRaisesRegex(ValueError, '未获任何工具授权'):
                bridge.submit_task('agy', 'test', sandbox='workspace-write')
        # Even when the supplied caller chain permits this target, tool authorization is checked separately.
        origin = dict(origin='job', parent_job_id=self.parent, depth=1, call_chain=[],
                      parent_allow_delegation=True, parent_sandbox='', parent_allowed_tools=['Read'])
        with patch.object(shared, 'detect_caller_origin', return_value=origin):
            with self.assertRaisesRegex(ValueError, '子集'):
                bridge.submit_task('workbuddy', 'test', allowed_tools=['Read', 'Bash(ls:*)'])

    def test_eligible_child_records_provenance_and_worker_identity(self):
        self.request['allow_delegation'] = True
        self.write_parent(sandbox_effective='read-only')
        with patch.object(shared, '_ancestor_job_id', return_value=self.parent), \
             patch.object(agy, 'status', return_value={'execution_ready': True}), \
             patch.object(bridge.subprocess, 'Popen', return_value=Mock(pid=12345)), \
             patch.object(shared, 'process_create_time', return_value='worker started'), \
             patch.object(bridge.threading, 'Thread'):
            result = bridge.submit_task('agy', 'test', cwd=str(self.home))
            directory = shared.job_dir(result['job_id'])
            for file in ('request.json', 'state.json'):
                record = shared.read_json(directory / file)
                self.assertEqual((record['origin'], record['parent_job_id']), ('job', self.parent))
                self.assertEqual((record['depth'], record['call_chain']), (1, ['gpt']))
                self.assertIs(record['allow_delegation'], False)
            self.assertEqual(shared.read_json(directory / 'worker.json'), {'pid': 12345, 'create_time': 'worker started'})
            ctx = shared.Worker(result['job_id'])
            self.assertEqual(ctx.state['worker_create_time'], 'worker started')
            self.assertEqual(shared.child_delegation_env(ctx)['RAINCOAT_BUCK_CALL_CHAIN'], 'gpt>agy')


class ErrorTests(unittest.IsolatedAsyncioTestCase):
    def test_health_uses_shared_error_categories(self):
        for error, kind in [
            ('Permission denied', 'permission_denied'), ('sign in again', 'authentication'),
            ('rate limit', 'quota'), ('network unreachable', 'connection'), ('connection timed out', 'timeout'),
            ('unsupported model', 'model'), ('crashed', 'runtime'),
        ]:
            with self.subTest(error=error):
                self.assertEqual(health._failure_reason(error), kind)
        self.assertEqual(shared.classify_error(denied=True), 'permission_denied')
        self.assertEqual(shared.classify_error(timeout_expired=True), 'timeout')

    async def test_worker_startup_failure_and_runtime_timeout_are_persisted(self):
        job_id = 'a' * 32
        with tempfile.TemporaryDirectory() as tmp, patch.object(shared, 'STATE', Path(tmp)):
            directory = shared.job_dir(job_id)
            shared.atomic_json(directory / 'request.json', {'backend': 'agy'})
            shared.atomic_json(directory / 'state.json', {'job_id': job_id, 'status': 'queued'})
            with patch.object(shared, 'socket_path', side_effect=PermissionError('cannot bind')):
                await bridge.run_worker(job_id)
            state = shared.read_json(directory / 'state.json')
            self.assertEqual((state['status'], state['error_kind']), ('failed', 'permission_denied'))

            shared.atomic_json(directory / 'state.json', {'job_id': job_id, 'status': 'queued'})
            async def run(ctx):
                ctx.state.update(status='running')
                raise TimeoutError()

            with patch.object(shared, 'socket_path', return_value=None), patch.object(agy, 'run', AsyncMock(side_effect=run)):
                await bridge.run_worker(job_id)
            state = shared.read_json(directory / 'state.json')
            self.assertEqual((state['status'], state['error_kind']), ('interrupted', 'timeout'))
