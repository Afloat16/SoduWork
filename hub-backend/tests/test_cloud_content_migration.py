"""Legacy cloud bodies migrate even when their execution engines are disabled."""
import asyncio
import hashlib
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from tests import test_account_conversations as fixtures
from app.db import Base
from app.models import Task, TaskEvent, Attachment
from app.automation_models import RunnerNode
from app.conversation_handoff_models import ConversationHandoff, ConversationMessageReceipt
from app.services import conversation_content, conversation_content_migration as migration, runner_hub, storage
from app.services.runner_content_store import Store


class CloudContentMigrationTests(unittest.IsolatedAsyncioTestCase):
    asyncTearDown = fixtures.AccountConversationTests.asyncTearDown

    async def asyncSetUp(self):
        await fixtures.AccountConversationTests.asyncSetUp(self)
        async with self.engine.begin() as connection:
            await connection.run_sync(lambda sync: Base.metadata.create_all(sync, tables=[
                TaskEvent.__table__, Attachment.__table__, RunnerNode.__table__,
                ConversationHandoff.__table__, ConversationMessageReceipt.__table__]))
        async with self.sessions() as session:
            session.add(RunnerNode(id="cloud", owner_user_id=self.client.user_ref, management_state="disabled", auth_state="active"))
            session.add(Task(id="task", title="directory", origin="cloud-conversation", note="legacy task copy",
                             owner_client_id=self.client.id, owner_user_id=self.client.user_ref))
            session.add(ConversationHandoff(id="handoff", owner_client_id=self.client.id, owner_user_id=self.client.user_ref,
                transfer_id="transfer", task_id="task", sha256="", request_hash="hash", storage_key="", backend="",
                options={"assigneeId": "runner:cloud:codex", "instruction": "original instruction"}, source={"goal": "original goal"}, phase="committed"))
            session.add(TaskEvent(id="brief", task_id="task", kind="dispatched", detail={"carried": {"brief": "legacy brief"}}))
            session.add(ConversationMessageReceipt(id="message", task_id="task", owner_client_id=self.client.id,
                message_id="message", content_hash="hash", payload={"schema": 1, "ownerUserId": self.client.user_ref,
                    "runnerId": "cloud", "ref": "execution", "text": "pending next turn"}))
            await session.commit()
        self.root = tempfile.TemporaryDirectory(prefix="cloud-content-migration-")
        self.addCleanup(self.root.cleanup)
        self.store = Store(self.root.name)
        async def call(op, payload, **options):
            return await asyncio.to_thread(self.store.handle, {"op": op, **payload})
        self.runner = SimpleNamespace(id="cloud", owner_user_id=self.client.user_ref, client_id="",
            caps=["conversationContent1"], alive=lambda: True, call=call)
        mocked = patch.object(runner_hub, "get", return_value=self.runner)
        mocked.start();self.addCleanup(mocked.stop)

    async def test_storage_does_not_require_an_agent_login_or_accepting_dispatch(self):
        async with self.sessions() as session:
            handoff = await session.get(ConversationHandoff, "handoff")
            self.assertTrue((await migration.handoff(session, self.client, handoff))["ok"])
            body = await conversation_content.load_options(self.client.user_ref, "handoff:handoff", handoff.options)
            self.assertEqual(body["instruction"], "original instruction")
            self.assertEqual(body["legacyTaskNote"], "legacy task copy")
            self.assertEqual(body["legacySourceGoal"], "original goal")
            self.assertEqual(body["legacyDispatchBriefs"], [{"id": "brief", "brief": "legacy brief"}])
            self.assertEqual((await session.get(Task, "task")).note, "")
            self.assertEqual((await session.get(TaskEvent, "brief")).detail["carried"]["brief"], "")
            self.assertNotIn("original", str(handoff.options))
            pending = await session.get(ConversationMessageReceipt, "message")
            self.assertTrue((await migration.pending_message(session, self.client, pending))["ok"])
            self.assertNotIn("pending next turn", str(pending.payload))
            self.assertEqual((await conversation_content.get_json(pending.payload["contentRef"], self.client.user_ref,
                "message:message"))["text"], "pending next turn")

    async def test_transferred_archive_remains_readable_by_another_attachment(self):
        key, archive = "handoffs/retained/archive.zip", b"ordinary shared archive bytes"
        with patch.object(storage, "_LOCAL_DIR", str(Path(self.root.name) / "uploads")):
            async with self.sessions() as session:
                handoff = await session.get(ConversationHandoff, "handoff")
                handoff.storage_key = key
                handoff.backend = storage.put(key, archive, "application/zip")
                handoff.sha256 = hashlib.sha256(archive).hexdigest()
                remaining = Attachment(task_id="", filename="snapshot.zip", storage_key=key,
                                       backend=handoff.backend, size=len(archive))
                session.add(remaining)
                await session.commit()
                self.assertTrue((await migration.handoff(session, self.client, handoff))["ok"])
                self.assertEqual(handoff.storage_key, "")
                self.assertEqual(storage.get(remaining.storage_key, remaining.backend), archive)

    async def test_cloud_pages_restore_private_display_fields_from_runner_only(self):
        from app.services import endpoint_events
        execution = SimpleNamespace(id="stream", task_id="task", runner_id="cloud")
        item = {"seq": 1, "kind": "custom-private-kind", "tool": "private-tool",
                "text": "private-user-body", "at": None,
                "detail": {"round": 1, "full": "private-full", "callId": "private-id",
                           "arguments": {"file": "private-path"}}}
        async with self.sessions() as session:
            # Legacy tasks can lack a frozen owner, while the handoff and its
            # active original device prove exactly one authorized account.
            from sqlalchemy import update
            await session.execute(update(Task).where(Task.id == "task").values(owner_user_id=None))
            stored, = await endpoint_events.externalize(session, execution, [item])
            self.assertNotIn("private", str(stored))
            self.assertEqual(stored["detail"]["round"], 1)
            projected, = await endpoint_events.hydrate([SimpleNamespace(**stored)], session=session)
            self.assertEqual((projected.kind, projected.tool, projected.text, projected.detail),
                             (item["kind"], item["tool"], item["text"], item["detail"]))
            self.runner.caps = []
            with self.assertRaises(HTTPException) as denied:
                await endpoint_events.externalize(session, execution, [item])
            self.assertEqual(denied.exception.status_code, 409)
            ordinary = SimpleNamespace(origin="requirement", owner_user_id=self.client.user_ref)
            with patch.object(conversation_content, "metadata_only", return_value=False):
                self.assertEqual(await endpoint_events.externalize(session, execution, [item], task=ordinary), [item])

    async def test_title_only_candidate_keeps_both_titles_until_endpoint_seals(self):
        from app.services import conversation_content_inventory as inventory
        from unittest.mock import AsyncMock
        async with self.sessions() as session:
            row = await session.get(ConversationHandoff, "handoff")
            task = await session.get(Task, "task")
            row.options = {"assigneeId": "runner:cloud:codex"}
            row.source = {"title": "private first question"}
            task.title, task.note = "private renamed title", ""
            await session.delete(await session.get(TaskEvent, "brief"))
            await session.commit()
            _, candidates = inventory.query("handoff", self.client.user_ref)
            self.assertEqual(list(await session.scalars(candidates)), [row.id])
            with patch.object(self.runner, "call", AsyncMock(return_value={"ok": False})):
                with self.assertRaises(HTTPException):
                    await migration.handoff(session, self.client, row)
            self.assertEqual((row.source["title"], task.title), ("private first question", "private renamed title"))
            await migration.handoff(session, self.client, row)
            self.assertEqual((row.source["title"], task.title), (conversation_content.CLOUD_TITLE,) * 2)
            self.assertNotIn("private", str(row.options))
            self.assertEqual(list(await session.scalars(candidates)), [])
            body = await conversation_content.load_options(row.owner_user_id, "handoff:handoff", row.options, session=session)
            self.assertEqual((body["sourceTitle"], body["legacyTaskTitle"]), ("private first question", "private renamed title"))

    async def test_repeating_an_explicit_migration_keeps_new_private_fields_on_endpoint(self):
        async with self.sessions() as session:
            row = await session.get(ConversationHandoff, "handoff")
            row.options = await conversation_content.save_options("cloud", self.client.user_ref, "handoff:handoff",
                {**row.options, "inputs": [{"name": "private-input.txt"}], "sourceTitle": "private-title"}, session=session)
            await session.commit()
            await migration.handoff(session, self.client, row)
            self.assertNotIn("private", str(row.options))
            restored = await conversation_content.load_options(row.owner_user_id, "handoff:handoff", row.options, session=session)
            self.assertEqual(restored["sourceTitle"], "private-title")
            self.assertEqual(restored["inputs"][0]["name"], "private-input.txt")

    def test_statistics_and_receipts_exclude_free_text(self):
        snap = conversation_content.cloud_snapshot({"usage": {"input": 10, "costUsd": "0.0137", "private counter": 5,
            "reply": "private reply"}, "tokens": {"input": 9, "path": "private tokens"},
            "error": "private tool failure", "failurePath": "/private/history", "workDir": "/private/work"})
        self.assertEqual(snap["usage"], {"input": 10, "costUsd": "0.0137"})
        self.assertEqual(snap["tokens"], {"input": 9})
        receipt = conversation_content.admission_receipt({"ok": False, "note": "private response",
            "error": "private tool error", "round": 2, "data": {"text": "private ask"}})
        self.assertEqual(receipt["round"], 2)
        busy = conversation_content.admission_receipt({"ok": False, "code": "EXECUTION_SWITCH_BUSY",
            "error": "private active command"})
        self.assertEqual(busy["code"], "EXECUTION_SWITCH_BUSY")
        unknown = conversation_content.admission_receipt({"ok": False, "code": "private diagnostic", "error": "private"})
        self.assertNotIn("code", unknown)
        self.assertNotIn("private", str([snap, receipt, busy, unknown]))

    async def test_changed_endpoint_owner_never_receives_legacy_content(self):
        async with self.sessions() as session:
            node = await session.get(RunnerNode, "cloud")
            node.owner_user_id = "different-account"
            await session.commit()
            with self.assertRaises(HTTPException) as rejected:
                await migration.handoff(session, self.client, await session.get(ConversationHandoff, "handoff"))
            self.assertEqual(rejected.exception.status_code, 403)
            self.assertEqual((await session.get(Task, "task")).note, "legacy task copy")
