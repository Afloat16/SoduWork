"""Authorization-code/PKCE flows, encrypted tokens, and refresh scoped to the current Hub, device
account, and connection.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from urllib.parse import urlencode
from weakref import WeakValueDictionary

import httpx
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..models import AppSetting, Client, User
from . import connector_linear_mcp as linear
from . import connector_oauth_registry as registry
from . import managed_bindings

PREFIX = "connector_oauth_"
PINNED = registry.PINNED

# PostgreSQL serializes workers with SELECT FOR UPDATE. SQLite needs a local
# lock as well. Never cache credentials or completed tasks between requests.
_locks: WeakValueDictionary[tuple[asyncio.AbstractEventLoop, str], asyncio.Lock] = WeakValueDictionary()


def grant_lock(connection_id):
    return _locks.setdefault((asyncio.get_running_loop(), connection_id), asyncio.Lock())


class AuthorizationExpired(ValueError):
    """Explicit provider authorization rejection; transient network failures must not permanently
    disable valid authorization.
    """


class Unauthorized(AuthorizationExpired):
    """An approved resource explicitly rejected the supplied credentials with HTTP 401."""


class AuthorizationUnavailable(ValueError):
    """Temporary network or provider-response failure that callers may retry later."""


class AccountChanged(ValueError):
    """A login for a different account must use a separate connection."""


def now():
    return int(time.time())


def refresh_grace(token, limit):
    """Leave short-lived credentials usable for at least half their lifetime."""
    return min(limit, max(0, (token["expiresAt"] - now()) // 2))


def pack(record):
    return registry.cipher().encrypt(json.dumps(record, separators=(",", ":")).encode()).decode()


def unpack(row):
    try:
        return json.loads(registry.cipher().decrypt(row.value.encode()))
    except Exception:
        raise ValueError("连接授权记录无法读取，请重新连接") from None


def owner(client):
    if not client or not client.user_ref:
        raise ValueError("请先登录后再连接平台账号")
    return {"clientId": str(client.id), "userId": str(client.user_ref), "hub": registry.callback_url()}


def guard(record, client):
    if any(record.get(k) != v for k, v in owner(client).items()):
        raise ValueError("此连接授权不属于当前账号或服务")


async def row_for(session, kind, item_id, lock=False, *, fresh=False):
    if not isinstance(item_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,64}", item_id):
        raise ValueError("连接授权不存在或无权访问")
    query = select(AppSetting).where(AppSetting.key == PREFIX + kind + "_" + item_id)
    if lock:
        query = query.with_for_update()
    if lock or fresh:
        query = query.execution_options(populate_existing=True)
    row = (await session.execute(query)).scalar_one_or_none()
    if row is None:
        raise ValueError("连接授权不存在或已过期")
    return row


async def replace(session, row, record):
    old = row.value
    encoded = pack(record)
    changed = await session.execute(update(AppSetting).where(AppSetting.key == row.key,
        AppSetting.value == old).values(value=encoded).execution_options(synchronize_session=False))
    if changed.rowcount != 1:
        raise ValueError("授权状态刚发生变化，请刷新后重试")
    # Retain the local version for the next conditional update within this transaction.
    from sqlalchemy.orm.attributes import set_committed_value
    set_committed_value(row, "value", encoded)


def current_grant(client, connector_id, provider):
    rows = [item for item in (client.mcp_servers or []) if isinstance(item, dict) and item.get("id") == connector_id]
    if len(rows) > 1:
        raise AccountChanged("连接标识重复，请重新选择")
    binding = rows[0].get("oauth") if rows else None
    if rows and not binding and provider == "linear":
        raise AccountChanged("请新增连接以使用 Linear 只读授权")
    if not binding:
        return None
    if not isinstance(binding, dict) or binding.get("provider") != provider or not binding.get("connectionId"):
        raise AccountChanged("原连接已变化，请重新选择")
    return binding["connectionId"]


async def check_login(session, client, record, account):
    previous = current_grant(client, record["connectorId"], record["provider"])
    if previous != record.get("previousConnectionId"):
        raise AccountChanged("原连接已变化，请重新选择")
    if previous:
        prior = unpack(await row_for(session, "token", previous))
        guard(prior, client)
        if managed_bindings.managed(record["provider"]) and (
                not account or prior.get("bindingRevision") != record.get("bindingRevision")):
            raise AccountChanged("授权配置或账号无法核实，请新增连接")
        if (prior["provider"] != record["provider"] or prior["connectorId"] != record["connectorId"]
                or prior["account"] != account):
            raise AccountChanged("请登录原账号和工作区，其他账号请新增连接")


async def start(session, client, provider, connector_id, spec=None):
    if not isinstance(connector_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,36}", connector_id):
        raise ValueError("请先生成连接标识")
    if managed_bindings.managed(provider):
        from . import managed_grants
        return await managed_grants.start(session, client, provider, connector_id, spec)
    from . import connector_api_oauth as api
    if provider == "api" and (not isinstance(spec, dict) or spec.get("id") != connector_id):
        raise ValueError("接口连接标识无效")
    if provider == "api":
        from .mcp_servers import restore
        previous = next((r for r in (client.mcp_servers or []) if isinstance(r, dict) and r.get("id") == connector_id), {})
        spec = restore(spec, previous)
    app = api.application(spec) if provider == "api" else registry.application(provider)
    if provider == "api":
        await api.addresses(app["authorizationUrl"])
        await api.addresses(app["tokenUrl"])
    elif provider == "linear":
        await linear.discover(request_json)
    attempt, nonce, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(32), secrets.token_urlsafe(48)
    scopes = app["requestedScopes"]
    state = attempt + "." + nonce
    record = {**owner(client), "provider": provider, "connectorId": connector_id,
              "nonceHash": hashlib.sha256(nonce.encode()).hexdigest(), "verifier": verifier,
              "state": "pending", "expiresAt": now() + 600, "application": app["clientId"],
              "redirectUri": app["redirectUri"]}
    if provider == "api":
        record["apiApplication"] = app
    elif provider in PINNED:
        record["previousConnectionId"] = current_grant(client, connector_id, provider)
        if provider == "linear":
            record.update(issuer=app["issuer"], resource=app["resource"])
    session.add(AppSetting(key=PREFIX + "attempt_" + attempt, value=pack(record)))
    await session.flush()
    query = {"client_id": app["clientId"], "redirect_uri": app["redirectUri"],
             "response_type": "code", "scope": " ".join(scopes), "state": state,
             "code_challenge": base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("="),
             "code_challenge_method": "S256"}
    if app["family"] == "google":
        query.update(access_type="offline", prompt="select_account consent")
    elif provider == "linear":
        query.update(resource=app["resource"])
    elif app["family"] == "microsoft":
        query.update(response_mode="query", prompt="select_account")
    return {"attemptId": attempt, "authorizationUrl": app["authorizationUrl"] + "?" + urlencode(query),
            "expiresAt": record["expiresAt"], "state": "pending"}


async def provider_json(response, *, token_endpoint):
    """Only an explicit grant rejection may invalidate a stored refresh token."""
    if response.status_code == 401 and not token_endpoint:
        raise AuthorizationExpired("平台授权已失效，请重新连接")
    if response.status_code in {401, 403}:
        raise AuthorizationUnavailable("平台拒绝访问，请检查应用配置与权限")
    if not 200 <= response.status_code < 300 and not (token_endpoint and response.status_code == 400):
        raise ValueError()
    body = bytearray()
    async for chunk in response.aiter_bytes():
        if len(body) + len(chunk) > 65536:
            raise ValueError()
        body.extend(chunk)
    value = json.loads(body)
    if not isinstance(value, dict):
        raise ValueError()
    if token_endpoint and response.status_code == 400:
        if value.get("error") == "invalid_grant":
            raise AuthorizationExpired("平台授权已失效，请重新连接")
        if value.get("error") in ("invalid_client", "invalid_scope", "unauthorized_client", "access_denied"):
            raise AuthorizationUnavailable("授权服务拒绝客户端请求，请检查应用配置与权限")
        raise ValueError()
    if "error" in value:
        raise ValueError()
    return value


async def request_json(url, *, data=None, token=None):
    # Use catalog-defined endpoints without redirects; never log or display failed responses or third-party profiles.
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        async with asyncio.timeout(15), httpx.AsyncClient(timeout=15, follow_redirects=False) as client:
            async with client.stream("POST" if data else "GET", url, headers=headers, data=data) as response:
                return await provider_json(response, token_endpoint=data is not None)
    except (AuthorizationExpired, AuthorizationUnavailable):
        raise
    except Exception:
        raise AuthorizationUnavailable("平台授权暂时无法验证，请检查网络后重试") from None


def tokens(value, app, previous=None):
    access = value.get("access_token")
    refresh = value.get("refresh_token") or (previous or {}).get("refreshToken")
    if not isinstance(access, str) or not access or len(access) > 16384 or not isinstance(refresh, str) or not refresh or len(refresh) > 16384:
        raise ValueError("平台未提供可续期的授权，请重新同意离线访问")
    if str(value.get("token_type", "Bearer")).lower() != "bearer":
        raise ValueError("平台令牌类型不受支持")
    try:
        seconds = int(value.get("expires_in", 0))
    except (TypeError, ValueError):
        seconds = 0
    if seconds < 60 or seconds > 86400:
        raise ValueError("平台令牌有效期不正确")
    granted = str(value.get("scope") or "").split()
    if app.get("id") == "linear":
        if granted != ["read"] or value.get("resource", linear.RESOURCE) != linear.RESOURCE:
            raise AuthorizationExpired("Linear 仅允许只读授权")
    needed = app["scopes"]
    if app.get("exactScopes"):
        if "scope" not in value and previous:
            granted = previous.get("grantedScopes", [])
        if set(granted) != set(needed):
            raise AuthorizationExpired("平台授权范围与申请不一致，请重新授权")
    normalized = ({s.removeprefix("https://graph.microsoft.com/") for s in granted}
                  if app.get("family") == "microsoft" else set(granted))
    if granted and not set(needed) <= normalized:
        raise ValueError("平台授权范围不足，请重新连接并同意所需权限")
    return {"accessToken": access, "refreshToken": refresh, "expiresAt": now() + seconds,
            "grantedScopes": granted or needed}


async def identity(app, token, *, login=False):
    if app["id"] == "linear":
        from .mcp_http import AuthorizationRejected
        try:
            account, _ = await asyncio.to_thread(linear.identity, token)
        except AuthorizationRejected as exc:
            if exc.status == 403:
                raise AuthorizationUnavailable("Linear 拒绝访问，请检查应用配置与权限") from None
            raise AuthorizationExpired("Linear 授权已失效") from None
        except Exception:
            raise AuthorizationUnavailable("暂时无法验证 Linear 账号和工作区") from None
        return account, ""
    url = app.get("loginIdentityUrl", app["identityUrl"]) if login else app["identityUrl"]
    value = await request_json(url, token=token)
    hint = ""
    if login and app["id"] == "google-drive" and isinstance(value.get("user"), dict):
        # The optional email is for display only. Never persist the full address.
        email = value["user"].get("emailAddress")
        if isinstance(email, str) and re.fullmatch(r"[a-zA-Z0-9][^@\s]{0,63}@[a-zA-Z0-9.-]{1,253}", email):
            hint = email[0] + "***@" + email.split("@")[1]
    for key in app["identityPath"]:
        value = value.get(key) if isinstance(value, dict) else None
    if not isinstance(value, str) or not re.fullmatch(r"[^\s\x00-\x1f\x7f]{1,256}", value):
        raise AuthorizationUnavailable("暂时无法确认平台账号，请稍后重试")
    return value, hint


async def active_owner(session, record, *, lock=False):
    query = select(Client).where(Client.id == record["clientId"]).execution_options(populate_existing=True)
    client = (await session.execute(query.with_for_update() if lock else query)).scalar_one_or_none()
    user = (await session.execute(select(User).where(User.id == record["userId"])
        .execution_options(populate_existing=True))).scalar_one_or_none()
    if client is None or user is None or not user.is_active or client.user_ref != user.id or client.auth_state != "active":
        raise ValueError("当前账号已停用，请重新登录")
    return client


def token_parameters(app):
    if app["id"] == "linear":
        return {"client_id": app["clientId"], "resource": app["resource"]}
    return {"client_id": app["clientId"], "client_secret": app["clientSecret"]}


async def finish(session, state, code, denied=False, *, issuer="", callback_route=""):
    attempt, sep, nonce = str(state or "").partition(".")
    if not sep or len(nonce) > 128:
        raise ValueError("授权回调无效")
    row = await row_for(session, "attempt", attempt, True)
    record = unpack(row)
    if record["state"] != "pending" or record["expiresAt"] <= now() or not hmac.compare_digest(
            record["nonceHash"], hashlib.sha256(nonce.encode()).hexdigest()):
        raise ValueError("授权已过期或已处理，请返回客户端重试")
    if record["hub"] != registry.callback_url():
        raise ValueError("授权服务地址已变化，请重新连接")
    client = await active_owner(session, record)
    managed = managed_bindings.managed(record["provider"])
    if managed:
        from . import managed_grants
        try:
            _, app = await managed_grants.authorized(session, client, record)
        except ValueError:
            # Consume the callback even if a withdrawn policy is later restored.
            record.update(state="needs_auth")
            record.pop("verifier", None)
            record.pop("nonceHash", None)
            record.pop("personalProfile", None)
            await replace(session, row, record)
            await session.commit()
            return False
    else:
        app = record["apiApplication"] if record["provider"] == "api" else registry.application(record["provider"])
    if callback_route != app.get("callbackRoute", ""):
        raise ValueError("授权回调地址不匹配")
    if callback_route and not issuer:
        issuer = app["issuer"]
    if record["application"] != app["clientId"] or record["redirectUri"] != app["redirectUri"]:
        raise ValueError("平台应用配置已变化，请重新连接")
    record["state"] = "processing"
    await replace(session, row, record)
    await session.commit()
    try:
        if denied or not isinstance(code, str) or not code or len(code) > 8192:
            raise ValueError("授权未完成")
        if record["provider"] == "linear" and (issuer != linear.ISSUER or record.get("issuer") != issuer
                                               or record.get("resource") != linear.RESOURCE):
            raise ValueError("Linear 授权来源不匹配")
        if managed:
            token, account, hint = await managed_grants.redeem(session, client, record, code, issuer)
        elif record["provider"] == "api":
            from . import connector_api_oauth as api
            value = await api.exchange(app, {"grant_type": "authorization_code", "code": code,
                "redirect_uri": app["redirectUri"], "code_verifier": record["verifier"]})
            token, account, hint = api.tokens(value, app), "", ""
        else:
            value = await request_json(app["tokenUrl"], data={"grant_type": "authorization_code", "code": code,
                **token_parameters(app),
                "redirect_uri": app["redirectUri"], "code_verifier": record["verifier"]})
            token = tokens(value, app)
            account, hint = await identity(app, token["accessToken"], login=True)
        client = await active_owner(session, record, lock=True)
        # Reacquire the lock before saving tokens so cancellation during processing remains effective.
        row = await row_for(session, "attempt", attempt, True)
        current = unpack(row)
        if current["state"] != "processing":
            raise ValueError("授权已取消")
        if current["expiresAt"] <= now():
            raise ValueError("授权已过期")
        if managed:
            await managed_grants.authorized(session, client, record)
        if managed or record["provider"] in PINNED:
            await check_login(session, client, record, account)
        connection_id = secrets.token_urlsafe(24)
        saved = {k: record[k] for k in ("clientId", "userId", "hub", "provider", "connectorId", "application")}
        saved.update(**token, account=account, state="connected", grace=refresh_grace(token, 30 if managed else 60))
        if record["provider"] == "api":
            saved["apiApplication"] = app
        elif managed or record["provider"] in PINNED:
            saved.update(previousConnectionId=record.get("previousConnectionId"),
                         activationDeadline=record["expiresAt"], accountHint=hint)
            if managed:
                saved["bindingRevision"] = record["bindingRevision"]
                if "personalProfile" in record:
                    saved["personalProfile"] = record["personalProfile"]
            if record["provider"] == "linear":
                saved.update(issuer=record["issuer"], resource=record["resource"], adapter=linear.ADAPTER)
        session.add(AppSetting(key=PREFIX + "token_" + connection_id, value=pack(saved)))
        current.update(state="connected", connectionId=connection_id)
        current.pop("verifier", None); current.pop("nonceHash", None)
        current.pop("apiApplication", None)
        current.pop("personalProfile", None)
        await replace(session, row, current)
        await session.commit()
        return True
    except Exception as exc:
        await session.rollback()
        row = await row_for(session, "attempt", attempt, True)
        current = unpack(row)
        if current["state"] == "processing":
            current["state"] = ("expired" if current["expiresAt"] <= now()
                                else "account_changed" if isinstance(exc, AccountChanged) else "needs_auth")
            current.pop("verifier", None); current.pop("nonceHash", None)
            current.pop("apiApplication", None)
            current.pop("personalProfile", None)
            await replace(session, row, current)
            await session.commit()
        return False


async def matching_connections(session, client, token):
    """Look only at grants for enabled personal connections on this device."""
    by_key = {}
    for item in client.mcp_servers or []:
        binding = item.get("oauth") if isinstance(item, dict) else None
        if (isinstance(binding, dict) and binding.get("provider") == token["provider"] and item.get("enabled")
                and item.get("id") != token["connectorId"] and isinstance(binding.get("connectionId"), str)):
            by_key[PREFIX + "token_" + binding["connectionId"]] = item["id"]
    if not by_key:
        return []
    matches = []
    rows = await session.scalars(select(AppSetting).where(AppSetting.key.in_(by_key.keys())))
    for row in rows:
        try:
            other = unpack(row)
            guard(other, client)
        except ValueError:
            continue
        if (other.get("state") == "connected" and other.get("connectorId") == by_key[row.key]
                and all(other.get(k) == token[k] for k in ("provider", "application", "account"))
                and set(other.get("grantedScopes", [])) == set(token["grantedScopes"])):
            matches.append(by_key[row.key])
    return matches


async def status(session, client, attempt):
    record = unpack(await row_for(session, "attempt", attempt))
    guard(record, client)
    state = record["state"]
    if state in {"pending", "processing"} and record["expiresAt"] <= now():
        state = "expired"
    if state == "account_changed":
        return {"state": state, "message": "请登录原账号和工作区，其他账号请新增连接"}
    if state == "processing":
        state = "pending"
    result = {"state": state, "message": "账号已连接" if state == "connected" else
              "请在平台完成授权" if state == "pending" else "授权未完成，请重新连接"}
    if state == "connected":
        token = unpack(await row_for(session, "token", record["connectionId"]))
        guard(token, client)
        if token["state"] != "connected":
            return {"state": "needs_auth", "message": "账号授权已失效，请重新连接"}
        managed = managed_bindings.managed(record["provider"])
        if managed:
            from . import managed_grants
            await managed_grants.authorized(session, client, token)
            if not token.get("account"):
                result["message"] = "已取得凭据，尚未核实账号"
        if managed or record["provider"] in PINNED:
            if current_grant(client, token["connectorId"], token["provider"]) != record["connectionId"]:
                if token.get("activationDeadline", float("inf")) <= now():
                    return {"state": "expired", "message": "授权已过期，请重新连接"}
                try:
                    await check_login(session, client, token, token["account"])
                except AccountChanged:
                    return {"state": "account_changed", "message": "原连接已变化，请重新选择"}
            result.update(accountHint=token.get("accountHint", ""),
                          previousConnectionId=token.get("previousConnectionId"),
                          matchingConnectorIds=await matching_connections(session, client, token) if token.get("account") else [])
        result["oauth"] = {"provider": record["provider"], "connectionId": record["connectionId"]}
    return result


async def cancel(session, client, attempt):
    # Use the same device lock as saving so a late close request cannot revoke a saved connection.
    await session.refresh(client, with_for_update=True)
    row = await row_for(session, "attempt", attempt, True)
    record = unpack(row); guard(record, client)
    if record["state"] == "connected":
        binding = {"provider": record["provider"], "connectionId": record["connectionId"]}
        if any(isinstance(item, dict) and item.get("oauth") == binding for item in (client.mcp_servers or [])):
            return {"state": "connected"}
        if managed_bindings.managed(record["provider"]):
            from . import managed_grants
            stored = await session.get(AppSetting, PREFIX + "token_" + record["connectionId"])
            if stored:
                await managed_grants.revoke_removed(session, stored)
        await session.execute(delete(AppSetting).where(AppSetting.key == PREFIX + "token_" + record["connectionId"]))
        record.pop("connectionId", None)
    if record["state"] in {"pending", "processing", "connected"}:
        record["state"] = "cancelled"
        record.pop("verifier", None); record.pop("nonceHash", None)
        record.pop("apiApplication", None)
        record.pop("personalProfile", None)
        await replace(session, row, record)
    return {"state": record["state"]}


async def validate_binding(session, client, spec, lock=True):
    binding = spec.get("oauth")
    if not binding:
        return None
    if not isinstance(binding, dict) or set(binding) != {"provider", "connectionId"}:
        raise ValueError("连接授权引用无效")
    provider = binding["provider"]
    if managed_bindings.managed(provider):
        from . import managed_grants
        _, record, _, _ = await managed_grants.validate(session, client, spec, lock)
        return record
    if provider != "api":
        registry.definition(provider)
    if provider != "api" and (spec.get("command") != "soduwork-connector" or spec.get("args") != [provider]):
        raise ValueError("平台授权不能用于其他连接器")
    row = await row_for(session, "token", binding["connectionId"], lock)
    record = unpack(row); guard(record, client)
    if record["connectorId"] != spec.get("id") or record["provider"] != provider:
        raise ValueError("平台授权与当前连接不匹配")
    if provider == "linear":
        linear.validate(spec, record)
    if provider == "api":
        from . import connector_api_oauth
        connector_api_oauth.validate(record, spec)
    elif provider in PINNED and current_grant(client, record["connectorId"], record["provider"]) != binding["connectionId"]:
        # Recheck the pending grant under the save lock. Two completed logins
        # must never replace each other, even if both started on the same ID.
        if record.get("activationDeadline", float("inf")) <= now():
            raise ValueError("授权已过期，请重新连接")
        await check_login(session, client, record, record["account"])
    return record


async def resolve(session, client, spec):
    if managed_bindings.handles(spec):
        raise ValueError("受管连接仅可通过已批准的 Hub 入口调用")
    binding = spec.get("oauth")
    if not binding:
        return spec
    # Read-only validation does not hold the token-row lock; the independent refresh transaction locks and revalidates.
    await validate_binding(session, client, spec, lock=False)
    # Commit rotated refresh tokens in a short independent transaction so later business rollbacks cannot lose them.
    sessions = async_sessionmaker(session.bind, expire_on_commit=False)
    async with grant_lock(binding["connectionId"]), sessions() as auth_session:
        row = await row_for(auth_session, "token", binding["connectionId"], True)
        record = unpack(row); guard(record, client)
        app = record["apiApplication"] if record["provider"] == "api" else registry.application(record["provider"])
        if (record["application"] != app["clientId"] or record["state"] != "connected"
                or app.get("exactScopes") and set(record.get("grantedScopes", [])) != set(app["scopes"])):
            raise AuthorizationExpired("平台授权已失效，请重新连接")
        # The request's device snapshot may predate another caller's rotation.
        await active_owner(auth_session, record)
        grace = record.get("grace", 60) if record.get("refreshToken") else 0
        if record["expiresAt"] <= now() + grace:
            try:
                if record["provider"] == "api":
                    from . import connector_api_oauth as api
                    if not record.get("refreshToken"):
                        raise AuthorizationExpired("平台未提供续期授权，请重新连接")
                    value = await api.exchange(app, {"grant_type": "refresh_token", "refresh_token": record["refreshToken"]})
                    refreshed = api.tokens(value, app, record)
                else:
                    value = await request_json(app["tokenUrl"], data={"grant_type": "refresh_token",
                        **token_parameters(app),
                        "refresh_token": record["refreshToken"]})
                    refreshed = tokens(value, app, record)
                    try:
                        subject, _ = await identity(app, refreshed["accessToken"])
                    except (AuthorizationUnavailable, asyncio.CancelledError):
                        # A provider may have invalidated the old refresh token.
                        # Keep only its replacement and force identity validation
                        # on the next refresh. Never dispatch unverified access.
                        if refreshed["refreshToken"] != record["refreshToken"]:
                            record.update(refreshToken=refreshed["refreshToken"], expiresAt=0, accessToken="")
                            await replace(auth_session, row, record)
                            await auth_session.commit()
                        raise
                    if subject != record["account"]:
                        raise AuthorizationExpired("续期后的平台账号不一致，请重新连接")
                record.update(refreshed, grace=refresh_grace(refreshed, 60))
            except AuthorizationExpired:
                record.update(state="needs_auth", accessToken="", refreshToken="")
                await replace(auth_session, row, record)
                await auth_session.commit()
                raise
            await replace(auth_session, row, record)
            await auth_session.commit()
            # A sign-out during the exchange must prevent dispatch. Retain any
            # rotated refresh token only in its original encrypted grant.
            await active_owner(auth_session, record)
        if record["provider"] == "linear":
            return linear.runtime(spec, record)
        env = {**spec.get("env", {}), app["tokenField"]: record["accessToken"]}
        if record["provider"] != "api":
            env["ALLOW_WRITES"] = "false"
        return {**spec, "env": env}


async def release_removed(session, previous, following):
    """Remove local tokens using only the old configuration stored in the database, in the same
    transaction as deletion or rebinding.
    """
    def references(rows):
        return {item["oauth"]["connectionId"] for item in rows if isinstance(item, dict)
                and isinstance(item.get("oauth"), dict) and isinstance(item["oauth"].get("connectionId"), str)}
    removed = references(previous) - references(following)
    if removed:
        from . import managed_grants
        managed = {r["oauth"]["connectionId"] for r in previous if isinstance(r, dict)
                   and isinstance(r.get("oauth"), dict) and managed_bindings.handles(r)
                   and r["oauth"].get("connectionId") in removed}
        for grant_id in managed:
            row = await session.get(AppSetting, PREFIX + "token_" + grant_id)
            if row:
                await managed_grants.revoke_removed(session, row)
        # Delete token references without decryption so users can remove invalid connections even if the key is lost.
        await session.execute(delete(AppSetting).where(AppSetting.key.in_([PREFIX + "token_" + value for value in removed])))
