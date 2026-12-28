"""Durable admission rules, privacy and conservative crash recovery."""
import os
import asyncio
import errno
import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from app.services.runner_admission import AdmissionQueue, INTERACTIVE, MANUAL, ResourceSnapshot
from app.services.runner_admission_journal import Journal
from app.services import durable_file


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="soduwork-queue-test-")
        self.addCleanup(self.tmp.cleanup)
        self.store = Journal(self.tmp.name, "isolated-runner")

    def queue(self):
        return AdmissionQueue(journal=self.store)

    def submit(self, queue, key="turn-one", ref="session", operation="comment"):
        return queue.submit(key, ref, INTERACTIVE, operation,
                            {"cfg": {"key": "secret-test-value"}, "text": "exact prompt"})[2]

    def test_private_payload_roundtrips_and_is_removed_after_launch(self):
        queue = self.queue()
        item = self.submit(queue)
        blob = self.store.path(item.key).read_bytes()
        self.assertNotIn(b"secret-test-value", blob)
        self.assertTrue(blob.startswith(b"DPAPI\n" if os.name == "nt" else b"GCM1\n"))
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(self.store.path(item.key).stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(self.store.root.stat().st_mode), 0o700)
        restored = self.queue().get(item.key)
        self.assertEqual(restored.payload["cfg"]["key"], "secret-test-value")
        queue.mark_running(item.key, {"ref": item.ref})
        self.assertIsNone(self.queue().get(item.key).payload)

    @unittest.skipIf(os.name == "nt", "POSIX queue migration")
    def test_legacy_connector_queue_is_sealed_and_detects_tampering_on_restart(self):
        item = self.submit(self.queue())
        path = self.store.path(item.key)
        row = self.store.read()[0]
        row["payload"]["ctx"] = {"mcpConfig": {"servers": {"work": {"env": {"DB_PASSWORD": "queue-marker"}}}}}
        path.write_bytes(b"JSON\n" + json.dumps({"schema": 1, "item": row}).encode())
        restored = Journal(self.tmp.name, "isolated-runner")
        self.assertEqual(restored.read(), [row])
        blob = path.read_bytes()
        self.assertNotIn(b"queue-marker", blob)
        self.assertEqual(restored.read(), [row])
        path.write_bytes(blob[:-1] + bytes([blob[-1] ^ 1]))
        with self.assertRaisesRegex(ValueError, "authentication"):
            restored.read()
        path.write_bytes(blob)
        key = restored.root.parent / ".keys" / restored.root.name
        self.assertEqual(stat.S_IMODE(key.stat().st_mode), 0o600)
        key.unlink()
        with self.assertRaises(OSError):
            restored.read()
        self.assertFalse(key.exists())

    def test_restart_keeps_order_priority_cancellation_and_dedup(self):
        queue = self.queue()
        queue.submit("background", "bg", MANUAL, "dispatch", {})
        self.submit(queue, "first", "a")
        self.submit(queue, "second", "b")
        self.submit(queue, "cancel", "c")
        queue.cancel_ref("c")
        restored = self.queue()
        restored.recover({})
        self.assertEqual(restored.claim_next(0, 2, True).key, "first")
        restored.finish("first", "completed")
        self.assertEqual(restored.claim_next(0, 2, True).key, "second")
        self.assertEqual(restored.get("cancel").state, "cancelled")
        self.assertEqual(restored.submit("first", "a", INTERACTIVE, "comment", {})[1], "duplicate")

    def test_starting_crash_is_not_replayed_or_confused_with_previous_turn(self):
        queue = self.queue()
        self.submit(queue)
        queue.claim_next(0, 1, True)
        restored = self.queue()
        restored.recover({"session": {"state": "done", "admissionKey": "previous-turn"}})
        self.assertEqual(restored.get("turn-one").state, "failed")
        self.assertTrue(restored.get("turn-one").result["uncertain"])
        self.assertIsNone(restored.claim_next(0, 1, True))

    def test_matching_native_turn_recovers_without_relaunch(self):
        queue = self.queue()
        self.submit(queue)
        queue.claim_next(0, 1, True)
        restored = self.queue()
        restored.recover({"session": {"state": "running", "admissionKey": "turn-one"}})
        self.assertEqual(restored.get("turn-one").state, "running")
        self.assertIsNone(restored.claim_next(0, 1, True))

    def test_write_failure_never_acknowledges_or_claims_work(self):
        queue = self.queue()
        with patch.object(self.store, "write", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.submit(queue)
        self.assertIsNone(queue.get("turn-one"))
        self.submit(queue)
        with patch.object(self.store, "write", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                queue.claim_next(0, 1, True)
        self.assertEqual(queue.get("turn-one").state, "queued")
        self.assertEqual(self.queue().get("turn-one").state, "queued")

    def test_corruption_and_other_runner_do_not_silently_replay(self):
        queue = self.queue()
        item = self.submit(queue)
        self.assertEqual(Journal(self.tmp.name, "different-runner").read(), [])
        self.store.path(item.key).write_bytes(b"broken")
        with self.assertRaises((OSError, ValueError)):
            self.queue()

    def test_exdev_keeps_dpapi_and_restart_receipt_without_duplicate_launch(self):
        queue = self.queue()
        with patch.object(durable_file.os, "replace", side_effect=OSError(errno.EXDEV, "injected")):
            item = self.submit(queue)
        encoded = durable_file.read_bytes(self.store.path(item.key))
        if os.name == "nt":
            self.assertTrue(encoded.startswith(b"DPAPI\n"))
            self.assertNotIn(b"secret-test-value", encoded)
        restored = self.queue()
        self.assertEqual(restored.get(item.key).payload["cfg"]["key"], "secret-test-value")
        self.assertEqual(restored.submit(item.key, item.ref, INTERACTIVE, "comment", {})[1], "duplicate")
        restored.claim_next(0, 1, True)
        recovered = self.queue()
        recovered.recover({})
        self.assertEqual(recovered.get(item.key).state, "failed")
        self.assertTrue(recovered.get(item.key).result["uncertain"])
        self.assertIsNone(recovered.claim_next(0, 1, True))

    def test_interrupted_update_keeps_acknowledged_queue_on_restart(self):
        queue = self.queue()
        self.submit(queue)
        with patch.object(durable_file.os, "replace", side_effect=OSError(errno.EXDEV, "injected")):
            queue.claim_next(0, 1, True)
        path = Path(str(self.store.path("turn-one")) + ".wal")
        with path.open("ab") as out:
            out.write(b'{"size":123,"data":"interrupted')
        recovered = self.queue()
        self.assertEqual(recovered.get("turn-one").state, "starting")
        recovered.recover({})
        self.assertIsNone(recovered.claim_next(0, 1, True))

    def test_non_exdev_storage_failure_keeps_old_durable_and_memory_state(self):
        queue = self.queue()
        self.submit(queue)
        with patch.object(durable_file.os, "replace", side_effect=OSError(errno.EACCES, "injected")):
            with self.assertRaises(OSError):
                queue.claim_next(0, 1, True)
        self.assertEqual(queue.get("turn-one").state, "queued")
        self.assertEqual(self.queue().get("turn-one").state, "queued")

    def test_interrupted_same_extension_staging_is_never_admitted(self):
        queue = self.queue()
        item = self.submit(queue)
        encoded = self.store.path(item.key).read_bytes()
        (self.store.root / ".soduwork-write-0123456789abcdef.queue").write_bytes(encoded)
        (self.store.root / ".soduwork-write-fedcba9876543210.queue").write_bytes(encoded[:10])
        restored = self.queue()
        self.assertEqual([row["key"] for row in self.store.read()], [item.key])
        self.assertEqual(restored.claim_next(0, 1, True).key, item.key)
        self.assertIsNone(restored.claim_next(0, 2, True))

    def test_only_one_runner_can_own_queue_and_lock_releases_on_close(self):
        first = Journal(self.tmp.name, "leased", exclusive=True)
        self.addCleanup(first.close)
        with self.assertRaises(OSError):
            Journal(self.tmp.name, "leased", exclusive=True)
        first.close()
        replacement = Journal(self.tmp.name, "leased", exclusive=True, boot_id="b" * 32)
        first.close()
        with self.assertRaisesRegex(BlockingIOError, f"bootId={'b' * 32}"):
            Journal(self.tmp.name, "leased", exclusive=True)
        replacement.close()

    def test_cli_and_queue_contention_report_the_same_runner_owner(self):
        import runner_main

        command = ["runner_main.py", "--id", "owner-probe", "--client", "test-device",
                   "--hub", "ws://127.0.0.1:1", "--data-root", self.tmp.name]
        locks = []

        async def check(runner):
            owner = f"pid={os.getpid()} bootId={runner.boot_id}"
            journal = runner._admission._journal
            locks.extend([Path(runner_main._lock_path(runner.id)), journal.root / "owner.lock"])
            for path in locks:
                with path.open("rb", buffering=0) as handle:
                    handle.seek(1)  # The live process holds byte zero on Windows.
                    self.assertEqual(handle.read().decode().strip(), owner)
            duplicate = subprocess.run([sys.executable, *command], cwd=Path(__file__).parent,
                                       capture_output=True, timeout=15)
            self.assertEqual(duplicate.returncode, 3, duplicate.stderr)
            self.assertIn(owner.encode(), duplicate.stderr)
            with self.assertRaisesRegex(BlockingIOError, owner):
                Journal(Path(self.tmp.name) / "runner-queue", f"{runner.url}|{runner.id}|{runner.client_id}",
                        exclusive=True)

        with patch.dict(os.environ), patch.object(sys, "argv", command), \
                patch("app.services.runner_lifecycle.run_until_stopped", check):
            runner_main.main()
        for path in locks:
            self.assertEqual(path.stat().st_size, 1)

    def test_crashed_queue_owner_can_be_replaced_without_stale_identity(self):
        child = subprocess.run([sys.executable, "-c",
            "import os, sys; from app.services.runner_admission_journal import Journal; "
            "q=Journal(sys.argv[1], 'restart', exclusive=True, boot_id='a'*32); os._exit(0)",
            self.tmp.name], cwd=Path(__file__).parent, capture_output=True, timeout=15)
        self.assertEqual(child.returncode, 0, child.stderr)
        replacement = Journal(self.tmp.name, "restart", exclusive=True, boot_id="b" * 32)
        self.addCleanup(replacement.close)
        with self.assertRaisesRegex(BlockingIOError, f"pid={os.getpid()} bootId={'b' * 32}"):
            Journal(self.tmp.name, "restart", exclusive=True)

    def test_legacy_and_malformed_lock_details_remain_private(self):
        lock_path = Journal(self.tmp.name, "details").root / "owner.lock"
        lock_path.touch()
        if os.name != "nt":
            lock_path.chmod(0o644)
        holder = Journal(self.tmp.name, "details", exclusive=True)
        self.addCleanup(holder.close)
        lock_path = holder.root / "owner.lock"
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(lock_path.stat().st_mode), 0o600)
        for contents in (b"", b"private content\n", b"pid=1 bootId=" + b"a" * 32 + b"\nother"):
            with lock_path.open("r+b", buffering=0) as record:
                record.seek(1)
                record.write(contents)
                record.truncate()
            with self.assertRaisesRegex(BlockingIOError, "^Runner lock is already held$"):
                Journal(self.tmp.name, "details", exclusive=True)

    def test_registration_failure_releases_lock_and_does_not_claim_a_duplicate(self):
        fdopen = os.fdopen

        def short_write(*args, **kwargs):
            handle = Mock(wraps=fdopen(*args, **kwargs))
            handle.write.return_value = 0
            return handle

        with patch("app.services.runner_admission_journal.os.fdopen", short_write):
            with self.assertRaisesRegex(OSError, "Incomplete Runner lock registration"):
                Journal(self.tmp.name, "failed", exclusive=True)
        Journal(self.tmp.name, "failed", exclusive=True).close()

    @unittest.skipUnless(hasattr(os, "fork"), "POSIX fork inheritance")
    def test_closing_inherited_handle_leaves_parent_registration(self):
        holder = Journal(self.tmp.name, "fork", exclusive=True, boot_id="a" * 32)
        self.addCleanup(holder.close)
        child = os.fork()
        if child == 0:
            try:
                holder.close()
            except OSError:
                os._exit(1)
            os._exit(0)
        self.assertEqual(os.waitpid(child, 0)[1], 0)
        with self.assertRaisesRegex(BlockingIOError, f"pid={os.getpid()} bootId={'a' * 32}"):
            Journal(self.tmp.name, "fork", exclusive=True)

    def test_pruned_terminal_receipt_still_fences_replay_after_restart(self):
        queue = self.queue()
        item = self.submit(queue)
        queue.mark_running(item.key, {"ref": item.ref})
        queue.finish(item.key, "completed")
        with patch("app.services.runner_admission.time.time", return_value=item.finished_at + 7200):
            queue.prune()
        self.assertNotIn(item.key, queue._items)
        self.assertFalse(self.store.path(item.key).exists())
        self.assertTrue(self.store.receipt_path(item.key).exists())
        restored = self.queue()
        self.assertEqual(restored.get(item.key).state, "completed")
        self.assertEqual(restored.submit(item.key, item.ref, INTERACTIVE, "comment", {})[1], "duplicate")
        self.assertIsNone(restored.claim_next(0, 2, True))
        fresh = self.submit(restored, "next-turn", "session-next")
        self.assertGreater(fresh.sequence, item.sequence)

    def test_failed_receipt_archive_keeps_hot_durable_fence(self):
        queue = self.queue()
        item = self.submit(queue)
        queue.finish(item.key, "cancelled")
        with patch.object(self.store, "archive", side_effect=OSError("disk full")), \
                patch("app.services.runner_admission.time.time", return_value=item.finished_at + 7200):
            with self.assertRaises(OSError):
                queue.prune()
        self.assertIn(item.key, queue._items)
        self.assertEqual(self.queue().get(item.key).state, "cancelled")

    def test_legacy_terminal_pruning_preserves_sequence_before_last_queue_disappears(self):
        queue = self.queue()
        item = self.submit(queue)
        queue.finish(item.key, "completed")
        # Legacy installations persisted queue records but no sequence file.
        (self.store.root / "sequence").unlink()
        with patch("app.services.runner_admission.time.time", return_value=item.finished_at + 7200):
            self.queue().prune()
        self.assertFalse(self.store.path(item.key).exists())
        next_item = self.submit(self.queue(), "next", "other-session")
        self.assertGreater(next_item.sequence, item.sequence)

    def test_corrupt_archived_receipt_cannot_be_treated_as_new_work(self):
        queue = self.queue()
        item = self.submit(queue)
        queue.finish(item.key, "completed")
        with patch("app.services.runner_admission.time.time", return_value=item.finished_at + 7200):
            queue.prune()
        self.store.receipt_path(item.key).write_bytes(b"corrupted")
        with self.assertRaises((OSError, ValueError)):
            self.queue().submit(item.key, item.ref, INTERACTIVE, "comment", {})

    def test_deep_data_root_stays_under_windows_max_path(self):
        """LongPathsEnabled=0 machines reject paths beyond 260 characters.

        The runner mounts the journal at <dataRoot>/runner-queue/<sha256>; the
        hashed identity directory plus the temporary record name dominated the
        path length, so a deep data root (as in installer compatibility fixtures
        under a long %TEMP%) used to fail every dispatch with
        RUNNER_QUEUE_STORAGE. The temporary name must stay short enough that a
        queue root of 95 characters still fits within MAX_PATH.
        """
        base = tempfile.mkdtemp(prefix="soduwork-queue-maxpath-")
        target = 95
        if len(base) < target:
            pad = "x" * (target - len(base) - 1)  # minus the path separator
            root = os.path.join(base, pad)
            os.makedirs(root, exist_ok=True)
        else:
            root = base
        self.assertLessEqual(len(root), target)
        store = Journal(root, "deep-root-runner")
        queue = AdmissionQueue(journal=store)
        item = queue.submit("turn-one", "session", INTERACTIVE, "comment", {"text": "work"})[2]
        self.assertEqual(queue.get("turn-one").state, "queued")
        restored = AdmissionQueue(journal=Journal(root=Path(root), identity="deep-root-runner")).get("turn-one")
        self.assertIsNotNone(restored)
        self.assertEqual(restored.ref, item.ref)


class AdmissionStatusTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        from app.services import local_base
        from runner_main import Runner
        storage = self.enterContext(tempfile.TemporaryDirectory())
        with patch.object(local_base, "_data_root", return_value=storage):
            self.runner = Runner("http://127.0.0.1:1", "", "device", "runner", work_root=storage)
        self.queue = self.runner._admission
        self.addCleanup(self.queue._journal.close)

    async def test_ten_independent_local_text_turns_reach_native_launch_before_any_reply(self):
        from app.services import ai_local, runner_local_rpc
        self.runner._resource_budget.sampler = lambda: {
            "cpuCount": 8, "cpuPercent": 20, "memoryTotalBytes": 16 << 30, "memoryAvailableBytes": 8 << 30}
        self.enterContext(patch.dict(ai_local._RUNS, {}, clear=True))
        self.enterContext(patch.object(ai_local, "reclaim"))
        self.enterContext(patch("runner_main._capability_gate", return_value=None))
        self.enterContext(patch("runner_main._busy_count", return_value=0))
        all_started, release = asyncio.Event(), asyncio.Event()
        prompts = ["你好", "Create a playable arcade game", "Build an interactive offline website"]
        started = {}
        to_thread = runner_local_rpc.to_thread

        async def native_boundary(function, *args, **kwargs):
            if function is ai_local.dispatch_sync:
                started[args[1].id] = args[4]["conversationUserText"]
                if len(started) == 10:
                    all_started.set()
                await release.wait()
                return {"ok": True, "issueId": args[1].id}
            return await to_thread(function, *args, **kwargs)

        self.enterContext(patch.object(runner_local_rpc, "to_thread", native_boundary))
        try:
            receipts = await asyncio.gather(*(self.runner._local_rpc_dispatch({
                "op": "job.dispatch", "dispatchId": f"chat:{i}", "task": {"id": f"chat-{i}"},
                "ctx": {"conversationMode": "adaptive", "conversationUserText": prompts[i % len(prompts)]}
            }) for i in range(10)))
            self.assertTrue(all(receipt["ok"] for receipt in receipts), receipts)
            await asyncio.wait_for(all_started.wait(), timeout=5)
            self.assertEqual(set(started.values()), set(prompts))
            self.assertEqual(self.queue.metrics()["queueDepth"], 0)
        finally:
            release.set()
            if self.runner._admission_task:
                self.runner._admission_task.cancel()
                await asyncio.gather(self.runner._admission_task, return_exceptions=True)
            await asyncio.gather(*self.runner._admission_workers)

    def test_plain_chat_can_pass_a_busy_preparation_but_never_its_own_earlier_turn(self):
        from app.services.runner_event_scope import ingress
        def submit(key, ref, local=True, **extra):
            payload = ingress({"op": "job.comment", "text": "hello", **extra}, local=local)
            return self.queue.submit(key, ref, INTERACTIVE, "comment", payload)[2]

        def claim(active):
            return self.queue.claim_next(active, limit=1, can_start=True, local_chat_limit=3)

        first = submit("file-1", "one", localFiles=[{"filename": "one.txt"}])
        self.assertIs(claim(0), first)
        remote = submit("hub", "hub", local=False)
        second = submit("file-2", "two", localFiles=[{"filename": "two.txt"}])
        submit("followup", "two")
        plain = submit("plain", "three")
        self.assertIs(claim(1), plain)
        self.assertIsNone(claim(2))
        self.assertEqual(self.queue.wait_reason(second, 2, 1, True, local_chat_limit=3), "execution_slot")
        self.assertEqual(self.queue.wait_reason(remote, 2, 1, True, local_chat_limit=3), "execution_slot")
        self.queue.mark_running(first.key)
        self.assertIs(claim(2), second)
        submit("extra", "four")
        self.assertIsNone(claim(3))

    def test_start_budget_keeps_pressure_guards_and_configured_ceiling(self):
        healthy = ResourceSnapshot(limit=4, memory_available=8 << 30)
        self.assertEqual(healthy.local_chat_limit(3, 10), 3)
        self.assertGreaterEqual(healthy.local_chat_limit(20, 0), 10)
        self.assertEqual(ResourceSnapshot(limit=4).local_chat_limit(20, 3), 7)
        for pressure, can_start in (("busy", True), ("critical", True), ("critical", False)):
            sample = ResourceSnapshot(limit=1, pressure=pressure, can_start=can_start)
            self.assertEqual(sample.local_chat_limit(20, 10), 1)

    async def test_pressure_logs_once_while_the_same_backlog_remains_blocked(self):
        from app.services import ai_local
        self.queue.submit("dispatch:waiting", "waiting", MANUAL, "dispatch", {})
        memory_pressure = ResourceSnapshot(cpu_percent=98, memory_available=700 * 1024 ** 2,
                                           pressure="critical", can_start=False)
        with patch.object(self.runner._resource_budget, "snapshot", return_value=memory_pressure), \
                patch.object(ai_local, "reclaim"), patch.dict(ai_local._RUNS, {}, clear=True), \
                patch.object(self.runner._admission_wake, "wait", side_effect=[True, asyncio.CancelledError]), \
                self.assertLogs("runner", level="WARNING") as logged:
            with self.assertRaises(asyncio.CancelledError):
                await self.runner._admission_loop()
        self.assertEqual([r.getMessage() for r in logged.records],
                         ["admission paused: pressure=critical cpu=98.0 mem_available_mib=700 queued=1"])

    def test_budget_logs_changes_in_start_permission_under_critical_pressure(self):
        budget = self.runner._resource_budget
        sample = {"cpuPercent": 100, "memoryTotalBytes": 16 * 1024 ** 3,
                  "memoryAvailableBytes": 8 * 1024 ** 3}
        budget.sampler = lambda: sample
        with patch("app.services.runner_admission.time.monotonic", side_effect=[100, 101, 102, 103, 104]), \
                self.assertLogs("app.services.runner_admission", level="INFO") as captured:
            for available in (8 * 1024 ** 3,) * 3 + (64 * 1024 ** 2,) * 2:
                sample["memoryAvailableBytes"] = available
                budget.snapshot(force=True)
        messages = [record.getMessage() for record in captured.records]
        self.assertEqual(len(messages), 3, messages)
        for message, allowed in zip(messages, (False, True, False)):
            self.assertIn(f"pressure=critical canStart={allowed} limit=1", message)

    async def test_only_first_durable_dispatch_logs_its_ref_and_position(self):
        from app.services import dispatch_identity
        message = {"op": "job.dispatch", "dispatchId": "private-business-id", "brief": "private prompt"}
        ref = dispatch_identity.execution_ref(message["dispatchId"])
        with patch.object(self.runner, "_ensure_admission_loop"), patch("runner_main._capability_gate", return_value=None):
            with self.assertLogs("runner", level="INFO") as logged:
                first = await self.runner._job(message)
                replay = await self.runner._job(message)
        self.assertEqual([record.getMessage() for record in logged.records],
                         [f"dispatch accepted ref={ref} queuePosition=1"])
        self.assertEqual(first["data"]["queuePosition"], 1)
        self.assertTrue(replay["data"]["duplicate"])
        self.assertEqual(AdmissionQueue(journal=self.queue._journal).get("dispatch:" + ref).ref, ref)

    async def test_status_and_info_report_only_the_current_admission_gate(self):
        from app.services import ai_local
        item = self.queue.submit("dispatch:first", "first", MANUAL, "dispatch", {})[2]
        resource = ResourceSnapshot(limit=2, can_start=False)
        self.enterContext(patch.object(self.runner._resource_budget, "snapshot", return_value=resource))
        busy = self.enterContext(patch("runner_main._busy_count", return_value=0))
        self.enterContext(patch.dict(ai_local._RUNS, {}, clear=True))

        async def check(reason=None):
            for op in ("job.status", "job.info"):
                data = (await self.runner._job({"op": op, "ref": item.ref}))["data"]
                if reason is None:
                    self.assertNotIn("waitReason", data, op)
                else:
                    self.assertEqual(data.get("waitReason"), reason, op)

        await check("resource_pressure")
        resource.can_start = True
        await check()
        busy.return_value = 1  # Only the slot reserved for interactive work is free.
        await check("execution_slot")
        self.runner._outbox_blocked = True
        await check()
        self.runner._outbox_blocked = False
        ai_local._RUNS[item.ref] = {"state": "running"}
        await check()
        ai_local._RUNS.clear()
        self.queue.submit("chat", "other", INTERACTIVE, "comment", {})
        await check()
        self.queue.finish("chat", "completed")
        self.assertEqual(self.queue.claim_next(0, 2, True).key, item.key)
        resource.can_start = False
        await check()
        self.queue.finish(item.key, "completed")
        await check()


class ConcurrentCommentTests(unittest.IsolatedAsyncioTestCase):
    async def test_same_id_different_input_cannot_both_pass_async_validation(self):
        from app.services import local_base, runner_comments, runner_turn_selection
        import threading
        barrier = threading.Barrier(2, timeout=5)
        chosen = {"agentId": "codex", "modelName": "", "reasoningEffort": ""}
        machine = SimpleNamespace(_admission=AdmissionQueue(), _reap_admission=lambda: None)

        async def admit(message, **kwargs):
            _, _, item = machine._admission.submit(payload=message, **kwargs)
            return {"ok": True, "data": machine._admission.receipt(item)}

        def validate(*args):
            barrier.wait()
            return chosen

        machine._admit = admit
        message = {"ref": "race", "turnId": "same-stable-id", "text": "first", "executionSelection": chosen}
        with patch.object(runner_turn_selection, "validate", validate), \
                patch.dict(local_base._RUNS, {"race": {"cli": "codex"}}):
            results = await asyncio.gather(
                runner_comments.comment(machine, message, None),
                runner_comments.comment(machine, {**message, "text": "different"}, None))
        self.assertEqual(sum(bool(result.get("ok")) for result in results), 1, results)
        self.assertEqual([r.get("code") for r in results if not r.get("ok")], ["MESSAGE_ID_CONFLICT"])
        self.assertEqual(len(machine._admission.active_items()), 1)


class RunnerStopReceiptTests(unittest.IsolatedAsyncioTestCase):
    """A failed native stop must not acknowledge cancellation or release a lane."""

    def setUp(self):
        from runner_main import Runner
        self.tmp = tempfile.TemporaryDirectory(prefix="soduwork-stop-receipt-")
        self.addCleanup(self.tmp.cleanup)
        self.store = Journal(self.tmp.name, "stop-test")
        self.runner = object.__new__(Runner)
        self.runner._admission = AdmissionQueue(journal=self.store)
        self.runner._admission_wake = asyncio.Event()
        self.runner._admission_workers = set()
        self.runner._job = AsyncMock(return_value={"ok": True, "data": {"ref": "session"}})
        self.queue = self.runner._admission
        self.item = self.queue.submit("first", "session", INTERACTIVE, "comment", {"text": "work"})[2]
        self.queue.claim_next(0, 1, True)
        self.queue.cancel_ref("session")

    def assert_still_owned(self):
        self.assertEqual(self.item.state, "running")
        self.assertTrue(self.item.cancel_requested)
        self.assertEqual(AdmissionQueue(journal=self.store).get("first").state, "running")
        self.queue.submit("next", "session", INTERACTIVE, "comment", {"text": "next turn"})
        self.assertIsNone(self.queue.claim_next(0, 2, True), "failed stop cannot release same-session serialization")

    async def test_failed_stop_after_launch_keeps_durable_running_state(self):
        with patch("app.services.local_stream.stop_sync", return_value={"ok": False, "error": "kill denied"}):
            await self.runner._run_admitted(self.item)
        self.assert_still_owned()
        with patch("app.services.local_stream.stop_sync", return_value={"ok": True, "stopped": True}):
            await self.runner._stop_admitted(self.item)
        self.assertEqual(self.item.state, "cancelled")
        self.assertEqual(self.queue.claim_next(0, 2, True).key, "next")

    async def test_stop_exception_after_launch_does_not_destroy_worker_or_ack_cancel(self):
        with patch("app.services.local_stream.stop_sync", side_effect=OSError("control pipe unavailable")):
            await self.runner._run_admitted(self.item)
        self.assert_still_owned()
        self.assertTrue(self.runner._admission_wake.is_set())

    async def test_restart_failed_stop_keeps_same_session_fence(self):
        from app.services import ai_local
        stop = Mock(return_value={"ok": False, "error": "kill denied"})
        self.runner.concurrency_ceiling = 1
        self.runner._resource_budget = SimpleNamespace(snapshot=lambda: ResourceSnapshot(limit=1, can_start=False))
        with patch.object(ai_local, "reclaim"), patch.dict(ai_local._RUNS, {
            "session": {"state": "running", "admissionKey": "first"}}, clear=True), \
                patch("app.services.local_stream.stop_sync", stop):
            loop = asyncio.create_task(self.runner._admission_loop())
            try:
                for _ in range(100):
                    if stop.called:
                        break
                    await asyncio.sleep(0.005)
                await asyncio.sleep(0.01)
                self.assertTrue(stop.called)
                self.assertFalse(loop.done(), "a refused cancellation must not terminate admission scheduling")
                self.assert_still_owned()
            finally:
                loop.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await loop


if __name__ == "__main__":
    unittest.main()
