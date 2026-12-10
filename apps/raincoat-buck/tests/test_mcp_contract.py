import json
from pathlib import Path
import sys
import tempfile
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[1]
MAIN_TOOLS = {
    'agent_status', 'agent_submit_task', 'agent_wait_task', 'agent_cancel_task',
    'agent_respond_permission', 'agent_list_tasks',
}
LEGACY_TOOLS = {
    'agent_get_task', 'bitto_status', 'bitto_submit_task', 'bitto_get_task',
    'bitto_cancel_task', 'bitto_respond_permission',
}


def server(state, **env):
    return StdioServerParameters(
        command=sys.executable,
        args=['-m', 'raincoat_buck', 'mcp'],
        env={
            'PYTHONPATH': str(ROOT / 'src'),
            'LOCAL_AGENT_MCP_STATE_DIR': str(state),
            'LOCAL_AGENT_MCP_LEGACY_TOOLS': '0',
            'PYTHONDONTWRITEBYTECODE': '1',
            'BUCK_AGY': str(Path(state) / 'missing-agy'),
            'BUCK_CLAUDE': str(Path(state) / 'missing-claude'),
            'BUCK_CODEX': str(Path(state) / 'missing-codex'),
            'WORKBUDDY_APP': str(Path(state) / 'missing-workbuddy'),
            **env,
        },
    )

def tool_value(result):
    return result.structuredContent or json.loads(result.content[0].text)


class ContractTests(unittest.IsolatedAsyncioTestCase):
    async def test_default_tools_and_zero_second_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_id = 'a' * 32
            job = Path(tmp) / 'jobs' / job_id
            job.mkdir(parents=True)
            (job / 'state.json').write_text(json.dumps({
                'job_id': job_id, 'status': 'succeeded', 'text': 'historic result',
                'tool_calls': [{'id': 'large', 'result': 'x' * 1000}],
            }), encoding='utf-8')
            async with stdio_client(server(tmp)) as (reader, writer), ClientSession(reader, writer) as session:
                initialized = await session.initialize()
                self.assertIn('显式指定 backend', initialized.instructions)
                self.assertIn('默认禁止递归派活', initialized.instructions)
                tools = {tool.name: tool for tool in (await session.list_tools()).tools}
                self.assertEqual(set(tools), MAIN_TOOLS)
                properties = tools['agent_submit_task'].inputSchema['properties']
                self.assertTrue({'resume_from_job_id', 'wait_seconds', 'sandbox', 'allow_delegation', 'network'} <= properties.keys())
                self.assertEqual(set(tools['agent_list_tasks'].inputSchema['properties']),
                                 {'status', 'backend', 'parent_job_id', 'limit'})
                self.assertTrue({'verify', 'include_models'} <= tools['agent_status'].inputSchema['properties'].keys())
                result = await session.call_tool('agent_wait_task', {'job_id': job_id, 'timeout_seconds': 0})
                self.assertFalse(result.isError, result.content)
                state = tool_value(result)
                self.assertEqual((state['backend'], state['text']), ('bitto', 'historic result'))
                self.assertEqual(state['wait_transport'], 'snapshot')
                self.assertNotIn('tool_calls', state)
                self.assertEqual(state['tool_call_count'], 1)
                self.assertEqual(Path(state['result_path']), job / 'state.json')
                detailed = tool_value(await session.call_tool('agent_wait_task', {
                    'job_id': job_id, 'timeout_seconds': 0, 'include_details': True,
                }))
                self.assertEqual(detailed['tool_calls'][0]['id'], 'large')
                listed = await session.call_tool('agent_list_tasks', {'status': 'terminal', 'backend': 'bitto'})
                self.assertFalse(listed.isError, listed.content)
                listing = tool_value(listed)
                self.assertEqual(listing['total_matched'], 1)
                self.assertEqual(listing['tasks'][0]['job_id'], job_id)
                self.assertEqual(listing['tasks'][0]['status'], 'succeeded')

    async def test_compatibility_mode_exposes_existing_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            params = server(tmp, LOCAL_AGENT_MCP_LEGACY_TOOLS='1')
            async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as session:
                await session.initialize()
                tools = {tool.name for tool in (await session.list_tools()).tools}
                self.assertEqual(tools, MAIN_TOOLS | LEGACY_TOOLS)

    async def test_status_lists_backends_without_requiring_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            async with stdio_client(server(tmp)) as (reader, writer), ClientSession(reader, writer) as session:
                await session.initialize()
                result = await session.call_tool('agent_status', {})
                self.assertFalse(result.isError, result.content)
                reports = tool_value(result)
                self.assertEqual(set(reports['backends']), {'bitto', 'workbuddy', 'gpt', 'agy', 'claude'})
                self.assertIn('pending_integrations', reports)
                claude = reports['backends']['claude']
                self.assertEqual(claude['capabilities']['isolation'], 'strict_empty_mcp')
                self.assertTrue(claude['capabilities']['supports_resume'])
                self.assertTrue(claude['models_omitted'])
                self.assertNotIn('models', claude)
                expanded = tool_value(await session.call_tool('agent_status', {'backend': 'claude', 'include_models': True}))
                self.assertEqual([model['id'] for model in expanded['models']], ['opus', 'sonnet', 'haiku'])

    @unittest.skipUnless(sys.platform == 'darwin', 'Fixture uses a POSIX executable script')
    async def test_model_verification_runs_the_worker_and_updates_passive_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            fake_codex = root / 'codex'
            fake_codex.write_text(f'#!{sys.executable}\n' + '''
import json
import sys

if sys.argv[1:] == ['--version']:
    print('codex-cli 1.2.3')
    raise SystemExit(0)
if sys.argv[1:] == ['exec', '--help']:
    print('--json --ignore-user-config --sandbox')
    raise SystemExit(0)
if sys.argv[1:3] == ['login', 'status']:
    print('Logged in using ChatGPT')
    raise SystemExit(0)
assert sys.argv[1] == 'exec'
assert sys.argv[sys.argv.index('--sandbox') + 1] == 'read-only'
assert 'BUCK_MODEL_OK' in sys.stdin.read()
for event in [
    {'type': 'turn.started'},
    {'type': 'error', 'message': 'Reconnecting... 2/5 (Connection reset by peer)'},
    {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': 'BUCK_MODEL_OK'}},
    {'type': 'turn.completed', 'usage': {}},
]:
    print(json.dumps(event), flush=True)
''', encoding='utf-8')
            fake_codex.chmod(0o700)
            params = server(root, BUCK_CODEX=str(fake_codex), RAINCOAT_BUCK_STATE_DIR=str(root))
            async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as session:
                await session.initialize()

                async def check(**args):
                    result = await session.call_tool('agent_status', {'backend': 'codex', **args})
                    self.assertFalse(result.isError, result.content)
                    return tool_value(result)

                local = await check()
                self.assertEqual(local['availability'], 'unverified')
                self.assertEqual(local['model_call']['status'], 'not_checked')
                self.assertFalse((root / 'jobs').exists())
                live = await check(verify=True)
                self.assertEqual(live['availability'], 'ready')
                self.assertEqual(live['model_call']['status'], 'passed')
                self.assertEqual(live['model_call']['runtime_version'], 'codex-cli 1.2.3')
                self.assertEqual((await check())['model_call'], live['model_call'])

    @unittest.skipUnless(sys.platform == 'darwin', 'Fixture uses a POSIX executable script')
    async def test_codex_job_resumes_with_the_same_session_and_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            fake_codex = root / 'codex'
            fake_codex.write_text(f'#!{sys.executable}\n' + """
import json
import sys

args = sys.argv[1:]
thread_id = '12345678-1234-1234-1234-123456789abc'
assert args[0] == 'exec'
prompt = sys.stdin.read()
details = {
    'prompt': prompt,
    'cwd': args[args.index('--cd') + 1],
    'sandbox': args[args.index('--sandbox') + 1],
    'resume': args[args.index('resume') + 1] if 'resume' in args else None,
    'network_config': args[args.index('-c') + 1],
}
for event in [
    {'type': 'thread.started', 'thread_id': thread_id},
    {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': json.dumps(details)}},
    {'type': 'turn.completed', 'usage': {}},
]:
    print(json.dumps(event), flush=True)
""", encoding='utf-8')
            fake_codex.chmod(0o700)
            params = server(root, BUCK_CODEX=str(fake_codex))
            async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as session:
                await session.initialize()

                async def call(tool, **args):
                    result = await session.call_tool(tool, args)
                    self.assertFalse(result.isError, result.content)
                    return tool_value(result)

                started = await call('agent_submit_task', backend='codex', prompt='check',
                                     cwd=str(root), sandbox='workspace-write', network=False,
                                     allow_delegation=True, wait_seconds=0)
                first = await call('agent_wait_task', job_id=started['job_id'], timeout_seconds=8)
                self.assertEqual(first['status'], 'succeeded', first)
                self.assertIsNone(json.loads(first['text'])['resume'])
                self.assertIs(first['network_effective'], False)

                rejected = await session.call_tool('agent_submit_task', {
                    'resume_from_job_id': first['job_id'], 'prompt': 'expand permissions',
                    'network': True,
                })
                self.assertTrue(rejected.isError, rejected)
                self.assertEqual(len(list((root / 'jobs').iterdir())), 1)

                resumed = await call('agent_submit_task', resume_from_job_id=first['job_id'],
                                     prompt='follow up', wait_seconds=0)
                self.assertNotEqual(resumed['job_id'], first['job_id'])
                result = await call('agent_wait_task', job_id=resumed['job_id'], timeout_seconds=8)
                self.assertEqual(result['status'], 'succeeded', result)
                self.assertEqual(json.loads(result['text']), {
                    'prompt': 'follow up', 'cwd': str(root),
                    'sandbox': 'workspace-write', 'resume': first['session_id'],
                    'network_config': 'sandbox_workspace_write.network_access=false',
                })
                self.assertIs(result['network_effective'], False)
                self.assertTrue(result['allow_delegation'])
