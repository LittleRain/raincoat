"""Buck exposes caller-selected local agents through one MCP server."""
from __future__ import annotations
import argparse
import asyncio
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import time
import threading
from typing import Literal
import uuid
from . import bitto, management, shared

Backend = Literal['bitto', 'workbuddy', 'gpt', 'agy', 'claude', 'codex']
BACKEND_NAMES = (*management.BACKENDS, 'codex')
SANDBOX_BACKENDS = {'gpt', 'agy', 'claude'}


def compact(state, include_details=False, *, legacy=False):
    result = dict(state)
    result.setdefault('backend', 'bitto')
    result['result_path'] = str(shared.job_dir(result['job_id']) / 'state.json')
    if result.get('status') == 'failed' and result.get('error_kind') == 'quota':
        result['alternatives'] = shared.quota_alternatives(result['backend'])
        result['alternatives_hint'] = '可根据本机后端状态手动选择后端重新提交。'
    if not include_details:
        calls = result.pop('tool_calls', [])
        result['tool_call_count'] = len(calls)
        usage = result.pop('message_usage', [])
        result['message_usage_count'] = len(usage)
        if legacy:
            result['tool_calls'] = [{**x, 'result':str(x.get('result',''))[:1000]} for x in calls[-4:]]
            result['message_usage'] = usage[-3:]
        if result['status'] not in shared.TERMINAL:
            returned_at = result.get('returned_at', time.time())
            updated_at = result.get('updated_at', result.get('created_at', returned_at))
            running = [call for call in calls if call.get('status') == 'running']
            completed = [call for call in calls if call.get('status') in shared.TERMINAL | {'completed'}]
            tool = (running or completed or [{}])[-1].get('name')
            result['progress'] = dict(
                idle_seconds=round(max(0.0, returned_at - updated_at), 1),
                tool_call_count=len(calls), current_tool=tool,
                text_preview=(result.get('streaming_text') or result.get('text') or '')[-500:],
            )
            if not legacy:
                result['text'] = ''
        result.pop('streaming_text', None)
        if len(result.get('text','')) > 32000:
            result['text'] = result['text'][:32000]
            result['text_truncated'] = True
    return result


def status(backend: Backend | None = None, include_models=False):
    from .health import with_cached_check

    if backend is not None:
        return with_cached_check(management.probe_backend(backend, include_models))
    reports = {name: with_cached_check(management.probe_backend(name, include_models)) for name in management.BACKENDS}
    return {'backends': reports, 'pending_integrations': management.pending_integrations(backend_reports=reports)}


async def verify_status(backend=None, include_models=False):
    from .health import verify_backends

    names = management.BACKENDS if backend is None else (management.canonical_backend(backend),)
    local = await asyncio.gather(*(asyncio.to_thread(management.probe_backend, name, include_models) for name in names))
    results = await verify_backends(dict(zip(names, local)))
    if backend is not None:
        return results[names[0]]
    pending = await asyncio.to_thread(management.pending_integrations, backend_reports=results)
    return {'backends': results, 'pending_integrations': pending}


def resume_options(job_id):
    state = shared.get_task(job_id)
    if state['status'] == 'interrupted':
        raise ValueError('原任务状态不确定，请先在后端检查原会话。')
    if state['status'] not in shared.TERMINAL:
        raise ValueError('原任务仍在执行或等待授权，结束后再续接。')
    session_id = state.get('session_id')
    if not session_id:
        raise ValueError('原任务没有可续接的会话 ID。')
    try:
        original = shared.read_json(shared.job_dir(job_id) / 'request.json')
    except FileNotFoundError:
        raise ValueError('缺少原任务的请求记录，无法确认目录和权限。') from None
    if 'cwd' not in original:
        raise ValueError('缺少原任务的工作目录记录，无法安全续接。')
    return {
        'backend': state['backend'], 'session_id': session_id, 'cwd': original['cwd'],
        'title': original.get('title', '本地 Agent 委派任务'),
        'project': original.get('project', 'default'),
        'model': original.get('model') or state.get('model') or '',
        'allowed_tools': original.get('allowed_tools'), 'sandbox': original.get('sandbox', ''),
        'allow_delegation': original.get('allow_delegation', False), 'network': original.get('network'),
    }


def validate_delegation(backend, sandbox, allowed_tools, caller):
    if caller['origin'] == 'job':
        if not caller['parent_allow_delegation']:
            raise ValueError('当前运行在 Buck 叶子子任务中，默认禁止再次调用 agent_submit_task 派发任务。')
        if caller['depth'] >= shared.MAX_DELEGATION_DEPTH:
            raise ValueError(f'超出 Buck 最大委派深度上限 ({shared.MAX_DELEGATION_DEPTH})，拒绝提交。')
        chain = caller['call_chain']
        if backend in chain:
            raise ValueError(f'检测到后端调用环路 ({chain} -> {backend})，拒绝提交。')
        parent_sandbox = caller['parent_sandbox']
        parent_tools = caller['parent_allowed_tools']
        if parent_sandbox == 'read-only' and (backend == 'bitto' or (backend == 'workbuddy' and allowed_tools)):
            raise ValueError('只读父任务不能委派给 Bitto 或向 WorkBuddy 授予工具。')
        if parent_sandbox and shared.SANDBOX_RANK.get(sandbox, 0) > shared.SANDBOX_RANK.get(parent_sandbox, 0):
            raise ValueError('子任务的 sandbox 不得超过父任务生效的权限。')
        if parent_tools is not None:
            if backend == 'workbuddy' and not set(allowed_tools).issubset(parent_tools):
                raise ValueError('子任务的 allowed_tools 必须是父任务授权工具的子集。')
            if not parent_tools and shared.SANDBOX_RANK.get(sandbox, 0) > 0:
                raise ValueError('父任务未获任何工具授权，子任务不得申请写入或全权。')


def submit_task(backend: Backend, prompt: str, title='本地 Agent 委派任务', project='default', model='',
                cwd='', session_id='', timeout_seconds=10800, allowed_tools=None, sandbox='',
                allow_delegation=False, network=None, *, _resuming=False):
    backend = management.canonical_backend(backend)
    if not prompt.strip():
        raise ValueError('prompt must not be empty')
    if not 1 <= timeout_seconds <= 86400:
        raise ValueError('execution timeout must be between 1 and 86400 seconds')
    if session_id:
        uuid.UUID(session_id)
    if cwd and (not Path(cwd).expanduser().is_absolute() or not Path(cwd).expanduser().is_dir()):
        raise ValueError('cwd must be an existing absolute directory')
    if allowed_tools and (not isinstance(allowed_tools, list) or any(
        not isinstance(tool, str) or not re.fullmatch(
            r'(?:mcp__buck__\*|[A-Za-z][A-Za-z0-9_]*(?:\([^\r\n]*\))?)', tool)
        for tool in allowed_tools
    )):
        raise ValueError('allowed_tools must contain explicit tool names or Tool(rule) patterns')
    if allowed_tools and backend != 'workbuddy':
        raise ValueError('allowed_tools applies only to WorkBuddy; use sandbox to authorize GPT/Antigravity/Claude access')
    if sandbox and (backend not in SANDBOX_BACKENDS or sandbox not in shared.SANDBOX_RANK):
        raise ValueError('sandbox applies only to GPT and Antigravity or Claude: read-only, workspace-write or danger-full-access')
    if network is not None and (backend != 'gpt' or type(network) is not bool):
        raise ValueError('network accepts a boolean and applies only to GPT/Codex')
    sandbox = sandbox or ('read-only' if backend in SANDBOX_BACKENDS else '')
    allowed_tools = allowed_tools or []
    caller = shared.detect_caller_origin()
    validate_delegation(backend, sandbox, allowed_tools, caller)
    provenance = {key: caller[key] for key in ('origin', 'parent_job_id', 'depth', 'call_chain')}
    provenance['allow_delegation'] = allow_delegation
    provenance['prompt_hash'] = hashlib.sha256(prompt.strip().encode('utf-8')).hexdigest()
    effective_cwd = str(Path(cwd).expanduser()) if cwd else ('' if backend == 'bitto' else str(Path.home()))
    request = dict(backend=backend,prompt=prompt,title=title,project=project,model=model,
                   cwd=effective_cwd,session_id=session_id,
                   timeout_seconds=timeout_seconds, allowed_tools=allowed_tools, sandbox=sandbox,
                   network=network, **provenance)
    with shared.job_index_lock():
        shared.check_job_limits(backend, provenance['prompt_hash'], origin=caller['origin'],
                                parent_job_id=caller['parent_job_id'], resuming=_resuming)
        state = _queue_task(request, provenance)
        _start_worker(state)
    return state


def _start_worker(state):
    job_id = state['job_id']
    directory = shared.job_dir(job_id)
    try:
        with open(directory/'worker.log','a',opener=lambda p,flags:os.open(p,flags,0o600)) as log:
            process = subprocess.Popen([sys.executable,'-m','raincoat_buck','_worker',job_id],
                                       stdin=subprocess.DEVNULL,stdout=log,stderr=log,**shared.spawn_options(),
                                       env={**os.environ,'PYTHONPATH':str(Path(__file__).resolve().parents[1])+os.pathsep+os.environ.get('PYTHONPATH','')})
    except Exception as error:
        finished_at = time.time()
        state.update(status='failed', error=f'后台 worker 启动失败：{error}', error_kind='runtime',
                     finished_at=finished_at, updated_at=finished_at)
        shared.atomic_json(directory / 'state.json', state)
        raise
    create_time = shared.process_create_time(process.pid)
    threading.Thread(target=process.wait, daemon=True, name='agent-worker-reaper').start()
    shared.atomic_json(directory/'worker.json', {'pid': process.pid, 'create_time': create_time})


def _queue_task(request, provenance):
    backend = request['backend']
    if backend == 'bitto':
        request.update(ws_url=bitto.discover_ws(), model=request['model'] or bitto.settings_model())
        bitto.token()
    elif backend == 'workbuddy':
        request['model'] = request['model'] or 'deepseek-v4.1-flash'
        from . import workbuddy
        discovery = workbuddy.status()
        if not discovery['installed']:
            raise RuntimeError('WorkBuddy not installed')
        if discovery.get('model_catalog_error'):
            raise RuntimeError(discovery['model_catalog_error'])
        if not discovery['execution_ready']:
            raise RuntimeError(discovery['note'])
        workbuddy.validate_model(request['model'])
    elif backend == 'gpt':
        from . import gpt
        discovery = gpt.status()
        if not discovery['execution_ready']:
            raise RuntimeError('Codex CLI not installed; install codex and run codex login')
    elif backend == 'agy':
        from . import agy
        discovery = agy.status()
        if not discovery['execution_ready']:
            raise RuntimeError('Antigravity CLI not installed; install agy from https://antigravity.google/cli and sign in')
    else:
        from . import claude
        if not claude.status()['execution_ready']:
            raise RuntimeError('Claude Code CLI not installed; install claude and sign in')
    job_id = uuid.uuid4().hex
    directory = shared.job_dir(job_id)
    shared.atomic_json(directory / 'request.json', request)
    created_at = time.time()
    state = dict(job_id=job_id,backend=backend,status='queued',session_id=request['session_id'],model=request['model'],
                 title=request['title'], created_at=created_at, updated_at=created_at, text='',tool_calls=[],
                 message_usage=[],event_log=str(directory/'events.jsonl'), **provenance)
    if backend == 'gpt':
        state['network_effective'] = gpt.network_effective(request)
    shared.atomic_json(directory/'state.json',state)
    return state


async def submit_and_wait(backend, prompt, *, wait_seconds=25, resume_from_job_id='', legacy=False, **kwargs):
    if not 0 <= wait_seconds <= 50:
        raise ValueError('wait_seconds must be between 0 and 50')
    if resume_from_job_id:
        if backend is not None or kwargs.get('network') is not None or any(kwargs.get(name) for name in (
            'title', 'project', 'model', 'cwd', 'session_id', 'allowed_tools', 'sandbox', 'allow_delegation',
        )):
            raise ValueError('按任务 ID 续接时只传新指令和等待或执行超时，沿用原后端、目录和权限。')
        original = await asyncio.to_thread(resume_options, resume_from_job_id)
        backend = original.pop('backend')
        kwargs.update(original)
    if backend is None:
        raise ValueError('新任务须指定 backend；续接任务可使用 resume_from_job_id。')
    kwargs.setdefault('title', '本地 Agent 委派任务')
    kwargs.setdefault('project', 'default')
    state = await asyncio.to_thread(submit_task, backend, prompt, _resuming=bool(resume_from_job_id), **kwargs)
    return compact(await shared.wait_task(state['job_id'], wait_seconds), legacy=legacy)


def cancel_task(job_id):
    with shared.job_index_lock():
        state = shared.get_task(job_id)
        requested_at = time.time()
        if state['status'] not in shared.TERMINAL:
            shared.atomic_json(shared.job_dir(job_id) / 'cancel.json', {'requested_at': requested_at})
        cascaded = list(shared.active_descendants(job_id))
        for child_id in cascaded:
            shared.atomic_json(shared.job_dir(child_id) / 'cancel.json',
                               {'requested_at': requested_at, 'cascaded_from': job_id})
    if state['status'] in shared.TERMINAL:
        return {**compact(state), 'cascaded_job_ids': cascaded}
    return {'job_id':job_id,'backend':state['backend'],'status':'cancellation_requested',
            'cascaded_job_ids': cascaded,
            'next':'调用 agent_wait_task 等待实际终止确认。'}


def respond_permission(job_id,request_id,allow):
    state = shared.get_task(job_id)
    if state['backend'] != 'bitto':
        raise ValueError('仅 Bitto 支持交互授权；WorkBuddy 使用 allowed_tools，GPT、Antigravity 与 Claude 使用 sandbox')
    pending = state.get('permission',{})
    if state['status'] != 'waiting_permission' or pending.get('requestId',pending.get('request_id')) != request_id:
        raise ValueError('No matching pending permission request')
    shared.atomic_json(shared.job_dir(job_id)/'permission-response.json',{'requestId':request_id,'allow':allow,'remember':False})
    return {'job_id':job_id,'status':'permission_response_queued'}


async def run_worker(job_id):
    ctx = shared.Worker(job_id)
    try:
        await ctx.start()
        if ctx.cancelled():
            ctx.state.update(status='cancelled',finished_at=time.time());ctx.save();return
        if ctx.request['backend'] == 'bitto':
            await bitto.run(ctx)
        elif ctx.request['backend'] == 'workbuddy':
            from . import workbuddy
            await workbuddy.run(ctx)
        elif ctx.request['backend'] == 'gpt':
            from . import gpt
            await gpt.run(ctx)
        elif ctx.request['backend'] == 'agy':
            from . import agy
            await agy.run(ctx)
        else:
            from . import claude
            await claude.run(ctx)
    except Exception as e:
        if ctx.state['status'] not in shared.TERMINAL:
            running = {'submitted', 'running', 'cancelling'} | shared.ATTENTION
            ctx.state.update(
                status='interrupted' if ctx.state['status'] in running else 'failed', error=str(e),
                error_kind=shared.classify_error(
                    str(e), denied=isinstance(e, PermissionError),
                    timeout_expired=isinstance(e, TimeoutError) or ctx.state.get('timeout_expired', False)),
                finished_at=time.time(),
            )
            ctx.save()
    finally:
        await ctx.close()


def serve_mcp():
    from mcp.server.fastmcp import FastMCP
    legacy = os.environ.get('LOCAL_AGENT_MCP_LEGACY_TOOLS') == '1'
    mcp = FastMCP('buck', log_level='WARNING', instructions=(
        'Buck 是本机各 Agent 共用的委派总线。新任务由调用方显式指定 backend。'
        '用 agent_status 查看本机后端、能力和接入待办，include_models=true 返回完整的可发现模型清单。'
        'model_call.status=passed 表示近期实测成功；需要确认时传 verify=true，用短任务验证后再派活。'
        'agent_submit_task 接受 bitto、workbuddy、codex（gpt）、agy（Antigravity CLI）或 claude（Claude Code）。'
        '提交默认等待 25 秒，wait_seconds=0 立即返回任务快照。'
        '用 agent_list_tasks 查询活跃和历史任务。用 agent_wait_task 取回结果；等待超时不取消任务。'
        '按原 job_id 续接时只传 resume_from_job_id 和新指令，原目录和权限沿用。'
        'CLI 子任务默认隔离用户 MCP，默认禁止递归派活。显式 allow_delegation=true 时仅开放 Buck MCP，子任务仍受深度、环路和权限检查。'
        'Bitto 使用桌面运行时。Codex、Antigravity 和 Claude Code 默认使用只读档。'
        'WorkBuddy 工具通过 allowed_tools 授权，GPT 可用 network 控制 workspace-write 沙箱的网络权限。'
    ))
    @mcp.tool()
    async def agent_status(backend: Backend | None = None, verify: bool = False, include_models: bool = False) -> dict:
        """查看本地条件和最近模型实测。verify=true 会实际调用默认模型；省略 backend 时检查所有后端。"""
        if verify:
            return await verify_status(backend, include_models)
        return await asyncio.to_thread(status, backend, include_models)
    @mcp.tool()
    async def agent_submit_task(
        prompt: str, backend: Backend | None = None, cwd: str = '', sandbox: str = '',
        allowed_tools: list[str] | None = None, resume_from_job_id: str = '',
        wait_seconds: float = 25, timeout_seconds: int = 10800,
        model: str = '', title: str | None = None, project: str | None = None, session_id: str = '',
        allow_delegation: bool = False, network: bool | None = None,
    ) -> dict:
        """新任务指定 backend 和 cwd。续接传 resume_from_job_id 和新指令。wait_seconds=0 立即返回。"""
        bitto_options = {key: value for key, value in {'title': title, 'project': project}.items()
                         if value is not None}
        return await submit_and_wait(
            backend, prompt, cwd=cwd, sandbox=sandbox, allowed_tools=allowed_tools,
            resume_from_job_id=resume_from_job_id, wait_seconds=wait_seconds,
            timeout_seconds=timeout_seconds, model=model, session_id=session_id, allow_delegation=allow_delegation,
            network=network,
            legacy=legacy, **bitto_options,
        )
    @mcp.tool()
    async def agent_wait_task(job_id:str,timeout_seconds:float=25,include_details:bool=False) -> dict:
        """timeout_seconds=0 立即查询；正数等到完成、需授权或超时。完整结果见 result_path。"""
        return compact(await shared.wait_task(job_id,timeout_seconds),include_details,legacy=legacy)
    @mcp.tool()
    async def agent_list_tasks(status: str = 'active', backend: Backend | None = None,
                               parent_job_id: str = '', limit: int = 20) -> dict:
        """按状态、后端或父任务 ID 查询任务摘要，最新的在前。"""
        return await asyncio.to_thread(shared.list_tasks, status, backend, parent_job_id, limit)
    @mcp.tool()
    def agent_cancel_task(job_id:str) -> dict:
        """请求停止任务；之后 wait_task 等待实际终止确认。"""
        return cancel_task(job_id)
    @mcp.tool()
    def agent_respond_permission(job_id:str,request_id:str,allow:bool) -> dict:
        """回答 Bitto 当前工具授权；仅在已有用户授权时允许，不记住全局授权。"""
        return respond_permission(job_id,request_id,allow)
    if legacy:
        @mcp.tool()
        async def agent_get_task(job_id: str, include_details: bool = False) -> dict:
            """兼容旧查询入口。同 agent_wait_task(timeout_seconds=0)。"""
            return await agent_wait_task(job_id, 0, include_details)

        @mcp.tool()
        async def bitto_status() -> dict:
            """兼容旧 Bitto 检查。"""
            return await agent_status('bitto')

        @mcp.tool()
        async def bitto_submit_task(
            prompt: str, title: str = '本地 Agent 委派任务', project: str = 'default',
            model: str = '', cwd: str = '', session_id: str = '',
            timeout_seconds: int = 10800, wait_seconds: float = 25,
        ) -> dict:
            """兼容旧 Bitto 提交。"""
            return await agent_submit_task(
                prompt, 'bitto', title=title, project=project, model=model, cwd=cwd,
                session_id=session_id, timeout_seconds=timeout_seconds, wait_seconds=wait_seconds,
            )

        @mcp.tool()
        async def bitto_get_task(job_id: str, wait_seconds: float = 25) -> dict:
            """兼容旧 Bitto 等待。"""
            if shared.get_task(job_id)['backend'] != 'bitto':
                raise ValueError('This job does not belong to Bitto')
            return await agent_wait_task(job_id, wait_seconds)

        mcp.add_tool(agent_cancel_task, name='bitto_cancel_task')
        mcp.add_tool(agent_respond_permission, name='bitto_respond_permission')
    mcp.run(transport='stdio')


def main():
    p=argparse.ArgumentParser(description=__doc__);sub=p.add_subparsers(dest='command',required=True)
    sub.add_parser('mcp')
    s=sub.add_parser('status');s.add_argument('backend',nargs='?',choices=BACKEND_NAMES);s.add_argument('--verify',action='store_true')
    s.add_argument('--include-models', action='store_true')
    s = sub.add_parser('tasks', help='list active and historical tasks')
    s.add_argument('--status', default='active', choices=sorted(shared.TASK_STATUSES | {'active', 'terminal', 'all'}))
    s.add_argument('--backend', choices=BACKEND_NAMES)
    s.add_argument('--parent-job-id', default='')
    s.add_argument('--limit', type=int, default=20)
    s=sub.add_parser('submit');s.add_argument('backend',choices=BACKEND_NAMES);s.add_argument('prompt',nargs='?',default='');s.add_argument('--prompt-file')
    for name,default in [('title','本地 Agent 委派任务'),('project','default'),('model',''),('cwd',''),('session-id','')]:s.add_argument('--'+name,default=default)
    s.add_argument('--timeout-seconds',type=int,default=10800);s.add_argument('--wait-seconds',type=float,default=25);s.add_argument('--allowed-tool',action='append',dest='allowed_tools')
    s.add_argument('--sandbox',choices=['read-only','workspace-write','danger-full-access'],default='')
    s.add_argument('--network', action=argparse.BooleanOptionalAction, default=None,
                   help='enable or disable GPT workspace-write network access')
    s.add_argument('--allow-delegation', action='store_true', help='expose only Buck MCP to this CLI task')
    s = sub.add_parser('resume')
    s.add_argument('resume_from_job_id')
    s.add_argument('prompt', nargs='?', default='')
    s.add_argument('--prompt-file')
    s.add_argument('--timeout-seconds', type=int, default=10800)
    s.add_argument('--wait-seconds', type=float, default=25)
    for name in ['get','wait','cancel','_worker']:
        s=sub.add_parser(name);s.add_argument('job_id')
        if name=='wait':s.add_argument('--timeout-seconds',type=float,default=25)
    a=vars(p.parse_args());command=a.pop('command')
    try:
        if command=='mcp':serve_mcp();return
        if command=='_worker':asyncio.run(run_worker(a['job_id']));return
        if command=='status':
            verify = a.pop('verify')
            result = asyncio.run(verify_status(**a)) if verify else status(**a)
        elif command=='tasks':result=shared.list_tasks(**a)
        elif command in ('submit', 'resume'):
            file=a.pop('prompt_file')
            if file:a['prompt']=Path(file).read_text(encoding='utf-8')
            backend=a.pop('backend', None);prompt=a.pop('prompt');result=asyncio.run(submit_and_wait(backend,prompt,**a))
        elif command=='wait':result=compact(asyncio.run(shared.wait_task(**a)))
        elif command=='get':result=compact(shared.get_task(a['job_id']))
        else:result=cancel_task(a['job_id'])
        print(json.dumps(result,ensure_ascii=True,indent=2))
    except Exception as e:
        print(json.dumps({'error':str(e)},ensure_ascii=True),file=sys.stderr);sys.exit(1)

if __name__=='__main__':main()
