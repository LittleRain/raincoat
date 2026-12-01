import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "quota_companion.py"
CONVERSATION = "f3b5cb46-5eef-4de0-9d36-66f5ab4d4d8c"


class AntigravityTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="relay test ")
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.support = self.home / "Application Support"
        self.support.mkdir()
        self.script = self.support / SCRIPT.name
        shutil.copyfile(SCRIPT, self.script)
        self.agy = self.home / ".local" / "bin" / "agy"
        self.agy.parent.mkdir(parents=True)
        self.agy.write_text("#!/bin/sh\nexit 99\n")
        self.agy.chmod(0o700)
        self.workspace = self.home / "Project's files"
        self.workspace.mkdir()
        self.gemini = self.home / ".gemini"
        self.settings = self.gemini / "antigravity-cli" / "settings.json"
        self.hooks = self.gemini / "config" / "hooks.json"
        self.env = {**os.environ, "HOME": str(self.home), "PATH": "/usr/bin:/bin",
                    "CODEX_QUOTA_COMPANION_HOME": str(self.support)}

    def command(self, *args, check=True):
        return subprocess.run([sys.executable, str(self.script), *args], env=self.env,
                              cwd=self.workspace, capture_output=True, text=True, check=check)

    def dispatch(self, command, payload):
        return subprocess.run(["/bin/sh", "-c", command], env=self.env, cwd=self.workspace,
                              input=json.dumps(payload), capture_output=True, text=True, check=True).stdout

    def state(self):
        return json.loads(self.command("status", "--json").stdout)

    def subscription(self):
        return self.state()["subscriptions"]["antigravity"]

    def fixture(self, **fields):
        return {
            "conversationId": CONVERSATION, "executionNum": 7, "fullyIdle": True,
            "workspacePaths": [str(self.workspace)], "terminationReason": "error",
            "error": "429: Gemini Pro quota is exhausted",
            "transcriptPath": str(self.gemini / "antigravity-cli" / "brain" / CONVERSATION /
                                  ".system_generated" / "logs" / "transcript.jsonl"),
            "lastUserInput": "private prompt",
            **fields,
        }

    def stop_command(self):
        return json.loads(self.hooks.read_text())["raincoat-antigravity"]["Stop"][0]["command"]

    def test_cli_lifecycle_keeps_account_metadata_private(self):
        self.command("refresh", "--subscription", "antigravity")
        self.assertEqual(self.subscription()["credential_status"], "detected")
        self.command("antigravity-setup")
        status = json.loads(self.settings.read_text())["statusLine"]["command"]
        self.assertEqual(self.dispatch(status, {
            "product": "antigravity", "email": "private@example.com",
            "quota": {"gemini-weekly": {"remaining_fraction": 0.3, "reset_time": "2026-12-01T08:00:00Z"},
                      "broken": {"remaining_fraction": "bad", "remaining_amount": True, "disabled": "no"},
                      "extended": {"reset_time": "2026-12-01T08:00:00.123456789Z"}},
        }), "")
        self.assertEqual(self.subscription()["quota_buckets"],
                         {"gemini-weekly": {"remaining_fraction": 0.3, "reset_time": "2026-12-01T08:00:00+00:00"},
                          "extended": {"reset_time": "2026-12-01T08:00:00.123456+00:00"}})
        stop = self.stop_command()
        self.assertEqual(json.loads(self.dispatch(stop, self.fixture())), {"decision": "allow"})
        self.assertEqual(self.state()["jobs"], [])
        self.command("configure", "--subscription", "antigravity", "--monitor", "on", "--auto-resume", "on")
        self.assertFalse(self.subscription()["auto_resume"])
        ignored = self.fixture(transcriptPath=str(self.gemini / "antigravity" / "transcript.jsonl"))
        self.dispatch(stop, ignored)
        self.assertEqual(self.state()["jobs"], [])
        self.dispatch(stop, self.fixture())
        first = self.state()["jobs"][0]
        self.assertEqual(first["status"], "waiting")
        self.dispatch(stop, self.fixture())
        self.assertEqual(self.state()["jobs"], [first])
        launch = json.loads(self.command("antigravity-open", first["id"]).stdout)
        self.assertEqual(launch, {"executable": str(self.agy.resolve()), "cwd": str(self.workspace.resolve()),
                                  "conversation_id": CONVERSATION})
        self.dispatch(stop, self.fixture(executionNum=8, error="429 too many requests"))
        self.assertEqual([job["status"] for job in self.state()["jobs"]], ["superseded", "needs_attention"])
        self.dispatch(stop, self.fixture(executionNum=9, terminationReason="model_stop", error=""))
        self.assertTrue(all(job["status"] == "superseded" for job in self.state()["jobs"]))
        self.dispatch(stop, self.fixture())
        self.assertEqual(len(self.state()["jobs"]), 2)
        stored = (self.support / "state.json").read_text()
        for value in ("private@example.com", "private prompt", "too many requests", "transcript.jsonl"):
            self.assertNotIn(value, stored)
        self.command("antigravity-uninstall")
        self.assertEqual(json.loads(self.settings.read_text()), {})
        self.assertEqual(json.loads(self.hooks.read_text()), {})
        self.dispatch(status, {"product": "antigravity", "quota": {"gemini": {"remaining_fraction": 1}}})
        self.assertEqual(self.subscription()["quota_buckets"], {})

    def test_connect_preserves_custom_statusline_and_other_hooks(self):
        self.settings.parent.mkdir(parents=True)
        self.hooks.parent.mkdir(parents=True)
        settings = {"statusLine": {"type": "command", "command": "echo custom"}, "agentMode": "plan"}
        hooks = {"custom-linter": {"Stop": [{"command": "echo other"}]}}
        self.settings.write_text(json.dumps(settings))
        self.hooks.write_text(json.dumps(hooks))
        self.assertIn("保留现有", self.command("antigravity-setup").stdout)
        self.assertEqual(json.loads(self.settings.read_text()), settings)
        self.command("antigravity-setup")
        self.command("antigravity-uninstall")
        self.assertEqual(json.loads(self.settings.read_text()), settings)
        self.assertEqual(json.loads(self.hooks.read_text()), hooks)

    def test_only_explicit_quota_exhaustion_waits_for_quota(self):
        self.command("antigravity-setup")
        self.command("configure", "--subscription", "antigravity", "--monitor", "on")
        stop = self.stop_command()
        cases = [
            ("Deadline exceeded while fetching quota", "needs_attention"),
            ("Rate limit exceeded for project, quota", "needs_attention"),
            ("no quota project set", "needs_attention"),
            ("429 RESOURCE_EXHAUSTED", "needs_attention"),
            ('429 Quota exceeded for quota metric "Generate Content API requests per minute"', "needs_attention"),
            ("Quota exceeded for aiplatform.googleapis.com/generate_content_requests_per_minute", "needs_attention"),
            ("You have exhausted your capacity on this model", "waiting"),
            ("429: Gemini Pro quota is exhausted", "waiting"),
            ("QUOTA_EXHAUSTED", "waiting"),
        ]
        for number, (error, expected) in enumerate(cases):
            with self.subTest(error=error):
                self.dispatch(stop, self.fixture(executionNum=number, error=error))
                self.assertEqual(self.state()["jobs"][-1]["status"], expected)

    def test_reopened_session_accepts_reset_counter_when_transcript_advanced(self):
        self.command("antigravity-setup")
        self.command("configure", "--subscription", "antigravity", "--monitor", "on")
        stop = self.stop_command()
        transcript = Path(self.fixture()["transcriptPath"])
        transcript.parent.mkdir(parents=True)
        transcript.touch()
        os.utime(transcript, ns=(1_000_000_000, 1_000_000_000))
        self.dispatch(stop, self.fixture())
        self.dispatch(stop, self.fixture())
        self.assertEqual(len(self.state()["jobs"]), 1)
        os.utime(transcript, ns=(2_000_000_000, 2_000_000_000))
        stopped = self.fixture(executionNum=1, terminationReason="max_steps_exceeded", error="")
        self.dispatch(stop, stopped)
        self.dispatch(stop, stopped)
        self.assertEqual([job["status"] for job in self.state()["jobs"]], ["superseded", "needs_attention"])
        self.dispatch(stop, self.fixture(executionNum=2, terminationReason="model_stop", error=""))
        self.assertEqual([job["status"] for job in self.state()["jobs"]], ["superseded", "superseded"])

    def test_reconnect_repairs_outdated_owned_python_commands(self):
        self.command("antigravity-setup")
        settings = json.loads(self.settings.read_text())
        hooks = json.loads(self.hooks.read_text())
        handler = hooks["raincoat-antigravity"]["Stop"][0]
        for entry in (settings["statusLine"], handler):
            parts = shlex.split(entry["command"])
            parts[2] = "/retired/python3.14"
            entry["command"] = shlex.join(parts)
        settings["statusLine"]["padding"] = 2
        handler["timeout"] = 7
        self.settings.write_text(json.dumps(settings))
        self.hooks.write_text(json.dumps(hooks))
        self.command("antigravity-setup")
        status = json.loads(self.settings.read_text())["statusLine"]
        self.assertEqual(status["padding"], 2)
        self.assertEqual(shlex.split(status["command"])[2], sys.executable)
        updated = json.loads(self.hooks.read_text())["raincoat-antigravity"]["Stop"][0]
        self.assertEqual(updated["timeout"], 7)
        self.assertEqual(shlex.split(updated["command"])[2], sys.executable)

    def test_invalid_config_preserves_both_files(self):
        self.settings.parent.mkdir(parents=True)
        self.settings.write_text("{invalid config")
        self.assertNotEqual(self.command("antigravity-setup", check=False).returncode, 0)
        self.assertFalse(self.hooks.exists())
        self.assertEqual(self.settings.read_text(), "{invalid config")
