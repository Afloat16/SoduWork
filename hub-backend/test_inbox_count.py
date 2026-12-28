"""Inbox count uses a scalar query with the same visibility as the item list."""
import os
import unittest
from datetime import datetime, timezone

os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"
os.environ.setdefault("ADMIN_PASS", "isolated-count-fixture")

import httpx
from fastapi import FastAPI, HTTPException
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import models
# Inbox ACL queries reference these tables before any repository model is loaded lazily.
from app import automation_models, repository_issue_models  # noqa: F401
from app.api import clients
from app.db import Base, get_session
from app.deps import current_client
from app.permissions import ALL_KEYS
from app.services import inbox


class InboxCountTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with self.sessions() as session:
            session.add_all([
                models.OrgUnit(id="root", name="Root"),
                models.OrgUnit(id="own", name="Own", parent_id="root"),
                models.OrgUnit(id="child", name="Child", parent_id="own"),
                models.OrgUnit(id="sibling", name="Sibling", parent_id="root"),
                models.User(id="active", username="active", org_id="own", is_active=True),
                models.User(id="inactive", username="inactive", org_id="own", is_active=False),
                models.Client(id="active", user_ref="active"),
                models.Client(id="inactive", user_ref="inactive"),
                models.Client(id="unbound"),
            ])
            await session.flush()
            for name, org, status, owner in [
                ("ancestor", "root", "todo", None), ("own", "own", "doing", None),
                ("descendant", "child", "todo", None), ("outside", "sibling", "todo", None),
                ("done", "own", "done", None), ("assigned", "own", "todo", "active"),
            ]:
                session.add(models.Task(id=name, title=name, note="large-body-" * 1000,
                                        pool_org_id=org, status=status, owner_client_id=owner))
            await session.commit()
        self.statements = []
        event.listen(self.engine.sync_engine, "before_cursor_execute",
                     lambda _c, _cur, sql, _p, _ctx, _many: self.statements.append(sql.lower()))

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def test_inbox_lists_and_badge_match_department_membership_and_task_permissions(self):
        hierarchy = {"ancestor", "own", "descendant"}
        for role, permissions, expected in (
            (None, [], {"own"}),
            ("empty-role", [], {"own"}),
            ("auditor", ["audit.view"], {"own"}),
            ("viewer", ["task.view"], hierarchy),
            ("dispatcher", ["task.dispatch"], hierarchy),
            ("manager", ["user.manage"], hierarchy),
            ("super", ALL_KEYS, hierarchy),
        ):
            with self.subTest(role=role):
                async with self.sessions() as session:
                    user = await session.get(models.User, "active")
                    client = await session.get(models.Client, "active")
                    if role == "super":
                        user.is_super = True
                    elif role is not None:
                        session.add(models.Role(id=role, name=role, permissions=permissions))
                        user.role_id = role
                    await session.flush()

                    desktop = await inbox.list_inbox(session, client)
                    manager = role in {"dispatcher", "manager", "super"}
                    self.assertEqual([m["userId"] for m in desktop["members"]],
                                     ["active"] if manager else [])
                    badge = await inbox.inbox_count(session, client)
                    # Administrative authentication attaches permissions; device requests load the role.
                    user._perms = set(permissions)
                    personal = await inbox.list_for_user(session, user)
                    for result in (desktop, personal):
                        self.assertEqual({row["id"] for row in result["items"]}, expected)
                        self.assertEqual(result["count"], len(expected))
                    self.assertEqual(badge, len(expected))

    async def test_assignee_directory_uses_subtree_and_active_devices(self):
        async with self.sessions() as session:
            user = await session.get(models.User, "active")
            user.is_super = True
            client = await session.get(models.Client, "active")
            client.auth_state = "active"
            for name, org in (("ancestor", "root"), ("outside", "sibling"),
                              ("available", "child"), ("revoked", "child"), ("expired", "child")):
                session.add(models.User(id=name, username=name, org_id=org, is_active=True))
                session.add(models.Client(id=name, user_ref=name,
                                          auth_state="revoked" if name == "revoked" else "active",
                                          revoked_at=datetime.now(timezone.utc) if name == "expired" else None))
            await session.flush()
            data = await inbox.list_inbox(session, client)
            self.assertEqual({m["userId"]: m["hasBox"] for m in data["members"]},
                             {"active": True, "available": True, "revoked": False, "expired": False})

    async def test_older_inbox_reads_only_return_scoped_assignment_metadata(self):
        app = FastAPI()
        app.include_router(clients.router)
        for path in ("/api/v1/team", "/api/v1/team/tasks"):
            self.assertTrue(app.openapi()["paths"][path]["get"]["deprecated"])
        async with self.sessions() as session, httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://isolated"
        ) as api:
            user = await session.get(models.User, "active")
            device = await session.get(models.Client, "active")
            device.auth_state = "active"
            session.add_all([
                models.User(id="outside", username="outside", org_id="sibling", is_active=True),
                models.User(id="member", username="member", org_id="child", is_active=True),
                models.Client(id="member", user_ref="member", auth_state="active"),
            ])
            await session.flush()

            async def db():
                yield session

            app.dependency_overrides[get_session] = db
            app.dependency_overrides[current_client] = lambda: device
            for manager in (False, True):
                user.is_super = manager
                await session.flush()
                self.statements.clear()
                self.assertEqual((await api.get("/api/v1/team")).json(), {"canManage": manager})
                data = (await api.get("/api/v1/team/tasks")).json()
                self.assertEqual(set(data), {"members"})
                self.assertEqual([row["userId"] for row in data["members"]],
                                 ["active", "member"] if manager else [])
                self.assertFalse(any("from task" in sql for sql in self.statements))
                self.assertEqual((await api.get("/api/v1/team/inbox")).json()["members"], data["members"])
            self.assertEqual((await api.post("/api/v1/team/tasks", json={})).status_code, 405)

    async def test_count_does_not_fetch_or_sort_task_payloads(self):
        async with self.sessions() as session:
            client = await session.get(models.Client, "active")
            self.statements.clear()
            self.assertEqual(await inbox.inbox_count(session, client), 1)
            queries = [sql for sql in self.statements if "from task" in sql]
            self.assertEqual(len(queries), 1)
            self.assertIn("count(", queries[0])
            self.assertNotIn("task.note", queries[0])
            self.assertNotIn("order by", queries[0])
            self.assertFalse(any(isinstance(row, models.Task) for row in session.identity_map.values()))

    async def test_inactive_and_unbound_clients_do_not_query_task_rows(self):
        async with self.sessions() as session:
            for name in ("inactive", "unbound"):
                client = await session.get(models.Client, name)
                self.statements.clear()
                self.assertEqual(await inbox.inbox_count(session, client), 0)
                self.assertFalse(any("from task" in sql for sql in self.statements))

    async def test_invalid_priority_is_rejected_before_persistence(self):
        title = "Team inbox task with invalid priority"
        for priority in ("unknown", ["high"], {"level": "high"}, False, None):
            with self.subTest(priority=priority):
                async with self.sessions() as session:
                    with self.assertRaises(HTTPException) as error:
                        await inbox.create_pool_task(session, "own", {"title": title, "priority": priority},
                                                     creator=("active", "Active"))
                self.assertEqual(error.exception.status_code, 400)
                self.assertEqual(error.exception.detail, "优先级不正确")
        async with self.sessions() as session:
            self.assertIsNone(await session.scalar(select(models.Task.id).where(models.Task.title == title)))

    async def test_supported_priorities_and_omitted_priority_are_preserved(self):
        for priority in (None, "low", "normal", "high", "critical"):
            with self.subTest(priority=priority):
                data = {"title": "Team inbox task"}
                if priority is not None:
                    data["priority"] = priority
                async with self.sessions() as session:
                    result = await inbox.create_pool_task(session, "own", data, creator=("active", "Active"))
                    self.assertEqual(result["task"]["priority"], priority or "normal")
                async with self.sessions() as session:
                    task = await session.get(models.Task, result["task"]["id"])
                    self.assertEqual(task.priority, priority or "normal")


if __name__ == "__main__":
    unittest.main()
