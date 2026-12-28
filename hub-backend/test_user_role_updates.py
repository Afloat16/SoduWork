"""User role updates persist and immediately affect existing authenticated sessions."""
import asyncio
import importlib
import os
from pathlib import Path
import secrets
import tempfile
import unittest
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTH_SECRET", secrets.token_hex(32))
os.environ.setdefault("ADMIN_PASS", secrets.token_hex(16))

import httpx
from fastapi import FastAPI
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import models
from app.api import admin
from app.auth import sign_token
from app.db import Base, get_session

for model_file in (Path(__file__).parent / "app").glob("*models.py"):
    importlib.import_module("app." + model_file.stem)


class AdminUserTestCase(unittest.IsolatedAsyncioTestCase):
    database_url = "sqlite+aiosqlite:///:memory:"

    async def asyncSetUp(self):
        self.engine = create_async_engine(self.database_url)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with self.sessions() as session:
            session.add_all([
                models.OrgUnit(id="team", name="Team"),
                models.OrgUnit(id="child", name="Child", parent_id="team"),
                models.OrgUnit(id="outside", name="Outside"),
                models.Role(id="manager", name="Manager", permissions=["user.manage"]),
                models.Role(id="reader", name="Reader", permissions=["task.view"]),
            ])
            for uid, org, role in (("actor", "team", "manager"),
                                   ("target", "child", "manager"),
                                   ("outsider", "outside", "manager"),
                                   ("reader", "team", "reader")):
                session.add(models.User(
                    id=uid, username=uid, display_name=uid, org_id=org, role_id=role,
                    is_active=True, auth_version=1,
                    positions=["profession"], domains=["domain"],
                ))
            session.add(models.User(
                id="super", username="super", display_name="Super", org_id="team",
                is_super=True, is_active=True, auth_version=1,
            ))
            await session.commit()

        self.app = FastAPI()
        self.app.include_router(admin.router)

        async def db():
            async with self.sessions() as session:
                yield session

        self.app.dependency_overrides[get_session] = db
        self.http = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app), base_url="http://isolated",
        )
        self.tokens = {uid: sign_token(uid, 1)
                       for uid in ("actor", "target", "outsider", "reader", "super")}

    async def asyncTearDown(self):
        await self.http.aclose()
        await self.engine.dispose()

    async def request(self, method, path, who="actor", **kwargs):
        headers = {"Authorization": "Bearer " + self.tokens[who]} if who else {}
        return await self.http.request(method, "/api/v1/admin" + path, headers=headers, **kwargs)


class UserRoleUpdateTests(AdminUserTestCase):
    async def test_user_names_reject_controls_on_create_and_edit(self):
        fields = {"orgId": "team", "username": "member", "password": secrets.token_urlsafe(24)}
        for invalid in ({"displayName": "Jo\x1bAnn"}, {"username": "له\u2066نا"}):
            response = await self.request("POST", "/users", json={**fields, **invalid})
            self.assertEqual(response.status_code, 422, response.text)
        created = await self.request("POST", "/users", json=fields)
        self.assertEqual(created.status_code, 200, created.text)
        self.assertEqual(created.json()["displayName"], "member")
        path = "/users/" + created.json()["id"]
        for name, expected in (("研发 · ليلى", 200), ("First\nLast", 422)):
            response = await self.request("PATCH", path, json={"displayName": name})
            self.assertEqual(response.status_code, expected, response.text)
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.User, created.json()["id"])).display_name, "研发 · ليلى")

    async def test_admin_password_policy_applies_to_create_and_reset(self):
        from app.auth import verify_password
        from app.services import client_access

        for password in ("", "x", "x" * 7, " " * 8, "\u2003" * 12, "x" * 129):
            with self.subTest(length=len(password), blank=not password.strip()):
                for method, path, fields in (("POST", "/users", {"username": "new", "orgId": "team"}),
                                             ("PATCH", "/users/target", {})):
                    response = await self.request(method, path, json={**fields, "password": password})
                    self.assertEqual(response.status_code, 422, response.text)
                with self.assertRaises(client_access.ClientAccessError):
                    client_access.validate_password(password, new_account=True)

        for method, path, fields, password in (
            ("POST", "/users", {"username": "new", "orgId": "team"}, " " + secrets.token_hex(3) + " "),
            ("PATCH", "/users/target", {}, secrets.token_hex(64)),
        ):
            response = await self.request(method, path, json={**fields, "password": password})
            self.assertEqual(response.status_code, 200, response.text)
            async with self.sessions() as session:
                user = await session.get(models.User, response.json()["id"])
                self.assertTrue(verify_password(password, user.password_hash))

    def test_out_of_policy_passwords_are_rejected_before_hash_verification(self):
        from unittest.mock import patch
        from app.auth import verify_password

        with patch("app.auth.hashlib.pbkdf2_hmac") as derive:
            for password in ("", "x" * 7, "\t" * 8, "\u2003" * 12, "x" * 129):
                with self.subTest(length=len(password)):
                    self.assertFalse(verify_password(password, "pbkdf2$200000$abcd$abcd"))
            derive.assert_not_called()

    async def test_builtin_role_is_read_only_and_catalog_explains_permissions(self):
        async with self.sessions() as session:
            session.add(models.Role(id="builtin", name="System role", is_system=True, permissions=["task.view"]))
            await session.commit()
        for patch in ({"name": "Other name"}, {"permissions": []}):
            result = await self.request("PATCH", "/roles/builtin", who="super", json=patch)
            self.assertEqual(result.status_code, 400, result.text)
        catalog = await self.request("GET", "/permissions", who="super")
        self.assertEqual(catalog.status_code, 200)
        self.assertTrue(catalog.json())
        for permission in catalog.json():
            self.assertTrue(permission["description"])
            self.assertIn(permission["risk"], ("low", "medium", "high"))

    async def assert_stored_role(self, uid, expected):
        async with self.sessions() as session:
            user = await session.get(models.User, uid)
            self.assertEqual(user.role_id, expected)

    async def test_explicit_null_clears_role_in_response_list_database_and_audit(self):
        updated = await self.request("PATCH", "/users/target", json={"roleId": None})
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertIsNone(updated.json()["roleId"])
        listed = await self.request("GET", "/users")
        self.assertEqual(listed.status_code, 200, listed.text)
        target = next(user for user in listed.json() if user["id"] == "target")
        self.assertIsNone(target["roleId"])
        await self.assert_stored_role("target", None)
        async with self.sessions() as session:
            audit = (await session.execute(select(models.AuditLog).where(
                models.AuditLog.action == "user.update",
                models.AuditLog.target_id == "target",
            ))).scalars().one()
            self.assertEqual(audit.actor_id, "actor")
            self.assertEqual(audit.detail["fields"], ["roleId"])
            self.assertFalse(audit.detail["pwChanged"])

    async def test_omitted_role_keeps_existing_role(self):
        updated = await self.request("PATCH", "/users/target", json={"displayName": "Renamed"})
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()["displayName"], "Renamed")
        self.assertEqual(updated.json()["roleId"], "manager")
        await self.assert_stored_role("target", "manager")

    async def test_explicit_account_type_survives_older_clients_and_can_be_cleared(self):
        response = await self.request("POST", "/users", json={
            "username": "fixture-member", "password": secrets.token_urlsafe(24),
            "orgId": "team", "isTestAccount": True,
        })
        self.assertEqual(response.status_code, 200, response.text)
        path = "/users/" + response.json()["id"]
        self.assertIs(response.json()["isTestAccount"], True)
        for patch, expected in (({"displayName": "Member"}, True), ({"isTestAccount": False}, False),
                                ({"isTestAccount": None}, None)):
            response = await self.request("PATCH", path, json=patch)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertIs(response.json()["isTestAccount"], expected)

    async def test_role_can_be_replaced_and_assigned_after_clearing(self):
        async with self.sessions.begin() as session:
            role = await session.get(models.Role, "manager")
            role.permissions = ["user.manage", "task.view"]
        for role_id in ("reader", None, "manager"):
            with self.subTest(role_id=role_id):
                updated = await self.request("PATCH", "/users/target", json={"roleId": role_id})
                self.assertEqual(updated.status_code, 200, updated.text)
                self.assertEqual(updated.json()["roleId"], role_id)
                await self.assert_stored_role("target", role_id)

    async def test_delegate_can_create_and_edit_a_role_within_their_authority(self):
        async with self.sessions.begin() as session:
            role = await session.get(models.Role, "manager")
            role.permissions = ["role.manage", "task.view"]
        created = await self.request("POST", "/roles", json={"name": "Reviewer", "permissions": ["task.view"]})
        self.assertEqual(created.status_code, 200, created.text)
        rid = created.json()["id"]
        renamed = await self.request("PATCH", "/roles/" + rid, json={"name": "Release reviewer"})
        self.assertEqual(renamed.status_code, 200, renamed.text)
        self.assertEqual(renamed.json()["permissions"], ["task.view"])
        invalid = await self.request("PATCH", "/roles/" + rid, json={"permissions": ["unknown.permission"]})
        self.assertEqual(invalid.status_code, 400, invalid.text)

    async def test_delegation_policy_uses_current_locked_role_permissions(self):
        from fastapi import HTTPException
        async with self.sessions() as session:
            actor = await session.get(models.User, "actor")
            reader = await session.get(models.Role, "reader")
            manager = await session.get(models.Role, "manager")
            reader.permissions = ["user.manage"]
            await session.commit()
            result = await admin._check_role_grant(session, actor, permission="user.manage", role_id="reader")
            self.assertEqual(result.id, reader.id)
            with self.assertRaises(HTTPException) as denied:
                await admin._check_role_grant(session, actor, permission="user.manage", proposed=["audit.view"])
            self.assertEqual(denied.exception.status_code, 403)
            manager.permissions = []
            await session.commit()
            with self.assertRaises(HTTPException):
                await admin._check_role_grant(session, actor, permission="user.manage", role_id="reader")

    async def test_self_authority_policy_allows_noop_edits(self):
        from fastapi import HTTPException
        async with self.sessions() as session:
            actor = await session.get(models.User, "actor")
            admin._check_self_authority(actor, actor, role_changed=False, org_id=actor.org_id, active=True)
            for args in ({"role_changed": True}, {"org_id": "child"}, {"active": False}):
                with self.subTest(args=args), self.assertRaises(HTTPException) as denied:
                    admin._check_self_authority(actor, actor, **args)
                self.assertEqual(denied.exception.status_code, 403)

    async def test_existing_token_loses_permissions_after_role_is_cleared(self):
        allowed = await self.request("GET", "/users", who="target")
        self.assertEqual(allowed.status_code, 200, allowed.text)
        previous_me = await self.request("GET", "/me", who="target")
        self.assertEqual(previous_me.json()["permissions"], ["user.manage"])

        updated = await self.request("PATCH", "/users/target", json={"roleId": None})
        self.assertEqual(updated.status_code, 200, updated.text)
        # request() reuses the exact token issued in setUp, without logging in again.
        current_me = await self.request("GET", "/me", who="target")
        self.assertEqual(current_me.status_code, 200, current_me.text)
        self.assertIsNone(current_me.json()["roleId"])
        self.assertEqual(current_me.json()["permissions"], [])
        denied = await self.request("GET", "/users", who="target")
        self.assertEqual(denied.status_code, 403, denied.text)
        denied = await self.request("PATCH", "/users/target", who="target",
                                    json={"roleId": "manager"})
        self.assertEqual(denied.status_code, 403, denied.text)
        await self.assert_stored_role("target", None)

    async def test_other_null_fields_keep_existing_values(self):
        updated = await self.request("PATCH", "/users/target", json={
            "roleId": None, "displayName": None, "orgId": None, "isActive": None,
            "positions": None, "domains": None, "password": None, "tokenQuota": None,
        })
        self.assertEqual(updated.status_code, 200, updated.text)
        async with self.sessions() as session:
            target = await session.get(models.User, "target")
            self.assertIsNone(target.role_id)
            self.assertEqual(target.display_name, "target")
            self.assertEqual(target.org_id, "child")
            self.assertTrue(target.is_active)
            self.assertEqual(target.positions, ["profession"])
            self.assertEqual(target.domains, ["domain"])
            self.assertEqual(target.password_hash, "")
            self.assertEqual(target.auth_version, 1)

    async def test_empty_string_still_clears_role(self):
        updated = await self.request("PATCH", "/users/target", json={"roleId": ""})
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertIsNone(updated.json()["roleId"])
        await self.assert_stored_role("target", None)

    async def test_role_update_keeps_authentication_permission_and_scope_guards(self):
        for who, uid, expected in ((None, "target", 401),
                                   ("reader", "target", 403),
                                   ("actor", "outsider", 403)):
            with self.subTest(who=who, uid=uid):
                denied = await self.request("PATCH", "/users/" + uid, who=who,
                                            json={"roleId": None})
                self.assertEqual(denied.status_code, expected, denied.text)
                await self.assert_stored_role(uid, "manager")
        denied = await self.request("PATCH", "/users/target",
                                    json={"roleId": None, "orgId": "outside"})
        self.assertEqual(denied.status_code, 403, denied.text)
        await self.assert_stored_role("target", "manager")

    async def test_superadmin_cannot_be_disabled_when_clearing_role(self):
        denied = await self.request("PATCH", "/users/super", who="super",
                                    json={"roleId": None, "isActive": False})
        self.assertEqual(denied.status_code, 400, denied.text)
        async with self.sessions() as session:
            user = await session.get(models.User, "super")
            self.assertTrue(user.is_active)
            self.assertTrue(user.is_super)
            self.assertEqual(user.auth_version, 1)

    async def test_batch_status_revokes_sessions_once_and_audits_each_change(self):
        async with self.sessions() as session:
            session.add_all([models.Client(id="desktop", user_ref="target", auth_state="active"),
                             models.Client(id="banned", user_ref="target", auth_state="revoked")])
            await session.commit()
        ids = ["target", "reader", "target"]
        with patch.object(admin.device_connections, "disconnect_many") as disconnect:
            for active, count in ((False, 2), (False, 0), (True, 2)):
                result = await self.request("POST", "/users/batch", json={"ids": ids, "isActive": active})
                self.assertEqual(result.status_code, 200, result.text)
                self.assertEqual(result.json(), {"updated": count})
                self.assertEqual((await self.request("GET", "/me", who="target")).status_code, 401)
            disconnect.assert_awaited_once_with(["desktop"])
        async with self.sessions() as session:
            target = await session.get(models.User, "target")
            self.assertTrue(target.is_active)
            self.assertEqual(target.auth_version, 3)
            for did, expected in (("desktop", ("pending", 2)), ("banned", ("revoked", 1))):
                device = await session.get(models.Client, did)
                self.assertEqual((device.auth_state, device.auth_version), expected)
                self.assertEqual(device.user_ref, "target")
            audits = list(await session.scalars(select(models.AuditLog)))
            self.assertCountEqual([row.target_id for row in audits], ["target", "reader"] * 2)
            self.assertTrue(all(row.action == "user.update" and row.actor_id == "actor" and
                                row.detail == {"fields": ["isActive"], "pwChanged": False} for row in audits))

    async def test_batch_rejects_the_entire_selection(self):
        for who, payload, expected in (
                (None, {"ids": ["target"], "isActive": False}, 401),
                ("reader", {"ids": ["target"], "isActive": False}, 403),
                ("actor", {"ids": ["target", "outsider"], "isActive": False}, 403),
                ("actor", {"ids": ["reader", "actor"], "isActive": False}, 400),
                ("super", {"ids": ["reader", "super"], "isActive": False}, 400),
                ("actor", {"ids": ["reader", "absent"], "isActive": False}, 404),
                ("actor", {"ids": ["target"], "orgId": "outside"}, 403),
                ("super", {"ids": ["target"], "orgId": "absent"}, 400),
                ("actor", {"ids": [], "isActive": True}, 422),
                ("actor", {"ids": ["target"] * 201, "isActive": False}, 422),
                ("actor", {"ids": ["target"], "isActive": False, "orgId": "team"}, 422),
                ("actor", {"ids": ["target"], "roleId": "manager"}, 422)):
            with self.subTest(who=who, status=expected):
                denied = await self.request("POST", "/users/batch", who=who, json=payload)
                self.assertEqual(denied.status_code, expected, denied.text)
        async with self.sessions() as session:
            for target in await session.scalars(select(models.User)):
                self.assertTrue(target.is_active)
                self.assertEqual(target.auth_version, 1)
            self.assertIsNone(await session.scalar(select(models.AuditLog.id)))

    async def test_batch_department_requires_compatible_professions_and_preserves_sessions(self):
        ids = ["reader", "target"]
        async with self.sessions() as session:
            session.add(models.Position(id="profession", name="QA", org_id="child"))
            await session.commit()
        denied = await self.request("POST", "/users/batch", json={"ids": ids, "orgId": "team"})
        self.assertEqual(denied.status_code, 400, denied.text)
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.User, "target")).org_id, "child")
            self.assertIsNone(await session.scalar(select(models.AuditLog.id)))
            profession = await session.get(models.Position, "profession")
            profession.org_id = "team"
            await session.commit()
        for expected in (1, 0):
            result = await self.request("POST", "/users/batch", json={"ids": ids, "orgId": "team"})
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(result.json(), {"updated": expected})
        me = await self.request("GET", "/me", who="target")
        self.assertEqual(me.status_code, 200, me.text)
        self.assertEqual(me.json()["orgId"], "team")
        self.assertEqual(me.json()["positions"], ["profession"])


class UserDepartmentConcurrencyTests(AdminUserTestCase):
    async def asyncSetUp(self):
        database = tempfile.TemporaryDirectory()
        self.addCleanup(database.cleanup)
        self.database_url = "sqlite+aiosqlite:///" + (Path(database.name) / "users.db").as_posix()
        await super().asyncSetUp()

    async def test_department_deletion_waits_for_individual_user_assignments(self):
        async with self.sessions() as session:
            session.add(models.Position(id="profession", name="QA"))
            session.add_all([models.OrgUnit(id="new-hire", name="New hire"),
                             models.OrgUnit(id="transfer", name="Transfer")])
            await session.commit()
        check_org, lock_tree = admin._require_existing_org, admin.rbac.lock_org_tree
        for method, path, payload in (
                ("POST", "/users", {"username": "hire", "password": secrets.token_urlsafe(24), "orgId": "new-hire"}),
                ("PATCH", "/users/target", {"orgId": "transfer"})):
            org_id = payload["orgId"]
            shared_lock, checked, deleting = asyncio.Event(), asyncio.Event(), asyncio.Event()

            async def pause_after_validation(session, oid):
                # SQLite also takes a writer lock on users. PostgreSQL needs the explicit tree lock here.
                self.assertTrue(shared_lock.is_set())
                await check_org(session, oid)
                checked.set()
                await asyncio.wait_for(deleting.wait(), 10)

            async def observe_delete(session, *, shared=False):
                if not shared:
                    deleting.set()
                await lock_tree(session, shared=shared)
                if shared:
                    shared_lock.set()

            async def delete_after_validation():
                await asyncio.wait_for(checked.wait(), 10)
                return await self.request("DELETE", "/orgs/" + org_id, who="super")

            with patch.object(admin, "_require_existing_org", pause_after_validation), \
                    patch.object(admin.rbac, "lock_org_tree", observe_delete):
                saved, deleted = await asyncio.gather(
                    self.request(method, path, who="super", json=payload), delete_after_validation())
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertEqual(deleted.status_code, 400, deleted.text)
            self.assertEqual(deleted.headers["X-Error-Code"], "org.delete.has_users")
            async with self.sessions() as session:
                self.assertIsNotNone(await session.get(models.OrgUnit, org_id))
                self.assertEqual((await session.get(models.User, saved.json()["id"])).org_id, org_id)


class ScenarioReferenceTests(AdminUserTestCase):
    path = "/orgs/origin/scenario-references"
    move = {"scenarioId": "legacy", "targetOrgId": "dest",
            "positionReplacements": {"local": "replacement"}}

    async def asyncSetUp(self):
        await super().asyncSetUp()
        async with self.sessions() as session:
            (await session.get(models.Role, "manager")).permissions = ["org.manage", "work.catalog.manage"]
            session.add_all([
                models.OrgUnit(id="origin", name="Origin", parent_id="child"),
                models.OrgUnit(id="dest", name="Destination", parent_id="team"),
                models.OrgUnit(id="archived", name="Archived", parent_id="team", is_archived=True),
                models.OrgUnit(id="test-org", name="Test", parent_id="team", data_source="test"),
                models.Position(id="p_dev", name="Developer", is_system=True),
                models.Position(id="local", name="Legacy", org_id="origin", category="Old",
                                description="  keep  ", competencies=["A", "A"], data_source="business"),
                models.Position(id="replacement", name="New", org_id="team"),
                models.Position(id="retired", name="Retired", org_id="team", is_archived=True),
                models.WorkScenario(id="default", key="shared", name="Default", is_system=True,
                                    position_ids=["p_dev"]),
                models.WorkScenario(id="legacy", key="shared", name="Legacy", org_id="origin",
                                    position_ids=["local", "p_dev"], enabled=False,
                                    default_plugin_key="workflow", output_contract={"legacy": True}),
            ])
            await session.commit()

    async def assert_unchanged(self):
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Position, "local")).org_id, "origin")
            scene = await session.get(models.WorkScenario, "legacy")
            self.assertEqual((scene.org_id, scene.position_ids, scene.enabled),
                             ("origin", ["local", "p_dev"], False))
            self.assertIsNone(await session.scalar(select(models.AuditLog.id)))

    async def test_both_permissions_and_both_organization_scopes_required(self):
        for perm in ("org.manage", "work.catalog.manage"):
            async with self.sessions() as session:
                (await session.get(models.Role, "reader")).permissions = [perm]
                await session.commit()
            for method, path, body in (("GET", self.path, None), ("POST", self.path + "/move", self.move)):
                r = await self.request(method, path, who="reader", json=body)
                self.assertEqual(r.status_code, 403, r.text)
        for who, dest in (("outsider", "outside"), ("target", "dest"), ("super", "outside")):
            for method, path, body in (
                ("POST", self.path + "/move", {**self.move, "targetOrgId": dest}),
                ("PATCH", "/positions/local", {"orgId": dest}),
            ):
                r = await self.request(method, path, who=who, json=body)
                self.assertEqual(r.status_code, 403, r.text)
        denied = await self.request("GET", self.path, who="outsider")
        self.assertEqual(denied.status_code, 403)
        await self.assert_unchanged()

    async def test_reference_filter_finds_reorganized_departments_within_managed_company(self):
        async with self.sessions() as session:
            for org in ("dest", "outside"):
                session.add(models.WorkScenario(id=org, name=org, key="another", org_id=org,
                                                position_ids=["local"]))
            await session.commit()
        listed = await self.request("GET", self.path)
        self.assertEqual(listed.json(), {"items": [{
            "id": "legacy", "orgId": "origin", "key": "shared", "name": "Legacy",
            "enabled": False, "positionIds": ["local", "p_dev"],
        }]})
        for who, expected in (("super", {"dest", "legacy"}), ("actor", {"dest", "legacy"}),
                              ("target", {"legacy"})):
            r = await self.request("GET", self.path, who=who, params={"positionId": "local"})
            self.assertEqual({row["id"] for row in r.json()["items"]}, expected)
        invalid = await self.request("GET", self.path, params={"positionId": "replacement"})
        self.assertEqual(invalid.status_code, 404)

    async def test_move_disabled_override_keeps_history_and_releases_delete_guards(self):
        from app.services import work_catalog

        blocked = await self.request("DELETE", "/positions/local")
        self.assertEqual(blocked.status_code, 400)
        moved = await self.request("POST", self.path + "/move", json=self.move)
        self.assertEqual(moved.status_code, 200, moved.text)
        self.assertEqual(moved.json()["positionIds"], ["replacement", "p_dev"])
        self.assertEqual(moved.json()["orgId"], "dest")
        self.assertFalse(moved.json()["enabled"])
        async with self.sessions() as session:
            row = await session.get(models.WorkScenario, "legacy")
            self.assertEqual((row.default_plugin_key, row.output_contract), ("workflow", {"legacy": True}))
            self.assertEqual((await session.get(models.WorkScenario, "default")).position_ids, ["p_dev"])
            self.assertEqual([s.id for s in await work_catalog.scenario_rows(session, "origin")], ["default"])
            self.assertEqual(await work_catalog.scenario_rows(session, "dest"), [])
            entry = (await session.scalars(select(models.AuditLog))).one()
            self.assertEqual((entry.action, entry.target_id, entry.actor_id), ("work_scenario.update", "legacy", "actor"))
            self.assertEqual((entry.detail["orgFrom"], entry.detail["orgTo"]), ("origin", "dest"))
            self.assertEqual(entry.detail["positionReplacements"], {"local": "replacement"})
        for path in ("/positions/local", "/orgs/origin"):
            deleted = await self.request("DELETE", path)
            self.assertEqual(deleted.status_code, 200, deleted.text)

    async def test_replace_only_then_move_without_rewriting_references(self):
        replaced = await self.request("POST", self.path + "/move", json={**self.move, "targetOrgId": "origin"})
        self.assertEqual(replaced.status_code, 200, replaced.text)
        self.assertEqual(replaced.json()["orgId"], "origin")
        self.assertEqual((await self.request("DELETE", "/positions/local")).status_code, 200)
        blocked = await self.request("DELETE", "/orgs/origin")
        self.assertEqual(blocked.headers["X-Error-Code"], "org.delete.has_scenarios")
        moved = await self.request("POST", self.path + "/move", json={"scenarioId": "legacy", "targetOrgId": "dest"})
        self.assertEqual(moved.status_code, 200, moved.text)
        self.assertEqual(moved.json()["positionIds"], replaced.json()["positionIds"])

    async def test_failed_replacement_or_move_never_changes_references_or_protected_profiles(self):
        for patch_body, status in (
            ({"scenarioId": "default"}, 404), ({"scenarioId": "missing"}, 404),
            ({"targetOrgId": "archived"}, 409), ({"targetOrgId": "test-org"}, 409),
            ({"targetOrgId": "missing"}, 400), ({"targetOrgId": ""}, 422), ({"enabled": True}, 422),
            ({"positionReplacements": {}}, 409), ({"positionReplacements": {"bad": "replacement"}}, 400),
            ({"positionReplacements": {"local": "retired", " local ": "replacement"}}, 422),
            ({"positionReplacements": {"local": "replacement "}}, 422),
            ({"positionReplacements": {"p_dev": "replacement"}}, 403),
            ({"positionReplacements": {"local": "p_dev"}}, 409),
            ({"positionReplacements": {"local": "retired"}}, 409),
            ({"positionReplacements": {"local": "missing"}}, 409),
            ({"targetOrgId": "origin", "positionReplacements": {}}, 400),
        ):
            r = await self.request("POST", self.path + "/move", who="super", json={**self.move, **patch_body})
            self.assertEqual(r.status_code, status, (patch_body, r.text))
        await self.assert_unchanged()

    async def test_super_can_only_repair_foreign_and_missing_references_in_place(self):
        async with self.sessions() as session:
            session.add_all([
                models.Position(id="foreign", name="External", org_id="outside"),
                models.Position(id="global", name="Legacy platform"),
                models.Position(id="orphan", name="Unknown owner", org_id="gone"),
                models.WorkScenario(id="broken", name="Broken", org_id="origin", key="broken",
                                    position_ids=["missing", "foreign", "local"], enabled=False),
                models.WorkScenario(id="protected", name="Protected", org_id="origin", key="protected",
                                    position_ids=["p_dev", "global", "orphan"]),
            ])
            await session.commit()
        # Foreign references must not expand either company's query scope.
        listed = await self.request("GET", "/orgs/outside/scenario-references", who="super",
                                    params={"positionId": "foreign"})
        self.assertEqual(listed.json(), {"items": []})
        body = {"scenarioId": "broken", "targetOrgId": "origin",
                "positionReplacements": {"missing": "replacement", "foreign": "p_dev"}}
        for old in ("missing", "foreign", "p_dev", "global", "orphan"):
            protected = old not in body["positionReplacements"]
            attempt = {**body, "scenarioId": "protected" if protected else "broken",
                       "positionReplacements": {old: "replacement"}}
            for who, target in (("actor", "origin"), ("super", "origin" if protected else "dest")):
                r = await self.request("POST", self.path + "/move", who=who, json={**attempt, "targetOrgId": target})
                self.assertEqual(r.status_code, 403, (old, who, r.text))
        for unavailable in ("retired", "foreign"):
            r = await self.request("POST", self.path + "/move", who="super", json={
                **body, "positionReplacements": {"missing": unavailable, "foreign": "p_dev"}})
            self.assertEqual(r.status_code, 409, r.text)
        await self.assert_unchanged()
        fixed = await self.request("POST", self.path + "/move", who="super", json=body)
        self.assertEqual(fixed.status_code, 200, fixed.text)
        self.assertEqual(fixed.json()["positionIds"], ["replacement", "p_dev", "local"])
        self.assertFalse(fixed.json()["enabled"])
        async with self.sessions() as session:
            foreign = await session.get(models.Position, "foreign")
            self.assertEqual((foreign.org_id, foreign.name), ("outside", "External"))
            self.assertEqual((await session.get(models.WorkScenario, "default")).position_ids, ["p_dev"])
            self.assertEqual((await session.get(models.WorkScenario, "protected")).position_ids,
                             ["p_dev", "global", "orphan"])
            entry = (await session.scalars(select(models.AuditLog))).one()
            self.assertEqual((entry.actor_id, entry.target_id), ("super", "broken"))
            self.assertEqual((entry.detail["orgFrom"], entry.detail["orgTo"]), ("origin", "origin"))
            self.assertEqual(entry.detail["invalidPositionIds"], ["foreign", "missing"])
            self.assertEqual(entry.detail["positionReplacements"], body["positionReplacements"])

    async def test_conflicting_destination_rows_and_local_workflows_are_never_overwritten(self):
        from app.automation_models import Plugin

        for enabled in (True, False):
            async with self.sessions() as session:
                session.add(models.WorkScenario(id="other", name="Other", org_id="dest",
                                                key="shared", enabled=enabled))
                await session.commit()
            r = await self.request("POST", self.path + "/move", json=self.move)
            self.assertEqual(r.status_code, 409, r.text)
            async with self.sessions() as session:
                other = await session.get(models.WorkScenario, "other")
                self.assertEqual(other.enabled, enabled)
                await session.delete(other)
                await session.commit()
        async with self.sessions() as session:
            session.add(Plugin(name="Local", key="workflow", org_id="origin", enabled=True))
            await session.commit()
        r = await self.request("POST", self.path + "/move", json=self.move)
        self.assertEqual(r.status_code, 409, r.text)
        await self.assert_unchanged()

    async def test_profile_move_validates_assignments_and_preserves_legacy_attributes(self):
        # Even a disabled scenario blocks a move which would break its inheritance.
        denied = await self.request("PATCH", "/positions/local", json={"orgId": "dest"})
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertIn("历史工作场景", denied.json()["detail"])
        async with self.sessions() as session:
            (await session.get(models.User, "target")).positions = ["local"]
            await session.commit()
        denied = await self.request("PATCH", "/positions/local", json={"orgId": "dest"})
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertIn("员工", denied.json()["detail"])
        await self.assert_unchanged()
        moved = await self.request("PATCH", "/positions/local", json={"orgId": "child"})
        self.assertEqual(moved.status_code, 200, moved.text)
        self.assertEqual(moved.json()["orgId"], "child")
        self.assertEqual(moved.json()["category"], "Old")
        self.assertEqual(moved.json()["description"], "  keep  ")
        self.assertEqual(moved.json()["competencies"], ["A", "A"])
        retry = await self.request("PATCH", "/positions/local", json={"orgId": "child"})
        self.assertEqual(retry.status_code, 200, retry.text)
        self.assertEqual(retry.json(), moved.json())
        for who, body, status in (
            ("outsider", {"orgId": "child"}, 403),
            ("actor", {"orgId": "child", "category": "Old"}, 400),
        ):
            denied = await self.request("PATCH", "/positions/local", who=who, json=body)
            self.assertEqual(denied.status_code, status, denied.text)
        async with self.sessions() as session:
            entry = (await session.scalars(select(models.AuditLog))).one()
            self.assertEqual((entry.action, entry.target_id), ("profession.update", "local"))
            self.assertEqual((entry.detail["orgFrom"], entry.detail["orgTo"]), ("origin", "child"))

    async def test_profile_move_rejects_invalid_targets_duplicate_and_protected_rows(self):
        async with self.sessions() as session:
            session.add(models.Position(id="collision", name="lEgAcY", org_id="team"))
            await session.commit()
        for profile, body, status in (
            ("local", {"orgId": "team"}, 400), ("local", {"orgId": "missing"}, 400),
            ("local", {"orgId": "archived"}, 409), ("local", {"orgId": "test-org"}, 409),
            ("local", {"orgId": "child", "dataSource": "test"}, 400),
            ("local", {"orgId": "child", "enabled": False}, 409),
            ("local", {"orgId": None}, 400), ("local", {"orgId": []}, 400),
            ("p_dev", {"orgId": "child"}, 400), ("retired", {"orgId": "child"}, 409),
        ):
            r = await self.request("PATCH", "/positions/" + profile, who="super", json=body)
            self.assertEqual(r.status_code, status, (body, r.text))
        await self.assert_unchanged()

    async def test_archived_source_blocks_both_migrations(self):
        async with self.sessions() as session:
            (await session.get(models.OrgUnit, "origin")).is_archived = True
            await session.commit()
        for method, path, body in (
            ("PATCH", "/positions/local", {"orgId": "child"}),
            ("POST", self.path + "/move", self.move),
        ):
            r = await self.request(method, path, json=body)
            self.assertEqual(r.status_code, 409, r.text)
        await self.assert_unchanged()

    async def test_audit_failure_rolls_back_both_migrations(self):
        with patch("app.services.audit.add", side_effect=RuntimeError("audit unavailable")):
            for method, path, body in (
                ("PATCH", "/positions/local", {"orgId": "child"}),
                ("POST", self.path + "/move", self.move),
            ):
                with self.assertRaisesRegex(RuntimeError, "audit unavailable"):
                    await self.request(method, path, json=body)
                await self.assert_unchanged()


class ProfileMaintenanceTests(AdminUserTestCase):
    async def test_managed_list_reveals_local_delete_blockers_only_to_authorized_admins(self):
        async with self.sessions() as session:
            (await session.get(models.Role, "manager")).permissions = ["work.catalog.manage"]
            session.add_all([
                models.Position(id="arch", name="Archived", org_id="child", is_archived=True),
                models.Position(id="test", name="Test", org_id="child", data_source="test"),
                models.Position(id="own", name="Own", org_id="child", data_source="business"),
                models.Position(id="parent", name="Parent", org_id="team", data_source="business"),
                models.Position(id="platform", name="Platform", is_system=True, data_source="business"),
                models.Position(id="other", name="Other", org_id="outside"),
            ])
            await session.commit()
        for who, params, status in (
            ("reader", {"orgId": "child"}, 403), ("outsider", {"orgId": "child"}, 403),
            ("actor", {}, 400), ("super", {"orgId": "unknown"}, 400),
        ):
            response = await self.request("GET", "/positions", who=who, params={**params, "includeManaged": True})
            self.assertEqual(response.status_code, status, response.text)
        for who in ("actor", "super"):
            response = await self.request("GET", "/positions", who=who, params={"orgId": "child", "includeManaged": True})
            self.assertEqual(response.status_code, 200, response.text)
            rows = {row["id"]: row for row in response.json()}
            self.assertEqual(set(rows), {"arch", "test", "own"})
            self.assertTrue(rows["arch"]["isArchived"])
            self.assertEqual(rows["test"]["dataSource"], "test")
        for params in ({}, {"orgId": "child"}, {"orgId": "child", "includeManaged": False}):
            response = await self.request("GET", "/positions", params=params)
            self.assertEqual({row["id"] for row in response.json()}, {"own", "parent", "platform"})


class OrgDeleteGuardTests(AdminUserTestCase):
    async def test_historical_scenario_protects_profession(self):
        async with self.sessions() as session:
            session.add_all([
                models.OrgUnit(id="history", name="History"),
                models.Position(id="historical-position", name="Profile", org_id="history", is_system=False),
                models.WorkScenario(id="historical-scene", org_id="history", key="history",
                                    name="History", position_ids=["historical-position"]),
            ])
            await session.commit()
        blocked = await self.request("DELETE", "/positions/historical-position", who="super")
        self.assertEqual(blocked.status_code, 400, blocked.text)
        self.assertIn("历史工作场景", blocked.json()["detail"])
        async with self.sessions() as session:
            self.assertIsNotNone(await session.get(models.Position, "historical-position"))
            scene = await session.get(models.WorkScenario, "historical-scene")
            self.assertEqual(scene.position_ids, ["historical-position"])

    async def test_delete_blocks_on_each_soft_reference_and_reports_counts(self):
        async with self.sessions() as session:
            session.add(models.OrgUnit(id="guard", name="Guard"))
            session.add_all([
                models.Position(id="pos-guard", name="Guard pos", org_id="guard"),
                models.WorkScenario(id="scene-guard", org_id="guard", key="k", name="Guard scene"),
                models.Project(id="proj-guard", name="Guard project", org_id="guard"),
                models.Repo(id="repo-guard", project_id="proj-guard", name="Guard repo", org_id="guard"),
                models.IdentityProvider(id="idp-guard", key="guard-idp", name="Guard idp", default_org_id="guard"),
            ])
            await session.commit()
        expectations = [
            ("pos-guard", models.Position, "has_positions"),
            ("scene-guard", models.WorkScenario, "has_scenarios"),
            ("proj-guard", models.Project, "has_projects"),
            ("repo-guard", models.Repo, "has_repos"),
            ("idp-guard", models.IdentityProvider, "has_default_org"),
        ]
        for row_id, model, reason in expectations:
            r = await self.request("DELETE", "/orgs/guard", who="super")
            self.assertEqual(r.status_code, 400, r.text)
            self.assertEqual(r.headers["X-Error-Code"], "org.delete." + reason, r.text)
            self.assertIn("1", r.json()["detail"])
            if reason == "has_positions":
                self.assertIn("转移或删除", r.json()["detail"])
            if reason == "has_scenarios":
                self.assertIn("历史工作场景", r.json()["detail"])
                self.assertNotIn("转移或删除", r.json()["detail"])
                self.assertNotIn("工作目录", r.json()["detail"])
            async with self.sessions() as session:
                await session.delete(await session.get(model, row_id))
                await session.commit()
        r = await self.request("DELETE", "/orgs/guard", who="super")
        self.assertEqual(r.status_code, 200, r.text)

    async def test_delete_returns_reconstructable_snapshot(self):
        async with self.sessions() as session:
            session.add(models.OrgUnit(id="empty", name="Empty", parent_id="team", sort=7))
            await session.commit()
        r = await self.request("DELETE", "/orgs/empty", who="super")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["parent_id"], "team")
        self.assertEqual(r.json()["sort"], 7)
        async with self.sessions() as session:
            self.assertIsNone(await session.get(models.OrgUnit, "empty"))

    async def test_project_create_adopts_optional_org_and_update_moves_repos(self):
        r = await self.request("POST", "/projects", who="super",
                               json={"name": "Scoped project", "ownerUserId": "target", "orgId": "outside"})
        self.assertEqual(r.status_code, 200, r.text)
        pid = r.json()["id"]
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Project, pid)).org_id, "outside")
            session.add_all([models.Repo(id="repo-move", project_id=pid, name="R", org_id="outside"),
                             models.Repo(id="repo-legacy", project_id=pid, name="Legacy", org_id=None)])
            await session.commit()
        r = await self.request("PUT", "/projects/" + pid, who="super", json={"orgId": "team"})
        self.assertEqual(r.status_code, 200, r.text)
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Project, pid)).org_id, "team")
            self.assertEqual((await session.get(models.Repo, "repo-move")).org_id, "team")
            # Legacy repos with a NULL org follow the project too (NULL != 'x' is NULL in SQL).
            self.assertEqual((await session.get(models.Repo, "repo-legacy")).org_id, "team")

    async def test_project_create_without_org_keeps_owner_default(self):
        r = await self.request("POST", "/projects", who="super",
                               json={"name": "Legacy project", "ownerUserId": "target"})
        self.assertEqual(r.status_code, 200, r.text)
        pid = r.json()["id"]
        async with self.sessions() as session:
            self.assertEqual((await session.get(models.Project, pid)).org_id, "child")


if __name__ == "__main__":
    unittest.main()
