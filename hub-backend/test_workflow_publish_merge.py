"""Publication after a code merge approval requires evidence for that delivery."""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from app import automation_models as am, models
from app.connectors.github import GitHubConnectionError, GitHubHTTPError
from app.services import github_issue_completion, issue_auto_dispatch
from app.services import code_delivery, plugin_access, workflow_contracts, workflow_engine as workflow


class PublishMergeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addAsyncCleanup(engine.dispose)
        tables = [cls.__table__ for cls in (models.Task, am.ArtifactVersion, am.WorkflowRun, am.NodeRun,
                                            am.PluginVersion, am.WorkflowEvent, am.WorkflowOutbox)]
        async with engine.begin() as connection:
            await connection.run_sync(lambda db: am.Base.metadata.create_all(db, tables=tables))
        self.db = async_sessionmaker(engine, expire_on_commit=False)()
        self.addAsyncCleanup(self.db.close)
        self.enterContext(patch.object(plugin_access, "assert_task_use", AsyncMock()))
        self.merge = self.enterContext(patch("app.services.code_delivery.merge_approved", new_callable=AsyncMock))

    async def seed(self, action="merge", code=True, merge_commit="", merge_node=None, merge_after_gate=True,
                   run_id="run"):
        gate = {"key": "gate", "type": "human_review", "config": {"action": action, "requireCodeVersion": code}}
        publish = {"key": "release", "type": "publish", "dependsOn": ["gate"], "config": {"message": "Delivered"}}
        nodes = [gate, publish]
        if merge_node is not None:
            nodes.insert(1, {"key": "git", "type": "merge", "dependsOn": ["gate"] if merge_after_gate else []})
            publish["dependsOn"] = ["git", "gate"]
            self.db.add(am.NodeRun(id="git", run_id=run_id, node_key="git", node_type="merge", state="succeeded",
                                   idempotency_key="run:git", output=merge_node))
        self.task = models.Task(id="task", title="Fixture", status="doing", result="")
        self.publish = am.NodeRun(id="release", run_id=run_id, node_key="release", node_type="publish",
                                  state="queued", idempotency_key="run:release")
        self.outbox = am.WorkflowOutbox(id="outbox", run_id=run_id, node_run_id="release", topic="node.execute")
        self.db.add_all([self.task, self.publish, self.outbox,
            am.PluginVersion(id="version", plugin_id="plugin", version="1", checksum="fixture", workflow={"nodes": nodes}),
            am.WorkflowRun(id=run_id, task_id="task", plugin_id="plugin", plugin_version_id="version", state="running"),
            am.NodeRun(id="gate", run_id=run_id, node_key="gate", node_type="human_review", state="succeeded",
                       idempotency_key="run:gate", output={"requestId": "approved", "artifactVersionId": "candidate"}),
            am.ArtifactVersion(id="candidate", task_id="task", kind="code" if code else "files", checksum="fixture",
                               commit_sha="a"*40 if code else "", state="merged" if merge_commit else "approved",
                               manifest={"mergeCommit": merge_commit} if merge_commit else {})])
        await self.db.commit()

    async def test_receipt_publish_rejects_approval_without_merge_of_that_version(self):
        await self.seed()
        self.db.add(am.ArtifactVersion(id="older", task_id="task", kind="code", checksum="older",
                                       commit_sha="b"*40, state="merged", manifest={"mergeCommit": "b"*40}))
        await self.db.commit()
        with self.assertRaisesRegex(workflow_contracts.WorkflowConfigurationError, "合并"):
            await workflow._execute_node(self.db, self.outbox)
        self.assertEqual(self.task.result, "")
        self.merge.assert_not_awaited()

    async def test_verified_merge_of_the_approved_version_allows_publication(self):
        await self.seed(merge_commit="c"*40)
        await workflow._execute_node(self.db, self.outbox)
        self.assertEqual((self.publish.state, self.task.result), ("succeeded", "Delivered"))
        self.merge.assert_not_awaited()

    async def test_downstream_merge_of_a_reauthorized_candidate_allows_publication(self):
        await self.seed(merge_node={"ok": True, "stage": "merged", "commit": "d"*12})
        await workflow._execute_node(self.db, self.outbox)
        self.assertEqual(self.publish.state, "succeeded")

    async def test_github_issue_publish_retries_only_the_closure_and_persists_its_receipt(self):
        pull = {"repositoryId": "149", "number": 11, "head": "a"*40, "mergeCommit": "b"*40,
                "branch": "fix/task", "target": "main", "merged": True}
        await self.seed(run_id=issue_auto_dispatch.execution_run_id("task"), merge_node={
            "ok": True, "stage": "merged", "commit": pull["mergeCommit"], "pullRequest": pull})
        self.task.origin = "github_issue"
        await self.db.commit()
        self.enterContext(patch.object(github_issue_completion.task_code_targets, "repo_view",
                                       AsyncMock(return_value=SimpleNamespace(merge_branch="main"))))
        self.enterContext(patch("app.services.github_issue_pull_requests.source", AsyncMock(return_value=(
            SimpleNamespace(external_id="149"), {}, SimpleNamespace(issue_iid=2, issue_id="77")))))
        issue = {"state": "closed", "repositoryId": "149", "number": 2, "issueId": "77"}
        limit = GitHubHTTPError(403, "PATCH", rate_limited=True, retry_after=1800)
        complete = self.enterContext(patch.object(github_issue_completion.github_repository_issues, "complete",
                                                  side_effect=[GitHubConnectionError(), limit, issue]))
        await workflow._claim_outbox(self.db, self.outbox.id)
        await workflow._execute_node(self.db, self.outbox)
        self.assertEqual((self.publish.state, self.outbox.status, self.outbox.attempts), ("queued", "pending", 1))
        self.assertEqual(self.publish.output["scheduling"]["state"], "waiting_issue_closure")
        self.assertEqual(self.task.result, "")
        self.outbox.available_at = workflow._now()
        await self.db.commit()
        await workflow._claim_outbox(self.db, self.outbox.id)
        wait_started = workflow._now()
        await workflow._execute_node(self.db, self.outbox)
        self.assertEqual((self.publish.state, self.outbox.status, self.outbox.attempts), ("queued", "pending", 1))
        self.assertGreaterEqual((self.outbox.available_at - wait_started).total_seconds(), 1800)
        self.assertEqual(self.task.result, "")
        self.outbox.available_at = workflow._now()
        await self.db.commit()
        await workflow._claim_outbox(self.db, self.outbox.id)
        await workflow._execute_node(self.db, self.outbox)
        self.assertEqual(self.publish.state, "succeeded")
        self.assertEqual(self.task.result, "GitHub Issue #2 已关闭，PR #11 已合并（bbbbbbbbbbbb）。\nDelivered")
        self.assertEqual(self.publish.output["sourceIssue"], {
            **issue, "pullNumber": pull["number"], "mergeCommit": pull["mergeCommit"]})
        self.assertEqual(complete.call_count, 3)
        self.merge.assert_not_awaited()

    async def test_github_issue_publish_requires_a_merged_pr_from_this_workflow(self):
        await self.seed(run_id=issue_auto_dispatch.execution_run_id("task"),
                        merge_node={"ok": True, "stage": "merged", "commit": "d"*40})
        self.task.origin = "github_issue"
        await self.db.commit()
        await workflow._claim_outbox(self.db, self.outbox.id)
        with patch.object(github_issue_completion.github_repository_issues, "complete") as close_issue:
            with self.assertRaisesRegex(ValueError, "PR"):
                await workflow._execute_node(self.db, self.outbox)
            close_issue.assert_not_called()
        self.assertEqual(self.task.result, "")

    async def test_parallel_branch_merge_does_not_satisfy_another_branches_approval(self):
        await self.seed(merge_node={"ok": True, "stage": "merged", "commit": "d"*12}, merge_after_gate=False)
        with self.assertRaisesRegex(workflow_contracts.WorkflowConfigurationError, "合并"):
            await workflow._execute_node(self.db, self.outbox)
        self.assertEqual(self.task.result, "")

    async def test_unverified_merge_value_does_not_complete_publication(self):
        await self.seed(merge_commit="approved")
        with self.assertRaisesRegex(workflow_contracts.WorkflowConfigurationError, "合并"):
            await workflow._execute_node(self.db, self.outbox)

    async def test_file_review_can_still_publish_its_receipt(self):
        await self.seed(action="review", code=False)
        await workflow._execute_node(self.db, self.outbox)
        self.assertEqual(self.task.result, "Delivered")
        self.merge.assert_not_awaited()

    async def test_repository_lease_contention_requeues_the_approved_merge(self):
        await self.seed(merge_node={})
        node = await self.db.get(am.NodeRun, "git")
        node.state = "queued"
        self.outbox.node_run_id = node.id
        self.outbox.status = "processing"
        self.outbox.lease_owner = workflow._WORKFLOW_OWNER
        await self.db.commit()
        self.merge.return_value = {"ok": False, "stage": "busy"}
        with patch("app.services.release_control.merge_authorization", new=AsyncMock(return_value=(None, True))):
            await workflow._execute_node(self.db, self.outbox)
        await self.db.refresh(self.outbox)
        self.assertEqual(node.state, "queued")
        self.assertEqual(node.output["scheduling"]["state"], "waiting_repository")
        self.assertEqual(self.outbox.status, "pending")
        self.assertEqual(self.task.result, "")


if __name__ == "__main__":
    unittest.main()

class IssueDeliveryEvidenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_issue_rejects_main_and_task_branch_without_new_commit(self):
        fake_repo = SimpleNamespace(default_branch="develop", merge_branch="main", scm="git")
        task = models.Task(id="issue-task", repo_id="fixture")
        contract = {"declared": [{"kind": "git"}]}
        for branch, head, base in (("main", "a" * 40, "b" * 40),
                                   ("fix/issue-task", "a" * 40, "a" * 40),
                                   ("fix/issue-task", "a" * 40, "")):
            with self.subTest(branch=branch), patch.object(
                    workflow.task_code_targets, "repo_view", new=AsyncMock(return_value=fake_repo)), patch.object(
                    code_delivery, "check", new=AsyncMock()) as verify:
                with self.assertRaises(workflow_contracts.WorkflowContractError):
                    await workflow._verified_git_delivery(None, task, {}, "run", {
                        "gitRemoteBranch": branch, "gitHead": head, "baseHead": base,
                    }, contract, issue_delivery=True)
                verify.assert_not_awaited()

    async def test_issue_cannot_adopt_existing_target_without_a_candidate(self):
        from app.services import ai_remote

        repo = SimpleNamespace(git_url="https://repo.test/fixture", merge_branch="main", server_dir="")
        reply = {"ok": True, "head": "a" * 40, "commits": [], "files": [], "merged": True}
        with patch.object(ai_remote, "git_inspect_sync", return_value=reply), patch.object(
                code_delivery.release_control, "ensure_code_candidate", new=AsyncMock()) as create:
            result = await code_delivery._check_locked(
                None, models.Task(id="issue-task"), repo, {"stage": "none"}, "fixture", "fix/issue-task",
                head_hint=reply["head"], scm_hint={"provider": "runner"}, issue_delivery=True)
        self.assertEqual(result["stage"], "none")
        create.assert_not_awaited()
