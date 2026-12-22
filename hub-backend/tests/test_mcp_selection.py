import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from fastapi import HTTPException
from app.api import mcp_selection as target
from app.services import mcp_servers


class SelectionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = SimpleNamespace(id="device", user_ref="alice", auth_version=1, mcp_servers=[
            {"id": "a", "name": "alpha", "enabled": False, "headers": {"Authorization": "secret"}},
            {"id": "b", "name": "beta", "enabled": False},
            {"id": "legacy", "unknown": "preserve"}], mcp_enabled=["untouched"])
        self.session = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(rowcount=1)),
                                       refresh=AsyncMock(), commit=AsyncMock())
        async def view(session, client):
            return {"company": [{"name": "company"}], "personal": [{"id": "a"}, {"id": "b"}],
                    "enabledCompany": list(client.mcp_enabled)}
        self.patches = [patch.object(target.mcp_servers, "client_view", side_effect=view),
                        patch.object(target.skills, "load_cfg", AsyncMock(return_value={"allowed": ["mcp-tools"]})),
                        patch.object(target.skill_preferences, "enable")]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    async def select(self, *changes):
        return await target.select_mcp_servers({"changes": list(changes)}, self.client, self.session)

    async def test_delta_preserves_secrets_unrelated_rows_and_selections(self):
        await self.select({"kind": "personal", "id": "a", "enabled": True})
        await self.select({"kind": "personal", "id": "b", "enabled": True})
        self.assertTrue(all(r["enabled"] for r in self.client.mcp_servers[:2]))
        self.assertEqual(self.client.mcp_servers[0]["headers"], {"Authorization": "secret"})
        self.assertEqual(self.client.mcp_servers[2], {"id": "legacy", "unknown": "preserve"})
        self.assertEqual(self.client.mcp_enabled, ["untouched"])
        self.assertEqual(self.session.execute.await_count, 2)
        self.session.refresh.assert_awaited_with(self.client)

    async def test_failed_binding_check_stops_before_refresh(self):
        self.session.execute.return_value.rowcount = 0
        with self.assertRaises(HTTPException) as error:
            await self.select({"kind": "personal", "id": "a", "enabled": True})
        self.assertEqual(error.exception.status_code, 401)
        self.session.refresh.assert_not_awaited()
        self.session.commit.assert_not_awaited()

    async def test_missing_connection_rejects_entire_batch(self):
        with self.assertRaises(HTTPException) as error:
            await self.select({"kind": "personal", "id": "a", "enabled": True},
                              {"kind": "personal", "id": "removed", "enabled": True})
        self.assertEqual(error.exception.status_code, 409)
        self.assertFalse(self.client.mcp_servers[0]["enabled"])
        self.session.commit.assert_not_awaited()

    async def test_toggle_company_does_not_overwrite_other_selection(self):
        await self.select({"kind": "company", "id": "company", "enabled": True})
        self.assertEqual(self.client.mcp_enabled, ["company", "untouched"])
        await self.select({"kind": "company", "id": "company", "enabled": False})
        self.assertEqual(self.client.mcp_enabled, ["untouched"])

    async def test_reject_non_boolean_without_mutating(self):
        with self.assertRaises(HTTPException):
            await self.select({"kind": "personal", "id": "a", "enabled": "false"})
        self.session.refresh.assert_not_awaited()

    async def test_admin_policy_remains_authoritative(self):
        with patch.object(target.skills, "load_cfg", AsyncMock(return_value={"allowed": []})):
            result = await self.select({"kind": "personal", "id": "a", "enabled": True})
        self.assertTrue(result["warning"])
        target.skill_preferences.enable.assert_not_called()


class PersonalReadinessTests(unittest.IsolatedAsyncioTestCase):
    def client(self, **changes):
        row = {"id": "personal-feishu", "name": "feishu", "type": "http", "enabled": True,
               "url": "http://127.0.0.1:39231/mcp", "approved": True,
               "approvedTarget": "http://127.0.0.1:39231/mcp", **changes}
        return SimpleNamespace(mcp_servers=[row], mcp_enabled=[])

    async def test_native_personal_connection_matches_dispatch_without_granting_another_device(self):
        with patch.object(mcp_servers, "load", AsyncMock(return_value=[])):
            client = self.client()
            ready = await mcp_servers.readiness(None, ["feishu"], client=client)
            self.assertTrue(ready["ok"])
            _, payload = await mcp_servers.runtime_for_dispatch(None, ["feishu"], client=client, materialize=False)
            self.assertEqual(set(payload["servers"]), {"feishu"})
            other = SimpleNamespace(mcp_servers=[], mcp_enabled=[])
            self.assertFalse((await mcp_servers.readiness(None, ["feishu"], client=other))["ok"])
            self.assertFalse((await mcp_servers.readiness(None, ["feishu"]))["ok"],
                             "Company workflow readiness cannot consume a device credential")

    async def test_disabled_unapproved_or_changed_target_is_not_ready(self):
        with patch.object(mcp_servers, "load", AsyncMock(return_value=[])):
            for changes in ({"enabled": False}, {"approved": False}, {"url": "https://changed.invalid/mcp"}):
                client = self.client(**changes)
                self.assertFalse((await mcp_servers.readiness(None, ["feishu"], client=client))["ok"])
                with self.assertRaises(ValueError):
                    await mcp_servers.runtime_for_dispatch(None, ["feishu"], client=client, materialize=False)

    async def test_company_opt_in_and_same_name_precedence_match_dispatch(self):
        company = {"id": "company-feishu", "name": "feishu", "type": "http", "enabled": True,
                   "url": "https://company.invalid/mcp"}
        with patch.object(mcp_servers, "load", AsyncMock(return_value=[company])):
            client = SimpleNamespace(mcp_servers=[], mcp_enabled=[])
            self.assertFalse((await mcp_servers.readiness(None, ["feishu"], client=client))["ok"])
            client = self.client()
            client.mcp_enabled = ["feishu"]
            self.assertTrue((await mcp_servers.readiness(None, ["feishu"], client=client))["ok"])
            _, payload = await mcp_servers.runtime_for_dispatch(None, ["feishu"], client=client, materialize=False)
            self.assertEqual(payload["servers"]["feishu"]["url"], company["url"])
