"""Exercise live plugin and app grants across a real department boundary."""
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from sqlalchemy import select

from test_plugin_access import draft, fixture

# The fixture selects an isolated database before importing the Hub.
# isort: split

from app import automation_models as am
from app import models
from app.services import (
    plugin_access,
    plugin_audience,
    plugin_bindings,
    plugin_conversation,
    plugin_drafts,
    plugin_packages,
    plugin_service,
    plugin_signatures,
)

ADMIN = "/api/v1/admin/plugins/permission-plugin"
PLUGIN = "/api/v1/plugins/permission-plugin"
EMPLOYEE = {"mode": "users", "userIds": ["employee"]}
TEAM = {"mode": "org_units", "orgUnitIds": ["sales"]}
ALL = {"mode": "organization"}
NONE = {"mode": "none"}
INHERIT = {"mode": "inherit"}


class CompanyAccessTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine, factory, self.temporary, app = await fixture()
        self.db = factory()
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture")
        self.plugin = await self.db.get(am.Plugin, "permission-plugin")
        self.version = await self.db.get(am.PluginVersion, "permission-v1")
        self.plugin.org_id = "team"
        (await self.db.get(am.PluginBinding, "permission-binding")).org_id = "team"
        (await self.db.get(models.User, "admin")).org_id = "team"
        self.employee = await self.db.get(models.User, "employee")
        self.employee.org_id = "regional"
        self.db.add_all([
            models.OrgUnit(id="sales", name="Sales", parent_id="company"),
            models.OrgUnit(id="regional", name="Regional", parent_id="sales"),
            models.User(id="deleted", username="deleted", org_id="sales",
                        account_deleted_at=datetime.now(timezone.utc)),
        ])
        await self.db.commit()

    async def asyncTearDown(self):
        await self.http.aclose()
        await self.db.close()
        await self.engine.dispose()
        self.temporary._storage_patch.stop()
        self.temporary.cleanup()

    async def grant(self, use, edit):
        result = await self.http.patch(ADMIN + "/access-policy", json={"use": use, "edit": edit})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json(), (await self.http.get(ADMIN + "/access-policy")).json())
        return result.json()

    async def permissions(self, use, edit):
        response = await self.http.get(PLUGIN + "/permissions")
        self.assertEqual(response.json(), {"pluginId": self.plugin.id, "canUse": use, "canEdit": edit})
        items = (await self.http.get("/api/v1/plugins/catalog")).json()["items"]
        item = next((row for row in items if row["pluginId"] == self.plugin.id), None)
        if not use and not edit:
            self.assertIsNone(item)
            return None
        self.assertEqual(item["permissions"], {"canUse": use, "canEdit": edit})
        self.assertFalse(item["taskReady"], "A sibling team's workflow binding must remain private")
        return item

    async def test_both_pickers_include_company_paths_and_users_after_first_500(self):
        self.db.add_all(models.User(id=f"extra-{n}", username=f"extra-{n}", org_id="sales")
                        for n in range(501))
        await self.db.commit()
        response = await self.http.get(ADMIN + "/access-candidates")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), (await self.http.get("/api/v1/plugins/audience-candidates")).json())
        people = {p["id"]: p for p in response.json()["items"]}
        self.assertEqual(len(people), 504)
        self.assertFalse({"outside", "disabled", "deleted"} & people.keys())
        self.assertEqual(people["employee"]["orgPath"], "演示公司 / Sales / Regional")
        units = {unit["id"]: unit for unit in response.json()["orgUnits"]}
        self.assertEqual(set(units), {"company", "team", "subteam", "sales", "regional"})
        self.assertEqual(units["regional"]["path"], people["employee"]["orgPath"])
        self.assertEqual(units["regional"]["orgPath"], units["regional"]["path"])
        await self.grant(EMPLOYEE, TEAM)
        (await self.db.get(models.User, "admin")).org_id = "sales"
        await self.db.commit()
        self.assertEqual((await self.http.get(ADMIN + "/access-candidates")).status_code, 403)
        self.assertEqual((await self.http.patch(ADMIN + "/access-policy", json={"edit": ALL})).status_code, 403)

    async def test_live_modes_override_the_version_and_label_without_widening_bindings(self):
        await plugin_audience.replace(self.db, self.version, "users", ["author"],
                                      org_id="team", created_by="author")
        await self.db.commit()
        await self.permissions(False, False)
        for use, edit, label, conversation_label in (
                (ALL, NONE, "", "全公司"), (EMPLOYEE, TEAM, "指定人员", "指定人员授权"),
                (TEAM, ALL, "指定团队", "团队授权")):
            with self.subTest(use=use):
                await self.grant(use, edit)
                row = await self.permissions(True, edit != NONE)
                self.assertEqual(row["audienceLabel"], label)
                self.assertEqual(row["audienceLimited"], bool(label))
                chat = await plugin_conversation.resolve(self.db, "regional", [self.plugin.id], user_id="employee")
                self.assertEqual(chat["items"][0]["scopeLabel"], conversation_label)
                self.assertEqual((await self.http.get(PLUGIN + "/draft")).status_code, 403 if edit == NONE else 200)
        await self.grant(NONE, EMPLOYEE)
        await self.permissions(False, True)
        self.assertEqual((await self.http.put(PLUGIN + "/installation", json={
            "enabled": True, "expectedVersionId": self.version.id})).status_code, 403)
        await self.grant(INHERIT, INHERIT)
        await self.permissions(False, False)
        self.assertEqual((await self.http.get(PLUGIN + "/draft")).status_code, 403)
        author = (await self.http.get(PLUGIN + "/permissions", headers={"x-test-user": "author"})).json()
        self.assertTrue(author["canUse"] and author["canEdit"])

    async def test_default_company_grant_expires_before_dispatch_when_owner_leaves(self):
        task = models.Task(id="waiting", owner_client_id="device-employee", title="Pending task")
        run = am.WorkflowRun(id="queued", task_id=task.id, plugin_id=self.plugin.id,
                             plugin_version_id=self.version.id, state="queued")
        self.db.add_all([task, run])
        await self.db.commit()
        await plugin_access.assert_run_use(self.db, run)
        self.employee.org_id = "other"
        await self.db.commit()
        with self.assertRaises(plugin_access.PluginUseDenied):
            await plugin_access.assert_run_use(self.db, run)

    async def test_task_grant_does_not_follow_a_device_account_switch(self):
        self.employee.org_id = "team"
        task = models.Task(id="waiting", owner_client_id="device-employee", title="Pending task")
        run = am.WorkflowRun(id="queued", task_id=task.id, plugin_id=self.plugin.id,
                             plugin_version_id=self.version.id, state="queued")
        self.db.add_all([task, run])
        await self.db.commit()
        self.assertEqual(task.owner_user_id, "employee")
        await self.grant({"mode": "users", "userIds": ["author"]}, NONE)
        client = await self.db.get(models.Client, task.owner_client_id)
        (await self.db.get(models.User, "author")).org_id = "team"
        client.user_ref = "author"
        await self.db.commit()
        with self.assertRaises(plugin_access.PluginUseDenied):
            await plugin_access.assert_run_use(self.db, run)
        with self.assertRaises(plugin_access.PluginUseDenied):
            await plugin_bindings.resolve_binding(self.db, task, binding_id="permission-binding")
        client.user_ref = None
        await self.db.commit()
        await self.grant(INHERIT, INHERIT)
        with self.assertRaises(plugin_access.PluginUseDenied):
            await plugin_access.assert_run_use(self.db, run)
        client.user_ref = "employee"
        await self.db.commit()
        await plugin_access.assert_run_use(self.db, run)

    async def test_reset_to_inherit_rechecks_the_pinned_version_of_a_queued_run(self):
        await plugin_audience.replace(self.db, self.version, "users", ["author"],
                                      org_id="team", created_by="author")
        task = models.Task(id="waiting", owner_client_id="device-employee", title="Pending task")
        run = am.WorkflowRun(id="queued", task_id=task.id, plugin_id=self.plugin.id,
                             plugin_version_id=self.version.id, state="queued")
        self.db.add_all([task, run])
        await self.db.commit()
        with self.assertRaises(plugin_access.PluginUseDenied):
            await plugin_access.assert_run_use(self.db, run)
        await self.grant(ALL, NONE)
        await plugin_access.assert_run_use(self.db, run)
        await self.grant(INHERIT, ALL)
        with self.assertRaises(plugin_access.PluginUseDenied):
            await plugin_access.assert_run_use(self.db, run)
        await self.grant(TEAM, NONE)
        await plugin_access.assert_run_use(self.db, run)
        await self.db.delete(self.plugin)
        await self.db.commit()
        with self.assertRaises(plugin_access.PluginUseDenied) as denied:
            await plugin_access.assert_run_use(self.db, run)
        self.assertEqual(denied.exception.failure_kind, "authorization")

    async def test_invalid_grants_are_atomic_and_moves_recheck_membership(self):
        previous = await self.grant(TEAM, EMPLOYEE)
        for invalid in ({"mode": "users", "userIds": [uid]} for uid in ("outside", "deleted", "disabled", "missing")):
            response = await self.http.patch(ADMIN + "/access-policy", json={"use": ALL, "edit": invalid})
            self.assertEqual(response.status_code, 422, response.text)
        for invalid in ({"mode": "org_units", "orgUnitIds": ["other"]}, {"mode": "users", "userIds": []}):
            response = await self.http.patch(ADMIN + "/access-policy", json={"use": invalid, "edit": ALL})
            self.assertEqual(response.status_code, 422, response.text)
        self.assertEqual(previous, (await self.http.get(ADMIN + "/access-policy")).json())
        await self.permissions(True, True)
        self.employee.org_id = "subteam"
        await self.db.commit()
        await self.permissions(False, True)
        self.employee.org_id = "other"
        await self.db.commit()
        self.assertEqual((await self.http.get(PLUGIN + "/permissions")).status_code, 404)
        self.assertEqual((await self.http.get(PLUGIN + "/draft")).status_code, 404)
        await self.grant(INHERIT, INHERIT)
        for uid in ("outside", "deleted", "disabled", "employee"):
            allowed = await plugin_audience.allowed_version_ids(self.db, [self.version.id], uid)
            self.assertFalse(plugin_audience.visible(self.version, allowed))

    async def test_cross_department_editor_submits_under_owner_and_sees_only_own_receipt(self):
        await self.grant(NONE, EMPLOYEE)
        body = {"draft": draft(sourcePluginId=self.plugin.id, version="1.0.1"),
                "visibility": "users", "userIds": ["employee", "author"]}
        for created in (True, False):
            response = await self.http.post("/api/v1/plugins/personal-publish", json=body)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["created"], created)
            receipt = response.json()["plugin"]
            self.assertEqual((receipt["id"], receipt["orgId"]), (self.plugin.id, "team"))
            self.assertFalse({"versions", "bindings", "health"} & receipt.keys())
            self.assertNotIn("coverImage", receipt["catalogPolicy"])
            self.assertEqual(receipt["latestVersion"]["trustState"], "quarantined")
        rows = (await self.http.get("/api/v1/plugins/catalog")).json()["submissions"]
        self.assertEqual([row["versionId"] for row in rows], [receipt["latestVersion"]["id"]])
        audience = await self.db.scalars(select(am.PluginAudience.principal_id).where(
            am.PluginAudience.version_id == rows[0]["versionId"]))
        self.assertEqual(set(audience), {"author", "employee"})
        version = await self.db.get(am.PluginVersion, rows[0]["versionId"])
        version.provenance = {**version.provenance, "signatureState": "verified"}
        proof = AsyncMock(return_value={"present": True, "state": "verified"})
        with patch.object(plugin_signatures, "inspect", proof):
            await plugin_service.approve_version(self.db, version, True, "admin")
        self.assertEqual(proof.await_args.args[2], "team")
        catalog = await self.http.get("/api/v1/plugins/catalog")
        self.assertEqual(catalog.json()["submissions"][0]["trustState"], "approved")
        self.assertNotIn("_submittedOrgId", catalog.text)
        await self.grant(ALL, NONE)
        self.assertEqual((await self.http.post("/api/v1/plugins/personal-publish", json=body)).status_code, 403)
        self.employee.org_id = "other"
        await self.db.commit()
        self.assertEqual((await self.http.get("/api/v1/plugins/catalog")).json()["submissions"], [])

    async def test_editors_cannot_reuse_another_employees_pending_version(self):
        await self.grant(NONE, ALL)
        endpoint = "/api/v1/plugins/personal-publish"
        payload = draft(sourcePluginId=self.plugin.id, version="1.0.1")
        first = await self.http.post(endpoint, headers={"x-test-user": "author"}, json={
            "draft": payload, "visibility": "users", "userIds": ["author"]})
        self.assertEqual(first.status_code, 200, first.text)
        duplicate = await self.http.post(endpoint, json={"draft": payload, "visibility": "organization"})
        self.assertEqual(duplicate.status_code, 400, duplicate.text)
        self.assertNotIn("plugin", duplicate.json())
        rows = (await self.http.get("/api/v1/plugins/catalog")).json()["submissions"]
        self.assertEqual(rows, [])
        original = first.json()["plugin"]["latestVersion"]
        members = await plugin_audience.members(self.db, original["id"])
        self.assertEqual([row["id"] for row in members], ["author"])

    async def test_departure_does_not_block_revocation_or_allow_foreign_device_edits(self):
        previous = await self.grant(ALL, EMPLOYEE)
        self.employee.org_id = "other"
        self.employee.is_super = True
        await self.db.commit()
        # Device access stays in the employee's company even for platform administrators.
        self.assertEqual((await self.http.get(PLUGIN + "/draft")).status_code, 404)
        response = await self.http.post("/api/v1/plugins/drafts", json=draft(
            sourcePluginId=self.plugin.id, version="1.0.1"))
        self.assertEqual(response.status_code, 403, response.text)
        revoked = await self.grant(NONE, previous["edit"])
        self.assertEqual(revoked["edit"], previous["edit"])
        self.assertEqual(revoked["use"]["mode"], "none")
        invalid = await self.http.patch(ADMIN + "/access-policy", json={
            "edit": {"mode": "users", "userIds": ["employee", "author"]}})
        self.assertEqual(invalid.status_code, 422)

    async def test_jiyong_package_and_source_check_different_permissions_on_each_request(self):
        from test_jiyong_contract import JiyongTests
        body = JiyongTests().body()
        body.update(key=self.plugin.key, version=self.version.version)
        content = plugin_drafts.build(body)
        parsed = plugin_packages.parse(content)
        Path(self.version.package_path).write_bytes(content)
        self.version.checksum = parsed["checksum"]
        self.version.manifest = parsed["manifest"]
        self.version.capability_report = parsed["capabilities"]
        await plugin_audience.replace(self.db, self.version, "org_units", [], org_id="team",
                                      created_by="author", org_unit_ids=["sales"])
        await self.db.commit()
        await self.grant(INHERIT, NONE)
        await self.permissions(True, False)
        page = await self.http.get(PLUGIN + "/ui-package")
        self.assertEqual(page.status_code, 200, page.text)
        self.assertEqual((await self.http.get(PLUGIN + "/draft")).status_code, 403)
        await self.grant(NONE, TEAM)
        await self.permissions(False, True)
        denied = await self.http.get(PLUGIN + "/ui-package", headers={"If-None-Match": page.headers["etag"]})
        self.assertEqual(denied.status_code, 409)
        source = await self.http.get(PLUGIN + "/draft")
        self.assertEqual(source.status_code, 200, source.text)
        self.assertEqual(source.json()["draft"]["template"], "app")
        await self.grant(ALL, ALL)
        await self.permissions(True, True)
        self.assertEqual((await self.http.get(PLUGIN + "/ui-package")).status_code, 200)
        await self.grant(NONE, NONE)
        await self.permissions(False, False)
