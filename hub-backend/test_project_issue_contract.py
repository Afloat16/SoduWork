import unittest

from app.services import project_issue_contract


class IssueDeliveryContractTests(unittest.TestCase):
    def test_merge_requires_human_approval_after_a_fixed_code_output(self):
        implementation = {"key": "write", "type": "ai", "outputs": [
            {"key": "commit", "kind": "git", "required": True},
        ]}
        review = {"key": "review", "type": "human_review", "dependsOn": ["write"],
                  "config": {"action": "merge", "requireCodeVersion": True}}
        merge = {"key": "merge", "type": "merge", "dependsOn": ["review"]}
        receipt = {"key": "receipt", "type": "publish", "dependsOn": ["merge"]}

        self.assertTrue(project_issue_contract.allows_issue_delivery(
            {"nodes": [implementation, review, merge, receipt]}))
        self.assertFalse(project_issue_contract.allows_issue_delivery(
            {"nodes": [implementation, review, {**merge, "dependsOn": ["write"]}, receipt]}))
        self.assertFalse(project_issue_contract.allows_issue_delivery(
            {"nodes": [implementation, review, merge, {**receipt, "dependsOn": ["review"]}]}))
        optional_receipt = {**receipt, "key": "optional",
                            "config": {"when": {"node": "merge", "equals": True}}}
        self.assertFalse(project_issue_contract.allows_issue_delivery(
            {"nodes": [implementation, review, merge, optional_receipt]}))
        self.assertTrue(project_issue_contract.allows_issue_delivery(
            {"nodes": [implementation, review, merge, receipt, optional_receipt]}))
        self.assertFalse(project_issue_contract.allows_issue_delivery({"nodes": [
            implementation, {**review, "config": {**review["config"], "when": {"node": "write"}}},
            merge, receipt,
        ]}))
        self.assertFalse(project_issue_contract.allows_issue_delivery({"nodes": [
            implementation, review, merge, receipt, {"key": "deploy", "type": "deploy"},
        ]}))


if __name__ == "__main__":
    unittest.main()
