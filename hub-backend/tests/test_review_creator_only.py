"""Primary and fallback responsibilities for requirement-pool delivery reviews."""

import unittest

from fastapi import HTTPException
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am, models
from app.api import approvals as approvals_api
from app.db import Base
from app.repository_issue_models import RepositoryIssueLink
from app.services import (approval_routing, gate_contract, requirement_review_access, task_acceptance_review,
                          task_requirement_projection)


class IssueChecklistTests(unittest.TestCase):
    def test_extracts_only_explicit_checks_without_code_samples_or_partial_lists(self):
        task = models.Task(origin="gitlab_issue",
                           note="```md\n- [ ] example\n```\n## Acceptance Criteria\n- one\n\n- two\n## Notes\n- ignore")
        self.assertEqual(gate_contract.issue_criteria(task), ["one", "two"])
        task.note = "- [ ] first\n- [x] second"
        self.assertEqual(gate_contract.issue_criteria(task), ["first", "second"])
        task.note = "\n".join(f"- [ ] item {i}" for i in range(31))
        self.assertFalse(gate_contract.issue_criteria(task))
        task.note = "Description without acceptance criteria"
        self.assertFalse(gate_contract.issue_criteria(task))
        task.origin, task.note = "manual", "- [ ] first"
        self.assertFalse(gate_contract.issue_criteria(task))


class ReviewCreatorOnlyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        async with self.engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        self.session = async_sessionmaker(self.engine, expire_on_commit=False)()
        self.creator = models.User(id="creator", username="creator", display_name="创建人",
                                   is_active=True)
        self.executor = models.User(id="executor", username="executor", display_name="执行人",
                                    is_active=True)
        self.creator_client = models.Client(id="creator-device", name="创建人设备",
                                            user_ref=self.creator.id)
        self.executor_client = models.Client(id="executor-device", name="执行人设备",
                                             user_ref=self.executor.id)
        self.task = models.Task(
            id="review-task", title="需求池交付", status="done", created_by=self.creator.id,
            assignee_user_id=self.executor.id, acceptance_criteria=["结果可用"],
        )
        self.artifact = am.ArtifactVersion(
            id="review-artifact", task_id=self.task.id, seq=1, kind="code",
            state="candidate", checksum="review-checksum",
            manifest={"complete": True, "files": [{"name": "result.md"}]},
        )
        self.request = am.ApprovalRequest(
            id="review-request", task_id=self.task.id,
            artifact_version_id=self.artifact.id, action="review", status="pending",
            required_count=2,
            # Deliberately retain a legacy/custom policy which names the executor.
            policy_snapshot={"required": 2, "separationOfDuties": False,
                             "approvers": [{"type": "task_assignee"},
                                           {"type": "permission", "key": "delivery.review"}]},
        )
        self.session.add_all([
            self.creator, self.executor, self.creator_client, self.executor_client,
            self.task, self.artifact, self.request,
            am.ApprovalAssignment(request_id=self.request.id, user_id=self.executor.id,
                                  user_name=self.executor.display_name),
        ])
        await self.session.commit()

    async def asyncTearDown(self):
        await self.session.close()
        await self.engine.dispose()

    async def _imported_delivery(self):
        task, artifact = self.task, self.artifact
        await self.session.execute(delete(am.ApprovalAssignment))
        self.request.required_count = 1
        self.request.policy_snapshot = approval_routing.default_rules("review")
        task.status, task.created_by, task.origin = "doing", None, "github_issue"
        task.project_id, task.repo_id = "project", "repo"
        task.owner_user_id, task.owner_client_id = self.executor.id, self.executor_client.id
        task.note, task.acceptance_criteria = "## 验收标准\n- [ ] 包含说明\n- [x] 示例可运行\n## 备注\n- 其他", []
        task.work_routing = {"conversationTurn": {"state": "completed", "executor": "dispatch",
                                                  "executionRef": "run-1"}}
        artifact.branch, artifact.commit_sha = "fix/issue", "a" * 40
        self.session.add_all([
            models.Project(id="project", name="Project", owner_user_id=self.executor.id),
            models.Repo(id="repo", project_id="project", source_repository_id="catalog"),
            RepositoryIssueLink(task_id=task.id, catalog_id="catalog", issue_id="123", issue_iid=12),
            models.TaskEvent(task_id=task.id, kind="ai.dispatched", detail={"ref": "run-1", "assigneeType": "agent"}),
            models.TaskEvent(task_id=task.id, kind="ai.committed",
                             detail={"head": artifact.commit_sha, "branch": artifact.branch}),
            models.TaskEvent(task_id=task.id, kind="approval.unassigned", detail={"requestId": self.request.id}),
        ])
        await self.session.commit()

    async def test_imported_agent_delivery_repairs_same_pending_review_on_startup(self):
        await self._imported_delivery()
        await approval_routing.materialize_pending(self.session)
        await approval_routing.materialize_pending(self.session)
        projected = await task_requirement_projection.decorate_many(self.session, [self.task], [{}])
        self.assertEqual(projected[0]["requirementStage"], "reviewing")
        self.assertEqual(projected[0]["reviewArtifactId"], self.artifact.id)
        self.assertEqual(await requirement_review_access.pending_review_assignments(self.session, [self.task.id]),
                         {(self.task.id, self.request.id, self.executor.id)})
        context = await task_acceptance_review.context(self.session, self.executor_client, self.task.id)
        self.assertTrue(context["canDecide"])
        self.assertTrue(context["readiness"]["canApprove"])
        self.assertEqual([item["label"] for item in context["criteria"]], ["包含说明", "示例可运行"])
        self.assertFalse(await self.session.scalar(select(am.ApprovalDecision.id)))
        self.assertEqual(self.request.status, "pending")
        self.assertIsNone(self.task.created_by)
        # Losing project ownership must revoke this special assignment, including on list reads.
        (await self.session.get(models.Project, "project")).owner_user_id = None
        self.assertFalse(await requirement_review_access.pending_task_ids(
            self.session, self.executor.id, [self.task.id]))
        self.assertFalse(await approval_routing.preview_can_decide(
            self.session, self.task, self.request, self.executor, self.artifact))

    async def test_imported_delivery_requires_verified_dispatch_and_fixed_commit(self):
        await self._imported_delivery()
        task, artifact = self.task, self.artifact
        task.origin, artifact.state = "gitlab_issue", "merged"
        rules = self.request.policy_snapshot

        async def eligible(policy=rules):
            preview = await approval_routing.preview_assignments(
                self.session, task, "review", policy, artifact=artifact)
            return preview["ok"]

        self.assertTrue(await eligible())
        self.assertFalse(await eligible({"approvers": [{"type": "user", "ids": [self.executor.id]}]}))
        for obj, key, value in [
            (task, "origin", "manual"), (task, "work_routing", {}), (task, "review_recipient_user_id", "missing"),
            (artifact, "created_by_kind", "user"), (artifact, "commit_sha", "b" * 40),
            (artifact, "branch", "other"), (task, "repo_id", "other"),
            (task, "owner_user_id", self.creator.id),
        ]:
            previous = getattr(obj, key)
            setattr(obj, key, value)
            self.assertFalse(await eligible(), key)
            setattr(obj, key, previous)

    async def test_agent_issue_review_leaves_the_same_version_waiting_for_manual_merge(self):
        await self._imported_delivery()
        await approval_routing.materialize_pending(self.session)
        task, artifact = self.task, self.artifact
        context = await task_acceptance_review.context(self.session, self.executor_client, task.id)
        body = {k: context[k] for k in (
            "approvalId", "artifactVersionId", "requirementVersion", "requirementTimelineRevision")}
        body["report"] = {"verdict": "approve", "summary": "逐项核对通过", "checks": [
            {"criterion": item["id"], "result": "pass", "evidence": "已核对测试文件及输出"}
            for item in context["criteria"]]}
        receipt = await task_acceptance_review.apply(self.session, self.executor_client, task.id, body)
        self.assertTrue(receipt["ok"])
        self.assertFalse(receipt["closed"])
        merge = await self.session.scalar(select(am.ApprovalRequest).where(
            am.ApprovalRequest.artifact_version_id == artifact.id, am.ApprovalRequest.action == "merge"))
        self.assertEqual(merge.status, "pending")
        projected, = await task_requirement_projection.decorate_many(self.session, [task], [{}])
        self.assertEqual(projected["requirementStage"], "reviewing")
        self.assertTrue(projected["issueDeliveryAwaitingMerge"])
        self.assertNotIn("reviewRequestId", projected)
        merge.status = "cancelled"
        projected, = await task_requirement_projection.decorate_many(self.session, [task], [{}])
        self.assertNotIn("issueDeliveryAwaitingMerge", projected)

    async def test_unassigned_review_does_not_repeat_unchanged_alert_on_each_scan(self):
        self.task.created_by = None
        for _ in range(3):
            await approval_routing.materialize_pending(self.session)
        events = await self.session.scalars(select(models.TaskEvent).where(
            models.TaskEvent.kind == "approval.unassigned"))
        self.assertEqual(len(events.all()), 1)

    async def test_pending_review_reassigns_to_creator_and_denies_executor(self):
        assignments = await approval_routing.ensure_assignments(
            self.session, self.task, self.request)
        self.assertEqual([row.user_id for row in assignments], [self.creator.id])
        self.assertEqual(self.request.required_count, 2,
                         "routing must not silently rewrite an existing countersignature policy")

        executor_allowed, executor_reason = await approval_routing.can_decide(
            self.session, self.task, self.request, self.executor)
        creator_allowed, creator_reason = await approval_routing.can_decide(
            self.session, self.task, self.request, self.creator)
        self.assertFalse(executor_allowed)
        self.assertIn("创建人", executor_reason)
        self.assertTrue(creator_allowed, creator_reason)

        # Creator-owned review remains valid when the creator also happens to
        # be the executor; separation-of-duties must not reintroduce a second
        # reviewer for this requirement-pool gate.
        self.task.assignee_user_id = self.creator.id
        self.request.policy_snapshot = {"separationOfDuties": True}
        await self.session.flush()
        allowed, reason = await approval_routing.can_decide(self.session, self.task, self.request, self.creator)
        self.assertTrue(allowed, reason)

    async def test_preview_and_policy_candidates_are_creator_only(self):
        preview = await approval_routing.preview_assignments(
            self.session, self.task, "review", self.request.policy_snapshot)
        self.assertEqual(preview["required"], 2)
        self.assertEqual([row["userId"] for row in preview["candidates"]], [self.creator.id])
        self.assertTrue(await approval_routing.preview_can_decide(
            self.session, self.task, self.request, self.creator, self.artifact))
        self.assertFalse(await approval_routing.preview_can_decide(
            self.session, self.task, self.request, self.executor, self.artifact))

    async def test_inbox_reconciles_legacy_executor_assignment_before_listing_creator(self):
        executor_inbox = await approvals_api.inbox(
            client=self.executor_client, session=self.session)
        self.assertEqual(executor_inbox["pendingCount"], 0)
        creator_inbox = await approvals_api.inbox(
            client=self.creator_client, session=self.session)
        self.assertEqual(creator_inbox["pendingCount"], 1)
        self.assertEqual(creator_inbox["items"][0]["assignment"]["userId"], self.creator.id)

        with self.assertRaises(HTTPException) as caught:
            await approvals_api.decide(
                self.request.id, {"decision": "approve"},
                self.executor_client, self.session)
        self.assertEqual(caught.exception.status_code, 403)

    async def test_fallback_uses_first_eligible_responsibility_and_excludes_executor(self):
        requester = models.User(id="requester", username="requester")
        lead = models.User(id="leader", username="leader")
        policy_user = models.User(id="policy-user", username="policy-user")
        self.session.add_all([requester, lead, policy_user,
                              models.Project(id="project", name="Project", owner_user_id=lead.id)])
        self.task.project_id = "project"
        self.task.created_by = None
        self.task.requester_user_id = requester.id
        rules = {"approvers": [{"type": "user", "ids": [self.executor.id, policy_user.id]}]}
        for expected in (requester, lead, policy_user):
            preview = await approval_routing.preview_assignments(self.session, self.task, "review", rules)
            self.assertEqual([p["userId"] for p in preview["candidates"]], [expected.id])
            self.assertTrue(preview["ok"])
            expected.is_active = False
        self.task.created_by = self.creator.id
        self.creator.is_active = False
        preview = await approval_routing.preview_assignments(self.session, self.task, "review", rules)
        self.assertFalse(preview["ok"])
        self.assertIn("已停用", preview["reason"])
        self.assertIn(self.creator.display_name, preview["reason"])
        self.assertIn("管理员", preview["reason"])

    async def test_submitted_fallback_snapshot_survives_creator_reactivation(self):
        self.creator.is_active = False
        reviewer = models.User(id="reviewer", username="reviewer")
        self.session.add(reviewer)
        self.task.requester_user_id = reviewer.id
        self.request.required_count = 1
        self.request.policy_snapshot = {"required": 1}
        assigned = await approval_routing.ensure_assignments(self.session, self.task, self.request)
        self.assertEqual([row.user_id for row in assigned], [reviewer.id])
        self.assertEqual(assigned[0].sources[0]["type"], "requester")
        self.creator.is_active = True
        self.assertTrue(await approval_routing.preview_can_decide(
            self.session, self.task, self.request, reviewer, self.artifact))
        self.assertFalse(await approval_routing.preview_can_decide(
            self.session, self.task, self.request, self.creator, self.artifact))
        allowed, reason = await approval_routing.can_decide(self.session, self.task, self.request, reviewer)
        self.assertTrue(allowed, reason)

    async def test_designated_reviewer_cannot_be_the_executor_or_artifact_author(self):
        reviewer = models.User(id="reviewer", username="reviewer")
        self.session.add(reviewer)
        self.task.review_recipient_user_id = reviewer.id
        await self.session.flush()
        self.assertTrue(await approval_routing.can_designate_reviewer(self.session, self.task, reviewer))
        self.assertFalse(await approval_routing.can_designate_reviewer(self.session, self.task, self.executor))
        self.session.add(models.OrgUnit(id="foreign", name="Foreign"))
        reviewer.org_id = "foreign"
        self.assertFalse(await approval_routing.can_designate_reviewer(self.session, self.task, reviewer))
        reviewer.org_id = None
        preview = await approval_routing.preview_assignments(self.session, self.task, "review", {}, artifact=self.artifact)
        self.assertEqual([p["userId"] for p in preview["candidates"]], [reviewer.id])
        self.artifact.created_by_kind, self.artifact.created_by_id = "user", reviewer.id
        self.assertFalse(await approval_routing.can_designate_reviewer(self.session, self.task, reviewer))
        preview = await approval_routing.preview_assignments(self.session, self.task, "review", {}, artifact=self.artifact)
        self.assertFalse(preview["ok"])
        self.assertEqual(preview["candidates"], [])

    async def test_other_approval_actions_keep_their_assignment_policy(self):
        request = am.ApprovalRequest(
            id="baseline-request", task_id=self.task.id,
            artifact_version_id=self.artifact.id, action="baseline", status="pending",
            policy_snapshot={"separationOfDuties": False,
                             "approvers": [{"type": "task_assignee"}]},
        )
        self.session.add(request)
        await self.session.flush()
        assignments = await approval_routing.ensure_assignments(self.session, self.task, request)
        self.assertEqual([row.user_id for row in assignments], [self.executor.id])


if __name__ == "__main__":
    unittest.main()
