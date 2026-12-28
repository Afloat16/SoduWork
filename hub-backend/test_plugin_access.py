"""Isolated database/API permissions regression; no real Hub or model calls.

For UI verification: python test_plugin_access.py --serve [port]. This exposes
fixture-only authentication on loopback and never imports the production app.
"""
import asyncio
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

# Set this before any app import so --serve cannot inherit the developer's .env.
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am, models
from app.db import Base, get_session
from app.deps import current_client, current_user
from app.api import plugin_client_catalog, plugin_client_runs, plugin_permissions, plugins
from app.services import (ai_exec, plugin_access, plugin_audience, plugin_catalog,
                          plugin_drafts, plugin_installed, plugin_mcp_gateway, plugin_package_resources,
                          plugin_packages, plugin_service, rbac, workflow_contracts, workflow_engine)
from pack_plugin import pack_app_draft
from tests.sqlite_schema import create_fresh_sqlite_schema


def draft(**values):
    return {"template": "method", "key": "permission-fixture", "name": "权限验证插件",
            "description": "仅用于隔离环境验证插件权限", "version": "1.0.0",
            "instructions": "按用户请求整理资料。", **values}


async def fixture():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await create_fresh_sqlite_schema(conn, Base.metadata)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    temporary = tempfile.TemporaryDirectory(prefix="soduwork-plugin-access-")
    temporary._storage_patch = patch.object(plugin_packages, "package_root", return_value=temporary.name)
    temporary._storage_patch.start()
    content = plugin_drafts.build(draft())
    parsed = plugin_packages.parse(content)
    package = Path(temporary.name) / "fixture.zip"
    package.write_bytes(content)
    async with factory() as session:
        session.add_all([
            models.OrgUnit(id="company", name="演示公司"),
            models.OrgUnit(id="team", name="设计团队", parent_id="company"),
            models.OrgUnit(id="subteam", name="体验小组", parent_id="team"),
            models.OrgUnit(id="other", name="其他公司"),
            models.Role(id="manager", name="插件管理员", permissions=["plugin.manage", "plugin.run"]),
            models.User(id="admin", username="fixture-admin", display_name="测试管理员",
                        org_id="company", role_id="manager"),
            models.User(id="author", username="fixture-author", display_name="原作者", org_id="company"),
            models.User(id="employee", username="fixture-employee", display_name="测试员工", org_id="subteam"),
            models.User(id="outside", username="fixture-outsider", display_name="外部员工", org_id="other"),
            models.User(id="disabled", username="fixture-disabled", org_id="company", is_active=False),
            *[models.Client(id="device-" + key, user_ref=key, auth_state="active")
              for key in ("admin", "author", "employee", "outside")],
            am.Plugin(id="permission-plugin", key="permission-fixture", name="权限验证插件",
                      org_id="company", enabled=True, created_by="author"),
            am.PluginVersion(id="permission-v1", plugin_id="permission-plugin", version="1.0.0",
                             checksum=parsed["checksum"], enabled=True, trust_state="approved",
                             manifest=parsed["manifest"], workflow=parsed["workflow"],
                             capability_report=parsed["capabilities"], package_path=str(package),
                             created_by="author"),
            am.PluginInstallation(plugin_id="permission-plugin", version_id="permission-v1",
                                  user_id="employee", enabled=True),
            am.PluginBinding(id="permission-binding", plugin_id="permission-plugin",
                             version_id="permission-v1", org_id="company", enabled=True),
        ])
        await session.commit()
    app = FastAPI()
    app.add_middleware(CORSMiddleware, allow_origins=["http://127.0.0.1:5173", "http://127.0.0.1:5175"],
                       allow_methods=["*"], allow_headers=["*"])

    async def database():
        async with factory() as session:
            yield session

    async def admin():
        async with factory() as session:
            user = await session.get(models.User, "admin")
            user._perms = {"plugin.manage", "plugin.run"}
            return user

    async def client(x_test_user: str = Header(default="employee")):
        async with factory() as session:
            return await session.get(models.Client, "device-" + x_test_user)

    app.dependency_overrides.update({get_session: database, current_user: admin, current_client: client})
    for router in (plugins.router, plugin_client_catalog.router, plugin_client_runs.router,
                   plugin_permissions.router, plugin_permissions.admin_router):
        app.include_router(router)
    return engine, factory, temporary, app


class PluginAccessTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine, self.factory, self.temporary, self.app = await fixture()
        self.session = self.factory()
        self.plugin = await self.session.get(am.Plugin, "permission-plugin")
        self.version = await self.session.get(am.PluginVersion, "permission-v1")
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://fixture")

    async def asyncTearDown(self):
        await self.http.aclose()
        await self.session.close()
        await self.engine.dispose()
        self.temporary._storage_patch.stop()
        self.temporary.cleanup()

    async def test_recover_artifacts_rolls_back_rejected_attempt_and_uses_older_delivery(self):
        async def owning_client(database=Depends(get_session)):
            return await database.get(models.Client, "device-employee")

        self.app.dependency_overrides[current_client] = owning_client
        self.version.workflow = {"nodes": [{"key": "implement", "type": "ai",
            "outputs": [{"key": "change", "kind": "git", "required": True}]}]}
        task = models.Task(id="recover-task", owner_client_id="device-employee",
                           owner_user_id="employee", title="Original", status="todo")
        run = am.WorkflowRun(id="recover-run", task_id=task.id, plugin_id=self.plugin.id,
                             plugin_version_id=self.version.id, state="failed")
        nodes = [am.NodeRun(id=ref, run_id=run.id, node_key="implement", node_type="ai",
                            state="failed", attempt=attempt, idempotency_key=ref,
                            executor={"ref": ref}, output={"failureKind": "contract"})
                 for ref, attempt in (("old-branch", 1), ("new-detached", 2))]
        self.session.add_all([task, run, *nodes])
        await self.session.commit()

        def status(_ctx, ref):
            return {"ok": True, "done": True, "gitHead": "a" * 40,
                    "gitBranch": "fix/recover-task" if ref == "old-branch" else ""}

        async def verify(session, checked_task, _executor, ref, _status, _contract, **_kwargs):
            self.assertEqual(checked_task.title, "Original")
            if ref == "old-branch" and accept_old:
                return {"branch": "fix/recover-task", "commit": "a" * 40}
            checked_task.title = "Rejected candidate mutation"
            await session.flush()
            raise workflow_contracts.WorkflowContractError("Git branch could not be verified")

        path = "/api/v1/plugin-runs/recover-run/recover-artifacts"
        with (patch.object(ai_exec, "load", new=AsyncMock(return_value={})),
              patch.object(ai_exec, "status_sync", side_effect=status),
              patch.object(ai_exec, "pull_artifacts", new=AsyncMock(return_value={})),
              patch.object(workflow_engine, "_verified_git_delivery", side_effect=verify),
              patch.object(workflow_engine, "_schedule", new=AsyncMock())):
            accept_old = False
            rejected = await self.http.post(path)
            self.assertEqual(rejected.status_code, 409, rejected.text)
            self.assertEqual([item["ref"] for item in rejected.json()["detail"]["attempts"]],
                             ["new-detached", "old-branch"])
            accept_old = True
            recovered = await self.http.post(path)

        self.assertEqual(recovered.status_code, 200, recovered.text)
        body = recovered.json()
        self.assertEqual(body["recoveredFrom"]["ref"], "old-branch")
        self.assertEqual(body["attempts"][0]["recoveryError"], "Git branch could not be verified")
        self.assertEqual(body["recoveredNode"]["state"], "succeeded")
        await self.session.refresh(task)
        self.assertEqual(task.title, "Original")

    async def test_manager_can_toggle_legacy_binding_for_project_in_scope(self):
        self.plugin.org_id = None
        self.session.add(models.Project(id="team-project", org_id="team"))
        binding = await self.session.get(am.PluginBinding, "permission-binding")
        binding.org_id = None
        binding.project_id = "team-project"
        await self.session.commit()

        for enabled in (False, True):
            with self.subTest(enabled=enabled):
                response = await self.http.patch(
                    f"/api/v1/admin/plugins/bindings/{binding.id}", json={"enabled": enabled})
                self.assertEqual(response.status_code, 200, response.text)
                await self.session.refresh(binding)
                self.assertEqual((binding.org_id, binding.project_id, binding.enabled),
                                 ("team", "team-project", enabled))

    async def test_superuser_can_maintain_platform_binding(self):
        admin = await self.session.get(models.User, "admin")
        admin.is_super = True
        self.plugin.org_id = None
        binding = await self.session.get(am.PluginBinding, "permission-binding")
        binding.org_id = None
        await self.session.commit()

        response = await self.http.patch(
            f"/api/v1/admin/plugins/bindings/{binding.id}", json={"enabled": False})
        self.assertEqual(response.status_code, 200, response.text)
        await self.session.refresh(binding)
        self.assertIsNone(binding.org_id)
        self.assertFalse(binding.enabled)

    async def test_moving_or_detaching_legacy_project_binding_preserves_owner(self):
        self.plugin.org_id = None
        self.session.add_all([
            models.Project(id="original-project", org_id="team"),
            models.Project(id="next-project", org_id="team"),
        ])
        binding = await self.session.get(am.PluginBinding, "permission-binding")
        for recorded_owner in (None, "company"):
            for project_id in ("next-project", ""):
                with self.subTest(recorded_owner=recorded_owner, project_id=project_id):
                    binding.org_id, binding.project_id = recorded_owner, "original-project"
                    await self.session.commit()
                    response = await self.http.patch(
                        f"/api/v1/admin/plugins/bindings/{binding.id}",
                        json={"projectId": project_id, "enabled": False})
                    self.assertEqual(response.status_code, 200, response.text)
                    await self.session.refresh(binding)
                    self.assertEqual((binding.org_id, binding.project_id), ("team", project_id))

    async def test_stale_owner_in_update_conflicts_without_changing_binding(self):
        self.plugin.org_id = None
        self.session.add(models.Project(id="team-project", org_id="team"))
        binding = await self.session.get(am.PluginBinding, "permission-binding")
        binding.org_id, binding.project_id = "company", "team-project"
        await self.session.commit()

        response = await self.http.patch(
            f"/api/v1/admin/plugins/bindings/{binding.id}",
            json={"orgId": binding.org_id, "enabled": False})
        self.assertEqual(response.status_code, 409, response.text)
        await self.session.refresh(binding)
        self.assertEqual((binding.org_id, binding.project_id, binding.enabled),
                         ("company", "team-project", True))

    async def test_scoped_binding_guard_requires_a_trusted_owner(self):
        self.session.add_all([
            models.Project(id="team-project", org_id="team"),
            models.Project(id="outside-project", org_id="other"),
            models.Project(id="unowned-project", org_id=None),
        ])
        admin = await self.session.get(models.User, "admin")
        scope = await rbac.scope_org_ids(self.session, admin)
        for owner, project in ((None, ""), (None, "missing-project"), (None, "unowned-project"),
                               (None, "outside-project"), ("other", ""), ("team", "outside-project"),
                               ("other", "team-project")):
            with self.subTest(owner=owner, project=project):
                binding = am.PluginBinding(org_id=owner, project_id=project)
                with self.assertRaises(HTTPException) as rejected:
                    await plugins._scoped_binding_owner(self.session, binding, scope)
                self.assertEqual(rejected.exception.status_code, 403)

    async def test_simulate_rejects_nonempty_non_object_fields(self):
        self.version.workflow = {"nodes": []}
        await self.session.commit()
        path = "/api/v1/admin/plugins/versions/permission-v1/simulate"
        for field, message in (("config", "插件配置必须是对象"),
                               ("secretRefs", "插件密钥引用必须是对象")):
            for value in ("abc", 123, True, [1, 2], [["name", "value"]]):
                with self.subTest(field=field, value=value):
                    response = await self.http.post(path, json={field: value})
                    self.assertEqual(response.status_code, 400, response.text)
                    self.assertEqual(response.json(), {"detail": message})

    async def test_simulate_preserves_empty_field_defaults(self):
        self.version.workflow = {"nodes": []}
        await self.session.commit()
        path = "/api/v1/admin/plugins/versions/permission-v1/simulate"
        baseline = await self.http.post(path, json={})
        self.assertEqual(baseline.status_code, 200, baseline.text)
        self.assertTrue(baseline.json()["dryRun"])
        for field in ("config", "secretRefs"):
            for value in (None, {}, False, 0, "", []):
                with self.subTest(field=field, value=value):
                    response = await self.http.post(path, json={field: value})
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(response.json(), baseline.json())

    async def test_simulate_preserves_config_and_secret_readiness(self):
        self.version.workflow = {"nodes": []}
        await self.session.commit()
        self.version.capability_report = {"secrets": ["fixture"]}
        self.session.add(am.SecretReference(
            id="fixture-ref", name="Fixture reference", org_id="company",
            provider="runner-env", locator="FIXTURE_UNUSED", enabled=True))
        await self.session.commit()
        path = "/api/v1/admin/plugins/versions/permission-v1/simulate"
        missing = await self.http.post(path, json={})
        self.assertEqual(missing.status_code, 200, missing.text)
        self.assertTrue(any("fixture" in item for item in missing.json()["blockers"]))
        response = await self.http.post(path, json={
            "config": {"fallbackMode": "strict"},
            "secretRefs": {"fixture": "fixture-ref"}})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["dryRun"])
        self.assertFalse(any("fixture" in item for item in response.json()["blockers"]))
        expected = await plugin_service.simulate(
            self.session, self.version, None, "company", "",
            {"fallbackMode": "strict"}, {"fixture": "fixture-ref"})
        self.assertEqual(response.json(), expected)
        invalid_route = await self.http.post(path, json={
            "config": {"fallbackMode": "unknown"},
            "secretRefs": {"fixture": "fixture-ref"}})
        self.assertEqual(invalid_route.status_code, 200, invalid_route.text)
        self.assertIn("执行降级策略不合法", invalid_route.json()["blockers"])

    async def save(self, **rules):
        return await plugin_access.save(self.session, self.plugin, rules, "admin")

    async def visible(self, user="employee"):
        allowed = await plugin_audience.allowed_version_ids(self.session, [self.version.id], user)
        return plugin_audience.visible(self.version, allowed)

    async def test_inherit_preserves_version_audience_and_only_author_or_manager_edits(self):
        self.assertTrue(await self.visible())
        self.version.visibility = "users"
        await self.session.commit()
        self.assertFalse(await self.visible())
        for user, expected in (("employee", False), ("author", True), ("admin", True), ("outside", False)):
            decision = (await plugin_access.decisions(self.session, [self.plugin], user))[self.plugin.id]
            self.assertEqual(decision["canEdit"], expected)

    async def test_use_and_edit_are_independent_and_apply_to_all_versions(self):
        await self.save(use={"mode": "none"}, edit={"mode": "users", "userIds": ["employee"]})
        self.assertFalse(await self.visible())
        result = (await plugin_access.decisions(self.session, [self.plugin], "employee"))[self.plugin.id]
        self.assertTrue(result["canEdit"])
        rows = await plugin_catalog.client_catalog(self.session, "subteam", "employee", "employee",
                                                    visible_org_ids={"company", "team", "subteam"})
        item = next(x for x in rows["items"] if x["pluginId"] == self.plugin.id)
        self.assertEqual(item["permissions"], {"canUse": False, "canEdit": True})
        self.assertFalse(item["conversationUse"]["available"])
        self.assertFalse(item["taskReady"])
        await self.save(use={"mode": "organization"}, edit={"mode": "none"})
        self.assertTrue(await self.visible())
        self.version.visibility = "users"
        self.assertTrue(await self.visible())

    async def test_organization_policy_reaches_catalog_installation_and_employee_api(self):
        """The live plugin policy must override a restricted version everywhere."""
        self.version.visibility = "users"
        await self.session.commit()
        await self.save(use={"mode": "organization"}, edit={"mode": "organization"})

        catalog = await plugin_catalog.client_catalog(
            self.session, "subteam", "employee", "employee",
            visible_org_ids={"company", "team", "subteam"})
        item = next(row for row in catalog["items"]
                    if row["pluginId"] == self.plugin.id)
        self.assertEqual(item["permissions"], {"canUse": True, "canEdit": True})
        self.assertTrue(item["conversationUse"]["available"])
        self.assertEqual((await self.http.get(
            "/api/v1/plugins/permission-plugin/permissions")).json(), {
                "pluginId": self.plugin.id, "canUse": True, "canEdit": True})
        resolved = await plugin_installed.resolve(
            self.session, "subteam", "employee", [self.plugin.id])
        self.assertEqual(resolved[0][1].id, self.version.id)

        await self.save(use={"mode": "none"})
        denied = await plugin_catalog.client_catalog(
            self.session, "subteam", "employee", "employee",
            visible_org_ids={"company", "team", "subteam"})
        item = next(row for row in denied["items"]
                    if row["pluginId"] == self.plugin.id)
        self.assertFalse(item["permissions"]["canUse"])
        with self.assertRaises(ValueError):
            await plugin_installed.resolve(
                self.session, "subteam", "employee", [self.plugin.id])

    async def test_organization_policy_reaches_same_company_sibling_department(self):
        """Company-wide access must not stop at the plugin owner's department."""
        peer_org = models.OrgUnit(id="peer-team", name="市场团队", parent_id="company")
        peer = models.User(id="peer", username="fixture-peer", display_name="同公司员工",
                           org_id="peer-team")
        peer_client = models.Client(id="device-peer", user_ref="peer", auth_state="active")
        peer_installation = am.PluginInstallation(
            plugin_id=self.plugin.id, version_id=self.version.id,
            user_id="peer", enabled=True)
        self.session.add_all([peer_org, peer, peer_client, peer_installation])
        self.version.visibility = "users"
        await self.session.commit()
        await self.save(use={"mode": "organization"}, edit={"mode": "organization"})

        decision = (await plugin_access.decisions(
            self.session, [self.plugin], "peer"))[self.plugin.id]
        self.assertEqual(decision, {"useOverride": True, "canEdit": True})
        scope = await rbac.company_org_ids(self.session, peer)
        catalog = await plugin_catalog.client_catalog(
            self.session, "peer-team", "peer", "peer", visible_org_ids=scope)
        item = next(row for row in catalog["items"]
                    if row["pluginId"] == self.plugin.id)
        self.assertEqual(item["permissions"], {"canUse": True, "canEdit": True})
        self.assertEqual((await self.http.get(
            "/api/v1/plugins/permission-plugin/permissions",
            headers={"x-test-user": "peer"})).json(), {
                "pluginId": self.plugin.id, "canUse": True, "canEdit": True})
        resolved = await plugin_installed.resolve(
            self.session, "peer-team", "peer", [self.plugin.id],
            provision_defaults=False)
        self.assertEqual(resolved[0][1].id, self.version.id)

    async def test_granted_team_includes_descendants_but_never_foreign_orgs(self):
        await self.save(use={"mode": "org_units", "orgUnitIds": ["team"]},
                        edit={"mode": "org_units", "orgUnitIds": ["team"]})
        self.assertTrue(await self.visible())
        self.assertFalse(await self.visible("author"))
        self.assertFalse(await self.visible("outside"))
        with self.assertRaises(ValueError):
            await self.save(use={"mode": "users", "userIds": ["outside"]})
        with self.assertRaises(ValueError):
            await self.save(edit={"mode": "org_units", "orgUnitIds": ["other"]})
        with self.assertRaises(ValueError):
            await self.save(edit={"mode": "users", "userIds": ["disabled"]})

    async def test_revocation_blocks_existing_installation_and_old_signed_version_grant(self):
        client = await self.session.get(models.Client, "device-employee")
        await plugin_installed.resolve(self.session, "subteam", "employee", [self.plugin.id])
        await plugin_mcp_gateway._installed_names(self.session, client, {"pvids": [self.version.id]})
        await self.save(use={"mode": "none"})
        with self.assertRaises(ValueError):
            await plugin_installed.resolve(self.session, "subteam", "employee", [self.plugin.id])
        with self.assertRaises(ValueError):
            await plugin_mcp_gateway._installed_names(self.session, client, {"pvids": [self.version.id]})
        with self.assertRaises(ValueError):
            await plugin_mcp_gateway._remote_grants(self.session, client, {"bids": ["permission-binding"]})

    async def test_packaged_page_reads_installed_bytes_and_rechecks_access(self):
        ui = {"contributions": [{"id": "main", "title": "静态页面", "slot": "workspace.navigation",
            "source": {"type": "package", "entry": "ui/index.html", "openMode": "workspace"}}]}
        resources = [{"path": path, "kind": kind, "encoding": "base64",
                      "content": base64.b64encode(content).decode()}
                     for path, kind, content in [("ui/index.html", "ui", b"<!doctype html><title>Static</title>"),
                                                  ("assets/logo.svg", "asset", b"<svg/>"),
                                                  ("references/private.txt", "reference", b"Not a page resource")]]
        content = plugin_drafts.build(draft(template="app", ui=ui, resources=resources))
        parsed = plugin_packages.parse(content)
        Path(self.version.package_path).write_bytes(content)
        self.version.checksum = parsed["checksum"]
        self.version.manifest = parsed["manifest"]
        self.version.capability_report = parsed["capabilities"]
        await self.session.commit()
        path = "/api/v1/plugins/permission-plugin/ui-package"
        response = await self.http.get(path)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["ui"], parsed["manifest"]["ui"])
        self.assertEqual({row["path"] for row in response.json()["resources"]},
                         {"ui/index.html", "assets/logo.svg"})
        etag = response.headers["etag"]
        conditional = await self.http.get(path, headers={"If-None-Match": etag})
        self.assertEqual(conditional.status_code, 304)
        self.assertEqual(conditional.content, b"")
        self.assertEqual((await self.http.get(path, headers={"If-None-Match": "W/" + etag})).status_code, 304)
        self.assertEqual((await self.http.get(path, headers={"x-test-user": "outside", "If-None-Match": etag})).status_code, 409)
        self.assertEqual((await self.http.get(path, headers={"x-test-user": "outside"})).status_code, 409)
        installation = (await self.session.execute(select(am.PluginInstallation).where(
            am.PluginInstallation.user_id == "employee", am.PluginInstallation.plugin_id == self.plugin.id))).scalar_one()
        installation.enabled = False
        await self.session.commit()
        self.assertEqual((await self.http.get(path)).status_code, 409)
        self.assertEqual((await self.http.get(path, headers={"If-None-Match": etag})).status_code, 409)
        installation.enabled = True
        await self.session.commit()
        await self.save(use={"mode": "none"})
        self.assertEqual((await self.http.get(path)).status_code, 409)
        self.assertEqual((await self.http.get(path, headers={"If-None-Match": etag})).status_code, 409)
        await self.save(use={"mode": "organization"})
        changed = [{**row, "content": base64.b64encode(b"<title>Changed page</title>").decode()}
                   if row["path"] == "ui/index.html" else row for row in resources]
        Path(self.version.package_path).write_bytes(plugin_drafts.build(draft(template="app", ui=ui, resources=changed)))
        self.assertEqual((await self.http.get(path)).status_code, 409, "modified immutable packages are rejected")
        self.assertEqual((await self.http.get(path, headers={"If-None-Match": etag})).status_code, 409)

    async def test_revocation_blocks_task_start_even_with_known_binding_id(self):
        task = SimpleNamespace(id="", repo_id=None, project_id=None, owner_client_id="device-employee")
        await plugin_service.resolve_binding(self.session, task, binding_id="permission-binding")
        await self.save(use={"mode": "none"})
        with self.assertRaises(ValueError):
            await plugin_service.resolve_binding(self.session, task, binding_id="permission-binding")

    def prepare_media_version(self, version):
        root = Path(self.temporary.name) / version.id
        media = root / 'shared-media'
        media.mkdir(parents=True)
        (media / 'demo.mp4').write_bytes(b'immutable original')
        ui = {'contributions': [{'id': 'main', 'title': 'Video', 'slot': 'workspace.navigation',
              'source': {'type': 'package', 'entry': 'ui/index.html'}}]}
        source = root / 'draft.json'
        source.write_text(json.dumps(draft(template='app', ui=ui, version=version.version, resources=[
            {'path': 'ui/index.html', 'kind': 'ui', 'encoding': 'utf8', 'content': '<video/>'}])), encoding='utf8')
        package = pack_app_draft(source, root / 'app.zip')
        parsed = plugin_packages.parse_file(package)
        version.package_path = str(package)
        version.checksum = parsed['checksum']
        version.manifest = parsed['manifest']
        version.capability_report = parsed['capabilities']
        version.workflow = parsed['workflow']

    async def test_media_grants_reuse_only_current_verified_package_resources(self):
        self.prepare_media_version(self.version)
        upgraded = am.PluginVersion(id='permission-v2', plugin_id=self.plugin.id, version='2.0.0',
                                    enabled=True, trust_state='approved', created_by='author')
        self.prepare_media_version(upgraded)
        self.session.add(upgraded)
        await self.session.commit()
        path = '/api/v1/plugins/conversation-grant'
        body = {'pluginIds': [self.plugin.id], 'resourceProtocol': 1}
        with patch.object(plugin_packages, 'parse_file', wraps=plugin_packages.parse_file) as parse:
            first = await self.http.post(path, json=body)
            self.assertEqual(first.status_code, 200, first.text)
            untouched = first.json()['items'][0]['resourceBundle']
            mutable = plugin_package_resources.for_version(self.version)
            mutable['resources'][0]['content'] = 'modified'
            mutable['skills'].clear()
            second = await self.http.post(path, json=body)
            self.assertEqual(second.json()['items'][0]['resourceBundle'], untouched)
            self.assertEqual(parse.call_count, 1)
            await self.save(use={'mode': 'none'})
            denied = await self.http.post(path, json=body)
            self.assertEqual(denied.status_code, 409)
            self.assertEqual(parse.call_count, 1)
            await self.save(use={'mode': 'organization'})
            installation = await self.session.scalar(select(am.PluginInstallation).where(
                am.PluginInstallation.user_id == 'employee', am.PluginInstallation.plugin_id == self.plugin.id))
            installation.version_id = upgraded.id
            await self.session.commit()
            selected = await self.http.post(path, json=body)
            self.assertEqual(selected.status_code, 200, selected.text)
            self.assertEqual(selected.json()['items'][0]['versionId'], upgraded.id)
            self.assertEqual(parse.call_count, 2)
            Path(upgraded.package_path).write_bytes(Path(self.version.package_path).read_bytes())
            changed = await self.http.post(path, json=body)
            self.assertEqual(changed.status_code, 409)
            self.assertIn('校验失败', changed.json()['detail'])
            self.assertEqual(parse.call_count, 3)

    async def test_edit_media_uses_current_edit_version_and_grant_without_installation(self):
        self.prepare_media_version(self.version)
        await self.session.commit()
        base = '/api/v1/plugins/permission-plugin'
        media = base + '/versions/permission-v1/edit-media/demo.mp4'
        self.assertEqual((await self.http.get(media)).status_code, 403)
        await self.save(use={'mode': 'none'}, edit={'mode': 'users', 'userIds': ['employee', 'author']})
        metadata = (await self.http.get(base + '/draft')).json()
        self.assertEqual(metadata['draft']['sharedMedia'], self.version.manifest['sharedMedia'])
        self.assertEqual(metadata['versionId'], self.version.id)
        response = await self.http.get(media, headers={'Range': 'bytes=-8'})
        self.assertEqual((response.status_code, response.content), (206, b'original'))
        self.assertEqual((await self.http.get(media, headers={'x-test-user': 'outside'})).status_code, 404)
        self.assertEqual((await self.http.get(media.replace('permission-v1', 'older-version'))).status_code, 404)
        self.assertEqual((await self.http.get(media.replace('/edit-media/', '/shared-media/'))).status_code, 403)
        self.version.enabled = False
        self.version.trust_state = 'quarantined'
        await self.session.commit()
        self.assertEqual((await self.http.get(media)).status_code, 409)
        author = await self.http.get(media, headers={'x-test-user': 'author'})
        self.assertEqual((author.status_code, author.content), (200, b'immutable original'))
        self.version.enabled = True
        self.version.trust_state = 'approved'
        await self.session.commit()
        await self.save(edit={'mode': 'none'})
        self.assertEqual((await self.http.head(media)).status_code, 403)

    async def test_permission_api_and_draft_are_immediate_without_relogin(self):
        path = "/api/v1/plugins/permission-plugin"
        self.assertEqual((await self.http.get(path + "/draft")).status_code, 403)
        result = await self.http.patch("/api/v1/admin/plugins/permission-plugin/access-policy", json={
            "use": {"mode": "none"}, "edit": {"mode": "users", "userIds": ["employee"]},
            "expectedUpdatedAt": 0})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual((await self.http.get(path + "/permissions")).json()["canEdit"], True)
        response = await self.http.get(path + "/draft")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["draft"]["sourcePluginId"], self.plugin.id)
        self.assertEqual((await self.http.put(path + "/installation", json={
            "enabled": True, "expectedVersionId": self.version.id})).status_code, 403)
        await self.save(edit={"mode": "none"})
        self.assertEqual((await self.http.get(path + "/draft")).status_code, 403)
        self.assertEqual((await self.http.get(path + "/permissions")).json()["canEdit"], False)

    async def publish_signed_snapshot(self, headers, body, previous=None, other_org=None, base=None):
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from app.services import plugin_signatures

        private = Ed25519PrivateKey.generate()
        raw = private.public_key().public_bytes_raw()
        fingerprint = hashlib.sha256(raw).hexdigest()
        key_id = "soduwork." + fingerprint[:24]
        publisher = {"keyId": key_id, "publicKey": base64.b64encode(raw).decode()}
        snapshot = {"draft": body}
        if base:
            snapshot["baseVersionId"] = base
        response = await self.http.post("/api/v1/plugins/drafts/signing-payload", headers=headers,
            json={**snapshot, "keyId": key_id, "signedAt": datetime.now(timezone.utc).isoformat()})
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()["payload"]
        signature = {k: payload[k] for k in ("schema", "algorithm", "keyId", "signedAt")}
        signature["signature"] = base64.b64encode(private.sign(plugin_signatures.canonical_bytes(payload))).decode()

        async def submit(candidate):
            return await self.http.post("/api/v1/plugins/personal-publish", headers=headers,
                json={**snapshot, "signature": signature, "publisher": candidate})

        if previous:
            for mismatch, detail in (({"fingerprint": previous["fingerprint"]}, "发布者公钥指纹不一致"),
                                     ({"publicKey": previous["publicKey"]}, "无法验证")):
                rejected = await submit({**publisher, **mismatch})
                self.assertEqual(rejected.status_code, 400, rejected.text)
                self.assertIn(detail, rejected.json()["detail"])
        if other_org:
            # Trust in the author's current department must not apply to the original package.
            await plugin_signatures.create_key(self.session, {**publisher, "publisherName": "Author"},
                                               await self.session.get(models.User, "admin"), other_org)
        # The original client sends a full fingerprint. The replacement sends only the signer.
        response = await submit(publisher if previous else {**publisher, "fingerprint": fingerprint})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["created"])
        self.assertEqual(response.json()["preview"]["signature"]["state"], "unknown-key")
        plugin = response.json()["plugin"]
        version = plugin["latestVersion"]
        self.assertEqual(version["provenance"]["signatureFingerprint"], fingerprint)
        self.assertEqual(version["provenance"]["signatureState"], "unknown-key")
        return plugin, {**publisher, "fingerprint": fingerprint}

    async def check_publisher_on_replacement_device(self, body, move_to=None):
        from app.services import device_auth, plugin_signatures

        def headers(client):
            return {"Authorization": "Device " + device_auth.issue_session(client)[0]}

        # Exercise the real account binding with distinct devices and signing keys.
        del self.app.dependency_overrides[current_client]
        original = await self.session.get(models.Client, "device-author")
        profile_path = "/api/v1/plugins/publisher-identity"
        initial = (await self.http.get(profile_path, headers=headers(original))).json()
        self.assertEqual(initial["publisherId"], "author")
        self.assertEqual(initial["keys"], [])
        self.assertFalse(initial["capabilities"]["cloudSigning"])
        published, previous = await self.publish_signed_snapshot(headers(original), body)
        plugin_id, version_id = published["id"], published["latestVersion"]["id"]
        original_version = await self.session.get(am.PluginVersion, version_id)
        repeated = await self.http.post("/api/v1/plugins/submissions", headers=headers(original),
            files={"file": ("again.zip", Path(original_version.package_path).read_bytes())})
        self.assertEqual(repeated.status_code, 200, repeated.text)
        self.assertFalse(repeated.json()["created"])
        self.assertEqual(repeated.json()["plugin"]["latestVersion"]["provenance"]["channel"], "personal-publish")
        review = f"/api/v1/admin/plugins/versions/{version_id}"
        for action, data in (("publisher-candidate/trust", {"ownerUserId": "admin", "signerKind": "cloud"}),
                             ("trust", {"trusted": True})):
            response = await self.http.post(f"{review}/{action}", json=data)
            self.assertEqual(response.status_code, 200, response.text)
            if action == "publisher-candidate/trust":
                key = response.json()["publisher"]
                self.assertEqual((key["publisherId"], key["createdBy"], key["signerKind"]),
                                 ("author", "admin", "device"))

        device_auth.revoke(original)
        replacement = models.Client(id="device-replacement")
        user = await self.session.get(models.User, "author")
        if move_to:
            user.org_id = move_to
        device_auth.activate(replacement, user)
        self.session.add(replacement)
        await self.session.commit()
        author = headers(replacement)
        other = headers(await self.session.get(models.Client, "device-employee"))
        catalog = "/api/v1/plugins/catalog"
        source = f"/api/v1/plugins/{plugin_id}/draft"
        profile_path += f"?sourcePluginId={plugin_id}"
        profile = (await self.http.get(profile_path, headers=author)).json()
        self.assertEqual(profile["publisherId"], initial["publisherId"])
        self.assertEqual(profile["orgId"], "company")
        self.assertEqual(profile["baseVersionId"], version_id)
        self.assertEqual(profile["keys"], [{
            "keyId": previous["keyId"], "fingerprint": previous["fingerprint"],
            "status": "active", "signerKind": "device",
        }])
        self.assertEqual((await self.http.get(profile_path, headers=other)).status_code, 403)
        listing = (await self.http.get(catalog, headers=author)).json()
        if move_to:
            self.assertFalse(listing["submissions"])
        else:
            submission, = [row for row in listing["submissions"] if row["pluginId"] == plugin_id]
            self.assertEqual(submission["versionId"], version_id)
            self.assertTrue(submission["catalogReady"])
            self.assertTrue(submission["permissions"]["canEdit"])
            self.assertEqual(submission["reviewDecision"], "approve")
        self.assertFalse((await self.http.get(catalog, headers=other)).json()["submissions"])
        self.assertEqual((await self.http.get(source, headers=other)).status_code, 403)

        response = await self.http.get(source, headers=author)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["versionId"], version_id)
        restored = response.json()["draft"]
        self.assertEqual(restored["sourcePluginId"], plugin_id)
        self.assertEqual(restored["key"], body["key"])
        self.assertEqual(restored["template"], body["template"])
        if body["template"] == "app":
            self.assertEqual(restored["jiyong"]["collections"], body["jiyong"]["collections"])
            self.assertEqual(restored["resources"][0]["content"], body["resources"][0]["content"])
        self.assertIsNone(await self.session.scalar(select(am.PluginInstallation.id).where(
            am.PluginInstallation.user_id == "author", am.PluginInstallation.plugin_id == plugin_id)))

        update = {**restored, "version": "1.0.1", "instructions": "Summarize verified changes."}
        result, signer = await self.publish_signed_snapshot(author, update, previous, move_to, version_id)
        self.assertEqual(result["id"], plugin_id)
        self.assertEqual(result["orgId"], "company")
        pending = result["latestVersion"]
        self.assertEqual((pending["version"], pending["trustState"], pending["enabled"]),
                         ("1.0.1", "quarantined", False))
        self.assertEqual((await self.session.get(am.PluginVersion, pending["id"])).created_by, "author")
        listing = (await self.http.get(catalog, headers=author)).json()
        # Receipts follow the department that submitted each version, even after a device change.
        expected_receipts = {pending["id"]} if move_to else {version_id, pending["id"]}
        self.assertEqual({row["versionId"] for row in listing["submissions"] if row["pluginId"] == plugin_id},
                         expected_receipts)
        current, = [row for row in listing["items"] if row["pluginId"] == plugin_id]
        self.assertEqual(current["versionId"], version_id)
        self.assertEqual((await self.http.get(source, headers=author)).json()["draft"], restored)

        review = f"/api/v1/admin/plugins/versions/{pending['id']}"
        blocked = await self.http.post(f"{review}/trust", json={"trusted": True})
        self.assertEqual(blocked.status_code, 409, blocked.text)
        self.assertIn("尚未登记", blocked.json()["detail"])
        for action, data in (("publisher-candidate/trust", {}), ("trust", {"trusted": True})):
            response = await self.http.post(f"{review}/{action}", json=data)
            self.assertEqual(response.status_code, 200, response.text)
        listing = (await self.http.get(catalog, headers=author)).json()
        receipts = {row["versionId"]: row for row in listing["submissions"] if row["pluginId"] == plugin_id}
        self.assertEqual(set(receipts), expected_receipts)
        self.assertEqual(receipts[pending["id"]]["trustState"], "approved")
        self.assertNotIn("_submittedOrgId", receipts[pending["id"]]["provenance"])
        active, = [row for row in listing["items"] if row["pluginId"] == plugin_id]
        self.assertEqual(active["versionId"], pending["id"])
        self.assertEqual(active["provenance"]["signatureFingerprint"], signer["fingerprint"])
        self.assertEqual(response.json()["provenance"]["publisherId"], initial["publisherId"])
        profile = (await self.http.get(profile_path, headers=author)).json()
        self.assertEqual(profile["baseVersionId"], pending["id"])
        self.assertEqual({r["keyId"] for r in profile["keys"]}, {previous["keyId"], signer["keyId"]})
        for endpoint in ("drafts/signing-payload", "personal-publish"):
            conflict = await self.http.post(f"/api/v1/plugins/{endpoint}", headers=author,
                json={"draft": {**update, "version": "1.0.2"}, "baseVersionId": version_id})
            self.assertEqual(conflict.status_code, 409, conflict.text)
        first_key = await self.session.scalar(select(am.PluginPublisherKey).where(
            am.PluginPublisherKey.key_id == previous["keyId"]))
        await plugin_signatures.revoke_key(self.session, first_key)
        profile = (await self.http.get(profile_path, headers=author)).json()
        self.assertEqual({r["keyId"]: r["status"] for r in profile["keys"]},
                         {previous["keyId"]: "revoked", signer["keyId"]: "active"})

        plugin = await self.session.get(am.Plugin, plugin_id)
        await plugin_access.save(self.session, plugin, {"edit": {"mode": "none"}}, "admin")
        self.assertEqual((await self.http.get(source, headers=author)).status_code, 403)
        self.assertEqual((await self.http.get(profile_path, headers=author)).status_code, 403)
        for actor in (author, other):
            denied = await self.http.post("/api/v1/plugins/personal-publish", headers=actor,
                                          json={"draft": {**update, "version": "1.0.2"}})
            self.assertEqual(denied.status_code, 403, denied.text)
        user.org_id = "other"
        await self.session.commit()
        listing = (await self.http.get(catalog, headers=author)).json()
        self.assertFalse([row for row in listing["submissions"] if row["pluginId"] == plugin_id])

    async def test_plugin_publisher_can_update_from_replacement_device(self):
        await self.check_publisher_on_replacement_device(draft(key="portable-method"), move_to="subteam")

    async def test_publication_rejects_unapproved_cloud_signing_and_invalid_base(self):
        for endpoint in ("drafts/signing-payload", "personal-publish"):
            for extra in ({"signerKind": "cloud"}, {"publisher": {"signerKind": "cloud"}},
                          {"baseVersionId": "missing-source"}):
                response = await self.http.post(f"/api/v1/plugins/{endpoint}",
                    json={"draft": draft(key="new-application"), **extra})
                self.assertEqual(response.status_code, 400, response.text)
                self.assertIn("基准版本" if "baseVersionId" in extra else "云端签名", response.json()["detail"])

    async def test_desktop_admin_author_sees_company_catalog_but_not_previous_department_reviews(self):
        author = await self.session.get(models.User, "author")
        author.is_super = True
        for org_id, visible in (("subteam", True), ("other", False)):
            author.org_id = org_id
            await self.session.commit()
            response = await self.http.get("/api/v1/plugins/catalog", headers={"X-Test-User": "author"})
            self.assertEqual(response.status_code, 200, response.text)
            ids = {row["pluginId"] for row in response.json()["items"]}
            self.assertEqual(self.plugin.id in ids, visible)
            self.assertFalse(response.json()["submissions"])

    async def test_jiyong_publisher_can_update_from_replacement_device(self):
        await self.check_publisher_on_replacement_device(draft(
            template="app", key="portable-notes", jiyong={"version": 1,
                "collections": [{"key": "notes", "indexes": ["status"]}]},
            ui={"contributions": [{"id": "main", "title": "Notes", "slot": "workspace.navigation",
                "source": {"type": "package", "entry": "ui/index.html", "openMode": "workspace"}}]},
            resources=[{"path": "ui/index.html", "kind": "ui", "encoding": "base64",
                        "content": base64.b64encode(b"<!doctype html><title>Notes</title>").decode()}]))

    async def test_http_grants_reach_catalog_without_granting_admin_authority(self):
        response = await self.http.patch("/api/v1/admin/plugins/permission-plugin/access-policy", json={
            "use": {"mode": "organization"}, "edit": {"mode": "users", "userIds": ["employee"]},
            "expectedUpdatedAt": 0})
        self.assertEqual(response.status_code, 200, response.text)
        catalog = await self.http.get("/api/v1/plugins/catalog")
        self.assertEqual(catalog.status_code, 200, catalog.text)
        item = next(row for row in catalog.json()["items"] if row["pluginId"] == self.plugin.id)
        self.assertEqual(item["permissions"], {"canUse": True, "canEdit": True})
        self.assertEqual((await self.http.get("/api/v1/plugins/permission-plugin/draft")).status_code, 200)

        async def employee_admin_identity():
            async with self.factory() as session:
                user = await session.get(models.User, "employee")
                user._perms = set()
                return user

        self.app.dependency_overrides[current_user] = employee_admin_identity
        response = await self.http.patch("/api/v1/admin/plugins/permission-plugin/access-policy",
                                         json={"use": {"mode": "none"}})
        self.assertEqual(response.status_code, 403, response.text)
        self.assertTrue((await self.http.get("/api/v1/plugins/permission-plugin/permissions")).json()["canUse"])

    async def test_admin_management_scope_and_member_use_remain_independent(self):
        await self.save(use={"mode": "none"}, edit={"mode": "none"})
        response = await self.http.get("/api/v1/plugins/permission-plugin/permissions",
                                       headers={"X-Test-User": "admin"})
        self.assertEqual(response.json(), {"pluginId": self.plugin.id, "canUse": False, "canEdit": True})
        admin = await self.session.get(models.User, "admin")
        admin.org_id = "team"
        await self.session.commit()
        before = await plugin_access.get(self.session, self.plugin.id)
        response = await self.http.patch("/api/v1/admin/plugins/permission-plugin/access-policy", json={
            "use": {"mode": "organization"}, "expectedUpdatedAt": before["updatedAt"]})
        self.assertEqual(response.status_code, 403, response.text)
        self.assertEqual(await plugin_access.get(self.session, self.plugin.id), before)

    async def test_stale_policy_save_conflicts_and_candidate_list_is_scoped(self):
        result = await self.save(use={"mode": "none"}, expectedUpdatedAt=0)
        with self.assertRaises(plugin_access.PolicyConflict):
            await self.save(use={"mode": "organization"}, expectedUpdatedAt=0)
        self.assertEqual((await plugin_access.get(self.session, self.plugin.id))["updatedAt"], result["updatedAt"])
        response = (await self.http.get("/api/v1/admin/plugins/permission-plugin/access-candidates")).json()
        self.assertEqual({u["id"] for u in response["items"]}, {"admin", "author", "employee"})
        self.assertEqual({o["id"] for o in response["orgUnits"]}, {"company", "team", "subteam"})

    async def test_foreign_client_cannot_inspect_permission_or_source_draft(self):
        for route in ("permissions", "draft"):
            response = await self.http.get("/api/v1/plugins/permission-plugin/" + route,
                                           headers={"X-Test-User": "outside"})
            self.assertEqual(response.status_code, 404)

    async def test_saved_draft_cannot_submit_or_sign_after_edit_revoke(self):
        body = draft(sourcePluginId=self.plugin.id, version="1.0.1")
        await self.save(edit={"mode": "users", "userIds": ["employee"]})
        self.assertEqual((await self.http.post("/api/v1/plugins/drafts/preflight", json=body)).status_code, 200)
        await self.save(edit={"mode": "none"})
        for route, payload in (("drafts/preflight", body), ("drafts", body),
                               ("personal-publish", {"draft": body}),
                               ("drafts/signing-payload", {"draft": body})):
            response = await self.http.post("/api/v1/plugins/" + route, json=payload)
            self.assertEqual(response.status_code, 403, response.text)
        # Removing the optional source ID cannot bypass same-key authorization.
        employee = await self.session.get(models.User, "employee")
        employee.org_id = "company"
        await self.session.commit()
        body.pop("sourcePluginId")
        self.assertEqual((await self.http.post("/api/v1/plugins/drafts", json=body)).status_code, 403)
        archive = plugin_drafts.build(body)
        response = await self.http.post("/api/v1/plugins/submissions", files={"file": ("plugin.zip", archive)})
        self.assertEqual(response.status_code, 403, response.text)

    async def test_policy_notification_only_reaches_related_online_devices(self):
        from app.realtime import hub
        with patch.object(hub, "online_devices", return_value={"device-employee", "device-outside"}), \
                patch.object(hub, "publish", AsyncMock()) as publish:
            await plugin_access.notify(self.session, self.plugin, 123)
        publish.assert_awaited_once_with("device-employee", {
            "type": "plugins.policy", "pluginId": self.plugin.id, "updatedAt": 123})

    async def test_corrupt_configured_policy_fails_closed_and_admin_can_repair(self):
        self.session.add(models.AppSetting(key=plugin_access.PREFIX + self.plugin.id, value="not json"))
        await self.session.commit()
        self.assertFalse(await self.visible())
        await self.save(use={"mode": "organization"})
        self.assertTrue(await self.visible())

    async def test_revoke_blocks_queued_dispatch_and_retry_before_side_effects(self):
        from app.services import workflow_engine, workflow_runs
        task = models.Task(id="fixture-task", owner_client_id="device-employee", title="权限测试")
        run = am.WorkflowRun(id="fixture-run", task_id=task.id, plugin_id=self.plugin.id,
                             plugin_version_id=self.version.id, binding_id="permission-binding", state="failed")
        self.session.add_all([task, run])
        await self.session.commit()
        await self.save(use={"mode": "none"})
        with self.assertRaisesRegex(ValueError, "权限已被管理员收回"):
            await workflow_runs.retry_failed_quality(self.session, run)
        run.state = "running"
        with self.assertRaisesRegex(ValueError, "权限已被管理员收回"):
            await workflow_runs.redispatch_running_gate(self.session, run)
        self.version.workflow = {"nodes": [{"key": "work", "type": "ai"}]}
        node = am.NodeRun(id="fixture-node", run_id=run.id, node_key="work", node_type="ai", state="queued",
                         idempotency_key="permission-fixture-node")
        outbox = am.WorkflowOutbox(id="fixture-outbox", run_id=run.id, node_run_id=node.id, topic="node.execute")
        self.session.add_all([node, outbox])
        await self.session.commit()
        with self.assertRaisesRegex(ValueError, "权限已被管理员收回"):
            await workflow_engine._execute_node(self.session, outbox)
        self.assertEqual(node.state, "queued")

    async def test_authorized_child_member_submits_new_version_to_original_plugin(self):
        await self.save(edit={"mode": "users", "userIds": ["employee"]})
        response = await self.http.post("/api/v1/plugins/drafts", json=draft(
            sourcePluginId=self.plugin.id, version="1.0.1", instructions="改进后的工作方法。"))
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["plugin"]["id"], self.plugin.id)
        self.assertEqual(response.json()["plugin"]["orgId"], "company")
        version = response.json()["plugin"]["latestVersion"]
        self.assertEqual(version["version"], "1.0.1")
        self.assertEqual(version["trustState"], "quarantined")
        self.assertFalse(version["enabled"])
        denied = await self.http.post("/api/v1/plugins/drafts", json=draft(
            sourcePluginId=self.plugin.id, key="switched-identity", version="1.0.2"))
        self.assertEqual(denied.status_code, 400)

    async def test_same_timestamp_versions_use_semver_in_detail_and_catalog(self):
        stamp = datetime(2026, 10, 20, tzinfo=timezone.utc)
        self.version.created_at = stamp
        self.session.add_all([
            am.PluginVersion(id=vid, plugin_id=self.plugin.id, version=version,
                             checksum=vid, created_at=stamp, trust_state="quarantined",
                             enabled=False, manifest=self.version.manifest,
                             workflow=self.version.workflow)
            for vid, version in (("zz-older-semver", "1.0.9"),
                                 ("00-newer-semver", "1.0.10"))
        ])
        await self.session.commit()
        detail = await plugin_service.plugin_api(self.session, self.plugin, True)
        catalog = await plugin_service.list_plugins(self.session, {"company"})
        self.assertEqual(detail["latestVersion"]["version"], "1.0.10")
        self.assertEqual(catalog[0]["latestVersion"]["version"], "1.0.10")
        self.assertEqual([row["version"] for row in detail["versions"]],
                         ["1.0.10", "1.0.9", "1.0.0"])
        self.assertEqual(detail["latestVersion"]["compatibility"]["fromVersion"], "1.0.9")
        self.assertEqual(detail["latestVersion"]["trustState"], "quarantined")
        self.assertFalse(detail["latestVersion"]["enabled"])

    async def test_catalog_install_and_review_counts_follow_scope_and_version(self):
        def review(org_id, verdict, version_id):
            return am.PluginEvaluationRun(plugin_id=self.plugin.id, version_id=version_id, case_key="sample",
                                          state="completed", verdict=verdict, org_id=org_id)
        self.session.add_all([
            am.PluginInstallation(plugin_id=self.plugin.id, version_id=self.version.id, user_id="outside"),
            am.PluginInstallation(plugin_id=self.plugin.id, version_id=self.version.id, user_id="author", enabled=False),
            review("company", "passed", self.version.id), review("company", "failed", self.version.id),
            review("company", "pending", self.version.id), review("other", "failed", self.version.id),
            review("company", "passed", "old-version"),
        ])
        await self.session.commit()
        for scope, installs, total in (({"company", "subteam"}, 1, 2), (None, 2, 3)):
            with self.subTest(scope=scope):
                row, = await plugin_service.management_catalog(self.session, scope)
                self.assertEqual(row["activeInstallCount"], installs)
                self.assertEqual(row["latestVersion"]["reviewedEvaluations"], {"passed": 1, "total": total})

    async def test_submission_time_still_precedes_semver_for_management_history(self):
        stamp = datetime(2026, 10, 20, tzinfo=timezone.utc)
        self.version.created_at = stamp + timedelta(seconds=1)
        self.session.add(am.PluginVersion(
            id="older-high-semver", plugin_id=self.plugin.id, version="2.0.0",
            checksum="older-high-semver", created_at=stamp,
            manifest=self.version.manifest, workflow=self.version.workflow))
        await self.session.commit()
        detail = await plugin_service.plugin_api(self.session, self.plugin, True)
        catalog = await plugin_service.list_plugins(self.session, {"company"})
        self.assertEqual(detail["latestVersion"]["id"], self.version.id)
        self.assertEqual(catalog[0]["latestVersion"]["id"], self.version.id)

    async def test_governance_counts_pending_plugins_before_limiting_the_review_queue(self):
        stamp = datetime(2026, 10, 20, tzinfo=timezone.utc)
        for key, org, versions in (("older", "company", 1), ("newer", "company", 31),
                                   ("outside", "other", 1)):
            self.session.add(am.Plugin(id=key, key=key, name=key, org_id=org))
            for index in range(versions):
                self.session.add(am.PluginVersion(
                    plugin_id=key, version=f"1.0.{index}", checksum=f"{key}-{index}",
                    trust_state="quarantined", created_at=stamp + timedelta(minutes=index)))
        await self.session.commit()

        result = await self.governance()
        self.assertEqual(result["summary"]["total"], 3)  # Includes the approved fixture plugin.
        self.assertEqual(result["summary"]["pendingReview"], 2)
        self.assertEqual(result["counts"]["review"], 32)
        self.assertEqual(result["pluginCounts"]["older"]["review"], 1)
        self.assertNotIn("outside", result["pluginCounts"])
        queue = result["queues"]["review"]
        self.assertEqual(len(queue), 30)
        self.assertEqual({item["pluginId"] for item in queue}, {"newer"})

    async def test_governance_latest_items_and_action_queues_agree(self):
        stamp = datetime(2026, 10, 20, tzinfo=timezone.utc)
        expected_latest = {}
        for kind, trust, blocker in (("revoked", "revoked", ""),
                                     ("quality", "approved", ""),
                                     ("dependency", "approved", "Current dependency"),
                                     ("newer-time", "revoked", "")):
            plugin_id = "governance-" + kind
            self.session.add(am.Plugin(id=plugin_id, key=plugin_id, name=kind,
                                       org_id="company", enabled=True, created_by="author"))
            for current in (False, True):
                version_id = ("00-current-" if current else "zz-previous-") + kind
                version = ("1.0.10" if current else "1.0.9")
                created = stamp
                if kind == "newer-time":
                    version = "1.0.0" if current else "2.0.0"
                    created = stamp if current else stamp - timedelta(seconds=1)
                report = {"hasWorkflow": False}
                if kind == "dependency":
                    report["adapterBlockers"] = [blocker if current else "Obsolete dependency"]
                state = trust if current else "approved"
                self.session.add(am.PluginVersion(
                    id=version_id, plugin_id=plugin_id, version=version,
                    checksum=version_id, created_at=created, trust_state=state,
                    enabled=state == "approved", capability_report=report,
                    manifest={**self.version.manifest, "key": plugin_id, "version": version},
                    workflow={"nodes": []}))
                if current:
                    expected_latest[plugin_id] = version_id
                if kind == "quality":
                    self.session.add(am.PluginEvaluationRun(
                        id="evaluation-" + version_id, plugin_id=plugin_id,
                        version_id=version_id, org_id="company", case_key="acceptance",
                        state="failed", verdict="failed", created_at=stamp,
                        case_snapshot={"name": "Current quality" if current else "Obsolete quality"}))
        await self.session.commit()

        # Exercise the real scoped admin API and all overview queries against SQLite.
        response = await self.http.get("/api/v1/admin/plugins/governance")
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        items = {item["id"]: item for item in result["items"]}
        for plugin_id, version_id in expected_latest.items():
            self.assertEqual(items[plugin_id]["latestVersion"]["id"], version_id)
        self.assertEqual(result["summary"]["available"], 3)
        self.assertEqual(result["counts"], {"review": 0, "quality": 1,
                         "dependency": 1, "runtime": 0, "revoked": 2})
        self.assertEqual({row["versionId"] for row in result["queues"]["revoked"]},
                         {expected_latest["governance-revoked"], expected_latest["governance-newer-time"]})
        quality = result["queues"]["quality"]
        self.assertEqual([row["versionId"] for row in quality],
                         [expected_latest["governance-quality"]])
        self.assertEqual(quality[0]["detail"], "Current quality")
        dependencies = result["queues"]["dependency"]
        self.assertEqual([row["versionId"] for row in dependencies],
                         [expected_latest["governance-dependency"]])
        self.assertEqual(dependencies[0]["detail"], "Current dependency")
        self.assertEqual(result["summary"]["attention"], 4)

    async def seed_governance_reviews(self, plugin_count, version_count):
        self.version.trust_state = "quarantined"
        self.version.enabled = False
        for index in range(1, version_count):
            plugin_id = self.plugin.id if index >= plugin_count else f"pending-{index}"
            if index < plugin_count:
                self.session.add(am.Plugin(id=plugin_id, key=plugin_id, name=plugin_id,
                                           org_id="company", created_by="author"))
            self.session.add(am.PluginVersion(
                id=f"pending-version-{index}", plugin_id=plugin_id, version=f"2.0.{index}",
                checksum=f"pending-checksum-{index}", trust_state="quarantined", enabled=False,
                manifest=self.version.manifest, workflow={"nodes": []},
                capability_report={"hasWorkflow": False}))
        await self.session.commit()

    async def governance(self):
        response = await self.http.get("/api/v1/admin/plugins/governance")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def test_governance_counts_plugins_separately_from_review_versions(self):
        await self.seed_governance_reviews(26, 27)
        result = await self.governance()
        summary = result["summary"]
        self.assertEqual(summary["total"], 26)
        self.assertEqual(summary["pendingReview"], 26)
        self.assertEqual(summary["pendingReviewVersions"], 27)
        self.assertEqual(summary["attention"], 26)
        self.assertEqual(summary["attentionItems"], 27)
        self.assertEqual(result["counts"]["review"], 27)
        self.assertEqual(len({row["versionId"] for row in result["queues"]["review"]}), 27)
        self.assertEqual(result["pluginCounts"][self.plugin.id], {"review": 2, "attention": 2})

    async def test_review_queue_describes_each_version_and_its_own_changes(self):
        await self.seed_governance_reviews(1, 3)
        first = self.version
        second = await self.session.get(am.PluginVersion, "pending-version-1")
        third = await self.session.get(am.PluginVersion, "pending-version-2")
        for index, (version, description, node) in enumerate([
            (first, "Read invoice <draft> & amount", "Import invoices"),
            (second, "Export expense records", "Export expenses"),
            (third, "Notify accounting", "Notify team"),
        ]):
            version.created_at = datetime(2025, 1, index + 1, tzinfo=timezone.utc)
            version.manifest = {"description": description}
            version.workflow = {"nodes": [{"key": f"step-{index}", "name": node, "type": "tool"}]}
        second.provenance = {"signatureState": "unknown-key"}
        await self.session.commit()
        rows = {row["versionId"]: row for row in (await self.governance())["queues"]["review"]}
        self.assertIn("Read invoice <draft> & amount", rows[first.id]["detail"])
        self.assertIn("Export expense records", rows[second.id]["detail"])
        self.assertIn("删除节点「Import invoices」", rows[second.id]["detail"])
        self.assertIn("发布者未登记，需先核对签名身份", rows[second.id]["detail"])
        self.assertIn("删除节点「Export expenses」", rows[third.id]["detail"])
        self.assertNotIn("Notify accounting", rows[second.id]["detail"])

    async def test_review_queue_handles_legacy_and_long_version_descriptions(self):
        self.version.trust_state = "quarantined"
        self.version.provenance = {"signatureState": "unknown-key"}
        self.version.workflow = {"nodes": [{"key": "export", "name": "Export report"}]}
        for description, expected in [(None, "Export report"), ("  ", "Export report"),
                                      ({"unexpected": True}, "Export report"),
                                      ("Long summary " * 40, "Long summary")]:
            with self.subTest(description=type(description).__name__):
                self.version.manifest = {"description": description}
                await self.session.commit()
                row, = (await self.governance())["queues"]["review"]
                self.assertIn("发布者未登记，需先核对签名身份", row["detail"])
                self.assertIn(expected, row["detail"])
                self.assertLessEqual(len(row["detail"]), 240)

    async def test_review_queue_identifies_versions_without_descriptions_or_nodes(self):
        await self.seed_governance_reviews(1, 2)
        second = await self.session.get(am.PluginVersion, "pending-version-1")
        for index, version in enumerate((self.version, second)):
            version.created_at = datetime(2025, 1, index + 1, tzinfo=timezone.utc)
            version.manifest = {}
            version.workflow = {}
            version.capability_report = {}
        await self.session.commit()
        rows = {row["versionId"]: row["detail"] for row in (await self.governance())["queues"]["review"]}
        self.assertIn("首次提交 v1.0.0，未提供版本说明", rows[self.version.id])
        self.assertIn("v2.0.1 未提供版本说明；相对 v1.0.0 的兼容性检查未报告变更", rows[second.id])

    async def test_governance_plugin_counts_do_not_depend_on_queue_preview(self):
        await self.seed_governance_reviews(40, 40)
        result = await self.governance()
        self.assertEqual(result["summary"]["total"], 40)
        self.assertEqual(result["summary"]["pendingReview"], 40)
        self.assertEqual(result["summary"]["attention"], 40)
        self.assertEqual(result["counts"]["review"], 40)
        self.assertEqual(len(result["queues"]["review"]), 30)
        self.assertEqual(len(result["pluginCounts"]), 40)
        self.assertTrue(all(row == {"review": 1, "attention": 1}
                            for row in result["pluginCounts"].values()))

    async def test_governance_version_counts_do_not_depend_on_queue_preview(self):
        await self.seed_governance_reviews(1, 40)
        result = await self.governance()
        self.assertEqual(result["summary"]["total"], 1)
        self.assertEqual(result["summary"]["pendingReview"], 1)
        self.assertEqual(result["summary"]["pendingReviewVersions"], 40)
        self.assertEqual(result["summary"]["attention"], 1)
        self.assertEqual(result["summary"]["attentionItems"], 40)
        self.assertEqual(result["counts"]["review"], 40)
        self.assertEqual(len(result["queues"]["review"]), 30)
        self.assertEqual(result["pluginCounts"][self.plugin.id], {"review": 40, "attention": 40})
        detail = await self.http.get(f"/api/v1/admin/plugins/{self.plugin.id}")
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertEqual(len(detail.json()["versions"]), 40)

    async def test_governance_keeps_older_pending_versions_until_reviewed(self):
        await self.seed_governance_reviews(1, 2)
        current = await self.session.get(am.PluginVersion, "pending-version-1")
        current.created_at = datetime.now(timezone.utc) + timedelta(seconds=1)
        current.trust_state = "approved"
        current.enabled = True
        await self.session.commit()
        result = await self.governance()
        self.assertEqual(result["items"][0]["latestVersion"]["id"], current.id)
        self.assertEqual(result["summary"]["available"], 1)
        self.assertEqual(result["summary"]["pendingReview"], 1)
        self.assertEqual(result["summary"]["pendingReviewVersions"], 1)
        self.assertEqual([row["versionId"] for row in result["queues"]["review"]], [self.version.id])
        self.version.trust_state = "approved"
        await self.session.commit()
        result = await self.governance()
        self.assertEqual(result["summary"]["pendingReview"], 0)
        self.assertEqual(result["summary"]["pendingReviewVersions"], 0)
        self.assertEqual(result["pluginCounts"][self.plugin.id], {"review": 0, "attention": 0})

    async def test_governance_attention_deduplicates_plugins_across_action_types(self):
        self.version.capability_report = {"hasWorkflow": True, "adapterBlockers": ["Fixture blocker"]}
        self.version.workflow = {"nodes": [{"key": "work", "type": "ai"}]}
        binding = await self.session.get(am.PluginBinding, "permission-binding")
        binding.enabled = False
        self.session.add(am.PluginEvaluationRun(
            id="failed-evaluation", plugin_id=self.plugin.id, version_id=self.version.id,
            org_id="company", case_key="fixture", state="failed", verdict="failed"))
        await self.session.commit()
        result = await self.governance()
        self.assertEqual(result["counts"]["dependency"], 2)
        self.assertEqual(result["counts"]["quality"], 1)
        self.assertEqual(result["summary"]["attention"], 1)
        self.assertEqual(result["summary"]["attentionItems"], 3)
        self.assertEqual(result["pluginCounts"][self.plugin.id], {"review": 0, "attention": 3})

    async def test_governance_counts_respect_scope_and_empty_catalog(self):
        await self.seed_governance_reviews(2, 3)
        outside = await self.session.get(am.Plugin, "pending-1")
        outside.org_id = "other"
        await self.session.commit()
        result = await self.governance()
        self.assertEqual(result["summary"]["total"], 1)
        self.assertEqual(result["summary"]["pendingReview"], 1)
        self.assertEqual(result["summary"]["pendingReviewVersions"], 2)
        self.assertEqual(set(result["pluginCounts"]), {self.plugin.id})
        self.assertEqual({row["pluginId"] for row in result["queues"]["review"]}, {self.plugin.id})
        self.plugin.org_id = "other"
        await self.session.commit()
        result = await self.governance()
        self.assertEqual(result["summary"], {"total": 0, "available": 0, "pendingReview": 0,
                         "pendingReviewVersions": 0, "activeRuns": 0, "successRate": None,
                         "attention": 0, "attentionItems": 0})
        self.assertEqual(result["pluginCounts"], {})
        self.assertFalse(any(result["counts"].values()))
        self.assertFalse(any(result["queues"].values()))

    async def test_edit_grant_does_not_replace_older_usable_version_with_restricted_new_one(self):
        self.session.add(am.PluginVersion(
            id="restricted-v2", plugin_id=self.plugin.id, version="2.0.0", checksum="restricted-v2",
            trust_state="approved", enabled=True, visibility="users", manifest=self.version.manifest,
            workflow=self.version.workflow, capability_report=self.version.capability_report))
        await self.session.commit()
        await self.save(edit={"mode": "users", "userIds": ["employee"]})
        result = await plugin_catalog.client_catalog(
            self.session, "subteam", "employee", "employee", visible_org_ids={"company", "team", "subteam"})
        item = result["items"][0]
        self.assertEqual(item["versionId"], self.version.id)
        self.assertTrue(item["permissions"]["canUse"])
        self.assertTrue(item["permissions"]["canEdit"])
        self.assertTrue(item["conversationUse"]["available"])


async def serve(port):
    import uvicorn
    engine, _, temporary, app = await fixture()
    print(json.dumps({"url": f"http://127.0.0.1:{port}", "pluginId": "permission-plugin",
                      "adminToken": "isolated-fixture-only", "employee": "employee"}), flush=True)
    try:
        await uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port,
                                           log_level="warning")).serve()
    finally:
        await engine.dispose()
        temporary._storage_patch.stop()
        temporary.cleanup()


if __name__ == "__main__":
    if "--serve" in sys.argv:
        asyncio.run(serve(int(sys.argv[-1]) if sys.argv[-1].isdigit() else 9096))
    else:
        unittest.main()
