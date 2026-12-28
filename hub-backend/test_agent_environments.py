"""Per-provider package ownership, version selection and rollback on a single Runner."""
import json
import os
import tempfile
import threading
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from app.agent_catalog import AGENTS
from app.services import acp_agents, agent_environments as environments, agent_npm_runtime, agent_setup


class AgentEnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, SODUWORK_DATA_ROOT=str(self.root)))

    def test_account_repair_can_replace_a_damaged_receipt_and_roll_back_exact_bytes(self):
        key = "codex"
        receipt = environments.agent_root(key) / "npm" / "active.json"
        receipt.parent.mkdir(parents=True)
        for previous in (b'{"directory":', b"\xff", b"null", b""):
            with self.subTest(previous=previous):
                receipt.write_bytes(previous)
                self.assertFalse(environments.owns_npm(key))
                with self.assertRaisesRegex(RuntimeError, "unusable"), environments.staging_npm(key) as publish:
                    stage = environments.prefix(key)

                    def reject(expected=stage):
                        self.assertEqual(environments.prefix(key), expected)
                        raise RuntimeError("unusable")

                    publish(verify=reject)
                self.assertEqual(receipt.read_bytes(), previous)
                self.assertFalse(stage.exists())
                with environments.staging_npm(key) as publish:
                    fresh = environments.prefix(key)
                    publish(verify=lambda expected=fresh: self.assertEqual(environments.prefix(key), expected))
                self.assertEqual(environments.prefix(key), fresh)

    def test_damaged_receipt_changed_during_staging_is_never_replaced(self):
        key = "codex"
        receipt = environments.agent_root(key) / "npm" / "active.json"
        receipt.parent.mkdir(parents=True)
        receipt.write_bytes(b'{"old":')
        with self.assertRaises(RuntimeError), environments.staging_npm(key) as publish:
            stage = environments.prefix(key)
            receipt.write_bytes(b'{"other":')
            publish(verify=lambda: self.fail("A newer receipt must block publication"))
        self.assertEqual(receipt.read_bytes(), b'{"other":')
        self.assertFalse(stage.exists())

    def test_account_publish_checks_real_selection_and_restores_receipt(self):
        key = "codex"
        for has_previous in (False, True):
            if has_previous:
                with environments.staging_npm(key) as publish:
                    publish()
            before = environments.prefix(key)
            with self.assertRaisesRegex(RuntimeError, "unusable"), environments.staging_npm(key) as publish:
                stage = environments.prefix(key)

                def verify():
                    self.assertFalse(environments.installing_key())
                    self.assertEqual(environments.prefix(key), stage)
                    raise RuntimeError("unusable")

                publish(verify=verify)
            self.assertEqual(environments.prefix(key), before)
            self.assertEqual(environments.owns_npm(key), has_previous)
            self.assertFalse(stage.exists())

    def test_rollback_never_replaces_another_selection(self):
        key = "codex"
        with self.assertRaisesRegex(RuntimeError, "changed"), environments.staging_npm(key) as publish:
            def verify():
                with environments.staging_npm(key) as replace:
                    replace()
                raise RuntimeError("changed")

            stage = environments.prefix(key)
            publish(verify=verify)
        self.assertTrue(environments.owns_npm(key))
        self.assertNotEqual(environments.prefix(key), stage)

    def test_updater_only_claims_the_selected_managed_executable(self):
        key = "copilot"
        spec = {"installer": "npm"}
        with environments.staging_npm(key) as publish:
            current = environments.prefix(key) / "tool"
            current.touch()
            publish()
        external = self.root / "system" / "tool"
        legacy = Path(agent_npm_runtime.private_prefix(shared=True)) / "tool"
        self.assertTrue(agent_setup._owns_update_target(key, spec, str(current), None))
        self.assertTrue(agent_setup._owns_update_target(key, spec, str(legacy), None))
        self.assertFalse(agent_setup._owns_update_target(key, spec, str(external), None))
        self.assertFalse(agent_setup._owns_update_target("codebuddy", spec, str(current), None))
        self.assertTrue(agent_setup._owns_update_target("devin", {}, str(current), (str(current), "1")))
        self.assertFalse(agent_setup._owns_update_target("devin", {}, str(external), (str(current), "1")))

    def test_same_command_name_is_bound_to_its_agent_and_interpreter(self):
        self.enterContext(patch.dict(AGENTS["copilot"]["install"], nodeVersion="24.18.0"))
        for key in ("codebuddy", "copilot"):
            with environments.staging_npm(key) as publish:
                node, npm = environments.interpreter(key)
                for path in (node, npm):
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.touch()
                prefix = environments.prefix(key)
                command = Path(agent_npm_runtime.private_bin_dir(str(prefix))) / ("tool.cmd" if os.name == "nt" else "tool")
                command.parent.mkdir(parents=True, exist_ok=True)
                command.write_text(key)
                command.chmod(0o755)
                publish()
            self.assertTrue(environments.owns_npm(key))
        names = ["tool"]
        first = agent_npm_runtime.private_bin(names, key="codebuddy")
        second = agent_npm_runtime.private_bin(names, key="copilot")
        self.assertNotEqual(first, second)
        child = {"PATH": "keep", "NODE_PATH": "global", "npm_config_prefix": "system"}
        agent_npm_runtime.bind_agent_environment(child, "codebuddy", first)
        self.assertNotIn("NODE_PATH", child)
        self.assertEqual(child["NPM_CONFIG_PREFIX"], str(environments.prefix("codebuddy")))
        self.assertIn("22.23.3", child["PATH"].split(os.pathsep)[0])
        other = {}
        agent_npm_runtime.bind_agent_environment(other, "copilot", second)
        self.assertIn("24.18.0", other["PATH"].split(os.pathsep)[0])
        with patch.dict(AGENTS["codebuddy"]["install"], nodeVersion="24.18.0"):
            self.assertEqual(environments.version_for("codebuddy", installed=True), "22.23.3")
        environments.remove_npm("codebuddy")
        self.assertFalse(Path(first).exists())
        self.assertEqual(Path(second).read_text(), "copilot")

    def test_openclaw_upgrade_reports_the_active_node_even_when_cli_versions_match(self):
        key = "openclaw"
        spec = AGENTS[key]["install"]
        with patch.dict(spec, nodeVersion="24.18.0"), environments.staging_npm(key) as publish:
            original = environments.prefix(key) / "openclaw"
            original.touch()
            publish()

        def inspect(command):
            with (patch.object(agent_setup, "_bin_of", return_value=str(command)),
                  patch.object(agent_setup, "_pkg_version", return_value=spec["version"])):
                return agent_setup.detect(key, probes={})

        row = inspect(original)
        self.assertEqual(row["version"], row["catalogVersion"])
        self.assertTrue(row["canUpdate"])
        target = row["dependencyEnvironment"]["version"]
        self.assertEqual(row["dependencyEnvironment"]["installedVersion"], "24.18.0")
        self.assertGreaterEqual(agent_npm_runtime.version_tuple(target), (24, 22, 1))
        self.assertEqual(environments.version_for(key, installed=True), "24.18.0")
        self.assertNotIn("installedVersion", inspect(self.root / "external")["dependencyEnvironment"])

        with environments.staging_npm(key) as publish:
            replacement = environments.prefix(key) / "openclaw"
            replacement.touch()
            publish()
        self.assertEqual(inspect(replacement)["dependencyEnvironment"]["installedVersion"], target)
        self.assertEqual(environments.version_for(key, installed=True), target)

    def test_unreadable_install_paths_do_not_interrupt_interpreter_discovery(self):
        command = self.root / ("env-" + "a" * 32) / "bin" / "tool"
        for key in ("hermes", "openclaw"):
            with self.subTest(key=key), patch.object(environments, "agent_root", side_effect=RuntimeError("loop")):
                info = environments.description(key, executable=str(command))
                self.assertNotIn("installedVersion", info)
                self.assertEqual(info["version"], environments.recipe(key)[1])

    def test_failed_update_leaves_the_original_generation_selected(self):
        key = "codebuddy"
        with environments.staging_npm(key) as publish:
            original = environments.prefix(key)
            publish()
        with environments.staging_npm(key):
            failed = environments.prefix(key)
        self.assertEqual(environments.prefix(key), original)
        self.assertFalse(failed.exists())
        self.assertTrue(original.exists())

    def test_foreign_stage_cannot_override_another_agents_command_package_or_node_version(self):
        with environments.staging_npm("copilot") as publish:
            publish()
        old_version = environments.version_for("copilot", installed=True)
        self.enterContext(patch.dict(AGENTS["copilot"]["install"], nodeVersion="99.0.0"))
        with environments.staging_npm("codebuddy"):
            exe = Path(agent_npm_runtime.private_bin_dir()) / ("tool.cmd" if os.name == "nt" else "tool")
            exe.parent.mkdir(parents=True, exist_ok=True)
            exe.touch()
            exe.chmod(0o755)
            package = Path(agent_npm_runtime.private_root()) / "fixture-tool"
            package.mkdir(parents=True)
            (package / "package.json").write_text(json.dumps({"bin": {"tool": "cli.js"}}))
            (package / "cli.js").touch()
            self.assertEqual(agent_npm_runtime.private_bin(["tool"], key="codebuddy"), str(exe))
            self.assertEqual(agent_npm_runtime.private_bin(["tool"], key="copilot"), "")
            self.assertEqual(agent_npm_runtime.package_entry("fixture-tool", "tool", key="copilot"), "")
            self.assertEqual(environments.version_for("copilot", installed=True), old_version)
            shared = Path(agent_npm_runtime.private_root(shared=True)) / "fixture-tool"
            shared.mkdir(parents=True)
            (shared / "package.json").write_text((package / "package.json").read_text())
            (shared / "cli.js").touch()
            self.assertEqual(agent_npm_runtime.package_entry("fixture-tool", "tool", key="copilot"),
                             str(shared / "cli.js"))

    def test_independent_python_and_node_distributions_prepare_concurrently(self):
        from app.services import managed_agents
        both_downloading = threading.Barrier(2)

        def download(url, target, digest, say, *, name, max_bytes):
            both_downloading.wait(timeout=10)
            with zipfile.ZipFile(target, "w") as archive:
                for path in environments._paths(Path("distribution"), name):
                    archive.writestr(path.as_posix(), name)

        with (patch.object(environments, "_release", return_value=("https://example.test/cli.zip", "", "distribution")),
              patch.object(managed_agents, "_download", side_effect=download),
              ThreadPoolExecutor(max_workers=2) as pool):
            python = pool.submit(environments.ensure, "hermes", lambda _: None)
            node = pool.submit(environments.ensure, "copilot", lambda _: None)
            self.assertEqual(python.result()[0].read_text(), "python")
            self.assertEqual(node.result()[0].read_text(), "node")

    def test_explicit_install_worker_publishes_only_after_protocol_validation(self):
        key = "codebuddy"
        def install_worker(jid, selected, action, *, publish):
            self.assertEqual((selected, action), (key, "install"))
            spec = AGENTS[key]["install"]
            root = Path(agent_npm_runtime.private_root())
            pkg = root.joinpath(*spec["pkg"].split("/"))
            pkg.mkdir(parents=True)
            (pkg / "package.json").write_text(json.dumps({"name": spec["pkg"], "version": spec["version"]}))
            exe = Path(agent_npm_runtime.private_bin_dir()) / ("codebuddy.cmd" if os.name == "nt" else "codebuddy")
            exe.parent.mkdir(parents=True, exist_ok=True)
            exe.write_text("synthetic")
            exe.chmod(0o755)
            self.assertEqual(acp_agents.find_bin(key), str(exe))
            publish()
        before = os.environ.get("PATH")
        with (patch.object(environments, "ensure") as ensure,
              patch.object(agent_setup, "_run_npm", side_effect=install_worker),
              patch.object(agent_setup, "_spawn", side_effect=lambda jid, fn, *args: fn(jid, *args))):
            agent_setup.start_install(key, "install")
            ensure.assert_called_once()
        self.assertTrue(Path(acp_agents.find_bin(key)).is_file())
        self.assertTrue(environments.owns_npm(key))
        self.assertEqual(os.environ.get("PATH"), before)
