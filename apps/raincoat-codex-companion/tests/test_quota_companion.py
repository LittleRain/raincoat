import importlib.util
import io
import json
import os
import plistlib
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch


MODULE_PATH = Path(__file__).resolve().parents[1] / "quota_companion.py"
SPEC = importlib.util.spec_from_file_location("quota_companion", MODULE_PATH)
companion = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(companion)


class FakeServer:
    def __init__(self, usage, threads, turns):
        self.usage = usage
        self.threads = threads
        self.turns = turns

    def call(self, method, params):
        if method == "account/rateLimits/read":
            return self.usage
        if method == "thread/list":
            return {"data": self.threads}
        if method == "thread/turns/list":
            return {"data": [self.turns[params["threadId"]]]}
        raise AssertionError(method)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        environment = patch.dict(os.environ, {"CODEX_QUOTA_COMPANION_HOME": self.temporary.name})
        environment.start()
        self.addCleanup(environment.stop)
        self.now = datetime.now().astimezone().replace(second=0, microsecond=0)
        self.thread = {"id": "thread-id", "title": "  修复任务\n继续检查  ", "cwd": self.temporary.name, "updatedAt": int(self.now.timestamp()), "status": {"type": "notLoaded"}}
        self.failed = {"id": "failed-turn", "status": "failed", "error": {"codexErrorInfo": "usageLimitExceeded"}}
        with companion.locked_state() as state:
            state["monitor_enabled"] = True
            state["monitor_since"] = (self.now - timedelta(minutes=1)).isoformat()

    def server(self, allowed, reset, turn=None):
        return FakeServer(
            {"ordinaryUsageAllowed": allowed, "rateLimitsByLimitId": {"codex": {
                "primary": {"usedPercent": 100 if not allowed else 0, "resetsAt": int(reset.timestamp())},
                "secondary": {"usedPercent": 20, "resetsAt": int((reset + timedelta(days=3)).timestamp())},
            }}},
            [self.thread],
            {"thread-id": turn or self.failed},
        )

    def test_discovers_quota_failure_and_waits_for_account_recovery(self):
        reset = self.now + timedelta(hours=2)
        calls = []
        runner = lambda command, cwd: (calls.append(command) or 0, "done")
        companion.tick(self.now, runner=runner, executable="/fake/codex", server_factory=lambda cli: self.server(False, reset))
        with companion.locked_state() as state:
            self.assertEqual(len(state["jobs"]), 1)
            self.assertEqual(state["jobs"][0]["failed_turn"], "failed-turn")
            self.assertEqual(state["jobs"][0]["title"], "修复任务 继续检查")
            self.assertEqual(state["jobs"][0]["subscription_id"], "gpt")
            self.assertEqual(state["jobs"][0]["agent"], "codex")
            self.assertEqual(companion.parse_at(state["jobs"][0]["due_at"]), reset)
        self.assertEqual(calls, [])
        companion.tick(reset, runner=runner, executable="/fake/codex", server_factory=lambda cli: self.server(True, reset))
        with companion.locked_state() as state:
            self.assertEqual(state["jobs"][0]["status"], "finished")
        self.assertEqual(calls[0][:4], ["/fake/codex", "exec", "resume", "--json"])

    def test_newer_turn_supersedes_queued_continuation(self):
        reset = self.now + timedelta(minutes=10)
        companion.tick(self.now, executable="/fake/codex", server_factory=lambda cli: self.server(False, reset))
        newer = {"id": "new-turn", "status": "completed", "error": None}
        companion.tick(reset, runner=lambda *_: self.fail("Must not resume"), executable="/fake/codex", server_factory=lambda cli: self.server(True, reset, newer))
        with companion.locked_state() as state:
            self.assertEqual(state["jobs"][0]["status"], "superseded")

    def test_completed_turn_is_not_queued(self):
        completed = {"id": "done", "status": "completed", "error": None}
        companion.tick(self.now, executable="/fake/codex", server_factory=lambda cli: self.server(False, self.now, completed))
        with companion.locked_state() as state:
            self.assertEqual(state["jobs"], [])

    def test_warmup_runs_once_in_grace_period(self):
        now = self.now.replace(hour=8, minute=5)
        with companion.locked_state() as state:
            state["monitor_enabled"] = False
            state["warmup"] = {"enabled": True, "time": "08:00", "cwd": self.temporary.name, "last_date": None}
        calls = []
        runner = lambda command, cwd: (calls.append(command) or 0, "READY")
        companion.tick(now, runner=runner, executable="/fake/codex", server_factory=lambda cli: self.server(True, now))
        companion.tick(now + timedelta(minutes=1), runner=runner, executable="/fake/codex", server_factory=lambda cli: self.server(True, now))
        self.assertEqual(len(calls), 1)
        self.assertIn("-C", calls[0])


    def test_state_is_available_during_execution(self):
        def runner(command, cwd):
            state = companion.read_state()
            self.assertEqual(state["jobs"][0]["status"], "running")
            # A settings write inside the runner would deadlock with the old design.
            with companion.locked_state() as current:
                current["notifications"] = False
            return 0, "done"
        companion.tick(self.now, runner=runner, executable="/fake/codex", server_factory=lambda _: self.server(True, self.now))
        self.assertFalse(companion.read_state()["notifications"])
        self.assertEqual(companion.read_state()["jobs"][0]["status"], "finished")

    def test_unknown_availability_never_resumes(self):
        calls = []
        companion.tick(self.now, runner=lambda *args: calls.append(args), executable="/fake/codex", server_factory=lambda _: self.server(None, self.now))
        self.assertEqual(calls, [])
        self.assertEqual(companion.read_state()["jobs"][0]["status"], "waiting")

    def test_pause_and_cancel_queued_task(self):
        pending = []
        companion.tick(self.now, executable="/fake/codex", server_factory=lambda _: self.server(True, self.now), submit=lambda *args: pending.append(args))
        self.assertEqual(len(pending), 1)
        with companion.locked_state() as state:
            state["monitor_enabled"] = False
        function, *args = pending[0]
        function(*args)
        job = companion.read_state()["jobs"][0]
        self.assertEqual(job["status"], "waiting")
        companion.cancel_job(job["id"])
        function(*args)
        self.assertEqual(companion.read_state()["jobs"][0]["status"], "cancelled")

    def test_connection_failure_before_start_is_retried(self):
        pending = []
        companion.tick(self.now, executable="/fake/codex", server_factory=lambda _: self.server(True, self.now), submit=lambda *args: pending.append(args))
        job = companion.read_state()["jobs"][0]
        def offline(_):
            raise RuntimeError("offline")
        companion.run_job(job["id"], "/fake/codex", server_factory=offline)
        latest = companion.read_state()["jobs"][0]
        self.assertEqual(latest["status"], "waiting")
        self.assertEqual(latest["attempts"], 0)

    def test_weekly_limit_and_weekend_warmup(self):
        weekly = self.now + timedelta(days=2)
        usage = {"allowed": False, "primary": {"usedPercent": 100, "resetsAt": int(self.now.timestamp())}, "secondary": {"usedPercent": 100, "resetsAt": int(weekly.timestamp())}}
        self.assertEqual(companion.next_check(usage, self.now), weekly)
        saturday = self.now + timedelta(days=(5 - self.now.weekday()) % 7)
        saturday = saturday.replace(hour=8, minute=5)
        self.assertFalse(companion.warmup_due({"enabled": True, "time": "08:00"}, saturday))

    def test_queued_warmup_is_submitted_once(self):
        now = self.now.replace(hour=8, minute=5)
        with companion.locked_state() as state:
            state["monitor_enabled"] = False
            state["warmup"] = {"enabled": True, "time": "08:00", "cwd": self.temporary.name}
        pending = []
        for minute in (0, 1):
            companion.tick(now + timedelta(minutes=minute), executable="/fake/codex", server_factory=lambda _: self.server(True, now), submit=lambda *args: pending.append(args))
        self.assertEqual(len(pending), 1)

    def test_old_warmup_state_migrates_to_gpt_target(self):
        migrated = companion.migrate_state({"warmup": {"enabled": True, "time": "08:00", "cwd": "/tmp"}})
        self.assertEqual(migrated["warmup"]["targets"], ["gpt"])

    def test_configure_gpt_warmup_does_not_require_cwd(self):
        with patch.object(companion.sys, "argv", ["quota_companion.py", "configure", "--warmup", "08:00", "--warmup-targets", "gpt"]):
            companion.main()
        self.assertEqual(companion.read_state()["warmup"]["targets"], ["gpt"])
        self.assertIsNone(companion.read_state()["warmup"]["cwd"])
        with patch.object(companion.sys, "argv", ["quota_companion.py", "configure", "--warmup", "08:00", "--warmup-targets", "minimax"]):
            companion.main()
        self.assertEqual(companion.read_state()["warmup"]["targets"], ["minimax"])
        with patch.object(companion.sys, "argv", ["quota_companion.py", "configure", "--warmup", "08:00", "--warmup-targets", "gpt,minimax", "--cwd", self.temporary.name]):
            companion.main()
        self.assertEqual(companion.read_state()["warmup"]["targets"], ["gpt", "minimax"])

    def test_gpt_warmup_uses_ephemeral_read_only_data_directory(self):
        now = self.now.replace(hour=8, minute=5)
        with companion.locked_state() as state:
            state["warmup"] = {"enabled": True, "time": "08:00", "targets": ["gpt"], "last_date": None}
        calls = []
        runner = lambda command, cwd: (calls.append((command, cwd)) or (0, "READY"))
        companion.run_warmup("/fake/codex", now, runner=runner,
                             server_factory=lambda cli: self.server(True, now))
        warmup_dir = Path(self.temporary.name) / "warmup"
        self.assertEqual(len(calls), 1)
        command, cwd = calls[0]
        self.assertEqual(command, ["/fake/codex", "exec", "--skip-git-repo-check", "--ephemeral",
                                   "-s", "read-only", "--json", "-C", str(warmup_dir),
                                   companion.WARMUP_PROMPT])
        self.assertEqual(cwd, str(warmup_dir))
        self.assertTrue(warmup_dir.is_dir())
        self.assertEqual(warmup_dir.stat().st_mode & 0o777, 0o700)

    def _set_minimax_warmup(self, targets=("minimax",)):
        now = self.now.replace(hour=8, minute=5)
        with companion.locked_state() as state:
            state["warmup"] = {"enabled": True, "time": "08:00", "cwd": self.temporary.name if "gpt" in targets else None,
                                "targets": list(targets), "last_date": None}
        return now

    def test_minimax_warmup_skips_unavailable_active_or_missing_credentials(self):
        for quota, key_error, expected in (
            ({"allowed": True, "primary": {"usedPercent": 2}}, None, "已有进行中的额度窗口"),
            ({"allowed": False, "primary": {"usedPercent": 0}}, None, "额度仍不可用"),
            (None, RuntimeError("MiniMax 钥匙串凭据不可用"), "缺少 MiniMax API Key"),
        ):
            now = self._set_minimax_warmup()
            with patch.object(companion, "read_minimax_account", return_value={"enabled": True, "region": "cn"}), \
                 patch.object(companion, "read_minimax_keychain", side_effect=key_error or (lambda _region: "secret-key")), \
                 patch.object(companion, "fetch_minimax_quota", return_value=quota), \
                 patch.object(companion, "run_minimax_warmup") as request:
                companion.run_warmup(None, now)
            warmup = companion.read_state()["warmup"]
            self.assertIn(expected, warmup["results"]["minimax"])
            request.assert_not_called()
            self.assertNotIn("secret-key", json.dumps(warmup))

    def test_minimax_warmup_sends_request_and_redacts_key_from_log(self):
        now = self._set_minimax_warmup()
        with patch.object(companion, "read_minimax_account", return_value={"enabled": True, "region": "cn", "error": None, "credential_status": "configured"}), \
             patch.object(companion, "read_minimax_keychain", return_value="secret-key"), \
             patch.object(companion, "fetch_minimax_quota", return_value={"allowed": True, "primary": {"usedPercent": 0}}), \
             patch.object(companion, "run_minimax_warmup", return_value=(0, "response mentions secret-key")) as request:
            companion.run_warmup(None, now)
        request.assert_called_once_with("cn", "secret-key")
        warmup = companion.read_state()["warmup"]
        self.assertEqual(warmup["results"]["minimax"], "预热成功")
        self.assertEqual(warmup["detail"], "MiniMax：预热成功")
        stored = json.dumps(warmup) + "".join(path.read_text() for path in (Path(self.temporary.name) / "logs").glob("*.log"))
        self.assertNotIn("secret-key", stored)

    def test_minimax_warmup_http_request_and_exception_are_credential_safe(self):
        import urllib.error
        class Response:
            def __enter__(self): return self
            def __exit__(self, *_): pass
            def read(self): return b"{}"
        captured = {}
        def open_request(request, timeout):
            captured.update(url=request.full_url, headers=dict(request.header_items()), body=json.loads(request.data), timeout=timeout)
            return Response()
        with patch.object(companion.urllib.request, "urlopen", side_effect=open_request):
            self.assertEqual(companion.run_minimax_warmup("cn", "secret-key"), (0, "MiniMax warmup request completed"))
        self.assertEqual(captured["url"], "https://api.minimaxi.com/v1/chat/completions")
        self.assertEqual(captured["timeout"], 15)
        self.assertEqual(captured["body"], {"model": "MiniMax-M3.1-Flash", "messages": [{"role": "user", "content": companion.WARMUP_PROMPT}], "max_tokens": 16})
        self.assertEqual(captured["headers"]["Authorization"], "Bearer secret-key")
        with patch.object(companion.urllib.request, "urlopen", side_effect=urllib.error.URLError("secret-key leaked by transport")):
            with self.assertRaises(RuntimeError) as raised:
                companion.run_minimax_warmup("international", "secret-key")
        self.assertIsNone(raised.exception.__context__)
        self.assertNotIn("secret-key", repr(raised.exception))

    def test_warmup_target_failure_does_not_block_other_model(self):
        now = self._set_minimax_warmup(("gpt", "minimax"))
        with patch.object(companion, "read_minimax_account", return_value={"enabled": True, "region": "cn", "error": None, "credential_status": "configured"}), \
             patch.object(companion, "read_minimax_keychain", return_value="secret-key"), \
             patch.object(companion, "fetch_minimax_quota", return_value={"allowed": True, "primary": {"usedPercent": 0}}), \
             patch.object(companion, "run_minimax_warmup", return_value=(0, "ok")):
            companion.run_warmup("/fake/codex", now,
                                 server_factory=lambda _: (_ for _ in ()).throw(RuntimeError("Codex offline")))
        results = companion.read_state()["warmup"]["results"]
        self.assertIn("Codex offline", results["gpt"])
        self.assertEqual(results["minimax"], "预热成功")

    def test_minimax_warmup_runs_when_codex_poll_fails(self):
        now = self.now.replace(hour=8, minute=5)
        with companion.locked_state() as state:
            state["warmup"] = {"enabled": True, "time": "08:00", "cwd": None, "targets": ["minimax"]}
        with patch.object(companion, "read_minimax_account", return_value={"enabled": True, "region": "cn", "error": None, "credential_status": "configured"}), \
             patch.object(companion, "read_minimax_keychain", return_value="secret-key"), \
             patch.object(companion, "fetch_minimax_quota", return_value={"allowed": True, "primary": {"usedPercent": 0}}), \
             patch.object(companion, "run_minimax_warmup", return_value=(0, "ok")) as request, \
             patch.object(companion, "discover_agents", return_value=[]):
            companion.tick(now, executable="/fake/codex", server_factory=lambda _: (_ for _ in ()).throw(RuntimeError("Codex offline")))
        request.assert_called_once()
        self.assertEqual(companion.read_state()["warmup"]["results"]["minimax"], "预热成功")

    def test_install_migrates_without_losing_job_history(self):
        with companion.locked_state() as state:
            state["jobs"].append({"id": "old", "status": "finished"})
        target = Path(self.temporary.name) / "agent.plist"
        with patch.object(companion, "codex_path", return_value="/fake/bin/codex"), patch.object(companion, "launch_agent_path", return_value=target), patch.object(companion.subprocess, "run") as launch:
            companion.install()
        plist = plistlib.loads(target.read_bytes())
        self.assertEqual(plist["ProgramArguments"][-1], "serve")
        self.assertTrue(plist["KeepAlive"])
        self.assertNotIn("StartInterval", plist)
        self.assertEqual(plist["EnvironmentVariables"]["CODEX_QUOTA_CODEX"], "/fake/bin/codex")
        self.assertEqual(launch.call_count, 2)
        self.assertEqual(companion.read_state()["jobs"][0]["id"], "old")

    def test_update_does_not_interrupt_running_job(self):
        with companion.locked_state() as state:
            state["jobs"].append({"id": "running", "status": "running"})
        with self.assertRaises(RuntimeError):
            companion.install()

    def test_active_writer_conflict_waits_and_retries(self):
        output = "Error: thread/resume: thread-store conflict: thread thread-id already has an active writer (code -32600)"
        companion.tick(self.now, runner=lambda *_: (1, output), executable="/fake/codex", server_factory=lambda _: self.server(True, self.now))
        job = companion.read_state()["jobs"][0]
        self.assertEqual(job["status"], "waiting")
        companion.tick(companion.parse_at(job["due_at"]), runner=lambda *_: (0, "done"), executable="/fake/codex", server_factory=lambda _: self.server(True, self.now))
        self.assertEqual(companion.read_state()["jobs"][0]["status"], "finished")

    def queued_job(self):
        companion.tick(self.now, executable="/fake/codex", server_factory=lambda _: self.server(True, self.now), submit=lambda *args: None)
        return companion.read_state()["jobs"][0]

    def test_desktop_route_keeps_original_permissions_and_tracks_completion(self):
        job = self.queued_job()
        class Desktop:
            requests = []
            def __enter__(inner): return inner
            def __exit__(inner, *_): pass
            def call(inner, method, params, target=None, before_send=None):
                if before_send: before_send()
                inner.requests.append((method, params, target))
                return {"handledByClientId": "owner", "result": {}}
        with patch.object(companion, "DesktopIPC", Desktop):
            companion.dispatch_desktop(job, "/fake/codex", lambda _: self.server(True, self.now))
        method, params, target = Desktop.requests[-1]
        self.assertEqual(method, "thread-follower-start-turn")
        self.assertEqual(target, "owner")
        self.assertEqual(params["conversationId"], job["thread"])
        request = params["turnStart"]["request"]
        self.assertEqual(set(request), {"threadId", "input"})
        current = companion.read_state()["jobs"][0]
        self.assertEqual(current["status"], "running")
        newer = {"id": "resumed-turn", "status": "completed"}
        companion.reconcile_desktop(companion.read_state(), self.server(True, self.now, newer), self.now)
        self.assertEqual(companion.read_state()["jobs"][0]["status"], "finished")

    def test_desktop_timeout_does_not_duplicate_dispatch(self):
        job = self.queued_job()
        class Desktop:
            def __enter__(inner): return inner
            def __exit__(inner, *_): pass
            def call(inner, method, params, target=None, before_send=None):
                if before_send:
                    before_send()
                    raise TimeoutError("response lost")
                return {"handledByClientId": "owner", "result": {}}
        with patch.object(companion, "DesktopIPC", Desktop), self.assertRaises(TimeoutError):
            companion.dispatch_desktop(job, "/fake/codex", lambda _: self.server(True, self.now))
        current = companion.read_state()["jobs"][0]
        self.assertEqual(current["desktop_delivery"], "unconfirmed")
        self.assertEqual(current["status"], "running")
        pending = []
        companion.tick(self.now + timedelta(minutes=1), executable="/fake/codex", server_factory=lambda _: self.server(True, self.now), submit=lambda *args: pending.append(args))
        self.assertEqual(pending, [])
        companion.reconcile_desktop(companion.read_state(), self.server(True, self.now), companion.parse_at(current["desktop_sent_at"]) + timedelta(minutes=6))
        self.assertEqual(companion.read_state()["jobs"][0]["status"], "needs_attention")

    def test_existing_writer_failure_is_recovered_without_recovering_other_failures(self):
        state = {"jobs": [{"status": "needs_attention", "detail": "thread-store conflict: thread x already has an active writer"}, {"status": "needs_attention", "detail": "network timeout"}]}
        companion.recover_writer_conflicts(state, self.now)
        self.assertEqual(state["jobs"][0]["status"], "waiting")
        self.assertEqual(state["jobs"][1]["status"], "needs_attention")

    def test_minimax_commands_are_ordered_private_and_do_not_change_codex_state(self):
        before = companion.read_state()
        companion.minimax_command("monitor-off")
        companion.minimax_command("monitor-on")
        files = sorted((Path(self.temporary.name) / "minimax-commands").glob("*.json"))
        import json
        self.assertEqual([json.loads(p.read_text())["action"] for p in files], ["monitor-off", "monitor-on"])
        self.assertTrue(all(p.stat().st_mode & 0o077 == 0 for p in files))
        self.assertEqual(companion.read_state(), before)

    def test_minimax_install_preserves_dsh_configuration_and_is_idempotent(self):
        profile = Path(self.temporary.name) / "profiles/desktop"
        profile.mkdir(parents=True)
        patch_file = profile / "cordis.patch.yml"
        original = "- id: my-existing-plugin\n  config: {enabled: true}\n"
        patch_file.write_text(original)
        with patch.dict(os.environ, {"DSH_HOME": self.temporary.name}):
            companion.install_minimax()
            companion.install_minimax()
        self.assertTrue(patch_file.read_text().startswith(original))
        self.assertEqual(patch_file.read_text().count("id: raincoat-quota-dsh"), 1)
        self.assertTrue((profile / "node_modules/raincoat-quota-dsh-v0-5-0/index.mjs").exists())

    def test_minimax_upgrade_replaces_cached_module_path(self):
        profile = Path(self.temporary.name) / "profiles/desktop"
        profile.mkdir(parents=True)
        patch_file = profile / "cordis.patch.yml"
        patch_file.write_text("- insert:\n    - id: raincoat-quota-dsh\n      name: raincoat-quota-dsh\n")
        with patch.dict(os.environ, {"DSH_HOME": self.temporary.name}):
            companion.install_minimax()
        self.assertIn("name: raincoat-quota-dsh-v0-5-0", patch_file.read_text())

    def test_weekly_reserve_blocks_automatic_resume_with_detail(self):
        with companion.locked_state() as state:
            state["subscriptions"]["gpt"].update(weekly_reserve_percent=85,
                                                   usage={"allowed": True, "primary": {"usedPercent": 0},
                                                          "secondary": {"usedPercent": 20}})
            state["jobs"].append({"id": "protected", "thread": "thread-id", "failed_turn": "failed-turn",
                                  "cwd": self.temporary.name, "status": "waiting", "due_at": self.now.isoformat(),
                                  "subscription_id": "gpt", "agent": "codex"})
        calls = []
        companion.tick(self.now, runner=lambda *args: calls.append(args), executable="/fake/codex",
                       server_factory=lambda _: self.server(True, self.now))
        job = next(j for j in companion.read_state()["jobs"] if j["id"] == "protected")
        self.assertEqual(calls, [])
        self.assertEqual(job["detail"], "每周剩余额度低于保护阈值（85%），已暂停自动续跑")


class SubscriptionTests(unittest.TestCase):
    def test_parse_minimax_quota_valid_unlimited_exhausted_and_invalid(self):
        body = {"base_resp": {"status_code": 0}, "model_remains": [
            {"model_name": "video", "current_interval_status": 3},
            {"model_name": "MiniMax-M2", "current_interval_remaining_percent": 40,
             "current_weekly_remaining_percent": 15, "end_time": 1800000000000, "weekly_end_time": 1800000000000},
        ]}
        quota = companion.parse_minimax_quota(body)
        self.assertEqual(quota["primary"], {"usedPercent": 60, "resetsAt": 1800000000, "unlimited": False})
        self.assertEqual(quota["secondary"]["usedPercent"], 85)
        self.assertTrue(quota["allowed"])
        body["model_remains"] = [{"model_name": "general", "current_interval_status": 3,
                                  "current_weekly_status": 3}]
        unlimited = companion.parse_minimax_quota(body)
        self.assertEqual(unlimited["primary"]["usedPercent"], 0)
        self.assertTrue(unlimited["primary"]["unlimited"])
        body["model_remains"] = [{"model_name": "general", "current_interval_remaining_percent": 0,
                                  "current_weekly_remaining_percent": 0}]
        self.assertFalse(companion.parse_minimax_quota(body)["allowed"])
        for invalid in ({"base_resp": {"status_code": 1004}}, {"base_resp": {"status_code": 0}, "model_remains": []}):
            with self.assertRaises(ValueError):
                companion.parse_minimax_quota(invalid)

    def test_minimax_account_and_keychain_fail_closed_without_leaking_secret(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(companion.read_minimax_account(directory)["credential_status"], "missing")
            account_file = Path(directory) / "minimax-account.json"
            account_file.write_text(json.dumps({"region": "cn", "enabled": False}))
            self.assertEqual(companion.read_minimax_account(directory)["credential_status"], "missing")
            account_file.write_text(json.dumps({"region": "bad", "enabled": True}))
            self.assertEqual(companion.read_minimax_account(directory)["credential_status"], "invalid")
            account_file.write_text(json.dumps({"region": "international", "enabled": True}))
            account = companion.read_minimax_account(directory)
            self.assertEqual(account["region"], "international")
            seen = []
            def keychain(args, **kwargs):
                seen.append((args, kwargs))
                return type("Result", (), {"stdout": "test-api-secret\n"})()
            self.assertEqual(companion.read_minimax_keychain(account["region"], keychain), "test-api-secret")
            self.assertEqual(seen[0][0][5], "international")
            self.assertEqual(seen[0][1]["timeout"], 8)
            def denied(*_args, **_kwargs):
                raise RuntimeError("secret test-api-secret")
            with self.assertRaises(RuntimeError) as caught:
                companion.read_minimax_keychain("cn", denied)
            self.assertNotIn("test-api-secret", str(caught.exception))

    def test_discover_agents_classifies_endpoints_and_applies_overrides(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            codex = home / ".codex"; codex.mkdir()
            (codex / "auth.json").write_text('{"auth_mode":"chatgpt"}')
            mini = home / ".minimax"; mini.mkdir()
            (mini / "config.yaml").write_text("provider:\n  minimax:\n    options:\n      baseURL: https://llmapi.bilibili.co/v1?token=hidden\n      apiKey: hidden\n")
            claude = home / ".claude"; claude.mkdir()
            (claude / "settings.json").write_text(json.dumps({"env": {"ANTHROPIC_BASE_URL": "https://llmapi.bilibili.co/v1?token=hidden"}}))
            (codex / "config.toml").write_text('model_provider = "proxy"\nbase_url = "https://api.minimaxi.com/v1?token=hidden"\n')
            agents = companion.discover_agents(home=home, env={"DSH_HOME": str(home / ".dsh")},
                                               paths={"minimax_state": home / "absent-state.json"},
                                               overrides={"codex": "gpt"})
            by_id = {agent["id"]: agent for agent in agents}
            self.assertEqual(by_id["codex"]["detected_subscription"], "minimax")
            self.assertEqual(by_id["codex"]["subscription_id"], "gpt")
            self.assertNotIn("token", by_id["codex"]["endpoint"])
            self.assertEqual(by_id["minimax-code"]["detected_subscription"], "third_party")
            self.assertEqual(by_id["minimax-code"]["note"], "第三方 API，额度由服务方决定")
            self.assertEqual(by_id["claude-code"]["detected_subscription"], "third_party")
            self.assertNotIn("dsh", by_id)
            (claude / "settings.json").write_text('{"env":{"ANTHROPIC_BASE_URL":"https://api.minimax.io"}}')
            self.assertEqual({a["id"]: a for a in companion.discover_agents(home=home, env={})}["claude-code"]["detected_subscription"], "minimax")
            (claude / "settings.json").write_text("{}")
            self.assertEqual({a["id"]: a for a in companion.discover_agents(home=home, env={})}["claude-code"]["note"], "待 P2 接入额度")
            (codex / "config.toml").unlink()
            detected = {a["id"]: a for a in companion.discover_agents(home=home, env={})}
            self.assertEqual(detected["codex"]["detected_subscription"], "gpt")
            self.assertEqual(detected["codex"]["access_mode"], "official_subscription")
            (codex / "config.toml").write_text('base_url = "https://llmapi.bilibili.co/v1"\n')
            self.assertEqual({a["id"]: a for a in companion.discover_agents(home=home, env={})}["codex"]["detected_subscription"], "third_party")
            (mini / "config.yaml").write_text("provider:\n  minimax:\n    options:\n      baseURL: https://api.minimax.io/v1\n")
            mini_agent = {a["id"]: a for a in companion.discover_agents(home=home, env={})}["minimax-code"]
            self.assertEqual(mini_agent["detected_subscription"], "minimax")
            self.assertEqual(mini_agent["access_mode"], "official_subscription")

    def test_legacy_minimax_jobs_merge_without_overwriting_existing_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            legacy = Path(directory) / "minimax-state.json"
            legacy.write_text(json.dumps({"jobs": [
                {"id": "kept", "status": "waiting", "thread": "old-thread"},
                {"id": "observing", "status": "observing"},
            ]}))
            state = {"jobs": [{"id": "kept", "status": "finished", "thread": "new-thread"}]}
            companion.migrate_state(state)
            companion.import_legacy_minimax_jobs(state, legacy)
            self.assertEqual(len(state["jobs"]), 1)
            legacy.write_text(json.dumps({"jobs": [{"id": "legacy", "status": "waiting", "thread": "old-thread"}]}))
            companion.import_legacy_minimax_jobs(state, legacy)
            self.assertEqual(state["jobs"][-1]["subscription_id"], "minimax")
            self.assertEqual(state["jobs"][-1]["agent"], "dsh")

    def test_tick_isolates_minimax_refresh_from_codex_failure_and_discovers_agents(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(os.environ, {"CODEX_QUOTA_COMPANION_HOME": directory}):
                (Path(directory) / "minimax-account.json").write_text('{"region":"cn","enabled":true}')
                with patch.object(companion, "read_minimax_keychain", return_value="test-key") as read_key, \
                     patch.object(companion, "fetch_minimax_quota", return_value={"allowed": True, "primary": {}, "secondary": {}}) as fetch, \
                     patch.object(companion, "discover_agents", return_value=[{"id": "dsh"}]) as agents:
                    def broken_server(_):
                        raise RuntimeError("Codex offline")
                    companion.tick(executable="/fake/codex", server_factory=broken_server, schedule=False)
                    state = companion.read_state()
                    self.assertEqual(state["subscriptions"]["gpt"]["last_error"], "Codex offline")
                    self.assertTrue(state["subscriptions"]["minimax"]["usage"]["allowed"])
                    self.assertEqual(state["agents"], [{"id": "dsh"}])
                    read_key.assert_called_once_with("cn")
                    fetch.assert_called_once_with("cn", "test-key")
                    agents.assert_called_once()

    def test_configure_and_refresh_cli(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CODEX_QUOTA_COMPANION_HOME": directory}):
            with patch.object(companion.sys, "argv", ["quota_companion.py", "configure", "--subscription", "minimax",
                                                        "--auto-resume", "off", "--weekly-reserve", "25",
                                                        "--agent-override", "claude-code=minimax"]):
                companion.main()
            state = companion.read_state()
            self.assertFalse(state["subscriptions"]["minimax"]["auto_resume"])
            self.assertEqual(state["subscriptions"]["minimax"]["weekly_reserve_percent"], 25)
            self.assertEqual(state["agent_overrides"]["claude-code"], "minimax")
            with patch.object(companion, "tick") as poll, patch.object(companion.sys, "argv", ["quota_companion.py", "refresh", "--subscription", "minimax"]):
                companion.main()
            poll.assert_called_once_with(subscription="minimax", schedule=False)

    def test_configure_all_updates_both_subscriptions(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CODEX_QUOTA_COMPANION_HOME": directory}), \
             patch.object(companion.sys, "argv", ["quota_companion.py", "configure", "--subscription", "all",
                                                    "--monitor", "off", "--auto-resume", "off", "--weekly-reserve", "20"]):
            companion.main()
            state = companion.read_state()
            for subscription in ("gpt", "minimax"):
                self.assertFalse(state["subscriptions"][subscription]["monitor_enabled"])
                self.assertFalse(state["subscriptions"][subscription]["auto_resume"])
                self.assertEqual(state["subscriptions"][subscription]["weekly_reserve_percent"], 20)

    def test_dismiss_cli_rejects_running_and_dismisses_other_tasks(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CODEX_QUOTA_COMPANION_HOME": directory}):
            with companion.locked_state() as state:
                state["jobs"] = [{"id": "attention", "status": "needs_attention"}, {"id": "running", "status": "running"}]
            with patch.object(companion.sys, "argv", ["quota_companion.py", "dismiss", "attention"]):
                companion.main()
            self.assertEqual(companion.read_state()["jobs"][0]["status"], "dismissed")
            with patch.object(companion.sys, "argv", ["quota_companion.py", "dismiss", "running"]), self.assertRaises(ValueError):
                companion.main()

    def test_clear_history_cli_clears_only_selected_history(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CODEX_QUOTA_COMPANION_HOME": directory}):
            now = datetime.now().astimezone()
            with companion.locked_state() as state:
                state["jobs"] = [
                    {"id": "done", "status": "finished", "subscription_id": "gpt"},
                    {"id": "old-attention", "status": "needs_attention", "subscription_id": "gpt", "due_at": (now - timedelta(days=8)).isoformat()},
                    {"id": "recent-attention", "status": "needs_attention", "subscription_id": "gpt", "due_at": now.isoformat()},
                    {"id": "mini-done", "status": "finished", "subscription_id": "minimax"},
                    {"id": "waiting", "status": "waiting", "subscription_id": "gpt"},
                ]
            with patch.object(companion.sys, "argv", ["quota_companion.py", "clear-history", "--subscription", "gpt"]):
                companion.main()
            self.assertEqual({job["id"] for job in companion.read_state()["jobs"]}, {"recent-attention", "mini-done", "waiting"})


class CodexResolverTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)

    def executable(self, name, body):
        path = Path(self.temporary.name) / name
        path.write_text(f"#!{sys.executable}\n{body}\n")
        path.chmod(0o755)
        return str(path)

    def test_codex_path_skips_broken_override_and_reports_why(self):
        broken = self.executable(
            "broken-codex",
            "import sys\n"
            "sys.stderr.write('Error: Missing optional dependency @openai/codex-darwin-arm64\\n')\n"
            "sys.exit(1)",
        )
        working = self.executable("working-codex", "print('codex-cli 0.177.3')")
        stderr = io.StringIO()
        with patch.dict(os.environ, {"CODEX_QUOTA_CODEX": broken}), \
             patch.object(companion.shutil, "which", return_value=None), \
             patch.object(companion, "CODEX_FALLBACK_CANDIDATES", (working,)), \
             redirect_stderr(stderr):
            self.assertEqual(companion.codex_path(), working)
        diagnostic = stderr.getvalue()
        self.assertIn(broken, diagnostic)
        self.assertIn("Missing optional dependency", diagnostic)
        self.assertIn(working, diagnostic)

    def test_codex_path_fails_with_all_candidate_diagnostics(self):
        broken = self.executable(
            "broken-codex",
            "import sys\n"
            "sys.stderr.write('Error: Missing optional dependency @openai/codex-darwin-arm64\\n')\n"
            "sys.exit(1)",
        )
        missing = str(Path(self.temporary.name) / "missing-codex")
        with self.assertRaises(RuntimeError) as raised:
            companion.codex_path(candidates=[broken, missing])
        message = str(raised.exception)
        self.assertIn("没有可用的 codex CLI", message)
        self.assertIn(broken, message)
        self.assertIn("Missing optional dependency", message)
        self.assertIn(missing, message)

    def test_app_server_reports_early_exit_stderr_without_waiting_for_timeout(self):
        broken = self.executable(
            "broken-app-server",
            "import sys\n"
            "sys.stderr.write('Error: Missing optional dependency @openai/codex-darwin-arm64\\n')\n"
            "sys.exit(1)",
        )
        started = time.monotonic()
        with self.assertRaises(RuntimeError) as raised:
            companion.AppServer(broken)
        elapsed = time.monotonic() - started
        message = str(raised.exception)
        self.assertLess(elapsed, 5)
        self.assertIn("Missing optional dependency", message)
        self.assertIn("exit 1", message)
        self.assertNotIn("timed out", message.lower())

    def test_app_server_keeps_working_when_stderr_is_open(self):
        server_script = self.executable(
            "working-app-server",
            "import json, sys\n"
            "for line in sys.stdin:\n"
            "    message = json.loads(line)\n"
            "    if message.get('method') == 'initialize':\n"
            "        print(json.dumps({'id': message['id'], 'result': {'userAgent': 'test'}}), flush=True)\n"
            "    elif message.get('method') == 'account/rateLimits/read':\n"
            "        print(json.dumps({'id': message['id'], 'result': {'ordinaryUsageAllowed': True}}), flush=True)\n",
        )
        with companion.AppServer(server_script) as server:
            result = server.call("account/rateLimits/read", {"excludeResetCreditDetails": True})
        self.assertTrue(result["ordinaryUsageAllowed"])

    def test_app_server_reports_timeout_only_when_process_is_still_running(self):
        slow = self.executable("slow-app-server", "import time\ntime.sleep(5)")
        started = time.monotonic()
        with patch.object(companion, "APP_SERVER_TIMEOUT_SECONDS", 0.4), \
             self.assertRaises(RuntimeError) as raised:
            companion.AppServer(slow)
        elapsed = time.monotonic() - started
        message = str(raised.exception)
        self.assertLess(elapsed, 5)
        self.assertIn("timed out", message.lower())


if __name__ == "__main__":
    unittest.main()
