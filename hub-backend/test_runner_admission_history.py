"""Rejected follow-ups retain transcript and fail without transport retries."""
import json
import os
from pathlib import Path
import tempfile
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from app.services import ai_local, dispatch_identity, local_base, runner_admission as admission
from runner_main import Runner


class AdmissionHistoryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="soduwork-admission-history-")
        self.addCleanup(self.temp.cleanup)
        self.runner = object.__new__(Runner)
        self.runner._admission = admission.AdmissionQueue()
        self.queue = self.runner._admission
        self.ref = "history-after-failed-followup"
        self.store = patch.object(local_base, "_STORE", self.temp.name)
        self.store.start()
        self.addCleanup(self.store.stop)
        self.addCleanup(local_base._RUNS.pop, self.ref, None)

    def refuse(self, state="failed", operation="comment"):
        item = self.queue.submit("turn-two", self.ref, admission.INTERACTIVE, operation, {})[2]
        self.queue.finish(item.key, state, "preflight refused" if state == "failed" else "")
        return item

    def archive(self, ref=None):
        ref = ref or self.ref
        local_base._RUNS[ref] = {"cli": "codex", "cliSid": "native-acp-id", "state": "done",
            "ws": self.temp.name, "seq": 2, "segment": 1, "round": 1, "lines": [], "queue": [],
            "codexTransport": "account-acp-v1", "ended": 1, "executionStartedAt": 1730000000}
        local_base._save_meta(ref)
        target = Path(local_base._store_dir(ref), "events.jsonl")
        target.write_text('{"seq":1,"kind":"user","text":"first prompt"}\n'
                          '{"seq":2,"kind":"say","text":"saved answer"}\n', encoding="utf-8")
        local_base._RUNS.pop(ref)  # Reproduce actual process restart, not only warm memory.

    async def test_cold_lookup_only_reclaims_the_requested_execution(self):
        self.runner._dispatching_refs = set()
        self.runner.boot_id = "test-boot"
        ids = ["archived-dispatch-" + str(i) for i in range(8)]
        refs = [dispatch_identity.execution_ref(key) for key in ids]
        with patch.dict(local_base._RUNS, clear=True), patch.object(ai_local, "_STORE", self.temp.name):
            for ref in refs:
                self.archive(ref)
            for op in ("job.has", "job.session", "dispatch", "missing"):
                with (self.subTest(op=op),
                      patch.object(local_base, "_read_events", wraps=local_base._read_events) as read,
                      patch.object(local_base.local_history_tail, "restore", wraps=local_base.local_history_tail.restore) as restore,
                      patch.object(os, "scandir", wraps=os.scandir) as scan):
                    local_base._RUNS.clear()
                    ref = refs[0]
                    if op == "dispatch":
                        with patch.dict(local_base._PROFILES["pi"], {"bin": lambda: sys.executable}):
                            result = ai_local.dispatch_sync({}, SimpleNamespace(id=""), assignee={"id": "local:pi"},
                                                            ctx={"dispatchId": ids[0]})
                        self.assertTrue(result.get("duplicate"), result)
                    elif op == "missing":
                        result = await self.runner._job({"op": "job.has", "ref": dispatch_identity.execution_ref("not-in-store")})
                        self.assertFalse(result["data"]["has"])
                    else:
                        result = await self.runner._job({"op": op, "ref": ref})
                        self.assertTrue(result["data"]["has"] if op == "job.has" else result["data"]["ok"])
                    read_refs = [call.args[0] for call in read.call_args_list]
                    read_refs.extend(Path(call.args[0]).parent.name for call in restore.call_args_list)
                    self.assertEqual(read_refs, [] if op == "missing" else [ref])
                    root_scans = [call for call in scan.call_args_list if call.args == (self.temp.name,)]
                    self.assertEqual(len(root_scans), 0 if op == "missing" else 1)
            local_base._RUNS.clear()
            local_base.reclaim()
            self.assertEqual(set(local_base._RUNS), set(refs))

    async def test_missing_legacy_ref_skips_archive_enumeration(self):
        self.runner._dispatching_refs = set()
        self.runner.boot_id = "test-boot"
        self.archive()
        for operation, key in (("job.has", "has"), ("job.session", "ok")):
            with (self.subTest(operation=operation),
                  patch.object(os, "scandir", wraps=os.scandir) as scan,
                  patch.object(ai_local, "_read_events") as read):
                result = await self.runner._job({"op": operation, "ref": "Missing older session"})
                self.assertFalse(result["data"][key])
                self.assertNotIn((self.temp.name,), [call.args for call in scan.call_args_list])
                read.assert_not_called()

    def test_invalid_archive_components_skip_filesystem_probes(self):
        invalid = ["", ".", "..", "/root", "folder/child", "\x00"]
        if os.name == "nt":
            invalid += [r"folder\child", "C:local", r"\\host\share", "trailing.", "trailing ",
                        "archive:stream", "AUX.txt", "LPT1"]
        with patch.object(os.path, "isdir") as probe, patch.object(os, "scandir") as scan:
            for ref in invalid:
                with self.subTest(ref=ref):
                    self.assertIsNone(local_base.archive_directory(ref))
            probe.assert_not_called()
            scan.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "verbatim paths require Windows")
    def test_verbatim_windows_root_preserves_distinct_literal_archive_names(self):
        parent = os.path.abspath(self.temp.name)
        parent = r"\\?\UNC" + parent[1:] if parent.startswith("\\\\") else "\\\\?\\" + parent
        with (tempfile.TemporaryDirectory(dir=parent) as store,
              patch.object(local_base, "_STORE", store), patch.dict(local_base._RUNS, clear=True)):
            names = ("older", "older.", "older ")
            for name in names:
                folder = Path(store, name)
                folder.mkdir()
                (folder / "meta.json").write_text(json.dumps({"state": "done", "taskId": name}), encoding="utf-8")
            for name in names:
                with self.subTest(name=name):
                    self.assertEqual(ai_local.session_sync({}, name).get("taskId"), name)
            with patch.object(os, "scandir", wraps=os.scandir) as scan:
                for name in ("missing", r"folder\child.", "older.:stream"):
                    self.assertIsNone(local_base.archive_directory(name))
                scan.assert_not_called()
                self.assertIsNone(local_base.archive_directory("missing."))
                scan.assert_called_once_with(store)

    @unittest.skipIf(os.name == "nt", "these literal directory names require POSIX")
    def test_posix_legacy_archive_accepts_literal_windows_reserved_names(self):
        with patch.dict(local_base._RUNS, clear=True):
            for ref in ("CON.txt", "trailing.", "archive:notes", r"older\session"):
                with self.subTest(ref=ref):
                    self.archive(ref)
                    result = ai_local.session_sync({}, ref)
                    self.assertEqual(result["items"][-1]["text"], "saved answer")

    def test_case_insensitive_lookup_cannot_reclaim_the_same_archive_twice(self):
        ref = dispatch_identity.execution_ref("case-sensitive-archive-identity")
        stored = ref.upper()
        with patch.dict(local_base._RUNS, clear=True):
            self.archive(stored)
            meta = Path(self.temp.name, stored, "meta.json")
            data = json.loads(meta.read_text(encoding="utf-8"))
            data["ref"] = ref  # The snapshot predates a case-only directory rename.
            meta.write_text(json.dumps(data), encoding="utf-8")
            local_base.reclaim()
            self.assertEqual(set(local_base._RUNS), {stored})

            # A case-insensitive volume can accept the lowercase path while
            # realpath preserves the requested spelling, as on default macOS volumes.
            requested = os.path.join(os.path.realpath(self.temp.name), ref)
            isdir, realpath = os.path.isdir, os.path.realpath
            with (patch.object(os.path, "isdir", side_effect=lambda path: path == requested or isdir(path)),
                  patch.object(os.path, "realpath", side_effect=lambda path, **kw:
                               requested if path == requested else realpath(path, **kw)),
                  patch.object(local_base, "_reclaim_missing") as recover):
                self.assertIsNone(local_base.archive_directory(ref))
                self.assertIsNone(local_base.rehydrate(ref))
                recover.assert_not_called()

    def test_legacy_history_without_metadata_requires_an_exact_archive_name(self):
        archive = Path(self.temp.name, "Older session")
        archive.mkdir()
        (archive / "events.jsonl").write_text('{"seq":1,"kind":"say","text":"saved"}\n', encoding="utf-8")
        saved = ai_local.session_sync({}, archive.name)
        self.assertEqual([row["text"] for row in saved["items"]], ["saved"])
        with patch.object(ai_local, "_read_events") as read, patch.object(local_base, "_reclaim_missing") as recover:
            for ref in (archive.name.lower(), ".", "..", "nested/child", r"nested\child", "C:child"):
                with self.subTest(ref=ref):
                    self.assertFalse(ai_local.session_sync({}, ref)["ok"])
            read.assert_not_called()
            recover.assert_not_called()

    def test_redispatch_never_writes_an_archive_it_cannot_reclaim(self):
        for state in ("refused-with-meta", "refused-empty", "damaged-meta", "non-object-meta", "events-only"):
            with self.subTest(state=state):
                key = "dispatch-" + state
                ref = dispatch_identity.execution_ref(key)
                folder = Path(self.temp.name, ref)
                if state == "refused-with-meta":
                    self.archive(ref)
                else:
                    folder.mkdir()
                if state == "damaged-meta":
                    (folder / "meta.json").write_bytes(b"{")
                if state == "non-object-meta":
                    (folder / "meta.json").write_bytes(b"[]")
                if state == "events-only":
                    (folder / "events.jsonl").write_bytes(b'{"seq": 1}\n')
                before = {p.name: p.read_bytes() for p in folder.iterdir()}
                resolver = local_base.archive_directory
                with (patch.dict(local_base._PROFILES["pi"], {"bin": lambda: sys.executable}),
                      patch.object(local_base, "archive_directory", lambda r: None if state.startswith("refused") else resolver(r)),
                      patch.object(ai_local, "_spawn") as spawn,
                      patch.object(ai_local, "_stage_inputs", return_value=[]) as stage):
                    result = ai_local.dispatch_sync({}, SimpleNamespace(id="task", title="fixture"),
                        assignee={"id": "local:pi"}, ctx={"dispatchId": key, "workDir": self.temp.name})
                self.assertEqual(result.get("code"), "EXECUTION_ARCHIVE_UNAVAILABLE", result)
                stage.assert_not_called()
                spawn.assert_not_called()
                self.assertNotIn(ref, local_base._RUNS)
                self.assertEqual({p.name: p.read_bytes() for p in folder.iterdir()}, before)

    def test_exact_archive_link_uses_the_same_receipt_as_startup(self):
        key = "dispatch-archive-link"
        ref = dispatch_identity.execution_ref(key)
        link = Path(self.temp.name, ref)
        with (tempfile.TemporaryDirectory() as target, patch.dict(local_base._RUNS, clear=True),
              patch.dict(local_base._PROFILES["pi"], {"bin": lambda: sys.executable}),
              patch.object(ai_local, "_spawn") as spawn):
            try:
                link.symlink_to(target, target_is_directory=True)
            except OSError as exc:
                self.skipTest(f"directory symlink unavailable: {exc}")
            self.addCleanup(link.unlink)
            def dispatch():
                return ai_local.dispatch_sync({}, SimpleNamespace(id="task"),
                    assignee={"id": "local:pi"}, ctx={"dispatchId": key, "workDir": self.temp.name})
            self.assertEqual(dispatch().get("code"), "EXECUTION_ARCHIVE_UNAVAILABLE")
            self.assertEqual(list(Path(target).iterdir()), [])
            event = {"seq": 1, "kind": "say", "text": "previous reply"}
            history = Path(target, "events.jsonl")
            original = (json.dumps(event) + "\n").encode("utf-8")
            history.write_bytes(original)
            self.assertEqual(ai_local.session_sync({}, ref)["items"], [event])
            self.assertEqual(dispatch().get("code"), "EXECUTION_ARCHIVE_UNAVAILABLE")
            self.assertEqual(history.read_bytes(), original)
            meta = Path(target, "meta.json")
            contents = b'{"cli":"pi","state":"done","taskId":"task"}'
            meta.write_bytes(contents)
            receipt = dispatch()
            self.assertTrue(receipt.get("duplicate"), receipt)
            local_base._RUNS.clear()
            local_base.reclaim()
            self.assertEqual(dispatch(), receipt)
            self.assertEqual(meta.read_bytes(), contents)
            spawn.assert_not_called()

    def test_preflight_staging_can_still_be_retried(self):
        key = "dispatch-preflight"
        ref = dispatch_identity.execution_ref(key)
        folder = Path(self.temp.name, ref)
        folder.mkdir()
        (folder / "inputs").mkdir()
        (folder / "preflight.txt").write_text("prepared", encoding="utf-8")
        self.assertIsNone(ai_local._existing_dispatch_receipt(ref, SimpleNamespace(id="task"),
                                                              "pi", local_base._PROFILES["pi"], None))

    async def test_failed_followup_rehydrates_history_and_reports_terminal_outcome(self):
        self.archive()
        item = self.refuse()
        result = await self.runner._job({"op": "job.session", "ref": self.ref, "since": 0})
        data = result["data"]
        self.assertTrue(result["ok"] and data["ok"])
        self.assertEqual(data["status"], "failed")
        self.assertEqual(data["error"], "preflight refused")
        self.assertEqual([row["text"] for row in data["items"]], ["first prompt", "saved answer"])
        self.assertEqual(data["last"], 2)
        self.assertFalse(data["canStop"])
        self.assertEqual(data.get("executionStartedAt"), 0, "old turn history is not this turn's launch")
        self.assertEqual(self.queue.get(item.key).state, "failed")
        self.assertIsNone(self.queue.claim_next(0, 1, True), "reading history must never replay rejected work")
        next_page = await self.runner._job({"op": "job.session", "ref": self.ref, "since": 1})
        self.assertEqual([row["seq"] for row in next_page["data"]["items"]], [2])

    async def test_cancelled_followup_retains_history_without_changing_stop_outcome(self):
        self.archive()
        self.refuse("cancelled")
        result = await self.runner._job({"op": "job.session", "ref": self.ref})
        self.assertEqual(result["data"]["status"], "cancelled")
        self.assertEqual(len(result["data"]["items"]), 2)
        self.assertTrue(result["data"]["ok"])
        self.assertEqual(result["data"].get("executionStartedAt"), 0)

    async def test_failed_followup_native_history_keeps_local_model_metadata_private(self):
        self.archive()
        run = local_base.rehydrate(self.ref)
        run.update(model="private-wire", modelLocalOnly=True,
                   tokens={"input": 99}, usage={"input": 99},
                   usageReceipts=[{"localOnly": True, "reportable": False, "usage": {"input": 99}}])
        self.refuse()
        remote = await self.runner._job({"op": "job.session", "ref": self.ref})
        self.assertEqual(remote["data"]["model"], "")
        self.assertEqual(remote["data"]["activeExecutionSelection"]["modelName"], "")
        self.assertEqual(remote["data"]["tokens"], {})
        self.assertEqual(remote["data"]["usage"], {})
        self.assertEqual([row["text"] for row in remote["data"]["items"]], ["first prompt", "saved answer"])
        local = await self.runner._job({"op": "job.session", "ref": self.ref, "_localParent": True})
        self.assertEqual(local["data"]["model"], "private-wire")

    async def test_queued_and_preparing_followup_never_expose_the_previous_launch(self):
        self.archive()
        item = self.queue.submit("turn-two", self.ref, admission.INTERACTIVE, "comment", {})[2]
        for state in ("queued", "starting"):
            item.state = state
            if state == "starting":
                item.started_at = item.accepted_at + 5
            result = await self.runner._job({"op": "job.session", "ref": self.ref})
            self.assertEqual(result["data"].get("executionStartedAt"), 0, state)
            self.assertEqual(result["data"].get("queueAcceptedAt"), item.accepted_at)
            self.assertEqual(result["data"].get("startupWaitSince"), item.started_at)

    async def test_refused_followup_cannot_reuse_a_warm_previous_turn_start_marker(self):
        for state in ("failed", "cancelled"):
            with self.subTest(state=state):
                self.archive()
                previous = local_base.rehydrate(self.ref)
                self.assertEqual(previous["executionStartedAt"], 1730000000)
                self.runner._admission = self.queue = admission.AdmissionQueue()
                self.refuse(state)
                result = await self.runner._job({"op": "job.session", "ref": self.ref})
                self.assertEqual(result["data"].get("executionStartedAt"), 0)

    async def test_native_new_round_clears_launch_before_preparation_and_spawn(self):
        from app.services import local_stream
        row = {"cli": "qwen", "cliSid": "old-session", "state": "done", "ws": self.temp.name,
            "cfg": {}, "queue": [], "round": 1, "seq": 2, "mode": "work", "lines": [],
            "executionStartedAt": 1730000000}
        local_base._RUNS[self.ref] = row
        seen = []
        def resolve_executable():
            seen.append(row["executionStartedAt"])
            return sys.executable
        with patch.dict(local_base._PROFILES["qwen"], {"bin": resolve_executable}), \
                patch.object(local_stream, "_spawn") as spawn:
            result = local_stream.comment_sync({}, self.ref, "new requirement")
        self.assertTrue(result["ok"], result)
        self.assertEqual(seen, [0], "heartbeat may read the running row before spawn")
        self.assertEqual(row["executionStartedAt"], 0)
        spawn.assert_called_once()

    async def test_failed_initial_dispatch_returns_successful_terminal_snapshot(self):
        self.refuse(operation="dispatch")
        with patch.object(ai_local, "session_sync") as native:
            result = await self.runner._job({"op": "job.session", "ref": self.ref})
        native.assert_not_called()
        self.assertTrue(result["data"]["ok"])
        self.assertEqual(result["data"]["status"], "failed")
        self.assertEqual(result["data"]["items"], [])


if __name__ == "__main__":
    unittest.main()
