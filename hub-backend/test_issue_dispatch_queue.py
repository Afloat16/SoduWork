"""Exercise GitHub Issue dispatch as an owner's device capacity and login change."""
import json
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am, models
from app import memory_record_models, project_context_models  # noqa: F401 - register workflow context tables
from app.db import Base
from app.repository_issue_models import RepositoryIssueLink, RepositoryIssueSync
from app.services import (
    access_policy, issue_auto_dispatch, plugin_packages, project_issue_delivery, runner_hub,
    workflow_contracts, workflow_engine, workflow_runs,
)


class IssueAgentSelectionTests(unittest.TestCase):
    def test_claim_policy_binds_only_to_the_selected_runner_and_prepared_repository(self):
        root = str(Path(__file__).resolve().parent)
        context = {"repo": {"path": root}, "workDir": root, "workspacePrepared": True,
                   "workspaceManaged": True, "pluginRunId": "run", "pluginNode": "implement"}
        access = {"mode": "standard", "agentId": "codex", "clientId": "mine"}
        for mode in ("standard", "full"):
            ctx = {**context, "issueExecutionAccess": {**access, "mode": mode}}
            access_policy.bind_issue_access(ctx, "mine", "codex")
            policy = access_policy.prepare_turn("codex", ctx["accessPolicy"], root,
                                                local_dialogue=False, mode="work")
            self.assertEqual((policy["mode"], policy["workspaceRoot"]), (mode, root))
        for client, agent, changes in (("peer", "codex", {}), ("mine", "qwen", {}),
                                       ("mine", "codex", {"workspaceManaged": False}),
                                       ("mine", "codex", {"accessPolicy": {"mode": "full"}})):
            with self.assertRaises(access_policy.PolicyError):
                access_policy.bind_issue_access({**context, "issueExecutionAccess": access, **changes},
                                                client, agent)
        access_policy.validate_issue_mode("pi", "full")
        with self.assertRaisesRegex(access_policy.UnsupportedPolicyError, "不支持标准权限"):
            access_policy.validate_issue_mode("pi", "standard")

    def test_personal_selection_cannot_change_a_pinned_agent_or_fall_back(self):
        workflow = {"nodes": [{"key": "implement", "type": "ai"}]}
        binding = {"nodeOverrides": {"implement": {"execution": {"agentKind": "local:pi"}}}}
        preferences = {"agentKind": "local:codex"}
        self.assertEqual(workflow_runs.issue_execution_overrides(workflow, binding, preferences), {})
        with self.assertRaisesRegex(ValueError, "底座"):
            workflow_runs.issue_execution_overrides(workflow, binding, {**preferences, "fallbackMode": "strict"})
        matched = {"agentKind": "local:pi", "fallbackMode": "strict"}
        self.assertEqual(workflow_runs.issue_execution_overrides(workflow, binding, matched), {"implement": matched})


class IssueDispatchQueueTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addAsyncCleanup(engine.dispose)
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        self.session = async_sessionmaker(engine, expire_on_commit=False)()
        self.addAsyncCleanup(self.session.close)
        workflow_file = Path(__file__).parent / "plugins" / "issue-code-delivery.json"
        manifest, workflow, report = plugin_packages.normalize(json.loads(workflow_file.read_text("utf-8")))
        settings = {"catalogId": "source", "repoId": "repo", "bindingId": "binding",
                    "agentKind": "local:codex", "autoRun": True, "fallbackToOwner": True}
        self.project = models.Project(id="project", org_id="org", name="Test project", owner_user_id="owner")
        self.task = models.Task(id="task", title="Test Issue", origin="github_issue", status="todo",
                                project_id="project", repo_id="repo", assignee_user_id="owner", triage_stage="intake")
        self.session.add_all([
            models.OrgUnit(id="org", name="Test organization"),
            models.User(id="owner", org_id="org", username="owner"),
            self.project, self.task,
            models.Integration(id="github", name="Test GitHub", type="github", enabled=True),
            am.ScmRepository(id="source", org_id="org", integration_id="github", provider="github",
                             external_id="1", full_name="example/test", active=True),
            models.Repo(id="repo", org_id="org", project_id="project", source_repository_id="source",
                        git_url="https://github.com/example/test.git", default_branch="main", merge_branch="main"),
            am.ProjectAutomationProfile(project_id="project", config={"issueDelivery": settings}),
            am.Plugin(id="plugin", org_id="org", key=manifest["key"], name="Issue workflow", enabled=True),
            am.PluginVersion(id="v1", plugin_id="plugin", version=manifest["version"], checksum="fixture",
                             trust_state="approved", enabled=True, manifest=manifest, workflow=workflow,
                             capability_report=report),
            am.PluginBinding(id="binding", org_id="org", project_id="project", plugin_id="plugin", version_id="v1"),
            RepositoryIssueLink(catalog_id="source", issue_id="101", issue_iid=1, task_id="task"),
            RepositoryIssueSync(catalog_id="source", enabled=True),
        ])
        issue_auto_dispatch.enroll(self.session, self.task, "source", "owner")
        now = datetime.now(timezone.utc)
        self.runners = {}
        for age, device in enumerate(("recent", "other")):
            self.session.add(models.Client(id=device, user_ref="owner", name=device, auth_state="active",
                                           last_seen_at=now - timedelta(minutes=age)))
            node = runner_hub._Runner(None, {
                "runnerId": device, "clientId": device, "tags": [runner_hub.CLIENT_TAG], "inventoryReady": True,
                "dispatchMode": "accepting", "maxConcurrent": 1, "agents": [{"key": "codex", "auth": "authed"}],
                "capabilities": {"schemaVersion": 3, "available": ["repository", "files", "terminal"]},
            })
            node.ready = True
            node.dispatch_mode = "accepting"
            self.runners[device] = node
        await self.session.commit()
        self.enterContext(patch.object(runner_hub, "_RUNNERS", self.runners))
        self.enterContext(patch.object(runner_hub, "call_sync", return_value={"ok": True, "data": {"ok": True}}))

    async def test_personal_access_cannot_follow_another_owner_runtime_or_review_node(self):
        self.task.owner_client_id = "recent"
        self.task.owner_user_id = self.task.assignee_user_id = "owner"
        grant = {"mode": "full", "agentId": "codex", "clientId": "recent"}
        run = am.WorkflowRun(id=issue_auto_dispatch.execution_run_id(self.task.id), task_id=self.task.id,
            initiated_by="owner", context={"issueDeliveryOwner": {"userId": "owner", "clientId": "recent"},
                                           "issueExecutionAccess": grant})
        check = workflow_engine._claimed_issue_access
        access, device = await check(self.session, run, self.task, "ai", "local:codex")
        self.assertEqual((access, device.id), (grant, "recent"))
        self.assertEqual(await check(self.session, run, self.task, "ai_review", "local:codex"), ({}, None))
        with self.assertRaises(workflow_contracts.WorkflowConfigurationError):
            await check(self.session, run, self.task, "ai", "local:pi")
        self.task.owner_client_id = "other"
        with self.assertRaises(workflow_contracts.WorkflowConfigurationError):
            await check(self.session, run, self.task, "ai", "local:codex")

    async def _claimed_pi(self):
        self.task.owner_client_id = "recent"
        self.task.owner_user_id = self.task.assignee_user_id = "owner"
        self.task.triage_stage = "ready"
        device = await self.session.get(models.Client, "recent")
        device.config = {"modelProviders": [{"id": "own", "personal": True,
                                            "baseUrl": "https://fixture.invalid/v1"}]}
        device.model_keys = {"own": "fixture-credential"}
        device.models = [{"name": "account-model", "providerId": "own"}]
        device.agent_models = {}
        runner = self.runners["recent"]
        runner.agents = [{"key": "pi", "auth": "authed"}]
        runner.caps = [access_policy.ISSUE_CAP]
        version = await self.session.get(am.PluginVersion, "v1")
        node = next(row for row in version.workflow["nodes"] if row["key"] == "implement")
        execution = {"agentKind": "local:pi", "fallbackMode": "strict"}
        run = am.WorkflowRun(id=issue_auto_dispatch.execution_run_id(self.task.id), task_id=self.task.id,
            initiated_by="owner", plugin_id="plugin", plugin_version_id="v1", binding_id="binding",
            context={"issueDeliveryOwner": {"userId": "owner", "clientId": "recent"},
                     "issueExecutionAccess": {"mode": "full", "agentId": "pi", "clientId": "recent"},
                     "execution": execution, "executionOverrides": {"implement": execution}})
        nr = am.NodeRun(run_id=run.id, node_key="implement", node_type="ai", idempotency_key="impl")
        self.session.add_all([run, nr])
        await self.session.commit()
        return device, run, nr, node, version

    async def test_claimed_pi_resolves_owners_account_model_only_for_the_bound_runner(self):
        _, run, nr, node, version = await self._claimed_pi()
        self.assertEqual(await self.session.scalar(select(func.count()).select_from(models.ModelDef)), 0)
        with patch.object(runner_hub, "call_sync", return_value={"ok": True, "data": {"ref": "fixture"}}) as rpc:
            await workflow_engine._execute_ai(self.session, run, nr, node, self.task, version, instruction="")
        runner, operation, data = rpc.call_args.args
        self.assertIs(runner, self.runners["recent"])
        self.assertEqual((operation, data["cli"]), ("job.dispatch", "pi"))
        llm = data["cfg"].get("llm") or {}
        self.assertEqual(llm.get("model"), "account-model")
        self.assertEqual(llm.get("base"), "https://fixture.invalid/v1")
        self.assertEqual(llm.get("key"), "fixture-credential")
        self.assertEqual(nr.executor["resolved"]["model"], "account-model")
        events = (await self.session.scalars(select(models.TaskEvent))).all()
        audit = str([run.context, nr.input, nr.executor, data["ctx"], *(vars(event) for event in events)])
        self.assertNotIn("fixture-credential", audit)
        self.assertNotIn("fixture.invalid", audit)

    async def test_removed_claimant_model_cannot_silently_use_another_account_model(self):
        device, run, nr, node, version = await self._claimed_pi()
        device.agent_models = {"pi": {"name": "removed", "providerId": "own"}}
        await self.session.commit()
        with patch.object(runner_hub, "call_sync", return_value={"ok": True, "data": {"ref": "fixture"}}) as rpc:
            with self.assertRaises(workflow_contracts.WorkflowConfigurationError):
                await workflow_engine._execute_ai(self.session, run, nr, node, self.task, version, instruction="")
        rpc.assert_not_called()

    async def test_claimed_pi_retains_configured_workflow_model(self):
        _, run, nr, node, version = await self._claimed_pi()
        settings = {"llm_base_url": "https://company.invalid/v1", "llm_api_key": "company-credential",
                    "llm_model": "company-default"}
        self.session.add_all([models.AppSetting(key=key, value=value) for key, value in settings.items()])
        await self.session.commit()
        with patch.object(runner_hub, "call_sync", return_value={"ok": True, "data": {"ref": "fixture"}}) as rpc:
            await workflow_engine._execute_ai(self.session, run, nr, node, self.task, version, instruction="")
        llm = rpc.call_args.args[2]["cfg"]["llm"]
        self.assertEqual((llm["model"], llm["key"]), ("company-default", "company-credential"))

    async def test_project_triggered_workflow_does_not_inherit_personal_credentials(self):
        _, run, nr, node, version = await self._claimed_pi()
        run.context = {k: v for k, v in run.context.items() if k != "issueExecutionAccess"}
        with patch.object(runner_hub, "call_sync", return_value={"ok": True, "data": {"ref": "fixture"}}) as rpc:
            await workflow_engine._execute_ai(self.session, run, nr, node, self.task, version, instruction="")
        self.assertNotIn("llm", rpc.call_args.args[2]["cfg"])

    async def test_unpinned_issue_uses_other_device_when_preferred_runner_is_full(self):
        for node in self.runners.values():
            node.busy = 1
        status = await project_issue_delivery.status(self.session, self.project)
        self.assertEqual(status["checks"]["execution"]["state"], "pending")
        self.assertEqual(await issue_auto_dispatch.dispatch_for_catalog(self.session, "source"),
                         {"started": 0, "pending": 1})
        self.assertIsNone(self.task.owner_client_id)
        self.runners["other"].busy = 0
        result = await issue_auto_dispatch.dispatch_for_catalog(self.session, "source")
        self.assertEqual(result["started"], 1)
        self.assertEqual(self.task.owner_client_id, "other")
        self.assertEqual(await issue_auto_dispatch.dispatch_for_catalog(self.session, "source"),
                         {"started": 0, "pending": 0})
        self.assertEqual(await self.session.scalar(select(func.count()).select_from(am.WorkflowRun)), 1)

    async def test_logged_out_codex_is_pending_until_it_signs_in(self):
        for node in self.runners.values():
            node.agents[0]["auth"] = "unauthed"
        status = await project_issue_delivery.status(self.session, self.project)
        self.assertEqual(status["checks"]["execution"]["state"], "pending")
        self.runners["other"].agents[0]["auth"] = "authed"
        status = await project_issue_delivery.status(self.session, self.project)
        self.assertEqual(status["checks"]["execution"]["state"], "ready")

    async def test_pinned_full_runner_waits_then_starts_once_when_capacity_returns(self):
        self.task.owner_client_id = "recent"
        await self.session.commit()
        self.runners["recent"].busy = 1
        self.assertEqual(await issue_auto_dispatch.dispatch_for_catalog(self.session, "source"),
                         {"started": 0, "pending": 1})
        self.assertEqual(self.task.owner_client_id, "recent")
        self.runners["recent"].busy = 0
        self.assertEqual(await issue_auto_dispatch.dispatch_for_catalog(self.session, "source"),
                         {"started": 1, "pending": 0})
        self.assertEqual(self.task.owner_client_id, "recent")
        self.assertEqual(await issue_auto_dispatch.dispatch_for_catalog(self.session, "source"),
                         {"started": 0, "pending": 0})


if __name__ == "__main__":
    unittest.main()
