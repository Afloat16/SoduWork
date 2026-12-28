"""Derive a single-operation capability from a device-confirmed conversation proposal."""
from __future__ import annotations

import hmac
import json
import time

from ..auth import sign_claims, verify_claims
from . import mcp_company_write

_MISSING = "写入确认无效或已过期，请在当前设备重新确认"
_CHANGED = "写入目标或内容已变更，未执行新请求，请重新确认"


def _digest(claims, arguments):
    if not isinstance(arguments, dict) or not arguments:
        raise ValueError(_MISSING)
    try:
        data = json.dumps(arguments, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
        if len(data) > 16384:
            raise ValueError()
        # Use the original ticket ID for both the approval and the turn's shared rate limit.
        return mcp_company_write.revision(["connector-confirm-v1", claims["cid"], claims["uid"],
            claims["ver"], claims["jti"], claims["connectorSelection"], data])
    except (KeyError, TypeError, ValueError, RecursionError):
        raise ValueError(_MISSING) from None


async def confirm(session, client, body):
    """The desktop keeps both tickets outside the model and confirms with its device session."""
    from . import plugin_mcp_gateway

    if (set(body) != {"ticket", "server", "tool", "arguments"}
            or not isinstance(body["ticket"], str) or len(body["ticket"]) > 16384):
        raise ValueError(_MISSING)
    claims = verify_claims(body["ticket"], token_type="plugin-mcp") or {}
    selection = claims.get("connectorSelection") or {}
    if (not claims.get("jti") or "writeApproval" in claims or selection.get("mode") != "confirm"
            or client.auth_state != "active" or claims.get("cid") != client.id or claims.get("uid") != client.user_ref
            or claims.get("ver") != int(client.auth_version or 1)
            or selection.get("name") != body["server"] or selection.get("writeTool") != body["tool"]):
        raise ValueError(_MISSING)
    digest = _digest(claims, body["arguments"])
    # Re-resolve the signed revision, instance and write tool after the user has reviewed the preview.
    servers = await plugin_mcp_gateway.authorized_servers(session, client, claims)
    if selection["name"] not in servers:
        raise ValueError(_CHANGED)
    if selection["writeTool"] == "database_change":
        from .connector_database_change import validate_proposal
        validate_proposal(servers[selection["name"]], body["arguments"])
    now = int(time.time())
    ttl = min(60, claims["exp"] - now)
    if ttl <= 0:
        raise ValueError(_MISSING)
    ticket = sign_claims({**claims, "writeApproval": digest}, token_type="plugin-mcp",
                         ttl_seconds=ttl, issued_at=now, token_id=claims["jti"])
    return {"ticket": ticket, "expiresIn": ttl}


def require(claims, arguments):
    """Check the exact parameters immediately before the durable operation fence."""
    digest = claims.get("writeApproval")
    if not isinstance(digest, str) or claims.get("exp", 0) <= int(time.time()):
        raise ValueError(_MISSING)
    if not hmac.compare_digest(digest, _digest(claims, arguments)):
        raise ValueError(_CHANGED)
