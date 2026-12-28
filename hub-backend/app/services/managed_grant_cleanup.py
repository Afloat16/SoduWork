"""Reclaim abandoned managed sign-ins without expiring saved connections."""
import asyncio
import logging

from sqlalchemy import select

from ..models import AppSetting, Client
from . import connector_oauth as oauth
from . import connector_storage, managed_bindings, managed_grants

log = logging.getLogger(__name__)
_ATTEMPT = oauth.PREFIX + "attempt_"
_TOKEN = oauth.PREFIX + "token_"
_BATCH = 128


def _references(device, stored):
    # Inactive profiles still own their saved grants while another account is signed in.
    return {item["oauth"].get("connectionId") for rows in connector_storage.profiles(device, stored).values()
            for item in rows
            if isinstance(item, dict) and isinstance(item.get("oauth"), dict)
            and isinstance(item["oauth"].get("connectionId"), str)}


async def _discard(sessions, snapshot, owner):
    async with sessions() as session:
        if session.bind.dialect.name == "sqlite":
            connection = await session.connection()
            raw = await connection.get_raw_connection()
            if not raw.driver_connection.in_transaction:
                await connection.exec_driver_sql("BEGIN IMMEDIATE")
        if owner:
            # Match the save/cancel lock order. A disabled connection still owns its grant.
            servers = await session.scalar(select(Client._mcp_catalog).where(Client.id == owner).with_for_update())
            if snapshot.key.removeprefix(_TOKEN) in _references(owner, servers):
                return
        row = await session.get(AppSetting, snapshot.key, with_for_update=True)
        # A callback, refresh or another worker may have changed the encrypted record.
        if not row or row.value != snapshot.value:
            return
        if owner:
            await managed_grants.revoke_removed(session, row)
        await session.delete(row)
        await session.commit()
        if owner:
            await managed_grants.after_commit(session)


async def sweep_once(sessions):
    """Encrypted records hide both the provider and the activation deadline. Scan in key order."""
    cursor = ""
    while True:
        async with sessions() as session:
            rows = (await session.execute(select(AppSetting.key, AppSetting.value).where(
                AppSetting.key > cursor, AppSetting.key.startswith(oauth.PREFIX, autoescape=True)
            ).order_by(AppSetting.key).limit(_BATCH))).all()
            candidates = []
            now = oauth.now()
            for row in rows:
                if not row.key.startswith((_ATTEMPT, _TOKEN)):
                    continue
                try:
                    record = oauth.unpack(row)
                except ValueError:
                    continue
                if not isinstance(record, dict) or not managed_bindings.managed(record.get("provider")):
                    continue
                token = row.key.startswith(_TOKEN)
                deadline = record.get("activationDeadline" if token else "expiresAt")
                owner = record.get("clientId")
                if (isinstance(owner, str) and owner and type(deadline) is int and 0 < deadline <= now):
                    candidates.append((row, owner if token else None))
            # Skip active grants in one read per page. Recheck every deletion under the device lock.
            owners = {owner for _, owner in candidates if owner}
            saved = set()
            if owners:
                devices = await session.execute(select(Client.id, Client._mcp_catalog).where(Client.id.in_(owners)))
                for device, stored in devices:
                    saved.update(_references(device, stored))
        for row, owner in candidates:
            if owner and row.key.removeprefix(_TOKEN) in saved:
                continue
            try:
                await _discard(sessions, row, owner)
            except Exception:
                log.warning("Managed grant cleanup deferred for one record")
        if len(rows) < _BATCH:
            return
        cursor = rows[-1].key


async def sweep_loop():
    from ..db import SessionLocal

    while True:
        try:
            await sweep_once(SessionLocal)
        except Exception:
            log.warning("Managed grant cleanup deferred")
        await asyncio.sleep(600)
