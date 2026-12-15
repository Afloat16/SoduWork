"""Exercise the normal ACP launcher and the remote worker cancellation contract offline."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from app.services import acp_agents, acp_bridge, local_base, local_stream, museapp_acp
from tests.muse_receptionist import receptionist


class MuseFixture(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.work = work.name
        self.worker = self.enterContext(receptionist())

    def spawn(self, outer=False, session=""):
        env = os.environ.copy()
        turn = museapp_acp.prepare_turn(env, self.work)
        exe = acp_agents.find_bin("museapp")
        self.assertEqual(exe, sys.executable)
        argv = (acp_agents.command_argv("museapp", exe, acp_agents.run_args(session, "work"), self.work)
                if outer else acp_agents.executable_command("museapp", exe))
        proc = subprocess.Popen(argv, cwd=self.work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, encoding="utf-8")
        def close():
            if proc.poll() is None:
                proc.kill()
            proc.communicate(timeout=10)
        self.addCleanup(close)
        return proc, turn

    def send(self, proc, method, params, rid=None):
        frame = {"jsonrpc": "2.0", "method": method, "params": params}
        if rid is not None:
            frame["id"] = rid
        proc.stdin.write(json.dumps(frame) + "\n")
        proc.stdin.flush()

    def start_running(self):
        self.worker.hold = True
        proc, turn = self.spawn()
        self.send(proc, "initialize", {"protocolVersion": 1}, 1)
        self.assertIn("result", json.loads(proc.stdout.readline()))
        self.send(proc, "session/new", {"cwd": self.work, "mcpServers": []}, 2)
        sid = json.loads(proc.stdout.readline())["result"]["sessionId"]
        self.send(proc, "session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "fixture"}]}, 3)
        self.assertTrue(self.worker.started.wait(10))
        return proc, turn, sid

    def test_outer_bridge_preserves_unicode_results_and_native_continuation(self):
        sid = ""
        for prompt in ["first 你好", "follow up"]:
            proc, _ = self.spawn(outer=True, session=sid)
            output, error = proc.communicate(prompt, timeout=15)
            self.assertEqual(proc.returncode, 0, error + output)
            frames = [json.loads(line) for line in output.splitlines()]
            sid = next(f["sessionID"] for f in frames if f["type"] == "session")
            self.assertTrue(any("Inspecting" in str(f) for f in frames))
            self.assertTrue(any("Lookup" in str(f) for f in frames))
            self.assertIn("Hello", output)
            self.assertIn("world", output)
        self.assertEqual(self.worker.posts, [{"prompt": "first 你好", "protocol_version": 1},
            {"prompt": "follow up", "session_id": "muse:job-1", "protocol_version": 1}])
        self.assertEqual(self.worker.passed_auth, ["Bearer fixture-only"] * 2)

    def test_cancel_notification_confirms_remote_stop(self):
        proc, _, sid = self.start_running()
        self.send(proc, "session/cancel", {"sessionId": sid})
        while True:
            frame = json.loads(proc.stdout.readline())
            if frame.get("id") == 3:
                break
        self.assertEqual(frame["result"]["stopReason"], "cancelled")
        self.assertEqual(self.worker.cancel_calls, ["/v1/tasks/job-1/cancel"])

    def test_explicit_submission_refusal_releases_turn_but_an_uncertain_receipt_blocks_replay(self):
        sid = ""
        for status in (400, 401, 403):
            self.worker.refusal = status
            proc, _ = self.spawn(outer=True, session=sid)
            output, error = proc.communicate("refused turn", timeout=15)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn(f"HTTP {status}", output + error)
            sid = next(frame["sessionID"] for frame in map(json.loads, output.splitlines()) if frame["type"] == "session")
        self.worker.refusal = None
        proc, _ = self.spawn(outer=True, session=sid)
        proc.communicate("accepted once", timeout=15)
        self.assertEqual(proc.returncode, 0)

        self.worker.refusal = 503
        proc, _ = self.spawn(outer=True, session=sid)
        output, error = proc.communicate("uncertain receipt", timeout=15)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("HTTP 503", output + error)
        self.worker.refusal = None
        proc, _ = self.spawn(outer=True, session=sid)
        output, error = proc.communicate("prevent duplicate", timeout=15)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("unresolved", output + error)
        self.assertEqual([row["prompt"] for row in self.worker.posts], ["accepted once"])

    def test_runner_stop_refuses_unconfirmed_worker_and_can_retry(self):
        proc, turn, _ = self.start_running()
        ref = os.path.basename(self.work)
        run = {"cli": "museapp", "state": "running", "museappTurn": turn, "pid": proc.pid, "proc": proc}
        with patch.dict(local_stream._RUNS, {ref: run}), patch.object(
                local_stream, "_STORE", os.path.dirname(self.work)), patch.object(
                local_stream, "_kill_pid_tree", return_value=True) as kill:
            self.worker.confirm = False
            self.assertFalse(local_stream.stop_sync({}, ref)["ok"])
            self.assertFalse(local_stream._kill_tree(ref, expected_pid=proc.pid, skip_host_cleanup=True))
            kill.assert_not_called()
            self.worker.confirm = True
            before = list(self.worker.cancel_calls)
            with patch.dict(os.environ, {"SODUWORK_MUSEAPP_TOKEN": "changed-fixture-account"}):
                denied = local_stream.stop_sync({}, ref)
                self.assertFalse(denied["ok"])
                self.assertIn("account changed", denied["error"])
            self.assertEqual(self.worker.cancel_calls, before)
            self.assertTrue(local_stream.stop_sync({}, ref)["stopped"])
            kill.assert_called_once_with(proc.pid, proc)
        self.assertGreaterEqual(len(self.worker.cancel_calls), 2)
        self.assertEqual(set(self.worker.cancel_calls), {"/v1/tasks/job-1/cancel"})

    def test_discovery_and_frozen_entry_require_operator_configuration(self):
        for value in ["", "http://example.org", "https://u:p@example.org"]:
            with self.subTest(value=value), patch.dict(os.environ, {"SODUWORK_MUSEAPP_ENDPOINT": value}):
                self.assertIsNone(acp_agents.find_bin("museapp"))
        with patch.object(sys, "frozen", True, create=True):
            self.assertEqual(acp_agents.executable_command("museapp", sys.executable),
                             [sys.executable, "--museapp-acp"])
        with self.assertRaisesRegex(RuntimeError, "read-only"):
            acp_agents.command_argv("museapp", sys.executable, acp_agents.run_args("", "plan"), self.work)

    def test_runtime_configuration_cannot_move_or_export_account_credentials(self):
        cfg = {"runtimeSecrets": {"SODUWORK_MUSEAPP_ENDPOINT": "FAKE_ENDPOINT",
                                  "NON_SECRET_NAME": "SODUWORK_MUSEAPP_TOKEN"}}
        with patch.dict(os.environ, {"FAKE_ENDPOINT": "https://example.org"}), patch.object(
                museapp_acp, "_HOST_ACCOUNT", None):
            terminal = acp_bridge._terminal_env([])
            self.assertFalse(any(key.startswith("SODUWORK_MUSEAPP_") for key in terminal))
            museapp_acp.capture_host_account()
            subprocess.run([sys.executable, "-c",
                            "import os; assert not any(k.startswith('SODUWORK_MUSEAPP_') for k in os.environ)"],
                           check=True)
            muse = local_base._env_for({"acp_key": "museapp"}, cfg)
            other = local_base._env_for({"acp_key": "another"}, cfg)
        self.assertEqual(muse["SODUWORK_MUSEAPP_ENDPOINT"], os.environ["SODUWORK_MUSEAPP_ENDPOINT"])
        self.assertNotIn("SODUWORK_MUSEAPP_TOKEN", other)
        self.assertNotIn("NON_SECRET_NAME", muse)
        self.assertNotIn("NON_SECRET_NAME", other)


if __name__ == "__main__":
    unittest.main()
