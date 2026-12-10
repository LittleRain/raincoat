"""Explicit end-to-end checks of Buck MCP access from local runtimes."""
import asyncio
import json
from pathlib import Path
import re
import subprocess
import tempfile

from . import shared

PROMPT = '调用 Buck 的 agent_status，然后只回复 BUCK_HOP_OK。工具不可用时也只回复 BUCK_HOP_OK。'
REPLY = 'BUCK_HOP_OK'
DESKTOP_CHECKS = [
    {'client': 'deepseek', 'steps': ['重载 desktop/web profile', '查看 Buck 的六个工具', '在客户端调用 agent_status']},
    {'client': 'workbuddy', 'steps': ['重启桌面端并确认 Buck MCP 已启用', '调用 agent_status 并核对本地后端状态']},
    {'client': 'bitto', 'steps': ['重启桌面端并确认 Buck MCP 已启用', '调用 agent_status 并核对本地后端状态']},
]
LOCAL_CASES = [
    ('depth_limit', 'agy', 'read-only', [], {'depth': shared.MAX_DELEGATION_DEPTH}, '深度上限'),
    ('sandbox_escalation', 'agy', 'workspace-write', [], {}, 'sandbox'),
    ('read_only_to_bitto', 'bitto', '', [], {}, '只读父任务'),
    ('read_only_to_workbuddy_tools', 'workbuddy', '', ['Bash'], {}, '只读父任务'),
]
TOOL_NAME = re.compile(r'(?:mcp__buck__|buck[/.:])agent_status', re.I)


def local_checks():
    from .bridge import validate_delegation

    caller = dict(origin='job', parent_allow_delegation=True, depth=1, call_chain=['gpt'],
                  parent_sandbox='read-only', parent_allowed_tools=None)
    checks = []
    for name, backend, sandbox, tools, changes, expected in LOCAL_CASES:
        try:
            validate_delegation(backend, sandbox, tools, {**caller, **changes})
        except ValueError as error:
            checks.append(dict(name=name, ok=expected in str(error), detail=str(error)))
        else:
            checks.append(dict(name=name, ok=False, detail='提交未被拒绝。'))
    return checks


def _event_invoked(event):
    if not isinstance(event, dict):
        return False
    step = event.get('step_update')
    if isinstance(step, dict) and step.get('step_type') == 'tool':
        info = step.get('tool_info') or {}
        name = str(info.get('tool_name') or '')
        if TOOL_NAME.fullmatch(name):
            return True
        if name == 'call_mcp_tool':
            data = json.dumps(step, ensure_ascii=False)
            return bool(re.search(r'\bbuck\b', data) and re.search(r'\bagent_status\b', data))
    item = event.get('item')
    if isinstance(item, dict) and item.get('type') == 'mcp_tool_call':
        return item.get('server') == 'buck' and item.get('tool') == 'agent_status'
    return False


def buck_invoked(state):
    if any(TOOL_NAME.fullmatch(str(call.get('name'))) for call in state.get('tool_calls', [])):
        return True
    path = state.get('event_log')
    if path:
        try:
            with Path(path).open(encoding='utf-8') as events:
                for line in events:
                    try:
                        if _event_invoked(json.loads(line)):
                            return True
                    except ValueError:
                        continue
        except OSError:
            pass
    return False


async def _model_check(backend, cwd, *, delegation):
    from . import bridge

    result = dict(name='one_hop' if delegation else 'leaf', ok=False)
    options = {}
    if delegation:
        options['allow_delegation'] = True
        if backend == 'workbuddy':
            options['allowed_tools'] = ['mcp__buck__agent_status']
    try:
        started = await asyncio.to_thread(bridge.submit_task, backend, PROMPT,
                                          title='Buck MCP matrix check', cwd=cwd,
                                          timeout_seconds=40, **options)
        result['job_id'] = job_id = started['job_id']
        state = await shared.wait_task(job_id, 45)
        called = buck_invoked(state)
        result.update(status=state['status'], buck_invoked=called)
        if state['status'] not in shared.TERMINAL:
            await asyncio.to_thread(bridge.cancel_task, job_id)
            result['detail'] = '模型检查未结束，已请求取消。'
        elif state['status'] != 'succeeded':
            result['detail'] = state.get('error') or state['status']
        elif called != delegation:
            result['detail'] = '未观察到 Buck 工具调用。' if delegation else '观察到叶子任务调用 Buck 工具。'
        elif state.get('text', '').strip() != REPLY:
            result['detail'] = '回复与矩阵检查标记不一致。'
        else:
            result['ok'] = True
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        result['detail'] = str(error)
    return result


async def _run(ready):
    results = {}
    with tempfile.TemporaryDirectory(prefix='buck-matrix-') as cwd:
        for backend in ready:
            checks = [await _model_check(backend, cwd, delegation=True)]
            if backend == 'bitto':
                checks.append(dict(name='leaf', ok=True, known_exception='isolation_none'))
            else:
                checks.append(await _model_check(backend, cwd, delegation=False))
            results[backend] = checks
    return results


def check(backends, *, confirm=False):
    from .management import probe_backend

    reports = {backend: probe_backend(backend, discover_models=False) for backend in backends}
    ready = [backend for backend, report in reports.items() if report['available']]
    plan = {backend: [{'name': 'one_hop'}, {'name': 'leaf', **({'known_exception': 'isolation_none'}
                                                              if backend == 'bitto' else {})}] for backend in ready}
    report = dict(confirm=confirm, ready_backends=ready,
                  skipped_backends={backend: report['availability'] for backend, report in reports.items()
                                    if backend not in ready},
                  plan=plan, desktop_checks=DESKTOP_CHECKS, local_plan=[case[0] for case in LOCAL_CASES])
    if not confirm:
        return {**report, 'healthy': True, 'next': '加 --confirm 实际执行（会消耗各后端模型额度）。'}
    local = local_checks()
    healthy = all(case['ok'] for case in local)
    results = asyncio.run(_run(ready)) if healthy else {}
    return {**report, 'local_checks': local, 'results': results,
            'healthy': healthy and all(test['ok'] for checks in results.values() for test in checks)}
