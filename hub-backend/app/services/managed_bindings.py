"""Immutable, operator-owned resource policies. No user, draft or tool can supply an endpoint."""
from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from ..models import User
from . import connector_oauth_registry as registry
from . import managed_oauth as protocol
from . import mcp_company_write

PREFIX = "managed:"
_ID = r"[a-z0-9][a-z0-9_.-]{0,63}"
USER = "authorizationCodePkce"
SERVICE = "clientCredentials"
_INVALID = "受管连接配置无效，请联系管理员"
_STALE = "受管连接已变更或不可用，请重新选择"
_LOCKED = {"authorization", "host", "content-type", "content-length", "connection", "cookie",
           "proxy-authorization", "transfer-encoding", "accept", "upgrade", "te", "mcp-session-id",
           "mcp-protocol-version", "forwarded", "user-agent"}


class Policy(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Authority(Policy):
    issuer: str
    authorizationUrl: str = ""
    tokenUrl: str = ""
    revocationUrl: str = ""
    discovery: Literal["none", "mcp", "oidc", "auto"] = "none"


class Read(Policy):
    name: str = Field(pattern=r"^[a-zA-Z0-9_.-]{1,128}$")
    readOnly: bool
    description: str = Field(default="", max_length=500)
    path: str = ""
    parameters: dict[str, Literal["string", "integer", "boolean"]] = Field(default_factory=dict)
    required: list[str] = Field(default_factory=list)
    fixed: dict[str, str | int | bool] = Field(default_factory=dict)
    scope: Literal["resource", "self"]
    schemaDigest: str = Field(default="", pattern=r"^([a-f0-9]{64})?$")

    def arguments(self, values, account):
        if not isinstance(values, dict) or values.keys() - self.parameters.keys():
            raise ValueError("操作包含未获准参数")
        if set(self.required) - values.keys():
            raise ValueError("操作缺少必填参数")
        types = {"string": str, "integer": int, "boolean": bool}
        for name, value in values.items():
            if type(value) is not types[self.parameters[name]] or len(str(value)) > 4096:
                raise ValueError("操作参数格式无效")
        if self.scope == "self" and not account:
            raise ValueError("请先核实当前账号身份")
        return {**values, **{k: account if v == "$subject" else v for k, v in self.fixed.items()}}


class Binding(Policy):
    id: str = Field(pattern="^" + _ID + "$")
    version: int = Field(ge=1)
    label: str = Field(min_length=1, max_length=48)
    environment: str = Field(min_length=1, max_length=32)
    transport: Literal["mcpHttp", "httpsApi"]
    url: str = Field(max_length=400)
    userIds: list[str] = Field(default_factory=list)
    orgIds: list[str] = Field(default_factory=list)
    flow: Literal["authorizationCodePkce", "clientCredentials", "personalKey", "organizationKey"]
    issuerRef: str = ""
    clientId: str = ""
    clientSecretRef: str = ""
    tokenAuth: Literal["none", "client_secret_basic", "client_secret_post"] = "none"
    scopes: list[str] = Field(default_factory=list)
    identitySource: Literal["resource", "oidc"] = "resource"
    identityUrl: str = ""
    identityPath: list[str] = Field(default_factory=list)
    personalHeader: str = ""
    organizationHeader: str = ""
    organizationKeyRef: str = ""
    tools: list[Read] = Field(min_length=1, max_length=100)

    @property
    def actor(self):
        return "user" if self.flow in (USER, "personalKey") else "service"

    @property
    def provider(self):
        return PREFIX + self.id

    @property
    def names(self):
        return [tool.name for tool in self.tools]

    def check(self):
        endpoint = protocol._url(self.url)
        if (not self.label.strip() or not self.environment.strip()
                or not (self.userIds or self.orgIds)
                or any(not value.strip() or value == "*" for value in self.userIds + self.orgIds)
                or len(set(self.names)) != len(self.names)
                or bool(self.personalHeader) != (self.flow == "personalKey")
                or bool(self.organizationHeader) != bool(self.organizationKeyRef)
                or (self.flow == "organizationKey" and not self.organizationKeyRef)
                or (self.flow in (USER, SERVICE)) != bool(self.issuerRef)
                or (self.issuerRef and not self.clientId)
                or (not self.issuerRef and (self.scopes or self.clientId or self.clientSecretRef or self.tokenAuth != "none"))
                or bool(self.identityUrl) != bool(self.identityPath)):
            raise ValueError(_INVALID)
        if self.identitySource == "oidc":
            # Never mix resource headers or a caller-chosen subject path into OIDC UserInfo.
            if self.flow != USER or "openid" not in self.scopes or self.identityUrl or self.identityPath:
                raise ValueError(_INVALID)
        elif self.identityUrl and (protocol._url(self.identityUrl).netloc != endpoint.netloc
                                   or any(not part for part in self.identityPath)):
            raise ValueError(_INVALID)
        used = set(_LOCKED)
        if not self.issuerRef:
            used.remove("authorization")
        for name in (self.personalHeader, self.organizationHeader):
            if not name:
                continue
            if (not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,62}", name) or name.lower() in used
                    or name.lower().startswith(("proxy-", "x-forwarded-", "mcp-"))):
                raise ValueError(_INVALID)
            used.add(name.lower())
        for tool in self.tools:
            keys = [k.lower() for k in [*tool.parameters, *tool.fixed]]
            if (not tool.readOnly or len(keys) != len(set(keys))
                    or len(tool.required) != len(set(tool.required)) or set(tool.required) - tool.parameters.keys()
                    or any(not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", k) for k in keys)
                    or (tool.scope == "self" and (self.actor != "user" or not (self.identityUrl or self.identitySource == "oidc")
                                                or "$subject" not in tool.fixed.values()))
                    or ("$subject" in tool.fixed.values() and tool.scope != "self")):
                raise ValueError(_INVALID)
            if self.transport == "httpsApi":
                if (not re.fullmatch(r"/[a-zA-Z0-9_./~-]*", tool.path) or "//" in tool.path
                        or set(tool.path.split("/")) & {".", ".."} or tool.schemaDigest):
                    raise ValueError(_INVALID)
            elif tool.path:
                raise ValueError(_INVALID)


class Deployment(Policy):
    schemaVersion: Literal[1]
    authorizationServers: dict[str, Authority] = Field(default_factory=dict)
    bindings: list[Binding] = Field(max_length=200)


def managed(provider):
    return isinstance(provider, str) and provider.startswith(PREFIX)


def handles(row):
    grant = row.get("oauth")
    return managed(row.get("templateKey")) or isinstance(grant, dict) and managed(grant.get("provider"))


def shape(row):
    """Keep disabled/revoked rows removable even when their published binding no longer exists."""
    grant = row.get("oauth") or {}
    provider = row["templateKey"]
    if (not re.fullmatch(PREFIX + _ID, provider) or set(grant) != {"provider", "connectionId"}
            or grant.get("provider") != provider or not isinstance(grant.get("connectionId"), str)
            or not re.fullmatch(r"[a-zA-Z0-9_-]{32,64}", grant["connectionId"])
            or row["type"] != "http" or not row.get("approved") or row["url"] != row["approvedTarget"]
            or any(row.get(k) for k in ("command", "args", "env", "headers", "apiDefinition", "keycloak", "disabledTools"))
            or not row.get("enabledTools")):
        raise ValueError(_INVALID)
    protocol._url(row["url"])
    return row


def secret(ref):
    """Resolve only named Hub secret mounts, without inheriting values in child processes."""
    if not re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", ref):
        raise ValueError(_INVALID)
    directory = getattr(registry.get_settings(), "connector_binding_secrets_dir", "")
    try:
        if not directory or not Path(directory).is_absolute():
            raise ValueError()
        root = Path(directory).resolve(strict=True)
        path = (root / ref).resolve(strict=True)
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError()
        with path.open("rb") as source:
            value = source.read(8195).decode("ascii").removesuffix("\n").removesuffix("\r")
        if not re.fullmatch(r"[!-~]{1,8192}", value):
            raise ValueError()
        return value
    except (OSError, ValueError, RuntimeError):
        raise ValueError("请管理员检查企业连接凭据") from None


def deployment():
    location = getattr(registry.get_settings(), "connector_bindings_file", "")
    if not location:
        return Deployment(schemaVersion=1, bindings=[])
    try:
        with Path(location).open("rb") as source:
            raw = source.read(1048577)
        if len(raw) > 1048576:
            raise ValueError()
        data = Deployment.model_validate(json.loads(raw, object_pairs_hook=protocol._unique))
        if (len({b.id for b in data.bindings}) != len(data.bindings)
                or any(re.fullmatch(r"self-[a-f0-9]{32}", b.id) for b in data.bindings)):
            raise ValueError()
        return data
    except (OSError, RecursionError, ValueError):
        raise ValueError(_INVALID) from None


def application(data, binding):
    binding.check()
    if binding.organizationKeyRef:
        value = secret(binding.organizationKeyRef)
        if binding.organizationHeader.lower() == "authorization" and not protocol._BEARER.fullmatch(value):
            raise ValueError(_INVALID)
    app = {"clientId": binding.clientId or binding.provider, "resource": binding.url,
           "redirectUri": registry.callback_url(), "flow": binding.flow, "scopes": binding.scopes,
           "identityUrl": binding.identityUrl, "identityPath": binding.identityPath}
    if binding.issuerRef:
        authority = data.authorizationServers.get(binding.issuerRef)
        if not authority:
            raise ValueError(_INVALID)
        app.update(authority.model_dump(), tokenAuth=binding.tokenAuth)
        if binding.identitySource == "oidc":
            app["identitySource"] = "oidc"
        incomplete = (not authority.tokenUrl or (binding.flow == USER and not authority.authorizationUrl)
                      or binding.identitySource == "oidc")
        if incomplete and "discovery" not in authority.model_fields_set:
            app["discovery"] = "auto"
        if incomplete and app["discovery"] == "none":
            raise ValueError(_INVALID)
        if binding.clientSecretRef:
            app["clientSecret"] = secret(binding.clientSecretRef)
        protocol.validate(app, offline=True)
    return app


async def resolve_application(data, binding):
    return await _resolve(binding, application(data, binding))


async def _resolve(binding, app):
    if binding.issuerRef:
        app = await protocol.resolve_endpoints(app)
    # Hash policy and secret references, never the rotating secret material.
    app["revision"] = mcp_company_write.revision([binding.model_dump(exclude={"label", "identitySource"}),
                                                 {k: v for k, v in app.items() if k != "clientSecret"}])
    return app


async def member(session, client):
    if not client or not client.user_ref or client.auth_state != "active":
        raise ValueError(_STALE)
    user = await session.get(User, client.user_ref, populate_existing=True)
    if not user or not user.is_active or user.account_deleted_at:
        raise ValueError(_STALE)
    return user


def permits(binding, user):
    return user.id in binding.userIds or bool(user.org_id and user.org_id in binding.orgIds)


async def lookup(session, client, provider, revision):
    user = await member(session, client)
    data = deployment()
    for binding in data.bindings:
        if binding.provider == provider and permits(binding, user):
            app = await resolve_application(data, binding)
            if revision == app["revision"]:
                return binding, app
            break
    raise ValueError(_STALE)


async def catalog(session, client, *, summary=False, provider=None):
    from . import personal_oauth
    try:
        data = deployment()
        personal = (personal_oauth.enabled() and (not provider or personal_oauth.owns(provider))
                    and any(isinstance(r, dict) and personal_oauth.owns(r.get("templateKey"))
                            for r in getattr(client, "mcp_servers", None) or []))
        if not data.bindings and not personal:
            return []
        user = await member(session, client)
        registry.cipher()
    except ValueError:
        return []
    bindings = [b for b in data.bindings if permits(b, user) and (provider is None or b.provider == provider)]
    limit = asyncio.Semaphore(6)

    async def entry(binding):
        info = {"id": binding.provider, "label": binding.label, "actor": binding.actor,
                "environment": binding.environment}
        try:
            app = application(data, binding)
        except ValueError:
            return None
        if summary:
            # Opening an ordinary conversation must not contact any identity provider.
            return info
        try:
            async with asyncio.timeout(6), limit:
                app = await _resolve(binding, app)
        except (ValueError, TimeoutError):
            # Reserve the managed target even during outages to prevent a silent static fallback.
            return {**info, "url": binding.url, "transport": binding.transport,
                    "managed": True, "available": False}
        # Publish only header names so Studio can check dual-credential requirements locally.
        headers = ["Authorization"] if binding.issuerRef else []
        headers.extend(name for name in (binding.personalHeader, binding.organizationHeader) if name)
        item = {**info, "url": binding.url, "transport": binding.transport, "credentialHeaders": headers,
                "tools": binding.names, "flow": binding.flow,
                "revision": app["revision"], "managed": True, "available": True, "scopes": binding.scopes}
        if binding.flow == USER:
            item.update({key: app[key] for key in ("authorizationUrl", "redirectUri", "clientId", "resource")})
        return item

    items = [item for item in await asyncio.gather(*(entry(b) for b in bindings)) if item]
    if personal:
        items.extend(await personal_oauth.catalog(session, client, summary, provider, data))
    return items


def check_deployment():
    """Validate the entire local policy without contacting providers or printing credentials."""
    registry.cipher()
    data = deployment()
    routes = protocol.approved_routes()
    if not data.bindings and (not routes or registry.get_settings().connector_bindings_file):
        raise ValueError("未配置受管连接")
    for binding in data.bindings:
        try:
            application(data, binding)
        except ValueError as exc:
            raise ValueError(f"{binding.id} — {exc}") from None
    return len(data.bindings)


if __name__ == "__main__":
    try:
        print(f"Validated {check_deployment()} managed bindings.")
    except ValueError as error:
        raise SystemExit(str(error)) from None
