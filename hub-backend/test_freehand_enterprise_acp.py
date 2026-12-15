"""FreeHand must never get an unattended shell or a personal model fallback."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from app import agent_catalog
from app.services import access_broker, access_policy, acp_agents, acp_bridge, enterprise_acp, local_base


class FreeHandTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = str(Path(tmp.name).resolve())
        self.ws = os.path.join(self.root, "workspace")
        os.mkdir(self.ws)
        self.profile = local_base._PROFILES["freehand"]
        self.llm = {"base": "http://127.0.0.1:1/v1", "model": "test/enterprise", "key": "synthetic-turn-value"}
        self.policy = access_policy.normalize({"schema": access_policy.SCHEMA, "mode": "full",
                                               "workspaceRoot": self.ws, "revision": 1})
        self.run_state = {"cli": "freehand", "ws": self.ws, "eventDestination": "local",
                          "conversationMode": "adaptive", "accessPolicy": self.policy, "mode": "work"}

    def environment(self, llm):
        return local_base._env_for(self.profile, {"llm": llm, "local_cli": "freehand"},
                                   runtime_ref="synthetic", runtime_root=self.root)

    def test_catalog_and_platform(self):
        spec = agent_catalog.AGENTS["freehand"]
        self.assertEqual(spec["runner"]["managedProvider"], enterprise_acp.PROVIDERS["freehand"])
        self.assertIn("local:freehand", agent_catalog.gateway_model_kinds())
        self.assertEqual(spec["accessControl"]["modes"], ["full"])
        self.assertEqual(access_policy.capability("freehand")["modes"], ["full"])
        with patch.object(sys, "platform", "win32"), patch.dict(os.environ, SODUWORK_AGENT_FREEHAND_BIN=sys.executable):
            self.assertIsNone(acp_agents.find_bin("freehand"))
            with self.assertRaises(RuntimeError):
                acp_agents.executable_command("freehand", sys.executable)

    def test_model_scope_and_shell_environment(self):
        with patch.dict(os.environ, FREEHAND_HOME="personal", FREEHAND_SESSION="other",
                        OPENAI_API_KEY="personal", SODUWORK_LLM_KEY="old"):
            env = self.environment(self.llm)
            local = self.environment({**self.llm, "model": "device", "key": "", "localOnly": True})
        self.assertNotEqual(local["FREEHAND_HOME"], env["FREEHAND_HOME"])
        self.assertNotIn("FREEHAND_SESSION", env)
        self.assertNotIn("OPENAI_API_KEY", env)
        self.assertNotIn("SODUWORK_LLM_KEY", local)
        text = Path(env["FREEHAND_HOME"], "config.json").read_text(encoding="utf8")
        self.assertNotIn(self.llm["key"], text)
        cfg = json.loads(text)
        self.assertEqual(cfg["provider"], "openai-chat")
        self.assertEqual(env[cfg["api_key_env"]], self.llm["key"])
        self.assertEqual(cfg["shell_environment_policy"]["inherit"], "core")
        for change in ({"key": ""}, {"kind": "anthropic"}, {"fellBackFrom": "gone"}):
            with self.assertRaises(enterprise_acp.ModelRouteError):
                self.environment({**self.llm, **change})

    def test_only_explicit_local_full_grants_can_launch(self):
        for value, local, mode in [(None, True, "full"), (None, False, "work"),
                                   ({**self.policy, "mode": "readonly"}, True, "work"),
                                   ({**self.policy, "mode": "standard"}, True, "work"),
                                   (self.policy, False, "work"), (self.policy, True, "plan")]:
            with self.assertRaises(access_policy.UnsupportedPolicyError):
                access_policy.prepare_turn("freehand", value, self.ws, local_dialogue=local, mode=mode)
        self.assertEqual(access_policy.prepare_turn("freehand", self.policy, self.ws, local_dialogue=True,
                                                   mode="work"), self.policy)
        for change in [{"eventDestination": "hub"}, {"conversationMode": "goal"}, {"accessPolicy": None}]:
            with patch.dict(local_base._RUNS, {"synthetic": {**self.run_state, **change}}), \
                    self.assertRaises(access_policy.UnsupportedPolicyError):
                access_broker.attach("synthetic", {"accessPolicy": self.policy}, {})

    def test_bridge_rejects_missing_channel_and_unverified_versions(self):
        with patch.dict(os.environ, SODUWORK_APPROVAL_CHANNEL=""):
            bridge = acp_bridge.AcpBridge([], self.ws, "freehand", "workspace")
        with patch.object(bridge, "start") as launch, self.assertRaises(acp_bridge.BridgeError):
            bridge.run("never sent")
        launch.assert_not_called()
        bridge.initialize_only = True
        with patch.object(bridge, "start"), patch.object(bridge, "request", return_value={
                "protocolVersion": 1, "agentInfo": {"name": "freehand", "version": "unknown"}
        }), self.assertRaises(acp_bridge.BridgeError):
            bridge.run("")

    def test_not_an_execution_or_scheduling_target(self):
        from app.services import (agent_route_selection, ai_exec, ai_local, ai_remote, cloud_environments,
                                  plugin_route_contracts, schedule_conversations, workflow_route_policy)
        self.assertFalse(ai_local.configured({"local_cli": "freehand"}))
        self.assertFalse(ai_local.default_assignee({"local_cli": "freehand"}))
        self.assertNotIn("local:freehand", ai_exec.LOCAL_AGENT_KINDS)
        self.assertFalse(ai_remote._active_agent("freehand"))
        self.assertNotIn("local:freehand", [item["key"] for item in ai_exec.agent_kinds()])
        self.assertFalse(schedule_conversations._adapter_id("freehand"))
        self.assertNotIn("freehand", [item["id"] for item in cloud_environments._available_agents([{"key": "freehand"}])])
        self.assertFalse(plugin_route_contracts.valid_agent_kind("local:freehand"))
        with self.assertRaises(ValueError):
            workflow_route_policy.execution_preferences({"agentKind": "local:freehand"})
        with patch.object(ai_exec, "resolve_kind", side_effect=AssertionError("unsafe fallback")):
            self.assertFalse(agent_route_selection.resolve_sync({}, "local:freehand")["ok"])

    def test_management_probe_never_prompts_or_sends_credentials(self):
        from app.services import agent_setup
        with patch.object(agent_setup, "_bin_of", return_value="fake"), \
                patch.object(agent_setup, "_acp_install_issue", return_value="") as probe, \
                patch.object(agent_setup, "_stream", side_effect=AssertionError("no turn")), \
                patch.object(agent_setup, "_save_probe") as save, patch.object(agent_setup, "_done"):
            agent_setup._run_probe_once("isolated", "freehand", self.llm)
        probe.assert_called_once_with("isolated", "freehand", "fake")
        self.assertIn("未调用模型", save.call_args.args[1]["detail"])

    def test_hub_cannot_reuse_a_local_grant(self):
        import asyncio
        from runner_main import Runner
        runner = Runner.__new__(Runner)
        with patch.dict(local_base._RUNS, {"granted": self.run_state, "other": {"cli": "pi"}}):
            for payload in ({"op": "job.dispatch", "cli": "freehand"},
                            {"op": "job.comment", "ref": "granted"},
                            {"op": "job.comment", "ref": "other", "executionSelection": {"agentId": "freehand"}},
                            {"op": "job.comment", "ref": "other", "cfg": {"_executionSelection": {"agentId": "freehand"}}}):
                self.assertEqual(asyncio.run(runner._job(payload))["code"], "ACCESS_POLICY_UNSUPPORTED")

    @unittest.skipUnless(os.getenv("SODUWORK_TEST_FREEHAND_BIN") and sys.platform in {"linux", "darwin"},
                         "opt-in installed FreeHand 0.1.5 and loopback-only synthetic model")
    def test_real_acp(self):
        exe = os.environ["SODUWORK_TEST_FREEHAND_BIN"]
        requests = []

        class Gateway(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append((self.path, self.headers.get("Authorization"), packet["model"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                response = {"choices": [{"index": 0, "delta": {"role": "assistant", "content": "fixture-verified"},
                                         "finish_reason": "stop"}]}
                self.wfile.write(("data: " + json.dumps(response) + "\n\ndata: [DONE]\n\n").encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), Gateway)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        base = "http://127.0.0.1:%s/v1" % server.server_port

        def launch(cfg, env, session="", handshake=False):
            action = "resume" if session else "start"
            args = self.profile[action](session, "work", self.ws, cfg)
            argv = local_base._command_argv(exe, args, self.ws, cfg, self.profile)
            if handshake:
                argv.insert(argv.index("--"), "--initialize-only")
            self.assertNotIn(self.llm["key"], str(argv))
            result = subprocess.run(argv, cwd=self.ws, env=env, text=True, capture_output=True,
                                    input="" if handshake else "fixture", timeout=40)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertNotIn(self.llm["key"], result.stdout + result.stderr)
            if handshake:
                return ""
            self.assertIn("fixture-verified", result.stdout)
            return next(row["sessionID"] for row in map(json.loads, result.stdout.splitlines())
                        if row.get("type") == "session")

        launch({}, local_base._env_for(self.profile, {}, require_model=False, runtime_root=self.root), handshake=True)
        self.assertFalse(requests)
        with patch.dict(local_base._RUNS, {"synthetic": self.run_state}), patch.object(local_base, "_save_meta"):
            for llm in [{**self.llm, "base": base}, {"base": base, "model": "device", "key": "", "localOnly": True}]:
                cfg = {"llm": llm, "local_cli": "freehand", "accessPolicy": self.policy}
                session = ""
                for _ in range(2):
                    env = self.environment(llm)
                    access_broker.attach("synthetic", cfg, env)
                    try:
                        sid = launch(cfg, env, session)
                        self.assertEqual(session or sid, sid)
                        session = sid
                    finally:
                        access_broker.close("synthetic")
        self.assertEqual(requests, [("/v1/chat/completions", "Bearer " + self.llm["key"], self.llm["model"])] * 2
                         + [("/v1/chat/completions", None, "device")] * 2)
