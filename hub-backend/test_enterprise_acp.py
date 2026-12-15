"""Enterprise ACP routes use the current execution, selected model and Runner protocol."""
import copy
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app import agent_catalog
from app.services import (
    acp_agents,
    agent_setup,
    enterprise_acp,
    local_base,
    model_catalog,
    runner_hub,
)


class EnterpriseACPTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.llm = {"base": "http://127.0.0.1:12345/v1", "model": "company/fixture", "key": "fixture-key"}

    def environment(self, ref="conversation-one", **fields):
        return local_base._env_for(local_base._PROFILES["hermes"], {"llm": {**self.llm, **fields}},
                                   runtime_ref=ref, runtime_root=self.temp.name)

    def test_catalog_binds_the_adapter_to_its_runtime_and_model_mode(self):
        row = copy.deepcopy(agent_catalog.AGENTS["hermes"])
        self.assertEqual(row["runner"]["managedProvider"], "hermes-openai")
        for key, mode, adapter in [("copilot", "managed", "hermes-openai"),
                                   ("hermes", "account", "hermes-openai"),
                                   ("hermes", "managed", "arbitrary")]:
            with self.subTest(key=key, mode=mode, adapter=adapter):
                bad = copy.deepcopy(row)
                bad.update(id=key, modelMode=mode)
                bad["runner"]["managedProvider"] = adapter
                with self.assertRaisesRegex(ValueError, "unsupported enterprise"):
                    agent_catalog.validate_catalog({"schemaVersion": 1, "agents": [bad]})

    def test_hermes_model_home_is_scoped_and_credentials_stay_out_of_files_and_argv(self):
        with patch.dict(os.environ, {"HERMES_HOME": "personal-profile", "CUSTOM_BASE_URL": "personal-endpoint",
                                     "OPENROUTER_API_KEY": "personal-key", "GITHUB_TOKEN": "personal-login"}):
            env = self.environment()
            same = self.environment(key="rotated-key")
            other = self.environment(ref="conversation-two")
            routed = self.environment(base="http://127.0.0.1:54321/v1")
        self.assertEqual(env["HERMES_HOME"], same["HERMES_HOME"])
        self.assertNotIn(env["HERMES_HOME"], [other["HERMES_HOME"], routed["HERMES_HOME"]])
        settings = json.loads((Path(env["HERMES_HOME"]) / "config.yaml").read_text(encoding="utf-8"))
        self.assertEqual(settings["model"]["provider"], "custom:soduwork")
        self.assertEqual(settings["providers"]["soduwork"]["key_env"], "SODUWORK_LLM_KEY")
        self.assertEqual(same["SODUWORK_LLM_KEY"], "rotated-key")
        self.assertEqual(env["SODUWORK_ROUTE_MODEL"], self.llm["model"])
        self.assertEqual(env["SODUWORK_ROUTE_BASE"], self.llm["base"])
        self.assertNotIn("OPENROUTER_API_KEY", env)
        self.assertNotIn("CUSTOM_BASE_URL", env)
        self.assertNotIn("GITHUB_TOKEN", env)
        argv = acp_agents.command_argv("hermes", "hermes", [], self.temp.name, {"llm": self.llm})
        self.assertNotIn("--vendor-account", argv)
        self.assertFalse(any(self.llm["key"] in arg for arg in argv))
        for file in Path(self.temp.name).rglob("config.yaml"):
            content = file.read_text(encoding="utf-8")
            self.assertTrue(all(value not in content for value in [self.llm["key"], "rotated-key", "personal-key"]))

    def test_only_managed_windows_hermes_uses_the_private_interpreter_and_bundled_bash(self):
        root = Path(self.temp.name).resolve()
        scripts = root / "Agent with spaces" / "Scripts"
        scripts.mkdir(parents=True)
        cli, python = scripts / "hermes.exe", scripts / "python.exe"
        cli.touch()
        python.touch()
        shell = root / "Portable Git"
        bash, mv = shell / "bin/bash.exe", shell / "usr/bin/mv.exe"
        for path in (bash, mv):
            path.parent.mkdir(parents=True)
            path.touch()
        managed = (str(cli), "0.19.0")
        with (patch.object(sys, "platform", "win32"),
              patch("app.services.agent_python_packages.current", return_value=managed),
              patch.dict(os.environ, {"SODUWORK_BUNDLED_SHELL": str(shell)})):
            argv = acp_agents.executable_command("hermes", str(cli))
            self.assertEqual(argv[:4], [str(python), "-I", "-B", "-c"])
            self.assertEqual(argv[-1], str(bash))
            external = str(root / "hermes.exe")
            self.assertEqual(acp_agents.executable_command("hermes", external), [external])
            mv.unlink()
            self.assertEqual(acp_agents.executable_command("hermes", str(cli))[-1], "")
            python.unlink()
            with self.assertRaisesRegex(RuntimeError, "Hermes"):
                acp_agents.executable_command("hermes", str(cli))
        with patch.object(sys, "platform", "linux"):
            self.assertEqual(acp_agents.executable_command("hermes", str(cli)), [str(cli)])

    @unittest.skipUnless(sys.platform == "win32", "Windows handle inheritance")
    def test_windows_hermes_keeps_acp_input_but_children_read_eof(self):
        # Exercise the real launcher with a synthetic console entry. No CLI,
        # network, shell installation or current user's Python packages needed.
        stub = (
            "import sys, types, os, subprocess\n"
            "def main():\n"
            "    child = subprocess.run([sys.executable, '-I', '-c', 'import sys; print(repr(sys.stdin.read()))'], "
            "capture_output=True, text=True, timeout=5)\n"
            "    print(child.stdout.strip(), sys.stdin.read(), sys.argv, os.environ.get('HERMES_GIT_BASH_PATH'))\n"
            "sys.modules['hermes_cli.main'] = types.SimpleNamespace(main=main)\n"
        )
        result = subprocess.run([sys.executable, "-I", "-B", "-c", stub + acp_agents._HERMES_WINDOWS_ENTRY,
                                 "test-bash.exe", "acp"], input="protocol-frame", capture_output=True,
                                text=True, timeout=12, cwd=self.temp.name)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "'' protocol-frame ['hermes', 'acp'] test-bash.exe")

    def test_bad_or_missing_model_never_falls_back_to_a_personal_account(self):
        for fields in [{"kind": "anthropic"}, {"model": ""}, {"key": ""}, {"fellBackFrom": "gone"},
                       {"base": "https://name:secret@example.invalid/v1"},
                       {"base": "https://example.invalid/v1?secret=unsafe"}]:
            with self.subTest(fields=list(fields)), self.assertRaises(enterprise_acp.ModelRouteError) as err:
                self.environment(**fields)
            self.assertNotIn("unsafe", str(err.exception))
        env = self.environment(key="", localOnly=True)
        self.assertEqual(env["SODUWORK_LLM_KEY"], "no-key-required")

    def test_global_hermes_model_policy_is_preserved(self):
        file = Path(self.temp.name) / "config.yaml"
        file.write_text("managed: true", encoding="utf-8")
        with (patch.dict(os.environ, {"HERMES_MANAGED_DIR": self.temp.name}),
              self.assertRaisesRegex(enterprise_acp.ModelRouteError, "全局管理配置")):
            self.environment()
        self.assertEqual(file.read_text(encoding="utf-8"), "managed: true")

    def test_initialization_is_isolated_and_does_not_require_any_model(self):
        env = local_base._env_for(local_base._PROFILES["hermes"], {}, require_model=False, runtime_root=self.temp.name)
        self.assertNotIn("SODUWORK_LLM_KEY", env)
        self.assertTrue(Path(env["HERMES_HOME"]).is_relative_to(self.temp.name))
        self.assertFalse(list(Path(self.temp.name).rglob("config.yaml")))

    def test_omp_pins_private_settings_ahead_of_a_workspace_override(self):
        env = local_base._env_for(local_base._PROFILES["omp"], {"llm": self.llm}, runtime_ref="a", runtime_root=self.temp.name)
        argv = [sys.executable, acp_agents._bridge_path(), "--agent-name", "omp", "--", "omp", "acp"]
        local_base.bind_command_environment(env, argv)
        local_base.bind_command_environment(env, argv)
        self.assertEqual(argv[argv.index("--") + 1:], ["omp", "acp", "--config",
                         str(Path(env["PI_CODING_AGENT_DIR"]) / "config.yml")])

    def test_management_probe_uses_the_same_environment_without_storing_vendor_diagnostics(self):
        profiles = []
        def fail(jid, argv, *, cwd, env, quiet_re, **kwargs):
            profiles.append(Path(env["HERMES_HOME"]))
            self.assertTrue(profiles[-1].is_dir())
            self.assertNotIn("--vendor-account", argv)
            self.assertEqual(env["SODUWORK_ROUTE_MODEL"], self.llm["model"])
            self.assertEqual(quiet_re, ".")
            return 2, json.dumps({"error": {"message": "401 invalid api key: " + self.llm["key"]}})

        with (patch.object(agent_setup, "_bin_of", return_value="fixture-hermes"),
              patch.object(agent_setup, "_stream", side_effect=fail),
              patch.object(agent_setup, "_say"), patch.object(agent_setup, "_done"),
              patch.object(agent_setup, "_save_probe") as save):
            agent_setup._run_probe("enterprise-probe", "hermes", self.llm)
        self.assertFalse(profiles[0].exists())
        record = save.call_args.args[1]
        self.assertFalse(record["ok"])
        self.assertNotIn(self.llm["key"], str(record))

    def test_only_the_peer_supporting_the_exact_adapter_receives_credentials(self):
        cap = ["managedProvider:hermes-openai"]
        for op, packet in [("agent.configure", {"key": "hermes", "llm": self.llm}),
                           ("agent.probe", {"key": "hermes", "llm": self.llm}),
                           ("job.dispatch", {"cli": "hermes", "cfg": {"llm": self.llm}}),
                           ("job.comment", {"cfg": {"llm": self.llm, "local_cli": "hermes"}})]:
            self.assertEqual(runner_hub.enterprise_route_error(cap, op, packet), {})
            for caps in [[], ["managedProvider:other"]]:
                self.assertEqual(runner_hub.enterprise_route_error(caps, op, packet)["code"],
                                 "RUNNER_MODEL_ADAPTER_REQUIRED")
        self.assertEqual(runner_hub.enterprise_route_error([], "agent.probe", {"key": "qwen", "llm": self.llm}), {})
        self.assertEqual(runner_hub.enterprise_route_error([], "agent.install", {"key": "hermes"}), {})


class ModelSelectionTests(unittest.IsolatedAsyncioTestCase):
    async def test_admission_defaults_settings_and_dispatch_agree_on_the_agent_protocol(self):
        from fastapi import HTTPException
        from app.api import agents
        from app.services import client_domain_events, model_defaults, task_execution_model

        owner = SimpleNamespace(id="fixture", agent_models={})
        db = SimpleNamespace(commit=AsyncMock())
        rows = [{"name": name, "providerId": name, "providerKind": kind}
                for name, kind in [("native", "anthropic"), ("compatible", "openai-compat")]]
        providers = {row["name"]: {"id": row["name"], "kind": row["providerKind"],
                     "baseUrl": "https://fixture.invalid/v1", "apiKey": "fixture-only"} for row in rows}

        def machines():
            return [{"execution": "runner", "env": {}, "agents": [
                {"key": "copilot", "managedProvider": enterprise_acp.PROVIDERS["copilot"], "installed": True,
                 "setupState": "ready"}, {"key": "pi"},
                {"key": "custom-unknown", "modelMode": "managed", "managedProvider": "unknown"},
                {"key": "hermes", "cleanupOnly": True, "modelMode": "managed", "managedProvider": "hermes-openai"}]}]

        with (patch.object(agents, "_machines", AsyncMock(side_effect=lambda *args, **kwargs: machines())),
              patch.object(model_catalog, "usable", AsyncMock(return_value=rows)),
              patch.object(model_catalog, "effective_provider_map", AsyncMock(return_value=providers)),
              patch.object(client_domain_events, "device_changed", AsyncMock())):
            copilot, pi, unknown, cleanup = (await agents.get_agent_setup(owner, db))["agents"]
            self.assertEqual((copilot["modelEffective"], pi["modelEffective"]), ("compatible", "native"))
            for untrusted in (unknown, cleanup):
                self.assertFalse(untrusted["modelPick"])
                self.assertNotIn("managedProvider", untrusted)
            defaults = model_defaults.public_defaults(rows, owner)["defaultModels"]
            self.assertEqual((defaults["copilot"], defaults["pi"]), ("compatible", "native"))
            resolved = await agents._setup_model(db, owner, "copilot", "")
            self.assertEqual((resolved["provider"], resolved["kind"]), ("compatible", "openai-compat"))
            enterprise_acp.validate_route(resolved)
            task, _ = await task_execution_model.prepare(db, owner, {"cfg": {}}, {"id": "local:copilot"})
            self.assertEqual(task["cfg"]["llm"]["model"], "compatible")
            with self.assertRaises(HTTPException) as unsupported:
                await agents.put_agent_model({"key": "copilot", "model": "native", "providerId": "native"}, owner, db)
            self.assertEqual(unsupported.exception.status_code, 422)
            db.commit.assert_not_awaited()
            for saved in ("native", {"name": "native", "providerId": "native"}):
                owner.agent_models["copilot"] = saved
                agent = (await agents.get_agent_setup(owner, db))["agents"][0]
                self.assertEqual((agent["modelGone"], agent["modelEffective"], agent["setupState"]), (True, "", "nollm"))
                with self.assertRaises(HTTPException):
                    await agents._setup_model(db, owner, "copilot", "")
                with self.assertRaises(task_execution_model.ManagedModelUnavailable):
                    await task_execution_model.prepare(db, owner, {"cfg": {}}, {"id": "local:copilot"})
            self.assertTrue((await agents.put_agent_model({"key": "pi", "model": "native"}, owner, db))["ok"])

    async def test_inventory_keeps_install_available_but_requires_an_updated_runner_to_use_the_model(self):
        from app.api import agents
        machines = [{"execution": "runner", "env": {}, "agents": [{"key": "hermes", "installed": installed,
                     "setupState": "ready" if installed else "missing", "installer": "managed", **fields}]}
                    for installed, fields in [(True, {}), (False, {}), (True, {"managedProvider": "hermes-openai"})]]
        with (patch.object(agents, "_machines", AsyncMock(return_value=machines)),
              patch.object(model_catalog, "usable", AsyncMock(return_value=[{"name": "compatible-fixture"}]))):
            response = await agents.get_agent_setup(None, None)
        old, missing, current = [machine["agents"][0] for machine in response["machines"]]
        self.assertEqual((old["modelMode"], old["modelPick"], old["setupState"]), ("managed", False, "unknown"))
        self.assertIn("Runner", old["whyMessage"]["fallback"])
        self.assertEqual((missing["installer"], missing["setupState"]), ("managed", "missing"))
        self.assertEqual((current["modelPick"], current["setupState"]), (True, "ready"))

    async def test_unknown_selected_model_never_retries_the_default(self):
        resolve = AsyncMock(side_effect=[{}, {"model": "another-model"}])
        with (patch.object(model_catalog, "usable", AsyncMock(return_value=[])),
              patch.object(model_catalog, "resolve", resolve)):
            self.assertEqual(await model_catalog.resolve_for_agent(None, None, "hermes", "gone"), {})
        self.assertEqual(resolve.await_count, 1)
