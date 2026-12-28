"""OAuth for administrator-approved HTTP resources. Discovery stays within the approved issuer."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import json
import re
from urllib.parse import quote_plus, urlencode, urlsplit
from weakref import WeakKeyDictionary

import httpx

from . import connector_api_oauth as api

_USER = "authorizationCodePkce"
_SERVICE = "clientCredentials"
_SCOPE = re.compile(r"[\x21\x23-\x5b\x5d-\x7e]{1,256}")
_BEARER = re.compile(r"[A-Za-z0-9._~+/-]{1,16384}={0,2}")
_ENDPOINT = "授权服务地址无效，请联系管理员"
_INVALID = "授权服务配置不完整，请联系管理员"
_METADATA = "授权服务或权限范围已变化，请联系管理员"


def _url(url):
    # Reject ambiguous forms before the browser, HTTPX and DNS parser can disagree.
    if (not isinstance(url, str) or len(url) > 2048 or not url.startswith("https://")
            or re.search(r"[\s\x00-\x1f\x7f\\?#]", url)):
        raise ValueError(_ENDPOINT)
    try:
        parts = urlsplit(url)
        if (not parts.hostname or not parts.netloc.isascii() or "@" in parts.netloc
                or "%" in parts.netloc or parts.netloc.endswith(":") or parts.port == 0
                or parts.hostname.lower().rstrip(".") in {"metadata.google.internal", "metadata", "host.docker.internal"}
                or re.search(r"%(?:2e|2f|5c|00|0a|0d)", parts.path, re.I)
                or set(parts.path.split("/")) & {".", ".."}):
            raise ValueError()
        if httpx.URL(url).host != parts.hostname:
            raise ValueError()
        return parts
    except (ValueError, httpx.InvalidURL, UnicodeError):
        raise ValueError(_ENDPOINT) from None


def _text(value, limit=4096):
    return isinstance(value, str) and 0 < len(value) <= limit and not re.search(r"[\x00-\x1f\x7f]", value)


def _auth(app):
    return app.get("tokenAuth", "client_secret_basic" if app.get("clientSecret") else "none")


def validate(app, *, offline=False):
    """Only the approved deployment supplies endpoints, flow, identity path and client settings."""
    issuer = _url(app.get("issuer"))
    resource = _url(app.get("resource"))
    required = not offline or app.get("discovery", "none") == "none"
    if required or app.get("tokenUrl"):
        _url(app.get("tokenUrl"))
    user = app.get("flow", _USER) == _USER
    if user:
        if required or app.get("authorizationUrl"):
            _url(app.get("authorizationUrl"))
        api.checked_url(app.get("redirectUri") or "")
        if len(app["issuer"]) > 256:
            raise ValueError(_INVALID)
    if app.get("revocationUrl"):
        _url(app["revocationUrl"])
    scopes = app.get("scopes")
    if (app.get("flow", _USER) not in (_USER, _SERVICE)
            or app.get("discovery", "none") not in ("none", "mcp", "oidc", "auto")
            or not _text(app.get("clientId")) or _auth(app) not in ("none", "client_secret_post", "client_secret_basic")
            or (_auth(app) == "none" and (not user or app.get("clientSecret")))
            or (_auth(app) != "none" and not _text(app.get("clientSecret")))
            or not isinstance(scopes, list) or (not scopes and not (app.get("personal") and app.get("protected")))
            or not all(isinstance(s, str) and _SCOPE.fullmatch(s) for s in scopes)
            or len(scopes) != len(set(scopes)) or len(" ".join(scopes)) > 4096):
        raise ValueError(_INVALID)
    path = app.get("identityPath")
    if app.get("identityUrl") or path:
        profile = _url(app.get("identityUrl"))
        if (profile.netloc not in (issuer.netloc, resource.netloc)
                or not isinstance(path, list) or not 1 <= len(path) <= 8
                or not all(_text(s, 128) for s in path)):
            raise ValueError(_INVALID)


class _NotFound(ValueError):
    """Only a missing metadata endpoint permits the next well-known location."""


def _unique(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError()
        result[key] = value
    return result


class PrivateEndpoint(ValueError):
    """Discovery reached a private network without an operator-approved route."""


_PRIVATE = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def approved_routes():
    """Only deployment configuration can pair an exact resource with an OIDC issuer."""
    routes = {}
    for resource, issuer in getattr(api.registry.get_settings(), "connector_self_service_routes", ()):
        if resource in routes or len(resource) > 400 or len(issuer) > 256:
            raise ValueError(_ENDPOINT)
        for url in (resource, issuer):
            parts = _url(url)
            if (parts.port not in (None, 443) or parts.hostname.endswith(".")
                    or not re.fullmatch(r"[a-zA-Z0-9.-]+", parts.hostname)
                    or not re.fullmatch(r"[/a-zA-Z0-9._~-]*", parts.path) or "//" in parts.path):
                raise ValueError(_ENDPOINT)
        routes[resource] = issuer
    return routes


def personal_route(app):
    issuer = approved_routes().get(app["resource"])
    if issuer != (app["issuer"] if app.get("routed") else None):
        raise ValueError(_METADATA)
    return (app["resource"], issuer) if issuer else None


def resource_metadata_urls(resource):
    parts = _url(resource)
    base = "https://" + parts.netloc + "/.well-known/oauth-protected-resource"
    return base + parts.path.rstrip("/"), base


async def public_addresses(url, *, route=None):
    """Validate the exact addresses given to the transport, including on renewal."""
    endpoint = _url(url)
    if endpoint.hostname.endswith(".") or endpoint.port not in (None, 443):
        raise ValueError(_ENDPOINT)
    if route:
        resource, issuer = route
        if approved_routes().get(resource) != issuer:
            raise ValueError(_ENDPOINT)
        if url not in (resource, *resource_metadata_urls(resource)):
            _within_issuer(issuer, url)
    values = await api.addresses(url)
    if not values:
        raise ValueError(_ENDPOINT)
    private = 0
    for value in values:
        ip = ipaddress.ip_address(value)
        if not api.allowed_address(value):
            raise ValueError(_ENDPOINT)
        if any(ip in network for network in _PRIVATE):
            private += 1
            continue
        if (not ip.is_global or ip.is_multicast
                or ip.version == 6 and (ip.ipv4_mapped or ip.sixtofour or ip.teredo
                                       or ip in ipaddress.ip_network("64:ff9b::/96"))):
            raise ValueError(_ENDPOINT)
    if private and private != len(values):
        raise ValueError(_ENDPOINT)
    if private and not route:
        raise PrivateEndpoint(_ENDPOINT)
    return tuple(values)


async def _request(url, *, headers=None, params=None, form=None, limit=65536, revoke=False, metadata=False,
                   public=False, registration=None, challenge=False, login_hint=False, route=None):
    from .connector_oauth import (
        AuthorizationExpired,
        AuthorizationUnavailable,
        Unauthorized,
    )
    from .video_generation import _PinnedHTTPTransport

    _url(url)
    try:
        async with asyncio.timeout(15):
            ips = await (public_addresses(url, route=route) if public else api.addresses(url))
            # A single transport request avoids redirects, cookies, proxies and logging query values.
            method = "POST" if form is not None or registration is not None else "GET"
            request = httpx.Request(method, url, params=params, headers=headers, data=form, json=registration)
            request.headers["Accept-Encoding"] = "identity"
            request.headers.setdefault("Accept", "application/json")
            async with _PinnedHTTPTransport(ips) as transport:
                response = await transport.handle_async_request(request)
                try:
                    if login_hint:
                        if response.status_code in {301, 302, 303, 307, 308}:
                            return response.headers.get("location", "")[:4096]
                        return ""
                    if challenge:
                        return response.headers.get("www-authenticate", "") if response.status_code == 401 else ""
                    if metadata and (response.status_code == 404 or (
                            public and response.status_code == 200
                            and response.headers.get("content-type", "").lower().startswith("text/html"))):
                        raise _NotFound(_METADATA)
                    if metadata and response.status_code != 200:
                        raise AuthorizationUnavailable("暂时无法读取授权服务配置")
                    if revoke and response.status_code == 200:
                        return True
                    if response.status_code == 401:
                        if form is None:
                            raise Unauthorized("平台授权已失效，请重新连接")
                        raise AuthorizationUnavailable("授权服务拒绝客户端认证，请联系管理员检查应用配置")
                    if response.status_code == 403:
                        raise AuthorizationUnavailable("平台拒绝访问，请核对当前账号和权限范围")
                    if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                        raise ValueError()
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(body) + len(chunk) > limit:
                            raise ValueError()
                        body.extend(chunk)
                finally:
                    await response.aclose()
            result = json.loads(body, object_pairs_hook=_unique)
            if form is not None and response.status_code == 400 and isinstance(result, dict):
                if result.get("error") == "invalid_grant":
                    raise AuthorizationExpired("平台授权已失效，请重新连接")
                if result.get("error") in ("invalid_client", "invalid_scope", "unauthorized_client", "access_denied"):
                    raise AuthorizationUnavailable("授权服务拒绝客户端请求，请联系管理员检查应用配置与权限")
            if revoke or response.status_code != (201 if registration is not None else 200) or not isinstance(result, (dict, list)):
                raise ValueError()
            return result
    except PrivateEndpoint:
        if metadata or challenge or login_hint:
            raise
        raise AuthorizationUnavailable(_ENDPOINT) from None
    except (_NotFound, AuthorizationExpired, AuthorizationUnavailable):
        raise
    except Exception:
        raise AuthorizationUnavailable("平台暂时无法验证，请检查网络或服务设置后重试") from None


async def get_json(url, headers, params=None):
    """Fetch a fixed, approved HTTPS resource. The caller enforces tool and argument policy."""
    seen = set()
    for name, value in headers.items():
        if (not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", name)
                or name.lower() in seen or name.lower() in {"host", "cookie", "content-length", "transfer-encoding",
                                                            "connection", "upgrade", "proxy-authorization", "te"}
                or not _text(value, 32768)):
            raise ValueError("平台请求头配置无效")
        seen.add(name.lower())
    return await _request(url, headers=headers, params=params, limit=1024 * 1024)


async def _metadata(*urls):
    for url in dict.fromkeys(urls):
        try:
            result = await _request(url, metadata=True)
        except _NotFound:
            continue
        if not isinstance(result, dict) or "error" in result:
            break
        return result
    raise ValueError(_METADATA)


def _contains(obj, key, *required):
    values = obj.get(key)
    return (isinstance(values, list) and all(isinstance(v, str) for v in values)
            and set(required) <= set(values))


async def _server_metadata(app):
    """Only an explicitly selected MCP policy requires protected resource metadata."""
    mode = app["discovery"]
    if mode == "mcp":
        resource = _url(app["resource"])
        base = "https://" + resource.netloc + "/.well-known/oauth-protected-resource"
        protected = await _metadata(base + resource.path.rstrip("/"), base)
        if (protected.get("resource") != app["resource"]
                or not _contains(protected, "authorization_servers", app["issuer"])
                or ("bearer_methods_supported" in protected
                    and not _contains(protected, "bearer_methods_supported", "header"))):
            raise ValueError(_METADATA)
    issuer = _url(app["issuer"])
    oidc = app["issuer"].rstrip("/") + "/.well-known/openid-configuration"
    prefix = "https://" + issuer.netloc + "/.well-known/"
    path = issuer.path.rstrip("/")
    oauth = prefix + "oauth-authorization-server" + path
    if mode == "oidc":
        return await _metadata(oidc)
    if mode == "auto":
        return await _metadata(oidc, oauth)
    return await _metadata(oauth, prefix + "openid-configuration" + path, oidc)


def _supports_client(app, server):
    field = "token_endpoint_auth_methods_supported"
    if field not in server or _contains(server, field, _auth(app)):
        return True
    # Some issuers advertise only their confidential-client authenticators. In auto
    # mode an explicitly registered public PKCE client still sends no client secret.
    return (app.get("discovery") == "auto" and app.get("flow") == _USER and _auth(app) == "none"
            and any(_contains(server, field, method) for method in ("client_secret_basic", "client_secret_post")))


def _check_server(app, server):
    user = app.get("flow", _USER) == _USER
    grant = "authorization_code" if user else "client_credentials"
    if (server.get("issuer") != app["issuer"] or server.get("token_endpoint") != app["tokenUrl"]
            or (app.get("revocationUrl") and server.get("revocation_endpoint") != app["revocationUrl"])
            or not _supports_client(app, server)
            or (app.get("identitySource") == "oidc" and server.get("userinfo_endpoint") != app["identityUrl"])
            or ("grant_types_supported" in server and not _contains(server, "grant_types_supported", grant))
            or (user and (server.get("authorization_endpoint") != app["authorizationUrl"]
                          or (server.get("authorization_response_iss_parameter_supported") is not True
                              and not (app.get("personal") and app.get("callbackRoute")))
                          or not _contains(server, "code_challenge_methods_supported", "S256")
                          or not _contains(server, "response_types_supported", "code")))):
        raise ValueError(_METADATA)


# Only verified public metadata is cached. Each client, scope and pin is checked on every use.
_metadata_cache: WeakKeyDictionary[asyncio.AbstractEventLoop, dict] = WeakKeyDictionary()


def _cache(app):
    loop = asyncio.get_running_loop()
    key = (app["issuer"], app["discovery"], app["resource"] if app["discovery"] == "mcp" else "")
    return _metadata_cache.setdefault(loop, {}), key, loop.time()


async def discover(app):
    """Recheck pins on each authorization start, even after a recent directory lookup."""
    validate(app)
    if app.get("personal"):
        from . import personal_oauth
        await personal_oauth.recheck(app)
    elif app.get("discovery", "none") != "none":
        cache, key, _ = _cache(app)
        cache.pop(key, None)
        _check_server(app, await _server_metadata(app))


def _within_issuer(issuer, target):
    root = _url(issuer)
    endpoint = _url(target)
    if (endpoint.netloc != root.netloc or not endpoint.path.startswith(root.path.rstrip("/") + "/")
            or "%" in endpoint.path or "//" in endpoint.path or ";" in endpoint.path):
        raise ValueError(_METADATA)
    return target


async def resolve_endpoints(app):
    """Fill missing endpoints under the approved realm. Explicit URLs remain exact pins."""
    user = app["flow"] == _USER
    userinfo = app.get("identitySource") == "oidc"
    if app.get("tokenUrl") and (not user or app.get("authorizationUrl")) and not userinfo:
        return app
    validate(app, offline=True)
    cache, key, now = _cache(app)
    expires, server = cache.get(key, (0, None))
    if expires <= now:
        server = await _server_metadata(app)
    resolved = dict(app)
    if not app.get("tokenUrl"):
        resolved["tokenUrl"] = _within_issuer(app["issuer"], server.get("token_endpoint"))
    if user and not app.get("authorizationUrl"):
        resolved["authorizationUrl"] = _within_issuer(app["issuer"], server.get("authorization_endpoint"))
    if user and not app.get("revocationUrl") and server.get("revocation_endpoint"):
        resolved["revocationUrl"] = _within_issuer(app["issuer"], server["revocation_endpoint"])
    if userinfo:
        resolved["identityUrl"] = _within_issuer(app["issuer"], server.get("userinfo_endpoint"))
        resolved["identityPath"] = ["sub"]
    validate(resolved)
    _check_server(resolved, server)
    if len(cache) >= 128 and key not in cache:
        cache.pop(next(iter(cache)))
    if expires <= now:
        cache[key] = (now + 60, server)
    return resolved


def _verifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", value):
        raise ValueError("授权校验参数无效")
    return value


def authorization_url(app, state, verifier):
    validate(app)
    if app.get("flow", _USER) != _USER or not _text(state):
        raise ValueError(_INVALID)
    digest = hashlib.sha256(_verifier(verifier).encode("ascii")).digest()
    return app["authorizationUrl"] + "?" + urlencode({
        "response_type": "code", "client_id": app["clientId"], "redirect_uri": app["redirectUri"],
        "resource": app["resource"], **({"scope": " ".join(app["scopes"])} if app["scopes"] else {}), "state": state,
        "code_challenge": base64.urlsafe_b64encode(digest).decode().rstrip("="), "code_challenge_method": "S256"})


async def _submit(app, url, data, revoke=False):
    headers = {}
    if _auth(app) == "client_secret_basic":
        pair = quote_plus(app["clientId"]) + ":" + quote_plus(app["clientSecret"])
        headers["Authorization"] = "Basic " + base64.b64encode(pair.encode()).decode()
    else:
        data["client_id"] = app["clientId"]
        if _auth(app) == "client_secret_post":
            data["client_secret"] = app["clientSecret"]
    options = {"public": True, "route": personal_route(app)} if app.get("personal") else {}
    return await _request(url, headers=headers, form=data, revoke=revoke, **options)


async def exchange(app, grant, *, issuer=""):
    """Never allow grant arguments to replace registered client, callback or resource."""
    from .connector_oauth import AuthorizationExpired

    validate(app)
    kind = grant.get("grant_type")
    data = {"grant_type": kind, "resource": app["resource"]}
    if app.get("flow", _USER) == _SERVICE:
        if kind != "client_credentials":
            raise ValueError(_INVALID)
        data["scope"] = " ".join(app["scopes"])
    elif kind == "authorization_code":
        if issuer != app["issuer"] or not _text(grant.get("code"), 8192):
            raise ValueError("授权来源不匹配或授权码无效")
        data.update(code=grant["code"], redirect_uri=app["redirectUri"],
                    code_verifier=_verifier(grant.get("code_verifier")))
    elif kind == "refresh_token" and _text(grant.get("refresh_token"), 16384):
        data["refresh_token"] = grant["refresh_token"]
    else:
        raise AuthorizationExpired("缺少可用的平台授权，请重新连接")
    return await _submit(app, app["tokenUrl"], data)


def tokens(value, app, previous=None):
    from .connector_oauth import AuthorizationExpired

    validate(app)
    if (not isinstance(value, dict) or "error" in value
            or value.get("resource", app["resource"]) != app["resource"]
            or value.get("iss", app["issuer"]) != app["issuer"]
            or not isinstance(value.get("access_token"), str) or not _BEARER.fullmatch(value["access_token"])
            or type(value.get("expires_in")) not in (str, int)
            or ("refresh_token" in value and not _text(value["refresh_token"], 16384))):
        raise AuthorizationExpired("授权响应与平台配置不匹配，请重新连接")
    try:
        record = api.tokens(value, app, previous)
    except AuthorizationExpired:
        raise
    except ValueError:
        raise AuthorizationExpired("平台令牌响应无效，请重新连接") from None
    if app.get("flow", _USER) == _SERVICE:
        record["refreshToken"] = ""
    return record


async def identity(app, token):
    """Bind to a stable account ID from the pinned endpoint. Never interpret unsigned claims."""
    from .connector_oauth import AuthorizationExpired

    validate(app)
    if not app.get("identityUrl"):
        return "", ""
    if not isinstance(token, str) or not _BEARER.fullmatch(token):
        raise AuthorizationExpired("身份验证凭据无效")
    headers = {"Authorization": "Bearer " + token}
    current = (await _request(app["identityUrl"], headers=headers, public=True, route=personal_route(app))
               if app.get("personal") else await get_json(app["identityUrl"], headers))
    return identity_value(current, app["identityPath"], [token], allow_numeric=app.get("identitySource") != "oidc"), ""


def identity_value(current, path, credentials, *, allow_numeric=True):
    """Apply the same identity proof checks to all credential combinations."""
    from .connector_oauth import AuthorizationExpired

    if (not isinstance(current, dict) or current.get("error") or current.get("errors")
            or current.get("ok") is False or current.get("success") is False):
        raise AuthorizationExpired("平台未返回可验证的账号标识")
    for key in path:
        current = current.get(key) if isinstance(current, dict) else None
    # Resource APIs can use integer IDs. An OIDC subject must be a string.
    if allow_numeric and type(current) is int:
        current = str(current)
    if (not _text(current, 256) or re.search(r"\s", current)
            or any(current in (v, v.removeprefix("Bearer ")) for v in credentials)):
        raise AuthorizationExpired("平台未返回可验证的账号标识")
    return current


async def service_token(app):
    if app.get("flow") != _SERVICE:
        raise ValueError(_INVALID)
    await discover(app)
    return tokens(await exchange(app, {"grant_type": "client_credentials"}), app)


async def revoke(app, record):
    """Best effort RFC 7009 revocation. Local withdrawal must never depend on this call."""
    if not app.get("revocationUrl"):
        return False
    validate(app)
    results = []
    for field, hint in (("refreshToken", "refresh_token"), ("accessToken", "access_token")):
        if record.get(field):
            try:
                results.append(await _submit(app, app["revocationUrl"],
                                             {"token": record[field], "token_type_hint": hint}, revoke=True))
            except ValueError:
                results.append(False)
    return bool(results) and all(results)
