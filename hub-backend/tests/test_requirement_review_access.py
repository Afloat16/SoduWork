"""The task list carries personally actionable review rights with its stage."""
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

from sqlalchemy import event, select

from app import automation_models as am, models
from app.api import approvals, delivery
from app.services import code_delivery, requirement_review_access, task_requirements
from test_unified_requirements import UnifiedRequirementTests


class RequirementReviewAccessTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = UnifiedRequirementTests.asyncSetUp
    asyncTearDown = UnifiedRequirementTests.asyncTearDown
    call = UnifiedRequirementTests.call

    async def test_designation_preflight_and_private_reviewer_decision(self):
        self.app.include_router(approvals.router)
        async with self.sessions() as session:
            task = await session.get(models.Task, "private")
            task.status, task.owner_user_id, task.assignee_user_id = "doing", "owner", "owner"
            task.requirement_content = {"title": "Public title", "note": "Original brief"}
            task.project_id = "review-project"
            task.note, task.result = "Private instruction", "Private output"
            session.add(models.Project(id=task.project_id, name="Project", org_id="company"))
            session.add(models.Attachment(task_id=task.id, filename="unrelated.txt", role="input"))
            await session.commit()

        def forbid_write(_conn, _cursor, sql, *_):
            self.assertNotIn(sql.split()[0].upper(), {"INSERT", "UPDATE", "DELETE"})

        event.listen(self.engine.sync_engine, "before_cursor_execute", forbid_write)
        try:
            preview = (await self.call("GET", "tasks/private")).json()["reviewSubmission"]
            self.assertTrue(preview["canAssign"] and preview["ok"])
            self.assertEqual([p["userId"] for p in preview["candidates"]], ["owner"])
        finally:
            event.remove(self.engine.sync_engine, "before_cursor_execute", forbid_write)

        path = "tasks/private/review-recipient"
        for target in ("owner", "outsider", "unknown"):
            denied = await self.call("PUT", path, json={"userId": target})
            self.assertEqual(denied.status_code, 409, denied.text)
        for target in ("peer", None, "peer"):
            saved = await self.call("PUT", path, json={"userId": target})
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertEqual(saved.json()["candidates"][0]["userId"], target or "owner")
        self.assertNotIn("private", [row["id"] for row in (await self.call("GET", "tasks", "peer")).json()])
        submitted = await self.call("POST", "tasks/private/submit-review", json={})
        self.assertEqual(submitted.status_code, 200, submitted.text)
        req = submitted.json()["request"]["id"]
        self.assertEqual((await self.call("PUT", path, json={"userId": None})).status_code, 409)
        self.assertEqual((await self.call("POST", "tasks/private/review", json={})).status_code, 403)
        detail = (await self.call("GET", "tasks/private", "peer")).json()
        self.assertTrue(detail["canReview"])
        self.assertFalse(detail["canViewExecution"])
        self.assertEqual(detail["note"], "Original brief")
        self.assertNotIn("workRouting", detail)
        self.assertEqual(detail["projectId"], "review-project")
        self.assertEqual(detail["reviewRequestId"], req)
        self.assertFalse(detail["canEditRequirement"])
        self.assertTrue(detail["readOnly"])
        self.assertNotIn("Private instruction", str(detail))
        self.assertNotIn("Private output", str(detail))
        listing = (await self.call("GET", "tasks", "peer")).json()
        self.assertEqual([row for row in listing if row["id"] == "private"], [detail])
        offset = listing.index(detail)
        page = (await self.call("GET", f"tasks?limit=1&offset={offset}", "peer")).json()
        self.assertEqual(page, {"items": [detail], "total": len(listing)})
        self.assertNotIn("private", [row["id"] for row in (await self.call("GET", "tasks", "outsider")).json()])
        self.assertEqual((await self.call("GET", "tasks/private/events", "peer")).status_code, 404)
        self.assertEqual((await self.call("GET", "tasks/private", "outsider")).status_code, 404)
        context = (await self.call("GET", "tasks/private/acceptance-context", "peer")).json()
        self.assertEqual(detail["reviewArtifactId"], context["artifactVersionId"])
        self.assertFalse(context["task"]["canViewExecution"])
        self.assertEqual(context["optionalAttachments"], [])
        event.listen(self.engine.sync_engine, "before_cursor_execute", forbid_write)
        try:
            inbox = (await self.call("GET", "approvals", "peer")).json()
            self.assertEqual([item["id"] for item in inbox["items"]], [req])
            item = (await self.call("GET", "approvals/" + req, "peer")).json()
            self.assertEqual((await self.call("GET", "approvals/" + req, "owner")).status_code, 403)
        finally:
            event.remove(self.engine.sync_engine, "before_cursor_execute", forbid_write)
        self.assertNotIn("execution", item["trace"])
        self.assertIn("gate", item["item"])
        decision = await self.call("POST", "approvals/" + req + "/decision", "peer", json={"decision": "approve"})
        self.assertEqual(decision.status_code, 200, decision.text)
        self.assertEqual((await self.call("GET", "tasks/private", "peer")).status_code, 404)
        self.assertEqual((await self.call("GET", "tasks/private/acceptance-context", "peer")).status_code, 403)
        self.assertNotIn("private", [row["id"] for row in (await self.call("GET", "tasks", "peer")).json()])
        async with self.sessions() as session:
            self.assertEqual(await session.scalar(select(am.ApprovalDecision.user_id)
                .where(am.ApprovalDecision.request_id == req)), "peer")

    async def test_private_auto_review_only_grants_current_fixed_materials_until_the_vote(self):
        self.app.include_router(approvals.router)
        self.app.include_router(delivery.router)
        async with self.sessions.begin() as session:
            task = await session.get(models.Task, "private")
            task.status = "doing"
            task.owner_user_id = task.assignee_user_id = "owner"
            task.acceptance_criteria = ["Check result"]
            task.requirement_content = {"title": "Public title", "note": "Public brief"}
            task.title = "Private execution title"
            session.add_all([
                models.Attachment(id="report", task_id=task.id, filename="report.md", role="output",
                                  size=6, storage_key="report", source_ref="same-run"),
                models.Attachment(id="extra", task_id=task.id, filename="Private process.md", role="process",
                                  source_ref="same-run"),
                am.ArtifactVersion(id="fixed", task_id=task.id, seq=1, kind="files", state="candidate",
                                   checksum="fixed", source_ref="same-run",
                                   manifest={"schemaVersion": "soduwork.delivery/1", "complete": True,
                                             "primary": [{"id": "report"}], "problems": []}),
                am.ApprovalRequest(id="ticket", task_id=task.id, artifact_version_id="fixed",
                                   action="review", status="pending", policy_snapshot={"reviewRoutingVersion": 2}),
                am.ApprovalAssignment(request_id="ticket", user_id="peer", sources=[{"type": "designated"}]),
            ])
        path = "tasks/private/acceptance-context"
        submit = "tasks/private/auto-review"
        response = await self.call("GET", path, "peer")
        self.assertEqual(response.status_code, 200, response.text)
        packet = response.json()
        self.assertTrue(packet["canDecide"])
        self.assertEqual(packet["attachmentIds"], ["report"])
        self.assertIn("ticket=", packet["attachments"][0]["url"])
        self.assertEqual([row["attachmentId"] for row in packet["evidence"] if row.get("attachmentId")], ["report"])
        live = (await self.call("GET", "approvals/ticket", "peer")).json()["item"]
        self.assertEqual(live["gate"]["subject"]["taskTitle"], "Public title")
        self.assertNotIn("Private process", str(live))
        body = {key: packet[key] for key in ("approvalId", "artifactVersionId", "requirementVersion",
                                             "requirementTimelineRevision")}
        body["report"] = {"verdict": "approve", "summary": "Read report", "checks": [
            {"criterion": "criterion-1", "result": "pass", "evidence": "Verified result"}]}
        async with self.sessions.begin() as session:
            request = await session.get(am.ApprovalRequest, "ticket")
            request.expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        self.assertEqual((await self.call("GET", path, "peer")).status_code, 403)
        self.assertEqual((await self.call("POST", submit, "peer", json=body)).status_code, 403)
        self.assertEqual((await self.call("GET", "approvals", "peer")).json()["pendingCount"], 0)
        self.assertEqual((await self.call("GET", "approvals/ticket", "peer")).status_code, 403)
        denied = await self.call("POST", "approvals/ticket/decision", "peer", json={"decision": "approve"})
        self.assertEqual(denied.status_code, 403)
        archive = await self.call("GET", "tasks/private/artifacts.zip?artifactVersionId=fixed", "peer")
        self.assertEqual(archive.status_code, 404)
        async with self.sessions.begin() as session:
            request = await session.get(am.ApprovalRequest, "ticket")
            self.assertEqual(request.status, "pending")
            request.expires_at = None
        decision = await self.call("POST", submit, "peer", json=body)
        self.assertEqual(decision.status_code, 200, decision.text)
        self.assertEqual(decision.json()["verdict"], "approved")
        self.assertEqual((await self.call("GET", path, "peer")).status_code, 403)
        retry = await self.call("POST", submit, "peer", json=body)
        self.assertTrue(retry.json()["already"])
        self.assertNotIn("Private process", retry.text)
        history = (await self.call("GET", "approvals/ticket", "peer")).json()["item"]
        self.assertTrue(history["gateIsSnapshot"])
        self.assertEqual(history["myDecision"]["decision"], "approve")
        self.assertNotIn("Private process", str(history))
        with patch("app.services.storage.get", return_value=b"Result"):
            archive = await self.call("GET", "tasks/private/artifacts.zip?artifactVersionId=fixed", "peer")
        self.assertEqual(archive.status_code, 200)
        self.assertIn("Public%20title.zip", archive.headers["Content-Disposition"])

    async def test_only_a_recorded_creator_or_authorized_administrator_can_designate(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status, task.owner_user_id, task.assignee_user_id = "doing", "owner", "owner"
            task.created_by = None
            (await session.get(models.User, "peer")).is_super = True
            await session.commit()
        path = "tasks/shared/review-recipient"
        self.assertFalse((await self.call("GET", "tasks/shared")).json()["reviewSubmission"]["canAssign"])
        self.assertEqual((await self.call("PUT", path, json={"userId": "peer"})).status_code, 403)
        self.assertNotIn("reviewSubmission", (await self.call("GET", "tasks/shared", "outsider")).json())
        assigned = await self.call("PUT", path, "peer", json={"userId": "peer"})
        self.assertEqual(assigned.status_code, 200, assigned.text)

    async def test_expired_formal_review_blocks_creator_and_participating_reviewer(self):
        self.app.include_router(approvals.router)
        await self.seed()
        for actor in ("owner", "peer"):
            async with self.sessions.begin() as session:
                task = await session.get(models.Task, "shared")
                task.requester_user_id = "peer"
                task.acceptance_criteria = ["Check text"]
                artifact = await session.get(am.ArtifactVersion, "output")
                artifact.manifest = {"schemaVersion": "soduwork.delivery/1", "complete": True,
                                     "primary": [], "problems": [], "text": "Delivered"}
                request = await session.get(am.ApprovalRequest, "review")
                request.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
                if actor == "peer":
                    request.policy_snapshot = {"reviewRoutingVersion": 2}
                    assignment = await session.scalar(select(am.ApprovalAssignment).where(
                        am.ApprovalAssignment.request_id == request.id))
                    assignment.user_id = actor
                    assignment.sources = [{"type": "designated_reviewer"}]
            packet = (await self.call("GET", "tasks/shared/acceptance-context", actor)).json()
            self.assertFalse(packet["canDecide"])
            body = {key: packet[key] for key in ("approvalId", "artifactVersionId", "requirementVersion")}
            body["report"] = {"verdict": "approve", "summary": "Read text", "checks": [
                {"criterion": "criterion-1", "result": "pass", "evidence": "Verified text"}]}
            self.assertEqual((await self.call("POST", "tasks/shared/auto-review", actor, json=body)).status_code, 403)
            manual = await self.call("POST", "approvals/review/decision", actor, json={"decision": "approve"})
            self.assertEqual(manual.status_code, 403)
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(am.ApprovalDecision.id)))

    async def seed(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "doing"
            session.add_all([
                am.ArtifactVersion(id="output", task_id=task.id, kind="files", seq=1,
                                   state="candidate", checksum="output"),
                am.ApprovalRequest(id="review", task_id=task.id, artifact_version_id="output",
                                   action="review", status="pending"),
                am.ApprovalAssignment(request_id="review", user_id="owner", user_name="Owner"),
            ])
            device = models.Client(id="second-device", user_ref="owner", auth_state="active")
            self.clients[device.id] = device
            session.add(device)
            await session.commit()

    async def test_notice_keeps_the_assigned_reviewer_public_title_and_valid_devices(self):
        await self.seed()
        publish = AsyncMock()
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.owner_user_id = task.assignee_user_id = "owner"
            task.title = "Private execution title"
            task.requirement_content = {"title": "Public requirement", "note": "Original brief"}
            request = await session.get(am.ApprovalRequest, "review")
            request.policy_snapshot = {"reviewRoutingVersion": 2}
            assignment = await session.scalar(select(am.ApprovalAssignment).where(
                am.ApprovalAssignment.request_id == request.id))
            assignment.user_id = "peer"
            assignment.sources = [{"type": "designated"}]
            session.add_all([
                models.Client(id="reviewer-device", user_ref="peer", auth_state="active"),
                models.Client(id="revoked-reviewer", user_ref="peer", auth_state="active",
                              revoked_at=datetime.now(timezone.utc)),
                models.Client(id="pending-reviewer", user_ref="peer", auth_state="pending"),
            ])
            await session.commit()
            self.assertEqual(await requirement_review_access.pending_assignments(session, [task.id]),
                             {(task.id, "peer")})
            await code_delivery.notify_reviewer(session, task, "output", "交付成果", publish=publish,
                                                review_request_id=request.id)
        self.assertEqual({(call.args[0], call.kwargs["user_id"]) for call in publish.await_args_list},
                         {("peer", "peer"), ("reviewer-device", "peer")})
        for call in publish.await_args_list:
            self.assertEqual(call.args[1]["noticeEventId"], "review:review")
            self.assertIn("Public requirement", call.args[1]["text"])
            self.assertNotIn("Private execution title", call.args[1]["text"])

    async def test_notice_uses_only_the_current_request_even_when_an_older_one_is_pending(self):
        await self.seed()
        publish = AsyncMock()
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            older = await session.get(am.ApprovalRequest, "review")
            older.created_at = datetime.now(timezone.utc) - timedelta(seconds=10)
            current = am.ApprovalRequest(id="reopened", task_id=task.id, artifact_version_id="output",
                action="review", status="pending", created_at=datetime.now(timezone.utc))
            session.add_all([current, am.ApprovalAssignment(request_id=current.id, user_id="owner")])
            await session.commit()
            await code_delivery.notify_reviewer(session, task, "output", "交付成果", publish=publish,
                                                review_request_id=older.id)
            await code_delivery.notify_reviewer(session, task, "other-version", "交付成果", publish=publish,
                                                review_request_id=current.id)
            publish.assert_not_awaited()
            # Direct delivery and a delayed outbox job identify the same current gate.
            await code_delivery.notify_reviewer(session, task, "output", "交付成果", publish=publish)
            await code_delivery.notify_reviewer(session, task, "output", "交付成果", publish=publish,
                                                review_request_id=current.id)
            self.assertEqual(publish.await_count, 4)
            self.assertEqual({call.args[1]["noticeEventId"] for call in publish.await_args_list},
                             {"review:reopened"})
            publish.reset_mock()
            current.status = "cancelled"
            await session.commit()
            await code_delivery.notify_reviewer(session, task, "output", "交付成果", publish=publish)
            await code_delivery.notify_reviewer(session, task, "output", "交付成果", publish=publish,
                                                review_request_id=older.id)
            publish.assert_not_awaited()

    async def test_notice_does_not_replay_an_older_version_after_redelivery(self):
        await self.seed()
        publish = AsyncMock()
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            session.add(am.ArtifactVersion(id="replacement", task_id=task.id, kind="files", seq=2,
                                           state="candidate", checksum="new-output"))
            await session.commit()
            await code_delivery.notify_reviewer(session, task, "output", "交付成果", publish=publish,
                                                review_request_id="review")
            await code_delivery.notify_reviewer(session, task, "replacement", "交付成果", publish=publish)
        publish.assert_not_awaited()

    async def test_creator_can_review_running_status_on_both_devices_and_list(self):
        await self.seed()
        for who in ("owner", "second-device"):
            detail = await self.call("GET", "tasks/shared", who)
            self.assertEqual(detail.status_code, 200, detail.text)
            self.assertEqual(detail.json()["status"], "doing")
            self.assertEqual(detail.json()["requirementStage"], "reviewing")
            self.assertTrue(detail.json()["canReview"])
            self.assertEqual(detail.json()["reviewRequestId"], "review")
            self.assertTrue(detail.json()["reviewArtifactId"])
            listing = await self.call("GET", "tasks", who)
            item = next(row for row in listing.json() if row["id"] == "shared")
            self.assertTrue(item["canReview"])
            self.assertEqual(item["reviewRequestId"], detail.json()["reviewRequestId"])
            self.assertEqual(item["reviewArtifactId"], detail.json()["reviewArtifactId"])
        peer = await self.call("GET", "tasks/shared", "peer")
        self.assertFalse(peer.json()["canReview"])
        self.assertNotIn("reviewRequestId", peer.json())
        self.assertNotIn("reviewArtifactId", peer.json())
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            prepared = await task_requirements.prepare_notifications(session, task, list(self.clients.values()))
            self.assertEqual(prepared["second-device"].reviewable, {"shared"})
            self.assertEqual(prepared["peer"].reviewable, set())

    async def test_own_decision_and_completed_delivery_remove_review_right(self):
        await self.seed()
        async with self.sessions() as session:
            session.add(am.ApprovalDecision(request_id="review", user_id="owner",
                                            user_name="Owner", decision="approve", note="Checked"))
            await session.commit()
        for who in ("owner", "second-device"):
            detail = await self.call("GET", "tasks/shared", who)
            self.assertFalse(detail.json()["canReview"], "A remaining co-sign gate is not another vote")
            listing = await self.call("GET", "tasks", who)
            item = next(row for row in listing.json() if row["id"] == "shared")
            self.assertFalse(item["canReview"])
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            prepared = await task_requirements.prepare_notifications(session, task, list(self.clients.values()))
            self.assertEqual(prepared["owner"].reviewable, set())
            self.assertEqual(prepared["second-device"].reviewable, set())
            self.assertEqual((await session.get(am.ApprovalRequest, "review")).status, "pending")
            task.status, task.reviewed_at = "done", datetime.now(timezone.utc)
            (await session.get(am.ApprovalRequest, "review")).status = "approved"
            await session.commit()
        detail = await self.call("GET", "tasks/shared")
        self.assertEqual(detail.json()["requirementStage"], "delivered")
        self.assertFalse(detail.json()["canReview"])

    async def test_direct_unreviewed_completion_keeps_creator_review_entry(self):
        async with self.sessions() as session:
            task = await session.get(models.Task, "shared")
            task.status = "done"
            await session.commit()
        for who, allowed in (("owner", True), ("peer", False)):
            detail = await self.call("GET", "tasks/shared", who)
            self.assertEqual(detail.status_code, 200, detail.text)
            self.assertEqual(detail.json()["canReview"], allowed)

    async def test_stale_expired_unassigned_and_foreign_reviews_are_not_actionable(self):
        await self.seed()
        async with self.sessions() as session:
            self.assertEqual(await requirement_review_access.pending_task_ids(session, "peer", ["shared"]), set())
            self.assertEqual(await requirement_review_access.pending_task_ids(session, "owner", ["shared"]), {"shared"})
            request = await session.get(am.ApprovalRequest, "review")
            request.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
            await session.flush()
            self.assertEqual(await requirement_review_access.pending_task_ids(session, "owner", ["shared"]), set())
            request.expires_at = None
            session.add(am.ApprovalRequest(id="new-review", task_id="shared", artifact_version_id="output",
                                          action="review", status="rejected",
                                          created_at=datetime.now(timezone.utc) + timedelta(seconds=1)))
            await session.flush()
            self.assertEqual(await requirement_review_access.pending_task_ids(session, "owner", ["shared"]), set())
            session.add(am.ArtifactVersion(id="new-output", task_id="shared", kind="files", seq=2,
                                          state="candidate", checksum="new"))
            session.add(am.ApprovalRequest(id="unassigned", task_id="shared", artifact_version_id="new-output",
                                          action="review", status="pending"))
            await session.flush()
            self.assertEqual(await requirement_review_access.pending_task_ids(session, "owner", ["shared"]), set())
