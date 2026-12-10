"""Antigravity CLI adapter exposing the locally authenticated Antigravity agent as ``agy``."""
from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess
import time

from . import client_config, dependencies, shared, stdio_runtime

ISOLATION = 'mcp_denied'
MODEL_CACHE_TTL = 3600
_UNKNOWN_VERSION = object()


def runtime_version():
    return dependencies.runtime_version(dependencies.agy_binary())


def contract_probe():
    return dependencies.cli_contract(dependencies.agy_binary(), (),
                                     ('--output-format', '--input-format', '--settings', '--mode', '--sandbox'))


def models(*, version=_UNKNOWN_VERSION):
    binary = dependencies.agy_binary()
    if not binary:
        return []
    if version is _UNKNOWN_VERSION:
        version = runtime_version()
    cache_path = shared.STATE / 'cache' / 'agy-models.json'
    try:
        cached = shared.read_json(cache_path)
        if (version and cached['runtime_version'] == version
                and 0 <= time.time() - cached['checked_at'] < MODEL_CACHE_TTL
                and isinstance(cached['models'], list)):
            return cached['models']
    except (OSError, ValueError, KeyError, TypeError):
        pass
    try:
        result = subprocess.run([binary, 'models'], capture_output=True, text=True, timeout=5, check=True)
    except (OSError, subprocess.SubprocessError):
        return []
    found = {}
    for line in result.stdout.splitlines():
        model_id, separator, name = line.strip().partition('\t')
        model_id, name = model_id.strip(), name.strip()
        if separator and model_id and name and model_id.lower() not in {'id', 'model id'}:
            found[model_id] = {'id': model_id, 'name': name, 'available': True}
    rows = list(found.values())
    if rows and version:
        try:
            shared.atomic_json(cache_path, {'runtime_version': version, 'checked_at': time.time(), 'models': rows})
        except OSError:
            pass
    return rows


def status():
    binary = dependencies.agy_binary()
    return {
        'installed': bool(binary),
        'runtime': 'Antigravity CLI (agy headless) with saved local login',
        'execution_ready': bool(binary),
        'agy': binary,
        'desktop_task_visible': False,
        'default_model': '',
        'default_sandbox': 'read-only',
        'note': ('复用本机 Antigravity CLI 登录。默认只读，workspace-write 限制在工作区，'
                 'danger-full-access 授予全权。所有档位均禁止 MCP 工具调用。'
                 '未传 cwd 时在家目录执行。'),
    }


def command(request):
    sandbox = request.get('sandbox') or 'read-only'
    args = [
        dependencies.agy_binary() or 'agy',
        # Prompt 走 stdin（--input-format text），不出现在 argv 里。
        '--output-format', 'stream-json', '--input-format', 'text',
    ]
    if request.get('model'):
        args.extend(['--model', request['model']])
    if request.get('session_id'):
        args.extend(['--conversation', request['session_id']])
    settings = {'permissions': {'deny': ['mcp(*)']}}
    if request.get('allow_delegation'):
        config = Path.home() / '.gemini/config'
        servers = client_config.read_servers('agy', config / 'mcp_config.json')
        if 'buck' not in servers:
            raise ValueError('Antigravity 尚未注册 Buck MCP，请先运行 buck sync --apply。')
        names = set(servers) - {'buck'}
        plugins = config / 'plugins'
        for filename in ('mcp_config.json', 'plugin.json'):
            for path in plugins.rglob(filename):
                parts = path.relative_to(plugins).parts
                plugin_servers = client_config.read_servers('agy', path)
                names.update(set(plugin_servers) - {'buck'})
                if len(parts) > 1:
                    names.update(f'{parts[0]}_{name}' for name in plugin_servers)
        if any(not re.fullmatch(r'[A-Za-z0-9_.-]+', name) for name in names):
            raise ValueError('Antigravity MCP server 名包含不支持的权限匹配字符。')
        settings['permissions'] = {'allow': ['mcp(buck/*)']}
        if names:
            settings['permissions']['deny'] = [f'mcp({name}/*)' for name in sorted(names)]
    if sandbox == 'workspace-write':
        args.extend(['--mode', 'accept-edits', '--sandbox'])
        settings.update(toolPermission='proceed-in-sandbox', enableTerminalSandbox=True)
    elif sandbox == 'danger-full-access':
        args.append('--dangerously-skip-permissions')
    args.extend(['--settings', json.dumps(settings, separators=(',', ':'))])
    return args


def _consume_step(state, step):
    state['status'] = 'running'
    stage = step.get('state')
    delta = step.get('text_delta') or ''
    step_type = step.get('step_type')
    if step_type == 'agent_response':
        if delta:
            state['streaming_text'] = state.get('streaming_text', '') + delta
        return
    if step_type not in {'tool', 'checkpoint'}:
        return
    index = step.get('step_index')
    info = step.get('tool_info') or {}
    call = next((entry for entry in state['tool_calls'] if entry['id'] == index), None)
    if call is None:
        call = {'id': index, 'name': info.get('tool_name') or step_type, 'status': 'running'}
        state['tool_calls'].append(call)
    if info.get('tool_name'):
        call['name'] = info['tool_name']
    if delta:
        call['result'] = ((call.get('result') or '') + delta)[-4000:]
    if stage == 'ACTIVE':
        call['status'] = 'running'
    elif stage == 'DONE':
        verdict = str(info.get('status') or '').upper()
        call['status'] = 'failed' if verdict in {'FAILED', 'ERROR', 'DENIED'} else 'succeeded'


def _denial_error(denied, isolation):
    names = sorted({str(item.get('action') or item.get('display_name') or 'tool')
                    for item in denied if isinstance(item, dict)}) or ['tool']
    policy = '当前仅开放 Buck MCP。' if isolation == 'buck_only_mcp' else '默认叶子任务禁止 MCP 工具。'
    return ('Antigravity 拒绝了 ' + ', '.join(names) + '。' + policy +
            '在用户授权下，可用 sandbox=workspace-write 执行工作区内的写入操作。')


def consume_event(state, event):
    kind = event.get('event')
    if kind == 'init':
        info = event.get('init') or {}
        state.update(
            status='running',
            session_id=event.get('conversation_id') or info.get('conversation_id') or state.get('session_id'),
            provider='agy',
            permission_mode=info.get('permission_mode'),
        )
        if info.get('model'):
            state['model'] = info['model']
        if isinstance(info.get('tools'), list):
            state['tool_count'] = len(info['tools'])
    elif kind == 'step_update':
        _consume_step(state, event.get('step_update') or {})
    elif kind == 'result':
        result = event.get('result') or {}
        denied = result.get('denied_actions') or []
        text = result.get('response') or state.get('streaming_text') or ''
        finished = time.time()
        state.update(
            text=text,
            run_usage=result.get('usage') or {},
            backend_completed_at=finished,
            finished_at=finished,
        )
        state.pop('streaming_text', None)
        if result.get('conversation_id'):
            state['session_id'] = result['conversation_id']
        if denied:
            state.update(status='failed', denied_actions=denied, error=_denial_error(denied, state.get('isolation')),
                         error_kind='permission_denied')
        elif result.get('status') == 'SUCCESS':
            state['status'] = 'succeeded'
        else:
            error = result.get('error') or result.get('status') or 'Antigravity run failed'
            state.update(status='failed', error=str(error), error_kind=shared.classify_error(str(error)))

async def run(ctx):
    request = ctx.request
    sandbox = request.get('sandbox') or 'read-only'
    await stdio_runtime.run(
        ctx, command(request), consume_event,
        metadata=dict(sandbox=sandbox, sandbox_effective=sandbox,
                      isolation='buck_only_mcp' if request.get('allow_delegation') else ISOLATION),
        clear_env={'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY'},
        crash_message='Antigravity CLI exited before final result',
        cwd=request.get('cwd') or str(Path.home()),
    )
