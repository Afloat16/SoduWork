"""Exercise the managed grant sweeper with real encrypted records and isolated Hub transactions."""
import unittest
from unittest.mock import patch

from sqlalchemy import select

import test_managed_bindings as fixtures
from app.models import AppSetting
from app.services import connector_oauth as oauth, managed_grant_cleanup as cleanup


class ManagedGrantCleanup(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = fixtures.ResourceBindings.asyncSetUp
    asyncTearDown = fixtures.ResourceBindings.asyncTearDown
    req = fixtures.ResourceBindings.req
    publish = fixtures.ResourceBindings.publish
    providers = fixtures.ResourceBindings.providers
    begin = fixtures.ResourceBindings.begin
    callback = fixtures.ResourceBindings.callback
    status = fixtures.ResourceBindings.status
    instance = fixtures.ResourceBindings.instance

    async def keys(self):
        async with self.sessions() as session:
            return set(await session.scalars(select(AppSetting.key).where(
                AppSetting.key.startswith(oauth.PREFIX, autoescape=True))))

    async def save(self, item):
        response = await self.req("POST", "/mcp-servers/upsert", "alice", json={"server": item})
        self.assertEqual(response.status_code, 200, response.text)

    async def test_only_abandoned_managed_grants_expire_across_pages(self):
        active = await self.instance("active")
        disabled = await self.instance("disabled")
        await self.save(active)
        await self.save({**disabled, "enabled": False})
        await self.begin("abandoned")
        legacy = oauth.PREFIX + "attempt_" + "x" * 32
        unreadable = oauth.PREFIX + "token_" + "y" * 32
        async with self.sessions() as session:
            session.add(AppSetting(key=legacy, value=oauth.pack(
                {"provider": "google-drive", "clientId": "device-alice", "expiresAt": 1})))
            session.add(AppSetting(key=unreadable, value="unreadable"))
            await session.commit()
        before = await self.keys()
        await cleanup.sweep_once(self.sessions)
        self.assertEqual(await self.keys(), before)
        with patch.object(cleanup, "_BATCH", 2), patch.object(oauth, "now", return_value=oauth.now() + 1200):
            await cleanup.sweep_once(self.sessions)
        saved = {oauth.PREFIX + "token_" + item["oauth"]["connectionId"] for item in (active, disabled)}
        self.assertEqual(await self.keys(), saved | {legacy, unreadable})
        self.revoked.assert_not_awaited()

    async def test_pending_and_connected_expiration_revokes_only_after_local_commit(self):
        fixtures.ResourceBindings.use_api(self)
        await self.begin("pending")
        item = await self.instance("abandoned")
        key = oauth.PREFIX + "token_" + item["oauth"]["connectionId"]
        observed = []

        async def unavailable(*_):
            observed.append(key in await self.keys())
            raise OSError("offline")

        self.revoked.side_effect = unavailable
        with patch.object(oauth, "now", return_value=oauth.now() + 1200):
            await cleanup.sweep_once(self.sessions)
            await cleanup.sweep_once(self.sessions)
        self.assertEqual(observed, [False])
        self.assertFalse(await self.keys())

    async def test_save_and_record_change_between_scan_and_lock_are_preserved(self):
        first, second = await self.instance("saved"), await self.instance("changed")
        changed = oauth.PREFIX + "token_" + second["oauth"]["connectionId"]
        original = cleanup._discard
        entered = False

        async def race(sessions, snapshot, owner):
            nonlocal entered
            if owner and not entered:
                entered = True
                # Simulate a previously started save winning the device lock.
                with patch.object(oauth, "now", return_value=now):
                    await self.save(first)
                async with sessions() as session:
                    row = await session.get(AppSetting, changed)
                    row.value = oauth.pack({**oauth.unpack(row), "activationDeadline": now + 3600})
                    await session.commit()
            await original(sessions, snapshot, owner)

        now = oauth.now()
        with patch.object(cleanup, "_discard", race), patch.object(oauth, "now", return_value=now + 1200):
            await cleanup.sweep_once(self.sessions)
        self.assertTrue(entered)
        self.assertEqual(await self.keys(), {changed, oauth.PREFIX + "token_" + first["oauth"]["connectionId"]})
        self.revoked.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
