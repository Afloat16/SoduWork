"""Trusted connector execution shared by conversation, plugin and task grants."""
from __future__ import annotations

from . import connector_model_policy as policy


def allowed(spec, tool, *, invoking=False, task=False):
    """Separate saved database permissions from a single interactive write approval."""
    if not policy.allowed(spec, tool):
        return False
    from . import connector_database as database
    if not database.handles(spec):
        return True
    tools = database.definition(spec["args"][0])["tools"]
    declared = next((item for item in tools if item["name"] == tool), None)
    if not declared:
        return False
    if declared["readOnly"] is True:
        return True
    # Legacy insert tools are writes too. Only the trusted runtime can mark an approved
    # dispatch, after checking the preview and claiming the operation once.
    return (not task and spec.get("_databasePreview") is True and tool in spec.get("allowedTools", [])
            and (not invoking or spec.get("_databaseApproved") is True))


def discover(name, spec, timeout, *, task=False, pinned_ips=None):
    # Tasks keep the Node bridge's stricter Hub-origin requirement, including
    # for HTTP. The choice of transport never comes from tool arguments.
    if not task and spec.get("type") == "http":
        from . import mcp_http
        tools = mcp_http.list_tools(spec, timeout, **({"pinned_ips": pinned_ips} if pinned_ips is not None else {}))
    else:
        from . import mcp_servers
        tools = mcp_servers.bridge_list_sync(name, spec, timeout=timeout)
    visible = [item for item in tools if isinstance(item, dict) and allowed(spec, item.get("name"), task=task)]
    return policy.check_output(spec, visible, tool_list=True)


def invoke(name, spec, tool, arguments, timeout, *, task=False, pinned_ips=None):
    if not isinstance(tool, str) or not allowed(spec, tool, invoking=True, task=task):
        raise ValueError("这个工具不在当前 MCP 连接的授权范围内")
    if not isinstance(arguments, dict):
        raise ValueError("MCP 工具参数必须是对象")
    if (spec.get("command") == "soduwork-connector" and spec.get("args") == ["gmail"]
            and tool == "send_message" and "reply" in arguments
            and (task or spec.get("_threadApproved") is not True)):
        raise ValueError("回复原邮件需要本轮交互确认")
    if not task and spec.get("type") == "http":
        from . import mcp_http
        result = mcp_http.call(spec, tool, arguments, timeout, **({"pinned_ips": pinned_ips} if pinned_ips is not None else {}))
    else:
        from . import mcp_servers
        result = mcp_servers.bridge_call_sync(name, spec, tool, arguments, timeout=timeout)
    return policy.check_output(spec, result)


def confirmed_result(provider, arguments, result):
    if (not isinstance(result, dict) or result.get("error") or result.get("isError")
            or result.get("errors") or result.get("ok") is False):
        return False
    from .connector_database_change import TARGET
    if provider in TARGET and "operation" in arguments and not (
            provider in {"postgres", "mysql", "sqlite"} and arguments["operation"] == "insert"):
        key = TARGET[provider]
        return (result.get("operation") == arguments["operation"] and result.get("completed") is True
                and result.get(key) == arguments[key])
    if provider in {"postgres", "mysql", "sqlite"}:
        return (type(result.get("inserted")) is int and result["inserted"] == 1
                and result.get("table") == arguments.get("table") and bool(arguments.get("table")))
    if provider == "gmail" and "reply" in arguments:
        reply = arguments["reply"]
        if (not isinstance(reply, dict) or not reply.get("threadId")
                or result.get("threadId") != reply["threadId"]):
            return False
    if provider == "linear":
        data = result.get("data")
        created = data.get("issueCreate") if isinstance(data, dict) else None
        if not isinstance(created, dict) or created.get("success") is not True:
            return False
        issue = created.get("issue")
        identifier = issue.get("id") if isinstance(issue, dict) else None
    else:
        identifier = result.get("id")
    return ((isinstance(identifier, str) and bool(identifier.strip()))
            or (type(identifier) is int and identifier > 0))
