"""Bind an interrupted read to a direct, same-account rotation of its managed grant."""
from __future__ import annotations

import hmac
import re

from . import connector_oauth as oauth
from . import conversation_reads, managed_grants, mcp_company_write, mcp_servers
from . import managed_bindings as policies

_TTL = 600
_STOP = "原会话、账号或连接已变化，请重新发起查询"


async def _proof(session, client, selection, ref, expires, *, failed=None):
    if (not isinstance(selection, dict) or selection.get("personal") is not True
            or selection.get("mode") != "read" or not isinstance(ref, str) or not 1 <= len(ref.strip()) <= 120):
        raise ValueError(_STOP)
    version = client.auth_version
    client = await oauth.active_owner(session, oauth.owner(client))
    if client.auth_version != version:
        raise ValueError(_STOP)
    rows = [item for item in mcp_servers.personal_load(client) if item["id"] == selection["id"]]
    if len(rows) != 1 or not policies.handles(rows[0]):
        raise ValueError(_STOP)
    item = policies.shape(mcp_servers.expand_rows([{**rows[0], "_personal": True}])[0])
    if (not item.get("enabled") or selection["name"] != item["name"]
            or selection["revision"] != conversation_reads.revision(client, item)):
        raise ValueError(_STOP)

    grant = item["oauth"]
    current = grant["connectionId"]
    # The refresh transaction can have expired this grant in a separate session.
    row = await oauth.row_for(session, "token", current, fresh=True)
    record = oauth.unpack(row)
    oauth.guard(record, client)
    if (record["provider"] != grant["provider"] or record["connectorId"] != item["id"]
            or not record.get("account")):
        raise ValueError(_STOP)
    binding, app = await managed_grants.authorized(session, client, record)
    if binding.flow != policies.USER:
        raise ValueError(_STOP)
    if failed is not None:
        if (record["state"] != "needs_auth" or failed.connector_id != item["id"]
                or failed.connection_id != current):
            raise ValueError(_STOP)
        prior = current
    else:
        prior = record.get("previousConnectionId")
        if not prior or prior == current or record["state"] != "connected":
            raise ValueError(_STOP)
    # Reconstruct the exact previous selection. Only the opaque grant ID may change.
    original = {**item, "oauth": {**grant, "connectionId": prior}}
    digest = mcp_company_write.revision(["managed-read-resume-v1", expires, oauth.owner(client),
                                         client.auth_version, ref.strip(), original,
                                         app["revision"], record["account"]])
    return f"{expires}.{digest}"


async def failure_metadata(session, client, claims, error):
    """Keep the proof out of tool content. It cannot authorize a request by itself."""
    if not isinstance(error, managed_grants.ReauthorizationRequired):
        return {}
    try:
        proof = await _proof(session, client, claims.get("connectorSelection"), claims.get("ref"),
                             oauth.now() + _TTL, failed=error)
    except (ValueError, KeyError, TypeError):
        return {}
    return {"_meta": {"soduwork": {"code": "managed_reauth_required", "renewalProof": proof}}}


async def verify(session, client, selection, ref, proof):
    if not isinstance(proof, str) or not re.fullmatch(r"[0-9]{1,12}\.[0-9a-f]{64}", proof):
        raise ValueError(_STOP)
    expires = int(proof.split(".", 1)[0])
    now = oauth.now()
    if not now < expires <= now + _TTL:
        raise ValueError(_STOP)
    expected = await _proof(session, client, selection, ref, expires)
    if not hmac.compare_digest(proof, expected) or expires <= oauth.now():
        raise ValueError(_STOP)
