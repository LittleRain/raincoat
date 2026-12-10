"""Session locking and streamed task execution for CLI adapters."""
import asyncio
from contextlib import ExitStack
import json
import os
import tempfile
import time

from . import shared


async def _send_prompt(stdin, prompt):
    try:
        stdin.write(prompt)
        await stdin.drain()
    except (BrokenPipeError, ConnectionResetError):
        pass  # A CLI can report its failure on stdout before reading stdin.
    finally:
        stdin.close()


async def run(ctx, args, consume_event, *, metadata, crash_message, clear_env=(), cwd=None,
              send_prompt=True, session_id=None, launch_payload=None, env=None,
              stop_fn=None, acquire_lock_fn=None):
    request, state = ctx.request, ctx.state
    backend = request['backend']
    stop = shared.stop_process if stop_fn is None else stop_fn
    if acquire_lock_fn is None:
        async def acquire_lock_fn(ctx, sid):
            return await shared.acquire_session_lock(ctx, backend, sid)

    resume_id = request.get('session_id')
    session_id = session_id or resume_id
    lock = process = reader = writer = None
    try:
        if session_id:
            lock = await acquire_lock_fn(ctx, session_id)
        if launch_payload is None:
            launch_payload = {**metadata, 'command': args, 'resume': bool(resume_id)}
        shared.atomic_json(ctx.directory / 'launch.json', launch_payload)
        state.update(metadata)
        if ctx.cancelled():
            state.update(status='cancelled', finished_at=time.time())
            ctx.save()
            return
        child_env = {key: value for key, value in os.environ.items() if key not in clear_env}
        child_env.update(shared.child_delegation_env(ctx))
        child_env.update(env or {})
        prompt = request['prompt'].encode() if send_prompt else None
        with ExitStack() as stack:
            log = stack.enter_context(open(ctx.directory / 'runtime.stderr.log', 'a',
                                           opener=lambda path, flags: os.open(path, flags, 0o600)))
            stdin = asyncio.subprocess.PIPE if send_prompt else None
            if send_prompt and shared.IS_WINDOWS:
                stdin = stack.enter_context(tempfile.TemporaryFile())
                stdin.write(prompt)
                stdin.seek(0)
            process = await asyncio.create_subprocess_exec(
                *args, stdin=stdin, stdout=asyncio.subprocess.PIPE, stderr=log,
                cwd=cwd, env=child_env, limit=16 * 1024 * 1024, **shared.spawn_options(),
            )
        state.update(status='submitted', runtime_pid=process.pid)
        ctx.save()
        if send_prompt and process.stdin:
            writer = asyncio.create_task(_send_prompt(process.stdin, prompt))
        deadline = time.monotonic() + request['timeout_seconds']
        reader = asyncio.create_task(process.stdout.readline())
        while state['status'] not in shared.TERMINAL:
            expired = time.monotonic() >= deadline
            if ctx.cancelled() or expired:
                state.update(status='cancelling', timeout_expired=expired)
                if expired:
                    reason = shared.classify_error(state.get('runtime_notice') or '')
                    state['error_kind'] = reason if reason != 'runtime' else 'timeout'
                ctx.save()
                await stop(process)
                state.update(status='cancelled', finished_at=time.time())
                ctx.save()
                return
            done, _ = await asyncio.wait({reader}, timeout=0.05)
            if not done:
                continue
            line = reader.result()
            if not line:
                raise RuntimeError(f'{crash_message} (exit code {process.returncode}); inspect runtime.stderr.log')
            reader = asyncio.create_task(process.stdout.readline())
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue
            ctx.log_event(event)
            previous = shared.activity(state)
            consume_event(state, event)
            if lock is None and state.get('session_id'):
                # Publish a resumable session only once its lock is held.
                lock = await acquire_lock_fn(ctx, state['session_id'])
            shared.save_event(ctx, previous)
    finally:
        tasks = [task for task in (reader, writer) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        try:
            if process:
                await stop(process)
        finally:
            if lock:
                lock.close()
