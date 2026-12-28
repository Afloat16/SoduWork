"""Work scenarios require capabilities, not concrete Agent implementations."""
from __future__ import annotations

import unittest

from app.agent_catalog import AGENTS, DISPATCH_AGENTS
from app.services import task_execution_options


class ScenarioAgentTests(unittest.TestCase):
    def test_real_custom_capabilities_are_matched_without_an_agent_allowlist(self):
        required = ["files", "terminal", "repository", "enterprise.research", "custom-skill",
                    "claude-notes", "claude.code", "enterprise.claude-code", "qwen_code_docs"]
        seats = [{"cli": "fixture-acp", "cliName": "Fixture ACP", "online": True,
                  "capabilities": {"available": required}}]
        result = task_execution_options.substrate_options(seats, required)
        self.assertTrue(result[0]["available"])
        self.assertEqual(result[0]["name"], "Fixture ACP")
        seats[0]["capabilities"]["available"] = ["files"]
        self.assertFalse(task_execution_options.substrate_options(seats, required)[0]["available"])

    def test_task_picker_uses_shared_agent_order_and_labels(self):
        seats = [{"cli": key, "cliName": key, "online": True,
                  "capabilities": {"available": ["files"]}} for key in reversed(AGENTS)]
        result = task_execution_options.substrate_options(seats, ["files"])
        self.assertEqual([row["cli"] for row in result],
                         sorted(DISPATCH_AGENTS, key=lambda key: AGENTS[key].get("order", 999)))
        for row in result:
            self.assertEqual(row["name"], AGENTS[row["cli"]]["displayName"])
            self.assertTrue(row["available"])


if __name__ == "__main__":
    unittest.main()
