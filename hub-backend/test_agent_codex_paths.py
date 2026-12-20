"""Staged Windows path repairs are local to a failed native launch."""
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from app.services import agent_codex_paths as paths, agent_setup as setup
from app.services import agent_setup_runtime as runtime


class CodexPathTests(unittest.TestCase):
    def test_only_process_creation_reports_the_error_to_the_current_probe(self):
        launch = OSError()
        launch.winerror = 206
        observer = Mock()
        with (patch.object(runtime, "_bundled_pi_node", return_value=""),
              patch.object(runtime.subprocess, "Popen", side_effect=launch)):
            self.assertEqual(runtime._short("cli", ["--version"]), "")
            observer.assert_not_called()
            self.assertEqual(runtime._short("cli", ["--version"], on_launch_error=observer), "")
            observer.assert_called_once_with("cli", launch)
        proc = Mock()
        proc.communicate.side_effect = launch
        with (patch.object(runtime.subprocess, "Popen", return_value=proc),
              patch.object(runtime, "_kill_probe_tree")):
            self.assertEqual(runtime._short("cli", [], on_launch_error=observer), "")
        observer.assert_called_once()

    def setUp(self):
        self.enterContext(patch.object(runtime, "_WIN", True))
        self.owner = self.enterContext(patch.object(paths.agent_environments, "installing_key", return_value="codex"))
        self.target = self.enterContext(patch.object(paths.npm, "runtime_target", return_value=("win32", "x64")))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(paths.npm, "private_root", return_value=str(self.root)))
        self.original = self.root / "@openai/codex/node_modules" / paths._NATIVE / paths._BINARY
        self.install = Mock(return_value=(0, ""))
        self.deadline = time.monotonic() + 60

    def test_permission_error_or_empty_probe_never_starts_offline_repair(self):
        def denied(executable, args, *, on_launch_error):
            error = PermissionError()
            error.winerror = 5
            on_launch_error(executable, error)
            return ""

        for failure in (denied, lambda *args, **kwargs: ""):
            publish = Mock()
            jid = setup._new_job("codex", "install")
            with (patch.object(setup, "_WIN", True),
                  patch.object(setup, "node_env", return_value={"ok": True, "nodePath": "node", "npmPath": "npm"}),
                  patch.object(paths.npm, "environment", return_value={}),
                  patch.object(paths.npm, "activate_environment"),
                  patch.object(setup, "_bin_of", return_value=str(self.original)),
                  patch.object(setup, "_pkg_version", return_value="1.2.3"),
                  patch.object(setup, "_runtime_issue", return_value=""),
                  patch.object(setup, "_short", side_effect=failure),
                  patch.object(setup, "_stream", return_value=(0, "")) as stream,
                  patch.object(paths, "recover") as recover):
                setup._run_npm(jid, "codex", "install", publish=publish)
            self.assertEqual(stream.call_count, 2)
            self.assertFalse(setup.job(jid)["ok"])
            recover.assert_not_called()
            publish.assert_not_called()

    def test_unsupported_host_stale_selection_and_missing_proof_cannot_install(self):
        for owner, target in (("codex-harness", ("win32", "x64")), ("codex", ("win32", "arm64")),
                              ("codex", ("linux", "x64")), ("codex", ("win32", "x64"))):
            self.owner.return_value = owner
            self.target.return_value = target
            with self.assertRaises(ValueError):
                paths.recover("codex", self.original, self.deadline, self.install)
        self.install.assert_not_called()

    def test_only_personal_recovery_explicitly_installs_the_main_package(self):
        for key in ("codex", "codex-harness"):
            self.owner.return_value = key
            version = "1.2.3" if key == "codex" else "2.0.0"
            with (patch.object(paths, "_layout", return_value=("1.2.3", "2.0.0")),
                  patch.object(setup, "_runtime_issue", return_value=""),
                  patch.object(setup, "_selected_cli_version", return_value=version)):
                self.assertEqual(paths.recover(key, self.original, self.deadline, self.install), version)
            args, timeout = self.install.call_args.args
            self.assertLessEqual(timeout, 60)
            self.assertIn("--offline", args)
            self.assertIn("--ignore-scripts", args)
            self.assertEqual("@openai/codex@1.2.3" in args, key == "codex")
            self.assertEqual(args[-2:], [paths.PACKAGE + "@2.0.0",
                                        "@openai/codex-win32-x64@npm:@openai/codex@1.2.3-win32-x64"])
            self.install.assert_called_once()
            self.install.reset_mock()

    def test_expiry_cache_miss_and_version_drift_stop_without_retry(self):
        with patch.object(paths, "_layout", return_value=("1.2.3", "2.0.0")) as layout:
            with self.assertRaises(RuntimeError):
                paths.recover("codex", self.original, 0, self.install)
            self.install.assert_not_called()
            self.install.return_value = (1, "ENOTCACHED")
            with self.assertRaises(RuntimeError):
                paths.recover("codex", self.original, self.deadline, self.install)
            self.install.assert_called_once()
            self.install.reset_mock()
            self.install.return_value = (0, "")
            layout.side_effect = [("1.2.3", "2.0.0"), ("1.2.4", "2.0.0")]
            with self.assertRaises(RuntimeError):
                paths.recover("codex", self.original, self.deadline, self.install)
            self.install.assert_called_once()
