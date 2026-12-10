"""Client configuration migration without dependency on source checkout paths."""
from pathlib import Path
import json
import os
import re
import shutil
import tomllib

# Current registration key, and every key this bridge has used before it.
SERVER_NAME='buck'
LEGACY_SERVER_NAMES=('bitto','local_agents')
LEGACY_ENTRY_IDS=('bitto-agent-bridge','local-agent-mcp','raincoat-agent-mcp')


def is_legacy(name, config):
    entry_ids = (*LEGACY_ENTRY_IDS, 'raincoat_agent_mcp', 'raincoat_buck')
    args = config.get('args', []) if isinstance(config, dict) else []
    return name in LEGACY_SERVER_NAMES or (name != SERVER_NAME and isinstance(args, list) and any(
        isinstance(arg, str) and any(entry_id in arg for entry_id in entry_ids) for arg in args
    ))

def codex_config(text,command,entry):
    args=[entry,'mcp'] if isinstance(entry,str) else entry
    current = tomllib.loads(text).get('mcp_servers', {})
    names='|'.join(re.escape(name) for name in (
        *LEGACY_SERVER_NAMES, SERVER_NAME, *(name for name, item in current.items() if is_legacy(name, item)),
    ))
    # Preserve unrelated services; drop this bridge's older and current registrations.
    text=re.sub(r'^\[mcp_servers\.(?:"(?:'+names+')"|'+names+r')(?:\.[^\]\n]+)?\][ \t]*(?:#[^\n]*)?\n.*?(?=^\[|\Z)','',text,flags=re.M|re.S)
    block='\n[mcp_servers.'+SERVER_NAME+']\ncommand = '+json.dumps(command)+'\nargs = '+json.dumps(args)+'\nstartup_timeout_sec = 20\ntool_timeout_sec = 60\n'
    result=text.rstrip()+'\n'+block
    parsed=tomllib.loads(result)
    for legacy in LEGACY_SERVER_NAMES:assert legacy not in parsed['mcp_servers']
    assert parsed['mcp_servers'][SERVER_NAME]['args']==args
    return result


def dsh_config(text,command,entry):
    args=[entry,'mcp'] if isinstance(entry,str) else entry
    block='    - id: raincoat-buck\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: '+SERVER_NAME+'\n        transport: stdio\n        command: '+json.dumps(command)+'\n        args: '+json.dumps(args)+'\n        failOnStartupError: true\n        reconnect:\n          enabled: true\n          initialDelayMs: 1000\n          maxDelayMs: 30000\n          maxAttempts: 1000\n'
    obsolete_ids = {*LEGACY_ENTRY_IDS, 'raincoat-buck'}
    for entry_id, config in _dsh_entries(text):
        server = config.get('serverName') or entry_id
        if server == SERVER_NAME or is_legacy(server, config):
            obsolete_ids.add(entry_id)
    ids = '|'.join(re.escape(value) for value in sorted(obsolete_ids))
    pattern=r'^    - id: (?:'+ids+r')\n.*?(?=^    - id:|^\S|\Z)'
    if match := re.search(pattern,text,flags=re.M|re.S):
        result=text[:match.start()]+block+re.sub(pattern,'',text[match.end():],flags=re.M|re.S)
    else:result=text.rstrip()+'\n\n- insert:\n'+block
    if len(re.findall(r'^\s+serverName: '+SERVER_NAME+r'$',result,re.M))!=1:
        raise ValueError('Expected a single '+SERVER_NAME+' registration')
    for legacy in LEGACY_SERVER_NAMES:
        if re.search(r'^\s+serverName: '+legacy+r'$',result,re.M):raise ValueError('Old '+legacy+' registration remains')
    return result


def json_mcp_config(text, command, args, *, entry_extra=None):
    data = json.loads(text) if text.strip() else {}
    if not isinstance(data, dict):
        raise ValueError('MCP config must be a JSON object')
    servers = data.setdefault('mcpServers', {})
    if not isinstance(servers, dict):
        raise ValueError('mcpServers must be a JSON object')
    for name, config in list(servers.items()):
        if is_legacy(name, config):
            del servers[name]
    servers[SERVER_NAME] = {**(entry_extra or {}), 'command': command, 'args': list(args)}
    return json.dumps(data, ensure_ascii=False, indent=2) + '\n'


def read_servers(kind, path):
    try:
        content = path.read_text(encoding='utf-8')
    except FileNotFoundError:
        return {}
    if not content.strip():
        return {}
    if kind == 'codex':
        servers = tomllib.loads(content).get('mcp_servers', {})
    elif kind == 'deepseek':
        servers = {config.get('serverName') or entry_id: config for entry_id, config in _dsh_entries(content)}
    else:
        data = json.loads(content)
        if not isinstance(data, dict):
            raise ValueError('MCP config must be a JSON object')
        servers = data.get('mcpServers', {})
    if not isinstance(servers, dict):
        raise ValueError('MCP servers must be an object')
    return servers


def _dsh_entries(text):
    import yaml

    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise ValueError(str(error)) from error
    if data is None:
        return
    if not isinstance(data, list):
        raise ValueError('DeepSeek Harness patches must be a sequence')
    for patch in data:
        if not isinstance(patch, dict) or not isinstance(patch.get('insert'), list):
            continue
        for entry in patch['insert']:
            if (isinstance(entry, dict) and isinstance(entry.get('id'), str)
                    and isinstance(entry.get('config'), dict)):
                yield entry['id'], entry['config']


def inspect_entries(kind, path, servers, expected_command, expected_args):
    legacy = [name for name, config in servers.items() if is_legacy(name, config)]
    report = dict(name=kind, path=str(path), command=None, args=[], legacy_entries=legacy, detail='')
    current = servers.get(SERVER_NAME)
    if SERVER_NAME not in servers:
        return {**report, 'status': 'legacy_entry' if legacy else 'missing'}
    if not isinstance(current, dict):
        return {**report, 'status': 'invalid_config', 'detail': 'buck entry must be an object'}
    command, args = current.get('command'), current.get('args', [])
    if (not isinstance(command, str) or not command or not isinstance(args, list)
            or not all(isinstance(arg, str) for arg in args)):
        return {**report, 'status': 'invalid_config', 'detail': 'buck entry needs a stdio command and string args'}
    transport = current.get('type', current.get('transport'))
    expected_transport = 'stdio' if kind == 'bitto' else None
    exact = (command == expected_command and args == expected_args and current.get('enabled', True)
             and transport in (expected_transport, 'stdio'))
    status = 'legacy_entry' if legacy else 'registered' if exact else 'stale_command'
    return {**report, 'status': status, 'command': command, 'args': args,
            'detail': 'Buck 启动配置与当前安装不符。' if not exact else ''}


def inspect_client(kind, path, expected_command, expected_args):
    try:
        return inspect_entries(kind, path, read_servers(kind, Path(path)), expected_command, expected_args)
    except (OSError, ValueError, TypeError) as error:
        return dict(name=kind, path=str(path), status='invalid_config', command=None, args=[],
                    legacy_entries=[], detail=str(error))


def write_backed_up(path, text, stamp):
    path = Path(path)
    exists = path.exists()
    if exists and path.read_text(encoding='utf-8') == text:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    if exists:
        shutil.copy2(path, path.with_name(path.name + '.before-buck-' + stamp))
    temp = path.with_name(path.name + '.tmp-' + stamp)
    with open(temp, 'x', encoding='utf-8', opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
        f.write(text)
    try:
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)
    return True
