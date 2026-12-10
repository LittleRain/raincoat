"""Non-secret per-user dependency paths; no DeepSeek Harness dependency."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from . import shared

HELPER_VERSION='0.7.9'


def runtime_file():
    return Path.home()/'.config/raincoat-buck/runtime.json'


def legacy_runtime_file():
    return Path.home()/'.config/raincoat-agent-mcp/runtime.json'


def settings():
    path=runtime_file()
    if not path.exists():
        # Installs from before the rename keep their dependency paths until the next save.
        path = legacy_runtime_file()
    current = shared.read_json(path) if path.exists() else {}
    if not isinstance(current, dict):
        raise ValueError(f'Runtime settings must be a JSON object: {path}')
    return current


def save_settings(**values):
    current = settings()
    updated = {**current, **values}
    if updated != current or (updated and not runtime_file().exists()):
        shared.atomic_json(runtime_file(), updated)


def helper_root():
    return Path.home()/'.local/share/raincoat-buck/workbuddy'


def helper_path():
    override=os.environ.get('WORKBUDDY_CREDENTIAL_HELPER') or settings().get('credential_helper')
    if override:return str(Path(override).expanduser()) if Path(override).expanduser().is_file() else None
    root=helper_root()/'node_modules/dsh-workbuddy-connect/lib'
    found=list(root.glob('host-heartbeat-*.js'))
    return str(found[0]) if len(found)==1 else None


def node_binary():
    override=os.environ.get('BUCK_NODE') or os.environ.get('LOCAL_AGENT_NODE')
    if override:return override if Path(override).is_file() else None
    for value in [settings().get('node'),shutil.which('node')]:
        if value and Path(value).is_file():return value
    return None


def codex_binary():
    def executable(value):
        if not value:
            return None
        path = Path(value).expanduser()
        if not path.is_file():
            return None
        if sys.platform != 'win32' or path.suffix.lower() == '.exe':
            return str(path)
        if path.suffix.lower() not in {'.cmd', '.bat'}:
            return None
        # npm exposes codex.cmd on Windows. Invoke its native binary directly so
        # model and workspace arguments never pass through cmd.exe parsing.
        for arch, package in (('x86_64-pc-windows-msvc', 'codex-win32-x64'),
                              ('aarch64-pc-windows-msvc', 'codex-win32-arm64')):
            for root in (path.parent / 'node_modules/@openai/codex',
                         path.parent / 'node_modules/@openai/codex/node_modules/@openai' / package):
                binary = root / 'vendor' / arch / 'bin/codex.exe'
                if binary.is_file():
                    return str(binary)
        return None

    override = os.environ.get('BUCK_CODEX') or os.environ.get('LOCAL_AGENT_CODEX')
    if override:
        return executable(override)
    for value in [settings().get('codex'), shutil.which('codex.exe'), shutil.which('codex')]:
        resolved = executable(value)
        if resolved:
            return resolved
    return None


def agy_binary():
    override=os.environ.get('BUCK_AGY') or os.environ.get('AGY_BINARY')
    if override:
        path=Path(override).expanduser()
        return str(path) if path.is_file() else None
    # MCP 进程的 PATH 常常不含 ~/.local/bin，官方安装器默认就装在那里。
    for value in [settings().get('agy'),shutil.which('agy'),str(Path.home()/'.local/bin/agy')]:
        if value and Path(value).expanduser().is_file():return str(Path(value).expanduser())
    return None


def claude_binary():
    executable = 'claude.exe' if sys.platform == 'win32' else 'claude'
    override = os.environ.get('BUCK_CLAUDE')
    candidates = [override] if override else [
        settings().get('claude'), shutil.which(executable), Path.home() / '.local/bin' / executable,
    ]
    for value in candidates:
        if value:
            path = Path(value).expanduser()
            if path.is_file() and (sys.platform != 'win32' or path.suffix.lower() == '.exe'):
                return str(path)
    return None


def runtime_version(binary):
    if not binary:
        return None
    try:
        result = subprocess.run([binary, '--version'], capture_output=True, text=True, timeout=5, check=True)
        return (result.stdout or result.stderr or '').strip() or None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def cli_contract(binary, help_args, required):
    output = ''
    if binary:
        try:
            result = subprocess.run([binary, *help_args, '--help'], capture_output=True, text=True,
                                    timeout=5, check=True)
            output = (result.stdout or '') + (result.stderr or '')
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    missing = [flag for flag in required if not re.search(
        r'(?<![\w-])' + re.escape(flag) + r'(?![\w-])', output)]
    return {'ok': not missing, 'missing': missing}


def node_check():
    binary=node_binary()
    if not binary:return {'available':False,'error':'WorkBuddy 需要 Node.js 22.19+（22系）或 24+，安装后重新运行 doctor。'}
    try:
        result=subprocess.run([binary,'--version'],capture_output=True,text=True,timeout=10,check=True)
        major,minor,*_=map(int,result.stdout.strip().lstrip('v').split('.'))
        supported=(major==22 and minor>=19) or major>=24
        return {'available':supported,'path':binary,'version':result.stdout.strip(),
                **({} if supported else {'error':'Node 版本不满足凭证辅助模块要求：22.19+（22系）或 24+'})}
    except (OSError,ValueError,subprocess.SubprocessError) as error:
        return {'available':False,'error':str(error)}


def install_workbuddy_helper():
    node=node_check()
    if not node['available']:raise RuntimeError(node['error'])
    npm=Path(node['path']).parent/('npm.cmd' if sys.platform == 'win32' else 'npm')
    if not npm.is_file():
        discovered=shutil.which('npm')
        if not discovered:raise RuntimeError('npm 不可用，请安装包含 npm 的 Node.js。')
        npm=Path(discovered)
    prefix=helper_root();prefix.mkdir(parents=True,exist_ok=True,mode=0o700)
    subprocess.run([str(npm),'install','--prefix',str(prefix),'--save-exact','--omit=dev','--ignore-scripts','--no-audit','--no-fund',
                    f'dsh-workbuddy-connect@{HELPER_VERSION}'],check=True,
                   stdout=sys.stderr,env={**os.environ,'PATH':str(Path(node['path']).parent)+os.pathsep+os.environ.get('PATH','')})
    # Discover from the managed prefix even when a stale override was configured.
    matches=list((prefix/'node_modules/dsh-workbuddy-connect/lib').glob('host-heartbeat-*.js'))
    if len(matches)!=1:raise RuntimeError('已安装辅助模块，但入口与预期版本不兼容。')
    save_settings(node=node['path'],credential_helper=str(matches[0]))
    return str(matches[0])
