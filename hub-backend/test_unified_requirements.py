"""Real HTTP/SQLite tests for the unified requirement and execution boundary."""
import os
import atexit
import sqlite3
import shutil
import tempfile
import unittest
import uuid
from contextlib import closing, contextmanager, ExitStack
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
import httpx
from fastapi import FastAPI, HTTPException, Request
from sqlalchemy import create_engine, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import AsyncAdaptedQueuePool
from app import models
from app.api import tasks, attachments, retired_endpoints
from app.db import Base, get_session
from app.deps import current_ai_client, current_client
from app.services import device_auth, org_memory, task_access, task_requirements, task_status, task_notifications
from app.memory_record_models import MemoryRecord
from app import (  # noqa: F401 - register the complete schema before creating the fixture
    account_models, account_privacy_models, automation_models, conversation_handoff_models,
    library_models, mail_models, project_context_models, repository_issue_models,
    session_memory_models, task_notification_models,
)




_SCHEMA_ROOT = Path(tempfile.mkdtemp(prefix="soduwork-requirements-schema-"))
_SCHEMA_TEMPLATE = _SCHEMA_ROOT / "schema.db"


def _schema_template():
    if not _SCHEMA_TEMPLATE.exists():
        schema_engine = create_engine("sqlite:///" + _SCHEMA_TEMPLATE.as_posix())
        try:
            with schema_engine.connect() as connection:
                connection.exec_driver_sql("BEGIN")
                Base.metadata.create_all(connection)
                connection.commit()
        finally:
            schema_engine.dispose()
    return _SCHEMA_TEMPLATE


atexit.register(lambda: shutil.rmtree(_SCHEMA_ROOT, ignore_errors=True))


async def _dispose_fixture_engine(test):
    engine = getattr(test, "engine", None)
    if engine is not None:
        await engine.dispose()


class UnifiedRequirementTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="soduwork-requirements-test-")
        self.addCleanup(self.temp.cleanup)
        memory_name = "soduwork_requirements_" + uuid.uuid4().hex
        self._schema_anchor = sqlite3.connect(
            f"file:{memory_name}?mode=memory&cache=shared", uri=True,
        )
        self.addCleanup(self._schema_anchor.close)
        with closing(sqlite3.connect(_schema_template())) as source:
            source.backup(self._schema_anchor)
        database_url = f"sqlite+aiosqlite:///file:{memory_name}?mode=memory&cache=shared&uri=true"
        # Independent HTTP and cloud-hint sessions need independent transactions.
        # SQLite's default in-memory StaticPool shares one connection, so closing
        # a hint reader can otherwise roll back an active request's writes.
        self.engine = create_async_engine(database_url, poolclass=AsyncAdaptedQueuePool)
        self.addAsyncCleanup(_dispose_fixture_engine, self)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        self.clients = {}
        async with self.sessions() as session:
            session.add_all([models.OrgUnit(id="company", name="Company"), models.OrgUnit(id="other", name="Other")])
            for uid, oid in (("owner", "company"), ("peer", "company"), ("outsider", "other")):
                session.add(models.User(id=uid, username=uid, org_id=oid, is_active=True))
                self.clients[uid] = models.Client(id=uid, user_ref=uid, auth_state="active")
                session.add(self.clients[uid])
            session.add_all([
                models.Task(id="private", title="Private", note="private note", owner_client_id="owner", created_by="owner"),
                models.Task(id="shared", title="Shared", note="Public requirement", owner_client_id="owner", created_by="owner",
                            shared_org_id="company", status="todo", result="private result", work_routing={"secret": "private route"}),
                models.Task(id="legacy", title="Private execution title", note="private instructions", owner_client_id="owner", created_by="owner",
                            shared_org_id="company", requirement_content={"title": "Public original", "note": "Public background"}),
                models.Attachment(id="input", task_id="shared", filename="public.md", uploaded_by="owner", role="input",
                                  evidence_meta={"kind": "requirement_input"}),
                models.Attachment(id="output", task_id="shared", filename="private-output.md", uploaded_by="owner", role="output"),
            ])
            await session.commit()
        self.app = app = FastAPI()
        for router in (tasks.router, attachments.router, retired_endpoints.router):
            app.include_router(router)
        async def identity(request: Request):
            who = request.headers.get("X-Test-Identity")
            if not who:
                raise HTTPException(status_code=401, detail="需要有效的 SoduWork 设备会话")
            return self.clients[who]
        async def db():
            async with self.sessions() as session:
                yield session
        app.dependency_overrides[current_client] = identity
        app.dependency_overrides[current_ai_client] = identity
        app.dependency_overrides[get_session] = db
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture")
        self.addAsyncCleanup(self.http.aclose)
        self.publish = patch("app.realtime.hub.publish", new_callable=AsyncMock)
        self.published = self.publish.start()
        self.addCleanup(self.publish.stop)

    async def asyncTearDown(self):
        """Registered cleanups also release resources when asyncSetUp fails."""

    async def call(self, method, path, who="owner", **kwargs):
        headers = {"X-Test-Identity": who, **dict(kwargs.pop("headers", {}) or {})}
        # Anonymous policy fixtures override current_client and must not receive fabricated user sessions.
        if self.clients[who].user_ref:
            headers["Authorization"] = "Device " + device_auth.issue_session(self.clients[who])[0]
        return await self.http.request(method, "/api/v1/" + path, headers=headers, **kwargs)

    async def test_independent_read_session_does_not_roll_back_pending_write(self):
        async with self.sessions() as writer:
            task = await writer.get(models.Task, "private")
            task.note = "Committed after an independent read"
            await writer.flush()
            # Post-commit cloud hints read with their own session while a later
            # HTTP request may already be writing. Closing that reader must not
            # roll back the request's transaction.
            async with self.sessions() as reader:
                self.assertIsNotNone(await reader.get(models.User, "owner"))
            await writer.commit()
        async with self.sessions() as session:
            task = await session.get(models.Task, "private")
            self.assertEqual(task.note, "Committed after an independent read")

    async def test_shared_list_and_detail_are_safe_projections(self):
        response = await self.call("GET", "tasks", "peer")
        self.assertEqual(response.status_code, 200, response.text)
        rows = {row["id"]: row for row in response.json()}
        self.assertEqual(set(rows), {"shared", "legacy"})
        self.assertNotIn("workRouting", rows["shared"])
        self.assertNotIn("result", rows["shared"])
        self.assertFalse(rows["shared"]["canViewExecution"])
        self.assertTrue(rows["shared"]["readOnly"])
        detail = (await self.call("GET", "tasks/legacy", "peer")).json()
        self.assertEqual(detail["note"], "Public background")
        self.assertNotIn("private", str(detail).lower())
        self.assertEqual((await self.call("GET", "tasks/shared", "outsider")).status_code, 404)
        self.assertEqual((await self.call("GET", "tasks/private", "peer")).status_code, 404)

    async def test_company_reader_cannot_open_execution_or_comments(self):
        for tail in ("events", "comments", "ai-session"):
            response = await self.call("GET", "tasks/shared/" + tail, "peer")
            self.assertEqual(response.status_code, 404, response.text)
        response = await self.call("POST", "tasks/shared/ai-dispatch", "peer", json={})
        self.assertEqual(response.status_code, 404, response.text)

    async def test_only_public_requirement_input_is_visible(self):
        rows = (await self.call("GET", "tasks/shared/attachments", "peer")).json()
        self.assertEqual([row["id"] for row in rows], ["input"])
        self.assertEqual((await self.call("POST", "attachments/output/access", "peer")).status_code, 404)
        self.assertEqual((await self.call("POST", "attachments/input/access", "peer")).status_code, 200)

    async def test_upload_requires_explicit_public_purpose_and_keeps_other_inputs_private(self):
        with patch("app.services.storage.put", return_value="local"):
            private = await self.call("POST", "tasks/shared/attachments",
                files={"file": ("private.md", b"Private instructions", "text/markdown")})
            self.assertEqual(private.status_code, 200, private.text)
            blocked = await self.call("POST", "tasks/shared/attachments", "peer",
                files={"file": ("source.md", b"Public source", "text/markdown")})
            self.assertEqual(blocked.status_code, 403, blocked.text)
            blocked_public = await self.call("POST", "tasks/shared/attachments", "peer",
                data={"purpose": "requirement_input"},
                files={"file": ("forbidden.md", b"Not an editor", "text/markdown")})
            self.assertEqual(blocked_public.status_code, 403, blocked_public.text)
            public = await self.call("POST", "tasks/shared/attachments", "owner",
                data={"purpose": "requirement_input", "field": "acceptance", "criterionText": "Acceptance"},
                files={"file": ("source.md", b"Public source", "text/markdown")})
            self.assertEqual(public.status_code, 200, public.text)
        rows = (await self.call("GET", "tasks/shared/attachments", "peer")).json()
        self.assertIn(public.json()["id"], [row["id"] for row in rows])
        self.assertNotIn(private.json()["id"], [row["id"] for row in rows])

    async def test_shared_events_are_redacted_and_scope_revocation_removes_cached_card(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            await task_access.publish_task(session, task, "task.updated")
        events = {call.args[0]: call.args[1] for call in self.published.await_args_list}
        self.assertIn("result", events["owner"]["task"])
        self.assertNotIn("result", events["peer"]["task"])
        self.assertNotIn("workRouting", events["peer"]["task"])
        self.assertNotIn("outsider", events)
        self.published.reset_mock()
        result = await self.call("PATCH", "tasks/shared", json={"visibility": "related"})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(self.published.await_count, 0)
        self.assertTrue(await task_notifications.run_once(self.sessions))
        events = {call.args[0]: call.args[1] for call in self.published.await_args_list}
        self.assertEqual(events["peer"], {"type": "task.deleted", "id": "shared"})
        self.assertEqual((await self.call("GET", "tasks/shared", "peer")).status_code, 404)

    async def test_shared_edit_retains_live_ai_and_applies_each_viewers_acl(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            task.requester_user_id = "peer"
            session.add(models.User(id="observer", username="observer", org_id="company", is_active=True))
            self.clients["observer"] = models.Client(id="observer", user_ref="observer", auth_state="active")
            session.add(self.clients["observer"])
            session.add(models.AiSchedule(id="shared-schedule", title="Follow up", owner_client_id="peer"))
            session.add(models.TaskEvent(task_id=task.id, kind="ai.dispatched",
                detail={"ref": "isolated:shared-edit", "assigneeName": "Pi"}))
            await session.commit()

        response = await self.call("PATCH", "tasks/shared", "peer",
            json={"automationScheduleId": "shared-schedule", "requirementVersion": 1})
        self.assertEqual(response.status_code, 200, response.text)
        saved = response.json()
        self.assertTrue(saved["projectionPending"])
        self.assertNotIn("ai", saved, "save does not await the complete live projection")
        self.assertEqual(saved["automationScheduleId"], "shared-schedule")
        self.assertTrue(saved["readOnly"])
        self.assertTrue(saved["canViewExecution"])
        self.assertEqual(self.published.await_count, 0)
        current = (await self.call("GET", "tasks/shared", "peer")).json()
        expected_ai = {"state": "running", "name": "Pi"}
        self.assertEqual(current["ai"], expected_ai)
        self.assertEqual(current["automationScheduleId"], "shared-schedule")
        self.assertTrue(current["readOnly"])
        self.assertTrue(current["canViewExecution"])
        self.assertTrue(await task_notifications.run_once(self.sessions))
        events = {call.args[0]: call.args[1] for call in self.published.await_args_list
                  if call.args[1].get("type") == "task.updated"}
        self.assertEqual(set(events), {"owner", "peer", "observer"})
        for recipient in ("owner", "peer"):
            self.assertEqual(events[recipient]["task"]["ai"], expected_ai)
            self.assertEqual(events[recipient]["task"]["automationScheduleId"], "shared-schedule")
        observer = events["observer"]["task"]
        self.assertFalse(observer["canViewExecution"])
        for field in ("ai", "result", "workRouting"):
            self.assertNotIn(field, observer)
        refreshed = (await self.call("GET", "tasks/shared", "peer")).json()
        self.assertEqual(refreshed["ai"], current["ai"])

    async def test_scheduler_generated_rows_do_not_publish_requirement_updates(self):
        async with self.sessions() as session:
            session.add(models.AiSchedule(id="hidden-schedule", title="Scheduled work", owner_client_id="owner"))
            for tid, markers in (("scheduled-origin", {"origin": "automation"}),
                                 ("scheduled-source", {"source": "定时派活"})):
                task = models.Task(id=tid, title="Scheduled execution", owner_client_id="owner",
                                   shared_org_id="company", automation_schedule_id="hidden-schedule", **markers)
                session.add(task)
                task_notifications.enqueue(session, task, "task.updated")
            await session.commit()
        self.assertTrue(await task_notifications.run_once(self.sessions))
        self.assertTrue(await task_notifications.run_once(self.sessions))
        self.assertFalse(await task_notifications.run_once(self.sessions))
        self.published.assert_not_awaited()

    async def test_creation_default_private_and_explicit_shared(self):
        for extra, expected in (({}, "related"), ({"visibility": "organization", "triageStage": "intake"}, "organization")):
            result = await self.call("POST", "tasks", json={"title": "Created requirement", **extra})
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(result.json()["visibility"], expected)
            self.assertEqual(result.json()["requirementStage"], extra.get("triageStage", "ready"))

    async def test_batch_update_reports_missing_ids_and_persists_valid_task(self):
        created = await self.call("POST", "tasks", json={"title": "Batch update", "status": "todo"})
        self.assertEqual(created.status_code, 200, created.text)
        task_id = created.json()["id"]

        response = await self.call("POST", "tasks/batch-update", json={
            "ids": ["ghost-id-1", task_id, "ghost-id-2"],
            "patch": {"status": "doing"},
        })
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertEqual(result["updated"], 1)
        self.assertEqual(result["statusRejected"], 0)
        self.assertEqual(result.get("missing"), ["ghost-id-1", "ghost-id-2"])

        saved = await self.call("GET", f"tasks/{task_id}")
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(saved.json()["status"], "doing")

    async def test_preparation_version_conflict_and_forbidden_execution_fields(self):
        blocked = await self.call("PATCH", "tasks/shared", "peer", json={"triageStage": "clarifying", "requirementVersion": 1})
        self.assertEqual(blocked.status_code, 403, blocked.text)
        result = await self.call("PATCH", "tasks/shared", "owner", json={"triageStage": "clarifying", "requirementVersion": 1})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()["requirementStage"], "clarifying")
        stale = await self.call("PATCH", "tasks/shared", "owner", json={"note": "lost edit", "requirementVersion": 1})
        self.assertEqual(stale.status_code, 409)
        forbidden = await self.call("PATCH", "tasks/shared", "peer", json={"status": "done"})
        self.assertEqual(forbidden.status_code, 403)
        scope = await self.call("PATCH", "tasks/shared", "peer", json={"visibility": "related"})
        self.assertEqual(scope.status_code, 403)
        escalation = await self.call("PATCH", "tasks/shared", "peer", json={"requesterUserId": "peer"})
        self.assertEqual(escalation.status_code, 403)
        self.assertEqual((await self.call("GET", "tasks/shared/events", "peer")).status_code, 404)

    async def test_active_execution_cannot_be_archived_or_moved(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            task.work_routing = {"conversationTurn": {"state": "running"}}
            await session.commit()
        for body in ({"triageStage": "intake"}, {"archivedAt": 1234567890000}):
            response = await self.call("PATCH", "tasks/shared", json=body)
            self.assertEqual(response.status_code, 409, response.text)

    async def test_delete_rejects_running_and_queued_tasks_without_losing_records(self):
        for status, routing in (("doing", {"conversationTurn": {"state": "running"}}),
                                ("todo", {"conversationTurn": {"state": "queued"}})):
            async with self.sessions() as session:
                task = await session.get(models.Task, "shared")
                task.status, task.work_routing = status, routing
                await session.commit()
            response = await self.call("DELETE", "tasks/shared")
            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual((await self.call("GET", "tasks/shared")).status_code, 200)

    async def test_stopped_rework_stays_protected_until_returned_to_ready(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            task.work_routing = {"reworkPending": {"feedback": "继续修正"}}
            session.add(automation_models.ExecutionSession(id="live", task_id="shared", ref="test-live", state="running"))
            await session.commit()
        self.assertEqual((await self.call("DELETE", "tasks/shared")).status_code, 409)
        async with self.sessions() as session:
            execution = await session.get(automation_models.ExecutionSession, "live")
            execution.state = "completed"
            await session.commit()
        response = await self.call("DELETE", "tasks/shared")
        self.assertEqual(response.status_code, 409, response.text)
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "todo"
            await session.commit()
        response = await self.call("DELETE", "tasks/shared")
        self.assertEqual(response.status_code, 200, response.text)

    async def test_local_requirements_can_be_deleted_directly_or_after_restore(self):
        for tid, archived, restore_before_delete in (
            ("private", False, False),
            ("legacy", True, False),
            ("shared", True, True),
        ):
            if archived:
                response = await self.call("PATCH", "tasks/" + tid, json={"archivedAt": 1234567890000})
                self.assertEqual(response.status_code, 200, response.text)
            denied = await self.call("DELETE", "tasks/" + tid, "peer")
            self.assertEqual(denied.status_code, 404 if tid == "private" else 403)
            if restore_before_delete:
                restored = await self.call("PATCH", "tasks/" + tid, json={"archivedAt": None})
                self.assertEqual(restored.status_code, 200, restored.text)
            response = await self.call("DELETE", "tasks/" + tid)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual((await self.call("GET", "tasks/" + tid)).status_code, 404)

    async def test_submit_review_creates_authoritative_pending_review_stage(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            await session.commit()
        from types import SimpleNamespace
        artifact = SimpleNamespace(id="artifact-review")
        request = SimpleNamespace(id="request-review", status="pending")
        with patch("app.services.release_control.ensure_current_output",
                   new_callable=AsyncMock, return_value=(artifact, False)) as ensure_output, \
             patch("app.services.release_control.ensure_request",
                   new_callable=AsyncMock, return_value=request) as ensure_request, \
             patch("app.services.release_control.request_api", return_value={"id": request.id}), \
             patch("app.services.tasks.task_to_api_live", new_callable=AsyncMock,
                   side_effect=[{"id": "shared", "status": "doing", "requirementStage": "delivering"},
                                {"id": "shared", "status": "doing", "requirementStage": "reviewing"}]), \
             patch("app.services.task_access.publish_task", new_callable=AsyncMock):
            response = await self.call("POST", "tasks/shared/submit-review", json={"note": "已完成自检"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["request"], {"id": "request-review"})
        self.assertEqual(response.json()["task"]["requirementStage"], "reviewing")
        ensure_output.assert_awaited_once()
        ensure_request.assert_awaited_once_with(
            ensure_output.await_args.args[0], ensure_output.await_args.args[1], artifact, "review",
            submission_note="已完成自检")

    async def test_submit_review_rejects_non_running_requirement(self):
        response = await self.call("POST", "tasks/shared/submit-review", json={})
        self.assertEqual(response.status_code, 409, response.text)

    async def test_submit_review_authorizes_execution_participant_but_not_company_readers(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            task.work_routing = {"executionSubmissionMode": "manual", "conversationTurn": {
                "conversationId": "review-source", "state": "completed"}}
            output = await session.get(models.Attachment, "output")
            output.size, output.uploaded_by = 10, "agent:conversation"
            output.source_ref = "conversation:review-source"
            output.evidence_meta = {"sha256": "a" * 64, "round": 1,
                                    "category": "primary", "verification": {"state": "passed"}}
            await session.commit()
        reader = (await self.call("GET", "tasks/shared", "peer")).json()
        self.assertFalse(reader["canViewExecution"])
        self.assertFalse(reader["canSubmitReview"])
        for who in ("peer", "outsider"):
            response = await self.call("POST", "tasks/shared/submit-review", who, json={})
            self.assertEqual(response.status_code, 404, response.text)
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(automation_models.ApprovalRequest.id)))
            task = await session.get(models.Task, "shared")
            task.assignee_user_id = "peer"
            await session.commit()
        participant = (await self.call("GET", "tasks/shared", "peer")).json()
        self.assertTrue(participant["readOnly"], "Assignment does not change the execution device")
        self.assertFalse(participant["canEditRequirement"])
        self.assertTrue(participant["canSubmitReview"])
        submitted = await self.call("POST", "tasks/shared/submit-review", "peer", json={"note": "已自检"})
        self.assertEqual(submitted.status_code, 200, submitted.text)
        self.assertEqual(submitted.json()["task"]["requirementStage"], "reviewing")
        async with self.sessions() as session:
            request = await session.get(automation_models.ApprovalRequest, submitted.json()["request"]["id"])
            artifact = await session.get(automation_models.ArtifactVersion, request.artifact_version_id)
            self.assertEqual((request.task_id, request.action, request.status), ("shared", "review", "pending"))
            self.assertEqual(artifact.source_ref, "conversation:review-source")
            self.assertEqual((await session.get(models.Task, "shared")).status, "doing")

    async def test_explicit_submit_review_allows_missing_promised_deliverable(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            task.result = ""
            # Explicit submission requests human review even when promised files are absent.
            task.work_routing = {**task.work_routing, "executionSubmissionMode": "manual",
                                 "outputContract": {"kind": "file", "deliverables": ["review.md"]}}
            await session.delete(await session.get(models.Attachment, "output"))
            await session.commit()
        response = await self.call("POST", "tasks/shared/submit-review", json={})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["task"]["requirementStage"], "reviewing")
        async with self.sessions() as session:
            self.assertIsNotNone(await session.scalar(select(automation_models.ApprovalRequest.id)))
            artifact = await session.scalar(select(automation_models.ArtifactVersion))
            self.assertTrue(artifact.manifest["manual"])

    async def test_submit_review_accepts_manual_confirmation_without_declared_output(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            task.result = ""
            task.work_routing = {"executionSubmissionMode": "manual"}
            await session.delete(await session.get(models.Attachment, "output"))
            await session.commit()
        response = await self.call("POST", "tasks/shared/submit-review", json={})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["task"]["requirementStage"], "reviewing")
        async with self.sessions() as session:
            request = await session.get(automation_models.ApprovalRequest, response.json()["request"]["id"])
            self.assertEqual((request.action, request.status), ("review", "pending"))
            artifact = await session.get(automation_models.ArtifactVersion, request.artifact_version_id)
            self.assertEqual(artifact.kind, "manual")
            self.assertTrue(artifact.manifest["manual"])
            self.assertEqual(artifact.manifest["primary"], [])
            self.assertEqual(artifact.manifest["files"], [])
            self.assertNotIn("text", artifact.manifest)
            self.assertEqual(request.task_id, "shared")
            self.assertEqual((await session.get(models.Task, "shared")).status, "doing")

    async def test_archive_preserves_completed_delivery_and_can_restore(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "done"
            task.actual_end_at = datetime.now(timezone.utc)
            task.reviewed_at = task.actual_end_at
            await session.commit()
        response = await self.call("PATCH", "tasks/shared", json={"archivedAt": 1234567890000})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["status"], "done")
        self.assertEqual(response.json()["requirementStage"], "closed")
        response = await self.call("PATCH", "tasks/shared", json={"archivedAt": None})
        self.assertEqual(response.json()["requirementStage"], "delivered")

    async def test_archived_requirement_cannot_enter_any_executor_until_restored(self):
        from app.services import ai_exec, agent_runner, conversation_turns, device_auth, workflow_runs
        response = await self.call("PATCH", "tasks/shared", json={"archivedAt": 1234567890000})
        self.assertEqual(response.status_code, 200, response.text)
        for path, body in (("ai-dispatch", {}),
                ("ai-dispatch-confirmed", {"executionContext": {"strategy": "direct"}, "inputManifest": []}),
                ("conversation-turn", {"action": "prepare", "turnId": "test-turn", "conversationId": "test-chat"})):
            headers = {}
            if path == "conversation-turn":
                headers["Authorization"] = "Device " + device_auth.issue_session(self.clients["owner"])[0]
            blocked = await self.call("POST", "tasks/shared/" + path, headers=headers, json=body)
            self.assertEqual(blocked.status_code, 409, blocked.text)
            self.assertIn("恢复", blocked.text)
        status = await self.call("PATCH", "tasks/shared", json={"status": "doing"})
        self.assertEqual(status.json()["statusTransition"]["code"], "requirement_archived")
        self.assertEqual(status.json()["status"], "todo")
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            self.assertFalse(ai_exec.dispatch_sync({}, task)["ok"])
            for invoke in (
                lambda: agent_runner.start(session, task, "tester"),
                lambda: workflow_runs.start(session, task, None, {}),
                lambda: workflow_runs.start_from_evidence(session, task, None, {}, None, "node"),
            ):
                with self.assertRaisesRegex(ValueError, "恢复"):
                    await invoke()
        restored = await self.call("PATCH", "tasks/shared", json={"archivedAt": None})
        self.assertEqual(restored.status_code, 200, restored.text)
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            conversation_turns.ensure_available(task)
            task.status = "cancel"
            # The archive guard must not change preexisting cancelled-task retry semantics.
            task_requirements.ensure_executable(task)

    async def test_waiting_conversation_cannot_be_archived(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.work_routing = {"conversationTurn": {"state": "waiting"}}
            await session.commit()
        response = await self.call("PATCH", "tasks/shared", json={"archivedAt": 1234567890000})
        self.assertEqual(response.status_code, 409, response.text)

    async def test_shared_memory_excludes_private_execution_and_reopening_removes_fact(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "legacy")
            task.status = "done"
            task.actual_end_at = datetime.now(timezone.utc)
            await session.flush()
            memory = await org_memory.refresh(session, "company")
            self.assertIn("Public background", memory.summary)
            self.assertNotIn("private instructions", memory.summary)
            await task_status.mark(session, task, "todo")
            await session.commit()
            self.assertNotIn("Public background", memory.summary)

    async def test_retired_endpoints_fail_explicitly_without_new_task(self):
        for method, path in (("GET", "work-items"), ("POST", "work-items/delivery-task"), ("PATCH", "work-items/old")):
            result = await self.call(method, path, json={})
            self.assertEqual(result.status_code, 410, result.text)

    async def _seed_guard_milestone(self, *, task_status="doing", status="planned", rounds=0,
                                    source="", suffix=""):
        tid, mid = "guard-task" + suffix, "guard-step" + suffix
        async with self.sessions() as session:
            session.add(models.Task(id=tid, title="Guard fixture", status=task_status,
                                    owner_client_id="owner", created_by="owner"))
            session.add(models.Milestone(id=mid, task_id=tid, title="Fixture step",
                                         status=status, rounds=rounds, src_task_id=source,
                                         note="Original note"))
            await session.commit()
        return tid, mid

    @contextmanager
    def _milestone_executor(self, *, switch=None, runner_done=True):
        # Only replace external execution/configuration; HTTP, ownership, state and events are real.
        with ExitStack() as stack:
            for name, value in (("load", {}), ("available", True), ("with_model", {}),
                                ("milestone_brief", "Synthetic milestone instructions")):
                stack.enter_context(patch("app.services.ai_exec." + name, return_value=value))
            stack.enter_context(patch.object(tasks, "_dispatch_ref", new=AsyncMock(return_value="fixture-ref")))
            stack.enter_context(patch.object(tasks, "_attach_dev_flow", new=AsyncMock()))
            stack.enter_context(patch.object(tasks, "_stage_switch", new=AsyncMock(return_value=switch)))
            say = stack.enter_context(patch("app.services.ai_exec.say_sync", return_value={"ok": True}))
            dispatch = stack.enter_context(patch.object(tasks, "_run_stage_with", new=AsyncMock(
                return_value={"ok": True, "ref": "fixture-new-ref"})))
            info = stack.enter_context(patch("app.services.ai_exec.runner_info_sync",
                                             return_value={"done": runner_done}))
            yield say, dispatch, info

    async def test_milestone_unexecuted_verdict_cannot_change_state_or_source(self):
        for index, status in enumerate(("planned", "skipped", "failed", "doing", "done")):
            with self.subTest(status=status):
                tid, mid = await self._seed_guard_milestone(status=status, source="shared", suffix=str(index))
                with self._milestone_executor() as (say, dispatch, info):
                    response = await self.call("POST", f"tasks/{tid}/milestones/{mid}/verdict",
                                               json={"pass": True})
                self.assertEqual(response.status_code, 409, response.text)
                say.assert_not_called()
                dispatch.assert_not_awaited()
                info.assert_not_called()
                async with self.sessions() as session:
                    milestone = await session.get(models.Milestone, mid)
                    self.assertEqual((milestone.status, milestone.rounds, milestone.note),
                                     (status, 0, "Original note"))
                    self.assertEqual((await session.get(models.Task, "shared")).status, "todo")
                    events = (await session.execute(select(models.TaskEvent).where(
                        models.TaskEvent.task_id.in_((tid, "shared"))))).scalars().all()
                    self.assertEqual(events, [])

    async def test_milestone_executed_verdict_keeps_acceptance_and_rejection(self):
        for index, (status, passed) in enumerate((("failed", True), ("skipped", True),
                                                ("planned", False))):
            with self.subTest(status=status, passed=passed):
                tid, mid = await self._seed_guard_milestone(status=status, rounds=1, suffix=str(index))
                response = await self.call("POST", f"tasks/{tid}/milestones/{mid}/verdict",
                                           json={"pass": passed, "note": "Fixture review"})
                self.assertEqual(response.status_code, 200, response.text)
                async with self.sessions() as session:
                    milestone = await session.get(models.Milestone, mid)
                    self.assertEqual((milestone.status, milestone.rounds, milestone.note),
                                     ("done" if passed else "failed", 1, "Fixture review"))
                    events = (await session.execute(select(models.TaskEvent).where(
                        models.TaskEvent.task_id == tid,
                        models.TaskEvent.kind == "ai.milestone_verdict"))).scalars().all()
                    self.assertEqual(len(events), 1)

    async def test_milestone_running_verdict_still_waits_for_execution(self):
        tid, mid = await self._seed_guard_milestone(status="doing", rounds=1)
        with self._milestone_executor(runner_done=False) as (_, _, info):
            response = await self.call("POST", f"tasks/{tid}/milestones/{mid}/verdict", json={"pass": True})
        self.assertEqual(response.status_code, 409, response.text)
        info.assert_called_once()
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Milestone, mid)).status, "doing")

    async def test_closed_tasks_keep_their_milestone_plan(self):
        for status in ("done", "cancel"):
            with self.subTest(status=status):
                tid, mid = await self._seed_guard_milestone(task_status=status, suffix=status)
                route = f"tasks/{tid}/milestones"
                response = await self.call("PUT", route, json={"items": []})
                self.assertEqual(response.status_code, 409, response.text)
                rows = (await self.call("GET", route)).json()["items"]
                self.assertEqual([row["id"] for row in rows], [mid])

    async def test_plan_edits_preserve_accepted_rows_and_reject_fabricated_results(self):
        tid, _ = await self._seed_guard_milestone(status="done", rounds=1)
        route = f"tasks/{tid}/milestones"
        row, = (await self.call("GET", route)).json()["items"]
        additional = {"title": "Next step"}
        for edit in ([], [{**row, "status": "planned"}], [{**row, "status": "skipped"}],
                     [{**row, "accept": "different criteria"}], [{**row, "title": "different scope"}],
                     [row, {"title": "Unrun", "status": "done"}]):
            with self.subTest(edit=edit):
                response = await self.call("PUT", route, json={"items": [additional, *edit]})
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual((await self.call("GET", route)).json()["items"], [row])
        response = await self.call("PUT", route, json={"items": [row, additional]})
        self.assertEqual(response.status_code, 200, response.text)
        accepted, new = response.json()["items"]
        self.assertEqual(accepted, row)
        self.assertEqual(new["status"], "planned")

    async def test_milestone_terminal_task_cannot_dispatch_or_resume(self):
        for index, (status, explicit) in enumerate((
                ("done", True), ("done", False), ("cancel", True), ("cancel", False))):
            with self.subTest(status=status, explicit=explicit):
                tid, mid = await self._seed_guard_milestone(task_status=status, suffix=str(index))
                with self._milestone_executor(switch={"id": "fixture-agent"} if explicit else None) as (say, dispatch, _):
                    response = await self.call("POST", f"tasks/{tid}/ai-run-milestone",
                                               json={"id": mid} if explicit else {})
                self.assertEqual(response.status_code, 409, response.text)
                say.assert_not_called()
                dispatch.assert_not_awaited()
                async with self.sessions() as session:
                    self.assertEqual((await session.get(models.Task, tid)).status, status)
                    milestone = await session.get(models.Milestone, mid)
                    self.assertEqual((milestone.status, milestone.rounds), ("planned", 0))
                    self.assertEqual((await session.execute(select(models.TaskEvent).where(
                        models.TaskEvent.task_id == tid))).scalars().all(), [])

    async def test_milestone_active_task_keeps_initial_retry_and_executor_switch(self):
        cases = (("todo", "planned", 0, True, None),
                 ("doing", "failed", 1, False, None),
                 ("doing", "planned", 0, True, {"id": "fixture-agent"}))
        for index, (status, step_status, rounds, explicit, switch) in enumerate(cases):
            with self.subTest(status=status, step_status=step_status, switch=switch):
                tid, mid = await self._seed_guard_milestone(
                    task_status=status, status=step_status, rounds=rounds, suffix=str(index))
                with self._milestone_executor(switch=switch) as (say, dispatch, _):
                    response = await self.call("POST", f"tasks/{tid}/ai-run-milestone",
                                               json={"id": mid} if explicit else {})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(say.call_count, 0 if switch else 1)
                self.assertEqual(dispatch.await_count, 1 if switch else 0)
                async with self.sessions() as session:
                    self.assertEqual((await session.get(models.Task, tid)).status, "doing")
                    milestone = await session.get(models.Milestone, mid)
                    self.assertEqual((milestone.status, milestone.rounds), ("doing", rounds + 1))
                    events = (await session.execute(select(models.TaskEvent).where(
                        models.TaskEvent.task_id == tid,
                        models.TaskEvent.kind == "ai.milestone_run"))).scalars().all()
                    self.assertEqual(len(events), 1)

    async def test_milestone_guards_preserve_ownership_and_retry_limit(self):
        tid, mid = await self._seed_guard_milestone(status="failed", rounds=2)
        with self._milestone_executor() as (say, dispatch, _):
            for action in ("ai-run-milestone", f"milestones/{mid}/verdict"):
                response = await self.call("POST", f"tasks/{tid}/{action}", "peer",
                                           json={"id": mid, "pass": True})
                self.assertEqual(response.status_code, 404, response.text)
            response = await self.call("POST", f"tasks/{tid}/ai-run-milestone", json={"id": mid})
            self.assertEqual(response.status_code, 409, response.text)
            say.assert_not_called()
            dispatch.assert_not_awaited()

    def test_six_swimlane_mapping(self):
        from types import SimpleNamespace
        for status, triage, archived, expected in (
            ("todo", "intake", None, "intake"), ("todo", "clarifying", None, "clarifying"),
            ("todo", "ready", None, "ready"), ("doing", "ready", None, "delivering"),
            ("done", "ready", None, "delivered"), ("cancel", "ready", None, "closed"),
            ("done", "ready", datetime.now(), "closed")):
            self.assertEqual(task_requirements.stage(SimpleNamespace(status=status, triage_stage=triage, archived_at=archived)), expected)


if __name__ == "__main__":
    unittest.main()
