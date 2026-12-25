#!/usr/bin/env python3
"""Track agent quota and resume supported CLI sessions."""

from __future__ import annotations

import argparse
import fcntl
import json
import math
import os
import plistlib
import re
import select
import shutil
import shlex
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import uuid
import urllib.error
import urllib.request
from urllib.parse import urlparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path

APP_NAME = "Codex Quota Companion"
LABEL = "local.codex-quota-companion"
DEFAULT_PROMPT = (
    "Continue the original task from this session. First inspect its current state and "
    "the workspace changes. Complete only unfinished work, verify the result, and "
    "stop if user input or approval is required."
)
WARMUP_PROMPT = "Reply with READY. Do not use tools, edit files, or start another task."
LIMIT_PATTERN = re.compile(r"rate.?limit|usage.?limit|quota|five.hour|5.hour", re.I)
BUSY_PATTERN = re.compile(r"thread(?:-store conflict|/resume).*already has (?:an active|a live local) writer", re.I)
BACKEND_VERSION = "0.7.0"
KEYCHAIN_SERVICE = "local.taskrelay.minimax"
EMPTY_USAGE = {"allowed": None, "primary": None, "secondary": None}
CODEX_FALLBACK_CANDIDATES = ("/opt/homebrew/bin/codex", "/usr/local/bin/codex")
CODEX_VERSION_TIMEOUT_SECONDS = 5
APP_SERVER_TIMEOUT_SECONDS = 12
APP_SERVER_STDERR_LIMIT = 64 * 1024


def default_subscriptions():
    return {
        "gpt": {"id": "gpt", "name": "GPT / OpenAI", "quota_source": "codex-app-server",
                "credential_status": "unknown", "monitor_enabled": False, "auto_resume": True,
                "weekly_reserve_percent": 0, "usage": dict(EMPTY_USAGE), "last_poll_at": None, "last_error": None},
        "minimax": {"id": "minimax", "name": "MiniMax", "quota_source": "minimax-api-keychain",
                    "region": None, "credential_status": "unknown", "monitor_enabled": True,
                    "auto_resume": True, "weekly_reserve_percent": 0, "usage": dict(EMPTY_USAGE),
                    "last_poll_at": None, "last_error": None},
        "antigravity": {"id": "antigravity", "name": "Antigravity", "quota_source": "official-cli-events",
                         "credential_status": "unknown", "monitor_enabled": False, "auto_resume": False,
                         "weekly_reserve_percent": 0, "quota_buckets": {}, "last_poll_at": None,
                         "last_error": None, "agy_path": None, "connected": False},
    }


def migrate_state(state):
    """Add schema v2 while preserving the original top-level interface."""
    state.setdefault("jobs", [])
    state.setdefault("monitor_enabled", False)
    state.setdefault("notifications", True)
    state.setdefault("warmup", None)
    if isinstance(state.get("warmup"), dict):
        warmup = state["warmup"]
        if "targets" not in warmup:
            warmup["targets"] = ["gpt"]
        else:
            raw_targets = warmup["targets"] if isinstance(warmup["targets"], list) else []
            warmup["targets"] = list(dict.fromkeys(target for target in raw_targets
                                                   if target in ("gpt", "minimax")))
    state.setdefault("usage", dict(EMPTY_USAGE))
    state.setdefault("last_poll_at", None)
    state.setdefault("last_error", None)
    state["schema_version"] = 2
    state["backend_version"] = BACKEND_VERSION
    subscriptions = default_subscriptions()
    for key, value in (state.get("subscriptions") or {}).items():
        if key in subscriptions and isinstance(value, dict):
            subscriptions[key].update(value)
    subscriptions["gpt"]["monitor_enabled"] = state.get("monitor_enabled", False)
    # Antigravity is intentionally manual-only; never carry an old/unknown auto flag.
    subscriptions["antigravity"]["auto_resume"] = False
    if "usage" in state:
        subscriptions["gpt"]["usage"] = state.get("usage") or dict(EMPTY_USAGE)
    if state.get("last_poll_at"):
        subscriptions["gpt"]["last_poll_at"] = state["last_poll_at"]
    if state.get("last_error"):
        subscriptions["gpt"]["last_error"] = state["last_error"]
    state["subscriptions"] = subscriptions
    state.setdefault("agent_overrides", {})
    state.setdefault("agents", [])
    return state


def read_state() -> dict:
    path = data_dir() / "state.json"
    return migrate_state(json.loads(path.read_text()) if path.exists() else {})


def data_dir() -> Path:
    override = os.environ.get("CODEX_QUOTA_COMPANION_HOME")
    return Path(override).expanduser() if override else Path.home() / "Library" / "Application Support" / APP_NAME


def ensure_data_dir() -> Path:
    directory = data_dir()
    directory.mkdir(parents=True, exist_ok=True)
    directory.chmod(0o700)
    return directory


@contextmanager
def locked_state():
    directory = ensure_data_dir()
    with (directory / "state.lock").open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state_file = directory / "state.json"
        state = migrate_state(json.loads(state_file.read_text()) if state_file.exists() else {})
        try:
            yield state
        finally:
            fd, temporary = tempfile.mkstemp(prefix="state-", dir=directory)
            try:
                with os.fdopen(fd, "w") as output:
                    json.dump(state, output, ensure_ascii=False, indent=2)
                    output.write("\n")
                os.chmod(temporary, 0o600)
                os.replace(temporary, state_file)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)


def parse_at(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace(" ", "T"))
    except ValueError as error:
        raise argparse.ArgumentTypeError("Use YYYY-MM-DD HH:MM with an optional timezone") from error
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()
    return parsed


def real_directory(value: str) -> str:
    path = Path(value).expanduser().resolve()
    if not path.is_dir():
        raise argparse.ArgumentTypeError(f"Directory does not exist: {path}")
    return str(path)


def discover_agy(configured=None, *, home=None, env=None) -> str | None:
    """Find the CLI without invoking it, including from LaunchAgent."""
    home = home or Path.home()
    env = os.environ if env is None else env
    if configured:
        path = Path(configured).expanduser()
        return str(path.resolve()) if path.is_absolute() and path.is_file() and os.access(path, os.X_OK) else None
    for directory in [str(home / ".local" / "bin"), *env.get("PATH", "").split(os.pathsep),
                      "/opt/homebrew/bin", "/usr/local/bin"]:
        if Path(directory).is_absolute() and (found := shutil.which("agy", path=directory)):
            return str(Path(found).resolve())
    return None


def antigravity_buckets(raw):
    """Normalize only the documented statusLine fields consumed by Swift."""
    buckets = {}
    if not isinstance(raw, dict):
        return buckets
    for name, value in raw.items():
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", name) or not isinstance(value, dict):
            continue
        bucket = {}
        for key in ("remaining_fraction", "remaining_amount"):
            number = value.get(key)
            if type(number) in (int, float) and 0 <= number <= 1e18 and math.isfinite(number):
                if key != "remaining_fraction" or number <= 1:
                    bucket[key] = number
        reset = value.get("reset_time")
        if isinstance(reset, str):
            try:
                # Python 3.9 only supports numeric offsets and 3/6 fractional digits.
                if reset.endswith("Z"):
                    reset = reset[:-1] + "+00:00"
                reset = re.sub(r"\.(\d+)(?=[+-]\d{2}:\d{2}$)",
                               lambda match: "." + match[1][:6].ljust(6, "0"), reset)
                bucket["reset_time"] = parse_at(reset).isoformat()
            except (argparse.ArgumentTypeError, OverflowError):
                pass
        if type(value.get("disabled")) is bool:
            bucket["disabled"] = value["disabled"]
        if bucket:
            buckets[name] = bucket
    return buckets


ANTIGRAVITY_QUOTA_ERROR = re.compile(
    r"\b(?:quota[_-](?:exhausted|exceeded)|usage[_-]limit[_-](?:exceeded|reached))\b"
    r"|\bquota (?:has been |is )?(?:exhausted|exceeded)\b"
    r"|\b(?:exhausted|exceeded|reached) (?:your |the )?(?:(?:weekly|five-hour|model) )?(?:quota|usage limit)\b"
    r"|\b(?:quota|usage) limit (?:has been )?(?:reached|exceeded)\b"
    r"|\bno (?:remaining|available) quota\b"
    r"|\bexhausted your capacity (?:on|for) this model\b",
    re.I,
)
ANTIGRAVITY_RATE_LIMIT = re.compile(
    r"\b(?:rate[ _-]limit|quota[ _-]metric|per[ _-](?:second|minute|hour))\b"
    r"|_(?:per_second|per_minute|per_hour)\b",
    re.I,
)
ANTIGRAVITY_HOOK = "raincoat-antigravity"


def antigravity_session_id(value):
    if isinstance(value, str) and re.fullmatch(
            r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", value):
        return value
    return None


def handle_antigravity_event(kind: str, payload: dict):
    """Collect official CLI statusLine and Stop hook events."""
    if not isinstance(payload, dict):
        return {"accepted": False}
    now = datetime.now().astimezone()
    if kind == "status":
        buckets = antigravity_buckets(payload.get("quota"))
        if payload.get("product") != "antigravity" or not buckets:
            return {"accepted": False}
        with locked_state() as state:
            sub = state["subscriptions"]["antigravity"]
            if not sub.get("connected"):
                return {"accepted": False}
            sub.update(quota_buckets=buckets, last_poll_at=now.isoformat(), credential_status="configured")
        return {"accepted": True}
    conversation_id = antigravity_session_id(payload.get("conversationId"))
    execution = payload.get("executionNum")
    transcript = payload.get("transcriptPath")
    if not conversation_id or type(execution) is not int or execution < 0 or payload.get("fullyIdle") is not True:
        return {"queued": False}
    # The global hook also fires for App and IDE. Restrict this subscription to the CLI.
    cli_brain = Path.home() / ".gemini" / "antigravity-cli" / "brain"
    expected = cli_brain / conversation_id / ".system_generated" / "logs" / "transcript.jsonl"
    if not isinstance(transcript, str) or Path(transcript).expanduser() != expected:
        return {"queued": False}
    reason = payload.get("terminationReason")
    if not isinstance(reason, str) or not reason:
        return {"queued": False}
    error = payload.get("error")
    quota_error = (
        reason == "error" and isinstance(error, str)
        and not ANTIGRAVITY_RATE_LIMIT.search(error)
        and ANTIGRAVITY_QUOTA_ERROR.search(error)
    )
    needs_job = reason in ("error", "max_steps_exceeded")
    try:
        # The CLI can reopen a conversation in a new process. Use transcript metadata
        # to recognize progress even if its execution counter starts over.
        revision = expected.stat().st_mtime_ns
    except OSError:
        revision = None
    workspaces = payload.get("workspacePaths")
    cwd = Path(workspaces[0]) if isinstance(workspaces, list) and workspaces and isinstance(workspaces[0], str) else None
    with locked_state() as state:
        sub = state["subscriptions"]["antigravity"]
        if not (sub.get("connected") and sub.get("monitor_enabled")):
            return {"queued": False}
        stops = state.setdefault("antigravity_latest_stops", {})
        previous = stops.get(conversation_id, {})
        if isinstance(previous, int):
            previous = {"execution": previous}
        previous_revision = previous.get("revision")
        if revision is not None and previous_revision is not None:
            if revision < previous_revision or (revision == previous_revision and execution <= previous["execution"]):
                return {"queued": False}
        elif execution <= previous.get("execution", -1):
            return {"queued": False}
        if needs_job and (cwd is None or not cwd.is_absolute() or not cwd.is_dir()):
            return {"queued": False}
        stops[conversation_id] = {"execution": execution, "revision": revision}
        for job in state["jobs"]:
            if (job.get("subscription_id") == "antigravity" and job.get("thread") == conversation_id
                    and job.get("status") in ("waiting", "needs_attention")):
                job.update(status="superseded", completed_at=now.isoformat(), detail="原会话已有更新")
        if not needs_job:
            return {"queued": False}
        job_id = uuid.uuid4().hex[:8]
        state["jobs"].append({
            "id": job_id, "thread": conversation_id, "title": cwd.name or "Antigravity",
            "cwd": str(cwd.resolve()), "due_at": now.isoformat(),
            "status": "waiting" if quota_error else "needs_attention",
            "subscription_id": "antigravity", "agent": "antigravity", "attempts": 0,
            "detail": "额度已用尽，可手动打开原会话" if quota_error else "会话已停止，请在原会话查看原因",
        })
    return {"queued": True, "job_id": job_id}


def antigravity_open(job_id: str):
    state = read_state()
    job = next((x for x in state["jobs"] if x.get("id") == job_id and x.get("subscription_id") == "antigravity"), None)
    if not job:
        raise SystemExit("未找到 Antigravity 任务")
    cwd = Path(job.get("cwd") or ".")
    executable = discover_agy(state["subscriptions"]["antigravity"].get("agy_path"))
    conversation_id = antigravity_session_id(job.get("thread"))
    if not executable or not cwd.is_absolute() or not cwd.is_dir() or not conversation_id:
        raise SystemExit("Antigravity 任务缺少有效的 CLI、工作目录或会话 ID")
    print(json.dumps({"executable": executable, "cwd": str(cwd.resolve()),
                      "conversation_id": conversation_id}, ensure_ascii=False))


def read_antigravity_config(path):
    if path.is_symlink():
        raise ValueError(f"Antigravity 配置是符号链接，请手动设置：{path}")
    if not path.exists():
        return {}
    try:
        value = json.loads(path.read_text())
    except ValueError:
        raise ValueError(f"Antigravity 配置不是有效的 JSON：{path}") from None
    if not isinstance(value, dict):
        raise ValueError(f"Antigravity 配置需要 JSON 对象：{path}")
    return value


def write_antigravity_config(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as output:
            json.dump(value, output, ensure_ascii=False, indent=2)
            output.write("\n")
        if path.exists():
            os.chmod(temporary, stat.S_IMODE(path.stat().st_mode))
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def configure_antigravity(connect):
    """Merge and remove only Task Relay's official CLI statusLine and named Stop hook."""
    gemini = Path.home() / ".gemini"
    settings_path = gemini / "antigravity-cli" / "settings.json"
    hooks_path = gemini / "config" / "hooks.json"
    script = data_dir().resolve() / "quota_companion.py"
    if connect and not discover_agy(read_state()["subscriptions"]["antigravity"].get("agy_path")):
        raise ValueError("未找到 Antigravity CLI，请先安装 agy 或在设置中选择其路径")
    if connect and (not script.is_file() or not re.search(
            r'^BACKEND_VERSION = "' + re.escape(BACKEND_VERSION) + r'"$',
            script.read_text(), re.M)):
        raise ValueError("请先安装或更新任务接力后台")
    with locked_state() as state:
        settings = read_antigravity_config(settings_path)
        hooks = read_antigravity_config(hooks_path)
        existing_status = settings.get("statusLine")
        existing_hook = hooks.get(ANTIGRAVITY_HOOK)
        store_assignment = f"CODEX_QUOTA_COMPANION_HOME={script.parent}"

        def command(kind):
            return shlex.join(["/usr/bin/env", store_assignment, sys.executable, str(script),
                               "antigravity-event", kind])

        def owns(entry, kind):
            if not isinstance(entry, dict) or not isinstance(entry.get("command"), str):
                return False
            try:
                parts = shlex.split(entry["command"])
            except ValueError:
                return False
            return (len(parts) == 6 and parts[:2] == ["/usr/bin/env", store_assignment]
                    and parts[3:] == [str(script), "antigravity-event", kind])

        owned_status = owns(existing_status, "status")
        handlers = existing_hook.get("Stop") if isinstance(existing_hook, dict) else None
        owned_hook = (isinstance(handlers, list) and len(handlers) == 1
                      and owns(handlers[0], "stop") and set(existing_hook) <= {"enabled", "Stop"})
        sub = state["subscriptions"]["antigravity"]
        if connect:
            if ANTIGRAVITY_HOOK in hooks and not owned_hook:
                raise ValueError("已有同名 Antigravity hook，请检查 ~/.gemini/config/hooks.json")
            stop_command = command("stop")
            if not owned_hook:
                hooks[ANTIGRAVITY_HOOK] = {"Stop": [{"type": "command", "command": stop_command, "timeout": 5}]}
                write_antigravity_config(hooks_path, hooks)
            elif handlers[0]["command"] != stop_command:
                handlers[0]["command"] = stop_command
                write_antigravity_config(hooks_path, hooks)
            custom_status = "statusLine" in settings and not owned_status
            status_command = command("status")
            if not custom_status and not owned_status:
                settings["statusLine"] = {"type": "command", "command": status_command, "stack_with_default": True}
                write_antigravity_config(settings_path, settings)
            elif owned_status and existing_status["command"] != status_command:
                existing_status["command"] = status_command
                write_antigravity_config(settings_path, settings)
            sub["connected"] = True
            if custom_status:
                return ("中断 hook 已连接。保留现有 Antigravity 状态栏。若要采集额度，请让现有脚本将完整 JSON "
                        "stdin 同时传给以下命令，并保留它原有的 stdout：\n" + command("status"))
            return "Antigravity 已连接。请重新打开 CLI，在其中运行 /usage。"
        if owned_status:
            del settings["statusLine"]
            write_antigravity_config(settings_path, settings)
        if owned_hook:
            del hooks[ANTIGRAVITY_HOOK]
            write_antigravity_config(hooks_path, hooks)
        sub.update(connected=False, monitor_enabled=False, quota_buckets={}, last_poll_at=None,
                   credential_status="unknown")
    return "Antigravity 已断开。"


def _bounded_text(text: str, limit: int = 2000) -> str:
    value = str(text or "").strip()
    if len(value) <= limit:
        return value
    head = max(0, limit // 2)
    tail = max(0, limit - head - 5)
    return value[:head] + "\n…\n" + value[-tail:]


def _codex_candidate(value: str | None) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    if os.sep in text or (os.altsep and os.altsep in text):
        return str(Path(text).expanduser().absolute())
    found = shutil.which(text)
    return str(Path(found).absolute()) if found else ""


def codex_candidates() -> list[str]:
    """Return usable candidates in preference order: explicit override, PATH, common installs."""
    raw = [os.environ.get("CODEX_QUOTA_CODEX"), shutil.which("codex"), *CODEX_FALLBACK_CANDIDATES]
    out: list[str] = []
    seen = set()
    for value in raw:
        candidate = _codex_candidate(value)
        if not candidate or candidate in seen:
            continue
        seen.add(candidate)
        out.append(candidate)
    return out


def _codex_candidate_problem(candidate: str) -> str | None:
    if not Path(candidate).is_file() or not os.access(candidate, os.X_OK):
        return "文件不存在或不可执行"
    try:
        result = subprocess.run(
            [candidate, "--version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=CODEX_VERSION_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return f"--version 超过 {CODEX_VERSION_TIMEOUT_SECONDS}s 未返回"
    except OSError as error:
        return f"无法执行：{error}"
    if result.returncode != 0:
        detail = _bounded_text("\n".join(part for part in (result.stderr, result.stdout) if part), 1200)
        return f"--version 退出码 {result.returncode}" + (f"：{detail}" if detail else "")
    return None


def codex_path(candidates: list[str] | None = None) -> str:
    raw = list(candidates) if candidates is not None else codex_candidates()
    tried: list[tuple[str, str]] = []
    seen = set()
    for value in raw:
        candidate = _codex_candidate(value)
        if not candidate or candidate in seen:
            continue
        seen.add(candidate)
        problem = _codex_candidate_problem(candidate)
        if problem is None:
            if tried:
                diagnostics = "；".join(f"{path}: {reason}" for path, reason in tried)
                print(
                    f"[task-relay] 已跳过不可用的 Codex 候选，改用 {candidate}；诊断：{_bounded_text(diagnostics, 2400)}",
                    file=sys.stderr,
                    flush=True,
                )
            # Keep the executable's bin directory in PATH for `#!/usr/bin/env node`.
            return candidate
        tried.append((candidate, problem))
    if not tried:
        raise RuntimeError(
            "没有找到 codex CLI；请安装 Homebrew Codex、把 codex 加入 PATH，"
            "或通过 CODEX_QUOTA_CODEX 指定可执行文件"
        )
    diagnostics = "\n".join(f"- {path}: {reason}" for path, reason in tried)
    raise RuntimeError(f"没有可用的 codex CLI。已尝试：\n{diagnostics}")


class AppServer:
    """Read Codex's local app-server protocol without relying on log text."""

    def __init__(self, executable: str):
        self.process = subprocess.Popen(
            [executable, "app-server", "--stdio"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        self.buffer = b""
        self.stderr = bytearray()
        self.stderr_eof = False
        self.request_id = 0
        try:
            self.call("initialize", {"clientInfo": {"name": "raincoat-codex-companion", "version": "0.3"}})
            try:
                self.process.stdin.write(b'{"method":"initialized","params":{}}\n')
                self.process.stdin.flush()
            except (BrokenPipeError, OSError) as error:
                raise self._abnormal_error("initialized", f"无法写入 initialized 通知：{error}")
        except Exception:
            self.close()
            raise

    def _remember_stderr(self, chunk: bytes) -> None:
        self.stderr.extend(chunk)
        if len(self.stderr) > APP_SERVER_STDERR_LIMIT:
            del self.stderr[:len(self.stderr) - APP_SERVER_STDERR_LIMIT]

    def _read_stderr_available(self) -> None:
        if self.stderr_eof or not self.process.stderr:
            return
        while True:
            try:
                ready, _, _ = select.select([self.process.stderr], [], [], 0)
            except (ValueError, OSError):
                self.stderr_eof = True
                return
            if not ready:
                return
            try:
                chunk = os.read(self.process.stderr.fileno(), 65536)
            except OSError:
                self.stderr_eof = True
                return
            if not chunk:
                self.stderr_eof = True
                return
            self._remember_stderr(chunk)

    def _stderr_text(self) -> str:
        return _bounded_text(bytes(self.stderr).decode("utf-8", "replace"), 2000)

    def _wait_and_collect(self, timeout: float = 0.5) -> int | None:
        try:
            code = self.process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            code = None
        self._read_stderr_available()
        return code

    def _abnormal_error(self, method: str, reason: str) -> RuntimeError:
        code = self._wait_and_collect()
        stderr = self._stderr_text()
        state = f"exit {code}" if code is not None else "子进程未退出"
        detail = f"；stderr：{stderr}" if stderr else "；stderr 为空"
        return RuntimeError(f"Codex {method} 失败（{reason}，{state}）{detail}")

    def call(self, method: str, params: dict) -> dict:
        self.request_id += 1
        request_id = self.request_id
        message = json.dumps({"id": request_id, "method": method, "params": params}) + "\n"
        try:
            self.process.stdin.write(message.encode())
            self.process.stdin.flush()
        except (BrokenPipeError, OSError) as error:
            raise self._abnormal_error(method, f"无法写入请求：{error}")
        deadline = time.monotonic() + APP_SERVER_TIMEOUT_SECONDS
        stdout_closed = False
        while time.monotonic() < deadline:
            readers = [self.process.stdout]
            if not self.stderr_eof and self.process.stderr:
                readers.append(self.process.stderr)
            remaining = max(0.0, deadline - time.monotonic())
            try:
                ready, _, _ = select.select(readers, [], [], min(1.0, remaining))
            except (ValueError, OSError) as error:
                raise self._abnormal_error(method, f"读取子进程输出失败：{error}")
            if not ready:
                continue
            if self.process.stderr in ready:
                chunk = os.read(self.process.stderr.fileno(), 65536)
                if chunk:
                    self._remember_stderr(chunk)
                else:
                    self.stderr_eof = True
            if self.process.stdout in ready:
                chunk = os.read(self.process.stdout.fileno(), 65536)
                if not chunk:
                    stdout_closed = True
                    break
                self.buffer += chunk
                while b"\n" in self.buffer:
                    line, self.buffer = self.buffer.split(b"\n", 1)
                    try:
                        response = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if response.get("id") == request_id:
                        if "error" in response:
                            stderr = self._stderr_text()
                            suffix = f"；stderr：{stderr}" if stderr else ""
                            raise RuntimeError(f"Codex {method}: {response['error']}{suffix}")
                        return response.get("result") or {}
            if self.process.poll() is not None and not ready:
                stdout_closed = True
                break
        if stdout_closed:
            raise self._abnormal_error(method, "输出在响应前关闭")
        self._read_stderr_available()
        stderr = self._stderr_text()
        suffix = f"；stderr：{stderr}" if stderr else ""
        raise RuntimeError(f"Codex {method} timed out after {APP_SERVER_TIMEOUT_SECONDS:g}s{suffix}")

    def close(self):
        self.process.terminate()
        try:
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=2)
        for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
            if stream:
                stream.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()



class DesktopIPC:
    """Use the desktop's existing thread owner instead of acquiring a second writer.

    This is a versioned local desktop protocol, not a public app-server endpoint.
    Only current-user sockets and the three explicitly supported methods are used.
    """
    def __init__(self):
        path = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))) / "ipc" / "ipc.sock"
        parent, info = path.parent.stat(), path.lstat()
        if (not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid()
                or parent.st_uid != os.getuid() or parent.st_mode & 0o022):
            raise RuntimeError("Desktop IPC socket is not private to the current user")
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket.settimeout(10)
        self.client = "initializing-client"
        try:
            self.socket.connect(str(path))
            self.client = self.call("initialize", {"clientType": "quota-companion"})["result"]["clientId"]
        except Exception:
            self.close()
            raise

    def exact(self, count):
        data = bytearray()
        while len(data) < count:
            chunk = self.socket.recv(count - len(data))
            if not chunk:
                raise ConnectionError("Desktop IPC connection closed")
            data.extend(chunk)
        return bytes(data)

    def call(self, method, params, target=None, before_send=None):
        versions = {"initialize": 0, "thread-owner-discovery": 1, "thread-follower-start-turn": 2}
        if method not in versions:
            raise ValueError("Unsupported desktop method")
        request_id = str(uuid.uuid4())
        message = {"type": "request", "requestId": request_id, "sourceClientId": self.client,
                   "version": versions[method], "method": method, "params": params, "timeoutMs": 12000}
        if target:
            message["targetClientId"] = target
        data = json.dumps(message).encode()
        if before_send:
            before_send()
        self.socket.sendall(struct.pack("<I", len(data)) + data)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            self.socket.settimeout(max(.1, deadline - time.monotonic()))
            length = struct.unpack("<I", self.exact(4))[0]
            if not 0 < length <= 16 * 1024 * 1024:
                raise RuntimeError("Invalid desktop IPC frame size")
            response = json.loads(self.exact(length))
            if response.get("type") == "client-discovery-request":
                reply = json.dumps({"type": "client-discovery-response", "requestId": response["requestId"],
                                    "response": {"canHandle": False}}).encode()
                self.socket.sendall(struct.pack("<I", len(reply)) + reply)
            if response.get("type") == "response" and response.get("requestId") == request_id:
                if response.get("resultType") != "success":
                    raise RuntimeError(str(response.get("error", "Desktop request failed")))
                return response
        raise TimeoutError("Desktop IPC timed out")

    def close(self):
        self.socket.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def recover_writer_conflicts(state, now):
    for job in state["jobs"]:
        if job["status"] == "needs_attention" and BUSY_PATTERN.search(job.get("detail", "")):
            job.update(status="waiting", due_at=now.isoformat(),
                       detail="会话曾被占用，已重新安排自动续跑")


def dispatch_desktop(job, cli, server_factory=AppServer):
    # Discovery is read-only; if no owner is available, leave the job retryable.
    with DesktopIPC() as desktop:
        owner = desktop.call("thread-owner-discovery", {"hostId": "local", "conversationId": job["thread"]})
        with server_factory(cli) as server:
            turn = latest_turn(server, job["thread"])
            if not turn or turn["id"] != job["failed_turn"]:
                update_job(job["id"], status="superseded", detail="会话已有新进展，已跳过旧续跑")
                return
            usage = usage_snapshot(server.call("account/rateLimits/read", {"excludeResetCreditDetails": True}))
        now = datetime.now().astimezone()
        if usage["allowed"] is not True or not read_state().get("monitor_enabled"):
            update_job(job["id"], status="waiting", due_at=next_check(usage, now).isoformat())
            return
        # Persist BEFORE writing: a timeout after dispatch must never cause a duplicate message.
        def claim():
            with locked_state() as state:
                current = next(x for x in state["jobs"] if x["id"] == job["id"])
                if current["status"] == "cancelled" or not state.get("monitor_enabled"):
                    raise RuntimeError("Continuation paused before desktop dispatch")
                current.update(status="running", transport="desktop", desktop_delivery="unconfirmed",
                               desktop_sent_at=now.isoformat(), detail="正在交由原桌面会话续跑")
        desktop.call("thread-follower-start-turn", {
            "conversationId": job["thread"],
            "turnStart": {"request": {"threadId": job["thread"],
                "input": [{"type": "text", "text": DEFAULT_PROMPT, "text_elements": []}]}}
        }, target=owner["handledByClientId"], before_send=claim)
        update_job(job["id"], desktop_delivery="accepted", detail="原桌面会话已接受续跑，正在跟踪结果")


def reconcile_desktop(snapshot, server, now):
    for job in snapshot["jobs"]:
        if job["status"] != "running" or job.get("transport") != "desktop":
            continue
        turn = latest_turn(server, job["thread"])
        if not turn or turn["id"] == job["failed_turn"]:
            sent = parse_at(job["desktop_sent_at"])
            if now >= sent + timedelta(minutes=5):
                update_job(job["id"], status="needs_attention", detail="桌面续跑投递结果未确认；为避免重复消息，请检查原会话")
            continue
        updates = {"resumed_turn": turn["id"], "desktop_delivery": "confirmed"}
        if turn.get("status") == "completed":
            updates.update(status="finished", completed_at=now.isoformat(), detail="桌面续跑已结束；结果请查看原会话")
        elif turn.get("status") in ("failed", "interrupted"):
            updates.update(status="needs_attention", completed_at=now.isoformat(),
                           detail=(turn.get("error") or {}).get("message", "续跑已中断，请查看原会话"))
        update_job(job["id"], **updates)


def run_codex(command: list[str], cwd: str, log_path: str | None = None) -> tuple[int, str]:
    process = subprocess.Popen(command, cwd=cwd, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    # Keep bounded diagnostics in memory; the complete event stream stays in the log.
    tail = ""
    try:
        with open(log_path, "a") if log_path else open(os.devnull, "w") as output:
            for line in process.stdout:
                output.write(line)
                output.flush()
                tail = (tail + line)[-32768:]
        return process.wait(), tail
    finally:
        process.stdout.close()


def write_log(job_id: str, content: str) -> str:
    directory = ensure_data_dir() / "logs"
    directory.mkdir(exist_ok=True)
    directory.chmod(0o700)
    path = directory / f"{job_id}.log"
    with path.open("a") as output:
        output.write(f"\n--- {datetime.now().astimezone().isoformat(timespec='seconds')} ---\n")
        output.write(content)
        if not content.endswith("\n"):
            output.write("\n")
    path.chmod(0o600)
    return str(path)


def usage_snapshot(response: dict) -> dict:
    buckets = response.get("rateLimitsByLimitId") or {}
    limit = buckets.get("codex") or response.get("rateLimits") or {}
    return {
        "allowed": response.get("ordinaryUsageAllowed"),
        "primary": limit.get("primary"),
        "secondary": limit.get("secondary"),
        "reached_type": limit.get("rateLimitReachedType"),
    }


def read_minimax_account(directory: Path | str) -> dict:
    """Read only app-owned region/enabled metadata; never reads credentials."""
    path = Path(directory) / "minimax-account.json"
    try:
        account = json.loads(path.read_text())
    except FileNotFoundError:
        return {"region": None, "enabled": False, "credential_status": "missing", "error": "MiniMax 账号未配置"}
    except (OSError, json.JSONDecodeError):
        return {"region": None, "enabled": False, "credential_status": "invalid", "error": "MiniMax 账号配置无效"}
    region = account.get("region") if isinstance(account, dict) else None
    if region not in ("cn", "international"):
        return {"region": None, "enabled": False, "credential_status": "invalid", "error": "MiniMax 地区配置无效"}
    if account.get("enabled") is not True:
        return {"region": region, "enabled": False, "credential_status": "missing", "error": "MiniMax 账号已禁用"}
    return {"region": region, "enabled": True, "credential_status": "unknown", "error": None}


def read_minimax_keychain(region: str, run=None) -> str:
    """Read the app-owned keychain item only, with a bounded timeout and redacted errors."""
    if region not in ("cn", "international"):
        raise RuntimeError("MiniMax 地区无效")
    runner = run or subprocess.run
    try:
        result = runner(["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE,
                         "-a", region, "-w"], capture_output=True, text=True, timeout=8, check=True)
    except Exception as error:
        raise RuntimeError("MiniMax 钥匙串凭据不可用") from None
    key = (result.stdout or "").strip()
    if not key or len(key) > 4096:
        raise RuntimeError("MiniMax 钥匙串凭据为空或无效")
    return key


def parse_minimax_quota(body: dict) -> dict:
    if not isinstance(body, dict) or not isinstance(body.get("base_resp"), dict) or body["base_resp"].get("status_code") != 0:
        raise ValueError("MiniMax 额度查询未通过认证或业务检查")
    rows = body.get("model_remains")
    if rows is None and isinstance(body.get("data"), dict):
        rows = body["data"].get("model_remains")
    if not isinstance(rows, list):
        raise ValueError("MiniMax 额度响应格式未知")
    row = next((r for r in rows if isinstance(r, dict) and r.get("model_name") == "general"), None)
    row = row or next((r for r in rows if isinstance(r, dict) and re.match(r"^MiniMax-M", str(r.get("model_name", "")), re.I)), None)
    if row is None:
        raise ValueError("没有找到 MiniMax 编程额度")

    def window(prefix, reset_name):
        status = row.get(f"{prefix}_status")
        remaining = row.get(f"{prefix}_remaining_percent")
        unlimited = status == 3
        if not unlimited and (not isinstance(remaining, (int, float)) or isinstance(remaining, bool)
                              or not 0 <= remaining <= 100):
            return None
        try:
            reset = float(row.get(reset_name))
        except (TypeError, ValueError):
            reset = 0
        if reset > 1e12:
            reset /= 1000
        return {"usedPercent": 0 if unlimited else 100 - remaining,
                "resetsAt": reset if reset > 0 else None, "unlimited": unlimited}

    primary = window("current_interval", "end_time")
    secondary = window("current_weekly", "weekly_end_time")
    known = [item for item in (primary, secondary) if item is not None]
    allowed = False if any(item["usedPercent"] >= 100 for item in known) else (True if primary and secondary else None)
    return {"allowed": allowed, "primary": primary, "secondary": secondary}


def fetch_minimax_quota(region: str, api_key: str) -> dict:
    if region not in ("cn", "international"):
        raise ValueError("MiniMax 地区无效")
    if not api_key:
        raise ValueError("MiniMax API Key 缺失")
    host = "www.minimaxi.com" if region == "cn" else "www.minimax.io"
    request = urllib.request.Request(f"https://{host}/v1/token_plan/remains", headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            body = json.loads(response.read().decode("utf-8"))
    except Exception:
        raise RuntimeError("MiniMax 额度查询失败，请检查 Key、地区或网络") from None
    return parse_minimax_quota(body)


def run_minimax_warmup(region: str, api_key: str, model: str = "MiniMax-M3.1-Flash") -> tuple[int, str]:
    """Send a small request without retaining or exposing credential-bearing diagnostics."""
    if region not in ("cn", "international") or not api_key:
        raise RuntimeError("MiniMax 预热配置不可用")
    host = "api.minimaxi.com" if region == "cn" else "api.minimax.io"
    payload = json.dumps({"model": model, "messages": [{"role": "user", "content": WARMUP_PROMPT}],
                          "max_tokens": 16}).encode("utf-8")
    request = urllib.request.Request(
        f"https://{host}/v1/chat/completions", data=payload,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    failed = False
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            response.read()
    except Exception:
        failed = True
    if failed:
        # Raise outside the except block so even exception introspection cannot reach
        # a transport exception that may have included request headers.
        raise RuntimeError("MiniMax 预热请求失败，请检查 Key、地区或网络")
    return 0, "MiniMax warmup request completed"


def discover_agents(home=None, env=None, paths=None, overrides=None):
    """Read local agent configuration metadata only; never read credential values."""
    home = Path(home or Path.home()).expanduser()
    env = dict(os.environ if env is None else env)
    paths = paths or {}
    def path_for(name, default):
        return Path(paths.get(name, default)).expanduser()
    def safe_endpoint(value):
        if not value:
            return None
        parsed = urlparse(value if "://" in value else "https://" + value)
        if not parsed.hostname:
            return None
        host = parsed.hostname
        if parsed.port:
            host += f":{parsed.port}"
        return f"{parsed.scheme}://{host}{parsed.path}" if parsed.path else host
    codex_home = Path(env.get("CODEX_HOME", home / ".codex")).expanduser()
    codex_config = path_for("codex_config", codex_home / "config.toml")
    codex_auth = path_for("codex_auth", codex_home / "auth.json")
    try:
        codex_text = codex_config.read_text(errors="replace") if codex_config.is_file() else ""
    except OSError:
        codex_text = ""
    auth_mode = None
    try:
        auth = json.loads(codex_auth.read_text())
        auth_mode = auth.get("auth_mode") if isinstance(auth, dict) else None
    except (OSError, json.JSONDecodeError):
        pass
    provider_match = re.search(r"(?im)^\s*model_provider\s*=\s*['\"]([^'\"]+)['\"]", codex_text)
    codex_provider = provider_match.group(1) if provider_match else None
    selected_section = ""
    if codex_provider:
        section_match = re.search(rf"(?ms)^\s*\[model_providers\.{re.escape(codex_provider)}\]\s*(.*?)(?=^\s*\[|\Z)", codex_text)
        selected_section = section_match.group(1) if section_match else ""
    codex_search_text = selected_section or codex_text
    codex_url_match = re.search(r"(?im)^\s*base_url\s*=\s*['\"]([^'\"]+)['\"]", codex_search_text)
    codex_url = safe_endpoint(codex_url_match.group(1).strip()) if codex_url_match else None
    codex_installed = bool(shutil.which("codex") or codex_config.exists() or codex_auth.exists())
    if codex_url and re.search(r"minimax|minimaxi", codex_url, re.I): codex_detected = "minimax"
    elif codex_url: codex_detected = "third_party"
    else: codex_detected = "gpt" if auth_mode else None
    codex_mode = "official_subscription" if codex_detected == "gpt" else ("third_party_api" if codex_detected == "third_party" else "unconfigured")

    mini_config = path_for("minimax_config", home / ".minimax" / "config.yaml")
    try:
        mini_text = mini_config.read_text(errors="replace") if mini_config.is_file() else ""
    except OSError:
        mini_text = ""
    base_match = re.search(r"(?im)^\s*baseURL\s*:\s*['\"]?([^\s'\"#]+)", mini_text)
    mini_url = safe_endpoint(base_match.group(1).rstrip(",'\"") if base_match else None)
    if mini_url and re.search(r"minimax|minimaxi", mini_url, re.I): mini_detected = "minimax"
    elif mini_url: mini_detected = "third_party"
    else: mini_detected = None
    mini_installed = mini_config.exists() or path_for("minimax_app", "/Applications/MiniMax Code.app").exists()
    if mini_detected is None and mini_installed: mini_detected = "minimax"

    claude_settings = path_for("claude_settings", home / ".claude" / "settings.json")
    claude_url = None
    try:
        settings = json.loads(claude_settings.read_text())
        claude_url = (settings.get("env") or {}).get("ANTHROPIC_BASE_URL")
    except (OSError, json.JSONDecodeError, AttributeError):
        pass
    claude_host = None
    if claude_url:
        parsed = urlparse(claude_url if "://" in claude_url else "https://" + claude_url)
        claude_host = parsed.hostname
    if claude_host and re.search(r"minimax|minimaxi", claude_host, re.I): claude_detected = "minimax"
    elif not claude_host or claude_host == "anthropic.com" or claude_host.endswith(".anthropic.com"): claude_detected = "claude"
    else: claude_detected = "third_party"
    agy_installed = bool(discover_agy(paths.get("agy"), home=home, env=env))
    agents = [
        {"id": "antigravity", "name": "Antigravity CLI", "installed": agy_installed,
         "access_mode": "official_subscription" if agy_installed else "unconfigured",
         "endpoint": None, "auth_mode": None, "detected_subscription": "antigravity"},
        {"id": "codex", "name": "Codex", "installed": codex_installed, "access_mode": codex_mode,
         "endpoint": codex_url, "auth_mode": auth_mode, "detected_subscription": codex_detected},
        {"id": "minimax-code", "name": "MiniMax Code", "installed": mini_installed,
         "access_mode": "official_subscription" if mini_detected == "minimax" else ("third_party_api" if mini_detected == "third_party" else "unconfigured"),
         "endpoint": mini_url, "auth_mode": None, "detected_subscription": mini_detected},
        {"id": "claude-code", "name": "Claude Code", "installed": claude_settings.exists() or (home / ".claude").exists(),
         "access_mode": "official_subscription" if claude_detected == "claude" else ("third_party_api" if claude_detected == "third_party" else "unconfigured"),
         "endpoint": claude_host, "auth_mode": None, "detected_subscription": claude_detected},
    ]
    dsh_home = Path(env.get("DSH_HOME", home / ".dsh")).expanduser()
    legacy_state = path_for("minimax_state", data_dir() / "minimax-state.json")
    if dsh_home.exists() or legacy_state.exists():
        agents.append({"id": "dsh", "name": "dsh", "installed": True, "access_mode": "unconfigured",
                       "endpoint": None, "auth_mode": None, "detected_subscription": "minimax"})
    overrides = overrides or {}
    for agent in agents:
        detected = agent["detected_subscription"]
        override = overrides.get(agent["id"])
        agent["override"] = override
        agent["subscription_id"] = override if override in ("gpt", "minimax", "claude", "third_party", "antigravity") else detected
        if agent["detected_subscription"] == "third_party":
            agent["note"] = "第三方 API，额度由服务方决定"
        elif agent["id"] == "claude-code" and detected == "claude":
            agent["note"] = "待 P2 接入额度"
        else:
            agent["note"] = ""
    return agents


def refresh_agent_discovery(state):
    sub = state["subscriptions"]["antigravity"]
    state["agents"] = discover_agents(paths={"agy": sub.get("agy_path")},
                                     overrides=state.get("agent_overrides", {}))
    installed = next(agent["installed"] for agent in state["agents"] if agent["id"] == "antigravity")
    if not installed:
        sub["credential_status"] = "missing"
    elif sub["credential_status"] != "configured":
        sub["credential_status"] = "detected"


def next_check(usage: dict, now: datetime) -> datetime:
    if usage["allowed"] is True:
        return now
    blocked = []
    for key in ("primary", "secondary"):
        window = usage.get(key) or {}
        reset = window.get("resetsAt")
        if window.get("usedPercent", 0) >= 100 and isinstance(reset, int):
            blocked.append(datetime.fromtimestamp(reset, tz=now.tzinfo))
    if blocked:
        return max(max(blocked), now + timedelta(minutes=1))
    return now + timedelta(minutes=5)


def latest_turn(server: AppServer, thread_id: str) -> dict | None:
    response = server.call("thread/turns/list", {"threadId": thread_id, "limit": 1, "itemsView": "summary"})
    return next(iter(response.get("data") or []), None)


def quota_failed(turn: dict | None, allow_rate_limit: bool = False) -> bool:
    if not turn or turn.get("status") not in ("failed", "interrupted"):
        return False
    error = turn.get("error") or {}
    code = error.get("codexErrorInfo")
    return code == "usageLimitExceeded" or (allow_rate_limit and code == "rateLimitExceeded")


def discover(state: dict, server: AppServer, usage: dict, now: datetime):
    if not state.get("monitor_enabled"):
        return
    since = parse_at(state["monitor_since"]).timestamp()
    response = server.call("thread/list", {"limit": 100, "archived": False, "sortKey": "updated_at"})
    for thread in response.get("data") or []:
        if thread.get("updatedAt", 0) < since:
            break
        if thread.get("status", {}).get("type") == "active":
            continue
        cwd = thread.get("cwd")
        if not cwd or not Path(cwd).is_dir():
            continue
        turn = latest_turn(server, thread["id"])
        if not quota_failed(turn, allow_rate_limit=usage["allowed"] is False):
            continue
        if any(job.get("thread") == thread["id"] and job.get("failed_turn") == turn["id"] for job in state["jobs"]):
            continue
        title = next((thread.get(key) for key in ("title", "name", "preview")
                      if isinstance(thread.get(key), str) and thread.get(key).strip()), "")
        title = re.sub(r"\s+", " ", title).strip()[:80]
        job = {
            "id": str(uuid.uuid4())[:8],
            "thread": thread["id"],
            "title": title,
            "subscription_id": "gpt",
            "agent": "codex",
            "failed_turn": turn["id"],
            "cwd": cwd,
            "due_at": next_check(usage, now).isoformat(),
            "status": "waiting",
            "attempts": 0,
        }
        state["jobs"].append(job)
        print(f"Detected quota-stopped session {job['id']}; next check {job['due_at']}")


def weekly_protection_reason(subscription):
    threshold = subscription.get("weekly_reserve_percent", 0) or 0
    secondary = (subscription.get("usage") or {}).get("secondary") or {}
    used = secondary.get("usedPercent")
    if threshold > 0 and isinstance(used, (int, float)) and not secondary.get("unlimited"):
        remaining = 100 - used
        if remaining <= threshold:
            return f"每周剩余额度低于保护阈值（{threshold}%），已暂停自动续跑"
    return None


def import_legacy_minimax_jobs(state, legacy_path=None):
    path = Path(legacy_path) if legacy_path else data_dir() / "minimax-state.json"
    if not path.is_file():
        return
    try:
        legacy = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return
    existing = {job.get("id") for job in state["jobs"]}
    for job in legacy.get("jobs", []):
        if not isinstance(job, dict) or job.get("status") == "observing" or job.get("id") in existing:
            continue
        imported = dict(job, subscription_id="minimax", agent="dsh")
        state["jobs"].append(imported)
        existing.add(job.get("id"))


def update_job(job_id: str, **updates):
    with locked_state() as state:
        for job in state["jobs"]:
            if job["id"] == job_id:
                job.update(updates)
                return


def run_job(job_id, cli, runner=run_codex, server_factory=AppServer):
    """Recheck immediately before execution; keep state available during long turns."""
    started = False
    try:
        state = read_state()
        job = next((x for x in state["jobs"] if x["id"] == job_id), None)
        if not job or job["status"] not in ("waiting", "queued"):
            return
        if job.get("subscription_id") == "antigravity":
            update_job(job_id, status="waiting", detail="Antigravity 任务仅支持人工打开原会话")
            return
        if not state.get("monitor_enabled"):
            update_job(job_id, status="waiting")
            return
        subscription = state.get("subscriptions", {}).get(job.get("subscription_id", "gpt"), {})
        protected = weekly_protection_reason(subscription)
        if protected and not job.get("manual"):
            update_job(job_id, status="waiting", detail=protected,
                       due_at=(datetime.now().astimezone() + timedelta(minutes=5)).isoformat())
            return
        if not subscription.get("auto_resume", True) and not job.get("manual"):
            update_job(job_id, status="waiting", detail="已关闭自动续跑")
            return
        with server_factory(cli) as server:
            turn = latest_turn(server, job["thread"])
            if not turn or turn["id"] != job["failed_turn"] or not quota_failed(turn, allow_rate_limit=True):
                update_job(job_id, status="superseded", detail="会话已有新进展，已跳过旧续跑")
                return
            usage = usage_snapshot(server.call("account/rateLimits/read", {"excludeResetCreditDetails": True}))
        now = datetime.now().astimezone()
        if usage["allowed"] is not True:
            update_job(job_id, status="waiting", due_at=next_check(usage, now).isoformat())
            return
        log = write_log(job_id, "Starting continuation")
        with locked_state() as state:
            current = next(x for x in state["jobs"] if x["id"] == job_id)
            if current["status"] == "cancelled":
                return
            if not state.get("monitor_enabled"):
                current["status"] = "waiting"
                return
            current.update(status="running", last_run_at=now.isoformat(), log=log,
                           attempts=current.get("attempts", 0) + 1, worker_pid=os.getpid())
        started = True
        command = [cli, "exec", "resume", "--json", job["thread"], DEFAULT_PROMPT]
        if runner is run_codex:
            code, output = runner(command, job["cwd"], log_path=log)
        else:
            code, output = runner(command, job["cwd"])
            write_log(job_id, output)
        finished = datetime.now().astimezone().isoformat()
        if code == 0:
            update_job(job_id, status="finished", completed_at=finished, detail="续跑已结束；结果请查看原会话")
        elif BUSY_PATTERN.search(output):
            update_job(job_id, status="waiting", due_at=(datetime.now().astimezone() + timedelta(minutes=1)).isoformat(),
                       detail="会话被桌面端占用，正在尝试通过原会话续跑")
            if runner is run_codex:
                try:
                    dispatch_desktop(job, cli, server_factory)
                except Exception as error:
                    # After a possible send, keep tracking rather than sending again.
                    current = next(x for x in read_state()["jobs"] if x["id"] == job_id)
                    if current.get("transport") == "desktop":
                        update_job(job_id, detail=f"桌面投递尚未确认，正在核对原会话：{error}")
                    else:
                        update_job(job_id, detail=f"会话暂被占用，一分钟后重试：{error}")
        else:
            # A new quota failure, if any, has its own turn id and will be discovered.
            update_job(job_id, status="needs_attention", completed_at=finished, detail=output[-1500:])
    except Exception as error:
        if started:
            update_job(job_id, status="needs_attention", detail=str(error))
        else:
            update_job(job_id, status="waiting", due_at=(datetime.now().astimezone() + timedelta(minutes=1)).isoformat(), detail=str(error))


def warmup_due(warmup, now):
    if not warmup or not warmup.get("enabled") or warmup.get("last_date") == now.date().isoformat():
        return False
    if warmup.get("weekdays_only", True) and now.weekday() >= 5:
        return False
    hour, minute = map(int, warmup["time"].split(":"))
    scheduled = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    return scheduled <= now < scheduled + timedelta(minutes=15)


def run_warmup(cli, now, runner=run_codex, server_factory=AppServer,
               account_reader=None, key_reader=None, quota_fetcher=None, minimax_runner=None):
    account_reader = account_reader or read_minimax_account
    key_reader = key_reader or read_minimax_keychain
    quota_fetcher = quota_fetcher or fetch_minimax_quota
    minimax_runner = minimax_runner or run_minimax_warmup
    with locked_state() as state:
        warmup = dict(state.get("warmup") or {})
        if not warmup_due(warmup, now):
            return
        state["warmup"]["last_date"] = now.date().isoformat()
        state["warmup"]["detail"] = "正在预热"
    targets = warmup.get("targets") or ["gpt"]
    results = {}
    labels = {"gpt": "GPT", "minimax": "MiniMax"}
    for target in targets:
        try:
            if target == "gpt":
                with server_factory(cli) as server:
                    usage = usage_snapshot(server.call("account/rateLimits/read", {"excludeResetCreditDetails": True}))
                if usage["allowed"] is not True:
                    result = "额度仍不可用，已跳过今天的预热"
                elif (usage.get("primary") or {}).get("usedPercent", 0) > 0:
                    result = "已有进行中的额度窗口，已跳过今天的预热"
                else:
                    warmup_dir = ensure_data_dir() / "warmup"
                    warmup_dir.mkdir(exist_ok=True)
                    warmup_dir.chmod(0o700)
                    command = [cli, "exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only",
                               "--json", "-C", str(warmup_dir), WARMUP_PROMPT]
                    code, output = runner(command, str(warmup_dir))
                    write_log("warmup", output)
                    result = "预热成功" if code == 0 else "预热失败，请查看日志"
            elif target == "minimax":
                account = account_reader(data_dir())
                if not account.get("enabled") or not account.get("region"):
                    result = account.get("error") or "MiniMax 账号未配置，已跳过预热"
                else:
                    region = account["region"]
                    key = key_reader(region)
                    try:
                        usage = quota_fetcher(region, key)
                        if usage.get("allowed") is not True:
                            result = "额度仍不可用，已跳过今天的预热"
                        elif (usage.get("primary") or {}).get("usedPercent", 0) > 0:
                            result = "已有进行中的额度窗口，已跳过今天的预热"
                        else:
                            code, summary = minimax_runner(region, key)
                            # The runner's summary is untrusted and must never persist a credential.
                            result = "预热成功" if code == 0 else "预热失败，请检查 MiniMax 预热日志"
                            safe_summary = str(summary).replace(key, "[redacted]")
                            write_log("warmup-minimax", safe_summary)
                    finally:
                        del key
            else:
                continue
        except Exception as error:
            message = str(error)
            # Keychain/fetcher errors are expected to be redacted; keep state generic regardless.
            if target == "gpt":
                result = message
            elif "钥匙串凭据" in message:
                result = "缺少 MiniMax API Key，已跳过今天的预热"
            else:
                result = "MiniMax 预热失败，请检查 Key、地区或网络"
        results[target] = result
    detail = f"{labels.get(targets[0], targets[0])}：{results.get(targets[0], '预热失败')}" if len(targets) == 1 else "；".join(
        f"{labels.get(target, target)}：{results.get(target, '预热失败')}" for target in targets)
    with locked_state() as state:
        if state.get("warmup"):
            state["warmup"]["results"] = results
            state["warmup"]["detail"] = detail


def tick(now=None, runner=run_codex, executable=None, server_factory=AppServer, submit=None,
         subscription="all", schedule=True):
    now = now or datetime.now().astimezone()
    cli = executable
    if subscription in ("all", "gpt"):
        codex_error = None
        try:
            cli = cli or codex_path()
            with server_factory(cli) as server:
                usage = usage_snapshot(server.call("account/rateLimits/read", {"excludeResetCreditDetails": True}))
                with locked_state() as state:
                    recover_writer_conflicts(state, now)
                snapshot = read_state()
                reconcile_desktop(snapshot, server, now)
                snapshot = read_state()
                if snapshot.get("monitor_enabled"):
                    discover(snapshot, server, usage, now)
                with locked_state() as state:
                    ids = {x["id"] for x in state["jobs"]}
                    for job in snapshot["jobs"]:
                        if job["id"] not in ids:
                            state["jobs"].append(job)
                    state["usage"] = usage
                    state["last_poll_at"] = now.isoformat()
                    state["last_error"] = None
                    sub = state["subscriptions"]["gpt"]
                    sub.update(usage=usage, last_poll_at=now.isoformat(), last_error=None, credential_status="configured")
        except Exception as error:
            codex_error = str(error)
            with locked_state() as state:
                state["usage"] = dict(EMPTY_USAGE)
                state["last_poll_at"] = now.isoformat()
                state["last_error"] = codex_error
                state["subscriptions"]["gpt"].update(usage=dict(EMPTY_USAGE), last_poll_at=now.isoformat(),
                                                       last_error=codex_error, credential_status="unknown")

    if subscription in ("all", "minimax"):
        account = read_minimax_account(data_dir())
        mini_usage = dict(EMPTY_USAGE)
        mini_error = account["error"]
        credential_status = account["credential_status"]
        if account["enabled"]:
            try:
                key = read_minimax_keychain(account["region"])
                credential_status = "configured"
                try:
                    mini_usage = fetch_minimax_quota(account["region"], key)
                finally:
                    del key
                mini_error = None
            except Exception as error:
                # Credential access/fetch errors are deliberately generic and never include key material.
                mini_error = str(error)
                if "钥匙串凭据" in mini_error:
                    credential_status = "missing"
                elif "未通过认证" in mini_error:
                    credential_status = "invalid"
        with locked_state() as state:
            mini = state["subscriptions"]["minimax"]
            mini.update(region=account["region"], usage=mini_usage, last_poll_at=now.isoformat(),
                        last_error=mini_error, credential_status=credential_status)
            import_legacy_minimax_jobs(state)

    try:
        with locked_state() as state:
            refresh_agent_discovery(state)
    except Exception as error:
        # Discovery must not prevent either provider's quota result from being committed.
        with locked_state() as state:
            state["last_error"] = str(error)

    if not schedule or subscription not in ("all", "gpt"):
        return
    state_snapshot = read_state()
    usage = state_snapshot["subscriptions"]["gpt"]["usage"]
    cli = cli or executable or "codex"
    jobs = []
    with locked_state() as state:
        if state.get("monitor_enabled"):
            for job in state["jobs"]:
                if job.get("subscription_id", "gpt") != "gpt" or job["status"] != "waiting":
                    continue
                if parse_at(job["due_at"]) > now:
                    continue
                protected = weekly_protection_reason(state["subscriptions"]["gpt"])
                if protected and not job.get("manual"):
                    job["detail"] = protected
                    job["due_at"] = (now + timedelta(minutes=5)).isoformat()
                    continue
                if not state["subscriptions"]["gpt"].get("auto_resume", True) and not job.get("manual"):
                    job["detail"] = "已关闭自动续跑"
                    continue
                if usage.get("allowed") is True:
                    job["status"] = "queued"
                    jobs.append(job["id"])
                else:
                    job["due_at"] = next_check(usage, now).isoformat()
        warm = bool(state.get("warmup") and warmup_due(state.get("warmup"), now))
        if warm:
            warm = state["warmup"].get("queued_date") != now.date().isoformat()
            if warm:
                state["warmup"]["queued_date"] = now.date().isoformat()
    for job_id in jobs:
        if submit:
            submit(run_job, job_id, cli, runner, server_factory)
        else:
            run_job(job_id, cli, runner, server_factory)
    if warm:
        if submit:
            submit(run_warmup, cli, now, runner, server_factory)
        else:
            run_warmup(cli, now, runner, server_factory)


def serve():
    # The lock is held by this service only; CLI status/settings use a different lock.
    directory = ensure_data_dir()
    with (directory / "service.lock").open("a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        with locked_state() as state:
            for job in state["jobs"]:
                if job["status"] == "queued":
                    job["status"] = "waiting"
                elif job["status"] == "running" and job.get("transport") != "desktop":
                    job.update(status="needs_attention", detail="后台曾中断，请先检查原会话再决定是否重试")
        with ThreadPoolExecutor(max_workers=1) as workers:
            while True:
                try:
                    tick(submit=workers.submit)
                except Exception as error:
                    with locked_state() as state:
                        state["last_error"] = str(error)
                        state["last_error_at"] = datetime.now().astimezone().isoformat()
                with locked_state() as state:
                    state["backend_version"] = BACKEND_VERSION
                    state["service_heartbeat"] = datetime.now().astimezone().isoformat()
                time.sleep(60)


def set_warmup(args):
    hour, minute = map(int, args.time.split(":"))
    if hour > 23 or minute > 59:
        raise SystemExit("Time must be HH:MM")
    with locked_state() as state:
        previous = state.get("warmup") or {}
        state["warmup"] = {"enabled": True, "time": args.time, "cwd": args.cwd, "targets": ["gpt"], "last_date": previous.get("last_date")}
    print(f"Daily warmup set for {args.time} (local Mac time)")


def clock_time(value: str) -> str:
    if not re.fullmatch(r"\d{2}:\d{2}", value):
        raise argparse.ArgumentTypeError("Use HH:MM")
    hour, minute = map(int, value.split(":"))
    if hour > 23 or minute > 59:
        raise argparse.ArgumentTypeError("Use HH:MM")
    return value


def show_status(as_json=False):
    state = read_state()
    if as_json:
        print(json.dumps(state, ensure_ascii=False))
        return
    print(f"Automatic monitoring: {'on' if state.get('monitor_enabled') else 'off'}")
    print(f"Last poll: {state.get('last_poll_at', 'never')}")
    if state.get("last_error"):
        print(f"Connection error: {state['last_error']}")
    for job in state["jobs"]:
        print(f"{job['id']}  {job['status']:16} {job['due_at']}  {job['thread']}")


def configure(args):
    agy_path = getattr(args, "agy_path", None)
    resolved_agy = discover_agy(agy_path) if agy_path else None
    if agy_path and not resolved_agy:
        raise ValueError("Antigravity CLI 路径无效或没有执行权限")
    with locked_state() as state:
        target_ids = ["gpt", "minimax", "antigravity"] if args.subscription == "all" else [args.subscription or "gpt"]
        if args.monitor is not None:
            for target_id in target_ids:
                state["subscriptions"][target_id]["monitor_enabled"] = args.monitor == "on"
                if target_id == "gpt":
                    state["monitor_enabled"] = args.monitor == "on"
                    state.setdefault("monitor_since", datetime.now().astimezone().isoformat())
        if args.notifications is not None:
            state["notifications"] = args.notifications == "on"
        if args.auto_resume is not None:
            for target_id in target_ids:
                state["subscriptions"][target_id]["auto_resume"] = (args.auto_resume == "on" and target_id != "antigravity")
        if agy_path is not None:
            state["subscriptions"]["antigravity"]["agy_path"] = resolved_agy
            refresh_agent_discovery(state)
        if args.weekly_reserve is not None:
            for target_id in set(target_ids) - {"antigravity"}:
                state["subscriptions"][target_id]["weekly_reserve_percent"] = args.weekly_reserve
        if args.agent_override is not None:
            agent_id, separator, subscription_id = args.agent_override.partition("=")
            if not separator or not re.fullmatch(r"[a-z0-9-]+", agent_id):
                raise ValueError("Agent override must be agent_id=subscription_id|auto")
            if subscription_id == "auto":
                state["agent_overrides"].pop(agent_id, None)
            elif subscription_id in ("gpt", "minimax", "claude", "third_party", "antigravity"):
                state["agent_overrides"][agent_id] = subscription_id
            else:
                raise ValueError("Subscription must be gpt, minimax, claude, third_party, antigravity, or auto")
            refresh_agent_discovery(state)
        if args.warmup == "off":
            if state.get("warmup"):
                state["warmup"]["enabled"] = False
        elif args.warmup:
            clock_time(args.warmup)
            targets = list(dict.fromkeys(part.strip() for part in args.warmup_targets.split(",") if part.strip()))
            if not targets or any(target not in ("gpt", "minimax") for target in targets):
                raise ValueError("Warmup targets must be gpt, minimax, or both")
            previous = state.get("warmup") or {}
            state["warmup"] = {
                "enabled": True, "time": args.warmup, "cwd": args.cwd,
                "last_date": previous.get("last_date"), "weekdays_only": args.days == "weekdays",
                "targets": targets, "results": previous.get("results", {}),
            }


def cancel_job(job_id: str):
    with locked_state() as state:
        for job in state["jobs"]:
            if job["id"] == job_id:
                if job["status"] == "running":
                    raise ValueError("Task is running; use the original Codex session to stop it")
                job["status"] = "cancelled"
                print(f"Cancelled {job_id}")
                return
    raise SystemExit(f"Job not found: {job_id}")


def dismiss_job(job_id: str):
    with locked_state() as state:
        for job in state["jobs"]:
            if job["id"] == job_id:
                if job["status"] == "running":
                    raise ValueError("Task is running and cannot be dismissed")
                job["status"] = "dismissed"
                print(f"Dismissed {job_id}")
                return
    raise SystemExit(f"Job not found: {job_id}")


def clear_history(subscription="all", now=None):
    cutoff = (now or datetime.now().astimezone()) - timedelta(days=7)
    terminal = {"finished", "cancelled", "superseded", "dismissed"}
    with locked_state() as state:
        before = len(state["jobs"])
        kept = []
        for job in state["jobs"]:
            job_subscription = job.get("subscription_id") or "gpt"
            selected = (subscription == "all" or job_subscription == subscription
                        or (subscription == "claude" and job.get("agent") == "claude-code"))
            old_attention = False
            if job.get("status") == "needs_attention":
                try:
                    old_attention = parse_at(job.get("last_run_at") or job.get("due_at")) < cutoff
                except (TypeError, ValueError):
                    old_attention = False
            if not selected or (job.get("status") not in terminal and not old_attention):
                kept.append(job)
        state["jobs"] = kept
        print(f"Cleared {before - len(kept)} historical task(s)")


def launch_agent_path() -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"


def install():
    if any(job["status"] in ("queued", "running") for job in read_state()["jobs"]):
        raise RuntimeError("仍有续跑任务正在执行，请等它结束后更新后台")
    cli = codex_path()
    directory = ensure_data_dir()
    installed_script = directory / "quota_companion.py"
    if Path(__file__).resolve() != installed_script.resolve():
        shutil.copy2(Path(__file__).resolve(), installed_script)
    installed_script.chmod(0o700)
    plist = {
        "Label": LABEL,
        "ProgramArguments": [sys.executable, str(installed_script), "serve"],
        "EnvironmentVariables": {
            "PATH": str(Path(cli).parent) + ":/usr/bin:/bin:/usr/sbin:/sbin",
            "CODEX_QUOTA_COMPANION_HOME": str(directory),
            "CODEX_QUOTA_CODEX": cli,
        },
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 30,
        "StandardOutPath": str(directory / "agent.log"),
        "StandardErrorPath": str(directory / "agent.log"),
    }
    target = launch_agent_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(plistlib.dumps(plist))
    uid = str(os.getuid())
    subprocess.run(["launchctl", "bootout", f"gui/{uid}", str(target)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    subprocess.run(["launchctl", "bootstrap", f"gui/{uid}", str(target)], check=True)
    with locked_state() as state:
        state["monitor_enabled"] = True
        state.setdefault("monitor_since", datetime.now().astimezone().isoformat())
    print(f"Installed LaunchAgent: {target}")



def minimax_command(action, job_id=None):
    directory = ensure_data_dir() / "minimax-commands"
    directory.mkdir(mode=0o700, exist_ok=True)
    command = {"action": action, "jobId": job_id, "created_at": time.time() * 1000}
    target = directory / f"{time.time_ns():020d}-{uuid.uuid4()}.json"
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(command))
    temporary.chmod(0o600)
    temporary.rename(target)


def install_minimax():
    source = Path(__file__).resolve().parent / "dsh-plugin"
    profile = Path(os.environ.get("DSH_HOME", str(Path.home() / ".dsh"))) / "profiles" / "desktop"
    patch = profile / "cordis.patch.yml"
    if not patch.is_file():
        raise RuntimeError("未找到 dsh desktop 配置，请先启动 dsh")
    version = json.loads((source / "package.json").read_text())["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise RuntimeError("Invalid adapter version")
    package_name = "raincoat-quota-dsh-v" + version.replace(".", "-")
    target = profile / "node_modules" / package_name
    target.mkdir(parents=True, exist_ok=True)
    for name in ("core.mjs", "credentials.mjs", "cordis.patch.yml", "package.json", "index.mjs"):
        temporary = target / ("." + name + ".tmp")
        shutil.copy2(source / name, temporary)
        os.replace(temporary, target / name)
    previous = patch.read_text()
    if "id: raincoat-quota-dsh" not in previous:
        updated = previous.rstrip() + f"\n\n- insert:\n    - id: raincoat-quota-dsh\n      name: {package_name}\n"
    else:
        pattern = r"(?m)(^    - id: raincoat-quota-dsh\n      name: )raincoat-quota-dsh(?:-v\d+-\d+-\d+)?(?=\n|$)"
        updated, count = re.subn(pattern, lambda match: match[1] + package_name, previous)
        if count != 1:
            raise RuntimeError("现有适配器配置格式未知，请检查 dsh 配置；未覆盖原配置")
    if updated != previous:
        backup = patch.with_name(patch.name + ".bak-quota-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
        shutil.copy2(patch, backup)
        temporary = patch.with_name(patch.name + ".quota.tmp")
        temporary.write_text(updated)
        temporary.chmod(patch.stat().st_mode & 0o777)
        os.replace(temporary, patch)
    print("已安装 MiniMax dsh 适配器。若状态未连接，请在任务空闲后重新打开 dsh。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    warm = sub.add_parser("warmup", help="Schedule a daily first request")
    warm.add_argument("--time", required=True, type=clock_time)
    warm.add_argument("--cwd", type=real_directory)
    sub.add_parser("warmup-off")
    status = sub.add_parser("status")
    status.add_argument("--json", action="store_true")
    mini = sub.add_parser("minimax-command")
    mini.add_argument("action", choices=["monitor-on", "monitor-off", "auto-on", "auto-off", "refresh", "cancel", "resume", "stop"])
    mini.add_argument("--job-id")
    sub.add_parser("minimax-install")
    sub.add_parser("tick")
    refresh = sub.add_parser("refresh", help="Refresh quota and agent discovery")
    refresh.add_argument("--subscription", choices=["gpt", "minimax", "antigravity", "all"], default="all")
    sub.add_parser("serve")
    sub.add_parser("uninstall")
    settings = sub.add_parser("configure")
    settings.add_argument("--monitor", choices=["on", "off"])
    settings.add_argument("--notifications", choices=["on", "off"])
    settings.add_argument("--warmup")
    settings.add_argument("--warmup-targets", default="gpt")
    settings.add_argument("--cwd", type=real_directory)
    settings.add_argument("--days", choices=["weekdays", "daily"], default="weekdays")
    settings.add_argument("--subscription", choices=["gpt", "minimax", "antigravity", "all"], default="gpt")
    settings.add_argument("--auto-resume", choices=["on", "off"])
    settings.add_argument("--weekly-reserve", type=int, choices=range(0, 51))
    settings.add_argument("--agent-override", help="agent_id=subscription_id|auto")
    settings.add_argument("--agy-path", help="Path to the official agy CLI; empty clears it")
    agy_event = sub.add_parser("antigravity-event")
    agy_event.add_argument("kind", choices=["status", "stop"])
    sub.add_parser("antigravity-setup")
    sub.add_parser("antigravity-uninstall")
    agy_open = sub.add_parser("antigravity-open")
    agy_open.add_argument("job_id")
    sub.add_parser("install")
    sub.add_parser("monitor-off")
    sub.add_parser("monitor-on")
    cancel = sub.add_parser("cancel")
    cancel.add_argument("job_id")
    dismiss = sub.add_parser("dismiss")
    dismiss.add_argument("job_id")
    history = sub.add_parser("clear-history")
    history.add_argument("--subscription", choices=["gpt", "minimax", "antigravity", "claude", "all"], default="all")
    args = parser.parse_args()
    if args.command == "minimax-command":
        minimax_command(args.action, args.job_id)
    elif args.command == "minimax-install":
        install_minimax()
    elif args.command == "warmup":
        set_warmup(args)
    elif args.command == "warmup-off":
        with locked_state() as state:
            if state.get("warmup"):
                state["warmup"]["enabled"] = False
        print("Warmup off")
    elif args.command == "status":
        show_status(args.json)
    elif args.command == "tick":
        tick()
    elif args.command == "refresh":
        tick(subscription=args.subscription, schedule=False)
    elif args.command == "antigravity-event":
        handle_antigravity_event(args.kind, json.load(sys.stdin))
        if args.kind == "stop":
            print('{"decision":"allow"}')
    elif args.command in ("antigravity-setup", "antigravity-uninstall"):
        try:
            print(configure_antigravity(args.command == "antigravity-setup"))
        except (OSError, ValueError, RuntimeError) as error:
            raise SystemExit(str(error)) from None
    elif args.command == "antigravity-open":
        antigravity_open(args.job_id)
    elif args.command == "serve":
        serve()
    elif args.command == "configure":
        configure(args)
    elif args.command == "uninstall":
        target = launch_agent_path()
        subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}", str(target)], check=False)
        target.unlink(missing_ok=True)
    elif args.command == "install":
        install()
    elif args.command == "monitor-off":
        with locked_state() as state:
            state["monitor_enabled"] = False
        print("Automatic monitoring off")
    elif args.command == "monitor-on":
        with locked_state() as state:
            state["monitor_enabled"] = True
            state["monitor_since"] = datetime.now().astimezone().isoformat()
        print("Automatic monitoring on")
    elif args.command == "cancel":
        cancel_job(args.job_id)
    elif args.command == "dismiss":
        dismiss_job(args.job_id)
    elif args.command == "clear-history":
        clear_history(args.subscription)


if __name__ == "__main__":
    main()
