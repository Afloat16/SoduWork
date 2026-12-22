"""Real HTTP/SQLite checks for the inbox claim permission boundary (Refs #931)."""
import asyncio
import os
import sqlite3
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("AUTH_SECRET", "isolated-inbox-claim-permission-test-key")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")

from fastapi import Request
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import admin, clients
from app.automation_models import ScmRepository, WorkflowRun
from app.deps import current_user
from app.models import Client, Task, TaskEvent, User
from app.repository_issue_models import RepositoryIssueLink, RepositoryIssueMember, RepositoryIssueSync
from app.services import inbox
import test_unified_requirements as fixtures


class InboxClaimPermissionTests(unittest.IsolatedAsyncioTestCase):
    """Team-pool writes through the administration API require dispatch permission."""

    asyncTearDown = fixtures.UnifiedRequirementTests.asyncTearDown
    call = fixtures.UnifiedRequirementTests.call

    async def asyncSetUp(self):
        await fixtures.UnifiedRequirementTests.asyncSetUp(self)
        self.app.include_router(admin.router)
        self.app.include_router(clients.router)
        self.admin_permissions = set()
        async with self.sessions.begin() as session:
            session.add(Task(id="pool-task", title="Team work", status="todo", pool_org_id="company"))

        async def administrator(request: Request):
            async with self.sessions() as session:
                user = await session.get(User, request.headers.get("X-Test-Identity", "owner"))
                user._perms = set(self.admin_permissions)
                return user
        self.app.dependency_overrides[current_user] = administrator

    async def test_zero_permission_account_cannot_claim_inbox_task(self):
        for who in ("owner", "peer", "outsider"):
            with self.subTest(who=who):
                response = await self.call("POST", "admin/me/inbox/some-task/claim", who, json={})
                self.assertEqual(response.status_code, 403, response.text)
                self.assertIn("权限", response.text)

    async def test_task_view_is_read_only(self):
        self.admin_permissions = {"task.view"}
        response = await self.call("POST", "admin/me/inbox/some-task/claim", "owner", json={})
        self.assertEqual(response.status_code, 403, response.text)

    async def test_dispatcher_can_claim_in_scope_for_their_own_device(self):
        self.admin_permissions = {"task.dispatch"}
        response = await self.call("POST", "admin/me/inbox/pool-task/claim", "owner", json={})
        self.assertEqual(response.status_code, 200, response.text)
        async with self.sessions() as session:
            task = await session.get(Task, "pool-task")
            self.assertEqual((task.owner_user_id, task.owner_client_id), ("owner", "owner"))
            self.assertIsNone(task.pool_org_id)

    async def test_desktop_team_claim_keeps_ordinary_member_access(self):
        response = await self.call("POST", "team/inbox/pool-task/claim", "peer", json={})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["task"]["ownerClientId"], "peer")
        await self.assert_claim("pool-task", "peer", True)
        async with self.sessions.begin() as session:
            (await session.get(User, "peer")).display_name = "Renamed after claiming"
            self.clients["another"] = Client(id="another", user_ref="peer", auth_state="active")
            session.add(self.clients["another"])
        await self.assert_claim("pool-task", "peer", True)
        await self.assert_claim("pool-task", "another", False)

    async def test_competing_claims_and_assignments_have_only_one_winner(self):
        # File SQLite gives concurrent HTTP requests independent transactions
        # with the same write-lock behavior as a locally hosted Hub.
        database = Path(self.temp.name) / "claims.db"
        with closing(sqlite3.connect(database)) as target:
            self._schema_anchor.backup(target)
        await self.engine.dispose()
        self.engine = create_async_engine("sqlite+aiosqlite:///" + database.as_posix())
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.sessions.begin() as session:
            (await session.get(User, "owner")).is_super = True

        take = inbox._take
        for first, second in (("claim", "claim"), ("claim", "assign"), ("assign", "claim"), ("assign", "assign")):
            tid = f"{first}-{second}"
            async with self.sessions.begin() as session:
                session.add(Task(id=tid, title="Team work", status="todo", pool_org_id="company"))
            reached, competing_write = asyncio.Event(), asyncio.Event()

            async def pause_first(*args, **kwargs):
                if not reached.is_set():
                    reached.set()
                    await asyncio.wait_for(competing_write.wait(), 5)
                return await take(*args, **kwargs)

            def writing(conn, cursor, statement, parameters, context, executemany):
                if reached.is_set() and context.isupdate:
                    competing_write.set()

            async def submit(action, target):
                return await self.call("POST", f"team/inbox/{tid}/{action}",
                                       "owner" if action == "assign" else target,
                                       json={"userId": target} if action == "assign" else {})

            event.listen(self.engine.sync_engine, "before_cursor_execute", writing)
            try:
                with patch.object(inbox, "_take", pause_first):
                    winner = asyncio.create_task(submit(first, "owner"))
                    await asyncio.wait_for(reached.wait(), 5)
                    a, b = await asyncio.gather(winner, submit(second, "peer"))
            finally:
                event.remove(self.engine.sync_engine, "before_cursor_execute", writing)
            self.assertEqual((a.status_code, b.status_code), (200, 409), (a.text, b.text))
            async with self.sessions() as session:
                task = await session.get(Task, tid)
                self.assertEqual((task.owner_user_id, task.owner_client_id, task.assignee_user_id),
                                 ("owner", "owner", "owner"))
                events = await session.scalars(select(TaskEvent.kind).where(
                    TaskEvent.task_id == tid, TaskEvent.kind.in_(("claim", "assign"))))
                self.assertEqual(list(events), [first])

    async def assert_claim(self, tid, who, expected):
        listing = await self.call("GET", "tasks", who)
        detail = await self.call("GET", f"tasks/{tid}", who)
        self.assertEqual(listing.status_code, 200, listing.text)
        self.assertEqual(detail.status_code, 200, detail.text)
        row = next(item for item in listing.json() if item["id"] == tid)
        self.assertIs(row.get("claimedByMe"), expected)
        self.assertIs(detail.json().get("claimedByMe"), expected)

    async def test_save_receipt_and_notification_preserve_a_verified_claim(self):
        from app.services import task_notifications

        claim = await self.call("POST", "team/inbox/pool-task/claim", "peer", json={})
        self.assertEqual(claim.status_code, 200, claim.text)
        await self.assert_claim("pool-task", "peer", True)
        async with self.sessions.begin() as session:
            self.clients["another"] = Client(id="another", user_ref="peer", auth_state="active")
            session.add(self.clients["another"])
        self.published.reset_mock()
        saved = await self.call("PATCH", "tasks/pool-task", "peer", json={"title": "Edited"})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertIs(saved.json()["projectionPending"], True)
        self.assertIs(saved.json()["claimedByMe"], True)
        self.published.assert_not_awaited()

        self.assertTrue(await task_notifications.run_once(self.sessions))
        updates = {call.args[0]: call.args[1]["task"] for call in self.published.await_args_list
                   if call.args[1].get("type") == "task.updated"}
        self.assertEqual(updates["peer"]["title"], "Edited")
        self.assertIs(updates["peer"]["claimedByMe"], True)
        self.assertIs(updates["another"]["claimedByMe"], False)
        await self.assert_claim("pool-task", "peer", True)
        await self.assert_claim("pool-task", "another", False)

    async def test_owner_clearing_then_self_assigning_does_not_revive_the_claim(self):
        response = await self.call("POST", "team/inbox/pool-task/claim", "peer", json={})
        self.assertEqual(response.status_code, 200, response.text)
        response = await self.call("PATCH", "tasks/pool-task", "peer", json={"title": "Still claimed"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIs(response.json().get("claimedByMe"), True)
        for assignee in (None, "peer"):
            response = await self.call("PATCH", "tasks/pool-task", "peer", json={"assigneeUserId": assignee})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertIs(response.json()["claimedByMe"], False)
        await self.assert_claim("pool-task", "peer", False)

    async def test_claim_projection_uses_latest_ownership_event_in_one_batch(self):
        at = datetime.now(timezone.utc)
        cases = {
            "assigned-only": [],
            "legacy-pool": ["claim", "comment"],
            "returned": ["claim", "release"],
            "assigned-back": ["claim", "assign"],
            "transferred-back": ["claim", "reassign"],
            "reclaimed": ["claim", "release", "claim"],
            "handoff": ["claim", "task.handoff"],
            "wrong-actor": ["claim"],
            "prepare-only": ["claim"],
            "other-device": ["claim"],
            "other-account": ["claim"],
            "workflow": ["claim"],
        }
        async with self.sessions.begin() as session:
            for tid, kinds in cases.items():
                session.add(Task(id=tid, title=tid, owner_client_id="owner", owner_user_id="owner",
                                 assignee_user_id="owner", status="todo", triage_stage="ready"))
                for index, kind in enumerate(kinds):
                    detail = {
                        "prepare-only": {"source": "requirement-assignee", "to": "owner"},
                        "other-device": {"userId": "owner", "clientId": "another"},
                        "other-account": {"userId": "another", "clientId": "owner"},
                    }.get(tid, {})
                    session.add(TaskEvent(task_id=tid, kind=kind, detail=detail,
                        actor="peer" if tid == "wrong-actor" else "owner", at=at + timedelta(seconds=index)))
            session.add(WorkflowRun(task_id="workflow", plugin_id="test", plugin_version_id="v1", state="failed"))
        queries = []
        def record_query(conn, cursor, statement, parameters, context, executemany):
            if "task_event" in statement and "claim" in parameters:
                queries.append(statement)
        event.listen(self.engine.sync_engine, "before_cursor_execute", record_query)
        try:
            response = await self.call("GET", "tasks", "owner")
        finally:
            event.remove(self.engine.sync_engine, "before_cursor_execute", record_query)
        self.assertEqual(response.status_code, 200, response.text)
        rows = {item["id"]: item for item in response.json()}
        for tid in cases:
            self.assertIs(rows[tid].get("claimedByMe"), tid in {"legacy-pool", "reclaimed"}, tid)
        self.assertEqual(len(queries), 1)

    async def test_repository_member_can_claim_without_admin_permissions_or_department(self):
        async with self.sessions.begin() as session:
            member = await session.get(User, "owner")
            member.org_id = None
            session.add_all([
                ScmRepository(id="catalog", integration_id="gitlab", provider="gitlab",
                              external_id="149", full_name="fixture/repo"),
                RepositoryIssueSync(catalog_id="catalog", enabled=True),
                RepositoryIssueMember(catalog_id="catalog", external_user_id="scm-member",
                                      username="scm-member", user_id=member.id, active=True),
                Task(id="repo-task", title="Repository work", origin="gitlab_issue",
                     status="todo", triage_stage="ready"),
                RepositoryIssueLink(id="link", catalog_id="catalog", issue_id="1001", issue_iid=1,
                                    task_id="repo-task", issue_url="https://example.invalid/issues/1"),
            ])
        response = await self.call("POST", "admin/me/inbox/repo-task/claim", "owner", json={})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["task"]["ownerClientId"], "owner")
        await self.assert_claim("repo-task", "owner", True)
        async with self.sessions.begin() as session:
            # Self-claims made before the bot shipped carried just the source and actor.
            claim = await session.scalar(select(TaskEvent).where(TaskEvent.task_id == "repo-task",
                                                                TaskEvent.kind == "claim"))
            claim.detail = {"source": "repository_issue"}
        await self.assert_claim("repo-task", "owner", True)
        async with self.sessions.begin() as session:
            (await session.get(RepositoryIssueLink, "link")).started_at = datetime.now(timezone.utc)
        await self.assert_claim("repo-task", "owner", False)
        async with self.sessions.begin() as session:
            (await session.get(RepositoryIssueLink, "link")).started_at = None
            session.add(WorkflowRun(task_id="repo-task", plugin_id="test", plugin_version_id="v1", state="failed"))
        await self.assert_claim("repo-task", "owner", False)


if __name__ == "__main__":
    unittest.main()
