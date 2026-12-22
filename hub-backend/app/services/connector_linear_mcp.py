"""Opt-in Linear read-only MCP adapter. Personal API keys stay on the existing GraphQL path."""
from __future__ import annotations

import hashlib
import hmac
import json
import re

from . import mcp_http

ISSUER = "https://mcp.linear.app"
RESOURCE = ISSUER + "/mcp/readonly"
ADAPTER = "linear-mcp-read-v1"
TOKEN = "LINEAR_MCP_ACCESS_TOKEN"
PROOF = "LINEAR_MCP_SUBJECT_PROOF"
READS = {"get_viewer": "get_user", "list_issues": "list_issues", "list_teams": "list_teams"}
INPUTS = {"get_workspace": set(), "get_user": {"query"},
          "list_issues": {"limit", "cursor"}, "list_teams": {"limit", "cursor"}}


def metadata(callback):
    if not callback.startswith("https://"):
        raise ValueError("Linear 只读登录需要公开的 HTTPS 服务地址")
    return {"client_id": callback.rsplit("/", 1)[0] + "/linear-client.json", "client_name": "SoduWork",
            "redirect_uris": [callback], "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"], "token_endpoint_auth_method": "none"}


async def discover(request_json):
    # Discovery can disable the pilot, but must never choose a new destination.
    resource = await request_json(ISSUER + "/.well-known/oauth-protected-resource/mcp/readonly")
    server = await request_json(ISSUER + "/.well-known/oauth-authorization-server")
    if (resource.get("resource") != RESOURCE or resource.get("authorization_servers") != [ISSUER]
            or resource.get("scopes_supported") != ["read"] or server.get("issuer") != ISSUER
            or server.get("authorization_endpoint") != ISSUER + "/authorize"
            or server.get("token_endpoint") != ISSUER + "/token"
            or server.get("client_id_metadata_document_supported") is not True
            or server.get("authorization_response_iss_parameter_supported") is not True
            or "S256" not in (server.get("code_challenge_methods_supported") or [])
            or "none" not in (server.get("token_endpoint_auth_methods_supported") or [])):
        raise ValueError("Linear 只读授权服务已变化，请联系管理员")


def handles(spec):
    return spec.get("command") == "soduwork-connector" and TOKEN in (spec.get("env") or {})


def _proof(token, account):
    return hmac.new(token.encode(), account.encode(), hashlib.sha256).hexdigest()


def validate(spec, record):
    tools = spec.get("enabledTools")
    if (not tools or set(tools) - READS.keys() or record.get("issuer") != ISSUER or record.get("adapter") != ADAPTER
            or record.get("resource") != RESOURCE or record.get("grantedScopes") != ["read"]
            or spec.get("args") != ["linear"] or spec.get("command") != "soduwork-connector"
            or spec.get("type") != "stdio" or spec.get("templateKey") != "connector-linear"
            or spec.get("url") or spec.get("headers") or spec.get("apiDefinition")):
        raise ValueError("Linear 只读连接目标或授权范围已变化")


def runtime(spec, record):
    validate(spec, record)
    token = record["accessToken"]
    return {**spec, "env": {TOKEN: token, PROOF: _proof(token, record["account"]), "ALLOW_WRITES": "false"}}


def _remote(token):
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9._~+/-]{1,16384}={0,2}", token):
        raise ValueError("Linear 授权无效")
    return {"url": RESOURCE, "headers": {"Authorization": "Bearer " + token}}


def _catalog(remote, timeout):
    tools = {item["name"]: item for item in mcp_http.list_tools(remote, timeout)}
    for name, keys in INPUTS.items():
        tool = tools.get(name, {})
        schema = tool.get("inputSchema") or {}
        annotations = tool.get("annotations") or {}
        if (schema.get("type") != "object" or not keys.issubset(schema.get("properties") or {})
                or set(schema.get("required") or []) - ({"query"} if name == "get_user" else set())
                or annotations.get("readOnlyHint") is False or annotations.get("destructiveHint") is True):
            raise ValueError("Linear 只读工具已变化，暂时无法验证")


def _read(session, name, args):
    result = session.call("tools/call", {"name": name, "arguments": args})
    if result.get("isError"):
        raise ValueError("Linear 读取失败，请检查连接权限")
    data = result.get("structuredContent")
    if data is None:
        parts = result.get("content") or []
        if len(parts) == 1 and parts[0].get("type") == "text":
            data = json.loads(parts[0]["text"])
    if not isinstance(data, dict) or data.get("error") or data.get("errors"):
        raise ValueError("Linear 返回结果无法验证")
    return data


def _identity(session):
    workspace = _read(session, "get_workspace", {})
    user = _read(session, "get_user", {"query": "me"})
    ids = [workspace.get("id"), user.get("id")]
    if not all(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) for value in ids):
        raise ValueError("无法验证 Linear 账号和工作区")
    return ":".join(ids), user


def identity(token, timeout=10):
    remote = _remote(token)
    _catalog(remote, timeout)
    with mcp_http.HttpSession(remote, timeout) as session:
        return _identity(session)


def _scope(spec):
    enabled = set(spec.get("enabledTools") or [])
    granted = set(spec.get("allowedTools", READS) or [])
    return (enabled & READS.keys() & granted) - set(spec.get("disabledTools") or [])


def _arguments(tool, args):
    if not isinstance(args, dict) or set(args) - (set() if tool == "get_viewer" else {"first", "after"}):
        raise ValueError("Linear 参数无效")
    limit = args.get("first", 50)
    cursor = args.get("after")
    if (type(limit) is not int or not 1 <= limit <= 250 or "after" in args and
            (not isinstance(cursor, str) or not 1 <= len(cursor) <= 10000)):
        raise ValueError("Linear 分页参数无效")
    return {"limit": limit, **({"cursor": cursor} if cursor else {})}


def _project(data, keys):
    return {key: data[key] for key in keys if isinstance(data.get(key), str)}


def _page(session, tool, args):
    key = "issues" if tool == "list_issues" else "teams"
    page = _read(session, READS[tool], args)
    rows = page.get(key)
    more = page.get("hasNextPage")
    cursor = page.get("cursor")
    if (not isinstance(rows, list) or len(rows) > args["limit"] or type(more) is not bool
            or more and (not isinstance(cursor, str) or not cursor)):
        raise ValueError("Linear 分页结果无法验证")
    nodes = []
    for row in rows:
        item = _project(row, ["id", "identifier", "title", "updatedAt"] if key == "issues" else ["id", "name", "key"])
        if key == "issues" and isinstance(row.get("status"), str):
            item["state"] = {"name": row["status"]}
        if not item.get("id"):
            raise ValueError("Linear 返回结果无法验证")
        nodes.append(item)
    return {key: {"nodes": nodes, "pageInfo": {"hasNextPage": more, "endCursor": cursor if more else None}}}


def execute(spec, action, tool, arguments, timeout):
    """Keep the existing connector's public names and filter both discovery and invocation."""
    from . import connector_health
    env = spec.get("env") or {}
    if (spec.get("args") != ["linear"] or env.get("ALLOW_WRITES") != "false"
            or set(env) != {TOKEN, PROOF, "ALLOW_WRITES"} or spec.get("url") or spec.get("headers")):
        raise ValueError("Linear 只读连接配置无效")
    if action == "list":
        # The probe bridge sends only command, args and env. Its caller applies
        # the saved filters after discovery. Normal dispatch always has a scope.
        names = _scope(spec) if "enabledTools" in spec or "allowedTools" in spec else READS
        from pathlib import Path

        from .skills import bundled_root
        catalog = json.loads((Path(bundled_root()) / "mcp-tools/connectors/providers/linear.json").read_text(encoding="utf-8"))
        return json.dumps({"tools": [{"name": item["name"], "inputSchema": item["inputSchema"],
                                     "annotations": {"readOnlyHint": True}, "description": "Linear · " + item["name"]}
                                    for item in catalog["tools"] if item["name"] in names and item["readOnly"]]})
    if action not in {"health", "call"} or action == "call" and tool not in _scope(spec):
        raise ValueError("此操作不在 Linear 只读授权范围内")
    args = _arguments(tool, arguments if arguments is not None else {})
    token = env[TOKEN]
    try:
        remote = _remote(token)
        _catalog(remote, timeout)
        with mcp_http.HttpSession(remote, timeout) as session:
            subject, viewer = _identity(session)
            if not hmac.compare_digest(_proof(token, subject), env[PROOF]):
                raise mcp_http.AuthorizationRejected("Linear 账号或工作区已变化")
            if action == "health":
                return json.dumps(connector_health.result("verified", True))
            data = ({"viewer": _project(viewer, ["id", "name", "email"])} if tool == "get_viewer"
                    else _page(session, tool, args))
            text = json.dumps({"data": data}, ensure_ascii=False)
            if token in text:
                raise ValueError("Linear 返回结果无法验证")
            return json.dumps({"content": [{"type": "text", "text": text}]}, ensure_ascii=False)
    except mcp_http.AuthorizationRejected:
        if action == "health":
            return json.dumps(connector_health.result("needs_auth"))
        raise ValueError("Linear 授权或工作区已变化，请重新连接") from None
    except Exception:
        raise ValueError("Linear 只读连接暂时无法验证，请检查网络及工具权限") from None
