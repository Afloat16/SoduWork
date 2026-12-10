"""Durable JSONL reader boundaries must retain the original bytes and offsets."""
import json
from pathlib import Path
import tempfile
import unittest

from app.services.local_spool import _Reader


class SpoolReaderTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.path = Path(self.root.name) / 'stdout'
        self.rows = []

    def reader(self, data, offset=0):
        self.path.write_bytes(data)
        reader = _Reader(str(self.path), offset, 'out', lambda *row: self.rows.append(row))
        self.addCleanup(reader.close)
        return reader

    def drain(self, reader):
        while reader.pump():
            pass

    def test_large_json_record_and_following_lines_keep_exact_offsets(self):
        message = {'type': 'agent_end', 'messages': [
            {'role': 'assistant', 'content': [{'type': 'text', 'text': '中文🙂' * 90000}]}]}
        first = (json.dumps(message, ensure_ascii=False) + '\n').encode('utf-8')
        rest = b'{"type":"agent_settled"}\n\n'
        reader = self.reader(first + rest)
        self.drain(reader)
        self.assertEqual(self.rows, [
            ('out', first.decode('utf-8'), len(first)),
            ('out', '{"type":"agent_settled"}\n', len(first) + len(rest) - 1),
            ('out', '\n', len(first) + len(rest)),
        ])
        self.assertEqual(json.loads(self.rows[0][1]), message)
        self.assertEqual(reader.offset, len(first) + len(rest))

    def test_utf8_and_crlf_can_cross_read_boundaries(self):
        for prefix in (65534, 65535):
            with self.subTest(prefix=prefix):
                self.rows.clear()
                data = b'x' * prefix + '中🙂'.encode('utf-8') + b'\r\nlast\r\n'
                reader = self.reader(data)
                self.drain(reader)
                self.assertEqual(''.join(row[1] for row in self.rows), data.decode('utf-8'))
                self.assertEqual(self.rows[-1][2], len(data))
                reader.close()
        self.rows.clear()
        data = b'x' * 65535 + b'\r\n'
        reader = self.reader(data)
        self.drain(reader)
        self.assertEqual(self.rows, [('out', data.decode('utf-8'), len(data))])

    def test_eof_waits_for_append_before_completing_a_record(self):
        prefix = b'{"text":"' + b'x' * (2 * 65536) + b'\xe4\xb8'
        reader = self.reader(prefix)
        self.drain(reader)
        self.assertEqual(self.rows, [])
        self.assertEqual(reader.offset, 0)
        suffix = b'\xad"}\nnext\n'
        with self.path.open('ab') as stream:
            stream.write(suffix)
        self.drain(reader)
        self.assertEqual(''.join(row[1] for row in self.rows), (prefix + suffix).decode('utf-8'))
        self.assertEqual(self.rows[-1][2], len(prefix) + len(suffix))

    def test_final_unterminated_record_is_emitted_once(self):
        data = b'first\n' + '尾部🙂'.encode('utf-8') * 20000
        reader = self.reader(data)
        self.drain(reader)
        self.assertEqual(self.rows, [('out', 'first\n', 6)])
        self.assertEqual(reader.offset, 6)
        self.assertTrue(reader.pump(final=True))
        self.assertFalse(reader.pump(final=True))
        self.assertEqual(''.join(row[1] for row in self.rows), data.decode('utf-8'))
        self.assertEqual(reader.offset, len(data))

    def test_resume_uses_last_delivered_byte_offset(self):
        first = '已交付\n'.encode('utf-8')
        second = (('继续🙂' * 30000) + '\n').encode('utf-8')
        reader = self.reader(first + second, len(first))
        self.drain(reader)
        self.assertEqual(self.rows, [('out', second.decode('utf-8'), len(first) + len(second))])

    def test_replacement_decoding_keeps_source_byte_offsets(self):
        data = b'\xff\n' + b'x' * 65533 + b'\xe4\nend'
        reader = self.reader(data)
        self.drain(reader)
        reader.pump(final=True)
        self.assertEqual(''.join(row[1] for row in self.rows), data.decode('utf-8', 'replace'))
        self.assertEqual(self.rows[-1][2], len(data))


if __name__ == '__main__':
    unittest.main()
