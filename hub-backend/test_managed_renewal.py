"""Managed read renewal with isolated Hub sessions and synthetic providers only."""
import asyncio
from unittest.mock import patch
from urllib.error import HTTPError

import httpx

from app import models
from app.services import (connector_oauth as oauth, managed_bindings as policies, managed_grant_cleanup as cleanup,
                          managed_grants as grants, managed_oauth as protocol, mcp_http)
from test_managed_bindings import ResourceFixture


def denied(status=401):
    return mcp_http.AuthorizationRejected("private provider detail", status=status)


class ManagedRenewal(ResourceFixture):
    async def connect_mcp(self):
        self.item.pop("personalHeader")
        self.item.update(flow="authorizationCodePkce", issuerRef="company", clientId="public-app", scopes=["items.read"])
        self.publish()
        claims = await self.connect()
        self.exchange.reset_mock()
        self.discovery.reset_mock()
        return claims

    async def saved(self):
        return (await self.req("GET", "/mcp-servers", "alice")).json()["personal"][0]

    async def test_mcp_refresh_rechecks_catalog_and_rotates_grant(self):
        claims = await self.connect_mcp()
        self.exchange.return_value.update(access_token="renewed-access", refresh_token="renewed-refresh")
        self.invoked.side_effect = [denied(), "approved content"]
        result = await self.call(claims, page=1)
        self.assertEqual(result["result"], "approved content")
        self.assertEqual(self.discovery.call_count, 2)
        self.exchange.assert_awaited_once()
        self.assertEqual(self.exchange.call_args.args[2]["refresh_token"], "synthetic-refresh")
        for invocation, token in zip(self.invoked.call_args_list, ["synthetic-access", "renewed-access"], strict=True):
            self.assertEqual(invocation.args[0]["headers"], {"X-Company": "fixture-app-key", "Authorization": "Bearer " + token})
            self.assertEqual(invocation.args[2], {"owner": "staff-id", "page": 1})
        self.invoked.side_effect = None
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            await self.call(claims)
        self.assertEqual(self.exchange.call_args.args[2]["refresh_token"], "renewed-refresh")

    async def test_catalog_probe_refreshes_once_but_never_replays_forbidden(self):
        await self.connect_mcp()
        row = await self.saved()
        self.discovery.side_effect = [denied(), self.discovery.return_value, denied(403)]
        probe = await self.req("POST", "/mcp-servers/probe", "alice", json=row)
        self.assertTrue(probe.json()["ok"], probe.text)
        probe = await self.req("POST", "/mcp-servers/probe", "alice", json=row)
        self.assertEqual(probe.json()["connectionState"], "error")
        self.assertEqual(self.discovery.call_count, 3)
        self.exchange.assert_awaited_once()

    async def test_expired_identity_renews_before_read(self):
        claims = await self.connect_mcp()
        self.exchange.return_value.update(access_token="new-access")
        with patch.object(protocol, "get_json", side_effect=[oauth.Unauthorized("denied"), {"id": self.account}]):
            await self.call(claims)
        self.exchange.assert_awaited_once()
        self.invoked.assert_called_once()
        self.assertEqual(self.invoked.call_args.args[0]["headers"]["Authorization"], "Bearer new-access")

    async def test_denial_after_refresh_requires_original_account(self):
        claims = await self.connect_mcp()
        row = await self.saved()
        self.invoked.side_effect = denied()
        with self.assertRaises(grants.ReauthorizationRequired) as error:
            await self.call(claims)
        self.assertEqual(error.exception.connector_id, row["id"])
        self.assertEqual(error.exception.connection_id, row["oauth"]["connectionId"])
        self.assertNotIn("private provider", str(error.exception))
        with self.assertRaises(grants.ReauthorizationRequired):
            await self.call(claims)
        self.exchange.assert_awaited_once()
        self.assertEqual(self.invoked.call_count, 2)
        probe = await self.req("POST", "/mcp-servers/probe", "alice", json=row)
        self.assertEqual(probe.json()["connectionState"], "needs_auth")
        self.assertFalse(probe.json().get("requiresNewConnection"))
        self.account = "other-staff"
        self.assertEqual((await self.callback(await self.begin()))["state"], "account_changed")
        self.account = "staff-id"
        replacement = await self.instance()
        self.assertNotEqual(replacement["oauth"], row["oauth"])
        reply = await self.req("POST", "/mcp-servers/upsert", "alice", json={"server": replacement, "original": row})
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual((await self.saved())["oauth"], replacement["oauth"])

    async def test_missing_refresh_token_never_resubmits_the_read(self):
        self.exchange.return_value.pop("refresh_token")
        claims = await self.connect_mcp()
        self.invoked.side_effect = denied()
        with self.assertRaises(grants.ReauthorizationRequired):
            await self.call(claims)
        self.invoked.assert_called_once()
        self.exchange.assert_not_called()

    async def test_no_retry_on_403_transport_failure_or_untrusted_identity(self):
        claims = await self.connect_mcp()
        self.invoked.side_effect = [denied(403), "approved content", TimeoutError()]
        with self.assertRaises(ValueError):
            await self.call(claims)
        await self.call(claims)
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.account = "wrong-subject"
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.assertEqual(self.invoked.call_count, 3)
        self.exchange.assert_not_called()

    async def test_renewal_revalidates_account(self):
        claims = await self.connect_mcp()
        self.invoked.side_effect = denied()
        with patch.object(protocol, "get_json", side_effect=[{"id": "staff-id"}, {"id": "other-staff"}]):
            with self.assertRaises(ValueError):
                await self.call(claims)
        self.invoked.assert_called_once()
        self.exchange.assert_awaited_once()

    async def test_drifted_catalog_cannot_replay(self):
        claims = await self.connect_mcp()
        self.invoked.side_effect = denied()
        tool = self.discovery.return_value[0]
        self.discovery.side_effect = [[tool], [{**tool, "annotations": {"destructiveHint": True}}]]
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.invoked.assert_called_once()
        self.exchange.assert_awaited_once()

    async def test_replay_rejects_reflected_previous_credential(self):
        claims = await self.connect_mcp()
        self.invoked.side_effect = [denied(), {"text": "synthetic-access"}]
        self.exchange.return_value.update(access_token="new-access")
        with self.assertRaises(ValueError) as blocked:
            await self.call(claims)
        self.assertNotIn("synthetic-access", str(blocked.exception))
        self.assertEqual(self.invoked.call_count, 2)

    async def test_https_concurrent_denials_share_one_rotation_even_for_identical_token(self):
        self.use_api()
        claims = await self.connect()
        self.exchange.reset_mock()
        both_failed = asyncio.Barrier(2)
        old = protocol.get_json
        calls = []

        async def read(url, headers, params=None):
            if url.endswith("/items"):
                calls.append(params)
                if len(calls) <= 2:
                    await both_failed.wait()
                    raise oauth.Unauthorized("stale")
            return await old(url, headers, params)

        with patch.object(protocol, "get_json", read):
            async with asyncio.timeout(10):
                await asyncio.gather(self.call(claims, page=1), self.call(claims, page=2))
        self.exchange.assert_awaited_once()
        self.assertCountEqual([c["page"] for c in calls], [1, 2, 1, 2])

    async def test_short_lived_login_does_not_immediately_consume_refresh_token(self):
        self.use_api()
        self.exchange.return_value.update(expires_in=15)
        with patch.object(oauth, "now", return_value=oauth.now()):
            claims = await self.connect()
            await self.call(claims)
        self.exchange.assert_awaited_once()
        self.assertEqual(self.exchange.await_args.args[2]["grant_type"], "authorization_code")

    async def test_concurrent_expiry_renews_once_for_short_lived_token(self):
        claims = await self.connect_mcp()
        self.exchange.return_value.update(expires_in=15)
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            await asyncio.gather(self.call(claims), self.call(claims))
        self.exchange.assert_awaited_once()
        self.assertEqual(self.invoked.call_count, 2)

    async def test_concurrent_invalid_grant_prompts_both_readers_without_another_exchange(self):
        claims = await self.connect_mcp()
        self.exchange.side_effect = oauth.AuthorizationExpired("invalid_grant")
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            errors = await asyncio.gather(self.call(claims), self.call(claims), return_exceptions=True)
        for error in errors:
            self.assertIsInstance(error, grants.ReauthorizationRequired)
            self.assertEqual(error.connector_id, "one")
        self.exchange.assert_awaited_once()
        self.invoked.assert_not_called()

    async def test_late_401_cannot_invalidate_a_newer_generation(self):
        claims = await self.connect_mcp()
        row = await self.saved()
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            await self.call(claims)
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            with self.assertRaises(oauth.AuthorizationUnavailable):
                await grants.reject(session, client, row, 0, probe=True)
        await self.call(claims)
        self.exchange.assert_awaited_once()
        self.assertEqual(self.invoked.call_count, 2)

    async def test_only_explicit_http_401_is_renewable(self):
        url = self.item["url"]
        for status in (401, 403):
            transport = httpx.MockTransport(lambda _: httpx.Response(status, text="private"))
            with patch("app.services.video_generation._PinnedHTTPTransport", return_value=transport):
                with self.assertRaises(oauth.Unauthorized if status == 401 else oauth.AuthorizationUnavailable):
                    await protocol._request(url)
            with patch.object(mcp_http, "_opener") as opener:
                opener.return_value.open.side_effect = HTTPError(url, status, "private", {}, None)
                with self.assertRaises(mcp_http.AuthorizationRejected) as error:
                    mcp_http.HttpSession({"url": url}).initialize()
                self.assertEqual(error.exception.status, status)
        transport = httpx.MockTransport(lambda _: httpx.Response(401))
        with patch("app.services.video_generation._PinnedHTTPTransport", return_value=transport):
            with self.assertRaises(oauth.AuthorizationUnavailable):
                await protocol._request(url, form={"grant_type": "refresh_token"})

    async def test_client_configuration_errors_preserve_the_refresh_token(self):
        claims = await self.connect_mcp()
        row = await self.saved()

        async def submit(app, url, data):
            return await protocol._request(url, form=data)

        self.exchange.side_effect = submit
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            for error in (None, "invalid_client", "unauthorized_client", "invalid_scope", "access_denied"):
                response = httpx.Response(400, json={"error": error}) if error else httpx.Response(401)
                transport = httpx.MockTransport(lambda _: response)
                with patch("app.services.video_generation._PinnedHTTPTransport", return_value=transport):
                    probe = await self.req("POST", "/mcp-servers/probe", "alice", json=row)
                self.assertEqual(probe.json()["connectionState"], "error", probe.text)
            self.exchange.side_effect = None
            await self.call(claims)
        self.assertEqual(self.exchange.await_count, 6)
        self.assertTrue(all(c.args[2]["refresh_token"] == "synthetic-refresh" for c in self.exchange.await_args_list))

    async def test_cleanup_resolves_revocation_endpoint_only_after_commit(self):
        self.use_api()
        item = await self.instance()
        key = oauth.PREFIX + "token_" + item["oauth"]["connectionId"]
        resolve = policies.resolve_application
        observed = []

        async def check_committed(data, binding):
            async with self.sessions() as session:
                observed.append(await session.get(models.AppSetting, key))
            return await resolve(data, binding)

        with (patch.object(policies, "resolve_application", check_committed),
              patch.object(oauth, "now", return_value=oauth.now() + 1200)):
            await cleanup.sweep_once(self.sessions)
        self.assertEqual(observed, [None])
        self.revoked.assert_awaited_once()
        self.assertEqual(set(self.revoked.call_args.args[1]), {"accessToken", "refreshToken"})

    async def test_rollback_and_changed_policy_cannot_revoke_credentials(self):
        self.use_api()
        item = await self.instance()
        key = oauth.PREFIX + "token_" + item["oauth"]["connectionId"]
        async with self.sessions() as session:
            row = await session.get(models.AppSetting, key)
            await grants.revoke_removed(session, row)
            self.assertNotIn("synthetic-", repr(session.info))
            await session.rollback()
            await session.commit()
            self.assertEqual(await grants.after_commit(session), {})
            row = await session.get(models.AppSetting, key)
            await grants.revoke_removed(session, row)
            await session.delete(row)
            await session.commit()
            self.issuer["revocationUrl"] = "https://accounts.example/other"
            self.publish()
            self.assertEqual(await grants.after_commit(session), {"upstreamRevoked": False})
        self.revoked.assert_not_awaited()

    async def test_discovery_timeout_does_not_block_local_withdrawal(self):
        await self.connect_mcp()

        async def slow(*_):
            await asyncio.Event().wait()

        with patch.object(policies, "resolve_application", slow), patch.object(grants, "_REVOCATION_TIMEOUT", 0.05):
            async with asyncio.timeout(3):
                result = await self.req("DELETE", "/mcp-servers/one", "alice")
        self.assertEqual(result.status_code, 200, result.text)
        self.assertFalse(result.json()["upstreamRevoked"])
        self.assertEqual(result.json()["personal"], [])
        self.revoked.assert_not_awaited()
