"""Oh My Pi's private configuration binds the assigned model without saving its key."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from app.services import enterprise_acp, omp_enterprise


class OhMyPiRouteTests(unittest.TestCase):
    def test_agent_binaries_are_shared_while_model_profiles_stay_separate(self):
        with TemporaryDirectory() as root:
            envs = [{}, {}]
            for index, env in enumerate(envs):
                enterprise_acp.configure("omp", env, {"base": "https://gateway.example/v1", "model": "team",
                                         "key": "synthetic"}, root, f"session-{index}")
            self.assertEqual(envs[0]["PI_NATIVES_DIR"], envs[1]["PI_NATIVES_DIR"])
            cache = Path(envs[0]["PI_NATIVES_DIR"])
            self.assertTrue(cache.is_dir())
            self.assertTrue(cache.is_relative_to(root))
            self.assertNotEqual(envs[0]["PI_CODING_AGENT_DIR"], envs[1]["PI_CODING_AGENT_DIR"])
            for env in envs:
                self.assertFalse(cache.is_relative_to(env["HOME"]))

    def test_fixed_model_and_private_env_key(self):
        with TemporaryDirectory() as target:
            home = Path(target)
            env = {}
            llm = {"base": "https://gateway.example/v1", "model": "team/chat", "key": "synthetic-secret",
                   "maxOutputTokens": 4096, "input": ["text", "image"]}
            omp_enterprise.configure("omp", env, llm, home)
            self.assertEqual(env, {"PI_CODING_AGENT_DIR": target, "SODUWORK_OMP_MODEL_KEY": "synthetic-secret"})
            models = (home / "models.yml").read_text(encoding="utf8")
            self.assertNotIn("synthetic-secret", models)
            provider = json.loads(models)["providers"]["soduwork"]
            self.assertEqual(provider["apiKey"], "SODUWORK_OMP_MODEL_KEY")
            self.assertEqual(provider["baseUrl"], llm["base"])
            self.assertEqual(provider["api"], "openai-completions")
            self.assertEqual(provider["models"], [{"id": "team/chat", "name": "team/chat", "reasoning": False,
                                                    "input": ["text", "image"], "maxTokens": 4096}])
            self.assertEqual(json.loads((home / "config.yml").read_text(encoding="utf8")),
                             {"modelRoles": {"default": "soduwork/team/chat"}, "enabledModels": ["soduwork/team/chat"]})

    def test_keyless_and_declared_reasoning_format(self):
        with TemporaryDirectory() as target:
            home = Path(target)
            env = {"SODUWORK_OMP_MODEL_KEY": "stale"}
            omp_enterprise.configure("omp", env, {"base": "http://127.0.0.1:9999/v1", "key": "",
                "model": "team", "thinkingMode": "controllable", "thinkingFormat": "qwen-chat-template"}, home)
            self.assertNotIn("SODUWORK_OMP_MODEL_KEY", env)
            provider = json.loads((home / "models.yml").read_text(encoding="utf8"))["providers"]["soduwork"]
            self.assertEqual(provider["auth"], "none")
            self.assertNotIn("apiKey", provider)
            self.assertEqual(provider["models"][0]["compat"], {"thinkingFormat": "qwen-chat-template"})
            self.assertTrue(provider["models"][0]["reasoning"])
