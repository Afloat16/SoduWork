"""Pin ordinary conversation grants to reviewed actions and an exact directory revision."""
from __future__ import annotations

import re

from . import (
    capability_catalog,
    connector_catalog,
    connector_model_policy,
    mcp_company_write,
    mcp_servers,
)
from .connector_insert_schema import insert_tables

_WRITES = {
    "gmail": "send_message",
    "postgres": "insert_row", "mysql": "insert_row", "sqlite": "insert_row",
    "github": "create_issue", "jira": "create_issue", "linear": "create_issue",
    "confluence": "create_page",
}


def valid_selection(value):
    if not isinstance(value, dict):
        return False
    fields = set(value)
    if fields in ({"id", "name"}, {"id", "name", "kind"}):
        return True
    required = {"id", "name", "kind", "mode", "revision"}
    if not isinstance(value.get("revision"), str) or not re.fullmatch("[0-9a-f]{64}", value["revision"]):
        return False
    if value.get("mode") == "read":
        return fields == required
    return (fields == required | {"operationId"} and value["mode"] == "confirm"
            and valid_operation(value["operationId"]))


def valid_operation(value):
    return isinstance(value, str) and bool(re.fullmatch("[0-9a-f]{64}", value))


def revision(client, row):
    return mcp_company_write.revision(["conversation-connector", client.id, row])


# Audited against the desktop's pinned @larksuiteoapi/lark-mcp 0.5.1 default preset.
# Grant only reads backed by the scopes requested during personal authorization.
_FEISHU_READS = (
    "im_v1_chat_list",
    "docx_builtin_search", "docx_v1_document_rawContent",
    "wiki_v2_space_getNode", "wiki_v1_node_search",
    "bitable_v1_appTable_list", "bitable_v1_appTableField_list", "bitable_v1_appTableRecord_search",
)


def _native_feishu(row):
    # This narrows an approved personal registration. The desktop separately
    # verifies that its active, account-bound proxy owns the exact endpoint.
    if (row.get("_personal") is not True or row.get("enabled") is not True or row.get("approved") is not True
            or row.get("type") != "http" or row.get("approvedTarget") != row.get("url")
            or any(row.get(key) for key in ("templateKey", "apiDefinition", "command", "args", "env", "keycloak", "oauth"))):
        return False
    suffix = re.fullmatch(r"soduwork-feishu-([a-f0-9]{20})", str(row.get("id")))
    if not suffix or row.get("name") not in ("feishu", "feishu-" + suffix[1][:16]):
        return False
    endpoint = re.fullmatch(r"http://127[.]0[.]0[.]1:([1-9][0-9]{0,4})/mcp", str(row.get("url")))
    headers = row.get("headers")
    return bool(endpoint and 1024 <= int(endpoint[1]) <= 65535
                and isinstance(headers, dict) and set(headers) == {"Authorization"}
                and re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}", str(headers["Authorization"])))


def _template(row):
    template = capability_catalog.mcp_template(str(row.get("templateKey") or ""))
    if (connector_catalog.configurable(template) and row.get("type") == "stdio"
            and row.get("command") == connector_catalog.COMMAND and row.get("args") == [template["providerId"]]):
        return template
    return None


def actions(row):
    if row.get("type") == "http":
        if mcp_servers.is_managed(row):
            return [name for name in row["enabledTools"] if connector_model_policy.allowed(row, name)] if row.get("_personal") else []
        if not _native_feishu(row):
            return []
        return [name for name in _FEISHU_READS if connector_model_policy.allowed(row, name)]
    template = _template(row)
    if not template:
        return []
    return [tool["name"] for tool in template["tools"] if tool["readOnly"] is True
            and connector_model_policy.allowed(row, tool["name"])]


def write_tool(row):
    template = _template(row)
    env = row.get("env") or {}
    if (not template or not row.get("enabled") or row.get("oauth") or row.get("apiDefinition")
            or env.get("ALLOW_WRITES") != "true" or "LINEAR_MCP_ACCESS_TOKEN" in env):
        return ""
    kind = template["providerId"]
    from .connector_database_change import TOOL, enabled
    name = TOOL if enabled(kind, env) else _WRITES.get(kind)
    if not name or not connector_model_policy.allowed(row, name):
        return ""
    if name == "insert_row" and not insert_tables(kind, env):
        return ""
    if not any(t["name"] == name and t["readOnly"] is False for t in template["tools"]):
        return ""
    return name


def describe(client, row, personal):
    spec = mcp_servers.expand_rows([{**row, "_personal": True} if personal else row])[0]
    return {"readRevision": revision(client, spec), "readAvailable": bool(actions(spec)),
            "writeTool": write_tool(spec)}


def summary(client, row, personal):
    """Return routing facts only. A probe resolves the saved row by revision."""
    result = {key: row[key] for key in ("id", "name", "tags", "type", "templateKey", "approved",
                                         "enabled", "enabledTools", "disabledTools") if key in row}
    result.update(describe(client, row, personal))
    result.update(conversationRef=True, headers={}, env={})
    if row.get("approvedTarget"):
        result["approvedTarget"] = mcp_company_write.revision(["target", client.id, row["approvedTarget"]])
    if personal and _native_feishu({**row, "_personal": True}):
        # The desktop must still prove ownership of the exact loopback socket.
        result["url"] = result["approvedTarget"] = row["url"]
    if row.get("oauth"):
        grant = row["oauth"]
        result["oauth"] = {"provider": grant.get("provider"), "connectionId":
                           mcp_company_write.revision(["grant", client.id, grant["connectionId"]])}
    if _template(row):
        result.update(command=row["command"], args=row["args"])
        # Anonymous-read checks need presence, never field values.
        result["env"] = {key: ("••••" if value else "") for key, value in row["env"].items()}
        if "ALLOW_WRITES" in row["env"]:
            result["env"]["ALLOW_WRITES"] = "false" if row["env"]["ALLOW_WRITES"] in ("false", "") else "true"
        if row.get("headers") or row.get("keycloak"):
            result["headers"] = {"configured": True}
    elif row.get("type") == "stdio":
        result["command"] = "other"
    return result


def restrict(spec, row, write=""):
    allowed = actions(row)
    if write:
        if write != write_tool(row) or spec.get("env", {}).get("ALLOW_WRITES") != "true":
            raise ValueError("此连接未授权本轮写入")
        allowed.append(write)
        if write == "database_change":
            spec["_databasePreview"] = True
    if not allowed:
        raise ValueError("此连接没有可用的只读操作")
    # An empty legacy enabledTools list grants every tool. Enforce an explicit
    # upper bound at discovery and invocation, including after catalog updates.
    spec["allowedTools"] = allowed
    spec["enabledTools"] = allowed
    if not write and row.get("type") == "stdio":
        # Read-only providers reject configuration fields outside their reviewed schema.
        template = _template(row)
        if template["providerId"] in {"clickhouse", "elasticsearch"}:
            spec["env"] = {key: value for key, value in spec.get("env", {}).items()
                           if key not in {"ALLOW_WRITES", "DATA_WRITE_SCOPE", "SCHEMA_WRITE_SCOPE"}}
        elif "ALLOW_WRITES" in spec.get("env", {}) or any(
                field["key"] == "ALLOW_WRITES" for field in template["connectionFields"]):
            spec["env"] = {**spec.get("env", {}), "ALLOW_WRITES": "false"}
