"""Probe subprocess timeouts stay bounded when descendants inherit output handles."""
import ctypes
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from app.services import code_creds


SHIM = """
import json, os, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, '-B', '-c', 'import time; time.sleep(30)'], stdin=subprocess.DEVNULL)
Path(sys.argv[1]).write_text(json.dumps({'shim': os.getpid(), 'grandchild': child.pid}), encoding='utf-8')
time.sleep(30)
"""


def timeout_worker(marker, result_path):
    started = time.monotonic()
    try:
        code_creds._run_probe_git([sys.executable, "-B", "-c", SHIM, marker],
                                  env=dict(os.environ), timeout=0.3)
        outcome = "unexpected-success"
    except subprocess.TimeoutExpired:
        outcome = "timeout"
    Path(result_path).write_text(json.dumps({"outcome": outcome,
                                           "elapsed": time.monotonic() - started}), encoding="utf-8")


def fixture_process(pid, terminate=False):
    """Inspect/clean only a PID emitted by this test's synthetic process marker."""
    if os.name == "nt":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        kernel.OpenProcess.restype = ctypes.c_void_p
        kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        kernel.WaitForSingleObject.restype = ctypes.c_ulong
        kernel.TerminateProcess.argtypes = [ctypes.c_void_p, ctypes.c_uint]
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = kernel.OpenProcess(0x00100000 | (0x0001 if terminate else 0), False, pid)
        if not handle:
            if ctypes.get_last_error() == 87:  # No such process.
                return False
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            alive = kernel.WaitForSingleObject(handle, 0) == 258
            if terminate and alive:
                kernel.TerminateProcess(handle, 99)
                kernel.WaitForSingleObject(handle, 2000)
                alive = kernel.WaitForSingleObject(handle, 0) == 258
            return alive
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # An orphaned Linux zombie has terminated, even if init has not reaped it yet.
    status_path = Path(f"/proc/{pid}/stat")
    if status_path.exists() and status_path.read_text().rsplit(")", 1)[1].strip().startswith("Z"):
        return False
    if terminate:
        os.kill(pid, signal.SIGKILL)
    return True


class ProbeProcessTests(unittest.TestCase):
    def test_output_files_decode_utf8_and_preserve_nonzero_returncode(self):
        script = "import sys; sys.stdout.buffer.write(bytes.fromhex('e4b8ade69687')); sys.stderr.buffer.write(b'error\\xff'); sys.exit(7)"
        result = code_creds._run_probe_git([sys.executable, "-B", "-c", script],
                                          env=dict(os.environ), timeout=5)
        self.assertEqual(result.returncode, 7)
        self.assertEqual(result.stdout, "中文")
        self.assertEqual(result.stderr, "error\ufffd")

    def test_launch_uses_separate_regular_files_and_own_group_without_communicate(self):
        for windows in (False, True):
            with self.subTest(windows=windows):
                proc = Mock(pid=12345, returncode=0)
                proc.wait.return_value = 0
                observed = {}

                def launch(command, **kwargs):
                    observed.update(kwargs)
                    self.assertIsNot(kwargs["stdout"], kwargs["stderr"])
                    self.assertTrue(stat.S_ISREG(os.fstat(kwargs["stdout"].fileno()).st_mode))
                    self.assertTrue(stat.S_ISREG(os.fstat(kwargs["stderr"].fileno()).st_mode))
                    kwargs["stdout"].write(b"out")
                    kwargs["stderr"].write(b"err")
                    return proc

                with patch.object(code_creds, "_WIN", windows), \
                        patch.object(subprocess, "CREATE_NEW_PROCESS_GROUP", 512, create=True), \
                        patch.object(subprocess, "CREATE_NO_WINDOW", 134217728, create=True), \
                        patch.object(code_creds.subprocess, "Popen", side_effect=launch):
                    result = code_creds._run_probe_git(["fixture-command"], env={"FIXTURE": "1"}, timeout=0.3)
                self.assertEqual((result.stdout, result.stderr), ("out", "err"))
                self.assertEqual(observed["stdin"], subprocess.DEVNULL)
                self.assertEqual(observed["env"], {"FIXTURE": "1"})
                if windows:
                    self.assertEqual(observed["creationflags"] & (512 | 134217728), 512 | 134217728)
                else:
                    self.assertTrue(observed["start_new_session"])
                proc.wait.assert_called_once_with(timeout=0.3)
                proc.communicate.assert_not_called()
                self.assertTrue(observed["stdout"].closed)
                self.assertTrue(observed["stderr"].closed)

    def test_startup_error_propagates_without_cleanup_of_an_uncreated_process(self):
        with patch.object(code_creds.subprocess, "Popen", side_effect=FileNotFoundError("fixture executable")), \
                patch.object(code_creds, "_kill_probe_tree") as cleanup, \
                self.assertRaises(FileNotFoundError):
            code_creds._run_probe_git(["missing-fixture-command"], env={}, timeout=0.3)
        cleanup.assert_not_called()

    def test_wait_errors_cleanup_the_owned_process_before_reraising(self):
        for error in (subprocess.TimeoutExpired(["fixture"], 0.3), RuntimeError("fixture wait error")):
            with self.subTest(error=type(error).__name__):
                proc = Mock(pid=12345)
                proc.wait.side_effect = error
                with patch.object(code_creds.subprocess, "Popen", return_value=proc), \
                        patch.object(code_creds, "_kill_probe_tree") as cleanup, \
                        self.assertRaises(type(error)) as raised:
                    code_creds._run_probe_git(["fixture"], env={}, timeout=0.3)
                self.assertIs(raised.exception, error)
                cleanup.assert_called_once_with(proc)
                proc.communicate.assert_not_called()

    def test_windows_tree_cleanup_is_bounded_and_falls_back_when_taskkill_fails(self):
        outcomes = (0, 1, subprocess.TimeoutExpired(["taskkill"], 5), OSError("fixture taskkill unavailable"))
        for outcome in outcomes:
            for wait_times_out in (False, True):
                with self.subTest(taskkill=repr(outcome), wait_times_out=wait_times_out):
                    events = []
                    proc = Mock(pid=12345)
                    proc.poll.return_value = None
                    proc.kill.side_effect = lambda: events.append("kill")

                    def wait(**kwargs):
                        events.append("wait")
                        if wait_times_out:
                            raise subprocess.TimeoutExpired(["fixture"], 2)
                        return -9

                    proc.wait.side_effect = wait

                    def taskkill(command, **kwargs):
                        events.append("taskkill")
                        self.assertEqual(command, ["taskkill", "/PID", "12345", "/T", "/F"])
                        for stream in ("stdin", "stdout", "stderr"):
                            self.assertEqual(kwargs[stream], subprocess.DEVNULL)
                        self.assertLessEqual(kwargs["timeout"], 5)
                        self.assertFalse(kwargs["check"])
                        if isinstance(outcome, BaseException):
                            raise outcome
                        return subprocess.CompletedProcess(command, outcome)

                    with patch.object(code_creds, "_WIN", True), \
                            patch.object(code_creds.subprocess, "run", side_effect=taskkill):
                        code_creds._kill_probe_tree(proc)
                    self.assertEqual(events, ["taskkill", "kill", "wait"])
                    proc.wait.assert_called_once_with(timeout=2)
                    proc.communicate.assert_not_called()

    def test_windows_cleanup_does_not_kill_an_already_terminated_parent_again(self):
        proc = Mock(pid=12345)
        proc.poll.return_value = 0
        with patch.object(code_creds, "_WIN", True), patch.object(code_creds.subprocess, "run"):
            code_creds._kill_probe_tree(proc)
        proc.kill.assert_not_called()

    def test_posix_cleanup_targets_its_own_session_before_fallback(self):
        events = []
        proc = Mock(pid=12345)
        proc.poll.return_value = None
        proc.kill.side_effect = lambda: events.append("kill")
        with patch.object(code_creds, "_WIN", False), \
                patch.object(code_creds.os, "killpg", side_effect=lambda *args: events.append(("killpg", *args)), create=True), \
                patch.object(code_creds.signal, "SIGKILL", 9, create=True):
            code_creds._kill_probe_tree(proc)
        self.assertEqual(events, [("killpg", 12345, 9), "kill"])
        proc.wait.assert_called_once_with(timeout=2)

    def test_real_inherited_output_descendant_is_terminated_with_bounded_timeout(self):
        with tempfile.TemporaryDirectory(prefix="probe-process-", dir=Path(__file__).resolve().parent) as directory:
            root = Path(directory)
            marker, result_file = root / "created.json", root / "result.json"
            proc, created = None, {}
            started = time.monotonic()
            try:
                with (root / "supervisor.stdout").open("wb") as out, (root / "supervisor.stderr").open("wb") as err:
                    proc = subprocess.Popen([sys.executable, "-B", __file__, "--probe-worker", str(marker), str(result_file)],
                                            stdin=subprocess.DEVNULL, stdout=out, stderr=err)
                    proc.wait(timeout=10)
                elapsed = time.monotonic() - started
                self.assertEqual(proc.returncode, 0, (root / "supervisor.stderr").read_text(errors="replace"))
                created = json.loads(marker.read_text(encoding="utf-8"))
                result = json.loads(result_file.read_text(encoding="utf-8"))
                self.assertEqual(result["outcome"], "timeout")
                self.assertLess(result["elapsed"], 8.5)
                self.assertLess(elapsed, 10)
                self.assertFalse(fixture_process(created["grandchild"]), "Probe descendant survived the timeout cleanup")
                self.assertFalse(fixture_process(created["shim"]))
                print("probe_process_evidence=" + json.dumps({"timeout": 0.3, "elapsed": result["elapsed"],
                                                            "descendant_terminated": True, "network_used": False}))
            finally:
                if marker.exists() and not created:
                    created = json.loads(marker.read_text(encoding="utf-8"))
                for pid in created.values():
                    fixture_process(pid, terminate=True)
                if proc is not None and proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--probe-worker":
        timeout_worker(sys.argv[2], sys.argv[3])
    else:
        unittest.main()
