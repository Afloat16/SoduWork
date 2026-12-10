"""Authenticated direct-cloud entry, real isolated Runner and synthetic vendor CLI.

No business DB, daily Runner, desktop SDK or commercial model is used. Reuses
the existing subprocess transport fixture; only the vendor is synthetic.
"""
import asyncio
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
import test_conversation_handoffs as fixture
from app import db, models
from app.api import attachments, cloud_conversations, deliveries
from app.conversation_handoff_models import ConversationHandoff
from app.services import (ai_remote, cloud_conversations as svc, conversation_content, conversation_handoffs as handoffs,
                          device_auth, execution_settlement, library_storage, model_catalog, runner_hub, storage)
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession


class CloudConversationTests(unittest.IsolatedAsyncioTestCase):
    async def test_expired_caller_cannot_use_replacement_dispatch_claim(self):
        from app.services import cloud_recovery, task_dispatch

        request_id = "reclaimed-cloud-start"
        row_id = handoffs.identity(self.fixture.client.id, request_id)
        first_entered, replacement_entered = asyncio.Event(), asyncio.Event()
        release_first, release_replacement = asyncio.Event(), asyncio.Event()
        claims = []
        real_dispatch = task_dispatch.dispatch

        async def delay_dispatch(*args, handoff_claim):
            claims.append(handoff_claim)
            if len(claims) == 1:
                first_entered.set()
                await release_first.wait()
            else:
                replacement_entered.set()
                await release_replacement.wait()
            return await real_dispatch(*args, handoff_claim=handoff_claim)

        before = self.fixture.peer.calls.count("job.dispatch")
        requests = []
        with patch.object(task_dispatch, "dispatch", new=delay_dispatch):
            try:
                first = asyncio.create_task(self.create(request_id))
                requests.append(first)
                await asyncio.wait_for(first_entered.wait(), 20)
                async with db.SessionLocal() as session:
                    row = await session.get(ConversationHandoff, row_id)
                    self.assertEqual(row.receipt[handoffs._CLAIM_ID], claims[0])
                    row.commit_started_at = datetime.now(timezone.utc) - timedelta(minutes=3)
                    task_id = row.task_id
                    await session.commit()
                replacement = asyncio.create_task(cloud_recovery.recover_submissions())
                requests.append(replacement)
                await asyncio.wait_for(replacement_entered.wait(), 20)
                self.assertNotEqual(claims[0], claims[1])
                async with db.SessionLocal() as session:
                    client = await session.get(models.Client, self.fixture.client.id)
                    with self.assertRaises(HTTPException) as generic_dispatch:
                        await real_dispatch(task_id, {}, client, session)
                    self.assertEqual(generic_dispatch.exception.status_code, 409)
                release_first.set()
                obsolete = await asyncio.wait_for(first, 20)
                self.assertEqual(obsolete.json()["phase"], "committing", obsolete.text)
                self.assertEqual(self.fixture.peer.calls.count("job.dispatch"), before)
                async with db.SessionLocal() as session:
                    row = await session.get(ConversationHandoff, row_id)
                    self.assertEqual(row.receipt[handoffs._CLAIM_ID], claims[1])
                    self.assertEqual(row.error, "")
                release_replacement.set()
                self.assertEqual((await asyncio.wait_for(replacement, 40)).get("dispatched"), 1)
                duplicate = await self.create(request_id)
                self.assertEqual(duplicate.json()["phase"], "committed", duplicate.text)
                self.assertEqual(self.fixture.peer.calls.count("job.dispatch"), before + 1)
                await self.fixture.complete(duplicate.json()["ref"])
            finally:
                release_first.set()
                release_replacement.set()
                await asyncio.gather(*requests, return_exceptions=True)

    async def test_concurrent_submissions_keep_one_input_object(self):
        payload = b"same request bytes"
        files = (("one.txt", payload, "text/plain"),)
        staged = []
        both_uploaded = asyncio.Event()
        put = svc.Upload.put

        async def concurrent_put(upload, session, index, data):
            pointer = await put(upload, session, index, data)
            staged.append(pointer)
            if len(staged) == 2:
                both_uploaded.set()
            await asyncio.wait_for(both_uploaded.wait(), 10)
            return pointer

        with tempfile.TemporaryDirectory() as uploads, patch.object(storage, "_LOCAL_DIR", uploads):
            with patch.object(svc.Upload, "put", concurrent_put):
                replies = await asyncio.gather(self.create("double-submit", files=files),
                                               self.create("double-submit", files=files))
            self.assertEqual([reply.status_code for reply in replies], [200, 200])
            ready = await self.create("double-submit", files=files)
            self.assertEqual(ready.json()["phase"], "committed", ready.text)
            self.assertEqual(self.fixture.peer.calls.count("job.dispatch"), 1)
            await self.fixture.complete(ready.json()["ref"])
            row_id = handoffs.identity(self.fixture.client.id, "double-submit")
            async with db.SessionLocal() as session:
                row = await session.get(ConversationHandoff, row_id)
                options = await conversation_content.load_options(row.owner_user_id, "handoff:" + row_id,
                                                                  row.options, session=session)
                self.assertEqual(len(options["inputs"]), 1)
                pointer = options["inputs"][0]["contentRef"]
                self.assertIn(pointer, staged)
                record = svc.input_record(row_id, options["inputBatch"], 0)
                self.assertEqual(await conversation_content.get(pointer, row.owner_user_id, record, session=session), payload)
                self.assertIsNone(await session.scalar(select(models.Attachment.id).where(
                    models.Attachment.task_id == row.task_id, models.Attachment.role == "input")))
            self.assertEqual(len({p["scope"] for p in staged}), 2)
            for candidate in staged:
                status = await self.fixture.runner.call("content.status", candidate)
                self.assertEqual(status["data"]["durable"], candidate == pointer)
            self.assertFalse(any(path.is_file() for path in Path(uploads).rglob("*")))

    async def test_mobile_automatic_review_real_report_transport_and_settlement(self):
        from app import automation_models as am
        from app.services import cloud_acceptance
        task_id = 'mobile-acceptance-source'
        async with db.SessionLocal() as session:
            session.add_all([
                models.Task(id=task_id, title='Synthetic review', status='done',
                    created_by=self.fixture.owner.id, owner_client_id=self.fixture.client.id,
                    acceptance_criteria=['Read the fixed text']),
                am.ArtifactVersion(id='mobile-acceptance-artifact', task_id=task_id, seq=1,
                    kind='output', checksum='isolated', state='candidate',
                    manifest={'schemaVersion': 'soduwork.delivery/1', 'complete': True,
                              'primary': [], 'problems': [], 'text': 'Isolated review output'}),
                am.ApprovalRequest(id='mobile-acceptance-approval', task_id=task_id,
                    artifact_version_id='mobile-acceptance-artifact', action='review', status='pending',
                    required_count=1, policy_snapshot={'separationOfDuties': False},
                    context={'acceptanceCriteria': ['Read the fixed text']}),
                am.ApprovalAssignment(request_id='mobile-acceptance-approval', user_id=self.fixture.owner.id),
            ])
            await session.commit()
        binding = {'taskId': task_id, 'approvalId': 'mobile-acceptance-approval',
                   'artifactVersionId': 'mobile-acceptance-artifact', 'requirementVersion': 1}
        response = await self.create('mobile-automatic-review', text='CLOUD_ACCEPTANCE_TEST', acceptance=binding)
        self.assertEqual(response.status_code, 200, response.text)
        receipt = response.json()
        self.assertEqual(receipt['phase'], 'committed', receipt)
        await self.fixture.complete(receipt['ref'])
        read = await self.http.get('/api/v1/tasks/' + receipt['taskId'] + '/ai-session')
        self.assertEqual(read.status_code, 200, read.text)
        self.assertFalse(read.json()['canSend'])
        async with db.SessionLocal() as session:
            settled = await execution_settlement.settle_terminal(session, receipt['taskId'], receipt['ref'])
            self.assertTrue(settled['ok'], settled)
            state = await cloud_acceptance.status(session, receipt['taskId'])
            self.assertEqual(state['result']['verdict'], 'approved', state)
            source = await session.get(models.Task, task_id)
            self.assertIsNotNone(source.reviewed_at)
        replay = await self.create('mobile-automatic-review', text='CLOUD_ACCEPTANCE_TEST', acceptance=binding)
        self.assertEqual(replay.status_code, 200, replay.text)
        self.assertEqual(replay.json()['ref'], receipt['ref'])
        self.assertEqual(self.fixture.peer.calls.count('job.dispatch'), 1)

    async def asyncSetUp(self):
        self.fixture = fixture.HandoffTests("test_security_two_phase_real_execution_and_restart")
        await self.fixture.asyncSetUp()
        self.http = self.fixture.http
        self.fixture.app.include_router(cloud_conversations.router)
        self.fixture.app.include_router(attachments.router)
        self.fixture.app.include_router(deliveries.router)
        self.library_patch = patch.multiple(library_storage,
            _local_root=lambda: fixture.WORK / "delivery-library", storage_backend=lambda: "local")
        self.library_patch.start()

    async def asyncTearDown(self):
        self.library_patch.stop()
        await self.fixture.asyncTearDown()
        # Each test needs fresh seeded identities; the Runner and DB are closed.
        database = fixture.WORK / "test.db"
        self.assertEqual(Path(db.engine.url.database).resolve(), database.resolve())
        database.unlink(missing_ok=True)

    async def create(self, request_id, *, files=(), options=None, confirmation_generation=None, **changes):
        body = {"sessionId": "cloud-" + request_id, "agentId": "codex", "model": "",
                "title": "Direct cloud verification", "text": "CLOUD_NEW_TEST: write a report",
                "requiredSkills": [], **changes}
        return await self.http.post("/api/v1/cloud-conversations/" + request_id,
            data={"options": json.dumps(body if options is None else options),
                  **({"confirmation_generation": confirmation_generation} if confirmation_generation else {})},
            files=[("files", item) for item in files])

    async def test_model_revision_conflict_requires_explicit_retry_and_allows_abort(self):
        self.fixture.runner.agents.append({"key": "pi", "name": "Pi", "auth": "authed"})
        llm = {"base": "http://127.0.0.1:1/v1", "key": "fixture-only", "model": "fixture-model"}

        async def send(request):
            return await self.create(request, agentId="pi", model=llm["model"])

        for action in ("abort", "retry"):
            request = "revision-" + action
            with patch.object(model_catalog, "resolve", side_effect=[
                    {**llm, "configRevision": "A"}, {**llm, "configRevision": "B"}]):
                response = await send(request)
            self.assertEqual(response.status_code, 409, response.text)
            base = "/api/v1/conversation-handoffs/" + request
            state = (await self.http.get(base)).json()
            self.assertTrue(state["canAbort"], state)
            self.assertFalse(state["accepted"])
            self.assertNotIn("job.dispatch", self.fixture.peer.calls)
            if action == "abort":
                aborted = await self.http.post(base + "/abort")
                self.assertEqual(aborted.json()["phase"], "aborted")
            else:
                with patch.object(model_catalog, "resolve", return_value={**llm, "configRevision": "B"}):
                    unchanged = await send(request)
                    self.assertEqual(unchanged.json()["phase"], "prepared", unchanged.text)
                    self.assertNotIn("job.dispatch", self.fixture.peer.calls)
                    retry = await self.create(request, agentId="pi", model=llm["model"],
                                              confirmation_generation=state["confirmationGeneration"])
                self.assertEqual(retry.json()["phase"], "committed", retry.text)
                self.assertEqual(self.fixture.peer.calls.count("job.dispatch"), 1)
                await self.fixture.complete(retry.json()["ref"])

    async def test_endpoint_content_releases_policy_lock_before_personal_dispatch(self):
        from types import MethodType, SimpleNamespace
        from app.services.runner_content_store import Store

        runner, peer = self.fixture.runner, self.fixture.peer
        runner.caps.append("conversationContent1")
        store = Store(str(fixture.WORK / "policy-content"))
        loop = asyncio.get_running_loop()
        content_reads = []
        disable_before_dispatch = False

        async def send_json(message):
            op = message["op"]
            if op.startswith("content."):
                reply = await asyncio.to_thread(store.handle, message)
                if op == "content.read":
                    content_reads.append(message["scope"])
            else:
                reply = await asyncio.to_thread(peer.call, runner, op, message)
            runner.resolve(message["id"], reply)

        # Exercise the real transport authorization and its independent database
        # connection; only the socket and vendor process remain fixtures.
        runner.ws = SimpleNamespace(send_json=send_json)
        runner.call = MethodType(runner_hub._Runner.call, runner)

        async def authorized_call(node, op, data, timeout):
            if op == "job.dispatch" and disable_before_dispatch:
                from app.automation_models import RunnerNode
                async with db.SessionLocal() as policy_session:
                    row = await policy_session.get(RunnerNode, node.id)
                    row.management_state = "disabled"
                    await policy_session.commit()
            return await node.call(op, data, timeout)

        def call_sync(node, op, data, timeout=60):
            return asyncio.run_coroutine_threadsafe(
                authorized_call(node, op, data, timeout), loop).result(timeout + 5)

        with patch.object(runner_hub, "call_sync", call_sync):
            response = await self.create("personal-content-lock")
            self.assertEqual(response.status_code, 200, response.text)
            receipt = response.json()
            self.assertEqual(receipt["phase"], "committed", receipt)
            self.assertTrue(content_reads)
            self.assertEqual(peer.calls.count("job.dispatch"), 1)
            await self.fixture.complete(receipt["ref"])
            from app.services import artifact_ingest
            status = await asyncio.to_thread(ai_remote.status_sync, {}, receipt["ref"], runner_id=runner.id)
            self.assertTrue(status["attachments"])
            async with db.SessionLocal() as session:
                # Settlement may already own SQLite's writer lock. Both the file
                # read and its immutable endpoint snapshot use the same policy
                # transaction, including the final real transport owner check.
                await session.execute(update(models.Task).where(models.Task.id == receipt["taskId"]).values(
                    title=models.Task.title))
                result = await asyncio.wait_for(artifact_ingest.pull_artifacts(
                    session, receipt["taskId"], {}, status, receipt["ref"], settle=False), 3)
                self.assertGreater(result["files"], 0)
                output = await session.scalar(select(models.Attachment).where(
                    models.Attachment.task_id == receipt["taskId"], models.Attachment.filename == "delivery.md"))
                self.assertEqual((output.backend, output.storage_key), ("conversation", ""))
            self.assertIn("job.file", peer.calls)
            self.assertIn("job.captureOutput", peer.calls)
            replay = await self.create("personal-content-lock")
            self.assertEqual(replay.json()["ref"], receipt["ref"])
            self.assertEqual(peer.calls.count("job.dispatch"), 1)

            message = {"text": "Verify delivery again.", "messageId": "content-policy-follow-up"}
            follow = await self.http.post(
                f'/api/v1/tasks/{receipt["taskId"]}/ai-say', json=message)
            self.assertEqual(follow.status_code, 200, follow.text)
            self.assertEqual(follow.json()["delivery"], "accepted", follow.text)
            await self.fixture.complete(receipt["ref"])
            before = peer.calls.count("job.comment")
            repeated = await self.http.post(
                f'/api/v1/tasks/{receipt["taskId"]}/ai-say', json=message)
            self.assertTrue(repeated.json()["duplicate"], repeated.text)
            self.assertEqual(peer.calls.count("job.comment"), before)

            # Releasing preparation locks must not authorize a send using the
            # earlier selection snapshot after an administrator disables it.
            disable_before_dispatch = True
            blocked = await self.create("personal-content-revoked")
            self.assertEqual(blocked.status_code, 200, blocked.text)
            self.assertEqual(blocked.json()["phase"], "prepared", blocked.text)
            self.assertTrue(blocked.json()["error"], blocked.text)
            self.assertEqual(peer.calls.count("job.dispatch"), 1)

    async def test_personal_plugin_first_turn_keeps_hub_conversation_and_deduplication(self):
        from app.automation_models import RunnerNode
        runner = self.fixture.runner
        runner.client_id = "u-plugin-desktop"
        runner.tags = [runner_hub.CLIENT_TAG]
        runner.caps = ["handoff1", "conversationContent1", "desktopCapabilities1", "desktopPluginTurn1", "desktopPluginStart1", "admit1"]
        async with db.SessionLocal() as session:
            session.add(models.Client(id=runner.client_id, user_ref=self.fixture.owner.id, auth_state="active", platform="darwin/arm64"))
            node = await session.get(RunnerNode, runner.id)
            node.client_id = runner.client_id
            await session.commit()
        await asyncio.to_thread(self.fixture.peer.call, runner, "fixture.desktop", {})
        selected = [{"pluginId":"local:fixture", "checksum":"a" * 64}]
        args = dict(plugins=selected, targetRunnerId=runner.id, targetRunnerKind="work-computer")
        response = await self.create("plugin-normal-chat", files=(("note.txt",b"material"),), **args)
        self.assertEqual(response.status_code,200,response.text)
        receipt = response.json()
        self.assertEqual(receipt["phase"],"committed",receipt)
        await self.fixture.complete(receipt["ref"])
        read = await self.http.get('/api/v1/tasks/' + receipt['taskId'] + '/ai-session')
        self.assertEqual(read.status_code,200,read.text)
        users = [item for item in read.json()['items'] if item.get('kind') == 'user']
        self.assertEqual(len(users),1)
        self.assertEqual(users[0]['text'],'CLOUD_NEW_TEST: write a report')
        self.assertEqual(users[0]['plugins'][0]['pluginId'],'local:fixture')
        context = json.loads((fixture.WORK / 'plugin-start-context.json').read_text(encoding='utf-8'))
        self.assertEqual(context['ref'],receipt['ref'])
        self.assertTrue(Path(context['cwd']).is_relative_to(fixture.WORK))
        again = await self.create("plugin-normal-chat", files=(("note.txt",b"material"),), **args)
        self.assertEqual(again.status_code,200,again.text)
        self.assertEqual(again.json()['taskId'],receipt['taskId'])
        self.assertEqual(self.fixture.peer.calls.count('job.dispatch'),1)
        changed = await self.create("plugin-normal-chat", files=(("note.txt",b"material"),),
            **{**args,'plugins':[{**selected[0],'checksum':'b' * 64}]})
        self.assertEqual(changed.status_code,409,changed.text)

    async def test_direct_entry_security_idempotency_inputs_and_capacity(self):
        peer, runner = self.fixture.peer, self.fixture.runner
        with self.subTest("validated contract rejects silent downgrades before execution"):
            for key, value in (("agentId", "missing"), ("text", ""), ("sessionId", "../session"),
                               ("workDir", "C:/private"), ("accessPolicy", {"mode": "full"}),
                               ("requiredSkills", ["computer-use"]), ("requiredSkills", ["missing-skill"]),
                               ("personalPlugins", ["local-plugin"]), ("model", "invalid model")):
                response = await self.create("invalid", **{key: value})
                self.assertIn(response.status_code, [400, 409, 422], response.text)
            for files in ((('../escape.txt', b'x'),), (('same.txt', b'x'), ('SAME.TXT', b'y')),
                          (('empty.txt', b''),), (('NUL.txt', b'x'),),
                          tuple((str(i) + '.txt', b'x') for i in range(21))):
                response = await self.create("invalid-files", files=files)
                self.assertIn(response.status_code, [400, 413], response.text)
            with patch.object(svc, "MAX_TOTAL_BYTES", 2):
                response = await self.create("oversize", files=(("file.txt", b"three"),))
                self.assertEqual(response.status_code, 413, response.text)
            self.assertNotIn("job.dispatch", peer.calls)

        with self.subTest("own desktop and foreign organization cannot be selected"):
            runner.client_id = self.fixture.client.id
            self.assertEqual((await self.create("same-device")).status_code, 409)
            runner.client_id, runner.owner_user_id = "", "other-owner"
            self.assertEqual((await self.create("foreign-org")).status_code, 409)
            runner.owner_user_id = self.fixture.owner.id

        with self.subTest("failed input upload releases endpoint bytes and leaves no task"):
            from app.services import conversation_content
            original_put = conversation_content.put
            saved = []

            async def broken_put(runner_id, owner, record, data, **kwargs):
                pointer = await original_put(runner_id, owner, record, data, **kwargs)
                saved.append(pointer)
                if len(saved) == 2:
                    raise OSError("injected second-object storage failure")
                return pointer

            with patch.object(conversation_content, "put", broken_put):
                with self.assertRaisesRegex(OSError, "storage failure"):
                    await self.create("failed-input", files=(("one.txt", b"1"), ("two.txt", b"2")))
            for pointer in saved:
                status = await runner.call("content.status", pointer)
                self.assertFalse(status["data"]["durable"])
            async with db.SessionLocal() as session:
                self.assertIsNone(await session.get(ConversationHandoff,
                    handoffs.identity(self.fixture.client.id, "failed-input")))

        with self.subTest("pure text starts without archive, local session, inputs or path"):
            response = await self.create("direct-text")
            self.assertEqual(response.status_code, 200, response.text)
            receipt = response.json()
            self.assertEqual(receipt["phase"], "committed", receipt)
            self.assertEqual(receipt["transferId"], "direct-text")
            self.assertEqual(receipt["source"]["sessionId"], "cloud-direct-text")
            self.assertEqual(receipt["source"]["entryKind"], "cloud")
            self.assertEqual(receipt["target"]["runnerId"], "cloud")
            self.assertEqual(peer.calls.count("input.chunk"), 0)
            await self.fixture.complete(receipt["ref"])
            replay = await self.http.get(f'/api/v1/tasks/{receipt["taskId"]}/ai-session')
            self.assertEqual(replay.status_code, 200, replay.text)
            users = [item for item in replay.json()["items"] if item.get("kind") == "user"]
            self.assertEqual(len(users), 1, replay.text)
            self.assertEqual(users[0]["text"], "CLOUD_NEW_TEST: write a report")
            from app.services import execution_sessions
            original_read = execution_sessions.read_task
            with patch.object(execution_sessions, 'read_task', wraps=original_read) as read:
                larger = await self.http.get(f'/api/v1/tasks/{receipt["taskId"]}/ai-session?limit=1000')
                self.assertEqual(larger.status_code, 200, larger.text)
                self.assertEqual(read.call_args.kwargs['limit'], 1000)
                self.assertEqual(larger.json()['items'], replay.json()['items'])
            excessive = await self.http.get(f'/api/v1/tasks/{receipt["taskId"]}/ai-session?limit=1001')
            self.assertEqual(excessive.status_code, 422)
            async with db.SessionLocal() as session:
                dispatched = (await session.scalars(select(models.TaskEvent).where(
                    models.TaskEvent.task_id == receipt["taskId"], models.TaskEvent.kind == "ai.dispatched"))).one()
                self.assertEqual(dispatched.detail["carried"]["brief"], "")
                self.assertNotIn(users[0]["text"], str(dispatched.detail))
                settled = await execution_settlement.settle_terminal(session, receipt["taskId"], receipt["ref"])
                self.assertTrue(settled["ok"], settled)
                phone = models.Client(id="u-cloud-phone", user_ref=self.fixture.owner.id, auth_state="active")
                session.add(phone)
                await session.commit()
                output = (await session.scalars(select(models.Attachment).where(
                    models.Attachment.task_id == receipt["taskId"], models.Attachment.role == "output"))).one()
                self.assertEqual(output.backend, "conversation")
                self.assertEqual(output.storage_key, "")
                self.assertTrue(output.evidence_meta["outputContent"]["parts"])
            self.assertIn("job.captureOutput", peer.calls)
            outputs = (await self.http.get(f'/api/v1/tasks/{receipt["taskId"]}/attachments')).json()
            card = next(item for item in outputs if item["id"] == output.id)
            self.assertNotIn("outputContent", card["evidenceMeta"])
            self.assertIn(b"independent cloud workspace", (await self.http.get(card["url"])).content)
            phone_headers = {"Authorization": "Device " + device_auth.issue_session(phone)[0]}
            delivery_url = "/api/v1/deliveries/from-task/" + receipt["taskId"]
            pending = await self.http.get(delivery_url, headers=phone_headers)
            self.assertEqual(pending.status_code, 200, pending.text)
            self.assertEqual(pending.json()["state"], "pending", pending.text)
            self.assertIsNone(pending.json()["delivery"])
            # Completion preserves outputs; saving them requires an explicit user action.
            saved = await self.http.post(delivery_url, headers=phone_headers)
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertEqual(saved.json()["state"], "synced", saved.text)
            synced = await self.http.get(delivery_url, headers=phone_headers)
            self.assertEqual(synced.status_code, 200, synced.text)
            self.assertEqual(synced.json()["state"], "synced", synced.text)
            delivery = synced.json()["delivery"]
            self.assertEqual([item["path"] for item in delivery["files"]], ["delivery.md"])
            result_bytes = await self.http.get("/api/v1/deliveries/" + delivery["id"] + "/download", headers=phone_headers)
            self.assertEqual(result_bytes.status_code, 200, result_bytes.text)
            self.assertIn(b"independent cloud workspace", result_bytes.content)
            async with db.SessionLocal() as session:
                row = await session.get(ConversationHandoff, handoffs.identity(self.fixture.client.id, "direct-text"))
                self.assertEqual(row.storage_key, "")
                task = await session.get(models.Task, row.task_id)
                self.assertEqual(task.origin, "cloud-conversation")
                all_files = list((await session.scalars(select(models.Attachment).where(
                    models.Attachment.task_id == row.task_id))).all())
                self.assertFalse(any(item.role == "handoff" for item in all_files))
            task_id, ref = receipt["taskId"], receipt["ref"]

        with self.subTest("retry, reopen and conflicting request keep a single execution"):
            await db.engine.dispose()
            ai_remote._WHERE.clear()
            for _ in range(2):
                repeated = await self.create("direct-text")
                self.assertEqual(repeated.json()["ref"], ref, repeated.text)
            self.assertEqual(peer.calls.count("job.dispatch"), 1)
            self.assertEqual((await self.create("direct-text", text="different")).status_code, 409)
            bypass = await self.http.post(f"/api/v1/tasks/{task_id}/ai-dispatch", json={})
            self.assertEqual(bypass.status_code, 409, bypass.text)
            denied = await self.http.get("/api/v1/conversation-handoffs/direct-text",
                headers={"Authorization": "Device " + self.fixture.other_token})
            self.assertEqual(denied.status_code, 404, denied.text)

        with self.subTest("follow-up uses existing session and durable message receipt"):
            message = {"text": "Verify delivery again.", "messageId": "follow-up-1"}
            follow = await self.http.post(f"/api/v1/tasks/{task_id}/ai-say", json=message)
            self.assertEqual(follow.status_code, 200, follow.text)
            self.assertEqual(follow.json()["delivery"], "accepted", follow.text)
            await self.fixture.complete(ref)
            replay = await self.http.get(f'/api/v1/tasks/{task_id}/ai-session?ref={ref}')
            users = [item for item in replay.json()["items"] if item.get("kind") == "user"]
            self.assertEqual([item["text"] for item in users], ["CLOUD_NEW_TEST: write a report", message["text"]])
            repeated = await self.http.post(f"/api/v1/tasks/{task_id}/ai-say", json=message)
            self.assertTrue(repeated.json()["duplicate"], repeated.text)
            self.assertEqual(peer.calls.count("job.dispatch"), 1)

        with self.subTest("explicit first-turn files reach Runner once and remain private"):
            file_args = (("验收输入.txt", b"explicit input bytes", "text/plain"),)
            made = await self.create("direct-file", files=file_args)
            self.assertEqual(made.status_code, 200, made.text)
            file_receipt = made.json()
            self.assertEqual(file_receipt["phase"], "committed", file_receipt)
            await self.fixture.complete(file_receipt["ref"])
            replay = await self.http.get(f'/api/v1/tasks/{file_receipt["taskId"]}/ai-session')
            first = next(item for item in replay.json()["items"] if item.get("kind") == "user")
            self.assertEqual(len(first["attachments"]), 1, first)
            self.assertEqual(first["attachments"], [{"name": "验收输入.txt"}])
            raw = await asyncio.to_thread(peer.call, runner, "job.session", {"ref": file_receipt["ref"]})
            staged = next(item for item in raw["data"]["items"] if item.get("kind") == "user")["attachments"][0]
            self.assertEqual(Path(staged["path"]).read_bytes(), b"explicit input bytes")
            same = await self.create("direct-file", files=file_args)
            self.assertEqual(same.json()["ref"], file_receipt["ref"], same.text)
            changed = await self.create("direct-file", files=(("验收输入.txt", b"changed", "text/plain"),))
            self.assertEqual(changed.status_code, 409, changed.text)
            attachments_reply = await self.http.get(f'/api/v1/tasks/{file_receipt["taskId"]}/attachments')
            self.assertEqual(attachments_reply.status_code, 200, attachments_reply.text)
            self.assertFalse(any(item["filename"] == "验收输入.txt" for item in attachments_reply.json()))
            upload = await self.http.post(f'/api/v1/tasks/{file_receipt["taskId"]}/attachments',
                files={"file": ("conversation.txt", b"chat attachment")})
            self.assertEqual(upload.status_code, 409, upload.text)
            extra = {"text": "Read the second file", "messageId": "attached-followup",
                     "files": [{"name": "extra.txt", "data": "bW9yZQ=="}]}
            sent = await self.http.post(f'/api/v1/tasks/{file_receipt["taskId"]}/ai-say', json=extra)
            self.assertEqual(sent.json()["delivery"], "accepted", sent.text)
            await self.fixture.complete(file_receipt["ref"])
            raw = await asyncio.to_thread(peer.call, runner, "job.session", {"ref": file_receipt["ref"]})
            last = [item for item in raw["data"]["items"] if item.get("kind") == "user"][-1]
            self.assertEqual(Path(last["attachments"][0]["path"]).read_bytes(), b"more")
            async with db.SessionLocal() as session:
                dispatched = (await session.scalars(select(models.TaskEvent).where(
                    models.TaskEvent.task_id == file_receipt["taskId"], models.TaskEvent.kind == "ai.dispatched"))).one()
                self.assertEqual(dispatched.detail["carried"]["files"], [])

        with self.subTest("lost database commit ACK preserves referenced inputs for retry"):
            original_commit = AsyncSession.commit
            dropped = False
            async def lost_commit_ack(session):
                nonlocal dropped
                await original_commit(session)
                if not dropped:
                    dropped = True
                    raise RuntimeError("injected database commit acknowledgement loss")
            before = peer.calls.count("job.dispatch")
            files = (("input.txt", b"retain committed bytes", "text/plain"),)
            with patch.object(AsyncSession, "commit", lost_commit_ack):
                with self.assertRaisesRegex(RuntimeError, "acknowledgement loss"):
                    await self.create("db-ack", files=files)
            self.assertEqual(peer.calls.count("job.dispatch"), before)
            restored = await self.create("db-ack", files=files)
            self.assertEqual(restored.json()["phase"], "committed", restored.text)
            self.assertEqual(peer.calls.count("job.dispatch"), before + 1)
            await self.fixture.complete(restored.json()["ref"])

        with self.subTest("managed models must be authorized; no gateway config is invented"):
            runner.agents.append({"key": "pi", "name": "Pi", "auth": "authed"})
            with patch.object(model_catalog, "resolve", AsyncMock(return_value=None)):
                rejected = await self.create("bad-model", agentId="pi", model="missing-provider/model")
                self.assertEqual(rejected.status_code, 409, rejected.text)
            runner.agents.pop()

        with self.subTest("concurrent starts reserve capacity before RPC and cannot oversubscribe"):
            runner.task_outstanding, runner.task_queue_capacity = 0, 1
            entered, release = threading.Event(), threading.Event()
            original = peer.call
            def paused(r, op, body, timeout=60):
                if op == "job.dispatch":
                    entered.set()
                    if not release.wait(10):
                        raise AssertionError("test did not release held dispatch")
                return original(r, op, body, timeout)
            before = peer.calls.count("job.dispatch")
            with patch.object(runner_hub, "call_sync", paused):
                first_request = asyncio.create_task(self.create("capacity-one"))
                try:
                    self.assertTrue(await asyncio.to_thread(entered.wait, 10))
                    blocked = await self.create("capacity-two")
                    self.assertEqual(blocked.status_code, 409, blocked.text)
                finally:
                    release.set()
                accepted = await first_request
            self.assertEqual(accepted.json()["phase"], "committed", accepted.text)
            self.assertEqual(peer.calls.count("job.dispatch"), before + 1)
            await self.fixture.complete(accepted.json()["ref"])
            runner.task_queue_capacity, runner.task_outstanding = 100, 0

        with self.subTest("lost ACK is recovered against the original ref without redispatch"):
            before = peer.calls.count("job.dispatch")
            original = peer.call
            def lost_ack(r, op, body, timeout=60):
                reply = original(r, op, body, timeout)
                return {"ok": False, "uncertain": True, "error": "injected lost ACK"} if op == "job.dispatch" else reply
            with patch.object(runner_hub, "call_sync", lost_ack):
                made = await self.create("lost-ack")
            self.assertEqual(made.json()["phase"], "committing", made.text)
            again = await self.create("lost-ack")
            self.assertEqual(again.json()["phase"], "committed", again.text)
            self.assertEqual(peer.calls.count("job.dispatch"), before + 1)
            await self.fixture.complete(again.json()["ref"])

    async def _commit_sqlite_fence(self, name, age, expected_phase):
        from app.services import task_dispatch

        prepared = await self.fixture.prepare(name)
        self.assertEqual(prepared.status_code, 200, prepared.text)
        receipt = prepared.json()
        async with db.SessionLocal() as session:
            row = await session.get(ConversationHandoff, handoffs.identity(self.fixture.client.id, name))
            row.phase = 'committing'
            row.commit_started_at = datetime.now(timezone.utc) - age if age is not None else None
            row.receipt = {'state': 'starting'}
            await session.commit()
            await session.refresh(row)
            if age is not None:
                self.assertIsNone(row.commit_started_at.tzinfo, 'SQLite round-trip strips the timezone')
            client = await session.get(models.Client, self.fixture.client.id)
            with patch.object(task_dispatch, 'dispatch', new=AsyncMock(
                    return_value={'ref': 'synthetic-resumed-ref', 'state': 'running'})) as dispatch:
                reply = await handoffs.commit(session, client, name, receipt['sha256'])
                if expected_phase == 'committed':
                    replay = await handoffs.commit(session, client, name, receipt['sha256'])
                    self.assertEqual(replay, reply)
            self.assertEqual(reply['phase'], expected_phase)
            self.assertEqual(dispatch.await_count, int(expected_phase == 'committed'))
            if expected_phase == 'committing':
                self.assertEqual(row.receipt, {'state': 'starting'})

    async def test_recent_sqlite_commit_fence_preserves_retry_without_redispatch(self):
        await self._commit_sqlite_fence('recent-sqlite-fence', timedelta(), 'committing')

    async def test_stale_sqlite_commit_fence_can_resume_once(self):
        await self._commit_sqlite_fence('stale-sqlite-fence', timedelta(minutes=3), 'committed')

    async def test_legacy_unknown_commit_time_retains_the_fence(self):
        await self._commit_sqlite_fence('legacy-unknown-fence', None, 'committing')

if __name__ == "__main__":
    unittest.main()
