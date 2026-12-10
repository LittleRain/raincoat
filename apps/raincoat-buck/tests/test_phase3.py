import asyncio
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from raincoat_buck import agy, bitto, bridge, claude, cli, dependencies, gpt, management, matrix, shared, workbuddy


class TaskStoreTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(Path, 'home', return_value=self.home))
        self.enterContext(patch.object(shared, 'STATE', self.home / 'state'))
        self.enterContext(patch.dict(os.environ, {'RAINCOAT_BUCK_MAX_ACTIVE_JOBS': '8',
                                                 'RAINCOAT_BUCK_LOOP_WINDOW_SECONDS': '600'}))
        self.enterContext(patch.object(bridge, '_start_worker'))
        self.enterContext(patch.object(agy, 'status', return_value={'execution_ready': True}))
        self.enterContext(patch.object(bitto, 'discover_ws', return_value='ws://127.0.0.1:1'))
        self.enterContext(patch.object(bitto, 'settings_model', return_value='fixture'))
        self.enterContext(patch.object(bitto, 'token', return_value='fixture'))
        self.origin = self.enterContext(patch.object(shared, 'detect_caller_origin', return_value={
            'origin': 'top_level', 'parent_job_id': '', 'depth': 0, 'call_chain': [],
        }))

    def put(self, job_id, status, **fields):
        state = dict(job_id=job_id, status=status, created_at=time.time())
        state.update(fields)
        shared.atomic_json(shared.job_dir(job_id) / 'state.json', state)
        return state

    def as_child(self, parent_id, *, sandbox='read-only'):
        self.origin.return_value = dict(
            origin='job', parent_job_id=parent_id, depth=1, call_chain=['gpt'],
            parent_allow_delegation=True, parent_sandbox=sandbox, parent_allowed_tools=None,
        )

    def test_read_only_parent_rejects_bitto_and_workbuddy_tools_before_discovery(self):
        self.as_child('a' * 32)
        with patch.object(bitto, 'discover_ws') as discover, patch.object(workbuddy, 'status') as status:
            for backend, tools in [('bitto', []), ('workbuddy', ['Bash(echo:*)'])]:
                with self.subTest(backend=backend), self.assertRaisesRegex(ValueError, '只读父任务'):
                    bridge.submit_task(backend, 'permission fixture', allowed_tools=tools)
            discover.assert_not_called()
            status.assert_not_called()

    def test_buck_wildcard_is_a_valid_tool_grant_but_argv_injection_is_not(self):
        discovery = dict(installed=True, execution_ready=True)
        with patch.object(workbuddy, 'status', return_value=discovery), patch.object(workbuddy, 'validate_model'):
            accepted = bridge.submit_task('workbuddy', 'probe', allowed_tools=['mcp__buck__*'], allow_delegation=True)
        request = shared.read_json(shared.job_dir(accepted['job_id']) / 'request.json')
        self.assertEqual(request['allowed_tools'], ['mcp__buck__*'])
        with self.assertRaisesRegex(ValueError, 'explicit tool names'):
            bridge.submit_task('workbuddy', 'probe', allowed_tools=['mcp__buck__* --tools Bash'])

    def test_admission_lock_enforces_limit_when_two_requests_compete(self):
        with patch.dict(os.environ, {'RAINCOAT_BUCK_MAX_ACTIVE_JOBS': '1'}), ThreadPoolExecutor(2) as pool:
            responses = [pool.submit(bridge.submit_task, 'agy', f'probe {index}') for index in range(2)]
            succeeded, rejected = [], []
            for response in responses:
                try:
                    succeeded.append(response.result(timeout=5))
                except ValueError as error:
                    rejected.append(str(error))
        self.assertEqual(len(succeeded), 1)
        self.assertEqual(len(rejected), 1)
        self.assertIn('活跃任务已达上限 1', rejected[0])
        self.assertEqual(len(list(shared.job_directories())), 1)

    def test_nested_prompt_hash_deduplicates_terminal_records_within_configured_window(self):
        self.as_child('a' * 32)
        prompt = '  固定 fixture\n'
        state = bridge.submit_task('agy', prompt)
        path = shared.job_dir(state['job_id'])
        digest = hashlib.sha256(prompt.strip().encode('utf-8')).hexdigest()
        self.assertEqual(state['prompt_hash'], digest)
        self.assertEqual(shared.read_json(path / 'request.json')['prompt_hash'], digest)
        self.assertNotIn(prompt, (path / 'state.json').read_text(encoding='utf-8'))
        state.update(status='succeeded', created_at=time.time() - 3)
        shared.atomic_json(path / 'state.json', state)
        with self.assertRaisesRegex(ValueError, '嵌套任务'):
            bridge.submit_task('agy', prompt.strip())
        with patch.dict(os.environ, {'RAINCOAT_BUCK_LOOP_WINDOW_SECONDS': '1'}):
            replay = bridge.submit_task('agy', prompt)
        self.assertNotEqual(replay['job_id'], state['job_id'])

    def test_bitto_active_duplicate_blocks_but_explicit_resume_and_terminal_retry_work(self):
        prompt = 'same'
        first = bridge.submit_task('bitto', prompt)
        with self.assertRaisesRegex(ValueError, 'Bitto 任务在途'):
            bridge.submit_task('bitto', prompt)
        origin = 'b' * 32
        session = '12345678-1234-1234-1234-123456789abc'
        self.put(origin, 'succeeded', backend='bitto', session_id=session)
        shared.atomic_json(shared.job_dir(origin) / 'request.json', {'cwd': '', 'model': 'fixture'})
        resumed = asyncio.run(bridge.submit_and_wait(None, prompt, resume_from_job_id=origin, wait_seconds=0))
        self.assertEqual(resumed['session_id'], session)
        for job_id in (first['job_id'], resumed['job_id']):
            self.put(job_id, 'succeeded', backend='bitto', prompt_hash=first['prompt_hash'])
        self.assertEqual(bridge.submit_task('bitto', prompt)['status'], 'queued')

    def test_cascade_traverses_terminal_intermediate_tasks_and_skips_other_roots(self):
        head, child, terminal, grandchild, unrelated = (letter * 32 for letter in 'abcde')
        self.put(head, 'running')
        self.put(child, 'waiting_permission', parent_job_id=head)
        self.put(terminal, 'succeeded', parent_job_id=head)
        self.put(grandchild, 'queued', parent_job_id=terminal)
        self.put(unrelated, 'running')
        result = bridge.cancel_task(head)
        self.assertEqual(result['status'], 'cancellation_requested')
        self.assertEqual(set(result['cascaded_job_ids']), {child, grandchild})
        for job in (child, grandchild):
            marker = shared.read_json(shared.job_dir(job) / 'cancel.json')
            self.assertEqual(marker['cascaded_from'], head)
        for job in (terminal, unrelated):
            self.assertFalse((shared.job_dir(job) / 'cancel.json').exists())
        self.put(head, 'succeeded')
        self.assertEqual(set(bridge.cancel_task(head)['cascaded_job_ids']), {child, grandchild})
        self.as_child(child)
        with self.assertRaisesRegex(ValueError, '已请求取消'):
            bridge.submit_task('agy', 'late child')

    def test_gc_uses_persisted_terminal_status_and_latest_available_timestamp(self):
        now = time.time()
        old = now - 120
        for letter, status, timestamps in [
            ('a', 'succeeded', dict(finished_at=old, updated_at=now)),
            ('b', 'failed', dict(updated_at=old)),
            ('c', 'interrupted', {}),
            ('d', 'running', dict(worker_pid=11)),
            ('e', 'queued', {}),
            ('f', 'succeeded', dict(finished_at=now, updated_at=old)),
        ]:
            self.put(letter * 32, status, created_at=old, **timestamps)
            (shared.job_dir(letter * 32) / 'fixture.txt').write_text('1234', encoding='utf-8')
        preview = shared.gc_tasks('1m')
        self.assertEqual(preview['candidate_count'], 3)
        self.assertEqual(preview['skipped_active'], 2)
        self.assertEqual(len(list(shared.job_directories())), 6)
        self.assertGreater(preview['reclaimable_bytes'], 12)
        output = io.StringIO()
        with patch.object(sys, 'argv', ['buck', 'gc', '--older-than', '60s', '--apply']), \
             patch.object(sys, 'stdout', output):
            cli.main()
        deleted = json.loads(output.getvalue())
        self.assertEqual(deleted['deleted_count'], 3)
        self.assertEqual(deleted['freed_bytes'], preview['reclaimable_bytes'])
        self.assertEqual(deleted['errors'], [])
        self.assertEqual({path.name for path in shared.job_directories()}, {letter * 32 for letter in 'def'})

    def test_duration_syntax_and_quota_alternatives_are_read_only(self):
        for spec, expected in [('30d', 30 * 86400), ('2', 172800), ('24h', 86400), ('60m', 3600), ('3600s', 3600)]:
            self.assertEqual(shared.parse_duration_seconds(spec), expected)
        for spec in ('never', '-1d', '0.5h'):
            with self.assertRaises(ValueError):
                shared.parse_duration_seconds(spec)
        now = time.time()
        for backend, when in [('gpt', now), ('agy', now), ('bitto', now - 901)]:
            shared.atomic_json(shared.STATE / 'health' / f'{backend}.json', {'status': 'passed', 'checked_at': when})
        dependencies.save_settings(agy='/fixture/agy', claude='/fixture/claude')
        state = self.put('a' * 32, 'failed', backend='gpt', error_kind='quota')
        with patch.object(bridge.subprocess, 'Popen') as spawn:
            reply = bridge.compact(state)
        spawn.assert_not_called()
        self.assertEqual(reply['alternatives'], ['agy', 'claude'])
        self.assertNotIn('alternatives', shared.get_task(state['job_id']))

    def test_progress_uses_latest_tail_and_keeps_terminal_and_detail_contracts(self):
        state = dict(job_id='a' * 32, status='running', text='x' * 40000, streaming_text='z' * 500 + 'tail',
                     tool_calls=[{'name': 'Running', 'status': 'running'}, {'name': 'Finished', 'status': 'succeeded'}],
                     updated_at=10, returned_at=12.345)
        active = bridge.compact(state)
        self.assertEqual(active['text'], '')
        self.assertEqual(active['progress'], {'idle_seconds': 2.3, 'tool_call_count': 2,
                                             'current_tool': 'Running', 'text_preview': 'z' * 496 + 'tail'})
        self.assertEqual(bridge.compact(state, include_details=True)['text'], state['text'])
        self.assertEqual(len(bridge.compact(state, legacy=True)['text']), 32000)
        terminal = bridge.compact({**state, 'status': 'succeeded'})
        self.assertNotIn('progress', terminal)
        self.assertEqual(len(terminal['text']), 32000)

    def test_persistence_throttles_only_unchanged_running_activity(self):
        job_id = 'a' * 32
        self.put(job_id, 'queued')
        shared.atomic_json(shared.job_dir(job_id) / 'request.json', {'backend': 'agy'})
        with patch.object(shared, 'process_create_time', return_value=None):
            worker = shared.Worker(job_id)
        with patch.object(shared.time, 'monotonic', return_value=100.0) as clock:
            worker.state.update(status='running', text='first', tool_calls=[])
            worker.save()
            previous = shared.activity(worker.state)
            worker.state['text'] = 'burst'
            shared.save_event(worker, previous)
            path = worker.directory / 'state.json'
            self.assertEqual(shared.read_json(path)['text'], 'first')
            worker.state['tool_calls'].append({'id': 'call', 'status': 'running'})
            shared.save_event(worker, previous)
            self.assertEqual(shared.read_json(path)['text'], 'burst')
            previous = shared.activity(worker.state)
            worker.state['tool_calls'][0]['status'] = 'succeeded'
            shared.save_event(worker, previous)
            self.assertEqual(shared.read_json(path)['tool_calls'][0]['status'], 'succeeded')
            clock.return_value = 100.101
            previous = shared.activity(worker.state)
            worker.state['text'] = 'new burst'
            shared.save_event(worker, previous)
            self.assertEqual(shared.read_json(path)['text'], 'new burst')
            previous = shared.activity(worker.state)
            worker.state['status'] = 'waiting_permission'
            shared.save_event(worker, previous)
            self.assertEqual(shared.read_json(path)['status'], 'waiting_permission')


class AdapterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(Path, 'home', return_value=self.home))
        self.enterContext(patch.object(shared, 'STATE', self.home / 'state'))
        self.enterContext(patch.object(dependencies, 'codex_binary', return_value='/fixture/codex'))
        self.enterContext(patch.object(dependencies, 'agy_binary', return_value='/fixture/agy'))
        self.enterContext(patch.object(dependencies, 'claude_binary', return_value='/fixture/claude'))
        self.enterContext(patch.object(workbuddy, 'validate_model', return_value=self.home / 'product.json'))
        self.enterContext(patch.object(workbuddy, 'node_binary', return_value='/fixture/node'))
        self.enterContext(patch.object(dependencies, 'helper_path', return_value=None))

    async def test_all_four_cli_launches_record_buck_only_isolation_and_config(self):
        events = {
            'gpt': {'type': 'turn.completed'}, 'claude': {'type': 'result', 'subtype': 'success'},
            'workbuddy': {'type': 'result', 'subtype': 'success'},
            'agy': {'event': 'result', 'result': {'status': 'SUCCESS'}},
        }
        config = self.home / '.gemini/config/mcp_config.json'
        shared.atomic_json(config, {'mcpServers': {'buck': {}, 'unrelated': {}, 'another': {}}})
        spawn = asyncio.create_subprocess_exec
        for index, adapter in enumerate((gpt, claude, agy, workbuddy)):
            backend = adapter.__name__.split('.')[-1]
            job_id = f'{index:032x}'
            directory = shared.job_dir(job_id)
            request = dict(backend=backend, session_id='', model='', prompt='fixture', cwd=str(self.home),
                           sandbox='read-only', timeout_seconds=5, allow_delegation=True)
            shared.atomic_json(directory / 'request.json', request)
            shared.atomic_json(directory / 'state.json', dict(job_id=job_id, status='queued', tool_calls=[],
                                                               message_usage=[], model=''))

            async def fake(*args, **kwargs):
                script = f'import sys; sys.stdin.buffer.read(); print({json.dumps(events[backend])!r}, flush=True)' \
                    if backend != 'workbuddy' else f'print({json.dumps(events[backend])!r}, flush=True)'
                return await spawn(sys.executable, '-c', script, **kwargs)

            with self.subTest(backend=backend), patch.object(asyncio, 'create_subprocess_exec', fake), \
                 patch.dict(os.environ, {'PYTHONPATH': str(self.home / 'src')}):
                await bridge.run_worker(job_id)
                launch = shared.read_json(directory / 'launch.json')
                state = shared.get_task(job_id)
                self.assertEqual(state['status'], 'succeeded', state)
                self.assertEqual(state['isolation'], 'buck_only_mcp')
                self.assertEqual(launch['isolation'], 'buck_only_mcp')
                if backend == 'gpt':
                    args = launch['command']
                    self.assertIn('--ignore-user-config', args)
                    rules = [arg.removeprefix('mcp_servers.buck.') for arg in args
                             if arg.startswith('mcp_servers.buck.')]
                    self.assertEqual({
                        field: json.loads(value) for field, value in (rule.split('=', 1) for rule in rules)
                    }, {
                        **shared.buck_mcp_entry(),
                        'env.PYTHONPATH': str(self.home / 'src'),
                        'tools.agent_status.approval_mode': 'approve',
                        'tools.agent_submit_task.approval_mode': 'approve',
                        'tools.agent_wait_task.approval_mode': 'approve',
                        'tools.agent_list_tasks.approval_mode': 'approve',
                        'tools.agent_cancel_task.approval_mode': 'approve',
                        'tools.agent_respond_permission.approval_mode': 'approve',
                    })
                elif backend == 'agy':
                    args = launch['command']
                    self.assertEqual(json.loads(args[args.index('--settings') + 1])['permissions'], {
                        'allow': ['mcp(buck/*)'], 'deny': ['mcp(another/*)', 'mcp(unrelated/*)'],
                    })
                else:
                    if backend == 'workbuddy':
                        value = launch['buck_mcp_config']
                        self.assertEqual(launch['allowed_tools'], ['mcp__buck__*'])
                    else:
                        args = launch['command']
                        self.assertIn('--strict-mcp-config', args)
                        self.assertEqual(args[args.index('--allowedTools') + 1], 'mcp__buck__*')
                        value = args[args.index('--mcp-config') + 1]
                    self.assertEqual(json.loads(value), {'mcpServers': {'buck': {
                        'type': 'stdio', **shared.buck_mcp_entry(),
                    }}})
        self.assertEqual(shared.read_json(config)['mcpServers'], {'buck': {}, 'unrelated': {}, 'another': {}})

    async def test_agy_requires_buck_registered_in_user_config(self):
        plugins = self.home / '.gemini/config/plugins/example/plugin.json'
        shared.atomic_json(plugins, {'mcpServers': {'buck': {}}})
        with self.assertRaisesRegex(ValueError, 'buck sync --apply'):
            agy.command({'allow_delegation': True})
        config = self.home / '.gemini/config/mcp_config.json'
        shared.atomic_json(config, {'mcpServers': {'unrelated': {}}})
        with self.assertRaisesRegex(ValueError, 'buck sync --apply'):
            agy.command({'allow_delegation': True})

    async def test_agy_denies_raw_and_namespaced_plugin_servers(self):
        config = self.home / '.gemini/config'
        shared.atomic_json(config / 'mcp_config.json', {'mcpServers': {'buck': {}, 'direct': {}, 'plugin_tool': {}}})
        plugins = config / 'plugins'
        shared.atomic_json(plugins / 'gemini-api/sub/mcp_config.json', {
            'mcpServers': {'plugin_tool': {}, 'buck': {}},
        })
        manifest = plugins / 'second/plugin.json'
        shared.atomic_json(manifest, {'mcpServers': {'other': {}, 'plugin_tool': {}}})
        args = agy.command({'allow_delegation': True})
        self.assertEqual(json.loads(args[args.index('--settings') + 1])['permissions'], {
            'allow': ['mcp(buck/*)'],
            'deny': ['mcp(direct/*)', 'mcp(gemini-api_buck/*)', 'mcp(gemini-api_plugin_tool/*)',
                     'mcp(other/*)', 'mcp(plugin_tool/*)', 'mcp(second_other/*)', 'mcp(second_plugin_tool/*)'],
        })
        shared.atomic_json(manifest, {'mcpServers': {'wild*': {}}})
        with self.assertRaisesRegex(ValueError, '匹配字符'):
            agy.command({'allow_delegation': True})


class MatrixTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(shared, 'STATE', self.home))
        self.enterContext(patch.object(management, 'probe_backend', side_effect=lambda backend, **_: {
            'available': backend in {'agy', 'gpt', 'bitto'},
            'availability': 'ready' if backend in {'agy', 'gpt', 'bitto'} else 'not_installed',
        }))

    def test_doctor_matrix_preview_never_submits_and_flags_are_exclusive(self):
        output = io.StringIO()
        with patch.object(sys, 'argv', ['buck', 'doctor', '--matrix']), patch.object(sys, 'stdout', output), \
             patch.object(bridge, 'submit_task') as submit:
            cli.main()
        submit.assert_not_called()
        report = json.loads(output.getvalue())
        self.assertEqual(set(report['ready_backends']), {'agy', 'gpt', 'bitto'})
        self.assertIn('depth_limit', report['local_plan'])
        self.assertIn('--confirm', report['next'])
        self.assertTrue(report['desktop_checks'])
        for options in ({'matrix': True, 'clients': True}, {'matrix': True, 'verify': True},
                        {'matrix': True, 'install_deps': True}, {'confirm': True}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                management.doctor(**options)

    def test_confirm_runs_local_assertions_then_model_checks_and_bitto_exception(self):
        calls = {}
        agy_events = self.home / 'agy.jsonl'
        agy_events.write_text(json.dumps({'event': 'step_update', 'step_update': {
            'step_type': 'tool', 'tool_info': {'tool_name': 'call_mcp_tool'},
            'text_delta': '{"server":"buck","name":"agent_status"}',
        }}) + '\n', encoding='utf-8')

        def submit(backend, prompt, **kwargs):
            self.assertEqual(prompt, matrix.PROMPT)
            self.assertTrue(Path(kwargs['cwd']).is_dir())
            job_id = f'{len(calls):032x}'
            calls[job_id] = (backend, kwargs.get('allow_delegation', False))
            return {'job_id': job_id}

        async def wait(job_id, timeout):
            backend, delegation = calls[job_id]
            state = dict(status='succeeded', text=matrix.REPLY, tool_calls=[])
            if delegation:
                if backend == 'agy':
                    state['event_log'] = str(agy_events)
                else:
                    state['tool_calls'] = [{'name': 'buck/agent_status'}]
            return state

        with patch.object(bridge, 'submit_task', side_effect=submit), \
             patch.object(shared, 'wait_task', AsyncMock(side_effect=wait)):
            report = management.doctor(matrix=True, confirm=True)
        self.assertTrue(report['healthy'], report)
        self.assertTrue(all(check['ok'] for check in report['local_checks']))
        self.assertEqual(len(calls), 5)
        self.assertEqual(report['results']['bitto'][1]['known_exception'], 'isolation_none')
        self.assertFalse(report['results']['gpt'][1]['buck_invoked'])
        self.assertTrue(report['results']['agy'][0]['buck_invoked'])
