"""Cold native journals retain their cursor without loading an entire archive."""
import io
import json
import os
import tempfile
import tracemalloc
import unittest
from pathlib import Path
from unittest.mock import patch

from app.services import (
    ai_local,
    dialogue_delivery,
    local_base,
    local_ctx,
    local_dialogue_outcome,
    local_event_projection,
    local_history_tail,
    local_spool,
    local_stream,
)


class RunnerReclaimTailTests(unittest.TestCase):
    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory(prefix="soduwork-reclaim-tail-"))
        self.enterContext(patch.object(local_base, "_STORE", self.tmp))
        self.enterContext(patch.object(ai_local, "_STORE", self.tmp))
        self.enterContext(patch.dict(local_base._RUNS, clear=True))

    def journal(self, ref, **values):
        folder = Path(self.tmp, ref)
        folder.mkdir()
        meta = {"cli": "qwen", "state": "done", "seq": 1, "segment": 1, "round": 1, "ws": self.tmp}
        (folder / "meta.json").write_text(json.dumps({**meta, **values}), encoding="utf-8")
        return folder / "events.jsonl"

    def test_idle_history_is_compact_and_only_requested_pages_are_decoded(self):
        rows = [{"seq": n, "kind": "say", "text": f"测试 {n}", "tool": {"args": ["x" * 200]}}
                for n in range(1, 1025)]
        payload = b"".join(json.dumps(row).encode() + b"\n" for row in rows)
        for destination in ("local", "hub"):
            self.journal(destination, seq=len(rows), eventDestination=destination).write_bytes(payload)
        local_base.reclaim()
        for ref in ("local", "hub"):
            with self.subTest(ref=ref):
                tail = local_base._RUNS[ref]["lines"]
                self.assertIsInstance(tail, local_history_tail.PackedTail)
                self.assertLess(sum(map(len, tail.pages)), len(payload) // 4)
                self.assertEqual(tail[-3:], rows[-3:])
                self.assertEqual(list(reversed(tail)), rows[::-1])
                with patch.object(json, "loads", wraps=json.loads) as decode:
                    ai_local.console_list_sync({})
                    self.assertEqual(decode.call_count, 0)
                    page = ai_local.session_sync({"historyRead": True}, ref, since=509, limit=5)
                    self.assertEqual(page["items"], rows[509:514])
                    self.assertLessEqual(decode.call_count, 2)
                self.assertIs(local_base._RUNS[ref]["lines"], tail)
                local_base._record_event(ref, {"kind": "user", "text": "continue"})
                self.assertEqual(len(tail), 1024)
                self.assertEqual(ai_local.session_sync({}, ref, since=1023)["last"], 1025)
                self.assertTrue(Path(self.tmp, ref, "events.jsonl").read_bytes().startswith(payload))

    def test_packed_page_preserves_deferred_evidence_and_rejects_changed_bytes(self):
        path = self.journal("mixed", seq=256)
        rows = [{"seq": n, "kind": "say", "text": str(n)} for n in range(1, 257)]
        rows[128]["text"] = "large" * 3000
        payload = b"".join(json.dumps(row).encode() + b"\n" for row in rows)
        path.write_bytes(payload)
        with patch.object(local_history_tail, "CACHE_BYTES", 8192):
            local_base.reclaim()
        tail = local_base._RUNS["mixed"]["lines"]
        self.assertIsInstance(tail, local_history_tail.PackedTail)
        self.assertIsInstance(tail[128], local_history_tail.DeferredEvent)
        self.assertEqual(ai_local.session_sync({}, "mixed", 127, 3)["items"], rows[127:130])
        path.write_bytes(payload.replace(b"large", b"other", 1))
        self.assertFalse(ai_local.session_sync({"historyRead": True}, "mixed", 128, 1)["ok"])

    def test_compaction_skips_live_turns_and_cannot_replace_a_concurrent_append(self):
        rows = [{"seq": n, "text": "test"} for n in range(1, 257)]
        run = local_base._RUNS["race"] = {"seq": len(rows), "state": "running", "lines": rows}
        local_base.compact_settled_tail()
        self.assertIs(run["lines"], rows)
        run["state"] = "done"
        compact = local_history_tail.compact

        def resume(snapshot):
            local_base._record_event("race", {"kind": "user", "text": "follow-up"})
            return compact(snapshot)

        with patch.object(local_history_tail, "compact", side_effect=resume):
            local_base.compact_settled_tail()
        self.assertIs(run["lines"], rows)
        local_base.compact_settled_tail()
        self.assertIsInstance(run["lines"], local_history_tail.PackedTail)
        self.assertEqual(run["lines"][-1]["text"], "follow-up")

    def test_archived_followup_keeps_public_badge_and_attachment_after_cold_reclaim(self):
        ref = "archived-badge"
        archive = self.journal(ref)
        archive.write_bytes(b'{"seq":1,"kind":"user","text":"original"}\n')
        icon = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAw"
                "CAAAAC0lEQVR42mP8/x8AAwMCAO+jxqkAAAAASUVORK5CYII=")
        plugin = {"pluginId": "notes", "name": "Notes", "icon": icon}
        attachment = {"name": "notes.png", "path": "/work/notes.png", "contentType": "image/png", "size": 64}
        saved = local_stream.record_user_sync(ref, "check the note", [{**attachment, "data": b"private"}],
                                              [{**plugin, "grant": "private"}], submission_id="turn-2")
        self.assertTrue(saved["ok"])
        raw = archive.read_bytes()
        self.assertNotIn(b"private", raw)
        local_base._RUNS.pop(ref)
        with patch.object(local_history_tail, "CACHE_BYTES", 128):
            page = ai_local.session_sync({"historyRead": True}, ref, since=1)
        self.assertIsInstance(local_base._RUNS[ref]["lines"][-1], local_history_tail.DeferredEvent)
        self.assertEqual(page["items"], [saved["item"]])
        item = page["items"][0]
        self.assertEqual((item["seq"], item["submissionId"]), (2, "turn-2"))
        self.assertEqual(item["plugins"], [{**plugin, "version": "", "scopeLabel": ""}])
        self.assertEqual(item["attachments"], [{"name": "notes.png", "path": "/work/notes.png", "type": "image/png", "size": 64}])
        self.assertEqual(archive.read_bytes(), raw)

    def test_appended_journal_preserves_current_file_request_on_cold_resume(self):
        ref = "resumed-delivery"
        archive = self.journal(ref, seq=2, turnStartSeq=2, conversationMode="adaptive")
        archive.write_bytes(b'{"seq":1,"kind":"say","text":"Previous reply"}\n')
        with archive.open("ab") as stream:
            stream.write('{"seq":2,"kind":"user","text":"画一个小狗"}\n'.encode())
        # An older mtime also exercises Windows' separate pathname and handle
        # timestamp semantics when both writes happened in the same clock tick.
        os.utime(archive, (1600000000, 1600000000))
        local_base.reclaim()
        run = local_base._RUNS[ref]
        self.assertEqual(dialogue_delivery.requested(run), "image")
        self.assertTrue(local_stream.record_user_sync(ref, "What style did you use?")["ok"])
        self.assertEqual(run["seq"], 3)
        self.assertEqual(dialogue_delivery.requested({**run, "turnStartSeq": 3}), "")

    def test_giant_tool_payload_has_bounded_startup_and_does_not_hide_adjacent_cursors(self):
        path = self.journal("big")
        with path.open("wb") as stream:
            stream.write(b'{"seq":1,"kind":"user","text":"original"}\n{"kind":"out","text":"')
            block = b"x" * 1024**2
            for _ in range(129):
                stream.write(block)
            stream.write(b'","seq":2}\n{"seq":3,"kind":"say","text":"after tool"}\n')
        tracemalloc.start()
        try:
            local_base.reclaim()
            tail = local_base._RUNS["big"]
            self.assertEqual((tail["seq"], [e["seq"] for e in tail["lines"]]), (3, [1, 2, 3]))
            self.assertEqual(ai_local.session_sync({"historyRead": True}, "big", since=2)["items"][0]["text"], "after tool")
            self.assertLess(tracemalloc.get_traced_memory()[1], 16 * 1024**2)
        finally:
            tracemalloc.stop()
        self.assertEqual(local_base._record_event("big", {"kind": "say", "text": "next"})["seq"], 4)

    def test_valid_large_final_row_keeps_cursor_and_active_spool_offsets_after_a_restart(self):
        for active in (False, True):
            with self.subTest(active=active):
                ref = 'valid-' + str(active)
                path = self.journal(ref, state="running" if active else "done", stream={"id": "spool", "offsets": {}},
                                    admissionKey="dispatch:example", turnStartSeq=1)
                with path.open("wb") as stream:
                    stream.write(b'{"seq":1,"kind":"user","text":"first"}\n{"kind":"say","text":"')
                    stream.write(b'w' * (3 * 1024**2))
                    stream.write(b'","seq":2,"_streamId":"spool","_stream":"out","_streamEnd":99,'
                                 b'"_terminal":{"turnCompleted":true}}\n')
                with patch.object(local_spool, "recoverable", return_value=True), patch.object(local_stream, "_recover_stream") as resume:
                    local_base.reclaim()
                run = local_base._RUNS[ref]
                self.assertEqual(run["seq"], 2)
                self.assertEqual(run["stream"]["offsets"], {"out": 99})
                self.assertTrue(run["terminal"]["turnCompleted"])
                self.assertEqual(resume.call_count, int(active))
                self.assertIsInstance(run["lines"][-1], local_history_tail.DeferredEvent)
                self.assertTrue(local_dialogue_outcome.interactive(run))
                self.assertEqual(local_dialogue_outcome.failure(run, {}), {})
                self.assertEqual(local_dialogue_outcome.failure({**run, "conversationMode": "adaptive"}, {}), {})
                self.assertEqual(len(ai_local.comments_sync({}, ref)["items"][-1]["body"]), 3 * 1024**2)
                page = ai_local.session_sync({"historyRead": True}, ref, since=1)
                self.assertTrue(page["ok"])
                self.assertEqual(len(page["items"][0]["text"]), 3 * 1024**2)
                self.assertEqual(local_base._record_event(ref, {"kind": "say", "text": "next"})["seq"], 3)

    def test_current_spool_checkpoint_survives_cache_eviction_across_many_events(self):
        path = self.journal("many", state="running", stream={"id": "new", "offsets": {}}, turnStartSeq=2)
        with path.open("wb") as stream:
            for i in range(1, 12001):
                row = {"seq": i, "kind": "say", "text": "x" * 600}
                if i in (1, 2, 3):
                    row.update(_stream="out", _streamId="old" if i == 2 else "new", _streamEnd=314 if i == 3 else 999)
                stream.write(json.dumps(row).encode() + b"\n")
        with patch.object(local_spool, "recoverable", return_value=True), patch.object(local_stream, "_recover_stream") as resume:
            local_base.reclaim()
        resume.assert_called_once_with("many")
        run = local_base._RUNS["many"]
        self.assertEqual(run["stream"]["offsets"], {"out": 314})
        self.assertEqual(run["seq"], 12000)
        self.assertGreater(run["lines"][0]["seq"], 3)
        self.assertLessEqual(len(run["lines"]), local_base._MEM_LINES)
        self.assertEqual(ai_local.session_sync({"historyRead": True}, "many", since=1, limit=2)["last"], 3)

    def test_unproven_active_record_never_replays_or_appends_and_other_refs_still_start(self):
        broken = self.journal("broken", state="running", stream={"id": "active", "offsets": {"out": 2}})
        other = self.journal("other")
        other.write_bytes(b'{"seq":1,"kind":"user","text":"healthy"}\n')
        badmeta = self.journal("invalid", round="broken")
        badmeta.write_bytes(b"{}\n")
        for bad in (b'{"seq":1}', b'{"seq":1}\n{"seq":3}\n', b'{"seq":1,"text":"' + b'x' * 1024 + b'","seq":2}\n'):
            with self.subTest(length=len(bad)), patch.dict(local_base._RUNS, clear=True), \
                    patch.object(local_history_tail, "CACHE_BYTES", 256), patch.object(local_history_tail, "CHUNK", 128), \
                    patch.object(local_stream, "_recover_stream") as resume:
                broken.write_bytes(bad)
                prior = broken.with_name("meta.json").read_bytes()
                local_base.reclaim()
                self.assertTrue(local_base._RUNS["broken"]["_historyReclaimBlocked"])
                self.assertEqual(ai_local.session_sync({"historyRead": True}, "broken")["code"], "NATIVE_HISTORY_UNAVAILABLE")
                self.assertFalse(local_stream.comment_sync({}, "broken", "Must not start")["ok"])
                self.assertFalse(local_stream.record_user_sync("broken", "Must not append")["ok"])
                self.assertEqual(broken.read_bytes(), bad)
                self.assertEqual(broken.with_name("meta.json").read_bytes(), prior)
                resume.assert_not_called()
                self.assertEqual(local_base._RUNS["other"]["seq"], 1)

    def test_physical_size_above_complete_limit_preserves_valid_compact_row(self):
        ref = "padded"
        path = self.journal(ref, seq=0, state="running", stream={"id": "active", "offsets": {}})
        with path.open("wb") as archive:
            archive.write(b'{"seq":1,"text":')
            whitespace = b' ' * 1024**2
            for _ in range(128):
                archive.write(whitespace)
            archive.write(b'"\\u4fdd\\u5b58","_stream":"out","_streamEnd":79,"_streamId":"active"}\n')
        self.assertGreater(path.stat().st_size, 128 * 1024**2)
        with patch.object(local_spool, "recoverable", return_value=True), patch.object(local_stream, "_recover_stream") as resume:
            local_base.reclaim()
        resume.assert_called_once_with(ref)
        self.assertEqual(local_base._RUNS[ref]["stream"]["offsets"]["out"], 79)
        self.assertEqual(local_base._RUNS[ref]["seq"], 1)
        # The complete-read size policy belongs to the desktop. The normal
        # Runner RPC keeps its original response, including the complete text.
        self.assertEqual(ai_local.session_sync({"historyRead": True}, ref)["items"][0]["text"], "保存")
        self.assertEqual(local_base._record_event(ref, {"kind": "say", "text": "next"})["seq"], 2)

    def test_projection_matches_standard_json_at_every_kind_of_chunk_boundary(self):
        class Split(io.BytesIO):
            def read(self, size=-1):
                return super().read(min(size, width))
        record = {"\u8ddf\n": [{"seq": 92, "_terminal": {"_streamEnd": 50}}], "seq": 17, "kind": "say",
                  "_terminal": {"nested": [{"\u8fdb": [True, None, False, "🍵\n\\\"\t", -1.23e-7]}]},
                  "_streamEnd": 99, "_streamId": "\\u8ddf不", "admissionKey": "dispatch:fixture"}
        for ascii_only in (True, False):
            raw = json.dumps(record, ensure_ascii=ascii_only).encode() + b'\n'
            expected = {key: value for key, value in json.loads(raw).items() if key in local_event_projection.FIELDS}
            for width in (1, 2, 5, 7, 16, len(raw)):
                with self.subTest(ascii_only=ascii_only, width=width):
                    self.assertEqual(local_event_projection.read(Split(raw), 0, len(raw)), expected)
        for raw in (b'{"seq":1,"s\\u0065q":2}', b'{"seq":5,"x":"\\q"}', b'{"seq":1,"x":[0,]}',
                    b'{"seq":0,"x":true}{}', b'{"seq":1,"x":"\xff"}', b'{"seq":2,"x":"\\u0f"}',
                    b'{"seq":3,"x":{1:2}}', b'{"seq":1,"x":"\t"}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                local_event_projection.read(Split(raw), 0, len(raw))

    def test_unconfirmed_launch_tree_and_invalid_journal_block_all_feedback_paths(self):
        ref = "unconfirmed-cleanup"
        broken = self.journal(ref, state="running", pid=42000, failureKind=local_base._LAUNCH_TREE_UNCONFIRMED)
        data = b'{"seq":1}\n{"seq":3}\n'
        broken.write_bytes(data)
        with patch.object(local_stream, "_spawn") as spawn, patch.object(local_stream, "_kill_pid_tree") as kill:
            self.assertEqual(local_base.reclaim(), {"live": 1, "ended": 0})
            run = local_base._RUNS[ref]
            self.assertEqual(run["failureKind"], local_base._LAUNCH_TREE_UNCONFIRMED)
            self.assertFalse(local_stream.record_user_sync(ref, "Must not append")["ok"])
            self.assertFalse(local_stream.comment_sync({}, ref, "Must not queue")["ok"])
            self.assertFalse(local_ctx.prepare_resume(ref, "Must not resume", {})["ok"])
            self.assertEqual(run["queue"], [])
            spawn.assert_not_called()
            kill.assert_not_called()
            self.assertEqual(broken.read_bytes(), data)

    def test_replacement_or_append_while_reclaiming_never_acknowledges_a_duplicate_cursor(self):
        for change in ("replace", "append"):
            with self.subTest(change=change):
                path = self.journal(change, seq=1)
                initial = b'{"seq":1}\n{"seq":2}\n'
                changed = initial + b'{"seq":3}\n'
                path.write_bytes(initial)
                checkpoint = local_base._restore_stream_checkpoint
                def concurrent_update(run, events, checkpoint=checkpoint, change=change, path=path, changed=changed):
                    checkpoint(run, events)
                    if events[-1]["seq"] == 2:
                        if change == "replace":
                            replacement = path.with_suffix(".new")
                            replacement.write_bytes(changed)
                            try:
                                os.replace(replacement, path)
                            except PermissionError:
                                # Some Windows volumes forbid replacing a reader's open
                                # handle. An in-place update still exercises its stamp.
                                if os.name != "nt":
                                    raise
                                with path.open("ab") as archive:
                                    archive.write(b'{"seq":3}\n')
                        else:
                            with path.open("ab") as archive:
                                archive.write(b'{"seq":3}\n')
                with patch.object(local_base, "_restore_stream_checkpoint", concurrent_update):
                    local_base.reclaim()
                self.assertTrue(local_base._RUNS[change]["_historyReclaimBlocked"])
                self.assertFalse(local_stream.record_user_sync(change, "Should not append")["ok"])
                self.assertEqual(path.read_bytes(), changed)

    def test_lazy_event_revalidates_exact_bytes_and_allows_later_native_appends(self):
        ref = "reclaimed"
        path = self.journal(ref)
        with path.open("wb") as stream:
            stream.write(b'{"seq":1,"kind":"say","text":"')
            stream.write(b'z' * (3 * 1024**2))
            stream.write(b'"}\n')
        local_base.reclaim()
        event = local_base._RUNS[ref]["lines"][0]
        self.assertIsInstance(event, local_history_tail.DeferredEvent)
        local_base._record_event(ref, {"kind": "user", "text": "follow-up"})
        self.assertEqual(len(event["text"]), 3 * 1024**2)
        with path.open("r+b") as stream:
            stream.seek(80)
            stream.write(b"y")
        page = ai_local.session_sync({"historyRead": True}, ref)
        self.assertFalse(page["ok"])
        self.assertEqual(page["items"], [])

    def test_revoked_host_is_settled_once_without_advancing_an_unproven_journal(self):
        for immediate in (True, False):
            with self.subTest(immediate=immediate):
                ref = "revoked-" + str(immediate)
                pid = 31000
                path = self.journal(ref, state="running", pid=pid, accessPolicy={"mode": "standard"},
                                    futureMetadata={"untouched": True}, stream={"offsets": {"out": 91}})
                broken = b'{"seq":1}\n{"seq":3}\n'
                path.write_bytes(broken)
                meta = path.with_name("meta.json")
                original = json.loads(meta.read_bytes())
                with patch.object(local_stream, "_kill_pid_tree", return_value=immediate) as stop, \
                        patch.object(local_stream, "_pid_alive", return_value=False), \
                        patch.object(local_base.time, "sleep"), \
                        patch.object(local_base.threading.Thread, "start", lambda watcher: watcher.run()):
                    local_base.reclaim()
                    saved = json.loads(meta.read_bytes())
                    self.assertEqual(saved["state"], "interrupted")
                    self.assertEqual(saved["pid"], 0)
                    self.assertFalse(saved["detached"])
                    self.assertEqual({k: v for k, v in saved.items() if k not in ("state", "ended", "detached", "pid")},
                                     {k: v for k, v in original.items() if k not in ("state", "ended", "detached", "pid")})
                    local_base._RUNS.pop(ref)
                    local_base.reclaim()
                    stop.assert_called_once_with(pid)
                    self.assertFalse(local_stream.record_user_sync(ref, "No new events")["ok"])
                    self.assertEqual(path.read_bytes(), broken)
