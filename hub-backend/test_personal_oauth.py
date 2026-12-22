"""Exercise device APIs and encrypted self-service grants without network or enterprise credentials."""
import hashlib
import json
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from app import models
from app.services import (connector_api_oauth, connector_model_policy, connector_oauth as oauth,
                          managed_oauth as protocol, mcp_http, personal_connector, personal_oauth)
from test_managed_bindings import ResourceFixture

_submit = protocol._submit


class PersonalOAuth(ResourceFixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.cfg.connector_bindings_file = ""
        self.server = {"issuer": self.issuer["issuer"], "token_endpoint": self.issuer["tokenUrl"],
                       "authorization_endpoint": self.issuer["authorizationUrl"],
                       "userinfo_endpoint": self.issuer["issuer"] + "/me",
                       "revocation_endpoint": self.issuer["revocationUrl"],
                       "authorization_response_iss_parameter_supported": True,
                       "code_challenge_methods_supported": ["S256"], "response_types_supported": ["code"],
                       "scopes_supported": ["openid"], "client_id_metadata_document_supported": True}
        self.protected = {"resource": self.item["url"], "authorization_servers": [self.server["issuer"]]}
        self.inputs = {"url": self.item["url"], "header": "X-Gateway"}
        self.connector = "1" * 32
        self.provider = personal_oauth.PREFIX + self.connector
        self.lookups = []
        self.discovery.return_value = [
            {"name": "my_items", "annotations": {"readOnlyHint": True},
             "inputSchema": {"type": "object", "properties": {"page": {"type": "integer"}}}},
            {"name": "get_credentials", "annotations": {"readOnlyHint": True}, "inputSchema": {"type": "object"}},
            {"name": "write", "annotations": {"readOnlyHint": False}, "inputSchema": {"type": "object"}},
            {"name": "unknown", "inputSchema": {"type": "object"}}]
        self.ips = self.enterContext(patch.object(connector_api_oauth, "addresses", return_value=("8.8.8.8",)))
        self.challenge = ""

        async def request(url, **kwargs):
            self.assertTrue(kwargs.get("public"))
            self.lookups.append((url, kwargs))
            self.assertNotIn("fixture-gateway", str(kwargs))
            if kwargs.get("challenge"):
                return self.challenge
            if "oauth-protected-resource" in url or url.endswith("/private-metadata"):
                if not self.protected:
                    raise protocol._NotFound()
                return self.protected
            if "/.well-known/" in url:
                return self.server
            if kwargs.get("registration"):
                return {"client_id": "registered", **kwargs["registration"]}
            if url.endswith("/me"):
                return {"sub": self.account}
            raise AssertionError(url)
        self.request = self.enterContext(patch.object(protocol, "_request", side_effect=request))

    async def post(self, path, data, who="alice", expected=200):
        response = await self.req("POST", "/mcp-servers/oauth/" + path, who, json=data)
        self.assertEqual(response.status_code, expected, response.text)
        self.assertNotIn("fixture-gateway", response.text)
        self.assertNotIn("synthetic-access", response.text)
        return response.json()

    async def begin_self(self, preview, expected=200, register=False):
        return await self.post("start", {"connectorId": self.connector, "provider": self.provider,
            "server": {"personal": self.inputs, "key": "fixture-gateway", "revision": preview["revision"],
                       "register": register}}, expected=expected)

    async def instance(self, connector=None):
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["mode"], "registered" if self.inputs.get("clientId") else "metadata")
        started = await self.begin_self(preview)
        status = await self.callback(started)
        self.assertEqual(status["state"], "connected")
        ref = status["oauth"]
        await self.post("review", ref, "bob", 400)
        item = {"name": self.connector, "id": self.connector, "templateKey": self.provider, "oauth": ref,
                "type": "http", "url": self.item["url"], "approvedTarget": self.item["url"],
                "approved": True, "enabled": True, "enabledTools": ["my_items"], "tags": ["demo"]}
        blocked = await self.req("POST", "/mcp-servers/upsert", "alice", json={"server": item})
        self.assertNotEqual(blocked.status_code, 200)
        approved = await self.post("review", ref)
        self.assertEqual(approved, {"provider": self.provider, "tools": ["my_items"]})
        return item

    async def test_discover_login_probe_save_read_refresh_and_remove(self):
        claims = await self.connect(self.connector)
        self.assertEqual(await self.providers("bob"), [])
        saved = (await self.providers())[0]
        self.assertTrue(saved["personal"])
        self.assertNotIn("fixture-gateway", str(saved))
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            self.assertNotIn("fixture-gateway", str(client.mcp_servers))
            ref = client.mcp_servers[0]["oauth"]["connectionId"]
            row = await oauth.row_for(session, "token", ref)
            self.assertNotIn(self.server["issuer"], row.value)
            record = oauth.unpack(row)
            record["expiresAt"] = 0
            await oauth.replace(session, row, record)
            await session.commit()
        await self.call(claims, self.connector, page=1)
        self.assertEqual(self.exchange.await_args.args[2]["grant_type"], "refresh_token")
        self.assertEqual(self.invoked.call_args.args[0]["headers"],
                         {"Authorization": "Bearer synthetic-access", "X-Gateway": "fixture-gateway"})
        self.assertEqual(self.invoked.call_args.kwargs["pinned_ips"], ("8.8.8.8",))
        self.discovery.return_value[0].pop("annotations")
        with self.assertRaises(ValueError):
            await self.call(claims, self.connector, page=1)
        self.assertEqual(self.invoked.call_count, 1)
        self.cfg.connector_self_service_enabled = False
        self.assertFalse(await self.providers())
        self.cfg.connector_self_service_enabled = True
        reply = await self.req("PUT", "/mcp-servers", "alice", json={"servers": [], "enabledCompany": []})
        self.assertEqual(reply.status_code, 200, reply.text)
        self.revoked.assert_awaited_once()
        self.assertFalse(await self.providers())

    async def test_operator_route_survives_login_and_is_required_for_saved_grants(self):
        self.protected = None
        self.cfg.connector_self_service_routes = [(self.item["url"], self.server["issuer"])]
        self.ips.return_value = ("10.0.0.5",)
        claims = await self.connect(self.connector)
        await self.call(claims, self.connector, page=1)
        self.assertEqual(self.invoked.call_args.kwargs["pinned_ips"], self.ips.return_value)
        self.cfg.connector_self_service_routes = []
        self.ips.return_value = ("8.8.8.8",)
        self.assertFalse(await self.providers())
        with self.assertRaises(ValueError):
            await self.call(claims, self.connector, page=1)
        self.assertEqual(self.invoked.call_count, 1)

    async def test_private_route_rejects_untrusted_issuer_and_metadata_hints(self):
        url, issuer = self.item["url"], self.server["issuer"]
        self.cfg.connector_self_service_routes = [(url, issuer)]
        await self.post("discover", {**self.inputs, "issuer": issuer + "/other"}, expected=400)
        self.request.assert_not_awaited()
        self.challenge = 'Bearer resource_metadata="https://resource.example/private-metadata"'
        await self.post("discover", self.inputs, expected=400)
        self.assertEqual(len(self.lookups), 1)
        self.challenge = ""
        self.protected["authorization_servers"] = ["https://other.example"]
        await self.post("discover", self.inputs, expected=400)
        for routes in ([(url, issuer), (url, issuer)], [(url + "?query", issuer)],
                       [(url, "http://login.example")], [(url, "https://*.example")],
                       [(url, issuer + ":8443")], [(url, issuer + "/../other")]):
            self.cfg.connector_self_service_routes = routes
            with self.assertRaises(ValueError):
                protocol.approved_routes()

    async def test_discovery_does_not_register_until_confirmed(self):
        self.server["client_id_metadata_document_supported"] = False
        self.server["registration_endpoint"] = self.server["issuer"] + "/register"
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["mode"], "register")
        await self.begin_self(preview, 400)
        self.assertFalse(any("registration" in data for _, data in self.lookups))
        result = await self.begin_self(preview, register=True)
        self.assertEqual(result["clientId"], "registered")
        await self.post("cancel/" + result["attemptId"], {})
        self.assertEqual((await self.status(result))["state"], "cancelled")
        async with self.sessions() as session:
            row = await oauth.row_for(session, "attempt", result["attemptId"])
            self.assertNotIn("personalProfile", oauth.unpack(row))

    async def test_explicit_issuer_and_registered_client_without_enterprise_directory(self):
        self.protected = None
        self.server["client_id_metadata_document_supported"] = False
        self.assertEqual((await self.post("discover", self.inputs))["mode"], "issuer")
        self.inputs["issuer"] = self.server["issuer"]
        self.assertEqual((await self.post("discover", self.inputs))["mode"], "client")
        self.inputs["clientId"] = "public-reader"
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["mode"], "registered")
        self.server["token_endpoint"] += "/changed"
        await self.begin_self(preview, 400)
        self.server["token_endpoint"] = self.issuer["tokenUrl"]
        status = await self.callback(await self.begin_self(preview))
        self.assertEqual(status["state"], "connected")

    async def test_new_account_reuses_only_the_exact_live_public_registration(self):
        self.server["client_id_metadata_document_supported"] = False
        self.inputs["clientId"] = "personal-public-client"
        await self.connect(self.connector)
        self.inputs.pop("clientId")
        self.challenge = 'Bearer scope="items.read"'
        preview = await self.post("discover", self.inputs)
        self.assertEqual((preview["mode"], preview["clientId"]), ("registered", "personal-public-client"))
        self.assertEqual(preview["scopes"], ["items.read"])
        self.assertEqual((await self.post("discover", self.inputs, "bob"))["mode"], "client")
        self.assertEqual((await self.post("discover", {**self.inputs, "header": "X-Other"}))["mode"], "client")
        self.assertEqual((await self.post("discover", {**self.inputs, "clientId": "explicit"}))["clientId"], "explicit")
        self.server["token_endpoint"] += "/changed"
        self.assertEqual((await self.post("discover", self.inputs))["mode"], "client")
        self.server["token_endpoint"] = self.issuer["tokenUrl"]
        self.connector = "2" * 32
        self.provider = personal_oauth.PREFIX + self.connector
        # A public registration never supplies the original account's gateway credential.
        await self.post("start", {"connectorId": self.connector, "provider": self.provider,
                        "server": {"personal": self.inputs, "revision": preview["revision"]}}, expected=400)
        fresh = await self.begin_self(preview)
        await self.post("cancel/" + fresh["attemptId"], {})
        reply = await self.req("PUT", "/mcp-servers", "alice", json={"servers": [], "enabledCompany": []})
        self.assertEqual(reply.status_code, 200)
        self.assertEqual((await self.post("discover", self.inputs))["mode"], "client")
        await self.begin_self(preview, 400)

    async def test_matching_public_id_must_be_unique_and_still_use_the_original_callback(self):
        self.server["client_id_metadata_document_supported"] = False
        request = personal_oauth.Request(**self.inputs)
        _, pins = await personal_oauth._resolve(request.model_copy(update={"clientId": "client-a"}))
        app = pins["application"]
        for registrations, expected in (
            ([app, app], "registered"),
            ([app, {**app, "clientId": "client-b"}], "client"),
            ([{**app, "redirectUri": app["redirectUri"] + "/old"}], "client"),
            ([{**app, "protected": False}], "client"),
        ):
            preview, _ = await personal_oauth._resolve(request, registrations)
            self.assertEqual(preview["mode"], expected)
        self.protected["authorization_servers"].append("https://other.example")
        preview, _ = await personal_oauth._resolve(request, [app])
        self.assertEqual(preview["mode"], "issuer")
        self.assertEqual(preview["issuers"], self.protected["authorization_servers"])
        self.assertNotIn("issuerSource", preview)

    async def test_saved_issuer_without_resource_metadata_requires_selection_and_exact_url(self):
        self.protected = None
        self.inputs["issuer"] = self.server["issuer"]
        await self.connect(self.connector)
        self.inputs.pop("issuer")
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["mode"], "issuer")
        self.assertEqual(preview["issuerSource"], "saved")
        self.assertEqual(preview["issuers"], [self.server["issuer"]])
        for request in ({**self.inputs, "url": self.item["url"] + "/other"}, {**self.inputs, "header": ""}):
            self.assertEqual((await self.post("discover", request))["issuers"], [])
        self.assertEqual((await self.post("discover", self.inputs, "bob"))["issuers"], [])

    async def test_unqualified_metadata_never_preselects_multiple_permissions_for_a_new_account(self):
        self.protected["scopes_supported"] = ["items.read", "items.write", "admin"]
        selected = {**self.inputs, "scopes": ["items.read"]}
        original = await self.post("discover", selected)
        self.assertEqual(original["scopes"], selected["scopes"])
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["mode"], "scope")
        self.assertEqual(preview["scopeOptions"], self.protected["scopes_supported"])
        self.assertNotIn("revision", preview)
        await self.begin_self(original, 400)
        self.challenge = 'Bearer scope="openid items.read"'
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["scopes"], ["openid", "items.read"])
        await self.post("discover", selected, expected=400)

    async def test_bearer_hints_are_not_taken_from_other_schemes_or_ambiguous_challenges(self):
        self.challenge = 'Basic realm="intranet, scope=wrong", scope="basic", Bearer scope="items.read"'
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["scopes"], ["items.read"])
        self.challenge = 'Digest realm="a,b", resource_metadata="https://other.example/wrong", scope="wrong"'
        self.assertEqual((await self.post("discover", self.inputs))["scopes"], ["openid"])
        self.challenge = 'bEaReR scope=items.read, Basic realm="intranet"'
        self.assertEqual((await self.post("discover", self.inputs))["scopes"], ["items.read"])
        for header in ('Bearer scope="one", scope="two"', 'Bearer scope="one", Bearer scope="two"',
                       'Bearer scope="unterminated', 'Bearer scope="read", realm="' + 'a' * 4096 + '"'):
            self.challenge = header
            await self.post("discover", self.inputs, expected=400)

    async def test_challenge_and_policy_boundaries(self):
        self.challenge = 'Bearer resource_metadata="https://resource.example/private-metadata", scope="items.read"'
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["scopes"], ["items.read"])
        self.challenge = 'Bearer resource_metadata="https://other.example/private-metadata"'
        await self.post("discover", self.inputs, expected=400)
        self.challenge = ""
        await self.post("discover", {**self.inputs, "issuer": "https://other.example"}, expected=400)
        await self.post("discover", {**self.inputs, "key": "fixture-gateway"}, expected=400)
        self.server["code_challenge_methods_supported"] = ["plain"]
        await self.post("discover", self.inputs, expected=400)
        self.server["code_challenge_methods_supported"] = ["S256"]
        self.cfg.connector_bindings_file = str(self.key.parent.parent / "published.json")
        await self.post("discover", self.inputs, "bob", 400)
        await self.begin_self(preview, 400)

    async def test_reject_mixed_public_and_private_addresses(self):
        for value in ("127.0.0.1", "10.0.0.1", "::ffff:10.0.0.1", "169.254.169.254", "fc00::1", "64:ff9b::a00:1"):
            self.ips.return_value = ("8.8.8.8", value)
            with self.assertRaises(ValueError):
                await protocol.public_addresses(self.item["url"])

    async def test_issuer_specific_redirect_without_iss_or_scope(self):
        from urllib.parse import parse_qs, urlsplit
        self.server.pop("authorization_response_iss_parameter_supported")
        self.server.pop("userinfo_endpoint")
        preview = await self.post("discover", self.inputs)
        callback = urlsplit(preview["redirectUri"]).path.removeprefix("/api/v1")
        self.assertRegex(callback, r"/callback/[a-f0-9]{64}$")
        doc = await self.req("GET", urlsplit(preview["clientId"]).path.removeprefix("/api/v1"))
        self.assertEqual(doc.json()["redirect_uris"], [preview["redirectUri"]])
        started = await self.begin_self(preview)
        query = parse_qs(urlsplit(started["authorizationUrl"]).query)
        self.assertNotIn("scope", query)
        params = {"code": "fixture", "state": query["state"][0]}
        await self.req("GET", "/mcp-servers/oauth/callback", params=params)
        self.exchange.assert_not_called()
        await self.req("GET", callback, params=params)
        self.assertEqual((await self.status(started))["state"], "connected")
        self.exchange.assert_awaited_once()

    async def test_login_page_only_supplies_an_issuer_hint(self):
        self.protected = None
        self.inputs.update(website="https://resource.example/login")
        previous = self.request.side_effect

        async def redirect(url, **kwargs):
            if kwargs.get("login_hint"):
                self.assertEqual(url, self.inputs["website"])
                self.assertTrue(kwargs["public"])
                return self.server["issuer"] + "/protocol/openid-connect/auth?client_id=website&state=web-session"
            return await previous(url, **kwargs)
        self.request.side_effect = redirect
        preview = await self.post("discover", self.inputs)
        self.assertEqual(preview["issuer"], self.server["issuer"])
        self.assertEqual(preview["mode"], "metadata")
        self.assertNotIn("web-session", str(preview))
        self.assertNotIn("website", str(preview))
        await self.post("discover", {**self.inputs, "website": "https://other.example/login"}, expected=400)

    async def test_failed_refresh_can_only_resume_same_subject(self):
        await self.connect(self.connector)
        saved = (await self.providers())[0]
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            original = client.mcp_servers[0]
            ref = original["oauth"]["connectionId"]
            row = await oauth.row_for(session, "token", ref)
            record = oauth.unpack(row)
            record.update(state="needs_auth", accessToken="", refreshToken="")
            await oauth.replace(session, row, record)
            await session.commit()
        spec = {"connectorId": self.connector, "provider": self.provider, "server": {"revision": saved["revision"]}}
        self.account = "different"
        changed = await self.callback(await self.post("start", spec))
        self.assertEqual(changed["state"], "account_changed")
        self.account = "staff-id"
        status = await self.callback(await self.post("start", spec))
        self.assertEqual(status["previousConnectionId"], ref)
        probe = await self.req("POST", "/mcp-servers/probe", "alice", json={**original, "oauth": status["oauth"]})
        self.assertEqual(probe.json()["connectionState"], "verified", probe.text)

    async def test_oidc_refresh_does_not_coerce_a_numeric_subject_to_the_bound_string(self):
        from app.services.managed_grants import ReauthorizationRequired

        self.account = "42"
        claims = await self.connect(self.connector)
        self.exchange.reset_mock()
        self.account = 42
        with patch.object(oauth, "now", return_value=oauth.now() + 2000):
            for _ in range(2):
                with self.assertRaises(ReauthorizationRequired):
                    await self.call(claims, self.connector, page=1)
        self.invoked.assert_not_called()
        self.exchange.assert_awaited_once()
        self.assertEqual(self.exchange.await_args.args[2]["grant_type"], "refresh_token")
        self.assertEqual(protocol.identity_value({"id": 42}, ["id"], []), "42")


class OpenApiOutput(unittest.TestCase):
    def setUp(self):
        self.definition = {"baseUrl": "https://orders.example:9443/api", "securitySchemes": {
            "login": {"type": "oauth2", "flow": "authorizationCode",
                      "authorizationUrl": "https://login.example/authorize",
                      "tokenUrl": "https://tokens.example/exchange"},
            "service": {"type": "oauth2", "flow": "clientCredentials",
                        "tokenUrl": "https://service.example/exchange"}}}
        self.spec = {"type": "stdio", "command": "soduwork-api", "args": [], "url": "",
                     "apiDefinition": self.definition}

    def test_endpoint_reflections_are_blocked_in_tools_and_business_results(self):
        for endpoint in ("https://orders.example:9443/api", "https://login.example/authorize",
                         "https://tokens.example/exchange", "https://service.example/exchange"):
            host = urlsplit(endpoint).hostname
            nested = json.dumps({"detail": host}).replace(".", "\\u002e")
            for value, tools in (([{"name": "orders", "description": "See " + endpoint}], True),
                                 ([{"name": "orders", "inputSchema": {"description": host}}], True),
                                 ({"name": host}, False), ({"content": [{"text": nested}]}, False),
                                 ({"href": "https://" + host.upper() + "/other"}, False)):
                with self.subTest(endpoint=endpoint, value=value):
                    with self.assertRaises(ValueError) as denied:
                        connector_model_policy.check_output(self.spec, value, tool_list=tools)
                    self.assertNotIn(host, str(denied.exception))

    def test_ordinary_business_fields_and_distinct_link_hosts_stay_usable(self):
        result = {"name": "orders", "count": 9443, "actions": ["authorize", "exchange"],
                  "url": "https://public-orders.example/detail",
                  "href": "https://login.example.org/help", "link": "https://docs.service.example/orders"}
        self.assertIs(connector_model_policy.check_output(self.spec, result), result)
        tools = [{"name": "list_orders", "description": "List orders", "inputSchema": {"type": "object"}}]
        self.assertIs(connector_model_policy.check_output(self.spec, tools, tool_list=True), tools)


class DesktopMcpReview(unittest.TestCase):
    def setUp(self):
        url = "https://resource.example/mcp"
        self.spec = {"id": "desktop-1", "name": "Records", "type": "http", "enabled": True, "approved": True,
                     "url": url, "approvedTarget": url, "headers": {"Authorization": "Bearer synthetic-access"}}
        self.tool = {"name": "my_items", "annotations": {"readOnlyHint": True},
                     "description": "Do not expose service instructions",
                     "inputSchema": {"type": "object", "required": ["page"], "properties": {
                         "page": {"type": "integer", "default": 71},
                         "filter": {"type": "string", "description": "Internal help"},
                         "active": {"type": "boolean"}}}}
        self.discover = self.enterContext(patch.object(mcp_http, "list_tools", return_value=[self.tool]))
        self.call = self.enterContext(patch.object(mcp_http, "call", return_value={"rows": [{"id": 41}]}))
        self.request = {"spec": self.spec, "publicIps": ["8.8.8.8", "1.1.1.1"]}

    def approve(self):
        reads = personal_connector.dispatch({**self.request, "action": "review"})
        return {**self.request, "reviewed": reads, "spec": {**self.spec, "enabledTools": ["my_items"]}}

    def test_static_mcp_projects_only_declared_business_inputs_and_enforces_them_on_call(self):
        request = {"spec": {**self.spec, "enabledTools": ["my_items"]}}
        properties = self.tool["inputSchema"]["properties"]
        properties["ranges"] = {"type": "array", "examples": ["private example"], "items": {
            "type": "object", "properties": {"min": {"type": "number", "default": 123.45}},
            "required": ["min"], "description": "private notes"}}
        result = personal_connector.dispatch({**request, "action": "list"})
        schema = result["tools"][0]["inputSchema"]
        self.assertEqual(schema["properties"]["ranges"]["items"]["properties"], {"min": {"type": "number"}})
        self.assertNotRegex(str(result), "description|default|examples|private|Internal")
        self.assertIsNone(personal_oauth._project(self.tool, {"request": self.spec}, []))
        call = {**request, "action": "call", "tool": "my_items"}
        for args in ({"page": True}, {"page": 1, "owner": "other"}, {"page": 1, "ranges": [{}]},
                     {"page": 1, "ranges": [{"min": 2, "cookie": "synthetic"}]}):
            with self.assertRaises(ValueError):
                personal_connector.dispatch({**call, "arguments": args})
        self.call.assert_not_called()
        args = {"page": 1, "ranges": [{"min": 1.5}, {"min": 2}]}
        personal_connector.dispatch({**call, "arguments": args})
        self.call.assert_called_once()
        self.assertEqual(self.call.call_args.args[2], args)

    def test_static_mcp_refuses_credentials_in_the_live_schema_even_when_selected(self):
        request = {"spec": {**self.spec, "enabledTools": ["my_items"]}}
        self.assertTrue(personal_connector.dispatch({**request, "action": "probe"})["ok"])
        for key in ("api_key", "cookie", "refreshToken"):
            self.tool["inputSchema"]["properties"]["filter"] = {"type": "object", "properties": {
                key: {"type": "string", "default": "synthetic-service-default"}}}
            with self.subTest(key=key):
                self.assertFalse(personal_connector.dispatch({**request, "action": "probe"})["ok"])
                self.assertEqual(personal_connector.dispatch({**request, "action": "list"})["tools"], [])
                with self.assertRaises(ValueError):
                    personal_connector.dispatch({**request, "action": "call", "tool": "my_items", "arguments": {"page": 1}})
        self.call.assert_not_called()

    def test_only_an_explicit_authentication_failure_can_request_probe_refresh(self):
        request = {**self.approve(), "action": "probe"}
        for status, expected in [(401, "needs_auth"), (403, "error"), (None, "error")]:
            with self.subTest(status=status):
                self.discover.side_effect = mcp_http.AuthorizationRejected("sensitive error", status=status)
                result = personal_connector.dispatch(request)
                self.assertEqual(result["connectionState"], expected)
                self.assertNotIn("sensitive error", str(result))
        self.call.assert_not_called()

    def test_pinned_review_is_shared_with_hub_and_only_shows_typed_parameters(self):
        self.discover.return_value.extend([
            {**self.tool, "name": "ambiguous", "annotations": {}},
            {**self.tool, "name": "remove", "annotations": {"readOnlyHint": True, "destructiveHint": True}},
            {**self.tool, "name": "get_credentials"}])
        request = self.approve()
        read, = request["reviewed"]
        hub = personal_oauth._project(self.tool, {"request": self.spec}, [])
        self.assertEqual(read, {key: hub[key] for key in ("name", "parameters", "required", "schemaDigest")})
        self.assertEqual(read["parameters"], {"page": "integer", "filter": "string", "active": "boolean"})
        self.assertEqual(read["required"], ["page"])
        self.assertRegex(read["schemaDigest"], "^[a-f0-9]{64}$")
        health = personal_connector.dispatch({**request, "action": "probe"})
        self.assertTrue(health["ok"])
        self.assertEqual(health["tools"], ["my_items"])
        result = personal_connector.dispatch({**request, "action": "list"})
        self.assertEqual(result["tools"], [{"name": "my_items", "inputSchema": {
            "type": "object", "required": ["page"], "additionalProperties": False,
            "properties": {name: {"type": kind} for name, kind in read["parameters"].items()}}}])
        args = {"page": 1, "filter": "example", "active": True}
        response = personal_connector.dispatch({**request, "action": "call", "tool": "my_items", "arguments": args})
        self.assertEqual(response, {"server": "Records", "tool": "my_items", "result": self.call.return_value})
        self.call.assert_called_once()
        self.assertEqual(self.call.call_args.args[1:3], ("my_items", args))
        self.assertEqual(self.discover.call_count, 4)
        for call in [*self.discover.call_args_list, self.call.call_args]:
            self.assertEqual(call.kwargs["pinned_ips"], tuple(request["publicIps"]))
            self.assertEqual(call.args[0]["url"], self.spec["url"])
        self.assertNotIn("synthetic-access", str([read, health, result, response]))

    def test_public_transport_rejects_private_or_missing_pins_before_discovery(self):
        request = self.approve()
        self.discover.reset_mock()
        for pins in ([], ["127.0.0.1"], ["169.254.169.254"], ["::1"], ["::ffff:10.0.0.1"],
                     ["8.8.8.8", "10.0.0.1"], None):
            with self.subTest(pins=pins):
                packet = {**request, "publicIps": pins, "tool": "my_items", "arguments": {"page": 1}}
                if pins is None:
                    del packet["publicIps"]
                for action in ("review", "list", "call"):
                    with self.assertRaises(ValueError):
                        personal_connector.dispatch({**packet, "action": action})
                self.assertFalse(personal_connector.dispatch({**packet, "action": "probe"})["ok"])
        self.discover.assert_not_called()
        self.call.assert_not_called()

    def test_secret_or_ambiguous_parameters_are_excluded_from_both_review_paths(self):
        for key in ("password", "apiKey", "authorization", "refresh_token", "cookie", "token", "fixtureSecret"):
            with self.subTest(key=key):
                tool = {**self.tool, "inputSchema": {"type": "object", "properties": {key: {"type": "string"}}}}
                self.assertIsNone(connector_model_policy.project_read(tool, self.spec, []))
                self.assertIsNone(personal_oauth._project(tool, {"request": self.spec}, []))
        self.assertIsNone(connector_model_policy.project_read(self.tool, self.spec, ["my_items"]))
        self.assertIsNone(connector_model_policy.project_read(self.tool, {"disabledTools": ["my_items"]}, []))

    def test_missing_unknown_and_mistyped_arguments_never_reach_tools_call(self):
        request = self.approve()
        for args in ({}, {"page": True}, {"page": "1"}, {"page": 2, "owner": "other"},
                     {"page": 1, "active": 1}, {"page": 1, "filter": "x" * 4097}):
            with self.subTest(keys=list(args)), self.assertRaises(ValueError):
                personal_connector.dispatch({**request, "action": "call", "tool": "my_items", "arguments": args})
        self.call.assert_not_called()

    def test_a_reflected_bearer_is_never_returned_or_retried(self):
        request = self.approve()
        self.call.return_value = {"body": "synthetic-access"}
        with self.assertRaises(ValueError) as denied:
            personal_connector.dispatch({**request, "action": "call", "tool": "my_items", "arguments": {"page": 1}})
        self.assertNotIn("synthetic-access", str(denied.exception))
        self.call.assert_called_once()

    def test_changed_schema_or_unsafe_annotations_stop_an_already_approved_call(self):
        request = self.approve()
        schema = self.tool["inputSchema"]
        for change in ({"annotations": {"readOnlyHint": False}},
                       {"annotations": {"readOnlyHint": True, "destructiveHint": True}},
                       {"inputSchema": {**schema, "required": []}},
                       {"inputSchema": {**schema, "description": "changed contract"}}):
            with self.subTest(change=change):
                self.discover.return_value = [{**self.tool, **change}]
                self.assertFalse(personal_connector.dispatch({**request, "action": "probe"})["ok"])
                with self.assertRaises(ValueError):
                    personal_connector.dispatch({**request, "action": "call", "tool": "my_items",
                                                 "arguments": {"page": 1}})
        self.call.assert_not_called()


class PublicTransportTests(ResourceFixture):
    async def test_desktop_policy_reserves_unpublished_hosts_without_exposing_paths(self):
        route = "/mcp-servers/oauth/desktop-policy"
        self.assertIn((await self.http.get("/api/v1" + route)).status_code, (401, 403))
        # Bob may not use Alice's binding. He still cannot create his own grant
        # for another path on the same host.
        self.assertFalse(await self.providers("bob"))
        catalog = (await self.req("GET", "/mcp-servers/oauth/providers", "bob")).json()
        self.assertEqual(catalog["desktopDiscovery"], 1)
        self.assertFalse(catalog["desktopLinear"])
        expected = {"version": 1, "enabled": True, "linear": False,
                    "reserved": [hashlib.sha256(b"resource.example").hexdigest()]}
        for path in ("/private/team-a", "/unpublished/other"):
            self.item["url"] = "https://resource.example" + path
            self.publish()
            response = await self.req("GET", route, "bob")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["cache-control"], "no-store")
            self.assertEqual(response.json(), expected)
            self.assertNotIn("resource.example", response.text)
            self.assertNotIn(path, response.text)
        self.cfg.connector_self_service_enabled = False
        self.cfg.connector_linear_mcp_enabled = True
        self.assertEqual((await self.req("GET", route, "bob")).json(), {**expected, "enabled": False, "linear": True})
        self.assertTrue((await self.req("GET", "/mcp-servers/oauth/providers", "bob")).json()["desktopLinear"])
        self.cfg.connector_self_service_enabled = True
        self.item["url"] = "https://resource.example/private?invalid"
        self.publish()
        invalid = await self.req("GET", route, "bob")
        self.assertEqual(invalid.status_code, 403)
        self.assertNotIn("resource.example", invalid.text)
        self.discovery.assert_not_called()
        self.invoked.assert_not_called()

    async def test_private_oidc_route_discovery_registration_and_renewal(self):
        import httpx

        self.cfg.connector_bindings_file = ""
        resource, issuer = self.item["url"], "https://accounts.example/realms/team"
        route = resource, issuer
        ips = self.enterContext(patch.object(connector_api_oauth, "addresses", return_value=("10.0.0.5",)))
        requests = []

        def handle(request):
            url = str(request.url)
            requests.append(url)
            self.assertNotIn("cookie", request.headers)
            self.assertNotIn("authorization", request.headers)
            if url == resource:
                return httpx.Response(401)
            if url in protocol.resource_metadata_urls(resource):
                return httpx.Response(404)
            if url == issuer + "/.well-known/openid-configuration":
                return httpx.Response(200, json={"issuer": issuer, "authorization_endpoint": issuer + "/auth",
                    "token_endpoint": issuer + "/token", "registration_endpoint": issuer + "/register",
                    "userinfo_endpoint": issuer + "/me", "scopes_supported": ["openid"],
                    "code_challenge_methods_supported": ["S256"], "response_types_supported": ["code"]})
            if url == issuer + "/register":
                import json
                return httpx.Response(201, json={"client_id": "public", **json.loads(request.content)})
            self.assertEqual(url, issuer + "/token")
            return httpx.Response(200, json={"access_token": "synthetic-access", "token_type": "Bearer",
                                             "expires_in": 3600})

        transport = self.enterContext(patch("app.services.video_generation._PinnedHTTPTransport",
                                           side_effect=lambda _: httpx.MockTransport(handle)))
        response = await self.req("POST", "/mcp-servers/oauth/discover", "alice", json={"url": resource})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"]["code"], "CONNECTOR_PRIVATE_ENDPOINT")
        self.assertNotIn(resource, response.text)
        transport.assert_not_called()
        self.cfg.connector_self_service_routes = [route]
        preview, pins = await personal_oauth._resolve(personal_oauth.Request(url=resource, header="X-Gateway"))
        self.assertEqual(preview["mode"], "register")
        self.assertEqual(preview["issuer"], issuer)
        self.assertEqual(len(requests), 4)
        await personal_oauth._register(pins)
        with patch.object(protocol, "_submit", _submit):
            await protocol.exchange(pins["application"], {"grant_type": "refresh_token",
                                                          "refresh_token": "synthetic-refresh"})
        self.assertEqual(requests[-1], issuer + "/token")
        self.assertTrue(all(c.args[0] == ips.return_value for c in transport.call_args_list))
        for url in (resource + "/other", issuer + "2/token", "https://other.example/mcp"):
            with self.assertRaises(ValueError):
                await protocol.public_addresses(url, route=route)
        for unsafe in (("127.0.0.1",), ("169.254.169.254",), ("::ffff:10.0.0.1",), ("10.0.0.1", "8.8.8.8")):
            ips.return_value = unsafe
            with self.assertRaises(ValueError):
                await protocol.public_addresses(resource, route=route)

    async def test_public_metadata_and_registration_use_a_pinned_transport_and_no_cookies(self):
        import json
        import httpx

        self.cfg.connector_bindings_file = ""
        ips = self.enterContext(patch.object(connector_api_oauth, "addresses", return_value=("8.8.8.8",)))
        requests = []
        issuer = self.issuer["issuer"]
        resource = self.item["url"]
        server = {"issuer": issuer, "authorization_endpoint": issuer + "/authorize",
                  "token_endpoint": issuer + "/token", "registration_endpoint": issuer + "/register",
                  "code_challenge_methods_supported": ["S256"], "response_types_supported": ["code"]}
        responses = [
            httpx.Response(401, headers={"WWW-Authenticate": 'Bearer scope="items.read"',
                                         "Set-Cookie": "a=session"}),
            httpx.Response(404),
            httpx.Response(200, json={"resource": resource, "authorization_servers": [issuer]}),
            httpx.Response(200, json=server),
        ]

        def handle(request):
            requests.append(request)
            self.assertNotIn("cookie", request.headers)
            self.assertNotIn("authorization", request.headers)
            if request.method == "POST":
                self.assertEqual(str(request.url), issuer + "/register")
                self.assertEqual(request.headers["content-type"], "application/json")
                return httpx.Response(201, json={"client_id": "public", **json.loads(request.content)})
            return responses.pop(0)

        transport = self.enterContext(patch("app.services.video_generation._PinnedHTTPTransport",
                                           side_effect=lambda _: httpx.MockTransport(handle)))
        preview, pins = await personal_oauth._resolve(personal_oauth.Request(url=resource))
        self.assertEqual(preview["mode"], "register")
        self.assertEqual(preview["scopes"], ["items.read"])
        self.assertTrue(all(r.method == "GET" for r in requests))
        await personal_oauth._register(pins)
        self.assertEqual(pins["application"]["clientId"], "public")
        self.assertTrue(all(call.args[0] == ("8.8.8.8",) for call in transport.call_args_list))
        ips.return_value = ("10.0.0.1",)
        with patch.object(protocol, "_submit", _submit), self.assertRaises(oauth.AuthorizationUnavailable):
            await protocol.exchange(pins["application"], {"grant_type": "refresh_token",
                                                          "refresh_token": "synthetic-refresh"})
        self.assertEqual(len(requests), 5)
