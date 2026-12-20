"""Per-device, per-resource grants sharing the Hub's OAuth transaction and encrypted store."""
from __future__ import annotations

import asyncio
import re
import secrets
from contextlib import asynccontextmanager
from typing import NoReturn
from weakref import WeakValueDictionary

from sqlalchemy.ext.asyncio import async_sessionmaker

from ..models import AppSetting
from . import connector_oauth as oauth
from . import managed_bindings as policies
from . import managed_oauth as protocol
from . import personal_oauth

# PostgreSQL serializes workers with SELECT FOR UPDATE. SQLite needs a local
# lock as well. Never cache grants or credentials outside a request.
_locks: WeakValueDictionary[tuple[asyncio.AbstractEventLoop, str], asyncio.Lock] = WeakValueDictionary()


class ReauthorizationRequired(oauth.AuthorizationExpired):
    """The verified user grant expired. Only the original account may resume it."""

    def __init__(self, item):
        super().__init__("连接授权已失效，请使用原账号重新授权")
        self.connector_id = item["id"]
        self.connection_id = item["oauth"]["connectionId"]


def _key_header(name, value):
    if name.lower() == "authorization":
        if not protocol._BEARER.fullmatch(value):
            raise oauth.AuthorizationExpired("访问令牌格式无效")
        return "Bearer " + value
    return value


def headers(binding, record):
    result = {}
    if binding.issuerRef:
        if not record.get("accessToken"):
            raise oauth.AuthorizationExpired("缺少连接授权")
        result["Authorization"] = "Bearer " + record["accessToken"]
    if binding.personalHeader:
        if not record.get("personalKey"):
            raise oauth.AuthorizationExpired("缺少个人凭据")
        result[binding.personalHeader] = _key_header(binding.personalHeader, record["personalKey"])
    if binding.organizationHeader:
        if personal_oauth.owns(binding.provider):
            value = record["personalProfile"]["gatewayKey"]
        else:
            value = policies.secret(binding.organizationKeyRef)
        result[binding.organizationHeader] = _key_header(binding.organizationHeader, value)
    if not result:
        raise oauth.AuthorizationExpired("连接凭据不完整")
    return result


async def subject(binding, app, record):
    if binding.identitySource == "oidc":
        # The gateway key is scoped to the resource. Only the bearer token goes to UserInfo.
        account, _ = await protocol.identity(app, record.get("accessToken"))
        return account
    if not binding.identityUrl:
        return ""
    credentials = headers(binding, record)
    value = await protocol.get_json(binding.identityUrl, credentials)
    return protocol.identity_value(value, binding.identityPath, credentials.values())


async def authorized(session, client, record):
    if personal_oauth.owns(record["provider"]):
        oauth.guard(record, client)
        await policies.member(session, client)
        return personal_oauth.resolve(record)
    return await policies.lookup(session, client, record["provider"], record["bindingRevision"])


async def start(session, client, provider, connector_id, spec):
    if not isinstance(spec, dict):
        raise ValueError("请选择连接")
    previous = oauth.current_grant(client, connector_id, provider)
    profile = None
    if personal_oauth.owns(provider):
        profile = await personal_oauth.prepare(session, client, provider, connector_id, spec, previous)
        binding, app = personal_oauth.resolve({**oauth.owner(client), "provider": provider, "personalProfile": profile})
    else:
        if set(spec) - {"revision", "key"}:
            raise ValueError("请选择已发布的受管连接")
        binding, app = await policies.lookup(session, client, provider, spec.get("revision"))
        if (binding.flow == "personalKey") != ("key" in spec):
            raise ValueError("凭据与企业授权方式不匹配")
    if previous:
        prior = oauth.unpack(await oauth.row_for(session, "token", previous))
        oauth.guard(prior, client)
        if not prior.get("account") or prior.get("bindingRevision") != app["revision"]:
            raise oauth.AccountChanged("授权配置或账号无法核实，请新增连接")
    if not previous and any(row.get("id") == connector_id for row in client.mcp_servers or []):
        raise ValueError("请新增独立连接")
    attempt = secrets.token_urlsafe(24)
    record = {**oauth.owner(client), "connectorId": connector_id, "provider": provider,
              "application": app["clientId"], "redirectUri": app["redirectUri"],
              "previousConnectionId": previous, "bindingRevision": app["revision"],
              "expiresAt": oauth.now() + 600}
    result = {"attemptId": attempt, "expiresAt": record["expiresAt"]}
    if binding.flow == policies.USER:
        import hashlib
        if profile:
            record["personalProfile"] = profile
            result["clientId"] = app["clientId"]
        if not profile or previous:
            await protocol.discover(app)
        nonce = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(48)
        record.update(state="pending", verifier=verifier, nonceHash=hashlib.sha256(nonce.encode()).hexdigest())
        result["authorizationUrl"] = protocol.authorization_url(app, attempt + "." + nonce, verifier)
    else:
        token = {"grantedScopes": [], "expiresAt": 0}
        if binding.flow == policies.SERVICE:
            token = await protocol.service_token(app)
        if binding.flow == "personalKey":
            if not isinstance(spec["key"], str) or not re.fullmatch(r"[!-~]{1,8192}", spec["key"]):
                raise ValueError("个人密钥格式无效")
            token["personalKey"] = spec["key"]
        account = await subject(binding, app, token)
        client = await oauth.active_owner(session, record, lock=True)
        await authorized(session, client, record)
        await oauth.check_login(session, client, record, account)
        grant_id = secrets.token_urlsafe(24)
        saved = {**record, **token, "state": "connected", "account": account,
                 "activationDeadline": record["expiresAt"]}
        session.add(AppSetting(key=oauth.PREFIX + "token_" + grant_id, value=oauth.pack(saved)))
        record.update(state="connected", connectionId=grant_id)
        result["connectionId"] = grant_id
    session.add(AppSetting(key=oauth.PREFIX + "attempt_" + attempt, value=oauth.pack(record)))
    await session.flush()
    return {**result, "state": record["state"]}


async def redeem(session, client, record, code, issuer):
    binding, app = await authorized(session, client, record)
    value = await protocol.exchange(app, {"grant_type": "authorization_code", "code": code,
                                         "code_verifier": record["verifier"]}, issuer=issuer)
    token = protocol.tokens(value, app)
    return token, await subject(binding, app, token), ""


async def validate(session, client, item, lock=False):
    policies.shape(item)
    grant = item["oauth"]
    row = await oauth.row_for(session, "token", grant["connectionId"], lock)
    record = oauth.unpack(row)
    oauth.guard(record, client)
    if record["provider"] != grant["provider"] or record["connectorId"] != item["id"]:
        raise oauth.AuthorizationExpired("连接授权引用已失效")
    binding, app = await authorized(session, client, record)
    if (item["url"] != binding.url or set(item["enabledTools"]) != set(binding.names)
            or not item.get("_personal", True)):
        raise ValueError("受管连接的地址或工具范围已变化")
    active = oauth.current_grant(client, item["id"], binding.provider) == grant["connectionId"]
    if record["state"] != "connected":
        if active and record["state"] == "needs_auth" and binding.actor == "user" and record.get("account"):
            raise ReauthorizationRequired(item)
        raise oauth.AuthorizationExpired("连接授权引用已失效")
    if not active:
        if record["activationDeadline"] <= oauth.now():
            raise oauth.AuthorizationExpired("连接确认已超时，请重新连接")
        await oauth.check_login(session, client, record, record["account"])
    return row, record, binding, app


@asynccontextmanager
async def _locked(session, client, item, probe):
    policies.shape(item)
    sessions = async_sessionmaker(session.bind, expire_on_commit=False)
    key = (asyncio.get_running_loop(), item["oauth"]["connectionId"])
    async with _locks.setdefault(key, asyncio.Lock()), sessions() as tx:
        current = await oauth.active_owner(tx, oauth.owner(client))
        if not probe:
            _check_instance(current, item)
        yield tx, await validate(tx, current, item, lock=True)


async def _expire(tx, row, record, binding, item, *, changed=False) -> NoReturn:
    record.update(state="needs_auth", accessToken="", refreshToken="")
    record.pop("personalKey", None)
    await oauth.replace(tx, row, record)
    await tx.commit()
    if changed:
        raise oauth.AccountChanged("授权账号已变化，请新增连接")
    if binding.actor == "user" and record.get("account"):
        raise ReauthorizationRequired(item) from None
    raise oauth.AuthorizationExpired("连接授权已失效，请检查连接凭据") from None


async def reject(session, client, item, generation, *, probe=False) -> NoReturn:
    """A late 401 must never invalidate a newer access token."""
    async with _locked(session, client, item, probe) as (tx, checked):
        row, record, binding, _ = checked
        if generation != record.get("generation", 0):
            raise oauth.AuthorizationUnavailable("连接凭据已更新，请重试")
        await _expire(tx, row, record, binding, item)


async def _renew(tx, row, record, binding, app, item):
    try:
        if binding.flow == policies.SERVICE:
            token = await protocol.service_token(app)
        else:
            value = await protocol.exchange(app, {"grant_type": "refresh_token",
                                                  "refresh_token": record.get("refreshToken")})
            token = protocol.tokens(value, app, record)
        try:
            account = await subject(binding, app, token)
        except (oauth.AuthorizationUnavailable, asyncio.CancelledError):
            # Persist a consumed refresh token's replacement without publishing
            # the new access token until identity verification succeeds.
            if token.get("refreshToken") and token["refreshToken"] != record.get("refreshToken"):
                record.update(refreshToken=token["refreshToken"], accessToken="", expiresAt=0,
                              generation=record.get("generation", 0) + 1)
                await oauth.replace(tx, row, record)
                await tx.commit()
            raise
    except oauth.AuthorizationExpired:
        await _expire(tx, row, record, binding, item)
    if account != record["account"]:
        await _expire(tx, row, record, binding, item, changed=True)
    # A short-lived token must not be renewed by every waiter in the grace window.
    ttl = token["expiresAt"] - oauth.now()
    record.update(token, generation=record.get("generation", 0) + 1, grace=min(30, max(0, ttl // 2)))
    await oauth.replace(tx, row, record)
    await tx.commit()


async def acquire(session, client, item, *, probe=False, rejected=None):
    """Refresh once per generation and publish rotated credentials before a read."""
    async with _locked(session, client, item, probe) as (tx, checked):
        row, record, binding, app = checked
        renewable = binding.flow == policies.SERVICE or bool(record.get("refreshToken"))
        grace = record.get("grace", 30) if renewable else 0
        denied = rejected == record.get("generation", 0)
        due = bool(binding.issuerRef) and record["expiresAt"] <= oauth.now() + grace
        if not due and not denied and app.get("identityUrl"):
            try:
                if await subject(binding, app, record) != record["account"]:
                    raise oauth.AccountChanged("授权账号已变化，请新增连接")
            except oauth.Unauthorized:
                denied = True
        if due or denied:
            if not renewable:
                await _expire(tx, row, record, binding, item)
            await _renew(tx, row, record, binding, app, item)
        current = await oauth.active_owner(tx, record)
        if not probe:
            _check_instance(current, item)
        await authorized(tx, current, record)
        return binding, record, headers(binding, record), due or denied


def _check_instance(client, item):
    from . import mcp_servers
    rows = [r for r in mcp_servers.personal_load(client) if r["id"] == item["id"] and r.get("enabled")]
    if len(rows) != 1 or {**rows[0], "_personal": True} != item:
        raise oauth.AuthorizationExpired("连接已停用、移除或变化")


async def requires_new_connection(session, client, item):
    """Only offer replacement for the caller's saved instance and a still-published policy."""
    grant = item.get("oauth") or {}
    if oauth.current_grant(client, item["id"], item["templateKey"]) != grant.get("connectionId"):
        return False
    catalog = await policies.catalog(session, client, provider=item["templateKey"])
    published = next((p for p in catalog if p["id"] == item["templateKey"]), None)
    if not published or not published.get("available"):
        return False
    try:
        record = oauth.unpack(await oauth.row_for(session, "token", grant["connectionId"]))
        oauth.guard(record, client)
    except ValueError:
        return True
    return not record.get("account") or published["revision"] != record.get("bindingRevision")


_REVOCATION_TIMEOUT = 5


def _discard_revocations(session):
    session.info.pop("managed_revocations", None)


async def revoke_removed(session, row):
    """Keep only the encrypted grant snapshot while the local deletion holds locks."""
    from sqlalchemy import event

    target = session.sync_session
    if not event.contains(target, "after_rollback", _discard_revocations):
        event.listen(target, "after_rollback", _discard_revocations)
    session.info.setdefault("managed_revocations", []).append(row.value)


async def _revoke_snapshot(value, limit):
    try:
        record = oauth.unpack(AppSetting(value=value))
        if not isinstance(record, dict) or not policies.managed(record.get("provider")):
            return
        tokens = {key: record[key] for key in ("refreshToken", "accessToken") if record.get(key)}
        if not tokens:
            return
        async with limit:
            if personal_oauth.owns(record["provider"]):
                _, app = personal_oauth.resolve(record)
                if app.get("revocationUrl"):
                    return await protocol.revoke(app, tokens)
                return
            data = policies.deployment()
            for binding in data.bindings:
                if binding.provider == record["provider"] and binding.flow == policies.USER:
                    app = await policies.resolve_application(data, binding)
                    if app["revision"] != record["bindingRevision"]:
                        return False
                    if app.get("revocationUrl"):
                        return await protocol.revoke(app, tokens)
    except (ValueError, KeyError, OSError):
        return False


async def after_commit(session):
    pending = session.info.pop("managed_revocations", [])
    if not pending:
        return {}
    # Discovery and both revocation requests share one budget across the batch.
    limit = asyncio.Semaphore(4)
    try:
        async with asyncio.timeout(_REVOCATION_TIMEOUT):
            results = await asyncio.gather(*(_revoke_snapshot(value, limit) for value in pending))
    except TimeoutError:
        return {"upstreamRevoked": False}
    attempted = [result for result in results if result is not None]
    return {"upstreamRevoked": all(attempted)} if attempted else {}
