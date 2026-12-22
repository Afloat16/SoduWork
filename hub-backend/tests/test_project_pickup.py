"""Project pickup through desktop HTTP routes with isolated users, storage and SQLite."""
import asyncio
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import test_unified_requirements as fixtures
from app import automation_models as am, models
from app.api import clients
from app.services import storage

PICKUP = "team/inbox/claim-next"


def requirement(tid, *, project="p", **fields):
    return models.Task(id=tid, title="Write a report", status="todo", pool_org_id="company",
                       triage_stage="ready", project_id=project, created_by="owner",
                       acceptance_criteria=["Reports 55"], **fields)


class ProjectPickupTests(unittest.IsolatedAsyncioTestCase):
    asyncTearDown = fixtures.UnifiedRequirementTests.asyncTearDown
    call = fixtures.UnifiedRequirementTests.call

    async def asyncSetUp(self):
        await fixtures.UnifiedRequirementTests.asyncSetUp(self)
        self.app.include_router(clients.router)
        self.enterContext(patch.object(storage, "_LOCAL_DIR", self.temp.name))
        async with self.sessions.begin() as session:
            session.add(models.Project(id="p", name="Project", org_id="company", owner_user_id="owner"))

    async def post(self, path, who, **kwargs):
        response = await self.call("POST", path, who, **kwargs)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def pickup(self, who, *, include_pool=True):
        return await self.post(PICKUP, who, json={"projectId": "p", "includePool": include_pool})

    async def _file_turn(self, number, **guard):
        task = (await self.call("GET", "tasks/revise", "peer")).json()
        return {"conversationId": f"chat-{number}", "turnId": f"turn-{number}", "executor": "native",
                "executionChoice": "native", "agentId": "local:pi", "submissionMode": "auto",
                "requirementBot": {"projectId": "p", "artifactOnly": False,
                                    "requirementVersion": task["requirementVersion"],
                                    "updatedAt": task["updatedAt"], **guard}}

    async def _deliver_and_reject(self, turn, *, manual=False):
        path = "tasks/revise/"
        scope = {k: turn[k] for k in ("conversationId", "turnId")}
        await self.post(path + "conversation-delivery", "peer",
                        data={**scope, "paths": "report.md", "categories": "primary", "outcome": "completed"},
                        files={"files": ("report.md", turn["turnId"].encode(), "text/markdown")})
        await self.post(path + "conversation-turn", "peer", json={**scope, "action": "complete"})
        packet = (await self.call("GET", path + "acceptance-context", "owner")).json()
        body = {key: packet[key] for key in ("approvalId", "artifactVersionId", "requirementVersion",
                                             "requirementTimelineRevision")}
        if manual:
            await self.post(path + "reject-artifact", "owner", json={"toAI": True, "note": "Correct the result"})
        else:
            body["report"] = {"verdict": "reject", "summary": "Correct the result", "checks": [
                {"criterion": packet["criteria"][0]["id"], "result": "fail", "evidence": "Missing 55"}]}
            await self.post(path + "auto-review", "owner", json=body)
        task = (await self.call("GET", "tasks/revise", "peer")).json()
        return packet, task["workRouting"]["reworkPending"]

    async def _first_turn(self, *, manual_claim=False, **guard):
        async with self.sessions.begin() as session:
            session.add(requirement("revise"))
        if manual_claim:
            await self.post("team/inbox/revise/claim", "peer", json={})
        else:
            self.assertEqual((await self.pickup("peer"))["taskId"], "revise")
        turn = await self._file_turn(1, **guard)
        for action in ("prepare", "start"):
            await self.post("tasks/revise/conversation-turn", "peer", json={**turn, "action": action})
        return turn

    async def test_project_bot_revises_only_one_rejected_file_version(self):
        turn = await self._first_turn(allowRework=True)
        packet, pending = await self._deliver_and_reject(turn)
        request = packet["approvalId"]
        self.assertEqual(pending["botFileIds"], packet["attachmentIds"])
        self.assertEqual(pending["versionId"], packet["artifactVersionId"])
        self.assertEqual(pending["ref"], "conversation:chat-1")
        listing = (await self.call("GET", "tasks", "peer")).json()
        detail = (await self.call("GET", "tasks/revise", "peer")).json()
        for row in (detail, next(task for task in listing if task["id"] == "revise")):
            self.assertEqual((row["status"], row["requirementStage"]), ("doing", "delivering"))
            self.assertTrue(row["canContinueExecution"])
            self.assertFalse(row["claimedByMe"])
            self.assertEqual(row["workRouting"]["reworkPending"], pending)
            original = row["workRouting"]["conversationTurn"]
            self.assertEqual(original["requirementBot"], turn["requirementBot"])
            self.assertEqual(original["botAgentId"], "local:pi")
        revision = await self._file_turn(2, reworkRequestId=request)
        revision["expectedReworkRequestId"] = request
        path = "tasks/revise/conversation-turn"
        for change in ({"agentId": "local:codex"}, {"expectedReworkRequestId": "old"},
                       {"conversationId": turn["conversationId"]},
                       {"requirementBot": {**revision["requirementBot"], "allowRework": True}}):
            denied = await self.call("POST", path, "peer", json={**revision, **change})
            self.assertEqual(denied.status_code, 409, denied.text)
        queued = await self.post(path, "peer", json=revision)
        self.assertNotIn("reworkPending", queued["task"]["workRouting"])
        self.assertEqual((await self.post(path, "peer", json=revision))["turn"], queued["turn"])
        duplicate = await self.call("POST", path, "peer", json={**revision, "turnId": "other"})
        self.assertEqual(duplicate.status_code, 409)
        started = await self.post(path, "peer", json={**revision, "action": "start"})
        for receipt in (queued["turn"], started["turn"]):
            self.assertEqual(receipt["reworkRequestId"], request)
            self.assertEqual(receipt["requirementBot"], revision["requirementBot"])
            self.assertEqual(receipt["botAgentId"], "local:pi")
        second, pending = await self._deliver_and_reject(revision)
        self.assertNotEqual(second["approvalId"], request)
        self.assertNotIn("botFileIds", pending)
        third = await self._file_turn(3, reworkRequestId=second["approvalId"])
        third["expectedReworkRequestId"] = second["approvalId"]
        self.assertEqual((await self.call("POST", path, "peer", json=third)).status_code, 409)

    async def test_no_revision_without_opt_in(self):
        _, pending = await self._deliver_and_reject(await self._first_turn())
        self.assertNotIn("botFileIds", pending)

    async def test_manual_rejection_does_not_delegate_revision(self):
        _, pending = await self._deliver_and_reject(await self._first_turn(allowRework=True), manual=True)
        self.assertNotIn("botFileIds", pending)

    async def test_revision_rechecks_original_claim_at_start_after_manual_pickup(self):
        turn = await self._first_turn(manual_claim=True, allowRework=True)
        packet, pending = await self._deliver_and_reject(turn)
        self.assertEqual(pending["botFileIds"], packet["attachmentIds"])
        revision = await self._file_turn(2, reworkRequestId=packet["approvalId"])
        revision["expectedReworkRequestId"] = packet["approvalId"]
        path = "tasks/revise/conversation-turn"
        await self.post(path, "peer", json=revision)
        async with self.sessions.begin() as session:
            # Even another claim on the same machine starts a different grant.
            session.add(models.TaskEvent(task_id="revise", kind="claim", detail={"userId": "peer", "clientId": "peer"}))
        denied = await self.call("POST", path, "peer", json={**revision, "action": "start"})
        self.assertEqual(denied.status_code, 409, denied.text)

    async def test_missing_fixed_output_prevents_automatic_revision(self):
        turn = await self._first_turn(allowRework=True)
        packet, pending = await self._deliver_and_reject(turn)
        async with self.sessions.begin() as session:
            attachment = await session.get(models.Attachment, pending["botFileIds"][0])
            attachment.source_ref = "conversation:other"
        revision = await self._file_turn(2, reworkRequestId=packet["approvalId"])
        revision["expectedReworkRequestId"] = packet["approvalId"]
        denied = await self.call("POST", "tasks/revise/conversation-turn", "peer", json=revision)
        self.assertEqual(denied.status_code, 409, denied.text)

    async def test_assigned_then_shared_delivery_and_independent_review(self):
        async with self.sessions.begin() as session:
            session.add(models.Role(id="lead", name="Lead", permissions=["task.dispatch"]))
            (await session.get(models.User, "owner")).role_id = "lead"
            self.clients["reviewer"] = models.Client(id="reviewer", user_ref="reviewer", auth_state="active")
            session.add(models.User(id="reviewer", username="reviewer", org_id="company", is_active=True))
            session.add(self.clients["reviewer"])
            session.add_all([requirement("assigned"), requirement("pooled", priority="critical")])
        await self.post("team/inbox/assigned/assign", "owner", json={"userId": "peer"})
        for tid in ("assigned", "pooled"):
            if tid == "pooled":
                self.assertEqual((await self.pickup("peer", include_pool=False))["state"], "empty")
            result = await self.pickup("peer", include_pool=tid == "pooled")
            self.assertEqual((result["state"], result["taskId"]), ("claimed", tid))
            self.assertEqual((await self.pickup("peer"))["state"], "busy")
            path = "tasks/" + tid
            task = (await self.call("GET", path, "peer")).json()
            self.assertTrue(task["claimedByMe"])
            scope = {"conversationId": "chat-" + tid, "turnId": "turn-" + tid}
            turn = {**scope, "executor": "native", "submissionMode": "auto", "requirementBot": {
                "projectId": "p", "artifactOnly": False, "requirementVersion": task["requirementVersion"],
                "updatedAt": task["updatedAt"]}}
            await self.post(path + "/conversation-turn", "peer", json={
                **turn, "action": "prepare", "executionChoice": "native", "agentId": "local:pi"})
            await self.post(path + "/conversation-turn", "peer", json={**turn, "action": "start"})
            reviewer = "reviewer" if tid == "assigned" else "owner"
            if reviewer == "reviewer":
                saved = await self.call("PUT", path + "/review-recipient", "owner", json={"userId": reviewer})
                self.assertEqual(saved.status_code, 200, saved.text)
            await self.post(path + "/conversation-delivery", "peer",
                            data={**scope, "paths": "report.md", "categories": "primary", "outcome": "completed"},
                            files={"files": ("report.md", b"Result: 55", "text/markdown")})
            await self.post(path + "/conversation-turn", "peer",
                            json={**scope, "executor": "native", "action": "complete"})
            review = (await self.call("GET", path, reviewer)).json()
            self.assertEqual((review["requirementStage"], review["canReview"]), ("reviewing", True))
            listing = (await self.call("GET", "tasks", reviewer)).json()
            item, = [row for row in listing if row["id"] == tid]
            self.assertEqual(item["projectId"], "p")
            packet = (await self.call("GET", path + "/acceptance-context", reviewer)).json()
            self.assertEqual(item["reviewRequestId"], packet["approvalId"])
            self.assertEqual(item["reviewArtifactId"], packet["artifactVersionId"])
            self.assertTrue(packet["canDecide"] and packet["readiness"]["canApprove"])
            evidence = await self.http.get(packet["attachments"][0]["url"])
            self.assertEqual(evidence.content, b"Result: 55")
            body = {k: packet[k] for k in ("approvalId", "artifactVersionId", "requirementVersion",
                                           "requirementTimelineRevision")}
            body["report"] = {"verdict": "approve", "summary": "Checked the fixed report", "checks": [
                {"criterion": packet["criteria"][0]["id"], "result": "pass", "evidence": evidence.text}]}
            denied = await self.call("POST", path + "/auto-review", "peer", json=body)
            self.assertEqual(denied.status_code, 403)
            stale = await self.call("POST", path + "/auto-review", reviewer, json={**body, "artifactVersionId": "old"})
            self.assertEqual(stale.status_code, 409)
            self.assertTrue((await self.post(path + "/auto-review", reviewer, json=body))["closed"])
            self.assertTrue((await self.post(path + "/auto-review", reviewer, json=body))["already"])
            async with self.sessions() as session:
                self.assertEqual((await session.get(models.Task, tid)).status, "done")
                users = await session.scalars(select(am.ApprovalDecision.user_id).where(
                    am.ApprovalDecision.request_id == packet["approvalId"]))
                self.assertEqual(users.all(), [reviewer])

    async def test_editor_assignment_moves_idle_execution_to_the_named_member(self):
        created = await self.post("tasks", "owner", json={
            "title": "Assigned in editor", "projectId": "p", "triageStage": "ready",
            "assigneeUserId": "peer", "acceptanceCriteria": ["Reports 55"]})
        tid = created["id"]
        self.assertEqual((await self.pickup("owner"))["state"], "empty")
        result = await self.pickup("peer", include_pool=False)
        self.assertEqual((result["state"], result.get("taskId")), ("claimed", tid))
        task = (await self.call("GET", "tasks/" + tid, "peer")).json()
        self.assertTrue(task["claimedByMe"] and task["canViewExecution"])
        self.assertEqual(task["ownerClientId"], "peer")
        self.assertEqual(task["requirementStage"], "ready")
        self.assertEqual((await self.pickup("peer"))["state"], "busy")
        async with self.sessions() as session:
            saved = await session.get(models.Task, tid)
            self.assertEqual((saved.created_by, saved.assignee_user_id, saved.owner_user_id), ("owner", "peer", "peer"))
            self.assertEqual(saved.acceptance_criteria, ["Reports 55"])

    async def test_priority_applies_only_within_ready_project_work(self):
        async with self.sessions.begin() as session:
            session.add(models.Project(id="q", name="Other project", org_id="company"))
            session.add_all([
                requirement("other-project", project="q", priority="critical"),
                requirement("blocked", priority="critical", deps=["low"]),
                requirement("other-user", priority="critical", assignee_user_id="owner"),
                requirement("low", priority="low"),
                requirement("high", priority="high"),
            ])
        options = {"projectId": "p", "includePool": True}
        denied = await self.call("POST", PICKUP, "outsider", json=options)
        self.assertEqual(denied.status_code, 404)
        for extra in ({"includePool": "true"}, {"userId": "owner"}, {"taskId": "other-user"}):
            invalid = await self.call("POST", PICKUP, "peer", json={**options, **extra})
            self.assertEqual(invalid.status_code, 422)
        self.assertEqual((await self.pickup("peer"))["taskId"], "high")
        self.assertEqual((await self.pickup("peer"))["state"], "busy")
        async with self.sessions() as session:
            events = await session.scalars(select(models.TaskEvent.task_id).where(models.TaskEvent.kind == "claim"))
            self.assertEqual(events.all(), ["high"])

    async def test_assignment_is_reserved_even_before_a_device_is_bound(self):
        async with self.sessions.begin() as session:
            session.add(requirement("reserved", assignee_user_id="peer"))
        inbox = (await self.call("GET", "team/inbox", "owner")).json()
        self.assertNotIn("reserved", [task["id"] for task in inbox["items"]])
        denied = await self.call("POST", "team/inbox/reserved/claim", "owner", json={})
        self.assertEqual(denied.status_code, 409)
        self.assertEqual((await self.pickup("owner"))["state"], "empty")
        self.assertEqual((await self.pickup("peer", include_pool=False))["taskId"], "reserved")

    async def test_pickup_skips_incompatible_execution_contexts_before_claim(self):
        contexts = [
            {"runner": {"mode": "remote"}}, {"location": {"mode": "remote"}},
            {"strategy": "workflow"}, {"plugin": {"bindingId": "bound"}},
            {"repo": {"id": "private"}}, {"assigneeType": "squad"}, {"agent": {"id": "local:codex"}},
        ]
        async with self.sessions.begin() as session:
            for i, context in enumerate(contexts):
                session.add(requirement(f"pinned-{i}", priority="critical", work_routing={"executionContext": context}))
            session.add(requirement("compatible", priority="low", work_routing={
                "executionContext": {"agent": {"id": "local:pi"}, "runner": {"mode": "local"}}}))
        options = {"projectId": "p", "includePool": True, "agentId": "pi", "accessMode": "full"}
        for extra in ({"accessMode": "unknown"}, {"agentId": "freehand"}, {"agentId": ["pi"]}):
            invalid = await self.call("POST", PICKUP, "peer", json={**options, **extra})
            self.assertEqual(invalid.status_code, 422)
        self.assertEqual((await self.pickup("peer"))["state"], "blocked")
        self.assertEqual((await self.post(PICKUP, "peer", json=options))["taskId"], "compatible")
        async with self.sessions() as session:
            events = await session.scalars(select(models.TaskEvent.task_id).where(models.TaskEvent.kind == "claim"))
            self.assertEqual(events.all(), ["compatible"])

    async def _race(self, first, second):
        # File-backed SQLite gives each HTTP request an independent transaction.
        database = Path(self.temp.name) / "pickup.db"
        with closing(sqlite3.connect(database)) as target:
            self._schema_anchor.backup(target)
        await self.engine.dispose()
        self.engine = create_async_engine("sqlite+aiosqlite:///" + database.as_posix())
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        results = await asyncio.gather(self.pickup(first), self.pickup(second))
        winner, = [uid for uid, result in zip((first, second), results) if result["state"] == "claimed"]
        async with self.sessions() as session:
            events = await session.scalars(select(models.TaskEvent).where(models.TaskEvent.kind == "claim"))
            claim = events.one()
            self.assertEqual(claim.detail["clientId"], winner)
            task = await session.get(models.Task, claim.task_id)
            self.assertEqual((task.owner_client_id, task.assignee_user_id), (winner, self.clients[winner].user_ref))
        return sorted(result["state"] for result in results)

    async def test_two_members_competing_for_one_requirement(self):
        async with self.sessions.begin() as session:
            session.add(requirement("only"))
        self.assertEqual(await self._race("owner", "peer"), ["claimed", "empty"])

    async def test_same_member_on_two_devices_keeps_one_slot(self):
        async with self.sessions.begin() as session:
            self.clients["second"] = models.Client(id="second", user_ref="peer", auth_state="active")
            session.add_all([self.clients["second"], requirement("one"), requirement("two")])
        self.assertEqual(await self._race("peer", "second"), ["busy", "claimed"])
