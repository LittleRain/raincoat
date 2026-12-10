"""Claude Code CLI adapter for locally authenticated, isolated tasks."""
import json
import os
from pathlib import Path
import subprocess
import time

from . import dependencies, shared, stdio_runtime


def status():
    binary = dependencies.claude_binary()
    return {'installed': bool(binary), 'execution_ready': bool(binary), 'claude': binary,
            'runtime': 'Claude Code CLI', 'default_model': '', 'default_sandbox': 'read-only',
            'desktop_task_visible': False}


def runtime_version():
    return dependencies.runtime_version(dependencies.claude_binary())


def contract_probe():
    return dependencies.cli_contract(dependencies.claude_binary(), (),
                                     ('--output-format', '--strict-mcp-config', '--permission-mode'))


def authentication():
    binary = dependencies.claude_binary()
    if not binary:
        return {'authenticated': False}
    try:
        env = {key: value for key, value in os.environ.items() if key != 'ANTHROPIC_API_KEY'}
        result = subprocess.run([binary, 'auth', 'status'], capture_output=True, text=True, timeout=10, env=env)
        info = json.loads(result.stdout or '') if result.returncode == 0 else {}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {'authenticated': False}
    return {'authenticated': info.get('loggedIn') is True, 'method': info.get('authMethod')} \
        if isinstance(info, dict) else {'authenticated': False}


def models():
    return [{'id': name, 'name': name.title(), 'available': True}
            for name in ('opus', 'sonnet', 'haiku')]


def command(request):
    args = [dependencies.claude_binary() or 'claude', '-p', '--output-format', 'stream-json',
            '--verbose', '--strict-mcp-config', '--mcp-config', shared.buck_mcp_config(request.get('allow_delegation'))]
    sandbox = request.get('sandbox') or 'read-only'
    if sandbox == 'danger-full-access':
        args.append('--dangerously-skip-permissions')
    else:
        args.extend(['--permission-mode', 'acceptEdits' if sandbox == 'workspace-write' else 'plan'])
    if request.get('allow_delegation'):
        args.extend(['--allowedTools', 'mcp__buck__*'])
    if request.get('model'):
        args.extend(['--model', request['model']])
    if request.get('session_id'):
        args.extend(['--resume', request['session_id']])
    return args


def consume_event(state, event):
    kind = event.get('type')
    if kind == 'system' and event.get('subtype') == 'init':
        state.update(status='running', session_id=event['session_id'], provider='claude',
                     model=event.get('model', state.get('model')), permission_mode=event.get('permissionMode'))
    elif kind == 'system' and event.get('subtype') == 'api_retry':
        state['runtime_notice'] = (
            f"Claude Code api_retry {event.get('attempt')}/{event.get('max_retries')}: "
            f"{event.get('error_status')} {event.get('error')}"
        )
    elif kind == 'assistant':
        message = event.get('message') or {}
        parts = []
        for content in message.get('content', []):
            if content.get('type') == 'text':
                parts.append(content.get('text') or '')
            elif content.get('type') == 'tool_use' and not any(
                call['id'] == content['id'] for call in state['tool_calls']
            ):
                state['tool_calls'].append({'id': content['id'], 'name': content['name'], 'status': 'running'})
        if parts:
            state['text'] = '\n'.join(parts)
        if message.get('usage'):
            message_id = message.get('id')
            record = {'message_id': message_id, **message['usage']}
            previous = next((row for row in state['message_usage'] if row['message_id'] == message_id), None) if message_id else None
            if previous is None:
                state['message_usage'].append(record)
            else:
                previous.update(record)
    elif kind == 'user':
        for content in (event.get('message') or {}).get('content', []):
            if content.get('type') != 'tool_result':
                continue
            call = next((call for call in state['tool_calls'] if call['id'] == content.get('tool_use_id')), None)
            if call is not None:
                call.update(status='failed' if content.get('is_error') else 'succeeded',
                            result=str(content.get('content', ''))[:4000])
    elif kind == 'result':
        denied = event.get('permission_denials') or []
        failed = denied or event.get('is_error') or event.get('subtype') != 'success'
        now = time.time()
        state.update(status='failed' if failed else 'succeeded',
                     text=event.get('result') or state.get('text', ''),
                     run_usage=event.get('usage', {}), model_usage=event.get('modelUsage', {}),
                     permission_denials=denied, backend_completed_at=now, finished_at=now)
        if event.get('session_id'):
            state['session_id'] = event['session_id']
        if failed:
            error = ('Claude Code 拒绝了工具操作。' if denied else
                     str(event.get('errors') or event.get('error') or event.get('result')
                         or event.get('subtype') or 'Claude Code task failed'))
            state.update(error=error, error_kind=shared.classify_error(error, denied=bool(denied)))


async def run(ctx):
    request = ctx.request
    sandbox = request.get('sandbox') or 'read-only'
    await stdio_runtime.run(
        ctx, command(request), consume_event,
        metadata=dict(sandbox=sandbox, sandbox_effective=sandbox,
                      isolation='buck_only_mcp' if request.get('allow_delegation') else 'strict_empty_mcp'),
        clear_env={'ANTHROPIC_API_KEY'}, crash_message='Claude Code exited before final result',
        cwd=request.get('cwd') or str(Path.home()),
    )
