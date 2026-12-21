"""Plan and execute reviewed, read-only operations exclusively inside the Hub."""
from __future__ import annotations

import asyncio
import hashlib
import json

from sqlalchemy.ext.asyncio import async_sessionmaker

from . import (
    audit,
    connector_health,
    connector_model_policy,
    conversation_reads,
    mcp_company_write,
    mcp_http,
    mcp_servers,
)
from . import connector_oauth as oauth
from . import managed_bindings as policies
from . import managed_grants as grants
from . import managed_oauth as protocol


def definition(tool):
    # Only the reviewed input projection reaches the model, never server-provided instructions.
    return {"name": tool.name, "description": tool.description, "annotations": {"readOnlyHint": True},
            "inputSchema": {"type": "object", "additionalProperties": False, "required": list(tool.required),
                            "properties": {name: {"type": kind} for name, kind in tool.parameters.items()}}}


async def plan(session, client, row, pinned):
    _, _, binding, app = await grants.validate(session, client, row)
    spec = {"type": "http", "managedInstance": pinned["id"], "managedRevision": pinned["revision"],
            "policyRevision": app["revision"], "managedTools": [definition(t) for t in binding.tools],
            "allowedTools": binding.names, "enabledTools": binding.names, "disabledTools": []}
    return {"servers": {row["name"]: spec}, "connectorSelection": pinned}


async def _mcp_read(request, *args, **kwargs):
    try:
        return await asyncio.to_thread(request, *args, **kwargs)
    except mcp_http.AuthorizationRejected as exc:
        if exc.status == 401:
            raise oauth.Unauthorized("远程服务拒绝当前凭据") from None
        if exc.status == 403:
            raise oauth.AuthorizationUnavailable("远程服务拒绝访问，请检查业务权限") from None
        raise oauth.AuthorizationExpired("远程服务拒绝访问，请检查账号和业务权限") from None


async def remote_catalog(binding, credentials, timeout):
    from .connector_api_oauth import addresses
    from .personal_oauth import PersonalBinding
    protocol._url(binding.url)
    pinned_ips = (await protocol.public_addresses(binding.url, route=binding.route) if isinstance(binding, PersonalBinding)
                  else tuple(await addresses(binding.url)))
    try:
        tools = await _mcp_read(mcp_http.list_tools, {"url": binding.url, "headers": credentials},
                                timeout, pinned_ips=pinned_ips)
    except (oauth.AuthorizationExpired, oauth.AuthorizationUnavailable):
        raise
    except (OSError, ValueError, TimeoutError):
        raise oauth.AuthorizationUnavailable("无法读取受管服务的工具清单") from None
    if len({tool["name"] for tool in tools}) != len(tools):
        raise ValueError("服务返回重复工具")
    return tools, pinned_ips


async def reviewed_catalog(binding, credentials, timeout):
    from .personal_oauth import PersonalBinding
    tools, pinned_ips = await remote_catalog(binding, credentials, timeout)
    found = {tool["name"]: tool for tool in tools}
    for tool in binding.tools:
        actual = found.get(tool.name)
        if not actual:
            raise ValueError("服务缺少管理员批准的工具")
        schema = actual["inputSchema"]
        annotations = actual.get("annotations", {})
        if (not isinstance(annotations, dict) or annotations.get("readOnlyHint", not isinstance(binding, PersonalBinding)) is not True
                or annotations.get("destructiveHint", False) is not False or schema.get("type") != "object"
                or not isinstance(schema.get("properties", {}), dict)
                or not isinstance(schema.get("required", []), list)):
            raise ValueError("受管工具的操作类型或字段已变更")
        accepted = tool.parameters.keys() | tool.fixed.keys()
        # Each mandatory upstream field must always be supplied by the caller or injected by the Hub.
        guaranteed = set(tool.required) | tool.fixed.keys()
        required = schema.get("required", [])
        props = schema.get("properties", {})
        fixed_types = {str: "string", bool: "boolean", int: "integer"}
        expected = {**tool.parameters, **{k: fixed_types[type(v)] for k, v in tool.fixed.items()}}
        if (not accepted <= props.keys() or any(not isinstance(k, str) or k not in guaranteed for k in required)
                or len(required) != len(set(required))
                or any(not isinstance(props[k], dict) or props[k].get("type") != kind
                       for k, kind in expected.items())):
            raise ValueError("受管工具参数不匹配，请管理员复核")
        if tool.schemaDigest:
            encoded = json.dumps(schema, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
            if hashlib.sha256(encoded).hexdigest() != tool.schemaDigest:
                raise ValueError("受管工具结构已变化，请管理员复核")
    return pinned_ips


async def _read(session, client, item, operation, *, probe=False):
    """Retry only an explicitly unauthorized, reviewed read, at most once."""
    rejected = None
    for attempt in range(2):
        binding, record, credentials, renewed = await grants.acquire(
            session, client, item, probe=probe, rejected=rejected)
        try:
            return await operation(binding, record, credentials)
        except oauth.Unauthorized:
            rejected = record.get("generation", 0)
            if attempt or renewed or not binding.issuerRef:
                await grants.reject(session, client, item, rejected, probe=probe)


async def probe(session, client, item):
    async def check(binding, record, credentials):
        if binding.transport == "mcpHttp":
            await reviewed_catalog(binding, credentials, 10)
        return binding, record

    try:
        binding, record = await _read(session, client, item, check, probe=True)
        connected = bool(record.get("account")) or binding.transport == "mcpHttp"
    except oauth.AuthorizationUnavailable:
        raise
    except ValueError:
        if await grants.requires_new_connection(session, client, item):
            return {**connector_health.result("needs_auth"), "requiresNewConnection": True}
        raise
    verified = bool(record.get("account"))
    health = connector_health.result("verified" if verified else "configured", verified,
                                     connectivity_tested=connected)
    return {**health, "target": binding.url, "type": "http", "tools": binding.names, "toolCount": len(binding.tools),
            "requiresNewConnection": not verified}


async def _run(binding, tool, values, credentials, timeout):
    if binding.transport == "httpsApi":
        return await protocol.get_json(binding.url.rstrip("/") + tool.path, credentials, values)
    pinned_ips = await reviewed_catalog(binding, credentials, timeout)
    return await _mcp_read(mcp_http.call, {"url": binding.url, "headers": credentials},
                           tool.name, values, timeout, pinned_ips=pinned_ips)


async def _audit(session, client, binding, record, tool, outcome):
    sessions = async_sessionmaker(session.bind, expire_on_commit=False)
    async with sessions() as tx:
        user = await policies.member(tx, client)
        audit.add(tx, user, "connector.managed_read", "connector", record["connectorId"], binding.label,
                  {"provider": binding.provider, "environment": binding.environment, "actor": binding.actor,
                   "revision": record["bindingRevision"], "device": client.id, "tool": tool.name, "outcome": outcome,
                   "subjectDigest": mcp_company_write.revision([binding.provider, record["account"]])
                                    if record["account"] else None})
        await tx.commit()


async def call(session, client, plan_spec, name, arguments, timeout):
    # Reload the instance rather than relying on a previous tools/list, selection or ticket.
    current = await oauth.active_owner(session, oauth.owner(client))
    rows = [{**r, "_personal": True} for r in mcp_servers.personal_load(current)
            if r["id"] == plan_spec["managedInstance"] and r.get("enabled")]
    if len(rows) != 1 or conversation_reads.revision(current, rows[0]) != plan_spec["managedRevision"]:
        raise ValueError("受管连接已变化，请重新选择")
    item = rows[0]
    _, prior, binding, app = await grants.validate(session, current, item)
    tool = next((t for t in binding.tools if t.name == name), None)
    if (not tool or not tool.readOnly or not connector_model_policy.allowed(plan_spec, name)
            or plan_spec["policyRevision"] != app["revision"]):
        raise ValueError("操作未获批准")
    try:
        values = tool.arguments(arguments, prior["account"])
    except ValueError as exc:
        from .plugin_mcp_limits import LocalRejection
        raise LocalRejection(str(exc)) from None

    secrets = {prior[field] for field in ("accessToken", "refreshToken") if prior.get(field)}
    deadline = None

    async def execute(approved, record, credentials):
        nonlocal deadline
        if record["account"] != prior["account"] or app["revision"] != record["bindingRevision"]:
            raise ValueError("账号或授权已变化，请重新确认")
        secrets.update(v.removeprefix("Bearer ") for v in credentials.values())
        if record.get("refreshToken"):
            secrets.add(record["refreshToken"])
        # A retry shares the original budget. Do not interrupt token rotation to enforce it.
        now = asyncio.get_running_loop().time()
        if deadline is None:
            deadline = now + timeout
        if now >= deadline:
            raise TimeoutError()
        async with asyncio.timeout_at(deadline):
            return await _run(approved, tool, values, credentials, deadline - now)

    await _audit(session, current, binding, prior, tool, "started")
    try:
        result = await _read(session, current, item, execute)
        # A retried operation must not reflect either generation of credentials.
        connector_model_policy.check_output({"url": binding.url, "env": {"USER": prior["account"]}}, result)
        rendered = json.dumps(result, ensure_ascii=False, allow_nan=False)
        if any(json.dumps(v, ensure_ascii=False)[1:-1] in rendered for v in secrets):
            raise ValueError()
    except (grants.ReauthorizationRequired, oauth.AuthorizationUnavailable):
        await _audit(session, current, binding, prior, tool, "failed")
        raise
    except (OSError, ValueError, TimeoutError, TypeError, RecursionError):
        await _audit(session, current, binding, prior, tool, "failed")
        raise ValueError("受管查询失败，请核对连接状态与操作权限") from None
    await _audit(session, current, binding, prior, tool, "completed")
    return result
