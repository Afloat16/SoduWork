"""Managed authorization contract tests. No external identity provider is contacted."""
import base64
import io
import json
import socket
import ssl
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import httpx

from app.services import connector_oauth as oauth, managed_bindings, managed_execution, managed_oauth as managed, mcp_http


ISSUER = "https://login.example/realms/employees"
RESOURCE = "https://company.example/mcp"
PROFILE = "https://company.example/me"
VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
TOKEN = {"access_token": "synthetic.opaque", "token_type": "Bearer", "expires_in": 300,
         "scope": "tools.read", "refresh_token": "synthetic-rotation"}


class ManagedOAuth(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.app = {
            "issuer": ISSUER, "resource": RESOURCE, "authorizationUrl": ISSUER + "/authorize",
            "tokenUrl": ISSUER + "/token", "clientId": "public", "tokenAuth": "none",
            "redirectUri": "https://hub.example/callback", "scopes": ["tools.read"],
            "discovery": "mcp", "identityUrl": PROFILE, "identityPath": ["account", "id"],
            "flow": "authorizationCodePkce", "revocationUrl": ISSUER + "/revoke",
        }
        self.resource = {"resource": RESOURCE, "authorization_servers": [ISSUER]}
        self.server = {
            "issuer": ISSUER, "authorization_endpoint": self.app["authorizationUrl"],
            "token_endpoint": self.app["tokenUrl"], "revocation_endpoint": self.app["revocationUrl"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
            "authorization_response_iss_parameter_supported": True, "code_challenge_methods_supported": ["S256"],
            "response_types_supported": ["code"], "grant_types_supported": ["authorization_code", "refresh_token"],
        }
        self.requests = []
        self.responses = []
        self.enterContext(patch.object(managed.api.registry, "get_settings",
                                       return_value=SimpleNamespace(soduwork_env="production")))
        self.addresses = self.enterContext(patch.object(managed.api, "addresses", return_value=("192.0.2.7",)))
        self.transport = self.enterContext(patch("app.services.video_generation._PinnedHTTPTransport",
                                                 side_effect=lambda _: httpx.MockTransport(self.handle)))

    def handle(self, request):
        self.requests.append(request)
        response = self.responses.pop(0)
        if isinstance(response, httpx.Response):
            return response
        return httpx.Response(200, json=response)

    def posted(self, index=-1):
        return {key: values[0] for key, values in parse_qs(self.requests[index].content.decode()).items()}

    async def test_discovery_pinned_paths_pkce_and_identity(self):
        self.responses = [self.resource, self.server, TOKEN, {"account": {"id": 431}}]
        await managed.discover(self.app)
        self.assertEqual([str(req.url) for req in self.requests], [
            "https://company.example/.well-known/oauth-protected-resource/mcp",
            "https://login.example/.well-known/oauth-authorization-server/realms/employees"])
        url = managed.authorization_url(self.app, "nonce", VERIFIER)
        query = parse_qs(urlsplit(url).query)
        self.assertEqual(query["code_challenge"], [CHALLENGE])
        self.assertEqual(query["code_challenge_method"], ["S256"])
        self.assertEqual(query["resource"], [RESOURCE])
        self.assertEqual(query["state"], ["nonce"])
        self.assertNotIn(VERIFIER, url)
        result = await managed.exchange(self.app, {"grant_type": "authorization_code",
                                        "code": "synthetic", "code_verifier": VERIFIER,
                                        "resource": "https://other.example", "redirect_uri": "https://wrong.example"},
                                        issuer=ISSUER)
        self.assertEqual(self.posted(), {"grant_type": "authorization_code", "resource": RESOURCE,
                         "client_id": "public", "code": "synthetic", "code_verifier": VERIFIER,
                         "redirect_uri": self.app["redirectUri"]})
        record = managed.tokens(result, self.app)
        self.assertEqual(record["grantedScopes"], ["tools.read"])
        self.assertEqual(await managed.identity(self.app, record["accessToken"]), ("431", ""))
        self.assertEqual(self.requests[-1].headers["Authorization"], "Bearer synthetic.opaque")
        self.assertEqual(str(self.requests[-1].url), PROFILE)
        self.assertEqual(self.addresses.await_count, 4)
        self.transport.assert_called_with(("192.0.2.7",))

    async def test_fallback_and_explicit_deployments(self):
        self.responses = [httpx.Response(404), self.resource, httpx.Response(404), httpx.Response(404), self.server]
        await managed.discover(self.app)
        self.assertEqual(str(self.requests[1].url), "https://company.example/.well-known/oauth-protected-resource")
        self.assertEqual(str(self.requests[-1].url), ISSUER + "/.well-known/openid-configuration")
        self.responses = [self.server]
        await managed.discover({**self.app, "discovery": "oidc"})
        self.assertEqual(str(self.requests[-1].url), ISSUER + "/.well-known/openid-configuration")
        await managed.discover({**self.app, "discovery": "none"})
        self.assertEqual(len(self.requests), 6)

    async def test_metadata_never_selects_an_alternative_endpoint(self):
        for mismatch in ({"resource": "https://else.example"}, {"authorization_servers": ["https://else.example"]},
                         {"bearer_methods_supported": ["query"]}):
            self.responses = [{**self.resource, **mismatch}]
            with self.assertRaisesRegex(ValueError, "变化"):
                await managed.discover(self.app)
        for mismatch in ({"issuer": ISSUER + "/"}, {"authorization_endpoint": "https://other.example"},
                         {"token_endpoint": "https://other.example"}, {"revocation_endpoint": "https://other.example"},
                         {"code_challenge_methods_supported": ["plain"]},
                         {"authorization_response_iss_parameter_supported": False},
                         {"response_types_supported": ["token"]}, {"grant_types_supported": ["password"]},
                         {"token_endpoint_auth_methods_supported": ["client_secret_basic"]}):
            self.responses = [self.resource, {**self.server, **mismatch}]
            with self.assertRaisesRegex(ValueError, "变化"):
                await managed.discover(self.app)
        self.assertTrue(all(r.method == "GET" and "authorization" not in r.headers for r in self.requests))

    async def test_no_exchange_without_issuer_or_valid_verifier(self):
        for issuer, verifier in (("", VERIFIER), ("https://issuer.example", VERIFIER), (ISSUER, "short")):
            with self.assertRaises(ValueError):
                await managed.exchange(self.app, {"grant_type": "authorization_code", "code": "unused",
                                       "code_verifier": verifier}, issuer=issuer)
        with self.assertRaises(ValueError):
            await managed.exchange(self.app, {"grant_type": "client_credentials"})
        with self.assertRaises(ValueError):
            await managed.service_token(self.app)
        self.assertFalse(self.requests)

    async def test_refresh_rotation_and_revoke(self):
        app = {**self.app, "tokenAuth": "client_secret_post", "clientSecret": "fixture"}
        self.responses = [TOKEN, httpx.Response(200), httpx.Response(200)]
        previous = {"refreshToken": "prior"}
        raw = await managed.exchange(app, {"grant_type": "refresh_token", "refresh_token": "prior"})
        self.assertEqual(self.posted(), {"grant_type": "refresh_token", "resource": RESOURCE,
                                         "client_id": "public", "refresh_token": "prior", "client_secret": "fixture"})
        record = managed.tokens(raw, app, previous)
        self.assertEqual(record["refreshToken"], "synthetic-rotation")
        raw.pop("refresh_token")
        self.assertEqual(managed.tokens(raw, app, previous)["refreshToken"], "prior")
        self.assertTrue(await managed.revoke(app, record))
        self.assertEqual(self.posted(-2)["token_type_hint"], "refresh_token")
        self.assertEqual(self.posted()["token_type_hint"], "access_token")
        self.assertFalse(await managed.revoke({**app, "revocationUrl": ""}, record))
        self.responses = [httpx.Response(503), httpx.Response(200)]
        self.assertFalse(await managed.revoke(app, record))
        self.assertFalse(self.responses)

    async def test_machine_credentials_use_separate_identity_and_no_user_flow(self):
        app = {**self.app, "clientId": "batch id", "clientSecret": "fixture:secret",
               "tokenAuth": "client_secret_basic", "flow": "clientCredentials"}
        for key in ("authorizationUrl", "redirectUri", "identityUrl", "identityPath"):
            app.pop(key)
        with self.assertRaises(ValueError):
            managed.authorization_url(app, "nonce", VERIFIER)
        with self.assertRaises(ValueError):
            await managed.exchange(app, {"grant_type": "refresh_token", "refresh_token": "personal"})
        self.responses = [self.resource, {**self.server, "grant_types_supported": ["client_credentials"]}, TOKEN]
        grant = await managed.service_token(app)
        self.assertFalse(grant["refreshToken"])
        self.assertEqual(self.posted(), {"grant_type": "client_credentials", "scope": "tools.read",
                                         "resource": RESOURCE})
        encoded = self.requests[-1].headers["Authorization"].split()[-1]
        self.assertEqual(base64.b64decode(encoded), b"batch+id:fixture%3Asecret")
        self.assertEqual(await managed.identity(app, grant["accessToken"]), ("", ""))

    async def test_unknown_identity_and_invalid_fields_fail_closed(self):
        for value in ({}, {"account": {"id": False}}, {"account": {"id": "synthetic.opaque"}},
                      {"ok": False, "account": {"id": "wrong"}}, {"error": "denied", "account": {"id": "wrong"}},
                      {"account": {"id": " ID "}}, {"account": {"id": []}}):
            self.responses = [value]
            with self.assertRaises(oauth.AuthorizationExpired):
                await managed.identity(self.app, TOKEN["access_token"])
        for invalid in ({"token_type": "Mac"}, {"scope": ""}, {"scope": "tools.read tools.write"},
                        {"resource": RESOURCE + "/other"}, {"iss": ISSUER + "/other"},
                        {"expires_in": True}, {"expires_in": -1}, {"expires_in": 2.2},
                        {"access_token": "nested\nheader"}, {"refresh_token": 123}):
            with self.assertRaises(oauth.AuthorizationExpired):
                managed.tokens({**TOKEN, **invalid}, self.app)

    async def test_unapproved_metadata_urls_and_untrusted_headers(self):
        for value in ("http://resource.example", "https://user@resource.example",
                      "https://resource.example/path#fragment", "https://resource.example/?params=1",
                      "https://metadata.google.internal/path", "https://resource.example/%2e%2e/api",
                      "https://resource.example:0", "https://resource.example:invalid"):
            with self.assertRaises(ValueError):
                managed.validate({**self.app, "resource": value})
        for invalid in ({"identityPath": []}, {"identityUrl": "https://third.example/me"},
                        {"flow": "password"}, {"tokenAuth": "none", "clientSecret": "hidden"},
                        {"flow": "clientCredentials"}, {"discovery": "unknown"}, {"scopes": ["invalid scope"]}):
            with self.assertRaises(ValueError):
                managed.validate({**self.app, **invalid})
        for headers in ({"x-auth": "unsafe\nvalue"}, {"Host": "else.example"},
                        {"X-Key": "key", "x-key": "another"}):
            with self.assertRaises(ValueError):
                await managed.get_json(RESOURCE, headers)
        self.addresses.assert_not_called()

    async def test_http_policy_no_redirect_no_raw_errors_and_bounded_reads(self):
        self.responses = [httpx.Response(302, headers={"Location": "https://third.example"}),
                          httpx.Response(200, content=b'{"x":"a","x":"b"}'),
                          httpx.Response(200, content=b"x" * 1048577),
                          httpx.Response(503, text="private-details"),
                          httpx.Response(403, text="private-details"),
                          httpx.Response(401, text="private-details"),
                          httpx.Response(400, json={"error": "invalid_grant", "detail": "private-details"}),
                          [{"id": 1}]]
        for _ in range(5):
            with self.assertRaises(oauth.AuthorizationUnavailable) as ctx:
                await managed.get_json(RESOURCE, {})
            self.assertNotIn("private-details", str(ctx.exception))
        with self.assertRaises(oauth.AuthorizationExpired):
            await managed.get_json(RESOURCE, {})
        with self.assertRaises(oauth.AuthorizationExpired):
            await managed.exchange(self.app, {"grant_type": "refresh_token", "refresh_token": "previous"})
        self.assertEqual(await managed.get_json(RESOURCE, {"X-API-Key": "fixture"}, {"query": "x y"}), [{"id": 1}])
        self.assertEqual(self.requests[-1].url.params["query"], "x y")
        self.assertTrue(all(r.url.host in {"company.example", "login.example"} for r in self.requests))


class ManagedParameters(unittest.IsolatedAsyncioTestCase):
    def binding(self, required, transport="mcpHttp"):
        tool = managed_bindings.Read(name="items", readOnly=True, scope="resource", fixed={"team": "demo"},
                                     parameters={"page": "integer", "closed": "boolean", "label": "string"},
                                     required=required, path="/items" if transport == "httpsApi" else "")
        binding = managed_bindings.Binding(id="service", version=1, label="Service", environment="test",
                                           transport=transport, url=RESOURCE, userIds=["alice"], flow="organizationKey",
                                           organizationHeader="X-Service", organizationKeyRef="DEMO", tools=[tool])
        binding.check()
        return binding

    def test_required_fields_are_unique_and_exposed(self):
        for invalid in (["page", "page"], ["team"], ["Page"], ["unknown"]):
            with self.subTest(required=invalid), self.assertRaises(ValueError):
                self.binding(invalid)
        for transport in ("httpsApi", "mcpHttp"):
            tool = self.binding(["page", "closed"], transport).tools[0]
            schema = managed_execution.definition(tool)["inputSchema"]
            self.assertEqual(schema["required"], ["page", "closed"])
            self.assertNotIn("team", schema["properties"])
            for invalid in ({}, {"page": 0}, {"closed": False}):
                with self.assertRaisesRegex(ValueError, "必填"):
                    tool.arguments(invalid, "")
            self.assertEqual(tool.arguments({"page": 0, "closed": False}, ""),
                             {"page": 0, "closed": False, "team": "demo"})

    async def test_remote_requirement_drift_prevents_dispatch(self):
        binding = self.binding(["page"])
        tool = binding.tools[0]
        values = tool.arguments({"page": 1}, "")
        schema = managed_execution.definition(tool)["inputSchema"]
        schema["properties"]["team"] = {"type": "string"}
        with (patch.object(managed.api, "addresses", return_value=("192.0.2.7",)),
              patch.object(mcp_http, "list_tools", return_value=[{"name": "items", "inputSchema": schema}]),
              patch.object(mcp_http, "call", return_value="ok") as invoke):
            for required in (["label"], ["other"], ["page", "page"], "page", [{}]):
                schema["required"] = required
                with self.subTest(required=required), self.assertRaises(ValueError):
                    await managed_execution._run(binding, tool, values, {}, 10)
            invoke.assert_not_called()
            for required in (["page", "team"], ["team"]):
                schema["required"] = required
                self.assertEqual(await managed_execution._run(binding, tool, values, {}, 10), "ok")


class ManagedMCP(unittest.IsolatedAsyncioTestCase):
    def test_development_loopback_handles_both_address_families(self):
        for address in ("::1", "127.0.0.1", "::ffff:127.0.0.1"):
            self.assertTrue(managed.api.allowed_address(address, development=True))
            self.assertFalse(managed.api.allowed_address(address))
        self.assertFalse(managed.api.allowed_address("::", development=True))

    async def test_catalog_call_and_session_cleanup_reuse_approved_addresses(self):
        url = "https://company.example:8443/mcp"
        tool = managed_bindings.Read(name="status", readOnly=True, scope="resource")
        binding = SimpleNamespace(url=url, tools=[tool], transport="mcpHttp")
        replies = []
        for result in ({"tools": [{"name": "status"}]}, {"content": [{"type": "text", "text": "ok"}]}):
            for request_id, response in ((1, {"protocolVersion": "2025-06-18"}), (None, {}),
                                         (3, result), (None, {})):
                body = json.dumps({"jsonrpc": "2.0", "id": request_id, "result": response}).encode()
                replies.append(io.BytesIO(b"HTTP/1.1 200 OK\r\nMCP-Session-Id: demo\r\n"
                                          b"Content-Type: application/json\r\n\r\n" + body))
        sock = Mock()
        sock.makefile.side_effect = replies

        def tls(context, raw, *, server_hostname):
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            self.assertEqual(server_hostname, "company.example")
            return raw

        with (patch.object(managed.api, "addresses", return_value=("192.0.2.7",)) as approved,
              patch.object(socket, "getaddrinfo", side_effect=AssertionError("Unexpected DNS resolution")),
              patch.object(socket, "socket", return_value=sock),
              patch.object(ssl.SSLContext, "wrap_socket", tls)):
            self.assertEqual(await managed_execution._run(binding, tool, {}, {"X-Key": "fixture"}, 10), "ok")
        approved.assert_awaited_once_with(url)
        self.assertEqual([call.args[0] for call in sock.connect.call_args_list], [("192.0.2.7", 8443)] * 8)
        requests = b"".join(call.args[0] for call in sock.sendall.call_args_list)
        self.assertEqual(requests.count(b"Host: company.example:8443\r\n"), 8)
        self.assertEqual(requests.count(b"DELETE /mcp HTTP/1.1"), 2)
        self.assertEqual(requests.count(b"X-Key: fixture\r\n"), 8)

    def test_pins_reject_cleartext_missing_addresses_and_redirects(self):
        sock = Mock()
        sock.makefile.return_value = io.BytesIO(
            b"HTTP/1.1 307 Temporary Redirect\r\nLocation: https://elsewhere.example/\r\n\r\n")
        with (patch.object(socket, "socket", return_value=sock),
              patch.object(ssl.SSLContext, "wrap_socket", return_value=sock)):
            for url, addresses in (("http://company.example/mcp", ("192.0.2.7",)), (RESOURCE, ()),
                                   (RESOURCE, ("other.example",))):
                with self.assertRaises(ValueError):
                    mcp_http.list_tools({"url": url}, pinned_ips=addresses)
            sock.connect.assert_not_called()
            with self.assertRaisesRegex(ValueError, "重定向"):
                mcp_http.list_tools({"url": RESOURCE}, pinned_ips=("2001:db8::1",))
            sock.connect.assert_called_once_with(("2001:db8::1", 443))
