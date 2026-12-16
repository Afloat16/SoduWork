"""Real HTTP/SQLite delivery and creator-owned review without private model metadata."""
import base64
import hashlib
import json
import tempfile
import unittest
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

from sqlalchemy import delete, event, select

import test_unified_requirements as fixture
from app import automation_models as am, models
from app.services import storage


class LocalRequirementDeliveryTests(unittest.IsolatedAsyncioTestCase):
    asyncTearDown = fixture.UnifiedRequirementTests.asyncTearDown
    call = fixture.UnifiedRequirementTests.call

    async def asyncSetUp(self):
        await fixture.UnifiedRequirementTests.asyncSetUp(self)
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix="soduwork-local-review-"))
        self.enterContext(patch.object(storage, "_LOCAL_DIR", directory))

    async def create_running(self, mode):
        response = await self.call("POST", "tasks", json={
            "title": "Single-account delivery", "note": "Create a reviewable report",
            "acceptanceCriteria": ["Includes the completed report"], "triageStage": "ready"})
        self.assertEqual(response.status_code, 200, response.text)
        tid = response.json()["id"]
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            self.assertEqual(task.created_by, "owner")
            self.assertEqual(task.assignee_user_id, "owner")
            task.status = "doing"
            task.work_routing = {"executionSubmissionMode": mode, "conversationTurn": {
                "turnId": "turn", "conversationId": "chat", "executor": "native", "state": "running"}}
            await session.commit()
        return tid

    async def deliver(self, tid, model="", **fields):
        result = await self.call("POST", "tasks/" + tid + "/conversation-delivery",
            data={"conversationId": "chat", "turnId": "turn", "paths": "report.md",
                  "categories": "primary", "outcome": "completed", "model": model, **fields},
            files={"files": ("report.md", b"Complete report with verification evidence", "text/markdown")})
        if result.status_code == 200:
            settled = await self.call("POST", "tasks/" + tid + "/conversation-turn", json={
                "conversationId": "chat", "turnId": "turn", "executor": "native", "action": "complete"})
            self.assertEqual(settled.status_code, 200, settled.text)
        return result

    async def test_reclaimed_delivery_links_its_submission_without_replacing_business_receipt(self):
        tid = await self.create_running("manual")
        invalid = await self.deliver(tid, submissionId="not a message id")
        self.assertEqual(invalid.status_code, 422, invalid.text)
        delivered = await self.deliver(tid, submissionId="resumed-2")
        self.assertEqual(delivered.status_code, 200, delivered.text)
        async with self.sessions() as session:
            (row,) = (await session.execute(select(models.Attachment).where(
                models.Attachment.task_id == tid, models.Attachment.role == "output"))).scalars().all()
            self.assertEqual(row.evidence_meta["submissionId"], "resumed-2")
            self.assertEqual(row.evidence_meta["identifier"], "turn")
            self.assertEqual(row.evidence_meta["conversationId"], "chat")

    async def test_confirmed_output_index_survives_retry_before_settlement(self):
        tid = await self.create_running("manual")
        data = {"conversationId": "chat", "turnId": "turn", "submissionId": "resumed-2",
                "includeOutputIndex": "true", "paths": "report.md", "categories": "primary"}
        async def upload():
            response = await self.call("POST", f"tasks/{tid}/conversation-delivery", data=data,
                files={"files": ("report.md", b"Completed report.", "text/markdown")})
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()
        first = await upload()
        second = await upload()
        self.assertTrue(second["already"])
        self.assertEqual(first["outputIndex"], second["outputIndex"])
        row, = second["outputIndex"]
        self.assertTrue(row["id"])
        self.assertEqual((row["taskId"], row["role"], row["filename"]), (tid, "output", "report.md"))
        self.assertEqual(row["evidenceMeta"]["submissionId"], "resumed-2")
        self.assertNotIn("url", row)
        self.assertNotIn("verification", row["evidenceMeta"])

    async def assert_pending_creator_review(self, tid):
        detail = await self.call("GET", "tasks/" + tid)
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertEqual(detail.json()["requirementStage"], "reviewing")
        self.assertTrue(detail.json()["canReview"])
        async with self.sessions() as session:
            request = await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.task_id == tid))
            self.assertEqual((request.action, request.status, request.required_count), ("review", "pending", 1))
            assignments = (await session.scalars(select(am.ApprovalAssignment).where(
                am.ApprovalAssignment.request_id == request.id))).all()
            self.assertEqual([row.user_id for row in assignments], ["owner"])
            self.assertIsNone((await session.get(models.Task, tid)).reviewed_at)
            self.assertIsNone(await session.scalar(select(am.ApprovalDecision.id).where(
                am.ApprovalDecision.request_id == request.id)))
        foreign = await self.call("POST", "tasks/" + tid + "/review", "peer", json={})
        self.assertIn(foreign.status_code, (403, 404), foreign.text)

    async def test_partial_delivery_cleans_uncommitted_files_and_preserves_committed_ones(self):
        tid = await self.create_running("manual")
        paths = ["first.md", "second.md"]
        files = [("files", (name, b"# Report\n", "text/markdown")) for name in paths]
        data = {"conversationId": "chat", "turnId": "turn", "paths": paths}
        route = f"tasks/{tid}/conversation-delivery"
        original = storage.put

        def put(key, content, content_type):
            if key.endswith("-second.md"):
                original(key, content[:1], content_type)
                raise OSError("fixture write failure")
            return original(key, content, content_type)

        with patch.object(storage, "put", side_effect=put), self.assertRaisesRegex(OSError, "fixture write"):
            await self.call("POST", route, files=files, data=data)
        self.assertFalse(any(path.is_file() for path in Path(storage._LOCAL_DIR).rglob("*")))
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(models.Attachment.id).where(models.Attachment.task_id == tid)))

        with patch("app.services.task_access.publish_task", side_effect=RuntimeError("fixture notify failure")), \
                self.assertRaisesRegex(RuntimeError, "fixture notify"):
            await self.call("POST", route, files=files, data=data)
        self.assertEqual(sum(path.is_file() for path in Path(storage._LOCAL_DIR).rglob("*")), 2)
        replay = await self.call("POST", route, files=files, data=data)
        self.assertTrue(replay.json()["already"], replay.text)

    async def test_visible_capture_sent_as_primary_only_supplies_review_evidence(self):
        tid = await self.create_running("auto")
        capture = ".soduwork/evidence/result.png"
        requested = "design-screenshot.png"
        png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")
        result = await self.call("POST", f"tasks/{tid}/conversation-delivery",
            data={"conversationId": "chat", "turnId": "turn", "paths": [capture, requested],
                  "categories": ["primary", "primary"], "outcome": "completed"},
            files=[("files", ("result.png", png, "image/png")), ("files", (requested, png, "image/png"))])
        self.assertEqual(result.status_code, 200, result.text)
        async with self.sessions() as session:
            artifact = await session.scalar(select(am.ArtifactVersion).where(am.ArtifactVersion.task_id == tid))
            self.assertEqual([item["name"] for item in artifact.manifest["files"]], [requested])
            self.assertEqual([item["name"] for item in artifact.manifest["evidence"]], [capture])
            review = await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.task_id == tid))
            self.assertEqual(review.artifact_version_id, artifact.id)

    async def test_single_account_auto_delivery_is_identical_for_private_and_managed_models(self):
        for model in ("", "managed-model"):
            with self.subTest(model=model):
                tid = await self.create_running("auto")
                response = await self.deliver(tid, model)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertTrue(response.json()["ok"])
                await self.assert_pending_creator_review(tid)

    async def test_artifact_bot_no_project_dispatch_stops_at_pending_review(self):
        for agent in ("local:pi", "local:qwen"):
            with self.subTest(agent=agent):
                await self.assert_artifact_bot_delivery(agent)

    async def assert_artifact_bot_delivery(self, agent):
        created = await self.call("POST", "tasks", json={"title": "Standalone report",
            "note": "Prepare a report", "acceptanceCriteria": ["A complete report"], "triageStage": "ready"})
        self.assertEqual(created.status_code, 200, created.text)
        tid = created.json()["id"]
        task = (await self.call("GET", f"tasks/{tid}")).json()
        self.assertTrue({"executor", "assignee"}.issubset(task["myRoles"]))
        self.assertTrue(task["canViewExecution"] and not task["readOnly"])
        self.assertFalse(task.get("workflow") or task.get("repoId") or task.get("projectId"))
        self.assertFalse((task.get("ai") or {}).get("state"))
        guard = {"requirementVersion": task["requirementVersion"], "updatedAt": task["updatedAt"],
                 "projectId": "", "artifactOnly": False}
        scope = {"conversationId": "chat", "turnId": "turn", "executor": "native", "submissionMode": "auto",
                 "requirementBot": guard}
        route = f"tasks/{tid}/conversation-turn"
        prepare = {**scope, "action": "prepare", "executionChoice": "native", "agentId": agent}
        stale = await self.call("POST", route, json={**prepare, "requirementBot": {**guard, "updatedAt": 1}})
        self.assertEqual(stale.status_code, 409, stale.text)
        queued = await self.call("POST", route, json=prepare)
        self.assertEqual(queued.status_code, 200, queued.text)
        self.assertEqual(queued.json()["turn"]["requirementBot"], guard)
        self.assertEqual(queued.json()["task"]["workRouting"]["executionContext"]["agent"]["id"], agent)
        started = await self.call("POST", route, json={**scope, "action": "start"})
        self.assertEqual(started.status_code, 200, started.text)
        delivered = await self.deliver(tid)
        self.assertEqual(delivered.status_code, 200, delivered.text)
        await self.assert_pending_creator_review(tid)

    async def test_new_default_html_requirement_without_declared_criteria_reaches_review(self):
        created = await self.call("POST", "tasks", json={"title": "HTML greeting",
            "note": "Create an HTML file displaying hello", "triageStage": "ready"})
        self.assertEqual(created.status_code, 200, created.text)
        tid = created.json()["id"]
        scope = {"conversationId": "chat", "turnId": "turn", "executor": "native"}
        for action in ("prepare", "start"):
            response = await self.call("POST", "tasks/" + tid + "/conversation-turn", json={
                **scope, "action": action, **({"submissionChoice": "infer"} if action == "prepare" else {})})
            self.assertEqual(response.status_code, 200, response.text)
        delivered = await self.call("POST", "tasks/" + tid + "/conversation-delivery",
            data={"conversationId": "chat", "turnId": "turn", "paths": "index.html",
                  "categories": "primary", "outcome": "completed"},
            files={"files": ("index.html", b"<!doctype html><html><body>hello</body></html>", "text/html")})
        self.assertEqual(delivered.status_code, 200, delivered.text)
        self.assertEqual(delivered.json()["submissionMode"], "auto")
        settled = await self.call("POST", "tasks/" + tid + "/conversation-turn", json={**scope, "action": "complete"})
        self.assertEqual(settled.status_code, 200, settled.text)
        await self.assert_pending_creator_review(tid)

    async def test_self_assigned_default_native_delivery_notifies_the_creator_on_both_sockets(self):
        from app.realtime import Hub
        from app.services import cloud_sync_notifications, cluster_bus, task_access, task_notifications

        # The fixture shares one SQLite connection. A cloud-sync hint reader
        # closing its session can roll back an in-flight review on that connection.
        await cloud_sync_notifications.stop()

        class Socket:
            def __init__(self):
                self.messages = []

            async def accept(self):
                pass

            async def send_json(self, event):
                self.messages.append(event)

        hub, workspace, overlay = Hub(), Socket(), Socket()
        with patch.object(cluster_bus.bus, "enabled", False), \
             patch.object(task_access, "hub", hub), patch("app.realtime.hub", hub):
            await hub.connect("owner", workspace, user_id="owner")
            await hub.connect("owner", overlay, user_id="owner")
            created = await self.call("POST", "tasks", json={"title": "Self-assigned HTML",
                "note": "Create an HTML greeting", "triageStage": "ready"})
            self.assertEqual(created.status_code, 200, created.text)
            tid = created.json()["id"]
            async with self.sessions() as session:
                task = await session.get(models.Task, tid)
                self.assertEqual((task.created_by, task.assignee_user_id), ("owner", "owner"))
                self.assertIsNone(await session.scalar(select(models.MateMessage.id).where(
                    models.MateMessage.conversation_id == "task:" + tid)))
            while await task_notifications.run_once(self.sessions):
                pass
            self.assertFalse(any(event["type"] == "notice" for event in workspace.messages),
                             "assigning to yourself is quiet")
            turn = {"conversationId": "chat", "turnId": "turn", "executor": "native"}
            for action in ("prepare", "start"):
                response = await self.call("POST", f"tasks/{tid}/conversation-turn", json={
                    **turn, "action": action, **({"submissionChoice": "infer"} if action == "prepare" else {})})
                self.assertEqual(response.status_code, 200, response.text)
            delivered = await self.call("POST", f"tasks/{tid}/conversation-delivery",
                data={"conversationId": "chat", "turnId": "turn", "paths": "index.html",
                      "categories": "primary", "outcome": "completed"},
                files={"files": ("index.html", b"<!doctype html><html><body>Hello</body></html>", "text/html")})
            self.assertEqual(delivered.status_code, 200, delivered.text)
            self.assertEqual(delivered.json()["submissionMode"], "auto")
            self.assertFalse(delivered.json().get("deliveryBlocked"), delivered.text)
            completed = await self.call("POST", f"tasks/{tid}/conversation-turn", json={**turn, "action": "complete"})
            self.assertEqual(completed.status_code, 200, completed.text)
            async with self.sessions() as session:
                request = await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.task_id == tid))
                self.assertIsNotNone(request, {"delivery": delivered.json(), "turn": completed.json().get("turn")})
                self.assertEqual(request.status, "pending")
                jobs = list(await session.scalars(select(models.TaskNotificationOutbox).where(
                    models.TaskNotificationOutbox.task_id == tid)))
                self.assertEqual([job.payload.get("review_request_id") for job in jobs
                                  if job.payload.get("review_request_id")], [request.id])
            while await task_notifications.run_once(self.sessions):
                pass
        for socket in (workspace, overlay):
            notices = [event for event in socket.messages if event["type"] == "notice"]
            self.assertEqual(len(notices), 1)
            self.assertEqual((notices[0]["taskId"], notices[0]["noticeEventId"]), (tid, "review:" + request.id))

    async def test_single_account_manual_submission_keeps_creator_eligible(self):
        tid = await self.create_running("manual")
        delivered = await self.deliver(tid)
        self.assertEqual(delivered.status_code, 200, delivered.text)
        self.assertTrue(delivered.json()["pendingSubmission"])
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(am.ApprovalRequest.id).where(
                am.ApprovalRequest.task_id == tid)))
        response = await self.call("POST", "tasks/" + tid + "/submit-review", json={"note": "Ready for review"})
        self.assertEqual(response.status_code, 200, response.text)
        await self.assert_pending_creator_review(tid)

    async def test_review_notice_reaches_current_devices_after_an_older_offline_registration(self):
        from app.realtime import Hub
        from app.services import cluster_bus, task_access, task_notifications

        class Socket:
            def __init__(self):
                self.messages = []

            async def accept(self):
                pass

            async def send_json(self, event):
                self.messages.append(event)

        tid = await self.create_running("auto")
        async with self.sessions() as session:
            session.add_all([
                models.Client(id="source-current", user_ref="owner", auth_state="active"),
                models.Client(id="second-current", user_ref="owner", auth_state="active"),
                models.Client(id="revoked", user_ref="owner", auth_state="active",
                              revoked_at=datetime.now(UTC)),
                models.Client(id="pending", user_ref="owner", auth_state="pending"),
            ])
            await session.commit()
        self.assertEqual((await self.deliver(tid)).status_code, 200)
        hub = Hub()
        sockets = {name: Socket() for name in ("source-current", "second-current", "revoked", "pending", "peer")}
        sent = []

        async def publish(device, event, *, user_id):
            if event["type"] == "notice":
                sent.append((device, event, user_id))
            await hub.publish(device, event, user_id=user_id)

        with patch.object(cluster_bus.bus, "enabled", False), \
             patch.object(task_access, "hub", hub), patch("app.realtime.hub", hub):
            for name, socket in sockets.items():
                await hub.connect(name, socket, user_id="peer" if name == "peer" else "owner")
            with patch.object(task_notifications, "publish_reliably", new=publish):
                while await task_notifications.run_once(self.sessions):
                    pass
        for name in ("source-current", "second-current"):
            notices = [event for event in sockets[name].messages if event["type"] == "notice"]
            self.assertEqual(len(notices), 1, name + " must receive review despite the older offline device")
        for name in ("revoked", "pending", "peer"):
            self.assertFalse(any(event["type"] == "notice" for event in sockets[name].messages), name)
        self.assertEqual({device for device, _, _ in sent}, {"owner", "source-current", "second-current"})
        self.assertEqual(len({event["noticeEventId"] for _, event, _ in sent}), 1)
        self.assertEqual({recipient for _, _, recipient in sent}, {"owner"})

    async def test_waiting_output_can_be_completed_in_the_same_turn(self):
        tid = await self.create_running("manual")
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            task.work_routing = {**task.work_routing, "executionSubmissionChoice": "infer"}
            await session.commit()
        body = {"conversationId": "chat", "turnId": "turn", "paths": "report.md",
                "categories": "primary", "outcome": "incomplete"}
        pending = await self.call("POST", "tasks/" + tid + "/conversation-delivery", data=body,
            files={"files": ("report.md", b"Draft report", "text/markdown")})
        self.assertEqual(pending.status_code, 200, pending.text)
        self.assertTrue(pending.json()["deferred"])
        waiting = await self.call("POST", "tasks/" + tid + "/conversation-turn", json={
            "conversationId": "chat", "turnId": "turn", "executor": "native", "action": "wait"})
        self.assertEqual(waiting.status_code, 200, waiting.text)
        # Receipts written by the previous version had no explicit outcome.
        async with self.sessions() as session:
            for event in await session.scalars(select(models.TaskEvent).where(
                    models.TaskEvent.task_id == tid, models.TaskEvent.kind == "ai.artifacts")):
                event.detail = {key: value for key, value in event.detail.items() if key != "outcome"}
            await session.commit()
        completed = await self.deliver(tid)
        self.assertEqual(completed.status_code, 200, completed.text)
        await self.assert_pending_creator_review(tid)
        async with self.sessions() as session:
            files = list(await session.scalars(select(models.Attachment).where(models.Attachment.task_id == tid)))
            self.assertEqual(sorted(file.role for file in files), ["output", "process"])
            final = next(file for file in files if file.role == "output")
            self.assertEqual(final.filename, "report.md")
            self.assertEqual(final.evidence_meta["round"], 2)
            final_bytes = b"Complete report with verification evidence"
            self.assertEqual(storage.get(final.storage_key, final.backend), final_bytes)
            artifact = await session.scalar(select(am.ArtifactVersion).where(am.ArtifactVersion.task_id == tid))
            frozen = [item for item in artifact.manifest["files"] if item["category"] == "primary"]
            self.assertEqual([(item["id"], item["sha256"]) for item in frozen],
                             [(final.id, hashlib.sha256(final_bytes).hexdigest())])

    async def test_explicit_manual_resumed_completion_does_not_create_an_automatic_review(self):
        tid = await self.create_running("manual")
        first = await self.call("POST", "tasks/" + tid + "/conversation-delivery",
            data={"conversationId": "chat", "turnId": "turn", "paths": "report.md",
                  "categories": "primary", "outcome": "incomplete"},
            files={"files": ("report.md", b"Draft report", "text/markdown")})
        self.assertEqual(first.status_code, 200, first.text)
        finished = await self.deliver(tid)
        self.assertEqual(finished.status_code, 200, finished.text)
        self.assertTrue(finished.json()["pendingSubmission"])
        self.assertFalse(finished.json().get("already", False))
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.task_id == tid)))
            self.assertIsNone(await session.scalar(select(am.ArtifactVersion).where(am.ArtifactVersion.task_id == tid)))

    async def test_auto_delivery_commits_review_before_any_notification_transport(self):
        from app.services import task_access, task_notifications
        tid = await self.create_running("auto")
        async with self.sessions() as session:
            await session.execute(delete(models.TaskNotificationOutbox))
            await session.commit()
        with patch.object(task_access.hub, "publish", new=AsyncMock()) as send:
            result = await self.call("POST", "tasks/" + tid + "/conversation-delivery",
                data={"conversationId": "chat", "turnId": "turn", "paths": "report.md",
                      "categories": "primary", "outcome": "completed"},
                files={"files": ("report.md", b"Complete report", "text/markdown")})
            self.assertEqual(result.status_code, 200, result.text)
            send.assert_not_awaited()
        await self.assert_pending_creator_review(tid)
        with patch.object(task_access.hub, "publish", new=AsyncMock()) as send:
            self.assertTrue(await task_notifications.run_once(self.sessions))
            notices = [call.args[1] for call in send.await_args_list if call.args[1].get("type") == "notice"]
            self.assertEqual([notice["taskId"] for notice in notices], [tid])

    async def test_delayed_delivery_notification_does_not_invite_review_of_a_closed_gate(self):
        from app.services import task_access, task_notifications
        tid = await self.create_running("auto")
        async with self.sessions() as session:
            await session.execute(delete(models.TaskNotificationOutbox))
            await session.commit()
        self.assertEqual((await self.deliver(tid)).status_code, 200)
        async with self.sessions() as session:
            request = await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.task_id == tid))
            request.status = "cancelled"
            await session.commit()
        with patch.object(task_access.hub, "publish", new=AsyncMock()) as send:
            self.assertTrue(await task_notifications.run_once(self.sessions))
            self.assertFalse(any(call.args[1].get("type") == "notice" for call in send.await_args_list))

    async def test_review_notice_identity_survives_job_replays_and_direct_delivery(self):
        from app.services import code_delivery, task_access, task_notifications
        tid = await self.create_running("auto")
        async with self.sessions() as session:
            await session.execute(delete(models.TaskNotificationOutbox))
            await session.commit()
        self.assertEqual((await self.deliver(tid)).status_code, 200)
        job = await task_notifications.claim(self.sessions)
        self.assertIsNotNone(job)
        with patch.object(task_access.hub, "publish", new=AsyncMock()) as send:
            await task_notifications.deliver(job, self.sessions)
            # A lost worker acknowledgment may replay the same committed gate.
            await task_notifications.deliver(job, self.sessions)
            async with self.sessions() as session:
                task = await session.get(models.Task, tid)
                request = await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.task_id == tid))
                await code_delivery.notify_reviewer(session, task, request.artifact_version_id, "交付成果")
        notices = [call.args[1] for call in send.await_args_list if call.args[1].get("type") == "notice"]
        self.assertEqual(len(notices), 3)
        self.assertTrue(notices[0].get("noticeEventId"))
        self.assertEqual(len({notice["noticeEventId"] for notice in notices}), 1)

    async def test_review_notice_distinguishes_redelivery_and_reopened_review(self):
        from app.services import code_delivery, release_control
        tid = await self.create_running("auto")
        publish = AsyncMock()
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            state = {"branch": "work", "target": "main", "commits": [{"sha": "a" * 40}]}
            first, _ = await release_control.ensure_code_candidate(session, task, state)
            await session.commit()
            await code_delivery.notify_reviewer(session, task, first.id, "交付成果", publish=publish)
            request = await session.scalar(select(am.ApprovalRequest).where(
                am.ApprovalRequest.artifact_version_id == first.id,
                am.ApprovalRequest.action == "review"))
            request.status = "rejected"
            state["commits"] = [{"sha": "b" * 40}]
            second, _ = await release_control.ensure_code_candidate(session, task, state)
            await session.commit()
            self.assertNotEqual(first.id, second.id)
            await code_delivery.notify_reviewer(session, task, second.id, "交付成果", publish=publish)
            request = await session.scalar(select(am.ApprovalRequest).where(
                am.ApprovalRequest.artifact_version_id == second.id,
                am.ApprovalRequest.action == "review"))
            request.status = "cancelled"
            request.created_at = datetime.now(UTC) - timedelta(seconds=2)
            await session.flush()
            await release_control.ensure_request(session, task, second, "review")
            await session.commit()
            await code_delivery.notify_reviewer(session, task, second.id, "交付成果", publish=publish)
        ids = [call.args[1]["noticeEventId"] for call in publish.await_args_list]
        self.assertEqual(len(ids), 3)
        self.assertEqual(len(set(ids)), 3, "rework and a reopened gate are separate business events")

    async def test_candidate_without_a_pending_review_does_not_invite_the_creator(self):
        from app.services import code_delivery
        tid = await self.create_running("manual")
        publish = AsyncMock()
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            first = am.ArtifactVersion(task_id=tid, seq=1, kind="files", checksum="first-round")
            session.add(first)
            await session.commit()
            await code_delivery.notify_reviewer(session, task, first.id, "交付成果", publish=publish)
            await code_delivery.notify_reviewer(session, task, first.id, "交付成果", publish=publish)
            second = am.ArtifactVersion(task_id=tid, seq=2, kind="files", checksum="next-round")
            session.add(second)
            await session.commit()
            await code_delivery.notify_reviewer(session, task, second.id, "交付成果", publish=publish)
        publish.assert_not_awaited()

    async def test_notification_failure_keeps_committed_review_and_retries_without_duplicate_gate(self):
        from app.services import task_access, task_notifications
        tid = await self.create_running("auto")
        async with self.sessions() as session:
            await session.execute(delete(models.TaskNotificationOutbox))
            await session.commit()
        self.assertEqual((await self.deliver(tid)).status_code, 200)
        with patch.object(task_access.hub, "publish", new=AsyncMock(side_effect=RuntimeError("offline"))):
            with self.assertLogs("uvicorn.error", level="ERROR"):
                self.assertTrue(await task_notifications.run_once(self.sessions))
        await self.assert_pending_creator_review(tid)
        async with self.sessions() as session:
            job = await session.scalar(select(models.TaskNotificationOutbox))
            self.assertIsNotNone(job)
            job.available_at = datetime.now(timezone.utc) - timedelta(seconds=1)
            await session.commit()
        with patch.object(task_access.hub, "publish", new=AsyncMock()):
            self.assertTrue(await task_notifications.run_once(self.sessions))
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(models.TaskNotificationOutbox)))
            self.assertEqual(len(list(await session.scalars(select(am.ApprovalRequest).where(
                am.ApprovalRequest.task_id == tid)))), 1)

    async def test_manual_submission_receipt_does_not_wait_for_notification_and_retry_is_idempotent(self):
        from app.services import task_access, task_notifications
        tid = await self.create_running("manual")
        self.assertEqual((await self.deliver(tid)).status_code, 200)
        async with self.sessions() as session:
            # Isolate this operation from the fixture's earlier creation notice.
            await session.execute(delete(models.TaskNotificationOutbox))
            await session.commit()
        with patch.object(task_access.hub, "publish", new=AsyncMock(side_effect=RuntimeError("transport unavailable"))) as send:
            response = await self.call("POST", "tasks/" + tid + "/submit-review", json={})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertTrue(response.json()["ok"])
            self.assertEqual(response.json()["task"]["requirementStage"], "reviewing")
            send.assert_not_awaited()
            retry = await self.call("POST", "tasks/" + tid + "/submit-review", json={})
            self.assertTrue(retry.json()["already"])
            async with self.sessions() as session:
                self.assertEqual(len(list(await session.scalars(select(am.ApprovalRequest).where(
                    am.ApprovalRequest.task_id == tid)))), 1)
                self.assertEqual(len(list(await session.scalars(select(am.ArtifactVersion).where(
                    am.ArtifactVersion.task_id == tid)))), 1)
                jobs = list(await session.scalars(select(models.TaskNotificationOutbox)))
                self.assertEqual([(job.task_id, job.event_type) for job in jobs], [(tid, "task.updated")])
            with self.assertLogs("uvicorn.error", level="ERROR"):
                self.assertTrue(await task_notifications.run_once(self.sessions))
        async with self.sessions() as session:
            job = await session.scalar(select(models.TaskNotificationOutbox))
            self.assertEqual(job.attempts, 1)
            self.assertIsNone(job.lease_token)
            job.available_at = datetime.now(timezone.utc) - timedelta(seconds=1)
            await session.commit()
        with patch.object(task_access.hub, "publish", new=AsyncMock()) as send:
            self.assertTrue(await task_notifications.run_once(self.sessions))
            self.assertEqual([(call.args[0], call.kwargs["user_id"], call.args[1]["type"])
                              for call in send.await_args_list],
                             [("owner", "owner", "task.updated"), ("owner", "owner", "notice")])
            self.assertEqual(send.await_args_list[0].args[1]["task"]["requirementStage"], "reviewing")
        self.assertFalse(await task_notifications.run_once(self.sessions))

    async def test_submission_notice_goes_to_the_fallback_reviewer(self):
        from app.services import task_access, task_notifications
        tid = await self.create_running("manual")
        self.assertEqual((await self.deliver(tid)).status_code, 200)
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            task.created_by = None
            task.requester_user_id = "peer"
            await session.execute(delete(models.TaskNotificationOutbox))
            await session.commit()
        submitted = await self.call("POST", "tasks/" + tid + "/submit-review", json={})
        self.assertEqual(submitted.status_code, 200, submitted.text)
        with patch.object(task_access.hub, "publish", new=AsyncMock()) as send:
            self.assertTrue(await task_notifications.run_once(self.sessions))
            notices = [(call.args[0], call.kwargs["user_id"]) for call in send.await_args_list
                       if call.args[1]["type"] == "notice"]
            self.assertEqual(notices, [("peer", "peer")])

    async def test_manual_submission_and_notification_are_atomic_when_outbox_storage_fails(self):
        tid = await self.create_running("manual")
        self.assertEqual((await self.deliver(tid)).status_code, 200)
        async with self.sessions() as session:
            await session.execute(delete(models.TaskNotificationOutbox))
            await session.commit()
        def fail_outbox(_connection, _cursor, sql, _parameters, _context, _many):
            if sql.startswith("INSERT INTO task_notification_outbox"):
                raise RuntimeError("isolated notification storage failure")
        event.listen(self.engine.sync_engine, "before_cursor_execute", fail_outbox)
        try:
            with self.assertRaisesRegex(RuntimeError, "notification storage failure"):
                await self.call("POST", "tasks/" + tid + "/submit-review", json={})
        finally:
            event.remove(self.engine.sync_engine, "before_cursor_execute", fail_outbox)
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.task_id == tid)))
            self.assertIsNone(await session.scalar(select(models.TaskNotificationOutbox)))
        detail = await self.call("GET", "tasks/" + tid)
        self.assertEqual(detail.json()["requirementStage"], "delivering")
        response = await self.call("POST", "tasks/" + tid + "/submit-review", json={})
        self.assertEqual(response.status_code, 200, response.text)

    async def test_legacy_device_references_are_not_persisted_with_deliverables(self):
        for model in ("local:model-" + "a" * 32, "local:private:wire-model",
                      "image::device:private::local:model-" + "b" * 32):
            with self.subTest(model=model):
                tid = await self.create_running("auto")
                response = await self.deliver(tid, model)
                self.assertEqual(response.status_code, 200, response.text)
                await self.assert_pending_creator_review(tid)
                async with self.sessions() as session:
                    events = (await session.scalars(select(models.TaskEvent).where(models.TaskEvent.task_id == tid))).all()
                    attachments = (await session.scalars(select(models.Attachment).where(models.Attachment.task_id == tid))).all()
                    captured = json.dumps([[(row.actor, row.detail) for row in events],
                                           [(row.uploaded_by, row.evidence_meta) for row in attachments]])
                    self.assertNotIn(model, captured)
                    self.assertNotIn("local:", captured)

    async def test_missing_creator_is_not_inferred_from_the_current_executor(self):
        tid = await self.create_running("manual")
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            task.created_by = None
            await session.commit()
        delivered = await self.deliver(tid)
        self.assertEqual(delivered.status_code, 200, delivered.text)
        denied = await self.call("POST", "tasks/" + tid + "/submit-review", json={})
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertIn("未记录创建人", denied.json()["detail"])
        self.assertIn("管理员", denied.json()["detail"])
        async with self.sessions() as session:
            self.assertIsNone((await session.get(models.Task, tid)).created_by)
            self.assertIsNone(await session.scalar(select(am.ApprovalAssignment.id)))


if __name__ == "__main__":
    unittest.main()
