"""Client setup, synchronization and local runtime diagnostics."""
import asyncio
from dataclasses import dataclass
from datetime import datetime
import importlib
import importlib.metadata
import json
from pathlib import Path
import platform
import re
import shlex
import subprocess
import sys

from . import __version__, client_config, dependencies, shared

BACKENDS = ('bitto', 'workbuddy', 'gpt', 'agy', 'claude')
CLIENTS = ('codex', 'deepseek', 'workbuddy', 'agy', 'bitto', 'claude')
CLIENT_CHOICES = ('auto', *CLIENTS, 'generic', 'all')
DEFAULT_ARGS = shared.buck_mcp_entry()['args']
REQUIRED_MCP_TOOLS = {'agent_status', 'agent_submit_task', 'agent_wait_task',
                      'agent_list_tasks', 'agent_cancel_task'}
CAPABILITIES = {
    'bitto': ('interactive_permission', 'none', 'backend_managed'),
    'workbuddy': ('tool_allowlist', 'strict_empty_mcp', 'backend_managed'),
    'gpt': ('sandbox_workspace', 'ignore_user_config', 'enabled'),
    'agy': ('sandbox_workspace', 'mcp_denied', 'restricted'),
    'claude': ('sandbox_workspace', 'strict_empty_mcp', 'restricted'),
}


def canonical_backend(backend):
    if backend == 'codex':
        return 'gpt'
    if backend not in BACKENDS:
        raise ValueError('backend must be bitto, workbuddy, gpt, agy, claude or codex')
    return backend


def _runtime(backend):
    return importlib.import_module(f'.{backend}', package=__package__)


def _capabilities(backend):
    write, isolation, network = CAPABILITIES[backend]
    return dict(supports_read_only=write == 'sandbox_workspace', write_granularity=write,
                isolation=isolation, network_in_sandbox=network, supports_resume=True,
                supports_interactive_permission=backend == 'bitto', desktop_task_visible=backend == 'bitto')


def _model_summary(backend, models, include_models):
    available = [model for model in models if model.get('available', True)]
    recommended = available
    if backend == 'workbuddy':
        excluded = re.compile(r'experimental|preview|completion|embedding|rerank|vision|image|video|\bedit\b|实验|补全|图像|视频', re.I)
        recommended = [row for row in available if not excluded.search(f"{row['id']} {row['name']}")]
    summary = {'model_count': len(models), 'recommended_models': recommended[:8]}
    if backend == 'workbuddy':
        summary['available_model_count'] = len(available)
    return {**summary, **({'models': models} if include_models else {'models_omitted': True})}


def probe_backend(backend, include_models=False, *, discover_models=True):
    """Inspect compatibility and local readiness without making model calls."""
    backend = canonical_backend(backend)
    runtime = _runtime(backend)
    capability = _capabilities(backend)
    result = dict(backend=backend, capabilities=capability, supports_read_only=capability['supports_read_only'],
                  desktop_task_visible=capability['desktop_task_visible'], login_status='unknown',
                  authentication_checked=False, available=False, runtime_version=None)
    if backend == 'bitto':
        contract = runtime.contract_probe()
        installed = contract['ok'] or runtime.BITTO.is_dir() or Path('/Applications/Bitto.app').is_dir()
        result.update(installed=installed, runtime='existing Bitto local sidecar')
        if not installed:
            return {**result, 'availability': 'not_installed', 'error': contract.get('error')}
        if not contract['ok']:
            return _incompatible(result, contract)
        result['ws_url'] = contract['ws_url']
        try:
            runtime.token()
        except (OSError, ValueError, RuntimeError) as error:
            return {**result, 'availability': 'login_required', 'error': str(error)}
        try:
            result['default_model'] = runtime.settings_model()
        except (OSError, ValueError):
            result['default_model'] = None
        return {**result, 'available': True, 'availability': 'ready',
                'note': '检测到本地运行时和凭证，登录有效性在提交时验证。'}

    result.update(runtime.status())
    if backend == 'workbuddy':
        models = result.pop('models', [])
        result.update(_model_summary(backend, models, include_models),
                      node=dependencies.node_check(), credential_helper=dependencies.helper_path())
    elif backend in {'agy', 'claude'}:
        result.update(_model_summary(backend, runtime.models() if backend == 'claude' else [], include_models))
    if not result['installed']:
        return {**result, 'availability': 'not_installed'}
    result['runtime_version'] = runtime.runtime_version()
    if backend == 'workbuddy' and not (result['node']['available'] and result['credential_helper']):
        return {**result, 'availability': 'missing_dependencies',
                'next': '运行 buck doctor --backend workbuddy --install-deps 安装辅助模块。'}
    contract = runtime.contract_probe()
    if not contract['ok']:
        return _incompatible(result, contract)
    if backend in {'gpt', 'claude'}:
        auth = runtime.authentication()
        result.update(auth, authentication_checked=True,
                      login_status='verified' if auth['authenticated'] else 'unverified')
        if not auth['authenticated']:
            from .health import LOGIN_HINTS

            return {**result, 'availability': 'login_required', 'next': LOGIN_HINTS[backend]}
    elif backend == 'agy':
        if discover_models:
            result.update(_model_summary(backend, runtime.models(version=result['runtime_version']), include_models))
        result.update(authenticated=None, next='在终端运行 agy 完成登录。')
    elif result.get('model_catalog_error'):
        return {**result, 'availability': 'model_catalog_unavailable'}
    return {**result, 'available': True, 'availability': 'ready'}


def _incompatible(report, contract):
    return {**report, 'availability': 'incompatible_agent_version', 'contract_missing': contract['missing'],
            'next': '升级 Buck 以匹配后端版本。'}


@dataclass(frozen=True)
class Client:
    name: str
    path: Path
    installed: bool
    binary: str | None = None

    @property
    def kind(self):
        return self.name if self.name in CLIENTS else 'generic'


def _clients(dsh_profile):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', dsh_profile):
        raise ValueError('Invalid DeepSeek Harness profile name')
    home = Path.home()
    agy = dependencies.agy_binary()
    claude = dependencies.claude_binary()
    claude_config = home / '.claude.json'
    for name, relative in (
        ('codex', '.codex/config.toml'), ('deepseek', f'.dsh/profiles/{dsh_profile}/cordis.patch.yml'),
        ('workbuddy', '.workbuddy/mcp.json'), ('agy', '.gemini/config/mcp_config.json'),
        ('bitto', '.bitto/mcp.json'),
    ):
        path = home / relative
        yield Client(name, path, path.parent.is_dir() or (name == 'agy' and bool(agy)))
    yield Client('claude', claude_config, bool(claude) or claude_config.is_file(), claude)
    for path in _custom_paths():
        yield Client(str(path), path, True)


def _custom_paths():
    return list(dict.fromkeys(Path(value).expanduser().resolve() for value in
                              dependencies.settings().get('custom_clients', [])))


def _selected(client, dsh_profile):
    if client not in CLIENT_CHOICES:
        raise ValueError(f'Unknown client: {client}')
    return [target for target in _clients(dsh_profile)
            if client in {'auto', 'all', target.name, target.kind}]


def _ignored():
    return set(dependencies.settings().get('ignored_clients', []))


def _ignored_target(target, ignored):
    return target.name in ignored or (target.kind == 'generic' and 'generic' in ignored)


def _claude_mcp(binary, *args):
    return subprocess.run([binary, 'mcp', *args], capture_output=True, text=True, timeout=10)


def _claude_get(target, name):
    result = _claude_mcp(target.binary, 'get', name)
    if result.returncode:
        output = (result.stdout or '') + (result.stderr or '')
        if not output.strip() or _claude_missing(output):
            return None
        raise RuntimeError(output.strip())
    output = result.stdout or ''
    try:
        item = json.loads(output)
    except ValueError:
        fields = dict(re.findall(r'^\s*(Scope|Type|Command|Args):[ \t]*(.*?)\s*$', output, re.M))
        if not fields.get('Command') or 'user' not in fields.get('Scope', '').lower():
            return None
        return {'command': fields['Command'], 'args': shlex.split(fields.get('Args', '')), 'type': fields.get('Type')}
    if isinstance(item, dict) and item.get('scope', 'user') == 'user':
        return item
    return None


def _claude_missing(message):
    return bool(re.search(r'not found|no mcp server|does not exist|unknown server', message, re.I))


def _client_report(target, ignored, *, force=False):
    if _ignored_target(target, ignored):
        status = 'ignored'
    elif not target.installed and not force:
        status = 'uninstalled'
    else:
        report = client_config.inspect_client(target.kind, target.path, sys.executable, DEFAULT_ARGS)
        if target.binary and not target.path.is_file():
            try:
                entries = {name: item for name in (*client_config.LEGACY_SERVER_NAMES, 'buck')
                           if (item := _claude_get(target, name)) is not None}
                report = client_config.inspect_entries(target.kind, target.path, entries, sys.executable, DEFAULT_ARGS)
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                report.update(status='invalid_config', detail=str(error))
        return {**report, 'name': target.name}
    return dict(name=target.name, path=str(target.path), status=status, command=None,
                args=[], legacy_entries=[], detail='')


def _check_clients(client, dsh_profile):
    ignored = _ignored()
    return [_client_report(target, ignored) for target in _selected(client, dsh_profile)]


def _check_install():
    try:
        installed = Path(importlib.metadata.distribution('raincoat-buck').locate_file(
            'raincoat_buck/management.py')).resolve()
        if installed == Path(__file__).resolve():
            return
    except importlib.metadata.PackageNotFoundError:
        pass
    raise RuntimeError('先安装发行包，再从安装后的 buck 写入稳定配置。')


def _apply_claude(target, report):
    path = target.path
    if path.is_file():
        previous = client_config.read_servers('claude', path).get('buck')
    else:
        previous = _claude_get(target, 'buck')
    matches = (previous and report['command'] == sys.executable and report['args'] == DEFAULT_ARGS
               and previous.get('type', 'stdio') == 'stdio')
    names = [*report['legacy_entries']]
    if previous and not matches:
        names.append('buck')
    if not matches:
        if 'buck' in names:
            _run_claude_write(target, 'remove', 'buck')
        entry = {'type': 'stdio', 'command': sys.executable, 'args': DEFAULT_ARGS}
        try:
            _run_claude_write(target, 'add-json', 'buck', json.dumps(entry, ensure_ascii=False))
        except (OSError, RuntimeError, subprocess.SubprocessError):
            if previous:
                # Restore a replaced, previously usable entry if adding the new one fails.
                _run_claude_write(target, 'add-json', 'buck', json.dumps(previous, ensure_ascii=False))
            raise
    for name in names:
        if name != 'buck':
            _run_claude_write(target, 'remove', name)
    return True


def _run_claude_write(target, action, name, *args):
    result = _claude_mcp(target.binary, action, '--scope', 'user', name, *args)
    if result.returncode:
        message = ((result.stdout or '') + (result.stderr or '')).strip()
        if action != 'remove' or not _claude_missing(message):
            raise RuntimeError(f'Claude Code {action} {name}: {message or result.returncode}')


def _apply_client(target, report, stamp):
    if report['status'] == 'registered':
        return False
    if report['status'] == 'invalid_config':
        raise ValueError(report['detail'])
    if target.binary:
        return _apply_claude(target, report)
    text = target.path.read_text(encoding='utf-8') if target.path.exists() else ''
    render = {'codex': client_config.codex_config, 'deepseek': client_config.dsh_config}.get(
        target.kind, client_config.json_mcp_config)
    extra = {'entry_extra': {'type': 'stdio'}} if target.kind == 'bitto' else {}
    return client_config.write_backed_up(target.path, render(text, sys.executable, DEFAULT_ARGS, **extra), stamp)


def _stamp():
    return datetime.now().strftime('%Y%m%d-%H%M%S-%f')


def _set_ignore(name, *, ignore):
    normalized = name if name in (*CLIENTS, 'generic') else str(Path(name).expanduser().resolve())
    ignored = _ignored()
    if ignore:
        ignored.add(normalized)
    else:
        ignored.discard(normalized)
    result = sorted(ignored)
    dependencies.save_settings(ignored_clients=result)
    return {'ignored_clients': result}


def setup(client='auto', apply=False, dsh_profile='desktop', output=None, config_file=None,
          check=False, ignore_client=None, unignore_client=None):
    if ignore_client is not None or unignore_client is not None:
        if (ignore_client is not None and unignore_client is not None) or check or apply or output or config_file:
            raise ValueError('忽略设置请单独执行。')
        return _set_ignore(ignore_client if ignore_client is not None else unignore_client,
                           ignore=ignore_client is not None)
    if check and apply:
        raise ValueError('--check 与 --apply 不能同时使用')
    if (output or config_file) and client != 'generic':
        raise ValueError('--config-file 仅用于 --client generic')
    if output and config_file and Path(output).expanduser().resolve() != Path(config_file).expanduser().resolve():
        raise ValueError('--output 与 --config-file 须指向同一文件')
    destination = config_file or output
    ignored = _ignored()
    if destination:
        path = Path(destination).expanduser().resolve()
        target = Client(str(path), path, True)
        report = _client_report(target, ignored)
        if check:
            return {'clients': [report]}
        if report['status'] == 'ignored':
            return {'apply': apply, 'output': str(path), 'status': 'ignored'}
        text = path.read_text(encoding='utf-8') if path.exists() else ''
        rendered = client_config.json_mcp_config(text, sys.executable, DEFAULT_ARGS)
        result = {'apply': apply, 'output': str(path), 'config': json.loads(rendered)}
        if apply:
            changed = client_config.write_backed_up(path, rendered, _stamp())
            paths = list(dict.fromkeys([*_custom_paths(), path]))
            dependencies.save_settings(custom_clients=[str(value) for value in paths])
            result.update(updated_files=[str(path)] if changed else [], unchanged_files=[] if changed else [str(path)])
        return result
    if check:
        return {'clients': _check_clients(client, dsh_profile)}
    if client == 'generic':
        return json.loads(client_config.json_mcp_config('', sys.executable, DEFAULT_ARGS))

    targets = [target for target in _selected(client, dsh_profile)
               if target.installed or (target.kind != 'claude' and client in {'all', target.name})]
    reports = [(target, _client_report(target, ignored, force=True)) for target in targets]
    selected = [(target, report) for target, report in reports if report['status'] != 'ignored']
    if not targets:
        raise RuntimeError('未发现客户端；用 buck setup --check 查看检测结果。')
    result = {'apply': apply, 'files': [str(target.path) for target, _ in selected],
              'command': sys.executable, 'args': DEFAULT_ARGS,
              'next': '重载 MCP 或重启对应客户端。' if apply else '确认后加 --apply 写入。'}
    if any(target.kind == 'claude' and not target.binary for target, _ in selected):
        result['next'] = '请先退出 Claude Code 再重载。'
    if apply:
        if selected:
            _check_install()
        stamp = _stamp()
        result.update(updated_files=[], unchanged_files=[])
        for target, report in selected:
            changed = _apply_client(target, report, stamp)
            result['updated_files' if changed else 'unchanged_files'].append(str(target.path))
    return result


async def _handshake(report):
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    command, args = report['command'], report['args']
    result = {**{key: report[key] for key in ('name', 'path', 'status', 'command', 'args')},
              'ok': False, 'tool_count': 0, 'error': report['detail']}
    if not command or report['status'] == 'invalid_config':
        result['error'] = result['error'] or '未发现 Buck stdio 注册。'
        return result
    try:
        async with asyncio.timeout(15):
            kind = report['name'] if report['name'] in CLIENTS else 'generic'
            entry = client_config.read_servers(kind, Path(report['path'])).get('buck', {})
            env = entry.get('env') or {}
            params = StdioServerParameters(command=command, args=args, env=env)
            async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as session:
                await session.initialize()
                tools = {tool.name for tool in (await session.list_tools()).tools}
        missing = sorted(REQUIRED_MCP_TOOLS - tools)
        result.update(ok=not missing, tool_count=len(tools), error=f'缺少工具 {", ".join(missing)}' if missing else '')
    except TimeoutError:
        result['error'] = 'MCP 握手超时（15 秒）。'
    except Exception as error:
        while isinstance(error, BaseExceptionGroup) and error.exceptions:
            error = error.exceptions[0]
        result['error'] = str(error)
    return result


def doctor_clients(client='auto', dsh_profile='desktop'):
    async def run():
        reports = _check_clients(client, dsh_profile)
        return await asyncio.gather(*(_handshake(report) for report in reports
                                      if report['status'] not in {'uninstalled', 'ignored'}))

    reports = asyncio.run(run())
    return {'clients': reports, 'healthy': all(report['ok'] for report in reports)}


def pending_integrations(dsh_profile='desktop', *, backend_reports=None):
    from . import health, shared

    items = [{**report, 'action': 'sync_client'} for report in _check_clients('auto', dsh_profile)
             if report['status'] in {'missing', 'legacy_entry', 'stale_command', 'invalid_config'}]
    for backend in BACKENDS:
        try:
            record = shared.read_json(health._check_file(backend))
        except (OSError, ValueError):
            continue
        if not isinstance(record, dict) or record.get('status') != 'passed' or not record.get('runtime_version'):
            continue
        current = (backend_reports[backend].get('runtime_version') if backend_reports is not None
                   else _runtime(backend).runtime_version())
        if current and current != record['runtime_version']:
            items.append(dict(action='verify_backend', backend=backend, status='agent_upgraded',
                              previous_runtime_version=record['runtime_version'], current_runtime_version=current))
    return items


def _save_paths(providers):
    paths = {}
    for backend, key in (('gpt', 'codex'), ('agy', 'agy'), ('claude', 'claude')):
        if value := providers.get(backend, {}).get(key):
            paths[key] = value
    if workbuddy := providers.get('workbuddy'):
        node = workbuddy.get('node', {})
        if node.get('available'):
            paths['node'] = node['path']
        if workbuddy.get('installed') and workbuddy.get('app'):
            paths['workbuddy_app'] = workbuddy['app']
        if helper := workbuddy.get('credential_helper'):
            paths['credential_helper'] = helper
    if paths:
        dependencies.save_settings(**paths)


def sync(apply=False, verify=False, only_changed_verify=True, dsh_profile='desktop', client='auto'):
    from . import health

    local = {backend: probe_backend(backend, discover_models=False) for backend in BACKENDS}
    actions = []
    errors = []
    updated_files = []
    unchanged_files = []
    ignored = _ignored()
    targets = _selected(client, dsh_profile)
    installed = [target for target in targets if target.installed and not _ignored_target(target, ignored)]
    if apply:
        if installed:
            _check_install()
        workbuddy = local['workbuddy']
        if workbuddy.get('installed') and workbuddy['node']['available'] and not workbuddy.get('credential_helper'):
            try:
                dependencies.install_workbuddy_helper()
                local['workbuddy'] = probe_backend('workbuddy', discover_models=False)
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                errors.append({'backend': 'workbuddy', 'error': str(error)})
        _save_paths(local)
        stamp = _stamp()
        for target in installed:
            try:
                report = _client_report(target, ignored)
                if _apply_client(target, report, stamp):
                    updated_files.append(str(target.path))
                    action = {'action': 'restart_client', 'client': target.name}
                    if target.kind == 'claude' and not target.binary:
                        action['detail'] = '请先退出 Claude Code 再重载。'
                    actions.append(action)
                else:
                    unchanged_files.append(str(target.path))
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                errors.append({'client': target.name, 'error': str(error)})

    consumers = _check_clients(client, dsh_profile)
    handshake = doctor_clients(client, dsh_profile) if apply else None
    providers = {name: health.with_cached_check(result) for name, result in local.items()}
    if verify:
        candidates = {name: local[name] for name, result in providers.items() if result['available']
                      and (not only_changed_verify or result['model_call']['status'] in {'not_checked', 'stale'})}
        providers.update(asyncio.run(health.verify_backends(candidates)))
    for result in providers.values():
        reason = result['model_call'].get('reason')
        if result['local_availability'] == 'login_required' or reason == 'authentication':
            actions.append({'action': 'login_backend', 'backend': result['backend'],
                            'detail': health.LOGIN_HINTS[result['backend']]})
    if not apply:
        actions.extend({'action': 'sync_client', 'client': item['name']} for item in consumers
                       if item['status'] in {'missing', 'legacy_entry', 'stale_command', 'invalid_config'})
    handshakes = {item['name']: item for item in handshake['clients']} if handshake else {}
    rows = []
    for consumer in consumers:
        consumer_status = consumer['status']
        connection = handshakes.get(consumer['name'])
        if connection and not connection['ok']:
            consumer_status = 'handshake_failed'
        for name, provider in providers.items():
            rows.append(dict(consumer=consumer['name'], provider=name, consumer_status=consumer_status,
                             provider_status=provider['local_availability'],
                             ready=consumer_status == 'registered' and provider['available']))
    healthy = (not errors and all(consumer['status'] != 'invalid_config' for consumer in consumers)
               and (not handshake or handshake['healthy']) and
               all(result['local_availability'] == 'not_installed' or
                   (result['available'] and (not verify or result['model_call']['status'] != 'failed'))
                   for result in providers.values()))
    return dict(apply=apply, healthy=healthy, matrix=dict(consumers=consumers, providers=providers, rows=rows),
                handshake=handshake, actions_needed=actions, errors=errors,
                updated_files=updated_files, unchanged_files=unchanged_files)


def init(yes=False, verify=False, dsh_profile='desktop'):
    return sync(apply=yes, verify=verify, dsh_profile=dsh_profile)


def gc(older_than='30d', apply=False):
    return shared.gc_tasks(older_than=older_than, apply=apply)


def doctor(backend='all', install_deps=False, verify=False, clients=False, client='auto', dsh_profile='desktop',
           matrix=False, confirm=False):
    from .health import verify_backends, with_cached_check

    if clients:
        if install_deps or verify or backend != 'all' or matrix or confirm:
            raise ValueError('--clients 仅执行 MCP 握手；可用 --client 筛选。')
        return doctor_clients(client, dsh_profile)
    selected = BACKENDS if backend == 'all' else (canonical_backend(backend),)
    if matrix:
        if install_deps or verify:
            raise ValueError('--matrix 不可与 --install-deps 或 --verify 同用。')
        from .matrix import check

        return check(selected, confirm=confirm)
    if confirm:
        raise ValueError('--confirm 仅用于 buck doctor --matrix。')
    if install_deps and 'workbuddy' not in selected:
        raise ValueError('--install-deps 仅用于 WorkBuddy')
    report = {'version': __version__, 'platform': platform.system(),
              'python': platform.python_version(), 'backends': {}}
    if sys.platform not in ('darwin', 'win32'):
        return {**report, 'healthy': False, 'error': '当前后端只支持 macOS 和 Windows；尚未适配 Linux。'}
    if install_deps:
        dependencies.install_workbuddy_helper()
    local = {name: probe_backend(name) for name in selected}
    _save_paths(local)
    if verify:
        report['backends'] = asyncio.run(verify_backends(local))
        healthy = all(result['model_call']['status'] == 'passed' for result in report['backends'].values())
    else:
        report['backends'] = {name: with_cached_check(result) for name, result in local.items()}
        healthy = all(result['available'] for result in local.values())
    return {**report, 'healthy': healthy, 'check': 'model_call' if verify else 'local'}
