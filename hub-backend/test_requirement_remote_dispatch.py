"""Exercise requirement HTTP dispatch with real target authorization and routing.

Only model configuration and the final Runner transport are isolated fixtures.
No live database, model, Runner process, or user workspace is accessed.
"""
import asyncio
import hashlib
import importlib
import hashlib
import io
import os
import sqlite3
import tempfile
import threading
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, patch

os.environ.update(DATABASE_URL="sqlite+aiosqlite:///:memory:",
                  AUTH_SECRET="requirement-routing-isolated-test-secret",
                  ADMIN_PASS="requirement-routing-fixture-password")

import httpx
from fastapi import FastAPI, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from app import models, automation_models as am
from app.api import attachments, task_options, tasks
from app.conversation_handoff_models import ConversationHandoff
from app.db import get_session
from app.deps import authenticated_client, current_client
from app.services import (ai_exec, ai_remote, cloud_conversations, conversation_handoffs, dispatch_attempts,
                          dispatch_identity, dispatch_reconcile, execution_sessions, runner_hub, task_dispatch,
                          task_execution_model, task_execution_options)
from test_unified_requirements import _schema_template

for model_file in (Path(__file__).parent / "app").glob("*models.py"):
    importlib.import_module("app." + model_file.stem)


class RequirementRemoteDispatchTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # Clone the complete schema into a private database for each test.
        # Avoid rebuilding every table through the async driver on every case.
        memory_name = "soduwork_remote_dispatch_" + uuid.uuid4().hex
        anchor = sqlite3.connect(f"file:{memory_name}?mode=memory&cache=shared", uri=True)
        self.addCleanup(anchor.close)
        with closing(sqlite3.connect(_schema_template())) as source:
            source.backup(anchor)
        self.engine = create_async_engine(
            f"sqlite+aiosqlite:///file:{memory_name}?mode=memory&cache=shared&uri=true")
        self.addAsyncCleanup(self.engine.dispose)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        self.client = models.Client(id="phone", user_ref="owner", auth_state="active")
        async with self.sessions() as session:
            session.add_all([
                models.OrgUnit(id="team", name="Team"),
                models.User(id="owner", username="owner", org_id="team", is_active=True),
                models.User(id="other", username="other", org_id="team", is_active=True),
                self.client,
                models.Client(id="desktop", user_ref="owner", auth_state="active"),
                models.Client(id="other-device", user_ref="other", auth_state="active"),
                models.Task(id="r3", title="Isolated R3", owner_client_id="phone",
                            owner_user_id="owner", status="todo",
                            work_routing={"requiredAgentCapabilities": ["files", "terminal"]}),
                am.RunnerNode(id="cloud", owner_user_id="owner", org_id="team"),
            ])
            await session.commit()
        self.runner = runner_hub._Runner(None, {
            "runnerId": "cloud", "host": "Cloud fixture", "version": "999.0.0",
            "workRoot": "/isolated/runner", "agents": [{"key": "pi", "name": "Pi"}],
            "skills": [], "caps": ["handoff1", "conversationContent1", "admit1"],
            "capabilities": {"schemaVersion": 3, "available": ["files", "terminal"]},
        })
        from app.services.runner_content_store import Store
        store = Store(self.enterContext(tempfile.TemporaryDirectory()))
        async def content_rpc(op, packet, **kwargs):
            return store.handle({"op": op, **packet})
        self.runner.call = content_rpc
        self.runner.owner_user_id = "owner"
        self.runner.org_id = "team"
        self.runner.ready = True
        self.runner.dispatch_mode = "accepting"
        self.runner.alive = lambda: True
        self.calls = []
        self.dispatched_files = []

        def dispatch(cfg, task, files, picked, extra):
            self.calls.append((cfg, picked, extra))
            self.dispatched_files.append(files)
            return {"ok": True, "issueId": dispatch_identity.execution_ref(extra["dispatchId"]),
                    "runnerId": picked["runnerId"], "runnerClientId": picked["clientId"],
                    "files": len(files or []),
                    "host": picked["host"], "assigneeId": picked["id"],
                    "assigneeCli": "pi", "state": "running"}

        async def model(session, client, ctx, *args, **kwargs):
            llm = {"base": "http://fixture.invalid", "key": "fixture", "model": "fixture"}
            out = ai_exec.with_llm(ctx, llm)
            out["_managedModelSelection"] = {"provider": "fixture", "model": llm["model"],
                                              "configRevision": "fixture-config", "runtimeRevision": "fixture-runtime"}
            return out, {}

        self.patches = [
            patch.dict(runner_hub._RUNNERS, {"cloud": self.runner}, clear=True),
            patch.object(dispatch_reconcile, "SessionLocal", self.sessions),
            patch("app.services.execution_host_policy.get_settings",
                  return_value=type("Settings", (), {"cloud_execution_runner_ids": "",
                                                       "hub_local_execution_enabled": False})()),
            patch("app.realtime.hub.publish", new_callable=AsyncMock),
            patch.object(ai_exec, "load", new=AsyncMock(return_value={
                "provider": "local", "cfg": {"git": {"token": "fixture-git"}},
            })),
            patch("app.services.model_catalog.resolve", AsyncMock(return_value={
                "provider": "fixture", "base": "http://fixture.invalid", "key": "fixture",
                "model": "fixture", "configRevision": "config-a", "runtimeRevision": "runtime-a"})),
            patch.object(ai_exec, "with_project_context",
                         new=AsyncMock(side_effect=lambda session, extra, *args: extra)),
            patch.object(ai_remote, "dispatch_sync", side_effect=dispatch),
            patch.object(task_dispatch, "_attach_skills", new=AsyncMock()),
        ]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)
        app = FastAPI()
        app.include_router(tasks.router)
        app.include_router(attachments.router)
        app.include_router(task_options.router)

        async def db():
            async with self.sessions() as session:
                yield session

        app.dependency_overrides[get_session] = db
        app.dependency_overrides[current_client] = lambda: self.client
        app.dependency_overrides[authenticated_client] = lambda: self.client
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture")
        self.addAsyncCleanup(self.http.aclose)

    def body(self, **runner_fields):
        return {"assigneeId": "local:pi", "assigneeType": "agent",
                "executionContext": {"strategy": "direct", "agent": {"id": "local:pi"},
                    "location": {"mode": "remote"},
                    "runner": {"mode": "remote", "runnerId": "cloud", **runner_fields}}}

    async def post(self, body=None):
        return await self.http.post("/api/v1/tasks/r3/ai-dispatch", json=self.body() if body is None else body)

    async def catalog(self, **body):
        response = await self.http.post("/api/v1/task-execution-options", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def bind_desktop_runner(self, *, task_on_desktop=False):
        async with self.sessions() as session:
            row = await session.get(am.RunnerNode, self.runner.id)
            row.owner_user_id = None
            row.client_id = "desktop"
            if task_on_desktop:
                self.client = await session.get(models.Client, "desktop")
                task = await session.get(models.Task, "r3")
                task.owner_client_id = self.client.id
            await session.commit()
        self.runner.owner_user_id = ""
        self.runner.client_id = "desktop"
        self.runner.tags = [runner_hub.CLIENT_TAG]

    async def test_handoff_checks_confirmed_model_at_commit_and_at_dispatch(self):
        original = {"base": "http://fixture.invalid", "key": "fixture", "provider": "provider-a",
                    "model": "same-name", "configRevision": "config-a", "runtimeRevision": "runtime-a"}
        changed = {**original, "configRevision": "config-b"}
        source = {"adapterId": "pi", "modelName": "same-name", "sessionId": "fixture", "title": "handoff", "goal": ""}
        digest = hashlib.sha256(b"archive").hexdigest()
        options = {"sha256": digest, "assigneeId": "runner:cloud:pi", "model": "same-name",
                   "instruction": "Continue the review"}
        for timing in ("before-commit", "at-dispatch"):
            revisions = [original, changed] if timing == "before-commit" else [original] * 3 + [changed]
            with (
                self.subTest(timing=timing),
                patch("app.services.model_catalog.resolve", AsyncMock(side_effect=revisions)),
                patch("app.services.portable_workspace.validate", return_value={"source": source}),
                patch("app.services.storage.put", return_value="local"),
            ):
                async with self.sessions() as session:
                    await conversation_handoffs.prepare(session, self.client, timing, b"archive", options)
                    row = await conversation_handoffs.get(session, self.client, timing)
                    self.assertEqual(row.options["managedModelSelection"],
                        {k: original[k] for k in ("provider", "model", "configRevision", "runtimeRevision")})
                    if timing == "before-commit":
                        with self.assertRaises(HTTPException) as caught:
                            await conversation_handoffs.commit(session, self.client, timing, digest)
                        self.assertEqual(caught.exception.status_code, 409)
                        self.assertIn("配置版本已变化", caught.exception.detail)
                    else:
                        # commit() reloads its authenticated client on rollback.
                        client = await session.get(models.Client, self.client.id)
                        with self.assertRaises(conversation_handoffs.ModelConfirmationRequired):
                            await conversation_handoffs.commit(session, client, timing, digest)
                        receipt = conversation_handoffs.public(await conversation_handoffs.get(session, client, timing))
                        self.assertEqual(receipt["phase"], "prepared")
                        self.assertIn("配置版本已变化", receipt["error"])
            self.assertEqual(self.calls, [])

    async def test_dispatch_requires_every_selected_preview_attachment(self):
        async with self.sessions() as session:
            for index in range(6):
                session.add(models.Attachment(id=str(index), task_id="r3", filename=f"{index}.txt",
                    size=4, storage_key=str(index), evidence_meta={"sha256": hashlib.sha256(b"good").hexdigest()}))
            await session.commit()
        preview = await self.http.post("/api/v1/tasks/r3/ai-preview", json={})
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.json()["carried"]["files"], [f"{index}.txt" for index in range(5)])
        self.assertEqual(preview.json()["carried"]["omittedFiles"], ["5.txt"])
        self.assertIn("5.txt", preview.json()["description"])

        for failure in (FileNotFoundError(), b"bad!", b"x", b"large"):
            opened = []

            def read(key, backend):
                opened.append(key)
                if key == "1":
                    if isinstance(failure, Exception):
                        raise failure
                    return io.BytesIO(failure)
                return io.BytesIO(b"good")

            with self.subTest(failure=failure), patch("app.services.storage.open_stream", side_effect=read):
                response = await self.post()
                self.assertEqual(response.status_code, 409, response.text)
                self.assertIn("1.txt", response.json()["detail"]["message"])
                self.assertEqual(opened, ["0", "1"])
                self.assertEqual(self.calls, [])
        with patch("app.services.storage.open_stream", side_effect=lambda *args: io.BytesIO(b"good")):
            response = await self.post()
            self.assertEqual(response.status_code, 200, response.text)
        async with self.sessions() as session:
            event = await ai_exec.last_dispatch_event(session, "r3")
            digest = hashlib.sha256(b"good").hexdigest()
            self.assertEqual(event.detail["carried"]["inputManifest"], [
                {"id": str(i), "name": f"{i}.txt", "size": 4, "sha256": digest} for i in range(5)])

    async def test_confirmed_inputs_reject_deletion_and_same_name_replacement_until_previewed_again(self):
        digest = hashlib.sha256(b"good").hexdigest()
        async with self.sessions() as session:
            session.add(models.Attachment(id="original", task_id="r3", filename="brief.txt",
                size=4, storage_key="original", evidence_meta={"sha256": digest}))
            await session.commit()
        preview = await self.http.post("/api/v1/tasks/r3/ai-preview", json={})
        self.assertEqual(preview.status_code, 200, preview.text)
        confirmed = preview.json()["carried"]["inputManifest"]
        self.assertEqual(confirmed, [{"id": "original", "name": "brief.txt", "size": 4, "sha256": digest}])
        with patch("app.services.storage.delete"):
            deleted = await self.http.delete("/api/v1/attachments/original")
        self.assertEqual(deleted.status_code, 200, deleted.text)
        body = {**self.body(), "inputManifest": confirmed}
        response = await self.post(body)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn("重新预览", response.json()["detail"]["message"])
        self.assertIn("brief.txt", response.json()["detail"]["message"])
        self.assertEqual(self.calls, [])
        # Legacy rows have no stored checksum. Their preview is still bound to the exact bytes.
        async with self.sessions() as session:
            session.add(models.Attachment(id="replacement", task_id="r3", filename="brief.txt",
                size=4, storage_key="replacement"))
            await session.commit()
        with patch("app.services.storage.open_stream", side_effect=lambda *args: io.BytesIO(b"good")):
            response = await self.post(body)
            self.assertEqual(response.status_code, 409, response.text)
            self.assertIn("brief.txt", response.json()["detail"]["message"])
            self.assertEqual(self.calls, [])
            preview = await self.http.post("/api/v1/tasks/r3/ai-preview", json={})
            self.assertEqual(preview.status_code, 200, preview.text)
            body["inputManifest"] = preview.json()["carried"]["inputManifest"]
        self.assertEqual(body["inputManifest"], [{**confirmed[0], "id": "replacement"}])
        with patch("app.services.storage.open_stream", side_effect=lambda *args: io.BytesIO(b"edit")):
            response = await self.post(body)
            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual(self.calls, [])
        with patch("app.services.storage.open_stream", side_effect=lambda *args: io.BytesIO(b"good")):
            response = await self.post(body)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(len(self.calls), 1)

    async def test_catalog_cloud_selection_dispatches_exact_runner_once(self):
        result = await self.catalog(taskId="r3")
        self.assertEqual([target["runnerId"] for target in result["executionTargets"]], ["cloud"])
        catalog = result["substrates"]
        self.assertEqual(len(catalog), 1)
        location = catalog[0]["locations"][0]
        self.assertEqual(location["runnerKind"], "cloud")
        body = self.body(runnerId=location["runnerId"])
        body["assigneeId"] = catalog[0]["key"]
        response = await self.post(body)
        self.assertEqual(response.status_code, 200, response.text)
        again = await self.post(body)
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["issueId"], response.json()["issueId"])
        self.assertEqual(len(self.calls), 1)
        cfg, picked, extra = self.calls[0]
        self.assertEqual(picked["id"], "runner:cloud:pi")
        self.assertEqual(cfg["allowedRunners"], ["cloud"])
        self.assertNotIn("git", cfg)
        async with self.sessions() as session:
            executions = list((await session.scalars(select(am.ExecutionSession))).all())
            self.assertEqual([row.runner_id for row in executions], ["cloud"])
            self.assertEqual((await session.get(models.Task, "r3")).status, "doing")
        detail = await self.http.get("/api/v1/tasks/r3")
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertEqual(detail.json()["ai"]["engine"], "pi")

    async def test_default_device_scope_is_unchanged_without_remote_choice(self):
        response = await self.post({"assigneeId": "local:pi", "assigneeType": "agent"})
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)

    async def test_cloud_model_change_at_dispatch_requires_confirmation_before_runner_call(self):
        await self.check_cloud_model_change_at_dispatch("C")

    async def test_cloud_model_unavailable_at_dispatch_can_be_retried_when_restored(self):
        await self.check_cloud_model_change_at_dispatch(None)

    async def check_cloud_model_change_at_dispatch(self, replacement):
        body = {"sessionId": "cloud-frozen-model", "agentId": "pi", "text": "Summarize this report",
                "targetRunnerId": "cloud"}
        revision = "B"
        dispatch = task_dispatch.dispatch

        async def prepare(session, client, ctx, *args, **kwargs):
            if revision is None:
                raise task_execution_model.ManagedModelUnavailable("fixture model unavailable")
            llm = {"base": "http://fixture.invalid", "key": "fixture", "model": "fixture-model"}
            out = ai_exec.with_llm(ctx, llm)
            out["_managedModelSelection"] = {"provider": "fixture", "model": llm["model"],
                                              "configRevision": revision, "runtimeRevision": "test-runtime"}
            return out, {}

        async def launch(*args, **kwargs):
            nonlocal revision
            revision = replacement
            return await dispatch(*args, **kwargs)

        request_id = "frozen-model"
        row_id = conversation_handoffs.identity(self.client.id, request_id)
        with patch.object(task_execution_model, "prepare", new=prepare):
            async with self.sessions() as session:
                client = await session.get(models.Client, self.client.id)
                with patch.object(task_dispatch, "dispatch", new=launch), self.assertRaises(HTTPException) as conflict:
                    await cloud_conversations.create(session, client, request_id, body, [])
                assert conflict.exception.status_code == 409
                assert self.calls == []
                row = await session.get(ConversationHandoff, row_id)
                state = conversation_handoffs.public(row)
                assert (state["phase"], state["accepted"], state["canAbort"]) == ("prepared", False, True)
                assert row.options["managedModelSelection"]["configRevision"] == (replacement or "B")
            if revision is None:
                revision = "B"
            async with self.sessions() as session:
                client = await session.get(models.Client, self.client.id)
                accepted = await cloud_conversations.create(
                    session, client, request_id, body, [], confirmation_generation=state["confirmationGeneration"])
                assert (accepted["phase"], accepted["accepted"]) == ("committed", True)
                assert len(self.calls) == 1

    async def test_personal_direct_grant_survives_artifacts_and_expires_on_new_dispatch(self):
        response = await self.post()
        self.assertEqual(response.status_code, 200, response.text)
        ref = response.json()["issueId"]
        async with self.sessions() as session:
            now = datetime.now(timezone.utc) + timedelta(seconds=1)
            session.add(models.TaskEvent(task_id="r3", kind=ai_exec.EV_ARTIFACTS, at=now, detail={"ref": ref}))
            await session.flush()
            snapshot = {"taskId": "r3", "ref": ref, "state": "running", "round": 2, "seq": 1}
            updates = await execution_sessions.ingest_runner_snapshots(session, self.runner, [snapshot])
            self.assertEqual(updates[0]["session"]["round"], 2)
            session.add(models.TaskEvent(task_id="r3", kind=ai_exec.EV_DISPATCH_STARTED,
                        at=now + timedelta(seconds=1), detail={"expectedRef": "next-execution"}))
            await session.flush()
            self.assertFalse(await execution_sessions.ingest_runner_snapshots(session, self.runner, [snapshot]))

    async def test_lost_ack_recovers_the_exact_admission_without_restarting_it(self):
        from runner_main import Runner

        with tempfile.TemporaryDirectory() as root, patch(
                "app.services.local_base._data_root", return_value=root):
            runtime = Runner("http://fixture", "", "", "cloud", work_root=root)
            self.runner.boot_id = runtime.boot_id
            journal = runtime._admission._journal
            try:
                def lose_ack(cfg, task, files, picked, extra):
                    ref = dispatch_identity.execution_ref(extra["dispatchId"])
                    accepted, _, _ = runtime._admission.submit(
                        "dispatch:" + ref, ref, "task", "dispatch", {"task": {"id": task.id}})
                    self.assertTrue(accepted)
                    return {"ok": False, "uncertain": True, "runnerId": "cloud",
                            "runnerBootId": runtime.boot_id, "error": "lost ACK"}

                async def read_receipt(op, payload, timeout):
                    self.assertEqual(op, "job.has")
                    self.assertEqual(payload, {"ref": ref, "admissionKey": "dispatch:" + ref})
                    return await runtime._job({"op": op, **payload})

                with patch.object(ai_remote, "dispatch_sync", side_effect=lose_ack) as dispatch, \
                        patch.object(self.runner, "call", side_effect=read_receipt):
                    response = await self.post()
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertTrue(response.json()["pending"])
                    ref = response.json()["issueId"]
                    now = datetime.now(timezone.utc) + timedelta(minutes=1)
                    async with self.sessions() as session:
                        candidate, = await dispatch_reconcile.candidates(session, now=now)
                    observed = await dispatch_reconcile.probe(candidate)
                    # A delayed queued receipt cannot undo a newer heartbeat.
                    for state in ("running", "done"):
                        with self.subTest(heartbeat=state):
                            async with self.sessions() as session:
                                session.add(am.ExecutionSession(task_id="r3", ref=ref,
                                    runner_id="cloud", state=state, metadata_={"queuePosition": 0}))
                                await session.flush()
                                await dispatch_reconcile.apply_probe(session, candidate, observed)
                                row = await session.scalar(select(am.ExecutionSession))
                                self.assertEqual((row.state, row.metadata_["queuePosition"]), (state, 0))
                                await session.rollback()
                    async with self.sessions() as session:
                        await dispatch_reconcile.apply_probe(session, candidate, observed)
                        await session.commit()
                        row = await session.scalar(select(am.ExecutionSession))
                        self.assertEqual((row.state, row.started_at, row.metadata_["queuePosition"],
                                          row.metadata_["queueClass"]), ("queued", None, 1, "task"))
                    repeated = await self.post()
                    self.assertEqual((repeated.json()["issueId"], repeated.json()["state"]), (ref, "queued"))
                    self.assertEqual(dispatch.call_count, 1)
            finally:
                journal.close()

    async def test_already_persisted_queue_heartbeat_recovers_the_http_receipt(self):
        start = dispatch_attempts.start

        async def heartbeat_before_reply(session, task_id, *args, **kwargs):
            attempt = await start(session, task_id, *args, **kwargs)
            session.add(am.ExecutionSession(task_id=task_id, ref=dispatch_identity.execution_ref(attempt),
                runner_id="cloud", state="queued", metadata_={"queuePosition": 2, "queueClass": "task"}))
            await session.flush()
            return attempt

        with patch.object(dispatch_attempts, "start", side_effect=heartbeat_before_reply), \
                patch.object(ai_remote, "dispatch_sync", return_value={
                    "ok": False, "uncertain": True, "runnerId": "cloud", "error": "lost ACK"}):
            response = await self.post()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(response.json()["pending"])
        self.assertEqual(response.json()["state"], "queued")

    async def test_standalone_probe_uses_current_organization_and_registration(self):
        self.runner.owner_user_id = ""
        self.runner.boot_id = "original"
        attempt = uuid.uuid4().hex
        ref = dispatch_identity.execution_ref(attempt)
        now = datetime.now(timezone.utc) + timedelta(minutes=1)
        async with self.sessions() as session:
            node = await session.get(am.RunnerNode, self.runner.id)
            node.owner_user_id = None
            session.add(models.OrgUnit(id="new-team", name="New team"))
            session.add(models.TaskEvent(task_id="r3", kind=ai_exec.EV_DISPATCH_UNCERTAIN,
                detail={"attemptId": attempt, "expectedRef": ref, "runnerId": self.runner.id,
                        "runnerClientId": "", "runnerBootId": self.runner.boot_id}))
            await session.commit()
            candidate, = await dispatch_reconcile.candidates(session, now=now)

        for exists in (True, False):
            with self.subTest(exists=exists):
                data = {"has": exists, "persisted": exists, "inflight": False, "bootId": self.runner.boot_id,
                        "admissionDurable": True, "admissionKey": "dispatch:" + ref}
                with patch.object(self.runner, "call", AsyncMock(return_value={"ok": True, "data": data})) as rpc:
                    result = await dispatch_reconcile.probe(candidate)
                    self.assertEqual(result["state"], "confirmed" if exists else "not-started")
                    async with self.sessions() as session:
                        node = await session.get(am.RunnerNode, self.runner.id)
                        node.org_id = "new-team"
                        await session.commit()
                        action, _ = await dispatch_reconcile.apply_probe(session, candidate, result)
                        self.assertEqual(action, "stale")
                        self.assertEqual((await dispatch_reconcile._latest_state(session, "r3")).kind,
                                         ai_exec.EV_DISPATCH_UNCERTAIN)
                        await session.rollback()
                    # The registry update can precede the next Runner heartbeat.
                    self.assertEqual((await dispatch_reconcile.probe(candidate))["state"], "ambiguous")
                    self.runner.org_id = "new-team"
                    self.assertEqual((await dispatch_reconcile.probe(candidate))["state"], "ambiguous")
                    rpc.assert_awaited_once()
                    async with self.sessions() as session:
                        node = await session.get(am.RunnerNode, self.runner.id)
                        node.org_id = "team"
                        await session.commit()
                        self.runner.org_id = "team"
                        self.runner.boot_id = "replacement"
                        action, _ = await dispatch_reconcile.apply_probe(session, candidate, result)
                        self.assertEqual(action, "stale")
                        self.runner.boot_id = "original"

    async def test_hub_interrupted_after_routing_reconciles_without_resending(self):
        self.runner.boot_id = "original-boot"
        with patch.object(ai_remote, "dispatch_sync", side_effect=asyncio.CancelledError):
            with self.assertRaises(asyncio.CancelledError):
                await self.post()
        now = datetime.now(timezone.utc) + timedelta(seconds=91)
        async with self.sessions() as session:
            item, = await dispatch_reconcile.candidates(session, now=now)
            self.assertEqual((item.runner_id, item.runner_boot_id), ("cloud", "original-boot"))
            self.assertEqual(item.detail["admissionKey"], "dispatch:" + item.expected_ref)
            late = await dispatch_reconcile.status_for_uncertain(session, "r3", now=now)
            self.assertEqual(late, {"ref": item.expected_ref, "queueLeaseStatus": "unconfirmed",
                                    "queueLeaseReason": "no_runner_ack"})
            self.assertEqual(await dispatch_reconcile.status_for_uncertain(
                session, "r3", now=now - timedelta(seconds=30)), {"ref": item.expected_ref})
        negative = {"has": False, "persisted": False, "bootId": self.runner.boot_id}
        with patch.object(self.runner, "call", new=AsyncMock(return_value={"ok": True, "data": negative})):
            result = await dispatch_reconcile.probe(item)
        async with self.sessions() as session:
            action, _ = await dispatch_reconcile.apply_probe(session, item, result, now=now)
            self.assertEqual(action, "pending")  # The original send may still be in progress.
            event = await dispatch_reconcile._latest_state(session, "r3")
            self.assertIsNotNone(dispatch_attempts._existing_receipt(
                event, "todo", None, now + timedelta(hours=1)))
        preparing = {**negative, "has": True, "inflight": True, "ref": item.expected_ref,
                     "admissionKey": "dispatch:" + item.expected_ref}
        with patch.object(self.runner, "call", new=AsyncMock(return_value={"ok": True, "data": preparing})):
            result = await dispatch_reconcile.probe(item)
        async with self.sessions() as session:
            await dispatch_reconcile.apply_probe(session, item, result, now=now)
            await session.commit()
            self.assertEqual(await dispatch_reconcile.status_for_uncertain(
                session, "r3", now=now + timedelta(seconds=89)), {"ref": item.expected_ref})
            self.assertEqual(await dispatch_reconcile.status_for_uncertain(
                session, "r3", now=now + timedelta(seconds=90)), late)
        positive = {**negative, "has": True, "persisted": True, "ref": item.expected_ref,
                    "admissionKey": "dispatch:" + item.expected_ref, "state": "queued", "queuePosition": 1}
        with patch.object(self.runner, "call", new=AsyncMock(return_value={"ok": True, "data": positive})):
            result = await dispatch_reconcile.probe(item)
        async with self.sessions() as session:
            action, _ = await dispatch_reconcile.apply_probe(session, item, result, now=now)
            await session.commit()
            self.assertEqual(action, "confirmed")
            self.assertEqual(await dispatch_reconcile.status_for_uncertain(session, "r3", now=now), {})
        with patch.object(ai_remote, "dispatch_sync") as resend:
            again = await self.post()
            self.assertEqual((again.json()["issueId"], again.json()["state"]), (item.expected_ref, "queued"))
            resend.assert_not_called()

    async def test_late_rpc_reply_keeps_the_confirmation_from_the_worker(self):
        started = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()

        def late_reply(*_):
            loop.call_soon_threadsafe(started.set)
            if not release.wait(15):
                raise AssertionError("timed out waiting for the read-only receipt")
            return {"ok": False, "uncertain": True, "runnerId": "cloud", "error": "lost ACK"}

        with patch.object(ai_remote, "dispatch_sync", side_effect=late_reply) as send:
            request = asyncio.create_task(self.post())
            try:
                await asyncio.wait_for(started.wait(), 10)
                now = datetime.now(timezone.utc) + timedelta(seconds=91)
                async with self.sessions() as session:
                    item, = await dispatch_reconcile.candidates(session, now=now)
                    data = {"has": True, "persisted": True, "ref": item.expected_ref,
                            "admissionKey": "dispatch:" + item.expected_ref, "state": "queued",
                            "queuePosition": 3, "queueClass": "task"}
                    with patch.object(self.runner, "call", AsyncMock(return_value={"ok": True, "data": data})):
                        result = await dispatch_reconcile.probe(item)
                    await dispatch_reconcile.apply_probe(session, item, result, now=now)
                    await session.commit()
            finally:
                release.set()
            reply = await request
            self.assertEqual((reply.json()["state"], reply.json()["queuePosition"]), ("queued", 3))
            send.assert_called_once()
        async with self.sessions() as session:
            events = (await session.scalars(select(models.TaskEvent.kind).where(
                models.TaskEvent.kind.in_(ai_exec.KINDS_DISPATCH_STATE)))).all()
            self.assertCountEqual(events, [ai_exec.EV_DISPATCH_STARTED, ai_exec.EV_DISPATCHED])

    async def test_only_errors_after_the_route_commit_can_have_an_unknown_ack(self):
        with patch.object(dispatch_attempts, "pin_runner_route", side_effect=RuntimeError("write failed")), \
                patch.object(ai_remote, "dispatch_sync") as send:
            before = await self.post()
            self.assertEqual(before.status_code, 502, before.text)
            send.assert_not_called()
        async with self.sessions() as session:
            event = await dispatch_reconcile._latest_state(session, "r3")
            self.assertEqual(event.kind, ai_exec.EV_DISPATCH_FAILED)

        with patch.object(ai_remote, "dispatch_sync", side_effect=RuntimeError("reply processing failed")) as send:
            after = await self.post()
            self.assertEqual(after.status_code, 200, after.text)
            self.assertTrue(after.json()["pending"])
            repeated = await self.post()
            self.assertEqual(repeated.json()["issueId"], after.json()["issueId"])
            send.assert_called_once()
        async with self.sessions() as session:
            event = await dispatch_reconcile._latest_state(session, "r3")
            self.assertEqual((event.kind, event.detail["runnerId"]), (ai_exec.EV_DISPATCH_UNCERTAIN, "cloud"))

    async def test_offline_selected_target_never_falls_back_to_another_runner(self):
        async with self.sessions() as session:
            session.add(am.RunnerNode(id="alternative", client_id=self.client.id, org_id="team"))
            await session.commit()
        self.runner.id = "alternative"
        self.runner.owner_user_id = ""
        self.runner.client_id = self.client.id
        self.runner.tags = [runner_hub.CLIENT_TAG]
        with patch.dict(runner_hub._RUNNERS, {"alternative": self.runner}, clear=True):
            catalog = await self.catalog(taskId="r3")
            self.assertEqual([row["runnerId"] for row in catalog["substrates"][0]["locations"]],
                             ["alternative"])
            response = await self.post()
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)

    async def test_ownership_change_after_catalog_read_is_rejected(self):
        catalog = await self.catalog(taskId="r3")
        self.assertEqual([row["runnerId"] for row in catalog["executionTargets"]], ["cloud"])
        async with self.sessions() as session:
            row = await session.get(am.RunnerNode, "cloud")
            row.owner_user_id = "other"
            await session.commit()
        response = await self.post()
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)

    async def test_peer_desktop_is_hidden_and_rejected_for_requirement_execution(self):
        await self.bind_desktop_runner()
        directory = await self.catalog(taskId="r3")
        self.assertEqual(directory["availability"]["remoteTargetCount"], 0)
        self.assertFalse(directory["executionTargets"])
        self.assertFalse(directory["substrates"])
        async with self.sessions() as session:
            # Explicit conversation handoff retains its independent same-account scope.
            handoff_targets = await conversation_handoffs.targets(session, self.client)
            self.assertEqual([row["clientId"] for row in handoff_targets], ["desktop"])
        for body in (self.body(clientId="desktop"), self.body(),
                     {"assigneeId": "runner:cloud:pi"}):
            with self.subTest(body=body):
                response = await self.post(body)
                self.assertEqual(response.status_code, 409, response.text)
        response = await self.http.post("/api/v1/tasks/r3/ai-plan", json={"assigneeId": "runner:cloud:pi"})
        self.assertEqual(response.status_code, 400, response.text)
        self.assertFalse(self.calls)
        async with self.sessions() as session:
            self.assertNotIn("executionContext", (await session.get(models.Task, "r3")).work_routing)

    async def test_confirmed_connector_text_excludes_generated_task_and_review_instructions(self):
        await self.bind_desktop_runner(task_on_desktop=True)
        body = self.body(clientId="desktop")
        body["executionContext"]["location"]["mode"] = "local"
        body["executionContext"]["runner"]["mode"] = "local"
        scope = {"conversationId": "fixture-chat", "turnId": "fixture-turn"}
        async with self.sessions() as session:
            task = await session.get(models.Task, "r3")
            task.work_routing = {**task.work_routing, "conversationTurn": {
                **scope, "executor": "dispatch", "state": "running"}}
            await session.commit()
        body.update(conversationTurn=scope, brief="需求：#other\n补充说明\nMySQL #finance",
                    connectorUserText="MySQL #wrong")
        rejected = await self.post(body)
        self.assertEqual(rejected.status_code, 422, rejected.text)
        self.assertFalse(self.calls)
        body["connectorUserText"] = "MySQL #finance"
        response = await self.post(body)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(task_dispatch._attach_skills.await_args.kwargs["connector_user_text"], "MySQL #finance")
        self.assertNotIn("connectorUserText", self.calls[0][2])

    async def test_same_desktop_can_select_and_dispatch_its_embedded_runner(self):
        await self.bind_desktop_runner(task_on_desktop=True)
        directory = await self.catalog(taskId="r3")
        self.assertFalse(directory["executionTargets"])
        locations = directory["substrates"][0]["locations"]
        self.assertEqual([(item["mode"], item["runnerId"]) for item in locations], [("local", "cloud")])
        body = self.body(clientId="desktop")
        selection = body["executionContext"]
        selection["location"]["mode"] = "local"
        selection["runner"]["mode"] = "local"
        selection["runner"]["runnerId"] = "stale-local"
        response = await self.post(body)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)
        selection["runner"]["runnerId"] = locations[0]["runnerId"]
        response = await self.post(body)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.calls[0][1]["clientId"], "desktop")

    async def test_plan_default_selects_the_owner_device(self):
        await self.bind_desktop_runner(task_on_desktop=True)
        response = await self.http.post("/api/v1/tasks/r3/ai-plan", json={})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.calls[0][0]["allowedClients"], ["desktop"])

    async def test_conflicting_location_and_agent_are_rejected(self):
        bodies = [self.body(), self.body(), self.body(clientId="other-device")]
        bodies[0]["executionContext"]["location"]["mode"] = "local"
        bodies[1]["assigneeId"] = "runner:other:pi"
        for body in bodies:
            with self.subTest(body=body):
                response = await self.post(body)
                self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)

    async def test_direct_dispatch_passes_a_fresh_repository_plan_even_without_dev_flow(self):
        async with self.sessions() as session:
            session.add_all([
                models.Project(id="project", name="Project"),
                models.Repo(id="repo", project_id="project", name="Repo",
                            git_url="https://example.invalid/team/repo.git",
                            default_branch="main", local_dir="project-source"),
            ])
            await session.commit()
        response = await self.post({**self.body(), "repo": {"id": "repo", "branch": "release", "flow": False}})
        self.assertEqual(response.status_code, 200, response.text)
        cfg, picked, extra = self.calls[0]
        self.assertEqual(extra["workspacePolicy"], {
            "isolated": True, "isolationKey": extra["dispatchId"], "requireFresh": True,
        })
        repo = ai_remote._ctx_for_runner(extra, self.runner)["workspace"]["repo"]
        self.assertEqual(repo["gitUrl"], "https://example.invalid/team/repo.git")
        self.assertEqual(repo["branch"], "release")
        self.assertFalse(repo["flow"])

    async def test_confirmed_attachment_identity_survives_same_name_and_bytes(self):
        digest = hashlib.sha256(b"good").hexdigest()
        async with self.sessions() as session:
            session.add(models.Attachment(id="original", task_id="r3", filename="brief.txt",
                size=4, storage_key="original", evidence_meta={"sha256": digest}))
            await session.commit()

        preview_path = "/api/v1/tasks/r3/ai-preview"
        dispatch_path = "/api/v1/tasks/r3/ai-dispatch-confirmed"
        preview = await self.http.post(preview_path, json={})
        self.assertEqual(preview.status_code, 200, preview.text)
        original = {"id": "original", "name": "brief.txt", "size": 4, "sha256": digest}
        self.assertEqual(preview.json()["carried"]["inputManifest"], [original])

        body = {**self.body(), "inputManifest": [original]}
        async with self.sessions() as session:
            await session.delete(await session.get(models.Attachment, "original"))
            await session.commit()
        removed = await self.http.post(dispatch_path, json=body)
        self.assertEqual(removed.status_code, 409, removed.text)
        self.assertFalse(self.calls)
        async with self.sessions() as session:
            task = await session.get(models.Task, "r3")
            self.assertEqual(task.work_routing, {"requiredAgentCapabilities": ["files", "terminal"]})
            self.assertIsNone(await dispatch_reconcile._latest_state(session, task.id))

        async with self.sessions() as session:
            session.add(models.Attachment(id="replacement", task_id="r3", filename="brief.txt",
                size=4, storage_key="replacement"))
            await session.commit()
        with patch("app.services.storage.open_stream", side_effect=lambda *_: io.BytesIO(b"good")):
            replaced = await self.http.post(dispatch_path, json=body)
            self.assertEqual(replaced.status_code, 409, replaced.text)
            self.assertFalse(self.calls)
            preview = await self.http.post(preview_path, json={})
        self.assertEqual(preview.status_code, 200, preview.text)
        body["inputManifest"] = preview.json()["carried"]["inputManifest"]
        self.assertEqual(body["inputManifest"], [{**original, "id": "replacement"}])

        with patch("app.services.storage.open_stream", side_effect=lambda *_: io.BytesIO(b"edit")):
            changed = await self.http.post(dispatch_path, json=body)
        self.assertEqual(changed.status_code, 409, changed.text)
        self.assertFalse(self.calls)

        with patch("app.services.storage.open_stream", side_effect=lambda *_: io.BytesIO(b"good")):
            dispatched = await self.http.post(dispatch_path, json=body)
        self.assertEqual(dispatched.status_code, 200, dispatched.text)
        self.assertEqual(self.dispatched_files, [[("brief.txt", b"good", "application/octet-stream")]])

    async def test_selected_attachment_storage_failure_prevents_legacy_dispatch(self):
        async with self.sessions() as session:
            session.add(models.Attachment(id="file", task_id="r3", filename="brief.txt",
                size=4, storage_key="file", evidence_meta={"sha256": hashlib.sha256(b"good").hexdigest()}))
            await session.commit()

        for stored in (OSError("fixture read failure"), b"abc", b"abcde", b"edit"):
            with self.subTest(stored=stored):
                read = {"side_effect": stored} if isinstance(stored, OSError) else {
                    "side_effect": lambda *_, data=stored: io.BytesIO(data)}
                with patch("app.services.storage.open_stream", **read):
                    response = await self.post()
                self.assertEqual(response.status_code, 409, response.text)
                self.assertFalse(self.calls)

    async def test_confirmed_storage_read_does_not_hold_the_admission_lock(self):
        digest = hashlib.sha256(b"good").hexdigest()
        async with self.sessions() as session:
            session.add(models.Attachment(id="a", task_id="r3", filename="brief.txt",
                size=4, storage_key="original", evidence_meta={"sha256": digest}))
            await session.commit()
        input_manifest = [{"id": "a", "name": "brief.txt", "size": 4, "sha256": digest}]
        body = {**self.body(), "inputManifest": input_manifest}
        entered, release = asyncio.Event(), threading.Event()
        loop = asyncio.get_running_loop()

        def read(*_):
            loop.call_soon_threadsafe(entered.set)
            if not release.wait(10):
                raise TimeoutError("test fixture did not release storage read")
            return io.BytesIO(b"good")

        async def change_selection():
            async with self.sessions() as other:
                task = await other.get(models.Task, "r3", with_for_update=True)
                task.title = "Updated during attachment read"
                attachment = await other.get(models.Attachment, "a")
                attachment.storage_key = "different-object"
                await other.commit()

        with patch("app.services.storage.open_stream", side_effect=read):
            request = asyncio.create_task(self.http.post("/api/v1/tasks/r3/ai-dispatch-confirmed", json=body))
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
                await asyncio.wait_for(change_selection(), timeout=5)
            finally:
                release.set()
                response = await request
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)

    async def test_confirmed_endpoint_requires_manifest_before_dispatch(self):
        response = await self.http.post("/api/v1/tasks/r3/ai-dispatch-confirmed", json=self.body())
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)

    async def test_confirmed_endpoint_refuses_workflow_routing_before_any_executor_starts(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "r3")
            task.work_routing = {**task.work_routing, "outputContract": {"kind": "repository-change"}}
            await session.commit()
        bodies = [{"inputManifest": []}, {"inputManifest": [], "executionContext": {"strategy": "workflow"}},
                  {"inputManifest": [], "executionContext": {"strategy": "direct", "workflowId": "fixture"}}]
        with patch("app.services.managed_work_route.start", new_callable=AsyncMock) as workflow, \
                patch("app.services.zero_work_route.try_route", new_callable=AsyncMock) as automatic:
            for body in bodies:
                with self.subTest(body=body):
                    response = await self.http.post("/api/v1/tasks/r3/ai-dispatch-confirmed", json=body)
                    self.assertEqual(response.status_code, 409, response.text)
            workflow.assert_not_called()
            automatic.assert_not_called()
        self.assertFalse(self.calls)

    async def test_preview_and_runner_use_the_same_order_and_attachment_limits(self):
        same_time = datetime.now(timezone.utc)
        digest = hashlib.sha256(b"x").hexdigest()
        async with self.sessions() as session:
            for key in ("f", "e", "d", "c", "b", "a"):
                session.add(models.Attachment(id=key, task_id="r3", filename=key + ".txt",
                    size=1, storage_key=key, created_at=same_time, evidence_meta={"sha256": digest}))
            session.add_all([
                models.Attachment(id="0-large", task_id="r3", filename="large.txt",
                    size=10 * 1024 * 1024 + 1, storage_key="large", created_at=same_time),
                models.Attachment(id="0-output", task_id="r3", filename="output.txt", size=1,
                    storage_key="output", uploaded_by="agent:pi", created_at=same_time),
            ])
            await session.commit()

        expected_ids = list("fedcb")
        expected = [{"id": key, "name": key + ".txt", "size": 1, "sha256": digest} for key in expected_ids]
        preview = await self.http.post("/api/v1/tasks/r3/ai-preview", json={})
        self.assertEqual(preview.status_code, 200, preview.text)
        carried = preview.json()["carried"]
        self.assertTrue(carried["confirmedDispatch"])
        self.assertEqual(carried["inputManifest"], expected)
        self.assertEqual(carried["omittedFiles"], ["a.txt", "large.txt"])

        with patch("app.services.storage.open_stream", side_effect=lambda *_: io.BytesIO(b"x")) as read:
            result = await self.http.post("/api/v1/tasks/r3/ai-dispatch-confirmed",
                json={**self.body(), "inputManifest": expected})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual([call.args[0] for call in read.call_args_list], expected_ids)
        self.assertEqual([entry[0] for entry in self.dispatched_files[0]], carried["files"])

    async def test_missing_task_capability_is_rejected(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "r3")
            task.work_routing = {"requiredAgentCapabilities": ["files", "terminal", "browser"]}
            await session.commit()
        response = await self.post()
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self.calls)


if __name__ == "__main__":
    unittest.main()
