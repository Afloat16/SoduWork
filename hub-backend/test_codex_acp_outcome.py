"""Codex ACP failures must not become successful turns or replay user work."""
import asyncio
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import struct
import tempfile
import zlib
from types import SimpleNamespace
import unittest
from uuid import uuid4
from unittest.mock import patch
import zlib

from app.services import acp_bridge as bridge, codex_acp_outcome as outcome, codex_background_history, codex_image_history, runner_sources


_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgMvoAAAF2AS0I82MqAAAAAElFTkSuQmCC"


_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgMvoAAAF2AS0I82MqAAAAAElFTkSuQmCC"


def prompt_result(item, version=1):
    return {"stopReason": "end_turn", "_meta": {"jetbrains": {"air": {
        "version": version, "sessionFailure": item,
    }}}}


class CodexAcpOutcomeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="soduwork-codex-outcome-")
        self.addCleanup(self.temp.cleanup)
        environment = patch.dict(os.environ, {
            "SODUWORK_APPROVAL_CHANNEL": "", bridge.runtime_images.ENV_KEY: "",
        })
        environment.start()
        self.addCleanup(environment.stop)

    def fixture(self, agent, result):
        acp = bridge.AcpBridge([], self.temp.name, agent, "readonly", session_id="retained-session")
        prompts = []

        def request(method, params):
            if method == "initialize":
                capabilities = params["clientCapabilities"]
                self.assertEqual(capabilities["_meta"], outcome.capabilities(agent)["_meta"])
                self.assertTrue(capabilities["auth"]["_meta"]["gateway"])
                self.assertFalse(capabilities["fs"]["writeTextFile"])
                self.assertFalse(capabilities["terminal"])
                return {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}
            self.assertEqual(params["sessionId"], "retained-session")
            if method == "session/load":
                return {}
            self.assertEqual(method, "session/prompt")
            prompts.append(params["prompt"][0]["text"])
            self.assertEqual(len(prompts), 1, "A failed Codex turn must not be replayed automatically")
            return result

        return acp, request, prompts

    def test_only_codex_agents_advertise_the_supported_failure_extension(self):
        expected = {"_meta": {"terminal_output_delta": True,
                              "jetbrains": {"air": {"version": 1, "capabilities": ["sessionFailure"]}}}}
        for agent in ("codex", "codex-harness"):
            self.assertEqual(outcome.capabilities(agent), expected)
            changed = outcome.capabilities(agent)
            changed["_meta"]["jetbrains"]["air"]["capabilities"].append("unimplemented")
            self.assertEqual(outcome.capabilities(agent), expected)
        for agent in ("qwen", "kimi", "opencode", "dsh", "acp", "codex-other"):
            self.assertEqual(outcome.capabilities(agent), {})
            self.assertEqual(outcome.failure(agent, prompt_result({"severity": "error", "title": "foreign"})), "")

    def test_terminal_errors_keep_bounded_diagnostics_and_have_a_missing_title_fallback(self):
        for agent in ("codex", "codex-harness"):
            self.assertEqual(outcome.failure(agent, prompt_result({"severity": "error", "title": "  Provider rejected request  "})),
                             "Provider rejected request")
            for title in (None, "", " \n", {}, 17):
                message = outcome.failure(agent, prompt_result({"severity": "error", "title": title}))
                self.assertIn("执行失败", message)
            message = outcome.failure(agent, prompt_result({"severity": "error", "title": "x" * 3000}))
            self.assertEqual(len(message), 2000)
            self.assertTrue(message.endswith("…"))

    def test_typed_failure_with_invalid_shape_version_or_severity_fails_closed(self):
        for version in (None, True, "1", 0, 2):
            with self.subTest(version=version):
                self.assertIn("失败信息无效", outcome.failure("codex", prompt_result({"severity": "error"}, version)))
        for item in (None, False, [], "failure", {}, {"severity": "unknown"}, {"severity": None}):
            with self.subTest(item=item):
                self.assertIn("失败信息无效", outcome.failure("codex-harness", prompt_result(item)))

    def test_warning_and_absent_failure_do_not_override_success(self):
        for result in (prompt_result({"severity": "warning", "title": "A recovered retry"}), {},
                       {"stopReason": "end_turn", "_meta": {"quota": {"token_count": 3}}},
                       {"_meta": {"jetbrains": {"air": {"version": 1, "other": "value"}}}}):
            self.assertEqual(outcome.failure("codex", result), "")

    def test_real_bridge_rejects_terminal_failures_before_permission_settlement(self):
        for agent in ("codex", "codex-harness"):
            for item in ({"severity": "error", "title": "Synthetic provider failure"}, None):
                with self.subTest(agent=agent, item=item):
                    acp, request, prompts = self.fixture(agent, prompt_result(item))
                    with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                            patch.object(acp.access, "apply"), patch.object(bridge, "_emit"), \
                            patch.object(acp.transition, "complete", wraps=acp.transition.complete) as complete:
                        with self.assertRaises(bridge.BridgeError):
                            acp.run("Original synthetic task")
                    self.assertEqual(prompts, ["Original synthetic task"])
                    complete.assert_not_called()

    def test_warning_and_success_preserve_one_prompt_and_the_saved_session(self):
        for agent in ("codex", "codex-harness"):
            for result in ({"stopReason": "end_turn"}, prompt_result({"severity": "warning", "title": "Recovered"})):
                with self.subTest(agent=agent, result=result):
                    acp, request, prompts = self.fixture(agent, result)
                    with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                            patch.object(acp.access, "apply"), patch.object(bridge, "_emit"):
                        self.assertEqual(acp.run("Original synthetic task"), 0)
                    self.assertEqual(prompts, ["Original synthetic task"])
                    self.assertEqual(acp.session_id, "retained-session")

    def test_main_emits_the_real_failure_once_and_closes_without_retry(self):
        for agent in ("codex", "codex-harness"):
            with self.subTest(agent=agent):
                acp, request, prompts = self.fixture(agent, prompt_result({"severity": "error", "title": "Synthetic provider failure"}))
                args = SimpleNamespace(agent=["fixture"], cwd=self.temp.name, agent_name=agent,
                                       permission="readonly", session="retained-session", terminal=False)
                output = io.StringIO()
                with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                        patch.object(acp.access, "apply"), patch.object(bridge, "_parse", return_value=args), \
                        patch.object(bridge, "_utf8_stdio"), patch.object(bridge, "AcpBridge", return_value=acp), \
                        patch.object(bridge.sys, "stdin", io.StringIO("Original synthetic task")), \
                        patch.object(bridge.sys, "stdout", output), patch.object(acp, "close", wraps=acp.close) as close:
                    self.assertEqual(bridge.main(), 2)
                events = [json.loads(line) for line in output.getvalue().splitlines()]
                self.assertEqual([event["error"] for event in events if event.get("error")],
                                 [{"name": "AcpBridgeError", "message": "Synthetic provider failure"}])
                self.assertEqual(prompts, ["Original synthetic task"])
                close.assert_called_once_with()

    def test_cleanup_failure_is_one_diagnostic_and_keeps_the_primary_outcome(self):
        rejection = "The 'fixture' model is not supported when using Codex with a ChatGPT account."
        cleanup = "ACP cleanup failed: [Errno 1] Operation not permitted"
        for result, primary in (({"stopReason": "end_turn"}, []), (
                prompt_result({"severity": "error", "title": rejection}),
                [{"name": "AcpBridgeError", "message": rejection}])):
            with self.subTest(rejected=bool(primary)):
                acp, request, prompts = self.fixture("codex", result)
                args = SimpleNamespace(agent=["fixture"], cwd=self.temp.name, agent_name="codex",
                                       permission="readonly", session="retained-session", terminal=False)
                stdout, stderr = io.StringIO(), io.StringIO()
                with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                        patch.object(acp.access, "apply"), patch.object(bridge, "_parse", return_value=args), \
                        patch.object(bridge, "_utf8_stdio"), patch.object(bridge, "AcpBridge", return_value=acp), \
                        patch.object(bridge.sys, "stdin", io.StringIO("Synthetic turn")), \
                        patch.object(bridge.sys, "stdout", stdout), patch.object(bridge.sys, "stderr", stderr), \
                        patch.object(acp, "close", side_effect=bridge.BridgeError(cleanup)) as close:
                    self.assertEqual(bridge.main(), 2)
                events = [json.loads(line) for line in stdout.getvalue().splitlines()]
                self.assertEqual([event["error"] for event in events if "error" in event],
                                 [*primary, {"name": "AcpCleanupError", "message": cleanup}])
                self.assertEqual(stderr.getvalue(), "")
                self.assertEqual(prompts, ["Synthetic turn"])
                close.assert_called_once_with()

    def test_runner_source_closure_includes_the_typed_failure_parser(self):
        backend = Path(__file__).resolve().parent
        sources = runner_sources.build_inputs(backend, backend.parent)
        self.assertIn(Path(outcome.__file__), sources)
        self.assertIn(Path(codex_image_history.__file__), sources)

    @staticmethod
    def native_update(acp, update):
        acp._incoming({"method": "session/update", "params": {"sessionId": acp.session_id, "update": update}})

    def test_native_generated_image_becomes_a_real_workspace_artifact_once(self):
        from app.services import local_artifacts
        for agent in ("codex", "codex-harness"):
            with self.subTest(agent=agent):
                work = Path(self.temp.name, agent)
                work.mkdir()
                acp = bridge.AcpBridge([], str(work), agent, "workspace", session_id="thread")
                acp.prompt_active = True
                events = []
                state = {"ws": str(work), "seen": local_artifacts._snapshot(str(work))}
                update = tool_update("call", status="completed", rawOutput={"result": _PNG},
                    content=[{"type": "content", "content": {"type": "image", "data": _PNG, "mimeType": "image/png"}}])
                with patch.object(bridge, "_emit", events.append):
                    self.native_update(acp, tool_update("call", sessionUpdate="tool_call", title="Image generation",
                                            kind="other", rawInput={"id": "call"}))
                    self.native_update(acp, update)
                    self.native_update(acp, update)
                entries = local_artifacts._fresh_entries(state)
                self.assertEqual(len(entries), 1)
                path = Path(local_artifacts._safe_work_file(state, entries[0][0]))
                self.assertEqual(path.read_bytes(), base64.b64decode(_PNG))
                self.assertFalse(events[-1]["isError"])
                self.assertIn(path.name, events[-1]["result"])
                self.assertNotIn(_PNG, json.dumps(events))
                self.assertIn(Path(bridge.codex_generated_image.__file__), runner_sources.build_inputs(
                    Path(__file__).resolve().parent, Path(__file__).resolve().parent.parent))

    def test_description_after_a_native_drawing_gets_a_link_in_the_desktop_draft(self):
        home = Path(self.temp.name).resolve()
        receipt = home / "generated_images/session/painting.png"
        receipt.parent.mkdir(parents=True)
        receipt.write_bytes(base64.b64decode(_PNG))
        with tempfile.TemporaryDirectory() as temp:
            work = Path(temp).resolve()
            acp = bridge.AcpBridge([], str(work), "codex", "workspace")
            acp.delivery_workspace_key = str(uuid4())
            acp.expected_chat_file = "image"
            events, prompts = [], []

            def request(method, params):
                if method == "initialize":
                    return {"protocolVersion": 1}
                if method == "session/new":
                    return {"sessionId": "session"}
                self.assertEqual(method, "session/prompt")
                prompts.append(params["prompt"])
                self.native_update(acp, tool_update("painting", sessionUpdate="tool_call", title="Image generation",
                    kind="other", rawInput={"id": "painting"}))
                self.native_update(acp, tool_update("painting", status="completed", rawOutput={"savedPath": str(receipt)}))
                self.native_update(acp, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Moonrise."}})
                return {"stopReason": "end_turn"}

            with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                    patch.dict(os.environ, {"CODEX_HOME": str(home)}), patch.object(bridge, "_emit", events.append):
                self.assertEqual(acp.run("Draw a moonrise"), 0)
            self.assertEqual(len(prompts), 1)
            draft = work / ".soduwork-drafts" / acp.delivery_workspace_key
            saved, = draft.glob("*.png")
            self.assertEqual(saved.read_bytes(), receipt.read_bytes())
            self.assertEqual(events[-1]["part"]["text"], f"[{saved.name}]({saved.name})")

    def test_description_does_not_link_replaced_native_image(self):
        work = Path(self.temp.name).resolve()
        acp = bridge.AcpBridge([], str(work), "codex", "workspace")
        acp.expected_chat_file = "image"
        original = base64.b64decode(_PNG)
        pixels = zlib.compress(b"\0\xff\x80\x40")
        body = b"IDAT" + pixels
        replacement = (original[:33] + struct.pack(">I", len(pixels)) + body
                       + struct.pack(">I", zlib.crc32(body)) + original[-12:])
        self.assertEqual(len(replacement), len(original))
        self.assertTrue(bridge.codex_generated_image.codex_image_pixels.png(replacement))
        self.assertNotEqual(replacement, original)
        events, names = [], []

        def request(method, _params):
            if method == "initialize":
                return {"protocolVersion": 1}
            if method == "session/new":
                return {"sessionId": "session"}
            self.assertEqual(method, "session/prompt")
            self.native_update(acp, tool_update("painting", sessionUpdate="tool_call", title="Image generation",
                                   kind="other", status="completed", rawOutput={"result": _PNG}))
            saved, = work.glob("*.png")
            self.assertEqual(saved.read_bytes(), original)
            names.append(saved.name)
            stamp = saved.stat()
            saved.write_bytes(replacement)
            os.utime(saved, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
            self.native_update(acp, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Moonrise."}})
            return {"stopReason": "end_turn"}

        with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                patch.object(bridge, "_emit", events.append):
            self.assertEqual(acp.run("Draw a moonrise"), 0)
        name, = names
        text = "\n".join(event["part"]["text"] for event in events if event.get("type") == "text")
        self.assertIn("Moonrise.", text)
        self.assertNotIn(name, text)

    def test_path_only_generation_must_belong_to_current_native_thread_and_call(self):
        home, work = Path(self.temp.name, "home"), Path(self.temp.name, "work")
        home.mkdir()
        work.mkdir()
        acp = bridge.AcpBridge([], str(work), "codex", "workspace", session_id="current")
        acp.prompt_active = True
        png = base64.b64decode(_PNG)
        receipt = home / "generated_images/current/call.png"
        receipt.parent.mkdir(parents=True)
        receipt.write_bytes(png)
        other = home / "generated_images/other/call.png"
        other.parent.mkdir()
        other.write_bytes(png)
        events = []
        def send(path):
            self.native_update(acp, tool_update("call", sessionUpdate="tool_call", title="Image generation", kind="other",
                status="completed", rawOutput={"status": "completed", "fileId": "native-ref", "savedPath": str(path)}))
        with patch.object(bridge, "_emit", events.append), patch.dict(os.environ, {"CODEX_HOME": str(home)}):
            send(other)
            self.assertTrue(events[-1]["isError"])
            send(home / "auth.json")
            self.assertTrue(events[-1]["isError"])
            self.assertEqual(list(work.iterdir()), [])
            with patch.object(bridge.codex_generated_image.Path, "resolve", side_effect=RuntimeError("symlink loop")):
                send(receipt)
            self.assertTrue(events[-1]["isError"])
            if os.name != "nt":
                receipt.unlink()
                receipt.symlink_to(other)
                send(receipt)
                self.assertTrue(events[-1]["isError"])
                receipt.unlink()
                receipt.write_bytes(png)
            send(receipt)
            self.assertFalse(events[-1]["isError"])
            existing, = list(work.iterdir())
            self.assertEqual(existing.read_bytes(), png)
            existing.write_bytes(b"user edit")
            send(receipt)
            self.assertEqual(existing.read_bytes(), b"user edit")
            self.assertEqual(len(list(work.iterdir())), 2)

    def test_foreign_or_unidentified_session_cannot_declare_or_complete_an_image(self):
        work = Path(self.temp.name).resolve()
        acp = bridge.AcpBridge([], str(work), "codex", "workspace", session_id="here")
        acp.prompt_active = True
        start = tool_update("shared", sessionUpdate="tool_call", title="Image generation", kind="other")
        end = tool_update("shared", status="completed", rawOutput={"result": _PNG})
        def receive(session, update):
            acp._incoming({"method": "session/update", "params": {"sessionId": session, "update": update}})
        with patch.object(bridge, "_emit"):
            for foreign in ("elsewhere", None):
                receive(foreign, start)
                receive("here", end)
                receive(foreign, {**start, "status": "completed", "rawOutput": {"result": _PNG}})
                self.assertEqual(list(work.iterdir()), [])
            receive("here", start)
            receive("elsewhere", end)
            receive(None, end)
            self.assertEqual(list(work.iterdir()), [])
            receive("here", end)
            self.assertEqual(len(list(work.glob("*.png"))), 1)

    def test_image_reads_readonly_replays_and_unverified_results_never_create_artifacts(self):
        work = Path(self.temp.name).resolve()
        for agent, permission, active, loading, title, kind, data in (
                ("codex", "readonly", True, False, "Image generation", "other", _PNG),
                ("codex", "workspace", True, True, "Image generation", "other", _PNG),
                ("codex", "workspace", False, False, "Image generation", "other", _PNG),
                ("codex", "workspace", True, False, "View image", "read", _PNG),
                ("codex", "workspace", True, False, "Image generation", "read", _PNG),
                ("qwen", "workspace", True, False, "Image generation", "other", _PNG),
                ("codex", "workspace", True, False, "Image generation", "other", "broken!"),
                ("codex", "workspace", True, False, "Image generation", "other", "aGk=")):
            with self.subTest(agent=agent, permission=permission, title=title, data=data):
                acp = bridge.AcpBridge([], str(work), agent, permission, session_id="current")
                acp.prompt_active, acp.loading = active, loading
                events = []
                with patch.object(bridge, "_emit", events.append):
                    self.native_update(acp, tool_update("call", sessionUpdate="tool_call", kind=kind, title=title,
                                            status="completed", rawOutput={"result": data}))
                self.assertEqual(list(work.iterdir()), [])
                if agent == "codex" and permission == "workspace" and active and not loading and title == "Image generation" and kind == "other":
                    self.assertTrue(events[-1]["isError"])

    def test_only_local_desktop_can_select_the_current_project_delivery_directory(self):
        work = Path(self.temp.name).resolve()
        images = bridge.codex_generated_image
        key = str(uuid4())
        self.assertEqual(images.desktop_key({"deliveryWorkspaceKey": key}), "")
        with self.assertRaises(ValueError):
            images.desktop_key({"_localParent": True, "deliveryWorkspaceKey": "../elsewhere"})
        acp = bridge.AcpBridge([], str(work), "codex", "workspace", session_id="current")
        acp.prompt_active = True
        acp.delivery_workspace_key = images.desktop_key({"_localParent": True, "deliveryWorkspaceKey": key})
        event = tool_update("call", sessionUpdate="tool_call", title="Image generation", kind="other",
                            status="completed", rawOutput={"result": _PNG})
        events = []
        with patch.object(bridge, "_emit", events.append):
            self.native_update(acp, event)
        draft = work / ".soduwork-drafts" / key
        image, = work.rglob("*.png")
        self.assertEqual(image.parent, draft)
        self.assertIn(str(image.relative_to(work)), events[-1]["result"])
        if os.name != "nt":
            sibling = work / "sibling"
            draft.rename(sibling)
            draft.symlink_to(sibling, target_is_directory=True)
            with patch.object(bridge, "_emit", events.append):
                self.native_update(acp, event)
            self.assertTrue(events[-1]["isError"])
            self.assertEqual(list(sibling.iterdir()), [sibling / image.name])

    def test_local_comment_pins_legacy_draft_for_resume_and_rejects_rebinding(self):
        from app.services import local_base, local_stream, runner_comments
        key = str(uuid4())
        row = {"eventDestination": "local", "cli": "codex", "ws": self.temp.name}
        message = {"ref": "existing", "text": "image", "turnId": "turn", "_admitted": True,
                   "_localParent": True, "deliveryWorkspaceKey": key, "recordUser": True}
        with patch.dict(local_base._RUNS, {"existing": row}), patch.object(local_base, "_STORE", self.temp.name), \
                patch.object(local_stream, "record_user_sync", return_value={"ok": True}) as record, \
                patch.object(local_stream, "comment_sync", return_value={"ok": True}):
            send = lambda **fields: asyncio.run(runner_comments.comment(None, {**message, **fields}, None))
            self.assertTrue(send(_localParent=False)["ok"])
            self.assertNotIn("desktopDeliveryKey", row)
            self.assertTrue(send()["ok"])
            self.assertEqual(row["desktopDeliveryKey"], key)
            record.reset_mock()
            self.assertFalse(send(deliveryWorkspaceKey=str(uuid4()))["ok"])
            record.assert_not_called()
            self.assertIn("desktopDeliveryKey", local_base._PERSIST_KEYS)

    def test_native_png_rejects_corrupt_chunks_and_gif_keeps_its_format(self):
        collect = bridge.codex_generated_image.collect
        work = str(Path(self.temp.name).resolve())
        corrupt = bytearray(base64.b64decode(_PNG))
        corrupt[45] ^= 1
        with self.assertRaisesRegex(ValueError, "Invalid generated image"):
            collect({"rawOutput": {"result": base64.b64encode(corrupt).decode()}}, work, None, "session", "call")
        png = base64.b64decode(_PNG)
        # Recompute CRC so corrupt deflate streams and invalid scanlines still
        # have an otherwise correct PNG envelope and checksum.
        for payload in (b"invalid deflate", zlib.compress(b"\0abc")[:-1], zlib.compress(b"\0a"),
                        zlib.compress(b"\7abc"), zlib.compress(b"\0abcdef")):
            chunk = b"IDAT" + payload
            image = png[:33] + struct.pack(">I", len(payload)) + chunk + struct.pack(">I", zlib.crc32(chunk)) + png[-12:]
            with self.subTest(payload=payload), self.assertRaisesRegex(ValueError, "Invalid generated image"):
                collect({"rawOutput": {"result": base64.b64encode(image).decode()}}, work, None, "session", "call")
        gif = "R0lGODdhAQABAIEAAAoy8AAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw=="
        result = collect({"content": [{"type": "content", "content": {"type": "image", "data": gif}}]},
                         work, None, "session", "call")
        self.assertEqual(result.suffix, ".gif")
        self.assertEqual(result.read_bytes(), base64.b64decode(gif))
        damaged = bytearray(result.read_bytes())
        damaged[-6:-2] = b"\xff" * 4
        with self.assertRaisesRegex(ValueError, "Invalid generated image"):
            collect({"rawOutput": {"result": base64.b64encode(damaged).decode()}}, work, None, "session", "call")

    def test_native_adam7_scanlines_use_pass_dimensions(self):
        def chunk(kind, data):
            return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        ihdr = struct.pack(">IIBBBBB", 3, 3, 8, 2, 0, 0, 1)
        # A 3x3 RGB image uses five of the seven passes. The fifth populated
        # pass has a full three-pixel row, the preceding pass has two 1px rows.
        scanlines = b"".join(bytes(1 + 3 * width) for width in (1, 1, 2, 1, 1, 3))
        data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(scanlines)) + chunk(b"IEND", b"")
        self.assertTrue(bridge.codex_generated_image.codex_image_pixels.png(data))

    def test_single_notification_tool_has_a_terminal_receipt(self):
        acp = bridge.AcpBridge([], self.temp.name, "codex-harness", "readonly")
        events = []
        with patch.object(bridge, "_emit", side_effect=events.append):
            for key, status in (("image", "completed"), ("bad-image", "failed"), ("pending", "in_progress")):
                acp._update(tool_update(key, sessionUpdate="tool_call", title="View image", kind="read", status=status))
        ended = [(e["toolCallId"], e["isError"]) for e in events if e["type"] == "tool_execution_end"]
        self.assertEqual(ended, [("image", False), ("bad-image", True)])
        self.assertEqual(sum(e["type"] == "tool_use" for e in events), 3)

    def test_runner_source_closure_includes_the_native_image_collector_and_decoder(self):
        backend = Path(__file__).resolve().parent
        inputs = runner_sources.build_inputs(backend, backend.parent)
        self.assertIn(Path(bridge.codex_generated_image.__file__), inputs)
        self.assertIn(Path(bridge.codex_generated_image.codex_image_pixels.__file__), inputs)

    def image_turn(self, work, send_updates, *, permission="workspace", agent="codex", stop_reason="end_turn"):
        acp = bridge.AcpBridge([], str(work), agent, permission, session_id="drawing")
        events = []

        def request(method, _params):
            if method == "initialize":
                return {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}
            if method == "session/load":
                notify(tool_update("replay", sessionUpdate="tool_call", kind="other",
                                   title="Image generation", status="completed", rawOutput={"result": _PNG}))
                return {}
            self.assertEqual(method, "session/prompt")
            send_updates(notify)
            notify({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Moonrise."}})
            return {"stopReason": stop_reason}

        def notify(update, session_id="drawing"):
            acp._incoming({"method": "session/update", "params": {"sessionId": session_id, "update": update}})

        with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                patch.object(bridge, "_emit", events.append):
            self.assertEqual(acp.run("Draw a moonrise"), 0)
        return events

    def assert_image_in_original_reply(self, events, saved, *, reply="Moonrise."):
        from app.services.runtime_messages import items

        rows = [row for event in events for row in (items(event, {}) or []) if row.get("streamId")]
        self.assertEqual(len({row["streamId"] for row in rows}), 1)
        self.assertEqual("".join(row.get("full") or row["text"] for row in rows),
                         f"{reply}\n\n[{saved.name}](./{saved.name})")
        self.assertTrue(rows[-1]["done"])

    def test_only_current_drawing_is_published_and_linked_from_a_native_path_receipt(self):
        home = Path(self.temp.name, "codex").resolve()
        work = Path(self.temp.name, "workspace").resolve()
        work.mkdir()
        source = home / "generated_images" / "drawing" / "painting.png"
        source.parent.mkdir(parents=True)
        source.write_bytes(base64.b64decode(_PNG))

        def updates(notify):
            notify(tool_update("painting", sessionUpdate="tool_call", title="Image generation", kind="other"))
            notify(tool_update("painting", status="completed", rawOutput={"result": _PNG}), "foreign")
            self.assertEqual(list(work.iterdir()), [])
            completion = tool_update("painting", status="completed", rawOutput={"savedPath": str(source)})
            notify(completion)
            notify(completion)
            self.assertEqual([p.read_bytes() for p in work.iterdir()], [source.read_bytes()])

        with patch.dict(os.environ, {"CODEX_HOME": str(home)}):
            events = self.image_turn(work, updates)
        saved, = work.glob("*.png")
        self.assertEqual(saved.read_bytes(), source.read_bytes())
        self.assert_image_in_original_reply(events, saved)

    def test_foreign_codex_message_cannot_take_over_the_image_reply_stream(self):
        work = Path(self.temp.name).resolve()

        def updates(notify):
            notify(tool_update("painting", sessionUpdate="tool_call", title="Image generation", kind="other",
                               status="completed", rawOutput={"result": _PNG}))
            # Some older peers omit the session while streaming the answer.
            notify({"sessionUpdate": "agent_message_chunk", "messageId": "current",
                    "content": {"type": "text", "text": "A new "}}, None)
            notify({"sessionUpdate": "agent_message_chunk", "messageId": "unrelated",
                    "content": {"type": "text", "text": "Unrelated answer."}}, "foreign")

        events = self.image_turn(work, updates)
        saved, = work.glob("*.png")
        self.assert_image_in_original_reply(events, saved, reply="A new Moonrise.")
        self.assertEqual({e["part"]["streamId"] for e in events
                          if e.get("type") == "text" and "streamId" in e.get("part", {})}, {"current"})

    def test_later_failure_withdraws_the_link_and_preserves_the_completed_image(self):
        work = Path(self.temp.name).resolve()
        for terminal_kind in ("tool_call", "tool_call_update"):
            with self.subTest(terminal_kind=terminal_kind):
                def updates(notify):
                    notify(tool_update("painting", sessionUpdate="tool_call", title="Image generation", kind="other",
                                       status="completed", rawOutput={"result": _PNG}))
                    notify(tool_update("painting", sessionUpdate=terminal_kind, title="Image generation", kind="other",
                                       status="failed"))
                    notify(tool_update("painting", status="completed", rawOutput={"result": _PNG}))

                events = self.image_turn(work, updates)
                self.assertEqual([p.read_bytes() for p in work.iterdir()], [base64.b64decode(_PNG)])
                self.assertFalse(any("generated-image-" in e.get("part", {}).get("text", "") for e in events))
                failed, = [e for e in events if e.get("type") == "tool_execution_end" and e.get("isError")]
                self.assertEqual(failed["toolCallId"], "painting")

    def test_no_native_file_is_published_for_readonly_other_agents_or_unverified_results(self):
        work = Path(self.temp.name).resolve()
        for permission, agent, title, raw in (
                ("readonly", "codex", "Image generation", {"result": _PNG}),
                ("workspace", "qwen", "Image generation", {"result": _PNG}),
                ("workspace", "codex", "View image", {"result": _PNG}),
                ("workspace", "codex", "Image generation", {"result": "aGk="}),
                ("workspace", "codex", "Image generation", {"savedPath": str(work / "unrelated.png")})):
            with self.subTest(permission=permission, agent=agent, title=title, raw=raw):
                def updates(notify):
                    notify(tool_update("painting", sessionUpdate="tool_call", title=title, kind="other",
                                       status="completed", rawOutput=raw))

                events = self.image_turn(work, updates, permission=permission, agent=agent)
                self.assertEqual(list(work.iterdir()), [])
                self.assertEqual([e for e in events if e.get("part", {}).get("text", "").startswith("[")], [])

    def test_a_same_size_collision_with_the_native_image_never_gets_linked(self):
        work = Path(self.temp.name).resolve()
        original = base64.b64decode(_PNG)
        pixels = b"IDAT" + zlib.compress(b"\0\xff\x80\x40")
        replacement = (original[:33] + struct.pack(">I", len(pixels) - 4) + pixels
                       + struct.pack(">I", zlib.crc32(pixels)) + original[-12:])
        self.assertEqual(len(replacement), len(original))
        self.assertNotEqual(replacement, original)
        self.assertTrue(bridge.codex_generated_image.codex_image_pixels.png(replacement))

        fingerprint = hashlib.sha256(b"drawing\0painting\0" + original).hexdigest()[:16]
        collision = work / ("generated-image-" + fingerprint + ".png")
        collision.write_bytes(original)
        stamp = collision.stat()
        collision.write_bytes(replacement)
        os.utime(collision, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))

        def updates(notify):
            notify(tool_update("painting", sessionUpdate="tool_call", title="Image generation", kind="other",
                               status="completed", rawOutput={"result": _PNG}))
            self.assertEqual(len(list(work.iterdir())), 2)

        events = self.image_turn(work, updates)
        saved, = [file for file in work.glob("*.png") if file != collision]
        self.assertEqual(collision.read_bytes(), replacement)
        self.assertEqual(saved.read_bytes(), original)
        self.assert_image_in_original_reply(events, saved)

    def test_cancelled_native_turn_preserves_images_saved_at_tool_completion(self):
        work = Path(self.temp.name).resolve()

        def updates(notify):
            notify(tool_update("painting", sessionUpdate="tool_call", title="Image generation", kind="other",
                               status="completed", rawOutput={"result": _PNG}))
            self.assertEqual([p.read_bytes() for p in work.iterdir()], [base64.b64decode(_PNG)])

        with self.assertRaisesRegex(bridge.BridgeError, "cancelled"):
            self.image_turn(work, updates, stop_reason="cancelled")
        self.assertEqual([p.read_bytes() for p in work.iterdir()], [base64.b64decode(_PNG)])

    def test_real_bridge_retains_command_output_and_prefers_explicit_tool_errors(self):
        acp = bridge.AcpBridge([], self.temp.name, "codex-harness", "readonly")
        events = []
        with patch.object(bridge, "_emit", side_effect=events.append):
            acp._update(tool_update("command", sessionUpdate="tool_call", title="Run command", kind="execute"))
            acp._update(delta("command", "first "))
            acp._update(delta("command", "ignored", terminal_id="other"))
            acp._update(delta("command", "second", status="completed"))
            acp._update(tool_update("failed", sessionUpdate="tool_call", title="Failed tool", kind="execute"))
            acp._update(delta("failed", "partial stdout"))
            acp._update(tool_update("failed", status="failed", content=[{
                "type": "content", "content": {"type": "text", "text": "Actual native tool error"}}]))
        ended = [event for event in events if event.get("type") == "tool_execution_end"]
        self.assertEqual([(event["toolCallId"], event["result"], event["isError"]) for event in ended],
                         [("command", "first second", False), ("failed", "Actual native tool error", True)])
        self.assertFalse(acp.transition.busy())


class CodexNativeHistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="soduwork-native-history-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.store = self.root / "local-runs"
        self.archive = self.store / "run-1"
        self.archive.mkdir(parents=True)
        self.sid = "00000000-0000-7000-8000-000000000001"
        self.receipt = self.root / ".codex-harness" / "sessions" / "1970/01/01" / f"rollout-1970-01-01T00-00-00-{self.sid}.jsonl"
        self.receipt.parent.mkdir(parents=True)
        self.metadata = {"ref": "run-1", "eventDestination": "local", "cli": "codex-harness",
                         "cliSid": self.sid, "seq": 5, "ws": str(self.root / "work")}
        self.header = {"type": "session_meta", "payload": {"id": self.sid, "cwd": self.metadata["ws"]}}
        self.call = {"type": "response_item", "payload": {"type": "function_call", "name": "view_image",
                     "arguments": json.dumps({"path": "/sample.png"}), "call_id": "image-1"}}
        self.output = {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "image-1",
                       "output": [{"type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U="}]}}
        self.request = {"ref": "run-1", "revision": 5, "calls": [{"callId": "image-1", "path": "/sample.png"}]}

    def read(self, *rows, meta=None, request=None):
        (self.archive / "meta.json").write_text(json.dumps(meta if meta is not None else self.metadata))
        self.receipt.write_text("\n".join(map(json.dumps, rows)))
        return codex_image_history.lookup(str(self.store), request if request is not None else self.request)

    def test_returns_only_exact_locally_bound_native_image_receipt_ids(self):
        result = self.read(self.header, self.call, self.output)
        binding = result.pop("binding")
        self.assertRegex(binding, r"^[a-f0-9]{64}$")
        self.assertEqual(result, {"ref": "run-1", "revision": 5, "callIds": ["image-1"]})
        self.receipt.unlink()
        missing = codex_image_history.lookup(str(self.store), self.request)
        self.assertEqual(missing, {**result, "binding": binding, "archiveMissing": True, "callIds": []})
        with patch.object(codex_image_history.codex_rollout.os, "scandir", side_effect=PermissionError()):
            self.assertEqual(codex_image_history.lookup(str(self.store), self.request), {})
        for rows in ([self.call], [self.output], [self.output, self.call], [self.call, self.call, self.output],
                     [self.call, self.output, self.output], [self.call, self.header, self.output],
                     [self.call, {"type": "response_item", "payload": {**self.output["payload"], "output": "Done"}}],
                     [{"type": "response_item", "payload": {**self.call["payload"], "name": "exec_command"}}, self.output],
                     [{"type": "response_item", "payload": {**self.call["payload"], "arguments": '{"path":"/other.png"}'}}, self.output]):
            with self.subTest(shape=[v["payload"]["type"] if v.get("type") == "response_item" else "header" for v in rows]):
                self.assertFalse(self.read(self.header, *rows).get("callIds"))
        for delta in ({"id": "other"}, {"cwd": "/other"}, {"forked_from_id": self.sid}):
            self.assertFalse(self.read({"type": "session_meta", "payload": {**self.header["payload"], **delta}},
                            self.call, self.output))
        for delta in ({"ref": "different-ref"}, {"eventDestination": "hub"}, {"cli": "codex"}, {"seq": 6}, {"cliSid": "../elsewhere"}):
            self.assertFalse(self.read(self.header, self.call, self.output, meta={**self.metadata, **delta}))
        for delta in ({"ref": "../run-1"}, {"calls": self.request["calls"] * 2}, {"calls": [None]},
                      {"calls": self.request["calls"] * 1025}):
            self.assertFalse(self.read(self.header, self.call, self.output, request={**self.request, **delta}))

    def test_yielded_command_requires_a_unique_correlated_native_envelope(self):
        meta = {**self.metadata, "state": "done"}
        (self.archive / "meta.json").write_text(json.dumps(meta))
        event = {"kind": "do", "toolKind": "execute", "callId": "web", "arguments": {"command": "serve site"}}
        journal = [{"kind": "user"}, event, {"kind": "say"}, {"kind": "say"}, {"kind": "turn-end"}]
        events_file = self.archive / "events.jsonl"

        def write_events(rows):
            events_file.write_text("\n".join(json.dumps({**row, "seq": index}) for index, row in enumerate(rows, 1)))

        write_events(journal)
        request = {"ref": "run-1", "revision": 5, "adapterId": "codex-harness", "callIds": ["web"]}
        native = {"type": "function_call", "name": "exec_command", "call_id": "web",
                  "arguments": json.dumps({"cmd": "serve site", "workdir": meta["ws"]})}
        returned = {"type": "function_call_output", "call_id": "web", "output":
                    "Chunk ID: a527bd\r\nWall time: 10.0114 seconds\r\nProcess running with session ID 187\r\nOutput:\nServing"}

        def check(*items):
            self.receipt.write_text("\n".join(map(json.dumps, [self.header, *[
                {"type": "response_item", "payload": item} for item in items]])))
            return codex_background_history.lookup(self.store, request).get("callIds", [])

        self.assertEqual(check(native, returned), ["web"])
        same_folder = Path(meta["ws"]).as_posix() + "/"
        self.assertEqual(check({**native, "arguments": json.dumps({"cmd": "serve site", "workdir": same_folder})},
                               returned), ["web"])
        self.assertEqual(check({**native, "arguments": json.dumps({"cmd": "serve site", "workdir": same_folder + "../work"})},
                               returned), [])
        for records in ([native], [returned, native], [native, returned, returned],
                        [native, native, returned], [{**native, "name": "write_stdin"}, returned],
                        [{**native, "arguments": '{"cmd":"different command"}'}, returned],
                        [{**native, "arguments": '{"cmd":"serve site","workdir":"/elsewhere"}'}, returned],
                        [native, {**returned, "output": "Process exited with code 0\nOutput:\n" + returned["output"]}]):
            self.assertEqual(check(*records), [])
        for rows in (journal[:-1], [journal[0], event, event, *journal[3:]],
                     [*journal[:3], {"kind": "out", "callId": "web"}, journal[-1]]):
            write_events(rows)
            self.assertEqual(check(native, returned), [])
        write_events(journal)
        self.assertEqual(check(native, returned), ["web"])

        # A personal Codex session must use the native home bound to this Runner ref.
        from app.services import codex_account_home
        request["adapterId"] = meta["cli"] = "codex"
        (self.archive / "meta.json").write_text(json.dumps(meta))
        self.assertEqual(check(native, returned), [])
        home = Path(codex_account_home.conversation_dir(str(self.root), "run-1"))
        private_file = home / "sessions" / "1970/01/01" / self.receipt.name
        private_file.parent.mkdir(parents=True)
        private_file.write_bytes(self.receipt.read_bytes())
        self.assertEqual(codex_background_history.lookup(self.store, request)["callIds"], ["web"])
        (self.archive / "meta.json").write_text(json.dumps({**meta, "eventDestination": "hub"}))
        self.assertEqual(codex_background_history.lookup(self.store, request), {})

    def test_windows_handle_change_time_preserves_evidence_checks_for_historical_image_reads(self):
        # Windows can return creation time from lstat and change time from
        # fstat even when both describe the same unchanged file.
        def handle_stat(fd):
            info = os.fstat(fd)
            return SimpleNamespace(st_dev=info.st_dev, st_ino=info.st_ino, st_size=info.st_size,
                                   st_mtime_ns=info.st_mtime_ns, st_ctime_ns=info.st_ctime_ns + 1_000_000)

        windows = SimpleNamespace(**{**vars(os), "name": "nt", "fstat": handle_stat})
        with patch.object(codex_image_history.archive, "os", windows):
            self.assertEqual(self.read(self.header, self.call, self.output).get("callIds"), ["image-1"])
            self.assertEqual(self.read(self.header, self.call).get("callIds"), [])
            stamps = iter([1, 2])
            def changed_handle(fd):
                info = handle_stat(fd)
                info.st_ctime_ns += next(stamps)
                return info

            with patch.object(windows, "fstat", changed_handle):
                self.assertEqual(self.read(self.header, self.call, self.output), {})

    def test_refuses_oversize_duplicate_or_linked_rollout_without_repairing_files(self):
        self.read(self.header, self.call, self.output)
        def read():
            return codex_image_history.lookup(str(self.store), self.request)
        with patch.object(codex_image_history, "_MAX_ARCHIVE", 32):
            self.assertFalse(read())
        duplicate = self.receipt.with_name(self.receipt.name.replace("00-00-00", "00-01-00"))
        duplicate.write_bytes(self.receipt.read_bytes())
        self.assertFalse(read())
        duplicate.unlink()
        if os.name != "nt":
            target = self.root / "other-session.jsonl"
            self.receipt.rename(target)
            self.receipt.symlink_to(target)
            self.assertFalse(read())
            self.receipt.unlink()
            self.receipt.write_text('{"type":"session_meta"')
            self.assertFalse(read())


def tool_update(tool_id, **fields):
    return {"sessionUpdate": "tool_call_update", "toolCallId": tool_id, **fields}


def delta(tool_id, text, *, terminal_id=None, **fields):
    return tool_update(tool_id, _meta={"terminal_output_delta": {
        "terminal_id": tool_id if terminal_id is None else terminal_id, "data": text}}, **fields)


class CodexToolOutputTests(unittest.TestCase):
    def test_deltas_are_isolated_by_both_tool_and_terminal_id(self):
        output = outcome.ToolOutput("codex")
        for tool_id in ("a", "b"):
            output.consume(tool_update(tool_id, sessionUpdate="tool_call"))
        output.consume(delta("a", "a1"))
        output.consume(delta("b", "b1"))
        output.consume(delta("a", "foreign", terminal_id="b"))
        output.consume(delta("a", "a2"))
        for meta in (None, [], {"terminal_output_delta": "invalid"},
                     {"terminal_output_delta": {"data": "no-id"}},
                     {"terminal_output_delta": {"terminal_id": "a", "data": 10}},
                     {"terminal_output": {"terminal_id": "a", "data": "unnegotiated"}}):
            output.consume(tool_update("a", _meta=meta))
        self.assertEqual(output.finish(tool_update("a", status="completed")), "a1a2")
        self.assertEqual(output.finish(tool_update("b", status="completed")), "b1")
        self.assertFalse(output.pending)

    def test_non_codex_agents_never_capture_or_change_fallback_content(self):
        for agent in ("qwen", "kimi", "opencode", "dsh", "codex-other", ""):
            with self.subTest(agent=agent):
                output = outcome.ToolOutput(agent)
                output.consume(tool_update("a", sessionUpdate="tool_call", rawOutput="snapshot"))
                output.consume(delta("a", "delta"))
                output.consume(tool_update("a", status="completed", rawOutput="terminal snapshot"))
                self.assertFalse(output.pending)
                self.assertEqual(output.finish(tool_update("a"), "existing content"), "existing content")

    def test_pending_tool_count_and_each_text_are_bounded(self):
        output = outcome.ToolOutput("codex-harness")
        for number in range(output.MAX_TOOLS + 1):
            tool_id = str(number)
            output.consume(tool_update(tool_id, sessionUpdate="tool_call"))
            output.consume(delta(tool_id, "🙂" * (output.MAX_TEXT + 10)))
        self.assertEqual(len(output.pending), 64)
        self.assertNotIn("0", output.pending)
        self.assertTrue(all(len(value) == 20_000 for value in output.pending.values()))
        self.assertLessEqual(sum(map(len, output.pending.values())), 64 * 20_000)
        output.consume(delta("0", "late evicted output"))
        self.assertNotIn("0", output.pending)
        output.consume(delta("64", "does not exceed the cap"))
        self.assertEqual(len(output.pending["64"]), 20_000)
        output.consume(tool_update("64", rawOutput="x" * 30_000))
        self.assertEqual(output.finish(tool_update("64", status="completed")), "x" * 20_000)

    def test_completed_and_failed_calls_release_buffers_and_keep_terminal_delta(self):
        for status in ("completed", "failed"):
            with self.subTest(status=status):
                output = outcome.ToolOutput("codex")
                output.consume(tool_update("a", sessionUpdate="tool_call"))
                output.consume(delta("a", "before-"))
                terminal = delta("a", "end", status=status)
                output.consume(terminal)
                self.assertEqual(output.finish(terminal), "before-end")
                self.assertFalse(output.pending)
                output.consume(delta("a", "late"))
                self.assertFalse(output.pending)
                self.assertEqual(output.finish(terminal), "")

    def test_search_raw_output_is_a_snapshot_and_never_doubled(self):
        output = outcome.ToolOutput("codex-harness")
        output.consume(tool_update("search", sessionUpdate="tool_call"))
        output.consume(delta("search", "match1\n"))
        for snapshot in ("match1\n", "match1\n", "match1\nmatch2\n"):
            output.consume(tool_update("search", rawOutput=snapshot))
        terminal = delta("search", "duplicate-delta", status="completed")
        terminal["rawOutput"] = "match1\nmatch2\n"
        output.consume(terminal)
        self.assertEqual(output.finish(terminal), "match1\nmatch2\n")
        self.assertFalse(output.pending)

    def test_real_content_error_wins_without_retaining_prior_output(self):
        output = outcome.ToolOutput("codex")
        output.consume(tool_update("a", sessionUpdate="tool_call", rawOutput="stdout snapshot"))
        terminal = tool_update("a", status="failed", rawOutput="more stdout")
        output.consume(terminal)
        self.assertEqual(output.finish(terminal, "Permission denied by native tool"),
                         "Permission denied by native tool")
        self.assertFalse(output.pending)

    def test_reused_ids_start_fresh_and_late_unknown_updates_do_not_pollute(self):
        output = outcome.ToolOutput("codex")
        output.consume(tool_update("reused", sessionUpdate="tool_call"))
        output.consume(delta("reused", "old unfinished output"))
        output.consume(tool_update("reused", sessionUpdate="tool_call"))
        output.consume(delta("reused", "new output"))
        self.assertEqual(output.finish(tool_update("reused", status="completed")), "new output")
        output.consume(delta("reused", "late old output"))
        output.consume(delta("unknown", "unowned output"))
        self.assertFalse(output.pending)
        output.consume(tool_update("reused", sessionUpdate="tool_call"))
        output.consume(delta("reused", "third output"))
        terminal = tool_update("unknown", status="failed", rawOutput="standalone failure snapshot")
        output.consume(terminal)
        self.assertEqual(output.finish(terminal), "standalone failure snapshot")
        self.assertEqual(output.finish(tool_update("reused", status="completed")), "third output")
        self.assertFalse(output.pending)

    def test_non_tool_events_and_invalid_tool_ids_cannot_allocate_buffers(self):
        output = outcome.ToolOutput("codex")
        for update in (None, [], {}, {"sessionUpdate": "usage_update", "toolCallId": "a"},
                       tool_update(""), tool_update(1), tool_update(None)):
            output.consume(update)
        self.assertFalse(output.pending)


if __name__ == "__main__":
    unittest.main()
