"""Account reconciliation and continuation fences using isolated SQLite only."""
import json
import os
import unittest
from unittest.mock import AsyncMock, patch

os.environ.setdefault("AUTH_SECRET", "isolated-cloud-sync-not-a-real-secret")

import httpx
from fastapi import FastAPI, HTTPException, Request
from sqlalchemy import delete, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import models, automation_models as am
from app.account_conversation_models import ConversationProject
from app.db import Base, get_session
from app.conversation_handoff_models import ConversationHandoff, ConversationMessageReceipt
from app.services import ai_exec, cloud_execution_sync as sync


class CloudExecutionSyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        tables = {model.__table__ for model in (
            models.User, models.Client, models.Task, models.TaskEvent, models.Attachment,
            ConversationHandoff, ConversationMessageReceipt, ConversationProject, am.ExecutionSession,
            am.ExecutionEvent, am.ApprovalRequest)}
        pending = list(tables)
        while pending:
            for foreign_key in pending.pop().foreign_keys:
                target = foreign_key.column.table
                if target not in tables:
                    tables.add(target)
                    pending.append(target)
        async with self.engine.begin() as connection:
            await connection.run_sync(lambda conn: Base.metadata.create_all(conn, tables=list(tables)))
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.sessions() as session:
            session.add_all([models.User(id="alice", username="alice", is_active=True),
                models.User(id="bob", username="bob", is_active=True),
                models.Client(id="original", user_ref="alice", auth_state="active"),
                models.Client(id="new", user_ref="alice", auth_state="active"),
                models.Client(id="other", user_ref="bob", auth_state="active")])
            await session.commit()

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def seed(self, number=1, *, owner="alice", legacy=False):
        key, tid, ref = f"{number:036d}", f"task-{number}", f"ref-{number}"
        async with self.sessions() as session:
            session.add_all([
                models.Task(id=tid, title="Cloud work", owner_client_id="original",
                    owner_user_id=None if legacy else owner, origin="cloud-conversation"),
                ConversationHandoff(id=key, owner_client_id="original", owner_user_id=owner,
                    transfer_id=key, task_id=tid, phase="committed", options={"agentId": "pi", "assigneeId": "runner:cloud:pi",
                        "targetSnapshot": {"runnerId": "cloud"}},
                    source={"entryKind": "cloud", "sessionId": "source-" + key, "adapterId": "pi"},
                    receipt={"ref": ref, "runnerId": "cloud"}),
                models.TaskEvent(task_id=tid, kind=ai_exec.EV_DISPATCHED, detail={"ref": ref, "runnerId": "cloud"}),
                am.ExecutionSession(id="execution-" + key, task_id=tid, ref=ref, runner_id="cloud", state="done", seq=3),
                am.ExecutionEvent(session_id="execution-" + key, seq=1, kind="say", text="First"),
                am.ExecutionEvent(session_id="execution-" + key, seq=2, kind="say", text="Second"),
                am.ExecutionEvent(session_id="execution-" + key, seq=3, kind="say", text="Third"),
            ])
            await session.commit()
            if legacy:
                # The current insertion hook freezes ownership automatically;
                # bypass it only here to reproduce a pre-migration database row.
                await session.execute(update(models.Task).where(models.Task.id == tid).values(owner_user_id=None))
                await session.commit()
        return key, tid

    def history_http(self):
        from app.api import cloud_conversations, cloud_execution_sync, conversation_projects
        from app.deps import current_client, current_ai_client

        app = FastAPI()
        for router in (cloud_conversations.router, cloud_execution_sync.router, conversation_projects.router):
            app.include_router(router)

        async def database():
            async with self.sessions() as session:
                yield session

        async def device(request: Request):
            async with self.sessions() as session:
                return await session.get(models.Client, request.headers.get("device", "new"))

        app.dependency_overrides[get_session] = database
        app.dependency_overrides[current_client] = app.dependency_overrides[current_ai_client] = device
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://isolated/api/v1/")

    async def test_history_hide_reconciles_across_installs_without_destroying_evidence(self):
        key, tid = await self.seed()
        other, visible = await self.seed(2)
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            task.artifact_url = "https://example.invalid/retained"
            members = json.dumps([{"client": "", "session": "cloud-task:" + value} for value in (tid, visible)])
            session.add_all([models.Attachment(id="output", task_id=tid, role="output", filename="result.txt"),
                ConversationProject(id="project-1", name="Project", owner_user_id="alice", members=members)])
            await session.commit()
            await session.refresh(task)
            before = task.updated_at
        path = f"cloud-conversations/{tid}/hide"
        async with self.history_http() as http:
            chats = (await http.get("cloud-conversations")).json()
            self.assertTrue(chats["supportsHistoryHide"])
            self.assertEqual({chat["taskId"] for chat in chats["chats"]}, {tid, visible})
            self.assertEqual((await http.post(path, json={})).status_code, 422)
            self.assertEqual((await http.post(path, json={"ref": "old"})).status_code, 409)
            denied = await http.post(path, json={"ref": "ref-1", "ownerUserId": "alice"},
                                     headers={"device": "other"})
            self.assertEqual(denied.status_code, 404)
            for device in ("original", "new"):
                reply = await http.post(path, json={"ref": "ref-1"}, headers={"device": device})
                self.assertEqual(reply.json(), {"ok": True, "taskId": tid, "hidden": True})
        # A fresh client knows no local deletion markers. Filtering must precede pagination.
        async with self.history_http() as http:
            chats = (await http.get("cloud-conversations?limit=1")).json()
            self.assertEqual([chat["taskId"] for chat in chats["chats"]], [visible])
            self.assertFalse(chats["hasMore"])
            groups = (await http.get("conversation-projects")).json()
            self.assertEqual(groups["items"][0]["chatIds"], ["cloud-task:" + visible])
            page = (await http.get("cloud-execution-sync?limit=1")).json()
            self.assertEqual([item["id"] for item in page["items"]], [other])
            self.assertFalse(page["hasMore"])
            page = (await http.get("cloud-execution-sync?includeHidden=true&limit=1")).json()
            self.assertTrue(page["supportsHistoryHide"] and page["items"][0]["hidden"])
            self.assertEqual(page["next"], key)
            self.assertEqual(page["items"][0]["receipt"]["taskId"], tid)
            foreign = await http.get("cloud-execution-sync?includeHidden=true", headers={"device": "other"})
            self.assertEqual(foreign.json()["items"], [])
            detail = (await http.get("cloud-execution-sync/" + key)).json()
            self.assertTrue(detail["supportsHistoryHide"] and detail["conversation"]["hidden"])
            self.assertEqual(detail["conversation"]["artifactUrl"], "https://example.invalid/retained")
            self.assertEqual(detail["attachments"][0]["id"], "output")
            self.assertEqual([item["seq"] for item in detail["page"]["items"]], [1, 2, 3])
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Task, tid)).updated_at, before)
            self.assertEqual((await session.get(ConversationProject, ("alice", "project-1"))).members, members)

    async def test_history_hide_accepts_old_receipt_without_dispatch_and_keeps_reads_available(self):
        key, tid = await self.seed()
        async with self.sessions() as session:
            await session.execute(delete(models.TaskEvent).where(models.TaskEvent.task_id == tid))
            row = await session.get(ConversationHandoff, key)
            row.source = {"sessionId": "old"}
            row.receipt = {"issueId": "ref-1"}
            await session.commit()
        async with self.history_http() as http:
            chat = (await http.get("cloud-conversations")).json()["chats"][0]
            self.assertEqual((chat["handoffId"], chat["ref"]), (key, "ref-1"))
            probe = await http.get(f"cloud-execution-sync/{chat['handoffId']}?since=2147483647&limit=1")
            data = probe.json()
            self.assertTrue(data["supportsHistoryHide"])
            self.assertEqual(data["page"]["status"], "done")
            self.assertEqual(data["page"]["items"], [])
            ref = data["conversation"]["execution"]["ref"]
            reply = await http.post(f"cloud-conversations/{tid}/hide", json={"ref": ref})
            self.assertEqual(reply.status_code, 200, reply.text)

    async def test_history_hide_rejects_pending_or_unrelated_records(self):
        for index, case in enumerate(("running", "queued", "sending", "uncertain", "approval", "workflow",
                                     "acceptance", "owner", "ordinary", "github_issue", "conversation-handoff",
                                     "new-ref", "new-runner", "new-dispatch", "missing", "committing"), 1):
            key, tid = await self.seed(index)
            async with self.sessions() as session:
                handoff = await session.get(ConversationHandoff, key)
                execution = await session.get(am.ExecutionSession, "execution-" + key)
                task = await session.get(models.Task, tid)
                if case == "running":
                    execution.state = "running"
                elif case in ("queued", "sending", "uncertain"):
                    session.add(ConversationMessageReceipt(id=case, task_id=tid, owner_client_id="original",
                        message_id=case, content_hash="hash", phase=case))
                elif case == "approval":
                    session.add(am.ApprovalRequest(task_id=tid, artifact_version_id="artifact", action="review"))
                elif case == "workflow":
                    execution.workflow_run_id = "workflow"
                elif case == "acceptance":
                    handoff.options = {**handoff.options, "acceptance": {"taskId": "source"}}
                elif case == "owner":
                    task.owner_user_id = "bob"
                elif case == "new-ref":
                    session.add(am.ExecutionSession(id="z-later", task_id=tid, ref="later", runner_id="cloud", state="done"))
                elif case == "new-runner":
                    execution.runner_id = "different"
                elif case == "new-dispatch":
                    session.add(models.TaskEvent(task_id=tid, kind=ai_exec.EV_DISPATCH_STARTED))
                elif case == "missing":
                    await session.delete(execution)
                elif case == "committing":
                    handoff.phase = "committing"
                else:
                    task.origin = case
                await session.commit()
                caller = await session.get(models.Client, "new")
                with self.subTest(case=case):
                    with self.assertRaises(HTTPException) as denied:
                        await sync.hide_history(session, caller, tid, f"ref-{index}")
                    self.assertIn(denied.exception.status_code, (404, 409))
                    self.assertFalse(handoff.history_hidden)

    async def test_stale_send_cannot_reopen_a_hidden_chat(self):
        from app.api import tasks
        from app.services import cloud_turn_selection, conversation_message_receipts
        _, tid = await self.seed()
        async with self.sessions() as stale:
            original = await stale.get(models.Client, "original")

            async def hide_before_admission(*args):
                async with self.sessions() as fresh:
                    await sync.hide_history(fresh, await fresh.get(models.Client, "new"), tid, "ref-1")
                return {}

            with patch.object(ai_exec, "load", AsyncMock(return_value={})), \
                    patch.object(cloud_turn_selection, "prepare", side_effect=hide_before_admission), \
                    patch.object(conversation_message_receipts, "send", new_callable=AsyncMock) as send:
                with self.assertRaises(HTTPException) as denied:
                    await tasks.ai_say_task(tid, {"text": "Continue", "messageId": "next"}, original, stale)
                self.assertEqual(denied.exception.status_code, 409)
                send.assert_not_awaited()

    async def test_new_device_discovers_all_pages_and_late_lower_ids_on_next_scan(self):
        for number in range(2, 108):
            await self.seed(number)
        async with self.sessions() as session:
            caller = await session.get(models.Client, "new")
            seen, after = [], ""
            while True:
                page = await sync.directory(session, caller, after=after, limit=25)
                self.assertTrue(all(row["titleFromContent"] and row["title"] == "云端会话"
                                    for row in page["items"]))
                self.assertNotIn("Cloud work", str(page["items"]))
                seen.extend(row["id"] for row in page["items"])
                if not page["hasMore"]:
                    break
                after = page["next"]
            self.assertEqual(len(set(seen)), 106)
        first, _ = await self.seed(1)
        async with self.sessions() as session:
            caller = await session.get(models.Client, "new")
            self.assertEqual((await sync.directory(session, caller, limit=1))["items"][0]["id"], first)
            other = await session.get(models.Client, "other")
            self.assertEqual((await sync.directory(session, other))["items"], [])
            with self.assertRaises(HTTPException):
                await sync.detail(session, other, first)

    async def test_detail_replays_contiguous_pages_and_existing_approvals_without_credentials(self):
        key, tid = await self.seed()
        async with self.sessions() as session:
            session.add_all([am.ApprovalRequest(id="approval", task_id=tid, artifact_version_id="artifact", action="review"),
                ConversationMessageReceipt(id="send", task_id=tid, owner_client_id="original", message_id="message",
                    content_hash="hash", phase="queued", payload={"text": "private prompt", "secret": "private credential"},
                    receipt={"queued": True, "delivery": "queued", "prompt": "private prompt"})])
            await session.commit()
            caller = await session.get(models.Client, "new")
            first = await sync.detail(session, caller, key, limit=2)
            self.assertEqual(first["page"]["last"], 2)
            self.assertEqual(first["page"]["persistedThrough"], 3)
            self.assertTrue(first["page"]["hasMore"])
            self.assertEqual(first["approvals"][0]["id"], "approval")
            self.assertNotIn("private", str(first))
            self.assertEqual(first["messages"][0]["messageId"], "message")
            second = await sync.detail(session, caller, key, ref="ref-1", since=2, limit=2)
            self.assertEqual([row["seq"] for row in second["page"]["items"]], [3])
            self.assertFalse(second["page"]["hasMore"])
            with self.assertRaises(HTTPException):
                await sync.detail(session, caller, key, ref="stale")

    async def test_continuation_uses_frozen_account_and_original_execution(self):
        key, tid = await self.seed()
        async with self.sessions() as session:
            caller = await session.get(models.Client, "new")
            original = await session.get(models.Client, "original")
            original.user_ref = "bob"
            await session.commit()
            self.assertEqual((await sync.require_account_cloud_task(session, caller, tid)).id, tid)
            with self.assertRaises(HTTPException):
                await sync.require_account_cloud_task(session, original, tid)
            execution = await session.get(am.ExecutionSession, "execution-" + key)
            execution.runner_id = "different"
            await session.commit()
            with self.assertRaises(HTTPException):
                await sync.require_account_cloud_task(session, caller, tid)

    async def test_legacy_account_requires_original_device_proof_and_never_grants_normal_task_writes(self):
        _, tid = await self.seed(legacy=True)
        async with self.sessions() as session:
            caller = await session.get(models.Client, "new")
            self.assertEqual((await sync.require_account_cloud_task(session, caller, tid)).id, tid)
            original = await session.get(models.Client, "original")
            original.user_ref = "bob"
            await session.commit()
            with self.assertRaises(HTTPException):
                await sync.require_account_cloud_task(session, caller, tid)
            session.add(models.Task(id="ordinary", title="Ordinary", owner_client_id="original", owner_user_id="alice"))
            await session.commit()
            self.assertIsNone(await sync.require_account_cloud_task(session, caller, "ordinary", optional=True))

    async def test_existing_say_and_stop_routes_keep_the_real_new_device_caller(self):
        from app.api import tasks
        from app.services import conversation_handoffs, conversation_message_receipts, task_execution_model
        key, tid = await self.seed()
        async with self.sessions() as session:
            # Old direct conversations may lack the modern source marker.
            (await session.get(ConversationHandoff, key)).source = {"sessionId": "old-source"}
            await session.commit()
            caller = await session.get(models.Client, "new")
            with patch.object(ai_exec, "load", AsyncMock(return_value={})), \
                 patch.object(conversation_handoffs, "destination", AsyncMock(return_value={"runnerId": "cloud", "agentId": "pi"})) as target, \
                 patch.object(task_execution_model, "prepare", AsyncMock(return_value=({}, {"model": ""}))), \
                 patch.object(conversation_message_receipts, "send", AsyncMock(return_value={"ok": True, "queued": True,
                     "messageId": "next", "delivery": "queued"})) as send, \
                 patch.object(ai_exec, "stop_sync", return_value={"ok": True}):
                result = await tasks.ai_say_task(tid, {"text": "Continue", "messageId": "next"}, caller, session)
                self.assertEqual(result["delivery"], "queued")
                self.assertIs(send.await_args.args[1], caller)
                self.assertIs(target.await_args.args[1], caller)
                self.assertTrue((await tasks.ai_stop_task(tid, caller, session))["ok"])
                session.add(models.Task(id="ordinary", title="Ordinary", owner_client_id="original"))
                await session.commit()
                with self.assertRaises(HTTPException):
                    await tasks.ai_stop_task("ordinary", caller, session)


if __name__ == "__main__":
    unittest.main()
