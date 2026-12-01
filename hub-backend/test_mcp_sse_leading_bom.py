"""Exercise the real bounded SSE reader with arbitrary network boundaries."""
import io
import json
import time
import unittest
from unittest import mock

from app.services import mcp_http


class FragmentedResponse(io.BytesIO):
    headers = {'Content-Type': 'text/event-stream; charset=utf-8'}

    def __init__(self, data, width):
        super().__init__(data)
        self.width = width

    def read1(self, count):
        return self.read(min(count, self.width))


class McpSseBomTests(unittest.TestCase):
    def test_reply_with_bom_is_independent_of_network_chunk_boundaries(self):
        result = {'content': [{'type': 'text', 'text': '中文结果🙂'}]}
        message = json.dumps({'jsonrpc': '2.0', 'id': 7, 'result': result}, ensure_ascii=False).encode()
        for width in (1, 2, 3, 5, 65536):
            for line_end in (b'\n', b'\r', b'\r\n'):
                with self.subTest(width=width, line_end=line_end):
                    response = FragmentedResponse(b'\xef\xbb\xbfdata: ' + message + line_end * 2, width)
                    self.assertEqual(mcp_http._read_reply(response, 7, time.monotonic() + 1), result)

    def test_bom_in_result_text_is_preserved(self):
        result = {'content': [{'type': 'text', 'text': 'before\ufeffafter'}]}
        message = json.dumps({'jsonrpc': '2.0', 'id': 7, 'result': result}, ensure_ascii=False).encode()
        response = FragmentedResponse(b'data: ' + message + b'\n\n', 1)
        self.assertEqual(mcp_http._read_reply(response, 7, time.monotonic() + 1), result)

    def test_incomplete_event_remains_rejected(self):
        response = FragmentedResponse(b'\xef\xbb\xbfdata: {"jsonrpc":"2.0","id":7,"result":{}}\n', 1)
        with self.assertRaisesRegex(ValueError, '完整'):
            mcp_http._read_reply(response, 7, time.monotonic() + 1)

    def test_long_fragmented_reply_does_not_rescan_assembled_prefixes(self):
        result = {'content': [{'type': 'text', 'text': '结果🙂' * 16384}]}
        message = json.dumps({'jsonrpc': '2.0', 'id': 7, 'result': result}, ensure_ascii=False).encode()
        wire = b'\xef\xbb\xbfdata: ' + message + b'\r\n\r\n'
        scanned = 0
        original_search, original_finditer = mcp_http.re.search, mcp_http.re.finditer

        def count_scan(operation):
            def wrapped(pattern, data, *args, **kwargs):
                nonlocal scanned
                scanned += len(data)
                return operation(pattern, data, *args, **kwargs)
            return wrapped

        with mock.patch.object(mcp_http.re, 'search', count_scan(original_search)), \
                mock.patch.object(mcp_http.re, 'finditer', count_scan(original_finditer)):
            actual = mcp_http._read_reply(FragmentedResponse(wire, 128), 7, time.monotonic() + 10)
        self.assertEqual(actual, result)
        self.assertLessEqual(scanned, 2 * len(wire))

    def test_notifications_and_multiline_events_keep_their_boundaries(self):
        result = {'content': [{'type': 'text', 'text': '中文结果🙂\ufeff'}]}
        message = json.dumps({'jsonrpc': '2.0', 'id': 7, 'result': result}, ensure_ascii=False, indent=1).encode()
        progress = b'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}'
        for width in (1, 2, 7, 65536):
            for line_end in (b'\n', b'\r', b'\r\n'):
                with self.subTest(width=width, line_end=line_end):
                    lines = [b': keepalive', b'', progress, b'', b'data:', b'', b'event: message']
                    lines.extend(b'data: ' + line for line in message.split(b'\n'))
                    wire = line_end.join(lines) + line_end * 2
                    self.assertEqual(mcp_http._read_reply(
                        FragmentedResponse(wire, width), 7, time.monotonic() + 1), result)

    def test_partial_final_event_never_becomes_a_reply_at_eof(self):
        data = b'data: {"jsonrpc":"2.0","id":7,"result":{}}'
        for ending in (b'', b'\n', b'\r', b'\r\n'):
            with self.subTest(ending=ending), self.assertRaisesRegex(ValueError, '完整'):
                mcp_http._read_reply(FragmentedResponse(data + ending, 2), 7, time.monotonic() + 1)

    def test_fragmented_protocol_errors_are_still_rejected(self):
        messages = (
            (b'{"jsonrpc":"2.0","id":8,"result":{}}', 'ID'),
            (b'{"jsonrpc":"2.0","id":7,"error":{"code":-32603,"message":"fixture-only"}}', '-32603'),
            (b'{broken json}', 'JSON'),
        )
        for message, error in messages:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, error):
                mcp_http._read_reply(FragmentedResponse(b'data: ' + message + b'\r\n\r\n', 1),
                                     7, time.monotonic() + 1)

    def test_response_byte_limit_is_preserved(self):
        prefix = b'data: {"jsonrpc":"2.0","id":7,"result":{"text":"'
        suffix = b'"}}\n\n'
        text_size = mcp_http._MAX_RESPONSE_BYTES - len(prefix) - len(suffix)
        wire = prefix + b'x' * text_size + suffix
        self.assertEqual(mcp_http._read_reply(FragmentedResponse(wire, 65536), 7,
                                             time.monotonic() + 10), {'text': 'x' * text_size})
        with self.assertRaises(mcp_http.ResponseTooLarge):
            mcp_http._read_reply(FragmentedResponse(prefix + b'x' * (text_size + 1) + suffix, 65536),
                                 7, time.monotonic() + 10)


if __name__ == '__main__':
    unittest.main()
