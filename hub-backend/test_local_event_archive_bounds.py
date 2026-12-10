"""Real event archives stay bounded during history paging and restart recovery."""
import json
import os
from collections import deque
from pathlib import Path
import tempfile
import tracemalloc
import unittest
from unittest.mock import Mock, patch

from app.services import ai_local, local_base


class LocalEventArchiveBoundsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="soduwork-event-archive-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.ref = "bounded-history-fixture"
        for module in (local_base, ai_local):
            store = patch.object(module, "_STORE", str(self.root))
            store.start()
            self.addCleanup(store.stop)
        runs = patch.dict(local_base._RUNS, clear=True)
        runs.start()
        self.addCleanup(runs.stop)
        self.directory = self.root / self.ref
        self.directory.mkdir()
        self.events = self.directory / "events.jsonl"

    def _metadata(self, **extra):
        values = {"cli": "pi", "state": "done", "seq": 1, "segment": 1,
                  "round": 1, "taskId": "archived-task", "ws": str(self.root),
                  "eventDestination": "hub", **extra}
        (self.directory / "meta.json").write_text(json.dumps(values), encoding="utf-8")
        return values

    def test_session_history_stops_decoding_when_the_requested_page_is_full(self):
        rows = [{"seq": number, "kind": "say", "text": f"message {number}"}
                for number in range(1, 501)]
        self.events.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        local_base._RUNS[self.ref] = {**self._metadata(seq=500), "lines": rows[-4:]}
        for since, limit in ((0, 5), (5, 7), (490, 20)):
            with self.subTest(since=since, limit=limit), \
                    patch.object(local_base.json, "loads", wraps=json.loads) as decode:
                page = ai_local.session_sync({}, self.ref, since, limit)
                self.assertEqual(page["items"], rows[since:since + limit])
                self.assertEqual(page["last"], min(since + limit, 500))
                self.assertEqual(page["seq"], 500)
                self.assertLessEqual(decode.call_count, min(since + limit, 500))

    def test_reclaim_retains_only_the_existing_memory_tail_and_checkpoint(self):
        total = 12_000
        with self.events.open("w", encoding="utf-8") as handle:
            for number in range(1, total + 1):
                row = {"seq": number, "kind": "say", "text": "x" * 1024,
                       "_stream": "out", "_streamEnd": number * 17}
                if number == total:
                    row["_terminal"] = {"pending": "retained partial"}
                handle.write(json.dumps(row) + "\n")
                if number % 1000 == 0:
                    handle.write("\nnot valid json\n")
        self._metadata(stream={"offsets": {"out": 17}})
        tracemalloc.start()
        try:
            self.assertEqual(local_base.reclaim(), {"live": 0, "ended": 0})
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        run = local_base._RUNS[self.ref]
        self.assertLess(peak, self.events.stat().st_size)
        self.assertEqual(len(run["lines"]), local_base._MEM_LINES)
        self.assertEqual([row["seq"] for row in run["lines"]],
                         list(range(total - local_base._MEM_LINES + 1, total + 1)))
        self.assertEqual(run["seq"], total)
        self.assertEqual(run["stream"]["offsets"], {"out": total * 17})
        self.assertEqual(run["terminal"], {"pending": "retained partial"})
        page = ai_local.session_sync({}, self.ref, total - 2, 10)
        self.assertEqual([row["seq"] for row in page["items"]], [total - 1, total])
        self.assertEqual(page["last"], total)
        self.assertEqual(page["status"], "done")

    def test_blank_and_bad_json_lines_do_not_consume_page_capacity(self):
        rows = [{"seq": number, "kind": "say", "text": str(number)} for number in range(1, 5)]
        self.events.write_text("\ninvalid json\n" + "\n\n".join(json.dumps(row) for row in rows)
                               + "\n{unfinished", encoding="utf-8")
        self.assertEqual(local_base._read_events(self.ref, 1, 2), rows[1:3])
        self.assertEqual(local_base._read_events(self.ref, 3, 20), rows[3:])
        self.assertEqual(local_base._read_events(self.ref, 4, 20), [])
        self._metadata()
        local_base.reclaim()
        self.assertEqual(local_base._RUNS[self.ref]["lines"], rows)

    def test_unchanged_archive_reclaim_seeks_to_validated_tail(self):
        total = 10_000
        with self.events.open("w", encoding="utf-8") as stream:
            for n in range(1, total + 1):
                stream.write(json.dumps({"seq": n, "_stream": "out", "_streamEnd": n}) + "\n")
        self._metadata(stream={"offsets": {"out": 0}})
        local_base.reclaim()
        local_base._RUNS.clear()
        starts = []
        events_after = local_base._events_after

        def record_start(stream, since):
            starts.append(stream.tell())
            return events_after(stream, since)

        with patch.object(local_base, "_events_after", side_effect=record_start), \
                patch.object(local_base.json, "loads", wraps=json.loads) as decode:
            local_base.reclaim()
        self.assertEqual(len(starts), 1)
        self.assertGreater(starts[0], self.events.stat().st_size // 2)
        self.assertLessEqual(decode.call_count, local_base._MEM_LINES + 127 + 2)  # cache + meta
        run = local_base._RUNS[self.ref]
        self.assertEqual([row["seq"] for row in run["lines"]], list(range(6001, total + 1)))
        self.assertEqual(run["stream"]["offsets"], {"out": total})

    def test_cached_tail_preserves_filter_file_order_and_large_utf8_records(self):
        rows = [{"seq": 1 if n % 3 else 20 - n % 7, "n": n,
                 "text": "中文🌱" * (25_000 if n == 897 else 1)} for n in range(900)]
        blob = "\r\n".join("\u3000" + json.dumps(row, ensure_ascii=False) + "\u00a0" for row in rows)
        self.events.write_bytes((blob + "\r\n\r\n{torn").encode("utf-8"))
        expected = [row for row in rows if row["seq"] > 10][-8:]
        for _ in range(2):
            self.assertEqual(local_base._read_events(self.ref, 10, 8, tail=True), expected)
        self.assertTrue((self.directory / "events.tail.json").is_file())

    def test_stale_and_damaged_hints_fall_back_to_authoritative_history(self):
        rows = [{"seq": n} for n in range(1, 601)]
        self.events.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

        def tail():
            return local_base._read_events(self.ref, 0, 5, tail=True)

        self.assertEqual(tail(), rows[-5:])
        cache = self.directory / "events.tail.json"
        signature, _ = json.loads(cache.read_text(encoding="utf-8"))
        for damaged in ("{}", "[", json.dumps([signature, self.events.stat().st_size - 1])):
            cache.write_text(damaged, encoding="utf-8")
            self.assertEqual(tail(), rows[-5:])
        for invalid_offset in (-1, self.events.stat().st_size, 1 << 128):
            cache.write_text(json.dumps([signature, invalid_offset]), encoding="utf-8")
            with self.events.open(encoding="utf-8") as source:
                stream = Mock(wraps=source)
                recovered = deque(maxlen=5)
                local_base._read_event_tail(stream, str(self.directory), 0, recovered)
                stream.seek.assert_called_once_with(0)
                self.assertEqual(list(recovered), rows[-5:])
        signature_for = local_base._tail_signature
        signature_calls = 0

        def append_at_validation(stream, since, limit):
            nonlocal signature_calls
            signature_calls += 1
            if signature_calls == 2:
                local_base._write_event_batch(self.ref, [{"seq": 601}])
            return signature_for(stream, since, limit)

        with patch.object(local_base, "_tail_signature", side_effect=append_at_validation):
            self.assertEqual(tail(), rows[-4:] + [{"seq": 601}])
        self.assertEqual(tail(), rows[-4:] + [{"seq": 601}])
        self.events.write_text('{"seq":1}\n[]\n' + "".join(json.dumps(row) + "\n" for row in rows),
                               encoding="utf-8")
        self.assertEqual(tail(), [{"seq": 1}])

    def test_in_range_hint_must_start_after_a_complete_line_ending(self):
        rows = [{"seq": n} for n in range(1, 9)]
        records = [json.dumps(row).encode() for row in rows]
        unicode_prefix = "损坏".encode("utf-8")
        fake_event = b'{"seq": 900}'
        cache = self.directory / "events.tail.json"
        for ending in (b"\n", b"\r\n", b"\r"):
            data = ending.join([*records[:4], unicode_prefix + fake_event, *records[4:]])
            self.events.write_bytes(data)
            valid_start = data.index(records[3])
            # Without a boundary check the fake event would displace real event 4.
            invalid_starts = [data.index(fake_event), data.index(unicode_prefix) + 1]
            if ending == b"\r\n":
                invalid_starts.append(data.index(ending) + 1)
            for offset in [*invalid_starts, valid_start]:
                with self.subTest(ending=ending, offset=offset), self.events.open(encoding="utf-8") as source:
                    signature = local_base._tail_signature(source, 0, 5)
                    cache.write_text(json.dumps([signature, offset]), encoding="utf-8")
                    stream = Mock(wraps=source)
                    recovered = deque(maxlen=5)
                    local_base._read_event_tail(stream, str(self.directory), 0, recovered)
                    self.assertEqual(list(recovered), rows[-5:])
                    stream.seek.assert_called_once_with(valid_start if offset == valid_start else 0)

    def test_cache_write_failure_preserves_history_and_does_not_touch_link_targets(self):
        rows = [{"seq": n} for n in range(1, 601)]
        self.events.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        unrelated = self.root / "unrelated"
        unrelated.write_bytes(b"keep")
        cache = self.directory / "events.tail.json"
        os.link(unrelated, cache)
        with patch.object(local_base.os, "replace", side_effect=PermissionError):
            self.assertEqual(local_base._read_events(self.ref, 0, 5, tail=True), rows[-5:])
        self.assertEqual(cache.read_bytes(), b"keep")
        self.assertEqual(set(self.directory.iterdir()), {self.events, cache})
        self.assertEqual(local_base._read_events(self.ref, 0, 5, tail=True), rows[-5:])
        self.assertNotEqual(cache.read_bytes(), b"keep")
        self.assertEqual(unrelated.read_bytes(), b"keep")

    def test_semantically_invalid_tail_keeps_the_same_recovered_prefix(self):
        rows = [{"seq": number, "kind": "say", "text": str(number)} for number in range(1, 5)]
        for malformed in ('{"seq":"invalid"}', '[]'):
            with self.subTest(malformed=malformed):
                local_base._RUNS.clear()
                self.events.write_text("".join(json.dumps(row) + "\n" for row in rows[:3])
                                       + malformed + "\n" + json.dumps(rows[3]) + "\n", encoding="utf-8")
                self.assertEqual(local_base._read_events(self.ref, 0, 2), rows[:2])
                self.assertEqual(local_base._read_events(self.ref, 0, 20), rows[:3])
                self._metadata()
                local_base.reclaim()
                self.assertEqual(local_base._RUNS[self.ref]["lines"], rows[:3])
                self.assertEqual(local_base._RUNS[self.ref]["seq"], 3)

    def test_existing_zero_negative_and_missing_archive_results(self):
        rows = [{"seq": number} for number in range(1, 5)]
        self.events.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        for limit in (0, -1, -3, 10):
            with self.subTest(limit=limit):
                self.assertEqual(local_base._read_events(self.ref, 0, limit), rows[:limit])
        self.events.unlink()
        self.assertEqual(local_base._read_events(self.ref), [])


if __name__ == "__main__":
    unittest.main()
