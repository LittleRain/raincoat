"""Persistent jobs, process cleanup and bounded waits shared by all runtimes."""
from __future__ import annotations
import asyncio
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
import uuid

if os.name != 'nt':
    import fcntl

IS_WINDOWS = os.name == 'nt'

if IS_WINDOWS:
    import psutil

# New variable first; the older names stay supported so existing installs keep working.
STATE = Path(os.environ.get('RAINCOAT_BUCK_STATE_DIR', os.environ.get('LOCAL_AGENT_MCP_STATE_DIR', os.environ.get('BITTO_BRIDGE_STATE_DIR', '~/.local/state/raincoat-buck')))).expanduser()
TERMINAL = {'succeeded', 'failed', 'cancelled', 'interrupted'}
ATTENTION = {'waiting_permission', 'waiting_desktop_tool'}
TASK_STATUSES = TERMINAL | ATTENTION | {'queued', 'starting', 'submitted', 'running', 'cancelling'}
MAX_DELEGATION_DEPTH = 2
MAX_ACTIVE_JOBS = 8
LOOP_WINDOW_SECONDS = 600
SANDBOX_RANK = {'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2}
JOB_ID = re.compile(r'[a-f0-9]{32}')


def buck_mcp_entry():
    return {'command': sys.executable, 'args': ['-m', 'raincoat_buck', 'mcp']}


def buck_mcp_config(enabled):
    servers = {'buck': {'type': 'stdio', **buck_mcp_entry()}} if enabled else {}
    return json.dumps({'mcpServers': servers}, separators=(',', ':'))


def classify_error(error: str = '', *, denied: bool = False, timeout_expired: bool = False) -> str:
    if denied:
        return 'permission_denied'
    if timeout_expired:
        return 'timeout'
    detail = error.lower()
    patterns = {
        'authentication': ('authenticat', 'sign in', 'login', 'credential', 'unauthorized', '401', '登录'),
        'permission_denied': ('permission denied', 'permission_denied', 'permission_denial', 'permissionerror',
                              'access denied', 'operation not permitted', 'forbidden', '403', '拒绝', '授权不足', '无权限'),
        'quota': ('quota', 'rate limit', 'rate_limit', '429', '限流', '额度'),
        'timeout': ('timed out', 'timeout', '超时'),
        'connection': ('connect', 'network', 'websocket', 'dns'),
        'model': ('model', '模型'),
    }
    return next((kind for kind, words in patterns.items() if any(word in detail for word in words)), 'runtime')


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    with open(temp, 'x', encoding='utf-8', opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
        json.dump(value, f, ensure_ascii=False)
    temp.replace(path)


def job_dir(job_id):
    if not JOB_ID.fullmatch(job_id):
        raise ValueError('Invalid job_id')
    return STATE / 'jobs' / job_id


def job_directories():
    for directory in (STATE / 'jobs').glob('*'):
        if JOB_ID.fullmatch(directory.name) and not directory.is_symlink() and directory.is_dir():
            yield directory


@contextmanager
def job_index_lock():
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE / 'job-index.lock').open('a+b') as lock:
        deadline = time.monotonic() + 5
        while True:
            try:
                try_lock_file(lock)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RuntimeError('任务目录忙，请稍后重试。') from None
                time.sleep(0.025)
        yield


def task_snapshots():
    for directory in job_directories():
        try:
            yield directory.name, get_task(directory.name)
        except (OSError, ValueError, TypeError, KeyError):
            continue


def _positive_setting(name, default):
    try:
        value = int(os.environ.get(name, default))
    except ValueError:
        return default
    return value if value > 0 else default


def check_job_limits(backend, prompt_hash, *, origin, parent_job_id='', resuming=False):
    max_active = _positive_setting('RAINCOAT_BUCK_MAX_ACTIVE_JOBS', MAX_ACTIVE_JOBS)
    window = _positive_setting('RAINCOAT_BUCK_LOOP_WINDOW_SECONDS', LOOP_WINDOW_SECONDS)
    if parent_job_id and (job_dir(parent_job_id) / 'cancel.json').is_file():
        raise ValueError('父任务已请求取消，无法再提交子任务。')
    cutoff = time.time() - window
    active = 0
    for _, task in task_snapshots():
        running = task['status'] not in TERMINAL
        active += running
        created = task.get('created_at')
        if (task.get('backend') != backend or task.get('prompt_hash') != prompt_hash
                or not isinstance(created, (int, float)) or created < cutoff):
            continue
        depth = task.get('depth', 0)
        if origin == 'job' and (task.get('origin') == 'job' or (type(depth) is int and depth > 0)):
            raise ValueError('近期已有相同后端和指令的嵌套任务，疑似委派环路。')
        if backend == 'bitto' and running and not resuming:
            raise ValueError('已有相同指令的 Bitto 任务在途，疑似重复或委派环路。')
    if active >= max_active:
        raise ValueError(f'活跃任务已达上限 {max_active}，请先等待或取消在途任务。')


def active_descendants(job_id):
    children = {}
    for child_id, task in task_snapshots():
        parent_id = task.get('parent_job_id')
        if isinstance(parent_id, str) and parent_id:
            children.setdefault(parent_id, []).append((child_id, task['status']))
    seen = {job_id}
    pending = [job_id]
    while pending:
        parent_id = pending.pop()
        for child_id, status in sorted(children.get(parent_id, ())):
            if child_id in seen:
                continue
            seen.add(child_id)
            pending.append(child_id)
            if status not in TERMINAL:
                yield child_id


def parse_duration_seconds(spec):
    match = re.fullmatch(r'([0-9]+)([dhms]?)', str(spec).strip())
    if not match:
        raise ValueError('时长须使用天数或 d、h、m、s 后缀，例如 30d。')
    number, unit = match.groups()
    return int(number) * {'': 86400, 'd': 86400, 'h': 3600, 'm': 60, 's': 1}[unit]


def gc_tasks(older_than='30d', apply=False):
    cutoff = time.time() - parse_duration_seconds(older_than)
    report = dict(apply=apply, older_than=older_than, candidates=[], reclaimable_bytes=0, skipped_active=0)
    if apply:
        report.update(deleted_count=0, freed_bytes=0, errors=[])

    def scan():
        for directory in sorted(job_directories()):
            try:
                # Use persisted status so an inferred interruption or a stale PID cannot delete a live job.
                task = read_json(directory / 'state.json')
                if not isinstance(task, dict) or not isinstance(task.get('status'), str):
                    raise ValueError('Invalid task state')
                if task['status'] not in TERMINAL:
                    report['skipped_active'] += 1
                    continue
                finished = next((task[key] for key in ('finished_at', 'updated_at', 'created_at')
                                 if isinstance(task.get(key), (int, float))), None)
                if finished is None or not finished < cutoff:
                    continue
                size = sum(file.stat(follow_symlinks=False).st_size for file in directory.rglob('*')
                           if not file.is_symlink() and file.is_file())
                report['candidates'].append(dict(job_id=directory.name, status=task['status'],
                                                 finished_at=finished, size_bytes=size))
                report['reclaimable_bytes'] += size
                if apply:
                    shutil.rmtree(directory)
                    report['deleted_count'] += 1
                    report['freed_bytes'] += size
            except (OSError, ValueError) as error:
                if apply:
                    report['errors'].append(dict(job_id=directory.name, error=str(error)))

    if apply:
        with job_index_lock():
            scan()
    else:
        scan()
    report['candidate_count'] = len(report['candidates'])
    return report


def quota_alternatives(current_backend):
    from . import dependencies, health
    from .management import BACKENDS

    now = time.time()
    so_far = []
    for backend in BACKENDS:
        check = _read_task_record(STATE / 'health', f'{backend}.json')
        checked_at = check.get('checked_at')
        if (backend != current_backend and check.get('status') == 'passed'
                and isinstance(checked_at, (int, float)) and 0 <= now - checked_at < health.CHECK_TTL_SECONDS):
            so_far.append(backend)
    try:
        saved = dependencies.settings()
    except (OSError, ValueError):
        saved = {}
    for backend, keys in {'gpt': ('codex',), 'agy': ('agy',), 'claude': ('claude',),
                          'workbuddy': ('workbuddy_app', 'credential_helper')}.items():
        if backend != current_backend and backend not in so_far and any(saved.get(key) for key in keys):
            so_far.append(backend)
    return so_far


def activity(state):
    return (state['status'], state.get('session_id'),
            tuple((call.get('id'), call.get('status')) for call in state.get('tool_calls', ())))


def save_event(ctx, previous):
    current = activity(ctx.state)
    ctx.save(streaming=current[0] == 'running' and current == previous)


def lock_path(backend, session_id):
    root = STATE / 'locks'
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Keep mutual exclusion with workers started by the original Bitto bridge.
    if backend == 'bitto':
        return root / str(uuid.UUID(session_id))
    return root / (backend + '-' + hashlib.sha256(session_id.encode()).hexdigest())


def socket_path(job_id):
    if IS_WINDOWS:
        return None
    # macOS sockaddr_un is short; do not put sockets under arbitrarily long STATE paths.
    root = Path('/private/tmp') / f'raincoat-buck-{os.getuid()}'
    try:
        root.mkdir(mode=0o700)
    except FileExistsError:
        pass
    s = root.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or stat.S_IMODE(s.st_mode) != 0o700:
        raise RuntimeError('Unsafe local completion socket directory')
    digest = hashlib.sha256((str(STATE.resolve()) + ':' + job_id).encode()).hexdigest()[:32]
    return root / (digest + '.sock')


def get_task(job_id):
    directory = job_dir(job_id)
    state = read_json(directory / 'state.json')
    if not isinstance(state, dict) or not isinstance(state.get('status'), str):
        raise ValueError('Invalid task state')
    state.setdefault('backend', 'bitto')  # v1 jobs did not have a backend tag.
    if state['status'] not in TERMINAL:
        pid = state.get('worker_pid')
        create_time = state.get('worker_create_time')
        if not pid:
            try:
                worker = read_json(directory / 'worker.json')
            except FileNotFoundError:
                if state['status'] == 'queued' and time.time() - state.get('created_at', 0) > 30:
                    state.update(status='failed', error='后台 worker 未启动；任务未执行。', error_kind='runtime')
            else:
                pid, create_time = worker['pid'], worker.get('create_time')
        if pid and not pid_alive(pid, create_time):
            state.update(status='interrupted', error='桥接 worker 已退出；后端任务可能仍在执行，请先检查会话，勿自动重提交。')
    if (state['status'] in {'failed', 'interrupted'} or state.get('timeout_expired')) and not state.get('error_kind'):
        state['error_kind'] = classify_error(str(state.get('error') or ''), timeout_expired=state.get('timeout_expired', False))
    return state


def list_tasks(status='active', backend=None, parent_job_id='', limit=20):
    from .management import canonical_backend

    if status not in TASK_STATUSES | {'active', 'terminal', 'all'}:
        raise ValueError('Invalid task status')
    if type(limit) is not int or not 1 <= limit <= 200:
        raise ValueError('limit must be between 1 and 200')
    if backend is not None:
        backend = canonical_backend(backend)
    if parent_job_id:
        job_dir(parent_job_id)
    tasks = []
    skipped_errors = 0
    for directory in (STATE / 'jobs').glob('*'):
        if not directory.is_dir():
            continue
        try:
            state = get_task(directory.name)
            task_status = state['status']
            if ((status == 'active' and task_status in TERMINAL)
                    or (status == 'terminal' and task_status not in TERMINAL)):
                continue
            if status in TASK_STATUSES and status != task_status:
                continue
            if backend is not None and backend != state['backend']:
                continue
            if parent_job_id and parent_job_id != state.get('parent_job_id'):
                continue
            created_at = state.get('created_at', 0)
            if not isinstance(created_at, (int, float)):
                raise ValueError('Invalid task creation time')
            title = state.get('title')
            if title is None:
                title = _read_task_record(directory, 'request.json').get('title', '')
            tasks.append({
                'job_id': directory.name, 'backend': state['backend'], 'status': task_status,
                'title': title, 'model': state.get('model', ''),
                'created_at': created_at, 'updated_at': state.get('updated_at', created_at),
                'depth': state.get('depth', 0), 'parent_job_id': state.get('parent_job_id', ''),
                'error_kind': state.get('error_kind', ''), 'error': str(state.get('error') or '')[:200],
            })
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            skipped_errors += 1
    tasks.sort(key=lambda task: task['created_at'], reverse=True)
    return {'tasks': tasks[:limit], 'total_matched': len(tasks),
            'truncated': len(tasks) > limit, 'skipped_errors': skipped_errors}


def process_create_time(pid):
    if IS_WINDOWS:
        try:
            return psutil.Process(pid).create_time()
        except (psutil.Error, OSError):
            return None
    try:
        probe = subprocess.run(['ps', '-p', str(pid), '-o', 'lstart='], capture_output=True, text=True,
                               env={**os.environ, 'LC_ALL': 'C', 'TZ': 'UTC'})
    except (OSError, subprocess.SubprocessError):
        return None
    return (' '.join(probe.stdout.split()) or None) if probe.returncode == 0 else None


def pid_alive(pid, expected_create_time=None):
    if type(pid) is not int or pid <= 0:
        return False
    if expected_create_time is not None and process_create_time(pid) != expected_create_time:
        return False
    if IS_WINDOWS:
        return psutil.pid_exists(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # Legacy workers may be unreaped children of a still-running MCP.
    probe = subprocess.run(['ps', '-p', str(pid), '-o', 'stat='], capture_output=True, text=True)
    return probe.returncode == 0 and not probe.stdout.strip().startswith('Z')


def child_delegation_env(ctx):
    chain = [*ctx.request.get('call_chain', []), ctx.request['backend']]
    return {
        'RAINCOAT_BUCK_PARENT_JOB': ctx.job_id,
        'RAINCOAT_BUCK_DEPTH': str(int(ctx.request.get('depth', 0)) + 1),
        'RAINCOAT_BUCK_CALL_CHAIN': '>'.join(chain),
    }


def _worker_job_id(command):
    if 'raincoat_buck' in command:
        match = re.search(r'(?:^|\s)_worker\s+([a-f0-9]{32})(?:\s|$)', command)
        if match:
            return match[1]
    return ''


def _ancestor_job_id():
    if IS_WINDOWS:
        try:
            for parent in psutil.Process().parents():
                try:
                    job_id = _worker_job_id(' '.join(parent.cmdline()))
                except psutil.Error:
                    continue
                if job_id:
                    return job_id
        except psutil.Error:
            pass
        return ''
    pid = os.getppid()
    seen = set()
    while pid > 1 and pid not in seen:
        seen.add(pid)
        try:
            probe = subprocess.run(['ps', '-o', 'ppid=,command=', '-p', str(pid)],
                                   capture_output=True, text=True)
            if probe.returncode:
                break
            ppid, command = probe.stdout.strip().split(maxsplit=1)
            pid = int(ppid)
        except (OSError, ValueError, subprocess.SubprocessError):
            break
        if job_id := _worker_job_id(command):
            return job_id
    return ''


def _read_task_record(directory, name):
    try:
        record = read_json(directory / name)
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def detect_caller_origin():
    env_parent = os.environ.get('RAINCOAT_BUCK_PARENT_JOB', '')
    try:
        env_depth = int(os.environ.get('RAINCOAT_BUCK_DEPTH', '0'))
    except ValueError:
        env_depth = 0
    # The nearest observed worker takes priority over inherited environment hints.
    ancestor = _ancestor_job_id()
    parent = ancestor or env_parent
    if not parent and env_depth <= 0:
        return dict(origin='top_level', parent_job_id='', depth=0, call_chain=[])

    request, state = {}, {}
    if JOB_ID.fullmatch(parent):
        directory = job_dir(parent)
        request = _read_task_record(directory, 'request.json')
        state = _read_task_record(directory, 'state.json')
    parent_backend = request.get('backend') or state.get('backend')
    parent_depth = request.get('depth', state.get('depth', 0))
    parent_chain = request.get('call_chain', state.get('call_chain'))
    env_chain = [name for name in os.environ.get('RAINCOAT_BUCK_CALL_CHAIN', '').split('>') if name]
    if ancestor and env_parent != ancestor:
        env_depth = 0
        env_chain = []
    if parent_backend and isinstance(parent_chain, list):
        chain = [*parent_chain, parent_backend]
    elif parent_backend and env_chain[-1:] != [parent_backend]:
        chain = [parent_backend]
    else:
        chain = env_chain
    parent_tools = request.get('allowed_tools', state.get('allowed_tools'))
    return dict(
        origin='job', parent_job_id=parent if JOB_ID.fullmatch(parent) else '',
        depth=max(1, env_depth, parent_depth + 1 if type(parent_depth) is int else 1),
        call_chain=chain,
        parent_allow_delegation=request.get('allow_delegation', state.get('allow_delegation')) is True,
        parent_sandbox=state.get('sandbox_effective') or state.get('sandbox') or request.get('sandbox')
        or ('read-only' if parent_backend in {'gpt', 'agy', 'claude'} else ''),
        parent_allowed_tools=(parent_tools if isinstance(parent_tools, list) else [])
        if parent_backend == 'workbuddy' else None,
    )


def ready(state):
    return state['status'] in TERMINAL | ATTENTION


def returned(state, transport):
    result = dict(state)
    result['returned_at'] = time.time()
    result['wait_transport'] = transport
    if result.get('backend_completed_at'):
        result['completion_delivery_ms'] = round(1000 * max(0, result['returned_at'] - result['backend_completed_at']), 3)
    if not ready(result):
        result['next'] = '立即调用 agent_wait_task(job_id, timeout_seconds=25) 持续有界等待；不要 sleep 或稀疏轮询。'
    return result


async def wait_task(job_id, timeout_seconds=25):
    if not 0 <= timeout_seconds <= 50:
        raise ValueError('wait timeout must be between 0 and 50 seconds')
    deadline = time.monotonic() + timeout_seconds
    while True:
        state = get_task(job_id)
        if ready(state) or time.monotonic() >= deadline:
            return returned(state, 'snapshot')
        remaining = deadline - time.monotonic()
        if IS_WINDOWS:
            await asyncio.sleep(min(0.05, remaining))
            continue
        try:
            reader, writer = await asyncio.open_unix_connection(str(socket_path(job_id)), limit=16 * 1024 * 1024)
        except (FileNotFoundError, ConnectionRefusedError):
            # Covers worker startup and existing v1 jobs with no notification socket.
            await asyncio.sleep(min(0.05, remaining))
            continue
        try:
            writer.write(json.dumps({'timeout_seconds': remaining}).encode() + b'\n')
            await writer.drain()
            async with asyncio.timeout(remaining + 0.2):
                raw = await reader.readline()
            if raw:
                json.loads(raw)  # Only a notification crosses the socket, never the result body.
                return returned(get_task(job_id), 'unix_socket')
        except (TimeoutError, ConnectionResetError):
            pass
        finally:
            writer.close()
            await writer.wait_closed()


async def group_alive(group_id):
    # A CLI leader may exit before its tools; zombies cannot execute work.
    result = await asyncio.to_thread(subprocess.run, ['ps', '-axo', 'pgid=,stat='], capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError('Cannot verify agent process group termination')
    return any(parts[0] == str(group_id) and not parts[1].startswith('Z')
               for line in result.stdout.splitlines() if len(parts := line.split()) == 2)


def spawn_options():
    if IS_WINDOWS:
        return {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP}
    return {'start_new_session': True}


async def stop_process(process, *, group_alive_fn=None):
    if process.returncode is not None:
        await process.wait()
        return
    try:
        await asyncio.wait_for(process.wait(), timeout=0.05)
        return
    except TimeoutError:
        pass
    if IS_WINDOWS:
        await asyncio.to_thread(stop_windows_process_tree, process.pid)
        try:
            await asyncio.wait_for(process.wait(), timeout=5)
        except TimeoutError as error:
            raise RuntimeError('Windows agent process did not stop') from error
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        await process.wait()
        return
    except PermissionError:
        try:
            await asyncio.wait_for(process.wait(), timeout=0.2)
            return
        except TimeoutError:
            raise RuntimeError('Cannot terminate agent process group')
    is_alive = group_alive if group_alive_fn is None else group_alive_fn
    deadline = time.monotonic() + 3
    while await is_alive(process.pid) and time.monotonic() < deadline:
        await asyncio.sleep(0.05)
    if await is_alive(process.pid):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    await process.wait()
    deadline = time.monotonic() + 1
    while await is_alive(process.pid):
        if time.monotonic() >= deadline:
            raise RuntimeError('Agent descendants are still alive; cancellation not confirmed')
        await asyncio.sleep(0.05)


def stop_windows_process_tree(pid):
    try:
        parent = psutil.Process(pid)
        descendants = parent.children(recursive=True)
    except psutil.NoSuchProcess:
        return
    for child in reversed(descendants):
        try:
            child.kill()
        except psutil.NoSuchProcess:
            pass
    try:
        parent.kill()
    except psutil.NoSuchProcess:
        pass
    alive = psutil.wait_procs(descendants, timeout=5)[1]
    if alive:
        raise RuntimeError('Windows agent descendants are still alive; cancellation not confirmed')


def try_lock_file(lock):
    if IS_WINDOWS:
        import msvcrt
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as error:
            raise BlockingIOError('Session lock is held') from error
    else:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)


async def acquire_session_lock(ctx, backend, session_id):
    lock = lock_path(backend, session_id).open('a+')
    deadline = time.monotonic() + 5
    try:
        while True:
            try:
                try_lock_file(lock)
                lock.seek(0)
                lock.truncate()
                lock.write(ctx.job_id)
                lock.flush()
                return lock
            except BlockingIOError:
                if IS_WINDOWS:
                    if time.monotonic() >= deadline:
                        raise RuntimeError(f'该 {backend} 会话已有任务在执行，或前序任务仍在清理。') from None
                    if ctx.cancelled():
                        raise RuntimeError('Cancelled while waiting for session cleanup')
                    await asyncio.sleep(0.05)
                    continue
                lock.seek(0)
                previous = lock.read().strip()
                try:
                    previous_state = get_task(previous)
                except (ValueError, FileNotFoundError):
                    previous_state = {}
                if previous_state.get('status') not in TERMINAL:
                    raise RuntimeError(f'该 {backend} 会话已有桥接任务在执行。') from None
                if time.monotonic() >= deadline:
                    raise RuntimeError(f'前序 {backend} 已完成但仍未释放会话，请稍后续接。') from None
                if ctx.cancelled():
                    raise RuntimeError('Cancelled while waiting for completed session cleanup')
                await asyncio.sleep(0.05)
    except BaseException:
        lock.close()
        raise


class Worker:
    def __init__(self, job_id):
        self.job_id = job_id
        self.directory = job_dir(job_id)
        self.request = read_json(self.directory / 'request.json')
        self.state = read_json(self.directory / 'state.json')
        pid = os.getpid()
        self.state.update(worker_pid=pid, worker_create_time=process_create_time(pid), status='starting')
        self.waiters = set()
        self.handlers = set()
        self.last_save = 0.0
        self.server = None
        self.path = None

    async def start(self):
        self.path = socket_path(self.job_id)
        if self.path:
            self.path.unlink(missing_ok=True)
            self.server = await asyncio.start_unix_server(self.handle_waiter, str(self.path), limit=1024)
        self.save()

    def save(self, *, streaming=False):
        now = time.monotonic()
        if streaming and now - self.last_save < 0.1:
            return
        self.last_save = now
        self.state['updated_at'] = time.time()
        if ready(self.state):
            self.state['persisted_at'] = self.state['updated_at']
        # Persist before signaling; waiting clients recheck after subscribing.
        atomic_json(self.directory / 'state.json', self.state)
        if ready(self.state):
            for event in self.waiters:
                event.set()

    async def handle_waiter(self, reader, writer):
        task = asyncio.current_task()
        self.handlers.add(task)
        event = asyncio.Event()
        self.waiters.add(event)
        try:
            async with asyncio.timeout(2):
                request = json.loads(await reader.readline())
            duration = max(0, min(float(request.get('timeout_seconds', 25)), 50))
            if not ready(self.state):
                try:
                    async with asyncio.timeout(duration):
                        await event.wait()
                except TimeoutError:
                    pass
            writer.write(b'{"state_available":true}\n')
            await writer.drain()
        except (ConnectionError, ValueError, TimeoutError):
            pass
        finally:
            self.waiters.discard(event)
            self.handlers.discard(task)
            writer.close()
            await writer.wait_closed()

    async def close(self):
        if self.server:
            self.server.close()
            await self.server.wait_closed()
        for event in self.waiters:
            event.set()
        if self.handlers:
            await asyncio.gather(*list(self.handlers), return_exceptions=True)
        if self.path:
            self.path.unlink(missing_ok=True)

    def log_event(self, message):
        message = {**message, 'bridge_received_at': time.time()}
        with open(self.directory / 'events.jsonl', 'a', encoding='utf-8', opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
            f.write(json.dumps(message, ensure_ascii=False) + '\n')

    def cancelled(self):
        return (self.directory / 'cancel.json').exists()
