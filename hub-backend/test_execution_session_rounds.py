"""A resumed CLI ref must retire old errors and deliver each round's files.

Uses a migrated temporary database, actual artifact ingestion/local storage,
and a deterministic remote file provider. No business DB or model is contacted.
"""
import unittest
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from handoff_test_support import HandoffFixture
from app import db, models
from app.automation_models import ExecutionEvent, ExecutionSession
from app.services import (ai_exec, artifact_ingest, code_delivery,
                          execution_sessions, execution_settlement,
                          project_context, storage, tasks)
from sqlalchemy import event, insert, select
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine


class TaskSessionEventTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addAsyncCleanup(engine.dispose)
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        async with engine.begin() as conn:
            for table in (ExecutionSession.__table__, ExecutionEvent.__table__):
                await conn.run_sync(table.create)
            await conn.execute(insert(ExecutionSession), [
                dict(id=ref, ref=ref, task_id=task, started_at=start + timedelta(days=day))
                for day, (ref, task) in enumerate([
                    ("empty", "task"), ("older", "task"), ("busy", "task"), ("solo", "other")])
            ])
            # The older session has a late low sequence number and tied timestamps.
            await conn.execute(insert(ExecutionEvent), [
                dict(session_id=ref, seq=seq, at=start + timedelta(seconds=stamp), text=str(seq))
                for ref, stamps in [("busy", range(10, 30)), ("older", [1, 4, 2, 2]), ("solo", range(800))]
                for seq, stamp in enumerate(stamps, 1)
            ])
        self.session = AsyncSession(engine)
        self.addAsyncCleanup(self.session.close)
        self.loaded, self.queries = [], []
        event.listen(self.session.sync_session, "loaded_as_persistent",
                     lambda _, row: self.loaded.append(row.seq) if isinstance(row, ExecutionEvent) else None)
        event.listen(self.session.sync_session, "do_orm_execute", self.queries.append)

    async def test_small_task_materializes_only_the_requested_event_window(self):
        result = await execution_sessions.list_task(self.session, "other")
        self.assertEqual(len(self.queries), 2)
        self.assertEqual(len(self.loaded), 160)
        self.assertFalse(result["truncated"])
        self.assertEqual([e["seq"] for e in result["sessions"][0]["items"]], list(range(641, 801)))

    async def test_recent_events_are_bounded_per_session_before_loading_bodies(self):
        result = await execution_sessions.list_task(self.session, "task", limit=2, event_limit=2)
        self.assertEqual(len(self.queries), 2)
        self.assertEqual(len(self.loaded), 4)
        self.assertTrue(result["truncated"])
        self.assertEqual([(row["ref"], [e["seq"] for e in row["items"]]) for row in result["sessions"]],
                         [("busy", [19, 20]), ("older", [4, 2])])

    async def test_status_only_skips_the_event_query(self):
        result = await execution_sessions.list_task(self.session, "task", event_limit=0)
        self.assertEqual(len(self.queries), 1)
        self.assertEqual([row["items"] for row in result["sessions"]], [[], [], []])


class ExecutionSessionRoundsTests(HandoffFixture, unittest.IsolatedAsyncioTestCase):

    async def test_stopped_then_resumed_chat_updates_list_and_live_task_projection(self):
        await self.seed(state="stopped")
        with self.provider({"round": 2, "data": b"# Successful continuation"}):
            async with db.SessionLocal() as session:
                await execution_settlement.settle_terminal(session, self.tid, self.ref)
                stopped = (await tasks.ai_states(session, [self.tid]))[self.tid]
                self.assertEqual(stopped["state"], "stopped")
                await self.ingest(session, 2, "running", 1)
                task = await session.get(models.Task, self.tid)
                running = (await tasks.task_to_api_live(session, task))["ai"]
                self.assertEqual(running["state"], "running")
                self.assertNotIn("error", running)
                await self.ingest(session, 2, "done", 2)
                settled = await execution_settlement.settle_terminal(session, self.tid, self.ref)
                self.assertEqual(settled["task"]["ai"]["state"], "done")
                self.assertNotIn("error", settled["task"]["ai"])
                self.assertEqual((await tasks.ai_states(session, [self.tid]))[self.tid]["state"], "done")

    async def seed(self, *, round_no=1, state="failed", settlement=None):
        self.tid, self.ref = self.prefix + "-task", self.prefix + "-ref"
        self.runner = SimpleNamespace(id=self.prefix + "-runner", client_id=self.client_id,
                                      org_id="", host="Isolated test runner", version="1.0")
        async with db.SessionLocal() as session:
            task = models.Task(id=self.tid, title="Round recovery", owner_client_id=self.client_id,
                               status="doing")
            meta = {"round": round_no, "error": "" if state == "done" else "model unreachable"}
            if settlement:
                meta["terminalSettlement"] = settlement
            session.add_all([task, ExecutionSession(task_id=self.tid, ref=self.ref, state=state,
                            runner_id=self.runner.id, runner_client_id=self.client_id,
                            engine="pi", metadata_=meta), models.TaskEvent(task_id=self.tid,
                            kind="ai.dispatched", actor="test", detail={
                                "ref": self.ref, "provider": "fixture", "runnerId": self.runner.id})])
            await session.commit()

    async def ingest(self, session, round_no, state, seq, *, error=""):
        return await execution_sessions.ingest_runner_snapshots(session, self.runner, [{
            "ref": self.ref, "taskId": self.tid, "cli": "pi", "round": round_no,
            "status": state, "seq": seq, "error": error,
            "items": [{"seq": seq, "round": round_no,
                       "kind": "error" if error else "text", "text": error or "Round completed"}]}])

    def provider(self, state):
        stack = ExitStack()
        stack.enter_context(patch.object(storage, "_LOCAL_DIR", str(self.work / "round-artifacts")))
        fake = SimpleNamespace(fetch_attachment_for_sync=lambda *args: state["data"])
        stack.enter_context(patch.object(artifact_ingest, "_p", return_value=fake))
        stack.enter_context(patch.object(artifact_ingest, "_cfg_of", return_value={}))
        stack.enter_context(patch.object(artifact_ingest, "runner_info_sync", return_value={}))
        stack.enter_context(patch.object(ai_exec, "load", AsyncMock(return_value={})))
        stack.enter_context(patch.object(ai_exec, "status_sync", side_effect=lambda *args: {
            "ok": True, "done": True, "round": state["round"],
            "attachments": [{"id": "cloud-proof.md", "filename": "cloud-proof.md"}]}))
        stack.enter_context(patch.object(code_delivery, "check", AsyncMock(return_value={"applies": True})))
        stack.enter_context(patch.object(project_context, "record_completion", AsyncMock()))
        return stack

    async def test_user_plugin_badges_survive_sync_without_instructions_or_grants(self):
        await self.seed(state="done")
        async with db.SessionLocal() as session:
            execution = await session.scalar(select(ExecutionSession).where(ExecutionSession.task_id == self.tid))
            await execution_sessions.ingest_event_page(session, execution, [{
                "seq":1,"kind":"user","text":"summarize", "plugins":[{
                    "pluginId":"local:summary","name":"Summary","version":"1", "scopeLabel":"本人电脑",
                    "instructions":"private method", "authorization":"private grant", "path":"private/path"}]}])
            await session.commit()
            page = await execution_sessions.read_task(session,self.tid,self.ref)
            self.assertEqual(page['items'][0]['plugins'], [{
                "pluginId":"local:summary","name":"Summary","version":"1","scopeLabel":"本人电脑"}])

    async def test_local_turn_heartbeat_archives_only_at_runner_and_can_be_replayed(self):
        from app.services import runner_hub, endpoint_events
        from app.services.runner_content_store import Store
        await self.seed(state="running")
        store = Store(str(self.work / "endpoint"))
        async def call(op, body, timeout):
            return store.handle({"op": op, **body})
        self.runner.call, self.runner.alive, self.runner.caps = call, lambda: True, ["conversationContent1"]
        private = "private-customer /workspace/private"
        async with db.SessionLocal() as session:
            task = await session.get(models.Task, self.tid)
            await session.delete(await session.scalar(select(ExecutionSession).where(ExecutionSession.ref == self.ref)))
            # A late first heartbeat can arrive after the queue's state has
            # changed and before the dispatch HTTP caller saves its ACK.
            task.work_routing = {"conversationTurn": {"conversationId": "chat", "turnId": "first",
                "executionRef": self.ref, "state": "completed", "executor": "dispatch"}}
            await session.commit()
            snap = {"ref": self.ref, "taskId": self.tid, "status": "running", "seq": 1,
                    "workDir": private, "error": private, "usage": {"output": 7, "raw": private},
                    "items": [{"seq": 1, "kind": "tool", "tool": private, "text": private, "callId": private}]}
            with patch.object(runner_hub, "get", return_value=self.runner):
                self.runner.caps = []
                self.assertEqual(await execution_sessions.ingest_runner_snapshots(session, self.runner, [snap]), [])
                self.runner.caps = ["conversationContent1"]
                await execution_sessions.ingest_runner_snapshots(session, self.runner, [snap])
                await session.commit()
                execution = await session.scalar(select(ExecutionSession).where(ExecutionSession.ref == self.ref))
                event = await session.scalar(select(ExecutionEvent).where(ExecutionEvent.session_id == execution.id))
                self.assertTrue(execution.metadata_["desktopConversation"])
                self.assertNotIn(private, str((execution.work_dir, execution.metadata_, event.tool, event.detail, event.text)))
                self.assertEqual(execution.metadata_["usage"]["output"], 7)
                restored, = await endpoint_events.hydrate([event], session=session)
                self.assertEqual((restored.tool, restored.text, restored.detail["callId"]), (private,) * 3)

    async def test_local_continuation_keeps_idempotent_admission_without_raw_runner_reply(self):
        from app.conversation_handoff_models import ConversationMessageReceipt
        from app.services import conversation_message_receipts
        await self.seed(state="running")
        private = "private instruction and attachment path"
        async with db.SessionLocal() as session:
            client = await session.get(models.Client, self.client_id)
            args = (session, client, self.tid, self.ref, private)
            result = {"ok": True, "queued": True, "admissionKey": "comment:stable", "admissionStartSeq": 2,
                      "note": private, "text": private, "unrelated": {"path": private}}
            with patch.object(ai_exec, "say_sync", return_value=result) as say:
                first = await conversation_message_receipts.send(*args, "first", {})
                repeated = await conversation_message_receipts.send(*args, "first", {})
                self.assertTrue(repeated["duplicate"])
                self.assertEqual(first["admissionKey"], repeated["admissionKey"])
                self.assertEqual(say.call_count, 1)
            with patch.object(ai_exec, "say_sync", return_value={"ok": False, "error": private, "code": private}):
                rejected = await conversation_message_receipts.send(*args, "second", {})
                self.assertEqual(rejected["delivery"], "rejected")
            receipts = list(await session.scalars(select(ConversationMessageReceipt).where(
                ConversationMessageReceipt.task_id == self.tid)))
            self.assertEqual(len(receipts), 2)
            self.assertTrue(all(row.content_hash and not row.payload for row in receipts))
            self.assertNotIn(private, str([row.receipt for row in receipts]))

    async def test_failure_resume_success_then_same_filename_updated_without_duplicates(self):
        await self.seed()
        content = {"round": 2, "data": b"# Cloud proof\nROUND-TWO\n"}
        with self.provider(content):
            async with db.SessionLocal() as session:
                await self.ingest(session, 1, "failed", 1, error="model unreachable")
                await session.commit()
                failed = await execution_settlement.settle_terminal(session, self.tid, self.ref)
                self.assertEqual(failed["settlement"]["state"], "failed")
                self.assertEqual(failed["settlement"]["round"], 1)
                await self.ingest(session, 2, "running", 2)
                current = await execution_sessions.read_task(session, self.tid, self.ref)
                self.assertEqual(current["error"], "")
                self.assertEqual(current["finishedAt"], "")
                self.assertTrue(any(e["text"] == "model unreachable" for e in current["items"]))
                changed = await self.ingest(session, 2, "done", 3)
                self.assertEqual(changed[0]["settleTerminal"], "done")
                settled = await execution_settlement.settle_terminal(session, self.tid, self.ref)
                self.assertEqual(settled["settlement"]["files"], 1)
                self.assertTrue((await execution_settlement.settle_terminal(
                    session, self.tid, self.ref))["idempotent"])
                content.update(round=3, data=content["data"] + b"CLOUD-FOLLOWUP-OK\n")
                # Polling can miss the running phase entirely between turns.
                changed = await self.ingest(session, 3, "done", 4)
                self.assertEqual(changed[0]["settleTerminal"], "done")
                settled = await execution_settlement.settle_terminal(session, self.tid, self.ref)
                self.assertEqual(settled["settlement"]["round"], 3)
                self.assertEqual(settled["settlement"]["files"], 1)
                await execution_settlement.settle_terminal(session, self.tid, self.ref)
                attachments = (await session.execute(select(models.Attachment).where(
                    models.Attachment.task_id == self.tid).order_by(models.Attachment.created_at))).scalars().all()
                self.assertEqual(len(attachments), 2)
                self.assertEqual([a.evidence_meta["round"] for a in attachments], [2, 3])
                self.assertNotIn(b"CLOUD-FOLLOWUP-OK", storage.get(attachments[0].storage_key, attachments[0].backend))
                self.assertIn(b"CLOUD-FOLLOWUP-OK", storage.get(attachments[1].storage_key, attachments[1].backend))
                current = await execution_sessions.read_task(session, self.tid, self.ref)
                self.assertEqual(current["error"], "")
                self.assertEqual(len(current["items"]), 4)
                self.assertFalse((await self.ingest(session, 3, "done", 4))[0].get("settleTerminal"))

    async def test_existing_bad_historical_state_recovers_without_new_turn(self):
        await self.seed(round_no=3, state="done", settlement={"state": "failed", "error": "old failure"})
        with self.provider({"round": 3, "data": b"# Cloud proof\nRecovered before upgrade\n"}):
            async with db.SessionLocal() as session:
                current = await execution_sessions.read_task(session, self.tid, self.ref)
                self.assertEqual(current["error"], "")
                changed = await self.ingest(session, 3, "done", 4)
                self.assertEqual(changed[0]["settleTerminal"], "done")
                settled = await execution_settlement.settle_terminal(session, self.tid, self.ref)
                self.assertEqual(settled["settlement"]["files"], 1)
                self.assertEqual(settled["settlement"]["round"], 3)

    def test_legacy_failure_is_visible_but_explicit_clear_and_success_do_not_revive_it(self):
        row = ExecutionSession(ref="unit", task_id="unit", state="failed", metadata_={
            "terminalSettlement": {"state": "failed", "error": "legacy failure"}})
        self.assertEqual(execution_sessions.session_api(row)["error"], "legacy failure")
        row.metadata_ = {**row.metadata_, "error": ""}
        self.assertEqual(execution_sessions.session_api(row)["error"], "")
        row.metadata_ = {"terminalSettlement": {"state": "failed", "error": "legacy failure"}}
        row.state = "done"
        self.assertEqual(execution_sessions.session_api(row)["error"], "")
        row.state = "failed"
        row.metadata_ = {"round": 2, "error": "current failure", "terminalSettlement": {
            "state": "failed", "round": 1, "error": "previous failure"}}
        self.assertEqual(execution_sessions.session_api(row)["error"], "current failure")


if __name__ == "__main__":
    unittest.main()
