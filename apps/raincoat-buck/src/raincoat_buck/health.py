"""End-to-end checks of the default model through Buck's normal job path."""
import asyncio
from pathlib import Path
import tempfile
import time

from . import __version__, shared

CHECK_TTL_SECONDS = 15 * 60
CHECK_TIMEOUT_SECONDS = 40
CHECK_REPLY = 'BUCK_MODEL_OK'
LOGIN_HINTS = {
    'bitto': '打开 Bitto 并确认桌面端登录。',
    'workbuddy': '打开 WorkBuddy 并确认桌面端登录。',
    'gpt': '运行 codex login，完成登录后再次探测。',
    'agy': '在终端运行 agy，完成登录并退出后再次探测。',
    'claude': '在终端运行 claude 完成登录后再次探测。',
}


def _check_file(backend):
    return shared.STATE / 'health' / f'{backend}.json'


def with_cached_check(local):
    backend = local['backend']
    local_availability = local['availability']
    report = {**local, 'local_availability': local_availability}
    if not local['available']:
        return {**report, 'model_call': {'status': 'blocked', 'reason': local_availability}}

    try:
        check = shared.read_json(_check_file(backend))
    except (OSError, ValueError):
        check = {}
    if (not isinstance(check, dict) or check.get('version') != __version__ or
            check.get('requested_model') != local.get('default_model') or
            check.get('status') not in {'passed', 'failed'} or
            not isinstance(check.get('checked_at'), (float, int))):
        return {**report, 'availability': 'unverified', 'model_call': {'status': 'not_checked'}}
    current, previous = local.get('runtime_version'), check.get('runtime_version')
    if check['status'] == 'passed' and current and previous and current != previous:
        return {**report, 'availability': 'unverified',
                'model_call': {**check, 'previous_status': 'passed', 'status': 'stale',
                               'stale_reason': 'agent_upgraded', 'previous_runtime_version': previous,
                               'current_runtime_version': current}}
    age = time.time() - check['checked_at']
    if not 0 <= age < CHECK_TTL_SECONDS:
        return {**report, 'availability': 'unverified',
                'model_call': {**check, 'previous_status': check['status'], 'status': 'stale'}}
    if check['status'] == 'passed':
        report.update(login_status='verified', authentication_checked=True, authenticated=True)
    elif check.get('reason') == 'authentication':
        report.update(login_status='unverified', authentication_checked=True, authenticated=False,
                      next=LOGIN_HINTS[backend])
    return {**report, 'availability': 'ready' if check['status'] == 'passed' else 'call_failed', 'model_call': check}


def _failure_reason(error):
    return shared.classify_error(error)


async def verify(local):
    from . import bridge

    backend = local['backend']
    if not local['available']:
        return with_cached_check(local)
    check = {'status': 'failed', 'version': __version__, 'requested_model': local.get('default_model'),
             'runtime_version': local.get('runtime_version')}
    try:
        with tempfile.TemporaryDirectory(prefix='buck-health-') as cwd:
            submitted = await asyncio.to_thread(
                bridge.submit_task, backend,
                f'Reply with exactly {CHECK_REPLY}. Do not call tools, inspect files, or run commands.',
                title='Buck model availability check', cwd=str(Path(cwd).resolve()),
                timeout_seconds=CHECK_TIMEOUT_SECONDS,
            )
            job_id = submitted['job_id']
            check['job_id'] = job_id
            result = await shared.wait_task(job_id, CHECK_TIMEOUT_SECONDS + 3)
            active = result['status'] not in shared.TERMINAL
            if active:
                await asyncio.to_thread(bridge.cancel_task, job_id)
            if result.get('timeout_expired'):
                reason = result.get('error_kind')
                check['reason'] = reason if reason and reason != 'runtime' else 'timeout'
            elif active:
                check['reason'] = 'permission_required' if result['status'] in shared.ATTENTION else 'timeout'
            elif result['status'] != 'succeeded':
                check['reason'] = result.get('error_kind') or _failure_reason(result.get('error') or result.get('runtime_notice') or '')
            elif result.get('tool_calls') or result.get('text', '').strip() != CHECK_REPLY:
                check['reason'] = 'unexpected_response'
            else:
                check.update(status='passed', model=result.get('model') or local.get('default_model') or None)
    except (OSError, ValueError, RuntimeError) as error:
        check['reason'] = _failure_reason(str(error))
    check['checked_at'] = time.time()
    shared.atomic_json(_check_file(backend), check)
    return with_cached_check(local)


async def verify_backends(backends):
    results = await asyncio.gather(*(verify(local) for local in backends.values()))
    return dict(zip(backends, results))
