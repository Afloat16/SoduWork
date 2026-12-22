"""Test real authentication endpoints and OAuth fixtures in an isolated database without provider
connections or business content.
"""
import os
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
import asyncio
import json
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit, parse_qs
import httpx
from cryptography.fernet import Fernet
from skill_test_support import fixture
from app import models
from app.api import admin
from app.services import connector_oauth as oauth, connector_oauth_registry as registry, mcp_servers


GMAIL_READ = "https://www.googleapis.com/auth/gmail.readonly"
GMAIL_TOKEN = {"access_token": "fixture-mail-access", "refresh_token": "fixture-mail-refresh",
               "expires_in": 3600, "scope": GMAIL_READ + " openid"}
GOOGLE_USERINFO = "https://openidconnect.googleapis.com/v1/userinfo"


class ConnectorFoundations(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="connector-test-")
        self.app, self.tokens, self.sessions, self.cleanup = await fixture(self.temp.name)
        self.app.include_router(admin.router)
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://test")
        self.cfg = SimpleNamespace(hub_public_url="https://hub.fixture.invalid", soduwork_env="development",
            connector_oauth_key=Fernet.generate_key().decode(), connector_google_client_id="fixture-client",
            connector_google_client_secret="fixture-app-secret", connector_microsoft_client_id="fixture-ms-client",
            connector_microsoft_client_secret="fixture-ms-secret", connector_microsoft_tenant="organizations")
        self.settings = patch.object(registry, "get_settings", lambda: self.cfg); self.settings.start()
        self.calls = []
        async def platform(url, *, data=None, token=None):
            self.calls.append((url, data, token))
            if data:
                return {"access_token": "fixture-access-token", "refresh_token": "fixture-refresh-token",
                        "token_type": "Bearer", "expires_in": 3600}
            return {"user": {"permissionId": "fixture-account"}, "id": "fixture-account"}
        self.platform = patch.object(oauth, "request_json", platform); self.platform.start()
    async def asyncTearDown(self):
        self.platform.stop(); self.settings.stop()
        await self.http.aclose(); await self.cleanup(); self.temp.cleanup()
    async def req(self, method, route, who="admin", **kwargs):
        return await self.http.request(method, "/api/v1" + route, headers={
            "Authorization": ("Bearer " if who in {"admin", "ordinaryUser"} else "Device ") + self.tokens[who]}, **kwargs)
    def company(self, key, **extra):
        return {"id": key, "name": key, "type": "http", "url": "https://example.com/mcp", **extra}
    async def add(self, key, **extra):
        reply = await self.req("POST", "/admin/mcp-servers/upsert", json={"server": self.company(key, **extra), "original": None})
        self.assertEqual(reply.status_code, 200, reply.text)
        return next(row for row in reply.json()["servers"] if row["id"] == key)
    async def test_company_independent_updates_preserve_siblings(self):
        first = await self.add("a", headers={"Authorization": "Bearer original-fixture"})
        second = await self.add("b")
        r = await self.req("POST", "/admin/mcp-servers/upsert", json={"server": {**second, "description": "B"}, "original": second})
        self.assertEqual(r.status_code, 200, r.text)
        r = await self.req("POST", "/admin/mcp-servers/upsert", json={"server": {**first, "description": "A"}, "original": first})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual({r["description"] for r in r.json()["servers"]}, {"A", "B"})
        self.assertNotIn("original-fixture", r.text)
        async with self.sessions() as session:
            self.assertEqual((await mcp_servers.load(session))[0]["headers"]["Authorization"], "Bearer original-fixture")
    async def test_company_stale_update_delete_and_secret_revision(self):
        old = await self.add("a", headers={"Authorization": "Bearer first-fixture"})
        changed = await self.req("POST", "/admin/mcp-servers/upsert", json={"server": {**old, "headers": {"Authorization": "Bearer second-fixture"}}, "original": old})
        fresh = changed.json()["servers"][0]
        self.assertNotEqual(old["revision"], fresh["revision"])
        for method, route, data in [("POST", "/admin/mcp-servers/upsert", {"server": {**old, "name": "stale"}, "original": old}),
                                    ("DELETE", "/admin/mcp-servers/a", {"original": old})]:
            self.assertEqual((await self.req(method, route, json=data)).status_code, 409)
        self.assertEqual((await self.req("DELETE", "/admin/mcp-servers/a", json={"original": fresh})).status_code, 200)
    async def test_company_legacy_requires_revision_for_changes(self):
        r = await self.req("PUT", "/admin/mcp-servers", json={"servers": [self.company("a")]})
        self.assertEqual(r.status_code, 200, r.text)
        snapshot = r.json()
        self.assertEqual((await self.req("PUT", "/admin/mcp-servers", json={"servers": snapshot["servers"]})).status_code, 200)
        self.assertEqual((await self.req("PUT", "/admin/mcp-servers", json={"servers": []})).status_code, 409)
        await self.add("b")
        self.assertEqual((await self.req("PUT", "/admin/mcp-servers", json={"servers": [], "revision": snapshot["revision"]})).status_code, 409)
        fresh = (await self.req("GET", "/admin/mcp-servers")).json()
        self.assertEqual((await self.req("PUT", "/admin/mcp-servers", json={"servers": [], "revision": fresh["revision"]})).status_code, 200)
    async def test_company_authorization_and_no_oauth_sharing(self):
        self.assertEqual((await self.req("POST", "/admin/mcp-servers/upsert", who="ordinaryUser", json={"server": self.company("a")})).status_code, 403)
        self.assertEqual((await self.req("POST", "/admin/mcp-servers/upsert", json={"server": self.company("a", oauth={"provider": "google-drive", "connectionId": "x"})})).status_code, 409)
    async def started(self, who="alice", provider="google-drive", connector_id="connection-a"):
        reply = await self.req("POST", "/mcp-servers/oauth/start", who=who, json={"provider": provider, "connectorId": connector_id})
        self.assertEqual(reply.status_code, 200, reply.text)
        result = reply.json(); result["query"] = parse_qs(urlsplit(result["authorizationUrl"]).query)
        return result
    async def connected(self, provider="google-drive", connector_id="connection-a"):
        started = await self.started(provider=provider, connector_id=connector_id)
        callback = await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code": "fixture-code"})
        self.assertEqual(callback.status_code, 200)
        status = (await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")).json()
        self.assertEqual(status["state"], "connected", status)
        return started, status["oauth"]
    def personal(self, binding):
        return {"id": "connection-a", "name": "drive-fixture", "type": "stdio", "templateKey": "connector-" + binding["provider"],
                "command": "soduwork-connector", "args": [binding["provider"]], "env": {"ALLOW_WRITES": "true"},
                "approved": True, "approvedTarget": "connector-" + binding["provider"], "enabled": True, "oauth": binding}
    async def test_oauth_metadata_no_secrets_and_setup_requirement(self):
        data = (await self.req("GET", "/mcp-servers/oauth/providers", who="alice")).json()
        self.assertCountEqual([p["id"] for p in data["providers"]],
                              ["google-drive", "gmail", "onedrive", "outlook", "sharepoint", "microsoft-teams", "api"])
        gmail = next(p for p in data["providers"] if p["id"] == "gmail")
        self.assertTrue(gmail["available"] and gmail["readOnly"])
        self.assertEqual(gmail["tokenField"], "GOOGLE_ACCESS_TOKEN")
        self.assertCountEqual(gmail["scopes"], ["openid", GMAIL_READ])
        self.assertNotIn("fixture-app-secret", json.dumps(data))
        self.cfg.connector_oauth_key = ""
        data = (await self.req("GET", "/mcp-servers/oauth/providers", who="alice")).json()
        self.assertTrue(all(not row["available"] for row in data["providers"]))
        self.assertEqual((await self.req("POST", "/mcp-servers/oauth/start", who="alice", json={"provider":"google-drive","connectorId":"x"})).status_code, 400)

    def test_only_registered_bundled_profiles_enable_account_login(self):
        from app.services import connector_catalog

        self.cfg.connector_linear_mcp_enabled = True
        profiles = {row["providerId"]: row for row in connector_catalog.templates() if "accountLogin" in row}
        self.assertEqual(set(profiles), set(registry.PROVIDERS))
        for provider, row in profiles.items():
            login = row["accountLogin"]
            app = registry.application(provider)
            self.assertEqual(login, {"family": app["family"], "scopes": app["scopes"],
                                     "tokenField": app["tokenField"], "pinned": bool(app.get("pinned"))})
            changes = [{"family": "microsoft" if login["family"] == "google" else "google"},
                       {"scopes": [*login["scopes"], "extra"]}, {"tokenField": "OTHER_TOKEN"},
                       {"pinned": not login["pinned"]}, {"tokenUrl": "https://unreviewed.invalid/token"}]
            for change in changes:
                modified = {**row, "accountLogin": {**login, **change}}
                with self.subTest(provider=provider, change=change), patch.object(
                        connector_catalog, "templates", return_value=(modified,)), self.assertRaises(ValueError):
                    registry.application(provider)
        other = {**profiles["gmail"], "providerId": "unregistered", "key": "connector-unregistered"}
        with patch.object(connector_catalog, "templates", return_value=(other, profiles["google-drive"])):
            with self.assertRaises(ValueError):
                registry.application("unregistered")
            with self.assertRaises(ValueError):
                registry.application("gmail")
            catalog = {row["id"]: row for row in registry.catalog()["providers"]}
            self.assertNotIn("unregistered", catalog)
            self.assertFalse(catalog["gmail"]["available"])
            self.assertTrue(catalog["google-drive"]["available"])

    async def test_oauth_openapi_and_private_response_headers(self):
        schema = self.app.openapi()
        for path, method in (
            ("/api/v1/mcp-servers/oauth/providers", "get"),
            ("/api/v1/mcp-servers/oauth/start", "post"),
            ("/api/v1/mcp-servers/oauth/status/{attempt_id}", "get"),
            ("/api/v1/mcp-servers/oauth/cancel/{attempt_id}", "post"),
        ):
            with self.subTest(path=path):
                response = schema["paths"][path][method]["responses"]["200"]
                self.assertIn("application/json", response["content"])
        reply = await self.req("GET", "/mcp-servers/oauth/providers", who="alice")
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(reply.headers["Cache-Control"], "no-store")
    async def test_oauth_pkce_callback_single_use_encrypted_storage(self):
        started, binding = await self.connected()
        self.assertEqual(started["query"]["code_challenge_method"], ["S256"])
        self.assertEqual(started["query"]["access_type"], ["offline"])
        self.assertNotIn("fixture-app-secret", started["authorizationUrl"])
        self.assertEqual(len(self.calls), 2)
        await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code":"replayed"})
        self.assertEqual(len(self.calls), 2)
        async with self.sessions() as session:
            row = await oauth.row_for(session,"token",binding["connectionId"])
            self.assertNotIn("fixture-access-token", row.value)
            self.assertNotIn("fixture-refresh-token", row.value)
            self.assertNotIn("fixture-account", row.value)
        self.assertEqual((await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="bob")).status_code, 404)
    async def test_oauth_bad_state_cancel_expiry_never_call_platform(self):
        started = await self.started()
        await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["attemptId"] + ".wrong", "code":"code"})
        self.assertEqual(self.calls, [])
        await self.req("POST", "/mcp-servers/oauth/cancel/" + started["attemptId"], who="alice")
        await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code":"code"})
        self.assertEqual(self.calls, [])
        another = await self.started()
        with patch.object(oauth, "now", lambda: another["expiresAt"] + 1):
            await self.req("GET", "/mcp-servers/oauth/callback", params={"state": another["query"]["state"][0], "code":"code"})
        self.assertEqual(self.calls, [])

    async def saved_gmail(self):
        with patch.object(oauth, "request_json", side_effect=[GMAIL_TOKEN, {"sub": "fixture-subject"}]) as platform:
            started, binding = await self.connected("gmail")
        self.assertEqual(binding["provider"], "gmail")
        self.assertEqual(platform.await_args_list[0].args, ("https://oauth2.googleapis.com/token",))
        platform.assert_awaited_with(GOOGLE_USERINFO, token=GMAIL_TOKEN["access_token"])
        spec = {**self.personal(binding), "name": "mail-fixture"}
        saved = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": spec})
        self.assertEqual(saved.status_code, 200, saved.text)
        return started, saved.json()["personal"][0]

    async def test_gmail_login_and_reopened_database_dispatch_stay_read_only(self):
        started, saved = await self.saved_gmail()
        self.assertEqual(urlsplit(started["authorizationUrl"]).hostname, "accounts.google.com")
        self.assertEqual(started["query"]["client_id"], [self.cfg.connector_google_client_id])
        self.assertEqual(started["query"]["access_type"], ["offline"])
        self.assertEqual(started["query"]["code_challenge_method"], ["S256"])
        self.assertCountEqual(started["query"]["scope"][0].split(), ["openid", GMAIL_READ])
        self.assertEqual(saved["env"]["ALLOW_WRITES"], "false")
        self.assertEqual(saved["env"]["GOOGLE_ACCESS_TOKEN"], "")
        status = await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")
        view = await self.req("GET", "/mcp-servers?conversation=true", who="alice")
        row = view.json()["personal"][0]
        self.assertTrue(row["readAvailable"])
        self.assertFalse(row["writeTool"])
        binding = saved["oauth"]
        self.assertNotIn(binding["connectionId"], view.text)
        async with self.sessions() as session:
            grant = await oauth.row_for(session, "token", binding["connectionId"])
            expiry = oauth.unpack(grant)["expiresAt"]
            for private in ["fixture-subject", GMAIL_TOKEN["access_token"], GMAIL_TOKEN["refresh_token"]]:
                self.assertNotIn(private, grant.value + status.text + view.text + json.dumps(saved))
            engine = session.bind
        await engine.dispose()
        selection = {"id": row["id"], "name": row["name"], "kind": "personal", "mode": "read",
                     "revision": row["readRevision"]}
        refreshed = {"access_token": "fixture-renewed", "expires_in": 3600}
        with patch.object(oauth, "now", return_value=expiry), patch.object(
                oauth, "request_json", side_effect=[refreshed, {"sub": "fixture-subject"}]) as platform:
            async with self.sessions() as session:
                alice = await session.get(models.Client, "device-alice")
                async def dispatch(target):
                    return await mcp_servers.runtime_for_dispatch(session, [row["name"]], client=alice,
                                                                  materialize=False, connector_selection=target)
                with self.assertRaisesRegex(ValueError, "未授权"):
                    await dispatch({**selection, "mode": "confirm", "operationId": "a" * 64})
                platform.assert_not_awaited()
                _, runtime = await dispatch(selection)
                mail = runtime["servers"][row["name"]]
                self.assertEqual(mail["env"]["GOOGLE_ACCESS_TOKEN"], "fixture-renewed")
                self.assertEqual(mail["env"]["ALLOW_WRITES"], "false")
                self.assertCountEqual(mail["allowedTools"], ["list_messages", "get_message", "list_labels"])
            self.assertEqual(platform.await_args_list[0].kwargs["data"]["refresh_token"], GMAIL_TOKEN["refresh_token"])
            platform.assert_awaited_with(GOOGLE_USERINFO, token="fixture-renewed")
        async with self.sessions() as session:
            token = oauth.unpack(await oauth.row_for(session, "token", binding["connectionId"]))
            self.assertEqual(token["accessToken"], "fixture-renewed")
            self.assertCountEqual(token["grantedScopes"], ["openid", GMAIL_READ])

    async def test_gmail_reconnect_and_refresh_reject_a_different_subject(self):
        _, saved = await self.saved_gmail()
        binding = saved["oauth"]
        started = await self.started(provider="gmail")
        changed = [GMAIL_TOKEN, {"sub": "another-subject"}]
        with patch.object(oauth, "request_json", side_effect=changed):
            await self.req("GET", "/mcp-servers/oauth/callback",
                           params={"state": started["query"]["state"][0], "code": "fixture-code"})
        status = await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")
        self.assertEqual(status.json()["state"], "account_changed")
        self.assertNotIn("oauth", status.json())
        self.assertNotIn("another-subject", status.text)
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")
            self.assertEqual(alice.mcp_servers[0]["oauth"], binding)
            # The two Google providers share a client and token field, never a grant.
            with self.assertRaises(ValueError):
                await oauth.resolve(session, alice, self.personal({**binding, "provider": "google-drive"}))
            with self.assertRaises(ValueError):
                await oauth.resolve(session, await session.get(models.Client, "device-bob"), saved)
            token = await oauth.validate_binding(session, alice, saved, lock=False)
            with patch.object(oauth, "now", return_value=token["expiresAt"]), patch.object(
                    oauth, "request_json", side_effect=changed), self.assertRaises(oauth.AuthorizationExpired):
                await oauth.resolve(session, alice, saved)
        async with self.sessions() as session:
            token = oauth.unpack(await oauth.row_for(session, "token", binding["connectionId"]))
            self.assertEqual(token["state"], "needs_auth")
            self.assertFalse(token["accessToken"] or token["refreshToken"])

    def test_gmail_scope_must_be_explicit_at_login_and_cannot_expand_on_refresh(self):
        app = registry.application("gmail")
        previous = oauth.tokens(GMAIL_TOKEN, app)
        omitted = {k: v for k, v in GMAIL_TOKEN.items() if k != "scope"}
        with self.assertRaises(ValueError):
            oauth.tokens(omitted, app)
        with self.assertRaises(ValueError):
            oauth.tokens(omitted, app, {**previous, "grantedScopes": [GMAIL_READ]})
        for scope in ["", "openid", GMAIL_READ, GMAIL_TOKEN["scope"] + " https://www.googleapis.com/auth/gmail.send",
                      "https://graph.microsoft.com/openid " + GMAIL_READ]:
            for original in [None, previous]:
                with self.subTest(scope=scope, refreshing=bool(original)), self.assertRaises(ValueError):
                    oauth.tokens({**GMAIL_TOKEN, "scope": scope}, app, original)

    async def test_gmail_conversation_probe_distinguishes_invalid_grant_from_outage(self):
        _, saved = await self.saved_gmail()
        view = await self.req("GET", "/mcp-servers?conversation=true", who="alice")
        row = view.json()["personal"][0]
        body = {"id": row["id"], "conversationRef": True, "readRevision": row["readRevision"]}
        grant_id = saved["oauth"]["connectionId"]
        async with self.sessions() as session:
            expiry = oauth.unpack(await oauth.row_for(session, "token", grant_id))["expiresAt"]

        self.platform.stop()
        for error, expected in [("temporarily_unavailable", "error"), ("invalid_grant", "needs_auth")]:
            response = {"error": error, "error_description": "fixture-provider-detail"}
            transport = httpx.MockTransport(lambda _: httpx.Response(400, json=response))
            with patch.object(oauth, "now", return_value=expiry), patch.object(
                    httpx, "AsyncClient", return_value=httpx.AsyncClient(transport=transport)) as platform:
                probe = await self.req("POST", "/mcp-servers/probe", who="alice", json=body)
                platform.assert_called_once()
            self.assertEqual(probe.status_code, 200)
            self.assertFalse(probe.json()["ok"])
            self.assertEqual(probe.json()["connectionState"], expected)
            self.assertNotIn("fixture-provider-detail", probe.text)
            async with self.sessions() as session:
                token = oauth.unpack(await oauth.row_for(session, "token", grant_id))
                self.assertEqual(token["state"], "needs_auth" if error == "invalid_grant" else "connected")
                self.assertEqual(token["refreshToken"], "" if error == "invalid_grant" else GMAIL_TOKEN["refresh_token"])

    async def test_drive_login_masks_identity_and_suggests_matching_owned_connections(self):
        _, binding = await self.connected()
        saved = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": self.personal(binding)})
        self.assertEqual(saved.status_code, 200)
        started = await self.started(connector_id="second")
        self.assertEqual(started["query"]["prompt"], ["select_account consent"])
        responses = [{"access_token": "fixture-access", "refresh_token": "fixture-refresh", "expires_in": 3600},
                     {"user": {"permissionId": "fixture-account", "emailAddress": "private-identity@example.invalid"}}]
        with patch.object(oauth, "request_json", side_effect=responses):
            reply = await self.req("GET", "/mcp-servers/oauth/callback",
                                   params={"state": started["query"]["state"][0], "code": "fixture"})
        self.assertNotIn("private-identity", reply.text)
        status = await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")
        self.assertEqual(status.json()["accountHint"], "p***@example.invalid")
        self.assertEqual(status.json()["matchingConnectorIds"], ["connection-a"])
        self.assertNotIn("private-identity", status.text)
        self.assertNotIn("fixture-account", status.text)
        self.assertNotIn("fixture-access", status.text)
        async with self.sessions() as session:
            record = oauth.unpack(await oauth.row_for(session, "token", status.json()["oauth"]["connectionId"]))
            self.assertNotIn("private-identity", json.dumps(record))

    async def test_drive_reconnect_rejects_changed_subject_without_removing_saved_grant(self):
        _, binding = await self.connected()
        saved = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": self.personal(binding)})
        self.assertEqual(saved.status_code, 200)
        started = await self.started()
        responses = [{"access_token": "other-access", "refresh_token": "other-refresh", "expires_in": 3600},
                     {"user": {"permissionId": "different-identity"}}]
        with patch.object(oauth, "request_json", side_effect=responses):
            await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code": "x"})
        status = await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")
        self.assertEqual(status.json()["state"], "account_changed")
        self.assertNotIn("oauth", status.json())
        self.assertNotIn("different-identity", status.text)
        async with self.sessions() as session:
            record = oauth.unpack(await oauth.row_for(session, "attempt", started["attemptId"]))
            self.assertNotIn("connectionId", record)
            alice = await session.get(models.Client, "device-alice")
            self.assertEqual(alice.mcp_servers[0]["oauth"], binding)
            self.assertEqual((await oauth.resolve(session, alice, self.personal(binding)))["env"]["GOOGLE_ACCESS_TOKEN"],
                             "fixture-access-token")
        retry, _ = await self.connected()
        success = await self.req("GET", "/mcp-servers/oauth/status/" + retry["attemptId"], who="alice")
        self.assertEqual(success.json()["previousConnectionId"], binding["connectionId"])

    async def test_drive_old_callback_and_unsaved_grant_cannot_replace_a_newer_binding(self):
        _, binding = await self.connected()
        saved = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": self.personal(binding)})
        started = await self.started()
        _, stale = await self.connected()
        _, current = await self.connected()
        updated = await self.req("POST", "/mcp-servers/upsert", who="alice",
                                 json={"server": self.personal(current), "original": saved.json()["personal"][0]})
        self.assertEqual(updated.status_code, 200, updated.text)
        await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code": "x"})
        status = await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")
        self.assertEqual(status.json()["state"], "account_changed")
        rejected = await self.req("POST", "/mcp-servers/upsert", who="alice",
                                  json={"server": self.personal(stale), "original": updated.json()["personal"][0]})
        self.assertEqual(rejected.status_code, 400)
        self.assertEqual((await self.req("GET", "/mcp-servers", who="alice")).json()["personal"][0]["oauth"], current)

    async def test_drive_expiry_during_token_exchange_and_before_save_never_activates_grant(self):
        started = await self.started()
        clock = [started["expiresAt"] - 1]

        async def exchange(url, *, data=None, token=None):
            if data:
                return {"access_token": "fixture-access", "refresh_token": "fixture-refresh", "expires_in": 3600}
            clock[0] = started["expiresAt"]
            return {"user": {"permissionId": "fixture-account"}}

        with patch.object(oauth, "now", lambda: clock[0]), patch.object(oauth, "request_json", exchange):
            await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code": "x"})
        async with self.sessions() as session:
            record = oauth.unpack(await oauth.row_for(session, "attempt", started["attemptId"]))
            self.assertEqual(record["state"], "expired")
            self.assertNotIn("connectionId", record)
        completed, binding = await self.connected()
        with patch.object(oauth, "now", lambda: completed["expiresAt"]):
            status = await self.req("GET", "/mcp-servers/oauth/status/" + completed["attemptId"], who="alice")
            self.assertEqual(status.json()["state"], "expired")
            reply = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": self.personal(binding)})
            self.assertEqual(reply.status_code, 400)
        self.assertEqual((await self.req("GET", "/mcp-servers", who="alice")).json()["personal"], [])

    async def test_oauth_cross_account_connection_provider_and_hub_rejected(self):
        _, binding = await self.connected()
        spec = self.personal(binding)
        async with self.sessions() as session:
            alice = await session.get(models.Client,"device-alice")
            bob = await session.get(models.Client,"device-bob")
            await oauth.validate_binding(session, alice, spec)
            for client, bad in [(bob,spec),(alice,{**spec,"id":"different"}),(alice,{**spec,"args":["outlook"]})]:
                with self.assertRaises(ValueError): await oauth.validate_binding(session,client,bad)
            self.cfg.hub_public_url = "https://another-hub.fixture.invalid"
            with self.assertRaises(ValueError): await oauth.validate_binding(session,alice,spec)
    async def test_oauth_resolve_refresh_persist_and_identity_guard(self):
        _, binding = await self.connected()
        async with self.sessions() as session:
            row = await oauth.row_for(session,"token",binding["connectionId"])
            record = oauth.unpack(row); record["expiresAt"] = 1
            await oauth.replace(session,row,record); await session.commit()
        async with self.sessions() as session:
            alice = await session.get(models.Client,"device-alice")
            spec = await oauth.resolve(session,alice,self.personal(binding))
            self.assertEqual(spec["env"]["GOOGLE_ACCESS_TOKEN"],"fixture-access-token")
            self.assertEqual(spec["env"]["ALLOW_WRITES"],"false")
        self.assertEqual(self.calls[-2][1]["grant_type"],"refresh_token")
        async with self.sessions() as session:
            self.assertGreater(oauth.unpack(await oauth.row_for(session,"token",binding["connectionId"]))["expiresAt"],oauth.now())
    async def test_cancelled_identity_check_keeps_only_rotated_refresh_until_verified(self):
        _, binding = await self.connected()
        async with self.sessions() as session:
            row = await oauth.row_for(session, "token", binding["connectionId"])
            await oauth.replace(session, row, {**oauth.unpack(row), "expiresAt": 0})
            await session.commit()

        async def resolve():
            async with self.sessions() as session:
                alice = await session.get(models.Client, "device-alice")
                return await oauth.resolve(session, alice, self.personal(binding))

        rotated = {"access_token": "unverified-access", "refresh_token": "rotated-refresh", "expires_in": 3600}
        with patch.object(oauth, "request_json", side_effect=[rotated, asyncio.CancelledError()]):
            with self.assertRaises(asyncio.CancelledError):
                await resolve()
        async with self.sessions() as session:
            row = await oauth.row_for(session, "token", binding["connectionId"])
            record = oauth.unpack(row)
            self.assertEqual(record["refreshToken"], "rotated-refresh")
            self.assertFalse(record["accessToken"])
            self.assertNotIn("rotated-refresh", row.value)
        verified = await resolve()
        self.assertEqual(self.calls[-2][1]["refresh_token"], "rotated-refresh")
        self.assertEqual(verified["env"]["GOOGLE_ACCESS_TOKEN"], "fixture-access-token")

    async def test_oauth_owner_disabled_during_rotation_never_receives_credentials(self):
        _, binding = await self.connected()
        async with self.sessions() as session:
            row = await oauth.row_for(session, "token", binding["connectionId"])
            await oauth.replace(session, row, {**oauth.unpack(row), "expiresAt": 0})
            await session.commit()

        async def identity(app, token):
            async with self.sessions() as session:
                owner = await session.get(models.Client, "device-alice")
                owner.auth_state = "revoked"
                await session.commit()
            return "fixture-account", ""

        with patch.object(oauth, "identity", identity):
            async with self.sessions() as session:
                alice = await session.get(models.Client, "device-alice")
                with self.assertRaisesRegex(ValueError, "停用"):
                    await oauth.resolve(session, alice, self.personal(binding))
                # The next caller may have loaded the old client before the rotation.
                with self.assertRaisesRegex(ValueError, "停用"):
                    await oauth.resolve(session, alice, self.personal(binding))

    async def test_oauth_transient_token_errors_preserve_grant_until_explicit_rejection(self):
        _, binding = await self.connected()
        async with self.sessions() as session:
            row = await oauth.row_for(session, "token", binding["connectionId"])
            await oauth.replace(session, row, {**oauth.unpack(row), "expiresAt": 0})
            await session.commit()

        self.platform.stop()
        client_cls = httpx.AsyncClient
        for status, error, expected in [(400, "temporarily_unavailable", oauth.AuthorizationUnavailable),
                                        (401, "invalid_client", oauth.AuthorizationUnavailable),
                                        (403, "access_denied", oauth.AuthorizationUnavailable),
                                        (400, "invalid_grant", oauth.AuthorizationExpired)]:
            body = {"error": error, "error_description": "private-provider-detail"}
            transport = httpx.MockTransport(lambda _: httpx.Response(status, json=body))
            with patch.object(httpx, "AsyncClient", return_value=client_cls(transport=transport)):
                async with self.sessions() as session:
                    alice = await session.get(models.Client, "device-alice")
                    with self.assertRaises(expected) as failure:
                        await oauth.resolve(session, alice, self.personal(binding))
                    self.assertNotIn("private-provider-detail", str(failure.exception))
            async with self.sessions() as session:
                row = await oauth.row_for(session, "token", binding["connectionId"])
                record = oauth.unpack(row)
                self.assertEqual(record["state"], "needs_auth" if error == "invalid_grant" else "connected")
                self.assertEqual(record["refreshToken"], "" if error == "invalid_grant" else "fixture-refresh-token")

    async def test_oauth_microsoft_fixed_endpoints_and_readonly_scope(self):
        started, binding = await self.connected("outlook")
        self.assertEqual(urlsplit(started["authorizationUrl"]).hostname,"login.microsoftonline.com")
        self.assertIn("offline_access",started["query"]["scope"][0]); self.assertIn("Mail.Read",started["query"]["scope"][0])
        self.assertNotIn("Mail.Send",started["query"]["scope"][0])
        self.assertEqual(binding["provider"],"outlook")
    async def test_legacy_saved_grant_and_tags_survive_partial_catalog_and_old_client_save(self):
        from app.services import capability_catalog

        # Recreate the previous Hub's stored grant without an attempt, login hint or activation deadline.
        binding = {"provider": "google-drive", "connectionId": "a" * 32}
        drive = {**self.personal(binding), "tags": ["team", "reports"], "env": {"ALLOW_WRITES": "false"}}
        sibling = {"id": "sibling", "name": "other", "type": "http", "enabled": False, "approved": True,
                   "url": "https://fixture.invalid/mcp", "approvedTarget": "https://fixture.invalid/mcp"}
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            client.mcp_servers = [drive, sibling]
            record = {**oauth.owner(client), "provider": binding["provider"], "connectorId": drive["id"],
                      "application": self.cfg.connector_google_client_id, "account": "fixture-account",
                      "accessToken": "fixture-access-token", "refreshToken": "fixture-refresh-token",
                      "state": "connected", "expiresAt": oauth.now() + 3600,
                      "grantedScopes": registry.definition(binding["provider"])["scopes"]}
            encoded = oauth.pack(record)
            session.add(models.AppSetting(key=oauth.PREFIX + "token_" + binding["connectionId"], value=encoded))
            await session.commit()

        partial = tuple(t for t in capability_catalog.MCP_TEMPLATES if t["key"] != drive["templateKey"])
        with patch.object(capability_catalog, "MCP_TEMPLATES", partial):
            visible = (await self.req("GET", "/mcp-servers", who="alice")).json()["personal"]
            self.assertEqual([r["id"] for r in visible], ["sibling"])
            for collision in ({"id": drive["id"]}, {"name": drive["name"]}):
                result = await self.req("PUT", "/mcp-servers", who="alice",
                                        json={"servers": [{**sibling, **collision}]})
                self.assertEqual(result.status_code, 400)
            saved = await self.req("PUT", "/mcp-servers", who="alice", json={"servers": visible})
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertNotIn(binding["connectionId"], saved.text)

        restored = (await self.req("GET", "/mcp-servers", who="alice")).json()["personal"]
        original = next(r for r in restored if r["id"] == drive["id"])
        self.assertEqual(original.pop("tags"), drive["tags"])
        saved = await self.req("PUT", "/mcp-servers", who="alice", json={"servers": restored})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertNotIn("fixture-access-token", saved.text)
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            current = next(r for r in mcp_servers.personal_load(client) if r["id"] == drive["id"])
            self.assertEqual(current["tags"], drive["tags"])
            self.assertEqual(current["oauth"], binding)
            resolved = await oauth.resolve(session, client, current)
            self.assertEqual(resolved["env"]["GOOGLE_ACCESS_TOKEN"], "fixture-access-token")
            self.assertEqual((await oauth.row_for(session, "token", binding["connectionId"])).value, encoded)
            with self.assertRaises(ValueError):
                await oauth.resolve(session, await session.get(models.Client, "device-bob"), current)
        self.assertEqual(self.calls, [])

    async def test_multiple_oauth_connections_are_isolated_during_tag_edits_and_deletion(self):
        specs = []
        for key in ("connection-a", "connection-b"):
            _, binding = await self.connected(connector_id=key)
            spec = {**self.personal(binding), "id": key, "name": key, "tags": [key]}
            saved = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": spec})
            self.assertEqual(saved.status_code, 200, saved.text)
            specs.append(spec)
        self.assertNotEqual(specs[0]["oauth"], specs[1]["oauth"])
        async with self.sessions() as session:
            encrypted = [(await oauth.row_for(session, "token", s["oauth"]["connectionId"])).value for s in specs]
        tagged = await self.req("PATCH", "/mcp-servers/connection-a/tags", who="alice", json={"tags": ["team"]})
        self.assertEqual(tagged.status_code, 200, tagged.text)
        first, second = tagged.json()["personal"]
        self.assertEqual([first["tags"], second["tags"]], [["team"], ["connection-b"]])
        self.assertEqual([first["oauth"], second["oauth"]], [s["oauth"] for s in specs])
        self.assertNotIn("fixture-access-token", tagged.text)
        async with self.sessions() as session:
            self.assertEqual(encrypted, [(await oauth.row_for(session, "token", s["oauth"]["connectionId"])).value
                                         for s in specs])
        swapped = await self.req("POST", "/mcp-servers/upsert", who="alice",
            json={"server": {**first, "oauth": second["oauth"]}, "original": first})
        self.assertEqual(swapped.status_code, 400, swapped.text)
        deleted = await self.req("DELETE", "/mcp-servers/connection-a", who="alice")
        self.assertEqual(deleted.status_code, 200, deleted.text)
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")
            self.assertEqual((await oauth.resolve(session, alice, second))["env"]["GOOGLE_ACCESS_TOKEN"],
                             "fixture-access-token")

    async def test_oauth_personal_save_probe_and_dispatch_share_owned_binding(self):
        _, binding = await self.connected()
        spec = self.personal(binding)
        saved = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": spec, "original": None})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertNotIn("fixture-access-token", saved.text)
        stored = saved.json()["personal"][0]
        self.assertEqual(stored["env"]["GOOGLE_ACCESS_TOKEN"], "")
        self.assertEqual(stored["oauth"], binding)
        self.assertEqual((await self.req("POST", "/mcp-servers/upsert", who="bob", json={"server": spec, "original": None})).status_code, 400)
        self.assertEqual((await self.req("POST", "/mcp-servers/export", who="alice", json={"ids": ["connection-a"]})).status_code, 422)
        received = []
        class Runner:
            id, host, version = "fixture", "fixture", "1.12.91"
            async def call(self, op, body, **kwargs):
                received.append(body["spec"])
                return {"ok": True, "data": {"ok": True, "connectionState": "verified", "authenticationTested": True,
                    "tools": ["list_files"], "message": "private provider result must be discarded"}}
        with patch("app.services.runner_hub.for_client", return_value=Runner()):
            checked = await self.req("POST", "/mcp-servers/probe", who="alice", json=stored)
        self.assertEqual(checked.status_code, 200, checked.text)
        self.assertEqual(checked.json()["connectionState"], "verified")
        self.assertNotIn("private provider", checked.text); self.assertNotIn("fixture-access-token", checked.text)
        self.assertEqual(received[0]["env"]["GOOGLE_ACCESS_TOKEN"], "fixture-access-token")
        async with self.sessions() as session:
            alice=await session.get(models.Client,"device-alice")
            path,payload=await mcp_servers.runtime_for_dispatch(session,["drive-fixture"],client=alice,materialize=False)
            self.assertEqual(path, "")
            self.assertEqual(payload["servers"]["drive-fixture"]["env"]["GOOGLE_ACCESS_TOKEN"],"fixture-access-token")
        with patch("app.services.runner_hub.for_client", return_value=None):
            checked=await self.req("POST","/mcp-servers/probe",who="alice",json=stored)
            self.assertEqual(checked.json()["connectionState"],"offline")

    async def test_oauth_authorization_error_requires_reconnect_but_network_does_not(self):
        _, binding = await self.connected()
        async with self.sessions() as session:
            row=await oauth.row_for(session,"token",binding["connectionId"]);record=oauth.unpack(row);record["expiresAt"]=1
            await oauth.replace(session,row,record);await session.commit()
        async def network(*args,**kwargs): raise ValueError("network fixture")
        async def revoked(*args,**kwargs): raise oauth.AuthorizationExpired("revoked fixture")
        for fail,state in [(network,"connected"),(revoked,"needs_auth")]:
            with patch.object(oauth,"request_json",fail):
                async with self.sessions() as session:
                    alice=await session.get(models.Client,"device-alice")
                    with self.assertRaises(ValueError): await oauth.resolve(session,alice,self.personal(binding))
            async with self.sessions() as session:
                self.assertEqual(oauth.unpack(await oauth.row_for(session,"token",binding["connectionId"]))["state"],state)

    async def test_oauth_cancel_completed_unsaved_binding_cannot_be_reused(self):
        started, binding = await self.connected()
        reply = await self.req("POST", "/mcp-servers/oauth/cancel/" + started["attemptId"], who="alice")
        self.assertEqual(reply.json()["state"], "cancelled")
        self.assertEqual((await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")).json()["state"], "cancelled")
        self.assertEqual((await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": self.personal(binding)})).status_code, 400)
        async with self.sessions() as session:
            with self.assertRaises(ValueError): await oauth.row_for(session, "token", binding["connectionId"])

    async def test_oauth_saved_binding_survives_late_close_and_cleanup_on_replace_delete(self):
        started, first = await self.connected()
        saved = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": self.personal(first)})
        original = saved.json()["personal"][0]
        self.assertEqual((await self.req("POST", "/mcp-servers/oauth/cancel/" + started["attemptId"], who="alice")).json()["state"], "connected")
        _, second = await self.connected()
        changed = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": self.personal(second), "original": original})
        self.assertEqual(changed.status_code, 200, changed.text)
        async with self.sessions() as session:
            with self.assertRaises(ValueError): await oauth.row_for(session, "token", first["connectionId"])
            await oauth.row_for(session, "token", second["connectionId"])
        # Allow deletion of stored connection references even when the encryption key is missing.
        self.cfg.connector_oauth_key = ""
        deleted = await self.req("DELETE", "/mcp-servers/connection-a", who="alice")
        self.assertEqual(deleted.status_code, 200, deleted.text)
        async with self.sessions() as session:
            with self.assertRaises(ValueError): await oauth.row_for(session, "token", second["connectionId"])

    async def test_oauth_cancel_during_callback_never_persists_token(self):
        started = await self.started()
        async def platform(url, *, data=None, token=None):
            if data:
                reply = await self.req("POST", "/mcp-servers/oauth/cancel/" + started["attemptId"], who="alice")
                self.assertEqual(reply.json()["state"], "cancelled")
                return {"access_token": "fixture-access-token", "refresh_token": "fixture-refresh-token", "expires_in": 3600}
            return {"user": {"permissionId": "fixture-account"}}
        with patch.object(oauth, "request_json", platform):
            await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code": "fixture-code"})
        self.assertEqual((await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")).json()["state"], "cancelled")
        from sqlalchemy import select
        async with self.sessions() as session:
            rows = (await session.execute(select(models.AppSetting).where(models.AppSetting.key.like(oauth.PREFIX + "token_%")))).scalars().all()
            self.assertEqual(rows, [])

    async def test_oauth_owner_disabled_during_callback_cannot_receive_binding(self):
        started = await self.started()
        async def platform(url, *, data=None, token=None):
            if data:
                async with self.sessions() as session:
                    client = await session.get(models.Client, "device-alice")
                    client.auth_state = "revoked"
                    await session.commit()
                return {"access_token": "fixture-access-token", "refresh_token": "fixture-refresh-token", "expires_in": 3600}
            return {"user": {"permissionId": "fixture-account"}}
        with patch.object(oauth, "request_json", platform):
            await self.req("GET", "/mcp-servers/oauth/callback", params={"state": started["query"]["state"][0], "code": "fixture-code"})
        async with self.sessions() as session:
            record = oauth.unpack(await oauth.row_for(session, "attempt", started["attemptId"]))
            self.assertEqual(record["state"], "needs_auth")
            self.assertNotIn("connectionId", record)

if __name__ == "__main__": unittest.main()
