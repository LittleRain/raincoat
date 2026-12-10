import json
from pathlib import Path
import sys
import tempfile
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from raincoat_buck import client_config as install

class MigrationTests(unittest.TestCase):
    def test_codex_preserves_other_sections_and_is_idempotent(self):
        old='model = "example"\n[mcp_servers.bitto]\ncommand = "old"\nargs = []\n[mcp_servers.other]\ncommand = "untouched"\n'
        new=install.codex_config(old,'python','/runtime/bridge.py')
        self.assertIn('[mcp_servers.other]\ncommand = "untouched"',new)
        self.assertEqual(new,install.codex_config(new,'python','/runtime/bridge.py'))
    def test_old_and_new_nested_env_tables_do_not_survive_migration(self):
        old='[mcp_servers.bitto]\ncommand="old"\n[mcp_servers.bitto.env]\nFOO="old"\n[mcp_servers."local_agents".env] # old nested environment\nBAR="old"\n[mcp_servers.other.env]\nKEEP="yes"\n'
        new=install.codex_config(old,'python','/runtime/bridge.py')
        self.assertNotIn('FOO=',new);self.assertNotIn('BAR=',new)
        self.assertIn('KEEP="yes"',new)
        self.assertEqual(new,install.codex_config(new,'python','/runtime/bridge.py'))
    def test_dsh_preserves_neighbor_insert_and_is_idempotent(self):
        old='- id: locale\n  config:\n    preference: zh\n- insert:\n    - id: bitto-agent-bridge\n      config:\n        serverName: bitto\n    - id: other\n      config:\n        serverName: unrelated\n'
        new=install.dsh_config(old,'python','/runtime/bridge.py')
        self.assertIn('    - id: other\n      config:\n        serverName: unrelated\n',new)
        self.assertEqual(new,install.dsh_config(new,'python','/runtime/bridge.py'))

    def test_dsh_migrates_an_alias_pointing_to_an_old_buck_module(self):
        old = ('- insert:\n    - id: alias\n      config:\n        serverName: old_alias\n'
               '        args: ["-m", "raincoat_agent_mcp"]\n    - id: keep\n'
               '      config:\n        serverName: keep\n')
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'cordis.patch.yml'
            path.write_text(old, encoding='utf-8')
            report = install.inspect_client('deepseek', path, 'python', ['-m', 'raincoat_buck', 'mcp'])
            self.assertEqual(report['legacy_entries'], ['old_alias'])
            path.write_text(install.dsh_config(old, 'python', ['-m', 'raincoat_buck', 'mcp']), encoding='utf-8')
            self.assertEqual(set(install.read_servers('deepseek', path)), {'buck', 'keep'})

    def test_json_migration_preserves_unrelated_config_and_replaces_buck(self):
        old = {'$schema': 'example.schema.json', 'label': '设置', 'mcpServers': {
            'local_agents': {'command': 'legacy'},
            'bitto': {'command': 'legacy'},
            'buck': {'command': 'old', 'args': ['-m', 'raincoat_buck'], 'disabled': True},
            'other': {'command': 'other', 'args': ['--keep'], 'env': {'KEY': 'value'}},
        }}
        for legacy in ('raincoat_agent_mcp', 'bitto-agent-bridge', 'local-agent-mcp', 'raincoat-agent-mcp', 'raincoat_buck'):
            old['mcpServers'][f'old-{legacy}'] = {'args': [f'/runtime/{legacy}/bridge.py']}
        extra = {'command': 'ignored', 'args': ['ignored'], 'enabled': True}
        new = install.json_mcp_config(json.dumps(old), 'python', ('-m', 'raincoat_buck', 'mcp'), entry_extra=extra)
        self.assertTrue(new.endswith('\n'))
        self.assertIn('设置', new)
        self.assertEqual(json.loads(new), {'$schema': old['$schema'], 'label': old['label'], 'mcpServers': {
            'other': old['mcpServers']['other'],
            'buck': {'command': 'python', 'args': ['-m', 'raincoat_buck', 'mcp'], 'enabled': True},
        }})
        self.assertEqual(new, install.json_mcp_config(new, 'python', ['-m', 'raincoat_buck', 'mcp'], entry_extra=extra))

    def test_json_migration_accepts_empty_and_rejects_invalid_objects(self):
        self.assertIn('buck', json.loads(install.json_mcp_config(' ', 'python', []))['mcpServers'])
        for old in ('null', '[]', '{"mcpServers": []}', '{malformed'):
            with self.subTest(old=old), self.assertRaises(ValueError):
                install.json_mcp_config(old, 'python', [])

    def test_write_with_no_diff_preserves_file_and_skips_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'mcp.json'
            self.assertTrue(install.write_backed_up(path, '{}\n', 'first'))
            before = path.stat()
            self.assertFalse(install.write_backed_up(path, '{}\n', 'second'))
            self.assertEqual(path.stat().st_mtime_ns, before.st_mtime_ns)
            self.assertEqual(path.stat().st_ino, before.st_ino)
            self.assertEqual(list(path.parent.iterdir()), [path])
            self.assertTrue(install.write_backed_up(path, '{"changed": true}\n', 'third'))
            self.assertEqual(path.with_name('mcp.json.before-buck-third').read_text(encoding='utf-8'), '{}\n')
if __name__=='__main__':unittest.main()
