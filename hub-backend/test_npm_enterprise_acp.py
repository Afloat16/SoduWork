"""Check that the managed ACP child uses the designated model and credentials."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.services import npm_enterprise_acp


class NpmEnterpriseAcpTest(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt", "Windows SQLite backup path limit")
    def test_mcode_compacts_only_long_profiles_and_scopes_external_storage_to_the_runner(self):
        from app.services import enterprise_acp

        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, LOCALAPPDATA=directory):
            scratch = Path(directory).resolve()
            route = {"base": "http://localhost/v1", "provider": "fixture", "model": "fixture", "key": "fixture-only"}
            # The standard source-service Runner root on Windows is 80 characters long.
            default = scratch / ("r" * max(1, 80 - len(str(scratch)) - 1))
            deep = default / ("d" * 82)
            legacy = enterprise_acp._home(str(scratch), "mcode", "session", route)
            compact = enterprise_acp._home(str(default), "mcode", "session", route)
            fallback = enterprise_acp._home(str(deep), "mcode", "session", route)
            self.assertEqual(legacy.parent, scratch / "agent-runtimes" / "models")
            self.assertEqual(compact.parent, default / "m")
            self.assertEqual(fallback.parent, scratch / "SoduWork" / "mcode")
            self.assertEqual(compact.name, legacy.name)
            self.assertEqual(fallback, enterprise_acp._home(str(deep), "mcode", "session", {**route, "key": "rotated"}))
            self.assertEqual(4, len({fallback, enterprise_acp._home(str(deep / "other"), "mcode", "session", route),
                                     enterprise_acp._home(str(deep), "mcode", "other", route),
                                     enterprise_acp._home(str(deep), "mcode", "session", {**route, "provider": "other"})}))
            self.assertTrue(all(len(str(path).encode("utf-16-le")) <= 264 for path in (legacy, compact, fallback)))
            with patch.object(Path, "mkdir", side_effect=PermissionError):
                with self.assertRaisesRegex(enterprise_acp.ModelRouteError, "可写"):
                    enterprise_acp._home(str(deep), "mcode", "unwritable", route)

    @unittest.skipUnless(os.name == "nt", "Windows data-directory junction")
    def test_mcode_does_not_write_through_a_redirected_private_directory(self):
        import _winapi

        from app.services import enterprise_acp

        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, LOCALAPPDATA=directory):
            scratch = Path(directory).resolve()
            foreign = scratch / "foreign"
            foreign.mkdir()
            _winapi.CreateJunction(str(foreign), str(scratch / "SoduWork"))
            with self.assertRaisesRegex(enterprise_acp.ModelRouteError, "其他位置"):
                enterprise_acp._home(str(scratch / ("long" * 30)), "mcode", "session", {})
            self.assertEqual([], list(foreign.iterdir()))

    def test_mcode_old_private_launcher_offers_reinstallation_and_is_not_the_full_runtime(self):
        from app.services import agent_setup

        with tempfile.TemporaryDirectory() as directory:
            prefix = Path(directory)
            package_root = prefix / "node_modules" if os.name == "nt" else prefix / "lib" / "node_modules"
            previous = package_root / "@minimax-ai" / "code-acp"
            previous.mkdir(parents=True)
            entry = previous / "acp.js"
            entry.write_text("fixture", encoding="utf-8")
            (previous / "package.json").write_text(json.dumps({
                "name": "@minimax-ai/code-acp", "version": "0.8.8", "bin": {"code-acp": "acp.js"},
            }), encoding="utf-8")
            shim = prefix / "code-acp.cmd" if os.name == "nt" else prefix / "bin" / "code-acp"
            shim.parent.mkdir(exist_ok=True)
            relative = os.path.relpath(entry, shim.parent).replace(os.sep, "/")
            shim.write_text(f'@"%dp0%/{relative}"' if os.name == "nt" else f'#!/bin/sh\n"$basedir/{relative}"',
                            encoding="utf-8")
            shim.chmod(0o755)
            with (patch.dict(agent_setup._SPECS["mcode"], pkg="@minimax-ai/code",
                             previousPackages=["@minimax-ai/code-acp"]),
                  patch.object(agent_setup, "_bin_of", return_value=str(shim)),
                  patch.object(agent_setup.agent_npm_runtime, "private_bin", return_value=str(shim)),
                  patch.object(agent_setup.agent_npm_runtime, "package_roots", return_value=[str(package_root)])):
                record = agent_setup.detect("mcode", has_model=True, probes={})
                self.assertFalse(record["installed"])
                self.assertEqual(record["setupState"], "broken")
                self.assertTrue(record["present"] and record["canUninstall"])
                self.assertNotEqual(record.get("installSupported"), False)
                self.assertIn("重新安装完整的 @minimax-ai/code@", record["runtimeIssue"])
                self.assertEqual(record["version"], "")

    def test_anonymous_local_endpoint_keeps_each_agents_required_auth_shape(self):
        with tempfile.TemporaryDirectory() as directory:
            route = {"base": "http://127.0.0.1:8000/v1", "model": "local", "localOnly": True, "key": ""}
            for agent, name, expected in (("codebuddy", "CODEBUDDY_API_KEY", "no-key-required"),
                                          ("copilot", "COPILOT_PROVIDER_API_KEY", ""),
                                          ("mcode", "SODUWORK_MCODE_KEY", "no-key-required")):
                env = {}
                npm_enterprise_acp.configure(agent, env, route, Path(directory))
                self.assertEqual(env[name], expected)

    def test_mcode_selects_the_assigned_model_without_storing_its_key(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            env = {"PATH": "bin", "MCODE_CONFIG_DIR": "personal", "MCODE_ACP_PACKAGE_NAME": "alternate",
                   "mavis_region": "personal", "MINIMAX_API_KEY": "personal"}
            route = {"base": "https://gateway.example/v1", "model": "team/chat", "key": "fixture-only-key"}
            npm_enterprise_acp.configure("mcode", env, route, home)
            raw = (home / ".minimax" / "config.yaml").read_text(encoding="utf-8")
            self.assertNotIn(route["key"], raw)
            self.assertEqual(env["SODUWORK_MCODE_KEY"], route["key"])
            self.assertFalse(set(env) & {"MCODE_CONFIG_DIR", "MCODE_ACP_PACKAGE_NAME", "mavis_region", "MINIMAX_API_KEY"})
            config = json.loads(raw)
            self.assertEqual(config["defaultFlashModel"], config["defaultModel"])
            self.assertEqual(config["defaultModel"], "custom_provider:soduwork/team/chat")
            provider = config["custom_provider"]["soduwork"]
            self.assertEqual(provider["models"], {"team/chat": {}})
            self.assertEqual(provider["options"], {"baseURL": route["base"], "authMode": "api-key",
                                                   "apiKey": "${SODUWORK_MCODE_KEY}"})

    def test_mcode_refuses_config_interpolation_or_thinking_suffix_in_model(self):
        from app.services.enterprise_acp import ModelRouteError
        with tempfile.TemporaryDirectory() as directory:
            for model in ("model#thinking", "model-${OTHER}"):
                with self.subTest(model=model), self.assertRaises(ModelRouteError):
                    npm_enterprise_acp.configure("mcode", {}, {"model": model, "base": "https://gateway.example/v1",
                                                             "key": "fixture-only-key"}, Path(directory))

    def test_codebuddy_replaces_the_personal_login_and_uses_the_selected_model(self):
        env = {"CODEBUDDY_AUTH_TOKEN": "personal", "codebuddy_internet_environment": "internal",
               "CODEBUDDY_IS_SANDBOX": "1", "PATH": "runtime-bin"}
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            npm_enterprise_acp.configure("codebuddy", env, {
                "base": "https://gateway.example/v1", "model": "team-model", "key": "fixture",
            }, home)
            self.assertEqual(env, {
                "PATH": "runtime-bin", "CODEBUDDY_CONFIG_DIR": directory, "CODEBUDDY_PROJECT_CONFIG_DIR": str(home / "project"),
                "DISABLE_AUTOUPDATER": "1",
                "CODEBUDDY_BASE_URL": "https://gateway.example/v1", "CODEBUDDY_API_KEY": "fixture",
                "CODEBUDDY_MODEL": "team-model", "CODEBUDDY_SMALL_FAST_MODEL": "team-model",
                "CODEBUDDY_BIG_SLOW_MODEL": "team-model", "CODEBUDDY_CODE_SUBAGENT_MODEL": "team-model",
            })
            self.assertEqual(list(home.iterdir()), [])

    def test_account_environment_and_managed_model_reasoning_are_separate(self):
        from app.services import agent_execution_options, enterprise_acp
        env = enterprise_acp.vendor_environment({
            "HOME": "/account", "COPILOT_GITHUB_TOKEN": "account-token",
            "COPILOT_PROVIDER_API_KEY": "gateway-secret", "OPENAI_API_KEY": "external-key",
            "SODUWORK_LLM_KEY": "session-key"}, "copilot")
        self.assertEqual(env, {"HOME": "/account", "COPILOT_GITHUB_TOKEN": "account-token"})
        with self.assertRaises(ValueError):
            agent_execution_options.managed_effort("copilot", {"model": "private-alias", "thinkingLevel": "high"})
        with self.assertRaises(ValueError):
            agent_execution_options.managed_effort("copilot", {"model": "gpt-5.4", "thinkingLevel": "max"})
        self.assertEqual(agent_execution_options.managed_effort("copilot", {
            "model": "gpt-5.4", "thinkingLevel": "high"}), "high")

    def test_alias_effort_reaches_private_cli_configuration_without_writing_credentials(self):
        llm = {"model": "private-alias", "base": "https://gateway.example/v1", "key": "private-fixture",
               "thinkingLevel": "medium", "thinkingLevelMap": {"medium": "high"}}
        with tempfile.TemporaryDirectory() as directory:
            for agent in ("codebuddy", "mcode"):
                home = Path(directory) / agent
                home.mkdir()
                npm_enterprise_acp.configure(agent, {}, llm, home)
                if agent == "codebuddy":
                    raw = (home / "models.json").read_text(encoding="utf8")
                    model = json.loads(raw)["models"][0]
                    self.assertEqual(model["modelSettings"]["reasoning"]["effort"], "high")
                else:
                    raw = (home / ".minimax" / "config.yaml").read_text(encoding="utf8")
                    model = json.loads(raw)["custom_provider"]["soduwork"]["models"]["private-alias"]
                    self.assertEqual(model["thinking"]["effortOptions"], ["high"])
                self.assertNotIn("private-fixture", raw)

    def test_copilot_uses_only_the_enterprise_provider_in_offline_mode(self):
        env = {
            "PATH": "runtime-bin", "COPILOT_PROVIDER_API_KEY_COMMAND": "personal-command",
            "copilot_provider_headers": "personal-headers", "COPILOT_PROVIDERS_CONFIG": "personal.json",
            "COPILOT_PROVIDER_WIRE_MODEL": "personal-model", "GH_TOKEN": "personal",
            "GITHUB_TOKEN": "personal", "COPILOT_GITHUB_TOKEN": "personal",
        }
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            npm_enterprise_acp.configure("copilot", env, {
                "base": "https://gateway.example/v1", "model": "team-model", "key": "fixture",
            }, home)
            self.assertEqual(env, {
                "PATH": "runtime-bin", "COPILOT_HOME": directory, "COPILOT_OFFLINE": "true",
                "COPILOT_PROVIDER_TYPE": "openai", "COPILOT_PROVIDER_WIRE_API": "completions",
                "COPILOT_PROVIDER_BASE_URL": "https://gateway.example/v1",
                "COPILOT_PROVIDER_API_KEY": "fixture", "COPILOT_MODEL": "team-model",
            })
            self.assertEqual(list(home.iterdir()), [])
