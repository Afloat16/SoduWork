"""Trusted connector execution shared by conversation, plugin and task grants."""
from __future__ import annotations

from . import connector_model_policy as policy


def discover(name, spec, timeout, *, task=False):
    # Tasks keep the Node bridge's stricter Hub-origin requirement, including
    # for HTTP. The choice of transport never comes from tool arguments.
    if not task and spec.get("type") == "http":
        from . import mcp_http
        tools = mcp_http.list_tools(spec, timeout)
    else:
        from . import mcp_servers
        tools = mcp_servers.bridge_list_sync(name, spec, timeout=timeout)
    visible = [item for item in tools if isinstance(item, dict) and policy.allowed(spec, item.get("name"))]
    return policy.check_output(spec, visible, tool_list=True)


def invoke(name, spec, tool, arguments, timeout, *, task=False):
    if not isinstance(tool, str) or not policy.allowed(spec, tool):
        raise ValueError("这个工具不在当前 MCP 连接的授权范围内")
    if not isinstance(arguments, dict):
        raise ValueError("MCP 工具参数必须是对象")
    if not task and spec.get("type") == "http":
        from . import mcp_http
        result = mcp_http.call(spec, tool, arguments, timeout)
    else:
        from . import mcp_servers
        result = mcp_servers.bridge_call_sync(name, spec, tool, arguments, timeout=timeout)
    return policy.check_output(spec, result)
