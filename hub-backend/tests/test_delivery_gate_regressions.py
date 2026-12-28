"""Delivery-state regressions for completion-gate propagation, contract normalization, and
recoverable rework. Local-file tasks without repositories must not inherit repository-change
gates; missing sessions after restart must produce persisted, actionable rework state rather
than silent dead ends.
"""

import unittest
from datetime import datetime, timezone
from types import SimpleNamespace

from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am, models
from app import project_context_models  # noqa: F401 - Register the project memory tables used during closure.
from app.db import Base
from app.services import delivery_manifest, delivery_truth, task_rework, task_status, tasks as task_service
from tests.sqlite_schema import create_fresh_sqlite_schema


def _now():
    return datetime.now(timezone.utc)


class ContractNormalizationTests(unittest.IsolatedAsyncioTestCase):
    """Tasks without code projects must not carry repository-change contracts."""

    def test_repository_contract_without_repo_gets_normalized(self):
        task = SimpleNamespace(
            project_id=None, repo_id="",
            work_routing={"outputContract": {"kind": "repository-change",
                                             "deliverables": ["代码提交"], "acceptance": ["可合并"]}},
        )
        self.assertTrue(task_service.normalize_output_contract(task))
        contract = task.work_routing["outputContract"]
        self.assertEqual(contract["kind"], "office-artifact")
        self.assertEqual(contract["normalizedFrom"], "repository-change")
        self.assertNotIn("代码提交", contract["deliverables"])
        self.assertEqual(contract["sourceContract"]["deliverables"], ["代码提交"])
        self.assertEqual(contract["normalizationVersion"], 2)
        self.assertFalse(task_service.normalize_output_contract(task))

    def test_old_normalization_uses_real_criteria_without_modifying_them(self):
        criteria = ["User confirms the design", "Works offline"]
        task = SimpleNamespace(project_id=None, repo_id="", acceptance_criteria=criteria,
                               work_routing={"outputContract": {"kind": "office-artifact",
                                             "normalizedFrom": "repository-change",
                                             "deliverables": ["Code commit"], "acceptance": ["Merged"]}})
        self.assertTrue(task_service.normalize_output_contract(task))
        self.assertEqual(task.work_routing["outputContract"]["acceptance"], criteria)
        self.assertEqual(task.acceptance_criteria, criteria)
        self.assertFalse(task_service.normalize_output_contract(task))

    def test_task_with_repo_keeps_contract(self):
        task = SimpleNamespace(project_id=None, repo_id="repo-1", work_routing={
            "outputContract": {"kind": "repository-change"}})
        self.assertFalse(task_service.normalize_output_contract(task))
        self.assertEqual(task.work_routing["outputContract"]["kind"], "repository-change")

    def test_project_task_keeps_contract(self):
        task = SimpleNamespace(project_id="proj-1", repo_id="", work_routing={
            "outputContract": {"kind": "repository-change"}})
        self.assertFalse(task_service.normalize_output_contract(task))

    def test_other_contracts_untouched(self):
        task = SimpleNamespace(project_id=None, repo_id="", work_routing={
            "outputContract": {"kind": "office-artifact"}})
        self.assertFalse(task_service.normalize_output_contract(task))
        self.assertEqual(task.work_routing["outputContract"]["kind"], "office-artifact")


class DeliveryGateDefenseTests(unittest.IsolatedAsyncioTestCase):
    """Require the project workflow completion gate only for tasks with actual code projects."""

    async def test_direct_code_requires_merge_and_only_configured_environment_boundaries(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addAsyncCleanup(engine.dispose)
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            task = models.Task(id="direct-code", title="Direct code", status="doing", repo_id="repo",
                               work_routing={"executionContext": {"strategy": "direct"}})
            artifact = am.ArtifactVersion(id="candidate", task_id=task.id, kind="code", seq=1,
                source_ref="run", commit_sha="abc", checksum="abc", state="reviewed")
            session.add_all([task, artifact, am.ExecutionSession(task_id=task.id, ref="run", state="done")])
            await session.flush()
            truth = await delivery_truth.evaluate(session, task)
            self.assertFalse(truth["canComplete"])
            self.assertEqual([b["code"] for b in truth["blockers"]], ["merge_pending"])

            artifact.state = "merged"
            self.assertTrue((await delivery_truth.evaluate(session, task))["canComplete"])
            env = am.Environment(id="prod", key="prod", name="Production", promotion_policy={"marksDelivery": True})
            target = am.DeploymentTarget(id="target", name="Release", repo_id=task.repo_id, environment_id=env.id)
            session.add_all([env, target])
            await session.flush()
            truth = await delivery_truth.evaluate(session, task)
            self.assertFalse(truth["canComplete"])
            self.assertEqual([b["code"] for b in truth["blockers"]], ["delivery_pending"])

            session.add(am.DeploymentRun(task_id=task.id, artifact_version_id=artifact.id, environment_id=env.id,
                                         target_id=target.id, state="succeeded", idempotency_key="run-prod"))
            await session.flush()
            self.assertTrue((await delivery_truth.evaluate(session, task))["canComplete"])

    async def test_mislabeled_contract_does_not_block_completion(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        try:
            async with sessions() as session:
                task = models.Task(
                    id="tank-task", title="无仓任务", status="doing",
                    work_routing={"outputContract": {"kind": "repository-change"}})
                session.add(task)
                await session.commit()
                truth = await delivery_truth.evaluate(session, task)
                codes = [str(b.get("code") or "") for b in truth.get("blockers") or []]
                self.assertNotIn("managed_workflow_required", codes)
        finally:
            await engine.dispose()

    async def test_real_project_still_requires_workflow(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        try:
            async with sessions() as session:
                task = models.Task(
                    id="repo-task", title="真项目任务", status="doing", project_id="proj-1",
                    work_routing={"outputContract": {"kind": "repository-change"}})
                session.add(task)
                await session.commit()
                truth = await delivery_truth.evaluate(session, task)
                codes = [str(b.get("code") or "") for b in truth.get("blockers") or []]
                self.assertIn("managed_workflow_required", codes)
        finally:
            await engine.dispose()


async def seed_reviewed_office_delivery(session):
    """Persist a reviewed article with one verified, turn-bound output and no repository."""
    project = models.Project(id="office")
    turn = {"executor": "native", "conversationId": "chat", "turnId": "turn", "state": "completed"}
    routing = {"outputContract": {"kind": "office-artifact"}, "defaultPluginKey": "ai-errand",
               "conversationTurn": turn}
    task = models.Task(id="article", status="doing", project_id=project.id,
                       reviewed_at=_now(), work_scenario_key="general-office", work_routing=routing)
    output = models.Attachment(
        id="article-md", task_id=task.id, role="output", filename="article.md", size=128,
        source_ref="conversation:chat", evidence_meta={"identifier": "turn", "sha256": "a" * 64,
        "category": "primary", "verification": {"state": "passed"}})
    version = am.ArtifactVersion(id="version", task_id=task.id, kind="files", state="reviewed",
        checksum="b" * 64, source_ref=output.source_ref, manifest=delivery_manifest.build([output]))
    review = am.ApprovalRequest(id="review", task_id=task.id, artifact_version_id=version.id,
                                action="review", status="approved", resolved_at=task.reviewed_at)
    session.add_all([project, task, output, version, review])
    await session.flush()
    return task


class ProjectOfficeDeliveryTests(unittest.IsolatedAsyncioTestCase):
    """Native office deliveries can finish in a grouping project after review."""

    async def asyncSetUp(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addAsyncCleanup(engine.dispose)
        async with engine.begin() as connection:
            await create_fresh_sqlite_schema(connection, Base.metadata)
        self.session = async_sessionmaker(engine, expire_on_commit=False)()
        self.addAsyncCleanup(self.session.close)
        self.task = await seed_reviewed_office_delivery(self.session)
        self.routing = self.task.work_routing
        self.turn = self.routing["conversationTurn"]
        self.project = await self.session.get(models.Project, self.task.project_id)
        self.file = await self.session.get(models.Attachment, "article-md")
        self.version = await self.session.get(am.ArtifactVersion, "version")
        self.review = await self.session.get(am.ApprovalRequest, "review")

    async def test_reviewed_native_file_closes_without_merge(self):
        truth = await delivery_truth.evaluate(self.session, self.task)
        self.assertTrue(truth["reviewedOfficeDelivery"])
        self.assertEqual(truth["artifact"]["id"], self.version.id)
        self.assertTrue(await task_status.mark(self.session, self.task, "done", refresh_memory=False))
        truth = await delivery_truth.evaluate(self.session, self.task)
        self.assertTrue(truth["complete"])
        self.assertEqual(truth["blockers"], [])

    async def test_auto_approval_also_closes_the_task_without_autoflush(self):
        from unittest.mock import patch
        from app.api import tasks as api

        reviewer = models.User(id="reviewer", username="reviewer")
        client = models.Client(id="review-device", user_ref=reviewer.id)
        self.task.created_by, self.task.owner_client_id = reviewer.id, client.id
        self.task.reviewed_at = self.review.resolved_at = None
        self.task.acceptance_criteria = ["Discuss the season"]
        self.version.state, self.review.status = "candidate", "pending"
        self.review.policy_snapshot = {"separationOfDuties": False}
        self.session.add_all([client, reviewer,
            am.ApprovalAssignment(request_id=self.review.id, user_id=reviewer.id)])
        await self.session.commit()
        body = {"approvalId": self.review.id, "artifactVersionId": self.version.id,
                "requirementVersion": self.task.requirement_version,
                "report": {"verdict": "approve", "summary": "Article verified", "checks": [
                    {"criterion": "criterion-1", "result": "pass", "evidence": "Winter scenery in paragraph one"}]}}
        with self.session.no_autoflush, patch("app.services.task_access.publish_task"), \
                patch("app.services.receipts.notify_on_close") as notify:
            result = await api.auto_review_task_artifact(self.task.id, body, client, self.session)
        self.assertTrue(result["closed"])
        self.assertIsNone(result["taskBlocked"])
        self.assertEqual(self.task.status, "done")
        notify.assert_awaited_once()

    async def test_reopened_requirement_cannot_reuse_previous_approval(self):
        for status in ("done", "todo", "doing"):
            self.assertTrue(await task_status.mark(self.session, self.task, status, refresh_memory=False))
        await self.session.flush()
        truth = await delivery_truth.evaluate(self.session, self.task)
        self.assertFalse(truth["reviewedOfficeDelivery"])
        self.assertFalse(truth["canComplete"])
        self.task.actual_end_at = None
        self.assertFalse(await task_status.mark(self.session, self.task, "done", refresh_memory=False))

    async def test_project_and_task_policy_still_apply(self):
        partial = SimpleNamespace(id=self.task.id, status="doing", project_id=self.project.id)
        self.assertFalse((await delivery_truth.evaluate(self.session, partial))["canComplete"])
        for row in (models.Repo(project_id=self.project.id),
                    am.PluginBinding(project_id=self.project.id, plugin_id="plugin", version_id="v1"),
                    am.ProjectAutomationProfile(project_id=self.project.id, binding_id="org-binding"),
                    am.ExecutionSession(task_id=self.task.id, ref="run", state="done"),
                    am.ExecutionSession(task_id=self.task.id, ref="child", workflow_run_id="missing", state="done"),
                    am.WorkflowRun(task_id=self.task.id, plugin_id="plugin", plugin_version_id="v1", state="running")):
            with self.subTest(row=type(row).__name__):
                self.session.add(row)
                await self.session.flush()
                self.assertFalse((await delivery_truth.evaluate(self.session, self.task))["canComplete"])
                await self.session.delete(row)
                await self.session.flush()
        for fields in ({"outputContract": {"kind": "repository-change"}}, {"workflowBindingId": "binding"},
                       {"selectedWorkflowBindingId": "binding"}, {"executionContext": {"strategy": "workflow"}},
                       {"outputContract": "office-artifact"}, {"conversationTurn": {**self.turn, "turnId": []}},
                       {"conversationTurn": {**self.turn, "conversationId": ["chat"]}},
                       {"conversationTurn": {**self.turn, "state": "running"}},
                       {"conversationTurn": {**self.turn, "turnId": "new-turn"}}):
            with self.subTest(fields=fields):
                self.task.work_routing = {**self.routing, **fields}
                self.assertFalse((await delivery_truth.evaluate(self.session, self.task))["canComplete"])

    async def test_requires_current_verified_file_and_approval(self):
        malformed = [{**self.version.manifest["files"][0], "id": ["invalid"]}]
        for row, field, value in (
            (self.task, "repo_id", "repo"), (self.task, "ext_repo", "org/repo"),
            (self.task, "actual_end_at", _now()), (self.task, "project_id", "missing"),
            (self.project, "repo_url", "https://example.org/repo.git"),
            (self.task, "reviewed_at", None), (self.review, "artifact_version_id", "previous"),
            (self.review, "status", "pending"), (self.review, "status", "revoked"),
            (self.version, "kind", "code"), (self.version, "state", "superseded"),
            (self.version, "source_ref", "conversation:other"),
            (self.version, "manifest", {**self.version.manifest, "files": malformed, "primary": malformed}),
            (self.version, "manifest", {**self.version.manifest, "complete": False}),
            (self.file, "evidence_meta", {**self.file.evidence_meta, "sha256": "c" * 64}),
        ):
            with self.subTest(field=field, value=value):
                previous = getattr(row, field)
                setattr(row, field, value)
                await self.session.flush()
                self.assertFalse((await delivery_truth.evaluate(self.session, self.task))["canComplete"])
                setattr(row, field, previous)
        self.assertTrue((await delivery_truth.evaluate(self.session, self.task))["canComplete"])


class ReworkFallbackTests(unittest.IsolatedAsyncioTestCase):
    """On rework failure, persist feedback and both events, and return an explicit fallback flag."""

    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def test_resume_failure_records_rework_pending(self):
        from unittest.mock import patch
        from app.services import ai_exec
        async with self.sessions() as session:
            task = models.Task(id="mine-task", title="排雷", status="doing",
                               owner_client_id="dev-1",
                               work_routing={"outputContract": {"kind": "office-artifact"}})
            session.add(task)
            artifact = am.ArtifactVersion(
                id="ver-1", task_id="mine-task", kind="files", state="rejected",
                source_ref="conversation:01a1252b", seq=1, checksum="fix",
                created_at=datetime.now(timezone.utc))
            session.add(artifact)
            await session.commit()

            # Client conversation sessions are unreachable from Hub; record terminal fallback without say_sync.
            def unexpected_say(*args, **kwargs):
                raise AssertionError("conversation: 引用不应再尝试 say_sync")

            with patch.object(ai_exec, "say_sync", new=unexpected_say):
                result = await task_rework.resume_after_rejection(
                    session, task, "驳回", artifact_version_id="ver-1",
                    request_id="req-1", actor="王振义")
            self.assertFalse(result.get("started"))
            self.assertEqual(result.get("fallback"), "rework_pending")
            row = (await session.execute(
                select(models.Task).where(models.Task.id == "mine-task"))).scalar_one()
            pending = dict(row.work_routing or {}).get("reworkPending") or {}
            self.assertEqual(pending.get("feedback"), "驳回")
            self.assertIn("客户端会话", pending.get("error") or "")
            # Unreachable client sessions cannot recover through retry; skip backoff redelivery.
            self.assertEqual(pending.get("state"), "failed")
            self.assertNotIn("nextAttemptAt", pending)
            kinds = [r for r in (await session.execute(
                select(models.TaskEvent.kind).where(
                    models.TaskEvent.task_id == "mine-task"))).scalars()]
            self.assertIn("ai.rework_failed", kinds)
            # Record a terminal anchor so retry scans skip non-retryable cards.
            self.assertIn("ai.rework_exhausted", kinds)
            self.assertNotIn("ai.rework_pending", kinds)

    async def test_rework_pending_survives_in_work_routing(self):
        """Expose work_routing.reworkPending through the API for client rework cards."""
        async with self.sessions() as session:
            task = models.Task(id="r-task", title="带返修意见", status="doing",
                               work_routing={"reworkPending": {
                                   "feedback": "驳回", "ref": "conversation:x", "error": "不在了"}})
            session.add(task)
            await session.commit()
            row = (await session.execute(
                select(models.Task).where(models.Task.id == "r-task"))).scalar_one()
            pending = dict(row.work_routing or {}).get("reworkPending") or {}
            self.assertEqual(pending.get("feedback"), "驳回")
            self.assertEqual(pending.get("error"), "不在了")


async def _noop():
    return None


class DeliveryStateGateTests(unittest.IsolatedAsyncioTestCase):
    """A rejected mark(done) keeps the task doing; the API must propagate that result."""

    async def test_mark_returns_false_when_gate_blocks(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        try:
            async with sessions() as session:
                task = models.Task(
                    id="repo-task-2", title="真项目", status="doing", project_id="proj-1",
                    work_routing={"outputContract": {"kind": "repository-change"}})
                session.add(task)
                await session.commit()
                from app.services import task_status
                applied = await task_status.mark(session, task, "done", why="验收通过")
                self.assertFalse(applied)
                self.assertEqual(task.status, "doing")
        finally:
            await engine.dispose()


class BlockedSummaryAxisTests(unittest.IsolatedAsyncioTestCase):
    """Treat project merge waiting as a valid intermediate state rather than a blocker."""

    def test_project_task_waiting_for_merge_is_not_blocked(self):
        from app.services import delivery_truth
        task = SimpleNamespace(project_id="proj-1", repo_id="", status="doing")
        summary = delivery_truth.blocked_summary(task, [
            {"code": "managed_workflow_required", "title": "必须走项目工作流"}])
        self.assertTrue(summary["awaitingWorkflow"])
        self.assertIn("工作流", summary["reason"])

    def test_local_task_with_other_blockers_is_blocked(self):
        from app.services import delivery_truth
        task = SimpleNamespace(project_id=None, repo_id="", status="doing")
        summary = delivery_truth.blocked_summary(task, [
            {"code": "unverified_output", "title": "产出未核验"}])
        self.assertFalse(summary["awaitingWorkflow"])

    def test_workflow_blocker_mixed_with_others_is_blocked(self):
        """Do not hide a real blocker behind an outstanding workflow prerequisite."""
        from app.services import delivery_truth
        task = SimpleNamespace(project_id="proj-1", repo_id="", status="doing")
        summary = delivery_truth.blocked_summary(task, [
            {"code": "managed_workflow_required"},
            {"code": "unverified_output"}])
        self.assertFalse(summary["awaitingWorkflow"])


if __name__ == "__main__":
    unittest.main()
