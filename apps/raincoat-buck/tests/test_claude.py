import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from raincoat_buck import bridge, claude, dependencies, health, shared


class ClaudeTests(unittest.TestCase):
    def test_discovers_executable_and_windows_suffix(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            local = home / '.local/bin'
            local.mkdir(parents=True)
            binary = local / ('claude.exe' if sys.platform == 'win32' else 'claude')
            binary.touch()
            with patch.dict(os.environ, {'BUCK_CLAUDE': ''}), patch.object(Path, 'home', return_value=home), \
                 patch.object(dependencies.shutil, 'which', return_value=None):
                self.assertEqual(dependencies.claude_binary(), str(binary))
                override = home / binary.name
                override.touch()
                with patch.dict(os.environ, {'BUCK_CLAUDE': str(override)}):
                    self.assertEqual(dependencies.claude_binary(), str(override))

    def test_all_permission_modes_and_resume_use_empty_mcp_and_stdin(self):
        for sandbox, permission in [('', 'plan'), ('read-only', 'plan'), ('workspace-write', 'acceptEdits'),
                                    ('danger-full-access', None)]:
            with self.subTest(sandbox=sandbox), patch.object(dependencies, 'claude_binary', return_value='/fake/claude'):
                args = claude.command(dict(sandbox=sandbox, model='sonnet', session_id='session', prompt='secret'))
                self.assertEqual(args[:5], ['/fake/claude', '-p', '--output-format', 'stream-json', '--verbose'])
                self.assertIn('--strict-mcp-config', args)
                self.assertNotIn('--allowedTools', args)
                self.assertEqual(json.loads(args[args.index('--mcp-config') + 1]), {'mcpServers': {}})
                self.assertEqual(args[-4:], ['--model', 'sonnet', '--resume', 'session'])
                self.assertNotIn('secret', args)
                if permission:
                    self.assertNotIn('--dangerously-skip-permissions', args)
                    self.assertEqual(args[args.index('--permission-mode') + 1], permission)
                else:
                    self.assertIn('--dangerously-skip-permissions', args)

    def test_auth_status_accepts_only_valid_successful_json(self):
        for code, output, expected in [
            (0, '{"loggedIn":true,"authMethod":"claude.ai"}', True),
            (1, '{"loggedIn":true}', False), (0, 'other output', False), (0, '[]', False),
        ]:
            with self.subTest(output=output), patch.object(dependencies, 'claude_binary', return_value='claude'), \
                 patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess([], code, output)) as run:
                auth = claude.authentication()
                self.assertIs(auth['authenticated'], expected)
                self.assertEqual(run.call_args.args[0], ['claude', 'auth', 'status'])
                self.assertEqual(run.call_args.kwargs['timeout'], 10)
                if expected:
                    self.assertEqual(auth['method'], 'claude.ai')

    def test_permission_denial_and_errors_preserve_final_text(self):
        state = dict(tool_calls=[], message_usage=[], model='')
        claude.consume_event(state, {'type': 'system', 'subtype': 'init', 'session_id': 's', 'model': 'sonnet',
                                     'permissionMode': 'plan'})
        message = {'type': 'assistant', 'message': {'id': 'm', 'usage': {'input_tokens': 2}, 'content': [
            {'type': 'text', 'text': 'Partial text'}, {'type': 'tool_use', 'id': 't', 'name': 'Edit'},
        ]}}
        claude.consume_event(state, message)
        claude.consume_event(state, message)
        claude.consume_event(state, {'type': 'user', 'message': {'content': [
            {'type': 'tool_result', 'tool_use_id': 't', 'is_error': True, 'content': 'denied'},
        ]}})
        self.assertEqual(state['tool_calls'], [{'id': 't', 'name': 'Edit', 'status': 'failed', 'result': 'denied'}])
        self.assertEqual(state['message_usage'], [{'message_id': 'm', 'input_tokens': 2}])
        self.assertEqual((state['provider'], state['permission_mode'], state['model']), ('claude', 'plan', 'sonnet'))
        for fields, expected in [
            ({'subtype': 'success', 'permission_denials': [{'tool_name': 'Edit'}]}, 'permission_denied'),
            ({'subtype': 'success', 'is_error': True, 'errors': ['quota exhausted']}, 'quota'),
            ({'subtype': 'error_during_execution', 'errors': ['network down']}, 'connection'),
        ]:
            with self.subTest(fields=fields):
                final = dict(state)
                claude.consume_event(final, {'type': 'result', 'result': 'Final text', **fields})
                self.assertEqual((final['status'], final['text'], final['error_kind']), ('failed', 'Final text', expected))
        claude.consume_event(state, {'type': 'result', 'subtype': 'success'})
        self.assertEqual((state['status'], state['text']), ('succeeded', 'Partial text'))


class ClaudeRunnerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(shared, 'STATE', path))
        self.enterContext(patch.object(dependencies, 'claude_binary', return_value='/fixture/claude'))
        self.job_id = 'a' * 32
        self.directory = shared.job_dir(self.job_id)
        shared.atomic_json(self.directory / 'request.json', dict(
            backend='claude', prompt='prompt \n 完整', session_id='', cwd=str(path),
            timeout_seconds=5, sandbox='workspace-write'))
        shared.atomic_json(self.directory / 'state.json', dict(
            job_id=self.job_id, status='queued', tool_calls=[], message_usage=[], model=''))
        self.spawn = asyncio.create_subprocess_exec
        self.captured = {}

    def fake(self, script):
        async def spawn(*args, **kwargs):
            self.captured.update(kwargs['env'])
            return await self.spawn(sys.executable, '-c', script, **kwargs)
        return patch.object(asyncio, 'create_subprocess_exec', spawn)

    async def test_runner_writes_stdin_and_strips_api_key(self):
        script = (
            'import sys,json; print(json.dumps({"type":"result","subtype":"success","result":'
            'sys.stdin.buffer.read().decode("utf-8")}),flush=True)'
        )
        with self.fake(script), patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'fixture'}):
            await bridge.run_worker(self.job_id)
        state = shared.get_task(self.job_id)
        self.assertEqual((state['status'], state['text']), ('succeeded', 'prompt \n 完整'))
        self.assertNotIn('ANTHROPIC_API_KEY', self.captured)
        self.assertEqual(self.captured['RAINCOAT_BUCK_PARENT_JOB'], self.job_id)
        launch = shared.read_json(self.directory / 'launch.json')
        self.assertEqual(launch['isolation'], 'strict_empty_mcp')
        self.assertEqual(launch['sandbox_effective'], 'workspace-write')
        self.assertNotIn(state['text'], launch['command'])

    async def test_worker_stops_on_cancel(self):
        with self.fake('import time; time.sleep(30)'):
            task = asyncio.create_task(bridge.run_worker(self.job_id))
            async with asyncio.timeout(4):
                state = shared.get_task(self.job_id)
                while not state.get('runtime_pid'):
                    await asyncio.sleep(0.02)
                    state = shared.get_task(self.job_id)
                bridge.cancel_task(self.job_id)
                await task
        self.assertEqual(shared.get_task(self.job_id)['status'], 'cancelled')
        self.assertFalse(shared.pid_alive(state['runtime_pid']))

    async def test_worker_crash_is_interrupted(self):
        with self.fake('raise SystemExit(2)'):
            await bridge.run_worker(self.job_id)
        state = shared.get_task(self.job_id)
        self.assertEqual((state['status'], state['error_kind']), ('interrupted', 'runtime'))
        self.assertIn('Claude Code exited before final result', state['error'])

    async def test_api_retry_quota_survives_deadline_and_health_verification(self):
        retry = {'type': 'system', 'subtype': 'api_retry', 'attempt': 2, 'max_retries': 10,
                 'error_status': 429, 'error': 'rate_limit'}
        request_file = self.directory / 'request.json'
        request = shared.read_json(request_file)
        request['timeout_seconds'] = 0.5
        shared.atomic_json(request_file, request)
        script = f'import time; print({json.dumps(retry)!r}, flush=True); time.sleep(30)'
        with self.fake(script):
            await bridge.run_worker(self.job_id)
        state = shared.get_task(self.job_id)
        self.assertEqual(state['runtime_notice'], 'Claude Code api_retry 2/10: 429 rate_limit')
        self.assertEqual((state['status'], state['timeout_expired'], state['error_kind']),
                         ('cancelled', True, 'quota'))
        local = dict(backend='claude', available=True, availability='ready')
        with patch.object(bridge, 'submit_task', return_value={'job_id': self.job_id}):
            report = await health.verify(local)
            self.assertEqual(report['model_call']['reason'], 'quota')
            with patch.object(shared, 'wait_task', return_value={**state, 'status': 'cancelling'}), \
                 patch.object(bridge, 'cancel_task') as cancel:
                report = await health.verify(local)
                cancel.assert_called_once_with(self.job_id)
        self.assertEqual(report['model_call']['reason'], 'quota')
