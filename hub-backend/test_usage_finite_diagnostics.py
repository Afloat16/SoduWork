"""A malformed provider metric must not poison otherwise valid usage facts."""
import json
import unittest

from starlette.responses import JSONResponse
from app.services.usage_values import MAX_REPORTED_COUNTER, normalize_usage, validate_reported_usage
from app.services.runner_event_outbox import snapshot_bytes


class UsageFiniteDiagnosticsTests(unittest.TestCase):
    def test_detail_counters_respect_flat_zero_and_explicit_cache_mode(self):
        details = {"input_tokens_details": {"cached_tokens": 4}, "output_tokens_details": {"reasoning_tokens": 3}}
        flat = normalize_usage({**details, "input": 12, "output": 5, "cacheRead": 0, "reasoning": 0})
        self.assertEqual((flat["cache_read_tokens"], flat["reasoning_tokens"], flat["total_tokens"]), (0, 0, 17))
        separate = normalize_usage({**details, "input": 8, "output": 5, "inputIncludesCache": False})
        self.assertEqual((separate["cache_read_tokens"], separate["reasoning_tokens"], separate["total_tokens"]),
                         (4, 3, 17))

    def test_invalid_nested_metrics_do_not_replace_valid_token_counts(self):
        for invalid in (True, -1, float("inf"), "bad"):
            with self.subTest(invalid=invalid):
                usage = normalize_usage({"input_tokens": 10, "output_tokens": 2,
                                         "input_tokens_details": {"cached_tokens": invalid},
                                         "output_tokens_details": {"reasoning_tokens": invalid}})
                self.assertEqual((usage["cache_read_tokens"], usage["reasoning_tokens"], usage["total_tokens"]),
                                 (0, 0, 12))

    def test_reported_limits_cover_nested_usage_and_explicit_total(self):
        excess = MAX_REPORTED_COUNTER + 1
        for raw in ({"totalTokens": excess}, {"prompt_tokens_details": {"cached_tokens": excess}},
                    {"completion_tokens_details": {"reasoning_tokens": excess}}):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                validate_reported_usage(raw)

    def test_invalid_diagnostics_cannot_break_api_or_durable_event_json(self):
        for invalid in (float('nan'), float('inf'), float('-inf')):
            with self.subTest(invalid=repr(invalid)):
                usage = normalize_usage({'input_tokens': 12, 'output_tokens': 3,
                    'provider_metric': invalid, 'cost': {'total': invalid, 'input': 0.25},
                    'duration_ms': 10, 'finished': True})
                payload = {'usage': usage}
                self.assertEqual(json.loads(JSONResponse(payload).body), payload)
                self.assertEqual(json.loads(snapshot_bytes(payload)), payload)
                self.assertEqual(usage['total_tokens'], 15)
                self.assertFalse(usage['cost_known'])
                self.assertNotIn('provider_metric', usage['raw_usage'])
                self.assertEqual(usage['raw_usage']['cost'], {'input': 0.25})
                self.assertIs(usage['raw_usage']['finished'], True)

    def test_infinite_preferred_counter_does_not_hide_valid_alias(self):
        usage = normalize_usage({'input_tokens': float('inf'), 'prompt_tokens': 12,
                                 'output_tokens': 3})
        self.assertEqual(usage['input_tokens'], 12)
        self.assertEqual(usage['total_tokens'], 15)

    def test_valid_precision_and_explicit_known_zero_are_preserved(self):
        usage = normalize_usage({'input': 9007199254740993, 'costUsd': '0.000003',
                                 'duration_ms': 2.5})
        self.assertEqual(usage['input_tokens'], 9007199254740993)
        self.assertEqual(usage['cost_microusd'], 3)
        self.assertEqual(usage['raw_usage']['costUsd'], '0.000003')
        self.assertTrue(normalize_usage({'cost': 0})['cost_known'])


if __name__ == '__main__':
    unittest.main()
