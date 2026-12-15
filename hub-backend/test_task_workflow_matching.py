"""Keep workflow selection stable across long requests and changing catalogs."""
import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

os.environ.setdefault("AUTH_SECRET", "isolated-task-workflow-matching-tests")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")

from app.api import tasks as api
from app.services import llm, tasks, work_catalog


class TaskWorkflowMatchingTests(unittest.IsolatedAsyncioTestCase):
    async def parse(self, instruction, flows, model=None):
        primary = AsyncMock(return_value=json.dumps(model or {}, ensure_ascii=False))
        with patch.object(work_catalog, "catalog_for_user", AsyncMock(return_value={})), \
             patch.object(tasks, "_flow_choices", AsyncMock(return_value=flows)), \
             patch.object(tasks, "_repo_choices", AsyncMock(return_value=[])), \
             patch.object(tasks, "_parse_with_my_model", primary), \
             patch.object(llm, "chat", AsyncMock(return_value="")):
            result = await api.parse_task(
                {"text": instruction}, SimpleNamespace(user_ref=None), object())
        self.assertEqual(primary.await_args.args[4], instruction)
        return result["fields"]

    @staticmethod
    def catalog(count=180):
        return [{"key": f"workflow-{index:03d}",
                 "name": f"Team {index:03d} release review",
                 "displayName": f"【Team process】Team {index:03d} release review",
                 "desc": "Review the selected release"}
                for index in range(count)]

    async def test_long_description_keeps_model_choice_as_a_recommendation(self):
        flows = self.catalog()
        instruction = "\n".join(
            f"Requirement {index}: report the status of the selected release."
            for index in range(30))
        fields = await self.parse(instruction, flows, {"flow": flows[-1]["key"]})
        self.assertEqual(fields["recommendedFlow"], flows[-1]["key"])
        self.assertEqual(fields["recommendedFlowSource"], "model")
        self.assertEqual(fields["flow"], "")
        self.assertFalse(fields["flowExplicit"])
        self.assertEqual(fields["flowReferences"], [])
        selected = await self.parse(instruction + "\n使用 workflow-179 流程", flows)
        self.assertEqual(selected["flow"], "workflow-179")
        self.assertTrue(selected["flowExplicit"])

    async def test_repeated_explicit_references_keep_one_choice_in_a_large_catalog(self):
        fields = await self.parse(
            "\n".join("使用 workflow-179 流程执行" for _ in range(20)), self.catalog())
        self.assertEqual(fields["flow"], "workflow-179")
        self.assertEqual(fields["flowReferences"], ["workflow-179"])
        self.assertEqual(fields["flowProblem"], "")

    async def test_general_use_actions_do_not_hide_a_later_explicit_choice(self):
        instruction = "Use the original records for validation.\nUse existing components."
        fields = await self.parse(instruction, self.catalog(3))
        self.assertEqual(fields["flow"], "")
        self.assertFalse(fields["flowExplicit"])
        fields = await self.parse(instruction + "\n使用 workflow-002 流程", self.catalog(3))
        self.assertEqual(fields["flow"], "workflow-002")
        self.assertTrue(fields["flowExplicit"])

    async def test_aliases_preserve_literal_characters_spacing_and_display_names(self):
        flows = [{"key": "ship-v2", "name": "Release (C++) [v2]",
                  "displayName": "【Engineering】Release (C++) [v2]", "desc": ""}]
        fields = await self.parse("使用【Engineering】Release (C++) [v2]", flows)
        self.assertEqual(fields["flow"], "ship-v2")
        self.assertEqual(fields["flowRequested"], flows[0]["name"])
        fields = await self.parse("USE Release   (C++) [v2] 流程", flows)
        self.assertEqual(fields["flow"], "ship-v2")
        self.assertEqual(fields["flowRequested"], "Release   (C++) [v2]")
        fields = await self.parse("使用 Release CCCC v2 流程", flows)
        self.assertEqual(fields["flowProblem"], "unavailable")

    async def test_shared_aliases_and_conflicting_clauses_remain_ambiguous(self):
        flows = [{"key": key, "name": "Release review", "desc": ""}
                 for key in ("first", "second")]
        fields = await self.parse("使用 Release review 流程", flows)
        self.assertEqual(fields["flowProblem"], "ambiguous")
        self.assertEqual(fields["flow"], "")
        fields = await self.parse("使用 second 流程，再使用 first 流程", flows)
        self.assertEqual(fields["flowReferences"], ["second", "first"])
        self.assertEqual(fields["flowProblem"], "ambiguous")
        fields = await self.parse("使用 first 流程，不要使用 first 流程", flows)
        self.assertEqual(fields["flowProblem"], "ambiguous")

    async def test_clear_and_unknown_references_survive_ordinary_context(self):
        flows = self.catalog(3)
        for instruction in ("Report the result，不使用流程", "Report the result，取消所有流程"):
            with self.subTest(instruction=instruction):
                fields = await self.parse(instruction, flows)
                self.assertTrue(fields["flowCleared"])
                self.assertTrue(fields["flowExplicit"])
                self.assertEqual(fields["flow"], "")
        fields = await self.parse("Report the result，不采用 workflow-002 流程", flows)
        self.assertTrue(fields["flowCleared"])
        self.assertEqual(fields["flowReferences"], ["workflow-002"])
        fields = await self.parse("Report the result，使用 missing 流程", flows)
        self.assertEqual(fields["flowProblem"], "unavailable")
        self.assertEqual(fields["flowRequested"], "missing")

    async def test_later_requests_use_their_current_catalog(self):
        instruction = "使用 Release review 流程"
        for key in ("old-binding", "new-binding"):
            fields = await self.parse(instruction, [{"key": key, "name": "Release review", "desc": ""}])
            self.assertEqual(fields["flow"], key)
        fields = await self.parse(instruction, [])
        self.assertEqual(fields["flowProblem"], "unavailable")
        self.assertEqual(fields["flow"], "")


if __name__ == "__main__":
    unittest.main()
