import io
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from raincoat_buck import __version__, agy, cli, client_config, dependencies, gpt, health, management, shared, updates, workbuddy


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(Path, 'home', return_value=self.home))
        self.enterContext(patch.object(shared, 'STATE', self.home / 'state'))
        self.agy_binary = self.enterContext(patch.object(dependencies, 'agy_binary', return_value=None))
        self.claude_binary = self.enterContext(patch.object(dependencies, 'claude_binary', return_value=None))
        self.enterContext(patch.object(management, '_check_install'))

    def put(self, relative, text):
        path = self.home / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')
        return path

    def check(self, client='auto'):
        return {row['name']: row for row in management.setup(client=client, check=True)['clients']}

    def test_all_six_client_formats_migrate_with_one_backup_and_keep_other_servers(self):
        old_json = json.dumps({'$schema': 'local.schema.json', 'mcpServers': {
            'local_agents': {'command': 'old'}, 'other': {'command': 'other-tool'}}})
        paths = {
            'agy': self.put('.gemini/config/mcp_config.json', old_json),
            'bitto': self.put('.bitto/mcp.json', old_json),
            'workbuddy': self.put('.workbuddy/mcp.json', old_json),
            'claude': self.put('.claude.json', old_json),
            'codex': self.put('.codex/config.toml', '[mcp_servers.bitto]\ncommand = "old"\n'
                              '[mcp_servers.other]\ncommand = "other-tool"\n'),
            'deepseek': self.put('.dsh/profiles/desktop/cordis.patch.yml',
                                 '- insert:\n    - id: raincoat-agent-mcp\n      config:\n        serverName: local_agents\n'
                                 '    - id: other\n      config:\n        serverName: other\n        command: other-tool\n'),
        }
        self.assertEqual({row['status'] for row in self.check().values()}, {'legacy_entry'})
        updated = management.setup(apply=True)
        unchanged = management.setup(apply=True)
        self.assertEqual(set(updated['updated_files']), {str(path) for path in paths.values()})
        self.assertIn('请先退出 Claude Code 再重载', updated['next'])
        self.assertEqual(set(unchanged['unchanged_files']), set(updated['updated_files']))
        self.assertEqual({row['status'] for row in self.check().values()}, {'registered'})
        for client, path in paths.items():
            with self.subTest(client=client):
                servers = client_config.read_servers(client, path)
                self.assertEqual(set(servers), {'buck', 'other'})
                self.assertEqual(servers['other']['command'], 'other-tool')
                self.assertEqual(servers['buck']['args'], management.DEFAULT_ARGS)
                self.assertEqual(len(list(path.parent.glob(path.name + '.before-buck-*'))), 1)
        config = json.loads(paths['bitto'].read_text(encoding='utf-8'))
        self.assertEqual(config['mcpServers']['buck']['type'], 'stdio')
        self.assertEqual(config['$schema'], 'local.schema.json')

    def test_claude_prefers_cli_and_skips_second_migration(self):
        self.claude_binary.return_value = '/fixture/claude'
        path = self.put('.claude.json', '{"mcpServers":{"bitto":{"command":"old"},"local_agents":{"command":"old"}}}')
        commands = []

        def fake(binary, action, scope, user, name, *args):
            self.assertEqual((binary, scope, user), ('/fixture/claude', '--scope', 'user'))
            commands.append((action, name))
            data = json.loads(path.read_text(encoding='utf-8'))
            if action == 'add-json':
                data['mcpServers'][name] = json.loads(args[0])
            else:
                data['mcpServers'].pop(name)
            path.write_text(json.dumps(data), encoding='utf-8')
            return subprocess.CompletedProcess([], 0, '', '')

        with patch.object(management, '_claude_mcp', side_effect=fake):
            result = management.setup('claude', apply=True)
            again = management.setup('claude', apply=True)
        self.assertEqual(result['updated_files'], [str(path)])
        self.assertEqual(again['unchanged_files'], [str(path)])
        self.assertEqual(commands, [('add-json', 'buck'), ('remove', 'bitto'), ('remove', 'local_agents')])
        self.assertFalse(list(self.home.glob('*.before-buck-*')))

    def test_claude_get_user_registration_and_agy_binary_discovery(self):
        self.claude_binary.return_value = '/fixture/claude'
        self.agy_binary.return_value = '/fixture/agy'
        with patch.object(management, '_claude_mcp', side_effect=[
            subprocess.CompletedProcess([], 1, '', 'MCP server not found'),
            subprocess.CompletedProcess([], 1, '', 'MCP server not found'),
            subprocess.CompletedProcess([], 0, f'buck:\n  Scope: User config\n  Type: stdio\n'
                                        f'  Command: {sys.executable}\n  Args: -m raincoat_buck mcp\n', ''),
        ]):
            rows = self.check()
        self.assertEqual(rows['claude']['status'], 'registered')
        self.assertEqual(rows['agy']['status'], 'missing')
        self.assertEqual(rows['bitto']['status'], 'uninstalled')
        self.assertFalse((self.home / '.gemini').exists())
        self.assertFalse((self.home / '.claude.json').exists())

    def test_custom_path_is_normalized_deduplicated_and_can_be_ignored(self):
        file = self.put('custom/mcp.json', '{"mcpServers":{"other":{"command":"keep"}}}')
        self.assertEqual(management.setup('generic', output=str(file))['config']['mcpServers']['other']['command'], 'keep')
        first = management.setup('generic', config_file=str(file), apply=True)
        stamp = dependencies.runtime_file().stat().st_mtime_ns
        second = management.setup('generic', output=str(file.parent / '..' / 'custom/mcp.json'), apply=True)
        self.assertEqual(first['updated_files'], [str(file)])
        self.assertEqual(second['unchanged_files'], [str(file)])
        self.assertEqual(dependencies.settings()['custom_clients'], [str(file)])
        self.assertEqual(dependencies.runtime_file().stat().st_mtime_ns, stamp)
        self.assertEqual(len(list(file.parent.glob('*.before-buck-*'))), 1)

        management.setup(ignore_client=str(file))
        self.assertEqual(self.check('generic')[str(file)]['status'], 'ignored')
        self.assertEqual(management.doctor_clients('generic')['clients'], [])
        file.write_text('{broken', encoding='utf-8')
        management.setup(unignore_client=str(file))
        self.assertEqual(self.check('generic')[str(file)]['status'], 'invalid_config')
        self.assertEqual(file.read_text(encoding='utf-8'), '{broken')

    def test_check_and_pending_report_stale_registration_without_writing(self):
        path = self.put('.bitto/mcp.json', '{"mcpServers":{"buck":{"command":"/gone","args":["mcp"]}}}')
        before = path.stat().st_mtime_ns
        result = self.check('bitto')['bitto']
        self.assertEqual((result['status'], result['command']), ('stale_command', '/gone'))
        pending, = management.pending_integrations()
        self.assertEqual((pending['name'], pending['action']), ('bitto', 'sync_client'))
        with patch.object(updates, 'check_update', return_value={'update_available': False}):
            self.assertEqual(updates.update(check=True)['pending_integrations'], [pending])
        self.assertEqual(path.stat().st_mtime_ns, before)

    def test_doctor_clients_performs_actual_stdio_initialize_and_tool_listing(self):
        script = self.put('fake_server.py', '''import os
from mcp.server.fastmcp import FastMCP
assert os.environ["BUCK_TEST_MCP"] == "enabled"
server = FastMCP("fixture")
def response():
    return {}
for name in ''' + repr(sorted(management.REQUIRED_MCP_TOOLS)) + ''':
    server.add_tool(response, name=name)
server.run(transport="stdio")
''')
        path = self.put('fixture.json', json.dumps({'mcpServers': {'buck': {
            'command': sys.executable, 'args': [str(script)], 'env': {'BUCK_TEST_MCP': 'enabled'},
        }}}))
        dependencies.save_settings(custom_clients=[str(path)])
        report = management.doctor_clients(client='generic')
        self.assertTrue(report['healthy'], report)
        result, = report['clients']
        self.assertEqual(result['tool_count'], len(management.REQUIRED_MCP_TOOLS))
        self.assertEqual(result['command'], sys.executable)
        self.assertNotIn('env', result)

        script.write_text(script.read_text(encoding='utf-8').replace("'agent_list_tasks', ", ''), encoding='utf-8')
        bad = management.doctor_clients(client='generic')
        self.assertFalse(bad['healthy'])
        self.assertIn('agent_list_tasks', bad['clients'][0]['error'])

    def test_init_and_sync_allow_partial_install_and_only_rewrite_changed_clients(self):
        self.put('.bitto/mcp.json', '{}')
        local = {backend: dict(backend=backend, availability='not_installed', available=False)
                 for backend in management.BACKENDS}
        local['gpt'].update(availability='ready', available=True, codex='/fixture/codex')
        with patch.object(management, 'probe_backend', side_effect=lambda name, **_: local[name]), \
             patch.object(management, 'doctor_clients', return_value={'healthy': True, 'clients': []}) as doctor:
            preview = management.init()
            self.assertTrue(preview['healthy'])
            self.assertFalse(preview['apply'])
            self.assertFalse(dependencies.runtime_file().exists())
            self.assertEqual(preview['actions_needed'], [{'action': 'sync_client', 'client': 'bitto'}])
            doctor.assert_not_called()
            applied = management.init(yes=True)
            sync = management.sync(apply=True)
        self.assertTrue(applied['healthy'])
        self.assertEqual(applied['actions_needed'], [{'action': 'restart_client', 'client': 'bitto'}])
        self.assertEqual(dependencies.settings()['codex'], '/fixture/codex')
        self.assertEqual(applied['updated_files'], sync['unchanged_files'])
        self.assertEqual(sync['updated_files'], [])
        self.assertEqual(len(list((self.home / '.bitto').glob('*.before-buck-*'))), 1)
        row = next(row for row in sync['matrix']['rows'] if row['consumer'] == 'bitto' and row['provider'] == 'gpt')
        self.assertTrue(row['ready'])
        self.assertEqual(sync['matrix']['providers']['agy']['local_availability'], 'not_installed')

    def test_sync_verifies_only_new_or_stale_ready_providers_unless_forced(self):
        now = time.time()
        local = {name: {'backend': name, 'availability': 'ready', 'available': True} for name in management.BACKENDS}
        local['bitto'].update(availability='not_installed', available=False)
        local['workbuddy'].update(availability='missing_dependencies', available=False)
        for backend, checked_at in [('gpt', now - 1), ('agy', now - health.CHECK_TTL_SECONDS - 2)]:
            shared.atomic_json(health._check_file(backend), dict(status='passed', checked_at=checked_at,
                                                               requested_model=None, version=__version__))
        verify = AsyncMock(return_value={})
        with patch.object(management, 'probe_backend', side_effect=lambda name, **_: local[name]), \
             patch.object(health, 'verify_backends', verify):
            management.sync(verify=True)
            self.assertEqual(set(verify.await_args.args[0]), {'agy', 'claude'})
            management.sync(verify=True, only_changed_verify=False)
            self.assertEqual(set(verify.await_args.args[0]), {'gpt', 'agy', 'claude'})

    def test_sync_installs_missing_workbuddy_helper_only_when_app_and_node_exist(self):
        local = {name: {'backend': name, 'availability': 'not_installed', 'available': False}
                 for name in management.BACKENDS}
        local['workbuddy'].update(installed=True, availability='missing_dependencies', node={
            'available': True, 'path': '/fixture/node',
        })

        def install():
            local['workbuddy'].update(availability='ready', available=True, credential_helper='/fixture/helper')

        with patch.object(management, 'probe_backend', side_effect=lambda name, **_: local[name]), \
             patch.object(dependencies, 'install_workbuddy_helper', side_effect=install) as helper:
            management.sync()
            helper.assert_not_called()
            self.assertTrue(management.sync(apply=True)['healthy'])
            helper.assert_called_once()
            management.sync(apply=True)
            helper.assert_called_once()

    def test_cli_management_routes_init_sync_and_doctor(self):
        commands = [
            (['init', '--yes'], 'init', dict(yes=True, verify=False, dsh_profile='desktop')),
            (['sync', '--all-verify', '--client', 'agy'], 'sync',
             dict(apply=False, verify=True, only_changed_verify=False, dsh_profile='desktop', client='agy')),
            (['doctor', '--clients', '--client', 'claude'], 'doctor',
             dict(backend='all', install_deps=False, verify=False, clients=True, client='claude',
                  dsh_profile='desktop', matrix=False, confirm=False)),
        ]
        for argv, method, expected in commands:
            with self.subTest(argv=argv), patch.object(sys, 'argv', ['buck', *argv]), \
                 patch.object(sys, 'stdout', io.StringIO()), \
                 patch.object(management, method, return_value={'healthy': True}) as invoke:
                cli.main()
                invoke.assert_called_once_with(**expected)


class ProviderTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(Path, 'home', return_value=self.root))
        self.enterContext(patch.object(shared, 'STATE', self.root))

    def test_compatibility_failure_blocks_backend_and_reports_exact_missing_flag(self):
        with patch.object(dependencies, 'codex_binary', return_value='/fixture/codex'), \
             patch.object(subprocess, 'run', side_effect=[
                 subprocess.CompletedProcess([], 0, 'codex-cli 2.0', ''),
                 subprocess.CompletedProcess([], 0, '--json --ignore-user-config --sandbox-events', ''),
             ]) as run:
            report = management.probe_backend('gpt')
        self.assertFalse(report['available'])
        self.assertEqual(report['runtime_version'], 'codex-cli 2.0')
        self.assertEqual(report['availability'], 'incompatible_agent_version')
        self.assertEqual(report['contract_missing'], ['--sandbox'])
        self.assertEqual([call.args[0][-1] for call in run.mock_calls], ['--version', '--help'])
        self.assertEqual({call.kwargs['timeout'] for call in run.mock_calls}, {5})

    def test_upstream_version_change_invalidates_previous_model_success(self):
        shared.atomic_json(health._check_file('gpt'), dict(status='passed', checked_at=time.time(),
                                                          version=__version__, runtime_version='1.0'))
        local = {'available': True, 'backend': 'gpt', 'availability': 'ready', 'runtime_version': '2.0'}
        cached = health.with_cached_check(local)['model_call']
        self.assertEqual((cached['status'], cached['stale_reason']), ('stale', 'agent_upgraded'))
        self.assertEqual((cached['previous_runtime_version'], cached['current_runtime_version']), ('1.0', '2.0'))
        with patch.object(gpt, 'runtime_version', return_value='2.0'), \
             patch.object(dependencies, 'agy_binary', return_value=None), \
             patch.object(dependencies, 'claude_binary', return_value=None):
            pending, = management.pending_integrations()
        self.assertEqual(pending['backend'], 'gpt')
        self.assertEqual(pending['action'], 'verify_backend')

    def test_agy_model_cache_uses_runtime_version_and_ttl(self):
        def result(id):
            return subprocess.CompletedProcess([], 0, f'ID\tName\n{id}\tGemini {id}\nignored\n', '')

        with patch.object(dependencies, 'agy_binary', return_value='/fixture/agy'), \
             patch.object(subprocess, 'run', side_effect=[result('one'), result('two'), result('three'),
                                                        subprocess.TimeoutExpired('agy', 5)]) as run, \
             patch.object(agy.time, 'time', return_value=1000) as clock:
            self.assertEqual(agy.models(version='1')[0]['id'], 'one')
            self.assertEqual(agy.models(version='1')[0]['id'], 'one')
            self.assertEqual(run.call_count, 1)
            self.assertEqual(agy.models(version='2')[0]['id'], 'two')
            clock.return_value += agy.MODEL_CACHE_TTL
            self.assertEqual(agy.models(version='2')[0]['id'], 'three')
            self.assertEqual(agy.models(version='3'), [])

    def test_workbuddy_models_are_summarized_and_pinned_to_official_availability(self):
        models = [{'id': name, 'name': name, 'available': name != 'overridden'}
                  for name in ['text', 'overridden', 'image-preview', 'completion'] + [f'model-{i}' for i in range(12)]]
        with patch.object(workbuddy, 'status', return_value={'installed': True, 'models': models}), \
             patch.object(workbuddy, 'contract_probe', return_value={'ok': True, 'missing': []}), \
             patch.object(dependencies, 'node_check', return_value={'available': True}), \
             patch.object(dependencies, 'helper_path', return_value='/fixture/helper'):
            short = management.probe_backend('workbuddy')
            full = management.probe_backend('workbuddy', include_models=True)
        self.assertEqual(short['model_count'], len(models))
        self.assertEqual(short['available_model_count'], len(models) - 1)
        self.assertEqual(len(short['recommended_models']), 8)
        self.assertEqual(short['recommended_models'][1]['id'], 'model-0')
        self.assertNotIn('models', short)
        self.assertEqual(full['models'], models)
        self.assertEqual(full['capabilities']['write_granularity'], 'tool_allowlist')

    def test_workbuddy_versions_include_the_helper_and_contract_checks_both_files(self):
        mac_app = self.root / 'WorkBuddy.app'
        contents = mac_app / 'Contents'
        contents.mkdir(parents=True)
        (contents / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString': '2.1'}))
        with patch.object(workbuddy, 'app_root', return_value=mac_app), patch.object(sys, 'platform', 'darwin'), \
             patch.object(dependencies, 'helper_path', return_value=None):
            self.assertEqual(workbuddy.runtime_version(), f'2.1+helper.{dependencies.HELPER_VERSION}')
            self.assertEqual(workbuddy.contract_probe(), {'ok': False, 'missing': ['app.asar', 'credential_helper']})
        windows = self.root / 'windows'
        shared.atomic_json(windows / 'resources/package.json', {'version': '3.2'})
        (windows / 'resources/app.asar').touch()
        helper = self.root / 'fixture-helper'
        helper.touch()
        with patch.object(workbuddy, 'app_root', return_value=windows), patch.object(sys, 'platform', 'win32'), \
             patch.object(dependencies, 'helper_path', return_value=str(helper)), \
             patch.object(workbuddy, 'node_binary', return_value=None):
            self.assertEqual(workbuddy.runtime_version(), f'3.2+helper.{dependencies.HELPER_VERSION}')
            self.assertEqual(workbuddy.contract_probe(), {'ok': True, 'missing': []})
