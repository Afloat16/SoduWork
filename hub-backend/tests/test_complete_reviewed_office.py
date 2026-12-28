"""Explicit completion of older approved office deliveries on their owning device."""
import asyncio
import sqlite3
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import test_unified_requirements as requirements
from app import automation_models as am, models
from app.services import delivery_truth, dispatch_attempts, task_status
from tests.test_delivery_gate_regressions import seed_reviewed_office_delivery


class ReviewedOfficeCompletionTests(unittest.IsolatedAsyncioTestCase):
    call = requirements.UnifiedRequirementTests.call

    async def asyncSetUp(self):
        await requirements.UnifiedRequirementTests.asyncSetUp(self)
        async with self.sessions.begin() as session:
            task = await seed_reviewed_office_delivery(session)
            task.owner_client_id = task.owner_user_id = task.created_by = "owner"
            task.requester_user_id = "peer"
            self.clients["other"] = models.Client(id="other", user_ref="owner", auth_state="active")
            session.add(self.clients["other"])

    async def complete(self, who="owner", version="version"):
        return await self.call("POST", "tasks/article/complete-reviewed", who, json={"artifactVersionId": version})

    async def test_missing_task_after_detail_lookup_returns_not_found(self):
        detail = {"status": "doing", "requirementStage": "delivering"}
        with patch("app.api.tasks.svc.get_task", return_value=detail):
            response = await self.call("GET", "tasks/removed")
        self.assertEqual(response.status_code, 404, response.text)

    async def test_read_only_preview_then_exactly_one_canonical_completion(self):
        def forbid_write(_conn, _cursor, sql, *_):
            self.assertNotIn(sql.split()[0].upper(), {"INSERT", "UPDATE", "DELETE"})

        event.listen(self.engine.sync_engine, "before_cursor_execute", forbid_write)
        try:
            detail = (await self.call("GET", "tasks/article")).json()
        finally:
            event.remove(self.engine.sync_engine, "before_cursor_execute", forbid_write)
        self.assertEqual(detail["status"], "doing")
        self.assertEqual(detail["reviewedOfficeArtifactId"], "version")
        self.assertFalse(detail["canSubmitReview"])
        result = await self.complete(version=detail["reviewedOfficeArtifactId"])
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()["status"], "done")
        self.assertTrue(result.json()["actualEnd"])
        self.assertEqual((await self.complete()).status_code, 409)
        self.assertNotIn("reviewedOfficeArtifactId", (await self.call("GET", "tasks/article")).json())
        async with self.sessions() as session:
            jobs = (await session.scalars(select(models.TaskNotificationOutbox))).all()
            self.assertEqual([(j.task_id, j.event_type, j.payload.get("closed")) for j in jobs],
                             [("article", "task.updated", True)])
            self.assertEqual((await session.get(am.ApprovalRequest, "review")).status, "approved")

    async def test_concurrent_requests_serialize_before_rechecking_completion(self):
        # File-backed SQLite makes concurrent writers wait instead of failing on shared-cache locks.
        path = Path(self.temp.name) / "retry.db"
        with closing(sqlite3.connect(path)) as copy:
            self._schema_anchor.backup(copy)
        engine = create_async_engine("sqlite+aiosqlite:///" + path.as_posix())
        self.addAsyncCleanup(engine.dispose)
        self.sessions = async_sessionmaker(engine, expire_on_commit=False)
        responses = await asyncio.gather(self.complete(), self.complete())
        self.assertEqual(sorted(response.status_code for response in responses), [200, 409])
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Task, "article")).status, "done")
            self.assertEqual(len((await session.scalars(select(models.TaskNotificationOutbox))).all()), 1)

    async def assert_start_blocks_completion(self, version):
        response = await self.complete(version=version)
        self.assertEqual(response.status_code, 409, response.text)
        detail = (await self.call("GET", "tasks/article")).json()
        self.assertEqual(detail["status"], "doing")
        self.assertTrue(detail["maintenanceBlocked"])
        self.assertNotIn("reviewedOfficeArtifactId", detail)
        async with self.sessions() as session:
            task = await session.get(models.Task, "article")
            self.assertFalse(await task_status.mark(session, task, "done", refresh_memory=False))

    async def test_dispatch_intent_blocks_stale_completion_before_runner_acknowledgment(self):
        version = (await self.call("GET", "tasks/article")).json()["reviewedOfficeArtifactId"]
        async with self.sessions() as session:
            await dispatch_attempts.start(session, "article", "owner")
        await self.assert_start_blocks_completion(version)

    async def test_workflow_start_blocks_stale_completion_only_while_the_lease_is_live(self):
        version = (await self.call("GET", "tasks/article")).json()["reviewedOfficeArtifactId"]
        async with self.sessions.begin() as session:
            session.add(am.ResourceLease(id="start", resource_kind="workflow-start", resource_key="article",
                                         token="reserved", lease_until=datetime.now(timezone.utc) + timedelta(minutes=5)))
        await self.assert_start_blocks_completion(version)
        async with self.sessions.begin() as session:
            (await session.get(am.ResourceLease, "start")).token = ""
        self.assertEqual((await self.complete(version=version)).json()["status"], "done")
        async with self.sessions() as session:
            (await session.get(am.ResourceLease, "start")).token = "new-reservation"
            await session.flush()
            task = await session.get(models.Task, "article")
            self.assertTrue((await delivery_truth.evaluate(session, task))["complete"])

    async def test_participants_and_changed_device_identity_cannot_complete(self):
        for who in ("peer", "other"):
            detail = await self.call("GET", "tasks/article", who)
            self.assertEqual(detail.status_code, 200, detail.text)
            self.assertNotIn("reviewedOfficeArtifactId", detail.json())
            self.assertEqual((await self.complete(who)).status_code, 403)
        async with self.sessions.begin() as session:
            (await session.get(models.Client, "owner")).auth_version += 1
        self.assertEqual((await self.complete()).status_code, 403)
        async with self.sessions.begin() as session:
            device = await session.get(models.Client, "owner")
            device.auth_version -= 1
            device.user_ref = "peer"
        self.assertEqual((await self.complete()).status_code, 403)
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Task, "article")).status, "doing")

    async def test_version_is_required_and_cannot_target_a_newer_approved_delivery(self):
        for body in ({}, {"artifactVersionId": ""}, {"artifactVersionId": 42}):
            result = await self.call("POST", "tasks/article/complete-reviewed", json=body)
            self.assertEqual(result.status_code, 422, result.text)
        detail = (await self.call("GET", "tasks/article")).json()
        async with self.sessions.begin() as session:
            old = await session.get(am.ArtifactVersion, "version")
            session.add_all([
                am.ArtifactVersion(id="newer", task_id=old.task_id, seq=old.seq + 1, kind="files",
                                   state="reviewed", checksum="c" * 64, source_ref=old.source_ref, manifest=old.manifest),
                am.ApprovalRequest(task_id=old.task_id, artifact_version_id="newer", action="review",
                                   status="approved", resolved_at=datetime.now(timezone.utc)),
            ])
        self.assertEqual((await self.complete(version=detail["reviewedOfficeArtifactId"])).status_code, 409)
        fresh = (await self.call("GET", "tasks/article")).json()
        self.assertEqual(fresh["status"], "doing")
        self.assertEqual(fresh["reviewedOfficeArtifactId"], "newer")

    async def test_recheck_after_archival_revocation_or_project_change(self):
        for model, key, field, value in (
            (models.Task, "article", "archived_at", datetime.now(timezone.utc)),
            (models.Task, "article", "status", "paused"),
            (models.Task, "article", "reviewed_at", None),
            (am.ApprovalRequest, "review", "status", "revoked"),
            (models.Project, "office", "repo_url", "https://example.org/repository"),
            (models.Task, "article", "project_id", None),
        ):
            with self.subTest(field=field, value=value):
                async with self.sessions.begin() as session:
                    row = await session.get(model, key)
                    previous = getattr(row, field)
                    setattr(row, field, value)
                self.assertNotIn("reviewedOfficeArtifactId", (await self.call("GET", "tasks/article")).json())
                self.assertEqual((await self.complete()).status_code, 409)
                async with self.sessions.begin() as session:
                    setattr(await session.get(model, key), field, previous)
