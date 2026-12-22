"""Installation job bookkeeping with mocked npm, never a real installation."""
import json
import os
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from app.services import agent_setup


class NonReentrantLock:
    """Fail deterministically where a real same-thread Lock would deadlock."""
    def __init__(self):
        self.owner = None
    def __enter__(self):
        current = threading.get_ident()
        if self.owner == current:
            raise AssertionError("Job finalization acquired its non-reentrant lock twice")
        self.owner = current
    def __exit__(self, *_args):
        self.owner = None


class AgentSetupInstallTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "An independent Node runtime is required for the ACP fixture")
    def test_pinned_acp_install_negotiates_without_opening_a_session_then_removes_only_its_copy(self):
        runtime = agent_setup.agent_npm_runtime
        recipe = {"pkg": "@fixture/agent", "version": "1.2.3", "installer": "npm", "probe": "acp",
                  "accountArgs": ["login"]}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            prefix = root / "private"
            trace = root / "requests"
            protocol = root / "protocol"
            protocol.write_text("1")
            external = root / "external" / ("fixture-acp.cmd" if os.name == "nt" else "fixture-acp")
            external.parent.mkdir()
            external.write_text("fixture system binary")
            external.chmod(0o755)
            templates = json.loads((Path(__file__).parent / "fixtures/npm-node-shims.json").read_text())

            def fake_npm(_npm, args, **_kwargs):
                package = Path(runtime.private_root()) / "@fixture/agent"
                command = Path(runtime.private_bin_dir()) / external.name
                if args[0] == "uninstall":
                    self.assertEqual(args[-1], recipe["pkg"])
                    command.unlink()
                    shutil.rmtree(package)
                    return 0, ""
                self.assertEqual(args[-1], "@fixture/agent@1.2.3")
                package.mkdir(parents=True, exist_ok=True)
                command.parent.mkdir(parents=True, exist_ok=True)
                (package / "package.json").write_text(json.dumps({
                    "name": recipe["pkg"], "version": recipe["version"], "bin": {"fixture-acp": "cli"}}))
                entry = package / "cli"
                entry.write_text(
                    "#!/usr/bin/env node\n"
                    "const fs = require('node:fs');\n"
                    "if (process.argv[2] !== '--fixture-acp' || process.env.FIXTURE_ACP_MODE !== 'on') process.exit(3);\n"
                    "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {\n"
                    "  const msg = JSON.parse(line);\n"
                    f"  fs.appendFileSync({json.dumps(str(trace))}, line + '\\n');\n"
                    "  if (msg.method !== 'initialize') process.exit(4);\n"
                    f"  const version = Number(fs.readFileSync({json.dumps(str(protocol))}, 'utf8'));\n"
                    "  console.log(JSON.stringify({jsonrpc:'2.0', id:msg.id, result:{protocolVersion:version}}));\n"
                    "});\n", encoding="utf8")
                entry.chmod(0o755)
                if os.name == "nt":
                    command.write_text(templates["cmd"].replace("agent\\cli.js", "agent\\cli"), encoding="utf8")
                elif not command.exists():
                    command.symlink_to(entry)
                return 0, ""

            node = {"ok": True, "nodePath": shutil.which("node"), "npmPath": "fixture-npm"}
            spec = {**recipe, "name": "Fixture", "bins": ["fixture-acp"], "acp": ["--fixture-acp"],
                    "launchEnv": {"FIXTURE_ACP_MODE": "on"}}
            with (patch.dict(agent_setup._SPECS, fixture=recipe),
                  patch.dict(agent_setup.acp_agents.CATALOG, fixture=spec),
                  patch.dict(agent_setup._PROFILES, fixture=agent_setup.acp_agents.profile("fixture", spec)),
                  patch.object(runtime, "private_prefix", return_value=str(prefix)),
                  patch.dict(os.environ, PATH=str(external.parent), SODUWORK_AGENT_FIXTURE_BIN=""),
                  patch.object(agent_setup, "node_env", return_value=node),
                  patch.object(runtime, "node_env", return_value=node),
                  patch.object(runtime, "environment", return_value={}),
                  patch.object(runtime, "activate_environment"),
                  patch.object(agent_setup.agent_npm_network, "run", side_effect=fake_npm),
                  patch.object(agent_setup, "_selected_cli_version", side_effect=AssertionError("unexpected --version")),
                  patch.object(agent_setup, "_done") as done):
                self.assertFalse(agent_setup.detect("fixture", probes={})["canUninstall"])
                agent_setup._run_npm("fixture", "fixture", "install")
                self.assertTrue(done.call_args.args[1], done.call_args)
                info = agent_setup.detect("fixture", probes={})
                self.assertTrue(info["installed"])
                self.assertTrue(info["canUninstall"])
                self.assertEqual(info["version"], "1.2.3")
                self.assertIn("login", info["accountSetup"]["command"])
                self.assertIn(str(prefix), info["accountSetup"]["command"])
                self.assertNotIn("--fixture-acp", info["accountSetup"]["command"])
                protocol.write_text("99")
                agent_setup._run_npm("fixture", "fixture", "update")
                self.assertFalse(done.call_args.args[1])
                messages = [json.loads(line) for line in trace.read_text().splitlines()]
                self.assertEqual([m["method"] for m in messages], ["initialize", "initialize"])
                self.assertTrue(all(m["params"]["clientCapabilities"] == {} for m in messages))
                agent_setup._run_npm("fixture", "fixture", "uninstall")
                self.assertTrue(done.call_args.args[1], done.call_args)
                info = agent_setup.detect("fixture", probes={})
                self.assertEqual(info["bin"], str(external))
                self.assertFalse(info["canUninstall"])

    def test_unsupported_acp_install_never_starts_a_download(self):
        with (patch.dict(agent_setup._SPECS["copilot"], platforms=["darwin-arm64"]),
              patch.object(agent_setup.platform, "machine", return_value="AMD64"),
              patch.object(agent_setup, "_bin_of", return_value=""),
              patch.object(agent_setup, "_spawn", side_effect=AssertionError("unexpected install"))):
            self.assertFalse(agent_setup.detect("copilot", probes={})["installSupported"])
            job = agent_setup.job(agent_setup.start_install("copilot", "install"))
            self.assertFalse(job["ok"])
            self.assertIn("x64", job["detail"])

    def test_runtime_activation_preserves_backup_when_replacement_and_restore_fail(self):
        runtime = agent_setup.dsh_runtime
        for restore_fails in (False, True):
            with self.subTest(restore_fails=restore_fails), tempfile.TemporaryDirectory() as folder:
                target = Path(runtime.host_root(folder))
                target.mkdir(parents=True)
                (target / "original.txt").write_text("previous working runtime", encoding="utf-8")
                stage = Path(tempfile.mkdtemp(prefix=".dsh-host-stage-", dir=target.parent))
                (stage / "new.txt").write_text("new runtime", encoding="utf-8")
                replace = runtime.os.replace
                def fail(source, destination):
                    if Path(source) == stage or (restore_fails and Path(source).name.startswith(".dsh-host-backup-")):
                        raise PermissionError("fixture activation blocked")
                    return replace(source, destination)
                with patch.object(runtime, "_runtime_issue_at", return_value=""), \
                     patch.object(runtime, "_native_specs", return_value=[]), \
                     patch.object(runtime.os, "replace", side_effect=fail):
                    with self.assertRaises(PermissionError):
                        runtime.activate_stage(str(stage), folder, "fixture")
                if restore_fails:
                    backups = list(target.parent.glob(".dsh-host-backup-*/original.txt"))
                    self.assertEqual(len(backups), 1, "Keep the last working runtime for recovery")
                    original = backups[0]
                else:
                    original = target / "original.txt"
                self.assertEqual(original.read_text(encoding="utf-8"), "previous working runtime")
                self.assertTrue((stage / "new.txt").exists())

    def test_failed_adapter_publication_restores_the_previous_deepseek_host(self):
        runtime = agent_setup.dsh_runtime
        with tempfile.TemporaryDirectory() as folder:
            target = Path(runtime.host_root(folder))
            target.mkdir(parents=True)
            (target / "version").write_text("working")
            stage = Path(tempfile.mkdtemp(prefix=".dsh-host-stage-", dir=target.parent))
            (stage / "version").write_text("candidate")
            def reject():
                self.assertEqual((target / "version").read_text(), "candidate")
                raise OSError("failed to write adapter receipt")
            with (patch.object(runtime, "_runtime_issue_at", return_value=""),
                  patch.object(runtime, "_native_specs", return_value=[])):
                with self.assertRaisesRegex(OSError, "receipt"):
                    runtime.activate_stage(str(stage), folder, "fixture", commit=reject)
            self.assertEqual((target / "version").read_text(), "working")
            self.assertEqual((stage / "version").read_text(), "candidate")

    def run_install(self, code=0, version=None, *, npm="fixture-npm", npm_version="", issue="", key="qwen", action="install", commands=None, reported=None, publish=None):
        if version is None:
            version = agent_setup._SPECS[key].get("version") or "0.25.0"
        runtime = {"ok": bool(npm), "nodePath": "fixture-node", "npmPath": npm, "npm": npm_version,
                   "why": "Runner 需要可独立运行的 Node.js 和 npm" if not npm else ""}
        def stream(_jid, argv, **_kwargs):
            if commands is not None:
                commands.append(argv)
            return code, "fixture npm output"
        with (patch.object(agent_setup, "node_env", return_value=runtime),
              patch.object(agent_setup.agent_npm_runtime, "environment", return_value={}),
              patch.object(agent_setup.agent_npm_runtime, "activate_environment"),
              patch.object(agent_setup, "_stream", side_effect=stream),
              patch.object(agent_setup, "_pkg_version", return_value=version),
              patch.object(agent_setup, "_runtime_issue", return_value=issue),
              patch.object(agent_setup, "_bin_of", return_value="fixture-agent"),
              patch.object(agent_setup, "_short", return_value=version if reported is None else reported,
                           side_effect=reported if callable(reported) else None),
              patch.object(agent_setup, "_load_probes", side_effect=AssertionError("Install must not consume model probe state")),
              patch.object(agent_setup, "_done") as done):
            agent_setup._run_npm("fixture", key, action, publish=publish)
        return done

    def test_external_cli_cannot_hide_a_missing_staged_entry(self):
        with tempfile.TemporaryDirectory() as folder:
            for key in ("qwen", "kimi", "pi", "dsh"):
                with (self.subTest(key=key),
                      patch.object(agent_setup.agent_environments, "agent_root", return_value=Path(folder)),
                      patch.object(agent_setup, "_cli_command", return_value=["node", "external.js"]),
                      patch.object(agent_setup.dsh_runtime, "stage_bundled_runtime") as stage,
                      agent_setup.agent_environments.staging_npm(key) as publish):
                    with self.assertRaisesRegex(RuntimeError, "启动入口"):
                        self.run_install(key=key, action="update", publish=publish)
                    stage.assert_not_called()
                    self.assertFalse(agent_setup.agent_environments.owns_npm(key))

    def test_external_qwen_needs_its_own_node_before_publishing_a_managed_update(self):
        environments = agent_setup.agent_environments
        runtime = agent_setup.agent_npm_runtime
        spec = agent_setup._SPECS["qwen"]

        def package(directory):
            directory.mkdir(parents=True)
            (directory / "package.json").write_text(json.dumps({
                "name": spec["pkg"], "version": spec["version"], "bin": {"qwen": "cli.js"}}))
            entry = directory / "cli.js"
            entry.write_text("#!/usr/bin/env node\n")
            entry.chmod(0o755)
            return entry

        def install(*_args, **_kwargs):
            entry = package(Path(runtime.private_root()) / spec["pkg"])
            command = Path(runtime.private_bin_dir()) / ("qwen.cmd" if os.name == "nt" else "qwen")
            command.parent.mkdir(parents=True, exist_ok=True)
            if os.name == "nt":
                template = json.loads((Path(__file__).parent / "fixtures/npm-node-shims.json").read_text())["cmd"]
                command.write_text(template.replace("@fixture\\agent", spec["pkg"].replace("/", "\\")))
            else:
                command.symlink_to(entry)
            return 0, ""

        with (tempfile.TemporaryDirectory() as folder,
              patch.dict(os.environ, SODUWORK_DATA_ROOT=folder, SODUWORK_AGENT_QWEN_BIN=str(
                  package(Path(folder).resolve() / "external"))),
              patch.object(environments, "ensure"),
              patch.object(runtime, "_probe", return_value="11.0.0"),
              patch.object(runtime, "resolve", return_value={}) as resolve,
              patch.object(agent_setup, "_stream", side_effect=install),
              patch.object(agent_setup, "_short", return_value=spec["version"]) as version):
            node, npm = environments.interpreter("qwen")
            for path in (node, npm):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            with environments.staging_npm("qwen") as publish:
                previous = environments.prefix("qwen")
                publish()
            jid = agent_setup._new_job("qwen", "update")
            agent_setup._run_npm_installation(jid, "qwen", "update")
            self.assertFalse(agent_setup.job(jid)["ok"])
            self.assertIn("Node.js", agent_setup.job(jid)["detail"])
            self.assertEqual(environments.prefix("qwen"), previous)
            resolve.return_value = {"nodePath": "system-node", "node": "v24.18.0", "npm": "11.0.0"}
            jid = agent_setup._new_job("qwen", "update")
            agent_setup._run_npm_installation(jid, "qwen", "update")
            self.assertTrue(agent_setup.job(jid)["ok"], agent_setup.job(jid)["detail"])
            self.assertNotEqual(environments.prefix("qwen"), previous)
            self.assertEqual([call.args[0] for call in version.call_args_list], ["system-node", str(node)])
            self.assertTrue(agent_setup.detect("qwen", probes={})["installed"])

    def test_staged_pi_never_reuses_a_fallback_script_or_publishes_over_a_working_binding(self):
        environments = agent_setup.agent_environments
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(environments, "agent_root", return_value=Path(folder).resolve())):
            with environments.staging_npm("pi") as publish:
                publish()
            previous = environments.prefix("pi")
            old_script = previous / "old.js"
            old_script.write_text("working", encoding="utf-8")
            with (environments.staging_npm("pi") as publish,
                  patch.object(agent_setup.agent_npm_runtime, "package_entry", return_value=str(old_script)),
                  patch.object(agent_setup, "_cli_command", return_value=["node", str(old_script)]),
                  self.assertRaisesRegex(RuntimeError, "启动入口")):
                self.run_install(key="pi", action="update", publish=publish)
            self.assertEqual(environments.prefix("pi"), previous)
            self.assertEqual(old_script.read_text(encoding="utf-8"), "working")

    def test_same_node_different_scripts_require_independent_version_checks(self):
        version = agent_setup._SPECS["pi"]["version"]
        staged = ["fixture-node", "installed.js"]
        external = ["fixture-node", "other.js"]
        for selected, wrong, count in ((staged, "", 1), (external, "", 2),
                                       (external, staged[1], 2), (external, external[1], 1)):
            with self.subTest(selected=selected, wrong=wrong):
                commands = agent_setup._InstallCommands(staged[1], staged, selected, ())
                publish = Mock()

                def report(node, args, wrong=wrong):
                    self.assertEqual(node, staged[0])
                    return "0.0.1" if args[0] == wrong else version

                probe = Mock(side_effect=report)
                with patch.object(agent_setup, "_install_commands", return_value=commands):
                    done = self.run_install(key="pi", publish=publish, reported=probe)
                self.assertEqual(done.call_args.args[1], not wrong)
                self.assertEqual(publish.call_count, int(not wrong))
                self.assertEqual(probe.call_count, count)

    def test_replaced_entry_is_not_published_after_verification(self):
        publish = Mock()
        before = agent_setup._InstallCommands("qwen", ["qwen"], ["qwen"], ("original",))
        after = before._replace(identities=("replacement",))
        with (patch.object(agent_setup, "_install_commands", side_effect=[before, after]),
              self.assertRaisesRegex(RuntimeError, "已改变")):
            self.run_install(key="qwen", publish=publish)
        publish.assert_not_called()

    def test_dsh_uses_candidate_for_both_boot_checks_and_checks_the_override(self):
        runtime = agent_setup.dsh_runtime
        commands = agent_setup._InstallCommands("candidate", ["candidate"], ["override"], ())
        for failure in ("", "stage", "active", "override"):
            publish = Mock()
            with (self.subTest(failure=failure),
                  patch.object(agent_setup, "_install_commands", return_value=commands),
                  patch.object(runtime, "stage_bundled_runtime", return_value={"path": "temp", "version": "1"}) as plan,
                  patch.object(runtime, "stage_boot_issue", return_value="failed" if failure == "stage" else "") as first,
                  patch.object(runtime, "activate_stage", side_effect=lambda *a, **kw: kw["commit"]()),
                  patch.object(runtime, "boot_issue", return_value="failed" if failure == "active" else "") as final,
                  patch.object(runtime, "discard_stage"),
                  patch.object(agent_setup, "_acp_runtime_issue",
                               return_value="failed" if failure == "override" else "") as selected):
                done = self.run_install(key="dsh", publish=publish)
                self.assertEqual(plan.call_args.args[1], "candidate")
                self.assertEqual(first.call_args.args[0], "candidate")
                if failure != "stage":
                    self.assertEqual(final.call_args.args[0], "candidate")
                if failure in {"", "override"}:
                    selected.assert_called_once_with("dsh", probe=True)
                self.assertEqual(done.call_args.args[1], not failure)
                self.assertEqual(publish.call_count, int(not failure))

    def test_dsh_cold_start_has_time_to_handshake_but_cannot_activate_after_timeout(self):
        for startup_seconds in (35, 90):
            with self.subTest(startup_seconds=startup_seconds):
                def handshake(_executable, _stage, _version, *, timeout):
                    self.assertLessEqual(timeout, 60, "Installation must remain bounded")
                    return "" if startup_seconds <= timeout else "ACP handshake timed out"
                runtime = agent_setup.dsh_runtime
                with (patch.object(runtime, "stage_bundled_runtime", return_value={
                          "path": "fixture-stage", "version": "0.2.0-rc.2", "nativePackages": []}),
                      patch.object(runtime, "stage_boot_issue", side_effect=handshake),
                      patch.object(runtime, "activate_stage") as activate,
                      patch.object(runtime, "discard_stage") as discard,
                      patch.object(agent_setup, "_acp_runtime_issue", return_value="")):
                    done = self.run_install(key="dsh")
                if startup_seconds == 35:
                    self.assertIs(done.call_args.args[1], True)
                    activate.assert_called_once()
                    discard.assert_called_once_with("")
                else:
                    self.assertIs(done.call_args.args[1], False)
                    self.assertIn("ACP handshake timed out", done.call_args.args[2])
                    activate.assert_not_called()
                    discard.assert_called_once_with("fixture-stage")

    def test_successful_install_does_not_consume_a_model_probe_failure(self):
        done = self.run_install()
        done.assert_called_once()
        self.assertIs(done.call_args.args[1], True)
        self.assertIn(agent_setup._SPECS["qwen"]["version"], done.call_args.args[2])

    def test_openclaw_scopes_lifecycle_approval_to_its_package_on_supported_npm(self):
        for version, allowed in (("11.15.9", False), ("11.16.0", True), ("12.0.0", True)):
            commands = []
            self.run_install(code=1, key="openclaw", npm_version=version, commands=commands)
            self.assertEqual("--allow-scripts=openclaw" in commands[0], allowed)

    def test_openclaw_publication_depends_on_the_installed_cli_and_never_starts_a_gateway(self):
        for problem in ("", "ACP 子命令损坏"):
            publish = Mock()
            with (patch.object(agent_setup.agent_npm_runtime, "private_bin", return_value="fixture-agent"),
                  patch.object(agent_setup, "_openclaw_install_issue", return_value=problem) as verify,
                  patch.object(agent_setup, "_acp_install_issue", side_effect=AssertionError("requires a live Gateway"))):
                done = self.run_install(key="openclaw", publish=publish)
            verify.assert_called_once_with("fixture", "fixture-agent", agent_setup._SPECS["openclaw"]["version"])
            self.assertEqual(done.call_args.args[1], not problem)
            self.assertEqual(publish.call_count, 0 if problem else 1)
            self.assertIn(problem or "配置并启动 Gateway", done.call_args.args[2])

    def test_openclaw_local_check_requires_exact_version_and_recognized_acp_help(self):
        version = agent_setup._SPECS["openclaw"]["version"]
        for reported, help_text, accepted in [
                (f"OpenClaw {version} (fixture)", "Usage: openclaw acp [options] [command]", True),
                (f"OpenClaw {version}.9", "Usage: openclaw acp [options]", False),
                (f"OpenClaw {version}", "Usage: openclaw [options] [command]", False)]:
            calls = []
            def execute(jid, argv, *, cwd, env, timeout, quiet_re):
                self.assertNotIn("OPENCLAW_GATEWAY_TOKEN", env)
                self.assertEqual(cwd, env["OPENCLAW_STATE_DIR"])
                self.assertLessEqual(timeout, 60)
                calls.append(argv[2:])
                return (0, reported if argv[2:] == ["--version"] else help_text)
            with (patch.dict(os.environ, OPENCLAW_GATEWAY_TOKEN="personal"),
                  patch.object(agent_setup.acp_agents, "executable_command", return_value=["node", "openclaw.mjs"]),
                  patch.object(agent_setup, "_stream", side_effect=execute), patch.object(agent_setup, "_say")):
                issue = agent_setup._openclaw_install_issue("fixture", "openclaw", version)
            self.assertEqual(not issue, accepted)
            self.assertIn(calls, [[["--version"]], [["--version"], ["acp", "--help"]]])

    def test_verified_adapters_reject_wrong_metadata_before_runtime_activation(self):
        for key in ("kimi", "qwen", "dsh"):
            for action in ("install", "update"):
                for actual in ("", "0.1.0", "99.0.0"):
                    with self.subTest(key=key, action=action, actual=actual), \
                            patch.object(agent_setup.dsh_runtime, "stage_bundled_runtime") as stage:
                        done = self.run_install(version=actual, key=key, action=action)
                        self.assertFalse(done.call_args.args[1])
                        self.assertIn("已验证版本", done.call_args.args[2])
                        self.assertIn(agent_setup._SPECS[key]["version"], done.call_args.args[2])
                        stage.assert_not_called()

    def test_install_and_update_use_exact_reviewed_adapter_specs(self):
        runtime = agent_setup.dsh_runtime
        for key in ("kimi", "qwen", "dsh"):
            for action in ("install", "update"):
                commands = []
                with self.subTest(key=key, action=action), \
                        patch.object(runtime, "stage_bundled_runtime", return_value={"path": "fixture-stage", "version": "native-fixture"}), \
                        patch.object(runtime, "stage_boot_issue", return_value=""), \
                        patch.object(runtime, "activate_stage"), patch.object(runtime, "discard_stage"), \
                        patch.object(agent_setup, "_acp_runtime_issue", return_value=""):
                    done = self.run_install(key=key, action=action, commands=commands)
                self.assertTrue(done.call_args.args[1])
                spec = agent_setup._SPECS[key]
                self.assertEqual(commands, [["fixture-node", "fixture-npm", "install", "-g",
                    "--include=optional", "--engine-strict", spec["pkg"] + "@" + spec["version"]]])

    def test_pinned_metadata_cannot_hide_an_older_selected_executable(self):
        for key in ("kimi", "qwen", "dsh"):
            with self.subTest(key=key), patch.object(agent_setup.dsh_runtime, "stage_bundled_runtime") as stage:
                done = self.run_install(key=key, reported="0.1.0")
                self.assertFalse(done.call_args.args[1])
                self.assertIn("选中的执行程序版本为 0.1.0", done.call_args.args[2])
                stage.assert_not_called()

    def test_version_responses_accept_native_product_prefixes_but_not_numbers_in_diagnostics(self):
        for key in ("kimi", "qwen", "dsh"):
            spec = agent_setup._SPECS[key]
            version = spec["version"]
            for reported in (version, "v" + version, spec["pkg"] + " " + version,
                             spec["pkg"] + "@" + version, agent_setup._PROFILES[key]["name"] + " version " + version):
                with self.subTest(key=key, reported=reported):
                    self.assertEqual(agent_setup._verified_cli_issue(key, reported), "")
            for reported in ("0.1.0", "Error: expected " + version, version + "\nNode 22.23.3",
                             "not-the-selected-agent " + version):
                with self.subTest(key=key, reported=reported):
                    self.assertTrue(agent_setup._verified_cli_issue(key, reported))

    def test_private_install_metadata_never_falls_back_to_a_legacy_package(self):
        package = agent_setup._SPECS["qwen"]["pkg"]
        version = agent_setup._SPECS["qwen"]["version"]
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            legacy = root / "legacy.json"
            legacy.write_text(json.dumps({"name": package, "version": version}), encoding="utf-8")
            private = root / "private"
            target = private.joinpath(*package.split("/"), "package.json")
            with patch.object(agent_setup, "_package_files", return_value=[str(legacy)]):
                self.assertEqual(agent_setup._pkg_version(package), version)
                self.assertEqual(agent_setup._pkg_version(package, root=str(private)), "")
                target.parent.mkdir(parents=True)
                target.write_text(json.dumps({"name": "wrong-package", "version": version}), encoding="utf-8")
                self.assertEqual(agent_setup._pkg_version(package, root=str(private)), "")
                target.write_text(json.dumps({"name": package, "version": version}), encoding="utf-8")
                self.assertEqual(agent_setup._pkg_version(package, root=str(private)), version)

    def test_verified_version_check_handles_missing_matching_and_newer_installs(self):
        for key in ("kimi", "qwen", "dsh"):
            spec = agent_setup._SPECS[key]
            for current in ("", spec["version"], "99.0.0"):
                with self.subTest(key=key, current=current), \
                        patch.object(agent_setup, "node_env", return_value={"ok": True, "nodePath": "node", "npmPath": "npm"}), \
                        patch.object(agent_setup.agent_npm_runtime, "environment", return_value={}), \
                        patch.object(agent_setup, "_stream", return_value=(0, spec["version"])) as npm, \
                        patch.object(agent_setup, "_version_of", return_value=(current, "pkg", "")), \
                        patch.object(agent_setup, "_bin_of", return_value="fixture-agent"), \
                        patch.object(agent_setup, "_cached_version_probe", return_value=spec["version"]), \
                        patch.object(agent_setup, "_runtime_issue", return_value=""), \
                        patch.object(agent_setup, "_done") as done:
                    agent_setup._run_npm("fixture", key, "check")
                    self.assertEqual(npm.call_args.args[1], ["node", "npm", "view", spec["pkg"] + "@" + spec["version"], "version"])
                    self.assertTrue(done.call_args.args[1])
                    self.assertIn("已验证版本", done.call_args.args[2])
                    self.assertNotIn("新版", done.call_args.args[2])
                    self.assertNotIn("最新", done.call_args.args[2])

    def test_verified_registry_response_cannot_redirect_to_an_unreviewed_version(self):
        with (patch.object(agent_setup, "node_env", return_value={"ok": True, "nodePath": "node", "npmPath": "npm"}),
              patch.object(agent_setup.agent_npm_runtime, "environment", return_value={}),
              patch.object(agent_setup, "_stream", return_value=(0, "99.0.0")),
              patch.object(agent_setup, "_version_of", return_value=("", "", "")),
              patch.object(agent_setup, "_done") as done):
            agent_setup._run_npm("fixture", "qwen", "check")
        self.assertFalse(done.call_args.args[1])
        self.assertIn("版本查询不一致", done.call_args.args[2])

    def test_verified_check_reports_a_stale_selected_binary_even_with_matching_metadata(self):
        version = agent_setup._SPECS["qwen"]["version"]
        with (patch.object(agent_setup, "node_env", return_value={"ok": True, "nodePath": "node", "npmPath": "npm"}),
              patch.object(agent_setup.agent_npm_runtime, "environment", return_value={}),
              patch.object(agent_setup, "_stream", return_value=(0, version)),
              patch.object(agent_setup, "_version_of", return_value=(version, "pkg", "")),
              patch.object(agent_setup, "_runtime_issue", return_value=""),
              patch.object(agent_setup, "_bin_of", return_value="fixture-agent"),
              patch.object(agent_setup, "_cached_version_probe", return_value="0.1.0"),
              patch.object(agent_setup, "_done") as done):
            agent_setup._run_npm("fixture", "qwen", "check")
        self.assertFalse(done.call_args.args[1])
        self.assertIn("选中的执行程序版本为 0.1.0", done.call_args.args[2])

    def test_detection_rejects_unreviewed_adapter_versions_without_installing(self):
        for key in ("kimi", "qwen", "dsh"):
            with self.subTest(key=key), patch.object(agent_setup, "_pkg_version", return_value="99.0.0"), \
                    patch.object(agent_setup, "_stream") as npm, \
                    patch.object(agent_setup, "_acp_runtime_issue") as runtime:
                issue = agent_setup._runtime_issue(key)
                self.assertIn(agent_setup._SPECS[key]["version"], issue)
                self.assertIn("更新", issue)
                npm.assert_not_called()
                runtime.assert_not_called()

    def test_catalog_version_is_used_for_pi_npm_install(self):
        calls = []
        runtime = {"ok": True, "nodePath": "fixture-node", "npmPath": "fixture-npm", "why": ""}

        def stream(_jid, argv, **_kwargs):
            calls.append(argv)
            return 0, "fixture npm output"

        with (patch.object(agent_setup, "node_env", return_value=runtime),
              patch.object(agent_setup.agent_npm_runtime, "environment", return_value={}),
              patch.object(agent_setup.agent_npm_runtime, "activate_environment"),
              patch.object(agent_setup, "_stream", side_effect=stream),
              patch.object(agent_setup, "_pkg_version", return_value="0.84.4"),
              patch.object(agent_setup, "_runtime_issue", return_value=""),
              patch.object(agent_setup, "_bin_of", return_value="fixture-agent"),
              patch.object(agent_setup, "_short", return_value="0.84.4"),
              patch.object(agent_setup, "_done") as done):
            agent_setup._run_npm("fixture", "pi", "install")

        self.assertTrue(calls)
        self.assertIn("@earendil-works/pi-coding-agent@0.84.4", calls[0])
        self.assertTrue(done.call_args.args[1])

    def test_npm_nonzero_and_missing_package_metadata_never_report_install_success(self):
        for code, version, issue in [(1, "0.25.0", ""), (124, "0.25.0", ""),
                                     (0, "", ""), (0, "0.25.0", "runtime incomplete")]:
            with self.subTest(code=code, version=version, issue=issue):
                done = self.run_install(code, version, issue=issue)
                self.assertIs(done.call_args.args[1], False)

    def test_install_activity_survives_log_rotation_and_is_private_to_setup(self):
        with patch.object(agent_setup.time, "time", return_value=100) as now:
            jid = agent_setup._new_job("qwen", "install")
            self.assertEqual(agent_setup.job(jid)["phase"], "prepare")
            for i in range(401):
                agent_setup._say(jid, str(i))
            now.return_value = 166
            self.assertEqual(agent_setup.job(jid)["idleSeconds"], 66)
            agent_setup._say(jid, "next")
            row = agent_setup.job(jid)
            self.assertEqual((len(row["lines"]), row["elapsedSeconds"], row["idleSeconds"]), (400, 66, 0))
            self.assertNotIn("_activity", row)
            probe = agent_setup._new_job("qwen", "probe", private=True)
            agent_setup._phase(probe, "verify")
            self.assertNotIn("phase", agent_setup.job(probe, include_private=True))

    def test_final_npm_failure_precedes_missing_version_and_retains_the_exit_code(self):
        for key in ("qwen", "kimi", "dsh"):
            jid = agent_setup._new_job(key, "install")
            with (patch.object(agent_setup, "node_env", return_value={"ok": True, "nodePath": "n", "npmPath": "p"}),
                  patch.object(agent_setup.agent_npm_runtime, "environment", return_value={}),
                  patch.object(agent_setup.agent_npm_runtime, "activate_environment") as cleanup,
                  patch.object(agent_setup.agent_npm_network, "_alternative", return_value="https://fixture.invalid"),
                  patch.object(agent_setup, "_stream", side_effect=[
                      (1, "npm error code ECONNRESET"), (17, "npm ERR! code EACCES")]) as stream,
                  patch.object(agent_setup, "_pkg_version") as version):
                agent_setup._run_npm(jid, key, "install")
            cleanup.assert_called_once()
            version.assert_not_called()
            self.assertEqual(stream.call_count, 2)
            job = agent_setup.job(jid)
            self.assertEqual((job["ok"], job["code"], job["phase"], job["failureKind"]),
                             (False, 17, "install", "permission"))
            self.assertIn("17", job["detail"])

    def test_missing_npm_finishes_with_an_actionable_reason(self):
        done = self.run_install(npm=None)
        done.assert_called_once()
        self.assertIs(done.call_args.args[1], False)
        self.assertIn("npm", done.call_args.args[2])

    def test_shared_uninstall_only_checks_its_own_package_and_launchers(self):
        runtime = agent_setup.agent_npm_runtime
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(runtime, "private_prefix", return_value=folder),
              patch.object(agent_setup.agent_environments, "owns_npm", return_value=False),
              patch.object(agent_setup.dsh_runtime, "remove_host") as cleanup):
            for key, name in (("codex", "codex"), ("codex-harness", "codex-acp"),
                              ("kimi", "kimi"), ("qwen", "qwen"), ("dsh", "dsh-acp")):
                with self.subTest(key=key):
                    commands = []
                    self.assertFalse(agent_setup.can_uninstall(key))
                    done = self.run_install(key=key, action="uninstall", commands=commands)
                    self.assertFalse(done.call_args.args[1])
                    self.assertFalse(commands)
                    package = Path(runtime.private_root()) / agent_setup._SPECS[key]["pkg"]
                    package.mkdir(parents=True)
                    if key == "codex":
                        self.assertFalse(agent_setup.can_uninstall(key))
                        with patch.object(os, "scandir", side_effect=PermissionError):
                            self.assertFalse(agent_setup.can_uninstall(key))
                            done = self.run_install(key=key, action="uninstall", commands=commands)
                            self.assertFalse(done.call_args.args[1])
                            self.assertFalse(commands)
                    residue = package / "incomplete-install"
                    residue.touch()
                    self.assertTrue(agent_setup.can_uninstall(key))
                    done = self.run_install(key=key, action="uninstall")
                    self.assertFalse(done.call_args.args[1])
                    residue.unlink()
                    package.rmdir()
                    shim = Path(runtime.private_bin_dir()) / (name + (".ps1" if os.name == "nt" else ""))
                    shim.parent.mkdir(exist_ok=True)
                    shim.touch()
                    done = self.run_install(key=key, action="uninstall")
                    self.assertFalse(done.call_args.args[1])
                    cleanup.assert_not_called()
                    shim.unlink()
                    with patch.object(agent_setup, "_shared_npm_present", side_effect=[True, False]):
                        done = self.run_install(key=key, action="uninstall", commands=commands)
                    self.assertTrue(done.call_args.args[1])
                    self.assertNotIn("fixture-agent", done.call_args.args[2])
                    self.assertEqual(len(commands), 1)
                    self.assertEqual(commands[0][2:5], ["uninstall", "-g", agent_setup._SPECS[key]["pkg"]])

    def test_shared_uninstall_preserves_failure_or_unverified_result(self):
        with patch.object(agent_setup.dsh_runtime, "remove_host") as cleanup:
            for code, presence in ((7, [True]), (0, [PermissionError()]), (0, [True, PermissionError()])):
                with (self.subTest(code=code, checks=len(presence)),
                      patch.object(agent_setup, "_shared_npm_present", side_effect=presence)):
                    done = self.run_install(code=code, key="dsh", action="uninstall")
                    self.assertFalse(done.call_args.args[1])
                    self.assertEqual(done.call_args.args[3], code or 2)
            cleanup.assert_not_called()

    def test_missing_package_finishes_without_starting_npm(self):
        with (patch.dict(agent_setup._SPECS, {"qwen": {"installer": "npm"}}),
              patch.object(agent_setup, "node_env") as runtime,
              patch.object(agent_setup, "_stream") as run,
              patch.object(agent_setup, "_done") as done):
            agent_setup._run_npm("fixture", "qwen", "install")
        runtime.assert_not_called()
        run.assert_not_called()
        done.assert_called_once_with("fixture", False, "该 Agent 缺少安装包定义")

    def test_a_job_that_returns_without_a_result_cannot_deadlock_finalization(self):
        jobs = {"fixture": {"state": "running"}}
        with (patch.object(agent_setup, "_JOB_LOCK", NonReentrantLock()),
              patch.object(agent_setup, "_JOBS", jobs)):
            agent_setup._guard("fixture", lambda _jid: None)
        self.assertEqual(jobs["fixture"]["state"], "done")
        self.assertIs(jobs["fixture"]["ok"], False)


class DshUninstallTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.runtime = agent_setup.dsh_runtime
        self.environments = agent_setup.agent_environments
        self.host = Path(self.runtime.host_root(str(self.root)))
        package = self.host / "node_modules" / self.runtime.PACKAGE
        package.mkdir(parents=True)
        (package / "package.json").write_text(json.dumps({"name": self.runtime.PACKAGE, "version": "1"}))
        (self.host / "package.json").write_text('{"name":"@openma/deepseek-harness-acp-runtime"}')
        (self.host / "package-lock.json").write_text("{}")
        self.marker = self.host / ".soduwork-dsh-runtime.json"
        self.marker.write_text(json.dumps({"version": "1", "archiveSha256": "a" * 64, "nativePackages": []}))
        self.enterContext(patch("app.services.local_base._data_root", return_value=str(self.root)))
        self.enterContext(patch.object(agent_setup, "_data_root", return_value=str(self.root)))
        self.enterContext(patch.dict(os.environ, SODUWORK_AGENT_DSH_BIN="", SODUWORK_DSH_ACP_MANIFEST=""))
        self.detect = self.enterContext(patch.object(agent_setup, "_bin_of", return_value=""))
        self.legacy = Path(agent_setup.agent_npm_runtime.private_root(shared=True)) / agent_setup._SPECS["dsh"]["pkg"]
        with self.environments.staging_npm("dsh") as publish:
            publish()

    def uninstall(self, success=True):
        jid = agent_setup._new_job("dsh", "uninstall")
        agent_setup._run_npm_installation(jid, "dsh", "uninstall")
        result = agent_setup.job(jid)
        self.assertIs(result["ok"], success, result["detail"])
        return result["detail"]

    def test_last_adapter_removes_only_the_owned_host(self):
        sibling = self.host.parent / "user-data"
        sibling.write_text("keep")
        self.assertIn("已清理", self.uninstall())
        self.assertFalse(self.host.exists())
        self.assertFalse(self.environments.owns_npm("dsh"))
        self.assertEqual(sibling.read_text(), "keep")

    @unittest.skipIf(os.name == "nt", "Creating directory symlinks may require elevation on Windows")
    def test_data_root_alias_allows_owned_host_cleanup(self):
        alias = self.root / "alias"
        alias.symlink_to(self.root, target_is_directory=True)
        with (patch("app.services.local_base._data_root", return_value=str(alias)),
              patch.object(agent_setup, "_data_root", return_value=str(alias))):
            self.assertIn("已清理", self.uninstall())
        self.assertFalse(self.host.exists())
        self.assertFalse(self.environments.owns_npm("dsh"))
        self.assertTrue(alias.is_symlink())

    @unittest.skipIf(os.name == "nt", "Creating directory symlinks may require elevation on Windows")
    def test_data_root_alias_does_not_authorize_links_below_it(self):
        alias = self.root / "alias"
        alias.symlink_to(self.root, target_is_directory=True)
        for path in (self.host.parent, self.host, self.host / "node_modules", self.marker):
            with self.subTest(path=path):
                original = self.root / "preserved"
                path.rename(original)
                try:
                    path.symlink_to(original, target_is_directory=original.is_dir())
                    if path == self.host.parent:
                        with self.assertRaisesRegex(RuntimeError, "unsafe"):
                            self.runtime.remove_host(str(alias))
                    else:
                        self.assertIn("保留", self.runtime.remove_host(str(alias)))
                    self.assertTrue(self.marker.is_file())
                finally:
                    path.unlink()
                    original.rename(path)

    def test_shared_copy_and_external_launcher_each_retain_the_host(self):
        self.legacy.mkdir(parents=True)
        self.assertIn("保留", self.uninstall())
        self.assertTrue(self.marker.is_file())
        self.detect.return_value = "external"
        with (patch.object(agent_setup, "node_env", return_value={"ok": True, "nodePath": "node", "npmPath": "npm"}),
              patch.object(agent_setup.agent_npm_runtime, "environment", return_value={}),
              patch.object(agent_setup, "_stream", return_value=(0, "")) as stream):
            self.assertIn("仍有", self.uninstall(False))
            stream.side_effect = lambda *_args, **_kwargs: (self.legacy.rmdir() or 0, "")
            self.assertIn("保留", self.uninstall())
        self.assertTrue(self.marker.is_file())

    def test_readers_and_installer_block_uninstall_before_adapter_removal(self):
        with self.runtime.lock_host(str(self.host)), self.runtime.lock_host(str(self.host)):
            self.uninstall(False)
        with self.environments.install_lock("dsh"):
            self.uninstall(False)
        with self.runtime.lock_host(str(self.host), exclusive=True), self.assertRaises(OSError):
            self.runtime.lock_host(str(self.host))
        self.assertTrue(self.environments.owns_npm("dsh"))
        self.assertTrue(self.marker.is_file())

    def test_unverified_host_is_kept(self):
        self.marker.write_text("{}")
        self.assertIn("无法确认", self.uninstall())
        self.assertTrue(self.marker.exists())

    def test_unknown_files_or_detection_errors_prevent_removal(self):
        user_file = self.host / "notes"
        user_file.write_text("keep")
        self.assertIn("保留", self.uninstall())
        self.assertEqual(user_file.read_text(), "keep")
        user_file.unlink()
        with self.environments.staging_npm("dsh") as publish:
            publish()
        self.detect.side_effect = lambda key, errors: errors.append(PermissionError())
        self.assertIn("无法核实", self.uninstall())
        self.assertTrue(self.marker.is_file())

    def test_replacement_and_failed_delete_do_not_report_cleanup(self):
        original = Path.rename

        def swap(path, dest):
            if path == self.host:
                original(path, path.with_name("previous"))
                shutil.copytree(path.with_name("previous"), path)
            return original(path, dest)

        with patch.object(Path, "rename", swap):
            self.assertIn("变更", self.uninstall())
        self.assertTrue(self.marker.exists())
        with self.environments.staging_npm("dsh") as publish:
            publish()
        remove = shutil.rmtree

        def deny_host(path, *args, **kwargs):
            if Path(path).name == self.host.name:
                raise PermissionError
            remove(path, *args, **kwargs)
        with patch.object(shutil, "rmtree", deny_host):
            self.assertIn("权限", self.uninstall(False))
        self.assertTrue(self.marker.exists())


if __name__ == "__main__":
    unittest.main()
