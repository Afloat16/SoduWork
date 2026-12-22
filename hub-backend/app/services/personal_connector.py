"""One private desktop pipe per request. No Hub, daemon, listener or device credential."""
from __future__ import annotations

import base64
import ipaddress
import json
import logging
import math
import secrets
import sys
from types import SimpleNamespace

from . import (
    connector_api,
    connector_broker,
    connector_health,
    connector_model_policy,
    conversation_reads,
    mcp_http,
    mcp_servers,
)

LIMIT = 12 * 1024 * 1024


def normalize(raw, old=None):
    if not isinstance(raw, dict) or raw.get("oauth") or mcp_servers.is_managed(raw):
        raise ValueError("Local credentials required")
    if not isinstance(raw.get("enabled", True), bool) or raw.get("approved") is not True:
        raise ValueError("Target approval required")
    item = mcp_servers.personal_spec(mcp_servers.restore(raw, old or {}))
    if "apiDefinition" in item and not connector_api.handles(item):
        raise ValueError("Unexpected API definition")
    if old and mcp_servers.is_builtin(item) and not mcp_servers.is_builtin(old):
        raise ValueError("Create a separate built-in instance")
    if not item["name"] or not item["approved"] or (raw.get("id") and raw["id"] != item["id"]):
        raise ValueError("Invalid connection")
    return item


def project(item):
    # Each saved revision gets a fresh opaque identity, including delete/recreate.
    # Neither the credential nor a guessable hash of it enters a conversation.
    summary = conversation_reads.summary(
        SimpleNamespace(id="local"), item, True, digest=lambda _: secrets.token_hex(32))
    if item.get("apiDefinition"):
        summary["readAvailable"] = bool(api_reads(item))
    elif item["type"] == "http" and not summary["readAvailable"]:
        summary["readAvailable"] = bool(item["enabledTools"])
    builtin = mcp_servers.is_builtin(item)
    view = {**mcp_servers.mask(item), "builtIn": builtin, "canEdit": not builtin, "canDelete": not builtin}
    return {"spec": item, "view": view, "summary": summary}


def api_reads(row):
    return [tool["name"] for tool in row["apiDefinition"]["tools"]
            if tool.get("readOnly") is True and tool.get("method") in {"GET", "HEAD"}
            and connector_model_policy.allowed(row, tool["name"])]


def public_pins(request, item):
    if "publicIps" not in request:
        if "reviewed" in request:
            raise ValueError("Missing public transport")
        return None
    addresses = tuple(ipaddress.ip_address(value) for value in request["publicIps"])
    if (item["type"] != "http" or not item["url"].startswith("https://") or not addresses
            or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in addresses)):
        raise ValueError("Invalid public transport")
    return tuple(map(str, addresses))


def custom_tools(spec, pins=None, reviewed=None, *, preview=False):
    # Only the host can discover tools before the user approves a concrete list.
    if not spec["enabledTools"] and not preview:
        return []
    if spec["enabledTools"]:
        spec["allowedTools"] = spec["enabledTools"]
    visible = []
    for tool in connector_broker.discover(spec["name"], spec, spec["startupTimeoutSeconds"], pinned_ips=pins):
        if pins:
            read = connector_model_policy.project_read(tool, spec, spec["headers"].values())
            if not read:
                continue
            if preview:
                visible.append(read)
                continue
            if not reviewed or read not in reviewed:
                raise ValueError("Tool signature changed")
            schema = {"type": "object", "required": read["required"], "additionalProperties": False,
                      "properties": {key: {"type": kind} for key, kind in read["parameters"].items()}}
        else:
            schema = connector_model_policy.project_read_input(tool, spec, spec["headers"].values())
        if schema:
            visible.append({"name": tool["name"], "inputSchema": schema})
    return visible


def _matches(schema, value):
    """Use the same closed parameter shape for tool discovery and invocation."""
    kind = schema["type"]
    if kind == "object":
        fields = schema["properties"]
        return (isinstance(value, dict) and set(schema["required"]) <= value.keys() <= fields.keys()
                and all(_matches(fields[k], v) for k, v in value.items()))
    if kind == "array":
        return isinstance(value, list) and all(_matches(schema["items"], item) for item in value)
    if kind == "number" and type(value) is float:
        return math.isfinite(value)
    types = {"string": str, "integer": int, "number": int, "boolean": bool, "null": type(None)}
    return type(value) is types[kind] and len(str(value)) <= 4096


def execute(request, item):
    if not item["enabled"] or not item["approved"]:
        raise ValueError("Inactive connection")
    row = {**item, "_personal": True}
    spec = mcp_servers.expand_rows([row])[0]
    write = request.get("writeTool", "")
    if not isinstance(write, str):
        raise ValueError("Invalid grant")
    name = spec["name"]
    pins = public_pins(request, item)
    visible = None
    if not write and spec.get("apiDefinition"):
        spec["allowedTools"] = api_reads(row)
        if "ALLOW_WRITES" in spec["env"]:
            spec["env"]["ALLOW_WRITES"] = "false"
    elif not write and spec["type"] == "http" and not conversation_reads.actions(row):
        visible = custom_tools(spec, pins, request.get("reviewed"))
        spec["allowedTools"] = [tool["name"] for tool in visible]
    else:
        conversation_reads.restrict(spec, row, write)
    if request["action"] == "list":
        tools = visible if visible is not None else connector_broker.discover(name, spec, spec["startupTimeoutSeconds"])
        return {"server": name, "tools": tools[:200]}
    tool, arguments = request["tool"], request["arguments"]
    writing = bool(write) and tool == write
    if writing:
        if request.get("confirmed") is not True or not isinstance(arguments, dict):
            raise ValueError("Confirmation required")
        if tool == "database_change":
            from .connector_database_change import validate_proposal
            validate_proposal(spec, arguments)
        if tool == "insert_row":
            from .connector_insert_schema import authorize
            authorize(spec["args"][0], spec["env"], arguments)
        if spec.get("_databasePreview") is True:
            spec["_databaseApproved"] = True
        if spec["args"] == ["gmail"] and tool == "send_message" and "reply" in arguments:
            spec["_threadApproved"] = True
    if visible is not None:
        read = next((entry for entry in visible if entry["name"] == tool), None)
        if not read or not _matches(read["inputSchema"], arguments):
            raise ValueError("Invalid tool or arguments")
    result = connector_broker.invoke(name, spec, tool, arguments, spec["toolTimeoutSeconds"], pinned_ips=pins)
    if writing and not connector_broker.confirmed_result(spec["args"][0], arguments, result):
        raise ValueError("Unknown write result")
    return {"server": name, "tool": tool, "result": result}


def dispatch(request):
    action = request["action"]
    if action == "linear-identity":
        from . import connector_linear_mcp as linear
        return linear.identity(request["accessToken"])[0]
    if action == "export":
        from . import mcp_export
        return mcp_export.personal(request["rows"], {"ids": request["ids"]})
    if action in {"preview", "import"}:
        from . import mcp_import
        parsed = mcp_import.personal_candidates(mcp_import.parse(
            base64.b64decode(request["data"], validate=True), request["filename"]))
        rows = request["rows"]
        if action == "preview":
            return mcp_import.public_preview(parsed, [row["name"] for row in rows])
        batch = mcp_import.import_rows(parsed, rows, max_total=20)
        return {"entries": [project(normalize({**r, "enabled": False})) for r in batch["imported"]],
                "skipped": batch["skipped"]}
    item = normalize(request["spec"], request.get("old"))
    if action == "prepare":
        return project(item)
    if "linear" in request:
        from . import connector_linear_mcp as linear
        if action not in {"probe", "list", "call"} or request.get("writeTool") or item["env"].get("LINEAR_API_KEY"):
            raise ValueError("Invalid Linear login")
        item = linear.runtime(item, {**request["linear"], "resource": linear.RESOURCE, "issuer": linear.ISSUER,
                                     "adapter": linear.ADAPTER, "grantedScopes": ["read"]})
    if action == "review":
        pins = public_pins(request, item)
        if not pins:
            raise ValueError("Review requires public transport")
        reads = custom_tools(item, pins, preview=True)
        if not 1 <= len(reads) <= 100:
            raise ValueError("No reviewable tools")
        return reads
    if action == "probe":
        if item["type"] == "http" and not conversation_reads.actions({**item, "_personal": True}):
            try:
                names = [tool["name"] for tool in custom_tools(
                    item, public_pins(request, item), request.get("reviewed"))]
            except mcp_http.AuthorizationRejected as error:
                return connector_health.result("needs_auth" if error.status == 401 else "error")
            except Exception:
                return connector_health.result("error")
            if not names or not set(item["enabledTools"]).issubset(names):
                return {**connector_health.result("error"), "requiresReadTools": True}
            return {**connector_health.result(), "tools": names, "toolCount": len(names)}
        result = mcp_servers.probe_sync(item, timeout=120)
        # Do not return a vendor response, error text or transport configuration.
        return {**connector_health.metadata(result),
                "tools": result.get("tools", []), "toolCount": len(result.get("tools", [])),
                "missingEnabledTools": result.get("missingEnabledTools", [])}
    if action in {"list", "call"}:
        return execute(request, item)
    raise ValueError("Unknown action")


def main():
    logging.disable(logging.CRITICAL)
    try:
        raw = sys.stdin.buffer.read(LIMIT + 1)
        if len(raw) > LIMIT:
            raise ValueError("Request too large")
        value = dispatch(json.loads(raw))
        encoded = json.dumps({"ok": True, "value": value}, ensure_ascii=False, allow_nan=False).encode()
        if len(encoded) > LIMIT:
            raise ValueError("Result too large")
    except Exception:
        # A driver exception can contain the complete connection string.
        encoded = b'{"ok":false}'
    sys.stdout.buffer.write(encoded)
    return 0
