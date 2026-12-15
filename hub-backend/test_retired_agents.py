"""Removed execution runtimes cannot run, while their archived history survives."""
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from app.agent_catalog import AGENTS, gateway_model_kinds
from app.services import acp_agents, agent_setup, ai_local, local_base, local_ctx, runner_hub


class RetiredAgentTests(unittest.TestCase):
    def setUp(self):
        from app.services import agent_environments
        self.managed = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(agent_environments, "_base", return_value=self.managed))

    def test_qwenpaw_receipt_allows_only_removal_of_runner_owned_python(self):
        from app.services import agent_python_packages
        key = "qwenpaw"
        root = agent_python_packages._root(key)
        root.mkdir(parents=True)
        env = root / ("env-" + "a" * 32)
        env.mkdir()
        external = self.managed / "external-python"
        external.mkdir()
        receipt = root / "active.json"
        record = {"env": env.name, **agent_python_packages._QWENPAW_RECEIPT}
        receipt.write_text(json.dumps({**record, "sha256": "invalid"}), encoding="utf-8")
        with patch.object(agent_setup, "detect_all", return_value=[]):
            self.assertEqual(agent_setup.management_agents(has_model=False), [])
            with self.assertRaises(ValueError):
                agent_setup.start_install(key, "uninstall")
            self.assertTrue(env.exists())
            receipt.write_text(json.dumps(record), encoding="utf-8")
            self.assertEqual(agent_setup.management_agents(has_model=False), [agent_setup.retired_cleanup_row()])
            for action in ("install", "update", "check", "login"):
                with self.assertRaises(ValueError):
                    agent_setup.start_install(key, action)
            with self.assertRaises(ValueError):
                agent_setup.start_probe(key, {})
            with patch.object(agent_setup, "_spawn", side_effect=lambda jid, fn, *args: fn(jid, *args)):
                result = agent_setup.job(agent_setup.start_install(key, "uninstall"))
            self.assertTrue(result["ok"], result)
            self.assertFalse(env.exists())
            self.assertFalse(receipt.exists())
            self.assertTrue(external.is_dir())
            self.assertEqual(agent_setup.management_agents(has_model=False), [])

    def test_active_catalog_and_runtime_profiles_agree(self):
        self.assertLessEqual({"pi", "codex", "codex-harness", "opencode", "qwen", "dsh", "kimi"}, set(AGENTS))
        self.assertEqual(set(local_base._PROFILES), set(AGENTS))
        self.assertEqual(set(agent_setup._SPECS), set(AGENTS))
        for key in ("claude", "harness2", "amp", "kiro", "codearts", "zcode", "museapp", "qwenpaw"):
            self.assertNotIn(key, AGENTS)
            self.assertNotIn(key, acp_agents.CATALOG)
            self.assertNotIn("local:" + key, gateway_model_kinds())
            self.assertFalse(agent_setup.can_uninstall(key))
        for name in ("harness2_runtime", "harness2_bridge", "harness2_native",
                     "harness2_engine", "claude_runtime", "agent_native_install"):
            self.assertIsNone(importlib.util.find_spec("app.services." + name))

    def test_retired_install_and_probe_do_not_start_jobs_or_read_credentials(self):
        with patch.object(agent_setup, "_new_job", side_effect=AssertionError("Created a retired job")):
            for key in ("claude", "harness2", "qwenpaw"):
                for action in ("install", "update", "check", "uninstall"):
                    with self.subTest(key=key, action=action), self.assertRaisesRegex(ValueError, "选择其他底座"):
                        agent_setup.start_install(key, action)
                with self.assertRaisesRegex(ValueError, "选择其他底座"):
                    agent_setup.start_probe(key, {})
                with self.assertRaisesRegex(ValueError, "选择其他底座"):
                    agent_setup.detect(key)
                self.assertFalse(agent_setup.configure(key, {})["ok"])

    def test_management_inventory_omits_uninstallable_packages_but_preserves_owned_copies(self):
        missing = [{"key": "dim", "installSupported": False},
                   {"key": "omp", "installer": "manual", "installed": False, "setupState": "missing"}]
        visible = [{"key": "custom-test", "installSupported": False, "present": True},
                   {"key": "omp", "installer": "manual", "installed": True},
                   {"key": "zeroclaw", "installer": "manual", "installed": False, "canUninstall": True},
                   {"key": "cursor", "installer": "manual", "installed": False, "bin": "cursor-agent"},
                   {"key": "mcode", "installer": "npm", "installed": False},
                   {"key": "copilot"}]
        self.assertEqual(agent_setup.management_inventory([*missing, *visible]), visible)

    def test_stale_runner_inventory_cannot_restore_removed_seats(self):
        rows = [{"key": key, "version": "fixture"} for key in ("claude", "harness2", "qwen")]
        original = deepcopy(rows)
        self.assertEqual(runner_hub.clean_agent_inventory(rows), [rows[-1]])
        self.assertEqual(rows, original)

    def test_retired_dispatch_rejects_explicit_and_default_selections(self):
        for key in ("claude", "harness2"):
            for explicit in (False, True):
                with self.subTest(key=key, explicit=explicit):
                    result = ai_local._dispatch_sync_once(
                        {"local_cli": key}, SimpleNamespace(),
                        assignee={"id": "local:" + key} if explicit else None)
                    self.assertFalse(result["ok"])
                    self.assertEqual(result["code"], "AGENT_UNAVAILABLE")
                    self.assertIn("选择其他底座", result["error"])

    def test_retired_resume_preserves_history_model_and_permissions(self):
        for key in ("claude", "harness2"):
            row = {"cli": key, "cliSid": "previous-native-session", "state": "done",
                   "taskId": "original-task", "model": "original-model",
                   "accessPolicy": {"mode": "readonly", "revision": 4},
                   "lines": [{"kind": "say", "text": "Saved original response"}],
                   "cfg": {"local_cli": key, "llm": {"model": "original-model"}}}
            original = deepcopy(row)
            with patch.dict(local_base._RUNS, {"retired-session": row}, clear=True):
                result = local_ctx.prepare_resume("retired-session", "Continue", {})
            self.assertFalse(result["ok"])
            self.assertEqual(result["code"], "AGENT_UNAVAILABLE")
            self.assertIn("原会话历史已保留", result["error"])
            self.assertEqual(row, original)


    def test_stale_cloud_inventory_is_hidden_without_mutating_stored_rows(self):
        from app.automation_models import RunnerNode
        from app.services import cloud_environments
        rows = [{"key": key} for key in ("claude", "harness2", "qwen")]
        node = RunnerNode(id="cloud-fixture", agents=deepcopy(rows), host="Fixture", os="macos")
        with patch.object(cloud_environments, "_status", return_value=("offline", "Offline")):
            result = cloud_environments.public(node, None)
        self.assertEqual([row["id"] for row in result["agents"]], ["qwen"])
        self.assertFalse({"claude", "harness2"} & {row["id"] for row in result["availableAgents"]})
        self.assertEqual(node.agents, rows)


class RetiredAgentApiTests(unittest.IsolatedAsyncioTestCase):
    async def test_remote_cleanup_requires_the_new_action_and_matching_owner_receipt(self):
        from fastapi import HTTPException
        from app.api import agents
        import runner_main
        owner = SimpleNamespace(id="client-1")
        runner = SimpleNamespace(id="target", call=AsyncMock(return_value={"ok": True, "data": {"jobId": "clean"}}))
        with patch.object(agents, "_pick_runner", return_value=runner) as target:
            res = await agents.post_agent_install({"key": "qwenpaw", "action": "uninstall", "runnerId": "target"}, owner)
            target.assert_called_once_with(owner, "target")
            runner.call.assert_awaited_once_with("agent.install", {"key": "qwenpaw", "action": "uninstall-retired"}, timeout=60)
            self.assertEqual(res["jobId"], "runner|target|clean")
            for action in ("install", "update", "check", "uninstall-retired"):
                with self.assertRaises(HTTPException):
                    await agents.post_agent_install({"key": "qwenpaw", "action": action, "runnerId": "target"}, owner)
        # A repeated click can reach the backend after a previous removal has finished.
        with patch.object(agents, "_pick_runner", return_value=None), patch.object(
                agent_setup, "start_install", side_effect=ValueError("missing receipt")):
            with self.assertRaises(HTTPException) as missing:
                await agents.post_agent_install({"key": "qwenpaw", "action": "uninstall"}, owner)
            self.assertEqual(missing.exception.status_code, 404)
        message = {"op": "agent.install", "key": "qwenpaw"}
        with patch.object(agent_setup, "can_uninstall", return_value=False):
            result = await runner_main.Runner._agent(runner, {**message, "action": "uninstall-retired"})
            self.assertFalse(result["ok"])
        with patch.object(agent_setup, "start_install", return_value="job") as launch:
            self.assertFalse((await runner_main.Runner._agent(runner, {**message, "action": "install"}))["ok"])
            self.assertFalse((await runner_main.Runner._agent(runner, {**message, "action": "uninstall"}))["ok"])
            ok = await runner_main.Runner._agent(runner, {**message, "action": "uninstall-retired"})
            self.assertEqual(ok, {"ok": True, "data": {"jobId": "job"}})
            launch.assert_called_once_with("qwenpaw", "uninstall")

    async def test_retired_setup_requests_cannot_reach_credentials_or_remote_runners(self):
        from fastapi import HTTPException
        from app.api import agents
        owner = SimpleNamespace(id="fixture-owner", agent_models={"claude": "old-model"})
        session = SimpleNamespace(commit=AsyncMock())
        with (patch.object(agents, "_pick_runner", side_effect=AssertionError("Retired request reached Runner")),
              patch.object(agents.model_catalog, "resolve_for_agent", new=AsyncMock()) as resolve):
            for key in ("claude", "harness2"):
                for endpoint in (agents.put_agent_model, agents.post_agent_probe, agents.post_agent_configure):
                    with self.subTest(key=key, endpoint=endpoint.__name__), self.assertRaises(HTTPException) as raised:
                        await endpoint({"key": key}, owner, session)
                    self.assertEqual(raised.exception.status_code, 404)
                    self.assertIn("选择其他底座", raised.exception.detail)
                with self.assertRaises(HTTPException):
                    await agents.post_agent_install({"key": key}, owner)
            resolve.assert_not_awaited()
            session.commit.assert_not_awaited()
            self.assertEqual(owner.agent_models, {"claude": "old-model"})


    async def test_legacy_heartbeat_cannot_restore_retired_inventory(self):
        import asyncio
        from contextlib import ExitStack
        import json
        from app.api import runner_ws
        from app.services import cluster_runtime, runner_registry
        from tests.test_runner_heartbeat_persistence import _session_factory

        incoming = asyncio.Queue()
        resolved = asyncio.get_running_loop().create_future()
        rows = [{"key": key} for key in ("claude", "harness2", "qwen")]

        class Socket:
            client = SimpleNamespace(host="127.0.0.1")
            headers = {}
            accept = AsyncMock()
            send_json = AsyncMock()
            close = AsyncMock()

            async def receive_json(self):
                return {"op": "hello", "runnerId": "retired-inventory-fixture"}

            async def receive(self):
                return await incoming.get()

        socket = Socket()
        runner = runner_hub._Runner(socket, {"runnerId": "retired-inventory-fixture", "agents": rows})
        self.assertEqual(runner.agents, [rows[-1]])
        runner._waiters["inventory-barrier"] = resolved
        runner.send = AsyncMock()
        session = SimpleNamespace(commit=AsyncMock())
        with ExitStack() as stack:
            for target, name, replacement in (
                (runner_ws, "SessionLocal", _session_factory(session)),
                (runner_ws, "_auth", AsyncMock(return_value=(True, ""))),
                (runner_ws, "authenticated_identity", AsyncMock(return_value=True)),
                (runner_hub, "add", lambda *args: runner),
                (runner_registry, "record", AsyncMock()),
                (cluster_runtime, "register", AsyncMock()),
                (runner_ws, "_reconcile_runner_restart", AsyncMock()),
                (runner_ws, "_drop_runner", AsyncMock()),
                (runner_ws, "_persist_runner_heartbeat", AsyncMock(return_value=True)),
            ):
                stack.enter_context(patch.object(target, name, replacement))
            handler = asyncio.create_task(runner_ws.runner_ws(socket))
            try:
                await incoming.put({"text": json.dumps({"op": "beat", "agents": rows})})
                await incoming.put({"text": json.dumps({"op": "reply", "id": "inventory-barrier",
                                                       "ok": True, "data": {}})})
                await asyncio.wait_for(asyncio.shield(resolved), 2)
                self.assertEqual(runner.agents, [rows[-1]])
                self.assertTrue(runner.inventory_ready)
                self.assertEqual(rows, [{"key": "claude"}, {"key": "harness2"}, {"key": "qwen"}])
                await incoming.put({"type": "websocket.disconnect"})
                await asyncio.wait_for(handler, 2)
            finally:
                handler.cancel()
                await asyncio.gather(handler, return_exceptions=True)
                if not resolved.done():
                    resolved.cancel()


if __name__ == "__main__":
    unittest.main()
