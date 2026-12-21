"""Self-service MCP authorization. Only the Hub constructs and pins the OAuth client."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
from urllib.request import parse_http_list

from pydantic import Field

from . import connector_oauth as oauth
from . import connector_oauth_registry as registry
from . import managed_bindings as policies
from . import managed_oauth as protocol
from . import mcp_company_write

PREFIX = "managed:self-"
_INVALID = "无法确认服务的登录方式，请检查服务地址和授权配置。"
_RESERVED = "该服务由管理员管理，请使用已发布的连接。"
_CLIENT = "请使用服务方分配的公开客户端 ID 和已登记的回调地址。"


class Request(policies.Policy):
    url: str = Field(max_length=400)
    website: str = Field(default="", max_length=400)
    issuer: str = Field(default="", max_length=256)
    clientId: str = Field(default="", max_length=256)
    header: str = Field(default="", max_length=63)
    scopes: list[str] = Field(default_factory=list, max_length=32)
    enabledTools: list[str] = Field(default_factory=list, max_length=100)
    disabledTools: list[str] = Field(default_factory=list, max_length=100)


class PersonalBinding(policies.Binding):
    route: tuple[str, str] | None = Field(default=None, exclude=True)
    # Empty only between sign-in and the first authenticated tools/list.
    tools: list[policies.Read] = Field(default_factory=list, max_length=100)


def owns(provider):
    return isinstance(provider, str) and bool(re.fullmatch(r"managed:self-[a-f0-9]{32}", provider))


def enabled():
    return getattr(registry.get_settings(), "connector_self_service_enabled", True)


def _origin(url):
    parsed = protocol._url(url)
    return parsed.hostname, parsed.port or 443


def _permitted(url, deployment=None):
    if not enabled():
        raise ValueError("当前 Hub 未开放自主登录。")
    # Reserve the complete origin, including unpublished paths and other tenants.
    if any(_origin(url) == _origin(b.url) for b in (deployment or policies.deployment()).bindings):
        raise ValueError(_RESERVED)


def _callback(route):
    return registry.callback_url() + ("/" + route if route else "")


def metadata(route=""):
    if route and not re.fullmatch(r"[a-f0-9]{64}", route):
        raise ValueError(_CLIENT)
    callback = _callback(route)
    if not enabled() or not callback.startswith("https://"):
        raise ValueError(_CLIENT)
    suffix = "/client/" + route + ".json" if route else "/client.json"
    return {"client_id": registry.callback_url().rsplit("/", 1)[0] + suffix,
            **_registration(callback)}


def _registration(callback):
    return {"client_name": "SoduWork", "redirect_uris": [callback],
            "token_endpoint_auth_method": "none", "response_types": ["code"],
            "grant_types": ["authorization_code", "refresh_token"]}


async def _document(*urls, route=None):
    for url in dict.fromkeys(urls):
        try:
            obj = await protocol._request(url, metadata=True, public=True, route=route)
        except protocol._NotFound:
            continue
        if not isinstance(obj, dict) or "error" in obj:
            raise ValueError(_INVALID)
        return obj
    return None


def _bearer_hints(challenge):
    """Read only the selected scheme's parameters, including combined header fields."""
    if len(challenge) > 4096:
        raise ValueError(_INVALID)
    bearer = seen = False
    hints = {}
    for part in parse_http_list(challenge):
        key, sep, value = part.partition("=")
        words = key.lower().split()
        if not words:
            raise ValueError(_INVALID)
        if not sep or len(words) > 1:
            bearer = words.pop(0) == "bearer"
            if bearer and seen:
                raise ValueError(_INVALID)
            seen |= bearer
        if not bearer or not words or words[0] not in ("scope", "resource_metadata"):
            continue
        name = words[0]
        value = value.strip()
        if len(words) != 1 or name in hints:
            raise ValueError(_INVALID)
        if len(value) >= 3 and value[0] == value[-1] == '"' and '"' not in value[1:-1]:
            value = value[1:-1]
        elif not re.fullmatch(r"[!#$%&'*+.^_`|~a-zA-Z0-9-]+", value):
            raise ValueError(_INVALID)
        if not value.strip() or any(ord(c) < 32 for c in value):
            raise ValueError(_INVALID)
        hints[name] = value
    return hints


async def _protected(url, route=None):
    locations = protocol.resource_metadata_urls(url)
    # Do not send any credential, cookie, client ID or redirect URI during discovery.
    challenge = await protocol._request(url, public=True, challenge=True, route=route,
                                        headers={"Accept": "text/event-stream"})
    hints = _bearer_hints(challenge)
    hint = hints.get("resource_metadata")
    if hint:
        if _origin(hint) != _origin(url) or (route and hint not in locations):
            raise ValueError(_INVALID)
        obj = await _document(hint, route=route)
        if not obj:
            raise ValueError(_INVALID)
    else:
        obj = await _document(*locations, route=route)
    if obj is not None and (obj.get("resource") != url or not protocol._contains(obj, "authorization_servers")
                            or not 1 <= len(obj["authorization_servers"]) <= 8
                            or ("bearer_methods_supported" in obj
                                and not protocol._contains(obj, "bearer_methods_supported", "header"))):
        raise ValueError(_INVALID)
    return obj, hints.get("scope", "").split()


async def _server(issuer, route=None):
    parts = protocol._url(issuer)
    base = "https://" + parts.netloc + "/.well-known/"
    path = parts.path.rstrip("/")
    # A private realm grants no authority to query sibling paths on its host.
    locations = [] if route else [base + "oauth-authorization-server" + path, base + "openid-configuration" + path]
    obj = await _document(*locations, issuer.rstrip("/") + "/.well-known/openid-configuration", route=route)
    if not obj or obj.get("issuer") != issuer:
        raise ValueError(_INVALID)
    return obj


async def recheck(app):
    route = protocol.personal_route(app)
    if app["protected"]:
        doc, _ = await _protected(app["resource"], route)
        if not doc or app["issuer"] not in doc["authorization_servers"]:
            raise ValueError(_INVALID)
    server = await _server(app["issuer"], route)
    protocol._check_server(app, server)
    await protocol.public_addresses(app["authorizationUrl"], route=protocol.personal_route(app))


def _client(request, server, issuer, route, registrations):
    # This adapter never borrows the client ID of a website or impersonates its redirect URI.
    known = {item["clientId"] for item in registrations if item["clientId"] and item["issuer"] == issuer
             and item["redirectUri"] == _callback(route)
             and item["authorizationUrl"] == server.get("authorization_endpoint")
             and item["tokenUrl"] == server.get("token_endpoint")}
    client_id = request.clientId or (known.pop() if len(known) == 1 else "")
    if client_id:
        if not re.fullmatch(r"[A-Za-z0-9._~-]{1,256}", client_id):
            raise ValueError(_CLIENT)
        return "registered", client_id, ""
    if server.get("client_id_metadata_document_supported") is True and registry.callback_url().startswith("https://"):
        return "metadata", metadata(route)["client_id"], ""
    if server.get("registration_endpoint"):
        return "register", "", protocol._within_issuer(issuer, server["registration_endpoint"])
    return "client", "", ""


async def _resolve(request, registrations=()):
    registry.cipher()
    callback = registry.callback_url()
    _permitted(request.url)
    if request.website and _origin(request.website) != _origin(request.url):
        raise ValueError(_INVALID)
    if request.header and (not re.fullmatch(r"X-[a-zA-Z0-9_-]{1,61}", request.header, re.I)
                           or request.header.lower().startswith(("x-forwarded-", "x-http-", "x-original-", "x-rewrite-"))):
        raise ValueError(_INVALID)
    for name in request.enabledTools + request.disabledTools:
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", name):
            raise ValueError(_INVALID)
    approved = protocol.approved_routes().get(request.url)
    if approved and request.issuer and request.issuer != approved:
        raise ValueError(_INVALID)
    pair = (request.url, approved) if approved else None
    protected, suggested = await _protected(request.url, pair)
    registrations = [r for r in registrations if r["protected"] == bool(protected)]
    issuer = approved or request.issuer
    if protected:
        choices = protected["authorization_servers"]
        if not issuer and len(choices) == 1:
            issuer = choices[0]
        if issuer and issuer not in choices:
            raise ValueError(_INVALID)
    if not issuer and not protected and request.website:
        # A first-party redirect may identify an issuer. Never follow it or reuse web client state.
        redirect = await protocol._request(request.website, login_hint=True, public=True)
        path = redirect.partition("?")[0]
        if path.endswith("/protocol/openid-connect/auth"):
            issuer = path.removesuffix("/protocol/openid-connect/auth")
    if not issuer:
        for choice in (protected or {}).get("authorization_servers", []):
            protocol._url(choice)
            if len(choice) > 256:
                raise ValueError(_INVALID)
        # A saved issuer is only a user-selectable hint. Never replace a live server list.
        result = {"mode": "issuer", "redirectUri": callback,
                  "issuers": protected["authorization_servers"] if protected else []}
        if not protected and not request.website and registrations:
            result.update(issuers=sorted({r["issuer"] for r in registrations})[:8], issuerSource="saved")
        return result, None
    if len(issuer) > 256:
        raise ValueError(_INVALID)
    server = await _server(issuer, pair)
    # RFC 9700 section 4.4.2.2 requires a distinct redirect URI when the server omits RFC 9207.
    route = ("" if server.get("authorization_response_iss_parameter_supported") is True
             else hashlib.sha256(issuer.encode()).hexdigest())
    callback = _callback(route)
    mode, client_id, registration = _client(request, server, issuer, route, registrations)
    if protected and "scopes_supported" in protected and not protocol._contains(protected, "scopes_supported"):
        raise ValueError(_INVALID)
    scopes = request.scopes or suggested or (protected or {}).get("scopes_supported", [])
    if suggested and not set(suggested) <= set(scopes):
        raise ValueError(_INVALID)
    if not scopes and protocol._contains(server, "scopes_supported", "openid") and server.get("userinfo_endpoint"):
        scopes = ["openid"]
    if (len(scopes) > 32 or any(not protocol._SCOPE.fullmatch(s) for s in scopes)
            or len(scopes) != len(set(scopes))):
        raise ValueError(_INVALID)
    if not scopes and not protected:
        return {"mode": "scope", "issuer": issuer, "redirectUri": callback}, None
    app = {"personal": True, "callbackRoute": route, "protected": bool(protected), "flow": policies.USER,
           "resource": request.url, "issuer": issuer, "clientId": client_id, "redirectUri": callback,
           "discovery": "auto", "scopes": scopes, "tokenAuth": "none", "identityUrl": "", "identityPath": []}
    if pair:
        app["routed"] = True
    for field, key in (("authorizationUrl", "authorization_endpoint"), ("tokenUrl", "token_endpoint"),
                       ("revocationUrl", "revocation_endpoint")):
        if field != "revocationUrl" or server.get(key):
            app[field] = protocol._within_issuer(issuer, server.get(key))
    if "openid" in scopes and server.get("userinfo_endpoint"):
        app.update(identitySource="oidc", identityPath=["sub"],
                   identityUrl=protocol._within_issuer(issuer, server["userinfo_endpoint"]))
    protocol._check_server(app, server)
    protocol.validate({**app, "clientId": app["clientId"] or "pending"})
    await protocol.public_addresses(app["authorizationUrl"], route=protocol.personal_route(app))
    # A service may advertise optional permissions alongside the basic ones.
    # Without a challenge or user selection, do not pin all of them for consent.
    if not request.scopes and not suggested and len(scopes) > 1:
        return {"mode": "scope", "issuer": issuer, "redirectUri": callback, "scopeOptions": scopes}, None
    pins = {"request": request.model_dump(), "application": app, "registration": registration, "mode": mode}
    preview = {key: app[key] for key in ("issuer", "authorizationUrl", "redirectUri", "resource", "scopes", "clientId")}
    return {**preview, "mode": mode, "revision": mcp_company_write.revision(pins)}, pins


async def _preview(session, client, request):
    # Rebuild these hints at consent time. No grant, gateway key, scope or tool
    # selection from a different connection may be carried into a new one.
    registrations = []
    if not request.clientId or not request.issuer:
        async for _, binding, app, public_id in _connections(session, client, resource=request.url):
            if (binding.organizationHeader or "").lower() == request.header.lower():
                endpoints = {key: app[key] for key in (
                    "issuer", "authorizationUrl", "tokenUrl", "redirectUri", "protected")}
                registrations.append({**endpoints, "clientId": public_id})
    return await _resolve(request, registrations)


async def discover(session, client, body):
    await policies.member(session, client)
    async with asyncio.timeout(25):
        preview, _ = await _preview(session, client, Request.model_validate(body))
    return preview


async def _register(pins):
    app = pins["application"]
    request = _registration(app["redirectUri"])
    try:
        value = await protocol._request(pins["registration"], public=True, registration=request,
                                        route=protocol.personal_route(app))
        if (not isinstance(value, dict) or not isinstance(value.get("client_id"), str)
                or not re.fullmatch(r"[A-Za-z0-9._~-]{1,256}", value["client_id"])
                or value.get("client_secret") or value.get("token_endpoint_auth_method") != "none"
                or value.get("redirect_uris") != request["redirect_uris"]):
            raise ValueError()
        app["clientId"] = value["client_id"]
    except ValueError:
        raise ValueError(_CLIENT) from None


def _revision(profile):
    return mcp_company_write.revision({k: v for k, v in profile.items() if k != "gatewayKey"})


async def prepare(session, client, provider, connector_id, spec, previous):
    await policies.member(session, client)
    if previous:
        if set(spec) != {"revision"}:
            raise ValueError(_INVALID)
        old = oauth.unpack(await oauth.row_for(session, "token", previous))
        oauth.guard(old, client)
        if (old["provider"] != provider or old["connectorId"] != connector_id
                or spec["revision"] != old["bindingRevision"]):
            raise ValueError(_INVALID)
        return old["personalProfile"]
    if (not re.fullmatch(r"[a-f0-9]{32}", provider.removeprefix(PREFIX))
            or provider != PREFIX + connector_id.replace("-", "").lower()
            or set(spec) - {"revision", "personal", "register", "key"}
            or any(row.get("templateKey") == provider or row.get("id") == connector_id for row in client.mcp_servers or [])):
        raise ValueError(_INVALID)
    try:
        request = Request.model_validate(spec.get("personal"))
        async with asyncio.timeout(25):
            preview, pins = await _preview(session, client, request)
    except (ValueError, TimeoutError):
        raise ValueError(_INVALID) from None
    if (not pins or preview["mode"] == "client" or spec.get("revision") != preview["revision"]
            or (preview["mode"] == "register") != (spec.get("register") is True)):
        raise ValueError(_INVALID)
    key = spec.get("key", "")
    if not isinstance(key, str) or bool(request.header) != bool(key) or key and not re.fullmatch(r"[!-~]{1,8192}", key):
        raise ValueError("请在卡片中填写有效的服务密钥。")
    if preview["mode"] == "register":
        await _register(pins)
    protocol.validate(pins["application"])
    # The website was only a discovery hint. Keep no browsing state in a saved grant.
    pins["request"].pop("website", None)
    return {**pins, "gatewayKey": key, "tools": []}


def resolve(record, deployment=None):
    profile = record["personalProfile"]
    app = dict(profile["application"], revision=_revision(profile))
    _permitted(app["resource"], deployment)
    if (record.get("bindingRevision", app["revision"]) != app["revision"]
            or app["redirectUri"] != _callback(app["callbackRoute"])):
        raise ValueError(_INVALID)
    header = profile["request"]["header"]
    binding = PersonalBinding(id=record["provider"].removeprefix(policies.PREFIX), version=1,
                              label="MCP", environment="OAuth", transport="mcpHttp", url=app["resource"],
                              route=protocol.personal_route(app),
                              userIds=[record["userId"]], flow=policies.USER, issuerRef="personal",
                              clientId=app["clientId"], scopes=app["scopes"],
                              identitySource=app.get("identitySource", "resource"),
                              organizationHeader=header, organizationKeyRef="PERSONAL" if header else "",
                              tools=profile["tools"])
    binding.check()
    return binding, app


async def _connections(session, client, provider=None, deployment=None, *, resource=None):
    from . import mcp_servers
    for item in mcp_servers.personal_load(client) if getattr(client, "mcp_servers", None) else ():
        key = item["templateKey"]
        if not owns(key) or provider and provider != key:
            continue
        if resource and (item.get("url") != resource or not item.get("enabled") or not item.get("approved")):
            continue
        try:
            token = oauth.unpack(await oauth.row_for(session, "token", item["oauth"]["connectionId"]))
            oauth.guard(token, client)
            binding, app = resolve(token, deployment)
            if binding.provider != key or token["connectorId"] != item["id"] or not binding.tools:
                continue
            if resource and (binding.url != resource or token.get("state") != "connected"):
                continue
            public_id = app["clientId"] if token["personalProfile"]["mode"] != "metadata" else ""
        except (ValueError, KeyError, TypeError):
            continue
        yield item, binding, app, public_id


async def catalog(session, client, summary, provider, deployment):
    result = []
    async for item, binding, app, public_id in _connections(session, client, provider, deployment):
        key = item["templateKey"]
        info = {"id": key, "label": item["name"], "actor": "user", "environment": "OAuth", "personal": True}
        if not summary:
            info.update({k: app[k] for k in ("authorizationUrl", "redirectUri", "clientId", "resource", "scopes", "revision")})
            info.update(issuer=app["issuer"], registeredClient=public_id)
            info.update(flow=binding.flow, managed=True, available=True, transport=binding.transport,
                        url=binding.url, tools=binding.names, credentialHeaders=["Authorization"] +
                        ([binding.organizationHeader] if binding.organizationHeader else []))
        result.append(info)
    return result


def _project(tool, profile, secrets):
    from . import connector_model_policy

    name = tool.get("name")
    schema = tool.get("inputSchema")
    hints = tool.get("annotations")
    if (not isinstance(name, str) or not connector_model_policy.allowed(profile["request"], name)
            or not isinstance(hints, dict) or hints.get("readOnlyHint") is not True
            or hints.get("destructiveHint", False) is not False
            or not isinstance(schema, dict) or schema.get("type") != "object"):
        return
    properties = schema.get("properties", {})
    required = schema.get("required", [])
    if (not isinstance(properties, dict) or len(properties) > 32 or not isinstance(required, list)
            or any(not isinstance(k, str) or k not in properties for k in required)
            or len(set(required)) != len(required) or any(not isinstance(p, dict) for p in properties.values())):
        return
    # Drop server-authored instructions and defaults. Project only simple, non-secret parameter names.
    fields = [name, *properties]
    if (any(not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,63}", key) for key in properties)
            or any(re.search(r"password|secret|credential|access_?token|api_?key|authorization", key, re.I)
                   for key in properties)
            or any(s and s in field for s in secrets for field in fields)):
        return
    try:
        encoded = json.dumps(schema, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        return policies.Read(name=name, readOnly=True, scope="resource", required=required,
                             parameters={k: p.get("type") for k, p in properties.items()},
                             schemaDigest=hashlib.sha256(encoded).hexdigest()).model_dump()
    except (ValueError, RecursionError):
        return


async def review(session, client, connection_id):
    """Pin only explicitly read-only tools before the user reviews and saves the connection."""
    from . import managed_execution, managed_grants

    row = await oauth.row_for(session, "token", connection_id)
    record = oauth.unpack(row)
    oauth.guard(record, client)
    if (not owns(record.get("provider")) or record["state"] != "connected"
            or record.get("previousConnectionId") or record["activationDeadline"] <= oauth.now()
            or record["expiresAt"] <= oauth.now() or oauth.current_grant(client, record["connectorId"], record["provider"])):
        raise ValueError(_INVALID)
    binding, _ = await managed_grants.authorized(session, client, record)
    if not binding.tools:
        credentials = managed_grants.headers(binding, record)
        tools, _ = await managed_execution.remote_catalog(binding, credentials, 10)
        profile = record["personalProfile"]
        secrets = [record.get(k) for k in ("account", "accessToken", "refreshToken")] + [profile["gatewayKey"]]
        reads = [read for tool in tools if (read := _project(tool, profile, secrets))]
        if not 1 <= len(reads) <= 100:
            raise ValueError(_INVALID)
        profile["tools"] = reads
        record["bindingRevision"] = _revision(profile)
        binding, _ = resolve(record)
        await oauth.replace(session, row, record)
    return {"provider": binding.provider, "tools": binding.names}
