"""Deployment deadlines stop owned workers before a later rollback can run."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from app.services import runner_deploy


class DeploymentProcessTests(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory(prefix="soduwork-deploy-process-"))
        self.root = Path(self.directory)
        self.enterContext(patch.object(runner_deploy, "_data_root", return_value=self.directory))

    def run_command(self, source, timeout=3):
        return runner_deploy._run([sys.executable, "-c", source], self.directory,
                                 dict(os.environ), timeout, "isolated-deploy", "build")

    def worker_command(self, *, leader_exits=False, background=False):
        ready = self.root / "ready"
        release = self.root / "release"
        finished = self.root / "finished"
        worker = (
            "import pathlib,time\n"
            f"ready=pathlib.Path({str(ready)!r}); release=pathlib.Path({str(release)!r})\n"
            f"finished=pathlib.Path({str(finished)!r})\n"
            "ready.write_text('ready')\n"
            "deadline=time.monotonic()+8\n"
            "while not release.exists() and time.monotonic()<deadline: time.sleep(.01)\n"
            "if release.exists(): finished.write_text('deployment continued')\n"
        )
        source = (
            "import pathlib,subprocess,sys,time\n"
            f"child=subprocess.Popen([sys.executable,'-c',{worker!r}],"
            + ("stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL" if background else "") + ")\n"
            f"ready=pathlib.Path({str(ready)!r})\n"
            "deadline=time.monotonic()+5\n"
            "while not ready.exists() and time.monotonic()<deadline: time.sleep(.01)\n"
            "print('worker ready',flush=True)\n"
            + ("" if leader_exits else "child.wait()\n")
        )
        return source, ready, release, finished

    def await_file(self, path, timeout=2):
        deadline = time.monotonic() + timeout
        while not path.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        return path.exists()

    @unittest.skipIf(os.name == "nt", "POSIX private process groups")
    def test_timeout_stops_workers_with_running_or_exited_leaders(self):
        sentinel = subprocess.Popen([sys.executable, "-c", "import time;time.sleep(20)"],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for leader_exits in (False, True):
                with self.subTest(leader_exits=leader_exits):
                    source, ready, release, finished = self.worker_command(leader_exits=leader_exits)
                    try:
                        code, tail = self.run_command(source, timeout=1)
                        self.assertEqual(code, 124)
                        self.assertIn("worker ready", tail)
                        self.assertTrue(ready.exists(), "the descendant must start before the deadline")
                        release.touch()
                        self.assertFalse(self.await_file(finished, 1), "the timed-out worker still changed deployment files")
                        self.assertIsNone(sentinel.poll(), "an unrelated process must remain alive")
                    finally:
                        release.touch()
                        for path in (ready, release, finished):
                            path.unlink(missing_ok=True)
        finally:
            sentinel.terminate()
            sentinel.wait(timeout=3)

    @unittest.skipIf(os.name == "nt", "POSIX private process groups")
    def test_successful_command_keeps_its_background_service(self):
        source, ready, release, finished = self.worker_command(leader_exits=True, background=True)
        try:
            code, tail = self.run_command(source)
            self.assertEqual(code, 0)
            self.assertEqual(tail, "worker ready\n")
            self.assertTrue(ready.exists())
            release.touch()
            self.assertTrue(self.await_file(finished), "a successful deployment may start a background service")
        finally:
            release.touch()

    def test_exit_status_text_and_redaction_are_preserved(self):
        with patch.dict(runner_deploy._REDACT, {"isolated-deploy": ["synthetic-private-value"]}):
            for code in (0, 7):
                with self.subTest(code=code):
                    result = self.run_command("import sys; print('部署 synthetic-private-value'); sys.exit(" + str(code) + ")")
                    self.assertEqual(result, (code, "部署 ***\n"))
        self.assertNotIn("synthetic-private-value", (self.root / "isolated-deploy.log").read_text())


if __name__ == "__main__":
    unittest.main()
