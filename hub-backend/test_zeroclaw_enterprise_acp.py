"""ZeroClaw receives its assigned model and turn permissions through a scoped environment."""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import tomllib
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from app.services import acp_bridge, enterprise_acp, local_dialogue_outcome, local_turn_outcome, zeroclaw_enterprise


class ZeroClawAccessTests(unittest.TestCase):
    risk = "ZEROCLAW_risk_profiles__default__"
    provider = "ZEROCLAW_providers__models__custom__soduwork__"

    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.env = {"PATH": "keep", "ZEROCLAW_API_KEY": "foreign", "ZeroClaw_Autonomy__Level": "full"}
        enterprise_acp.configure("zeroclaw", self.env, {
            "base": "http://127.0.0.1:65432/v1", "model": "fixture", "key": "fixture-secret",
        }, root.name, "same-session")

    def test_unattended_managed_probe_has_no_native_or_host_writes(self):
        with patch.dict(os.environ, self.env, clear=True):
            bridge = acp_bridge.AcpBridge([], self.env["HOME"], "zeroclaw", "workspace", allow_terminal=True)
            with (patch.object(acp_bridge.subprocess, "Popen", side_effect=OSError) as spawn,
                  self.assertRaises(acp_bridge.BridgeError)):
                bridge.start()
            child = spawn.call_args.kwargs["env"]
            self.assertEqual(child[self.risk + "level"], "readonly")
            self.assertNotIn("shell", json.loads(child[self.risk + "allowed_tools"]))
            self.assertFalse(bridge._client_capabilities()["fs"]["writeTextFile"])
            self.assertFalse(bridge.allow_terminal)
            bridge.close()

    def test_each_process_gets_its_own_risk_profile_with_shared_session_storage(self):
        config = Path(self.env["HOME"]) / "config.toml"
        before = config.read_bytes()
        self.assertNotIn(b"fixture-secret", before)
        self.assertNotIn("ZEROCLAW_API_KEY", self.env)
        self.assertNotIn("ZeroClaw_Autonomy__Level", self.env)
        child = self.env.copy()
        child.update({"ZEROCLAW_AGENTS__SODUWORK__RISK_PROFILE": "foreign",
                      "zeroclaw_risk_profiles__default__auto_approve": '["shell"]'})
        readers = ["file_read", "glob_search", "content_search"]
        writers = ["file_write", "file_edit", "shell"]
        for mode, expected in (("full", "full"), ("readonly", "readonly"), ("standard", "supervised"),
                               ("readonly", "readonly"), ("full", "full")):
            with self.subTest(mode=mode):
                zeroclaw_enterprise.configure_access(child, mode)
                self.assertEqual(child[self.risk + "level"], expected)
                self.assertEqual(child[self.risk + "workspace_only"], "true")
                self.assertEqual(child["PATH"], "keep")
                self.assertEqual(child[self.provider + "api_key"], "fixture-secret")
                self.assertEqual(child["ZEROCLAW_DATA_DIR"], self.env["ZEROCLAW_DATA_DIR"])
                self.assertEqual(child["ZEROCLAW_CONFIG_DIR"], self.env["ZEROCLAW_CONFIG_DIR"])
                self.assertNotIn("foreign", child.values())
                self.assertNotIn("zeroclaw_risk_profiles__default__auto_approve", child)
                self.assertNotIn(self.risk + "level", self.env)
                self.assertEqual(config.read_bytes(), before)
                if mode == "full":
                    self.assertNotIn(self.risk + "allowed_tools", child)
                else:
                    self.assertEqual(json.loads(child[self.risk + "allowed_tools"]),
                                     readers if mode == "readonly" else readers + writers)
                if mode == "readonly":
                    self.assertEqual(child[self.risk + "allowed_commands"], "[]")
                else:
                    self.assertNotIn(self.risk + "allowed_commands", child)
                if mode == "standard":
                    self.assertEqual(json.loads(child[self.risk + "always_ask"]), writers)
                else:
                    self.assertNotIn(self.risk + "always_ask", child)

    def test_reject_unknown_modes_and_unmanaged_configs(self):
        for mode in ("", "legacy", "bypass", "FULL"):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "ACCESS_POLICY_UNSUPPORTED"):
                zeroclaw_enterprise.configure_access(self.env.copy(), mode)
        for key in ("ZEROCLAW_CONFIG_DIR", "ZEROCLAW_DATA_DIR", self.provider + "uri", self.provider + "model"):
            child = self.env.copy()
            del child[key]
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "ACCESS_POLICY_UNSUPPORTED"):
                zeroclaw_enterprise.configure_access(child, "readonly")
        other = {**self.env, "ZEROCLAW_CONFIG_DIR": str(Path(self.env["HOME"]) / "foreign")}
        with self.assertRaisesRegex(ValueError, "ACCESS_POLICY_UNSUPPORTED"):
            zeroclaw_enterprise.configure_access(other, "full")

    def test_keyless_route_and_windows_folding_keep_one_canonical_value(self):
        folded = {k.upper(): v for k, v in self.env.items() if k != self.provider + "api_key"}
        folded[(self.risk + "level").upper()] = "full"
        folded["ZeroClaw_risk_profiles__default__level"] = "full"
        zeroclaw_enterprise.restore_windows_provider_names(folded)
        zeroclaw_enterprise.configure_access(folded, "readonly")
        self.assertEqual(folded[self.risk + "level"], "readonly")
        self.assertNotIn(self.provider + "api_key", folded)
        self.assertEqual(folded[self.provider + "model"], "fixture")
        self.assertEqual(len({k.upper() for k in folded}), len(folded))


class ZeroClawRouteTests(unittest.TestCase):
    def test_managed_window_reaches_provider_and_runtime_after_a_tool_call(self):
        # Without context_window, the 0.9 ACP preflight can reject a second
        # model call after a tool result even on a 128k route.
        with TemporaryDirectory() as root:
            env = {}
            route = {"model": "private-model", "base": "http://127.0.0.1:65432/v1", "key": "",
                     "localOnly": True, "ctxWindow": 128000, "maxOutputTokens": 16384}
            enterprise_acp.configure("zeroclaw", env, route, root, "same-session")
            path = Path(env["HOME"]) / "config.toml"
            config = tomllib.loads(path.read_text(encoding="utf-8"))
            provider = config["providers"]["models"]["custom"]["soduwork"]
            runtime = config["runtime_profiles"]["default"]
            self.assertEqual(provider["context_window"], 128000)
            self.assertEqual(provider["max_tokens"], 16384)
            self.assertGreater(runtime["max_context_tokens"], 32000)
            self.assertLessEqual(runtime["max_context_tokens"] + provider["max_tokens"], 128000)
            self.assertEqual(runtime["max_tool_result_chars"], 50000)
            self.assertNotIn("replay_assistant_reasoning", provider)

            # Changing model limits doesn't change route identity or resurrect
            # the previous, larger window inside a resumed session.
            route.update(ctxWindow=16384, maxOutputTokens=4096)
            enterprise_acp.configure("zeroclaw", env, route, root, "same-session")
            self.assertEqual(Path(env["HOME"]), path.parent)
            config = tomllib.loads(path.read_text(encoding="utf-8"))
            provider = config["providers"]["models"]["custom"]["soduwork"]
            runtime = config["runtime_profiles"]["default"]
            self.assertEqual(provider["context_window"], 16384)
            self.assertEqual(provider["max_tokens"], 4096)
            self.assertLessEqual(runtime["max_context_tokens"], 12288)
            self.assertTrue(0 < runtime["max_tool_result_chars"] < runtime["max_context_tokens"])

    def test_incomplete_and_small_routes_leave_space_for_input(self):
        with TemporaryDirectory() as root:
            for settings, window in (({}, 128000), ({"contextWindow": 8192}, 8192),
                                     ({"advertisedContextWindow": "64000"}, 64000)):
                with self.subTest(settings=settings):
                    env = {}
                    enterprise_acp.configure("zeroclaw", env, {
                        "model": "fixture", "base": "http://127.0.0.1:65432/v1",
                        "key": "fixture", "maxOutputTokens": "invalid", **settings,
                    }, root, "managed")
                    config = tomllib.loads((Path(env["HOME"]) / "config.toml").read_text(encoding="utf-8"))
                    provider = config["providers"]["models"]["custom"]["soduwork"]
                    self.assertEqual(provider["context_window"], window)
                    self.assertEqual(provider["max_tokens"], min(16384, window // 2))
                    self.assertGreater(config["runtime_profiles"]["default"]["max_context_tokens"], 0)

    def test_scoped_route_and_dispatchable_agent(self):
        prefix = "ZEROCLAW_providers__models__custom__soduwork__"
        host = {"PATH": "os-path", "ZEROCLAW_CONFIG_DIR": "foreign",
                prefix + "api_key": "foreign", "OPENAI_API_KEY": "foreign"}
        llm = {"base": "http://127.0.0.1:65432/v1", "model": 'team/"chat"', "key": "scoped-value"}
        with TemporaryDirectory() as root:
            env = enterprise_acp.isolated_environment(host, "zeroclaw")
            enterprise_acp.configure("zeroclaw", env, llm, root, "job-1")
            home = Path(env["ZEROCLAW_CONFIG_DIR"])
            self.assertEqual(home, Path(env["HOME"]))
            self.assertEqual(env["ZEROCLAW_DATA_DIR"], str(home / "data"))
            self.assertEqual(env[prefix + "uri"], llm["base"])
            self.assertEqual(env[prefix + "model"], llm["model"])
            self.assertEqual(env[prefix + "api_key"], llm["key"])
            self.assertNotIn("OPENAI_API_KEY", env)
            raw = (home / "config.toml").read_text(encoding="utf-8")
            for value in llm.values():
                self.assertNotIn(value, raw)
            config = tomllib.loads(raw)
            self.assertEqual(config["schema_version"], 4)
            self.assertEqual(list(config["agents"]), ["soduwork"])
            agent = config["agents"]["soduwork"]
            self.assertTrue(agent["enabled"])
            self.assertEqual(agent["model_provider"], "custom.soduwork")
            self.assertIn("soduwork", config["providers"]["models"]["custom"])
            self.assertIn(agent["risk_profile"], config["risk_profiles"])
            self.assertIn(agent["runtime_profile"], config["runtime_profiles"])
            self.assertTrue(config["providers"]["models"]["custom"]["soduwork"]["native_tools"])
            self.assertTrue(config["runtime_profiles"]["default"]["strict_tool_parsing"])

    def test_provider_without_function_calls_keeps_the_text_dispatcher(self):
        with TemporaryDirectory() as root:
            env = {}
            enterprise_acp.configure("zeroclaw", env, {
                "base": "http://127.0.0.1:65432/v1", "model": "text", "key": "fixture",
                "capabilityProfile": {"toolCalling": {"state": "unsupported"}},
            }, root, "text-only")
            config = tomllib.loads((Path(env["HOME"]) / "config.toml").read_text(encoding="utf-8"))
            self.assertFalse(config["providers"]["models"]["custom"]["soduwork"].get("native_tools"))
            self.assertFalse(config["runtime_profiles"]["default"].get("strict_tool_parsing"))

    @unittest.skipUnless(os.name == "nt", "Windows folds inherited Python environment names")
    def test_windows_bridge_preserves_case_sensitive_provider_names_for_the_cli(self):
        from app.services.acp_bridge import AcpBridge, BridgeError
        prefix = "ZEROCLAW_providers__models__custom__soduwork__"
        with TemporaryDirectory() as root:
            for private in (False, True):
                llm = {"model": "device" if private else "enterprise", "base": "http://127.0.0.1:65432/v1",
                       "key": "" if private else "fixture-key", "localOnly": private}
                route = enterprise_acp.isolated_environment(os.environ, "zeroclaw")
                enterprise_acp.configure("zeroclaw", route, llm, root, "turn")
                bridge = AcpBridge(["fixture"], root, "zeroclaw", "workspace")
                with (patch.dict(os.environ, route, clear=True),
                      patch("app.services.acp_bridge.subprocess.Popen", side_effect=OSError("capture")) as spawn):
                    self.assertNotIn(prefix + "model", os.environ.copy())
                    with self.assertRaises(BridgeError):
                        bridge.start()
                child = spawn.call_args.kwargs["env"]
                self.assertEqual(child.get(prefix + "model"), llm["model"])
                self.assertEqual(child.get(prefix + "uri"), llm["base"])
                self.assertEqual(child.get(prefix + "api_key"), llm["key"] or None)
                self.assertFalse(any(name.startswith(prefix.upper()) for name in child))

    def test_keyless_route_drops_previous_key(self):
        credential = "ZEROCLAW_providers__models__custom__soduwork__api_key"
        with TemporaryDirectory() as root:
            env = {credential: "previous-key"}
            enterprise_acp.configure("zeroclaw", env, {
                "base": "http://127.0.0.1:65432/v1", "model": "anonymous", "key": "", "localOnly": True,
            }, root, "local-job")
            self.assertNotIn(credential, env)
            self.assertNotIn("api_key", (Path(env["HOME"]) / "config.toml").read_text(encoding="utf-8"))


class ZeroClawTurnTests(unittest.TestCase):
    draft = "\n```\nPRIVATE_DRAFT\nL1 `a`\nL2 `b`\nL3 `c`"

    def turn(self, answer, *, approval=False, continuation=None, tool_result="", tool="file_write",
             thought="notes\n```", agent="zeroclaw", delivery="", corrected_path=""):
        with TemporaryDirectory() as root:
            bridge = acp_bridge.AcpBridge([], root, agent, "workspace")
            if delivery:
                bridge.expected_chat_file = "txt"
                bridge.delivery_workspace_key = delivery
            prompts, events = [], []

            def update(kind, **data):
                bridge._incoming({"method": "session/update", "params": {
                    "sessionId": "fixture", "update": {"sessionUpdate": kind, **data}}})

            def request(method, params):
                if method == "initialize":
                    return {"protocolVersion": 1, "agentInfo": {"name": "zeroclaw-acp", "version": "0.9.0"}}
                if method == "session/new":
                    return {"sessionId": "fixture"}
                self.assertEqual(method, "session/prompt")
                self.assertEqual(params["sessionId"], "fixture")
                prompts.append(params["prompt"])
                self.assertLessEqual(len(prompts), 2)
                if tool_result:
                    update("tool_call", toolCallId="one", name=tool, title=tool, status="pending",
                           rawInput={"path": str(Path(root, "a.txt"))})
                    update("tool_call_update", toolCallId="one", name=tool, status="completed",
                           rawOutput=tool_result, content={"type": "text", "text": tool_result})
                    if corrected_path:
                        update("tool_call", toolCallId="two", name=tool, title=tool, status="pending",
                               rawInput={"path": corrected_path})
                        receipt = ("Edited " + corrected_path + ": replaced 1 occurrence (2 bytes)"
                                   if tool == "file_edit" else "Written 2 bytes to " + corrected_path)
                        update("tool_call_update", toolCallId="two", name=tool, status="completed",
                               rawOutput=receipt)
                if len(prompts) > 1 and continuation is None:
                    return {"stopReason": "end_turn"}
                for char in thought:
                    update("agent_thought_chunk", content={"type": "text", "text": char})
                for char in (answer if len(prompts) == 1 else continuation or ""):
                    update("agent_message_chunk", content={"type": "text", "text": char})
                return {"stopReason": "end_turn"}

            if approval:
                bridge.access.channel = {"token": "fixture"}
                bridge.access.mode = "standard"
            control = Mock(return_value={"continue": approval})
            with (patch.object(bridge, "start"), patch.object(bridge, "request", side_effect=request),
                  patch.object(bridge.access, "apply"), patch.object(bridge.access, "call", control),
                  patch.object(acp_bridge, "_emit", side_effect=events.append)):
                try:
                    result = bridge.run("Make a small example.")
                except acp_bridge.BridgeError as exc:
                    result = str(exc)
            text = "".join(e["part"]["text"] for e in events if e.get("type") == "text")
            receipts = [e for e in events if e.get("type") == "tool_execution_end"]
            terminal = {}
            for event in events:
                local_turn_outcome.observe(agent, event, terminal)
            if terminal.get("dialogueAnswerMissing"):
                result = local_dialogue_outcome.failure(
                    {"conversationMode": "adaptive", "turnStartSeq": 0}, terminal)["kind"]
            return result, text, prompts, receipts

    def test_split_draft_is_not_streamed_or_saved_as_the_answer(self):
        result, text, prompts, _ = self.turn(self.draft, approval=True, continuation="Done.")
        self.assertEqual((result, text, len(prompts)), (0, "Done.", 2))
        self.assertNotIn("Make a small example.", str(prompts[1]))

    def test_unapproved_or_repeated_draft_is_not_a_success(self):
        for approval, continuation in [(False, None), (True, self.draft), (True, None)]:
            result, text, prompts, _ = self.turn(self.draft, approval=approval, continuation=continuation)
            self.assertEqual(result, "execution_incomplete")
            self.assertEqual(text, "")
            self.assertEqual(len(prompts), 2 if approval else 1)

    def test_delivery_destination_is_relative_and_survives_one_continuation(self):
        draft = "\r\n```\r\nL11 `a`\r\nL12 `b`\r\nL13 `c`"
        key = str(uuid4())
        result, text, prompts, _ = self.turn(draft, approval=True, continuation="Hello", delivery=key)
        self.assertEqual((result, text, len(prompts)), (0, "Hello", 2))
        hint = prompts[0][-1]["text"]
        self.assertIn(f".soduwork-drafts/{key}/", hint)
        self.assertNotIn("absolute paths", hint)
        self.assertEqual(hint, prompts[1][-1]["text"])

    def test_valid_code_ordinary_text_and_other_adapters_are_preserved(self):
        for answer, options in [(self.draft.strip() + "\n```", {}), ("Hello", {}),
                                (self.draft, {"thought": "regular thought"}),
                                (self.draft, {"agent": "amp"})]:
            result, text, prompts, _ = self.turn(answer, **options)
            self.assertEqual((result, text, len(prompts)), (0, answer, 1))

    def test_native_write_failures_override_completed_and_never_retry(self):
        for message in ("Denied by user. The operator was asked to approve 'file_write' and declined.",
                        "Error: Path blocked by security policy: absolute"):
            result, text, prompts, receipts = self.turn("OK", tool_result=message, approval=True, thought="")
            self.assertTrue(receipts[0]["isError"])
            self.assertNotEqual(result, 0)
            self.assertEqual(text, "")
            self.assertEqual(len(prompts), 1)

    def test_only_a_successful_write_to_the_same_target_resolves_a_path_error(self):
        for path in ("a.txt", "b.txt"):
            result, text, prompts, receipts = self.turn(
                "Done.", tool_result="Error: Path blocked by security policy: absolute", corrected_path=path)
            self.assertEqual([row["isError"] for row in receipts], [True, False])
            self.assertEqual(len(prompts), 1)
            self.assertEqual(result == 0, path == "a.txt")
            self.assertEqual(text, "Done." if path == "a.txt" else "")

    def test_file_contents_are_not_interpreted_as_tool_failures(self):
        for tool, output in [("file_read", "Error: test"), ("file_write", "Written 2 bytes to a.txt"),
                             ("shell", "Denied by user. The operator was asked to approve 'shell' and declined."),
                             ("shell", "Error: Path blocked by security policy: absolute")]:
            result, text, prompts, receipts = self.turn("Done.", tool=tool, tool_result=output)
            self.assertFalse(receipts[0]["isError"])
            self.assertEqual((result, text, len(prompts)), (0, "Done.", 1))

    def test_denied_edit_cannot_claim_success_or_trigger_an_automatic_retry(self):
        message = "Denied by user. The operator was asked to approve 'file_edit' and declined."
        result, text, prompts, receipts = self.turn(
            "Done.", tool="file_edit", tool_result=message, approval=True, thought="")
        self.assertTrue(receipts[0]["isError"])
        self.assertNotEqual(result, 0)
        self.assertEqual((text, len(prompts)), ("", 1))

    def test_edit_failure_clears_only_on_success_for_the_same_target(self):
        for path in ("a.txt", "b.txt"):
            with self.subTest(path=path):
                result, text, prompts, receipts = self.turn(
                    "Done.", tool="file_edit", tool_result="Error: no matching text", corrected_path=path)
                self.assertEqual([row["isError"] for row in receipts], [True, False])
                self.assertEqual(len(prompts), 1)
                self.assertEqual(result == 0, path == "a.txt")
                self.assertEqual(text, "Done." if path == "a.txt" else "")
