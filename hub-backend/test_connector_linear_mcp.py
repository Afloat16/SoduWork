"""Exercise the gated Linear adapter through isolated Hub, Runner and HTTP transport boundaries."""
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import test_connector_foundations as foundations
from app import models
from app.services import connector_linear_mcp as linear, connector_oauth as oauth, mcp_http, mcp_servers


class LinearPilot(unittest.IsolatedAsyncioTestCase):
    req = foundations.ConnectorFoundations.req
    started = foundations.ConnectorFoundations.started

    async def asyncSetUp(self):
        await foundations.ConnectorFoundations.asyncSetUp(self)
        self.cfg.connector_linear_mcp_enabled = True
        self.workspace = "workspace-a"
        self.token = "synthetic-linear-access"
        self.refresh = "synthetic-refresh"
        self.scope = "read"
        self.status = 200
        self.remote = []
        self.catalog = {"get_workspace": [], "get_user": ["query"], "list_issues": ["limit", "cursor"],
                        "list_teams": ["limit", "cursor"], "unreviewed": []}
        self.meta = {"issuer": linear.ISSUER, "authorization_endpoint": linear.ISSUER + "/authorize",
                     "token_endpoint": linear.ISSUER + "/token", "client_id_metadata_document_supported": True,
                     "authorization_response_iss_parameter_supported": True,
                     "code_challenge_methods_supported": ["S256"], "token_endpoint_auth_methods_supported": ["none"]}
        self.platform.stop()
        self.platform = patch.object(oauth, "request_json", self.platform_call)
        self.platform.start()
        self.bundle = patch("app.services.skills.bundled_root", return_value=str(Path(__file__).resolve().parents[1] / "skills"))
        self.bundle.start()
        self.enterContext(patch.object(mcp_http, "_opener", return_value=self))

    async def asyncTearDown(self):
        self.bundle.stop()
        await foundations.ConnectorFoundations.asyncTearDown(self)

    async def platform_call(self, url, *, data=None, token=None):
        self.calls.append((url, data, token))
        if url == linear.ISSUER + "/.well-known/oauth-protected-resource/mcp/readonly":
            return {"resource": linear.RESOURCE, "authorization_servers": [linear.ISSUER], "scopes_supported": ["read"]}
        if url == linear.ISSUER + "/.well-known/oauth-authorization-server":
            return self.meta
        self.assertEqual(url, linear.ISSUER + "/token")
        self.assertEqual(data["resource"], linear.RESOURCE)
        self.assertNotIn("client_secret", data)
        return {"access_token": self.token, "refresh_token": self.refresh, "expires_in": 3600, "scope": self.scope}

    def open(self, request, timeout):
        self.assertEqual(request.full_url, "https://mcp.linear.app/mcp/readonly")
        self.assertEqual(request.get_header("Authorization"), "Bearer " + self.token)
        if self.status != 200:
            raise HTTPError(request.full_url, self.status, "private-provider-detail", {}, io.BytesIO())
        payload = json.loads(request.data)
        if payload["method"] == "initialize":
            data = {"protocolVersion": "2025-11-25"}
        elif payload["method"] == "notifications/initialized":
            return io.BytesIO()
        elif payload["method"] == "tools/list":
            data = {"tools": [{"name": name, "inputSchema": {"type": "object", "properties": {k: {} for k in keys}}}
                              for name, keys in self.catalog.items()]}
        else:
            self.assertEqual(payload["method"], "tools/call")
            params = payload["params"]
            self.remote.append((params["name"], params["arguments"]))
            body = {"get_workspace": {"id": self.workspace}, "get_user": {"id": "private-user", "name": "A"},
                    "list_issues": {"issues": [{"id": "item", "title": "Review", "secret": "unexpected-data"}],
                                    "hasNextPage": True, "cursor": "next-page"},
                    "list_teams": {"teams": [{"id": "team"}], "hasNextPage": False}}[params["name"]]
            data = {"content": [{"type": "text", "text": json.dumps(body)}]}
        response = io.BytesIO(json.dumps({"jsonrpc": "2.0", "id": payload["id"], "result": data}).encode())
        response.headers = {"Content-Type": "application/json"}
        response.status = 200
        return response

    async def login(self, key="connection-a", issuer=linear.ISSUER):
        started = await self.started(provider="linear", connector_id=key)
        query = started["query"]
        self.assertEqual(query["scope"], ["read"])
        self.assertEqual(query["resource"], [linear.RESOURCE])
        self.assertEqual(query["code_challenge_method"], ["S256"])
        self.assertEqual(query["client_id"], [self.cfg.hub_public_url + "/api/v1/mcp-servers/oauth/linear-client.json"])
        await self.req("GET", "/mcp-servers/oauth/callback",
                       params={"state": query["state"][0], "code": "fixture", "iss": issuer})
        status = await self.req("GET", "/mcp-servers/oauth/status/" + started["attemptId"], who="alice")
        self.assertNotIn("private-user", status.text)
        self.assertNotIn(self.token, status.text)
        return status.json()

    async def save(self, key="connection-a"):
        result = await self.login(key)
        self.assertEqual(result["state"], "connected")
        spec = {"id": key, "name": key, "type": "stdio", "templateKey": "connector-linear",
                "env": {}, "enabledTools": list(linear.READS), "enabled": True,
                "approved": True, "approvedTarget": "connector-linear", "oauth": result["oauth"]}
        reply = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": spec})
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertNotIn(self.token, reply.text)
        return next(item for item in reply.json()["personal"] if item["id"] == key)

    async def runtime(self, key="connection-a"):
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            _, payload = await mcp_servers.runtime_for_dispatch(session, [key], client=client, materialize=False)
            return payload["servers"][key]

    async def test_opt_in_metadata_pinning_and_login_scope(self):
        url = "/api/v1/mcp-servers/oauth/linear-client.json"
        self.cfg.connector_linear_mcp_enabled = False
        self.assertEqual((await self.http.get(url)).status_code, 404)
        self.assertNotIn("linear", (await self.req("GET", "/mcp-servers/oauth/providers", who="alice")).text)
        body = {"provider": "linear", "connectorId": "new"}
        self.assertEqual((await self.req("POST", "/mcp-servers/oauth/start", who="alice", json=body)).status_code, 400)
        self.assertEqual(self.calls, [])
        self.cfg.connector_linear_mcp_enabled = True
        doc = (await self.http.get(url)).json()
        self.assertEqual(doc["client_id"], self.cfg.hub_public_url + url)
        self.assertEqual(doc["redirect_uris"], [self.cfg.hub_public_url + "/api/v1/mcp-servers/oauth/callback"])
        self.assertNotIn("secret", json.dumps(doc))
        self.assertEqual((await self.login(issuer="https://other.invalid"))["state"], "needs_auth")
        self.assertEqual(len(self.calls), 2)
        self.scope = "read write"
        self.assertEqual((await self.login())["state"], "needs_auth")
        self.assertFalse(self.remote)
        self.meta["token_endpoint"] = "https://other.invalid/token"
        self.assertEqual((await self.req("POST", "/mcp-servers/oauth/start", who="alice", json=body)).status_code, 400)

    async def test_runner_uses_fixed_readonly_tools_and_never_inherits_legacy_credentials(self):
        from runner_main import Runner
        row = await self.save()
        runtime = await self.runtime()
        self.assertNotIn("LINEAR_API_KEY", runtime["env"])
        self.assertEqual(runtime["env"]["ALLOW_WRITES"], "false")
        self.assertFalse(linear.handles({"command": "soduwork-connector", "args": ["linear"],
                                         "env": {"LINEAR_API_KEY": "private-legacy-key"}}))
        runner = object()
        probe = await Runner._mcp(runner, {"op": "mcp.probe", "spec": {**runtime, "name": row["name"]}})
        self.assertTrue(probe.get("data", {}).get("authenticationTested"), probe)
        self.assertNotIn("private-user", json.dumps(probe))
        tools = await Runner._mcp(runner, {"op": "mcp.list", "spec": runtime})
        self.assertEqual({tool["name"] for tool in tools["data"]["tools"]}, set(linear.READS) - {"get_viewer"})
        call = {"op": "mcp.call", "spec": runtime, "tool": "list_issues", "arguments": {"first": 3, "after": "page"}}
        page = await Runner._mcp(runner, call)
        self.assertEqual(page["data"]["result"]["data"]["issues"]["pageInfo"]["endCursor"], "next-page")
        self.assertNotIn("unexpected-data", json.dumps(page))
        self.assertEqual(self.remote[-1], ("list_issues", {"limit": 3, "cursor": "page"}))
        self.assertTrue((await Runner._mcp(runner, {**call, "tool": "list_teams", "arguments": {}}))["ok"])
        before = len(self.remote)
        self.assertFalse((await Runner._mcp(runner, {**call, "tool": "get_viewer", "arguments": {}}))["ok"])
        for override in [{"tool": "unreviewed"}, {"tool": "create_issue"}, {"arguments": {"team": "other"}},
                         {"spec": {**runtime, "args": ["google-drive"]}}, {"spec": {**runtime, "allowedTools": []}},
                         {"spec": {**runtime, "url": "https://other.invalid"}}, {"spec": {**runtime, "enabledTools": []}}]:
            self.assertFalse((await Runner._mcp(runner, {**call, **override}))["ok"])
        self.assertEqual(len(self.remote), before)
        self.cfg.connector_linear_mcp_enabled = False
        with self.assertRaises(ValueError):
            await self.runtime()

    async def test_personal_preflight_probe_and_revocation_before_saving(self):
        from runner_main import Runner

        class Local:
            id, host, version = "runner", "local", "1.12.91"

            async def call(self, op, body, **kwargs):
                return await Runner._mcp(self, {"op": op, **body})

        login = await self.login()
        spec = {"id": "connection-a", "name": "project", "type": "stdio", "templateKey": "connector-linear",
                "enabledTools": ["list_issues"], "enabled": True, "approved": True,
                "approvedTarget": "connector-linear", "oauth": login["oauth"]}
        preflight = await self.req("POST", "/mcp-servers/preflight", who="alice", json=spec)
        self.assertEqual(preflight.status_code, 200, preflight.text)
        with patch("app.services.runner_hub.for_client", return_value=Local()):
            for self.status, state in [(200, "verified"), (403, "needs_auth"), (503, "error")]:
                probe = await self.req("POST", "/mcp-servers/probe", who="alice", json=spec)
                self.assertEqual(probe.status_code, 200, probe.text)
                self.assertEqual(probe.json()["connectionState"], state, probe.text)
                self.assertEqual(probe.json()["authenticationTested"], state == "verified")
                self.assertEqual(probe.json()["tools"], ["list_issues"])
                self.assertNotIn("private-", probe.text)
                self.assertNotIn(self.token, probe.text)

    async def test_workspace_reconnect_revocation_and_drift_fail_closed(self):
        await self.save()
        runtime = await self.runtime()
        self.workspace = "workspace-b"
        self.assertEqual((await self.login())["state"], "account_changed")
        await self.save("connection-b")
        self.assertEqual(mcp_servers.probe_sync({**runtime, "name": "old"})["connectionState"], "needs_auth")
        self.assertEqual(mcp_servers.probe_sync({**await self.runtime("connection-b"), "name": "new"})["connectionState"],
                         "verified")
        self.workspace = "workspace-a"
        self.status = 401
        self.assertEqual(mcp_servers.probe_sync({**runtime, "name": "old"})["connectionState"], "needs_auth")
        self.status = 200
        del self.catalog["get_workspace"]
        result = mcp_servers.probe_sync({**runtime, "name": "old"})
        self.assertFalse(result["ok"])
        self.assertNotIn("private-", json.dumps(result))

    async def test_reconnect_does_not_replace_personal_keys_or_reuse_tokens_on_other_providers(self):
        key = {"id": "personal", "name": "personal", "type": "stdio", "templateKey": "connector-linear",
               "env": {"LINEAR_API_KEY": "legacy-key"}, "enabledTools": ["get_viewer"], "enabled": True,
               "approved": True, "approvedTarget": "connector-linear"}
        reply = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": key})
        self.assertEqual(reply.status_code, 200, reply.text)
        reply = await self.req("POST", "/mcp-servers/oauth/start", who="alice",
                               json={"provider": "linear", "connectorId": "personal"})
        self.assertEqual(reply.status_code, 400)
        self.assertEqual((await self.runtime("personal"))["env"]["LINEAR_API_KEY"], "legacy-key")
        first = await self.save()
        result = await self.login()
        self.assertEqual(result["previousConnectionId"], first["oauth"]["connectionId"])
        updated = {**first, "oauth": result["oauth"]}
        reply = await self.req("POST", "/mcp-servers/upsert", who="alice", json={"server": updated, "original": first})
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual((await self.runtime())["env"][linear.TOKEN], self.token)
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            for changes in [{"args": ["google-drive"]}, {"url": "https://other.invalid"}, {"id": "personal"},
                            {"enabledTools": ["create_issue"]}, {"command": "unapproved"}, {"oauth": first["oauth"]}]:
                with self.assertRaises(ValueError):
                    await oauth.resolve(session, client, {**updated, **changes})
        self.cfg.connector_linear_mcp_enabled = False
        self.assertEqual((await self.runtime("personal"))["env"]["LINEAR_API_KEY"], "legacy-key")

    async def test_rotating_refresh_verifies_workspace_before_dispatch(self):
        row = await self.save()
        async with self.sessions() as session:
            grant = await oauth.row_for(session, "token", row["oauth"]["connectionId"])
            await oauth.replace(session, grant, {**oauth.unpack(grant), "expiresAt": 1})
            await session.commit()
        self.workspace = "workspace-b"
        self.token = "synthetic-rotated-token"
        with self.assertRaises(oauth.AuthorizationExpired):
            await self.runtime()
        self.assertEqual(self.calls[-1][1]["grant_type"], "refresh_token")
        async with self.sessions() as session:
            grant = await oauth.row_for(session, "token", row["oauth"]["connectionId"])
            self.assertEqual(oauth.unpack(grant)["state"], "needs_auth")

    async def test_interrupted_identity_lookup_keeps_rotated_refresh_but_never_uses_unverified_access(self):
        row = await self.save()
        async with self.sessions() as session:
            grant = await oauth.row_for(session, "token", row["oauth"]["connectionId"])
            await oauth.replace(session, grant, {**oauth.unpack(grant), "expiresAt": 1})
            await session.commit()
        self.status = 503
        self.token = "synthetic-unverified-token"
        self.refresh = "synthetic-rotated-refresh"
        with self.assertRaises(oauth.AuthorizationUnavailable):
            await self.runtime()
        self.status = 403
        with self.assertRaises(oauth.AuthorizationUnavailable):
            await self.runtime()
        async with self.sessions() as session:
            grant = oauth.unpack(await oauth.row_for(session, "token", row["oauth"]["connectionId"]))
            self.assertEqual(grant["refreshToken"], self.refresh)
            self.assertNotEqual(grant["accessToken"], self.token)
        self.status = 200
        self.token = "synthetic-verified-token"
        self.assertEqual((await self.runtime())["env"][linear.TOKEN], self.token)
        self.assertEqual(self.calls[-1][1]["refresh_token"], self.refresh)


if __name__ == "__main__":
    unittest.main()
