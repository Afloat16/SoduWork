"""Portable execution-route declarations embedded in immutable plugin versions."""
from __future__ import annotations

import re

from ..agent_catalog import LOCAL_DIALOGUE_ONLY, valid_runtime_id

_LEGACY_NUMERIC_ID = re.compile(r"[0-9][a-z0-9-]{0,31}")
_FALLBACK_MODES = {"", "strict", "best-effort"}
_CONCRETE_FIELDS = {"runnerId", "hostId", "clientId", "machineId", "endpoint"}
_TAG = re.compile(r"[a-z0-9][a-z0-9._-]{0,39}")


def _text(value, limit: int) -> str:
    return str(value or "").strip()[:limit]


def valid_agent_kind(value) -> bool:
    """Accept portable agent types; concrete machines remain forbidden."""
    kind = str(value or "").strip().lower()
    if not kind.startswith("local:"):
        return kind in {"", "hosted"}
    runtime_id = kind.removeprefix("local:")
    if runtime_id in LOCAL_DIALOGUE_ONLY:
        return False
    return valid_runtime_id(runtime_id) or bool(_LEGACY_NUMERIC_ID.fullmatch(runtime_id))


def normalize(config: dict | None, node_key: str) -> dict:
    """Validate one AI node without binding a portable package to infrastructure."""
    clean = dict(config or {})
    execution = clean.get("execution")
    nested = execution if isinstance(execution, dict) else {}
    concrete = sorted(_CONCRETE_FIELDS.intersection(clean) | _CONCRETE_FIELDS.intersection(nested))
    if concrete:
        raise ValueError(f"节点 {node_key} 不能绑定具体机器：{'、'.join(concrete)}")

    agent = nested.get("agentKind") or clean.get("agentKind")
    fallback = _text(nested.get("fallbackMode") or clean.get("fallbackMode"), 20).lower()
    if not valid_agent_kind(agent):
        raise ValueError(f"节点 {node_key} 的 Agent 不受支持：{_text(agent, 64)}")
    if fallback not in _FALLBACK_MODES:
        raise ValueError(f"节点 {node_key} 的降级策略不受支持：{fallback}")
    if clean.get("model") is not None:
        clean["model"] = _text(clean.get("model"), 160)

    if "runnerTags" in clean:
        raw_tags = clean.get("runnerTags")
        if not isinstance(raw_tags, list) or len(raw_tags) > 12:
            raise ValueError(f"节点 {node_key} 的 runnerTags 必须是至多 12 项的数组")
        tags = []
        for raw in raw_tags:
            tag = _text(raw, 40).lower()
            if not _TAG.fullmatch(tag):
                raise ValueError(f"节点 {node_key} 的 Runner 标签不合法：{tag or '（空）'}")
            if tag not in tags:
                tags.append(tag)
        clean["runnerTags"] = tags
    return clean
