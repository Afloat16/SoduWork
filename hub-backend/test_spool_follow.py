"""Durable output waits for new bytes, never for an existing disk backlog."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from app.services import durable_file, local_spool


class SpoolFollowTests(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory())
        self.spec, _ = local_spool.prepare(self.directory, [], self.directory)
        self.now = 1.0
        self.rows = []
        self.waits = []

    def write(self, stream, data):
        Path(self.directory, self.spec[stream]).write_bytes(data)

    def settle(self, code=0):
        durable_file.write_bytes(Path(self.directory, self.spec['status']), str(code).encode())

    def pause(self, seconds):
        self.waits.append(list(self.rows))
        self.now += seconds

    def follow(self, **options):
        clock = SimpleNamespace(monotonic=lambda: self.now, sleep=self.pause)
        with patch.object(local_spool, 'time', clock):
            return local_spool.follow(self.directory, self.spec,
                lambda stream, text, end: self.rows.append((stream, text, end)),
                grace_seconds=.2, **options)

    def text(self, stream, rows=None):
        return ''.join(text for kind, text, _ in (self.rows if rows is None else rows) if kind == stream)

    def test_backlogged_streams_are_drained_before_waiting_for_new_output(self):
        out = ('synthetic output 中文\n' * 10000).encode()
        err = b'synthetic diagnostic\n' * 10000
        self.write('stdout', out)
        self.write('stderr', err)
        self.settle(7)
        self.assertEqual(self.follow(), (7, 'completed'))
        self.assertTrue(self.waits)
        self.assertEqual(self.text('out', self.waits[0]), out.decode())
        self.assertEqual(self.text('err', self.waits[0]), err.decode())
        self.assertEqual({kind: end for kind, _, end in self.rows},
                         {'out': len(out), 'err': len(err)})
        self.assertGreaterEqual(self.now - 1, .2)

    def test_resume_drains_the_remaining_bytes_and_keeps_absolute_offsets(self):
        prefix = b'already delivered\n'
        pending = b'new output\n' * 15000
        self.write('stdout', prefix + pending)
        self.spec['offsets']['out'] = len(prefix)
        self.settle()
        self.assertEqual(self.follow(), (0, 'completed'))
        self.assertEqual(self.text('out', self.waits[0]), pending.decode())
        self.assertEqual(self.rows[-1][2], len(prefix) + len(pending))

    def test_cancellation_is_checked_between_chunks_of_both_streams(self):
        data = b'backlog\n' * 100000
        self.write('stdout', data)
        self.write('stderr', data)
        turns = []

        def keep_reading():
            turns.append(None)
            return len(turns) < 3

        self.assertEqual(self.follow(should_continue=keep_reading), (None, 'cancelled'))
        offsets = {kind: end for kind, _, end in self.rows}
        self.assertEqual(offsets['out'], offsets['err'])
        self.assertGreater(offsets['out'], 0)
        self.assertLess(offsets['out'], len(data))

    def test_idle_reader_polls_for_appended_output_and_preserves_final_grace(self):
        self.write('stdout', b'first\n')
        appended = b'next\n' * 20000
        ordinary_pause = self.pause

        def append_on_first_wait(seconds):
            if not self.waits:
                with Path(self.directory, self.spec['stdout']).open('ab') as stream:
                    stream.write(appended)
                self.settle()
            ordinary_pause(seconds)

        self.pause = append_on_first_wait
        ticks = []
        self.assertEqual(self.follow(on_tick=lambda: ticks.append(self.now)), (0, 'completed'))
        self.assertEqual(self.text('out'), 'first\n' + appended.decode())
        self.assertEqual(self.text('out', self.waits[1]), 'first\n' + appended.decode())
        self.assertGreaterEqual(self.now - 1.05, .2)
        self.assertTrue(ticks)

    def test_unterminated_multibyte_tail_is_delivered_once_after_the_grace(self):
        data = ('中文🙂' * 30000).encode()
        self.write('stdout', data)
        self.settle()
        self.assertEqual(self.follow(), (0, 'completed'))
        self.assertEqual(self.rows, [('out', data.decode(), len(data))])
        self.assertGreaterEqual(self.now - 1, .2)

    def test_dead_process_without_a_receipt_retains_status_missing(self):
        self.write('stderr', b'last diagnostic\n')
        self.assertEqual(self.follow(pid=123, pid_alive=lambda pid: False),
                         (None, 'status-missing'))
        self.assertEqual(self.text('err'), 'last diagnostic\n')


if __name__ == '__main__':
    unittest.main()
