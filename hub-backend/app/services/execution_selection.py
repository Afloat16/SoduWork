"""Credential-free, explicit per-turn Agent/model selection."""
from __future__ import annotations

from ..agent_catalog import AGENTS
from . import agent_execution_options


class SelectionError(ValueError):
    def __init__(self, message, code="EXECUTION_SELECTION_INVALID"):
        super().__init__(message)
        self.code = code


def provider_choice(value):
    provider = value.get("providerId", "")
    if not isinstance(provider, str) or len(provider) > 80 or any(ord(c) < 32 for c in provider):
        raise SelectionError("执行选择字段不正确：providerId")
    return {"providerId": provider.strip()} if provider.strip() else {}


def normalize(value):
    if not isinstance(value, dict) or set(value) - {"agentId", "modelName", "reasoningEffort", "providerId", "agentModelSource"}:
        raise SelectionError("执行选择格式不正确")
    out = provider_choice(value)
    source = value.get("agentModelSource", "")
    if source == "vendor":
        if out:
            raise SelectionError("厂商账号模型不能使用企业模型服务。")
        out["agentModelSource"] = source
    for key, limit in (("agentId", 80), ("modelName", 160), ("reasoningEffort", 24)):
        item = value.get(key, "")
        if not isinstance(item, str) or len(item) > limit or any(ord(c) < 32 for c in item):
            raise SelectionError("执行选择字段不正确：" + key)
        out[key] = item.strip()
    if out["agentId"] not in AGENTS:
        raise SelectionError("此 Agent 尚不受支持")
    try:
        native = agent_execution_options.runtime_options(
            "local:" + out["agentId"], out["modelName"], out["reasoningEffort"], source)
    except ValueError as exc:
        raise SelectionError(str(exc)) from exc
    out["reasoningEffort"] = native.get("reasoningEffort", "")
    return out


def current(run):
    # Runner archives store absent optional metadata as null.
    provider = provider_choice(run) if run.get("providerId") is not None else {}
    source = {"agentModelSource": "vendor"} if run.get("agentModelSource") == "vendor" else {}
    return {**provider, **source, "agentId": str(run.get("cli") or ""),
            "modelName": str(run.get("modelSelectionName") or run.get("model") or ""),
            "reasoningEffort": str(run.get("reasoningEffort") or "")}


def busy(run):
    return bool(run.get("state") in {"running", "recovering", "starting", "queued", "dispatching"}
                or run.get("queue") or run.get("stopping") or run.get("detached")
                or run.get("permissionWaiting") or run.get("pendingPermissions")
                or run.get("_accessTransition") or run.get("contextCompacting"))


def require_idle(run):
    if busy(run):
        raise SelectionError("请等待当前轮次及排队消息完成，或停止后再切换 Agent 和模型", "EXECUTION_SWITCH_BUSY")
