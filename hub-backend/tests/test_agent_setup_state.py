"""Installation facts stay distinct from dispatch readiness and probe history."""
from __future__ import annotations

import copy
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from app.services import agent_setup, local_base, managed_agents


class AgentSetupStateTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.bin = self.stub(agent_setup, "_bin_of", sys.executable)
        self.stub(agent_setup, "_package_files", [])
        self.pkg = self.stub(agent_setup, "_pkg_version", "")
        self.active = self.stub(managed_agents, "_read_active", "")
        self.managed = self.stub(managed_agents, "managed_binary", "")
        self.issue = self.stub(managed_agents, "runtime_issue", "")
        self.version = self.stub(agent_setup, "_cached_version_probe", "1.2.3")
        self.stub(agent_setup.agent_npm_runtime, "package_engine", "")
        self.stub(agent_setup, "node_env", {"why": ""})
        self.stub(agent_setup, "_npm_root", "")
        self.stub(agent_setup, "_auth_probe", ("authed", "Account ready"))
        self.executor = self.stub(local_base, "_opencode_bin", sys.executable)
        self.stack.enter_context(patch.object(agent_setup, "_short", side_effect=AssertionError("Real process")))
        self.stack.enter_context(patch.object(managed_agents, "install", side_effect=AssertionError("Install")))

    def stub(self, obj, name, value):
        return self.stack.enter_context(patch.object(obj, name, return_value=value))

    def detect(self, key="opencode", **kwargs):
        item = agent_setup.detect(key, probes=kwargs.pop("probes", {}), **kwargs)
        self.assertIn(item["state"], {"missing", "ready", "nollm", "unauthed"})
        return item

    def test_absent_runtime_has_no_presence_or_damage(self):
        self.bin.return_value = ""
        item = self.detect()
        self.assertFalse(item["installed"])
        self.assertFalse(item.get("present"))
        self.assertEqual(item.get("setupState"), "missing")
        self.assertEqual(item["warnNow"], "")
        self.version.assert_not_called()

    def test_current_codex_execution_failure_expires_on_account_or_adapter_change(self):
        from app.services import codex_account_acp, codex_account_home
        with tempfile.TemporaryDirectory() as root:
            home = Path(codex_account_home.connected_home(root, create=True))
            login_file = home / "auth.json"
            login_file.write_text("synthetic login")
            adapter = Path(root, "adapter")
            adapter.write_text("synthetic adapter")
            with (patch.object(agent_setup, "_runtime_issue", return_value=""),
                  patch.object(agent_setup, "_data_root", return_value=root),
                  patch.object(codex_account_acp, "adapter_bin", return_value=str(adapter)),
                  patch.object(agent_setup, "_short", return_value="1.2.3"),
                  patch.object(agent_setup, "_probe_ws", return_value=root),
                  patch.object(local_base, "_env_for", return_value={"CODEX_HOME": str(home)}),
                  patch.object(agent_setup, "_command_argv", return_value=[sys.executable]),
                  patch.object(agent_setup, "_stream", return_value=(2, '{"error":{"name":"AcpBridgeError","message":"Authentication required"}}')),
                  patch.object(agent_setup, "_PROBE_FILE", str(Path(root, "probe.json")))):
                for change in [lambda: login_file.write_text("replacement credential"),
                               lambda: adapter.write_text("replacement adapter"),
                               lambda: codex_account_home.activate(root, connected=True)]:
                    agent_setup._run_probe("fixture", "codex", {})
                    saved = agent_setup._load_probes()
                    item = self.detect("codex", probes=saved)
                    self.assertEqual(item["setupState"], "bad")
                    self.assertFalse(item["probe"]["historical"])
                    self.assertNotIn(root, str(saved))
                    change()
                    refreshed = self.detect("codex", probes=saved)
                    self.assertEqual(refreshed["setupState"], "ready")
                    self.assertTrue(refreshed["probe"]["historical"])

    def test_keychain_codex_failure_only_blocks_the_current_runtime_briefly(self):
        from app.services import codex_account_acp, codex_account_home
        with tempfile.TemporaryDirectory() as root:
            home = codex_account_home.connected_home(root, create=True)
            with (patch.object(agent_setup, "_runtime_issue", return_value=""),
                  patch.object(agent_setup, "_data_root", return_value=root),
                  patch.object(codex_account_acp, "adapter_bin", return_value=sys.executable),
                  patch.object(agent_setup.time, "time", return_value=1000) as now):
                revision = codex_account_home.probe_revision(home, sys.executable)
                self.assertTrue(revision.startswith("opaque-"))
                saved = {"codex": {"ok": False, "at": 1000, "runtimeRevision": revision}}
                for elapsed, expected_state in [(0, "bad"), (59, "bad"), (60, "ready"), (-1, "ready")]:
                    now.return_value = 1000 + elapsed
                    result = self.detect("codex", probes=saved)
                    self.assertEqual(result["setupState"], expected_state)
                    self.assertEqual(result["probe"]["historical"], expected_state == "ready")
                now.return_value = 1010
                self.assertEqual(self.detect("codex", probes={"codex": {**saved["codex"], "ok": True}})["setupState"], "ready")
                codex_account_home.activate(root, connected=True)
                self.assertTrue(self.detect("codex", probes=saved)["probe"]["historical"])
                self.assertNotEqual(revision, codex_account_home.probe_revision(
                    codex_account_home.account_home(root, create=True), sys.executable))

    def test_unknown_codex_auth_cannot_dispatch_through_an_old_hub(self):
        from app.services import ai_remote
        with patch.object(agent_setup, "_auth_probe", return_value=("", "")), \
                patch.object(agent_setup, "_runtime_issue", return_value=""):
            item = self.detect("codex")
        self.assertTrue(item["installed"])
        self.assertEqual(item["auth"], "unauthed")
        self.assertEqual(item["authStatus"], "unknown")
        self.assertEqual(item["setupState"], "unknown")
        self.assertFalse(ai_remote._agent_usable(item))

    def test_missing_managed_executable_preserves_record_and_reports_broken(self):
        self.bin.return_value = ""
        self.active.return_value = "1.18.18"
        item = self.detect()
        self.assertEqual(item["version"], "1.18.18")
        self.assertEqual(item["verFrom"], "managed-record")
        self.assertTrue(item["present"])
        self.assertFalse(item["installed"])
        self.assertEqual(item["setupState"], "broken")
        self.assertTrue(item["runtimeIssue"])
        self.assertEqual(item["why"], item["runtimeIssue"])
        self.version.assert_not_called()

    def test_missing_npm_executable_preserves_package_record(self):
        self.bin.return_value = ""
        self.pkg.return_value = "0.25.0"
        item = self.detect("qwen")
        self.assertEqual(item["version"], "0.25.0")
        self.assertEqual(item["verFrom"], "pkg")
        self.assertTrue(item["present"])
        self.assertFalse(item["installed"])
        self.assertEqual(item["setupState"], "broken")

    def test_managed_startup_failure_is_not_advertised_even_without_dependency_issue(self):
        for record in ("", "1.18.18"):
            with self.subTest(record=record):
                self.active.return_value = record
                self.version.return_value = ""
                item = self.detect()
                self.assertFalse(item["installed"])
                self.assertTrue(item["present"])
                self.assertEqual(item["setupState"], "broken")
                self.assertEqual(item["version"], record)
                self.assertTrue(item["runtimeIssue"])

    def test_metadata_warning_does_not_make_working_npm_cli_broken(self):
        with patch.object(agent_setup, "_runtime_issue", return_value=""):
            item = self.detect("codex")
        self.assertTrue(item["installed"])
        self.assertTrue(item["present"])
        self.assertEqual(item["setupState"], "ready")
        self.assertEqual(item["runtimeIssue"], "")
        self.assertTrue(item["warnNow"])
        self.assertEqual(item["verFrom"], "cli")

    def test_source_verified_adapters_require_the_reviewed_package_version(self):
        for key in ("kimi", "qwen", "dsh"):
            for version in ("", "99.0.0"):
                with self.subTest(key=key, version=version):
                    self.pkg.return_value = version
                    item = self.detect(key)
                    self.assertTrue(item["present"])
                    self.assertFalse(item["installed"])
                    self.assertEqual(item["setupState"], "broken")
                    self.assertIn(agent_setup._SPECS[key]["version"], item["runtimeIssue"])
                    self.assertIn("已验证版本", item["why"])

    def test_reviewed_metadata_cannot_make_an_unreviewed_selected_cli_ready(self):
        for key in ("kimi", "qwen", "dsh"):
            for reported in ("0.1.0", agent_setup._SPECS[key]["version"]):
                with self.subTest(key=key, reported=reported), \
                        patch.object(agent_setup, "_acp_runtime_issue", return_value=""):
                    self.pkg.return_value = agent_setup._SPECS[key]["version"]
                    self.version.return_value = reported
                    item = self.detect(key)
                    self.assertEqual(item["installed"], reported != "0.1.0")
                    if reported == "0.1.0":
                        self.assertEqual(item["setupState"], "broken")
                        self.assertIn("选中的执行程序版本为 0.1.0", item["runtimeIssue"])


    def test_incomplete_execution_dependency_is_broken_and_not_dispatchable(self):
        self.issue.return_value = "Required execution dependency is missing"
        for key in ("opencode",):
            with self.subTest(key=key):
                item = self.detect(key)
                self.assertFalse(item["installed"])
                self.assertTrue(item["present"])
                self.assertEqual(item["setupState"], "broken")
                self.assertEqual(item["runtimeIssue"], self.issue.return_value)




    def test_model_and_auth_requirements_keep_legacy_states(self):
        item = self.detect(has_model=False)
        self.assertTrue(item["installed"])
        self.assertEqual(item["setupState"], "nollm")
        self.stub(agent_setup, "_auth_probe", ("unauthed", "Please sign in"))
        # The native executable has its own version probe; the ACP entry is a
        # separate installation component and cannot stand in for that file.
        with (patch.object(agent_setup, "_version_of", return_value=("2.1.316", "cli", "")),
              patch.object(agent_setup, "_runtime_issue", return_value="")):
            item = self.detect("codex")
        self.assertTrue(item["installed"])
        self.assertEqual(item["setupState"], "unauthed")

    def test_explicit_account_acp_probe_survives_refresh_and_expires_on_time_or_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            cli = Path(root, "agent")
            cli.write_text("first")
            self.bin.return_value = str(cli)
            with (patch.object(agent_setup, "_probe_ws", return_value=root),
                  patch.object(local_base, "_env_for", return_value={}),
                  patch.object(agent_setup, "_command_argv", return_value=[sys.executable]),
                  patch.object(agent_setup, "_stream", return_value=(2, "fixture connection failure")),
                  patch.object(agent_setup, "_PROBE_FILE", str(Path(root, "probe.json"))),
                  patch.object(agent_setup.time, "time", return_value=1000) as now):
                agent_setup._run_probe("fixture", "cursor", {})
                saved = agent_setup._load_probes()
                for elapsed, expected in ((5, "bad"), (61, "ready")):
                    now.return_value = 1000 + elapsed
                    current = self.detect("cursor", probes=saved)
                    self.assertEqual(current["setupState"], expected)
                    self.assertEqual(current["probe"]["historical"], expected == "ready")
                now.return_value = 1010
                cli.write_text("second installation")
                self.assertTrue(self.detect("cursor", probes=saved)["probe"]["historical"])

    def test_require_login_only_when_no_managed_or_custom_route_is_declared(self):
        self.stub(agent_setup, "_auth_probe", ("unauthed", "请登录厂商账号"))
        for key in ("cursor", "devin", "traecli"):
            with self.subTest(key=key):
                self.assertEqual(self.detect(key)["state"], "unauthed")
        for key in ("claude-acp", "qoder", "copilot"):
            with self.subTest(key=key):
                self.assertNotEqual(self.detect(key)["authStatus"], "unauthed")

    def test_antigravity_only_runs_noninteractive_status_in_versions_that_supply_it(self):
        auth = self.stub(agent_setup, "_auth_probe", ("unauthed", "请登录厂商账号"))
        for version, calls in (("1.5.27", 0), ("unknown", 0), ("1.5.29", 1)):
            with self.subTest(version=version), patch.object(agent_setup.acp_native_packages, "current",
                                                            return_value=(sys.executable, version)):
                auth.reset_mock()
                row = self.detect("antigravity")
                self.assertEqual(auth.call_count, calls)
                self.assertEqual(row["authStatus"] == "unauthed", bool(calls))

    def test_unresolved_login_evidence_survives_expiry_restart_and_inconclusive_retest(self):
        import uuid
        with tempfile.TemporaryDirectory() as root, patch.object(agent_setup, "_PROBE_FILE", str(Path(root, "probes.json"))):
            cli = Path(root, "qoder-cli")
            cli.write_text("first")
            self.bin.return_value = str(cli)
            rev = agent_setup._account_acp_probe_revision("qoder", str(cli))
            rec = {"ok": False, "at": 1000, "runtimeRevision": rev, "detail": "qoder 需要厂商账号授权。",
                   "probeGeneration": agent_setup._ACP_PROBE_GENERATION.hex}
            def detect():
                return self.detect("qoder", probes=agent_setup._load_probes())
            with patch.object(agent_setup.time, "time", return_value=1005) as now:
                agent_setup._save_probe("qoder", rec)
                self.assertEqual(detect()["authStatus"], "unauthed")
                with patch.object(agent_setup, "_ACP_PROBE_GENERATION", uuid.uuid4()):
                    self.assertTrue(detect()["probe"]["requiresAccountVerification"])
                now.return_value = 1061
                stale = detect()
                self.assertEqual(stale["setupState"], "ready")  # Agent management offers an explicit retest.
                self.assertEqual(stale["authStatus"], "unknown")
                self.assertTrue(stale["probe"]["historical"])
                self.assertTrue(stale["probe"]["requiresAccountVerification"])
                agent_setup._save_probe("qoder", {**rec, "at": 1061, "detail": "timeout"})
                self.assertTrue(detect()["probe"]["requiresAccountVerification"])
                agent_setup._save_probe("qoder", {**rec, "at": 1061, "ok": True, "detail": "completed"})
                self.assertNotIn("requiresAccountVerification", detect()["probe"])
                now.return_value = 1122
                self.assertTrue(detect()["probe"]["historical"], "success must use the original freshness window")
                agent_setup._save_probe("qoder", rec)
                cli.write_text("replacement")
                self.assertNotIn("requiresAccountVerification", detect()["probe"])

    def test_failed_write_does_not_discard_other_account_probe_evidence(self):
        with tempfile.TemporaryDirectory() as root, patch.object(agent_setup, "_PROBE_FILE", str(Path(root, "probe.json"))):
            record = {"ok": False, "runtimeRevision": "opaque-test", "detail": "qoder 需要厂商账号授权。"}
            agent_setup._save_probe("qoder", record)
            with patch.object(agent_setup.os, "replace", side_effect=OSError("simulated failed replacement")):
                agent_setup._save_probe("cursor", {"ok": True})
            saved = agent_setup._load_probes()
            self.assertEqual(saved["qoder"]["rejectedAccountRevision"], "opaque-test")
            self.assertNotIn("cursor", saved)

    def test_only_a_current_login_failure_blocks_cli_configured_models(self):
        self.stub(agent_setup, "_account_acp_probe_revision", "opaque-test")
        with patch.object(agent_setup.time, "time", return_value=1000):
            for key in ("claude-acp", "dim", "droid", "grok", "qoder", "muse"):
                detail = (f"它自己报的是：{key} 需要厂商账号授权。请先登录。" if key != "muse" else
                          "它自己报的是：log in to Muse before opening a session")
                record = {"ok": False, "at": 990, "detail": detail, "runtimeRevision": "opaque-test"}
                with self.subTest(key=key):
                    row = self.detect(key, probes={key: record})
                    self.assertEqual(row["authStatus"], "unauthed")
                    self.assertEqual(row["probe"]["failureKind"], "account_auth_required")
                    row = self.detect(key, probes={key: {**record, "at": 900}})
                    self.assertNotEqual(row["authStatus"], "unauthed")
                    row = self.detect(key, probes={key: {**record, "detail": "connection refused"}})
                    self.assertNotEqual(row["authStatus"], "unauthed")

    def test_native_status_probes_distinguish_a_logged_out_account_from_a_broken_or_older_cli(self):
        from app.services import cli_account_auth
        for key, argv, exit_code in (("cursor", ["status"], 0), ("devin", ["auth", "status"], 0),
                                     ("traecli", ["login", "status"], 1), ("antigravity", ["login", "--status"], 1)):
            with self.subTest(key=key):
                def status(executable, args):
                    self.assertEqual((executable, args), ("fixture-cli", argv))
                    return exit_code, "Not logged in."
                self.assertEqual(cli_account_auth.probe(key, "fixture-cli", runner=status)[0], "unauthed")
                self.assertEqual(cli_account_auth.probe(key, "fixture-cli", runner=lambda *_: (1, "Unknown option"))[0], "")
                self.assertEqual(cli_account_auth.probe(key, "fixture-cli", runner=lambda *_: None)[0], "unknown")

    def test_antigravity_reports_missing_login_as_a_prefixed_error_on_windows(self):
        from app.services import cli_account_auth
        for line, expected in (("Error: not signed in; run 'cli_windows_x64.exe login' to sign in", "unauthed"),
                               ("Error: status check timed out", "unknown")):
            with self.subTest(line=line):
                result = cli_account_auth.probe("antigravity", "fixture-cli", runner=lambda *_: (1, line))
                self.assertEqual(result[0], expected)

    def test_native_status_reads_share_a_short_cache_scoped_to_the_profile(self):
        from app.services import cli_account_auth
        with (patch.object(cli_account_auth, "_run", return_value=(0, "Not logged in.")) as run,
              patch.object(cli_account_auth.time, "monotonic", return_value=1000) as clock):
            options = {"env": {"HOME": "isolated-a"}}
            for _ in range(2):
                self.assertEqual(cli_account_auth.probe("devin", sys.executable, **options)[0], "unauthed")
            self.assertEqual(run.call_count, 1)
            cli_account_auth.probe("devin", sys.executable, env={"HOME": "isolated-b"})
            clock.return_value += 6
            cli_account_auth.probe("devin", sys.executable, env={"HOME": "isolated-b"})
            self.assertEqual(run.call_count, 3)

    def test_saved_probe_is_historical_and_never_changes_installation_facts(self):
        for ok in (True, False):
            for missing in (True, False):
                with self.subTest(ok=ok, missing=missing):
                    self.bin.return_value = "" if missing else sys.executable
                    saved = {"opencode": {"ok": ok, "detail": "Old probe", "at": 123}}
                    original = copy.deepcopy(saved)
                    item = self.detect(probes=saved)
                    self.assertEqual(item.get("setupState"), "missing" if missing else "ready")
                    self.assertTrue(item["probe"].get("historical"))
                    self.assertEqual(item["probe"]["ok"], ok)
                    self.assertEqual(saved, original)
                    self.assertIsNot(item["probe"], saved["opencode"])


if __name__ == "__main__":
    unittest.main()
