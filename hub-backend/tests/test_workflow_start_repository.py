"""Catalog warnings must become pre-start blockers for repository-bound nodes."""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

os.environ.setdefault("AUTH_SECRET", "isolated-workflow-repository-tests")
os.environ.setdefault("ADMIN_PASS", "isolated-workflow-repository-admin")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")

from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from app import models, automation_models as am
from app.services import workflow_runs, plugin_readiness, plugin_route_readiness


class WorkflowStartRepositoryTests(unittest.IsolatedAsyncioTestCase):
    def test_only_declared_text_deliverables_carry_a_chat_answer(self):
        from app.services.workflow_contracts import evaluate
        text = "Local conversation final answer"
        status = {"finalText": text}
        file = {"received": ["report.txt"], "deliverables": ["report.txt"]}
        evidence = {"outputs": [{"key": "review", "kind": "evidence"}]}
        for definition, materials in (({}, {}), ({"outputs": [{"kind": "file", "path": "report.txt"}]}, file),
                                      (evidence, file)):
            self.assertEqual(evaluate(definition, status, materials, declared_text_only=True)["text"], "")
        self.assertEqual(evaluate(evidence, status, {}, declared_text_only=True)["text"], text)
        self.assertEqual(evaluate({}, status, {})["text"], text)

    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addAsyncCleanup(self.engine.dispose)
        async with self.engine.begin() as connection:
            await connection.run_sync(models.Base.metadata.create_all)
        self.session = async_sessionmaker(self.engine, expire_on_commit=False)()
        self.addAsyncCleanup(self.session.close)
        self.task = models.Task(id="task", title="Fixture", status="doing")
        self.version = am.PluginVersion(id="version", plugin_id="plugin", version="1", checksum="fixture", enabled=True,
            trust_state="approved", manifest={}, workflow={"nodes": [{"key": "verify", "type": "quality"}]})
        self.binding = am.PluginBinding(id="binding", plugin_id="plugin", version_id="version", enabled=True)
        self.session.add_all([self.task, self.version, self.binding, am.Plugin(id="plugin", key="fixture", name="Fixture", enabled=True)])
        await self.session.commit()
        context = patch.object(plugin_route_readiness, "context_for_task", AsyncMock(return_value={}))
        context.start()
        self.addCleanup(context.stop)

    async def test_catalog_without_project_can_warn_but_actual_start_rejects(self):
        catalog = await plugin_readiness.binding_readiness(self.session, self.version, None, None)
        self.assertTrue(catalog["ok"])
        self.assertTrue(catalog["warnings"])
        with self.assertRaisesRegex(ValueError, "工程|仓库"):
            await workflow_runs.start(self.session, self.task, self.binding, {}, notify=False)
        self.assertEqual(list((await self.session.scalars(select(am.WorkflowRun))).all()), [])
        self.assertEqual(list((await self.session.scalars(select(am.WorkflowOutbox))).all()), [])

    async def test_multiple_project_repositories_require_an_explicit_target(self):
        self.session.add(models.Project(id="project", name="Fixture"))
        self.task.project_id = "project"
        self.session.add_all([models.Repo(id=rid, name=rid, project_id="project", git_url="https://example.invalid/" + rid, merge_branch="main") for rid in ("one", "two")])
        await self.session.commit()
        with self.assertRaisesRegex(ValueError, "工程|仓库"):
            await workflow_runs.start(self.session, self.task, self.binding, {}, notify=False)
        self.assertEqual(list((await self.session.scalars(select(am.WorkflowRun))).all()), [])

    async def test_file_only_workflow_can_start_without_a_repository(self):
        self.version.workflow = {"nodes": [{"key": "publish", "type": "publish"}]}
        await self.session.commit()
        run = await workflow_runs.start(self.session, self.task, self.binding, {}, notify=False)
        self.assertEqual(run.state, "running")

    async def test_dispatch_keeps_preupgrade_stored_instruction_while_source_desktop_is_offline(self):
        from app.services import agent_route_selection, ai_exec, runner_hub, workflow_engine

        turn = {"conversationId": "local-chat", "turnId": "original-turn"}
        self.session.add(models.Client(id="desktop", platform="win32", auth_state="active", user_ref="owner"))
        self.task.owner_client_id = "desktop"
        self.version.workflow = {"nodes": [{"key": "prepare", "type": "ai"}]}
        await self.session.commit()
        instruction = "Keep the original workflow input"
        dispatch = Mock(return_value={"ok": True, "issueId": "workflow-ref", "provider": "runner",
                                      "runnerId": "execution-runner"})
        with patch.object(runner_hub, "for_client", return_value=None), \
                patch.object(agent_route_selection, "resolve_sync", return_value={"agent": {"name": "fixture"}}), \
                patch.object(ai_exec, "dispatch_sync", dispatch):
            run = await workflow_runs.start(self.session, self.task, self.binding, {}, actor_id="owner",
                                            instruction=instruction, notify=False)
            # Older Hub databases already contain the original instruction inline.
            self.task.work_routing = {"conversationTurn": {**turn, "executor": "workflow", "state": "running"}}
            run.context = {**run.context, "conversationTurn": turn}
            await self.session.commit()
            run_id = run.id
            self.session.expire_all()
            saved = await self.session.get(am.WorkflowRun, run_id)
            self.assertEqual(saved.context["instruction"], instruction)
            clock = datetime.now(timezone.utc) + timedelta(seconds=2)
            with patch.object(workflow_engine, "_now", return_value=clock):
                await workflow_engine.tick(self.session)
                await workflow_engine.tick(self.session)

        node = (await self.session.scalars(select(am.NodeRun).where(am.NodeRun.run_id == run_id))).one()
        outbox = (await self.session.scalars(select(am.WorkflowOutbox).where(am.WorkflowOutbox.run_id == run_id))).one()
        self.assertEqual((node.state, node.attempt, outbox.status), ("running", 1, "done"))
        self.assertEqual(node.executor["ref"], "workflow-ref")
        dispatch.assert_called_once()
        self.assertIn(instruction, dispatch.call_args.args[4]["brief"])

    async def test_conversation_workflow_resumes_instruction_from_its_desktop(self):
        from fastapi import HTTPException
        from app.services import runner_hub
        from app.services.runner_content_store import Store
        scope = {"conversationId": "local-chat", "turnId": "turn"}
        self.session.add(models.Client(id="mac", platform="darwin/arm64", auth_state="active", user_ref="owner"))
        self.session.add(am.RunnerNode(id="endpoint", client_id="mac", owner_user_id="owner", auth_state="active"))
        await self.session.flush()
        self.task.owner_client_id = "mac"
        self.task.work_routing = {"conversationTurn": {**scope, "executor": "workflow", "state": "running"}}
        self.version.workflow = {"nodes": [{"key": "publish", "type": "publish"}]}
        await self.session.commit()
        instruction = "private-chat and /private/local/material " * 750
        with tempfile.TemporaryDirectory() as folder:
            store = Store(folder)
            async def call(op, body, timeout):
                return store.handle({"op": op, **body})
            runner = SimpleNamespace(id="endpoint", client_id="mac", owner_user_id="owner", org_id="",
                caps=["conversationContent1", "desktopCapabilities1"], alive=lambda: True, call=call)
            with patch.object(runner_hub, "for_client", return_value=runner), patch.object(runner_hub, "get", return_value=runner):
                run = await workflow_runs.start(self.session, self.task, self.binding, {}, actor_id="owner",
                    instruction=instruction, conversation_turn=scope, notify=False)
                run_id = run.id
                self.session.expire_all()
                run = await self.session.get(am.WorkflowRun, run_id)
                task = await self.session.get(models.Task, "task")
                self.assertEqual(run.context["conversationTurn"], scope)
                self.assertNotIn("instruction", run.context)
                self.assertNotIn("private-chat", str(run.context))
                self.assertEqual(await workflow_runs.node_instruction(self.session, task, run), instruction.strip())
                for field in (am.NodeRun.input, am.WorkflowOutbox.payload, am.WorkflowEvent.detail, models.TaskEvent.detail):
                    self.assertNotIn("private-chat", str(list(await self.session.scalars(select(field)))))
                with patch.object(runner_hub, "for_client", return_value=None):
                    with self.assertRaises(workflow_runs.WorkflowInstructionUnavailable):
                        await workflow_runs.node_instruction(self.session, task, run)
                    enrollment = await self.session.get(am.RunnerNode, "endpoint")
                    enrollment.auth_state = "revoked"
                    await self.session.commit()
                    with self.assertRaises(HTTPException) as denied:
                        await workflow_runs.node_instruction(self.session, task, run)
                    self.assertEqual(denied.exception.status_code, 403)

    async def test_offline_desktop_never_falls_back_to_inline_workflow_instruction(self):
        from fastapi import HTTPException
        from app.services import runner_hub
        scope = {"conversationId": "private-chat", "turnId": "turn"}
        self.session.add(models.Client(id="mac", platform="darwin", auth_state="active", user_ref="owner"))
        await self.session.flush()
        self.task.owner_client_id = "mac"
        self.task.work_routing = {"conversationTurn": {**scope, "executor": "workflow", "state": "running"}}
        self.version.workflow = {"nodes": [{"key": "publish", "type": "publish"}]}
        await self.session.commit()
        with patch.object(runner_hub, "for_client", return_value=None), self.assertRaises(HTTPException):
            await workflow_runs.start(self.session, self.task, self.binding, {}, actor_id="owner",
                instruction="private content", conversation_turn=scope, notify=False)
        self.assertEqual(list(await self.session.scalars(select(am.WorkflowRun))), [])
        self.assertEqual(list(await self.session.scalars(select(am.WorkflowOutbox))), [])

    async def test_source_desktop_reconnect_dispatches_the_same_node_only_once(self):
        from app.services import agent_route_selection, ai_exec, runner_hub, workflow_engine
        from app.services.runner_content_store import Store

        scope = {"conversationId": "local-chat", "turnId": "original-turn"}
        self.session.add(models.Client(id="desktop", platform="win32", auth_state="active", user_ref="owner"))
        self.session.add(am.RunnerNode(id="source", client_id="desktop", owner_user_id="owner", auth_state="active"))
        self.task.owner_client_id = "desktop"
        self.task.work_routing = {"conversationTurn": {**scope, "executor": "workflow", "state": "running"}}
        self.version.workflow = {"nodes": [{"key": "prepare", "type": "ai"}]}
        await self.session.commit()
        instruction = "Keep the original workflow input"

        with tempfile.TemporaryDirectory() as folder, patch.object(
                agent_route_selection, "resolve_sync", return_value={"agent": {"name": "fixture"}}):
            store = Store(folder)

            async def content_call(op, body, timeout):
                return store.handle({"op": op, **body})

            source = SimpleNamespace(id="source", client_id="desktop", owner_user_id="owner", org_id="",
                caps=["conversationContent1", "desktopCapabilities1"], alive=lambda: True, call=content_call)
            with patch.object(runner_hub, "for_client", return_value=source), patch.object(runner_hub, "get", return_value=source):
                run = await workflow_runs.start(self.session, self.task, self.binding, {}, actor_id="owner",
                    instruction=instruction, conversation_turn=scope, notify=False)
            run_id = run.id
            node = (await self.session.scalars(select(am.NodeRun).where(am.NodeRun.run_id == run_id))).one()
            outbox = (await self.session.scalars(select(am.WorkflowOutbox).where(am.WorkflowOutbox.run_id == run_id))).one()
            node_id, outbox_id = node.id, outbox.id
            clock = datetime.now(timezone.utc) + timedelta(seconds=2)
            dispatch = Mock(return_value={"ok": True, "issueId": "workflow-ref", "provider": "runner",
                                          "runnerId": "execution-runner"})
            with patch.object(workflow_engine, "_now", side_effect=lambda: clock), \
                    patch.object(ai_exec, "dispatch_sync", dispatch):
                with patch.object(runner_hub, "for_client", return_value=None):
                    await workflow_engine.tick(self.session)
                self.session.expire_all()
                node = await self.session.get(am.NodeRun, node_id)
                outbox = await self.session.get(am.WorkflowOutbox, outbox_id)
                self.assertEqual((node.state, outbox.status), ("queued", "pending"))
                self.assertIsNone(node.started_at)
                self.assertEqual(node.output["scheduling"]["state"], "waiting_source")
                self.assertEqual(outbox.attempts, 1)
                dispatch.assert_not_called()

                for attempt, code in enumerate(("RUNNER_CONNECTION_ERROR", "CLUSTER_RUNNER_UNAVAILABLE"), start=2):
                    clock += timedelta(seconds=31)
                    source.call = AsyncMock(return_value={"ok": False, "code": code})
                    with patch.object(runner_hub, "for_client", return_value=source), \
                            patch.object(runner_hub, "get", return_value=source):
                        await workflow_engine.tick(self.session)
                    self.session.expire_all()
                    node = await self.session.get(am.NodeRun, node_id)
                    outbox = await self.session.get(am.WorkflowOutbox, outbox_id)
                    self.assertEqual((node.state, outbox.status), ("queued", "pending"))
                    self.assertEqual(outbox.attempts, attempt)
                    dispatch.assert_not_called()

                clock += timedelta(seconds=31)
                source.call = content_call
                with patch.object(runner_hub, "for_client", return_value=source), \
                        patch.object(runner_hub, "get", side_effect=lambda runner_id: source if runner_id == source.id else None):
                    await workflow_engine.tick(self.session)
                    await workflow_engine.tick(self.session)

            self.session.expire_all()
            node = await self.session.get(am.NodeRun, node_id)
            outbox = await self.session.get(am.WorkflowOutbox, outbox_id)
            self.assertEqual((node.state, outbox.status), ("running", "done"))
            self.assertEqual(node.executor["ref"], "workflow-ref")
            self.assertNotIn("scheduling", node.output)
            dispatch.assert_called_once()
            self.assertIn(instruction, dispatch.call_args.args[4]["brief"])
            event_kinds = list(await self.session.scalars(
                select(am.WorkflowEvent.kind).where(am.WorkflowEvent.run_id == run_id)))
            self.assertEqual(event_kinds.count("node.waiting"), 1)
            self.assertEqual(event_kinds.count("node.started"), 1)
            self.assertNotIn("node.failed", event_kinds)

    async def _cancel_while_reading_instruction(self, *, disconnect: bool):
        from app.services import agent_route_selection, ai_exec, runner_hub, workflow_control, workflow_engine
        from app.services.runner_content_store import Store

        scope = {"conversationId": "local-chat", "turnId": "cancelled-turn"}
        self.session.add(models.Client(id="desktop", platform="win32", auth_state="active", user_ref="owner"))
        self.session.add(am.RunnerNode(id="source", client_id="desktop", owner_user_id="owner", auth_state="active"))
        self.task.owner_client_id = "desktop"
        self.task.work_routing = {"conversationTurn": {**scope, "executor": "workflow", "state": "running"}}
        self.version.workflow = {"nodes": [{"key": "prepare", "type": "ai"}]}
        await self.session.commit()
        other_hub = async_sessionmaker(self.engine, expire_on_commit=False)
        reads = 0

        with tempfile.TemporaryDirectory() as folder, patch.object(
                agent_route_selection, "resolve_sync", return_value={"agent": {"name": "fixture"}}):
            store = Store(folder)

            async def content_call(op, body, timeout):
                nonlocal reads
                if op == "content.read":
                    reads += 1
                    async with other_hub() as session:
                        run = await session.get(am.WorkflowRun, run_id)
                        # A different Hub process can commit cancellation while
                        # this process holds its own asyncio workflow lock.
                        await workflow_control._mark_cancelled(session, run, "owner", "Cancelled during source read")
                    if disconnect:
                        return {"ok": False, "code": "RUNNER_CONNECTION_ERROR"}
                return store.handle({"op": op, **body})

            source = SimpleNamespace(id="source", client_id="desktop", owner_user_id="owner", org_id="",
                caps=["conversationContent1", "desktopCapabilities1"], alive=lambda: True, call=content_call)
            with patch.object(runner_hub, "for_client", return_value=source), \
                    patch.object(runner_hub, "get", return_value=source):
                run = await workflow_runs.start(self.session, self.task, self.binding, {}, actor_id="owner",
                    instruction="Pinned source instruction", conversation_turn=scope, notify=False)
                run_id = run.id
                with patch.object(ai_exec, "dispatch_sync", return_value={"ok": True, "issueId": "unexpected"}) as dispatch:
                    await workflow_engine.tick(self.session)
                    dispatch.assert_not_called()

        self.assertEqual(reads, 1)
        self.session.expire_all()
        run = await self.session.get(am.WorkflowRun, run_id)
        node = (await self.session.scalars(select(am.NodeRun).where(am.NodeRun.run_id == run_id))).one()
        outbox = (await self.session.scalars(select(am.WorkflowOutbox).where(am.WorkflowOutbox.run_id == run_id))).one()
        self.assertEqual((run.state, node.state, outbox.status), ("cancelled", "cancelled", "done"))
        self.assertEqual(node.error, "Cancelled during source read")
        self.assertIsNone(node.started_at)
        self.assertEqual((outbox.lease_owner, outbox.lease_until), ("", None))
        event_kinds = list(await self.session.scalars(
            select(am.WorkflowEvent.kind).where(am.WorkflowEvent.run_id == run_id)))
        self.assertIn("run.cancelled", event_kinds)
        self.assertTrue({"node.started", "node.failed", "node.waiting"}.isdisjoint(event_kinds))

    async def test_successful_source_read_cannot_revive_a_cancelled_workflow(self):
        await self._cancel_while_reading_instruction(disconnect=False)

    async def test_failed_source_read_cannot_requeue_a_cancelled_workflow(self):
        await self._cancel_while_reading_instruction(disconnect=True)

    async def test_unique_ready_project_repository_is_still_inherited(self):
        self.session.add(models.Project(id="project", name="Fixture"))
        self.task.project_id = "project"
        self.session.add(models.Repo(id="only", name="Only", project_id="project", git_url="https://example.invalid/only", merge_branch="main"))
        await self.session.commit()
        run = await workflow_runs.start(self.session, self.task, self.binding, {}, notify=False)
        self.assertEqual(run.state, "running")
        self.assertEqual(self.task.repo_id, "only")

    async def test_unready_selected_repository_cannot_use_another_ready_repository(self):
        self.session.add(models.Project(id="project", name="Fixture"))
        self.task.project_id = "project"
        self.task.repo_id = "unready"
        self.session.add_all([
            models.Repo(id="ready", name="Ready", project_id="project", git_url="https://example.invalid/ready", merge_branch="main"),
            models.Repo(id="unready", name="Unready", project_id="project", git_url="", merge_branch="main"),
        ])
        await self.session.commit()
        with self.assertRaisesRegex(ValueError, "仓库地址|合并分支"):
            await workflow_runs.start(self.session, self.task, self.binding, {}, notify=False)
        self.assertEqual(list((await self.session.scalars(select(am.WorkflowRun))).all()), [])


if __name__ == "__main__":
    unittest.main()
