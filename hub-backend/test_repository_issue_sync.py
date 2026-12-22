"""Isolated SQLite + real admin HTTP router tests for repository Issue sync.

Only upstream GitLab scan/start requests are mocked. No application lifespan,
business database, user client, scheduler daemon, or model is started.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, patch
import uuid

_module_temp = tempfile.TemporaryDirectory(prefix="soduwork-repository-issues-import-")
os.environ.update({
    "DATABASE_URL": "sqlite+aiosqlite:///" + (Path(_module_temp.name) / ".smoke-unused.db").as_posix(),
    "AUTH_SECRET": "isolated-repository-issues-test-signing-secret",
    "ADMIN_PASS": "isolated-repository-issues-bootstrap-password",
    "SODUWORK_ENV": "development", "CLUSTER_REDIS_URL": "",
    "POLL_INTERVAL_SECONDS": "0", "REPOSITORY_SYNC_INTERVAL_SECONDS": "0", "REPORT_AUTO": "false",
})

import httpx
from sqlalchemy import create_engine, event, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am, models
from app import project_context_models  # noqa: F401 - register workflow context tables
from app.auth import sign_token
from app.db import Base, get_session
from app.main import app
from app.repository_issue_models import RepositoryIssueLink as Link, RepositoryIssueMember as Member, RepositoryIssueSync as Sync
from app.services import aggregation, repository_issue_access as access, repository_issue_sync as sync, repository_issue_worker as worker, resource_leases
from app.services import ai_exec, ai_remote, device_auth, dispatch_identity, runner_hub, workflow_engine, workflow_runs

T0 = datetime(2026, 10, 23, 3, 0, tzinfo=timezone.utc)


def upstream(iid=1, *, created=None, **changes):
    return {"id": 1000 + iid, "iid": iid, "project_id": 149, "state": "opened",
        "created_at": (created or T0 + timedelta(seconds=1)).isoformat(),
        "title": "Issue " + str(iid), "description": "Original upstream description",
        "labels": ["type::bug"], "author": {"id": 42, "username": "bound.actor", "name": "External Author"},
        "assignees": [{"id": 114, "username": "external.same"}],
        "web_url": "https://git.example/Industrialagents/soduwork/-/issues/" + str(iid), **changes}


class RepositoryIssueSyncTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        # Build the complete real schema once, then copy it for each isolated
        # database. No test can observe another test's rows or transaction.
        cls.template_folder = tempfile.TemporaryDirectory(prefix="soduwork-issue-schema-")
        cls.template_path = Path(cls.template_folder.name) / "template.db"
        engine = create_engine("sqlite:///" + cls.template_path.as_posix())
        try:
            Base.metadata.create_all(engine)
        finally:
            engine.dispose()

    @classmethod
    def tearDownClass(cls):
        cls.template_folder.cleanup()

    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="soduwork-repository-issues-db-")
        self.db_path = Path(self.folder.name) / "fixture.db"
        shutil.copyfile(self.template_path, self.db_path)
        self.engine = create_async_engine("sqlite+aiosqlite:///" + self.db_path.as_posix())
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.sessions() as session:
            session.add_all([
                models.OrgUnit(id="org-a", name="A"), models.OrgUnit(id="org-b", name="B"),
                models.Role(id="role-manage", name="Fixture manager", permissions=["integration.manage", "task.view"]),
                models.Role(id="role-read", name="Fixture reader", permissions=["task.view"]),
                models.User(id="manager", username="manager", org_id="org-a", role_id="role-manage", is_active=True),
                models.User(id="other-manager", username="other-manager", org_id="org-b", role_id="role-manage", is_active=True),
                models.User(id="same-name", username="external.same", org_id="org-a", role_id="role-read", is_active=True),
                models.User(id="trusted", username="different.local", org_id="org-a", role_id="role-read", is_active=True),
                models.User(id="inactive", username="inactive", org_id="org-a", role_id="role-read", is_active=False),
                models.Client(id="trusted-device", name="Fixture", user_ref="trusted", auth_state="active"),
                models.Integration(id="integration", name="Fixture GitLab", type="gitlab", enabled=True,
                    config={"base_url": "https://git.example", "orgId": "org-a", "pullAuth": {
                        "user": "fixture-account", "secret": "fixture-secret", "kind": "token"}}),
                models.IntegrationBinding(id="binding", integration_id="integration", external_actor="bound.actor", client_id="trusted-device"),
                am.ScmRepository(id="catalog", integration_id="integration", org_id="org-a", provider="gitlab",
                    external_id="149", full_name="Industrialagents/soduwork", display_name="soduwork", active=True, archived=False),
                am.ScmRepository(id="other-catalog", integration_id="integration", org_id="org-b", provider="gitlab",
                    external_id="150", full_name="Other/private", display_name="private", active=True, archived=False),
            ])
            await session.commit()
        self.members = [{"id": 114, "username": "external.same", "name": "Same external name", "state": "active"},
            {"id": 42, "username": "bound.actor", "name": "Different local identity", "state": "active"}]
        self.issues = []
        self.clock = T0
        self.scan_patch = patch.object(sync.remote, "scan", side_effect=lambda *args: {"issues": deepcopy(self.issues), "members": deepcopy(self.members)})
        self.scanner = self.scan_patch.start()
        self.started_patch = patch.object(sync.remote, "started", return_value={"ok": True})
        self.started = self.started_patch.start()
        self.time_patch = patch.object(sync, "now", side_effect=lambda: self.clock)
        self.time_patch.start()
        self.session_patch = patch.object(worker, "SessionLocal", self.sessions)
        self.session_patch.start()
        self.old_overrides = dict(app.dependency_overrides)

        async def isolated_session():
            async with self.sessions() as session:
                yield session
        app.dependency_overrides[get_session] = isolated_session
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture.test")
        self.headers = {"Authorization": "Bearer " + sign_token("manager")}
        self.path = "/api/v1/admin/repository-catalog/catalog/issue-sync"

    async def asyncTearDown(self):
        await self.http.aclose()
        app.dependency_overrides.clear()
        app.dependency_overrides.update(self.old_overrides)
        self.session_patch.stop()
        self.time_patch.stop()
        self.scan_patch.stop()
        self.started_patch.stop()
        await self.engine.dispose()
        self.folder.cleanup()

    async def configure(self, enabled=True, label="处理中"):
        response = await self.http.put(self.path, headers=self.headers, json={"enabled": enabled, "startedLabel": label})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def run_once(self):
        response = await self.http.post(self.path + "/run", headers=self.headers)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def test_legacy_github_workflow_with_skipped_receipt_cannot_finish_the_task(self):
        from app.services.issue_auto_dispatch import execution_run_id

        workflow = {"nodes": [{"key": "merge", "type": "merge"},
                              {"key": "receipt", "type": "publish", "dependsOn": ["merge"],
                               "config": {"when": {"node": "merge", "equals": True}}}]}
        await self.github_delivery_project(workflow)
        task_id = "legacy-conditional-receipt"
        run_id = execution_run_id(task_id)
        async with self.sessions() as session:
            session.add_all([
                models.Task(id=task_id, title="Synthetic issue", origin="github_issue", status="doing"),
                am.WorkflowRun(id=run_id, task_id=task_id, state="running", plugin_id="issue-plugin",
                               plugin_version_id="issue-version"),
                am.NodeRun(run_id=run_id, node_key="merge", node_type="merge", state="succeeded",
                           idempotency_key=run_id + ":merge", output={"ok": True, "stage": "merged"}),
            ])
            await session.commit()
            await workflow_engine._schedule_locked(session, run_id)
            self.assertEqual((await session.get(am.WorkflowRun, run_id)).state, "failed")
            self.assertNotEqual((await session.get(models.Task, task_id)).status, "done")
            receipt = await session.scalar(select(am.NodeRun).where(
                am.NodeRun.run_id == run_id, am.NodeRun.node_key == "receipt"))
            self.assertEqual((receipt.state, receipt.output["failureKind"]), ("failed", "contract"))

    async def test_opted_in_gitlab_issue_waits_for_an_eligible_runner(self):
        await self.configure()
        async with self.sessions() as session:
            session.add_all([
                models.Project(id="issue-project", name="Delivery", org_id="org-a", owner_user_id="trusted"),
                models.Repo(id="issue-repo", project_id="issue-project", org_id="org-a",
                            source_repository_id="catalog", git_url="https://git.example/Industrialagents/soduwork.git",
                            default_branch="main", merge_branch="main"),
                am.ProjectAutomationProfile(project_id="issue-project", config={
                    "issueDelivery": {"catalogId": "catalog", "repoId": "issue-repo",
                                      "autoRun": True, "fallbackToOwner": False},
                }),
                models.Project(id="archived-project", name="Archived delivery", org_id="org-a",
                               status="archived", is_archived=True),
                am.ProjectAutomationProfile(project_id="archived-project", config={
                    "issueDelivery": {"catalogId": "catalog", "autoRun": True},
                }),
            ])
            await session.commit()
        self.issues = [upstream(45, assignees=[{"id": 42, "username": "bound.actor"}]),
                       upstream(46, assignees=[])]
        imported = await self.run_once()
        self.assertEqual(imported["created"], 2)
        self.assertEqual(imported["autoDispatch"], {"started": 0, "pending": 2})
        repeated = await self.run_once()
        self.assertEqual(repeated["created"], 0)
        self.assertEqual(repeated["autoDispatch"]["started"], 0)
        response = await self.http.get("/api/v1/admin/projects/issue-project", headers=self.headers)
        self.assertEqual(response.status_code, 200, response.text)
        assigned, unassigned = sorted(response.json()["tasks"], key=lambda row: row["title"])
        self.assertEqual(assigned["assigneeUserId"], "trusted")
        self.assertEqual(assigned["ownerClientId"], "trusted-device")
        self.assertEqual(assigned["workRouting"]["issueDelivery"]["reason"], "DEVICE_UNAVAILABLE")
        self.assertIsNone(unassigned["assigneeUserId"])
        self.assertEqual(unassigned["workRouting"]["issueDelivery"]["reason"], "ASSIGNEE_REQUIRED")

    async def github_delivery_project(self, workflow):
        async with self.sessions() as session:
            session.add_all([
                models.Client(id="busy-pi-device", name="Newer Pi device", user_ref="trusted",
                              auth_state="active", last_seen_at=T0 + timedelta(seconds=20)),
                models.Integration(id="github-integration", name="Fixture GitHub", type="github", enabled=True,
                    config={"base_url": "https://github.com", "orgId": "org-a", "pullAuth": {
                        "user": "github-account", "secret": "github-fixture-token", "kind": "token"}}),
                am.ScmRepository(id="github-catalog", integration_id="github-integration", org_id="org-a",
                    provider="github", external_id="149", full_name="example/soduwork",
                    default_branch="main", active=True, archived=False),
                models.Project(id="issue-project", name="Delivery", org_id="org-a", owner_user_id="trusted"),
                models.Repo(id="issue-repo", name="fixture", project_id="issue-project", org_id="org-a",
                    source_repository_id="github-catalog", git_url="https://github.com/example/soduwork.git",
                    default_branch="main", merge_branch="main"),
                am.Plugin(id="issue-plugin", key="issue-delivery-fixture", name="Issue delivery",
                    enabled=True, org_id="org-a"),
                am.PluginVersion(id="issue-version", plugin_id="issue-plugin", version="1.0.0",
                    checksum="issue-delivery-fixture", workflow=workflow, trust_state="approved", enabled=True),
                am.PluginBinding(id="issue-binding", plugin_id="issue-plugin", version_id="issue-version",
                    org_id="org-a", project_id="issue-project"),
                am.ProjectAutomationProfile(project_id="issue-project", enabled=False, config={
                    "issueDelivery": {"catalogId": "github-catalog", "repoId": "issue-repo",
                        "bindingId": "issue-binding", "agentKind": "local:codex",
                        "autoRun": True, "fallbackToOwner": True},
                }),
            ])
            await session.commit()
        runner = runner_hub._Runner(None, {
            "runnerId": "fixture-runner", "clientId": "trusted-device", "host": "isolated-device",
            "version": "1.13.3", "bootId": "fixture-boot", "inventoryReady": True,
            "agents": [{"key": "codex", "name": "Codex", "auth": "authed"}],
            "tags": [runner_hub.CLIENT_TAG], "workRoot": "X:/isolated-workspace",
            "capabilities": {"schemaVersion": 3, "available": ["files", "repository", "terminal"]},
        })
        runner.ready = True
        runner.dispatch_mode = "accepting"
        return runner

    async def test_github_auto_delivery_retries_preflight_and_creates_only_one_workflow(self):
        runner = await self.github_delivery_project({"nodes": [
            {"key": "implement", "type": "ai", "name": "Implement",
             "outputs": [{"key": "change", "kind": "git", "required": True}],
             "config": {"deliveryMode": "git"}},
            {"key": "approval", "type": "human_review", "dependsOn": ["implement"],
             "config": {"action": "merge", "requireCodeVersion": True}},
            {"key": "merge", "type": "merge", "dependsOn": ["approval"]},
            {"key": "receipt", "type": "publish", "dependsOn": ["merge"]},
        ]})
        pi_runner = runner_hub._Runner(None, {
            "runnerId": "fixture-pi-runner", "clientId": "busy-pi-device", "host": "newer-device",
            "version": "1.13.3", "bootId": "fixture-pi-boot", "inventoryReady": True,
            "agents": [{"key": "pi", "name": "Pi", "auth": "authed"},
                       {"key": "codex", "name": "Codex", "auth": "unauthed"}],
            "tags": [runner_hub.CLIENT_TAG], "workRoot": "X:/isolated-pi-workspace",
            "capabilities": {"schemaVersion": 3, "available": ["files", "repository", "terminal"]},
        })
        pi_runner.ready = True
        pi_runner.dispatch_mode = "accepting"
        source_ready = False
        workflow_ready = False
        source_probes = []
        dispatches = []
        start_workflow = workflow_runs.start_with_id

        async def start_with_id(*args, **kwargs):
            if not workflow_ready:
                raise ValueError("Fixture preflight failure")
            return await start_workflow(*args, **kwargs)

        def rpc(node, operation, data, **kwargs):
            if operation == "git.probe":
                self.assertEqual(data["payload"]["target"], "main")
                source_probes.append(node.id)
                readable = source_ready and node is runner
                return {"ok": readable, "data": {"ok": readable}}
            self.assertIs(node, runner)
            if operation == "job.dispatch":
                dispatches.append(data)
                return {"ok": True, "data": {"ref": dispatch_identity.execution_ref(data["dispatchId"]) or str(uuid.uuid4()),
                    "identifier": "fixture-delivery", "state": "running", "dispatchId": data["dispatchId"]}}
            if operation == "job.status":
                return {"ok": True, "data": {"ref": data["ref"], "state": "running"}}
            raise AssertionError("Unexpected Runner operation " + operation)

        self.path = "/api/v1/admin/repository-catalog/github-catalog/issue-sync"
        issues = []
        with patch.object(sync.github_remote, "scan", side_effect=lambda *args: {
                "issues": deepcopy(issues), "members": []}), \
                patch.object(sync.github_remote, "started", return_value={"ok": True}), \
                patch.object(runner_hub, "_RUNNERS", {runner.id: runner, pi_runner.id: pi_runner}), \
                patch.object(runner_hub, "call_sync", side_effect=rpc), \
                patch.object(workflow_runs, "start_with_id", side_effect=start_with_id):
            await self.configure()
            issues.append(upstream(46, assignees=[], web_url="https://github.com/example/soduwork/issues/46"))
            first = await self.run_once()
            self.assertEqual(first["created"], 1)
            self.assertEqual(first["autoDispatch"], {"started": 0, "pending": 1})
            self.assertEqual(dispatches, [])
            self.assertEqual(source_probes, [runner.id])
            source_ready = True
            blocked = await self.run_once()
            self.assertEqual(blocked["autoDispatch"], {"started": 0, "pending": 1})
            async with self.sessions() as session:
                logs = list(await session.scalars(select(models.AuditLog).where(
                    models.AuditLog.action == "repository.issue_sync.run",
                    models.AuditLog.target_id == "github-catalog")))
            self.assertEqual([(row.actor_id, row.actor_org_id) for row in logs],
                             [("manager", "org-a"), ("manager", "org-a")])
            workflow_ready = True
            # A configured device is binding even when another one can read the branch.
            pi_runner.agents[1]["auth"] = "authed"
            async with self.sessions() as session:
                task = await session.scalar(select(models.Task))
                task.owner_client_id = pi_runner.client_id
                await session.commit()
                source_probes.clear()
                self.assertEqual(await worker.issue_auto_dispatch.dispatch_for_catalog(session, "github-catalog"),
                                 {"started": 0, "pending": 1})
                self.assertEqual(source_probes, [pi_runner.id])
                task.owner_client_id = None
                integration = await session.get(models.Integration, "github-integration")
                integration.enabled = False
                await session.commit()
                self.assertEqual(await worker.issue_auto_dispatch.dispatch_for_catalog(session, "github-catalog"),
                                 {"started": 0, "pending": 0})
                self.assertEqual(source_probes, [pi_runner.id])
                integration.enabled = True
                await session.commit()
            source_probes.clear()
            resumed = await self.run_once()
            self.assertEqual(resumed["created"], 0)
            self.assertEqual(resumed["autoDispatch"], {"started": 1, "pending": 0})
            self.assertEqual(source_probes, [pi_runner.id, runner.id])
            repeated = await self.run_once()
            self.assertEqual(repeated["created"], 0)
            self.assertEqual(repeated["autoDispatch"], {"started": 0, "pending": 0})
            async with self.sessions() as session:
                await workflow_engine.tick(session)
                run = await session.scalar(select(am.WorkflowRun))
                run_status = await workflow_engine.run_api(session, run)
                self.assertEqual(len(dispatches), 1, run_status.get("nodes"))
                self.assertEqual(dispatches[0]["ctx"]["repo"]["id"], "issue-repo")
                node = await session.scalar(select(am.NodeRun).where(am.NodeRun.run_id == run.id))
                task = await session.get(models.Task, run.task_id)
                ref, run_id, task_id = node.executor["ref"], run.id, task.id
                self.assertTrue(ref, run_status.get("nodes"))
                self.assertIsNotNone(await session.scalar(select(am.ExecutionSession).where(
                    am.ExecutionSession.task_id == task_id, am.ExecutionSession.ref == ref)), run_status.get("nodes"))
                run.state, node.state, task.status = "failed", "failed", "todo"
                node.error = "fatal: Needed a single revision"
                client = await session.get(models.Client, "trusted-device")
                headers = {"Authorization": "Device " + device_auth.issue_session(client)[0]}
                different_device = await session.get(models.Client, "busy-pi-device")
                different_headers = {"Authorization": "Device " + device_auth.issue_session(different_device)[0]}
                await session.commit()

            session_route = f"/api/v1/tasks/{task_id}/ai-session?ref={ref}"
            with patch.object(ai_remote, "read_session", return_value={"ok": False, "items": []}):
                page = (await self.http.get(session_route, headers=headers)).json()
            self.assertFalse(page["canSend"], {k: page.get(k) for k in (
                "ok", "ref", "workflowRunId", "status", "error")})
            self.assertEqual(page["workflowRecovery"]["runId"], run_id)
            self.assertEqual(page["workflowRecovery"]["ref"], ref)
            self.assertTrue(page["workflowRecovery"]["canRetry"])
            self.assertNotIn("fatal:", page["workflowRecovery"]["reason"])
            self.assertFalse(page.get("canStartFollowup"))
            # Recent can read the owner's finished implementation while the parent
            # workflow waits at a later review gate. Neither permits steering the task.
            with patch.object(ai_remote, "read_session", return_value={"ok": False, "items": []}):
                async with self.sessions() as session:
                    run = await session.get(am.WorkflowRun, run_id)
                    execution = await session.scalar(select(am.ExecutionSession).where(
                        am.ExecutionSession.task_id == task_id, am.ExecutionSession.ref == ref))
                    node = await session.get(am.NodeRun, execution.node_run_id)
                    original = run.state, run.current_nodes, node.state, execution.state
                    run.state = "running"
                    review = am.NodeRun(run_id=run_id, node_key="approval", node_type="human_review",
                        state="waiting_human", idempotency_key="fixture-pending-review")
                    session.add(review)
                    run.current_nodes = ["approval"]
                    for node_state, execution_state, readable in (
                        ("running", "done", False), ("succeeded", "running", False), ("succeeded", "done", True),
                    ):
                        node.state, execution.state = node_state, execution_state
                        await session.commit()
                        checked = (await self.http.get(session_route, headers=headers)).json()
                        self.assertEqual(bool(checked.get("canOpenHistoryCopy")), readable)
                        self.assertFalse(checked.get("canStartFollowup"))
                        self.assertFalse(checked["canSend"])
                    other = (await self.http.get(session_route, headers=different_headers)).json()
                    self.assertFalse(other.get("canOpenHistoryCopy"))
                    parallel = am.NodeRun(run_id=run_id, node_key="validation", node_type="ai",
                        state="running", idempotency_key="fixture-parallel-validation")
                    session.add(parallel)
                    run.current_nodes = ["approval", "validation"]
                    await session.commit()
                    active = (await self.http.get(session_route, headers=headers)).json()
                    self.assertFalse(active.get("canOpenHistoryCopy"))
                    await session.delete(parallel)
                    await session.delete(review)
                    run.state, run.current_nodes, node.state, execution.state = original
                    await session.commit()
                for state in ("succeeded", "waiting_human", "failed"):
                    async with self.sessions() as session:
                        (await session.get(am.WorkflowRun, run_id)).state = state
                        await session.commit()
                    checked = (await self.http.get(session_route, headers=headers)).json()
                    self.assertEqual(bool(checked.get("canStartFollowup")), state == "succeeded")
                    self.assertFalse(checked["canSend"])
                    if state == "succeeded":
                        other_page = (await self.http.get(session_route, headers=different_headers)).json()
                        self.assertFalse(other_page.get("canStartFollowup"))
            reply = await self.http.post(f"/api/v1/tasks/{task_id}/ai-say", headers=headers,
                                         json={"expectedRef": ref, "text": "Cannot steer old evidence"})
            self.assertEqual(reply.status_code, 409)
            retry = f"/api/v1/plugin-runs/{run_id}/retry-gate"
            payload = {"nodeKey": "implement", "sourceRef": ref, "instruction": "Run the repository tests."}
            for denied_headers, denied_payload, status in (
                (different_headers, payload, 404),
                (headers, {**payload, "sourceRef": "different-attempt"}, 409),
                (headers, {**payload, "execution": {"agentKind": "local:pi"}}, 409),
            ):
                response = await self.http.post(retry, headers=denied_headers, json=denied_payload)
                self.assertEqual(response.status_code, status, response.text)
            response = await self.http.post(retry, headers=headers, json=payload)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["node"]["attempt"], 2)
            with patch.object(ai_remote, "read_session", return_value={"ok": False, "items": []}):
                old_page = (await self.http.get(session_route, headers=headers)).json()
            self.assertFalse(old_page.get("canStartFollowup"))
            self.assertFalse(old_page.get("canOpenHistoryCopy"))
            self.assertNotIn("workflowRecovery", old_page)
            self.assertEqual(old_page["workflowAttempt"], {"attempt": 2, "state": "queued", "latestRef": ""})
            replay = await self.http.post(retry, headers=headers, json=payload)
            self.assertEqual(replay.status_code, 409, replay.text)
            async with self.sessions() as session:
                await workflow_engine.tick(session)
            self.assertEqual(len(dispatches), 2)
            self.assertIn(payload["instruction"], dispatches[-1]["ctx"]["brief"])
            with patch.object(ai_remote, "read_session", return_value={"ok": False, "items": []}):
                old_page = (await self.http.get(session_route, headers=headers)).json()
                latest_page = (await self.http.get(f"/api/v1/tasks/{task_id}/ai-session", headers=headers)).json()
            self.assertEqual(old_page["ref"], ref)
            self.assertNotEqual(latest_page["ref"], ref)
            self.assertEqual(old_page["workflowAttempt"]["latestRef"], latest_page["ref"])

    async def test_builtin_github_delivery_completes_after_approved_pull_and_source_closure(self):
        await self._github_delivery(claimed=False)

    async def test_claim_bot_opens_a_single_github_pull_before_human_review_and_never_auto_merges(self):
        await self._github_delivery(claimed=True)

    async def test_project_bot_takes_shared_issue_once_and_reaches_human_merge_gate(self):
        await self._github_delivery(claimed=True, project_pickup=True)

    async def _pending_github_issue(self, *, fallback):
        manifest = Path(__file__).parent / "plugins" / "issue-code-delivery.json"
        runner = await self.github_delivery_project(json.loads(manifest.read_text(encoding="utf-8"))["workflow"])
        async with self.sessions.begin() as session:
            profile = await session.get(am.ProjectAutomationProfile, "issue-project")
            profile.config = {"issueDelivery": {**profile.config["issueDelivery"], "fallbackToOwner": fallback,
                                                "executionClientId": "trusted-device"}}
            device = await session.get(models.Client, "trusted-device")
            headers = {"Authorization": "Device " + device_auth.issue_session(device)[0]}

        self.path = "/api/v1/admin/repository-catalog/github-catalog/issue-sync"
        self.enterContext(patch.object(sync.github_remote, "scan",
            side_effect=lambda *args: {"issues": self.issues, "members": []}))
        runners = self.enterContext(patch.object(runner_hub, "_RUNNERS", {}))
        self.enterContext(patch.object(worker.issue_auto_dispatch, "_probe_source", return_value=""))
        await self.configure()
        self.issues = [upstream(48, assignees=[], web_url="https://github.com/example/soduwork/issues/48")]
        self.assertEqual((await self.run_once())["autoDispatch"], {"started": 0, "pending": 1})
        runners[runner.id] = runner
        return headers

    async def test_releasing_source_assignment_prevents_redispatch_when_runner_returns(self):
        headers = await self._pending_github_issue(fallback=True)
        async with self.sessions() as session:
            tid = await session.scalar(select(models.Task.id))
        release = await self.http.post(f"/api/v1/tasks/{tid}/release", headers=headers, json={})
        self.assertEqual(release.status_code, 200, release.text)
        self.assertEqual((await self.run_once())["autoDispatch"], {"started": 0, "pending": 1})
        picked = await self.http.post("/api/v1/team/inbox/claim-next", headers=headers,
                                      json={"projectId": "issue-project", "includePool": True})
        self.assertEqual(picked.json().get("state"), "empty", picked.text)
        async with self.sessions() as session:
            task = await session.get(models.Task, tid)
            self.assertIsNone(task.assignee_user_id)
            self.assertIsNone(task.owner_client_id)
            self.assertIsNone(await session.scalar(select(am.WorkflowRun.id)))

    async def test_released_project_pickup_does_not_block_a_new_manual_claim(self):
        headers = await self._pending_github_issue(fallback=False)
        picked = await self.http.post("/api/v1/team/inbox/claim-next", headers=headers,
                                      json={"projectId": "issue-project", "includePool": True})
        self.assertEqual(picked.json().get("state"), "claimed", picked.text)
        tid = picked.json()["taskId"]
        self.assertEqual((await self.run_once())["autoDispatch"], {"started": 0, "pending": 0})

        # Even the same user on the same device can change how they take the work.
        for path in (f"tasks/{tid}/release", f"team/inbox/{tid}/claim"):
            response = await self.http.post("/api/v1/" + path, headers=headers, json={})
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((await self.run_once())["autoDispatch"], {"started": 1, "pending": 0})
        self.assertEqual((await self.run_once())["autoDispatch"], {"started": 0, "pending": 0})

    async def test_gitlab_claim_resolves_explicit_repository_before_and_after_import_without_auto_run(self):
        await self._claim_mapping("catalog")

    async def test_github_claim_resolves_explicit_repository_before_and_after_import_without_auto_run(self):
        self.path = "/api/v1/admin/repository-catalog/github-catalog/issue-sync"
        self.enterContext(patch.object(sync.github_remote, "scan",
                                      side_effect=lambda *args: {"issues": self.issues, "members": []}))
        await self._claim_mapping("github-catalog")

    async def _claim_mapping(self, catalog_id):
        manifest = Path(__file__).parent / "plugins" / "issue-code-delivery.json"
        await self.github_delivery_project(json.loads(manifest.read_text(encoding="utf-8"))["workflow"])
        async with self.sessions() as session:
            profile = await session.get(am.ProjectAutomationProfile, "issue-project")
            settings = {**profile.config["issueDelivery"], "catalogId": catalog_id, "autoRun": False,
                        "fallbackToOwner": False}
            profile.config = {}
            repo = await session.get(models.Repo, "issue-repo")
            repo.source_repository_id = ""
            client = await session.get(models.Client, "trusted-device")
            headers = {"Authorization": "Device " + device_auth.issue_session(client)[0]}
            await session.commit()
            await self.configure()
            self.issues = [upstream(61, assignees=[]), upstream(62, assignees=[])]
            self.assertEqual((await self.run_once())["created"], 2)
            first, other = (await session.scalars(select(models.Task).order_by(models.Task.title))).all()
            self.assertEqual((first.project_id, first.repo_id), (None, ""))
            # An existing local project assignment must never be silently replaced.
            session.add(models.Project(id="other", name="Other", org_id="org-a", owner_user_id="trusted"))
            other.project_id = "other"
            profile.config = {"issueDelivery": settings}
            repo.source_repository_id = catalog_id
            # A second local branch makes the generic GitHub heuristic ambiguous.
            session.add(models.Repo(id="other-branch", project_id="other", org_id="org-a",
                                    source_repository_id=catalog_id, default_branch="main"))
            await session.commit()
            self.issues.append(upstream(63, assignees=[]))
            self.assertEqual((await self.run_once())["created"], 1)
            last = await session.scalar(select(models.Task).where(models.Task.title == "Issue 63"))
            self.assertEqual((last.project_id, last.repo_id), ("issue-project", "issue-repo"))
            await session.commit()
            for task in (first, last, other):
                response = await self.http.post(f"/api/v1/team/inbox/{task.id}/claim", headers=headers)
                self.assertEqual(response.status_code, 200, response.text)
                detail = await self.http.get(f"/api/v1/tasks/{task.id}", headers=headers)
                self.assertEqual(detail.status_code, 200, detail.text)
                for item in (response.json()["task"], detail.json()):
                    expected = ("other", "") if task is other else ("issue-project", "issue-repo")
                    self.assertEqual((item["projectId"], item["repoId"]), expected)
                    self.assertEqual(item["repositoryIssue"]["catalogId"], catalog_id)
                    self.assertFalse(item["repositoryIssue"]["startedAt"])
                    self.assertEqual(item["requirementStage"], "ready")
                    self.assertEqual(item["ownerClientId"], "trusted-device")
                    self.assertEqual(item["assigneeUserId"], "trusted")
                    self.assertTrue(item["canViewExecution"])
                    self.assertFalse(item["canClaim"])
                    self.assertFalse(item["workRouting"].get("issueDelivery"))
            self.assertIsNone(await session.scalar(select(am.WorkflowRun.id)))
            self.assertIsNone(await session.scalar(select(models.TaskEvent.id).where(
                models.TaskEvent.kind == "issue.auto_dispatch_enrolled")))

    def _delivery_rpc(self, runner, operations, get_branch, head, access=None):
        def rpc(device, operation, data, **kwargs):
            self.assertIs(device, runner)
            operations.append(operation)
            branch = get_branch()
            if operation == "git.probe":
                result = {"ok": True}
            elif operation == "job.dispatch":
                self.assertEqual(data["cli"], "codex")
                self.assertEqual(data["ctx"].get("issueExecutionAccess"), access)
                result = {"ref": str(uuid.uuid5(uuid.NAMESPACE_URL, data["dispatchId"])), "state": "running",
                          "identifier": "synthetic-delivery", "dispatchId": data["dispatchId"]}
            elif operation == "job.status":
                result = {"ok": True, "done": True, "state": "completed", "gitHead": head,
                          "gitRemoteBranch": branch, "baseHead": "c"*40, "finalText": "Fixture change tested."}
            elif operation == "git.inspect":
                self.assertEqual((data["payload"]["branch"], data["payload"]["target"]), (branch, "main"))
                result = {"ok": True, "head": head, "commits": [{"sha": head, "subject": "Fixture change"}],
                          "files": ["fixture.txt"], "containsTarget": True, "changesFromWorkBase": True}
            else:
                self.fail("Unexpected Runner operation: " + operation)
            return {"ok": True, "data": result}
        return rpc

    async def test_claim_bot_resumes_pending_gitlab_import_and_finishes_after_verified_merge(self):
        from http.server import ThreadingHTTPServer
        from types import SimpleNamespace
        from app.connectors import gitlab_merge_requests
        from app.services import release_control
        from test_gitlab_repository_issues import Handler

        manifest = Path(__file__).parent / "plugins" / "issue-code-delivery.json"
        runner = await self.github_delivery_project(json.loads(manifest.read_text(encoding="utf-8"))["workflow"])
        async with self.sessions() as session:
            role = await session.get(models.Role, "role-manage")
            role.permissions = [*role.permissions, "delivery.merge"]
            catalog = await session.get(am.ScmRepository, "catalog")
            catalog.web_url = "https://git.example/Industrialagents/soduwork"
            catalog.clone_url = catalog.web_url + ".git"
            repo = await session.get(models.Repo, "issue-repo")
            repo.git_url, repo.source_repository_id = catalog.clone_url, catalog.id
            profile = await session.get(am.ProjectAutomationProfile, "issue-project")
            profile.config = {"issueDelivery": {**profile.config["issueDelivery"], "catalogId": "catalog",
                                                "executionClientId": "trusted-device"}}
            client = await session.get(models.Client, "trusted-device")
            headers = {"Authorization": "Device " + device_auth.issue_session(client)[0]}
            await session.commit()
        await self.configure()
        self.issues = [upstream(1, assignees=[{"id": 42, "username": "bound.actor"}])]
        self.assertEqual((await self.run_once())["autoDispatch"], {"started": 0, "pending": 1})

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        remote = server.fixture = SimpleNamespace(current=deepcopy(self.issues[0]), target="main", requests=[],
                                                   redirect="", api_error=0)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        config = {"base_url": f"http://127.0.0.1:{server.server_port}", "token": "fixture-token"}
        self.enterContext(patch.object(gitlab_merge_requests, "_Client",
            side_effect=lambda _, external_id: sync.remote._Client(config, external_id)))
        self.enterContext(patch.object(runner_hub, "_RUNNERS", {runner.id: runner}))
        operations = []
        rpc = self._delivery_rpc(runner, operations, lambda: remote.branch, "a" * 40)
        self.enterContext(patch.object(runner_hub, "call_sync", side_effect=rpc))
        async with self.sessions() as session:
            task = await session.scalar(select(models.Task))
            remote.branch = "fix/" + task.id
            payload = {"projectId": task.project_id, "repoId": task.repo_id,
                       "catalogId": "catalog", "requirementVersion": task.requirement_version}
            await session.commit()
            unclaimed = await self.http.post(f"/api/v1/team/inbox/{task.id}/dispatch-issue",
                                             headers=headers, json={**payload, "requireClaim": True})
            self.assertEqual(unclaimed.json()["state"], "skipped", unclaimed.text)
            self.assertIn("主动认领", unclaimed.json()["detail"])
            unclaimed = await self.http.post(f"/api/v1/team/inbox/{task.id}/dispatch-issue", headers=headers,
                                             json={**payload, "agentId": "codex", "accessMode": "full"})
            self.assertIn("主动认领", unclaimed.json()["detail"])
            response = await self.http.post(f"/api/v1/team/inbox/{task.id}/dispatch-issue", headers=headers, json=payload)
            self.assertEqual(response.json()["state"], "started", response.text)
            self.assertEqual((await self.run_once())["autoDispatch"], {"started": 0, "pending": 0})
            for _ in range(5):
                await workflow_engine.tick(session)
                gate = await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.action == "merge"))
                if gate:
                    break
            run = await session.scalar(select(am.WorkflowRun))
            self.assertIsNotNone(gate, await workflow_engine.run_api(session, run))
            await session.refresh(task)
            self.assertEqual(task.work_routing["issueDelivery"]["pullRequest"]["url"],
                             "https://git.example/Industrialagents/soduwork/-/merge_requests/7")
            self.assertEqual(remote.mr["state"], "opened")
            self.assertEqual([r["method"] for r in remote.requests if r["method"] != "GET"], ["POST"])
            remote.mr.update(detailed_merge_status="mergeable", head_pipeline={"status": "success"})
            reviewer = await session.get(models.User, "manager")
            approved = await release_control.decide(session, task, reviewer, action="merge", decision="approve",
                artifact_version_id=gate.artifact_version_id, request_id=gate.id)
            self.assertTrue(approved.get("ok"), approved)
            for _ in range(8):
                await workflow_engine.tick(session)
                await session.refresh(run)
                if run.state in ("succeeded", "failed"):
                    break
            self.assertEqual(run.state, "succeeded", await workflow_engine.run_api(session, run))
            await session.refresh(task)
            self.assertEqual((task.status, remote.mr["state"], remote.current["state"]), ("done", "merged", "closed"))
            self.assertEqual([r["method"] for r in remote.requests if r["method"] != "GET"], ["POST", "PUT", "PUT"])
            self.assertEqual(operations.count("job.dispatch"), 1)

    async def _check_claim_preflight(self, task_id, dispatch, headers, payload):
        from app.connectors.github import GitHubConnectionError, GitHubHTTPError
        from app.connectors.gitlab_repository_issues import GitLabConnectionError, GitLabHTTPError
        from app.services import github_issue_pull_requests, issue_auto_dispatch, requirement_edit_policy

        async def check(code, retryable):
            response = await self.http.post(dispatch, headers=headers, json=payload)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertNotIn("private-fixture", response.text)
            data = response.json()
            self.assertEqual(data["preflightCode"], code, response.text)
            self.assertIs(data["retryable"], retryable)
            self.assertEqual(data["state"], "pending" if retryable else "skipped")
            return data["reason"]

        for error, code, retryable in (
            (GitHubHTTPError(403, "GET"), "ISSUE_FORBIDDEN", False),
            (GitHubHTTPError(403, "GET", rate_limited=True), "ISSUE_UNAVAILABLE", True),
            (GitLabHTTPError(404, "GET"), "ISSUE_NOT_FOUND", False),
            (GitLabHTTPError(503, "GET"), "ISSUE_UNAVAILABLE", True),
            (GitHubConnectionError("private-fixture"), "ISSUE_UNAVAILABLE", True),
            (GitLabConnectionError("private-fixture"), "ISSUE_UNAVAILABLE", True),
            (ValueError("private-fixture"), "ISSUE_INVALID", False),
        ):
            with self.subTest(error=error, code=code), patch.object(
                    github_issue_pull_requests, "issue_open", side_effect=error):
                self.assertEqual(await check(code, retryable), "SOURCE_UNAVAILABLE")
        with patch.object(github_issue_pull_requests, "issue_open", return_value=None):
            await check("ISSUE_INVALID", False)
        with patch.object(issue_auto_dispatch, "_eligible_users", return_value=set()):
            await check("CLAIM_FORBIDDEN", False)
        with patch.object(runner_hub, "supports_capabilities", return_value=False):
            await check("CLAIM_FORBIDDEN", False)
        with patch.object(runner_hub, "call_sync", return_value={
                "ok": False, "capabilityPreflight": {"ok": False}, "error": "private-fixture"}):
            await check("CLAIM_FORBIDDEN", False)
        with patch.object(github_issue_pull_requests, "issue_open", side_effect=TimeoutError()), \
                patch.object(requirement_edit_policy, "facts_many", return_value={
                    task_id: (False, requirement_edit_policy.PENDING_REASON)}):
            await check("NOT_READY", False)
        for error, code, retryable in (
            ("Failed to connect to private-fixture", "BRANCH_UNAVAILABLE", True),
            ("Authentication failed for private-fixture", "BRANCH_FORBIDDEN", False),
            ("The requested URL returned error: 403 private-fixture", "BRANCH_FORBIDDEN", False),
            ("couldn't find remote ref private-fixture", "BRANCH_INVALID", False),
        ):
            with self.subTest(code=code), patch.object(runner_hub, "call_sync", return_value={
                    "ok": False, "data": {"ok": False, "error": error}}):
                self.assertEqual(await check(code, retryable), "SOURCE_UNAVAILABLE")
        for response in ({}, {"ok": True, "data": "private-fixture"},
                         {"ok": False, "uncertain": True, "error": "timeout"}):
            with patch.object(runner_hub, "call_sync", return_value=response):
                await check("PREFLIGHT_FAILED", False)

    async def _check_claim_review_retry(self, session, task, remote, headers, operations):
        from app.connectors.github import GitHubHTTPError
        from app.services import release_control, workflow_contracts

        # This GET lists PRs after the implementation has pushed its verified commit.
        with patch.object(remote, "pages", side_effect=GitHubHTTPError(403, "GET")):
            for _ in range(5):
                await workflow_engine.tick(session)
                run = await session.scalar(select(am.WorkflowRun).execution_options(populate_existing=True))
                if run.state == "failed":
                    break
        await session.refresh(task)
        self.assertEqual(run.state, "failed")
        self.assertEqual(task.status, "todo")
        self.assertIn("GitHub", run.error)
        self.assertIn("403", run.error)
        self.assertIn("重试当前关口", run.error)
        self.assertFalse(await session.scalar(select(am.ApprovalRequest.id)))
        self.assertFalse(remote.writes)
        self.assertEqual(operations.count("job.dispatch"), 1)
        candidate = await release_control.latest_artifact(session, task.id, stream="delivery")
        self.assertEqual(candidate.commit_sha, remote.head)
        api = await workflow_engine.run_api(session, run)
        review = next(node for node in api["nodes"] if node["type"] == "human_review")
        self.assertTrue(review["diagnosis"]["retryable"])
        self.assertEqual(review["output"]["failureKind"], "authorization")
        self.assertEqual(review["output"]["failureCode"], "ISSUE_REVIEW_FORBIDDEN")
        self.assertEqual(review["output"]["artifactVersionId"], candidate.id)
        self.assertTrue(workflow_contracts.rework_forbidden(review["output"]))
        self.assertTrue(workflow_contracts.terminal_failure(review["output"]))
        await session.commit()
        detail = await self.http.get(f"/api/v1/tasks/{task.id}", headers=headers)
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertEqual(detail.json()["requirementStage"], "delivering")
        self.assertEqual(detail.json()["issueDeliveryBlock"], "review_access")
        self.assertFalse(detail.json()["canSubmitReview"] or detail.json()["canReview"])

        response = await self.http.post(f"/api/v1/plugin-runs/{run.id}/retry-gate",
                                        headers=headers, json={"nodeKey": review["key"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["node"]["attempt"], 2)
        self.assertEqual(response.json()["node"]["type"], "human_review")

    async def _github_delivery(self, *, claimed, project_pickup=False):
        from app.connectors import github_pull_requests
        from app.connectors.github import _Client
        from app.services import release_control
        from test_github_pull_requests import GitHub

        manifest = Path(__file__).parent / "plugins" / "issue-code-delivery.json"
        runner = await self.github_delivery_project(json.loads(manifest.read_text(encoding="utf-8"))["workflow"])
        async with self.sessions() as session:
            manager_role = await session.get(models.Role, "role-manage")
            manager_role.permissions = [*manager_role.permissions, "delivery.merge"]
            catalog = await session.get(am.ScmRepository, "github-catalog")
            catalog.clone_url = "https://github.com/example/soduwork.git"
            catalog.web_url = "https://github.com/example/soduwork"
            if claimed:
                profile = await session.get(am.ProjectAutomationProfile, "issue-project")
                profile.config = {"issueDelivery": {**profile.config["issueDelivery"],
                                                     "agentKind": "local:pi", "fallbackToOwner": False, "autoRun": False}}
                runner.agents = [{"key": "pi", "name": "Pi"}]
            await session.commit()

        head, merged = "a"*40, "b"*40
        branch = ""
        operations = []
        access = {"agentId": "codex", "mode": "full", "clientId": "trusted-device"} if claimed else None
        rpc = self._delivery_rpc(runner, operations, lambda: branch, head, access)

        issue = upstream(47, assignees=[], web_url="https://github.com/example/soduwork/issues/47")
        confirmation = {"repositoryId": "149", "number": 47, "issueId": "1047", "state": "closed"}
        self.path = "/api/v1/admin/repository-catalog/github-catalog/issue-sync"
        issues = []
        with patch.object(sync.github_remote, "scan", side_effect=lambda *args: {"issues": issues, "members": []}), \
                patch.object(sync.github_remote, "started", return_value={"ok": True}), \
                patch.object(runner_hub, "_RUNNERS", {runner.id: runner}), \
                patch.object(runner_hub, "call_sync", side_effect=rpc):
            await self.configure()
            issues.append(issue)
            imported = await self.run_once()
            self.assertEqual(imported["autoDispatch"], {"started": 0 if claimed else 1, "pending": 0})
            async with self.sessions() as session:
                task = await session.scalar(select(models.Task))
                branch = "fix/" + task.id
                remote = GitHub(rid=149, name="example/soduwork", issue_id=1047, number=47, branch=branch, target="main")
                self.enterContext(patch.object(github_pull_requests, "_Client", return_value=remote))
                self.enterContext(patch.object(sync.github_remote, "_Client", return_value=remote))
                if claimed:
                    client = await session.get(models.Client, "trusted-device")
                    headers = {"Authorization": "Device " + device_auth.issue_session(client)[0]}
                    peer = await session.get(models.Client, "busy-pi-device")
                    peer_headers = {"Authorization": "Device " + device_auth.issue_session(peer)[0]}
                    url = f"/api/v1/team/inbox/{task.id}"
                    await session.commit()
                    if project_pickup:
                        endpoint = "/api/v1/team/inbox/claim-next"
                        body = {"projectId": task.project_id, "includePool": True,
                                "agentId": "codex", "accessMode": "full"}
                        mine = await self.http.post(endpoint, headers=headers, json={**body, "includePool": False})
                        self.assertEqual(mine.json()["state"], "empty", mine.text)
                        offline = await self.http.post(endpoint, headers=peer_headers, json=body)
                        self.assertEqual(offline.json()["state"], "blocked", offline.text)
                        unsupported = await self.http.post(endpoint, headers=headers, json=body)
                        self.assertEqual(unsupported.json()["state"], "blocked", unsupported.text)
                        with patch.object(runner, "caps", [*runner.caps, "issueAccess1"]):
                            missing = await self.http.post(endpoint, headers=headers, json=body)
                            self.assertEqual(missing.json()["state"], "blocked", missing.text)
                            with patch.object(runner, "agents", [{"key": "codex", "name": "Codex", "auth": "authed"}]):
                                binding = await session.get(am.PluginBinding, "issue-binding")
                                for pin in ({"agentKind": "local:pi"}, {"runnerTags": ["other-device"]}):
                                    binding.config = {"nodeOverrides": {"implement": {"execution": pin}}}
                                    await session.commit()
                                    pinned = await self.http.post(endpoint, headers=headers, json=body)
                                    self.assertEqual(pinned.json()["state"], "blocked", pinned.text)
                                binding.config = {}
                                version = await session.get(am.PluginVersion, binding.version_id)
                                version.visibility = "users"
                                await session.commit()
                                restricted = await self.http.post(endpoint, headers=headers, json=body)
                                self.assertEqual(restricted.json()["state"], "blocked", restricted.text)
                                session.add(am.PluginAudience(plugin_id=binding.plugin_id, version_id=version.id,
                                    org_id="org-a", principal_type="user", principal_id=client.user_ref, created_by="manager"))
                                await session.commit()
                                response = await self.http.post(endpoint, headers=headers, json=body)
                        self.assertEqual(response.json(), {"ok": True, "state": "claimed", "taskId": task.id})
                        duplicate = await self.http.post(endpoint, headers=peer_headers, json=body)
                        self.assertEqual(duplicate.json()["state"], "busy", duplicate.text)
                    else:
                        response = await self.http.post(url + "/claim", headers=headers)
                    self.assertEqual(response.status_code, 200, response.text)
                    await session.refresh(task)
                    payload = {"projectId": task.project_id, "repoId": task.repo_id,
                               "catalogId": "github-catalog", "requirementVersion": task.requirement_version,
                               "agentId": "codex", "requireClaim": True, "accessMode": "full"}
                    await session.commit()
                    dispatch = url + "/dispatch-issue"
                    invalid = await self.http.post(dispatch, headers=headers, json={**payload, "requireClaim": "true"})
                    self.assertEqual(invalid.status_code, 422)
                    for mode in (None, "", True, "readonly", ["full"]):
                        invalid = await self.http.post(dispatch, headers=headers, json={**payload, "accessMode": mode})
                        self.assertEqual(invalid.status_code, 422)
                    old_runner = await self.http.post(dispatch, headers=headers, json=payload)
                    self.assertIn("Runner", old_runner.json()["detail"])
                    runner.caps.append("issueAccess1")
                    # A desktop connects before its first CLI scan. An empty
                    # hello must not permanently consume the claim.
                    with patch.object(runner, "inventory_ready", False), patch.object(runner, "agents", []):
                        warming = await self.http.post(dispatch, headers=headers, json=payload)
                        self.assertEqual(warming.json()["state"], "pending", warming.text)
                        self.assertEqual(warming.json()["reason"], "DEVICE_UNAVAILABLE")
                        self.assertEqual(warming.json()["preflightCode"], "DEVICE_STARTING")
                        self.assertIs(warming.json()["retryable"], True)
                        stale = await self.http.post(dispatch, headers=headers, json={**payload, "repoId": "wrong"})
                        self.assertEqual(stale.json()["state"], "skipped", stale.text)
                        self.assertIs(stale.json()["retryable"], False)
                    self.assertFalse(operations)
                    unsupported = await self.http.post(dispatch, headers=headers,
                        json={**payload, "accessMode": "standard", "agentId": "pi"})
                    self.assertIn("不支持标准权限", unsupported.json()["detail"])
                    denied = await self.http.post(dispatch, headers=peer_headers, json=payload)
                    self.assertEqual(denied.status_code, 409, denied.text)
                    for invalid in ("freehand", "cursor", "local:codex", "", None, ["codex"], "other-agent"):
                        response = await self.http.post(dispatch, headers=headers, json={**payload, "agentId": invalid})
                        self.assertEqual(response.status_code, 422, response.text)
                    # An available project default cannot replace an absent or signed-out selection.
                    codex = {"key": "codex", "name": "Codex"}
                    for extra in ([], [codex], [{**codex, "auth": "unauthed"}]):
                        runner.agents = [runner.agents[0], *extra]
                        blocked = await self.http.post(dispatch, headers=headers, json=payload)
                        self.assertEqual(blocked.json()["state"], "skipped", blocked.text)
                        self.assertIn("底座", blocked.json()["detail"])
                        self.assertEqual(blocked.json()["preflightCode"], "AGENT_UNAVAILABLE")
                        self.assertIs(blocked.json()["retryable"], False)
                    runner.agents = [runner.agents[0], {**codex, "auth": "authed"}]
                    for override in ({"projectId": "wrong"}, {"repoId": "wrong"}, {"catalogId": "catalog"},
                                     {"requirementVersion": task.requirement_version + 1}):
                        blocked = await self.http.post(dispatch, headers=headers, json={**payload, **override})
                        self.assertEqual(blocked.json()["state"], "skipped", blocked.text)
                    remote.issue["state"] = "closed"
                    closed = await self.http.post(dispatch, headers=headers, json=payload)
                    self.assertEqual(closed.json()["reason"], "ISSUE_CLOSED", closed.text)
                    self.assertIs(closed.json()["retryable"], False)
                    remote.issue["state"] = "open"
                    self.assertFalse(operations)
                    await self._check_claim_preflight(task.id, dispatch, headers, payload)
                    self.assertFalse(operations)
                    with patch.object(runner_hub, "_RUNNERS", {}):
                        pending = await self.http.post(dispatch, headers=headers, json=payload)
                    self.assertEqual(pending.json()["reason"], "DEVICE_UNAVAILABLE", pending.text)
                    self.assertEqual(pending.json()["preflightCode"], "DEVICE_UNAVAILABLE")
                    self.assertIs(pending.json()["retryable"], True)
                    await session.refresh(task)
                    self.assertFalse((task.work_routing or {}).get("issueDelivery"))
                    await session.commit()
                    response = await self.http.post(dispatch, headers=headers, json=payload)
                    self.assertEqual(response.json()["state"], "started", response.text)
                    self.assertIs(response.json()["retryable"], False)
                    duplicate = await self.http.post(dispatch, headers=headers, json=payload)
                    self.assertEqual(duplicate.json()["state"], "skipped", duplicate.text)
                    self.assertIs(duplicate.json()["retryable"], False)
                    self.assertFalse(await session.scalar(select(models.TaskEvent.id).where(
                        models.TaskEvent.kind == "issue.auto_dispatch_enrolled")))
                    await session.refresh(task)
                    await session.commit()
                    await self._check_claim_review_retry(session, task, remote, headers, operations)
                for _ in range(5):
                    await workflow_engine.tick(session)
                    gate = await session.scalar(select(am.ApprovalRequest).where(am.ApprovalRequest.action == "merge"))
                    if gate:
                        break
                run = await session.scalar(select(am.WorkflowRun))
                self.assertIsNotNone(gate, await workflow_engine.run_api(session, run))
                self.assertNotEqual(task.status, "done")
                if claimed:
                    self.assertEqual(operations.count("job.dispatch"), 1)
                    self.assertEqual(run.context["executionOverrides"]["implement"],
                                     {"agentKind": "local:codex", "fallbackMode": "strict"})
                    self.assertEqual([method for method, *_ in remote.writes], ["POST"])
                    await session.refresh(task)
                    pull = task.work_routing["issueDelivery"]["pullRequest"]
                    self.assertEqual(pull["url"], "https://github.com/example/soduwork/pull/5")
                    self.assertEqual(pull["head"], head)
                    self.assertFalse(remote.pr["merged"])
                    detail = await self.http.get(f"/api/v1/tasks/{task.id}", headers=headers)
                    self.assertEqual(detail.status_code, 200, detail.text)
                    self.assertEqual(detail.json()["workRouting"]["issueDelivery"]["pullRequest"], pull)
                    self.assertNotIn("issueDeliveryBlock", detail.json())
                    self.assertTrue(detail.json()["issueDeliveryAwaitingMerge"])
                    self.assertEqual(detail.json()["requirementStage"], "reviewing")
                else:
                    self.assertEqual(remote.writes, [])
                reviewer = await session.get(models.User, "manager")
                self.assertNotEqual(reviewer.id, task.assignee_user_id)
                approved = await release_control.decide(session, task, reviewer, action="merge", decision="approve",
                    artifact_version_id=gate.artifact_version_id, request_id=gate.id)
                self.assertTrue(approved.get("ok"), approved)
                remote.gates["potentialMergeCommit"]["statusCheckRollup"]["state"] = "PENDING"
                for _ in range(5):
                    await workflow_engine.tick(session)
                    merge_node = await session.scalar(select(am.NodeRun).where(am.NodeRun.node_key == "merge")
                                                      .execution_options(populate_existing=True))
                    if merge_node and merge_node.output.get("scheduling"):
                        break
                self.assertEqual([method for method, *_ in remote.writes], ["POST"])
                self.assertEqual(remote.issue["state"], "open")
                merge_node = await session.scalar(select(am.NodeRun).where(am.NodeRun.node_key == "merge"))
                self.assertEqual((merge_node.output.get("scheduling") or {}).get("state"), "waiting_pull_request",
                                 (merge_node.state, merge_node.output, merge_node.error))
                await session.refresh(task)
                self.assertNotEqual(task.status, "done")
                remote.gates["potentialMergeCommit"]["statusCheckRollup"]["state"] = "SUCCESS"
                # Advance just this delayed outbox message to its next poll.
                retry = await session.scalar(select(am.WorkflowOutbox).where(am.WorkflowOutbox.node_run_id == merge_node.id))
                # GitHub can return GraphQL rate limits with HTTP 200 and a retry deadline.
                transport = _Client({"token": "fixture"})
                limited = {"errors": [{"type": "RATE_LIMITED"}], "data": {"node": None}}
                retry.available_at = before_limit = workflow_engine._now()
                await session.commit()
                with patch.object(remote, "graphql", transport.graphql), patch.object(
                        transport, "_request", return_value=(limited, {"Retry-After": "180"})):
                    await workflow_engine.tick(session)
                await session.refresh(retry)
                self.assertEqual(retry.status, "pending")
                self.assertGreaterEqual(retry.available_at.replace(tzinfo=timezone.utc),
                                        before_limit + timedelta(seconds=180))
                self.assertEqual([method for method, *_ in remote.writes], ["POST"])
                retry.available_at = workflow_engine._now()
                await session.commit()
                for _ in range(8):
                    await workflow_engine.tick(session)
                    await session.refresh(run)
                    if run.state in ("succeeded", "failed"):
                        break
                self.assertEqual(run.state, "succeeded", await workflow_engine.run_api(session, run))
                await session.refresh(task)
                self.assertEqual(task.status, "done")
                receipt = await session.scalar(select(am.NodeRun).where(am.NodeRun.node_key == "receipt"))
                self.assertEqual(receipt.output["sourceIssue"], {**confirmation, "pullNumber": 5, "mergeCommit": merged})
                self.assertEqual((await self.run_once())["created"], 0)
                await workflow_engine.tick(session)
                self.assertEqual(await session.scalar(select(func.count()).select_from(am.WorkflowRun)), 1)
                self.assertEqual(await session.scalar(select(func.count()).select_from(Link)), 1)
            self.assertEqual(operations.count("job.dispatch"), 1)
            self.assertIn("git.inspect", operations)
            self.assertEqual([(method, path) for method, path, _ in remote.writes], [
                ("POST", "/repos/example/soduwork/pulls"), ("PUT", "/repos/example/soduwork/pulls/5/merge"),
                ("PATCH", "/repos/example/soduwork/issues/47")])

    async def test_recent_issue_executions_use_latest_receipt_and_owning_device(self):
        run_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "soduwork:repository-issue:issue-12"))
        legacy_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "soduwork:repository-issue:legacy-issue"))
        context = {"strategy": "workflow", "location": {"mode": "remote"},
                   "runner": {"mode": "remote", "runnerId": "runner-x", "clientId": "trusted-device"}}
        async with self.sessions() as session:
            session.add_all([
                models.Client(id="same-account-device", user_ref="trusted", auth_state="active"),
                models.Client(id="another-user-device", user_ref="same-name", auth_state="active"),
                models.Task(id="issue-12", title="Issue 12 title", origin="gitlab_issue", status="doing",
                    owner_client_id="trusted-device", project_id="p", repo_id="r",
                    work_routing={"issueDelivery": {"state": "started", "runId": run_id}}),
                models.Task(id="legacy-issue", title="Legacy Issue", origin="gitlab_issue", status="doing",
                    owner_client_id="trusted-device", project_id="p", repo_id="r",
                    work_routing={"issueDelivery": {"state": "started", "runId": legacy_id}}),
                models.TaskEvent(task_id="issue-12", kind="issue.auto_dispatch_enrolled",
                    detail={"catalogId": "catalog", "projectId": "p", "repoId": "r",
                            "sourceAssigneeUserId": "trusted"}),
                models.TaskEvent(task_id="issue-12", kind=ai_exec.EV_DISPATCHED, at=T0,
                    detail={"ref": "first-attempt", "runnerId": "runner-x"}),
                models.TaskEvent(task_id="issue-12", kind=ai_exec.EV_DISPATCHED, at=T0 + timedelta(seconds=1),
                    detail={"ref": "second-attempt", "runnerId": "runner-x"}),
                am.WorkflowRun(id=run_id, task_id="issue-12", plugin_id="plugin", plugin_version_id="version",
                               binding_id="workflow", state="running"),
                am.WorkflowRun(id=legacy_id, task_id="legacy-issue", plugin_id="plugin", plugin_version_id="version",
                               binding_id="workflow", state="running"),
                am.ExecutionSession(task_id="issue-12", workflow_run_id=run_id, ref="first-attempt",
                    runner_id="runner-x", runner_client_id="trusted-device", engine="codex",
                    host="Test PC", state="failed", started_at=T0),
                am.ExecutionSession(task_id="issue-12", workflow_run_id=run_id, ref="second-attempt",
                    runner_id="runner-x", runner_client_id="trusted-device", engine="codex",
                    host="Test PC", state="running", started_at=T0 + timedelta(seconds=1),
                    work_dir="/private/fixture/directory", metadata_={"executionContext": context}),
                am.ExecutionSession(task_id="legacy-issue", workflow_run_id=legacy_id, ref="legacy-attempt",
                    runner_id="runner-x", runner_client_id="trusted-device", engine="codex", state="running"),
            ])
            await session.flush()
            session.add_all([
                Link(catalog_id="catalog", issue_iid=12, issue_id="ext-12", task_id="issue-12"),
                Link(catalog_id="catalog", issue_iid=13, issue_id="ext-13", task_id="legacy-issue"),
            ])
            await session.commit()
            headers = {key: {"Authorization": "Device " + device_auth.issue_session(
                await session.get(models.Client, key))[0]} for key in (
                    "trusted-device", "same-account-device", "another-user-device")}
        route = "/api/v1/cloud-conversations/issue-executions?limit=1"
        response = await self.http.get(route, headers=headers["trusted-device"])
        self.assertEqual(response.status_code, 200, response.text)
        [row] = response.json()["chats"]
        self.assertEqual(row["title"], "Issue 12 title")
        self.assertEqual(row["id"], "task-execution:issue-12")
        self.assertEqual(row["sessionId"], row["id"])
        self.assertEqual(row["ref"], "second-attempt")
        self.assertEqual(row["adapterId"], "codex")
        self.assertEqual(row["target"]["runnerId"], "runner-x")
        self.assertTrue(row["workflow"])
        self.assertFalse(row["canSend"])
        self.assertFalse(row["canContinue"])
        self.assertNotIn("/private/fixture/directory", response.text)
        for key in ("same-account-device", "another-user-device"):
            response = await self.http.get(route, headers=headers[key])
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["chats"], [])
        original = await self.http.get("/api/v1/cloud-conversations", headers=headers["trusted-device"])
        self.assertEqual(original.json()["chats"], [])
        with patch.object(ai_remote, "read_session", return_value={"ok": False, "items": []}):
            response = await self.http.get("/api/v1/tasks/issue-12/ai-session?limit=1",
                                           headers=headers["trusted-device"])
        self.assertEqual(response.status_code, 200, response.text)
        page = response.json()
        self.assertEqual(page["workflowRunId"], run_id)
        self.assertEqual(page["ref"], "second-attempt")
        self.assertEqual(page["executionContext"]["runner"]["clientId"], "trusted-device")

    async def counts(self):
        async with self.sessions() as session:
            return (await session.scalar(select(func.count()).select_from(models.Task)),
                    await session.scalar(select(func.count()).select_from(Link)))

    async def first_import(self):
        await self.configure()
        self.clock = T0 + timedelta(seconds=10)
        self.issues = [upstream()]
        await self.run_once()
        async with self.sessions() as session:
            return await session.scalar(select(Link.task_id))

    async def test_github_recovers_issues_listed_after_their_first_scan(self):
        async with self.sessions() as session:
            session.add(models.Integration(id="github-late", name="GitHub Late List", type="github",
                enabled=True, config={"orgId": "org-a", "pullAuth": {
                    "user": "github-account", "secret": "github-fixture-token", "kind": "token"}}))
            session.add(am.ScmRepository(id="github-late-repo", integration_id="github-late", org_id="org-a",
                provider="github", external_id="149", full_name="example/late-list", active=True, archived=False))
            await session.commit()

        visible = []

        def scan(_config, _repository, lower, upper):
            return {"issues": [issue for issue in visible if lower <= sync.utc(issue["created_at"]) <= upper],
                    "members": []}

        with patch.object(sync.github_remote, "scan", side_effect=scan):
            async with self.sessions() as session:
                await sync.configure(session, "github-late-repo", enabled=True, started_label="started", user_id="admin")
                self.clock = T0 + timedelta(seconds=10, milliseconds=750)
                first = await sync.run(session, "github-late-repo", force=True)
                self.assertEqual(first["created"], 0)
                visible.extend([upstream(1, created=T0 - timedelta(seconds=1)),
                                upstream(2, created=T0 + timedelta(seconds=7))])
                self.clock += timedelta(minutes=1)
                second = await sync.run(session, "github-late-repo", force=True)
                self.assertEqual(second["created"], 1)
                self.assertEqual((await session.scalars(select(Link.issue_iid))).all(), [2])
                self.clock += timedelta(minutes=1)
                self.assertEqual((await sync.run(session, "github-late-repo", force=True))["created"], 0)

    async def test_github_poll_rolls_back_snapshot_when_integration_disabled_during_scan(self):
        await self.github_delivery_project({"nodes": []})
        cid = "github-catalog"
        self.path = f"/api/v1/admin/repository-catalog/{cid}/issue-sync"
        visible = []
        with patch.object(sync.github_remote, "scan", side_effect=lambda *args: {"issues": visible, "members": []}):
            await self.configure()
            self.clock += timedelta(seconds=10)
            visible.append(upstream(1, created=self.clock))
            original = sync.call_remote

            async def disabled_before_return(*args):
                result = await original(*args)
                async with self.sessions() as other:
                    integration = await other.get(models.Integration, "github-integration")
                    integration.enabled = False
                    await other.commit()
                return result

            async with self.sessions() as session:
                with patch.object(sync, "call_remote", side_effect=disabled_before_return), self.assertRaises(ValueError):
                    await sync.run(session, cid, force=True)
                self.assertEqual(await self.counts(), (0, 0))
                setting = await session.get(Sync, cid, populate_existing=True)
                self.assertEqual(sync.utc(setting.cursor_at), T0)
                self.assertIsNone(setting.last_success_at)
                integration = await session.get(models.Integration, "github-integration")
                integration.enabled = True
                await session.commit()
                self.assertEqual((await sync.run(session, cid, force=True))["created"], 1)
                self.assertEqual((await sync.run(session, cid, force=True))["created"], 0)

    async def test_github_and_gitlab_subscriptions_keep_identity_members_and_outbox_separate(self):
        async with self.sessions() as session:
            session.add(models.Integration(id="github-integration", name="Fixture GitHub", type="github",
                enabled=True, config={"orgId": "org-a", "pullAuth": {
                    "user": "github-account", "secret": "github-fixture-token", "kind": "token"}}))
            session.add(am.ScmRepository(id="github-catalog", integration_id="github-integration", org_id="org-a",
                provider="github", external_id="149", full_name="example/soduwork", display_name="soduwork",
                active=True, archived=False))
            await session.commit()
        path = "/api/v1/admin/repository-catalog/github-catalog/issue-sync"
        github_issues = []
        with patch.object(sync.github_remote, "scan", side_effect=lambda *args: {
                "issues": deepcopy(github_issues), "members": []}) as github_scan, \
                patch.object(sync.github_remote, "started", return_value={"ok": True}) as github_started:
            await self.configure()
            configured = await self.http.put(path, headers=self.headers,
                json={"enabled": True, "startedLabel": "处理中"})
            self.assertEqual(configured.status_code, 200, configured.text)
            self.clock += timedelta(seconds=10)
            self.issues = [upstream()]
            github_issues.append(upstream(web_url="https://github.com/example/soduwork/issues/1"))
            await self.run_once()
            response = await self.http.post(path + "/run", headers=self.headers)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["created"], 1)
            self.assertEqual(github_scan.call_args.args[0]["_auth_secret"], "github-fixture-token")
            self.assertEqual(self.scanner.call_args.args[0]["_auth_secret"], "fixture-secret")
            async with self.sessions() as session:
                gl = await session.scalar(select(models.Task).where(models.Task.origin == "gitlab_issue"))
                gh = await session.scalar(select(models.Task).where(models.Task.origin == "github_issue"))
                self.assertNotEqual(gl.id, gh.id)
                self.assertEqual((gh.status, gh.triage_stage, gh.owner_client_id), ("todo", "intake", None))
                self.assertEqual(gl.created_by, "trusted")
                self.assertIsNone(gh.created_by)  # GitLab's equal external actor never grants GitHub access.
                self.assertIsNone(await session.get(Member, ("github-catalog", "42")))
                # GitHub local organization visibility needs no remote identity binding.
                self.assertTrue(await access.is_member(session, await session.get(models.Client, "trusted-device"), gh))
                gh.title = "Local preparation stays authoritative"
                await session.commit()
            response = await self.http.post(path + "/run", headers=self.headers)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["created"], 0)
            self.assertEqual(await self.counts(), (2, 2))
            async with self.sessions() as session:
                gh = await session.scalar(select(models.Task).where(models.Task.origin == "github_issue"))
                self.assertEqual(gh.title, "Local preparation stays authoritative")
                self.assertIsNone(await session.get(Member, ("github-catalog", "42")))
                self.assertTrue(await access.record_started(session, gh))
                gh_link = await session.scalar(select(Link).where(Link.catalog_id == "github-catalog"))
                gh_link.next_retry_at = self.clock - timedelta(seconds=1)
                await session.commit()
                self.assertEqual(await worker.writebacks(session, "github-catalog"), 1)
                self.assertEqual(await worker.writebacks(session, "github-catalog"), 0)
                gl_link = await session.scalar(select(Link).where(Link.catalog_id == "catalog"))
                self.assertEqual((gl_link.writeback_state, gl_link.writeback_attempts), ("waiting", 0))
            github_started.assert_called_once()
            self.started.assert_not_called()
            self.assertEqual(github_started.call_args.args[0]["_auth_secret"], "github-fixture-token")
            invalid = await self.http.put(path, headers=self.headers,
                json={"enabled": True, "startedLabel": "x" * 51})
            self.assertEqual(invalid.status_code, 422)
            github_scan.side_effect = sync.github_remote.GitHubHTTPError(403, "GET")
            failure = await self.http.post(path + "/run", headers=self.headers)
            self.assertEqual(failure.status_code, 409)
            self.assertIn("GitHub", failure.json()["detail"])
            self.assertNotIn("github-fixture-token", failure.text)

    async def test_github_import_assigns_only_an_unambiguous_eligible_binding(self):
        async with self.sessions() as session:
            session.add_all([
                models.Integration(id="github-integration", name="Fixture GitHub", type="github", enabled=True,
                    config={"orgId": "org-a", "pullAuth": {
                        "user": "github-account", "secret": "github-fixture-token", "kind": "token"}}),
                am.ScmRepository(id="github-catalog", integration_id="github-integration", org_id="org-a",
                    provider="github", external_id="149", full_name="example/soduwork", active=True, archived=False),
                models.User(id="deleted", username="former.local", org_id="org-a", is_active=True,
                    account_deleted_at=T0),
                models.Client(id="second-device", user_ref="same-name", auth_state="active"),
                models.Client(id="other-device", user_ref="other-manager", auth_state="active"),
                models.Client(id="revoked-device", user_ref="trusted", auth_state="active", revoked_at=T0),
                models.Client(id="pending-device", user_ref="trusted", auth_state="pending"),
                models.Client(id="inactive-device", user_ref="inactive", auth_state="active"),
                models.Client(id="deleted-device", user_ref="deleted", auth_state="active"),
            ])
            for login, client_id in {
                "Bound-Login": "trusted-device", "second-login": "second-device", "other-login": "other-device",
                "revoked-login": "revoked-device", "pending-login": "pending-device", "inactive-login": "inactive-device",
                "deleted-login": "deleted-device", "Ambiguous-Login": "trusted-device", "ambiguous-login": "second-device",
            }.items():
                session.add(models.IntegrationBinding(integration_id="github-integration", external_actor=login,
                    client_id=client_id))
            await session.commit()

        cases = [
            (["bound-login"], "opened"),
            (["bound-login", "second-login"], "opened"),
            (["bound-login", "unbound-login"], "opened"),
            (["other-login"], "opened"),
            (["revoked-login"], "opened"),
            (["pending-login"], "opened"),
            (["inactive-login"], "opened"),
            (["deleted-login"], "opened"),
            (["external.same"], "opened"),  # Same-name SoduWork user.
            (["bound.actor"], "opened"),  # Binding in another integration.
            (["bound-login"], "closed"),
            (["ambiguous-login"], "opened"),
        ]
        issues = [upstream(iid, state=state, assignees=[{"username": login} for login in logins])
            for iid, (logins, state) in enumerate(cases, 1)]
        async with self.sessions() as session:
            with patch.object(sync.github_remote, "scan", return_value={"issues": [], "members": []}):
                await sync.configure(session, "github-catalog", enabled=True, started_label="In progress", user_id="manager")
            self.clock = T0 + timedelta(seconds=10)
            with patch.object(sync.github_remote, "scan", return_value={"issues": issues, "members": []}), \
                    patch("app.realtime.hub.publish", new_callable=AsyncMock) as publish:
                result = await sync.run(session, "github-catalog", force=True)
                self.assertEqual(result["created"], len(cases))
                tasks = (await session.execute(select(Link.issue_iid, models.Task).join(
                    models.Task, Link.task_id == models.Task.id).where(Link.catalog_id == "github-catalog"))).all()
                for iid, task in tasks:
                    expected = (("trusted-device", "trusted", "trusted", "ready") if iid == 1
                        else (None, None, None, "intake"))
                    self.assertEqual((task.owner_client_id, task.owner_user_id, task.assignee_user_id,
                        task.triage_stage), expected, f"Issue {iid}")
                    self.assertEqual(task.status, "todo")
                    self.assertIsNone(task.actual_start_at)
                self.assertEqual(await session.scalar(select(func.count()).select_from(am.ExecutionSession)), 0)
                self.assertEqual(await session.scalar(select(func.count()).select_from(Link).where(
                    Link.started_at.is_not(None))), 0)
                events = [call.args[1] for call in publish.await_args_list if call.args[0] == "trusted-device"]
                assigned = [event for event in events if event["task"].get("assigneeUserId") == "trusted"]
                self.assertEqual(len(assigned), 1)
                self.assertNotIn("arrival", assigned[0])

                # Changed upstream assignees or a newly added binding must not move an existing requirement.
                issues[0]["assignees"] = [{"username": "second-login"}]
                session.add(models.IntegrationBinding(integration_id="github-integration", external_actor="external.same",
                    client_id="trusted-device"))
                await session.commit()
                self.assertEqual((await sync.run(session, "github-catalog", force=True))["created"], 0)
                for iid, task in tasks:
                    await session.refresh(task)
                    self.assertEqual(task.owner_client_id, "trusted-device" if iid == 1 else None)

    async def test_github_unassigned_issue_routes_to_the_mapped_project_owner(self):
        async with self.sessions() as session:
            session.add_all([
                models.Integration(id="github-integration", name="Fixture GitHub", type="github", enabled=True,
                    config={"orgId": "org-a", "pullAuth": {
                        "user": "github-account", "secret": "github-fixture-token", "kind": "token"}}),
                am.ScmRepository(id="github-catalog", integration_id="github-integration", org_id="org-a",
                    provider="github", external_id="149", full_name="example/soduwork", default_branch="main",
                    active=True, archived=False),
                models.Project(id="project-a", org_id="org-a", owner_user_id="trusted"),
                models.Project(id="project-b", org_id="org-b", owner_user_id="other-manager"),
                models.Project(id="project-c", org_id="org-a", owner_user_id="same-name"),
                models.Repo(id="main", project_id="project-a", org_id="org-a", default_branch="main",
                    source_repository_id="github-catalog"),
                models.Repo(id="dev", project_id="project-c", org_id="org-a", default_branch="dev",
                    source_repository_id="github-catalog"),
                models.Repo(id="foreign", project_id="project-b", org_id="org-b", default_branch="main",
                    source_repository_id="github-catalog"),
                models.Repo(id="archived", project_id="project-a", org_id="org-a", default_branch="main",
                    source_repository_id="github-catalog", is_archived=True),
                models.Client(id="project-device", user_ref="trusted", auth_state="active"),
                models.Client(id="other-assignee-device", user_ref="same-name", auth_state="active"),
                am.ProjectAutomationProfile(project_id="project-a", enabled=True,
                    config={"executionClientId": "project-device"}),
                models.IntegrationBinding(integration_id="github-integration", external_actor="other-assignee",
                    client_id="other-assignee-device"),
            ])
            await session.commit()
            with patch.object(sync.github_remote, "scan", return_value={"issues": [], "members": []}):
                await sync.configure(session, "github-catalog", enabled=True, started_label="In progress", user_id="manager")
            self.clock = T0 + timedelta(seconds=10)
            issues = [upstream(1, assignees=[]), upstream(2, assignees=[{"username": "unbound"}]),
                upstream(3, assignees=[], state="closed"), upstream(4, assignees=[{"username": "other-assignee"}])]
            with patch.object(sync.github_remote, "scan", return_value={"issues": issues, "members": []}):
                self.assertEqual((await sync.run(session, "github-catalog", force=True))["created"], 4)
                tasks = dict((await session.execute(select(Link.issue_iid, models.Task).join(
                    models.Task, Link.task_id == models.Task.id).where(Link.catalog_id == "github-catalog"))).all())
                for task in tasks.values():
                    self.assertEqual((task.project_id, task.repo_id, task.status), ("project-a", "main", "todo"))
                self.assertEqual((tasks[1].owner_client_id, tasks[1].assignee_user_id, tasks[1].triage_stage),
                    ("project-device", "trusted", "ready"))
                self.assertEqual((tasks[4].owner_client_id, tasks[4].assignee_user_id, tasks[4].triage_stage),
                    ("other-assignee-device", "same-name", "ready"))
                for iid in (2, 3):
                    self.assertEqual((tasks[iid].owner_client_id, tasks[iid].triage_stage), (None, "intake"))
                project = await session.get(models.Project, "project-a")
                project.owner_user_id = "other-manager"
                await session.commit()
                issues.append(upstream(5, assignees=[]))
                self.assertEqual((await sync.run(session, "github-catalog", force=True))["created"], 1)
                link = await session.scalar(select(Link).where(Link.catalog_id == "github-catalog", Link.issue_iid == 5))
                outside = await session.get(models.Task, link.task_id)
                self.assertEqual((outside.project_id, outside.owner_client_id, outside.triage_stage),
                    ("project-a", None, "intake"))
                session.add(models.Repo(id="competing-main", project_id="project-c", org_id="org-a",
                    default_branch="main", source_repository_id="github-catalog"))
                await session.commit()
                issues.append(upstream(6, assignees=[]))
                self.assertEqual((await sync.run(session, "github-catalog", force=True))["created"], 1)
                link = await session.scalar(select(Link).where(Link.catalog_id == "github-catalog", Link.issue_iid == 6))
                ambiguous = await session.get(models.Task, link.task_id)
                self.assertEqual((ambiguous.project_id, ambiguous.repo_id, ambiguous.owner_client_id, ambiguous.triage_stage),
                    (None, "", None, "intake"))
                self.assertEqual(tasks[1].owner_client_id, "project-device")

    async def test_github_catalog_requires_own_token_and_preserves_saved_probe_fields(self):
        from app.connectors import get_connector
        from app.services import repository_catalog
        async with self.sessions() as session:
            row = models.Integration(id="github-integration", name="Fixture GitHub", type="github", enabled=True,
                config={"orgId": "org-a", "credentialClientId": "trusted-device"})
            session.add(row)
            await session.commit()
            with self.assertRaisesRegex(ValueError, "GitHub"):
                await repository_catalog._runtime_config(session, row)
            with self.assertRaisesRegex(ValueError, "访问令牌"):
                await repository_catalog.set_pull_account(session, row.id, user="github-user",
                    secret="github-fixture-token", kind="password")
            await repository_catalog.set_pull_account(session, row.id, user="github-user",
                secret="github-fixture-token", kind="token")
            draft, _ = await repository_catalog._runtime_config(session, row,
                override={"user": "github-draft", "secret": ""})
            self.assertEqual((draft["_auth_user"], draft["_auth_secret"], draft["_auth_kind"]),
                ("github-draft", "github-fixture-token", "token"))
            self.assertEqual(row.config["pullAuth"]["user"], "github-user")
            connector = get_connector("github")
            self.assertIsNotNone(connector)
            with patch.object(connector, "list_repositories", return_value=[{
                    "externalId": "149", "fullName": "example/soduwork", "displayName": "soduwork",
                    "cloneUrl": "https://github.com/example/soduwork.git", "webUrl": "https://github.com/example/soduwork",
                    "defaultBranch": "main", "visibility": "private"}]) as listing:
                result = await repository_catalog.sync_integration(session, row.id)
                self.assertEqual(result["created"], 1)
                self.assertEqual(listing.call_args.args[0]["_auth_secret"], "github-fixture-token")
            visible = await repository_catalog.list_catalog(session, scope={"org-a"})
            self.assertEqual({r["provider"] for r in visible}, {"github", "gitlab"})
            github_rows = [r for r in visible if r["provider"] == "github"]
            self.assertEqual(len(github_rows), 1)
            self.assertNotIn("github-fixture-token", str(visible))

    async def steal_lease(self):
        async with self.sessions() as other:
            result = await other.execute(update(am.ResourceLease).where(
                am.ResourceLease.resource_kind == "repository-issues",
                am.ResourceLease.resource_key == "catalog",
            ).values(token="replacement-owner", lease_until=datetime.now(timezone.utc) + timedelta(minutes=5)))
            self.assertEqual(result.rowcount, 1)
            await other.commit()

    async def assert_replacement_lease_retained(self):
        async with self.sessions() as session:
            token = await session.scalar(select(am.ResourceLease.token).where(
                am.ResourceLease.resource_kind == "repository-issues",
                am.ResourceLease.resource_key == "catalog"))
            self.assertEqual(token, "replacement-owner")

    async def test_lost_import_lease_fences_task_members_and_cursor_commit(self):
        await self.configure()
        self.clock += timedelta(seconds=10)
        self.issues = [upstream()]
        self.members.append({"id": 55, "username": "new-member", "state": "active"})
        refresh = sync.refresh_members

        async def takeover_before_writes(session, repo, members):
            await self.steal_lease()
            await refresh(session, repo, members)

        with patch.object(sync, "refresh_members", side_effect=takeover_before_writes):
            response = await self.http.post(self.path + "/run", headers=self.headers)
        self.assertEqual(response.status_code, 423, response.text)
        self.assertEqual(await self.counts(), (0, 0))
        async with self.sessions() as session:
            row = await session.get(Sync, "catalog")
            self.assertEqual(sync.utc(row.cursor_at), T0)
            self.assertIsNone(row.last_polled_at)
            self.assertIsNone(row.last_success_at)
            self.assertEqual(row.last_error, "")
            self.assertIsNone(await session.get(Member, ("catalog", "55")))
        await self.assert_replacement_lease_retained()

    async def test_lost_writeback_lease_cannot_commit_sent_or_release_new_owner(self):
        task_id = await self.first_import()
        async with self.sessions() as session:
            await access.record_started(session, await session.get(models.Task, task_id))
            await session.commit()
            link = await session.scalar(select(Link))
            link.next_retry_at = self.clock - timedelta(seconds=1)
            await session.commit()
        remote_call = sync.call_remote

        async def takeover_after_http(*args):
            result = await remote_call(*args)
            await self.steal_lease()
            return result

        with patch.object(sync, "call_remote", side_effect=takeover_after_http):
            async with self.sessions() as session:
                with self.assertRaises(resource_leases.LeaseBusy):
                    await worker.writebacks(session, "catalog")
        async with self.sessions() as session:
            link = await session.scalar(select(Link))
            self.assertEqual((link.writeback_state, link.writeback_attempts), ("pending", 1))
            self.assertIsNone(link.sent_at)
            self.assertEqual(link.last_error, "")
        self.assertEqual(self.started.call_count, 1)
        await self.assert_replacement_lease_retained()

    async def test_expired_import_lease_rolls_back_even_when_token_is_unchanged(self):
        await self.configure()
        self.clock += timedelta(seconds=10)
        self.issues = [upstream()]
        refresh = sync.refresh_members

        async def expire_before_writes(session, repo, members):
            async with self.sessions() as other:
                await other.execute(update(am.ResourceLease).where(
                    am.ResourceLease.resource_kind == "repository-issues",
                    am.ResourceLease.resource_key == "catalog",
                ).values(lease_until=datetime.now(timezone.utc) - timedelta(seconds=1)))
                await other.commit()
            await refresh(session, repo, members)

        with patch.object(sync, "refresh_members", side_effect=expire_before_writes):
            response = await self.http.post(self.path + "/run", headers=self.headers)
        self.assertEqual(response.status_code, 423, response.text)
        self.assertEqual(await self.counts(), (0, 0))
        async with self.sessions() as session:
            self.assertEqual(sync.utc((await session.get(Sync, "catalog")).cursor_at), T0)

    async def test_worker_tick_observes_minute_due_boundary_and_pause(self):
        await self.configure()
        self.clock += timedelta(seconds=10)
        self.issues = [upstream()]
        await worker.tick()
        self.assertEqual(await self.counts(), (1, 1))
        async with self.sessions() as session:
            setting = await session.get(Sync, "catalog")
            self.assertEqual(sync.utc(setting.next_poll_at), T0 + timedelta(seconds=60))
        calls = self.scanner.call_count
        await worker.tick()
        self.assertEqual(self.scanner.call_count, calls)
        self.clock = T0 + timedelta(seconds=59)
        await worker.tick()
        self.assertEqual(self.scanner.call_count, calls)
        self.clock = T0 + timedelta(seconds=60)
        self.issues = [upstream(2, created=self.clock - timedelta(seconds=1))]
        await worker.tick()
        self.assertEqual(self.scanner.call_count, calls + 1)
        self.assertEqual(await self.counts(), (2, 2))
        await self.configure(False)
        self.clock += timedelta(seconds=60)
        await worker.tick()
        self.assertEqual(self.scanner.call_count, calls + 1)

    async def test_generic_push_reports_indexed_rejections_and_idempotent_acceptance(self):
        token = uuid.uuid4().hex
        async with self.sessions() as session:
            session.add(models.Integration(id="generic", name="Generic", ingest_token=token))
            await session.commit()

        async def push(body):
            response = await self.http.post("/api/v1/ingest", json=body, headers={"X-Ingest-Token": token})
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        invalid = {"title": "Missing ID"}
        valid = {"external_id": "item", "title": "Ownerless"}
        mixed = await push({"items": [invalid, valid, None]})
        self.assertFalse(mixed["ok"])
        self.assertEqual((mixed["count"], mixed["assigned"], mixed["unassigned"]), (3, 0, 1))
        self.assertEqual(mixed["rejected"], [{"index": 0, "reason": "missing external_id"},
                                             {"index": 2, "reason": "expected an object"}])
        self.assertFalse((await push(invalid))["ok"])
        self.assertTrue((await push(valid))["ok"])
        self.assertEqual(await self.counts(), (1, 0))

    async def test_managed_repository_excludes_legacy_ingestion_even_while_paused(self):
        task_id = await self.first_import()
        async with self.sessions() as session:
            task = await session.get(models.Task, task_id)
            task.title, task.status = "Local title", "doing"
            await session.commit()
        for enabled in (True, False):
            if not enabled:
                await self.configure(False)
            async with self.sessions() as session:
                integration = await session.get(models.Integration, "integration")
                for iid in (1, 2):
                    result = await aggregation.ingest_many(session, integration, [{
                        "external_id": str(iid), "title": "Legacy overwrite", "status": "done",
                        "external_url": "https://git.example/Industrialagents/soduwork/-/issues/" + str(iid),
                    }])
                    self.assertEqual((result["skipped"], result["unassigned"], result["rejected"]), (1, 0, []))
                task = await session.get(models.Task, task_id)
                self.assertEqual((task.title, task.status), ("Local title", "doing"))
            self.assertEqual(await self.counts(), (1, 1))
        async with self.sessions() as session:
            integration = await session.get(models.Integration, "integration")
            result = await aggregation.ingest_one(session, integration, {
                "external_id": "3", "title": "Unmanaged repository", "status": "todo",
                "external_url": "https://git.example/Other/unmanaged/-/issues/3",
            })
            self.assertTrue(result["created"])
        self.assertEqual(await self.counts(), (2, 1))

    async def test_first_enable_holds_shared_lease_against_legacy_import(self):
        entered, release = threading.Event(), threading.Event()

        def blocked_scan(*args):
            entered.set()
            if not release.wait(30):
                raise RuntimeError("fixture synchronization timed out")
            return {"issues": [], "members": deepcopy(self.members)}

        self.scanner.side_effect = blocked_scan
        pending = asyncio.create_task(self.http.put(self.path, headers=self.headers,
            json={"enabled": True, "startedLabel": "处理中"}))
        try:
            self.assertTrue(await asyncio.to_thread(entered.wait, 15))
            async with self.sessions() as session:
                self.assertIsNone(await session.get(Sync, "catalog"))
                integration = await session.get(models.Integration, "integration")
                with self.assertRaises(resource_leases.LeaseBusy):
                    await aggregation.ingest_one(session, integration, {
                        "external_id": "1", "external_project_id": 149, "title": "Old importer race"})
            self.assertEqual(await self.counts(), (0, 0))
        finally:
            release.set()
        response = await pending
        self.assertEqual(response.status_code, 200, response.text)
        async with self.sessions() as session:
            integration = await session.get(models.Integration, "integration")
            result = await aggregation.ingest_one(session, integration, {
                "external_id": "1", "external_project_id": 149, "title": "Old importer retry"})
            self.assertEqual(result.get("skipped"), "repository_issue_subscription")
        self.assertEqual(await self.counts(), (0, 0))

    async def test_legacy_guard_resolves_stable_project_and_subpath_work_item_urls(self):
        await self.configure()
        async with self.sessions() as session:
            integration = await session.get(models.Integration, "integration")
            integration.config = {**integration.config, "base_url": "https://git.example/nested/gitlab"}
            await session.commit()
            for fields in (
                {"external_project_id": 149, "external_url": "https://git.example/Renamed/repository/-/issues/1"},
                {"external_url": "https://git.example/nested/gitlab/Industrialagents/soduwork/-/issues/1"},
                {"external_url": "https://git.example/nested/gitlab/Industrialagents/soduwork/-/work_items/1"},
                {"ext_repo": "Industrialagents/soduwork"},
            ):
                with self.subTest(fields=fields):
                    result = await aggregation.ingest_one(session, integration,
                        {"external_id": "1", "title": "Must not import", **fields})
                    self.assertEqual(result.get("skipped"), "repository_issue_subscription")
            result = await aggregation.ingest_one(session, integration, {
                "external_id": "100", "external_project_id": 150,
                "external_url": "https://git.example/nested/gitlab/Industrialagents/soduwork/-/issues/100",
                "title": "Stable project identity wins",
            })
            self.assertTrue(result["created"])
        self.assertEqual(await self.counts(), (1, 0))

    async def test_membership_expiry_includes_today_and_excludes_author_grant(self):
        self.members[1]["expires_at"] = T0.date().isoformat()
        self.members[0]["expires_at"] = (T0 + timedelta(days=1)).date().isoformat()
        result = await self.configure()
        members = {row["externalUserId"]: row for row in result["members"]}
        self.assertFalse(members["42"]["active"])
        self.assertTrue(members["114"]["active"])
        response = await self.http.put(self.path + "/members/42", headers=self.headers, json={"userId": "trusted"})
        self.assertEqual(response.status_code, 409, response.text)
        self.clock += timedelta(seconds=10)
        self.issues = [upstream()]
        await self.run_once()
        async with self.sessions() as session:
            task = await session.scalar(select(models.Task))
            self.assertIsNone(task.created_by)

    async def test_awaiting_membership_never_grants_mapping_projection_or_claim(self):
        self.members[1]["membership_state"] = "awaiting"
        self.members[0]["state"] = "awaiting"
        result = await self.configure()
        self.assertTrue(all(not row["active"] for row in result["members"]))
        mapped = await self.http.put(self.path + "/members/42", headers=self.headers, json={"userId": "trusted"})
        self.assertEqual(mapped.status_code, 409, mapped.text)
        self.clock += timedelta(seconds=10)
        self.issues = [upstream()]
        await self.run_once()
        async with self.sessions() as session:
            task = await session.scalar(select(models.Task))
            client = await session.get(models.Client, "trusted-device")
            self.assertIsNone(task.created_by)
            projection = (await access.projection(session, client, [task]))[task.id]
            self.assertFalse(projection["member"])
            self.assertEqual(projection["source"]["relatedUsers"], [])
            self.assertEqual((await access.claim(session, client, task.id))["reason"], "out_of_scope")
            self.assertIsNone(task.owner_client_id)

    async def test_integration_binding_cannot_map_user_from_another_company(self):
        async with self.sessions() as session:
            session.add(models.Client(id="foreign-device", name="Foreign", user_ref="other-manager", auth_state="active"))
            session.add(models.IntegrationBinding(id="foreign-binding", integration_id="integration",
                external_actor="foreign.actor", client_id="foreign-device"))
            await session.commit()
        self.members.append({"id": 55, "username": "foreign.actor", "state": "active"})
        result = await self.configure()
        member = next(row for row in result["members"] if row["externalUserId"] == "55")
        self.assertIsNone(member["userId"])
        self.assertEqual(member["mappingSource"], "")

    async def test_enable_only_imports_new_issues_and_repeat_preserves_manual_fields(self):
        self.issues = [upstream(99, created=T0 - timedelta(days=30))]
        enabled = await self.configure()
        self.assertEqual(enabled["enabledAt"], T0.isoformat())
        self.assertEqual(await self.counts(), (0, 0), "enable probes members, never backfills historical Issues")
        self.clock = T0 + timedelta(seconds=10)
        self.issues = [upstream(99, created=T0 - timedelta(seconds=1)), upstream(), upstream(2, confidential=True)]
        first = await self.run_once()
        self.assertEqual((first["created"], first["skippedConfidential"]), (1, 1))
        async with self.sessions() as session:
            task = await session.scalar(select(models.Task))
            self.assertEqual((task.origin, task.kind, task.status, task.triage_stage), ("gitlab_issue", "requirement", "todo", "intake"))
            self.assertEqual(task.created_by, "trusted")
            self.assertIsNone(task.owner_client_id, "external assignee must not silently become the executor")
            task.title, task.note, task.status = "Local edited title", "Local edited body", "doing"
            await session.commit()
        self.clock += timedelta(seconds=10)
        self.issues = [upstream(title="Upstream changed", description="Upstream changed", state="closed")]
        second = await self.run_once()
        self.assertEqual(second["created"], 0)
        self.assertEqual(await self.counts(), (1, 1))
        async with self.sessions() as session:
            task = await session.scalar(select(models.Task))
            self.assertEqual((task.title, task.note, task.status), ("Local edited title", "Local edited body", "doing"))

    async def test_failed_scan_never_advances_cursor_or_exposes_secret(self):
        await self.configure()
        self.clock += timedelta(seconds=20)
        self.scanner.side_effect = RuntimeError("fixture-secret-must-not-leak")
        response = await self.http.post(self.path + "/run", headers=self.headers)
        self.assertEqual(response.status_code, 409)
        self.assertNotIn("fixture-secret", response.text)
        async with self.sessions() as session:
            row = await session.get(Sync, "catalog")
            self.assertEqual(sync.utc(row.cursor_at), T0)
            self.assertIsNone(row.last_success_at)
            self.assertTrue(row.last_error)
            self.assertNotIn("fixture-secret", row.last_error)
        self.assertEqual(await self.counts(), (0, 0))

    async def test_invalid_second_issue_rolls_back_entire_import_batch(self):
        await self.configure()
        self.clock += timedelta(seconds=10)
        malformed = upstream(2)
        del malformed["id"]
        self.issues = [upstream(), malformed]
        response = await self.http.post(self.path + "/run", headers=self.headers)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(await self.counts(), (0, 0))
        async with self.sessions() as session:
            self.assertEqual(sync.utc((await session.get(Sync, "catalog")).cursor_at), T0)

    async def test_http_failure_status_and_hint_survive_api_and_persisted_error(self):
        await self.configure()
        self.clock += timedelta(seconds=10)
        for code, hint in ((401, "账号认证失效"), (403, "账号权限不足"),
                           (404, "当前账号不可见"), (429, "限流"), (503, "服务暂时异常")):
            with self.subTest(code=code):
                self.scanner.side_effect = sync.remote.GitLabHTTPError(code, "GET")
                response = await self.http.post(self.path + "/run", headers=self.headers)
                self.assertEqual(response.status_code, 409, response.text)
                message = response.json()["detail"]
                self.assertIn(f"HTTP {code}", message)
                self.assertIn(hint, message)
                self.assertNotIn("fixture-secret", message)
                async with self.sessions() as session:
                    row = await session.get(Sync, "catalog")
                    self.assertEqual(row.last_error, message)
                    self.assertEqual(sync.utc(row.cursor_at), T0)
                    self.assertIsNone(row.last_success_at)
        self.assertEqual(await self.counts(), (0, 0))

    async def test_github_rate_limit_defers_poll_and_queued_first_starts_until_reset(self):
        await self.github_delivery_project({"nodes": []})
        cid = "github-catalog"
        visible = []
        throttle = sync.github_remote.GitHubHTTPError(403, "GET", rate_limited=True, retry_after=900)
        with patch.object(sync.github_remote, "scan", return_value={"issues": visible, "members": []}) as scan, \
                patch.object(sync.github_remote, "started", return_value={"ok": True}) as started:
            async with self.sessions() as session:
                await sync.configure(session, cid, enabled=True, started_label="started", user_id="manager")
                self.clock += timedelta(seconds=10)
                visible.extend([upstream(1), upstream(2)])
                await sync.run(session, cid, force=True)
                for task in (await session.scalars(select(models.Task))).all():
                    await access.record_started(session, task)
                await session.execute(update(Link).values(next_retry_at=self.clock))
                await session.commit()

                scan.side_effect = throttle
                with self.assertRaises(sync.github_remote.GitHubHTTPError):
                    await sync.run(session, cid, force=True)
                setting = await session.get(Sync, cid)
                self.assertEqual(sync.utc(setting.next_poll_at), self.clock + timedelta(seconds=900))
                self.assertIn("限流", setting.last_error)
                self.clock += timedelta(seconds=899)
                self.assertEqual((await sync.run(session, cid))["skipped"], "not_due")
                self.assertEqual(await worker.writebacks(session, cid), 0)
                started.assert_not_called()

                self.clock += timedelta(seconds=1)
                scan.side_effect = None
                self.assertEqual((await sync.run(session, cid))["created"], 0)
                started.side_effect = throttle
                self.assertEqual(await worker.writebacks(session, cid), 0)
                started.assert_called_once()
                links = (await session.scalars(select(Link))).all()
                self.assertTrue(all(sync.utc(link.next_retry_at) == self.clock + timedelta(seconds=900) for link in links))
                self.assertEqual(sync.utc(setting.next_poll_at), self.clock + timedelta(seconds=900))
                self.clock += timedelta(seconds=900)
                started.side_effect = None
                self.assertEqual(await worker.writebacks(session, cid), 2)

    async def test_writeback_http_failure_retains_permission_hint_and_retry_state(self):
        task_id = await self.first_import()
        async with self.sessions() as session:
            await access.record_started(session, await session.get(models.Task, task_id))
            link = await session.scalar(select(Link))
            link.next_retry_at = self.clock - timedelta(seconds=1)
            await session.commit()
        self.started.side_effect = sync.remote.GitLabHTTPError(403, "PUT")
        async with self.sessions() as session:
            self.assertEqual(await worker.writebacks(session, "catalog"), 0)
            link = await session.scalar(select(Link))
            self.assertEqual((link.writeback_state, link.writeback_attempts), ("error", 1))
            self.assertIsNotNone(link.next_retry_at)
            self.assertIn("HTTP 403", link.last_error)
            self.assertIn("账号权限不足", link.last_error)
            self.assertIn("执行继续，回写等待重试", link.last_error)
            self.assertNotIn("游标未推进", link.last_error)

    async def test_pause_resume_preserves_original_start_and_catches_paused_interval(self):
        await self.first_import()
        paused_cursor = self.clock
        await self.configure(False)
        calls = self.scanner.call_count
        paused = await self.http.post(self.path + "/run", headers=self.headers)
        self.assertEqual(paused.status_code, 409)
        self.assertEqual(self.scanner.call_count, calls)
        self.clock += timedelta(minutes=5)
        restored = await self.configure(True)
        self.assertEqual(restored["enabledAt"], T0.isoformat())
        async with self.sessions() as session:
            self.assertEqual(sync.utc((await session.get(Sync, "catalog")).cursor_at), paused_cursor)
        self.issues = [upstream(2, created=paused_cursor + timedelta(minutes=1))]
        self.assertEqual((await self.run_once())["created"], 1)
        self.assertEqual(await self.counts(), (2, 2))

    async def test_explicit_identity_mapping_never_uses_name_equality(self):
        response = await self.configure()
        members = {item["externalUserId"]: item for item in response["members"]}
        self.assertIsNone(members["114"]["userId"])
        self.assertEqual((members["42"]["userId"], members["42"]["mappingSource"]), ("trusted", "integration"))
        mapped = await self.http.put(self.path + "/members/114", headers=self.headers, json={"userId": "same-name"})
        self.assertEqual(mapped.status_code, 200, mapped.text)
        self.clock += timedelta(seconds=10)
        await self.run_once()
        async with self.sessions() as session:
            member = await session.get(Member, ("catalog", "114"))
            self.assertEqual((member.user_id, member.mapping_source), ("same-name", "manual"))
        self.members = [self.members[1]]
        await self.run_once()
        async with self.sessions() as session:
            self.assertFalse((await session.get(Member, ("catalog", "114"))).active)

    async def test_http_requires_permission_and_rejects_cross_org_catalog_and_mapping(self):
        await self.configure()
        methods = [("get", self.path, None), ("put", self.path, {"enabled": False}),
            ("post", self.path + "/run", None), ("put", self.path + "/members/114", {"userId": "trusted"})]
        for user_id, status in [(None, 401), ("same-name", 403), ("other-manager", 403)]:
            headers = {} if user_id is None else {"Authorization": "Bearer " + sign_token(user_id)}
            for method, url, body in methods:
                with self.subTest(user=user_id, method=method, url=url):
                    response = await self.http.request(method, url, headers=headers, json=body)
                    self.assertEqual(response.status_code, status, response.text)
        foreign = self.path.replace("/catalog/", "/other-catalog/")
        self.assertEqual((await self.http.get(foreign, headers=self.headers)).status_code, 403)
        for target in ["other-manager", "inactive", "missing"]:
            response = await self.http.put(self.path + "/members/114", headers=self.headers, json={"userId": target})
            self.assertEqual(response.status_code, 409, response.text)
        async with self.sessions() as session:
            self.assertIsNone((await session.get(Member, ("catalog", "114"))).user_id)

    async def test_http_validation_does_not_enable_or_contact_source(self):
        for body in [{"enabled": "true"}, {"enabled": True, "startedLabel": "status::doing"},
                     {"enabled": True, "startedLabel": "a,b"}, {"enabled": True, "startedLabel": ""}]:
            response = await self.http.put(self.path, headers=self.headers, json=body)
            self.assertEqual(response.status_code, 422)
        self.scanner.assert_not_called()
        async with self.sessions() as session:
            self.assertIsNone(await session.get(Sync, "catalog"))

    async def test_manual_and_automatic_runs_share_lease_and_database_unique_identity(self):
        await self.configure()
        entered, release = threading.Event(), threading.Event()
        def blocked_scan(*args):
            entered.set()
            if not release.wait(8):
                raise RuntimeError("fixture synchronization timed out")
            return {"issues": [upstream()], "members": deepcopy(self.members)}
        self.clock += timedelta(seconds=10)
        self.scanner.side_effect = blocked_scan
        pending = asyncio.create_task(self.http.post(self.path + "/run", headers=self.headers))
        try:
            self.assertTrue(await asyncio.to_thread(entered.wait, 5))
            async with self.sessions() as session:
                with self.assertRaises(resource_leases.LeaseBusy):
                    await sync.run(session, "catalog")
            response = await self.http.post(self.path + "/run", headers=self.headers)
            self.assertEqual(response.status_code, 423, response.text)
        finally:
            release.set()
        response = await pending
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(await self.counts(), (1, 1))
        async with self.sessions() as session:
            original = await session.scalar(select(Link))
            session.add(Link(catalog_id="catalog", issue_iid=original.issue_iid,
                issue_id="another-id", task_id="another-task"))
            with self.assertRaises(IntegrityError):
                await session.commit()
            await session.rollback()
        async with self.sessions() as session:
            result = await sync.run(session, "catalog")
            self.assertEqual(result["skipped"], "not_due")

    async def test_source_uses_one_fresh_query_per_operation_under_pressure(self):
        queries = []
        def record(_connection, _cursor, statement, _parameters, _context, _many):
            if statement.lstrip().upper().startswith("SELECT"):
                queries.append(statement)
        event.listen(self.engine.sync_engine, "before_cursor_execute", record)
        try:
            async with self.sessions() as session:
                for _ in range(100):
                    repo, cfg = await sync.source(session, "catalog")
                    self.assertEqual(repo.external_id, "149")
                    self.assertEqual(cfg["_auth_user"], "fixture-account")
                self.assertEqual(len(queries), 100)
        finally:
            event.remove(self.engine.sync_engine, "before_cursor_execute", record)

    async def test_source_observes_revocation_and_rotation_despite_retained_identity_map(self):
        async with self.sessions() as session:
            repo, cfg = await sync.source(session, "catalog")
            integration = await session.get(models.Integration, "integration")
            await session.commit()
            async with self.sessions() as other:
                row = await other.get(models.Integration, "integration")
                row.config = {**row.config, "pullAuth": {"user": "rotated", "secret": "new-test-secret"}}
                await other.commit()
            _, cfg = await sync.source(session, "catalog")
            self.assertEqual(cfg["_auth_user"], "rotated")
            await session.commit()
            async with self.sessions() as other:
                await other.execute(update(am.ScmRepository).where(am.ScmRepository.id == repo.id).values(archived=True))
                await other.commit()
            with self.assertRaises(ValueError):
                await sync.source(session, "catalog")
            self.assertTrue(repo.archived)
            self.assertEqual(integration.config["pullAuth"]["user"], "rotated")

    async def test_writeback_stops_new_remote_writes_after_subscription_paused_mid_batch(self):
        await self.first_import()
        async with self.sessions() as session:
            first = await session.scalar(select(Link))
            first.started_at = self.clock
            first.writeback_state = "pending"
            session.add(Link(id="next-writeback", catalog_id="catalog", issue_id="1002", issue_iid=2,
                task_id=first.task_id + "-second", started_at=self.clock + timedelta(seconds=1), writeback_state="pending"))
            session.add(models.Task(id=first.task_id + "-second", title="Second isolated issue"))
            await session.commit()
        original = sync.call_remote
        async def remote_then_pause(session, lease, method, *args):
            result = await original(session, lease, method, *args)
            async with self.sessions() as other:
                await other.execute(update(Sync).where(Sync.catalog_id == "catalog").values(enabled=False))
                await other.commit()
            return result
        with patch.object(sync, "call_remote", side_effect=remote_then_pause):
            async with self.sessions() as session:
                self.assertEqual(await worker.writebacks(session, "catalog"), 1)
                second = await session.get(Link, "next-writeback")
                self.assertEqual(second.writeback_state, "error")
                self.assertIsNone(second.sent_at)
        self.assertEqual(self.started.call_count, 1)

    async def test_first_start_is_transactional_frozen_and_retries_to_sent_once(self):
        task_id = await self.first_import()
        async with self.sessions() as session:
            task = await session.get(models.Task, task_id)
            self.assertTrue(await access.record_started(session, task))
            await session.rollback()
        async with self.sessions() as session:
            self.assertEqual((await session.scalar(select(Link))).writeback_state, "waiting")
            task = await session.get(models.Task, task_id)
            self.assertTrue(await access.record_started(session, task))
            await session.commit()
            link = await session.scalar(select(Link))
            link.next_retry_at = self.clock - timedelta(seconds=1)
            first_start = link.started_at
            self.assertEqual(link.writeback_label, "处理中")
            config = await session.get(Sync, "catalog")
            config.started_label = "Changed after start"
            await session.commit()
        self.started.side_effect = RuntimeError("fixture-secret")
        async with self.sessions() as session:
            self.assertEqual(await worker.writebacks(session, "catalog"), 0)
            link = await session.scalar(select(Link))
            self.assertEqual((link.writeback_state, link.writeback_attempts), ("error", 1))
            self.assertNotIn("fixture-secret", link.last_error)
        self.clock += timedelta(seconds=61)
        self.started.side_effect = None
        self.started.return_value = {"ok": True}
        async with self.sessions() as session:
            self.assertEqual(await worker.writebacks(session, "catalog"), 1)
            task = await session.get(models.Task, task_id)
            task.status = "done"
            self.assertFalse(await access.record_started(session, task))
            await session.commit()
        async with self.sessions() as session:
            self.assertEqual(await worker.writebacks(session, "catalog"), 0)
            link = await session.scalar(select(Link))
            self.assertEqual((link.writeback_state, link.writeback_attempts, link.started_at), ("sent", 2, first_start))
            self.assertEqual((await session.get(models.Task, task_id)).status, "done")
        self.assertEqual(self.started.call_count, 2)
        self.assertEqual(self.started.call_args.args[-1], "处理中")

    async def test_closed_upstream_manual_and_pause_never_rewrite_local_later_state(self):
        task_id = await self.first_import()
        await self.configure(False)
        async with self.sessions() as session:
            task = await session.get(models.Task, task_id)
            task.status = "doing"
            self.assertTrue(await access.record_started(session, task))
            await session.commit()
            link = await session.scalar(select(Link))
            link.next_retry_at = self.clock - timedelta(seconds=1)
            await session.commit()
            self.assertEqual(await worker.writebacks(session, "catalog"), 0)
        self.started.assert_not_called()
        await self.configure(True)
        self.started.return_value = {"ok": False, "manual": True, "reason": "issue_closed"}
        async with self.sessions() as session:
            self.assertEqual(await worker.writebacks(session, "catalog"), 0)
            self.assertEqual((await session.scalar(select(Link))).writeback_state, "manual")
            self.assertEqual((await session.get(models.Task, task_id)).status, "doing")
        async with self.sessions() as session:
            self.assertEqual(await worker.writebacks(session, "catalog"), 0)
        self.assertEqual(self.started.call_count, 1)

    async def test_unconfirmed_writeback_retries_then_enters_manual_at_limit(self):
        task_id = await self.first_import()
        async with self.sessions() as session:
            await access.record_started(session, await session.get(models.Task, task_id))
            await session.commit()
        self.started.return_value = {"ok": False}
        for attempt in range(1, 6):
            async with self.sessions() as session:
                link = await session.scalar(select(Link))
                link.next_retry_at = self.clock - timedelta(seconds=1)
                await session.commit()
                await worker.writebacks(session, "catalog")
                await session.refresh(link)
                self.assertEqual(link.writeback_attempts, attempt)
                self.assertEqual(link.writeback_state, "manual" if attempt == 5 else "error")
        async with self.sessions() as session:
            await worker.writebacks(session, "catalog")
        self.assertEqual(self.started.call_count, 5)


class RepositoryIssueWorkerSchedulingTests(unittest.IsolatedAsyncioTestCase):
    async def test_slow_repository_stays_single_flight_while_next_tick_runs_completed_repository(self):
        # Exercise the actual loop with controlled minute boundaries. Only its
        # repository job and catalog lookup are replaced; no wall-clock wait.
        release_next_tick = asyncio.Event()
        first_fast_done = asyncio.Event()
        second_fast_done = asyncio.Event()
        slow_cancelled = asyncio.Event()
        never = asyncio.Event()
        calls = {"slow": 0, "fast": 0}
        waits = []

        async def minute_boundary(delay):
            waits.append(delay)
            if len(waits) == 1:
                await release_next_tick.wait()
            else:
                await never.wait()

        async def repository_job(catalog_id, limit):
            async with limit:
                calls[catalog_id] += 1
                if catalog_id == "slow":
                    try:
                        await never.wait()
                    finally:
                        slow_cancelled.set()
                elif calls["fast"] == 1:
                    first_fast_done.set()
                else:
                    second_fast_done.set()

        with patch.object(worker, "enabled_ids", return_value=["slow", "fast"]), \
             patch.object(worker, "one", side_effect=repository_job), \
             patch.object(worker.asyncio, "sleep", side_effect=minute_boundary):
            loop = asyncio.create_task(worker.tick_loop())
            try:
                await asyncio.wait_for(first_fast_done.wait(), timeout=5)
                self.assertEqual(calls, {"slow": 1, "fast": 1})
                release_next_tick.set()
                await asyncio.wait_for(second_fast_done.wait(), timeout=5)
                self.assertEqual(calls, {"slow": 1, "fast": 2})
                self.assertEqual(len(waits), 2)
                self.assertTrue(all(1 <= delay <= 60 for delay in waits))
            finally:
                loop.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await loop
            self.assertTrue(slow_cancelled.is_set(), "loop cancellation must drain its in-flight jobs")


if __name__ == "__main__":
    unittest.main()
