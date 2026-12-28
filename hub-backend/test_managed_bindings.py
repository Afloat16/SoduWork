"""Real device sessions and Hub transactions with synthetic authorization and resource servers."""
import json
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import test_connector_foundations as foundations
from app import models
from app.api import plugin_client_catalog
from app.auth import verify_claims
from app.services import (connector_oauth as oauth, connector_api_oauth, managed_oauth as protocol,
                          managed_bindings, mcp_http, mcp_servers, plugin_mcp_gateway as gateway)


class ResourceFixture(unittest.IsolatedAsyncioTestCase):
    req = foundations.ConnectorFoundations.req
    asyncTearDown = foundations.ConnectorFoundations.asyncTearDown

    async def asyncSetUp(self):
        from app.services import plugin_mcp_limits
        plugin_mcp_limits.reset_for_tests()
        self.addCleanup(plugin_mcp_limits.reset_for_tests)
        await foundations.ConnectorFoundations.asyncSetUp(self)
        self.app.include_router(plugin_client_catalog.router)
        self.cfg.connector_bindings_file = str(Path(self.temp.name) / "published.json")
        self.cfg.connector_binding_secrets_dir = str(Path(self.temp.name) / "mounted")
        self.key = Path(self.cfg.connector_binding_secrets_dir) / "DEMO"
        self.key.parent.mkdir()
        self.key.write_text("fixture-app-key\n")
        self.tool = {"name": "my_items", "readOnly": True, "scope": "self", "fixed": {"owner": "$subject"},
                     "parameters": {"page": "integer"}}
        self.item = {"id": "demo", "label": "Internal", "version": 1, "userIds": ["alice"],
                     "environment": "test", "url": "https://resource.example/mcp", "transport": "mcpHttp",
                     "identityUrl": "https://resource.example/me", "identityPath": ["id"],
                     "organizationKeyRef": "DEMO", "organizationHeader": "X-Company",
                     "flow": "personalKey", "personalHeader": "X-Credential", "tools": [self.tool]}
        self.issuer = {"issuer": "https://accounts.example", "tokenUrl": "https://accounts.example/token",
                       "authorizationUrl": "https://accounts.example/authorize",
                       "revocationUrl": "https://accounts.example/revoke"}
        self.publish()
        self.account = "staff-id"
        self.service_calls = []

        async def get(url, headers, params=None):
            self.service_calls.append((url, headers, params))
            return {"id": self.account} if url.endswith("/me") else {"results": [1]}
        self.enterContext(patch.object(protocol, "get_json", get))
        self.enterContext(patch.object(connector_api_oauth, "addresses", return_value=["192.0.2.1"]))
        self.discovery = self.enterContext(patch.object(mcp_http, "list_tools", return_value=[
            {"name": "my_items", "inputSchema": {"type": "object", "properties": {
                "page": {"type": "integer"}, "owner": {"type": "string"}}}}, {"name": "admin_only"}]))
        self.invoked = self.enterContext(patch.object(mcp_http, "call", return_value="approved content"))
        self.revoked = self.enterContext(patch.object(protocol, "revoke", return_value=True))
        self.exchange = self.enterContext(patch.object(protocol, "_submit", return_value={
            "token_type": "Bearer", "access_token": "synthetic-access", "refresh_token": "synthetic-refresh",
            "expires_in": 1800}))

    def publish(self, *extra):
        Path(self.cfg.connector_bindings_file).write_text(json.dumps(
            {"schemaVersion": 1, "authorizationServers": {"company": self.issuer}, "bindings": [self.item, *extra]}))

    def use_api(self, flow="authorizationCodePkce"):
        self.item.pop("personalHeader")
        self.item.update(flow=flow, issuerRef="company", clientId="public-app", scopes=["items.read"],
                         url="https://resource.example/v1", transport="httpsApi")
        self.tool.update(path="/items")
        self.publish()

    async def providers(self, who="alice"):
        reply = await self.req("GET", "/mcp-servers/oauth/providers", who)
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertNotIn("fixture-app-key", reply.text)
        return [i for i in reply.json()["providers"] if i.get("managed")]

    async def begin(self, connector="one", index=0):
        binding = (await self.providers())[index]
        spec = {"revision": binding["revision"]}
        if binding["flow"] == "personalKey":
            spec["key"] = "personal-" + connector
        reply = await self.req("POST", "/mcp-servers/oauth/start", "alice",
                               json={"provider": binding["id"], "connectorId": connector, "server": spec})
        self.assertEqual(reply.status_code, 200, reply.text)
        return reply.json()

    async def callback(self, started, issuer="https://accounts.example"):
        query = parse_qs(urlsplit(started["authorizationUrl"]).query)
        self.assertEqual(query["resource"], [self.item["url"]])
        self.assertEqual(query["code_challenge_method"], ["S256"])
        await self.req("GET", "/mcp-servers/oauth/callback",
                       params={"code": "one-use", "state": query["state"][0], "iss": issuer})
        return await self.status(started)

    async def status(self, started):
        reply = await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], "alice")
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertNotIn("personal-one", reply.text)
        self.assertNotIn("synthetic-access", reply.text)
        return reply.json()

    async def instance(self, connector="one"):
        start = await self.begin(connector)
        status = await self.callback(start) if start["state"] == "pending" else await self.status(start)
        self.assertEqual(status["state"], "connected", status)
        return {"name": connector, "id": connector, "templateKey": "managed:demo", "oauth": status["oauth"],
                "type": "http", "url": self.item["url"], "approvedTarget": self.item["url"],
                "approved": True, "enabled": True, "enabledTools": ["my_items"], "tags": ["demo"]}

    async def connect(self, connector="one"):
        item = await self.instance(connector)
        reply = await self.req("POST", "/mcp-servers/preflight", "alice", json=item)
        self.assertEqual(reply.status_code, 200, reply.text)
        reply = await self.req("POST", "/mcp-servers/probe", "alice", json=item)
        self.assertTrue(reply.json()["ok"], reply.text)
        reply = await self.req("POST", "/mcp-servers/upsert", "alice", json={"server": item})
        self.assertEqual(reply.status_code, 200, reply.text)
        reply = await self.req("GET", "/mcp-servers?conversation=true", "alice")
        self.assertEqual(reply.json()["managedBindings"][0]["actor"], "user" if self.tool["scope"] == "self" else "service")
        row = next(r for r in reply.json()["personal"] if r["id"] == connector)
        self.assertTrue(row["readAvailable"])
        self.assertFalse(row["headers"])
        self.assertNotIn("fixture-app-key", reply.text)
        body = {"pluginIds": [], "personalMcpServers": [connector], "conversationId": "fixture-chat",
                "connectorSelection": {"kind": "personal", "name": connector, "id": connector,
                                       "mode": "read", "revision": row["readRevision"]}}
        reply = await self.req("POST", "/plugins/conversation-grant", "alice", json=body)
        self.assertEqual(reply.status_code, 200, reply.text)
        self.ticket = reply.json()["mcpGrant"]["ticket"]
        return verify_claims(self.ticket, token_type="plugin-mcp")

    async def call(self, claims, connector="one", name="my_items", **arguments):
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            return await gateway.call_tool(session, client, claims, connector, name, arguments)


class ResourceBindings(ResourceFixture):
    async def test_approved_mcp_with_independent_keys_and_no_legacy_dispatch(self):
        self.assertFalse(await self.providers("bob"))
        claims = await self.connect()
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")
            self.assertNotIn("personal-one", str(alice.mcp_servers))
            self.assertNotIn("fixture-app-key", str(alice.mcp_servers))
            plan = await gateway.authorized_servers(session, alice, claims)
            self.assertNotIn("personal-one", str(plan))
            self.assertNotIn("soduWorkRunOn", plan["one"])
            self.assertEqual((await mcp_servers.runtime_for_dispatch(session, client=alice))[1]["servers"], {})
            with self.assertRaises(ValueError):
                await mcp_servers.runtime_for_dispatch(session, ["one"], client=alice, materialize=False)
            with self.assertRaises(ValueError):
                mcp_servers.runtime_payload(alice.mcp_servers)
            listing = await gateway.list_tools(session, alice, claims, "one")
            self.assertEqual([t["name"] for t in listing["tools"]], ["my_items"])
            self.assertNotIn("owner", str(listing))
        for args in ({"name": "admin_only"}, {"owner": "elsewhere"}, {"page": True}, {"page": "1"}, {"other": 1}):
            with self.assertRaises(ValueError):
                await self.call(claims, **args)
        self.invoked.assert_not_called()
        await self.call(claims, page=1)
        spec, _, arguments, _ = self.invoked.call_args.args
        self.assertEqual(arguments, {"owner": self.account, "page": 1})
        self.assertEqual(spec["headers"], {"X-Company": "fixture-app-key", "X-Credential": "personal-one"})
        self.key.write_text("rotated-key")
        await self.call(claims)
        self.assertEqual(self.invoked.call_args.args[0]["headers"]["X-Company"], "rotated-key")
        self.key.unlink()
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.assertEqual(self.invoked.call_count, 2)

    async def test_managed_result_cannot_reflect_an_injected_subject(self):
        claims = await self.connect()
        self.invoked.return_value = {"data": {"owner": self.account}}
        with self.assertRaises(ValueError) as rejected:
            await self.call(claims)
        self.assertNotIn(self.account, str(rejected.exception))

    async def test_resource_and_user_isolation(self):
        item = await self.instance()
        for tampered in ({"url": "https://other.example", "approvedTarget": "https://other.example"},
                         {"headers": {"X-Other": "example"}}, {"enabledTools": []}, {"enabledTools": ["other"]},
                         {"templateKey": "managed:another"}, {"id": "other"}):
            result = await self.req("POST", "/mcp-servers/preflight", "alice", json={**item, **tampered})
            self.assertEqual(result.status_code, 400, tampered)
        result = await self.req("POST", "/mcp-servers/preflight", "bob", json=item)
        self.assertEqual(result.status_code, 400)
        claims = await self.connect()
        self.item["userIds"] = ["bob"]
        self.publish()
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.assertFalse(await self.providers())
        self.invoked.assert_not_called()

    async def test_failed_verification_never_expands_permissions(self):
        claims = await self.connect()
        self.discovery.return_value[0]["annotations"] = {"destructiveHint": True}
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.invoked.assert_not_called()
        self.discovery.return_value[0].pop("annotations")
        fields = self.discovery.return_value[0]["inputSchema"]["properties"]
        fields["owner"]["type"] = "integer"
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.invoked.assert_not_called()
        fields["owner"]["type"] = "string"
        self.invoked.return_value = {"body": "fixture-app-key"}
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.item["version"] += 1
        self.publish()
        with self.assertRaises(ValueError):
            await self.call(claims)
        self.assertEqual(self.invoked.call_count, 1)

    async def test_unknown_api_pkce_refresh_account_switch_and_withdrawal(self):
        self.use_api()
        rejected = await self.callback(await self.begin(), "https://elsewhere.example")
        self.assertEqual(rejected["state"], "needs_auth")
        self.exchange.assert_not_called()
        claims = await self.connect()
        await self.call(claims, page=2)
        self.assertEqual(self.service_calls[-1], ("https://resource.example/v1/items", {
            "Authorization": "Bearer synthetic-access", "X-Company": "fixture-app-key"}, {"page": 2, "owner": "staff-id"}))
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            await self.call(claims)
        self.assertEqual(self.exchange.call_args.args[2]["grant_type"], "refresh_token")
        self.account = "other-account"
        self.assertEqual((await self.callback(await self.begin()))["state"], "account_changed")
        self.account = "staff-id"
        second = await self.connect("two")
        result = await self.req("DELETE", "/mcp-servers/one", "alice")
        self.assertTrue(result.json()["upstreamRevoked"])
        self.revoked.assert_awaited_once()
        with self.assertRaises(ValueError):
            await self.call(claims)
        await self.call(second, "two")

    async def test_machine_grants_cannot_claim_self_scope(self):
        self.use_api("clientCredentials")
        self.item.update(clientSecretRef="DEMO", tokenAuth="client_secret_basic")
        self.publish()
        self.assertFalse(await self.providers())
        self.tool.update(scope="resource", fixed={"team": "quality"})
        self.publish()
        claims = await self.connect()
        await self.call(claims)
        self.assertEqual(self.exchange.call_args.args[2]["grant_type"], "client_credentials")
        self.assertEqual(self.service_calls[-1][2], {"team": "quality"})
        with self.assertRaises(ValueError):
            await self.call(claims, team="other")

    async def test_studio_receives_only_allowed_header_names_and_can_use_dual_auth(self):
        personal, = await self.providers()
        self.assertEqual(personal["credentialHeaders"], ["X-Credential", "X-Company"])
        self.item.pop("personalHeader")
        self.item.update(flow="authorizationCodePkce", issuerRef="company", clientId="public-app",
                         scopes=["items.read"])
        self.publish()
        login, = await self.providers()
        self.assertEqual(login["credentialHeaders"], ["Authorization", "X-Company"])
        self.assertNotIn("DEMO", json.dumps(login))
        self.assertFalse(await self.providers("bob"))
        claims = await self.connect()
        await self.call(claims)
        self.assertEqual(self.invoked.call_args.args[0]["headers"],
                         {"Authorization": "Bearer synthetic-access", "X-Company": "fixture-app-key"})

    async def test_static_service_credential_and_invalid_catalog(self):
        self.item.pop("personalHeader")
        self.item.update(flow="organizationKey")
        self.tool.update(scope="resource", fixed={"owner": "team"})
        self.publish()
        claims = await self.connect()
        await self.call(claims)
        self.assertEqual(self.invoked.call_args.args[0]["headers"], {"X-Company": "fixture-app-key"})
        self.publish(self.item)
        self.assertFalse(await self.providers())
        with self.assertRaises(ValueError):
            managed_bindings.deployment()
        self.item["settings"] = "not a supported policy"
        self.publish()
        self.assertFalse(await self.providers())

    async def test_cancel_and_late_callback(self):
        self.use_api()
        started = await self.begin()
        result = await self.req("POST", "/mcp-servers/oauth/cancel/" + started["attemptId"], "alice")
        self.assertEqual(result.json()["state"], "cancelled")
        self.assertEqual((await self.callback(started))["state"], "cancelled")
        self.exchange.assert_not_called()

    async def test_example_and_secret_boundaries(self):
        self.cfg.connector_bindings_file = str(Path(__file__).with_name("managed-bindings.example.json"))
        with self.assertRaises(ValueError):
            managed_bindings.check_deployment()
        for ref in ("WORK_GATEWAY", "REPORTS_CLIENT"):
            (self.key.parent / ref).write_text("example-mounted-value")
        self.assertEqual(managed_bindings.check_deployment(), 3)
        self.assertFalse(await self.providers())
        for ref in ("../DEMO", "DEMO/child", "unapproved"):
            with self.assertRaises(ValueError):
                managed_bindings.secret(ref)
        self.key.write_text("line1\nline2")
        with self.assertRaises(ValueError):
            managed_bindings.secret("DEMO")

    async def test_self_requires_identity_and_pinned_argument(self):
        self.tool.update(fixed={}, parameters={"owner": "string"})
        self.publish()
        self.assertFalse(await self.providers())
        self.tool.update(fixed={"owner": "$subject"}, parameters={})
        self.item["personalHeader"] = "Authorization"
        self.publish()
        claims = await self.connect()
        await self.call(claims)
        self.assertEqual(self.invoked.call_args.args[0]["headers"]["Authorization"], "Bearer personal-one")
        self.item["organizationHeader"] = "authorization"
        self.publish()
        self.assertFalse(await self.providers())

    async def test_mixed_credential_identity_error_envelopes(self):
        for error in ({"ok": False}, {"error": "denied"}, {"errors": ["bad"]}, {"success": False}):
            with patch.object(protocol, "get_json", return_value={"id": "guest", **error}):
                entry = (await self.providers())[0]
                reply = await self.req("POST", "/mcp-servers/oauth/start", "alice", json={
                    "provider": entry["id"], "connectorId": "one",
                    "server": {"revision": entry["revision"], "key": "synthetic"}})
                self.assertEqual(reply.status_code, 400, reply.text)
        self.use_api()
        with patch.object(protocol, "get_json", return_value={"id": "guest", "ok": False}):
            self.assertEqual((await self.callback(await self.begin()))["state"], "needs_auth")
        self.invoked.assert_not_called()

    async def test_rotated_refresh_survives_interrupted_identity_check(self):
        self.use_api()
        claims = await self.connect()
        self.exchange.return_value["refresh_token"] = "replacement"
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            with patch.object(protocol, "get_json", side_effect=oauth.AuthorizationUnavailable("retry")):
                with self.assertRaises(oauth.AuthorizationUnavailable):
                    await self.call(claims)
            self.assertFalse(any(s[0].endswith("/items") for s in self.service_calls))
            await self.call(claims)
        self.assertEqual(self.exchange.call_args.args[2]["refresh_token"], "replacement")
        self.assertTrue(self.service_calls[-1][0].endswith("/items"))

    async def test_replacement_hint_and_disabled_stale_grant(self):
        claims = await self.connect()
        row = (await self.req("GET", "/mcp-servers", "alice")).json()["personal"][0]
        self.item["label"] = "Renamed"
        self.publish()
        await self.call(claims)
        self.item["version"] += 1
        self.publish()
        reply = await self.req("POST", "/mcp-servers/probe", "alice", json=row)
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(reply.json()["connectionState"], "needs_auth")
        self.assertTrue(reply.json()["requiresNewConnection"])
        reply = await self.req("PUT", "/mcp-servers", "alice", json={"servers": [{**row, "enabled": False}]})
        self.assertEqual(reply.status_code, 200, reply.text)
        reply = await self.req("PUT", "/mcp-servers", "alice", json={"servers": [row]})
        self.assertEqual(reply.status_code, 400)
        reply = await self.req("PATCH", "/mcp-servers/selection", "alice", json={
            "changes": [{"kind": "personal", "id": row["id"], "enabled": True}]})
        self.assertEqual(reply.status_code, 409)
        with self.assertRaises(ValueError):
            await self.call(claims)

    async def test_unverified_resource_never_offers_in_place_renewal(self):
        self.item.pop("identityUrl")
        self.item.pop("identityPath")
        self.tool.update(scope="resource", fixed={"owner": "team"})
        self.publish()
        row = await self.instance()
        reply = await self.req("POST", "/mcp-servers/upsert", "alice", json={"server": row})
        self.assertEqual(reply.status_code, 200, reply.text)
        reply = await self.req("POST", "/mcp-servers/probe", "alice", json=row)
        self.assertEqual(reply.json()["connectionState"], "configured")
        self.assertTrue(reply.json()["requiresNewConnection"])
        self.discovery.side_effect = mcp_http.AuthorizationRejected("denied")
        reply = await self.req("POST", "/mcp-servers/probe", "alice", json=row)
        self.assertEqual(reply.json()["connectionState"], "needs_auth")
        self.assertTrue(reply.json()["requiresNewConnection"])

    async def test_http_gateway_rechecks_membership_and_identity_for_each_read(self):
        from app.api import task_mcp
        self.app.include_router(task_mcp.router)
        self.item.update(orgIds=["skill-fixture-org"], userIds=[])
        self.use_api()
        await self.connect()

        async def invoke(arguments):
            response = await self.http.post("/api/v1/mcp", headers={"Authorization": "Bearer " + self.ticket},
                json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "plugin_mcp_call",
                      "arguments": {"server": "one", "tool": "my_items", "arguments": arguments}}})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertNotIn("synthetic-access", response.text)
            self.assertNotIn("fixture-app-key", response.text)
            return response.json()["result"]["isError"]

        self.assertFalse(await invoke({"page": 1}))
        self.assertTrue(await invoke({"owner": "other"}))
        self.account = "switched"
        self.assertTrue(await invoke({"page": 2}))
        self.account = "staff-id"
        async with self.sessions() as session:
            user = await session.get(models.User, "alice")
            user.org_id = "another-organization"
            await session.commit()
        self.assertTrue(await invoke({"page": 3}))
        self.assertFalse(await self.providers())
        self.assertEqual([p for url, _, p in self.service_calls if url.endswith("/items")],
                         [{"owner": "staff-id", "page": 1}])

    async def test_callback_after_policy_change_cannot_issue_tokens(self):
        self.use_api()
        pending = await self.begin()
        self.item["environment"] = "production"
        self.publish()
        self.assertEqual((await self.callback(pending))["state"], "needs_auth")
        self.item["environment"] = "test"
        self.publish()
        self.assertEqual((await self.callback(pending))["state"], "needs_auth")
        self.exchange.assert_not_called()
