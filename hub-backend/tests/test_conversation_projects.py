"""Project membership follows account identities without copying chat content."""
import asyncio
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

import httpx
from app.account_conversation_models import AccountConversation, ConversationProject
from app.api import conversation_projects
from app.conversation_handoff_models import ConversationHandoff
from app.db import Base, get_session
from app.deps import current_client
from app.models import Client, Task
from app.services import client_domain_events
from fastapi import FastAPI, Request
from sqlalchemy import URL
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine


class _ConversationProjectsTestCase(unittest.IsolatedAsyncioTestCase):
    def database_url(self):
        return "sqlite+aiosqlite:///:memory:"

    async def asyncSetUp(self):
        await client_domain_events.stop()
        self.engine = create_async_engine(self.database_url())
        self.addAsyncCleanup(self.engine.dispose)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as connection:
            await connection.run_sync(lambda c: Base.metadata.create_all(c, tables=[
                AccountConversation.__table__, ConversationProject.__table__, Client.__table__, Task.__table__, ConversationHandoff.__table__]))
        async with self.sessions() as session:
            session.add_all([Client(id="pc", user_ref="alice", auth_state="active"),
                             Client(id="phone", user_ref="alice", auth_state="active"),
                             Client(id="other", user_ref="bob", auth_state="active")])
            await session.flush()
            session.add_all([Task(id=identity, owner_client_id="pc", owner_user_id="alice", origin="cloud-conversation")
                             for identity in ("one", "task-two")])
            session.add_all([Task(id="local-task", owner_client_id="pc", owner_user_id="alice", origin="local"),
                             Task(id="foreign-cloud", owner_client_id="other", owner_user_id="bob", origin="cloud-conversation")])
            await session.commit()
        app = FastAPI()
        app.include_router(conversation_projects.router)

        async def session():
            async with self.sessions() as value:
                yield value

        async def client(request: Request):
            return Client(id=request.headers.get("device", "pc"),
                          user_ref=request.headers.get("owner", "alice"))

        app.dependency_overrides[get_session] = session
        app.dependency_overrides[current_client] = client
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")

    async def asyncTearDown(self):
        await client_domain_events.stop()
        await self.http.aclose()


class ConversationProjectsTests(_ConversationProjectsTestCase):
    async def test_committed_edits_wake_only_owner_devices_and_conflicts_do_not_publish(self):
        with patch("app.services.native_discovery.wake", new_callable=AsyncMock) as wake:
            response = await self.http.put("/api/v1/conversation-projects/project-one",
                                           json={"name": "One", "revision": 0, "chatIds": ["cloud-task:one"]})
            self.assertEqual(response.status_code, 200)
            wake.assert_not_awaited()
            await client_domain_events.flush_for_test(self.sessions)
            self.assertEqual(set(response.json()), {"id", "name", "revision", "deleted", "chatIds"})
            self.assertEqual({tuple(call.args) for call in wake.await_args_list},
                             {("pc", "alice", "conversation-projects"),
                              ("phone", "alice", "conversation-projects")})
            wake.reset_mock()
            conflict = await self.http.put("/api/v1/conversation-projects/project-one",
                                           json={"name": "Conflict", "revision": 0})
            self.assertEqual(conflict.status_code, 409)
            await client_domain_events.flush_for_test(self.sessions)
            wake.assert_not_awaited()

    async def test_failed_push_does_not_change_committed_write_response(self):
        with patch("app.services.native_discovery.wake", new_callable=AsyncMock, side_effect=OSError("offline")):
            response = await self.http.put("/api/v1/conversation-projects/project-one",
                                           json={"name": "Saved", "revision": 0, "chatIds": ["cloud-task:one"]})
            await client_domain_events.flush_for_test(self.sessions)
        self.assertEqual(response.status_code, 200)
        rows = (await self.http.get("/api/v1/conversation-projects")).json()["items"]
        self.assertEqual(rows[0]["name"], "Saved")

    async def save(self, body, **headers):
        return await self.http.put("/api/v1/conversation-projects/project-one", json=body, headers=headers)

    async def directory(self, **headers):
        return (await self.http.get("/api/v1/conversation-projects", headers=headers)).json()["items"]

    async def batch_fixture(self):
        url = "/api/v1/conversation-projects"
        for project, name, task in (("project-one", "Source", "one"), ("project-two", "Destination", "task-two")):
            made = await self.http.put(
                f"{url}/{project}", json={"name": name, "revision": 0, "chatIds": [f"cloud-task:{task}"]},
            )
            self.assertEqual(made.status_code, 200, made.text)
        snapshot = await self.http.get(url)
        self.assertEqual(snapshot.status_code, 200, snapshot.text)
        before = snapshot.json()
        return url, before, {
            "directoryRevision": before["directoryRevision"],
            "edits": [
                {"id": "project-one", "name": "Source", "revision": 1, "chatIds": []},
                {"id": "project-two", "name": "Destination", "revision": 1,
                 "chatIds": ["task:one", "cloud-task:task-two"]},
            ],
        }

    async def test_batch_moves_cloud_member_and_tombstones_source(self):
        url, _, batch = await self.batch_fixture()
        saved = await self.http.post(f"{url}/batch", json=batch, headers={"device": "phone"})
        self.assertEqual(saved.status_code, 200, saved.text)
        expected = [
            {"id": "project-one", "name": "", "revision": 2, "deleted": True, "chatIds": []},
            {"id": "project-two", "name": "Destination", "revision": 2, "deleted": False,
             "chatIds": ["cloud-task:one", "cloud-task:task-two"]},
        ]
        self.assertEqual(saved.json()["items"], expected)
        self.assertEqual(await self.directory(), expected)

    async def test_stale_batch_row_rolls_back_other_edits_without_notifications(self):
        url, before, batch = await self.batch_fixture()
        batch["edits"][1]["revision"] = 0
        await client_domain_events.flush_for_test(self.sessions)
        with patch("app.services.native_discovery.wake", new_callable=AsyncMock) as wake:
            stale = await self.http.post(f"{url}/batch", json=batch)
            self.assertEqual(stale.status_code, 409, stale.text)
            await client_domain_events.flush_for_test(self.sessions)
            wake.assert_not_awaited()
        after = await self.http.get(url)
        self.assertEqual(after.status_code, 200, after.text)
        self.assertEqual(after.json(), before)

    async def test_batch_rejects_foreign_cloud_member_without_mutating_other_edits(self):
        url, before, batch = await self.batch_fixture()
        batch["edits"][1]["chatIds"].append("cloud-task:foreign-cloud")
        rejected = await self.http.post(f"{url}/batch", json=batch)
        self.assertEqual(rejected.status_code, 404, rejected.text)
        after = await self.http.get(url)
        self.assertEqual(after.status_code, 200, after.text)
        self.assertEqual(after.json(), before)

    async def test_batch_persists_all_101_cloud_project_creations(self):
        url = "/api/v1/conversation-projects"
        snapshot = await self.http.get(url)
        self.assertEqual(snapshot.status_code, 200, snapshot.text)
        edits = [{"id": f"project-{index:03d}", "name": f"Project {index}", "revision": 0,
                  "chatIds": ["task:one"]} for index in range(101)]
        expected = [{"id": edit["id"], "name": edit["name"], "revision": 1, "deleted": False,
                     "chatIds": ["cloud-task:one"]} for edit in edits]

        saved = await self.http.post(f"{url}/batch", json={
            "directoryRevision": snapshot.json()["directoryRevision"], "edits": edits,
        })
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertCountEqual(saved.json()["items"], expected)
        self.assertCountEqual(await self.directory(), expected)

    async def seed_legacy(self, members):
        async with self.sessions() as session:
            session.add(ConversationProject(owner_user_id="alice", id="project-one", name="Legacy",
                                            revision=1, members=json.dumps(members)))
            await session.commit()

    async def test_native_only_legacy_group_is_not_discovered_on_other_devices(self):
        await self.seed_legacy([{"client": "pc", "session": "native"}])
        self.assertEqual(await self.directory(device="phone"), [])
        self.assertEqual(await self.directory(), [])
        async with self.sessions() as session:
            row = await session.get(ConversationProject, ("alice", "project-one"))
            self.assertEqual(json.loads(row.members), [{"client": "pc", "session": "native"}])

    async def test_revision_conflicts_and_explicit_tombstones_do_not_overwrite(self):
        await self.save({"name": "Original", "revision": 0, "chatIds": ["cloud-task:one"]})
        conflict = await self.save({"name": "Stale", "revision": 0, "chatIds": ["cloud-task:one"]}, device="phone")
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual((await self.directory())[0]["name"], "Original")
        deleted = await self.save({"name": "Original", "revision": 1, "deleted": True})
        self.assertTrue(deleted.json()["deleted"])
        self.assertEqual(deleted.json()["revision"], 2)
        self.assertEqual((await self.directory(device="phone"))[0]["revision"], 2)

    async def test_another_account_cannot_read_cloud_groups_or_publish_native_aliases(self):
        await self.save({"name": "Private", "revision": 0, "chatIds": ["cloud-task:one"]})
        self.assertEqual(await self.directory(owner="bob"), [])
        for native in ("native", "account:private", "member:eyJjbGllbnQiOiJwYyJ9"):
            response = await self.save({"name": "Other", "revision": 0, "chatIds": [native]}, owner="bob")
            self.assertEqual(response.status_code, 422)
        self.assertEqual(await self.directory(owner="bob"), [])

    async def test_hidden_legacy_members_survive_cloud_membership_edits_without_leaking(self):
        old = {"client": "pc", "session": "native"}
        await self.seed_legacy([old, {"client": "", "session": "cloud-task:one"}])
        phone = (await self.directory(device="phone"))[0]
        self.assertEqual(phone["chatIds"], ["cloud-task:one"])
        changed = await self.save({"name": "Project", "revision": 1,
                                   "chatIds": ["task:task-two"]}, device="phone")
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json()["chatIds"], ["cloud-task:task-two"])
        async with self.sessions() as session:
            row = await session.get(ConversationProject, ("alice", "project-one"))
            self.assertEqual(json.loads(row.members), [{"client": "", "session": "cloud-task:task-two"}, old])
        self.assertEqual((await self.directory())[0]["chatIds"], ["cloud-task:task-two"])
        removed = await self.save({"name": "Project", "revision": 2, "chatIds": []}, device="phone")
        self.assertEqual(removed.status_code, 200)
        tombstone = (await self.directory(device="phone"))[0]
        self.assertTrue(tombstone["deleted"])
        self.assertEqual(tombstone["name"], "")
        self.assertEqual(tombstone["chatIds"], [])
        async with self.sessions() as session:
            row = await session.get(ConversationProject, ("alice", "project-one"))
            self.assertEqual(json.loads(row.members), [old])

    async def test_empty_native_and_forged_cloud_groups_cannot_be_published(self):
        for chat_ids, status in (([], 422), (["native"], 422), (["task:local-task"], 404),
                                 (["cloud-task:local-task"], 404), (["cloud-task:foreign-cloud"], 404),
                                 (["cloud-task:missing"], 404)):
            with self.subTest(chat_ids=chat_ids):
                response = await self.save({"name": "Private", "revision": 0, "chatIds": chat_ids})
                self.assertEqual(response.status_code, status, response.text)
                self.assertEqual(await self.directory(), [])

    async def test_only_committed_owned_handoffs_join_shared_cloud_projects(self):
        async with self.sessions() as session:
            for identity, phase, owner in (("committed", "committed", "alice"),
                                           ("prepared", "prepared", "alice"),
                                           ("forged-owner", "committed", "bob")):
                session.add(Task(id=identity, owner_client_id="pc", origin="conversation-handoff"))
                session.add(ConversationHandoff(id=identity, task_id=identity, owner_client_id="pc",
                    owner_user_id=owner, transfer_id=identity, phase=phase))
            session.add(Task(id="missing-handoff", owner_client_id="pc", origin="conversation-handoff"))
            await session.commit()
        for identity in ("prepared", "forged-owner", "missing-handoff"):
            response = await self.save({"name": "Project", "revision": 0,
                                        "chatIds": ["cloud-task:" + identity]})
            self.assertEqual(response.status_code, 404)
        response = await self.save({"name": "Project", "revision": 0,
                                    "chatIds": ["cloud-task:committed"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((await self.directory(device="phone"))[0]["chatIds"], ["cloud-task:committed"])


class ConversationProjectConcurrencyTests(_ConversationProjectsTestCase):
    def database_url(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return URL.create("sqlite+aiosqlite", database=str(Path(directory.name) / "projects.sqlite"))

    async def test_concurrent_batches_cannot_assign_the_same_member_to_disjoint_projects(self):
        url = "/api/v1/conversation-projects"
        for project in ("one", "two"):
            made = await self.http.put(
                f"{url}/project-{project}", json={"name": project, "revision": 0,
                                                "chatIds": ["cloud-task:task-two"]},
            )
            self.assertEqual(made.status_code, 200, made.text)
        snapshot = await self.http.get(url)
        self.assertEqual(snapshot.status_code, 200, snapshot.text)
        revision = snapshot.json()["directoryRevision"]

        def assign(project):
            return {"directoryRevision": revision, "edits": [
                {"id": f"project-{project}", "name": project, "revision": 1,
                 "chatIds": ["task:one", "cloud-task:task-two"]},
            ]}

        first, second = await asyncio.gather(
            self.http.post(f"{url}/batch", json=assign("one"), headers={"device": "pc"}),
            self.http.post(f"{url}/batch", json=assign("two"), headers={"device": "phone"}),
        )
        self.assertCountEqual([first.status_code, second.status_code], [200, 409],
                              f"{first.text}\n{second.text}")
        readback = await self.http.get(url)
        self.assertEqual(readback.status_code, 200, readback.text)
        items = {item["id"]: item for item in readback.json()["items"]}
        winner, loser = ("one", "two") if first.status_code == 200 else ("two", "one")
        self.assertEqual(items[f"project-{winner}"]["chatIds"], ["cloud-task:one", "cloud-task:task-two"])
        self.assertEqual(items[f"project-{loser}"]["chatIds"], ["cloud-task:task-two"])
        self.assertEqual(items[f"project-{loser}"]["revision"], 1)
