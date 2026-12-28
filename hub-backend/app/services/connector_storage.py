"""Authenticated storage for whole MCP catalogs, including unknown provider fields."""
from __future__ import annotations

import base64
import json

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import Text, cast, select, update

from ..config import get_settings

_VERSION = "mcp.v1"
_BATCH = 64


class CatalogError(ValueError):
    """Never include an envelope, a configuration field or a key in the error."""


def _cipher(scope):
    settings = get_settings()
    key = settings.connector_config_key
    if not key and settings.durable_auth_secret:
        key = settings.auth_secret
    if len(key.strip()) < 32:
        raise CatalogError("请管理员配置持久的连接器加密密钥 CONNECTOR_CONFIG_KEY")
    derived = HKDF(algorithm=hashes.SHA256(), length=32, salt=b"soduwork-mcp-catalog-v1",
                   info=scope.encode()).derive(key.encode())
    return Fernet(base64.urlsafe_b64encode(derived))


def _seal(scope, value):
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    return {_VERSION: _cipher(scope).encrypt(raw).decode()}


def _open(scope, envelope):
    if not isinstance(envelope, dict) or set(envelope) != {_VERSION} or not isinstance(envelope[_VERSION], str):
        raise CatalogError("连接器配置格式异常，请联系管理员检查迁移状态")
    try:
        return json.loads(_cipher(scope).decrypt(envelope[_VERSION].encode()))
    except (InvalidToken, json.JSONDecodeError, UnicodeError):
        raise CatalogError("无法解密连接器配置，请管理员检查原加密密钥") from None


def _personal(device):
    if not device:
        raise CatalogError("请先绑定连接器所属设备")
    return "device/" + device


def profiles(device, stored):
    # A device can change owners or be signed out. Never present the previous
    # owner's catalog to a new login or discard it when that login saves a row.
    if stored is None or stored == []:
        return {}
    accounts = _open(_personal(device), stored)
    if not isinstance(accounts, dict) or any(not isinstance(rows, list) for rows in accounts.values()):
        raise CatalogError("个人连接器配置格式异常")
    return accounts


def personal(device, owner, stored, rows):
    accounts = profiles(device, stored)
    if rows:
        if not isinstance(rows, list):
            raise CatalogError("个人连接器配置格式异常")
        accounts[owner or ""] = rows
    else:
        accounts.pop(owner or "", None)
    return _seal(_personal(device), accounts) if accounts else []


def company(rows):
    return json.dumps(_seal("company", rows)) if rows else "[]"


def _decode(value):
    try:
        return json.loads(value) if value and value.strip() else []
    except (TypeError, ValueError):
        raise CatalogError("公司连接器配置格式异常") from None


def published(value):
    stored = _decode(value)
    rows = _open("company", stored) if stored != [] else []
    if not isinstance(rows, list):
        raise CatalogError("公司连接器配置格式异常")
    return rows


async def _catalogs(session, *, lock=False):
    from ..models import Client

    cursor = None
    while True:
        query = select(Client.id, Client.user_ref, Client._mcp_catalog).where(
            cast(Client._mcp_catalog, Text) != "[]")
        if cursor is not None:
            query = query.where(Client.id > cursor)
        if lock:
            query = query.with_for_update()
        block = (await session.execute(query.order_by(Client.id).limit(_BATCH))).all()
        for record in block:
            yield record
        if len(block) < _BATCH:
            break
        cursor = block[-1][0]


async def forget_account(session, user_id):
    """Erase only this user, including signed-out devices and inactive profiles."""
    from ..models import Client

    async for device, _, stored in _catalogs(session):
        if user_id not in profiles(device, stored):
            continue
        # Recheck under the same lock as a personal save. Other accounts on
        # this device may have changed between the scan and the delete.
        current = await session.scalar(select(Client._mcp_catalog).where(Client.id == device).with_for_update())
        if user_id in profiles(device, current):
            remaining = personal(device, user_id, current, [])
            await session.execute(update(Client).where(Client.id == device).values(_mcp_catalog=remaining))


async def migrate(session):
    """Convert legacy arrays before serving traffic. Commit once after all catalogs verify."""
    from ..models import AppSetting, Client
    from .mcp_servers import SETTING_KEY

    # PostgreSQL locks just populated rows. SQLite needs an explicit write
    # transaction because its driver may otherwise defer BEGIN until the update.
    if session.bind.dialect.name == "sqlite":
        connection = await session.connection()
        raw = await connection.get_raw_connection()
        if not raw.driver_connection.in_transaction:
            await connection.exec_driver_sql("BEGIN IMMEDIATE")
    shared = await session.get(AppSetting, SETTING_KEY, with_for_update=True)
    if shared:
        old = _decode(shared.value)
        if isinstance(old, list) and old:
            shared.value = company(old)
            if published(shared.value) != old:
                raise CatalogError("公司连接器配置迁移验证失败")
        else:
            published(shared.value)
    async for device, owner, old in _catalogs(session, lock=True):
        if isinstance(old, list) and old:
            # Keep an unassigned legacy device's data sealed and unclaimed.
            stored = personal(device, owner, [], old)
            if profiles(device, stored).get(owner or "") != old:
                raise CatalogError("个人连接器配置迁移验证失败")
            await session.execute(update(Client).where(Client.id == device).values(_mcp_catalog=stored))
        else:
            profiles(device, old)
    await session.commit()
